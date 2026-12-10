#!/usr/bin/env node
/**
 * @fileoverview Cross-platform installer & health check for AGY-Codex-CLI-Bridge.
 * Usage:
 *   node scripts/install.mjs [install|doctor|uninstall]
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, cpSync, createReadStream, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync,
  readFileSync, readlinkSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep, toNamespacedPath } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const SOURCE_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..');
// Doctor must be able to locate both trees even if a source library is missing or invalid.
const geminiDir = process.env.ANTIGRAVITY_GEMINI_DIR?.trim() || join(homedir(), '.gemini');
const TARGET_DIR = resolve(geminiDir, 'config', 'plugins', 'agy-codex-bridge');

const JSON_FILES = new Set(['plugin.json', 'package.json', 'mcp_config.json', 'sidecars/panel/sidecar.json']);
const REQUIRED_FILES = [
  ...JSON_FILES,
  'assets/logo.svg',
  'bridge-daemon.mjs',
  'lib/capsule-api.mjs',
  'lib/cdp-injector.mjs',
  'lib/codex-client.mjs',
  'lib/execution-policy.mjs',
  'lib/file-tools.mjs',
  'lib/git-changes.mjs',
  'lib/http-bridge.mjs',
  'lib/hub-service.mjs',
  'lib/loopback-websocket.mjs',
  'lib/paths.mjs',
  'lib/session-scope.mjs',
  'lib/step-format.mjs',
  'lib/store.mjs',
  'mcp/hub-client.mjs',
  'mcp/server.mjs',
  'scripts/install.mjs',
  'sidecars/panel/main.mjs',
  'sidecars/panel/overlay-client.js',
  'sidecars/panel/web/app.js',
  'sidecars/panel/web/index.html',
  'sidecars/panel/web/render-helpers.mjs',
  'sidecars/panel/web/styles.css',
  'sidecars/panel/web/unified-diff.mjs',
  'rules/AGENTS.md',
  'skills/codex-bridge/SKILL.md',
];
const EXCLUDED_NAMES = new Set(['node_modules', '.vscode', '.idea', 'coverage']);
const BUSY_ERRORS = new Set(['EBUSY', 'EPERM', 'EACCES']);

function isReplaceable(rel) {
  return basename(rel).toLowerCase() !== '.git' && !(dirname(rel).toLowerCase() === 'rules' && /\.local\.md$/i.test(rel));
}

function isDistributed(rel) {
  return isReplaceable(rel) && !EXCLUDED_NAMES.has(basename(rel).toLowerCase())
    && !/\.(tmp|log)$/i.test(rel) && rel.toLowerCase() !== 'agents.local.md';
}

function* pluginEntries(root, include = isDistributed, subdir = '') {
  for (const entry of readdirSync(join(root, subdir), { withFileTypes: true })) {
    const rel = join(subdir, entry.name);
    if (!include(rel)) continue;
    yield [rel, entry];
    if (entry.isDirectory()) yield* pluginEntries(root, include, rel);
  }
}

function inspectPlugin(dir, fail) {
  console.log(`[doctor] Plugin directory: ${dir}`);
  const coreFiles = new Map();
  for (const rel of REQUIRED_FILES) {
    try {
      const file = join(dir, rel);
      if (!statSync(file, { throwIfNoEntry: false })?.isFile()) {
        fail(`MISSING: ${rel}`);
        continue;
      }
      const content = readFileSync(file);
      coreFiles.set(rel, createHash('sha256').update(content).digest('hex'));
      if (JSON_FILES.has(rel)) JSON.parse(content.toString('utf8'));
    } catch (error) {
      fail(`${rel}: ${error.message}`);
    }
  }

  try {
    for (const [rel, entry] of pluginEntries(dir)) {
      if (entry.isDirectory() || !/\.m?js$/i.test(rel)) continue;
      const check = spawnSync(process.execPath, ['--check', join(dir, rel)], { encoding: 'utf8', windowsHide: true });
      if (check.status !== 0) {
        const detail = check.stderr?.trim() || check.error?.message || check.signal;
        fail(`Syntax check failed: ${rel}\n${detail}`);
      }
    }
  } catch (error) {
    fail(`Cannot inspect scripts: ${error.message}`);
  }
  return coreFiles;
}

async function runDoctor(dir, installedDir, { verifiedFiles, requireLiveHealth = true } = {}) {
  let healthy = true;
  function fail(message) {
    console.error(`[doctor] ${message}`);
    healthy = false;
  }

  const coreFiles = verifiedFiles || inspectPlugin(dir, fail);
  console.log(`[doctor] Node.js: ${process.version}`);
  if (Number(process.versions.node.split('.')[0]) < 20) fail('Requires Node.js >= 20');
  try {
    const { resolveCodexLaunchSpec } = await import('../lib/codex-client.mjs');
    const { command, baseArgs, shell, resolvedPath } = resolveCodexLaunchSpec(process.env);
    if (!statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) throw new Error('Check CODEX_BIN or PATH.');
    if (process.platform !== 'win32') accessSync(resolvedPath, constants.X_OK);
    const check = spawnSync(command, [...baseArgs, '--version'], { shell, timeout: 5000, windowsHide: true, stdio: 'ignore' });
    if (check.status !== 0) throw new Error('codex --version failed');
    console.log('[doctor] Codex CLI 可执行 · 是');
  } catch (error) {
    fail(`Codex CLI 可执行 · 否 · Codex CLI could not be resolved: ${error.message}`);
  }

  let liveHealth;
  let hubReached = false;
  try {
    const { getBridgePaths, isProcessAlive, readJsonSafeSync } = await import('../lib/paths.mjs');
    const lease = readJsonSafeSync(getBridgePaths().leaseFile);
    if (lease?.token && Number.isInteger(lease.port) && isProcessAlive(lease.pid)) {
      const base = `http://127.0.0.1:${lease.port}`;
      const options = { headers: { 'X-Bridge-Token': lease.token }, redirect: 'error', signal: AbortSignal.timeout(2000) };
      const ping = await fetch(base + '/api/ping', options);
      hubReached = ping.ok && (await ping.json()).pid === lease.pid;
      if (hubReached) {
        const res = await fetch(base + '/api/health', options);
        if (res.ok) liveHealth = await res.json();
      }
    }
  } catch {
    // The IDE and Hub may be stopped during installation.
  }
  console.log('[doctor] Hub 可达 · ' + (hubReached ? '是' : '否 · 请打开 IDE 后复查'));
  const capsule = liveHealth?.capsule;
  console.log('[doctor] 胶囊可注入（WebSocket/CDP） · ' + (capsule?.injectable === true ? '是' : capsule?.injectable === false ? '否' : '未验证')
    + ' · ' + (capsule?.reason || (hubReached ? 'Hub 尚未提供探测结果' : '等待 Hub 与 AGY 主窗口')));

  if (requireLiveHealth && capsule?.injectable === false) healthy = false;

  if (installedDir && dir !== installedDir && existsSync(installedDir)) {
    const installed = inspectPlugin(installedDir, fail);
    if (REQUIRED_FILES.some((rel) => coreFiles.get(rel) !== installed.get(rel))) {
      console.log('[doctor] Note: installed plugin copy differs from source; run "node scripts/install.mjs install" to sync.');
    }
  }

  if (healthy) {
    if (hubReached && capsule?.injectable === true) console.log('[doctor] All checks passed!');
    else console.log('[doctor] 安装文件检查通过。运行状态见上方三项诊断。');
  } else {
    process.exitCode = 1;
    console.error('[doctor] Check failed.');
  }
  return healthy;
}

function physicalPath(path) {
  if (existsSync(path) || path === dirname(path)) return realpathSync(path);
  return join(physicalPath(dirname(path)), basename(path));
}

function directoriesOverlap(source, target) {
  return [relative(source, target), relative(target, source)].some((rel) => !isAbsolute(rel) && rel.split(sep)[0] !== '..');
}

function assertSeparateTrees() {
  if (directoriesOverlap(SOURCE_ROOT, TARGET_DIR) || directoriesOverlap(realpathSync(SOURCE_ROOT), physicalPath(TARGET_DIR))) {
    throw new Error(`Source and installation directories overlap: ${SOURCE_ROOT} and ${TARGET_DIR}`);
  }
  if (lstatSync(TARGET_DIR, { throwIfNoEntry: false })?.isSymbolicLink()) {
    throw new Error(`Installation directory is a symbolic link: ${TARGET_DIR}`);
  }
}

// Private rules in the installation take precedence on name collisions. Never import
// Git metadata from the distribution or replace an existing checkout's own metadata.
function preserveInstalled(oldDir, stageDir, manifest, subdir = '') {
  for (const entry of readdirSync(join(oldDir, subdir), { withFileTypes: true })) {
    const rel = join(subdir, entry.name);
    if (!isReplaceable(rel)) {
      let parent = stageDir;
      for (const part of subdir.split(sep).filter(Boolean)) {
        parent = join(parent, part);
        const stat = lstatSync(parent, { throwIfNoEntry: false });
        if (stat && !stat.isDirectory()) throw new Error(`Private file conflicts with staged path: ${rel}`);
        if (!stat) {
          mkdirSync(parent);
          manifest.set(relative(stageDir, parent), 'directory');
        }
      }
      const dest = join(stageDir, rel);
      if (lstatSync(dest, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error(`Private file conflicts with staged link: ${rel}`);
      cpSync(join(oldDir, rel), dest, { recursive: true, verbatimSymlinks: true });
    } else if (entry.isDirectory()) {
      preserveInstalled(oldDir, stageDir, manifest, rel);
    }
  }
}

async function restoreInstallation(backup, target) {
  for (let attempt = 0; ; attempt++) {
    try { renameSync(backup, target); return; }
    catch (err) {
      if (attempt === 4 || !BUSY_ERRORS.has(err.code)) throw err;
      await delay(50 * (attempt + 1));
    }
  }
}

async function fileDigest(file) {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

function copyEntries(source, dest, entries) {
  // Windows Node 20 supplies extended-length paths to cpSync's filter.
  const base = toNamespacedPath(source);
  cpSync(source, dest, {
    recursive: true, verbatimSymlinks: true,
    filter: (src) => {
      const rel = relative(base, toNamespacedPath(src));
      return !rel || entries.has(rel);
    },
  });
}

async function fileManifest(root, entries = pluginEntries(root, isReplaceable), verified) {
  const manifest = new Map();
  for (const [rel, entry] of entries) {
    const path = join(root, rel);
    let signature;
    if (entry.isDirectory()) signature = 'directory';
    else if (entry.isSymbolicLink()) signature = 'link:' + readlinkSync(path);
    else if (entry.isFile()) signature = 'file:' + (verified?.get(rel.split(sep).join('/')) ?? await fileDigest(path));
    else throw new Error(`Unsupported installation entry: ${path}`);
    manifest.set(rel, signature);
  }
  return manifest;
}

function verifyManifest(expected, actual, message) {
  for (const rel of [...expected.keys(), ...actual.keys()]) {
    if (expected.get(rel) !== actual.get(rel)) throw new Error(`${message}: ${rel}`);
  }
}

function syncEntries(source, desired, current) {
  // Remove children first. rmdirSync can only remove empty directories.
  for (const [rel, before] of [...current].reverse()) {
    const after = desired.get(rel);
    if (before === after || (before.startsWith('file:') && after?.startsWith('file:'))) continue;
    const dest = join(TARGET_DIR, rel);
    if (before === 'directory') rmdirSync(dest);
    else unlinkSync(dest);
    current.delete(rel);
  }

  for (const [rel, signature] of desired) {
    if (current.get(rel) === signature) continue;
    const dest = join(TARGET_DIR, rel);
    if (signature === 'directory') {
      mkdirSync(dest);
      current.set(rel, signature);
      continue;
    }
    const temp = mkdtempSync(join(dirname(dest), '.agy-codex-sync-'));
    try {
      const pending = join(temp, 'entry');
      cpSync(join(source, rel), pending, { verbatimSymlinks: true });
      renameSync(pending, dest);
      current.set(rel, signature);
    } finally {
      rmSync(temp, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
    }
  }
}

async function installPlugin() {
  assertSeparateTrees();
  const parent = dirname(TARGET_DIR);
  mkdirSync(parent, { recursive: true });
  const transaction = mkdtempSync(join(parent, '.agy-codex-install-'));
  const staged = join(transaction, 'next');
  const previous = join(transaction, 'previous');
  let rollback;
  let keepBackup = false;
  try {
    const entries = new Map(pluginEntries(SOURCE_ROOT));
    copyEntries(SOURCE_ROOT, staged, entries);
    const verified = inspectPlugin(staged, (message) => { throw new Error(message); });
    const desired = await fileManifest(staged, undefined, verified);
    verifyManifest(await fileManifest(SOURCE_ROOT, entries), desired, 'Staged entry differs from source');
    // The running Hub belongs to the old installation while the replacement is staged.
    if (!await runDoctor(staged, null, { verifiedFiles: verified, requireLiveHealth: false })) throw new Error('Installation check failed');
    if (existsSync(TARGET_DIR)) {
      preserveInstalled(TARGET_DIR, staged, desired);
      try { renameSync(TARGET_DIR, previous); }
      catch (error) {
        if (!BUSY_ERRORS.has(error.code)) throw error;
        console.log(`[install] ${error.code} moving the installation directory, synchronizing files in place.`);
        const original = await fileManifest(TARGET_DIR);
        copyEntries(TARGET_DIR, previous, original);
        verifyManifest(original, await fileManifest(previous), 'Backup entry differs from installation');

        // Record successful mutations so rollback can skip a persistently locked file.
        let current = new Map(original);
        const sync = async (source, expected) => {
          syncEntries(source, expected, current);
          verifyManifest(expected, await fileManifest(TARGET_DIR), 'Synchronized entry differs from ' + source);
        };
        rollback = async () => {
          try { current = await fileManifest(TARGET_DIR); }
          catch { /* Use the recorded mutations if a file also denies reads. */ }
          await sync(previous, original);
        };
        await sync(staged, desired);
        return;
      }
      rollback = () => restoreInstallation(previous, TARGET_DIR);
    }
    renameSync(staged, TARGET_DIR);
  } catch (error) {
    try {
      await rollback?.();
    } catch (restoreError) {
      keepBackup = true;
      throw new Error(`${error.message}. Restore failed: ${restoreError.message}. Recovery directory: ${transaction}`);
    }
    throw error;
  } finally {
    if (!keepBackup) {
      try { rmSync(transaction, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 }); }
      catch (error) { console.warn(`[install] Temporary directory retained: ${transaction} (${error.code})`); }
    }
  }
}

const action = (process.argv[2] || 'install').toLowerCase();
try {
  if (action === 'doctor') {
    await runDoctor(SOURCE_ROOT, TARGET_DIR);
  } else if (action === 'uninstall') {
    if (SOURCE_ROOT === TARGET_DIR) throw new Error(`Current working copy IS ${TARGET_DIR}. Remove the folder manually after closing Antigravity.`);
    if (existsSync(TARGET_DIR)) {
      assertSeparateTrees();
      rmSync(TARGET_DIR, { recursive: true, force: true });
      console.log(`[uninstall] Removed ${TARGET_DIR}`);
    } else {
      console.log(`[uninstall] Nothing to remove at ${TARGET_DIR}`);
    }
  } else if (action === 'install') {
    if (SOURCE_ROOT !== TARGET_DIR) {
      await installPlugin();
      console.log(`[install] Installed AGY-Codex-Bridge -> ${TARGET_DIR}`);
    } else {
      console.log(`[install] Already located at target path: ${TARGET_DIR}`);
      await runDoctor(TARGET_DIR);
    }
  } else {
    throw new Error(`Unknown command: ${action}. Expected install | doctor | uninstall.`);
  }
} catch (error) {
  console.error(`[${action}] ${error.message}`);
  process.exitCode = 1;
}
