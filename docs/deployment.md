# Installation & Deployment Guide

**English** · [简体中文](deployment.zh-CN.md) · [Back to README](../README.md)

This guide covers the complete deployment workflow for `rex-superagent` — including environment prerequisites, copy vs. symlink installation modes for the skill and both host UI plugins (**Antigravity** and **OpenCode Desktop**), externalized agent configuration, custom install paths, environment variables, verification, and troubleshooting.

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

The root installer [`scripts/install.mjs`](../scripts/install.mjs) handles the skill, `~/.rex-superagent/agents.json` initialization, and UI plugins for Antigravity and OpenCode Desktop. When UI plugins are included, it automatically syncs `ghostty-web` static assets for Antigravity and builds the `dist/` bundles for OpenCode.

| Aspect | Copy Install (`pnpm install:local`) | Symlink Dev Install (`pnpm install:link`) |
| :--- | :--- | :--- |
| **Underlying Command** | `node ./scripts/install.mjs` | `node ./scripts/install.mjs --link` |
| **Best For** | Stable daily usage and self-contained deployment | Active local development on skill rules, Python CLI, board, or host plugins |
| **Skill Install** | Copies `SKILL.md`, `scripts/subagent_ctl.py` (`0755`), and `config/agents.default.json` | Creates a symlink to `packages/rex-superagent-skill` |
| **Agent Config** | Runs `init-config` to create `~/.rex-superagent/agents.json`; skips if it already exists | Same; `--force` never overwrites existing config |
| **Antigravity Plugin** | Copies `plugin.json`, `assets`, `rules`, and `sidecars` (with `web/vendor/`) to `~/.gemini/config/plugins/rex-superagent-ui` (excludes `node_modules`, `tests`, `.tmp`, etc.) | Creates a symlink `~/.gemini/config/plugins/rex-superagent-ui` -> `packages/rex-superagent-ui-antigravity` |
| **OpenCode Plugin** | Builds and copies `package.json` + `dist/` (`server.js`, `rpc.js`, `gui-experimental.cjs`) to `~/.config/opencode/plugins/rex-superagent-ui` | Builds `dist/` and creates a symlink `~/.config/opencode/plugins/rex-superagent-ui` -> `packages/rex-superagent-ui-opencode` |
| **Updating** | Re-run with `--force` after pulling/editing (preserves `~/.rex-superagent/agents.json`) | Code edits take effect immediately (re-run `pnpm build` when `board` web assets or OpenCode TS sources change) |
| **Repo Dependency** | Fully self-contained; moving or deleting the repo does not affect installed instances | Depends on the repository path staying intact |

### Standard Copy Install (Recommended for Daily Use)

```sh
pnpm install:local
```

Default installation targets:

- **Skill**: `~/.agents/skills/rex-superagent`
- **Antigravity Plugin**: `~/.gemini/config/plugins/rex-superagent-ui` *(maps from `packages/rex-superagent-ui-antigravity`; must keep the `rex-superagent-ui` folder name locally because `plugin.json` `name` and `sidecar://rex-superagent-ui/rex_board/` routes depend on it)*
- **OpenCode Plugin**: `~/.config/opencode/plugins/rex-superagent-ui` *(maps from `packages/rex-superagent-ui-opencode`)*
- **Agent Config**: `~/.rex-superagent/agents.json` *(initialized from `config/agents.default.json` on first install; overridable via `REX_SUPERAGENT_CONFIG` or `--config-path`)*

Why does the Antigravity Sidecar run without `node_modules` after copy install?

- `rex_board` uses only Node.js built-in modules (`node:http`, `node:crypto`, `node:fs`, etc.) plus Antigravity's built-in `sidecar_sdk`, with zero third-party server npm dependencies.
- Its only browser dependency is `ghostty-web`. Before copying, `install.mjs` runs `sync-vendor.mjs` to bundle `ghostty-web.umd.cjs` and `ghostty-vt.wasm` into `sidecars/rex_board/web/vendor/`. At runtime `resolveGhosttyDir()` loads directly from `web/vendor/`.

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

`SKILL.md` is config-driven: before dispatching tasks, the main agent runs `subagent_ctl.py agents --json`. Edit `~/.rex-superagent/agents.json` to customize any agent field-by-field (omitted fields inherit from `packages/rex-superagent-skill/config/agents.default.json`):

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
| `--host=antigravity\|opencode\|all` | Select which UI host plugin(s) to install or uninstall | `all` |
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

# Install only the skill to a custom directory with a custom config path
node ./scripts/install.mjs --only=skill --skills-dir=~/custom-skills --config-path=~/custom-agents.json --force

# Uninstall skill and both host plugins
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
| `ANTIGRAVITY_CONVERSATION_ID` | `subagent_ctl.py`, `backend.mjs` | Unset | Current Antigravity conversation ID used when `REX_SUPERAGENT_CONVERSATION_ID` is unset |
| `OPENCODE_SESSION_ID` | `subagent_ctl.py`, `backend.mjs`, `ui-opencode` | Unset | Current OpenCode session ID fallback |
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

This runs test suites across all 4 packages:

- `packages/rex-superagent-skill`: Python syntax check (`py_compile`), `--help` check, and 11 `unittest` cases in `tests/test_subagent_ctl.py`.
- `packages/rex-superagent-board`: `sync-vendor` + 10 test groups in `tests/test_server.mjs`.
- `packages/rex-superagent-ui-antigravity`: `sync-vendor` + 11 test groups in `tests/test_server.mjs` (including `sidecar_sdk` mount test when installed locally).
- `packages/rex-superagent-ui-opencode`: `scripts/build.mjs` + 5 plugin tests in `tests/test_plugin.mjs` (build artifacts, server/RPC hooks, GUI main & window sandboxes, desktop session sync lifecycle, and in-memory board routes).

### 5.2 Verify Installed Skill & Agent Config

```sh
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py --help
python3 ~/.agents/skills/rex-superagent/scripts/subagent_ctl.py agents --json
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
# Expected: {"ok":true,"rexAvailable":true,"conversationId":""}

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
