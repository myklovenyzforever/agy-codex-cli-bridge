---
name: codex-bridge
description: Delegate coding, review, debugging, or large-file analysis tasks to the local OpenAI Codex CLI via AGY-Codex-Bridge (`codex app-server`), prioritizing delegation whenever the current conversation's Codex switch is ON while strictly blocking when OFF, and respecting Right Sidecar model/reasoning selection without 180s MCP timeouts or large-file truncation.
---

# AGY-Codex-Bridge Usage Guide

Use the `agy-codex-bridge_codex` MCP server tools to collaborate with the local OpenAI Codex CLI (`codex app-server --listen stdio://`).

## Tools Overview

1. `codex_models`: Inspect available models, supported reasoning efforts, current-conversation Codex ON/OFF switch (`codexAccess`), the user's currently selected defaults, `~/.codex/config.toml` defaults, and live 5h/7d quotas.
2. `codex_run`: Start a Codex task (`code`, `ask`, or `review`).
   - **Current-conversation switch**: Once switched ON for a conversation, it remains enabled for every turn in that conversation until switched OFF. Whenever `codexAccess.enabled === true`, proactively prefer delegating substantive coding, debugging, review, and refactoring tasks to `codex_run` (if `AGY-StepCode-Bridge` is also enabled in the same conversation, route by user naming between Codex and StepCode / Step 5, or call both in parallel when cross-model comparison/review is requested), while keeping text-writing/documentation/copywriting/translation/summarization tasks with Antigravity directly; when OFF (`CODEX_DISABLED`), do NOT bypass or retry Codex, and follow any other enabled CLI bridge plugin or complete with Antigravity directly.
   - **Model, effort and sandbox selection.** Check `effectiveDefaults.agentAutoModel` and `effectiveDefaults.agentAutoReasoningEffort` from `codex_models`. Follow fixed UI selections. When the user explicitly requests a model or effort for one call, pass it with `forceModel: true`. The sandbox follows its own UI lock. Both `ask` and `review` always run read-only. On the Monitor tab, the model option “按需分配” sets `agentAutoModel`. When enabled, choose a suitable model from `models`. For complex tasks, consider available flagship models such as `gpt-6.2-sol`, `gpt-6.2-astra`, or `gpt-6.3-astra`. The independent effort option “按需分配（最高 max）” sets `agentAutoReasoningEffort`. When enabled, choose a supported effort up to `max`, using `low` or `medium` for small changes, `high` for standard coding and tests, or `xhigh` or `max` for complex debugging and refactoring. Use `ultra` or `persistent` only when the user locks that effort in the UI or explicitly requests it for this call. For a one-time request, verify model support and pass both `reasoningEffort` and `forceModel: true`.
   - **Large files**: Pass paths (and optional `startLine` / `endLine` / `focus`) via the `files` array instead of pasting huge file contents into `prompt`.
   - **Timeouts**: `waitSec` is capped at `120` seconds (default `90`). If Codex needs more time, `codex_run` returns `status: "running"` with a `jobId`.
3. `codex_wait`: Continue waiting for an active `jobId`, inject a mid-turn `steer` instruction, or pass `cancel: true` to interrupt.
4. `codex_read_slice`: Safely read any local file by UTF-8/UTF-16 line range (`startLine`, `endLine`), with bounded previews for long lines. For ambiguous BOM-less text, pass the known `encoding` (`utf-8`, `utf-16le`, or `utf-16be`).
5. `codex_sessions`: List active jobs/threads, or `read` / `compact` / `fork` / `close` a persistent thread.
6. `codex_ui`: Retrieve the Right Sidecar Panel link (`sidecar://agy-codex-bridge/panel/`), per-conversation switch status, and live capsule status.

## Best Practices

- Pass the current `conversationId`, task `cwd`, and host-provided `windowId` when available. Reuse the same conversation and task directory to resume a `sessionKey`.
- For tasks over ~2 minutes or high reasoning effort (`xhigh` / `max` / `ultra` / `persistent`), loop cleanly with `codex_wait({ jobId })` whenever `status === "running"`.
- If a huge response is saved to `fullResponseFile`, inspect relevant sections with `read_file` or `codex_read_slice`.
- When sharing the panel with the user, provide `[Codex Bridge](sidecar://agy-codex-bridge/panel/)`.

## 调度决策表

| 条件 | 执行动作 |
| --- | --- |
| 宿主提供 `conversationId` 或 `windowId` | 调用 `codex_models`、`codex_run` 时传入所有已知标识和任务 `cwd`。 |
| 欢迎页草稿的窗口或工作区归属有歧义 | 保留草稿待领，直到新对话能唯一匹配。 |
| 思考档位使用「按需分配（最高 max）」 | 从所选模型支持集与自动上限 `max` 的交集中选择。交集为空且模型也使用「按需分配」时，可改选兼容模型，否则提示手动选择。 |
| 用户显式指定 `forceModel` | 仅覆盖本次模型或思考档位。沙盒遵循独立的界面锁定，`ask` 和 `review` 始终只读。 |
