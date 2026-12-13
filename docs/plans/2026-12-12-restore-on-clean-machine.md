# Restore on a clean machine (restore R2)

Delivery record, 2026-12-12. Branch `feature/restore-r2-clean-machine`.

## In plain words

A DeckTerm backup can now be put back on a new machine with one documented sequence:
install the same release there, stop it, run `scripts/restore-state.ts new-machine` on the
backup set, start it. The command refuses, and changes nothing, when the set does not fit
or the machine is not a fresh, stopped install. A new CI job, `fresh-install-restore`,
installs on a throwaway machine, makes state worth keeping, backs it up, loses the machine,
installs again and restores, then checks the result through the API.

Why: the December audit (`docs/audits/2026-12-11-project-upgrade.md`, part (e), "The whole
service can be restored on a clean machine") makes one exercised restore a condition of the
pilot on the company server. Until now the database backup was restored and checked every
night, but never on another machine with identities, Unix-account links and configuration.

Words used here: a **backup set** is what `scripts/backup-state.ts` writes (a manifest, the
database copy and, when there is one, the audit anchor). The **state folder** is
`DECKTERM_STATE_DIR` (default `~/.deckterm`). A **fresh install** is one the installer has
just made and nobody owns yet.

## 1. What a backup holds and what a restore puts back (the finding)

Read first: `scripts/backup-state.{sh,ts}`, `scripts/restore-state.ts`, their tests
(`backend/backup-state.test.ts`, `backend/restore-state.test.ts`), `scripts/install.ts`,
`scripts/install-record.ts`, `docs/install-dedicated-server.md` and
`docs/upgrade-and-backup-runbook.md`. Before this change the restore tool restored a set only
into a new, empty folder; nothing put it in place of a server's state.

| What a working server needs | In the backup set? | Put back by a command? | Otherwise, and why |
|---|---|---|---|
| The database `deckterm.db`: people, roles, sign-in identities, Unix-account links, folders and grants, each person's settings, the audit trail, terminal-session records, company sign-in sessions | Yes (a consistent copy, `VACUUM INTO`, hashed, integrity-checked) | Now yes: `restore-state.ts new-machine` (before: only into a new side folder) | – |
| The audit anchor `audit-anchor.log` | Yes, when the state folder has one (nothing in the server writes it today) | Yes, with the database | – |
| The settings file `~/apps/deckterm/shared/.env` | No | The installer writes a new one from its options | It may hold the push private key; the backup never holds key material. The administrator adds back the lines added by hand from their own copy (`DECKTERM_TRUSTED_TEAM`, `DECKTERM_OS_ISOLATION`, the push keys). |
| The installer's record `install.json` | No | The installer writes it on the new machine | It describes that machine's install (port, files made), not data. |
| The company sign-in key and certificate (`~/.config/deckterm/*.pem`) | No, on purpose | No | Key material stays out of the archive. The guide (section 3, "Restore on a new machine") tells the administrator to keep a safe copy where the company keeps secrets, never beside the backup, or to make a new pair (8.3) and upload the new certificate. |
| The push-notification keys (`DECKTERM_VAPID_*`) | No, on purpose (they live in the settings file) | No | From the administrator's copy of the old settings file; without them each device turns notifications on again. |
| The state folder's other files: the setup token file, `runtime.json`, `state-owner.lock.sqlite`, `tmux/` sockets, `tasks/`, `worktrees/`, `backups/` | No | Not needed | The token is only for a server without an owner; `runtime.json`, the lock and the sockets are made by the running server; older backups stay with the old machine or its off-host copy. |
| The root helper and `/etc/deckterm/broker.json` (per-user isolation) | No | The root step with `--isolation` | Root-owned files outside the state folder. Each Unix-account link records the account's name, user id and group id, so the people's accounts must be made again with the same three values, or linked again. |
| The systemd unit and the backup timer | No | The installer writes them | Same files on every install. |
| tmux sessions (the running terminals) | No | No | Processes, not data: they end with the old machine. Their records end at the first start (a session whose tmux session is missing ends). |
| People's home and project folders | No | No | Outside DeckTerm's state; the server's own backup. |

## 2. What changed, and the decisions

- **`scripts/restore-state.ts new-machine <manifest>`** (new command; `verify` and `restore`
  unchanged). With `DECKTERM_STATE_DIR` from the settings file (`bun --env-file=...`), it
  checks the state folder (a real folder of this account, mode 0700, no link on its path),
  the set (every file there, sizes and SHA-256 as the manifest says, integrity check: the
  existing `verifyBackup`), that the set's database has exactly the numbered schema steps of
  this release, takes the state folder's lock (a running server holds it), and checks that
  the state folder has nobody in it. Then it moves the fresh state folder aside to
  `<state>.before-restore-<time>`, restores the set into the state folder's path with the
  existing `restoreStateBackup` (new private folder, atomic no-replace rename, receipt), and
  ends every company sign-in session in the private copy before it is published, with one
  audit row. A failure before publication moves the fresh folder back.
  - *Decision: move the fresh folder aside, never delete or overwrite.* Kept for the
    administrator to delete; the existing tool's "no overwrite" rule holds. Dropped: copying
    only the database into the existing folder (it would leave the fresh setup token and WAL
    files beside a restored database).
  - *Decision: only a fresh install with nobody in it.* A server that already has people is
    refused with a pointer to the runbook's stopped-service recovery, so the command cannot
    roll a live server back by mistake. Dropped: a `--force` switch.
  - *Decision: "this release's schema" is the set of numbered schema steps
    (`schema_migrations`) that this release's own code applies to an empty database made in
    memory.* Both a newer and an older set are refused: a newer one cannot run here; an older
    one is moved forward by `upgrade.sh`, which backs up and tries the release first. Dropped:
    comparing the full schema contract (`release-state.ts`), because a database migrated over
    many releases can differ in the text of its table definitions from a new one of the same
    release, which would refuse a good set.
  - *Decision: end every company sign-in session at the restore.* The sign-in design
    (`docs/plans/2026-12-12-company-sign-in-oidc-design.md`, 5.6 and 7.1) ends sessions only
    when the sign-in configuration changes, and a restore with the same tenant and app keeps
    it, so the sessions live at backup time, including ones ended since, would come back to
    life. The install guide's rule in 8.10 is that sign-ins from before must not come back to
    life, so the restore ends them (reason `command_line`, audit row
    `auth.sessions.revoke_all` with reason `restore`). People sign in again; nothing else
    about what they may reach changes. Dropped: leaving it to a separate
    `auth-sessions-revoke.ts --all` step, which an administrator could forget.
  - *Decision: the server's own modules load only for `new-machine`.* `verify` and
    `restore` are the release driver's trusted tools and still need only `backup-state.ts`
    beside them (a test copies the two files alone and runs both).
  - `beforePublish` of `restoreStateBackup` now receives the private copy's folder; the
    existing caller ignores it.
- **CI: `scripts/fresh-install-e2e/restore.e2e.test.ts`, steps R01 to R16, job
  `fresh-install-restore`, `run.sh --restore`.**
  - *Decision: one new file and one new job, not steps added to the existing jobs.* The two
    existing jobs' step lists are pinned by their tests (01 to 21, S01 to S21) and their step
    limits already use most of their 20 minutes; a second install does not fit, and changing
    them would change existing assertions. The new job has its own 25-minute limit.
  - *Decision: the company sign-in profile.* It is the pilot's profile, it is the one whose
    configuration includes key material the backup leaves out, and it is the one with browser
    sessions that a restore must not bring back. The Cloudflare Access profile has no DeckTerm
    session (the edge signs each request) and the same restore mechanics.
  - The loss is simulated as honestly as one runner allows: `--uninstall`, the tmux server
    stopped, then `~/apps/deckterm`, `~/.deckterm`, `~/.config/deckterm` and the test-only
    drop-in moved into a root-only folder, `systemctl --user daemon-reload`. The backup set
    is copied off the machine (a root-only folder of the runner) before the loss and brought
    back as the guide says.
  - The leak check (R16) covers both installs' setup tokens and the private key, in the job
    log, every kept output, the installer's output and the whole journal; every kept file is
    redacted of both tokens and the key.

## 3. Tests

- `backend/restore-state.test.ts`: 8 new tests (13 in the file, all pass). Each was seen to
  fail first: before the code existed the file failed to load (the new exports were missing);
  after it, each new guard was removed in turn (no sign-in end, no lock, no people check, no
  schema check, no mode check, a static import of the server's modules) and the test for it
  failed.
- `scripts/fresh-install-e2e/steps.test.ts`: 6 new tests (40 in the file, all pass): the step
  list and its budget, the privileged test's step order and arming, the CI job, `run.sh
  --restore` outside CI, the guide's command, and reading the command's output. The guide
  test failed until the guide section existed; the others were seen to fail by breaking the
  CI job's limit, `run.sh`'s `--restore` branch, the step order and the output pattern.
- `bun x tsc --noEmit`, `bun run typecheck:scripts` and `scripts/check-test-census.ts`
  exit 0. The privileged test file is skipped by the census (`*.e2e.test.ts`), as the other
  two.

## 4. Not proven yet

- The CI job itself has not run: it needs root on a throwaway runner. Its steps are unproven
  until the job is green. How long the exercise takes in CI is therefore not known yet; the
  job prints it ("the restore (stop, restore, start, healthy) took N s") and the whole job's
  time is in its log. Record both here after the first green run.
- On the runner the account, its Bun, the unpacked commit and the root step's packages stay
  from the first install; a real new machine needs those again (guide 1.1 to 1.3).
- A restore with per-user isolation (the root helper, people's Unix accounts made again with
  the same ids) is described in the guide but not exercised.
