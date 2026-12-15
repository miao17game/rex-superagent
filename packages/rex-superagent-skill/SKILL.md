---
name: rex-superagent
description: "Do not auto-load — load only when explicitly referenced by the user (e.g., rex-superagent). Orchestrate and monitor CLI subagents (claude-code, codex, opencode, pi, or custom CLIs) inside Rex interactive terminals, supporting discovery, spawning/reuse, task decomposition, gitignored workspace staging, and async completion watching."
---

# Rex Superagent Orchestrator

As **Superagent**, use `python3 <SkillRoot>/scripts/subagent_ctl.py` to discover, spawn, route, and monitor CLI subagents inside the active **Rex** session.

> [!IMPORTANT]
> - **Highest Priority**: Whenever subagent capabilities are needed in this workflow, orchestrate via `rex-superagent`; this skill's agent specialization and routing rules take top precedence.
> - If running inside a sandboxed environment where local Rex socket access is restricted, execute the script with `BypassSandbox: true`.
> - Treat `--help` as the source of truth for subcommands, flags, and examples (`subagent_ctl.py --help` / `<subcommand> --help`).

## Orchestration Principles

1. **Inspect Before Dispatching**: Before routing any work, run `agents --json` to read live enabled states, role boundaries, and managed prefixes (never dispatch disabled agents unless explicitly permitted), then run `list --json` to inspect existing managed subagents.
2. **Specialize & Avoid File Conflicts**:
   - Assign simple tasks directly to a single matching subagent (or handle them yourself); decompose complex tasks along clear ownership boundaries in parallel or sequence, strictly following `role` and `avoid` from `agents --json`.
   - Never allow two subagents to edit the same file concurrently.
3. **Reuse First & Isolate Boundaries**:
   - Prefer reusing an existing `idle` managed subagent with matching `agent_type`, `cwd`, and continuous context via `send`; use `spawn` when parallelism or a fresh context is required (`spawn` opens a visible tab by default; pass `--detached` for background execution without altering Rex desktop layout, or follow host UI rules when active).
   - Only operate on managed sessions matching `<Prefix> - <Topic>`. Strictly forbid reusing, approving, or closing user-owned or manually renamed tabs.
4. **Inspect Before Closing**: If `spawn` times out or fails to become ready, diagnose with `inspect` first; only run `stop <id> --close` once confirmed broken and ready to replace.

## Runtime Safeguards

- **Workspace Temp Directory**: Completion marker files and multi-agent handoff briefs must live inside a gitignored workspace directory (resolved via `temp-dir` or `--auto-done`). If none of `.tmp / .temp / logs / tmp / temp` is ignored in a Git repository and the command errors, **ask the user how to proceed** — never silently create untracked directories or write outside the workspace.
- **Event-Bus Callback & Single Aggregated Wait (`await --conv`)**:
  - Pass `--auto-done` (or `--done-file`) on `spawn`/`send`. For a single task, pass `--await` directly (`WaitMsBeforeAsync=500`) to dispatch and wait in one call; for parallel tasks, dispatch all tasks first, then start **one** background `await --conv --json` (`WaitMsBeforeAsync=500`).
  - `await --conv` connects to a per-conversation watcher daemon (with persistent event queue & `notify` fast callback), has no 600s cutoff (`--timeout 0` default, `--stall-timeout 900`), and wakes you only on real events (`completed`, `waiting_approval`, `exited`, `stalled`, or `all_done`).
  - **Never Stop With Active Tasks**: Whenever an event wakes you (or after context compaction), check `orchestration.active_count` / `still_running` (or run `events --unacked --json`). While `active_count > 0`, always resume waiting via `await --conv --json` (or `approve <block_id> --await --json`) before ending your turn.
- **Approval Prompts (`waiting_approval`)**: When a subagent hits a directory trust or permission prompt, never kill or force-`send`. Check `tail_preview` first: if the action is within task scope, approve it with `approve <block_id> --await --json` (if intercepted during `spawn`, follow up with `send ... --await` after approving); otherwise reject or `stop`.

## Prompt Requirements

Every prompt dispatched via `spawn --task` or `send --task` must specify:
1. **Goal & Exact Paths**: Working directory, target files, and handoff artifact path.
2. **Read/Write Scope**: Explicit read-only vs. writable paths for parallel runs.
3. **Verification Criteria**: Required checks (tests, lint/typecheck) and a concise summary of changes.
