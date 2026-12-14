#!/usr/bin/env bash
# Switches per-user isolation on (docs/install-dedicated-server.md, section 7,
# step 4), once the first owner exists. Run it as the account DeckTerm runs
# under, from the running release:
#
#   bash ~/apps/deckterm/current/scripts/isolation-on.sh
#
# The checks and the one write are in scripts/isolation-on.ts. It restarts
# nothing and prints the restart line. This wrapper reads no settings file and
# parses nothing; it runs the Bun the service unit starts (~/.bun/bin/bun).
set -euo pipefail
umask 077

if [[ "${EUID}" -eq 0 ]]; then
  echo "isolation-on: refused: this command never runs as root. Run it as the account DeckTerm runs under." >&2
  exit 1
fi
if [[ -z "${HOME:-}" || "${HOME}" != /* ]]; then
  echo "isolation-on: HOME must be set to the account's absolute home folder." >&2
  exit 1
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
bun_bin="$HOME/.bun/bin/bun"
if [[ ! -x "$bun_bin" ]]; then
  echo "isolation-on: Bun is not installed in ~/.bun, where the service unit starts it; this is not the account DeckTerm runs under." >&2
  exit 1
fi

# --no-env-file: Bun must not load a .env from the current folder; the
# command reads the settings file itself. --no-install: never fetch a package.
exec "$bun_bin" --no-env-file --no-install "$script_dir/isolation-on.ts" "$@"
