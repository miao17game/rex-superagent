# @bigmogician/rex-superagent-skill

**English** · [简体中文](README.zh-CN.md)

The Rex Superagent orchestration skill package. Combines config-driven orchestrator rules (`SKILL.md`), a default agent cluster template (`config/agents.default.json`), and a zero-dependency Python 3 standard-library controller (`scripts/subagent_ctl.py`) to discover, spawn, reuse, dispatch, and watch CLI subagents inside Rex interactive terminals.

## Package Structure

```text
packages/rex-superagent-skill/
├── package.json                  # Package metadata & test script
├── SKILL.md                      # Skill declaration (no auto-load) & config-driven rules
├── config/
│   └── agents.default.json       # Default agent roles, prefixes, flags & enabled state
├── scripts/
│   └── subagent_ctl.py           # Python >= 3.7 controller (stdlib only)
├── tests/
│   └── test_subagent_ctl.py      # Python unittest suite (16 test cases)
├── README.md
└── README.zh-CN.md
```

Run syntax checks, CLI smoke check, and unit tests:

```sh
# From repository root
pnpm --filter @bigmogician/rex-superagent-skill test

# Or directly in this package
python3 -m py_compile scripts/subagent_ctl.py \
  && python3 scripts/subagent_ctl.py --help > /dev/null \
  && python3 -m unittest tests/test_subagent_ctl.py
```

`tests/test_subagent_ctl.py` runs 16 unit tests covering default config loading & `agents --json`, home path & `REX_SUPERAGENT_CONFIG` overrides, field-level partial merges & managed label matching, CLI/model/`--yolo` overrides, disabled agents & `--allow-disabled` / legacy flags, custom agents, `spawn` visible-tab default vs `--detached`, `init-config` preservation & `--force` reset, invalid/unreadable config fallback without overwriting user bytes, and `conversation_id` precedence (`--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`).

## Externalized Agent Cluster Config

`SKILL.md` is config-driven: before dispatching tasks, the main agent runs `subagent_ctl.py agents --json` and uses the live effective roster rather than hardcoded tables.

- **Default Template**: `config/agents.default.json` (`version: 1`) defines `opencode`, `codex`, `claude-code`, `pi`, `deepseek-harness`, and `antigravity` with `enabled`, `prefix`, `role`, `avoid`, `cli`, `yolo_cli` (`codex`), `model_flag`, and `default_model`.
- **User Config Path**: Defaults to `~/.rex-superagent/agents.json` (overridable via `REX_SUPERAGENT_CONFIG`, supports `~/`).
- **Merge & Fallback**: Performs field-level merges per agent, filling omitted fields from `config/agents.default.json`, and supports defining complete custom agents. On missing, unreadable, or invalid JSON/fields, the controller warns on `stderr` and falls back to defaults without touching the original file.
- **Initialize & Reset**: `init-config` creates the default config and skips if it already exists (`status: "skipped"`). Pass `init-config --force` to reset. `scripts/install.mjs` runs `init-config` automatically when installing the skill; installer `--force` only replaces skill/plugin directories and never resets config unless `--reset-config` is passed.
- **Model Precedence**: `spawn --model` > effective `default_model` > CLI's native default.

Example `~/.rex-superagent/agents.json` override (only specify fields you want to change):

```json
{
  "version": 1,
  "agents": {
    "codex": {
      "default_model": "gpt-5.4",
      "role": "Complex local logic, API design, and high-difficulty refactoring"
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

## Session Resolution & Managed Boundaries

### Rex CLI Discovery Order

`subagent_ctl.py` locates the `rex` CLI in this order (explicitly excluding `/Applications/Rex.app/Contents/MacOS/Rex` on macOS):

1. `REX_BIN` environment variable
2. `PATH`
3. macOS: `~/Library/Application Support/com.superlogical.rex/RexServer/Versions/Current/Rex Server.app/Contents/MacOS/rex` and `Versions/*` (descending) -> `~/.local/bin/rex` -> `/opt/homebrew/bin/rex` -> `/usr/local/bin/rex`
4. Linux / other POSIX: `~/.local/bin/rex` -> `/usr/local/bin/rex` -> `/usr/bin/rex` -> `/bin/rex`

### Session Resolution Order

Applies to `list`, `spawn`, and `stop --all`:

1. Explicit `--session`
2. Explicit `--cwd` matched against existing session block paths (including parent Git repo root)
3. Current `$REX_BLOCK` session (`rex whoami --json`)
4. Current working directory `pwd` matched against existing sessions
5. `spawn` only: if none matched, creates a new Rex session named after the directory (`list` returns `session_source: "none"` without creating a session)

Single-block commands (`inspect`, `send`, `wait`, `watch`, `approve`, `stop <block_id>`) resolve the owning session automatically via `rex block inspect`.

### Managed Naming Rules

Managed subagent labels follow `<Prefix> - <Topic>`, using prefixes from the active config (`agents --json`). Defaults:

- `claude-code` -> `CC`
- `codex` -> `Cdx`
- `opencode` -> `OC`
- `pi` -> `Pi`
- `deepseek-harness` -> `DSH` (disabled by default; allow via `--allow-disabled` or `--allow-dsh`)
- `antigravity` -> `Agy` (disabled by default; allow via `--allow-disabled` or `--allow-antigravity`)

Personal user tabs or manually renamed windows are treated as `unmanaged`: `list` filters them out, and `send` / `approve` / `stop` refuse them unless `--allow-unmanaged` is passed.

## `subagent_ctl.py` Subcommand Cheatsheet

Every subcommand supports `--json` and `<subcommand> --help`.

| Subcommand | Purpose | Key Flags & Defaults |
| :--- | :--- | :--- |
| `agents` | Return active merged agent cluster config | `--json` (`version`, `config_path`, `config_exists`, `agents`) |
| `init-config` | Initialize user agent config without overwriting existing files | `--path <path>`, `--force` (reset to template), `--json` |
| `list` | List managed subagents and status (`idle` / `busy` / `waiting_approval` / `error` / `exited`) | `--session`, `--cwd`, `--agent`, `--lines` (default 12), `--include-unmanaged`, `--include-antigravity`, `--include-self` |
| `inspect <block_id>` | Inspect process tree, child PIDs, cwd, and tail output | `--session`, `--lines` (default 40) |
| `spawn` | Create a managed subagent and optionally dispatch initial task | `--agent` (required), `--cwd`, `--topic` / `--label`, `--model`, `--yolo`, `--allow-disabled`, `--conv-id`, `--wait-ready` (`--ready-timeout` 30s), `--task` / `--task-file`, `--auto-done` / `--done-file`, `--wait` (`--timeout` 180s), `--window` (default), `--detached` (`--cols` 120, `--rows` 36), `--split right\|left\|above\|below --target-block <id>` |
| `send <block_id>` | Send follow-up prompt to an existing `idle` managed subagent | `--task` / `--task-file`, `--auto-done` / `--done-file`, `--conv-id`, `--force`, `--wait`, `--allow-unmanaged` |
| `wait <block_id>` | Synchronously poll short tasks until `idle` or `exited` | `--timeout` (default 180s), `--interval` (default 2s), `--lines` (default 40) |
| `watch <block_id>` | Watch for true completion for background async wakeup | `--done-file` (recommended), `--timeout` (default 600s), `--interval` (default 2s), `--debounce` (default 6s), `--ignore-children`, `--lines` (40). Exits `0` on completion, `2` on timeout/error/`waiting_approval` |
| `approve <block_id>` | Approve a `waiting_approval` trust/permission prompt | `--text`, `--key` (default `enter`), `--allow-unmanaged` |
| `temp-dir` | Resolve & create gitignored workspace temp dir | `--cwd`; checks `.tmp` > `.temp` > `logs` > `tmp` > `temp` via `git check-ignore` |
| `stop [block_ids...]` | Interrupt (`Ctrl+C`) or close managed blocks | `--close`, `--all`, `--agent`, `--idle-only`, `--session`, `--cwd`, `--allow-unmanaged` |

Long-prompt protection: prompts containing newlines or length `>= 200` chars are written to `<temp_dir>/rex-task-<ts>-<pid>.md` and referenced via a single-line instruction so TUIs never drop lines or submit prematurely (falls back to bracketed paste if no gitignored temp dir exists).

## `registry.json` & Completion Contract (`done_file`)

### 1. Shared Task Registry (`registry.json`)

- **Path**: `~/.local/state/rex-superagent/registry.json` (overridable via `REX_SUPERAGENT_REGISTRY`).
- **Concurrency Safety**: Protected by `fcntl.flock` on `<registry>.lock` and written atomically via temp file `fsync` + `os.replace`.
- **Incremental Updates**: `spawn`, `send`, `watch`, `approve`, and `stop` merge event metadata into the `block_id` record without clobbering earlier `cwd` or `topic` fields.
- **Fields**: `block_id`, `session_id`, `window_id`, `placement`, `label`, `topic`, `agent_type`, `cwd`, `model`, `conversation_id` (`--conv-id` > `REX_SUPERAGENT_CONVERSATION_ID` > `DSH_SESSION_ID` > `ANTIGRAVITY_CONVERSATION_ID` > `OPENCODE_SESSION_ID`), `task_summary` (up to 240 chars), `done_file`, `done_detected`, `last_action`, `status_hint`, `created_at`, `updated_at`, `closed`.

### 2. Completion Contract (`done_file`)

1. Pass `--auto-done` (or `--done-file <path>`) on `spawn` or `send`. `--auto-done` allocates `rex-done-<agent>-<ts>-<pid>.json` inside a gitignored workspace temp directory.
2. The controller appends `[Completion Contract]` to the prompt, instructing the subagent to write a concise JSON/text summary only after all builds, tests, and background processes finish.
3. Run `watch <block_id> --done-file <path> --json` in the background:
   - Once the file exists with size `> 0`, waits `0.5s`, reads content, and exits `0` (`completed: true, reason: "done_file"`).
   - If `waiting_approval` is observed for 2 consecutive polls, exits `2` early (`completed: false, reason: "waiting_approval"`) so the host can intervene.
   - Without `--done-file`, falls back to debounced idle detection (`status == "idle"`, no active child processes unless `--ignore-children`, stable tail for `--debounce` seconds).
