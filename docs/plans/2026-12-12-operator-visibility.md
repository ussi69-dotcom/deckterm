# Operator visibility: a real health check, a graceful stop, checked settings, failures always logged

Date: 2026-12-12. Audit of 11 December (`docs/audits/2026-12-11-project-upgrade.md`), item R2 and the maturity
checklist lines "Health, metrics and logs an operator can use" and "Graceful shutdown and validated configuration".
The owner accepted all four parts, health first. Metrics (a `/api/metrics` endpoint) are not part of this step.

## In plain words

- `/api/health` used to answer "ok" whatever happened. It now runs a few cheap checks and answers HTTP 503 with
  `status: "failing"` when DeckTerm cannot do its job. A warning (for example a nearly full disk) keeps HTTP 200 and
  `status: "ok"`, so a deploy or an upgrade does not roll back because of it. Which check failed, and why, is shown
  only to administrators (the `server-health` line in Setup) and in the service journal (`[health]` lines).
- A stop (`systemctl restart`, a deploy) used to end the process in the same instant. Now the server stops taking
  new connections, tells every open page "server restarting" so it reconnects at once, lets requests and database
  writes in flight finish for up to 5 seconds, and then exits. tmux sessions and the shells in them are never ended.
- Every number and every choice DeckTerm reads from its settings now has bounds. A value that cannot be read refuses
  the start with one plain line; a typo can no longer silently remove a limit.
- 51 kinds of failure that printed only in debug mode now print as one error line each, always.

## A. The health answer

Code: `backend/services/health-checks.ts` (the checks), `backend/server.ts` (`runHealthChecks`, the route,
the Setup doctor line, a once-a-minute run for the journal). Tests: `backend/health-checks.test.ts`,
`backend/health-route.test.ts`.

| Check | Failing (HTTP 503) | Degraded (HTTP 200, status "ok") | Time limit |
| --- | --- | --- | --- |
| database | a read or a write fails (the write is a row in a savepoint that is rolled back at once) | another writer holds it for longer than 250 ms | 250 ms wait for a writer (the database call is synchronous, so the wait itself is the bound) |
| state-folder | a new file cannot be written and removed | - | 2 s |
| disk-space | - | free space below `DECKTERM_HEALTH_MIN_FREE_MB` (default 512 MiB), or it cannot be read | 2 s |
| tmux (only with `TMUX_BACKEND=1`) | - | the tmux server does not answer, cannot be reached, or tmux is missing. No server yet is fine. | 2 s |
| helper (only with `DECKTERM_OS_ISOLATION=1`) | the root helper's self-check fails, it speaks a protocol this release cannot use, or it does not answer | its installed files differ from this release's copy | 2 s |

The checks look only at a state this process has already opened, so asking `/api/health` never creates a state
folder. One result is reused for 5 seconds and callers that ask at the same time share one run. Each change of a
check's state is logged once: failing as an error, degraded as a warning, recovery as a plain line.

Why tmux is never "failing": the tmux server runs outside the service and outlives every release
(`KillMode=process`), so neither a deploy nor a rollback can fix it, and the existing rule "a frozen tmux server does
not keep the service from starting" (`backend/attach-exit-liveness.test.ts`) needs the health answer to stay 200.

### Reader by reader

| Reader | What it reads | Healthy | Degraded | Failing |
| --- | --- | --- | --- | --- |
| `scripts/wait_for_health.sh` (deploy, rollback, upgrade, installer first start, CI smoke, Deploy Main) | the HTTP status (`curl -f`) | goes on | goes on: no rollback for a warning | retries for 45 s, then fails: the deploy refuses the release or rolls the promotion back, a rollback restores the original |
| `scripts/release-state.ts health` (the release driver's identity check) | HTTP ok, `status === "ok"`, `release`, `preflight` | passes | passes (`status` stays "ok") | refuses: "Health endpoint returned HTTP 503" |
| The trial start (`DECKTERM_PREFLIGHT=1`) | its own small answer, unchanged | - | - | - (it runs no checks; its database is checked with `quick_check` at its start, and the live start after promotion is checked as above) |
| `scripts/doctor.ts` (command line) | HTTP ok, `status`, `release` | OK line | OK line | FAIL line that says the detail is in Setup and on a `[health]` journal line |
| Setup doctor (`/api/onboarding/doctor`, administrators only) | the checks themselves | `server-health` ok, listing the checks that ran | warning, each degraded check with its detail | failed, each failing check with its detail |
| `web/release-watch.js` (open pages) | `build`, only on a 2xx answer | reads `build` | reads `build` | reads nothing; no reload prompt until the server is healthy again |
| A signed-in person (company sign-in), or any caller in the other modes | `status`, `version`, `release`, `build`, `terminals`, `maxTerminals`, `uptime` | as before | as before | HTTP 503, `status: "failing"`, the same seven fields, no detail |
| A caller without a person's session (company sign-in) | `status`, `release` | `{status: "ok", release}` | `{status: "ok", release}` | HTTP 503 `{status: "failing", release}`: it learns that something fails, which the deploy gate needs, and nothing more |

## B. The graceful stop

Code: `startOwnedWebServer` in `backend/server.ts` (`shutdownGracefully`, `drainForShutdown`,
`closeTerminalSocketsForRestart`, `trackShutdownWrite`); the page side in `web/reconnect-classify.js` and
`ReconnectingWebSocket` in `web/app.js`. Test: `backend/graceful-stop.test.ts`.

On SIGTERM or SIGINT:

1. Stop taking new connections (Bun's `server.stop()` without force); the lifecycle timers stop.
2. Close every terminal socket with WebSocket code 1012 and the reason "server restarting". A current page reconnects
   at once and then every 500 ms for up to a minute, outside its normal backoff and retry budget. An older page
   treats it as any other close.
3. Kill the tmux attach clients (detach). tmux sessions, their shells and their rows stay; raw-mode rows are marked
   ended, as before.
4. Wait for requests in flight (Bun's count) and the queued database writes (terminal events, the "ended" write of a
   terminal that exited just before, agent resume rows, task transition audit rows), at most
   `DECKTERM_SHUTDOWN_GRACE_MS` (default 5000; the unit template's `TimeoutStopSec=10` stays above it).
5. Remove `runtime.json`, release the state folder, exit 0. One line says how many pages were told and whether
   everything finished or the wait ran out.

A second signal while waiting exits at once with code 1 ("second SIGTERM: stopping at once").

## C. Checked settings

Code: `backend/settings-check.ts`, run by `validateStartupConfig` (`backend/startup-config.ts`), so the start,
the installer's check of its written file and both doctors use it. The server's parse sites read through
`numberSettingOrDefault`, which never returns NaN. Test: `backend/settings-check.test.ts`.

A refused value stops the start in the start-up check's words, for example:

```
DeckTerm did not start: 1 configuration problem. Fix it and start again.
- OPENCODE_WEB_MAX_TERMINALS: OPENCODE_WEB_MAX_TERMINALS is "2O", which is not a whole number. Fix: Write a whole number from 1 to 10000, or remove the line to use the default (40).
```

Unset or empty always means the default. A value that does not look like a number or a word is not echoed. A switch also tolerates `false`, `no` and `off` (any letter case) as off, because older settings files have them and the server has always read them as off; `true`, `yes`, `on` and any other word are refused ("use 1; `true` has always been read as off"), since whoever wrote them believes the switch is on. Every reader of a switch in the server compares with `"1"` (checked by a test in `backend/settings-check.test.ts`).

| Setting | Kind | Accepted | Default | Meaning |
| --- | --- | --- | --- | --- |
| `PORT` | whole number | 0 to 65535; 0: any free port (tests only) | 4174 | HTTP port |
| `OPENCODE_WEB_MAX_TERMINALS` | whole number | 1 to 10000 | 40 | terminals on the whole server |
| `MAX_TERMINALS_PER_USER` | whole number | 1 to 10000 | 10 | terminals per person |
| `OPENCODE_WEB_TERMINAL_RATE_LIMIT_WINDOW_MS` | whole number | 1000 to 86400000 | 60000 | window of the terminal-create rate limit, in milliseconds |
| `OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS` | whole number | 1 to 1000000 | 40 | terminal creates per window (the per-person default) |
| `TERMINAL_RATE_LIMIT_PER_USER_MAX` | whole number | 1 to 1000000 | OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS | terminal creates per person per window |
| `TERMINAL_RATE_LIMIT_GLOBAL_MAX` | whole number | 1 to 1000000 | 4 times the per-person value | terminal creates on the whole server per window (never below the per-person value) |
| `TERMINAL_IDLE_TIMEOUT_MS` | number | 0 to 31536000000; 0: never | unset (never) | end an attached terminal after this many milliseconds with no input and no output |
| `DECKTERM_ORPHAN_TTL_HOURS` | number | 0 to 8760; 0: never | unset (never) | end a detached terminal after this many hours with no input and no output |
| `DECKTERM_TAB_CLOSE_GRACE_MS` | whole number | 10000 (250 in development) to 2592000000 | 900000 | how long a tab closed with its X can be restored, in milliseconds (at least 10000 outside development) |
| `SCROLLBACK_MAX_LINES` | whole number | 1 to 1000000 | 2000 | lines replayed on reconnect |
| `SCROLLBACK_MAX_BYTES` | whole number | 1024 to 268435456 | 1048576 | bytes replayed on reconnect |
| `AGENT_RESPONDING_IDLE_MS` | whole number | 10 to 600000 | 700 | quiet time after which an agent badge stops showing responding, in milliseconds |
| `CLAUDE_AGENT_RESPONDING_IDLE_MS` | whole number | 10 to 600000 | the larger of AGENT_RESPONDING_IDLE_MS and 3000 | the same for Claude |
| `DECKTERM_TERMINAL_LIST_ENDED_LIMIT` | whole number | 0 to 1000; 0: active sessions only | 10 | ended sessions listed in the sessions drawer |
| `DECKTERM_TASK_MAX_ROUNDS` | whole number | 1 to 100 | 5 | worker and judge rounds of a task |
| `DECKTERM_STARTUP_TMUX_TIMEOUT_MS` | whole number | 100 to 600000 | 15000 | how long start-up waits for the tmux server, in milliseconds |
| `DECKTERM_EVENT_RETENTION_DAYS` | whole number | 0 to 3650; 0: prune every event that is not live | 30 | days terminal events are kept |
| `DECKTERM_SESSION_RETENTION_DAYS` | whole number | 0 to 3650; 0: prune every ended session | 30 | days ended session rows are kept |
| `DECKTERM_STATE_EVENT_RETENTION_DAYS` | whole number | 0 to 3650; 0: prune them all | 2 | days replay-only state events are kept |
| `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS` | whole number | 0 to 2592000000; 0: never expires | 3600000 (one hour) | how long a setup token is valid, in milliseconds |
| `DECKTERM_ISOLATION_PER_UID_CAP` | whole number | 1 to 1000 | 8 | file, git and search operations at once per person under isolation |
| `DECKTERM_ISOLATION_GLOBAL_CAP` | whole number | 1 to 100000 | 64 | the same for the whole server |
| `DECKTERM_MIN_UID` | whole number | 1 to 2147483647 | 1000 | lowest user id a person's Unix account may have |
| `DECKTERM_SHUTDOWN_GRACE_MS` | whole number | 0 to 60000; 0: stop at once | 5000 | how long a stop waits for requests and writes in flight, in milliseconds (keep it below the unit's TimeoutStopSec) |
| `DECKTERM_HEALTH_MIN_FREE_MB` | whole number | 0 to 16777216; 0: no floor | 512 | free space in the state folder below which the health check reports degraded, in MiB |
| `TMUX_BACKEND` | switch | `1` on; `0` or empty off | off | keep every terminal in tmux |
| `TMUX_REQUIRE_EXTERNAL_SERVER` | switch | `1` on; `0` or empty off | off | never start the tmux server from the service |
| `OPENCODE_WEB_DEBUG` | switch | `1` on; `0` or empty off | off | debug logging |
| `CF_ACCESS_REQUIRED` | switch | `1` on; `0` or empty off | off | every request needs a valid Cloudflare Access token |
| `DECKTERM_OS_ISOLATION` | switch | `1` on; `0` or empty off | off | per-user isolation |
| `DECKTERM_TRUSTED_TEAM` | switch | `1` on; `0` or empty off | off | the trusted-team declaration |
| `DECKTERM_RETENTION_DISABLED` | switch | `1` on; `0` or empty off | off | turn the retention job off |
| `DECKTERM_ALLOW_ROOT_FILESYSTEM` | switch | `1` on; `0` or empty off | off | allow / itself in ALLOWED_FILE_ROOTS |
| `DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS` | switch | `1` on; `0` or empty off | off | let cloudflare-tunnel bind an address that is not loopback |
| `DECKTERM_LEGACY_NO_BOOTSTRAP` | switch | `1` on; `0` or empty off | off | switch database authorization off (development, CI and tests only) |
| `DECKTERM_TASK_PROVIDERS` | list | one or more of `codex`, `claude`, comma-separated | `codex,claude` | agents tasks may use |

Checked elsewhere and not repeated: `DECKTERM_PUBLISH_MODE`, `HOST`, `TRUSTED_ORIGINS` (start-up check),
`DECKTERM_OIDC_*` and `DECKTERM_SESSION_*` (company sign-in check, only when it is on). Not checked:
`DECKTERM_RUNTIME_ENV` (an open value: anything but development, ci or test is a real server) and
`DECKTERM_BACKUP_KEEP` (only `scripts/backup-state.sh` reads it).

Changes in meaning, all for values that were mistakes before: a reaper window that is negative or not a number used
to switch the reaper off silently and now refuses the start; a tab-close grace below the minimum used to fall back to
15 minutes and now refuses; a setup-token lifetime that was not a number used to mean "never expires" and now refuses
(and reads as one hour where the start-up check did not run); a switch such as `TMUX_BACKEND=true` used to mean off and
now refuses (`false`, `no` and `off` still pass as off). Every value in `.env.example`, the unit templates under `deploy/` and `ops/`, the installer's written
file and the release driver's trial start passes (tested).

## D. Failures always logged

Code: `backend/failure-log.ts` (`logFailure`), used at 55 places in `backend/server.ts`. Test:
`backend/failure-log.test.ts` (a table of every message below; each must go through `logFailure` and no
`debug()` call may carry it).

A failure prints as one error line, `[tag] what failed: ErrorName: first line of the message`, at most 160
characters of the message, no stack. Callers pass a fixed text and ids, never a token, file contents or a person's
input; the upload failure prints only the error's name, since its message can carry a file name. The same failure
repeating prints once a minute, and the next line says how many were held back. No level setting was added: debug
output stays behind `OPENCODE_WEB_DEBUG=1` and failures no longer need it.

Now always printed (51 messages; four of them at two places each):

- `[terminal] an exit listener failed`
- `[agent-status] the agent-done bridge failed`
- `[events] failed to append ${kind} event for ${terminalId}`
- `[resume] agent row write failed for ${term.id}`
- `[reconnect] tmux refresh capture failed for ${terminalId}`
- `[reconnect] redraw resize failed for ${terminalId}`
- `[tmux] kill-session failed for ${sessionName}`
- `[revocation] markTerminalSessionEnded failed for ${term.id}`
- `[revocation] closeTerminalSockets failed for ${term.id}`
- `[revocation] removeTerminalState failed for ${term.id}`
- `[revocation] killTmuxSessionIfLast failed for ${term.id}`
- `[revocation] proc.kill failed for ${term.id}`
- `[revocation] terminal.close failed for ${term.id}`
- `[revocation] audit write failed for ${term.id}`
- `[revocation] audit write failed for ${terminalId}`
- `[revocation] binding lookup failed for ${terminalId}`
- `[revocation] recorded session lookup failed for ${userId}`
- `[revocation] markTerminalSessionEnded failed for ${row.id}`
- `[revocation] audit write failed for ${row.id}`
- `[revocation] audit write failed for ${userId}`
- `[terminal] resize failed for ${term.id}`
- `[terminal] write failed for ${term.id}`
- `[tmux] scroll control failed for ${term.id}`
- `[reconnect] tmux replay failed for ${terminalId}, falling back to in-memory buffer`
- `[reconnect] scroll position failed for ${terminalId}`
- `[agent-status] evaluation failed for ${term.id}`
- `[sessions] failed to mark session ${id} ended`
- `[tasks] transition audit failed`
- `[tasks] terminal-exit sync failed`
- `[tasks] judge-completion sync failed`
- `[os-mapping] brokerKill tmux-server failed for ${userId}`
- `[os-mapping] account lookup failed for ${userId}`
- `[os-mapping] mapping delete failed for ${userId}`
- `[tasks] message PTY write failed`
- `[tasks] message outcome append failed for ${msgId}`
- `[tmux] runtime sync failed for ${restoredTerm.id}`
- `[tmux] runtime sync failed for ${t.id}`
- `[operators] discovery failed`
- `[upload] upload failed`
- `[close-later] tmux kill-session error for ${id}`
- `[close-later] cleanup error for ${id}`
- `[ws] post-registration audit write failed for ${terminalId}`
- `[tmux] ${scrollMessage.type} failed for ${terminalId}`
- `[tmux] scrollback ${direction} failed for ${terminalId}`
- `[cleanup] tmux kill-session error for ${id}`
- `[cleanup] cleanup failed for ${id}`
- `[reaper] failed to mark session ${id} ended in DB`
- `[reaper] tmux kill-session error for ${id}`
- `[reaper] cleanup error for ${id}`
- `[tmux] pipe pump failed`
- `[operators] blocked alert check failed`

Deliberately left behind the debug switch:

- `Skipping non-existent allowed root`, `[deprecation] Legacy path-only resolution`: information, not a failure.
- `WebSocket JWT verification failed`: a refused visitor token. A visitor can cause it at will, so printing it always would let anyone fill the journal; the refusal itself is already answered with 401.
- `[ws-security] Blocked ... for read-only actor` (three lines): a read-only viewer's page sent input; the refusal is the protection, and the viewer can repeat it at will.
- Traffic and lifecycle notes: PTY data sizes, `[tmux] Killing session`, `[tmux] Preserving shared session`, `[reconnect] Sent/Replayed/Delta-replayed`, `Stale attach ... leaving it alone`, `Terminal ... exited`, `Terminal ... created`, `... resized`, `File uploaded`, `Terminal ... not found for message`, `WS message`, `Resize`, `Input`, `Raw input`, `Binary input`. (`File uploaded` carries a path, the input lines what a person does.)
