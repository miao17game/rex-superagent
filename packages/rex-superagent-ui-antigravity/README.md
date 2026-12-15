# @bigmogician/rex-superagent-ui-antigravity

**English** · [简体中文](README.zh-CN.md)

Antigravity Sidecar UI plugin providing a live task board and interactive Rex terminal view for `rex-superagent` CLI subagents.

> Directory note: The workspace package is `packages/rex-superagent-ui-antigravity` (`@bigmogician/rex-superagent-ui-antigravity`), while local installation under `~/.gemini/config/plugins/` keeps the directory name `rex-superagent-ui` because `plugin.json`'s `name` and `sidecar://rex-superagent-ui/rex_board/` routes depend on it.

## Package Structure & Manifest

```text
packages/rex-superagent-ui-antigravity/
├── package.json                    # Depends on @bigmogician/rex-superagent-board + build/dev/test
├── tsconfig.json                   # tsc --noEmit config (extends ../../tsconfig.base.json)
├── plugin.json                     # Antigravity plugin manifest (name: rex-superagent-ui)
├── assets/logo.svg                 # Plugin icon
├── rules/AGENTS.md                 # Default --detached spawn & one-click pill rules
├── src/
│   ├── main.ts                     # Wrapper entrypoint source (Sidecar SDK mode + standalone HTTP mode)
│   └── types/sidecar.d.ts          # Ambient types for `sidecar_sdk` and the vendored board backend
├── scripts/
│   ├── build.mjs                   # runBuild(): sync-vendor + esbuild src/main.ts -> sidecars/rex_board/main.mjs
│   └── sync-vendor.mjs             # Syncs shared board + ghostty-web vendor assets into sidecars/rex_board/
├── sidecars/rex_board/
│   ├── sidecar.json                # Sidecar entrypoint & dual-view config
│   ├── package.json                # Sidecar ESM marker (type: module)
│   └── main.mjs                    # Generated from src/main.ts by scripts/build.mjs (never edit by hand)
├── tests/
│   ├── test_server.mjs             # Backend unit & SDK integration tests (11 test groups)
│   └── test_ghostty_e2e.mjs        # Live Rex + Playwright browser E2E suite
├── README.md
└── README.zh-CN.md
```

- `plugin.json` registers plugin `rex-superagent-ui`, display name `Rex Subagents`, icon `assets/logo.svg`, and 3 `suggestedPrompts`.
- `rules/AGENTS.md` instructs the orchestrator to default `subagent_ctl.py spawn` to `--detached` (avoiding Rex desktop tab clutter unless explicitly requested), surface `[Rex Subagents](sidecar://rex-superagent-ui/rex_board/)` once when spawning/resuming, and rely on `--auto-done` + background `watch` as the authoritative completion mechanism.

## Dual Views & Runtime Modes

### Dual Entrypoints (`sidecars/rex_board/sidecar.json`)

`rex_board` launches via `node main.mjs` (`restart_policy: always`) and exposes:

- **Auxiliary Pane** (`SIDECAR_UI_ENTRYPOINT_AUX_PANE`): `/`
- **Sidebar** (`SIDECAR_UI_ENTRYPOINT_SIDEBAR`): `/full`

The UI supports switching scopes (`conv` / `managed` / `all`), hiding exited tasks by default with a toggle, interacting directly in the embedded `ghostty-web` WASM terminal (typing, Chinese/CJK IME, bracketed paste, scrollback, `Ctrl+C`), adjusting relative `fontSize` and `lineHeight` offsets, and automatically following the host app locale (Simplified Chinese for `zh*`, English for all other locales).

### Runtime Modes (`sidecars/rex_board/main.mjs`)

1. **Antigravity Sidecar SDK Mode**: Activated when `ANTIGRAVITY_SIDECAR_WEB_PORT` is present; dynamically imports `sidecar_sdk` (`SidecarApp`, `Response`), registers pages/static assets/API routes, and reads conversation ID from `app.config?.conversationId` or `ANTIGRAVITY_CONVERSATION_ID`.
2. **Standalone HTTP Mode**: Activated via `--standalone-port=<port>`, binding strictly to `127.0.0.1` (`0` picks an ephemeral port). `pnpm --filter @bigmogician/rex-superagent-ui-antigravity dev` (or root `pnpm dev:ui`) defaults to port `4319`.

### Rex Transport

- Connects directly to Rex Server's Unix Domain Socket via `@bigmogician/rex-superagent-board/rpc` (`$REX_RUNTIME_DIR/server.sock`, macOS `~/Library/Application Support/rex/server.sock`, Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock`, overridable via `REX_UNIX_SOCKET` or disabled via `REX_UNIX_SOCKET=""`). Uses `/api/control` (`rex.control.v1`) and `/api/data` (`rex.data.terminal.v1`) with 25s idle reclamation and 512 KB stream buffer cap.
- Automatically falls back to the `rex` CLI when Unix Socket RPC is unavailable.
- Discovery & status polling use a 3s TTL cache (`staleWhileRevalidate`) and a concurrency-4 subprocess queue; if `subagent_ctl.py` (`REX_SUBAGENT_CTL`) is unavailable, falls back to `rex block call process/title` and `rex capture`.

## HTTP API Summary

All `/api/*` responses include `X-Content-Type-Options: nosniff` and `Cache-Control: no-store`.

| Method & Path | Query / Body | Behavior |
| :--- | :--- | :--- |
| `GET /`, `GET /full` | — | Serves `web/index.html` |
| `GET /preload.js` | — | Empty JS in standalone mode; injected by `sidecar_sdk` in Antigravity |
| `GET /styles.css`, `/app.js`, `/vendor/ghostty-web.umd.cjs`, `/vendor/ghostty-vt.wasm` | — | Static UI assets and Ghostty WASM binary (`application/wasm`) |
| `GET /api/health` | — | Returns `{ ok, version, rexAvailable, conversationId }` |
| `GET /api/board` | `scope=conv\|managed\|all`, `etag`, `conversationId` | Merges `registry.json` and live Rex blocks sorted newest-first; supports `If-None-Match` (`304`) and `?etag=` |
| `GET /api/capture` | `blockId` (required), `sessionId`, `mode=vt\|html` | Captures terminal snapshot (`cols`, `rows`, `owner`); VT mode caps at 1200 lines / 256 KB; HTML mode sanitizes via whitelist (600 lines / 256 KB) |
| `GET /api/stream` | `blockId` (required), `sessionId`, `seq`, `waitMs` | Incremental VT long-polling over Rex Unix Socket; returns `{ ok: true, supported: false }` when RPC is unavailable |
| `POST /api/input` | `{ blockId, sessionId?, data }` | Writes non-empty PTY input (max 64 KB) and invalidates block cache |
| `POST /api/resize` | `{ blockId, sessionId?, columns (10-500), rows (4-200), cellWidthPx?, cellHeightPx?, theme? }` | Resizes PTY; syncs `set_theme` when block has no external `owner` |
| `POST /api/action` | `{ action: "approve"\|"send"\|"interrupt"\|"close", blockId, sessionId?, task? }` | Validates payload and invokes `subagent_ctl.py` (`send` task max 128 KB) |

## Self-Contained Vendor Sync (`sync-vendor`) & Sidecar Build

```sh
pnpm --filter @bigmogician/rex-superagent-ui-antigravity build   # sync-vendor + compile src/main.ts
node packages/rex-superagent-ui-antigravity/scripts/build.mjs --quiet
# vendor sync only
node packages/rex-superagent-ui-antigravity/scripts/sync-vendor.mjs
```

`sync-vendor.mjs` copies the shared board backend (`dist/backend.mjs`, falling back to `src/backend.mjs`), RPC module, web assets, and `ghostty-web` artifacts (`ghostty-web.umd.cjs` and `ghostty-vt.wasm`) into `sidecars/rex_board/` (gitignored), so the installed plugin runs with zero `node_modules` dependencies. `scripts/build.mjs` then compiles `src/main.ts` into `sidecars/rex_board/main.mjs` (ESM, `bundle: false`, so the dynamic `import('./backend.mjs')` / `import('sidecar_sdk')` and top-level await survive verbatim).

## Running Tests

### 1. Unit & Sidecar Integration Tests

```sh
pnpm --filter @bigmogician/rex-superagent-ui-antigravity test
# or
node packages/rex-superagent-ui-antigravity/tests/test_server.mjs
```

Runs 11 test groups using a built-in Fake Rex CLI and Mock RPC (no live Rex required), plus optional `sidecar_sdk` mount verification when installed locally.

### 2. Ghostty Browser E2E Tests

Requires a live Rex session, Chrome, and local `playwright-core`:

```sh
REX_E2E_SESSION=session:<uuid> \
REX_E2E_BLOCK_ID=block:<uuid> \
REX_E2E_OTHER_BLOCK_ID=block:<uuid> \
PLAYWRIGHT_CORE_PATH=/path/to/playwright-core/index.mjs \
node packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs
```
