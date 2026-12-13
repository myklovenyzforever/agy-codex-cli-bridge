import assert from 'node:assert/strict';
import { execFile, execFileSync, spawn, spawnSync } from 'node:child_process';
import fs, { appendFileSync, chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { syncBuiltinESMExports } from 'node:module';
import { createServer as createTcpServer } from 'node:net';
import { EventEmitter, getEventListeners, once } from 'node:events';
import { createServer } from 'node:http';
import { PassThrough } from 'node:stream';
import { setTimeout as delay } from 'node:timers/promises';
import { promisify } from 'node:util';
import { tmpdir } from 'node:os';
import { basename, dirname, join, normalize } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { CdpCapsuleInjector, CdpSession, isAntigravityMainTarget } from '../lib/cdp-injector.mjs';
import { LoopbackWebSocket } from '../lib/loopback-websocket.mjs';
import { CodexAppClient } from '../lib/codex-client.mjs';
import { HubClient } from '../mcp/hub-client.mjs';
import { buildFileRefContext, inspectFileMeta, readFileSlice } from '../lib/file-tools.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { captureGitSnapshot, workspaceChangesSince } from '../lib/git-changes.mjs';
import { CodexBridgeHub } from '../lib/hub-service.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORT, getBridgePaths, getConversationStoragePaths, readJsonSafeSync, sanitizeConversationDirName, PLUGIN_ROOT, REASONING_EFFORTS } from '../lib/paths.mjs';
import { computeDaemonCodeHash, getPanelAssetsVersion, loadPanelBundle } from '../lib/runtime-assets.mjs';
import { commandStep, formatStepLabel, largeFileInstructions } from '../lib/step-format.mjs';
import { BridgeStore } from '../lib/store.mjs';

function withTempDir(fn) {
  const root = realpathSync(tmpdir());
  const dir = mkdtempSync(join(root, 'agy-codex-test-'));
  return Promise.resolve()
    .then(() => fn(dir))
    .finally(() => {
      if (!existsSync(dir)) return;
      const target = realpathSync(dir);
      assert.equal(target, dir);
      rmSync(target, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    });
}

const configA = { enabled: true, model: 'gpt-6.2-astra', reasoningEffort: 'max', sandbox: 'read-only', uiLockOverride: true };
const configB = { enabled: false, model: 'gpt-6.2-sol', reasoningEffort: 'low', sandbox: 'danger-full-access', uiLockOverride: false };
const readJson = (file) => JSON.parse(readFileSync(file, 'utf8'));
const readRows = (file) => readFileSync(file, 'utf8').split(/\r?\n/).filter(Boolean).map((line) => JSON.parse(line));

function deferred() {
  let resolve, reject;
  const promise = new Promise((yes, no) => { resolve = yes; reject = no; });
  return { promise, resolve, reject };
}

function mockJobRpc(t, hub, handler) {
  t.mock.method(hub, 'warmMetadata', async () => {});
  t.mock.method(hub.client, 'ensureStarted', async () => {});
  return t.mock.method(hub.client, 'request', handler);
}

function completeTestTurn(hub, threadId, turnId) {
  const turn = { id: turnId, status: 'completed' };
  hub.client.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
  return { turn };
}

function withInstallerFixture(fn) {
  return withTempDir((dir) => {
    const source = join(dir, 'source & workspace');
    const geminiDir = join(dir, 'gemini');
    const target = join(geminiDir, 'config', 'plugins', 'agy-codex-bridge');
    for (const rel of [
      '.gitignore', 'assets', 'bridge-daemon.mjs', 'lib', 'mcp', 'mcp_config.json', 'package.json',
      'plugin.json', 'rules/AGENTS.md', 'scripts/install.mjs', 'sidecars', 'skills/codex-bridge/SKILL.md',
    ]) {
      cpSync(join(PLUGIN_ROOT, rel), join(source, rel), { recursive: true });
    }
    function run(action, expectedStatus = 0, env = {}) {
      const result = spawnSync(process.execPath, [join(source, 'scripts', 'install.mjs'), action], {
        cwd: dir,
        env: { ...process.env, CODEX_BIN: process.execPath, AGY_CODEX_DATA_DIR: join(dir, 'doctor-data'), ...env, ANTIGRAVITY_GEMINI_DIR: geminiDir },
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ifError(result.error);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, expectedStatus, output);
      return output;
    }
    return fn({ source, target, run, geminiDir });
  });
}

function writeFixtureFile(root, rel, content) {
  const file = join(root, rel);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, content);
}

test('install mirrors the plugin, preserves private rules and Git metadata, and uninstall removes the isolated copy', async () => {
  await withInstallerFixture(({ source, target, run }) => {
    const excluded = [
      '.git/config', 'AGENTS.local.md', 'nested/.git/config', 'nested/node_modules/broken.js',
      '.vscode/broken.js', '.idea/broken.mjs', 'coverage/broken.js', 'nested/work.tmp', 'work.log',
    ];
    for (const rel of excluded) writeFixtureFile(source, rel, 'excluded fixture!');
    writeFixtureFile(source, 'node_modules-notes.mjs', 'export default 1;');
    writeFixtureFile(source, 'old-name.mjs', 'export default 2;');
    writeFixtureFile(source, 'rules/shared.local.md', 'source rule');
    writeFixtureFile(target, 'rules/shared.local.md', 'old rule');
    writeFixtureFile(target, 'rules/installed.local.md', 'installed rule');
    writeFixtureFile(target, 'obsolete/dead.mjs', 'invalid stale script!');

    assert.ok(run('install').includes(`[install] Installed AGY-Codex-Bridge -> ${target}`));
    for (const rel of [...excluded, '.git', 'obsolete']) assert.equal(existsSync(join(target, rel)), false, rel);
    assert.deepEqual(readFileSync(join(target, '.gitignore')), readFileSync(join(source, '.gitignore')));
    assert.equal(readFileSync(join(target, 'node_modules-notes.mjs'), 'utf8'), 'export default 1;');
    assert.equal(readFileSync(join(target, 'rules/shared.local.md'), 'utf8'), 'old rule');
    assert.equal(readFileSync(join(target, 'rules/installed.local.md'), 'utf8'), 'installed rule');

    writeFixtureFile(target, '.git/config', 'installed git metadata');
    writeFixtureFile(target, 'retired/.git/config', 'nested git metadata');
    writeFixtureFile(target, 'retired/old.mjs', 'invalid stale script!');
    renameSync(join(source, 'old-name.mjs'), join(source, 'new-name.mjs'));
    renameSync(join(source, 'rules/shared.local.md'), join(source, 'rules/renamed.local.md'));
    run('install');
    assert.equal(existsSync(join(target, 'old-name.mjs')), false);
    assert.equal(readFileSync(join(target, 'new-name.mjs'), 'utf8'), 'export default 2;');
    assert.equal(readFileSync(join(target, '.git/config'), 'utf8'), 'installed git metadata');
    assert.equal(readFileSync(join(target, 'retired/.git/config'), 'utf8'), 'nested git metadata');
    assert.equal(existsSync(join(target, 'retired/old.mjs')), false);
    assert.equal(readFileSync(join(target, 'rules/shared.local.md'), 'utf8'), 'old rule');
    assert.equal(existsSync(join(target, 'rules/renamed.local.md')), false, 'source-only private rules stay local');
    assert.equal(readFileSync(join(target, 'rules/installed.local.md'), 'utf8'), 'installed rule');
    assert.doesNotMatch(run('doctor'), /installed plugin copy differs/);

    writeFixtureFile(dirname(target), 'other-plugin/keep.txt', 'sibling');
    run('uninstall');
    assert.equal(existsSync(target), false);
    assert.equal(readFileSync(join(dirname(target), 'other-plugin/keep.txt'), 'utf8'), 'sibling');
    assert.equal(existsSync(join(source, 'plugin.json')), true);
  });
});

test('doctor checks source before the installed copy, reports drift, and fails for damage on either side', async () => {
  await withInstallerFixture(({ source, target, run }) => {
    const sourceLine = `[doctor] Plugin directory: ${source}`;
    const installedLine = `[doctor] Plugin directory: ${target}`;
    const sourceOnly = run('doctor');
    assert.ok(sourceOnly.includes(sourceLine));
    assert.match(sourceOnly, /Codex CLI 可执行 · 是/);
    assert.match(sourceOnly, /Hub 可达 · 否/);
    assert.match(sourceOnly, /胶囊可注入（WebSocket\/CDP） · 未验证/);
    assert.doesNotMatch(sourceOnly, /All checks passed/);
    assert.ok(!sourceOnly.includes(installedLine));
    const noCodex = run('doctor', 1, { CODEX_BIN: '', PATH: '', Path: '', APPDATA: source });
    assert.match(noCodex, /Codex CLI could not be resolved/);

    run('install');
    writeFixtureFile(target, 'sidecars/panel/web/styles.css', '/* installed version */');
    const drift = run('doctor');
    assert.ok(drift.includes(sourceLine) && drift.indexOf(sourceLine) < drift.indexOf(installedLine));
    assert.ok(drift.includes('[doctor] Note: installed plugin copy differs from source; run "node scripts/install.mjs install" to sync.'));

    const runtimeModules = ['lib/loopback-websocket.mjs', 'lib/runtime-assets.mjs', 'lib/git-changes.mjs', 'sidecars/panel/web/unified-diff.mjs',
      'lib/execution-policy.mjs', 'lib/session-scope.mjs', 'lib/step-format.mjs', 'sidecars/panel/web/render-helpers.mjs'];
    for (const rel of runtimeModules) {
      assert.deepEqual(readFileSync(join(target, rel)), readFileSync(join(source, rel)));
      rmSync(join(target, rel));
    }
    rmSync(join(target, 'assets/logo.svg'));
    rmSync(join(target, 'lib/capsule-api.mjs'));
    writeFixtureFile(target, 'mcp_config.json', '{');
    writeFixtureFile(target, 'nested/bad-installed.mjs', 'export const = 1;');
    const badInstall = run('doctor', 1);
    for (const rel of runtimeModules) assert.ok(badInstall.includes('MISSING: ' + rel), rel);
    assert.doesNotMatch(badInstall, /All checks passed/);
    assert.match(badInstall, /MISSING: assets\/logo\.svg/);
    assert.match(badInstall, /MISSING: lib\/capsule-api\.mjs/);
    assert.match(badInstall, /mcp_config\.json:/);
    assert.match(badInstall, /Syntax check failed: .*bad-installed\.mjs/);

    run('install');
    const manifests = ['plugin.json', 'package.json', 'mcp_config.json', 'sidecars/panel/sidecar.json'];
    for (const rel of manifests) writeFixtureFile(source, rel, '{');
    writeFixtureFile(source, 'nested/bad-source.js', 'const = ;');
    writeFixtureFile(source, 'nested/bad-source.mjs', 'export const = 1;');
    const badSource = run('doctor', 1);
    assert.ok(badSource.includes(sourceLine) && badSource.includes(installedLine));
    assert.doesNotMatch(badSource, /All checks passed/);
    for (const rel of manifests) assert.ok(badSource.includes(`[doctor] ${rel}:`), badSource);
    assert.match(badSource, /Syntax check failed: .*bad-source\.js/);
    assert.match(badSource, /Syntax check failed: .*bad-source\.mjs/);
  });
});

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

test('a long first line obeys the slice and attachment byte budgets at Unicode boundaries', async () => {
  await withTempDir((dir) => {
    const path = join(dir, '字 & emoji.txt');
    writeFileSync(path, '😀'.repeat(6000) + '\nlast');
    for (const maxBytes of [0, 2, 8, 19, 3200]) {
      const slice = readFileSlice(path, { maxBytes });
      assert.ok(Buffer.byteLength(slice.content) <= maxBytes);
      assert.equal(slice.truncatedByBytes, true);
      assert.doesNotMatch(slice.content, /\uFFFD|[\uD800-\uDFFF]/u);
    }
    const { contextBlock } = buildFileRefContext([{ path }]);
    const preview = contextBlock.match(/`{3}\n([\s\S]*?)\n`{3}/)[1];
    assert.ok(Buffer.byteLength(preview) <= 3200);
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

test('panel events promote unassigned history and keep archived ownership stable as live workspace matches change', async (t) => {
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
    const late = { jobId: 'late', cwd: join(dir, 'late-workspace'), status: 'completed' };
    writeFileSync(paths.historyIndexFile, [late, old].map((row) => JSON.stringify(row)).join('\n'));

    const store = new BridgeStore(dir);
    assert.equal(store.getConversationMeta('root').workspaceName, basename(workspace));
    assert.equal(store.getConversationMeta('root').workspacePath, workspace);
    assert.equal(store.getConversationMeta('child-agent'), null);
    assert.equal(store.listConversationHistory('root')[0].conversationId, 'root');
    assert.deepEqual(store.listConversationHistory('__unassigned__').map((j) => j.jobId), ['late']);
    store.upsertConversationMeta('late-owner', { workspacePath: late.cwd });
    assert.deepEqual(store.listConversationHistory('late-owner').map((j) => j.jobId), ['late']);
    assert.deepEqual(store.listConversationHistory('__unassigned__'), []);
    store.upsertConversationMeta('late-owner', { title: 'Late title' });
    assert.equal(store.listConversationHistory('late-owner')[0].conversationTitle, 'Late title');
    assert.equal(store.listHistory().find((r) => r.jobId === 'late').conversationTitle, 'Late title');
    store.createJob({ jobId: 'live', cwd });
    assert.equal(store.listActiveJobs()[0].conversationId, 'root');

    writeEvent('nested.json', { conversationId: 'nested' }, nested);
    now += 4999;
    assert.equal(store.getConversationMeta('nested'), null);
    now += 1;
    assert.equal(store.getJob('live').conversationId, 'nested');
    const meta = store.upsertConversationMeta('nested', { title: 'Module review' });
    const stateFile = getConversationStoragePaths(dir, 'nested').stateFile;
    utimesSync(stateFile, 1, 1);
    const mtime = statSync(stateFile).mtimeMs;
    now += 1000;
    assert.deepEqual(store.upsertConversationMeta('nested', { title: ' Module review ', workspaceName: '' }), meta);
    assert.equal(statSync(stateFile).mtimeMs, mtime);
    assert.equal(store.listActiveJobs()[0].conversationTitle, 'Module review');

    store.upsertConversationMeta('deeper', { workspacePath: join(cwd, 'lib') });
    assert.equal(store.getJob('live').conversationId, 'deeper');
    store.upsertConversationMeta('exact', { title: 'Exact', workspacePath: cwd });
    assert.equal(store.getJob('live').conversationId, 'exact');
    assert.equal(store.listActiveJobs()[0].conversationTitle, 'Exact');
    now += 1;
    store.upsertConversationMeta('recent', { workspacePath: cwd });
    assert.equal(store.getJob('live').conversationId, 'recent');
    assert.equal(store.getJob('legacy').conversationId, 'root');
    assert.equal(JSON.parse(readFileSync(oldFile, 'utf8')).conversationId, 'root');
    store.createJob({ jobId: 'sibling', cwd: workspace + '-archive' });
    assert.equal(store.getJob('sibling').conversationId, null);
    store.createJob({ jobId: 'explicit', cwd, conversationId: 'nested' });
    assert.equal(store.getJob('explicit').conversationTitle, 'Module review');
    store.finishJob('explicit', { status: 'completed' });
    assert.equal(new BridgeStore(dir).getJob('explicit').conversationId, 'nested');
  });
});

test('v2 migration seeds enabled conversations, deduplicates history and reconciles interrupted jobs once', async () => {
  await withTempDir(async (dir) => {
    const paths = getBridgePaths(dir);
    const workA = join(dir, 'project-a');
    writeFileSync(paths.settingsFile, JSON.stringify({
      settingsVersion: 2, model: configA.model, reasoningEffort: configA.reasoningEffort, sandbox: configA.sandbox,
      uiLockOverride: false, codexEnabled: true, idleTimeoutSec: 300, maxRuntimeSec: 1800,
      conversationPermissions: { convA: { enabled: true, updatedAt: 40 }, convB: false, 'switch-only': true },
    }));
    writeFileSync(paths.conversationsFile, JSON.stringify({
      convA: { conversationId: 'convA', workspacePath: workA, title: 'Alpha', updatedAt: 30 },
      convB: { conversationId: 'convB', workspacePath: join(dir, 'project-b'), title: 'Beta' },
      untouched: { conversationId: 'untouched', title: 'Untouched' },
    }));
    mkdirSync(paths.jobsDir);
    const pinned = { jobId: 'pinned', status: 'completed', conversationId: 'convB', cwd: workA };
    writeFileSync(join(paths.jobsDir, 'pinned.json'), JSON.stringify(pinned));
    writeFileSync(join(paths.jobsDir, 'orphan.json'), JSON.stringify({ jobId: 'orphan', status: 'running', cwd: workA }));
    writeFileSync(paths.historyIndexFile, [
      JSON.stringify({ jobId: 'inferred', cwd: workA, status: 'completed' }),
      '{truncated', JSON.stringify({ jobId: 'pinned', cwd: workA }),
      JSON.stringify({ jobId: 'inferred', cwd: workA, status: 'failed', responsePreview: 'final retry' }),
      JSON.stringify({ jobId: 'unknown', status: 'completed' }),
    ].join('\n'));

    const store = new BridgeStore(dir);
    const a = store.getConversationState('convA');
    assert.deepEqual([a.enabled, a.model, a.reasoningEffort, a.sandbox, a.uiLockOverride],
      [true, configA.model, configA.reasoningEffort, configA.sandbox, null]);
    assert.equal(a.updatedAt, 40);
    assert.equal(a.title, 'Alpha');
    assert.equal(a.workspaceName, 'project-a');
    assert.equal(store.getConversationState('switch-only').model, configA.model);
    const b = store.getConversationState('convB');
    assert.deepEqual([b.enabled, b.model, b.reasoningEffort, b.sandbox], [false, null, null, null]);
    assert.equal(store.getConversationState('untouched').enabled, null);
    const settings = readJson(paths.settingsFile);
    assert.equal(settings.settingsVersion, 3);
    assert.equal(settings.conversationPermissions, undefined);
    assert.equal(settings.defaultCodexEnabled, false);
    assert.equal(settings.defaultUiLockOverride, false);
    assert.equal(settings.defaultModel, configA.model);
    assert.equal(settings.defaultReasoningEffort, configA.reasoningEffort);
    assert.equal(settings.defaultSandbox, configA.sandbox);
    assert.equal(settings.idleTimeoutSec, 300);
    assert.equal(settings.maxRuntimeSec, 1800);
    assert.deepEqual(store.listConversationHistory('convA').map((r) => [r.jobId, r.status]), [['orphan', 'interrupted'], ['inferred', 'failed']]);
    assert.equal(readJson(join(paths.jobsDir, 'orphan.json')).conversationId, 'convA');
    assert.deepEqual(store.listConversationHistory('convB').map((r) => r.jobId), ['pinned']);
    assert.deepEqual(readRows(getConversationStoragePaths(dir, null).historyFile).map((r) => r.jobId), ['unknown']);
    store.updateConversationState('convA', { model: null, enabled: false });
    store.clearHistory({ conversationId: 'convB' });
    const reloaded = new BridgeStore(dir);
    assert.equal(reloaded.getConversationState('convA').model, null);
    assert.equal(reloaded.getConversationState('convA').enabled, false);
    assert.deepEqual(reloaded.listConversationHistory('convB'), []);
    assert.equal(reloaded.listHistory().length, 3);
  });
});

test('conversation paths preserve ordinary IDs and isolate unsafe, reserved and case-colliding IDs', async () => {
  await withTempDir(async (dir) => {
    const store = new BridgeStore(dir);
    const uuid = '2ebc2488-66a1-4273-a666-18835a778ab2';
    assert.equal(sanitizeConversationDirName(uuid), uuid);
    assert.equal(sanitizeConversationDirName(null), '__unassigned__');
    assert.equal(sanitizeConversationDirName(''), '__unassigned__');
    assert.equal(sanitizeConversationDirName('__unassigned__'), '__unassigned__');
    const ids = [uuid, '../up', 'a/b', 'a_b', 'nul', 'trailing.', 'Case', 'case', '__UNASSIGNED__', '__proto__'];
    for (const cid of ids) store.upsertConversationMeta(cid, { title: cid });
    for (const cid of ids) {
      const paths = getConversationStoragePaths(dir, cid);
      assert.equal(dirname(paths.dir), store.paths.conversationsDir);
      assert.equal(readJson(paths.stateFile).conversationId, cid);
    }
    assert.equal(store.getConversationState('case').title, 'case');
  });
});

test('boot replays staged final results across either side of the history write', async () => {
  await withTempDir(async (dir) => {
    const store = new BridgeStore(dir);
    for (const jobId of ['before-index', 'after-index']) {
      const running = store.createJob({ jobId, conversationId: 'convA', prompt: 'original prompt' });
      const final = { ...running, status: 'completed', phase: 'completed', finishedAt: new Date().toISOString(), responseText: 'full result' };
      writeFileSync(join(store.paths.jobsDir, jobId + '.json.pending'), JSON.stringify(final));
    }
    const history = getConversationStoragePaths(dir, 'convA').historyFile;
    writeFileSync(history, JSON.stringify({ jobId: 'after-index', conversationId: 'convA', status: 'completed' }) + '\n');
    const restored = new BridgeStore(dir);
    const rows = restored.listConversationHistory('convA');
    assert.equal(rows.length, 2);
    for (const row of rows) {
      assert.equal(row.status, 'completed');
      assert.equal(row.responsePreview, 'full result');
      assert.equal(restored.getJob(row.jobId).responseText, 'full result');
      assert.equal(existsSync(join(store.paths.jobsDir, row.jobId + '.json.pending')), false);
    }
  });
});

test('history caps are per conversation and filters run before limits', async () => {
  await withTempDir(async (dir) => {
    const paths = getBridgePaths(dir);
    const rows = Array.from({ length: 205 }, (_, i) => ({
      jobId: 'a-' + i, conversationId: 'convA', createdAt: new Date(1000 + i).toISOString(),
      model: i === 5 ? 'rare' : 'common', promptPreview: 'prompt-' + i,
    }));
    rows.push({ jobId: 'b', conversationId: 'convB', createdAt: new Date(2000).toISOString() });
    writeFileSync(paths.historyIndexFile, rows.map((r) => JSON.stringify(r)).join('\n'));
    const store = new BridgeStore(dir);
    assert.equal(readRows(getConversationStoragePaths(dir, 'convA').historyFile).length, 200);
    assert.deepEqual(store.listHistory({ limit: 2 }).map((r) => r.jobId), ['b', 'a-204']);
    assert.deepEqual(store.listConversationHistory('convA', { limit: 1, search: 'prompt-5', model: 'rare' }).map((r) => r.jobId), ['a-5']);
    const [g] = store.listConversationGroups({ limitPerConv: 1, model: 'common' });
    assert.equal(g.historyCount, 199);
    assert.equal(g.history.length, 1);
    store.createJob({ jobId: 'last', conversationId: 'convA' });
    store.finishJob('last', { status: 'completed' });
    assert.equal(readRows(getConversationStoragePaths(dir, 'convA').historyFile).length, 200);
    assert.equal(store.listConversationHistory('convA')[0].jobId, 'last');
    assert.equal(store.listConversationHistory('convB')[0].jobId, 'b');
  });
});

test('conversation registry caches the latest 300 states and preserves older conversations on disk', async () => {
  await withTempDir(async (dir) => {
    const { conversationsFile } = getBridgePaths(dir);
    const seed = Array.from({ length: 301 }, (_, updatedAt) => {
      const conversationId = `conv-${updatedAt}`;
      return [conversationId, { conversationId, title: 'Saved', workspaceName: '', workspacePath: '', updatedAt }];
    });
    writeFileSync(conversationsFile, JSON.stringify(Object.fromEntries(seed)));
    const store = new BridgeStore(dir);
    assert.equal(store.getAllConversationStates()['conv-0'], undefined);
    assert.equal(store.getConversationState('conv-0').title, 'Saved');
    store.upsertConversationMeta('conv-1', { title: 'Renamed' });
    store.upsertConversationMeta('new', { title: 'New' });
    assert.equal(store.getAllConversationStates()['conv-2'], undefined);
    assert.equal(store.getConversationMeta('conv-1').title, 'Renamed');
    const cached = store.getAllConversationStates();
    assert.equal(Object.keys(cached).length, 300);
    assert.deepEqual(new BridgeStore(dir).getAllConversationStates(), cached);
    assert.ok(existsSync(getConversationStoragePaths(dir, 'conv-2').stateFile));
  });
});

test('scoped settings and access persist independently, inherit defaults, and sync only on request', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    hub._modelsCache = [];
    hub._configDefaults = { model: 'config-model', model_reasoning_effort: 'high' };
    const writes = [];
    t.mock.method(hub.client, 'writeConfigEdits', async (edits) => writes.push(Object.fromEntries(edits.map((e) => [e.keyPath, e.value]))));
    const server = new HttpBridgeServer({ hub });
    const post = (route, body) => server.dispatchApi('POST', '/api/' + route, {}, body);
    try {
      assert.equal(hub.getConversationAccess().scope, 'default');
      assert.equal(hub.store.getSettings().syncToConfigToml, false);
      const globalDefaults = { defaultModel: 'default-model', defaultReasoningEffort: 'medium', defaultSandbox: 'read-only', defaultUiLockOverride: false };
      const saved = await post('settings', { settings: globalDefaults });
      for (const [key, value] of Object.entries(globalDefaults)) assert.equal(saved.settings[key], value);
      await post('settings', { settings: { syncToConfigToml: true } });
      const globalFile = hub.store.paths.settingsFile;
      const initial = readFileSync(globalFile, 'utf8');
      const a = await post('settings', { conversationId: 'convA', conversationState: { ...configA, title: 'Alpha' } });
      await post('settings', { conversationId: 'convB', settings: { ...configB, title: 'Beta' } });
      const b = await post('access', { conversationId: 'convB', enabled: false });
      assert.deepEqual(b.conversationState.enabled, false);
      assert.equal(b.conversationStates.convA.enabled, true);
      assert.equal(b.conversationStates.convB.enabled, false);
      assert.equal(a.conversationState.effectiveDefaults.model, configA.model);
      assert.equal(b.conversationStates.convB.effectiveReasoningEffort, configB.reasoningEffort);
      assert.equal(b.conversationStates.convB.effectiveSandbox, configB.sandbox);
      const reload = new BridgeStore(dir);
      for (const [cid, config] of [['convA', configA], ['convB', configB]]) {
        const saved = readJson(join(dir, 'conversations', cid, 'state.json'));
        assert.deepEqual(reload.getConversationState(cid), saved);
        for (const [key, value] of Object.entries(config)) assert.equal(saved[key], value);
        assert.equal(saved.conversationId, cid);
        assert.ok(Number.isFinite(saved.createdAt) && saved.updatedAt >= saved.createdAt);
      }
      assert.equal(readFileSync(globalFile, 'utf8'), initial);
      assert.deepEqual(writes, []);
      assert.equal(hub.getConversationAccess('untouched').scope, 'conversation_default');
      assert.equal(hub.getConversationAccess('untouched').enabled, false);
      assert.equal(hub.resolveEffectiveParams({ conversationId: 'untouched' }).model, 'default-model');
      const locked = hub.resolveEffectiveParams({ conversationId: 'convA', ...configB });
      assert.deepEqual([locked.model, locked.reasoningEffort, locked.sandbox], [configA.model, configA.reasoningEffort, configA.sandbox]);
      const unlocked = hub.resolveEffectiveParams({ conversationId: 'convB', ...configA });
      assert.equal(unlocked.model, configA.model);
      assert.equal(unlocked.sandbox, configA.sandbox);
      assert.equal(hub.resolveEffectiveParams({ conversationId: 'convA', model: configB.model, forceModel: true }).model, configB.model);

      await post('sync-config', { conversationId: 'convB' });
      assert.deepEqual(writes, [{ model: configB.model, model_reasoning_effort: configB.reasoningEffort }]);
      await post('settings', { settings: { syncToConfigToml: false } });
      await post('settings', { conversationId: 'convA', conversationState: {}, setAsDefault: true });
      const defaults = hub.store.getSettings();
      assert.equal(defaults.model, defaults.defaultModel);
      assert.equal(defaults.defaultModel, configA.model);
      assert.equal(defaults.defaultSandbox, configA.sandbox);
      assert.equal(defaults.defaultReasoningEffort, configA.reasoningEffort);
      assert.equal(defaults.defaultUiLockOverride, true);
      assert.equal(defaults.defaultCodexEnabled, false);
      assert.equal(hub.resolveEffectiveParams({ conversationId: 'convB' }).model, configB.model);
      await post('settings', { conversationId: 'convA', conversationState: {}, syncNow: true });
      assert.deepEqual(writes[1], { model: configA.model, model_reasoning_effort: configA.reasoningEffort });
      await post('settings', { settings: { defaultModel: null, defaultReasoningEffort: null, defaultCodexEnabled: true } });
      const inherit = await post('settings', { conversationId: 'convB', conversationState: { model: null, reasoningEffort: null } });
      assert.equal(inherit.conversationState.model, null);
      assert.equal(inherit.effectiveDefaults.model, hub._configDefaults.model);
      assert.equal(inherit.effectiveDefaults.reasoningEffort, hub._configDefaults.model_reasoning_effort);
      assert.equal(inherit.codexAccess.enabled, false);
      assert.equal(hub.getConversationAccess('untouched').enabled, true);

      await post('settings', { conversationId: 'convB', conversationState: {}, setAsDefault: true });
      const inheritedDefaults = new BridgeStore(dir).getSettings();
      assert.equal(inheritedDefaults.defaultModel, inherit.effectiveDefaults.model);
      assert.equal(inheritedDefaults.defaultReasoningEffort, inherit.effectiveDefaults.reasoningEffort);
      hub._configDefaults = { model: 'external-model', model_reasoning_effort: 'low' };
      await post('settings', { conversationId: 'convB', conversationState: {}, setAsDefault: true });
      assert.equal(hub.store.getSettings().defaultModel, inheritedDefaults.defaultModel);
      assert.equal(hub.store.getSettings().defaultReasoningEffort, inheritedDefaults.defaultReasoningEffort);

      await post('settings', { settings: { model: 'new-default', defaultReasoningEffort: null, syncToConfigToml: true } });
      assert.deepEqual(writes[2], { model: 'new-default' });
      assert.equal(writes.length, 3);
      await assert.rejects(post('settings', { conversationState: { model: 'missing-id' } }), { statusCode: 400 });
      assert.equal(hub.store.getSettings().defaultModel, 'new-default');
    } finally {
      await hub.shutdown();
    }
  });
});

test('job execution, last thread, terminal history and clear all use the owning conversation', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    hub._modelsCache = [];
    t.mock.method(hub.client, 'ensureStarted', async () => {});
    const threads = new Map();
    t.mock.method(hub.client, 'startThread', async (opts) => {
      const id = 'thread-' + opts.model;
      threads.set(id, opts);
      return { thread: { id } };
    });
    const turns = new Map();
    t.mock.method(hub.client, 'startTurn', async (opts) => {
      turns.set(opts.threadId, opts);
      const turn = { id: 'turn-' + opts.threadId, status: 'completed' };
      hub.client.emit('notification', { method: 'turn/completed', params: { threadId: opts.threadId, turn } });
      return { turn };
    });
    const api = new HttpBridgeServer({ hub });
    const { store } = hub;
    try {
      await hub.updateConversationState('convA', { ...configA, title: 'Title for convA' });
      await hub.updateConversationState('convB', { ...configB, title: 'Title for convB' });
      await assert.rejects(hub.startAndWaitJob({ conversationId: 'convB', cwd: dir, prompt: 'blocked' }), { statusCode: 403 });
      hub.setConversationAccess({ conversationId: 'convB', enabled: true });
      const results = await Promise.all(['convA', 'convB'].map((cid) =>
        hub.startAndWaitJob({ conversationId: cid, cwd: dir, prompt: 'A task for ' + cid })));
      for (const [i, [cid, cfg, policy]] of [['convA', configA, 'readOnly'], ['convB', configB, 'dangerFullAccess']].entries()) {
        const result = results[i];
        assert.equal(result.status, 'completed');
        const tid = result.threadId;
        assert.equal(store.getConversationState(cid).lastThreadId, tid);
        const savedThread = store.getThreads()[tid];
        assert.equal(savedThread.conversationId, cid);
        assert.equal(savedThread.conversationTitle, `Title for ${cid}`);
        assert.ok(Number.isFinite(Date.parse(savedThread.updatedAt)));
        assert.equal(threads.get(tid).model, cfg.model);
        assert.equal(threads.get(tid).config.model_reasoning_effort, cfg.reasoningEffort);
        assert.equal(threads.get(tid).sandbox, cfg.sandbox);
        assert.equal(turns.get(tid).effort, cfg.reasoningEffort);
        assert.equal(turns.get(tid).sandboxPolicy.type, policy);
        const rows = readRows(getConversationStoragePaths(dir, cid).historyFile);
        assert.deepEqual(rows.map((row) => [row.jobId, row.conversationId]), [[result.jobId, cid]]);
        assert.equal(readJson(join(store.paths.jobsDir, result.jobId + '.json')).conversationId, cid);
      }
      store.createJob({ jobId: 'active-a', conversationId: 'convA', cwd: dir, model: configA.model });
      const snapshot = await hub.getState({ conversationId: 'convA' });
      assert.deepEqual(snapshot.conversationHistory.map((r) => r.jobId), [results[0].jobId]);
      assert.equal(snapshot.history.length, 2);
      const group = snapshot.conversationGroups.find((g) => g.conversationId === 'convA');
      assert.deepEqual(group.activeJobs.map((r) => r.jobId), ['active-a']);
      assert.equal(group.historyCount, 1);
      assert.equal(group.state.model, configA.model);
      assert.deepEqual(store.listHistory({ conversationId: 'convA', search: 'convb' }), []);
      assert.deepEqual(store.listHistory({ model: configB.model }).map((r) => r.jobId), [results[1].jobId]);
      await assert.rejects(api.dispatchApi('POST', '/api/history/clear', {}, { conversationId: {} }), { statusCode: 400 });
      await assert.rejects(api.dispatchApi('POST', '/api/history/clear', {}, { scope: 'conversation' }), { statusCode: 400 });
      assert.equal(store.listHistory().length, 2);
      assert.deepEqual(await api.dispatchApi('POST', '/api/history/clear', {}, { conversationId: 'convA' }), { ok: true, clearedCount: 1 });
      assert.equal(store.getJob(results[0].jobId), null);
      assert.deepEqual(readRows(getConversationStoragePaths(dir, 'convA').historyFile), []);
      assert.equal(store.getJob('active-a').status, 'running');
      assert.equal(store.getJob(results[1].jobId).status, 'completed');
      assert.equal(store.listHistory({ conversationId: 'convB' })[0].jobId, results[1].jobId);
      store.finishJob('active-a', { status: 'cancelled' });
      assert.equal(store.listConversationHistory('convA')[0].status, 'cancelled');
      await assert.rejects(api.dispatchApi('POST', '/api/history/clear', {}, {}), { statusCode: 400 });
      assert.equal(store.listHistory().length, 2);
      assert.deepEqual(await api.dispatchApi('POST', '/api/history/clear', {}, { scope: 'all' }), { ok: true, clearedCount: 2 });
      assert.deepEqual(store.listHistory(), []);
      assert.equal(store.getJob(results[1].jobId), null);
      assert.equal(store.getConversationState('convB').lastThreadId, results[1].threadId);
    } finally {
      await hub.shutdown();
    }
  });
});

test('ask and review are read-only on the wire and forceModel preserves the writable directory boundary', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const conversationId = 'sandbox-chat';
    const cwd = join(dir, 'task');
    const reference = join(dir, 'reference');
    mkdirSync(cwd);
    mkdirSync(reference);
    const rpc = mockJobRpc(t, hub, async (method, params) => {
      if (method === 'turn/start') return completeTestTurn(hub, params.threadId, 'turn');
      return { thread: { id: params.threadId || 'thread' } };
    });
    try {
      for (const mode of ['ask', 'review', 'code']) {
        const sandbox = mode === 'code' ? 'workspace-write' : 'danger-full-access';
        await hub.updateConversationState(conversationId, { ...configA, sandbox });
        for (const threadId of [null, 'thread']) {
          rpc.mock.resetCalls();
          const result = await hub.startAndWaitJob({ conversationId, cwd, threadId, mode, prompt: 'inspect', forceModel: true,
            model: 'fixture-model', reasoningEffort: 'high', sandbox: 'danger-full-access', readableRoots: [reference] });
          assert.equal(result.status, 'completed');
          const [[method, thread], [start, turn]] = rpc.mock.calls.map((call) => call.arguments);
          assert.equal(method, threadId ? 'thread/resume' : 'thread/start');
          assert.equal(thread.sandbox, mode === 'code' ? sandbox : 'read-only');
          assert.equal(thread.model, 'fixture-model');
          assert.equal(thread.config.model_reasoning_effort, 'high');
          assert.equal(thread.approvalPolicy, 'never');
          assert.equal(start, 'turn/start');
          assert.equal(turn.approvalPolicy, 'never');
          assert.equal(turn.model, 'fixture-model');
          assert.equal(turn.effort, 'high');
          assert.deepEqual(turn.sandboxPolicy, mode === 'code'
            ? { type: 'workspaceWrite', writableRoots: [cwd], excludeTmpdirEnvVar: true, excludeSlashTmp: true, networkAccess: false }
            : { type: 'readOnly', networkAccess: false });
        }
      }
    } finally { await hub.shutdown(); }
  });
});

test('relative attachments in a Codex turn resolve against the task cwd, including Windows separators and ampersands', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const cwd = join(dir, 'task & workspace');
    const folder = 'docs & notes';
    const file = join(cwd, folder, 'input.txt');
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, 'line from task workspace');
    const missing = folder + '/missing.txt';
    const rpc = mockJobRpc(t, hub, async (method, params) => method === 'turn/start'
      ? completeTestTurn(hub, params.threadId, 'turn') : { thread: { id: 'thread' } });
    try {
      await hub.updateConversationState('chat', configA);
      assert.notEqual(process.cwd(), cwd);
      const result = await hub.startAndWaitJob({ cwd, conversationId: 'chat', prompt: 'Read attachments',
        files: [{ path: folder + '\\input.txt', startLine: 1 }, missing] });
      assert.equal(result.status, 'completed');
      const prompt = rpc.mock.calls.at(-1).arguments[1].input[0].text;
      assert.match(prompt, /1: line from task workspace/);
      assert.ok(prompt.split('\n').some((s) => s.includes(missing) && s.includes('base directory') && s.includes(cwd)));
      assert.deepEqual(hub.store.getJob(result.jobId).files.map((f) => f.path), [file]);
    } finally { await hub.shutdown(); }
  });
});

test('job admission owns both identifiers before metadata, and reordered turn replies and late events stay with their owner', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    await hub.updateConversationState('chat', configA);
    const metadata = deferred();
    const ready = deferred();
    const starts = new Map();
    const turnReplies = new Map();
    const rpc = mockJobRpc(t, hub, async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'new-thread' } };
      if (method === 'thread/resume') {
        const gate = deferred();
        starts.set(params.threadId, gate);
        return gate.promise;
      }
      assert.equal(method, 'turn/start');
      const gate = deferred();
      turnReplies.set(params.threadId, gate);
      if (turnReplies.size === 2) ready.resolve();
      return gate.promise;
    });
    const warm = t.mock.method(hub, 'warmMetadata', () => metadata.promise);
    const run = (extra) => hub.startAndWaitJob({ cwd: dir, prompt: 'inspect', conversationId: 'chat', ...extra });
    const send = (threadId, turnId, method, other) => hub.client.emit('notification', {
      method, params: { threadId, turnId, ...other },
    });
    try {
      const first = run({ threadId: 'known' });
      const second = run({ sessionKey: 'new-alias' });
      await assert.rejects(run({ threadId: 'known' }), { statusCode: 409 });
      await assert.rejects(run({ sessionKey: 'new-alias' }), { statusCode: 409 });
      assert.equal(warm.mock.callCount(), 2);
      assert.equal(rpc.mock.callCount(), 0);
      metadata.resolve();
      await new Promise((r) => setImmediate(r));
      await assert.rejects(run({ threadId: 'known' }), { statusCode: 409 });
      await assert.rejects(run({ threadId: 'new-thread' }), { statusCode: 409 });
      starts.get('known').resolve({ thread: { id: 'known' } });
      await ready.promise;
      // A different admission receiving a duplicate thread ID must leave the owner's lock in place.
      const collision = await run({ sessionKey: 'collision' });
      assert.equal(collision.status, 'failed');
      await assert.rejects(run({ threadId: 'new-thread' }), { statusCode: 409 });
      completeTestTurn(hub, 'known', 'old-turn');
      for (const [tid, turn, text] of [['known', 'old-turn', 'stale'], ['known', 'A', 'first'], ['new-thread', 'B', 'second'],
        [null, 'A', 'no-owner'], ['known', null, 'no-turn']]) {
        send(tid, turn, 'item/agentMessage/delta', { delta: text });
      }
      completeTestTurn(hub, 'new-thread', 'B');
      turnReplies.get('new-thread').resolve({ turn: { id: 'B' } });
      assert.equal((await second).response, 'second');
      turnReplies.get('known').resolve({ turn: { id: 'A' } });
      await new Promise((r) => setImmediate(r));
      send('known', 'B', 'item/agentMessage/delta', { delta: 'late' });
      completeTestTurn(hub, 'known', 'B');
      await assert.rejects(run({ threadId: 'known' }), { statusCode: 409 });
      completeTestTurn(hub, 'known', 'A');
      assert.equal((await first).response, 'first');
      assert.equal(hub._threadOwners.size, 0);
      assert.equal(hub._sessionOwners.size, 0);
      warm.mock.mockImplementationOnce(async () => { throw new Error('metadata failure'); });
      await assert.rejects(run({ threadId: 'known', sessionKey: 'retry' }), /metadata failure/);
      assert.equal(hub._threadOwners.size + hub._sessionOwners.size, 0);
    } finally { await hub.shutdown(); }
  });
});

test('a thread-only resume retains a legacy or new session alias across restart and isolates both conversation and cwd', async (t) => {
  await withTempDir(async (dir) => {
    const other = join(dir, 'other');
    mkdirSync(other);
    let seq = 0;
    const boot = () => {
      const hub = new CodexBridgeHub({ dataDir: dir });
      mockJobRpc(t, hub, async (method, p) => {
        if (method === 'turn/start') return completeTestTurn(hub, p.threadId, 'turn-' + seq);
        if (method === 'thread/read') return { id: p.threadId };
        return { thread: { id: method === 'thread/start' ? 'thread-' + ++seq : p.threadId } };
      });
      return hub;
    };
    let hub = boot();
    const run = (args) => hub.startAndWaitJob({ cwd: dir, prompt: 'inspect', conversationId: 'chat', ...args });
    const sessionKey = 'shared-name';
    try {
      for (const cid of ['chat', 'other-chat']) await hub.updateConversationState(cid, configA);
      const first = (await run({ sessionKey })).threadId;
      const second = (await run({ sessionKey, conversationId: 'other-chat' })).threadId;
      const third = (await run({ sessionKey, cwd: other })).threadId;
      assert.equal(new Set([first, second, third]).size, 3);
      const direct = await hub.startAndWaitJob({ threadId: first, cwd: dir, prompt: 'Resume using only the thread ID' });
      assert.equal(direct.threadId, first);
      assert.equal(direct.status, 'completed');
      assert.equal(hub.store.getThreads()[first].conversationId, 'chat');
      assert.equal(hub.store.getThreads()[first].sessionKey, sessionKey);
      await assert.rejects(run({ threadId: second, sessionKey }), /different thread/);
      await hub.shutdown();
      const threads = readJson(hub.store.paths.threadsFile);
      threads.legacy = { threadId: 'legacy', cwd: dir, conversationId: 'chat', sessionKey: 'old-format' };
      writeFileSync(hub.store.paths.threadsFile, JSON.stringify(threads));
      hub = boot();
      for (const [cid, cwd, tid] of [['chat', dir, first], ['other-chat', dir, second], ['chat', other, third]]) {
        assert.equal((await run({ sessionKey, conversationId: cid, cwd })).threadId, tid);
        assert.deepEqual(await hub.manageThread({ action: 'read', sessionKey, conversationId: cid, cwd }), { id: tid });
      }
      assert.equal((await run({ sessionKey: 'old-format' })).threadId, 'legacy');
      assert.equal(seq, 3);
    } finally { await hub.shutdown(); }
  });
});

async function withSpeedJob(t, verify) {
  await withTempDir(async (dir) => {
    const conversationId = 'speed-conversation';
    const threadId = 'speed-thread';
    const turn = { id: 'speed-turn', status: 'inProgress' };
    const hub = new CodexBridgeHub({ dataDir: dir });
    let mono = 0;
    const wallStart = Date.now();
    t.mock.method(performance, 'now', () => mono);
    t.mock.method(Date, 'now', () => wallStart + mono);
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub.client, 'ensureStarted', async () => {});
    t.mock.method(hub.client, 'startThread', async () => ({ thread: { id: threadId } }));
    t.mock.method(hub.client, 'startTurn', async () => ({ turn }));
    await hub.updateConversationState(conversationId, configA);

    const cwd = dir.replaceAll('\\', '/');
    const done = hub.startAndWaitJob({ conversationId, cwd, prompt: 'Measure generation speed' });
    try {
      await new Promise((resolve) => setImmediate(resolve));
      const [{ jobId }] = hub.store.listActiveJobs();
      const notify = (time, method, params = {}) => {
        mono = time;
        hub.client.emit('notification', { method, params: { threadId, turnId: turn.id, ...params } });
      };
      const finish = (time, status = 'completed', tokenUsage) => {
        notify(time, 'turn/completed', { turn: { ...turn, status, tokenUsage } });
        return done;
      };
      await verify({ dir, cwd, hub, conversationId, jobId, turn, notify, finish });
    } finally {
      hub.client.emit('disconnected');
      await done;
      await hub.shutdown();
    }
  });
}

test('Steer records an acknowledged injection and rejects late requests through HTTP', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, turn, finish }) => {
    const api = new HttpBridgeServer({ hub });
    const { token } = await api.start();
    const post = (route, body) => fetch(`${api.baseUrl}/api/${route}`, {
      method: 'POST', headers: { 'X-Bridge-Token': token, 'Content-Type': 'application/json' },
      body: JSON.stringify({ jobId, ...body }),
    });
    const steerSteps = () => hub.store.getJob(jobId).steps.filter((step) => step.kind === 'steer');
    const rpc = t.mock.method(hub.client, 'steerTurn', async () => {
      throw new Error('fixture steer RPC failed');
    });
    try {
      const failed = await post('steer', { steer: 'Retry the fixture check' });
      assert.equal(failed.status, 500);
      assert.match((await failed.json()).error, /fixture steer RPC failed/);
      assert.deepEqual(steerSteps(), []);

      rpc.mock.mockImplementation(async (request) => {
        assert.equal(request.expectedTurnId, turn.id);
        assert.deepEqual(request.input, [{ type: 'text', text: 'Retry the fixture check' }]);
        assert.deepEqual(steerSteps(), []);
      });
      const wait = t.mock.method(hub, '_waitForJobOrTimeout', async () => { throw new Error('Sidecar waited after RPC acknowledgement'); });
      const delivered = await post('steer', { steer: '  Retry the fixture check  ' });
      assert.equal(wait.mock.callCount(), 0);
      wait.mock.restore();
      assert.equal(delivered.status, 200);
      assert.equal((await delivered.json()).steerDelivered, true);
      assert.deepEqual(steerSteps().map((step) => step.detail), ['Retry the fixture check']);
      assert.equal(hub.store.getJob(jobId).status, 'running');
      const steered = deferred();
      rpc.mock.mockImplementation(async () => { steered.resolve(); });
      const waiting = hub.waitJob(jobId, { steer: 'MCP wait', waitSec: 30 });
      await steered.promise;
      await finish(1000);
      const mcp = await waiting;
      assert.equal(mcp.status, 'completed');
      assert.equal(mcp.steerDelivered, true);

      const late = await post('steer', { steer: 'Too late' });
      assert.equal(late.status, 409);
      assert.match((await late.json()).error, /任务已结束/);
      const terminal = await (await post('wait', { steer: 'Too late' })).json();
      assert.equal(terminal.status, 'completed');
      assert.equal(terminal.steerDelivered, false);
      assert.equal(terminal.steerRejectedReason, 'job_already_finished');
      assert.equal(rpc.mock.callCount(), 3);
    } finally {
      await api.stop();
    }
  });
});

test('reverse command and file approvals write protocol rejections and coalesce reasons on the owning timeline', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, turn, finish }) => {
    const replies = t.mock.method(hub.client, '_writeRaw', () => {});
    const threadId = hub.store.getJob(jobId).threadId;
    const methods = ['item/commandExecution/requestApproval', 'item/fileChange/requestApproval', 'execCommandApproval', 'applyPatchApproval'];
    for (const [i, method] of methods.entries()) {
      const params = i < 2 ? { threadId, turnId: turn.id } : { conversationId: threadId, callId: 'call' };
      for (let n = 0; n < 2; n++) {
        const id = 10 * i + n;
        hub.client._handleMessage({ id, method, params: { ...params, command: ['private fixture text'] } });
        assert.deepEqual(replies.mock.calls.at(-1).arguments, [{ jsonrpc: '2.0', id, result: { decision: i < 2 ? 'decline' : 'abort' } }]);
      }
    }
    hub.client._handleMessage({ id: 50, method: methods[0], params: { threadId, turnId: 'previous-turn' } });
    hub.client._handleMessage({ id: 51, method: methods[0], params: { threadId: 'other-thread', turnId: turn.id } });
    assert.equal(replies.mock.callCount(), 10);
    for (const [method, expected] of [
      ['item/permissions/requestApproval', { result: { permissions: {}, scope: 'turn' } }],
      ['item/tool/requestUserInput', { result: { answers: {} } }],
      ['fixture/unsupported', { error: { code: -32601, message: 'Unsupported app-server request: fixture/unsupported' } }],
    ]) {
      hub.client._handleMessage({ id: 52, method, params: {} });
      assert.deepEqual(replies.mock.calls.at(-1).arguments, [{ jsonrpc: '2.0', id: 52, ...expected }]);
    }
    await finish(1000);
    const rejected = hub.store.getJob(jobId).steps.filter((s) => s.kind === 'approval');
    assert.equal(rejected.length, 2);
    assert.match(rejected[0].label, /已拒绝执行命令/);
    assert.match(rejected[1].label, /已拒绝变更文件/);
    assert.doesNotMatch(JSON.stringify(rejected), /private fixture/);
  });
});

test('Cancel reports a failed interrupt while running and acknowledges a successful interrupt', async (t) => {
  await withSpeedJob(t, async ({ hub, conversationId, jobId, turn, notify }) => {
    const api = new HttpBridgeServer({ hub });
    const cancel = () => api.dispatchApi('POST', '/api/cancel', {}, { jobId });
    const rpc = t.mock.method(hub.client, 'interruptTurn', async () => { throw new Error('fixture interrupt RPC failed'); });
    const wait = t.mock.method(hub, '_waitForJobOrTimeout', async (id, waitMs) => {
      assert.equal(id, jobId);
      assert.equal(waitMs, 3000);
      return hub._buildJobToolResult(hub.store.getJob(id));
    });
    await assert.rejects(cancel(), { statusCode: 502, message: /fixture interrupt RPC failed/ });
    assert.equal(hub.store.getJob(jobId).status, 'running');
    assert.equal(hub._jobRuntime.get(jobId).cancelled, false);

    const panel = mountSidecarFixture(hub, conversationId);
    await panel.flush();
    panel.node('btn-job-cancel').dispatchEvent(new Event('click'));
    await panel.flush();
    assert.match(panel.node('toast-box').textContent, /中止失败.*fixture interrupt RPC failed/);
    assert.equal(panel.node('btn-job-cancel').disabled, false);
    wait.mock.restore();

    rpc.mock.mockImplementation(async ({ turnId }) => {
      assert.equal(turnId, turn.id);
      notify(500, 'turn/completed', { turn: { ...turn, status: 'interrupted' } });
    });
    const accepted = await cancel();
    assert.equal(accepted.cancelAccepted, true);
    assert.equal(accepted.status, 'cancelled');
    const late = await cancel();
    assert.equal(late.cancelAccepted, false);
    assert.equal(late.alreadyFinished, true);
    assert.equal(late.status, 'cancelled');
    assert.equal(rpc.mock.callCount(), 3);
  });
});

test('Thread close preserves metadata on RPC failure and removes every alias on archive', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const api = new HttpBridgeServer({ hub });
    const close = (threadId) => api.dispatchApi('POST', '/api/thread', {}, { action: 'close', threadId });
    hub.store.saveThreadMeta('thread-a', { sessionKey: 'primary-a', conversationId: 'conv-a', cwd: dir });
    hub.store.saveThreadMeta('thread-a', { sessionKey: 'alias-a', conversationId: 'conv-a', cwd: dir });
    hub.store.saveThreadMeta('thread-b', { sessionKey: 'primary-b', conversationId: 'conv-b', cwd: dir });
    hub._sessionMap = hub.store.getSessionMap();
    const aliases = [...hub._sessionMap];
    assert.equal(aliases.length, 3);
    const archive = t.mock.method(hub.client, 'archiveThread', async () => {
      throw new Error('Codex RPC [thread/archive] error: method not found');
    });
    try {
      await assert.rejects(close('thread-a'), /method not found/);
      assert.ok(hub.store.getThreads()['thread-a']);
      assert.deepEqual([...hub._sessionMap], aliases);

      const panel = mountSidecarFixture(hub, 'conv-a');
      await panel.flush();
      await panel.showTab('settings');
      const closeButton = () => panel.node('tab-content').querySelectorAll('[data-close-tid]')
        .find((button) => button.getAttribute('data-close-tid') === 'thread-a');
      closeButton().dispatchEvent(new Event('click'));
      assert.deepEqual(panel.requests, []);
      panel.node('inline-confirm-ok').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.match(panel.node('toast-box').textContent, /关闭失败.*method not found/);
      assert.ok(closeButton());

      archive.mock.mockImplementation(async () => ({}));
      assert.deepEqual(await close('thread-a'), { closed: true, threadId: 'thread-a' });
      assert.equal(hub.store.getThreads()['thread-a'], undefined);
      assert.deepEqual([...hub._sessionMap], aliases.filter(([, tid]) => tid === 'thread-b'));

      archive.mock.mockImplementation(async () => { throw new Error('Thread thread-b is already archived'); });
      assert.deepEqual(await close('thread-b'), { closed: true, threadId: 'thread-b' });
      assert.deepEqual(readJson(hub.store.paths.threadsFile), {});
      assert.equal(hub._sessionMap.size, 0);
    } finally {
      await hub.shutdown();
    }
  });
});

test('thread maintenance and job admission reserve the thread in both directions', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, finish, conversationId, dir }) => {
    const { threadId } = hub.store.getJob(jobId);
    const gate = deferred();
    const archive = t.mock.method(hub.client, 'archiveThread', async () => ({}));
    const compact = t.mock.method(hub.client, 'compactThread', async () => ({}));
    for (const action of ['compact', 'close']) {
      await assert.rejects(hub.manageThread({ action, threadId }), { statusCode: 409 });
    }
    assert.deepEqual([archive, compact].map((rpc) => rpc.mock.callCount()), [0, 0]);
    await finish(1000);
    archive.mock.mockImplementation(() => gate.promise);
    const closing = hub.manageThread({ action: 'close', threadId });
    try {
      await assert.rejects(hub.startAndWaitJob({ conversationId, cwd: dir, threadId, prompt: 'resume' }), { statusCode: 409 });
    } finally { gate.resolve(); await closing; }
    assert.equal(hub._threadOwners.size, 0);
  });
});

test('a refused interrupt racing natural completion never acknowledges a cancellation', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, finish }) => {
    const gate = deferred(), entered = deferred();
    t.mock.method(hub.client, 'interruptTurn', async () => { entered.resolve(); await gate.promise; throw new Error('turn already completed'); });
    const cancel = hub.waitJob(jobId, { cancel: true });
    await entered.promise;
    await finish(1000);
    gate.resolve();
    const result = await cancel;
    assert.equal(result.status, 'completed');
    assert.equal(result.cancelAccepted, false);
    assert.equal(result.alreadyFinished, true);
  });
});

test('Hub shutdown settles and archives a running waiter when interrupt has no terminal notification', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId }) => {
    t.mock.method(hub.client, 'interruptTurn', async () => ({}));
    await hub.shutdown();
    assert.equal(hub.store.activeJobCount, 0);
    assert.equal(hub._jobRuntime.size, 0);
    assert.deepEqual(readJson(hub.store.paths.activeJobsFile).jobIds, []);
    assert.equal((await hub.waitJob(jobId)).status, 'cancelled');
  });
});

test('Git job summary ignores existing dirty files and scopes the stat to actual changes', async (t) => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'workspace');
    mkdirSync(cwd);
    const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
    const unchanged = 'existing edit.txt';
    const edited = 'edited in turn.txt';
    const deleted = 'deleted in turn.txt';
    git('init', '--quiet', '--template=');
    git('config', 'core.autocrlf', 'false');
    for (const file of [unchanged, edited, deleted]) writeFileSync(join(cwd, file), 'baseline\n');
    git('add', '--', unchanged, edited, deleted);
    git('-c', 'user.name=Bridge Test', '-c', 'user.email=bridge@example.invalid', '-c', 'commit.gpgSign=false',
      'commit', '--quiet', '-m', 'Baseline');
    writeFileSync(join(cwd, unchanged), 'pre-existing unstaged change\n');
    writeFileSync(join(cwd, edited), 'pre-existing edit\n');

    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub.client, 'ensureStarted', async () => {});
    t.mock.method(hub.client, 'startThread', async () => ({ thread: { id: 'git-thread' } }));
    t.mock.method(hub.client, 'startTurn', async ({ threadId }) => {
      writeFileSync(join(cwd, edited), 'original edit\nplus a longer change made during the turn\n');
      rmSync(join(cwd, deleted));
      const turn = { id: 'git-turn', status: 'completed' };
      hub.client.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
      return { turn };
    });
    try {
      const conversationId = 'git-conversation';
      await hub.updateConversationState(conversationId, { enabled: true, sandbox: 'workspace-write' });
      const { jobId, status } = await hub.startAndWaitJob({ conversationId, cwd, prompt: 'Edit the fixture' });
      assert.equal(status, 'completed');
      const job = hub.getJobDetail(jobId);
      assert.deepEqual(job.changedFiles.map(({ path, status }) => [path, status]).sort(), [[deleted, 'D'], [edited, 'M']]);
      assert.ok(job.diffStat.includes(edited) && job.diffStat.includes(deleted));
      assert.ok(!job.diffStat.includes(unchanged));
      assert.equal(job.diffSource, 'git');
      assert.equal(hub.store.listConversationHistory(conversationId)[0].changedFileCount, 2);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Codex generation speed streams, excludes overlapping tools and persists exact samples', async (t) => {
  await withSpeedJob(t, async ({ dir, cwd, hub, conversationId, jobId, turn, notify, finish }) => {
    const { store } = hub;
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, tokenUsage) => notify(time, 'thread/tokenUsage/updated', { tokenUsage });
    const delta = (time, method = 'item/agentMessage/delta') => notify(time, method, { itemId: method, delta: 'x'.repeat(32) });
    const itemEvent = (time, status, item) => notify(time, `item/${status}`, { item });

    notify(0, 'turn/started', { turn });
    assert.equal(job().phase, 'thinking');
    assert.equal(job().speed, null);
    delta(200, 'item/reasoning/summaryTextDelta');
    assert.equal(job().speed.ttftMs, 200);
    assert.equal(job().speed.streamTps, 40);
    delta(500, 'item/reasoning/textDelta');
    assert.equal(job().speed.streamTps, 66.7);
    delta(700);
    assert.equal(job().phase, 'responding');
    assert.deepEqual(job().speed, {
      currentTps: null, avgTps: null, peakTps: null, streamTps: 60,
      outputTokens: 0, llmDurationMs: 0, ttftMs: 200, samples: 0, estimated: true,
    });
    const live = await hub.getState({ conversationId });
    assert.deepEqual(live.conversationActiveJobs[0].speed, job().speed);

    const firstUsage = {
      last: { inputTokens: 300, cachedInputTokens: 240, outputTokens: 50, reasoningOutputTokens: 35, totalTokens: 350 },
      total: { inputTokens: 2400, outputTokens: 800 },
    };
    usage(1000, firstUsage);
    assert.deepEqual(job().tokenUsage, firstUsage.last);
    const firstSpeed = {
      currentTps: 50, avgTps: 50, peakTps: 50, streamTps: null,
      outputTokens: 50, llmDurationMs: 1000, ttftMs: 200, samples: 1, estimated: false,
    };
    assert.deepEqual(job().speed, firstSpeed);

    const command = { id: 'cmd', type: 'commandExecution', command: 'node --version' };
    const file = { id: 'file', type: 'fileChange' };
    const mcp = { id: 'mcp', type: 'mcpToolCall' };
    const web = { id: 'web', type: 'webSearch' };
    itemEvent(1100, 'started', command);
    itemEvent(2000, 'started', file);
    itemEvent(2500, 'started', mcp);
    itemEvent(3000, 'started', web);
    assert.equal(job().phase, 'running_command');
    assert.deepEqual(job().speed, firstSpeed);
    itemEvent(7000, 'completed', command);
    assert.equal(job().phase, 'editing_files');
    usage(7500, firstUsage);
    assert.equal(job().phase, 'editing_files', 'duplicate usage does not end a tool wait');
    assert.deepEqual(job().speed, firstSpeed);
    itemEvent(8000, 'completed', file);
    itemEvent(9000, 'completed', mcp);
    assert.equal(job().phase, 'running_tool');
    itemEvent(10000, 'completed', web);
    assert.equal(job().phase, 'thinking');

    delta(10800);
    delta(12250);
    delta(13900);
    assert.equal(job().speed.currentTps, 50);
    assert.equal(job().speed.streamTps, 12.1);
    assert.equal(job().speed.estimated, true);
    const lastActivity = job().lastActivityMono;
    // Exercise the real idle expiry, including on Node 20.10's older mock-timer API.
    await delay(3050);
    assert.deepEqual(job().speed, firstSpeed);
    assert.equal(job().lastActivityMono, lastActivity);

    itemEvent(17000, 'started', command);
    usage(25000, { total: { inputTokens: 3000, outputTokens: 1220 } });
    assert.equal(job().phase, 'running_command');
    const finalSpeed = {
      ...firstSpeed, currentTps: 60, avgTps: 58.8, peakTps: 60, outputTokens: 470, llmDurationMs: 8000, samples: 2,
    };
    assert.deepEqual(job().speed, finalSpeed);
    assert.equal(job().tokenUsage.outputTokens, 1220);
    itemEvent(29000, 'completed', command);
    usage(29040, { input_tokens: 3200, output_tokens: 1230 });
    assert.deepEqual(job().speed, finalSpeed, '40 ms after a tool exit is not a measurable step');

    // A partially streamed request at finish keeps the exact samples and clears the estimate.
    delta(29100);
    assert.equal(job().speed.estimated, true);
    const result = await finish(30000);
    assert.equal(result.status, 'completed');
    assert.equal(result.tokenUsage.outputTokens, 1230);
    assert.equal(result.cwd, normalize(cwd));
    const saved = readJson(join(store.paths.jobsDir, jobId + '.json'));
    assert.deepEqual(saved.speed, finalSpeed);
    assert.deepEqual(readRows(getConversationStoragePaths(dir, conversationId).historyFile)[0].speed, finalSpeed);
    assert.deepEqual(new BridgeStore(dir).getJob(jobId).speed, finalSpeed);
    assert.deepEqual(store.listActiveJobs(), []);
  });
});

test('Codex speed handles a turn without start or streaming notifications and mixed usage formats', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, tokenUsage) => notify(time, 'thread/tokenUsage/updated', { tokenUsage });
    notify(400, 'item/completed', { item: { type: 'reasoning', id: 'reason', summary: ['Thinking'] } });
    assert.equal(job().speed.ttftMs, 400);
    assert.equal(job().speed.samples, 0);

    usage(1000, { total: { outputTokens: 80 } });
    assert.equal(job().speed.currentTps, 80);
    usage(2000, { last: { outputTokens: 50 } });
    assert.equal(job().speed.currentTps, 50);
    usage(3000, { total: { outputTokens: 160 } });
    assert.deepEqual(job().speed, {
      currentTps: 30, avgTps: 53.3, peakTps: 80, streamTps: null,
      outputTokens: 160, llmDurationMs: 3000, ttftMs: 400, samples: 3, estimated: false,
    });
    const tool = { type: 'mcpToolCall', id: 'lookup' };
    notify(3500, 'item/started', { item: tool });
    usage(4000, { last: { outputTokens: 30 } });
    assert.equal(job().speed.currentTps, 60);
    assert.equal(job().speed.llmDurationMs, 3500);
    notify(4300, 'item/completed', { item: tool });

    const nextTool = { type: 'fileChange', id: 'edit' };
    notify(4800, 'item/started', { item: nextTool });
    notify(5000, 'item/completed', { item: nextTool });
    notify(5100, 'item/agentMessage/delta', { itemId: 'reply', delta: 'Done' });
    usage(5600, { last: { outputTokens: 30 } });
    const speed = job().speed;
    assert.equal(speed.currentTps, 50);
    assert.equal(speed.llmDurationMs, 4100);
    const failed = await finish(5800, 'failed');
    assert.equal(failed.status, 'failed');
    assert.deepEqual(job().speed, speed);
  });
});

test('Codex speed never carries a usage-to-tool handoff into the next silent inference', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, outputTokens) => notify(time, 'thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens } } });
    usage(1000, 50);
    for (const [i, type] of ['reasoning', 'agentMessage'].entries()) {
      const start = 1000 + i * 15000;
      const handoff = { type: 'commandExecution', id: 'handoff-' + i };
      const next = { type: 'mcpToolCall', id: 'next-' + i };
      notify(start + 5, 'item/completed', { item: { type, id: type } });
      notify(start + (i ? 130 : 10), 'item/started', { item: handoff });
      notify(start + 3000, 'item/completed', { item: handoff });
      notify(start + 13000, 'item/started', { item: next });
      usage(start + 13020, 493);
      assert.equal(job().speed.currentTps, 49.3);
      assert.equal(job().speed.peakTps, 50);
      assert.equal(job().phase, 'running_tool');
      notify(start + 15000, 'item/completed', { item: next });
    }
    await finish(32000);
    assert.equal(job().speed.samples, 3);
    assert.equal(job().speed.llmDurationMs, 21000);
    assert.equal(job().speed.avgTps, 49.3);
  });
});

test('Codex speed excludes sequential waits even when the preceding model item closes after tool start or usage', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const command = { type: 'commandExecution' };
    notify(200, 'item/reasoning/textDelta', { itemId: 'r', delta: 'thinking' });
    notify(1000, 'item/started', { item: command, itemId: 'first' });
    notify(1010, 'item/completed', { item: { type: 'reasoning', id: 'r' } });
    notify(1040, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 40 } } });
    assert.equal(job().phase, 'running_command');
    assert.equal(job().speed.currentTps, 40);
    notify(6000, 'item/completed', { item: { ...command, id: 'first' } });
    notify(6200, 'item/agentMessage/delta', { itemId: 'm', delta: 'progress' });
    notify(7000, 'item/started', { item: command, itemId: 'second' });
    notify(8200, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 80 } } });
    notify(8220, 'item/completed', { item: { type: 'agentMessage', id: 'm' } });
    assert.equal(job().phase, 'running_command');
    notify(30000, 'item/completed', { item: command, itemId: 'second' });
    notify(30500, 'item/agentMessage/delta', { itemId: 'final', delta: 'done' });
    await finish(31000, 'completed', { total: { outputTokens: 120 } });
    assert.deepEqual(job().speed, {
      currentTps: 40, avgTps: 40, peakTps: 40, streamTps: null,
      outputTokens: 120, llmDurationMs: 3000, ttftMs: 200, samples: 3, estimated: false,
    });
  });
});

test('Codex speed survives a 91s background command ending just before usage across reasoning, messages and tools', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, turn, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, outputTokens) => notify(time, 'thread/tokenUsage/updated', { tokenUsage: { last: { outputTokens } } });
    const long = { type: 'commandExecution', id: 'long' };
    const short = { type: 'commandExecution', id: 'short' };
    usage(1000, 50);
    notify(1050, 'item/started', { item: long });
    notify(2000, 'item/started', { item: { type: 'reasoning', id: 'r' } });
    assert.equal(job().phase, 'thinking');
    notify(3500, 'item/reasoning/textDelta', { itemId: 'r', delta: 'x'.repeat(32) });
    assert.equal(job().speed.streamTps, 40);
    notify(12000, 'item/started', { item: short });
    usage(12020, 500);
    assert.equal(job().speed.currentTps, 50);
    assert.equal(job().speed.streamTps, null);
    notify(13000, 'item/completed', { item: short });
    assert.equal(job().phase, 'thinking');
    notify(16000, 'item/started', { item: { type: 'agentMessage', id: 'a' } });
    assert.equal(job().phase, 'responding');
    notify(18000, 'item/agentMessage/delta', { itemId: 'a', delta: 'progress' });
    notify(18010, 'item/commandExecution/outputDelta', { itemId: long.id, delta: 'still running' });
    notify(18020, 'turn/started', { turn });
    assert.equal(job().phase, 'responding');
    assert.ok(job().speed.streamTps > 0);
    notify(22000, 'item/completed', { item: { type: 'agentMessage', id: 'a' } });
    usage(23000, 500);
    usage(82000, 2950);
    notify(92037, 'item/completed', { item: long });
    usage(92060, 493);
    assert.equal(job().speed.currentTps, 49);
    assert.equal(job().speed.peakTps, 50);
    assert.equal(job().speed.samples, 5);
    assert.equal(job().speed.llmDurationMs, 90060);
    assert.equal(job().speed.outputTokens, job().tokenUsageScopes.turnDelta.outputTokens);
    await finish(93000);
  });
});

test('Codex speed and phase recover from anonymous and unclosed tools on model activity alone', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, outputTokens) => notify(time, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens } } });
    const anonymous = { type: 'commandExecution' };
    notify(1000, 'item/started', { item: anonymous });
    usage(1010, 40);
    notify(6000, 'item/completed', { item: anonymous });
    assert.equal(job().phase, 'thinking');
    usage(7000, 80);
    assert.equal(job().speed.llmDurationMs, 2000);
    notify(7050, 'item/started', { item: anonymous });
    notify(8000, 'item/reasoning/summaryTextDelta', { itemId: 'r', delta: 'thinking' });
    assert.equal(job().phase, 'thinking');
    assert.ok(job().speed.streamTps > 0);
    usage(9000, 120);
    assert.equal(job().speed.samples, 3);
    for (const id of ['a', 'b', 'c']) notify(9050, 'item/started', { item: { type: 'commandExecution', id } });
    notify(10000, 'item/agentMessage/delta', { itemId: 'm', delta: 'x'.repeat(32) });
    notify(11000, 'command/exec/outputDelta', { itemId: 'b', delta: 'log' });
    notify(11980, 'item/completed', { item: { type: 'commandExecution', id: 'c' } });
    assert.equal(job().phase, 'responding');
    assert.equal(job().speed.streamTps, 40);
    usage(12000, 200);
    assert.equal(job().speed.samples, 4);
    notify(12050, 'item/started', { item: { type: 'webSearch', id: 'incomplete' } });
    notify(13500, 'item/completed', { item: { type: 'reasoning', id: 'hidden' } });
    assert.equal(job().phase, 'thinking');
    usage(15000, 260);
    assert.equal(job().speed.samples, 5);
    await finish(16000);
  });
});

test('Codex speed resumes on fresh usage without streaming while a tool stays open', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, outputTokens) => notify(time, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens } } });
    const item = { type: 'commandExecution', id: 'persistent' };
    notify(1000, 'item/started', { item });
    usage(1020, 40);
    usage(4020, 40);
    assert.equal(job().phase, 'running_command');
    usage(11020, 440);
    assert.equal(job().phase, 'thinking');
    assert.equal(job().speed.currentTps, 40);
    notify(11040, 'item/started', { item: { type: 'commandExecution', id: 'other' } });
    usage(21020, 840);
    assert.equal(job().phase, 'thinking');
    notify(31000, 'item/completed', { item });
    usage(31020, 1240);
    assert.equal(job().speed.outputTokens, 1240);
    assert.equal(job().speed.samples, 4);
    assert.equal(job().speed.peakTps, 40);
    await finish(32000);
  });
});

test('Codex speed rejects short intervals, clears stale streaming and still advances usage and the next timing boundary', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, conversationId, turn, notify, finish }) => {
    const job = () => hub.getJobDetail(jobId);
    const usage = (time, outputTokens) => notify(time, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens } } });
    notify(0, 'turn/started', { turn });
    notify(5, 'item/started', { item: { type: 'reasoning', id: 'r' } });
    assert.equal(job().speed, null);
    usage(40, 3784);
    assert.equal(job().speed.samples, 0);
    assert.equal(job().speed.peakTps, null);
    usage(1040, 3824);
    const valid = job().speed;
    assert.equal(valid.currentTps, 40);
    notify(1050, 'item/agentMessage/delta', { delta: 'hello' });
    usage(1170, 5421);
    assert.deepEqual(job().speed, valid);
    usage(1170, 5704);
    assert.deepEqual(job().speed, valid);
    usage(2170, 5754);
    assert.equal(job().speed.avgTps, 45);
    assert.equal(job().speed.peakTps, 50);
    const measured = job().speed;
    await finish(2180, 'completed', { total: { outputTokens: 6247 } });
    assert.deepEqual(job().speed, measured);
    assert.equal(job().tokenUsageScopes.turnDelta.outputTokens, 6247);
    const panel = mountSidecarFixture(hub, conversationId);
    await panel.flush();
    assert.match(panel.node('mon-inspector-slot').innerHTML, /测速覆盖 90 \/ 6247 tok/);
    await panel.showTab('history');
    assert.match(panel.node('hist-list-slot').innerHTML, /45\.0 tok\/s/);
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

const astraModel = {
  id: 'gpt-6.3-astra', defaultReasoningEffort: 'high',
  supportedReasoningEfforts: ['high', 'max', 'ultra', 'persistent'],
};

test('persistent survives default and welcome draft settings, conversation reload and TOML sync', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const write = t.mock.method(hub.client, 'writeConfigEdits', async () => {});
    hub._modelsCache = [astraModel];
    const api = new HttpBridgeServer({ hub });
    const post = (route, body) => api.dispatchApi('POST', `/api/${route}`, {}, body);
    const scope = { windowId: 'welcome-astra', workspacePath: dir };
    const draftConfig = { model: astraModel.id, reasoningEffort: 'persistent' };
    const conversationId = 'claimed-astra';
    try {
      await post('settings', { settings: { defaultModel: astraModel.id, defaultReasoningEffort: 'persistent' } });
      const draft = await post('settings', { ...scope, draftConfig });
      assert.deepEqual(draft.pendingNewAccess[scope.windowId].config, draftConfig);
      await hub.getState({ ...scope, conversationId });
      const reloaded = new BridgeStore(dir);
      assert.equal(reloaded.getSettings().defaultReasoningEffort, 'persistent');
      assert.equal(reloaded.getConversationState(conversationId).reasoningEffort, 'persistent');
      for (const body of [{}, { conversationId }]) {
        const result = await post('sync-config', body);
        assert.equal(result.synced, true);
        assert.equal(result.configDefaults.model_reasoning_effort, 'persistent');
        assert.deepEqual(write.mock.calls.at(-1).arguments[0], [
          { keyPath: 'model', mergeStrategy: 'replace', value: astraModel.id },
          { keyPath: 'model_reasoning_effort', mergeStrategy: 'replace', value: 'persistent' },
        ]);
      }
      assert.equal(write.mock.callCount(), 2);
    } finally {
      await hub.shutdown();
    }
  });
});

test('persistent reaches Codex only for locked or explicitly forced efforts supported by the model', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    hub._modelsCache = [
      astraModel,
      { id: 'limited', supportedReasoningEfforts: ['xhigh', 'low', 'ultra'], defaultReasoningEffort: 'low' },
      { id: 'no-default', supportedReasoningEfforts: ['medium', 'high'] },
    ];
    hub._configDefaults = { model: astraModel.id, model_reasoning_effort: 'persistent' };
    const rpc = mockJobRpc(t, hub, async (method, params) => method === 'turn/start'
      ? completeTestTurn(hub, params.threadId, 'turn') : { model: params.model, thread: { id: 'thread' } });
    const conversationId = 'effort';
    const check = async (params, expected) => {
      rpc.mock.resetCalls();
      assert.equal(hub.resolveEffectiveParams({ conversationId, ...params }).reasoningEffort, expected);
      const job = await hub.startAndWaitJob({ conversationId, cwd: dir, prompt: 'check', ...params });
      assert.equal(job.status, 'completed');
      const [thread, turn] = rpc.mock.calls.map((call) => call.arguments[1]);
      assert.equal(thread.config.model_reasoning_effort, expected);
      assert.equal(turn.effort, expected);
      assert.equal(job.reasoningEffort, expected);
    };
    try {
      await hub.updateSettings({ defaultModel: astraModel.id, defaultReasoningEffort: 'persistent' });
      await hub.updateConversationState(conversationId, { enabled: true, sandbox: 'read-only' });
      await check({ reasoningEffort: 'high' }, 'persistent');
      await hub.updateSettings({ defaultReasoningEffort: AGENT_AUTO });
      await hub.updateConversationState(conversationId, { reasoningEffort: 'persistent' });
      await check({ reasoningEffort: 'high' }, 'persistent');
      await hub.updateConversationState(conversationId, { model: 'limited' });
      await check({}, 'low');

      await hub.updateConversationState(conversationId, { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO });
      await check({ forceModel: true }, 'max');
      await check({ reasoningEffort: 'persistent' }, 'max');
      await check({ model: 'uncached', reasoningEffort: 'persistent' }, 'max');
      for (const reasoningEffort of ['ultra', 'persistent']) {
        await check({ model: 'limited', reasoningEffort }, 'xhigh');
      }
      const forced = { reasoningEffort: 'persistent', forceModel: true };
      await check(forced, 'persistent');
      await check({ ...forced, model: 'limited' }, 'low');
      await check({ ...forced, model: 'no-default' }, 'medium');
    } finally {
      await hub.shutdown();
    }
  });
});

test('Gemini model and effort selection independently bypass the UI lock and respect the automatic cap', async () => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const fixedModel = 'fixture-fixed';
    const taskModel = 'fixture-task';
    hub._configDefaults = { model: fixedModel, model_reasoning_effort: 'ultra' };
    hub._modelsCache = [
      { id: fixedModel, defaultReasoningEffort: 'ultra', supportedReasoningEfforts: ['medium', 'high', 'max', 'ultra'] },
      { id: taskModel, defaultReasoningEffort: 'ultra', supportedReasoningEfforts: ['max', 'ultra'] },
      { id: 'lower-efforts', defaultReasoningEffort: 'ultra', supportedReasoningEfforts: ['ultra', 'medium', 'low'] },
      { id: 'ultra-only', defaultReasoningEffort: 'ultra', supportedReasoningEfforts: ['ultra'] },
    ];
    const resolve = (conversationId, request = {}) => hub.resolveEffectiveParams({ conversationId, ...request });
    try {
      await hub.updateSettings({ defaultModel: fixedModel, defaultReasoningEffort: 'ultra', defaultSandbox: 'read-only' });
      await hub.updateConversationState('auto-effort', { reasoningEffort: AGENT_AUTO });
      await hub.updateConversationState('auto-model', { model: AGENT_AUTO });
      await hub.updateConversationState('auto-both', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO });

      assert.deepEqual(resolve('auto-effort', { model: taskModel, reasoningEffort: 'medium', sandbox: 'workspace-write' }), {
        model: fixedModel, reasoningEffort: 'medium', sandbox: 'read-only',
        agentAutoModel: false, agentAutoReasoningEffort: true, maxAutoReasoningEffort: 'max', source: 'agent_auto',
      });
      assert.deepEqual(resolve('auto-model', { model: taskModel, reasoningEffort: 'low' }), {
        model: taskModel, reasoningEffort: 'ultra', sandbox: 'read-only',
        agentAutoModel: true, agentAutoReasoningEffort: false, maxAutoReasoningEffort: 'max', source: 'agent_auto',
      });
      assert.deepEqual(resolve('auto-both', { model: taskModel, reasoningEffort: 'ultra' }), {
        model: taskModel, reasoningEffort: 'max', sandbox: 'read-only',
        agentAutoModel: true, agentAutoReasoningEffort: true, maxAutoReasoningEffort: 'max', source: 'agent_auto',
      });
      assert.equal(resolve('manual', { reasoningEffort: 'medium' }).reasoningEffort, 'ultra');
      const forced = resolve('auto-both', { model: taskModel, reasoningEffort: 'ultra', forceModel: true });
      assert.equal(forced.reasoningEffort, 'ultra');
      assert.equal(forced.source, 'merged');
      assert.equal(resolve('auto-both', { model: taskModel, forceModel: true }).reasoningEffort, 'max');
      assert.equal(resolve('auto-both', { model: taskModel, reasoningEffort: 'ultra', forceModel: 'true' }).reasoningEffort, 'max');

      // Model compatibility cannot lift an automatic choice to a model's ultra default.
      assert.equal(resolve('auto-both', { model: taskModel, reasoningEffort: 'xhigh' }).reasoningEffort, 'max');
      assert.equal(resolve('auto-both', { model: 'lower-efforts', reasoningEffort: 'ultra' }).reasoningEffort, 'medium');
      const fallback = resolve('auto-both', { model: 'ultra-only', reasoningEffort: 'ultra' });
      assert.equal(fallback.reasoningEffort, 'max');
      assert.equal(fallback.model, fixedModel);
      assert.match(fallback.modelFallbackReason, /ultra-only/);
      await hub.updateConversationState('pinned-ultra', { model: 'ultra-only', reasoningEffort: AGENT_AUTO });
      const pinned = resolve('pinned-ultra');
      assert.equal(pinned.effectiveEffortUnsupported, true);
      assert.equal(pinned.reasoningEffort, null);
      assert.match(pinned.effortIncompatibleReason, /ultra-only.*max/);
      assert.equal(resolve('auto-both', { model: 'lower-efforts', reasoningEffort: 'ultra', forceModel: true }).reasoningEffort, 'ultra');

      const tomlFallback = resolve('auto-both', { model: ` ${AGENT_AUTO} `, reasoningEffort: AGENT_AUTO, forceModel: true });
      assert.equal(tomlFallback.model, fixedModel);
      assert.equal(tomlFallback.reasoningEffort, 'max');
      hub._configDefaults = { model: null, model_reasoning_effort: null };
      const noConfig = resolve('auto-both');
      assert.equal(noConfig.model, null);
      assert.equal(noConfig.reasoningEffort, 'high');
    } finally {
      await hub.shutdown();
    }
  });
});

test('Smart modes survive persisted defaults and skip their TOML fields in every sync path', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    hub._modelsCache = [];
    hub._configDefaults = { model: 'toml-model', model_reasoning_effort: 'medium' };
    const write = t.mock.method(hub.client, 'writeConfigEdits', async () => {});
    const api = new HttpBridgeServer({ hub });
    const post = (route, body) => api.dispatchApi('POST', `/api/${route}`, {}, body);
    const noEdit = { ok: true, synced: false, reason: 'no_concrete_model_or_effort' };
    try {
      await post('settings', { settings: {
        defaultModel: AGENT_AUTO, defaultReasoningEffort: AGENT_AUTO, syncToConfigToml: true,
      } });
      const { settings, conversationState } = await post('settings', {
        conversationId: 'inherited-auto', conversationState: {}, setAsDefault: true, syncNow: true,
      });
      assert.equal(conversationState.model, null);
      assert.equal(conversationState.reasoningEffort, null);
      assert.equal(settings.defaultModel, 'agent');
      assert.equal(settings.defaultReasoningEffort, 'agent');
      assert.deepEqual(await post('sync-config', {}), noEdit);
      assert.deepEqual(await post('sync-config', { conversationId: 'inherited-auto' }), noEdit);
      assert.equal(write.mock.callCount(), 0);

      await post('settings', { settings: { defaultModel: null, defaultReasoningEffort: null, syncToConfigToml: false } });
      assert.deepEqual(await post('sync-config', {}), noEdit);
      await post('settings', {
        conversationId: 'scoped-auto', conversationState: { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO }, setAsDefault: true,
      });
      const reloaded = new BridgeStore(dir);
      assert.equal(reloaded.getSettings().defaultModel, 'agent');
      assert.equal(reloaded.getSettings().defaultReasoningEffort, 'agent');
      assert.equal(reloaded.getConversationState('scoped-auto').model, 'agent');
      assert.equal(reloaded.getConversationState('scoped-auto').reasoningEffort, 'agent');
      const snapshot = await api.dispatchApi('GET', '/api/state', { conversationId: 'inherited-auto' });
      assert.equal(snapshot.conversationStates['inherited-auto'].agentAutoModel, true);
      assert.equal(snapshot.conversationStates['scoped-auto'].agentAutoReasoningEffort, true);
      const { effectiveDefaults } = await api.dispatchApi('GET', '/api/models', { conversationId: 'scoped-auto' });
      assert.equal(effectiveDefaults.source, 'agent_auto');
      assert.equal(effectiveDefaults.agentAutoModel, true);
      assert.equal(effectiveDefaults.agentAutoReasoningEffort, true);
      assert.equal(effectiveDefaults.maxAutoReasoningEffort, AUTO_MAX_REASONING_EFFORT);

      await post('settings', { conversationId: 'manual-effort', conversationState: { reasoningEffort: 'high' } });
      const onlyEffort = await post('sync-config', { conversationId: 'manual-effort' });
      assert.deepEqual(onlyEffort.configDefaults, { model: 'toml-model', model_reasoning_effort: 'high' });
      await post('settings', { conversationId: 'manual-model', conversationState: { model: 'manual-model' } });
      const onlyModel = await post('sync-config', { conversationId: 'manual-model' });
      assert.deepEqual(onlyModel.configDefaults, { model: 'manual-model', model_reasoning_effort: 'high' });

      await post('settings', { settings: { defaultModel: 'global-fixed', syncToConfigToml: true } });
      assert.deepEqual(write.mock.calls.map(({ arguments: [edits] }) => edits), [
        [{ keyPath: 'model_reasoning_effort', mergeStrategy: 'replace', value: 'high' }],
        [{ keyPath: 'model', mergeStrategy: 'replace', value: 'manual-model' }],
        [{ keyPath: 'model', mergeStrategy: 'replace', value: 'global-fixed' }],
      ]);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Gemini selections reach Codex thread and turn requests as concrete values', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub.client, 'ensureStarted', async () => {});
    hub._modelsCache = [];
    let threads = 0;
    const startThread = t.mock.method(hub.client, 'startThread', async () => ({ thread: { id: `smart-thread-${++threads}` }, model: 'runtime-model' }));
    const startTurn = t.mock.method(hub.client, 'startTurn', async ({ threadId }) => {
      const turn = { id: `turn-${threadId}`, status: 'completed' };
      hub.client.emit('notification', { method: 'turn/completed', params: { threadId, turn } });
      return { turn };
    });
    const conversationId = 'run-auto';
    const run = (params) => hub.startAndWaitJob({ cwd: dir, conversationId, prompt: 'Run fixture', ...params });
    try {
      await hub.updateConversationState(conversationId, { enabled: true, sandbox: 'read-only', model: AGENT_AUTO, reasoningEffort: AGENT_AUTO });
      for (const [index, task] of [
        { params: { model: 'gpt-task', reasoningEffort: 'medium' }, model: 'gpt-task', effort: 'medium' },
        { params: { model: 'gpt-task', reasoningEffort: 'ultra' }, model: 'gpt-task', effort: 'max' },
        { params: { model: 'gpt-task', reasoningEffort: 'ultra', forceModel: true }, model: 'gpt-task', effort: 'ultra' },
        { params: { model: AGENT_AUTO }, model: null, effort: 'high' },
      ].entries()) {
        const result = await run(task.params);
        assert.equal(result.status, 'completed');
        const [thread] = startThread.mock.calls[index].arguments;
        const [turn] = startTurn.mock.calls[index].arguments;
        assert.equal(thread.model, task.model);
        assert.equal(thread.config.model_reasoning_effort, task.effort);
        assert.equal(turn.model, task.model || 'runtime-model');
        assert.equal(turn.effort, task.effort);
        assert.equal(result.model, turn.model);
        assert.equal(result.reasoningEffort, task.effort);
      }
    } finally {
      await hub.shutdown();
    }
  });
});

test('connection probes use live RPC and scoped settings through the Hub and HTTP bridge', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    hub.client.env = { CODEX_BIN: process.execPath };
    Object.defineProperty(hub.client, 'diagnostics', { get: () => ({ connected: true }) });
    const models = [{ id: configA.model, supportedReasoningEfforts: ['high', 'max'] }];
    const quota = { rateLimits: { planType: 'pro', primary: { usedPercent: 12, windowDurationMins: 300 } } };
    const config = { model: 'config-model', model_reasoning_effort: 'medium' };
    let account = { requiresOpenaiAuth: true, account: { type: 'chatgpt' } };
    let modelError;
    const listModels = t.mock.method(hub.client, 'listModels', async () => {
      if (modelError) throw modelError;
      return models;
    });
    const readRateLimits = t.mock.method(hub.client, 'readRateLimits', async () => quota);
    const readConfig = t.mock.method(hub.client, 'readConfig', async () => ({ config }));
    const readAccount = t.mock.method(hub.client, 'readAccount', async () => account);
    await hub.updateConversationState('conv-a', { ...configA, enabled: false });
    await hub.updateConversationState('conv-b', configB);
    hub.setActiveConversation('conv-a');
    const server = new HttpBridgeServer({ hub });
    try {
      const connected = await hub.testConnection();
      assert.ok(Number.isInteger(connected.apiLatencyMs) && connected.apiLatencyMs >= 0);
      assert.deepEqual(connected, {
        ok: true, model: configA.model, reasoningEffort: 'max', apiLatencyMs: connected.apiLatencyMs,
        modelListed: true, cliFound: true, appServerConnected: true, quota, health: hub._getHealth(),
        message: `连接正常 · ${configA.model} / max · ${connected.apiLatencyMs}ms`,
      });
      assert.deepEqual([listModels, readRateLimits, readConfig, readAccount].map((rpc) => rpc.mock.callCount()), [1, 1, 1, 1]);
      assert.equal(hub._modelsCache, models);
      assert.equal(hub._quotaCache, quota);
      assert.deepEqual(hub._configDefaults, config);
      assert.equal(hub._accountInfo, account);
      assert.equal(hub.getConversationAccess('conv-a').enabled, false);

      const { token } = await server.start();
      const post = async (conversationId) => {
        const response = await fetch(`${server.baseUrl}/api/test-connection`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': token },
          body: JSON.stringify({ conversationId }),
        });
        assert.equal(response.status, 200);
        return response.json();
      };
      const unlisted = await post('conv-b');
      assert.equal(unlisted.ok, true);
      assert.equal(unlisted.model, configB.model);
      assert.equal(unlisted.reasoningEffort, configB.reasoningEffort);
      assert.equal(unlisted.modelListed, false);
      assert.match(unlisted.message, / · 模型未在列表$/);
      assert.equal(hub.getConversationAccess().conversationId, 'conv-a');

      modelError = new Error('codex app-server exited (code=1)');
      const processFailure = { ok: false, error: modelError.message, health: hub._getHealth() };
      assert.deepEqual(await hub.testConnection(), processFailure);
      assert.deepEqual(await post('conv-b'), processFailure);
      modelError = null;
      account = { requiresOpenaiAuth: true, account: null };
      const unauthenticated = await post('conv-a');
      assert.equal(unauthenticated.ok, false);
      assert.match(unauthenticated.error, /尚未登录.*codex login/);
      assert.equal(hub._accountInfo, account);

      account = { requiresOpenaiAuth: false, account: null };
      const configured = await post('conv-c');
      assert.equal(configured.ok, true);
      assert.equal(configured.model, config.model);
      assert.equal(configured.reasoningEffort, config.model_reasoning_effort);

      config.model = null;
      config.model_reasoning_effort = null;
      await hub.updateConversationState('conv-auto', { model: AGENT_AUTO, reasoningEffort: AGENT_AUTO });
      const smart = await post('conv-auto');
      assert.equal(smart.ok, true);
      assert.equal(smart.model, 'auto');
      assert.equal(smart.reasoningEffort, 'high');
      assert.match(smart.message, /按需分配 \/ 按需分配（最高 max）/);
      assert.doesNotMatch(smart.message, /模型未在列表/);
    } finally {
      await server.stop();
      await hub.shutdown();
    }
  });
});

test('manual quota refresh reads live rate limits with a warm cache and reports RPC failures', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const cid = 'quota-conversation';
    const models = [{ id: 'fixture-model' }];
    const config = { model: 'fixture-model', model_reasoning_effort: 'high' };
    const quotaRpc = 'account/rateLimits/read';
    const metadata = { 'model/list': { data: models }, 'config/read': { config }, 'account/read': {} };
    let usedPercent = 20;
    let quotaError;
    let connectionError;
    const rpc = t.mock.method(hub.client, 'request', async (method) => {
      if (connectionError) throw connectionError;
      if (method === quotaRpc) {
        if (quotaError) throw quotaError;
        return { rateLimits: { primary: { usedPercent, windowDurationMins: 300 } } };
      }
      return metadata[method];
    });
    const quotaReads = () => rpc.mock.calls.filter(({ arguments: [method] }) => method === quotaRpc).length;
    const server = new HttpBridgeServer({ hub });
    try {
      const { token } = await server.start();
      const headers = { 'Content-Type': 'application/json', 'X-Bridge-Token': token };
      const refresh = () => fetch(`${server.baseUrl}/api/refresh`, {
        method: 'POST', headers, body: JSON.stringify({ conversationId: cid }),
      });
      assert.equal((await hub.getModelsAndQuota()).quota.primary.remainingPercent, 80);
      usedPercent = 35;
      assert.equal((await hub.getModelsAndQuota()).quota.primary.remainingPercent, 80);
      assert.equal(quotaReads(), 1);

      const success = await refresh();
      assert.equal(success.status, 200);
      const result = await success.json();
      assert.equal(result.quota.primary.remainingPercent, 65);
      assert.deepEqual(result.models.map((model) => model.id), [models[0].id]);
      assert.deepEqual(result.configDefaults, config);
      assert.equal(result.codexAccess.conversationId, cid);
      assert.equal(quotaReads(), 2);

      quotaError = new Error('rate-limit RPC failed');
      const failed = await refresh();
      assert.equal(failed.status, 500);
      assert.deepEqual(await failed.json(), { error: quotaError.message });
      assert.equal(quotaReads(), 3);

      connectionError = new Error('codex app-server disconnected');
      const disconnected = await refresh();
      assert.equal(disconnected.status, 500);
      assert.deepEqual(await disconnected.json(), { error: connectionError.message });
      assert.equal(quotaReads(), 4);

      const discovery = await fetch(`${server.baseUrl}/api/models?force=1`, { headers });
      assert.equal(discovery.status, 200);
      const cached = await discovery.json();
      assert.deepEqual(cached.models, result.models);
      assert.deepEqual(cached.quota, result.quota);
      assert.equal(quotaReads(), 5);

      quotaError = connectionError = null;
      usedPercent = 40;
      const retry = await refresh();
      assert.equal(retry.status, 200);
      assert.equal((await retry.json()).quota.primary.remainingPercent, 60);
      assert.equal(quotaReads(), 6);
    } finally {
      await server.stop();
      await hub.shutdown();
    }
  });
});

test('overlapping metadata callers share each live read and retain independent failure contracts', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const api = new HttpBridgeServer({ hub });
    const gate = deferred();
    let broken = 'account/rateLimits/read';
    const calls = [];
    t.mock.method(hub.client, 'request', async (method) => {
      calls.push(method);
      await gate.promise;
      if (method === broken) throw new Error('unavailable ' + method);
      if (method === 'model/list') return { data: [{ id: 'shared' }] };
      return {};
    });
    try {
      await api.dispatchApi('GET', '/api/state', { view: 'monitor' });
      const concurrent = Promise.allSettled([
        hub.warmMetadata(), api.dispatchApi('GET', '/api/models', { force: '1' }),
        api.dispatchApi('POST', '/api/refresh'), hub.testConnection(),
      ]);
      gate.resolve();
      const [, discovery, refresh, probe] = await concurrent;
      assert.deepEqual(calls.sort(), ['account/rateLimits/read', 'account/read', 'config/read', 'model/list']);
      assert.equal(discovery.value.models[0].id, 'shared');
      assert.match(refresh.reason.message, /rateLimits/);
      assert.equal(probe.value.ok, true);
      await hub.warmMetadata();
      assert.equal(calls.length, 4, 'an unavailable quota must not trigger another passive poll');
      broken = 'model/list';
      const [manual, failedProbe] = await Promise.all([api.dispatchApi('POST', '/api/refresh'), hub.testConnection()]);
      assert.equal(calls.length, 8);
      assert.equal(manual.models[0].id, 'shared');
      assert.equal(failedProbe.ok, false);
      assert.match(failedProbe.error, /model\/list/);
    } finally { gate.resolve(); await hub.shutdown(); }
  });
});

test('a delayed metadata snapshot preserves a newer quota push and an acknowledged config write', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const gate = deferred();
    t.mock.method(hub.client, 'listModels', () => gate.promise);
    t.mock.method(hub.client, 'readRateLimits', async () => ({ rateLimits: { primary: { usedPercent: 10 } } }));
    t.mock.method(hub.client, 'readAccount', async () => ({}));
    t.mock.method(hub.client, 'readConfig', async () => ({ config: { model: 'previous' } }));
    t.mock.method(hub.client, 'writeConfigEdits', async () => ({}));
    try {
      const warming = hub.warmMetadata();
      const latest = { rateLimits: { primary: { usedPercent: 42 } } };
      hub.client.emit('notification', { method: 'account/rateLimits/updated', params: latest });
      await hub.syncSettingsToConfigToml({ model: 'edited' });
      gate.resolve([{ id: 'edited' }]);
      await warming;
      assert.equal(hub._quotaCache, latest);
      assert.equal(hub._configDefaults.model, 'edited');
    } finally { gate.resolve([]); await hub.shutdown(); }
  });
});

test('a completed job refreshes quota alone and shares that read with concurrent discovery', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub.client, 'ensureStarted', async () => {});
    const metadata = [];
    const gate = deferred();
    let reads = 0;
    t.mock.method(hub.client, 'request', async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'thread' } };
      if (method === 'turn/start') return completeTestTurn(hub, params.threadId, 't');
      metadata.push(method);
      if (method === 'account/rateLimits/read' && ++reads === 2) await gate.promise;
      return method === 'model/list' ? { data: [{ id: 'model' }] } : {};
    });
    await hub.updateConversationState('chat', configA);
    try {
      await hub.getModelsAndQuota();
      metadata.length = 0;
      const result = await hub.startAndWaitJob({ conversationId: 'chat', cwd: dir, prompt: 'run' });
      assert.equal(result.status, 'completed');
      assert.deepEqual(metadata, ['account/rateLimits/read']);
      const forced = hub.getModelsAndQuota({ force: true });
      gate.resolve();
      await forced;
      assert.deepEqual(metadata.sort(), ['account/rateLimits/read', 'account/read', 'config/read', 'model/list']);
    } finally { gate.resolve(); await hub.shutdown(); }
  });
});

test('model discovery follows app-server cursors, including later supported efforts and hidden models in the total', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const pages = [];
    t.mock.method(hub.client, 'request', async (method, params) => {
      if (method !== 'model/list') return {};
      pages.push(params);
      if (!params.cursor) return { data: [{ id: 'first' }], nextCursor: 'next' };
      return { data: [{ id: 'later', supportedReasoningEfforts: [{ reasoningEffort: 'low' }] },
        ...(params.includeHidden ? [{ id: 'hidden', hidden: true }] : [])], nextCursor: null };
    });
    const result = await hub.getModelsAndQuota();
    assert.deepEqual(result.models.map((m) => m.id), ['first', 'later']);
    assert.equal(result.allModelsCount, 3);
    assert.deepEqual(result.models[1].supportedReasoningEfforts, ['low']);
    assert.deepEqual(pages.map((p) => p.cursor), [undefined, 'next']);
    await hub.shutdown();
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
      hub.upsertConversationMeta('conv-idle', { workspacePath: workspaceA, title: 'Active chat' });
      hub.setConversationAccess({ conversationId: 'conv-a', enabled: true });
      hub.setConversationAccess({ conversationId: 'conv-b', enabled: true });
      hub.setConversationAccess({ conversationId: 'conv-idle', enabled: false });
      const meta = await state({ conversationId: 'conv-b', conversationTitle: 'Beta', workspacePath: join(dir, 'workspace-b') });
      assert.equal(meta.conversations['conv-b'].workspaceName, 'workspace-b');
      assert.equal(hub._activeConversationId, 'conv-idle');
      assert.equal(hub.resolveTargetConversationId({ cwd }), 'conv-idle');
      const matchCwd = process.platform === 'win32' ? cwd.toUpperCase() : cwd;
      assert.equal(hub.resolveTargetConversationId({ cwd: matchCwd }), 'conv-idle');
      assert.equal(hub.resolveTargetConversationId({ cwd: join(dir, 'unrelated') }), null);
      const blocked = await fetch(`${srv.baseUrl}/api/run`, {
        method: 'POST',
        headers: { ...headers, 'Content-Type': 'application/json' },
        body: JSON.stringify({ cwd: workspaceA, prompt: 'Call from the active chat' }),
      });
      assert.equal(blocked.status, 403);
      assert.match((await blocked.json()).error, /^CODEX_DISABLED/);
      assert.equal(hub.store.listActiveJobs().length, 0);
      await assert.rejects(hub.startAndWaitJob({ conversationId: 'conv-idle', cwd: join(dir, 'missing') }),
        { statusCode: 403, message: /CODEX_DISABLED/ });

      hub.setConversationAccess({ conversationId: 'conv-idle', enabled: true });
      const jobA = await hub.startAndWaitJob({ cwd, prompt: 'Inferred from workspace' });
      const jobB = await hub.startAndWaitJob({ conversationId: 'conv-b', cwd, prompt: 'Explicit destination' });
      for (const [job, cid, title] of [[jobA, 'conv-idle', 'Active chat'], [jobB, 'conv-b', 'Beta']]) {
        const saved = JSON.parse(readFileSync(join(hub.store.paths.jobsDir, job.jobId + '.json'), 'utf8'));
        assert.equal(saved.conversationId, cid);
        assert.equal(saved.conversationTitle, title);
      }
      const [a, b, other, global] = await Promise.all([
        state({ conversationId: 'conv-idle' }), state({ conversationId: 'conv-b' }),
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
      const finished = await state({ conversationId: 'conv-idle', limit: 2 });
      assert.deepEqual(finished.activeJobs, []);
      assert.ok(finished.history[0].finishedAt >= finished.history[1].finishedAt);
      assert.deepEqual(finished.history.map((j) => [j.conversationId, j.jobId, j.conversationTitle]).sort(),
        [['conv-b', jobB.jobId, 'Beta'], ['conv-idle', jobA.jobId, 'Active chat']]);
    } finally {
      await srv.stop();
      await hub.shutdown();
    }
  });
});

test('model discovery, refresh and connection diagnostics use the requesting workspace or window', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const api = new HttpBridgeServer({ hub });
    t.mock.method(hub, '_refreshMetadata', async () => ({ models: [] }));
    const windowId = 'welcome';
    hub.capsuleHealth = (id) => ({ injectable: null, reason: id || 'aggregate' });
    await hub.updateSettings({ defaultModel: 'global' });
    await hub.updateConversationState('focused', { ...configA, workspacePath: join(dir, 'one') });
    await hub.updateConversationState('requested', { ...configB, workspacePath: join(dir, 'two') });
    hub.setActiveConversation('focused');
    hub.observeWindow(windowId, { conversationId: null });
    const scoped = await api.dispatchApi('GET', '/api/models', { cwd: join(dir, 'two') });
    assert.equal(scoped.codexAccess.conversationId, 'requested');
    const unrelated = await api.dispatchApi('GET', '/api/models', { cwd: join(dir, 'three') });
    assert.equal(unrelated.codexAccess.conversationId, null);
    const probe = await api.dispatchApi('POST', '/api/test-connection', {}, { windowId });
    assert.equal(probe.model, 'global');
    const refresh = await api.dispatchApi('POST', '/api/refresh', {}, { windowId });
    assert.equal(refresh.codexAccess.conversationId, null);
    assert.equal(refresh.health.capsule.reason, windowId);
    const ui = await api.dispatchApi('GET', '/api/state', { view: 'settings' });
    assert.equal(ui.codexAccess.conversationId, 'focused');
    assert.equal(ui.effectiveDefaults.model, configA.model);
    await hub.shutdown();
  });
});

test('foreground wait includes cold metadata latency and elapsed time keeps advancing during a silent turn', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    let now = Date.now(), mono = 0;
    t.mock.method(Date, 'now', () => now);
    t.mock.method(performance, 'now', () => mono);
    const started = deferred();
    mockJobRpc(t, hub, async (method) => {
      if (method === 'turn/start') { started.resolve(); return { turn: { id: 't' } }; }
      return { thread: { id: 'thread' } };
    });
    hub.warmMetadata.mock.mockImplementationOnce(async () => { now += 7500; mono += 7500; });
    const wait = t.mock.method(hub, '_waitForJobOrTimeout', async () => ({ status: 'running' }));
    await hub.updateConversationState('chat', configA);
    try {
      await hub.startAndWaitJob({ conversationId: 'chat', cwd: dir, prompt: 'run', waitSec: 10 });
      const [jobId, remaining] = wait.mock.calls[0].arguments;
      assert.equal(remaining, 2500);
      await started.promise;
      now += 25_000;
      wait.mock.restore();
      const [snapshot] = await Promise.all([hub._waitForJobOrTimeout(jobId, 1), delay(5)]);
      assert.equal(snapshot.elapsedSec, 25);
    } finally {
      completeTestTurn(hub, 'thread', 't');
      await hub.shutdown();
    }
  });
});

test('a delayed Sidecar welcome switch follows the verified new chat and cannot arm the next unrelated conversation', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const api = new HttpBridgeServer({ hub });
    const body = { pendingNewConversation: true, enabled: true, windowId: 'panel-welcome', workspacePath: dir };
    await hub.getState({ windowId: body.windowId, workspacePath: dir });
    await hub.getState({ windowId: body.windowId, workspacePath: dir, conversationId: 'fresh' });
    const response = await api.dispatchApi('POST', '/api/access', {}, body);
    assert.equal(response.codexAccess.conversationId, 'fresh');
    assert.equal(response.codexAccess.enabled, true);
    assert.deepEqual(response.pendingNewAccess, {});
    await hub.getState({ windowId: body.windowId, workspacePath: dir, conversationId: 'other' });
    await assert.rejects(api.dispatchApi('POST', '/api/access', {}, body), { statusCode: 409 });
    assert.equal(hub.getConversationAccess('other').enabled, false);
    await hub.shutdown();
  });
});

test('thread-only resume retains its stored owner and cwd while another conversation has focus', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const rpc = mockJobRpc(t, hub, async (method, params) => method === 'turn/start'
      ? completeTestTurn(hub, params.threadId, 'resume') : { thread: { id: params.threadId } });
    await hub.updateConversationState('owner', { ...configA, enabled: false });
    await hub.updateConversationState('focused', configA);
    hub.setActiveConversation('focused');
    hub.store.saveThreadMeta('owned', { conversationId: 'owner', cwd: dir });
    const run = () => hub.startAndWaitJob({ threadId: 'owned', prompt: 'resume' });
    await assert.rejects(run(), { statusCode: 403 });
    assert.equal(rpc.mock.callCount(), 0);
    await hub.updateConversationState('owner', { enabled: true });
    assert.equal((await run()).cwd, dir);
    assert.equal(hub.store.getThreads().owned.conversationId, 'owner');
    await hub.shutdown();
  });
});

test('disabling a conversation during admission releases both reservations before starting a job', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const rpc = mockJobRpc(t, hub, async (method, p) => method === 'turn/start'
      ? completeTestTurn(hub, p.threadId, 't') : { thread: { id: p.threadId } });
    const gate = deferred();
    hub.warmMetadata.mock.mockImplementationOnce(() => gate.promise);
    await hub.updateConversationState('chat', configA);
    const run = () => hub.startAndWaitJob({ cwd: dir, conversationId: 'chat', threadId: 'thread', sessionKey: 'alias', prompt: 'run' });
    const pending = run();
    hub.setConversationAccess({ conversationId: 'chat', enabled: false });
    gate.resolve();
    await assert.rejects(pending, { statusCode: 403 });
    assert.equal(rpc.mock.callCount(), 0);
    assert.deepEqual([hub.store.activeJobCount, hub._sessionOwners.size, hub._threadOwners.size], [0, 0, 0]);
    hub.setConversationAccess({ conversationId: 'chat', enabled: true });
    assert.equal((await run()).status, 'completed');
    await hub.shutdown();
  });
});

test('an implicit server model receives a supported effort on fixed and explicitly forced runs', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    hub._modelsCache = [{ id: 'implicit', supportedReasoningEfforts: ['low'], defaultReasoningEffort: 'low' }];
    const rpc = mockJobRpc(t, hub, async (method, params) => method === 'turn/start'
      ? completeTestTurn(hub, params.threadId, 't') : { model: 'implicit', thread: { id: 'thread' } });
    for (const forceModel of [false, true]) {
      rpc.mock.resetCalls();
      await hub.updateConversationState('chat', { enabled: true, sandbox: 'read-only', reasoningEffort: forceModel ? AGENT_AUTO : 'max' });
      const job = await hub.startAndWaitJob({ conversationId: 'chat', cwd: dir, prompt: 'run', forceModel, reasoningEffort: 'high' });
      assert.equal(job.status, 'completed');
      const [thread, turn] = rpc.mock.calls.map((call) => call.arguments[1]);
      assert.equal(thread.config, undefined);
      assert.equal(turn.effort, 'low');
      assert.equal(job.reasoningEffort, 'low');
    }
    await hub.shutdown();
  });
});

// Minimal host used by routing tests. The full DOM fixture below exercises docking and missing controls.
function testCapsuleElement(id) {
  return id === 'agy-codex-bridge-capsule' ? { shadowRoot: { getElementById: (name) => name === 'cap-switch' } } : null;
}

test('CDP distinguishes local hiding from global hiding and revokes capabilities when the overlay disappears', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    let cid = 'local';
    let overlay = { version: 'test', code: '' };
    const window = { __AGYCodexBridgeOverlay: { version: 'test', updateState() {} } };
    const document = { visibilityState: 'visible', getElementById: testCapsuleElement };
    const session = { wsUrl: 'one', close() {},
      async evaluate(expr) { return { result: { value: runInNewContext(expr, { window, document }) } }; } };
    injector._sessions.set('one', session);
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'one', url: 'https://localhost/' + (cid ? 'c/' + cid : '') }]);
    t.mock.method(injector, '_loadOverlaySource', () => overlay);
    try {
      await hub.updateConversationState(cid, { capsuleVisible: false });
      await injector.syncNow();
      assert.equal(injector.health.injectable, null);
      assert.match(injector.health.reason, /窗口/);
      cid = null;
      hub.setWindowCapsuleVisible(session.windowId, false);
      await injector.syncNow();
      assert.match(injector.health.reason, /窗口/);
      hub.store.updateSettings({ enableWindowOverlay: false });
      await injector.syncNow();
      assert.match(injector.health.reason, /设置/);
      assert.equal(server._capsuleTokens.size, 0);
      hub.store.updateSettings({ enableWindowOverlay: true });
      hub.setWindowCapsuleVisible(session.windowId, true);
      await injector.syncNow();
      assert.equal(server._capsuleTokens.size, 1);
      overlay = null;
      await injector.syncNow();
      assert.equal(server._capsuleTokens.size, 0);
    } finally { await injector.dispose(); await hub.shutdown(); }
  });
});

test('disposing during a CDP probe cannot publish another capsule token or remount a controller', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const entered = deferred(), gate = deferred();
    let updates = 0;
    const session = { wsUrl: 'one', close() {}, async evaluate(expr) {
      if (expr.includes('hasFocus')) { entered.resolve(); await gate.promise; return { result: { value: { mounted: false } } }; }
      if (expr.includes('controller.updateState')) updates++;
      return { result: { value: true } };
    } };
    injector._sessions.set('one', session);
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'one', url: 'https://localhost/' }]);
    const syncing = injector.syncNow();
    await entered.promise;
    const disposing = injector.dispose();
    gate.resolve();
    await Promise.all([syncing, disposing]);
    assert.equal(updates, 0);
    assert.equal(server._capsuleTokens.size, 0);
    await hub.shutdown();
  });
});

test('CDP chooses a focused conversation, then a visible one, then the primary page', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const injector = new CdpCapsuleInjector({ hub, httpBridge: new HttpBridgeServer({ hub }) });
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
        getElementById: testCapsuleElement,
        hasFocus: () => wsUrl === focused || wsUrl === 'home',
        get visibilityState() { return wsUrl === visible ? 'visible' : 'hidden'; },
      };
      const window = { __AGYCodexBridgeOverlay: { version: 'test', updateState() {} } };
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

test('CDP waits for an in-flight drain and dispatches newly queued switches before the snapshot', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const queue = [];
    const snapshots = [];
    const responses = [];
    let scope = { conversationId: 'convA', project: 'p1' };
    const window = {
      __AGYCodexBridgeConfig: { rpcQueue: queue },
      __AGYCodexBridgeOverlay: { version: 'test', updateState: (s) => snapshots.push(s), deliverRpcResponses: (rs) => responses.push(...rs) },
    };
    const document = { hasFocus: () => true, visibilityState: 'visible', getElementById: testCapsuleElement };
    injector._sessions.set('one', {
      wsUrl: 'one', connected: true, close() {},
      readTarget: async () => scope,
      evaluate: async (expr) => ({ result: { value: runInNewContext(expr, { window, document }) } }),
    });
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'one',
      url: 'https://localhost/' + (scope.conversationId ? 'c/' + scope.conversationId : '') + '?project=p1' }]);
    t.mock.method(injector, '_loadOverlaySource', () => ({ version: 'test', code: '' }));
    await injector.syncNow();
    snapshots.length = 0;
    const dispatch = server.dispatchApi.bind(server);
    let entered, release;
    const started = new Promise((r) => { entered = r; });
    const gate = new Promise((r) => { release = r; });
    t.mock.method(server, 'dispatchApi', async (...args) => {
      entered();
      await gate;
      return dispatch(...args);
    });
    const toggle = (cid) => queue.push({ id: cid, method: 'POST', path: '/api/access', body: { conversationId: cid, enabled: true } });
    try {
      toggle('convA');
      const draining = injector._drainRpcQueues();
      await started;
      toggle('convB'); // The second drain uses the very same field and route checks as HTTP.
      queue.push({
        id: 'hide', method: 'POST', path: '/api/capsule/visibility',
        body: { conversationId: 'convA', capsuleVisible: false },
      });
      queue.push({ id: 'admin', method: 'POST', path: '/api/history/clear', body: { scope: 'all' } });
      queue.push({ id: 'field', method: 'POST', path: '/api/access', body: { conversationId: 'convA', enabled: false, defaultCodexEnabled: true } });
      const syncing = injector.syncNow();
      await new Promise((r) => setImmediate(r));
      assert.equal(snapshots.length, 0);
      release();
      await Promise.all([draining, syncing]);
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0].conversationStates.convA.enabled, true);
      assert.equal(snapshots[0].conversationStates.convA.capsuleVisible, false);
      assert.equal(snapshots[0].conversationStates.convB, undefined);
      assert.deepEqual(responses.map((r) => [r.id, r.status]), [['convA', 200], ['convB', 403], ['hide', 200], ['admin', 403], ['field', 403]]);
      assert.equal(hub.getConversationAccess().conversationId, 'convA');
      scope = { conversationId: null, project: 'p1' };
      await injector.syncNow();
      const queuedDraft = { windowId: window.__AGYCodexBridgeWindowId, project: 'p1', pendingNewConversation: true, enabled: true };
      queue.push({ id: 'late-welcome', method: 'POST', path: '/api/access', body: queuedDraft });
      scope = { conversationId: 'fresh', project: 'p1' };
      await injector.syncNow();
      assert.equal(responses.at(-1).status, 200);
      assert.equal(hub.getConversationAccess('fresh').enabled, true);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
    } finally {
      release();
      await injector.dispose();
      await hub.shutdown();
    }
  });
});

test('The first explicit MCP call claims only a fresh conversation, even after CDP creates its state', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub, '_refreshMetadata', async () => {});
    const notifications = [];
    const bridge = new HttpBridgeServer({ hub, onSettingsUpdated: (settings) => notifications.push(settings) });
    const setAccess = (body) => bridge.dispatchApi('POST', '/api/access', {}, body);
    const models = (conversationId, extra) => bridge.dispatchApi('GET', '/api/models', { conversationId, ...extra });
    try {
      hub.store.updateConversationState('old-chat', {}, Date.now() - 10_000);
      hub.setActiveConversation('old-chat');
      const windowId = 'window-A';
      const armed = await setAccess({ pendingNewConversation: true, enabled: true, windowId, project: 'p1', workspacePath: dir, defaultCodexEnabled: true });
      assert.equal(armed.settings.defaultCodexEnabled, false);
      assert.equal(notifications[0].defaultCodexEnabled, false);
      const entry = armed.pendingNewAccess[windowId];
      assert.deepEqual(entry, { enabled: true, windowId, project: 'p1', workspacePath: dir, armedAt: entry.armedAt, updatedAt: entry.armedAt });
      hub.upsertConversationMeta('new-race', { title: 'Created by CDP', workspacePath: dir });
      assert.equal(hub.store.getConversationState('new-race').enabled, null);
      const passive = await hub.getState({ conversationId: 'new-race' });
      assert.deepEqual(passive.pendingNewAccess, armed.pendingNewAccess);
      assert.equal(passive.codexAccess.enabled, false);
      const refreshed = await bridge.dispatchApi('POST', '/api/refresh', {}, { conversationId: 'new-race' });
      assert.equal(refreshed.codexAccess.enabled, false);
      assert.equal((await models()).codexAccess.enabled, false);
      assert.equal((await models('old-chat')).codexAccess.enabled, false);
      assert.equal((await models('no-workspace')).codexAccess.enabled, false);
      assert.equal((await setAccess({ conversationId: 'old-chat', claimPendingNew: true, windowId })).codexAccess.enabled, false);
      assert.equal(hub.store.getConversationState('old-chat').enabled, null);
      assert.deepEqual(hub.getPendingNewAccessMap(), armed.pendingNewAccess);

      const mcp = models('new-race');
      const frontend = setAccess({ conversationId: 'new-race', claimPendingNew: true, windowId });
      assert.equal((await mcp).codexAccess.enabled, true);
      assert.equal((await frontend).codexAccess.enabled, true);
      assert.equal(hub.store.getConversationState('new-race').enabled, true);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      assert.equal((await models('new-second')).codexAccess.enabled, false);
      assert.equal(hub.store.getSettings().defaultCodexEnabled, false);
    } finally {
      await hub.shutdown();
    }
  });
});

test('First codex_run prefers the workspace draft and honors a one-time pause with access on by default', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub, '_executeJob', async () => {});
    const workspace = join(dir, 'project');
    mkdirSync(workspace);
    try {
      hub.store.updateSettings({ defaultCodexEnabled: true });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, windowId: 'one', workspacePath: workspace });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, windowId: 'two', workspacePath: join(dir, 'other') });
      hub.upsertConversationMeta('paused-first', {});
      await assert.rejects(hub.startAndWaitJob({ conversationId: 'paused-first', cwd: workspace, prompt: 'First message' }),
        { statusCode: 403, message: /CODEX_DISABLED/ });
      assert.equal(hub.store.getConversationState('paused-first').enabled, false);
      assert.equal(hub.store.listActiveJobs().length, 0);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['two']);

      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, windowId: 'two' });
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      await hub.startAndWaitJob({ conversationId: 'enabled-second', cwd: workspace, prompt: 'Second conversation' });
      assert.equal(hub.getConversationAccess('enabled-second').enabled, true);
      assert.equal(hub.store.getSettings().defaultCodexEnabled, true);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Draft access expires after thirty minutes and cancellation applies only to its own draft', async () => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    try {
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, windowId: 'one' });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, windowId: 'two' });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, windowId: 'one' });
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['two']);
      const entry = hub.getPendingNewAccessMap().two;
      hub._prunePendingNewAccess(entry.armedAt + 30 * 60 * 1000 - 1);
      assert.deepEqual(hub.getPendingNewAccessMap().two, entry);
      hub._prunePendingNewAccess(entry.armedAt + 30 * 60 * 1000);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      assert.equal(hub.claimPendingNewAccess('late-conversation', { windowId: 'two' }), null);
    } finally {
      await hub.shutdown();
    }
  });
});

test('MCP discovery never borrows another welcome window and legacy claims need a unique workspace match', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const bridge = new HttpBridgeServer({ hub });
    const project = 'same-project';
    const state = (args) => bridge.dispatchApi('GET', '/api/state', args);
    const models = async (args) => (await bridge.dispatchApi('GET', '/api/models', args)).codexAccess.enabled;
    const arm = (windowId) => hub.setConversationAccess({ windowId, project, workspacePath: dir, enabled: true, pendingNewConversation: true });
    try {
      await state({ windowId: 'A', workspacePath: dir, project });
      await state({ windowId: 'B', workspacePath: dir, project });
      arm('A');
      assert.equal(await models({ windowId: 'B', conversationId: 'cid-B', cwd: dir }), false);
      assert.equal(await models({ conversationId: 'cid-B' }), false);
      assert.equal(await models({ conversationId: 'cid-B', cwd: dir }), false);
      await state({ windowId: 'B', conversationId: 'cid-B', workspacePath: dir, project });
      assert.equal(await models({ conversationId: 'cid-B', cwd: dir }), false);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['A']);
      await state({ windowId: 'B', workspacePath: dir, project });
      arm('B');
      assert.equal(await models({ conversationId: 'fresh', project }), false);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['A', 'B']);
      const wrongWorkspace = join(dir, '..', 'unrelated-project');
      assert.equal(await models({ windowId: 'A', conversationId: 'wrong', cwd: wrongWorkspace }), false);
      await state({ windowId: 'A', conversationId: 'cid-A', workspacePath: dir, project });
      assert.equal(await models({ windowId: 'A', conversationId: 'cid-A' }), true);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['B']);
      await state({ windowId: 'B', conversationId: 'new-B', workspacePath: dir, project });
      assert.equal(await models({ conversationId: 'new-B' }), true);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      assert.equal(await models({ windowId: 'A', conversationId: 'second-A' }), false);
    } finally { await hub.shutdown(); }
  });
});

test('CDP discovery accepts Antigravity app routes and verifies the page debugger endpoint', () => {
  const page = { type: 'page', title: 'Workspace - Antigravity IDE', id: 'target-A', webSocketDebuggerUrl: 'ws://127.0.0.1:9222/devtools/page/target-A' };
  const isTarget = (url, patch) => isAntigravityMainTarget({ ...page, url, ...patch }, 9222);
  for (const url of ['https://localhost:3111/?project=p', 'https://127.0.0.1:3111/c/abc', 'https://[::1]:3111/new',
    'http://127.0.0.1:13336/c/chat-123?project=p', 'http://localhost:3111/', 'http://[::1]:3111/welcome',
    'vscode-file://vscode-app/c:/Programs/Antigravity/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
    'file:///Applications/Antigravity.app/Contents/Resources/app/out/vs/code/electron-sandbox/workbench/workbench.html']) {
    assert.equal(isTarget(url), true, url);
  }
  for (const url of ['https://example.test/workbench.html', 'https://localhost.example.test/c/a', 'https://localhost:3111/panel',
    'https://example.test/?next=workbench.html', 'file:///tmp/workbench.html', 'file://remote/Antigravity/resources/app/out/vs/code/electron-browser/workbench/workbench.html',
    'https://user@localhost:3111/', 'http://example.test/', 'http://user@localhost:3111/', 'http://localhost:3111/panel',
    'ftp://localhost:3111/', 'javascript:void(0)', 'data:text/plain,hello']) assert.equal(isTarget(url), false, url);
  for (const patch of [{ type: 'iframe' }, { title: 'Other app' }, { id: 'other-target' },
    { webSocketDebuggerUrl: 'ws://localhost:9223/devtools/page/target-A' },
    { webSocketDebuggerUrl: 'ws://localhost:9222/devtools/browser/target-A' }]) {
    assert.equal(isTarget('https://localhost:3111/', patch), false);
    assert.equal(isTarget('http://localhost:3111/', patch), false);
  }
});

test('capsule HTTP capabilities bind actions and response fields to the live window while full tokens retain management', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub, '_refreshMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    await server.start();
    const windowId = 'A';
    let route = { conversationId: null, project: 'p1' };
    const token = server.issueCapsuleToken(windowId, async () => route);
    const call = (path, body, credential = token) => fetch(server.baseUrl + path, {
      method: body === undefined ? 'GET' : 'POST', headers: { 'X-Bridge-Token': credential, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    try {
      hub.upsertConversationMeta('other-chat', { title: 'private fixture title', workspacePath: dir });
      for (const cid of ['chat', 'other-chat']) {
        hub.store.createJob({ jobId: 'job-' + cid, conversationId: cid, cwd: dir, prompt: 'private fixture prompt' });
      }
      const draft = { pendingNewConversation: true, windowId, enabled: true, project: 'p1' };
      for (const [path, body] of [
        ['/api/access', { ...draft, windowId: 'B' }], ['/api/access', { ...draft, project: 'other' }],
        ['/api/access', { ...draft, defaultCodexEnabled: true }], ['/api/access', { enabled: true }],
        ['/api/access', { conversationId: 'other-chat', enabled: true }], ['/api/settings', { settings: { defaultCodexEnabled: true } }],
        ['/api/history/clear', { scope: 'all' }], ['/api/refresh', { syncNow: true }], ['/api/state?conversationId=other-chat'],
        ['/api/job?id=job-chat'], ['/api/health'], ['/api/history'], ['/api/thread', { action: 'fork', threadId: 'other' }],
        ['/api/reload', {}], ['/api/panel-bundle'], ['/api/state?panelBundle=1'],
        ['/api/settings', { windowId, draftConfig: { sandbox: 'workspace-write' } }], ['/api/thread', { action: 'list' }], ['/api/window/bind', { panelId: 'panel-a', windowId: 'B' }],
      ]) assert.equal((await call(path, body)).status, 403, path);
      assert.equal((await call('/api/access', draft)).status, 200);
      assert.equal((await call('/api/capsule/visibility', { windowId, capsuleVisible: false })).status, 200);
      const welcome = await (await call('/api/state')).json();
      assert.deepEqual(welcome.pendingNewAccess, { A: { enabled: true, project: 'p1' } });
      assert.equal(welcome.windowCapsuleVisible, false);
      assert.equal(welcome.codexAccess.conversationId, null);
      route = { conversationId: 'new-chat', project: 'p1' };
      assert.equal((await call('/api/access', { windowId, claimPendingNew: true, conversationId: 'new-chat' })).status, 200);
      assert.equal(hub.getConversationAccess('new-chat').enabled, true);
      route = { conversationId: 'chat' };
      const access = await (await call('/api/access', { conversationId: 'chat', enabled: true })).json();
      assert.equal(access.codexAccess.enabled, true);
      assert.deepEqual(Object.keys(access.conversationStates), ['chat']);
      assert.equal(access.activeJobs.length, 1);
      assert.doesNotMatch(JSON.stringify(access), /other-chat|private fixture|workspacePath|diagnostics|accountEmail|promptPreview/);
      assert.equal((await call('/api/capsule/visibility', { conversationId: 'other-chat', capsuleVisible: false })).status, 403);
      assert.equal((await call('/api/capsule/visibility', { conversationId: 'chat', capsuleVisible: false })).status, 200);
      assert.equal((await call('/api/refresh', { conversationId: 'chat' })).status, 200);
      route = null;
      assert.equal((await call('/api/state')).status, 403);
      server.revokeCapsuleToken(token);
      assert.equal((await call('/api/state')).status, 401);
      assert.equal((await call('/api/settings', { settings: { defaultCodexEnabled: true } }, server.token)).status, 200);
      assert.equal(hub.store.getSettings().defaultCodexEnabled, true);
      assert.equal((await call('/api/history/clear', { scope: 'all' }, server.token)).status, 200);
    } finally { await server.stop(); await hub.shutdown(); }
  });
});

test('history clear requires an unambiguous JSON body on the wire and preserves every job after rejection', async () => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const server = new HttpBridgeServer({ hub });
    await server.start();
    const post = (body, query = '') => fetch(server.baseUrl + '/api/history/clear' + query, {
      method: 'POST', headers: { 'X-Bridge-Token': server.token, 'Content-Type': 'application/json' }, body,
    });
    try {
      for (const cid of ['A', 'B']) {
        hub.store.createJob({ jobId: 'job-' + cid, conversationId: cid, cwd: dir });
        hub.store.finishJob('job-' + cid, { status: 'completed' });
      }
      for (const [body, query] of [[undefined], [''], ['{}'], ['null'], ['[]'], ['{'], ['{"scope":"conversation"}'],
        ['{"scope":"invalid","conversationId":"A"}'], ['{"scope":"all","conversationId":"A"}'],
        ['{"scope":"all","conversationId":null}'], ['{"conversationId":" "}'], ['{"conversationId":5}'],
        [undefined, '?conversationId=A'], ['{"scope":"all"}', '?conversationId=A']]) {
        assert.equal((await post(body, query)).status, 400);
        assert.deepEqual(hub.store.listHistory().map((row) => row.jobId).sort(), ['job-A', 'job-B']);
        for (const id of ['job-A', 'job-B']) assert.equal(hub.store.getJob(id).status, 'completed');
      }
      assert.equal((await (await post('{"conversationId":"A"}')).json()).clearedCount, 1);
      assert.equal(hub.store.getJob('job-B').status, 'completed');
      assert.equal((await (await post('{"scope":"all"}')).json()).clearedCount, 1);
    } finally { await server.stop(); await hub.shutdown(); }
  });
});

test('HTTP clients receive JSON status codes for missing inputs, absent jobs and oversized requests', async () => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const server = new HttpBridgeServer({ hub });
    await server.start();
    try {
      await hub.updateSettings({ defaultCodexEnabled: true });
      for (const [route, body, status] of [
        ['job', undefined, 400], ['run', { cwd: dir }, 400], ['steer', { jobId: 'job' }, 400],
        ['wait', {}, 400], ['cancel', {}, 400], ['wait', { jobId: 'absent' }, 404], ['cancel', { jobId: 'absent' }, 404],
        ['thread', { action: 'read' }, 400], ['run', { prompt: 'x'.repeat(2 * 1024 * 1024) }, 413],
      ]) {
        const res = await fetch(server.baseUrl + '/api/' + route, { method: body ? 'POST' : 'GET',
          headers: { 'Content-Type': 'application/json', 'X-Bridge-Token': server.token }, body: JSON.stringify(body) });
        assert.equal(res.status, status, route);
        assert.ok((await res.json()).error);
      }
      assert.equal(hub.store.activeJobCount, 0);
    } finally { await server.stop(); await hub.shutdown(); }
  });
});

test('Global settings writes request immediate CDP sync even during a running sync', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const syncedSettings = [];
    const server = new HttpBridgeServer({ hub, onSettingsUpdated(settings) {
      syncedSettings.push(settings);
      return injector.syncNow({ rerunIfBusy: true });
    } });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const mountOverlay = () => {
      window.__AGYCodexBridgeOverlay = {
        version: 'test',
        updateState(snapshot) { snapshots.push(snapshot.settings); },
        dispose() { delete window.__AGYCodexBridgeOverlay; },
      };
    };
    const window = {};
    const snapshots = [];
    mountOverlay();
    const document = { hasFocus: () => true, visibilityState: 'visible', getElementById: testCapsuleElement };
    let entered, release;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let pauseUpdate = true;
    injector._sessions.set('one', {
      wsUrl: 'one', close() {},
      async evaluate(expr) {
        if (pauseUpdate && /\.updateState(?:\?\.)?\(/.test(expr)) {
          pauseUpdate = false;
          entered();
          await gate;
        }
        return { result: { value: runInNewContext(expr, { window, document, mountOverlay }) } };
      },
    });
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'one', url: 'https://localhost/c/convA' }]);
    t.mock.method(injector, '_loadOverlaySource', () => ({ version: 'test', code: 'mountOverlay();' }));
    const save = (settings) => server.dispatchApi('POST', '/api/settings', {}, { settings });
    try {
      hub.store.updateSettings({ capsuleDockMode: 'composer' });
      const syncing = injector.syncNow();
      await started;
      await assert.rejects(server.dispatchApi('POST', '/api/settings', {}, { conversationState: {} }), /conversationId/);
      assert.equal(syncedSettings.length, 0);
      const hidden = await save({ enableWindowOverlay: false });
      assert.deepEqual(syncedSettings, [hidden.settings]);
      assert.equal(hidden.settings.capsuleDockMode, 'composer');
      assert.equal(new BridgeStore(dir).getSettings().enableWindowOverlay, false);
      release();
      await syncing;
      assert.equal(window.__AGYCodexBridgeOverlay, undefined);

      const shown = await save({ enableWindowOverlay: true });
      await new Promise((resolve) => setImmediate(resolve));
      assert.deepEqual(syncedSettings, [hidden.settings, shown.settings]);
      assert.ok(window.__AGYCodexBridgeOverlay);
      assert.equal(snapshots.at(-1).enableWindowOverlay, true);
      assert.equal(snapshots.at(-1).capsuleDockMode, 'composer');
    } finally {
      release();
      await injector.dispose();
      await hub.shutdown();
    }
  });
});

test('CDP keeps window controllers online for scoped opt-ins under a hidden default', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    let syncing;
    const server = new HttpBridgeServer({ hub, onSettingsUpdated() {
      syncing = injector.syncNow({ rerunIfBusy: true });
      return syncing;
    } });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const targets = ['conv-a', 'conv-b'].map((cid) => ({ wsUrl: cid, url: `https://localhost/c/${cid}` }));
    const windows = targets.map(({ wsUrl }) => {
      const fixture = createCapsuleWindow();
      const { context } = fixture;
      context.window.location.pathname = `/c/${wsUrl}`;
      injector._sessions.set(wsUrl, {
        wsUrl, close() {},
        evaluate: async (expr) => ({ result: { value: runInNewContext(expr, context) } }),
      });
      return fixture;
    });
    t.mock.method(injector, '_discoverTargets', async () => targets);
    const save = (capsuleVisible) => server.dispatchApi('POST', '/api/settings', {}, {
      conversationId: 'conv-a', conversationState: { capsuleVisible },
    });
    const capsuleId = 'agy-codex-bridge-capsule';
    const [first, second] = windows;
    try {
      hub.store.updateSettings({ capsuleDockMode: 'sidebar' });
      await injector.syncNow();
      assert.ok(windows.every(({ context }) => !context.window.__AGYCodexBridgeOverlay));

      const shown = await save(true);
      assert.ok(syncing, 'the scoped POST requests synchronization without waiting for the timer');
      await syncing;
      assert.equal(shown.conversationState.effectiveCapsuleVisible, true);
      assert.equal(shown.conversationStates['conv-a'].hasCustomConfig, true);
      assert.equal(shown.settings.capsuleDockMode, 'sidebar');
      assert.equal(shown.settings.enableWindowOverlay, false);
      assert.equal(first.byId(capsuleId)?.parentElement?.id, 'agy-bridge-topbar-slot');
      assert.equal(second.byId(capsuleId), null);
      assert.ok(second.context.window.__AGYCodexBridgeOverlay);
      const firstWindow = first.context.window.__AGYCodexBridgeWindowId;
      const secondWindow = second.context.window.__AGYCodexBridgeWindowId;
      assert.equal(injector.windowHealth.get(firstWindow).injectable, true);
      assert.equal(injector.windowHealth.get(secondWindow).injectable, null);
      assert.equal(injector.health.injectable, true);
      const findElement = first.context.document.getElementById;
      first.context.document.getElementById = (id) => id === capsuleId ? null : findElement(id);
      await injector.syncNow();
      assert.equal(injector.health.injectable, false);
      assert.match(injector.windowHealth.get(firstWindow).reason, /未找到胶囊开关/);
      first.context.document.getElementById = findElement;
      second.context.window.location.pathname = '/c/conv-a';
      second.context.window.navigation.dispatchEvent(new Event('currententrychange'));
      targets[1].url = 'https://localhost/c/conv-a';
      await injector.syncNow();
      assert.ok(second.byId(capsuleId));

      const inherited = await save(null);
      await syncing;
      assert.equal(inherited.conversationStates['conv-a'].capsuleVisible, null);
      assert.equal(inherited.conversationStates['conv-a'].effectiveCapsuleVisible, false);
      assert.equal(inherited.conversationStates['conv-a'].hasCustomConfig, false);
      assert.ok(windows.every(({ context, byId }) => !context.window.__AGYCodexBridgeOverlay && !byId(capsuleId)));
    } finally {
      await injector.dispose();
      await hub.shutdown();
    }
  });
});

// Create fresh nodes when the panel replaces a slot, with the controls used by its event handlers.
function createMarkupFixture(onWrite = () => {}) {
  const nodes = new Map();
  const voidTags = new Set(['br', 'hr', 'img', 'input', 'link', 'meta']);
  let activeElement = null;
  const entities = { amp: '&', lt: '<', gt: '>', quot: '"' };
  const unescapeText = (text) => text.replace(/&(amp|lt|gt|quot);/g, (_, entity) => entities[entity]);
  class MarkupNode extends EventTarget {
    constructor(id, tagName, attributes = new Map(), text = '') {
      super();
      this.id = id;
      this.tagName = tagName.toUpperCase();
      this.attributes = attributes;
      this.text = text;
      this.html = '';
      this.children = [];
      this.value = attributes.get('value') ?? (this.tagName === 'TEXTAREA' ? text : '');
      this.hidden = attributes.has('hidden');
      this.disabled = attributes.has('disabled');
      const classes = new Set((this.getAttribute('class') || '').split(/\s+/).filter(Boolean));
      this.classList = {
        add: (...names) => names.forEach((name) => classes.add(name)),
        remove: (...names) => names.forEach((name) => classes.delete(name)),
        contains: (name) => classes.has(name),
        toggle(name, force = !classes.has(name)) {
          if (force) classes.add(name);
          else classes.delete(name);
          return force;
        },
      };
      if (id) nodes.set(id, this);
    }
    getAttribute(name) { return this.attributes.get(name) ?? null; }
    setAttribute(name, value) { this.attributes.set(name, String(value)); }
    removeAttribute(name) { this.attributes.delete(name); }
    get firstChild() { return Boolean(this.html); }
    get innerHTML() { return this.html; }
    set innerHTML(html) {
      for (const child of this.children) child.remove();
      this.html = html;
      this.children = [];
      const parents = [this];
      for (const [, closing, tag, props, text] of html.matchAll(/<(\/?)([a-z][\w-]*)\b([^<>]*)>([^<]*)/gi)) {
        if (closing) {
          if (parents.length > 1 && parents.at(-1).tagName === tag.toUpperCase()) parents.pop();
          continue;
        }
        const attributes = new Map(Array.from(props.matchAll(/\s([\w-]+)(?:="([^"]*)")?(?=\s|$|\/)/g),
          ([, name, value = '']) => [name, unescapeText(value)]));
        const id = attributes.get('id') || '';
        const child = new MarkupNode(id, tag, attributes, unescapeText(text));
        child.parentElement = parents.at(-1);
        child.parentElement.children.push(child);
        if (!voidTags.has(tag) && !props.endsWith('/')) parents.push(child);
      }
      onWrite();
    }
    get textContent() { return this.text; }
    set textContent(value) { this.text = value; onWrite(); }
    contains(node) {
      for (let el = node; el; el = el.parentElement) {
        if (el === this) return true;
      }
      return false;
    }
    querySelector(selector) {
      if (selector.startsWith('#')) {
        const node = nodes.get(selector.slice(1));
        return this.contains(node) ? node : null;
      }
      return this.querySelectorAll(selector)[0] || null;
    }
    querySelectorAll(selector) {
      const [, attribute, value] = /^\[([\w-]+)(?:="([^"]*)")?\]$/.exec(selector) || [];
      const className = selector.startsWith('.') ? selector.slice(1) : '';
      if (!attribute && !className) return [];
      const matches = [];
      const visit = (node) => {
        for (const child of node.children) {
          const matched = attribute
            ? child.attributes.has(attribute) && (value === undefined || child.getAttribute(attribute) === value)
            : child.classList.contains(className);
          if (matched) matches.push(child);
          visit(child);
        }
      };
      visit(this);
      return matches;
    }
    focus() { activeElement = this; }
    blur() { if (activeElement === this) activeElement = null; }
    remove() {
      for (const child of this.children) child.remove();
      this.blur();
      if (this.id) nodes.delete(this.id);
      this.parentElement = null;
    }
  }
  return {
    create: (id, tag = 'div') => new MarkupNode(id, tag),
    getElementById: (id) => nodes.get(id) || null,
    get activeElement() { return activeElement; },
  };
}

function panelSource() {
  return loadPanelBundle().script;
}

function mountSidecarFixture(hub, conversationId, { nativeDialog = false, parent = { __AGYCodexBridgeWindowId: 'fixture-window' },
  pluginRoot = PLUGIN_ROOT, sidecar = {}, script = loadPanelBundle(pluginRoot).script } = {}) {
  const bridge = new HttpBridgeServer({ hub, pluginRoot });
  const fixture = createMarkupFixture();
  const { create, getElementById: node } = fixture;
  const markup = create('app');
  const requests = [];
  const reads = [];
  const copied = [];
  const timers = new Map();
  const intervals = new Map();
  const delays = new Map();
  const document = Object.assign(new EventTarget(), {
    documentElement: create('html', 'html'), getElementById: node,
    querySelectorAll: (selector) => markup.querySelectorAll(selector),
  });
  Object.defineProperty(document, 'activeElement', { get: () => fixture.activeElement });
  if (nativeDialog) {
    document.body = { appendChild() {} };
    document.createElement = (tag) => {
      assert.equal(tag, 'dialog');
      const dialog = create('fixture-dialog', tag);
      dialog.showModal = () => { dialog.open = true; };
      dialog.close = () => { dialog.open = false; };
      return dialog;
    };
  }
  const window = Object.assign(new EventTarget(), {
    parent,
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId,
      ...sidecar,
      async fetch(path, { method, body }) {
        const { pathname, searchParams } = new URL(path, 'http://127.0.0.1');
        const data = body === undefined ? undefined : JSON.parse(body);
        if (method === 'GET') reads.push({ path: pathname, query: Object.fromEntries(searchParams) });
        if (method === 'POST') requests.push({ path: pathname, body: data });
        try {
          return Response.json(await bridge.dispatchApi(method, pathname, Object.fromEntries(searchParams), data));
        } catch (err) {
          return Response.json({ error: err.message }, { status: err.statusCode || 500 });
        }
      },
    },
  });
  const context = {
    document, window, URL, URLSearchParams, performance,
    CSS: { escape: (id) => id },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    setInterval(fn, ms) { timers.set(ms, fn); intervals.set(fn, ms); return fn; },
    clearInterval(fn) {
      const ms = intervals.get(fn);
      if (timers.get(ms) === fn) timers.delete(ms);
      intervals.delete(fn);
    },
    setTimeout(fn, delay) { delays.set(fn, delay); return fn; },
    clearTimeout(fn) { delays.delete(fn); },
  };
  runInNewContext(script, context);
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    node, copied, requests, reads, timers, intervals, delays, flush, window, document, context,
    async tick(delay) {
      for (const [fn, ms] of [...delays]) if (ms === delay) { delays.delete(fn); fn(); }
      await flush();
    },
    async poll() { timers.get(1600)(); await flush(); },
    async showTab(tab) {
      const event = new Event('click');
      Object.defineProperty(event, 'target', { value: { closest: () => node(`tab-${tab}`) } });
      node('tab-nav').dispatchEvent(event);
      await flush();
    },
  };
}

function createCapsuleWindow() {
  let mutations = 0;
  const timers = new Map();
  const frames = new Set();
  class Element {
    constructor(id) {
      this.id = id;
      this.children = [];
      this.parentElement = null;
      let css = '';
      this.style = {
        get cssText() { return css; },
        set cssText(value) { css = value; mutations++; },
      };
    }
    get firstElementChild() { return this.children[0] || null; }
    get lastElementChild() { return this.children.at(-1) || null; }
    get nextElementSibling() {
      const siblings = this.parentElement?.children || [];
      return siblings[siblings.indexOf(this) + 1] || null;
    }
    get previousElementSibling() {
      const siblings = this.parentElement?.children || [];
      return siblings[siblings.indexOf(this) - 1] || null;
    }
    getAttribute(name) { return name === 'style' ? this.style.cssText : null; }
    setAttribute(name, value) { assert.equal(name, 'style'); this.style.cssText = value; }
    querySelector(selector) {
      if (selector === ':scope > div.shrink-0') return this.lastElementChild;
      for (const child of this.children) {
        if ('#' + child.id === selector) return child;
        const found = child.querySelector(selector);
        if (found) return found;
      }
      return null;
    }
    querySelectorAll() { return this.children.filter((node) => node.textContent); }
    remove() {
      if (!this.parentElement) return;
      const siblings = this.parentElement.children;
      siblings.splice(siblings.indexOf(this), 1);
      this.parentElement = null;
      mutations++;
    }
    insertBefore(node, ref) {
      assert.notEqual(node, ref, 'redundant self-insertion');
      node.remove();
      const index = ref ? this.children.indexOf(ref) : this.children.length;
      assert.ok(index >= 0, 'reference is a child of this container');
      this.children.splice(index, 0, node);
      node.parentElement = this;
      mutations++;
    }
    appendChild(node) { this.insertBefore(node, null); }
    attachShadow() {
      const markup = createMarkupFixture(() => { mutations++; });
      const root = markup.create('shadow');
      this.shadowRoot = {
        set innerHTML(value) { root.innerHTML = value; },
        getElementById: markup.getElementById,
        get activeElement() { return markup.activeElement; },
      };
      return this.shadowRoot;
    }
  }
  function add(id, parent) {
    const node = new Element(id);
    parent?.appendChild(node);
    return node;
  }
  const body = add('body');
  const menuBar = add('window-menu', body);
  add('menu-buttons', menuBar);
  const controls = add('window-controls', body);
  const pane = add('pane', body);
  add('chat-title', pane);
  const group = add('pane-actions', pane);
  const usage = add('ag-usage-monitor-capsule', group);
  const composer = add('composer', body);
  const editor = add('editor', composer);
  editor.getBoundingClientRect = () => ({ width: 300, height: 60 });
  const auto = add('auto', composer);
  auto.textContent = 'Auto';
  const send = add('send', composer);
  send.textContent = 'Send';
  const byId = (id) => body.querySelector('#' + id);
  const document = {
    body, createElement: () => add(''), getElementById: byId,
    querySelector(selector) {
      if (selector === '[data-testid="title-menu-bar"]') return byId('window-menu');
      if (selector === '[class*="@container/titlebar"]') return byId('pane');
      return null;
    },
    querySelectorAll: () => [editor],
  };
  const window = Object.assign(new EventTarget(), {
    __AGYCodexBridgeWindowId: 'fixture-window',
    location: { pathname: '/c/current' },
    navigation: new EventTarget(),
    requestAnimationFrame(fn) { frames.add(fn); return fn; },
    cancelAnimationFrame(fn) { frames.delete(fn); },
  });
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'), 'utf8');
  const context = { window, document, URLSearchParams,
    setInterval(fn, delay) { timers.set(fn, delay); return fn; },
    clearInterval(fn) { timers.delete(fn); },
  };
  function load() {
    runInNewContext(source, context);
    return window.__AGYCodexBridgeOverlay;
  }
  function tick(delay) {
    for (const [fn, interval] of timers) if (delay === undefined || delay === interval) fn();
  }
  function stable(parent, children) {
    assert.deepEqual(parent.children.map((node) => node.id), children.map((node) => node.id));
    const before = mutations;
    tick(); tick();
    assert.equal(mutations, before, 'stable ticks must not move, restyle, or redraw the capsule');
  }
  return { body, menuBar, controls, pane, group, usage, composer, editor, auto, send, add, byId, load, tick, stable, timers, context, frames };
}

test('window menu co-docking survives either load order, hot reload and disposal', () => {
  const slotId = 'agy-bridge-topbar-slot';
  for (const peerFirst of [false, true]) {
    const { body, menuBar, controls, group, usage, add, byId, load, tick, stable, timers } = createCapsuleWindow();
    // A previous injector can leave its capsule in a slot outside the current menu.
    const oldSlot = add(slotId, peerFirst ? body : menuBar);
    const stale = add('agy-codex-bridge-capsule', oldSlot);
    const peer = add('agy-stepcode-bridge-capsule', peerFirst ? oldSlot : null);
    let overlay = load();
    let own = byId('agy-codex-bridge-capsule');
    const slot = byId(slotId);
    assert.equal(stale.parentElement, null);
    assert.equal(slot === oldSlot, peerFirst);
    assert.equal(slot.parentElement, menuBar);
    assert.equal(menuBar.lastElementChild, slot);
    assert.equal(menuBar.nextElementSibling, controls);
    assert.match(slot.style.cssText, /margin-left:auto/);
    assert.match(slot.style.cssText, /-webkit-app-region:no-drag/);
    assert.match(own.style.cssText, /-webkit-app-region:no-drag/);
    if (!peerFirst) {
      stable(slot, [own]);
      slot.appendChild(peer);
      tick();
    }
    stable(slot, [peer, own]);
    stable(group, [usage]);
    add('late-menu-item', menuBar);
    tick();
    assert.equal(menuBar.lastElementChild, slot);
    overlay = load();
    assert.equal(own.parentElement, null);
    own = byId('agy-codex-bridge-capsule');
    assert.equal(byId(slotId), slot);
    assert.equal(timers.size, 1);
    stable(slot, [peer, own]);
    overlay.dispose();
    assert.equal(byId(slotId), slot);
    assert.deepEqual(slot.children, [peer]);
    overlay = load();
    peer.remove();
    overlay.dispose();
    assert.equal(byId(slotId), null);
    assert.equal(timers.size, 0);
    assert.deepEqual(group.children, [usage]);
  }
});

test('composer, pane with and without usage-monitor, and fixed fallback stay stable', () => {
  const { body, menuBar, pane, group, usage, composer, editor, auto, send, add, byId, load, tick, stable } = createCapsuleWindow();
  const overlay = load();
  const own = byId('agy-codex-bridge-capsule');
  const peer = add('agy-stepcode-bridge-capsule');
  composer.insertBefore(peer, auto);
  const state = overlay.getState();
  overlay.updateState({ ...state, settings: { ...state.settings, capsuleDockMode: 'composer' } });
  stable(composer, [editor, peer, own, auto, send]);
  assert.equal(byId('agy-bridge-topbar-slot'), null);
  menuBar.remove();
  group.insertBefore(peer, usage);
  overlay.updateState(state);
  stable(group, [peer, own, usage]);
  usage.remove();
  tick();
  stable(group, [own, peer]);
  peer.remove();
  tick();
  stable(group, [own]);
  pane.id = 'obsolete-pane';
  tick();
  assert.equal(own.parentElement, body);
  assert.match(own.style.cssText, /position:fixed;top:4px;inset-inline-end:/);
  stable(body, [...body.children]);
  overlay.dispose();
  assert.equal(own.parentElement, null);
});

test('Sidecar visibility snapshots unmount and restore the capsule across conversations and docks', async (t) => {
  for (const mode of ['dual', 'composer']) {
    await withTempDir(async (dir) => {
      const hub = new CodexBridgeHub({ dataDir: dir });
      t.mock.method(hub, 'warmMetadata', async () => {});
      hub.store.updateSettings({ capsuleDockMode: mode });
      const cid = 'conv-a';
      const panel = mountSidecarFixture(hub, cid);
      const { context, load, byId, tick, composer } = createCapsuleWindow();
      const { window } = context;
      window.location.pathname = '/c/' + cid;
      const overlay = load();
      const capsuleId = 'agy-codex-bridge-capsule';
      const host = byId(capsuleId);
      const dock = () => mode === 'composer' ? composer : byId('agy-bridge-topbar-slot');
      const navigate = (id, event, target = window) => {
        window.location.pathname = '/c/' + id;
        target.dispatchEvent(new Event(event));
      };
      const push = () => overlay.updateState(hub.getCapsuleState(hub.observeWindow('fixture-window', { conversationId: cid })));
      const toggle = async () => {
        panel.node('btn-toggle-capsule').dispatchEvent(new Event('click'));
        await panel.flush();
        push();
      };
      try {
        await panel.flush();
        push();
        assert.equal(host.parentElement, dock());
        const save = t.mock.method(hub, 'updateConversationState', async () => { throw new Error('写入失败'); });
        await toggle();
        save.mock.restore();
        assert.match(panel.node('toast-box').textContent, /保存悬浮胶囊设置失败.*写入失败/);
        assert.equal(byId(capsuleId), host);
        await toggle();
        assert.equal(panel.node('capsule-toggle-label').textContent, '显示胶囊');
        assert.deepEqual(panel.requests.at(-1).body, { conversationId: cid, conversationState: { capsuleVisible: false } });
        tick(1500);
        assert.equal(byId(capsuleId), null);
        assert.equal(byId('agy-bridge-topbar-slot'), null);
        navigate('conv-b', 'currententrychange', window.navigation);
        assert.equal(byId(capsuleId), host);
        navigate(cid, 'popstate');
        assert.equal(byId(capsuleId), null);

        await toggle();
        assert.equal(panel.node('capsule-toggle-label').textContent, '隐藏胶囊');
        assert.deepEqual(panel.requests.at(-1).body, { conversationId: cid, conversationState: { capsuleVisible: true } });
        assert.equal(byId(capsuleId), host);
        assert.equal(host.parentElement, dock());
        assert.equal(hub.store.getSettings().capsuleDockMode, mode);
      } finally {
        overlay.dispose();
        await hub.shutdown();
      }
    });
  }
});

test('welcome-window visibility follows its revision and stays local when navigating to a conversation', () => {
  const first = createCapsuleWindow();
  const second = createCapsuleWindow();
  const capsuleId = 'agy-codex-bridge-capsule';
  for (const fixture of [first, second]) fixture.context.window.location.pathname = '/';
  const overlay = first.load();
  const other = second.load();
  const base = overlay.getState();
  const navigate = (pathname) => {
    first.context.window.location.pathname = pathname;
    first.context.window.navigation.dispatchEvent(new Event('currententrychange'));
  };
  try {
    overlay.updateState({ ...base, windowCapsuleVisible: false, windowVisibilityRevision: 2 });
    overlay.updateState({ ...base, windowCapsuleVisible: true, windowVisibilityRevision: 1 });
    assert.equal(first.byId(capsuleId), null);
    assert.equal(first.byId('agy-bridge-topbar-slot'), null);
    assert.ok(second.byId(capsuleId));
    navigate('/c/new-chat');
    assert.ok(first.byId(capsuleId));
    navigate('/');
    assert.equal(first.byId(capsuleId), null);
    overlay.updateState({ ...base, windowCapsuleVisible: true, windowVisibilityRevision: 3 });
    assert.ok(first.byId(capsuleId));
  } finally {
    overlay.dispose();
    other.dispose();
  }
});

function assertInlineBlossom(html, className) {
  const asset = readFileSync(join(PLUGIN_ROOT, 'assets/logo.svg'), 'utf8');
  const icon = html.match(new RegExp(`<svg\\b[^>]*\\bclass="${className}"[^>]*>[\\s\\S]*?</svg>`))?.[0];
  assert.ok(icon, `missing inline ${className} SVG`);
  for (const attribute of [/\bviewBox="([^"]+)"/, /<path\b[^>]*\sd="([^"]+)"/]) {
    const expected = asset.match(attribute)?.[1];
    assert.ok(expected, `missing ${attribute} in logo.svg`);
    assert.equal(icon.match(attribute)?.[1], expected, className);
  }
  assert.match(icon, /<path\b[^>]*\bfill="currentColor"/);
  assert.match(icon, /<path\b[^>]*\bfill-rule="evenodd"/);
  assert.doesNotMatch(icon, /<rect\b/i);
}

test('the transparent plugin logo supplies the light and dark favicon', () => {
  const asset = readFileSync(join(PLUGIN_ROOT, 'assets/logo.svg'), 'utf8');
  assert.doesNotMatch(asset, /<rect\b/i);
  assert.equal(asset.match(/<path\b/g)?.length, 1);
  assert.match(asset, /<path\b[^>]*\bfill="#000000"/);
  assert.match(asset, /<path\b[^>]*\bfill-rule="evenodd"/);
  assert.match(asset, /@media\s*\(prefers-color-scheme:\s*dark\)\s*\{\s*path\s*\{\s*fill:\s*#ffffff\b/i);

  const page = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/index.html'), 'utf8');
  const head = page.match(/<head\b[^>]*>([\s\S]*?)<\/head>/i)?.[1];
  const favicon = head?.match(/<link\b[^>]*\brel="icon"[^>]*>/i)?.[0];
  assert.match(head, /<meta name="color-scheme" content="light dark"/);
  assert.ok(favicon, 'missing favicon in the Sidecar head');
  assert.match(favicon, /\btype="image\/svg\+xml"/);
  assert.match(favicon, /\bhref="\/logo\.svg"/);
});

test('capsule renders exactly the four controls and the seven ordered items for the current task', () => {
  const { load, byId } = createCapsuleWindow();
  const overlay = load();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const node = shadow.getElementById;
  const root = node('root');
  const wrap = root.querySelector('.pill-wrap');
  const tag = root.querySelector('.pill-tag');
  const base = { ...overlay.getState(), settings: { uiTheme: 'light', defaultModel: 'gpt-6.2-astra', defaultReasoningEffort: 'max' } };
  const current = { conversationId: 'current', model: 'gpt-6.2-astra', reasoningEffort: 'max', durationMs: 2400,
    phase: 'running_command', speed: { streamTps: 42.3 }, lastStep: '读取文件 · README.md' };
  const values = () => [node('cap-switch'), node('cap-refresh'), node('cap-model'), tag, node('cap-duration'), node('cap-speed')]
    .map((el) => el.textContent);
  try {
    assert.deepEqual(wrap.children.map((el) => [el.tagName, el.id]), [
      ['BUTTON', 'cap-switch'], ['BUTTON', 'cap-logo'], ['BUTTON', 'cap-refresh'], ['BUTTON', 'cap-btn'],
    ]);
    assert.deepEqual(node('cap-btn').children, [node('cap-model'), tag, node('cap-duration'), node('cap-speed')]);
    assert.deepEqual(node('cap-logo').children, [root.querySelector('.brand-icon')]);
    assertInlineBlossom(root.innerHTML, 'brand-icon');
    assert.match(root.innerHTML, /<svg class="brand-icon" width="12\.5" height="12\.5"/);
    assert.equal(node('cap-hide'), null);
    assert.doesNotMatch(root.innerHTML, /Codex ·/);
    assert.equal(node('cap-refresh').children.length, 0);

    overlay.updateState({ ...base, quota: { primary: { windowHours: 5, remainingPercent: 80 } } });
    assert.equal(node('cap-switch').getAttribute('aria-checked'), 'false');
    assert.deepEqual(values(), ['关', '5h 80%', '6.2-astra', 'max', '', '']);
    overlay.updateState({ ...base, settings: { ...base.settings, uiTheme: 'dark' },
      conversationStates: { current: { enabled: true } }, quota: { secondary: { windowHours: 168, remainingPercent: 96 } }, activeJobs: [current] });
    assert.ok(wrap.classList.contains('running'));
    assert.deepEqual(values(), ['开', '周 96%', '6.2-astra', 'max', '2.4s', '42.3 tok/s']);
    assert.match(node('cap-btn').getAttribute('title'), /当前阶段：执行命令[\s\S]*最近步骤：读取文件 · README\.md/);

    const failed = { ...current, status: 'failed', finishedAt: new Date().toISOString() };
    overlay.updateState({ ...base, history: [failed] });
    assert.ok(wrap.classList.contains('failed'));
    assert.deepEqual(values(), ['关', '--%', '6.2-astra', 'max', '', '']);
    overlay.updateState({ ...base, history: [{ ...failed, finishedAt: new Date(Date.now() - 31_000).toISOString() }] });
    assert.equal(wrap.classList.contains('failed'), false);
  } finally { overlay.dispose(); }
});

test('Capsule shows independent on-demand settings when idle and concrete selections while running', () => {
  const { context, load, byId } = createCapsuleWindow();
  const now = 1800000000000;
  context.Date = class extends Date { static now() { return now; } };
  const overlay = load();
  const base = overlay.getState();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const node = (id) => shadow.getElementById(id);
  const tag = node('root').querySelector('.pill-tag');
  const show = (agentAutoModel, agentAutoReasoningEffort, activeJobs = []) => overlay.updateState({
    ...base,
    conversationStates: { current: {
      enabled: true, effectiveModel: 'gpt-fallback', effectiveReasoningEffort: 'high', agentAutoModel, agentAutoReasoningEffort,
    } },
    activeJobs,
  });
  try {
    show(true, false);
    assert.equal(node('cap-model').textContent, '按需');
    assert.equal(tag.textContent, 'high');
    show(false, true);
    assert.equal(node('cap-model').textContent, 'fallback');
    assert.equal(tag.textContent, '按需≤max');
    show(true, true);
    assert.equal(node('cap-model').textContent, '按需');
    assert.match(node('cap-btn').getAttribute('title'), /模型：按需分配 · 思考档位：按需分配（最高 max）/);

    for (const reasoningEffort of ['medium', 'max']) {
      show(true, true, [{ conversationId: 'current', model: 'gpt-6.2-sol', reasoningEffort, durationMs: 2400 }]);
      assert.equal(node('cap-model').textContent, '6.2-sol');
      assert.equal(node('cap-duration').textContent, '2.4s');
      assert.equal(tag.textContent, reasoningEffort);
      assert.ok(node('cap-btn').getAttribute('title').includes(`模型：gpt-6.2-sol · 思考档位：${reasoningEffort}`));
    }
    show(true, true);
    assert.equal(node('cap-model').textContent, '按需');
    assert.equal(tag.textContent, '按需≤max');
  } finally {
    overlay.dispose();
  }
});

test('Capsule gives the week window priority and marks critically low quota in text', () => {
  const { load, byId } = createCapsuleWindow();
  const overlay = load();
  const base = overlay.getState();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const quota = shadow.getElementById('cap-refresh');
  const badge = (text, warning) => {
    assert.equal(quota.textContent, text);
    assert.equal(quota.classList.contains('is-warning'), warning);
  };
  const show = (weeklyPercent, ordinaryUsageAllowed = true) => overlay.updateState({
    ...base,
    quota: {
      primary: { windowHours: 5, remainingPercent: 80 },
      secondary: { windowHours: 168, remainingPercent: weeklyPercent },
      ordinaryUsageAllowed,
      fetchedAt: 1800000000000,
    },
  });
  try {
    show(5);
    badge('周 5%!', true);
    assert.match(quota.getAttribute('title'), /5h 窗口：剩余 80%[\s\S]*7天周额度：剩余 5%[\s\S]*配额更新：\d/);
    show(35);
    badge('周 35%', false);
    show(36);
    badge('5h 80%', false);
    show(50, false);
    badge('5h 80%!', true);
    overlay.updateState({ ...base, quota: { ordinaryUsageAllowed: false } });
    badge('额度受限!', true);
    assert.match(quota.getAttribute('title'), /当前额度已受限/);
    overlay.updateState({ ...base, quota: null });
    badge('--%', false);
  } finally {
    overlay.dispose();
  }
});

test('capsule live ticks preserve focused controls, follow each conversation and survive hot reload', () => {
  const { context, byId, load, tick, timers } = createCapsuleWindow();
  const { window } = context;
  let now = 1_800_000_000_000;
  context.Date = class extends Date { static now() { return now; } };
  window.location.pathname = '/c/conv-a';
  let overlay = load();
  const shadow = () => byId('agy-codex-bridge-capsule').shadowRoot;
  const node = (id) => shadow().getElementById(id);
  const assertTask = (model, duration = '') => {
    assert.equal(node('cap-model').textContent, model);
    assert.equal(node('cap-duration').textContent, duration);
  };
  const delays = () => [...timers.values()].sort((a, b) => a - b);
  const navigate = (cid, event, target = window) => {
    window.location.pathname = `/c/${cid}`;
    target.dispatchEvent(new Event(event));
  };
  assert.equal(overlay.getStateReceivedAt(), now);
  assert.deepEqual(delays(), [1500]);

  const snapshot = {
    ...overlay.getState(), settings: { uiTheme: 'light', defaultModel: 'gpt-idle' },
    activeJobs: [
      { conversationId: 'conv-b', model: 'gpt-beta', startedAt: new Date(now - 5000).toISOString() },
      { conversationId: 'conv-a', model: 'gpt-alpha', durationMs: 2000, startedAt: new Date(now - 9000).toISOString() },
    ],
  };
  const receivedAt = now += 1000;
  overlay.updateState(snapshot);
  assert.equal(overlay.getStateReceivedAt(), receivedAt);
  assert.deepEqual(delays(), [200, 1500]);
  assertTask('alpha', '2.0s');

  const controlIds = ['cap-switch', 'cap-logo', 'cap-refresh', 'cap-btn', 'cap-model', 'cap-duration', 'cap-speed'];
  const controls = controlIds.map(node);
  const refresh = node('cap-refresh');
  refresh.focus();
  now += 200;
  tick(200);
  assertTask('alpha', '2.2s');
  controlIds.forEach((id, index) => assert.equal(node(id), controls[index]));
  assert.equal(shadow().activeElement, refresh);

  now += 200;
  navigate('conv-b', 'currententrychange', window.navigation);
  assertTask('beta', '6.4s');
  now += 200;
  tick(200);
  assertTask('beta', '6.6s');
  navigate('conv-c', 'popstate');
  assertTask('idle');
  now += 200;
  tick(200);
  assertTask('idle');
  navigate('conv-a', 'hashchange');
  assertTask('alpha', '2.8s');

  now += 300;
  const oldTimers = [...timers.keys()];
  overlay = load();
  assert.equal(overlay.getStateReceivedAt(), receivedAt);
  assertTask('alpha', '3.1s');
  assert.deepEqual(delays(), [200, 1500]);
  assert.ok(oldTimers.every((timer) => !timers.has(timer)));
  now += 200;
  tick(200);
  assertTask('alpha', '3.3s');

  overlay.updateState({ ...snapshot, activeJobs: [] });
  assert.equal(overlay.getStateReceivedAt(), now);
  assertTask('idle');
  assert.deepEqual(delays(), [1500]);
  overlay.updateState(snapshot);
  assert.deepEqual(delays(), [200, 1500]);
  overlay.dispose();
  assert.equal(timers.size, 0);
  assert.equal(window.__AGYCodexBridgeOverlay, undefined);
});

test('capsule refresh posts once, preserves busy controls through live ticks and offers retry on failure', async () => {
  const { context, byId, load, tick } = createCapsuleWindow();
  let now = 1_800_000_000_000;
  context.Date = class extends Date { static now() { return now; } };
  const requests = [];
  const replies = [];
  context.fetch = (url, { method, body }) => {
    requests.push({ path: new URL(url).pathname, method, body: JSON.parse(body) });
    return new Promise((resolve, reject) => replies.push({ resolve, reject }));
  };
  context.setTimeout = () => 0;
  context.clearTimeout = () => {};
  const config = context.window.__AGYCodexBridgeConfig = { port: 12345 };
  let sidebarLookups = 0;
  const querySelector = context.document.querySelector;
  context.document.querySelector = (selector) => {
    if (selector === '[data-testid="toggle-aux-sidebar"]') sidebarLookups++;
    return querySelector(selector);
  };
  const overlay = load();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const button = () => shadow.getElementById('cap-refresh');
  const refresh = button();
  const title = '立即刷新 Codex 剩余额度';
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const click = () => {
    const event = new Event('click', { bubbles: true });
    let stopped = false;
    event.stopPropagation = () => { stopped = true; };
    button().dispatchEvent(event);
    assert.ok(stopped);
    assert.equal(sidebarLookups, 0);
  };
  const respond = async (body, status = 200) => {
    replies.shift().resolve(Response.json(body, { status }));
    await settle();
  };
  const assertButton = (busy, expectedTitle = busy ? '正在刷新 Codex 剩余额度' : title) => {
    assert.equal(button(), refresh);
    assert.equal(shadow.activeElement, refresh);
    assert.equal(button().getAttribute('aria-disabled'), String(busy));
    assert.equal(button().getAttribute('aria-busy'), String(busy));
    assert.equal(button().getAttribute('title').split('\n')[0], expectedTitle);
    assert.match(button().getAttribute('title'), /5h 窗口[\s\S]*周额度[\s\S]*配额更新/);
  };

  try {
    overlay.updateState({ ...overlay.getState(), activeJobs: [{ conversationId: 'current', durationMs: 2000 }] });
    refresh.focus();
    assert.equal(button().textContent, '--%');
    assert.match(button().getAttribute('aria-label'), /刷新.*额度.*--%/);
    assertButton(false);
    click();
    click();
    assert.deepEqual(requests, [{ path: '/api/refresh', method: 'POST', body: { conversationId: 'current' } }]);
    assertButton(true);

    const controlIds = ['cap-refresh', 'cap-switch', 'cap-logo', 'cap-btn', 'cap-model', 'cap-duration', 'cap-speed'];
    const controls = controlIds.map(shadow.getElementById);
    for (const elapsed of ['2.2s', '2.4s']) {
      now += 200;
      tick(200);
      controlIds.forEach((id, index) => assert.equal(shadow.getElementById(id), controls[index]));
      assert.equal(shadow.getElementById('cap-duration').textContent, elapsed);
      assertButton(true);
    }

    const quota = { primary: { remainingPercent: 64, windowHours: 5 } };
    const models = [{ id: 'live-model' }];
    const configDefaults = { model: 'live-model', model_reasoning_effort: 'high' };
    const effectiveDefaults = { model: 'scoped-model', reasoningEffort: 'max' };
    const codexAccess = { conversationId: 'current', enabled: true };
    await respond({ quota, models, configDefaults, effectiveDefaults, codexAccess });
    assert.equal(button().textContent, '5h 64%');
    for (const [key, value] of Object.entries({ quota, models, configDefaults, effectiveDefaults, codexAccess })) {
      assert.deepEqual(overlay.getState()[key], value);
    }
    assertButton(false);

    click();
    await respond({ error: 'app-server disconnected' }, 500);
    assertButton(false, '额度刷新失败，点击重试');
    assert.equal(button().textContent, '5h 64%');
    assert.equal(requests.length, 2);
    assert.equal(config.rpcQueue.length, 0);

    click();
    assertButton(true);
    replies.shift().reject(new TypeError('Failed to fetch'));
    await settle();
    assert.equal(config.rpcQueue.length, 1);
    const [{ id, path, method, body }] = config.rpcQueue.splice(0);
    assert.deepEqual({ path, method, conversationId: body.conversationId }, {
      path: '/api/refresh', method: 'POST', conversationId: 'current',
    });
    context.window.location.pathname = '/c/other';
    context.window.navigation.dispatchEvent(new Event('currententrychange'));
    const otherAccess = { conversationId: 'other', enabled: false };
    const otherEffective = { model: 'other-model', reasoningEffort: 'low' };
    overlay.updateState({ ...overlay.getState(), codexAccess: otherAccess, effectiveDefaults: otherEffective });
    overlay.deliverRpcResponses([{
      id, ok: true, data: { quota: { secondary: { remainingPercent: 48, windowHours: 168 } }, effectiveDefaults, codexAccess },
    }]);
    await settle();
    assertButton(false);
    assert.equal(button().textContent, '周 48%');
    assert.equal(overlay.getState().codexAccess, otherAccess);
    assert.equal(overlay.getState().effectiveDefaults, otherEffective);
    assert.equal(requests.length, 3);
  } finally {
    overlay.dispose();
  }
});

test('expired capsule calls leave the CDP queue and a refresh has time for the live RPCs', async () => {
  const { context, byId, load } = createCapsuleWindow();
  const config = context.window.__AGYCodexBridgeConfig = { transport: 'cdp', windowId: 'fixture-window' };
  const timers = new Map();
  context.setTimeout = (fn, ms) => { timers.set(fn, ms); return fn; };
  context.clearTimeout = (fn) => timers.delete(fn);
  const overlay = load();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  try {
    for (const button of ['cap-switch', 'cap-refresh']) {
      shadow.getElementById(button).dispatchEvent(new Event('click'));
      assert.equal(config.rpcQueue.length, 1);
      const { id } = config.rpcQueue[0];
      const timer = config.rpcPending.get(id).timer;
      if (button === 'cap-refresh') assert.ok(timers.get(timer) >= 25_000);
      timer();
      await new Promise((resolve) => setImmediate(resolve));
      assert.equal(config.rpcPending.size, 0);
      assert.equal(config.rpcQueue.length, 0);
    }
  } finally { overlay.dispose(); }
});

test('capsule without the Navigation API observes route events and the docking timer without animation frames', () => {
  const { context, byId, load, frames, tick, timers } = createCapsuleWindow();
  delete context.window.navigation;
  let now = 1_800_000_000_000;
  context.Date = class extends Date { static now() { return now; } };
  const overlay = load();
  overlay.updateState({ ...overlay.getState(), activeJobs: [{ conversationId: 'conv-b', durationMs: 7000, speed: { avgTps: 12 } }],
    conversationStates: { 'conv-c': { capsuleVisible: false } } });
  const duration = () => byId('agy-codex-bridge-capsule').shadowRoot.getElementById('cap-duration').textContent;
  assert.equal(duration(), '');
  context.window.location.pathname = '/c/conv-b';
  now += 400;
  assert.equal(frames.size, 0);
  context.window.dispatchEvent(new Event('popstate'));
  assert.equal(duration(), '7.4s');
  const speed = byId('agy-codex-bridge-capsule').shadowRoot.getElementById('cap-speed');
  assert.equal(speed.textContent, '12.0 tok/s');
  context.window.location.pathname = '/c/idle';
  tick(200);
  assert.equal(duration(), '');
  assert.equal(speed.textContent, '');
  context.window.location.pathname = '/c/conv-c';
  context.window.dispatchEvent(new Event('hashchange'));
  assert.equal(byId('agy-codex-bridge-capsule'), null);
  context.window.location.pathname = '/c/current';
  tick(1500);
  assert.equal(duration(), '');
  overlay.dispose();
  assert.equal(timers.size, 0);
  assert.equal(frames.size, 0);
});

test('capsule model, effort, timer and optimistic switch follow SPA navigation before the next state push', async () => {
  const { context, byId, load } = createCapsuleWindow();
  const { window } = context;
  window.location.pathname = '/c/conv-a';
  const requests = [];
  let reply;
  context.fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Promise((r) => { reply = (data) => r({ ok: true, json: async () => data }); });
  };
  const now = Date.now();
  context.Date = class extends Date { static now() { return now; } };
  const capsule = load();
  const node = byId('agy-codex-bridge-capsule').shadowRoot.getElementById;
  const wrap = node('root').querySelector('.pill-wrap');
  const tag = node('root').querySelector('.pill-tag');
  const clickSwitch = () => node('cap-switch').dispatchEvent(new Event('click'));
  const assertTask = (on, model, effort, duration = '') => {
    assert.equal(node('cap-switch').textContent, on ? '开' : '关');
    assert.equal(node('cap-model').textContent, model);
    assert.equal(tag.textContent, effort);
    assert.equal(node('cap-duration').textContent, duration);
    assert.equal(wrap.classList.contains('running'), Boolean(duration));
  };
  const navigate = (pathname) => {
    window.location.pathname = pathname;
    window.navigation.dispatchEvent(new Event('currententrychange'));
  };
  try {
    const snapshot = {
      settings: { uiTheme: 'light', defaultCodexEnabled: true, defaultModel: 'fallback', defaultReasoningEffort: 'medium' },
      conversationStates: {
        'conv-a': { enabled: true, effectiveModel: configA.model, effectiveReasoningEffort: configA.reasoningEffort },
        'conv-b': { enabled: false, updatedAt: 1, effectiveModel: configB.model, effectiveReasoningEffort: configB.reasoningEffort },
      },
      codexAccess: { conversationId: 'conv-a', enabled: true },
      effectiveDefaults: { model: configA.model, reasoningEffort: configA.reasoningEffort },
      activeJobs: [{ conversationId: 'elsewhere', durationMs: 9000 }, { conversationId: 'conv-a', durationMs: 2000 }],
      history: [{ conversationId: 'conv-failed', status: 'failed', finishedAt: new Date(now).toISOString() }],
    };
    capsule.updateState(structuredClone(snapshot));
    assertTask(true, '6.2-astra', 'max', '2.0s');

    navigate('/c/conv-b');
    assertTask(false, '6.2-sol', 'low');
    clickSwitch();
    assert.equal(node('cap-switch').textContent, '开');
    assert.deepEqual(requests[0].body, { conversationId: 'conv-b', enabled: true });
    capsule.updateState(structuredClone(snapshot));
    assert.equal(node('cap-switch').textContent, '开');
    reply({
      codexAccess: { conversationId: 'conv-b', enabled: true },
      conversationStates: { 'conv-b': { ...snapshot.conversationStates['conv-b'], updatedAt: 2, enabled: true } },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(capsule.getState().conversationStates['conv-b'].enabled, true);
    capsule.updateState(structuredClone(snapshot));
    assert.equal(node('cap-switch').textContent, '开');
    snapshot.activeJobs.push({ conversationId: 'conv-b', durationMs: 7000 });
    snapshot.conversationStates['conv-b'].updatedAt = 3;
    capsule.updateState(snapshot);
    assertTask(false, '6.2-sol', 'low', '7.0s');
    navigate('/c/conv-a');
    assertTask(true, '6.2-astra', 'max', '2.0s');
    navigate('/c/idle');
    assert.equal(wrap.classList.contains('failed'), false);
    assertTask(true, 'fallback', 'medium');
    navigate('/c/conv-failed');
    assert.ok(wrap.classList.contains('failed'));
    navigate('/');
    assert.equal(wrap.classList.contains('failed'), false);
    clickSwitch();
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body, { pendingNewConversation: true, enabled: false, windowId: 'fixture-window' });
    reply({ pendingNewAccess: { 'fixture-window': { enabled: false } } });
    await new Promise((r) => setImmediate(r));
    assert.equal(node('cap-switch').textContent, '关');
  } finally {
    capsule.dispose();
  }
});

test('Sidecar renders compact tabs, tests connections and saves the settings theme', async () => {
  const cid = 'panel-conversation';
  const quota = { primary: { windowHours: 5, remainingPercent: 88 } };
  const state = {
    settings: { uiTheme: 'auto' }, conversationId: cid,
    conversationActiveJobs: [], conversationHistory: [], activeJobs: [], diagnostics: { connected: false },
  };
  const fixture = createMarkupFixture();
  const { getElementById } = fixture;
  const app = fixture.create('app');
  const document = {
    documentElement: fixture.create('html', 'html'), getElementById,
    get activeElement() { return fixture.activeElement; },
  };
  const posts = [];
  const replies = new Map();
  const respond = (path, data, status = 200) => {
    const reply = replies.get(path);
    assert.ok(reply, `expected a pending request to ${path}`);
    replies.delete(path);
    reply(Response.json(data, { status }));
  };
  let holdState = false;
  let hostBackground = '#fff';
  const window = {
    getComputedStyle: () => ({ getPropertyValue: (name) => name === '--background' ? hostBackground : '' }),
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId: cid,
      fetch: async (path, { method, body }) => {
        if (method === 'POST') {
          posts.push({ path, body: JSON.parse(body) });
          return new Promise((resolve) => { replies.set(path, resolve); });
        }
        assert.match(path, /\/api\/state\?.*conversationId=panel-conversation/);
        if (holdState) {
          holdState = false;
          return new Promise((resolve) => { replies.set('/api/state', resolve); });
        }
        return Response.json(state);
      },
    },
  };
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  let now = 1_800_000_000_000;
  let poll;
  const source = panelSource();
  runInNewContext(source, {
    document, window, URL, URLSearchParams, performance,
    Date: class extends Date { static now() { return now; } },
    setTimeout: () => 0, clearTimeout() {}, setInterval(fn) { poll = fn; return 1; },
  });
  await settle();

  const header = app.innerHTML.match(/<header\b[\s\S]+?<\/header>/)[0];
  assert.deepEqual(Array.from(header.matchAll(/<button[^>]*data-tab="([^"]+)"[^>]*>([^<]+)<\/button>/g), (m) => m.slice(1)), [
    ['monitor', '监控'], ['history', '记录'], ['settings', '设置'],
  ]);
  assert.match(header, /<\/nav>\s*<button[^>]*id="btn-toggle-capsule"[^>]*><svg[\s\S]*?隐藏胶囊<\/span><\/button>\s*<button[^>]*id="btn-refresh-top"[^>]*><svg/);
  assert.doesNotMatch(header, /btn-theme-cycle|data-tab="quick"/);
  assertInlineBlossom(header, 'brand-logo');
  assert.doesNotMatch(header, /btn-test-conn/);
  assert.match(app.innerHTML, /aria-controls="connection-diagnostics"/);
  assert.equal(getElementById('set-theme'), null);
  assert.deepEqual(getElementById('access-banner').parentElement.children.map((el) => el.id), [
    'access-banner', 'mon-control-slot', 'mon-active-slot', 'live-control-slot', 'mon-inspector-slot',
  ]);

  const bolt = getElementById('btn-test-conn');
  const toast = getElementById('toast-box');
  getElementById('top-sub').dispatchEvent(new Event('click'));
  assert.equal(getElementById('connection-diagnostics').hidden, false);
  const clickBolt = () => bolt.dispatchEvent(new Event('click'));
  const assertBoltIdle = (status, message) => {
    assert.equal(bolt.disabled, false);
    assert.equal(bolt.getAttribute('aria-busy'), 'false');
    assert.equal(bolt.classList.contains('is-testing'), false);
    assert.equal(bolt.classList.contains('is-ok'), status === 'ok');
    assert.equal(bolt.classList.contains('is-err'), status === 'err');
    assert.equal(toast.textContent, message);
  };
  assert.equal(bolt.getAttribute('aria-label'), '测试连接');
  assert.equal(bolt.getAttribute('aria-busy'), 'false');
  clickBolt();
  clickBolt();
  assert.ok(bolt.disabled && bolt.classList.contains('is-testing'));
  assert.equal(bolt.getAttribute('aria-busy'), 'true');
  const panelWindow = posts[0]?.body.windowId;
  assert.match(panelWindow, /^panel-/);
  assert.deepEqual(posts, [{ path: '/api/test-connection', body: { conversationId: cid, windowId: panelWindow } }]);

  holdState = true;
  respond('/api/test-connection', {
    ok: true, appServerConnected: true, message: '连接正常 · fixture-model / high · 210ms',
    quota: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } },
  });
  await settle();
  assert.ok(replies.has('/api/state'));
  assert.match(getElementById('access-quota').innerHTML, />5h 88%</);
  assert.match(getElementById('top-sub').textContent, /上次更新于 \d{2}:\d{2}:\d{2}/);
  state.quota = quota;
  state.diagnostics = { connected: true };
  respond('/api/state', state);
  await settle();
  assertBoltIdle('ok', '连接正常 · fixture-model / high · 210ms');

  clickBolt();
  respond('/api/test-connection', { ok: false, error: 'Codex CLI 尚未登录' });
  await settle();
  assertBoltIdle('err', '连接失败：Codex CLI 尚未登录');
  assert.equal(posts.length, 2);

  clickBolt();
  respond('/api/test-connection', { error: 'Route not registered' }, 404);
  await settle();
  assert.deepEqual(posts.slice(2), [
    { path: '/api/test-connection', body: { conversationId: cid, windowId: panelWindow } },
    { path: '/api/refresh', body: { conversationId: cid, windowId: panelWindow } },
  ]);
  assert.ok(bolt.disabled && bolt.classList.contains('is-testing'));
  now += 85;
  respond('/api/refresh', {
    ok: true, diagnostics: { connected: true }, quota,
    effectiveDefaults: { model: 'legacy-model', reasoningEffort: 'medium' },
  });
  await settle();
  assertBoltIdle('ok', '连接正常 · legacy-model / medium · 85ms');

  const tabClick = new Event('click');
  Object.defineProperty(tabClick, 'target', { value: { closest: () => ({ getAttribute: () => 'settings' }) } });
  getElementById('tab-nav').dispatchEvent(tabClick);
  const chooseTheme = (value) => {
    const select = getElementById('set-theme');
    assert.ok(select);
    select.value = value;
    select.dispatchEvent(new Event('change'));
  };
  const theme = () => document.documentElement.getAttribute('data-cb-theme');
  assert.equal(theme(), 'light');
  hostBackground = '#101012';
  poll();
  await settle();
  assert.equal(theme(), 'dark');
  hostBackground = '#ffffff';
  poll();
  await settle();
  assert.equal(theme(), 'light');
  assert.equal(document.documentElement.getAttribute('data-cb-host-palette'), 'true');
  chooseTheme('dark');
  assert.equal(document.documentElement.getAttribute('data-cb-host-palette'), 'false');
  assert.equal(theme(), 'dark');
  assert.deepEqual(posts.at(-1), { path: '/api/settings', body: { settings: { uiTheme: 'dark' } } });
  poll();
  await settle();
  assert.equal(theme(), 'dark');
  state.settings.uiTheme = 'dark';
  respond('/api/settings', { ok: true, settings: state.settings });
  await settle();
  assert.equal(theme(), 'dark');
  assert.equal(toast.textContent, '已更新界面主题');

  chooseTheme('light');
  assert.equal(theme(), 'light');
  respond('/api/settings', { error: '写入失败' }, 500);
  await settle();
  assert.equal(theme(), 'dark');
  assert.equal(getElementById('set-theme').disabled, false);
  assert.equal(toast.textContent, '保存配色失败：写入失败');
});

test('Sidecar proxy exposes only UI routes, preserves clear bodies and lets slow live RPCs finish alongside MCP', async (t) => {
  const calls = [];
  const routes = new Map();
  let coldStart = false;
  class SidecarApp {
    page() {}
    api(path, callback, method) { routes.set(method + ' ' + path, callback); }
    async run() {}
  }
  class FixtureHubClient {
    async ensureHub() { return { port: 1, token: 'fixture' }; }
    async callApi(path, options) {
      calls.push({ path, ...options });
      if (coldStart) return HubClient.prototype.callApi.call(this, path, options);
    }
  }
  const main = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/main.mjs'), 'utf8')
    .replace(/^import .+;\r?$/gm, '').replace('fileURLToPath(import.meta.url)', '"main.mjs"');
  const host = { SidecarApp, HubClient: FixtureHubClient, dirname, join, URLSearchParams, process: { stdin: new PassThrough(), on() {} } };
  await runInNewContext('(async () => {' + main + '\n})()', host);
  assert.deepEqual([...routes.keys()].sort(), [
    'GET /api/state', 'GET /api/panel-bundle', 'GET /api/job', 'GET /api/history', 'GET /api/storage/retention',
    ...['settings', 'access', 'window/bind', 'capsule/visibility', 'sync-config', 'refresh',
      'test-connection', 'steer', 'cancel', 'thread', 'history/clear', 'history/pin', 'storage/retention'].map((path) => 'POST /api/' + path),
  ].sort());
  await routes.get('POST /api/history/clear')();
  assert.equal(calls[0].body, undefined);
  const thread = routes.get('POST /api/thread');
  for (const action of ['read', 'fork', 'compact', 'close']) {
    await thread({ action, threadId: 'x', cwd: '/untrusted', ignored: true });
    assert.deepEqual(JSON.parse(JSON.stringify(calls.at(-1).body)), { action, threadId: 'x' });
  }
  await assert.rejects(thread({ action: 'list', threadId: 'x' }), /Unsupported/);
  await assert.rejects(thread({ action: 'fork', threadId: ' ' }), /Unsupported/);
  assert.equal(calls.length, 5);
  coldStart = true;
  const mcp = readFileSync(join(PLUGIN_ROOT, 'mcp/server.mjs'), 'utf8').replace(/^import .+;\r?$/gm, '');
  const tool = runInNewContext(mcp + '\nhandleToolCall', { ...host, ...await import('../lib/paths.mjs') });
  t.mock.timers.enable({ apis: ['setTimeout'] });
  t.mock.method(globalThis, 'fetch', async (_url, { signal }) => new Promise((resolve, reject) => {
    // 19 s for initialization and 14 s for the live RPC are both within app-server limits.
    signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    setTimeout(() => resolve(Response.json({ ok: true })), 33_000);
  }));
  const requests = Promise.allSettled([
    tool('codex_models', { forceRefresh: true }), tool('codex_sessions', { action: 'read', threadId: 'x' }),
    ...['refresh', 'test-connection', 'sync-config', 'thread'].map((route) =>
      routes.get('POST /api/' + route)({ action: 'read', threadId: 'x' })),
  ]);
  await new Promise((ready) => setImmediate(ready));
  t.mock.timers.tick(33_000);
  for (const reply of await requests) assert.deepEqual(reply.value, { ok: true }, reply.reason?.message);
});

test('two welcome windows share identity only with their own Sidecar, including a draft written before CDP connects', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const targets = [];
    const views = ['A', 'B'].map((name) => {
      const panel = mountSidecarFixture(hub, '', { parent: {} });
      panel.window.location.search = '?project=p1';
      const capsule = createCapsuleWindow();
      const { window, document } = capsule.context;
      window.location = new URL('https://localhost:3111/?project=p1');
      const target = { wsUrl: name, get url() { return window.location.href; }, title: 'Antigravity' };
      targets.push(target);
      const all = document.querySelectorAll;
      document.querySelectorAll = (selector) => selector.startsWith('iframe[') ? [{ contentWindow: { postMessage(data) {
        panel.window.dispatchEvent(Object.assign(new Event('message'), { source: panel.window.parent, data }));
      } } }] : all(selector);
      injector._sessions.set(name, { wsUrl: name, close() {},
        readTarget: () => ({ conversationId: window.location.pathname.split('/c/')[1] || null, project: window.location.searchParams.get('project') }),
        evaluate: async (expr) => ({ result: { value: runInNewContext(expr, capsule.context) } }),
      });
      capsule.context.fetch = async (url, opts) => {
        const { pathname, searchParams } = new URL(url);
        return Response.json(await server.dispatchCapsuleApi(opts.headers['X-Bridge-Token'], opts.method,
          pathname, Object.fromEntries(searchParams), opts.body && JSON.parse(opts.body)));
      };
      return { panel, capsule, window };
    });
    const [a, b] = views;
    t.mock.method(injector, '_discoverTargets', async () => targets);
    const pill = (v) => v.capsule.byId('agy-codex-bridge-capsule');
    const click = (v, id) => v.panel.node(id).dispatchEvent(new Event('click'));
    const sync = async () => { await injector.syncNow(); await Promise.all(views.map((v) => v.panel.poll())); };
    try {
      await Promise.all(views.map((v) => v.panel.poll()));
      click(a, 'btn-toggle-codex');
      await a.panel.flush();
      const provisional = a.panel.requests[0].body.windowId;
      assert.match(provisional, /^panel-/);
      await sync();
      const ids = views.map((v) => v.window.__AGYCodexBridgeConfig.windowId);
      assert.notEqual(ids[0], ids[1]);
      for (const [i, v] of views.entries()) {
        const bind = v.panel.requests.find((r) => r.path === '/api/window/bind');
        assert.equal(bind.body.windowId, ids[i]);
        assert.notEqual(v.window.__AGYCodexBridgeConfig.token, server.token);
        assert.equal(pill(v).shadowRoot.getElementById('cap-switch').getAttribute('aria-checked'), String(i === 0));
      }
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), [ids[0]]);
      click(a, 'btn-toggle-capsule');
      await a.panel.flush();
      await sync();
      assert.equal(pill(a), null);
      assert.ok(pill(b));
      assert.deepEqual(a.panel.requests.at(-1), { path: '/api/capsule/visibility', body: { windowId: ids[0], capsuleVisible: false } });
      assert.equal(a.panel.node('capsule-toggle-label').textContent, '显示胶囊');
      assert.equal(b.panel.node('capsule-toggle-label').textContent, '隐藏胶囊');
      click(a, 'btn-toggle-capsule');
      await a.panel.flush();
      await sync();
      assert.ok(pill(a));
      assert.ok(pill(b));
      assert.equal(hub.store.getSettings().enableWindowOverlay, true);
      assert.equal(a.panel.requests.at(-1).body.windowId, ids[0]);
      assert.equal(hub.windowView(hub.observeWindow(ids[1])).windowCapsuleVisible, null);
      const newChat = async (v, cid) => {
        v.window.location.pathname = '/c/' + cid;
        v.panel.window.sidecar.conversationId = cid;
        await sync();
      };
      await newChat(b, 'B-chat');
      assert.equal(hub.getConversationAccess('B-chat').enabled, false);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), [ids[0]]);
      await newChat(a, 'A-chat');
      assert.equal(hub.getConversationAccess('A-chat').enabled, true);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      assert.deepEqual(views.map((v) => v.window.__AGYCodexBridgeConfig.windowId), ids);
    } finally { await injector.dispose(); await hub.shutdown(); }
  });
});

test('Sidecar remembers each conversation’s capsule visibility and edits defaults independently', async (t) => {
  await withTempDir(async (dir) => {
    const cid = 'conv-a';
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    hub.capsuleHealth = () => ({ injectable: true, reason: '控制器已验证' });
    hub.store.updateSettings({ capsuleDockMode: 'composer' });
    const { node, requests, flush, poll, showTab, window } = mountSidecarFixture(hub, cid);
    const toggle = node('btn-toggle-capsule');
    const clickToggle = () => toggle.dispatchEvent(new Event('click'));
    const assertToggle = (hidden) => {
      assert.equal(toggle.getAttribute('aria-label'), hidden ? '显示胶囊' : '隐藏胶囊');
      assert.equal(node('capsule-toggle-label').textContent, toggle.getAttribute('aria-label'));
      assert.equal(toggle.getAttribute('aria-pressed'), String(hidden));
      assert.equal(toggle.classList.contains('is-capsule-hidden'), hidden);
      if (window.sidecar.conversationId) {
        assert.equal(toggle.getAttribute('title'), hidden ? '当前对话窗口已隐藏悬浮胶囊，点击恢复显示' : '隐藏当前对话窗口的悬浮胶囊（不影响其他对话窗口）');
      }
      assert.equal(toggle.disabled, false);
    };
    const assertSelected = (id, value) => {
      const options = node('tab-content').innerHTML.match(new RegExp(`<select id="${id}"[^>]*>([\\s\\S]*?)</select>`))?.[1];
      assert.ok(options);
      assert.deepEqual(Array.from(options.matchAll(/<option value="(\w+)" selected>/g), (m) => m[1]), [value]);
      assert.equal(node(id).disabled, false);
    };
    const assertDefaults = (mode) => {
      assertSelected('set-dock', mode);
      assert.equal(node('set-default-capsule'), null);
      assert.equal(node('wb-model-sel'), null);
      assert.equal(node('btn-toggle-codex'), null);
    };
    const choose = async (id, value) => {
      const select = node(id);
      select.value = value;
      select.dispatchEvent(new Event('change'));
      assert.equal(toggle.disabled, true);
      await flush();
      assert.equal(node(id).value, value);
    };
    const navigate = async (id) => {
      window.sidecar.conversationId = id;
      await poll();
    };
    try {
      await flush();
      assertToggle(false);
      clickToggle();
      clickToggle();
      assert.equal(toggle.disabled, true);
      await flush();
      assert.deepEqual(requests, [{ path: '/api/settings', body: { conversationId: cid, conversationState: { capsuleVisible: false } } }]);
      assertToggle(true);
      assert.equal(node('toast-box').textContent, '当前对话窗口已隐藏悬浮胶囊（不影响其他窗口）');
      assert.equal(hub.store.getSettings().capsuleDockMode, 'composer');
      assert.equal(hub.store.getSettings().enableWindowOverlay, true);
      assert.equal(new BridgeStore(dir).getConversationState(cid).capsuleVisible, false);

      await showTab('settings');
      assertDefaults('composer');
      await navigate('conv-b');
      assertToggle(false);
      await navigate(cid);
      assertToggle(true);
      await navigate('conv-b');

      await choose('set-dock', 'sidebar');
      assert.deepEqual(requests.at(-1).body, { settings: { capsuleDockMode: 'sidebar', enableWindowOverlay: false } });
      assertDefaults('sidebar');
      assertToggle(true);
      assert.equal(hub.store.getSettings().capsuleDockMode, 'sidebar');
      await choose('set-dock', 'composer');
      assertDefaults('composer');
      assertToggle(false);
      await choose('set-dock', 'sidebar');
      assertToggle(true);
      clickToggle();
      await flush();
      assert.deepEqual(requests.at(-1).body, { conversationId: 'conv-b', conversationState: { capsuleVisible: true } });
      assertToggle(false);
      assertDefaults('sidebar');
      assert.equal(node('toast-box').textContent, '当前对话窗口已显示悬浮胶囊');

      hub.capsuleHealth = () => ({ injectable: false, reason: '未发现可注入的 AGY 主窗口' });
      await navigate('new-chat');
      assertToggle(true);
      await choose('set-dock', 'composer');
      assert.equal(node('toast-box').textContent, '已更新新对话的胶囊默认停靠位置，但暂未注入主窗口（未发现可注入的 AGY 主窗口）');
      assert.deepEqual(requests.at(-1).body, { settings: { capsuleDockMode: 'composer', enableWindowOverlay: true } });
      assertDefaults('composer');
      assertToggle(false);
      await navigate(cid);
      assertToggle(true);
      assertDefaults('composer');
      await navigate('conv-b');
      await choose('set-dock', 'sidebar');
      assertToggle(false);
      assertDefaults('sidebar');

      await navigate('');
      assertToggle(true);
      clickToggle();
      await flush();
      assert.deepEqual(requests.at(-1), { path: '/api/capsule/visibility', body: { windowId: 'fixture-window', capsuleVisible: true } });
      assert.equal(node('toast-box').textContent, '本窗口的欢迎页胶囊已显示，但暂未注入主窗口（未发现可注入的 AGY 主窗口）');
      assertDefaults('sidebar');
      assertToggle(false);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar top refresh is single-flight across polls and tabs, shows fresh state immediately and recovers from errors', async () => {
  const cid = 'quota-conversation';
  let snapshot = {
    settings: {}, conversationId: cid, models: [], quota: null,
    conversationActiveJobs: [], conversationHistory: [], activeJobs: [],
  };
  const fixture = createMarkupFixture();
  const node = fixture.getElementById;
  fixture.create('app');
  const document = { documentElement: fixture.create('html', 'html'), getElementById: node };
  const posts = [];
  const refreshReplies = [];
  const stateReplies = [];
  let holdState = false;
  const window = {
    parent: { __AGYCodexBridgeWindowId: 'quota-window' },
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId: cid,
      fetch(path, { method, body }) {
        if (method === 'POST') {
          posts.push({ path, method, body: JSON.parse(body) });
          return new Promise((resolve) => refreshReplies.push(resolve));
        }
        assert.match(path, /\/api\/state\?.*conversationId=quota-conversation/);
        if (holdState) return new Promise((resolve) => stateReplies.push(resolve));
        return Promise.resolve(Response.json(snapshot));
      },
    },
  };
  let poll;
  const source = panelSource();
  runInNewContext(source, {
    document, window, URL, URLSearchParams, performance,
    setTimeout: () => 0, clearTimeout() {},
    setInterval(fn, delay) { assert.equal(delay, 1600); poll = fn; },
  });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async () => { poll(); await settle(); };
  const showTab = (tab) => {
    const event = new Event('click');
    Object.defineProperty(event, 'target', { value: { closest: () => ({ getAttribute: () => tab }) } });
    node('tab-nav').dispatchEvent(event);
  };
  const click = (id) => node(id).dispatchEvent(new Event('click'));
  const refresh = node('btn-refresh-top');
  const assertButton = (busy) => {
    assert.equal(node('btn-refresh-top'), refresh);
    assert.equal(refresh.disabled, busy);
    assert.equal(refresh.getAttribute('aria-busy'), String(busy));
    assert.equal(refresh.getAttribute('aria-label'), '刷新状态与配额');
    assert.equal(node('wb-refresh-quota'), null);
    assert.equal(node('refresh-quota'), null);
  };
  const respond = async (body, status = 200) => {
    refreshReplies.shift()(Response.json(body, { status }));
    await settle();
  };
  const request = { path: '/api/refresh', method: 'POST', body: { conversationId: cid, windowId: 'quota-window' } };
  const emptyQuotaMessage = /暂无配额数据，可从顶栏刷新/;
  await settle();
  assertButton(false);
  click('btn-refresh-top');
  click('btn-refresh-top');
  assert.deepEqual(posts, [request]);
  assertButton(true);

  snapshot = { ...snapshot, configDefaults: { model: 'polled-model' } };
  await tick();
  assertButton(true);
  showTab('settings');
  assertButton(true);
  snapshot = { ...snapshot, quota: { planType: 'pro' } };
  await tick();
  assert.match(node('tab-content').innerHTML, emptyQuotaMessage);
  assertButton(true);
  click('btn-refresh-top');
  assert.deepEqual(posts, [request]);

  holdState = true;
  poll();
  const fresh = {
    quota: { primary: { remainingPercent: 84, windowHours: 5 } },
    models: [{ id: 'live-model', displayName: 'Live Model' }],
    configDefaults: { model: 'live-model', model_reasoning_effort: 'high' },
    effectiveDefaults: { model: 'scoped-model', reasoningEffort: 'max' },
    health: { connected: true },
  };
  await respond(fresh);
  assert.equal(stateReplies.length, 2);
  const assertFreshDisplay = () => {
    assert.match(node('tab-content').innerHTML, />剩 84%<\/span>/);
    assert.match(node('top-sub').textContent, /上次更新于 \d{2}:\d{2}:\d{2}/);
  };
  assertFreshDisplay();
  assertButton(true);
  stateReplies.shift()(Response.json(snapshot));
  await settle();
  assertFreshDisplay();
  snapshot = { ...snapshot, ...fresh };
  holdState = false;
  stateReplies.shift()(Response.json(snapshot));
  await settle();
  assertButton(false);
  assert.equal(node('toast-box').textContent, '已刷新模型、配额与连接状态');

  showTab('monitor');
  assert.match(node('mon-control-slot').innerHTML, /默认 \(live-model\)[\s\S]*>Live Model</);
  assert.match(node('mon-control-slot').innerHTML, /scoped-model \/ max/);
  assert.match(node('access-quota').innerHTML, />5h 84%</);
  showTab('settings');
  click('btn-refresh-top');
  click('btn-refresh-top');
  assert.deepEqual(posts, [request, request]);
  assertButton(true);
  await respond({ error: 'app-server disconnected' }, 500);
  assertFreshDisplay();
  assertButton(false);
  assert.equal(node('toast-box').textContent, '刷新失败: app-server disconnected');

  click('btn-refresh-top');
  click('btn-refresh-top');
  assert.deepEqual(posts, [request, request, request]);
  assertButton(true);
  snapshot = { ...snapshot, quota: { secondary: { remainingPercent: 52, windowHours: 168 } } };
  await respond({ quota: snapshot.quota });
  assertButton(false);
  assert.match(node('tab-content').innerHTML, /7 天周额度[\s\S]*剩 52%/);
  showTab('monitor');
  assert.match(node('access-quota').innerHTML, />周 52%</);
  assert.equal(node('toast-box').textContent, '已刷新模型、配额与连接状态');
});

test('Sidecar starts polling with a pending workspace lookup and picks up a late host conversation ID', async () => {
  const root = { addEventListener() {} };
  const document = { documentElement: { setAttribute() {} }, getElementById: (id) => id === 'app' ? root : null };
  const requests = [];
  const window = Object.assign(new EventTarget(), {
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId: '',
      getWorkspaceUris: () => new Promise(() => {}),
      fetch: async (path) => {
        const qs = new URL(path, window.location).searchParams;
        const conversationId = qs.get('conversationId');
        requests.push(conversationId);
        return { ok: true, json: async () => ({ conversationId }) };
      },
    },
  });
  let poll;
  const source = panelSource();
  runInNewContext(source, { document, window, URL, URLSearchParams, setInterval: (cb) => { poll = cb; } });
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(requests, [null]);
  assertInlineBlossom(root.innerHTML, 'brand-logo');
  window.sidecar.conversationId = ' convA ';
  poll();
  await new Promise((r) => setImmediate(r));
  window.sidecar.conversationId = 'convB';
  poll();
  await new Promise((r) => setImmediate(r));
  window.location.search = '?conversationId=from-query';
  poll();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(requests, [null, 'convA', 'convB', 'from-query']);
});

test('Sidecar saves on-demand presets from Monitor and shows actual parameters for running tasks', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const write = t.mock.method(hub.client, 'writeConfigEdits', async () => {});
    hub._modelsCache = [astraModel, { id: 'fixed-model', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium' }];
    hub._configDefaults = { model: 'toml-model', model_reasoning_effort: 'high' };
    const conversationId = 'smart-panel';
    await hub.updateConversationState(conversationId, { enabled: true, model: 'fixed-model', reasoningEffort: 'medium', sandbox: 'read-only', uiLockOverride: false });
    const panel = mountSidecarFixture(hub, conversationId);
    const { node } = panel;
    const modelLabel = '按需分配';
    const effortLabel = '按需分配（最高 max）';
    const control = () => node('mon-control-slot').innerHTML;
    const choose = async (id, value) => {
      const field = node(id);
      field.value = value;
      field.dispatchEvent(new Event('change'));
      await panel.flush();
    };
    const checkOptions = (html, id, label, selected) => {
      const select = new RegExp(`<select id="${id}">([\\s\\S]*?)<\/select>`).exec(html)?.[1];
      assert.ok(select, `Missing select ${id}`);
      const options = [...select.matchAll(/<option value="([^"]*)"([^>]*)>([^<]*)<\/option>/g)];
      assert.equal(options[0][1], '');
      assert.equal(options[1][1], 'agent');
      assert.equal(options[1][2].includes('selected'), selected);
      assert.equal(options[1][3], label);
      assert.equal(options.filter((option) => option[1] === 'agent').length, 1);
      return options.map((option) => option[1]);
    };
    try {
      await panel.flush();
      checkOptions(control(), 'wb-model-sel', modelLabel, false);
      assert.deepEqual(checkOptions(control(), 'wb-effort-sel', effortLabel, false), ['', 'agent', 'low', 'medium']);
      await choose('wb-model-sel', astraModel.id);
      assert.deepEqual(checkOptions(control(), 'wb-effort-sel', effortLabel, false), ['', 'agent', ...astraModel.supportedReasoningEfforts]);
      await choose('wb-effort-sel', 'persistent');
      assert.equal(hub.store.getConversationState(conversationId).reasoningEffort, 'persistent');
      await choose('wb-model-sel', 'fixed-model');
      assert.deepEqual(checkOptions(control(), 'wb-effort-sel', effortLabel, false), ['', 'agent', 'low', 'medium']);
      assert.match(control(), /value="medium" selected/);
      await choose('wb-effort-sel', 'medium');
      await choose('wb-model-sel', AGENT_AUTO);
      checkOptions(control(), 'wb-model-sel', modelLabel, true);
      assert.deepEqual(checkOptions(control(), 'wb-effort-sel', effortLabel, false), ['', 'agent', ...REASONING_EFFORTS]);
      assert.match(control(), /当前生效：<strong>按需分配 \/ medium<\/strong>/);
      await choose('wb-effort-sel', AGENT_AUTO);
      checkOptions(control(), 'wb-effort-sel', effortLabel, true);
      assert.match(control(), /当前生效：<strong>按需分配 \/ 按需分配 \(≤max\)<\/strong>/);

      node('wb-set-default').dispatchEvent(new Event('click'));
      await panel.flush();
      const defaults = hub.store.getSettings();
      assert.equal(defaults.defaultModel, AGENT_AUTO);
      assert.equal(defaults.defaultReasoningEffort, AGENT_AUTO);
      assert.equal(defaults.defaultSandbox, 'read-only');
      assert.equal(defaults.defaultUiLockOverride, false);
      node('wb-sync-toml').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.equal(node('toast-box').textContent, '按需分配模式仅保存在插件内，无需写入 config.toml');
      assert.equal(write.mock.callCount(), 0);

      await choose('wb-model-sel', '');
      await choose('wb-effort-sel', '');
      assert.match(control(), /默认 \(按需分配\)/);
      assert.match(control(), /默认 \(按需分配 \(≤max\)\)/);
      hub.store.createJob({ jobId: 'smart-job', conversationId, model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
      await panel.poll();
      assert.equal(node('live-phase').textContent, '准备中');
      assert.match(node('mon-inspector-slot').innerHTML, /<strong>gpt-6\.2-sol · medium<\/strong>/);
      await panel.showTab('history');
      assert.match(node('hist-list-slot').innerHTML, /class="badge">按需分配 · 按需分配 \(≤max\)<\/span>/);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Capsule arms and cancels welcome drafts and hands off only to a new SPA conversation', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const bridge = new HttpBridgeServer({ hub });
    const fixture = createCapsuleWindow();
    const { context, byId, load } = fixture;
    const { window, document } = context;
    window.__AGYCodexBridgeConfig = { port: 12345 };
    const requests = [];
    const frameMessages = [];
    let failure = false;
    let releaseClaim;
    let sidebarLookups = 0;
    const querySelector = document.querySelector;
    const querySelectorAll = document.querySelectorAll;
    document.querySelector = (selector) => {
      if (selector === '[data-testid="toggle-aux-sidebar"]') sidebarLookups++;
      return querySelector(selector);
    };
    document.querySelectorAll = (selector) => selector.startsWith('iframe[')
      ? [{ contentWindow: { postMessage: (message) => frameMessages.push(message) } }]
      : querySelectorAll(selector);
    context.fetch = async (url, { method, body }) => {
      const path = new URL(url).pathname;
      const data = JSON.parse(body);
      requests.push({ path, body: data });
      if (failure) return Response.json({ error: 'Draft write failed' }, { status: 500 });
      if (data.claimPendingNew) await new Promise((resolve) => { releaseClaim = resolve; });
      return Response.json(await bridge.dispatchApi(method, path, {}, data));
    };
    const navigate = (pathname, search = '') => {
      window.location.pathname = pathname;
      window.location.search = search;
      window.navigation.dispatchEvent(new Event('currententrychange'));
    };
    const button = () => byId('agy-codex-bridge-capsule').shadowRoot.getElementById('cap-switch');
    const isOn = () => button().getAttribute('aria-checked') === 'true';
    const click = () => button().dispatchEvent(new Event('click'));
    const flush = () => new Promise((resolve) => setImmediate(resolve));
    hub.store.updateConversationState('old-1', {}, Date.now() - 10_000);
    navigate('/');
    const overlay = load();
    try {
      const before = await hub.getState();
      overlay.updateState(structuredClone(before));
      const windowId = 'fixture-window';
      for (const search of ['', '?project=p1']) {
        const scope = search ? { windowId, project: 'p1' } : { windowId };
        navigate('/', search);
        assert.equal(isOn(), false);
        click();
        assert.equal(isOn(), true);
        assert.equal(button().disabled, true);
        await flush();
        assert.match(button().getAttribute('title'), /发送首条消息后自动生效/);
        assert.equal(hub.getPendingNewAccessMap()[windowId].enabled, true);
        assert.deepEqual(requests.at(-1), { path: '/api/access', body: { pendingNewConversation: true, enabled: true, ...scope } });
        overlay.updateState(structuredClone(before));
        assert.equal(isOn(), true, 'an older snapshot cannot erase the acknowledgement');
        click();
        assert.equal(isOn(), false);
        await flush();
        assert.deepEqual(hub.getPendingNewAccessMap(), {});
        assert.deepEqual(requests.at(-1).body, { pendingNewConversation: true, enabled: false, ...scope });
      }

      failure = true;
      click();
      assert.equal(isOn(), true);
      await flush();
      assert.equal(isOn(), false);
      assert.match(button().getAttribute('title'), /Draft write failed/);
      failure = false;
      click();
      await flush();
      navigate('/c/old-1');
      assert.equal(isOn(), false);
      assert.equal(requests.some(({ body }) => body.claimPendingNew), false);
      navigate('/', '?project=p1');
      assert.equal(isOn(), true);
      navigate('/c/new-1');
      assert.equal(isOn(), true);
      assert.deepEqual(requests.at(-1).body, { conversationId: 'new-1', claimPendingNew: true, windowId });
      overlay.updateState(await hub.getState({ conversationId: 'new-1' }));
      assert.equal(isOn(), true, 'a metadata-only snapshot cannot interrupt the optimistic handoff');
      releaseClaim();
      await flush();
      assert.equal(isOn(), true);
      assert.equal(button().disabled, false);
      navigate('/', '?project=p1');
      assert.equal(isOn(), false);
      navigate('/c/new-2');
      assert.equal(isOn(), false);
      assert.equal(hub.store.getSettings().defaultCodexEnabled, false);
      assert.equal(sidebarLookups, 0);
      assert.ok(frameMessages.includes('agy-codex-bridge:access-changed'));
    } finally {
      releaseClaim?.();
      overlay.dispose();
      await hub.shutdown();
    }
  });
});

test('Sidecar access fallback uses HTTP status and rejected global settings restore the saved controls', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const panel = mountSidecarFixture(hub, 'older-sidecar');
    const originalFetch = panel.window.sidecar.fetch;
    let accessStatus = 404;
    panel.window.sidecar.fetch = async (path, opts) => {
      if (path !== '/api/access') return originalFetch(path, opts);
      if (!accessStatus) throw new Error('Sidecar HTTP 404');
      return Response.json({ error: accessStatus === 404 ? 'Route not registered' : 'backend error 4042' }, { status: accessStatus });
    };
    try {
      await panel.flush();
      const changeAccess = async () => { panel.node('btn-toggle-codex').dispatchEvent(new Event('click')); await panel.flush(); };
      await changeAccess();
      assert.equal(hub.store.getConversationState('older-sidecar').enabled, true);
      accessStatus = 500;
      await changeAccess();
      assert.equal(hub.store.getConversationState('older-sidecar').enabled, true);
      assert.match(panel.node('toast-box').textContent, /backend error 4042/);
      accessStatus = 0;
      await changeAccess();
      assert.equal(hub.store.getConversationState('older-sidecar').enabled, false);
      await panel.showTab('settings');
      t.mock.method(hub, 'updateSettings', async () => { throw new Error('occupied settings file'); });
      const sync = panel.node('set-autosync');
      sync.checked = true;
      sync.dispatchEvent(new Event('change'));
      await panel.flush();
      assert.equal(panel.node('set-autosync').checked, false);
      assert.match(panel.node('toast-box').textContent, /occupied settings file/);
      const access = panel.node('set-default-codex');
      access.value = 'true';
      access.dispatchEvent(new Event('change'));
      await panel.flush();
      assert.equal(panel.node('set-default-codex').value, 'false');
    } finally { await hub.shutdown(); }
  });
});

test('Sidecar keeps the access switch scoped and offers only global controls in Settings', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const panel = mountSidecarFixture(hub, '');
    const { node } = panel;
    try {
      await panel.flush();
      assert.equal(node('btn-toggle-codex').disabled, false);
      assert.equal(node('access-id').textContent, '新建对话');
      assert.equal(node('access-paused').hidden, false);
      assert.equal(node('wb-model-sel'), null);
      await panel.showTab('settings');
      const settings = node('tab-content');
      assert.deepEqual(settings.querySelectorAll('.card-title').map((el) => el.textContent.split(' (')[0]), [
        '新对话默认行为', 'Codex 官方配额', '界面与超时参数', '任务详情保留', '活跃持久化线程',
      ]);
      assert.deepEqual(settings.querySelector('.card').querySelectorAll('[id]').map((el) => el.id),
        ['set-default-codex', 'set-dock', 'set-autosync']);
      assert.doesNotMatch(settings.innerHTML, /id="(?:set-default-(?:model|effort|sandbox|lock)|set-sync-toml)"/);
      assert.match(settings.innerHTML, /监控.*设为默认/);
      const sync = node('set-autosync');
      sync.checked = true;
      sync.dispatchEvent(new Event('change'));
      await panel.flush();
      assert.equal(hub.store.getSettings().syncToConfigToml, true);

      await panel.showTab('monitor');
      panel.window.location.search = '?project=p1';
      await panel.poll();
      const toggle = node('btn-toggle-codex');
      assert.equal(toggle.getAttribute('aria-checked'), 'false');
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, windowId: 'fixture-window', project: 'p1' });
      const invalidate = async () => {
        panel.window.dispatchEvent(Object.assign(new Event('message'), {
          source: panel.window.parent, data: 'agy-codex-bridge:access-changed',
        }));
        await panel.flush();
      };
      await invalidate();
      assert.equal(toggle.getAttribute('aria-checked'), 'true');
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, windowId: 'fixture-window', project: 'p1' });
      await invalidate();
      assert.equal(toggle.getAttribute('aria-checked'), 'false');
      toggle.focus();
      toggle.dispatchEvent(new Event('click'));
      toggle.dispatchEvent(new Event('click'));
      assert.equal(toggle.disabled, true);
      await panel.flush();
      assert.equal(toggle.disabled, false);
      assert.equal(toggle.getAttribute('aria-checked'), 'true');
      assert.match(node('toast-box').textContent, /新建对话已预开启 Codex/);
      assert.equal(hub.store.getSettings().defaultCodexEnabled, false);

      panel.window.location.search = '';
      panel.window.sidecar.conversationId = '12345678-window-a';
      await panel.poll();
      assert.equal(node('access-id').textContent, '#12345678');
      assert.equal(toggle.getAttribute('role'), 'switch');
      assert.equal(node('btn-toggle-codex'), toggle);
      assert.equal(toggle.getAttribute('aria-checked'), 'true');
      assert.equal(toggle.disabled, false);
      assert.equal(node('access-paused').hidden, true);
      assert.deepEqual(panel.requests.filter((r) => r.path === '/api/access'), [
        { path: '/api/access', body: { pendingNewConversation: true, enabled: true, windowId: 'fixture-window', project: 'p1' } },
        { path: '/api/access', body: { conversationId: '12345678-window-a', claimPendingNew: true, windowId: 'fixture-window' } },
      ]);
      assert.equal(hub.store.getConversationState('12345678-window-a').enabled, true);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});

      panel.window.sidecar.conversationId = '';
      await panel.poll();
      panel.window.sidecar.conversationId = '87654321-window-b';
      await panel.poll();
      assert.equal(node('access-id').textContent, '#87654321');
      assert.equal(toggle.getAttribute('aria-checked'), 'false');
      assert.equal(node('access-paused').hidden, false);
      await panel.showTab('settings');
      assert.doesNotMatch(settings.innerHTML, /id="(?:set-default-(?:model|effort|sandbox|lock)|set-sync-toml)"/);
      const access = node('set-default-codex');
      access.value = 'true';
      access.dispatchEvent(new Event('change'));
      await panel.flush();
      assert.equal(hub.store.getSettings().defaultCodexEnabled, true);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar sets effective defaults without freezing inherited conversation settings', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const conversationId = 'defaults-panel';
    hub._configDefaults = { model: 'initial-model', model_reasoning_effort: 'medium' };
    const panel = mountSidecarFixture(hub, conversationId);
    try {
      await panel.flush();
      hub._configDefaults = { model: 'refreshed-model', model_reasoning_effort: 'high' };
      panel.node('wb-set-default').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.requests, [{
        path: '/api/settings', body: { conversationId, conversationState: {}, setAsDefault: true },
      }]);
      const settings = hub.store.getSettings();
      assert.equal(settings.defaultModel, 'refreshed-model');
      assert.equal(settings.defaultReasoningEffort, 'high');
      const saved = hub.store.getConversationState(conversationId);
      assert.equal(saved.model, null);
      assert.equal(saved.reasoningEffort, null);
      assert.equal(saved.sandbox, null);
      assert.equal(saved.uiLockOverride, null);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar retains timeout drafts after blur and applies them only when saved', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    let pid = 10;
    Object.defineProperty(hub.client, 'diagnostics', { get: () => ({ connected: true, pid }) });
    const panel = mountSidecarFixture(hub, 'timeout-panel');
    const { node } = panel;
    try {
      await panel.flush();
      await panel.showTab('settings');
      const input = node('set-idle');
      input.focus();
      input.value = '137';
      input.dispatchEvent(new Event('input'));
      assert.equal(node('timeout-dirty-hint').hidden, false);
      input.blur();

      pid = 11;
      await panel.poll();
      assert.notEqual(node('set-idle'), input);
      assert.equal(node('set-idle').value, '137');
      assert.equal(node('timeout-dirty-hint').hidden, false);
      assert.equal(hub.store.getSettings().idleTimeoutSec, 600);
      assert.deepEqual(panel.requests, []);

      node('set-save-timeouts').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.requests, [{
        path: '/api/settings', body: { settings: { defaultWaitSec: 90, idleTimeoutSec: 137, maxRuntimeSec: 0 } },
      }]);
      assert.equal(hub.store.getSettings().idleTimeoutSec, 137);
      assert.equal(node('set-idle').value, '137');
      assert.equal(node('timeout-dirty-hint').hidden, true);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar Enter sends Steer, skips IME composition, and keeps a failed draft', async (t) => {
  await withSpeedJob(t, async ({ conversationId, hub, jobId }) => {
    const panel = mountSidecarFixture(hub, conversationId);
    const { node } = panel;
    const instruction = '请先检查回归用例';
    const steerSteps = () => hub.store.getJob(jobId).steps.filter((step) => step.kind === 'steer');
    const rpc = t.mock.method(hub.client, 'steerTurn', async () => { throw new Error('fixture steer not delivered'); });
    function enter(options = {}) {
      const event = new Event('keydown', { cancelable: true });
      Object.assign(event, { key: 'Enter', ...options });
      node('wb-steer-input').dispatchEvent(event);
      return event.defaultPrevented;
    }
    await panel.flush();
    const draft = node('wb-steer-input');
    draft.focus();
    draft.value = instruction;
    draft.dispatchEvent(new Event('input'));

    assert.equal(enter({ isComposing: true }), false);
    assert.equal(enter({ keyCode: 229 }), false);
    assert.equal(enter({ shiftKey: true }), false);
    assert.deepEqual(panel.requests, []);
    assert.equal(enter(), true);
    await panel.flush();
    assert.deepEqual(panel.requests, [{ path: '/api/steer', body: { jobId, steer: instruction } }]);
    assert.equal(node('wb-steer-input').value, instruction);
    assert.equal(node('wb-steer-send').disabled, false);
    assert.match(node('toast-box').textContent, /纠偏失败.*fixture steer not delivered/);
    assert.deepEqual(steerSteps(), []);

    rpc.mock.mockImplementation(async () => ({}));
    const wait = t.mock.method(hub, '_waitForJobOrTimeout', async (id) => hub._buildJobToolResult(hub.store.getJob(id)));
    try {
      assert.equal(enter(), true);
      await panel.flush();
      assert.equal(panel.requests.length, 2);
      assert.equal(node('wb-steer-input').value, '');
      assert.deepEqual(steerSteps().map((step) => step.detail), [instruction]);
      assert.match(node('toast-box').textContent, /已注入/);
    } finally {
      wait.mock.restore();
    }
  });
});

test('a slow steer acknowledgement preserves newer text across task switches and leaves the visible job controls alone', async (t) => {
  await withSpeedJob(t, async ({ conversationId, hub, jobId }) => {
    hub.store.createJob({ jobId: 'other-job', conversationId, prompt: 'Other job' });
    const panel = mountSidecarFixture(hub, conversationId);
    const { node } = panel;
    const gate = deferred();
    const rpc = t.mock.method(hub.client, 'steerTurn', () => gate.promise);
    const select = async (id) => {
      const list = node('mon-active-slot');
      const card = list.querySelectorAll('[data-pick-job]').find((n) => n.getAttribute('data-pick-job') === id);
      assert.ok(card);
      const event = new Event('click');
      Object.defineProperty(event, 'target', { value: { closest: (s) => s === '[data-pick-job]' ? card : null } });
      list.dispatchEvent(event);
      await panel.flush();
    };
    const type = (value) => {
      node('wb-steer-input').value = value;
      node('wb-steer-input').dispatchEvent(new Event('input'));
    };
    await panel.poll();
    await select(jobId);
    type('first');
    node('wb-steer-send').dispatchEvent(new Event('click'));
    type('第二条纠偏\n保留换行和 & 符号');
    await select('other-job');
    type('other draft');
    gate.resolve({});
    await panel.flush();
    assert.equal(node('wb-steer-input').value, 'other draft');
    await select(jobId);
    assert.equal(node('wb-steer-input').value, '第二条纠偏\n保留换行和 & 符号');
    assert.equal(node('wb-steer-send').disabled, false);
    rpc.mock.resetCalls();
    node('wb-steer-send').dispatchEvent(new Event('click'));
    await panel.flush();
    assert.equal(rpc.mock.calls[0].arguments[0].input[0].text, '第二条纠偏\n保留换行和 & 符号');
    assert.equal(node('wb-steer-input').value, '');
    await select('other-job');
    assert.equal(node('wb-steer-input').value, 'other draft');
  });
});

test('Sidecar requires history confirmation and reports the actual scoped clear count', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const conversationId = 'history-a';
    hub.upsertConversationMeta(conversationId, { title: 'Alpha review' });
    for (const [jobId, cid, prompt] of [
      ['match', conversationId, 'visible subject'], ['hidden-by-filter', conversationId, 'unrelated subject'],
      ['another-chat', 'history-b', 'another conversation'],
    ]) {
      hub.store.createJob({ jobId, conversationId: cid, prompt, cwd: dir });
      hub.store.finishJob(jobId, { status: 'completed' });
    }
    hub.store.createJob({ jobId: 'still-running', conversationId, prompt: 'ongoing task', cwd: dir });
    const panel = mountSidecarFixture(hub, conversationId, { nativeDialog: true });
    const { node } = panel;
    const open = (id) => {
      node(id).dispatchEvent(new Event('click'));
      const dialog = node('fixture-dialog');
      assert.equal(dialog.open, true);
      return dialog;
    };
    try {
      await panel.flush();
      await panel.showTab('history');
      node('hist-search').value = 'visible';
      node('hist-search').dispatchEvent(new Event('input'));
      await panel.tick(220);
      assert.match(node('hist-list-slot').innerHTML, /data-hist-id="match"/);
      assert.doesNotMatch(node('hist-list-slot').innerHTML, /data-hist-id="hidden-by-filter"/);

      const dialog = open('btn-clear-conv');
      assert.match(dialog.innerHTML, /Alpha review[\s\S]*当前筛选显示 1 条归档记录/);
      assert.deepEqual(panel.requests, []);
      dialog.querySelector('[data-confirm-cancel]').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.equal(node('fixture-dialog'), null);
      assert.deepEqual(panel.requests, []);
      assert.equal(hub.store.listConversationHistory(conversationId).length, 2);

      open('btn-clear-conv').querySelector('[data-confirm-ok]').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.requests, [{ path: '/api/history/clear', body: { conversationId, scope: 'conversation' } }]);
      assert.match(node('toast-box').textContent, /已清理 2 条调用记录/);
      assert.equal(hub.store.getJob('hidden-by-filter'), null);
      assert.equal(hub.store.getJob('another-chat').status, 'completed');

      open('btn-clear-hist').querySelector('[data-confirm-ok]').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.requests.at(-1), { path: '/api/history/clear', body: { scope: 'all' } });
      assert.match(node('toast-box').textContent, /已清理 1 条调用记录/);
      assert.equal(hub.store.getJob('another-chat'), null);
      assert.equal(hub.store.getJob('still-running').status, 'running');
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar preserves a partial reply, renders per-file Diff and copies escaped Markdown code', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const conversationId = 'review-panel';
    const jobId = 'partial-reply';
    const code = 'const raw = "<fixture>&";\nconst partial = "' + String.fromCharCode(0xd800) + '";';
    const reply = ['## 阶段摘要', '', '**部分结果** <fixture-text>', '', '```js', code, '```', ''].join('\n');
    const diff = [
      'diff --git a/src/first file.txt b/src/first file.txt', '--- a/src/first file.txt', '+++ b/src/first file.txt',
      '@@ -1,2 +1,2 @@', '-old <entry>', '---old source', '+new <entry>', '+++ b/not-a-file',
      'diff --git a/src/second.txt b/src/second.txt', '--- a/src/second.txt', '+++ b/src/second.txt',
      '@@ -1 +1 @@', '-before', '+after', '',
    ].join('\n');
    hub.store.createJob({ jobId, conversationId, cwd: dir, prompt: 'Review fixture changes' });
    hub.store.appendLiveDelta(jobId, 'liveText', reply);
    const panel = mountSidecarFixture(hub, conversationId);
    const { node } = panel;
    const inspector = () => node('mon-inspector-slot');
    try {
      await panel.flush();
      assert.match(inspector().innerHTML, /<h2>阶段摘要<\/h2>/);
      assert.match(inspector().innerHTML, /data-live-dur=/);
      assert.doesNotMatch(inspector().innerHTML, /job-error-banner/);

      hub.store.finishJob(jobId, { status: 'failed', error: 'Fixture interrupted <fixture-error>', diffText: diff, diffSource: 'turn' });
      await panel.poll();
      assert.doesNotMatch(inspector().innerHTML, /class="diff-file"/);
      node('diff-preview-toggle').dispatchEvent(new Event('click'));
      const html = inspector().innerHTML;
      assert.match(html, /class="job-error-banner" role="alert"[\s\S]*Fixture interrupted &lt;fixture-error&gt;/);
      assert.match(html, /<strong>部分结果<\/strong> &lt;fixture-text&gt;/);
      assert.match(html, /&lt;fixture&gt;&amp;/);
      assert.doesNotMatch(html, /<fixture(?:>|-text>|-error>)|data-live-dur=/);
      assert.equal((html.match(/class="diff-file"/g) || []).length, 2);
      assert.match(html, /<strong title="src\/first file.txt">/);
      assert.match(html, /<strong title="src\/second.txt">/);
      assert.doesNotMatch(html, /class="diff-body/);
      inspector().querySelector('[data-diff-file]').dispatchEvent(new Event('click'));
      assert.match(inspector().innerHTML, /class="diff-line diff-add">\+new &lt;entry&gt;/);
      assert.match(inspector().innerHTML, /class="diff-line diff-add">\+\+\+ b\/not-a-file/);
      assert.match(inspector().innerHTML, /class="diff-line diff-del">---old source/);

      inspector().querySelector('.md-copy-code').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.copied, [code]);
      inspector().querySelectorAll('[data-diff-file]')[1].dispatchEvent(new Event('click'));
      inspector().querySelector('[data-copy-diff-index]').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.equal(panel.copied[1], diff.slice(diff.indexOf('diff --git a/src/second.txt')));

      node('btn-reply-view').dispatchEvent(new Event('click'));
      assert.equal(node('btn-reply-view').getAttribute('aria-pressed'), 'true');
      assert.match(inspector().innerHTML, /## 阶段摘要[\s\S]*```js/);
      assert.doesNotMatch(inspector().innerHTML, /<h2>|class="btn md-copy-code"|<fixture-text>/);
      node('btn-reply-view').dispatchEvent(new Event('click'));
      assert.match(inspector().innerHTML, /<h2>阶段摘要<\/h2>/);
    } finally {
      await hub.shutdown();
    }
  });
});

test('Sidecar inspector updates live speed and cache usage and shows archived generation speed', async () => {
  const conversationId = 'speed-panel';
  const job = {
    jobId: 'speed-job', conversationId, status: 'running', phase: 'thinking',
    durationMs: 2500, updatedAt: '2026-01-01T00:00:02.500Z', model: 'fixture-model',
    tokenUsage: { inputTokens: 144059, cachedInputTokens: 142464, outputTokens: 42, reasoningOutputTokens: 10 },
  };
  const otherJob = { ...job, jobId: 'another-job', speed: { currentTps: 9.5 } };
  let record = job;
  let detail = job;
  const fixture = createMarkupFixture();
  const getElementById = fixture.getElementById;
  fixture.create('app');
  const document = { documentElement: fixture.create('html', 'html'), getElementById };
  const window = {
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId,
      fetch: async (path) => {
        if (path.startsWith('/api/job?')) return Response.json({ job: detail });
        const activeJobs = record.status === 'running' ? [record, otherJob] : [];
        return Response.json({
          conversationId, activeJobs, conversationActiveJobs: activeJobs,
          conversationHistory: activeJobs.length ? [] : [record],
        });
      },
    },
  };
  let poll;
  const source = panelSource();
  runInNewContext(source, { document, window, URL, URLSearchParams, performance, setInterval: (fn) => { poll = fn; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async () => { poll(); await settle(); };
  const inspector = () => getElementById('mon-inspector-slot').innerHTML.replace(/<span class="speed-unit">(tok\/s)<\/span>/g, '$1');
  const activeList = () => getElementById('mon-active-slot').innerHTML;
  await settle();

  const head = inspector().split('工作目录')[0];
  assert.match(head, /class="card-head inspector-head">\s*<div class="inspector-head-main">\s*<div class="row">/);
  assert.match(head, /id="btn-copy-prompt"[\s\S]*id="btn-copy-reply"[\s\S]*class="inspector-speed is-live"/);
  assert.ok(getElementById('btn-job-cancel'));
  assert.doesNotMatch(head, /btn-inspector-(top|bottom)/);
  assert.match(inspector(), /class="speed-main">测速中…<\/div>\s*<div class="speed-sub">等待首轮推理返回/);
  assert.match(activeList(), /data-phase="thinking">思考推理中 · <span[^>]+>2\.5s<\/span> · 9\.5 tok\/s/);
  assert.match(inspector(), /Tokens: 输入 144059\s+<span title="缓存命中 142464 \/ 144059">\(缓存 98\.9%\)<\/span>\s+\/ 输出 42 \(思考 10\)/);

  // Only the usage summary changes. The fetched detail still has the original counts.
  for (const [inputTokens, cachedInputTokens, percent] of [[300, 240, 80], [0, 240, 0], [300, 400, 100], [300, -1, 0]]) {
    record = { ...job, tokenUsage: { ...job.tokenUsage, inputTokens, cachedInputTokens } };
    await tick();
    const cache = `<span title="缓存命中 ${cachedInputTokens} / ${inputTokens}">(缓存 ${inputTokens ? percent + '%' : '暂无'})</span>`;
    assert.ok(inspector().includes(cache), `Expected ${cache} in the inspector`);
  }

  record = { ...job, phase: 'running_command' };
  await tick();
  assert.match(inspector(), /class="speed-main">命令执行中/);

  const streaming = { streamTps: 23.4, ttftMs: 350, samples: 0, estimated: true };
  record = { ...job, phase: 'responding', speed: streaming };
  await tick();
  assert.match(inspector(), /class="speed-main">23\.4 tok\/s<\/div>\s*<div class="speed-sub">实时估算 · 首响 0\.3s/);
  assert.match(activeList(), /data-phase="responding">生成回复中 · <span[^>]+>2\.5s<\/span> · 23\.4 tok\/s/);

  const exact = {
    currentTps: 40, avgTps: 35.5, peakTps: 40, streamTps: null, ttftMs: 350,
    llmDurationMs: 4000, outputTokens: 142, samples: 2, estimated: false,
  };
  record = detail = { ...job, phase: 'responding', updatedAt: '2026-01-01T00:00:03Z',
    speed: { ...exact, streamTps: 48, estimated: true } };
  await tick();
  assert.match(inspector(), /class="speed-main">48\.0 tok\/s<\/div>\s*<div class="speed-sub">实时估算 · 均速 35\.5 · 峰值 40\.0/);
  assert.match(activeList(), /data-phase="responding">生成回复中 · <span[^>]+>2\.5s<\/span> · 48\.0 tok\/s/);

  record = { ...record, speed: exact };
  await tick();
  assert.match(activeList(), /data-phase="responding">生成回复中 · <span[^>]+>2\.5s<\/span> · 40\.0 tok\/s/);
  assert.match(inspector(), /class="speed-main">40\.0 tok\/s/);
  assert.doesNotMatch(inspector(), /实时估算/);

  record = { ...record, phase: 'running_command' };
  await tick();
  assert.match(inspector(), /class="speed-main">40\.0 tok\/s<\/div>\s*<div class="speed-sub">上轮实测 · 命令执行中/);
  assert.match(activeList(), /data-phase="running_command">[^<]+<span[^>]+>2\.5s<\/span> · 40\.0 tok\/s/);

  for (const avgTps of [20, 25]) {
    record = { ...record, speed: { streamTps: -1, currentTps: 0, avgTps } };
    await tick();
    assert.ok(activeList().includes(avgTps + '.0 tok/s'));
    assert.ok(inspector().includes(avgTps + '.0 tok/s'));
    assert.match(inspector(), /均速 · 命令执行中/);
  }
  record = { ...record, speed: { ...exact, streamTps: 48, estimated: true } };
  await tick();
  assert.match(activeList(), /48\.0 tok\/s/);
  assert.match(inspector(), /48\.0 tok\/s[\s\S]*实时估算/);

  for (const status of ['completed', 'cancelled', 'failed']) {
    record = detail = { ...record, status, phase: status };
    await tick();
    assert.match(inspector(), /class="inspector-speed" title="输出 142 tok · 推理耗时 4\.0s · 首响 0\.3s"/);
    assert.match(inspector(), /class="speed-main">35\.5 tok\/s<\/div>\s*<div class="speed-sub">均速 · 峰值 40\.0 tok\/s/);
    assert.doesNotMatch(inspector(), /id="btn-job-cancel"/);
  }

  record = {
    ...job, jobId: 'legacy-job', status: 'completed', phase: 'completed',
    finishedAt: '2026-01-01T00:00:10Z', durationMs: 10000, tokenUsage: { outputTokens: 120 },
  };
  detail = { ...record, steps: [
    { kind: 'mcpToolCall', ts: '2026-01-01T00:00:08Z' },
    { kind: 'command', ts: '2026-01-01T00:00:05Z' },
    { kind: 'message', ts: '2026-01-01T00:00:09.700Z' },
  ] };
  await tick();
  assert.match(inspector(), /class="speed-main">60\.0 tok\/s<\/div>\s*<div class="speed-sub">末段估算 · 120 tok/);

  const legacy = detail;
  record = detail = { ...legacy, jobId: 'with-scopes', tokenUsageScopes: { turnDelta: { outputTokens: 120 } } };
  await tick();
  assert.match(inspector(), /12\.0 tok\/s[\s\S]*平均产出估算/);
  record = detail = { ...record, jobId: 'no-valid-sample', speed: { samples: 0, ttftMs: 40 } };
  await tick();
  assert.doesNotMatch(inspector(), /class="inspector-speed/);
  record = detail = legacy;
  record = { ...record, jobId: 'legacy-short-tail' };
  detail = { ...record, steps: [...detail.steps, { kind: 'command', ts: '2026-01-01T00:00:09.800Z' }] };
  await tick();
  assert.match(inspector(), /class="speed-main">12\.0 tok\/s<\/div>\s*<div class="speed-sub">平均产出估算 · 120 tok/);

  record = detail = { ...record, jobId: 'legacy-no-output', tokenUsage: null };
  await tick();
  assert.doesNotMatch(inspector(), /class="inspector-speed/);
});

test('Sidecar scroll buttons jump in both directions and preserve reading positions across polls', async () => {
  function scrollBox(key, scrollHeight, clientHeight) {
    let top = 0;
    return {
      scrollHeight, clientHeight, scrollLeft: 0,
      getAttribute: (name) => name === 'data-scroll-key' ? key : null,
      get scrollTop() { return top; },
      set scrollTop(value) { top = Math.max(0, Math.min(value, this.scrollHeight - this.clientHeight)); },
    };
  }

  const page = scrollBox(null, 300, 300);
  const topFab = new EventTarget();
  const bottomFab = new EventTarget();
  const captured = new Map();
  const root = {
    addEventListener(type, handler, options) {
      if (options === true || options?.capture) captured.set(type, handler);
    },
  };
  const job = { jobId: 'job-live', conversationId: 'conv-live', status: 'running', updatedAt: 0, liveText: 'x'.repeat(100) };
  let pageHeight = page.clientHeight;
  let reply, poll;
  const inspector = {
    querySelector: () => null,
    querySelectorAll: (selector) => selector === '[data-scroll-key]' && reply ? [reply] : [],
    set innerHTML(html) {
      const match = html.match(/data-scroll-key="(reply-pre:[^"]+)">([^<]*)<\/div>/);
      reply = match ? scrollBox(match[1], match[2].length, 100) : null;
      assert.doesNotMatch(html, /btn-inspector-(top|bottom)/);
      page.scrollHeight = pageHeight;
    },
  };
  const document = {
    scrollingElement: page, documentElement: { setAttribute() {} },
    getElementById: (id) => ({
      app: root, 'tab-content': { getAttribute: () => 'monitor' }, 'mon-inspector-slot': inspector,
      'btn-scroll-top': topFab, 'btn-scroll-bottom': bottomFab,
    })[id],
    querySelectorAll: (selector) => selector === '[data-scroll-key^="reply-pre:"]' && reply ? [reply] : [],
  };
  const window = Object.assign(new EventTarget(), {
    location: new URL('https://localhost/panel/?conversationId=conv-live'),
    sidecar: {
      fetch: async (path) => ({
        ok: true, json: async () => path.startsWith('/api/job?') ? { job: { ...job } } : {
          conversationId: job.conversationId, conversationActiveJobs: [{ ...job }], activeJobs: [{ ...job }],
        },
      }),
    },
  });
  const source = panelSource();
  runInNewContext(source, { document, window, URL, URLSearchParams, performance, setInterval: (cb) => { poll = cb; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const grow = async () => {
    const oldReply = reply;
    pageHeight += 240;
    job.liveText += 'x'.repeat(120);
    job.updatedAt++;
    poll();
    await settle();
    assert.notEqual(reply, oldReply);
    assert.equal(reply.scrollHeight, job.liveText.length);
  };
  const assertFollowing = () => {
    assert.equal(page.scrollTop, page.scrollHeight - page.clientHeight);
    assert.equal(reply.scrollTop, reply.scrollHeight - reply.clientHeight);
    assert.equal(topFab.hidden, false);
    assert.equal(bottomFab.hidden, true);
  };
  await settle();
  assert.match(root.innerHTML, /<div class="scroll-fab-group">\s*<button[^>]+id="btn-scroll-top"[^>]+hidden[^>]+aria-label="一键回到顶部"[^>]*><svg[^>]+aria-hidden="true"[\s\S]*?<\/svg><\/button>\s*<button[^>]+id="btn-scroll-bottom"[^>]+hidden[^>]+aria-label="一键下滑到底"/);
  assert.equal(topFab.hidden, true);
  assert.equal(bottomFab.hidden, true);

  page.scrollHeight += 64;
  window.dispatchEvent(new Event('resize'));
  assert.equal(bottomFab.hidden, true);
  page.scrollHeight++;
  window.dispatchEvent(new Event('resize'));
  assert.equal(bottomFab.hidden, false);
  page.scrollHeight = page.clientHeight;
  reply.scrollHeight += 48;
  captured.get('toggle')({ target: {} });
  assert.equal(bottomFab.hidden, true);
  reply.scrollHeight++;
  captured.get('toggle')({ target: {} });
  assert.equal(bottomFab.hidden, false);
  reply.clientHeight = 0;
  window.dispatchEvent(new Event('resize'));
  assert.equal(bottomFab.hidden, true);
  reply.clientHeight = 100;

  await grow();
  assert.equal(page.scrollTop, 0);
  assert.equal(reply.scrollTop, 0);
  assert.equal(topFab.hidden, true);
  assert.equal(bottomFab.hidden, false);
  bottomFab.dispatchEvent(new Event('click'));
  assertFollowing();
  // Layout may grow before the browser delivers the scroll events queued by the click.
  page.scrollHeight += 90;
  window.dispatchEvent(new Event('scroll'));
  captured.get('scroll')({ target: reply });
  await grow();
  assertFollowing();

  reply.scrollTop = 35;
  reply.scrollLeft = 9;
  captured.get('scroll')({ target: reply });
  assert.equal(bottomFab.hidden, false);
  await grow();
  assert.equal(reply.scrollTop, 35);
  assert.equal(reply.scrollLeft, 9);
  assert.equal(page.scrollTop, page.scrollHeight - page.clientHeight);

  page.scrollTop = 73;
  window.dispatchEvent(new Event('scroll'));
  await grow();
  assert.equal(page.scrollTop, 73);
  assert.equal(reply.scrollTop, 35);
  assert.equal(topFab.hidden, false);
  assert.equal(bottomFab.hidden, false);

  bottomFab.dispatchEvent(new Event('click'));
  assertFollowing();
  await grow();
  assertFollowing();

  // A poll can also beat the native events for a genuine upward scroll.
  page.scrollTop = 73;
  reply.scrollTop = 41;
  await grow();
  assert.equal(page.scrollTop, 73);
  assert.equal(reply.scrollTop, 41);
  window.dispatchEvent(new Event('scroll'));
  assert.equal(bottomFab.hidden, false);
  page.scrollTop = page.scrollHeight - page.clientHeight - 36;
  window.dispatchEvent(new Event('scroll'));
  page.scrollHeight += 90;
  await grow();
  assertFollowing();

  const assertAtTop = () => {
    assert.equal(page.scrollTop, 0);
    assert.equal(reply.scrollTop, 0);
    assert.equal(topFab.hidden, true);
    assert.equal(bottomFab.hidden, false);
  };
  topFab.dispatchEvent(new Event('click'));
  assertAtTop();
  page.scrollHeight += 90;
  await grow();
  assertAtTop();
  window.dispatchEvent(new Event('scroll'));
  captured.get('scroll')({ target: reply });
  await grow();
  assertAtTop();

  page.scrollTop = 64;
  reply.scrollTop = 48;
  window.dispatchEvent(new Event('scroll'));
  assert.equal(topFab.hidden, true);
  reply.scrollTop++;
  captured.get('scroll')({ target: reply });
  assert.equal(topFab.hidden, false);
  reply.scrollTop = 0;
  page.scrollTop++;
  window.dispatchEvent(new Event('scroll'));
  assert.equal(topFab.hidden, false);
  topFab.dispatchEvent(new Event('click'));
  assertAtTop();

  page.scrollHeight = page.clientHeight + 30;
  reply.scrollHeight = reply.clientHeight + 20;
  bottomFab.dispatchEvent(new Event('click'));
  topFab.dispatchEvent(new Event('click'));
  await grow();
  assertAtTop();
});

test('MCP server stdio handshake, codex_models, and codex_read_slice work end-to-end', async () => {
  await withTempDir(async (dataDir) => {
    if (process.platform !== 'win32') chmodSync(dataDir, 0o755);
    const sampleFile = join(dataDir, 'sample.txt');
    writeFileSync(sampleFile, 'line1\nline2\nline3\n', 'utf8');

    const rpcResults = {
      initialize: { userAgent: 'bridge-test-fixture' },
      'model/list': { data: [{ id: 'fixture-model', displayName: 'Fixture Model' }] },
      'account/rateLimits/read': { rateLimits: { primary: { usedPercent: 5, windowDurationMins: 300 } } },
      'account/read': { requiresOpenaiAuth: false },
      'config/read': { config: { model: 'fixture-model', model_reasoning_effort: 'medium' } },
    };
    // The daemon launches CODEX_BIN with the script name app-server in this private working directory.
    writeFileSync(join(dataDir, 'app-server'), `
      const { createInterface } = require('node:readline');
      const results = ${JSON.stringify(rpcResults)};
      createInterface({ input: process.stdin }).on('line', (line) => {
        const { id, method } = JSON.parse(line);
        if (id === undefined) return;
        const answer = Object.hasOwn(results, method)
          ? { result: results[method] }
          : { error: { code: -32601, message: 'Unsupported test RPC' } };
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id, ...answer }) + '\\n');
      });
    `, 'utf8');

    const mcpPath = join(PLUGIN_ROOT, 'mcp', 'server.mjs');
    const child = spawn(process.execPath, [mcpPath], {
      cwd: dataDir,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        ...process.env,
        CODEX_BIN: process.execPath,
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
      assert.equal(init.result.serverInfo.version, '1.4.0');
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' }) + '\n');

      const list = await rpc(2, 'tools/list');
      const toolNames = list.result.tools.map((t) => t.name);
      assert.deepEqual(toolNames, ['codex_models', 'codex_run', 'codex_wait', 'codex_sessions', 'codex_read_slice', 'codex_ui']);
      const runParams = list.result.tools.find((tool) => tool.name === 'codex_run').inputSchema.properties;
      assert.match(runParams.model.description, /effectiveDefaults\.agentAutoModel.*without forceModel/);
      assert.match(runParams.reasoningEffort.description, /effectiveDefaults\.agentAutoReasoningEffort.*up to max.*without forceModel/);
      assert.match(runParams.forceModel.description, /explicitly requested by the user.*effectiveDefaults\.agentAutoModel.*effectiveDefaults\.agentAutoReasoningEffort/);
      assert.deepEqual(REASONING_EFFORTS, ['low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent']);
      assert.deepEqual(runParams.reasoningEffort.enum, REASONING_EFFORTS);
      assert.ok(!runParams.reasoningEffort.enum.includes(AGENT_AUTO));

      const sliceRes = await rpc(3, 'tools/call', {
        name: 'codex_read_slice',
        arguments: { path: sampleFile, startLine: 2, endLine: 3 },
      });
      assert.equal(sliceRes.result.structuredContent.totalLines, 4);
      assert.match(sliceRes.result.structuredContent.content, /2: line2/);

      const rawFile = join(dataDir, 'unmarked.txt');
      writeFileSync(rawFile, Buffer.from('上上', 'utf16le').swap16());
      const unmarked = await rpc(33, 'tools/call', { name: 'codex_read_slice',
        arguments: { path: rawFile, encoding: 'utf-16be' } });
      assert.equal(unmarked.result.structuredContent.content, '1: 上上');
      assert.deepEqual(runParams.files.items.properties.encoding.enum, ['utf-8', 'utf-16le', 'utf-16be']);

      const modelsRes = await rpc(4, 'tools/call', {
        name: 'codex_models',
        arguments: { forceRefresh: true, conversationId: 'conv-test-1' },
      });
      assert.deepEqual(modelsRes.result.structuredContent.models.map(({ id }) => id), ['fixture-model']);
      assert.equal(modelsRes.result.structuredContent.health.connected, true);
      assert.ok(Number.isFinite(modelsRes.result.structuredContent.quota.fetchedAt));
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
      const leasePath = join(dataDir, 'hub-lease.json');
      const lease = readJson(leasePath);
      if (process.platform !== 'win32') {
        assert.equal(statSync(dataDir).mode & 0o777, 0o700);
        assert.equal(statSync(leasePath).mode & 0o777, 0o600);
      }
      const arm = await fetch(lease.url + '/api/access', {
        method: 'POST', headers: { 'X-Bridge-Token': lease.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ pendingNewConversation: true, enabled: true, windowId: 'wnd-A', workspacePath: dataDir }),
      });
      assert.equal(arm.status, 200);
      for (const [id, wnd, enabled] of [[7, 'wnd-B', false], [8, 'wnd-A', true]]) {
        const m = await rpc(id, 'tools/call', { name: 'codex_models',
          arguments: { conversationId: 'cid-' + wnd, windowId: wnd, cwd: dataDir } });
        assert.equal(m.result.structuredContent.codexAccess.enabled, enabled);
      }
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

async function until(predicate, timeout = 4000) {
  const deadline = Date.now() + timeout;
  while (!await predicate()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for fixture state');
    await delay(15);
  }
}

function serverFrame(opcode, data, fin = true) {
  const bytes = Buffer.from(data);
  const header = Buffer.alloc(bytes.length < 126 ? 2 : bytes.length <= 65535 ? 4 : 10);
  header[0] = (fin ? 128 : 0) | opcode;
  header[1] = header.length === 2 ? bytes.length : header.length === 4 ? 126 : 127;
  if (header.length === 4) header.writeUInt16BE(bytes.length, 2);
  if (header.length === 10) header.writeBigUInt64BE(BigInt(bytes.length), 2);
  return Buffer.concat([header, bytes]);
}

function onMaskedClientFrame(socket, handle) {
  let buffer = Buffer.alloc(0);
  socket.on('data', (chunk) => {
    buffer = Buffer.concat([buffer, chunk]);
    while (buffer.length >= 2) {
      const opcode = buffer[0] & 15;
      const short = buffer[1] & 127;
      assert.ok(buffer[1] & 128, 'every client frame, including pong and close, must be masked');
      const header = short < 126 ? 2 : short === 126 ? 4 : 10;
      if (buffer.length < header + 4) return;
      const length = header === 2 ? short : header === 4 ? buffer.readUInt16BE(2) : Number(buffer.readBigUInt64BE(2));
      if (buffer.length < header + 4 + length) return;
      const payload = Buffer.from(buffer.subarray(header + 4, header + 4 + length));
      for (let i = 0; i < length; i++) payload[i] ^= buffer[header + i % 4];
      buffer = buffer.subarray(header + 4 + length);
      handle(opcode, payload);
    }
  });
}

test('Node without WebSocket negotiates local CDP, masks requests and handles fragmented UTF-8, ping and extended lengths', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: undefined });
  const server = createServer();
  const pong = deferred();
  const sockets = new Set();
  server.on('upgrade', (req, socket) => {
    sockets.add(socket);
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    const valid = req.url !== '/bad-accept';
    socket.write(`HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ${valid ? accept : 'wrong'}\r\n\r\n`);
    onMaskedClientFrame(socket, (op, data) => {
      if (op === 10) return pong.resolve(data.toString());
      if (op === 8) return socket.end(serverFrame(8, data));
      assert.equal(op, 1);
      const msg = JSON.parse(data);
      if (req.url === '/bad-frame') return socket.write(Buffer.from([0x89, 126, 0, 130]));
      assert.equal(msg.method, 'Runtime.evaluate');
      const bytes = Buffer.from(JSON.stringify({ id: msg.id, result: { echo: msg.params.text } }));
      const split = bytes.indexOf(Buffer.from('界')) + 1;
      const reply = Buffer.concat([serverFrame(1, bytes.subarray(0, split), false), serverFrame(9, 'test'), serverFrame(0, bytes.subarray(split))]);
      socket.write(reply.subarray(0, 1));
      setImmediate(() => socket.write(reply.subarray(1)));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const url = 'ws://127.0.0.1:' + server.address().port;
  const cdp = new CdpSession(url + '/devtools/page/one');
  try {
    for (const size of [180, 70000]) {
      const text = '界' + 'x'.repeat(size);
      assert.deepEqual(await cdp._request('Runtime.evaluate', { text }, 2000), { echo: text });
    }
    assert.equal(await pong.promise, 'test');
    await assert.rejects(new CdpSession(url + '/bad-accept').ensureConnected(), /handshake|closed/i);
    await assert.rejects(new CdpSession(url + '/bad-frame')._request('test', {}, 1000), /closed|WebSocket/i);
    assert.throws(() => new LoopbackWebSocket('ws://192.0.2.1:9222/'), /loopback/);
  } finally {
    cdp.close();
    for (const socket of sockets) socket.destroy();
    await new Promise((resolve) => server.close(resolve));
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else delete globalThis.WebSocket;
  }
});

test('a retiring CDP socket promptly releases only its own pending evaluations', async () => {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'WebSocket');
  class Socket extends EventTarget {
    static OPEN = 1;
    readyState = 1;
    constructor() { super(); queueMicrotask(() => this.dispatchEvent(new Event('open'))); }
    send(line) { this.sent = JSON.parse(line); }
    close() { this.dispatchEvent(new Event('close')); }
  }
  Object.defineProperty(globalThis, 'WebSocket', { configurable: true, value: Socket });
  const session = new CdpSession('ws://localhost/devtools/page/test');
  try {
    const first = session.evaluate('1').catch((err) => err);
    await until(() => session.ws?.sent);
    const old = session.ws;
    old.readyState = 2;
    const second = session.evaluate('2');
    await until(() => session.ws !== old && session.ws.sent);
    old.close();
    const remaining = session.pending.size;
    session.ws.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify({ id: session.ws.sent.id, result: 'second' }) }));
    assert.equal(await second, 'second');
    assert.equal(remaining, 1);
    assert.match((await first).message, /closed/);
  } finally {
    session.close();
    if (original) Object.defineProperty(globalThis, 'WebSocket', original);
    else delete globalThis.WebSocket;
  }
});

test('a peer-initiated WebSocket close has a deadline even if the peer holds its TCP half open', async () => {
  const server = createServer();
  let peer;
  server.on('upgrade', (req, socket) => {
    peer = socket;
    socket.allowHalfOpen = true;
    const accept = createHash('sha1').update(req.headers['sec-websocket-key'] + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11').digest('base64');
    socket.write('HTTP/1.1 101 Switching Protocols\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Accept: ' + accept + '\r\n\r\n');
    socket.write(serverFrame(8, Buffer.from([3, 232])));
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const ws = new LoopbackWebSocket('ws://127.0.0.1:' + server.address().port);
  try {
    await until(() => ws.readyState === 3, 2200);
  } finally {
    peer?.destroy();
    ws.close();
    await new Promise((r) => server.close(r));
  }
});

test('doctor reports the authenticated Hub and actual capsule probe independently of a working CLI', async () => {
  await withInstallerFixture(async ({ source, geminiDir }) => {
    const dataDir = join(geminiDir, 'test-hub');
    const hub = new CodexBridgeHub({ dataDir });
    const server = new HttpBridgeServer({ hub });
    await server.start();
    const lease = { pid: process.pid, port: server.port, token: server.token };
    writeFileSync(getBridgePaths(dataDir).leaseFile, JSON.stringify(lease));
    const run = async (action) => (await promisify(execFile)(process.execPath, [join(source, 'scripts/install.mjs'), action], {
      windowsHide: true, env: { ...process.env, AGY_CODEX_DATA_DIR: dataDir, CODEX_BIN: process.execPath, ANTIGRAVITY_GEMINI_DIR: geminiDir },
    })).stdout;
    try {
      hub.capsuleHealth = () => ({ injectable: false, reason: '未发现可注入的 AGY 主窗口' });
      await assert.rejects(run('doctor'), (error) => {
        assert.equal(error.code, 1);
        assert.match(error.stdout, /Codex CLI 可执行 · 是[\s\S]*Hub 可达 · 是[\s\S]*胶囊可注入（WebSocket\/CDP） · 否 · 未发现/);
        assert.doesNotMatch(error.stdout, /All checks passed/);
        return true;
      });
      assert.match(await run('install'), /Installed AGY-Codex-Bridge/);
      hub.capsuleHealth = () => ({ injectable: true, reason: '控制器已验证' });
      assert.match(await run('doctor'), /胶囊可注入（WebSocket\/CDP） · 是 · 控制器已验证/);
    } finally {
      await server.stop();
      await hub.shutdown();
    }
  });
});

test('app-server generations wait for exit, back off and isolate late stdout, error, exit and close', async () => {
  const children = [];
  const launches = [];
  let nextRequest;
  const client = new CodexAppClient({ spawnProcess() {
    const child = Object.assign(new EventEmitter(), { stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null });
    children.push(child);
    launches.push(Date.now());
    child.stdin.on('data', (line) => {
      const req = JSON.parse(line);
      if (req.method === 'initialize') {
        const payload = children.length === 1 ? { error: { message: 'fixture initialization failed' } } : { result: {} };
        child.stdout.write(JSON.stringify({ id: req.id, ...payload }) + '\n');
      } else if (req.id) nextRequest = req;
    });
    return child;
  } });
  const reportExit = (child) => { child.exitCode = 0; child.emit('exit', 0, null); };
  let disconnects = 0;
  client.on('disconnected', () => disconnects++);
  const ready = client.ensureStarted();
  await until(() => children[0]?.stdin.writableEnded);
  assert.equal(children.length, 1);
  reportExit(children[0]);
  await ready;
  assert.ok(launches[1] - launches[0] >= 100, 'failed initialization has a retry delay');
  const old = children[1];
  const lostRequest = client.request('test/old');
  await until(() => nextRequest?.method === 'test/old');
  old.stdout.write('{"id":2,"result":');
  old.emit('error', new Error('fixture pipe closed'));
  await assert.rejects(lostRequest, /fixture pipe closed/);
  const pending = client.request('test/new');
  await until(() => old.stdin.writableEnded);
  assert.equal(children.length, 2);
  reportExit(old);
  await until(() => nextRequest?.method === 'test/new');
  const current = children[2];
  const id = nextRequest.id;
  try {
    old.stdout.write('"late"}\n');
    old.emit('error', new Error('late error'));
    old.emit('close', 1, null);
    old.emit('exit', 1, null);
    assert.equal(client.isRunning, true);
    current.stdout.write(JSON.stringify({ id, result: 'current' }) + '\n');
    assert.equal(await pending, 'current');
    assert.equal(disconnects, 1);
    const duringClose = client.request('test/closing');
    await until(() => nextRequest?.method === 'test/closing');
    current.stdin.end();
    const rejected = assert.rejects(duringClose, /stdin is not writable/);
    try {
      current.stdout.write(JSON.stringify({ id: 17, method: 'item/tool/requestUserInput' }) + '\n');
    } finally {
      reportExit(current);
      await rejected;
    }
    assert.equal(disconnects, 2);
  } finally {
    reportExit(current);
    await client.shutdown();
  }
});

function writeControlledAppServer(dataDir) {
  writeFileSync(join(dataDir, 'app-server'), `
    const { createInterface } = require('node:readline');
    const { existsSync } = require('node:fs');
    const send = (msg) => process.stdout.write(JSON.stringify(msg) + '\\n');
    const input = createInterface({ input: process.stdin });
    input.on('close', () => process.exit(0));
    input.on('line', (line) => {
      const { id, method } = JSON.parse(line);
      if (id === undefined) return;
      let result = {};
      if (method === 'model/list') result = { data: [] };
      if (method === 'thread/start') result = { thread: { id: 'reload-thread' } };
      if (method === 'turn/start') {
        result = { turn: { id: 'reload-turn' } };
        const timer = setInterval(() => {
          if (!existsSync('finish-turn')) return;
          clearInterval(timer);
          send({ method: 'turn/completed', params: { threadId: 'reload-thread', turn: { id: 'reload-turn', status: 'completed' } } });
        }, 12);
      }
      send({ id, result });
    });
  `);
}

test('IDE reload reattaches to the original job and daemon exits only after the finished job has had its grace period', async () => {
  await withTempDir(async (dataDir) => {
    const grace = 360;
    const client = new HubClient({ role: 'reload-before', dataDir });
    const after = new HubClient({ role: 'reload-after', dataDir });
    after.unregisterClient();
    writeControlledAppServer(dataDir);
    const daemon = spawn(process.execPath, [join(PLUGIN_ROOT, 'bridge-daemon.mjs')], {
      cwd: dataDir, windowsHide: true, stdio: 'ignore', env: { ...process.env, CODEX_BIN: process.execPath,
        AGY_CODEX_DISABLE_CDP: '1', AGY_CODEX_DATA_DIR: dataDir, AGY_CODEX_RECONNECT_GRACE_MS: String(grace) },
    });
    const exited = once(daemon, 'exit');
    const paths = getBridgePaths(dataDir);
    const abort = new AbortController();
    try {
      await until(() => existsSync(paths.leaseFile));
      const lease = await client.ensureHub();
      assert.equal(lease.pid, daemon.pid);
      const post = (path, body) => client.callApi(path, { method: 'POST', body });
      await post('/api/client-heartbeat', { pid: process.pid });
      await post('/api/settings', { conversationId: 'reload', conversationState: { enabled: true, sandbox: 'read-only' } });
      const run = fetch(lease.url + '/api/run', { method: 'POST', signal: abort.signal,
        headers: { 'X-Bridge-Token': lease.token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ conversationId: 'reload', cwd: dataDir, prompt: 'Reload fixture' }) }).catch((e) => e);
      let jobId;
      await until(async () => {
        const state = await client.callApi('/api/state?conversationId=reload');
        jobId = state.activeJobs.find((j) => j.threadId === 'reload-thread')?.jobId;
        return jobId;
      });
      abort.abort();
      await run;
      client.unregisterClient();
      await delay(grace * 2);
      assert.equal(daemon.exitCode, null, 'an active job keeps the daemon alive without a registered client');
      const reattached = await after.ensureHub();
      assert.equal(reattached.pid, lease.pid);
      assert.equal((await after.callApi('/api/job?id=' + jobId)).job.status, 'running');
      const wait = after.callApi('/api/wait', { method: 'POST', body: { jobId, waitSec: 5 } });
      await until(() => existsSync(after.clientFile));
      after.unregisterClient();
      await delay(grace + 50);
      writeFileSync(join(dataDir, 'finish-turn'), '');
      const finished = await wait;
      assert.equal(finished.status, 'completed');
      assert.equal(finished.jobId, jobId);
      await delay(grace / 2);
      assert.equal(daemon.exitCode, null, 'a completed job also gets a reconnect window');
      await until(() => daemon.exitCode !== null);
      assert.deepEqual(await exited, [0, null]);
      assert.equal(existsSync(paths.leaseFile), false);
    } finally {
      abort.abort();
      client.unregisterClient();
      after.unregisterClient();
      if (daemon.exitCode === null && !daemon.signalCode) daemon.kill();
      await exited;
    }
  });
});

function gitWorkspace(cwd, tracked) {
  mkdirSync(cwd);
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', windowsHide: true });
  git('init', '--quiet', '--template=');
  git('config', 'core.autocrlf', 'false');
  for (const [file, contents] of Object.entries(tracked)) writeFileSync(join(cwd, file), contents);
  git('add', '.');
  git('-c', 'user.name=Bridge Test', '-c', 'user.email=bridge@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture');
  return git;
}

test('Git summaries retain committed additions and renames when the same files have later working-tree edits', async () => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'repo');
    const git = gitWorkspace(cwd, { 'original.txt': 'original\n' });
    const before = await captureGitSnapshot(cwd);
    git('mv', 'original.txt', '改名 & 文件.txt');
    writeFileSync(join(cwd, 'added.txt'), 'new\n');
    git('add', '.');
    git('-c', 'user.name=Bridge Test', '-c', 'user.email=bridge@example.invalid', '-c', 'commit.gpgSign=false', 'commit', '--quiet', '-m', 'Fixture change');
    for (const name of ['added.txt', '改名 & 文件.txt']) appendFileSync(join(cwd, name), 'another edit\n');
    const changes = await workspaceChangesSince(before, cwd);
    assert.deepEqual(changes.find((change) => change.path === 'added.txt'), { path: 'added.txt', status: 'A' });
    assert.deepEqual(changes.find((change) => change.path === '改名 & 文件.txt'), { path: '改名 & 文件.txt', status: 'R', from: 'original.txt' });
  });
});

test('overlapping windows keep their own reported changes while both workspace snapshots see both edits', async (t) => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'repo');
    gitWorkspace(cwd, { 'first.txt': 'before\n', 'second.txt': 'before\n' });
    const hub = new CodexBridgeHub({ dataDir: dir });
    let count = 0;
    const started = [];
    mockJobRpc(t, hub, async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'thread-' + ++count } };
      if (method === 'turn/start') { started.push(params.threadId); return { turn: { id: 'turn-' + params.threadId } }; }
      throw new Error(method);
    });
    const jobs = [];
    try {
      for (const cid of ['first', 'second']) {
        await hub.updateConversationState(cid, { enabled: true, sandbox: 'workspace-write' });
        jobs.push(hub.startAndWaitJob({ conversationId: cid, cwd, prompt: cid }));
        await until(() => started.length === jobs.length);
      }
      const notify = (i, method, params) => hub.client.emit('notification', {
        method, params: { threadId: started[i], turnId: 'turn-' + started[i], ...params },
      });
      const patch = '@@ -1 +1 @@\n-before\n+after\n';
      for (const [i, name] of ['first.txt', 'second.txt'].entries()) {
        writeFileSync(join(cwd, name), 'after\n');
        if (i === 0) notify(i, 'turn/diff/updated', { diff: `diff --git a/${name} b/${name}\n${patch}` });
        else notify(i, 'item/completed', { item: { id: 'file-1', type: 'fileChange', changes: [{ path: name, kind: { type: 'update' }, diff: patch }] } });
      }
      for (const threadId of started) completeTestTurn(hub, threadId, 'turn-' + threadId);
      for (const [i, result] of (await Promise.all(jobs)).entries()) {
        const job = new BridgeStore(dir).getJob(result.jobId);
        const own = ['first.txt', 'second.txt'][i];
        assert.equal(job.status, 'completed');
        assert.deepEqual(job.turnChanges.map(({ path, status }) => ({ path, status })), [{ path: own, status: 'M' }]);
        assert.deepEqual(result.changedFiles, [{ path: own, status: 'M' }]);
        assert.deepEqual(job.workspaceChanges.map((f) => f.path).sort(), ['first.txt', 'second.txt']);
        assert.match(job.diffText, /\+after/);
        assert.equal(job.diffTruncated, false);
      }
    } finally {
      hub.client.emit('disconnected');
      await Promise.allSettled(jobs);
      await hub.shutdown();
    }
  });
});

test('Git snapshots see same-size dirty edits, staged-only, untracked, rename and delete without assigning them to the turn', async (t) => {
  await withTempDir(async (dir) => {
    const cwd = join(dir, 'repo');
    const git = gitWorkspace(cwd, { 'dirty.txt': 'baseline', 'staged.txt': 'baseline', 'deleted.txt': 'delete', 'old.txt': 'rename', 'unchanged.txt': 'keep' });
    const stableTime = new Date(1700000000000);
    for (const name of ['dirty.txt', 'unchanged.txt']) {
      writeFileSync(join(cwd, name), '0000');
      utimesSync(join(cwd, name), stableTime, stableTime);
    }
    const hub = new CodexBridgeHub({ dataDir: dir });
    mockJobRpc(t, hub, async (method, params) => {
      if (method === 'thread/start') return { thread: { id: 'changes' } };
      if (method === 'turn/start') {
        writeFileSync(join(cwd, 'dirty.txt'), '1111');
        utimesSync(join(cwd, 'dirty.txt'), stableTime, stableTime);
        writeFileSync(join(cwd, 'staged.txt'), 'staged');
        git('add', 'staged.txt');
        git('mv', 'old.txt', '新.txt');
        git('rm', '--quiet', 'deleted.txt');
        writeFileSync(join(cwd, 'untracked.txt'), 'new');
        return completeTestTurn(hub, params.threadId, 'turn');
      }
      throw new Error(method);
    });
    try {
      await hub.updateConversationState('git', { enabled: true, sandbox: 'workspace-write' });
      const job = await hub.startAndWaitJob({ conversationId: 'git', cwd, prompt: 'observe changes' });
      assert.deepEqual(job.turnChanges, []);
      assert.deepEqual(Object.fromEntries(job.workspaceChanges.map((f) => [f.path, f.status])), {
        'dirty.txt': 'M', 'staged.txt': 'M', 'untracked.txt': 'A', '新.txt': 'R', 'deleted.txt': 'D',
      });
      assert.equal(job.workspaceChanges.find((f) => f.status === 'R').from, 'old.txt');
    } finally { await hub.shutdown(); }
  });
});

test('diff preview retains full file metadata past the cut, reports truncation on copy and preserves per-file expansion and wrapping', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, conversationId, notify, finish }) => {
    const head = 'diff --git a/one b/one\nnew file mode 100644\n--- /dev/null\n+++ b/one\n@@ -0,0 +1 @@\n+';
    const exact = head + 'x'.repeat(64000 - head.length);
    notify(10, 'turn/diff/updated', { diff: exact });
    assert.equal(hub.getJobDetail(jobId).diffTruncated, false, 'reaching the limit exactly preserves a complete preview');
    notify(20, 'turn/diff/updated', { diff: exact + '\ndiff --git a/old b/new\nrename from old\nrename to new\n' });
    await finish(100);
    const job = hub.getJobDetail(jobId);
    assert.deepEqual(job.turnChanges, [{ path: 'one', status: 'A', added: 1, removed: 0 }, { path: 'new', status: 'R', from: 'old' }]);
    assert.equal(job.diffText.length, 64000);
    assert.equal(job.diffTruncated, true);
    const panel = mountSidecarFixture(hub, conversationId);
    await panel.flush();
    const slot = panel.node('mon-inspector-slot');
    panel.node('diff-preview-toggle').dispatchEvent(new Event('click'));
    assert.match(slot.innerHTML, /本轮报告的改动[\s\S]*Diff 预览已截断/);
    assert.match(slot.innerHTML, /old → new/);
    assert.match(slot.innerHTML, /\+1 \/ −0/);
    assert.equal(slot.querySelector('[data-diff-file]').getAttribute('aria-expanded'), 'false');
    slot.querySelector('[data-diff-file]').dispatchEvent(new Event('click'));
    panel.node('diff-wrap').dispatchEvent(new Event('click'));
    assert.match(slot.innerHTML, /class="diff-body no-wrap"/);
    slot.querySelector('[data-copy-diff-all]').dispatchEvent(new Event('click'));
    await panel.flush();
    assert.equal(panel.copied[0], exact);
    assert.match(panel.node('toast-box').textContent, /已截断/);
  });
});

test('usage scopes persist fresh turns, resumed deltas and baseline-free thread totals without inventing a first speed sample', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const usage = (i, c, o) => ({ inputTokens: i, cachedInputTokens: c, outputTokens: o, reasoningOutputTokens: 0, totalTokens: i + o });
    const first = usage(100, 60, 10), second = usage(30, 20, 3), total = usage(130, 80, 13);
    let baseline, observed;
    mockJobRpc(t, hub, async (method, params) => {
      if (method === 'thread/start' || method === 'thread/resume') return { thread: { id: params.threadId || 'fresh', tokenUsage: { total: baseline } } };
      if (method !== 'turn/start') throw new Error(method);
      const threadId = params.threadId, turnId = 't-' + threadId;
      setImmediate(() => {
        const notify = (raw) => hub.client.emit('notification', { method: 'thread/tokenUsage/updated', params: { threadId, turnId, tokenUsage: raw } });
        notify({ total: first });
        const live = hub.store.listActiveJobs()[0];
        observed = { scopes: live.tokenUsageScopes, speed: live.speed };
        notify({ last: second, total });
        notify({ last: second, total });
        completeTestTurn(hub, threadId, turnId);
      });
      return { turn: { id: turnId } };
    });
    try {
      await hub.updateConversationState('usage', { enabled: true, sandbox: 'read-only' });
      for (const tid of [null, 'resumed-known', 'resumed-unknown']) {
        baseline = tid === 'resumed-known' ? usage(90, 55, 8) : null;
        const result = await hub.startAndWaitJob({ conversationId: 'usage', threadId: tid, cwd: dir, prompt: 'usage' });
        assert.equal(result.status, 'completed');
        const scopes = new BridgeStore(dir).getJob(result.jobId).tokenUsageScopes;
        assert.deepEqual(scopes.step, second);
        assert.deepEqual(scopes.threadTotal, total);
        assert.deepEqual(scopes.turnDelta, !tid ? total : baseline ? usage(40, 25, 5) : null);
        assert.deepEqual(hub.store.listConversationHistory('usage')[0].tokenUsageScopes, scopes);
        if (tid === 'resumed-unknown') {
          assert.equal(observed.scopes.turnDelta, null);
          assert.equal(observed.scopes.step, null);
          assert.equal(observed.speed, null);
          const panel = mountSidecarFixture(hub, 'usage');
          await panel.flush();
          assert.match(panel.node('mon-inspector-slot').innerHTML, /线程累计 · Tokens: 输入 130/);
          assert.doesNotMatch(panel.node('mon-inspector-slot').innerHTML, /本轮增量/);
        }
      }
    } finally { await hub.shutdown(); }
  });
});

test('monitor keeps the composing textarea and just one live reply, then puts final output and changes before a per-job timeline', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, conversationId, notify, finish }) => {
    // Exercise the empty inspector before withSpeedJob's startup steps.
    hub.store.mutateActiveJob(jobId, { steps: [] });
    const panel = mountSidecarFixture(hub, conversationId);
    const html = () => panel.node('mon-inspector-slot').innerHTML;
    await panel.flush();
    assert.match(html(), /实时回复 \(0 字\)[\s\S]*等待 Codex 响应/);
    assert.doesNotMatch(html(), /Codex 最终回复|执行时间线/);
    const draft = panel.node('wb-steer-input');
    draft.focus();
    draft.value = '拼音组合中';
    draft.dispatchEvent(new Event('compositionstart'));
    const key = 'timeline:' + jobId;
    const timelineTag = () => html().match(new RegExp('data-detail-key="' + key + '"[^>]*>'))?.[0];
    const timelineOpen = () => /\sopen\s*>/.test(timelineTag());
    hub.store.mutateActiveJob(jobId, { plan: [{ step: '核对输入', status: 'in_progress' }] });
    await panel.poll();
    assert.ok(timelineOpen());
    assert.match(html(), /执行计划[\s\S]*核对输入/);
    hub.store.appendStep(jobId, 'command', '检查文件');
    notify(500, 'item/agentMessage/delta', { itemId: 'reply', delta: '唯一实时正文' });
    hub.store.appendStep(jobId, 'reasoning', '思考片段');
    await panel.poll();
    assert.equal(panel.node('wb-steer-input'), draft);
    assert.equal(draft.value, '拼音组合中');
    assert.equal(panel.node('live-action').textContent, '检查文件');
    assert.ok(panel.node('btn-job-cancel'));
    assert.equal(html().split('唯一实时正文').length - 1, 1);
    assert.match(html(), /实时回复 \(6 字\)/);
    assert.match(html(), /class="tl-dot running"[\s\S]*执行时间线 · <span data-live-dur=[\s\S]*检查文件/);
    notify(600, 'item/reasoning/textDelta', { itemId: 'reason', delta: '思考摘要示例' });
    await panel.poll();
    assert.match(html(), /data-detail-key="reasoning:[^"]*"\s*>[\s\S]*完整推理思考原文[\s\S]*思考摘要示例/);
    const event = Object.assign(new Event('keydown', { cancelable: true }), { key: 'Enter', isComposing: true });
    draft.dispatchEvent(event);
    assert.equal(event.defaultPrevented, false);
    notify(620, 'turn/diff/updated', { diff: 'diff --git a/a b/a\n--- a/a\n+++ b/a\n@@ -1 +1 @@\n-x\n+y\n' });
    await panel.poll();
    assert.match(html(), /实时回复[\s\S]*本轮报告的改动[\s\S]*aria-expanded="false">查看 Diff[\s\S]*执行时间线[\s\S]*运行信息/);
    assert.equal(panel.node('wb-steer-input'), draft);
    assert.equal(panel.document.activeElement, draft);
    assert.equal(draft.value, '拼音组合中');
    assert.equal(html().split('唯一实时正文').length - 1, 1);
    await finish(720);
    await panel.poll();
    assert.ok(html().indexOf('Codex 最终回复') < html().indexOf('本轮报告的改动'));
    assert.ok(html().indexOf('本轮报告的改动') < html().indexOf('执行时间线'));
    assert.ok(timelineTag());
    assert.equal(timelineOpen(), false);
    assert.equal(panel.node('wb-steer-input'), null);
    for (const open of [true, false]) {
      const toggle = new Event('toggle');
      Object.defineProperty(toggle, 'target', { value: { tagName: 'DETAILS', getAttribute: () => key, open } });
      panel.node('app').dispatchEvent(toggle);
      await panel.showTab('history');
      await panel.showTab('monitor');
      assert.equal(timelineOpen(), open);
    }
  });
});

test('Sidecar retries initial connection and detail errors, marks offline snapshots and renders neutral local-time cancellation', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const realState = hub.getState.bind(hub);
    let offline = true;
    t.mock.method(hub, 'getState', (...args) => {
      if (offline) throw new Error('fixture offline');
      return realState(...args);
    });
    const panel = mountSidecarFixture(hub, 'status');
    const { node } = panel;
    try {
      assert.equal(node('top-sub').textContent, '正在连接');
      await panel.flush();
      assert.equal(node('top-sub').textContent, '连接失败 · 点击重试');
      assert.match(node('tab-content').innerHTML, /此窗口的任务记录尚未载入/);
      assert.equal(node('btn-toggle-codex'), null);
      offline = false;
      node('top-sub').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.match(node('top-sub').textContent, /上次更新于 \d{2}:\d{2}:\d{2}/);
      assert.match(node('mon-inspector-slot').innerHTML, /开启顶部开关后即可委派 Codex/);
      await hub.updateConversationState('status', { enabled: true });
      await panel.poll();
      assert.match(node('mon-inspector-slot').innerHTML, /已开启，可直接在对话中指派工程任务/);
      offline = true;
      await panel.poll();
      assert.match(node('top-sub').textContent, /离线旧快照 · 上次更新于 .*点击重试/);
      assert.match(node('mon-inspector-slot').innerHTML, /已开启，可直接/);
      offline = false;
      hub.store.createJob({ jobId: 'status-job', conversationId: 'status', cwd: dir, prompt: 'detail' });
      hub.store.appendStep('status-job', 'control', '主动中止');
      hub.store.finishJob('status-job', { status: 'cancelled', error: 'cancel reason', responseText: '已有部分正文' });
      const failure = t.mock.method(hub, 'getJobDetail', () => { throw new Error('fixture detail unavailable'); });
      await panel.poll();
      assert.match(node('mon-inspector-slot').innerHTML, /任务详情加载失败.*fixture detail unavailable/);
      failure.mock.restore();
      node('retry-detail').dispatchEvent(new Event('click'));
      await panel.flush();
      const detail = node('mon-inspector-slot').innerHTML;
      assert.match(detail, /badge neutral">已中止/);
      assert.match(detail, /已有部分正文/);
      assert.doesNotMatch(detail, /job-error-banner|任务详情加载失败|\d{4}-\d\d-\d\dT\d\d:\d\d:/);
      await panel.showTab('history');
      assert.match(node('hist-list-slot').innerHTML, /badge neutral">已中止/);
      assert.match(node('hist-list-slot').innerHTML, /\d\d:\d\d:\d\d/);
      assert.doesNotMatch(node('hist-list-slot').innerHTML, /data-thread-action|badge fail/);
    } finally { await hub.shutdown(); }
  });
});

test('a shared narrow topbar keeps all applicable items and only the current window reports speed', () => {
  const { context, menuBar, byId, add, load, tick } = createCapsuleWindow();
  const overlay = load();
  const host = byId('agy-codex-bridge-capsule');
  const peer = add('agy-another-plugin', byId('agy-bridge-topbar-slot'));
  const node = host.shadowRoot.getElementById;
  const root = node('root');
  const wrap = root.querySelector('.pill-wrap');
  const state = { ...overlay.getState(), conversationStates: { current: { enabled: true } }, quota: {
    primary: { remainingPercent: 90 }, secondary: { remainingPercent: 4 } } };
  const active = { conversationId: 'current', windowId: 'fixture-window', durationMs: 72_000,
    phase: 'running_command', lastStep: '检查结果' };
  try {
    overlay.updateState({ ...state, activeJobs: [{ ...active, conversationId: 'other' }, { ...active, windowId: 'other-window' }] });
    assert.equal(wrap.classList.contains('running'), false);
    assert.equal(node('cap-duration').textContent, '');
    assert.equal(node('cap-speed').textContent, '');

    for (const [speed, text, label] of [
      [{ streamTps: 42.3, currentTps: 30, avgTps: 20, estimated: true }, '42.3 tok/s', '实时估算'],
      [{ streamTps: 0, currentTps: 30, avgTps: 20 }, '30.0 tok/s', '上轮实测'],
      [{ streamTps: -2, currentTps: Infinity, avgTps: 20 }, '20.0 tok/s', '均速'],
      [{ streamTps: 0, currentTps: NaN, avgTps: -1 }, ''], [undefined, ''],
    ]) {
      overlay.updateState({ ...state, activeJobs: [{ ...active, speed }] });
      assert.equal(wrap.classList.contains('running'), true);
      assert.equal(node('cap-duration').textContent, '1m12s');
      assert.equal(node('cap-speed').textContent, text);
      if (label) assert.ok(node('cap-btn').getAttribute('title').includes(text + '（' + label + '）'));
      assert.match(node('cap-btn').getAttribute('title'), /当前阶段：执行命令[\s\S]*最近步骤：检查结果/);
    }
    menuBar.clientWidth = 420;
    for (const width of [0, 100, 160, 250]) {
      peer.getBoundingClientRect = () => ({ width });
      context.window.dispatchEvent(new Event('resize'));
      tick(1500);
      assert.equal(root.getAttribute('data-fit'), null);
      assert.equal(node('cap-refresh').textContent, '周 4%!');
      assert.ok(node('cap-refresh').classList.contains('is-warning'));
      assert.equal(root.querySelector('.pill-tag').textContent, 'auto');
      assert.equal(node('cap-switch').getAttribute('aria-checked'), 'true');
    }
    const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'), 'utf8');
    assert.doesNotMatch(source, /data-fit|fitCapsule|cap-hide|Codex ·/);
    assert.match(source, /#cap-duration:empty, #cap-speed:empty\s*\{\s*display: none/);
    assert.match(source, /\.pill-wrap\.running \.pill-switch::before[^}]*animation: cap-breathe/);
  } finally { overlay.dispose(); }
});

test('Chrome keeps long Sidecar commands and unwrapped diffs inside a narrow Monitor', async (t) => {
  const chrome = chromeExecutable();
  if (!chrome) return t.skip('Set CHROME_BIN to run the browser panel test');
  await withTempDir(async (dir) => {
    const { script, css } = loadPanelBundle();
    writeFileSync(join(dir, 'panel.js'), script);
    writeFileSync(join(dir, 'styles.css'), css);
    const token = 'abcdefgh'.repeat(80);
    const job = {
      jobId: 'layout', conversationId: 'narrow', status: 'running', phase: 'running',
      lastAction: String.raw`"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe" -Command '$OutputEncoding = [Text.UTF8Encoding]::new($false); Write-Output ${token}'`,
      liveText: ['https://example.test/' + token, '', '```text', token, '```'].join('\n'),
      steps: [{ kind: 'command', label: token, command: 'echo ' + token }],
      diffText: 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+' + token,
    };
    const frameHtml = `<!doctype html><meta charset="utf-8"><link rel="stylesheet" href="styles.css"><div id="app"></div>
      <script>
        window.job = ${JSON.stringify(job)};
        window.sidecar = { conversationId: job.conversationId, async fetch(path) {
          if (path.startsWith('/api/job?')) return Response.json({ job });
          const running = job.status === 'running';
          const active = running ? [job] : [];
          return Response.json({ settings: {}, conversationId: job.conversationId, activeJobs: active,
            conversationActiveJobs: active, conversationHistory: running ? [] : [job] });
        } };
      </script><script src="panel.js"></script>`;
    async function measure(frame) {
      const doc = frame.contentDocument;
      const win = frame.contentWindow;
      const find = (selector) => {
        const el = doc.querySelector(selector);
        if (!el) throw Error('Missing ' + selector);
        return el;
      };
      const waitFor = async (selector) => {
        for (let i = 0; i < 100 && !doc.querySelector(selector); i++) {
          await new Promise(resolve => setTimeout(resolve, 10));
        }
        return find(selector);
      };
      const results = [];
      function checkWidths(selectors) {
        const tab = find('#tab-content');
        for (const width of [320, 380, 440]) {
          frame.style.width = width + 'px';
          const frameWidth = frame.getBoundingClientRect().width;
          const bounds = tab.getBoundingClientRect();
          function check(ok, message) {
            if (!ok) throw Error(width + 'px ' + win.job.status + ': ' + message);
          }
          const root = doc.documentElement;
          check(frameWidth === width && win.innerWidth === width, 'incorrect viewport ' + win.innerWidth);
          for (const el of [root, tab]) check(el.scrollWidth <= el.clientWidth, el.tagName + ' overflows');
          for (const selector of selectors) {
            find(selector);
            for (const el of doc.querySelectorAll(selector)) {
              const rect = el.getBoundingClientRect();
              check(rect.width > 0 && rect.left >= bounds.left - 1 && rect.right <= bounds.right + 1, selector + ' outside tab');
            }
          }
          if (win.job.status === 'running') {
            const action = find('#live-action');
            check(action.title === win.job.lastAction && action.textContent === action.title, 'incomplete command');
            check(action.scrollWidth > action.clientWidth && win.getComputedStyle(action).textOverflow === 'ellipsis', 'missing ellipsis');
          }
          const diff = find('.diff-body.no-wrap');
          check(diff.scrollWidth > diff.clientWidth, 'diff should scroll internally');
          results.push([win.job.status, width]);
        }
      }
      await waitFor('.md-code');
      find('#diff-preview-toggle').click();
      find('[data-diff-file]').click();
      find('#diff-wrap').click();
      checkWidths(['.card', '.md-code', '.tl-dot.running', '.tl-cmd', '.tl-title-prose', '.diff-body.no-wrap', '.live-controls', '#live-action', '#live-phase', '.steer-row', '#wb-steer-input', '#wb-steer-send', '#btn-job-cancel']);
      win.job.status = 'completed';
      find('#btn-refresh-top').click();
      await waitFor('[data-detail-key="timeline:layout"]:not([open])');
      find('[data-detail-key="timeline:layout"]').open = true;
      checkWidths(['.card', '.md-code', '.tl-title-prose', '.diff-body.no-wrap']);
      return results;
    }
    const html = `<!doctype html><meta charset="utf-8"><iframe style="height:550px;border:0"></iframe><pre id="result"></pre>
      <script>
        const frame = document.querySelector('iframe');
        frame.onload = async () => {
          const result = document.querySelector('#result');
          try { result.textContent = JSON.stringify(await (${measure})(frame)); }
          catch (error) { result.textContent = String(error); }
        };
        frame.srcdoc = ${JSON.stringify(frameHtml).replaceAll('<', '\\u003c')};
      </script>`;
    const page = join(dir, 'layout.html');
    writeFileSync(page, html);
    const dom = await readChromeDom(chrome, pathToFileURL(page).href);
    const result = dom.match(/<pre id="result">([^<]*)<\/pre>/)?.[1];
    assert.equal(result, JSON.stringify(['running', 'completed'].flatMap(status => [320, 380, 440].map(width => [status, width]))));
  });
});

function chromeExecutable() {
  return process.env.CHROME_BIN || [
    ...[process.env.ProgramFiles, process.env['ProgramFiles(x86)'], process.env.LOCALAPPDATA].filter(Boolean)
      .map((dir) => join(dir, 'Google/Chrome/Application/chrome.exe')),
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome', '/usr/bin/google-chrome', '/usr/bin/chromium', '/usr/bin/chromium-browser',
  ].find(existsSync);
}

function readChromeDom(chrome, url, { virtualTime = true } = {}) {
  return withTempDir(async (profile) => {
    const { stdout } = await promisify(execFile)(chrome, [
      '--headless', '--disable-gpu', '--disable-background-networking', '--no-first-run', '--no-default-browser-check',
      ...(process.getuid?.() === 0 ? ['--no-sandbox'] : []),
      '--window-size=1024,600', ...(virtualTime ? ['--virtual-time-budget=4000'] : []), '--dump-dom', '--user-data-dir=' + profile, url,
    ], { windowsHide: true, timeout: 30_000 });
    return stdout;
  });
}

test('headless Chrome measures the capsule in shared topbars and opens the Bridge from both panel buttons', async (t) => {
  const chrome = chromeExecutable();
  if (!chrome) return t.skip('Set CHROME_BIN to run the browser layout test');
  const page = readFileSync(join(PLUGIN_ROOT, 'tests/fixtures/capsule-layout.html'));
  const overlay = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/overlay-client.js'));
  const server = createServer((req, res) => {
    if (req.url === '/c/current') res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' }).end(page);
    else if (req.url === '/overlay-client.js') res.writeHead(200, { 'Content-Type': 'text/javascript; charset=utf-8' }).end(overlay);
    else res.writeHead(404).end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const stdout = await readChromeDom(chrome, 'http://127.0.0.1:' + server.address().port + '/c/current');
    const json = stdout.match(/<pre id="metrics">([^<]*)<\/pre>/)?.[1];
    assert.ok(json, 'Chrome did not produce layout metrics');
    const result = JSON.parse(json);
    assert.ifError(result.error);
    assert.deepEqual(result.opened, [true, true]);
    assert.deepEqual([result.requests, result.busy, result.ticked, result.focused, result.redocked, result.quota], [1, true, true, true, true, '周 96%']);
    const rows = result.rows;
    assert.equal(rows.length, 20);
    for (const { theme, width, peerCount, running, floating, x, y, w, h, clipping, peersExposed, text, inOrder, exposed } of rows) {
      const name = `${theme} ${width}px, ${peerCount} peers, ${running ? 'running' : 'idle'}`;
      const details = running ? ['6.3-astra', 'persistent', '1m12s', '42.3 tok/s'] : ['6.2-astra', 'max'];
      assert.deepEqual(text, ['关', '', '5h 80%', ...details], name);
      assert.equal(h, 24, name);
      assert.equal(w, rows.find((r) => r.running === running).w, name);
      assert.equal(inOrder, true, name);
      assert.equal(clipping, 0, name);
      assert.equal(exposed, true, name);
      assert.equal(peersExposed, true, name);
      assert.equal(floating, w + peerCount * (30 + 6) > width - 32, name);
      if (theme === 'light') t.diagnostic(`${name}: (${x.toFixed(2)}, ${y}) ${w.toFixed(2)} × ${h}px, clipping=${clipping}px`);
    }
  } finally { await new Promise((resolve) => server.close(resolve)); }
});

test('history cursors are integral and equal-time rows keep their pages when conversation metadata changes', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const api = new HttpBridgeServer({ hub });
    try {
      for (const [n, id] of ['chat-a', 'chat-b'].entries()) {
        hub.store.updateConversationState(id, { title: id }, 1000 + n);
        const row = { jobId: id, conversationId: id, finishedAt: new Date(500).toISOString() };
        writeFileSync(getConversationStoragePaths(dir, id).historyFile, JSON.stringify(row) + '\n');
      }
      const first = await api.dispatchApi('GET', '/api/state', { limit: '1.5' });
      const id = first.history[0].jobId;
      const other = id === 'chat-a' ? 'chat-b' : 'chat-a';
      hub.store.updateConversationState(other, { title: 'renamed' }, 2000);
      const next = await api.dispatchApi('GET', '/api/history', { offset: first.nextOffset, limit: 1 });
      assert.deepEqual([id, next.history[0]?.jobId].sort(), ['chat-a', 'chat-b']);
      assert.equal(first.nextOffset, 1);
    } finally { await hub.shutdown(); }
  });
});

test('history exposes real global and per-conversation cursors, page 51, debounced search ordering and scoped read/fork actions', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const api = new HttpBridgeServer({ hub });
    const cid = 'many-rows';
    const workspace = join(dir, 'workspace');
    for (const [id, count] of [[cid, 87], ['other-history', 3]]) {
      hub.store.updateConversationState(id, { workspacePath: workspace });
      const rows = Array.from({ length: count }, (_, i) => ({
        jobId: id + '-' + i, threadId: 'thread-' + id + i, status: 'completed',
        conversationId: id, cwd: workspace, promptPreview: i === 0 ? 'unique-oldest' : 'ordinary',
        finishedAt: new Date(1700000000000 + i * 1000).toISOString(),
      }));
      writeFileSync(getConversationStoragePaths(dir, id).historyFile, rows.map((row) => JSON.stringify(row)).join('\n') + '\n');
    }
    const originalThread = 'thread-' + cid + '0';
    hub.store.saveThreadMeta(originalThread, { cwd: workspace, conversationId: cid });
    const read = t.mock.method(hub.client, 'readThread', async () => ({ thread: { id: originalThread, cwd: workspace } }));
    const fork = t.mock.method(hub.client, 'forkThread', async () => ({ thread: { id: 'forked-fixture' } }));
    const realState = hub.getState.bind(hub);
    const earlier = deferred();
    const calls = [];
    t.mock.method(hub, 'getState', async (opts) => {
      calls.push(opts.search);
      if (opts.search === 'old-query') return earlier.promise;
      return realState(opts);
    });
    try {
      const state = await api.dispatchApi('GET', '/api/state', { conversationId: cid, limit: 50 });
      assert.equal(state.totalCount, 90);
      assert.deepEqual(state.conversationHistoryCursor, { totalCount: 87, hasMore: true, nextOffset: 50 });
      const second = await api.dispatchApi('GET', '/api/history', { conversationId: cid, limit: 50, offset: 50 });
      assert.deepEqual([second.history.length, second.totalCount, second.nextOffset, second.hasMore], [37, 87, null, false]);
      assert.equal(second.history[0].jobId, cid + '-36');
      const globalPage = await api.dispatchApi('GET', '/api/history', { limit: 50, offset: 50 });
      assert.equal(globalPage.history.length, 40);
      assert.equal(new Set([...state.history, ...globalPage.history].map((r) => r.jobId)).size, 90);
      const panel = mountSidecarFixture(hub, cid);
      await panel.flush(); await panel.showTab('history');
      const list = panel.node('hist-list-slot');
      const click = async (selector, button) => {
        assert.ok(button, 'action exists: ' + selector);
        const event = new Event('click');
        Object.defineProperty(event, 'target', { value: { closest: (sel) => sel === selector ? button : null } });
        list.dispatchEvent(event);
        await panel.flush();
      };
      assert.match(list.innerHTML, /已载入 50 \/ 87/);
      assert.doesNotMatch(list.innerHTML, /data-hist-id="many-rows-36"/);
      await click('[data-history-more]', list.querySelector('[data-history-more]'));
      await panel.poll();
      assert.match(list.innerHTML, /已载入 87 \/ 87/);
      assert.match(list.innerHTML, /data-hist-id="many-rows-36"/);
      const action = (key) => click('[data-thread-action]', list.querySelectorAll('[data-thread-action]')
        .find((btn) => btn.getAttribute('data-thread-action') === key && btn.getAttribute('data-job') === cid + '-0'));
      await action('read');
      assert.deepEqual(read.mock.calls[0].arguments, [{ threadId: originalThread, includeTurns: true }]);
      await action('copy');
      assert.ok(panel.copied.at(-1).includes(workspace) && panel.copied.at(-1).includes(originalThread));
      await action('fork');
      assert.deepEqual(fork.mock.calls[0].arguments, [{ threadId: originalThread, cwd: workspace }]);
      assert.match(list.innerHTML, /已创建分支[\s\S]*threadId forked-fixture/);
      await action('copy');
      assert.ok(panel.copied.at(-1).includes(workspace) && panel.copied.at(-1).includes('forked-fixture'));
      assert.equal(hub.store.getThreads()['forked-fixture'].conversationId, cid);
      const field = panel.node('hist-search');
      assert.equal(field.getAttribute('placeholder'), '搜索摘要与目录');
      const input = (value) => { field.value = value; field.dispatchEvent(new Event('input')); };
      const previousCount = calls.length;
      input('o'); input('old'); input('old-query');
      await panel.poll();
      assert.equal(calls.length, previousCount);
      await panel.tick(220);
      assert.deepEqual(calls.slice(previousCount), ['old-query']);
      input('unique-oldest');
      await panel.tick(220);
      assert.match(list.innerHTML, /已载入 1 \/ 1/);
      assert.doesNotMatch(list.innerHTML, /data-hist-id="many-rows-86"/);
      earlier.reject(new Error('stale request failed'));
      await panel.flush();
      assert.doesNotMatch(panel.node('top-sub').textContent, /离线|失败/);
      assert.match(list.innerHTML, /unique-oldest/);
      const byDirectory = await api.dispatchApi('GET', '/api/history', { conversationId: cid, search: workspace, offset: 86 });
      assert.equal(byDirectory.history[0].jobId, cid + '-0');
      assert.equal(byDirectory.totalCount, 87);
    } finally { await hub.shutdown(); }
  });
});

test('welcome config is folded and scoped, follows the first SPA conversation or MCP run once, and leaves global defaults intact', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const a = 'w-' + '1'.repeat(32), b = 'w-' + '2'.repeat(32);
    const api = new HttpBridgeServer({ hub });
    const requests = [];
    mockJobRpc(t, hub, async (method, params) => {
      requests.push([method, params]);
      if (method === 'thread/start') return { thread: { id: 'draft-first-thread' } };
      if (method !== 'turn/start') throw new Error(method);
      setImmediate(() => completeTestTurn(hub, params.threadId, 'draft-turn'));
      return { turn: { id: 'draft-turn' } };
    });
    hub._modelsCache = [{ id: 'draft-a', supportedReasoningEfforts: ['high'] }, { id: 'draft-b', supportedReasoningEfforts: ['low'] }];
    const initial = hub.store.getSettings();
    const panel = mountSidecarFixture(hub, '', { parent: { __AGYCodexBridgeWindowId: a } });
    try {
      await panel.flush();
      assert.match(panel.node('mon-control-slot').innerHTML, /class="draft-config"[^>]*>\s*<summary>本次配置/);
      assert.doesNotMatch(panel.node('mon-control-slot').innerHTML, /class="draft-config"[^>]*\bopen\b/);
      for (const [id, value] of [['draft-model', 'draft-a'], ['draft-effort', 'high'], ['draft-sandbox', 'read-only']]) {
        const select = panel.node(id); select.value = value; select.dispatchEvent(new Event('change'));
      }
      await panel.flush();
      const configA = { model: 'draft-a', reasoningEffort: 'high', sandbox: 'read-only' };
      const configB = { model: 'draft-b', reasoningEffort: 'low', sandbox: 'read-only' };
      assert.deepEqual(hub.getDraftState(a).pendingNewAccess[a].config, configA);
      await hub.getState({ windowId: b, workspacePath: dir });
      await api.dispatchApi('POST', '/api/settings', {}, { windowId: b, workspacePath: dir, draftConfig: configB });
      await assert.rejects(api.dispatchApi('POST', '/api/settings', {}, { windowId: b, draftConfig: { enabled: true } }), { statusCode: 400 });
      await assert.rejects(api.dispatchApi('POST', '/api/settings', {}, { windowId: b, draftConfig: { sandbox: 'unexpected' } }), { statusCode: 400 });
      assert.deepEqual(Object.keys(hub.getDraftState(a).pendingNewAccess), [a]);
      for (const enabled of [true, false, true]) hub.setConversationAccess({ windowId: b, pendingNewConversation: true, enabled });
      assert.deepEqual(hub.getDraftState(b).pendingNewAccess[b].config, configB);
      panel.window.sidecar.conversationId = 'first-a';
      await panel.poll();
      const savedA = hub.store.getConversationState('first-a');
      for (const key of Object.keys(configA)) assert.equal(savedA[key], configA[key]);
      assert.equal(savedA.enabled, null);
      assert.deepEqual(hub.getDraftState(a).pendingNewAccess, {});
      await assert.rejects(api.dispatchApi('POST', '/api/settings', {}, { windowId: a, draftConfig: configB }), { statusCode: 409 });
      const first = await hub.startAndWaitJob({ conversationId: 'first-b', windowId: b, cwd: dir, prompt: 'use first-turn draft' });
      assert.equal(first.status, 'completed');
      const start = requests.find(([method]) => method === 'thread/start')[1];
      assert.equal(start.model, configB.model);
      assert.deepEqual(start.config, { model_reasoning_effort: 'low' });
      assert.equal(start.sandbox, 'read-only');
      assert.equal(requests.find(([method]) => method === 'turn/start')[1].effort, 'low');
      assert.deepEqual(hub.getDraftState(b).pendingNewAccess, {});
      const next = await hub.getState({ conversationId: 'second-b', windowId: b, workspacePath: dir });
      assert.equal(next.conversationState.model, null);
      assert.equal(next.codexAccess.enabled, initial.defaultCodexEnabled);
      assert.deepEqual(hub.store.getSettings(), initial);
    } finally { await hub.shutdown(); }
  });
});

test('unsupported automatic efforts never reach app-server and fallback is recorded for explicit and server-selected models', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const requests = [];
    mockJobRpc(t, hub, async (method, params) => {
      requests.push([method, params]);
      if (method === 'thread/start') return { thread: { id: 'effort-thread' }, model: params.model || 'ultra-only' };
      if (method !== 'turn/start') throw new Error(method);
      setImmediate(() => completeTestTurn(hub, params.threadId, 'effort-turn'));
      return { turn: { id: 'effort-turn' } };
    });
    hub._configDefaults = { model: null, model_reasoning_effort: null };
    hub._modelsCache = [{ id: 'ultra-only', supportedReasoningEfforts: ['ultra'], defaultReasoningEffort: 'ultra' }];
    const run = (options = {}) => hub.startAndWaitJob({ conversationId: 'effort', cwd: dir, prompt: 'try effort', ...options });
    try {
      await hub.updateConversationState('effort', { enabled: true, sandbox: 'read-only', model: 'ultra-only', reasoningEffort: AGENT_AUTO });
      await assert.rejects(run(), (err) => err.statusCode === 422 && /ultra-only.*max/.test(err.message));
      assert.equal(requests.length, 0);
      await hub.updateConversationState('effort', { model: AGENT_AUTO });
      await assert.rejects(run({ model: 'ultra-only' }), { statusCode: 422 });
      assert.equal(requests.length, 0);
      hub._modelsCache.push({ id: 'compatible', supportedReasoningEfforts: ['low'] });
      for (const options of [{ model: 'ultra-only' }, {}]) {
        requests.length = 0;
        const result = await run(options);
        assert.equal(result.status, 'completed');
        const thread = requests.find(([method]) => method === 'thread/start')[1];
        if (options.model) assert.equal(thread.model, 'compatible');
        else assert.equal(thread.config, undefined);
        const turn = requests.find(([method]) => method === 'turn/start')[1];
        assert.deepEqual([turn.model, turn.effort], ['compatible', 'low']);
        assert.match(hub.getJobDetail(result.jobId).modelFallbackReason, /ultra-only.*compatible/);
      }
    } finally { await hub.shutdown(); }
  });
});

test('binding a provisional panel merges per-field welcome edits with newer capsule toggles and honors explicit resets', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    try {
      for (const i of [1, 2]) {
        const panel = 'panel-draft-' + i;
        const windowId = 'w-' + String(i).repeat(32);
        await hub.getState({ windowId: panel, workspacePath: dir });
        await hub.getState({ windowId, workspacePath: dir });
        const set = (id, patch) => hub.updateWelcomeConfig({ windowId: id, workspacePath: dir, draftConfig: patch });
        const toggle = (id, enabled) => hub.setConversationAccess({ windowId: id, pendingNewConversation: true, enabled, workspacePath: dir });
        toggle(panel, true);
        set(panel, { model: 'draft-model', reasoningEffort: 'high' });
        set(windowId, { reasoningEffort: 'low' });
        if (i === 1) toggle(windowId, false);
        else set(panel, { reasoningEffort: null });
        hub.bindPanelWindow(panel, windowId);
        const newState = await hub.getState({ conversationId: 'bound-' + i, windowId, workspacePath: dir });
        assert.equal(newState.conversationState.model, 'draft-model');
        assert.equal(newState.conversationState.reasoningEffort, i === 1 ? 'low' : null);
        assert.equal(newState.codexAccess.enabled, i === 2);
        assert.deepEqual(hub.getPendingNewAccessMap(), {});
      }
    } finally { await hub.shutdown(); }
  });
});

test('final token snapshots keep absent counters unknown and update the archive; repeated per-file patches share a single index entry', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, conversationId, notify, finish }) => {
    notify(500, 'thread/tokenUsage/updated', { tokenUsage: { total: { outputTokens: 5 } } });
    const partial = hub.store.getJob(jobId).tokenUsageScopes;
    assert.equal(partial.turnDelta.inputTokens, null);
    assert.equal(partial.turnDelta.cachedInputTokens, null);
    const patch = 'diff --git a/repeated b/repeated\n@@ -1 +1 @@\n-old\n+new\n';
    notify(700, 'turn/diff', { diff: patch + patch });
    notify(900, 'turn/completed', { turn: { id: 'speed-turn', status: 'completed', tokenUsage: { total: { inputTokens: 20, outputTokens: 9 } } } });
    await finish(1000);
    const job = hub.store.getJob(jobId);
    assert.equal(job.tokenUsageScopes.turnDelta.outputTokens, 9);
    assert.equal(job.tokenUsageScopes.turnDelta.cachedInputTokens, null);
    assert.deepEqual(job.turnChanges, [{ path: 'repeated', status: 'M', added: 2, removed: 2 }]);
    const panel = mountSidecarFixture(hub, conversationId);
    await panel.flush();
    const slot = panel.node('mon-inspector-slot');
    panel.node('diff-preview-toggle').dispatchEvent(new Event('click'));
    assert.equal(slot.querySelectorAll('[data-diff-file]').length, 1);
    assert.match(slot.innerHTML, /本轮增量 · Tokens: 输入 20[\s\S]*?\(缓存 暂无\)/);
    slot.querySelector('[data-diff-file]').dispatchEvent(new Event('click'));
    assert.equal(slot.querySelectorAll('[data-copy-diff-index]').length, 1);
    slot.querySelector('[data-copy-diff-index]').dispatchEvent(new Event('click'));
    await panel.flush();
    assert.equal(panel.copied.at(-1), patch + patch);
  });
});

test('a client arriving during idle daemon teardown waits for the old leader then starts a reachable replacement', async () => {
  await withTempDir(async (dataDir) => {
    const client = new HubClient({ role: 'late-arrival', dataDir });
    const paths = getBridgePaths(dataDir);
    const retiring = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 420)'], { stdio: 'ignore', windowsHide: true, cwd: dataDir });
    const previous = { AGY_CODEX_RECONNECT_GRACE_MS: process.env.AGY_CODEX_RECONNECT_GRACE_MS, CODEX_BIN: process.env.CODEX_BIN };
    let lease;
    try {
      await once(retiring, 'spawn');
      writeFileSync(paths.lockFile, JSON.stringify({ pid: retiring.pid }));
      process.env.AGY_CODEX_RECONNECT_GRACE_MS = '140';
      process.env.CODEX_BIN = process.execPath;
      lease = await client.ensureHub();
      assert.notEqual(lease.pid, retiring.pid);
      assert.equal(retiring.exitCode, 0);
      assert.equal((await client.callApi('/api/ping')).pid, lease.pid);
      await client.callApi('/api/client-heartbeat', { method: 'POST', body: { pid: process.pid } });
      client.unregisterClient();
      await until(() => !existsSync(paths.leaseFile));
    } finally {
      for (const [key, value] of Object.entries(previous)) {
        if (value === undefined) delete process.env[key]; else process.env[key] = value;
      }
      if (retiring.exitCode === null && !retiring.signalCode) retiring.kill();
      client.unregisterClient();
      if (lease && existsSync(paths.leaseFile) && JSON.parse(readFileSync(paths.leaseFile)).pid === lease.pid) {
        try { process.kill(lease.pid); } catch {}
      }
    }
  });
});

test('concurrent Sidecar requests share the authenticated lease probe', async (t) => {
  await withTempDir(async (dir) => {
    const client = new HubClient({ dataDir: dir });
    const gate = deferred();
    const probe = t.mock.method(client, '_pingLease', () => gate.promise);
    const pending = Promise.all(Array.from({ length: 8 }, () => client.ensureHub()));
    gate.resolve({ pid: process.pid, port: 1234 });
    assert.equal((await pending).length, 8);
    assert.equal(probe.mock.callCount(), 1);
    client.unregisterClient();
  });
});

test('two cold-start daemons cannot both replace the same stale leader lock', async () => {
  await withTempDir(async (dir) => {
    const paths = getBridgePaths(dir);
    writeJsonFixture(paths.lockFile, { pid: 2147483647 });
    const preload = join(dir, 'election.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs');
      const { join } = require('node:path');
      const dir = process.env.AGY_CODEX_DATA_DIR, name = process.env.FIXTURE_NAME;
      fs.writeFileSync(join(dir, name + '-started'), '');
      const waitFor = (marker) => {
        const deadline = Date.now() + 6000;
        while (!fs.existsSync(join(dir, marker)) && Date.now() < deadline)
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 10);
      };
      const remove = fs.rmSync;
      fs.rmSync = function(file, ...args) {
        if (file === join(dir, 'hub.lock') && fs.existsSync(file) && JSON.parse(fs.readFileSync(file)).pid === 2147483647) {
          fs.writeFileSync(join(dir, name + '-reaping'), '');
          waitFor(name + '-release');
          const result = remove(file, ...args);
          if (name === 'first') {
            fs.writeFileSync(join(dir, 'first-unlinked'), '');
            waitFor('first-publish');
          }
          return result;
        }
        return remove(file, ...args);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const children = [];
    const launch = (name) => {
      const child = spawn(process.execPath, ['--require', preload, join(PLUGIN_ROOT, 'bridge-daemon.mjs')], {
        cwd: dir, stdio: 'ignore', windowsHide: true,
        env: { ...process.env, AGY_CODEX_DATA_DIR: dir, AGY_CODEX_DISABLE_CDP: '1', CODEX_BIN: process.execPath, FIXTURE_NAME: name },
      });
      children.push({ child, exited: once(child, 'exit') });
      return child;
    };
    try {
      const first = launch('first');
      await until(() => existsSync(join(dir, 'first-reaping')));
      const second = launch('second');
      await until(() => existsSync(join(dir, 'second-started')));
      await delay(160);
      writeFileSync(join(dir, 'first-release'), '');
      await until(() => existsSync(join(dir, 'first-unlinked')));
      // Let the other contender retry while hub.lock is absent but the first owns the guard.
      await delay(350);
      assert.equal(existsSync(paths.lockFile), false);
      assert.equal(existsSync(paths.leaseFile), false);
      writeFileSync(join(dir, 'first-publish'), '');
      await until(() => existsSync(paths.leaseFile));
      assert.equal(readJson(paths.leaseFile).pid, first.pid);
      writeFileSync(join(dir, 'second-release'), '');
      await until(() => second.exitCode !== null || readJson(paths.leaseFile).pid !== first.pid);
      assert.equal(readJson(paths.leaseFile).pid, first.pid);
      assert.equal(readJson(paths.lockFile).pid, first.pid);
      assert.equal(second.exitCode, 0);
    } finally {
      writeFileSync(join(dir, 'first-publish'), '');
      for (const name of ['first', 'second']) writeFileSync(join(dir, name + '-release'), '');
      for (const { child } of children) if (child.exitCode === null && !child.signalCode) child.kill();
      await Promise.all(children.map(({ exited }) => exited));
    }
  });
});

test('two IDE windows displaying the same conversation receive only the running job attributable to each window', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const server = new HttpBridgeServer({ hub });
    const cid = 'shared-conversation';
    const draftWindow = 'panel-owner', owner = 'w-' + 'a'.repeat(32), other = 'w-' + 'b'.repeat(32);
    const started = deferred();
    mockJobRpc(t, hub, async (method) => {
      if (method === 'thread/start') return { thread: { id: 'owned-thread' } };
      if (method === 'turn/start') { started.resolve(); return { turn: { id: 'owned-turn' } }; }
      throw new Error(method);
    });
    await hub.updateConversationState(cid, { enabled: true, sandbox: 'read-only' });
    hub.observeWindow(draftWindow, { conversationId: cid });
    const done = hub.startAndWaitJob({ conversationId: cid, cwd: dir, prompt: 'Scoped running indicator' });
    try {
      await started.promise;
      const job = hub.store.listActiveJobs()[0];
      assert.equal(job.windowId, draftWindow);
      hub.observeWindow(owner, { conversationId: cid });
      hub.bindPanelWindow(draftWindow, owner);
      hub.observeWindow(other, { conversationId: cid });
      const state = async (windowId) => {
        const token = server.issueCapsuleToken(windowId, async () => ({ conversationId: cid }));
        return server.dispatchCapsuleApi(token, 'GET', '/api/state', {}, {});
      };
      assert.equal((await state(owner)).activeJobs.length, 1);
      assert.equal((await state(other)).activeJobs.length, 0);
      // Older records have no owner. An ambiguous legacy record cannot light both windows.
      hub.store.updateActiveJob(job.jobId, { windowId: null });
      assert.equal((await state(owner)).activeJobs.length, 0);
      assert.equal((await state(other)).activeJobs.length, 0);
    } finally {
      completeTestTurn(hub, 'owned-thread', 'owned-turn');
      await done;
      await hub.shutdown();
    }
  });
});

test('streaming slices keep UTF-16 byte order, split surrogate pairs, CRLF and a trailing empty line above 16 MiB', async () => {
  await withTempDir(async (dir) => {
    const line = '上😀' + 'z'.repeat(57) + '\r\n'; // U+4E0A contains a raw LF byte.
    const repeats = 140_000;
    for (const be of [false, true]) {
      const path = join(dir, be ? 'be.txt' : 'le.txt');
      // The BOM, filler line and LF leave the high surrogate at the end of the first chunk.
      const head = '\uFEFF' + 'x'.repeat(131_069) + '\n😀\r\n';
      const encode = (s) => be ? Buffer.from(s, 'utf16le').swap16() : Buffer.from(s, 'utf16le');
      writeFileSync(path, encode(head));
      const batch = encode(line.repeat(10_000));
      for (let i = 0; i < repeats; i += 10_000) appendFileSync(path, batch);
      appendFileSync(path, encode('尾行🧪\r\n'));
      assert.ok(statSync(path).size > 16 * 1024 ** 2);
      const tail = readFileSlice(path, { startLine: repeats + 3 });
      assert.equal(tail.encoding, be ? 'utf-16be' : 'utf-16le');
      assert.equal(tail.totalLines, repeats + 4);
      assert.equal(tail.content, `${repeats + 3}: 尾行🧪\n${repeats + 4}: `);
      assert.equal(readFileSlice(path, { startLine: 2, endLine: 2 }).content, '2: 😀');
      // Put CR exactly at the end of the decoder chunk, with the LF in the next read.
      writeFileSync(path, encode('\uFEFF' + 'x'.repeat(131_066) + '\n短行\r\n尾'));
      assert.equal(readFileSlice(path, { startLine: 2 }).content, '2: 短行\n3: 尾');
      writeFileSync(path, encode('中文'.repeat(25_000) + '\r\n末行'));
      assert.equal(readFileSlice(path, { startLine: 2 }).content, '2: 末行');
      writeFileSync(path, encode('中文上\r\nline two\n'));
      assert.equal(readFileSlice(path, { startLine: 1 }).content, '1: 中文上\n2: line two\n3: ');
    }
    const utf8 = join(dir, 'utf8.txt');
    writeFileSync(utf8, '\uFEFF' + 'x'.repeat(262_138) + '\n😀\r\n');
    const part = readFileSlice(utf8, { startLine: 2 });
    assert.equal(part.encoding, 'utf-8-bom');
    assert.equal(part.content, '2: 😀\n3: ');
    for (const encoding of ['utf-16le', 'utf-16be']) {
      const bytes = Buffer.from('上上', 'utf16le');
      writeFileSync(utf8, encoding === 'utf-16be' ? bytes.swap16() : bytes);
      const ambiguous = readFileSlice(utf8, { encoding });
      assert.equal(ambiguous.content, '1: 上上');
      assert.equal(ambiguous.totalLines, 1);
    }
  });
});

test('an 80 MiB newline-free file has a bounded, well-formed prefix under a 24 MiB V8 heap', async () => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'single.txt');
    writeFileSync(path, 'x'.repeat(2399) + '😀');
    const block = Buffer.alloc(1024 ** 2, 97);
    for (let n = 0; n < 80; n++) appendFileSync(path, block);
    const script = `import {readFileSlice} from ${JSON.stringify(pathToFileURL(join(PLUGIN_ROOT, 'lib/file-tools.mjs')).href)};
      const {content, totalLines, endLine} = readFileSlice(process.argv[1]);
      console.log(JSON.stringify({content, totalLines, endLine}));`;
    const result = JSON.parse(execFileSync(process.execPath, ['--max-old-space-size=24', '--input-type=module', '-e', script, path],
      { encoding: 'utf8', timeout: 20_000, windowsHide: true }));
    assert.deepEqual(result, { content: '1: ' + 'x'.repeat(2399) + ' ...[line truncated]', totalLines: 1, endLine: 1 });
  });
});

test('one attachment context probes metadata once per resolved file, then a separate call sees replacements', async (t) => {
  await withTempDir(async (dir) => {
    const path = join(dir, 'shared.txt');
    writeFileSync(path, '甲\n乙\n丙');
    const stat = fs.statSync;
    let probes = 0;
    const spy = t.mock.method(fs, 'statSync', (file, ...args) => {
      if (file === path) probes++;
      return stat(file, ...args);
    });
    syncBuiltinESMExports();
    try {
      const ctx = buildFileRefContext([{ path, startLine: 2, endLine: 2 }, { path: './shared.txt', startLine: 3 }, path], dir);
      assert.equal(probes, 1);
      assert.equal(ctx.inspectedFiles.length, 3);
      assert.match(ctx.contextBlock, /2: 乙[\s\S]+3: 丙/);
      writeFileSync(path, 'replacement\n');
      assert.equal(buildFileRefContext([path], dir).inspectedFiles[0].totalLines, 2);
      assert.equal(probes, 2);
    } finally { spy.mock.restore(); syncBuiltinESMExports(); }
  });
});

test('stream notifications mutate without cloning the job and public snapshots stay isolated', async (t) => {
  await withSpeedJob(t, async ({ hub, jobId, notify, finish }) => {
    const clones = t.mock.method(hub.store, '_cloneJob');
    const serialize = t.mock.method(JSON, 'stringify');
    for (let i = 0; i < 80; i++) {
      notify(i, 'item/agentMessage/delta', { itemId: 'reply', delta: '片' });
      notify(i, 'item/reasoning/textDelta', { itemId: 'reason', delta: '考' });
    }
    assert.equal(clones.mock.callCount(), 0);
    assert.equal(serialize.mock.calls.filter((call) => call.arguments[0]?.jobId === jobId).length, 0);
    serialize.mock.restore();
    const result = hub.store.updateActiveJob(jobId, { phase: 'responding' });
    assert.equal(result.liveText, '片'.repeat(80));
    result.steps.push({ label: 'outside edit' });
    assert.equal(hub.store.getActiveJob(jobId).steps.some((step) => step.label === 'outside edit'), false);
    await finish(100);
  });
});

test('capsule pushes, reads and click receipts use only the target window without global queries', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    t.mock.method(hub, '_refreshMetadata', async () => {});
    const srv = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: srv });
    const scope = { conversationId: 'current' };
    hub.upsertConversationMeta('private-other', { title: 'hidden-other' });
    const win = hub.observeWindow('w-one', scope);
    hub.store.createJob({ jobId: 'finished', windowId: win.windowId, conversationId: 'current' });
    hub.store.finishJob('finished', { status: 'failed', error: 'private detail' });
    hub.store.createJob({ jobId: 'live', windowId: win.windowId, conversationId: 'current', prompt: 'private detail' });
    hub.store.appendAction('live', 'command', 'read', 'README.md', 'private detail');
    hub.store.updateActiveJob('live', { speed: { avgTps: 12.3, samples: 2 } });
    hub.store.createJob({ jobId: 'unclaimed', cwd: dir });
    const spies = ['listConversationGroups', 'listConversationHistory', 'getAllConversationStates', 'listActiveJobs', '_readHistory', '_loadConversationRegistry']
      .map((name) => t.mock.method(hub.store, name));
    const pushed = [];
    const window = { __AGYCodexBridgeOverlay: { version: 'test', updateState: (state) => pushed.push(state) } };
    const document = { hasFocus: () => true, visibilityState: 'visible', getElementById: testCapsuleElement };
    injector._sessions.set('cdp', { wsUrl: 'cdp', windowId: win.windowId, close() {}, readTarget: async () => scope,
      evaluate: async (expr) => ({ result: { value: runInNewContext(expr, { document, window }) } }) });
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'cdp', url: 'https://localhost/c/current' }]);
    t.mock.method(injector, '_loadOverlaySource', () => ({ code: '', version: 'test' }));
    try {
      await injector.syncNow();
      assert.equal(pushed.length, 1);
      assert.equal(pushed[0].activeJobs[0].lastStep, '读取文件 · README.md');
      assert.equal(pushed[0].activeJobs[0].speed.avgTps, 12.3);
      const token = injector._sessions.get('cdp').capsuleToken;
      for (const [method, path, body] of [
        ['GET', '/api/state', {}], ['POST', '/api/access', { ...scope, enabled: true }],
        ['POST', '/api/capsule/visibility', { ...scope, capsuleVisible: false }], ['POST', '/api/refresh', scope],
      ]) {
        const state = await srv.dispatchCapsuleApi(token, method, path, {}, body);
        assert.deepEqual(Object.keys(state.conversationStates), ['current']);
        assert.equal(state.activeJobs.length, 1);
        assert.deepEqual(state.activeJobs[0].speed, { avgTps: 12.3 });
        assert.equal(state.activeJobs[0].lastStep, '读取文件 · README.md');
        assert.equal(state.history[0].status, 'failed');
        assert.doesNotMatch(JSON.stringify(state), /private detail|hidden-other|private-other/);
      }
      for (const spy of spies) assert.equal(spy.mock.callCount(), 0);
      for (const path of ['/api/storage/retention', '/api/history/pin']) {
        await assert.rejects(srv.dispatchCapsuleApi(token, 'POST', path, {}, {}), { statusCode: 403 });
      }
      for (const [method, path, query] of [['POST', '/api/reload', {}], ['GET', '/api/panel-bundle', {}], ['GET', '/api/state', { panelBundle: '1' }]]) {
        await assert.rejects(srv.dispatchCapsuleApi(token, method, path, query, {}), { statusCode: 403 });
      }
      const started = deferred(), finish = deferred();
      t.mock.method(hub, 'getModelsAndQuota', async () => { started.resolve(); await finish.promise; });
      const refresh = srv.dispatchCapsuleApi(token, 'POST', '/api/refresh', {}, scope);
      await started.promise;
      srv.revokeCapsuleToken(token);
      finish.resolve();
      await assert.rejects(refresh, { statusCode: 403 });
    } finally { await injector.dispose(); await hub.shutdown(); }
  });
});

test('panel polls by tab, backs off while hidden and refreshes immediately when visible', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const groups = t.mock.method(hub.store, 'listConversationGroups');
    const panel = mountSidecarFixture(hub, 'visible');
    const states = () => panel.reads.filter((r) => r.path === '/api/state');
    try {
      await panel.flush();
      await panel.poll();
      assert.deepEqual(states().map((r) => r.query.view), ['monitor', 'monitor']);
      await panel.showTab('settings');
      await panel.poll();
      assert.equal(states().at(-1).query.view, 'settings');
      assert.equal(groups.mock.callCount(), 0);
      const count = states().length;
      panel.document.visibilityState = 'hidden';
      panel.document.dispatchEvent(new Event('visibilitychange'));
      assert.equal(states().length, count);
      assert.ok(!panel.timers.has(1000) && !panel.timers.has(1600) && panel.timers.has(15_000));
      panel.timers.get(15_000)();
      await panel.flush();
      assert.equal(states().length, count + 1);
      panel.document.visibilityState = 'visible';
      panel.document.dispatchEvent(new Event('visibilitychange'));
      await panel.flush();
      assert.ok(panel.timers.has(1600) && !panel.timers.has(15_000));
      assert.equal(states().length, count + 2);
      assert.equal(groups.mock.callCount(), 0);
      await panel.showTab('history');
      assert.equal(groups.mock.callCount(), 1);
      await panel.showTab('monitor');
      await panel.poll();
      assert.equal(groups.mock.callCount(), 1);
    } finally { await hub.shutdown(); }
  });
});

test('slow detail reads coalesce to one latest version, and elapsed time alone preserves DOM nodes', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const cid = 'detail-conv', jobId = 'detail-job';
    hub.store.createJob({ conversationId: cid, jobId });
    const panel = mountSidecarFixture(hub, cid);
    const first = deferred(), last = deferred();
    try {
      await panel.flush();
      const fetch = panel.window.sidecar.fetch.bind(panel.window.sidecar);
      let requests = 0;
      panel.window.sidecar.fetch = async (path, options) => {
        const result = await fetch(path, options);
        if (path.startsWith('/api/job?')) await (++requests === 1 ? first.promise : last.promise);
        return result;
      };
      const slot = panel.node('mon-inspector-slot');
      const textarea = panel.node('wb-steer-input');
      for (const delta of ['v1', '-v2', '-v3']) {
        hub.store.appendLiveDelta(jobId, 'liveText', delta);
        await panel.poll();
      }
      assert.equal(requests, 1);
      first.resolve();
      await panel.flush();
      assert.equal(requests, 2);
      assert.doesNotMatch(slot.innerHTML, /reply-pre:detail-job">v1<\/div>/);
      last.resolve();
      await panel.flush();
      assert.match(slot.innerHTML, /v1-v2-v3/);
      const duration = slot.querySelector('[data-live-dur]');
      const copy = panel.node('btn-copy-prompt');
      const later = Date.now() + 6500;
      t.mock.method(Date, 'now', () => later);
      await panel.poll();
      assert.equal(slot.querySelector('[data-live-dur]'), duration);
      assert.equal(panel.node('btn-copy-prompt'), copy);
      assert.equal(panel.node('wb-steer-input'), textarea);
      assert.ok(parseFloat(duration.textContent) >= 6.5, duration.textContent);
      assert.equal(requests, 2);
    } finally { first.resolve(); last.resolve(); await hub.shutdown(); }
  });
});

test('the active manifest migrates once, then recovers running jobs and staged archives without enumerating historical details', async (t) => {
  await withTempDir(async (dir) => {
    const paths = getBridgePaths(dir);
    mkdirSync(paths.jobsDir);
    for (let i = 0; i < 350; i++) {
      writeJsonFixture(join(paths.jobsDir, `old-${i}.json`), { jobId: `old-${i}`, status: 'completed' });
    }
    writeJsonFixture(join(paths.jobsDir, 'legacy-live.json'), { jobId: 'legacy-live', status: 'running' });
    const store = new BridgeStore(dir);
    assert.equal(store.getJob('legacy-live').status, 'interrupted');
    assert.deepEqual(readJson(paths.activeJobsFile).jobIds, []);
    const active = store.createJob({ jobId: 'in-flight', conversationId: 'current', prompt: 'saved' });
    const pending = store.createJob({ jobId: 'staged', conversationId: 'current' });
    assert.deepEqual(readJson(paths.activeJobsFile).jobIds.sort(), ['in-flight', 'staged']);
    const final = { ...pending, status: 'completed', finishedAt: new Date().toISOString(), responseText: 'durable final' };
    writeJsonFixture(join(paths.pendingJobsDir, 'staged.json.pending'), final);
    writeJsonFixture(join(paths.pendingJobsDir, 'unlisted.json.pending'), { ...final, jobId: 'unlisted' });
    writeJsonFixture(join(paths.pendingJobsDir, 'no-owner.json.pending'), {
      ...final, jobId: 'no-owner', conversationId: null, cwd: dir,
    });
    const reads = [], lists = [];
    const read = fs.readFileSync, list = fs.readdirSync;
    const readSpy = t.mock.method(fs, 'readFileSync', (file, ...rest) => {
      if (dirname(file) === paths.jobsDir) reads.push(basename(file));
      return read(file, ...rest);
    });
    const listSpy = t.mock.method(fs, 'readdirSync', (path, ...rest) => {
      lists.push(path);
      return list(path, ...rest);
    });
    syncBuiltinESMExports();
    let recovered;
    try {
      recovered = new BridgeStore(dir);
      assert.deepEqual(reads, ['in-flight.json']);
      assert.ok(!lists.includes(paths.jobsDir));
      assert.ok(!lists.includes(paths.conversationsDir));
      reads.length = 0;
      new BridgeStore(dir);
      assert.deepEqual(reads, []);
    } finally { readSpy.mock.restore(); listSpy.mock.restore(); syncBuiltinESMExports(); }
    assert.equal(recovered.getJob(active.jobId).status, 'interrupted');
    assert.equal(recovered.getJob('no-owner').responseText, 'durable final');
    assert.deepEqual(readdirSync(paths.pendingJobsDir), []);
    assert.deepEqual(readJson(paths.activeJobsFile).jobIds, []);
    for (const id of ['staged', 'unlisted']) assert.equal(recovered.getJob(id).responseText, 'durable final');
    assert.equal(recovered.listConversationHistory('current').length, 3);
    assert.equal(readdirSync(paths.jobsDir).filter((n) => n.startsWith('old-')).length, 350);
  });
});

function writeJsonFixture(file, value) {
  writeFileSync(file, JSON.stringify(value));
}

test('retention previews exact bytes, rejects stale confirmations and protects pins across restart and bulk clear', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const post = (path, body) => server.dispatchApi('POST', path, {}, body);
    const api = '/api/storage/retention';
    const path = (id) => join(hub.store.paths.jobsDir, id + '.json');
    try {
      const now = Date.now();
      for (const [i, id] of ['pinned', 'old', 'new'].entries()) {
        hub.store.createJob({ jobId: id, conversationId: 'history', prompt: 'archive ' + id });
        hub.store.finishJob(id, { status: 'completed', responseText: id.repeat(500) });
        utimesSync(path(id), (now + i * 2000) / 1000, (now + i * 2000) / 1000);
      }
      const initial = await server.dispatchApi('GET', api);
      assert.deepEqual([initial.maxDetails, initial.fileCount, initial.totalBytes], [null, 0, 0]);
      const pin = (jobId, pinned) => post('/api/history/pin', { jobId, pinned });
      await pin('pinned', true);
      hub.store = new BridgeStore(dir);
      assert.equal(hub.store.listHistory().find((r) => r.jobId === 'pinned').pinned, true);
      hub.store.createJob({ jobId: 'running', conversationId: 'history' });
      const preview = () => post(api, { action: 'preview', maxDetails: 1 });
      const apply = (p) => post(api, { action: 'apply', maxDetails: p.maxDetails, previewToken: p.previewToken });
      const before = await preview();
      const bytes = statSync(path('old')).size;
      assert.deepEqual([before.fileCount, before.totalBytes], [1, bytes]);
      await assert.rejects(post(api, { action: 'apply', maxDetails: 1 }), { statusCode: 409 });
      await pin('old', true);
      await assert.rejects(apply(before), { statusCode: 409 });
      assert.equal(existsSync(path('old')), true);
      await pin('old', false);
      await assert.rejects(post(api, { action: 'preview', maxDetails: -1 }), { statusCode: 400 });
      await assert.rejects(pin('running', true), { statusCode: 409 });
      const result = await apply(await preview());
      assert.deepEqual(result, { clearedCount: 1, freedBytes: bytes });
      assert.equal(existsSync(path('old')), false);
      assert.equal(hub.store.listHistory().find((r) => r.jobId === 'old').detailAvailable, false);
      await pin('old', true); // Even a legacy or trimmed summary can be protected from bulk clear.
      assert.equal((await server.dispatchApi('GET', api)).fileCount, 0);
      assert.ok(['pinned', 'new', 'running'].every((id) => existsSync(path(id))));
      for (const scope of [{ conversationId: 'history' }, { scope: 'all' }]) {
        await post('/api/history/clear', scope);
        assert.equal(hub.store.getJob('pinned').pinned, true);
        assert.equal(hub.store.getJob('running').status, 'running');
      }
      assert.deepEqual(hub.store.listHistory().map((r) => r.jobId).sort(), ['old', 'pinned']);
      await pin('old', false);
      await pin('pinned', false);
      assert.equal((await post('/api/history/clear', { scope: 'all' })).clearedCount, 2);
      assert.equal(existsSync(path('pinned')), false);
    } finally { await hub.shutdown(); }
  });
});

test('the Sidecar pins history and reclaims only the confirmed preview while summaries remain readable', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const cid = 'ui-history';
    for (const id of ['keep', 'trim']) {
      hub.store.createJob({ conversationId: cid, jobId: id, prompt: id });
      hub.store.finishJob(id, { status: 'completed', responseText: 'summary ' + id, threadId: 'thread-' + id });
    }
    const panel = mountSidecarFixture(hub, cid, { nativeDialog: true });
    const { node } = panel;
    try {
      await panel.flush();
      await panel.showTab('history');
      const list = node('hist-list-slot');
      assert.equal(node('hist-inspector-slot').innerHTML, '');
      assert.equal(list.classList.contains('has-selection'), false);
      const styles = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/styles.css'), 'utf8');
      assert.doesNotMatch(styles, /#hist-list-slot\s*\{[^}]*max-height:\s*(?:\d|min\(|clamp\()/);
      assert.match(styles, /#hist-list-slot\.has-selection\s*\{[^}]*max-height:/);
      const entries = list.querySelectorAll('.history-entry');
      assert.equal(entries.length, 2);
      for (const entry of entries) {
        const id = entry.querySelector('[data-hist-id]').getAttribute('data-hist-id');
        const actions = entry.querySelector('.history-row-actions');
        const pin = actions.querySelector('[data-pin-job]');
        const menu = actions.querySelector('.history-actions');
        assert.equal(pin.parentElement, actions);
        assert.equal(menu.parentElement, actions);
        assert.equal(pin.getAttribute('data-pin-job'), id);
        assert.equal(pin.getAttribute('data-owner'), cid);
        assert.equal(pin.getAttribute('aria-pressed'), 'false');
        assert.equal(pin.textContent, '固定');
        assert.equal(menu.getAttribute('data-detail-key'), 'thread-menu:' + id);
        assert.deepEqual(menu.querySelectorAll('[data-thread-action]').map((button) => button.getAttribute('data-job')), [id, id]);
      }
      const pinButton = list.querySelector('[data-pin-job="keep"]');
      const click = new Event('click');
      Object.defineProperty(click, 'target', { value: { closest: (sel) => sel === '[data-pin-job]' ? pinButton : null } });
      node('hist-list-slot').dispatchEvent(click);
      await panel.flush();
      assert.match(list.innerHTML, /data-pin-job="keep" aria-pressed="true"[^>]*>已固定/);
      assert.equal(node('hist-inspector-slot').innerHTML, '');
      await panel.showTab('settings');
      const input = node('retention-limit');
      input.value = '0';
      input.dispatchEvent(new Event('input'));
      node('retention-preview').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.match(node('retention-size').textContent, /可回收 1 个文件/);
      const confirm = (attribute) => {
        node('retention-apply').dispatchEvent(new Event('click'));
        node('fixture-dialog').querySelector(attribute).dispatchEvent(new Event('click'));
      };
      confirm('[data-confirm-cancel]');
      await panel.flush();
      assert.equal(hub.store.getJob('trim').responseText, 'summary trim');
      confirm('[data-confirm-ok]');
      await panel.flush();
      assert.equal(hub.store.getJob('trim'), null);
      assert.ok(hub.store.getJob('keep').pinned);
      assert.match(node('toast-box').textContent, /已清理 1 个文件/);
      await panel.showTab('history');
      const select = new Event('click');
      Object.defineProperty(select, 'target', { value: { closest: (sel) => sel === '[data-hist-id]' ? { getAttribute: () => 'trim' } : null } });
      node('hist-list-slot').dispatchEvent(select);
      await panel.flush();
      assert.equal(node('hist-list-slot').classList.contains('has-selection'), true);
      assert.match(node('hist-inspector-slot').innerHTML, /仅存历史摘要[\s\S]+summary trim/);
      assert.doesNotMatch(node('hist-inspector-slot').innerHTML, /加载失败/);
      const collapse = node('hist-inspector-slot').querySelector('.reply-head').querySelector('#hist-collapse-detail');
      assert.equal(collapse.textContent, '收起详情');
      collapse.dispatchEvent(new Event('click'));
      await panel.poll();
      assert.equal(node('hist-list-slot').classList.contains('has-selection'), false);
      assert.equal(node('hist-inspector-slot').innerHTML, '');
      assert.equal(node('live-control-slot').innerHTML, '');
      assert.equal(panel.document.activeElement.getAttribute('data-hist-id'), 'trim');
    } finally { await hub.shutdown(); }
  });
});

test('installer validates the stage, hot-syncs an occupied target and rolls back failed updates', async () => {
  await withInstallerFixture(({ source, target, run, geminiDir }) => {
    writeFixtureFile(target, 'plugin.json', '{"old":true}');
    writeFixtureFile(target, 'assets/logo.svg', Buffer.from([0, 255, 1]));
    writeFixtureFile(target, 'assets/extra.txt/retired.log', 'old directory contents');
    writeFixtureFile(target, 'sidecars', 'formerly a file');
    writeFixtureFile(target, 'lib/store.mjs', 'old store');
    writeFixtureFile(target, 'lib/obsolete.mjs', 'old bytes');
    writeFixtureFile(target, 'rules/private.local.md', 'private bytes');
    writeFixtureFile(target, '.git/config', 'old checkout');
    writeFixtureFile(target, 'retired/.git/config', 'nested checkout');
    writeFixtureFile(target, 'retired/old.tmp', 'old temporary file');
    mkdirSync(join(target, 'obsolete/empty'), { recursive: true });
    writeFixtureFile(source, 'rules/private.local.md', 'distribution rule');
    writeFixtureFile(source, 'assets/extra.txt', 'extra distribution asset');
    const snapshot = () => readdirSync(target, { recursive: true }).sort().map((rel) => {
      const file = join(target, rel);
      return [rel, statSync(file).isDirectory() ? null : readFileSync(file)];
    });
    const original = snapshot();
    const checkOld = () => {
      assert.deepEqual(snapshot(), original);
      assert.deepEqual(readdirSync(dirname(target)), [basename(target)]);
    };
    const preload = join(geminiDir, 'fail.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs');
      const { join, dirname, basename, sep } = require('node:path');
      const target = join(process.env.ANTIGRAVITY_GEMINI_DIR, 'config', 'plugins', 'agy-codex-bridge');
      const mode = process.env.FIXTURE_FAIL;
      const fail = (code = 'EBUSY', operation = mode) => { throw Object.assign(new Error('simulated ' + operation), { code }); };
      const { cpSync, renameSync, unlinkSync } = fs;
      fs.cpSync = function(src, dest, ...rest) {
        if (basename(dest) === 'next' && mode === 'copy') {
          if (dirname(dirname(dest)) !== dirname(target)) throw Error('stage is not a sibling on the destination volume');
          fs.mkdirSync(dest);
          fs.writeFileSync(join(dest, 'partial'), 'partial');
          fail();
        }
        const result = cpSync(src, dest, ...rest);
        if (basename(dest) === 'next' && mode === 'corrupt') {
          fs.writeFileSync(join(dest, 'assets/extra.txt'), 'corrupt fixture bytes');
        }
        if (src === target && basename(dest) === 'previous') {
          if (fs.existsSync(join(dest, '.git')) || fs.existsSync(join(dest, 'rules/private.local.md'))) throw Error('private backup entry');
          if (mode === 'backup') fs.writeFileSync(join(dest, 'lib/obsolete.mjs'), 'damaged backup');
        }
        return result;
      };
      let added = false, replaced = false, locked;
      fs.unlinkSync = function(file) {
        if (mode === 'delete' && file === join(target, 'lib/obsolete.mjs')) fail();
        return unlinkSync(file);
      };
      fs.renameSync = function(src, dest) {
        const code = { occupied: 'EBUSY', write: 'EBUSY', delete: 'EPERM', verify: 'EACCES', backup: 'EBUSY', rename: 'EIO' }[mode];
        if (src === target && basename(dest) === 'previous' && code) fail(code, mode === 'rename' ? mode : 'occupied directory');
        if (dest === target && basename(src) === 'next' && mode === 'activate') fail();
        if (mode === 'write' && dest.startsWith(target + sep)) {
          const exists = fs.existsSync(dest);
          if (added && replaced && exists) locked ??= dest;
          if (dest === locked) fail();
          const result = renameSync(src, dest);
          if (exists) replaced = true;
          else added = true;
          return result;
        }
        const result = renameSync(src, dest);
        if (mode === 'verify' && dest === join(target, 'assets/extra.txt')) fs.writeFileSync(dest, 'corrupt installed bytes');
        return result;
      };
      require('node:module').syncBuiltinESMExports();
    `);
    const inject = (failure, status = 1) => run('install', status, { NODE_OPTIONS: '--require ' + JSON.stringify(preload), FIXTURE_FAIL: failure });
    for (const failure of ['copy', 'rename', 'activate', 'write', 'delete']) {
      const output = inject(failure);
      assert.ok(output.includes('simulated ' + failure), output);
      checkOld();
    }
    for (const [failure, message] of [
      ['corrupt', /Staged entry differs from source: .*extra\.txt/],
      ['backup', /Backup entry differs from installation: .*obsolete\.mjs/],
      ['verify', /Synchronized entry differs from .*extra\.txt/],
    ]) {
      assert.match(inject(failure), message);
      checkOld();
    }
    const core = join(source, 'lib/execution-policy.mjs');
    const valid = readFileSync(core);
    writeFileSync(core, 'export const = broken;');
    assert.match(run('install', 1), /Syntax check failed/);
    checkOld();
    writeFileSync(core, valid);
    const output = inject('occupied', 0);
    assert.match(output, /EBUSY.*synchronizing files in place/);
    assert.ok(output.includes(`[install] Installed AGY-Codex-Bridge -> ${target}`));
    assert.deepEqual(readFileSync(join(target, 'lib/execution-policy.mjs')), valid);
    for (const rel of ['plugin.json', 'assets/logo.svg', 'assets/extra.txt', 'lib/store.mjs', 'sidecars/panel/main.mjs']) {
      assert.deepEqual(readFileSync(join(target, rel)), readFileSync(join(source, rel)), rel);
    }
    for (const rel of ['lib/obsolete.mjs', 'obsolete', 'retired/old.tmp']) assert.ok(!existsSync(join(target, rel)), rel);
    assert.equal(readFileSync(join(target, 'rules/private.local.md'), 'utf8'), 'private bytes');
    assert.equal(readFileSync(join(target, '.git/config'), 'utf8'), 'old checkout');
    assert.equal(readFileSync(join(target, 'retired/.git/config'), 'utf8'), 'nested checkout');
    assert.deepEqual(readdirSync(dirname(target)), [basename(target)]);
  });
});

test('thread instructions follow the host and fullResponseFile points at the persisted job on each platform', async (t) => {
  assert.match(largeFileInstructions('win32'), /PowerShell.*node -e/);
  for (const os of ['linux', 'darwin']) {
    assert.match(largeFileInstructions(os), /sed -n.*node -e/);
    assert.doesNotMatch(largeFileInstructions(os), /Windows|PowerShell/);
  }
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    let seq = 0;
    const instructions = [];
    mockJobRpc(t, hub, async (method, params) => {
      if (method === 'thread/start' || method === 'thread/resume') {
        instructions.push(params.developerInstructions);
        return { thread: { id: 'platform-thread' } };
      }
      assert.equal(method, 'turn/start');
      return completeTestTurn(hub, 'platform-thread', 'turn-' + ++seq);
    });
    await hub.updateConversationState('platform', { enabled: true, sandbox: 'read-only' });
    try {
      for (let i = 0; i < 2; i++) {
        const result = await hub.startAndWaitJob({ conversationId: 'platform', sessionKey: 'platform', cwd: dir, prompt: 'fixture' });
        assert.equal(result.status, 'completed');
        assert.equal(result.fullResponseFile, join(hub.store.paths.jobsDir, result.jobId + '.json'));
        assert.equal(readJson(result.fullResponseFile).jobId, result.jobId);
      }
      assert.deepEqual(instructions, [largeFileInstructions(process.platform), largeFileInstructions(process.platform)]);
    } finally { await hub.shutdown(); }
  });
});

test('retiring a real app-server closes a live descendant in the spawned process tree', async () => {
  const listener = createTcpServer();
  const connected = once(listener, 'connection');
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  let parent, socket, descendant;
  const childCode = "require('node:net').connect(+process.argv[1], '127.0.0.1', function () { this.write(String(process.pid) + '\\n'); });";
  const serverCode = `
    require('node:child_process').spawn(process.execPath, ['-e', ${JSON.stringify(childCode)}, process.argv[1]], { stdio: 'ignore' });
    require('node:readline').createInterface({input: process.stdin}).on('line', (line) => {
      const req = JSON.parse(line);
      if (req.id) process.stdout.write(JSON.stringify({id: req.id, result: {}}) + '\\n');
    });
    setInterval(() => {}, 1000);
  `;
  const client = new CodexAppClient({ spawnProcess(_cmd, _args, opts) {
    assert.equal(opts.detached, process.platform !== 'win32');
    parent = spawn(process.execPath, ['-e', serverCode, String(listener.address().port)], opts);
    return parent;
  } });
  try {
    const ready = client.ensureStarted();
    [socket] = await connected;
    const [data] = await once(socket, 'data');
    descendant = Number(String(data).trim());
    assert.ok(Number.isInteger(descendant) && descendant > 0 && parent.pid !== descendant);
    if (process.platform !== 'win32') {
      const group = execFileSync('ps', ['-o', 'pgid=', '-p', String(descendant)], { encoding: 'utf8' }).trim();
      assert.equal(Number(group), parent.pid);
    }
    await ready;
    let socketError;
    socket.on('error', (err) => { socketError = err; });
    await client.shutdown();
    await until(() => socket.destroyed);
    if (socketError) assert.equal(socketError.code, 'ECONNRESET');
    assert.equal(socket.destroyed, true);
    assert.equal(client.isRunning, false);
  } finally {
    socket?.destroy();
    if (parent?.exitCode === null && !parent.signalCode) parent.kill('SIGKILL');
    if (descendant) { try { process.kill(descendant, 'SIGKILL'); } catch {} }
    listener.close();
  }
});

test('structured protocol actions and targets round-trip to the panel alongside legacy label-only steps', async (t) => {
  assert.deepEqual(commandStep({ command: 'list', commandActions: [{ type: 'listFiles', path: 'source' }] }),
    { kind: 'command', action: 'listFiles', target: 'source', command: 'list' });
  assert.equal(formatStepLabel({ label: '归档的旧标签' }), '归档的旧标签');
  await withSpeedJob(t, async ({ hub, conversationId, jobId, notify, finish }) => {
    const raw = 'custom-tool --fixture showPicker';
    for (const [time, item] of [[10, { type: 'commandExecution', id: 'semantic', command: raw,
      commandActions: [{ type: 'read', path: '示例 & 文件.txt' }], aggregatedOutput: 'Sidecar fixture' }],
      [20, { type: 'commandExecution', id: 'generic', command: raw, aggregatedOutput: 'Popover regression' }],
      [30, { type: 'webSearch', id: 'web', query: 'example query' }]]) {
      notify(time, 'item/completed', { item });
    }
    notify(31, 'item/started', { item: { type: 'commandExecution', id: 'partial', command: 'scan',
      parsedCmd: [{ type: 'search', query: '关键字' }] } });
    notify(32, 'item/completed', { item: { type: 'commandExecution', id: 'partial', exitCode: 0 } });
    notify(33, 'item/commandExecution/outputDelta', { itemId: 'only-output', delta: 'output' });
    hub.store.appendStep(jobId, 'command', '归档的旧标签', 'original text');
    await finish(40);
    const steps = hub.store.getJob(jobId).steps;
    const view = (id) => {
      const { kind, action, target, label } = steps.find((s) => s.key === id);
      return [kind, action, target, label];
    };
    assert.deepEqual(view('cmd_semantic'), ['command', 'read', '示例 & 文件.txt', '读取文件 · 示例 & 文件.txt']);
    assert.deepEqual(view('cmd_generic'), ['command', 'execute', raw, '执行命令 · ' + raw]);
    assert.deepEqual(view('cmd_partial'), ['command', 'search', '关键字', '搜索代码 · 关键字']);
    assert.deepEqual(view('cmd_only-output'), ['command', 'execute', '', '执行命令']);
    assert.deepEqual(view('webSearch_web'), ['webSearch', 'searchWeb', 'example query', '搜索网页 · example query']);
    const panel = mountSidecarFixture(hub, conversationId);
    await panel.flush();
    assert.match(panel.node('mon-inspector-slot').innerHTML, /读取文件 · 示例 &amp; 文件.txt/);
    assert.match(panel.node('mon-inspector-slot').innerHTML, /归档的旧标签/);
    assert.doesNotMatch(panel.node('mon-inspector-slot').innerHTML, /实机测试|测试悬浮胶囊/);
  });
});

test('Diff parsing is lazy and shared by redraw, copy and expansion until the text changes', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    let parse;
    const panel = mountSidecarFixture(hub, 'lazy', {
      script: panelSource().replace("'use strict';", "'use strict'; splitUnifiedDiff = window.sidecar.trace(splitUnifiedDiff);"),
      sidecar: { trace(fn) { parse = t.mock.fn(fn); return parse; } },
    });
    const diff = 'diff --git a/file b/file\n--- a/file\n+++ b/file\n@@ -1 +1 @@\n-old\n+new\n';
    try {
      for (const [i, text] of [diff, diff + '+changed\n'].entries()) {
        const id = 'lazy-' + i;
        hub.store.createJob({ jobId: id, conversationId: 'lazy' });
        hub.store.updateActiveJob(id, { diffText: text });
        await panel.poll();
        hub.store.finishJob(id, { status: 'completed', diffText: text });
        await panel.poll();
        assert.equal(parse.mock.callCount(), i);
        panel.node('diff-preview-toggle').dispatchEvent(new Event('click'));
        const slot = panel.node('mon-inspector-slot');
        slot.querySelector('[data-diff-file]').dispatchEvent(new Event('click'));
        panel.node('diff-wrap').dispatchEvent(new Event('click'));
        slot.querySelector('[data-copy-diff-index]').dispatchEvent(new Event('click'));
        panel.node('diff-preview-toggle').dispatchEvent(new Event('click'));
        panel.node('diff-preview-toggle').dispatchEvent(new Event('click'));
        assert.equal(parse.mock.callCount(), i + 1);
        assert.equal(panel.copied.at(-1), text);
      }
    } finally { await hub.shutdown(); }
  });
});

test('panel, capsule, connection messages and usage guides use the on-demand labels', () => {
  for (const file of ['sidecars/panel/web/app.js', 'sidecars/panel/overlay-client.js', 'lib/hub-service.mjs',
    'README.md', 'rules/AGENTS.md', 'skills/codex-bridge/SKILL.md']) {
    const source = readFileSync(join(PLUGIN_ROOT, file), 'utf8');
    assert.match(source, /按需分配/, file);
    assert.doesNotMatch(source, /由 Gemini 智能选择|智能选模|智能调档|智能≤/, file);
  }
});

test('the installed rule and skill share the complete dispatch decision table', () => {
  const docs = ['rules/AGENTS.md', 'skills/codex-bridge/SKILL.md'].map((file) => readFileSync(join(PLUGIN_ROOT, file), 'utf8'));
  const tables = docs.map((doc) => doc.match(/## 调度决策表\r?\n\r?\n((?:\|[^\r\n]*\r?\n?)+)/)?.[1].trim());
  assert.ok(tables[0]);
  assert.equal(tables[0], tables[1]);
  const rows = tables[0].split(/\r?\n/).slice(2);
  assert.equal(rows.length, 4);
  assert.match(rows[0], /conversationId.*windowId.*codex_models.*codex_run/);
  assert.match(rows[1], /归属有歧义.*保留草稿待领/);
  assert.match(rows[2], /模型支持集.*max.*交集/);
  assert.match(rows[3], /forceModel.*仅覆盖.*沙盒.*ask.*review.*只读/);
});

test('failed initial detail and interrupted archive commits preserve the manifest and the first terminal response', async (t) => {
  await withTempDir((dir) => {
    const store = new BridgeStore(dir);
    const failure = () => { throw Object.assign(new Error('fixture file occupied'), { code: 'EBUSY' }); };
    const initial = t.mock.method(store, '_persistJobFile', failure);
    assert.throws(() => store.createJob({ jobId: 'retry', conversationId: 'scope' }), { code: 'EBUSY' });
    assert.equal(store.activeJobCount, 0);
    assert.deepEqual(readJson(store.paths.activeJobsFile).jobIds, []);
    initial.mock.restore();
    store.createJob({ jobId: 'retry', conversationId: 'scope' });
    const index = t.mock.method(store, '_writeHistory', failure);
    assert.throws(() => store.finishJob('retry', { status: 'completed', responseText: 'durable reply' }), { code: 'EBUSY' });
    assert.deepEqual(readJson(store.paths.activeJobsFile).jobIds, ['retry']);
    assert.equal(readJson(join(store.paths.pendingJobsDir, 'retry.json.pending')).responseText, 'durable reply');
    index.mock.restore();
    const archived = store.finishJob('retry', { status: 'failed', error: 'later retry error' });
    assert.deepEqual([archived.status, archived.responseText, archived.error], ['completed', 'durable reply', null]);
    assert.deepEqual(readJson(store.paths.activeJobsFile).jobIds, []);
    assert.deepEqual(readdirSync(store.paths.pendingJobsDir), []);
    const restarted = new BridgeStore(dir);
    assert.equal(restarted.getJob('retry').responseText, 'durable reply');
    assert.equal(restarted.listConversationHistory('scope').length, 1);
  });
});

test('a locked archive index releases live jobs and retries the original result without losing recovery intents', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const { store } = hub;
    mockJobRpc(t, hub, async (method, p) => {
      if (method !== 'turn/start') return { thread: { id: p.threadId || 'archive-thread' } };
      hub.client.emit('notification', { method: 'item/agentMessage/delta', params: { threadId: p.threadId, turnId: 'T', delta: 'first reply' } });
      return completeTestTurn(hub, p.threadId, 'T');
    });
    await hub.updateConversationState('chat', configA);
    const lock = t.mock.method(store, '_writeHistory', () => { throw Object.assign(new Error('index occupied'), { code: 'EBUSY' }); });
    try {
      const result = await hub.startAndWaitJob({ cwd: dir, conversationId: 'chat', sessionKey: 'session', prompt: 'fixture' });
      assert.equal(result.status, 'completed');
      assert.equal(result.response, 'first reply');
      assert.equal(result.fullResponseFile, null);
      assert.equal(result.archivePending, true);
      assert.equal(store.activeJobCount, 0);
      assert.deepEqual(store.listActiveJobs(), []);
      assert.equal(hub._threadOwners.size + hub._sessionOwners.size + hub._jobRuntime.size, 0);
      store.createJob({ jobId: 'other', conversationId: 'chat' });
      assert.deepEqual(new Set(readJson(store.paths.activeJobsFile).jobIds), new Set(['other', result.jobId]));
      assert.equal(store.previewRetention(0).fileCount, 0);
      lock.mock.restore();
      store.finishJob('other', { status: 'completed' });
      await until(() => readJson(store.paths.activeJobsFile).jobIds.length === 0);
      const saved = await hub.waitJob(result.jobId);
      assert.equal(readJson(saved.fullResponseFile).responseText, 'first reply');
      assert.equal(saved.error, null);
      assert.deepEqual(readdirSync(store.paths.pendingJobsDir), []);
      assert.equal(store.listConversationHistory('chat').length, 2);
    } finally { lock.mock.restore(); await hub.shutdown(); }
  });
});

test('boot serves staged results and interrupted jobs while their history index is still occupied', async (t) => {
  await withTempDir(async (dir) => {
    const before = new BridgeStore(dir);
    const paths = before.paths;
    const original = before.createJob({ jobId: 'legacy-staged', conversationId: 'locked' });
    before.createJob({ jobId: 'crashed', conversationId: 'locked' });
    before.createJob({ jobId: 'other', conversationId: 'free' });
    const legacyStage = join(paths.jobsDir, 'legacy-staged.json.pending');
    writeJsonFixture(legacyStage, { ...original, status: 'completed', responseText: 'first reply', finishedAt: new Date().toISOString() });
    const index = getConversationStoragePaths(dir, 'locked').historyFile;
    const write = BridgeStore.prototype._writeHistory;
    const lock = t.mock.method(BridgeStore.prototype, '_writeHistory', function (file, rows) {
      if (file === index) throw Object.assign(new Error('occupied index'), { code: 'EBUSY' });
      return write.call(this, file, rows);
    });
    let store;
    try {
      store = new BridgeStore(dir);
      assert.equal(store.getJob('legacy-staged').responseText, 'first reply');
      assert.equal(store.getJob('crashed').status, 'interrupted');
      assert.equal(store.getJob('other').archivePending, undefined);
      assert.deepEqual([store.pendingArchiveCount, store.activeJobCount], [2, 0]);
      store.createJob({ jobId: 'live-now', conversationId: 'free' });
      assert.deepEqual(readJson(paths.activeJobsFile).jobIds.sort(), ['crashed', 'legacy-staged', 'live-now']);
    } finally { lock.mock.restore(); }
    await until(() => store.pendingArchiveCount === 0);
    assert.equal(existsSync(legacyStage), false);
    assert.deepEqual(readJson(paths.activeJobsFile).jobIds, ['live-now']);
    assert.equal(store.getJob('legacy-staged').responseText, 'first reply');
    assert.equal(store.listConversationHistory('locked').length, 2);
  });
});

test('clearing history keeps the row and last result of an occupied detail available for retry', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    const { store } = hub;
    const api = new HttpBridgeServer({ hub });
    for (const jobId of ['free', 'busy']) {
      store.createJob({ jobId, conversationId: 'chat' });
      store.finishJob(jobId, { status: 'failed', error: jobId });
    }
    const remove = fs.rmSync;
    const lock = t.mock.method(fs, 'rmSync', (file, opts) => {
      if (file === join(store.paths.jobsDir, 'busy.json')) throw Object.assign(new Error('occupied'), { code: 'EBUSY' });
      return remove(file, opts);
    });
    syncBuiltinESMExports();
    const clear = () => api.dispatchApi('POST', '/api/history/clear', {}, { conversationId: 'chat' });
    try {
      assert.deepEqual(await clear(), { ok: true, clearedCount: 1, failedCount: 1 });
      assert.deepEqual(store.listHistory().map((row) => row.jobId), ['busy']);
      assert.equal(store.getConversationState('chat').lastResult.status, 'failed');
    } finally { lock.mock.restore(); syncBuiltinESMExports(); }
    assert.deepEqual(await clear(), { ok: true, clearedCount: 1 });
    assert.equal(store.getConversationState('chat').lastResult, null);
    await hub.shutdown();
  });
});

test('retention reports only freed bytes when a detail is occupied and a fresh preview can retry it', async (t) => {
  await withTempDir((dir) => {
    const store = new BridgeStore(dir);
    const files = ['open', 'closed'].map((jobId) => {
      store.createJob({ jobId, conversationId: 'scope' });
      store.finishJob(jobId, { status: 'completed' });
      return join(store.paths.jobsDir, jobId + '.json');
    });
    const preview = store.previewRetention(0);
    const sizes = files.map((file) => statSync(file).size);
    const remove = fs.rmSync;
    const lock = t.mock.method(fs, 'rmSync', (path, ...args) => {
      if (path === files[0]) throw Object.assign(new Error('fixture lock'), { code: 'EBUSY' });
      return remove(path, ...args);
    });
    syncBuiltinESMExports();
    try {
      assert.deepEqual(store.applyRetention(preview), { clearedCount: 1, freedBytes: sizes[1], failedCount: 1 });
    } finally { lock.mock.restore(); syncBuiltinESMExports(); }
    const retry = store.previewRetention();
    assert.deepEqual([retry.fileCount, retry.totalBytes], [1, sizes[0]]);
    assert.throws(() => store.applyRetention(preview), { statusCode: 409 });
    assert.deepEqual(store.applyRetention(retry), { clearedCount: 1, freedBytes: sizes[0] });
    assert.equal(store.listConversationHistory('scope').filter((row) => !row.detailAvailable).length, 2);
  });
});

test('Sidecar serves a classic self-contained /app.js bundle compatible with SafeContentFrame blob documents', async () => {
  const pages = new Map();
  class Response {
    constructor(body, opts = {}) { Object.assign(this, { body, ...opts }); }
  }
  class SidecarApp {
    page(path, handler) { pages.set(path, handler); }
    api() {}
    async run() {}
  }
  class HubClient {
    async ensureHub() {}
    async callApi() { return {}; }
  }
  const mainPath = join(PLUGIN_ROOT, 'sidecars/panel/main.mjs');
  const main = readFileSync(mainPath, 'utf8')
    .replace(/^import .+;\r?$/gm, '')
    .replace('fileURLToPath(import.meta.url)', JSON.stringify(mainPath));
  await runInNewContext('(async () => {' + main + '\n})()', {
    SidecarApp, Response, HubClient, loadPanelBundle, existsSync, readFileSync, dirname, join, URLSearchParams, process: { on() {} },
  });

  assert.deepEqual([...pages.keys()].sort(), ['/', '/app.js', '/logo.svg', '/styles.css']);
  const indexRes = pages.get('/')();
  assert.match(indexRes.body, /<script src="\/app\.js"><\/script>/);
  assert.doesNotMatch(indexRes.body, /<script[^>]*type="module"/i);

  const scriptRes = pages.get('/app.js')();
  assert.equal(scriptRes.body, loadPanelBundle().script);
  assert.equal(pages.get('/styles.css')().body, loadPanelBundle().css);
  assert.equal(scriptRes.headers['Cache-Control'], 'no-store');
  assert.equal(pages.get('/styles.css')().headers['Cache-Control'], 'no-store');
  assert.equal(scriptRes.contentType, 'application/javascript; charset=utf-8');
  assert.doesNotMatch(scriptRes.body, /^\s*(?:import|export)\s+/m);
  new Function(scriptRes.body);

  const fixture = createMarkupFixture();
  const markup = fixture.create('app');
  const reads = [];
  const document = Object.assign(new EventTarget(), {
    documentElement: fixture.create('html', 'html'),
    getElementById: fixture.getElementById,
    querySelectorAll: (selector) => markup.querySelectorAll(selector),
  });
  const window = Object.assign(new EventTarget(), {
    parent: {},
    location: new URL('blob:null/sidecar-panel-frame'),
    __ANTIGRAVITY_SIDECAR_SEARCH__: '?conversationId=conv-blob&project=proj-blob',
    sidecar: {
      conversationId: 'conv-blob',
      async fetch(path) {
        const parsed = new URL(path, 'http://127.0.0.1');
        reads.push({ pathname: parsed.pathname, query: Object.fromEntries(parsed.searchParams) });
        return globalThis.Response.json({
          settings: {},
          codexAccess: { enabled: false, conversationId: 'conv-blob' },
          models: [],
          activeJobs: [],
          conversationId: 'conv-blob',
          conversationStates: {},
          conversationActiveJobs: [],
          conversationHistory: [],
          conversationGroups: [],
          threads: [],
        });
      },
    },
  });
  runInNewContext(scriptRes.body, {
    document, window, URL, URLSearchParams, performance,
    CSS: { escape: (id) => id },
    navigator: { clipboard: { writeText: async () => {} } },
    setInterval() { return 1; },
    clearInterval() {},
    setTimeout() { return 1; },
    clearTimeout() {},
  });
  await new Promise((r) => setImmediate(r));
  assert.match(markup.innerHTML, /class="topbar"/);
  assert.equal(reads[0]?.pathname, '/api/state');
  assert.equal(reads[0]?.query.conversationId, 'conv-blob');
  assert.equal(reads[0]?.query.project, 'proj-blob');
});

test('runtime hashes follow content and file membership across roots and unchanged polls reuse cached bytes', async (t) => {
  await withInstallerFixture(({ source }) => {
    const code = computeDaemonCodeHash(source);
    const bundle = loadPanelBundle(source);
    assert.match(code, /^[a-f0-9]{64}$/);
    assert.equal(code, computeDaemonCodeHash(PLUGIN_ROOT));
    assert.equal(bundle.version, getPanelAssetsVersion(PLUGIN_ROOT));
    assert.match(bundle.version, /^[a-f0-9]{16}$/);
    assert.ok(bundle.script.includes('window.__AGY_BRIDGE_PANEL_VERSION__ = ' + JSON.stringify(bundle.version)));
    const read = t.mock.method(fs, 'readFileSync');
    syncBuiltinESMExports();
    try {
      assert.equal(code, computeDaemonCodeHash(source));
      assert.equal(bundle, loadPanelBundle(source));
      assert.equal(bundle.version, getPanelAssetsVersion(source));
      assert.equal(read.mock.callCount(), 0);
    } finally { read.mock.restore(); syncBuiltinESMExports(); }

    const extra = join(source, 'lib', 'extra.mjs');
    writeFileSync(extra, 'export const extra = 1;');
    assert.notEqual(computeDaemonCodeHash(source), code);
    rmSync(extra);
    assert.equal(computeDaemonCodeHash(source), code);
    const panelFiles = ['sidecars/panel/web/styles.css', 'sidecars/panel/web/unified-diff.mjs',
      'lib/step-format.mjs', 'sidecars/panel/web/render-helpers.mjs', 'sidecars/panel/web/app.js'];
    for (const file of panelFiles) {
      const path = join(source, file), bytes = readFileSync(path);
      appendFileSync(path, '\n/* version change */');
      assert.notEqual(getPanelAssetsVersion(source), bundle.version, file);
      assert.equal(computeDaemonCodeHash(source) !== code, file.startsWith('lib/'), file);
      writeFileSync(path, bytes);
      assert.equal(getPanelAssetsVersion(source), bundle.version);
    }
    const transaction = mkdtempSync(join(dirname(source), '.agy-codex-install-'));
    const marker = join(transaction, 'activating.json');
    writeJsonFixture(marker, { pid: process.pid, pluginRoot: source });
    const css = join(source, 'sidecars/panel/web/styles.css');
    appendFileSync(css, '\n/* activating */');
    assert.equal(getPanelAssetsVersion(source), bundle.version, 'an in-place install cannot publish a partial panel');
    rmSync(marker);
    const updated = loadPanelBundle(source);
    assert.notEqual(updated.version, bundle.version);
    renameSync(css, css + '.moving');
    assert.equal(loadPanelBundle(source), updated, 'the last complete bundle remains usable while files are unavailable');
  });
});

test('capsule versions hash the script even for same-size replacements with a preserved mtime', async () => {
  await withTempDir((dir) => {
    const path = join(dir, 'overlay-client.js');
    const injector = new CdpCapsuleInjector({ overlayPath: path });
    assert.equal(injector._loadOverlaySource(), null);
    const timestamp = new Date('2020-01-01T00:00:00Z');
    for (const code of ['first', 'other', 'a longer script']) {
      const pending = join(dir, 'next');
      writeFileSync(pending, code);
      utimesSync(pending, timestamp, timestamp);
      renameSync(pending, path);
      const overlay = injector._loadOverlaySource();
      assert.equal(overlay.mtimeMs, +timestamp);
      assert.equal(overlay.code, code);
      assert.equal(overlay.version, '1.4.0:' + createHash('sha256').update(code).digest('hex').slice(0, 12));
      assert.equal(injector._loadOverlaySource(), overlay);
      utimesSync(path, new Date(), new Date());
      assert.equal(injector._loadOverlaySource().version, overlay.version, 'touching unchanged content does not remount the capsule');
      utimesSync(path, timestamp, timestamp);
      injector._loadOverlaySource();
    }
  });
});

test('a bounded content recheck detects edits on volumes that alias all file metadata', async (t) => {
  await withInstallerFixture(({ source }) => {
    const module = join(source, 'lib', 'coarse.mjs');
    const css = join(source, 'sidecars/panel/web/styles.css');
    const overlay = join(source, 'sidecars/panel/overlay-client.js');
    const files = [module, css, overlay];
    for (const file of files) writeFileSync(file, '/* one */');
    const fixed = new Map(files.map((file) => [file, statSync(file)]));
    const stat = fs.statSync;
    const metadata = t.mock.method(fs, 'statSync', (file, ...args) => fixed.get(file) ?? stat(file, ...args));
    let now = performance.now();
    const clock = t.mock.method(performance, 'now', () => now);
    syncBuiltinESMExports();
    try {
      const injector = new CdpCapsuleInjector({ overlayPath: overlay });
      const versions = () => [computeDaemonCodeHash(source), getPanelAssetsVersion(source), injector._loadOverlaySource().version];
      const before = versions();
      for (const file of files) writeFileSync(file, '/* two */');
      assert.deepEqual(versions(), before);
      now += 60_001;
      versions().forEach((version, i) => assert.notEqual(version, before[i]));
    } finally { clock.mock.restore(); metadata.mock.restore(); syncBuiltinESMExports(); }
  });
});

test('panel state and both authenticated bundle routes serve the same current generation', async (t) => {
  await withInstallerFixture(async ({ source, geminiDir }) => {
    const hub = new CodexBridgeHub({ dataDir: join(geminiDir, 'data') });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const http = new HttpBridgeServer({ hub, pluginRoot: source });
    await http.start();
    const full = { headers: { 'X-Bridge-Token': http.token } };
    const capsule = { headers: { 'X-Bridge-Token': http.issueCapsuleToken('A', async () => ({ conversationId: null })) } };
    const get = async (route) => {
      const response = await fetch(http.baseUrl + route, full);
      assert.equal(response.status, 200);
      return response.json();
    };
    try {
      const ping = await get('/api/ping');
      assert.equal(ping.pluginRoot, source);
      assert.equal(ping.codeHash, computeDaemonCodeHash(source));
      const old = await get('/api/state?view=monitor');
      assert.equal(old.panelAssetsVersion, getPanelAssetsVersion(source));
      assert.ok(!Object.hasOwn(old, 'panelBundle'));
      appendFileSync(join(source, 'sidecars/panel/web/styles.css'), '\n/* updated panel */');
      const { version, css, script } = loadPanelBundle(source);
      assert.notEqual(version, old.panelAssetsVersion);
      assert.deepEqual(await get('/api/panel-bundle'), { version, css, script });
      const fallback = await get('/api/state?panelBundle=1');
      assert.deepEqual(fallback.panelBundle, { version, css, script });
      assert.equal(fallback.panelAssetsVersion, version);
      assert.ok(Array.isArray(fallback.activeJobs));
      for (const route of ['/api/panel-bundle', '/api/state?panelBundle=1', '/api/reload']) {
        const method = route === '/api/reload' ? 'POST' : 'GET';
        assert.equal((await fetch(http.baseUrl + route, { ...capsule, method })).status, 403, route);
        const url = new URL(route, http.baseUrl);
        url.searchParams.set('token', http.token);
        assert.equal((await fetch(url, { method })).status, 401, 'the full credential must arrive in a header');
      }
    } finally { await http.stop(); await hub.shutdown(); }
  });
});

async function withHotReloadDaemon(pluginRoot, dataDir, env, check) {
  const client = new HubClient({ role: 'reload-test', dataDir });
  const paths = getBridgePaths(dataDir);
  writeControlledAppServer(dataDir);
  const daemon = spawn(process.execPath, [join(pluginRoot, 'bridge-daemon.mjs')], {
    cwd: dataDir, stdio: 'ignore', windowsHide: true,
    env: { ...process.env, AGY_CODEX_RECONNECT_GRACE_MS: '320', AGY_CODEX_DISABLE_AUTO_RELOAD: '0', ...env,
      AGY_CODEX_DATA_DIR: dataDir, AGY_CODEX_DISABLE_CDP: '1', CODEX_BIN: process.execPath, CODEX_HOME: join(dataDir, 'codex') },
  });
  const exited = once(daemon, 'exit');
  const current = () => readJsonSafeSync(paths.leaseFile);
  const replacement = async (pid) => {
    await until(() => { const next = current(); return next?.pluginRoot === pluginRoot && next.pid !== pid; }, 6500);
    return current();
  };
  try {
    await until(() => current()?.pid === daemon.pid);
    await check({ client, lease: current(), current, replacement, exited });
  } finally {
    writeFileSync(join(dataDir, 'finish-turn'), '');
    rmSync(join(dataDir, 'hold-archive'), { force: true });
    const live = current();
    client.unregisterClient();
    try {
      if (live?.pluginRoot === pluginRoot) {
        await fetch(live.url + '/api/client-heartbeat', { method: 'POST', headers: { 'X-Bridge-Token': live.token },
          body: JSON.stringify({ pid: process.pid }), signal: AbortSignal.timeout(1200) });
        await until(() => !existsSync(paths.lockFile));
      }
    } finally {
      const remaining = current();
      if (remaining?.pluginRoot === pluginRoot) { try { process.kill(remaining.pid); } catch {} }
      if (daemon.exitCode === null && !daemon.signalCode) daemon.kill();
      await exited;
    }
  }
}

async function startControlledJob(client, cwd) {
  await client.callApi('/api/settings', { method: 'POST', body: { conversationId: 'reload', conversationState: { enabled: true } } });
  const result = client.callApi('/api/run', { method: 'POST', body: { conversationId: 'reload', cwd, prompt: 'reload test' } });
  let jobId;
  await until(async () => {
    const state = await client.callApi('/api/state?view=monitor');
    jobId = state.activeJobs.find((job) => job.threadId === 'reload-thread')?.jobId;
    return jobId;
  });
  return { jobId, result };
}

test('daemon reload drains active jobs and pending archives, rotates its lease, and clients recover a stale GET', async (t) => {
  await withInstallerFixture(async ({ source, geminiDir }) => {
    const data = join(geminiDir, 'data');
    const preload = join(geminiDir, 'archive-lock.cjs');
    writeFixtureFile(geminiDir, 'archive-lock.cjs', `
      const fs = require('node:fs'), path = require('node:path'), rename = fs.renameSync;
      fs.renameSync = function (from, to) {
        if (path.basename(to) === 'history.jsonl' && fs.existsSync(path.join(process.env.AGY_CODEX_DATA_DIR, 'hold-archive')))
          throw Object.assign(new Error('archive lock'), { code: 'EBUSY' });
        return rename(from, to);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    await withHotReloadDaemon(source, data, { AGY_CODEX_DISABLE_AUTO_RELOAD: '1', NODE_OPTIONS: '--require ' + JSON.stringify(preload) },
      async ({ client, lease, current, replacement, exited }) => {
        const ping = await client.callApi('/api/ping');
        const codeHash = computeDaemonCodeHash(source);
        assert.deepEqual([ping.codeHash, lease.codeHash, ping.pluginRoot, lease.pluginRoot], [codeHash, codeHash, source, source]);
        appendFileSync(join(source, 'lib/store.mjs'), '\n// update with automatic polling disabled\n');
        const desired = computeDaemonCodeHash(source);
        const modified = Date.now();
        await until(() => current()?.updatedAt > modified + 160);
        assert.equal(current().pid, lease.pid);
        const { jobId, result } = await startControlledJob(client, data);
        writeFileSync(join(data, 'hold-archive'), '');
        const reload = () => client.callApi('/api/reload', { method: 'POST' });
        const deferred = { ok: true, pid: lease.pid, codeHash, status: 'deferred' };
        assert.deepEqual(await reload(), { ...deferred, activeJobs: 1, pendingArchives: 0 });
        writeFileSync(join(data, 'finish-turn'), '');
        const finished = await result;
        assert.equal(finished.status, 'completed');
        assert.equal(finished.archivePending, true);
        assert.deepEqual(await reload(), { ...deferred, activeJobs: 0, pendingArchives: 1 });
        await delay(190);
        assert.equal((await client.callApi('/api/ping')).pid, lease.pid);
        rmSync(join(data, 'hold-archive'));
        const next = await replacement(lease.pid);
        assert.deepEqual(await exited, [0, null]);
        assert.notEqual(next.token, lease.token);
        assert.equal(next.codeHash, desired);
        assert.equal(readJson(getBridgePaths(data).lockFile).pid, next.pid);
        assert.equal((await client.callApi('/api/job?id=' + jobId)).job.status, 'completed');
        // Simulate the rotation between ensureHub's ping and the application's GET.
        const ensure = t.mock.method(client, 'ensureHub');
        ensure.mock.mockImplementationOnce(async () => ({ ...next, token: lease.token }));
        assert.equal((await client.callApi('/api/ping')).pid, next.pid);
        assert.equal(ensure.mock.callCount(), 2);
        const idle = await reload();
        assert.deepEqual(idle, { ok: true, status: 'restarting', pid: next.pid, codeHash: desired });
        const final = await replacement(next.pid);
        assert.equal(final.codeHash, desired);
        assert.notEqual(final.token, next.token);
      });
  });
});

test('SafeContentFrame swaps the panel in place, waits for edits and dialogs, and retires every old listener and timer', async (t) => {
  await withInstallerFixture(async ({ source, geminiDir }) => {
    const hub = new CodexBridgeHub({ dataDir: join(geminiDir, 'data') });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const cid = 'panel-chat', jobId = 'hot-panel-job';
    hub.store.createJob({ conversationId: cid, jobId, prompt: 'needle reply', model: 'fixture-model' });
    hub.store.finishJob(jobId, { status: 'completed' });
    const subscriptions = new Set();
    const panel = mountSidecarFixture(hub, cid, { pluginRoot: source, nativeDialog: true, sidecar: {
      getWorkspaceUris: async () => ['file:///workspace/panel'],
      onWorkspaceChange(fn) { subscriptions.add(fn); return () => subscriptions.delete(fn); },
    } });
    const { window, document, node } = panel;
    window.location = new URL('blob:null/hot-panel');
    const first = window.__AGYCodexBridgePanel;
    window.AbortController = AbortController; // first generation uses manual cleanup, subsequent generations also use signals
    let style, mode = 'legacy', native = true, attempts = 0, fallbacks = 0, injections = 0, removedScripts = 0;
    let gate, holdStateFor;
    const quota = deferred(), newState = deferred();
    const originalCreate = document.createElement;
    const oldLink = { disabled: false };
    document.getElementById = (id) => id === 'agy-bridge-hot-css' ? style : node(id);
    document.querySelector = (selector) => selector === 'link[rel="stylesheet"][href="/styles.css"]' ? oldLink : null;
    document.head = { appendChild(el) { style = el; } };
    document.createElement = (tag) => {
      if (tag === 'dialog' && native) return originalCreate(tag);
      return { tag, remove() {
        if (tag === 'style') style = undefined;
        if (tag === 'script') removedScripts++;
      } };
    };
    document.body.appendChild = (el) => {
      if (el.tag !== 'script') return;
      injections++;
      if (mode !== 'blocked') runInNewContext(el.textContent, panel.context);
    };
    const serve = window.sidecar.fetch;
    window.sidecar.fetch = async (path, options) => {
      if (path === '/api/refresh') return quota.promise;
      if (path === '/api/panel-bundle') {
        attempts++;
        await gate?.promise;
        if (mode === 'legacy') return Response.json({ error: 'Route not registered' }, { status: 404 });
        const bundle = loadPanelBundle(source);
        if (mode === 'invalid') return Response.json({ ...bundle, version: 'outdated' });
        if (mode === 'crash') return Response.json({ ...bundle, script: "window.__AGYCodexBridgePanel.dispose(); throw Error('fixture')" });
      }
      if (path === '/api/state?panelBundle=1') fallbacks++;
      else if (path.startsWith('/api/state?') && window.__AGYCodexBridgePanel?.version === holdStateFor) await newState.promise;
      return serve(path, options);
    };
    const listeners = () => [[window, 'message scroll resize'], [document, 'visibilitychange keydown'],
      [node('app'), 'toggle pointerdown focusin change focusout scroll']].flatMap(([target, types]) =>
      types.split(' ').flatMap((type) => getEventListeners(target, type)));
    const editCss = (label) => {
      appendFileSync(join(source, 'sidecars/panel/web/styles.css'), '\n/* ' + label + ' */');
      return loadPanelBundle(source);
    };
    try {
      await panel.flush();
      await panel.showTab('history');
      const search = node('hist-search');
      search.value = 'needle';
      search.dispatchEvent(new Event('input'));
      await panel.tick(220);
      for (const [id, value] of [['hist-model', 'fixture-model'], ['hist-scope', 'current']]) {
        node(id).value = value;
        node(id).dispatchEvent(new Event('change'));
        await panel.flush();
      }
      const card = node('hist-list-slot').querySelector('[data-hist-id]');
      assert.equal(card.getAttribute('data-hist-id'), jobId);
      const click = new Event('click');
      Object.defineProperty(click, 'target', { value: { closest: (selector) => selector === '[data-hist-id]' ? card : null } });
      node('hist-list-slot').dispatchEvent(click);
      await panel.flush();
      Object.assign(document.documentElement, { scrollTop: 137, scrollHeight: 1200, clientHeight: 300 });
      const oldListeners = listeners(), oldTimers = [...panel.intervals.keys()];
      const updated = editCss('updated in place');
      for (const input of [search, node('hist-scope')]) {
        input.focus();
        await panel.poll();
        assert.equal(document.activeElement, input);
        assert.equal(attempts, 0);
        input.blur();
      }
      for (native of [true, false]) {
        node('btn-clear-conv').dispatchEvent(new Event('click'));
        await panel.poll();
        assert.equal(attempts, 0);
        (native ? node('fixture-dialog').querySelector('[data-confirm-cancel]') : node('inline-confirm-cancel')).dispatchEvent(new Event('click'));
      }
      // A forced poll overlaps the slow download, and the user resumes typing before it arrives.
      gate = deferred();
      await panel.poll();
      document.visibilityState = 'visible';
      document.dispatchEvent(new Event('visibilitychange'));
      await panel.flush();
      assert.equal(attempts, 1);
      search.focus();
      gate.resolve();
      await panel.flush();
      assert.equal(injections, 0);
      search.blur();
      const before = first.getHotState();
      holdStateFor = updated.version;
      node('btn-refresh-top').dispatchEvent(new Event('click'));
      await until(() => window.__AGYCodexBridgePanel?.version === updated.version);
      const next = window.__AGYCodexBridgePanel;
      assert.notEqual(next, first);
      assert.equal(injections, 1);
      assert.equal(removedScripts, 1);
      assert.equal(fallbacks, 2);
      assert.equal(style.id, 'agy-bridge-hot-css');
      assert.equal(style.textContent, updated.css);
      assert.equal(oldLink.disabled, true);
      assert.equal(node('hist-search').value, 'needle');
      assert.equal(node('tab-history').getAttribute('aria-selected'), 'true');
      const restored = next.getHotState();
      for (const key of ['state', 'stateReceivedAt', 'activeTab', 'manualSelectedJobId', 'historySearch', 'historyModel',
        'historyScope', 'windowId', 'cachedWorkspacePath', 'scrollTop']) assert.equal(restored[key], before[key], key);
      assert.equal(restored.scrollTop, 137);
      assert.equal(restored.cachedWorkspacePath, '/workspace/panel');
      assert.equal(restored.manualSelectedJobId, jobId);
      assert.equal(listeners().length, oldListeners.length);
      assert.ok(listeners().every((fn) => !oldListeners.includes(fn)));
      assert.equal(panel.intervals.size, 2);
      assert.ok(oldTimers.every((fn) => !panel.intervals.has(fn)));
      assert.equal(subscriptions.size, 1);
      newState.resolve();
      quota.resolve(Response.json({ quota: null }));
      await panel.flush();

      for (mode of ['invalid', 'blocked', 'crash']) {
        editCss(mode);
        const count = attempts;
        await panel.poll();
        await panel.poll();
        assert.equal(attempts, count + 1, mode + ' bundle attempted only once');
        assert.equal(window.__AGYCodexBridgePanel.version, updated.version);
        assert.equal(style.textContent, updated.css);
        assert.equal(node('hist-search').value, 'needle');
        assert.equal(panel.intervals.size, 2);
      }
      mode = 'direct';
      const latest = editCss('fixed');
      await panel.poll();
      assert.equal(window.__AGYCodexBridgePanel.version, latest.version);
      assert.equal(style.textContent, latest.css);
      assert.equal(injections, removedScripts);
      window.dispatchEvent(Object.assign(new Event('message'), { data: { type: 'theme-change' } }));
      node('hist-search').dispatchEvent(new Event('input'));
      node('btn-clear-conv').dispatchEvent(new Event('click'));
      assert.equal(getEventListeners(document, 'keydown').length, 1);
      assert.ok(panel.delays.size >= 2);
      window.__AGYCodexBridgePanel.dispose();
      document.dispatchEvent(new Event('visibilitychange'));
      await panel.flush();
      assert.equal(listeners().length, 0);
      assert.equal(panel.intervals.size + panel.delays.size + subscriptions.size, 0);
      assert.equal(node('app').innerHTML, '');
    } finally {
      gate?.resolve();
      newState.resolve();
      quota.resolve(Response.json({}));
      window.__AGYCodexBridgePanel?.dispose();
      await hub.shutdown();
    }
  });
});

test('Chrome upgrades an unversioned legacy Sidecar through the state fallback in a sandboxed blob iframe', async (t) => {
  const chrome = chromeExecutable();
  if (!chrome) return t.skip('Set CHROME_BIN to run the browser panel test');
  await withInstallerFixture(async ({ source }) => {
    const legacy = loadPanelBundle(source).script.replace(/^window\.__AGY_BRIDGE_PANEL_VERSION__ = .*;$/m, '');
    appendFileSync(join(source, 'sidecars/panel/web/styles.css'), '\n:root { --fixture-hot-css: applied; }');
    const bundle = loadPanelBundle(source);
    const reported = deferred();
    const parent = `<img src="/hold"><iframe sandbox="allow-scripts" allow="focus-without-user-activation *"></iframe><pre id="result"></pre><script>
      const frame = document.querySelector('iframe');
      window.addEventListener('message', e => {
        if (e.source !== frame.contentWindow) return;
        document.getElementById('result').textContent = JSON.stringify(e.data);
        fetch('/done');
      });
      fetch('/frame').then(r => r.blob()).then(blob => { frame.src = URL.createObjectURL(blob); });
    </script>`;
    let origin;
    const requests = [];
    const server = createServer((req, res) => {
      requests.push(req.url);
      if (req.url === '/hold') return void reported.promise.then(() => res.writeHead(204).end());
      if (req.url === '/done') { reported.resolve(); return res.writeHead(204).end(); }
      if (req.url === '/') return res.writeHead(200, { 'Content-Type': 'text/html' }).end(parent);
      if (req.url === '/app.js') return res.writeHead(200, { 'Content-Type': 'text/javascript' }).end(legacy);
      if (req.url === '/styles.css') return res.writeHead(200, { 'Content-Type': 'text/css' }).end(':root { --fixture-hot-css: old; }');
      if (req.url === '/bundle') return res.writeHead(200, { 'Content-Type': 'application/json', 'Access-Control-Allow-Origin': '*' })
        .end(JSON.stringify({ panelBundle: bundle }));
      if (req.url !== '/frame') return res.writeHead(404).end();
      res.writeHead(200, { 'Content-Type': 'text/html;charset=utf-8' }).end(`<!DOCTYPE html><meta charset="utf-8">
        <link id="agy-bridge-base-css" rel="stylesheet" href="${origin}/styles.css"><div id="app"></div>
        <textarea id="editor"></textarea><script>
        let advertised = null, misses = 0, fallbacks = 0;
        window.__AGY_BRIDGE_BOOT__ = { mode: 'sidecar' };
        window.sidecar = { async fetch(path) {
          if (path === '/api/panel-bundle') { misses++; return Response.json({}, { status: 404 }); }
          if (path === '/api/state?panelBundle=1') { fallbacks++; return fetch('${origin}/bundle'); }
          return Response.json({ settings: {}, activeJobs: [], panelAssetsVersion: advertised });
        } };
        </script><script src="${origin}/app.js"></script><script>
        (async () => {
          const wait = async (test) => {
            for (let i = 0; i < 100; i++) { if (test()) return; await new Promise(r => setTimeout(r, 20)); }
            throw Error('Timed out waiting for frame update');
          };
          const poll = () => dispatchEvent(new MessageEvent('message', { source: parent, data: 'agy-codex-bridge:access-changed' }));
          const old = window.__AGYCodexBridgePanel;
          const editor = document.getElementById('editor');
          editor.focus(); editor.value = 'unsent';
          advertised = ${JSON.stringify(bundle.version)};
          poll();
          await wait(() => old.getHotState().state.panelAssetsVersion === advertised);
          const deferred = old.version === null && misses === 0 && document.activeElement === editor;
          editor.blur(); poll();
          await wait(() => window.__AGYCodexBridgePanel?.version === advertised);
          parent.postMessage({ protocol: location.protocol, origin: self.origin, deferred, misses, fallbacks,
            value: editor.value, css: getComputedStyle(document.documentElement).getPropertyValue('--fixture-hot-css').trim(),
            disabled: document.getElementById('agy-bridge-base-css').disabled }, '*');
        })().catch(e => parent.postMessage({ error: String(e) }, '*'));
        </script>`);
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    origin = 'http://127.0.0.1:' + server.address().port;
    const timeout = setTimeout(reported.resolve, 8000);
    try {
      const html = await readChromeDom(chrome, origin, { virtualTime: false });
      const result = html.match(/<pre id="result">([^<]+)<\/pre>/)?.[1];
      assert.ok(result, 'sandboxed frame did not report a result: ' + requests.join(', ') + '\n' + html.slice(0, 1500));
      assert.deepEqual(JSON.parse(result), { protocol: 'blob:', origin: 'null', deferred: true, misses: 1, fallbacks: 1,
        value: 'unsent', css: 'applied', disabled: true });
    } finally { clearTimeout(timeout); reported.resolve(); await new Promise((resolve) => server.close(resolve)); }
  });
});

test('HubClient retries one safe transport failure against a fresh lease and never replays an ambiguous POST', async (t) => {
  const attempts = [];
  let failure, persistent;
  const fail = () => {
    if (typeof failure === 'number') return Response.json({ error: 'fetch failed' }, { status: failure });
    throw new TypeError('fetch failed', { cause: Object.assign(new Error('disconnected'), { code: failure }) });
  };
  t.mock.method(globalThis, 'fetch', async (_url, { headers, body }) => {
    attempts.push([headers['X-Bridge-Token'], body]);
    if (persistent || attempts.length === 1) return fail();
    return Response.json({ ok: true });
  });
  for (const [method, reason, retries] of [
    ['GET', 'ECONNRESET', true], ['GET', 'UND_ERR_SOCKET', true], ['GET', 401, true], ['GET', 500, false],
    ['POST', 'ECONNREFUSED', true], ['POST', 'ECONNRESET', false], ['POST', 'UND_ERR_SOCKET', false], ['POST', 401, false],
  ]) {
    let probes = 0;
    const client = { ensureHub: async () => ({ port: 1234, token: 'lease-' + ++probes }) };
    attempts.length = 0;
    failure = reason;
    const request = HubClient.prototype.callApi.call(client, '/api/example', { method, body: method === 'POST' ? {} : undefined });
    if (retries) assert.deepEqual(await request, { ok: true });
    else await assert.rejects(request);
    assert.equal(probes, retries ? 2 : 1, method + ' ' + reason);
    assert.equal(attempts.length, probes);
    assert.equal(attempts.at(-1)[0], 'lease-' + probes);
    if (retries) assert.equal(attempts[0][1], attempts[1][1]);
  }
  persistent = true;
  failure = 'ECONNREFUSED';
  attempts.length = 0;
  await assert.rejects(HubClient.prototype.callApi.call({ ensureHub: async () => ({ port: 1234, token: 'repeat' }) }, '/api/state'));
  assert.equal(attempts.length, 2);
});

test('installer waits for the matching live daemon after both directory replacement and an EBUSY update', async () => {
  await withInstallerFixture(async ({ source, target, run, geminiDir }) => {
    run('install');
    const data = join(geminiDir, 'data');
    const preload = join(geminiDir, 'occupied.cjs');
    writeFileSync(preload, `
      const fs = require('node:fs'), path = require('node:path'), rename = fs.renameSync;
      fs.renameSync = function (src, dest) {
        if (src === process.env.TEST_INSTALL_TARGET && path.basename(dest) === 'previous')
          throw Object.assign(new Error('occupied'), { code: 'EBUSY' });
        return rename(src, dest);
      };
      require('node:module').syncBuiltinESMExports();
    `);
    await withHotReloadDaemon(target, data, { AGY_CODEX_DISABLE_AUTO_RELOAD: '1' }, async ({ current }) => {
      for (const occupied of [false, true]) {
        const before = current();
        appendFileSync(join(source, 'lib/capsule-api.mjs'), '\n// install ' + occupied);
        const output = run('install', 0, { AGY_CODEX_DATA_DIR: data,
          ...(occupied && { NODE_OPTIONS: '--require ' + JSON.stringify(preload), TEST_INSTALL_TARGET: target }) });
        const next = current();
        assert.ok(output.includes(`[install] Reloaded live Control Hub daemon (pid ${before.pid} -> ${next.pid}).`), output);
        assert.equal(output.includes('synchronizing files in place'), occupied);
        assert.notEqual(next.token, before.token);
        assert.equal(next.codeHash, computeDaemonCodeHash(source));
        assert.equal(next.pluginRoot, target);
      }
      const before = current();
      assert.doesNotMatch(run('install', 0, { AGY_CODEX_DATA_DIR: data }), /Reloaded live Control Hub/);
      assert.equal(current().pid, before.pid, 'installing identical code leaves the current daemon running');
    });
  });
});

test('installer validates the authenticated plugin root even on forced reload and reports deferred and legacy hubs', async () => {
  await withInstallerFixture(async ({ source, target, geminiDir }) => {
    const dataDir = join(geminiDir, 'other-data'), token = 'test-only';
    const seen = [];
    let reportedRoot = source, codeHash = 'old', status = 'deferred';
    const server = createServer((req, res) => {
      assert.equal(req.headers['x-bridge-token'], token);
      seen.push(req.method + ' ' + req.url);
      res.setHeader('Content-Type', 'application/json');
      if (req.url === '/api/ping') return res.end(JSON.stringify({ pid: process.pid, pluginRoot: reportedRoot, codeHash }));
      if (req.url === '/api/reload' && status === 'legacy') res.writeHead(404);
      res.end(JSON.stringify({ ok: true, status, activeJobs: 1, pendingArchives: 0 }));
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const lease = { pid: process.pid, port: server.address().port, token, pluginRoot: target };
    mkdirSync(dataDir, { recursive: true });
    writeJsonFixture(getBridgePaths(dataDir).leaseFile, lease);
    const run = async () => {
      seen.length = 0;
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [join(source, 'scripts/install.mjs'), 'install', '--force-reload'], {
        windowsHide: true, env: { ...process.env, ANTIGRAVITY_GEMINI_DIR: geminiDir, AGY_CODEX_DATA_DIR: dataDir, CODEX_BIN: process.execPath },
      });
      return stdout + stderr;
    };
    try {
      for (reportedRoot of [source, undefined]) {
        await run();
        assert.ok(seen.includes('GET /api/ping'));
        assert.ok(!seen.includes('POST /api/reload'), 'a matching path in the lease alone cannot authorize reload');
      }
      reportedRoot = process.platform === 'win32' ? target.toUpperCase() : target;
      codeHash = computeDaemonCodeHash(source);
      assert.match(await run(), /reload deferred.*active Codex jobs finish/i);
      assert.equal(seen.filter((s) => s === 'POST /api/reload').length, 1);
      status = 'legacy';
      assert.match(await run(), /does not support \/api\/reload/);
      assert.equal(seen.filter((s) => s === 'POST /api/reload').length, 1);
    } finally { await new Promise((done) => server.close(done)); }
  });
});

test('daemon detects an on-disk module change while a job runs and automatically respawns once idle', async () => {
  await withInstallerFixture(async ({ source, geminiDir }) => {
    const data = join(geminiDir, 'data');
    await withHotReloadDaemon(source, data, {}, async ({ client, lease, current, replacement, exited }) => {
      const { jobId, result } = await startControlledJob(client, data);
      appendFileSync(join(source, 'lib/capsule-api.mjs'), '\n// updated module\n');
      const expected = computeDaemonCodeHash(source);
      assert.notEqual(lease.codeHash, expected);
      const afterChange = Date.now();
      await until(() => current()?.updatedAt > afterChange + 160);
      assert.equal((await client.callApi('/api/ping')).codeHash, lease.codeHash);
      assert.equal((await client.callApi('/api/job?id=' + jobId)).job.status, 'running');
      writeFileSync(join(data, 'finish-turn'), '');
      assert.equal((await result).status, 'completed');
      const next = await replacement(lease.pid);
      assert.deepEqual(await exited, [0, null]);
      assert.equal(next.codeHash, expected);
      assert.equal((await client.callApi('/api/ping')).pid, next.pid);
      assert.equal((await client.callApi('/api/job?id=' + jobId)).job.status, 'completed');
    });
  });
});
