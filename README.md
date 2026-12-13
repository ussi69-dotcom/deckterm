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
- One-command install on a Linux server, versioned releases, and checked upgrade and rollback commands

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

## Quick Start

```bash
git clone https://github.com/ussi69-dotcom/deckterm.git
cd deckterm
bun install
bun run dev
```

By default the backend starts on `4174` unless `PORT` overrides it.

To install DeckTerm on a server of your own with one command
(`scripts/install.sh`), see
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
- Search, font scaling, fullscreen, line wrap toggle, reconnect lifecycle overlay, and per-person settings (saved commands and recent folders included)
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

Without per-user isolation (`DECKTERM_OS_ISOLATION=1`) every shell runs as the one
account DeckTerm runs under, so DeckTerm adds no second person unless a trusted
team is declared (`DECKTERM_TRUSTED_TEAM=1`). What isolation does and does not
protect: [docs/security-model.md](docs/security-model.md). The settings are listed
under Configuration below.

Every unsafe browser API request carries `X-DeckTerm-Request: 1`, added by the local client.
The server applies an origin boundary, CORS, and a self-hosted-assets CSP; do not add a CDN
script or replace the client marker with an ad-hoc fetch wrapper.

## Configuration

DeckTerm reads its settings from the environment; an installed server keeps them
in its settings file (`docs/install-dedicated-server.md`, section 2), and
`.env.example` is a commented example. The defaults below are the code's own,
used when a variable is unset; where the installer writes another value, the
table says so. Start-up checks every number and switch against its bounds and
refuses a value it cannot read with one line naming the setting and the accepted
form; switches take only `1` or `0`. The bounds are in
`docs/operations-guide.md` ("Checked settings").

### Server and terminals

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `4174` | HTTP port. The installer picks the first free port from 4173. |
| `HOST` | `127.0.0.1` | Bind address. Any address that is not loopback needs `TRUSTED_ORIGINS`. |
| `DECKTERM_STATE_DIR` | `~/.deckterm` of the service account | The state folder: database, setup token file, `runtime.json`, tmux sockets and transcripts, backups, task workspaces. |
| `ALLOWED_FILE_ROOTS` | the service account's home folder | Folders, separated by commas, that the Files, Git and search panels may use. |
| `DECKTERM_ALLOW_ROOT_FILESYSTEM` | unset | `1` allows `/` itself in `ALLOWED_FILE_ROOTS`; otherwise it is refused. |
| `TMUX_BACKEND` | unset (off) | `1` keeps every terminal in tmux, so sessions survive reconnects and restarts. The installer sets `1`. |
| `TMUX_SESSION_NAMESPACE` | `p<PORT>` | Name part of DeckTerm's tmux socket and sessions; two instances must differ. |
| `TMUX_REQUIRE_EXTERNAL_SERVER` | unset | `1`: never start the tmux server from the service; it must come from the optional tmux unit (`deploy/README.md`). |
| `OPENCODE_WEB_MAX_TERMINALS` | `40` | Terminals on the whole server, for everyone together. |
| `MAX_TERMINALS_PER_USER` | `10` | Terminals per person; never more than `OPENCODE_WEB_MAX_TERMINALS` (a higher value starts with a warning and the server-wide value applies). |
| `OPENCODE_WEB_TERMINAL_RATE_LIMIT_WINDOW_MS` | `60000` | Window of the terminal-create rate limit. |
| `TERMINAL_RATE_LIMIT_PER_USER_MAX` | `OPENCODE_WEB_TERMINAL_RATE_LIMIT_MAX_REQUESTS`, which defaults to `40` | Terminal creates per person per window. |
| `TERMINAL_RATE_LIMIT_GLOBAL_MAX` | 4 × the per-person value | Terminal creates on the whole server per window. |
| `TERMINAL_IDLE_TIMEOUT_MS` | unset (never) | End an attached terminal after this many milliseconds with no input and no output. `0` or empty: never. |
| `DECKTERM_ORPHAN_TTL_HOURS` | unset (never) | End a detached terminal after this many hours with no input and no output. `0` or empty: never. |
| `DECKTERM_TAB_CLOSE_GRACE_MS` | `900000` | How long a tab closed with its X can be restored before its session ends (at least 10000 outside development). |
| `SCROLLBACK_MAX_LINES` | `2000` | Lines replayed on reconnect. |
| `SCROLLBACK_MAX_BYTES` | `1048576` | Bytes replayed on reconnect. |
| `AGENT_RESPONDING_IDLE_MS` | `700` | Quiet time after which an agent badge stops showing "responding". |
| `CLAUDE_AGENT_RESPONDING_IDLE_MS` | the larger of `AGENT_RESPONDING_IDLE_MS` and `3000` | The same for Claude. |
| `DECKTERM_TERMINAL_LIST_ENDED_LIMIT` | `10` | Ended sessions listed in the sessions drawer (`0`: active ones only). Retention is unaffected. |
| `DECKTERM_TASK_MAX_ROUNDS` | `5` | Worker and judge rounds of a task. |
| `DECKTERM_TASK_PROVIDERS` | `codex,claude` | Agents tasks may use. |
| `DECKTERM_OPERATOR_TMUX_DIR` | `/tmp/tmux-<uid>` | Folder of the operator tmux sockets listed in the Agents panel. |
| `DECKTERM_OPERATOR_TMUX_BIN` | `/usr/bin/tmux` | tmux program of the operator sessions. |
| `OPENCODE_WEB_DEBUG` | unset | `1` turns debug logging on (traffic and lifecycle detail). Failures print as one error line each without it. |
| `DECKTERM_SHUTDOWN_GRACE_MS` | `5000` | On a stop, how long DeckTerm waits for requests and database writes in flight before it exits (0 to 60000; keep it below the unit's `TimeoutStopSec`). tmux sessions are never ended by a stop. |
| `DECKTERM_PIPE_LOG_MAX_MB` | `16` | Disk space, in MiB, one tmux terminal's pipe log (the copy of its output DeckTerm reads for markers and notifications) may use before what the server has already read is freed. Not used with per-user isolation on: there the root helper's copy program keeps each log at about 16 MiB, a fixed value. |
| `DECKTERM_HEALTH_MIN_FREE_MB` | `512` | Free space in the state folder, in MiB, below which the health check reports a warning (`0`: no floor). A warning keeps `/api/health` at 200. |
| `DECKTERM_RELEASE` | the release folder's `RELEASE_ID` file, else `dev` | Release identity that `/api/health` reports. |

### Sign-in and browser boundary

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_PUBLISH_MODE` | empty, the same as `local` | How DeckTerm is reached: `local`, `cloudflare-access` (DeckTerm checks the Cloudflare Access token; `cloudflare` is its older name), `cloudflare-tunnel` (trusts the tunnel's e-mail header; one person only, loopback bind), `nginx` or `direct`. Any other value refuses to start. Outside development a server also needs a sign-in source, or it refuses to start: `CF_ACCESS_REQUIRED=1` with team and audience (any mode), `cloudflare-tunnel`, or `DECKTERM_OIDC_REQUIRED=1`; `local`, `nginx` and `direct` alone sign nobody in. The installer writes `cloudflare-access` (or, for one person, `cloudflare-tunnel`). Start-up lists every configuration problem at once. |
| `CF_ACCESS_REQUIRED` | unset (off) | `1`: every request needs a valid Cloudflare Access token. |
| `CF_ACCESS_TEAM_NAME`, `CF_ACCESS_AUD` | empty | The Zero Trust team name and the Access application's audience tag; required with `CF_ACCESS_REQUIRED=1`. |
| `TRUSTED_ORIGINS` | empty | Exact browser origins, separated by commas, without a path. Required unless the server is local on a loopback address. |
| `DECKTERM_DANGEROUSLY_TRUST_PROXY_HEADERS` | unset | `1` lets `cloudflare-tunnel` bind an address that is not loopback. |
| `DECKTERM_BOOTSTRAP_ADMIN_EMAIL` | unset | The account that finishes setup with one click instead of the setup token (Cloudflare Access only; the installer's `--owner-email`). |
| `DECKTERM_BOOTSTRAP_TOKEN_TTL_MS` | `3600000` (one hour) | How long a setup token is valid. |
| `DECKTERM_OIDC_REQUIRED` | unset | `1` switches on company sign-in with Microsoft Entra ID (`docs/install-dedicated-server.md`, section 8). |
| `DECKTERM_OIDC_TENANT_ID`, `DECKTERM_OIDC_CLIENT_ID`, `DECKTERM_OIDC_ISSUER`, `DECKTERM_OIDC_REDIRECT_URI` | empty | Company sign-in: the directory, the app registration, the issuer address and the callback address (section 8.4 of the install guide). |
| `DECKTERM_OIDC_CLIENT_KEY_FILE`, `DECKTERM_OIDC_CLIENT_CERT_FILE` | empty | Company sign-in: paths of the private key (mode 600) and of the certificate uploaded to Entra (section 8.3). |
| `DECKTERM_SESSION_IDLE_MINUTES` | `120` | Company sign-in: a sign-in ends after this many minutes without real use (at least 5). |
| `DECKTERM_SESSION_MAX_HOURS` | `12` | Company sign-in: every sign-in ends after this many hours (1 to 168). |
| `DECKTERM_OIDC_PROFILE` | `entra` | The only profile in this version. |
| `DECKTERM_OIDC_DEV_ALLOW_HTTP` | unset | Plain http only for the development issuer (section 8.11). |
| `DECKTERM_RUNTIME_ENV` | unset | `development` marks a development instance (no sign-in needed). Never on a real server. |
| `DECKTERM_LEGACY_NO_BOOTSTRAP` | unset | `1` switches database authorization off in development, CI and tests only; elsewhere it is ignored with a warning. |

### Per-user isolation and the team guard

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_OS_ISOLATION` | unset (off) | `1`: each person's terminals, files, git and search run as their own Unix account through the root helper, or are refused. Start-up refuses without an owner, with unreviewed admins or wildcard grants, together with `DECKTERM_LEGACY_NO_BOOTSTRAP`, under no-new-privileges, or when the root helper is missing or speaks the wrong protocol (`docs/security-model.md`, section 9). |
| `DECKTERM_TRUSTED_TEAM` | unset | The trusted-team declaration: `1` lets the owner and admins add people, grant to them or re-enable them while isolation is off, accepting that all of them act as the service account. Each start with it writes an audit row. |
| `DECKTERM_MIN_UID` | `1000` | Lowest user id a person's Unix account may have. |
| `DECKTERM_OS_USERS_GROUP` | `deckterm-users` | Group a Unix account must be in to be linked. |
| `DECKTERM_PRIVILEGED_GIDS` | empty | More group ids, separated by commas, that make an account unlinkable (besides root's group, `sudo`, `wheel` and `admin`). |
| `DECKTERM_ISOLATION_PER_UID_CAP` | `8` | File, git and search operations at once per person under isolation (more answer `429`). |
| `DECKTERM_ISOLATION_GLOBAL_CAP` | `64` | The same for the whole server. |
| `DECKTERM_CAPTURE_ROOT` | `/var/lib/deckterm/capture` | Where the root helper keeps terminal output under isolation. |

### Retention, backups, the Setup doctor and push

| Variable | Default | Meaning |
|---|---|---|
| `DECKTERM_EVENT_RETENTION_DAYS` | `30` | Days terminal events are kept. |
| `DECKTERM_SESSION_RETENTION_DAYS` | `30` | Days ended session rows are kept. |
| `DECKTERM_STATE_EVENT_RETENTION_DAYS` | `2` | Days replay-only state events are kept, also for live sessions. |
| `DECKTERM_RETENTION_DISABLED` | unset | `1` turns the retention job off. |
| `DECKTERM_BACKUP_KEEP` | `7` | Backup sets kept by `scripts/backup-state.sh`. |
| `DECKTERM_DOCTOR_ENV` | the running unit's first `EnvironmentFile=`, else `.env` in the working folder | Settings file the Setup doctor reads. |
| `DECKTERM_DOCTOR_SCRIPT` | `scripts/doctor.sh` | Command-line doctor the Setup panel runs. |
| `DECKTERM_VAPID_PUBLIC_KEY`, `DECKTERM_VAPID_PRIVATE_KEY`, `DECKTERM_VAPID_SUBJECT` | unset | Key pair and contact for background push notifications (`docs/operations-guide.md`). |

Legacy compatibility note:

- The OpenCode proxy routes were removed in June 2026 (OpenCode is not part of the DeckTerm workflow). The `OPENCODE_WEB_*` env var names remain for deployment compatibility: they configure DeckTerm itself (debug logging, terminal caps, rate limits), not OpenCode.

## Development Workflow

Branch model:

- `feature/*` for scoped work
- `dev` as integration branch
- `main` as production branch

Promotion model:

1. Build on `feature/*` or directly on `dev`
2. Check it on a development instance (port 4174 by default)
3. Promote to `main`
4. `Deploy Main` verifies, packages and deploys this project's own production
   server (`deploy/README.md`, "This project's own delivery path")

A server you install yourself does not use `Deploy Main`: it is installed with
`scripts/install.sh` and moves to a new release with `scripts/upgrade.sh`
(`docs/install-dedicated-server.md`). With per-user isolation, the root helper
is installed outside the release: run the root step with `--isolation` again for
each new release (section 7 of that guide).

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
- Sign-in: Cloudflare Access token validation, or company sign-in with Microsoft Entra ID
- Browser assets: pinned local Lucide, diff2html, JetBrains Mono, and Nerd Font inputs

## License

MIT: see [LICENSE](./LICENSE).
