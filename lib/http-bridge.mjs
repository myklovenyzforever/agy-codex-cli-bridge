/**
 * @fileoverview Protected loopback HTTP API server for AGY-Codex-Bridge (Sidecar & MCP backend).
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { allowsCapsuleRequest } from './capsule-api.mjs';
import { readFileSlice } from './file-tools.mjs';
import { PLUGIN_ROOT } from './paths.mjs';
import { computeDaemonCodeHash, getPanelAssetsVersion, loadPanelBundle } from './runtime-assets.mjs';

const MAX_BODY_BYTES = 2 * 1024 * 1024;

function isAllowedOrigin(origin) {
  if (!origin) return true;
  return /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(:\d+)?$/i.test(origin) ||
    /^(plugin|vscode-webview):\/\//i.test(origin);
}

function readJsonBody(req, emptyBody = {}) {
  return new Promise((resolve, reject) => {
    let total = 0;
    const chunks = [];
    req.on('data', (c) => {
      if (total > MAX_BODY_BYTES) return;
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        chunks.length = 0;
        reject(Object.assign(new Error('Request body too large'), { statusCode: 413 }));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      if (total > MAX_BODY_BYTES) return;
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(emptyBody);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(Object.assign(new Error('Invalid JSON body'), { statusCode: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export class HttpBridgeServer {
  constructor({ hub, pluginRoot = PLUGIN_ROOT, bootCodeHash = computeDaemonCodeHash(pluginRoot),
    onReload = null, onClientHeartbeat = null, onSettingsUpdated = null } = {}) {
    this.hub = hub;
    this.pluginRoot = pluginRoot;
    this.bootCodeHash = bootCodeHash;
    this.onReload = onReload;
    this.onClientHeartbeat = onClientHeartbeat;
    this.onSettingsUpdated = onSettingsUpdated;
    this.token = randomBytes(32).toString('hex');
    this._capsuleTokens = new Map();
    this.port = 0;
    this._server = null;
  }

  get baseUrl() {
    return `http://127.0.0.1:${this.port}`;
  }

  async start() {
    if (this._server) return { port: this.port, token: this.token };
    const server = createServer((req, res) => {
      void this._handleHttp(req, res);
    });
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.removeListener('error', reject);
        resolve();
      });
    });
    this._server = server;
    this.port = server.address().port;
    return { port: this.port, token: this.token };
  }

  async stop() {
    this._capsuleTokens.clear();
    if (!this._server) return;
    const srv = this._server;
    this._server = null;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  issueCapsuleToken(windowId, readTarget) {
    const token = randomBytes(32).toString('hex');
    this._capsuleTokens.set(token, { windowId, readTarget });
    return token;
  }

  revokeCapsuleToken(token) {
    this._capsuleTokens.delete(token);
  }

  async dispatchCapsuleApi(token, method, path, query = {}, body = {}) {
    const cap = this._capsuleTokens.get(token);
    const target = cap && await cap.readTarget();
    if (!target || this._capsuleTokens.get(token) !== cap) throw Object.assign(new Error('Inactive capsule'), { statusCode: 403 });
    const win = this.hub.observeWindow(cap.windowId, target);
    const handoff = method === 'POST' && path === '/api/access' && body?.pendingNewConversation === true
      && target.conversationId && win.welcomeHandoff;
    const scope = handoff
      ? { windowId: cap.windowId, conversationId: null, project: handoff.project }
      : { ...target, windowId: cap.windowId };
    if (!allowsCapsuleRequest(scope, method, path, query, body)) {
      throw Object.assign(new Error('Action outside capsule scope'), { statusCode: 403 });
    }
    if (handoff) {
      this.hub.finishWelcomeHandoff(win, body.enabled);
      this._notifySettingsUpdated(this.hub.store.getSettings());
    } else if (method === 'POST') {
      await this.dispatchApi(method, path, {}, body, win.windowId);
      if (this._capsuleTokens.get(token) !== cap) throw Object.assign(new Error('Inactive capsule'), { statusCode: 403 });
    } else if (target.conversationId) {
      this.hub.claimPendingNewAccess(target.conversationId, { windowId: cap.windowId, project: target.project });
    }
    void this.hub.warmMetadata({ force: false });
    return this.hub.getCapsuleState({ ...win, conversationId: target.conversationId });
  }

  _notifySettingsUpdated(settings) {
    if (this.onSettingsUpdated) {
      void Promise.resolve().then(() => this.onSettingsUpdated(settings)).catch((err) => {
        console.warn('[bridge] Settings update callback failed:', err);
      });
    }
  }

  async dispatchApi(method, pathname, queryObj = {}, bodyObj = {}, capsuleWindowId) {
    const upper = String(method || 'GET').toUpperCase();

    if (upper === 'GET' && pathname === '/api/ping') {
      return {
        ok: true,
        pid: process.pid,
        port: this.port,
        version: '1.4.0',
        codeHash: this.bootCodeHash,
        pluginRoot: this.pluginRoot,
      };
    }

    if (upper === 'POST' && pathname === '/api/reload' && this.onReload) return this.onReload();

    if (upper === 'GET' && pathname === '/api/panel-bundle') return loadPanelBundle(this.pluginRoot);

    if (upper === 'GET' && pathname === '/api/health') {
      const { cliFound, hubReachable, capsule } = this.hub._getHealth();
      return { cliFound, hubReachable, capsule };
    }

    if (upper === 'GET' && pathname === '/api/state') {
      const state = await this.hub.getState({
        view: queryObj.view,
        offset: queryObj.offset,
        historyLimit: queryObj.limit ? Number(queryObj.limit) : undefined,
        search: queryObj.search || '',
        model: queryObj.model || '',
        conversationId: queryObj.conversationId || null,
        workspacePath: queryObj.workspacePath || null,
        conversationTitle: queryObj.conversationTitle || null,
        windowId: queryObj.windowId,
        project: queryObj.project,
      });
      if (queryObj.panelBundle === '1') {
        const panelBundle = loadPanelBundle(this.pluginRoot);
        return { ...state, panelAssetsVersion: panelBundle.version, panelBundle };
      }
      return { ...state, panelAssetsVersion: getPanelAssetsVersion(this.pluginRoot) };
    }

    if (upper === 'GET' && pathname === '/api/history') {
      return this.hub.store.listHistoryPage(queryObj);
    }

    if (upper === 'GET' && pathname === '/api/models') {
      return this.hub.getModelsAndQuota({
        force: queryObj.force === '1' || queryObj.force === 'true',
        requireRateLimits: false,
        conversationId: queryObj.conversationId || null,
        windowId: queryObj.windowId, project: queryObj.project, cwd: queryObj.cwd,
      });
    }

    if (upper === 'GET' && pathname === '/api/job') {
      const id = String(queryObj.id || '').trim();
      if (!id) throw Object.assign(new Error('Missing job id'), { statusCode: 400 });
      const job = this.hub.getJobDetail(id);
      if (!job) {
        const err = new Error(`Job not found: ${id}`);
        err.statusCode = 404;
        throw err;
      }
      return { ok: true, job };
    }

    if (upper === 'POST' && pathname === '/api/settings') {
      if (bodyObj && Object.hasOwn(bodyObj, 'draftConfig')) return this.hub.updateWelcomeConfig(bodyObj);
      const cid = bodyObj?.conversationId || queryObj.conversationId;
      if (cid || bodyObj?.conversationState !== undefined) {
        const res = await this.hub.updateConversationState(cid, bodyObj?.conversationState || bodyObj?.settings || {}, {
          setAsDefault: Boolean(bodyObj?.setAsDefault), syncNow: Boolean(bodyObj?.syncNow),
        });
        this._notifySettingsUpdated(res.settings);
        return res;
      }
      if (bodyObj?.access && typeof bodyObj.access === 'object') {
        const accessRes = this.hub.setConversationAccess({
          conversationId: bodyObj.access.conversationId || null,
          enabled: typeof bodyObj.access.enabled === 'boolean' ? bodyObj.access.enabled : undefined,
          defaultCodexEnabled:
            typeof bodyObj.access.defaultCodexEnabled === 'boolean'
              ? bodyObj.access.defaultCodexEnabled
              : undefined,
        });
        return { ok: true, ...accessRes };
      }
      const patch = bodyObj?.settings || bodyObj || {};
      const syncNow = Boolean(bodyObj?.syncNow);
      const res = await this.hub.updateSettings(patch, { syncNow });
      this._notifySettingsUpdated(res.settings);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/access') {
      const res = this.hub.setConversationAccess({
        conversationId: bodyObj?.conversationId || queryObj.conversationId || null,
        enabled: typeof bodyObj?.enabled === 'boolean' ? bodyObj.enabled : undefined,
        defaultCodexEnabled:
          typeof bodyObj?.defaultCodexEnabled === 'boolean' ? bodyObj.defaultCodexEnabled : undefined,
        pendingNewConversation: bodyObj?.pendingNewConversation === true,
        claimPendingNew: bodyObj?.claimPendingNew === true,
        windowId: capsuleWindowId || bodyObj?.windowId,
        project: bodyObj?.project,
        workspacePath: bodyObj?.workspacePath,
      });
      this._notifySettingsUpdated(res.settings);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/window/bind') {
      return this.hub.bindPanelWindow(bodyObj?.panelId, bodyObj?.windowId);
    }

    if (upper === 'POST' && pathname === '/api/capsule/visibility') {
      const { conversationId, windowId, capsuleVisible } = bodyObj || {};
      if (typeof capsuleVisible !== 'boolean') throw Object.assign(new Error('capsuleVisible must be boolean'), { statusCode: 400 });
      const result = conversationId
        ? await this.hub.updateConversationState(conversationId, { capsuleVisible }, { windowId: capsuleWindowId })
        : this.hub.setWindowCapsuleVisible(windowId, capsuleVisible);
      this._notifySettingsUpdated(this.hub.store.getSettings());
      return result;
    }

    if (upper === 'POST' && pathname === '/api/sync-config') {
      const cid = bodyObj?.conversationId || queryObj.conversationId;
      const res = await this.hub.syncSettingsToConfigToml(cid ? this.hub.resolveEffectiveParams({ conversationId: cid }) : undefined);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/refresh') {
      const res = await this.hub.getModelsAndQuota({
        force: true, windowId: capsuleWindowId || bodyObj?.windowId, conversationId: bodyObj?.conversationId || queryObj.conversationId, claimPendingNew: false,
      });
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/test-connection') {
      return this.hub.testConnection({ conversationId: bodyObj?.conversationId, windowId: bodyObj?.windowId });
    }

    if (upper === 'POST' && pathname === '/api/run') {
      return this.hub.startAndWaitJob(bodyObj || {});
    }

    if (upper === 'POST' && pathname === '/api/wait') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw Object.assign(new Error('jobId is required'), { statusCode: 400 });
      return this.hub.waitJob(jobId, {
        waitSec: bodyObj?.waitSec,
        steer: bodyObj?.steer,
        cancel: Boolean(bodyObj?.cancel),
      });
    }

    if (upper === 'POST' && pathname === '/api/steer') {
      const jobId = String(bodyObj?.jobId || '').trim();
      const steer = String(bodyObj?.steer || '').trim();
      if (!jobId || !steer) throw Object.assign(new Error('jobId and steer are required'), { statusCode: 400 });
      const result = await this.hub.steerJob(jobId, steer);
      if (result.steerDelivered === false) {
        throw Object.assign(new Error('任务已结束，无法再追加纠偏指令'), { statusCode: 409 });
      }
      return result;
    }

    if (upper === 'POST' && pathname === '/api/cancel') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw Object.assign(new Error('jobId is required'), { statusCode: 400 });
      const result = await this.hub.waitJob(jobId, { cancel: true });
      if (result.cancelAccepted === false && !result.alreadyFinished) {
        const reason = result.cancelError || 'Codex 未确认中断';
        throw Object.assign(new Error(`中断失败：${reason}`), { statusCode: 502 });
      }
      return result;
    }

    if (upper === 'POST' && pathname === '/api/thread') {
      return this.hub.manageThread(bodyObj || {});
    }

    if (upper === 'POST' && pathname === '/api/read-slice') {
      return readFileSlice(bodyObj?.path, {
        encoding: bodyObj?.encoding,
        startLine: bodyObj?.startLine,
        endLine: bodyObj?.endLine,
      });
    }

    if (upper === 'GET' && pathname === '/api/storage/retention') {
      return this.hub.store.previewRetention();
    }

    if (upper === 'POST' && pathname === '/api/storage/retention') {
      const { action, maxDetails, previewToken } = bodyObj || {};
      if (action === 'preview') {
        if (maxDetails === undefined) throw Object.assign(new Error('Missing maxDetails'), { statusCode: 400 });
        const preview = this.hub.store.previewRetention(maxDetails);
        this.hub.store.updateSettings({ maxJobDetails: maxDetails });
        return preview;
      }
      if (action === 'apply') return this.hub.store.applyRetention({ maxDetails, previewToken });
      throw Object.assign(new Error('Invalid retention action'), { statusCode: 400 });
    }

    if (upper === 'POST' && pathname === '/api/history/pin') {
      return this.hub.store.setJobPinned(bodyObj?.jobId, bodyObj?.pinned, bodyObj?.conversationId);
    }

    if (upper === 'POST' && pathname === '/api/history/clear') {
      if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
        throw Object.assign(new Error('清空历史记录需要 JSON 对象'), { statusCode: 400 });
      }
      const { scope, conversationId } = bodyObj;
      const clearAll = scope === 'all' && !Object.hasOwn(bodyObj, 'conversationId');
      const targeted = (scope === undefined || scope === 'conversation')
        && typeof conversationId === 'string' && conversationId.trim().length > 0 && conversationId.trim().length <= 128
        && !/[\x00-\x1f\x7f]/.test(conversationId);
      if ((!targeted && !clearAll) || Object.keys(queryObj).length ||
          Object.keys(bodyObj).some((key) => key !== 'scope' && key !== 'conversationId')) {
        throw Object.assign(new Error('请指定有效的 conversationId 或明确选择清空全部'), { statusCode: 400 });
      }
      return { ok: true, ...this.hub.store.clearHistory({ conversationId }) };
    }

    if (upper === 'POST' && pathname === '/api/client-heartbeat') {
      this.onClientHeartbeat?.(bodyObj || {});
      return { ok: true };
    }

    const err = new Error(`Not found: ${upper} ${pathname}`);
    err.statusCode = 404;
    throw err;
  }

  async _handleHttp(req, res) {
    const origin = String(req.headers.origin || '').trim();
    if (origin && !isAllowedOrigin(origin)) {
      res.writeHead(403, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Forbidden origin' }));
      return;
    }

    const corsHeaders = {
      'Cache-Control': 'no-store, no-cache, must-revalidate',
      ...(origin ? { 'Access-Control-Allow-Origin': origin, Vary: 'Origin' } : {}),
      'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
      'Access-Control-Allow-Headers': 'Content-Type, X-Bridge-Token',
      'Access-Control-Allow-Private-Network': 'true',
    };

    if (req.method === 'OPTIONS') {
      res.writeHead(204, corsHeaders);
      res.end();
      return;
    }

    let url;
    try {
      url = new URL(req.url || '/', `http://127.0.0.1:${this.port}`);
    } catch {
      res.writeHead(400, corsHeaders);
      res.end('Bad request');
      return;
    }

    const headerToken = String(req.headers['x-bridge-token'] || '').trim();
    const providedToken = headerToken || url.searchParams.get('token')?.trim();

    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Standalone web UI is disabled; use the Antigravity right sidecar panel.' }));
      return;
    }

    const headerOnly = url.pathname === '/api/reload' || url.pathname === '/api/panel-bundle' ||
      (url.pathname === '/api/state' && url.searchParams.has('panelBundle'));
    const fullAccess = (headerOnly ? headerToken : providedToken) === this.token;
    const capsuleAccess = this._capsuleTokens.has(providedToken);
    if (!fullAccess && (headerOnly || !capsuleAccess)) {
      res.writeHead(capsuleAccess ? 403 : 401, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: capsuleAccess ? 'Action outside capsule scope' : 'Unauthorized' }));
      return;
    }

    try {
      const queryObj = Object.fromEntries([...url.searchParams].filter(([k]) => k !== 'token'));
      const needsClearScope = url.pathname === '/api/history/clear';
      const bodyObj = req.method === 'POST' ? await readJsonBody(req, needsClearScope ? null : {}) : {};
      const result = fullAccess
        ? await this.dispatchApi(req.method, url.pathname, queryObj, bodyObj)
        : await this.dispatchCapsuleApi(providedToken, req.method, url.pathname, queryObj, bodyObj);
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      res.writeHead(status, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  }
}
