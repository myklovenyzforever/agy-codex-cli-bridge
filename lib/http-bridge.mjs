/**
 * @fileoverview Protected loopback HTTP API server for AGY-Codex-Bridge (Sidecar & MCP backend).
 */

import { randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { readFileSlice } from './file-tools.mjs';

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
      total += c.length;
      if (total > MAX_BODY_BYTES) {
        req.destroy(new Error('Request body too large'));
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8').trim();
      if (!raw) return resolve(emptyBody);
      try {
        resolve(JSON.parse(raw));
      } catch (err) {
        reject(new Error(`Invalid JSON body: ${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

export class HttpBridgeServer {
  constructor({ hub, onClientHeartbeat = null, onSettingsUpdated = null } = {}) {
    this.hub = hub;
    this.onClientHeartbeat = onClientHeartbeat;
    this.onSettingsUpdated = onSettingsUpdated;
    this.token = randomBytes(32).toString('hex');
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
    if (!this._server) return;
    const srv = this._server;
    this._server = null;
    await new Promise((resolve) => srv.close(() => resolve()));
  }

  _notifySettingsUpdated(settings) {
    if (this.onSettingsUpdated) {
      void Promise.resolve().then(() => this.onSettingsUpdated(settings)).catch((err) => {
        console.warn('[bridge] Settings update callback failed:', err);
      });
    }
  }

  async dispatchApi(method, pathname, queryObj = {}, bodyObj = {}) {
    const upper = String(method || 'GET').toUpperCase();

    if (upper === 'GET' && pathname === '/api/ping') {
      return {
        ok: true,
        pid: process.pid,
        port: this.port,
        version: '1.4.0',
      };
    }

    if (upper === 'GET' && pathname === '/api/state') {
      return this.hub.getState({
        historyLimit: queryObj.limit ? Number(queryObj.limit) : undefined,
        search: queryObj.search || '',
        model: queryObj.model || '',
        conversationId: queryObj.conversationId || null,
        workspacePath: queryObj.workspacePath || null,
        conversationTitle: queryObj.conversationTitle || null,
      });
    }

    if (upper === 'GET' && pathname === '/api/models') {
      return this.hub.getModelsAndQuota({
        force: queryObj.force === '1' || queryObj.force === 'true',
        requireRateLimits: false,
        conversationId: queryObj.conversationId || null,
      });
    }

    if (upper === 'GET' && pathname === '/api/job') {
      const id = String(queryObj.id || '').trim();
      if (!id) throw new Error('Missing job id');
      const job = this.hub.getJobDetail(id);
      if (!job) {
        const err = new Error(`Job not found: ${id}`);
        err.statusCode = 404;
        throw err;
      }
      return { ok: true, job };
    }

    if (upper === 'POST' && pathname === '/api/settings') {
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
        draftKey: bodyObj?.draftKey,
        workspacePath: bodyObj?.workspacePath,
      });
      this._notifySettingsUpdated(res.settings);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/sync-config') {
      const cid = bodyObj?.conversationId || queryObj.conversationId;
      const res = await this.hub.syncSettingsToConfigToml(cid ? this.hub.resolveEffectiveParams({ conversationId: cid }) : undefined);
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/refresh') {
      const res = await this.hub.getModelsAndQuota({
        force: true, conversationId: bodyObj?.conversationId || queryObj.conversationId, claimPendingNew: false,
      });
      return { ok: true, ...res };
    }

    if (upper === 'POST' && pathname === '/api/test-connection') {
      return this.hub.testConnection({ conversationId: bodyObj?.conversationId });
    }

    if (upper === 'POST' && pathname === '/api/run') {
      return this.hub.startAndWaitJob(bodyObj || {});
    }

    if (upper === 'POST' && pathname === '/api/wait') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
      return this.hub.waitJob(jobId, {
        waitSec: bodyObj?.waitSec,
        steer: bodyObj?.steer,
        cancel: Boolean(bodyObj?.cancel),
      });
    }

    if (upper === 'POST' && pathname === '/api/steer') {
      const jobId = String(bodyObj?.jobId || '').trim();
      const steer = String(bodyObj?.steer || '').trim();
      if (!jobId || !steer) throw new Error('jobId and steer are required');
      const result = await this.hub.waitJob(jobId, { steer, waitSec: 5 });
      if (result.steerDelivered === false) {
        throw Object.assign(new Error('任务已结束，无法再追加纠偏指令'), { statusCode: 409 });
      }
      return result;
    }

    if (upper === 'POST' && pathname === '/api/cancel') {
      const jobId = String(bodyObj?.jobId || '').trim();
      if (!jobId) throw new Error('jobId is required');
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
        startLine: bodyObj?.startLine,
        endLine: bodyObj?.endLine,
      });
    }

    if (upper === 'POST' && pathname === '/api/history/clear') {
      if (!bodyObj || typeof bodyObj !== 'object' || Array.isArray(bodyObj)) {
        throw Object.assign(new Error('清空历史记录需要 JSON 对象'), { statusCode: 400 });
      }
      const { scope } = bodyObj;
      const conversationId = Object.hasOwn(bodyObj, 'conversationId') ? bodyObj.conversationId : queryObj.conversationId;
      const hasConversation = typeof conversationId === 'string' && Boolean(conversationId.trim());
      const validScope = scope === undefined || scope === 'conversation' || scope === 'all';
      const clearAll = conversationId === undefined && (scope === 'all' || Object.keys(bodyObj).length === 0);
      if (!validScope || (hasConversation ? scope === 'all' : !clearAll)) {
        throw Object.assign(new Error('请指定有效的 conversationId 或明确选择清空全部'), { statusCode: 400 });
      }
      const { clearedCount } = this.hub.store.clearHistory({ conversationId });
      return { ok: true, clearedCount };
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

    const providedToken = String(req.headers['x-bridge-token'] || url.searchParams.get('token') || '').trim();

    if (!url.pathname.startsWith('/api/')) {
      res.writeHead(404, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Standalone web UI is disabled; use the Antigravity right sidecar panel.' }));
      return;
    }

    if (providedToken !== this.token) {
      res.writeHead(401, { ...corsHeaders, 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unauthorized' }));
      return;
    }

    try {
      const queryObj = {};
      for (const [k, v] of url.searchParams.entries()) {
        if (k !== 'token') queryObj[k] = v;
      }
      const needsClearScope = url.pathname === '/api/history/clear' && queryObj.conversationId === undefined;
      const bodyObj = req.method === 'POST' ? await readJsonBody(req, needsClearScope ? null : {}) : {};
      const result = await this.dispatchApi(req.method, url.pathname, queryObj, bodyObj);
      res.writeHead(200, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify(result));
    } catch (err) {
      const status = Number(err?.statusCode) || 500;
      res.writeHead(status, { ...corsHeaders, 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: err?.message || 'Internal error' }));
    }
  }
}
