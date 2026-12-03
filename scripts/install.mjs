#!/usr/bin/env node
/**
 * @fileoverview Cross-platform installer & health check for AGY-Codex-CLI-Bridge.
 * Usage:
 *   node scripts/install.mjs [install|doctor|uninstall]
 */

import { cpSync, existsSync, mkdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveCodexLaunchSpec } from '../lib/codex-client.mjs';
import { resolveGeminiBaseDir } from '../lib/paths.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const SOURCE_ROOT = resolve(HERE, '..');
const TARGET_DIR = join(resolveGeminiBaseDir(process.env, homedir()), 'config', 'plugins', 'agy-codex-bridge');

const REQUIRED_FILES = [
  'plugin.json',
  'mcp_config.json',
  'bridge-daemon.mjs',
  'mcp/server.mjs',
  'sidecars/panel/main.mjs',
  'sidecars/panel/overlay-client.js',
  'sidecars/panel/web/index.html',
  'rules/AGENTS.md',
  'skills/codex-bridge/SKILL.md',
];

function runDoctor(dir = existsSync(TARGET_DIR) ? TARGET_DIR : SOURCE_ROOT) {
  const nodeMajor = Number(process.versions.node.split('.')[0] || 0);
  console.log(`[doctor] Node.js: v${process.versions.node} (${nodeMajor >= 20 ? 'OK' : 'Requires >= 20'})`);
  console.log(`[doctor] Plugin directory: ${dir}`);

  let missing = 0;
  for (const rel of REQUIRED_FILES) {
    if (!existsSync(join(dir, rel))) {
      console.error(`[doctor] MISSING: ${rel}`);
      missing++;
    }
  }

  const codexSpec = resolveCodexLaunchSpec(process.env);
  console.log(`[doctor] Codex CLI resolved: ${codexSpec.resolvedPath}`);

  if (nodeMajor < 20 || missing > 0) {
    process.exitCode = 1;
    console.error('[doctor] Check failed.');
    return false;
  }
  console.log('[doctor] All checks passed! Restart Antigravity (or reload plugins) if newly installed.');
  return true;
}

const action = (process.argv[2] || 'install').toLowerCase();

if (action === 'doctor') {
  runDoctor();
} else if (action === 'uninstall') {
  if (resolve(SOURCE_ROOT) === resolve(TARGET_DIR)) {
    console.error(`[uninstall] Current working copy IS ${TARGET_DIR}. Remove the folder manually after closing Antigravity.`);
    process.exit(1);
  }
  if (existsSync(TARGET_DIR)) {
    rmSync(TARGET_DIR, { recursive: true, force: true });
    console.log(`[uninstall] Removed ${TARGET_DIR}`);
  } else {
    console.log(`[uninstall] Nothing to remove at ${TARGET_DIR}`);
  }
} else if (action === 'install') {
  if (resolve(SOURCE_ROOT) !== resolve(TARGET_DIR)) {
    mkdirSync(dirname(TARGET_DIR), { recursive: true });
    cpSync(SOURCE_ROOT, TARGET_DIR, {
      recursive: true,
      force: true,
      filter: (src) => !src.includes(`${join(SOURCE_ROOT, '.git')}`) && !src.includes('node_modules'),
    });
    console.log(`[install] Installed AGY-Codex-Bridge -> ${TARGET_DIR}`);
  } else {
    console.log(`[install] Already located at target path: ${TARGET_DIR}`);
  }
  runDoctor(TARGET_DIR);
} else {
  console.error(`Unknown command: ${action}. Expected install | doctor | uninstall.`);
  process.exit(1);
}
