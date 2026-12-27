# Deploy layout and release delivery

## In plain words

This folder holds the files a DeckTerm server is built from: the systemd user
units, the needrestart exemption and example configurations for Cloudflare
Tunnel and nginx. A server is installed with `scripts/install.sh`
(`docs/install-dedicated-server.md`), which lays everything out as the first
section below shows, and is upgraded and rolled back with `scripts/upgrade.sh`
and `scripts/rollback.sh`. The last part, "Deploy Main", describes how this
project delivers its own production server from GitHub Actions; an installer of
the product does not need it.

## The installer's layout

DeckTerm runs as an ordinary account on the server (the service account), never
as root. Everything lives under that account's home folder (`~`):

```text
~/apps/deckterm/
├── releases/<release id>/   one folder per installed release, never changed after install
├── current -> releases/<release id>    the release the service runs
├── previous -> releases/<release id>   the release before it, for rollback
├── incoming/<version>/      a release archive unpacked by upgrade.sh, removed when it ends
└── shared/
    ├── .env                 the settings file (mode 0600), kept across upgrades
    ├── install.json         written by the installer: release, ports, unit, publish mode, tmux, created files
    ├── uninstalled.json     left by a plain --uninstall
    └── schema-contracts/    one small JSON file per release
~/.config/systemd/user/
├── deckterm.service         the service unit, copied unchanged from deploy/systemd/
├── deckterm-backup.service  with --with-backup: the daily backup
└── deckterm-backup.timer
~/.deckterm/                 the state folder: database, setup token file, tmux sockets, backups
```

The release id is the content of a release archive's `VERSION` file, or for a
checkout the version in `package.json` followed by the short commit. The schema
contracts are small JSON snapshots that tell a rollback whether an older release
can use a newer database.

## Install on a new server

On a Linux server with systemd, one command sets DeckTerm up in this layout. Run
it as the service account, from a checkout or an unpacked release:

```bash
bash scripts/install.sh --public-origin https://<public host name> \
  --cf-team <team name> --cf-aud <Access audience tag>
```

It lists every problem with the machine at once before it writes anything. The
few steps that need root are in one script, `scripts/install-root.sh` (the
packages `tmux curl rsync`, lingering for the account, the needrestart
exemption, and with `--isolation` the root helper of per-user isolation), which
the installer prints for an administrator to run. When the machine is ready it
writes `shared/.env` and checks it with DeckTerm's own start-up check, copies
`deploy/systemd/deckterm.service` and enables it, installs the first release with
the release driver's `--first-install` (below), records the install in
`shared/install.json`, and prints the address to open and the command that shows
the one-time setup token. It always passes the driver `DEPLOY_ROOT`
(`~/apps/deckterm`) and every other location, so nothing depends on the
driver's built-in defaults. A second run says "Nothing to do".

Options, the root step, the first owner, backups, upgrade, rollback, removal
(`--uninstall`, `--purge`) and registering an existing install (`--adopt`):
`docs/install-dedicated-server.md`.

## Upgrade and rollback on an installed server

`scripts/upgrade.sh` checks a published release archive (checksum, provenance
attestation, every name in it), unpacks it into `incoming/<version>` and hands it
to the running release's driver, which backs up the database, tries the new
release on the trial port and switches `current` only when it answers.
`scripts/rollback.sh` switches back to a release still in `releases/` when the
older release can use the current database. Both read the port, the trial port
and the unit from `shared/install.json`. Commands: section 4 and 5 of
`docs/install-dedicated-server.md`; every step: section 8 of
`docs/upgrade-and-backup-runbook.md`.

## The service unit

DeckTerm runs as a systemd **user** unit: it belongs to the service account's own
systemd (`systemctl --user`), so installing and restarting it needs no root. The
release driver and the rollback script restart it with `systemctl --user` too.

The unit is `deploy/systemd/deckterm.service`. Every path in it starts with
`%h`, systemd's placeholder for the account's home folder, so the file is copied
as it is and never edited:

```bash
mkdir -p ~/.config/systemd/user
cp ~/apps/deckterm/current/deploy/systemd/deckterm.service ~/.config/systemd/user/
systemctl --user daemon-reload
systemctl --user enable deckterm.service
```

A user unit normally stops when its account logs out. To keep it running and to
start it at boot, an administrator enables "lingering" for the account once:
`sudo loginctl enable-linger <service account>`.

Two lines in the unit are load-bearing for persistent sessions:
`KillMode=process` (the tmux server and its shells outlive a restart of the
service) and the `Environment=PATH=` line (the agent command-line tools in
`~/.local/bin`). Pair the unit with `deploy/needrestart/deckterm.conf` so
unattended upgrades never restart it — see `docs/install-dedicated-server.md`
section 9.2. The Setup panel's wizard shows this same file.

### Hardening

systemd's `NoNewPrivileges=true` stops the service and everything it starts from
ever gaining privileges. The shipped unit leaves it out on purpose: every shell
DeckTerm starts inherits it, so `sudo` and other setuid programs would fail
inside terminals, and per-user isolation reaches its root helper through `sudo`.
On a server without per-user accounts, where nobody needs `sudo` in a terminal,
add it with a drop-in file instead of editing the unit. Create
`~/.config/systemd/user/deckterm.service.d/hardening.conf` with:

```ini
[Service]
NoNewPrivileges=true
```

Then run `systemctl --user daemon-reload` and
`systemctl --user restart deckterm.service`.

Per-user isolation does not work with this setting: the service could no longer
start any shell. With `DECKTERM_OS_ISOLATION=1` and no-new-privileges, start-up
refuses with a line that says so, the Setup panel's doctor shows it as a failed
check, and `bash scripts/doctor.sh --unit deckterm.service` reports it from the
unit's settings.

`KillMode=process` and the optional tmux unit below are belt and braces: the
tmux unit keeps the tmux server out of the backend's control group in the first
place, while `KillMode=process` protects a host that does not use it.

## The tmux server can run in its own unit

Terminal sessions live in a tmux server. If that server is started implicitly by
the backend — which is what happens the first time a terminal is created — tmux
parents it to `deckterm.service`. The systemd default `KillMode=control-group`
kills every process in a unit's control group on stop, so the tmux server and all
its shells die with the backend on *any* restart.

That includes restarts nobody asked for. On Ubuntu, `needrestart` restarts
services automatically after a shared-library security upgrade; a `libcurl`
update once did exactly that and ended every live session, one of them in the
middle of an unattended job. The backend's shutdown line says
`(tmux sessions preserved)` — with the server inside the cgroup, that is false.

`deckterm-tmux.service` puts the server in its own control group, so restarting,
redeploying or crashing the backend leaves sessions alone. Stopping the tmux unit
is what ends them, which is the point. It is optional and not installed by
default; `KillMode=process` in `deckterm.service` already keeps sessions alive
across ordinary restarts.

### Installing it

It is a user unit too, with `%h` paths, so it is copied as it is. A small
drop-in file tells `deckterm.service` to start after it, without editing the
main unit:

```bash
cp ~/apps/deckterm/current/deploy/systemd/deckterm-tmux.service.example \
   ~/.config/systemd/user/deckterm-tmux.service
mkdir -p ~/.config/systemd/user/deckterm.service.d
printf '[Unit]\nWants=deckterm-tmux.service\nAfter=deckterm-tmux.service\n' \
  > ~/.config/systemd/user/deckterm.service.d/tmux-unit.conf
systemctl --user daemon-reload
systemctl --user enable deckterm-tmux.service
```

`enable` without `--now` is deliberate: it makes the unit start at boot and
leaves it stopped for now. Started while DeckTerm's own tmux server still runs,
the unit ends every open session (next section).

Then add to the settings file (`shared/.env`):

```
TMUX_REQUIRE_EXTERNAL_SERVER=1
```

With that set, the backend refuses to start a tmux server itself, instead of
silently recreating the original problem. While the unit is not running, opening
a new terminal is answered with HTTP 503, the reason `tmux_server_not_running`
and the sentence "A new terminal cannot be opened: the tmux server of this
DeckTerm is not running. An administrator has to start its unit
(deckterm-tmux.service)."; the page shows that sentence. Leave it unset for local
checkouts, where no unit is installed and the implicit start is what you want.

The drop-in uses `Wants=` rather than `Requires=` so a broken tmux server does
not take the web UI down with it.

Finish with the steps of the next section, also on a server without open
sessions: they put the unit and the setting into use.

### Migrating a running box

Sessions cannot be moved between control groups. Adopting this **ends the current
sessions once**, in whatever order it is done; after that they are protected.
Check what is running in them first and save anything you need: each
session's transcript (`$DECKTERM_STATE_DIR/tmux/pipes/<session>.log`) is deleted
once the session is gone — on close, or at the latest on the next startup.

The order is: stop the backend, end the old tmux server, start the tmux unit,
start the backend. Run it over SSH, not in a DeckTerm terminal: that terminal
ends with the old tmux server, halfway through the steps.

```bash
systemctl --user stop deckterm.service
# ends the old tmux server and every session in it
(cd ~/apps/deckterm/current && env -i HOME="$HOME" \
  PATH="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin" \
  ~/.bun/bin/bun --env-file="$HOME/apps/deckterm/shared/.env" \
  backend/tmux-server-launch.ts --kill)
systemctl --user start deckterm-tmux.service
systemctl --user is-active deckterm-tmux.service   # must print "active"
systemctl --user start deckterm.service
```

The second step is needed because of `KillMode=process`: stopping
`deckterm.service` leaves the old tmux server running on the socket. The backend
is stopped first so that it cannot start another one in its own control group
in between.

Do **not** start the tmux unit while the old server runs. `tmux start-server`
then only connects to that server and exits, so the unit has no process of its
own. systemd takes the unit as finished and runs its `ExecStop`, which ends the
old server with every session, and the unit is left inactive.

If `is-active` prints `inactive`, the old server was still running at the start;
that start has ended it, so start the tmux unit once more before the backend.
Afterwards `systemctl --user status deckterm-tmux.service` lists the tmux server
under the unit's own `CGroup`.

### The socket path is derived, never hardcoded

`ExecStart` runs `backend/tmux-server-launch.ts`, which computes the socket path
with `getTmuxSocketPath()` and `resolveTmuxSessionNamespace()` — the same
functions the backend uses — from the same settings file.

Do not replace it with a literal `tmux -S /path/... start-server`. Without a
namespace the backend falls back to `p<PORT>`, not to `default`, so a hardcoded
path drifts the moment `TMUX_SESSION_NAMESPACE`, `PORT` or `DECKTERM_STATE_DIR`
changes. The unit would then hold a server on one socket while the backend
started its own — back inside its own control group — on another, and nothing
would look wrong until the next restart. `backend/tmux-server-launch.test.ts`
pins the two derivations together.

The launcher also sets `exit-empty off` in the same tmux invocation as
`start-server`. tmux defaults that to on, so a server started before any session
exists would otherwise exit immediately; splitting it into a second command is a
race the unit loses on a cold boot.

### needrestart

The tmux unit is itself a restart target after a libc or libevent upgrade, the
same failure through a new door. The shipped exemption
`deploy/needrestart/deckterm.conf`, which the installer's root step writes to
`/etc/needrestart/conf.d/deckterm.conf`, covers `deckterm.service`,
`deckterm-tmux.service` and a development unit `deckterm-dev.service`. On a server
set up without the root step:

```bash
sudo install -m 0644 deploy/needrestart/deckterm.conf /etc/needrestart/conf.d/deckterm.conf
```

The cost is that these units keep an old library mapped until they are restarted
deliberately.

## State backups

A server set up by the installer uses the user-unit pair
`deploy/systemd/deckterm-backup.{service,timer}`: `%h` paths, a private umask
(`UMask=0077`), the verified backup wrapper `scripts/backup-state.sh` of the
current release, once a day, and a missed day is caught up at the next start.
The installer's `--with-backup` installs them; when the install uses another
state folder than `~/.deckterm` it adds the drop-in
`~/.config/systemd/user/deckterm-backup.service.d/state-folder.conf`, which
names that folder (and nothing else from the settings file). To add them later,
copy both files unchanged to `~/.config/systemd/user/`, then run
`systemctl --user daemon-reload` and
`systemctl --user enable --now deckterm-backup.timer`. The service sets
`BUN_BIN=%h/.bun/bin/bun`, because the account's own systemd does not put
`~/.bun/bin` on a unit's `PATH`; the wrapper takes Bun from `BUN_BIN`, else from
`PATH`, else from `~/.bun/bin/bun`. Section 3 of `docs/install-dedicated-server.md`
shows how to run, check and restore a backup.

The files under `ops/systemd/` describe this project's own servers and are not
for an installed server. None of them is installed by a deployment.

## First install on an empty server

Without a flag, the release driver (`scripts/deploy_release.sh`) upgrades a host that already runs DeckTerm. Its
first step on the live data is a backup of the state database, so on a new, empty host it stops with "state DB not
found". For the very first release on such a host, run it once with `--first-install`. Deploy Main never passes
this flag, and without it the driver behaves exactly as described above.

```bash
cd <the release to install>
DEPLOY_ROOT=<deploy root> \
SHARED_ENV=<deploy root>/shared/.env \
SOURCE_DIR=<the release to install> \
TARGET_PORT=<service port> \
CANDIDATE_PORT=<a spare port> \
SYSTEMD_SERVICE=deckterm.service \
bash <the release to install>/scripts/deploy_release.sh --first-install <release-id>
```

There is no active release yet, so the driver and its safety tools come from the release being installed. The command starts in the release's folder because Bun reads a `bunfig.toml` from the folder it is started in.

The folder a release is deployed from is the release itself: `SOURCE_DIR`, or without it the folder the driver is started in. The driver copies that folder into the new release folder and runs the copy as the service, so whoever can write that folder before or while the driver copies it decides what DeckTerm runs. Deploy only from a folder that only the deploy account can write. An archive made by `scripts/build-release.ts` (the archive of a GitHub release) carries `MANIFEST.sha256`: the driver checks the folder and its copy against it and refuses any difference, and `scripts/upgrade.sh` also pins that manifest to the archive it checked against `SHA256SUMS` (`RELEASE_MANIFEST_SHA256`). A commit archive (what Deploy Main sends) or a checkout has no manifest, and then nothing is checked.

What it does differently from an upgrade:

- it takes the same host lock as deploy and rollback first (exit 75 when another one is running);
- it skips the backup and the comparison with an earlier schema, because there is neither;
- the candidate starts on an empty private state folder inside its private candidate folder (mode 0700, umask
  077). A setup token the candidate writes stays in that folder and is deleted with it;
- the new release's schema contract is saved as `shared/schema-contracts/<release-id>.json`, the baseline the
  next normal upgrade checks against;
- it creates `current`, starts the service with `systemctl --user start` (not `restart`) and checks that the
  live server reports this release. The live
  server writes its own one-time setup token on its first start; the driver never reads or prints a token or
  the settings file.

It refuses, with one line that says what it found and deletes nothing (exit 1), when:

- anything is at the `current` or `previous` path: a link, a broken link, a file or a folder;
- it cannot tell which state folder the service would use. Unlike an upgrade, a first install never guesses:
  `DECKTERM_STATE_DIR` must be set in the shared settings file itself, to an absolute path without a `$`
  reference. A value only in the caller's environment, the default `.deckterm` in the home folder (the service
  may run with another home folder than the driver), a relative path or a `$HOME`-style reference all count as
  "cannot tell", and the line says to set `DECKTERM_STATE_DIR` in the settings file;
- the state folder, with every link in its path followed, is the same as, inside or around a place a first
  install creates or removes: the releases folder, the schema-contracts folder, the candidate area
  (`shared/.candidate-*`) or the `current` or `previous` link path. Otherwise a failed first install could
  delete the new server's state with the release folder. The path must not pass through the deploy root: once
  `current` exists the driver resolves it again and stops before the start when it changed, and a cleanup that
  still finds the state folder inside the release folder leaves that folder in place and says so;
- that path exists but is not a folder, or cannot be entered;
- the state folder holds anything DeckTerm writes when it runs: `deckterm.db`, `deckterm.db-wal`,
  `deckterm.db-shm`, `deckterm.db-journal`, `bootstrap-token`, `state-owner.lock.sqlite`, `runtime.json`,
  `backups` or `tmux`. An empty state folder is accepted;
- the `shared/schema-contracts` folder holds any entry (a contract of any release, a link or anything else): it
  is the record of an earlier install. A failed first install removes the contract it wrote, so a retry still finds
  the folder empty;
- something already listens on the target port. On an empty host nothing should; if something does, the new
  service would fail after it had already written its state folder, which a retry cannot undo by itself. This
  refusal names the port;
- the service unit is already running (`systemctl --user is-active` answers `active`, `activating`,
  `reloading`, `refreshing` or `deactivating`), for example an older hand install on another port. A first
  install never restarts or stops a unit it did not start; a failing or unknown answer counts as not running;
- the releases, shared or schema-contract folder, or the `current` link, is outside `DEPLOY_ROOT`.

On a host where it refuses because DeckTerm is already there, run the driver without `--first-install`, or
register the existing install with the installer's `--adopt`.

When a first install fails or is interrupted (Ctrl-C, TERM or HUP), it removes only what that run created:
it stops the service this run started or tried to start (also after a start command that failed, so the unit
does not keep retrying from a folder that is gone),
removes the `current` link if it made it and the link still points at
this release, and removes the schema contract it wrote, the release folder it created and the candidate's
private folder. It never removes the state folder, the shared settings file, the `previous` link or other
releases, never follows a link to delete, and never deletes outside the deploy root. A release folder that was
already there is never used or removed: the driver refuses with "Release already exists" before it changes
anything, as it does without the flag.

To retry, run the same command again with the same release id. If the service had already started and written
its state folder before the failure, that folder now holds a database, so the retry refuses: find out why the
service failed (its journal), and only if this new server holds nothing you need, empty the state folder
yourself before trying again.

If the run was killed hard (power loss, `kill -9`), no cleanup ran. Then any of these may be left behind: the
release folder `releases/<release-id>`, the contract `shared/schema-contracts/<release-id>.json`, the
`current` link, and the candidate's private folder `shared/.candidate-<release-id>.<random>`. The next
`--first-install` refuses because of them. Remove each by hand, and only after checking that it belongs to that
release id: the folder and file names carry the id, and `current` must point at `releases/<release-id>`. Leave
the state folder alone unless the service is known never to have started.

## This project's own delivery path: Deploy Main

This part describes how the DeckTerm project itself delivers its production
server. An installer of the product does not use it: an installed server moves
to a new release with `scripts/upgrade.sh`.

### Branches and promotion

- `feature/*` (also `fix/*`, `chore/*`) for scoped work
- `dev` for integration, checked on the development instance
- `main` for production

1. merge feature work into `dev`
2. check it on the development instance
3. promote `dev` to `main` (the "Promote Dev To Main" workflow opens or updates
   the pull request)
4. the "Deploy Main" workflow verifies and rolls out every push to `main`

### What Deploy Main does

`.github/workflows/deploy-main.yml` runs on every push to `main` and by hand
(with a ref that must already be on `main`). Its first job, verify-and-package,
runs the push-notification and unit tests, starts DeckTerm and runs the smoke
browser tests, and packages the commit with `git archive`. Its deploy job runs
only when the repository variable `ENABLE_PROD_DEPLOY` is `1`, in the GitHub
environment `production`:

1. copy the archive to the server over SSH, with the server's host key pinned
2. unpack it into `<DEPLOY_ROOT>/incoming/<commit>`
3. refuse when the active release has no reviewed driver yet
   (`<DEPLOY_ROOT>/prod/current/scripts/release-state.ts`)
4. run the active release's `scripts/deploy_release.sh` with
   `DEPLOY_ROOT=<DEPLOY_ROOT>/prod`, `SHARED_ENV=<DEPLOY_ROOT>/shared/prod.env`
   and the incoming folder as `SOURCE_DIR`

The driver then copies the release into `<DEPLOY_ROOT>/prod/releases/<commit>`,
installs its dependencies, makes a checked backup of the production state,
restores it into a private candidate folder, starts the candidate on the
candidate port in a validation-only mode, requires the exact release identity,
stops it, checks that the previous release can still use the migrated schema,
then repoints `current`, restarts the service and checks the live release
identity on the service port. A failed promotion restores `current` and
`previous`.

### Secrets of the `production` environment

The deploy job runs in the GitHub environment `production`, which accepts runs from the `main` branch only. Keep the
deploy secrets in that environment, not at repository level: a workflow on any other branch then cannot read them.

- `DEPLOY_HOST`
- `DEPLOY_USER`
- `DEPLOY_SSH_KEY`
- `DEPLOY_KNOWN_HOSTS`: the server's public host keys under the alias `deckterm-prod`, one line per key type. The
  job accepts only these keys and never asks the network who the server is. Produce the lines on the server itself,
  from its own host-key files:

  ```bash
  for f in /etc/ssh/ssh_host_*_key.pub; do awk '{print "deckterm-prod", $1, $2}' "$f"; done
  ```

  When the server's host keys change, update this secret first, or the deploy refuses to connect.

Moving secrets that still sit at repository level: store the copies in the environment first (an environment secret
wins over a repository secret of the same name), deploy once from `main`, check production, and only then delete the
repository-level copies. Until they are deleted, a workflow on any branch can still read them.

Every action in the workflows is pinned to a commit, with its version in a comment. To update one, look up the commit
of the new version tag and change both.

### Repository variables

| Variable | Used for | When unset |
|---|---|---|
| `ENABLE_PROD_DEPLOY` | `1` turns the deploy job on | the job reports that deploy is disabled |
| `DEPLOY_PORT` | SSH port | `22` |
| `DEPLOY_ROOT` | the folder on the server that holds `incoming/`, `prod/` and `shared/prod.env` | a fixed folder of one account; always set it |
| `PROD_PORT` | the service port | `4173` |
| `PROD_CANDIDATE_PORT` | the candidate's port | `4273` |
| `PROD_SERVICE` | the user unit to restart | `deckterm.service` |

### Branch protection

`scripts/configure_github_branch_protection.sh` applies it (it needs
`GITHUB_PERSONAL_ACCESS_TOKEN` or `GITHUB_TOKEN`):

```bash
GITHUB_PERSONAL_ACCESS_TOKEN=<token> bash scripts/configure_github_branch_protection.sh
```

For both `dev` and `main` it requires the checks `unit`, `smoke-e2e` and
`isolation-e2e` (the last proves that one person cannot reach another person's
files and terminals) on a branch that is up to date, changes through a pull
request, resolved conversations, and no force pushes or branch deletions; stale
approvals are dismissed. The rules do not bind repository administrators
(`enforce_admins` off). `main` needs one approval and `dev` none
(`MAIN_REVIEW_COUNT` and `DEV_REVIEW_COUNT` change that). The CI job
`fresh-install` is not a required check.

### Hardening of the delivery chain

The deploy chain currently includes these important fixes:

- SSH key is written with a trailing newline so OpenSSH can load it in GitHub runners
- deploy scripts use an explicit Bun path so non-interactive SSH shells can run Bun
- startup failures exit with status `1` instead of leaving a dead process that still looks alive to systemd
- candidates never open live state and cannot run task, tmux recovery, clipboard cleanup,
  capture, or retention work during preflight
- the pre-promotion backup is verified twice and its manifest is the atomic completion marker
- rollback compatibility is checked from schema contracts without starting old server code
- deploy and rollback share one host lifetime lock; concurrent operations fail before a
  release symlink or service changes
- release retention uses deployment-directory modification time while always preserving
  `current` and `previous`
- a failed promotion (restart or live verification) restores both `current` and
  `previous` as they were; once the prior release is verified live again, the failed
  release directory is removed so the same release ID can be deployed again
- `rollback_release.sh` refuses a target that is already the running release instead of
  restarting it and reporting a rollback

### Rolling back the production server

```bash
cd <DEPLOY_ROOT>/prod/current
DEPLOY_ROOT=<DEPLOY_ROOT>/prod \
SYSTEMD_SERVICE=deckterm.service \
bash <DEPLOY_ROOT>/prod/current/scripts/rollback_release.sh
```

For broader operational details, see [docs/operations-guide.md](../docs/operations-guide.md).
