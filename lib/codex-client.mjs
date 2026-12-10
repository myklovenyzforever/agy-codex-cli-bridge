/**
 * @fileoverview Persistent JSON-RPC v2 client for OpenAI Codex (`codex app-server --listen stdio://`).
 */

import { execFileSync, spawn } from 'node:child_process';
import { accessSync, constants, existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { EventEmitter } from 'node:events';
import { normalizeWindowsPath, resolveCodexHomeDir } from './paths.mjs';

const IS_WIN = process.platform === 'win32';
const DEFAULT_RPC_TIMEOUT_MS = 25_000;

/**
 * Resolve how to launch Codex without spawning an extra visible cmd window or failing on `.cmd` shims.
 */
export function resolveCodexLaunchSpec(env = process.env) {
  const explicit = String(env?.CODEX_BIN || '').trim();
  if (explicit && existsSync(explicit)) {
    return buildLaunchSpecFromPath(explicit);
  }

  const pathDirs = String(env?.PATH || env?.Path || '')
    .split(IS_WIN ? ';' : ':')
    .filter(Boolean);

  const candidateNames = IS_WIN
    ? ['codex.exe', 'codex.cmd', 'codex']
    : ['codex'];

  for (const dir of pathDirs) {
    for (const name of candidateNames) {
      const full = join(dir, name);
      if (existsSync(full)) {
        return buildLaunchSpecFromPath(full);
      }
    }
  }

  if (IS_WIN) {
    const appDataNpm = join(env?.APPDATA || '', 'npm', 'codex.cmd');
    if (existsSync(appDataNpm)) {
      return buildLaunchSpecFromPath(appDataNpm);
    }
  }

  return { command: IS_WIN ? 'codex.cmd' : 'codex', baseArgs: [], shell: IS_WIN, resolvedPath: 'codex' };
}

function buildLaunchSpecFromPath(binPath) {
  const lower = binPath.toLowerCase();
  if (IS_WIN && lower.endsWith('.cmd')) {
    // Parse npm's codex.cmd shim so we can run node.exe directly with no shell window flash.
    try {
      const text = readFileSync(binPath, 'utf8');
      const m = text.match(/"%dp0%\\([^"]+?codex\.js)"/i) || text.match(/"([^"]+?@openai[\\/]codex[\\/]bin[\\/]codex\.js)"/i);
      if (m) {
        const scriptPath = resolve(dirname(binPath), m[1]);
        if (existsSync(scriptPath)) {
          return {
            command: process.execPath,
            baseArgs: [scriptPath],
            shell: false,
            resolvedPath: scriptPath,
          };
        }
      }
    } catch {
      // fall through
    }
    return {
      command: process.env.ComSpec || 'cmd.exe',
      baseArgs: ['/d', '/c', binPath],
      shell: false,
      resolvedPath: binPath,
    };
  }
  return {
    command: binPath,
    baseArgs: [],
    shell: false,
    resolvedPath: binPath,
  };
}

export function isCodexExecutable(path) {
  if (!path) return false;
  try {
    accessSync(path, constants.X_OK);
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

export function readCachedModelsFallback(env = process.env) {
  const cachePath = join(resolveCodexHomeDir(env), 'models_cache.json');
  try {
    if (!existsSync(cachePath)) return [];
    const data = JSON.parse(readFileSync(cachePath, 'utf8'));
    const list = Array.isArray(data?.models) ? data.models : [];
    return list
      .filter((m) => m && (m.slug || m.id) && m.visibility !== 'hide')
      .map((m) => ({
        id: m.slug || m.id,
        displayName: m.display_name || m.slug || m.id,
        description: m.description || '',
        defaultReasoningEffort: m.default_reasoning_level || 'medium',
        supportedReasoningEfforts: (m.supported_reasoning_levels || [])
          .map((e) => (typeof e === 'string' ? e : e?.effort))
          .filter(Boolean),
        contextWindow: Number(m.context_window || 0) || null,
        hidden: m.visibility === 'hide',
      }));
  } catch {
    return [];
  }
}

export function killProcessTree(pid) {
  const num = Number(pid);
  if (!Number.isInteger(num) || num <= 0) return;
  if (IS_WIN) {
    try {
      execFileSync('taskkill', ['/pid', String(num), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
        timeout: 4000,
      });
    } catch {
      try {
        process.kill(num, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  } else {
    try {
      process.kill(-num, 'SIGKILL');
    } catch {
      try {
        process.kill(num, 'SIGKILL');
      } catch {
        // ignore
      }
    }
  }
}

export class CodexAppClient extends EventEmitter {
  constructor({ env = process.env, spawnProcess = spawn } = {}) {
    super();
    this.env = env;
    this._spawn = spawnProcess;
    this._generation = null;
    this._launchInfo = null;
    this._startPromise = null;
    this._nextStartAt = 0;
    this._shuttingDown = false;
  }

  get isRunning() {
    const g = this._generation;
    return Boolean(g?.initialized && !g.ended && g.proc.exitCode === null && !g.proc.signalCode);
  }

  get diagnostics() {
    const g = this._generation;
    return {
      connected: this.isRunning,
      pid: g && !g.ended ? g.proc.pid : null,
      resolvedBin: this._launchInfo?.resolvedPath || null,
      userAgent: g?.userAgent || null,
      stderrTail: g?.stderr.slice(-15) || [],
    };
  }

  async ensureStarted() {
    if (this._shuttingDown) throw new Error('Codex client is shutting down');
    if (this.isRunning) return;
    this._startPromise ??= this._startWithRetry().finally(() => { this._startPromise = null; });
    return this._startPromise;
  }

  async _startWithRetry() {
    for (let attempt = 0; ; attempt++) {
      await this._retire(this._generation);
      const wait = this._nextStartAt - Date.now();
      if (wait > 0) await delay(wait);
      if (this._shuttingDown) throw new Error('Codex client is shutting down');
      try {
        await this._startInternal();
        return;
      } catch (err) {
        this._nextStartAt = Date.now() + 150 * 2 ** attempt;
        await this._retire(this._generation);
        if (attempt >= 1 || this._shuttingDown) throw err;
      }
    }
  }

  async _startInternal() {
    const spec = resolveCodexLaunchSpec(this.env);
    this._launchInfo = spec;
    const childEnv = { ...this.env };
    // Prevent Codex CLI from aborting when parent harness sets TERM=dumb.
    delete childEnv.TERM;
    childEnv.NO_COLOR = '1';

    const args = [...spec.baseArgs, 'app-server', '--listen', 'stdio://'];
    const proc = this._spawn(spec.command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      shell: spec.shell,
      detached: !IS_WIN,
      windowsHide: true,
    });
    const g = {
      proc, pending: new Map(), nextId: 1, stdout: '', stderr: [], initialized: false, ended: false,
    };
    g.exited = new Promise((resolve) => { g.markExited = resolve; });
    this._generation = g;
    const end = (error) => {
      if (g.ended) return;
      g.ended = true;
      for (const p of g.pending.values()) {
        clearTimeout(p.timer);
        p.reject(error);
      }
      g.pending.clear();
      if (this._generation === g && g.initialized && !this._shuttingDown) {
        this._nextStartAt = Date.now() + 150;
        this.emit('disconnected', { code: proc.exitCode, signal: proc.signalCode, stderrTail: g.stderr.slice(-10) });
      }
    };
    g.end = end;
    const onExit = (code, signal) => {
      if (g.didExit) return;
      // The leader can exit on stdin EOF while a descendant still owns a pipe.
      if (!IS_WIN && proc.pid) {
        try { process.kill(-proc.pid, 'SIGKILL'); } catch { /* group already empty */ }
      }
      end(new Error(`codex app-server exited (code=${code}, signal=${signal})`));
      g.didExit = true;
      g.markExited();
    };
    proc.once('exit', onExit);
    proc.once('close', onExit);
    proc.on('error', end);
    proc.stdin.on('error', end);
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => {
      if (this._generation === g && !g.ended) this._onStdoutData(chunk, g);
    });
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        g.stderr.push(line.slice(0, 400));
        if (g.stderr.length > 50) g.stderr.shift();
      }
    });

    const initRes = await this._sendRequest('initialize', {
      clientInfo: {
        name: 'agy-codex-bridge',
        title: 'AGY-Codex-Bridge',
        version: '1.4.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    }, 20_000);

    if (g.ended || this._shuttingDown) throw new Error('Codex initialization interrupted');
    g.userAgent = initRes?.userAgent || '';
    this._sendNotification('initialized', {});
    g.initialized = true;
    this.emit('connected', { userAgent: g.userAgent });
  }

  _onStdoutData(chunk, g) {
    g.stdout += chunk;
    const lines = g.stdout.split(/\r?\n/);
    g.stdout = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      if (this._generation !== g || g.ended) return;
      this._handleMessage(msg, g);
    }
  }

  _handleMessage(msg, g = this._generation) {
    if (!msg || typeof msg !== 'object') return;

    // Server-initiated request (has both id and method)
    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg, g);
      return;
    }

    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = g.pending.get(msg.id);
      if (!pending) return;
      g.pending.delete(msg.id);
      clearTimeout(pending.timer);
      if (msg.error) {
        const errMsg = msg.error.message || JSON.stringify(msg.error);
        const err = new Error(`Codex RPC [${pending.method}] error: ${errMsg}`);
        err.rpcCode = msg.error.code;
        err.rpcData = msg.error.data;
        pending.reject(err);
      } else {
        pending.resolve(msg.result);
      }
      return;
    }

    // Notification
    if (msg.method) {
      this.emit('notification', { method: msg.method, params: msg.params || {} });
    }
  }

  _handleServerRequest(msg, g) {
    const { id, method, params = {} } = msg;
    let result;
    const command = method === 'item/commandExecution/requestApproval' || method === 'execCommandApproval';
    const file = method === 'item/fileChange/requestApproval' || method === 'applyPatchApproval';
    const legacy = method === 'execCommandApproval' || method === 'applyPatchApproval';
    if (command || file) {
      result = { decision: legacy ? 'abort' : 'decline' };
    } else if (method === 'item/tool/requestUserInput') {
      result = { answers: {} };
    } else if (method === 'item/permissions/requestApproval') {
      result = { permissions: {}, scope: 'turn' };
    }
    const reply = result ? { result } : { error: { code: -32601, message: `Unsupported app-server request: ${method}` } };
    try {
      this._writeRaw({ jsonrpc: '2.0', id, ...reply });
    } catch (err) {
      g.end(err);
      return;
    }
    if (command || file) this.emit('approvalDenied', {
      kind: command ? 'command' : 'file', legacy,
      threadId: params?.threadId || params?.conversationId, turnId: params?.turnId,
    });
  }

  _writeRaw(payload) {
    const stdin = this._generation?.proc.stdin;
    if (this._generation?.ended || !stdin?.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    stdin.write(JSON.stringify(payload) + '\n', 'utf8');
  }

  _sendNotification(method, params = {}) {
    this._writeRaw({ jsonrpc: '2.0', method, params });
  }

  _sendRequest(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const g = this._generation;
    if (!g || g.ended) return Promise.reject(new Error("Codex app-server is unavailable"));
    const id = g.nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        g.pending.delete(id);
        rejectPromise(new Error(`Codex RPC [${method}] timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      g.pending.set(id, { method, timer, resolve: resolvePromise, reject: rejectPromise });
      try {
        this._writeRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        g.pending.delete(id);
        clearTimeout(timer);
        rejectPromise(err);
      }
    });
  }

  async request(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    await this.ensureStarted();
    return this._sendRequest(method, params, timeoutMs);
  }

  async listModels() {
    const rows = [];
    const seen = new Set();
    let cursor;
    do {
      const res = await this.request('model/list', { includeHidden: true, ...(cursor && { cursor }) }, 20_000);
      if (Array.isArray(res?.data)) rows.push(...res.data);
      cursor = res?.nextCursor;
      if (cursor && seen.has(cursor)) throw new Error('Codex model/list repeated a pagination cursor');
      seen.add(cursor);
    } while (cursor);
    return rows.map((m) => ({
      id: m.id || m.model,
      displayName: m.displayName || m.id || m.model,
      description: m.description || '',
      hidden: Boolean(m.hidden),
      isDefault: Boolean(m.isDefault),
      defaultReasoningEffort: m.defaultReasoningEffort || 'medium',
      supportedReasoningEfforts: (m.supportedReasoningEfforts || [])
        .map((e) => (typeof e === 'string' ? e : e?.reasoningEffort || e?.effort))
        .filter(Boolean),
      inputModalities: m.inputModalities || ['text'],
      additionalSpeedTiers: m.additionalSpeedTiers || [],
      contextWindow: m.contextWindow || null,
    }));
  }

  async readRateLimits() {
    return this.request('account/rateLimits/read', {}, 15_000);
  }

  async readAccount() {
    return this.request('account/read', { refreshToken: false }, 15_000);
  }

  async readConfig() {
    return this.request('config/read', { includeLayers: false }, 15_000);
  }

  async writeConfigEdits(edits, { reloadUserConfig = true } = {}) {
    return this.request(
      'config/batchWrite',
      {
        edits,
        reloadUserConfig,
      },
      15_000
    );
  }

  async startThread({ cwd, model = null, sandbox = 'workspace-write', approvalPolicy = 'never', developerInstructions = null, config = null }) {
    const params = {
      cwd: normalizeWindowsPath(cwd),
      sandbox,
      approvalPolicy,
      ephemeral: false,
    };
    if (model) params.model = model;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    if (config && Object.keys(config).length > 0) params.config = config;
    return this.request('thread/start', params, 25_000);
  }

  async resumeThread({ threadId, cwd = null, model = null, sandbox = null, approvalPolicy = 'never', developerInstructions = null, config = null }) {
    const params = { threadId, approvalPolicy };
    if (cwd) params.cwd = normalizeWindowsPath(cwd);
    if (model) params.model = model;
    if (sandbox) params.sandbox = sandbox;
    if (developerInstructions) params.developerInstructions = developerInstructions;
    if (config && Object.keys(config).length > 0) params.config = config;
    return this.request('thread/resume', params, 25_000);
  }

  async startTurn({ threadId, input, cwd = null, model = null, effort = null, sandboxPolicy = null, approvalPolicy = 'never', outputSchema = null }) {
    const params = {
      threadId,
      input,
      approvalPolicy,
    };
    if (cwd) params.cwd = normalizeWindowsPath(cwd);
    if (model) params.model = model;
    if (effort) params.effort = effort;
    if (sandboxPolicy) params.sandboxPolicy = sandboxPolicy;
    if (outputSchema) params.outputSchema = outputSchema;
    return this.request('turn/start', params, 25_000);
  }

  async steerTurn({ threadId, expectedTurnId, input }) {
    return this.request('turn/steer', { threadId, expectedTurnId, input }, 15_000);
  }

  async interruptTurn({ threadId, turnId }) {
    return this.request('turn/interrupt', { threadId, turnId }, 10_000);
  }

  async compactThread({ threadId }) {
    return this.request('thread/compact/start', { threadId }, 25_000);
  }

  async forkThread({ threadId, cwd = null }) {
    const params = { threadId };
    if (cwd) params.cwd = normalizeWindowsPath(cwd);
    return this.request('thread/fork', params, 25_000);
  }

  async archiveThread({ threadId }) {
    return this.request('thread/archive', { threadId }, 15_000);
  }

  async readThread({ threadId, includeTurns = false }) {
    return this.request('thread/read', { threadId, includeTurns }, 15_000);
  }

  async _retire(g) {
    if (!g || g.didExit) return;
    g.retiring ??= (async () => {
      // Wait for the actual process exit before reusing stdio. A late close may still follow it.
      const killTimer = setTimeout(() => {
        if (!g.didExit && g.proc.pid) killProcessTree(g.proc.pid);
      }, 1000);
      let deadline;
      try {
        g.proc.stdin.end();
        await Promise.race([g.exited, new Promise((_, reject) => {
          deadline = setTimeout(() => reject(new Error('Timed out stopping codex app-server')), 6000);
        })]);
      } finally {
        clearTimeout(killTimer);
        clearTimeout(deadline);
      }
    })().finally(() => { g.retiring = null; });
    await g.retiring;
  }

  async shutdown() {
    this._shuttingDown = true;
    await this._retire(this._generation);
    await this._startPromise?.catch(() => {});
  }
}
