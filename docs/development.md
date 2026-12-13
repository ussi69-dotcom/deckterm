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
