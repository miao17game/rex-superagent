# Installation & Deployment Guide

**English** · [简体中文](deployment.zh-CN.md) · [Back to README](../README.md)

This guide covers the complete deployment workflow for `rex-superagent` — including environment prerequisites, copy vs. symlink installation modes for the skill and the three host UI plugins (**Antigravity**, **OpenCode Desktop**, and **DeepSeek Harness Desktop**), externalized agent configuration, custom install paths, environment variables, verification, and troubleshooting.

---

## 1. Prerequisites Check

Before installing, verify that the required tools meet the minimum versions:

```sh
# Node.js (>= 20.0.0)
node -v

# pnpm (>= 9.0.0)
pnpm -v

# Python 3 (>= 3.7, standard library only)
python3 --version

# Rex CLI (macOS also bundles it inside RexServer; Linux typically uses PATH, /usr/bin, or ~/.local/bin)
command -v rex || ls -l "$HOME/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex"

# Rex Server Unix Socket (macOS and Linux default paths)
ls -l "${REX_RUNTIME_DIR:-$HOME/Library/Application Support/rex}/server.sock" 2>/dev/null \
  || ls -l "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/rex/server.sock" 2>/dev/null \
  || ls -l /run/rex/server.sock
```

If this is your first time cloning the repository, install workspace dependencies at the repo root:

```sh
pnpm install
```

---

## 2. Installation Modes: Copy vs. Symlink

The root installer [`scripts/install.mjs`](../scripts/install.mjs) handles the skill, `~/.rex-superagent/agents.json` initialization, and local installs of the Antigravity and OpenCode Desktop UI plugins. When UI plugins are included, it automatically syncs `ghostty-web` static assets for Antigravity, builds the `dist/` bundles for OpenCode, and syncs the `vendor/` assets needed by the DeepSeek Harness (DSH) plugin. The DSH profile is managed by DSH itself, so the plugin itself is installed from DSH Desktop's **Plugins > Add plugin** (see below).

| Aspect | Copy Install (`pnpm install:local`) | Symlink Dev Install (`pnpm install:link`) |
| :--- | :--- | :--- |
| **Underlying Command** | `node ./scripts/install.mjs` | `node ./scripts/install.mjs --link` |
| **Best For** | Stable daily usage and self-contained deployment | Active local development on skill rules, Python CLI, board, or host plugins |
| **Skill Install** | Copies `SKILL.md`, `scripts/subagent_ctl.py` (`0755`), and `config/agents.default.json` | Creates a symlink to `packages/rex-superagent-skill` |
| **Agent Config** | Runs `init-config` to create `~/.rex-superagent/agents.json`; skips if it already exists | Same; `--force` never overwrites existing config |
| **Antigravity Plugin** | Copies `plugin.json`, `assets`, `rules`, and `sidecars` (with `web/vendor/`) to `~/.gemini/config/plugins/rex-superagent-ui` (excludes `node_modules`, `tests`, `.tmp`, etc.) | Creates a symlink `~/.gemini/config/plugins/rex-superagent-ui` -> `packages/rex-superagent-ui-antigravity` |
| **OpenCode Plugin** | Builds and copies `dist/` artifacts (`server.js`, `rpc.js`, `plugin.toml`, `init.js`) to `~/.config/opencode/plugins/rex-superagent-ui` | Builds `dist/` and creates a symlink `~/.config/opencode/plugins/rex-superagent-ui` -> `packages/rex-superagent-ui-opencode/dist` |
| **DSH Plugin** | Only syncs `packages/rex-superagent-ui-dsh/vendor/` assets; install the plugin from DSH Desktop **Plugins > Add plugin** by selecting `packages/rex-superagent-ui-dsh` (the DSH profile is not modified) | Same asset sync; DSH links the local directory to this package |
| **Updating** | Re-run with `--force` after pulling/editing (preserves `~/.rex-superagent/agents.json`); for OpenCode, run `opencode service restart` if toggling the plugin does not pick up the new build | Code edits take effect immediately (re-run `pnpm build` when `board` web assets or OpenCode TS sources change; run `opencode service restart` if the OpenCode background server keeps running cached `server.js`) |
| **Repo Dependency** | Fully self-contained; moving or deleting the repo does not affect installed instances | Depends on the repository path staying intact |

### Standard Copy Install (Recommended for Daily Use)

```sh
pnpm install:local
```

Default installation targets:

- **Skill**: `~/.agents/skills/rex-superagent`
- **Antigravity Plugin**: `~/.gemini/config/plugins/rex-superagent-ui` *(maps from `packages/rex-superagent-ui-antigravity`; must keep the `rex-superagent-ui` folder name locally because `plugin.json` `name` and `sidecar://rex-superagent-ui/rex_board/` routes depend on it)*
- **OpenCode Plugin**: `~/.config/opencode/plugins/rex-superagent-ui` *(maps from `packages/rex-superagent-ui-opencode`)*
- **DSH Plugin**: Not copied into the profile; select `packages/rex-superagent-ui-dsh` in DSH Desktop **Plugins > Add plugin** (DSH links the local directory)
- **Agent Config**: `~/.rex-superagent/agents.json` *(initialized from `config/agents.default.json` on first install; overridable via `REX_SUPERAGENT_CONFIG` or `--config-path`)*

Why does the Antigravity Sidecar run without `node_modules` after copy install?

- `rex_board` uses only Node.js built-in modules (`node:http`, `node:crypto`, `node:fs`, etc.) plus Antigravity's built-in `sidecar_sdk`, with zero third-party server npm dependencies.
- Its only browser dependency is `ghostty-web`. Before copying, `install.mjs` runs `sync-vendor.mjs` to bundle `ghostty-web.umd.cjs` and `ghostty-vt.wasm` into `sidecars/rex_board/web/vendor/`. At runtime `resolveGhosttyDir()` loads directly from `web/vendor/`.

### DeepSeek Harness Desktop Plugin (`rex-superagent-ui-dsh`)

DSH Desktop manages its own profile, and `scripts/install.mjs` never writes `~/.dsh/profiles/<profile>/package.json`. To use the DSH host:

1. Run `pnpm install && pnpm build` in the repository root (or `pnpm --filter @bigmogician/rex-superagent-ui-dsh build`) to generate `packages/rex-superagent-ui-dsh/dist/` and `vendor/`.
2. In DSH Desktop open **Plugins**, click **Add plugin**, and select the `packages/rex-superagent-ui-dsh` directory; or have an agent with `plugin_manager` call `install_bundle` with the absolute package path as `target`. DSH links the local directory into the current profile's bundle list.
3. Verify in a new session: the `Rex Subagents` status pill appears below the composer (once the session has managed subagents), `/rex-board` works, the shortcut (macOS `⌥⌘R`, Windows/Linux `Ctrl+Alt+R`) opens the board, and the shell exposes `$DSH_REX_BOARD_URL`. The board opens in its own right-sidebar tab (also listed as a Rex Subagents card on the right-sidebar guide page) and is served by a separate loopback server protected by a random token.

After editing plugin code or the shared board, re-run `pnpm build` (or `pnpm --filter @bigmogician/rex-superagent-ui-dsh build`) and toggle the plugin's row in DSH Plugins (or restart DSH) so it recomposes. The plugin requires DSH `^0.3.0-rc.2` and has only been verified on DSH Desktop 0.3.0-rc.2 with the desktop profile.

### Symlink Dev Install

```sh
pnpm install:link
```

Overwrite protection and config safety rules:

- If a target directory already contains non-empty files, a regular file, or a symlink pointing elsewhere, `install.mjs` aborts unless `--force` is passed.
- In `--link` mode, targets already symlinked to the current repo are skipped automatically.
- Passing `--force` replaces skill/plugin directories **without ever overwriting an existing `~/.rex-superagent/agents.json`**.
- To explicitly reset your agent config back to `config/agents.default.json`, pass `--reset-config` (only applies when skill installation is included).

```sh
# Pass flags through pnpm using --
pnpm install:link -- --force

# Or invoke install.mjs directly
node ./scripts/install.mjs --link --force

# Explicitly reset ~/.rex-superagent/agents.json back to defaults
node ./scripts/install.mjs --only=skill --force --reset-config
```

As a safety guard, `install.mjs` refuses to operate if any resolved target path equals `/`, `~`, or the repository root.

### Customizing Your Agent Cluster

`SKILL.md` is config-driven: before dispatching tasks, the main agent runs `subagent_ctl.py agents`. Edit `~/.rex-superagent/agents.json` to customize any agent field-by-field (omitted fields inherit from `packages/rex-superagent-skill/config/agents.default.json`):

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "Complex local logic, API design, and high-difficulty refactoring"
    },
    "pi": {
      "avoid": "Direct production code edits"
    },
    "deepseek-harness": {
      "enabled": true
    }
  }
}
```

If `~/.rex-superagent/agents.json` has invalid JSON or invalid field types, `subagent_ctl.py` logs a warning to `stderr` and safely falls back to defaults without modifying your file.

---

## 3. Installer Options, Selective Hosts & Multi-Client Reuse

All supported options in `scripts/install.mjs`:

| Option | Description | Default |
| :--- | :--- | :--- |
| `--link` | Symlink packages from the repo instead of copying | Off (copy mode) |
| `--force` | Allow replacing existing skill/plugin targets (never resets `agents.json`) | Off |
| `--config-path=<path>` | Custom agent config path (takes precedence over `REX_SUPERAGENT_CONFIG`, supports `~/`) | `$REX_SUPERAGENT_CONFIG` or `~/.rex-superagent/agents.json` |
| `--reset-config` | Explicitly reset agent config to `agents.default.json` (when installing skill) | Off |
| `--uninstall` | Remove installed skill and/or UI plugins (keeps `agents.json`) | Off |
| `--only=skill` / `--only=ui` | Operate only on the skill or only on UI plugins | Both |
| `--host=antigravity\|opencode\|dsh\|all` | Select which UI host(s) to handle; `dsh` only syncs DSH plugin assets and prints installation guidance without modifying the DSH profile; `all` covers all three (DSH still only syncs assets) | `all` |
| `--skills-dir=<path>` | Custom parent directory for skill install (supports `~/`) | `~/.agents/skills` |
| `--plugin-dir=<path>` | Custom parent directory for Antigravity plugin (supports `~/`) | `~/.gemini/config/plugins` |
| `--opencode-plugin-dir=<path>` | Custom parent directory for OpenCode plugin (supports `~/`) | `~/.config/opencode/plugins` |
| `--dry-run` | Print planned actions without modifying disk | Off |
| `--help` / `-h` | Show CLI usage help | — |

Common combinations:

```sh
# Preview planned operations without touching disk
node ./scripts/install.mjs --dry-run

# Update only the OpenCode Desktop plugin or only the Antigravity plugin
node ./scripts/install.mjs --only=ui --host=opencode --force
node ./scripts/install.mjs --only=ui --host=antigravity --force

# Sync DSH plugin assets and print guidance (then install via DSH Desktop Plugins > Add plugin)
node ./scripts/install.mjs --only=ui --host=dsh

# Install only the skill to a custom directory with a custom config path
node ./scripts/install.mjs --only=skill --skills-dir=~/custom-skills --config-path=~/custom-agents.json --force

# Uninstall skill and the Antigravity / OpenCode host plugins (remove the DSH plugin in DSH Plugins)
pnpm uninstall:local

# Uninstall only UI plugins (or a single host plugin)
node ./scripts/install.mjs --uninstall --only=ui
node ./scripts/install.mjs --uninstall --only=ui --host=opencode
```

### Reusing the Skill in Claude Code / Codex / OpenCode

The default skill path `~/.agents/skills/rex-superagent` follows the shared `~/.agents/skills/` convention. If a host reads from its own skills directory, choose either approach:

1. Install directly into each client's skills directory:

```sh
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.claude/skills
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.codex/skills
```

2. Symlink from `~/.agents/skills/rex-superagent` to avoid drifting copies:

```sh
mkdir -p ~/.claude/skills ~/.codex/skills ~/.config/opencode/skills
ln -s ~/.agents/skills/rex-superagent ~/.claude/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.codex/skills/rex-superagent
ln -s ~/.agents/skills/rex-superagent ~/.config/opencode/skills/rex-superagent
```

If your skill lives outside `~/.agents/skills/rex-superagent`, set `REX_SUBAGENT_CTL` so `rex-superagent-board` locates the right `subagent_ctl.py`.

---

## 4. Environment Variables Reference

| Variable | Consumed By | Default | Description |
| :--- | :--- | :--- | :--- |
| `REX_BIN` | `subagent_ctl.py`, `backend.mjs`, `test_ghostty_e2e.mjs` | Auto-probed via `PATH` and platform paths | Explicit path to the `rex` CLI binary (supports `~/`). Errors if non-executable |
| `REX_UNIX_SOCKET` | `rex_rpc.mjs` | Auto-probed via `$REX_RUNTIME_DIR/server.sock`, macOS `~/Library/Application Support/rex/server.sock`, Linux `$XDG_RUNTIME_DIR/rex/server.sock` -> `/run/user/<uid>/rex/server.sock` -> `/run/rex/server.sock` | Explicit Rex Server Unix Socket path for WebSocket RPC & live terminal streaming. Set to `""` to disable Socket RPC and force CLI capture fallback |
| `REX_RUNTIME_DIR` | `rex_rpc.mjs` | Unset | Custom runtime directory; probes `$REX_RUNTIME_DIR/server.sock` before platform defaults |
| `REX_SUBAGENT_CTL` | `backend.mjs` | `~/.agents/skills/rex-superagent/scripts/subagent_ctl.py` | Path to `subagent_ctl.py` used by `/api/action` and `inspect` |
| `REX_SUPERAGENT_CONFIG` | `subagent_ctl.py`, `install.mjs` | `~/.rex-superagent/agents.json` | Custom agent cluster config file (supports `~/`; overridden by `--config-path` in `install.mjs`) |
| `REX_SUPERAGENT_REGISTRY` | `subagent_ctl.py`, `backend.mjs` | `~/.local/state/rex-superagent/registry.json` | Shared state registry file tracking `conversation_id`, `done_file`, `task_summary`, etc. |
| `REX_SUPERAGENT_CONVERSATION_ID` | `subagent_ctl.py`, `backend.mjs`, `ui-opencode` | Unset | Generic conversation/session ID (highest env priority). Auto-injected by OpenCode plugin shell hook (`create.before`) from `OPENCODE_SESSION_ID` |
| `DSH_SESSION_ID` | `subagent_ctl.py`, `ui-dsh` | Unset | Current DSH session ID injected automatically by DeepSeek Harness; `subagent_ctl.py` reads it after `REX_SUPERAGENT_CONVERSATION_ID` and before `ANTIGRAVITY_CONVERSATION_ID` to bind subagents to the current DSH session and derive the host theme hint |
| `ANTIGRAVITY_CONVERSATION_ID` | `subagent_ctl.py`, `backend.mjs` | Unset | Current Antigravity conversation ID used when `REX_SUPERAGENT_CONVERSATION_ID` is unset |
| `OPENCODE_SESSION_ID` | `subagent_ctl.py`, `backend.mjs`, `ui-opencode` | Unset | Current OpenCode session ID fallback |
| `DSH_REX_BOARD_URL` | Tools/scripts in a shell | Unset | Injected by the Host `shellEnv` only while the DSH plugin is active and its board server is up; a tokenized board URL bound to the calling DSH session and locale, suitable for sharing once |
| `ANTIGRAVITY_SIDECAR_WEB_PORT` | `rex_board/main.mjs` | Unset | Injected by Antigravity host; enables `sidecar_sdk` mode (otherwise pass `--standalone-port=<port>`) |
| `REX_E2E_SESSION` | `test_ghostty_e2e.mjs` | Required for E2E | Live Rex session ID (`session:<uuid>`) for browser E2E tests |
| `REX_E2E_BLOCK_ID` | `test_ghostty_e2e.mjs` | Required for E2E | Read-only reference Rex block ID (`block:<uuid>`) for E2E assertions |
| `REX_E2E_OTHER_BLOCK_ID` | `test_ghostty_e2e.mjs` | Required for E2E | Second protected block ID ensuring temporary E2E blocks stay isolated |
| `PLAYWRIGHT_CORE_PATH` | `test_ghostty_e2e.mjs` | Required for E2E | Path to local `playwright-core/index.mjs` |
| `REX_E2E_CHROME` | `test_ghostty_e2e.mjs` | `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome` | Optional Chrome executable path for E2E |
| `REX_E2E_SDK_PRELOAD` | `test_ghostty_e2e.mjs` | `~/.gemini/antigravity/lib/node_modules/sidecar_sdk/preload.js` | Optional host `preload.js` path when validating `/mount/full` in E2E |

When running inside a Rex terminal, Rex also injects `REX_BLOCK`, which `subagent_ctl.py` uses to resolve the current session and exclude itself from `list` / `stop --all`.

---

## 5. Verification

### 5.1 Run All Workspace Tests

```sh
pnpm test
```

This runs test suites across all 5 packages:

- `packages/rex-superagent-skill`: Python syntax check (`py_compile`), `--help` check, and 16 `unittest` cases in `tests/test_subagent_ctl.py`.
- `packages/rex-superagent-board`: `sync-vendor`, 12 test groups in `tests/test_server.mjs`, and 12 frontend tests in `tests/test_board_ui.mjs`.
- `packages/rex-superagent-ui-antigravity`: `sync-vendor` + 11 test groups in `tests/test_server.mjs` (including `sidecar_sdk` mount test when installed locally).
- `packages/rex-superagent-ui-opencode`: `scripts/build.mjs` + 6 plugin tests in `tests/test_plugin.mjs` (build artifacts, server/RPC hooks, GUI main & window sandboxes, desktop session sync lifecycle, host locale following, and in-memory board routes).
- `packages/rex-superagent-ui-dsh`: `sync-vendor` + 6 plugin test groups in `tests/test_plugin.mjs` (manifest/icon/locale, Host sanitizers and board URL, summary/sync routes, token-protected board server, Host apply lifecycle, Client registration, sidebar tab type/guide entry, and sidebar board tab opening).

### 5.2 Verify Installed Skill & Agent Config

```sh
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py --help
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py agents
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py list --json
```

### 5.3 Standalone UI Health Check

Run the installed Antigravity Sidecar standalone (without launching Antigravity) or run `pnpm dev:ui` from the repo:

```sh
node ~/.gemini/config/plugins/rex-superagent-ui/sidecars/rex_board/main.mjs --standalone-port=4319
```

In another terminal:

```sh
curl -s http://127.0.0.1:4319/api/health
# Expected: {"ok":true,"version":"0.1.0","rexAvailable":true,"conversationId":""}

curl -I http://127.0.0.1:4319/vendor/ghostty-vt.wasm
# Expected: HTTP/1.1 200 OK with Content-Type: application/wasm
```

Open `http://127.0.0.1:4319/` or `http://127.0.0.1:4319/full` in a browser to inspect the board.

### 5.4 Browser E2E Tests (Optional)

`packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs` runs against a real Rex session and Playwright to verify `ghostty-web` WASM loading, live VT streaming, font/theme sync, IME input, bracketed paste, scrollback, and alternate-screen mouse tracking:

```sh
REX_E2E_SESSION=session:<uuid> \
REX_E2E_BLOCK_ID=block:<uuid> \
REX_E2E_OTHER_BLOCK_ID=block:<uuid> \
PLAYWRIGHT_CORE_PATH=/path/to/playwright-core/index.mjs \
node packages/rex-superagent-ui-antigravity/tests/test_ghostty_e2e.mjs
```

### 5.5 Verify the Plugin in DSH Desktop

With the plugin installed and active, run inside a DSH session:

```sh
# Confirm the shell environment is bound to this session (tokenized board URL)
printf '%s\n' "$DSH_REX_BOARD_URL"

# Read the current session's subagent summary through the DSH same-origin route
curl -s "http://127.0.0.1:<dsh port>/rex-superagent/summary?conversationId=$DSH_SESSION_ID"
```

Manual UI checks: the plugin's title, description, icon, and detail (README fallback) in DSH **Plugins**; after creating a managed subagent with `subagent_ctl.py spawn --detached ...`, the status pill below the composer shows the right counts; clicking the right-sidebar guide card, the pill, running `/rex-board`, or pressing the shortcut opens the board in the dedicated right-sidebar tab with working terminals; switching DSH light/dark theme or language updates the board within one sync period. Automated tests cover Host/Client registration and routes, but visual verification in the live DSH interface must be done by hand.

---

## 6. Troubleshooting

### 1. `Unable to locate the rex CLI` or `/api/health` returns `rexAvailable: false`

- Make sure the Rex desktop app or Rex Server has been installed and launched (on macOS, Rex Server extracts the CLI under `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/`).
- Do **not** point `REX_BIN` to `/Applications/Rex.app/Contents/MacOS/Rex` — that is the GUI binary, not the CLI.
- Set `REX_BIN=/path/to/rex` or symlink the real `rex` binary into `~/.local/bin/rex`.

### 2. Unix Socket unreachable (terminal falls back to polling capture)

- Verify the platform socket exists and is a socket file (on Linux, check `systemctl --user status rex.socket` if needed):
  - macOS: `~/Library/Application Support/rex/server.sock`
  - Linux: `${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/rex/server.sock` or `/run/rex/server.sock` (or `$REX_RUNTIME_DIR/server.sock`)
- If running `subagent_ctl.py` inside a sandboxed command runner blocks Unix socket access, run with sandbox bypass when prompted.
- If Rex uses a custom socket path, set `REX_UNIX_SOCKET=/path/to/server.sock`. To test CLI capture fallback, set `REX_UNIX_SOCKET=""`.

### 3. `temp-dir` or `--auto-done` fails with `No gitignored temp directory found`

- Inside a Git repository, `subagent_ctl.py` checks `.tmp` > `.temp` > `logs` > `tmp` > `temp` with `git check-ignore`. If none of the five is ignored, it fails safely rather than creating untracked files.
- Fix by adding `.tmp/` (or any of the five directories) to `.gitignore`, or pass an explicit `--done-file /path/to/file`.

### 4. `install:local` / `install:link` aborts because target exists

- `install.mjs` refuses to overwrite non-empty directories or symlinks pointing elsewhere by default.
- Preview with `node ./scripts/install.mjs --dry-run`, then re-run with `--force` (e.g. `pnpm install:local -- --force`).

### 5. Standalone mode port conflict or missing port flag

- `main.mjs` exits unless `ANTIGRAVITY_SIDECAR_WEB_PORT` is set or `--standalone-port=<port>` is passed.
- Pass `--standalone-port=0` to auto-bind an available port:

```sh
node packages/rex-superagent-ui-antigravity/sidecars/rex_board/main.mjs --standalone-port=0
```

### 6. `ghostty-web` 404 or missing vendor assets

- Run `pnpm install && pnpm build` at the repo root so `sync-vendor.mjs` copies `ghostty-web.umd.cjs` and `ghostty-vt.wasm` into `web/vendor/` and builds OpenCode's `dist/` artifacts.

### 7. DSH plugin missing or the status pill does not appear

- Confirm DSH satisfies `^0.3.0-rc.2` and that the `rex-superagent-ui` row is enabled in DSH **Plugins**; after changing source or vendor files, toggle that row (or restart DSH) to recompose.
- The status pill appears only when the current session has managed subagents; staying hidden otherwise is expected. Check `subagent_ctl.py list --json` for a record whose `conversation_id` equals the current `$DSH_SESSION_ID`.
- If the board server fails to start, look for the `[rex-superagent-ui] Rex Subagents board server unavailable` warning in DSH logs; common causes are missing `vendor/` (re-run `sync-vendor.mjs`) or blocked port binding.

### 8. DSH board page returns 403 or API returns 401

- The board generates a new random token on every plugin activation, so old direct links expire; reopen from the status pill, `/rex-board`, the shortcut, or the current shell's `$DSH_REX_BOARD_URL`.
- Pages need `?token=<hex48>` and API calls need the `x-rex-board-token` header; the board's `app.js` adds it automatically, but manual `curl` calls must include it explicitly.

### 9. OpenCode still behaves like the old build after updating the plugin

- `packages/rex-superagent-ui-opencode` bundles the board UI (`web/app.js`, etc.) inside `server.js`, and the background `opencode-cli serve --service` process may keep the previously loaded module cached across plugin disable/enable toggles.
- Run `opencode service restart`, then reopen or reload the **Rex Subagents** panel in OpenCode Desktop so both the backend and embedded frontend load from disk. (Restarting briefly disconnects sessions attached to that background server.)
