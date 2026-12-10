/**
 * @fileoverview Single-leader Control Hub daemon hosting CodexBridgeHub, HttpBridgeServer, and CDP capsule injector.
 */

import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, readdirSync, readFileSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { CdpCapsuleInjector } from './lib/cdp-injector.mjs';
import { HttpBridgeServer } from './lib/http-bridge.mjs';
import { CodexBridgeHub } from './lib/hub-service.mjs';
import { computeDaemonCodeHash, isPluginInstallInProgress } from './lib/runtime-assets.mjs';
import {
  ensureDirSync,
  ensurePrivateDataDir,
  getBridgePaths,
  isProcessAlive,
  PLUGIN_ROOT,
  readJsonSafeSync,
  resolveBridgeDataDir,
  writeJsonAtomicSync,
} from './lib/paths.mjs';

const DATA_DIR = resolveBridgeDataDir();
const paths = getBridgePaths(DATA_DIR);
ensurePrivateDataDir(paths.dataDir);
ensureDirSync(paths.clientsDir);

function removeEmptyDirectory(dir) {
  try { rmdirSync(dir); }
  catch (err) {
    if (!['ENOENT', 'ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM'].includes(err.code)) throw err;
  }
}

// All contenders hold the same guard from stale-lock inspection through publication.
// Otherwise another cold start can claim the gap between unlink and exclusive create.
function tryClaimLeaderLockSync(payload) {
  const guard = paths.lockFile + '.reap';
  const staged = mkdtempSync(join(paths.dataDir, '.hub-reap-'));
  const owner = String(process.pid);
  let owned = staged;
  try {
    writeFileSync(join(staged, owner), '', { mode: 0o600 });
    try {
      // A nonempty directory is published atomically and cannot be replaced by rename.
      renameSync(staged, guard);
      owned = guard;
    } catch (err) {
      if (!['ENOTEMPTY', 'EEXIST', 'EBUSY', 'EPERM', 'EACCES'].includes(err.code)) throw err;
      let owners;
      try { owners = readdirSync(guard); } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
      for (const pid of owners) {
        if (/^\d+$/.test(pid) && !isProcessAlive(pid)) rmSync(join(guard, pid), { force: true });
      }
      removeEmptyDirectory(guard);
      return false;
    }
    let raw;
    try { raw = readFileSync(paths.lockFile, 'utf8'); } catch (err) { if (err.code !== 'ENOENT') throw err; }
    if (raw !== undefined) {
      let lock;
      try { lock = JSON.parse(raw); } catch { /* An interrupted wx write can be empty. */ }
      if (isProcessAlive(lock?.pid)) return false;
      if (!lock && Date.now() - statSync(paths.lockFile).mtimeMs < 2500) return false;
      rmSync(paths.lockFile, { force: true });
    }
    writeFileSync(paths.lockFile, payload, { flag: 'wx', mode: 0o600 });
    return true;
  } finally {
    rmSync(join(owned, owner), { force: true });
    removeEmptyDirectory(owned);
  }
}

function acquireLeaderLockSync() {
  const payload = JSON.stringify({ pid: process.pid, startedAt: Date.now() });
  for (let attempt = 0; attempt < 25; attempt++) {
    const existing = readJsonSafeSync(paths.lockFile, null);
    if (isProcessAlive(existing?.pid)) {
      const lease = readJsonSafeSync(paths.leaseFile, null);
      if (lease?.pid === existing.pid && lease?.port && lease?.token) {
        console.error(`[agy-codex-bridge] Control Hub already running (pid=${existing.pid}, port=${lease.port}).`);
        return false;
      }
    } else {
      try {
        if (tryClaimLeaderLockSync(payload)) return true;
      } catch (error) {
        if (!['ENOENT', 'EEXIST', 'EPERM', 'EACCES', 'EBUSY'].includes(error.code)) throw error;
      }
    }
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 150);
  }
  return false;
}

if (!acquireLeaderLockSync()) {
  process.exit(0);
}

const daemonPath = join(PLUGIN_ROOT, 'bridge-daemon.mjs');
const bootCodeHash = computeDaemonCodeHash(PLUGIN_ROOT);
const bootCwd = process.cwd();
const hub = new CodexBridgeHub({ dataDir: DATA_DIR });
let reloadPending = false;
let restarting = false;
let shuttingDown = false;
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
  bootCodeHash,
  onReload: requestReload,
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

function hasUnfinishedWork() {
  return hub.pendingJobStarts > 0 || hub.store.activeJobCount > 0 || hub.store.pendingArchiveCount > 0;
}

function requestReload() {
  const info = { ok: true, pid: process.pid, codeHash: bootCodeHash };
  reloadPending = true;
  if (hasUnfinishedWork() || isPluginInstallInProgress(PLUGIN_ROOT)) {
    return { ...info, status: 'deferred', activeJobs: hub.store.activeJobCount, pendingArchives: hub.store.pendingArchiveCount };
  }
  if (!restarting) {
    if (shuttingDown || !existsSync(daemonPath)) throw Object.assign(new Error('Daemon unavailable for reload'), { statusCode: 503 });
    // Fence admission in the same tick as the idle check, before the response is flushed.
    restarting = true;
    hub.stopAcceptingJobs();
    setImmediate(() => void shutdown(0, true));
  }
  return { ...info, status: 'restarting' };
}

async function removeOwnedFile(file) {
  for (let attempt = 0; readJsonSafeSync(file)?.pid === process.pid; attempt++) {
    try { rmSync(file, { force: true }); return; }
    catch (err) {
      if (attempt === 3 || !['EBUSY', 'EPERM', 'EACCES'].includes(err.code)) {
        console.warn('[agy-codex-bridge] Could not release Hub ownership file:', err.message);
        return;
      }
      await delay(25);
    }
  }
}

async function shutdown(code = 0, respawn = false) {
  if (shuttingDown) return;
  shuttingDown = true;
  hub.stopAcceptingJobs();
  // Close the listener immediately. Existing HTTP responses, including codex_wait, drain.
  const stopped = httpBridge.stop();
  try { await cdpInjector.dispose(); } catch { /* Continue releasing the leader on CDP disconnect. */ }
  await Promise.allSettled([stopped, hub.shutdown()]);
  await removeOwnedFile(paths.leaseFile);
  await removeOwnedFile(paths.lockFile);
  if (respawn && existsSync(daemonPath)) {
    try {
      const child = spawn(process.execPath, [daemonPath], {
        cwd: existsSync(bootCwd) ? bootCwd : PLUGIN_ROOT,
        detached: true, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, AGY_CODEX_DATA_DIR: DATA_DIR },
      });
      await once(child, 'spawn');
      child.unref();
    } catch (err) {
      console.error('[agy-codex-bridge] Could not restart Control Hub:', err.message);
      code = 1;
    }
  }
  process.exit(code);
}

process.on('SIGINT', () => void shutdown(0));
process.on('SIGTERM', () => void shutdown(0));

await httpBridge.start();
function writeLease() {
  writeJsonAtomicSync(paths.leaseFile, {
    pid: process.pid, port: httpBridge.port, token: httpBridge.token, url: httpBridge.baseUrl,
    startedAt: bootTime, updatedAt: Date.now(), codeHash: bootCodeHash, pluginRoot: PLUGIN_ROOT,
  });
}
writeLease();

// Warm models/quota asynchronously in background
void hub.warmMetadata({ force: true });

if (!disableCdp) {
  cdpInjector.start();
}

// Watch active client PIDs; exit cleanly when dataDir disappears, lock changes owner, or all clients exit.
const clientWatchTimer = setInterval(() => {
  if (shuttingDown || restarting) return;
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

    writeLease();
    if (!reloadPending && process.env.AGY_CODEX_DISABLE_AUTO_RELOAD !== '1') {
      try {
        if (computeDaemonCodeHash(PLUGIN_ROOT) !== bootCodeHash && !isPluginInstallInProgress(PLUGIN_ROOT)) reloadPending = true;
      } catch { /* An installation can briefly move the plugin tree. Probe again next tick. */ }
    }
    if (reloadPending && !hasUnfinishedWork() && existsSync(daemonPath)) {
      requestReload();
      return;
    }

    if (liveClients || hasUnfinishedWork()) {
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
