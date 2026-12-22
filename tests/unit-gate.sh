#!/usr/bin/env bash
# The unit tests in a clean environment, with a home folder of their own.
#
#   bash tests/unit-gate.sh                                  the whole gate: bun run test:push, then
#                                                            bun run test:unit, as the unit job of CI
#   bash tests/unit-gate.sh ./backend/health-route.test.ts   bun test with these arguments
#   bash tests/unit-gate.sh ./backend/x.test.ts -t "a name"
#
# Why not "bun run test:unit" as it is: the tests start real parts of DeckTerm
# (the server, the backup tool, the installer, the release drivers). On a
# machine that also runs DeckTerm from the same account, that account's home
# folder holds the live state folder (~/.deckterm), and a test that falls back
# to "the default state folder" reaches it. On 14 December 2026 one such run
# wrote backup sets into a production backups folder and pruned older ones.
#
# This command gives the tests
#   - a home folder of their own: DECKTERM_GATE_HOME, by default
#     deckterm-gate-home in the caller's cache folder (XDG_CACHE_HOME, else
#     ~/.cache). It is kept between runs. It must not be below /tmp: DeckTerm
#     refuses a person's home folder there, and some tests build such homes
#     under HOME;
#   - an environment with nothing of the caller's in it but PATH, so the
#     settings of a DeckTerm service do not leak in (the caller may sit in one
#     of its terminals);
#   - a short temporary folder (the path of a tmux socket must stay under 100
#     characters) with a state folder in it that does not exist yet.
# It refuses to start when the bun on PATH is not the version this checkout
# names in .bun-version, or when there is none: a test can pass on one version
# of Bun and fail on another, and a run on another version says nothing about
# the release. DECKTERM_GATE_ANY_BUN=1 runs on the bun of PATH whatever its
# version, for a trial of a version before .bun-version names it.
#
# Afterwards it fails when the tests' home holds a .deckterm folder: a test
# then started DeckTerm without naming a state folder.
#
# CI runs "bun run test:push" and "bun run test:unit" directly: a runner's home
# is a fresh one already.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

say() { printf '[unit-gate] %s\n' "$*" >&2; }
refuse() { say "$*"; exit 2; }

caller_home="${HOME:-}"
if [[ -n "${DECKTERM_GATE_HOME:-}" ]]; then
  gate_home="$DECKTERM_GATE_HOME"
elif [[ -n "${XDG_CACHE_HOME:-}" ]]; then
  gate_home="$XDG_CACHE_HOME/deckterm-gate-home"
elif [[ -n "$caller_home" ]]; then
  gate_home="$caller_home/.cache/deckterm-gate-home"
else
  refuse "HOME is not set, so there is no default place for the tests' home folder. Set DECKTERM_GATE_HOME to an absolute path outside /tmp."
fi
[[ "$gate_home" == /* ]] || refuse "the tests' home folder must be an absolute path, not: $gate_home"
gate_home="${gate_home%/}"
case "$gate_home/" in
  /tmp/* | /var/tmp/*)
    refuse "the tests' home folder must not be below /tmp or /var/tmp (DeckTerm refuses a home folder there, and tests would fail for that reason alone): $gate_home"
    ;;
esac
if [[ -n "$caller_home" && "$gate_home" == "${caller_home%/}" ]]; then
  refuse "the tests' home folder must not be your own home folder: $gate_home"
fi
mkdir -p -- "$gate_home"
chmod 700 -- "$gate_home"
if [[ -e "$gate_home/.deckterm" ]]; then
  refuse "$gate_home/.deckterm exists: an earlier test run started DeckTerm without naming a state folder. Look at what is in it, remove it, and run again."
fi

# The Bun of the run must be the one this checkout names. The question goes to
# the same bun, found the same way, as the tests are started with below.
pinned=""
if [[ -f "$REPO_ROOT/.bun-version" ]]; then
  pinned="$(tr -d '[:space:]' <"$REPO_ROOT/.bun-version")"
fi
bun_path="$(command -v bun || true)"
[[ -n "$bun_path" ]] || refuse "there is no bun on PATH. Put the folder of the Bun that .bun-version names first on PATH."
bun_version="$(env -i HOME="$gate_home" LANG=C.UTF-8 PATH="$PATH" bun --version 2>/dev/null | tr -d '[:space:]' || true)"
if [[ "${DECKTERM_GATE_ANY_BUN:-}" == "1" ]]; then
  say "DECKTERM_GATE_ANY_BUN=1: the tests run on Bun ${bun_version:-of an unknown version} ($bun_path); .bun-version names ${pinned:-nothing}"
elif [[ ! "$pinned" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]; then
  refuse "this checkout has no valid .bun-version file, so the version of Bun cannot be checked. Restore the file, or set DECKTERM_GATE_ANY_BUN=1 to run on the bun of PATH."
elif [[ "$bun_version" != "$pinned" ]]; then
  refuse "the tests expect Bun $pinned (.bun-version), but the bun on PATH is ${bun_version:-of an unknown version} ($bun_path). Put the folder of a Bun $pinned first on PATH and run again. DECKTERM_GATE_ANY_BUN=1 runs on this one anyway, for a trial of another version."
fi

work="$(mktemp -d /tmp/dk.XXXXXX)"
cleanup() { rm -rf -- "$work"; }
trap cleanup EXIT

say "home folder of the tests: $gate_home; temporary folder: $work"

# In the checkout: Bun reads a bunfig.toml from the folder it is started in.
cd "$REPO_ROOT"

# One start of Bun in the clean environment. The first argument names its state
# folder below the temporary folder: every start gets one that does not exist
# yet, because some tests must see DeckTerm create it.
run_bun() {
  local state_name="$1"
  shift
  env -i HOME="$gate_home" LANG=C.UTF-8 TMPDIR="$work" DECKTERM_STATE_DIR="$work/$state_name" PATH="$PATH" bun "$@"
}

status=0
if [[ $# -eq 0 ]]; then
  # The two test commands of CI's unit job, in its order. The second runs also
  # when the first failed, so that one run shows everything that is red.
  say "push notification tests: bun run test:push"
  run_bun p run test:push || status=$?
  say "unit tests: bun run test:unit"
  unit_status=0
  run_bun s run test:unit || unit_status=$?
  [[ "$status" -ne 0 ]] || status="$unit_status"
else
  run_bun s test "$@" || status=$?
fi

if [[ -e "$gate_home/.deckterm" ]]; then
  say "FAIL: $gate_home/.deckterm appeared during the run: a test started DeckTerm without naming a state folder. With your own home folder that would have been the live state folder. Find the test, give it a state folder of its own, then remove $gate_home/.deckterm."
  exit 1
fi
exit "$status"
