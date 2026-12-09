import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, renameSync, rmSync, statSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join, normalize } from 'node:path';
import { performance } from 'node:perf_hooks';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import { runInNewContext } from 'node:vm';
import { CdpCapsuleInjector } from '../lib/cdp-injector.mjs';
import { buildFileRefContext, inspectFileMeta, readFileSlice } from '../lib/file-tools.mjs';
import { HttpBridgeServer } from '../lib/http-bridge.mjs';
import { CodexBridgeHub } from '../lib/hub-service.mjs';
import { AGENT_AUTO, AUTO_MAX_REASONING_EFFORT, getBridgePaths, getConversationStoragePaths, sanitizeConversationDirName, PLUGIN_ROOT } from '../lib/paths.mjs';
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
        env: { ...process.env, CODEX_BIN: process.execPath, ...env, ANTIGRAVITY_GEMINI_DIR: geminiDir },
        encoding: 'utf8',
        windowsHide: true,
      });
      assert.ifError(result.error);
      const output = result.stdout + result.stderr;
      assert.equal(result.status, expectedStatus, output);
      return output;
    }
    return fn({ source, target, run });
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

    assert.ok(run('install').includes(`[doctor] Plugin directory: ${target}`));
    for (const rel of [...excluded, '.git', 'obsolete']) assert.equal(existsSync(join(target, rel)), false, rel);
    assert.deepEqual(readFileSync(join(target, '.gitignore')), readFileSync(join(source, '.gitignore')));
    assert.equal(readFileSync(join(target, 'node_modules-notes.mjs'), 'utf8'), 'export default 1;');
    assert.equal(readFileSync(join(target, 'rules/shared.local.md'), 'utf8'), 'source rule');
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
    assert.equal(readFileSync(join(target, 'rules/shared.local.md'), 'utf8'), 'source rule');
    assert.equal(readFileSync(join(target, 'rules/renamed.local.md'), 'utf8'), 'source rule');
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
    assert.ok(!sourceOnly.includes(installedLine));
    const noCodex = run('doctor', 1, { CODEX_BIN: '', PATH: '', Path: '', APPDATA: source });
    assert.match(noCodex, /Codex CLI could not be resolved/);

    run('install');
    writeFixtureFile(target, 'sidecars/panel/web/styles.css', '/* installed version */');
    const drift = run('doctor');
    assert.ok(drift.includes(sourceLine) && drift.indexOf(sourceLine) < drift.indexOf(installedLine));
    assert.ok(drift.includes('[doctor] Note: installed plugin copy differs from source; run "node scripts/install.mjs install" to sync.'));

    rmSync(join(target, 'assets/logo.svg'));
    writeFixtureFile(target, 'mcp_config.json', '{');
    writeFixtureFile(target, 'nested/bad-installed.mjs', 'export const = 1;');
    const badInstall = run('doctor', 1);
    assert.doesNotMatch(badInstall, /All checks passed/);
    assert.match(badInstall, /MISSING: assets\/logo\.svg/);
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
      await post('settings', { settings: { defaultModel: 'default-model', defaultReasoningEffort: 'medium' } });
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
      assert.deepEqual(await api.dispatchApi('POST', '/api/history/clear', {}, {}), { ok: true, clearedCount: 2 });
      assert.deepEqual(store.listHistory(), []);
      assert.equal(store.getJob(results[1].jobId), null);
      assert.equal(store.getConversationState('convB').lastThreadId, results[1].threadId);
    } finally {
      await hub.shutdown();
    }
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
      const finish = (time, status = 'completed') => {
        notify(time, 'turn/completed', { turn: { ...turn, status } });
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
        setImmediate(() => { void finish(1000); });
      });
      const delivered = await post('steer', { steer: '  Retry the fixture check  ' });
      assert.equal(delivered.status, 200);
      assert.equal((await delivered.json()).steerDelivered, true);
      assert.deepEqual(steerSteps().map((step) => step.detail), ['Retry the fixture check']);

      const late = await post('steer', { steer: 'Too late' });
      assert.equal(late.status, 409);
      assert.match((await late.json()).error, /任务已结束/);
      const terminal = await (await post('wait', { steer: 'Too late' })).json();
      assert.equal(terminal.status, 'completed');
      assert.equal(terminal.steerDelivered, false);
      assert.equal(terminal.steerRejectedReason, 'job_already_finished');
      assert.equal(rpc.mock.callCount(), 2);
    } finally {
      await api.stop();
    }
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
    hub.store.saveThreadMeta('thread-a', { sessionKey: 'primary-a', conversationId: 'conv-a' });
    hub.store.saveThreadMeta('thread-b', { sessionKey: 'primary-b', conversationId: 'conv-b' });
    hub._sessionMap.set('primary-a', 'thread-a');
    hub._sessionMap.set('alias-a', 'thread-a');
    hub._sessionMap.set('primary-b', 'thread-b');
    const archive = t.mock.method(hub.client, 'archiveThread', async () => {
      throw new Error('Codex RPC [thread/archive] error: method not found');
    });
    try {
      await assert.rejects(close('thread-a'), /method not found/);
      assert.ok(hub.store.getThreads()['thread-a']);
      assert.equal(hub._sessionMap.get('primary-a'), 'thread-a');
      assert.equal(hub._sessionMap.get('alias-a'), 'thread-a');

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
      assert.deepEqual([...hub._sessionMap], [['primary-b', 'thread-b']]);

      archive.mock.mockImplementation(async () => { throw new Error('Thread thread-b is already archived'); });
      assert.deepEqual(await close('thread-b'), { closed: true, threadId: 'thread-b' });
      assert.deepEqual(readJson(hub.store.paths.threadsFile), {});
      assert.equal(hub._sessionMap.size, 0);
    } finally {
      await hub.shutdown();
    }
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
  t.mock.timers.enable({ apis: ['setTimeout'] });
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
    delta(7700, 'item/reasoning/textDelta');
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
    t.mock.timers.tick(3000);
    assert.deepEqual(job().speed, firstSpeed);
    assert.equal(job().lastActivityMono, lastActivity);

    itemEvent(17000, 'started', command);
    usage(25000, { total: { inputTokens: 3000, outputTokens: 1220 } });
    assert.equal(job().phase, 'running_command');
    assert.deepEqual(job().speed, {
      ...firstSpeed, currentTps: 60, avgTps: 58.8, peakTps: 60, outputTokens: 470, llmDurationMs: 8000, samples: 2,
    });
    assert.equal(job().tokenUsage.outputTokens, 1220);
    itemEvent(29000, 'completed', command);
    usage(29040, { input_tokens: 3200, output_tokens: 1230 });
    const finalSpeed = {
      ...firstSpeed, currentTps: 125, avgTps: 59.4, peakTps: 125, outputTokens: 480, llmDurationMs: 8080, samples: 3,
    };
    assert.deepEqual(job().speed, finalSpeed);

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
      assert.equal(resolve('auto-both', { model: 'ultra-only', reasoningEffort: 'ultra' }).reasoningEffort, 'max');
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
        modelListed: true, cliFound: true, appServerConnected: true, quota,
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
      const processFailure = { ok: false, error: modelError.message };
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
      assert.match(smart.message, /智能选模 \/ 智能调档（最高 max）/);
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

test('CDP waits for an in-flight drain and dispatches newly queued switches before the snapshot', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const server = new HttpBridgeServer({ hub });
    const injector = new CdpCapsuleInjector({ hub, httpBridge: server });
    const queue = [];
    const snapshots = [];
    const window = {
      __AGYCodexBridgeConfig: { rpcQueue: queue },
      __AGYCodexBridgeOverlay: { version: 'test', updateState: (s) => snapshots.push(s) },
    };
    const document = { hasFocus: () => true, visibilityState: 'visible' };
    injector._sessions.set('one', {
      wsUrl: 'one', connected: true, close() {},
      evaluate: async (expr) => ({ result: { value: runInNewContext(expr, { window, document }) } }),
    });
    t.mock.method(injector, '_discoverTargets', async () => [{ wsUrl: 'one', url: 'https://localhost/c/convA' }]);
    t.mock.method(injector, '_loadOverlaySource', () => ({ version: 'test', code: '' }));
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
      toggle('convB');
      queue.push({
        id: 'draft', method: 'POST', path: '/api/access',
        body: { pendingNewConversation: true, enabled: true, draftKey: 'project:p1' },
      });
      const syncing = injector.syncNow();
      await new Promise((r) => setImmediate(r));
      assert.equal(snapshots.length, 0);
      release();
      await Promise.all([draining, syncing]);
      assert.equal(snapshots.length, 1);
      assert.equal(snapshots[0].conversationStates.convA.enabled, true);
      assert.equal(snapshots[0].conversationStates.convB.enabled, true);
      assert.equal(snapshots[0].pendingNewAccess['project:p1'].enabled, true);
      assert.equal(hub.getConversationAccess().conversationId, 'convA');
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
    const models = (conversationId) => bridge.dispatchApi('GET', '/api/models', { conversationId });
    try {
      hub.store.updateConversationState('old-chat', {}, Date.now() - 10_000);
      hub.setActiveConversation('old-chat');
      const draftKey = 'project:p1';
      const armed = await setAccess({ pendingNewConversation: true, enabled: true, draftKey, defaultCodexEnabled: true });
      assert.equal(armed.settings.defaultCodexEnabled, false);
      assert.equal(notifications[0].defaultCodexEnabled, false);
      const entry = armed.pendingNewAccess[draftKey];
      assert.deepEqual(entry, { enabled: true, draftKey, workspacePath: null, armedAt: entry.armedAt, updatedAt: entry.armedAt });
      hub.upsertConversationMeta('new-race', { title: 'Created by CDP' });
      assert.equal(hub.store.getConversationState('new-race').enabled, null);
      const passive = await hub.getState({ conversationId: 'new-race' });
      assert.deepEqual(passive.pendingNewAccess, armed.pendingNewAccess);
      assert.equal(passive.codexAccess.enabled, false);
      const refreshed = await bridge.dispatchApi('POST', '/api/refresh', {}, { conversationId: 'new-race' });
      assert.equal(refreshed.codexAccess.enabled, false);
      assert.equal((await models()).codexAccess.enabled, false);
      assert.equal((await models('old-chat')).codexAccess.enabled, false);
      assert.equal((await setAccess({ conversationId: 'old-chat', claimPendingNew: true, draftKey })).codexAccess.enabled, false);
      assert.equal(hub.store.getConversationState('old-chat').enabled, null);
      assert.deepEqual(hub.getPendingNewAccessMap(), armed.pendingNewAccess);

      const mcp = models('new-race');
      const frontend = setAccess({ conversationId: 'new-race', claimPendingNew: true, draftKey });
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
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, draftKey: 'project:p1', workspacePath: workspace });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false });
      hub.upsertConversationMeta('paused-first', {});
      await assert.rejects(hub.startAndWaitJob({ conversationId: 'paused-first', cwd: workspace, prompt: 'First message' }),
        { statusCode: 403, message: /CODEX_DISABLED/ });
      assert.equal(hub.store.getConversationState('paused-first').enabled, false);
      assert.equal(hub.store.listActiveJobs().length, 0);
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['default']);

      hub.setConversationAccess({ pendingNewConversation: true, enabled: true });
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
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, draftKey: 'project:p1' });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, draftKey: '  ' });
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, draftKey: 'project:p1' });
      assert.deepEqual(Object.keys(hub.getPendingNewAccessMap()), ['default']);
      const entry = hub.getPendingNewAccessMap().default;
      hub._prunePendingNewAccess(entry.armedAt + 30 * 60 * 1000 - 1);
      assert.deepEqual(hub.getPendingNewAccessMap().default, entry);
      hub._prunePendingNewAccess(entry.armedAt + 30 * 60 * 1000);
      assert.deepEqual(hub.getPendingNewAccessMap(), {});
      assert.equal(hub.claimPendingNewAccess('late-conversation', { explicit: true }), null);
    } finally {
      await hub.shutdown();
    }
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
    const document = { hasFocus: () => true, visibilityState: 'visible' };
    let entered, release;
    const started = new Promise((resolve) => { entered = resolve; });
    const gate = new Promise((resolve) => { release = resolve; });
    let pauseUpdate = true;
    injector._sessions.set('one', {
      wsUrl: 'one', close() {},
      async evaluate(expr) {
        if (pauseUpdate && expr.includes('updateState?.')) {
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
      second.context.window.location.pathname = '/c/conv-a';
      second.context.window.navigation.dispatchEvent(new Event('currententrychange'));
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
      for (const [, tag, props, text] of html.matchAll(/<([a-z][\w-]*)\b([^<>]*)>([^<]*)/gi)) {
        const attributes = new Map(Array.from(props.matchAll(/\s([\w-]+)(?:="([^"]*)")?(?=\s|$|\/)/g),
          ([, name, value = '']) => [name, unescapeText(value)]));
        const id = attributes.get('id') || '';
        if (!id && tag !== 'button') continue;
        const child = new MarkupNode(id, tag, attributes, unescapeText(text));
        child.parentElement = this;
        this.children.push(child);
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
      const attribute = /^\[([\w-]+)\]$/.exec(selector)?.[1];
      const className = selector.startsWith('.') ? selector.slice(1) : '';
      if (!attribute && !className) return [];
      const matches = [];
      const visit = (node) => {
        for (const child of node.children) {
          if (attribute ? child.attributes.has(attribute) : child.classList.contains(className)) matches.push(child);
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

function mountSidecarFixture(hub, conversationId, { nativeDialog = false } = {}) {
  const bridge = new HttpBridgeServer({ hub });
  const fixture = createMarkupFixture();
  const { create, getElementById: node } = fixture;
  const markup = create('app');
  const requests = [];
  const copied = [];
  const timers = new Map();
  const document = {
    documentElement: create('html', 'html'), getElementById: node,
    get activeElement() { return fixture.activeElement; },
    querySelectorAll: (selector) => markup.querySelectorAll(selector),
  };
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
    parent: {},
    location: new URL('https://localhost/panel/'),
    sidecar: {
      conversationId,
      async fetch(path, { method, body }) {
        const { pathname, searchParams } = new URL(path, window.location);
        const data = body === undefined ? undefined : JSON.parse(body);
        if (method === 'POST') requests.push({ path: pathname, body: data });
        try {
          return Response.json(await bridge.dispatchApi(method, pathname, Object.fromEntries(searchParams), data));
        } catch (err) {
          return Response.json({ error: err.message }, { status: err.statusCode || 500 });
        }
      },
    },
  });
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/app.js'), 'utf8');
  runInNewContext(source, {
    document, window, URL, URLSearchParams, performance,
    CSS: { escape: (id) => id },
    navigator: { clipboard: { writeText: async (text) => { copied.push(text); } } },
    setInterval: (fn, delay) => timers.set(delay, fn),
    setTimeout: () => 0, clearTimeout() {},
  });
  const flush = () => new Promise((resolve) => setImmediate(resolve));
  return {
    node, copied, requests, flush, window,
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
  function runFrame() {
    for (const fn of [...frames]) {
      frames.delete(fn);
      fn();
    }
  }
  function stable(parent, children) {
    assert.deepEqual(parent.children.map((node) => node.id), children.map((node) => node.id));
    const before = mutations;
    tick(); tick();
    assert.equal(mutations, before, 'stable ticks must not move, restyle, or redraw the capsule');
  }
  return { body, menuBar, controls, pane, group, usage, composer, editor, auto, send, add, byId, load, tick, stable, timers, context, frames, runFrame };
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
  assert.match(own.style.cssText, /position:fixed;top:4px;right:108px;/);
  stable(body, [...body.children]);
  overlay.dispose();
  assert.equal(own.parentElement, null);
});

test('Capsule hide follows the current route during a save, rollback and stale CDP snapshots', async () => {
  for (const mode of ['dual', 'composer']) {
    const { byId, load, tick, composer, context } = createCapsuleWindow();
    const capsuleId = 'agy-codex-bridge-capsule';
    const slotId = 'agy-bridge-topbar-slot';
    let now = 1_800_000_000_000;
    context.Date = class extends Date { static now() { return now; } };
    context.window.__AGYCodexBridgeConfig = { port: 1234 };
    const requests = [];
    let respond;
    context.fetch = (url, { method, body }) => {
      requests.push({ path: new URL(url).pathname, method, body: JSON.parse(body) });
      return new Promise((resolve) => { respond = resolve; });
    };
    const settle = () => new Promise((resolve) => setImmediate(resolve));
    const overlay = load();
    const cid = 'conv-a';
    context.window.location.pathname = `/c/${cid}`;
    const visible = { ...overlay.getState(), settings: { capsuleDockMode: mode, enableWindowOverlay: true },
      conversationStates: { [cid]: { capsuleVisible: null, effectiveCapsuleVisible: true, updatedAt: 1 } } };
    const navigate = (id, event = 'currententrychange') => {
      context.window.location.pathname = `/c/${id}`;
      const target = event === 'currententrychange' ? context.window.navigation : context.window;
      target.dispatchEvent(new Event(event));
    };
    try {
      overlay.updateState(structuredClone(visible));
      const capsule = byId(capsuleId);
      const parent = mode === 'composer' ? composer : byId(slotId);
      assert.ok(parent);
      assert.equal(capsule.parentElement, parent);
      const button = () => capsule.shadowRoot.getElementById('cap-hide');
      const hide = (control = button()) => {
        const ev = new Event('click');
        let stopped = false;
        ev.stopPropagation = () => { stopped = true; };
        control.dispatchEvent(ev);
        assert.ok(stopped);
      };
      assert.equal(button().getAttribute('aria-label'), '隐藏悬浮胶囊');
      assert.equal(button().getAttribute('title'), '隐藏悬浮胶囊（可在右侧 Codex Bridge 面板一键恢复）');
      const control = button();
      hide(control);
      assert.equal(overlay.getState().conversationStates[cid].capsuleVisible, false);
      assert.equal(byId(capsuleId), null);
      assert.equal(byId(slotId), null);
      hide(control);
      overlay.updateState(structuredClone(visible));
      tick(1500);
      assert.equal(byId(capsuleId), null);
      navigate('conv-b');
      assert.equal(byId(capsuleId), capsule);
      navigate(cid, 'popstate');
      assert.equal(byId(capsuleId), null);
      const hideRequest = { path: '/api/settings', method: 'POST', body: { conversationId: cid, conversationState: { capsuleVisible: false } } };
      assert.deepEqual(requests, [hideRequest]);

      respond(Response.json({ error: '写入失败' }, { status: 500 }));
      await settle();
      assert.equal(byId(capsuleId), capsule);
      assert.equal(capsule.parentElement, mode === 'composer' ? composer : byId(slotId));
      assert.equal(overlay.getState().settings.enableWindowOverlay, true);
      assert.match(button().getAttribute('title'), /隐藏悬浮胶囊失败：写入失败/);
      assert.match(capsule.shadowRoot.getElementById('cap-btn').getAttribute('title'), /隐藏悬浮胶囊失败：写入失败/);
      navigate('conv-b', 'hashchange');
      assert.doesNotMatch(button().getAttribute('title'), /写入失败/);
      navigate(cid);
      now += 4001;
      tick(1500);
      assert.doesNotMatch(button().getAttribute('title'), /写入失败/);

      hide();
      assert.deepEqual(requests, [hideRequest, hideRequest]);
      const hidden = { capsuleVisible: false, effectiveCapsuleVisible: false, updatedAt: 2 };
      respond(Response.json({ conversationStates: { [cid]: hidden } }));
      await settle();
      assert.equal(overlay.getState().settings.enableWindowOverlay, true);
      assert.equal(overlay.getState().settings.capsuleDockMode, mode);
      overlay.updateState(structuredClone(visible));
      assert.equal(byId(capsuleId), null);
      assert.equal(overlay.getState().conversationStates[cid].updatedAt, 2);
      navigate('conv-b');
      assert.equal(byId(capsuleId), capsule);
      navigate(cid);
      assert.equal(byId(capsuleId), null);
      const restored = { capsuleVisible: true, effectiveCapsuleVisible: true, updatedAt: 3 };
      overlay.updateState({ ...visible, conversationStates: { [cid]: restored } });
      assert.equal(byId(capsuleId), capsule);
      assert.equal(capsule.parentElement, mode === 'composer' ? composer : byId(slotId));
      hide();
      respond(Response.json({ error: '再次写入失败' }, { status: 500 }));
      await settle();
      assert.equal(byId(capsuleId), capsule);
      assert.equal(overlay.getState().conversationStates[cid].capsuleVisible, true);
    } finally {
      overlay.dispose();
    }
  }
});

test('Hiding a welcome-window capsule is local and is ignored when entering a conversation', () => {
  const first = createCapsuleWindow();
  const second = createCapsuleWindow();
  const capsuleId = 'agy-codex-bridge-capsule';
  let requests = 0;
  for (const fixture of [first, second]) {
    fixture.context.window.location.pathname = '/';
    fixture.context.fetch = () => { requests++; };
    fixture.load();
  }
  const navigate = (pathname) => {
    first.context.window.location.pathname = pathname;
    first.context.window.navigation.dispatchEvent(new Event('currententrychange'));
  };
  try {
    first.byId(capsuleId).shadowRoot.getElementById('cap-hide').dispatchEvent(new Event('click'));
    first.tick(1500);
    assert.equal(first.byId(capsuleId), null);
    assert.equal(first.byId('agy-bridge-topbar-slot'), null);
    assert.ok(second.byId(capsuleId));
    navigate('/c/new-chat');
    assert.ok(first.byId(capsuleId));
    navigate('/');
    assert.equal(first.byId(capsuleId), null);
    assert.equal(requests, 0);
  } finally {
    for (const fixture of [first, second]) fixture.context.window.__AGYCodexBridgeOverlay.dispose();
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

test('capsule shows a short model, an effort-only tag, the brand vector and the quota', () => {
  const { load, byId } = createCapsuleWindow();
  const overlay = load();
  const root = byId('agy-codex-bridge-capsule').shadowRoot.getElementById('root');
  const base = { ...overlay.getState(), settings: { uiTheme: 'light', defaultModel: 'gpt-6.2-astra', defaultReasoningEffort: 'max' } };
  const current = { conversationId: 'current', model: 'gpt-6.2-astra', reasoningEffort: 'max', durationMs: 2400 };
  overlay.updateState({ ...base, quota: { primary: { windowHours: 5, remainingPercent: 80 } } });
  assert.match(root.innerHTML, /class="pill-wrap"/);
  assert.match(root.innerHTML, /aria-checked="false"/);
  assert.match(root.innerHTML, />关</);
  assertInlineBlossom(root.innerHTML, 'brand-icon');
  assert.match(root.innerHTML, /<svg class="brand-icon" width="12\.5" height="12\.5"/);
  assert.match(root.innerHTML, /<span id="cap-label">Codex · 6\.2-astra<\/span>\s*<span class="pill-tag">max<\/span>\s*<span class="pill-quota">5h 80%<\/span>/);
  overlay.updateState({ ...base, settings: { ...base.settings, uiTheme: 'dark' },
    conversationStates: { current: { enabled: true } }, quota: { secondary: { windowHours: 168, remainingPercent: 55 } }, activeJobs: [current] });
  assert.match(root.innerHTML, />开</);
  assert.match(root.innerHTML, /class="brand-icon running"/);
  assert.match(root.innerHTML, /class="pill-wrap running"/);
  assert.match(root.innerHTML, /<span id="cap-label">Codex · 6\.2-astra · 2\.4s<\/span>/);
  assert.match(root.innerHTML, /class="pill-quota">周 55%</);
  const failed = { conversationId: 'current', status: 'failed', finishedAt: new Date().toISOString() };
  overlay.updateState({ ...base, history: [failed] });
  assert.match(root.innerHTML, /class="pill-wrap failed"/);
  overlay.updateState({ ...base, history: [{ ...failed, finishedAt: new Date(Date.now() - 31_000).toISOString() }] });
  assert.match(root.innerHTML, /class="pill-wrap"/);
  assert.match(root.innerHTML, /class="pill-quota"><\/span>/);
  overlay.dispose();
});

test('Capsule shows independent smart settings when idle and concrete selections while running', () => {
  const { context, load, byId } = createCapsuleWindow();
  const now = 1800000000000;
  context.Date = class extends Date { static now() { return now; } };
  const overlay = load();
  const base = overlay.getState();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const node = (id) => shadow.getElementById(id);
  const markup = () => node('root').innerHTML;
  const show = (agentAutoModel, agentAutoReasoningEffort, activeJobs = []) => overlay.updateState({
    ...base,
    conversationStates: { current: {
      enabled: true, effectiveModel: 'gpt-fallback', effectiveReasoningEffort: 'high', agentAutoModel, agentAutoReasoningEffort,
    } },
    activeJobs,
  });
  try {
    show(true, false);
    assert.equal(node('cap-label').textContent, 'Codex · 智能');
    assert.match(markup(), /class="pill-tag">high<\/span>/);
    show(false, true);
    assert.equal(node('cap-label').textContent, 'Codex · fallback');
    assert.match(markup(), /class="pill-tag">智能≤max<\/span>/);
    show(true, true);
    assert.equal(node('cap-label').textContent, 'Codex · 智能');
    assert.match(node('cap-btn').getAttribute('title'), /模型：由 Gemini 智能选择 · 思考档位：由 Gemini 智能选择（最高 max）/);

    for (const reasoningEffort of ['medium', 'max']) {
      show(true, true, [{ conversationId: 'current', model: 'gpt-6.2-sol', reasoningEffort, durationMs: 2400 }]);
      assert.equal(node('cap-label').textContent, 'Codex · 6.2-sol · 2.4s');
      assert.ok(markup().includes(`<span class="pill-tag">${reasoningEffort}</span>`));
      assert.ok(node('cap-btn').getAttribute('title').includes(`模型：gpt-6.2-sol · 思考档位：${reasoningEffort}`));
    }
    show(true, true);
    assert.equal(node('cap-label').textContent, 'Codex · 智能');
    assert.match(markup(), /class="pill-tag">智能≤max<\/span>/);
  } finally {
    overlay.dispose();
  }
});

test('Capsule gives the week window priority and marks critically low quota in text', () => {
  const { load, byId } = createCapsuleWindow();
  const overlay = load();
  const base = overlay.getState();
  const shadow = byId('agy-codex-bridge-capsule').shadowRoot;
  const markup = () => shadow.getElementById('root').innerHTML;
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
    assert.match(markup(), /class="pill-quota is-warning">周 5%!<\/span>/);
    assert.match(shadow.getElementById('cap-btn').getAttribute('title'), /5h 窗口：剩余 80%[\s\S]*7天周额度：剩余 5%/);
    show(35);
    assert.match(markup(), /class="pill-quota">周 35%<\/span>/);
    show(36);
    assert.match(markup(), /class="pill-quota">5h 80%<\/span>/);
    show(50, false);
    assert.match(markup(), /class="pill-quota is-warning">5h 80%!<\/span>/);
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
  const label = () => node('cap-label').textContent;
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
  assert.equal(label(), 'Codex · alpha · 2.0s');

  const controlIds = ['cap-label', 'cap-switch', 'cap-btn', 'cap-refresh'];
  const controls = controlIds.map(node);
  const refresh = node('cap-refresh');
  refresh.focus();
  now += 200;
  tick(200);
  assert.equal(label(), 'Codex · alpha · 2.2s');
  controlIds.forEach((id, index) => assert.equal(node(id), controls[index]));
  assert.equal(shadow().activeElement, refresh);

  now += 200;
  navigate('conv-b', 'currententrychange', window.navigation);
  assert.equal(label(), 'Codex · beta · 6.4s');
  now += 200;
  tick(200);
  assert.equal(label(), 'Codex · beta · 6.6s');
  navigate('conv-c', 'popstate');
  assert.equal(label(), 'Codex · idle');
  now += 200;
  tick(200);
  assert.equal(label(), 'Codex · idle');
  navigate('conv-a', 'hashchange');
  assert.equal(label(), 'Codex · alpha · 2.8s');

  now += 300;
  const oldTimers = [...timers.keys()];
  overlay = load();
  assert.equal(overlay.getStateReceivedAt(), receivedAt);
  assert.equal(label(), 'Codex · alpha · 3.1s');
  assert.deepEqual(delays(), [200, 1500]);
  assert.ok(oldTimers.every((timer) => !timers.has(timer)));
  now += 200;
  tick(200);
  assert.equal(label(), 'Codex · alpha · 3.3s');

  overlay.updateState({ ...snapshot, activeJobs: [] });
  assert.equal(overlay.getStateReceivedAt(), now);
  assert.equal(label(), 'Codex · idle');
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
  const markup = () => shadow.getElementById('root').innerHTML;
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
  const assertButton = (busy, expectedTitle = title) => {
    assert.equal(button().disabled, busy);
    assert.equal(button().classList.contains('is-spinning'), busy);
    assert.equal(button().getAttribute('aria-busy'), String(busy));
    assert.equal(button().getAttribute('title'), expectedTitle);
  };

  try {
    overlay.updateState({ ...overlay.getState(), activeJobs: [{ conversationId: 'current', durationMs: 2000 }] });
    assert.equal(button().getAttribute('aria-label'), '刷新额度');
    assertButton(false);
    click();
    click();
    assert.deepEqual(requests, [{ path: '/api/refresh', method: 'POST', body: { conversationId: 'current' } }]);
    assertButton(true);

    const controlIds = ['cap-refresh', 'cap-switch', 'cap-btn', 'cap-label'];
    const controls = controlIds.map(shadow.getElementById);
    for (const elapsed of ['2.2s', '2.4s']) {
      now += 200;
      tick(200);
      controlIds.forEach((id, index) => assert.equal(shadow.getElementById(id), controls[index]));
      assert.equal(shadow.getElementById('cap-label').textContent, `Codex · auto · ${elapsed}`);
      assertButton(true);
    }

    const quota = { primary: { remainingPercent: 64, windowHours: 5 } };
    const models = [{ id: 'live-model' }];
    const configDefaults = { model: 'live-model', model_reasoning_effort: 'high' };
    const effectiveDefaults = { model: 'scoped-model', reasoningEffort: 'max' };
    const codexAccess = { conversationId: 'current', enabled: true };
    await respond({ quota, models, configDefaults, effectiveDefaults, codexAccess });
    assert.match(markup(), /class="pill-quota">5h 64%<\/span>/);
    for (const [key, value] of Object.entries({ quota, models, configDefaults, effectiveDefaults, codexAccess })) {
      assert.deepEqual(overlay.getState()[key], value);
    }
    assertButton(false);

    click();
    await respond({ error: 'app-server disconnected' }, 500);
    assertButton(false, '额度刷新失败，点击重试');
    assert.match(markup(), /class="pill-quota">5h 64%<\/span>/);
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
    assert.match(markup(), /class="pill-quota">周 48%<\/span>/);
    assert.equal(overlay.getState().codexAccess, otherAccess);
    assert.equal(overlay.getState().effectiveDefaults, otherEffective);
    assert.equal(requests.length, 3);
  } finally {
    overlay.dispose();
  }
});

test('capsule checks the pathname on animation frames when the Navigation API is absent', () => {
  const { context, byId, load, frames, runFrame } = createCapsuleWindow();
  delete context.window.navigation;
  let now = 1_800_000_000_000;
  context.Date = class extends Date { static now() { return now; } };
  const overlay = load();
  overlay.updateState({ ...overlay.getState(), activeJobs: [{ conversationId: 'conv-b', durationMs: 7000 }],
    conversationStates: { 'conv-c': { capsuleVisible: false } } });
  const label = () => byId('agy-codex-bridge-capsule').shadowRoot.getElementById('cap-label').textContent;
  assert.equal(label(), 'Codex · auto');
  context.window.location.pathname = '/c/conv-b';
  now += 400;
  runFrame();
  assert.equal(label(), 'Codex · auto · 7.4s');
  context.window.location.pathname = '/c/conv-c';
  runFrame();
  assert.equal(byId('agy-codex-bridge-capsule'), null);
  context.window.location.pathname = '/c/current';
  runFrame();
  assert.equal(label(), 'Codex · auto');
  overlay.dispose();
  assert.equal(frames.size, 0);
});

test('capsule model, effort, timer and optimistic switch follow SPA navigation before the next state push', async () => {
  const root = { innerHTML: '', get firstChild() { return Boolean(this.innerHTML); } };
  let clickSwitch, reply;
  const button = { addEventListener: (name, fn) => { clickSwitch = fn; } };
  const shadow = { getElementById: (id) => id === 'root' ? root : id === 'cap-switch' ? button : null };
  const host = {
    getAttribute: () => host.css, setAttribute: (_, value) => { host.css = value; },
    attachShadow: () => shadow, remove() {},
  };
  const document = {
    body: { appendChild(node) { node.parentElement = this; } },
    querySelector: () => null, querySelectorAll: () => [], getElementById: () => null, createElement: () => host,
  };
  const window = Object.assign(new EventTarget(), {
    location: new URL('https://localhost/c/conv-a'), navigation: new EventTarget(),
  });
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'panel', 'overlay-client.js'), 'utf8');
  const requests = [];
  const fetch = async (url, options) => {
    requests.push({ url, body: JSON.parse(options.body) });
    return new Promise((r) => { reply = (data) => r({ ok: true, json: async () => data }); });
  };
  const now = Date.now();
  const clock = class extends Date { static now() { return now; } };
  runInNewContext(source, { document, window, fetch, URLSearchParams, Date: clock, setInterval: () => 0, clearInterval() {}, setTimeout: () => 0 });
  const capsule = window.__AGYCodexBridgeOverlay;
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
    assert.match(root.innerHTML, /Codex · 6\.2-astra · 2\.0s/);
    assert.match(root.innerHTML, />开<[\s\S]*6\.2-astra[\s\S]*>max</);
    navigate('/c/conv-b');
    assert.match(root.innerHTML, />关<[\s\S]*Codex · 6\.2-sol[\s\S]*>low</);
    assert.doesNotMatch(root.innerHTML, /class="brand-icon running"/);
    clickSwitch({ stopPropagation() {} });
    assert.match(root.innerHTML, />开</);
    assert.deepEqual(requests[0].body, { conversationId: 'conv-b', enabled: true });
    capsule.updateState(structuredClone(snapshot));
    assert.match(root.innerHTML, />开</);
    reply({
      codexAccess: { conversationId: 'conv-b', enabled: true },
      conversationStates: { 'conv-b': { ...snapshot.conversationStates['conv-b'], updatedAt: 2, enabled: true } },
    });
    await new Promise((r) => setImmediate(r));
    assert.equal(capsule.getState().conversationStates['conv-b'].enabled, true);
    capsule.updateState(structuredClone(snapshot));
    assert.match(root.innerHTML, />开</);
    snapshot.activeJobs.push({ conversationId: 'conv-b', durationMs: 7000 });
    snapshot.conversationStates['conv-b'].updatedAt = 3;
    capsule.updateState(snapshot);
    assert.match(root.innerHTML, />关</);
    assert.match(root.innerHTML, /Codex · 6\.2-sol · 7\.0s/);
    navigate('/c/conv-a');
    assert.match(root.innerHTML, /Codex · 6\.2-astra · 2\.0s/);
    navigate('/c/idle');
    assert.doesNotMatch(root.innerHTML, /class="pill-wrap (failed|running)"/);
    assert.match(root.innerHTML, /fallback[\s\S]*>medium</);
    navigate('/c/conv-failed');
    assert.match(root.innerHTML, /class="pill-wrap failed"/);
    navigate('/');
    assert.doesNotMatch(root.innerHTML, /class="pill-wrap (failed|running)"/);
    clickSwitch({ stopPropagation() {} });
    assert.equal(requests.length, 2);
    assert.deepEqual(requests[1].body, { pendingNewConversation: true, enabled: false, draftKey: 'default' });
    reply({ pendingNewAccess: { default: { enabled: false } } });
    await new Promise((r) => setImmediate(r));
    assert.match(root.innerHTML, />关</);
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
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/app.js'), 'utf8');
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
  assert.match(header, /class="brand-logo" width="16" height="16"[\s\S]*?<h1>Codex<\/h1>\s*<button[^>]*id="top-sub"[\s\S]*?<button[^>]*id="btn-test-conn"[^>]*><svg[^>]+stroke="currentColor"/);
  assert.equal(getElementById('set-theme'), null);

  const bolt = getElementById('btn-test-conn');
  const toast = getElementById('toast-box');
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
  assert.deepEqual(posts, [{ path: '/api/test-connection', body: { conversationId: cid } }]);

  holdState = true;
  respond('/api/test-connection', {
    ok: true, appServerConnected: true, message: '连接正常 · fixture-model / high · 210ms',
    quota: { rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300 } } },
  });
  await settle();
  assert.ok(replies.has('/api/state'));
  assert.match(getElementById('access-quota').innerHTML, />5h 88%</);
  assert.equal(getElementById('top-sub').textContent, '已连接');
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
    { path: '/api/test-connection', body: { conversationId: cid } },
    { path: '/api/refresh', body: { conversationId: cid } },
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

test('Sidecar remembers each conversation’s capsule visibility and edits defaults independently', async (t) => {
  await withTempDir(async (dir) => {
    const cid = 'conv-a';
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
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

      await navigate('new-chat');
      assertToggle(true);
      await choose('set-dock', 'composer');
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
      assert.deepEqual(requests.at(-1).body, { settings: { enableWindowOverlay: true, capsuleDockMode: 'dual' } });
      assertDefaults('dual');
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
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/app.js'), 'utf8');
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
  const request = { path: '/api/refresh', method: 'POST', body: { conversationId: cid } };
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
    assert.match(node('tab-content').innerHTML, /跟随 config.toml \(live-model\)[\s\S]*Live Model/);
    assert.equal(node('top-sub').textContent, '已连接');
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
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'panel', 'web', 'app.js'), 'utf8');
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

test('Sidecar offers one smart preset per selector and shows actual parameters for running tasks', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const write = t.mock.method(hub.client, 'writeConfigEdits', async () => {});
    hub._modelsCache = [{ id: 'fixed-model', supportedReasoningEfforts: ['low', 'medium'], defaultReasoningEffort: 'medium' }];
    hub._configDefaults = { model: 'toml-model', model_reasoning_effort: 'high' };
    const conversationId = 'smart-panel';
    await hub.updateConversationState(conversationId, { enabled: true, model: 'fixed-model', reasoningEffort: 'medium' });
    const panel = mountSidecarFixture(hub, conversationId);
    const { node } = panel;
    const modelLabel = '由 Gemini 智能选择（按任务匹配模型）';
    const effortLabel = '由 Gemini 智能选择（按难度调档 · 最高 max）';
    const control = () => node('mon-control-slot').innerHTML;
    const settings = () => node('tab-content').innerHTML;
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
      await choose('wb-model-sel', AGENT_AUTO);
      checkOptions(control(), 'wb-model-sel', modelLabel, true);
      assert.ok(checkOptions(control(), 'wb-effort-sel', effortLabel, false).includes('ultra'));
      assert.match(control(), /当前生效：<strong>智能选模 \/ medium<\/strong>/);
      await choose('wb-effort-sel', AGENT_AUTO);
      checkOptions(control(), 'wb-effort-sel', effortLabel, true);
      assert.match(control(), /当前生效：<strong>智能选模 \/ 智能调档 \(≤max\)<\/strong>/);

      await panel.showTab('settings');
      checkOptions(settings(), 'set-default-model', modelLabel, false);
      checkOptions(settings(), 'set-default-effort', effortLabel, false);
      await choose('set-default-model', AGENT_AUTO);
      await choose('set-default-effort', AGENT_AUTO);
      checkOptions(settings(), 'set-default-model', modelLabel, true);
      checkOptions(settings(), 'set-default-effort', effortLabel, true);
      assert.equal(hub.store.getSettings().defaultModel, 'agent');
      assert.equal(hub.store.getSettings().defaultReasoningEffort, 'agent');
      await panel.showTab('monitor');
      node('wb-sync-toml').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.equal(node('toast-box').textContent, '智能选择模式仅保存在插件内，无需写入 config.toml');
      assert.equal(write.mock.callCount(), 0);

      await choose('wb-model-sel', '');
      await choose('wb-effort-sel', '');
      assert.match(control(), /默认 \(智能选模\)/);
      assert.match(control(), /默认 \(智能调档 \(≤max\)\)/);
      hub.store.createJob({ jobId: 'smart-job', conversationId, model: 'gpt-6.2-sol', reasoningEffort: 'medium' });
      await panel.poll();
      assert.match(node('mon-active-slot').innerHTML, /运行中的 Codex 任务 \(1\)/);
      assert.match(node('mon-active-slot').innerHTML, /<strong>gpt-6\.2-sol · medium<\/strong>/);
      assert.match(node('mon-inspector-slot').innerHTML, /<strong>gpt-6\.2-sol · medium<\/strong>/);
      await panel.showTab('history');
      assert.match(node('hist-list-slot').innerHTML, /class="badge">智能选模 · 智能调档 \(≤max\)<\/span>/);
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
      for (const [search, draftKey] of [['', 'default'], ['?project=p1', 'project:p1']]) {
        navigate('/', search);
        assert.equal(isOn(), false);
        click();
        assert.equal(isOn(), true);
        assert.equal(button().disabled, true);
        await flush();
        assert.match(button().getAttribute('title'), /发送首条消息后自动生效/);
        assert.equal(hub.getPendingNewAccessMap()[draftKey].enabled, true);
        assert.deepEqual(requests.at(-1), { path: '/api/access', body: { pendingNewConversation: true, enabled: true, draftKey } });
        overlay.updateState(structuredClone(before));
        assert.equal(isOn(), true, 'an older snapshot cannot erase the acknowledgement');
        click();
        assert.equal(isOn(), false);
        await flush();
        assert.deepEqual(hub.getPendingNewAccessMap(), {});
        assert.deepEqual(requests.at(-1).body, { pendingNewConversation: true, enabled: false, draftKey });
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
      assert.deepEqual(requests.at(-1).body, { conversationId: 'new-1', claimPendingNew: true, draftKey: 'project:p1' });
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

test('Sidecar keeps the access switch scoped and stable while welcome windows edit defaults in settings', async (t) => {
  await withTempDir(async (dir) => {
    const hub = new CodexBridgeHub({ dataDir: dir });
    t.mock.method(hub, 'warmMetadata', async () => {});
    const sync = t.mock.method(hub, 'syncSettingsToConfigToml', async () => ({ synced: true }));
    const panel = mountSidecarFixture(hub, '');
    const { node } = panel;
    try {
      await panel.flush();
      assert.equal(node('btn-toggle-codex').disabled, false);
      assert.equal(node('access-id').textContent, '新建对话');
      assert.equal(node('access-paused').hidden, false);
      assert.equal(node('wb-model-sel'), null);
      await panel.showTab('settings');
      const lock = node('set-default-lock');
      lock.checked = false;
      lock.dispatchEvent(new Event('change'));
      await panel.flush();
      assert.equal(hub.store.getSettings().defaultUiLockOverride, false);
      node('set-sync-toml').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(sync.mock.calls[0].arguments, [undefined]);

      await panel.showTab('monitor');
      panel.window.location.search = '?project=p1';
      await panel.poll();
      const toggle = node('btn-toggle-codex');
      assert.equal(toggle.getAttribute('aria-checked'), 'false');
      hub.setConversationAccess({ pendingNewConversation: true, enabled: true, draftKey: 'project:p1' });
      const invalidate = async () => {
        panel.window.dispatchEvent(Object.assign(new Event('message'), {
          source: panel.window.parent, data: 'agy-codex-bridge:access-changed',
        }));
        await panel.flush();
      };
      await invalidate();
      assert.equal(toggle.getAttribute('aria-checked'), 'true');
      hub.setConversationAccess({ pendingNewConversation: true, enabled: false, draftKey: 'project:p1' });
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
        { path: '/api/access', body: { pendingNewConversation: true, enabled: true, draftKey: 'project:p1' } },
        { path: '/api/access', body: { conversationId: '12345678-window-a', claimPendingNew: true, draftKey: 'project:p1' } },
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
      await panel.flush();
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
      const html = inspector().innerHTML;
      assert.match(html, /class="job-error-banner" role="alert"[\s\S]*Fixture interrupted &lt;fixture-error&gt;/);
      assert.match(html, /<strong>部分结果<\/strong> &lt;fixture-text&gt;/);
      assert.match(html, /&lt;fixture&gt;&amp;/);
      assert.doesNotMatch(html, /<fixture(?:>|-text>|-error>)|data-live-dur=/);
      assert.equal((html.match(/class="diff-file"/g) || []).length, 2);
      assert.match(html, /<strong title="src\/first file.txt">/);
      assert.match(html, /<strong title="src\/second.txt">/);
      assert.match(html, /class="diff-line diff-add">\+new &lt;entry&gt;/);
      assert.match(html, /class="diff-line diff-add">\+\+\+ b\/not-a-file/);
      assert.match(html, /class="diff-line diff-del">---old source/);

      inspector().querySelector('.md-copy-code').dispatchEvent(new Event('click'));
      await panel.flush();
      assert.deepEqual(panel.copied, [code]);
      inspector().querySelectorAll('[data-copy-diff-index]')[1].dispatchEvent(new Event('click'));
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
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars/panel/web/app.js'), 'utf8');
  runInNewContext(source, { document, window, URL, URLSearchParams, performance, setInterval: (fn) => { poll = fn; } });
  const settle = () => new Promise((resolve) => setImmediate(resolve));
  const tick = async () => { poll(); await settle(); };
  const inspector = () => getElementById('mon-inspector-slot').innerHTML.replace(/<span class="speed-unit">(tok\/s)<\/span>/g, '$1');
  const activeList = () => getElementById('mon-active-slot').innerHTML;
  await settle();

  const head = inspector().split('工作目录')[0];
  assert.match(head, /class="card-head inspector-head">\s*<div class="inspector-head-main">\s*<div class="row">/);
  assert.match(head, /id="btn-copy-prompt"[\s\S]*id="btn-copy-reply"[\s\S]*id="btn-inspector-bottom"[\s\S]*id="btn-job-cancel"[\s\S]*<div class="inspector-speed is-live"/);
  assert.match(inspector(), /class="speed-main">测速中…<\/div>\s*<div class="speed-sub">等待首轮推理返回/);
  assert.match(activeList(), /class="badge run">thinking · 2\.5s · 9\.5 tok\/s/);
  assert.match(inspector(), /Tokens: 输入 144059\s+<span title="缓存命中 142464 \/ 144059">\(缓存 98\.9%\)<\/span>\s+\/ 输出 42 \(思考 10\)/);

  // Only the usage summary changes. The fetched detail still has the original counts.
  for (const [inputTokens, cachedInputTokens, percent] of [[300, 240, 80], [0, 240, 0], [300, 400, 100], [300, -1, 0]]) {
    record = { ...job, tokenUsage: { ...job.tokenUsage, inputTokens, cachedInputTokens } };
    await tick();
    const cache = `<span title="缓存命中 ${cachedInputTokens} / ${inputTokens}">(缓存 ${percent}%)</span>`;
    assert.ok(inspector().includes(cache), `Expected ${cache} in the inspector`);
  }

  record = { ...job, phase: 'running_command' };
  await tick();
  assert.match(inspector(), /class="speed-main">命令执行中/);

  const streaming = { streamTps: 23.4, ttftMs: 350, samples: 0, estimated: true };
  record = { ...job, phase: 'responding', speed: streaming };
  await tick();
  assert.match(inspector(), /class="speed-main">23\.4 tok\/s<\/div>\s*<div class="speed-sub">实时估算 · 首响 0\.3s/);
  assert.match(activeList(), /class="badge run">responding · 2\.5s · 23\.4 tok\/s/);

  const exact = {
    currentTps: 40, avgTps: 35.5, peakTps: 40, streamTps: null, ttftMs: 350,
    llmDurationMs: 4000, outputTokens: 142, samples: 2, estimated: false,
  };
  record = detail = { ...job, phase: 'responding', updatedAt: '2026-01-01T00:00:03Z',
    speed: { ...exact, streamTps: 48, estimated: true } };
  await tick();
  assert.match(inspector(), /class="speed-main">48\.0 tok\/s<\/div>\s*<div class="speed-sub">实时估算 · 均速 35\.5 · 峰值 40\.0/);
  assert.match(activeList(), /class="badge run">responding · 2\.5s · 40\.0 tok\/s/);

  record = { ...record, speed: exact };
  await tick();
  assert.match(inspector(), /class="speed-main">40\.0 tok\/s/);
  assert.doesNotMatch(inspector(), /实时估算/);

  record = { ...record, phase: 'running_command' };
  await tick();
  assert.match(inspector(), /class="speed-main">40\.0 tok\/s<\/div>\s*<div class="speed-sub">上轮实测 · 命令执行中/);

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
  assert.match(inspector(), /class="speed-main">60\.0 tok\/s<\/div>\s*<div class="speed-sub">末轮实测 · 120 tok/);

  record = { ...record, jobId: 'legacy-short-tail' };
  detail = { ...record, steps: [...detail.steps, { kind: 'command', ts: '2026-01-01T00:00:09.800Z' }] };
  await tick();
  assert.match(inspector(), /class="speed-main">12\.0 tok\/s<\/div>\s*<div class="speed-sub">平均产出 · 120 tok/);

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
  let reply, inspectorTop, inspectorBottom, poll;
  const inspector = {
    querySelector: () => null,
    querySelectorAll: (selector) => selector === '[data-scroll-key]' && reply ? [reply] : [],
    set innerHTML(html) {
      const match = html.match(/data-scroll-key="(reply-pre:[^"]+)">([^<]*)<\/div>/);
      reply = match ? scrollBox(match[1], match[2].length, 100) : null;
      inspectorTop = /Codex 最终回复[\s\S]*<div class="inspector-foot">\s*<button[^>]+id="btn-inspector-top"[^>]*>↑ 到顶部<\/button>/.test(html) ? new EventTarget() : null;
      inspectorBottom = html.includes('id="btn-inspector-bottom"') ? new EventTarget() : null;
      page.scrollHeight = pageHeight;
    },
  };
  const document = {
    scrollingElement: page, documentElement: { setAttribute() {} },
    getElementById: (id) => ({
      app: root, 'tab-content': { getAttribute: () => 'monitor' }, 'mon-inspector-slot': inspector,
      'btn-scroll-top': topFab, 'btn-scroll-bottom': bottomFab,
      'btn-inspector-top': inspectorTop, 'btn-inspector-bottom': inspectorBottom,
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
  const source = readFileSync(join(PLUGIN_ROOT, 'sidecars', 'panel', 'web', 'app.js'), 'utf8');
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

  inspectorBottom.dispatchEvent(new Event('click'));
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
  inspectorTop.dispatchEvent(new Event('click'));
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
  inspectorBottom.dispatchEvent(new Event('click'));
  inspectorTop.dispatchEvent(new Event('click'));
  await grow();
  assertAtTop();
});

test('MCP server stdio handshake, codex_models, and codex_read_slice work end-to-end', async () => {
  await withTempDir(async (dataDir) => {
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
      assert.ok(runParams.reasoningEffort.enum.includes('ultra'));
      assert.ok(!runParams.reasoningEffort.enum.includes(AGENT_AUTO));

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
