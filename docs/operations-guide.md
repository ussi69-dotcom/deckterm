# DeckTerm Operations Guide

## Purpose

This document describes the current operational model of DeckTerm as it exists today.

It covers:

- repository branches
- local server checkouts
- systemd services
- GitHub Actions
- release layout
- deployment and rollback

## Branch and Environment Model

Git model:

- `feature/*` for isolated work
- `dev` for integration
- `main` for production

Runtime model:

- `4174` is development
- `4173` is production

## Server Layout

### Development runtime

- checkout: [`/home/deploy/deckterm_dev`](/home/deploy/deckterm_dev)
- branch: `dev`
- service: `deckterm-dev.service`

### Production runtime

Production is deployed into release directories and served through a stable symlink:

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

The production service reads:

- code from `prod/current`
- environment from `/home/deploy/apps/deckterm/shared/prod.env`

The legacy checkout [`/home/deploy/deckterm`](/home/deploy/deckterm) is not the production runtime source anymore.

## Systemd Services

### Production

Service file: [`/home/deploy/.config/systemd/user/deckterm.service`](/home/deploy/.config/systemd/user/deckterm.service)

Key properties:

- user-level systemd
- working directory is the `current` release symlink
- explicit Bun path in `ExecStart`
- `TMUX_BACKEND=1`

### Development

Service file: `deckterm-dev.service`

Key properties:

- runs from [`/home/deploy/deckterm_dev`](/home/deploy/deckterm_dev)
- used for all active browser testing on `4174`

## Completion push notifications

**Plain-language guide:** the open web page can play a tone, but background Web Push is delivered by the operating system even when the page sleeps or closes. The server signs those messages with one long-lived VAPID key pair. Every phone or computer still needs to be enabled separately in **Settings → Notifications**.

Generate the key pair once:

```bash
bun run push:vapid
```

Store the resulting values in the runtime environment (production uses `/home/deploy/apps/deckterm/shared/prod.env`; development uses its service environment):

```text
DECKTERM_VAPID_PUBLIC_KEY=<publicKey>
DECKTERM_VAPID_PRIVATE_KEY=<privateKey>
DECKTERM_VAPID_SUBJECT=mailto:<operational-contact>
```

The private key is a secret: do not commit it, paste it into issues, or rotate it casually. Replacing the key pair invalidates existing browser subscriptions. The public key endpoint intentionally returns only the public half.

**Rotating the key pair.** Run the release's tool against the environment file, then restart the service:

```bash
bun /home/deploy/apps/deckterm/prod/current/scripts/rotate-vapid-keys.ts /home/deploy/apps/deckterm/shared/prod.env
systemctl --user restart deckterm.service
```

The tool keeps every other line and writes a mode-600 backup next to the file (`prod.env.vapid-backup-<UTC>`). It prints only the backup path and the first characters of the new public key, never a secret. A device whose notifications are allowed renews its subscription with the new key the next time it opens DeckTerm (`web/push-notifications.js`). Other devices enable push again in **Settings → Notifications**. Delete the backup once push works, because it holds the old private key.

After changing the runtime environment, restart the relevant service and verify `GET /api/notifications/push` reports `configured: true` while authenticated. On iPhone/iPad, add DeckTerm to the Home Screen, open that installed app, then enable push from its Settings; a normal Safari tab cannot receive background Web Push.

## GitHub Actions

### CI

Workflow: [`.github/workflows/ci.yml`](/home/deploy/deckterm_dev/.github/workflows/ci.yml)

Runs on:

- pushes to `main`, `dev`, `feature/**`, `fix/**`, `chore/**`
- PRs to `main` and `dev`

Jobs:

- `unit`
- `smoke-e2e`

### Deploy Main

Workflow: [`.github/workflows/deploy-main.yml`](/home/deploy/deckterm_dev/.github/workflows/deploy-main.yml)

Behavior:

1. verify-and-package
   - install dependencies
   - run unit tests
   - start DeckTerm on `4174`
   - run smoke E2E
   - build release tarball
2. deploy
   - gated by `ENABLE_PROD_DEPLOY=1`
   - downloads artifact
   - copies it over SSH
   - expands to incoming release directory
   - runs deploy script on the server

### Promote Dev To Main

Workflow: [`.github/workflows/promote-dev-to-main.yml`](/home/deploy/deckterm_dev/.github/workflows/promote-dev-to-main.yml)

Behavior:

- creates or updates a promotion PR from `dev` to `main`
- can optionally enable auto-merge

## GitHub Configuration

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

- `ENABLE_PROD_DEPLOY=1`
- `DEPLOY_PORT`
- `DEPLOY_ROOT`
- `PROD_PORT`
- `PROD_CANDIDATE_PORT`
- `PROD_SERVICE`

### Branch protections

Recommended model (`scripts/configure_github_branch_protection.sh` applies it):

- `dev`
  - PR required
  - `unit`, `smoke-e2e` and `isolation-e2e` required
- `main`
  - PR required
  - `unit`, `smoke-e2e` and `isolation-e2e` required
  - one approval required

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

Rollback script: [active release rollback script](/home/deploy/apps/deckterm/prod/current/scripts/rollback_release.sh)

The script checks the target and current schema contracts before it changes a symlink. A
missing or incompatible contract fails without opening live state. It then verifies the
exact rollback release identity; a failed rollback restores and verifies the original
release.

Example:

```bash
DEPLOY_ROOT=/home/deploy/apps/deckterm/prod \
SYSTEMD_SERVICE=deckterm.service \
bash /home/deploy/apps/deckterm/prod/current/scripts/rollback_release.sh
```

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
   people to act before they upgrade the first one.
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
`MANIFEST.sha256` as it is in the archive whose checksum was verified (the planned upgrade command computes it and
passes it); with it, both checks also require the manifest itself to match.

To build an archive locally: `bun run scripts/build-release.ts --commit <commit> --out <empty folder>`.

## Validation Commands

### Local development validation

```bash
bun run test:unit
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

`/api/health` returns a `release` field: the deployed release id (commit SHA) in
production, or `"dev"` for a local checkout. To confirm prod is serving the
expected build without trusting the CI badge:

```bash
curl -s http://127.0.0.1:4173/api/health | grep -o '"release":"[^"]*"'
readlink /home/deploy/apps/deckterm/prod/current   # should end in the same SHA
```

## Known Operational Notes

- Production now deploys cleanly from `main` via GitHub Actions
- `deckterm.service` is the production service name
- browser tests target `4174`
- stale local git checkouts can exist without affecting runtime because production runs from release directories
- **A green `Deploy Main` run now means prod is actually serving the new build.**
  The deploy verifies `/api/health` reports the promoted release id and fails
  (with automatic rollback) otherwise. Before this guarantee was added, a deploy
  could silently roll back while the job stayed green.
- History (2026-05): prod was stuck ~17 days on an old build because `bun run
start` leaked its server child onto the candidate port; that stale process
  answered the candidate health probe, so every deploy "passed" the gate, then
  failed live promotion and rolled back behind a green badge. Fixed by killing
  the candidate process tree, gating on a free candidate port, and verifying the
  served release id. If a deploy ever fails with "Candidate port ... already in
  use", a candidate leaked — `kill` the PID on `PROD_CANDIDATE_PORT` (it is not
  the live server, which is on `PROD_PORT`).

## Recommended Team Workflow

1. Work in `feature/*` or directly on `dev`
2. Validate behavior on `4174`
3. Merge to `dev`
4. Promote `dev` to `main`
5. Let `Deploy Main` verify and deploy automatically

## Security and Multiuser Isolation Model

### Multiuser Permissions

DeckTerm enforces multiuser boundaries at the **application level**:

- Each terminal session (`terminal_sessions`) is owned by a specific user identity resolved via Cloudflare Access (`sub`).
- Attaching to a terminal session requires being its owner. A `terminal.attach` scoped grant counts only on a session that belongs to no person (its recorded owner has no user row); on another person's session it is ignored.
- Writing to a terminal session (sending input) follows the same rule with `terminal.write`.
- The roles `owner` and `admin` see everyone's sessions in Settings, Users and can end one, but cannot open, read or type into another person's session (`docs/plans/2026-12-12-admin-see-and-end-design.md`).

### OS-Level Isolation Disclaimer

> ⚠️ **IMPORTANT SECURITY NOTICE:** DeckTerm's multiuser permissions isolate access within the application layer. However, under the hood, all terminal processes and tmux sessions are executed by the **same Unix user** (e.g. `deploy`) running the Bun/Hono server.
>
> Therefore, DeckTerm **does not provide OS-level containerization or process/file sandbox isolation** between different users' sessions. Any user with interactive shell access (`terminal.write`) can inspect other processes or access files owned by this Unix account. For multi-tenant hosting with strong security boundaries, you must use separate container/VM deployments or different OS-level Unix accounts.
