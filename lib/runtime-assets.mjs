import { createHash } from 'node:crypto';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { isProcessAlive, PLUGIN_ROOT, readJsonSafeSync } from './paths.mjs';

const daemonCache = new Map();
const panelCache = new Map();
// Bound staleness even on filesystems which alias mtime, ctime, size and file ID.
export const ASSET_RECHECK_MS = 60_000;
const panelFiles = [
  'sidecars/panel/web/styles.css',
  'sidecars/panel/web/unified-diff.mjs',
  'lib/step-format.mjs',
  'sidecars/panel/web/render-helpers.mjs',
  'sidecars/panel/web/app.js',
];

// The installer publishes this record only during activation and rollback. A
// transaction directory left behind by an exited installer cannot hold up updates.
export function isPluginInstallInProgress(root) {
  const parent = dirname(root);
  let siblings;
  try { siblings = readdirSync(parent); }
  catch (err) {
    if (['ENOENT', 'EACCES', 'EPERM'].includes(err.code)) return false;
    throw err;
  }
  return siblings.some((name) => {
    if (!name.startsWith('.agy-codex-install-')) return false;
    const owner = readJsonSafeSync(join(parent, name, 'activating.json'));
    return typeof owner?.pluginRoot === 'string' && !relative(root, owner.pluginRoot) && isProcessAlive(owner.pid);
  });
}

function readAssetSet(cache, root, names, build, deferUpdate) {
  const previous = cache.get(root);
  const now = performance.now();
  const recheck = previous && now - previous.checkedAt >= ASSET_RECHECK_MS;
  const files = names.map((name, i) => {
    const path = join(root, name);
    const { mtimeMs, size, ctimeMs, ino } = statSync(path);
    const old = previous?.files[i];
    // ctime and file identity also catch atomic replacements with preserved timestamps.
    if (!recheck && old?.name === name && old.mtimeMs === mtimeMs && old.size === size && old.ctimeMs === ctimeMs && old.ino === ino) return old;
    return { name, mtimeMs, size, ctimeMs, ino, bytes: readFileSync(path) };
  });
  if (previous?.files.length === files.length && files.every((file, i) => file === previous.files[i])) return previous.value;
  if (previous && deferUpdate?.(root)) return previous.value;
  const hash = createHash('sha256');
  for (const { name, bytes } of files) hash.update(name + '\0' + bytes.length + '\0').update(bytes);
  const digest = hash.digest('hex');
  const value = digest === previous?.digest ? previous.value : build(digest, files);
  cache.set(root, { files, digest, value, checkedAt: recheck || !previous ? now : previous.checkedAt });
  return value;
}

export function computeDaemonCodeHash(pluginRoot = PLUGIN_ROOT) {
  const root = resolve(pluginRoot);
  const modules = readdirSync(join(root, 'lib'), { withFileTypes: true })
    .filter((entry) => !entry.isDirectory() && entry.name.endsWith('.mjs'))
    .map((entry) => 'lib/' + entry.name).sort();
  return readAssetSet(daemonCache, root, ['bridge-daemon.mjs', ...modules], (hash) => hash);
}

function buildPanelBundle(hash, files) {
  const version = hash.slice(0, 16);
  const css = files[0].bytes.toString('utf8');
  const helpers = files.slice(1, -1).map(({ bytes }) =>
    bytes.toString('utf8').replace(/^export\s+(?=(?:async\s+)?(?:function|const|let|var|class)\b)/gm, ''));
  const app = files.at(-1).bytes.toString('utf8').replace(/^import\s+\{[^}]+\}\s+from\s+['"]\.\/[^'"]+\.mjs['"];\r?\n?/gm, '');
  // SafeContentFrame uses blob: documents. Keep every local import inside one classic script.
  const script = `(() => {\n'use strict';\nwindow.__AGY_BRIDGE_PANEL_VERSION__ = ${JSON.stringify(version)};\n${helpers.join('\n')}\n${app}\n})();\n`;
  return Object.freeze({ version, css, script });
}

export function loadPanelBundle(pluginRoot = PLUGIN_ROOT) {
  const root = resolve(pluginRoot);
  try { return readAssetSet(panelCache, root, panelFiles, buildPanelBundle, isPluginInstallInProgress); }
  catch (err) {
    // Keep state polling and existing Sidecars usable while the installation is being moved.
    const last = panelCache.get(root);
    if (last && ['ENOENT', 'ENOTDIR', 'EBUSY', 'EPERM', 'EACCES', 'ESTALE'].includes(err.code)) return last.value;
    throw err;
  }
}

export function getPanelAssetsVersion(pluginRoot = PLUGIN_ROOT) {
  return loadPanelBundle(pluginRoot).version;
}
