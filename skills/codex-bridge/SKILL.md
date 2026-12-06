---
name: codex-bridge
description: Delegate coding, review, debugging, or large-file analysis tasks to the local OpenAI Codex CLI via AGY-Codex-Bridge (`codex app-server`), prioritizing delegation whenever the current conversation's Codex switch is ON while strictly blocking when OFF, and respecting Right Sidecar model/reasoning selection without 180s MCP timeouts or large-file truncation.
---

# AGY-Codex-Bridge Usage Guide

Use the `agy-codex-bridge_codex` MCP server tools to collaborate with the local OpenAI Codex CLI (`codex app-server --listen stdio://`).

## Tools Overview

1. `codex_models`: Inspect available models, supported reasoning efforts, current-conversation Codex ON/OFF switch (`codexAccess`), the user's currently selected defaults, `~/.codex/config.toml` defaults, and live 5h/7d quotas.
2. `codex_run`: Start a Codex task (`code`, `ask`, or `review`).
   - **Current-conversation switch**: Once switched ON for a conversation, it remains enabled for every turn in that conversation until switched OFF. Whenever `codexAccess.enabled === true`, proactively prefer delegating substantive coding, debugging, review, and refactoring tasks to `codex_run` (if `AGY-StepCode-Bridge` is also enabled in the same conversation, route by user naming between Codex and StepCode / Step 5, or call both in parallel when cross-model comparison/review is requested), while keeping text-writing/documentation/copywriting/translation/summarization tasks with Antigravity directly; when OFF (`CODEX_DISABLED`), do NOT bypass or retry Codex, and follow any other enabled CLI bridge plugin or complete with Antigravity directly. (Pass `conversationId` only if declared in the active tool schema; otherwise the Hub auto-tracks the active window conversation.)
   - **Respect UI selection or Smart Auto mode**: Check `effectiveDefaults.agentAutoModel` and `effectiveDefaults.agentAutoReasoningEffort` from `codex_models`. Omit `model`, `reasoningEffort`, and `sandbox` when locked in UI (unless the user explicitly requested a single-call override in chat with `forceModel: true`). When `agentAutoModel === true`, actively pass a suitable `model` from `models` for the task; when `agentAutoReasoningEffort === true`, actively pass `reasoningEffort` matched to task difficulty (`low`/`medium` for simple tweaks, `high` for standard coding/tests, `xhigh`/`max` for complex refactoring or hard bugs — **capped at `max`; never auto-select `ultra`**).
   - **Large files**: Pass paths (and optional `startLine` / `endLine` / `focus`) via the `files` array instead of pasting huge file contents into `prompt`.
   - **Timeouts**: `waitSec` is capped at `120` seconds (default `90`). If Codex needs more time, `codex_run` returns `status: "running"` with a `jobId`.
3. `codex_wait`: Continue waiting for an active `jobId`, inject a mid-turn `steer` instruction, or pass `cancel: true` to interrupt.
4. `codex_read_slice`: Safely read any local file by UTF-8/UTF-16 line range (`startLine`, `endLine`) without truncation on Windows.
5. `codex_sessions`: List active jobs/threads, or `read` / `compact` / `fork` / `close` a persistent thread.
6. `codex_ui`: Retrieve the Right Sidecar Panel link (`sidecar://agy-codex-bridge/panel/`), per-conversation switch status, and live capsule status.

## Best Practices

- Always pass `conversationId` and an accurate `cwd` (workspace directory).
- For tasks over ~2 minutes or high reasoning effort (`xhigh` / `max` / `ultra`), loop cleanly with `codex_wait({ jobId })` whenever `status === "running"`.
- If a huge response is saved to `fullResponseFile`, inspect relevant sections with `read_file` or `codex_read_slice`.
- When sharing the panel with the user, provide `[Codex Bridge](sidecar://agy-codex-bridge/panel/)`.
