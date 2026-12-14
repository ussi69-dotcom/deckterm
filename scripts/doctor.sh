#!/usr/bin/env bash
# DeckTerm command-line doctor: a short wrapper, kept at this path because the
# Setup panel and the documents call it. The checks are in scripts/doctor.ts,
# which reads the settings file as data; this wrapper never sources it.
#
#   bash scripts/doctor.sh [settings-file] [--unit <name>]
set -euo pipefail

if ! command -v bun >/dev/null 2>&1; then
  echo "FAIL: bun is not on PATH"
  exit 1
fi

# --no-env-file: Bun must not load a .env from the current folder into the
# doctor's environment; the doctor reads the settings file itself.
# --config=/dev/null: Bun would otherwise read a bunfig.toml from the current
# folder and run its preload; the doctor stays in that folder, so a relative
# settings-file path keeps its meaning.
exec bun --no-env-file --config=/dev/null "$(dirname -- "${BASH_SOURCE[0]}")/doctor.ts" "$@"
