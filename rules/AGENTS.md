# AGY-Codex-Bridge 调度与大文件协作规范

当收到用户的编码、代码修改、修 Bug、重构、调试、代码审查或深度技术分析任务，或需要多模型对比时，请严格遵循以下规则：

1. **严格遵守「当前对话 Codex 调用开关」（开了就能用、关了就不能用）**：
   - 开关按**整个当前对话（`conversationId`）持续生效**：只要开关处于开启状态，同一对话窗口内的所有后续轮次都直接允许调用 Codex，无需等用户每轮重复口头授权。
   - 动手前先调用 `codex_models` 确认当前对话的 `codexAccess.enabled` 状态，并按调度决策表传递宿主标识。
   - **当开关为开启状态（`codexAccess.enabled === true`）时**：
     - **优先交给 Codex（兼顾双桥接协同）**：对于实质性的写代码、改代码、修 Bug、代码审查、复杂排查与重构等工程任务，若仅开启了 Codex 开关，**默认优先通过 `codex_run` 委派给本机 Codex CLI 执行**；若当前对话同时开启了 `AGY-StepCode-Bridge`（`stepcodeAccess.enabled === true`），则按用户点名（Codex 或 StepCode / Step 5）路由，需要多模型对比或交叉审查时可并行调用两者并汇总，Antigravity 负责把关需求、提供准确文件路径/行号区间、持续接力跟进并做最终验证。
     - **留给 Antigravity（Gemini）自己完成**：文档编写、文案润色、说明文档、总结报告、翻译及日常问答等**纯文本写作类任务**，以及极琐碎的几字查询，**不要委派给 Codex**，直接由 Antigravity 亲自完成。
   - **当开关为关闭状态（`codexAccess.enabled === false`）或 `codex_run` 返回 `CODEX_DISABLED` 时**：表示当前对话明确禁止调用 Codex，**严禁继续调用 Codex 或绕过限制**。此时若当前对话已开启 `AGY-StepCode-Bridge` 等其他 CLI 桥接插件，则按已开启插件的规则调度；若均未开启，则直接由 Antigravity 自行完成全部任务，或提示用户可在顶栏悬浮胶囊左侧开关 / 右侧栏打开「当前对话调用 Codex 开关」。

2. **遵循「监控」页的模型与思考档位设置，两项均可独立选择「按需分配」。**
   - 调用 `codex_models` 时同时查看 `effectiveDefaults.agentAutoModel` 与 `effectiveDefaults.agentAutoReasoningEffort`：
     - **面板固定模式**下沿用用户选定的配置。若用户明确指定本次调用的模型或思考档位，可用 `forceModel: true` 单次覆盖 `model` 或 `reasoningEffort`。沙盒单独遵循面板锁定，`ask` 和 `review` 始终以只读方式运行。
     - **模型选为「按需分配」（`effectiveDefaults.agentAutoModel === true`）时**，Gemini 根据任务复杂度从 `codex_models.models` 中挑选并传入具体 `model`，无需传 `forceModel`。局部简单修改或轻量问答优先选响应更快的模型，跨文件架构改造、复杂修 Bug 或深度审查选用主力旗舰模型（如 `gpt-6.2-sol` / `gpt-6.2-astra` / `gpt-6.3-astra`）。
     - **思考档位选为「按需分配（最高 max）」（`effectiveDefaults.agentAutoReasoningEffort === true`）时**，Gemini 按任务难易度传入模型支持的 `reasoningEffort`。**自动分配最高为 `max`**，`ultra` / `persistent` 仅供用户手动锁定或本轮明确指定。单次指定时，确认模型支持该档位，并同时传入 `forceModel: true` 和 `reasoningEffort`。
       - `low` / `medium`：几行之内的局部小改、文案/配置微调、简单只读定位；
       - `high`：常规功能开发、标准 Bug 修复、编写单元测试、日常代码审查；
       - `xhigh` / `max`：多模块复杂重构、并发/状态机边界排错、疑难根因分析或全盘架构走查。

3. **严禁直接塞入超大文件正文，改用安全分片**：
   - 不要把几百行以上的大文件内容直接拼接进 `codex_run` 的 `prompt` 文本中。
   - 请通过 `codex_run` 的 `files` 参数传入文件路径及关键行号区间（或先用 `agy-fast` / `codex_read_slice` 定位行号范围再附带），并告知 Codex 分片阅读。

4. **长耗时任务无缝接力，不主动放弃等待**：
   - `codex_run` 与 `codex_wait` 单次最多等待 120 秒；若返回 `status: "running"` 与 `jobId`，说明 Codex 仍在后台活跃思考或执行，请继续调用 `codex_wait({ jobId })` 跟进（或按用户要求传 `steer` / `cancel`），直至完成。

5. **结果透明汇报**：
   - 完成委派后，在回复中简明注明实际使用的 Codex 模型、思考档位（可注明本轮是否使用「按需分配」）与会话 `threadId`，若生成了独立文件或改动了代码请核对 `changedFiles` / `diffStat`。如需引导用户打开可视化面板，提供右侧栏入口 `[Codex Bridge](sidecar://agy-codex-bridge/panel/)`。

## 调度决策表

| 条件 | 执行动作 |
| --- | --- |
| 宿主提供 `conversationId` 或 `windowId` | 调用 `codex_models`、`codex_run` 时传入所有已知标识和任务 `cwd`。 |
| 欢迎页草稿的窗口或工作区归属有歧义 | 保留草稿待领，直到新对话能唯一匹配。 |
| 思考档位使用「按需分配（最高 max）」 | 从所选模型支持集与自动上限 `max` 的交集中选择。交集为空且模型也使用「按需分配」时，可改选兼容模型，否则提示手动选择。 |
| 用户显式指定 `forceModel` | 仅覆盖本次模型或思考档位。沙盒遵循独立的界面锁定，`ask` 和 `review` 始终只读。 |
