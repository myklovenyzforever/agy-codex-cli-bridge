/**
 * @fileoverview Client helper for Sidecar and MCP processes to ensure and talk to the shared Control Hub.
 */

import { spawn } from 'node:child_process';
import { existsSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import {
  ensureDirSync,
  getBridgePaths,
  isProcessAlive,
  PLUGIN_ROOT,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from '../lib/paths.mjs';

export class HubClient {
  constructor({ role = 'client', dataDir = resolveBridgeDataDir() } = {}) {
    this.role = role;
    this.dataDir = dataDir;
    this.paths = getBridgePaths(dataDir);
    this.clientFile = join(this.paths.clientsDir, `${role}-${process.pid}.json`);
    this._ensuring = null;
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
    if (!lease?.port || !lease?.token || !lease?.pid) return null;
    if (!isProcessAlive(lease.pid)) return null;
    try {
      const ctrl = new AbortController();
      const t = setTimeout(() => ctrl.abort(), 1200);
      t.unref?.();
      const res = await fetch(`http://127.0.0.1:${lease.port}/api/ping`, {
        headers: { 'X-Bridge-Token': lease.token },
        signal: ctrl.signal,
      });
      clearTimeout(t);
      if (!res.ok) return null;
      return lease;
    } catch {
      return null;
    }
  }

  async ensureHub() {
    this.registerClient();
    const existing = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
    if (existing) return existing;

    if (this._ensuring) return this._ensuring;
    this._ensuring = this._spawnAndWaitHub().finally(() => {
      this._ensuring = null;
    });
    return this._ensuring;
  }

  async _spawnAndWaitHub() {
    // Double check right before spawning
    const recheck = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
    if (recheck) return recheck;

    const lock = readJsonSafeSync(this.paths.lockFile, null);
    const daemonAlreadyStarting = lock?.pid && isProcessAlive(lock.pid);
    if (!daemonAlreadyStarting) {
      const daemonPath = join(PLUGIN_ROOT, 'bridge-daemon.mjs');
      const child = spawn(process.execPath, [daemonPath], {
        detached: true,
        stdio: 'ignore',
        windowsHide: true,
        env: {
          ...process.env,
          AGY_CODEX_DATA_DIR: this.dataDir,
        },
      });
      child.unref();
    }

    const deadline = Date.now() + 9000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 200));
      const lease = await this._pingLease(readJsonSafeSync(this.paths.leaseFile, null));
      if (lease) return lease;
    }
    throw new Error('Timed out waiting for AGY-Codex-Bridge Control Hub to start.');
  }

  async callApi(path, { method = 'GET', body = undefined, timeoutMs = 150_000 } = {}) {
    const lease = await this.ensureHub();
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs);
    timer.unref?.();
    try {
      const res = await fetch(`http://127.0.0.1:${lease.port}${path}`, {
        method,
        headers: {
          'X-Bridge-Token': lease.token,
          ...(body !== undefined ? { 'Content-Type': 'application/json' } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: ctrl.signal,
      });
      const data = await res.json().catch(() => ({}));
      if (!res.ok) {
        const err = new Error(data?.error || `HTTP ${res.status}`);
        err.statusCode = res.status;
        throw err;
      }
      return data;
    } finally {
      clearTimeout(timer);
    }
  }
}
