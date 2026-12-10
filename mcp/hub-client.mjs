/**
 * @fileoverview Client helper for Sidecar and MCP processes to ensure and talk to the shared Control Hub.
 */

import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureDirSync,
  ensurePrivateDataDir,
  getBridgePaths,
  isProcessAlive,
  PLUGIN_ROOT,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from '../lib/paths.mjs';

function canRetryRequest(err, method, receivedHeaders) {
  if (err.statusCode) return method === 'GET' && err.statusCode === 401;
  const detail = [err.code, err.message, err.cause?.code, err.cause?.message].join(' ');
  // A refused connection never delivered a request. Other disconnects can follow a committed write.
  if (!receivedHeaders && /\bECONNREFUSED\b/i.test(detail)) return true;
  return method === 'GET' && /fetch failed|ECONNRESET|UND_ERR_SOCKET|socket/i.test(detail);
}

export class HubClient {
  constructor({ role = 'client', dataDir = resolveBridgeDataDir() } = {}) {
    this.role = role;
    this.dataDir = dataDir;
    this.paths = getBridgePaths(dataDir);
    this.clientFile = join(this.paths.clientsDir, `${role}-${process.pid}.json`);
    this._ensuring = null;
    ensurePrivateDataDir(this.paths.dataDir);
    ensureDirSync(this.paths.clientsDir);
    this.registerClient();
  }

  registerClient() {
    try {
      writeJsonAtomicSync(this.clientFile, {
        role: this.role,
        pid: process.pid,
        registeredAt: Date.now(),
      });
    } catch {
      // ignore
    }
  }

  unregisterClient() {
    try {
      if (existsSync(this.clientFile)) rmSync(this.clientFile, { force: true });
    } catch {
      // ignore
    }
  }

  async _pingLease(lease) {
    if (!Number.isInteger(lease?.port) || lease.port < 1 || lease.port > 65535 || !lease.token || !lease.pid) return null;
    if (!isProcessAlive(lease.pid)) return null;
    try {
      const res = await fetch(`http://127.0.0.1:${lease.port}/api/ping`, {
        headers: { 'X-Bridge-Token': lease.token }, redirect: 'error', signal: AbortSignal.timeout(1200),
      });
      const ping = await res.json();
      return res.ok && ping?.pid === lease.pid ? lease : null;
    } catch {
      return null;
    }
  }

  async ensureHub() {
    if (this._ensuring) return this._ensuring;
    if (!existsSync(this.clientFile)) this.registerClient();
    this._ensuring = this._spawnAndWaitHub().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _spawnAndWaitHub() {
    // Concurrent callers share the lease probe as well as any cold start.
    const recheck = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
    if (recheck) return recheck;

    const deadline = Date.now() + 9000;
    let child;
    while (Date.now() < deadline) {
      const lock = readJsonSafeSync(this.paths.lockFile, null);
      // A new client may arrive while the previous daemon is releasing its lease.
      if (!child && !(lock?.pid && isProcessAlive(lock.pid))) {
        const daemonPath = join(PLUGIN_ROOT, 'bridge-daemon.mjs');
        // Node 20 without a global WebSocket uses the daemon's built-in loopback transport.
        child = spawn(process.execPath, [daemonPath], {
          detached: true, stdio: 'ignore', windowsHide: true,
          env: { ...process.env, AGY_CODEX_DATA_DIR: this.dataDir },
        });
        const starting = child;
        const release = () => { if (child === starting) child = null; };
        child.once('error', release);
        child.once('exit', release);
        child.unref();
      }
      await new Promise((resolve) => setTimeout(resolve, 200));
      const lease = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
      if (lease) return lease;
    }
    throw new Error('Timed out waiting for AGY-Codex-Bridge Control Hub to start.');
  }

  async callApi(path, { method = 'GET', body = undefined, timeoutMs = 150_000 } = {}) {
    method = method.toUpperCase();
    let lease = await this.ensureHub();
    const payload = body !== undefined ? JSON.stringify(body) : undefined;
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      for (let attempt = 0; ; attempt++) {
        let receivedHeaders = false;
        try {
          const res = await fetch(`http://127.0.0.1:${lease.port}${path}`, {
            method, redirect: 'error', signal: ctrl.signal,
            headers: {
              'X-Bridge-Token': lease.token,
              ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
            },
            body: payload,
          });
          receivedHeaders = true;
          const data = await res.json().catch((err) => {
            if (err instanceof SyntaxError) return {};
            throw err;
          });
          if (!res.ok) throw Object.assign(new Error(data?.error || `HTTP ${res.status}`), { statusCode: res.status });
          return data;
        } catch (err) {
          if (attempt || ctrl.signal.aborted || !canRetryRequest(err, method, receivedHeaders)) throw err;
          lease = await this.ensureHub();
        }
      }
    } finally {
      clearTimeout(timer);
    }
  }
}
