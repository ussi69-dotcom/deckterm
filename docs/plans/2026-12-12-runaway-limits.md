# Runaway limits (S11): delivery record

Design and invariants: `docs/plans/2026-12-12-runaway-limits-design.md`. Branch `feature/limits-s11-runaway`.

## What was built

| Part | Code |
| --- | --- |
| Pipe log bound | `backend/services/pipe-log-trim.ts` (trim point, hole punching, trimmer); `backend/server.ts` `trimTmuxPipeLogs` after each pipe pump tick; `TmuxTerminalBackend.listPipeLogs`; setting `DECKTERM_PIPE_LOG_MAX_MB` |
| Terminal caps | `backend/settings-check.ts` `effectivePerPersonTerminalCap`, `settingRelationWarnings` (called from `backend/startup-config.ts`); `backend/services/terminal-caps.ts` refusal body; `web/access-denied.js` per-person text |
| tmux that does not answer | `backend/services/bounded-command.ts`; `TmuxTerminalBackend` bounded calls, `TmuxNoAnswerError`, `listSessionLiveness`; `backend/tmux-client-size.ts` bounded `list-clients`; `backend/server.ts` one-listing reconciliation, `stale` rows (`CATALOG_TMUX_WAIT_MS`), `reportStartupTmuxFault` |
| Slow client | `backend/services/socket-output-flow.ts`; `broadcastTerminalOutput` in `backend/server.ts`; `OUTPUT_OVERFLOW_CLOSE_CODE` in `web/reconnect-classify.js` |

## Tests

| File | What it proves |
| --- | --- |
| `backend/services/pipe-log-trim.test.ts` | Against a real file and the production writer form (`exec cat >> log`, O_APPEND): every byte read once while trims run, including while the writer appends during the trims; a stored offset stays valid; disk use stays near the ceiling; a missing `fallocate` is reported once |
| `backend/services/tmux-no-answer.test.ts` | A fake `tmux` that sleeps: session info, capture, listing, pruning, attach preparation and the client-size sync all end within the limit; the listing says "unknown", never "missing" |
| `backend/services/socket-output-flow.test.ts` | A real Bun WebSocket server and a client that stops reading: closed once with 1013, memory bounded, nothing sent after; a reading client gets every frame |
| `backend/services/terminal-caps.test.ts` | The refusal sentences unchanged, plus reason, limit and hint |
| `backend/settings-check.test.ts` (new describe) | A per-person cap above the server-wide one warns and never refuses; the smaller applies |
| `backend/runaway-limits.test.ts` | Real servers: stale list within 6 s while tmux does not answer, no row ended; restart with 4 rows and a silent tmux opens the port within 20 s and reports the health line; a 24 MB flood through real tmux `pipe-pane` leaves under 4 MiB on disk at a 1 MiB ceiling; a paused client is closed with 1013 and a reconnect is replayed; a 5/2 cap pair starts with one warning and refuses at 2 per person |
| `web/access-denied.test.js`, `web/reconnect-classify.test.js` (one test each) | The page names both ways out; 1013 is an ordinary reconnect |

All new test files are in `test:unit`.

## Not proven

- The isolated (per-user) pipe log is not trimmed by this slice; slice S11b bounds it in the program that writes it
  (`docs/plans/2026-12-12-isolated-pipe-log-bound.md`).
- The server-wide default is 40 since the operator's decision at review (it was 10; the per-person default stays 10); the two assertions that pinned 10 were changed with it.
- No measurement of event-loop lag during a flood; one pump read still loads a whole delta into memory (the audit's
  per-read cap was left out because it drops markers by design).
- Hole punching was exercised on ext4 only.
- The page's reconnect after a 1013 close was not watched in a browser; it is the normal reconnect path.
- The kill (`DELETE`) and create paths, and parts of the resize path, still have unbounded tmux calls; only the list,
  start-up and attach paths were in scope.
