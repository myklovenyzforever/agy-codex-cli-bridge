/**
 * @fileoverview CDP DevToolsActivePort probe and Antigravity main-window Floating Capsule injector.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './paths.mjs';
import { ASSET_RECHECK_MS } from './runtime-assets.mjs';
import { isCapsuleVisible, isConversationCapsuleVisible } from './store.mjs';
import { LoopbackWebSocket } from './loopback-websocket.mjs';

const OVERLAY_JS_PATH = join(PLUGIN_ROOT, 'sidecars', 'panel', 'overlay-client.js');
const OVERLAY_GLOBAL_KEY = '__AGYCodexBridgeOverlay';
const BRIDGE_CONFIG_KEY = '__AGYCodexBridgeConfig';

function getDevToolsPortFiles(env = process.env, homeDir = homedir()) {
  const candidates = [];
  if (env.APPDATA) {
    candidates.push(join(env.APPDATA, 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(env.APPDATA, 'Antigravity IDE', 'DevToolsActivePort'));
  }
  if (env.LOCALAPPDATA) {
    candidates.push(join(env.LOCALAPPDATA, 'Antigravity', 'DevToolsActivePort'));
  }
  if (process.platform === 'darwin') {
    candidates.push(join(homeDir, 'Library', 'Application Support', 'Antigravity', 'DevToolsActivePort'));
    candidates.push(join(homeDir, 'Library', 'Application Support', 'Antigravity IDE', 'DevToolsActivePort'));
  }
  candidates.push(join(homeDir, '.antigravity-ide', 'DevToolsActivePort'));
  candidates.push(join(homeDir, '.config', 'Antigravity', 'DevToolsActivePort'));
  candidates.push(join(homeDir, '.config', 'Antigravity IDE', 'DevToolsActivePort'));
  return Array.from(new Set(candidates));
}

function fetchLocalJson(port, path, timeoutMs = 1000) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (err, val) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve(val);
    };
    const timer = setTimeout(() => {
      req.destroy(new Error('timeout'));
    }, timeoutMs);
    timer.unref?.();

    const req = httpGet({ hostname: '127.0.0.1', port, path }, (res) => {
      if (res.statusCode !== 200) {
        res.resume();
        return finish(new Error(`HTTP ${res.statusCode}`));
      }
      let raw = '';
      res.setEncoding('utf8');
      res.on('data', (c) => {
        raw += c;
        if (raw.length > 512 * 1024) req.destroy(new Error('too_large'));
      });
      res.on('end', () => {
        try {
          finish(null, JSON.parse(raw));
        } catch (err) {
          finish(err);
        }
      });
      res.on('error', finish);
    });
    req.on('error', finish);
  });
}

const loopback = (host) => ['127.0.0.1', 'localhost', '[::1]'].includes(host);

function isMainPage(t) {
  if (t?.type !== 'page' || !/^(?:.+ - )?Antigravity(?: IDE)?$/i.test(t.title || '')) return false;
  try {
    const u = new URL(t.url);
    if (u.username || u.password) return false;
    if ((u.protocol === 'https:' || u.protocol === 'http:') && loopback(u.hostname)) {
      return /^\/(?:new\/?|welcome\/?|c\/[^/]+\/?)?$/.test(u.pathname);
    }
    const path = decodeURIComponent(u.pathname);
    if (!/\/resources\/app\/out\/vs\/code\/electron-(?:browser|sandbox)\/workbench\/workbench\.html$/i.test(path)) return false;
    if (u.protocol === 'vscode-file:') return u.host === 'vscode-app';
    return u.protocol === 'file:' && !u.host && /\/(?:google )?antigravity(?:[ -]ide)?(?:\.app\/contents)?\//i.test(path);
  } catch {
    return false;
  }
}

export function isAntigravityMainTarget(t, port) {
  if (!isMainPage(t)) return false;
  try {
    const ws = new URL(t.webSocketDebuggerUrl);
    return ws.protocol === 'ws:' && loopback(ws.hostname) && !ws.username && !ws.password && !ws.search && !ws.hash
      && Boolean(ws.port) && (!port || Number(ws.port) === port) && typeof t.id === 'string' && /^[a-z\d_-]+$/i.test(t.id)
      && ws.pathname === '/devtools/page/' + t.id;
  } catch {
    return false;
  }
}

function getTargetConversationId(url) {
  try {
    const match = new URL(url).pathname.match(/^\/c\/([^/]+)\/?$/i);
    return match ? decodeURIComponent(match[1]) : null;
  } catch {
    return null;
  }
}

function decodeHtmlEntities(str) {
  return String(str || '')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, '&');
}

function parseConversationTitle(pageTitle) {
  const name = decodeHtmlEntities(pageTitle).trim().replace(/ - Antigravity(?: IDE)?$/i, '').trim();
  if (!name || /^Antigravity(?: IDE)?$/i.test(name)) return null;
  const split = name.lastIndexOf(' - ');
  return split < 0 ? { title: name } : { title: name.slice(0, split), workspaceName: name.slice(split + 3) };
}

export class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.connecting = null;
  }

  async ensureConnected() {
    const Transport = typeof globalThis.WebSocket === 'function' ? globalThis.WebSocket : LoopbackWebSocket;
    if (this.connected && this.ws && this.ws.readyState === Transport.OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const ws = new Transport(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WS connect timeout'));
      }, 2500);
      timer.unref?.();

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        if (this.ws !== ws) return reject(new Error('CDP WS superseded'));
        this.connected = true;
        resolve();
      });
      ws.addEventListener('message', (ev) => {
        try {
          if (this.ws !== ws) return;
          const msg = JSON.parse(String(ev.data || ''));
          if (msg.id && this.pending.has(msg.id)) {
            const p = this.pending.get(msg.id);
            this.pending.delete(msg.id);
            clearTimeout(p.timer);
            if (msg.error) p.reject(new Error(msg.error.message || 'CDP error'));
            else p.resolve(msg.result);
          }
        } catch {
          // ignore
        }
      });
      const onClose = () => {
        clearTimeout(timer);
        reject(new Error('CDP WS closed'));
        if (this.ws === ws) this.connected = false;
        for (const [id, p] of this.pending) {
          if (p.ws !== ws) continue;
          this.pending.delete(id);
          clearTimeout(p.timer);
          p.reject(new Error('CDP WS closed'));
        }
      };
      ws.addEventListener('close', onClose);
      ws.addEventListener('error', (err) => {
        onClose();
        reject(err?.error || new Error('CDP WS error'));
      });
    }).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  async _request(method, params, timeoutMs) {
    await this.ensureConnected();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP ${method} timeout`));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { ws: this.ws, timer, resolve, reject });
      try {
        this.ws.send(JSON.stringify({ id, method, params }));
      } catch (err) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(err);
      }
    });
  }

  evaluate(expression, timeoutMs = 2500, pageUrl = this.pageUrl) {
    // The inspected page can navigate between discovery and execution (also during a queue drain).
    const guarded = `window.location.href === ${JSON.stringify(pageUrl)} && (${expression})`;
    return this._request('Runtime.evaluate', { expression: guarded, returnByValue: true, awaitPromise: false }, timeoutMs);
  }

  async readTarget() {
    const { targetInfo } = await this._request('Target.getTargetInfo', {}, 1200);
    return isMainPage(targetInfo) ? targetScope(targetInfo.url) : null;
  }

  close() {
    this.connected = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
  }
}

function targetScope(url) {
  return { conversationId: getTargetConversationId(url), project: new URL(url).searchParams.get('project') || null };
}

export class CdpCapsuleInjector {
  constructor({ hub, httpBridge, overlayPath = OVERLAY_JS_PATH }) {
    this.hub = hub;
    this.httpBridge = httpBridge;
    this.health = { injectable: null, reason: '等待 CDP 探测' };
    this.windowHealth = new Map();
    this._sessions = new Map(); // wsUrl -> CdpSession
    this._syncTimer = null;
    this._rpcTimer = null;
    this._syncing = null;
    this._syncRequested = false;
    this._draining = null;
    this._disposed = false;
    this._overlayPath = overlayPath;
    this._overlayCache = null;
  }

  start() {
    if (this._syncTimer) return;
    this._disposed = false;
    void this.syncNow();
    this._syncTimer = setInterval(() => void this.syncNow(), 1500);
    this._syncTimer.unref?.();
    this._rpcTimer = setInterval(() => void this._drainRpcQueues(), 350);
    this._rpcTimer.unref?.();
  }

  _loadOverlaySource() {
    const st = statSync(this._overlayPath, { throwIfNoEntry: false });
    if (!st) return null;
    const cache = this._overlayCache;
    // Coarse filesystems can alias every stat field on an in-place, same-size edit.
    const now = performance.now();
    if (!cache?.code || st.mtimeMs !== cache.mtimeMs || st.size !== cache.size || st.ctimeMs !== cache.ctimeMs ||
        st.ino !== cache.ino || now - cache.checkedAt >= ASSET_RECHECK_MS) {
      const code = readFileSync(this._overlayPath, 'utf8');
      this._overlayCache = {
        mtimeMs: st.mtimeMs, size: st.size, ctimeMs: st.ctimeMs, ino: st.ino, checkedAt: now, code,
        version: `1.4.0:${createHash('sha256').update(code).digest('hex').slice(0, 12)}`,
      };
    }
    return this._overlayCache;
  }

  async _discoverTargets() {
    const out = [];
    const seenWs = new Set();
    for (const portFile of getDevToolsPortFiles()) {
      if (!existsSync(portFile)) continue;
      try {
        const lines = readFileSync(portFile, 'utf8').split(/\r?\n/);
        const port = Number(String(lines[0] || '').trim());
        const expectedPath = String(lines[1] || '').trim();
        if (!Number.isInteger(port) || port <= 0 || port > 65535) continue;
        const ver = await fetchLocalJson(port, '/json/version', 800);
        const browser = new URL(ver.webSocketDebuggerUrl);
        if (browser.protocol !== 'ws:' || !loopback(browser.hostname) || Number(browser.port) !== port
            || !/^\/devtools\/browser\/[a-z\d-]+$/i.test(browser.pathname) || (expectedPath && browser.pathname !== expectedPath)) continue;
        const list = await fetchLocalJson(port, '/json/list', 1000);
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          if (isAntigravityMainTarget(t, port) && !seenWs.has(t.webSocketDebuggerUrl)) {
            seenWs.add(t.webSocketDebuggerUrl);
            out.push({ wsUrl: t.webSocketDebuggerUrl, title: t.title || '', url: t.url || '' });
          }
        }
      } catch {
        // ignore stale or unreachable port
      }
    }
    return out;
  }

  async syncNow({ rerunIfBusy = false } = {}) {
    if (this._disposed) return;
    if (this._syncing) {
      if (rerunIfBusy) this._syncRequested = true;
      return;
    }
    this._syncing = this._syncTargets();
    try {
      await this._syncing;
    } finally {
      this._syncing = null;
      if (this._syncRequested) {
        this._syncRequested = false;
        await this.syncNow();
      }
    }
  }

  async _syncTargets() {
    try {
      const targets = await this._discoverTargets();
      if (this._disposed) return;
      const liveWs = new Set(targets.map((t) => t.wsUrl));
      const probed = new Map();

      for (const [wsUrl, sess] of this._sessions.entries()) {
        if (!liveWs.has(wsUrl)) {
          this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
          this.hub.forgetWindow(sess.windowId);
          this.windowHealth.delete(sess.windowId);
          sess.close();
          this._sessions.delete(wsUrl);
        }
      }

      const pages = await Promise.all(targets.map(async (t) => {
        const scope = targetScope(t.url);
        const cid = scope.conversationId;
        const meta = cid && parseConversationTitle(t.title);
        if (cid) {
          try {
            this.hub.upsertConversationMeta(cid, meta || {});
          } catch {
            // Retry the title on the next sync while continuing to track window focus.
          }
        }
        let sess = this._sessions.get(t.wsUrl);
        if (!sess) {
          sess = new CdpSession(t.wsUrl);
          this._sessions.set(t.wsUrl, sess);
        }
        sess.pageUrl = t.url;
        sess.windowId ||= 'w-' + createHash('sha256').update(t.wsUrl).digest('hex').slice(0, 32);
        const win = this.hub.observeWindow(sess.windowId, scope);
        probed.set(win.windowId, { injectable: false, reason: 'WebSocket/CDP 探测失败' });
        const probeExpr = `(() => {
          const windowId = window.__AGYCodexBridgeWindowId = ${JSON.stringify(win.windowId)};
          for (const frame of document.querySelectorAll?.('iframe[src*="agy-codex-bridge"], iframe[src*="agy-codex-cli-bridge"]') || []) {
            frame.contentWindow?.postMessage({ type: 'agy-codex-bridge:window', windowId }, '*');
          }
          const ov = window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}];
          return { mounted: Boolean(ov), version: String(ov?.version || ''),
            hasFocus: Boolean(document.hasFocus?.()), visible: document.visibilityState === 'visible' };
        })()`;
        try {
          const res = await sess.evaluate(probeExpr, 1200);
          const probe = res?.result?.value;
          if (!probe || typeof probe !== 'object') throw new Error('CDP target changed during probe');
          return { cid, sess, win, probe };
        } catch {
          this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
          this.hub.forgetWindow(win.windowId);
          sess.close();
          this._sessions.delete(t.wsUrl);
          return { cid };
        }
      }));
      // A timer may already be dispatching a click. Also take requests queued since that drain began.
      await this._draining;
      await this._drainRpcQueues();
      if (this._disposed) return;
      for (const { cid, win } of pages) {
        if (cid && win) this.hub.claimPendingNewAccess(cid, { windowId: win.windowId, project: win.project });
      }
      const primaryConvId = pages.find((p) => p.cid && p.sess)?.cid;
      const chosenCid = pages.find((p) => p.cid && p.probe?.hasFocus)?.cid
        || pages.find((p) => p.cid && p.probe?.visible)?.cid || primaryConvId;
      if (chosenCid) this.hub.setActiveConversation(chosenCid);

      if (!pages.some((p) => p.sess)) {
        this.health = { injectable: false, reason: targets.length ? 'WebSocket/CDP 探测失败' : '未发现可注入的 AGY 主窗口' };
        this.windowHealth = probed;
        return;
      }
      void this.hub.warmMetadata({ force: false });
      const settings = this.hub.store.getSettings();
      for (const page of pages) {
        if (page.sess) page.state = this.hub.getCapsuleState(page.win);
      }
      const globallyHidden = !isCapsuleVisible(settings) && !pages.some(({ win, state, cid }) =>
        cid ? state?.conversationStates[cid]?.capsuleVisible === true : win?.capsuleVisible === true);
      const overlay = globallyHidden ? null : this._loadOverlaySource();
      if (!overlay) {
        this.health = globallyHidden ? { injectable: null, reason: '胶囊已在设置中隐藏' }
          : { injectable: false, reason: '缺少胶囊脚本' };
        this.windowHealth.clear();
        for (const { sess } of pages) {
          if (sess) {
            this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
            sess.capsuleToken = null;
          }
        }
        if (pages.some((p) => p.probe?.mounted)) await this._disposeTargets();
        return;
      }

      await Promise.all(
        pages.map(async ({ cid, sess, win, probe, state }) => {
          if (!sess) return;
          try {
            sess.capsuleToken ||= this.httpBridge.issueCapsuleToken(win.windowId, () => sess.readTarget());
            const bridgeCfg = { port: this.httpBridge.port, windowId: win.windowId, token: sess.capsuleToken, version: overlay.version };
            const visible = cid ? isConversationCapsuleVisible(settings, state.conversationStates[cid])
              : win.capsuleVisible ?? isCapsuleVisible(settings);
            const verify = `const controller = window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}];
              if (controller?.version !== ${JSON.stringify(overlay.version)}) return false;
              controller.updateState(${JSON.stringify(state)});
              if (${visible} && !document.getElementById('agy-codex-bridge-capsule')?.shadowRoot?.getElementById('cap-switch')) return 'unmounted';
              return true;`;
            let result;
            if (!probe?.mounted || probe.version !== overlay.version) {
              const initExpr = `(() => {
                try {
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = Object.assign(
                    window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {},
                    ${JSON.stringify(bridgeCfg)}
                  );
                } catch {}
                ${overlay.code}
                ${verify}
              })()`;
              result = await sess.evaluate(initExpr, 2500);
            } else {
              const updateExpr = `(() => {
                try {
                  const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {};
                  Object.assign(cfg, ${JSON.stringify(bridgeCfg)});
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = cfg;
                  ${verify}
                } catch { return false; }
              })()`;
              result = await sess.evaluate(updateExpr, 1500);
            }
            if (result?.result?.value === 'unmounted') {
              probed.set(win.windowId, { injectable: false, reason: '控制器已连接，但窗口中未找到胶囊开关' });
            } else if (result?.result?.value === true) {
              probed.set(win.windowId, visible ? { injectable: true, reason: '已验证窗口中的胶囊开关' }
                : { injectable: null, reason: '此窗口已隐藏胶囊' });
            } else {
              throw new Error('Capsule initialization or update failed');
            }
          } catch {
            probed.set(win.windowId, { injectable: false, reason: 'CDP 已连接，胶囊初始化或更新失败' });
            // drop broken session so next tick reconnects cleanly
            this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
            this.hub.forgetWindow(win.windowId);
            sess.close();
            this._sessions.delete(sess.wsUrl);
          }
        })
      );
      this.windowHealth = probed;
      const visibleProbes = [...probed.values()].filter((result) => result.injectable !== null);
      const ok = visibleProbes.filter((result) => result.injectable).length;
      this.health = visibleProbes.length
        ? { injectable: ok === visibleProbes.length, reason: `${ok} / ${visibleProbes.length} 个应显示胶囊的主窗口已验证` }
        : { injectable: null, reason: '所有已探测窗口均已局部隐藏胶囊' };
    } catch {
      this.windowHealth.clear();
      this.health = { injectable: false, reason: 'CDP 同步失败，将自动重试' };
    }
  }

  async _drainRpcQueues() {
    if (this._draining) return this._draining;
    if (this._disposed || this._sessions.size === 0) return;
    try {
      this._draining = Promise.all(
        Array.from(this._sessions.values()).map(async (sess) => {
          if (!sess.connected || !sess.capsuleToken) return;
          try {
            const pageUrl = sess.pageUrl;
            const takeExpr = `(() => {
              const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}];
              if (!cfg || !Array.isArray(cfg.rpcQueue) || cfg.rpcQueue.length === 0) return [];
               return cfg.rpcQueue.splice(0);
            })()`;
            const res = await sess.evaluate(takeExpr, 1000, pageUrl);
            const reqs = res?.result?.value;
            if (!Array.isArray(reqs) || reqs.length === 0) return;

            const responses = [];
            for (const req of reqs) {
              try {
                const parsedUrl = new URL(String(req.path || '/api/ping'), 'http://127.0.0.1');
                const queryObj = Object.fromEntries(parsedUrl.searchParams);
                const data = await this.httpBridge.dispatchCapsuleApi(
                  sess.capsuleToken,
                  req.method || 'GET',
                  parsedUrl.pathname,
                  queryObj,
                  req.body
                );
                responses.push({ id: req.id, ok: true, status: 200, data });
              } catch (err) {
                responses.push({
                  id: req.id,
                  ok: false,
                  status: Number(err?.statusCode) || 500,
                  error: err?.message || 'API error',
                });
              }
            }

            const deliverExpr = `(() => {
              window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.deliverRpcResponses?.(${JSON.stringify(responses)});
            })()`;
            await sess.evaluate(deliverExpr, 1200, pageUrl);
          } catch {
            // ignore transient page busy states
          }
        })
      );
      await this._draining;
    } finally {
      this._draining = null;
    }
  }

  async _disposeTargets() {
    const expr = `(() => { try { window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.dispose?.(); } catch {} })()`;
    await Promise.all(
      Array.from(this._sessions.values()).map((s) => s.evaluate(expr, 800).catch(() => {}))
    );
  }

  async dispose() {
    this._disposed = true;
    clearInterval(this._syncTimer);
    clearInterval(this._rpcTimer);
    this._syncTimer = null;
    this._rpcTimer = null;
    for (const sess of this._sessions.values()) this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
    await this._syncing;
    await this._draining;
    await this._disposeTargets();
    for (const sess of this._sessions.values()) {
      this.httpBridge.revokeCapsuleToken(sess.capsuleToken);
      this.hub.forgetWindow(sess.windowId);
      sess.close();
    }
    this._sessions.clear();
    this.windowHealth.clear();
  }
}
