#!/usr/bin/env bash
# B6-S3: thin wrapper around scripts/backup-state.ts.
#
# Usage:
#   DECKTERM_STATE_DIR=~/.deckterm-dev scripts/backup-state.sh    # dev
#   DECKTERM_STATE_DIR=~/.deckterm scripts/backup-state.sh        # prod
#
# Resolves DECKTERM_STATE_DIR (default $HOME/.deckterm), runs the VACUUM INTO backup via
# bun:sqlite, prints the resulting backup path, and exits non-zero on failure.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"

DECKTERM_STATE_DIR="${DECKTERM_STATE_DIR:-$HOME/.deckterm}"
export DECKTERM_STATE_DIR

# Bun: BUN_BIN when set, else bun on PATH, else ~/.bun/bin/bun of the account
# running this (where the documented install command puts it).
BUN_BIN="${BUN_BIN:-}"
if [[ -z "$BUN_BIN" ]]; then
  BUN_BIN="$(command -v bun || true)"
fi
if [[ -z "$BUN_BIN" ]] && [[ -n "${HOME:-}" ]] && [[ -x "$HOME/.bun/bin/bun" ]]; then
  BUN_BIN="$HOME/.bun/bin/bun"
fi
if [[ -z "$BUN_BIN" || ! -x "$BUN_BIN" ]]; then
  echo "FAIL: bun not found: set BUN_BIN, put bun on PATH, or install it as ~/.bun/bin/bun" >&2
  exit 1
fi

# --config=/dev/null: Bun would otherwise read a bunfig.toml from the current
# folder and run its preload; the backup stays in that folder, so a relative
# path keeps its meaning. --no-env-file: Bun would otherwise load a .env from
# that folder into the environment, and DECKTERM_BACKUP_KEEP decides how many
# sets the backup keeps (and deletes beyond). --settings-file names this
# release's own settings file, from which the backup reads that one name as
# data when the environment does not set it (scripts/backup-state.ts).
exec "$BUN_BIN" --no-env-file --config=/dev/null "$REPO_ROOT/scripts/backup-state.ts" --settings-file "$REPO_ROOT/.env" "$@"
