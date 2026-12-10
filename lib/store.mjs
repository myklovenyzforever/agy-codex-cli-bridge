/**
 * @fileoverview Persistent local storage for settings, full job records (no truncation), history index, and sessions.
 */

import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import { formatStepLabel } from './step-format.mjs';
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
const BUSY_FILE_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES']);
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
  maxJobDetails: null,
  maxRuntimeSec: 0, // 0 = unlimited total runtime
});

function optionalString(value) {
  return typeof value === 'string' && value.trim() ? value.trim() : null;
}

function assignedConversationId(value) {
  const cid = optionalString(value);
  return cid === UNASSIGNED ? null : cid;
}

export function sessionAliasKey({ sessionKey, conversationId, cwd }) {
  const path = normalizeWindowsPath(cwd);
  return JSON.stringify([conversationId || null, process.platform === 'win32' ? path.toLowerCase() : path, sessionKey]);
}

function threadAliases(meta) {
  if (Array.isArray(meta.sessionAliases)) return meta.sessionAliases;
  if (!meta.sessionKey) return [];
  return [{ sessionKey: meta.sessionKey, conversationId: meta.conversationId || null, cwd: meta.cwd || '' }];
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
    maxJobDetails: Number.isSafeInteger(src.maxJobDetails) && src.maxJobDetails >= 0 ? src.maxJobDetails : null,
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
    [row.promptPreview, row.responsePreview, row.cwd].join('\n').toLowerCase().includes(q));
}

export function historyCursor(totalCount, offset, limit) {
  const end = Math.min(totalCount, offset + limit);
  return { totalCount, hasMore: end < totalCount, nextOffset: end < totalCount ? end : null };
}

export function mergeConversationHistory(groups, limit) {
  // Tie order must survive a conversation rename between offset pages.
  return [...groups].sort((a, b) => a.conversationId < b.conversationId ? -1 : a.conversationId > b.conversationId ? 1 : 0)
    .flatMap((group) => group.history)
    .sort((a, b) => historyTime(b) - historyTime(a))
    .slice(0, limit);
}

export class BridgeStore {
  constructor(dataDir) {
    this.paths = getBridgePaths(dataDir);
    ensureDirSync(this.paths.dataDir);
    ensureDirSync(this.paths.pendingJobsDir);
    // A corrupt pin list must never turn protected details into deletion candidates.
    const pins = existsSync(this.paths.pinnedJobsFile) ? JSON.parse(readFileSync(this.paths.pinnedJobsFile, 'utf8')) : [];
    if (!Array.isArray(pins) || !pins.every((id) => typeof id === 'string')) throw new Error('Invalid pinned job index');
    this._pinnedJobs = new Set(pins);
    ensureDirSync(this.paths.clientsDir);
    ensureDirSync(this.paths.conversationsDir);
    const rawSettings = readJsonSafeSync(this.paths.settingsFile, {});
    this._settings = normalizeSettings(rawSettings);
    this._threads = readJsonSafeSync(this.paths.threadsFile, {});
    if (!this._threads || typeof this._threads !== 'object') {
      this._threads = {};
    }
    this._conversations = new Map();
    this._registryLoaded = false;
    this._historyFiles = new Map();
    this._detailAvailability = new WeakMap();
    this._checkUnassigned = true;
    this._seenPanelEvents = new Set();
    this._lastPanelEventScan = -Infinity;
    this._activeJobs = new Map();
    this._pendingArchives = new Map();
    this._archiveRetry = null;
    this._lastPersistAt = new Map();
    const upgrading = Number(rawSettings?.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION;
    const marker = join(this.paths.conversationsDir, '.migrated-v3');
    const migrate = !existsSync(marker);
    if (upgrading || migrate) this._migrateConversationStates(rawSettings, upgrading);
    if (migrate) {
      if (existsSync(this.paths.historyIndexFile)) {
        this.syncPanelEventsMeta();
        this._distributeHistory(readHistoryFile(this.paths.historyIndexFile), { migrating: true });
      }
      writeTextAtomicSync(marker, '3\n');
    }
    if (upgrading) writeJsonAtomicSync(this.paths.settingsFile, this._settings);
    this._reconcileOrphanedJobsOnBoot();
  }

  _conversationDirs() {
    return readdirSync(this.paths.conversationsDir, { withFileTypes: true })
      .filter((entry) => entry.isDirectory()).map((entry) => join(this.paths.conversationsDir, entry.name));
  }

  _loadConversationRegistry() {
    if (this._registryLoaded) return;
    const saved = this._conversationDirs().map((dir) => readJsonSafeSync(join(dir, 'state.json')))
      .filter((s) => s?.conversationId).sort((a, b) => a.updatedAt - b.updatedAt);
    this._conversations = new Map(saved.slice(-MAX_CONVERSATIONS).map((s) => [s.conversationId, s]));
    this._registryLoaded = true;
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
    const sorted = [...unique.values()].sort((a, b) => historyTime(a) - historyTime(b));
    const kept = sorted.filter((row, i) => i >= sorted.length - MAX_HISTORY_RECORDS || this._pinnedJobs.has(row.jobId));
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
    const { jobsDir, pendingJobsDir, activeJobsFile } = this.paths;
    const manifest = readJsonSafeSync(activeJobsFile);
    const indexed = manifest?.version === 1 && Array.isArray(manifest.jobIds) && manifest.jobIds.every((id) => typeof id === 'string');
    let ids;
    const staged = readdirSync(pendingJobsDir).filter((name) => name.endsWith(ARCHIVING_SUFFIX))
      .map((name) => join(pendingJobsDir, name));
    if (indexed) {
      ids = manifest.jobIds;
      // Older writers staged next to the final detail. Probe only known live IDs.
      for (const id of ids) {
        const file = join(jobsDir, sanitizeJobId(id) + ARCHIVING_SUFFIX);
        if (existsSync(file)) staged.push(file);
      }
    } else {
      const names = readdirSync(jobsDir);
      ids = names.filter((name) => name.endsWith('.json')).map((name) => name.slice(0, -5));
      for (const name of names) if (name.endsWith(ARCHIVING_SUFFIX)) staged.push(join(jobsDir, name));
    }
    const restored = new Set();
    const recover = (job, pendingFile) => this._commitArchive({ job, pendingFile, recovering: true }, { deferBusy: true, boot: true });
    for (const file of staged) {
      const job = JSON.parse(readFileSync(file, 'utf8'));
      if (!job?.jobId || sanitizeJobId(job.jobId) + ARCHIVING_SUFFIX !== basename(file)) throw new Error('Invalid pending job archive');
      recover(job, file);
      restored.add(sanitizeJobId(job.jobId));
    }
    for (const id of ids) {
      if (restored.has(sanitizeJobId(id))) continue;
      const file = join(jobsDir, sanitizeJobId(id) + '.json');
      if (!existsSync(file)) continue; // Intent was saved before the initial detail.
      const rec = indexed ? JSON.parse(readFileSync(file, 'utf8')) : readJsonSafeSync(file);
      if (rec?.status !== 'running') continue;
      const finishedAt = new Date().toISOString();
      recover({ ...rec, jobId: rec.jobId || id, status: 'interrupted', phase: 'interrupted',
        finishedAt, updatedAt: finishedAt, error: 'Bridge daemon restarted while job was in progress.' });
    }
    if (!indexed || ids.length || this._pendingArchives.size) this._writeActiveManifest([]);
  }

  _writeActiveManifest(jobIds) {
    writeJsonAtomicSync(this.paths.activeJobsFile, { version: 1, jobIds: [...jobIds, ...this._pendingArchives.keys()] });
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
    if (state?.conversationId !== cid) return null;
    if (!this._registryLoaded && this._conversations.size < MAX_CONVERSATIONS) this._conversations.set(cid, state);
    return { ...state };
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
    this._saveConversationState(state);
    if (workspacePath !== (prev?.workspacePath || '') || workspaceName !== (prev?.workspaceName || '')) this._checkUnassigned = true;
    return { ...state };
  }

  _saveConversationState(state) {
    const cid = state.conversationId;
    writeJsonAtomicSync(this._pathsFor(cid).stateFile, state);
    this._conversations.delete(cid);
    this._conversations.set(cid, state);
    if (this._conversations.size > MAX_CONVERSATIONS) this._conversations.delete(this._conversations.keys().next().value);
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
    this._loadConversationRegistry();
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

  getSessionMap() {
    const sessions = new Map();
    for (const [tid, meta] of Object.entries(this._threads)) {
      for (const alias of threadAliases(meta)) sessions.set(sessionAliasKey(alias), tid);
    }
    return sessions;
  }

  saveThreadMeta(threadId, meta) {
    if (!threadId) return;
    const prev = this._threads[threadId] || {};
    const aliases = threadAliases(prev);
    const cwd = meta?.cwd ? normalizeWindowsPath(meta.cwd) : prev.cwd;
    const owner = meta && Object.hasOwn(meta, 'conversationId') ? meta.conversationId : prev.conversationId;
    const alias = { sessionKey: meta?.sessionKey, conversationId: owner || null, cwd };
    const next = {
      ...prev,
      ...meta,
      threadId,
      cwd,
      sessionKey: meta?.sessionKey || prev.sessionKey || null,
      sessionAliases: alias.sessionKey && !aliases.some((a) => sessionAliasKey(a) === sessionAliasKey(alias))
        ? [...aliases, alias] : aliases,
      updatedAt: meta?.updatedAt ?? new Date().toISOString(),
    };
    const threads = { ...this._threads, [threadId]: next };
    writeJsonAtomicSync(this.paths.threadsFile, threads);
    this._threads = threads;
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
    modelFallbackReason,
    sandbox,
    threadId = null,
    sessionKey = null,
    conversationId = null,
    windowId = null,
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
      ...(modelFallbackReason && { modelFallbackReason }),
      sandbox: sandbox || 'workspace-write',
      cwd: cwd ? normalizeWindowsPath(cwd) : '',
      threadId,
      sessionKey,
      conversationId: cid,
      ...(windowId && { windowId }),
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
      diffTruncated: false,
      turnChanges: [],
      workspaceChanges: [],
      changedFiles: [],
      tokenUsage: null,
      tokenUsageScopes: null,
      speed: null,
      error: null,
    };
    // Write the recovery intent first. A crash can leave an empty intent, never an unindexed live job.
    this._writeActiveManifest([...this._activeJobs.keys(), jobId]);
    try {
      this._persistJobFile(job);
    } catch (err) {
      this._writeActiveManifest([...this._activeJobs.keys()]);
      throw err;
    }
    this._activeJobs.set(jobId, job);
    return this._cloneJob(job);
  }

  lastActivityAt(jobId) {
    return this._activeJobs.get(jobId)?.lastActivityMono;
  }

  getActiveJob(jobId) {
    const j = this._activeJobs.get(jobId);
    return j ? this._cloneJob(j) : null;
  }

  getJob(jobId) {
    this.syncPanelEventsMeta();
    const file = join(this.paths.jobsDir, `${sanitizeJobId(jobId)}.json`);
    const pending = this._pendingArchives.get(jobId);
    const job = pending ? { ...this._cloneJob(pending.job), archivePending: true } : this.getActiveJob(jobId) || readJsonSafeSync(file, null);
    if (!job) return null;
    return this._enrichJobConversation({
      ...job, pinned: this._pinnedJobs.has(job.jobId),
      diffSource: job.diffSource ?? (job.diffText ? 'turn' : (job.diffStat ? 'git' : null)),
    });
  }

  get activeJobCount() { return this._activeJobs.size; }
  get pendingArchiveCount() { return this._pendingArchives.size; }

  getWindowActiveJob(conversationId, owns) {
    if (!conversationId) return null;
    let latest;
    for (const job of this._activeJobs.values()) {
      // An unclaimed workspace is insufficient attribution for a capsule. A known
      // window still owns a welcome task after navigating into its conversation.
      if (job.conversationId && job.conversationId !== conversationId) continue;
      if (owns(job) && (!latest || job.startedMono > latest.startedMono)) latest = job;
    }
    if (!latest) return null;
    return { conversationId, model: latest.model, reasoningEffort: latest.reasoningEffort, phase: latest.phase,
      durationMs: Date.now() - latest.startedMono, speed: latest.speed, lastStep: latest.steps?.at(-1)?.label };
  }

  listActiveJobs() {
    this.syncPanelEventsMeta();
    return Array.from(this._activeJobs.values())
      .sort((a, b) => b.startedMono - a.startedMono)
      .map((j) => this._enrichJobConversation(this._summarizeJob(j)));
  }

  updateActiveJob(jobId, patch, options) {
    this.mutateActiveJob(jobId, patch, options);
    return this.getActiveJob(jobId);
  }

  mutateActiveJob(jobId, patch, { touch = true } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    Object.assign(job, patch);
    if (touch) this.touchActiveJob(jobId);
    else job.revision = (job.revision || 0) + 1;
    this._persistJobFile(job, { force: false });
  }

  touchActiveJob(jobId) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    job.revision = (job.revision || 0) + 1;
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  appendAction(jobId, kind, action, target = '', detail = '') {
    this.appendStep(jobId, kind, '', detail, { action, target });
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
      ...(extra?.action && { action: extra.action, target: String(extra.target ?? '').slice(0, 260) }),
      label: formatStepLabel({ ...extra, label }).slice(0, 260),
      command: extra?.command ? String(extra.command).slice(0, MAX_STEP_DETAIL_CHARS) : '',
      detail: String(detail || '').slice(0, MAX_STEP_DETAIL_CHARS),
      exitCode: extra?.exitCode ?? null,
    };
    job.steps.push(entry);
    if (entry.label && !['message', 'reasoning'].includes(entry.kind)) job.lastAction = entry.label;
    if (job.steps.length > MAX_STEP_EVENTS) {
      job.steps.splice(0, job.steps.length - MAX_STEP_EVENTS);
    }
    job.revision = (job.revision || 0) + 1;
    job.updatedAt = now;
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  upsertStep(jobId, stepKey, { kind, status = 'done', label, action, target, command = '', detail = '', exitCode = null } = {}) {
    const job = this._activeJobs.get(jobId);
    if (!job) return;
    const key = String(stepKey || '').trim();
    if (!key) {
      this.appendStep(jobId, kind, label, detail, { status, action, target, command, exitCode });
      return;
    }
    const now = new Date().toISOString();
    const idx = job.steps.findIndex((s) => s.key === key);
    if (idx >= 0) {
      const prev = job.steps[idx];
      // Completion and output-only events can omit the parsed command from the start event.
      if (kind === 'command' && action === 'execute' && prev.action && (prev.action !== 'execute' || !target)) {
        action = prev.action;
        target = prev.target;
      } else if (action && action === prev.action && !target) {
        target = prev.target;
      }
      job.steps[idx] = {
        ...prev,
        key,
        ts: now,
        kind: String(kind || prev.kind || 'info'),
        status: status || prev.status || 'done',
        ...(action && { action, target: String(target ?? '').slice(0, 260) }),
        label: action || label !== undefined ? formatStepLabel({ action, target, label }).slice(0, 260) : prev.label,
        command: command ? String(command).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.command || ''),
        detail: detail ? String(detail).slice(0, MAX_STEP_DETAIL_CHARS) : (prev.detail || ''),
        exitCode: exitCode !== null && exitCode !== undefined ? exitCode : (prev.exitCode ?? null),
      };
      const step = job.steps[idx];
      if (step.label && !['message', 'reasoning'].includes(step.kind)) job.lastAction = step.label;
    } else {
      if (kind === 'command' && !action && label === undefined) action = 'execute';
      this.appendStep(jobId, kind, label, detail, { key, status, action, target, command, exitCode });
      return;
    }
    job.revision = (job.revision || 0) + 1;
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
    job.revision = (job.revision || 0) + 1;
    job.updatedAt = new Date().toISOString();
    job.lastActivityMono = Date.now();
    job.durationMs = Date.now() - job.startedMono;
  }

  finishJob(jobId, {
    status, responseText = '', error = null, changedFiles, diffStat, diffText, diffSource,
    turnChanges, workspaceChanges, diffTruncated, tokenUsage = null, tokenUsageScopes, speed, model = null, reasoningEffort = null, threadId = null,
  }, { deferBusy = false } = {}) {
    const pending = this._pendingArchives.get(jobId);
    if (pending) return this._commitArchive(pending, { deferBusy });
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    const now = new Date().toISOString();
    job.status = status;
    job.phase = status;
    job.finishedAt = now;
    job.revision = (job.revision || 0) + 1;
    job.updatedAt = now;
    job.durationMs = Date.now() - job.startedMono;
    if (model) job.model = model;
    if (reasoningEffort) job.reasoningEffort = reasoningEffort;
    if (threadId) job.threadId = threadId;
    if (responseText) job.responseText = responseText;
    else if (job.liveText && !job.responseText) job.responseText = job.liveText;
    if (error) job.error = String(error);
    if (Array.isArray(changedFiles)) job.changedFiles = changedFiles;
    if (turnChanges) job.turnChanges = turnChanges;
    if (workspaceChanges) job.workspaceChanges = workspaceChanges;
    if (diffTruncated !== undefined) job.diffTruncated = diffTruncated;
    if (typeof diffStat === 'string') job.diffStat = diffStat;
    if (typeof diffText === 'string') job.diffText = diffText;
    job.diffSource = diffSource ?? (job.diffText ? 'turn' : (job.diffStat ? 'git' : null));
    if (tokenUsage) job.tokenUsage = tokenUsage;
    if (tokenUsageScopes !== undefined) job.tokenUsageScopes = tokenUsageScopes;
    if (speed !== undefined) job.speed = speed;

    this._activeJobs.delete(jobId);
    this._lastPersistAt.delete(jobId);
    return this._commitArchive({ job }, { deferBusy });
  }

  _commitArchive(entry, { deferBusy, boot = false }) {
    const { job, pendingFile, recovering } = entry;
    try {
      const archived = this._archiveJob(job, { pendingFile, recovering });
      this._pendingArchives.delete(job.jobId);
      // Boot publishes the manifest only after processing every original intent.
      if (!boot) this._writeActiveManifest([...this._activeJobs.keys()]);
      if (!this._pendingArchives.size) {
        clearTimeout(this._archiveRetry);
        this._archiveRetry = null;
      }
      if (!boot) return this._cloneJob(archived);
    } catch (err) {
      if (boot && !BUSY_FILE_ERRORS.has(err.code)) throw err;
      this._pendingArchives.set(job.jobId, entry);
      if (!this._archiveRetry) {
        this._archiveRetry = setTimeout(() => {
          this._archiveRetry = null;
          for (const entry of [...this._pendingArchives.values()]) {
            try { this._commitArchive(entry, { deferBusy: true }); }
            catch (error) { console.warn('[bridge] Job archive retry failed:', error.message); }
          }
        }, 1000);
        this._archiveRetry.unref();
      }
      if (!deferBusy || !BUSY_FILE_ERRORS.has(err.code)) throw err;
      if (!boot) return { ...this._cloneJob(job), archivePending: true };
    }
  }

  _archiveJob(job, { pendingFile = null, recovering = false } = {}) {
    if (!recovering) this.syncPanelEventsMeta();
    const id = sanitizeJobId(job.jobId);
    const stagedFile = pendingFile || join(this.paths.pendingJobsDir, id + ARCHIVING_SUFFIX);
    if (!pendingFile && existsSync(stagedFile)) {
      // Retrying the index/rename must preserve the first durable terminal result.
      const staged = JSON.parse(readFileSync(stagedFile, 'utf8'));
      if (staged.jobId !== job.jobId) throw new Error('Pending archive ID mismatch');
      job = staged;
    }
    // History access can resolve an unclaimed workspace later. Restart only needs
    // the explicit owner to commit a pending result or mark an active job interrupted.
    const archived = recovering && !assignedConversationId(job.conversationId)
      ? { ...job, conversationId: null } : this._enrichJobConversation(job);
    if (archived.speed?.estimated) archived.speed = { ...archived.speed, streamTps: null, estimated: false };
    const cid = archived.conversationId;
    const file = this._pathsFor(cid).historyFile;
    // Stage the full result before indexing it. Boot can replay either half of the commit.
    writeJsonAtomicSync(stagedFile, archived);
    if (cid && !this.getConversationState(cid)) this.upsertConversationMeta(cid, { title: archived.conversationTitle });
    this._writeHistory(file, [...this._readHistory(file), this._summarizeJob(archived)]);
    if (cid) {
      const state = this.getConversationState(cid);
      if (!state.lastResult || historyTime(archived) >= historyTime(state.lastResult)) {
        this._saveConversationState({ ...state, lastResult: {
          status: archived.status, finishedAt: archived.finishedAt, windowId: archived.windowId || null,
        } });
      }
    }
    renameSync(stagedFile, join(this.paths.jobsDir, id + '.json'));
    return archived;
  }

  _hasDetail(row) {
    if (!this._detailAvailability.has(row)) {
      this._detailAvailability.set(row, existsSync(join(this.paths.jobsDir, sanitizeJobId(row.jobId) + '.json')));
    }
    return this._detailAvailability.get(row);
  }

  _historyPage(rows, limit, state) {
    return rows.slice(0, limit).map((row) => ({
      ...row,
      pinned: this._pinnedJobs.has(row.jobId),
      detailAvailable: this._hasDetail(row),
      conversationTitle: row.conversationTitle || state?.title || '',
      errorPreview: row.errorPreview ?? (row.error ? String(row.error).slice(0, 140) : ''),
      changedFileCount: row.changedFileCount ?? (Array.isArray(row.changedFiles) ? row.changedFiles.length : 0),
    }));
  }

  listConversationHistory(conversationId, { limit = 60, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const rows = this._readHistory(this._pathsFor(conversationId).historyFile);
    const selected = search || model ? rows.filter(historyFilter(search, model)) : rows;
    const page = selected.slice(Math.max(0, selected.length - limit)).reverse();
    return this._historyPage(page, limit, this.getConversationState(conversationId));
  }

  listHistory(options = {}) {
    return this.listHistoryPage(options).history;
  }

  listHistoryPage({ limit = 120, offset = 0, search = '', model = '', conversationId = '' } = {}) {
    offset = Math.max(0, Math.trunc(Number(offset)) || 0);
    limit = Math.max(1, Math.min(200, Math.trunc(Number(limit)) || 50));
    if (conversationId) {
      this._promoteUnassignedHistory();
      const rows = this._readHistory(this._pathsFor(conversationId).historyFile).filter(historyFilter(search, model)).reverse();
      return { history: this._historyPage(rows.slice(offset, offset + limit), limit, this.getConversationState(conversationId)),
        ...historyCursor(rows.length, offset, limit) };
    }
    const groups = this.listConversationGroups({ limitPerConv: offset + limit, search, model });
    const totalCount = groups.reduce((sum, g) => sum + g.totalCount, 0);
    return { history: mergeConversationHistory(groups, offset + limit).slice(offset), ...historyCursor(totalCount, offset, limit) };
  }

  listConversationGroups({ limitPerConv = 50, offset = 0, search = '', model = '' } = {}) {
    this._promoteUnassignedHistory();
    const matches = historyFilter(search, model);
    const groups = new Map();
    const addGroup = (cid, state) => {
      const group = { conversationId: cid, state, activeJobs: [], history: [], historyCount: 0, ...historyCursor(0, offset, limitPerConv), updatedAt: state?.updatedAt || 0 };
      groups.set(cid, group);
      return group;
    };
    for (const dir of this._conversationDirs()) {
      const rows = this._readHistory(join(dir, 'history.jsonl')).filter(matches).reverse();
      const state = this._conversations.get(rows[0]?.conversationId) || readJsonSafeSync(join(dir, 'state.json'));
      if (!state && !rows.length) continue;
      const group = addGroup(state?.conversationId || rows[0]?.conversationId || UNASSIGNED, state ? { ...state } : null);
      group.history = this._historyPage(rows.slice(offset, offset + limitPerConv), limitPerConv, state);
      Object.assign(group, historyCursor(rows.length, offset, limitPerConv));
      group.historyCount = rows.length;
      group.pinnedCount = rows.filter((row) => this._pinnedJobs.has(row.jobId)).length;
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
    const protectedIds = new Set([...this._activeJobs.keys(), ...this._pendingArchives.keys(), ...this._pinnedJobs].map(sanitizeJobId));
    const indexes = historyFiles.filter((file) => existsSync(file)).map((file) => ({ file, rows: this._readHistory(file) }));
    const indexedIds = new Set(indexes.flatMap(({ rows }) => rows.map((row) => sanitizeJobId(row.jobId))));
    const clearedIds = new Set();
    const failedIds = new Set();
    this._detailAvailability = new WeakMap();
    for (const name of readdirSync(this.paths.jobsDir)) {
      const suffix = name.endsWith(ARCHIVING_SUFFIX) ? ARCHIVING_SUFFIX : '.json';
      if (!name.endsWith(suffix)) continue;
      const id = name.slice(0, -suffix.length);
      if (protectedIds.has(id)) continue;
      const file = join(this.paths.jobsDir, name);
      if (cid) {
        const job = readJsonSafeSync(file);
        if (!job) {
          if (indexedIds.has(id)) failedIds.add(id);
          continue;
        }
        if ((this._enrichJobConversation(job).conversationId || UNASSIGNED) !== cid) continue;
      }
      try {
        rmSync(file, { force: true });
        clearedIds.add(id);
      } catch (err) {
        if (!BUSY_FILE_ERRORS.has(err.code)) throw err;
        failedIds.add(id);
      }
    }
    for (const { file, rows } of indexes) {
      const kept = rows.filter((row) => protectedIds.has(sanitizeJobId(row.jobId)) || failedIds.has(sanitizeJobId(row.jobId)));
      if (kept.length === rows.length) continue;
      this._writeHistory(file, kept);
      const state = file !== this.paths.historyIndexFile && this.getConversationState(rows.at(-1)?.conversationId);
      if (state?.lastResult) {
        const last = kept.at(-1);
        this._saveConversationState({ ...state, lastResult: last ? {
          status: last.status, finishedAt: last.finishedAt, windowId: last.windowId || null,
        } : null });
      }
    }
    for (const id of indexedIds) if (!protectedIds.has(id)) clearedIds.add(id);
    for (const id of failedIds) clearedIds.delete(id);
    return { clearedCount: clearedIds.size, ...(failedIds.size && { failedCount: failedIds.size }) };
  }

  setJobPinned(jobId, pinned, conversationId) {
    if (typeof pinned !== 'boolean' || typeof jobId !== 'string' || !jobId || jobId !== sanitizeJobId(jobId)) {
      throw Object.assign(new Error('Invalid job pin'), { statusCode: 400 });
    }
    const job = this.getJob(jobId);
    if (job && (job.jobId !== jobId || job.status === 'running')) {
      throw Object.assign(new Error('Archived job required'), { statusCode: 409 });
    }
    if (!job && !this._pinnedJobs.has(jobId)) {
      const dirs = conversationId ? [this._pathsFor(conversationId).dir] : this._conversationDirs();
      if (!dirs.some((dir) => this._readHistory(join(dir, 'history.jsonl')).some((row) => row.jobId === jobId))) {
        throw Object.assign(new Error('History record not found'), { statusCode: 404 });
      }
    }
    const next = new Set(this._pinnedJobs);
    if (pinned) next.add(jobId);
    else next.delete(jobId);
    writeJsonAtomicSync(this.paths.pinnedJobsFile, [...next]);
    this._pinnedJobs = next;
    // An older detail can outlive the per-conversation summary cap.
    if (pinned && job) {
      const file = this._pathsFor(job.conversationId).historyFile;
      const rows = this._readHistory(file);
      if (!rows.some((row) => row.jobId === jobId)) this._writeHistory(file, [...rows, this._summarizeJob(job)]);
    }
    return { jobId, pinned };
  }

  _retentionPlan(maxDetails) {
    if (maxDetails !== null && (!Number.isSafeInteger(maxDetails) || maxDetails < 0)) {
      throw Object.assign(new Error('保留数量必须为非负整数或不限'), { statusCode: 400 });
    }
    const details = [];
    if (maxDetails !== null) {
      for (const entry of readdirSync(this.paths.jobsDir, { withFileTypes: true })) {
        if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
        const id = entry.name.slice(0, -5);
        if (this._activeJobs.has(id) || this._pendingArchives.has(id) || this._pinnedJobs.has(id)) continue;
        const stat = statSync(join(this.paths.jobsDir, entry.name));
        details.push({ name: entry.name, size: stat.size, mtimeMs: stat.mtimeMs });
      }
    }
    details.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
    const candidates = details.slice(maxDetails ?? 0);
    const preview = {
      maxDetails, fileCount: candidates.length, totalBytes: candidates.reduce((sum, file) => sum + file.size, 0),
      previewToken: createHash('sha256').update(JSON.stringify([maxDetails, candidates])).digest('hex'),
    };
    return { candidates, preview };
  }

  previewRetention(maxDetails = this._settings.maxJobDetails) {
    return this._retentionPlan(maxDetails).preview;
  }

  applyRetention({ maxDetails, previewToken }) {
    const { candidates, preview } = this._retentionPlan(maxDetails);
    if (typeof previewToken !== 'string' || previewToken !== preview.previewToken) {
      throw Object.assign(new Error('可清理文件已变化，请重新预览'), { statusCode: 409 });
    }
    this.updateSettings({ maxJobDetails: maxDetails });
    this._detailAvailability = new WeakMap();
    let clearedCount = 0, freedBytes = 0;
    for (const { name, size } of candidates) {
      try {
        rmSync(join(this.paths.jobsDir, name));
        clearedCount++;
        freedBytes += size;
      } catch (err) {
        if (!['EBUSY', 'EPERM', 'EACCES', 'ENOENT'].includes(err.code)) throw err;
      }
    }
    const failedCount = candidates.length - clearedCount;
    return { clearedCount, freedBytes, ...(failedCount && { failedCount }) };
  }

  _persistJobFile(job, { force = true } = {}) {
    try {
      const now = Date.now();
      if (!force) {
        const last = this._lastPersistAt.get(job.jobId) || 0;
        if (now - last < 1200) return;
      }
      const file = join(this.paths.jobsDir, `${sanitizeJobId(job.jobId)}.json`);
      writeJsonAtomicSync(file, job);
      this._lastPersistAt.set(job.jobId, now);
    } catch (err) {
      if (force) throw err;
      // Retry transient hot-stream writes on the next persistence interval.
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
        this._loadConversationRegistry();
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
      updatedAt: job.updatedAt, revision: job.revision || 0,
      finishedAt: job.finishedAt,
      durationMs: job.status === 'running' ? Date.now() - job.startedMono : job.durationMs,
      idleMs: job.status === 'running' ? Date.now() - job.lastActivityMono : 0,
      model: job.model,
      reasoningEffort: job.reasoningEffort,
      sandbox: job.sandbox,
      cwd: job.cwd,
      conversationId: job.conversationId || null,
      ...(job.windowId && { windowId: job.windowId }),
      conversationTitle: job.conversationTitle || '',
      threadId: job.threadId,
      sessionKey: job.sessionKey,
      promptPreview: (job.prompt || '').slice(0, 320),
      responsePreview: reply.slice(0, 500),
      responseLength: reply.length,
      lastStep: lastStep ? lastStep.label : '',
      lastAction: job.lastAction || job.steps?.findLast((s) => s.label && !['message', 'reasoning'].includes(s.kind))?.label || '',
      stepCount: job.steps?.length || 0,
      changedFiles: changedFiles.slice(0, 30),
      changedFileCount: changedFiles.length,
      turnChangedFileCount: job.turnChanges?.length,
      workspaceChangedFileCount: job.workspaceChanges?.length,
      diffTruncated: job.diffTruncated,
      diffStat: job.diffStat || '',
      diffSource: job.diffSource ?? null,
      tokenUsage: job.tokenUsage || null,
      tokenUsageScopes: job.tokenUsageScopes || null,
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
