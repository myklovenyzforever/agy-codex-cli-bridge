# AGY-Codex-CLI-Bridge

> Google Antigravity IDE ↔ OpenAI Codex CLI (`codex app-server`) 零依赖可视化桥接插件：顶栏悬浮胶囊、原生右侧控制台、按对话硬拦截开关、模型与思考档位实时切换、中文折叠执行轨迹与无上限异步续等。  
> *Zero-dependency visual bridge connecting Google Antigravity IDE to local OpenAI Codex CLI via `codex app-server --listen stdio://`.*

[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](LICENSE)
[![Platform](https://img.shields.io/badge/Platform-Windows%20%7C%20macOS%20%7C%20Linux-0078D6.svg)](#支持系统与依赖要求)
[![Node.js](https://img.shields.io/badge/Node.js-%3E%3D20-339933.svg)](https://nodejs.org/)
[![Dependencies](https://img.shields.io/badge/npm%20dependencies-0-brightgreen.svg)](package.json)

---

## 核心亮点

- **顶栏悬浮胶囊 + 原生右侧辅助栏（零宿主侵入）**
  - 通过本机 CDP 自动在 Antigravity 顶部菜单栏右侧共享槽位（`#agy-bridge-topbar-slot`）或输入栏挂载 24px 紧凑胶囊（**不修改宿主 `app.asar`**，支持与 `AGY-StepCode-Bridge` 等多桥接胶囊整齐并排停靠）；
  - 插件清单、顶栏胶囊、右侧栏标头与 Favicon 统一采用**无背景镂空新版 OpenAI Blossom 矢量徽标**，随浅色/深色主题自动切换黑白高对比前景；
  - 胶囊从左到右依次为**调用开关、徽标、额度百分比、模型、思考档位、任务时长、输出速度**。胶囊始终按内容原宽单行显示。共享顶栏放不下时整颗悬浮在顶栏下方，空间恢复后回到槽位。点击开关可切换当前对话或预设欢迎页的 Codex 调用。点击徽标或模型信息区可打开右侧 Codex Bridge 面板。
  - 点击额度百分比（如 `5h 80%` 或 `周 5%!`）即可刷新。首次获取前显示 `--%`，低额或受限时带 `!`。悬停可查看 5h 和周额度、更新时间及刷新失败后的重试提示。
  - 仅当前窗口的当前对话有任务运行时，开关圆点呼吸，时长每 200 ms 更新一次。有有效速度时显示 `tok/s`，悬停模型信息区可查看阶段和最近步骤。右侧面板顶栏的「隐藏胶囊 / 显示胶囊」控制当前对话或欢迎窗口，设置页管理新对话的默认显隐与停靠位置。
  - 右侧辅助栏直接继承 Antigravity 宿主实时主题变量与 `Google Sans Flex` / `Google Sans Code` 字体体系：采用 `42px` 毛玻璃吸顶单行顶栏（连接状态点、闪电连通自检、`监控 / 记录 / 设置` 零抖动下划线标签栏、按窗口胶囊显隐与统一刷新按钮）、`40px` 极简当前对话拨动开关与迷你配额条、一体式沙盒分段控制器与单色线性矢量图标，支持自动跟随宿主或手动切换纯白浅色与深色主题。
- **按对话独立保存状态与历史 +「代码归 Codex、文本归 Gemini、双桥接协同」分工**
  - **每对话独立配置与归档**：每个 AGY 对话拥有独立的 `conversations/<id>/state.json` 与 `history.jsonl`，分别保存各自的 **开启开关、胶囊显隐、所选模型、思考档位、沙盒策略与调用历史**（互不覆盖，支持单独清空当前对话记录，也可一键设为新对话默认或同步至 `~/.codex/config.toml`）；
  - **开了就能用，关了就不能用**：开关按整个对话窗口持续生效，关闭时后端直接返回 `403 / CODEX_DISABLED` 硬拦截一切 `codex_run` 请求；
  - **智能协作规则（`rules/AGENTS.md`）**：开关开启时，**写代码、改代码、修 Bug、重构、排查与代码审查默认优先交给 Codex 执行**（若当前对话同时开启了 `AGY-StepCode-Bridge`，则按用户点名路由或并行交叉对比；Codex 关闭时不阻塞其他已开启桥接）；而**文档编写、文案润色、总结报告与翻译等文本类任务留给 Antigravity（Gemini）亲自完成**。

- **模型与思考档位可独立选择「按需分配」**
  - 「监控」页在调用开关下方显示当前对话的模型、思考档位、沙盒和「UI 优先」。点击「设为默认」可让新对话继承这四项配置。「同步 TOML」只写入具体的模型与档位。欢迎页可在同一位置展开「本次配置」，为即将建立的对话单独选择参数。
  - 模型列表来自本机 `codex app-server`。模型选为「按需分配」时，Gemini 按任务从可用模型中选择，复杂任务可选 `gpt-6.2-sol`、`gpt-6.2-astra`、`gpt-6.3-astra` 等旗舰模型。思考档位选为「按需分配（最高 max）」时，Gemini 在模型支持的档位内按难度选择，小改动可用 `low` 或 `medium`，复杂重构可用 `xhigh` 或 `max`。**自动分配以 `max` 封顶**。
  - `ultra` / `persistent` 仅供用户手动锁定或本轮明确指定。例如，使用 Codex CLI 0.177.3 的 `gpt-6.3-astra` 时，可在 `codex_run` 中同时传入 `reasoningEffort: 'persistent'` 和 `forceModel: true`。若模型不支持指定档位，桥接会回退到模型默认档位，默认档位无效时使用首个支持的档位。
  - 空闲时顶栏胶囊用 `按需` 和 `按需≤max` 标记启用了按需分配的项目。运行中显示本轮实际使用的模型、档位及计时。

- **记录与全局设置**
  - 「记录」页按对话分组。未选择记录时，列表随整页滚动。点击一条记录可在列表下方阅读详情，点击「收起详情」可返回完整列表。每条归档记录可独立固定，带有线程的已完成记录还可继续线程或创建分支。
  - 「设置」页管理新对话的默认调用开关、胶囊位置与自动同步 `config.toml`，并提供官方配额双窗口详情、主题与超时参数、任务详情保留策略以及持久化线程管理。

- **无总时长上限 + 告别 180 秒 MCP 超时与 Windows 大文件截断**
  - 单次 MCP 前台等待上限 120 秒，超长深度推理任务（如 `max` / `ultra` / `persistent` 运行数十分钟）自动转为后台 `jobId` 无缝接力等待，支持运行中 `Enter` 回车实时注入纠偏指令（`steer`，按任务保存草稿并校验真实送达）或一键中止（`cancel`），清空历史与关闭线程均具备二次确认保护；
  - Antigravity 同款**中文折叠式执行时间线** + **实时速度面板（`tok/s`）与缓存命中率百分比** + **红绿 Diff 折叠审阅 & 安全 Markdown 代码块一键复制** + **首尾双向一键到顶 / 到底**：右侧栏支持 1 秒原地平滑跳秒、独立红色报错横幅、按文件拆分的红绿增删 Diff 视图、每段代码块独立复制与「渲染视图 / 原始文本」切换，以及轮询防跳回滚动保位；
  - 内置 `codex_read_slice` 行区间安全切片工具（自动识别 UTF-8 / UTF-16LE / BOM），避免大文件塞爆上下文或触发 Windows 命令行截断。

---

## 支持系统与依赖要求

### 1. 支持的操作系统（全平台）

| 操作系统 | 架构支持 | 平台适配说明 |
| :--- | :--- | :--- |
| **Windows 10 / 11** | `x64` / `ARM64` | 完整支持：自动识别 `codex.exe` 与 `npm` 版 `codex.cmd` 无黑框静默启动，原生兼容长路径及 UTF-8 / UTF-16LE 大文件切片，自动探测 `%APPDATA%\Antigravity\DevToolsActivePort` 挂载顶栏胶囊 |
| **macOS** | `Apple Silicon` / `Intel` | 完整支持：自动探测 `~/Library/Application Support/Antigravity/DevToolsActivePort` 挂载顶栏胶囊，完整支持原生右侧栏与进程树清理 |
| **Linux** | `x64` / `ARM64` | 完整支持：自动探测 `~/.config/Antigravity/DevToolsActivePort`（及 `~/.antigravity-ide/`）挂载顶栏胶囊，完整支持原生右侧栏与 MCP 通信 |

### 2. 运行依赖清单

| 依赖项 | 是否必需 | 版本与用途说明 |
| :--- | :---: | :--- |
| **Google Antigravity IDE** | **必需** | 插件宿主桌面端（承载右侧辅助栏 `Codex Bridge` 与 MCP 服务；开启本地 CDP 端口可额外显示主窗口顶栏悬浮胶囊，未开启时右侧栏与全部 MCP 工具依然完全可用） |
| **Node.js** | **必需** | **`>= 20.0.0`**（推荐 v20 / v22 / v24 LTS，插件完全使用 Node.js 原生内置模块、`fetch` 与 `WebSocket` 实现） |
| **OpenAI Codex CLI** | **必需** | 需已在终端安装并完成账号登录（终端运行 `codex --version` 正常输出且支持 `codex app-server`；Windows / macOS / Linux 下通过官方安装包或 `npm i -g @openai/codex` 安装均可自动识别） |
| **Git** | 可选 | 用于命令行克隆插件，以及在 Codex 修改文件后自动统计 `changedFiles` / `diffStat` 变更摘要（普通非 Git 文件夹同样可正常调用 Codex） |
| **第三方 `npm` 依赖** | **0 个（免安装）** | **无需运行 `npm install`**，零外部第三方包、零原生编译依赖，克隆或解压即可直接运行 |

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

首次安装后，在 Antigravity 插件管理中刷新启用，或重启一次 Antigravity。

- 右侧辅助栏可通过 `+ -> 插件 -> Codex Bridge` 打开面板；
- 若已开启 Antigravity 本地调试端口（`DevToolsActivePort`），主窗口右上角会自动挂载悬浮胶囊。

**后续更新**可直接运行 `node scripts/install.mjs install`。Control Hub 会在 Codex 任务与归档写入全部结束后自动换代，Sidecar 和 MCP 客户端会重新连接。顶栏胶囊和已打开的右侧面板按内容哈希原地更新。面板会保留标签页、搜索和滚动位置，等输入框失焦或确认框关闭后再应用更新。点击面板顶栏的刷新按钮也会立即检查新版。

从尚未支持热更新的旧版升级时，请在当前任务结束后重新加载一次插件及面板，以启用后续自动更新。

`AGY_CODEX_DISABLE_AUTO_RELOAD=1` 可关闭 Hub 的磁盘代码轮询。安装器仍会通知匹配的 Hub，`install --force-reload` 可在代码相同时请求重启，同样会等待任务和归档完成。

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
