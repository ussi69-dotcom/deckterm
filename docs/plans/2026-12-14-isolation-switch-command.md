# A command that switches per-user isolation on, and one journal line per root-helper call

Design and delivery record, 2026-12-14. Branch `feature/isolation-switch`. Two leads of
`docs/plans/2026-12-14-company-install-proof-and-root-helper.md`, section 5.

## In plain words

On a company server DeckTerm runs every colleague's terminals and files under that colleague's
own Unix account (per-user isolation, install guide section 7). Until now the administrator
switched it on by adding one line to the settings file by hand and restarting. When something
the server needs for isolation was missing, the restart failed and the reason was only in the
service's log. Now one command does the switch: it first runs the checks DeckTerm runs when it
starts with isolation on, writes the line only when they all pass, and prints the restart
instead of running it. Separately, the root helper's `sudo` rule no longer fills the system
journal with two session lines for every call; sudo's own line per call stays.

Words used here. The **root helper** is the set of three root-owned programs in
`/usr/local/lib/deckterm` that start each person's programs as that person. The **root step**
is `scripts/install-root.sh --isolation`, which installs it. The **settings file** is
`~/apps/deckterm/shared/.env`. The **start-up gate** is the part of start-up that refuses
isolation without an owner, with unreviewed admins or wildcard grants, or beside
`DECKTERM_LEGACY_NO_BOOTSTRAP`.

## 1. The finding

**Terminals opened before the switch keep their shells under the service account.** With
isolation on, the first start ends every terminal row that is not a brokered one
(`decideBeforeServer`, reason `isolation_reconcile_legacy_row`, effect "end" only), never
asks DeckTerm's shared tmux server about it (the isolation branch of
`reconcileSessionsOnStartup` returns before the shared server is asked; the restart test
asserts no call to it), and skips the recovery of the shared tmux server's sessions
(`recoverTmuxSessions` returns 0 under isolation). The unit's `KillMode=process` keeps that
tmux server alive across the restart. So the shells, and any program in them, keep running
under the service account, which can read the database and the sign-in key, with no way to
reach them from DeckTerm, until the machine restarts. If isolation is later switched off, the
next start ends them (`recoverTmuxSession` kills a session whose row is ended).

Fixed in the server (round 2, section 2.2): a start with isolation on now ends those
terminals' sessions too.

**The settings file's lock covers one process** (`underSettingsWriteLock` is a promise chain
inside the server); the command writes through the same functions. Since round 3 the command
refuses to write when the file's text is not the text its checks read ("The settings file
changed while it was being checked; nothing was written. Run this command again."): compared
when the write starts and, since round 4, once more right before the rename. What remains: a
change by another writer between that last comparison and the rename (a few system calls)
can still be lost, and a Setup write that lands right after the command's own write is not
ordered against it. A lock both can take is a lead (section 5).

## 2. What changed, and the decisions

### 2.1 The command

```bash
bash ~/apps/deckterm/current/scripts/isolation-on.sh
```

Run as the service account, after the first owner exists. The wrapper refuses root, changes
into the release's folder and runs the Bun the unit starts (`~/.bun/bin/bun --no-env-file
--no-install`) and parses nothing; the program reads `install.json` through
`scripts/install-record.ts`'s reader and refuses unless it runs from the release `current`
names. The change of folder (round 3): Bun reads a `bunfig.toml` from the folder it is
started in and runs its `preload` entries before the script, also with those two flags;
started from the release's folder it does not.

- **Why this form.** It is the form of `upgrade.sh` (one line from the running release, a
  shell wrapper over a Bun program, like `doctor.sh` and `install.sh`). Dropped: the form of
  `owner-transfer.ts` (`bun --env-file=<settings file> scripts/...`), which hands the settings
  to the process through Bun's own reader and needs a `cd`; this command reads the settings
  file as data with systemd's rules, as the doctor does.
- **The checks, before anything is written**, each with the server's own code. Every failing
  check is one sentence with the one way on; all are printed at once, nothing is written, the
  exit status is 1.

| Check | Code it calls | What start-up does with it |
|---|---|---|
| The unit can be read (`systemctl --user show`), its `Environment=` exactly | `parseUnitShow` | The settings the next start gets |
| No-new-privileges on the unit, and every other start-up configuration error, on the settings after the change | `validateStartupConfig` with `unitNoNewPrivileges` | Refuses (`StartupConfigError`) |
| No-new-privileges of the running service (round 3): the unit's `MainPID`, then `NoNewPrivs:` in `/proc/<pid>/status`, then `/proc/<pid>/cgroup` must still name the unit; since round 4 a service that does not run, a file that cannot be read or a process that left the unit refuses | `readProcessNoNewPrivs`, `readProcessCgroup` | Start-up reads its own flag, which a restart inherits from the account's systemd |
| The start-up gate: owner, unreviewed admins, unreviewed wildcard grants, legacy bypass | `evaluateMultiuserGate` (new, shared with start-up) | Refuses (`multiuser.gate` deny) |
| The root helper as data: installed, serving this account, the running release's copy (a newer kept release's copy still serves) | `readRootHelper` | Starts with a warning when files differ |
| The root helper asked as start-up asks it, and its protocol | `brokerCheckDetailed`, `decideBrokerCompatibility`, `REQUIRED_BROKER_PROTOCOL` | Refuses (self-check failed, `broker_too_old`, `broker_too_new`) |

  Stricter than start-up on purpose, in one list (each refusal names the one way on):
  - An older or unknown copy of the root helper refuses although start-up would only warn:
    isolation starts from a known root helper, the running release's copy (or a newer kept
    release's, which still serves it). The refusal names the root step that installs it.
  - The unit lists an `EnvironmentFile=` whose real path is not the settings file: the command
    cannot know the settings DeckTerm starts with. Move those settings into the settings file,
    or switch by hand (guide section 7). (Round 3.)
  - The account's systemd environment (`systemctl --user show-environment`, names only; a
    value is never read or printed) has a name that neither the unit's `Environment=` nor the
    settings file sets, and that is a `DECKTERM_` name (round 3) or a name the start-up check
    of the settings reads (round 4: recorded while the check runs, through a wrapper around the
    settings object, so there is no hand-kept list of setting names). Left out: the short list
    `SERVICE_BASE_VARIABLES` (HOME, PATH, LANG and the like), which every user service gets
    from systemd or the command sets itself. The fix: `systemctl --user unset-environment
    <NAME>`, or write it into the settings file. An answer that cannot be read refuses too.
  - Round 4: the unit must list the settings file among its `EnvironmentFile=` lines (an empty
    list refuses); a settings file that does not exist is its own refusal (two identical path
    strings are the same file); a unit with a non-empty `UnsetEnvironment=` refuses. These
    refusals about what the command cannot see apply also when `DECKTERM_OS_ISOLATION=1` is set
    already: then no "Nothing to do", but exit 1 under "DECKTERM_OS_ISOLATION=1 is already set
    in ..., but this command cannot tell that DeckTerm starts with it:".
  - Round 4: the no-new-privileges evidence must be there before a write. The unit's
    `NoNewPrivileges` property must be a plain yes or no; the service must be running (its next
    start inherits the flag from this account's systemd, which only the running process shows:
    "start DeckTerm, then run this command again"); its `/proc/<pid>/status` must be readable;
    and after the read, `/proc/<pid>/cgroup` must still name the unit ("run this command
    again"). A running service with the flag refuses with what to do when the setting was
    already removed (restart DeckTerm with isolation still off, then run this command again).
  - `DECKTERM_STATE_DIR` is set and not an absolute path: the command never resolves a path
    against the folder it runs in. (Round 3.)
  - `DECKTERM_LEGACY_NO_BOOTSTRAP=1` in the settings refuses whatever the runtime variables
    say (the variables that let it take effect can come from outside the files the command
    reads). The sentence says it is set, that a production server ignores it, and that it must
    be removed first. (Round 3; the gate's own legacy line is no longer printed beside it.)
- **The write** goes through `switchIsolationOnInSettingsFile` in
  `backend/onboarding-doctor.ts`: `readSettingsForWrite`, then the checks above, then
  `settingsWriteRefusal` (now given the unit's no-new-privileges fact), then
  `writeEnvFileUpdates`, under the same lock function as Apply and every Setup fix. The file
  keeps its mode, owner and group; a line `DECKTERM_OS_ISOLATION=0` is replaced in place.
  For the shared check's sign-in rank the running server's settings are the unit's values
  with the settings file over them (round 2: the unit's values alone could refuse a write that
  changes no sign-in setting), and the switch's words in that check's sentence say "would
  leave sign-ins checked", not "checks sign-ins": isolation changes no sign-in setting.
- **No audit row from the command.** The running server holds the state folder (its
  ownership lock); `owner-transfer.ts` writes its audit row only because it runs with the
  server stopped and takes that lock. The switch is recorded by the server's own
  `multiuser.gate` row at the next start (allow, with the owner as actor, or deny with the
  violations). Dropped: writing a row from beside a running server.
- **It restarts nothing.** It prints, in this order: what the restart does, then
  `systemctl --user restart <unit>` (the unit from `install.json`), then the next step. The
  restart ends the terminals open now that are not brokered (the condition start-up ends a row
  by: not brokered, or brokered without a uid) and the programs running in them (section 2.2),
  listed with their folders and ages (ten at most, then "and N more"), so what runs there is
  finished or saved first. A program that detached itself (`nohup`, `setsid`) keeps running
  under the service account and is the administrator's to end; a terminal whose session could
  not be ended is named in the journal. The next step: every person's own Unix account, linked
  in Settings, Users (guide section 7, step 5).
- **Run again with isolation on**: "Nothing to do: DECKTERM_OS_ISOLATION=1 is already set in
  <where>", where is the settings file or the unit's `Environment=`, whichever sets it; exit
  status 0, nothing checked or written.
- **Only on.** It takes no argument; switching off stays a hand edit (guide section 7).
- **Not a Setup button.** A switch whose next start can refuse would leave no page to undo it.

The installer's last line (also after `--guide`) names the command instead of the hand edit.

### 2.2 Terminals opened before isolation end with their sessions (rounds 2 and 3)

At a start with isolation on, a row that is not brokered (`isolation_reconcile_legacy_row`: a
terminal opened before the switch) now has its own session in DeckTerm's shared tmux server
ended, as the service account, then the row is ended (`backend/services/legacy-shared-session.ts`,
`applyIsolationDecisions` in `backend/server.ts`). The session name is the one DeckTerm derives
from the row's id.

- **The order (round 3).** First whether the session is there, by exact name
  (`has-session -t =<name>`). A session that is gone is `already_gone`: nothing else is asked
  and nothing is logged. Otherwise one stop by exact name (`kill-session -t =<name>`: a bare
  target also matches the start of another session's name when the exact one is gone), through
  the shared backend's bounded call; on success its pipe log is deleted, as `kill()` does
  (which now asks by exact name too). Each of the two tmux clients has its own limit, a
  quarter of the start-up deadline, and is killed at it; this is no bound on the two calls
  together (preparing the socket folder, reading the output and deleting the log add time).
  After a limit nothing more is asked about that row.
- **Round 4.** Right after the liveness answer, before a failed or timed-out answer becomes a
  final outcome, the lane asks whether the caller still wants the stop (`mayStop`): a caller
  that start-up stopped waiting for, or whose row was ended meanwhile, records nothing
  (`missing` stays `already_gone`). The liveness question goes through the backend's bounded
  runner (`sessionLivenessWithin`), so its read of the error output after the limit is
  bounded too; `sessionLiveness`, which every other caller uses, is as it was before round 3.
  One stop is in flight per session name, shared by start-up and a restore: a second caller
  gets the first one's result, and after `not_reached` a caller tries again.
- **The lane (round 3)** starts beside step 1, so a revocation in step 1 that waits until the
  deadline no longer leaves every earlier terminal untouched. Before each stop the lane checks
  that start-up still waits and that the row is still active; a row it did not reach stays
  active and is judged again when next opened.
- **Not through `killTmuxSessionIfLast` (round 3).** That call has no bound and logs "kill-session
  failed" for a session that is already gone. Its check that no other DeckTerm view uses the
  session has nothing to find here: with isolation on, a create and a linked view get only a
  brokered context or a refusal from `resolveExecutionContext`, a restore of such a row goes to
  `restoreIsolatedSessionNow`, the shared recovery and operator attaches are off, and a linked
  view keeps its source's kind and session name. The comment above `endLegacySharedSessionOfRow`
  says so.
- A failed or unanswered stop still ends the row: one log line names the session and says its
  shell may still run under the service account. (Leaving such a row active was considered and
  withdrawn: no route can end an active row without a live handle.) The audit row's data has
  `sharedSession`: `ended`, `already_gone`, `not_ended` or `no_tmux_backend`.
  **Note, 2026-12-24.** This no longer holds. A session opened before isolation whose stop is not proven
  stays in the list and can be ended by hand. The stop is tried again when somebody asks for the session
  and at the next start, and no audit row says `not_ended` any more. This also replaces limit (3) below
  and the same words in section 4. See `docs/plans/2026-12-24-session-end-proof.md`, section 10.
- The start-up line counts them: "ended N (M opened before isolation, K of them with their
  tmux session ended)".
- V6 of the isolation-survives-restart design holds as written: no legacy row is resurrected,
  and a brokered row is never asked about on the shared tmux server (the restart test asserts
  the liveness question and one stop, both about the legacy row's session). Its table row and a
  dated note say so.
- **Limits.** (1) With the tmux backend off nothing is asked, so a tmux server left by an
  earlier start with the backend on may still run. (2) A program that detached itself from its
  terminal (`nohup`, `setsid`) survives the session's end. (3) A stop that fails is one
  journal line and the audit value; nothing tries it again.
- Dropped: only telling the administrator (a hand edit of the settings file skips the command,
  and people forget), and the command refusing while terminals are open (it would make the
  switch wait on every person and still leave a hand edit uncovered).

### 2.3 The root helper's sudo rule

`scripts/broker/install-broker.sh` writes:

```
Defaults!/usr/local/lib/deckterm/deckterm-broker env_reset, !pam_session
<service account> ALL=(root) NOPASSWD: /usr/local/lib/deckterm/deckterm-broker
```

From `man sudoers` of sudo 1.9.15p5 (Ubuntu 24.04): Defaults may affect "a specific command
('Defaults!cmnd')"; "Per-command entries may not include command line arguments"; only "fqdn,
group_plugin, runas_default, sudoers_locale" are parsed before the others; for `pam_session`:
"If PAM session support is disabled, resource limits may not be updated for the command being
run". So the flag is bound to the helper's path and covers every call, whatever its arguments.
sudo's own `COMMAND=` line stays: it comes from sudo's logging, not from PAM. `visudo -c`
still checks the file before it is installed.

What PAM's session stack did for the helper on Ubuntu 24.04 (`/etc/pam.d/sudo`): `pam_limits`,
`pam_env` (the system locale), `pam_umask` and `pam_unix`'s two lines. The helper relies on
none of them: it sets its own umask and locale, and the per-person limits are systemd scope
properties. Dropped: a global default (it would silence every sudo session on the machine).

An installed server keeps the old rule until the root step runs again. The comparison of the
installed root helper covers its three programs only, on purpose, and is not widened.

**What it switches off, and how a site keeps the session (round 3).** The root step switches
sudo's PAM session off for the helper's command only. The `COMMAND=` line of every call stays.
Whatever else a site put into sudo's session stack (limits, namespaces, auditing modules) does
not run for helper calls. A site that needs it adds one drop-in that sorts after the root
step's `/etc/sudoers.d/deckterm-broker`, for example `/etc/sudoers.d/zz-deckterm-site`, mode
0440, checked with `visudo -cf`:

```
Defaults!/usr/local/lib/deckterm/deckterm-broker pam_session
```

The root step never touches that file. Why it wins, from `man sudoers` of sudo 1.9.15p5:
"sudo will suspend processing of the current file and read each file in /etc/sudoers.d,
skipping file names that end in '~' or contain a '.' character", and "Files are parsed in
sorted lexical order"; "Defaults entries are parsed in the following order: global, host,
user, and runas Defaults first, then command defaults. If there are multiple Defaults
settings of the same type, the last matching setting is used." CI proves it in U08 (below).

## 3. Evidence

- New tests, each seen to fail first: `backend/services/multiuser-gate.test.ts` (4),
  `scripts/isolation-on.test.ts` (20, with a scratch home, a real database and stand-ins for
  systemd and the root helper), cases in `scripts/fresh-install-e2e/steps.test.ts` (the
  sentences, the readers of the command's output, of the journal and of the start-up line, the
  sudoers line, the guide's step 4), `backend/services/legacy-shared-session.test.ts` (5) and
  four cases in `backend/foundation-isolation-restart.test.ts` (the legacy row's session
  stopped once and counted; a failed stop; a stop that never answers; no call about a brokered
  row).
- The start-up gate's tests (`backend/startup-failure.test.ts`, 19) pass unchanged after the
  extraction; the two type checks and the test census pass.
- What only CI shows (`fresh-install-isolation`): U08 runs the command before anyone owns the
  server and expects exactly the no-owner refusal and an unchanged settings file; then three
  calls of the root helper through sudo must leave three `COMMAND=` lines and no
  `pam_unix(sudo:session)` line from those sudo processes. U11 switches isolation on with the
  command, runs the restart it printed, expects no session line for the server's own helper
  calls, and expects "Nothing to do" from a second run. Before the switch the owner opens a
  terminal whose shell runs under the service account; the command names its folder, and
  after the restart that shell is gone as root sees it, the terminal is not listed and the
  start-up line counts it. `isolation-e2e` installs the helper
  with the same script, so its per-person limits run under the new rule.
- Round 3, each seen to fail first: in `backend/services/tmux-pipe-hygiene.test.ts`, the
  exact stop names `=<name>` and ends only the session of that exact name, and a stop that
  never answers is killed at its limit; `backend/services/legacy-shared-session.test.ts`
  rewritten for the order (7); in `backend/foundation-isolation-restart.test.ts`, a session
  already gone is asked no stop and logs nothing, a row ended meanwhile is not stopped, after
  the deadline no new stop starts, and with a revocation that never answers the earlier
  terminal's session is still ended inside the deadline; in `scripts/isolation-on.test.ts`,
  the wrapper's start folder, the running service's flag, each stricter refusal, the file
  changed while it was checked, brokered rows not counted, the order of the lines and the
  Nothing to do source; `backend/env-file.test.ts`, `backend/systemd-unit-show.test.ts`,
  `backend/no-new-privileges.test.ts`.
- Round 3 in CI: U08 adds the site drop-in that turns the PAM session back on for the helper
  (one call: the session lines are back), removes it (also when a check fails; one call: none).
  U11 accepts the earlier terminal listed as ended (`GET /api/terminals` lists the newest ended
  rows too) and checks the order of the command's lines; the later steps take "listed as
  active", not "listed", as proof that a colleague's terminal survived.

- Round 4, each seen to fail first: `legacy-shared-session.test.ts` (a probe that times out
  after the caller was superseded returns `not_reached`); `tmux-pipe-hygiene.test.ts` (the
  lane's liveness question ends within its bounds while something holds its error output);
  `foundation-isolation-restart.test.ts` (two callers, one stop, one outcome);
  `env-file.test.ts` (a change made while the new file was written is not written over);
  `isolation-on.test.ts` (a start-up setting only in the account's systemd environment, each
  missing piece of no-new-privileges evidence, the unit that does not read the settings file,
  a missing settings file, `UnsetEnvironment=`, refusals when the switch is set already, the
  words); `no-new-privileges.test.ts` and `systemd-unit-show.test.ts` (the two new readers).
  U08 no longer requires exit 0 from `visudo -c` over the whole configuration (CI's runner
  has a file of its own with the wrong mode): it requires the line that the site drop-in
  parsed OK.

## 4. Limits

In one list:

- The command does not re-run start-up's check of the tmux program (its minimum version): that
  rule does not depend on isolation, the running service passed it at its start, and start-up
  still refuses a tmux program that fails it (round 4 review, declined).
- A tmux socket path that is gone is read as "no server", as everywhere in DeckTerm
  (`classifyTmuxHasSession`): the socket lives in DeckTerm's own state folder, which only the
  service account writes and nothing of DeckTerm removes while the server runs; with the path
  gone no stop could reach that server either; and reading it as a warning would be wrong in
  the common case of a restored database on a new machine, where no socket was ever made
  (round 4 review, declined). Looking at the processes is the sweep lead (section 5).
- The write's last step: a change by another writer between the last comparison and the
  rename can still be lost; the lock across processes stays a lead (section 1).
- With the tmux backend off nothing is asked about earlier terminals, so a tmux server of an
  earlier start may still run; a program that detached itself from its terminal survives its
  session's end; a stop that fails is one journal line and the audit value, and nothing tries
  it again (section 2.2).
- Each of the two tmux clients of the earlier-terminals lane has its own limit; there is no
  bound on the two calls together.
- It does not repeat the company sign-in file checks (`checkOidcAtStartup`): switching
  isolation on does not change them, and the running server passed them.

## 5. Leads, not built

- The settings file's lock is a promise chain inside one server process. The command now
  refuses to write over a file that changed while it checked (round 3); one file lock that the
  server's lock and the command both take would also order a Setup write that lands right
  after the command's.
- A start with isolation could look through DeckTerm's own shared tmux server for sessions no
  row names (sessions of an earlier start whose rows are gone). First check what else lives
  there, such as the task runner's terminals, before anything there is ended.
- A way to see the session lines' absence on an installed server without a root step (a
  doctor line that reads the drop-in) would widen what the comparison reads; not done.
