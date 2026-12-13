/**
 * @fileoverview Unified Control Hub managing Codex jobs, settings precedence, quota, and large-file context.
 */

import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { performance } from 'node:perf_hooks';
import { splitUnifiedDiff } from '../sidecars/panel/web/unified-diff.mjs';
import { captureGitSnapshot, isInsideGitWorktree, workspaceChangesSince } from './git-changes.mjs';
import { CodexAppClient, isCodexExecutable, readCachedModelsFallback, resolveCodexLaunchSpec } from './codex-client.mjs';
import { concreteChoice, resolveExecutionPolicy, resolveModelEffort, toSandboxPolicy } from './execution-policy.mjs';
import { matchesTaskWorkspace, sameWorkspace, SessionScope } from './session-scope.mjs';
import { commandStep, extractReasoningSummary, largeFileInstructions } from './step-format.mjs';
import { capsuleState } from './capsule-api.mjs';
import { buildFileRefContext } from './file-tools.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORT, normalizeWindowsPath, REASONING_EFFORTS, SANDBOX_MODES } from './paths.mjs';
import { BridgeStore, historyCursor, isConversationCapsuleVisible, mergeConversationHistory, sessionAliasKey } from './store.mjs';

const STREAM_WINDOW_MS = 3000;
// Shorter intervals cannot reliably distinguish generation from notification handoff.
const MIN_SAMPLE_MS = 500;
const LOCAL_TOOL_KINDS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']);
const FILE_INSTRUCTIONS = largeFileInstructions(process.platform);

const ZERO_USAGE = Object.freeze({
  inputTokens: 0, cachedInputTokens: 0, outputTokens: 0, reasoningOutputTokens: 0, totalTokens: 0,
});

function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const count = (key, alias) => {
    const value = raw[key] ?? raw[alias];
    const n = typeof value === 'string' && value.trim() ? Number(value) : value;
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const inputTokens = count('inputTokens', 'input_tokens');
  const outputTokens = count('outputTokens', 'output_tokens');
  const usage = {
    inputTokens, cachedInputTokens: count('cachedInputTokens', 'cached_input_tokens'),
    outputTokens, reasoningOutputTokens: count('reasoningOutputTokens', 'reasoning_output_tokens'),
    totalTokens: count('totalTokens', 'total_tokens') ?? (inputTokens !== null && outputTokens !== null ? inputTokens + outputTokens : null),
  };
  return Object.values(usage).some(Number.isFinite) ? usage : null;
}

function tokensPerSecond(tokens, durationMs) {
  return Math.round(tokens * 10_000 / durationMs) / 10;
}

function recordFirstOutput(rt, mono) {
  if (rt.turnStartedMono === null) return null;
  rt.speed ??= {
    currentTps: null,
    avgTps: null,
    peakTps: null,
    streamTps: null,
    outputTokens: 0,
    llmDurationMs: 0,
    ttftMs: Math.round(mono - rt.turnStartedMono),
    samples: 0,
    estimated: false,
  };
  return rt.speed;
}

function recordModelActivity(rt, kind, mono, method, buffered = '') {
  const started = method === 'item/started';
  if (!started) recordFirstOutput(rt, mono);
  // An item whose text arrived before the tool, or a lone completion in the
  // handoff itself, can still belong to the preceding response.
  if (rt.toolWait && method === 'item/completed' &&
      (buffered || mono - Math.max(rt.toolWait.startedMono, rt.inferenceStartedMono) < MIN_SAMPLE_MS)) return;

  // A new model item can start while unified_exec commands are still running.
  // Deltas and completions can arrive late in generation, so never start a clock at those.
  if (rt.toolWait && started) rt.inferenceStartedMono = mono;
  rt.toolWait = null;
  rt.modelPhase = kind === 'reasoning' ? 'thinking' : 'responding';
}

function clearStreamSpeed(rt) {
  clearTimeout(rt.streamTimer);
  rt.streamTimer = null;
  rt.streamDeltas.length = 0;
  if (rt.speed?.estimated) rt.speed = { ...rt.speed, streamTps: null, estimated: false };
  return rt.speed;
}

function combineUsage(a, b, sign) {
  return Object.fromEntries(Object.keys(a).map((key) => [key,
    Number.isFinite(a[key]) && Number.isFinite(b[key]) ? a[key] + sign * b[key] : null]));
}

function recordUsage(rt, raw, mono) {
  const last = normalizeTokenUsage(raw?.last);
  const flat = raw?.outputTokens != null || raw?.output_tokens != null ? raw : null;
  const total = normalizeTokenUsage(raw?.total ?? flat);
  if (!last && !total) return;
  const previous = rt.previousTotalUsage;
  const duplicate = previous && total && Object.keys(total).every((key) => previous[key] === total[key]);
  const difference = previous && total && combineUsage(total, previous, -1);
  const reset = difference && Object.values(difference).some((n) => n < 0);
  if (reset) rt.usageBaseline = null;
  const step = last || (!reset && difference) || null;
  const threadTotal = total || (previous && combineUsage(previous, last, 1)) || null;
  rt.previousTotalUsage = threadTotal;
  rt.tokenUsage = last || total; // Existing MCP callers consume the original last-or-total value.
  rt.tokenUsageScopes = {
    step: duplicate ? rt.tokenUsageScopes?.step ?? last : step,
    turnDelta: rt.usageBaseline && threadTotal ? combineUsage(threadTotal, rt.usageBaseline, -1) : null,
    threadTotal,
  };
  if (duplicate) return;
  if (!step || reset) {
    // A resumed thread's first cumulative snapshot or a counter reset is a baseline only.
    rt.inferenceStartedMono = rt.lastUsageMono = mono;
    clearStreamSpeed(rt);
    return;
  }
  const outputTokens = step.outputTokens ?? difference?.outputTokens;
  if (outputTokens > 0 && difference?.outputTokens !== 0) recordStepSpeed(rt, outputTokens, mono);
}

function recordStepSpeed(rt, outputTokens, mono) {
  const start = rt.inferenceStartedMono;
  const wait = rt.toolWait;
  // Usage can trail the first tool start. Only that wait can close the preceding
  // interval. A later usage (or one after a short usage-to-tool handoff) is new
  // model activity even when there were no streaming notifications.
  const afterUsage = start === rt.lastUsageMono;
  if (wait && afterUsage && wait.startedMono - start < MIN_SAMPLE_MS
      && mono - wait.startedMono >= MIN_SAMPLE_MS) rt.toolWait = null;
  const elapsedMs = (rt.toolWait?.startedMono ?? mono) - start;
  rt.inferenceStartedMono = rt.lastUsageMono = mono;
  clearStreamSpeed(rt);
  const speed = recordFirstOutput(rt, mono);
  if (!speed || start === null || !Number.isFinite(elapsedMs) || elapsedMs < MIN_SAMPLE_MS) return;

  const currentTps = tokensPerSecond(outputTokens, elapsedMs);
  const turnTokens = speed.outputTokens + outputTokens;
  const llmDurationMs = speed.llmDurationMs + elapsedMs;
  const avgTps = tokensPerSecond(turnTokens, llmDurationMs);
  if (!Number.isFinite(currentTps) || !Number.isFinite(avgTps)) return;
  rt.speed = {
    ...speed,
    currentTps,
    avgTps,
    peakTps: Math.max(speed.peakTps ?? 0, currentTps),
    outputTokens: turnTokens,
    llmDurationMs,
    samples: speed.samples + 1,
  };
}

function generationPhase(rt) {
  if (!rt.toolWait) return rt.modelPhase;
  let phase = 'running_tool';
  for (const { kind } of rt.toolWait.items.values()) {
    if (kind === 'commandExecution') return 'running_command';
    if (kind === 'fileChange') phase = 'editing_files';
  }
  return phase;
}

function updateToolTiming(rt, id, kind, done, mono) {
  if (!done) {
    rt.toolWait ??= { startedMono: mono, items: new Map() };
    const key = id || randomUUID();
    rt.toolWait.items.set(key, { kind, anonymous: !id });
    rt.modelPhase = 'thinking';
    clearStreamSpeed(rt);
    return key;
  }

  // Match anonymous tools in start order within this wait only. Late background
  // completions still update the timeline but cannot restart the inference clock.
  const items = rt.toolWait?.items;
  const key = id || (items && [...items].find(([, item]) => item.anonymous && item.kind === kind)?.[0]);
  if (items?.delete(key) && !items.size) {
    rt.toolWait = null;
    rt.inferenceStartedMono = mono;
  }
  return key;
}

function reportedFiles(rt) {
  const files = new Map();
  for (const file of [...rt.itemFiles.values(), ...rt.diffFiles]) {
    const path = resolve(rt.cwd, file.path);
    const key = process.platform === 'win32' ? path.toLowerCase() : path;
    const existing = files.get(key);
    // fileChange can carry an explicit operation even when the patch has only a generic header.
    files.set(key, existing && existing.status !== 'M' && file.status === 'M' ? { ...file, ...existing } : file);
  }
  return [...files.values()];
}

function diffFiles(diff) {
  return splitUnifiedDiff(diff).filter((f) => f.header || f.name !== '变更详情').map((f) =>
    ({ path: f.name, status: f.status, ...(f.status === 'R' && { from: f.from }),
      ...(f.firstHunk >= 0 && { added: f.added, removed: f.removed }) }));
}

function finishChanges(rt, workspaceChanges) {
  const turnChanges = reportedFiles(rt);
  const changedFiles = turnChanges.length ? turnChanges.map(({ path, status, from }) =>
    ({ path, status, ...(from && { from }) })) : workspaceChanges;
  let diffText = rt.diffText;
  let diffTruncated = rt.diffTruncated;
  if (!diffText) {
    diffTruncated = rt.itemPatchTruncated.size > 0;
    for (const patch of rt.itemPatches.values()) {
      const chunk = diffText ? '\n' + patch : patch;
      const remaining = 64_000 - diffText.length;
      diffText += chunk.slice(0, remaining);
      if (chunk.length > remaining) { diffTruncated = true; break; }
    }
  }
  return {
    turnChanges, workspaceChanges, changedFiles, diffText, diffTruncated,
    diffSource: diffText || turnChanges.length ? 'turn' : workspaceChanges.length ? 'git' : null,
    diffStat: changedFiles.map((f) => `${f.status} ${f.from ? f.from + ' → ' : ''}${f.path}`).join('\n'),
  };
}

export class CodexBridgeHub extends SessionScope {
  constructor({ dataDir } = {}) {
    super(new BridgeStore(dataDir));
    this.client = new CodexAppClient();
    this._modelsCache = readCachedModelsFallback();
    this._metadataFlight = null;
    this._nextMetadataPoll = 0;
    this._quotaCache = null;
    this._quotaFlight = null;
    this._quotaFetchedAt = 0;
    this._configDefaults = { model: null, model_reasoning_effort: null };
    this._accountInfo = null;
    this.capsuleHealth = () => ({ injectable: null, reason: '等待 CDP 探测' });
    this._jobRuntime = new Map(); // jobId -> { promise, resolveWaiters, threadId, turnId, finalMessages, allMessages }
    this.pendingJobStarts = 0;
    this._threadOwners = new Map();
    this._sessionOwners = new Map();
    this._sessionMap = this.store.getSessionMap();

    this.client.on('notification', (ev) => this._onCodexNotification(ev));
    this.client.on('approvalDenied', (params) => this._onCodexNotification({ method: 'bridge/approvalDenied', params }));
    this.client.on('disconnected', () => this._onCodexDisconnected());
  }

  async warmMetadata({ force = false, quotaOnly = false } = {}) {
    try {
      if (quotaOnly) await (this._metadataFlight || this._readQuota());
      else if (force || this._metadataFlight || Date.now() >= this._nextMetadataPoll) await this._refreshMetadata();
    } catch {
      // keep cached fallback
    }
  }

  async _refreshMetadata({ requireModelList = false, requireRateLimits = false } = {}) {
    this._metadataFlight ??= this._readMetadata().finally(() => { this._metadataFlight = null; });
    const { models, limits, acctRes } = await this._metadataFlight;
    if (requireModelList && models.status === 'rejected') throw models.reason;
    if (requireRateLimits && limits.status === 'rejected') throw limits.reason;
    if (requireModelList && models.value?.length === 0) this._modelsCache = models.value;
    return { models: models.value, acctRes };
  }

  async _readMetadata() {
    const previousConfig = this._configDefaults;
    const [models, limits, config, account] = await Promise.allSettled([
      this.client.listModels(), this._readQuota(), this.client.readConfig(), this.client.readAccount(),
    ]);
    if (models.value?.length) this._modelsCache = models.value;
    if (config.value?.config && this._configDefaults === previousConfig) {
      this._configDefaults = {
        model: concreteChoice(config.value.config.model),
        model_reasoning_effort: concreteChoice(config.value.config.model_reasoning_effort),
      };
    }
    if (account.value) this._accountInfo = account.value;
    // A missing quota (e.g. API-key accounts) or a failed RPC must not retrigger every UI poll.
    this._nextMetadataPoll = Date.now() + (models.status === 'fulfilled' && limits.status === 'fulfilled' ? 60_000 : 10_000);
    return { models, limits, acctRes: account.value };
  }

  _readQuota() {
    if (this._quotaFlight) return this._quotaFlight;
    const previous = this._quotaCache;
    this._quotaFlight = this.client.readRateLimits().then((limits) => {
      if (limits && this._quotaCache === previous) {
        this._quotaCache = limits;
        this._quotaFetchedAt = Date.now();
      }
      return limits;
    }).finally(() => { this._quotaFlight = null; });
    return this._quotaFlight;
  }

  async testConnection({ conversationId, windowId } = {}) {
    try {
      // If resolution falls back to a command name, the live RPC checks that it can launch.
      resolveCodexLaunchSpec(this.client.env);
      const startedAt = Date.now();
      const { models, acctRes } = await this._refreshMetadata({ requireModelList: true });
      const apiLatencyMs = Math.max(0, Date.now() - startedAt);
      if (acctRes?.requiresOpenaiAuth && !acctRes?.account) {
        throw new Error('Codex CLI 尚未登录，请运行 codex login 后重试。');
      }

      const cid = this.resolveTargetConversationId({ conversationId, windowId });
      const effective = this.resolveEffectiveParams({ conversationId: cid });
      const model = effective.model || 'auto';
      const reasoningEffort = effective.reasoningEffort || 'auto';
      const modelListed = models.some((entry) => entry.id === model);
      const unassignedAutoModel = effective.agentAutoModel && model === 'auto';
      const note = modelListed || unassignedAutoModel ? '' : ' · 模型未在列表';
      const modelLabel = effective.agentAutoModel ? (unassignedAutoModel ? '按需分配' : `按需分配（${model}）`) : model;
      const effortLabel = effective.agentAutoReasoningEffort ? `按需分配（最高 ${AUTO_MAX_REASONING_EFFORT}）` : reasoningEffort;
      return {
        ok: true, model, reasoningEffort, apiLatencyMs, modelListed, cliFound: true,
        health: this._getHealth(this.client.diagnostics, windowId),
        appServerConnected: Boolean(this.client.getDiagnostics?.()?.connected ?? this.client.diagnostics?.connected),
        quota: this._quotaCache,
        message: `连接正常 · ${modelLabel} / ${effortLabel} · ${apiLatencyMs}ms${note}`,
      };
    } catch (err) {
      return { ok: false, error: err?.message || '连接测试失败。', health: this._getHealth(this.client.diagnostics, windowId) };
    }
  }

  updateWelcomeConfig({ windowId, workspacePath, project, draftConfig }) {
    const win = this.observeWindow(windowId);
    if (win.conversationId || sameWorkspace(win, { workspacePath, project }) === false) {
      throw Object.assign(new Error('欢迎窗口已切换，请在当前对话中设置'), { statusCode: 409 });
    }
    if (!draftConfig || typeof draftConfig !== 'object' || Array.isArray(draftConfig) || !Object.entries(draftConfig).every(([k, v]) =>
      (k === 'model' && (v === null || (typeof v === 'string' && v.trim() && v.length <= 256))) ||
      (k === 'reasoningEffort' && (v === null || v === AGENT_AUTO || REASONING_EFFORTS.includes(v))) ||
      (k === 'sandbox' && (v === null || SANDBOX_MODES.includes(v))))) {
      throw Object.assign(new Error('无效的本次配置'), { statusCode: 400 });
    }
    this.observeWindow(windowId, { workspacePath, project });
    this._editWelcomeDraft(win, { config: draftConfig });
    return this._conversationResponse(null, null, win);
  }

  setConversationAccess({
    conversationId = null, enabled, defaultCodexEnabled,
    pendingNewConversation = false, claimPendingNew = false, windowId, workspacePath, project,
  } = {}) {
    const explicitCid = String(conversationId || '').trim();
    if (pendingNewConversation === true) {
      const win = this.observeWindow(windowId);
      if (win.conversationId) {
        if (typeof enabled !== 'boolean' || sameWorkspace(win, { workspacePath, project }) === false) {
          throw Object.assign(new Error('Welcome window has changed'), { statusCode: 409 });
        }
        this.finishWelcomeHandoff(win, enabled);
        return this._conversationResponse(win.conversationId, null, win);
      }
      this.observeWindow(windowId, { workspacePath, project });
      if (typeof enabled === 'boolean') this._editWelcomeDraft(win, { enabled });
      return this._conversationResponse(null, null, win);
    }
    if (claimPendingNew === true) {
      const win = this.observeWindow(windowId, { conversationId: explicitCid, workspacePath, project });
      this.claimPendingNewAccess(explicitCid, { windowId: win.windowId, cwd: workspacePath, project });
      return this._conversationResponse(explicitCid || null, null, win);
    }
    if (explicitCid) this.setActiveConversation(explicitCid);
    const targetCid = explicitCid || this._activeConversationId || null;

    if (typeof defaultCodexEnabled === 'boolean') {
      this.store.updateSettings({ defaultCodexEnabled });
    }
    if (typeof enabled === 'boolean') {
      this.store.setConversationPermission(targetCid, enabled);
    }
    return this._conversationResponse(targetCid, windowId ? null : [], windowId ? this.observeWindow(windowId) : null);
  }

  async getModelsAndQuota({ force = false, conversationId = null, requireRateLimits = force, windowId, cwd, project, claimPendingNew = true } = {}) {
    const cid = this.resolveTargetConversationId({ conversationId, windowId, cwd });
    if (claimPendingNew && cid && (conversationId || windowId != null)) this.claimPendingNewAccess(cid, { windowId, cwd, project });
    if (requireRateLimits) await this._refreshMetadata({ requireRateLimits });
    else await this.warmMetadata({ force });
    const settings = this.store.getSettings();
    const visibleModels = this._modelsCache.filter((m) => !m.hidden);
    const codexAccess = this.getConversationAccess(cid, { fallbackToActive: false });
    const effective = this.resolveEffectiveParams({ conversationId: codexAccess.conversationId });
    const diagnostics = this.client.diagnostics;
    return {
      models: visibleModels,
      allModelsCount: this._modelsCache.length,
      settings,
      codexAccess,
      configDefaults: this._configDefaults,
      effectiveDefaults: effective,
      quota: this._formatQuota(this._quotaCache),
      account: this._accountInfo,
      diagnostics,
      health: this._getHealth(diagnostics, windowId),
    };
  }

  _getHealth(diagnostics = this.client.diagnostics, windowId) {
    const account = this._accountInfo?.account;
    return {
      cliFound: Boolean(diagnostics?.connected || isCodexExecutable(diagnostics?.resolvedBin || resolveCodexLaunchSpec(this.client.env).resolvedPath)),
      hubReachable: true,
      capsule: this.capsuleHealth(this._panelWindows.get(windowId) || windowId),
      connected: Boolean(diagnostics?.connected),
      requiresLogin: Boolean(this._accountInfo?.requiresOpenaiAuth && !account),
      accountEmail: account?.email || null,
      planType: account?.planType || null,
    };
  }

  _formatQuota(raw) {
    if (!raw || typeof raw !== 'object') return null;
    const rl = raw.rateLimits || raw.rateLimitsByLimitId?.codex || null;
    const fmtWin = (win) => {
      if (!win) return null;
      const used = Number(win.usedPercent ?? 0);
      const mins = Number(win.windowDurationMins ?? 0);
      return {
        usedPercent: used,
        remainingPercent: Math.max(0, 100 - used),
        windowHours: mins > 0 ? Math.round((mins / 60) * 10) / 10 : null,
        resetsAt: win.resetsAt || null,
      };
    };
    return {
      planType: rl?.planType || null,
      ordinaryUsageAllowed: raw.ordinaryUsageAllowed !== false,
      rateLimitReachedType: rl?.rateLimitReachedType || null,
      primary: fmtWin(rl?.primary),
      secondary: fmtWin(rl?.secondary),
      resetCreditsAvailable: Number(raw.rateLimitResetCredits?.availableCount ?? 0),
      fetchedAt: this._quotaFetchedAt || null,
    };
  }

  resolveEffectiveParams(params = {}) {
    return resolveExecutionPolicy({
      settings: this.store.getSettings(), conv: this.store.getConversationState(params.conversationId),
      configDefaults: this._configDefaults, models: this._modelsCache,
    }, params);
  }

  async updateSettings(patch = {}, { syncNow = false } = {}) {
    const updated = this.store.updateSettings(patch);
    const editsModelDefaults = ['defaultModel', 'model', 'defaultReasoningEffort', 'reasoningEffort']
      .some((key) => Object.hasOwn(patch, key));
    if (syncNow || (updated.syncToConfigToml && editsModelDefaults)) {
      await this.syncSettingsToConfigToml(updated);
    }
    return {
      settings: updated,
      configDefaults: this._configDefaults,
      effectiveDefaults: this.resolveEffectiveParams({}),
    };
  }

  getConversationStateSummary(conversationId) {
    const conv = this.store.getConversationState(conversationId);
    return conv ? {
      ...conv,
      capsuleVisible: conv.capsuleVisible ?? null,
      effectiveCapsuleVisible: isConversationCapsuleVisible(this.store.getSettings(), conv),
      effectiveDefaults: this.resolveEffectiveParams({ conversationId }),
    } : null;
  }

  _conversationResponse(cid, groups = [], win = null) {
    const settings = this.store.getSettings();
    const codexAccess = this.getConversationAccess(cid, { fallbackToActive: !win });
    const states = new Map(groups ? Object.entries(this.store.getAllConversationStates()) : []);
    for (const group of groups || []) {
      if (group.state) states.set(group.conversationId, group.state);
    }
    const conversationState = this.getConversationStateSummary(cid);
    if (conversationState) states.set(cid, conversationState);
    const conversationStates = Object.fromEntries(Array.from(states, ([id, conv]) => {
      const effective = this.resolveEffectiveParams({ conversationId: id });
      return [id, {
        conversationId: id, title: conv.title, workspaceName: conv.workspaceName, workspacePath: conv.workspacePath,
        enabled: conv.enabled ?? settings.defaultCodexEnabled, updatedAt: conv.updatedAt,
        capsuleVisible: conv.capsuleVisible ?? null,
        effectiveCapsuleVisible: isConversationCapsuleVisible(settings, conv),
        hasCustomConfig: [conv.enabled, conv.capsuleVisible, conv.model, conv.reasoningEffort, conv.sandbox, conv.uiLockOverride].some((v) => v != null),
        model: conv.model, reasoningEffort: conv.reasoningEffort, sandbox: conv.sandbox,
        effectiveModel: effective.model, effectiveReasoningEffort: effective.reasoningEffort, effectiveSandbox: effective.sandbox,
        agentAutoModel: effective.agentAutoModel, agentAutoReasoningEffort: effective.agentAutoReasoningEffort,
      }];
    }));
    return {
      ok: true, conversationId: cid, conversationState, conversationStates, settings,
      ...(win && this.windowView(win)),
      ...this.getDraftState(win?.windowId),
      codexAccess, configDefaults: this._configDefaults,
      effectiveDefaults: conversationState?.effectiveDefaults || this.resolveEffectiveParams({ conversationId: codexAccess.conversationId }),
    };
  }

  async updateConversationState(conversationId, patch = {}, { setAsDefault = false, syncNow = false, windowId } = {}) {
    const conv = this.store.updateConversationState(conversationId, patch);
    if (!conv) throw Object.assign(new Error('A conversationId is required'), { statusCode: 400 });
    const settings = this.store.getSettings();
    if (setAsDefault) {
      const eff = this.resolveEffectiveParams({ conversationId });
      this.store.updateSettings({
        defaultModel: eff.agentAutoModel ? AGENT_AUTO : (conv.model ?? eff.model ?? settings.defaultModel),
        defaultReasoningEffort: eff.agentAutoReasoningEffort ? AGENT_AUTO : (conv.reasoningEffort ?? eff.reasoningEffort ?? settings.defaultReasoningEffort),
        defaultSandbox: conv.sandbox ?? eff.sandbox ?? settings.defaultSandbox,
        defaultUiLockOverride: conv.uiLockOverride ?? settings.defaultUiLockOverride,
      });
    }
    if (syncNow || (setAsDefault && settings.syncToConfigToml)) {
      await this.syncSettingsToConfigToml(this.resolveEffectiveParams({ conversationId }));
    }
    return this._conversationResponse(conv.conversationId, windowId ? null : [], windowId ? this.observeWindow(windowId) : null);
  }

  async syncSettingsToConfigToml(settings = this.store.getSettings()) {
    const model = settings.agentAutoModel ? null : concreteChoice(settings.model);
    const reasoningEffort = settings.agentAutoReasoningEffort ? null : concreteChoice(settings.reasoningEffort);
    const edits = [];
    if (model) {
      edits.push({ keyPath: 'model', mergeStrategy: 'replace', value: model });
    }
    if (reasoningEffort) {
      edits.push({ keyPath: 'model_reasoning_effort', mergeStrategy: 'replace', value: reasoningEffort });
    }
    if (edits.length === 0) return { synced: false, reason: 'no_concrete_model_or_effort' };
    await this.client.writeConfigEdits(edits, { reloadUserConfig: true });
    this._configDefaults = {
      model: model || this._configDefaults.model,
      model_reasoning_effort: reasoningEffort || this._configDefaults.model_reasoning_effort,
    };
    return { synced: true, configDefaults: this._configDefaults };
  }

  getCapsuleState(win) {
    const cid = win.conversationId;
    return capsuleState(this, win, {
      settings: this.store.getSettings(), conv: this.store.getConversationState(cid), configDefaults: this._configDefaults,
      active: this.store.getWindowActiveJob(cid, (owner) => this.getJobWindowId(owner) === win.windowId),
      quota: this._formatQuota(this._quotaCache),
    });
  }

  async getState({
    view = 'full', historyLimit = 120, offset = 0, search = '', model = '',
    conversationId = null, workspacePath = null, conversationTitle = null, windowId, project,
  } = {}) {
    // Non-blocking warm if stale
    void this.warmMetadata({ force: false });
    const cid = String(conversationId || '').trim() || null;
    if (cid) this.upsertConversationMeta(cid, { workspacePath, title: conversationTitle });
    const win = windowId ? this.observeWindow(windowId, { conversationId: cid, workspacePath, project }) : null;
    if (cid && win) this.claimPendingNewAccess(cid, { windowId, cwd: workspacePath, project });
    const limit = Math.max(1, Math.min(200, Math.trunc(Number(historyLimit)) || 120));
    offset = Math.max(0, Math.trunc(Number(offset)) || 0);
    const activeJobs = this.store.listActiveJobs();
    const scoped = view === 'monitor' || view === 'settings';
    const groups = scoped ? null : this.store.listConversationGroups({ limitPerConv: offset + limit, search, model });
    const diagnostics = this.client.diagnostics;
    const base = {
      ...this._conversationResponse(cid, groups, win),
      now: new Date().toISOString(),
      models: this._modelsCache.filter((m) => !m.hidden),
      quota: this._formatQuota(this._quotaCache),
      diagnostics,
      health: this._getHealth(diagnostics, windowId),
      activeJobs,
      conversationActiveJobs: cid ? activeJobs.filter((job) => job.conversationId === cid) : activeJobs,
      threads: view === 'monitor' ? [] : Object.values(this.store.getThreads()).slice(-30).reverse(),
    };
    if (scoped) {
      const conversationHistory = view === 'monitor' && cid ? this.store.listConversationHistory(cid, { limit: 1 }) : [];
      return { ...base, conversationHistory };
    }
    const currentGroup = cid && groups.find((g) => g.conversationId === cid);
    const totalCount = groups.reduce((sum, g) => sum + g.totalCount, 0);
    return {
      ...base,
      conversationHistory: currentGroup ? currentGroup.history.slice(offset, offset + limit) : [],
      conversationHistoryCursor: historyCursor(currentGroup?.totalCount || 0, offset, limit),
      history: mergeConversationHistory(groups, offset + limit).slice(offset),
      ...historyCursor(totalCount, offset, limit),
      conversationGroups: groups.map((g) => ({
        ...g, history: g.history.slice(offset, offset + Math.min(limit, 50)),
        ...historyCursor(g.totalCount, offset, Math.min(limit, 50)),
      })),
      conversations: this.store.getConversations(),
    };
  }

  getJobDetail(jobId) {
    return this.store.getJob(jobId);
  }

  _checkJobAccess(conversationId) {
    if (this._shuttingDown) throw Object.assign(new Error('Hub is shutting down'), { statusCode: 503 });
    const access = this.getConversationAccess(conversationId, { fallbackToActive: false });
    if (!access.enabled) {
      const convHint = access.conversationId ? `（对话 ${access.conversationId.slice(0, 8)}）` : '';
      const err = new Error(
        `CODEX_DISABLED: 当前对话${convHint}的 Codex 调用开关当前为【关闭】状态，已拒绝执行 codex_run。请勿重试或绕过，直接由 Antigravity 自行完成任务，或提示用户在顶栏悬浮胶囊左侧开关 / 右侧栏打开「当前对话调用 Codex 开关」。`
      );
      err.statusCode = 403;
      throw err;
    }
  }

  async startAndWaitJob(params = {}) {
    const waitStarted = performance.now();
    const { prompt, cwd, threadId, sessionKey, conversationId, windowId, project } = params;
    const previous = threadId && this.store.getThreads()[threadId];
    const candidateCwd = normalizeWindowsPath(cwd || previous?.cwd);
    const threadOwner = !windowId && previous?.conversationId &&
      (!cwd || matchesTaskWorkspace({ workspacePath: previous.cwd }, {}, candidateCwd) === true)
      ? previous.conversationId : null;
    const resolvedConvId = this.resolveTargetConversationId({ conversationId: conversationId || threadOwner, cwd: candidateCwd, windowId });
    if (conversationId || windowId) this.claimPendingNewAccess(resolvedConvId, { windowId, cwd: candidateCwd, project });
    this._checkJobAccess(resolvedConvId);
    if (typeof prompt !== 'string' || !prompt.trim()) {
      throw Object.assign(new Error('prompt is required'), { statusCode: 400 });
    }
    const targetCwd = candidateCwd || process.cwd();
    if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
      throw Object.assign(new Error(`Working directory does not exist: ${targetCwd}`), { statusCode: 400 });
    }

    const alias = sessionKey ? sessionAliasKey({ sessionKey, conversationId: resolvedConvId, cwd: targetCwd }) : null;
    const mapped = alias && this._sessionMap.get(alias);
    if (threadId && mapped && threadId !== mapped) {
      throw Object.assign(new Error('sessionKey belongs to a different thread in this workspace and conversation.'), { statusCode: 409 });
    }
    const targetThreadId = threadId || mapped || null;
    if (this._threadOwners.has(targetThreadId) || this._sessionOwners.has(alias)) {
      throw Object.assign(new Error('This thread or session already has an active turn running.'), { statusCode: 409 });
    }
    const jobId = `job_${randomUUID()}`;
    if (alias) this._sessionOwners.set(alias, jobId);
    if (targetThreadId) this._threadOwners.set(targetThreadId, jobId);
    this.pendingJobStarts++;
    try {
      await this.warmMetadata({ force: false });
      this._checkJobAccess(resolvedConvId);
      return this._launchJob(params, { jobId, alias, targetThreadId, targetCwd, resolvedConvId, waitStarted });
    } catch (err) {
      this._releaseJobLocks(jobId, targetThreadId, alias);
      throw err;
    } finally {
      this.pendingJobStarts--;
    }
  }

  _releaseJobLocks(jobId, threadId, alias) {
    if (this._threadOwners.get(threadId) === jobId) this._threadOwners.delete(threadId);
    if (this._sessionOwners.get(alias) === jobId) this._sessionOwners.delete(alias);
  }

  _launchJob(params, { jobId, alias, targetThreadId, targetCwd, resolvedConvId, waitStarted }) {
    const { prompt, mode, files, readableRoots = [], sessionKey = null, model, reasoningEffort, sandbox,
      forceModel, waitSec, outputSchema } = params;
    const settings = this.store.getSettings();
    const resolved = this.resolveEffectiveParams({ conversationId: resolvedConvId, mode, model, reasoningEffort, sandbox, forceModel });
    if (resolved.effectiveEffortUnsupported) {
      throw Object.assign(new Error(resolved.effortIncompatibleReason), { statusCode: 422 });
    }
    const effectiveMode = mode === 'ask' || mode === 'review' ? mode : 'code';
    const effectiveSandbox = resolved.sandbox;
    const { contextBlock, inspectedFiles } = buildFileRefContext(files, targetCwd);
    const fullPrompt = `${String(prompt).trim()}${contextBlock}`;

    this.store.createJob({
      jobId,
      mode: effectiveMode,
      prompt: fullPrompt,
      cwd: targetCwd,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
      modelFallbackReason: resolved.modelFallbackReason,
      sandbox: effectiveSandbox,
      threadId: targetThreadId,
      sessionKey,
      conversationId: resolvedConvId,
      windowId: this.getJobWindowId({ windowId: params.windowId, conversationId: resolvedConvId }),
      conversationTitle: this.store.getConversationMeta(resolvedConvId)?.title || '',
      files: inspectedFiles,
      readableRoots,
    });

    const rt = {
      jobId,
      alias,
      threadId: targetThreadId,
      turnId: null,
      allMessages: [],
      finalMessages: [],
      cwd: targetCwd,
      itemFiles: new Map(),
      itemPatches: new Map(),
      itemPatchTruncated: new Set(),
      diffFiles: [],
      diffTruncated: false,
      diffText: '',
      tokenUsage: null,
      speed: null,
      turnStartedMono: null,
      inferenceStartedMono: null,
      lastUsageMono: null,
      modelPhase: 'thinking',
      toolWait: null,
      previousTotalUsage: null,
      streamDeltas: [],
      streamTimer: null,
      waiters: new Set(),
      donePromise: null,
      turnStartPromise: null,
      cancelRequest: null,
      cancelled: false,
      itemBuffers: new Map(),
    };
    this._jobRuntime.set(jobId, rt);

    rt.donePromise = this._executeJob(rt, {
      conversationId: resolvedConvId,
      fullPrompt,
      cwd: targetCwd,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
      capAutoEffort: resolved.agentAutoReasoningEffort && !(forceModel === true && REASONING_EFFORTS.includes(reasoningEffort)),
      allowModelFallback: resolved.agentAutoModel && !(forceModel === true && concreteChoice(model)),
      sandbox: effectiveSandbox,
      sessionKey,
      outputSchema,
      idleTimeoutSec: settings.idleTimeoutSec,
      maxRuntimeSec: settings.maxRuntimeSec,
    });

    const clampedWaitMs = Math.max(5, Math.min(120, Number(waitSec ?? settings.defaultWaitSec) || 90)) * 1000;
    return this._waitForJobOrTimeout(jobId, Math.max(0, waitStarted + clampedWaitMs - performance.now()));
  }

  async waitJob(jobId, { waitSec = 90, steer = null, cancel = false } = {}) {
    const waitStarted = performance.now();
    const rt = this._jobRuntime.get(jobId);
    const existing = this.store.getJob(jobId);
    if (!existing) {
      throw Object.assign(new Error(`Job not found: ${jobId}`), { statusCode: 404 });
    }
    const steerText = String(steer || '').trim();
    if (!rt) {
      return {
        ...this._buildJobToolResult(existing),
        ...(steerText ? { steerDelivered: false, steerRejectedReason: 'job_already_finished' } : {}),
        ...(cancel ? { cancelAccepted: false, alreadyFinished: true } : {}),
      };
    }

    if (cancel) {
      if (rt.turnEnded) {
        return { ...await this._waitForJobOrTimeout(jobId, 3000), cancelAccepted: false, alreadyFinished: true };
      }
      let cancelError = null;
      if (!rt.cancelled) {
        const request = rt.cancelRequest ??= Promise.resolve().then(() => this._requestJobCancellation(rt));
        try {
          await request;
        } catch (err) {
          cancelError = err?.message || String(err);
        } finally {
          if (rt.cancelRequest === request) rt.cancelRequest = null;
        }
      }
      const result = await this._waitForJobOrTimeout(jobId, 3000);
      if (result.status !== 'running' && result.status !== 'cancelled') {
        return { ...result, cancelAccepted: false, alreadyFinished: true };
      }
      if (cancelError !== null && result.status === 'running') {
        return { ...result, cancelAccepted: false, cancelError };
      }
      return { ...result, cancelAccepted: true };
    }

    if (steerText) {
      const ack = await this.steerJob(jobId, steerText);
      if (!ack.steerDelivered) return { ...this._buildJobToolResult(this.store.getJob(jobId)), ...ack };
    }

    const clampedWaitMs = Math.max(5, Math.min(120, Number(waitSec) || 90)) * 1000;
    const result = await this._waitForJobOrTimeout(jobId, Math.max(0, waitStarted + clampedWaitMs - performance.now()));
    return steerText ? { ...result, steerDelivered: true } : result;
  }

  async steerJob(jobId, text) {
    const rt = this._jobRuntime.get(jobId);
    if (!rt || rt.turnEnded) {
      if (!this.store.getJob(jobId)) throw Object.assign(new Error('Job not found'), { statusCode: 404 });
      return { jobId, steerDelivered: false, steerRejectedReason: 'job_already_finished' };
    }
    if (!rt.turnId) throw Object.assign(new Error(`Job ${jobId} is still initializing turn; try steering again in a moment.`), { statusCode: 409 });
    await this.client.steerTurn({ threadId: rt.threadId, expectedTurnId: rt.turnId, input: [{ type: 'text', text }] });
    this.store.appendAction(jobId, 'steer', 'steer', text.slice(0, 140), text);
    return { jobId, steerDelivered: true };
  }

  async _requestJobCancellation(rt) {
    this.store.appendAction(rt.jobId, 'control', 'cancel');
    let turnId = rt.turnId;
    if (!turnId && rt.turnStartPromise) {
      const result = await rt.turnStartPromise;
      turnId = rt.turnId || result?.turn?.id;
    }
    if (rt.threadId && turnId) {
      await this.client.interruptTurn({ threadId: rt.threadId, turnId });
    } else if (rt.turnStartPromise) {
      throw new Error('Codex 未返回可中断的轮次标识');
    }
    rt.cancelled = true;
  }

  async _waitForJobOrTimeout(jobId, waitMs) {
    const rt = this._jobRuntime.get(jobId);
    if (!rt) {
      return this._buildJobToolResult(this.store.getJob(jobId));
    }
    let timer;
    try {
      await Promise.race([
        rt.donePromise,
        new Promise((resolveWait) => {
          timer = setTimeout(resolveWait, waitMs);
          timer.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    const latest = this.store.getJob(jobId);
    return this._buildJobToolResult(latest);
  }

  async _executeJob(rt, opts) {
    const {
      conversationId,
      fullPrompt,
      cwd,
      model,
      reasoningEffort,
      sandbox,
      sessionKey,
      outputSchema,
      idleTimeoutSec,
      maxRuntimeSec,
    } = opts;

    let gitBefore;
    let gitAfter;
    let watchdog = null;
    const stopIfCancelled = () => {
      if (rt.cancelled) throw new Error('Job cancelled before the turn started.');
    };

    try {
      if (sandbox !== 'read-only' || isInsideGitWorktree(cwd)) gitBefore = await captureGitSnapshot(cwd);
      stopIfCancelled();
      this.store.mutateActiveJob(rt.jobId, { phase: 'connecting' });
      this.store.appendAction(rt.jobId, 'system', 'connect');
      await this.client.ensureStarted();
      stopIfCancelled();

      let threadRes;
      // Defer an automatic override if the server's implicit model may not support it.
      const deferEffort = !model && this._modelsCache.some((m) =>
        Array.isArray(m.supportedReasoningEfforts) && !m.supportedReasoningEfforts.includes(reasoningEffort));
      const threadConfig = reasoningEffort && !deferEffort ? { model_reasoning_effort: reasoningEffort } : null;
      if (rt.threadId) {
        this.store.mutateActiveJob(rt.jobId, { phase: 'resuming_thread' });
        this.store.appendAction(rt.jobId, 'thread', 'resumeThread', rt.threadId);
        threadRes = await this.client.resumeThread({
          threadId: rt.threadId,
          cwd,
          model,
          sandbox,
          approvalPolicy: 'never',
          developerInstructions: FILE_INSTRUCTIONS,
          config: threadConfig,
        });
      } else {
        this.store.mutateActiveJob(rt.jobId, { phase: 'starting_thread' });
        this.store.appendAction(rt.jobId, 'thread', 'createThread', `${model || 'default'}, ${reasoningEffort || 'default'}, ${sandbox}`);
        threadRes = await this.client.startThread({
          cwd,
          model,
          sandbox,
          approvalPolicy: 'never',
          developerInstructions: FILE_INSTRUCTIONS,
          config: threadConfig,
        });
      }

      rt.usageBaseline = normalizeTokenUsage(threadRes?.thread?.tokenUsage?.total ?? threadRes?.tokenUsage?.total)
        || (rt.threadId ? null : ZERO_USAGE);
      rt.previousTotalUsage = rt.usageBaseline;
      const tid = threadRes?.thread?.id || rt.threadId;
      if (!tid) throw new Error('Codex did not return a thread ID.');

      if (rt.threadId && rt.threadId !== tid) throw new Error('Codex resumed a different thread.');
      const owner = this._threadOwners.get(tid);
      if (owner && owner !== rt.jobId) throw new Error('Codex returned a thread owned by another job.');
      this._threadOwners.set(tid, rt.jobId);
      rt.threadId = tid;
      if (conversationId) this.store.updateConversationState(conversationId, { lastThreadId: tid });

      let resolvedModel = model || concreteChoice(threadRes?.model) || concreteChoice(this._configDefaults.model) || 'default';
      let resolvedEffort = reasoningEffort || concreteChoice(threadRes?.reasoningEffort) || concreteChoice(this._configDefaults.model_reasoning_effort) || 'default';
      // An implicit model can first become known in the thread/start or thread/resume response.
      if (!model && resolvedModel !== 'default' && resolvedEffort !== 'default') {
        const checked = resolveModelEffort(this._modelsCache, resolvedModel, resolvedEffort, opts);
        if (checked.effectiveEffortUnsupported) throw new Error(checked.effortIncompatibleReason);
        resolvedModel = checked.model;
        resolvedEffort = checked.reasoningEffort;
        if (checked.modelFallbackReason) this.store.mutateActiveJob(rt.jobId, { modelFallbackReason: checked.modelFallbackReason });
      }
      this.store.mutateActiveJob(rt.jobId, {
        threadId: tid,
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        phase: 'running_turn',
      });
      this.store.saveThreadMeta(tid, {
        sessionKey,
        cwd,
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        sandbox,
        conversationId: conversationId || null,
        conversationTitle: this.store.getConversationMeta(conversationId)?.title || '',
        updatedAt: new Date().toISOString(),
      });
      if (rt.alias) this._sessionMap.set(rt.alias, tid);
      stopIfCancelled();

      const turnCompletePromise = new Promise((resolveTurn, rejectTurn) => {
        rt.resolveTurn = resolveTurn;
        rt.rejectTurn = rejectTurn;
      });
      // Notifications can arrive before the turn/start response is awaited below.
      void turnCompletePromise.catch(() => {});

      rt.turnStartedMono = rt.inferenceStartedMono = performance.now();
      rt.earlyNotifications = [];
      rt.turnStartPromise = this.client.startTurn({
        threadId: tid,
        input: [{ type: 'text', text: fullPrompt }],
        cwd,
        model: resolvedModel === 'default' ? null : resolvedModel,
        effort: resolvedEffort === 'default' ? null : resolvedEffort,
        sandboxPolicy: toSandboxPolicy(sandbox, cwd),
        approvalPolicy: 'never',
        outputSchema,
      });

      const turnStartRes = await rt.turnStartPromise;
      rt.turnId = turnStartRes?.turn?.id;
      if (!rt.turnId) throw new Error('Codex did not return a turn ID.');
      this.store.appendAction(rt.jobId, 'turn', 'startTurn', rt.turnId);
      for (const event of rt.earlyNotifications) this._onCodexNotification(event);
      rt.earlyNotifications = null;

      const startedMono = Date.now();
      const hasIdleLimit = Number(idleTimeoutSec) > 0;
      const hasMaxLimit = Number(maxRuntimeSec) > 0;
      watchdog = setInterval(() => {
        const lastActivity = this.store.lastActivityAt(rt.jobId);
        if (lastActivity == null) return;
        const idleSec = (Date.now() - lastActivity) / 1000;
        const totalSec = (Date.now() - startedMono) / 1000;
        if (hasIdleLimit && idleSec > idleTimeoutSec) {
          this.client.interruptTurn({ threadId: tid, turnId: rt.turnId }).catch(() => {});
          rt.rejectTurn?.(new Error(`Codex produced no activity for ${Math.round(idleSec)}s (idleTimeoutSec=${idleTimeoutSec}).`));
        } else if (hasMaxLimit && totalSec > maxRuntimeSec) {
          this.client.interruptTurn({ threadId: tid, turnId: rt.turnId }).catch(() => {});
          rt.rejectTurn?.(new Error(`Codex exceeded maxRuntimeSec=${maxRuntimeSec}s.`));
        }
      }, 4000);
      watchdog.unref?.();

      const turnResult = await turnCompletePromise;
      gitAfter = await workspaceChangesSince(gitBefore, cwd);

      const finalText = (rt.finalMessages.length > 0 ? rt.finalMessages : rt.allMessages)
        .join('\n\n')
        .trim() || this.store.getActiveJob(rt.jobId)?.liveText?.trim() || '';

      this.store.finishJob(rt.jobId, {
        status: turnResult?.status === 'cancelled' ? 'cancelled' : 'completed',
        responseText: finalText,
        ...finishChanges(rt, gitAfter),
        tokenUsage: rt.tokenUsage,
        tokenUsageScopes: rt.tokenUsageScopes,
        speed: clearStreamSpeed(rt),
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        threadId: tid,
      }, { deferBusy: true });

      // Refresh quota asynchronously after completion
      void this.warmMetadata({ quotaOnly: true });
    } catch (err) {
      rt.turnEnded = true;
      if (!gitAfter && rt.turnStartedMono !== null) gitAfter = await workspaceChangesSince(gitBefore, cwd);
      const status = rt.cancelled ? 'cancelled' : 'failed';
      this.store.finishJob(rt.jobId, {
        status,
        error: err?.message || String(err),
        ...finishChanges(rt, gitAfter || []),
        tokenUsage: rt.tokenUsage,
        tokenUsageScopes: rt.tokenUsageScopes,
        speed: clearStreamSpeed(rt),
        threadId: rt.threadId,
      }, { deferBusy: true });
    } finally {
      clearInterval(watchdog);
      this._releaseJobLocks(rt.jobId, rt.threadId, rt.alias);
      this._jobRuntime.delete(rt.jobId);
      this.lastJobEndedAt = Date.now();
    }
  }

  _recordStreamDelta(rt, chars, mono) {
    const speed = rt.speed;
    if (!speed) return null;

    const deltas = rt.streamDeltas;
    while (deltas.length && deltas[0].mono <= mono - STREAM_WINDOW_MS) deltas.shift();
    const last = deltas.at(-1);
    // Keep at most one bucket per 100 ms even during bursts of small deltas.
    if (last && mono - last.mono < 100) last.chars += chars;
    else deltas.push({ mono, chars });
    const streamedChars = deltas.reduce((sum, delta) => sum + delta.chars, 0);
    const windowMs = Math.max(250, mono - deltas[0].mono);
    rt.speed = { ...speed, streamTps: tokensPerSecond(streamedChars / 3.2, windowMs), estimated: true };

    if (rt.streamTimer) rt.streamTimer.refresh();
    else {
      rt.streamTimer = setTimeout(() => {
        this.store.mutateActiveJob(rt.jobId, { speed: clearStreamSpeed(rt) }, { touch: false });
      }, STREAM_WINDOW_MS);
      rt.streamTimer.unref();
    }
    return rt.speed;
  }

  _onCodexNotification({ method, params, mono = performance.now() }) {
    const tid = params?.threadId || params?.turn?.threadId || null;
    const turnId = params?.turnId || params?.turn?.id || null;

    if (method === 'account/rateLimits/updated') {
      this._quotaCache = params;
      this._quotaFetchedAt = Date.now();
      return;
    }

    const rt = this._jobRuntime.get(this._threadOwners.get(tid));
    if (!rt || rt.turnEnded) return;
    if (!rt.turnId) {
      rt.earlyNotifications?.push({ method, params, mono });
      return;
    }
    // Legacy approval requests carry a thread ID only. All turn notifications must match both IDs.
    if (turnId !== rt.turnId && !(method === 'bridge/approvalDenied' && params.legacy && !turnId)) return;
    if (method === 'bridge/approvalDenied') {
      this.store.upsertStep(rt.jobId, `approval_denied_${params.kind}`, {
        kind: 'approval', action: params.kind === 'command' ? 'denyCommand' : 'denyFile', target: 'Bridge 禁止自动授权',
      });
      return;
    }

    if (method === 'turn/started') {
      if (rt.turnStartedMono === null) rt.turnStartedMono = rt.inferenceStartedMono = mono;
      this.store.mutateActiveJob(rt.jobId, { phase: generationPhase(rt) });
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      recordUsage(rt, params?.tokenUsage, mono);
      if (rt.tokenUsage) this.store.mutateActiveJob(rt.jobId, {
        tokenUsage: rt.tokenUsage, tokenUsageScopes: rt.tokenUsageScopes, speed: rt.speed, phase: generationPhase(rt),
      });
      return;
    }

    if (method === 'turn/plan/updated') {
      this.store.mutateActiveJob(rt.jobId, { plan: params?.plan || params });
      this.store.appendAction(rt.jobId, 'plan', 'updatePlan');
      return;
    }

    if (method === 'turn/diff/updated' || method === 'turn/diff') {
      if (typeof params?.diff === 'string') {
        rt.diffText = params.diff.slice(0, 64_000);
        rt.diffTruncated = params.diff.length > rt.diffText.length;
        rt.diffFiles = diffFiles(params.diff);
        this.store.mutateActiveJob(rt.jobId, finishChanges(rt, []));
      }
      return;
    }

    const reasoningDelta = method === 'item/reasoning/summaryTextDelta' || method === 'item/reasoning/textDelta';
    if (method === 'item/agentMessage/delta' || reasoningDelta) {
      const delta = params?.delta || '';
      if (delta) {
        if (params?.itemId) {
          const text = `${rt.itemBuffers.get(params.itemId) || ''}${delta}`;
          rt.itemBuffers.set(params.itemId, reasoningDelta ? text.slice(-12_000) : text);
        }
        this.store.appendLiveDelta(rt.jobId, reasoningDelta ? 'reasoningBuffer' : 'liveText', delta);
        recordModelActivity(rt, reasoningDelta ? 'reasoning' : 'agentMessage', mono, method);
        this.store.mutateActiveJob(rt.jobId, {
          phase: rt.modelPhase,
          speed: this._recordStreamDelta(rt, delta.length, mono),
        }, { touch: false });
      }
      return;
    }

    if (method === 'item/commandExecution/outputDelta' || method === 'command/exec/outputDelta') {
      const delta = String(params?.delta || '');
      if (params?.itemId && delta) {
        const nextOut = `${rt.itemBuffers.get(params.itemId) || ''}${delta}`.slice(-12_000);
        rt.itemBuffers.set(params.itemId, nextOut);
        this.store.upsertStep(rt.jobId, `cmd_${params.itemId}`, {
          kind: 'command',
          status: 'running',
          detail: nextOut,
        });
      }
      this.store.mutateActiveJob(rt.jobId, { phase: generationPhase(rt) });
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = params?.item || {};
      const kind = item.type || 'step';
      const done = method === 'item/completed';
      const isTool = LOCAL_TOOL_KINDS.has(kind);
      const isModel = kind === 'agentMessage' || kind === 'reasoning';
      const id = item.id || params.itemId;
      const itemId = (isTool ? updateToolTiming(rt, id, kind, done, mono) : id) || `${kind}_${Date.now().toString(36)}`;
      const buffered = rt.itemBuffers.get(itemId) || '';
      const patch = {};

      if (isModel) recordModelActivity(rt, kind, mono, method, buffered);
      if (isTool || isModel) {
        patch.phase = generationPhase(rt);
        patch.speed = rt.speed;
      }

      if (kind === 'commandExecution') {
        const step = commandStep(item);
        const output = String(item.aggregatedOutput || buffered || '');
        const exitCode = done && item.exitCode !== undefined && item.exitCode !== null ? Number(item.exitCode) : null;
        const status = done ? (exitCode && exitCode !== 0 ? 'failed' : 'done') : 'running';
        this.store.upsertStep(rt.jobId, `cmd_${itemId}`, {
          ...step, status,
          detail: output,
          exitCode,
        });
        if (done) rt.itemBuffers.delete(itemId);
      } else if (kind === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes.map((c) => c.path).filter(Boolean);
        for (const change of changes) {
          if (!change.path) continue;
          const kind = change.kind?.type || change.kind;
          const to = change.kind?.movePath || change.movePath;
          const file = to ? { path: to, from: change.path, status: 'R' }
            : { path: change.path, status: kind === 'add' ? 'A' : kind === 'delete' ? 'D' : 'M' };
          rt.itemFiles.set(file.path, file);
        }
        const patchText = changes.filter((c) => c.diff && c.path).map((c) =>
          c.diff.startsWith('diff --git ') ? c.diff : `diff --git a/${c.path} b/${c.kind?.movePath || c.path}\n${c.diff}`).join('\n');
        if (patchText) {
          rt.itemPatches.set(itemId, patchText.slice(0, 64_000));
          if (patchText.length > 64_000) rt.itemPatchTruncated.add(itemId);
          else rt.itemPatchTruncated.delete(itemId);
        }
        const shortNames = paths.map((p) => p.split(/[\\/]/).pop()).filter(Boolean);
        const detail = changes
          .map((c) => `${c.kind?.type || 'edit'} ${c.path || ''}${c.diff ? `\n${c.diff}` : ''}`)
          .join('\n\n');
        Object.assign(patch, finishChanges(rt, []));
        this.store.upsertStep(rt.jobId, `file_${itemId}`, {
          kind: 'file', action: 'edit', target: shortNames.join(', '),
          status: done ? 'done' : 'running',
          detail,
        });
      } else if (kind === 'agentMessage' && done) {
        const text = String(item.text || buffered || '');
        rt.itemBuffers.delete(itemId);
        if (text) {
          rt.allMessages.push(text);
          if (item.phase === 'final_answer') {
            rt.finalMessages.push(text);
          }
          const oneLine = text.replace(/\s+/g, ' ').trim();
          const preview = oneLine.length > 96 ? `${oneLine.slice(0, 93)}...` : oneLine;
          this.store.upsertStep(rt.jobId, `msg_${itemId}`, {
            kind: 'message', action: 'message', target: preview,
            status: 'done',
            detail: text,
          });
        }
      } else if (kind === 'reasoning') {
        if (done) {
          const text = extractReasoningSummary(item, buffered);
          rt.itemBuffers.delete(itemId);
          const oneLine = text.replace(/\s+/g, ' ').trim();
          const preview = oneLine ? (oneLine.length > 88 ? `${oneLine.slice(0, 85)}...` : oneLine) : '完成一轮推理思考';
          this.store.upsertStep(rt.jobId, `reason_${itemId}`, {
            kind: 'reasoning', action: 'reason', target: oneLine ? preview : '',
            status: 'done',
            detail: text,
          });
        }
      } else if (kind === 'mcpToolCall' || kind === 'webSearch') {
        const toolLabel = item.tool || item.name || item.query || kind;
        const detail = JSON.stringify({ arguments: item.arguments, result: item.result, query: item.query }, null, 2);
        this.store.upsertStep(rt.jobId, `${kind}_${itemId}`, {
          kind,
          status: done ? 'done' : 'running',
          action: kind === 'webSearch' ? 'searchWeb' : 'callTool', target: toolLabel,
          detail,
        });
      }
      if (Object.keys(patch).length) this.store.mutateActiveJob(rt.jobId, patch);
      return;
    }

    if (method === 'turn/completed') {
      rt.turnEnded = true;
      const turn = params?.turn || {};
      if (turn.tokenUsage && (!rt.tokenUsage || turn.tokenUsage.total || turn.tokenUsage.outputTokens != null || turn.tokenUsage.output_tokens != null)) {
        recordUsage(rt, turn.tokenUsage, mono);
      }
      this.store.mutateActiveJob(rt.jobId, {
        tokenUsage: rt.tokenUsage, tokenUsageScopes: rt.tokenUsageScopes, speed: clearStreamSpeed(rt),
      });
      const st = turn.status;
      if (st === 'completed') {
        rt.resolveTurn?.({ status: st });
      } else if (st === 'interrupted' && (rt.cancelled || rt.cancelRequest)) {
        rt.resolveTurn?.({ status: 'cancelled' });
      } else {
        const errMsg = turn?.error?.message || turn?.error || `Turn ended with status: ${st}`;
        rt.rejectTurn?.(new Error(String(errMsg)));
      }
      return;
    }

    if (method === 'error' && params?.willRetry === false) {
      rt.turnEnded = true;
      rt.rejectTurn?.(new Error(params?.error?.message || 'Codex stream error'));
      return;
    }

    // Any other non-terminal stream event for this active job counts as live activity
    if (method !== 'turn/completed') {
      this.store.touchActiveJob(rt.jobId);
    }
  }

  _onCodexDisconnected() {
    for (const rt of this._jobRuntime.values()) {
      rt.rejectTurn?.(new Error('codex app-server disconnected unexpectedly'));
    }
  }

  _buildJobToolResult(job) {
    if (!job) return { status: 'not_found' };
    const header = `[AGY-Codex-Bridge | Job: ${job.jobId} | Status: ${job.status} | Model: ${job.model || 'default'} | Effort: ${job.reasoningEffort || 'default'} | Sandbox: ${job.sandbox} | Thread: ${job.threadId || 'none'}]`;
    if (job.status === 'running') {
      return {
        header,
        jobId: job.jobId,
        status: 'running',
        phase: job.phase,
        model: job.model,
        reasoningEffort: job.reasoningEffort,
        sandbox: job.sandbox,
        threadId: job.threadId,
        elapsedSec: Math.round((Date.now() - job.startedMono) / 100) / 10,
        idleSec: Math.round((Date.now() - (job.lastActivityMono || Date.now())) / 100) / 10,
        recentSteps: (job.steps || []).slice(-6),
        livePreview: (job.liveText || '').slice(-1500),
        hint: 'Job is still running safely in the background. Call codex_wait with this jobId to continue waiting, steer, or cancel.',
      };
    }

    const fullText = job.responseText || job.liveText || '';
    const maxInline = 60_000;
    const truncated = fullText.length > maxInline;
    const jobFilePath = job.archivePending ? null : join(this.store.paths.jobsDir, `${job.jobId}.json`);
    const location = jobFilePath
      ? `full ${fullText.length} chars saved in ${jobFilePath} and visible in AGY-Codex-Bridge UI`
      : 'archive pending, use codex_wait to retrieve the file path';

    return {
      header,
      jobId: job.jobId,
      status: job.status,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      sandbox: job.sandbox,
      cwd: job.cwd,
      threadId: job.threadId,
      durationSec: Math.round((job.durationMs || 0) / 100) / 10,
      tokenUsage: job.tokenUsage || null, tokenUsageScopes: job.tokenUsageScopes,
      turnChanges: job.turnChanges, workspaceChanges: job.workspaceChanges, diffTruncated: job.diffTruncated,
      changedFiles: job.changedFiles || [],
      diffStat: job.diffStat || '',
      responseTruncated: truncated,
      fullResponseFile: jobFilePath,
      ...(job.archivePending && { archivePending: true }),
      response: truncated
        ? `${fullText.slice(0, 30_000)}\n\n... [middle omitted from MCP payload; ${location}] ...\n\n${fullText.slice(-15_000)}`
        : fullText,
      error: job.error || null,
    };
  }

  async manageThread({ action, threadId = null, sessionKey = null, cwd = null, conversationId = null }) {
    const cid = this.resolveTargetConversationId({ conversationId, cwd });
    const tid = threadId || (sessionKey && this._sessionMap.get(sessionAliasKey({ sessionKey, conversationId: cid, cwd: cwd || process.cwd() })));
    if (action === 'list') {
      return {
        threads: Object.values(this.store.getThreads()),
        activeJobs: this.store.listActiveJobs(),
      };
    }
    if (!tid) throw Object.assign(new Error('threadId or valid sessionKey is required'), { statusCode: 400 });
    if (action === 'read') {
      return this.client.readThread({ threadId: tid, includeTurns: true });
    }
    if (action === 'fork') {
      const parent = this.store.getThreads()[tid];
      const workspace = cwd || parent?.cwd;
      const forked = await this.client.forkThread({ threadId: tid, cwd: workspace });
      const newId = forked?.thread?.id;
      if (newId) {
        this.store.saveThreadMeta(newId, { cwd: forked.thread.cwd || forked.cwd || workspace,
          conversationId: parent?.conversationId || cid, forkedFrom: tid });
      }
      return forked;
    }
    if (!['compact', 'close'].includes(action)) {
      throw Object.assign(new Error(`Unsupported action: ${action}`), { statusCode: 400 });
    }
    if (this._threadOwners.has(tid)) {
      throw Object.assign(new Error('The thread is busy.'), { statusCode: 409 });
    }
    this._threadOwners.set(tid, action);
    try {
      if (action === 'compact') return await this.client.compactThread({ threadId: tid });
      try {
        await this.client.archiveThread({ threadId: tid });
      } catch (err) {
        const message = String(err?.message || err).replace(/^Codex RPC \[thread\/archive\] error:\s*/i, '').trim();
        const missing = /\bthread(?: (?:with )?id)?(?: [^\s:]+)? (?:(?:is |was )?not found|does not exist)\b|\bno (?:such thread|thread found)\b/i.test(message);
        const archived = /\bthread(?: (?:with )?id)?(?: [^\s:]+)? (?:is archived|(?:is |was |has )?already (?:been )?archived)\b|^already archived[.!]?$/i.test(message);
        if (!missing && !archived) throw err;
      }
      this.store.deleteThreadMeta(tid);
      for (const [key, mappedThread] of this._sessionMap) {
        if (mappedThread === tid) this._sessionMap.delete(key);
      }
      return { closed: true, threadId: tid };
    } finally {
      this._threadOwners.delete(tid);
    }
  }

  stopAcceptingJobs() {
    this._shuttingDown = true;
  }

  async shutdown() {
    this.stopAcceptingJobs();
    clearTimeout(this._pendingNewAccessTimer);
    const jobs = [...this._jobRuntime.values()];
    await Promise.allSettled(jobs.map(async (rt) => {
      if (rt.turnEnded) return;
      rt.cancelled = true;
      rt.rejectTurn?.(new Error('Bridge is shutting down'));
      if (rt.threadId && rt.turnId) {
        await this.client.interruptTurn({ threadId: rt.threadId, turnId: rt.turnId });
      }
    }));
    try { await this.client.shutdown(); }
    finally { await Promise.allSettled(jobs.map((rt) => rt.donePromise)); }
  }
}
