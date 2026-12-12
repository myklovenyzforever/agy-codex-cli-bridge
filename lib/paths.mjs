/**
 * @fileoverview Shared path resolution, lease metadata paths, and atomic filesystem helpers.
 */

import { createHash } from 'node:crypto';
import { chmodSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
export const PLUGIN_ROOT = resolve(HERE, '..');

export const AGENT_AUTO = 'agent';
export const AUTO_MAX_REASONING_EFFORT = 'max';

export const REASONING_EFFORTS = Object.freeze([
  'low',
  'medium',
  'high',
  'xhigh',
  'max',
  'ultra',
  'persistent',
]);

export const SANDBOX_MODES = Object.freeze([
  'read-only',
  'workspace-write',
  'danger-full-access',
]);

export function resolveGeminiBaseDir(env = process.env, homeDir = homedir()) {
  const raw = String(env?.ANTIGRAVITY_GEMINI_DIR || '').trim();
  return raw || join(homeDir, '.gemini');
}

export function resolveCodexHomeDir(env = process.env, homeDir = homedir()) {
  const raw = String(env?.CODEX_HOME || '').trim();
  return raw || join(homeDir, '.codex');
}

export function resolveBridgeDataDir(env = process.env, homeDir = homedir()) {
  const explicit = String(env?.AGY_CODEX_DATA_DIR || '').trim();
  if (explicit) return resolve(explicit);
  const base = resolveGeminiBaseDir(env, homeDir);
  return join(base, 'antigravity', 'sidecar_data', 'agy-codex-bridge');
}

export function getBridgePaths(dataDir = resolveBridgeDataDir()) {
  const root = resolve(dataDir);
  return {
    dataDir: root,
    jobsDir: join(root, 'jobs'),
    pendingJobsDir: join(root, 'jobs', 'pending'),
    activeJobsFile: join(root, 'active-jobs.json'),
    pinnedJobsFile: join(root, 'pinned-jobs.json'),
    conversationsDir: join(root, 'conversations'),
    clientsDir: join(root, 'clients'),
    leaseFile: join(root, 'hub-lease.json'),
    lockFile: join(root, 'hub.lock'),
    settingsFile: join(root, 'settings.json'),
    historyIndexFile: join(root, 'history-index.jsonl'),
    threadsFile: join(root, 'threads.json'),
    conversationsFile: join(root, 'conversations.json'),
    logFile: join(root, 'hub.log'),
  };
}

function hashedConversationName(cid) {
  return '~' + createHash('sha256').update(cid).digest('hex');
}

export function sanitizeConversationDirName(cid) {
  const id = String(cid ?? '').trim();
  if (!id || id === '__unassigned__') return '__unassigned__';
  const portable = /^[a-z0-9_-][a-z0-9._-]{0,127}$/i.test(id) && !id.endsWith('.');
  const reserved = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(?:\.|$)/i.test(id) || id.toLowerCase() === '__unassigned__';
  return portable && !reserved ? id : hashedConversationName(id);
}

export function getConversationStoragePaths(dataDir, cid) {
  const root = join(resolve(dataDir), 'conversations');
  const name = sanitizeConversationDirName(cid);
  let dir = join(root, name);
  // On case-insensitive volumes two distinct host IDs can resolve to the same directory.
  if (existsSync(dir) && basename(realpathSync.native(dir)) !== name) {
    dir = join(root, hashedConversationName(String(cid).trim()));
  }
  return { dir, stateFile: join(dir, 'state.json'), historyFile: join(dir, 'history.jsonl') };
}

export function ensureDirSync(dirPath) {
  if (!existsSync(dirPath)) {
    mkdirSync(dirPath, { recursive: true, mode: 0o700 });
  }
}

export function ensurePrivateDataDir(dirPath) {
  ensureDirSync(dirPath);
  if (process.platform !== 'win32') chmodSync(dirPath, 0o700);
}

export function writeTextAtomicSync(filePath, content) {
  ensureDirSync(dirname(filePath));
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}.tmp`;
  writeFileSync(tmpPath, content, { encoding: 'utf8', flag: 'wx', mode: 0o600 });
  try {
    renameSync(tmpPath, filePath);
  } catch (err) {
    try {
      rmSync(tmpPath, { force: true });
    } catch {
      // ignore cleanup failure
    }
    throw err;
  }
}

export function writeJsonAtomicSync(filePath, data) {
  writeTextAtomicSync(filePath, JSON.stringify(data, null, 2));
}

export function readJsonSafeSync(filePath, fallback = null) {
  try {
    if (!existsSync(filePath)) return fallback;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return fallback;
  }
}

export function normalizeWindowsPath(inputPath) {
  const raw = String(inputPath || '').trim();
  if (!raw) return '';
  if (raw.startsWith('\\\\?\\UNC\\')) {
    return '\\\\' + raw.slice(8);
  }
  if (raw.startsWith('\\\\?\\')) {
    return raw.slice(4);
  }
  return resolve(raw);
}

export function getWorkspaceMatches(cwd, conversations) {
  const normCase = (s) => (process.platform === 'win32' ? String(s || '').toLowerCase() : String(s || ''));
  const pathKey = (path) => normCase(normalizeWindowsPath(path));
  const inside = (child, parent) => child.startsWith(parent.endsWith(sep) ? parent : parent + sep);
  const dir = pathKey(cwd);
  if (!dir) return [];
  const dirSegments = dir.split(sep).filter(Boolean);
  const dirBase = dirSegments[dirSegments.length - 1] || '';
  const matches = [];
  const nameMatches = [];
  for (const meta of conversations) {
    const workspace = pathKey(meta.workspacePath);
    if (workspace) {
      const exact = dir === workspace;
      if (exact || inside(dir, workspace) || inside(workspace, dir)) {
        matches.push({ meta, exact });
      }
      continue;
    }
    const wsName = normCase(String(meta.workspaceName || '').trim());
    if (wsName.length >= 2 && (dirBase === wsName || dirSegments.includes(wsName))) {
      nameMatches.push({ meta, exact: dirBase === wsName });
    }
  }
  return matches.length > 0 ? matches : nameMatches;
}

export function isProcessAlive(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return false;
  try {
    process.kill(num, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}
