/**
 * @fileoverview AGY-Codex-Bridge Right Sidecar Panel frontend inside Antigravity.
 */
(() => {
const rootEl = document.getElementById('app');
const AGENT_AUTO = 'agent';
const AUTO_MODEL_LABEL = '智能选模';
const AUTO_EFFORT_LABEL = '智能调档 (≤max)';
const PENDING_NEW_KEY = Symbol('new conversation');

function getCurrentConvId() {
  return new URLSearchParams(window.location.search).get('conversationId')?.trim()
    || String(window.sidecar?.conversationId || '').trim();
}

function getCurrentDraftKey() {
  const project = new URLSearchParams(window.location.search).get('project')?.trim();
  return project ? `project:${project}` : 'default';
}

let cachedWorkspacePath = '';
function decodeFileUriToPath(rawUri) {
  try {
    if (!rawUri) return '';
    const url = new URL(rawUri);
    if (url.protocol !== 'file:') return '';
    const path = decodeURIComponent(url.pathname);
    if (url.hostname) return `//${url.hostname}${path}`;
    return /^\/[a-z]:\//i.test(path) ? path.slice(1).replace(/\//g, '\\') : path;
  } catch {
    return '';
  }
}
// The host may leave this promise pending for the lifetime of a new chat.
void Promise.resolve().then(() => window.sidecar?.getWorkspaceUris?.()).then((uris) => {
  if (!cachedWorkspacePath) cachedWorkspacePath = decodeFileUriToPath(uris?.[0]);
}).catch(() => {});
try {
  window.sidecar?.onWorkspaceChange?.((uris) => {
    const p = decodeFileUriToPath(Array.isArray(uris) ? uris[0] : uris?.workspaceUris?.[0]);
    if (p) cachedWorkspacePath = p;
  });
} catch {}

let activeTab = 'monitor';
let state = {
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
let manualSelectedJobId = null;
let inspectorDetail = null;
let detailRequestKey = '';
let historySearch = '';
let historyModel = '';
let historyScope = 'grouped';
const steerDrafts = new Map();
const steerPending = new Set();
const cancelPending = new Set();
const threadPending = new Set();
const replyViewPrefs = new Map();
const timeoutDrafts = new Map();
let pendingTheme = null;
let savingCapsuleSettings = false;
let toastTimer = null;
let lastDynamicSig = '';
const pendingAccessWrites = new Set();
let pendingDraftWrite = null;
let newAccessClaim = null;
let lastObservedCid = getCurrentConvId();
let lastObservedDraftKey = getCurrentDraftKey();
let lastControlSig = '';
let lastActiveListSig = '';
let lastInspectorSig = '';
let lastHistListSig = '';
let pollTimer = null;
let liveTickTimer = null;
let currentPoll = null;
let refreshingQuota = false;
let clearingHistory = false;
let savingTimeouts = false;
let pollFailureCount = 0;
let stateReceivedAt = Date.now();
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

rootEl.addEventListener?.('toggle', (e) => {
  updateScrollButtons();
  const det = e.target;
  if (det?.tagName !== 'DETAILS') return;
  const key = det.getAttribute('data-detail-key');
  if (!key) return;
  touchedDetailKeys.add(key);
  if (det.open) openDetailKeys.add(key);
  else openDetailKeys.delete(key);
}, true);

rootEl.addEventListener?.('pointerdown', (e) => {
  const sel = e.target?.closest?.('select');
  if (sel) {
    activeSelectEl = sel;
    selectGraceUntil = performance.now() + 250;
  }
}, true);
rootEl.addEventListener?.('focusin', (e) => {
  if (e.target?.tagName === 'SELECT') selectGraceUntil = performance.now() + 250;
}, true);
rootEl.addEventListener?.('change', (e) => {
  if (e.target?.tagName === 'SELECT') {
    activeSelectEl = null;
    selectGraceUntil = performance.now() + 150;
  }
}, true);
rootEl.addEventListener?.('focusout', (e) => {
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
  return defaultOpen;
}

function pageScroller() {
  return document.scrollingElement || document.documentElement || document.body;
}

function isNearBottom(el, threshold = 36) {
  return (el?.scrollHeight ?? 0) - (el?.scrollTop ?? 0) - (el?.clientHeight ?? 0) <= threshold;
}

function isNearTop(el, threshold = 36) {
  return (el?.scrollTop ?? 0) <= threshold;
}

function primaryScrollBoxes() {
  const boxes = Array.from(document.querySelectorAll?.('[data-scroll-key^="reply-pre:"]') || []);
  if (activeTab === 'history' && !manualSelectedJobId) {
    const list = document.getElementById('hist-list-slot');
    if (list) boxes.push(list);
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

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function fmtDur(ms) {
  const s = Math.max(0, Number(ms || 0) / 1000);
  if (s < 60) return `${s.toFixed(1)}s`;
  const totalMin = Math.floor(s / 60);
  if (totalMin < 60) return `${totalMin}m ${Math.round(s % 60)}s`;
  const h = Math.floor(totalMin / 60);
  return `${h}h ${totalMin % 60}m`;
}

function updateLiveDurations() {
  const now = Date.now();
  for (const el of document.querySelectorAll?.('[data-live-dur]') || []) {
    const base = Number(el.getAttribute('data-base-dur')) || 0;
    el.textContent = fmtDur(base + Math.max(0, now - stateReceivedAt));
  }
  for (const el of document.querySelectorAll?.('[data-relative-time]') || []) {
    const raw = el.getAttribute('data-relative-time');
    const ms = Number(raw);
    if (!Number.isFinite(ms) || ms <= 0) continue;
    const prefix = el.getAttribute('data-relative-prefix') || '';
    el.textContent = `${prefix}${formatRelativeTime(ms)}`;
  }
}

const PHASE_ZH = {
  starting: '准备中',
  connecting: '连接服务中',
  starting_thread: '创建会话中',
  resuming_thread: '恢复会话中',
  running_turn: '启动任务中',
  thinking: '思考推理中',
  running_command: '运行命令中',
  running_tool: '调用工具中',
  editing_files: '修改文件中',
  responding: '生成回复中',
  completed: '已完成',
  cancelled: '已中止',
  failed: '已失败',
  interrupted: '已中断',
};

function phaseZh(phase) {
  return PHASE_ZH[phase] || phase || '准备中';
}

function formatClock(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  const now = new Date();
  const sameDay = d.getFullYear() === now.getFullYear()
    && d.getMonth() === now.getMonth()
    && d.getDate() === now.getDate();
  const time = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return sameDay ? time : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${time}`;
}

function formatRelativeTime(value) {
  const ms = typeof value === 'number' ? value : Date.parse(value);
  if (!Number.isFinite(ms) || ms <= 0) return '';
  const diff = Math.max(0, Date.now() - ms);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return '刚刚';
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr} 小时前`;
  return `${Math.floor(hr / 24)} 天前`;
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
    let onKeyDown = null;
    const finish = (ok) => {
      if (settled) return;
      settled = true;
      if (onKeyDown) document.removeEventListener?.('keydown', onKeyDown, true);
      if (dialog) {
        try { dialog.close?.(); } catch {}
        dialog.remove?.();
      }
      const slot = document.getElementById('confirm-slot');
      if (slot) slot.innerHTML = '';
      inlineConfirmCleanup = null;
      resolve(Boolean(ok));
    };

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
          if (typeof setTimeout === 'function') setTimeout(() => dialog.querySelector?.('[data-confirm-cancel]')?.focus?.(), 0);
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
      onKeyDown = (e) => {
        if (e.key === 'Escape') {
          e.preventDefault();
          finish(false);
        }
      };
      document.addEventListener?.('keydown', onKeyDown, true);
      inlineConfirmCleanup = () => finish(false);
      if (typeof setTimeout === 'function') setTimeout(() => document.getElementById('inline-confirm-cancel')?.focus?.(), 0);
      return;
    }

    if (typeof window.confirm === 'function') finish(window.confirm(`${title}\n\n${message}`));
    else finish(false);
  });
}

async function api(path, { method = 'GET', body } = {}) {
  const sidecar = window.sidecar;
  const fetchFn = sidecar?.fetch ? sidecar.fetch.bind(sidecar) : window.fetch.bind(window);
  const headers = {};
  if (body !== undefined) headers['Content-Type'] = 'application/json';
  const res = await fetchFn(path, {
    method,
    headers,
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { statusCode: res.status });
  return data;
}

async function updateAccessApi(accessPayload) {
  try {
    return await api('/api/access', { method: 'POST', body: accessPayload });
  } catch (err) {
    if (!accessPayload.pendingNewConversation && !accessPayload.claimPendingNew && String(err?.message || '').includes('404')) {
      return api('/api/settings', { method: 'POST', body: { access: accessPayload } });
    }
    throw err;
  }
}

async function copyText(text) {
  try {
    await navigator.clipboard.writeText(String(text || ''));
    showToast('已复制到剪贴板');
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
  const host = hostThemeMode();
  const preference = pendingTheme ?? state.settings?.uiTheme ?? 'auto';
  const mode = preference === 'auto' ? host : preference;
  const root = document.documentElement;
  root?.setAttribute?.('data-cb-theme', mode);
  root?.setAttribute?.('data-cb-host-palette', String(mode === host));
}

window.addEventListener?.('message', (event) => {
  if (event.data?.type === 'theme-change') {
    setTimeout(applyTheme, 0);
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
        <button type="button" class="connection" id="top-sub" title="重试后台连接">连接中</button>
        <button type="button" class="icon-btn" id="btn-test-conn" title="测试连接" aria-label="测试连接" aria-busy="false">${lineIcon('bolt')}</button>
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
  window.addEventListener?.('scroll', handleScroll, { passive: true });
  window.addEventListener?.('resize', updateScrollButtons, { passive: true });
  rootEl.addEventListener?.('scroll', handleScroll, { capture: true, passive: true });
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

  const retryPoll = () => {
    pollFailureCount = 0;
    updateTopSub();
    void pollState(true);
  };
  document.getElementById('top-sub')?.addEventListener('click', retryPoll);
  document.getElementById('btn-test-conn')?.addEventListener('click', testPanelConnection);

  document.getElementById('btn-toggle-capsule')?.addEventListener('click', toggleCapsule);
  document.getElementById('btn-refresh-top')?.addEventListener('click', refreshPanelQuota);
}

function isDefaultCapsuleVisible(settings) {
  return settings?.enableWindowOverlay !== false && settings?.capsuleDockMode !== 'sidebar';
}

function isCurrentConvCapsuleVisible(cid) {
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
    : (hidden ? '将新对话和新窗口的悬浮胶囊设为默认显示' : '将新对话和新窗口的悬浮胶囊设为默认隐藏'));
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
  return saveDefaultCapsuleVisibility(capsuleVisible);
}

function saveDefaultCapsuleVisibility(enableWindowOverlay) {
  const settings = { enableWindowOverlay };
  if (enableWindowOverlay && state.settings?.capsuleDockMode === 'sidebar') settings.capsuleDockMode = 'dual';
  return saveCapsuleSettings({ settings }, enableWindowOverlay ? '新对话的悬浮胶囊已设为默认显示' : '新对话的悬浮胶囊已设为默认隐藏');
}

async function saveCapsuleSettings(body, message) {
  if (savingCapsuleSettings) return;
  savingCapsuleSettings = true;
  updateCapsuleToggleButton();
  const dock = document.getElementById('set-dock');
  if (dock) dock.disabled = true;
  try {
    const result = await api('/api/settings', { method: 'POST', body });
    if (body.conversationId) {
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
    showToast(message);
  } catch (err) {
    showToast(`保存悬浮胶囊设置失败：${err.message}`);
  } finally {
    savingCapsuleSettings = false;
    updateCapsuleToggleButton();
    const current = document.getElementById('set-dock');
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
  const request = { method: 'POST', body: { conversationId: cid || undefined } };
  button.disabled = true;
  button.setAttribute('aria-busy', 'true');
  button.classList.remove('is-ok', 'is-err');
  button.classList.add('is-testing');
  try {
    let result;
    try {
      result = await api('/api/test-connection', request);
    } catch (err) {
      const status = err?.statusCode ?? err?.status;
      if (status !== 404 && (status != null || !/\b404\b/.test(err?.message || ''))) throw err;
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
  const refreshHistory = tab === 'history' || activeTab === 'history';
  if (tab !== activeTab) {
    followBottom = false;
    lastScrollTops.delete(pageScroller());
  }
  activeTab = tab;
  closeInlineConfirm();
  for (const btn of document.querySelectorAll?.('.tab-btn') || []) {
    const selected = btn.getAttribute('data-tab') === tab;
    toggleClass(btn, 'active', selected);
    btn.setAttribute?.('aria-selected', String(selected));
    btn.setAttribute?.('tabindex', selected ? '0' : '-1');
  }
  const panel = document.getElementById('tab-content');
  panel?.setAttribute?.('aria-labelledby', `tab-${tab}`);
  lastDynamicSig = '';
  renderActiveTab(true);
  updateScrollButtons();
  if (refreshHistory) void pollState(true);
}

function currentAccess(cid) {
  if (!cid) return getDraftAccessOverride(getCurrentDraftKey()) ?? Boolean(state.settings?.defaultCodexEnabled);
  if (newAccessClaim?.cid === cid) return newAccessClaim.enabled;
  if (state.codexAccess?.conversationId === cid) return state.codexAccess.enabled;
  return state.conversationStates?.[cid]?.enabled ?? state.settings?.defaultCodexEnabled;
}

function getDraftAccessOverride(draftKey) {
  return state.pendingNewAccess?.[draftKey]?.enabled ?? state.pendingNewAccess?.default?.enabled;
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
  const draftKey = getCurrentDraftKey();
  pendingAccessWrites.add(key);
  updateAccessBanner();
  try {
    const write = updateAccessApi(cid ? { conversationId: cid, enabled } : {
      pendingNewConversation: true, enabled, draftKey, workspacePath: cachedWorkspacePath || undefined,
    });
    if (!cid) pendingDraftWrite = { draftKey, enabled, write };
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
  const interrupted = pollFailureCount >= 2;
  const connected = Boolean(getHealthState().connected);
  el.textContent = interrupted ? '轮询中断 · 重试' : connected ? '已连接' : '按需连接';
  toggleClass(el, 'is-disconnected', interrupted);
  toggleClass(el, 'is-connected', connected && !interrupted);
}

const sandboxChoices = [
  ['read-only', '只读'],
  ['workspace-write', '工作区'],
  ['danger-full-access', '完全放行'],
];

function modelOptions(selected) {
  const models = (state.models || []).filter((m) => m.id !== AGENT_AUTO);
  if (selected && selected !== AGENT_AUTO && !models.some((m) => m.id === selected)) models.push({ id: selected });
  const auto = `<option value="${AGENT_AUTO}"${selected === AGENT_AUTO ? ' selected' : ''}>由 Gemini 智能选择（按任务匹配模型）</option>`;
  return auto + models.map((m) => `<option value="${esc(m.id)}" ${m.id === selected ? 'selected' : ''}>${esc(m.displayName || m.id)}${m.contextWindow ? ` (${Math.round(m.contextWindow / 1000)}k)` : ''}</option>`).join('');
}

function effortOptions(model, selected) {
  const meta = model === AGENT_AUTO ? null : state.models?.find((m) => m.id === model);
  const supported = meta?.supportedReasoningEfforts?.filter((effort) => effort !== AGENT_AUTO);
  const efforts = new Set(supported?.length ? supported : ['low', 'medium', 'high', 'xhigh', 'max', 'ultra']);
  if (selected && selected !== AGENT_AUTO) efforts.add(selected);
  const auto = `<option value="${AGENT_AUTO}"${selected === AGENT_AUTO ? ' selected' : ''}>由 Gemini 智能选择（按难度调档 · 最高 max）</option>`;
  return auto + [...efforts].map((ef) => `<option value="${esc(ef)}" ${ef === selected ? 'selected' : ''}>${esc(ef)}${meta?.defaultReasoningEffort === ef ? ' (模型默认)' : ''}</option>`).join('');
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
  const cid = getCurrentConvId();
  refreshingQuota = true;
  updateQuotaRefreshButton();
  try {
    const res = await api('/api/refresh', { method: 'POST', body: { conversationId: cid || undefined } });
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
    updateQuotaRefreshButton();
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

function formatTps(tps) {
  return `${tps.toFixed(1)} tok/s`;
}

function deriveJobSpeed(job) {
  const speed = job.speed;
  const firstResponse = speed?.ttftMs != null ? `首响 ${fmtDur(speed.ttftMs)}` : '';
  const title = [
    speed?.outputTokens > 0 ? `输出 ${speed.outputTokens} tok` : '',
    speed?.llmDurationMs > 0 ? `推理耗时 ${fmtDur(speed.llmDurationMs)}` : '',
    firstResponse,
  ].filter(Boolean).join(' · ');

  if (job.status === 'running') {
    const lastTps = speed?.currentTps || speed?.avgTps;
    if (job.phase === 'running_command' || job.phase === 'running_tool') {
      const waiting = job.phase === 'running_command' ? '命令执行中' : '工具执行中';
      return lastTps > 0
        ? { tps: lastTps, sub: `上轮实测 · ${waiting}`, title }
        : { text: waiting, title };
    }

    const streaming = speed?.streamTps > 0;
    const tps = streaming ? speed.streamTps : lastTps;
    if (!(tps > 0)) return { text: '测速中…', sub: '等待首轮推理返回', title };
    const stats = speed.samples > 1
      ? `均速 ${speed.avgTps.toFixed(1)} · 峰值 ${speed.peakTps.toFixed(1)}`
      : firstResponse;
    const label = streaming ? (speed.estimated ? '实时估算' : '实时') : '上轮实测';
    return { tps, sub: [label, stats].filter(Boolean).join(' · '), title };
  }

  if (speed?.avgTps > 0) {
    return { tps: speed.avgTps, sub: `均速 · 峰值 ${formatTps(speed.peakTps || speed.avgTps)}`, title };
  }

  const outputTokens = Number(job.tokenUsage?.outputTokens);
  if (speed || !Number.isFinite(outputTokens) || outputTokens <= 0) return null;
  const finishedMs = Date.parse(job.finishedAt);
  let lastToolMs = -Infinity;
  if (Number.isFinite(finishedMs) && Array.isArray(job.steps)) {
    const toolKinds = new Set(['command', 'file', 'tool', 'commandExecution', 'fileChange', 'mcpToolCall', 'webSearch']);
    for (const step of job.steps) {
      if (step?.status === 'running' || !toolKinds.has(step?.kind)) continue;
      const ms = Date.parse(step.ts);
      if (ms <= finishedMs && ms > lastToolMs) lastToolMs = ms;
    }
  }
  const tailMs = finishedMs - lastToolMs;
  if (Number.isFinite(tailMs) && tailMs >= 500) {
    return {
      tps: outputTokens * 1000 / tailMs,
      sub: `末轮实测 · ${outputTokens} tok`,
      title: '按最后一个工具步骤至任务完成的耗时估算',
    };
  }
  if (job.durationMs >= 500) {
    return { tps: outputTokens * 1000 / job.durationMs, sub: `平均产出 · ${outputTokens} tok` };
  }
  return null;
}

function renderInlineMarkdown(text) {
  const codeSpans = [];
  let html = esc(text).replace(/`([^`\n]+)`/g, (_match, code) => {
    codeSpans.push(`<code>${code}</code>`);
    return `\u0000MDCODE${codeSpans.length - 1}\u0000`;
  });
  html = html.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
  return html.replace(/\u0000MDCODE(\d+)\u0000/g, (_match, index) => codeSpans[Number(index)] || '');
}

function looksLikeMarkdown(text) {
  return /(^|\n)\s{0,3}(#{1,4}\s+|[-*+]\s+|\d+\.\s+|```)/
    .test(text) || /\*\*[^*\n]+\*\*/.test(text) || /`[^`\n]+`/.test(text);
}

function renderMarkdown(text) {
  const lines = String(text || '').replace(/\r\n?/g, '\n').split('\n');
  const out = [];
  const isBlockStart = (line) => /^\s{0,3}(#{1,4}\s+|[-*+]\s+|\d+\.\s+|```)/.test(line);
  for (let i = 0; i < lines.length;) {
    const line = lines[i];
    if (!line.trim()) {
      i++;
      continue;
    }
    const fence = line.match(/^\s*```([\w+-]*)\s*$/);
    if (fence) {
      const language = fence[1] || 'code';
      const code = [];
      i++;
      while (i < lines.length && !/^\s*```\s*$/.test(lines[i])) code.push(lines[i++]);
      if (i < lines.length) i++;
      const raw = code.join('\n');
      out.push(`
        <div class="md-code-block">
          <div class="md-code-head">
            <span>${esc(language)}</span>
            <button type="button" class="btn md-copy-code" data-copy-code="${esc(JSON.stringify(raw))}">复制代码</button>
          </div>
          <pre class="md-code"><code>${esc(raw)}</code></pre>
        </div>`);
      continue;
    }
    const heading = line.match(/^\s{0,3}(#{1,4})\s+(.+)$/);
    if (heading) {
      const level = heading[1].length;
      out.push(`<h${level}>${renderInlineMarkdown(heading[2])}</h${level}>`);
      i++;
      continue;
    }
    const listItem = line.match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
    if (listItem) {
      const ordered = /^\d+\./.test(listItem[1]);
      const tag = ordered ? 'ol' : 'ul';
      const items = [];
      while (i < lines.length) {
        const match = lines[i].match(/^\s*([-*+]|\d+\.)\s+(.+)$/);
        if (!match || /^\d+\./.test(match[1]) !== ordered) break;
        items.push(`<li>${renderInlineMarkdown(match[2])}</li>`);
        i++;
      }
      out.push(`<${tag}>${items.join('')}</${tag}>`);
      continue;
    }
    const paragraph = [line];
    i++;
    while (i < lines.length && lines[i].trim() && !isBlockStart(lines[i])) paragraph.push(lines[i++]);
    out.push(`<p>${paragraph.map(renderInlineMarkdown).join('<br>')}</p>`);
  }
  return out.join('\n');
}

function renderReplyViewHtml(job, replyText) {
  const mode = replyViewPrefs.get(job.jobId) || 'rendered';
  const rendered = mode !== 'raw' && looksLikeMarkdown(replyText);
  const content = rendered ? renderMarkdown(replyText) : esc(replyText);
  return `<div class="pre-box ${rendered ? 'reply-markdown' : ''}" data-scroll-key="reply-pre:${esc(job.jobId)}">${content}</div>`;
}

function splitUnifiedDiff(diffText) {
  const lines = String(diffText || '').replace(/\r\n?/g, '\n').split('\n');
  const files = [];
  let current = null;
  for (const line of lines) {
    if (line.startsWith('diff --git ')) {
      const match = line.match(/^diff --git a\/(.+?) b\/(.+)$/);
      current = { name: match?.[2] || match?.[1] || '变更文件', header: line, lines: [], firstHunk: -1 };
      files.push(current);
      continue;
    }
    if (!current) {
      current = { name: '变更详情', header: '', lines: [], firstHunk: -1 };
      files.push(current);
    }
    if (current.firstHunk < 0) {
      const plus = line.match(/^\+\+\+ b\/(.+)$/);
      if (plus) current.name = plus[1];
      if (line.startsWith('@@')) current.firstHunk = current.lines.length;
    }
    current.lines.push(line);
  }
  return files.filter((file) => file.lines.length || file.header);
}

function renderDiffHtml(job) {
  const diffText = String(job.diffText || '');
  if (!diffText) {
    const summary = (job.changedFiles || []).map((f) => `${f.status || 'M'} ${f.path}`).join('\n');
    return `<div class="diff-source">工作区变更摘要${job.diffSource === 'git' ? ' · Git' : ''}</div>
      <pre class="pre-box" style="max-height:180px;margin:0;" data-scroll-key="diff-pre:${esc(job.jobId)}">${esc(summary + (job.diffStat ? `\n\n${job.diffStat}` : ''))}</pre>`;
  }
  const files = splitUnifiedDiff(diffText);
  const sourceLabel = job.diffSource === 'git' ? 'Git 工作区' : job.diffSource === 'turn' ? '本轮执行' : '变更';
  return `
    <div class="diff-toolbar">
      <span class="diff-source">${esc(sourceLabel)} Diff · ${files.length} 个文件</span>
      <button type="button" class="btn" data-copy-diff-all="1">复制整段 Diff</button>
    </div>
    ${diffText.length >= 64000 ? '<div class="diff-truncated">Diff 已按 64KB 上限截断，后续内容可能未显示。</div>' : ''}
    <div class="diff-files">
      ${files.map((file, index) => `
        <div class="diff-file">
          <div class="diff-file-head">
            <strong title="${esc(file.name)}">${esc(file.name)}</strong>
            <button type="button" class="btn" data-copy-diff-index="${index}">复制文件 Diff</button>
          </div>
          <div class="diff-body">
            ${file.lines.map((line, index) => {
              const inHunk = file.firstHunk >= 0 && index > file.firstHunk;
              const cls = line.startsWith('@@') ? 'diff-hunk' : inHunk && line.startsWith('+') ? 'diff-add' : inHunk && line.startsWith('-') ? 'diff-del' : line.startsWith('\\') ? 'diff-meta' : '';
              return `<div class="diff-line ${cls}">${esc(line || ' ')}</div>`;
            }).join('')}
          </div>
        </div>`).join('')}
    </div>`;
}

function renderJobPlanHtml(job) {
  const raw = job?.plan;
  const steps = Array.isArray(raw) ? raw : Array.isArray(raw?.steps) ? raw.steps : Array.isArray(raw?.items) ? raw.items : [];
  if (!steps.length) return '';
  const items = steps.map((step, index) => {
    const text = typeof step === 'string' ? step : step?.text || step?.label || step?.title || step?.step || `步骤 ${index + 1}`;
    const status = String(typeof step === 'object' ? step?.status || step?.state || '' : '').toLowerCase();
    const done = ['done', 'completed', 'complete', 'finished', 'success'].includes(status);
    const current = ['in_progress', 'in-progress', 'running', 'active', 'current'].includes(status);
    return `<li class="plan-step ${done ? 'is-done' : current ? 'is-current' : ''}"><span class="plan-mark" role="img" aria-label="${done ? '已完成' : current ? '进行中' : '待执行'}">${done ? '✓' : current ? '●' : '○'}</span><span>${esc(text)}</span></li>`;
  }).join('');
  return `<div class="job-plan"><div class="job-plan-title">执行计划</div><ol class="plan-list">${items}</ol></div>`;
}

function renderJobInspectorHtml(job, emptyMessage) {
  if (!job) {
    return `<section class="empty-state">${lineIcon('message')}<span>${esc(emptyMessage)}</span></section>`;
  }

  const badgeCls = job.status === 'running' ? 'run' : job.status === 'completed' ? 'ok' : 'fail';
  const statusZh = job.status === 'running' ? '执行中' : job.status === 'completed' ? '已完成' : job.status === 'cancelled' ? '已中止' : '失败';
  const phaseZh = PHASE_ZH[job.phase] || job.phase || statusZh;
  const replyText = job.responseText || job.liveText || (job.error ? '（任务异常中断，未产生完整回复）' : '等待 Codex 响应...');
  const tu = job.tokenUsage;
  const inputTokens = tu?.inputTokens ?? 0;
  const cachedInputTokens = tu?.cachedInputTokens ?? 0;
  const cachePercent = inputTokens > 0 ? Math.min(100, Math.max(0, (cachedInputTokens / inputTokens) * 100)) : 0;
  const cachePercentText = cachePercent.toFixed(1).replace(/\.0$/, '');
  const promptText = job.prompt || job.promptPreview || '';
  const promptOneLine = promptText.replace(/\s+/g, ' ').trim();
  const promptPreview = promptOneLine.length > 72 ? `${promptOneLine.slice(0, 69)}...` : promptOneLine;

  const unwrapCmd = (raw) => {
    let s = String(raw || '').trim();
    const psMatch = s.match(/^(?:"[^"]*?(?:powershell|pwsh)(?:\.exe)?"|(?:powershell|pwsh)(?:\.exe)?)\s+(?:-[A-Za-z]+\s+)*-(?:Command|c)\s+([\s\S]+)$/i);
    if (psMatch) {
      s = psMatch[1].trim();
      if ((s.startsWith("'") && s.endsWith("'")) || (s.startsWith('"') && s.endsWith('"'))) {
        s = s.slice(1, -1).trim();
      }
    }
    return s;
  };

  const describeCommandZh = (rawCmd, output = '', origLabel = '') => {
    const clean = unwrapCmd(rawCmd);
    const out = String(output || '');
    const combined = `${clean}\n${out}`;
    if (/node\s+--test/i.test(clean)) {
      const f = clean.match(/([A-Za-z0-9_.-]+\.test\.m?js)/i)?.[1];
      const passM = out.match(/pass\s+(\d+)/i);
      const failM = out.match(/fail\s+(\d+)/i);
      const resTxt = passM ? `（通过 ${passM[1]} 项${failM && Number(failM[1]) > 0 ? `，失败 ${failM[1]} 项` : ''}）` : '';
      return `运行自动化单元测试${f ? `：${f}` : ''}${resTxt}`;
    }
    if (/node\s+--check/i.test(clean)) {
      const files = Array.from(clean.matchAll(/([A-Za-z0-9_.-]+\.(?:m?js|cjs))/gi)).map((m) => m[1]);
      return `检查脚本语法是否有错${files.length ? `（${files.slice(0, 2).join('、')}）` : ''}`;
    }
    if (/\brg\b|Select-String|grep\b/i.test(clean)) {
      const pat = clean.match(/(?:-n\s+|rg\s+)(?:-e\s+)?['"]([^'"]{1,36})['"]/)?.[1];
      return `在项目代码里搜索定位${pat ? `：${pat}` : '关键函数/位置'}`;
    }
    if (/Get-Content/i.test(clean)) {
      const p = clean.match(/-?(?:Literal)?Path\s+['"]?([^'"\s]+)/i)?.[1];
      const fname = p ? p.split(/[\\/]/).pop() : '';
      return `读取代码文件详情${fname ? `：${fname}` : ''}`;
    }
    if (/git\s+(status|diff|log|show)/i.test(clean)) {
      return '检查仓库当前的改动文件清单';
    }
    if (/model-sel|effort-sel|native Windows dropdown|showPicker/i.test(combined)) {
      return '在主窗口实机测试「悬浮胶囊下拉菜单」是否会自己关闭';
    }
    if (/toggle-aux-sidebar|side-panel-new-tab|plugins-submenu-item|Sidebar fixture|Menu click opened/i.test(combined)) {
      return '在主窗口实机测试点击「打开右侧栏」能否直接进 Codex Bridge';
    }
    if (/Popover regression|renderPopover|detailPreservesSteer/i.test(combined)) {
      return '回归测试悬浮胶囊小窗防重绘与输入保护逻辑';
    }
    if (/pending:.*\/api\/job|detailRendered/i.test(combined)) {
      return '测试延迟加载任务详情时的界面稳定性';
    }
    if (/Sidecar/i.test(combined)) {
      return '检测右侧栏页面连接与显示状态';
    }
    if (/DevToolsActivePort|Runtime\.evaluate/i.test(combined)) {
      return '连接调试端口检查 Antigravity 主窗口实时状态';
    }
    if (/Get-Process\s+Antigravity/i.test(clean)) {
      return '检查运行中的 Antigravity 主进程与窗口句柄';
    }
    if (origLabel && !/^(Run cmd|Done cmd|正在运行|运行命令)/i.test(origLabel)) {
      return origLabel;
    }
    const cleanLines = clean.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    const first = cleanLines.find((l) => !/^["']?@['"]?$/.test(l)) || cleanLines[0] || clean;
    return `执行本地命令 · ${first.length > 72 ? `${first.slice(0, 69)}...` : first}`;
  };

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
    const timeStr = esc((s.ts || '').slice(11, 19));
    let label = String(s.label || '');
    let cmd = String(s.command || '');
    const detail = String(s.detail || '');

    if (kind === 'command') {
      if (!cmd && /^(Run cmd|Done cmd):\s*/i.test(label)) {
        cmd = label.replace(/^(Run cmd|Done cmd):\s*/i, '');
      }
      const zhSummary = describeCommandZh(cmd, detail, label);
      label = s.status === 'running' ? `正在${zhSummary}` : zhSummary;
      cmdCount++;
      flushEmptyReason();
      const detKey = `step:${job.jobId}:${stepKey}`;
      const statusBadge = s.status === 'failed'
        ? `<span class="badge fail">${s.exitCode !== null && s.exitCode !== undefined ? `exit ${s.exitCode}` : '失败'}</span>`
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
        textBody = `Codex 输出了一段阶段性进展汇报（共 ${legacyDraftM[1]} 字符；旧版任务未分步记录这段文字，完整过程实况与最终总结请直接看最下方的「Codex 最终回复」）`;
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
      if (!detail.trim() && /Completed reasoning step|完成一轮推理思考/.test(label)) {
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
  const diffKey = `diff:${job.jobId}`;
  const summaryStats = [
    cmdCount > 0 ? `命令 ${cmdCount} 次` : '',
    fileCount > 0 ? `改文件 ${fileCount} 次` : '',
    msgCount > 0 ? `过程说明 ${msgCount} 条` : '',
  ].filter(Boolean).join(' · ') || `${rawSteps.length} 条记录`;

  const badgeText = statusZh === phaseZh ? statusZh : `${statusZh} · ${phaseZh}`;
  const speed = deriveJobSpeed(job);
  const elapsed = fmtDur(job.durationMs);
  const elapsedHtml = job.status === 'running'
    ? `<span data-live-dur="${esc(job.jobId)}" data-base-dur="${Number(job.durationMs) || 0}">${elapsed}</span>`
    : elapsed;
  return `
    <section class="card">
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
            <button type="button" class="btn ghost" id="btn-inspector-bottom" title="一键下滑到最新执行步骤与最终回复">↓ 到底部</button>
            ${job.status === 'running' ? `<button type="button" class="btn btn-danger" id="btn-job-cancel" data-id="${esc(job.jobId)}" ${cancelPending.has(job.jobId) ? 'disabled' : ''}>${cancelPending.has(job.jobId) ? '中止中…' : '中止任务'}</button>` : ''}
          </div>
        </div>
        ${speed ? `
          <div class="inspector-speed${job.status === 'running' ? ' is-live' : ''}"${speed.title ? ` title="${esc(speed.title)}"` : ''}>
            <div class="speed-main">${speed.tps != null ? `${speed.tps.toFixed(1)} <span class="speed-unit">tok/s</span>` : esc(speed.text)}</div>
            ${speed.sub ? `<div class="speed-sub">${esc(speed.sub)}</div>` : ''}
          </div>` : ''}
      </div>

      ${job.error ? `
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
        ${tu ? `
          · Tokens: 输入 ${esc(inputTokens)}
          <span title="缓存命中 ${esc(cachedInputTokens)} / ${esc(inputTokens)}">(缓存 ${cachePercentText}%)</span>
          / 输出 ${esc(tu.outputTokens)} (思考 ${esc(tu.reasoningOutputTokens)})
        ` : ''}
      </div>

      ${job.status === 'running' ? `
        <div class="row steer-row">
          <textarea id="wb-steer-input" rows="1" aria-label="追加纠偏指令" placeholder="追加纠偏指令…" title="Enter 发送，Shift+Enter 换行">${esc(steerDrafts.get(job.jobId) || '')}</textarea>
          <button type="button" class="btn btn-primary" id="wb-steer-send" data-id="${esc(job.jobId)}" ${steerPending.has(job.jobId) ? 'disabled' : ''} aria-busy="${steerPending.has(job.jobId)}">${steerPending.has(job.jobId) ? '发送中…' : '发送纠偏'}</button>
        </div>
      ` : ''}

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

      ${renderJobPlanHtml(job)}

      ${timelineBlocks.length > 0 ? `
        <details class="tl-acc" data-detail-key="${esc(timelineKey)}" ${isDetailOpen(timelineKey, true) ? 'open' : ''}>
          <summary>
            <div class="row">
              <span class="tl-dot ${job.status === 'running' ? 'running' : job.status === 'completed' ? '' : 'failed'}"></span>
              <span>${job.status === 'running' ? `正在执行 · ${esc(phaseZh)} ${elapsedHtml}` : `执行过程与命令摘要 · ${elapsed}`}</span>
              <span class="muted">${esc(summaryStats)}</span>
            </div>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            <div class="tl-list">
              ${timelineBlocks.join('')}
              ${job.status === 'running' && job.liveText ? `
                <div class="tl-msg">
                  <div class="tl-msg-head"><span>${lineIcon('message')} Codex 实时输出中...</span></div>
                  <div class="tl-msg-body">${esc(job.liveText)}</div>
                </div>
              ` : ''}
            </div>
          </div>
        </details>
      ` : ''}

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

      ${(job.diffText || (job.changedFiles && job.changedFiles.length) || job.diffStat) ? `
        <details class="tl-acc" data-detail-key="${esc(diffKey)}" ${isDetailOpen(diffKey, true) ? 'open' : ''}>
          <summary>
            <span>${lineIcon('folder')} ${job.diffText ? `文件改动 Diff (${splitUnifiedDiff(job.diffText).length} 个文件)` : `工作区变更摘要 (${(job.changedFiles || []).length} 个文件)`}</span>
            <span class="tl-chevron">›</span>
          </summary>
          <div class="tl-acc-body">
            ${renderDiffHtml(job)}
          </div>
        </details>
      ` : ''}

      <div>
        <div class="row reply-head">
          <div class="card-title">Codex 最终回复 (${replyText.length} 字)</div>
          <button type="button" class="btn reply-view-toggle" id="btn-reply-view" aria-pressed="${(replyViewPrefs.get(job.jobId) || 'rendered') === 'raw'}">${(replyViewPrefs.get(job.jobId) || 'rendered') === 'raw' ? '渲染视图' : '原始文本'}</button>
        </div>
        ${renderReplyViewHtml(job, replyText)}
      </div>
      <div class="inspector-foot">
        <button type="button" class="btn ghost" id="btn-inspector-top" title="一键回到当前任务卡片与面板顶部">↑ 到顶部</button>
      </div>
    </section>
  `;
}

async function syncToml(cid) {
  try {
    const res = await api('/api/sync-config', { method: 'POST', body: { conversationId: cid || undefined } });
    if (res.configDefaults) state.configDefaults = res.configDefaults;
    if (res.synced) showToast('已将具体配置同步到 ~/.codex/config.toml');
    else if (res.reason === 'no_concrete_model_or_effort') showToast('智能选择模式仅保存在插件内，无需写入 config.toml');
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
  document.getElementById('btn-inspector-bottom')?.addEventListener?.('click', scrollToBottom);
  document.getElementById('btn-inspector-top')?.addEventListener?.('click', scrollToTop);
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
  for (const button of document.querySelectorAll?.('[data-copy-diff-all]') || []) {
    button.addEventListener?.('click', () => void copyText(job?.diffText || ''));
  }
  const diffFiles = splitUnifiedDiff(job?.diffText || '');
  for (const button of document.querySelectorAll?.('[data-copy-diff-index]') || []) {
    button.addEventListener?.('click', () => {
      const file = diffFiles[Number(button.getAttribute('data-copy-diff-index'))];
      if (!file) return;
      const diff = (file.header ? [file.header, ...file.lines] : file.lines).join('\n');
      void copyText(diff.endsWith('\n') ? diff : `${diff}\n`);
    });
  }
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
      await pollState(true);
    }
  });
  const steerInp = document.getElementById('wb-steer-input');
  steerInp?.addEventListener('input', (e) => {
    if (job?.jobId) steerDrafts.set(job.jobId, e.target.value);
  });
  const sendSteer = async () => {
    const id = job?.jobId;
    const txt = String(steerDrafts.get(id) || '').trim();
    if (!id || !txt || steerPending.has(id)) return;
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
      steerDrafts.delete(id);
      showToast('纠偏指令已注入当前轮次');
    } catch (err) {
      showToast(`纠偏失败: ${err.message}`);
    } finally {
      steerPending.delete(id);
      const current = document.getElementById('wb-steer-send');
      if (current) {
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

async function loadInspectorDetail(jobId, key) {
  try {
    const { job } = await api(`/api/job?id=${encodeURIComponent(jobId)}`);
    if (detailRequestKey !== key) return;
    inspectorDetail = job;
    lastInspectorSig = '';
    if (activeTab === 'monitor' || activeTab === 'history') renderActiveTab();
  } catch {
    if (detailRequestKey === key) detailRequestKey = null;
  }
}

function renderInspector(slotId, record, force, emptyMessage) {
  const key = record ? JSON.stringify([record.jobId, record.conversationId, record.status, record.updatedAt]) : '';
  if (key !== detailRequestKey) {
    detailRequestKey = key;
    if (inspectorDetail?.jobId !== record?.jobId) inspectorDetail = null;
    if (record) void loadInspectorDetail(record.jobId, key);
  }
  const sig = JSON.stringify([key, record?.durationMs, record?.phase, record?.speed, record?.tokenUsage]);
  if (!force && sig === lastInspectorSig) return;
  const hasDetail = record && inspectorDetail?.jobId === record.jobId
    && inspectorDetail.conversationId === record.conversationId && inspectorDetail.status === record.status;
  const job = hasDetail ? { ...record, ...inspectorDetail, durationMs: record.durationMs } : record;
  if (hasDetail && record.status === 'running') {
    job.phase = record.phase;
    job.speed = record.speed;
    job.tokenUsage = record.tokenUsage;
  }
  if (patchSlotHtml(document.getElementById(slotId), renderJobInspectorHtml(job, emptyMessage), () => bindInspectorEvents(job))) {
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

function historyClearMeta(currentOnly) {
  const cid = getCurrentConvId();
  const groups = (state.conversationGroups || []).filter((g) => !currentOnly || g.conversationId === cid);
  const archivedCount = groups.reduce((total, g) => total + (Number(g.historyCount) || 0), 0);
  const filtered = Boolean(historySearch || historyModel);
  const target = currentOnly ? currentConversationLabel() : '全部对话';
  const countText = archivedCount > 0
    ? `${filtered ? '当前筛选显示' : '预计清理'} ${archivedCount} 条归档记录`
    : '当前范围暂无归档记录';
  const filterNotice = filtered ? '。当前搜索/模型筛选只影响显示；确认后将清空该作用范围内的全部归档记录，不仅是筛选结果' : '';
  return {
    title: currentOnly ? '清空当前对话历史？' : '清空全部对话历史？',
    message: `作用对象：${target}。${countText}${filterNotice}。运行中的任务不会受影响。`,
  };
}

function renderHistoryCard(row) {
  const badge = row.status === 'running' ? 'run' : row.status === 'completed' ? 'ok' : 'fail';
  const time = formatClock(row.finishedAt || row.updatedAt || row.createdAt);
  const changed = Number(row.changedFileCount ?? row.changedFiles?.length ?? 0);
  const tps = Number(row.speed?.avgTps || 0);
  const error = String(row.errorPreview || '').replace(/\s+/g, ' ').trim();
  const clues = [
    changed > 0 ? `改 ${changed} 文件` : '',
    tps > 0 ? `${tps.toFixed(1)} tok/s` : '',
    error ? `错误：${error.length > 48 ? `${error.slice(0, 45)}...` : error}` : '',
  ].filter(Boolean).join(' · ');
  return `
    <button type="button" class="list-item ${row.jobId === manualSelectedJobId ? 'selected' : ''}" data-hist-id="${esc(row.jobId)}">
      <span class="row row-between">
        <span><strong>${esc(row.model || 'default')}</strong> · <span class="muted">${esc(row.reasoningEffort || '')}</span></span>
        <span class="badge ${badge}">${esc(row.status)} · ${fmtDur(row.durationMs)}</span>
      </span>
      <span class="muted truncate">${esc(row.promptPreview || '')}</span>
      <span class="history-meta">${time ? `<span>${esc(time)}</span>` : ''}${clues ? `<span>${esc(clues)}</span>` : ''}</span>
    </button>`;
}

function renderHistoryGroups(groups, currentCid) {
  const priority = (cid) => cid === currentCid ? 0 : cid === '__unassigned__' ? 2 : 1;
  return [...groups].sort((a, b) => priority(a.conversationId) - priority(b.conversationId) || b.updatedAt - a.updatedAt)
    .map(({ conversationId: cid, state: conv, activeJobs, history, historyCount }, idx) => {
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
          <div class="conv-group-body">${calls.map(renderHistoryCard).join('') || '<span class="muted">暂无调用记录</span>'}</div>
        </details>`;
    }).join('');
}

function updateTimeoutDirtyHint() {
  const hint = document.getElementById('timeout-dirty-hint');
  if (!hint) return;
  const dirty = ['set-wait', 'set-idle', 'set-max'].some((id) => timeoutDrafts.has(id));
  hint.hidden = !dirty;
  hint.textContent = dirty ? '有未保存修改' : '';
}

function renderActiveTab(force = false) {
  const container = document.getElementById('tab-content');
  if (!container) return;
  const cid = getCurrentConvId();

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
      cid, conv: state.conversationState, effective: state.effectiveDefaults,
      settings: state.settings,
      models: state.models,
      configDefaults: state.configDefaults,
    });
    if (force || ctrlSig !== lastControlSig) {
      const ctrlSlot = document.getElementById('mon-control-slot');
      if (!isSelectBusyInside(ctrlSlot)) {
        lastControlSig = ctrlSig;
        patchSlotHtml(ctrlSlot, cid ? renderControlBarHtml(cid) : '', cid ? () => bindControlBarEvents(cid) : undefined);
      }
    }

    const current = cid && state.conversationId === cid;
    const myActiveList = current ? state.conversationActiveJobs || [] : [];
    const myHistory = current ? state.conversationHistory || [] : [];
    const otherActive = (state.activeJobs || []).length - myActiveList.length;
    const manualSelectedJob = myActiveList.find((j) => j.jobId === manualSelectedJobId)
      || myHistory.find((j) => j.jobId === manualSelectedJobId);
    const targetJob = manualSelectedJob || myActiveList[0] || myHistory[0] || null;
    const activeSig = JSON.stringify([myActiveList, otherActive, targetJob?.jobId]);
    if (force || activeSig !== lastActiveListSig) {
      const activeHtml = myActiveList.length > 0 ? `
        <section class="card">
          <div class="card-head"><span class="card-title">正在运行中的 Codex 任务 (${myActiveList.length})</span></div>
          ${myActiveList.map((j) => {
            const tps = j.speed?.currentTps || j.speed?.streamTps;
            const rawPhase = `${j.phase || 'starting'} · ${fmtDur(j.durationMs)}${tps > 0 ? ` · ${formatTps(tps)}` : ''}`;
            const visiblePhase = `${esc(phaseZh(j.phase))} · <span data-live-dur="${esc(j.jobId)}" data-base-dur="${Number(j.durationMs) || 0}">${fmtDur(j.durationMs)}</span>${tps > 0 ? ` · ${formatTps(tps)}` : ''}`;
            return `
              <button type="button" class="list-item ${j.jobId === targetJob?.jobId ? 'selected' : ''}" data-pick-job="${esc(j.jobId)}">
                <span class="row row-between">
                  <strong>${esc(j.model || 'default')} · ${esc(j.reasoningEffort || '')}</strong>
                  <span aria-label="${esc(`${phaseZh(j.phase)} · ${fmtDur(j.durationMs)}${tps > 0 ? ` · ${formatTps(tps)}` : ''}`)}" title="${esc(j.phase || '')}" class="badge run">${esc(rawPhase)}<span class="phase-visible" data-phase="${esc(j.phase || '')}">${visiblePhase}</span></span>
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

    renderInspector('mon-inspector-slot', targetJob, force, '当前对话暂无调用记录');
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
              <input type="text" id="hist-search" aria-label="搜索调用记录" value="${esc(historySearch)}" placeholder="搜索提示词、回复或目录..." />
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
          <div id="hist-inspector-slot"></div>
        </div>
      `;
      document.getElementById('hist-search')?.addEventListener('input', (e) => {
        historySearch = e.target.value;
        void pollState(true);
      });
      document.getElementById('hist-model')?.addEventListener('change', (e) => {
        historyModel = e.target.value;
        void pollState(true);
      });
      document.getElementById('hist-scope')?.addEventListener('change', (e) => {
        historyScope = e.target.value;
        renderActiveTab(true);
      });
      document.getElementById('hist-list-slot')?.addEventListener('click', (e) => {
        const card = e.target.closest('[data-hist-id]');
        if (card) selectJob(card.getAttribute('data-hist-id'));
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
          const cleared = Number(res?.clearedCount);
          showToast(Number.isFinite(cleared) && cleared >= 0
            ? `已清理 ${cleared} 条调用记录`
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

    const groups = (state.conversationGroups || []).filter((g) => historyScope !== 'current' || g.conversationId === cid);
    const rows = groups.flatMap((g) => [...g.activeJobs, ...g.history]);
    const count = groups.reduce((total, g) => total + g.historyCount + g.activeJobs.length, 0);
    const histTitle = document.getElementById('hist-title');
    if (histTitle) histTitle.textContent = `调用记录 (${count})`;

    const listSig = JSON.stringify([groups, state.conversationStates, manualSelectedJobId, historyScope, cid]);
    if (force || listSig !== lastHistListSig) {
      const listHtml = groups.length === 0
        ? '<div class="muted">暂无符合条件的调用记录</div>'
        : renderHistoryGroups(groups, cid);
      if (patchSlotHtml(document.getElementById('hist-list-slot'), listHtml)) lastHistListSig = listSig;
    }

    const selected = rows.find((r) => r.jobId === manualSelectedJobId);
    renderInspector('hist-inspector-slot', selected, force, '选择上方的一条调用记录可查看完整详情。');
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
    const sig = JSON.stringify({ activeTab, cid, models: state.models, config: state.configDefaults, s, diag, health: state.health, threads: state.threads, quota: state.quota });
    if (!force && sig === lastDynamicSig) return;

    const html = `
      <div class="page-stack">
        <section class="card">
          <div class="card-head"><span class="card-title">新对话默认配置</span></div>
          <div class="grid-2">
            <label>Codex 调用开关<select id="set-default-codex">
              <option value="false" ${!s.defaultCodexEnabled ? 'selected' : ''}>默认关闭</option>
              <option value="true" ${s.defaultCodexEnabled ? 'selected' : ''}>默认开启</option>
            </select></label>
            <label>默认模型<select id="set-default-model">
              <option value="">跟随 config.toml (${esc(state.configDefaults?.model || 'auto')})</option>
              ${modelOptions(s.defaultModel)}
            </select></label>
            <label>默认思考档位<select id="set-default-effort">
              <option value="">跟随 config.toml (${esc(state.configDefaults?.model_reasoning_effort || 'auto')})</option>
              ${effortOptions(s.defaultModel || state.configDefaults?.model, s.defaultReasoningEffort)}
            </select></label>
            <label>默认沙盒<select id="set-default-sandbox">
              ${sandboxChoices.map(([sb, label]) => `<option value="${sb}" ${s.defaultSandbox === sb ? 'selected' : ''}>${label}</option>`).join('')}
            </select></label>
            <label>新对话悬浮胶囊<select id="set-dock" ${savingCapsuleSettings ? 'disabled' : ''}>
              <option value="dual" ${selectedDock === 'dual' ? 'selected' : ''}>顶栏显示（默认）</option>
              <option value="composer" ${selectedDock === 'composer' ? 'selected' : ''}>输入框底部显示</option>
              <option value="sidebar" ${selectedDock === 'sidebar' ? 'selected' : ''}>默认隐藏（仅右侧面板）</option>
            </select></label>
          </div>
          <div class="row default-options">
            <label class="check-label" title="优先使用界面中选择的默认模型与档位"><input type="checkbox" id="set-default-lock" ${s.defaultUiLockOverride !== false ? 'checked' : ''} />默认 UI 优先</label>
            <label class="check-label"><input type="checkbox" id="set-autosync" ${s.syncToConfigToml ? 'checked' : ''} />
              <span>将默认模型与档位同步到 <code>config.toml</code></span>
            </label>
            ${!cid ? '<button type="button" class="btn ghost" id="set-sync-toml">同步默认配置到 TOML</button>' : ''}
          </div>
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

        <section class="card">
          <div class="card-head"><span class="card-title">本地运行诊断</span></div>
          <div class="pre-box" data-scroll-key="diag-pre">${esc(JSON.stringify({
            appServerConnected: diag.connected,
            appServerPid: diag.pid,
            codexExecutable: diag.resolvedBin,
            userAgent: diag.userAgent,
            health: getHealthState(),
            configTomlDefaults: state.configDefaults,
          }, null, 2))}</div>
        </section>
      </div>
    `;
    if (patchSlotHtml(container, html, () => {
      document.getElementById('set-sync-toml')?.addEventListener('click', () => syncToml(null));
      for (const [id, key] of Object.entries({
        'set-default-lock': 'defaultUiLockOverride', 'set-default-codex': 'defaultCodexEnabled', 'set-default-model': 'defaultModel',
        'set-default-effort': 'defaultReasoningEffort', 'set-default-sandbox': 'defaultSandbox',
      })) {
        document.getElementById(id)?.addEventListener('change', async (e) => {
          const value = key === 'defaultUiLockOverride' ? Boolean(e.target.checked)
            : key === 'defaultCodexEnabled' ? e.target.value === 'true' : e.target.value || null;
          try {
            await api('/api/settings', { method: 'POST', body: { settings: { [key]: value } } });
            showToast('新对话默认配置已更新');
            await pollState(true);
          } catch (err) {
            showToast(`保存失败: ${err.message}`);
          }
        });
      }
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
          const current = document.getElementById('set-theme');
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
        await api('/api/settings', { method: 'POST', body: { settings: { syncToConfigToml: Boolean(e.target.checked) } } });
        showToast('已更新全局同步开关');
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
          const current = document.getElementById('set-save-timeouts');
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

async function pollState(forceRender = false) {
  if (currentPoll && !forceRender) return;
  const poll = Symbol();
  currentPoll = poll;
  try {
    const qs = new URLSearchParams({ limit: '120' });
    const cid = getCurrentConvId();
    const previousCid = lastObservedCid;
    lastObservedCid = cid;
    if (!cid) lastObservedDraftKey = getCurrentDraftKey();
    if (!previousCid && cid && !Object.hasOwn(state.conversationStates || {}, cid)) {
      const draftKey = lastObservedDraftKey;
      const draftWrite = pendingDraftWrite?.draftKey === draftKey ? pendingDraftWrite : null;
      const enabled = draftWrite?.enabled ?? getDraftAccessOverride(draftKey);
      if (typeof enabled === 'boolean') {
        const request = (async () => {
          await draftWrite?.write.catch(() => {});
          return updateAccessApi({ conversationId: cid, claimPendingNew: true, draftKey });
        })().catch((err) => {
          if (getCurrentConvId() === cid) showToast(`承接新建对话开关失败：${err.message}`);
        });
        newAccessClaim = { cid, enabled, request };
        updateAccessBanner();
      }
    }
    const claim = newAccessClaim;
    if (claim?.cid === cid) {
      await claim.request;
      if (currentPoll !== poll) return;
    }
    if ((state.conversationId || '') !== cid) updateCapsuleToggleButton();
    if (cid) qs.set('conversationId', cid);
    if (cid && cachedWorkspacePath) qs.set('workspacePath', cachedWorkspacePath);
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
    updateCapsuleToggleButton();
    applyTheme();
    updateHealthBanner();
    updateTopSub();
    renderActiveTab(forceRender);
    updateLiveDurations();
  } catch {
    pollFailureCount++;
    updateTopSub();
  } finally {
    if (currentPoll === poll) currentPoll = null;
  }
}

mountShell();
window.addEventListener?.('message', (event) => {
  if (event.source === window.parent && event.data === 'agy-codex-bridge:access-changed') void pollState(true);
});
void pollState(true);
if (typeof document.querySelectorAll === 'function') {
  liveTickTimer = setInterval(updateLiveDurations, 1000);
}
pollTimer = setInterval(() => void pollState(false), 1600);
})();
