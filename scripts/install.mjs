#!/usr/bin/env node
/**
 * @fileoverview Cross-platform installer & health check for AGY-Codex-CLI-Bridge.
 * Usage:
 *   node scripts/install.mjs [install|doctor|uninstall]
 */

import { spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  accessSync, constants, cpSync, existsSync, lstatSync, mkdirSync, readdirSync,
  readFileSync, realpathSync, rmdirSync, rmSync, statSync, unlinkSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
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
  'lib/cdp-injector.mjs',
  'lib/codex-client.mjs',
  'lib/file-tools.mjs',
  'lib/http-bridge.mjs',
  'lib/hub-service.mjs',
  'lib/paths.mjs',
  'lib/store.mjs',
  'mcp/hub-client.mjs',
  'mcp/server.mjs',
  'scripts/install.mjs',
  'sidecars/panel/main.mjs',
  'sidecars/panel/overlay-client.js',
  'sidecars/panel/web/app.js',
  'sidecars/panel/web/index.html',
  'sidecars/panel/web/styles.css',
  'rules/AGENTS.md',
  'skills/codex-bridge/SKILL.md',
];
const EXCLUDED_NAMES = new Set(['.git', 'node_modules', '.vscode', '.idea', 'coverage']);

function* pluginEntries(root, subdir = '') {
  for (const entry of readdirSync(join(root, subdir), { withFileTypes: true })) {
    const rel = join(subdir, entry.name);
    if (EXCLUDED_NAMES.has(entry.name.toLowerCase()) || /\.(tmp|log)$/i.test(entry.name) || rel.toLowerCase() === 'agents.local.md') {
      continue;
    }
    yield [rel, entry];
    if (entry.isDirectory()) yield* pluginEntries(root, rel);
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

async function runDoctor(dir, installedDir) {
  let healthy = true;
  function fail(message) {
    console.error(`[doctor] ${message}`);
    healthy = false;
  }

  const coreFiles = inspectPlugin(dir, fail);
  console.log(`[doctor] Node.js: ${process.version}`);
  if (Number(process.versions.node.split('.')[0]) < 20) fail('Requires Node.js >= 20');
  try {
    const { resolveCodexLaunchSpec } = await import('../lib/codex-client.mjs');
    const { resolvedPath } = resolveCodexLaunchSpec(process.env);
    if (!statSync(resolvedPath, { throwIfNoEntry: false })?.isFile()) throw new Error('Check CODEX_BIN or PATH.');
    if (process.platform !== 'win32') accessSync(resolvedPath, constants.X_OK);
    console.log(`[doctor] Codex CLI resolved: ${resolvedPath}`);
  } catch (error) {
    fail(`Codex CLI could not be resolved: ${error.message}`);
  }

  if (installedDir && dir !== installedDir && existsSync(installedDir)) {
    const installed = inspectPlugin(installedDir, fail);
    if (REQUIRED_FILES.some((rel) => coreFiles.get(rel) !== installed.get(rel))) {
      console.log('[doctor] Note: installed plugin copy differs from source; run "node scripts/install.mjs install" to sync.');
    }
  }

  if (healthy) {
    console.log('[doctor] All checks passed! Restart Antigravity (or reload plugins) if newly installed.');
  } else {
    process.exitCode = 1;
    console.error('[doctor] Check failed.');
  }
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

function pruneInstalled(sourceEntries, subdir = '') {
  for (const entry of readdirSync(join(TARGET_DIR, subdir), { withFileTypes: true })) {
    if (entry.name.toLowerCase() === '.git') continue;
    const rel = join(subdir, entry.name);
    const source = sourceEntries.get(rel);
    if (!source && subdir.toLowerCase() === 'rules' && /\.local\.md$/i.test(entry.name)) continue;
    const dest = join(TARGET_DIR, rel);
    if (entry.isDirectory()) {
      pruneInstalled(sourceEntries, rel);
      // A retired directory can still contain a protected .git or local rule.
      if (!source?.isDirectory() && readdirSync(dest).length === 0) rmdirSync(dest);
    } else if (!source || source.isDirectory() || entry.isSymbolicLink() || source.isSymbolicLink()) {
      unlinkSync(dest);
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
      assertSeparateTrees();
      const entries = new Map(pluginEntries(SOURCE_ROOT));
      mkdirSync(TARGET_DIR, { recursive: true });
      pruneInstalled(entries);
      cpSync(SOURCE_ROOT, TARGET_DIR, {
        recursive: true,
        verbatimSymlinks: true,
        filter: (src) => src === SOURCE_ROOT || entries.has(relative(SOURCE_ROOT, src)),
      });
      console.log(`[install] Installed AGY-Codex-Bridge -> ${TARGET_DIR}`);
    } else {
      console.log(`[install] Already located at target path: ${TARGET_DIR}`);
    }
    await runDoctor(TARGET_DIR);
  } else {
    throw new Error(`Unknown command: ${action}. Expected install | doctor | uninstall.`);
  }
} catch (error) {
  console.error(`[${action}] ${error.message}`);
  process.exitCode = 1;
}
