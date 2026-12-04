/**
 * @fileoverview Persistent local storage for settings, full job records (no truncation), history index, and sessions.
 */

import { appendFileSync, existsSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ensureDirSync,
  getBridgePaths,
  getWorkspaceMatches,
  normalizeWindowsPath,
  readJsonSafeSync,
  REASONING_EFFORTS,
  SANDBOX_MODES,
  writeJsonAtomicSync,
  writeTextAtomicSync,
} from './paths.mjs';

const MAX_HISTORY_RECORDS = 500;
const MAX_CONVERSATIONS = 300;
const MAX_STEP_EVENTS = 160;
const MAX_LIVE_BUFFER_CHARS = 250_000;
const MAX_STEP_DETAIL_CHARS = 12_000;
const SETTINGS_SCHEMA_VERSION = 2;

export const DEFAULT_SETTINGS = Object.freeze({
  settingsVersion: SETTINGS_SCHEMA_VERSION,
  model: null,
  reasoningEffort: null,
  sandbox: 'workspace-write',
  uiLockOverride: true,
  syncToConfigToml: false,
  capsuleDockMode: 'dual', // 'dual' | 'topbar' | 'composer' | 'sidebar'
  uiTheme: 'auto', // 'auto' | 'light' | 'dark'
  codexEnabled: false,
  defaultCodexEnabled: false,
  conversationPermissions: {},
  enableWindowOverlay: true,
  language: 'auto', // 'auto' | 'zh-CN' | 'en-US'
  defaultWaitSec: 90,
  idleTimeoutSec: 600, // 0 = disabled (no idle timeout)
  maxRuntimeSec: 0, // 0 = unlimited total runtime
});

function normalizeConversationPermissions(raw) {
  if (!raw || typeof raw !== 'object') return {};
  const entries = [];
  for (const [key, val] of Object.entries(raw)) {
    const cid = String(key || '').trim();
    if (!cid || cid.length > 128) continue;
    if (typeof val === 'boolean') {
      entries.push([cid, { enabled: val, updatedAt: Date.now() }]);
    } else if (val && typeof val === 'object') {
      entries.push([cid, {
        enabled: Boolean(val.enabled),
        updatedAt: Number(val.updatedAt) || Date.now(),
      }]);
    }
  }
  entries.sort((a, b) => (b[1].updatedAt || 0) - (a[1].updatedAt || 0));
  return Object.fromEntries(entries.slice(0, 100));
}

export function normalizeSettings(raw) {
  const src = raw && typeof raw === 'object' ? raw : {};
  const model = typeof src.model === 'string' && src.model.trim() ? src.model.trim() : null;
  const reasoningEffort = REASONING_EFFORTS.includes(src.reasoningEffort) ? src.reasoningEffort : null;
  const sandbox = SANDBOX_MODES.includes(src.sandbox) ? src.sandbox : DEFAULT_SETTINGS.sandbox;
  const capsuleDockMode = ['dual', 'topbar', 'composer', 'sidebar'].includes(src.capsuleDockMode)
    ? src.capsuleDockMode
    : DEFAULT_SETTINGS.capsuleDockMode;
  const uiTheme = ['auto', 'light', 'dark'].includes(src.uiTheme)
    ? src.uiTheme
    : DEFAULT_SETTINGS.uiTheme;
  const codexEnabled = Boolean(src.codexEnabled);
  const defaultCodexEnabled = Boolean(src.defaultCodexEnabled);
  const conversationPermissions = normalizeConversationPermissions(src.conversationPermissions);
  const language = ['auto', 'zh-CN', 'en-US'].includes(src.language) ? src.language : 'auto';
  const defaultWaitSec = clampInt(src.defaultWaitSec, 10, 120, DEFAULT_SETTINGS.defaultWaitSec);
  const isLegacySchema = Number(src.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION;
  const rawIdle = isLegacySchema && src.idleTimeoutSec === 300 ? DEFAULT_SETTINGS.idleTimeoutSec : src.idleTimeoutSec;
  const rawMax = isLegacySchema && src.maxRuntimeSec === 1800 ? DEFAULT_SETTINGS.maxRuntimeSec : src.maxRuntimeSec;
  const idleTimeoutSec = normalizeOptionalTimeoutSec(rawIdle, 30, 86400, DEFAULT_SETTINGS.idleTimeoutSec);
  const maxRuntimeSec = normalizeOptionalTimeoutSec(rawMax, 60, 86400, DEFAULT_SETTINGS.maxRuntimeSec);

  return {
    settingsVersion: SETTINGS_SCHEMA_VERSION,
    model,
    reasoningEffort,
    sandbox,
    uiLockOverride: src.uiLockOverride !== false,
    syncToConfigToml: Boolean(src.syncToConfigToml),
    capsuleDockMode,
    uiTheme,
    codexEnabled,
    defaultCodexEnabled,
    conversationPermissions,
    enableWindowOverlay: src.enableWindowOverlay !== false && capsuleDockMode !== 'sidebar',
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

export class BridgeStore {
  constructor(dataDir) {
    this.paths = getBridgePaths(dataDir);
    ensureDirSync(this.paths.dataDir);
    ensureDirSync(this.paths.jobsDir);
    ensureDirSync(this.paths.clientsDir);
    const rawSettings = readJsonSafeSync(this.paths.settingsFile, {});
    this._settings = normalizeSettings(rawSettings);
    if (existsSync(this.paths.settingsFile) && Number(rawSettings?.settingsVersion || 1) < SETTINGS_SCHEMA_VERSION) {
      writeJsonAtomicSync(this.paths.settingsFile, this._settings);
    }
    this._threads = readJsonSafeSync(this.paths.threadsFile, {});
    if (!this._threads || typeof this._threads !== 'object') {
      this._threads = {};
    }
    const saved = readJsonSafeSync(this.paths.conversationsFile, {});
    const entries = Object.entries(saved || {})
      .filter(([cid, meta]) => cid && meta?.conversationId === cid)
      .map(([cid, meta]) => [cid, { ...meta, updatedAt: new Date(meta.updatedAt).getTime() || 0 }])
      .sort(([, a], [, b]) => a.updatedAt - b.updatedAt);
    this._conversations = new Map(entries.slice(-MAX_CONVERSATIONS));
    if (entries.length > MAX_CONVERSATIONS) {
      writeJsonAtomicSync(this.paths.conversationsFile, Object.fromEntries(this._conversations));
    }
    this._seenPanelEvents = new Set();
    this._lastPanelEventScan = -Infinity;
    this.syncPanelEventsMeta();
    this._activeJobs = new Map();
    this._lastPersistAt = new Map();
    this._historyCache = null;
    this._reconcileOrphanedJobsOnBoot();
  }

  _reconcileOrphanedJobsOnBoot() {
    try {
      const files = readdirSync(this.paths.jobsDir).filter((f) => f.endsWith('.json'));
      for (const f of files) {
        const p = join(this.paths.jobsDir, f);
        const rec = readJsonSafeSync(p, null);
        if (rec && rec.status === 'running') {
          rec.status = 'interrupted';
          rec.finishedAt = new Date().toISOString();
          rec.error = 'Bridge daemon restarted while job was in progress.';
          writeJsonAtomicSync(p, rec);
          this._appendHistorySummary(rec);
        }
      }
    } catch {
      // ignore startup reconciliation errors
    }
  }

  getSettings() {
    return {
      ...this._settings,
      conversationPermissions: { ...(this._settings.conversationPermissions || {}) },
    };
  }

  updateSettings(patch) {
    const merged = normalizeSettings({ ...this._settings, ...(patch || {}) });
    this._settings = merged;
    writeJsonAtomicSync(this.paths.settingsFile, merged);
    return this.getSettings();
  }

  setConversationPermission(conversationId, enabled) {
    const cid = String(conversationId || '').trim();
    const nextEnabled = Boolean(enabled);
    const nextPerms = { ...(this._settings.conversationPermissions || {}) };
    if (cid) {
      nextPerms[cid] = { enabled: nextEnabled, updatedAt: Date.now() };
    }
    return this.updateSettings({
      codexEnabled: nextEnabled,
      conversationPermissions: nextPerms,
    });
  }

  upsertConversationMeta(conversationId, patch = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid || cid.length > 128) return null;
    const prev = this._conversations.get(cid);
    const title = String(patch?.title || '').trim() || prev?.title || '';
    const workspacePath = normalizeWindowsPath(patch?.workspacePath) || prev?.workspacePath || '';
    const sameWorkspace = !prev?.workspacePath || workspacePath === prev.workspacePath;
    const workspaceName = String(patch?.workspaceName || '').trim()
      || (sameWorkspace && prev?.workspaceName) || basename(workspacePath);
    if (!title && !workspacePath && !workspaceName) return null;
    if (prev && title === prev.title && workspacePath === prev.workspacePath && workspaceName === prev.workspaceName) {
      return { ...prev };
    }

    const meta = { conversationId: cid, title, workspaceName, workspacePath, updatedAt: Date.now() };
    const next = new Map(this._conversations);
    next.delete(cid);
    next.set(cid, meta);
    if (next.size > MAX_CONVERSATIONS) next.delete(next.keys().next().value);
    writeJsonAtomicSync(this.paths.conversationsFile, Object.fromEntries(next));
    this._conversations = next;
    return { ...meta };
  }

  getConversationMeta(conversationId) {
    this.syncPanelEventsMeta();
    const meta = this._conversations.get(conversationId);
    return meta ? { ...meta } : null;
  }

  getConversations() {
    this.syncPanelEventsMeta();
    return Object.fromEntries(Array.from(this._conversations, ([cid, meta]) => [cid, { ...meta }]));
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
      updatedAt: new Date().toISOString(),
    };
    writeJsonAtomicSync(this.paths.threadsFile, this._threads);
  }

  deleteThreadMeta(threadId) {
    if (!threadId || !this._threads[threadId]) return;
    delete this._threads[threadId];
    writeJsonAtomicSync(this.paths.threadsFile, this._threads);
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
      conversationId: conversationId || null,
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
      changedFiles: [],
      tokenUsage: null,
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
    return job ? this._enrichJobConversation(job) : null;
  }

  listActiveJobs() {
    this.syncPanelEventsMeta();
    return Array.from(this._activeJobs.values())
      .sort((a, b) => b.startedMono - a.startedMono)
      .map((j) => this._enrichJobConversation(this._summarizeJob(j)));
  }

  updateActiveJob(jobId, patch) {
    const job = this._activeJobs.get(jobId);
    if (!job) return null;
    Object.assign(job, patch, {
      updatedAt: new Date().toISOString(),
      lastActivityMono: Date.now(),
      durationMs: Date.now() - job.startedMono,
    });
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

  finishJob(jobId, { status, responseText = '', error = null, changedFiles = [], diffStat = '', diffText = '', tokenUsage = null, model = null, reasoningEffort = null, threadId = null }) {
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
    if (tokenUsage) job.tokenUsage = tokenUsage;

    this._activeJobs.delete(jobId);
    this._lastPersistAt.delete(jobId);
    this._persistJobFile(job, { force: true });
    this._appendHistorySummary(job);
    return this._cloneJob(job);
  }

  listHistory({ limit = 50, search = '', model = '' } = {}) {
    this.syncPanelEventsMeta();
    const rows = this._loadHistoryIndex();
    const q = String(search || '').trim().toLowerCase();
    const m = String(model || '').trim();
    const filtered = rows.filter((r) => {
      if (m && r.model !== m) return false;
      if (q) {
        const hay = `${r.promptPreview || ''}\n${r.responsePreview || ''}\n${r.cwd || ''}\n${r.model || ''}`.toLowerCase();
        if (!hay.includes(q)) return false;
      }
      return true;
    });
    const matchesByCwd = new Map();
    return filtered.slice(-Math.max(1, Math.min(200, limit))).reverse()
      .map((row) => this._enrichJobConversation(row, matchesByCwd));
  }

  clearHistory() {
    this._historyCache = [];
    writeTextAtomicSync(this.paths.historyIndexFile, '');
    try {
      const files = readdirSync(this.paths.jobsDir).filter((f) => f.endsWith('.json'));
      for (const f of files) {
        const id = f.slice(0, -5);
        if (!this._activeJobs.has(id)) {
          rmSync(join(this.paths.jobsDir, f), { force: true });
        }
      }
    } catch {
      // ignore cleanup errors
    }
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

  _loadHistoryIndex() {
    if (this._historyCache) return this._historyCache;
    if (!existsSync(this.paths.historyIndexFile)) {
      this._historyCache = [];
      return this._historyCache;
    }
    const lines = readFileSync(this.paths.historyIndexFile, 'utf8')
      .split(/\r?\n/)
      .filter(Boolean);
    const out = [];
    for (const line of lines) {
      try {
        out.push(JSON.parse(line));
      } catch {
        // skip corrupted line
      }
    }
    this._historyCache = out;
    return out;
  }

  _appendHistorySummary(job) {
    const summary = this._summarizeJob(job);
    const list = this._loadHistoryIndex();
    const idx = list.findIndex((x) => x.jobId === summary.jobId);
    if (idx >= 0) list[idx] = summary;
    else list.push(summary);

    if (list.length > MAX_HISTORY_RECORDS + 50) {
      this._historyCache = list.slice(-MAX_HISTORY_RECORDS);
      writeTextAtomicSync(
        this.paths.historyIndexFile,
        this._historyCache.map((r) => JSON.stringify(r)).join('\n') + '\n'
      );
      return;
    }
    try {
      appendFileSync(this.paths.historyIndexFile, JSON.stringify(summary) + '\n', 'utf8');
    } catch {
      // ignore append errors
    }
  }

  _enrichJobConversation(job, matchesByCwd) {
    let meta = this._conversations.get(job.conversationId);
    if (!job.conversationId && job.cwd) {
      if (matchesByCwd?.has(job.cwd)) {
        meta = matchesByCwd.get(job.cwd);
      } else {
        const matches = getWorkspaceMatches(job.cwd, this._conversations.values());
        matches.sort((a, b) => Number(b.exact) - Number(a.exact)
          || b.meta.workspacePath.length - a.meta.workspacePath.length
          || b.meta.updatedAt - a.meta.updatedAt);
        meta = matches[0]?.meta;
        matchesByCwd?.set(job.cwd, meta);
      }
    }
    return {
      ...job,
      conversationId: job.conversationId || meta?.conversationId || null,
      conversationTitle: job.conversationTitle || meta?.title || '',
    };
  }

  _summarizeJob(job) {
    const reply = job.responseText || job.liveText || '';
    const lastStep = job.steps?.length ? job.steps[job.steps.length - 1] : null;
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
      changedFiles: (job.changedFiles || []).slice(0, 30),
      diffStat: job.diffStat || '',
      tokenUsage: job.tokenUsage || null,
      error: job.error || null,
    };
  }

  _cloneJob(job) {
    return JSON.parse(JSON.stringify(job));
  }
}

function sanitizeJobId(id) {
  return String(id || 'unknown').replace(/[^A-Za-z0-9._-]/g, '_');
}
