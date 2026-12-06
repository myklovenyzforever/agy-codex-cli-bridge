# Changelog

All notable changes to **AGY-Codex-CLI-Bridge** are documented in this file.

## [Unreleased]

### ✨ 新增与改进 (Added & Changed)

- **输入缓存 Token 改为百分比展示**
  - 任务详情卡片下方的缓存统计由原始 Token 数改为直观的命中率百分比（如 `缓存 98.9%` / `80%` / `0%`），支持运行中随最新用量实时刷新，鼠标悬停仍可查看具体命中与总输入 Token 数。
- **任务卡片右侧实时速度面板（`tok/s`）与全程推理测速统计**
  - 在任务详情卡片右上角留白区（`.inspector-speed`）与运行中任务列表新增实时生成速度显示：流式输出期间按最近 3 秒滑动窗口动态展示实时估算 `tok/s`，每轮推理返回 `thread/tokenUsage/updated` 后自动更新实测单轮 `tok/s`、全程推理均速、峰值速度与首响延迟（TTFT）；
  - 均速统计自动扣除本地命令与工具执行等待时间（避免长耗时终端命令拉低模型真实输出速度），并对旧版历史归档记录提供基于末轮工具完成时间的速度回退显示。

## [1.2.0] - 2026-12-06 — 按对话独立隔离、共享顶栏胶囊与界面交互升级

### ✨ 新增与改进 (Added & Changed)

- **三处额度主动刷新按键（悬浮胶囊 + 实时监控 + 模型设置）**
  - 在顶栏悬浮胶囊最右侧新增旋转动效额度刷新图标按钮（`#cap-refresh`），并在右侧栏控制卡片额度旁（`#wb-refresh-quota` `↻ 刷新额度`）及「模型设置」配额卡片头部（`#refresh-quota` `刷新额度`）同步提供主动刷新入口；
  - 手动刷新强制直连 `app-server` 实时拉取最新 `rateLimits`（`requireRateLimits`），共享防连点锁并在 1.6 秒后台轮询中保持「刷新中…」状态，失败时清晰提示重试。
- **悬浮胶囊跨对话实时跳秒 + 右侧栏精简导航与闪电连接检测**
  - 悬浮胶囊内置 `200ms` 实时跳秒计时器（局部更新 `#cap-label` 不打断按钮焦点），在切换 AGY 对话时立即切换为对应对话的实时运行耗时（空闲对话即时隐藏计时，热重载无缝延续）；
  - 右侧栏顶部导航精简为单行 `实时监控`、`调用记录`、`模型设置` 与 `刷新`，界面配色主题收归 `模型设置` 页内即选即生效；
  - 将原快速测试页改为紧邻无背景 Blossom 图标右侧的 **小闪电「测试连接」按钮（`⚡` `/api/test-connection`）**，一键实测本机 Codex CLI 与 `app-server` 连通状态、账号登录态、模型可用性与响应延迟（对未重启的旧侧栏自动回退兼容）。
- **全处统一无背景新版 OpenAI Blossom 矢量图标**
  - 移除旧版深色圆角方框底板，采用 6 重旋转对称、7 处内部留白完全透明（中心六边形 + 6 个花瓣孔）的新版 OpenAI Blossom 纯矢量轮廓（`viewBox="0 0 24 24"`）；
  - 插件清单图标（`assets/logo.svg`）、顶栏胶囊徽标（`sidecars/panel/overlay-client.js`）、右侧栏标头图标（`sidecars/panel/web/app.js`）与网页 Favicon（`sidecars/panel/web/index.html`）共用同一条矢量路径，随浅色/深色主题自动切换高对比黑白前景且零底色遮挡。
- **窗口右上角共享胶囊停靠槽（`#agy-bridge-topbar-slot`）**
  - 在 Antigravity 顶部菜单栏 `[data-testid="title-menu-bar"]` 右侧挂载共享停靠容器（24px 紧凑胶囊高度、OpenAI 品牌绿主题色、`role="switch"` 无障碍语义与卸载空槽自动清理），支持与 `AGY-StepCode-Bridge` 等多桥接插件胶囊在窗口右上角整齐并排停靠。
- **与 `AGY-StepCode-Bridge` 的双桥接按对话协同规则**
  - 更新 `rules/AGENTS.md` 与 `skills/codex-bridge/SKILL.md`：单边开关开启时默认委派对应 CLI；同一对话同时开启 Codex 与 StepCode 时按用户点名（Codex 或 StepCode / Step 5）路由，需要多模型对比或交叉审查时支持并行调用；当前对话关闭 Codex（`CODEX_DISABLED`）时不拦截已开启的其他 CLI 桥接插件。
- **右侧栏「一键下滑到底」与轮询防跳回贴底跟随**
  - 新增右下角悬浮 `↓ 一键到底` 按钮（`#btn-scroll-bottom`）与任务详情卡片右上角 `↓ 到底部` 快捷按钮（`#btn-inspector-bottom`）；
  - 升级 `patchSlotHtml()` 滚动保位策略：位于底部（或点击一键到底后）在 1.6 秒实时轮询增长时自动紧跟最新步骤与长回复，手动上滑翻阅时稳固保留外层页面与内部回复框阅读位置。
- **Schema v3 按对话独立存储配置与历史**
  - 升级后端存储结构至 `conversations/<id>/state.json` 与 `conversations/<id>/history.jsonl`，每个 AGY 对话独立记忆各自的开关、模型、思考档位、沙盒策略与调用历史，修复跨对话切换时的胶囊计时串台并支持按对话自动归类记录。

## [1.1.0] - 2026-12-03 — 首个正式开源版 (Initial Public Release)

### ✨ 核心功能 (Features)

- **顶栏悬浮胶囊 + 原生右侧辅助栏 (`Codex Bridge`)**
  - 通过本机 CDP（支持 Windows / macOS / Linux `DevToolsActivePort`）无侵入挂载顶栏/输入栏胶囊，不改动 Antigravity 宿主 `app.asar`；
  - 胶囊左侧集成当前对话开关（`● 开 / ○ 关`），右侧实时展示模型名、思考档位与官方 5h / 7 天周额度，**点击胶囊主体一键展开并直达右侧栏 `Codex Bridge` 面板**；
  - 右侧栏界面采用高对比度设计，原生适配 Antigravity `#FFFFFF` 浅色与深色主题（支持自动跟随与手动切换）。

- **按对话独立记忆的硬拦截开关 +「代码归 Codex、文本归 Gemini」协作规则**
  - 开关按整个对话窗口（`conversationId`）持续生效：开启后同一对话所有轮次可直接调用；关闭时后端直接返回 `403 / CODEX_DISABLED` 硬拦截任何 `codex_run` 请求；
  - 内置 `rules/AGENTS.md` 智能分工规范：开关开启时，编码、改代码、修 Bug、重构与代码审查默认优先委派给本机 Codex 执行；文档编写、文案润色、总结与翻译等文本类任务留给 Antigravity（Gemini）直接完成。

- **实时模型与思考档位控制台**
  - 直连官方 `codex app-server --listen stdio://`，动态拉取本机全部可用模型与 `low` / `medium` / `high` / `xhigh` / `max` / `ultra` 思考档位下拉选择器；
  - 支持 UI 选择优先锁定及一键同步写入全局 `~/.codex/config.toml`。

- **无总时长上限异步执行 + 中文折叠时间线 + 大文件安全切片**
  - 单次 MCP 前台等待上限 120 秒，超长深度推理自动转后台 `jobId` 无缝续等，彻底消除 180 秒 MCP 超时断连，支持中途纠偏（`steer`）与一键中止（`cancel`）；
  - Antigravity 同款中文折叠式执行时间线：自动提炼中文命令摘要，展开可查看完整命令、终端输出、改动文件与回复原文，刷新不丢滚动位置与展开状态；
  - 内置 `codex_read_slice` 行区间读取器（兼容 UTF-8 / UTF-16LE / BOM）与 `scripts/install.mjs` 跨平台安装体检工具。

### 🖥️ 支持系统与依赖要求 (System & Prerequisites)

- **支持系统**：Windows 10/11 (`x64`/`ARM64`)、macOS (`Apple Silicon`/`Intel`)、Linux (`x64`/`ARM64`)。
- **必需环境**：Google Antigravity IDE、`Node.js >= 20.0.0`、已安装并完成登录的本机 `OpenAI Codex CLI`（支持 `codex app-server`）。
- **可选环境与零依赖**：`Git`（可选，用于克隆与变更统计）；**0 个第三方 `npm` 依赖（无需 `npm install`）**。
