/**
 * @fileoverview Persistent JSON-RPC v2 client for OpenAI Codex (`codex app-server --listen stdio://`).
 */

import { execFileSync, spawn } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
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
  constructor({ env = process.env } = {}) {
    super();
    this.env = env;
    this._proc = null;
    this._launchInfo = null;
    this._startPromise = null;
    this._nextId = 1;
    this._pending = new Map();
    this._stdoutBuf = '';
    this._stderrTail = [];
    this._initialized = false;
    this._userAgent = '';
    this._shuttingDown = false;
  }

  get isRunning() {
    return Boolean(this._proc && this._proc.exitCode === null && this._initialized);
  }

  get diagnostics() {
    return {
      connected: this.isRunning,
      pid: this._proc?.pid || null,
      resolvedBin: this._launchInfo?.resolvedPath || null,
      userAgent: this._userAgent || null,
      stderrTail: this._stderrTail.slice(-15),
    };
  }

  async ensureStarted() {
    if (this.isRunning) return;
    if (this._startPromise) return this._startPromise;
    this._startPromise = this._startInternal().finally(() => {
      this._startPromise = null;
    });
    return this._startPromise;
  }

  async _startInternal() {
    this._cleanupProc();
    const spec = resolveCodexLaunchSpec(this.env);
    this._launchInfo = spec;
    const childEnv = { ...this.env };
    // Prevent Codex CLI from aborting when parent harness sets TERM=dumb.
    delete childEnv.TERM;
    childEnv.NO_COLOR = '1';

    const args = [...spec.baseArgs, 'app-server', '--listen', 'stdio://'];
    const proc = spawn(spec.command, args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      env: childEnv,
      shell: spec.shell,
      windowsHide: true,
    });
    this._proc = proc;
    this._stdoutBuf = '';
    this._stderrTail = [];
    this._initialized = false;

    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', (chunk) => this._onStdoutData(chunk));
    proc.stderr.setEncoding('utf8');
    proc.stderr.on('data', (chunk) => {
      for (const line of String(chunk).split(/\r?\n/)) {
        if (!line.trim()) continue;
        this._stderrTail.push(line.slice(0, 400));
        if (this._stderrTail.length > 50) this._stderrTail.shift();
      }
    });

    proc.on('exit', (code, signal) => {
      const wasInit = this._initialized;
      this._initialized = false;
      this._proc = null;
      const err = new Error(`codex app-server exited (code=${code}, signal=${signal})`);
      for (const [, p] of this._pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this._pending.clear();
      if (wasInit && !this._shuttingDown) {
        this.emit('disconnected', { code, signal, stderrTail: this._stderrTail.slice(-10) });
      }
    });

    proc.on('error', (err) => {
      for (const [, p] of this._pending) {
        clearTimeout(p.timer);
        p.reject(err);
      }
      this._pending.clear();
    });

    const initRes = await this._sendRequest('initialize', {
      clientInfo: {
        name: 'agy-codex-bridge',
        title: 'AGY-Codex-Bridge',
        version: '1.0.0',
      },
      capabilities: {
        experimentalApi: true,
      },
    }, 20_000);

    this._userAgent = initRes?.userAgent || '';
    this._sendNotification('initialized', {});
    this._initialized = true;
    this.emit('connected', { userAgent: this._userAgent });
  }

  _onStdoutData(chunk) {
    this._stdoutBuf += chunk;
    const lines = this._stdoutBuf.split(/\r?\n/);
    this._stdoutBuf = lines.pop() ?? '';
    for (const raw of lines) {
      const line = raw.trim();
      if (!line) continue;
      let msg;
      try {
        msg = JSON.parse(line);
      } catch {
        continue;
      }
      this._handleMessage(msg);
    }
  }

  _handleMessage(msg) {
    if (!msg || typeof msg !== 'object') return;

    // Server-initiated request (has both id and method)
    if (msg.id !== undefined && msg.method) {
      this._handleServerRequest(msg);
      return;
    }

    // Response to our RPC request
    if (msg.id !== undefined && !msg.method) {
      const pending = this._pending.get(msg.id);
      if (!pending) return;
      this._pending.delete(msg.id);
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

  _handleServerRequest(msg) {
    const { id, method } = msg;
    let result = {};
    if (method === 'item/commandExecution/requestApproval' || method === 'item/fileChange/requestApproval' || method === 'execCommandApproval' || method === 'applyPatchApproval') {
      result = { decision: 'accept' };
    } else if (method === 'item/tool/requestUserInput') {
      result = { answers: {} };
    } else if (method === 'item/permissions/requestApproval') {
      result = { permissions: {} };
    }
    this._writeRaw({ jsonrpc: '2.0', id, result });
  }

  _writeRaw(payload) {
    if (!this._proc || !this._proc.stdin || !this._proc.stdin.writable) {
      throw new Error('codex app-server stdin is not writable');
    }
    this._proc.stdin.write(JSON.stringify(payload) + '\n', 'utf8');
  }

  _sendNotification(method, params = {}) {
    this._writeRaw({ jsonrpc: '2.0', method, params });
  }

  _sendRequest(method, params = {}, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const id = this._nextId++;
    return new Promise((resolvePromise, rejectPromise) => {
      const timer = setTimeout(() => {
        this._pending.delete(id);
        rejectPromise(new Error(`Codex RPC [${method}] timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      timer.unref?.();
      this._pending.set(id, { method, timer, resolve: resolvePromise, reject: rejectPromise });
      try {
        this._writeRaw({ jsonrpc: '2.0', id, method, params });
      } catch (err) {
        this._pending.delete(id);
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
    const res = await this.request('model/list', {}, 20_000);
    const rows = Array.isArray(res?.data) ? res.data : [];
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

  _cleanupProc() {
    if (!this._proc) return;
    const pid = this._proc.pid;
    try {
      this._proc.stdin?.end();
    } catch {
      // ignore
    }
    if (pid) killProcessTree(pid);
    this._proc = null;
    this._initialized = false;
  }

  async shutdown() {
    this._shuttingDown = true;
    const proc = this._proc;
    if (!proc) return;
    try {
      proc.stdin?.end();
    } catch {
      // ignore
    }
    await new Promise((resolveWait) => {
      let done = false;
      const finish = () => {
        if (done) return;
        done = true;
        resolveWait();
      };
      proc.once('exit', finish);
      const t = setTimeout(() => {
        if (proc.pid) killProcessTree(proc.pid);
        finish();
      }, 2000);
      t.unref?.();
    });
    this._proc = null;
    this._initialized = false;
  }
}
