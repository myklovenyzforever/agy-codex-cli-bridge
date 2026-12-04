import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { CdpCapsuleInjector } from '../lib/cdp-injector.mjs';
import { buildFileRefContext, inspectFileMeta, readFileSlice } from '../lib/file-tools.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { CodexBridgeHub } from '../lib/hub-service.mjs';
import { getBridgePaths, PLUGIN_ROOT } from '../lib/paths.mjs';
import { BridgeStore } from '../lib/store.mjs';

function withTempDir(fn) {
  const dir = mkdtempSync(join(tmpdir(), 'agy-codex-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      try {
        rmSync(dir, { recursive: true, force: true });
      } catch {
        // ignore
      }
    });
}

test('large file slice reader handles >100k lines and UTF-16LE without overflow', async () => {
  await withTempDir(async (dir) => {
    const bigPath = join(dir, 'huge.log');
    const lines = [];
    for (let i = 1; i <= 120_000; i++) {
      lines.push(`record_${i}_payload_abcdefghijklmnopqrstuvwxyz_0123456789`);
    }
    writeFileSync(bigPath, lines.join('\n'), 'utf8');

    const meta = inspectFileMeta(bigPath);
    assert.equal(meta.totalLines, 120_000);
    assert.equal(meta.isBinary, false);

    const slice = readFileSlice(bigPath, { startLine: 95_001, endLine: 95_025 });
    assert.equal(slice.startLine, 95_001);
    assert.equal(slice.endLine, 95_025);
    assert.equal(slice.hasMore, true);
    assert.match(slice.content, /^95001: record_95001_payload_/m);
    assert.match(slice.content, /^95025: record_95025_payload_/m);

    // UTF-16LE with BOM
    const utf16Path = join(dir, 'utf16.txt');
    const bom = Buffer.from([0xff, 0xfe]);
    const body = Buffer.from('alpha\r\nbeta\r\ngamma', 'utf16le');
    writeFileSync(utf16Path, Buffer.concat([bom, body]));
    const u16Slice = readFileSlice(utf16Path, { startLine: 2, endLine: 3 });
    assert.equal(u16Slice.encoding, 'utf-16le');
    assert.match(u16Slice.content, /2: beta/);
    assert.match(u16Slice.content, /3: gamma/);

    // File ref context keeps huge file concise
    const ctx = buildFileRefContext([{ path: bigPath, focus: 'inspect tail' }]);
    assert.ok(ctx.contextBlock.includes('120000 lines'));
    assert.ok(ctx.contextBlock.length < 10_000);
  });
});

test('BridgeStore persists settings, unlimited maxRuntimeSec, bounded live deltas, and history', async () => {
  await withTempDir(async (dir) => {
    // Legacy v1 settings with old 1800s default migrate automatically to 0 (unlimited)
    writeFileSync(
      join(dir, 'settings.json'),
      JSON.stringify({ model: 'gpt-6.2-sol', idleTimeoutSec: 300, maxRuntimeSec: 1800 }),
      'utf8'
    );
    const migrated = new BridgeStore(dir);
    assert.equal(migrated.getSettings().maxRuntimeSec, 0);
    assert.equal(migrated.getSettings().idleTimeoutSec, 600);

    const store = migrated;
    const updated = store.updateSettings({
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      sandbox: 'read-only',
      idleTimeoutSec: 0,
      maxRuntimeSec: 0,
    });
    assert.equal(updated.model, 'gpt-6.2-sol');
    assert.equal(updated.reasoningEffort, 'high');
    assert.equal(updated.idleTimeoutSec, 0);
    assert.equal(updated.maxRuntimeSec, 0);

    store.createJob({
      jobId: 'job_test_1',
      mode: 'ask',
      prompt: 'FULL_PROMPT_' + 'x'.repeat(800),
      cwd: dir,
      model: 'gpt-6.2-sol',
      reasoningEffort: 'high',
      sandbox: 'read-only',
    });
    store.appendStep('job_test_1', 'command', 'rg -n foo');
    store.upsertStep('job_test_1', 'cmd_1', {
      kind: 'command',
      status: 'running',
      label: '正在运行命令 · node -v',
      command: 'powershell -Command "node -v"',
      detail: '',
    });
    store.upsertStep('job_test_1', 'cmd_1', {
      kind: 'command',
      status: 'done',
      label: '运行命令 · node -v',
      command: 'powershell -Command "node -v"',
      detail: 'v24.22.1',
      exitCode: 0,
    });
    assert.equal(store.getActiveJob('job_test_1').steps.filter((s) => s.key === 'cmd_1').length, 1);
    assert.equal(store.getActiveJob('job_test_1').steps.find((s) => s.key === 'cmd_1').detail, 'v24.22.1');
    store.appendLiveDelta('job_test_1', 'reasoningBuffer', 'r'.repeat(300_000));
    const activeJob = store.getActiveJob('job_test_1');
    assert.ok(activeJob.reasoningBuffer.length <= 260_000);
    const longReply = 'FULL_REPLY_' + 'y'.repeat(1200);
    store.finishJob('job_test_1', { status: 'completed', responseText: longReply });

    const reloaded = new BridgeStore(dir);
    assert.equal(reloaded.getSettings().model, 'gpt-6.2-sol');
    assert.equal(reloaded.getSettings().maxRuntimeSec, 0);
    const job = reloaded.getJob('job_test_1');
    assert.equal(job.responseText, longReply);
    assert.equal(job.prompt.length, 812);
    assert.equal(reloaded.listHistory().length, 1);
  });
});

test('panel events and later workspace metadata dynamically categorize legacy records', async (t) => {
  await withTempDir(async (dir) => {
    const paths = getBridgePaths(dir);
    const events = join(dir, 'panel', 'events');
    const workspace = join(dir, 'workspace #项目');
    const nested = join(workspace, 'module');
    const cwd = join(nested, 'src');
    let now = Date.now();
    t.mock.method(Date, 'now', () => now);
    mkdirSync(events, { recursive: true });
    mkdirSync(paths.jobsDir);
    const writeEvent = (name, ids, path) => {
      const uri = pathToFileURL(path).href.replace(/^(file:\/\/\/[a-z]):/i, '$1%3A');
      const metadata = { ...ids, workspaces: [{ workspaceFolderAbsoluteUri: uri }] };
      writeFileSync(join(events, name), JSON.stringify({ payload: { conversationMetadata: { metadata } } }));
    };
    writeFileSync(join(events, 'incomplete.json'), '{');
    writeEvent('root.json', { rootConversationId: 'root', conversationId: 'child-agent' }, workspace);
    const old = { jobId: 'legacy', status: 'completed', cwd };
    const oldFile = join(paths.jobsDir, 'legacy.json');
    writeFileSync(oldFile, JSON.stringify(old));
    writeFileSync(paths.historyIndexFile, JSON.stringify(old) + '\n');

    const store = new BridgeStore(dir);
    assert.equal(store.getConversationMeta('root').workspaceName, basename(workspace));
    assert.equal(store.getConversationMeta('root').workspacePath, workspace);
    assert.equal(store.getConversationMeta('child-agent'), null);
    assert.equal(store.listHistory()[0].conversationId, 'root');
    store.createJob({ jobId: 'live', cwd });
    assert.equal(store.listActiveJobs()[0].conversationId, 'root');

    writeEvent('nested.json', { conversationId: 'nested' }, nested);
    now += 4999;
    assert.equal(store.getConversationMeta('nested'), null);
    now += 1;
    assert.equal(store.getJob('legacy').conversationId, 'nested');
    const meta = store.upsertConversationMeta('nested', { title: 'Module review' });
    utimesSync(paths.conversationsFile, 1, 1);
    const mtime = statSync(paths.conversationsFile).mtimeMs;
    now += 1000;
    assert.deepEqual(store.upsertConversationMeta('nested', { title: ' Module review ', workspaceName: '' }), meta);
    assert.equal(statSync(paths.conversationsFile).mtimeMs, mtime);
    assert.equal(store.listActiveJobs()[0].conversationTitle, 'Module review');

    store.upsertConversationMeta('deeper', { workspacePath: join(cwd, 'lib') });
    assert.equal(store.getJob('legacy').conversationId, 'deeper');
    store.upsertConversationMeta('exact', { title: 'Exact', workspacePath: cwd });
    assert.equal(store.getJob('legacy').conversationId, 'exact');
    assert.equal(store.listHistory()[0].conversationTitle, 'Exact');
    now += 1;
    store.upsertConversationMeta('recent', { workspacePath: cwd });
    assert.equal(store.getJob('legacy').conversationId, 'recent');
    assert.deepEqual(JSON.parse(readFileSync(oldFile, 'utf8')), old);
    store.createJob({ jobId: 'sibling', cwd: workspace + '-archive' });
    assert.equal(store.getJob('sibling').conversationId, null);
    store.createJob({ jobId: 'explicit', cwd, conversationId: 'nested' });
    assert.equal(store.getJob('explicit').conversationTitle, 'Module review');
    store.finishJob('explicit', { status: 'completed' });
    assert.equal(new BridgeStore(dir).getJob('explicit').conversationId, 'nested');
  });
});

test('conversation registry keeps the 300 most recently updated entries on disk and reload', async () => {
  await withTempDir(async (dir) => {
    const { conversationsFile } = getBridgePaths(dir);
    const seed = Array.from({ length: 301 }, (_, updatedAt) => {
      const conversationId = `conv-${updatedAt}`;
      return [conversationId, { conversationId, title: 'Saved', workspaceName: '', workspacePath: '', updatedAt }];
    });
    writeFileSync(conversationsFile, JSON.stringify(Object.fromEntries(seed)));
    const store = new BridgeStore(dir);
    assert.equal(store.getConversationMeta('conv-0'), null);
    store.upsertConversationMeta('conv-1', { title: 'Renamed' });
    store.upsertConversationMeta('new', { title: 'New' });
    assert.equal(store.getConversationMeta('conv-2'), null);
    assert.equal(store.getConversationMeta('conv-1').title, 'Renamed');
    const persisted = JSON.parse(readFileSync(conversationsFile, 'utf8'));
    assert.equal(Object.keys(persisted).length, 300);
    assert.deepEqual(new BridgeStore(dir).getConversations(), persisted);
  });
});

test('Hub resolves UI lock precedence and HttpBridge enforces auth token', async () => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    await hub.updateSettings({ model: 'gpt-6.2-sol', reasoningEffort: 'medium', uiLockOverride: true });
    const eff1 = hub.resolveEffectiveParams({ model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', forceModel: false });
    assert.equal(eff1.model, 'gpt-6.2-sol');
    assert.equal(eff1.reasoningEffort, 'medium');

    const eff2 = hub.resolveEffectiveParams({ model: 'gpt-6.2-astra', reasoningEffort: 'xhigh', forceModel: true });
    assert.equal(eff2.model, 'gpt-6.2-astra');
    assert.equal(eff2.reasoningEffort, 'xhigh');

    const srv = new HttpBridgeServer({ hub });
    const { port, token } = await srv.start();
    try {
      const unauth = await fetch(`http://127.0.0.1:${port}/api/ping`);
      assert.equal(unauth.status, 401);

      // Standalone web UI must be disabled (404)
      const webRoot = await fetch(`http://127.0.0.1:${port}/?token=${token}`);
      assert.equal(webRoot.status, 404);

      // Per-conversation switch defaults to OFF and hard-blocks /api/run
      const blockedRes = await fetch(`http://127.0.0.1:${port}/api/run`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
        body: JSON.stringify({ prompt: 'hello', cwd: dir, conversationId: 'conv-aaa' }),
      });
      assert.equal(blockedRes.status, 403);
      const blockedJson = await blockedRes.json();
      assert.match(blockedJson.error, /CODEX_DISABLED/);

      // Enable for conv-aaa only; conv-bbb must stay OFF
      const accessRes = await fetch(`http://127.0.0.1:${port}/api/access`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
        body: JSON.stringify({ conversationId: 'conv-aaa', enabled: true }),
      });
      assert.equal(accessRes.status, 200);
      const accessBody = await accessRes.json();
      assert.equal(accessBody.codexAccess.enabled, true);
      assert.equal(hub.getConversationAccess('conv-aaa').enabled, true);
      assert.equal(hub.getConversationAccess('conv-bbb').enabled, false);

      const okRes = await fetch(`http://127.0.0.1:${port}/api/state?conversationId=conv-aaa`, {
        headers: { 'X-Bridge-Token': token },
      });
      assert.equal(okRes.status, 200);
      const body = await okRes.json();
      assert.equal(body.ok, true);
      assert.equal(body.settings.model, 'gpt-6.2-sol');
      assert.equal(body.codexAccess.enabled, true);
    } finally {
      await srv.stop();
      await hub.shutdown();
    }
  });
});

test('passive state polls preserve focus and isolate explicit and cwd-inferred jobs', async (t) => {
  await withTempDir(async (dir) => {
    const archive = Array.from({ length: 125 }, (_, i) => JSON.stringify({ jobId: 'archived-' + i, status: 'completed' }));
    writeFileSync(getBridgePaths(dir).historyIndexFile, archive.join('\n') + '\n');
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    // Keep both jobs running while real HTTP clients poll their independent views.
    t.mock.method(hub, '_executeJob', async () => {});
    const srv = new HttpBridgeServer({ hub });
    const { token } = await srv.start();
    const headers = { 'X-Bridge-Token': token };
    const state = async (query) => {
      const res = await fetch(`${srv.baseUrl}/api/state?${new URLSearchParams(query)}`, { headers });
      assert.equal(res.status, 200);
      return res.json();
    };
    const workspaceA = join(dir, 'workspace-a');
    const cwd = join(workspaceA, 'module');
    mkdirSync(cwd, { recursive: true });
    try {
      hub.upsertConversationMeta('conv-a', { workspacePath: workspaceA, title: 'Alpha' });
      hub.upsertConversationMeta('conv-idle', { workspacePath: cwd });
      hub.setConversationAccess({ conversationId: 'conv-a', enabled: true });
      hub.setConversationAccess({ conversationId: 'conv-b', enabled: true });
      hub.setActiveConversation('conv-idle');
      const meta = await state({ conversationId: 'conv-b', conversationTitle: 'Beta', workspacePath: join(dir, 'workspace-b') });
      assert.equal(meta.conversations['conv-b'].workspaceName, 'workspace-b');
      assert.equal(hub._activeConversationId, 'conv-idle');
      assert.equal(hub.resolveTargetConversationId({ cwd }), 'conv-idle');
      const matchCwd = process.platform === 'win32' ? cwd.toUpperCase() : cwd;
      assert.equal(hub.resolveTargetConversationId({ cwd: matchCwd, preferEnabled: true }), 'conv-a');
      assert.equal(hub.resolveTargetConversationId({ cwd: join(dir, 'unrelated') }), 'conv-idle');
      await assert.rejects(hub.startAndWaitJob({ conversationId: 'conv-idle', cwd: join(dir, 'missing') }),
        { statusCode: 403, message: /CODEX_DISABLED/ });

      const jobA = await hub.startAndWaitJob({ cwd, prompt: 'Inferred from workspace' });
      const jobB = await hub.startAndWaitJob({ conversationId: 'conv-b', cwd, prompt: 'Explicit destination' });
      for (const [job, cid, title] of [[jobA, 'conv-a', 'Alpha'], [jobB, 'conv-b', 'Beta']]) {
        const saved = JSON.parse(readFileSync(join(hub.store.paths.jobsDir, job.jobId + '.json'), 'utf8'));
        assert.equal(saved.conversationId, cid);
        assert.equal(saved.conversationTitle, title);
      }
      const [a, b, other, global] = await Promise.all([
        state({ conversationId: 'conv-a' }), state({ conversationId: 'conv-b' }),
        state({ conversationId: 'other_conv' }), state({}),
      ]);
      assert.equal(hub._activeConversationId, 'conv-idle');
      assert.equal(other.codexAccess.enabled, false);
      assert.equal(a.activeJobs.length, 2);
      assert.equal(a.history.length, 120);
      assert.deepEqual(a.conversationActiveJobs.map((j) => j.jobId), [jobA.jobId]);
      assert.deepEqual(b.conversationActiveJobs.map((j) => j.jobId), [jobB.jobId]);
      assert.deepEqual(other.conversationActiveJobs, []);
      assert.deepEqual(global.conversationActiveJobs, global.activeJobs);
      hub.store.finishJob(jobA.jobId, { status: 'completed' });
      hub.store.finishJob(jobB.jobId, { status: 'failed' });
      const finished = await state({ conversationId: 'conv-a', limit: 2 });
      assert.deepEqual(finished.activeJobs, []);
      assert.deepEqual(finished.history.map((j) => [j.jobId, j.conversationId, j.conversationTitle]),
        [[jobB.jobId, 'conv-b', 'Beta'], [jobA.jobId, 'conv-a', 'Alpha']]);
    } finally {
      await srv.stop();
      await hub.shutdown();
    }
  });
});

test('CDP chooses a focused conversation, then a visible one, then the primary page', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const injector = new CdpCapsuleInjector({ hub, httpBridge: { port: 0, token: 'test' } });
    const targets = [
      { url: 'https://localhost/', title: 'Antigravity', wsUrl: 'home' },
      { url: 'https://localhost/c/first', title: 'First - Antigravity', wsUrl: 'first' },
      { url: 'https://localhost/c/visible', title: 'Second - Antigravity', wsUrl: 'visible' },
      { url: 'https://localhost/c/focused', title: 'Design - review - Workspace - Antigravity IDE', wsUrl: 'focused' },
    ];
    t.mock.method(injector, '_discoverTargets', async () => targets);
    t.mock.method(injector, '_loadOverlaySource', () => ({ code: '', version: 'test' }));
    let focused = 'focused';
    let visible = 'visible';
    for (const { wsUrl } of targets) {
      const document = {
        hasFocus: () => wsUrl === focused || wsUrl === 'home',
        get visibilityState() { return wsUrl === visible ? 'visible' : 'hidden'; },
      };
      const window = { __AGYCodexBridgeOverlay: { version: 'test' } };
      injector._sessions.set(wsUrl, {
        wsUrl, close() {},
        evaluate: async (expr) => ({ result: { value: runInNewContext(expr, { document, window }) } }),
      });
    }
    try {
      await injector.syncNow();
      assert.equal(hub._activeConversationId, 'focused');
      assert.equal(hub.store.getConversationMeta('focused').title, 'Design - review');
      assert.equal(hub.store.getConversationMeta('focused').workspaceName, 'Workspace');
      assert.equal(hub.store.getConversationMeta('first').title, 'First');
      focused = null;
      await injector.syncNow();
      assert.equal(hub._activeConversationId, 'visible');
      visible = null;
      hub.store.updateSettings({ capsuleDockMode: 'sidebar' });
      await injector.syncNow();
      assert.equal(hub._activeConversationId, 'first');
    } finally {
      await injector.dispose();
      await hub.shutdown();
    }
  });
});

test('capsule timer, permission and failure indicator follow SPA navigation before the next state push', () => {
  const root = { innerHTML: '', get firstChild() { return Boolean(this.innerHTML); } };
  const shadow = { getElementById: (id) => id === 'root' ? root : null };
  const host = { style: {}, attachShadow: () => shadow, remove() {} };
  const document = {
    body: { contains: () => true },
    querySelector: () => null, getElementById: () => null, createElement: () => host,
  };
  const window = Object.assign(new EventTarget(), {
    location: new URL('https://localhost/c/conv-a'), navigation: new EventTarget(),
  });
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'panel', 'overlay-client.js'), 'utf8');
  runInNewContext(source, { document, window, setInterval: () => 0, clearInterval() {} });
  const capsule = window.__AGYCodexBridgeOverlay;
  const navigate = (pathname) => {
    window.location.pathname = pathname;
    window.navigation.dispatchEvent(new Event('currententrychange'));
  };
  try {
    capsule.updateState({
      settings: { uiTheme: 'light', defaultCodexEnabled: true, conversationPermissions: { 'conv-b': { enabled: false } } },
      codexAccess: { conversationId: 'conv-a', enabled: true },
      activeJobs: [{ conversationId: 'elsewhere', durationMs: 9000 }, { conversationId: 'conv-a', durationMs: 2000 }],
      history: [{ conversationId: 'conv-failed', status: 'failed', finishedAt: new Date().toISOString() }],
    });
    assert.match(root.innerHTML, /Codex 运行中 2\.0s/);
    navigate('/c/conv-b');
    assert.match(root.innerHTML, /Codex 已关/);
    assert.doesNotMatch(root.innerHTML, /Codex 运行中/);
    navigate('/c/idle');
    assert.doesNotMatch(root.innerHTML, /Codex 已关|dot failed|dot running/);
    navigate('/c/conv-failed');
    assert.match(root.innerHTML, /dot failed/);
    navigate('/');
    assert.doesNotMatch(root.innerHTML, /dot running|dot failed|Codex 运行中/);
  } finally {
    capsule.dispose();
  }
});

test('MCP server stdio handshake, codex_models, and codex_read_slice work end-to-end', async () => {
  await withTempDir(async (dataDir) => {
    const sampleFile = join(dataDir, 'sample.txt');
    writeFileSync(sampleFile, 'line1\nline2\nline3\n', 'utf8');

    const mcpPath = join(PLUGIN_ROOT, 'mcp', 'server.mjs');
    const child = spawn(process.execPath, [mcpPath], {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        AGY_CODEX_DATA_DIR: dataDir,
        AGY_CODEX_DISABLE_CDP: '1',
      },
      windowsHide: true,
    });

    const responses = new Map();
    const waiters = new Map();
    let buf = '';
    child.stdout.on('data', (d) => {
      buf += d.toString('utf8');
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const msg = JSON.parse(l);
        if (msg.id !== undefined) {
          responses.set(msg.id, msg);
          const w = waiters.get(msg.id);
          if (w) {
            waiters.delete(msg.id);
            w(msg);
          }
        }
      }
    });

    const rpc = (id, method, params = {}) =>
      new Promise((resolve, reject) => {
        const t = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 20_000);
        waiters.set(id, (msg) => {
          clearTimeout(t);
          resolve(msg);
        });
        child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
      });

    try {
      const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } });
      assert.equal(init.result.serverInfo.name, 'agy-codex-bridge');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const list = await rpc(2, 'tools/list');
      const toolNames = list.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, ['codex_models', 'codex_run', 'codex_wait', 'codex_sessions', 'codex_read_slice', 'codex_ui']);

      const sliceRes = await rpc(3, 'tools/call', {
        name: 'codex_read_slice',
        arguments: { path: sampleFile, startLine: 2, endLine: 3 },
      });
      assert.equal(sliceRes.result.structuredContent.totalLines, 4);
      assert.match(sliceRes.result.structuredContent.content, /2: line2/);

      const modelsRes = await rpc(4, 'tools/call', {
        name: 'codex_models',
        arguments: { forceRefresh: true, conversationId: 'conv-test-1' },
      });
      assert.ok(Array.isArray(modelsRes.result.structuredContent.models));
      assert.ok(modelsRes.result.structuredContent.models.length > 0);
      assert.equal(modelsRes.result.structuredContent.codexAccess.enabled, false);

      // Verify codex_run is blocked when switch is OFF
      const runBlocked = await rpc(5, 'tools/call', {
        name: 'codex_run',
        arguments: { prompt: 'echo hi', cwd: dataDir, conversationId: 'conv-test-1' },
      });
      assert.equal(runBlocked.result.isError, true);
      assert.match(runBlocked.result.content[0].text, /CODEX_DISABLED/);

      // Verify codex_ui no longer exposes standaloneUrl
      const uiRes = await rpc(6, 'tools/call', {
        name: 'codex_ui',
        arguments: { conversationId: 'conv-test-1' },
      });
      assert.equal(uiRes.result.structuredContent.sidecarLink, 'sidecar://agy-codex-bridge/panel/');
      assert.equal(uiRes.result.structuredContent.standaloneUrl, undefined);
    } finally {
      child.stdin.end();
      await new Promise((r) => setTimeout(r, 400));
      try { child.kill(); } catch {}
      // Cleanly terminate the temporary test daemon before deleting dataDir
      const leaseFile = join(dataDir, 'hub-lease.json');
      if (existsSync(leaseFile)) {
        try {
          const lease = JSON.parse(readFileSync(leaseFile, 'utf8'));
          if (lease?.pid) {
            if (process.platform === 'win32') {
              execFileSync('taskkill', ['/pid', String(lease.pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
            } else {
              process.kill(lease.pid, 'SIGTERM');
            }
          }
        } catch {}
      }
    }
  });
});
