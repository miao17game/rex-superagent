# 安装与部署指南

[English](deployment.md) · **简体中文** · [返回 README](../README.zh-CN.md)

本文档覆盖 `rex-superagent` 技能包与三个宿主 UI 插件（**Antigravity**、**OpenCode Desktop** 与 **DeepSeek Harness Desktop**）的完整部署流程，包括环境检查、复制部署与软链开发的区别、Agent 集群外置配置初始化、按宿主选择性安装、环境变量参考、验证以及常见排障。

---

## 1. 前置环境检查

执行安装前，先确认本机具备以下工具并满足最低版本要求：

```sh
# 检查 Node.js（要求 >= 20.0.0）
node -v

# 检查 pnpm（要求 >= 9.0.0）
pnpm -v

# 检查 Python 3（要求 >= 3.7，仅使用标准库）
python3 --version

# 检查 Rex CLI 是否可用（macOS 也可查 RexServer 目录，Linux 通常位于 PATH、/usr/bin 或 ~/.local/bin）
command -v rex || ls -l "$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"

# 检查 Rex Server Unix Socket 是否就绪（macOS 与 Linux 默认路径不同）
ls -l "${REX_RUNTIME_DIR:-$HOME/Library/Application Support/rex}/server.sock" 2>/dev/null \
  || ls -l "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/rex/server.sock" 2>/dev/null \
  || ls -l /run/rex/server.sock
```

如果是首次拉取仓库，先在根目录安装依赖：

```sh
pnpm install
```

---

## 2. 两种安装模式对比

根目录的 [`scripts/install.mjs`](../scripts/install.mjs) 负责同时处理技能、Agent 集群配置初始化，以及 Antigravity 与 OpenCode Desktop 两个宿主插件的本地安装。安装包含 UI 插件时，脚本会自动为 Antigravity 同步 `ghostty-web` 静态产物，为 OpenCode 插件构建 `dist/` 产物，并同步 DeepSeek Harness（DSH）插件所需的 `vendor/` 资源。DSH 的 profile 由 DSH 自身管理，插件本身需要在 DSH Desktop 的 **Plugins > Add plugin** 中安装（见下文）。

| 对比项 | 复制部署（`pnpm install:local`） | 软链开发部署（`pnpm install:link`） |
| :--- | :--- | :--- |
| **实际执行命令** | `node ./scripts/install.mjs` | `node ./scripts/install.mjs --link` |
| **适用场景** | 日常稳定使用、自包含部署 | 在仓库内修改技能规则、Python 脚本、Board 或宿主插件源码 |
| **技能安装行为** | 复制 `SKILL.md`、`scripts/subagent_ctl.py`（赋 `0755` 权限）与 `config/agents.default.json` | 创建软链指向 `packages/rex-superagent-skill` |
| **Agent 配置行为** | 安装包含 skill 时自动执行 `init-config` 初始化 `~/.rex-superagent/agents.json`；已存在则保留跳过 | 同复制模式；已有配置不受 `--force` 影响 |
| **Antigravity 插件** | 复制 `plugin.json`、`assets`、`rules`、`sidecars`（含已同步的 `web/vendor/`）到 `~/.gemini/config/plugins/rex-superagent-ui`（自动排除 `node_modules`、`tests`、`.tmp` 等） | 创建软链 `~/.gemini/config/plugins/rex-superagent-ui` 指向 `packages/rex-superagent-ui-antigravity` |
| **OpenCode 插件** | 构建并复制 `dist/` 产物（`server.js`、`rpc.js`、`plugin.toml`、`init.js`）到 `~/.config/opencode/plugins/rex-superagent-ui` | 构建 `dist/` 后创建软链 `~/.config/opencode/plugins/rex-superagent-ui` 指向 `packages/rex-superagent-ui-opencode/dist` |
| **DSH 插件** | 仅同步 `packages/rex-superagent-ui-dsh/vendor/` 资源；插件在 DSH Desktop **Plugins > Add plugin** 选择 `packages/rex-superagent-ui-dsh` 安装（不修改 DSH profile） | 同复制模式；DSH 以本地目录链接方式指向本仓库包目录 |
| **更新方式** | 仓库改代码后重新运行并加 `--force` 覆盖（不覆盖用户 `agents.json`）；OpenCode 若仅禁用/启用插件未生效，需执行 `opencode service restart` | 改代码即时生效（若修改了 `board` 前端或 OpenCode TS 源码，重跑 `pnpm build` 即可；OpenCode 后台服务仍缓存旧 `server.js` 时执行 `opencode service restart`） |
| **对仓库的依赖** | 部署后完全独立，删除或移动本仓库不影响运行 | 依赖仓库路径保持不变 |

### 标准复制部署（推荐日常使用）

```sh
pnpm install:local
```

默认安装位置：

- **技能**：`~/.agents/skills/rex-superagent`
- **Antigravity 插件**：`~/.gemini/config/plugins/rex-superagent-ui`（对应仓库 `packages/rex-superagent-ui-antigravity`，本机必须保留 `rex-superagent-ui` 目录名，因为 `plugin.json` 的 `name` 与 `sidecar://rex-superagent-ui/rex_board/` 路由依赖此名）
- **OpenCode 插件**：`~/.config/opencode/plugins/rex-superagent-ui`（对应仓库 `packages/rex-superagent-ui-opencode`）
- **DSH 插件**：不复制到 profile；在 DSH Desktop **Plugins > Add plugin** 中选择 `packages/rex-superagent-ui-dsh`（DSH 以本地目录链接方式安装）
- **Agent 配置**：`~/.rex-superagent/agents.json`（首次自动从 `config/agents.default.json` 初始化；可通过 `REX_SUPERAGENT_CONFIG` 或 `--config-path` 覆写路径）

为什么 Antigravity 插件部署后不依赖仓库的 `node_modules`？

- `rex_board` 后端只用 Node.js 内置模块（`node:http`、`node:crypto`、`node:fs` 等）以及 Antigravity 宿主自带的 `sidecar_sdk`，没有第三方服务端 npm 依赖。
- 唯一的外部依赖是浏览器端使用的 `ghostty-web`。`install.mjs` 在复制前先执行 `sync-vendor.mjs`，把 `ghostty-web.umd.cjs` 和 `ghostty-vt.wasm` 拷贝进 `sidecars/rex_board/web/vendor/`。运行时 `resolveGhosttyDir()` 直接读取 `web/vendor/`，无需 `node_modules`。

### DeepSeek Harness Desktop 插件（`rex-superagent-ui-dsh`）

DSH Desktop 的 profile 由 DSH 自己维护，`scripts/install.mjs` 不会写入 `~/.dsh/profiles/<profile>/package.json`。使用 DSH 宿主时：

1. 在仓库根目录运行 `pnpm install && pnpm build`（或 `pnpm --filter @bigmogician/rex-superagent-ui-dsh build`），生成 `packages/rex-superagent-ui-dsh/dist/` 与 `vendor/`。
2. 在 DSH Desktop 打开 **Plugins** 页面，点击 **Add plugin**，选择 `packages/rex-superagent-ui-dsh` 目录；或由启用 `plugin_manager` 的 agent 调用 `install_bundle`，`target` 传入该包绝对路径。DSH 会以本地目录链接方式把它写入当前 profile 的 bundle 列表。
3. 在新会话中验证：输入框下方出现 `Rex Subagents` 状态胶囊（需要当前会话有受控子代理）、`/rex-board` 命令可用、快捷键（macOS `⌥⌘R`，Windows/Linux `Ctrl+Alt+R`）可打开看板、shell 中能读取 `$DSH_REX_BOARD_URL`。看板在右侧栏独立的 Rex Subagents 标签页中打开（右侧栏引导页也提供入口卡片），页面由独立 loopback 端口与随机 token 保护的看板服务承载。

修改插件代码或共享看板后，重新运行 `pnpm build`（或 `pnpm --filter @bigmogician/rex-superagent-ui-dsh build`），并在 DSH Plugins 页面切换该行开关（或重启 DSH）让插件重新编排。插件要求 DSH `^0.3.0-rc.2`，目前仅在 DSH Desktop 0.3.0-rc.2 的 desktop profile 上验证。

### 开发软链部署（适合本地改代码）

```sh
pnpm install:link
```

覆盖已有目录与保护用户配置的注意事项：

- 默认情况下，如果技能或插件目标路径已存在非空目录、普通文件或指向其他路径的软链，`install.mjs` 会中止并报错，防止误删旧内容。
- 在 `--link` 模式下，如果目标已经是同源软链（指向当前仓库对应包），脚本会自动跳过。
- 需要用软链替换旧的复制目录（或用新复制覆盖旧目录）时，显式传入 `--force`；**`--force` 仅覆盖技能/插件目录，绝不会覆盖已有的 `~/.rex-superagent/agents.json`**。
- 只有明确想把用户 Agent 配置重置回默认模板时，才追加 `--reset-config`（仅在安装包含 skill 时生效）。

```sh
# 经 pnpm 透传参数给 scripts/install.mjs 时需要加 --
pnpm install:link -- --force

# 或直接调用脚本
node ./scripts/install.mjs --link --force

# 显式重置用户 Agent 配置为默认模板
node ./scripts/install.mjs --only=skill --force --reset-config
```

如果目标路径（技能、插件或配置文件）被解析为系统根目录 `/`、用户家目录 `~` 或当前仓库根目录，`install.mjs` 会直接拒绝操作。

### 自定义 Agent 集群分工与模型配置

`SKILL.md` 已改为配置驱动，主代理派发前以 `subagent_ctl.py agents` 为准。直接编辑 `~/.rex-superagent/agents.json` 即可按 Agent 维度做字段级覆盖（未写的字段自动继承技能内置的 `config/agents.default.json`）：

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "局部复杂逻辑与高难度重构"
    },
    "pi": {
      "avoid": "直接编写生产代码"
    },
    "deepseek-harness": {
      "enabled": true
    }
  }
}
```

如果配置文件写错（JSON 语法错误或字段类型不合法），控制器会在 stderr 打印告警并自动回退到默认配置，不会覆盖你的原始文件。

---

## 3. 安装器选项、按宿主安装与多客户端复用

`scripts/install.mjs` 支持的全部选项：

| 选项 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--link` | 使用软链模式安装 | 关闭（默认复制） |
| `--force` | 允许覆盖已存在的技能/插件目录或异源软链，但绝不重置已有用户 Agent 配置 | 关闭 |
| `--config-path=<path>` | 自定义 Agent 配置路径（优先于 `REX_SUPERAGENT_CONFIG`，支持 `~/`） | `$REX_SUPERAGENT_CONFIG` 或 `~/.rex-superagent/agents.json` |
| `--reset-config` | 显式将 Agent 配置重置为默认模板（仅在安装包含 skill 时生效） | 关闭 |
| `--uninstall` | 卸载目标路径下的技能和/或插件（不会删除用户 `~/.rex-superagent/agents.json`） | 关闭 |
| `--only=skill` / `--only=ui` | 仅安装或卸载技能或 UI 插件 | 两个都处理 |
| `--host=antigravity\|opencode\|dsh\|all` | 选择要处理的 UI 宿主；`dsh` 只同步 DSH 插件资源并输出安装指引，不修改 DSH profile；`all` 包含三个宿主（DSH 同样只同步资源） | `all` |
| `--skills-dir=<path>` | 自定义技能安装的父目录（支持 `~/`） | `~/.agents/skills` |
| `--plugin-dir=<path>` | 自定义 Antigravity 插件安装的父目录（支持 `~/`） | `~/.gemini/config/plugins` |
| `--opencode-plugin-dir=<path>` | 自定义 OpenCode 插件安装的父目录（支持 `~/`） | `~/.config/opencode/plugins` |
| `--dry-run` | 仅打印计划执行的操作，不修改磁盘 | 关闭 |
| `--help` / `-h` | 查看命令行帮助 | — |

常用组合示例：

```sh
# 先预览计划操作，不改磁盘
node ./scripts/install.mjs --dry-run

# 仅更新 OpenCode Desktop 插件或 Antigravity 插件
node ./scripts/install.mjs --only=ui --host=opencode --force
node ./scripts/install.mjs --only=ui --host=antigravity --force

# 仅同步 DSH 插件资源并输出指引（随后在 DSH Desktop Plugins > Add plugin 安装）
node ./scripts/install.mjs --only=ui --host=dsh

# 只安装技能到指定目录，并将配置初始化到自定义路径
node ./scripts/install.mjs --only=skill --skills-dir=~/custom-skills --config-path=~/custom-agents.json --force

# 卸载默认位置的技能和 Antigravity / OpenCode 宿主插件（DSH 插件在 DSH Plugins 页面移除）
pnpm uninstall:local

# 仅卸载 UI 插件（或仅卸载其中某个宿主）
node ./scripts/install.mjs --uninstall --only=ui
node ./scripts/install.mjs --uninstall --only=ui --host=opencode
```

### 在 OpenCode / Claude Code / Codex 中复用技能目录

默认安装路径 `~/.agents/skills/rex-superagent` 遵循通用的 `~/.agents/skills/` 约定。如果你的客户端从各自的技能目录读取技能，有两种接入方式：

1. 直接指定 `--skills-dir` 安装（可配合 `--link`）：

```sh
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.claude/skills
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.codex/skills
```

2. 已经安装到 `~/.agents/skills/rex-superagent` 后，用软链复用到其他客户端目录，避免多份副本不同步：

```sh
mkdir -p ~/.claude/skills ~/.codex/skills ~/.config/opencode/skills
ln -s ~/.agents/skills/rex-superagent ~/.claude/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.codex/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.config/opencode/skills/rex-superagent
```

如果你的技能实际安装位置不在 `~/.agents/skills/rex-superagent`，记得同步配置 `REX_SUBAGENT_CTL` 环境变量，让 `rex-superagent-board` 后端能找到正确的 `subagent_ctl.py`。

---

## 4. 环境变量参考

| 环境变量 | 读取方 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `REX_BIN` | `subagent_ctl.py`、`backend.mjs`、`test_ghostty_e2e.mjs` | 按 `PATH` 及平台默认路径自动探测 | 显式指定 `rex` CLI 可执行文件路径（支持 `~/`）。若指向不可执行路径将报错 |
| `REX_UNIX_SOCKET` | `rex_rpc.mjs` | 按 `$REX_RUNTIME_DIR/server.sock`、macOS `~/Library/Application Support/rex/server.sock`、Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock` 依次探测 | Rex Server Unix Socket 路径，用于 WebSocket RPC 与实时终端流。设为 `""` 可禁用 Socket RPC 并回退到 CLI 抓取 |
| `REX_RUNTIME_DIR` | `rex_rpc.mjs` | 未设置 | 自定义运行时目录；优先探测 `$REX_RUNTIME_DIR/server.sock` |
| `REX_SUBAGENT_CTL` | `backend.mjs` | `~/.agents/skills/rex-superagent/scripts/subagent_ctl.py` | 看板执行 `inspect` 与 `/api/action`（`approve` / `send` / `interrupt` / `close`）时调用的控制器路径 |
| `REX_SUPERAGENT_CONFIG` | `subagent_ctl.py`、`install.mjs` | `~/.rex-superagent/agents.json` | 用户自定义 Agent 集群配置路径（支持 `~/`；在 `install.mjs` 中低于 `--config-path`） |
| `REX_SUPERAGENT_REGISTRY` | `subagent_ctl.py`、`backend.mjs` | `~/.local/state/rex-superagent/registry.json` | 技能与 UI 共享的受控任务状态注册表路径（记录 `conversation_id`、`done_file`、`task_summary` 等） |
| `REX_SUPERAGENT_CONVERSATION_ID` | `subagent_ctl.py`、`backend.mjs`、`ui-opencode` | 未设置 | 通用会话 ID（环境变量最高优先级）。OpenCode 插件的 shell hook（`create.before`）会自动从 `OPENCODE_SESSION_ID` 注入该变量 |
| `DSH_SESSION_ID` | `subagent_ctl.py`、`ui-dsh` | 未设置 | 由 DeepSeek Harness 自动注入当前 DSH 会话 ID；`subagent_ctl.py` 在 `REX_SUPERAGENT_CONVERSATION_ID` 之后、`ANTIGRAVITY_CONVERSATION_ID` 之前读取它，用于把子代理绑定到当前 DSH 会话并推导宿主主题提示 |
| `ANTIGRAVITY_CONVERSATION_ID` | `subagent_ctl.py`、`backend.mjs` | 未设置 | Antigravity 当前对话 ID（未设 `REX_SUPERAGENT_CONVERSATION_ID` 时使用） |
| `OPENCODE_SESSION_ID` | `subagent_ctl.py`、`backend.mjs`、`ui-opencode` | 未设置 | OpenCode 当前会话 ID 回退值 |
| `DSH_REX_BOARD_URL` | shell 中的工具/脚本 | 未设置 | 只在 DSH 插件激活且看板服务已启动时由 Host 的 `shellEnv` 注入；内容是绑定调用方 DSH 会话、带随机 token 与语言的看板直链，可用于一次性分享给用户 |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | `rex_board/main.mjs` | 未设置 | 由 Antigravity 宿主注入。存在时以 `sidecar_sdk` 模式启动；未设置时必须传 `--standalone-port=<port>` |
| `REX_E2E_SESSION` | `test_ghostty_e2e.mjs` | E2E 必填 | E2E 测试使用的真实 Rex 会话 ID（格式 `session:<uuid>`） |
| `REX_E2E_BLOCK_ID` | `test_ghostty_e2e.mjs` | E2E 必填 | E2E 中作为只读对照的真实 Rex block ID（格式 `block:<uuid>`） |
| `REX_E2E_OTHER_BLOCK_ID` | `test_ghostty_e2e.mjs` | E2E 必填 | E2E 中另一个受保护的 block ID，确保临时测试块不与现有块冲突 |
| `PLAYWRIGHT_CORE_PATH` | `test_ghostty_e2e.mjs` | E2E 必填 | 本机 `playwright-core/index.mjs` 路径，用于启动无头 Chromium |
| `REX_E2E_CHROME` | `test_ghostty_e2e.mjs` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | E2E 使用的 Chrome 浏览器可执行文件路径（可选） |
| `REX_E2E_SDK_PRELOAD` | `test_ghostty_e2e.mjs` | `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js` | E2E 验证挂载路径 `/mount/full` 时加载的宿主 `preload.js` 路径（可选） |

另外，在 Rex 终端内部运行时，Rex 会自动注入 `REX_BLOCK`；`subagent_ctl.py` 会读取它定位当前会话并在 `list` / `stop --all` 时排除自身。

---

## 5. 验证部署

### 5.1 运行全部工作区测试

```sh
pnpm test
```

该命令会依次运行 5 个包的校验与测试：

- `packages/rex-superagent-skill`：`python3 -m py_compile`、`--help` 校验，以及 `tests/test_subagent_ctl.py` 的 16 个 `unittest` 用例。
- `packages/rex-superagent-board`：`sync-vendor`、`tests/test_server.mjs` 的 12 组服务端测试，以及 `tests/test_board_ui.mjs` 的 12 项前端测试。
- `packages/rex-superagent-ui-antigravity`：`sync-vendor` 与 `tests/test_server.mjs` 的 11 组测试（本机存在 `sidecar_sdk` 时自动执行 SDK 集成挂载测试）。
- `packages/rex-superagent-ui-opencode`：`scripts/build.mjs` 与 `tests/test_plugin.mjs` 的 6 组插件测试（构建产物、服务端/RPC Hook、GUI main/window 沙箱、桌面会话同步生命周期、宿主语言联动与内存看板路由）。
- `packages/rex-superagent-ui-dsh`：`sync-vendor` 与 `tests/test_plugin.mjs` 的 6 组插件测试（manifest/icon/locale、Host 清洗与看板 URL、summary/sync 路由、token 保护看板服务、Host apply 生命周期、Client 注册、侧栏标签类型与引导入口、打开侧栏看板标签）。

### 5.2 检查已安装技能脚本与 Agent 配置

```sh
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py --help
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py agents
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py list --json
```

### 5.3 独立 HTTP 试跑与健康检查

可以不用打开 Antigravity，直接从已安装插件目录（或仓库内 `pnpm dev:ui`）试跑 Sidecar：

```sh
node ~/.gemini/config/plugins/rex-superagent-ui/sidecars/rex_board/main.mjs --standalone-port=4319
```

在另一个终端验证健康接口与静态产物：

```sh
curl -s http://127.0.0.1:4319/api/health
# 预期返回：{"ok":true,"version":"0.1.0","rexAvailable":true,"conversationId":""}

curl -I http://127.0.0.1:4319/vendor/ghostty-vt.wasm
# 预期返回 HTTP/1.1 200 OK 且 Content-Type: application/wasm
```

随后可在浏览器打开 `http://127.0.0.1:4319/` 或 `http://127.0.0.1:4319/full` 查看界面。

### 5.4 浏览器 E2E 测试（按需）

`packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs` 需要真实运行的 Rex 会话与本机 Playwright，用来验证 `ghostty-web` WASM 加载、实时 VT 流、字号/主题联动、IME 输入、括号粘贴、滚轮回看与备用屏幕鼠标跟踪：

```sh
REX_E2E_SESSION=session:<uuid> \
REX_E2E_BLOCK_ID=block:<uuid> \
REX_E2E_OTHER_BLOCK_ID=block:<uuid> \
PLAYWRIGHT_CORE_PATH=/path/to/playwright-core/index.mjs \
node packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs
```

### 5.5 在 DSH Desktop 中验证插件

插件安装并激活后，在 DSH 会话内可以执行：

```sh
# 确认 shell 环境变量已绑定当前会话（输出带随机端口与 token 的看板直链）
printf '%s\n' "$DSH_REX_BOARD_URL"

# 通过 DSH 同源路由查看当前会话的子代理摘要
curl -s "http://127.0.0.1:<DSH 端口>/rex-superagent/summary?conversationId=$DSH_SESSION_ID"
```

界面侧需要手动确认：DSH **Plugins** 页面中插件的标题、描述、图标与详情（README 回退）；当前会话通过 `subagent_ctl.py spawn --detached ...` 创建受控子代理后，输入框下方状态胶囊出现且计数正确；点击右侧栏引导页卡片、状态胶囊、执行 `/rex-board` 或按快捷键后，看板在右侧栏独立标签页中打开并正常加载终端；切换 DSH 深浅色或语言后看板在一个同步周期内跟随。自动化测试覆盖了 Host/Client 注册与路由，但真实 DSH 界面中的可视化验证需要手动完成。

---

## 6. 常见排障

### 1. 报错 `Unable to locate the rex CLI` 或 `/api/health` 返回 `rexAvailable: false`

- 确认已安装并启动过 Rex 应用（macOS 下 Rex Server 会在 `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/` 释放 CLI）。
- 注意不要把 `REX_BIN` 指向 `/Applications/Rex.app/Contents/MacOS/Rex`，那是桌面 GUI 程序而非 CLI。
- 找到真实的 `rex` 二进制后，设置 `REX_BIN=/path/to/rex` 或将其软链到 `~/.local/bin/rex`。

### 2. Unix Socket 无法连接（终端退化为定时抓取）

- 确认对应平台的默认 Socket 是否存在且为 socket 文件（Linux 可查 `systemctl --user status rex.socket`）：
  - macOS：`~/Library/Application Support/rex/server.sock`
  - Linux：`${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/rex/server.sock` 或 `/run/rex/server.sock`（若设置了 `REX_RUNTIME_DIR`，则为 `$REX_RUNTIME_DIR/server.sock`）
- 如果在沙箱化命令环境中运行 `subagent_ctl.py` 无法访问本地 socket，需在放行沙箱权限后执行。
- 如果 Rex Server 使用了自定义 socket 路径，通过 `REX_UNIX_SOCKET=/path/to/server.sock` 指定；临时设 `REX_UNIX_SOCKET=""` 可验证是否能退回 CLI 抓取模式。

### 3. 执行 `temp-dir` 或 `--auto-done` 报错 `No gitignored temp directory found`

- 在 Git 仓库中，`subagent_ctl.py` 按 `.tmp` > `.temp` > `logs` > `tmp` > `temp` 顺序用 `git check-ignore` 检查，5 个目录全都未被忽略时会主动失败，避免在用户仓库留下未跟踪文件。
- 解决方法：在目标仓库的 `.gitignore` 中加入 `.tmp/`（或其中任意一个候选目录），或者调用 `spawn` / `send` 时显式传入 `--done-file /path/to/file`。

### 4. `install:local` / `install:link` 报错目标已存在

- 安装器默认拒绝覆盖非空目录或异源软链，防止误删手工改动。
- 可先用 `node ./scripts/install.mjs --dry-run` 预览，确认后追加 `--force`（例如 `pnpm install:local -- --force`）。

### 5. 独立模式端口冲突或无参数启动报错

- 不带 `--standalone-port` 且未设置 `ANTIGRAVITY_SIDECAR_WEB_PORT` 时，`main.mjs` 会直接退出并提示需要运行在 Antigravity 内或传入 `--standalone-port=<port>`。
- 端口被占用时可传入 `--standalone-port=0` 自动分配空闲端口：

```sh
node packages/rex-superagent-ui-antigravity/sidecars/rex_board/main.mjs --standalone-port=0
```

### 6. UI 提示 `ghostty-web` 资源 404 或构建产物缺失

- 先在仓库根目录运行 `pnpm install && pnpm build`，确保 `sync-vendor.mjs` 已复制 `ghostty-web.umd.cjs` 和 `ghostty-vt.wasm` 到 `web/vendor/`，并生成 OpenCode 插件 `dist/` 产物。

### 7. DSH 插件不出现或状态胶囊不显示

- 确认 DSH 版本满足 `^0.3.0-rc.2`，并在 DSH **Plugins** 页面确认 `rex-superagent-ui` 行处于启用状态；修改源码或 vendor 后切换该行开关（或重启 DSH）让插件重新编排。
- 状态胶囊仅在当前会话存在受控子代理时显示；没有子代理时隐藏是预期行为。可先用 `subagent_ctl.py list --json` 确认 registry 中是否存在 `conversation_id` 等于当前 `$DSH_SESSION_ID` 的记录。
- 如果看板服务启动失败，检查 DSH 日志中的 `[rex-superagent-ui] Rex Subagents board server unavailable` 警告；常见原因是缺少 `vendor/`（重新运行 `sync-vendor.mjs`）或端口绑定被拦截。

### 8. DSH 看板页面返回 403 或 API 返回 401

- 看板每次插件激活都会生成新的随机 token，旧直链会失效；请从状态胶囊、`/rex-board`、快捷键或当前 shell 的 `$DSH_REX_BOARD_URL` 重新打开。
- 页面必须带 `?token=<hex48>`，API 请求必须带 `x-rex-board-token` 请求头；页面自带的 `app.js` 会自动补头，手动 `curl` 时需要显式加上。

### 9. OpenCode 更新插件后仍表现得像旧版本

- `packages/rex-superagent-ui-opencode` 会把看板前端资源（`web/app.js` 等）内嵌打包进 `server.js`；后台 `opencode-cli serve --service` 进程可能缓存已加载的模块，仅禁用/启用插件不一定重新读取磁盘上的新产物。
- 执行 `opencode service restart`，再在 OpenCode 桌面端重新打开或重载一次 **Rex Subagents** 面板即可加载新构建。（重启会短暂断开挂在该后台服务上的会话。）
