/**
 * @fileoverview Persistent local storage for settings, full job records (no truncation), history index, and sessions.
 */

import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  AGENT_AUTO,
  ensureDirSync,
  getBridgePaths,
  getConversationStoragePaths,
  getWorkspaceMatches,
  normalizeWindowsPath,
  readJsonSafeSync,
  REASONING_EFFORTS,
  SANDBOX_MODES,
  writeJsonAtomicSync,
  writeTextAtomicSync,
} from './paths.mjs';

const MAX_HISTORY_RECORDS = 200;
const MAX_CONVERSATIONS = 300;
const MAX_STEP_EVENTS = 160;
const MAX_LIVE_BUFFER_CHARS = 250_000;
const MAX_STEP_DETAIL_CHARS = 12_000;
const SETTINGS_SCHEMA_VERSION = 3;
const UNASSIGNED = '__unassigned__';
const ARCHIVING_SUFFIX = '.json.pending';
const REASONING_EFFORT_SETTINGS = new Set([...REASONING_EFFORTS, AGENT_AUTO]);

export const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: SETTINGS_SCHEMA_VERSION,
  defaultModel: null,
  defaultReasoningEffort: null,
  defaultSandbox: 'workspace-write',
  defaultUiLockOverride: true,
  syncToConfigToml: false,
  capsuleDockMode: 'dual', // 'dual' | 'topbar' | 'composer' | 'sidebar'
  uiTheme: 'auto', // 'auto' | 'light' | 'dark'
  defaultCodexEnabled: false,
  enableWindowOverlay: true,
  language: 'auto', // 'auto' | 'zh-CN' | 'en-US'
  defaultWaitSec: 90,
  idleTimeoutSec: 600, // 0 = disabled (no idle timeout)
  maxRuntimeSec: 0, // 0 = unlimited total runtime
});

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function assignedConversationId(value) {
  const cid = optionalString(value);
  return cid === UNASSIGNED ? null : cid;
}

export function isCapsuleVisible(settings) {
  return settings?.enableWindowOverlay !== false && settings?.capsuleDockMode !== 'sidebar';
}

export function isConversationCapsuleVisible(settings, conv) {
  return typeof conv?.capsuleVisible === 'boolean' ? conv.capsuleVisible : isCapsuleVisible(settings);
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const effort = src.defaultReasoningEffort ?? src.reasoningEffort;
  const sandbox = src.defaultSandbox ?? src.sandbox;
  const capsuleDockMode = ['dual', 'topbar', 'composer', 'sidebar'].includes(src.capsuleDockMode)
    ? src.capsuleDockMode
    : DEFAULT_SETTINGS.capsuleDockMode;
  const uiTheme = ['auto', 'light', 'dark'].includes(src.uiTheme)
    ? src.uiTheme
    : DEFAULT_SETTINGS.uiTheme;
  const language = ['auto', 'zh-CN', 'en-US'].includes(src.language) ? src.language : 'auto';
  const defaultWaitSec = clampInt(src.defaultWaitSec, 10, 120, DEFAULT_SETTINGS.defaultWaitSec);
  const isLegacySchema = Number(src.settingsVersion || 1) < 2;
  const rawIdle = isLegacySchema && src.idleTimeoutSec === 300 ? DEFAULT_SETTINGS.idleTimeoutSec : src.idleTimeoutSec;
  const rawMax = isLegacySchema && src.maxRuntimeSec === 1800 ? DEFAULT_SETTINGS.maxRuntimeSec : src.maxRuntimeSec;
  const idleTimeoutSec = normalizeOptionalTimeoutSec(rawIdle, 30, 86400, DEFAULT_SETTINGS.idleTimeoutSec);
  const maxRuntimeSec = normalizeOptionalTimeoutSec(rawMax, 60, 86400, DEFAULT_SETTINGS.maxRuntimeSec);

  return {
    settingsVersion: SETTINGS_SCHEMA_VERSION,
    defaultModel: optionalString(src.defaultModel ?? src.model),
    defaultReasoningEffort: REASONING_EFFORT_SETTINGS.has(effort) ? effort : null,
    defaultSandbox: SANDBOX_MODES.includes(sandbox) ? sandbox : DEFAULT_SETTINGS.defaultSandbox,
    defaultUiLockOverride: src.defaultUiLockOverride !== undefined ? Boolean(src.defaultUiLockOverride) : src.uiLockOverride !== false,
    syncToConfigToml: Boolean(src.syncToConfigToml),
    capsuleDockMode,
    uiTheme,
    defaultCodexEnabled: Boolean(src.defaultCodexEnabled),
    enableWindowOverlay: isCapsuleVisible({ enableWindowOverlay: src.enableWindowOverlay, capsuleDockMode }),
    language,
    defaultWaitSec,
    idleTimeoutSec,
    maxRuntimeSec,
  };
}

function clampInt(val, min, max, fallback) {
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.round(n)));
}

function normalizeOptionalTimeoutSec(val, minPositive, maxPositive, fallback) {
  if (val === undefined || val === null || val === '') return fallback;
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  if (n <= 0) return 0;
  return Math.max(minPositive, Math.min(maxPositive, Math.round(n)));
}

function timestamp(value) {
  return new Date(value ?? 0).getTime() || 0;
}

function historyTime(row) {
  return timestamp(row.finishedAt || row.updatedAt || row.createdAt);
}

function readHistoryFile(file) {
  if (!existsSync(file)) return [];
  const rows = [];
  for (const line of readFileSync(file, 'utf8').split(/\r?\n/)) {
    if (!line) continue;
    try {
      const row = JSON.parse(line);
      if (row?.jobId) rows.push(row);
    } catch {
      // A truncated line in a legacy index must not hide the other jobs.
    }
  }
  return rows;
}

function historyFilter(search, model) {
  const q = String(search || '').trim().toLowerCase();
  return (row) => (!model || row.model === model) && (!q ||
    [row.promptPreview, row.responsePreview, row.cwd, row.model].join('\n').toLowerCase().includes(q));
}

function historyPage(rows, limit, state) {
  return rows.slice(0, limit).map((row) => ({
    ...row,
    conversationTitle: row.conversationTitle || state?.title || '',
    errorPreview: row.errorPreview ?? (row.error ? String(row.error).slice(0, 140) : ''),
    changedFileCount: row.changedFileCount ?? (Array.isArray(row.changedFiles) ? row.changedFiles.length : 0),
  }));
}

export function mergeConversationHistory(groups, limit) {
  return groups.flatMap((group) => group.history)
    .sort((a, b) => historyTime(b) - historyTime(a))
    .slice(0, limit);
}

export class BridgeStore {
  constructor(dataDir) {
    this.paths = getBridgePaths(dataDir);
    ensureDirSync(this.paths.dataDir);
    ensureDirSync(this.paths.jobsDir);
    ensureDirSync(this.paths.clientsDir);
    ensureDirSync(this.paths.conversationsDir);
    const rawSettings = readJsonSafeSync(this.paths.settingsFile, {});
    this._settings = normalizeSettings(rawSettings);
    this._threads = readJsonSafeSync(this.paths.threadsFile, {});
    if (!this._threads || typeof this._threads !== 'object') {
      this._threads = {};
    }
    this._conversations = new Map();
    this._historyFiles = new Map();
    this._checkUnassigned = true;
    this._seenPanelEvents = new Set();
    this._lastPanelEventScan = -Infinity;
    this._activeJobs = new Map();
    this._lastPersistAt = new Map();
    const upgrading = Number(rawSettings?.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION;
    const marker = join(this.paths.conversationsDir, '.migrated-v3');
    const migrate = !existsSync(marker);
    if (upgrading || migrate) this._migrateConversationStates(rawSettings, upgrading);
    const saved = this._conversationDirs().map((dir) => readJsonSafeSync(join(dir, 'state.json')))
      .filter((s) => s?.conversationId).sort((a, b) => a.updatedAt - b.updatedAt);
    this._conversations = new Map(saved.slice(-MAX_CONVERSATIONS).map((s) => [s.conversationId, s]));
    this.syncPanelEventsMeta();
    if (migrate && existsSync(this.paths.historyIndexFile)) {
      this._distributeHistory(readHistoryFile(this.paths.historyIndexFile), { migrating: true });
      writeTextAtomicSync(marker, '3\n');
    }
    if (upgrading) writeJsonAtomicSync(this.paths.settingsFile, this._settings);
    this._reconcileOrphanedJobsOnBoot();
  }

  _conversationDirs() {
    return readdirSync(this.paths.conversationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => join(this.paths.conversationsDir, entry.name));
  }

  _pathsFor(cid) {
    return getConversationStoragePaths(this.paths.dataDir, cid);
  }

  _readHistory(file) {
    const stat = statSync(file, { throwIfNoEntry: false });
    if (!stat) {
      this._historyFiles.delete(file);
      return [];
    }
    const stamp = `${stat.ino}:${stat.size}:${stat.mtimeMs}`;
    const cached = this._historyFiles.get(file);
    if (cached?.stamp === stamp) return cached.rows;
    const rows = readHistoryFile(file);
    this._historyFiles.set(file, { stamp, rows });
    if (this._historyFiles.size > MAX_CONVERSATIONS) this._historyFiles.delete(this._historyFiles.keys().next().value);
    return rows;
  }

  _writeHistory(file, rows) {
    const unique = new Map(rows.map((row) => [row.jobId, row]));
    const kept = [...unique.values()].sort((a, b) => historyTime(a) - historyTime(b)).slice(-MAX_HISTORY_RECORDS);
    writeTextAtomicSync(file, kept.map((row) => JSON.stringify(row) + '\n').join(''));
    this._historyFiles.delete(file);
  }

  _migrateConversationStates(raw, upgrading) {
    const metadata = readJsonSafeSync(this.paths.conversationsFile, {}) || {};
    const permissions = raw?.conversationPermissions || {};
    for (const cid of new Set([...Object.keys(metadata), ...Object.keys(permissions)])) {
      if (this.getConversationState(cid)) continue;
      const meta = Object.hasOwn(metadata, cid) ? metadata[cid] : {};
      const perm = Object.hasOwn(permissions, cid) ? permissions[cid] : null;
      const enabled = typeof perm === 'boolean' ? perm : perm?.enabled;
      const patch = { ...meta, enabled };
      if (upgrading && enabled === true) {
        Object.assign(patch, { model: raw.model, reasoningEffort: raw.reasoningEffort, sandbox: raw.sandbox });
      }
      const times = [meta?.updatedAt, perm?.updatedAt].filter((t) => t != null).map(timestamp);
      this.updateConversationState(cid, patch, times.length ? Math.max(...times) : Date.now());
    }
  }

  _reconcileOrphanedJobsOnBoot() {
    const files = readdirSync(this.paths.jobsDir);
    for (const name of files.filter((f) => f.endsWith(ARCHIVING_SUFFIX))) {
      const staged = readJsonSafeSync(join(this.paths.jobsDir, name));
      if (staged?.jobId) this._archiveJob(staged);
    }
    for (const name of files.filter((f) => f.endsWith('.json'))) {
      const rec = readJsonSafeSync(join(this.paths.jobsDir, name));
      if (rec?.status === 'running') {
        rec.jobId ||= name.slice(0, -5);
        rec.status = 'interrupted';
        rec.finishedAt = new Date().toISOString();
        rec.error = 'Bridge daemon restarted while job was in progress.';
        rec.phase = rec.status;
        rec.updatedAt = rec.finishedAt;
        this._archiveJob(rec);
      }
    }
  }

  getSettings() {
    return {
      ...this._settings,
      model: this._settings.defaultModel,
      reasoningEffort: this._settings.defaultReasoningEffort,
      sandbox: this._settings.defaultSandbox,
      uiLockOverride: this._settings.defaultUiLockOverride,
      codexEnabled: this._settings.defaultCodexEnabled,
    };
  }

  updateSettings(patch = {}) {
    const defaults = { ...patch };
    for (const [alias, key] of Object.entries({
      model: 'defaultModel', reasoningEffort: 'defaultReasoningEffort',
      sandbox: 'defaultSandbox', uiLockOverride: 'defaultUiLockOverride',
    })) {
      if (Object.hasOwn(defaults, alias) && !Object.hasOwn(defaults, key)) defaults[key] = defaults[alias];
      delete defaults[alias];
    }
    const merged = normalizeSettings({ ...this._settings, ...defaults });
    writeJsonAtomicSync(this.paths.settingsFile, merged);
    this._settings = merged;
    return this.getSettings();
  }

  setConversationPermission(conversationId, enabled) {
    return this.updateConversationState(conversationId, { enabled });
  }

  getConversationState(conversationId) {
    const cid = assignedConversationId(conversationId);
    if (!cid) return null;
    const state = this._conversations.get(cid) || readJsonSafeSync(this._pathsFor(cid).stateFile);
    return state?.conversationId === cid ? { ...state } : null;
  }

  updateConversationState(conversationId, patch = {}, now = Date.now()) {
    const cid = assignedConversationId(conversationId);
    if (!cid) return null;
    const prev = this.getConversationState(cid);
    const workspacePath = normalizeWindowsPath(patch?.workspacePath) || prev?.workspacePath || '';
    const sameWorkspace = !prev?.workspacePath || workspacePath === prev.workspacePath;
    const workspaceName = String(patch?.workspaceName || '').trim()
      || (sameWorkspace && prev?.workspaceName) || basename(workspacePath);
    const state = {
      conversationId: cid, enabled: null, capsuleVisible: null, model: null, reasoningEffort: null, sandbox: null,
      uiLockOverride: null, lastThreadId: null, createdAt: now, updatedAt: now,
      ...prev, title: optionalString(patch.title) || prev?.title || '', workspacePath, workspaceName,
    };
    for (const key of ['enabled', 'capsuleVisible', 'uiLockOverride']) {
      if (patch[key] === null || typeof patch[key] === 'boolean') state[key] = patch[key];
    }
    for (const key of ['model', 'lastThreadId']) {
      if (patch[key] !== undefined) state[key] = optionalString(patch[key]);
    }
    if (patch.reasoningEffort !== undefined) {
      state.reasoningEffort = REASONING_EFFORT_SETTINGS.has(patch.reasoningEffort) ? patch.reasoningEffort : null;
    }
    if (patch.sandbox !== undefined) state.sandbox = SANDBOX_MODES.includes(patch.sandbox) ? patch.sandbox : null;
    if (prev && Object.keys(state).every((key) => state[key] === prev[key])) return prev;
    state.updatedAt = prev ? Math.max(now, timestamp(prev.updatedAt) + 1) : now;
    writeJsonAtomicSync(this._pathsFor(cid).stateFile, state);
    this._conversations.delete(cid);
    this._conversations.set(cid, state);
    if (this._conversations.size > MAX_CONVERSATIONS) this._conversations.delete(this._conversations.keys().next().value);
    if (workspacePath !== (prev?.workspacePath || '') || workspaceName !== (prev?.workspaceName || '')) this._checkUnassigned = true;
    return { ...state };
  }

  upsertConversationMeta(conversationId, { title, workspacePath, workspaceName } = {}) {
    return this.updateConversationState(conversationId, { title, workspacePath, workspaceName });
  }

  getConversationMeta(conversationId) {
    this.syncPanelEventsMeta();
    return this.getConversationState(conversationId);
  }

  getAllConversationStates() {
    this.syncPanelEventsMeta();
    return Object.fromEntries(Array.from(this._conversations, ([cid, meta]) => [cid, { ...meta }]));
  }

  getConversations() {
    return this.getAllConversationStates();
  }

  syncPanelEventsMeta() {
    const now = Date.now();
    if (now - this._lastPanelEventScan < 5000) return;
    this._lastPanelEventScan = now;
    const dir = join(this.paths.dataDir, 'panel', 'events');
    try {
      for (const name of readdirSync(dir)) {
        if (!name.endsWith('.json') || this._seenPanelEvents.has(name)) continue;
        const event = readJsonSafeSync(join(dir, name));
        if (!event) continue;
        try {
          const conversation = event.payload?.conversationMetadata;
          const metadata = conversation?.metadata;
          const cid = metadata?.rootConversationId || metadata?.conversationId
            || conversation?.conversationId || event.payload?.conversationId || event.conversationId;
          const uri = metadata?.workspaces?.[0]?.workspaceFolderAbsoluteUri;
          if (cid && uri) this.upsertConversationMeta(cid, { workspacePath: fileURLToPath(uri) });
          this._seenPanelEvents.add(name);
        } catch {
          // A malformed workspace URI or a transient write failure only affects this event.
        }
      }
    } catch {
      // The Sidecar creates the events directory on demand.
    }
  }

  getThreads() {
    return { ...this._threads };
  }

  saveThreadMeta(threadId, meta) {
    if (!threadId) return;
    const prev = this._threads[threadId] || {};
    this._threads[threadId] = {
      ...prev,
      ...meta,
      threadId,
      cwd: meta?.cwd ? normalizeWindowsPath(meta.cwd) : prev.cwd,
      updatedAt: meta?.updatedAt ?? new Date().toISOString(),
    };
    writeJsonAtomicSync(this.paths.threadsFile, this._threads);
  }

  deleteThreadMeta(threadId) {
    if (!threadId || !this._threads[threadId]) return;
    const threads = { ...this._threads };
    delete threads[threadId];
    writeJsonAtomicSync(this.paths.threadsFile, threads);
    this._threads = threads;
  }

  createJob({
    jobId,
    mode = 'code',
    prompt,
    cwd,
    model,
    reasoningEffort,
    sandbox,
    threadId = null,
    sessionKey = null,
    conversationId = null,
    conversationTitle = '',
    files = [],
    readableRoots = [],
  }) {
    const cid = assignedConversationId(conversationId);
    if (cid) this.upsertConversationMeta(cid, { title: conversationTitle });
    const now = new Date().toISOString();
    const job = {
      jobId,
      mode,
      status: 'running',
      phase: 'starting',
      createdAt: now,
      updatedAt: now,
      startedMono: Date.now(),
      lastActivityMono: Date.now(),
      finishedAt: null,
      durationMs: 0,
      model: model || null,
      reasoningEffort: reasoningEffort || null,
      sandbox: sandbox || 'workspace-write',
      cwd: cwd ? normalizeWindowsPath(cwd) : '',
      threadId,
      sessionKey,
      conversationId: cid,
      conversationTitle: String(conversationTitle || ''),
      prompt: String(prompt || ''),
      files: Array.isArray(files) ? files : [],
      readableRoots: Array.isArray(readableRoots) ? readableRoots : [],
      steps: [],
      reasoningBuffer: '',
      liveText: '',
      responseText: '',
      plan: null,
      diffStat: '',
      diffText: '',
      diffSource: null,
      changedFiles: [],
      tokenUsage: null,
      speed: null,
      error: null,
    };
    this._activeJobs.set(jobId, job);
    this._persistJobFile(job);
    return this._cloneJob(job);
  }

  getActiveJob(jobId) {
    const j = this._activeJobs.get(jobId);
    return j ? this._cloneJob(j) : null;
  }

  getJob(jobId) {
    this.syncPanelEventsMeta();
    const file = join(this.paths.jobsDir, `${sanitizeJobId(jobId)}.json`);
    const job = this.getActiveJob(jobId) || readJsonSafeSync(file, null);
    if (!job) return null;
    return this._enrichJobConversation({
      ...job,
      diffSource: job.diffSource ?? (job.diffText ? 'turn' : (job.diffStat ? 'git' : null)),
    });
  }

  listActiveJobs() {
    this.syncPanelEventsMeta();
    return Array.from(this._activeJobs.values())
      .sort((a, b) => b.startedMono - a.startedMono)
      .map((j) => this._enrichJobConversation(this._summarizeJob(j)));
  }

  updateActiveJob(jobId, patch, { touch = true } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    Object.assign(job, patch);
    if (touch) this.touchActiveJob(jobId);
    this._persistJobFile(job, { force: false });
    return this._cloneJob(job);
  }

  touchActiveJob(jobId) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  appendStep(jobId, kind, label, detail = '', extra = null) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    const now = new Date().toISOString();
    const key = extra?.key || `step_${Date.now().toString(36)}_${Math.random().toString(36).slice(2, 6)}`;
    const entry = {
      key: String(key),
      ts: now,
      kind: String(kind || 'info'),
      status: extra?.status || 'done',
      label: String(label || '').slice(0, 260),
      command: extra?.command ? String(extra.command).slice(0, MAX_STEP_DETAIL_CHARS) : '',
      detail: String(detail || '').slice(0, MAX_STEP_DETAIL_CHARS),
      exitCode: extra?.exitCode ?? null,
    };
    job.steps.push(entry);
    if (job.steps.length > MAX_STEP_EVENTS) {
      job.steps.splice(0, job.steps.length - MAX_STEP_EVENTS);
    }
    job.updatedAt = now;
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  upsertStep(jobId, stepKey, { kind, status = 'done', label, command = '', detail = '', exitCode = null } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    const key = String(stepKey || '').trim();
    if (!key) {
      this.appendStep(jobId, kind, label, detail, { status, command, exitCode });
      return;
    }
    const now = new Date().toISOString();
    const idx = job.steps.findIndex((s) => s.key === key);
    if (idx >= 0) {
      const prev = job.steps[idx];
      job.steps[idx] = {
        ...prev,
        key,
        ts: now,
        kind: String(kind || prev.kind || 'info'),
        status: status || prev.status || 'done',
        label: label !== undefined ? String(label).slice(0, 260) : prev.label,
        command: command ? String(command).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.command || ''),
        detail: detail ? String(detail).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.detail || ''),
        exitCode: exitCode !== null && exitCode !== undefined ? exitCode : (prev.exitCode ?? null),
      };
    } else {
      this.appendStep(jobId, kind, label, detail, { key, status, command, exitCode });
      return;
    }
    job.updatedAt = now;
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  appendLiveDelta(jobId, field, delta) {
    const job = this._activeJobs.get(jobId);
    if (!job || !delta) return;
    let next = `${job[field] || ''}${delta}`;
    if (next.length > MAX_LIVE_BUFFER_CHARS) {
      const keepTail = Math.floor(MAX_LIVE_BUFFER_CHARS * 0.85);
      next = `...[earlier stream omitted to prevent memory bloat]...\n${next.slice(-keepTail)}`;
    }
    job[field] = next;
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  finishJob(jobId, {
    status, responseText = '', error = null, changedFiles = [], diffStat = '', diffText = '', diffSource,
    tokenUsage = null, speed, model = null, reasoningEffort = null, threadId = null,
  }) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    const now = new Date().toISOString();
    job.status = status;
    job.phase = status;
    job.finishedAt = now;
    job.updatedAt = now;
    job.durationMs = Date.now() - job.startedMono;
    if (model) job.model = model;
    if (reasoningEffort) job.reasoningEffort = reasoningEffort;
    if (threadId) job.threadId = threadId;
    if (responseText) job.responseText = responseText;
    else if (job.liveText && !job.responseText) job.responseText = job.liveText;
    if (error) job.error = String(error);
    if (Array.isArray(changedFiles) && changedFiles.length) job.changedFiles = changedFiles;
    if (diffStat) job.diffStat = diffStat;
    if (diffText) job.diffText = diffText;
    job.diffSource = diffSource ?? (job.diffText ? 'turn' : (job.diffStat ? 'git' : null));
    if (tokenUsage) job.tokenUsage = tokenUsage;
    if (speed !== undefined) job.speed = speed;

    const archived = this._archiveJob(job);
    this._activeJobs.delete(jobId);
    this._lastPersistAt.delete(jobId);
    return this._cloneJob(archived);
  }

  _archiveJob(job) {
    this.syncPanelEventsMeta();
    const archived = this._enrichJobConversation(job);
    if (archived.speed?.estimated) archived.speed = { ...archived.speed, streamTps: null, estimated: false };
    const cid = archived.conversationId;
    if (cid && !this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: archived.conversationTitle });
    const file = this._pathsFor(cid).historyFile;
    // Stage the full result before indexing it. Boot can replay either half of this two-file commit.
    const jobBase = join(this.paths.jobsDir, sanitizeJobId(job.jobId));
    const stagedFile = jobBase + ARCHIVING_SUFFIX;
    writeJsonAtomicSync(stagedFile, archived);
    this._writeHistory(file, [...this._readHistory(file), this._summarizeJob(archived)]);
    renameSync(stagedFile, jobBase + '.json');
    return archived;
  }

  listConversationHistory(conversationId, { limit = 60, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const rows = this._readHistory(this._pathsFor(conversationId).historyFile).filter(historyFilter(search, model)).reverse();
    return historyPage(rows, limit, this.getConversationState(conversationId));
  }

  listHistory({ limit = 120, search = '', model = '', conversationId = '' } = {}) {
    if (conversationId) return this.listConversationHistory(conversationId, { limit, search, model });
    const groups = this.listConversationGroups({ limitPerConv: limit, search, model });
    return mergeConversationHistory(groups, limit);
  }

  listConversationGroups({ limitPerConv = 50, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const matches = historyFilter(search, model);
    const groups = new Map();
    const addGroup = (cid, state) => {
      const group = { conversationId: cid, state, activeJobs: [], history: [], historyCount: 0, updatedAt: state?.updatedAt || 0 };
      groups.set(cid, group);
      return group;
    };
    for (const dir of this._conversationDirs()) {
      const rows = this._readHistory(join(dir, 'history.jsonl')).filter(matches).reverse();
      const state = this._conversations.get(rows[0]?.conversationId) || readJsonSafeSync(join(dir, 'state.json'));
      if (!state && !rows.length) continue;
      const group = addGroup(state?.conversationId || rows[0]?.conversationId || UNASSIGNED, state ? { ...state } : null);
      group.history = historyPage(rows, limitPerConv, state);
      group.historyCount = rows.length;
      if (rows.length) group.updatedAt = Math.max(group.updatedAt, historyTime(rows[0]));
    }
    for (const job of this.listActiveJobs().filter(matches)) {
      const cid = job.conversationId || UNASSIGNED;
      const group = groups.get(cid) || addGroup(cid, this.getConversationState(cid));
      group.activeJobs.push(job);
      group.updatedAt = Math.max(group.updatedAt, historyTime(job));
    }
    return [...groups.values()].filter((g) => (!search && !model) || g.historyCount || g.activeJobs.length)
      .sort((a, b) => b.updatedAt - a.updatedAt);
  }

  clearHistory({ conversationId = null } = {}) {
    const cid = optionalString(conversationId);
    if (conversationId != null && !cid) throw Object.assign(new Error('Invalid conversationId'), { statusCode: 400 });
    this._promoteUnassignedHistory();
    const dirs = cid ? [this._pathsFor(cid).dir] : this._conversationDirs();
    const historyFiles = dirs.map((dir) => join(dir, 'history.jsonl'));
    if (!cid) historyFiles.push(this.paths.historyIndexFile);
    const activeIds = new Set(Array.from(this._activeJobs.keys(), sanitizeJobId));
    const clearedIds = new Set();
    for (const file of historyFiles) {
      if (!existsSync(file)) continue;
      for (const row of this._readHistory(file)) {
        const id = sanitizeJobId(row.jobId);
        if (!activeIds.has(id)) clearedIds.add(id);
      }
      this._writeHistory(file, []);
    }
    for (const name of readdirSync(this.paths.jobsDir)) {
      const suffix = name.endsWith(ARCHIVING_SUFFIX) ? ARCHIVING_SUFFIX : '.json';
      if (!name.endsWith(suffix)) continue;
      const id = name.slice(0, -suffix.length);
      if (activeIds.has(id)) continue;
      const file = join(this.paths.jobsDir, name);
      if (cid) {
        const job = readJsonSafeSync(file);
        if (!job || (this._enrichJobConversation(job).conversationId || UNASSIGNED) !== cid) continue;
      }
      rmSync(file, { force: true });
      clearedIds.add(id);
    }
    return { clearedCount: clearedIds.size };
  }

  _persistJobFile(job, { force = true } = {}) {
    try {
      const now = Date.now();
      if (!force) {
        const last = this._lastPersistAt.get(job.jobId) || 0;
        if (now - last < 1200) return;
      }
      this._lastPersistAt.set(job.jobId, now);
      const file = join(this.paths.jobsDir, `${sanitizeJobId(job.jobId)}.json`);
      writeJsonAtomicSync(file, job);
    } catch {
      // ignore disk write errors during hot streaming
    }
  }

  _promoteUnassignedHistory() {
    this.syncPanelEventsMeta();
    if (!this._checkUnassigned) return;
    const file = this._pathsFor(null).historyFile;
    const rows = this._readHistory(file);
    if (rows.length) this._distributeHistory(rows);
    this._checkUnassigned = false;
  }

  _distributeHistory(rows, { migrating = false } = {}) {
    const byConversation = new Map();
    const unassigned = [];
    const matches = new Map();
    for (const row of new Map(rows.map((r) => [r.jobId, r])).values()) {
      const jobFile = join(this.paths.jobsDir, sanitizeJobId(row.jobId) + '.json');
      const job = readJsonSafeSync(jobFile);
      const owner = assignedConversationId(job?.conversationId);
      const enriched = this._enrichJobConversation({
        ...row, conversationId: owner || row.conversationId, cwd: row.cwd || job?.cwd,
        conversationTitle: row.conversationTitle || job?.conversationTitle,
      }, matches);
      const cid = enriched.conversationId;
      if (!cid) {
        unassigned.push(enriched);
        continue;
      }
      if (!byConversation.has(cid)) byConversation.set(cid, []);
      byConversation.get(cid).push(enriched);
      if (job && !owner) {
        writeJsonAtomicSync(jobFile, { ...job, conversationId: cid, conversationTitle: enriched.conversationTitle });
      }
    }
    for (const [cid, entries] of byConversation) {
      if (!this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: entries[0].conversationTitle });
      const file = this._pathsFor(cid).historyFile;
      this._writeHistory(file, [...entries, ...this._readHistory(file)]);
    }
    // Commit destinations before removing promoted rows, so a retry can upsert by job ID.
    const file = this._pathsFor(null).historyFile;
    if (migrating && unassigned.length) {
      this._writeHistory(file, [...unassigned, ...this._readHistory(file)]);
    } else if (!migrating && byConversation.size) {
      this._writeHistory(file, unassigned);
    }
  }

  _enrichJobConversation(job, matchesByCwd) {
    const explicit = assignedConversationId(job.conversationId);
    let meta = this.getConversationState(explicit);
    if (!explicit && job.cwd) {
      if (matchesByCwd?.has(job.cwd)) {
        meta = matchesByCwd.get(job.cwd);
      } else {
        const matches = getWorkspaceMatches(job.cwd, this._conversations.values());
        matches.sort((a, b) => Number(b.exact) - Number(a.exact)
          || (b.meta.workspacePath?.length || 0) - (a.meta.workspacePath?.length || 0)
          || b.meta.updatedAt - a.meta.updatedAt);
        meta = matches[0]?.meta;
        matchesByCwd?.set(job.cwd, meta);
      }
    }
    return {
      ...job,
      conversationId: explicit || meta?.conversationId || null,
      conversationTitle: job.conversationTitle || meta?.title || '',
    };
  }

  _summarizeJob(job) {
    const reply = job.responseText || job.liveText || '';
    const lastStep = job.steps?.length ? job.steps[job.steps.length - 1] : null;
    const changedFiles = Array.isArray(job.changedFiles) ? job.changedFiles : [];
    return {
      jobId: job.jobId,
      mode: job.mode,
      status: job.status,
      phase: job.phase,
      createdAt: job.createdAt,
      updatedAt: job.updatedAt,
      finishedAt: job.finishedAt,
      durationMs: job.status === 'running' ? Date.now() - job.startedMono : job.durationMs,
      idleMs: job.status === 'running' ? Date.now() - job.lastActivityMono : 0,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      sandbox: job.sandbox,
      cwd: job.cwd,
      conversationId: job.conversationId || null,
      conversationTitle: job.conversationTitle || '',
      threadId: job.threadId,
      sessionKey: job.sessionKey,
      promptPreview: (job.prompt || '').slice(0, 320),
      responsePreview: reply.slice(0, 500),
      responseLength: reply.length,
      lastStep: lastStep ? lastStep.label : '',
      stepCount: job.steps?.length || 0,
      changedFiles: changedFiles.slice(0, 30),
      changedFileCount: changedFiles.length,
      diffStat: job.diffStat || '',
      diffSource: job.diffSource ?? null,
      tokenUsage: job.tokenUsage || null,
      speed: job.speed || null,
      error: job.error || null,
      errorPreview: job.error ? String(job.error).slice(0, 140) : '',
    };
  }

  _cloneJob(job) {
    return JSON.parse(JSON.stringify(job));
  }
}

function sanitizeJobId(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}
