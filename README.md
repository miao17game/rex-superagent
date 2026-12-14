<div align="center">

<img src="packages/rex-superagent-ui-antigravity/assets/logo.svg" alt="Rex Superagent Logo" width="88" height="88" />

# Rex Superagent

**Build your own specialized AI coding agent cluster on top of [Rex](https://www.superlogical.com/rex) interactive terminals — assign distinct roles to `OpenCode`, `Codex`, `Claude Code`, `Pi`, or custom CLIs, and customize your dev workflow with live Ghostty panels embedded in OpenCode Desktop, Antigravity, and DeepSeek Harness Desktop.**

[![Node >= 20](https://img.shields.io/badge/Node-%3E%3D20.0-339933?style=flat-square&logo=node.js&logoColor=white)](package.json)
[![pnpm >= 9](https://img.shields.io/badge/pnpm-%3E%3D9.0-F69220?style=flat-square&logo=pnpm&logoColor=white)](pnpm-workspace.yaml)
[![Python >= 3.7](https://img.shields.io/badge/Python-%3E%3D3.7%20stdlib-3776AB?style=flat-square&logo=python&logoColor=white)](packages/rex-superagent-skill/scripts/subagent_ctl.py)
[![Platform](https://img.shields.io/badge/Platform-macOS%20%7C%20Linux-1E293B?style=flat-square)](docs/deployment.md)

**English** · [简体中文](README.zh-CN.md)

</div>

---

**Rex Superagent** builds on Rex's interactive PTY capabilities to turn individual coding CLIs into a **role-specialized, composable agent cluster**. Instead of forcing one agent or one workflow to do everything, you define each CLI's role, model, guardrails, and CLI flags in config, spin up collaborative agent teams inside persistent Rex terminals, and customize how you observe and steer them — whether through visible Rex tabs/splits or live Ghostty terminals embedded directly inside **OpenCode Desktop**, **Antigravity**, and **DeepSeek Harness**.

---

## Live Host Experience

### OpenCode Desktop (`rex-superagent-ui-opencode`)

Native OpenCode V2 Desktop plugin featuring an embedded `WebContentsView` side panel, a live `ComposerPill` status summary above the input bar, command palette & `/rex-board` slash command (`Ctrl+Meta+R` on macOS / `Ctrl+Alt+R` on Linux), host theme synchronization, and per-conversation filtering.

<p align="center">
  <img src="docs/assets/ui-opencode.jpg" alt="Rex Subagents embedded in OpenCode Desktop" width="100%" />
</p>

### Antigravity App (`rex-superagent-ui-antigravity`)

Zero-dependency Sidecar plugin exposing both an **Auxiliary Pane** (`/`) and a full **Sidebar** (`/full`), with one-click navigation pills (`sidecar://rex-superagent-ui/rex_board/`), automatic `--detached` background block routing, and a real-time `ghostty-web` WASM terminal.

<p align="center">
  <img src="docs/assets/ui-antigravity.jpg" alt="Rex Subagents Sidecar in Antigravity App" width="100%" />
</p>

### DeepSeek Harness Desktop (`rex-superagent-ui-dsh`)

A DSH Desktop host plugin: a `Rex Subagents` status pill below the composer, the `/rex-board` command and desktop shortcut (macOS `⌥⌘R` / Windows, Linux `Ctrl+Alt+R`), a system-prompt + `DSH_REX_BOARD_URL` session binding, and the live board in its own right-sidebar tab (also reachable from a card on the right-sidebar guide page).

<p align="center">
  <img src="docs/assets/ui-dsh.jpg" alt="Rex Subagents board in the DeepSeek Harness Desktop right sidebar with the status pill" width="100%" />
</p>

---

## Core Capabilities

| Capability | What Rex Superagent Delivers |
| :--- | :--- |
| **Composable Agent Cluster** | Specialize each CLI (`OpenCode`, `Codex`, `Claude Code`, `Pi`, or custom CLIs) by role, avoid-list, prefix, flags, and default model in `~/.rex-superagent/agents.json` |
| **Live Interactive Terminals** | Every subagent runs in a real Rex PTY streamed over Unix Socket RPC (`rex.data.terminal.v1`) into a `ghostty-web` WASM canvas — watch, type, paste, or `Ctrl+C` at any time |
| **Human-in-the-Loop Control** | Instant `waiting_approval` detection with inline keyboard/IME input and one-step `approve`, letting you steer agents freely without killing their sessions |
| **Completion Contract (`done_file`)** | Explicit `--auto-done` completion contract + non-blocking background `watch` wakeup so multi-agent pipelines advance only when builds, tests, and background tasks truly finish |
| **Hackable Host Ergonomics** | Runs silently as `--detached` blocks inside desktop UI hosts, opens visible tabs/splits in pure CLI workflows, and lets you plug in custom agents or swap hosts freely |
| **Managed Session Isolation** | Enforces strict `<Prefix> - <Topic>` boundaries so user-owned personal terminal tabs are never modified or closed by default |

---

## Architecture & Packages

<p align="center">
  <img src="docs/assets/architecture.svg" alt="Rex Superagent System Architecture" width="100%" />
</p>

This repository is structured as a `pnpm` monorepo with five focused packages:

| Package | Name & Role | Key Tech & Entry Points |
| :--- | :--- | :--- |
| [`packages/rex-superagent-skill`](packages/rex-superagent-skill/README.md) | **Orchestration Core** — Config-driven `SKILL.md` rules, default agent roster, and CLI controller | Python `>= 3.7` stdlib only (`subagent_ctl.py`), `config/agents.default.json`, `~/.local/state/rex-superagent/registry.json` |
| [`packages/rex-superagent-board`](packages/rex-superagent-board/package.json) | **Shared Board Engine** — Unified HTTP/RPC backend, Rex Unix Socket client, and terminal UI | Node.js `>= 20`, `ghostty-web` (`^0.4.0`), `src/backend.mjs`, `src/rex_rpc.mjs`, `web/` |
| [`packages/rex-superagent-ui-antigravity`](packages/rex-superagent-ui-antigravity/README.md) | **Antigravity Sidecar Plugin** — Self-contained Sidecar bundle + vendor assets + host rules | `sidecar_sdk`, Aux Pane (`/`) & Sidebar (`/full`), `rules/AGENTS.md`, `sync-vendor.mjs` |
| [`packages/rex-superagent-ui-opencode`](packages/rex-superagent-ui-opencode/package.json) | **OpenCode Desktop V2 Plugin** — Embedded desktop side panel, status pills, and session hooks | `@opencode/plugin`, SolidJS, Electron `WebContentsView`, `ComposerPill`, `Command`, `LinkHandler` |
| [`packages/rex-superagent-ui-dsh`](packages/rex-superagent-ui-dsh/README.md) | **DeepSeek Harness Desktop Plugin** — Status pill, `/rex-board` command, shortcut, prompt injection, and a dedicated right-sidebar board tab | DSH bundle (Host + Client), dedicated loopback board server, `client.js`, `sync-vendor.mjs` |

> **Self-contained deployment**: When installed via `pnpm install:local`, the skill runs on pure Python 3 stdlib, the Antigravity plugin bundles `ghostty-web` vendor assets without needing `node_modules`, and the OpenCode plugin compiles into `dist/server.js`, `dist/rpc.js`, and `dist/gui-experimental.cjs`. The DSH plugin is installed as a local directory through DSH Desktop's **Plugins > Add plugin**, with its `vendor/` assets synced by `pnpm build` (or `pnpm install:local`).

---

## How Orchestration Works

<p align="center">
  <img src="docs/assets/lifecycle.svg" alt="Rex Superagent Dispatch and Completion Contract Lifecycle" width="100%" />
</p>

### 1. Config-Driven Specialist Routing

Before dispatching work, the main agent queries `subagent_ctl.py agents --json` rather than relying on hardcoded prompts. Defaults live in [`agents.default.json`](packages/rex-superagent-skill/config/agents.default.json) and merge field-by-field with `~/.rex-superagent/agents.json` (or `$REX_SUPERAGENT_CONFIG`):

| Agent | Prefix | Enabled | Default Specialty | Avoid |
| :--- | :---: | :---: | :--- | :--- |
| `opencode` | `OC` | Yes | Day-to-day code edits, small/medium features, targeted fixes, terminal tasks | Docs, architecture design, complex exploration |
| `codex` | `Cdx` | Yes | Complex local logic, API design, hard refactors (`workspace-write` sandbox + network; `--yolo` opt-in) | Documentation deliverables, code review |
| `claude-code` | `CC` | Yes | Complex architecture, deep debugging, cross-module reasoning, code review | Routine edits, narrow mechanical changes |
| `pi` | `Pi` | Yes | Technical specs, documentation, analysis, summaries & reports | Direct code editing |
| `deepseek-harness` | `DSH` | No | Standby — enabled via config or `--allow-disabled` | Disabled by default |
| `antigravity` | `Agy` | No | Standby — enabled via config or `--allow-disabled` | Disabled by default |

<details>
<summary>Example: Override models, roles, or enable standby agents in <code>~/.rex-superagent/agents.json</code></summary>

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "Core module refactoring and high-complexity algorithms"
    },
    "pi": {
      "enabled": true,
      "avoid": "Direct production code edits"
    },
    "deepseek-harness": {
      "enabled": true,
      "role": "Secondary root-cause investigation and comparative runs",
      "avoid": "Documentation"
    }
  }
}
```

Model resolution order: explicit `--model` flag > configured `default_model` > CLI native default.

</details>

### 2. Completion Contract & Workspace Hygiene

- **Reliable Async Wakeup**: Passing `--auto-done` on `spawn` or `send` appends a `[Completion Contract]` to the prompt and generates a dedicated `done_file`. A background `watch <block_id> --done-file <path> --json` process blocks until the subagent writes its final summary — eliminating false-idle wakeups while still surfacing `waiting_approval` immediately.
- **Zero Untracked Files**: Long prompts (`>= 200` chars or multiline) and completion marker files are staged inside a **gitignored** workspace directory (`.tmp > .temp > logs > tmp > temp`). If none is ignored in a Git repo, `subagent_ctl.py` fails safely instead of polluting `git status`.
- **Shared Live Board**: Both the CLI controller and the UI plugins read and merge `~/.local/state/rex-superagent/registry.json` (locked atomically via `fcntl.flock` + `os.replace`) with live Rex PTY state, letting you switch between **Current Conversation**, **Managed**, and **All** scopes, toggle **Exited** tasks on/off, and tweak relative terminal `fontSize` / `lineHeight`.

---

## Quick Start

### Prerequisites

- **OS**: macOS (Apple Silicon / Intel) or Linux (including headless / `systemd --user`)
- **Runtime**: `node >= 20.0.0`, `pnpm >= 9.0.0`, `python3 >= 3.7` (stdlib only)
- **Rex**: Running Rex Server (`rex` CLI + Unix socket `server.sock`, auto-discovered or overridden via `REX_BIN` / `REX_UNIX_SOCKET`)
- **Subagent CLIs**: Any combination of `opencode`, `codex`, `claude`, `pi` installed on `PATH`

### Install, Build & Test

```sh
# 1. Install workspace dependencies
pnpm install

# 2. Sync host vendor assets and build OpenCode plugin bundles
pnpm build

# 3. Run all package test suites (Skill + Board + OpenCode + Antigravity + DeepSeek Harness)
pnpm test
```

### Deploy Locally

The unified installer (`scripts/install.mjs`) deploys the skill, initializes `~/.rex-superagent/agents.json` (without overwriting existing user config), installs the Antigravity and OpenCode host UI plugins, and syncs the DSH plugin assets (the DSH profile is managed by DSH itself; install the plugin from DSH Desktop's **Plugins > Add plugin**):

```sh
# Standard self-contained copy install (Skill + Antigravity + OpenCode + DSH plugin assets)
pnpm install:local

# Symlink install for active local development (edits take effect immediately)
pnpm install:link

# Preview planned changes without touching disk
node ./scripts/install.mjs --dry-run
```

<details>
<summary>Selective installs, force updates, custom paths, and standalone UI dev server</summary>

```sh
# Install only for OpenCode Desktop or only for Antigravity
node ./scripts/install.mjs --only=ui --host=opencode --force
node ./scripts/install.mjs --only=ui --host=antigravity --force

# Sync DSH plugin assets and print install instructions (then pick packages/rex-superagent-ui-dsh in DSH Desktop > Plugins > Add plugin)
node ./scripts/install.mjs --only=ui --host=dsh

# Install only the skill (or reuse in ~/.claude/skills, ~/.codex/skills, etc.)
node ./scripts/install.mjs --only=skill --link --skills-dir=~/.claude/skills

# Replace existing skill/plugin directories (never overwrites ~/.rex-superagent/agents.json)
pnpm install:local -- --force

# Explicitly reset ~/.rex-superagent/agents.json back to agents.default.json
pnpm install:local -- --force --reset-config

# Uninstall installed skill and Antigravity / OpenCode plugins (keeps user agents.json; remove the DSH plugin in DSH Plugins)
pnpm uninstall:local

# Run the standalone live board UI without a host app (http://127.0.0.1:4319)
pnpm dev:ui
```

Default installation paths:
- **Skill**: `~/.agents/skills/rex-superagent`
- **Antigravity Plugin**: `~/.gemini/config/plugins/rex-superagent-ui`
- **OpenCode Plugin**: `~/.config/opencode/plugins/rex-superagent-ui`
- **DSH Plugin**: Not copied into the DSH profile; pick `packages/rex-superagent-ui-dsh` in DSH Desktop **Plugins > Add plugin** (DSH links the local directory)
- **Agent Config**: `~/.rex-superagent/agents.json`

</details>

---

## CLI Cheatsheet (`subagent_ctl.py`)

```sh
CTL=~/.agents/skills/rex-superagent/scripts/subagent_ctl.py

# Check live agent routing config & active managed subagents
python3 "$CTL" agents --json
python3 "$CTL" list --json

# Spawn a detached background subagent with Completion Contract (recommended for desktop UI hosts)
python3 "$CTL" spawn --agent codex --cwd /path/to/repo --topic DeepAudit \
  --detached --wait-ready --auto-done --task "Audit race conditions and add unit tests" --json

# Spawn a visible tab in the Rex desktop window (default CLI behavior)
python3 "$CTL" spawn --agent opencode --cwd /path/to/repo --topic EditRouter \
  --wait-ready --auto-done --task "Implement route validation" --json

# Wait asynchronously for real completion or approval prompt
python3 "$CTL" watch <block_id> --done-file <done_file_path> --timeout 600 --json

# Reuse an idle subagent, inspect output, approve a gate, or stop/close
python3 "$CTL" send <block_id> --task "Add edge-case tests" --auto-done --json
python3 "$CTL" inspect <block_id> --json
python3 "$CTL" approve <block_id> --json
python3 "$CTL" stop <block_id> --close
```

---

## Documentation

- [Installation, Environment Variables & Troubleshooting](docs/deployment.md)
- [`@bigmogician/rex-superagent-skill` Reference](packages/rex-superagent-skill/README.md)
- [`@bigmogician/rex-superagent-ui-antigravity` Reference](packages/rex-superagent-ui-antigravity/README.md)
- [`@bigmogician/rex-superagent-ui-dsh` DeepSeek Harness Desktop plugin reference](packages/rex-superagent-ui-dsh/README.md)
- [简体中文 README](README.zh-CN.md) · [简体中文部署指南](docs/deployment.zh-CN.md)
