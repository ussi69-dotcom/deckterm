# DeckTerm Upgrade + Backup/Restore Runbook (E3)

## At a glance

Every release candidate now migrates and starts only against a verified private copy of
production state. The deploy stops that candidate and checks that the previous release can
still use the resulting additive schema before it changes the production symlink. A daily
local-backup timer is provided but is not installed automatically (dev since 2026-09-06,
production since 2026-11-29). Since 2026-11-30 each verified production backup is also copied
to another host and verified there (section 4, "Off-host copy"); an alert receiver for a
failed backup or copy still needs an owner decision.

This runbook covers schema migrations, upgrade/rollback, bootstrap-owner recovery, and a
non-destructive restore rehearsal. Read it before applying a release that changes schema.
Program ref: `docs/plans/2026-07-02-enterprise-1.0-program.md` Track E, row E3.

## 1. State layout

| Env                              | Dev                                      | Prod               |
| -------------------------------- | ---------------------------------------- | ------------------ |
| Port                             | 4174                                     | 4173               |
| Service (user systemd)           | `deckterm-dev.service`                   | `deckterm.service` |
| State dir (`DECKTERM_STATE_DIR`) | `~/.deckterm-dev`                        | `~/.deckterm`      |
| DB                               | `<state>/deckterm.db` (+ `-wal`, `-shm`) | same               |
| tmux socket                      | `<state>/tmux/deckterm_<ns>.sock`        | same               |
| Backups (this runbook)           | `<state>/backups/`                       | same               |

Never point dev and prod at the same state dir or tmux socket. All rehearsals happen on
dev (4174).

## 2. Schema migrations

Migrations are **numbered, idempotent, and additive** (no destructive column drops in
Tracks B/C), recorded in the `schema_migrations` table, and applied automatically at
service startup — there is no separate migrate command. Current ledger:

| #   | Slice     | What it does                                                                                                                                                 |
| --- | --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 1   | C0        | Initial foundation schema (users, project_roots, terminal_sessions/events, audit_events, grants, bootstrap)                                                  |
| 2   | C1        | Auth grants tables                                                                                                                                           |
| 3   | C1b       | `terminal_sessions.last_event_id` (terminal event sequence)                                                                                                  |
| 4   | ws-P1     | `user_settings` actor-scoped KV                                                                                                                              |
| 5   | B3        | Canonical `(provider, issuer, subject)` identity, real `owner/admin/member` roles, `users.disabled`, table rebuild + backfill, deterministic owner promotion |
| 6   | B2        | `user_os_mappings` + `terminal_sessions.exec_kind`/`os_uid` (brokered-session persistence)                                                                   |
| 7   | B2-S4     | `os_isolation_deny_counters` (aggregated deny audit)                                                                                                         |
| 8   | B6        | `retention_runs` (auditable retention/prune run bookkeeping)                                                                                                 |
| 9   | lifecycle | `terminal_sessions.termination_scheduled_at` for restart-safe close grace                                                                                    |
| 10  | push      | `push_subscriptions` for actor-owned Web Push devices                                                                                                        |
| 16  | views     | `terminal_linked_views`: which tmux session a linked view uses (a new table only)                                                                            |

The code in `backend/services/foundation-state.ts` and its state services is authoritative
when a later release adds another schema object or numbered migration.

**Upgrade procedure (per release):**

1. Read the release notes and note the target migration number.
2. Deploy through `main` and the `Deploy Main` workflow, never from a live checkout. The
   active reviewed release supplies the deploy driver and safety tools; the incoming tree is
   only its `SOURCE_DIR`. The driver creates and verifies a consistent backup before any
   production restart. The first rollout of this trust boundary is a separately reviewed
   bootstrap because the preceding release does not yet contain these tools. Follow the
   [one-time production promotion run card](plans/2026-09-06-production-promotion.md); it
   pins the reviewed driver and records the old links, backup, schema contracts, exact health,
   and rollback evidence.
3. The release gate restores that backup into a private `0700` directory, starts Bun with
   `DECKTERM_PREFLIGHT=1`, and requires `/api/health` to report both the exact release ID and
   `preflight: true`. The preflight process is stopped before promotion.
4. The gate compares the old and candidate SQLite schema contracts. Removed or changed
   tables, columns, indexes, foreign keys, triggers, or views fail closed. A new table is
   accepted only when it has no foreign key to a rollback-era table. A new trigger cannot
   target a rollback-era table or view. An appended column must have no `CHECK`; omission
   must yield `NULL`, or on a non-`STRICT` table a numeric, text, or blob literal default.
   Non-`NULL` defaults on `STRICT` tables require explicit migration review.
5. Watch startup logs: `journalctl --user -u deckterm.service -f`. A migration logs
   `[foundation] migration N …`; a fail-closed refusal (see §5) names the exact reason.
6. Verify `curl http://localhost:<port>/api/health` and one gated action live (for example,
   open a terminal). Green CI does not equal a healthy production service.

**Downgrade/rollback:** `scripts/rollback_release.sh` verifies the target and current JSON
schema contracts before changing `current`. It never starts the old server as a probe and
does not open or modify the live database. A missing or incompatible contract stops the
rollback before the symlink changes. After restart it requires the exact target release ID;
if that check fails, it restores and re-verifies the original release. Restoring an old DB
is a data-loss operation and is not the response to a bad application release.

## 3. Feature-flag rollback (no schema action needed)

Every multiuser/isolation behavior sits behind a flag and can be turned off independently:

| Flag                            | Off means                                                                                                                                |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------- |
| `DECKTERM_OS_ISOLATION=0`       | Legacy single-account mode (the prod default today); brokered sessions refuse to resurrect, mapped-user routes fall back to legacy authz |
| `DECKTERM_PUBLISH_MODE`         | `cloudflare-access` (JWT-verified) vs `cloudflare-tunnel` (trusted-proxy, single-tenant only)                                            |
| `DECKTERM_RETENTION_DISABLED=1` | B6 retention/prune scheduler fully off                                                                                                   |

## 4. Backup

`scripts/backup-state.sh` — run as the service account on the host:

The production command and version-2 guarantees below apply after the one-time reviewed
driver bootstrap. During that bootstrap, only the private pinned driver's backup and
verification tools are authoritative; do not treat the older active wrapper as equivalent.

```bash
DECKTERM_STATE_DIR=~/.deckterm \
  /home/deploy/apps/deckterm/prod/current/scripts/backup-state.sh    # prod
DECKTERM_STATE_DIR=~/.deckterm-dev \
  /home/deploy/deckterm_dev/scripts/backup-state.sh                  # dev
```

What it does: a separate lifetime SQLite lock serializes backup jobs. `VACUUM INTO` creates
a timestamped WAL-consistent database while the service stays live. The tool stages private
files, runs `PRAGMA integrity_check`, records database and optional audit-anchor size and
SHA-256, then atomically publishes the version-2 manifest as the completion marker. Only
after that succeeds does it prune old, complete, still-verifiable sets. An interrupted run
cannot present a partial set as complete. Hashing reads bounded chunks rather than loading a
large database into process memory.

Verify one set without restoring it:

```bash
bun /home/deploy/apps/deckterm/prod/current/scripts/restore-state.ts verify \
  /home/deploy/.deckterm/backups/deckterm-<utc>.manifest.json
```

Backups are `0600` files under a `0700` directory. The audit anchor is copied immediately
after the database snapshot; it is authenticated by the same manifest but is not part of
the SQLite transaction. User home directories remain outside this state backup.

The repository ships separate production and development templates. The development pair
was installed and exercised on 2026-09-06, followed by an isolated verified restore.
Production activation using `deckterm-backup.{service,timer}` was done on 2026-11-29 with the
owner's approval: first run verified, isolated restore with integrity `ok`. The optional activation and verification commands are in
the [one-time production promotion run card](plans/2026-09-06-production-promotion.md). See
the dated repair acceptance record for development runtime evidence.

The reviewed development pair can be installed and exercised without touching production:

```bash
mkdir -p ~/.config/systemd/user
cp ops/systemd/deckterm-backup-dev.service ops/systemd/deckterm-backup-dev.timer \
  ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable --now deckterm-backup-dev.timer
systemctl --user start deckterm-backup-dev.service
systemctl --user status deckterm-backup-dev.service --no-pager
systemctl --user list-timers deckterm-backup-dev.timer
```

Check failures with `journalctl --user -u deckterm-backup-dev.service`. The development
backup has no off-host copy. No failure-notification destination is configured for either
instance yet; keep that gap open until the owner selects one.

### Off-host copy (production)

Approved by the owner on 2026-11-29. After each successful production backup,
`deckterm-backup.service` starts `deckterm-backup-offhost.service` (`OnSuccess=`). It runs
`scripts/backup-offhost.sh`, which verifies the newest local set with `restore-state.ts`,
uploads it over ssh under temporary names into a private `0700` folder, compares the
SHA-256 computed on the remote host, publishes the data files and then the manifest, and
keeps the newest 7 sets there (it only ever removes files named exactly
`deckterm-<id>.{db,manifest.json,audit-anchor.log}`). The destination host's own nightly
encrypted backup then carries the copy off both servers. A failed copy never fails the
local backup.

The script is installed outside the release, so it does not wait for a promotion. The
destination is host-specific and lives only in a drop-in, never in the repository:

```bash
install -m 700 scripts/backup-offhost.sh ~/.local/bin/deckterm-backup-offhost
cp ops/systemd/deckterm-backup.service ops/systemd/deckterm-backup-offhost.service \
  ~/.config/systemd/user/
mkdir -p ~/.config/systemd/user/deckterm-backup-offhost.service.d
printf '[Service]\nEnvironment=DECKTERM_OFFHOST_TARGET=<ssh-host>:<folder>\n' \
  > ~/.config/systemd/user/deckterm-backup-offhost.service.d/target.conf
systemctl --user daemon-reload
systemctl --user start deckterm-backup-offhost.service
journalctl --user -u deckterm-backup-offhost.service -n 5 --no-pager
```

The ssh login must work without an agent (`BatchMode=yes`). Re-run the `install` line
after changing the script. To restore from the copy, fetch one complete set (database,
manifest, audit anchor if present) into `<new private folder>/state/backups/` and follow
section 5 with a destination outside `<new private folder>/state` (the restore tool refuses
a destination inside the set's state folder). Rehearsed on 2026-11-30: verify and restore of
a fetched set passed with integrity `ok`.

## 5. Restore + rehearsal

Rehearse quarterly and before a migration-bearing production upgrade. The destination must
be an absolute path that does not exist and must sit outside the source state directory:

```bash
systemctl --user start deckterm-backup-dev.service
latest_manifest=$(find /home/deploy/.deckterm-dev/backups -maxdepth 1 -type f \
  -name 'deckterm-*.manifest.json' -print | sort | tail -n 1)
test -n "$latest_manifest"
bun /home/deploy/deckterm_dev/scripts/restore-state.ts verify "$latest_manifest"
drill_parent=$(mktemp -d /tmp/deckterm-dev-restore.XXXXXX)
chmod 700 "$drill_parent"
restore_destination="$drill_parent/restored-state"
bun /home/deploy/deckterm_dev/scripts/restore-state.ts restore \
  "$latest_manifest" "$restore_destination"
test -s "$restore_destination/RESTORE_RECEIPT.json"
RESTORE_DB="$restore_destination/deckterm.db" bun -e '
  const { Database } = require("bun:sqlite");
  const db = new Database(process.env.RESTORE_DB, { readonly: true });
  console.log(db.query("PRAGMA integrity_check").get());
  db.close();
'
```

The restore command checks the manifest, sizes, hashes, SQLite integrity, source symlinks,
and destination boundary. It copies into a private sibling staging directory, verifies the
copy again, writes `RESTORE_RECEIPT.json`, and publishes the directory with Linux's atomic
no-replace rename. It refuses a destination even if another process creates an empty one
during publication, so it cannot overwrite live state. A successful isolated restore plus
receipt is the restoration-drill evidence.
Keep the printed restore path with the drill record, then remove that private `/tmp`
directory after the evidence has been reviewed.

Replacing corrupted production state remains a separate stopped-service recovery. Preserve
the original `deckterm.db`, `deckterm.db-wal`, and `deckterm.db-shm`, review the restored
users, grants, and OS mappings, and obtain the concrete recovery authorization before any
live path or service change. The restore tool intentionally provides no live overwrite
mode.

On a **new machine** (the old one is lost, or DeckTerm moves) the restore tool's
`new-machine` command puts a set in place of the empty state of a fresh install of the same
release, with the service stopped; it refuses a state folder that already has people in it.
The commands, what the set does not hold and where that comes from:
`docs/install-dedicated-server.md`, section 3, "Restore on a new machine".

## 6. Bootstrap-owner recovery

Multiuser startup (`DECKTERM_OS_ISOLATION=1`) **refuses to start** when no user has
`role='owner'` (migration 5 promotes deterministically; when it cannot pick one it logs
`could not deterministically promote an owner among admins (…)` and the startup gate reports
`no_owner`). An owner can also be lost while one exists: the owner is disabled, or (with company
sign-in) the owner's Entra account no longer signs in, because the person left or the account was
removed or moved. No web page or API can make or change an owner, on purpose.

The fix is `scripts/owner-transfer.ts`. Run it on the server, as the account that owns the state
folder (the one DeckTerm runs under), in DeckTerm's folder, with the service's settings, while the service is stopped:

```bash
systemctl --user stop deckterm.service
bun --env-file=<settings file> scripts/owner-transfer.ts --list
bun --env-file=<settings file> scripts/owner-transfer.ts --to <user id>         # dry run
bun --env-file=<settings file> scripts/owner-transfer.ts --to <user id> --yes   # does it
systemctl --user start deckterm.service
```

`--env-file` gives the command the service's `DECKTERM_STATE_DIR` and sign-in settings (without
it, set `DECKTERM_STATE_DIR` yourself; the default is `~/.deckterm`).

- `--list` shows every person: id, e-mail or name, role, enabled or disabled, and how they sign
  in (for company sign-in, the Entra object ID).
- `--to <user id>` makes that person the owner and enables them if they were disabled. The
  previous owner becomes an admin and keeps their sign-in, grants and enabled or disabled state;
  their wildcard grants are removed and they count as reviewed, which is what the review "Keep admin"
  in Settings, Users does, so a server with per-user isolation starts. A disabled owner is fixed with
  `--to <the owner's id>`: it enables them.
- `--to-object-id <object ID> [--email <address>] [--name <display name>]` is for company sign-in
  when the person who should be the owner was never added. It adds them exactly as Settings, Users,
  "Add a person" does (the same object ID rule, the issuer from the sign-in settings, the same
  checks, so it is refused like there while per-user isolation is off and no trusted team is
  declared) and makes them the owner.
- Without `--yes` it changes nothing and prints what it would change. With `--yes` it does it in
  one database transaction: exactly one owner afterwards, every sign-in session ended and every
  sign-in in progress removed (as `scripts/auth-sessions-revoke.ts` does), and one audit row
  `users.owner_transfer` with the previous and the new owner. Nobody is signed in, so the row has
  no actor (`actor_user_id` is empty) and `data.source` names the script, as the revoke tool's
  row does.
- It refuses, changing nothing (exit 1), while a server runs on the state folder, for a missing or
  unsafe state folder, an unknown id, a malformed object ID, an object ID that already belongs to
  someone (it names the id to use with `--to`), sign-in settings that would not start DeckTerm, a
  database with more than one owner, or a change that would not leave exactly one enabled owner.
  When the person already is the enabled owner it says so and changes nothing (exit 0).
- It prints ids, e-mail addresses, names and object IDs from the database, with control and
  direction characters shown as `?` and long values cut, never a session handle, a token or a key.
  It checks `--email` and `--name` and does not repeat them; `--list` shows what was stored.
- When the object ID is also recorded under another issuer (for example a rehearsal issuer that was
  replaced by the company's), `--to-object-id` still adds the person and says so; once the new owner
  works, look at the old record in Settings, Users and disable it if it is no longer needed. What
  you give with `--email` and `--name` is stored as typed and shown to administrators, so check it
  in the dry run. When company sign-in is on, the command warns
  if the new owner has no identity under the current issuer, and so could not sign in.

Afterwards: start the service, and the new owner signs in. If the previous owner has left, the new
owner disables them in Settings, Users.

**Last resort: the database by hand.** Only when the command cannot be used (for example a
database with two owners, which DeckTerm never makes), as the service account with the service
stopped:

```bash
bun -e '
const {Database} = require("bun:sqlite");
const db = new Database(process.env.HOME + "/.deckterm/deckterm.db");
console.log(db.query("SELECT id, email, role, disabled FROM users ORDER BY created_at").all());
'
# pick the correct account, then:
bun -e '
const {Database} = require("bun:sqlite");
const db = new Database(process.env.HOME + "/.deckterm/deckterm.db");
db.query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?")
  .run("owner", new Date().toISOString(), "<user-id>");
'
```

Exactly one owner should exist. A hand edit ends no sign-in session and writes no audit row; run
`bun scripts/auth-sessions-revoke.ts --all` after it. Restart the service; the enablement gate
re-runs. If the owner was disabled, `UPDATE users SET disabled = 0 …` applies the same way.

Other startup refusals you may hit and their levers: `legacy_bypass_conflict` (unset
`DECKTERM_LEGACY_NO_BOOTSTRAP` in multiuser mode), unreviewed legacy wildcard grants (run
the grant review via the Users admin view / `/api/users` per B3 §1.6), `cloudflare-tunnel`
on a non-loopback bind (bind loopback or switch to `cloudflare-access`).

### The one-time setup token (before any owner exists)

A new server has no owner. Until someone becomes the owner, DeckTerm keeps a one-time token in
`$DECKTERM_STATE_DIR/bootstrap-token` (mode 0600, in the 0700 state folder); whoever pastes it into
DeckTerm's setup card becomes the first owner. The rules:

- The token works for one hour after it is written (`DECKTERM_BOOTSTRAP_TOKEN_TTL_MS` changes this).
- While no owner exists, DeckTerm replaces a missing or expired token when it starts, and the
  start-up log says where the file is and until when it is valid:
  `[setup] first owner not created yet: open <origin> and paste the token from <path> (valid until <time>)`.
  The log never contains the token itself.
- `bun scripts/setup-token.ts`, run in DeckTerm's folder as the service account with the service's
  `DECKTERM_STATE_DIR`, writes a new token at once and prints the file and its expiry. It prints the
  token only with `--show` and only when its output is a terminal. The previous token stops working.
  While a server runs, the command replaces the file only when that server keeps a token file (token
  mode); otherwise it asks for a restart.
- With `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` set, no token is used: the named account finishes setup
  with one click, and the command refuses.
- Once an owner exists, no token is written and the command refuses. To give the owner role to
  someone else, use `scripts/owner-transfer.ts` (above). No web page or API creates, shows or
  extends a token.
- A token file that other accounts can read, or a link or folder at its path, is refused (the
  server does not start); delete it and start DeckTerm again.

## 7. Retention interplay (B6)

The retention scheduler prunes only `terminal_events` and ended `terminal_sessions` past
their TTL (`DECKTERM_EVENT_RETENTION_DAYS` / `DECKTERM_SESSION_RETENTION_DAYS`, default 30)
and runs weekly WAL checkpoints. `state`-kind events additionally get a short TTL of their
own (`DECKTERM_STATE_EVENT_RETENTION_DAYS`, default 2) that applies to live sessions too —
they are best-effort reconnect-replay metadata, and a weeks-running agent terminal would
otherwise accumulate them unboundedly (the live-id belt exempts every other kind and all
session rows, unchanged). With an ended session row it deletes that row's
`terminal_linked_views` record, in the same transaction. It never runs `VACUUM` on its own — space reclaim is a
manual maintenance action (`bun scripts/db-maintenance.ts --vacuum`, run during a
maintenance window; every backup is a compacted copy anyway). It never touches
`audit_events` (audit pruning arrives with
C2's export-gated flow) or recordings. A restored backup therefore "re-ages" — rows past TTL
at restore time are pruned on the next daily run; take that into account when restoring for
forensics (set `DECKTERM_RETENTION_DISABLED=1` on the scratch instance).

## 8. Upgrade and rollback on a server set up by the installer

This section is for a server installed with `scripts/install.sh` (a company server, for example), which does not
deploy through this repository's `Deploy Main` workflow. Two commands do the work. Both run as the account
DeckTerm runs under, never as root, and both take the port, the trial port and the unit name from
`~/apps/deckterm/shared/install.json`, the record the installer wrote, so you type none of them.

### Upgrade to a newer release

With internet access to GitHub:

```bash
bash ~/apps/deckterm/current/scripts/upgrade.sh 1.0.1 --require-attestation
```

Without internet access, download `deckterm-<version>.tar.gz` and `SHA256SUMS` from the release page on another
machine, copy both files to the server, and run:

```bash
bash ~/apps/deckterm/current/scripts/upgrade.sh \
  --archive ~/deckterm-1.0.1.tar.gz --sums ~/SHA256SUMS
```

The command prints each step as it goes:

1. It gets the archive and `SHA256SUMS` (downloads them from the project's GitHub release, or copies the files you
   named into a private temporary folder).
2. It checks that the archive's SHA-256 is the one `SHA256SUMS` lists for it.
3. It checks the archive's provenance attestation (a signed record, kept by GitHub, of which workflow built the
   archive from which tag) with `gh attestation verify` when the GitHub command-line tool `gh` is installed and
   signed in to github.com. A failed check always refuses. With `--require-attestation` a missing or signed-out `gh` refuses
   too; without it the command says "Not checked" and goes on.
4. It reads the list of names in the archive before unpacking anything, and refuses a link, a device or any other
   special file, an absolute path, a path with `..`, anything outside the one top folder `deckterm-<version>/`, and
   an archive without its `MANIFEST.sha256` (the list of every file with its SHA-256). It also takes the SHA-256 of
   that manifest straight from the checked archive. Then it reads the archive's `.bun-version` and refuses when the
   Bun in `~/.bun` is not exactly the version the release names, or when the archive has no such file with one
   version number: the driver tries the new release with that Bun and the service starts it. Install the named Bun
   first (install guide, section 4), then run the command again; `--with-installed-bun` upgrades with the installed
   Bun anyway, and the doctor then warns as long as the two differ.
5. It unpacks the archive into `~/apps/deckterm/incoming/<version>`.
6. It hands over to the release driver of the release that is running now (never the new release's own copy),
   with `REQUIRE_RELEASE_MANIFEST=1` and the manifest's SHA-256. The driver checks every file against the
   manifest, backs up the database, tries the new release on the trial port, then switches `current`, restarts
   the service and checks that it answers; when a check fails it keeps or restores the running release.

When it succeeds it ends with `Done: DeckTerm <version> is running (current -> releases/<version>). Release <old>
stays installed (previous -> releases/<old>).` and updates `version` in `install.json`. A refusal in steps 1 to 5
ends with `Nothing was installed: the incoming and releases folders and the current link are as they were.` and a
`Next:` line. The unpacked copy in `incoming` is removed when the command ends, whatever the outcome; the driver
keeps its own copy in `releases/<version>`.

When the release driver stops, the command ends with `upgrade: the release driver stopped (exit N); release
<version> is not running.`, the `current` link as it is, and a line on where the reason is: the driver's lines
above, and, when the new release did not start or did not answer after the switch, the service's own log
(`journalctl --user -u deckterm.service -n 200 --no-pager`), which those lines do not hold.

With per-user isolation, when the root helper's settings file (`/etc/deckterm/broker.json`) names this account,
the command compares the installed helper with the new release's copy (`scripts/broker`, read as data only) through
the running release's `scripts/root-helper-check.ts`, and says:

- when the helper differs, which kept release's copy it is: the comparison also looks at the copy of every release
  kept in `~/apps/deckterm/releases` (all three programs equal) and orders it by Semantic Version against the release
  asked about;
- after a success: `Checked: ... is release <version>'s copy.` when it fits; a `Checked:` line that it is a newer kept
  release's copy and still serves the new release (nothing to do); after the `Done` lines, `One more step is left for
  an administrator: ... is release <older>'s copy, older than release <version>'s (<names>).` with the root step from a
  root-owned copy of the new release (`docs/install-dedicated-server.md`, section 7, "After every upgrade"); for the
  copy of no kept release, `One more step may be left ...` with a condition an administrator decides by a fact (a
  newer release's root helper installed before upgrading to it, the safe order, needs nothing); and, whenever a root
  step is named, the restart afterwards (`systemctl --user restart deckterm.service`), because DeckTerm reads the root
  helper when it starts. The exit status stays 0;
- when the driver stops and the helper differs from the incoming copy: an older kept release's copy gets the safe
  order (the root step from a root-owned copy of that release first, then `upgrade.sh` again); a newer one's copy is
  not the reason; the copy of no kept release gets the condition, then the safe order;
- `Not checked: ...` with the reason when the comparison cannot run (also when the release's own copy of the
  helper cannot be read); it never changes the outcome or the exit status.

Neither the comparison nor these lines run the root step or `sudo`. On a server without a root helper, or with one
that serves another account, the command prints what it printed before.

The command is the running release's own, so an upgrade from a release up to 1.0.0-rc.3 prints none of these lines,
also on a server that has a root helper. After such an upgrade, run the installer again
(`docs/install-dedicated-server.md`, section 1.4): it compares the helper with the release that now runs.

`upgrade.sh` refuses a version that is already installed (running or not) and a version older than the running
one: going back is what `rollback.sh` is for. A release installed from a git checkout (its name is a version and a
commit, for example `1.0.0-rc.3-0123456789ab`) is not ordered against published releases, so on such a server
`upgrade.sh` does not refuse an older version: check yourself that the version you name is the newer one.

**What the checksum proves, and what it does not.** A `SHA256SUMS` file fetched from the same release page as the
archive shows that the download is complete and undamaged. It does not protect against a tampered release page,
because whoever could change the archive there could change `SHA256SUMS` too. The attestation is what ties the
archive to this repository's release workflow and its tag. A company server should therefore always use
`--require-attestation`, or have the archive checked on another machine (`gh attestation verify
deckterm-<version>.tar.gz --repo ussi69-dotcom/deckterm`) and then copied in. When you run that check by hand, `gh`
prints its verdict only to a terminal: in a script or through a pipe it prints nothing, so read its exit code (0
means verified) or add `--format json`.

**A server that holds a GitHub login but cannot reach GitHub.** With a stored login the check always runs, and
without a route to GitHub it fails, so the upgrade is refused. Check the archive on a machine that can reach
GitHub, copy the archive and `SHA256SUMS` in, and run the upgrade with the tool signed out for that account
(`gh auth logout`) or as an account that has no `gh` login; the command then says "Not checked" and goes on. Do
this only for an archive you have checked elsewhere.

### Roll back

```bash
bash ~/apps/deckterm/current/scripts/rollback.sh            # back to the previous release
bash ~/apps/deckterm/current/scripts/rollback.sh 1.0.0      # back to a release still in ~/apps/deckterm/releases
```

`rollback.sh` runs the running release's own `scripts/rollback_release.sh` with the port and unit from
`install.json` and this installation's folders. That script refuses when the older release cannot use the current
database (its schema contract, section 2), switches `current`, restarts the service, checks that the older release
answers, and switches back by itself when it does not. On success the command ends with `Done: DeckTerm <release> is
running (current -> releases/<release>).` and updates `version` in `install.json`. The database is not restored:
a rollback changes the program, not the data. The driver keeps the five newest releases, so a rollback can reach
only those. A rollback does not change the root helper either: when its settings file names this account and it
differs from the copy of the release now running, the command says after `Done` which kept release's copy it is: a newer
one's (the usual case) still serves this release and needs no action, although the Setup doctor reports files that
differ; an older one's needs the root step again and then a restart of DeckTerm; the copy of no kept release gets the
upgrade's condition; a comparison that cannot run says `Not checked:` and why. A rollback does not change Bun
either: the service starts the one in `~/.bun`, and when that is not the version the release now running names in
`.bun-version`, the command says so after `Done` with both versions and the way to put the named one back (install
guide, section 5); when it cannot compare the two it says `Not checked:` and why, and when the rollback does not
finish and the two differ it names both before `Next:`. When the rollback does not finish it adds, before `Next:`, the same "Where the reason is" line as the upgrade, with
`journalctl --user -u deckterm.service -n 200 --no-pager` for a release that did not start or did not answer.
