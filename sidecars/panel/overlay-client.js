/**
 * @fileoverview Self-contained Floating Capsule injected into Antigravity main windows via CDP.
 */
(() => {
  const GLOBAL_KEY = '__AGYCodexBridgeOverlay';
  const CONFIG_KEY = '__AGYCodexBridgeConfig';
  const CAPSULE_ID = 'agy-codex-bridge-capsule';
  const PORTAL_ID = 'agy-codex-bridge-portal';
  const USAGE_MONITOR_ID = 'ag-usage-monitor-capsule';

  const TOPBAR_SLOT_ID = 'agy-bridge-topbar-slot';
  const TOPBAR_SLOT_STYLE = 'margin-left:auto;display:inline-flex;align-items:center;gap:6px;padding-right:8px;height:100%;flex-shrink:0;-webkit-app-region:no-drag;';
  const DOCK_STYLE = 'display:inline-flex;align-items:center;position:relative;z-index:2147482000;flex-shrink:0;-webkit-app-region:no-drag;';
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
  try {
    const prev = window[GLOBAL_KEY];
    if (prev) {
      carryState = prev.getState?.() || null;
      prev.dispose?.();
    }
  } catch {}
  try {
    document.getElementById(CAPSULE_ID)?.remove();
    removeEmptyTopbarSlot();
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
  const capsuleShadow = capsuleHost.attachShadow({ mode: 'open' });

  const CAPSULE_CSS = `
    :host { all: initial; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
    * { box-sizing: border-box; }
    .theme-dark, .theme-light { display: flex; }
    .theme-dark {
      color-scheme: dark;
      --cb-bg-pill: #0f172a;
      --cb-bg-pill-hover: #1e293b;
      --cb-border: #64748b;
      --cb-text: #f8fafc;
      --cb-muted: #cbd5e1;
      --cb-accent: #10a37f;
      --cb-accent-bg: rgba(16, 163, 127, .22);
      --cb-accent-tag: #a7f3d0;
      --cb-off: #e11d48;
      --cb-failed: #fb7185;
    }
    .theme-light {
      color-scheme: light;
      --cb-bg-pill: #ffffff;
      --cb-bg-pill-hover: #f3f4f6;
      --cb-border: #94a3b8;
      --cb-text: #0f172a;
      --cb-muted: #334155;
      --cb-accent: #059669;
      --cb-accent-bg: #d1fae5;
      --cb-accent-tag: #065f46;
      --cb-off: #dc2626;
      --cb-failed: #e87991;
    }
    .pill-wrap {
      height: 24px; border-radius: 999px; border: 1px solid var(--cb-border);
      display: inline-flex; align-items: center; overflow: hidden;
      background: var(--cb-bg-pill); -webkit-app-region: no-drag;
    }
    .pill-wrap:hover, .pill-wrap.running { border-color: var(--cb-accent); }
    .pill-wrap.running { box-shadow: 0 0 0 2px var(--cb-accent-bg); }
    .pill-wrap.failed { border-color: var(--cb-failed); }
    .pill-switch, .pill { font-family: inherit; line-height: 1; }
    .pill-switch {
      height: 100%; padding: 0 8px; font-size: 11px; font-weight: 700;
      display: inline-flex; align-items: center; gap: 3px; border: none;
      border-right: 1px solid var(--cb-border); cursor: pointer; white-space: nowrap;
      background: var(--cb-off); color: #ffffff;
    }
    .pill-switch.is-on { background: #059669; }
    .pill-switch:hover { filter: brightness(1.08); }
    .pill {
      height: 100%; padding: 0 9px; gap: 6px; font-size: 11.5px; font-weight: 600;
      display: inline-flex; align-items: center; white-space: nowrap; border: none;
      background: transparent; color: var(--cb-text); cursor: pointer; user-select: none;
    }
    .pill:hover { background: var(--cb-bg-pill-hover); }
    button:focus-visible { outline: 2px solid currentColor; outline-offset: -3px; }
    .brand-icon { width: 13px; height: 13px; flex: none; color: var(--cb-accent); }
    .theme-dark .brand-icon { color: #f8fafc; }
    .brand-icon.running { animation: pulse 1.3s ease-in-out infinite; }
    @keyframes pulse { 50% { transform: scale(1.12); opacity: .65; } }
    @media (prefers-reduced-motion: reduce) { .brand-icon.running { animation: none; } }
    .pill-tag {
      padding: 1px 6px; border-radius: 999px; background: var(--cb-accent-bg);
      color: var(--cb-accent-tag); border: 1px solid var(--cb-accent); font-size: 11px; font-weight: 700;
    }
    .pill-quota { color: var(--cb-muted); font-size: 11px; font-weight: 600; font-variant-numeric: tabular-nums; }
    .pill-quota:empty { display: none; }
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

  function ensureMounted() {
    if (disposed) return;
    const mode = state?.settings?.capsuleDockMode || 'dual';
    if (mode === 'composer') {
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
      setDockStyle(capsuleHost, 'position:fixed;top:4px;right:108px;z-index:2147482000;display:inline-flex;align-items:center;-webkit-app-region:no-drag;');
      if (capsuleHost.parentElement !== document.body) document.body.appendChild(capsuleHost);
    }
    removeEmptyTopbarSlot();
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

    const label = active ? `Codex · ${mName} · ${fmtDur(active.durationMs)}` : `Codex · ${mName}`;
    const failureAge = Date.now() - Date.parse(latestHist?.finishedAt);
    const recentFailure = latestHist?.status === 'failed' && failureAge >= 0 && failureAge < 30_000;
    const statusClass = active ? ' running' : recentFailure ? ' failed' : '';

    const pending = pendingAccess.has(cid);
    const sig = `${cid}|${themeCls}|${isOn}|${pending}|${statusClass}|${label}|${effort}|${qText}`;
    if (sig === lastRenderSig && capsuleRoot.firstChild) return;
    lastRenderSig = sig;

    capsuleRoot.innerHTML = `
      <div class="${themeCls}">
        <div class="pill-wrap${statusClass}">
          <button type="button" role="switch" aria-checked="${isOn}" aria-label="当前对话的 Codex 开关" class="pill-switch ${isOn ? 'is-on' : ''}" id="cap-switch" ${pending ? 'disabled' : ''} title="${isOn ? '关闭当前对话的 Codex 调用' : '开启当前对话的 Codex 调用'}">
            <span>${isOn ? '● 开' : '○ 关'}</span>
          </button>
          <button type="button" class="pill" id="cap-btn" title="点击直接打开右侧 Codex Bridge 面板">
            <svg class="brand-icon${active ? ' running' : ''}" width="13" height="13" viewBox="0 0 24 24" aria-hidden="true">
              <path fill="currentColor" fill-rule="evenodd" d="M9.205 8.658v-2.26c0-.19.072-.333.238-.428l4.543-2.616c.619-.357 1.356-.523 2.117-.523 2.854 0 4.662 2.212 4.662 4.566 0 .167 0 .357-.024.547l-4.71-2.759a.797.797 0 00-.856 0l-5.97 3.473zm10.609 8.8V12.06c0-.333-.143-.57-.429-.737l-5.97-3.473 1.95-1.118a.433.433 0 01.476 0l4.543 2.617c1.309.76 2.189 2.378 2.189 3.948 0 1.808-1.07 3.473-2.76 4.163zM7.802 12.703l-1.95-1.142c-.167-.095-.239-.238-.239-.428V5.899c0-2.545 1.95-4.472 4.591-4.472 1 0 1.927.333 2.712.928L8.23 5.067c-.285.166-.428.404-.428.737v6.898zM12 15.128l-2.795-1.57v-3.33L12 8.658l2.795 1.57v3.33L12 15.128zm1.796 7.23c-1 0-1.927-.332-2.712-.927l4.686-2.712c.285-.166.428-.404.428-.737v-6.898l1.974 1.142c.167.095.238.238.238.428v5.233c0 2.545-1.974 4.472-4.614 4.472zm-5.637-5.303l-4.544-2.617c-1.308-.761-2.188-2.378-2.188-3.948A4.482 4.482 0 014.21 6.327v5.423c0 .333.143.571.428.738l5.947 3.449-1.95 1.118a.432.432 0 01-.476 0zm-.262 3.9c-2.688 0-4.662-2.021-4.662-4.519 0-.19.024-.38.047-.57l4.686 2.71c.286.167.571.167.856 0l5.97-3.448v2.26c0 .19-.07.333-.237.428l-4.543 2.616c-.619.357-1.356.523-2.117.523zm5.899 2.83a5.947 5.947 0 005.827-4.756C22.287 18.339 24 15.84 24 13.296c0-1.665-.713-3.282-1.998-4.448.119-.5.19-.999.19-1.498 0-3.401-2.759-5.947-5.946-5.947-.642 0-1.26.095-1.88.31A5.962 5.962 0 0010.205 0a5.947 5.947 0 00-5.827 4.757C1.713 5.447 0 7.945 0 10.49c0 1.666.713 3.283 1.998 4.448-.119.5-.19 1-.19 1.499 0 3.401 2.759 5.946 5.946 5.946.642 0 1.26-.095 1.88-.309a5.96 5.96 0 004.162 1.713z"/>
            </svg>
            <span>${esc(label)}</span>
            <span class="pill-tag">${esc(effort)}</span>
            <span class="pill-quota">${esc(qText)}</span>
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
      capsuleHost.remove();
      removeEmptyTopbarSlot();
      try { document.getElementById(PORTAL_ID)?.remove(); } catch {}
      delete window[GLOBAL_KEY];
    },
  };
})();
