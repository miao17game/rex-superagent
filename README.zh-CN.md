<div align="center">

<img src="packages/rex-superagent-ui-antigravity/assets/logo.svg" alt="Rex Superagent Logo" width="88" height="88" />

# Rex Superagent

**基于 [Rex](https://www.superlogical.com/rex) 可交互终端能力，将不同 Coding Agent 职能化并组建你的专属 Agent 集群 —— 自由定制 `OpenCode`、`Codex`、`Claude Code`、`Pi` 或任意自定义 CLI 的分工协作，并在 OpenCode Desktop、Antigravity 与 DeepSeek Harness Desktop 中直连实时 Ghostty 终端看板。**

[![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20.0-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![pnpm >= 9](https://img.shields.io/badge/pnpm-%3E%3D9.0-F69220?style=flat-square&logo=pnpm&logoColor=white)](pnpm-workspace.yaml)
[![Python >= 3.7](https://img.shields.io/badge/Python-%3E%3D3.7%20stdlib-3776AB?style=flat-square&logo=python&logoColor=white)](packages/rex-superagent-skill/scripts/subagent_ctl.py)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux-1E293B?style=flat-square)](docs/deployment.md)

[English](README.md) · **简体中文**

</div>

---

**Rex Superagent** 基于 Rex 原生的可交互终端能力，将各类 Coding CLI **职能化拆解并自由组合成多 Agent 集群**。你可以按自己的开发习惯，通过配置文件定义每个 Agent 的擅长领域、模型、启动参数与禁用边界，把编码、重构、审查、方案撰写分配给最趁手的 CLI；既可以在 Rex 桌面端开 Tab/分屏直观联动，也能在 **OpenCode Desktop**、**Antigravity** 与 **DeepSeek Harness** 的侧边栏/右侧栏里直接嵌入实时 Ghostty 终端，拥有极高的自由度与可玩性。

---

## 宿主界面实景效果

### OpenCode Desktop（`rex-superagent-ui-opencode`）

面向 OpenCode Desktop V2 的原生插件：通过 Electron `WebContentsView` 内嵌 `Rex Subagents` 侧边面板，在输入框上方提供 `ComposerPill` 实时状态摘要胶囊，支持命令面板与 `/rex-board` 斜杠指令（macOS `Ctrl+Meta+R` / Linux `Ctrl+Alt+R`）、宿主主题联动以及按当前会话自动过滤。

<p align="center">
  <img src="docs/assets/ui-opencode.jpg" alt="OpenCode Desktop 中的 Rex Subagents 实时终端侧边栏" width="100%" />
</p>

### Antigravity App（`rex-superagent-ui-antigravity`）

零第三方运行依赖的 Antigravity Sidecar 插件：提供**辅助小窗（`/`）**与**完整侧边栏（`/full`）**双入口，支持对话内一键直达胶囊（`sidecar://rex-superagent-ui/rex_board/`）、自动 `--detached` 后台块启动约束，以及基于 `ghostty-web` WASM 的实时交互终端。

<p align="center">
  <img src="docs/assets/ui-antigravity.jpg" alt="Antigravity App 中的 Rex Subagents Sidecar 实时终端面板" width="100%" />
</p>

### DeepSeek Harness Desktop（`rex-superagent-ui-dsh`）

DSH Desktop 宿主插件：在输入框下方提供 `Rex Subagents` 状态胶囊，注册 `/rex-board` 命令与桌面快捷键（macOS `⌥⌘R` / Windows、Linux `Ctrl+Alt+R`），通过系统提示与 `DSH_REX_BOARD_URL` 环境变量绑定当前会话，并在右侧栏独立标签页中打开实时看板（右侧栏引导页也提供入口卡片）。

<p align="center">
  <img src="docs/assets/ui-dsh.jpg" alt="DeepSeek Harness Desktop 中的 Rex Subagents 侧栏看板与状态胶囊" width="100%" />
</p>

---

## 核心能力

| 能力模块 | 说明 |
| :--- | :--- |
| **职能化 Agent 集群** | 通过 `~/.rex-superagent/agents.json` 自由组合 `OpenCode`、`Codex`、`Claude Code`、`Pi` 或自定义 CLI，按角色、模型、参数与边界灵活编排 |
| **可交互持久化终端** | 每个子代理都运行在真实 Rex PTY 中，通过 Unix Socket RPC（`rex.data.terminal.v1`）推流到 `ghostty-web` WASM 画布，随时直接查看、键入（含中文 IME）、粘贴或 `Ctrl+C` |
| **人在回路自由接管** | 自动识别 `waiting_approval` 权限/信任弹窗，支持在面板内直接交互或 `approve` 放行，无需杀掉重试即可无缝接管 |
| **完成契约（`done_file`）** | 通过 `--auto-done` 附加 `[Completion Contract]` 并配合后台 `watch` 异步唤醒，确保多 Agent 协作链条在构建、测试与后台任务彻底结束后再推进 |
| **高自由度工作流定制** | 在宿主 UI 插件环境中自动以 `--detached` 静默托管，纯 CLI 调度时默认开可见 Tab/分屏；支持随时增删自定义 Agent 与切换宿主 |
| **受控会话安全隔离** | 严格限定 `<前缀> - <主题>` 受控命名边界，默认永不触碰、复用或关闭用户自己的个人终端 Tab |

---

## 系统架构与分包设计

<p align="center">
  <img src="docs/assets/architecture.zh-CN.svg" alt="Rex Superagent 系统架构图" width="100%" />
</p>

本仓库采用 `pnpm` Monorepo 组织，拆分为五个职责清晰、按需组合的包：

| 目录 | 包名与定位 | 核心实现与入口 |
| :--- | :--- | :--- |
| [`packages/rex-superagent-skill`](packages/rex-superagent-skill/README.md) | **编排核心层** —— 配置驱动 `SKILL.md` 规则、默认 Agent 模板与 CLI 控制器 | 仅依赖 Python `>= 3.7` 标准库（`subagent_ctl.py`）、`config/agents.default.json`、`~/.local/state/rex-superagent/registry.json` |
| [`packages/rex-superagent-board`](packages/rex-superagent-board/package.json) | **共享看板引擎** —— 统一 HTTP/RPC 后端、Rex Unix Socket 客户端与前端看板 | Node.js `>= 20`、`ghostty-web`（`^0.4.0`）、`src/backend.mjs`、`src/rex_rpc.mjs`、`web/` |
| [`packages/rex-superagent-ui-antigravity`](packages/rex-superagent-ui-antigravity/README.md) | **Antigravity 插件** —— 自包含 Sidecar 服务、静态 vendor 产物与宿主引导规则 | `sidecar_sdk`、辅助小窗（`/`）& 侧边栏（`/full`）、`rules/AGENTS.md`、`sync-vendor.mjs` |
| [`packages/rex-superagent-ui-opencode`](packages/rex-superagent-ui-opencode/package.json) | **OpenCode Desktop V2 插件** —— 内嵌侧边看板、状态胶囊、快捷键与会话上下文注入 | `@opencode/plugin`、SolidJS、Electron `WebContentsView`、`ComposerPill`、`Command`、`LinkHandler` |
| [`packages/rex-superagent-ui-dsh`](packages/rex-superagent-ui-dsh/README.zh-CN.md) | **DeepSeek Harness Desktop 插件** —— 状态胶囊、`/rex-board` 命令、快捷键、提示注入与右侧栏独立看板标签 | DSH bundle（Host + Client）、独立 loopback 看板服务、`client.js`、`sync-vendor.mjs` |

> **部署自包含**：执行 `pnpm install:local` 后，Skill 仅靠 Python 3 标准库运行；Antigravity 插件将 `ghostty-web` 静态产物打入 `web/vendor/`，脱离仓库和 `node_modules` 即可独立运行；OpenCode 插件编译产出自包含的 `dist/server.js`、`dist/rpc.js` 与 `dist/gui-experimental.cjs`。DSH 插件通过 DSH Desktop 的 **Plugins > Add plugin** 以本地目录方式安装，其 `vendor/` 由 `pnpm build`（或 `pnpm install:local`）同步生成。

---

## 编排链路与保障机制

<p align="center">
  <img src="docs/assets/lifecycle.zh-CN.svg" alt="Rex Superagent 派发与完成契约生命周期" width="100%" />
</p>

### 1. 配置驱动的角色路由

主代理在派发前必须先查询 `subagent_ctl.py agents --json`，以实时生效的配置为准。默认模板位于 [`agents.default.json`](packages/rex-superagent-skill/config/agents.default.json)，加载时会与 `~/.rex-superagent/agents.json`（或 `$REX_SUPERAGENT_CONFIG`）做字段级合并：

| Agent | 标签前缀 | 默认启用 | 擅长任务 | 避免指派 |
| :--- | :---: | :---: | :--- | :--- |
| `opencode` | `OC` | 是 | 日常代码编辑、中低难度功能实现、定向修改、终端任务 | 文档编写、架构设计、复杂问题分析、探索性任务 |
| `codex` | `Cdx` | 是 | 局部复杂逻辑与接口设计、复杂代码分析、高难度重构（默认 `workspace-write` 沙箱，支持 `--yolo`） | 文档交付类文书工作、Code Review |
| `claude-code` | `CC` | 是 | 复杂架构设计、深度问题排查、跨模块推理、Code Review | 日常机械改码、非开放性明确小任务 |
| `pi` | `Pi` | 是 | 技术方案、文档编写、总结报告、分析推理 | 直接编写生产代码 |
| `deepseek-harness` | `DSH` | 否 | 暂时闲置，可通过配置启用或 `--allow-disabled` 放行 | 默认禁用 |
| `antigravity` | `Agy` | 否 | 暂时闲置，可通过配置启用或 `--allow-disabled` 放行 | 默认禁用 |

<details>
<summary>示例：在 <code>~/.rex-superagent/agents.json</code> 中覆盖默认模型、职责或启用自定义 Agent</summary>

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

模型选择优先级：显式 `--model` > 生效配置中的 `default_model` > CLI 自身默认模型。

</details>

### 2. 完成契约与工作区防污染

- **异步防假完成**：`spawn` 或 `send` 传入 `--auto-done` 时，控制器会在 Prompt 末尾附加 `[Completion Contract]` 并分配独立 `done_file`。后台执行 `watch <block_id> --done-file <path> --json` 直到子代理彻底跑完测试和后台进程并落盘标记文件才唤醒主代理，同时若检测到 `waiting_approval` 会立即提前返回。
- **Git 工作区零污染**：完成标记文件和长 Prompt（包含换行或长度 `>= 200` 字符）交接文件统一写入被 `.gitignore` 忽略的目录（按 `.tmp > .temp > logs > tmp > temp` 顺序探测）。若目标 Git 仓库中上述目录均未被忽略，脚本会主动报错提醒，绝不静默制造未跟踪文件。
- **状态同步与看板交互**：`subagent_ctl.py` 与 UI 面板共同维护 `~/.local/state/rex-superagent/registry.json`（通过 `fcntl.flock` + `os.replace` 原子写入），支持在「当前对话 / 受控 / 全部」三种视图间切换、开关「已退出」任务显示，并支持相对宿主样式变量的 `fontSize` / `lineHeight` 独立偏移调节。

---

## 快速开始

### 环境要求

- **操作系统**：macOS（Apple Silicon / Intel）或 Linux（含 headless / `systemd --user`）
- **基础环境**：`node >= 20.0.0`、`pnpm >= 9.0.0`、`python3 >= 3.7`（仅用标准库）
- **核心终端**：已安装并运行 Rex Server（`rex` CLI 与 `server.sock`，支持自动探测或通过 `REX_BIN` / `REX_UNIX_SOCKET` 显式指定）
- **子代理 CLI**：按需安装 `opencode`、`codex`、`claude`、`pi` 并确保在 `PATH` 中可执行

### 构建与测试

```sh
# 1. 安装 workspace 依赖
pnpm install

# 2. 同步各宿主 vendor 资源并构建 OpenCode 插件产物
pnpm build

# 3. 运行全部包测试（Skill + Board + OpenCode + Antigravity + DeepSeek Harness）
pnpm test
```

### 一键本地部署

根目录统一安装脚本 `scripts/install.mjs` 会同时部署技能、初始化 `~/.rex-superagent/agents.json`（保留已有用户配置），安装 Antigravity 与 OpenCode 宿主插件，并同步 DSH 插件资源（DSH profile 由 DSH 自身管理，插件在 DSH Desktop 的 **Plugins > Add plugin** 中安装）：

```sh
# 标准复制部署（技能 + Antigravity + OpenCode 插件 + 准备 DSH 插件资源）
pnpm install:local

# 开发软链部署（适合本地调试，改代码即时生效）
pnpm install:link

# 仅预览计划执行的操作，不改动磁盘
node ./scripts/install.mjs --dry-run
```

<details>
<summary>按宿主局部安装、覆盖更新、自定义路径与独立看板调试</summary>

```sh
# 仅安装或更新 OpenCode Desktop 插件 / Antigravity 插件
node ./scripts/install.mjs --only=ui --host=opencode --force
node ./scripts/install.mjs --only=ui --host=antigravity --force

# 仅同步 DSH 插件资源并输出安装指引（随后在 DSH Desktop 的 Plugins > Add plugin 选择 packages/rex-superagent-ui-dsh）
node ./scripts/install.mjs --only=ui --host=dsh

# 仅安装技能到指定客户端目录（如 Claude Code / Codex）
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.claude/skills

# 覆盖已有技能/插件目录（--force 绝不覆盖已有 ~/.rex-superagent/agents.json）
pnpm install:local -- --force

# 显式将 ~/.rex-superagent/agents.json 重置为默认模板
pnpm install:local -- --force --reset-config

# 卸载已安装的技能与 Antigravity / OpenCode 宿主插件（保留用户 agents.json；DSH 插件在 DSH Plugins 页面移除）
pnpm uninstall:local

# 脱离宿主 App 单独运行看板前端进行调试（http://127.0.0.1:4319）
pnpm dev:ui
```

默认安装路径：
- **Skill**：`~/.agents/skills/rex-superagent`
- **Antigravity 插件**：`~/.gemini/config/plugins/rex-superagent-ui`
- **OpenCode 插件**：`~/.config/opencode/plugins/rex-superagent-ui`
- **DSH 插件**：不复制到 profile；在 DSH Desktop **Plugins > Add plugin** 选择 `packages/rex-superagent-ui-dsh`（DSH 以本地目录链接方式安装）
- **Agent 配置**：`~/.rex-superagent/agents.json`

</details>

---

## 常用控制命令（`subagent_ctl.py`）

```sh
CTL=~/.agents/skills/rex-superagent/scripts/subagent_ctl.py

# 查询当前生效的 Agent 路由配置与受控子代理列表
python3 "$CTL" agents --json
python3 "$CTL" list --json

# 启动后台受控子代理并附加完成契约（宿主 UI 插件模式下推荐 --detached）
python3 "$CTL" spawn --agent codex --cwd /path/to/repo --topic DeepAudit \
  --detached --wait-ready --auto-done --task "排查并发竞态并补齐单测" --json

# 在当前 Rex 桌面打开可见 Tab 启动子代理（纯 CLI 默认行为）
python3 "$CTL" spawn --agent opencode --cwd /path/to/repo --topic EditRouter \
  --wait-ready --auto-done --task "实现路由校验逻辑" --json

# 后台监听真实完成标记（或等待审批中断）
python3 "$CTL" watch <block_id> --done-file <done_file_path> --timeout 600 --json

# 复用空闲子代理、查看详情、放行审批弹窗或关闭块
python3 "$CTL" send <block_id> --task "补充边界测试用例" --auto-done --json
python3 "$CTL" inspect <block_id> --json
python3 "$CTL" approve <block_id> --json
python3 "$CTL" stop <block_id> --close
```

---

## 文档导航

- [安装与部署指南（环境变量、多客户端复用与排障手册）](docs/deployment.zh-CN.md)
- [`@bigmogician/rex-superagent-skill` 控制器与协议详情](packages/rex-superagent-skill/README.zh-CN.md)
- [`@bigmogician/rex-superagent-ui-antigravity` Sidecar 与 API 详情](packages/rex-superagent-ui-antigravity/README.zh-CN.md)
- [`@bigmogician/rex-superagent-ui-dsh` DeepSeek Harness Desktop 插件详情](packages/rex-superagent-ui-dsh/README.zh-CN.md)
- [English README](README.md) · [English Deployment Guide](docs/deployment.md)
