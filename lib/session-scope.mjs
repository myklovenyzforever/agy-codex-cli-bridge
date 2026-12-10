import { isAbsolute, relative, sep } from 'node:path';
import { getWorkspaceMatches, normalizeWindowsPath } from './paths.mjs';

const PENDING_NEW_ACCESS_TTL_MS = 30 * 60 * 1000;

function validWindowId(id) {
  return typeof id === 'string' && /^[a-z0-9_-]{1,128}$/i.test(id);
}

// null means neither side supplied enough information to identify the workspace.
export function sameWorkspace(a, b) {
  if (a.project && b.project && a.project !== b.project) return false;
  if (a.workspacePath && b.workspacePath) {
    return getWorkspaceMatches(a.workspacePath, [b]).some((match) => match.exact);
  }
  return a.project && b.project ? true : null;
}

export function matchesTaskWorkspace(candidate, workspace, cwd) {
  const match = sameWorkspace(candidate, workspace);
  if (match === false || !cwd || !candidate.workspacePath) return match;
  const subpath = relative(candidate.workspacePath, normalizeWindowsPath(cwd));
  return !isAbsolute(subpath) && subpath !== '..' && !subpath.startsWith('..' + sep);
}

export class SessionScope {
  constructor(store) {
    this.store = store;
    this._activeConversationId = null;
    this._windows = new Map();
    this._panelWindows = new Map();
    this._pendingNewAccess = new Map();
    this._pendingNewAccessRevision = Date.now() * 1000;
    this._windowVisibilityRevision = this._pendingNewAccessRevision;
    this._pendingNewAccessTimer = null;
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

  getJobWindowId({ windowId, conversationId }) {
    if (validWindowId(windowId)) return this._panelWindows.get(windowId) || windowId;
    if (!conversationId) return null;
    const owners = [...this._windows.values()].filter((win) => !win.detached && win.conversationId === conversationId);
    return owners.length === 1 ? owners[0].windowId : null;
  }

  resolveTargetConversationId({ conversationId = null, cwd = null, windowId } = {}) {
    const explicit = String(conversationId || '').trim();
    if (explicit) return explicit;
    if (windowId != null) return this.observeWindow(windowId).conversationId || null;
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
        const win = this._windows.get(key);
        if (win) win.draftConsumedRevision = win.draftRevision = this._pendingNewAccessRevision;
      } else {
        nextExpiry = Math.min(nextExpiry, expiresAt);
      }
    }
    for (const [id, win] of this._windows) {
      if (now - win.seenAt < PENDING_NEW_ACCESS_TTL_MS) continue;
      this._windows.delete(id);
      for (const [panelId, owner] of this._panelWindows) if (owner === id) this._panelWindows.delete(panelId);
    }
    if (Number.isFinite(nextExpiry)) {
      this._pendingNewAccessTimer = setTimeout(() => this._prunePendingNewAccess(), nextExpiry - now);
      this._pendingNewAccessTimer.unref();
    }
  }

  observeWindow(rawId, { conversationId, workspacePath, project } = {}) {
    if (!validWindowId(rawId)) throw Object.assign(new Error('A valid windowId is required'), { statusCode: 400 });
    const windowId = this._panelWindows.get(rawId) || rawId;
    let win = this._windows.get(windowId);
    if (!win) {
      win = { windowId, capsuleVisible: null, visibilityRevision: 0, draftRevision: 0 };
      this._windows.set(windowId, win);
    }
    win.seenAt = Date.now();
    win.detached = false;
    if (conversationId !== undefined && conversationId !== win.conversationId) {
      win.welcomeHandoff = win.conversationId === null && conversationId
        ? { conversationId, since: win.welcomeSince, expiresAt: win.seenAt + PENDING_NEW_ACCESS_TTL_MS,
          workspacePath: win.workspacePath, project: win.project } : null;
      win.conversationId = conversationId || null;
      if (!conversationId) win.welcomeSince = win.seenAt;
    }
    const path = normalizeWindowsPath(workspacePath);
    if (project && win.project && win.project !== project && !path) win.workspacePath = null;
    if (path && win.workspacePath && sameWorkspace(win, { workspacePath: path }) === false && !project) win.project = null;
    if (project) win.project = project;
    if (path) win.workspacePath = path;
    const draft = this._pendingNewAccess.get(windowId);
    if (draft && sameWorkspace(win, draft) !== false) {
      draft.workspacePath ||= win.workspacePath || null;
      draft.project ||= win.project || null;
    }
    return win;
  }

  // A cross-origin Sidecar may be used before the first CDP probe identifies its parent.
  bindPanelWindow(panelId, windowId) {
    if (!validWindowId(panelId) || !panelId.startsWith('panel-') || !validWindowId(windowId) || !this._windows.has(windowId)) {
      throw Object.assign(new Error('Unknown window binding'), { statusCode: 400 });
    }
    const target = this._windows.get(windowId);
    // A duplicated browser tab can inherit the frame's sessionStorage. It gets a fresh CDP
    // identity, while any outstanding requests from the original panel keep their owner.
    if (this._panelWindows.has(panelId)) return this.windowView(target);
    const source = this._windows.get(panelId);
    if (source && source !== target) {
      if (source.visibilityRevision > target.visibilityRevision) {
        target.capsuleVisible = source.capsuleVisible;
        target.visibilityRevision = source.visibilityRevision;
      }
      if (sameWorkspace(target, source) !== false) {
        target.workspacePath ||= source.workspacePath;
        target.project ||= source.project;
        const draft = this._pendingNewAccess.get(panelId);
        const edits = Object.entries(source.draftFields || {}).filter(([key, rev]) =>
          rev > Math.max(source.draftConsumedRevision || 0, target.draftConsumedRevision || 0, target.draftFields?.[key] || 0));
        if (edits.length) {
          const config = {};
          let enabled;
          for (const [key] of edits) {
            if (key === 'enabled') enabled = draft?.enabled ?? this.store.getSettings().defaultCodexEnabled;
            else config[key] = draft?.config?.[key] ?? null;
          }
          this._editWelcomeDraft(target, { enabled, config }, draft?.armedAt);
        }
      }
      this._pendingNewAccess.delete(panelId);
      this._pendingNewAccessRevision++;
      this._windows.delete(panelId);
    }
    this._panelWindows.set(panelId, windowId);
    return this.windowView(target);
  }

  forgetWindow(windowId) {
    const win = this._windows.get(windowId);
    if (win) win.detached = true;
  }

  windowView(win) {
    return { windowId: win.windowId, windowCapsuleVisible: win.capsuleVisible, windowVisibilityRevision: win.visibilityRevision };
  }

  // A CSP fallback click can be dequeued just after the SPA leaves its welcome page.
  // Apply it only to that verified transition. An existing chat must keep its own access.
  finishWelcomeHandoff(win, enabled) {
    const from = win.welcomeHandoff;
    const conv = this.store.getConversationState(win.conversationId);
    if (!from || from.expiresAt <= Date.now() || from.conversationId !== win.conversationId || sameWorkspace(from, win) === false ||
        (conv && (conv.enabled !== null || conv.createdAt < from.since))) {
      throw Object.assign(new Error('Welcome draft no longer matches a new conversation'), { statusCode: 409 });
    }
    const draft = this._pendingNewAccess.get(win.windowId);
    const matches = draft && sameWorkspace(from, draft) !== false;
    this.store.updateConversationState(win.conversationId, {
      ...(matches && draft.config), enabled: enabled === this.store.getSettings().defaultCodexEnabled ? null : enabled,
    });
    if (matches) this._pendingNewAccess.delete(win.windowId);
    win.draftConsumedRevision = win.draftRevision = ++this._pendingNewAccessRevision;
    win.welcomeHandoff = null;
  }

  setWindowCapsuleVisible(windowId, visible) {
    if (typeof visible !== 'boolean') throw Object.assign(new Error('capsuleVisible must be boolean'), { statusCode: 400 });
    const win = this.observeWindow(windowId);
    win.capsuleVisible = visible;
    win.visibilityRevision = ++this._windowVisibilityRevision;
    return this.windowView(win);
  }

  getPendingNewAccessMap(windowId) {
    if (windowId) {
      const draft = this._pendingNewAccess.get(windowId);
      if (!draft) return {};
      if (draft.updatedAt + PENDING_NEW_ACCESS_TTL_MS > Date.now()) {
        return sameWorkspace(draft, this._windows.get(windowId) || {}) !== false ? { [windowId]: { ...draft } } : {};
      }
      this._prunePendingNewAccess();
      return {};
    }
    this._prunePendingNewAccess();
    return Object.fromEntries(Array.from(this._pendingNewAccess, ([id, draft]) => [id, { ...draft }]));
  }

  getDraftState(windowId) {
    return { pendingNewAccess: this.getPendingNewAccessMap(windowId), pendingNewAccessRevision: this._pendingNewAccessRevision };
  }

  claimPendingNewAccess(conversationId, { windowId, cwd, project } = {}) {
    const cid = String(conversationId || '').trim();
    if (!cid) return null;
    this._prunePendingNewAccess();
    if (!this._pendingNewAccess.size) return null;
    const conv = this.store.getConversationState(cid);
    const workspace = { workspacePath: conv?.workspacePath, project };
    const windows = [...this._windows.values()];
    const owners = windows.filter((w) => w.conversationId === cid);
    let entry;
    if (windowId != null) {
      const win = this.observeWindow(windowId);
      if (owners.length && !owners.includes(win)) return null;
      entry = this._pendingNewAccess.get(win.windowId);
      if (entry && (matchesTaskWorkspace(entry, workspace, cwd) === false || sameWorkspace(win, entry) === false)) return null;
    } else {
      workspace.workspacePath ||= owners[0]?.workspacePath;
      workspace.project ||= owners[0]?.project;
      const matches = [...this._pendingNewAccess.values()].filter((draft) => matchesTaskWorkspace(draft, workspace, cwd) === true);
      if (matches.length !== 1) return null;
      [entry] = matches;
      const candidates = owners.length ? owners : windows.filter((w) => matchesTaskWorkspace(w, workspace, cwd) !== false);
      if (candidates.length !== 1 || candidates[0].detached || candidates[0].windowId !== entry.windowId) return null;
    }
    if (!entry) return null;
    const isBrandNewAfterArmed = !conv || (conv.enabled === null && Number(conv.createdAt) >= entry.armedAt);
    if (!isBrandNewAfterArmed) return null;

    // Keep the check, synchronous store write and one-time consumption in the same event-loop turn.
    const saved = this.store.updateConversationState(cid, { ...entry.config, enabled: entry.enabled });
    if (saved) {
      this._pendingNewAccess.delete(entry.windowId);
      this._pendingNewAccessRevision++;
      const win = this._windows.get(entry.windowId);
      if (win) win.draftConsumedRevision = win.draftRevision = this._pendingNewAccessRevision;
      this._prunePendingNewAccess();
    }
    return saved;
  }

  _editWelcomeDraft(win, { enabled, config }, armedAt) {
    this._prunePendingNewAccess();
    const now = Date.now();
    const old = this._pendingNewAccess.get(win.windowId);
    const existing = old && sameWorkspace(old, win) !== false ? old : null;
    const draft = { ...existing, windowId: win.windowId, armedAt: Math.min(existing?.armedAt ?? now, armedAt ?? now), updatedAt: now,
      workspacePath: win.workspacePath || null, project: win.project || null };
    if (enabled !== undefined) {
      if (enabled === this.store.getSettings().defaultCodexEnabled) delete draft.enabled;
      else draft.enabled = enabled;
    }
    if (config) {
      draft.config = { ...draft.config, ...config };
      for (const k of Object.keys(draft.config)) if (!draft.config[k]) delete draft.config[k];
      if (!Object.keys(draft.config).length) delete draft.config;
    }
    win.draftRevision = ++this._pendingNewAccessRevision;
    win.draftFields ??= {};
    if (enabled !== undefined) win.draftFields.enabled = win.draftRevision;
    for (const key of Object.keys(config || {})) win.draftFields[key] = win.draftRevision;
    if (draft.enabled !== undefined || draft.config) this._pendingNewAccess.set(win.windowId, draft);
    else this._pendingNewAccess.delete(win.windowId);
    this._prunePendingNewAccess();
  }
}
