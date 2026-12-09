# 安装与部署指南

本文档覆盖 `rex-superagent` 技能包与 Antigravity 专用插件包（仓库目录 `packages/rex-superagent-ui-antigravity`，本机安装为 `rex-superagent-ui`）的完整部署流程，包括环境检查、复制部署与软链开发的区别、Agent 外置配置初始化、自定义安装路径、环境变量参考以及常见故障排查。

## 1. 前置环境检查

执行安装前，先确认本机具备以下工具并满足最低版本要求：

```sh
# 检查 Node.js（要求 >= 20.0.0）
node -v

# 检查 pnpm（要求 >= 9.0.0）
pnpm -v

# 检查 Python 3（要求 >= 3.7，仅使用标准库）
python3 --version

# 检查 Rex CLI 是否可用（macOS 也可查 RexServer 目录，Linux 通常位于 PATH /usr/bin 或 ~/.local/bin）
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

## 2. 两种安装模式对比

根目录的 `scripts/install.mjs` 负责同时处理技能、Agent 配置初始化和 UI 插件安装。安装包含插件时，无论复制还是软链模式，脚本都会先调用 `packages/rex-superagent-ui-antigravity/scripts/sync-vendor.mjs` 同步 `ghostty-web` 的静态产物。

| 对比项 | 复制部署（`pnpm install:local`） | 软链开发部署（`pnpm install:link`） |
| :--- | :--- | :--- |
| 实际执行命令 | `node ./scripts/install.mjs` | `node ./scripts/install.mjs --link` |
| 适用场景 | 日常稳定使用、正式部署 | 在仓库内修改技能规则、Python 脚本或 Sidecar 前后端代码 |
| 技能安装行为 | 复制 `SKILL.md`、`scripts/subagent_ctl.py`（赋 `0755` 权限）与 `config/agents.default.json` | 创建软链指向 `packages/rex-superagent-skill` |
| Agent 配置行为 | 安装包含 skill 时自动执行 `init-config` 初始化 `~/.rex-superagent/agents.json`；文件已存在则跳过保留 | 同复制模式；已有配置不受 `--force` 影响 |
| 插件安装行为 | 复制 `plugin.json`、`assets`、`rules`、`sidecars`（含已同步的 `web/vendor/`）到 `~/.gemini/config/plugins/rex-superagent-ui`，自动排除 `node_modules`、`tests`、`.tmp`、`.temp`、`.git`、`.DS_Store`、`package-lock.json` | 创建软链 `~/.gemini/config/plugins/rex-superagent-ui` 指向 `packages/rex-superagent-ui-antigravity` |
| 更新方式 | 仓库改代码后需重新运行并加 `--force` 覆盖（不覆盖用户 Agent 配置） | 改代码即时生效（若升级了 `ghostty-web` 版本需重跑 `pnpm build`） |
| 对仓库的依赖 | 部署后完全独立，删除或移动本仓库不影响运行 | 依赖仓库路径保持不变 |

### 标准复制部署（推荐日常使用）

```sh
pnpm install:local
```

默认安装位置：

- 技能：`~/.agents/skills/rex-superagent`
- 插件：`~/.gemini/config/plugins/rex-superagent-ui`（仓库源目录为 `packages/rex-superagent-ui-antigravity`，本机必须保留 `rex-superagent-ui` 目录名，因为 `plugin.json` 的 `name` 与 `sidecar://rex-superagent-ui/rex_board/` 路由依赖此名）
- Agent 配置：`~/.rex-superagent/agents.json`（首次自动从 `config/agents.default.json` 初始化；可通过 `REX_SUPERAGENT_CONFIG` 或 `--config-path` 覆写路径）

为什么插件部署后不依赖仓库的 `node_modules`？

- `rex_board` 后端只用 Node.js 内置模块（`node:http`、`node:crypto`、`node:fs` 等）以及 Antigravity 宿主自带的 `sidecar_sdk`，没有第三方服务端 npm 依赖。
- 唯一的外部依赖是浏览器端使用的 `ghostty-web`。`install.mjs` 在复制前先执行 `sync-vendor`，把 `ghostty-web.umd.cjs` 和 `ghostty-vt.wasm` 拷贝进 `sidecars/rex_board/web/vendor/`，随后一起复制到插件目录。`main.mjs` 的 `resolveGhosttyDir()` 会优先直接读取 `web/vendor/`，运行时完全不需要 `node_modules`。

### 开发软链部署（适合本地改代码）

```sh
pnpm install:link
```

脚本会先同步 `packages/rex-superagent-ui-antigravity/sidecars/rex_board/web/vendor/`，再在目标位置创建目录软链指向仓库中的包目录（其中插件软链名仍为 `rex-superagent-ui`，指向 `packages/rex-superagent-ui-antigravity`）。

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

### 自定义 Agent 分工与模型配置

`SKILL.md` 已改为配置驱动，主代理派发前以 `subagent_ctl.py agents --json` 为准。直接编辑 `~/.rex-superagent/agents.json` 即可按 Agent 维度做字段级覆盖（未写的字段自动继承技能内置的 `config/agents.default.json`）：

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

## 3. 自定义路径、局部安装与多客户端兼容

`scripts/install.mjs` 支持的全部选项：

| 选项 | 说明 | 默认值 |
| :--- | :--- | :--- |
| `--link` | 使用软链模式安装 | 关闭（默认复制） |
| `--force` | 允许覆盖已存在的技能/插件目录或异源软链，但绝不重置已有用户 Agent 配置 | 关闭 |
| `--config-path=<path>` | 自定义 Agent 配置路径（优先于 `REX_SUPERAGENT_CONFIG`，支持 `~/`） | `$REX_SUPERAGENT_CONFIG` 或 `~/.rex-superagent/agents.json` |
| `--reset-config` | 显式将 Agent 配置重置为默认模板（仅在安装包含 skill 时生效） | 关闭 |
| `--uninstall` | 卸载目标路径下的技能和/或插件（不会删除用户 `~/.rex-superagent/agents.json`） | 关闭 |
| `--only=skill` / `--only=ui` | 仅安装或卸载其中一个包（也支持空格分隔 `--only skill`） | 两个都处理 |
| `--skills-dir=<path>` | 自定义技能安装的父目录（支持 `~/`） | `~/.agents/skills` |
| `--plugin-dir=<path>` | 自定义插件安装的父目录（支持 `~/`） | `~/.gemini/config/plugins` |
| `--dry-run` | 仅打印计划执行的操作，不修改磁盘 | 关闭 |
| `--help` / `-h` | 查看命令行帮助 | - |

常用组合示例：

```sh
# 先预览计划操作，不改磁盘
node ./scripts/install.mjs --dry-run

# 只更新 UI 插件并覆盖已有目录
node ./scripts/install.mjs --only=ui --force

# 只安装技能到指定目录，并将配置初始化到自定义路径
node ./scripts/install.mjs --only=skill --skills-dir=~/custom-skills --config-path=~/custom-agents.json --force

# 卸载默认位置的技能和插件
pnpm uninstall:local
# 仅卸载 UI 插件
node ./scripts/install.mjs --uninstall --only=ui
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
# 示例：为 Claude Code / Codex / OpenCode 建立指向同一技能目录的软链
mkdir -p ~/.claude/skills ~/.codex/skills ~/.config/opencode/skills
ln -s ~/.agents/skills/rex-superagent ~/.claude/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.codex/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.config/opencode/skills/rex-superagent
```

如果你的技能实际安装位置不在 `~/.agents/skills/rex-superagent`，记得同步配置 `REX_SUBAGENT_CTL` 环境变量，让 `rex_board` 后端能找到正确的 `subagent_ctl.py`。

## 4. 环境变量参考

| 环境变量 | 读取方 | 默认值 | 说明 |
| :--- | :--- | :--- | :--- |
| `REX_BIN` | `subagent_ctl.py`、`rex_board/main.mjs`、`test_ghostty_e2e.mjs` | 按 `PATH` 及标准 `RexServer` 路径自动探测 | 显式指定 `rex` CLI 可执行文件路径（支持 `~/`）。若指向不可执行路径，控制器会直接报错，`rex_board` 会标记 `rexAvailable: false` |
| `REX_UNIX_SOCKET` | `rex_board/rex_rpc.mjs` | 按 `$REX_RUNTIME_DIR/server.sock`、macOS `~/Library/Application Support/rex/server.sock`、Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock` 依次探测 | Rex Server Unix Socket 路径，用于直连 WebSocket RPC 与实时终端流。显式设为空字符串 `REX_UNIX_SOCKET=""` 可禁用 Socket RPC，强制回退到 `rex` CLI |
| `REX_SUBAGENT_CTL` | `rex_board/main.mjs` | `~/.agents/skills/rex-superagent/scripts/subagent_ctl.py` | Sidecar 执行 `inspect` 和 `/api/action`（approve/send/interrupt/close）时调用的控制器脚本路径 |
| `REX_SUPERAGENT_CONFIG` | `subagent_ctl.py`、`scripts/install.mjs` | `~/.rex-superagent/agents.json` | 用户自定义 Agent 路由与启动参数配置文件路径（支持 `~/`）。在安装器中优先级低于 `--config-path` |
| `REX_SUPERAGENT_REGISTRY` | `subagent_ctl.py`、`rex_board/main.mjs` | `~/.local/state/rex-superagent/registry.json` | 技能与 UI 共享的受管任务状态注册表路径（记录 `conversation_id`、`done_file`、`task_summary` 等元数据） |
| `ANTIGRAVITY_CONVERSATION_ID` | `subagent_ctl.py`、`rex_board/main.mjs` | 空字符串 | 当前对话 ID。`spawn`/`send` 未显式传 `--conv-id` 时自动读取并写入注册表；UI「当前对话」视图据此过滤任务 |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | `rex_board/main.mjs` | 未设置 | 由 Antigravity 宿主注入。存在时以 `sidecar_sdk` 模式启动；未设置时必须传 `--standalone-port=<port>` |
| `REX_E2E_SESSION` | `test_ghostty_e2e.mjs` | 无（必填） | E2E 测试使用的真实 Rex 会话 ID（格式 `session:<uuid>`） |
| `REX_E2E_BLOCK_ID` | `test_ghostty_e2e.mjs` | 无（必填） | E2E 中作为只读对照的真实 Rex block ID（格式 `block:<uuid>`，测试不会向其写入） |
| `REX_E2E_OTHER_BLOCK_ID` | `test_ghostty_e2e.mjs` | 无（必填） | E2E 中另一个受保护的 block ID，确保临时测试块不与现有块冲突 |
| `PLAYWRIGHT_CORE_PATH` | `test_ghostty_e2e.mjs` | 无（必填） | 本机 `playwright-core/index.mjs` 路径，用于启动无头 Chromium |
| `REX_E2E_CHROME` | `test_ghostty_e2e.mjs` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | E2E 使用的 Chrome 浏览器可执行文件路径（可选） |
| `REX_E2E_SDK_PRELOAD` | `test_ghostty_e2e.mjs` | `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js` | E2E 验证挂载路径 `/mount/full` 时加载的宿主 `preload.js` 路径（可选） |

另外，在 Rex 终端内部运行时，Rex 会自动注入 `REX_BLOCK`；`subagent_ctl.py` 会读取它定位当前会话并在 `list`/`stop --all` 时排除自身。

## 5. 验证部署

### 5.1 运行仓库单测与语法校验

```sh
pnpm test
```

该命令会依次执行：

- `packages/rex-superagent-skill`：`python3 -m py_compile scripts/subagent_ctl.py`、`--help` 退出码校验，以及 `python3 -m unittest tests/test_subagent_ctl.py`（10 个用例，覆盖默认配置与路径覆盖、字段级合并、受管前缀、模型与 yolo 覆盖、禁用放行、自定义 Agent、`spawn` 默认可见 Tab 与 `--detached`、`init-config` 保留/强制重置、非法与不可读配置回退）。
- `packages/rex-superagent-ui-antigravity`：`node ./tests/test_server.mjs`（10 组测试，覆盖 HTML 白名单清洗与 XSS 防护、Rex 校验与 ETag 缓存、Mock 发现/并发/缓存、当前对话读取、控制器降级、`/api/capture` 截断、`/api/action` 参数安全、UUIDv7 排序、独立 CLI 启动，以及本机存在 `sidecar_sdk` 时的 SDK 集成检查）。

### 5.2 检查已安装技能脚本与 Agent 配置

```sh
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py --help
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py agents --json
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py list --json
```

### 5.3 独立 HTTP 试跑与健康检查

可以不用打开 Antigravity，直接从已安装目录（或仓库内 `pnpm dev:ui`）试跑 Sidecar：

```sh
# 启动独立 HTTP 服务（使用已安装插件验证部署自包含性）
node ~/.gemini/config/plugins/rex-superagent-ui/sidecars/rex_board/main.mjs --standalone-port=4319
```

在另一个终端验证健康接口和静态产物：

```sh
curl -s http://127.0.0.1:4319/api/health
# 预期返回类似：{"ok":true,"rexAvailable":true,"conversationId":""}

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

测试过程中会在目标会话里创建一个临时 detached shell 块（`Cdx - Ghostty E2E Temp`）做交互验证，结束后自动关闭，不会向 `REX_E2E_BLOCK_ID` 对应的只读块写入任何内容。

## 6. 常见排障

### 1. 报错 `Unable to locate the rex CLI` 或 `/api/health` 返回 `rexAvailable: false`

- 确认已安装并启动过 Rex 应用（Rex Server 会在 `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/` 下释放 CLI）。
- 注意不要把 `REX_BIN` 指向 `/Applications/Rex.app/Contents/MacOS/Rex`，那是桌面 GUI 程序而非 CLI。
- 找到真实的 `rex` 二进制后，设置 `REX_BIN=/path/to/rex` 或将其软链到 `~/.local/bin/rex`。

### 2. Unix Socket 无法连接，终端退化为定时抓取而非实时流

- 确认对应平台的默认 Socket 是否存在且为 socket 文件（若 Rex Server 未运行，先启动 Rex 或检查 `systemctl --user status rex.socket`）：
  - macOS：`~/Library/Application Support/rex/server.sock`
  - Linux：`${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/rex/server.sock` 或 `/run/rex/server.sock`（若设置了 `REX_RUNTIME_DIR`，则为 `$REX_RUNTIME_DIR/server.sock`）
- 如果在沙箱化命令环境中运行 `subagent_ctl.py` 时无法访问本地 Rex socket，需要按技能提示在放行沙箱权限后执行。
- 如果你的 Rex Server 使用了自定义 socket 路径，通过 `REX_UNIX_SOCKET=/path/to/server.sock` 指定；如果怀疑是 RPC 协议问题，可临时设 `REX_UNIX_SOCKET=""` 验证是否能退回 CLI 抓取模式。

### 3. 执行 `temp-dir` 或 `--auto-done` 报错 `No gitignored temp directory found`

- 在 Git 仓库中，`subagent_ctl.py` 按 `.tmp` > `.temp` > `logs` > `tmp` > `temp` 顺序用 `git check-ignore` 检查，5 个目录全都未被忽略时会主动失败，避免在用户仓库留下未跟踪文件。
- 解决方法：在目标仓库的 `.gitignore` 中加入 `.tmp/`（或其中任意一个候选目录），或者在调用 `spawn`/`send` 时显式传入 `--done-file /path/to/file`。

### 4. `install:local` / `install:link` 报错目标已存在

- 安装器默认拒绝覆盖非空目录或异源软链，防止误删手工改动。
- 确认目标目录无需保留后，追加 `--force`：`pnpm install:local -- --force` 或 `pnpm install:link -- --force`。先用 `--dry-run` 可提前查看将被替换的路径。

### 5. 独立模式端口冲突或无参数启动报错

- 不带 `--standalone-port` 且未设置 `ANTIGRAVITY_SIDECAR_WEB_PORT` 时，`main.mjs` 会直接退出并提示需要运行在 Antigravity 内或传入 `--standalone-port=<port>`。
- 默认调试端口 `4319` 被占用时，直接指定其他端口或 `0`（自动分配空闲端口）：

```sh
node packages/rex-superagent-ui-antigravity/sidecars/rex_board/main.mjs --standalone-port=0
```

### 6. UI 提示 `ghostty-web` 资源 404 或安装时提示无法定位 `ghostty-web`

- 未执行 `pnpm install` 时，`sync-vendor.mjs` 找不到 `ghostty-web` 包；先在仓库根目录运行 `pnpm install`，再运行 `pnpm build`。
- 如果使用软链模式但忘了构建，确认 `packages/rex-superagent-ui-antigravity/sidecars/rex_board/web/vendor/` 下同时存在 `ghostty-web.umd.cjs` 和 `ghostty-vt.wasm`。
