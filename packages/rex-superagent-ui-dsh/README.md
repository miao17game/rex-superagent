# @bigmogician/rex-superagent-ui-dsh

**English** · [简体中文](README.zh-CN.md)

DeepSeek Harness (DSH) Desktop plugin that adds a status pill, `/rex-board` command, keyboard shortcut, and a live Ghostty terminal board in its own right-sidebar tab for `rex-superagent` CLI subagents.

## Package Structure & Manifest

```text
packages/rex-superagent-ui-dsh/
├── package.json                    # DSH bundle manifest (engines.dsh ^0.3.0-rc.2; dsh.bundle.patch; dsh.client)
├── cordis.patch.yml                # Inserts the Host row rex-superagent-ui
├── dist/                           # Generated Host and Client entries
├── src/
│   ├── index.ts                    # Host entry: board server, same-origin routes, shell env, system prompt
│   ├── client.ts                   # Client entry: DSH module factory
│   ├── board-server.ts             # Separate loopback board HTTP server with token checks
│   └── host-integration.ts         # Host state sanitizers and summary / sync routes
├── locale/
│   ├── en.json                     # meta.title / meta.description
│   └── zh.json
├── icon.svg                        # Plugin icon
├── scripts/
│   ├── build.mjs                   # Builds dist/ after syncing vendor/
│   └── sync-vendor.mjs             # Syncs shared board + ghostty-web assets into vendor/
├── tests/
│   └── test_plugin.mjs             # 6 plugin test groups
├── README.md
└── README.zh-CN.md
```

- `package.json` declares `dsh.bundle.patch` and `dsh.client.platform: "web"`, with no runtime npm dependencies; the Host reads the copied `vendor/` assets shipped with the package.
- `cordis.patch.yml` inserts one Host plugin row with id `rex-superagent-ui` and the package name.
- `locale/*.json` define `meta.title` (`Rex Subagents`) and `meta.description` covering the capability, entry points, and prerequisites. No `meta.detail` is declared, so the bundle details page falls back to the package-root `README.md` (chosen by fixed name order, independent of the DSH locale; `README.zh-CN.md` is for repository readers).

## Features

### Host (`dist/index.js`)

- Starts a separate board server on an ephemeral `127.0.0.1` port, reusing the shared `rex-superagent-board` backend, web UI, and `ghostty-web` assets; the board does not occupy the DSH server port.
- Registers same-origin routes via `ctx.webServer.register` (`auth: 'anonymous'`, relying on DSH Connection Host/Origin checks):
  - `GET /rex-superagent/summary?conversationId=<sessionId>&locale=<lang>`: calls the board backend `/api/board` with `scope=conv` and returns `{ ok, conversationId, counts, agents, boardUrl }`, updating the Host's latest session and locale (`boardUrl` is generated per request). When the board is unavailable it still returns `200` with `ok: false` plus `error` and `boardUrl`.
  - `POST /rex-superagent/sync`: accepts `{ conversationId?, locale?, theme?: { scheme, cssVariables } }`, sanitizes it, and keeps it in Host memory for the board's `hostLocale` / `hostTheme` fields (at most 64 CSS variables, each up to 1024 characters, rejecting `;{}<>` and similar characters).
- Injects `DSH_REX_BOARD_URL` through `ctx.shellEnv.register` for each shell call: a tokenized board URL bound to the calling DSH session and current locale; the variable is omitted while the board server is not ready or the session id is unavailable.
- Injects the `<rex-superagent-ui-integration>` prompt section via `ctx.systemPrompt.section` (section `integration:rex-superagent`, `order: 9000`, `interpolate: false`): default `--detached` for `subagent_ctl.py spawn`, `DSH_SESSION_ID` auto-binding, sharing `$DSH_REX_BOARD_URL` at most once, and keeping `--auto-done` plus background `watch` as the completion mechanism.
- `webServer`, `shellEnv`, and `systemPrompt` are optionally injected via `ctx.inject`; a missing service does not prevent the board server from starting.
- Startup, service registration, and cleanup are tied to `ctx.effect`; board startup failures are logged via `ctx.logger.warn` without blocking DSH startup.

### Standalone board server (`src/board-server.ts`)

- Listens only on `127.0.0.1` on an ephemeral port; the Host header must be loopback (`127.0.0.1`, `localhost`, or `[::1]`, optionally with a port) to guard against DNS rebinding.
- Pages: `GET /` or `/full?token=<hex48>&conversationId=<sessionId>&hostLocale=<lang>`. A missing or wrong token returns a `403` static notice; a valid token injects `window.__REX_BOARD_TOKEN__` into the backend HTML.
- Static assets (`/app.js`, `/styles.css`, `/preload.js`, `/vendor/*`) need no token; `/api/*` requires the `x-rex-board-token` header and returns `401` otherwise. `apiFetch` in `app.js` adds that header automatically.
- `GET /api/health`, `/api/board`, `/api/capture`, `/api/stream`, `GET/POST /api/settings`, and `POST /api/action`, `/api/input`, `/api/resize`, `/api/theme` are forwarded to the shared backend after the token check; request bodies are capped at 256 KB.
- A fresh random token (24 bytes hex) is generated on every plugin activation.

### Client (`dist/client.js`)

- Registers module `@bigmogician/rex-superagent-ui-dsh` via `window.__ModuleLoader__.load`, requiring only `react`; exports `inject: ['slots', 'locale', 'sidebarRight', 'sidebarRightTabs']`.
- Registers locale namespace `rex-superagent` with matching `en` / `zh` keys.
- **Right-sidebar tab and guide entry**: registers a page type through `sidebarRightTabs.register` (id `@bigmogician/rex-superagent-ui-dsh/board`, kind `rex-board`) and a `Rex Subagents` card on the right-sidebar guide page (`order: 40`, with a custom Rex icon). The body is registered in `sidebar.right.pane.tab` under the same key, fetches the current session summary, and fills the tab with an iframe loading the board (no Browser address bar or navigation toolbar). Load failures show an unavailable message and a Retry button. The type is not multi-instance, so reopening in the same pane focuses the existing tab.
- **Status pill**: registered in `conversation.composer.dock` (`id: 'rex-subagents'`, `order: 20`, `locale: 'rex-superagent'`), polling the summary every 3 seconds (skipped while the page is hidden) and clearing its snapshot on a failed poll; returns `null` when the current session has no subagents. With subagents it shows five states by priority: waiting for approval (warn), errored (error), running (brand), idle (success; `restoring` / `closing` count as busy), finished (success), with a status dot and count label (singular/plural aware in English). Clicking opens the board. Styles use only DSH theme tokens and `--dsh-content-font-*` variables. A failed explicit open or a blocked popup shows a 6-second error notice in the same spot.
- **`/rex-board` command**: registers an action through `ctx.inject(['commandUi'], ...)` that calls `openBoard(session.sessionId)`.
- **Shortcut**: registers `rex-subagents.open` through `ctx.inject(['shortcuts'], ...)`, defaulting to `primary+alt+R` on desktop (macOS `⌥⌘R`, Windows/Linux `Ctrl+Alt+R`), active in `page` / `editable` / `terminal` regions; without a current session it returns blocked with `shortcut.noSession`.
- **Opening** (`openBoard`): fetches the summary for `boardUrl` (with an in-flight guard); if `sidebarRightTabs.get('rex-board')` exists, calls `ctx.sidebarRight.openTab('rex-board')` to open or focus the board tab in the right sidebar (the body fetches the current session URL itself), otherwise falls back to `window.open(url, '_blank')`, nulls `opener`, and detects a blocked popup.
- **Theme and locale sync** (`installHostSync`): watches changes via `MutationObserver` (html `style` / `class` / `lang`, body `style` / `class` / `data-ds-dark-theme`), `matchMedia('(prefers-color-scheme: dark)')`, `focus`, `visibilitychange`, and a 4-second poll, then POSTs `documentElement.lang`, the scheme derived from `data-ds-dark-theme`, and 14 DSH tokens mapped to CSS variables (`--background`, `--foreground`, `--card`, `--card-border`, `--secondary`, `--secondary-foreground`, `--muted`, `--muted-foreground`, `--placeholder`, `--border`, `--primary`, `--error`, `--font-family`, `--terminal-font-family`) to `/rex-superagent/sync`. Font variables read the body first to keep user font overrides. It skips while hidden or in flight and does not resend unchanged payloads.

### Session binding with `subagent_ctl.py`

`subagent_ctl.py` includes `DSH_SESSION_ID` (injected by DSH into every shell call) when resolving the session id. Precedence: `--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`. Subagents spawned or sent from a DSH session with this plugin active therefore record the current DSH session as their `conversation_id`, so the board's `scope=conv` and the status pill filter by the current session, and `spawn` reuses the terminal theme snapshot synced by the board for that `conversation_id`.

## Installation

Prerequisites:

- **DSH Desktop** installed and running (`engines.dsh` requires `^0.3.0-rc.2`; verified on 0.3.0-rc.2).
- A working local Rex and the `rex-superagent` skill installed (for example via `pnpm install:local` at the repo root).
- `pnpm install && pnpm build` executed in the repo so the plugin's `dist/` and `vendor/` directories exist.

Install:

1. In DSH Desktop open **Plugins**, click **Add plugin**, and choose the package directory `packages/rex-superagent-ui-dsh`. DSH installs it as a local link into the current profile; it takes effect in new sessions.
2. Alternatively, an agent with `plugin_manager` can call `install_bundle` with the absolute package directory as `target`.

Do not hand-edit `~/.dsh/profiles/<profile>/package.json` or run pnpm in the profile directory; profile dependencies and bundle selection belong to the official DSH installer. The repo-root `scripts/install.mjs` does not install this plugin (DSH profiles are managed by DSH itself); after installing the skill, install this plugin separately as above.

During local development, run `pnpm --filter @bigmogician/rex-superagent-board build` first if the shared board's TypeScript source changed or its build output is missing. Then rebuild the plugin:

```sh
pnpm --filter @bigmogician/rex-superagent-ui-dsh build
```

After rebuilding, recompose the plugin in DSH (toggle its row in Plugins, or have an agent call `set_plugin` with `enabled: true` on row `rex-superagent-ui`; restart DSH if needed). The repo's `vendor/` is a copy of synced artifacts, not the shared sources themselves.

## Usage

- Click the `Rex Subagents` card on the right-sidebar guide page (start page) to open the board tab for the current session.
- Spawn subagents with the `rex-superagent` skill (`subagent_ctl.py spawn --detached ...`) in a DSH session; a `Rex Subagents` status pill appears below the composer and also opens the board tab when clicked.
- Type `/rex-board` to open the board for the current session.
- Press `⌥⌘R` (macOS) or `Ctrl+Alt+R` (Windows/Linux) to open the board for the current session; remappable in DSH shortcut settings.
- In a shell, `$DSH_REX_BOARD_URL` gives the tokenized direct board URL for the current session; share it once when spawning or resuming subagents.

Board capabilities (scope switching, terminal interaction, theme settings) come from the shared `rex-superagent-board`; see the repository README.

## Tests

```sh
pnpm --filter @bigmogician/rex-superagent-ui-dsh typecheck
pnpm --filter @bigmogician/rex-superagent-ui-dsh test
```

Six test groups cover manifest / icon / locale / client bundle identity; Host sanitizers and board URL; summary / sync routes; the token-protected board server (403 / 401 / 200, Host validation, HTML injection); real Host `apply` (routes, shellEnv, system prompt, board startup and port closure after cleanup); and Client module registration (dictionaries, sidebar tab type and guide entry, tab body slot, pill, command, shortcut, and opening the sidebar board tab).

## Known Limitations

- Verified only on DSH Desktop 0.3.0-rc.2 with the desktop profile; other versions or profiles are untested. `engines.dsh` blocks installation on unsupported versions.
- The board runs on a separate loopback port and is loaded cross-origin in an iframe inside the custom right-sidebar tab; a host policy that blocks or restricts iframes would affect rendering (iframe rendering on DSH Desktop 0.3.0-rc.2 has not been visually verified yet).
- In-app opening relies on the DSH right-sidebar extension API (`sidebarRight` / `sidebarRightTabs`); without it the board falls back to a new browser window and the token still works.
- `rex-board` is a regular page type (not multi-instance), so reopening in the same pane focuses the existing tab; different split panes can each hold a board tab.
- The failed-open notice appears inside the composer dock and disappears after 6 seconds; if the session's dock component is not mounted, it is not shown elsewhere.
- `DSH_REX_BOARD_URL` requires the Host board server to have started and the calling session id to be available; if startup failed, the variable is not injected and there is no retry until the plugin is reactivated or DSH restarts.
- Theme / locale / latest session are kept in Host memory as a single state updated by the most recent summary / sync request; the board URL's own `conversationId` pins the session the page queries, while locale and theme follow that shared state, so with several DSH sessions polling at once the most recent poll wins.
- The board token is regenerated on every plugin activation, so direct links obtained before activation stop working (403).
- The bundle details page has no `meta.detail` and falls back to the package-root `README.md` (always the English README, not switched by DSH locale); the title and description are localized through `locale/en.json` and `locale/zh.json`.
