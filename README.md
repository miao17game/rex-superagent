# Rex Superagent

`rex-superagent-monorepo` 是一个 pnpm workspace 仓库，包含两个独立部署、互相配合的包：

- `packages/rex-superagent-skill`：面向主代理的 CLI Subagent 编排技能（`SKILL.md` + 配置模板 `config/agents.default.json` + Python 控制器 `subagent_ctl.py`），在 Rex 终端里发现、启动、派发并监控 `opencode`、`codex`、`claude-code`、`pi` 等子代理。
- `packages/rex-superagent-ui-antigravity`：Antigravity 专用插件包（包名 `@bigmogician/rex-superagent-ui-antigravity`），通过本地 Sidecar 服务与 `ghostty-web` 终端组件，在侧边栏和辅助小窗里实时查看并操作子代理终端。安装到本机 `~/.gemini/config/plugins/` 时仍保持 `rex-superagent-ui` 目录名，因为 `plugin.json` 的 `name` 与 `sidecar://rex-superagent-ui/rex_board/` 路由都依赖这个名字。

如果你只想先装好跑起来，可以直接看[安装与部署指南](docs/deployment.md)。

## 目录结构与分包思路

```text
rex-superagent/
├── package.json                       # 根脚本（build / test / dev:ui / install:*）
├── pnpm-workspace.yaml                # workspace 声明：packages/*
├── scripts/
│   └── install.mjs                    # 统一安装器（复制部署 / 软链开发 / 卸载）
├── docs/
│   └── deployment.md                  # 安装、环境变量、验证与排障说明
└── packages/
    ├── rex-superagent-skill/              # @bigmogician/rex-superagent-skill
    │   ├── SKILL.md                       # 主代理调度规则（配置驱动）
    │   ├── config/agents.default.json     # 默认 Agent 分工、前缀与 CLI 参数模板
    │   ├── scripts/subagent_ctl.py        # Python 标准库控制器
    │   ├── tests/test_subagent_ctl.py     # Python unittest（10 个用例）
    │   └── README.md
    └── rex-superagent-ui-antigravity/     # @bigmogician/rex-superagent-ui-antigravity（Antigravity 专用）
        ├── plugin.json                    # Antigravity 插件清单（name: rex-superagent-ui）
        ├── assets/logo.svg                # 插件图标
        ├── rules/AGENTS.md                # 默认后台启动与胶囊引导规则
        ├── scripts/sync-vendor.mjs        # 同步 ghostty-web 产物到 web/vendor/
        ├── sidecars/rex_board/            # Node.js 后端 + Web 前端 + Rex Unix Socket RPC
        ├── tests/                         # 服务端单测（10 组测试）与 Ghostty 浏览器 E2E
        └── README.md
```

仓库拆成两个 workspace 包，主要出于三个实际原因：

1. 依赖隔离：`rex-superagent-skill` 只依赖 Python 3 标准库，不引入任何 npm 包；`ghostty-web` 等前端依赖只收口在 `rex-superagent-ui-antigravity` 内部。
2. Vendor 打包：`ghostty-web` 的运行产物（`ghostty-web.umd.cjs` 和 `ghostty-vt.wasm`）在构建时通过 `sync-vendor.mjs` 复制到 `sidecars/rex_board/web/vendor/`（该目录在 `.gitignore` 中排除，不入库）。
3. 部署自包含：复制部署到 `~/.agents/skills/rex-superagent` 与 `~/.gemini/config/plugins/rex-superagent-ui`（配置初始化到 `~/.rex-superagent/agents.json`）后，两边的目录完全脱离本仓库和 `node_modules` 运行，移动或清理仓库都不会影响已安装实例。

## 运行与开发依赖

| 类别 | 依赖项 | 最低要求 / 说明 | 用途 |
| :--- | :--- | :--- | :--- |
| 运行平台 | macOS / Linux | macOS（Apple Silicon / Intel）与 Linux（含 headless / systemd `--user` 服务模式） | 运行 Rex Server、Unix Socket 通信与 Antigravity |
| Node.js | `node` | `>= 20.0.0`（见根 `package.json` `engines`） | 运行安装脚本、`rex_board` Sidecar 后端与测试 |
| 包管理器 | `pnpm` | `>= 9.0.0`（见根 `package.json` `engines`） | 管理 Monorepo workspace 依赖与批量脚本 |
| Python | `python3` | `>= 3.7`（仅使用标准库，无需 pip 安装依赖） | 运行 `subagent_ctl.py` 控制器及测试 |
| 核心终端 | Rex 终端与 `rex` CLI | CLI 按 `REX_BIN` -> `PATH` -> 平台默认路径（macOS `RexServer/Versions/{Current,*}/.../rex` + `~/.local/bin` / `/opt/homebrew/bin` / `/usr/local/bin`；Linux `~/.local/bin` / `/usr/local/bin` / `/usr/bin` / `/bin`）探测；Socket 按 `REX_UNIX_SOCKET` -> `$REX_RUNTIME_DIR/server.sock` -> macOS `~/Library/Application Support/rex/server.sock` / Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock` 探测 | 托管子代理 PTY、会话/块管理与实时 VT 流 |
| 宿主应用 | Antigravity App | 提供插件托管与 `sidecar_sdk`（内置于宿主环境） | 挂载 `rex-superagent-ui` 辅助小窗与侧边栏 |
| CLI Subagent | `opencode` / `codex` / `claude` / `pi` | 按实际需要安装对应 CLI 并确保在终端 `PATH` 可执行；`dsh`（`deepseek-harness`）和 `agy`（`antigravity`）默认禁用 | 作为被编排的子代理进程运行在 Rex 块中 |
| 前端依赖 | `ghostty-web` | `^0.4.0`（声明于 `packages/rex-superagent-ui-antigravity/package.json`） | 提供 WASM 终端内核与 Canvas 渲染，构建时同步进 `web/vendor/`，部署后零 `node_modules` 依赖 |

## 快速开始

在仓库根目录执行：

```sh
# 1. 安装 workspace 依赖
pnpm install

# 2. 同步 ghostty-web 前端静态资源到 sidecars/rex_board/web/vendor/
pnpm build

# 3. 运行全部包测试（Skill 的 Python unittest 10 个用例 + UI Sidecar 的 test_server.mjs 10 组测试）
pnpm test
```

本地部署到本地技能与插件目录：

```sh
# 复制部署（技能：~/.agents/skills/rex-superagent；插件：~/.gemini/config/plugins/rex-superagent-ui；首次自动初始化 ~/.rex-superagent/agents.json）
pnpm install:local

# 开发软链部署（先同步 web/vendor/，再用软链指向仓库内的两个包，改代码即时生效）
pnpm install:link

# 如需覆盖已有技能/插件目录，追加 -- --force（--force 绝不覆盖已有 ~/.rex-superagent/agents.json）
pnpm install:local -- --force
pnpm install:link -- --force

# 如需显式重置用户 Agent 配置为默认模板，另加 --reset-config
pnpm install:local -- --force --reset-config

# 卸载默认路径下的技能与插件
pnpm uninstall:local
```

脱离 Antigravity 单独启动前端监控面板进行调试（默认监听 `http://127.0.0.1:4319`）：

```sh
pnpm dev:ui
```

更完整的安装选项、环境变量说明和排障方法见 [docs/deployment.md](docs/deployment.md)。

## 如何使用

### 1. Skill 调度（`rex-superagent`）

`SKILL.md` 声明了「禁止自动加载」，主代理只有在你明确提及 `rex-superagent`（或手动引用该技能）时才会载入并按规则编排子代理。

#### 配置驱动的 Agent 路由与自定义

`SKILL.md` 已改为配置驱动：主代理在派发任务前必须以 `subagent_ctl.py agents --json` 返回的实时配置为准，而不是写死固定分工表。

- 默认模板位于技能内的 `packages/rex-superagent-skill/config/agents.default.json`。
- 用户自定义配置默认位于 `~/.rex-superagent/agents.json`（可通过环境变量 `REX_SUPERAGENT_CONFIG` 覆盖），加载时按 Agent 维度做字段级合并，缺失字段自动从默认模板补齐；文件缺失或格式非法时告警并回退默认配置，不会改写你的原文件。
- 模型选择优先级为：显式 `--model` > 配置的 `default_model` > CLI 自身默认模型。

以下是 `config/agents.default.json` 的默认约定：

| Agent | 标签前缀 | 默认启用 | 适用任务 | 避免指派 |
| :--- | :--- | :--- | :--- | :--- |
| `opencode` | `OC` | 是 | 日常代码编辑、中低难度功能实现、定向修改、终端任务 | 文档编写、架构设计、复杂问题分析、探索性任务 |
| `codex` | `Cdx` | 是 | 局部复杂逻辑与接口设计、复杂代码分析、高难度重构与方案设计（默认 `workspace-write` 沙箱，可联网并保护 `.git`；仅越界修改时加 `--yolo`） | 文档交付类文书工作、Code Review |
| `claude-code` | `CC` | 是 | 复杂架构设计、深度问题排查、跨模块推理、Code Review | 日常代码编辑、中低难度功能实现、定向修改、非开放性明确任务 |
| `pi` | `Pi` | 是 | 文档编写、技术方案、总结报告、分析推理 | 直接编写代码 |
| `deepseek-harness` | `DSH` | 否 | 暂时闲置，仅明确放行或启用后派发 | 默认禁止全部任务 |
| `antigravity` | `Agy` | 否 | 暂时闲置，仅明确放行或启用后派发 | 默认禁止全部任务 |

被禁用的 Agent 可通过 `--allow-disabled` 临时放行（`deepseek-harness` 和 `antigravity` 也兼容原有的 `--allow-dsh` / `--allow-antigravity`）。

如需按个人习惯覆盖默认模型、启用状态或分工边界，编辑 `~/.rex-superagent/agents.json`（只写需要覆盖的字段即可）：

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "核心模块重构与高难度算法实现"
    },
    "pi": {
      "enabled": true,
      "avoid": "直接修改生产代码"
    },
    "deepseek-harness": {
      "enabled": true,
      "role": "补充代码排查与对比实验",
      "avoid": "文档编写"
    }
  }
}
```

受管子代理的标签统一遵循 `<前缀> - <主题>` 格式（如 `OC - EditRouter`，前缀跟随生效配置）。`subagent_ctl.py` 默认只操作受管会话，不会触碰用户自己的终端 Tab 或手动改名后的窗口。

常用控制命令：

```sh
CTL=~/.agents/skills/rex-superagent/scripts/subagent_ctl.py

# 查询当前生效的 Agent 路由配置（派发前先核对）
python3 "$CTL" agents --json

# 初始化 ~/.rex-superagent/agents.json（默认不覆盖已有文件；重置需显式加 --force）
python3 "$CTL" init-config --json

# 查看当前会话或匹配工作目录的受管子代理
python3 "$CTL" list --json

# 校验工作区被 .gitignore 覆盖的临时目录（按 .tmp > .temp > logs > tmp > temp 顺序）
python3 "$CTL" temp-dir --cwd /path/to/repo --json

# 启动新子代理：默认在当前 Rex 桌面打开可见 Tab（等价于 --window），附带完成契约
python3 "$CTL" spawn --agent opencode --cwd /path/to/repo --topic EditRouter \
  --wait-ready --auto-done --task "实现路由校验并运行单测" --json

# 若希望后台隐藏运行、不占用 Rex 桌面布局，显式传入 --detached
python3 "$CTL" spawn --agent codex --cwd /path/to/repo --topic DeepAudit \
  --detached --wait-ready --auto-done --task "排查并发竞态" --json

# 后台监听真实完成标记（供主代理异步唤醒，避免子代理开后台任务时出现假空闲）
python3 "$CTL" watch <block_id> --done-file /path/to/repo/.tmp/rex-done-opencode-....json --timeout 600 --json

# 向已有 idle 受管子代理追加任务
python3 "$CTL" send <block_id> --task "补充边界测试用例" --auto-done --json

# 遇到 waiting_approval 权限/信任弹窗时，先 inspect 确认，再放行
python3 "$CTL" inspect <block_id> --json
python3 "$CTL" approve <block_id> --json

# 中断（Ctrl+C）或关闭块（--close）
python3 "$CTL" stop <block_id>
python3 "$CTL" stop <block_id> --close
```

工作区临时目录与完成契约说明：

- 临时目录约束：`--auto-done` 生成的完成标记文件和长 Prompt（包含换行或长度 `>= 200` 字符）交接文件都会写入工作区被 `.gitignore` 忽略的目录。如果 Git 仓库中 `.tmp`、`.temp`、`logs`、`tmp`、`temp` 全都未被忽略，脚本会直接报错而不是静默制造未跟踪文件，此时需要先和用户确认处理方式。
- Completion Contract：带 `--auto-done` 或 `--done-file` 派发任务时，控制器会在 Prompt 末尾追加 `[Completion Contract]`，要求子代理等所有构建、测试和后台子任务彻底结束后再写入标记文件；配合 `watch <block_id> --done-file <path>` 等待该文件落盘，用来可靠判定完成。

更多子命令参数与状态注册表结构见 [packages/rex-superagent-skill/README.md](packages/rex-superagent-skill/README.md)。

### 2. UI 插件（Antigravity 专用：`rex-superagent-ui`）

仓库内的 `packages/rex-superagent-ui-antigravity` 安装到本机时，目录名固定为 `~/.gemini/config/plugins/rex-superagent-ui`（与 `plugin.json` 的 `name` 及 `sidecar://rex-superagent-ui/rex_board/` 路由保持一致）。安装后 Antigravity 会加载 `rex_board` Sidecar，提供两个界面入口：

- 辅助小窗（Auxiliary Pane）：挂载路径 `/`，适合边对话边盯住单个子代理终端。
- 侧边栏（Sidebar）：挂载路径 `/full`，提供更宽的任务列表与终端展示空间。

插件自带的 `rules/AGENTS.md` 会引导主代理在新建或恢复受管子代理时，在对话中给出一次直达胶囊链接：

```markdown
[Rex Subagents](sidecar://rex-superagent-ui/rex_board/)
```

界面交互功能：

- 三种视图范围切换：顶部提供「当前对话」（按 `conversationId` 过滤，绑定自 `ANTIGRAVITY_CONVERSATION_ID` 或 `--conv-id`）、「受管」（有注册表记录或符合前缀命名）和「全部」（Rex 中所有存活的已识别代理块），并实时显示各视图计数。
- 交互式终端：基于 `ghostty-web` 渲染，优先走 Rex Unix Socket 的实时 VT 长轮询流（不可用时自动降级为轮询 `capture`）。点击终端画布即可直接输入文字（含中文 IME）、`Cmd+C` 复制、`Cmd+V` / 括号粘贴、`Ctrl+C` 中断、方向键与备用屏幕鼠标滚动；提供 `Auto-scroll` 开关和「回到底部」按钮。
- 终端设置面板：点击右上角设置图标可按相对偏移调整 `fontSize` 和 `lineHeight`，基于 Antigravity 宿主当前样式变量做 +/- 偏移，保存在 `localStorage` 中，随时可一键恢复默认。
- 独立 HTTP 调试模式：开发或无宿主环境下可运行 `pnpm dev:ui`（内部调用 `node ./sidecars/rex_board/main.mjs --standalone-port=4319`），或自行指定 `--standalone-port=0` 分配空闲端口，服务仅绑定在 `127.0.0.1`。

更多后端端点与测试细节见 [packages/rex-superagent-ui-antigravity/README.md](packages/rex-superagent-ui-antigravity/README.md)。

## 文档导航

- [安装与部署指南](docs/deployment.md)：前置检查、复制与软链部署对比、Agent 配置初始化与保护、多客户端路径复用、全部环境变量与排障手册。
- [rex-superagent-skill 说明](packages/rex-superagent-skill/README.md)：技能结构、外置 Agent 配置机制、`subagent_ctl.py` 全部子命令速查、`registry.json` 与 `done_file` 机制。
- [rex-superagent-ui-antigravity 说明](packages/rex-superagent-ui-antigravity/README.md)：Antigravity 插件清单、Sidecar 双视图与双运行模式、HTTP API 汇总、`sync-vendor` 机制与测试说明。
