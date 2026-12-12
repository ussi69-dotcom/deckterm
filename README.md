<p align="center"><img src="docs/brand/deckterm-mark.svg" width="72" height="72" alt="DeckTerm mark"></p>

# DeckTerm

DeckTerm is a browser-based terminal workspace for long-running remote development sessions.

[![Tests on dev](https://img.shields.io/github/actions/workflow/status/ussi69-dotcom/deckterm/ci.yml?branch=dev&event=push&label=tests%20%28dev%29)](https://github.com/ussi69-dotcom/deckterm/actions/workflows/ci.yml?query=branch%3Adev+event%3Apush)
[![Latest production deployment](https://img.shields.io/github/deployments/ussi69-dotcom/deckterm/production?label=production%20deployment)](https://github.com/ussi69-dotcom/deckterm/actions/workflows/deploy-main.yml)

Tests show the latest CI run triggered by a push to `dev`. Deployment shows the latest
recorded attempt for the `production` environment; open the badges for commit, date,
and logs. These cached statuses describe recorded checks; live service health is
verified separately through `/api/health`.

It combines persistent tmux-backed shells, workspace tabs, split tiles, mobile-first controls, file and git tooling, and agent-aware status signals into one interface. The product direction is inspired by Ghostty's calm terminal UX, Termux-style mobile ergonomics, VS Code-style workspace affordances, and the practical needs of Codex and Claude-driven server workflows.

## What It Does

- Persistent tmux-backed terminal sessions that survive browser reconnects and service restarts
- Workspace tabs with split terminals, drag-to-merge behavior, linked views, and cwd-based color signals
- Mobile-friendly terminal controls with extra keys, viewport-aware focus recovery, and image/text clipboard handling
- Workspace-aware file explorer for browse, upload, download, mkdir, rename, and reversible delete inside allowed roots
- Built-in git panel and git APIs for status, diff, stage, unstage, commit, branch, checkout, log, and show
- Agent-aware workspace badges such as `Codex` and `Codex Responding`
- Supervised Task Runner for Codex/Claude task workspaces, check runs, judge prompts, and optional git worktrees
- Release-based production deployment from `main` with CI verification, private-state preflight, and atomic rollout

## Product Snapshot

DeckTerm today is optimized for one practical job: keep remote coding sessions usable from desktop and mobile without losing context.

Current product pillars:

1. Session continuity
2. Workspace management
3. Mobile usability
4. File and git operations close to the terminal
5. Safe promotion from `dev` to `main`

For the full current-state description, see [docs/product-guide.md](docs/product-guide.md).
For rollout and CI/CD details, see [deploy/README.md](deploy/README.md) and [docs/operations-guide.md](docs/operations-guide.md).

## Runtime Model

Two separate environments are used on the server:

| Port   | Role        | Source                                                          | Service                |
| ------ | ----------- | --------------------------------------------------------------- | ---------------------- |
| `4174` | Development | [`/home/deploy/deckterm_dev`](/home/deploy/deckterm_dev)        | `deckterm-dev.service` |
| `4173` | Production  | release symlink under `/home/deploy/apps/deckterm/prod/current` | `deckterm.service`     |

Important:

- Development work happens in [`/home/deploy/deckterm_dev`](/home/deploy/deckterm_dev) on branch `dev`
- Production no longer runs directly from a live git checkout
- `main` deploys through GitHub Actions into release directories

## Quick Start

```bash
git clone https://github.com/ussi69-dotcom/deckterm.git
cd deckterm
bun install
bun run dev
```

By default the backend starts on `4174` unless `PORT` overrides it.

For a dedicated server install with Cloudflare Access, Cloudflare Tunnel,
nginx, systemd, and firewall guidance, see
[docs/install-dedicated-server.md](docs/install-dedicated-server.md).

## Core Features

### Terminal and workspace UX

- Up to 10 concurrent terminals by default
- New workspace tabs and split terminals inside a workspace
- Drag one workspace tab onto another to merge them
- Command palette for workspace switching, reopening recent workspaces, directory jumps, cwd reveal in Files, and branch checkout via `Ctrl+Shift+P`
- Desktop uses a compact top bar with primary actions for Files, Git, Palette, and More
- Mobile uses a bottom action bar for Files, Git, Paste, and More
- More opens overflow actions for secondary utilities like Clipboard, Extra Keys, Wrap, Fullscreen, Fonts, and Help
- Setup runs the deployment doctor, profile wizard, remediation rows, and config snippets for dedicated installs
- Tasks opens a supervised Agent Runner surface for creating task workspaces, running checks, and launching worker/judge terminals
- Desktop Files opens as a persistent right-side explorer while mobile Files opens as an overlay
- Command palette stays focused on jump-layer and advanced commands rather than basic visible navigation
- Search, font scaling, fullscreen, line wrap toggle, reconnect lifecycle overlay, and actor-scoped settings
- Linked view for tmux-backed sessions

### Mobile workflow

- Extra keys bar with modifiers, arrows, navigation keys, and F-keys
- Focus recovery when switching back to the active terminal, including viewport changes
- Keyboard and touch surfaces keep a visible opener for Escape, close, and focus return
- Clipboard image upload and touch paste fallback
- Layout fixes for narrow screens, virtual keyboards, and viewport shifts

### Clipboard and files

- OSC52 clipboard capture
- Clipboard history panel
- Large-paste warning flow
- File explorer under allowed filesystem roots with per-workspace path memory
- Delete moves a file or directory to an actor- and root-bound Trash on the same filesystem.
  The Files surface offers Undo/restore; a permanent purge needs its own confirmation.
  Restore refuses to overwrite an existing path, and expired items are cleaned up only as a
  bounded follow-up to a later delete.

Trash needs a private `.deckterm-trash` directory in each allowed root. It is deliberately
owned `0700`: two different mapped Unix users sharing one writable root cannot share that
Trash, so the later user receives an unavailable error and the source remains unchanged.
DeckTerm never falls back to permanent deletion in that case.

### Git workflow

- Git status, diff, stage, unstage, commit, branch listing, checkout, log, and show
- Git panel intended for lightweight terminal-adjacent operations, including mobile use

### Agent-aware signals

- Workspace tabs detect running processes
- Codex and Claude sessions can surface `Codex` / `Codex Responding` style labels
- Port and worktree hints are also surfaced in workspace metadata
- Running operator sessions (long-lived Claude Code sessions started with `operator-tmux` outside DeckTerm) appear in the Agents panel with an "operator" badge; a click opens an attached view, and closing it only detaches ([design](docs/plans/2026-11-14-operator-sessions-panel-design.md))

### Agent tool telemetry (opt-in)

Each terminal can carry a small, display-only ring buffer (last 50) of recent
agent tool activity, shown in the workspace tab's tooltip alongside the
existing agent/running/port/worktree signals — for example `Bash · ls -la`.
This is opt-in: nothing is captured unless you wire up the emitter script as
a Claude Code hook.

Add a `PreToolUse` hook in your Claude Code `settings.json` that pipes the
hook payload into `scripts/deckterm-agent-hook.sh`:

```json
{
  "hooks": {
    "PreToolUse": [
      {
        "matcher": "*",
        "hooks": [
          {
            "type": "command",
            "command": "/path/to/deckterm/scripts/deckterm-agent-hook.sh"
          }
        ]
      }
    ]
  }
}
```

The script writes a terminal OSC marker (`\033]9;9;deckterm;tool;...\007`)
to `/dev/tty` and always exits 0, so it never blocks the tool call. It only
works when the session is attached to a controlling terminal — that means
the **tmux terminal backend** (`TMUX_BACKEND=1`, the deployed default). The
raw backend has no controlling tty, so the marker is silently dropped there.

## Security and Access

DeckTerm supports Cloudflare Access JWT validation, company sign-in with Microsoft Entra ID (`DECKTERM_OIDC_REQUIRED=1`, see [docs/install-dedicated-server.md](docs/install-dedicated-server.md) section 8), and trusted origins. Production should be treated as a protected internal tool, not a public terminal exposed directly to the internet. The default bind address is loopback; public or proxy modes require exact `TRUSTED_ORIGINS` entries and Cloudflare Access requires both its team and audience settings.

Relevant variables include:

- `CF_ACCESS_REQUIRED`
- `CF_ACCESS_TEAM_NAME`
- `CF_ACCESS_AUD`
- `TRUSTED_ORIGINS`
- `ALLOWED_FILE_ROOTS`

Every unsafe browser API request carries `X-DeckTerm-Request: 1`, added by the local client.
The server applies an origin boundary, CORS, and a self-hosted-assets CSP; do not add a CDN
script or replace the client marker with an ad-hoc fetch wrapper.

## Configuration

Common runtime variables:

| Variable                              | Default                      | Purpose                                                                                                                                                                                                 |
| ------------------------------------- | ---------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `PORT`                                | `4174`                       | HTTP server port                                                                                                                                                                                        |
| `HOST`                                | `127.0.0.1`                  | Bind address; use an explicit trusted-origin configuration before a public or proxy bind                                                                                                                |
| `OPENCODE_WEB_DEBUG`                  | `0`                          | Debug logging                                                                                                                                                                                           |
| `OPENCODE_WEB_MAX_TERMINALS`          | `10`                         | Global terminal cap                                                                                                                                                                                     |
| `MAX_TERMINALS_PER_USER`              | `10`                         | Per-user cap                                                                                                                                                                                            |
| `TERMINAL_IDLE_TIMEOUT_MS`            | `0` (disabled)               | Reap an **attached** terminal after this many ms with no input and no output. `0` = never |
| `DECKTERM_ORPHAN_TTL_HOURS`           | `0` (disabled)               | Reap a **detached** terminal after this many hours with no input and no output. `0` = never |
| `DECKTERM_TAB_CLOSE_GRACE_MS`         | `900000`                     | Restore window after closing a tab with the X, before the session ends                                                                                                                                                                                   |
| `SCROLLBACK_MAX_LINES`                | `2000`                       | Reconnect replay line budget                                                                                                                                                                            |
| `SCROLLBACK_MAX_BYTES`                | `1048576`                    | Reconnect replay byte budget                                                                                                                                                                            |
| `AGENT_RESPONDING_IDLE_MS`            | `700`                        | Response-to-idle decay for agent badges                                                                                                                                                                 |
| `ALLOWED_FILE_ROOTS`                  | `$HOME`                      | Allowed browse/upload/git roots                                                                                                                                                                         |
| `TMUX_BACKEND`                        | `1` in deployed environments | Persistent tmux sessions                                                                                                                                                                                |
| `DECKTERM_STATE_DIR`                  | `$HOME/.deckterm`            | Task Runner metadata, control files, and worktree root                                                                                                                                                  |
| `DECKTERM_TASK_MAX_ROUNDS`            | `5`                          | Cap for supervised worker/judge rounds (enforced by the task runner)                                                                                                                                    |
| `DECKTERM_TASK_PROVIDERS`             | `codex,claude`               | Provider allow-list for task workflows (enforced by the task runner)                                                                                                                                    |
| `DECKTERM_PUBLISH_MODE`               | `local`                      | Publish profile: `local`, `cloudflare-access` (server validates the Access JWT; `cloudflare` is its older name), `cloudflare-tunnel` (edge-authenticated tunnel, single-tenant), `nginx`, or `direct`. Any other value refuses to start. Outside development a server also needs a sign-in source, or it refuses to start: `CF_ACCESS_REQUIRED=1` with team and audience (any mode), `cloudflare-tunnel`, or `DECKTERM_OIDC_REQUIRED=1` (company sign-in, usually with `nginx`); `local`, `nginx` and `direct` alone sign nobody in. Start-up lists every configuration problem at once |
| `CF_ACCESS_REQUIRED`                  | `0`                          | Require Cloudflare Access JWTs                                                                                                                                                                          |
| `CF_ACCESS_TEAM_NAME`                 | empty                        | Cloudflare Access team name                                                                                                                                                                             |
| `CF_ACCESS_AUD`                       | empty                        | Cloudflare Access application audience tag                                                                                                                                                              |
| `TRUSTED_ORIGINS`                     | empty                        | Comma-separated allowed browser origins                                                                                                                                                                 |
| `DECKTERM_OIDC_REQUIRED`              | unset                        | `1` switches on company sign-in with Microsoft Entra ID; set up as `docs/install-dedicated-server.md` section 8 describes |
| `DECKTERM_OIDC_TENANT_ID`, `DECKTERM_OIDC_CLIENT_ID`, `DECKTERM_OIDC_ISSUER`, `DECKTERM_OIDC_REDIRECT_URI` | empty | Company sign-in: the directory, the app registration, the issuer address and the callback address (section 8.4 of the install guide) |
| `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE` | empty | Company sign-in: paths of the private key (mode 600) and of the certificate uploaded to Entra (section 8.3) |
| `DECKTERM_SESSION_IDLE_MINUTES`       | `120`                        | Company sign-in: a sign-in ends after this many minutes without real use (section 8.8) |
| `DECKTERM_SESSION_MAX_HOURS`          | `12`                         | Company sign-in: every sign-in ends after this many hours (section 8.8) |
| `DECKTERM_OIDC_PROFILE`, `DECKTERM_OIDC_DEV_ALLOW_HTTP` | `entra`, unset | Company sign-in: the only profile is `entra`; plain http only for the development issuer (section 8.11) |
| `DECKTERM_DOCTOR_ENV`                 | `.env`                       | Env file used by the Setup doctor endpoint                                                                                                                                                              |
| `DECKTERM_DOCTOR_SCRIPT`              | `scripts/doctor.sh`          | Fixed local doctor script used by Setup                                                                                                                                                                 |
| `DECKTERM_OS_ISOLATION`               | `0`                          | Multiuser enablement gate: startup refuses (fail-closed) on unreviewed legacy wildcard grants/admins or no owner when `1`; runs PTY/files/git as the mapped unix user via the broker (B2/B4), or denies |
| `DECKTERM_MIN_UID`                    | `1000`                       | Floor for a mappable unix uid; accounts below it (system accounts) are never mappable                                                                                                                   |
| `DECKTERM_OS_USERS_GROUP`             | `deckterm-users`             | Required opt-in group — a unix account must be a member to be mappable                                                                                                                                  |
| `DECKTERM_ISOLATION_PER_UID_CAP`      | `8`                          | Max concurrent brokered fs/git/search ops per mapped uid (over the cap → `429`); isolation mode only                                                                                                    |
| `DECKTERM_ISOLATION_GLOBAL_CAP`       | `64`                         | Max concurrent brokered fs/git/search ops across all users (over the cap → `429`); isolation mode only                                                                                                  |
| `DECKTERM_EVENT_RETENTION_DAYS`       | `30`                         | TTL for `terminal_events` rows; daily prune (B6)                                                                                                                                                        |
| `DECKTERM_SESSION_RETENTION_DAYS`     | `30`                         | TTL for `ended` terminal session rows; daily prune (B6)                                                                                                                                                 |
| `DECKTERM_STATE_EVENT_RETENTION_DAYS` | `2`                          | Short TTL for `state`-kind events (replay-only metadata; applies to live sessions too)                                                                                                                  |
| `DECKTERM_RETENTION_DISABLED`         | unset                        | `1` turns the B6 retention scheduler off entirely                                                                                                                                                       |
| `DECKTERM_TERMINAL_LIST_ENDED_LIMIT`  | `10`                         | Max ended sessions returned by `GET /api/terminals` (DB retention unaffected; `0` = active only)                                                                                                        |
| `DECKTERM_BACKUP_KEEP`                | `7`                          | Backup sets kept by `scripts/backup-state.sh`                                                                                                                                                           |
| `TERMINAL_RATE_LIMIT_PER_USER_MAX`    | rate-limit max (`40`)        | Per-user terminal-create budget per window (B7)                                                                                                                                                         |
| `TERMINAL_RATE_LIMIT_GLOBAL_MAX`      | `4×` per-user                | Global backstop terminal-create budget per window (B7)                                                                                                                                                  |
| `DECKTERM_OPERATOR_TMUX_DIR`          | `/tmp/tmux-<uid>`            | Folder of the operator tmux sockets (`op-<name>`) listed in the Agents panel                                                                                                                            |
| `DECKTERM_OPERATOR_TMUX_BIN`          | `/usr/bin/tmux`              | tmux binary the operator servers run (system tmux)                                                                                                                                                      |

Legacy compatibility note:

- The OpenCode proxy routes were removed in June 2026 (OpenCode is not part of the DeckTerm workflow). The `OPENCODE_WEB_*` env var names remain for deployment compatibility: they configure DeckTerm itself (debug logging, terminal caps, rate limits), not OpenCode.

## Development Workflow

Branch model:

- `feature/*` for scoped work
- `dev` as integration branch
- `main` as production branch

Promotion model:

1. Build on `feature/*` or directly on `dev`
2. Validate on `4174`
3. Promote to `main`
4. Let `Deploy Main` verify, package, and atomically deploy production

The repository's release driver takes its backup, restore, preflight, and schema judgment
tools from the active reviewed release. Its first adoption on an older installation is a
separate reviewed bootstrap, because that older release does not yet contain the driver.
See [docs/upgrade-and-backup-runbook.md](docs/upgrade-and-backup-runbook.md). The root-owned
filesystem helper is also a separate host upgrade prerequisite only when
`DECKTERM_OS_ISOLATION=1`; it is not installed by a normal application release.
This describes the repository release flow, not the state of an installed production host.

## Testing

```bash
bun run test:unit
bun run test:e2e:smoke
bun run test:e2e:workspace
bun run test:e2e
```

Project rule: browser tests target the dev environment on `4174`.

## Docs

- Product guide: [docs/product-guide.md](docs/product-guide.md)
- Operations and CI/CD: [docs/operations-guide.md](docs/operations-guide.md)
- Install on a dedicated server, including company sign-in with Microsoft Entra ID: [docs/install-dedicated-server.md](docs/install-dedicated-server.md)
- Deploy layout and rollback: [deploy/README.md](deploy/README.md)

## Tech Stack

- Runtime: Bun
- Backend: Hono + Bun WebSocket + Bun.Terminal
- Frontend: Vanilla JS + xterm.js
- Persistence: tmux
- Auth: optional Cloudflare Access JWT validation
- Browser assets: pinned local Lucide, diff2html, JetBrains Mono, and Nerd Font inputs

## License

MIT: see [LICENSE](./LICENSE).
