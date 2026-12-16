#!/usr/bin/env bash
# DeckTerm installer: one command, run as the account DeckTerm will run under
# (never as root). It checks that Bun is installed in ~/.bun at exactly the
# version this release pins (.bun-version), then runs scripts/install.ts with
# the same arguments. The installer prints the one root step it needs and
# runs it only with --sudo, after showing it.
#
#   bash scripts/install.sh --guide        (asks the questions, prints the command)
#   bash scripts/install.sh --public-origin https://deckterm.example.test \
#     --cf-team <team name> --cf-aud <AUD tag>
#   bash scripts/install.sh --public-origin https://deckterm.example.test \
#     --entra-tenant <tenant id> --entra-client-id <client id> \
#     --entra-key-file <key path> --entra-cert-file <certificate path>
#   bash scripts/install.sh --help
#
# It never downloads anything and never pipes a script into a shell: when Bun
# is missing it prints the documented install command for a person to run.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

if [[ "${EUID}" -eq 0 ]]; then
  echo "install: refused: this installer never runs as root. Run it as the account DeckTerm will run under; the root step is a separate command it prints." >&2
  exit 1
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
source_dir=$(cd "$script_dir/.." && pwd -P)

if [[ -z "${HOME:-}" || "${HOME}" != /* ]]; then
  echo "install: HOME must be set to the account's absolute home folder." >&2
  exit 1
fi

pinned=""
if [[ -f "$source_dir/.bun-version" ]]; then
  pinned=$(tr -d '[:space:]' <"$source_dir/.bun-version")
fi
if [[ ! "$pinned" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  echo "install: this release has no valid .bun-version file, so the Bun version cannot be checked." >&2
  exit 1
fi

# Bun keeps a cache of the large files it has transpiled in the home folder
# (~/.bun/install/cache/@t@); the installer writes nothing before the final
# yes, so Bun starts without that cache.
export BUN_RUNTIME_TRANSPILER_CACHE_PATH=0

# The service unit starts ~/.bun/bin/bun, so that is the Bun that counts.
bun_bin="$HOME/.bun/bin/bun"
installed=""
if [[ -x "$bun_bin" ]]; then
  installed=$("$bun_bin" --version 2>/dev/null || true)
fi
if [[ "$installed" != "$pinned" ]]; then
  if [[ -z "$installed" ]]; then
    echo "install: Bun is not installed in ~/.bun. DeckTerm needs exactly Bun $pinned there." >&2
  else
    echo "install: Bun $installed is installed in ~/.bun, but DeckTerm needs exactly Bun $pinned there." >&2
  fi
  echo "Install it as this account (Bun's install script needs unzip: sudo apt-get install -y unzip). The documented command (https://bun.com/docs/installation) is:" >&2
  echo "  curl -fsSL https://bun.com/install | bash -s \"bun-v$pinned\"" >&2
  echo "The installer never runs it for you. Then run this command again." >&2
  exit 1
fi

# Bun reads a bunfig.toml from the folder it is started in and runs its
# preload first, so the installer and every program it starts (the release
# driver among them) run in this release's own folder, never the caller's.
cd "$source_dir"

# --no-env-file: Bun would otherwise load a .env from the current folder into
# the installer's own environment. --no-install: without a node_modules folder
# Bun would fetch a missing package from the network by itself; the installer
# imports none and must never fetch anything.
exec "$bun_bin" --no-env-file --no-install "$source_dir/scripts/install.ts" "$@"
