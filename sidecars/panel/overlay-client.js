/**
 * @fileoverview Self-contained Floating Capsule injected into Antigravity main windows via CDP.
 */
(() => {
  const GLOBAL_KEY = '__AGYCodexBridgeOverlay';
  const CONFIG_KEY = '__AGYCodexBridgeConfig';
  const CAPSULE_ID = 'agy-codex-bridge-capsule';
  const PORTAL_ID = 'agy-codex-bridge-portal';
  const USAGE_MONITOR_ID = 'ag-usage-monitor-capsule';

  // Dispose previous hot-reloaded instance cleanly while preserving cached state
  let carryState = null;
  try {
    const prev = window[GLOBAL_KEY];
    if (prev) {
      carryState = prev.getState?.() || null;
      prev.dispose?.();
    }
  } catch {}
  try {
    document.getElementById(CAPSULE_ID)?.remove();
    document.getElementById(PORTAL_ID)?.remove();
  } catch {}

  const cfg = (window[CONFIG_KEY] = window[CONFIG_KEY] || {});
  if (!Array.isArray(cfg.rpcQueue)) cfg.rpcQueue = [];
  if (!(cfg.rpcPending instanceof Map)) cfg.rpcPending = new Map();

  let state = carryState || {
    settings: {
      capsuleDockMode: 'dual',
      defaultCodexEnabled: false,
    },
    conversationStates: {},
    codexAccess: { enabled: false, conversationId: null },
    effectiveDefaults: { model: null, reasoningEffort: null, sandbox: 'workspace-write' },
    models: [],
    quota: null,
    activeJobs: [],
    history: [],
  };
  let disposed = false;
  let dockTimer = null;
  let lastRenderSig = '';
  let openingSidebar = false;
  let currentTheme = 'dark';
  const pendingAccess = new Map();
  const acknowledgedAccess = new Map();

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

  function getConvSummary(cid) {
    return cid && Object.hasOwn(state.conversationStates || {}, cid) ? state.conversationStates[cid] : null;
  }

  function isConversationEnabled(cid) {
    const conv = getConvSummary(cid);
    if (conv) return Boolean(conv.enabled);
    if (cid && state.codexAccess?.conversationId === cid) return Boolean(state.codexAccess.enabled);
    return Boolean(state.settings?.defaultCodexEnabled);
  }

  function displayAccess(cid, enabled) {
    state.conversationStates = { ...state.conversationStates, [cid]: { ...getConvSummary(cid), conversationId: cid, enabled } };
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
      return Array.from(document.querySelectorAll('iframe[src*="agy-codex-bridge"], iframe[src*="agy-codex-cli-bridge"]')).some((frame) => {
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
      const cls = `${html?.className || ''} ${body?.className || ''}`.toLowerCase();
      if (cls.includes('light') && !cls.includes('dark')) return 'light';
      if (cls.includes('dark') || cls.includes('vs-dark') || cls.includes('hc-black')) return 'dark';
      const bg = window.getComputedStyle(body || html).backgroundColor || '';
      const m = bg.match(/rgba?\((\d+),\s*(\d+),\s*(\d+)/);
      if (m) {
        const lum = 0.299 * Number(m[1]) + 0.587 * Number(m[2]) + 0.114 * Number(m[3]);
        return lum > 140 ? 'light' : 'dark';
      }
    } catch {}
    return 'dark';
  }

  function shortModel(name) {
    const s = String(name || 'auto');
    return s.replace(/^gpt-/i, '').replace(/^codex-/i, '');
  }

  function fmtDur(ms) {
    const sec = Math.max(0, Number(ms || 0) / 1000);
    if (sec < 60) return `${sec.toFixed(1)}s`;
    const totalMin = Math.floor(sec / 60);
    if (totalMin < 60) return `${totalMin}m${Math.round(sec % 60)}s`;
    const h = Math.floor(totalMin / 60);
    return `${h}h${totalMin % 60}m`;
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
        reject(new Error('Bridge request timeout'));
      }, 6000);
      cfg.rpcPending.set(id, { timer, resolve, reject });
      cfg.rpcQueue.push({ id, path, method, body });
    });
  }

  async function apiCall(path, { method = 'GET', body } = {}) {
    if (cfg.transport === 'cdp') {
      return callViaCdp(path, method, body);
    }
    try {
      const res = await fetch(`http://127.0.0.1:${cfg.port}${path}`, {
        method,
        headers: {
          'X-Bridge-Token': cfg.token || '',
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(data?.error || `HTTP ${res.status}`);
      return data;
    } catch {
      cfg.transport = 'cdp';
      return callViaCdp(path, method, body);
    }
  }

  // Create capsule host
  const capsuleHost = document.createElement('div');
  capsuleHost.id = CAPSULE_ID;
  capsuleHost.style.cssText = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:0;';
  const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });

  const CAPSULE_CSS = `
    :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    * { box-sizing: border-box; }
    .theme-dark {
      color-scheme: dark;
      --cb-bg-pill: rgba(15, 23, 42, 0.94);
      --cb-bg-pill-hover: rgba(30, 41, 59, 0.98);
      --cb-border: #64748b;
      --cb-text: #f8fafc;
      --cb-muted: #cbd5e1;
      --cb-accent: #0284c7;
      --cb-accent-bg: rgba(56, 189, 248, 0.22);
      --cb-accent-tag: #e0f2fe;
      --cb-ok: #10b981;
      --cb-err: #fb7185;
    }
    .theme-light {
      color-scheme: light;
      --cb-bg-pill: #ffffff;
      --cb-bg-pill-hover: #f3f4f6;
      --cb-border: #94a3b8;
      --cb-text: #0f172a;
      --cb-muted: #334155;
      --cb-accent: #1d4ed8;
      --cb-accent-bg: #dbeafe;
      --cb-accent-tag: #1e3a8a;
      --cb-ok: #047857;
      --cb-err: #be123c;
    }
    .pill-wrap {
      display: inline-flex; align-items: center; border-radius: 999px;
      border: 1.5px solid var(--cb-border); background: var(--cb-bg-pill);
      backdrop-filter: blur(10px); overflow: hidden; -webkit-app-region: no-drag;
    }
    .pill-wrap:hover { border-color: var(--cb-accent); }
    .pill-switch {
      display: inline-flex; align-items: center; gap: 4px; height: 26px; padding: 0 9px;
      border: none; border-right: 1.5px solid var(--cb-border); cursor: pointer;
      font-size: 11px; font-weight: 800; color: #ffffff; background: var(--cb-err);
      white-space: nowrap; transition: filter 120ms ease;
    }
    .pill-switch.is-on { background: var(--cb-ok); }
    .pill-switch:hover { filter: brightness(1.08); }
    .pill {
      display: inline-flex; align-items: center; gap: 7px; height: 26px; padding: 0 10px;
      border: none; background: transparent;
      color: var(--cb-text); font-size: 12px; font-weight: 600; cursor: pointer;
      user-select: none; transition: background 140ms ease;
      white-space: nowrap; -webkit-app-region: no-drag;
    }
    .pill:hover { background: var(--cb-bg-pill-hover); }
    .dot { width: 8px; height: 8px; border-radius: 50%; background: var(--cb-ok); flex-shrink: 0; }
    .dot.running { background: var(--cb-accent); box-shadow: 0 0 0 3px var(--cb-accent-bg); animation: pulse 1.3s infinite; }
    .dot.failed { background: var(--cb-err); }
    @keyframes pulse { 0%,100% { transform: scale(1); opacity: 1; } 50% { transform: scale(1.28); opacity: .65; } }
    .pill-tag {
      padding: 1px 7px; border-radius: 999px; background: var(--cb-accent-bg);
      color: var(--cb-accent-tag); border: 1px solid var(--cb-accent); font-size: 11px; font-weight: 700;
    }
    .pill-quota { color: var(--cb-muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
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

  function ensureMounted() {
    if (disposed) return;
    const mode = state?.settings?.capsuleDockMode || 'dual';
    if (mode === 'composer') {
      const comp = findComposerToolbar();
      if (comp?.container && comp.refNode) {
        if (capsuleHost.parentElement !== comp.container || capsuleHost.nextElementSibling !== comp.refNode) {
          capsuleHost.style.cssText = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:0;margin-right:6px;';
          comp.container.insertBefore(capsuleHost, comp.refNode);
        }
        return;
      }
    }

    const titlebar = document.querySelector('[class*="@container/titlebar"]');
    const rightGroup = titlebar?.querySelector(':scope > div.shrink-0') || titlebar?.lastElementChild || null;
    if (rightGroup && rightGroup !== titlebar?.firstElementChild) {
      const umNode = rightGroup.querySelector(`#${USAGE_MONITOR_ID}`);
      const refNode = umNode || rightGroup.firstElementChild || null;
      if (capsuleHost.parentElement !== rightGroup || (refNode && capsuleHost.nextElementSibling !== refNode)) {
        capsuleHost.style.cssText = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:0;margin-right:6px;';
        if (refNode) rightGroup.insertBefore(capsuleHost, refNode);
        else rightGroup.appendChild(capsuleHost);
      }
      return;
    }

    // Fallback fixed top-right pill
    if (!document.body.contains(capsuleHost)) {
      capsuleHost.style.cssText = 'position:fixed;top:9px;right:155px;z-index:2147482000;display:inline-flex;align-items:center;';
      document.body.appendChild(capsuleHost);
    }
  }

  async function toggleCodexAccess() {
    const cid = getCurrentConversationId();
    if (!cid) return openRightSidebar();
    if (pendingAccess.has(cid)) return;
    const nextEnabled = !isConversationEnabled(cid);
    pendingAccess.set(cid, nextEnabled);
    if (state.codexAccess?.conversationId !== cid) state.effectiveDefaults = {};
    state.codexAccess = { conversationId: cid, enabled: nextEnabled, scope: 'conversation' };
    displayAccess(cid, nextEnabled);
    renderCapsule();
    try {
      const res = await apiCall('/api/access', {
        method: 'POST',
        body: { conversationId: cid, enabled: nextEnabled },
      });
      if (res?.settings) state.settings = res.settings;
      const summary = res?.conversationStates?.[cid];
      if (summary) {
        state.conversationStates[cid] = summary;
        if (Number.isFinite(summary.updatedAt)) acknowledgedAccess.set(cid, summary);
      }
      displayAccess(cid, res?.codexAccess?.enabled ?? nextEnabled);
      if (state.codexAccess.conversationId === cid && res?.codexAccess) {
        state.codexAccess = res.codexAccess;
        if (res.effectiveDefaults) state.effectiveDefaults = res.effectiveDefaults;
      }
    } catch {
      displayAccess(cid, !nextEnabled);
    } finally {
      pendingAccess.delete(cid);
      renderCapsule();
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

  function renderCapsule() {
    const prefTheme = state?.settings?.uiTheme || 'auto';
    currentTheme = (prefTheme === 'dark' || prefTheme === 'light') ? prefTheme : detectTheme();
    const themeCls = currentTheme === 'light' ? 'theme-light' : 'theme-dark';
    const cid = getCurrentConversationId();
    const isOn = isConversationEnabled(cid);
    const active = cid ? (state.activeJobs || []).find((j) => j.conversationId === cid) || null : null;
    const latestHist = cid ? (state.history || []).find((h) => h.conversationId === cid) : null;
    const conv = getConvSummary(cid);
    const eff = cid && state.codexAccess?.conversationId === cid ? state.effectiveDefaults : null;
    const mName = shortModel(active?.model || conv?.effectiveModel || eff?.model || state.settings?.defaultModel || state.configDefaults?.model || 'auto');
    const effort = active?.reasoningEffort || conv?.effectiveReasoningEffort || eff?.reasoningEffort || state.settings?.defaultReasoningEffort || state.configDefaults?.model_reasoning_effort || 'auto';
    const qPri = state.quota?.primary;
    const qSec = state.quota?.secondary;
    const qBadgeWin = qPri?.remainingPercent != null ? qPri : (qSec?.remainingPercent != null ? qSec : null);
    const qText = qBadgeWin
      ? `${quotaWinLabel(qBadgeWin, true, qBadgeWin === qSec ? '周' : '5h')} ${qBadgeWin.remainingPercent}%`
      : '';

    let dotCls = isOn ? 'dot' : 'dot failed';
    let label = isOn ? `Codex · ${mName}` : `Codex 已关 · ${mName}`;
    if (active) {
      dotCls = 'dot running';
      label = `Codex 运行中 ${fmtDur(active.durationMs)} · ${mName}`;
    } else if (isOn && latestHist?.status === 'failed' && Date.now() - Date.parse(latestHist.finishedAt || 0) < 30000) {
      dotCls = 'dot failed';
    }

    const pending = pendingAccess.has(cid);
    const sig = `${cid}|${themeCls}|${isOn}|${pending}|${dotCls}|${label}|${effort}|${qText}`;
    if (sig === lastRenderSig && capsuleRoot.firstChild) return;
    lastRenderSig = sig;

    capsuleRoot.innerHTML = `
      <div class="${themeCls}">
        <div class="pill-wrap">
          <button type="button" class="pill-switch ${isOn ? 'is-on' : ''}" id="cap-switch" ${pending ? 'disabled' : ''} title="${isOn ? '当前对话允许并优先调用 Codex（开了就能用，点击关闭）' : '当前对话禁止调用 Codex（关了不能用，点击开启）'}">
            <span>${isOn ? '● 开' : '○ 关'}</span>
          </button>
          <button type="button" class="pill" id="cap-btn" title="点击直接打开右侧 Codex Bridge 面板">
            <span class="${dotCls}"></span>
            <span>${esc(label)}</span>
            <span class="pill-tag">${esc(effort)}</span>
            ${qText ? `<span class="pill-quota">${esc(qText)}</span>` : ''}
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
  }

  ensureMounted();
  renderCapsule();
  window.addEventListener('popstate', renderCapsule);
  window.addEventListener('hashchange', renderCapsule);
  window.navigation?.addEventListener('currententrychange', renderCapsule);
  let routeFrame = null;
  if (!window.navigation && window.requestAnimationFrame) {
    // Older hosts do not emit a navigation event for history.pushState/replaceState.
    let pathname = window.location.pathname;
    const checkRoute = () => {
      if (pathname !== window.location.pathname) {
        pathname = window.location.pathname;
        renderCapsule();
      }
      routeFrame = window.requestAnimationFrame(checkRoute);
    };
    routeFrame = window.requestAnimationFrame(checkRoute);
  }
  dockTimer = setInterval(() => {
    ensureMounted();
    renderCapsule();
  }, 1500);

  window[GLOBAL_KEY] = {
    version: cfg.version || '1.1.0',
    isOpen: () => false,
    getState: () => state,
    updateState(next) {
      if (disposed || !next) return;
      state = next;
      // HTTP acknowledgements can arrive ahead of an older CDP snapshot already in flight.
      for (const [cid, summary] of acknowledgedAccess) {
        if (getConvSummary(cid)?.updatedAt >= summary.updatedAt) acknowledgedAccess.delete(cid);
        else {
          state.conversationStates = { ...state.conversationStates, [cid]: summary };
          displayAccess(cid, summary.enabled);
        }
      }
      for (const [cid, enabled] of pendingAccess) displayAccess(cid, enabled);
      ensureMounted();
      renderCapsule();
    },
    deliverRpcResponses,
    dispose() {
      disposed = true;
      clearInterval(dockTimer);
      window.removeEventListener('popstate', renderCapsule);
      window.removeEventListener('hashchange', renderCapsule);
      window.navigation?.removeEventListener('currententrychange', renderCapsule);
      if (routeFrame !== null) window.cancelAnimationFrame(routeFrame);
      try { capsuleHost.remove(); } catch {}
      try { document.getElementById(PORTAL_ID)?.remove(); } catch {}
      delete window[GLOBAL_KEY];
    },
  };
})();
