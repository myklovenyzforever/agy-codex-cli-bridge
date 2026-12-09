/**
 * @fileoverview Unified Control Hub managing Codex jobs, settings precedence, quota, and large-file context.
 */

import { execFile } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { promisify } from 'node:util';
import { CodexAppClient, readCachedModelsFallback, resolveCodexLaunchSpec } from './codex-client.mjs';
import { buildFileRefContext } from './file-tools.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORT, getWorkspaceMatches, normalizeWindowsPath, REASONING_EFFORTS, SANDBOX_MODES } from './paths.mjs';
import { BridgeStore, isConversationCapsuleVisible, mergeConversationHistory } from './store.mjs';

const execFileAsync = promisify(execFile);
const STREAM_WINDOW_MS = 3000;
const PENDING_NEW_ACCESS_TTL_MS = 30 * 60 * 1000;
const LOCAL_TOOL_KINDS = new Set(['commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']);
const AUTO_REASONING_EFFORTS = REASONING_EFFORTS.slice(0, REASONING_EFFORTS.indexOf(AUTO_MAX_REASONING_EFFORT) + 1);

function concreteChoice(value) {
  const choice = typeof value === 'string' ? value.trim() : '';
  return choice && choice !== AGENT_AUTO ? choice : null;
}

function normalizeDraftKey(raw) {
  return (typeof raw === 'string' && raw.trim()) || 'default';
}

function summarizeCommandText(rawCmd, output = '') {
  let s = String(rawCmd || '').trim();
  const out = String(output || '');
  if (!s) return '执行本地命令';
  const psMatch = s.match(/^(?:"[^"]*?(?:powershell|pwsh)(?:\.exe)?"|(?:powershell|pwsh)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-(?:Command|c)\s+([\s\S]+)$/i);
  if (psMatch) {
    s = psMatch[1].trim();
    if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
      s = s.slice(1, -1).trim();
    }
  }
  const combined = `${s}\n${out}`;
  if (/node\s+--test/i.test(s)) {
    const fileM = s.match(/([A-Za-z0-9_.-]+\.test\.m?js)/i);
    const passM = out.match(/pass\s+(\d+)/i);
    return `运行单元测试${fileM ? ` (${fileM[1]})` : ''}${passM ? ` · ${passM[1]} 项通过` : ''}`;
  }
  if (/node\s+--check/i.test(s)) {
    const files = Array.from(s.matchAll(/([A-Za-z0-9_.-]+\.(?:m?js|cjs))/gi)).map((m) => m[1]);
    return `检查代码语法${files.length ? ` (${files.slice(0, 2).join(', ')})` : ''}`;
  }
  if (/\brg\b|Select-String|grep\b/i.test(s)) {
    const patM = s.match(/(?:-n\s+|rg\s+)(?:-e\s+)?['"]([^'"]{1,36})['"]/);
    return `搜索定位代码${patM ? `：${patM[1]}` : ''}`;
  }
  if (/Get-Content/i.test(s)) {
    const pathM = s.match(/-?(?:Literal)?Path\s+['"]?([^'"\s]+)/i);
    const fname = pathM ? pathM[1].split(/[\\/]/).pop() : '';
    return `读取文件内容${fname ? `：${fname}` : ''}`;
  }
  if (/git\s+(status|diff|log|show)/i.test(s)) {
    return '查看 Git 仓库状态与代码改动';
  }
  if (/model-sel|effort-sel|native Windows dropdown|showPicker/i.test(combined)) {
    return '实机测试悬浮胶囊下拉选择框交互';
  }
  if (/toggle-aux-sidebar|side-panel-new-tab|plugins-submenu-item|Sidebar fixture/i.test(combined)) {
    return '实机测试点击打开右侧栏 Codex Bridge';
  }
  if (/Popover regression|renderPopover/i.test(combined)) {
    return '实机回归测试胶囊小窗与防重绘保护';
  }
  if (/DevToolsActivePort|Runtime\.evaluate/i.test(combined)) {
    return '通过调试端口检查 Antigravity 实时界面';
  }
  if (/Get-Process\s+Antigravity/i.test(s)) {
    return '检测本机 Antigravity 进程与窗口状态';
  }
  const lines = s.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const meaningful = lines.find((l) => !/^["']?@['"]?$/.test(l)) || lines[0] || s;
  const trimmed = meaningful.length > 72 ? `${meaningful.slice(0, 69)}...` : meaningful;
  return `执行命令 · ${trimmed}`;
}

function extractReasoningSummary(item, bufferedText) {
  const parts = [];
  if (Array.isArray(item?.summary)) {
    for (const entry of item.summary) {
      if (typeof entry === 'string' && entry.trim()) parts.push(entry.trim());
      else if (entry?.text && String(entry.text).trim()) parts.push(String(entry.text).trim());
    }
  } else if (typeof item?.summary === 'string' && item.summary.trim()) {
    parts.push(item.summary.trim());
  }
  if (Array.isArray(item?.content)) {
    for (const c of item.content) {
      if (typeof c === 'string' && c.trim()) parts.push(c.trim());
      else if (c?.text && String(c.text).trim()) parts.push(String(c.text).trim());
    }
  }
  const text = parts.join('\n').trim() || String(bufferedText || '').trim();
  return text;
}

const WINDOWS_LARGE_FILE_INSTRUCTIONS = [
  'You are running inside AGY-Codex-Bridge on Windows.',
  'CRITICAL FILE READING RULE: For files larger than 300 lines or 30 KB, NEVER dump the entire file at once.',
  'Instead: (1) use `rg -n` to locate matching symbols/sections first, and (2) read targeted 200-300 line slices via PowerShell `Get-Content -Encoding UTF8 -Path "<file>" | Select-Object -Skip <startMinus1> -First <count>` or a short `node -e` / `python` slice.',
  'Always quote Windows paths containing spaces or `&` characters.',
  'COMMUNICATION LANGUAGE: Unless the user prompt asks for another language, write concise Simplified Chinese for your intermediate progress commentary and final summary so the user can directly read what you investigated, edited, and verified.',
].join('\n');

function toSandboxPolicy(sandboxMode, { cwd, readableRoots = [] } = {}) {
  if (sandboxMode === 'danger-full-access') {
    return { type: 'dangerFullAccess' };
  }
  if (sandboxMode === 'read-only') {
    return { type: 'readOnly', networkAccess: false };
  }
  const roots = [];
  if (cwd) roots.push(normalizeWindowsPath(cwd));
  for (const r of readableRoots) {
    if (r) roots.push(normalizeWindowsPath(r));
  }
  return {
    type: 'workspaceWrite',
    writableRoots: Array.from(new Set(roots)),
    networkAccess: false,
  };
}

function normalizeTokenUsage(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const inputTokens = Number(raw.inputTokens ?? raw.input_tokens ?? 0);
  const cachedTokens = Number(raw.cachedInputTokens ?? raw.cached_input_tokens ?? 0);
  const outputTokens = Number(raw.outputTokens ?? raw.output_tokens ?? 0);
  const reasoningTokens = Number(raw.reasoningOutputTokens ?? raw.reasoning_output_tokens ?? 0);
  const totalTokens = Number(raw.totalTokens ?? raw.total_tokens ?? (inputTokens + outputTokens));
  return {
    inputTokens,
    cachedInputTokens: cachedTokens,
    outputTokens,
    reasoningOutputTokens: reasoningTokens,
    totalTokens,
  };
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

function recordModelOutput(rt, mono) {
  if (rt.llmStartedMono !== null) {
    rt.llmStartedAfterUsage = false;
    rt.pausedLlmMs = null;
  }
  return recordFirstOutput(rt, mono);
}

function clearStreamSpeed(rt) {
  clearTimeout(rt.streamTimer);
  rt.streamTimer = null;
  rt.streamDeltas.length = 0;
  if (rt.speed?.estimated) rt.speed = { ...rt.speed, streamTps: null, estimated: false };
  return rt.speed;
}

function recordStepSpeed(rt, last, total, mono) {
  const previous = rt.previousTotalUsage;
  const outputTokens = last ? last.outputTokens : total.outputTokens - (previous?.outputTokens ?? 0);
  if (total) rt.previousTotalUsage = total;
  else if (previous && Number.isFinite(outputTokens)) {
    rt.previousTotalUsage = {
      outputTokens: previous.outputTokens + outputTokens,
      totalTokens: previous.totalTokens + last.totalTokens,
    };
  }
  // Rate-limit updates can resend the same cumulative usage snapshot.
  if (total && previous && previous.totalTokens === total.totalTokens && previous.outputTokens === total.outputTokens) return rt.speed;

  const speed = recordFirstOutput(rt, mono);
  const elapsedMs = rt.pausedLlmMs ?? (rt.llmStartedMono === null ? null : mono - rt.llmStartedMono);
  if (!speed || elapsedMs === null || !Number.isFinite(outputTokens)) return speed;

  const stepMs = Math.max(80, elapsedMs);
  const stepTokens = Math.max(0, outputTokens);
  const currentTps = tokensPerSecond(stepTokens, stepMs);
  const turnTokens = speed.outputTokens + stepTokens;
  const llmDurationMs = speed.llmDurationMs + stepMs;
  clearStreamSpeed(rt);
  rt.speed = {
    ...rt.speed,
    currentTps,
    avgTps: tokensPerSecond(turnTokens, llmDurationMs),
    peakTps: Math.max(speed.peakTps ?? 0, currentTps),
    outputTokens: turnTokens,
    llmDurationMs,
    samples: speed.samples + 1,
  };
  rt.pausedLlmMs = null;
  rt.llmStartedMono = rt.activeToolIds.size === 0 ? mono : null;
  rt.llmStartedAfterUsage = rt.llmStartedMono !== null;
  return rt.speed;
}

function activeToolPhase(rt) {
  const kinds = [...rt.activeToolIds.values()];
  if (kinds.includes('commandExecution')) return 'running_command';
  if (kinds.includes('fileChange')) return 'editing_files';
  return kinds.length ? 'running_tool' : null;
}

function updateToolTiming(rt, itemId, kind, done, mono) {
  if (done) {
    if (rt.activeToolIds.delete(itemId) && rt.activeToolIds.size === 0 && rt.turnStartedMono !== null) {
      // The gap between usage and its tool starting belongs to the tool handoff.
      if (rt.llmStartedAfterUsage) rt.pausedLlmMs = null;
      rt.llmStartedMono = mono;
      rt.llmStartedAfterUsage = false;
    }
  } else {
    rt.activeToolIds.set(itemId, kind);
    // Usage may arrive after a tool starts. Keep the inference time leading up to it.
    if (rt.llmStartedMono !== null) rt.pausedLlmMs ??= mono - rt.llmStartedMono;
    rt.llmStartedMono = null;
    clearStreamSpeed(rt);
  }
}

async function captureGitSnapshot(cwd) {
  if (!cwd || !existsSync(cwd)) return { isGit: false, statusMap: new Map() };
  try {
    const { stdout: top } = await execFileAsync('git', ['rev-parse', '--show-toplevel'], {
      cwd,
      timeout: 4000,
      windowsHide: true,
    });
    const gitRoot = top.trim();
    if (!gitRoot) return { isGit: false, statusMap: new Map() };
    const { stdout: statusOut } = await execFileAsync('git', ['--no-optional-locks', 'status', '--porcelain=v1', '-z', '-uall'], {
      cwd: gitRoot,
      timeout: 5000,
      windowsHide: true,
    });
    const statusMap = new Map();
    const entries = statusOut.split('\0');
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      if (entry.length < 4) continue;
      const code = entry.slice(0, 2);
      const file = entry.slice(3);
      let stats;
      try {
        stats = statSync(join(gitRoot, file), { throwIfNoEntry: false });
      } catch {
        // Keep the Git status even when this path cannot be stat'ed.
      }
      statusMap.set(file, { code, mtimeMs: stats?.mtimeMs ?? null, size: stats?.size ?? null });
      // Porcelain -z lists the destination first, then the source for a rename or copy.
      if (/[RC]/.test(code)) i++;
    }
    return { isGit: true, gitRoot, statusMap };
  } catch {
    return { isGit: false, statusMap: new Map() };
  }
}

async function computeGitDiffSummary(beforeSnap, cwd) {
  if (!beforeSnap?.isGit) return { changedFiles: [], diffStat: '' };
  const afterSnap = await captureGitSnapshot(cwd);
  if (!afterSnap.isGit) return { changedFiles: [], diffStat: '' };

  const changedFiles = [];
  const paths = new Set([...afterSnap.statusMap.keys(), ...beforeSnap.statusMap.keys()]);
  for (const file of paths) {
    const before = beforeSnap.statusMap.get(file);
    const after = afterSnap.statusMap.get(file);
    if (before && after && before.code === after.code && before.mtimeMs === after.mtimeMs && before.size === after.size) continue;
    const status = after ? after.code.trim() : (existsSync(join(afterSnap.gitRoot, file)) ? 'M' : 'D');
    changedFiles.push({ path: file, status });
  }
  if (changedFiles.length === 0) return { changedFiles, diffStat: '' };

  let diffStat = '';
  try {
    const { stdout } = await execFileAsync('git', ['--literal-pathspecs', 'diff', '--stat', '--', ...changedFiles.map((file) => file.path)], {
      cwd: afterSnap.gitRoot,
      timeout: 5000,
      windowsHide: true,
    });
    diffStat = stdout.trim();
  } catch {
    // ignore
  }
  return { changedFiles, diffStat };
}

export class CodexBridgeHub {
  constructor({ dataDir } = {}) {
    this.store = new BridgeStore(dataDir);
    this.client = new CodexAppClient();
    this._modelsCache = readCachedModelsFallback();
    this._modelsFetchedAt = 0;
    this._quotaCache = null;
    this._quotaFetchedAt = 0;
    this._configDefaults = { model: null, model_reasoning_effort: null };
    this._accountInfo = null;
    this._activeConversationId = null;
    this._pendingNewAccess = new Map();
    this._pendingNewAccessRevision = Date.now() * 1000;
    this._pendingNewAccessTimer = null;
    this._jobRuntime = new Map(); // jobId -> { promise, resolveWaiters, threadId, turnId, finalMessages, allMessages }
    this._activeThreadSet = new Set();
    this._sessionMap = new Map(); // sessionKey -> threadId

    for (const [tid, meta] of Object.entries(this.store.getThreads())) {
      if (meta?.sessionKey) this._sessionMap.set(meta.sessionKey, tid);
    }

    this.client.on('notification', (ev) => this._onCodexNotification(ev));
    this.client.on('disconnected', () => this._onCodexDisconnected());
  }

  async warmMetadata({ force = false } = {}) {
    const now = Date.now();
    const shouldRefresh = force || now - this._modelsFetchedAt > 60_000;
    if (!shouldRefresh && this._quotaCache) return;

    try {
      await this._refreshMetadata();
    } catch {
      // keep cached fallback
    }
  }

  async _refreshMetadata({ requireModelList = false, requireRateLimits = false } = {}) {
    const modelRequest = this.client.listModels();
    const quotaRequest = this.client.readRateLimits();
    const [models, rateLimits, cfgRes, acctRes] = await Promise.all([
      requireModelList ? modelRequest : modelRequest.catch(() => null),
      requireRateLimits ? quotaRequest : quotaRequest.catch(() => null),
      this.client.readConfig().catch(() => null),
      this.client.readAccount().catch(() => null),
    ]);
    if (Array.isArray(models) && (models.length > 0 || requireModelList)) {
      this._modelsCache = models;
      this._modelsFetchedAt = Date.now();
    }
    if (rateLimits || requireRateLimits) {
      this._quotaCache = rateLimits;
      this._quotaFetchedAt = Date.now();
    }
    if (cfgRes?.config) {
      this._configDefaults = {
        model: concreteChoice(cfgRes.config.model),
        model_reasoning_effort: concreteChoice(cfgRes.config.model_reasoning_effort),
      };
    }
    if (acctRes) {
      this._accountInfo = acctRes;
    }
    return { models, acctRes };
  }

  async testConnection({ conversationId } = {}) {
    try {
      // If resolution falls back to a command name, the live RPC checks that it can launch.
      resolveCodexLaunchSpec(this.client.env);
      const startedAt = Date.now();
      const { models, acctRes } = await this._refreshMetadata({ requireModelList: true });
      const apiLatencyMs = Math.max(0, Date.now() - startedAt);
      if (acctRes?.requiresOpenaiAuth && !acctRes?.account) {
        throw new Error('Codex CLI 尚未登录，请运行 codex login 后重试。');
      }

      const cid = this.getConversationAccess(conversationId).conversationId;
      const effective = this.resolveEffectiveParams({ conversationId: cid });
      const model = effective.model || 'auto';
      const reasoningEffort = effective.reasoningEffort || 'auto';
      const modelListed = models.some((entry) => entry.id === model);
      const unassignedAutoModel = effective.agentAutoModel && model === 'auto';
      const note = modelListed || unassignedAutoModel ? '' : ' · 模型未在列表';
      const modelLabel = effective.agentAutoModel ? (unassignedAutoModel ? '智能选模' : `智能选模（${model}）`) : model;
      const effortLabel = effective.agentAutoReasoningEffort ? `智能调档（最高 ${AUTO_MAX_REASONING_EFFORT}）` : reasoningEffort;
      return {
        ok: true, model, reasoningEffort, apiLatencyMs, modelListed, cliFound: true,
        appServerConnected: Boolean(this.client.getDiagnostics?.()?.connected ?? this.client.diagnostics?.connected),
        quota: this._quotaCache,
        message: `连接正常 · ${modelLabel} / ${effortLabel} · ${apiLatencyMs}ms${note}`,
      };
    } catch (err) {
      return { ok: false, error: err?.message || '连接测试失败。' };
    }
  }

  setActiveConversation(conversationId) {
    const cid = String(conversationId || '').trim();
    if (cid && cid.length <= 128) {
      this._activeConversationId = cid;
    }
  }

  upsertConversationMeta(conversationId, patch) {
    this.store.syncPanelEventsMeta();
    return this.store.upsertConversationMeta(conversationId, patch);
  }

  resolveTargetConversationId({ conversationId = null, cwd = null } = {}) {
    const explicit = String(conversationId || '').trim();
    if (explicit) return explicit;
    const activeId = this._activeConversationId;
    if (!cwd) return activeId || null;

    this.store.syncPanelEventsMeta();
    if (activeId) {
      const active = this.store.getConversationState(activeId);
      if (!active?.workspacePath || getWorkspaceMatches(cwd, [active]).length) return activeId;
    }

    const matches = getWorkspaceMatches(cwd, Object.values(this.store.getConversations()));
    matches.sort((a, b) => Number(b.exact) - Number(a.exact) || b.meta.updatedAt - a.meta.updatedAt);
    return matches[0]?.meta.conversationId || null;
  }

  getConversationAccess(conversationId = null, { fallbackToActive = true } = {}) {
    const settings = this.store.getSettings();
    const explicitCid = String(conversationId || '').trim();
    const targetCid = explicitCid || (fallbackToActive ? this._activeConversationId : null) || null;
    const conv = this.store.getConversationState(targetCid);
    const custom = typeof conv?.enabled === 'boolean';
    return {
      enabled: custom ? conv.enabled : settings.defaultCodexEnabled,
      conversationId: targetCid,
      scope: custom ? 'conversation' : targetCid ? 'conversation_default' : 'default',
      defaultCodexEnabled: settings.defaultCodexEnabled,
    };
  }

  _prunePendingNewAccess(now = Date.now()) {
    clearTimeout(this._pendingNewAccessTimer);
    this._pendingNewAccessTimer = null;
    let nextExpiry = Infinity;
    for (const [key, entry] of this._pendingNewAccess) {
      const expiresAt = entry.updatedAt + PENDING_NEW_ACCESS_TTL_MS;
      if (expiresAt <= now) {
        this._pendingNewAccess.delete(key);
        this._pendingNewAccessRevision++;
      } else {
        nextExpiry = Math.min(nextExpiry, expiresAt);
      }
    }
    if (Number.isFinite(nextExpiry)) {
      this._pendingNewAccessTimer = setTimeout(() => this._prunePendingNewAccess(), nextExpiry - now);
      this._pendingNewAccessTimer.unref();
    }
  }

  getPendingNewAccessMap() {
    this._prunePendingNewAccess();
    return Object.fromEntries(Array.from(this._pendingNewAccess, ([key, entry]) => [key, { ...entry }]));
  }

  claimPendingNewAccess(conversationId, { draftKey, cwd, explicit = false } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) return null;
    this._prunePendingNewAccess();
    if (!this._pendingNewAccess.size) return null;
    const conv = this.store.getConversationState(cid);
    let entry;
    if (explicit) {
      entry = this._pendingNewAccess.get(normalizeDraftKey(draftKey)) || this._pendingNewAccess.get('default');
    } else {
      const entries = Array.from(this._pendingNewAccess.values()).reverse();
      const workspace = cwd || conv?.workspacePath;
      entry = entries.find((item) => getWorkspaceMatches(workspace, [item]).some((match) => match.exact))
        || entries.find((item) => !item.workspacePath)
        || entries[0];
    }
    if (!entry) return null;
    const isBrandNewAfterArmed = !conv || (conv.enabled === null && Number(conv.createdAt) >= entry.armedAt);
    if (!isBrandNewAfterArmed) return null;

    // Keep the check, synchronous store write and one-time consumption in the same event-loop turn.
    const saved = this.store.setConversationPermission(cid, entry.enabled);
    if (saved) {
      this._pendingNewAccess.delete(entry.draftKey);
      this._pendingNewAccessRevision++;
      this._prunePendingNewAccess();
    }
    return saved;
  }

  setConversationAccess({
    conversationId = null, enabled, defaultCodexEnabled,
    pendingNewConversation = false, claimPendingNew = false, draftKey, workspacePath,
  } = {}) {
    const explicitCid = String(conversationId || '').trim();
    if (pendingNewConversation === true) {
      if (typeof enabled === 'boolean') {
        const key = normalizeDraftKey(draftKey);
        if (enabled === this.store.getSettings().defaultCodexEnabled) {
          if (this._pendingNewAccess.delete(key)) this._pendingNewAccessRevision++;
        } else {
          const now = Date.now();
          this._pendingNewAccess.delete(key);
          this._pendingNewAccess.set(key, {
            enabled, draftKey: key, workspacePath: normalizeWindowsPath(workspacePath) || null,
            armedAt: now, updatedAt: now,
          });
          this._pendingNewAccessRevision++;
        }
      }
      return this._conversationResponse(null);
    }
    if (claimPendingNew === true) {
      this.claimPendingNewAccess(explicitCid, { draftKey, explicit: true });
      return this._conversationResponse(explicitCid || null);
    }
    if (explicitCid) this.setActiveConversation(explicitCid);
    const targetCid = explicitCid || this._activeConversationId || null;

    if (typeof defaultCodexEnabled === 'boolean') {
      this.store.updateSettings({ defaultCodexEnabled });
    }
    if (typeof enabled === 'boolean') {
      this.store.setConversationPermission(targetCid, enabled);
    }
    return this._conversationResponse(targetCid);
  }

  async getModelsAndQuota({ force = false, conversationId = null, requireRateLimits = force, cwd, claimPendingNew = true } = {}) {
    if (claimPendingNew && conversationId) this.claimPendingNewAccess(conversationId, { cwd });
    if (requireRateLimits) await this._refreshMetadata({ requireRateLimits });
    else await this.warmMetadata({ force });
    const settings = this.store.getSettings();
    const visibleModels = this._modelsCache.filter((m) => !m.hidden);
    const codexAccess = this.getConversationAccess(conversationId);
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
      health: this._getHealth(diagnostics),
    };
  }

  _getHealth(diagnostics) {
    const account = this._accountInfo?.account;
    return {
      cliFound: Boolean(diagnostics?.resolvedBin),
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

  resolveEffectiveParams({ conversationId = null, model = null, reasoningEffort = null, sandbox = null, forceModel = false } = {}) {
    const settings = this.store.getSettings();
    const conv = this.store.getConversationState(conversationId);
    const uiLock = typeof conv?.uiLockOverride === 'boolean' ? conv.uiLockOverride : settings.defaultUiLockOverride;
    const forced = forceModel === true;
    const locked = uiLock && !forced;
    const prefModel = conv?.model || settings.defaultModel;
    const prefEffort = conv?.reasoningEffort || settings.defaultReasoningEffort;
    const prefSandbox = conv?.sandbox || settings.defaultSandbox;
    const agentAutoModel = prefModel === AGENT_AUTO;
    const agentAutoReasoningEffort = prefEffort === AGENT_AUTO;
    const fixedModel = agentAutoModel ? null : prefModel;
    const fixedEffort = agentAutoReasoningEffort ? null : prefEffort;
    const cleanModel = concreteChoice(model);
    const cleanEffort = REASONING_EFFORTS.includes(reasoningEffort) ? reasoningEffort : null;
    const cleanSandbox = SANDBOX_MODES.includes(sandbox) ? sandbox : null;

    const chosenModel = (locked && fixedModel) || cleanModel || fixedModel || concreteChoice(this._configDefaults.model);
    let chosenEffort = (locked && fixedEffort) || cleanEffort || fixedEffort
      || concreteChoice(this._configDefaults.model_reasoning_effort) || (agentAutoReasoningEffort ? 'high' : null);
    const capAutoEffort = agentAutoReasoningEffort && !(forced && cleanEffort);
    if (capAutoEffort && chosenEffort === 'ultra') chosenEffort = AUTO_MAX_REASONING_EFFORT;

    const meta = chosenModel && this._modelsCache.find((m) => m.id === chosenModel);
    const supported = meta?.supportedReasoningEfforts;
    if (chosenEffort && Array.isArray(supported) && supported.length && !supported.includes(chosenEffort)) {
      if (capAutoEffort) {
        const allowed = AUTO_REASONING_EFFORTS.filter((effort) => supported.includes(effort));
        // Keep the capped choice if every supported effort is above the cap.
        chosenEffort = allowed.includes(meta.defaultReasoningEffort) ? meta.defaultReasoningEffort : (allowed.at(-1) || chosenEffort);
      } else {
        chosenEffort = concreteChoice(meta.defaultReasoningEffort) || supported.find((effort) => concreteChoice(effort)) || chosenEffort;
      }
    }

    return {
      model: chosenModel,
      reasoningEffort: chosenEffort,
      sandbox: locked ? prefSandbox : cleanSandbox || prefSandbox,
      agentAutoModel,
      agentAutoReasoningEffort,
      maxAutoReasoningEffort: AUTO_MAX_REASONING_EFFORT,
      source: !forced && (agentAutoModel || agentAutoReasoningEffort) ? 'agent_auto' : (locked ? 'ui_lock' : 'merged'),
    };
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

  _conversationResponse(cid, groups = []) {
    const settings = this.store.getSettings();
    const states = new Map(Object.entries(this.store.getAllConversationStates()));
    for (const group of groups) {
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
      pendingNewAccess: this.getPendingNewAccessMap(), pendingNewAccessRevision: this._pendingNewAccessRevision,
      codexAccess: this.getConversationAccess(cid), configDefaults: this._configDefaults,
      effectiveDefaults: conversationState?.effectiveDefaults || this.resolveEffectiveParams({}),
    };
  }

  async updateConversationState(conversationId, patch = {}, { setAsDefault = false, syncNow = false } = {}) {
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
    return this._conversationResponse(conv.conversationId);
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

  async getState({
    historyLimit = 120, search = '', model = '',
    conversationId = null, workspacePath = null, conversationTitle = null,
  } = {}) {
    // Non-blocking warm if stale
    void this.warmMetadata({ force: false });
    const cid = String(conversationId || '').trim() || null;
    if (cid) this.upsertConversationMeta(cid, { workspacePath, title: conversationTitle });
    const limit = Math.max(1, Math.min(200, Number(historyLimit) || 120));
    const activeJobs = this.store.listActiveJobs();
    const groups = this.store.listConversationGroups({ limitPerConv: Math.max(50, limit), search, model });
    const visibleModels = this._modelsCache.filter((m) => !m.hidden);
    const diagnostics = this.client.diagnostics;
    return {
      ...this._conversationResponse(cid, groups),
      now: new Date().toISOString(),
      models: visibleModels,
      quota: this._formatQuota(this._quotaCache),
      diagnostics,
      health: this._getHealth(diagnostics),
      activeJobs,
      conversationActiveJobs: cid ? activeJobs.filter((job) => job.conversationId === cid) : activeJobs,
      conversationHistory: cid ? this.store.listConversationHistory(cid, { limit, search, model }) : [],
      history: mergeConversationHistory(groups, limit),
      conversationGroups: groups.map((group) => ({ ...group, history: group.history.slice(0, 50) })),
      conversations: this.store.getConversations(),
      threads: Object.values(this.store.getThreads()).slice(-30).reverse(),
    };
  }

  getJobDetail(jobId) {
    return this.store.getJob(jobId);
  }

  async startAndWaitJob(params = {}) {
    const {
      prompt,
      cwd,
      mode = 'code',
      files = [],
      readableRoots = [],
      threadId = null,
      sessionKey = null,
      conversationId = null,
      model = null,
      reasoningEffort = null,
      sandbox = null,
      forceModel = false,
      waitSec = null,
      outputSchema = null,
    } = params;

    const candidateCwd = cwd ? normalizeWindowsPath(cwd) : '';
    if (conversationId) this.claimPendingNewAccess(conversationId, { cwd: candidateCwd });
    const resolvedConvId = this.resolveTargetConversationId({ conversationId, cwd: candidateCwd });
    const access = this.getConversationAccess(resolvedConvId, { fallbackToActive: false });
    if (!access.enabled) {
      const convHint = access.conversationId ? `（对话 ${access.conversationId.slice(0, 8)}）` : '';
      const err = new Error(
        `CODEX_DISABLED: 当前对话${convHint}的 Codex 调用开关当前为【关闭】状态，已拒绝执行 codex_run。请勿重试或绕过，直接由 Antigravity 自行完成任务，或提示用户在顶栏悬浮胶囊左侧开关 / 右侧栏打开「当前对话调用 Codex 开关」。`
      );
      err.statusCode = 403;
      throw err;
    }

    if (!prompt || !String(prompt).trim()) {
      throw new Error('prompt is required');
    }
    const targetCwd = candidateCwd || process.cwd();
    if (!existsSync(targetCwd) || !statSync(targetCwd).isDirectory()) {
      throw new Error(`Working directory does not exist: ${targetCwd}`);
    }

    await this.warmMetadata({ force: false });
    const settings = this.store.getSettings();
    const resolved = this.resolveEffectiveParams({ conversationId: resolvedConvId, model, reasoningEffort, sandbox, forceModel });
    const effectiveMode = mode === 'ask' || mode === 'review' ? mode : 'code';
    const effectiveSandbox = effectiveMode === 'ask' || effectiveMode === 'review'
      ? (sandbox === 'danger-full-access' && resolved.sandbox === sandbox ? sandbox : 'read-only')
      : resolved.sandbox;

    let targetThreadId = threadId || (sessionKey ? this._sessionMap.get(sessionKey) || null : null);
    if (targetThreadId && this._activeThreadSet.has(targetThreadId)) {
      throw new Error(`Thread ${targetThreadId} already has an active turn running. Wait for or cancel it first.`);
    }

    const { contextBlock, inspectedFiles } = buildFileRefContext(files);
    const fullPrompt = `${String(prompt).trim()}${contextBlock}`;
    const jobId = `job_${Date.now().toString(36)}_${randomUUID().slice(0, 6)}`;

    this.store.createJob({
      jobId,
      mode: effectiveMode,
      prompt: fullPrompt,
      cwd: targetCwd,
      model: resolved.model,
      reasoningEffort: resolved.reasoningEffort,
      sandbox: effectiveSandbox,
      threadId: targetThreadId,
      sessionKey,
      conversationId: access.conversationId || resolvedConvId || null,
      conversationTitle: this.store.getConversationMeta(resolvedConvId)?.title || '',
      files: inspectedFiles,
      readableRoots,
    });

    const rt = {
      jobId,
      threadId: targetThreadId,
      turnId: null,
      allMessages: [],
      finalMessages: [],
      changedFiles: [],
      diffStat: '',
      diffText: '',
      tokenUsage: null,
      speed: null,
      turnStartedMono: null,
      llmStartedMono: null,
      llmStartedAfterUsage: false,
      pausedLlmMs: null,
      previousTotalUsage: null,
      activeToolIds: new Map(),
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
      sandbox: effectiveSandbox,
      readableRoots,
      sessionKey,
      outputSchema,
      idleTimeoutSec: settings.idleTimeoutSec,
      maxRuntimeSec: settings.maxRuntimeSec,
    });

    const clampedWaitMs = Math.max(5, Math.min(120, Number(waitSec ?? settings.defaultWaitSec) || 90)) * 1000;
    return this._waitForJobOrTimeout(jobId, clampedWaitMs);
  }

  async waitJob(jobId, { waitSec = 90, steer = null, cancel = false } = {}) {
    const rt = this._jobRuntime.get(jobId);
    const existing = this.store.getJob(jobId);
    if (!existing) {
      throw new Error(`Job not found: ${jobId}`);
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
      if (cancelError !== null && result.status === 'running') {
        return { ...result, cancelAccepted: false, cancelError };
      }
      return { ...result, cancelAccepted: true };
    }

    if (steerText) {
      if (!rt.threadId || !rt.turnId) {
        throw new Error(`Job ${jobId} is still initializing turn; try steering again in a moment.`);
      }
      await this.client.steerTurn({
        threadId: rt.threadId,
        expectedTurnId: rt.turnId,
        input: [{ type: 'text', text: steerText }],
      });
      this.store.appendStep(jobId, 'steer', `Steered: ${steerText.slice(0, 140)}`, steerText);
    }

    const clampedWaitMs = Math.max(5, Math.min(120, Number(waitSec) || 90)) * 1000;
    const result = await this._waitForJobOrTimeout(jobId, clampedWaitMs);
    return steerText ? { ...result, steerDelivered: true } : result;
  }

  async _requestJobCancellation(rt) {
    this.store.appendStep(rt.jobId, 'control', 'Cancellation requested by user/agent');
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
      readableRoots,
      sessionKey,
      outputSchema,
      idleTimeoutSec,
      maxRuntimeSec,
    } = opts;

    const gitBefore = sandbox === 'read-only' ? { isGit: false } : await captureGitSnapshot(cwd);
    let gitAfter;
    let watchdog = null;
    const stopIfCancelled = () => {
      if (rt.cancelled) throw new Error('Job cancelled before the turn started.');
    };

    try {
      stopIfCancelled();
      this.store.updateActiveJob(rt.jobId, { phase: 'connecting' });
      this.store.appendStep(rt.jobId, 'system', 'Connecting to local codex app-server');
      await this.client.ensureStarted();
      stopIfCancelled();

      let threadRes;
      if (rt.threadId) {
        this.store.updateActiveJob(rt.jobId, { phase: 'resuming_thread' });
        this.store.appendStep(rt.jobId, 'thread', `Resuming thread ${rt.threadId}`);
        threadRes = await this.client.resumeThread({
          threadId: rt.threadId,
          cwd,
          model,
          sandbox,
          approvalPolicy: 'never',
          developerInstructions: WINDOWS_LARGE_FILE_INSTRUCTIONS,
          config: reasoningEffort ? { model_reasoning_effort: reasoningEffort } : null,
        });
      } else {
        this.store.updateActiveJob(rt.jobId, { phase: 'starting_thread' });
        this.store.appendStep(rt.jobId, 'thread', `Starting thread (${model || 'default'}, ${reasoningEffort || 'default'}, ${sandbox})`);
        threadRes = await this.client.startThread({
          cwd,
          model,
          sandbox,
          approvalPolicy: 'never',
          developerInstructions: WINDOWS_LARGE_FILE_INSTRUCTIONS,
          config: reasoningEffort ? { model_reasoning_effort: reasoningEffort } : null,
        });
      }

      const tid = threadRes?.thread?.id || rt.threadId;
      if (!tid) throw new Error('Codex did not return a thread ID.');

      rt.threadId = tid;
      if (conversationId) this.store.updateConversationState(conversationId, { lastThreadId: tid });
      this._activeThreadSet.add(tid);
      if (sessionKey) this._sessionMap.set(sessionKey, tid);

      const resolvedModel = model || concreteChoice(threadRes?.model) || concreteChoice(this._configDefaults.model) || 'default';
      const resolvedEffort = reasoningEffort || concreteChoice(threadRes?.reasoningEffort) || concreteChoice(this._configDefaults.model_reasoning_effort) || 'default';
      this.store.updateActiveJob(rt.jobId, {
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
      stopIfCancelled();

      const turnCompletePromise = new Promise((resolveTurn, rejectTurn) => {
        rt.resolveTurn = resolveTurn;
        rt.rejectTurn = rejectTurn;
      });
      // Notifications can arrive before the turn/start response is awaited below.
      void turnCompletePromise.catch(() => {});

      rt.turnStartedMono = rt.llmStartedMono = performance.now();
      rt.turnStartPromise = this.client.startTurn({
        threadId: tid,
        input: [{ type: 'text', text: fullPrompt }],
        cwd,
        model: resolvedModel === 'default' ? null : resolvedModel,
        effort: resolvedEffort === 'default' ? null : resolvedEffort,
        sandboxPolicy: toSandboxPolicy(sandbox, { cwd, readableRoots }),
        approvalPolicy: 'never',
        outputSchema,
      });

      const turnStartRes = await rt.turnStartPromise;
      rt.turnId = turnStartRes?.turn?.id || rt.turnId;
      this.store.appendStep(rt.jobId, 'turn', `Turn started (${rt.turnId || 'pending'})`);

      const startedMono = Date.now();
      const hasIdleLimit = Number(idleTimeoutSec) > 0;
      const hasMaxLimit = Number(maxRuntimeSec) > 0;
      watchdog = setInterval(() => {
        const job = this.store.getActiveJob(rt.jobId);
        if (!job) return;
        const idleSec = (Date.now() - job.lastActivityMono) / 1000;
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
      gitAfter = await computeGitDiffSummary(gitBefore, cwd);

      const finalText = (rt.finalMessages.length > 0 ? rt.finalMessages : rt.allMessages)
        .join('\n\n')
        .trim() || this.store.getActiveJob(rt.jobId)?.liveText?.trim() || '';

      this.store.finishJob(rt.jobId, {
        status: turnResult?.status === 'cancelled' ? 'cancelled' : 'completed',
        responseText: finalText,
        changedFiles: gitAfter.changedFiles.length > 0 ? gitAfter.changedFiles : rt.changedFiles,
        diffStat: gitAfter.diffStat || rt.diffStat,
        diffText: rt.diffText,
        diffSource: rt.diffText ? 'turn' : (gitAfter.diffStat ? 'git' : null),
        tokenUsage: rt.tokenUsage || turnResult?.tokenUsage || null,
        speed: clearStreamSpeed(rt),
        model: resolvedModel,
        reasoningEffort: resolvedEffort,
        threadId: tid,
      });

      // Refresh quota asynchronously after completion
      void this.warmMetadata({ force: true });
    } catch (err) {
      if (!gitAfter && rt.turnStartedMono !== null) gitAfter = await computeGitDiffSummary(gitBefore, cwd);
      const status = rt.cancelled ? 'cancelled' : 'failed';
      this.store.finishJob(rt.jobId, {
        status,
        error: err?.message || String(err),
        changedFiles: gitAfter?.changedFiles.length ? gitAfter.changedFiles : rt.changedFiles,
        diffStat: gitAfter?.diffStat || rt.diffStat,
        diffText: rt.diffText,
        diffSource: rt.diffText ? 'turn' : (gitAfter?.diffStat ? 'git' : null),
        tokenUsage: rt.tokenUsage,
        speed: clearStreamSpeed(rt),
        threadId: rt.threadId,
      });
    } finally {
      clearInterval(watchdog);
      if (rt.threadId) this._activeThreadSet.delete(rt.threadId);
      this._jobRuntime.delete(rt.jobId);
    }
  }

  _findRuntimeByThreadTurn(threadId, turnId) {
    for (const rt of this._jobRuntime.values()) {
      if (threadId && rt.threadId !== threadId) continue;
      if (turnId && rt.turnId && rt.turnId !== turnId) continue;
      return rt;
    }
    return null;
  }

  _recordStreamDelta(rt, chars, mono) {
    const speed = recordModelOutput(rt, mono);
    if (!speed || rt.llmStartedMono === null) return speed;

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
        this.store.updateActiveJob(rt.jobId, { speed: clearStreamSpeed(rt) }, { touch: false });
      }, STREAM_WINDOW_MS);
      rt.streamTimer.unref();
    }
    return rt.speed;
  }

  _onCodexNotification({ method, params }) {
    const tid = params?.threadId || params?.turn?.threadId || null;
    const turnId = params?.turnId || params?.turn?.id || null;

    if (method === 'account/rateLimits/updated') {
      this._quotaCache = params;
      this._quotaFetchedAt = Date.now();
      return;
    }

    const rt = this._findRuntimeByThreadTurn(tid, turnId);
    if (!rt) return;
    const mono = performance.now();

    if (method === 'turn/started') {
      if (params?.turn?.id) rt.turnId = params.turn.id;
      if (rt.turnStartedMono === null) rt.turnStartedMono = rt.llmStartedMono = mono;
      this.store.updateActiveJob(rt.jobId, { phase: 'thinking' });
      return;
    }

    if (method === 'thread/tokenUsage/updated') {
      const raw = params?.tokenUsage;
      const last = normalizeTokenUsage(raw?.last);
      const flat = raw?.outputTokens != null || raw?.output_tokens != null ? raw : null;
      const total = normalizeTokenUsage(raw?.total ?? flat);
      const tu = last || total;
      if (tu) {
        rt.tokenUsage = tu;
        this.store.updateActiveJob(rt.jobId, { tokenUsage: tu, speed: recordStepSpeed(rt, last, total, mono) });
      }
      return;
    }

    if (method === 'turn/plan/updated') {
      this.store.updateActiveJob(rt.jobId, { plan: params?.plan || params });
      this.store.appendStep(rt.jobId, 'plan', 'Updated execution plan');
      return;
    }

    if (method === 'turn/diff/updated') {
      if (typeof params?.diff === 'string') {
        rt.diffText = params.diff.slice(0, 64_000);
        this.store.updateActiveJob(rt.jobId, { diffText: rt.diffText, diffSource: rt.diffText ? 'turn' : null });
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
        this.store.updateActiveJob(rt.jobId, {
          phase: activeToolPhase(rt) || (reasoningDelta ? 'thinking' : 'responding'),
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
      this.store.updateActiveJob(rt.jobId, { phase: 'running_command' });
      return;
    }

    if (method === 'item/started' || method === 'item/completed') {
      const item = params?.item || {};
      const kind = item.type || 'step';
      const done = method === 'item/completed';
      const itemId = item.id || `${kind}_${Date.now().toString(36)}`;
      const buffered = rt.itemBuffers.get(itemId) || '';
      const patch = {};

      if (LOCAL_TOOL_KINDS.has(kind)) {
        updateToolTiming(rt, itemId, kind, done, mono);
        patch.phase = activeToolPhase(rt) || 'thinking';
        patch.speed = rt.speed;
      } else if (done && (kind === 'agentMessage' || kind === 'reasoning')) {
        patch.speed = recordModelOutput(rt, mono);
      }

      if (kind === 'commandExecution') {
        const rawCmd = String(item.command || item.parsedCmd?.map((p) => p?.cmd).filter(Boolean).join(' && ') || '');
        const output = String(item.aggregatedOutput || buffered || '');
        const summary = summarizeCommandText(rawCmd, output);
        const exitCode = done && item.exitCode !== undefined && item.exitCode !== null ? Number(item.exitCode) : null;
        const status = done ? (exitCode && exitCode !== 0 ? 'failed' : 'done') : 'running';
        const label = exitCode && exitCode !== 0 ? `命令失败 (exit ${exitCode}) · ${summary}` : summary;
        this.store.upsertStep(rt.jobId, `cmd_${itemId}`, {
          kind: 'command',
          status,
          label,
          command: rawCmd,
          detail: output,
          exitCode,
        });
        if (done) rt.itemBuffers.delete(itemId);
      } else if (kind === 'fileChange') {
        const changes = Array.isArray(item.changes) ? item.changes : [];
        const paths = changes.map((c) => c.path).filter(Boolean);
        for (const p of paths) {
          if (!rt.changedFiles.some((x) => x.path === p)) {
            rt.changedFiles.push({ path: p, status: 'M' });
          }
        }
        const shortNames = paths.map((p) => p.split(/[\\/]/).pop()).filter(Boolean);
        const detail = changes
          .map((c) => `${c.kind?.type || 'edit'} ${c.path || ''}${c.diff ? `\n${c.diff}` : ''}`)
          .join('\n\n');
        patch.changedFiles = rt.changedFiles;
        this.store.upsertStep(rt.jobId, `file_${itemId}`, {
          kind: 'file',
          status: done ? 'done' : 'running',
          label: `${done ? '修改文件' : '正在修改文件'} · ${shortNames.join(', ') || 'files'}`,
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
            kind: 'message',
            status: 'done',
            label: preview || `Codex 说明 (${text.length} 字)`,
            detail: text,
          });
        }
      } else if (kind === 'reasoning') {
        patch.phase = activeToolPhase(rt) || 'thinking';
        if (done) {
          const text = extractReasoningSummary(item, buffered);
          rt.itemBuffers.delete(itemId);
          const oneLine = text.replace(/\s+/g, ' ').trim();
          const preview = oneLine ? (oneLine.length > 88 ? `${oneLine.slice(0, 85)}...` : oneLine) : '完成一轮推理思考';
          this.store.upsertStep(rt.jobId, `reason_${itemId}`, {
            kind: 'reasoning',
            status: 'done',
            label: oneLine ? `思考 · ${preview}` : '完成一轮推理思考',
            detail: text,
          });
        }
      } else if (kind === 'mcpToolCall' || kind === 'webSearch') {
        const toolLabel = item.tool || item.name || item.query || kind;
        const detail = JSON.stringify({ arguments: item.arguments, result: item.result, query: item.query }, null, 2);
        this.store.upsertStep(rt.jobId, `${kind}_${itemId}`, {
          kind,
          status: done ? 'done' : 'running',
          label: `${done ? '调用' : '正在调用'} ${kind} · ${String(toolLabel).slice(0, 90)}`,
          detail,
        });
      }
      if (Object.keys(patch).length) this.store.updateActiveJob(rt.jobId, patch);
      return;
    }

    if (method === 'turn/completed') {
      const turn = params?.turn || {};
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
        elapsedSec: Math.round((job.durationMs || 0) / 100) / 10,
        idleSec: Math.round((Date.now() - (job.lastActivityMono || Date.now())) / 100) / 10,
        recentSteps: (job.steps || []).slice(-6),
        livePreview: (job.liveText || '').slice(-1500),
        hint: 'Job is still running safely in the background. Call codex_wait with this jobId to continue waiting, steer, or cancel.',
      };
    }

    const fullText = job.responseText || job.liveText || '';
    const maxInline = 60_000;
    const truncated = fullText.length > maxInline;
    const jobFilePath = `${this.store.paths.jobsDir}\\${job.jobId}.json`;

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
      tokenUsage: job.tokenUsage || null,
      changedFiles: job.changedFiles || [],
      diffStat: job.diffStat || '',
      responseTruncated: truncated,
      fullResponseFile: jobFilePath,
      response: truncated
        ? `${fullText.slice(0, 30_000)}\n\n... [middle omitted from MCP payload; full ${fullText.length} chars saved in ${jobFilePath} and visible in AGY-Codex-Bridge UI] ...\n\n${fullText.slice(-15_000)}`
        : fullText,
      error: job.error || null,
    };
  }

  async manageThread({ action, threadId = null, sessionKey = null, cwd = null }) {
    const tid = threadId || (sessionKey ? this._sessionMap.get(sessionKey) : null);
    if (action === 'list') {
      return {
        threads: Object.values(this.store.getThreads()),
        activeJobs: this.store.listActiveJobs(),
      };
    }
    if (!tid) throw new Error('threadId or valid sessionKey is required');
    if (action === 'read') {
      return this.client.readThread({ threadId: tid, includeTurns: true });
    }
    if (action === 'compact') {
      return this.client.compactThread({ threadId: tid });
    }
    if (action === 'fork') {
      const forked = await this.client.forkThread({ threadId: tid, cwd });
      const newId = forked?.thread?.id;
      if (newId) {
        this.store.saveThreadMeta(newId, { cwd: cwd || forked?.cwd, forkedFrom: tid });
      }
      return forked;
    }
    if (action === 'close') {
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
    }
    throw new Error(`Unsupported action: ${action}`);
  }

  async shutdown() {
    clearTimeout(this._pendingNewAccessTimer);
    for (const rt of this._jobRuntime.values()) {
      rt.cancelled = true;
      if (rt.threadId && rt.turnId) {
        await this.client.interruptTurn({ threadId: rt.threadId, turnId: rt.turnId }).catch(() => {});
      }
    }
    await this.client.shutdown();
  }
}
