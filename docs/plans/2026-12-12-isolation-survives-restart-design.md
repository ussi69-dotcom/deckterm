# Per-user isolation whose sessions survive a restart

Design and implementation plan, 12 December 2026. Audit items covered: M3 (main), M2, M5, M9, M12 and M13 of
part (c) of `docs/audits/2026-12-11-project-upgrade.md`, with notes on M11. Branch: `dev` (feature branches into
`dev`). Production (`main`) is not touched by any slice here, and nothing in this plan is installed on a real server.

## In plain words

With per-user isolation switched on, every colleague's shells and AI agents run under their own Unix account, but
today every restart or deploy of DeckTerm ends all of those sessions on purpose and stops each person's terminal
server, so nobody can keep a long agent session through a deploy. The owner decided on 11 December 2026 that the
company server will run in this mode, so this has to be fixed before colleagues use it. The recommendation is to
let DeckTerm take each running session back after a restart only after it has proved, piece by piece, that the
session still belongs to the same person, under the same Unix account, in a terminal server that DeckTerm itself
started; anything it cannot prove is ended or left untouched, never handed to someone. The biggest limit: a reboot
of the machine still ends every session (agents can then be resumed with the existing one-tap Resume), and the
root-owned helper must be reinstalled once by an administrator when this lands.

## Names used in this plan

- **DeckTerm server**: the Bun process that serves the web page and owns every terminal's input and output.
- **OS isolation**: the mode switched on by `DECKTERM_OS_ISOLATION=1`. Each DeckTerm user is mapped to their own
  Unix account and DeckTerm never runs their work as its own service account.
- **Service account**: the one Unix account DeckTerm itself runs as. With isolation off, every shell runs as it.
- **Broker**: `scripts/broker/deckterm-broker`, a small Python program owned by root and reached only through one
  `sudo` rule. It checks every request and starts the requested process under the mapped person's account. It is
  the only piece that holds root power.
- **Mapping**: a row in `user_os_mappings` that ties one DeckTerm user to one Unix account (name, uid, gid).
- **tmux, tmux server, tmux session**: tmux is the terminal multiplexer DeckTerm uses so that shells keep running
  when nobody is connected. One tmux server process holds many sessions. Under isolation every mapped account has
  its own tmux server, started by the broker.
- **Server scope**: the systemd unit `deckterm-tmuxsrv-<uid>.scope` in which the broker starts an account's tmux
  server (`deckterm-broker:1147-1159`). A scope is a group of processes that systemd tracks and can stop as one.
- **Brokered terminal / brokered row**: a terminal created under isolation; its row in `terminal_sessions` has
  `exec_kind = 'brokered'` and the account's `os_uid`.
- **Legacy mode**: isolation off, today's production setup. Not to be confused with the **legacy bypass**
  `DECKTERM_LEGACY_NO_BOOTSTRAP=1`, which switches off database authorization in development and CI only.
- **Foundation state**: the SQLite database with users, grants, mappings, sessions and audit rows.
- **Reconcile**: the start-up step `reconcileSessionsOnStartup` that decides what happens to sessions recorded as
  active when the server starts.
- **Adopt / adoption** (new): after a restart, DeckTerm keeps a recorded session alive and reconnects to it.
- **Binding** (new): a record saved when a brokered terminal is created, naming the person, the Unix account and
  the exact tmux session. Adoption compares the present against it.
- **Broker protocol** (new): a whole number the broker reports, saying which requests it understands.
- **Trusted team** (new): an explicit installation setting by which the administrator declares that colleagues
  may share the service account's power while isolation is off.

# Design

## 1. The situation today

All file and line references were read on `dev` at commit `38b65ff` (the code is the same at `ed8d648`). "Read, not run" marks a conclusion drawn
from the code without running it.

### 1.1 Why every session ends today

1. The service stops. DeckTerm's shutdown never ends a tmux-backed row (recorded decision; the attach-exit handler
   returns early during shutdown, `backend/server.ts:6425-6427`). The per-user tmux servers keep running, because
   the broker started them in their own systemd scope, outside the DeckTerm service (comment at
   `server.ts:1396-1401`; how a scope is made is in section 8).
2. The service starts. `startWebServer` calls `reconcileSessionsOnStartup` before it opens the port
   (`server.ts:12549-12561`).
3. In tmux mode with isolation on, reconcile takes the isolation branch (`server.ts:1368-1411`). For **every**
   active row, whatever its kind, it calls `markTerminalSessionEnded` and writes an audit row with action
   `session.reconcile_denied`, decision `deny` and reason **`isolation_reconcile_end_all`** (`server.ts:1379-1395`).
4. For each uid seen on a brokered row it then asks the broker to stop that account's whole server scope
   (`brokerKill({ tmuxServerUid })`, `server.ts:1399-1405`), which ends every shell and agent of that person.
5. The usual tmux recovery that re-attaches sessions in legacy mode returns 0 under isolation
   (`recoverTmuxSessions`, `server.ts:1456-1458`).

The comment at `server.ts:1368-1376` records why: brokered sessions live on a per-account socket the shared tmux
backend cannot see, and a legacy row must never be resurrected as the service account. Recovery "is deferred
(needs per-uid backend rebuild + broker-side liveness)". The B2 plan says the same
(`docs/plans/2026-07-03-b2-run-as-user-broker.md:90-92`: reconcile "refuses to adopt any active session lacking
`exec_kind='brokered'` + a matching live mapping"). Ending everything closed two gaps found in review at once (a
uid-only mapping match, and recovery routed to the wrong backend). It was the safe choice for the B2 slice and was
never revisited.

### 1.2 Five more places that would break a surviving session

Removing step 3 and 4 alone would not make sessions survive, and would be unsafe. Each of these must change too:

1. **Restore on demand uses the shared tmux server.** `GET /api/terminals` and the WebSocket upgrade restore an
   active row with nothing attached through `restoreRecordedTmuxSessionNow` (`server.ts:1693-1722`), which probes
   liveness on the service account's shared tmux server (`server.ts:1702`, `tmuxSessionLiveness` at 1545-1552). A
   brokered session is never there, so the probe says "missing" and the row is ended. (Read, not run. Today no
   brokered row is active without being attached, so this never fires.)
2. **An attach exit ends a brokered row.** The rule "a tmux attach exit is a detach" covers legacy terminals only:
   `closeAndRemoveTerminal` sends brokered terminals straight to `finalizeTerminalExit`, which ends the row
   (`server.ts:6435-6448`). The tmux session keeps running in the person's server with no row pointing at it.
3. **Revocation only sees attached terminals.** `killUserSessions` walks the in-memory `terminals` map
   (`server.ts:5574-5585, 5636-5642`). Disabling a user (`server.ts:7303`) does not stop that person's server
   scope; only mapping suspend and delete do (`server.ts:7845-7850, 7965-7970`). Once rows can be active without
   being attached, a disabled person's adopted sessions would survive the disable.
4. **The reconnect transcript can switch itself off.** The brokered backend arms the output pipe with
   `pipe-pane -o` on both create and attach (`backend/services/brokered-tmux-backend.ts:141-144, 165-167, 438-449`).
   The legacy backend documents that a second `pipe-pane -o` closes an open pipe and therefore checks
   `#{pane_pipe}` first (`backend/services/tmux-terminal-backend.ts:974-1031`); the tmux manual describes `-o` as a
   toggle (section 8). The brokered backend cannot do that check, because the broker refuses every
   `display-message` format: `_t_flags` rejects the trailing format operand (`deckterm-broker:599-609` with
   466-497), as the backend's own comment says (`brokered-tmux-backend.ts:52-56`). So every brokered re-attach,
   and possibly every create, may close the pipe that carries shell-integration markers and agent signals. (Read,
   not run; no test covers it.)
5. **Agent signals ask the wrong tmux server.** `syncTmuxRuntimeState` reads pane path, pane process and capture
   through `getTmuxSessionInfo` and `captureTmuxPane`, which always use the shared backend (`server.ts:6242-6250`,
   5725-5746), also for brokered terminals. Only the visible-screen rules use the per-user backend
   (`server.ts:6121`). The brokered `getSessionInfo` falls back to a hard-coded deployment path
   (`brokered-tmux-backend.ts:351-353`). (Read, not run.)

### 1.3 Mapped home folders are not reloaded

When the owner maps a user, DeckTerm adds that account's home as a folder root, grants `root.use` on it and pushes
it into the in-memory list `state.roots` (`server.ts:7740-7798`; `provisionProjectRoot` in
`backend/services/foundation-state.ts:744-778`). At start-up only the roots named in `ALLOWED_FILE_ROOTS` are
loaded back (`foundation-state.ts:868`, `importProjectRoots` at 692-736). After a restart the home row is still
in the database with its grant, but brokered path checks look only at `state.roots` (`server.ts:4471-4525,
4536, 4577`), so a member gets "no matching root" until the owner saves the mapping again. The mapping delete
route also looks the home up in `state.roots` to revoke its grant (`server.ts:7982-7985`), so after a restart the
revoke silently misses (audit R7 c).

### 1.4 No version check between server and broker

`brokerCheck` only runs `check` and reads the exit code (`backend/services/broker-client.ts:196-209`); the
broker's `check` prints `ok` and nothing else (`deckterm-broker:1456-1469`). A broker installed months earlier
looks the same as a current one (audit M13). Start-up runs this check only with isolation on and outside CI/test
(`server.ts:12385-12404`).

### 1.5 With isolation off, nothing stops a second person (M2)

`POST /api/users` (`server.ts:7109-7203`) and `POST /api/grants` (from `server.ts:7493`) work the same whether
isolation is on or off. With isolation off, a colleague who gets a terminal or a file root gets the power of the
service account (audit (c) and S2; `docs/security-model.md` §4 warns about this). The multi-user start-up gate
runs only under isolation (`server.ts:12417-12500`).

### 1.6 What CI proves today

The `isolation-e2e` job (`.github/workflows/ci.yml:119-151`) runs on a GitHub-hosted Ubuntu 24.04 machine, where
`sudo` needs no password (section 8). `scripts/isolation-e2e/run.sh` installs the broker and two throwaway
accounts and runs `alice-bob.e2e.test.ts` against a dedicated DeckTerm process started by
`scripts/isolation-e2e/harness.ts`. The harness gives that process a clean environment without `CI`
(`harness.ts:79-88, 195-224`), so the real start-up broker check runs. The run covers terminals, files, git,
search, tasks denial, admin routes, settings, disable, mapping suspend and audit rows. It never restarts the
process in the same mode (it reboots only to switch to tunnel mode), and it passes `ALLOWED_FILE_ROOTS` with a
colon although the server splits on commas (`harness.ts:203, 293` against `server.ts:731-736`), so the
homes come only from the in-memory mapping step.

## 2. What must be true to adopt a running session

Adoption is safe only when all of the following hold. Each line says how it is checked.

| # | Condition | How it is checked |
|---|---|---|
| A1 | The row is brokered. A legacy or unknown-kind row is never resurrected under isolation. | `exec_kind = 'brokered'` and `os_uid` set; otherwise end the row (today's rule, kept). |
| A2 | The row has a binding written at creation. | New table `brokered_session_bindings` (section 5.1). Rows from before the upgrade have none and are ended once. |
| A3 | The person still exists and is not disabled. | `users` row by `actor_user_id`; disabled wins over everything (B3 rule). |
| A4 | The person's mapping is active and is the same mapping. | `user_os_mappings` row is `active` and its account name, uid, gid and `updated_at` equal the binding. Any re-map, even of the same account, changes `updated_at` (`foundation-state.ts:2097-2116`) and blocks adoption. This covers a re-mapped user. |
| A5 | The Unix account is still the same account and still eligible. | The same live probe and eligibility policy `resolveExecutionContext` runs before every spawn (`backend/services/foundation-authorization.ts:217-252`). Name gone, uid or gid changed (a deleted and re-used uid, a renamed account), lost group, gained `sudo`: suspend the mapping, end the rows, stop the scope, exactly as at spawn time. The broker repeats the identity and eligibility check on each call (`deckterm-broker:250-308`). |
| A6 | The broker speaks a protocol this server supports. | Start-up handshake (section 5.2). Outside the range the server refuses to start under isolation, as it does today when `check` fails. |
| A7 | The tmux server was started by DeckTerm's broker for this uid. | New read-only broker request `verify-server`: the server process (tmux format `#{pid}`) runs as the uid and sits in `deckterm-tmuxsrv-<uid>.scope`. A server the account started itself on the same socket is "foreign" and is never adopted, because stopping the scope would not stop it. |
| A8 | The session is the same tmux session. | Same name (it contains the terminal id) and the same tmux `#{session_created}` time as recorded in the binding. |
| A9 | Grants: the same rule as the running server. | Removing a grant while DeckTerm runs closes only foreign attachments and keeps a person's own terminals (`closeUserForeignAttachments`, `server.ts:5644-5683`). Adoption therefore does not re-check grants; disabling (A3) and mapping changes (A4, A5) are what end sessions. Open question Q1 offers a stricter variant. |

Only **proof of absence** ends a row as "missing": the scope is inactive (its processes are gone), or the verified
DeckTerm server lists no such session. Anything unclear (broker timeout, socket missing while the scope is active)
leaves the row active but unattached, logged, and retried later. This is the rule legacy mode already follows
(`server.ts:1413-1432`).

## 3. Options

### Option A: adopt after verification (recommended)

What it means in practice: start-up stops ending everything. It checks A1-A9 for each brokered row, keeps the
sessions that pass, ends the others with a precise reason, and stops a person's server scope only when that person
is disabled or their mapping changed or drifted. Attach exits become detaches for brokered terminals too.

- Plus: shells, builds and agents keep running through a deploy, as they already do in legacy mode. It reuses what
  exists: the per-user server scope, the eligibility probe, the legacy "only proof of absence ends a row" rule and
  existing broker requests (`has-session`, `list-sessions -F` are allowed, `deckterm-broker:522-529`).
- Minus: one new read-only root request and one handshake in the broker, so the broker must be reinstalled once;
  one new table; one more recovery path to keep correct, and the decision table must be reviewed as security code.
- User: keeps sessions through every deploy; costs nothing visible, except the first restart after the upgrade.
- Developer: one decision function with a test table plus a restart suite in CI; costs about two weeks of slices
  and one broker review.
- AI agent session: its long run survives deploys and the isolation suite finally covers restarts; costs a few
  minutes more in the `isolation-e2e` job.

### Option B: keep ending, but restore the layout and offer one-tap resume

What it means in practice: start-up still ends every session, but the browser keeps its window layout, and every
ended agent session shows the existing "Resume" button (one-tap resume, `POST /api/terminals/:id/resume`,
`server.ts:9152-9352`), which opens a new terminal and types the agent's resume command.

- Plus: small; no broker change; no new trust decision.
- Minus: everything still dies at each deploy: running builds, tests, servers and the agent's current tool call.
  Plain shells and their history are lost. It does not meet the owner's decision that sessions survive a restart.
- User: a tap per agent after each deploy, and lost work in progress; costs little to build.
- Developer: almost nothing to build; costs support questions after every deploy.
- AI agent session: loses its running command and must rebuild context from its transcript at every deploy.

### Option C: a per-user service that outlives DeckTerm

What it means in practice: each colleague gets a long-lived per-account service (for example a systemd user
instance kept alive between logins) that holds their shells, and DeckTerm talks to it over a socket.

- Plus: a clear owner for each person's processes; DeckTerm restarts would not touch them.
- Minus: the per-account tmux server in its own scope already is exactly such a process. This adds a second daemon
  per person, a new protocol, new root install steps per account and a new attack surface; months of work.
- User: the same outcome as A, much later.
- Developer: a second architecture to maintain beside tmux.
- AI agent session: nothing beyond A.

### Rejected as unsafe: delete the end-everything branch and recover like legacy mode

The smallest edit (remove `server.ts:1377-1411` and let `recoverTmuxSessions` run) would attach sessions through
the shared backend as the service account, or to whatever answers on a person's socket, with no check of who owns
it now. It reopens the two gaps the B2 review closed.

## 4. Recommendation: Option A

Following the order remove, simplify, optimise, automate: the core of A is a removal (stop ending everything and
stop killing every person's server at start-up). Removal alone is unsafe (section 3, last option), so A adds the
smallest checks that make it safe, and they are mostly simplifications: brokered rows follow the same "only proof
of absence ends a row" and "attach exit is a detach" rules as legacy rows, instead of a separate rule. The one new
piece of automation is the start-up verification itself; nothing simpler can tell a person's own session from a
re-mapped, disabled or foreign one. Option B does not solve the problem (sessions still die), and Option C solves
it with far more machinery than the problem needs.

## 5. Design of the recommendation

### 5.1 The binding record

A new table, created by a new migration (12 or the next free number). It is a new table, not new columns, because
the release driver refuses non-additive schema changes and new data goes into new tables (recorded decision); like
migration 11 it has no foreign key to `terminal_sessions` (`foundation-state.ts:458-461`).

```sql
CREATE TABLE IF NOT EXISTS brokered_session_bindings (
  terminal_id          TEXT PRIMARY KEY,   -- terminal_sessions.id
  user_id              TEXT NOT NULL,      -- canonical users.id of the creator
  os_username          TEXT NOT NULL,
  os_uid               INTEGER NOT NULL,
  os_gid               INTEGER NOT NULL,
  mapping_updated_at   TEXT NOT NULL,      -- user_os_mappings.updated_at when the terminal was made
  tmux_session_created INTEGER,            -- tmux #{session_created}, read right after new-session
  broker_protocol      INTEGER NOT NULL,
  created_at           TEXT NOT NULL
);
```

It is written in `createTerminalThroughCreatePath` after the post-registration mapping re-check succeeds
(`server.ts:8845-8884`), never before. `tmux_session_created` is read as the mapped user with the already allowed
`list-sessions -F '#{session_name}\t#{session_created}\t#{pid}'` (`deckterm-broker:527-529`). If that read fails,
the terminal still works but is written with a null creation time and will not be adopted (logged). Linked views
(a second client on another terminal's session, `server.ts:8972-9017`) get no binding: in legacy mode they already
end at restart because their own session name does not exist, and the same holds here. Retention deletes a binding
together with the ended row's other data.

### 5.2 Broker protocol and version handshake (M13)

- The broker gets two constants, `PROTOCOL` and `COMPATIBLE_FROM`. Today's broker counts as protocol 1.
- `check` keeps printing `ok` and exiting 0, so an older DeckTerm release (a rollback) still works with a newer
  broker. `check --json` prints `{"ok":true,"protocol":P,"compatible_from":C,"namespace":"…","files":{name:sha256}}`
  for the three installed files (broker, file helper, capture helper). The installed `broker.json` is not hashed,
  because the installer rewrites it (`scripts/broker/install-broker.sh:47-59`).
- The server knows the protocol it needs (`REQUIRED_BROKER_PROTOCOL` in `broker-client.ts`). At start-up under
  isolation it runs `check --json`. A broker that prints only `ok` is protocol 1. If `C ≤ REQUIRED ≤ P` the server
  starts; otherwise it refuses with a message that names `scripts/broker/install-broker.sh`, writes an audit row
  `broker.version` (deny) and does nothing to sessions. That is the same fail-closed behaviour as today's failed
  check.
- File hashes are compared with the release's own `scripts/broker/*`, hashed at start-up with `node:crypto`'s
  `createHash("sha256")` the codebase already uses (`backend/services/static-assets.ts:25`). A difference with a
  compatible protocol is a warning, not a refusal: a log line, an audit row `broker.version` (allow, reason
  `files_differ`) and a doctor line. Open question Q2.
- Protocol numbers in this plan: slice I2 introduces the handshake as protocol 2 (compatible from 1); slice I4 adds
  the new requests as protocol 3 (compatible from 1). From slice I7 on the server requires 3.

### 5.3 New broker requests (protocol 3)

All are fixed-shape and validated like the existing ones; none takes a free string from the caller.

1. `verify-server --uid N --pid P` (root, read-only). Answers JSON: whether `deckterm-tmuxsrv-N.scope` is active
   (the broker already has `scope_active`, `deckterm-broker:58-63`), whether process P runs with real uid N, and
   whether P's cgroup path contains `/deckterm-tmuxsrv-N.scope` as a whole path component. The last check is the
   same pattern `__drop` already uses to prove it runs inside a broker scope (`deckterm-broker:1294-1300`). The
   tmux query that yields P runs as the mapped user, never as root.
2. `display-message -p -t <name> <format>` for an exact allowlist of formats only: `#{pane_pipe}`,
   `#{alternate_on}` and `#{pane_current_path}\t#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_command}`.
   This fixes the parsing gap of section 1.2 item 4 without opening general formats.
3. When the broker starts a person's tmux server it sets the fixed options DeckTerm pins for its own servers
   (history 10,000 lines, `set-clipboard on`, `mouse off`; see `tmux-server-options` and CLAUDE.md). Per the tmux
   manual `history-limit` is a session option and `set-clipboard` a server option (section 8); the broker sets them
   itself with fixed values, so the caller still cannot set any option (today's allowlist,
   `deckterm-broker:587-598`, stays as it is).

### 5.4 Start-up reconcile under isolation

`reconcileSessionsOnStartup` keeps its raw-mode and legacy branches byte for byte. The isolation branch becomes a
call to a pure function `decideBrokeredAdoption(row, binding, user, mapping, accountFacts, serverProbe)` in a new
module `backend/services/isolation-adoption.ts`, plus the effects it returns. Facts are gathered once per uid, not
per row: one eligibility probe, one `list-sessions -F` as the user, one `verify-server`.

| Situation | Decision | Effect | Audit reason |
|---|---|---|---|
| Row not brokered (legacy or null kind) | end | end that row's tmux session in the shared tmux server as the service account: first whether it is there, then one stop by exact name, each bounded (the row ends whatever the stop did, the audit data says `sharedSession`), then the row (since 14 December 2026; see the note under V6) | `isolation_reconcile_legacy_row` |
| Brokered, no binding (made before the upgrade) | end | end row; kill that tmux session as the mapped user if A3-A5 hold | `isolation_reconcile_unbound` |
| User missing or disabled | end all of that user | end rows, stop the scope | `isolation_reconcile_user_disabled` |
| Mapping missing, suspended, or not equal to the binding | end | end rows; stop the old uid's scope if no active mapping uses that uid | `isolation_reconcile_mapping_changed` |
| Account drift or no longer eligible | end, suspend mapping | as `resolveExecutionContext` does, then stop the scope | `isolation_reconcile_drift` |
| Scope inactive | end (proof of absence) | end row | `isolation_reconcile_missing` |
| Server process not in the scope or not the uid | end, never attach | end row; the foreign process is left alone (the broker can only stop DeckTerm units, `deckterm-broker:1443-1444`) | `isolation_reconcile_foreign_server` |
| Verified server, session absent | end (proof of absence) | end row | `isolation_reconcile_missing` |
| Verified server, session present, creation time differs | end | end row; kill that session | `isolation_reconcile_session_replaced` |
| Broker error or timeout, or socket missing while scope active | unknown | leave row active, do not attach, warn once a minute | none (log only) |
| All of A1-A9 hold | adopt | keep row active; queue for attach | `isolation_reconcile_adopted` (allow) |

**Note, 2026-12-24.** Three kinds of rows now end only once their session is proven stopped, and stay active
otherwise: a row that is not brokered, a brokered row without a binding, and a brokered row whose binding has no
creation time or does not match the row. (A brokered row that ran as another account than the linked one still
ends without a stop of its session.) A linked view now has a record of the session it shows. It is never
adopted, and it ends by the same rule after the person's other rows are decided. After the port is open, a start
also looks for sessions that ran on after their row had ended. The rules are in
`docs/plans/2026-12-24-session-end-proof.md`, section 10.

The whole step runs inside the existing start-up deadline (`STARTUP_TMUX_TIMEOUT_MS`, `server.ts:1446-1452`). On
timeout the remaining rows count as "unknown" and are verified later on demand. Start-up never stops a whole scope
just because its rows ended as missing or unbound; only revocation reasons (disabled, mapping changed, drift) stop
a scope. One consequence to document: one isolation-mode DeckTerm per machine, because the broker, its
configuration and the scope names are per machine and per uid, not per DeckTerm instance.

### 5.5 After the port opens

- Adopted rows are attached in the background with at most four at a time, through the per-user backend
  (`brokeredTmuxCache.get(exec)`, `server.ts:701-714`) with `exec` taken from the verified mapping. Attaching
  early keeps agent alerts and push notifications working for sessions nobody is looking at (open question Q3).
- `restoreRecordedTmuxSessionNow` gains a brokered branch: it re-runs the decision for that one row and probes
  liveness through the per-user backend. A brokered row is never probed on the shared server (fixes section 1.2
  item 1).
- `BrokeredTmuxBackend` gains `sessionLiveness` with the same three answers as the legacy one (alive, missing,
  unknown), built on `verify-server` plus `has-session` (tmux exits 1 when a session does not exist, section 8).
  Because the broker exits 71 for any refusal (`deckterm-broker:74-77`), a bare exit code is never read as
  "missing".
- `ensurePipeCapture` of the brokered backend arms the pipe only when `#{pane_pipe}` says none is open, as the
  legacy backend does (fixes section 1.2 item 4).

### 5.6 An attach exit is a detach for brokered terminals too

`closeAndRemoveTerminal` treats a brokered terminal like a legacy one: probe liveness through the per-user
backend; only "missing" ends the row; otherwise detach and let `scheduleTmuxReattach` re-attach (`server.ts:1780-1831`),
which goes through the brokered restore branch of 5.5. The test `backend/attach-exit-liveness.test.ts` keeps
guarding the legacy rule.

### 5.7 Revocation covers sessions that are not attached

Under isolation `killUserSessions` also ends every active brokered row of the user in the database and stops the
user's server scope when the user has a mapping. Today only suspend and delete stop the scope; disable and the
drift path in `resolvePtyExecutionContext` (`server.ts:6806-6809`) do not. Without this, an adopted session that is
not yet attached, or a detached one (5.6), would survive a disable. This slice lands before adoption.

### 5.8 Mapped homes reload from the database

- A new table `os_mapping_roots(user_id, root_id, created_at)` records that a root was provisioned as a mapped
  user's home. The mapping route writes it next to the grant (`server.ts:7773-7798`).
- At start-up, and only with isolation on, `initializeFoundationState` adds to `state.roots` each recorded home
  whose user has an **active** mapping and whose folder still passes the home check of `server.ts:7751-7772` (moved
  into `os-mapping-eligibility.ts` as a pure function so start-up and the route share it).
- Existing installs: on the first start a backfill finds, for each active mapping, the `project_roots` row whose
  path is the account's home and records it.
- Roots that were removed from `ALLOWED_FILE_ROOTS` do not come back: only mapping homes are reloaded.
- The delete route looks the home root up in `os_mapping_roots` instead of `state.roots`, so the revoke works after
  a restart (R7 c).
- With isolation off nothing extra is loaded, so legacy file access is unchanged.

### 5.9 The guard for a second person while isolation is off (M2)

Where it goes: a pure function `decideNewPersonAllowed({ isolation, trustedTeam, legacyBypass, action, targetIsOwner })`
in a new `backend/services/team-guard.ts`, called in three routes before any write:

- `POST /api/users` (inviting anyone adds a person, since the owner exists from bootstrap);
- `POST /api/grants` when the target is not the owner (the owner needs no grants: the role bundle covers them);
- `PATCH /api/users/:id` when it re-enables a disabled user.

Rule: refuse with HTTP 409, reason `team_requires_isolation` and an audit deny row, when isolation is off, the
install has not declared a trusted team, and the legacy bypass is off. The declaration is an environment setting
`DECKTERM_TRUSTED_TEAM=1` (open question Q5), written into `.env.example` as a commented line with one sentence on
what it means. At every boot with the declaration set, DeckTerm writes one audit row `team.trusted_declared` and a
log line, so the choice is visible later. Under the legacy bypass (development and CI only) the guard does not
apply, because that mode has no authorization at all.

What each install sees:

- Today's single-owner production (isolation off, one person, Cloudflare Access): nothing changes. The owner never
  invites anyone, so no guarded route is called. No start-up check is added; existing rows are not touched.
- An install that already has members with isolation off: existing members keep working. Only adding another
  person, granting to a member, or re-enabling one is refused until the administrator sets
  `DECKTERM_TRUSTED_TEAM=1` or switches isolation on. A start-up log line and a doctor warning say so when more than
  one enabled person exists without the declaration (open question Q6).
- Under isolation: the guard never applies.
- Existing tests: `backend/foundation-users.test.ts` invites users and creates grants with isolation off and the
  bypass removed (requests from line 135 on). It needs one added line in its environment set-up,
  `process.env.DECKTERM_TRUSTED_TEAM = "1"`, plus its removal in the restore list. That is an explicit, reviewed
  change to a protected test file, because the file tests user management, not the guard.
  `backend/e2e-run-namespace.test.ts` calls `/api/users` under the bypass and is unaffected. The Alice-and-Bob run
  is under isolation and unaffected. No Playwright spec calls these routes.

The handoff queue (`docs/handoffs/2026-12-11-enterprise-upgrade-operator.md`, queue item 1) puts this guard into
the batch of small security fixes. If it lands there, slice I1 below is its specification and is otherwise done.

### 5.10 The features missing under isolation (M5)

For a team that runs AI agents all day, ranked by how often an agent user meets the gap:

Finish first:

1. **Agent signals and the live folder.** Route `syncTmuxRuntimeState` through `term.backend` and the new
   `display-message` formats, and drop the hard-coded fallback path (section 1.2 item 5). Badges,
   "needs you" alerts and Files following the shell depend on it.
2. **History and copy.** 10,000 lines of history and `set-clipboard on` for brokered servers (5.3 item 3). Agents
   print long output; copy from a nested tmux must reach the browser.
3. **Pasting an image for an agent.** Today the image goes to a service-owned folder the mapped account cannot read. Write it through the file helper into a folder in the person's own home, gated like a file upload.

Clear "not available here" message instead (each with the reason in one sentence, in `web/access-denied.js` and
greyed out where the button lives, driven by a list of unavailable surfaces in `/api/foundation/status`):

- **Tasks** (denied for 1.0 by decision D-B4-2; the owner rarely uses Tasks): "Tasks are not available when each
  person works under their own account."
- **Git push, pull and fetch buttons**: "Use these commands in your terminal; they run with your own credentials."
- **Operator views** (the owner's agents run as the service account): "Operator sessions belong to the service
  account and are not shown in isolated mode."
- **Quick-open file list and preview of untracked files**: message now, brokered versions later (S-M each).
- **Uploads over 2 MiB** (`server.ts:10561-10569`): message that names the limit; chunked brokered upload later.

Scroll position control stays off for brokered terminals (`brokered-tmux-backend.ts:52-56`); plain scrolling works.

### 5.11 Identity over time (M12) and Unix permissions (M11)

This plan guarantees the session part of M12: a re-mapped user, a re-used or renamed Unix account, or a disabled
user never inherits a running session (A3-A5, A7, A8). Settings, Trash and history keyed to identities belong to
M6 and the rest of M12 and are out of scope here. For M11 the plan adds nothing in code: under isolation the real
wall is each account's Unix permissions, so the administrator must keep groups and shared folders in line with
the grants (section "Needs a person").

### 5.12 What a reboot does

A reboot ends every tmux server. Transient systemd units are kept only under `/run`, which is a memory file system
cleared at boot (section 8), and the broker's registry also lives under `/run` (`broker.json` `registry_dir`,
`deckterm-broker:316-317`). After a reboot every scope is inactive, so reconcile proves every brokered session
missing and ends it with `isolation_reconcile_missing`; agents show the existing Resume button.

### 5.13 A granted folder reached through a link (slice I14)

**What was wrong.** The **file helper** (`scripts/broker/deckterm-fs-helper`, the program the broker runs as the
person for every file list, read, write, rename and Trash move) opened the granted folder by walking from `/` one name
at a time and refusing every symbolic link, the folder's own path included. The server keeps a granted folder as it is
spelled when it cannot resolve the path itself: a folder inside a person's home (mode `0700`, so the service account
cannot look inside) on a server where `/home` is a link to a data volume stays `/home/<name>/<folder>`. Every file
operation there was refused with `escape_denied`, while git and search in the same folder worked: for them the broker
resolves the granted folder's own path (`os.path.realpath`, as root, before it drops to the person's account) and
then walks every folder below it without following a link (`_fchdir_beneath_root`).

**The rule (who may have put the link there decides; fix round 1 after the independent review).**

1. The server names the granted folder and the path below it as two values, as it already did: `--cwd <granted
   folder>` to the broker and `{"root": <granted folder>, "path": <below it>}` to the file helper. Nothing changes in
   what the server sends and no request gains a field.
2. For the profiles that act on a granted folder for the person (`git`, `search`, and `exec_stdin`, the file
   helper) the broker no longer calls `os.path.realpath`, which follows any link, also one another account put there.
   It walks the given path itself (`resolve_granted_path`), from `/`, one name at a time, holding each folder open:
   every name is opened `O_PATH | O_NOFOLLOW` relative to the folder before it and judged by `fstat` of that
   descriptor (one object, no gap between check and use); a link's target is read through the link's own descriptor.
3. A folder is **trusted** when it belongs to root or to the person and neither its group nor others may write it
   (`mode & 0o022 == 0`); no exception for the sticky bit or for a private group. A link is followed only when every
   folder walked so far, from `/` down to the folder that holds the link, is trusted, and the link itself belongs to
   root or the person. Otherwise the broker refuses before anything is started (`cwd_link_untrusted`).
4. A path with no link on it is never refused by this rule: shared, group-writable folders without links work as
   before.
5. An absolute link target starts the walk again at `/`; a relative one goes on from the folder that holds the link;
   `..` steps back to the folder walked before (a stack of descriptors, `..` is never opened), which restores that
   folder's trust. After 40 links the walk refuses (`cwd_unsafe`). A name the broker cannot open (missing, or refused
   to root as on a home folder from a file server that maps root to nobody: `ENOENT`, `EACCES`, `ENOTDIR`) stops
   the walk: the rest of the path is kept as given, and refused only when it holds `.` or `..`. That fails closed,
   because the person's own walk afterwards follows no link, and a missing granted folder gets the same answer as
   before (the spelling `realpath` gave it, then the person's walk or `chdir` fails).
6. The result names no link. From there nothing changed: the root-owned rules are checked after it (not `/`), the
   drop record carries it, git and search walk it again without following a link as the person
   (`_fchdir_beneath_root`), and the file helper gets it as `DECKTERM_FS_ROOT_REAL` beside the given spelling
   `DECKTERM_FS_ROOT_GIVEN` (both built by the broker; nothing in them comes from the person). The helper uses the
   resolution only when the request's `root` is exactly the given spelling, checks it (absolute, no NUL, not `/`) and
   opens it by its walk from `/` that follows no link; run without the broker (the legacy executor, which also strips
   both variables, or a test) it follows no link at all.
7. Everything below the granted folder is opened exactly as before: `openat2(RESOLVE_BENEATH | RESOLVE_NO_SYMLINKS)`,
   or a walk with `O_NOFOLLOW` on older kernels. A link inside the granted folder is still refused.

8. **The server never resolves a link the broker would refuse (fix round 2).** Under per-user isolation the server
   resolves a link on a granted folder's path, when it stores that folder, only if the broker's rule would follow it;
   otherwise it stores the folder as spelled, marked `link_untrusted`, so the broker's walk meets the link on every
   request and refuses it. The server's walk is `resolveTrustedPath` in `backend/services/trusted-path.ts`: the same
   rule as `resolve_granted_path`, on path names (`lstat`, `readlink`) instead of descriptors. That is enough there:
   inside a trusted chain nobody but root or the trusted accounts can swap a name; after the first untrusted folder
   the walk follows nothing; and whatever spelling the server stores is judged again by the broker's descriptor walk
   on every request, so a swap during the server's walk can at worst store a spelling the broker then refuses. The
   two walks run over one table of layouts and answers (`backend/test-support/granted-walk-cases.ts`); a case where
   they disagree fails. Where the server resolves, and with which trusted owners:
   - the allowed-folder list (`normalizeAllowedRoot` in `foundation-state.ts`, at every start): root and the service
     account (it already controls that list);
   - a person's home when their Unix account is linked (`resolveMappedHome`, then `provisionProjectRoot` with the
     same owners), when it is loaded back at a start (`mappedHomeRefusal`), and where the clipboard route finds the
     home among the stored folders: root and that person.

   Legacy mode keeps `realpath`: there is no wall between people there. A folder reached through a link only root
   controls (a linked `/home`) stays resolved, so the parts of the server that compare a terminal's real folder with
   the granted folders keep finding it. An untrusted link refuses nothing at start; the service starts, and the Setup
   doctor names each folder kept as spelled for an administrator (which folder, where the link is when the server can
   still see it, that file, git and search calls there are refused, and the two ways out). A home stored as spelled
   is loaded back at the next start (its real folder must still pass the home checks); a home whose path now resolves
   through a trusted link to another folder is not loaded, as before.

**Every profile kind, by name.** `assemble_argv` knows five kinds:

- `git`: the trusted walk. git runs an operation on the granted folder for the person.
- `search`: the trusted walk. grep reads the granted folder for the person.
- `exec_stdin` (the `fs` profile, the file helper): the trusted walk. Every file list, read, write and Trash move.
- `pty` (a raw terminal): `os.path.realpath` as before. A shell starting in a folder is like `cd`: no operation runs
  on a path for the person, and the person sees where they are.
- `tmux`: `os.path.realpath` as before. The folder is used only by `new-session -c` (the start folder of the
  person's shell, the same as `pty`). No other tmux subcommand takes `-c`. Since the start-folder fix (13 December
  2026) every tmux client runs from `/`: `new-session` first enters the folder as the person (the check), then
  changes to `/` before the exec, so the person's tmux server, which the first `new-session` starts, never keeps a
  folder that can be removed (tmux 3.8 starts every later pane in its own working folder once that folder is gone).
  The other subcommands (`attach-session`, `kill-session`, `has-session`, `list-sessions`, `list-clients`,
  `capture-pane`, `copy-mode`, `send-keys`, `set-option`, `display-message`, `pipe-pane`, `start-server`,
  `kill-server`) use no folder: they no longer enter it, so a removed start folder cannot make them fail. The server
  also sends `/` as `--cwd` for every tmux call except `new-session` (`BROKERED_TMUX_CLIENT_CWD` in
  `brokered-tmux-backend.ts`), so the same holds with a root helper from before the fix.

**What the person sees.** The refusal reaches the routes as `deckterm-broker: cwd_link_untrusted: …` on the broker's
error output. File routes (`fsErrorResponse`), git status (`classifyGitStatusFailure`), git branches, the git path
calls (`gitCwdAtTop`) and search and replace answer 403 with reason `cwd_link_untrusted` and one sentence: "This folder
is reached through a link that another account could change. Ask an administrator to grant the folder by its real
path." Other git routes show that sentence as their error message.

**Why it is safe.** A link is followed only when nobody but root or the person could have put it there or could
replace it: another account can place or replace a link only in a folder it may write, or under a folder it may
swap, and either makes the chain untrusted, so the link is refused. A link in a chain that only root and the person
can change reaches only what the person's own terminal reaches. The final open is still a walk that follows no link,
run as the person after the privilege drop, so root's walk gives the person no reach beyond their own permissions.
The boundary between people (Unix accounts) is unchanged.

**Races considered.**

- Another account places or swaps a link on the granted folder's path (the independent review's P1: Bob's granted
  folder in a shared folder, replaced by Alice with a link to Bob's private folder): the chain or the link is not
  trusted, so the broker refuses and nothing runs.
- A folder on the walked path replaced after the broker held it open: the broker goes on from its descriptor, and its
  result is walked again by the person without following a link, so a link placed there is refused.
- A link swapped into the resolved path after the walk: the person's walk refuses (`escape_denied` for files,
  `cwd_unsafe` for git and search), nothing runs.
- The person retargets a link in a trusted chain (their own): they reach what their own account reaches anyway.
- A real folder replaced by another real folder after the walk: the person's walk opens the new one with their own
  permissions; this race existed before and gives nobody more reach.
- A link inside the granted folder swapped in during an operation: refused, as before.
- A request whose `root` differs from the broker's `--cwd` (a server fault): the helper does not use a resolution
  made for another folder and falls back to the old rule.
- A link that resolves the granted folder to `/`: refused after the walk, as before.
- A swap before the folder is stored (an allowed-folder entry replaced by a link while DeckTerm is stopped, or a home
  replaced before the owner links the account): the server's own walk sees the link at that moment; if another
  account could have placed it, the folder is stored as spelled, so the broker meets the link on every request and
  refuses it, also for an owner or administrator, who holds `root.use` on every stored folder; no folder is stored
  for the link's target. A link only root or the person controls is resolved, as the broker would follow it anyway.

**Where the server resolves a path itself (the trace of fix round 1).** The server resolves a granted folder only
when it stores it, never per request: the folders of `ALLOWED_FILE_ROOTS` at every start (`normalizeAllowedRoot`,
`foundation-state.ts`), a person's home once, when their Unix account is linked (`resolveMappedHome`), and a stored
home is checked again at every start (`mappedHomeRefusal`). Per request `resolveScopedFsPath` (`server.ts`) matches the
client path against the stored spellings without touching the disk and sends the stored spelling as `--cwd` and as
the request's `root`, for files, git and search alike. Rule 8 makes every one of those moments follow the broker's
rule.

**Left as it is.** Git routes other than status, branches and the path calls (diff, log, show, stash, commit, …)
answer the broker's refusal with their own error code and the plain sentence as their message, without the
`cwd_link_untrusted` reason. `pty` and `tmux` keep `realpath` (above).

**Versions.** The requests the server sends do not change, so the broker protocol stays 3 and so does the protocol the
server requires. With a broker and file helper installed before this slice, file operations in such a folder are
refused as before; the start-up handshake already reports that the installed files differ from the release's copy,
and a doctor line names the case: a granted folder reached through a link while the installed root helper files differ
from this release's copy, with the advice for a link another account could change (grant the folder by its real path,
or make the folder that holds the link writable only by its owner). The fix is the usual step after an upgrade: run the root step with `--isolation` again (security
model §9.6).

**Also in this slice.** The broker starts git with `LC_ALL=C`, so git's messages are English whatever language
`broker.json` configures: the server reads two of them letter for letter (`gitNoWorkTreeMessage`) to tell "not a
repository" from a failure. Search already ran with `LC_ALL=C`.

## 6. Security invariants and how each is tested

| # | Invariant | Test (fails first in the slice named) |
|---|---|---|
| V1 | A session is only ever reconnected for the person who created it, through the account it was created under. | Decision table in `isolation-adoption.test.ts` (I7); e2e "re-mapped user is not adopted" (I7). |
| V2 | Disabled wins: a disabled person's sessions are never adopted and their scope is stopped. | Unit table (I7); e2e "disabled while stopped" (I7); `foundation-isolation-revocation.test.ts` (I5). |
| V3 | Account drift fails closed exactly as at spawn time: suspend, end, stop the scope. | Unit table (I7); e2e with a changed uid on a throwaway account (I7). |
| V4 | Only a tmux server inside the uid's DeckTerm scope and running as that uid is adopted. | `broker-protocol-schema.test.ts` with sample cgroup and status text (I4); e2e "foreign server" (I7). |
| V5 | Only proof of absence ends a row; unclear answers leave it active and unattached. | Unit table (I7); `foundation-isolation-restart.test.ts` with a broker that times out (I7). |
| V6 | No legacy row is resurrected under isolation, and a brokered row is never probed or attached through the shared tmux server. | `foundation-isolation-restart.test.ts` asserts no shared-backend call for brokered rows (I7). |
| V7 | The broker stays the only root boundary: new requests are fixed-shape, read-only or fixed-value, and tmux queries run as the user. | Broker schema tests (I2, I4); one independent review of each broker slice. |
| V8 | Start-up refuses a broker whose protocol range excludes the server's requirement. | `broker-version.test.ts` (I2); e2e negative boot with an old broker (I2). |
| V9 | Revocation (disable, suspend, delete, drift) also ends sessions that are active in the database but not attached. | `foundation-isolation-revocation.test.ts` (I5); e2e (I9). |
| V10 | Homes are reloaded only for active, eligible mappings; roots removed from `ALLOWED_FILE_ROOTS` do not return. | `foundation-roots-reload.test.ts` (I3). |
| V11 | Every adoption decision writes an audit row with a specific reason. | Unit and restart tests assert the rows (I7). |
| V12 | Isolation off behaves as before: legacy reconcile, roots and broker check unchanged; only the three guarded routes change. | Existing suite green including `foundation-c1-multisession.test.ts` (reconcile test at line 175); legacy branch untouched in diff review. |
| V13 | With isolation off and no trusted-team declaration, no second person can be added. | `team-guard.test.ts`, `foundation-team-guard.test.ts` (I1). |
| V14 | Under isolation a symbolic link on the granted folder's own path is followed only when every folder on its way and the link itself belong to root or the person and no one else may write them (the broker's trusted walk, for git, search and the file helper); never below the granted folder, and the final open follows no link. | `broker-granted-walk.test.ts`, `trusted-path.test.ts` (both walks, one table), `foundation-trusted-roots.test.ts`, `broker-child-env.test.ts`, `fs-helper-contract.test.ts` (I14); e2e "a granted folder reached through a link" and "a granted folder that another account replaced with a link" and "a link swapped in before a start" (I14). |

**Note on V6, 14 December 2026.** A row that is not brokered was a terminal opened before isolation was switched
on; its shell runs as the service account in the shared tmux server, which survives the restart
(`KillMode=process`). Ending only the row left that shell running under the service account, out of DeckTerm's
sight, until the machine restarted. Start-up now also ends that row's own session there, as the service account
(`backend/services/legacy-shared-session.ts`): first whether the session is there (`has-session -t =<name>`; a
session that is gone is asked nothing more and logs nothing), then one stop by exact name (`kill-session -t
=<name>`), each tmux process with its own limit of a quarter of the start-up deadline and killed at it. The lane
starts beside step 1, and before each stop it checks that start-up still waits and that the row is still active.
Limits: with the tmux backend off nothing is asked, so a tmux server of an earlier start may still run; a program
that detached itself from its terminal survives the session's end; a stop that fails is one journal line and the
audit value, and nothing tries it again (since 2026-12-24 such a row stays active and the stop is tried again, see
the note in section 5.4). V6 holds as written: no legacy row is resurrected, and a brokered row is
never probed or attached through the shared tmux server; the restart test asserts the liveness question and one
stop, both about the legacy row's session, and no call about a brokered row. Decision record:
`docs/plans/2026-12-14-isolation-switch-command.md`, section 2.2.

## 7. Testing in CI where root exists

Nothing in this plan is installed on a real server. The development host keeps running without isolation; its
unit uses the legacy bypass, which isolation refuses to start with (`server.ts:12486-12489`). Isolation is proven
only on the GitHub-hosted machine of the `isolation-e2e` job, which has passwordless `sudo` and real systemd
(section 8; `run.sh` checks both and fails loudly).

- Unit level (every push, no root): pure decision tables (adoption, protocol range, team guard), broker request
  parsing loaded from the Python file the way `backend/broker-tmux-schema.test.ts` does, and foundation tests with
  a mocked broker client the way `backend/services/brokered-tmux-backend.test.ts:7-34` does.
- End-to-end (every push, root on a throwaway machine): the harness gets `restart()` (stop with SIGTERM, start
  again in the same mode on the same state folder). The process is a child of the test, so its per-user servers
  survive it the way they survive a service stop. New `describe` blocks: restart keeps alice's shell (a marker
  variable and the same shell process id are still there; a shell-integration marker printed after the restart
  reaches the server); restart re-loads homes; disabled-while-stopped; re-mapped-while-stopped; uid drift;
  foreign server; old broker refused; pre-upgrade rows ended once. "While stopped" changes are written straight
  into the database, as the harness already seeds the owner offline (`harness.ts:161-187`).
- The harness must stop listing the homes in `ALLOWED_FILE_ROOTS` (and use a comma), otherwise the home-reload
  test would pass through the environment roots. That is an explicit change to the protected harness.
- Clean-up after the suite stops every `deckterm-tmuxsrv-*` scope it created.
- Upgrade and rollback across broker versions (M13): install protocol 3, boot a server that requires 3 (passes);
  boot the previous release's server code against it (passes, `check` still prints `ok`); install a copy with
  protocol 1 and boot (refused with `broker_too_old`).

## 8. Facts from documentation, and what was not checked

- tmux `has-session` exits 0 when the session exists and 1 otherwise. Source: tmux manual (`tmux.1` in the tmux
  repository), via Context7 `/tmux/tmux`.
- tmux formats `pid` = "Server PID", `session_created` = "Time session created", `session_name` = "Name of
  session"; `list-sessions -F` takes a format. Source: `tmux.1` on the tmux master branch (FORMATS table), and
  Context7 `/tmux/tmux`.
- `pipe-pane -o` "only opens a new pipe if no previous pipe exists, allowing a pipe to be toggled with a single
  key". Source: `tmux.1`, master branch. The repository's own comment says the second call closes the pipe on tmux
  3.4 (`tmux-terminal-backend.ts:974-978`).
- `history-limit` is listed among session options and `set-clipboard` among server options. Source: `tmux.1`, master.
- `systemd-run --scope` creates a transient scope unit, attaches the caller's process to that scope's control
  group and then executes the command inside it; `--collect` sets `CollectMode=inactive-or-failed`. Source: systemd
  repository, `src/run/run.c`, via Context7 `/systemd/systemd`.
- `KillMode=process` kills only the unit's main process on stop. Source: `man/systemd.kill.xml`, via Context7.
- Transient units are stored under `/run/systemd/transient` for the system manager, and `/run` is mounted by systemd
  as a tmpfs; transient units are therefore lost at reboot. Source: systemd `src/libsystemd/sd-path/path-lookup.c`
  and `docs/SYSTEMD_FILE_HIERARCHY_REQUIREMENTS.md`, via Context7.
- GitHub-hosted Linux runners use passwordless `sudo`. Source: docs.github.com, "GitHub-hosted runners",
  Administrative privileges. `CI` is always `true` in GitHub Actions. Source: docs.github.com, "Variables",
  Default environment variables.

Not checked: the default slice of a scope that the system manager creates through `sudo` (only that it is a unit
of its own); the tmux version Ubuntu 24.04 installs on the runner and whether its `pipe-pane -o` toggles the same
way (the repository says it does on 3.4); the tmux version on the company server; whether agent badges are in
fact empty for brokered terminals today (read, not run); Python's `hashlib` was not looked up (standard library).

The implementation plan, with the slices, what needs a person, what is out of scope and the open questions, is in [2026-12-12-isolation-survives-restart.md](./2026-12-12-isolation-survives-restart.md).
