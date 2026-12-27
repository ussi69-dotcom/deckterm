# DeckTerm

Web terminal workspace with persistent PTY sessions, a floating/tiling window
manager, and desktop and mobile file, git, and task surfaces.

## Structure

```
deckterm/
├── backend/
│   ├── index.ts                 # Loopback-safe process entry point
│   ├── server.ts                # Hono routes, PTYs, WebSocket, auth, lifecycle
│   └── services/                # Foundation state, authz, fs, Trash, transfers
├── web/
│   ├── app.js                   # Window manager and terminal client
│   ├── api-client.js            # Same-origin unsafe-request marker
│   ├── file-explorer.js         # Files, Trash and reversible delete UX
│   ├── settings-*.js            # Actor-scoped settings UI and runtime behavior
│   ├── assets/                  # Generated, self-hosted browser dependencies
│   └── vendor/                  # xterm.js libraries; do not edit
├── scripts/                     # Assets, backup/restore, release and broker tools
├── deploy/                      # Units, needrestart exemption, tunnel and nginx examples
├── ops/systemd/                 # This project's own backup units
└── package.json                 # Runtime, checks and test commands
```

## Stack

- **Runtime:** Bun, exactly the version in `.bun-version` for an install; `Bun.Terminal` is the PTY API.
- **Backend:** Hono, native Bun WebSocket, SQLite state, optional Cloudflare
  Access, and a guarded filesystem executor.
- **Frontend:** Vanilla JS, xterm.js, and locally served pinned assets.

## Commands

```bash
bun install
bun run dev                       # Development server, normally 127.0.0.1:4174
bun run typecheck
bun run build
bun run assets:check
bun run test:unit
bash tests/unit-gate.sh           # The push and unit tests with a home folder of their own
bun run test:e2e:smoke
```

On a machine that also runs DeckTerm from the same account, run unit tests
through `bash tests/unit-gate.sh` (it also takes the arguments of `bun test`):
with your own home folder a test that falls back to the default state folder
would reach the live `~/.deckterm`. The tests expect the Bun of `.bun-version`,
and the script refuses to start on another version: put the pinned Bun first on
`PATH` when the machine's default `bun` is another one. A plain `bun test` and
`bun x tsc` do not check: compare `bun --version` with `.bun-version` first.

Run browser tests only against development on port `4174`, never production on
`4173`. `bun run start` starts the application using its current environment; it
does not itself authorize or perform a production deployment.

## Environments

| Port | Purpose     | Source                                            | Systemd user unit      |
| ---- | ----------- | ------------------------------------------------- | ---------------------- |
| 4173 | Production  | release link `<DEPLOY_ROOT>/prod/current`         | `deckterm.service`     |
| 4174 | Development | a checkout on branch `dev`                        | `deckterm-dev.service` |

Development and production must use separate `DECKTERM_STATE_DIR` values and
tmux sockets.

This project's two servers run a private tmux 3.8 build from `~/opt/tmux-3.8/bin`
of the service account (`scripts/build-tmux.sh`; a systemd drop-in puts it first
on `PATH`); the system `/usr/bin/tmux` there is 3.4 and cannot talk to their
servers. Inspect a DeckTerm socket only with the 3.8 binary, and never
remove the drop-in without stopping that instance's tmux server.

A tmux attach client that exits is a detach: the catalog row ends only when
`sessionLiveness()` proves the tmux session `missing`; otherwise the server
re-attaches (test: `backend/attach-exit-liveness.test.ts`).

## Code map

| Area                           | Location                                  | Role                                                    |
| ------------------------------ | ----------------------------------------- | ------------------------------------------------------- |
| Server startup and routes      | `backend/server.ts`                       | Hono app, PTYs, lifecycle, filesystem and API routes    |
| Browser boundary               | `backend/services/browser-boundary.ts`    | Origin checks, mutation marker and response headers     |
| State ownership                | `backend/services/state-ownership.ts`     | Private-state lock and ownership checks                 |
| Filesystem operations          | `backend/services/fs-executor.ts`         | Legacy/brokered contained file operations               |
| Reversible deletes             | `backend/services/file-trash.ts`          | Actor/root-bound Trash, restore and purge state machine |
| Client terminal/window manager | `web/app.js`                              | Reconnect, tiling and terminal lifecycle                |
| Files and Trash UI             | `web/file-explorer.js`                    | Explorer, undo, restore and permanent-purge actions     |
| Settings                       | `web/settings-*.js`, `web/editor-tabs.js` | Stored preferences and settings surface behavior        |
| Browser dependencies           | `scripts/build-assets.ts`, `web/assets/`  | Pinned local assets and manifest verification           |

## API

The HTTP routes are registered in `createWebApp()` in `backend/server.ts`: health and stats, terminals
(`/api/terminals`), files with a same-root Trash (`/api/browse`, `/api/files/*`), git, tasks, settings and
the operator sessions that run outside DeckTerm (`/api/operators`: a view of one only attaches, and closing
it only detaches). The terminal stream (`/ws/terminals/:id`) is handled in `startWebServer()`.

Unsafe same-origin API calls need `X-DeckTerm-Request: 1`. The browser client
adds it through `web/api-client.js`; keep new client mutations on that path.

## Runtime configuration

The defaults bind `127.0.0.1:4174` and keep state in `~/.deckterm`. The full table, checked against the code, is in `docs/configuration.md`.

Public or proxy publishing, and Cloudflare Access, require explicit
`TRUSTED_ORIGINS`; the server refuses to start without them. Values must be
exact origins with no path. `FILE_TRASH_RETENTION_DAYS` is not operator
configuration: the reviewed implementation retains items for 30 days and
performs bounded expiry cleanup during a later explicit delete.

## Security and filesystem boundaries

- Keep production behind an authenticated internal boundary. Cloudflare Access
  mode requires both a team and audience configuration.
- Do not remove origin checks, the unsafe-request marker, CORS middleware, CSP,
  or WebSocket cleanup. The CSP permits only self-hosted scripts and styles;
  browser dependencies belong in `web/assets/`, not a CDN.
- All filesystem routes must resolve through the scoped executor. `.deckterm-trash`
  is reserved and cannot be browsed, downloaded, uploaded to, renamed into, or
  otherwise addressed through general file APIs.
- `DELETE /api/files` has no permanent fallback: it moves an item to an
  actor/root/mapping-bound directory on the same filesystem. Restore never
  overwrites an existing destination. The Trash is private (`0700`), so a
  second mapped Unix user sharing one writable root is refused rather than
  silently deleting permanently.
- The root helper (launch broker and filesystem helper) is installed by root,
  outside the release, and is a prerequisite for `DECKTERM_OS_ISOLATION=1`. A
  release does not install it: the administrator runs the root step with
  `--isolation` again for each new release (`docs/install-dedicated-server.md`,
  section 7). Do not claim brokered features until the matching helper is
  installed.

## Deployment and operations

- A push to `main` is expected to use `.github/workflows/deploy-main.yml`.
  Verify the `Deploy Main` conclusion before saying production changed.
- Do not manually deploy production unless explicitly requested. A requested
  manual deploy must use `DEPLOY_ROOT=<DEPLOY_ROOT>/prod`, where `<DEPLOY_ROOT>`
  is the deploy job's repository variable (`deploy/README.md`).
- A deployment using this release driver takes its production backup, restore,
  preflight and schema checks from the active reviewed release; the incoming
  tree is only `SOURCE_DIR`. The first rollout of this driver trust boundary
  needs the separate reviewed bootstrap described in
  [docs/upgrade-and-backup-runbook.md](docs/upgrade-and-backup-runbook.md).
- Backup timer templates are provided but are not installed by deployment
  (the installer installs `deploy/systemd/deckterm-backup.*` with
  `--with-backup`). Enable or change production timers, off-host copies, or
  host privileges only under their own authorized operation.

## Anti-patterns

- Do not use Node PTY libraries; use `Bun.Terminal`.
- Do not edit `web/vendor/`.
- Do not hard-code deployment paths in runtime code; use configuration.
- Do not bypass rate limits, filesystem containment, state ownership, or
  release preflight checks to make a test pass.
- Do not write an unfixed security weakness, the owner's own words or the
  company's plans into this public repository: not into a file, a commit
  message, a pull request, an issue or the changelog. A finding is described
  in the same push as its fix; session state lives outside the repository.
