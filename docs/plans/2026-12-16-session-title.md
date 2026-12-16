# Sessions named by the agent's own title (delivery record)

Design: [2026-12-16-session-title-design.md](2026-12-16-session-title-design.md). Built on `feature/session-title`,
joined into the night set `chore/night-all-check` (917538d).

## Files

- `backend/agent-title.ts` (new): `cleanAgentTitle`, `createAgentTitleSignal`, the 60-character and 5 s bounds.
- `backend/server.ts`: `agentTitle` in the session list, `updateShownAgentTitle`, the read-back after a restart
  (`TITLE_RECOVERY_TAIL_BYTES`, shared tmux server only).
- `backend/telemetry.ts`: `latestOscTitleSinceCommandStart`. `backend/services/tmux-terminal-backend.ts`:
  `readPipeTail`.
- `web/task-signals.js`: `sessionAgentTitle`, `describeSessionTitle`, `sessionDisplayTitle`.
- `web/agent-overview.js`, `web/palette-providers.js`, `web/app.js` (`workspaceTabLabel`,
  `TerminalManager.sessionDisplayName` for the notices, the compose target and the pane's move button).
- `web/styles.css`: a titled tab ends in an ellipsis and is capped on a phone; a long name in the phone's Sessions
  sheet stays on one line beside its status.
- `web/feature-guide.js`: the line `session-title` and its Help entry "Session titles".

## Tests

`backend/agent-title.test.ts` (new, the recorded titles quoted), `backend/catalog-signal.test.ts` (60 titles in 3 s
give at most 2 signals; without the pacing they gave 7), `backend/untrusted-output.test.ts` and
`web/untrusted-output.test.js` (crafted titles from a real server), `backend/attach-exit-liveness.test.ts` (the title
survives an attach-client exit and a server restart; a plain shell still has none), `backend/telemetry.test.ts`,
`web/task-signals.test.js` (the one rule, and that system notifications keep the folder), `web/agent-overview.test.js`,
`web/palette-providers.test.js`, `web/styles-cascade.test.js`, `web/feature-guide.test.js`.

## How to try it

Open three terminals in one folder and start `claude` or `codex` in each. Once each agent has a topic, its tab and its
Agents row show it; hover a tab to see the folder. Press Ctrl+Shift+P and type `@`: the sessions are listed by title.
Restart the service: the titles are still there.

## Not proven yet

- Real agents: the slice's pictures and the live checks used a stand-in that replays recorded agent screens and their
  titles; DeckTerm's own shell wrapper started it, so DeckTerm detected it as an agent.
- Titles of isolated terminals after a restart: not read back by design (see the design note), and not tried live:
  the checks ran without a root helper.
- After a restart, a log tail that holds no DeckTerm marker gives the latest title in it. For a long-running agent that
  is right (its start is older than the tail); in a pane without markers (a nested shell, ssh) it can be a shell's
  earlier title. Kept as it is: the other choice would take the title from every long session.
- Only one status phrase ("Action Required") is recorded; other status words of Codex or Claude Code would need new
  recordings.
