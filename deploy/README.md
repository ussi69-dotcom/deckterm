# Deploy Layout

This is the current release model for DeckTerm.

The repository now uses:

- `feature/*` for scoped work
- `dev` for integration
- `main` for production

Production is deployed from GitHub Actions into immutable release directories. It does not run from a mutable live checkout.

## Install on a new server

On a new Linux server with systemd, one command sets DeckTerm up in the layout
below. Run it as the service account (the ordinary account DeckTerm runs under,
never root), from a checkout or an unpacked release:

```bash
bash scripts/install.sh --public-origin https://<public host name> \
  --cf-team <team name> --cf-aud <Access audience tag>
```

It lists every problem with the machine at once before it writes anything. When
it is ready, it writes `shared/.env` (mode 0600) and checks it with DeckTerm's
own start-up check, copies `deploy/systemd/deckterm.service` and enables it,
installs the first release with the release driver's `--first-install` (below),
records the install in `shared/install.json` and prints the address to open and
the command that shows the one-time setup token. It always passes the driver
`DEPLOY_ROOT` (`~/apps/deckterm`) and every other location, so nothing depends on
the driver's built-in defaults. A second run says "Nothing to do".

The few steps that need root are in one script, `scripts/install-root.sh`: the
packages `tmux curl rsync`, lingering for the account, the needrestart exemption,
and with `--isolation` the launch broker. Without `--isolation` the installer
prints two commands: copy that one script to `/root/deckterm-install-root.sh`
(only root can write there), then, after reading the copy, run it as root. With
`--sudo` the installer runs the script straight from its own checkout with one
`sudo`, after showing it; use that only where the service account is already
trusted with root. Options, removal (`--uninstall`, `--purge`) and
registering an existing install (`--adopt`): `docs/install-dedicated-server.md`.

With `--isolation`, the root step installs programs that root will run, so
`install-root.sh` refuses unless it runs from a copy of the release that only
root can write (the script, `scripts/broker` and everything in it, and every
folder above it: owned by root, not writable by group or others). Fetch the
release as root into a root-owned folder such as `/usr/local/src/deckterm`,
check it there, and run that copy's `scripts/install-root.sh`. The installer
refuses `--sudo` for this root step, because only a person can make that copy.

The sections below describe the same layout and files for a manual install.

## Server layout

DeckTerm runs as an ordinary account on the server (the service account), not as
root. Everything lives under that account's home folder (`~`):

```text
~/apps/deckterm/
├── releases/<release-id>/   one folder per installed version, never changed after install
├── current -> releases/<release-id>    the version the service runs
├── previous -> releases/<release-id>   the version before it, for rollback
└── shared/
    ├── .env                 the settings file (mode 0600), kept across upgrades
    ├── install.json         written by the installer: version, ports, unit name, publish mode, tmux path
    └── schema-contracts/    one small JSON file per release
~/.deckterm/                 the state folder: database, setup token file, tmux sockets
```

The schema contracts are inert JSON snapshots used to decide whether an older
release can safely ignore a newer database schema (rollback).

The owner's first production server predates this layout: Deploy Main reaches it
through the `DEPLOY_ROOT` repository variable (see below), and its units were
installed by hand.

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
§4b. The Setup panel's wizard shows this same file.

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
services automatically after a shared-library security upgrade; on 2026-08-26 a
`libcurl` update did exactly that and destroyed three live sessions, one of them
eighteen minutes into an unattended job. The backend's shutdown line says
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
systemctl --user enable --now deckterm-tmux.service
```

Then add to the settings file (`shared/.env`):

```
TMUX_REQUIRE_EXTERNAL_SERVER=1
```

With that set, the backend refuses to start a tmux server itself: if the unit is
not running it fails terminal creation with a message naming the unit, instead of
silently recreating the original problem. Leave it unset for local checkouts,
where no unit is installed and the implicit start is what you want.

The drop-in uses `Wants=` rather than `Requires=` so a broken tmux server does
not take the web UI down with it.

### Migrating a running box

Sessions cannot be moved between control groups. Adopting this costs **one last
restart that destroys the current sessions** — after that they are protected.
Check what is running in them first and save anything you need: each
session's transcript (`$DECKTERM_STATE_DIR/tmux/pipes/<session>.log`) is deleted
once the session is gone — on close, or at the latest on the next startup.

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

The new unit is itself a restart target after a libc or libevent upgrade — the
same failure through a new door. On Ubuntu, exempt both units:

```bash
printf '$nrconf{override_rc}->{qr(^deckterm)} = 0;\n1;\n' \
  | sudo tee /etc/needrestart/conf.d/deckterm.conf
```

The `^deckterm` prefix covers `deckterm.service` and `deckterm-tmux.service`.
The cost is that both keep an old library mapped until restarted deliberately.

## State backups

A host set up by the installer uses the user-unit pair
`deploy/systemd/deckterm-backup.{service,timer}`: `%h` paths, a private umask
(`UMask=0077`), the verified backup wrapper `scripts/backup-state.sh` of the
current release, once a day, and a missed day is caught up at the next start.
Copy both files unchanged to `~/.config/systemd/user/`, then run
`systemctl --user daemon-reload` and
`systemctl --user enable --now deckterm-backup.timer`. The state folder in
`deckterm-backup.service` must match `DECKTERM_STATE_DIR` in the settings file.
The installer's `--with-backup` does this, and when the install uses another
state folder than `~/.deckterm` it adds the drop-in
`~/.config/systemd/user/deckterm-backup.service.d/state-folder.conf`, which names
that folder (and nothing else from the settings file).

The files under `ops/systemd/` describe the owner's current production host:
production uses `deckterm-backup.{service,timer}` and development uses the
separate `deckterm-backup-dev.{service,timer}` pair. None of them is installed by
deployment.

## GitHub configuration

### Required secrets of the `production` environment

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

### Required repository variables

- `ENABLE_PROD_DEPLOY=1`
- `DEPLOY_PORT` default `22`
- `DEPLOY_ROOT` default `/home/deploy/apps/deckterm`
- `PROD_PORT` default `4173`
- `PROD_CANDIDATE_PORT` default `4273`
- `PROD_SERVICE` default `deckterm.service`

### Recommended branch protection

- `dev`
  - PR required
  - required checks: `unit`, `smoke-e2e`, `isolation-e2e`
- `main`
  - PR required
  - required checks: `unit`, `smoke-e2e`, `isolation-e2e` (the last one proves that one person cannot reach
    another person's files and terminals)
  - at least one approval

Helper:

```bash
GITHUB_PERSONAL_ACCESS_TOKEN=... \
bash scripts/configure_github_branch_protection.sh
```

## Deployment flow

`Deploy Main` performs:

1. verify the exact `main` commit
2. package it as a release artifact
3. upload it to the server
4. unpack into `/home/deploy/apps/deckterm/incoming/<sha>`
5. invoke the deploy driver and safety tools from the active reviewed release, with the
   incoming directory passed as `SOURCE_DIR`
6. copy into `/home/deploy/apps/deckterm/prod/releases/<sha>`
7. install dependencies in the release
8. create a serialized, hashed and integrity-checked production-state backup
9. restore that backup into a private candidate state/capture/tmux namespace
10. start a direct Bun preflight process on `PROD_CANDIDATE_PORT`
11. require exact candidate release identity and `preflight: true`
12. stop the candidate and verify additive rollback schema compatibility
13. remove the private candidate state, then repoint `current`
14. restart `deckterm.service`
15. verify exact live release identity on `4173`

## First install on an empty server

Without a flag, the release driver (`scripts/deploy_release.sh`) upgrades a host that already runs DeckTerm. Its
first step on the live data is a backup of the state database, so on a new, empty host it stops with "state DB not
found". For the very first release on such a host, run it once with `--first-install`. Deploy Main never passes
this flag, and without it the driver behaves exactly as described above.

```bash
DEPLOY_ROOT=<deploy root> \
SHARED_ENV=<deploy root>/shared/.env \
SOURCE_DIR=<the release to install> \
TARGET_PORT=<service port> \
CANDIDATE_PORT=<a spare port> \
SYSTEMD_SERVICE=deckterm.service \
bash <the release to install>/scripts/deploy_release.sh --first-install <release-id>
```

There is no active release yet, so the driver and its safety tools come from the release being installed.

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

## Hardening Notes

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

## Promotion flow

1. merge feature work into `dev`
2. validate on `4174`
3. promote `dev` to `main`
4. let `Deploy Main` handle verification and rollout

## Rollback

```bash
DEPLOY_ROOT=/home/deploy/apps/deckterm/prod \
SYSTEMD_SERVICE=deckterm.service \
bash /home/deploy/apps/deckterm/prod/current/scripts/rollback_release.sh
```

For broader operational details, see [docs/operations-guide.md](/home/deploy/deckterm_dev/docs/operations-guide.md).
