# @bigmogician/rex-superagent-ui-dsh

[English](README.md) · **简体中文**

DeepSeek Harness（DSH）Desktop 插件包，为 `rex-superagent` 编排的 CLI Subagent 提供状态胶囊、`/rex-board` 命令、快捷键，以及在右侧栏独立标签页中打开的实时 Ghostty 终端看板。

## 包结构与插件清单

```text
packages/rex-superagent-ui-dsh/
├── package.json                    # DSH bundle manifest（engines.dsh ^0.3.0-rc.2；dsh.bundle.patch；dsh.client）
├── cordis.patch.yml                # 插入 Host 行 rex-superagent-ui
├── dist/                           # 构建生成的 Host 和 Client 入口
├── src/
│   ├── index.ts                    # Host 入口：看板服务、同源路由、shell 环境变量、系统提示
│   ├── client.ts                   # Client 入口：DSH 模块工厂
│   ├── board-server.ts             # 独立 loopback 看板 HTTP 服务与 token 校验
│   └── host-integration.ts         # Host 状态清洗、summary / sync 路由
├── locale/
│   ├── en.json                     # meta.title / meta.description
│   └── zh.json
├── icon.svg                        # 插件图标
├── scripts/
│   ├── build.mjs                   # 同步 vendor/ 后构建 dist/
│   └── sync-vendor.mjs             # 同步共享看板与 ghostty-web 产物到 vendor/
├── tests/
│   └── test_plugin.mjs             # 6 组插件测试
├── README.md
└── README.zh-CN.md
```

- `package.json` 声明 `dsh.bundle.patch` 与 `dsh.client.platform: "web"`，无运行时 npm 依赖；Host 端直接读取随包同步的 `vendor/`。
- `cordis.patch.yml` 只插入一行 Host 插件，id 为 `rex-superagent-ui`，name 为本包名。
- `locale/*.json` 的 `meta.title` 为 `Rex Subagents`，`meta.description` 描述功能、入口与依赖前提；未声明 `meta.detail`，插件详情页回退展示包根目录 `README.md`（按固定名称顺序读取，不随 DSH 语言切换；`README.zh-CN.md` 供仓库读者使用）。

## 功能

### Host 端（`dist/index.js`）

- 激活时在 `127.0.0.1` 的随机端口启动独立看板服务，复用共享 `rex-superagent-board` 后端、Web 前端与 `ghostty-web` 资源；看板不占用 DSH 自身端口。
- 通过 `ctx.webServer.register` 注册同源路由（`auth: 'anonymous'`，依赖 DSH Connection 的 Host/Origin 来源检查）：
  - `GET /rex-superagent/summary?conversationId=<sessionId>&locale=<lang>`：以 `scope=conv` 调用看板后端 `/api/board`，返回 `{ ok, conversationId, counts, agents, boardUrl }`，并更新 Host 侧最近的会话与语言（`boardUrl` 每次按请求动态生成）；看板不可用时仍返回 `200`，`ok: false` 并附 `error` 与 `boardUrl`。
  - `POST /rex-superagent/sync`：接收 `{ conversationId?, locale?, theme?: { scheme, cssVariables } }`，清洗后保存于 Host 内存（主题最多 64 个 CSS 变量、单值最长 1024 字符，拒绝 `;{}<>` 等字符），供看板 `/api/board` 响应中的 `hostLocale` / `hostTheme` 使用。
- 通过 `ctx.shellEnv.register` 为每次 shell 调用注入 `DSH_REX_BOARD_URL`：按调用方 DSH 会话 id 生成带 token、会话与语言的当前看板直链；看板服务尚未就绪或拿不到会话 id 时不注入。
- 通过 `ctx.systemPrompt.section` 注入 `<rex-superagent-ui-integration>` 提示（section 名 `integration:rex-superagent`，`order: 9000`，`interpolate: false`）：默认给 `subagent_ctl.py spawn` 加 `--detached`、说明 `DSH_SESSION_ID` 自动绑定会话、允许一次性分享 `$DSH_REX_BOARD_URL`，并继续以 `--auto-done` + 后台 `watch` 作为完成判定。
- `webServer` / `shellEnv` / `systemPrompt` 通过 `ctx.inject` 可选注入，缺少任一服务不影响看板服务启动。
- 启动、服务注册与清理都挂在 `ctx.effect` 上；看板服务启动失败通过 `ctx.logger.warn` 记录，不阻塞 DSH 启动。

### 独立看板服务（`src/board-server.ts`）

- 仅监听 `127.0.0.1` 的随机端口，Host 头只接受 loopback（`127.0.0.1` / `localhost` / `[::1]`，可带端口），防止 DNS rebinding。
- 页面：`GET /` 或 `/full?token=<hex48>&conversationId=<sessionId>&hostLocale=<lang>`。缺失或错误的 token 返回 `403` 静态提示页；正确时在后端返回的 HTML 中注入 `window.__REX_BOARD_TOKEN__`。
- 静态资源（`/app.js`、`/styles.css`、`/preload.js`、`/vendor/*`）无需 token；`/api/*` 必须携带 `x-rex-board-token` 请求头，否则返回 `401`；`app.js` 的 `apiFetch` 会自动补该请求头。
- `GET /api/health`、`/api/board`、`/api/capture`、`/api/stream`、`GET/POST /api/settings`，以及 `POST /api/action`、`/api/input`、`/api/resize`、`/api/theme` 均经由带 token 的校验转发给共享后端；请求体上限 256 KB。
- 每次插件激活生成新的随机 token（24 字节 hex）。

### Client 端（`dist/client.js`）

- 以 `window.__ModuleLoader__.load` 注册模块 `@bigmogician/rex-superagent-ui-dsh`，只依赖 `react`；导出 `inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']`。
- 注册字典命名空间 `rex-superagent`（`en` / `zh` 键一致）。
- **右侧栏标签页与引导入口**：通过 `sidebarRightTabs.register` 注册页面类型（id `@bigmogician/rex-superagent-ui-dsh/board`、kind `rex-board`），并在右侧栏引导页（开始页）提供 `Rex Subagents` 卡片（`order: 40`，带自定义 Rex 图标）；正文注册在 `sidebar.right.pane.tab`（key 同 id），读取当前会话 summary 后以 iframe 铺满标签页加载看板（不显示 Browser 地址栏与导航工具条），加载失败时显示不可用文案与「重试」按钮。该类型不是多例页，同一格内重复打开会聚焦已有标签。
- **状态胶囊**：注册在 `conversation.composer.dock`（`id: 'rex-subagents'`、`order: 20`、`locale: 'rex-superagent'`），每 3 秒轮询 summary（页面隐藏时跳过），轮询失败时清空旧快照；当前会话没有任何子代理时返回 `null`。有子代理时按优先级展示五档状态：等待审批（warn）、异常（error）、运行中（brand）、空闲（success，含 `restoring` / `closing` 视为 busy）、已结束（success），带对应状态色圆点与计数文案（英文区分单复数），点击打开看板。样式只使用 DSH 主题 token 与 `--dsh-content-font-*` 变量。显式打开失败或弹窗被拦截时，在同一位置显示 6 秒错误提示。
- **`/rex-board` 命令**：通过 `ctx.inject(['commandUi'], ...)` 注册 action，调用 `openBoard(session.sessionId)`。
- **快捷键**：通过 `ctx.inject(['shortcuts'], ...)` 注册 `rex-subagents.open`，桌面前端默认 `primary+alt+R`（macOS `⌥⌘R`，Windows/Linux `Ctrl+Alt+R`），生效区域 `page` / `editable` / `terminal`；无当前会话时返回 blocked 并提示 `shortcut.noSession`。
- **打开方式**（`openBoard`）：请求 summary 拿到 `boardUrl`（进行中防重）；若 `sidebarRightTabs.get('rex-board')` 存在，调用 `ctx.sidebarRight.openTab('rex-board')` 在右侧栏打开或聚焦看板标签页（正文自行获取当前会话 URL）；否则回退 `window.open(url, '_blank')` 并把 `opener` 置空，检查弹窗是否被拦截。
- **主题与语言同步**（`installHostSync`）：通过 `MutationObserver`（html 的 `style` / `class` / `lang`，body 的 `style` / `class` / `data-ds-dark-theme`）、`matchMedia('(prefers-color-scheme: dark)')`、`focus`、`visibilitychange` 与 4 秒轮询检测变化，把 `documentElement.lang`、`data-ds-dark-theme` 推导的 scheme 和 14 个 DSH token 映射的 CSS 变量（`--background`、`--foreground`、`--card`、`--card-border`、`--secondary`、`--secondary-foreground`、`--muted`、`--muted-foreground`、`--placeholder`、`--border`、`--primary`、`--error`、`--font-family`、`--terminal-font-family`）POST 到 `/rex-superagent/sync`；字体变量优先读取 body 以保留用户自定义字体，页面隐藏或请求进行中时跳过，内容未变化不重复发送。

### 与 `subagent_ctl.py` 的会话绑定

`subagent_ctl.py` 解析会话 id 时加入 `DSH_SESSION_ID`（DSH 自动注入每个 shell 调用），优先级为：`--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`。因此在本插件激活的 DSH 会话里通过 `spawn` / `send` 创建的子代理会自动记入当前 DSH 会话的 `conversation_id`，看板 `scope=conv` 与状态胶囊按当前会话过滤，`spawn` 也会优先按该 `conversation_id` 复用看板同步的终端主题快照。

## 安装

前提：

- 已安装并运行 **DSH Desktop**（`engines.dsh` 要求 `^0.3.0-rc.2`，在 0.3.0-rc.2 上验证）。
- 本机 Rex 可用，且已安装 `rex-superagent` skill（可通过仓库根目录 `pnpm install:local` 安装）。
- 在仓库执行 `pnpm install && pnpm build`，生成本包的 `dist/` 和 `vendor/` 目录。

安装方式：

1. 在 DSH Desktop 打开 **Plugins** 页面，点击 **Add plugin**，选择本包所在目录 `packages/rex-superagent-ui-dsh`。DSH 会以本地 link 方式安装到当前 profile，并在新会话中生效。
2. 或由启用 `plugin_manager` 的 agent 调用 `install_bundle`，target 传入本包绝对路径。

不要手改 `~/.dsh/profiles/<profile>/package.json` 或在 profile 目录执行 pnpm；profile 的依赖与 bundle 选择由 DSH 官方安装器维护。根目录 `scripts/install.mjs` 不安装本插件（DSH profile 由 DSH 自身管理），请在安装技能后按上述方式单独安装。

本地开发时，如果改了共享看板的 TypeScript 源码，或看板还没有构建产物，先执行 `pnpm --filter @bigmogician/rex-superagent-board build`，再构建插件：

```sh
pnpm --filter @bigmogician/rex-superagent-ui-dsh build
```

构建后，让 DSH 重新编排该插件（在 Plugins 页面切换该行开关，或让 agent 对 `rex-superagent-ui` 行调用 `set_plugin` 并传入 `enabled: true`；必要时重启 DSH）。仓库内的 `vendor/` 是同步产物的副本，不是共享源码本身。

## 使用方式

- 在右侧栏引导页（开始页）点击 `Rex Subagents` 卡片即可打开当前会话的看板标签页。
- 在 DSH 会话中通过 `rex-superagent` skill 的 `subagent_ctl.py spawn --detached ...` 创建子代理后，输入框下方会出现 `Rex Subagents` 状态胶囊；点击也可以打开看板标签页。
- 输入 `/rex-board` 打开当前会话的看板。
- 快捷键 `⌥⌘R`（macOS）或 `Ctrl+Alt+R`（Windows/Linux）打开当前会话的看板，可在 DSH 快捷键设置中修改。
- 在 shell 中可通过 `$DSH_REX_BOARD_URL` 获取当前会话的看板直链（含 token）；在 spawn / resume 子代理时可一次性分享给用户。

看板页面本身的能力、scope 切换、终端交互与主题设置由共享 `rex-superagent-board` 提供，详见仓库 README。

## 测试

```sh
pnpm --filter @bigmogician/rex-superagent-ui-dsh typecheck
pnpm --filter @bigmogician/rex-superagent-ui-dsh test
```

共 6 组测试：manifest / icon / locale / 客户端 bundle 标识；Host 清洗函数与看板 URL；summary / sync 路由；带 token 的看板服务（403 / 401 / 200、Host 校验、HTML 注入）；真实 Host `apply`（注册路由、shellEnv、系统提示，启动看板并在清理后确认端口不可达）；Client 模块注册（字典、侧栏标签类型与引导入口、标签正文 slot、胶囊、命令、快捷键与打开侧栏看板）。

## 已知限制

- 仅在 DSH Desktop 0.3.0-rc.2 的 desktop profile 上验证；其他版本或 profile 未验证。`engines.dsh` 会阻止不满足版本的安装。
- 看板运行在独立 loopback 端口，页面在右侧栏自定义标签页内通过 iframe 加载（跨 origin）；若宿主策略拦截 iframe 或 iframe 权限受限，会影响页面加载（DSH 0.3.0-rc.2 桌面端的 iframe 实际渲染尚未人工验证）。
- 站内打开依赖 DSH 右侧栏扩展 API（`sidebarRight` / `sidebarRightTabs`）；缺失时回退为新浏览器窗口打开，token 仍有效。
- `rex-board` 是普通页面类型（非多例），同一格内重复打开会聚焦已有标签；不同分栏格可各自打开一个看板标签。
- 看板打开失败提示显示在输入框 dock 区域并在 6 秒后自动消失；若当前会话的 dock 组件未挂载，提示不会出现在其他区域。
- `DSH_REX_BOARD_URL` 依赖 Host 看板服务已启动并拿到调用方会话 id；服务启动失败时该变量不注入，且当前没有重试，需重新激活插件或重启 DSH。
- 主题 / 语言 / 最近会话保存在 Host 内存中（单一状态，由最近的 summary / sync 请求更新）；看板页面用 URL 自带的 `conversationId` 固定查询会话，但语言与主题跟随该共享状态，多个 DSH 会话同时轮询时以最近一次为准。
- 看板 token 在每次插件激活时重新生成，激活前拿到的旧直链会失效（页面 403）。
- 插件详情页未声明 `meta.detail`，使用包根目录 `README.md` 作为回退内容（固定读取英文 README，不随 DSH 语言切换）；标题与描述通过 `locale/en.json`、`locale/zh.json` 本地化。
