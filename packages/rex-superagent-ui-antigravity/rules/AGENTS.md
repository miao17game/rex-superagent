# Rex Subagents UI Integration

When dispatching or managing CLI subagents via `rex-superagent`:

- By default, always pass `--detached` to `subagent_ctl.py spawn` so new subagents run as background Rex blocks without opening tabs or split panes in the Rex desktop app window (the user monitors and interacts with them in the Rex Subagents sidecar panel). This overrides the skill's default visible-tab behavior unless the user explicitly asks to open a tab or split in Rex.
- If you spawn a new managed subagent or resume an active one in this conversation, you may surface a one-click navigation pill once so the user can open the live side-pane monitor:
  `[Rex Subagents](sidecar://rex-superagent-ui/rex_board/)`
- Do not repeat the pill on every turn if it was already surfaced in the conversation unless the user asks for it again.
- Keep using `subagent_ctl.py` (`--auto-done` + background `watch`) as the authoritative completion wakeup mechanism.
