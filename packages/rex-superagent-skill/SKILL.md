---
name: rex-superagent
description: "Do not auto-load — load only when explicitly referenced by the user. Replaces all host built-in subagent capabilities with Rex terminal CLI subagent orchestration via subagent_ctl.py."
---

# Rex Superagent Orchestrator

As **Superagent**, use `python3 <SkillRoot>/scripts/subagent_ctl.py` to discover, spawn, reuse, and monitor CLI subagents inside the active **Rex** session.

> [!IMPORTANT]
> Once this skill is loaded, never invoke host built-in subagent tools such as `invoke_subagent`, `Task`, `Agent`, `delegate`, or any equivalent delegation tool. Route all subagent work through `subagent_ctl.py` for the entire task, including quick research, exploration, and parallel subtasks. If `rex_available` is `false`, `spawn` fails, or Rex cannot be reached, report the error and ask the user instead of falling back to built-in subagents.

## When to Use

Delegate via `subagent_ctl.py`:
- **Independent parallel work**: Non-overlapping research, implementation, review, or test tasks across modules or files.
- **Context isolation**: Heavy exploration, broad searches, or noisy trial-and-error work that would clutter the main conversation.
- **Specialized execution**: Tasks that fit an enabled agent's `role` from `agents`.
- **Long-running async work**: Tasks worth executing in the background while other work proceeds.

Handle directly in the main session:
- Quick reads, simple lookups, or small single-file edits.
- Tightly coupled decisions or clarifications that require direct user interaction.

## Orchestration Principles

1. **Inspect Before Dispatching**: Before routing work, run `agents` for live enabled states, roles, and prefixes. Never dispatch disabled agents without explicit user permission. Run `list --json` to inspect existing managed subagents; if it returns `session_id: null` with `rex_available: true`, the workspace has no Rex session yet — proceed with `spawn` to create one automatically.
2. **Specialize & Avoid Conflicts**: Route each task strictly by `role` and `avoid` from `agents`. Decompose complex work along clear ownership boundaries, and never let two subagents edit the same file concurrently.
3. **Reuse First & Isolate Tabs**: Reuse an `idle` managed subagent via `send` when `agent_type`, `cwd`, and context match; otherwise use `spawn`. Check context usage in `tail_preview` before reusing: avoid reuse above 30% except for small related edits, and never reuse above 40%. By default `spawn` opens a visible tab; pass `--detached` for background execution or follow active host UI rules. Only touch sessions matching `<Prefix> - <Topic>` — never reuse, approve, or close user-owned or manually renamed tabs.
4. **Diagnose Before Closing**: On `spawn` timeout or readiness failure, run `inspect` first. Run `stop <id> --close` only after confirming the session is broken and ready to replace.

## Runtime Safeguards

- **Environment & CLI**: Run with `BypassSandbox: true` when local Rex socket access is blocked. Treat `subagent_ctl.py --help` and `<subcommand> --help` as the source of truth for flags and examples.
- **Workspace Temp Directory**: Keep completion markers and handoff briefs inside a gitignored workspace directory resolved by `temp-dir` or `--auto-done`. If a Git repo ignores none of `.tmp`, `.temp`, `logs`, `tmp`, or `temp` and the command errors, ask the user before creating any directory or writing outside the workspace.
- **Single Aggregated Wait**: Pass `--auto-done` on `spawn` or `send`. For a single task, append `--await` with `WaitMsBeforeAsync=500`. For parallel tasks, dispatch all first, then start one background `await --conv --json` with `WaitMsBeforeAsync=500`. Default wait has no 600s cutoff, using `--timeout 0`, `--idle-timeout 180`, and `--stall-timeout 900`, and wakes on real events: `completed`, `waiting_approval`, `idle`, `progress`, `error`, `exited`, `stalled`, or `all_done`. On a non-terminal `idle` event (`idle_without_done`), inspect `tail_preview` and either follow up with `send`, close, or resume waiting.
- **Never Stop With Active Tasks**: After each wakeup or context compaction, check `orchestration.active_count` and `still_running`, or run `events --unacked --json`. While `active_count > 0`, resume waiting with `await --conv --json` or `approve <block_id> --await --json` before ending the turn.
- **Approval Prompts**: When status is `waiting_approval`, do not kill or force-`send`. Read `tail_preview` first; if the action stays within scope, run `approve <block_id> --await --json`. If approval happened during `spawn`, follow up with `send --await` after approving. Otherwise reject or `stop`.

## Prompt Requirements

Every `spawn --task` or `send --task` prompt must state:
1. **Goal & Exact Paths**: Working directory, target files, and handoff path.
2. **Read/Write Scope**: Explicit read-only and writable paths for parallel runs.
3. **Verification Criteria**: Required checks and a concise summary of changes.
