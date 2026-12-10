/**
 * @fileoverview Antigravity Sidecar Aux Pane entrypoint for AGY-Codex-Bridge.
 */

import { existsSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Response, SidecarApp } from 'sidecar_sdk';
import { HubClient } from '../../mcp/hub-client.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
const WEB_DIR = join(HERE, 'web');
const ASSETS_DIR = join(HERE, '..', '..', 'assets');

const app = new SidecarApp();
const hubClient = new HubClient({ role: 'sidecar' });

// Boot or attach to Control Hub immediately so the Floating Capsule mounts without delay.
void hubClient.ensureHub().catch((err) => {
  console.error('[agy-codex-bridge] Sidecar failed to ensure hub:', err?.message || err);
});

function readWebAsset(filename) {
  return readFileSync(join(WEB_DIR, filename), 'utf8');
}

app.page('/', () => {
  let html = readWebAsset('index.html');
  const bootScript = `<script>window.__AGY_BRIDGE_BOOT__={mode:"sidecar"};</script>`;
  html = html.replace('<!--AGY_BRIDGE_BOOT-->', `${bootScript}\n<script src="/preload.js"></script>`);
  return new Response(html, {
    contentType: 'text/html; charset=utf-8',
    headers: { 'Cache-Control': 'no-store' },
  });
});

app.page('/app.js', () => new Response(readWebAsset('app.js'), {
  contentType: 'application/javascript; charset=utf-8',
  headers: { 'Cache-Control': 'no-store' },
}));

for (const [route, file] of [
  ['/unified-diff.mjs', join(WEB_DIR, 'unified-diff.mjs')],
  ['/render-helpers.mjs', join(WEB_DIR, 'render-helpers.mjs')],
  ['/step-format.mjs', join(HERE, '..', '..', 'lib', 'step-format.mjs')],
]) {
  app.page(route, () => new Response(readFileSync(file, 'utf8'), {
    contentType: 'application/javascript; charset=utf-8', headers: { 'Cache-Control': 'no-store' },
  }));
}

app.page('/styles.css', () => new Response(readWebAsset('styles.css'), {
  contentType: 'text/css; charset=utf-8',
  headers: { 'Cache-Control': 'no-store' },
}));

app.page('/logo.svg', () => {
  const logoPath = join(ASSETS_DIR, 'logo.svg');
  const svg = existsSync(logoPath) ? readFileSync(logoPath, 'utf8') : '';
  return new Response(svg, {
    contentType: 'image/svg+xml',
    headers: { 'Cache-Control': 'no-store' },
  });
});

const GET_ROUTES = ['/api/state', '/api/job', '/api/history', '/api/storage/retention'];
const POST_ROUTES = [
  '/api/settings',
  '/api/access',
  '/api/window/bind',
  '/api/capsule/visibility',
  '/api/sync-config',
  '/api/refresh',
  '/api/test-connection',
  '/api/steer',
  '/api/cancel',
  '/api/thread',
  '/api/history/clear',
  '/api/history/pin',
  '/api/storage/retention',
];

for (const route of GET_ROUTES) {
  app.api(route, async (data) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(data || {})) {
      if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    const suffix = qs.toString() ? `?${qs.toString()}` : '';
    return hubClient.callApi(`${route}${suffix}`, { method: 'GET', timeoutMs: 25_000 });
  }, 'GET');
}

for (const route of POST_ROUTES) {
  app.api(route, async (data) => {
    if (route === '/api/thread') {
      if (!['compact', 'close', 'read', 'fork'].includes(data?.action) || typeof data.threadId !== 'string' || !data.threadId.trim()) {
        throw new Error('Unsupported panel thread action');
      }
      data = { action: data.action, threadId: data.threadId };
    }
    return hubClient.callApi(route, {
      method: 'POST',
      body: data,
      timeoutMs: 30_000,
    });
  }, 'POST');
}

function cleanup() {
  hubClient.unregisterClient();
  try { app.close(); } catch {}
  process.exit(0);
}

process.on('SIGINT', cleanup);
process.on('SIGTERM', cleanup);

await app.run();
