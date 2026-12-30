# DeckTerm operations guide

## In plain words

This guide describes how the DeckTerm project runs its own development and
production servers and its GitHub automation: the branches, the CI jobs, the
"Deploy Main" workflow that delivers production, how releases are cut, and the
checks to run. A server you install yourself follows
`docs/install-dedicated-server.md` instead; its layout and the delivery chain
are in `deploy/README.md`. The most important limit: a green workflow is not
proof that production serves the new release; check `/api/health`.

## Branch and environment model

Git model:

- `feature/*` (also `fix/*` and `chore/*`) for isolated work
- `dev` for integration
- `main` for production

Runtime model:

- port `4174` is the development instance: a checkout on branch `dev`, run by
  the user unit `deckterm-dev.service`, with its own state folder. All browser
  tests run against it, never against production.
- port `4173` is production: release folders under `<DEPLOY_ROOT>/prod`, served
  through the link `<DEPLOY_ROOT>/prod/current` by the user unit
  `deckterm.service`, with its settings in `<DEPLOY_ROOT>/shared/prod.env`.
  `DEPLOY_ROOT` is the repository variable the deploy job uses (below).

Development and production must never share a state folder or a tmux socket.

Production's layout:

```text
<DEPLOY_ROOT>/
├── incoming/<commit>/        an uploaded release, until the driver has installed it
├── prod/
│   ├── current -> releases/<commit>
│   ├── previous -> releases/<commit>
│   ├── releases/
│   └── shared/               schema contracts and the candidate's private folders
└── shared/
    └── prod.env              production's settings file
```

Both units are user units of the account that runs DeckTerm, with
`KillMode=process` so the tmux server outlives a restart, an explicit Bun path in
`ExecStart` and `TMUX_BACKEND=1`. Production's unit follows
`deploy/systemd/deckterm.service`, apart from its own paths.

## Completion push notifications

**Plain-language guide:** the open web page can play a tone, but background Web Push is delivered by the operating system even when the page sleeps or closes. The server signs those messages with one long-lived VAPID key pair. Every phone or computer still needs to be enabled separately in **Settings → Notifications**.

The server sends push messages only to the browsers' own push services: Google's for Chrome and the browsers built on it, Mozilla's for Firefox, Apple's for Safari and Microsoft's for Edge. A browser with another push service is told "This browser's push service is not one this server sends to" when notifications are turned on; an administrator can then add that service's host to `DECKTERM_PUSH_EXTRA_HOSTS` (`docs/configuration.md`).

Generate the key pair once:

```bash
bun run push:vapid
```

Store the resulting values in the instance's settings file (on a server set up by the installer, `~/apps/deckterm/shared/.env`; this project's production server uses `<DEPLOY_ROOT>/shared/prod.env`):

```text
DECKTERM_VAPID_PUBLIC_KEY=<publicKey>
DECKTERM_VAPID_PRIVATE_KEY=<privateKey>
DECKTERM_VAPID_SUBJECT=mailto:<operational-contact>
```

The private key is a secret: do not commit it, paste it into issues, or rotate it casually. Replacing the key pair invalidates existing browser subscriptions. The public key endpoint intentionally returns only the public half.

**Rotating the key pair.** Run the release's tool against the environment file, then restart the service:

```bash
bun ~/apps/deckterm/current/scripts/rotate-vapid-keys.ts ~/apps/deckterm/shared/.env
systemctl --user restart deckterm.service
```

The tool keeps every other line and writes a mode-600 backup next to the file (`<settings file>.vapid-backup-<UTC>`). It prints only the backup path and the first characters of the new public key, never a secret. A device whose notifications are allowed renews its subscription with the new key the next time it opens DeckTerm (`web/push-notifications.js`). Other devices enable push again in **Settings → Notifications**. Delete the backup once push works, because it holds the old private key.

After changing the runtime environment, restart the relevant service and verify `GET /api/notifications/push` reports `configured: true` while authenticated. On iPhone/iPad, add DeckTerm to the Home Screen, open that installed app, then enable push from its Settings; a normal Safari tab cannot receive background Web Push.

## GitHub Actions

### CI

Workflow: [`.github/workflows/ci.yml`](../.github/workflows/ci.yml)

Runs on pushes to `main`, `dev`, `feature/**`, `fix/**` and `chore/**`, on pull
requests to `main` and `dev`, and by hand. A newer run on the same branch cancels
an older one. Nine jobs, all on `ubuntu-24.04`:

| Job | Needs | What it does |
|---|---|---|
| `unit` | | Type check of `backend/` and of `scripts/`, the test census (every test file is in `test:unit`), the release metadata check (`package.json`'s version has a `CHANGELOG.md` heading), the build, the self-hosted browser assets check, the push-notification tests and `bun run test:unit`. |
| `smoke-e2e` | `unit` | Starts DeckTerm on port 4174 as a development instance and runs the Playwright smoke suite (`bun run test:e2e:smoke`); 20 minutes at most. |
| `isolation-e2e` | `unit` | `scripts/isolation-e2e/run.sh`: real Unix accounts, the root helper and per-user isolation, proving that one person cannot reach another person's files and terminals; 20 minutes at most. |
| `fresh-install` | `unit` | `scripts/fresh-install-e2e/run.sh`: on the clean machine, a new account follows section 1 of `docs/install-dedicated-server.md` (Bun with the documented command, the root step as `install.sh` prints it, `install.sh`) and the result is checked; 20 minutes at most. |
| `fresh-install-signin` | `unit` | `run.sh --signin`: the same install with company sign-in (key and certificate from files), checked against a stand-in sign-in server; 20 minutes at most. |
| `fresh-install-restore` | `unit` | `run.sh --restore`: an install, a backup, the loss of the machine and the restore of that backup on a new install; 25 minutes at most. |
| `fresh-install-guide` | `unit` | `run.sh --guide`: the install through the installer's guided mode (`install.sh --guide`), its questions answered as a person would; 20 minutes at most. |
| `fresh-install-isolation` | `unit` | `run.sh --isolation`: the company install (company sign-in and per-user isolation), two colleagues linked to their own Unix accounts and the wall between them checked, then an upgrade to a release whose root helper differs, the root step again and a rollback; 25 minutes at most. |
| `fresh-install-isolation-later` | `unit` | `run.sh --isolation-later`: an install with company sign-in and without isolation, then per-user isolation added to it later (the installer with `--isolation`, the root step, the isolation switch) and a colleague's terminal under their own Unix account; 15 minutes at most. |

### Deploy Main

Workflow: [`.github/workflows/deploy-main.yml`](../.github/workflows/deploy-main.yml)

Runs on every push to `main`, and by hand with a ref that must already be on
`main`. One run at a time.

1. verify-and-package
   - installs dependencies and tmux
   - runs the push-notification and unit tests
   - starts DeckTerm on `4174` and runs the smoke browser tests
   - packages the commit with `git archive` as a workflow artifact
2. deploy, only when the repository variable `ENABLE_PROD_DEPLOY` is `1` (otherwise
   a job reports that deploy is disabled)
   - runs in the GitHub environment `production`
   - downloads the artifact and copies it over SSH, with the host key pinned
   - unpacks it into `<DEPLOY_ROOT>/incoming/<commit>`
   - runs the active release's `scripts/deploy_release.sh` on the server
   - removes the unpacked upload once the release is installed; after a failed
     deploy it stays for a look, and the next run of the same commit replaces it

### Promote Dev To Main

Workflow: [`.github/workflows/promote-dev-to-main.yml`](../.github/workflows/promote-dev-to-main.yml)

Started by hand. Creates or updates a pull request from `dev` (or another source
ref) to `main`, and can turn on auto-merge for it.

### Release

Workflow: [`.github/workflows/release.yml`](../.github/workflows/release.yml)

Runs on a pushed tag `v*`. Its `unit` job checks the tag against the version and
the changelog and runs the unit gate; its `publish` job builds the archive,
records the provenance attestation and creates the GitHub release. It deploys
nothing (see "Versions and releases").

## GitHub configuration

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

### Variables

- `ENABLE_PROD_DEPLOY=1` turns the deploy job on
- `DEPLOY_PORT` (default `22`)
- `DEPLOY_ROOT`: the folder on the server that holds `incoming/`, `prod/` and
  `shared/prod.env`. The workflow's default is one account's fixed folder, so
  always set it.
- `PROD_PORT` (default `4173`)
- `PROD_CANDIDATE_PORT` (default `4273`)
- `PROD_SERVICE` (default `deckterm.service`)

### Branch protection

`scripts/configure_github_branch_protection.sh` applies it to `dev` and `main`
(it needs `GITHUB_PERSONAL_ACCESS_TOKEN` or `GITHUB_TOKEN`):

- both branches
  - required checks `unit`, `smoke-e2e` and `isolation-e2e`, on a branch that is
    up to date with its base
  - changes through a pull request; stale approvals are dismissed
  - every conversation resolved
  - no force pushes, no branch deletion
  - the rules do not bind repository administrators (`enforce_admins` off)
- `dev`: no approval needed (`DEV_REVIEW_COUNT`, default 0)
- `main`: one approval (`MAIN_REVIEW_COUNT`, default 1)

None of the six `fresh-install` jobs is a required check.

## Deployment Script Behavior

Primary script: [scripts/deploy_release.sh](../scripts/deploy_release.sh)

Current deployment flow:

1. run the driver and safety tools from the active reviewed release, with the unpacked
   candidate supplied through `SOURCE_DIR`
2. copy unpacked source into a versioned release directory
3. symlink shared env file and write a `RELEASE_ID` marker into the release
4. install dependencies inside the release
5. refuse to deploy if `PROD_CANDIDATE_PORT` is already in use (stale candidate)
6. create a serialized, integrity-checked production-state backup
7. restore that backup into private candidate state, tmux, clipboard, and capture paths
8. run a direct Bun process in validation-only preflight mode
9. require exact candidate identity plus `preflight: true`, then stop it
10. verify the backup again and prove the previous schema contract remains compatible
11. remove the private candidate tree before changing `current`
12. repoint `current` and restart the production systemd service
13. require exact live release identity on `PROD_PORT`
14. restore and re-verify `previous` on any post-promotion failure

Important hardening already in place:

- startup failures exit non-zero instead of leaving a fake alive process
- SSH deploy key is written with trailing newline
- deploy script uses an explicit Bun path for non-interactive SSH shells
- the candidate is the directly tracked Bun child, terminated and waited on by every exit
  path; its private `0700` tree and log are removed before promotion
- the candidate port is checked free before startup; health must report the exact release
  ID and validation-only marker, so another listener cannot satisfy the gate
- old release code is never started as a schema probe; additive compatibility comes from
  JSON contracts captured from the verified backup and private migrated database
- the incoming release never supplies the backup, restore, health, or schema judgment code;
  the active reviewed driver uses its own sibling tools
- deploy and rollback share one host lifetime lock and refuse overlapping operations before
  changing a release symlink or restarting the service
- promotion is verified end to end via the `release` field of `/api/health`;
  a silent rollback can no longer be reported as a successful deploy
- the remote deploy script runs under an explicit non-interactive `bash` so a
  failing/rolled-back deploy propagates its exit code and fails the job

## Rollback

Rollback script: `scripts/rollback_release.sh` of the active release.

The script checks the target and current schema contracts before it changes a
link. A missing or incompatible contract fails without opening live state. It
then verifies the exact rollback release identity; a failed rollback restores and
verifies the original release.

```bash
cd <DEPLOY_ROOT>/prod/current
DEPLOY_ROOT=<DEPLOY_ROOT>/prod \
SYSTEMD_SERVICE=deckterm.service \
bash <DEPLOY_ROOT>/prod/current/scripts/rollback_release.sh
```

The command starts in the release's folder because Bun reads a `bunfig.toml` from the folder it is started in.

A server set up by the installer uses `scripts/rollback.sh` instead
(`docs/install-dedicated-server.md`, section 5).

## Versions and Releases

DeckTerm's version number is the `version` in `package.json`; `/api/health` reports it as `version`. It is
separate from `release` (the release folder's identity, which the deploy and rollback scripts check) and from
`build` (the fingerprint of the web files, which tells open tabs to reload); neither of those changes meaning.

Every change a person who runs or uses DeckTerm would notice gets a line under `## [Unreleased]` in
[`CHANGELOG.md`](../CHANGELOG.md), in plain words, grouped as Added, Changed, Fixed or Security. No commit hashes or
internal slice names.

The CI `unit` job runs `bun run scripts/check-release-metadata.ts`, which fails when the version in
`package.json` has no `## [<version>]` heading in `CHANGELOG.md`. Before the first release the changelog has only
the Unreleased section, and that passes.

To cut a release:

1. On `dev`, pick the next number by [Semantic Versioning](https://semver.org/spec/v2.0.0.html): the first one is
   `1.0.0-rc.1`; then a fix raises the last number, a new feature the middle one, and a change that needs
   people to act before they upgrade the first one. The number may not end in a dash and 7 to 40 hex digits
   (`2.0.0-20261224`, for example): that form is kept for installs made from a git checkout, which an upgrade
   never orders, and the release check refuses it.
2. In `CHANGELOG.md`, rename `## [Unreleased]` to `## [<version>] - <YYYY-MM-DD>`, read it as a first-time
   user would, and put a new empty `## [Unreleased]` above it.
3. Set `version` in `package.json` to the same number and run `bun run scripts/check-release-metadata.ts`
   (exit 0, no output).
4. Commit both files together, let CI pass on `dev`, and promote `dev` to `main` as usual.
5. After `Deploy Main` has succeeded, check that `/api/health` on production shows the new `version`.

Between releases `package.json` keeps the last released number.

A downloadable release is published by pushing the tag `v<version>` (for example `v1.0.0-rc.1`) on the commit that
carries the changelog heading; tags are pushed only on the owner's word. The `Release` workflow
(`.github/workflows/release.yml`) then checks that the tag names `package.json`'s version and that the version has
its own changelog heading (`bun run scripts/check-release-metadata.ts --tag v<version>`; "Unreleased" alone does not
pass), runs the unit gate, builds `deckterm-<version>.tar.gz` and `SHA256SUMS` from the tagged commit with
`scripts/build-release.ts`, records a provenance attestation and creates the GitHub release with the version's
changelog section as its notes. It deploys nothing. The archive holds the commit (without tests, `.github/` and
`.env` files), the runtime packages in `node_modules`, `VERSION` and `MANIFEST.sha256` (every file with its
SHA-256). The release driver checks every file against that manifest before it copies the release and again on its
copy, removes group and other write permission from the copy, installs nothing from the package registry, and refuses
the release before anything changes when a file is missing, extra or different. On its own the manifest catches an
incomplete or damaged copy and a file changed without its manifest line; someone who can write the unpacked folder can
change a file and its line together. Against that the driver takes `RELEASE_MANIFEST_SHA256`, the SHA-256 of
`MANIFEST.sha256` as it is in the archive whose checksum was verified (`scripts/upgrade.sh` computes it and passes it); with it, both checks also require the manifest itself to match.

To build an archive locally: `bun run scripts/build-release.ts --commit <commit> --out <empty folder>`.

## Validation commands

### Local development validation

```bash
bash tests/unit-gate.sh           # bun run test:push and test:unit with a home folder of their own (docs/development.md)
bun run test:e2e:smoke
bun run test:e2e:workspace
```

### Service health

```bash
curl http://127.0.0.1:4174/api/health
curl http://127.0.0.1:4173/api/health
systemctl --user status deckterm-dev.service
systemctl --user status deckterm.service
```

`/api/health` returns a `release` field: the release id (the commit on
production, read from the release's `RELEASE_ID` file), or `"dev"` for a local
checkout. To confirm production serves the expected build without trusting the
CI badge:

```bash
curl -s http://127.0.0.1:4173/api/health | grep -o '"release":"[^"]*"'
readlink <DEPLOY_ROOT>/prod/current   # should end in the same commit
```

### What the health answer means

`/api/health` runs a few cheap checks, each with a time limit, and reuses one result for five seconds:

- **HTTP 200, `status: "ok"`**: DeckTerm can do its job. This includes warnings ("degraded"): free space in
  the state folder below `DECKTERM_HEALTH_MIN_FREE_MB`, a database busy for longer than 250 ms, a tmux server that does
  not answer within 2 seconds, or root-helper files that differ from the release's copy. A deploy or an upgrade does
  not roll back because of a warning.
- **HTTP 503, `status: "failing"`**: the database or the state folder cannot be written, or (with per-user
  isolation) the root helper is missing, does not answer or speaks a protocol this release cannot use. The release
  driver's wait and identity check refuse such an answer, so a deploy, an upgrade or a rollback does not go ahead on it.

The answer never says which check failed. An administrator sees it in Setup (the `server-health` line), and the
journal has one `[health]` line whenever a check changes state (the checks also run once a minute on their own):

```bash
journalctl --user -u deckterm.service | grep '\[health\]'
```

What each reader of the answer does in each case is in `docs/plans/2026-12-12-operator-visibility.md`.

### What a stop does

On `systemctl stop` or `restart` (SIGTERM) DeckTerm stops taking new connections, closes every terminal socket with
"server restarting" (open pages reconnect at once and keep trying every half second for a minute), detaches from the
tmux sessions without ending them, lets requests and database writes in flight finish for up to
`DECKTERM_SHUTDOWN_GRACE_MS` (default 5000 ms), then exits. Keep that value below the unit's `TimeoutStopSec` (10 s
in `deploy/systemd/deckterm.service`). A second signal during the wait exits at once. The journal shows
`[shutdown] SIGTERM: detaching ...` and then `[shutdown] told N open page(s) to reconnect; ...; exiting after ... ms`.

### Failures in the journal

Failures print as one error line each, `[tag] what failed: ErrorName: message`, whether or not
`OPENCODE_WEB_DEBUG=1` is set; a failure that repeats prints once a minute with a count of the ones held back. The list
is in the plan note above. `OPENCODE_WEB_DEBUG=1` adds only traffic and lifecycle detail.

### Which terminals ended, and why

One line each, with the terminal's id and no name:

- `[sessions] Ended terminal <id>, as its person asked`, or `as another person asked`: somebody pressed End.
- `[sessions] Terminal <id> is gone, not ended by DeckTerm (tmux client exited: code 0, signal none)`: the session ended
  in tmux. Its shell exited or was killed; DeckTerm cannot tell which. The kernel's log names a program that was
  killed for want of memory (`journalctl -k`; the account needs the right to read the system's journal, for example
  through sudo). See "A program killed for want of memory" below.
- The same line with `code 1`: the tmux server itself went, and every session in it with it.
- `... (its tmux session was missing when it was to be opened again)`: it went while no terminal was attached to it.
- `[reconciliation] Closed zombie session <id> ...`: it went while DeckTerm did not run.
- The lines of the timers and of a linked view: see the next part.

A session that ends because its person's access is taken away by a request has a `terminal.revoked` row in the audit log
and no line here.

### Two things in the journal that look worse than they are

- At every restart systemd writes `Found left-over process <pid> (tmux: server) in control group while starting unit`
  and `This usually indicates unclean termination of a previous run`. Those are the tmux server and its sessions, which
  stay on purpose while DeckTerm restarts (`KillMode=process`).
- `[shutdown] SIGTERM: detaching N terminal(s)` is a normal stop: the sessions go on.

### A program killed for want of memory

Without per-user isolation, the programs in the terminals run in the service's own control group. When the kernel ends
one of them for want of memory, the service's journal says `A process of this unit has been killed by the OOM killer`,
and with systemd's default setting systemd then stops DeckTerm too. DeckTerm comes back by itself after a few seconds
and the sessions go on, but every open page loses its connection for that time. To have only that program end, add this
with `systemctl --user edit deckterm.service` and restart the service once:

```ini
[Service]
OOMPolicy=continue
```

When the kernel ends the tmux server itself, every session in it ends, whatever this setting says.

### When a session cannot be ended

Three timers end sessions: closed tabs (`DECKTERM_TAB_CLOSE_GRACE_MS`), idle open terminals
(`TERMINAL_IDLE_TIMEOUT_MS`) and detached terminals (`DECKTERM_ORPHAN_TTL_HOURS`); the last two are off unless they are
set. A session is marked as ended only when its stop is proven, and only then does the journal say so:

- `[close-later] Ended terminal <id> after 15min restore window` (the minutes follow the setting)
- `[cleanup] Closed idle active terminal <id> (idle: ...)`
- `[reaper] Reaped expired detached terminal <id> (inactive: ...)`

Without per-user isolation the same look that ends closed tabs also ends what a disabled person still has running, with
the line `[revocation] Ended terminal <id> of a disabled person`.

A linked view is not opened again after a restart or when it loses its connection to tmux. It ends with the line
`[sessions] Ended linked view <id>`, and when nothing else uses its session, that session is stopped first.

When the stop is not proven, the session stays active and listed, and DeckTerm tries again after 1 minute, 5 minutes and
then every 15 minutes, for as long as the timer's condition holds (for a disabled person: until they are enabled again).
After a restart the count starts anew. The journal has `could not end <id> (<detail>)` under the timer's tag
(`[close-later]`, `[cleanup]`, `[reaper]` or `[revocation]`; `[sessions]` for a linked view) for the first three
failures of a session, then once an hour. An End that a person asked for logs the same text under `[sessions]` and is
not tried again by itself. The details:

- `no_answer`, `unknown`: tmux or the root helper did not answer, or not usefully. Check that it runs.
- `still_running`, `process_remains`: the session or its program is there after the stop.
- `account_unavailable`: the session runs as a Unix account that is not the person's linked account now.
- `revocation_unproven` (an End only): the person's access was taken away; press Disable, or Disable again, in the
  person's row in Settings, Users to repeat the stop.
- `end_not_recorded` (not for an End): the session stopped, but the database could not be written. An End logs
  `[sessions] failed to mark session <id> ended` for this.

Disabling a person or suspending their Unix account link closes the terminals they have open in a browser at once,
whatever the stops do. When a stop is not proven, the person's row in Settings, Users shows a warning, and the answer of
the request says so in `revocation`. Without per-user isolation DeckTerm keeps trying for a disabled person. With
isolation on it does not try again while it runs: the journal has
`[revocation] could not prove the processes of user <id> stopped`, and somebody has to press Disable, or Disable again.
Check first that the root helper answers. The sessions list in Settings, Users shows every running session, also one
that no terminal in the server belongs to ("Not connected"), and offers End for each.

A start also stops tmux sessions whose terminal had already ended. A stop that is not proven is logged, and the next
start tries again:

- Without per-user isolation: `[tmux] could not end <session> (<detail>)`.
- With isolation on: `[sessions] could not end <session>, whose terminal had ended (<detail>)`. This look runs once,
  after the port is open. For each person's tmux server where it stopped, postponed or counted something, it logs one
  line such as `[reconciliation] isolation: tmux server of uid <uid>: stopped 2 session(s) whose terminal had ended; 1
  more wait for the next start; 3 session(s) of no recorded terminal left alone`. Parts that are zero are left out.
  This look never stops a session of no recorded terminal.

With isolation on, a line `[reconciliation] isolation: could not ...; leaving the row active, it is judged again later`
means that a session which cannot be given back is not proven stopped. It stays in the list and can be ended there.
DeckTerm tries again when somebody asks for the session, and at the next start.

### When a session cannot be opened

After a restart, or when an attach client dies, DeckTerm attaches to a recorded session again, except to a linked view
(see above). While tmux or, under per-user isolation, the root helper or the account lookup gives no usable answer, the
row stays active and a connection to the terminal's socket (`/ws/terminals/:id`) is answered 503; the page's question
about it gets the reason `session_unavailable`. It means "running, but not reachable right now", not "gone": nothing has
to be repaired in the list, and an open page tries again every 30 seconds for up to an hour. 404 means that the session
has ended or was never recorded. Look for the cause in the journal lines with `[tmux]` or `[reconciliation]`; repeated
ones are held to one a minute.

### Checked settings

Start-up checks every number and choice setting below (so do the installer and both doctors). A value that cannot be
read refuses the start with one line that names the setting, what is wrong and the accepted form; unset or empty means
the default. A switch also tolerates `false`, `no` and `off` (any letter case) as off, because older settings files have them and the server has always read them as off; `true`, `yes`, `on` and any other word are refused ("use 1; `true` has always been read as off"), since whoever wrote them believes the switch is on. Code: `backend/settings-check.ts`.

| Setting | Kind | Accepted | Default | Meaning |
| --- | --- | --- | --- | --- |
| `PORT` | whole number | 0 to 65535; 0: any free port (tests only) | 4174 | HTTP port |
| `OPENCODE_WEB_MAX_TERMINALS` | whole number | 1 to 10000 | 40 | terminals on the whole server |
| `MAX_TERMINALS_PER_USER` | whole number | 1 to 10000 | 10 | terminals per person (never more than `OPENCODE_WEB_MAX_TERMINALS`: a higher value starts with one warning and the server-wide value applies) |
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
| `DECKTERM_PIPE_LOG_MAX_MB` | whole number | 1 to 1048576 | 16 | disk space one tmux terminal's pipe log (the copy of its output DeckTerm reads for markers and notifications) may use before the part the server has already read is freed, in MiB; not used with per-user isolation on, where the root helper's copy program keeps each log at about 16 MiB (fixed) |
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
| `DECKTERM_HOST_MONITOR` | choice | one of `off`, `auto`, `synthetic` | `off` | the host monitor: off, the server's own figures and its GPUs (auto), or example figures (synthetic) |
| `DECKTERM_HOST_MONITOR_INTERVAL_MS` | whole number | 1000 to 60000 | 5000 | time between two samples of the host monitor, in milliseconds |
| `DECKTERM_HOST_MONITOR_ENGINES` | choice | one of `off`, `auto` | `off` | whether the host monitor asks the inference engines on the cards for their own figures (auto) or asks no engine anything (off) |
| `DECKTERM_HOST_MONITOR_GROUPS` | choice | one of `off`, `auto` | `auto` | whether the host monitor reads which accounts, services and containers use the server (auto) or reads nothing of it (off) |
| `DECKTERM_HOST_MONITOR_HEALTH` | choice | one of `off`, `auto` | `auto` | whether the host monitor reads what the system reports about the machine, such as temperatures and software arrays (auto), or reads nothing of it (off) |
| `DECKTERM_HOST_SERVICES` | choice | one of `off`, `example`, `preview`, `act` | `off` | the services that the host defines, in the host monitor: off, example services (example), the host's helper asked for its list and for previews (preview), or also to start, stop and restart (act) |

## Known operational notes

- Production deploys from `main` through GitHub Actions; it does not run from a
  live checkout, so a stale local checkout does not affect it.
- `deckterm.service` is the production unit; browser tests target `4174`.
- **A green `Deploy Main` run means production serves the new build.** The deploy
  verifies that `/api/health` reports the promoted release id and fails (with
  automatic rollback) otherwise.
- If a deploy fails with "Candidate port ... already in use", a candidate process
  leaked: stop the process listening on `PROD_CANDIDATE_PORT` (it is not the live
  server, which listens on `PROD_PORT`). Such a leaked process once answered the
  candidate health check, so deploys passed the gate and then rolled back behind
  a green badge; the free-port check and the release-id check now stop that.

## Recommended team workflow

1. Work in `feature/*` or directly on `dev`
2. Check the behaviour on `4174`
3. Merge to `dev`
4. Promote `dev` to `main`
5. Let `Deploy Main` verify and deploy

## Security and multi-user isolation

DeckTerm checks every terminal, file and git request against its own users, roles
and grants:

- Each terminal session belongs to the person who created it. Attaching to it
  requires being its owner; a `terminal.attach` grant counts only on a session
  that belongs to no person (its recorded owner has no user row). Writing to it
  follows the same rule with `terminal.write`.
- The roles `owner` and `admin` see everyone's sessions in Settings, Users and
  can end one, but cannot open, read or type into another person's session.

That is a boundary inside the application only. **Without per-user isolation**,
every terminal and tmux session runs as the one Unix account DeckTerm runs
under, so anyone who can type into a terminal can reach other people's
processes and files under that account; DeckTerm therefore adds no second
person unless a trusted team is declared (`DECKTERM_TRUSTED_TEAM=1`). **With
per-user isolation** (`DECKTERM_OS_ISOLATION=1`) each person's terminals, files,
git and search run as their own Unix account through a root helper. What that
protects, what it does not, and what is unavailable under it:
`docs/security-model.md`.
