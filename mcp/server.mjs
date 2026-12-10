/**
 * @fileoverview Stdio MCP server exposing AGY-Codex-Bridge tools over the shared Control Hub.
 */

import { readFileSlice } from '../lib/file-tools.mjs';
import { AUTO_MAX_REASONING_EFFORT, REASONING_EFFORTS, SANDBOX_MODES } from '../lib/paths.mjs';
import { HubClient } from './hub-client.mjs';

const SERVER_INFO = {
  name: 'agy-codex-bridge',
  version: '1.4.0',
};

const encodingParam = { type: 'string', enum: ['utf-8', 'utf-16le', 'utf-16be'],
  description: 'Optional encoding for ambiguous text without a BOM.' };
const windowIdParam = { type: 'string', description: 'Current Antigravity window ID, when supplied by the host.' };
const projectParam = { type: 'string', description: 'Current Antigravity project identifier, when available.' };

const TOOLS = [
  {
    name: 'codex_models',
    description:
      'List locally available OpenAI Codex models, supported reasoning efforts, current UI-selected defaults, per-conversation Codex ON/OFF switch status, ~/.codex/config.toml defaults, and live account rate-limit quotas.',
    inputSchema: {
      type: 'object',
      properties: {
        forceRefresh: {
          type: 'boolean',
          description: 'Set true to query live model/list and quota from codex app-server.',
        },
        windowId: windowIdParam,
        project: projectParam,
        cwd: { type: 'string', description: 'Current workspace path for matching a pending new conversation.' },
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID to check its exact Codex switch state.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_run',
    description:
      'Run a task with local OpenAI Codex CLI via codex app-server. Enforces the per-conversation Codex ON/OFF switch (blocked if OFF). Respects the user-selected model, reasoning effort, and sandbox from the Floating Capsule / Right Sidecar Panel unless explicitly overridden. Waits up to waitSec (max 120s) and seamlessly continues in the background if still running so MCP timeouts never happen.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          minLength: 1,
          description: 'Clear task prompt for Codex. Do NOT paste huge file contents inline; use the files array instead.',
        },
        cwd: {
          type: 'string',
          description: 'Absolute working directory path (strongly recommended).',
        },
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID used to check the per-conversation Codex ON/OFF switch.',
        },
        mode: {
          type: 'string',
          enum: ['code', 'ask', 'review'],
          default: 'code',
          description: 'code (uses selected sandbox), ask (read-only analysis), or review (read-only code review).',
        },
        windowId: windowIdParam,
        project: projectParam,
        files: {
          type: 'array',
          description: 'Optional files or line ranges to inspect/attach safely without overflowing prompt buffers.',
          items: {
            type: 'object',
            properties: {
              path: { type: 'string' },
              startLine: { type: 'integer', minimum: 1 },
              endLine: { type: 'integer', minimum: 1 },
              focus: { type: 'string' },
              encoding: encodingParam,
            },
            required: ['path'],
          },
        },
        readableRoots: {
          type: 'array',
          items: { type: 'string' },
          description: 'Additional read-only reference directories outside cwd.',
        },
        threadId: { type: 'string', description: 'Existing Codex threadId to continue a conversation.' },
        sessionKey: { type: 'string', description: 'Persistent thread alias scoped to the Antigravity conversation and normalized task cwd.' },
        model: {
          type: 'string',
          description: 'Optional concrete model ID. When effectiveDefaults.agentAutoModel from codex_models is true, pass a listed model suited to the task without forceModel. Omit this parameter to use the configured fallback.',
        },
        reasoningEffort: {
          type: 'string',
          enum: [...REASONING_EFFORTS],
          description: `Optional reasoning effort. When effectiveDefaults.agentAutoReasoningEffort from codex_models is true, pass a supported effort suited to task difficulty, up to ${AUTO_MAX_REASONING_EFFORT}, without forceModel. Omit this parameter to use the configured fallback.`,
        },
        sandbox: {
          type: 'string',
          enum: [...SANDBOX_MODES],
          description: 'Optional sandbox policy. Omit to follow the Floating Capsule / Workbench selection.',
        },
        forceModel: {
          type: 'boolean',
          description: `Set true only to apply a model or effort explicitly requested by the user for this call. The effectiveDefaults.agentAutoModel and effectiveDefaults.agentAutoReasoningEffort flags already allow Gemini to pass the corresponding choices without forceModel, with automatic effort capped at ${AUTO_MAX_REASONING_EFFORT}.`,
        },
        waitSec: {
          type: 'integer',
          minimum: 5,
          maximum: 120,
          description: 'Max foreground wait in seconds (default 90, capped at 120). Longer tasks return status=running with jobId.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_wait',
    description:
      'Wait for, check live steps of, steer mid-turn, or cancel a background Codex job returned by codex_run.',
    inputSchema: {
      type: 'object',
      properties: {
        jobId: { type: 'string', minLength: 1 },
        waitSec: {
          type: 'integer',
          minimum: 5,
          maximum: 120,
          default: 90,
          description: 'Seconds to wait before returning running status again.',
        },
        steer: {
          type: 'string',
          description: 'Optional mid-turn steering instruction injected into the currently running turn.',
        },
        cancel: {
          type: 'boolean',
          description: 'Set true to interrupt and cancel the running Codex job.',
        },
      },
      required: ['jobId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_sessions',
    description: 'List active jobs and persistent Codex threads, or read, compact, fork, or close a thread.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'read', 'compact', 'fork', 'close'],
          default: 'list',
        },
        threadId: { type: 'string' },
        sessionKey: { type: 'string' },
        conversationId: { type: 'string' },
        cwd: { type: 'string' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_read_slice',
    description:
      'Safely read any local text file by line range (UTF-8 / UTF-16LE / UTF-16BE, BOM aware) with bounded output and numbered lines.',
    inputSchema: {
      type: 'object',
      properties: {
        path: { type: 'string', minLength: 1 },
        encoding: encodingParam,
        startLine: { type: 'integer', minimum: 1, default: 1 },
        endLine: { type: 'integer', minimum: 1 },
      },
      required: ['path'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_ui',
    description:
      'Get the AGY-Codex-Bridge Right Sidecar Panel link, per-conversation Codex ON/OFF switch status, and active floating capsule / configuration status.',
    inputSchema: {
      type: 'object',
      properties: {
        conversationId: {
          type: 'string',
          description: 'Optional current Antigravity Conversation ID to inspect its switch state.',
        },
      },
      additionalProperties: false,
    },
  },
];

const hubClient = new HubClient({ role: 'mcp' });

// Start Control Hub promptly so the Floating Capsule appears even before the first tool call.
void hubClient.ensureHub().catch(() => {});

function writeResponse(payload) {
  process.stdout.write(JSON.stringify(payload) + '\n');
}

function toolOk(data) {
  const text = typeof data === 'string' ? data : JSON.stringify(data, null, 2);
  return {
    content: [{ type: 'text', text }],
    structuredContent: typeof data === 'object' && data !== null ? data : { result: data },
  };
}

function toolErr(message) {
  return {
    isError: true,
    content: [{ type: 'text', text: `Error: ${message}` }],
  };
}

async function handleToolCall(name, args = {}) {
  switch (name) {
    case 'codex_models': {
      const qs = new URLSearchParams();
      if (args?.forceRefresh) qs.set('force', '1');
      for (const key of ['conversationId', 'windowId', 'project', 'cwd']) {
        if (args[key]) qs.set(key, args[key]);
      }
      const suffix = qs.toString() ? `?${qs.toString()}` : '';
      return hubClient.callApi(`/api/models${suffix}`, { method: 'GET', timeoutMs: 25_000 });
    }
    case 'codex_run': {
      return hubClient.callApi('/api/run', { method: 'POST', body: args, timeoutMs: 145_000 });
    }
    case 'codex_wait': {
      return hubClient.callApi('/api/wait', { method: 'POST', body: args, timeoutMs: 145_000 });
    }
    case 'codex_sessions': {
      return hubClient.callApi('/api/thread', { method: 'POST', body: args, timeoutMs: 30_000 });
    }
    case 'codex_read_slice': {
      return readFileSlice(args.path, { startLine: args.startLine, endLine: args.endLine, encoding: args.encoding });
    }
    case 'codex_ui': {
      const lease = await hubClient.ensureHub();
      const qs = new URLSearchParams({ view: 'settings' });
      if (args?.conversationId) qs.set('conversationId', String(args.conversationId));
      const state = await hubClient.callApi(`/api/state?${qs.toString()}`, { method: 'GET', timeoutMs: 15_000 });
      return {
        sidecarLink: 'sidecar://agy-codex-bridge/panel/',
        hubPid: lease.pid,
        codexAccess: state.codexAccess,
        settings: state.settings,
        effectiveDefaults: state.effectiveDefaults,
        activeJobs: state.activeJobs,
        quota: state.quota,
      };
    }
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleJsonRpc(msg) {
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      const protocolVersion = params?.protocolVersion || '2024-11-05';
      if (hasId) {
        writeResponse({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion,
            capabilities: { tools: { listChanged: false } },
            serverInfo: SERVER_INFO,
          },
        });
      }
      return;
    }

    if (method === 'notifications/initialized' || method === 'initialized') {
      return;
    }

    if (method === 'ping') {
      if (hasId) writeResponse({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'tools/list') {
      if (hasId) writeResponse({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};
      try {
        const res = await handleToolCall(toolName, toolArgs);
        if (hasId) writeResponse({ jsonrpc: '2.0', id, result: toolOk(res) });
      } catch (err) {
        if (hasId) writeResponse({ jsonrpc: '2.0', id, result: toolErr(err?.message || String(err)) });
      }
      return;
    }

    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (err) {
    if (hasId) {
      writeResponse({
        jsonrpc: '2.0',
        id,
        error: { code: -32603, message: err?.message || 'Internal error' },
      });
    }
  }
}

let stdinBuf = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk) => {
  stdinBuf += chunk;
  const lines = stdinBuf.split(/\r?\n/);
  stdinBuf = lines.pop() ?? '';
  for (const raw of lines) {
    const line = raw.trim();
    if (!line) continue;
    try {
      const msg = JSON.parse(line);
      void handleJsonRpc(msg);
    } catch {
      // ignore malformed frame
    }
  }
});

function cleanupAndExit() {
  hubClient.unregisterClient();
  process.exit(0);
}

process.stdin.on('end', cleanupAndExit);
process.stdin.on('close', cleanupAndExit);
process.on('SIGINT', cleanupAndExit);
process.on('SIGTERM', cleanupAndExit);
