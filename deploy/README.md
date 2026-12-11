# Deploy Layout

This is the current release model for DeckTerm.

The repository now uses:

- `feature/*` for scoped work
- `dev` for integration
- `main` for production

Production is deployed from GitHub Actions into immutable release directories. It does not run from a mutable live checkout.

## Current server layout

```text
/home/deploy/apps/deckterm/
├── incoming/
├── prod/
│   ├── current -> /home/deploy/apps/deckterm/prod/releases/<sha>
│   ├── previous -> /home/deploy/apps/deckterm/prod/releases/<sha>
│   ├── releases/
│   └── shared/
└── shared/
    └── prod.env
```

`prod.env` is the shared production environment file. It should include `PORT=4173`.
Release schema contracts are stored under `prod/shared/schema-contracts/`; they are inert
JSON snapshots used to decide whether an older release can safely ignore a newer schema.

## Production service

The production systemd units are:

- `deckterm.service` — the backend and web UI
- `deckterm-tmux.service` — the tmux server that holds terminal sessions

Both run from:

- working directory: `/home/deploy/apps/deckterm/prod/current`
- environment file: `/home/deploy/apps/deckterm/shared/prod.env`

The template is `deploy/systemd/deckterm-prod.service.example`. Two lines in it
are load-bearing for persistent sessions and must survive local edits:
`KillMode=process` (tmux outlives a restart) and the `Environment=PATH=` line
(agent CLIs in `~/.local/bin`). Pair it with
`deploy/needrestart/deckterm.conf` so unattended upgrades never restart the
unit — see `docs/install-dedicated-server.md` §4b.

`KillMode=process` and the tmux unit below are belt and braces, and both
are worth having: the unit keeps the server out of the backend's control
group in the first place, while `KillMode=process` protects a host that has
not adopted the unit yet.

## The tmux server runs in its own unit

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
is what ends them, which is the point.

### Installing it

```bash
sudo cp deploy/systemd/deckterm-tmux.service.example \
        /etc/systemd/system/deckterm-tmux.service
sudo systemctl daemon-reload
sudo systemctl enable deckterm-tmux.service
```

On a box that has never run DeckTerm, `systemctl start deckterm-tmux.service`
now and you are done. **On a box with a running backend, the order matters and
the obvious order is wrong** — see the migration section below.

Then add to `prod.env`:

```
TMUX_REQUIRE_EXTERNAL_SERVER=1
```

With that set, the backend refuses to start a tmux server itself: if the unit is
not running it fails terminal creation with a message naming the unit, instead of
silently recreating the original problem. Leave it unset for local checkouts,
where no unit is installed and the implicit start is what you want.

`deckterm.service` gains `Wants=`/`After=deckterm-tmux.service`. `Wants=` rather
than `Requires=` so a broken tmux server does not take the web UI down with it.

### Migrating a running box

Sessions cannot be moved between control groups. Adopting this costs **one last
restart that destroys the current sessions** — after that they are protected.
Check what is running in them first and save anything you need: each
session's transcript (`$DECKTERM_STATE_DIR/tmux/pipes/<session>.log`) is deleted
once the session is gone — on close, or at the latest on the next startup.

Do **not** start the tmux unit and then restart the backend. A tmux server is
already running on this socket inside the backend's control group, and
`tmux start-server` against an occupied socket is a no-op: the client connects,
sets `exit-empty` on the *old* server and exits, leaving the new unit with no
process for `Type=forking` to adopt. The restart then kills the old server, the
backend finds none and starts another one straight back inside its own control
group. Nothing looks wrong until the next restart destroys sessions again.

Stop the backend first, so the old server dies with it, then start the tmux unit
into the freed socket, then bring the backend back:

```bash
sudo systemctl stop deckterm.service      # the destructive step
sudo systemctl start deckterm-tmux.service
sudo systemctl start deckterm.service
```

Run that sequence from **outside** `deckterm.service`'s control group — a shell
inside it is killed by the first line, halfway through the cutover:

```bash
sudo systemd-run --unit=deckterm-cutover --collect bash -c '
  systemctl stop deckterm.service
  systemctl start deckterm-tmux.service
  systemctl start deckterm.service'
```

Then confirm where the server actually landed. This is the check that matters,
because every failure mode above ends with a *working* DeckTerm that has quietly
lost the protection:

```bash
pgrep -f 'tmux -S' | head -1 | xargs -I{} cat /proc/{}/cgroup
# expect 0::/system.slice/deckterm-tmux.service
```

### The socket path is derived, never hardcoded

`ExecStart` runs `backend/tmux-server-launch.ts`, which computes the socket path
with `getTmuxSocketPath()` and `resolveTmuxSessionNamespace()` — the same
functions the backend uses — from the same `prod.env`.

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

Daily local state-backup unit templates live under `ops/systemd/`. Production uses
`deckterm-backup.{service,timer}` and development uses the separate
`deckterm-backup-dev.{service,timer}` pair. They are not installed by deployment.

## GitHub configuration

### Required repository secrets

- `DEPLOY_HOST`
- `DEPLOY_USER`
- `DEPLOY_SSH_KEY`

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
  - required checks: `unit`, `smoke-e2e`
- `main`
  - PR required
  - required checks: `unit`, `smoke-e2e`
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
