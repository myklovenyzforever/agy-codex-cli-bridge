/**
 * @fileoverview Single-leader Control Hub daemon hosting CodexBridgeHub, HttpBridgeServer, and CDP capsule injector.
 */

import { closeSync, existsSync, openSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { CdpCapsuleInjector } from './lib/cdp-injector.mjs';
import { HttpBridgeServer } from './lib/http-bridge.mjs';
import { CodexBridgeHub } from './lib/hub-service.mjs';
import {
  ensureDirSync,
  ensurePrivateDataDir,
  getBridgePaths,
  isProcessAlive,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from './lib/paths.mjs';

const DATA_DIR = resolveBridgeDataDir();
const paths = getBridgePaths(DATA_DIR);
ensurePrivateDataDir(paths.dataDir);
ensureDirSync(paths.clientsDir);

function acquireLeaderLockSync() {
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  for (let attempt = 0; attempt < 25; attempt++) {
    try {
      const fd = openSync(paths.lockFile, 'wx', 0o600);
      try {
        writeFileSync(fd, payload, 'utf8');
      } finally {
        closeSync(fd);
      }
      return true;
    } catch (err) {
      if (err?.code !== 'EEXIST') break;
      const existing = readJsonSafeSync(paths.lockFile, null);
      if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
        // Another live daemon owns hub.lock (maybe still warming up httpBridge); wait briefly or exit cleanly
        const lease = readJsonSafeSync(paths.leaseFile, null);
        if (lease?.pid === existing.pid && lease?.port && lease?.token) {
          console.error(`[agy-codex-bridge] Control Hub already running (pid=${existing.pid}, port=${lease.port}).`);
          return false;
        }
        // Sleep synchronously ~150ms via Atomics.wait before rechecking
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
        continue;
      }
      // Guard against deleting a brand-new 0-byte 'wx' lock while its owner is writing the PID
      if (!existing) {
        try {
          if (Date.now() - statSync(paths.lockFile).mtimeMs < 2500) {
            Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
            continue;
          }
        } catch {
          // ignore
        }
      }
      // Stale or corrupt lock file from a dead process: remove and retry atomic 'wx'
      try {
        rmSync(paths.lockFile, { force: true });
      } catch {
        // ignore
      }
    }
  }
  const existing = readJsonSafeSync(paths.lockFile, null);
  if (existing?.pid && existing.pid !== process.pid && isProcessAlive(existing.pid)) {
    return false;
  }
  writeJsonAtomicSync(paths.lockFile, { pid: process.pid, startedAt: Date.now() });
  return true;
}

if (!acquireLeaderLockSync()) {
  process.exit(0);
}

const hub = new CodexBridgeHub({ dataDir: DATA_DIR });
let sawClientRegistration = false;
const bootTime = Date.now();
const configuredGrace = Number(process.env.AGY_CODEX_RECONNECT_GRACE_MS ?? 20_000);
const graceMs = Number.isFinite(configuredGrace) && configuredGrace >= 0 ? configuredGrace : 20_000;
let idleSince = null;

// Keep CDP detached from temporary data directories and honor explicit opt-out.
const tmpRoot = resolve(tmpdir()).toLowerCase();
const isTempDataDir = paths.dataDir.toLowerCase().startsWith(tmpRoot);
const disableCdp = process.env.AGY_CODEX_DISABLE_CDP === '1' || isTempDataDir;

const httpBridge = new HttpBridgeServer({
  hub,
  onClientHeartbeat: (info) => {
    if (info?.pid) {
      sawClientRegistration = true;
      idleSince = null;
    }
  },
  onSettingsUpdated: () => {
    if (!disableCdp) return cdpInjector.syncNow({ rerunIfBusy: true });
  },
});

const cdpInjector = new CdpCapsuleInjector({ hub, httpBridge });
hub.capsuleHealth = (windowId) => disableCdp
  ? { injectable: null, reason: 'CDP 探测已停用' }
  : windowId && cdpInjector.windowHealth.size
    ? cdpInjector.windowHealth.get(windowId) || { injectable: null, reason: '等待验证此窗口' }
    : cdpInjector.health;

let shuttingDown = false;
async function shutdown(code = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  try {
    await cdpInjector.dispose();
  } catch {
    // ignore
  }
  try {
    await httpBridge.stop();
  } catch {
    // ignore
  }
  try {
    await hub.shutdown();
  } catch {
    // ignore
  }
  try {
    const curLease = readJsonSafeSync(paths.leaseFile, null);
    if (curLease?.pid === process.pid) rmSync(paths.leaseFile, { force: true });
    const curLock = readJsonSafeSync(paths.lockFile, null);
    if (curLock?.pid === process.pid) rmSync(paths.lockFile, { force: true });
  } catch {
    // ignore
  }
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

await httpBridge.start();
writeJsonAtomicSync(paths.leaseFile, {
  pid: process.pid,
  port: httpBridge.port,
  token: httpBridge.token,
  url: httpBridge.baseUrl,
  startedAt: bootTime,
  updatedAt: Date.now(),
});

// Warm models/quota asynchronously in background
void hub.warmMetadata({ force: true });

if (!disableCdp) {
  cdpInjector.start();
}

// Watch active client PIDs; exit cleanly when dataDir disappears, lock changes owner, or all clients exit.
const clientWatchTimer = setInterval(() => {
  if (shuttingDown) return;
  try {
    if (!existsSync(paths.dataDir)) {
      void shutdown(0);
      return;
    }

    const curLock = readJsonSafeSync(paths.lockFile, null);
    if (curLock?.pid && curLock.pid !== process.pid && isProcessAlive(curLock.pid)) {
      void shutdown(0);
      return;
    }

    const files = existsSync(paths.clientsDir)
      ? readdirSync(paths.clientsDir).filter((f) => f.endsWith('.json'))
      : [];
    let liveClients = 0;
    for (const f of files) {
      const full = join(paths.clientsDir, f);
      const rec = readJsonSafeSync(full, null);
      if (rec?.pid && isProcessAlive(rec.pid)) {
        liveClients++;
        sawClientRegistration = true;
      } else {
        try { rmSync(full, { force: true }); } catch {}
      }
    }

    // Refresh lease timestamp
    writeJsonAtomicSync(paths.leaseFile, {
      pid: process.pid,
      port: httpBridge.port,
      token: httpBridge.token,
      url: httpBridge.baseUrl,
      startedAt: bootTime,
      updatedAt: Date.now(),
    });

    if (liveClients || hub.store.activeJobCount) {
      idleSince = null;
    } else {
      const now = Date.now();
      idleSince ??= now;
      const idleMs = now - Math.max(idleSince, hub.lastJobEndedAt || 0);
      if (idleMs >= graceMs && (sawClientRegistration || now - bootTime >= 25_000)) void shutdown(0);
    }
  } catch {
    // ignore transient watch error
  }
}, Math.min(3000, Math.max(50, graceMs / 4)));
clientWatchTimer.unref?.();

console.error(`[agy-codex-bridge] Hub listening at ${httpBridge.baseUrl}`);
