# @bigmogician/rex-superagent-ui-antigravity

Antigravity 专用插件包，为 `rex-superagent` 编排的 CLI Subagent 提供实时任务面板和可交互的 Rex 终端视图。

> 目录名说明：仓库内目录已特化为 `packages/rex-superagent-ui-antigravity`（包名 `@bigmogician/rex-superagent-ui-antigravity`），以明确仅面向 Antigravity 宿主；安装到本机 `~/.gemini/config/plugins/` 下时仍保持 `rex-superagent-ui` 目录名，因为 `plugin.json` 的 `name` 与 `sidecar://rex-superagent-ui/rex_board/` 路由都依赖这个名称。

## 包结构与插件清单

```text
packages/rex-superagent-ui-antigravity/
├── package.json                    # 依赖 ghostty-web ^0.4.0 及 build / dev / test 脚本
├── plugin.json                     # Antigravity 插件元信息（name: rex-superagent-ui）与推荐提示词
├── assets/logo.svg                 # 插件图标
├── rules/AGENTS.md                 # 默认后台启动与直达胶囊引导规则
├── scripts/
│   └── sync-vendor.mjs             # 同步 ghostty-web 产物到 web/vendor/
├── sidecars/rex_board/
│   ├── sidecar.json                # Sidecar 启动方式与双视图入口配置
│   ├── package.json                # sidecar ESM 标记（type: module）
│   ├── main.mjs                    # 后端服务（Sidecar SDK 模式 + 独立 HTTP 模式）
│   ├── rex_rpc.mjs                 # Rex Unix Socket WebSocket RPC 与实时终端流
│   └── web/
│       ├── index.html              # 前端面板页面
│       ├── styles.css              # 界面样式
│       ├── app.js                  # 面板轮询、ghostty-web 终端与设置面板逻辑
│       └── vendor/                 # 构建产物目录（gitignored）：ghostty-web.umd.cjs + ghostty-vt.wasm
├── tests/
│   ├── test_server.mjs             # 后端单测与 SDK 集成测试（10 组测试）
│   └── test_ghostty_e2e.mjs        # 真实 Rex + Playwright 浏览器 E2E 测试
└── README.md
```

- `plugin.json` 注册了插件名 `rex-superagent-ui`、显示名 `Rex Subagents`、图标 `assets/logo.svg` 以及 3 条快捷提示词（`suggestedPrompts`）。
- `rules/AGENTS.md` 约定：启用本插件时，主代理调用 `subagent_ctl.py spawn` 默认传 `--detached` 作为后台块运行（不在 Rex 桌面窗口开 Tab/分屏，除非用户明确要求），启动或恢复受管子代理后在当前对话中输出一次直达链接 `[Rex Subagents](sidecar://rex-superagent-ui/rex_board/)`，同时保持以 `subagent_ctl.py`（`--auto-done` + 后台 `watch`）作为完成判定依据。

## Sidecar 双视图与双运行模式

### 双界面视图（`sidecars/rex_board/sidecar.json`）

`rex_board` 启动命令为 `node main.mjs`，`restart_policy` 为 `always`，暴露两个入口：

- 辅助小窗（`SIDECAR_UI_ENTRYPOINT_AUX_PANE`）：路径 `/`
- 侧边栏（`SIDECAR_UI_ENTRYPOINT_SIDEBAR`）：路径 `/full`

界面支持按「当前对话（`conv`）」、「受管（`managed`）」、「全部（`all`）」切换范围，点击任务卡片即可在右侧 `ghostty-web` Canvas 终端中直接输入、粘贴、滚屏和发送控制键；顶部设置面板支持基于宿主 CSS 变量做 `fontSize` 与 `lineHeight` 相对偏移微调。

### 双运行模式（`sidecars/rex_board/main.mjs`）

1. Antigravity Sidecar SDK 模式：检测到环境变量 `ANTIGRAVITY_SIDECAR_WEB_PORT` 时，动态导入宿主提供的 `sidecar_sdk`（`SidecarApp`、`Response`），注册页面、静态资源与 API 路由，并从 `app.config?.conversationId` 或 `ANTIGRAVITY_CONVERSATION_ID` 读取当前对话 ID。
2. 独立 HTTP 模式：传入 `--standalone-port=<port>` 启动原生 Node `http.createServer`，仅监听 `127.0.0.1`（`0` 表示自动分配空闲端口）。包内 `pnpm --filter @bigmogician/rex-superagent-ui-antigravity dev`（或根命令 `pnpm dev:ui`）默认使用 `4319` 端口。

### 与 Rex 的通信方式

- 优先通过 `rex_rpc.mjs` 直连 Rex Server 的 Unix Domain Socket：未设置 `REX_UNIX_SOCKET` 时，依次探测 `$REX_RUNTIME_DIR/server.sock`、macOS `~/Library/Application Support/rex/server.sock`、Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock`（可通过 `REX_UNIX_SOCKET` 显式覆盖或设为空字符串禁用）。控制通道走 `/api/control`（子协议 `rex.control.v1`），实时终端数据走 `data.connect` 签发 ticket 后的 `/api/data`（子协议 `rex.data.terminal.v1`），空闲流 25 秒自动回收，单流缓冲上限 512 KB。
- Socket 不可用时，自动回退到调用 `rex` CLI（探测规则与 `subagent_ctl.py` 一致，支持 `REX_BIN` 覆盖）。
- 发现与状态检查采用 3 秒 TTL 缓存（开启 `staleWhileRevalidate`）和最大并发 4 的子进程队列；当 `subagent_ctl.py`（默认路径可用 `REX_SUBAGENT_CTL` 覆盖）不可用时，自动退化为直接调用 `rex block call process/title` 和 `rex capture`。

## 后端 HTTP API 汇总

除页面与静态资源外，所有 `/api/*` 响应均附带 `X-Content-Type-Options: nosniff` 与 `Cache-Control: no-store`。

| 方法与路径 | 参数 / 请求体 | 作用与行为 |
| :--- | :--- | :--- |
| `GET /`、`GET /full` | 无 | 返回前端入口 `web/index.html`（未安装页面时返回占位 HTML） |
| `GET /preload.js` | 无 | 独立模式返回空 JS；Sidecar SDK 模式由宿主注入主题与会话桥接脚本 |
| `GET /styles.css`、`/app.js`、`/vendor/ghostty-web.umd.cjs`、`/vendor/ghostty-vt.wasm` | 无 | 提供前端静态文件与 Ghostty WASM 二进制（`application/wasm`） |
| `GET /api/health` | 无 | 返回 `{ ok, rexAvailable, conversationId }` |
| `GET /api/board` | Query: `scope=conv\|managed\|all`（默认 `conv`）、`etag`、`conversationId` | 合并 `registry.json` 与 Rex 实时块列表，按创建时间（支持 UUIDv7 与混合时间戳）倒序返回任务与各视图计数；支持 `If-None-Match`（返回 `304`）和 `?etag=`（返回 `{ unchanged: true, etag }`） |
| `GET /api/capture` | Query: `blockId`（必填）、`sessionId`、`mode=vt\|html`（默认 HTML） | 抓取终端快照及 `cols`/`rows`/`owner`。`mode=vt` 返回带光标/样式/模式的原始 VT（最多 1200 行 / 256 KB）；HTML 模式经标签与行内样式白名单清洗，上限 600 行 / 256 KB，同时附带纯文本 |
| `GET /api/stream` | Query: `blockId`（必填）、`sessionId`、`seq`、`waitMs` | 基于 Rex Unix Socket 的增量 VT 长轮询接口；首帧或序列号落后时返回 `reset: true` 与全量 VT 快照；RPC 不可用时返回 `{ ok: true, supported: false }` 触发前端降级轮询 `capture` |
| `POST /api/input` | JSON: `{ blockId, sessionId?, data }` | 向目标块 PTY 直接写入输入（`data` 非空，上限 64 KB），同时刷新该块缓存 |
| `POST /api/resize` | JSON: `{ blockId, sessionId?, columns (10-500), rows (4-200), cellWidthPx?, cellHeightPx?, theme? }` | 调整终端尺寸；若块当前无外部 `owner`（如 detached 块）且传入合法 `theme`（`scheme` + 6 位十六进制颜色），同步调用 `set_theme` |
| `POST /api/action` | JSON: `{ action: "approve"\|"send"\|"interrupt"\|"close", blockId, sessionId?, task? }` | 参数校验后调用 `subagent_ctl.py` 执行对应控制操作（`send` 时 `task` 非空且上限 128 KB），执行后清空发现缓存 |

## `sync-vendor` 机制

前端渲染依赖 `ghostty-web` 包里的两个产物：`ghostty-web.umd.cjs` 和 `ghostty-vt.wasm`。

```sh
# 单独同步 vendor 产物
pnpm --filter @bigmogician/rex-superagent-ui-antigravity build
# 等价于
node packages/rex-superagent-ui-antigravity/scripts/sync-vendor.mjs
```

- `sync-vendor.mjs` 会通过 `require.resolve('ghostty-web/package.json')`（或包入口）定位 `dist/` 目录，将两个文件复制到 `sidecars/rex_board/web/vendor/`。
- `web/vendor/` 被 `.gitignore` 忽略，不提交到 Git；在 `pnpm build`、`pnpm install:local` 和 `pnpm install:link` 时都会自动执行同步。
- 运行时 `main.mjs` 的 `resolveGhosttyDir()` 优先读取 `web/vendor/`；只有在本地开发未跑 `build` 时才回退解析 `node_modules` 中的 `ghostty-web`，因此复制部署后的插件不依赖 `node_modules`。

## 测试运行方式

### 1. 单元测试与 Sidecar 集成测试

```sh
# 在仓库根目录
pnpm --filter @bigmogician/rex-superagent-ui-antigravity test

# 或直接运行测试文件
node packages/rex-superagent-ui-antigravity/tests/test_server.mjs
```

`test_server.mjs` 共 10 组测试，不依赖真实运行的 Rex，内置了 Fake Rex CLI 与 Mock RPC，覆盖：

- `sanitizeTerminalHtml` 白名单、实体解码与 XSS 载荷过滤
- `resolveRexBin` 校验、空态面板与 `ETag` / `304` 逻辑
- Mock 注册表/发现、视图范围、完成状态、并发上限（4）、缓存 TTL 与 ETag 刷新
- `/api/health` 与 `/api/board` 每次请求读取当前对话 ID
- 控制器不可用时的进程探测降级与元数据保留
- `/api/capture` 目标校验、清洗、行数/字节截断与纯文本回退
- `/api/action` 参数安全、请求体/方法校验与上游失败处理
- UUIDv7 与混合时间戳的任务倒序排序
- 独立子进程 CLI 启动、发现 Mock Rex、抓取与干净退出
- 若本机存在 `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/register_loader.js`，额外执行 `sidecar_sdk` 挂载测试（不存在时自动 `SKIP`）

### 2. Ghostty 浏览器 E2E 测试

需要真实 Rex 会话、Chrome 浏览器以及本机 `playwright-core`：

```sh
REX_E2E_SESSION=session:<uuid> \
REX_E2E_BLOCK_ID=block:<uuid> \
REX_E2E_OTHER_BLOCK_ID=block:<uuid> \
PLAYWRIGHT_CORE_PATH=/path/to/playwright-core/index.mjs \
node packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs
```

可选环境变量：`REX_BIN`、`REX_E2E_CHROME`、`REX_E2E_SDK_PRELOAD`。测试会临时新建一个 detached shell 块执行流式输出、字号/主题响应、IME 输入、剪贴板粘贴、滚轮回看与备用屏幕鼠标跟踪断言，结束时自动关闭临时块，不对 `REX_E2E_BLOCK_ID` 写入数据。
