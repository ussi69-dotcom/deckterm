# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What DeckTerm Is

Browser-based terminal workspace for long-running remote dev sessions: persistent tmux-backed shells, a floating/tiling window manager, mobile-first controls, a file explorer + git panel scoped to allowed roots, agent-aware status badges, and a supervised task runner. It is a powerful host-shell/filesystem tool, so most recent work is **security foundation** (below), not new terminal features.

**Stack:** Bun runtime (needs `Bun.Terminal` PTY API) · Hono (routing/CORS) + native Bun WebSocket backend · vanilla JS + xterm.js frontend · `bun:sqlite` for foundation state · tmux for session persistence. Only runtime deps: `hono`, `@hono/cloudflare-access`, `web-push`.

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
bun run test:e2e:smoke                               # Playwright; bun run test:e2e for full suite, test:all for both
cd tests && PW_BASE_URL=http://localhost:4174 npx playwright test some.spec.ts
```

- `bun x tsc --noEmit` is **green and a hard CI gate** (since 2026-07-02, Track A6a) — keep it green; tests remain the primary correctness gate.
- That check reads `backend/` only; `bun run typecheck:scripts` (`tsc --noEmit -p tsconfig.scripts.json`) type-checks `scripts/` with the same strictness and is a second CI gate.
- Tests that start a tmux server need a socket path under 100 characters: run them with a short `TMPDIR` (e.g. `mktemp -d /tmp/dk.XXXX`) when the working folder is deep.
- `test:unit` lists every unit-test file explicitly. New `*.test.ts`/`*.test.js` must be added to that script in `package.json` or CI skips it. Foundation-bearing API tests (`foundation-c2`, `foundation-bootstrap`, `foundation-tunnel`) run as **separate chained `bun test` invocations** in that script because of the foundation-state singleton — keep that structure when adding similar tests.

## Architecture

**Backend (`backend/`)**

- `index.ts` — thin entry, calls `startWebServer(host, port)`.
- `server.ts` — **~13k lines, the entire HTTP/WS surface.** Seams: `createWebApp()` (Hono routes), `startWebServer()` (`Bun.serve` + WS handlers), `reconcileSessionsOnStartup()`. All terminal/file/git/task/onboarding routes live here.
- `task-runner.ts` — supervised Codex/Claude task workspaces (worker/judge terminals, checks, optional git worktrees). Every status change goes through the table in `task-status.ts`.
- `telemetry.ts` — agent output-phase classification, tmux state, shell-integration parsing, worktree detection (powers agent badges).
- `agent-status.ts` + `program-status.ts` — the agent status (working / blocked / idle): the agent's own OSC 7501 report is the main source (Codex only, from the pipe log; never answer the probe, never feed the agent-done gate), the screen rules (`agent-screen-rules.ts`) the fallback, and a screen-rule "blocked" always wins (design `docs/plans/2026-12-12-agent-reported-status-design.md`).
- `onboarding-doctor.ts` — Setup wizard: profiles, health checks, `applyOnboardingRemediation()`.
- Helpers with co-located `*.test.ts`: `cloudflare-access-guards.ts`, `terminal-capabilities.ts`, `tmux-*.ts`.

**Terminal backend abstraction (`backend/services/`)** — `TerminalBackend` interface with two impls: `raw-terminal-backend.ts` (direct `Bun.Terminal` PTY) and `tmux-terminal-backend.ts` (persistence that survives reconnects/restarts; enabled via `TMUX_BACKEND=1`, default in deployed envs). The tmux socket is **state-dir scoped** (`$DECKTERM_STATE_DIR/tmux/deckterm_<ns>.sock`, commit 2618203) — dev and prod must never share one tmux server — and persistence across service restarts requires `KillMode=process` in the systemd unit (both dev and prod have it as of 2026-06-20, verified via `systemctl --user cat deckterm.service`; see `docs/plans/2026-06-12-cloudflare-access-switch-runbook.md`).

**Foundation security layer (dominant recent work).** Commits labeled **C0 / C1 / C1b / C2** are security "foundation" slices (rationale: `docs/plans/2026-05-12-deckterm-foundation-decisions.md`). Principle: strengthen the working product with small mergeable security slices, don't rewrite.

- `services/foundation-state.ts` — `bun:sqlite` DB with numbered migrations, bootstrap status (env-admin or one-time token), allowed roots, scoped capability grants (`terminal.create/attach/write/manage`, `root.use`), recorded sessions + events sequence log, audit rows.
- `services/foundation-authorization.ts` — `authorizeTerminalSessionAccess()`, route-capability resolution, legacy-bypass logic.
- `services/foundation-actors.ts` — actor resolution: `cloudflare_access` / `cloudflare_tunnel` (edge-authenticated, `DECKTERM_PUBLISH_MODE=cloudflare-tunnel`) / `tunnel_default` / `legacy_dev`.
- **Auth flow:** host-access endpoints (terminal/file/git/task) resolve actor → map path/resource to an allowed root → require a capability grant, writing allow/deny audit rows. Shared `requireFileAccess()` gate in `server.ts` enforces this for file/git.
- **Gotchas:** `foundationStatePromise` is a **module-level singleton** (one foundation state per process — API tests keep to one foundation-bearing test per file, see `task-api.test.ts`). `DECKTERM_LEGACY_NO_BOOTSTRAP=1` bypasses bootstrap but only in CI/test/dev — preserve it; it's the migration path.

**Frontend (`web/`, no build step — served static)** — `app.js` is **~19k lines, mostly one file**: `TileManager` (floating/tiling WM), `TerminalManager` (lifecycle), `ReconnectingWebSocket` (heartbeat reconnect + exponential backoff + reconnect classification), `ExtraKeysManager` (mobile keys), `KEY_SEQUENCES`. Extracted modules with `*.test.js`: `action-registry`, `command-palette`, `palette-providers` (`@` sessions / `$` saved commands), `navigation-surface`, `file-explorer`, `file-editor` (CodeMirror 6 modal), `surface-windows` (movable/snappable windows for Files/Git/Tasks/Editor on desktop + sessions bottom dock; mobile keeps sheets), `settings-store` (client for `/api/settings`; its localStorage copy is only an offline fallback and never holds the saved commands / recent folders; it keeps the owner tag in memory, sends it with every PUT and stops for good when another person signed in; list writes go through `setRebased` with server-checked versions), `person-lists` (saved commands and recent folders live in the person's settings, with a one-time import of the old browser lists), `search-overlay` (Ctrl+Shift+F scrollback search), `task-signals` (toolbar badge + toasts), `task-board` (kanban view), `access-denied` (explainable 403s), `terminal-colors`, `terminal-sizing`, `bootstrap-routing`, `input-fallback`, `git-error`, `session-actions`, `reconnect-classify`, and from the 2026-10-12 QoL pass: `toast-service` (one stacked toast service with actions — use it for every transient notice), `input-queue` (bounded queue so input typed while the socket connects is not lost — every input sender goes through it), `live-cwd` (server tmux pane cwd is authoritative; Files/Git follow only while visible and only inside allowed roots), `release-watch` (reload prompt when `/api/health` `build` changes), `compose-sheet` (phone compose → bracketed paste + deferred CR), `quick-replies` (agent answer chips), `mobile-layout` (visual-viewport app height, keyboard detection), `keyboard-shortcuts` (single source for Help + palette hints), `feature-guide` (one plain line per feature: toolbar tooltips, tools-sheet/palette descriptions, Help "What's what", launcher tips, panel intros — add a line here when you add an action), `extra-keys-visibility` (the extra-keys bar is remembered per device class: `terminal.extraKeysVisible` = desktop, `terminal.extraKeysVisibleTouch` = phones/tablets; never fall back across), `workspace-launcher` (zero-terminal state), `toolbar-layout`, `server-stats-format`, `telemetry-refresh` (when the page refreshes its session list: on the server's `agents_changed` signal, right after the answer to a submitted line, after other output on a visible page at most every 5 s, else a 15 s fallback poll; `tests/measure-polling.ts` measures the polling load on a private instance). The IDE, git, settings, push and agents surfaces have their own modules (`ide-shell`, `view-host`, `git-*`, `merge-conflicts`, `settings-*`, `push-notifications`, `agent-overview`, `users-admin`); `ls web/*.js` is the full list. The Agents panel also lists operator sessions started outside DeckTerm (`backend/services/operator-sessions.ts`, `GET /api/operators`): DeckTerm only attaches to them and never starts, stops or types into one.

**VS Code-grade workspace.** Design `docs/plans/2026-06-12-vscode-grade-workspace-design.md` (phases 1–4) and `docs/plans/2026-06-16-vscode-ide-shell-design.md` (IDE mode, desktop only, ≥768px). Surface windows + bottom dock, per-person settings KV (`GET/PUT /api/settings`: `person_settings` keyed by the resolved person, the old `user_settings` only for a login with no person; `backend/services/person-settings.ts`, design `docs/plans/2026-12-12-one-identity-key-design.md`), the git panel (`git-scm*`, diffs, stash, merge conflicts), explorer⇄git decorations, per-file timeline, settings UI and the IDE shell (`ide-shell`, `view-host`) are all in `web/`. **Don't modify `web/vendor/`** (xterm.js + addons; `web/vendor/codemirror.js` is regenerated via `scripts/build-codemirror-vendor.js`, never hand-edited). WS protocol on `/ws/terminals/:id`: client `{type:"input"|"resize"|"ping"}`, server `{type:"pong"|"exit"}` + raw PTY output.

## Config & Conventions

- Config via `.env` (see `.env.example`); full table in `docs/configuration.md`. Key: `PORT` (4174), `TMUX_BACKEND`, `ALLOWED_FILE_ROOTS` (`$HOME`), `DECKTERM_STATE_DIR` (`$HOME/.deckterm`), `MAX_TERMINALS_PER_USER` (10), `CF_ACCESS_*` / `TRUSTED_ORIGINS` (Cloudflare Access).
- **Per-slice plan docs:** non-trivial features get a design + impl doc pair in `docs/plans/` (`YYYY-MM-DD-name-design.md` + `-name.md`); security slices ship _with tests_.
- Use native `Bun.Terminal` (not Node PTY). Don't drop CORS, `/api/terminals` rate limits, or WS disconnect cleanup. Don't hardcode paths — use env vars / allowed roots.
- **Static caching** (`backend/services/static-assets.ts`): `/api/*`, WebSockets and HTML stay `no-store`; other web files are `private, no-cache` + ETag (304 on reload) + gzip; `/assets/*` files with a version in the name are `immutable` — never change such a file in place, add a new versioned name. `?v=` query strings no longer control freshness. Open tabs get a reload prompt when `/api/health` `build` changes.
- **tmux versions** (since 2026-10-13): dev **and prod** run tmux **3.8** from a private build (`/home/deploy/opt/tmux-3.8/bin`, put first on `PATH` by the `tmux-3.8.conf` drop-in in `~/.config/systemd/user/deckterm-dev.service.d/` and `deckterm.service.d/`); `/usr/bin/tmux` is still the system 3.4. A 3.4 client cannot talk to a 3.8 server and a 3.8 client cannot attach to a 3.4 server, so inspect both DeckTerm sockets with `/home/deploy/opt/tmux-3.8/bin/tmux -S …`, and never remove a drop-in (or switch an instance's tmux) without stopping its tmux server. Plan: `docs/plans/2026-10-13-tmux-3.8-upgrade.md`. DeckTerm pins `mouse off` and `theme terminal` (tmux 3.8 defaults would otherwise hijack scroll/selection). It also sets `set-clipboard on`, so a copy made in a tmux attached inside a DeckTerm terminal reaches the browser (the default `external` drops it), and `get-clipboard off`, so tmux never answers a program's clipboard read with its paste buffer; a tmux without that option (the system 3.4) cannot refuse the read, so DeckTerm (and the root helper) run it with `set-clipboard external` instead, decided by an `if-shell -F` on what tmux reports, never by version. The page takes a program's copy only from the terminal in view, at most once a second and 200 KB, never a read (`web/terminal-clipboard.js`, setting `terminal.programCopy`).
- **tmux attach exits are detaches** (since 2026-10-12): an attach-client exit ends the catalog row only when `sessionLiveness()` proves the tmux session `missing`; otherwise the server re-attaches. Keep that rule when touching `closeAndRemoveTerminal` / reconcile / restore (test: `backend/attach-exit-liveness.test.ts`).
- The OpenCode proxy and `gateway.py` were removed (June 2026). `OPENCODE_WEB_*` env vars remain for deployment compatibility — they configure DeckTerm itself (debug, terminal caps, rate limits).
- Tests inherit env from both Bun's `.env` auto-load **and** the DeckTerm service environment when run inside a DeckTerm terminal — foundation-bearing tests must pin/delete `DECKTERM_PUBLISH_MODE` and `DECKTERM_LEGACY_NO_BOOTSTRAP` in setup (see 5fcd118).
- Branch flow: `feature/*` → `dev` (validate on 4174) → `main` (production; `Deploy Main` CI packages + atomically rolls out).
- **Project docs — OpenKnowledge, never Notion:** project state & docs live in the knowledge base at `~/openknowledge/projects/deckterm/` (Readme / Operations Guide / Development Plan / append-only Development Log / Backlog / agent memory pages). Session-end sync via `/ok-project-sync`; repo stays authoritative for technical spec — link, don't copy. The DeckTerm Notion page (landing `33377ff522ce81af89c5c9bfbe3554bb`) is a **read-only archive** kept so old links resolve — never write project state there.
