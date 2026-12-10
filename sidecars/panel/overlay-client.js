/**
 * @fileoverview Self-contained Floating Capsule injected into Antigravity main windows via CDP.
 */
(() => {
  const GLOBAL_KEY = '__AGYCodexBridgeOverlay';
  const CONFIG_KEY = '__AGYCodexBridgeConfig';
  const CAPSULE_ID = 'agy-codex-bridge-capsule';
  const PORTAL_ID = 'agy-codex-bridge-portal';
  const USAGE_MONITOR_ID = 'ag-usage-monitor-capsule';
  const SIDECAR_FRAME = 'iframe[src*="agy-codex-bridge"], iframe[src*="agy-codex-cli-bridge"]';
  const AGENT_AUTO = 'agent';

  const TOPBAR_SLOT_ID = 'agy-bridge-topbar-slot';
  const TOPBAR_SLOT_STYLE = 'margin-left:auto;display:inline-flex;align-items:center;gap:6px;padding-right:8px;height:100%;flex-shrink:1;min-width:0;-webkit-app-region:no-drag;';
  const DOCK_STYLE = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:1;min-width:0;-webkit-app-region:no-drag;';
  const PANE_STYLE = DOCK_STYLE + 'margin-right:6px;';

  function removeEmptyTopbarSlot() {
    const slot = document.getElementById(TOPBAR_SLOT_ID);
    if (slot && slot.children.length === 0) slot.remove();
  }

  function setDockStyle(node, cssText) {
    if (node.getAttribute('style') !== cssText) node.setAttribute('style', cssText);
  }

  // Dispose previous hot-reloaded instance cleanly while preserving cached state
  let carryState = null;
  let carryStateReceivedAt = null;
  try {
    const prev = window[GLOBAL_KEY];
    if (prev) {
      carryState = prev.getState?.() || null;
      carryStateReceivedAt = prev.getStateReceivedAt?.();
      prev.dispose?.();
    }
  } catch {}
  try {
    document.getElementById(CAPSULE_ID)?.remove();
    removeEmptyTopbarSlot();
    document.getElementById(PORTAL_ID)?.remove();
  } catch {}

  const cfg = (window[CONFIG_KEY] = window[CONFIG_KEY] || {});
  cfg.windowId ||= window.__AGYCodexBridgeWindowId;
  if (!Array.isArray(cfg.rpcQueue)) cfg.rpcQueue = [];
  if (!(cfg.rpcPending instanceof Map)) cfg.rpcPending = new Map();

  let state = carryState || {
    settings: {
      capsuleDockMode: 'dual',
      defaultCodexEnabled: false,
    },
    conversationStates: {},
    pendingNewAccess: {},
    codexAccess: { enabled: false, conversationId: null },
    effectiveDefaults: { model: null, reasoningEffort: null, sandbox: 'workspace-write' },
    models: [],
    quota: null,
    activeJobs: [],
    history: [],
  };
  let stateReceivedAt = carryStateReceivedAt || Date.now();
  let disposed = false;
  let dockTimer = null;
  let liveTickTimer = null;
  let lastRenderSig = '';
  let openingSidebar = false;
  const pendingCapsule = new Map();
  const acknowledgedCapsule = new Map();
  const failedCapsuleHide = new Map();
  let refreshingQuota = false;
  let failedQuotaRefreshFor;
  const pendingAccess = new Map();
  const acknowledgedAccess = new Map();
  const failedAccess = new Map();
  const pendingNewAccessOptimistic = new Map();
  const failedDraftAccess = new Map();
  let lastObservedCid;
  let lastObservedDraftKey;
  const PHASE_LABELS = {
    starting: '准备中', connecting: '连接中', starting_thread: '新建线程', resuming_thread: '恢复线程',
    running_turn: '启动轮次', thinking: '思考中', running_command: '执行命令', running_tool: '调用工具',
    editing_files: '修改文件', responding: '生成回复',
  };
  const quotaDateFormat = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'short', timeStyle: 'short', hour12: false });

  function esc(str) {
    return String(str ?? '')
      .replace(/&/g, '&amp;')
      .replace(/</g, '&lt;')
      .replace(/>/g, '&gt;')
      .replace(/"/g, '&quot;');
  }

  function getCurrentConversationId() {
    let pathname;
    try { pathname = window.location.pathname; } catch {}
    if (!pathname) return null;
    const m = pathname.match(/\/c\/([^/?#]+)/i);
    try {
      return m ? decodeURIComponent(m[1]) : null;
    } catch {
      return null;
    }
  }

  function getCurrentDraftKey() {
    return cfg.windowId;
  }

  function getDraftAccessOverride(draftKey) {
    const draft = state.pendingNewAccess?.[draftKey];
    const project = new URLSearchParams(window.location.search).get('project');
    return pendingNewAccessOptimistic.get(draftKey)?.enabled
      ?? (project && draft?.project && project !== draft.project ? undefined : draft?.enabled);
  }

  function isNewChatEnabled(draftKey) {
    return getDraftAccessOverride(draftKey) ?? Boolean(state.settings?.defaultCodexEnabled);
  }

  function notifySidecarAccessChanged() {
    for (const frame of document.querySelectorAll(SIDECAR_FRAME)) {
      frame.contentWindow?.postMessage('agy-codex-bridge:access-changed', '*');
    }
  }

  function applyPendingNewAccess(res) {
    if (!res?.pendingNewAccess || res.pendingNewAccessRevision < state.pendingNewAccessRevision) return;
    const changed = res.pendingNewAccessRevision !== state.pendingNewAccessRevision;
    state.pendingNewAccess = res.pendingNewAccess;
    state.pendingNewAccessRevision = res.pendingNewAccessRevision;
    if (changed) notifySidecarAccessChanged();
  }

  function getConvSummary(cid) {
    return cid && Object.hasOwn(state.conversationStates || {}, cid) ? state.conversationStates[cid] : null;
  }

  function setConvSummary(cid, summary) {
    state.conversationStates = { ...state.conversationStates, [cid]: summary };
  }

  function acknowledgeConversation(cid, summary, acknowledgements) {
    if (!summary || getConvSummary(cid)?.updatedAt > summary.updatedAt) return;
    setConvSummary(cid, summary);
    if (Number.isFinite(summary.updatedAt)) acknowledgements.set(cid, summary);
  }

  function isConversationEnabled(cid) {
    if (!cid) return isNewChatEnabled(getCurrentDraftKey());
    const conv = getConvSummary(cid);
    if (typeof conv?.enabled === 'boolean') return conv.enabled;
    if (cid && state.codexAccess?.conversationId === cid) return Boolean(state.codexAccess.enabled);
    return Boolean(state.settings?.defaultCodexEnabled);
  }

  function displayAccess(cid, enabled) {
    setConvSummary(cid, { ...getConvSummary(cid), conversationId: cid, enabled });
    if (state.codexAccess?.conversationId === cid) state.codexAccess = { ...state.codexAccess, enabled };
  }

  async function openRightSidebar() {
    if (openingSidebar) return;
    openingSidebar = true;

    const toggleSelector = '[data-testid="toggle-aux-sidebar"]';
    const pickerSelector = '[data-testid="side-panel-new-tab-view"]';
    const newTabSelector = '[data-testid="side-panel-new-tab-button"]';
    const overviewSelector = '[data-testid="overview-panel-host"]';
    const isVisible = (el, rect = el?.getBoundingClientRect()) => rect &&
      rect.width > 0 && rect.height > 0 && rect.right > 0 && rect.bottom > 0 &&
      rect.left < window.innerWidth && rect.top < window.innerHeight &&
      window.getComputedStyle(el).visibility === 'visible';
    const getVisible = (selector) => Array.from(document.querySelectorAll(selector)).find((el) => isVisible(el));

    const bridgeVisible = () => {
      const toggle = document.querySelector(toggleSelector);
      if (toggle && toggle.getAttribute('aria-expanded') !== 'true') return false;
      return Array.from(document.querySelectorAll(SIDECAR_FRAME)).some((frame) => {
        const slot = frame.closest('[data-testid="sidecar-iframe-slot"]');
        return slot && window.getComputedStyle(slot).display !== 'none' && isVisible(slot) && isVisible(frame) && frame.getBoundingClientRect().width > 120;
      });
    };

    const findBridgeTab = () => {
      const sash = document.querySelector('[data-testid="side-panel-sash"]');
      const sidebar = sash?.parentElement;
      const sidebarLeft = sash?.getBoundingClientRect().right ?? document.querySelector(overviewSelector)?.getBoundingClientRect().right;
      return Array.from(document.querySelectorAll('button, [role="tab"], [role="button"]')).find((tab) => {
        if (tab.title !== 'Codex Bridge' && tab.getAttribute('aria-label') !== 'Codex Bridge' && tab.textContent.trim() !== 'Codex Bridge') return false;
        if (tab.closest(overviewSelector)) return false;
        const rect = tab.getBoundingClientRect();
        return rect.top >= 25 && rect.top <= 80 && isVisible(tab, rect) &&
          (sidebar?.contains(tab) || (sidebarLeft != null && rect.left >= sidebarLeft));
      });
    };

    const findBridgeMenuItem = () => Array.from(document.querySelectorAll('[role="menu"] [role="menuitem"][data-testid="plugins-submenu-item"]'))
      .find((item) => item.textContent.trim() === 'Codex Bridge' && isVisible(item));

    const waitFor = async (check) => {
      for (let attempt = 0; attempt < 9 && !disposed; attempt++) {
        const result = check();
        if (result) return result;
        await new Promise((resolve) => setTimeout(resolve, 125));
      }
      return null;
    };

    const click = (el, retry) => {
      if (retry) {
        const mouse = { bubbles: true, cancelable: true, composed: true, button: 0, buttons: 1 };
        el.dispatchEvent(new PointerEvent('pointerdown', { ...mouse, pointerType: 'mouse', isPrimary: true }));
        el.dispatchEvent(new MouseEvent('mousedown', mouse));
      }
      el.click();
    };

    try {
      if (bridgeVisible()) return;
      const toggle = await waitFor(() => document.querySelector(toggleSelector));
      if (!toggle) return;
      if (toggle.getAttribute('aria-expanded') === 'false') toggle.click();
      if (!await waitFor(() => document.querySelector(toggleSelector)?.getAttribute('aria-expanded') === 'true')) return;

      const target = await waitFor(() => bridgeVisible() || findBridgeTab() || getVisible(pickerSelector) || getVisible(newTabSelector));
      if (!target || target === true) return;
      if (!target.matches(pickerSelector)) {
        target.click();
        if (!target.matches(newTabSelector)) {
          await waitFor(bridgeVisible);
          return;
        }
      }
      if (!await waitFor(() => getVisible(pickerSelector))) return;

      for (let attempt = 0; attempt < 2 && !disposed; attempt++) {
        let item = findBridgeMenuItem();
        if (!item) {
          const extensions = await waitFor(() => getVisible(pickerSelector)?.querySelector('[data-testid="new-tab-card-extensions"]'));
          if (!extensions) return;
          click(extensions, attempt > 0);
          item = await waitFor(findBridgeMenuItem);
        }
        if (!item) continue;
        click(item, attempt > 0);
        if (await waitFor(bridgeVisible)) return;
        const tab = findBridgeTab();
        if (tab) {
          tab.click();
          await waitFor(bridgeVisible);
          return;
        }
      }
    } catch {} finally {
      openingSidebar = false;
    }
  }

  function detectTheme() {
    try {
      const html = document.documentElement;
      const body = document.body;
      const rootStyle = window.getComputedStyle(html);
      const hostBg = rootStyle.getPropertyValue?.('--background').trim();
      const hex = /^#([0-9a-f]{6})$/i.exec(hostBg);
      const rgb = hex ? [0, 2, 4].map((i) => parseInt(hex[1].slice(i, i + 2), 16))
        : hostBg?.match(/^rgba?\(\s*(\d+)[,\s]+(\d+)[,\s]+(\d+)/)?.slice(1).map(Number);
      if (rgb) return .299 * rgb[0] + .587 * rgb[1] + .114 * rgb[2] > 140 ? 'light' : 'dark';
      const cls = `${html?.className || ''} ${body?.className || ''}`.toLowerCase();
      if (cls.includes('light')) return 'light';
      if (cls.includes('dark') || cls.includes('hc-black')) return 'dark';
      const bg = window.getComputedStyle(body || html).backgroundColor || '';
      const m = bg.match(/^rgba?\((\d+),\s*(\d+),\s*(\d+)(?:,\s*([\d.]+))?\)/);
      if (m && m[4] !== '0') return .299 * m[1] + .587 * m[2] + .114 * m[3] > 140 ? 'light' : 'dark';
    } catch {}
    return window.matchMedia?.('(prefers-color-scheme: dark)').matches ? 'dark' : 'light';
  }

  function shortModel(name) {
    const short = String(name || 'auto').replace(/^gpt-/i, '').replace(/^codex-/i, '');
    return short.length > 22 ? `${short.slice(0, 21)}…` : short;
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Number(ms || 0) / 1000);
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const totalMin = Math.floor(sec / 60);
    if (totalMin < 60) return `${totalMin}m${Math.round(sec % 60)}s`;
    const h = Math.floor(totalMin / 60);
    return `${h}h${totalMin % 60}m`;
  }

  function getLiveElapsedMs(job) {
    if (!job) return 0;
    if (Number.isFinite(job.durationMs)) {
      return Math.max(0, job.durationMs + Math.max(0, Date.now() - stateReceivedAt));
    }
    const started = Date.parse(job.startedAt || '');
    return Number.isFinite(started) ? Math.max(0, Date.now() - started) : 0;
  }

  function currentWindowJob(cid) {
    return cid && state.activeJobs?.find((j) => j.conversationId === cid && (!j.windowId || j.windowId === cfg.windowId));
  }

  function syncLiveTick() {
    const cid = getCurrentConversationId();
    if (!disposed && isCurrentCapsuleVisible(cid) && currentWindowJob(cid)) {
      liveTickTimer ??= setInterval(renderCapsule, 200);
    } else if (liveTickTimer !== null) {
      clearInterval(liveTickTimer);
      liveTickTimer = null;
    }
  }

  function deliverRpcResponses(responses) {
    if (!Array.isArray(responses)) return;
    for (const item of responses) {
      const p = cfg.rpcPending.get(item?.id);
      if (!p) continue;
      cfg.rpcPending.delete(item.id);
      clearTimeout(p.timer);
      if (item.ok) p.resolve(item.data);
      else p.reject(new Error(item.error || `HTTP ${item.status || 500}`));
    }
  }

  function callViaCdp(path, method, body) {
    return new Promise((resolve, reject) => {
      const id = `ov_${Date.now()}_${Math.random().toString(36).slice(2, 7)}`;
      const timer = setTimeout(() => {
        cfg.rpcPending.delete(id);
        const queued = cfg.rpcQueue.findIndex((req) => req.id === id);
        if (queued >= 0) cfg.rpcQueue.splice(queued, 1);
        reject(new Error('Bridge request timeout'));
      }, path === '/api/refresh' ? 75_000 : 6000);
      cfg.rpcPending.set(id, { timer, resolve, reject });
      cfg.rpcQueue.push({ id, path, method, body });
    });
  }

  async function apiCall(path, { method = 'GET', body } = {}) {
    if (cfg.transport === 'cdp') {
      return callViaCdp(path, method, body);
    }
    let res;
    try {
      res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
        method,
        headers: {
          'X-Bridge-Token': cfg.token || '',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
    } catch {
      cfg.transport = 'cdp';
      return callViaCdp(path, method, body);
    }
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
    return data;
  }

  // Create capsule host
  const capsuleHost = document.createElement('div');
  capsuleHost.id = CAPSULE_ID;
  const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });

  const CAPSULE_CSS = `
    :host {
      all: initial;
      font-family: "Google Sans Flex", "Google Sans", var(--vscode-font-family, system-ui, -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif);
      font-variant-numeric: tabular-nums;
    }
    * { box-sizing: border-box; }
    .theme-light { color-scheme: light; }
    .theme-dark { color-scheme: dark; }
    .theme-light, .theme-dark {
      display: flex; border-radius: 99px;
      --cap-text: light-dark(#18181b, #fafafa);
      --cap-muted: light-dark(#52525b, #a1a1aa);
      --cap-fill: light-dark(rgba(10, 10, 12, .04), rgba(255, 255, 255, .055));
      --cap-edge: light-dark(rgba(10, 10, 12, .10), rgba(255, 255, 255, .10));
      --cap-hover: light-dark(rgb(10 10 12 / 6%), rgb(255 255 255 / 8%));
      --cap-focus: currentColor;
      --cap-error: light-dark(#b34444, #fda4a4);
    }
    .host-palette {
      --cap-fill: var(--muted, var(--vscode-titleBar-activeBackground, light-dark(#f6f6f7, #242428)));
      --cap-edge: var(--card-border, var(--border, var(--vscode-widget-border, light-dark(#ddd, #444))));
      --cap-focus: var(--ring, var(--vscode-focusBorder, currentColor));
      --cap-text: var(--foreground, light-dark(#18181b, #fafafa));
      --cap-muted: var(--muted-foreground, light-dark(#52525b, #a1a1aa));
    }
    .local-palette { background: light-dark(#fff, #0a0a0c); }
    .pill-wrap {
      height: 24px; display: inline-flex; align-items: center; overflow: hidden; border-radius: inherit;
      border: 1px solid var(--cap-edge); background: var(--cap-fill); -webkit-app-region: no-drag;
    }
    .pill-wrap:hover { background: var(--cap-hover); }
    .pill-wrap.failed, .pill-wrap.access-error { border-color: var(--cap-error); }
    button {
      display: inline-flex; align-items: center; justify-content: center; height: 100%;
      padding: 0 5px; border: 0; background: transparent; color: var(--cap-muted);
      font-weight: 500; font-family: inherit; font-size: 12px; line-height: 1;
      font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
      transition: background .15s, color .15s, opacity .15s;
    }
    button:hover { background: var(--cap-hover); color: var(--cap-text); }
    button:focus-visible { outline: 2px solid var(--cap-focus); outline-offset: -2px; }
    button:disabled { cursor: progress; }
    .pill-switch { gap: 4px; padding-inline: 8px 6px; }
    .pill-switch::before { content: ""; width: 6px; height: 6px; border-radius: 50%; border: 1px solid currentColor; box-sizing: border-box; }
    .pill-switch.is-on {
      color: light-dark(#065f46, #86efc7);
      background: light-dark(rgba(16, 185, 129, .12), rgba(16, 185, 129, .18));
    }
    .pill-switch.is-on::before { background: currentColor; }
    .pill-wrap.running .pill-switch::before { background: #10b981; border-color: #10b981; animation: cap-breathe 2s ease-in-out infinite; }
    .pill { gap: 5px; padding-inline: 7px; }
    .pill-switch.is-on + .pill { color: var(--cap-text); }
    .brand-icon { width: 12.5px; height: 12.5px; flex: none; }
    .pill-tag { padding: 2px 4px; font-size: 11.5px; border-radius: 4px; background: var(--cap-hover); }
    .pill-quota, .pill-activity { font-size: 11.5px; color: var(--cap-muted); }
    .pill-quota.is-warning { color: var(--cap-error); }
    .pill-activity { max-width: 78px; overflow: hidden; text-overflow: ellipsis; }
    .pill-quota:empty, .pill-activity:empty { display: none; }
    .pill-refresh, .pill-hide {
      padding-inline: 5px; border-left: 1px solid rgba(128, 128, 128, .16); opacity: .7;
    }
    .pill-hide { padding-inline-end: 7px; }
    .pill-wrap:is(:hover, :focus-within) :is(.pill-refresh, .pill-hide) { opacity: 1; }
    .pill-refresh.is-spinning svg { animation: cap-spin .75s linear infinite; }
    #root:is([data-fit="compact"], [data-fit="small"], [data-fit="minimal"]) .pill-quota:not(.is-warning),
    #root:is([data-fit="small"], [data-fit="minimal"]) .pill-tag,
    #root[data-fit="minimal"] :is(#cap-label, .pill-hide, .pill-refresh) { display: none; }
    #root[data-fit="minimal"] .pill { gap: 3px; padding-inline: 4px; }
    #root[data-fit="minimal"] .pill-activity { max-width: 5em; }
    .pill-quota.is-warning, .pill-switch { flex: none; }
    @keyframes cap-spin { to { transform: rotate(360deg); } }
    @keyframes cap-breathe { 50% { opacity: .5; } }
    @media (prefers-reduced-motion: reduce) {
      *, *::before { animation: none !important; transition: none !important; }
    }
    @media (forced-colors: active) {
      .pill-switch[aria-checked="true"]::before { background: Highlight; forced-color-adjust: none; }
    }
  `;

  capsuleShadow.innerHTML = `<style>${CAPSULE_CSS}</style><div id="root"></div>`;
  const capsuleRoot = capsuleShadow.getElementById('root');

  function findComposerToolbar() {
    try {
      const editors = document.querySelectorAll('textarea, [contenteditable="true"], [role="textbox"]');
      for (const ed of editors) {
        const er = ed.getBoundingClientRect?.();
        if (!er || er.width < 120 || er.height < 12) continue;
        let cur = ed.parentElement;
        for (let i = 0; i < 8 && cur && cur !== document.body; i++) {
          const btns = cur.querySelectorAll('button, [role="button"]');
          if (btns.length >= 2) {
            for (const b of btns) {
              const txt = (b.textContent || '').trim();
              if (/^(Auto|自动|Plan|规划)/i.test(txt)) {
                return { container: b.parentElement, refNode: b };
              }
            }
          }
          cur = cur.parentElement;
        }
      }
    } catch {}
    return null;
  }

  function dockInMenuBar(menuBar) {
    let slot = menuBar.querySelector(`#${TOPBAR_SLOT_ID}`) || document.getElementById(TOPBAR_SLOT_ID);
    if (!slot) {
      slot = document.createElement('div');
      slot.id = TOPBAR_SLOT_ID;
    }
    if (slot.parentElement !== menuBar || menuBar.lastElementChild !== slot) menuBar.appendChild(slot);
    setDockStyle(slot, TOPBAR_SLOT_STYLE);
    setDockStyle(capsuleHost, DOCK_STYLE);
    if (capsuleHost.parentElement !== slot || slot.lastElementChild !== capsuleHost) {
      slot.appendChild(capsuleHost);
    }
  }

  function isDefaultCapsuleVisible(settings) {
    return settings?.enableWindowOverlay !== false && settings?.capsuleDockMode !== 'sidebar';
  }

  function isCurrentCapsuleVisible(cid) {
    const defaultVisible = isDefaultCapsuleVisible(state.settings);
    if (pendingCapsule.has(cid)) return pendingCapsule.get(cid);
    if (!cid) return state.windowCapsuleVisible ?? defaultVisible;
    const conv = getConvSummary(cid);
    if (typeof conv?.capsuleVisible === 'boolean') return conv.capsuleVisible;
    return typeof conv?.effectiveCapsuleVisible === 'boolean' ? conv.effectiveCapsuleVisible : defaultVisible;
  }

  function unmountCapsule() {
    capsuleHost.remove();
    removeEmptyTopbarSlot();
  }

  function ensureMounted() {
    if (disposed) return;
    if (!isCurrentCapsuleVisible(getCurrentConversationId())) {
      unmountCapsule();
      return;
    }
    if (state.settings?.capsuleDockMode === 'composer') {
      const comp = findComposerToolbar();
      if (comp?.container && comp.refNode) {
        const refNode = comp.refNode;
        setDockStyle(capsuleHost, PANE_STYLE);
        if (capsuleHost.parentElement !== comp.container || capsuleHost.nextElementSibling !== refNode) {
          comp.container.insertBefore(capsuleHost, refNode);
        }
        removeEmptyTopbarSlot();
        return;
      }
    } else {
      const menuBar = document.querySelector('[data-testid="title-menu-bar"]');
      if (menuBar) {
        dockInMenuBar(menuBar);
        return;
      }
    }

    const titlebar = document.querySelector('[class*="@container/titlebar"]');
    const rightGroup = titlebar?.querySelector(':scope > div.shrink-0') || titlebar?.lastElementChild || null;
    if (rightGroup && rightGroup !== titlebar?.firstElementChild) {
      setDockStyle(capsuleHost, PANE_STYLE);
      const umNode = rightGroup.querySelector(`#${USAGE_MONITOR_ID}`);
      if (umNode) {
        if (capsuleHost.parentElement !== rightGroup || capsuleHost.nextElementSibling !== umNode) {
          rightGroup.insertBefore(capsuleHost, umNode);
        }
      } else if (rightGroup.firstElementChild !== capsuleHost) {
        rightGroup.insertBefore(capsuleHost, rightGroup.firstElementChild);
      }
    } else {
      let top = 4;
      for (const peer of document.querySelectorAll('[id$="-capsule"], [data-testid="window-controls"]')) {
        if (peer === capsuleHost) continue;
        const rect = peer.getBoundingClientRect?.();
        if (rect?.width > 0 && rect.top >= 0 && rect.top < 32 && rect.right > window.innerWidth / 2) {
          top = Math.max(top, Math.ceil(rect.bottom) + 4);
        }
      }
      setDockStyle(capsuleHost, `position:fixed;top:${top}px;inset-inline-end:max(8px,env(safe-area-inset-right));z-index:2147482000;display:inline-flex;align-items:center;-webkit-app-region:no-drag;`);
      if (capsuleHost.parentElement !== document.body) document.body.appendChild(capsuleHost);
    }
    removeEmptyTopbarSlot();
  }

  function fitCapsule() {
    const parent = capsuleHost.parentElement;
    if (!parent) return;
    const dock = parent.id === TOPBAR_SLOT_ID ? parent.parentElement : parent;
    // Take the row's budget before subtracting peer plugins, never the pill's
    // rendered width. Hiding a label must not immediately change the breakpoint.
    const row = dock.parentElement && dock.parentElement !== document.body ? dock.parentElement : dock;
    let space = row.clientWidth || window.innerWidth || Infinity;
    if (parent === document.body) space /= 2;
    else {
      for (let node = capsuleHost; node && node !== row; node = node.parentElement) {
        const container = node.parentElement;
        if (!container) break;
        const style = window.getComputedStyle?.(container);
        space -= (parseFloat(style?.paddingLeft) || 0) + (parseFloat(style?.paddingRight) || 0);
        for (const peer of container.children) {
          if (peer === node) continue;
          const width = peer.getBoundingClientRect?.().width || 0;
          if (width) space -= width + (parseFloat(style?.columnGap) || 0);
        }
      }
    }
    const fit = space < 210 ? 'minimal' : space < 285 ? 'small' : space < 355 ? 'compact' : 'full';
    if (capsuleRoot.getAttribute?.('data-fit') !== fit) capsuleRoot.setAttribute?.('data-fit', fit);
  }

  async function hideCapsule() {
    const cid = getCurrentConversationId();
    if (!isCurrentCapsuleVisible(cid)) return;
    const previousState = state;
    const previous = getConvSummary(cid);
    pendingCapsule.set(cid, false);
    failedCapsuleHide.delete(cid);
    const hidden = { capsuleVisible: false, effectiveCapsuleVisible: false };
    if (cid) setConvSummary(cid, { ...previous, conversationId: cid, ...hidden });
    unmountCapsule();
    syncLiveTick();
    try {
      const res = await apiCall('/api/capsule/visibility', {
        method: 'POST', body: cid ? { conversationId: cid, capsuleVisible: false } : { windowId: cfg.windowId, capsuleVisible: false },
      });
      if (disposed) return;
      if (!cid) {
        if (res.windowVisibilityRevision >= (state.windowVisibilityRevision || 0)) {
          state.windowCapsuleVisible = res.windowCapsuleVisible;
          state.windowVisibilityRevision = res.windowVisibilityRevision;
        }
        notifySidecarAccessChanged();
        return;
      }
      const summary = res?.conversationStates?.[cid];
      if (summary) acknowledgeConversation(cid, summary, acknowledgedCapsule);
      else setConvSummary(cid, { ...getConvSummary(cid), conversationId: cid, ...hidden });
    } catch (err) {
      if (disposed) return;
      const current = getConvSummary(cid);
      // A replaced snapshot already contains the server's visibility for this conversation.
      if (cid && state === previousState && current?.updatedAt === previous?.updatedAt) {
        setConvSummary(cid, {
          ...current,
          capsuleVisible: previous?.capsuleVisible ?? null,
          effectiveCapsuleVisible: previous?.effectiveCapsuleVisible,
        });
      }
      const message = String(err?.message || '连接异常').replace(/\s+/g, ' ').slice(0, 160);
      failedCapsuleHide.set(cid, { message, expiresAt: Date.now() + 4000 });
    } finally {
      pendingCapsule.delete(cid);
      handleRouteChange();
    }
  }

  async function toggleCodexAccess() {
    const cid = getCurrentConversationId();
    if (cid) return writeConversationAccess(cid, !isConversationEnabled(cid));

    const draftKey = getCurrentDraftKey();
    if (pendingNewAccessOptimistic.has(draftKey)) return;
    const enabled = !isNewChatEnabled(draftKey);
    failedDraftAccess.delete(draftKey);
    const write = apiCall('/api/access', {
      method: 'POST',
      body: { pendingNewConversation: true, enabled, windowId: draftKey,
        project: new URLSearchParams(window.location.search).get('project') || undefined },
    }).then((res) => {
      if (!disposed) applyPendingNewAccess(res);
    }).catch((err) => {
      if (!disposed) {
        const message = String(err?.message || '连接异常').replace(/\s+/g, ' ').slice(0, 160);
        failedDraftAccess.set(draftKey, { message, expiresAt: Date.now() + 4000 });
      }
    });
    pendingNewAccessOptimistic.set(draftKey, { enabled, write });
    renderCapsule();
    try {
      await write;
    } finally {
      pendingNewAccessOptimistic.delete(draftKey);
      if (!disposed) handleRouteChange();
    }
  }

  async function writeConversationAccess(cid, nextEnabled, draftKey) {
    if (pendingAccess.has(cid)) return;
    const previousEnabled = isConversationEnabled(cid);
    failedAccess.delete(cid);
    pendingAccess.set(cid, nextEnabled);
    if (state.codexAccess?.conversationId !== cid) state.effectiveDefaults = {};
    state.codexAccess = { conversationId: cid, enabled: nextEnabled, scope: 'conversation' };
    displayAccess(cid, nextEnabled);
    renderCapsule();
    try {
      const draftWrite = pendingNewAccessOptimistic.get(draftKey);
      if (draftKey && draftWrite) await draftWrite.write;
      if (disposed) return;
      const res = await apiCall('/api/access', {
        method: 'POST',
        body: draftKey
          ? { conversationId: cid, claimPendingNew: true, windowId: draftKey }
          : { conversationId: cid, enabled: nextEnabled },
      });
      if (disposed) return;
      if (res?.settings) state.settings = res.settings;
      applyPendingNewAccess(res);
      const summary = res?.conversationStates?.[cid];
      acknowledgeConversation(cid, summary, acknowledgedAccess);
      displayAccess(cid, res?.codexAccess?.enabled ?? nextEnabled);
      if (state.codexAccess?.conversationId === cid && res?.codexAccess) {
        state.codexAccess = res.codexAccess;
        if (res.effectiveDefaults) state.effectiveDefaults = res.effectiveDefaults;
      }
    } catch (err) {
      if (disposed) return;
      displayAccess(cid, previousEnabled);
      const message = String(err?.message || '连接异常').replace(/\s+/g, ' ').slice(0, 160);
      failedAccess.set(cid, { message, expiresAt: Date.now() + 4000 });
    } finally {
      pendingAccess.delete(cid);
      if (!disposed) handleRouteChange();
    }
  }

  async function refreshCodexQuota() {
    if (refreshingQuota) return;
    const cid = getCurrentConversationId();
    refreshingQuota = true;
    failedQuotaRefreshFor = undefined;
    renderCapsule();
    try {
      const res = await apiCall('/api/refresh', { method: 'POST', body: { conversationId: cid || undefined } });
      if (disposed) return;
      if (res.quota !== undefined) state.quota = res.quota;
      if (res.models !== undefined) state.models = res.models;
      if (res.configDefaults !== undefined) state.configDefaults = res.configDefaults;
      if (getCurrentConversationId() === cid) {
        if (res.effectiveDefaults !== undefined) state.effectiveDefaults = res.effectiveDefaults;
        if (res.codexAccess !== undefined) state.codexAccess = res.codexAccess;
      }
    } catch {
      failedQuotaRefreshFor = cid;
    } finally {
      refreshingQuota = false;
      if (!disposed) renderCapsule();
    }
  }

  function quotaWinLabel(win, short = false, fallback = '主窗口') {
    const hrs = Number(win?.windowHours || 0);
    if (hrs >= 160 && hrs <= 176) return short ? '周' : '7天周额度';
    if (hrs >= 24 && hrs % 24 === 0) {
      const days = Math.round(hrs / 24);
      return short ? `${days}天` : `${days}天窗口`;
    }
    if (hrs > 0) return short ? `${hrs}h` : `${hrs}h 窗口`;
    return fallback;
  }

  function formatQuotaTime(ms) {
    return Number.isFinite(ms) && ms > 0 ? quotaDateFormat.format(ms) : '';
  }

  function describeQuotaWindow(win, fallback) {
    const label = quotaWinLabel(win, false, fallback);
    if (win?.remainingPercent == null) return `${label}：暂无数据`;
    const reset = formatQuotaTime(Number(win.resetsAt) * 1000);
    return `${label}：剩余 ${win.remainingPercent}%${reset ? `（${reset} 重置）` : ''}`;
  }

  function renderCapsule() {
    const cid = getCurrentConversationId();
    const draftKey = cid ? null : getCurrentDraftKey();
    if (!isCurrentCapsuleVisible(cid)) return;
    const prefTheme = state?.settings?.uiTheme || 'auto';
    const hostTheme = detectTheme();
    const theme = (prefTheme === 'dark' || prefTheme === 'light') ? prefTheme : hostTheme;
    const themeCls = `theme-${theme} ${theme === hostTheme ? 'host-palette' : 'local-palette'}`;
    const isOn = isConversationEnabled(cid);
    const active = currentWindowJob(cid);
    const latestHist = cid ? (state.history || []).find((h) => h.conversationId === cid) : null;
    const conv = getConvSummary(cid);
    const eff = cid && state.codexAccess?.conversationId === cid ? state.effectiveDefaults : null;
    const prefModel = conv?.model || state.settings?.defaultModel;
    const prefEffort = conv?.reasoningEffort || state.settings?.defaultReasoningEffort;
    const smartModel = conv?.agentAutoModel ?? eff?.agentAutoModel ?? (prefModel === AGENT_AUTO);
    const smartEffort = conv?.agentAutoReasoningEffort ?? eff?.agentAutoReasoningEffort ?? (prefEffort === AGENT_AUTO);
    const cap = eff?.maxAutoReasoningEffort || 'max';
    const model = [active?.model, conv?.effectiveModel, eff?.model, prefModel, state.configDefaults?.model]
      .find((value) => value && value !== AGENT_AUTO) || 'auto';
    const effort = [active?.reasoningEffort, conv?.effectiveReasoningEffort, eff?.reasoningEffort, prefEffort, state.configDefaults?.model_reasoning_effort]
      .find((value) => value && value !== AGENT_AUTO) || 'auto';
    const idleSmartModel = !active && smartModel;
    const idleSmartEffort = !active && smartEffort;
    const mName = idleSmartModel ? '按需' : shortModel(model);
    const effortTag = idleSmartEffort ? `按需≤${cap}` : effort;
    const modelTitle = idleSmartModel ? '按需分配' : model;
    const effortTitle = idleSmartEffort ? `按需分配（最高 ${cap}）` : effort;
    const qPri = state.quota?.primary;
    const qSec = state.quota?.secondary;
    const qPriRemaining = qPri?.remainingPercent;
    const qSecRemaining = qSec?.remainingPercent;
    const showSecondary = qSecRemaining != null && (qPriRemaining == null || (qSecRemaining <= 20 && qSecRemaining <= qPriRemaining)
      || (qSecRemaining <= 35 && qSecRemaining < qPriRemaining));
    const qBadgeWin = showSecondary ? qSec : (qPriRemaining != null ? qPri : null);
    const quotaBlocked = state.quota?.ordinaryUsageAllowed === false;
    const quotaWarning = quotaBlocked || qBadgeWin?.remainingPercent <= 15;
    const qText = qBadgeWin
      ? `${quotaWinLabel(qBadgeWin, true, showSecondary ? '周' : '5h')} ${qBadgeWin.remainingPercent}%${quotaWarning ? '!' : ''}`
      : (quotaBlocked ? '额度受限!' : '');

    const label = active ? `Codex · ${mName} · ${fmtDur(getLiveElapsedMs(active))}` : `Codex · ${mName}`;
    const now = Date.now();
    const failureAge = now - Date.parse(latestHist?.finishedAt);
    const recentFailure = latestHist?.status === 'failed' && failureAge >= 0 && failureAge < 30_000;
    const statusClass = active ? ' running' : recentFailure ? ' failed' : '';
    const failure = cid ? failedAccess.get(cid) : failedDraftAccess.get(draftKey);
    const accessError = failure?.expiresAt > now ? `开关切换失败：${failure.message}` : '';
    const hideFailure = failedCapsuleHide.get(cid);
    const hideError = hideFailure?.expiresAt > now ? `隐藏悬浮胶囊失败：${hideFailure.message}` : '';
    const phase = active?.phase ? (PHASE_LABELS[active.phase] || active.phase) : '';
    const streamTps = active?.speed?.streamTps;
    const tps = streamTps || active?.speed?.currentTps;
    const speedText = Number.isFinite(tps) && tps > 0 ? `${tps.toFixed(1)} tok/s` : '';
    const speedKind = streamTps ? (active.speed.estimated ? '流式估算' : '实时') : '上轮实测';
    const runningTool = ['running_command', 'running_tool', 'editing_files'].includes(active?.phase);
    const activity = runningTool ? phase : (speedText || phase || (active ? '运行中' : ''));
    const lastStep = (active || latestHist)?.lastStep;
    const recentError = recentFailure && (latestHist.errorPreview || latestHist.error);
    const title = [
      '点击直接打开右侧 Codex Bridge 面板',
      `模型：${modelTitle} · 思考档位：${effortTitle}`,
      `当前阶段：${active ? (phase || '运行中') : (recentFailure ? '任务失败' : '空闲')}`,
      speedText && `输出速度：${speedText}（${speedKind}）`,
      lastStep && `最近步骤：${lastStep}`,
      recentError && `最近错误：${String(recentError).slice(0, 160)}`,
      describeQuotaWindow(qPri, '5h 窗口'),
      describeQuotaWindow(qSec, '7 天周额度'),
      `配额更新：${formatQuotaTime(state.quota?.fetchedAt) || '暂无时间'}`,
      quotaBlocked && '当前额度已受限',
      accessError,
      hideError,
    ].filter(Boolean).join('\n');

    const pending = cid ? pendingAccess.has(cid) : pendingNewAccessOptimistic.has(draftKey);
    const draftTitle = isOn
      ? (state.settings?.defaultCodexEnabled ? '发送首条消息时默认开启 Codex，点击预暂停' : '新建对话已预开启 Codex（发送首条消息后自动生效，点击取消）')
      : (state.settings?.defaultCodexEnabled ? '新建对话已预暂停 Codex（发送首条消息后自动生效，点击取消）' : '为即将新建的对话预先开启 Codex');
    const switchTitle = accessError || (cid
      ? (isOn ? '关闭当前对话的 Codex 调用' : '开启当前对话的 Codex 调用')
      : draftTitle);
    const refreshTitle = failedQuotaRefreshFor === cid ? '额度刷新失败，点击重试' : '立即刷新 Codex 剩余额度';
    const hideTitle = hideError || (cid
      ? '隐藏悬浮胶囊（可在右侧 Codex Bridge 面板一键恢复）'
      : '隐藏此欢迎窗口的悬浮胶囊');
    const sig = JSON.stringify([cid, themeCls, isOn, pending, switchTitle, statusClass, mName, effortTag, qText, refreshingQuota, refreshTitle, hideError]);
    if (sig === lastRenderSig && capsuleRoot.firstChild) {
      const labelEl = capsuleShadow.getElementById('cap-label');
      if (labelEl && labelEl.textContent !== label) labelEl.textContent = label;
      const activityEl = capsuleShadow.getElementById('cap-activity');
      if (activityEl && activityEl.textContent !== activity) activityEl.textContent = activity;
      const button = capsuleShadow.getElementById('cap-btn');
      if (button?.getAttribute('title') !== title) button?.setAttribute('title', title);
      return;
    }
    lastRenderSig = sig;

    capsuleRoot.innerHTML = `
      <div class="${themeCls}">
        <div class="pill-wrap${statusClass}${accessError || hideError ? ' access-error' : ''}">
          <button type="button" role="switch" aria-checked="${isOn}" aria-label="当前对话的 Codex 开关" class="pill-switch ${isOn ? 'is-on' : ''}" id="cap-switch" ${pending ? 'disabled' : ''} title="${esc(switchTitle)}">
            <span>${isOn ? '开' : '关'}${accessError ? ' !' : ''}</span>
          </button>
          <button type="button" class="pill" id="cap-btn" title="${esc(title)}">
            <svg class="brand-icon${active ? ' running' : ''}" width="12.5" height="12.5" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="currentColor" fill-rule="evenodd" d="M4.3667 4.8666A5.9379 5.9379 0 0 1 14.357 1.8265A5.9379 5.9379 0 0 1 21.985 8.9582A5.9379 5.9379 0 0 1 19.6228 19.1301A5.9379 5.9379 0 0 1 9.6325 22.1703A5.9379 5.9379 0 0 1 2.0045 15.0385A5.9379 5.9379 0 0 1 4.3667 4.8666ZM11.9958 15.1527L14.727 13.5746L14.7259 10.4203L11.9937 8.844L9.2625 10.4221L9.2635 13.5764ZM7.7541 12.672L7.7579 5.975A0.9833 0.9833 0 0 1 8.2512 5.1231L12.7874 2.5161C11.7756 1.7898 10.8131 1.6687 10.1347 1.6687C7.5388 1.6687 5.6987 3.9874 5.699 6.1213L5.6998 11.2316A0.4277 0.4277 0 0 0 5.9125 11.6013ZM9.291 8.6627L15.0927 5.3175A0.9833 0.9833 0 0 1 16.0771 5.3187L20.603 7.9437C20.726 6.7043 20.3496 5.8102 20.0104 5.2227C18.7125 2.9746 15.7844 2.5403 13.9366 3.6076L9.5113 6.1634A0.4277 0.4277 0 0 0 9.2976 6.5325ZM13.5317 7.989L19.3295 11.3408A0.9833 0.9833 0 0 1 19.8207 12.194L19.8103 17.426C20.9452 16.9128 21.5313 16.1399 21.8705 15.5523C23.1684 13.3042 22.0805 10.5513 20.2323 9.4846L15.8062 6.9302A0.4277 0.4277 0 0 0 15.3798 6.9296ZM16.2354 11.3247L16.2316 18.0217A0.9833 0.9833 0 0 1 15.7383 18.8736L11.202 21.4806C12.2139 22.2069 13.1764 22.328 13.8548 22.328C16.4507 22.328 18.2908 20.0093 18.2905 17.8754L18.2896 12.7651A0.4277 0.4277 0 0 0 18.0769 12.3955ZM14.6984 15.3341L8.8968 18.6792A0.9833 0.9833 0 0 1 7.9124 18.678L3.3865 16.053C3.2635 17.2924 3.6398 18.1865 3.9791 18.7741C5.277 21.0221 8.2051 21.4564 10.0529 20.3892L14.4782 17.8333A0.4277 0.4277 0 0 0 14.6919 17.4643ZM10.4578 16.0077L4.66 12.6559A0.9833 0.9833 0 0 1 4.1688 11.8027L4.1792 6.5707C3.0443 7.0839 2.4582 7.8569 2.119 8.4444C0.8211 10.6925 1.909 13.4455 3.7572 14.5121L8.1833 17.0665A0.4277 0.4277 0 0 0 8.6097 17.0672Z"/>
            </svg>
            <span id="cap-label">${esc(label)}</span>
            <span class="pill-tag">${esc(effortTag)}</span>
            <span class="pill-quota${quotaWarning ? ' is-warning' : ''}">${esc(qText)}</span>
            <span class="pill-activity" id="cap-activity">${esc(activity)}</span>
          </button>
          <button type="button" class="pill-refresh ${refreshingQuota ? 'is-spinning' : ''}" id="cap-refresh" ${refreshingQuota ? 'disabled' : ''} title="${refreshTitle}" aria-label="刷新额度" aria-busy="${refreshingQuota}">
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              <path d="M13.5 8a5.5 5.5 0 1 1-1.4-3.67"/>
              <path d="M13.5 2.5v2.6h-2.6"/>
            </svg>
          </button>
          <button type="button" class="pill-hide" id="cap-hide" title="${esc(hideTitle)}" aria-label="隐藏悬浮胶囊">
            <svg viewBox="0 0 16 16" width="13" height="13" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true">
              <path d="M4 4l8 8m0-8-8 8"/>
            </svg>
          </button>
        </div>
      </div>
    `;
    capsuleShadow.getElementById('cap-switch')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void toggleCodexAccess();
    });
    capsuleShadow.getElementById('cap-btn')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void openRightSidebar();
    });
    capsuleShadow.getElementById('cap-refresh')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void refreshCodexQuota();
    });
    capsuleShadow.getElementById('cap-hide')?.addEventListener('click', (e) => {
      e.stopPropagation();
      void hideCapsule();
    });
  }

  function handleRouteChange() {
    if (disposed) return;
    const cid = getCurrentConversationId();
    const previousCid = lastObservedCid;
    lastObservedCid = cid;
    if (!cid) lastObservedDraftKey = getCurrentDraftKey();
    if (previousCid === null && cid && !getConvSummary(cid)) {
      const draftEnabled = getDraftAccessOverride(lastObservedDraftKey);
      if (typeof draftEnabled === 'boolean') void writeConversationAccess(cid, draftEnabled, lastObservedDraftKey);
    }
    if (previousCid !== undefined && previousCid !== cid && cfg.token) {
      const query = cid ? '?conversationId=' + encodeURIComponent(cid) : '';
      void apiCall('/api/state' + query).then((next) => {
        if (!disposed && getCurrentConversationId() === cid && next?.codexAccess?.conversationId === cid) {
          window[GLOBAL_KEY]?.updateState(next);
        }
      }).catch(() => {}); // The periodic CDP snapshot also follows navigation.
    }
    ensureMounted();
    fitCapsule();
    renderCapsule();
    syncLiveTick();
  }

  handleRouteChange();
  window.addEventListener('resize', fitCapsule);
  window.addEventListener('popstate', handleRouteChange);
  window.addEventListener('hashchange', handleRouteChange);
  window.navigation?.addEventListener('currententrychange', handleRouteChange);
  // pushState and replaceState on older hosts are also observed by the existing docking timer.
  dockTimer = setInterval(() => {
    const now = Date.now();
    for (const failures of [failedAccess, failedDraftAccess, failedCapsuleHide]) {
      for (const [cid, failure] of failures) {
        if (failure.expiresAt <= now) failures.delete(cid);
      }
    }
    handleRouteChange();
  }, 1500);

  window[GLOBAL_KEY] = {
    version: cfg.version || '1.4.0',
    isOpen: () => false,
    getState: () => state,
    getStateReceivedAt: () => stateReceivedAt,
    updateState(next) {
      if (disposed || !next) return;
      const incomingSummaries = next.conversationStates;
      // A CDP snapshot can be in flight when the access write is acknowledged over HTTP.
      const pendingNewAccess = next.pendingNewAccess;
      const pendingNewAccessRevision = next.pendingNewAccessRevision;
      next.pendingNewAccess = state.pendingNewAccess;
      next.pendingNewAccessRevision = state.pendingNewAccessRevision;
      if ((next.windowVisibilityRevision ?? 0) < state.windowVisibilityRevision) {
        next.windowCapsuleVisible = state.windowCapsuleVisible;
        next.windowVisibilityRevision = state.windowVisibilityRevision;
      }
      state = next;
      applyPendingNewAccess({ pendingNewAccess, pendingNewAccessRevision });
      stateReceivedAt = Date.now();
      // HTTP acknowledgements can arrive ahead of an older CDP snapshot already in flight.
      for (const acknowledgements of [acknowledgedAccess, acknowledgedCapsule]) {
        for (const [cid, summary] of acknowledgements) {
          if (incomingSummaries?.[cid]?.updatedAt >= summary.updatedAt) acknowledgements.delete(cid);
          else if ((getConvSummary(cid)?.updatedAt ?? -Infinity) < summary.updatedAt) {
            setConvSummary(cid, summary);
            displayAccess(cid, summary.enabled);
          }
        }
      }
      for (const [cid, enabled] of pendingAccess) displayAccess(cid, enabled);
      handleRouteChange();
    },
    deliverRpcResponses,
    dispose() {
      disposed = true;
      clearInterval(dockTimer);
      syncLiveTick();
      window.removeEventListener('resize', fitCapsule);
      window.removeEventListener('popstate', handleRouteChange);
      window.removeEventListener('hashchange', handleRouteChange);
      window.navigation?.removeEventListener('currententrychange', handleRouteChange);
      unmountCapsule();
      try { document.getElementById(PORTAL_ID)?.remove(); } catch {}
      delete window[GLOBAL_KEY];
    },
  };
})();
