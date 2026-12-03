# Changelog

All notable changes to **AGY-Codex-CLI-Bridge** are documented in this file.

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
