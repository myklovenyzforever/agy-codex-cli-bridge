/**
 * @fileoverview CDP DevToolsActivePort probe and Antigravity main-window Floating Capsule injector.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { get as httpGet } from 'node:http';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { PLUGIN_ROOT } from './paths.mjs';
import { isCapsuleVisible } from './store.mjs';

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

function isAntigravityMainTarget(t) {
  if (!t || typeof t !== 'object') return false;
  if (t.type !== 'page') return false;
  const url = String(t.url || '').trim();
  const ws = String(t.webSocketDebuggerUrl || '').trim();
  if (!/^ws:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+\//i.test(ws)) return false;
  if (/^https:\/\/(127\.0\.0\.1|localhost|\[::1\]):\d+(?:\/|$)/i.test(url)) return true;
  if (/workbench\.html/i.test(url)) return true;
  return false;
}

function getTargetConversationId(url) {
  try {
    const match = new URL(url).pathname.match(/\/c\/([^/]+)/i);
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

class CdpSession {
  constructor(wsUrl) {
    this.wsUrl = wsUrl;
    this.ws = null;
    this.nextId = 1;
    this.pending = new Map();
    this.connected = false;
    this.connecting = null;
  }

  async ensureConnected() {
    if (this.connected && this.ws && this.ws.readyState === WebSocket.OPEN) return;
    if (this.connecting) return this.connecting;
    this.connecting = new Promise((resolve, reject) => {
      const ws = new WebSocket(this.wsUrl);
      this.ws = ws;
      const timer = setTimeout(() => {
        try { ws.close(); } catch {}
        reject(new Error('CDP WS connect timeout'));
      }, 2500);
      timer.unref?.();

      ws.addEventListener('open', () => {
        clearTimeout(timer);
        this.connected = true;
        resolve();
      });
      ws.addEventListener('message', (ev) => {
        try {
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
        this.connected = false;
        for (const [, p] of this.pending) {
          clearTimeout(p.timer);
          p.reject(new Error('CDP WS closed'));
        }
        this.pending.clear();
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

  async evaluate(expression, timeoutMs = 2500) {
    await this.ensureConnected();
    const id = this.nextId++;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('CDP Runtime.evaluate timeout'));
      }, timeoutMs);
      timer.unref?.();
      this.pending.set(id, { timer, resolve, reject });
      this.ws.send(
        JSON.stringify({
          id,
          method: 'Runtime.evaluate',
          params: {
            expression,
            returnByValue: true,
            awaitPromise: false,
          },
        })
      );
    });
  }

  close() {
    this.connected = false;
    try {
      this.ws?.close();
    } catch {
      // ignore
    }
    this.ws = null;
  }
}

export class CdpCapsuleInjector {
  constructor({ hub, httpBridge }) {
    this.hub = hub;
    this.httpBridge = httpBridge;
    this._sessions = new Map(); // wsUrl -> CdpSession
    this._syncTimer = null;
    this._rpcTimer = null;
    this._syncing = false;
    this._syncRequested = false;
    this._draining = null;
    this._disposed = false;
    this._overlayCache = { mtimeMs: 0, code: '', version: '' };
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
    if (!existsSync(OVERLAY_JS_PATH)) return null;
    const st = statSync(OVERLAY_JS_PATH);
    if (st.mtimeMs !== this._overlayCache.mtimeMs || !this._overlayCache.code) {
      this._overlayCache = {
        mtimeMs: st.mtimeMs,
        code: readFileSync(OVERLAY_JS_PATH, 'utf8'),
        version: `1.4.0:${Math.round(st.mtimeMs)}`,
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
        if (!Number.isInteger(port) || port <= 0) continue;
        const ver = await fetchLocalJson(port, '/json/version', 800);
        if (expectedPath && ver?.webSocketDebuggerUrl) {
          const parsed = new URL(ver.webSocketDebuggerUrl);
          if (parsed.pathname !== expectedPath) continue;
        }
        const list = await fetchLocalJson(port, '/json/list', 1000);
        if (!Array.isArray(list)) continue;
        for (const t of list) {
          if (isAntigravityMainTarget(t) && !seenWs.has(t.webSocketDebuggerUrl)) {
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
    this._syncing = true;
    try {
      const targets = await this._discoverTargets();
      const liveWs = new Set(targets.map((t) => t.wsUrl));

      for (const [wsUrl, sess] of this._sessions.entries()) {
        if (!liveWs.has(wsUrl)) {
          sess.close();
          this._sessions.delete(wsUrl);
        }
      }

      const probeExpr = `(() => {
        const ov = window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}];
        return {
          mounted: Boolean(ov), version: String(ov?.version || ''),
          hasFocus: Boolean(document.hasFocus?.()), visible: document.visibilityState === 'visible'
        };
      })()`;
      const pages = await Promise.all(targets.map(async (t) => {
        const cid = getTargetConversationId(t.url);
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
        try {
          const res = await sess.evaluate(probeExpr, 1200);
          return { cid, sess, probe: res?.result?.value };
        } catch {
          sess.close();
          this._sessions.delete(t.wsUrl);
          return { cid };
        }
      }));
      // A timer may already be dispatching a click. Also take requests queued since that drain began.
      await this._draining;
      await this._drainRpcQueues();
      const primaryConvId = pages.find((p) => p.cid)?.cid;
      const chosenCid = pages.find((p) => p.cid && p.probe?.hasFocus)?.cid
        || pages.find((p) => p.cid && p.probe?.visible)?.cid || primaryConvId;
      if (chosenCid) this.hub.setActiveConversation(chosenCid);

      if (!pages.some((p) => p.sess)) return;
      const snapshot = await this.hub.getState({ historyLimit: 25, conversationId: chosenCid }).catch(() => null);
      if (!snapshot) return;
      const { conversationStates, configDefaults, activeJobs, history, quota } = snapshot;
      // A window can navigate to an opted-in conversation before the next CDP sync.
      if (!isCapsuleVisible(snapshot.settings) && !Object.values(conversationStates).some((conv) => conv.capsuleVisible === true)) {
        if (pages.some((p) => p.probe?.mounted)) await this._disposeTargets();
        return;
      }
      const overlay = this._loadOverlaySource();
      if (!overlay) return;

      const bridgeCfg = {
        port: this.httpBridge.port,
        token: this.httpBridge.token,
        version: overlay.version,
      };

      await Promise.all(
        pages.map(async ({ cid, sess, probe }) => {
          if (!sess) return;
          try {
            const state = {
              settings: snapshot.settings, conversationStates, configDefaults, activeJobs, history, quota,
              pendingNewAccess: snapshot.pendingNewAccess || {},
              pendingNewAccessRevision: snapshot.pendingNewAccessRevision,
              codexAccess: this.hub.getConversationAccess(cid),
              effectiveDefaults: this.hub.resolveEffectiveParams({ conversationId: cid }),
            };
            if (!probe?.mounted || probe.version !== overlay.version) {
              const initExpr = `(() => {
                try {
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = Object.assign(
                    window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {},
                    ${JSON.stringify(bridgeCfg)}
                  );
                } catch {}
                ${overlay.code}
                try {
                  window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.updateState?.(${JSON.stringify(state)});
                } catch {}
                return true;
              })()`;
              await sess.evaluate(initExpr, 2500);
            } else {
              const updateExpr = `(() => {
                try {
                  const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] || {};
                  cfg.port = ${JSON.stringify(bridgeCfg.port)};
                  cfg.token = ${JSON.stringify(bridgeCfg.token)};
                  window[${JSON.stringify(BRIDGE_CONFIG_KEY)}] = cfg;
                  window[${JSON.stringify(OVERLAY_GLOBAL_KEY)}]?.updateState?.(${JSON.stringify(state)});
                } catch {}
              })()`;
              await sess.evaluate(updateExpr, 1500);
            }
          } catch {
            // drop broken session so next tick reconnects cleanly
            sess.close();
            this._sessions.delete(sess.wsUrl);
          }
        })
      );
    } finally {
      this._syncing = false;
      if (this._syncRequested) {
        this._syncRequested = false;
        await this.syncNow();
      }
    }
  }

  async _drainRpcQueues() {
    if (this._draining) return this._draining;
    if (this._disposed || this._sessions.size === 0) return;
    try {
      this._draining = Promise.all(
        Array.from(this._sessions.values()).map(async (sess) => {
          if (!sess.connected) return;
          try {
            const takeExpr = `(() => {
              const cfg = window[${JSON.stringify(BRIDGE_CONFIG_KEY)}];
              if (!cfg || !Array.isArray(cfg.rpcQueue) || cfg.rpcQueue.length === 0) return [];
               return cfg.rpcQueue.splice(0);
            })()`;
            const res = await sess.evaluate(takeExpr, 1000);
            const reqs = res?.result?.value;
            if (!Array.isArray(reqs) || reqs.length === 0) return;

            const responses = [];
            for (const req of reqs) {
              try {
                const parsedUrl = new URL(String(req.path || '/api/ping'), 'http://127.0.0.1');
                const queryObj = {};
                for (const [k, v] of parsedUrl.searchParams.entries()) queryObj[k] = v;
                const data = await this.httpBridge.dispatchApi(
                  req.method || 'GET',
                  parsedUrl.pathname,
                  queryObj,
                  req.body || {}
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
            await sess.evaluate(deliverExpr, 1200);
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
    await this._disposeTargets();
    for (const sess of this._sessions.values()) {
      sess.close();
    }
    this._sessions.clear();
  }
}
