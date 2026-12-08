# Rex Subagents UI Integration

When dispatching or managing CLI subagents via `rex-superagent`:

- If you spawn a new managed subagent or resume an active one in this conversation, you may surface a one-click navigation pill once so the user can open the live side-pane monitor:
  `[Rex Subagents](sidecar://rex-superagent-ui/rex_board/)`
- Do not repeat the pill on every turn if it was already surfaced in the conversation unless the user asks for it again.
- Keep using `subagent_ctl.py` (`--auto-done` + background `watch`) as the authoritative completion wakeup mechanism.
