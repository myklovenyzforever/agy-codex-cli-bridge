# AGY-Codex-Bridge 调度与大文件协作规范

当收到用户的编码、代码修改、修 Bug、重构、调试、代码审查或深度技术分析任务，或需要多模型对比时，请严格遵循以下规则：

1. **严格遵守「当前对话 Codex 调用开关」（开了就能用、关了就不能用）**：
   - 开关按**整个当前对话（`conversationId`）持续生效**：只要开关处于开启状态，同一对话窗口内的所有后续轮次都直接允许调用 Codex，无需等用户每轮重复口头授权。
   - 动手前先调用 `codex_models` 确认当前对话的 `codexAccess.enabled` 状态（若当前工具参数 schema 包含 `conversationId` 则传入；若当前缓存 schema 未声明该参数，直接调用即可，后台会自动匹配当前活动窗口对话）。
   - **当开关为开启状态（`codexAccess.enabled === true`）时**：
     - **优先交给 Codex（兼顾双桥接协同）**：对于实质性的写代码、改代码、修 Bug、代码审查、复杂排查与重构等工程任务，若仅开启了 Codex 开关，**默认优先通过 `codex_run` 委派给本机 Codex CLI 执行**；若当前对话同时开启了 `AGY-StepCode-Bridge`（`stepcodeAccess.enabled === true`），则按用户点名（Codex 或 StepCode / Step 5）路由，需要多模型对比或交叉审查时可并行调用两者并汇总，Antigravity 负责把关需求、提供准确文件路径/行号区间、持续接力跟进并做最终验证。
     - **留给 Antigravity（Gemini）自己完成**：文档编写、文案润色、说明文档、总结报告、翻译及日常问答等**纯文本写作类任务**，以及极琐碎的几字查询，**不要委派给 Codex**，直接由 Antigravity 亲自完成。
   - **当开关为关闭状态（`codexAccess.enabled === false`）或 `codex_run` 返回 `CODEX_DISABLED` 时**：表示当前对话明确禁止调用 Codex，**严禁继续调用 Codex 或绕过限制**。此时若当前对话已开启 `AGY-StepCode-Bridge` 等其他 CLI 桥接插件，则按已开启插件的规则调度；若均未开启，则直接由 Antigravity 自行完成全部任务，或提示用户可在顶栏悬浮胶囊左侧开关 / 右侧栏打开「当前对话调用 Codex 开关」。

2. **遵循右侧栏模型/思考档位锁定，或按需启用「Gemini 智能选型」**：
   - 调用 `codex_models` 时同时查看 `effectiveDefaults.agentAutoModel` 与 `effectiveDefaults.agentAutoReasoningEffort`：
     - **未开启智能选型的项（面板固定模式）**：除非用户在当前这句话里明确点名指定（此时传 `forceModel: true` 单次临时覆盖），否则**不要传递该参数（`model` / `reasoningEffort` / `sandbox` 留空）**，严格服从用户在控制台选定的配置。
     - **开启「由 Gemini 智能选择模型」（`effectiveDefaults.agentAutoModel === true`）**：根据任务复杂度从 `codex_models.models` 中主动挑选并传入具体 `model`（无需传 `forceModel`）——局部简单修改或轻量问答优先选响应更快的模型，跨文件架构改造、复杂修 Bug 或深度审查选用主力旗舰模型（如 `gpt-6.2-sol` / `gpt-6.2-astra`）。
     - **开启「由 Gemini 智能选择思考档位」（`effectiveDefaults.agentAutoReasoningEffort === true`）**：按任务难易度主动评估并传入 `reasoningEffort`（**自动档最高封顶 `max`，严禁自动传 `ultra`**，把 `ultra` 留给用户手动锁定时或口头点名时使用，保护周额度）：
       - `low` / `medium`：几行之内的局部小改、文案/配置微调、简单只读定位；
       - `high`：常规功能开发、标准 Bug 修复、编写单元测试、日常代码审查；
       - `xhigh` / `max`：多模块复杂重构、并发/状态机边界排错、疑难根因分析或全盘架构走查。

3. **严禁直接塞入超大文件正文，改用安全分片**：
   - 不要把几百行以上的大文件内容直接拼接进 `codex_run` 的 `prompt` 文本中。
   - 请通过 `codex_run` 的 `files` 参数传入文件路径及关键行号区间（或先用 `agy-fast` / `codex_read_slice` 定位行号范围再附带），并告知 Codex 分片阅读。

4. **长耗时任务无缝接力，不主动放弃等待**：
   - `codex_run` 与 `codex_wait` 单次最多等待 120 秒；若返回 `status: "running"` 与 `jobId`，说明 Codex 仍在后台活跃思考或执行，请继续调用 `codex_wait({ jobId })` 跟进（或按用户要求传 `steer` / `cancel`），直至完成。

5. **结果透明汇报**：
   - 完成委派后，在回复中简明注明实际使用的 Codex 模型、思考档位（若本轮为 Gemini 智能选型可顺带注明）与会话 `threadId`，若生成了独立文件或改动了代码请核对 `changedFiles` / `diffStat`。如需引导用户打开可视化面板，提供右侧栏入口 `[Codex Bridge](sidecar://agy-codex-bridge/panel/)`。
