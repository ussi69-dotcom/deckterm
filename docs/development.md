# Developing DeckTerm

How to run DeckTerm from a checkout, how changes reach a release, and how it is
tested. To install it on a server, use the install guide instead
(`docs/install-dedicated-server.md`).

## Run it from a checkout

```bash
git clone https://github.com/ussi69-dotcom/deckterm.git
cd deckterm
bun install
bun run dev
```

By default the backend starts on `4174` unless `PORT` overrides it. The settings
are listed in [configuration.md](configuration.md).

## Branches and promotion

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

### Unit tests where DeckTerm also runs

```bash
bash tests/unit-gate.sh                                  # the whole gate: test:push, then test:unit, as the unit job of CI
bash tests/unit-gate.sh ./backend/health-route.test.ts   # bun test with these arguments
```

The unit tests start real parts of DeckTerm: the server, the backup tool, the
installer and the release drivers. On a machine that also runs DeckTerm from
the same account, that account's home folder holds the live state folder
(`~/.deckterm`), and a test that falls back to "the default state folder"
reaches it. `tests/unit-gate.sh` runs the same tests with

- a home folder of their own: `DECKTERM_GATE_HOME`, by default
  `~/.cache/deckterm-gate-home` (or `deckterm-gate-home` under
  `XDG_CACHE_HOME`). It is kept between runs and must not be below `/tmp`,
  because DeckTerm refuses a person's home folder there;
- an environment with nothing of the caller's in it but `PATH`, so the settings
  of a DeckTerm service do not leak into a run started in one of its terminals;
- a short temporary folder (the path of a tmux socket must stay under 100
  characters) with a state folder in it that does not exist yet.

The script first asks the `bun` on `PATH` for its version and refuses to start
when that is not the version in `.bun-version`, or when there is no `bun`: a
test can pass on one version of Bun and fail on another, and a run on another
version says nothing about the release. Where the machine's default `bun` is
another version, put the folder of the pinned one first on `PATH`.
`DECKTERM_GATE_ANY_BUN=1` runs on the `bun` of `PATH` whatever its version, for
a trial of a version before `.bun-version` names it.

Afterwards the script fails when the tests' home holds a `.deckterm` folder: a
test then started DeckTerm without naming a state folder, and with your own
home it would have been the live one. CI runs `bun run test:unit` directly,
because a runner's home is a fresh one already.

## This project's own checks

[![Tests on dev](https://img.shields.io/github/actions/workflow/status/ussi69-dotcom/deckterm/ci.yml?branch=dev&event=push&label=tests%20%28dev%29)](https://github.com/ussi69-dotcom/deckterm/actions/workflows/ci.yml?query=branch%3Adev+event%3Apush)
[![Latest production deployment](https://img.shields.io/github/deployments/ussi69-dotcom/deckterm/production?label=production%20deployment)](https://github.com/ussi69-dotcom/deckterm/actions/workflows/deploy-main.yml)

Tests show the latest CI run triggered by a push to `dev`. Deployment shows the latest
recorded attempt for the `production` environment; open the badges for commit, date,
and logs. These cached statuses describe recorded checks; live service health is
verified separately through `/api/health`.

## Tech stack

- Runtime: Bun
- Backend: Hono + Bun WebSocket + Bun.Terminal
- Frontend: Vanilla JS + xterm.js
- Persistence: tmux
- Sign-in: Cloudflare Access token validation, or company sign-in with Microsoft Entra ID
- Browser assets: pinned local Lucide, diff2html, JetBrains Mono, and Nerd Font inputs
