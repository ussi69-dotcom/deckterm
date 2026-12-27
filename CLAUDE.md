# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What DeckTerm Is

Browser-based terminal workspace for long-running remote dev sessions: persistent tmux-backed shells, a floating/tiling window manager, mobile-first controls, a file explorer + git panel scoped to allowed roots, agent-aware status badges, and a supervised task runner. It is a powerful host-shell/filesystem tool, so most recent work is **security foundation** (below), not new terminal features.

**Stack:** Bun runtime (needs `Bun.Terminal` PTY API) · Hono (routing/CORS) + native Bun WebSocket backend · vanilla JS + xterm.js frontend · `bun:sqlite` for foundation state · tmux for session persistence. Only runtime deps: `hono`, `@hono/cloudflare-access`, `oauth4webapi` (company sign-in), `web-push`.

## Environment & Critical Rules

- **Dev** (all work happens here): `/home/deploy/deckterm_dev`, branch `dev`, port **4174**, service `deckterm-dev.service` (user systemd). The unit sets `DECKTERM_STATE_DIR=~/.deckterm-dev` and `DECKTERM_LEGACY_NO_BOOTSTRAP=1` — dev foundation state is isolated from prod's `~/.deckterm`.
- **Prod:** port 4173, release symlink under `/home/deploy/apps/deckterm/prod/current`, service `deckterm.service`, state dir `~/.deckterm`.
- **ALL tests run against 4174, never 4173.** Playwright `baseURL` / `PW_BASE_URL` = `http://localhost:4174`. Backend default port is 4174 (`backend/index.ts`).
- Prod no longer runs from a live checkout — `main` deploys via GitHub Actions (`.github/workflows/deploy-main.yml`). After "push to main", verify the `Deploy Main` workflow succeeded before claiming prod is updated. Don't manually deploy prod unless explicitly asked.

```bash
systemctl --user restart deckterm-dev.service   # restart · journalctl --user -u deckterm-dev.service -f for logs
curl http://localhost:4174/api/health
```

## Commands

```bash
bun install
bun run dev                                          # DECKTERM_RUNTIME_ENV=development, serves on 4174
bun run test:unit                                    # Bun test runner — the canonical correctness gate
bun test ./backend/foundation-c1.test.ts -t "name"   # single file / single test
bash tests/unit-gate.sh                              # test:push, then test:unit (the two test commands of CI) with a home folder of their own and a clean environment
bash tests/unit-gate.sh ./backend/x.test.ts -t "name" # one file or one test that way
bun run test:e2e:smoke                               # Playwright; bun run test:e2e for full suite, test:all for both
cd tests && PW_BASE_URL=http://localhost:4174 npx playwright test some.spec.ts
```

- `bun x tsc --noEmit` is **green and a hard CI gate** — keep it green. It reads `backend/` only; `bun run typecheck:scripts` type-checks `scripts/` with the same strictness and is a second CI gate.
- **Where DeckTerm also runs from the same account (the dev host does), run tests through `bash tests/unit-gate.sh`, never with your own home folder.** A test that falls back to "the default state folder" would otherwise reach the live `~/.deckterm`. What the script gives the tests, and why, is in its header and in `docs/development.md` ("Unit tests where DeckTerm also runs"); CI runs `bun run test:unit` directly. Tests that copy files from the checkout must set the copies' modes themselves (a checkout made under umask 002 has group-writable files).
- `test:unit` lists every unit-test file explicitly. New `*.test.ts`/`*.test.js` must be added to that script in `package.json` or CI skips it. Foundation-bearing API tests (`foundation-c2`, `foundation-bootstrap`, `foundation-tunnel`) run as **separate chained `bun test` invocations** in that script because of the foundation-state singleton — keep that structure when adding similar tests.
- **A change under `web/` also runs `./scripts/build-assets.test.ts`** (through `bash tests/unit-gate.sh ./scripts/build-assets.test.ts`). Its icon guard fails when a quoted or backticked word in the page's code is also a Lucide icon name that the page does not ask for; such a plain word goes into `NOT_ICON_WORDS` in `scripts/lucide-subset.ts` with its reason.

## Architecture

**Backend (`backend/`)**

- `index.ts` — thin entry, calls `startWebServer(host, port)`.
- `server.ts` — **over 20k lines, the entire HTTP/WS surface.** Seams: `createWebApp()` (Hono routes), `startWebServer()` (`Bun.serve` + WS handlers), `reconcileSessionsOnStartup()`. All terminal/file/git/task/onboarding routes live here.
- `task-runner.ts` — supervised Codex/Claude task workspaces (worker/judge terminals, checks, optional git worktrees). Every status change goes through the table in `task-status.ts`.
- `telemetry.ts` — agent output-phase classification, tmux state, shell-integration parsing, worktree detection (powers agent badges).
- `agent-status.ts` + `program-status.ts` — the agent status (working / blocked / idle): the agent's own OSC 7501 report is the main source (Codex only, from the pipe log; never answer the probe, never feed the agent-done gate), the screen rules (`agent-screen-rules.ts`) the fallback, and a screen-rule "blocked" always wins (design `docs/plans/2026-12-12-agent-reported-status-design.md`).
- `services/session-stop.ts` — the one stop of a session and what counts as proof that it is gone. `endTerminalSession()` in `server.ts` ends a row only on that proof, and a start follows the same rule; a failed stop of an End or a timer changes nothing and can be repeated. Who calls it, the exceptions and the limits: `docs/plans/2026-12-24-session-end-proof.md`.
- `onboarding-doctor.ts` — Setup wizard: profiles, health checks, `applyOnboardingRemediation()`.
- `services/host-monitor*.ts` — the host monitor, off unless `DECKTERM_HOST_MONITOR` is `auto` or `synthetic`; routes `/api/host/*` behind the Setup decision; history in `host-monitor.sqlite` in the state folder, never a table in `deckterm.db`. Every part has its own design and most have their own file; the list of both is in `docs/plans/2026-12-22-host-monitor-design.md` ("Parts"): read the part's design before you change it. Rules for every part: what is not known is null, never 0; no command line and no key leaves the server, and the part's design says what else stays (disk and adapter names, for example); the engines' figures have a switch of their own that the monitor's never turns on; in the example mode no reader of the machine runs; tests use the synthetic provider, stand-in processes and fixture folders, never the real machine.
- `services/host-services*.ts` — the services that the host defines and their control, off unless `DECKTERM_HOST_SERVICES` is set (design `docs/plans/2026-12-25-host-monitor-services-design.md`). A helper of the host's decides, DeckTerm only asks; the audit row is written before an action is sent, and an action is never sent twice. Tests never talk to a real helper.
- **A new read of the server by any part of DeckTerm** (`/proc`, the process list, a tmux or git question on a timer) is counted through `services/host-read-counter.ts` and, where it can wait, goes behind the host's pause (`services/host-hold.ts`), or is named in the lists of what is not; see "What is read" and "The pause from the host" under "Parts" of the host monitor's design.
- Helpers with co-located `*.test.ts`: `cloudflare-access-guards.ts`, `terminal-capabilities.ts`, `tmux-*.ts`.

**Terminal backend abstraction (`backend/services/`)** — `TerminalBackend` interface with two impls: `raw-terminal-backend.ts` (direct `Bun.Terminal` PTY) and `tmux-terminal-backend.ts` (persistence that survives reconnects/restarts; enabled via `TMUX_BACKEND=1`, default in deployed envs). The tmux socket is **state-dir scoped** (`$DECKTERM_STATE_DIR/tmux/deckterm_<ns>.sock`) — dev and prod must never share one tmux server — and persistence across service restarts requires `KillMode=process` in the systemd unit (dev and prod have it; `docs/plans/2026-06-12-cloudflare-access-switch-runbook.md`).

**Foundation security layer (dominant recent work).** Commits labeled **C0 / C1 / C1b / C2** are security "foundation" slices (rationale: `docs/plans/2026-05-12-deckterm-foundation-decisions.md`). Principle: strengthen the working product with small mergeable security slices, don't rewrite.

- `services/foundation-state.ts` — `bun:sqlite` DB with numbered migrations, bootstrap status (env-admin or one-time token), allowed roots, scoped capability grants (`terminal.create/attach/write/manage`, `root.use`), recorded sessions + events sequence log, audit rows.
- `services/foundation-authorization.ts` — `authorizeTerminalSessionAccess()`, route-capability resolution, legacy-bypass logic.
- `services/foundation-actors.ts` — actor resolution: `cloudflare_access` / `cloudflare_tunnel` (edge-authenticated, `DECKTERM_PUBLISH_MODE=cloudflare-tunnel`; a request without the e-mail header gets 401) / `legacy_dev` / `oidc` (company sign-in).
- `services/disabled-person-gate.ts` and its middleware in `server.ts` — answer a turned-off person 403 in front of every `/api` route (design `docs/plans/2026-12-26-turned-off-account.md`). A new route needs no entry: `backend/foundation-disabled-gate.test.ts` walks all registered routes. The read-only lookup `findUserForActor` is for that look alone; routes keep `resolveUserForActor`.
- **Auth flow:** host-access endpoints (terminal/file/git/task) resolve actor → map path/resource to an allowed root → require a capability grant, writing allow/deny audit rows. Shared `requireFileAccess()` gate in `server.ts` enforces this for file/git.
- **Gotchas:** `foundationStatePromise` is a **module-level singleton** (one foundation state per process — API tests keep to one foundation-bearing test per file, see `task-api.test.ts`). `DECKTERM_LEGACY_NO_BOOTSTRAP=1` bypasses bootstrap but only in CI/test/dev — preserve it; it's the migration path.

**Frontend (`web/`, no build step — served static)** — `app.js` is **over 20k lines, mostly one file**: `TileManager` (floating/tiling WM), `TerminalManager` (lifecycle), `ReconnectingWebSocket` (heartbeat reconnect + exponential backoff + reconnect classification), `ExtraKeysManager` (mobile keys), `KEY_SEQUENCES`. Everything else is an extracted module, most with a `*.test.js` beside it: `ls web/*.js` is the list, and nearly every module opens with a comment that says what it is for. What to know before changing them:

- `toast-service` — use it for every transient notice.
- `input-queue` — every input sender goes through it, so input typed while the socket connects is not lost.
- `feature-guide` — one plain line per feature (toolbar tooltips, tools sheet, palette, Help, launcher tips, panel intros): add a line here when you add an action. `keyboard-shortcuts` is the single source for Help and palette hints.
- `access-denied` — explainable 403s; a refusal's `detail` can choose its own sentence (`byDetail`); `callerAccountOff()` is the one flag every poll of the page asks, and a new poll must ask it too.
- `settings-store` — the client for `/api/settings`. Its localStorage copy is only an offline fallback and never holds the saved commands or recent folders; it keeps the owner tag in memory, sends it with every PUT and stops for good when another person signed in; list writes go through `setRebased` with server-checked versions. `person-lists` keeps saved commands and recent folders in the person's settings (with a one-time import of the old browser lists).
- `extra-keys-visibility` — the extra-keys bar is remembered per device class: `terminal.extraKeysVisible` = desktop, `terminal.extraKeysVisibleTouch` = phones/tablets; never fall back across.
- `live-cwd` — the server's tmux pane cwd is authoritative; Files/Git follow only while visible and only inside allowed roots.
- `reconnect-classify` — its outcome "waiting" = the session runs but cannot be opened right now, 503 `session_unavailable`: one try every 30 s for an hour, none of the ten reconnect tries used.
- `telemetry-refresh` — when the page refreshes its session list: on the server's `agents_changed` signal, right after the answer to a submitted line, after other output on a visible page at most every 5 s, else a 15 s fallback poll.
- `host-monitor*` and `host-chart` — the GPU group in the toolbar and the Monitor; the files and their rules are in the same "Parts" list; only `host-chart` talks to uPlot, only `app.js` touches the browser's history.
- `surface-windows` — movable windows and the bottom dock on desktop; phones keep sheets. The IDE shell (`ide-shell`, `view-host`) is desktop only.
- The Agents panel also lists operator sessions started outside DeckTerm (`backend/services/operator-sessions.ts`, `GET /api/operators`): DeckTerm only attaches to them and never starts, stops or types into one.

**VS Code-grade workspace.** Designs: `docs/plans/2026-06-12-vscode-grade-workspace-design.md` (phases 1–4) and `docs/plans/2026-06-16-vscode-ide-shell-design.md` (IDE mode, desktop only, ≥768px). Per-person settings KV: `GET/PUT /api/settings` (`person_settings` keyed by the resolved person, the old `user_settings` only for a login with no person; `backend/services/person-settings.ts`, design `docs/plans/2026-12-12-one-identity-key-design.md`). **Don't modify `web/vendor/`** (xterm.js + addons; `web/vendor/codemirror.js` is regenerated via `scripts/build-codemirror-vendor.js`, never hand-edited). WS protocol on `/ws/terminals/:id`: client `{type:"input"|"resize"|"ping"}`, server `{type:"pong"|"exit"}` + raw PTY output.

## Config & Conventions

- Config via `.env` (see `.env.example`); full table in `docs/configuration.md`. Key: `PORT` (4174), `TMUX_BACKEND`, `ALLOWED_FILE_ROOTS` (`$HOME`), `DECKTERM_STATE_DIR` (`$HOME/.deckterm`), `MAX_TERMINALS_PER_USER` (10), `CF_ACCESS_*` / `TRUSTED_ORIGINS` (Cloudflare Access).
- **Per-slice plan docs:** non-trivial features get a design + impl doc pair in `docs/plans/` (`YYYY-MM-DD-name-design.md` + `-name.md`); security slices ship _with tests_.
- Use native `Bun.Terminal` (not Node PTY). Don't drop CORS, `/api/terminals` rate limits, or WS disconnect cleanup. Don't hardcode paths — use env vars / allowed roots.
- **Static caching** (`backend/services/static-assets.ts`): `/api/*`, WebSockets and HTML stay `no-store`; other web files are `private, no-cache` + ETag (304 on reload) + gzip; `/assets/*` files with a version in the name are `immutable` — never change such a file in place, add a new versioned name. Open tabs get a reload prompt when `/api/health` `build` changes.
- **Bun versions:** a release pins its Bun in `.bun-version`, and the tests expect to run on that version. On the dev host `~/.bun/bin/bun` is shared with other projects and may be another version, so the dev service runs the pinned Bun from a private copy (`/home/deploy/opt/bun-<version>/bin`, named in `ExecStart` and put on `PATH` by the `zz-bun-<version>.conf` drop-in of `deckterm-dev.service`). `tests/unit-gate.sh`, `bun x tsc` and a private instance take the `bun` of the caller's `PATH`: put that folder first. `tests/unit-gate.sh` refuses to start on a Bun that is not the pinned one (`DECKTERM_GATE_ANY_BUN=1` runs it anyway, for a trial of another version); before the other two compare `bun --version` with `.bun-version`. A new pin needs a new copy and the drop-in changed before the dev service restarts on it.
- **tmux versions:** dev **and prod** run tmux **3.8** from a private build (`/home/deploy/opt/tmux-3.8/bin`, put first on `PATH` by the `tmux-3.8.conf` drop-in in `~/.config/systemd/user/deckterm-dev.service.d/` and `deckterm.service.d/`); `/usr/bin/tmux` is still the system 3.4. A 3.4 client cannot talk to a 3.8 server and a 3.8 client cannot attach to a 3.4 server, so inspect both DeckTerm sockets with `/home/deploy/opt/tmux-3.8/bin/tmux -S …`, and never remove a drop-in (or switch an instance's tmux) without stopping its tmux server. Plan: `docs/plans/2026-10-13-tmux-3.8-upgrade.md`. DeckTerm pins `mouse off` and `theme terminal` (tmux 3.8 defaults would otherwise hijack scroll/selection). It sets `set-clipboard on` and `get-clipboard off`: a copy made in a tmux attached inside a DeckTerm terminal reaches the browser, and tmux never answers a program's clipboard read with its paste buffer. A tmux without that option (the system 3.4) cannot refuse the read, so DeckTerm (and the root helper) run it with `set-clipboard external` instead, decided by an `if-shell -F` on what tmux reports, never by version. The page takes a program's copy only from the terminal in view, never a read (`web/terminal-clipboard.js`; design `docs/plans/2026-12-12-terminal-clipboard-design.md`).
- **tmux attach exits are detaches:** an attach-client exit ends the catalog row only when `sessionLiveness()` proves the tmux session `missing`; otherwise the server re-attaches. Keep that rule when touching `closeAndRemoveTerminal` / reconcile / restore (test: `backend/attach-exit-liveness.test.ts`).
- The OpenCode proxy and `gateway.py` were removed. `OPENCODE_WEB_*` env vars remain for deployment compatibility — they configure DeckTerm itself (debug, terminal caps, rate limits).
- Tests inherit env from both Bun's `.env` auto-load **and** the DeckTerm service environment when run inside a DeckTerm terminal — foundation-bearing tests must pin/delete `DECKTERM_PUBLISH_MODE` and `DECKTERM_LEGACY_NO_BOOTSTRAP` in setup (see 5fcd118).
- Branch flow: `feature/*` → `dev` (validate on 4174) → `main` (production; `Deploy Main` CI packages + atomically rolls out).
- **While a release pull request `dev` → `main` is open, push nothing to `dev`.** Its head would move, and the evidence gathered for the release would no longer describe what gets merged. Land the next change after the merge and after `main` is merged back into `dev`.
- **The repository is public; three things stay out of it** (owner, 18 December 2026): a security weakness that is not fixed yet, the owner's own words, and the company's plans. That holds for files, commit messages, pull requests, issues and changelog lines alike. A finding waits in private notes and is described here in the same push as its fix, not earlier (a stated limit of a shipped design is documentation, not such a finding). A decision of the owner is written as the rule it makes, without his sentence. A design may describe a company setup in general terms; it names no real server, network, person or date. A long-lived session keeps its state file outside the repository (the DeckTerm operator's is `~/.local/state/deckterm-operator/operator-state.md` on the dev host). Git history is not rewritten for this.
- **Project docs — OpenKnowledge, never Notion:** project state and docs live in the knowledge base at `~/openknowledge/projects/deckterm/` (its Development Log is append-only); session-end sync via `/ok-project-sync`; the repo stays authoritative for the technical spec — link, don't copy. The old Notion page is a read-only archive: never write project state there.
