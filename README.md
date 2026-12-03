# AGY-Codex-CLI-Bridge

> Google Antigravity IDE ↔ OpenAI Codex CLI (`codex app-server`) 零依赖可视化桥接插件：顶栏悬浮胶囊、原生右侧控制台、按对话硬拦截开关、模型与思考档位实时切换、中文折叠执行轨迹与无上限异步续等。  
> *Zero-dependency visual bridge connecting Google Antigravity IDE to local OpenAI Codex CLI via `codex app-server --listen stdio://`.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/dependencies-0-brightgreen.svg)](package.json)

---

## 核心亮点

- **顶栏悬浮胶囊 + 原生右侧辅助栏（零宿主侵入）**
  - 通过本机 CDP 自动在 Antigravity 顶栏/输入栏挂载轻量胶囊（**不修改宿主 `app.asar`**）；
  - 胶囊左侧一键切换当前对话的 Codex 开关（`● 开 / ○ 关`），右侧实时展示模型、思考档位与官方 5h / 7 天周额度，**点击胶囊直接展开右侧栏 `Codex Bridge` 面板**；
  - 右侧辅助栏原生对齐 Antigravity `#FFFFFF` 纯白浅色与高对比深色主题（支持自动跟随与手动切换）。

- **按对话独立记忆的硬拦截开关 +「代码归 Codex、文本归 Gemini」分工**
  - **开了就能用，关了就不能用**：开关按整个对话窗口（`conversationId`）持续生效，开启后同一对话后续轮次无需重复口头授权；关闭时后端直接返回 `403 / CODEX_DISABLED` 硬拦截一切 `codex_run` 请求；
  - **智能协作规则（`rules/AGENTS.md`）**：开关开启时，**写代码、改代码、修 Bug、重构、排查与代码审查默认优先交给 Codex 执行**；而**文档编写、文案润色、总结报告与翻译等文本类任务留给 Antigravity（Gemini）亲自完成**。

- **实时下拉切换模型与思考档位**
  - 直连本机 `codex app-server --listen stdio://`，动态拉取账号下全部可用模型及 `low` / `medium` / `high` / `xhigh` / `max` / `ultra` 思考档位；
  - 支持插件 UI 选择优先锁定，也可一键或自动同步写入全局 `~/.codex/config.toml`。

- **无总时长上限 + 告别 180 秒 MCP 超时与 Windows 大文件截断**
  - 单次 MCP 前台等待上限 120 秒，超长深度推理任务（如 `max` / `ultra` 运行数十分钟）自动转为后台 `jobId` 无缝接力等待，支持运行中实时插入纠偏指令（`steer`）或一键中止（`cancel`）；
  - Antigravity 同款**中文折叠式执行时间线**：自动将命令总结为中文意图摘要，点开可查看具体执行命令、终端输出、文件增改与完整回复原文，轮询刷新不丢失滚动条与展开状态；
  - 内置 `codex_read_slice` 行区间安全切片工具（自动识别 UTF-8 / UTF-16LE / BOM），避免大文件塞爆上下文或触发 Windows 命令行截断。

---

## 环境要求

1. **Google Antigravity IDE**
2. **Node.js `>= 20`**（纯原生 ESM 实现，无需 `npm install` 任何第三方依赖）
3. **OpenAI Codex CLI** 已安装并完成本机登录（终端执行 `codex --version` 可用）

---

## 快速安装

> **注意**：Antigravity 插件目录名固定使用 `agy-codex-bridge`（与 `plugin.json` 中的插件标识一致）。

### 方式一：复制一句话发给 Antigravity 自动安装（推荐）

直接把下面这段话发给 Antigravity 即可自动配齐并自检：

```text
请帮我安装 AGY-Codex-CLI-Bridge 插件：将 https://github.com/myklovenyzforever/agy-codex-cli-bridge.git 克隆到临时目录，运行 node <临时目录>/scripts/install.mjs install 安装到 ~/.gemini/config/plugins/agy-codex-bridge 并执行 doctor 自检，最后清理临时目录。
```

### 方式二：命令行一行安装

**Windows (PowerShell)：**

```powershell
git clone https://github.com/myklovenyzforever/agy-codex-cli-bridge.git "$env:USERPROFILE\.gemini\config\plugins\agy-codex-bridge"
node "$env:USERPROFILE\.gemini\config\plugins\agy-codex-bridge\scripts\install.mjs" doctor
```

**macOS / Linux：**

```bash
git clone https://github.com/myklovenyzforever/agy-codex-cli-bridge.git ~/.gemini/config/plugins/agy-codex-bridge
node ~/.gemini/config/plugins/agy-codex-bridge/scripts/install.mjs doctor
```

### 方式三：克隆仓库后通过脚本安装

```bash
git clone https://github.com/myklovenyzforever/agy-codex-cli-bridge.git
cd agy-codex-cli-bridge
node scripts/install.mjs install
```

安装完成后重启一次 Antigravity（或在插件管理中刷新启用）：
- 右侧辅助栏可通过 `+ -> 插件 -> Codex Bridge` 打开面板；
- 若已开启 Antigravity 本地调试端口（`DevToolsActivePort`），主窗口右上角会自动挂载悬浮胶囊。

---

## 提供的 MCP 工具（`agy-codex-bridge_codex`）

| 工具名 | 作用说明 |
| :--- | :--- |
| `codex_models` | 查询本机可用 Codex 模型、支持的思考档位、当前对话开关状态（`codexAccess`）、`config.toml` 默认值及官方实时额度（5h / 7天周额度） |
| `codex_run` | 发起编码（`code`）、只读问答（`ask`）或代码审查（`review`）任务；遵循当前对话开关与右侧栏选定的模型/档位/沙盒，支持 `files` 安全传参 |
| `codex_wait` | 接力等待运行中的后台 `jobId`、中途注入纠偏指令（`steer`）或中断取消任务（`cancel`） |
| `codex_sessions` | 查看活跃任务与持久化 `threadId` 会话列表，或读取、压缩（`compact`）、分支（`fork`）、归档关闭线程 |
| `codex_read_slice` | 按行号区间无损读取超大文本文件（自动兼容 UTF-8 / UTF-16LE / BOM） |
| `codex_ui` | 获取右侧栏面板直达链接（`sidecar://agy-codex-bridge/panel/`）、当前对话开关与守护进程运行状态 |

---

## 目录结构

```text
agy-codex-cli-bridge/
├── plugin.json                  # Antigravity 插件清单
├── mcp_config.json              # MCP 服务注册配置
├── bridge-daemon.mjs            # 单实例 Control Hub 守护进程（原子文件锁 + 自动生命周期）
├── lib/
│   ├── codex-client.mjs         # codex app-server JSON-RPC stdio 持久客户端
│   ├── hub-service.mjs          # 任务编排、对话开关门禁、中文步骤摘要与 Git 变更统计
│   ├── store.mjs                # 配置持久化、无限时长滚动缓冲与历史索引
│   ├── http-bridge.mjs          # 本地鉴权 API 服务
│   ├── cdp-injector.mjs         # 跨平台 DevToolsActivePort 探测与顶栏胶囊热注入
│   ├── file-tools.mjs           # UTF-8 / UTF-16LE 大文件行切片器
│   └── paths.mjs                # 跨平台路径与原子写入工具
├── mcp/
│   ├── server.mjs               # Stdio MCP 服务端
│   └── hub-client.mjs           # Control Hub 自动拉起与通信客户端
├── sidecars/panel/
│   ├── sidecar.json             # 原生右侧辅助栏声明
│   ├── main.mjs                 # 右侧栏本地代理服务
│   ├── overlay-client.js        # 顶栏悬浮胶囊前端（一键开关 + 点击直达右侧栏）
│   └── web/                     # 右侧栏高对比度控制台前端（index.html / app.js / styles.css）
├── rules/AGENTS.md              # 自动注入的 Agent 调度与代码/文本分工规则
├── skills/codex-bridge/SKILL.md # Codex 桥接技能说明
├── scripts/install.mjs          # 跨平台安装 / 体检 / 卸载脚本
└── tests/bridge.test.mjs        # 端到端与单元自动化测试
```

---

## 本地测试

```bash
npm test
# 或直接运行：
node --test tests/bridge.test.mjs
```

---

## 开源协议

本项目基于 [MIT License](LICENSE) 开源。
