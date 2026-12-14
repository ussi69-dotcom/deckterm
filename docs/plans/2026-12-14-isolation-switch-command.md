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
inside the server); the command writes through the same functions, but a Setup write in the
same milliseconds could still lose one of the two changes. A lock both can take is a lead
(section 5).

## 2. What changed, and the decisions

### 2.1 The command

```bash
bash ~/apps/deckterm/current/scripts/isolation-on.sh
```

Run as the service account, after the first owner exists. The wrapper refuses root, runs the
Bun the unit starts (`~/.bun/bin/bun --no-env-file --no-install`) and parses nothing; the
program reads `install.json` through `scripts/install-record.ts`'s reader and refuses unless it
runs from the release `current` names.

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
| The start-up gate: owner, unreviewed admins, unreviewed wildcard grants, legacy bypass | `evaluateMultiuserGate` (new, shared with start-up) | Refuses (`multiuser.gate` deny) |
| The root helper as data: installed, serving this account, the running release's copy (a newer kept release's copy still serves) | `readRootHelper` | Starts with a warning when files differ |
| The root helper asked as start-up asks it, and its protocol | `brokerCheckDetailed`, `decideBrokerCompatibility`, `REQUIRED_BROKER_PROTOCOL` | Refuses (self-check failed, `broker_too_old`, `broker_too_new`) |

  An older or unknown copy of the root helper refuses although start-up would only warn. This
  is stricter than start-up on purpose: isolation starts from a known root helper, the running
  release's copy (or a newer kept release's, which still serves it). The refusal names the
  root step that installs it.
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
- **It restarts nothing.** It prints `systemctl --user restart <unit>`, the unit from
  `install.json`, what that restart does: it ends the terminals open now with the programs in
  them (section 2.2), listed with their folders and ages (ten at most, then "and N more"), so
  what runs there is finished or saved first; and the next step: every person's own Unix
  account, linked in Settings, Users (guide section 7, step 5).
- **Run again with isolation on**: "Nothing to do", exit status 0, nothing checked or written.
- **Only on.** It takes no argument; switching off stays a hand edit (guide section 7).
- **Not a Setup button.** A switch whose next start can refuse would leave no page to undo it.

The installer's last line (also after `--guide`) names the command instead of the hand edit.

### 2.2 Terminals opened before isolation end with their sessions (round 2)

At a start with isolation on, a row that is not brokered (`isolation_reconcile_legacy_row`: a
terminal opened before the switch) now has its own session in DeckTerm's shared tmux server
ended, as the service account, through the call a start-up without isolation uses for a
session whose row is ended (`killTmuxSessionIfLast`), then the row is ended
(`backend/services/legacy-shared-session.ts`, `applyIsolationDecisions` in
`backend/server.ts`). The session name is the one DeckTerm derives from the row's id.

- These rows are applied in their own lane beside step 2, as the rows that wait for their own
  unit's stop are, so they hold back no other row. One stop (and, after a failed one, one
  liveness question) is bounded by half the start-up deadline.
- A failed or unanswered stop still ends the row; a session that is not there any more (no
  tmux server after a reboot) is no warning. Otherwise one log line names the session and
  says its shell may still run under the service account. The audit row's data has
  `sharedSession`: `ended`, `already_gone`, `not_ended` or `no_tmux_backend`.
- With the tmux backend off there is no shared session and nothing is asked.
- The start-up line counts them: "ended N (M opened before isolation, K of them with their
  tmux session ended)".
- V6 of the isolation-survives-restart design holds as written: no legacy row is resurrected,
  and a brokered row is never asked about on the shared tmux server (the restart test asserts
  exactly one stop, of the legacy row's session). Its table row and a dated note say so.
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

## 4. Limits

- The command reads the unit's `NoNewPrivileges=` setting, as the command-line doctor does;
  a flag that another sandboxing setting turns on is not in it. Start-up reads the real flag.
- It does not repeat the company sign-in file checks (`checkOidcAtStartup`): switching
  isolation on does not change them, and the running server passed them.

## 5. Leads, not built

- The settings file's lock is a promise chain inside one server process; one file lock that
  the server's lock and the command both take would also order a Setup write beside the
  command.
- A way to see the session lines' absence on an installed server without a root step (a
  doctor line that reads the drop-in) would widen what the comparison reads; not done.
