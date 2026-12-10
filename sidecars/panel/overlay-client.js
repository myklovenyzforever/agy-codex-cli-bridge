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
  const TOPBAR_SLOT_STYLE = 'margin-left:auto;display:inline-flex;align-items:center;gap:6px;padding-right:4px;height:100%;flex:none;white-space:nowrap;-webkit-app-region:no-drag;';
  const HOST_STYLE = 'display:inline-flex;align-items:center;z-index:2147482000;flex:none;width:max-content;-webkit-app-region:no-drag;';
  const DOCK_STYLE = 'position:relative;' + HOST_STYLE;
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
  let openingSidebar = false;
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

  function acknowledgeAccess(cid, summary) {
    if (!summary || getConvSummary(cid)?.updatedAt > summary.updatedAt) return;
    setConvSummary(cid, summary);
    if (Number.isFinite(summary.updatedAt)) acknowledgedAccess.set(cid, summary);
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
    if (totalMin < 60) return `${totalMin}m${Math.floor(sec % 60)}s`;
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
      liveTickTimer ??= setInterval(() => {
        const current = getCurrentConversationId();
        if (current !== lastObservedCid) handleRouteChange();
        else updateDuration(currentWindowJob(current));
      }, 200);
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
  const dockProbe = document.createElement('div');
  let observedSlot = null;
  const dockObserver = typeof ResizeObserver === 'function' ? new ResizeObserver(ensureMounted) : null;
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
      display: flex; width: max-content; border-radius: 99px; white-space: nowrap;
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
      height: 24px; display: inline-flex; align-items: center; flex: none; border-radius: inherit;
      border: 1px solid var(--cap-edge); background: var(--cap-fill); -webkit-app-region: no-drag;
    }
    .pill-wrap.failed, .pill-wrap.access-error { border-color: var(--cap-error); }
    button {
      display: inline-flex; align-items: center; justify-content: center; height: 100%; flex: none;
      padding: 0 4px; border: 0; background: transparent; color: var(--cap-muted);
      font-weight: 500; font-family: inherit; font-size: 11.5px; line-height: 1;
      font-variant-numeric: tabular-nums; white-space: nowrap; cursor: pointer;
      transition: background .15s, color .15s, opacity .15s;
    }
    button:hover { background: var(--cap-hover); color: var(--cap-text); }
    button:focus-visible { outline: 2px solid var(--cap-focus); outline-offset: -2px; }
    button:disabled, button[aria-busy="true"] { cursor: progress; }
    .pill-switch { gap: 3px; padding-inline: 6px 4px; border-radius: 99px 0 0 99px; }
    .pill-switch::before { content: ""; width: 6px; height: 6px; border-radius: 50%; border: 1px solid currentColor; box-sizing: border-box; }
    .pill-switch.is-on {
      color: light-dark(#065f46, #86efc7);
      background: light-dark(rgba(16, 185, 129, .12), rgba(16, 185, 129, .18));
    }
    .pill-switch.is-on::before { background: currentColor; }
    .pill-wrap.running .pill-switch::before { background: #10b981; border-color: #10b981; animation: cap-breathe 2s ease-in-out infinite; }
    .pill { gap: 3px; padding-inline: 3px 5px; border-radius: 0 99px 99px 0; }
    #cap-logo, #cap-model { color: var(--cap-text); }
    .brand-icon { width: 12.5px; height: 12.5px; flex: none; }
    .pill-tag { padding: 2px 3px; font-size: 11px; border-radius: 4px; background: var(--cap-hover); }
    .pill-quota, #cap-duration, #cap-speed { font-size: 11px; color: var(--cap-muted); }
    .pill-quota { position: relative; border-inline: 1px solid var(--cap-edge); }
    .pill-quota.is-warning { --cap-muted: var(--cap-error); color: var(--cap-error); }
    .pill-quota[aria-busy="true"] { color: transparent; }
    .pill-quota[aria-busy="true"]::after {
      content: ""; position: absolute; width: 10px; height: 10px;
      border: 1.5px solid var(--cap-muted); border-inline-end-color: transparent; border-radius: 50%;
      animation: cap-spin .75s linear infinite;
    }
    #cap-duration:empty, #cap-speed:empty { display: none; }
    @keyframes cap-spin { to { transform: rotate(360deg); } }
    @keyframes cap-breathe { 50% { opacity: .5; } }
    @media (prefers-reduced-motion: reduce) {
      *, *::before, *::after { animation: none !important; transition: none !important; }
    }
    @media (forced-colors: active) {
      .pill-switch[aria-checked="true"]::before { background: Highlight; forced-color-adjust: none; }
    }
  `;

  capsuleShadow.innerHTML = `<style>${CAPSULE_CSS}</style><div id="root"></div>`;
  const capsuleRoot = capsuleShadow.getElementById('root');
  capsuleRoot.innerHTML = `
    <div class="pill-wrap">
      <button type="button" id="cap-switch" class="pill-switch" role="switch" aria-label="当前对话的 Codex 开关"></button>
      <button type="button" id="cap-logo" aria-label="打开右侧 Codex Bridge 面板" title="打开右侧 Codex Bridge 面板">
        <svg class="brand-icon" width="12.5" height="12.5" viewBox="0 0 24 24" aria-hidden="true">
          <path fill="currentColor" fill-rule="evenodd" d="M4.3667 4.8666A5.9379 5.9379 0 0 1 14.357 1.8265A5.9379 5.9379 0 0 1 21.985 8.9582A5.9379 5.9379 0 0 1 19.6228 19.1301A5.9379 5.9379 0 0 1 9.6325 22.1703A5.9379 5.9379 0 0 1 2.0045 15.0385A5.9379 5.9379 0 0 1 4.3667 4.8666ZM11.9958 15.1527L14.727 13.5746L14.7259 10.4203L11.9937 8.844L9.2625 10.4221L9.2635 13.5764ZM7.7541 12.672L7.7579 5.975A0.9833 0.9833 0 0 1 8.2512 5.1231L12.7874 2.5161C11.7756 1.7898 10.8131 1.6687 10.1347 1.6687C7.5388 1.6687 5.6987 3.9874 5.699 6.1213L5.6998 11.2316A0.4277 0.4277 0 0 0 5.9125 11.6013ZM9.291 8.6627L15.0927 5.3175A0.9833 0.9833 0 0 1 16.0771 5.3187L20.603 7.9437C20.726 6.7043 20.3496 5.8102 20.0104 5.2227C18.7125 2.9746 15.7844 2.5403 13.9366 3.6076L9.5113 6.1634A0.4277 0.4277 0 0 0 9.2976 6.5325ZM13.5317 7.989L19.3295 11.3408A0.9833 0.9833 0 0 1 19.8207 12.194L19.8103 17.426C20.9452 16.9128 21.5313 16.1399 21.8705 15.5523C23.1684 13.3042 22.0805 10.5513 20.2323 9.4846L15.8062 6.9302A0.4277 0.4277 0 0 0 15.3798 6.9296ZM16.2354 11.3247L16.2316 18.0217A0.9833 0.9833 0 0 1 15.7383 18.8736L11.202 21.4806C12.2139 22.2069 13.1764 22.328 13.8548 22.328C16.4507 22.328 18.2908 20.0093 18.2905 17.8754L18.2896 12.7651A0.4277 0.4277 0 0 0 18.0769 12.3955ZM14.6984 15.3341L8.8968 18.6792A0.9833 0.9833 0 0 1 7.9124 18.678L3.3865 16.053C3.2635 17.2924 3.6398 18.1865 3.9791 18.7741C5.277 21.0221 8.2051 21.4564 10.0529 20.3892L14.4782 17.8333A0.4277 0.4277 0 0 0 14.6919 17.4643ZM10.4578 16.0077L4.66 12.6559A0.9833 0.9833 0 0 1 4.1688 11.8027L4.1792 6.5707C3.0443 7.0839 2.4582 7.8569 2.119 8.4444C0.8211 10.6925 1.909 13.4455 3.7572 14.5121L8.1833 17.0665A0.4277 0.4277 0 0 0 8.6097 17.0672Z"/>
        </svg>
      </button>
      <button type="button" id="cap-refresh" class="pill-quota"></button>
      <button type="button" id="cap-btn" class="pill">
        <span id="cap-model"></span>
        <span class="pill-tag"></span>
        <span id="cap-duration"></span>
        <span id="cap-speed"></span>
      </button>
    </div>
  `;
  const wrap = capsuleRoot.querySelector('.pill-wrap');
  const switchButton = capsuleShadow.getElementById('cap-switch');
  const refreshButton = capsuleShadow.getElementById('cap-refresh');
  const panelButton = capsuleShadow.getElementById('cap-btn');
  const modelLabel = capsuleShadow.getElementById('cap-model');
  const effortLabel = capsuleRoot.querySelector('.pill-tag');
  const durationLabel = capsuleShadow.getElementById('cap-duration');
  const speedLabel = capsuleShadow.getElementById('cap-speed');

  for (const [button, action] of [
    [switchButton, toggleCodexAccess], [capsuleShadow.getElementById('cap-logo'), openRightSidebar],
    [refreshButton, refreshCodexQuota], [panelButton, openRightSidebar],
  ]) {
    button.addEventListener('click', (event) => {
      event.stopPropagation();
      void action();
    });
  }

  function setText(node, text) {
    if (node.textContent !== text) node.textContent = text;
  }

  function setAttribute(node, name, value) {
    if (node.getAttribute(name) !== value) node.setAttribute(name, value);
  }

  function updateDuration(job) {
    setText(durationLabel, job ? fmtDur(getLiveElapsedMs(job)) : '');
  }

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

  function observeDock(slot) {
    if (!dockObserver || slot === observedSlot) return;
    dockObserver.disconnect();
    observedSlot = slot;
    if (slot) {
      for (const node of [slot.parentElement, slot, capsuleHost]) dockObserver.observe(node);
    }
  }

  function dockInMenuBar(menuBar) {
    const focus = capsuleShadow.activeElement;
    let slot = menuBar.querySelector(`#${TOPBAR_SLOT_ID}`) || document.getElementById(TOPBAR_SLOT_ID);
    if (!slot) {
      slot = document.createElement('div');
      slot.id = TOPBAR_SLOT_ID;
    }
    if (slot.parentElement !== menuBar || menuBar.lastElementChild !== slot) menuBar.appendChild(slot);
    setDockStyle(slot, TOPBAR_SLOT_STYLE);
    // Measure the in-flow position without moving a focused floating capsule.
    const floating = capsuleHost.parentElement === document.body;
    const anchor = floating ? dockProbe : capsuleHost;
    if (floating) setDockStyle(dockProbe, `flex:none;width:${capsuleHost.getBoundingClientRect().width}px;`);
    else setDockStyle(capsuleHost, DOCK_STYLE);
    if (slot.lastElementChild !== anchor) slot.appendChild(anchor);
    const bar = menuBar.getBoundingClientRect?.();
    const box = anchor.getBoundingClientRect?.();
    if (floating) dockProbe.remove();
    const row = menuBar.parentElement?.getBoundingClientRect?.();
    const right = bar && Math.min(bar.right, row?.right ?? Infinity, window.innerWidth);
    const clipped = box?.width && bar?.width && (box.left < Math.max(0, bar.left, row?.left ?? 0) || box.right > right);
    if (clipped) {
      const left = Math.max(0, right - box.width - 4);
      setDockStyle(capsuleHost, `position:fixed;top:${Math.ceil(bar.bottom) + 4}px;left:${left}px;${HOST_STYLE}`);
    } else if (floating) {
      setDockStyle(capsuleHost, DOCK_STYLE);
    }
    const parent = clipped ? document.body : slot;
    if (capsuleHost.parentElement !== parent) parent.appendChild(capsuleHost);
    if (focus && capsuleShadow.activeElement !== focus) focus.focus({ preventScroll: true });
    observeDock(slot);
  }

  function isDefaultCapsuleVisible(settings) {
    return settings?.enableWindowOverlay !== false && settings?.capsuleDockMode !== 'sidebar';
  }

  function isCurrentCapsuleVisible(cid) {
    const defaultVisible = isDefaultCapsuleVisible(state.settings);
    if (!cid) return state.windowCapsuleVisible ?? defaultVisible;
    const conv = getConvSummary(cid);
    if (typeof conv?.capsuleVisible === 'boolean') return conv.capsuleVisible;
    return typeof conv?.effectiveCapsuleVisible === 'boolean' ? conv.effectiveCapsuleVisible : defaultVisible;
  }

  function unmountCapsule() {
    observeDock(null);
    capsuleHost.remove();
    removeEmptyTopbarSlot();
  }

  function ensureMounted() {
    if (disposed) return;
    if (!isCurrentCapsuleVisible(getCurrentConversationId())) {
      unmountCapsule();
      return;
    }
    if (state.settings?.capsuleDockMode !== 'composer') {
      const menuBar = document.querySelector('[data-testid="title-menu-bar"]');
      if (menuBar) {
        dockInMenuBar(menuBar);
        return;
      }
    }
    observeDock(null);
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
      setDockStyle(capsuleHost, `position:fixed;top:${top}px;inset-inline-end:max(8px,env(safe-area-inset-right));${HOST_STYLE}`);
      if (capsuleHost.parentElement !== document.body) document.body.appendChild(capsuleHost);
    }
    removeEmptyTopbarSlot();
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
      acknowledgeAccess(cid, summary);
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
      : (quotaBlocked ? '额度受限!' : '--%');

    const now = Date.now();
    const failureAge = now - Date.parse(latestHist?.finishedAt);
    const recentFailure = latestHist?.status === 'failed' && failureAge >= 0 && failureAge < 30_000;
    const failure = cid ? failedAccess.get(cid) : failedDraftAccess.get(draftKey);
    const accessError = failure?.expiresAt > now ? `开关切换失败：${failure.message}` : '';
    const phase = active?.phase ? (PHASE_LABELS[active.phase] || active.phase) : '';
    const speed = active?.speed;
    const tps = [speed?.streamTps, speed?.currentTps, speed?.avgTps].find((n) => Number.isFinite(n) && n > 0);
    const speedText = tps ? `${tps.toFixed(1)} tok/s` : '';
    const speedKind = tps === speed?.streamTps ? (speed?.estimated ? '流式估算' : '实时')
      : tps === speed?.currentTps ? '上轮实测' : '平均';
    const lastStep = (active || latestHist)?.lastStep;
    const recentError = recentFailure && (latestHist.errorPreview || latestHist.error);
    const quotaDetails = [
      describeQuotaWindow(qPri, '5h 窗口'),
      describeQuotaWindow(qSec, '7 天周额度'),
      `配额更新：${formatQuotaTime(state.quota?.fetchedAt) || '暂无时间'}`,
      quotaBlocked && '当前额度已受限',
    ].filter(Boolean).join('\n');
    const title = [
      '点击直接打开右侧 Codex Bridge 面板',
      `模型：${modelTitle} · 思考档位：${effortTitle}`,
      `当前阶段：${active ? (phase || '运行中') : (recentFailure ? '任务失败' : '空闲')}`,
      speedText && `输出速度：${speedText}（${speedKind}）`,
      lastStep && `最近步骤：${lastStep}`,
      recentError && `最近错误：${String(recentError).slice(0, 160)}`,
      quotaDetails,
      accessError,
    ].filter(Boolean).join('\n');

    const pending = cid ? pendingAccess.has(cid) : pendingNewAccessOptimistic.has(draftKey);
    const draftTitle = isOn
      ? (state.settings?.defaultCodexEnabled ? '发送首条消息时默认开启 Codex，点击预暂停' : '新建对话已预开启 Codex（发送首条消息后自动生效，点击取消）')
      : (state.settings?.defaultCodexEnabled ? '新建对话已预暂停 Codex（发送首条消息后自动生效，点击取消）' : '为即将新建的对话预先开启 Codex');
    const switchTitle = accessError || (cid
      ? (isOn ? '关闭当前对话的 Codex 调用' : '开启当前对话的 Codex 调用')
      : draftTitle);
    const refreshHint = refreshingQuota ? '正在刷新 Codex 剩余额度'
      : failedQuotaRefreshFor === cid ? '额度刷新失败，点击重试' : '立即刷新 Codex 剩余额度';

    setAttribute(capsuleRoot, 'class', themeCls);
    wrap.classList.toggle('running', Boolean(active));
    wrap.classList.toggle('failed', !active && recentFailure);
    wrap.classList.toggle('access-error', Boolean(accessError));
    switchButton.classList.toggle('is-on', isOn);
    switchButton.disabled = pending;
    setAttribute(switchButton, 'aria-checked', String(isOn));
    setAttribute(switchButton, 'title', switchTitle);
    setText(switchButton, isOn ? '开' : '关');

    refreshButton.classList.toggle('is-warning', quotaWarning);
    setAttribute(refreshButton, 'title', refreshHint + '\n' + quotaDetails);
    setAttribute(refreshButton, 'aria-label', `${refreshHint}，${qText}`);
    setAttribute(refreshButton, 'aria-busy', String(refreshingQuota));
    // Native disabled would drop keyboard focus while the refresh request is in flight.
    setAttribute(refreshButton, 'aria-disabled', String(refreshingQuota));
    setText(refreshButton, qText);
    setAttribute(panelButton, 'title', title);
    setText(modelLabel, mName);
    setText(effortLabel, effortTag);
    setText(speedLabel, speedText);
    updateDuration(active);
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
    renderCapsule();
    ensureMounted();
    syncLiveTick();
  }

  handleRouteChange();
  window.addEventListener('popstate', handleRouteChange);
  window.addEventListener('hashchange', handleRouteChange);
  window.navigation?.addEventListener('currententrychange', handleRouteChange);
  // pushState and replaceState on older hosts are also observed by the existing docking timer.
  dockTimer = setInterval(() => {
    const now = Date.now();
    for (const failures of [failedAccess, failedDraftAccess]) {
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
      for (const [cid, summary] of acknowledgedAccess) {
        if (incomingSummaries?.[cid]?.updatedAt >= summary.updatedAt) acknowledgedAccess.delete(cid);
        else if ((getConvSummary(cid)?.updatedAt ?? -Infinity) < summary.updatedAt) {
          setConvSummary(cid, summary);
          displayAccess(cid, summary.enabled);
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
      window.removeEventListener('popstate', handleRouteChange);
      window.removeEventListener('hashchange', handleRouteChange);
      window.navigation?.removeEventListener('currententrychange', handleRouteChange);
      unmountCapsule();
      try { document.getElementById(PORTAL_ID)?.remove(); } catch {}
      delete window[GLOBAL_KEY];
    },
  };
})();
