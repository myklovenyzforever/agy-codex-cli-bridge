import { esc, fmtDur, phaseZh, formatClock, formatRelativeTime, formatTps, deriveJobSpeed, looksLikeMarkdown, renderMarkdown, renderUsage, statusClass, renderJobPlanHtml } from './render-helpers.mjs';
import { formatStepLabel } from './step-format.mjs';
import { splitUnifiedDiff } from './unified-diff.mjs';

/**
 * @fileoverview AGY-Codex-Bridge Right Sidecar Panel frontend inside Antigravity.
 */
(function startPanel(recoveryState, failedVersion) {
const PANEL_ASSET_VERSION = window.__AGY_BRIDGE_PANEL_VERSION__ || null;
const previousPanel = window.__AGYCodexBridgePanel;
let carry = recoveryState;
try { carry ??= previousPanel?.getHotState?.(); } catch {}
try { previousPanel?.dispose?.(); } catch {}
const Controller = window.AbortController || globalThis.AbortController;
const lifecycle = Controller ? new Controller() : null;
const cleanups = new Set();
let disposed = false;
let hotReloadInFlight = false;
let hotReloadAttemptedVersion = failedVersion || null;
let handoffState = null;
let pendingMutations = 0;
let themeTimer = null;

function listen(target, type, listener, options = {}) {
  if (!target?.addEventListener) return;
  let registration = typeof options === 'boolean' ? { capture: options } : options;
  if (lifecycle) registration = { ...registration, signal: lifecycle.signal };
  try { target.addEventListener(type, listener, registration); }
  catch {
    registration = options;
    target.addEventListener(type, listener, registration);
  }
  // Some hosts accept the options object but ignore its signal.
  const remove = () => {
    target.removeEventListener?.(type, listener, registration);
    cleanups.delete(remove);
  };
  cleanups.add(remove);
  return remove;
}

const rootEl = document.getElementById('app');
// Late action completions may only update controls belonging to their own instance.
function currentControl(id) { return disposed ? null : document.getElementById(id); }
const AGENT_AUTO = 'agent';
const AUTO_MODEL_LABEL = '按需分配';
const AUTO_EFFORT_LABEL = '按需分配 (≤max)';
const PENDING_NEW_KEY = Symbol('new conversation');

function sidecarSearchParams() {
  const raw = typeof window.__ANTIGRAVITY_SIDECAR_SEARCH__ === 'string' && window.__ANTIGRAVITY_SIDECAR_SEARCH__
    ? window.__ANTIGRAVITY_SIDECAR_SEARCH__
    : window.location.search || '';
  return new URLSearchParams(raw && !raw.startsWith('?') ? `?${raw}` : raw);
}

function getCurrentConvId() {
  return sidecarSearchParams().get('conversationId')?.trim()
    || String(window.sidecar?.conversationId || '').trim();
}

function initialWindowId() {
  const key = 'agy-codex-bridge:panel-window';
  const create = () => 'panel-' + (globalThis.crypto?.randomUUID?.() || `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`);
  try {
    if (window.parent) {
      if (window.parent.__AGYCodexBridgeWindowId) return window.parent.__AGYCodexBridgeWindowId;
      return window.parent.__AGYCodexBridgePanelId ||= create();
    }
  } catch {} // Cross-origin panels receive the parent identity by postMessage.
  try {
    // A newly opened tab can start with a copy of its opener's sessionStorage.
    const reload = window.performance?.getEntriesByType('navigation')[0]?.type === 'reload';
    const id = (reload && window.sessionStorage?.getItem(key)) || create();
    window.sessionStorage?.setItem(key, id);
    return id;
  } catch { return create(); }
}

let windowId = carry?.windowId || initialWindowId();
let bindingWindowId = null;
const currentProject = () => sidecarSearchParams().get('project') || undefined;

// The host can keep the initial lookup pending, or expose a subscription with no
// unsubscribe method. Both belong to the frame and only retain its current workspace.
const workspace = window[Symbol.for('agy-codex-bridge.panel-workspace')] ??= { path: carry?.cachedWorkspacePath || '' };
watchPanelWorkspace(window.sidecar, workspace);
if (workspace.unsubscribe) cleanups.add(workspace.unsubscribe);

let activeTab = carry?.activeTab || 'monitor';
let state = carry?.state || {
  settings: {
    defaultModel: null,
    defaultReasoningEffort: null,
    defaultSandbox: 'workspace-write',
    defaultUiLockOverride: true,
    syncToConfigToml: false,
    capsuleDockMode: 'dual',
    uiTheme: 'auto',
    defaultCodexEnabled: false,
    defaultWaitSec: 90,
    idleTimeoutSec: 600,
    maxRuntimeSec: 0,
  },
  codexAccess: {
    enabled: false,
    conversationId: null,
    scope: 'conversation_default',
    defaultCodexEnabled: false,
  },
  configDefaults: {},
  effectiveDefaults: {},
  models: [],
  quota: null,
  health: {},
  diagnostics: {},
  activeJobs: [],
  conversationId: null,
  conversationState: null,
  conversationStates: {},
  pendingNewAccess: {},
  conversationActiveJobs: [],
  conversationHistory: [],
  conversationGroups: [],
  threads: [],
};
let manualSelectedJobId = carry?.manualSelectedJobId ?? null;
let inspectorDetail = null;
let detailRequestKey = '';
let activeDetailKey = null;
let queuedDetail = null;
let detailError = '';
let historySearch = carry?.historySearch || '';
let searchTimer = null;
let pollSequence = 0;
let historyRevision = 0;
const historyPages = new Map();
const loadingPages = new Map();
const threadResults = new Map();
const threadActions = new Set();
let draftConfigWrite = Promise.resolve();
let historyModel = carry?.historyModel || '';
let historyScope = carry?.historyScope || 'grouped';
const steerDrafts = new Map(carry?.steerDrafts);
const steerDraftVersion = new Map();
const steerPending = new Set();
const cancelPending = new Set();
const threadPending = new Set();
const replyViewPrefs = new Map();
const selectedDiffFiles = new Map();
const expandedDiffJobs = new Set();
let diffCache = null;
const unwrappedDiffJobs = new Set();
const timeoutDrafts = new Map(carry?.timeoutDrafts);
let pendingTheme = null;
let savingCapsuleSettings = false;
let toastTimer = null;
let lastDynamicSig = '';
const pendingAccessWrites = new Set();
let pendingDraftWrite = null;
let newAccessClaim = null;
let lastObservedCid = getCurrentConvId();
let lastControlSig = '';
let lastActiveListSig = '';
let lastInspectorSig = '';
let lastHistListSig = '';
let pollTimer = null;
let liveTickTimer = null;
let currentPoll = null;
let refreshingQuota = false;
let retentionDraft = carry?.retentionDraft ?? null;
let retentionPreview = null;
let retentionBusy = false;
let clearingHistory = false;
let savingTimeouts = false;
let pollFailureCount = 0;
let stateReceivedAt = carry?.stateReceivedAt || 0;
let inlineConfirmCleanup = null;
let lastHealthSig = '';

// Preserve interactive UI state across 1.6s live polls so scrollbars & dropdowns never snap back
const openDetailKeys = new Set();
const touchedDetailKeys = new Set();
const scrollMemory = new Map();
const lastScrollTops = new WeakMap();
let followBottom = false;
let activeSelectEl = null;
let selectGraceUntil = 0;

listen(rootEl, 'toggle', (e) => {
  updateScrollButtons();
  const det = e.target;
  if (det?.tagName !== 'DETAILS') return;
  const key = det.getAttribute('data-detail-key');
  if (!key) return;
  if (key.startsWith('timeline:')) {
    // Chrome also fires toggle when inserting an already-open timeline.
    if (det.dataset?.renderedOpen === String(det.open)) return;
    if (det.dataset) det.dataset.renderedOpen = String(det.open);
    try { window.sessionStorage?.setItem('agy-codex-bridge:' + key, String(det.open)); } catch {}
  }
  touchedDetailKeys.add(key);
  if (det.open) openDetailKeys.add(key);
  else openDetailKeys.delete(key);
}, true);

listen(rootEl, 'pointerdown', (e) => {
  const sel = e.target?.closest?.('select');
  if (sel) {
    activeSelectEl = sel;
    selectGraceUntil = performance.now() + 250;
  }
}, true);
listen(rootEl, 'focusin', (e) => {
  if (e.target?.tagName === 'SELECT') selectGraceUntil = performance.now() + 250;
}, true);
listen(rootEl, 'change', (e) => {
  if (e.target?.tagName === 'SELECT') {
    activeSelectEl = null;
    selectGraceUntil = performance.now() + 150;
  }
}, true);
listen(rootEl, 'focusout', (e) => {
  if (activeSelectEl === e.target) {
    activeSelectEl = null;
    selectGraceUntil = performance.now() + 150;
  }
}, true);

function isSelectBusyInside(el) {
  if (!el) return false;
  if (activeSelectEl && el.contains(activeSelectEl)) return true;
  const act = document.activeElement;
  if (performance.now() < selectGraceUntil && el.contains(act)) return true;
  try {
    return Boolean(el.querySelector('select:open'));
  } catch {
    return Boolean(act && el.contains(act) && act.tagName === 'SELECT');
  }
}

function isDetailOpen(key, defaultOpen = false) {
  if (!key) return defaultOpen;
  if (touchedDetailKeys.has(key)) return openDetailKeys.has(key);
  if (key.startsWith('timeline:')) {
    try {
      const saved = window.sessionStorage?.getItem('agy-codex-bridge:' + key);
      if (saved != null) return saved === 'true';
    } catch {}
  }
  return defaultOpen;
}

function pageScroller() {
  const content = document.getElementById('tab-content');
  return content?.clientHeight ? content : document.scrollingElement || document.documentElement || document.body;
}

function isNearBottom(el, threshold = 36) {
  return (el?.scrollHeight ?? 0) - (el?.scrollTop ?? 0) - (el?.clientHeight ?? 0) <= threshold;
}

function isNearTop(el, threshold = 36) {
  return (el?.scrollTop ?? 0) <= threshold;
}

function primaryScrollBoxes() {
  const boxes = Array.from(document.querySelectorAll?.('[data-scroll-key^="reply-pre:"]') || []);
  if (activeTab === 'history') {
    const list = document.getElementById('hist-list-slot');
    if (list?.classList.contains('has-selection')) boxes.push(list);
  }
  return boxes.filter((box) => box.clientHeight > 0);
}

function updateScrollButtons() {
  const topButton = document.getElementById('btn-scroll-top');
  const bottomButton = document.getElementById('btn-scroll-bottom');
  if (!topButton && !bottomButton) return;
  const scroller = pageScroller();
  const boxes = primaryScrollBoxes();
  if (topButton) topButton.hidden = isNearTop(scroller, 64) && boxes.every((box) => isNearTop(box, 48));
  if (bottomButton) bottomButton.hidden = isNearBottom(scroller, 64) && boxes.every((box) => isNearBottom(box, 48));
}

function setScrollTop(el, top) {
  el.scrollTop = top;
  // Native scroll events arrive later, with the offset already clamped by layout.
  lastScrollTops.set(el, el.scrollTop);
}

function hasPendingScroll(el) {
  return lastScrollTops.has(el) && el.scrollTop !== lastScrollTops.get(el);
}

function rememberBoxScroll(box, pinnedBottom, manual = false) {
  const key = box.getAttribute('data-scroll-key');
  scrollMemory.set(key, {
    top: box.scrollTop, left: box.scrollLeft, pinnedBottom,
    // A reader can scroll up inside the reply while the page itself stays at the bottom.
    readingAbove: !pinnedBottom && (manual || scrollMemory.get(key)?.readingAbove === true),
  });
}

function recordManualScroll(target, scroller) {
  const atBottom = isNearBottom(scroller);
  if (target !== scroller) {
    rememberBoxScroll(target, isNearBottom(target, 24), true);
  } else if (atBottom && !followBottom) {
    for (const box of primaryScrollBoxes()) {
      const saved = scrollMemory.get(box.getAttribute('data-scroll-key'));
      if (saved) saved.readingAbove = false;
    }
  }
  followBottom = atBottom;
  lastScrollTops.set(target, target.scrollTop);
}

function handleScroll(event) {
  const scroller = pageScroller();
  const target = event.target?.getAttribute?.('data-scroll-key') ? event.target : scroller;
  if (target && target.scrollTop !== lastScrollTops.get(target)) {
    recordManualScroll(target, scroller);
  }
  updateScrollButtons();
}

function scrollToBottom() {
  followBottom = true;
  const scroller = pageScroller();
  if (scroller) setScrollTop(scroller, scroller.scrollHeight);
  for (const box of primaryScrollBoxes()) {
    setScrollTop(box, box.scrollHeight);
    rememberBoxScroll(box, true);
  }
  updateScrollButtons();
}

function scrollToTop() {
  followBottom = false;
  const scroller = pageScroller();
  if (scroller) setScrollTop(scroller, 0);
  for (const box of primaryScrollBoxes()) {
    setScrollTop(box, 0);
    rememberBoxScroll(box, false, true);
  }
  updateScrollButtons();
}

function keyedScrollBoxes(slotEl) {
  const boxes = Array.from(slotEl.querySelectorAll?.('[data-scroll-key]') || []);
  if (slotEl.getAttribute?.('data-scroll-key')) boxes.push(slotEl);
  return boxes;
}

function patchSlotHtml(slotEl, html, onBound) {
  if (!slotEl || isSelectBusyInside(slotEl)) return false;

  const scroller = pageScroller();
  const pageScrollTop = scroller?.scrollTop;
  // A poll can finish after a manual scroll but before its native event is delivered.
  if (hasPendingScroll(scroller)) recordManualScroll(scroller, scroller);
  // Small overflows can be within the bottom threshold even at an offset of zero.
  const shouldStickPageBottom = followBottom ||
    (pageScrollTop > 0 && scroller.scrollHeight > scroller.clientHeight + 20 && isNearBottom(scroller));

  for (const box of keyedScrollBoxes(slotEl)) {
    const pinnedBottom = box.scrollTop > 0 && box.scrollHeight > box.clientHeight + 10 && isNearBottom(box, 24);
    rememberBoxScroll(box, pinnedBottom, hasPendingScroll(box));
  }

  const prevFocus = document.activeElement;
  const focusId = prevFocus && slotEl.contains(prevFocus) ? prevFocus.id : '';
  const selStart = focusId && typeof prevFocus.selectionStart === 'number' ? prevFocus.selectionStart : null;
  const selEnd = focusId && typeof prevFocus.selectionEnd === 'number' ? prevFocus.selectionEnd : null;

  slotEl.innerHTML = html;

  for (const det of slotEl.querySelectorAll?.('details[data-detail-key]') || []) {
    const dk = det.getAttribute('data-detail-key');
    if (dk && touchedDetailKeys.has(dk)) {
      det.open = openDetailKeys.has(dk);
    }
  }
  onBound?.();

  if (focusId) {
    const restored = slotEl.querySelector(`#${CSS.escape(focusId)}`);
    if (restored && typeof restored.focus === 'function') {
      restored.focus({ preventScroll: true });
      if (selStart !== null && selEnd !== null && typeof restored.setSelectionRange === 'function') {
        try { restored.setSelectionRange(selStart, selEnd); } catch {}
      }
    }
  }
  const primaryBoxes = shouldStickPageBottom ? primaryScrollBoxes() : [];
  for (const box of keyedScrollBoxes(slotEl)) {
    const saved = scrollMemory.get(box.getAttribute('data-scroll-key'));
    if (saved) box.scrollLeft = saved.left;
    if (saved?.pinnedBottom || (!saved?.readingAbove && primaryBoxes.includes(box))) {
      setScrollTop(box, box.scrollHeight);
    } else if (saved) {
      setScrollTop(box, saved.top);
    }
  }
  if (scroller) setScrollTop(scroller, shouldStickPageBottom ? scroller.scrollHeight : pageScrollTop);
  updateScrollButtons();
  return true;
}

function updateLiveDurations() {
  if (document.visibilityState === 'hidden') return;
  const durations = new Map((state.activeJobs || []).map((job) => [job.jobId, job.durationMs]));
  const now = Date.now();
  for (const el of document.querySelectorAll?.('[data-live-dur]') || []) {
    const base = durations.get(el.getAttribute('data-live-dur')) ?? (Number(el.getAttribute('data-base-dur')) || 0);
    const text = fmtDur(base + (pollFailureCount ? 0 : Math.max(0, now - stateReceivedAt)));
    if (el.textContent !== text) el.textContent = text;
  }
  for (const el of document.querySelectorAll?.('[data-relative-time]') || []) {
    const raw = el.getAttribute('data-relative-time');
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const prefix = el.getAttribute('data-relative-prefix') || '';
    const text = `${prefix}${formatRelativeTime(ms)}`;
    if (el.textContent !== text) el.textContent = text;
  }
}

function getHealthState() {
  const health = state.health && typeof state.health === 'object' ? state.health : {};
  const diag = state.diagnostics || {};
  return {
    ...diag,
    ...health,
    cliFound: health.cliFound ?? diag.cliFound,
    connected: health.connected ?? diag.connected,
    requiresLogin: health.requiresLogin ?? diag.requiresLogin,
  };
}

function currentConversationLabel() {
  const cid = getCurrentConvId();
  if (!cid) return '当前对话';
  const conv = state.conversationState?.conversationId === cid
    ? state.conversationState
    : state.conversationStates?.[cid];
  const group = (state.conversationGroups || []).find((g) => g.conversationId === cid);
  const title = conv?.title || group?.state?.title || group?.history?.find((r) => r.conversationTitle)?.conversationTitle;
  return title ? `${title} (#${cid.slice(0, 8)})` : `对话 #${cid.slice(0, 8)}`;
}

function quotaWarningText(quota) {
  if (!quota) return '';
  if (quota.ordinaryUsageAllowed === false || quota.rateLimitReachedType) return '额度已耗尽';
  const windows = [quota.primary, quota.secondary].filter(Boolean);
  if (windows.some((win) => Number(win.remainingPercent) <= 15)) return '额度偏低';
  return '';
}

function quotaFreshnessText(quota) {
  if (!quota?.fetchedAt) return '尚未更新';
  return `更新于 ${formatRelativeTime(quota.fetchedAt)}`;
}

function fmtReset(epochSec) {
  if (!epochSec) return '';
  const diff = Number(epochSec) * 1000 - Date.now();
  if (diff <= 0) return '即将重置';
  const mins = Math.round(diff / 60000);
  if (mins < 60) return `${mins}m 后重置`;
  const hrs = Math.floor(mins / 60);
  if (hrs < 48) return `${hrs}h ${mins % 60}m 后重置`;
  const d = new Date(Number(epochSec) * 1000);
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')} 重置`;
}

function showToast(msg) {
  if (disposed) return;
  const box = document.getElementById('toast-box');
  if (!box) return;
  box.textContent = msg;
  box.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => {
    box.hidden = true;
  }, 3000);
}

function closeInlineConfirm() {
  const cleanup = inlineConfirmCleanup;
  inlineConfirmCleanup = null;
  if (cleanup) cleanup();
}

function confirmDestructive({ title, message, confirmText = '确认', danger = true }) {
  closeInlineConfirm();
  return new Promise((resolve) => {
    let settled = false;
    let dialog = null;
    let removeKeyListener;
    let focusTimer;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      removeKeyListener?.();
      if (focusTimer != null) clearTimeout(focusTimer);
      if (dialog) {
        try { dialog.close?.(); } catch {}
        dialog.remove?.();
      }
      const slot = document.getElementById('confirm-slot');
      if (slot) slot.innerHTML = '';
      inlineConfirmCleanup = null;
      resolve(Boolean(ok));
    };

    inlineConfirmCleanup = () => finish(false);
    try {
      if (typeof document.createElement === 'function') {
        dialog = document.createElement('dialog');
        dialog.className = 'confirm-dialog';
        dialog.setAttribute?.('aria-label', title);
        dialog.innerHTML = `
          <div class="confirm-card">
            <div class="confirm-title">${esc(title)}</div>
            <div class="confirm-message">${esc(message)}</div>
            <div class="confirm-actions">
              <button type="button" class="btn" data-confirm-cancel>取消</button>
              <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" data-confirm-ok>${esc(confirmText)}</button>
            </div>
          </div>`;
        if (typeof dialog.showModal === 'function' && document.body?.appendChild) {
          document.body.appendChild(dialog);
          dialog.showModal();
          dialog.querySelector?.('[data-confirm-cancel]')?.addEventListener?.('click', () => finish(false));
          dialog.querySelector?.('[data-confirm-ok]')?.addEventListener?.('click', (e) => {
            e.currentTarget.disabled = true;
            finish(true);
          });
          dialog.addEventListener?.('cancel', (e) => {
            e.preventDefault();
            finish(false);
          });
          if (typeof setTimeout === 'function') focusTimer = setTimeout(() => dialog.querySelector?.('[data-confirm-cancel]')?.focus?.(), 0);
          return;
        }
        dialog.remove?.();
        dialog = null;
      }
    } catch {
      dialog?.remove?.();
      dialog = null;
    }

    const slot = document.getElementById('confirm-slot');
    if (slot) {
      slot.innerHTML = `
        <div class="inline-confirm" role="alertdialog" aria-modal="false" aria-label="${esc(title)}">
          <div>
            <div class="confirm-title">${esc(title)}</div>
            <div class="confirm-message">${esc(message)}</div>
          </div>
          <div class="confirm-actions">
            <button type="button" class="btn" id="inline-confirm-cancel">取消</button>
            <button type="button" class="btn ${danger ? 'btn-danger' : 'btn-primary'}" id="inline-confirm-ok">${esc(confirmText)}</button>
          </div>
        </div>`;
      document.getElementById('inline-confirm-cancel')?.addEventListener?.('click', () => finish(false));
      document.getElementById('inline-confirm-ok')?.addEventListener?.('click', (e) => {
        e.currentTarget.disabled = true;
        finish(true);
      });
      removeKeyListener = listen(document, 'keydown', (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      }, true);
      if (typeof setTimeout === 'function') focusTimer = setTimeout(() => document.getElementById('inline-confirm-cancel')?.focus?.(), 0);
      return;
    }

    if (typeof window.confirm === 'function') finish(window.confirm(`${title}\n\n${message}`));
    else finish(false);
  });
}

async function api(path, { method = 'GET', body } = {}) {
  if (disposed) throw new Error('Panel disposed');
  const sidecar = window.sidecar;
  const fetchFn = sidecar?.fetch ? sidecar.fetch.bind(sidecar) : window.fetch.bind(window);
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const mutating = method === 'POST' && path !== '/api/refresh' && path !== '/api/test-connection';
  if (mutating) pendingMutations++;
  // The Sidecar RPC transport cannot serialize an AbortSignal. Release the UI
  // waiter on disposal even if the host never completes its underlying request.
  let cancel;
  const cancelled = new Promise((_, reject) => { cancel = () => reject(new Error('Panel disposed')); });
  cleanups.add(cancel);
  try {
    const request = fetchPanelJson(fetchFn, path, {
      method, headers, body: body !== undefined ? JSON.stringify(body) : undefined,
      ...(!sidecar?.fetch && lifecycle && { signal: lifecycle.signal }),
    });
    const data = await Promise.race([request, cancelled]);
    if (disposed) throw new Error('Panel disposed');
    return data;
  } finally {
    cleanups.delete(cancel);
    if (mutating) pendingMutations--;
  }
}

function isMissingRoute(err) {
  const status = err?.statusCode ?? err?.status;
  return status == null ? /\b404\b/.test(err?.message || '') : status === 404;
}

async function updateAccessApi(accessPayload) {
  try {
    return await api('/api/access', { method: 'POST', body: accessPayload });
  } catch (err) {
    if (!accessPayload.pendingNewConversation && !accessPayload.claimPendingNew && isMissingRoute(err)) {
      return api('/api/settings', { method: 'POST', body: { access: accessPayload } });
    }
    throw err;
  }
}

async function copyText(text, message = '已复制到剪贴板') {
  try {
    await navigator.clipboard.writeText(String(text || ''));
    showToast(message);
  } catch {
    showToast('复制失败，请手动选中复制');
  }
}

function parseColorLum(raw) {
  const s = String(raw || '').trim();
  if (!s) return null;
  if (s.startsWith('#')) {
    let hex = s.slice(1);
    if (hex.length === 3) hex = hex.split('').map((c) => c + c).join('');
    if (hex.length >= 6) {
      const r = parseInt(hex.slice(0, 2), 16);
      const g = parseInt(hex.slice(2, 4), 16);
      const b = parseInt(hex.slice(4, 6), 16);
      if (!Number.isNaN(r + g + b)) return 0.299 * r + 0.587 * g + 0.114 * b;
    }
  }
  const m = s.match(/rgba?\((\d+)[,\s]+(\d+)[,\s]+(\d+)/);
  if (m) return 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
  return null;
}

function hostThemeMode() {
  const root = document.documentElement;
  const bg = root && window.getComputedStyle?.(root).getPropertyValue('--background');
  const lum = parseColorLum(bg);
  if (lum !== null) return lum > 140 ? 'light' : 'dark';
  const scheme = root?.style?.getPropertyValue?.('color-scheme')?.trim();
  if (scheme === 'dark' || scheme === 'light') return scheme;
  return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
}

function applyTheme() {
  if (disposed) return;
  const host = hostThemeMode();
  const preference = pendingTheme ?? state.settings?.uiTheme ?? 'auto';
  const mode = preference === 'auto' ? host : preference;
  const root = document.documentElement;
  root?.setAttribute?.('data-cb-theme', mode);
  root?.setAttribute?.('data-cb-host-palette', String(mode === host));
}

listen(window, 'message', (event) => {
  if (event.data?.type === 'theme-change') {
    if (themeTimer !== null) clearTimeout(themeTimer);
    themeTimer = setTimeout(applyTheme, 0);
  }
});

// Decorative line icons share a 16-unit grid. Labels stay on their controls.
const iconPaths = {
  bolt: 'm9.5 1.5-6.3 7.7h4.1l-.8 5.3 6.3-7.7H8.7z',
  capsule: 'M5 4h6a4 4 0 0 1 0 8H5a4 4 0 0 1 0-8ZM6 4v8',
  refresh: 'M13.4 6A5.5 5.5 0 1 0 13 11M13.4 2.5V6H10',
  up: 'M8 13V3m-5 5 5-5 5 5',
  down: 'M8 3v10m-5-5 5 5 5-5',
  prompt: 'M6 3H3.5v11h9V3H10M6 2h4v3H6zM6 8h4m-4 3h3',
  message: 'M2 3h12v8H7l-4 3v-3H2z',
  reasoning: 'M5.5 11c0-2-2-2.4-2-5a4.5 4.5 0 0 1 9 0c0 2.6-2 3-2 5zM6 14h4',
  file: 'M4 1.5h5l3.5 3.6V14H4zM9 2v4h3',
  folder: 'M1.5 4h5l1.5 2h6.5v7h-13z',
  plan: 'm2 4 1 1 2-2m2 1h7M2 8h2m3 0h7M2 12h2m3 0h7',
  plug: 'M5.5 2v3m5-3v3M4 5h8v2a4 4 0 0 1-8 0zM8 11v3',
  web: 'M14 8A6 6 0 1 1 2 8a6 6 0 0 1 12 0ZM2 8h12M8 2q-5 6 0 12 5-6 0-12Z',
  thread: 'M3 2v8a3 3 0 0 0 3 3h5m-3-3 3 3-3 2M3 6h8',
  turn: 'm5 3 7 5-7 5z',
};

function lineIcon(name) {
  return `<svg class="icon" width="13" height="13" viewBox="0 0 16 16" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="${iconPaths[name]}"/></svg>`;
}

function mountShell() {
  applyTheme();
  rootEl.innerHTML = `
    <header class="topbar">
      <div class="brand">
        <svg class="brand-logo" width="16" height="16" viewBox="0 0 24 24" role="img" aria-label="OpenAI">
          <path fill="currentColor" fill-rule="evenodd" d="M4.3667 4.8666A5.9379 5.9379 0 0 1 14.357 1.8265A5.9379 5.9379 0 0 1 21.985 8.9582A5.9379 5.9379 0 0 1 19.6228 19.1301A5.9379 5.9379 0 0 1 9.6325 22.1703A5.9379 5.9379 0 0 1 2.0045 15.0385A5.9379 5.9379 0 0 1 4.3667 4.8666ZM11.9958 15.1527L14.727 13.5746L14.7259 10.4203L11.9937 8.844L9.2625 10.4221L9.2635 13.5764ZM7.7541 12.672L7.7579 5.975A0.9833 0.9833 0 0 1 8.2512 5.1231L12.7874 2.5161C11.7756 1.7898 10.8131 1.6687 10.1347 1.6687C7.5388 1.6687 5.6987 3.9874 5.699 6.1213L5.6998 11.2316A0.4277 0.4277 0 0 0 5.9125 11.6013ZM9.291 8.6627L15.0927 5.3175A0.9833 0.9833 0 0 1 16.0771 5.3187L20.603 7.9437C20.726 6.7043 20.3496 5.8102 20.0104 5.2227C18.7125 2.9746 15.7844 2.5403 13.9366 3.6076L9.5113 6.1634A0.4277 0.4277 0 0 0 9.2976 6.5325ZM13.5317 7.989L19.3295 11.3408A0.9833 0.9833 0 0 1 19.8207 12.194L19.8103 17.426C20.9452 16.9128 21.5313 16.1399 21.8705 15.5523C23.1684 13.3042 22.0805 10.5513 20.2323 9.4846L15.8062 6.9302A0.4277 0.4277 0 0 0 15.3798 6.9296ZM16.2354 11.3247L16.2316 18.0217A0.9833 0.9833 0 0 1 15.7383 18.8736L11.202 21.4806C12.2139 22.2069 13.1764 22.328 13.8548 22.328C16.4507 22.328 18.2908 20.0093 18.2905 17.8754L18.2896 12.7651A0.4277 0.4277 0 0 0 18.0769 12.3955ZM14.6984 15.3341L8.8968 18.6792A0.9833 0.9833 0 0 1 7.9124 18.678L3.3865 16.053C3.2635 17.2924 3.6398 18.1865 3.9791 18.7741C5.277 21.0221 8.2051 21.4564 10.0529 20.3892L14.4782 17.8333A0.4277 0.4277 0 0 0 14.6919 17.4643ZM10.4578 16.0077L4.66 12.6559A0.9833 0.9833 0 0 1 4.1688 11.8027L4.1792 6.5707C3.0443 7.0839 2.4582 7.8569 2.119 8.4444C0.8211 10.6925 1.909 13.4455 3.7572 14.5121L8.1833 17.0665A0.4277 0.4277 0 0 0 8.6097 17.0672Z"/>
        </svg>
        <h1>Codex</h1>
      </div>
      <div class="top-actions">
        <nav class="tabs" id="tab-nav" role="tablist" aria-label="Codex Bridge 面板">
          <button type="button" class="tab-btn active" id="tab-monitor" data-tab="monitor" role="tab" aria-selected="true" aria-controls="tab-content" tabindex="0">监控</button>
          <button type="button" class="tab-btn" id="tab-history" data-tab="history" role="tab" aria-selected="false" aria-controls="tab-content" tabindex="-1">记录</button>
          <button type="button" class="tab-btn" id="tab-settings" data-tab="settings" role="tab" aria-selected="false" aria-controls="tab-content" tabindex="-1">设置</button>
        </nav>
        <button type="button" class="icon-btn capsule-toggle" id="btn-toggle-capsule" aria-label="隐藏胶囊">${lineIcon('capsule')}<span id="capsule-toggle-label">隐藏胶囊</span></button>
        <button type="button" class="icon-btn" id="btn-refresh-top" aria-label="刷新状态与配额" title="刷新状态与配额" aria-busy="false">${lineIcon('refresh')}</button>
      </div>
    </header>
    <div class="connection-strip">
      <button type="button" class="connection" id="top-sub" aria-expanded="false" aria-controls="connection-diagnostics" aria-live="polite">正在连接</button>
      <div id="connection-diagnostics" hidden>
        <span id="connection-checks"></span>
        <button type="button" class="btn ghost" id="btn-test-conn" aria-label="测试连接" aria-busy="false">测试连接</button>
      </div>
    </div>
    <section class="health-banner" id="health-banner" hidden aria-live="polite"></section>
    <div id="confirm-slot"></div>
    <main id="tab-content" role="tabpanel" aria-labelledby="tab-monitor"></main>
    <div class="scroll-fab-group">
      <button type="button" class="scroll-fab" id="btn-scroll-top" hidden aria-label="一键回到顶部" title="一键回到顶部">${lineIcon('up')}</button>
      <button type="button" class="scroll-fab" id="btn-scroll-bottom" hidden aria-label="一键下滑到底" title="一键下滑到最底部查看最新进度与回复">${lineIcon('down')}</button>
    </div>
    <div class="toast" id="toast-box" hidden role="status" aria-live="polite"></div>
  `;

  updateHealthBanner();
  updateCapsuleToggleButton();
  document.getElementById('btn-scroll-top')?.addEventListener?.('click', scrollToTop);
  document.getElementById('btn-scroll-bottom')?.addEventListener?.('click', scrollToBottom);
  listen(window, 'scroll', handleScroll, { passive: true });
  listen(window, 'resize', updateScrollButtons, { passive: true });
  listen(rootEl, 'scroll', handleScroll, { capture: true, passive: true });
  updateScrollButtons();

  document.getElementById('tab-nav')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-tab]');
    if (btn) switchTab(btn.getAttribute('data-tab'));
  });
  document.getElementById('tab-nav')?.addEventListener('keydown', (e) => {
    const tabs = ['monitor', 'history', 'settings'];
    const current = tabs.indexOf(activeTab);
    let next = current;
    if (e.key === 'ArrowRight') next = (current + 1) % tabs.length;
    else if (e.key === 'ArrowLeft') next = (current - 1 + tabs.length) % tabs.length;
    else if (e.key === 'Home') next = 0;
    else if (e.key === 'End') next = tabs.length - 1;
    else return;
    e.preventDefault();
    switchTab(tabs[next]);
    document.getElementById(`tab-${tabs[next]}`)?.focus?.();
  });

  document.getElementById('top-sub')?.addEventListener('click', () => {
    if (pollFailureCount || !stateReceivedAt) void pollState(true);
    const details = document.getElementById('connection-diagnostics');
    details.hidden = !details.hidden;
    document.getElementById('top-sub').setAttribute('aria-expanded', String(!details.hidden));
  });
  document.getElementById('btn-test-conn')?.addEventListener('click', testPanelConnection);

  document.getElementById('btn-toggle-capsule')?.addEventListener('click', toggleCapsule);
  document.getElementById('btn-refresh-top')?.addEventListener('click', refreshPanelQuota);
}

function isDefaultCapsuleVisible(settings) {
  return settings?.enableWindowOverlay !== false && settings?.capsuleDockMode !== 'sidebar';
}

function isCurrentConvCapsuleVisible(cid) {
  if (!cid && typeof state.windowCapsuleVisible === 'boolean') return state.windowCapsuleVisible;
  if (cid) {
    const override = panelConfig(cid)?.capsuleVisible;
    if (typeof override === 'boolean') return override;
    const effective = state.conversationStates?.[cid]?.effectiveCapsuleVisible;
    if (typeof effective === 'boolean') return effective;
  }
  return isDefaultCapsuleVisible(state.settings);
}

function selectedDefaultCapsuleDockMode(settings) {
  if (!isDefaultCapsuleVisible(settings)) return 'sidebar';
  return settings?.capsuleDockMode === 'composer' ? 'composer' : 'dual';
}

function updateCapsuleToggleButton() {
  if (disposed) return;
  const button = document.getElementById('btn-toggle-capsule');
  if (!button) return;
  const cid = getCurrentConvId();
  const hidden = !isCurrentConvCapsuleVisible(cid);
  const label = hidden ? '显示胶囊' : '隐藏胶囊';
  const caption = document.getElementById('capsule-toggle-label');
  if (caption && caption.textContent !== label) caption.textContent = label;
  button.setAttribute('aria-label', label);
  button.setAttribute('aria-pressed', String(hidden));
  button.setAttribute('title', cid
    ? (hidden ? '当前对话窗口已隐藏悬浮胶囊，点击恢复显示' : '隐藏当前对话窗口的悬浮胶囊（不影响其他对话窗口）')
    : (hidden ? '显示本窗口的欢迎页悬浮胶囊' : '隐藏本窗口的欢迎页悬浮胶囊'));
  toggleClass(button, 'is-capsule-hidden', hidden);
  button.disabled = savingCapsuleSettings;
}

function toggleCapsule() {
  const cid = getCurrentConvId();
  const capsuleVisible = !isCurrentConvCapsuleVisible(cid);
  if (cid) {
    return saveCapsuleSettings({ conversationId: cid, conversationState: { capsuleVisible } }, capsuleVisible
      ? '当前对话窗口已显示悬浮胶囊' : '当前对话窗口已隐藏悬浮胶囊（不影响其他窗口）');
  }
  return saveCapsuleSettings({ windowId, capsuleVisible }, capsuleVisible ? '本窗口的欢迎页胶囊已显示' : '本窗口的欢迎页胶囊已隐藏');
}

async function saveCapsuleSettings(body, message) {
  if (savingCapsuleSettings) return;
  savingCapsuleSettings = true;
  updateCapsuleToggleButton();
  const dock = document.getElementById('set-dock');
  if (dock) dock.disabled = true;
  try {
    const result = await api(body.windowId ? '/api/capsule/visibility' : '/api/settings', { method: 'POST', body });
    if (body.windowId) {
      currentPoll = null;
      if (result.windowVisibilityRevision >= (state.windowVisibilityRevision || 0)) {
        state.windowCapsuleVisible = result.windowCapsuleVisible;
        state.windowVisibilityRevision = result.windowVisibilityRevision;
      }
    } else if (body.conversationId) {
      if (!applyConfigResponse(result, body.conversationId)) return;
    } else {
      currentPoll = null;
      state.settings = result?.settings || { ...state.settings, ...body.settings };
      const effectiveCapsuleVisible = isDefaultCapsuleVisible(state.settings);
      state.conversationStates = Object.fromEntries(Object.entries(state.conversationStates || {}).map(([id, conv]) => [
        id, typeof conv.capsuleVisible === 'boolean' ? conv : { ...conv, effectiveCapsuleVisible },
      ]));
    }
    renderActiveTab();
    const enabling = body.capsuleVisible === true || body.conversationState?.capsuleVisible === true
      || body.settings?.enableWindowOverlay === true;
    const capsule = result?.health?.capsule ?? state.health?.capsule;
    showToast(enabling && capsule?.injectable === false && capsule.reason
      ? `${message}，但暂未注入主窗口（${capsule.reason}）` : message);
  } catch (err) {
    showToast(`保存悬浮胶囊设置失败：${err.message}`);
  } finally {
    savingCapsuleSettings = false;
    updateCapsuleToggleButton();
    const current = currentControl('set-dock');
    if (current) {
      current.value = selectedDefaultCapsuleDockMode(state.settings);
      current.disabled = false;
    }
  }
}

async function testPanelConnection(event) {
  const button = event.currentTarget;
  if (button.disabled) return;
  const cid = getCurrentConvId();
  const request = { method: 'POST', body: { conversationId: cid || undefined, windowId } };
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.remove('is-ok', 'is-err');
  button.classList.add('is-testing');
  try {
    let result;
    try {
      result = await api('/api/test-connection', request);
    } catch (err) {
      if (!isMissingRoute(err)) throw err;
      // A running Sidecar can still have the old route table.
      const startedAt = Date.now();
      const refreshed = await api('/api/refresh', request);
      const apiLatencyMs = Math.max(0, Date.now() - startedAt);
      const { model, reasoningEffort } = refreshed.effectiveDefaults || {};
      result = {
        ...refreshed,
        message: `连接正常 · ${model || 'auto'} / ${reasoningEffort || 'auto'} · ${apiLatencyMs}ms`,
      };
    }
    if (cid === getCurrentConvId() && result.health) {
      state.health = result.health;
      updateTopSub();
    }
    if (result.ok !== true) throw new Error(result.error || '连接测试未返回结果。');
    if (cid === getCurrentConvId()) {
      if (result.quota !== undefined) state.quota = connectionQuotaForPanel(result.quota);
      if (result.health !== undefined) state.health = result.health;
      state.diagnostics = { ...state.diagnostics, connected: result.appServerConnected ?? result.diagnostics?.connected ?? true };
      updateTopSub();
      updateHealthBanner();
      renderActiveTab();
    }
    await pollState(true);
    if (cid === getCurrentConvId()) {
      button.classList.add('is-ok');
      showToast(`${result.message || '连接正常'}`);
    }
  } catch (err) {
    if (cid === getCurrentConvId()) {
      button.classList.add('is-err');
      showToast(`连接失败：${err.message}`);
    }
  } finally {
    button.classList.remove('is-testing');
    button.setAttribute('aria-busy', 'false');
    button.disabled = false;
  }
}

function toggleClass(el, name, enabled) {
  if (!el) return;
  if (typeof el.classList?.toggle === 'function') el.classList.toggle(name, enabled);
  else if (enabled) el.classList?.add?.(name);
  else el.classList?.remove?.(name);
}

function switchTab(tab) {
  const changed = tab !== activeTab;
  const refreshHistory = tab === 'history' || activeTab === 'history';
  if (tab !== activeTab) {
    followBottom = false;
    lastScrollTops.delete(pageScroller());
  }
  if (tab !== activeTab && refreshHistory) resetHistoryPages();
  activeTab = tab;
  if (tab === 'settings') {
    detailRequestKey = '';
    queuedDetail = null;
  }
  closeInlineConfirm();
  updateTabNavigation(tab);
  lastDynamicSig = '';
  renderActiveTab(true);
  updateScrollButtons();
  if (changed || refreshHistory) void pollState(true);
}

function updateTabNavigation(tab) {
  for (const btn of document.querySelectorAll?.('.tab-btn') || []) {
    const selected = btn.getAttribute('data-tab') === tab;
    toggleClass(btn, 'active', selected);
    btn.setAttribute?.('aria-selected', String(selected));
    btn.setAttribute?.('tabindex', selected ? '0' : '-1');
  }
  const panel = document.getElementById('tab-content');
  panel?.setAttribute?.('aria-labelledby', `tab-${tab}`);
}

function currentAccess(cid) {
  if (!cid) return getDraftAccessOverride(windowId) ?? Boolean(state.settings?.defaultCodexEnabled);
  if (newAccessClaim?.cid === cid) return newAccessClaim.enabled;
  if (state.codexAccess?.conversationId === cid) return state.codexAccess.enabled;
  return state.conversationStates?.[cid]?.enabled ?? state.settings?.defaultCodexEnabled;
}

function getDraftAccessOverride(draftKey) {
  const draft = state.pendingNewAccess?.[draftKey];
  return currentProject() && draft?.project && currentProject() !== draft.project ? undefined : draft?.enabled;
}

function applyPendingNewAccess(res) {
  if (!res.pendingNewAccess || res.pendingNewAccessRevision < state.pendingNewAccessRevision) return;
  state.pendingNewAccess = res.pendingNewAccess;
  state.pendingNewAccessRevision = res.pendingNewAccessRevision;
}

function applyConfigResponse(res, cid) {
  applyPendingNewAccess(res);
  if (cid !== getCurrentConvId()) return false;
  if (res.conversationState && state.conversationState?.conversationId === cid &&
      res.conversationState.updatedAt < state.conversationState.updatedAt) return false;
  currentPoll = null; // Discard snapshots started before the write was acknowledged.
  for (const key of ['settings', 'conversationStates', 'conversationState', 'codexAccess', 'effectiveDefaults', 'configDefaults']) {
    if (res[key] !== undefined) state[key] = res[key];
  }
  return true;
}

function updateHealthBanner() {
  const el = document.getElementById('health-banner');
  if (!el) return;
  const health = getHealthState();
  let sig = '';
  let tone = '';
  let html = '';
  if (health.cliFound === false) {
    sig = 'cli-missing';
    tone = 'is-error';
    html = '<strong>未找到 Codex CLI</strong><span>请先安装 OpenAI Codex CLI，并确认 <code>codex --version</code> 可正常运行。</span>';
  } else if (health.requiresLogin === true) {
    sig = 'login-required';
    tone = 'is-warn';
    html = '<strong>Codex CLI 尚未登录</strong><span>请在终端运行 <code>codex login</code> 完成登录，然后点击顶部「刷新」重试。</span>';
  }
  if (sig === lastHealthSig) return;
  lastHealthSig = sig;
  el.hidden = !sig;
  el.className = `health-banner ${tone}`.trim();
  el.innerHTML = html;
}

function updateAccessBanner() {
  if (disposed) return;
  const bar = document.getElementById('access-banner');
  if (!bar) return;
  const cid = getCurrentConvId();
  const enabled = Boolean(currentAccess(cid));
  const button = document.getElementById('btn-toggle-codex');
  button.disabled = pendingAccessWrites.has(cid || PENDING_NEW_KEY) || newAccessClaim?.cid === cid;
  button.setAttribute('aria-checked', String(enabled));
  toggleClass(bar, 'is-on', enabled);
  document.getElementById('access-id').textContent = cid ? `#${cid.slice(0, 8)}` : '新建对话';
  document.getElementById('access-paused').hidden = enabled;
  const inline = document.getElementById('access-quota');
  const quotaHtml = renderQuotaInlineHtml();
  if (inline.innerHTML !== quotaHtml) inline.innerHTML = quotaHtml;
}

async function toggleConversationAccess() {
  const cid = getCurrentConvId();
  const key = cid || PENDING_NEW_KEY;
  if (pendingAccessWrites.has(key) || newAccessClaim?.cid === cid) return;
  const enabled = !currentAccess(cid);
  pendingAccessWrites.add(key);
  updateAccessBanner();
  try {
    const write = updateAccessApi(cid ? { conversationId: cid, enabled } : {
      pendingNewConversation: true, enabled, windowId, project: currentProject(), workspacePath: workspace.path || undefined,
    });
    if (!cid) pendingDraftWrite = { enabled, write };
    const res = await write;
    if (!cid) {
      applyPendingNewAccess(res);
      if (!getCurrentConvId()) currentPoll = null;
      const message = enabled === Boolean(res.settings?.defaultCodexEnabled)
        ? (enabled ? '已取消新建对话的 Codex 预暂停' : '已取消新建对话的 Codex 预开启')
        : (enabled ? '新建对话已预开启 Codex（发送首条消息后自动生效）' : '新建对话已预暂停 Codex（发送首条消息后自动生效）');
      showToast(message);
      return;
    }
    if (!applyConfigResponse(res, cid)) return;
    showToast(enabled ? '当前对话已开启 Codex 调用' : '当前对话已暂停 Codex 调用');
  } catch (err) {
    showToast(`开关切换失败：${err.message}`);
  } finally {
    if (!cid) pendingDraftWrite = null;
    pendingAccessWrites.delete(key);
    updateAccessBanner();
  }
}

function agentAutoModes(conv, effective = conv?.effectiveDefaults) {
  return {
    model: effective?.agentAutoModel ?? conv?.agentAutoModel ?? ((conv?.model || state.settings?.defaultModel) === AGENT_AUTO),
    effort: effective?.agentAutoReasoningEffort ?? conv?.agentAutoReasoningEffort
      ?? ((conv?.reasoningEffort || state.settings?.defaultReasoningEffort) === AGENT_AUTO),
  };
}

function updateTopSub() {
  const el = document.getElementById('top-sub');
  if (!el) return;
  const offline = pollFailureCount > 0;
  const sameConversation = (state.conversationId || '') === getCurrentConvId();
  const clock = stateReceivedAt && sameConversation ? formatClock(stateReceivedAt, true) : '';
  el.textContent = offline
    ? (clock ? `离线旧快照 · 上次更新于 ${clock} · 点击重试` : '连接失败 · 点击重试')
    : (clock ? `上次更新于 ${clock}` : '正在连接');
  el.title = '连接状态与自检';
  toggleClass(el, 'is-disconnected', offline);
  toggleClass(el, 'is-connected', Boolean(clock) && !offline);
  const health = getHealthState();
  const check = document.getElementById('connection-checks');
  const result = (v) => v === true ? '是' : v === false ? '否' : '未验证';
  if (check) check.textContent = [
    `Codex CLI 可执行 · ${result(health.cliFound)}`,
    `Hub 可达 · ${result(offline ? false : stateReceivedAt ? true : null)}`,
    `胶囊可注入（WebSocket/CDP） · ${offline ? '未验证' : result(health.capsule?.injectable)}${health.capsule?.reason && !offline ? ' · ' + health.capsule.reason : ''}`,
  ].join('\n');
}

const sandboxChoices = [
  ['read-only', '只读'],
  ['workspace-write', '工作区'],
  ['danger-full-access', '完全放行'],
];

function modelOptions(selected) {
  const models = (state.models || []).filter((m) => m.id !== AGENT_AUTO);
  if (selected && selected !== AGENT_AUTO && !models.some((m) => m.id === selected)) models.push({ id: selected });
  const auto = `<option value="${AGENT_AUTO}"${selected === AGENT_AUTO ? ' selected' : ''}>${AUTO_MODEL_LABEL}</option>`;
  return auto + models.map((m) => `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.displayName || m.id)}${m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}k)` : ''}</option>`).join('');
}

function effortOptions(model, selected) {
  const meta = model === AGENT_AUTO ? null : state.models?.find((m) => m.id === model);
  const supported = meta?.supportedReasoningEfforts?.filter((effort) => effort !== AGENT_AUTO);
  const efforts = new Set(supported?.length ? supported : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
  if (selected && selected !== AGENT_AUTO && !efforts.has(selected)) {
    if (supported?.length) selected = efforts.has(meta.defaultReasoningEffort) ? meta.defaultReasoningEffort : supported[0];
    else efforts.add(selected);
  }
  const auto = `<option value="${AGENT_AUTO}"${selected === AGENT_AUTO ? ' selected' : ''}>按需分配（最高 max）</option>`;
  return auto + [...efforts].map((ef) => `<option value="${esc(ef)}" ${ef === selected ? 'selected' : ''}>${esc(ef)}${meta?.defaultReasoningEffort === ef ? ' (模型默认)' : ''}</option>`).join('');
}

function welcomeConfigHtml() {
  const draft = state.pendingNewAccess?.[windowId]?.config || {};
  const key = 'welcome-config:' + windowId;
  return `<details class="draft-config" data-detail-key="${esc(key)}" ${isDetailOpen(key) ? 'open' : ''}>
    <summary>本次配置</summary><div class="grid-2">
      <label>模型<select id="draft-model"><option value="">跟随默认</option>${modelOptions(draft.model)}</select></label>
      <label>思考档位<select id="draft-effort"><option value="">跟随默认</option>${effortOptions(draft.model || state.settings?.defaultModel, draft.reasoningEffort)}</select></label>
      <label>沙盒<select id="draft-sandbox"><option value="">跟随默认</option>${sandboxChoices.map(([value, label]) =>
        `<option value="${value}" ${draft.sandbox === value ? 'selected' : ''}>${label}</option>`).join('')}</select></label>
    </div></details>`;
}

function bindWelcomeConfig() {
  for (const [key, id] of [['model', 'draft-model'], ['reasoningEffort', 'draft-effort'], ['sandbox', 'draft-sandbox']]) {
    document.getElementById(id)?.addEventListener('change', (event) => {
      if (getCurrentConvId()) return;
      const body = { windowId, project: currentProject(), workspacePath: workspace.path || undefined,
        draftConfig: { [key]: event.target.value || null } };
      draftConfigWrite = draftConfigWrite.then(async () => {
        const res = await api('/api/settings', { method: 'POST', body });
        applyPendingNewAccess(res);
        if (!getCurrentConvId()) renderActiveTab(true);
      }).catch((err) => { showToast(`保存本次配置失败 · ${err.message}`); void pollState(true); });
    });
  }
}

function panelConfig(cid) {
  return state.conversationState?.conversationId === cid ? state.conversationState : state.conversationStates?.[cid] || {};
}

function renderControlBarHtml(cid) {
  const settings = state.settings || {};
  const conv = panelConfig(cid);
  const eff = conv.effectiveDefaults || (cid === state.conversationId ? state.effectiveDefaults : {}) || {};
  const defaultModel = settings.defaultModel || state.configDefaults?.model || 'auto';
  const defaultEffort = settings.defaultReasoningEffort || state.configDefaults?.model_reasoning_effort || 'auto';
  const sandbox = conv.sandbox || eff.sandbox || settings.defaultSandbox || 'workspace-write';
  const locked = (typeof conv.uiLockOverride === 'boolean' ? conv.uiLockOverride : settings.defaultUiLockOverride) !== false;
  const auto = agentAutoModes(conv, eff);
  const effectiveModel = auto.model ? AUTO_MODEL_LABEL : (eff.model || conv.effectiveModel || conv.model || defaultModel);
  const effectiveEffort = auto.effort ? AUTO_EFFORT_LABEL : (eff.reasoningEffort || conv.effectiveReasoningEffort || conv.reasoningEffort || defaultEffort);
  const modelSource = conv.model ? '当前对话独立配置' : settings.defaultModel ? '继承全局默认' : 'config.toml';
  const effortSource = conv.reasoningEffort ? '当前对话独立配置' : settings.defaultReasoningEffort ? '继承全局默认' : 'config.toml';

  return `
    <section class="card">
      <div class="card-head"><h2 class="card-title">当前对话配置</h2></div>
      <div class="grid-2">
        <label>模型<select id="wb-model-sel">
          <option value="">默认 (${esc(defaultModel === AGENT_AUTO ? AUTO_MODEL_LABEL : defaultModel)})</option>
          ${modelOptions(conv.model)}
        </select></label>
        <label>思考档位<select id="wb-effort-sel">
          <option value="">默认 (${esc(defaultEffort === AGENT_AUTO ? AUTO_EFFORT_LABEL : defaultEffort)})</option>
          ${effortOptions(conv.model || defaultModel, conv.reasoningEffort)}
        </select></label>
      </div>
      <div class="sandbox-row">
        <span class="field-label" id="sandbox-label">沙盒权限</span>
        <div class="segments" id="wb-sandbox-chips" role="group" aria-labelledby="sandbox-label">
          ${sandboxChoices.map(([sb, label]) => `<button type="button" data-sandbox="${sb}" aria-pressed="${sandbox === sb}" title="${sb}">${label}</button>`).join('')}
        </div>
        ${conv.sandbox ? '<button type="button" class="btn ghost" id="wb-inherit-sandbox">跟随默认</button>' : ''}
      </div>
      <div class="control-foot">
        <label class="check-label" title="优先使用界面中选择的模型与档位"><input type="checkbox" id="wb-chk-lock" ${locked ? 'checked' : ''} />UI 优先</label>
        <div class="row">
          <button type="button" class="btn ghost" id="wb-set-default" title="将当前生效配置设为新对话默认">设为默认</button>
          <button type="button" class="btn ghost" id="wb-sync-toml" title="同步到 config.toml">同步 TOML</button>
        </div>
      </div>
      ${eff.effortIncompatibleReason || eff.modelFallbackReason ? `<div class="dirty-hint">${esc(eff.effortIncompatibleReason || eff.modelFallbackReason)}</div>` : ''}
      <div class="config-source">当前生效：<strong>${esc(effectiveModel)} / ${esc(effectiveEffort)}</strong> · ${modelSource === effortSource ? esc(modelSource) : `模型：${esc(modelSource)} · 档位：${esc(effortSource)}`}</div>
    </section>
  `;
}

function quotaWinLabel(win, short = false, fallback = '主窗口') {
  const hrs = Number(win?.windowHours || 0);
  if (hrs >= 160 && hrs <= 176) return short ? '周' : '7 天周额度';
  if (hrs >= 24 && hrs % 24 === 0) {
    const days = Math.round(hrs / 24);
    return short ? `${days}天` : `${days} 天窗口`;
  }
  if (hrs > 0) return short ? `${hrs}h` : `${hrs} 小时窗口`;
  return fallback;
}

function connectionQuotaForPanel(quota) {
  const limits = quota?.rateLimits || quota?.rateLimitsByLimitId?.codex;
  if (!limits) return quota;
  const formatWindow = (win) => {
    if (!win) return null;
    const mins = Number(win.windowDurationMins ?? 0);
    return {
      remainingPercent: Math.max(0, 100 - Number(win.usedPercent ?? 0)),
      windowHours: mins > 0 ? Math.round((mins / 60) * 10) / 10 : null,
      resetsAt: win.resetsAt || null,
    };
  };
  return {
    planType: limits.planType || null,
    ordinaryUsageAllowed: quota.ordinaryUsageAllowed,
    rateLimitReachedType: limits.rateLimitReachedType || quota.rateLimitReachedType || null,
    fetchedAt: quota.fetchedAt || null,
    primary: formatWindow(limits.primary),
    secondary: formatWindow(limits.secondary),
    resetCreditsAvailable: Number(quota.rateLimitResetCredits?.availableCount ?? 0),
  };
}

function renderQuotaInlineHtml() {
  const q = state.quota;
  if (!q) return '额度待更新';
  const windows = [q.primary, q.secondary].filter((win) => win?.remainingPercent != null);
  const win = windows.sort((a, b) => a.remainingPercent - b.remainingPercent)[0];
  const warning = quotaWarningText(q);
  if (!win) return esc(warning || q.planType || '额度待更新');
  const label = quotaWinLabel(win, true, win === q.secondary ? '周' : '主');
  const rem = Math.min(100, Math.max(0, Number(win.remainingPercent) || 0));
  const title = [warning, `${label}额度剩余 ${rem}%`, fmtReset(win.resetsAt), quotaFreshnessText(q)].filter(Boolean).join(' · ');
  return `<span class="quota-mini${warning ? ' is-low' : ''}" title="${esc(title)}">${esc(label)} ${rem}%<span class="q-bar" aria-hidden="true"><span class="q-fill" style="width:${rem}%"></span></span></span>`;
}

function updateQuotaRefreshButton() {
  const button = document.getElementById('btn-refresh-top');
  button.disabled = refreshingQuota;
  button.setAttribute('aria-busy', String(refreshingQuota));
}

async function refreshPanelQuota() {
  if (refreshingQuota) return;
  if (needsPanelUpdate(state.panelAssetsVersion) && state.panelAssetsVersion !== hotReloadAttemptedVersion) void applyPanelUpdate(state.panelAssetsVersion);
  else if (PANEL_ASSET_VERSION || window.__AGY_BRIDGE_BOOT__?.mode === 'sidecar') void pollState(true);
  const cid = getCurrentConvId();
  refreshingQuota = true;
  updateQuotaRefreshButton();
  try {
    const res = await api('/api/refresh', { method: 'POST', body: { conversationId: cid || undefined, windowId } });
    if (res.quota !== undefined) state.quota = res.quota;
    if (getCurrentConvId() === cid) {
      for (const key of ['models', 'configDefaults', 'effectiveDefaults', 'health', 'diagnostics']) {
        if (res[key] !== undefined) state[key] = res[key];
      }
      updateTopSub();
      updateHealthBanner();
    }
    renderActiveTab();
    await pollState(true);
    showToast('已刷新模型、配额与连接状态');
  } catch (err) {
    showToast(`刷新失败: ${err.message}`);
  } finally {
    refreshingQuota = false;
    if (!disposed) updateQuotaRefreshButton();
  }
}

function renderQuotaCardHtml() {
  const q = state.quota || {};
  const warning = quotaWarningText(q);
  const row = (label, win) => {
    if (!win) return '';
    const rem = Math.max(0, Math.min(100, Number(win.remainingPercent) || 0));
    const cls = rem <= 15 ? 'q-fill err' : rem <= 35 ? 'q-fill warn' : 'q-fill';
    return `
      <div class="quota-row">
        <span class="muted">${esc(label)}</span>
        <div class="q-bar"><div class="${cls}" style="width:${rem}%"></div></div>
        <span>剩 ${rem}%</span>
        <span class="muted">${esc(fmtReset(win.resetsAt))}</span>
      </div>
    `;
  };
  return `
    <section class="card">
      <div class="card-head">
        <div class="row">
          <span class="card-title">Codex 官方配额 (${esc(q.planType || 'ChatGPT')})</span>
          ${warning ? `<span class="badge ${warning === '额度已耗尽' ? 'fail' : 'warn'}">${esc(warning)}</span>` : ''}
          ${q.resetCreditsAvailable > 0 ? `<span class="badge ok">含 ${esc(q.resetCreditsAvailable)} 次重置券</span>` : ''}
          <span class="quota-freshness" ${q.fetchedAt ? `data-relative-time="${esc(q.fetchedAt)}" data-relative-prefix="更新于 "` : ''}>${esc(quotaFreshnessText(q))}</span>
        </div>
      </div>
      ${q.primary || q.secondary ? `
        ${row(quotaWinLabel(q.primary, false, '主窗口'), q.primary)}
        ${row(quotaWinLabel(q.secondary, false, '7 天周额度'), q.secondary)}
      ` : '<div class="muted">暂无配额数据，可从顶栏刷新。</div>'}
    </section>
  `;
}

function renderReplyViewHtml(job, replyText) {
  const mode = replyViewPrefs.get(job.jobId) || 'rendered';
  const rendered = mode !== 'raw' && looksLikeMarkdown(replyText);
  const content = rendered ? renderMarkdown(replyText) : esc(replyText);
  return `<div class="pre-box ${rendered ? 'reply-markdown' : ''}" data-scroll-key="reply-pre:${esc(job.jobId)}">${content}</div>`;
}

function diffCut(job) {
  return job.diffTruncated ?? (job.diffText?.length === 64000 ? 'unknown' : false);
}

function changeList(files) {
  return `<ul class="change-list">${files.map((f) =>
    `<li><code>${esc(f.status || 'M')}</code> ${f.from ? esc(f.from) + ' → ' : ''}${esc(f.path)}${Number.isFinite(f.added) ? ` · +${f.added} / −${f.removed}` : ''}</li>`).join('')}</ul>`;
}

function renderDiffHtml(job, files) {
  if (!files.length) return '';
  const cut = diffCut(job);
  const wrapped = !unwrappedDiffJobs.has(job.jobId);
  const selected = selectedDiffFiles.get(job.jobId);
  return `
    <div class="diff-toolbar">
      <span class="diff-source">Diff · ${files.length} 个文件</span>
      <button type="button" class="btn" id="diff-wrap" aria-pressed="${wrapped}">自动换行</button>
      <button type="button" class="btn" data-copy-diff-all="1">复制 Diff 预览</button>
    </div>
    ${cut ? `<div class="diff-truncated">${cut === true ? 'Diff 预览已截断' : '旧记录可能已截断'} · 仅显示已保存的内容</div>` : ''}
    <div class="diff-files" style="--file-count:${files.length}">
      ${files.map((file, i) => {
        const { added, removed, status, from } = file;
        const previewOnly = cut && i === files.length - 1 && !file.fullCounts;
        const open = selected === file.name;
        return `<button type="button" class="diff-file" data-diff-file="${i}" aria-expanded="${open}" style="--file-row:${i + 1}">
          <code>${esc(status)}</code><strong title="${esc(file.name)}">${status === 'R' && from ? esc(from) + ' → ' : ''}${esc(file.name)}</strong>
          <span>+${added} / −${removed}${previewOnly ? ' · 预览' : ''}</span></button>
          ${open ? `<div class="diff-reading">
            <button type="button" class="btn" data-copy-diff-index="${i}">复制文件 Diff</button>
            <div class="diff-body${wrapped ? '' : ' no-wrap'}">${file.lines.map((line, index) => {
              const inHunk = file.firstHunk >= 0 && index > file.firstHunk;
              const cls = line.startsWith('@@') ? 'diff-hunk' : inHunk && line.startsWith('+') ? 'diff-add' : inHunk && line.startsWith('-') ? 'diff-del' : '';
              return `<div class="diff-line ${cls}">${esc(line || ' ')}</div>`;
            }).join('')}</div></div>` : ''}`;
      }).join('')}
    </div>`;
}

function parsedDiff(job) {
  if (diffCache?.jobId !== job.jobId || diffCache.text !== job.diffText) {
    diffCache = { jobId: job.jobId, text: job.diffText, files: splitUnifiedDiff(job.diffText) };
  }
  return diffCache.files;
}

function renderChanges(job) {
  const legacy = (!Array.isArray(job.turnChanges) && !Array.isArray(job.workspaceChanges))
    || (!job.turnChanges?.length && !job.workspaceChanges?.length && job.changedFiles?.length > 0);
  const legacyFiles = legacy ? job.changedFiles || [] : [];
  const turn = job.turnChanges || [];
  const workspace = job.workspaceChanges || [];
  const open = job.diffText && expandedDiffJobs.has(job.jobId);
  const files = open ? parsedDiff(job).map((file) => ({ ...file })) : [];
  const reported = new Map(turn.map((f) => [f.path.replaceAll('\\', '/'), f]));
  for (const file of files) {
    const path = file.name.replaceAll('\\', '/');
    const absolute = String(job.cwd || '').replaceAll('\\', '/').replace(/\/$/, '') + '/' + path;
    const key = reported.has(path) ? path : absolute;
    const metadata = reported.get(key);
    if (!metadata) continue;
    reported.delete(key);
    file.status = metadata.status || file.status;
    file.from = metadata.from || file.from;
    if (Number.isFinite(metadata.added) && Number.isFinite(metadata.removed)) {
      Object.assign(file, { added: metadata.added, removed: metadata.removed, fullCounts: true });
    }
  }
  const diff = job.diffText ? `<button type="button" class="btn" id="diff-preview-toggle" aria-expanded="${Boolean(open)}">${open ? '收起 Diff' : '查看 Diff'}</button>${renderDiffHtml(job, files)}` : '';
  if (!turn.length && !workspace.length && !legacyFiles.length && !job.diffStat && !diff) return '';
  return `<div class="change-summary">
    ${turn.length || diff ? `<h3>本轮报告的改动</h3>${diff}${reported.size ? changeList([...reported.values()]) : ''}` : ''}
    ${workspace.length ? `<h3>运行期间工作区变化</h3>${changeList(workspace)}` : ''}
    ${legacyFiles.length || (legacy && job.diffStat) ? `<h3>历史变更摘要</h3>${changeList(legacyFiles)}${job.diffStat ? `<pre>${esc(job.diffStat)}</pre>` : ''}` : ''}
  </div>`;
}

function renderJobInspectorHtml(job, emptyMessage) {
  if (!job) {
    return emptyMessage ? `<section class="empty-state">${lineIcon('message')}<span>${esc(emptyMessage)}</span></section>` : '';
  }

  const running = job.status === 'running';
  const badgeCls = statusClass(job.status);
  const statusZh = phaseZh(job.status);
  const phase = job.phase ? phaseZh(job.phase) : statusZh;
  const replyText = job.responseText || job.liveText || job.responsePreview || '';
  const promptText = job.prompt || job.promptPreview || '';
  const promptOneLine = promptText.replace(/\s+/g, ' ').trim();
  const promptPreview = promptOneLine.length > 72 ? `${promptOneLine.slice(0, 69)}...` : promptOneLine;

  // Deduplicate legacy Run/Done and Editing/Edited pairs while keeping order intact
  const rawInputSteps = Array.isArray(job.steps) ? job.steps : [];
  const rawSteps = [];
  for (let i = 0; i < rawInputSteps.length; i++) {
    const cur = rawInputSteps[i];
    const lbl = String(cur.label || '');
    if (cur.kind === 'command' && /^Run cmd:/i.test(lbl) && !cur.detail) {
      const cmdSig = lbl.replace(/^Run cmd:\s*/i, '').slice(0, 48);
      const hasDoneAhead = rawInputSteps.slice(i + 1, i + 8).some(
        (nx) => nx.kind === 'command' && /^Done cmd:/i.test(String(nx.label || '')) && String(nx.label || '').replace(/^Done cmd:\s*/i, '').slice(0, 48) === cmdSig
      );
      if (hasDoneAhead) continue;
    }
    if (cur.kind === 'file' && /^Editing:/i.test(lbl) && !cur.detail) {
      const fileSig = lbl.replace(/^Editing:\s*/i, '');
      const hasEditedAhead = rawInputSteps.slice(i + 1, i + 4).some(
        (nx) => nx.kind === 'file' && /^Edited:/i.test(String(nx.label || '')) && String(nx.label || '').replace(/^Edited:\s*/i, '') === fileSig
      );
      if (hasEditedAhead) continue;
    }
    rawSteps.push(cur);
  }
  let cmdCount = 0;
  let fileCount = 0;
  let msgCount = 0;

  // Compact consecutive empty legacy reasoning pings while keeping meaningful steps expandable
  const timelineBlocks = [];
  let emptyReasonBatch = 0;
  const flushEmptyReason = () => {
    if (emptyReasonBatch > 0) {
      timelineBlocks.push(`
        <div class="tl-note">
          <span>${lineIcon('reasoning')} 深度思考中（完成 ${emptyReasonBatch} 轮内部推理）</span>
        </div>
      `);
      emptyReasonBatch = 0;
    }
  };

  rawSteps.forEach((s, idx) => {
    const kind = s.kind || 'info';
    const stepKey = s.key || `${idx}_${s.ts || ''}`;
    const timeStr = esc(formatClock(s.ts));
    let label = formatStepLabel(s);
    let cmd = String(s.command || '');
    const detail = String(s.detail || '');

    if (kind === 'command') {
      if (!cmd && /^(Run cmd|Done cmd):\s*/i.test(label)) {
        cmd = label.replace(/^(Run cmd|Done cmd):\s*/i, '');
      }
      if (!s.action && (!label || /^(Run cmd|Done cmd):/i.test(label))) {
        label = formatStepLabel({ action: 'execute', target: cmd.slice(0, 180) });
      }
      cmdCount++;
      flushEmptyReason();
      const detKey = `step:${job.jobId}:${stepKey}`;
      const statusBadge = s.status === 'failed'
        ? `<span class="badge fail">${s.exitCode !== null && s.exitCode !== undefined ? `失败 · 退出码 ${esc(s.exitCode)}` : '失败'}</span>`
        : s.status === 'running'
          ? '<span class="badge run">进行中</span>'
          : '<span class="badge ok">已完成</span>';
      const hasBody = Boolean(cmd || detail);
      if (hasBody) {
        timelineBlocks.push(`
          <details class="tl-card tl-cmd" data-detail-key="${esc(detKey)}" ${isDetailOpen(detKey, false) ? 'open' : ''}>
            <summary>
              ${statusBadge}
              <span class="tl-title-prose" title="${esc(label)}">${esc(label)}</span>
              <span class="muted">${timeStr}</span>
              <span class="tl-chevron">›</span>
            </summary>
            <div class="tl-card-body">
              ${cmd ? `
                <div>
                  <div class="tl-sec-lbl">完整执行命令 / 代码</div>
                  <pre class="tl-code" data-scroll-key="step-cmd:${esc(job.jobId)}:${esc(stepKey)}">${esc(cmd)}</pre>
                </div>
              ` : ''}
              <div>
                <div class="tl-sec-lbl">运行输出结果${detail ? '' : '（无标准输出）'}</div>
                <pre class="tl-code" data-scroll-key="step-out:${esc(job.jobId)}:${esc(stepKey)}">${esc(detail || '(空)')}</pre>
              </div>
            </div>
          </details>
        `);
      } else {
        timelineBlocks.push(`
          <div class="tl-note">
            <span>${statusBadge} ${esc(label)}</span>
            <span>${timeStr}</span>
          </div>
        `);
      }
      return;
    }

    if (kind === 'file') {
      fileCount++;
      flushEmptyReason();
      if (/^(Editing|Edited):\s*/i.test(label)) {
        const prefix = /^Editing:/i.test(label) ? '正在修改文件' : '修改文件';
        const shortFile = label.replace(/^(Editing|Edited):\s*/i, '').split(/[\\/]/).pop();
        label = `${prefix} · ${shortFile}`;
      }
      const detKey = `step:${job.jobId}:${stepKey}`;
      if (detail) {
        timelineBlocks.push(`
          <details class="tl-card tl-file" data-detail-key="${esc(detKey)}" ${isDetailOpen(detKey, false) ? 'open' : ''}>
            <summary>
              <span class="badge ok">改动</span>
              <span class="tl-title-prose">${esc(label)}</span>
              <span class="muted">${timeStr}</span>
              <span class="tl-chevron">›</span>
            </summary>
            <div class="tl-card-body">
              <pre class="tl-code" data-scroll-key="step-file:${esc(job.jobId)}:${esc(stepKey)}">${esc(detail)}</pre>
            </div>
          </details>
        `);
      } else {
        timelineBlocks.push(`<div class="tl-note"><span>${lineIcon('file')} ${esc(label)}</span><span>${timeStr}</span></div>`);
      }
      return;
    }

    if (kind === 'message') {
      msgCount++;
      flushEmptyReason();
      let textBody = detail || label;
      const legacyDraftM = !detail && label.match(/^Drafted message\s*\((\d+)\s*chars\)$/i);
      if (legacyDraftM) {
        textBody = `Codex 输出了一段阶段性进展汇报（共 ${legacyDraftM[1]} 字符；旧版任务仅记录了这段说明的字数）`;
      }
      const isLong = textBody.length > 260;
      const detKey = `step:${job.jobId}:${stepKey}`;
      if (isLong) {
        timelineBlocks.push(`
          <div class="tl-msg">
            <div class="tl-msg-head">
              <span>${lineIcon('message')} Codex 阶段说明 (${textBody.length} 字)</span>
              <span class="muted">${timeStr}</span>
            </div>
            <div class="tl-msg-body">${esc(textBody.slice(0, 220))}...</div>
            <details class="tl-card" data-detail-key="${esc(detKey)}" ${isDetailOpen(detKey, false) ? 'open' : ''}>
              <summary>
                <span class="tl-title-prose">展开全部说明原文</span>
                <span class="tl-chevron">›</span>
              </summary>
              <div class="tl-card-body">
                <div class="tl-msg-body">${esc(textBody)}</div>
              </div>
            </details>
          </div>
        `);
      } else {
        timelineBlocks.push(`
          <div class="tl-msg">
            <div class="tl-msg-head">
              <span>${lineIcon('message')} Codex 说明</span>
              <span class="muted">${timeStr}</span>
            </div>
            <div class="tl-msg-body">${esc(textBody)}</div>
          </div>
        `);
      }
      return;
    }

    if (kind === 'reasoning') {
      if (!detail.trim() && (s.action === 'reason' || /Completed reasoning step|完成一轮推理思考/.test(label))) {
        emptyReasonBatch++;
        return;
      }
      flushEmptyReason();
      const detKey = `step:${job.jobId}:${stepKey}`;
      timelineBlocks.push(`
        <details class="tl-card tl-reason" data-detail-key="${esc(detKey)}" ${isDetailOpen(detKey, false) ? 'open' : ''}>
          <summary>
            <span>${lineIcon('reasoning')}</span>
            <span class="tl-title-prose">${esc(label)}</span>
            <span class="muted">${timeStr}</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-card-body">
            <pre class="tl-code" data-scroll-key="step-rsn:${esc(job.jobId)}:${esc(stepKey)}">${esc(detail)}</pre>
          </div>
        </details>
      `);
      return;
    }

    flushEmptyReason();
    const stepIcon = { plan: 'plan', steer: 'bolt', mcpToolCall: 'plug', webSearch: 'web', system: 'plug', thread: 'thread', turn: 'turn' }[kind];
    const icon = Object.hasOwn(iconPaths, stepIcon) ? lineIcon(stepIcon) : '';
    if (kind === 'system' && /Connecting to local codex/i.test(label)) label = '连接本机 Codex 服务 (codex app-server)';
    else if (kind === 'thread' && /^Starting thread/i.test(label)) label = label.replace(/^Starting thread/i, '新建 Codex 会话');
    else if (kind === 'thread' && /^Resuming thread/i.test(label)) label = label.replace(/^Resuming thread/i, '继续原有 Codex 会话');
    else if (kind === 'turn' && /^Turn started/i.test(label)) label = label.replace(/^Turn started/i, '开始本轮思考与执行');
    else if (kind === 'plan' && /Updated execution plan/i.test(label)) label = '更新任务执行计划';
    if (detail) {
      const detKey = `step:${job.jobId}:${stepKey}`;
      timelineBlocks.push(`
        <details class="tl-card" data-detail-key="${esc(detKey)}" ${isDetailOpen(detKey, false) ? 'open' : ''}>
          <summary>
            <span>${icon}</span>
            <span class="tl-title-prose">${esc(label)}</span>
            <span class="muted">${timeStr}</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-card-body">
            <pre class="tl-code">${esc(detail)}</pre>
          </div>
        </details>
      `);
    } else {
      timelineBlocks.push(`
        <div class="tl-note">
          <span>${icon} ${esc(label)}</span>
          <span>${timeStr}</span>
        </div>
      `);
    }
  });
  flushEmptyReason();

  const promptKey = `prompt:${job.jobId}`;
  const timelineKey = `timeline:${job.jobId}`;
  const reasoningKey = `reasoning:${job.jobId}`;
  const summaryStats = [
    cmdCount > 0 ? `命令 ${cmdCount} 次` : '',
    fileCount > 0 ? `改文件 ${fileCount} 次` : '',
    msgCount > 0 ? `过程说明 ${msgCount} 条` : '',
  ].filter(Boolean).join(' · ') || `${rawSteps.length} 条记录`;

  const badgeText = statusZh === phase ? statusZh : `${statusZh} · ${phase}`;
  const speed = deriveJobSpeed(job);
  const elapsed = fmtDur(job.durationMs);
  const elapsedHtml = job.status === 'running'
    ? `<span data-live-dur="${esc(job.jobId)}" data-base-dur="${Number(job.durationMs) || 0}">${elapsed}</span>`
    : elapsed;
  const timelineOpen = isDetailOpen(timelineKey, running);
  const timelineHtml = timelineBlocks.length > 0 || (Array.isArray(job.plan) && job.plan.length > 0) ? `
    <details class="tl-acc" data-detail-key="${esc(timelineKey)}" data-rendered-open="${timelineOpen}" ${timelineOpen ? 'open' : ''}>
      <summary>
        <div class="row">
          <span class="tl-dot ${running ? 'running' : job.status === 'failed' ? 'failed' : ''}"></span>
          <span>执行时间线 · ${elapsedHtml}</span>
          <span class="muted">${esc(summaryStats)}</span>
        </div>
        <span class="tl-chevron">›</span>
      </summary>
      <div class="tl-acc-body">
        <div class="tl-list">
          ${renderJobPlanHtml(job)}
          ${timelineBlocks.join('')}
        </div>
      </div>
    </details>
  ` : '';
  return `
    <section class="card inspector">
      <div>
        <div class="row reply-head">
          <div class="card-title">${running ? '实时回复' : 'Codex 最终回复'} (${replyText.length} 字)</div>
          <div class="row">
            <button type="button" class="btn reply-view-toggle" id="btn-reply-view" aria-pressed="${(replyViewPrefs.get(job.jobId) || 'rendered') === 'raw'}">${(replyViewPrefs.get(job.jobId) || 'rendered') === 'raw' ? '渲染视图' : '原始文本'}</button>
            ${activeTab === 'history' ? '<button type="button" class="btn" id="hist-collapse-detail">收起详情</button>' : ''}
          </div>
        </div>
        ${replyText ? renderReplyViewHtml(job, replyText) : `<span class="muted">${running ? '等待 Codex 响应…' : '本次任务没有回复正文'}</span>`}
      </div>
      ${renderChanges(job)}
      ${running ? timelineHtml : ''}
      ${running ? `<details class="tl-acc" data-detail-key="metrics:${esc(job.jobId)}" ${isDetailOpen('metrics:' + job.jobId) ? 'open' : ''}><summary>运行信息</summary>` : ''}
      <div class="card-head inspector-head">
        <div class="inspector-head-main">
          <div class="row">
            <span class="badge ${badgeCls}">${esc(badgeText)}</span>
            <strong>${esc(job.model || 'default')} · ${esc(job.reasoningEffort || 'default')}</strong>
            <span class="muted">${esc(job.sandbox || '')} · ${elapsedHtml}</span>
          </div>
          <div class="row">
            <button type="button" class="btn" id="btn-copy-prompt">复制 Prompt</button>
            <button type="button" class="btn" id="btn-copy-reply">复制回复</button>
          </div>
        </div>
        ${speed ? `
          <div class="inspector-speed${job.status === 'running' ? ' is-live' : ''}"${speed.title ? ` title="${esc(speed.title)}"` : ''}>
            <div class="speed-main">${speed.tps != null ? `${speed.tps.toFixed(1)} <span class="speed-unit">tok/s</span>` : esc(speed.text)}</div>
            ${speed.sub ? `<div class="speed-sub">${esc(speed.sub)}</div>` : ''}
          </div>` : ''}
      </div>

      ${job.error && job.status === 'failed' ? `
        <div class="job-error-banner" role="alert">
          <div>
            <strong>任务异常中断</strong>
            <pre>${esc(job.error)}</pre>
          </div>
          <button type="button" class="btn" id="btn-copy-error">复制报错</button>
        </div>
      ` : ''}

      <div class="muted">
        工作目录：<code>${esc(job.cwd || '-')}</code> · 会话线程：<code>${esc(job.threadId || '生成中')}</code>
        ${renderUsage(job)}
        ${job.modelFallbackReason ? `<div>${esc(job.modelFallbackReason)}</div>` : ''}
      </div>

      <details class="tl-acc" data-detail-key="${esc(promptKey)}" ${isDetailOpen(promptKey, false) ? 'open' : ''}>
        <summary>
          <span class="truncate">
            ${lineIcon('prompt')} 提示词原文 (${promptText.length} 字) · <span class="muted">${esc(promptPreview)}</span>
          </span>
          <span class="tl-chevron">›</span>
        </summary>
        <div class="tl-acc-body">
          <pre class="pre-box" style="max-height:240px;margin:0;" data-scroll-key="prompt-pre:${esc(job.jobId)}">${esc(promptText)}</pre>
        </div>
      </details>
      ${running ? '</details>' : ''}

      ${running ? '' : timelineHtml}

      ${job.reasoningBuffer ? `
        <details class="tl-acc" data-detail-key="${esc(reasoningKey)}" ${isDetailOpen(reasoningKey, false) ? 'open' : ''}>
          <summary>
            <span>${lineIcon('reasoning')} 完整推理思考原文 (${job.reasoningBuffer.length} 字)</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            <pre class="pre-box" style="max-height:260px;margin:0;" data-scroll-key="reasoning-pre:${esc(job.jobId)}">${esc(job.reasoningBuffer)}</pre>
          </div>
        </details>
      ` : ''}

    </section>
  `;
}

async function syncToml(cid) {
  try {
    const res = await api('/api/sync-config', { method: 'POST', body: { conversationId: cid || undefined } });
    if (res.configDefaults) state.configDefaults = res.configDefaults;
    if (res.synced) showToast('已将具体配置同步到 ~/.codex/config.toml');
    else if (res.reason === 'no_concrete_model_or_effort') showToast('按需分配模式仅保存在插件内，无需写入 config.toml');
    else showToast('没有可写入的模型或档位');
    await pollState(true);
  } catch (err) {
    showToast(`同步失败: ${err.message}`);
  }
}

function bindControlBarEvents(cid) {
  const savePatch = async (patch, setAsDefault = false) => {
    if (cid !== getCurrentConvId()) return;
    try {
      const body = { conversationId: cid, conversationState: patch };
      if (setAsDefault) body.setAsDefault = true;
      const res = await api('/api/settings', { method: 'POST', body });
      if (!applyConfigResponse(res, cid)) return;
      updateTopSub();
      showToast(setAsDefault ? '已设为新对话默认配置' : '当前对话配置已更新');
      lastDynamicSig = '';
      lastControlSig = '';
      renderActiveTab(true);
    } catch (err) {
      showToast(`保存失败: ${err.message}`);
    }
  };

  document.getElementById('wb-model-sel')?.addEventListener('change', (e) => {
    void savePatch({ model: e.target.value || null });
  });
  document.getElementById('wb-chk-lock')?.addEventListener('change', (e) => {
    void savePatch({ uiLockOverride: Boolean(e.target.checked) });
  });
  document.getElementById('wb-set-default')?.addEventListener('click', () => savePatch({}, true));
  document.getElementById('wb-sync-toml')?.addEventListener('click', () => {
    if (cid === getCurrentConvId()) void syncToml(cid);
  });
  document.getElementById('wb-effort-sel')?.addEventListener('change', (e) => {
    void savePatch({ reasoningEffort: e.target.value || null });
  });
  document.getElementById('wb-inherit-sandbox')?.addEventListener('click', () => savePatch({ sandbox: null }));
  document.getElementById('wb-sandbox-chips')?.addEventListener('click', (e) => {
    const btn = e.target.closest?.('[data-sandbox]');
    if (!btn) return;
    void savePatch({ sandbox: btn.getAttribute('data-sandbox') || null });
  });
}

function bindInspectorEvents(job) {
  document.getElementById('hist-collapse-detail')?.addEventListener('click', () => {
    manualSelectedJobId = null;
    renderActiveTab(true);
    const list = document.getElementById('hist-list-slot');
    list.querySelector(`[data-hist-id="${CSS.escape(job.jobId)}"]`)?.focus();
  });
  document.getElementById('btn-copy-prompt')?.addEventListener('click', () => {
    void copyText(job?.prompt || job?.promptPreview || '');
  });
  document.getElementById('btn-copy-reply')?.addEventListener('click', () => {
    void copyText(job?.responseText || job?.liveText || '');
  });
  document.getElementById('btn-copy-error')?.addEventListener('click', () => {
    void copyText(job?.error || '');
  });
  document.getElementById('btn-reply-view')?.addEventListener('click', () => {
    if (!job?.jobId) return;
    const current = replyViewPrefs.get(job.jobId) || 'rendered';
    replyViewPrefs.set(job.jobId, current === 'raw' ? 'rendered' : 'raw');
    lastInspectorSig = '';
    renderActiveTab(true);
  });
  for (const button of document.querySelectorAll?.('.md-copy-code') || []) {
    button.addEventListener?.('click', () => {
      try {
        void copyText(JSON.parse(button.getAttribute('data-copy-code') || '""'));
      } catch {
        showToast('复制失败，请手动选中复制');
      }
    });
  }
  document.getElementById('diff-preview-toggle')?.addEventListener('click', () => {
    if (expandedDiffJobs.has(job.jobId)) expandedDiffJobs.delete(job.jobId);
    else expandedDiffJobs.add(job.jobId);
    renderActiveTab(true);
  });
  for (const button of document.querySelectorAll?.('[data-diff-file]') || []) {
    button.addEventListener('click', () => {
      const file = parsedDiff(job)[Number(button.getAttribute('data-diff-file'))];
      if (selectedDiffFiles.get(job.jobId) === file.name) selectedDiffFiles.delete(job.jobId);
      else selectedDiffFiles.set(job.jobId, file.name);
      renderActiveTab(true);
    });
  }
  document.getElementById('diff-wrap')?.addEventListener('click', () => {
    if (unwrappedDiffJobs.has(job.jobId)) unwrappedDiffJobs.delete(job.jobId);
    else unwrappedDiffJobs.add(job.jobId);
    renderActiveTab(true);
  });
  const copyDiff = (text, cut) => copyText(text, cut === 'unknown' ? '已复制 Diff 预览 · 完整性未知'
    : cut ? '已复制 Diff 预览 · 已截断' : '已复制完整 Diff');
  for (const button of document.querySelectorAll?.('[data-copy-diff-all]') || []) {
    button.addEventListener?.('click', () => void copyDiff(job.diffText || '', diffCut(job)));
  }
  for (const button of document.querySelectorAll?.('[data-copy-diff-index]') || []) {
    button.addEventListener?.('click', () => {
      const diffFiles = parsedDiff(job);
      const file = diffFiles[Number(button.getAttribute('data-copy-diff-index'))];
      if (!file) return;
      const diff = (file.header ? [file.header, ...file.lines] : file.lines).join('\n');
      const lastFile = file === diffFiles.at(-1);
      void copyDiff(lastFile || diff.endsWith('\n') ? diff : `${diff}\n`, lastFile && diffCut(job));
    });
  }
}

function bindLiveControls(job) {
  document.getElementById('btn-job-cancel')?.addEventListener('click', async (e) => {
    const id = e.currentTarget?.getAttribute('data-id') || e.target?.getAttribute('data-id');
    if (!id || cancelPending.has(id)) return;
    cancelPending.add(id);
    e.currentTarget?.setAttribute?.('disabled', '');
    if (e.currentTarget) e.currentTarget.textContent = '中止中…';
    try {
      const res = await api('/api/cancel', { method: 'POST', body: { jobId: id } });
      if (res?.alreadyFinished || res?.cancelAccepted === false) showToast('任务已结束');
      else showToast('已请求中止任务');
    } catch (err) {
      showToast(`中止失败: ${err.message}`);
    } finally {
      cancelPending.delete(id);
      const current = currentControl('btn-job-cancel');
      if (current?.getAttribute('data-id') === id) {
        current.disabled = false;
        current.textContent = '中止任务';
      }
      await pollState(true);
    }
  });
  const steerInp = document.getElementById('wb-steer-input');
  steerInp?.addEventListener('input', (e) => {
    if (!job?.jobId) return;
    steerDrafts.set(job.jobId, e.target.value);
    steerDraftVersion.set(job.jobId, (steerDraftVersion.get(job.jobId) || 0) + 1);
  });
  const sendSteer = async () => {
    const id = job?.jobId;
    const txt = String(steerDrafts.get(id) || '').trim();
    if (!id || !txt || steerPending.has(id)) return;
    const submittedVersion = steerDraftVersion.get(id);
    steerPending.add(id);
    const button = document.getElementById('wb-steer-send');
    if (button) {
      button.disabled = true;
      button.textContent = '发送中…';
      button.setAttribute('aria-busy', 'true');
    }
    try {
      const res = await api('/api/steer', { method: 'POST', body: { jobId: id, steer: txt } });
      if (res?.steerDelivered === false) throw new Error(res?.error || '任务已结束，纠偏未注入');
      if (steerDraftVersion.get(id) === submittedVersion) {
        steerDrafts.delete(id);
        steerDraftVersion.delete(id);
        if (document.getElementById('wb-steer-send')?.getAttribute('data-id') === id) {
          const input = document.getElementById('wb-steer-input');
          if (input) input.value = '';
        }
      }
      showToast('纠偏指令已注入当前轮次');
    } catch (err) {
      showToast(`纠偏失败: ${err.message}`);
    } finally {
      steerPending.delete(id);
      const current = currentControl('wb-steer-send');
      if (current?.getAttribute('data-id') === id) {
        current.disabled = false;
        current.textContent = '发送纠偏';
        current.setAttribute('aria-busy', 'false');
      }
      await pollState(true);
    }
  };
  steerInp?.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && !e.shiftKey && !e.isComposing && e.keyCode !== 229) {
      e.preventDefault();
      void sendSteer();
    }
  });
  document.getElementById('wb-steer-send')?.addEventListener('click', () => {
    void sendSteer();
  });
}

function renderLiveControls(job) {
  const slot = document.getElementById('live-control-slot');
  if (!slot) return;
  const id = job?.status === 'running' ? job.jobId : '';
  if (slot.getAttribute('data-job') !== id) {
    slot.setAttribute('data-job', id);
    slot.innerHTML = id ? `<section class="live-controls">
      <div class="row"><strong id="live-phase"></strong><span class="muted" id="live-action"></span></div>
      <div class="row steer-row">
        <textarea id="wb-steer-input" rows="1" aria-label="追加纠偏指令" placeholder="追加纠偏指令…" title="Enter 发送，Shift+Enter 换行">${esc(steerDrafts.get(id) || '')}</textarea>
        <button type="button" class="btn" id="wb-steer-send" data-id="${esc(id)}" aria-busy="${steerPending.has(id)}" ${steerPending.has(id) ? 'disabled' : ''}>${steerPending.has(id) ? '发送中…' : '发送纠偏'}</button>
        <button type="button" class="btn" id="btn-job-cancel" data-id="${esc(id)}" ${cancelPending.has(id) ? 'disabled' : ''}>${cancelPending.has(id) ? '中止中…' : '中止任务'}</button>
      </div></section>` : '';
    if (id) bindLiveControls(job);
  }
  if (!id) return;
  document.getElementById('live-phase').textContent = phaseZh(job.phase);
  const lastAction = job.lastAction || job.steps?.findLast((step) => step.label && !['message', 'reasoning'].includes(step.kind))?.label;
  const text = lastAction || '等待执行动作';
  const actionEl = document.getElementById('live-action');
  actionEl.textContent = text;
  actionEl.title = text;
}

async function loadInspectorDetail(jobId, key) {
  if (activeDetailKey !== null) {
    queuedDetail = activeDetailKey === key ? null : { jobId, key };
    return;
  }
  activeDetailKey = key;
  try {
    const { job } = await api(`/api/job?id=${encodeURIComponent(jobId)}`);
    if (detailRequestKey !== key) return;
    inspectorDetail = job;
    detailError = '';
    lastInspectorSig = '';
    if (activeTab === 'monitor' || activeTab === 'history') renderActiveTab();
  } catch (err) {
    if (detailRequestKey !== key) return;
    detailError = err.message || '请求失败';
    renderActiveTab();
  } finally {
    activeDetailKey = null;
    const next = queuedDetail;
    queuedDetail = null;
    if (next && next.key === detailRequestKey) void loadInspectorDetail(next.jobId, next.key);
  }
}

function renderInspector(slotId, record, force, emptyMessage) {
  const key = record ? JSON.stringify([record.jobId, record.conversationId, record.status, record.updatedAt, record.revision, record.detailAvailable]) : '';
  if (key !== detailRequestKey) {
    detailRequestKey = key;
    detailError = '';
    queuedDetail = null;
    if (inspectorDetail?.jobId !== record?.jobId || record?.detailAvailable === false) inspectorDetail = null;
    if (record && record.detailAvailable !== false) void loadInspectorDetail(record.jobId, key);
  }
  const sig = JSON.stringify([key, detailError, emptyMessage, record?.phase, record?.lastAction, record?.speed, record?.tokenUsage, record?.tokenUsageScopes]);
  if (!force && sig === lastInspectorSig) return;
  const hasDetail = record && inspectorDetail?.jobId === record.jobId
    && inspectorDetail.conversationId === record.conversationId && inspectorDetail.status === record.status;
  const job = hasDetail ? { ...record, ...inspectorDetail, durationMs: record.durationMs } : record;
  if (hasDetail && record.status === 'running') {
    job.phase = record.phase;
    job.lastAction = record.lastAction ?? job.lastAction;
    job.speed = record.speed;
    job.tokenUsage = record.tokenUsage;
    job.tokenUsageScopes = record.tokenUsageScopes;
  }
  renderLiveControls(job);
  const error = record?.detailAvailable === false ? '<div class="muted">仅存历史摘要</div>' : detailError ? `<div class="detail-error" role="alert">任务详情加载失败 · ${esc(detailError)}
    <button type="button" class="btn" id="retry-detail">重试</button></div>` : '';
  if (patchSlotHtml(document.getElementById(slotId), error + renderJobInspectorHtml(job, emptyMessage), () => {
    bindInspectorEvents(job);
    document.getElementById('retry-detail')?.addEventListener('click', () => {
      detailRequestKey = '';
      renderActiveTab(true);
    });
  })) {
    lastInspectorSig = sig;
  }
}

function formatConvGroupLabel(cid, meta, fallbackTitle = '') {
  if (cid === '__unassigned__') return '早期未归类记录';
  const shortId = `#${cid.slice(0, 8)}`;
  const title = meta?.title || fallbackTitle;
  const workspace = meta?.workspaceName;
  if (title) return `${[title, workspace].filter(Boolean).join(' · ')} (${shortId})`;
  if (workspace) return `工作区 ${workspace} (${shortId})`;
  return `对话 ${shortId}`;
}

async function setHistoryPin(button) {
  const jobId = button.getAttribute('data-pin-job');
  const pinned = button.getAttribute('aria-pressed') !== 'true';
  button.disabled = true;
  try {
    await api('/api/history/pin', { method: 'POST', body: { jobId, pinned, conversationId: button.getAttribute('data-owner') } });
    retentionPreview = null;
    // Keep the currently loaded pages, including the row just pinned.
    for (const page of historyPages.values()) {
      const row = page.rows.find((entry) => entry.jobId === jobId);
      if (row) row.pinned = pinned;
    }
    await pollState(true);
  } catch (err) { showToast(err.message); }
  finally { button.disabled = false; }
}

function historyClearMeta(currentOnly) {
  const cid = getCurrentConvId();
  const groups = (state.conversationGroups || []).filter((g) => !currentOnly || g.conversationId === cid);
  const filtered = Boolean(historySearch || historyModel);
  const archivedCount = groups.reduce((total, g) => total + (Number(g.historyCount) || 0) - (filtered ? 0 : g.pinnedCount || 0), 0);
  const target = currentOnly ? currentConversationLabel() : '全部对话';
  const countText = archivedCount > 0
    ? `${filtered ? '当前筛选显示' : '预计清理'} ${archivedCount} 条归档记录`
    : '当前范围暂无可清理的归档记录';
  const filterNotice = filtered ? '。当前搜索/模型筛选只影响显示；确认后将清理该范围内所有未固定的归档记录' : '';
  return {
    title: currentOnly ? '清空当前对话历史？' : '清空全部对话历史？',
    message: `作用对象：${target}。${countText}${filterNotice}。固定记录和运行中的任务将保留。`,
  };
}

function groupAnchor(group) {
  return JSON.stringify([group.historyCount, group.history[0]?.jobId, group.history.at(-1)?.jobId]);
}

function visibleGroups() {
  return (state.conversationGroups || []).map((g) => {
    const page = historyPages.get(g.conversationId);
    if (!page || page.anchor !== groupAnchor(g)) return g;
    return { ...g, history: [...g.history, ...page.rows], nextOffset: page.nextOffset, hasMore: page.hasMore };
  });
}

function resetHistoryPages() {
  historyRevision++;
  historyPages.clear();
  loadingPages.clear();
}

async function loadHistoryPage(cid) {
  const group = visibleGroups().find((g) => g.conversationId === cid);
  if (!group?.hasMore || loadingPages.has(cid)) return;
  const revision = historyRevision;
  const base = state.conversationGroups.find((g) => g.conversationId === cid);
  const anchor = groupAnchor(base);
  loadingPages.set(cid, revision);
  renderActiveTab(true);
  try {
    const query = new URLSearchParams({ conversationId: cid, offset: group.nextOffset, limit: 50, search: historySearch, model: historyModel });
    const page = await api(`/api/history?${query}`);
    if (revision !== historyRevision) return;
    const current = state.conversationGroups?.find((g) => g.conversationId === cid);
    if (!current || groupAnchor(current) !== anchor || page.totalCount !== group.historyCount) {
      historyPages.delete(cid);
      await pollState(true);
      return;
    }
    const seen = new Set(group.history.map((row) => row.jobId));
    const rows = [...group.history.slice(base.history.length), ...page.history.filter((row) => !seen.has(row.jobId))];
    historyPages.set(cid, { anchor, rows, nextOffset: page.nextOffset, hasMore: page.hasMore });
  } catch (err) {
    if (revision === historyRevision) showToast(`加载历史失败 · ${err.message}`);
  } finally {
    if (loadingPages.get(cid) === revision) loadingPages.delete(cid);
    if (activeTab === 'history') renderActiveTab(true);
  }
}

async function historyThreadAction(action, jobId) {
  const row = visibleGroups().flatMap((g) => g.history).find((j) => j.jobId === jobId);
  if (row?.status !== 'completed' || !row.threadId) return;
  const prior = threadResults.get(jobId);
  if (action === 'copy' && prior) return copyText(prior.guide);
  if (!['read', 'fork'].includes(action) || threadActions.has(jobId)) return;
  threadActions.add(jobId);
  renderActiveTab(true);
  try {
    const result = await api('/api/thread', { method: 'POST', body: { action, threadId: row.threadId } });
    const id = result.thread?.id || (action === 'read' ? row.threadId : null);
    if (!id || (action === 'fork' && id === row.threadId)) throw new Error('未收到新线程 ID');
    const cwd = result.thread?.cwd || result.cwd || row.cwd;
    const guide = `在 AGY 对话中继续以下 Codex 线程。\n工作区 ${cwd || '未知'}\nthreadId ${id}`;
    threadResults.set(jobId, { guide, fork: action === 'fork' });
  } catch (err) {
    showToast(`线程操作失败 · ${err.message}`);
  } finally {
    threadActions.delete(jobId);
    if (activeTab === 'history') renderActiveTab(true);
  }
}

function renderHistoryCard(row) {
  const badge = statusClass(row.status);
  const time = formatClock(row.finishedAt || row.updatedAt || row.createdAt);
  const changed = Number(row.changedFileCount ?? row.changedFiles?.length ?? 0);
  const tps = Number(row.speed?.avgTps || 0);
  const error = String(row.errorPreview || '').replace(/\s+/g, ' ').trim();
  const clues = [
    changed > 0 ? `改 ${changed} 文件` : '',
    tps > 0 ? `${tps.toFixed(1)} tok/s${row.speed?.samples > 0 ? '' : '（估算）'}` : '',
    error && row.status === 'failed' ? `错误：${error.length > 48 ? `${error.slice(0, 45)}...` : error}` : '',
  ].filter(Boolean).join(' · ');
  const result = threadResults.get(row.jobId);
  const key = 'thread-menu:' + row.jobId;
  const actionButton = (action, label) => `<button type="button" class="btn ghost" data-thread-action="${action}" data-job="${esc(row.jobId)}" ${threadActions.has(row.jobId) ? 'disabled' : ''}>${label}</button>`;
  const threadMenu = row.status === 'completed' && row.threadId ? `<details class="history-actions" data-detail-key="${esc(key)}" ${isDetailOpen(key) ? 'open' : ''}>
      <summary>线程操作</summary><div class="muted">工作区 ${esc(row.cwd || '未知')}</div>
      ${actionButton('read', '继续此线程')} ${actionButton('fork', '从此分支')}
      ${result ? `<div class="thread-guide">${result.fork ? '已创建分支 · ' : ''}${esc(result.guide)}</div>${actionButton('copy', '复制接回指引')}` : ''}
    </details>` : '';
  return `
    <div class="history-entry">
      <button type="button" class="list-item ${row.jobId === manualSelectedJobId ? 'selected' : ''}" data-hist-id="${esc(row.jobId)}">
        <span class="row row-between">
          <span><strong>${esc(row.model || 'default')}</strong> · <span class="muted">${esc(row.reasoningEffort || '')}</span></span>
          <span class="badge ${badge}">${esc(phaseZh(row.status))} · ${row.status === 'running' ? `<span data-live-dur="${esc(row.jobId)}" data-base-dur="${Number(row.durationMs) || 0}">${fmtDur(row.durationMs)}</span>` : fmtDur(row.durationMs)}</span>
        </span>
        <span class="muted truncate">${esc(row.promptPreview || '')}</span>
        <span class="history-meta">${time ? `<span>${esc(time)}</span>` : ''}${clues ? `<span>${esc(clues)}</span>` : ''}</span>
      </button>
      ${row.status !== 'running' ? `<div class="history-row-actions">
        <button type="button" class="btn ghost" data-pin-job="${esc(row.jobId)}" aria-pressed="${Boolean(row.pinned)}" data-owner="${esc(row.conversationId || '__unassigned__')}" title="${row.pinned ? '取消固定' : '固定记录'}">${row.pinned ? '已固定' : '固定'}</button>
        ${threadMenu}
      </div>` : ''}
    </div>`;
}

function renderHistoryGroups(groups, currentCid) {
  const priority = (cid) => cid === currentCid ? 0 : cid === '__unassigned__' ? 2 : 1;
  return [...groups].sort((a, b) => priority(a.conversationId) - priority(b.conversationId) || b.updatedAt - a.updatedAt)
    .map(({ conversationId: cid, state: conv, activeJobs, history, historyCount, hasMore }, idx) => {
      const key = `conv_grp_${cid}`;
      const calls = [...activeJobs, ...history];
      const label = formatConvGroupLabel(cid, conv, calls.find((r) => r.conversationTitle)?.conversationTitle);
      const summary = state.conversationStates?.[cid];
      const auto = agentAutoModes(conv, summary);
      const model = auto.model ? AUTO_MODEL_LABEL : (conv?.model || summary?.effectiveModel || state.settings?.defaultModel || state.configDefaults?.model || 'auto');
      const effort = auto.effort ? AUTO_EFFORT_LABEL : (conv?.reasoningEffort || summary?.effectiveReasoningEffort || state.settings?.defaultReasoningEffort || state.configDefaults?.model_reasoning_effort || 'auto');
      return `
        <details class="conv-group" data-detail-key="${esc(key)}" ${isDetailOpen(key, idx < 3 || cid === currentCid) ? 'open' : ''}>
          <summary class="conv-group-head">
            <strong>${esc(label)}</strong>
            ${cid === currentCid ? '<span class="badge ok">当前对话</span>' : ''}
            ${auto.model || auto.effort || conv?.model || conv?.reasoningEffort ? `<span class="badge">${esc(model.replace(/^gpt-/, ''))} · ${esc(effort)}</span>` : ''}
            ${activeJobs.length ? `<span class="badge run">运行中 ${activeJobs.length}</span>` : ''}
            <span class="muted">${activeJobs.length + historyCount} 次调用</span>
          </summary>
          <div class="conv-group-body">${calls.map(renderHistoryCard).join('') || '<span class="muted">暂无调用记录</span>'}
            ${historyCount ? `<div class="history-page"><span>已载入 ${history.length} / ${historyCount}</span> ${hasMore ? `<button type="button" class="btn" data-history-more="${esc(cid)}" ${loadingPages.has(cid) ? 'disabled' : ''}>加载更多</button>` : ''}</div>` : ''}
          </div>
        </details>`;
    }).join('');
}

function retentionText(preview) {
  return `可回收 ${preview.fileCount} 个文件，共 ${preview.totalBytes.toLocaleString()} 字节`;
}

function bindRetentionSettings() {
  const input = document.getElementById('retention-limit');
  input?.addEventListener('input', () => {
    retentionDraft = input.value;
    retentionPreview = null;
    document.getElementById('retention-size').textContent = '';
    document.getElementById('retention-apply').disabled = true;
  });
  document.getElementById('retention-preview')?.addEventListener('click', async () => {
    if (retentionBusy) return;
    const value = input.value.trim();
    const maxDetails = value === '' ? null : Number(value);
    if (input.validity?.badInput || (maxDetails !== null && (!Number.isSafeInteger(maxDetails) || maxDetails < 0))) {
      return showToast('请填写非负整数，留空表示不限');
    }
    retentionBusy = true;
    const draft = retentionDraft;
    try {
      const result = draft === null && maxDetails === (state.settings?.maxJobDetails ?? null)
        ? await api('/api/storage/retention')
        : await api('/api/storage/retention', { method: 'POST', body: { action: 'preview', maxDetails } });
      state.settings.maxJobDetails = result.maxDetails;
      if (retentionDraft === draft) {
        retentionDraft = null;
        retentionPreview = result;
      }
    } catch (err) { showToast(err.message); }
    finally {
      retentionBusy = false;
      if (activeTab === 'settings') renderActiveTab(true);
    }
  });
  document.getElementById('retention-apply')?.addEventListener('click', async () => {
    const preview = retentionPreview;
    if (!preview?.fileCount || retentionBusy) return;
    const confirmed = await confirmDestructive({ title: '清理归档详情？',
      message: retentionText(preview) + '。历史摘要和固定记录将保留。', confirmText: '确认清理详情' });
    if (!confirmed || retentionBusy || retentionPreview !== preview) return;
    retentionBusy = true;
    try {
      const res = await api('/api/storage/retention', { method: 'POST',
        body: { action: 'apply', maxDetails: preview.maxDetails, previewToken: preview.previewToken } });
      showToast(`已清理 ${res.clearedCount} 个文件，回收 ${res.freedBytes.toLocaleString()} 字节`
        + (res.failedCount ? `。${res.failedCount} 个文件未清理，可重新预览` : ''));
    } catch (err) { showToast(err.message); }
    finally {
      retentionPreview = null;
      retentionBusy = false;
      if (activeTab === 'settings') renderActiveTab(true);
    }
  });
}

function updateTimeoutDirtyHint() {
  if (disposed) return;
  const hint = document.getElementById('timeout-dirty-hint');
  if (!hint) return;
  const dirty = ['set-wait', 'set-idle', 'set-max'].some((id) => timeoutDrafts.has(id));
  hint.hidden = !dirty;
  hint.textContent = dirty ? '有未保存修改' : '';
}

function renderActiveTab(force = false) {
  if (disposed) return;
  const container = document.getElementById('tab-content');
  if (!container) return;
  const cid = getCurrentConvId();
  if (pollFailureCount && (!stateReceivedAt || (state.conversationId || '') !== cid)) {
    if (container.getAttribute('data-layout') !== 'offline') {
      container.setAttribute('data-layout', 'offline');
      container.innerHTML = '<div class="empty-state">此窗口的任务记录尚未载入。</div>';
    }
    return;
  }

  if (activeTab === 'monitor') {
    if (container.getAttribute('data-layout') !== 'monitor') {
      lastControlSig = '';
      lastActiveListSig = '';
      lastInspectorSig = '';
      container.setAttribute('data-layout', 'monitor');
      container.innerHTML = `
        <div class="page-stack">
          <section class="access-strip" id="access-banner" aria-label="当前对话调用">
            <span class="access-dot" aria-hidden="true"></span><span>当前对话调用</span>
            <code id="access-id"></code><span id="access-paused" class="meta">已暂停</span>
            <span id="access-quota"></span>
            <button type="button" class="switch" id="btn-toggle-codex" role="switch" aria-label="当前对话调用 Codex" aria-checked="false"><span></span></button>
          </section>
          <div id="mon-control-slot"></div>
          <div id="mon-active-slot"></div>
          <div id="live-control-slot"></div>
          <div id="mon-inspector-slot"></div>
        </div>
      `;
      document.getElementById('btn-toggle-codex')?.addEventListener('click', toggleConversationAccess);
      document.getElementById('mon-active-slot').addEventListener('click', (e) => {
        const card = e.target.closest('[data-pick-job]');
        if (card) selectJob(card.getAttribute('data-pick-job'));
        if (e.target.closest('#mon-view-history')) {
          historyScope = 'grouped';
          switchTab('history');
        }
      });
    }

    updateAccessBanner();
    const ctrlSig = JSON.stringify({
      cid, draft: !cid && state.pendingNewAccess?.[windowId], conv: state.conversationState, effective: state.effectiveDefaults,
      settings: state.settings,
      models: state.models,
      configDefaults: state.configDefaults,
    });
    if (force || ctrlSig !== lastControlSig) {
      const ctrlSlot = document.getElementById('mon-control-slot');
      if (!isSelectBusyInside(ctrlSlot)) {
        lastControlSig = ctrlSig;
        patchSlotHtml(ctrlSlot, cid ? renderControlBarHtml(cid) : welcomeConfigHtml(), cid ? () => bindControlBarEvents(cid) : bindWelcomeConfig);
      }
    }

    const current = cid && state.conversationId === cid;
    const myActiveList = current ? state.conversationActiveJobs || [] : [];
    const myHistory = current ? state.conversationHistory || [] : [];
    const otherActive = (state.activeJobs || []).length - myActiveList.length;
    const manualSelectedJob = myActiveList.find((j) => j.jobId === manualSelectedJobId)
      || myHistory.find((j) => j.jobId === manualSelectedJobId);
    const targetJob = manualSelectedJob || myActiveList[0] || myHistory[0] || null;
    const activeSig = JSON.stringify([myActiveList.map((job) => [job.jobId, job.model, job.reasoningEffort,
      job.phase, job.speed?.currentTps, job.speed?.streamTps, job.lastStep, job.promptPreview]), otherActive, targetJob?.jobId]);
    if (force || activeSig !== lastActiveListSig) {
      const activeHtml = myActiveList.length > 1 ? `
        <section class="card">
          <div class="card-head"><span class="card-title">正在运行中的 Codex 任务 (${myActiveList.length})</span></div>
          ${myActiveList.map((j) => {
            const tps = j.speed?.currentTps || j.speed?.streamTps;
            const visiblePhase = `${esc(phaseZh(j.phase))} · <span data-live-dur="${esc(j.jobId)}" data-base-dur="${Number(j.durationMs) || 0}">${fmtDur(j.durationMs)}</span>${tps > 0 ? ` · ${formatTps(tps)}` : ''}`;
            return `
              <button type="button" class="list-item ${j.jobId === targetJob?.jobId ? 'selected' : ''}" data-pick-job="${esc(j.jobId)}">
                <span class="row row-between">
                  <strong>${esc(j.model || 'default')} · ${esc(j.reasoningEffort || '')}</strong>
                  <span class="badge run"><span class="phase-visible" data-phase="${esc(j.phase || '')}">${visiblePhase}</span></span>
                </span>
                <span class="muted">${esc(j.lastStep || j.promptPreview || '')}</span>
              </button>
            `;
          }).join('')}
        </section>
      ` : '';
      const banner = otherActive ? `
        <div class="background-jobs">
          <span>其他对话有 ${otherActive} 个任务运行中</span>
          <button type="button" class="btn" id="mon-view-history">查看记录</button>
        </div>` : '';
      const slot = document.getElementById('mon-active-slot');
      if (patchSlotHtml(slot, activeHtml + banner)) lastActiveListSig = activeSig;
    }

    renderInspector('mon-inspector-slot', targetJob, force, currentAccess(cid)
      ? '已开启，可直接在对话中指派工程任务' : '开启顶部开关后即可委派 Codex');
    return;
  }

  if (activeTab === 'history') {
    if (container.getAttribute('data-layout') !== 'history' || container.getAttribute('data-history-cid') !== cid) {
      lastHistListSig = '';
      lastInspectorSig = '';
      container.setAttribute('data-layout', 'history');
      container.setAttribute('data-history-cid', cid);
      container.innerHTML = `
        <div class="page-stack">
          <section class="card">
            <div class="card-head">
              <span class="card-title" id="hist-title">调用记录</span>
              <div class="row">
                ${cid ? '<button type="button" class="btn btn-danger" id="btn-clear-conv">清空当前对话</button>' : ''}
                <button type="button" class="btn btn-danger" id="btn-clear-hist">清空全部</button>
              </div>
            </div>
            <div class="hist-filters">
              <input type="text" id="hist-search" aria-label="搜索调用记录" value="${esc(historySearch)}" placeholder="搜索摘要与目录" />
              <select id="hist-scope" aria-label="对话范围">
                <option value="grouped" ${historyScope === 'grouped' ? 'selected' : ''}>按 AGY 对话自动归类（全部）</option>
                <option value="current" ${historyScope === 'current' ? 'selected' : ''} ${cid ? '' : 'disabled'}>仅当前 AGY 对话</option>
              </select>
              <select id="hist-model" aria-label="模型筛选">
                <option value="">全部模型</option>
                ${(state.models || []).map((m) => `<option value="${esc(m.id)}" ${historyModel === m.id ? 'selected' : ''}>${esc(m.displayName || m.id)}</option>`).join('')}
              </select>
            </div>
            <div id="hist-list-slot" data-scroll-key="history-list"></div>
          </section>
          <div id="live-control-slot"></div>
          <div id="hist-inspector-slot"></div>
        </div>
      `;
      document.getElementById('hist-search')?.addEventListener('input', (e) => {
        historySearch = e.target.value;
        currentPoll = null;
        resetHistoryPages();
        clearTimeout(searchTimer);
        searchTimer = setTimeout(() => {
          searchTimer = null;
          void pollState(true);
        }, 220);
      });
      document.getElementById('hist-model')?.addEventListener('change', (e) => {
        historyModel = e.target.value;
        resetHistoryPages();
        void pollState(true);
      });
      document.getElementById('hist-scope')?.addEventListener('change', (e) => {
        historyScope = e.target.value;
        renderActiveTab(true);
      });
      document.getElementById('hist-list-slot')?.addEventListener('click', (e) => {
        const pin = e.target.closest('[data-pin-job]');
        if (pin) return void setHistoryPin(pin);
        const more = e.target.closest('[data-history-more]');
        if (more) return void loadHistoryPage(more.getAttribute('data-history-more'));
        const action = e.target.closest('[data-thread-action]');
        if (action) return void historyThreadAction(action.getAttribute('data-thread-action'), action.getAttribute('data-job'));
        const card = e.target.closest('[data-hist-id]');
        if (card) {
          selectJob(card.getAttribute('data-hist-id'));
          document.getElementById('hist-collapse-detail')?.focus();
        }
      });
      const clear = async (currentOnly) => {
        const target = getCurrentConvId();
        if (currentOnly && (!target || target !== cid)) return pollState(true);
        if (clearingHistory) return;
        const meta = historyClearMeta(currentOnly);
        const confirmed = await confirmDestructive({
          title: meta.title,
          message: meta.message,
          confirmText: currentOnly ? '确认清空当前对话' : '确认清空全部',
        });
        if (!confirmed || clearingHistory) return;
        clearingHistory = true;
        try {
          const res = await api('/api/history/clear', {
            method: 'POST',
            body: currentOnly ? { conversationId: target, scope: 'conversation' } : { scope: 'all' },
          });
          manualSelectedJobId = null;
          resetHistoryPages();
          const cleared = Number(res?.clearedCount);
          showToast(Number.isFinite(cleared) && cleared >= 0
            ? `已清理 ${cleared} 条调用记录${res.failedCount ? `，${res.failedCount} 条文件被占用，可稍后重试` : ''}`
            : currentOnly ? '当前对话历史已清空' : '全部历史已清空');
          await pollState(true);
        } catch (err) {
          showToast(`清空失败: ${err.message}`);
        } finally {
          clearingHistory = false;
        }
      };
      document.getElementById('btn-clear-hist')?.addEventListener('click', () => clear(false));
      document.getElementById('btn-clear-conv')?.addEventListener('click', () => clear(true));
    }

    const groups = visibleGroups().filter((g) => historyScope !== 'current' || g.conversationId === cid);
    const rows = groups.flatMap((g) => [...g.activeJobs, ...g.history]);
    const selected = rows.find((r) => r.jobId === manualSelectedJobId);
    const listSlot = document.getElementById('hist-list-slot');
    toggleClass(listSlot, 'has-selection', Boolean(selected));
    const count = groups.reduce((total, g) => total + g.historyCount + g.activeJobs.length, 0);
    const histTitle = document.getElementById('hist-title');
    if (histTitle) histTitle.textContent = `调用记录 (${count})`;

    const listSig = JSON.stringify([groups, state.conversationStates, manualSelectedJobId, historyScope, cid],
      (key, value) => key === 'idleMs' || key === 'durationMs' ? undefined : value);
    if (force || listSig !== lastHistListSig) {
      const listHtml = groups.length === 0
        ? '<div class="muted">暂无符合条件的调用记录</div>'
        : renderHistoryGroups(groups, cid);
      if (patchSlotHtml(listSlot, listHtml)) lastHistListSig = listSig;
    }

    renderInspector('hist-inspector-slot', selected, force);
    return;
  }

  container.removeAttribute('data-layout');
  const activeEl = document.activeElement;
  if (!force && ((activeEl && ['INPUT', 'TEXTAREA'].includes(activeEl.tagName)) || isSelectBusyInside(container))) {
    return;
  }

  if (activeTab === 'settings') {
    const s = state.settings || {};
    const selectedTheme = pendingTheme ?? s.uiTheme ?? 'auto';
    const selectedDock = selectedDefaultCapsuleDockMode(s);
    const diag = state.diagnostics || {};
    const sig = JSON.stringify({ activeTab, cid, s, diag, health: state.health, threads: state.threads, quota: state.quota });
    if (!force && sig === lastDynamicSig) return;

    const html = `
      <div class="page-stack">
        <section class="card">
          <div class="card-head"><span class="card-title">新对话默认行为</span></div>
          <div class="grid-2">
            <label>Codex 调用开关<select id="set-default-codex">
              <option value="false" ${!s.defaultCodexEnabled ? 'selected' : ''}>默认关闭</option>
              <option value="true" ${s.defaultCodexEnabled ? 'selected' : ''}>默认开启</option>
            </select></label>
            <label>新对话悬浮胶囊<select id="set-dock" ${savingCapsuleSettings ? 'disabled' : ''}>
              <option value="dual" ${selectedDock === 'dual' ? 'selected' : ''}>顶栏显示（默认）</option>
              <option value="composer" ${selectedDock === 'composer' ? 'selected' : ''}>输入框底部显示</option>
              <option value="sidebar" ${selectedDock === 'sidebar' ? 'selected' : ''}>默认隐藏（仅右侧面板）</option>
            </select></label>
          </div>
          <label class="check-label"><input type="checkbox" id="set-autosync" ${s.syncToConfigToml ? 'checked' : ''} />
            <span>自动同步默认模型与档位到 <code>config.toml</code></span>
          </label>
          <small class="muted">新对话默认模型、档位与沙盒请在『监控』页调整后点击『设为默认』。</small>
        </section>
        ${renderQuotaCardHtml()}
        <section class="card">
          <div class="card-head"><span class="card-title">界面与超时参数</span></div>
          <div class="grid-2">
            <label>界面主题<select id="set-theme" ${pendingTheme !== null ? 'disabled' : ''}>
              <option value="auto" ${selectedTheme === 'auto' ? 'selected' : ''}>跟随宿主</option>
              <option value="dark" ${selectedTheme === 'dark' ? 'selected' : ''}>深色</option>
              <option value="light" ${selectedTheme === 'light' ? 'selected' : ''}>浅色</option>
            </select></label>
            <label>前台等待（秒）<input type="number" id="set-wait" min="10" max="120" aria-describedby="timeout-hint" value="${esc(timeoutDrafts.get('set-wait') ?? s.defaultWaitSec ?? 90)}" /></label>
            <label>空闲超时（秒）<input type="number" id="set-idle" min="0" max="86400" aria-describedby="timeout-hint" value="${esc(timeoutDrafts.get('set-idle') ?? s.idleTimeoutSec ?? 600)}" /></label>
            <label>最长运行（秒）<input type="number" id="set-max" min="0" max="86400" aria-describedby="timeout-hint" value="${esc(timeoutDrafts.get('set-max') ?? s.maxRuntimeSec ?? 0)}" /></label>
          </div>
          <span class="meta" id="timeout-hint">前台等待范围为 10–120 秒。收到输出后，空闲计时重新开始。后两项填 0 表示不限。</span>
          <div class="confirm-actions">
            <span class="dirty-hint" id="timeout-dirty-hint" hidden>有未保存修改</span>
            <button type="button" class="btn btn-primary" id="set-save-timeouts">保存参数</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><span class="card-title">任务详情保留</span></div>
          <label>保留最近写入的未固定详情数<input type="number" id="retention-limit" min="0" step="1" placeholder="不限" value="${esc(retentionDraft ?? s.maxJobDetails ?? '')}" /></label>
          <div class="row">
            <button type="button" class="btn" id="retention-preview" ${retentionBusy ? 'disabled' : ''}>保存并预览</button>
            <span id="retention-size" role="status">${retentionPreview ? retentionText(retentionPreview) : ''}</span>
            <button type="button" class="btn btn-danger" id="retention-apply" ${retentionBusy || !retentionPreview?.fileCount ? 'disabled' : ''}>清理详情</button>
          </div>
        </section>

        <section class="card">
          <div class="card-head"><span class="card-title">活跃持久化线程 (${(state.threads || []).length})</span></div>
          <div class="thread-list">
            ${(state.threads || []).length === 0 ? '<div class="muted">暂无持久化会话线程</div>' : (state.threads || []).map((t) => {
              const pending = threadPending.has(t.threadId);
              const conversation = t.conversationTitle || (t.conversationId ? `对话 #${t.conversationId.slice(0, 8)}` : '未关联对话');
              const updatedMs = typeof t.updatedAt === 'number' ? t.updatedAt : Date.parse(t.updatedAt || '');
              return `
                <div class="list-item thread-item">
                  <div class="row row-between">
                    <code>${esc(t.threadId)}</code>
                    <div class="row">
                      <button type="button" class="btn" data-compact="${esc(t.threadId)}" ${pending ? 'disabled' : ''}>${pending ? '处理中…' : '压缩'}</button>
                      <button type="button" class="btn btn-danger" data-close-tid="${esc(t.threadId)}" data-thread-title="${esc(conversation)}" ${pending ? 'disabled' : ''}>关闭</button>
                    </div>
                  </div>
                  <div class="thread-meta">${esc(conversation)}${Number.isFinite(updatedMs) ? ` · <span data-relative-time="${updatedMs}">${esc(formatRelativeTime(updatedMs))}</span>` : ''}</div>
                  <div class="muted">${esc(t.model || '')} · ${esc(t.sandbox || '')} · ${esc(t.cwd || '')}</div>
                </div>`;
            }).join('')}
          </div>
        </section>

      </div>
    `;
    if (patchSlotHtml(container, html, () => {
      bindRetentionSettings();
      document.getElementById('set-default-codex')?.addEventListener('change', async (e) => {
        const defaultCodexEnabled = e.target.value === 'true';
        try {
          await api('/api/settings', { method: 'POST', body: { settings: { defaultCodexEnabled } } });
          showToast('新对话默认调用开关已更新');
          await pollState(true);
        } catch (err) {
          const current = currentControl('set-default-codex');
          if (current) current.value = String(Boolean(state.settings?.defaultCodexEnabled));
          showToast(`保存失败: ${err.message}`);
        }
      });
      document.getElementById('set-theme')?.addEventListener('change', async (e) => {
        if (pendingTheme !== null) return;
        const select = e.currentTarget;
        const uiTheme = select.value;
        pendingTheme = uiTheme;
        select.disabled = true;
        applyTheme();
        try {
          const result = await api('/api/settings', { method: 'POST', body: { settings: { uiTheme } } });
          currentPoll = null;
          state.settings = result.settings || { ...state.settings, uiTheme };
          showToast('已更新界面主题');
        } catch (err) {
          showToast(`保存配色失败：${err.message}`);
        } finally {
          pendingTheme = null;
          applyTheme();
          const current = currentControl('set-theme');
          if (current) {
            current.disabled = false;
            current.value = state.settings?.uiTheme || 'auto';
          }
        }
        await pollState(true);
      });
      document.getElementById('set-dock')?.addEventListener('change', (e) => {
        const capsuleDockMode = e.currentTarget.value;
        void saveCapsuleSettings({ settings: { capsuleDockMode, enableWindowOverlay: capsuleDockMode !== 'sidebar' } }, '已更新新对话的胶囊默认停靠位置');
      });
      document.getElementById('set-autosync')?.addEventListener('change', async (e) => {
        const syncToConfigToml = Boolean(e.target.checked);
        e.target.disabled = true;
        try {
          const result = await api('/api/settings', { method: 'POST', body: { settings: { syncToConfigToml } } });
          currentPoll = null;
          state.settings = result.settings || { ...state.settings, syncToConfigToml };
          showToast('已更新全局同步开关');
        } catch (err) {
          showToast(`保存失败: ${err.message}`);
        } finally {
          const current = currentControl('set-autosync');
          if (current) {
            current.checked = Boolean(state.settings?.syncToConfigToml);
            current.disabled = false;
          }
        }
      });
      for (const id of ['set-wait', 'set-idle', 'set-max']) {
        document.getElementById(id)?.addEventListener('input', (e) => {
          timeoutDrafts.set(id, e.target.value);
          updateTimeoutDirtyHint();
        });
      }
      updateTimeoutDirtyHint();
      document.getElementById('set-save-timeouts')?.addEventListener('click', async () => {
        if (savingTimeouts) return;
        const readNum = (id, fallback) => {
          const raw = timeoutDrafts.has(id) ? timeoutDrafts.get(id) : document.getElementById(id)?.value;
          if (raw === '' || raw === undefined || raw === null) return fallback;
          const n = Number(raw);
          return Number.isFinite(n) ? n : fallback;
        };
        const waitSec = readNum('set-wait', 90);
        const idleSec = readNum('set-idle', 600);
        const maxSec = readNum('set-max', 0);
        savingTimeouts = true;
        const button = document.getElementById('set-save-timeouts');
        if (button) {
          button.disabled = true;
          button.textContent = '保存中…';
        }
        try {
          const result = await api('/api/settings', { method: 'POST', body: { settings: { defaultWaitSec: waitSec, idleTimeoutSec: idleSec, maxRuntimeSec: maxSec } } });
          if (result?.settings) state.settings = result.settings;
          timeoutDrafts.clear();
          showToast(maxSec <= 0 ? '超时参数已保存（任务总时长：不限制）' : '超时参数已保存');
          await pollState(true);
        } catch (err) {
          showToast(`保存失败: ${err.message}`);
        } finally {
          savingTimeouts = false;
          const current = currentControl('set-save-timeouts');
          if (current) {
            current.disabled = false;
            current.textContent = '保存参数';
          }
          updateTimeoutDirtyHint();
        }
      });
      for (const b of container.querySelectorAll('[data-compact]')) {
        b.addEventListener('click', async () => {
          const threadId = b.getAttribute('data-compact');
          if (!threadId || threadPending.has(threadId)) return;
          threadPending.add(threadId);
          b.disabled = true;
          b.textContent = '处理中…';
          try {
            await api('/api/thread', { method: 'POST', body: { action: 'compact', threadId } });
            showToast('已触发上下文压缩');
          } catch (err) {
            showToast(`压缩失败: ${err.message}`);
          } finally {
            threadPending.delete(threadId);
            await pollState(true);
          }
        });
      }
      for (const b of container.querySelectorAll('[data-close-tid]')) {
        b.addEventListener('click', async () => {
          const threadId = b.getAttribute('data-close-tid');
          if (!threadId || threadPending.has(threadId)) return;
          const conversation = b.getAttribute('data-thread-title') || '未关联对话';
          const confirmed = await confirmDestructive({
            title: '关闭会话线程？',
            message: `线程 ${threadId}（${conversation}）将被归档关闭。之后不能从线程列表继续该线程，但历史调用记录仍会保留。`,
            confirmText: '确认关闭线程',
          });
          if (!confirmed || threadPending.has(threadId)) return;
          threadPending.add(threadId);
          b.disabled = true;
          try {
            await api('/api/thread', { method: 'POST', body: { action: 'close', threadId } });
            showToast('线程已归档关闭');
          } catch (err) {
            showToast(`关闭失败: ${err.message}`);
          } finally {
            threadPending.delete(threadId);
            await pollState(true);
          }
        });
      }
    })) lastDynamicSig = sig;
  }
}

function selectJob(jobId) {
  if (!jobId) return;
  manualSelectedJobId = jobId;
  renderActiveTab(true);
}

function getHotState() {
  return handoffState || { activeTab, manualSelectedJobId, historySearch, historyModel, historyScope, windowId,
    cachedWorkspacePath: workspace.path, state, stateReceivedAt, scrollTop: pageScroller()?.scrollTop ?? 0,
    steerDrafts: [...steerDrafts], timeoutDrafts: [...timeoutDrafts], retentionDraft };
}

function dispose() {
  if (disposed) return;
  disposed = true;
  currentPoll = null;
  detailRequestKey = '';
  queuedDetail = null;
  closeInlineConfirm();
  lifecycle?.abort();
  for (const remove of cleanups) remove();
  cleanups.clear();
  if (pollTimer != null) clearInterval(pollTimer);
  if (liveTickTimer != null) clearInterval(liveTickTimer);
  for (const timer of [toastTimer, searchTimer, themeTimer]) if (timer != null) clearTimeout(timer);
  // Descendant controls and their local handlers are owned by this shell.
  rootEl.innerHTML = '';
  if (window.__AGYCodexBridgePanel === controller) delete window.__AGYCodexBridgePanel;
}

function panelIsEditing() {
  return pendingMutations > 0 || Boolean(inlineConfirmCleanup) || /^(input|textarea|select)$/i.test(document.activeElement?.tagName);
}

function needsPanelUpdate(version) {
  // A still-running legacy Sidecar bundler sets the boot marker but cannot stamp its script.
  return version && version !== PANEL_ASSET_VERSION && (PANEL_ASSET_VERSION || window.__AGY_BRIDGE_BOOT__?.mode === 'sidecar');
}

async function applyPanelUpdate(version) {
  if (disposed || hotReloadInFlight || hotReloadAttemptedVersion === version || panelIsEditing()) return;
  hotReloadInFlight = true;
  let style, oldCss, link, wasDisabled;
  try {
    let bundle;
    try { bundle = await api('/api/panel-bundle'); }
    catch (err) {
      if (!isMissingRoute(err)) throw err;
      bundle = (await api('/api/state?panelBundle=1')).panelBundle;
    }
    // Focus, conversation and even the advertised version can change during the fetch.
    if (disposed || panelIsEditing() || state.panelAssetsVersion !== version) return;
    hotReloadAttemptedVersion = version;
    if (bundle?.version !== version || typeof bundle.css !== 'string' || typeof bundle.script !== 'string' || !bundle.script.trim()) {
      throw new Error('Invalid panel bundle');
    }
    handoffState = getHotState(); // capture scroll before changing the layout with new CSS
    style = document.getElementById('agy-bridge-hot-css');
    if (style) oldCss = style.textContent;
    else {
      style = document.createElement('style');
      style.id = 'agy-bridge-hot-css';
      document.head.appendChild(style);
    }
    style.textContent = bundle.css;
    link = document.getElementById('agy-bridge-base-css') || document.querySelector?.('link[rel="stylesheet"][href="/styles.css"]');
    if (link) {
      wasDisabled = link.disabled;
      link.disabled = true;
    }
    const scriptEl = document.createElement('script');
    scriptEl.textContent = bundle.script;
    try { document.body.appendChild(scriptEl); }
    finally { scriptEl.remove?.(); }
    // A CSP rejection or script parse error need not throw from appendChild.
    if (!disposed || window.__AGYCodexBridgePanel?.version !== version) throw new Error('Panel did not initialize');
  } catch {
    if (disposed && !handoffState) return;
    if (handoffState) {
      if (oldCss !== undefined) style.textContent = oldCss;
      else style?.remove?.();
      if (link) link.disabled = wasDisabled;
      window.__AGY_BRIDGE_PANEL_VERSION__ = PANEL_ASSET_VERSION;
    }
    if (disposed) startPanel(handoffState, version);
    else if (hotReloadAttemptedVersion === version) showToast('面板更新未能应用，保留当前版本');
    // Transport failures can recover on the next poll. Invalid or blocked scripts
    // are attempted only once until the server advertises different content.
  } finally {
    handoffState = null;
    hotReloadInFlight = false;
  }
}

async function pollState(forceRender = false) {
  if (disposed || (searchTimer !== null && activeTab === 'history') || (currentPoll && !forceRender)) return;
  const poll = ++pollSequence;
  currentPoll = poll;
  try {
    const qs = new URLSearchParams(activeTab === 'history' ? { limit: '50' } : { view: activeTab });
    const cid = getCurrentConvId();
    const previousCid = lastObservedCid;
    lastObservedCid = cid;
    if (!previousCid && cid && !Object.hasOwn(state.conversationStates || {}, cid)) {
      const draftKey = windowId;
      const draftWrite = pendingDraftWrite;
      const enabled = draftWrite?.enabled ?? getDraftAccessOverride(draftKey);
      if (typeof enabled === 'boolean') {
        const request = (async () => {
          await draftWrite?.write.catch(() => {});
          return updateAccessApi({ conversationId: cid, claimPendingNew: true, windowId });
        })().catch((err) => {
          if (getCurrentConvId() === cid) showToast(`承接新建对话开关失败：${err.message}`);
        });
        newAccessClaim = { cid, enabled, request };
        updateAccessBanner();
      }
    }
    if (!previousCid && cid) {
      await draftConfigWrite;
      if (currentPoll !== poll) return;
    }
    const claim = newAccessClaim;
    if (claim?.cid === cid) {
      await claim.request;
      if (currentPoll !== poll) return;
    }
    if ((state.conversationId || '') !== cid) updateCapsuleToggleButton();
    if (cid) qs.set('conversationId', cid);
    qs.set('windowId', windowId);
    if (workspace.path) qs.set('workspacePath', workspace.path);
    if (currentProject()) qs.set('project', currentProject());
    if (activeTab === 'history' && historySearch) qs.set('search', historySearch);
    if (activeTab === 'history' && historyModel) qs.set('model', historyModel);
    const next = await api(`/api/state?${qs}`);
    if (currentPoll !== poll) return;
    if (cid !== getCurrentConvId()) {
      void pollState(true);
      return;
    }
    if ((state.conversationId || '') !== cid) {
      activeSelectEl = null;
      if (document.activeElement?.tagName === 'SELECT') document.activeElement.blur();
      selectGraceUntil = 0;
      manualSelectedJobId = null;
      resetHistoryPages();
      inspectorDetail = null;
      detailRequestKey = '';
      if (!cid) historyScope = 'grouped';
      forceRender = true;
    }
    if (next.pendingNewAccessRevision < state.pendingNewAccessRevision) {
      next.pendingNewAccess = state.pendingNewAccess;
      next.pendingNewAccessRevision = state.pendingNewAccessRevision;
    }
    state = next;
    if (newAccessClaim === claim && claim?.cid === cid) newAccessClaim = null;
    stateReceivedAt = Date.now();
    pollFailureCount = 0;
    if (needsPanelUpdate(next.panelAssetsVersion)) {
      if (panelIsEditing()) return;
      await applyPanelUpdate(next.panelAssetsVersion);
      if (currentPoll !== poll || panelIsEditing()) return;
    }
    updateCapsuleToggleButton();
    applyTheme();
    updateHealthBanner();
    updateTopSub();
    renderActiveTab(forceRender);
    updateLiveDurations();
  } catch {
    if (currentPoll !== poll) return;
    pollFailureCount++;
    if (!stateReceivedAt || (state.conversationId || '') !== getCurrentConvId()) {
      detailRequestKey = '';
      inspectorDetail = null;
      renderActiveTab(true);
    }
    updateTopSub();
  } finally {
    if (currentPoll === poll) currentPoll = null;
  }
}

listen(window, 'message', async (event) => {
  if (event.source !== window.parent) return;
  if (event.data === 'agy-codex-bridge:access-changed') return void pollState(true);
  const id = event.data?.windowId;
  if (event.data?.type !== 'agy-codex-bridge:window' || !/^w-[a-f0-9]{32}$/.test(id) || id === windowId || bindingWindowId) return;
  bindingWindowId = id;
  try {
    if (windowId.startsWith('panel-')) await api('/api/window/bind', { method: 'POST', body: { panelId: windowId, windowId: id } });
    windowId = id;
    try { window.sessionStorage?.removeItem('agy-codex-bridge:panel-window'); } catch {}
    void pollState(true);
  } catch {
    // The next parent probe retries after a daemon restart or an interrupted bind.
  } finally {
    bindingWindowId = null;
  }
});
function schedulePoll() {
  const hidden = document.visibilityState === 'hidden';
  if (pollTimer !== null) clearInterval(pollTimer);
  if (liveTickTimer !== null) clearInterval(liveTickTimer);
  liveTickTimer = !hidden && document.querySelectorAll ? setInterval(updateLiveDurations, 1000) : null;
  pollTimer = setInterval(() => void pollState(false), hidden ? 15_000 : 1600);
}
listen(document, 'visibilitychange', () => {
  schedulePoll();
  if (document.visibilityState === 'visible') void pollState(true);
});
const controller = { version: PANEL_ASSET_VERSION, dispose, getHotState };
try {
  mountShell();
  if (carry) {
    updateTabNavigation(activeTab);
    updateTopSub();
    renderActiveTab(true);
    const scroller = pageScroller();
    if (scroller) setScrollTop(scroller, carry.scrollTop ?? 0);
    updateScrollButtons();
  }
  window.__AGYCodexBridgePanel = controller;
  schedulePoll();
  void pollState(!carry);
  carry = null;
} catch (err) {
  dispose();
  throw err;
}
})();

async function fetchPanelJson(fetchFn, path, options) {
  const res = await fetchFn(path, options);
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { statusCode: res.status });
  return data;
}

function watchPanelWorkspace(host, workspace) {
  function update(uris) {
    try {
      const url = new URL(Array.isArray(uris) ? uris[0] : uris?.workspaceUris?.[0]);
      if (url.protocol !== 'file:') return;
      const path = decodeURIComponent(url.pathname);
      workspace.path = url.hostname ? `//${url.hostname}${path}` : /^\/[a-z]:\//i.test(path) ? path.slice(1).replace(/\//g, '\\') : path;
    } catch {}
  }
  if (!workspace.queried && host?.getWorkspaceUris) {
    workspace.queried = true;
    void Promise.resolve().then(() => host.getWorkspaceUris()).then((uris) => {
      if (!workspace.path) update(uris);
    }).catch(() => { workspace.queried = false; });
  }
  if (!workspace.watching && host?.onWorkspaceChange) {
    try {
      const sub = host.onWorkspaceChange(update);
      workspace.watching = true;
      const remove = typeof sub === 'function' ? sub : sub?.dispose?.bind(sub) || sub?.unsubscribe?.bind(sub) ||
        (host.offWorkspaceChange && (() => host.offWorkspaceChange(update)));
      if (remove) workspace.unsubscribe = () => {
        try { remove(); } catch {}
        workspace.watching = false;
        delete workspace.unsubscribe;
      };
    } catch {}
  }
}
