#!/usr/bin/env bash
# DeckTerm rollback for a server set up by scripts/install.sh (installer plan,
# slice 13). Run it as the account DeckTerm runs under:
#
#   bash ~/apps/deckterm/current/scripts/rollback.sh             # back to the previous release
#   bash ~/apps/deckterm/current/scripts/rollback.sh <release>   # back to a release still in releases/
#
# It reads the port and the unit from ~/apps/deckterm/shared/install.json and
# runs the running release's own scripts/rollback_release.sh with them and
# with this installation's folders, in a clean environment. That script checks
# that the target release can use the current database (its schema contract),
# switches the current link, restarts the unit and checks that the target
# answers; when it does not, it switches back by itself.
#
# The root helper of per-user isolation lives outside the release
# (docs/install-dedicated-server.md, section 7), so a rollback does not change
# it. When its settings file names this account and it differs from the copy
# of the release now running, the end of a successful rollback says that this
# needs no action; it only prints and never changes the exit status.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

readonly release_id_pattern='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'

usage() {
  cat <<USAGE
Usage: $0 [<release>]

Switches this server's DeckTerm (set up by scripts/install.sh) back to an
earlier release that is still installed: without a release, the one the
"previous" link names; with one, that folder in ~/apps/deckterm/releases.
The port and the unit come from ~/apps/deckterm/shared/install.json. The
database is not restored: the rollback is refused when the older release cannot
use the current database.
USAGE
}

say() { printf '%s\n' "$*"; }

refuse() {
  printf 'rollback: refused: %s\n' "$1" >&2
  printf 'Nothing was changed: the current link and the service are as they were.\n' >&2
  if [[ -n "${2:-}" ]]; then
    printf 'Next: %s\n' "$2" >&2
  fi
  exit 1
}

requested=""
while (( $# > 0 )); do
  case "$1" in
    -h|--help) usage; exit 0 ;;
    -*) printf 'rollback: unknown option\n' >&2; usage >&2; exit 2 ;;
    *)
      if [[ -n "$requested" ]]; then
        printf 'rollback: give at most one release\n' >&2; usage >&2; exit 2
      fi
      requested=$1; shift ;;
  esac
done
if [[ -n "$requested" ]] && { [[ ! "$requested" =~ $release_id_pattern ]] || [[ "$requested" == "." || "$requested" == ".." ]]; }; then
  printf 'rollback: a release may hold only letters, digits, dots, dashes and underscores\n' >&2
  exit 2
fi

if [[ "${EUID}" -eq 0 ]]; then
  refuse "rollback.sh never runs as root" "run it as the account DeckTerm runs under."
fi
if [[ -z "${HOME:-}" || "${HOME}" != /* ]]; then
  refuse "HOME must be set to this account's absolute home folder"
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
deploy_root="$HOME/apps/deckterm"
releases_dir="$deploy_root/releases"
current_link="$deploy_root/current"
previous_link="$deploy_root/previous"
shared_dir="$deploy_root/shared"
contracts_dir="$shared_dir/schema-contracts"
install_record="$shared_dir/install.json"
bun_bin="$HOME/.bun/bin/bun"
# Where the root helper's installer (scripts/broker/install-broker.sh) puts it.
# Tests point these at a scratch folder; DECKTERM_ROOT_HELPER_OWNER_UID is a
# test seam too (the programs must belong to root, and a test cannot make such
# a file). They change only what this command prints.
helper_dir=${DECKTERM_ROOT_HELPER_DIR:-/usr/local/lib/deckterm}
helper_settings=${DECKTERM_ROOT_HELPER_SETTINGS:-/etc/deckterm/broker.json}
helper_owner_uid=${DECKTERM_ROOT_HELPER_OWNER_UID:-0}
unit_path="$HOME/.local/bin:$HOME/.bun/bin:/usr/local/bin:/usr/bin:/bin"

if [[ ! -x "$bun_bin" ]]; then
  refuse "Bun is not installed in ~/.bun, where the installer put it"
fi
systemctl_bin=$(command -v systemctl || true)
flock_bin=$(command -v flock || true)
if [[ -z "$systemctl_bin" || -z "$flock_bin" ]]; then
  refuse "systemctl or flock is missing, and the rollback needs both"
fi

record_command() {
  (cd "$script_dir/.." && "$bun_bin" --no-env-file --no-install "$script_dir/install-record.ts" "$@")
}
# The root helper's lines (helper_check) are shared with upgrade.sh. Loading
# them is itself the condition: only a regular file that is not a link is
# opened (a FIFO there would make source wait for ever), and a file that is
# missing, cannot be read or goes away meanwhile never stops this command; the
# fallback below is used unless helper_check is really defined afterwards.
# The comparison never changes the outcome.
# shellcheck source=root-helper-lines.sh
if ! { [[ -f "$script_dir/root-helper-lines.sh" && ! -L "$script_dir/root-helper-lines.sh" ]] &&
  source "$script_dir/root-helper-lines.sh" 2>/dev/null && declare -F helper_check >/dev/null; }; then
  helper_check() {
    helper_state=""
    helper_release=""
    helper_names=""
    helper_problem=""
    if [[ -e "$helper_settings" || -L "$helper_settings" ]]; then
      helper_problem="the running release's scripts/root-helper-lines.sh is missing or cannot be read"
    fi
    return 0
  }
fi

if ! record_text=$(record_command read "$install_record" 2>&1); then
  refuse "this server has no install record DeckTerm's installer wrote ($record_text)" "rollback.sh works only on a server set up by scripts/install.sh (or registered with its --adopt)."
fi
mapfile -t record_values <<<"$record_text"
target_port=${record_values[1]:-}
unit=${record_values[3]:-}
if [[ ! "$target_port" =~ ^[0-9]+$ || -z "$unit" ]]; then
  refuse "the install record could not be read"
fi

releases_real=$(cd "$releases_dir" 2>/dev/null && pwd -P) || \
  refuse "there is no releases folder at $releases_dir"
active_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)
if [[ -z "$active_dir" || ! -d "$active_dir" || "$(dirname "$active_dir")" != "$releases_real" ]]; then
  refuse "the current link $current_link does not point to a release folder in $releases_dir"
fi
active_release=$(basename -- "$active_dir")
rollback_tool="$active_dir/scripts/rollback_release.sh"
if [[ ! -f "$rollback_tool" || -L "$rollback_tool" ]]; then
  refuse "the running release $active_release has no scripts/rollback_release.sh"
fi

if [[ -n "$requested" ]]; then
  target_release=$requested
else
  target_dir=$(readlink -f -- "$previous_link" 2>/dev/null || true)
  if [[ -z "$target_dir" || ! -d "$target_dir" || "$(dirname "$target_dir")" != "$releases_real" ]]; then
    refuse "there is no previous release to go back to (the previous link is missing or does not point into $releases_dir)" "name a release that is still installed: ls $releases_dir"
  fi
  target_release=$(basename -- "$target_dir")
fi

say "DeckTerm rollback: unit $unit, port $target_port (from $install_record)."
say "Running now: release $active_release (current -> releases/$active_release). Going back to: release $target_release."
say "The running release's rollback_release.sh checks the database shape, switches current, restarts $unit and checks that $target_release answers; if it does not, it switches back to $active_release. Its own lines follow."

rollback_args=()
if [[ -n "$requested" ]]; then
  rollback_args=("$requested")
fi
set +e
(
  cd "$active_dir" &&
    env -i \
      HOME="$HOME" \
      PATH="$unit_path" \
      LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
      DEPLOY_ROOT="$deploy_root" \
      RELEASES_DIR="$releases_dir" \
      CURRENT_LINK="$current_link" \
      PREVIOUS_LINK="$previous_link" \
      SHARED_DIR="$shared_dir" \
      SCHEMA_CONTRACTS_DIR="$contracts_dir" \
      TARGET_PORT="$target_port" \
      HEALTH_PATH=/api/health \
      SYSTEMD_SERVICE="$unit" \
      SYSTEMCTL_BIN="$systemctl_bin" \
      FLOCK_BIN="$flock_bin" \
      BUN_BIN="$bun_bin" \
      bash "$rollback_tool" "${rollback_args[@]}"
)
rollback_status=$?
set -e

now_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)
now_release=$(basename -- "${now_dir:-none}")
if (( rollback_status == 0 )) && [[ "$now_dir" == "$releases_real/$target_release" ]]; then
  if ! record_command set-version "$install_record" "$target_release" >/dev/null 2>&1; then
    printf 'rollback: warning: release %s is running, but %s could not be updated; it still names %s.\n' "$target_release" "$install_record" "$active_release" >&2
  fi
  say "Done: DeckTerm $target_release is running (current -> releases/$target_release). Release $active_release stays installed (previous -> releases/$active_release)."
  say "To return to it: bash $current_link/scripts/rollback.sh $active_release"
  helper_check "$releases_real/$target_release/scripts/broker" "$target_release"
  if [[ -n "$helper_problem" ]]; then
    say "Not checked: the root helper installed on this server was not compared with release $target_release's copy: $helper_problem."
  elif [[ "$helper_state" == newer ]]; then
    # The usual case after a rollback: it still serves this release.
    say "A rollback does not change the root helper: the one installed on this server is release $helper_release's copy, newer than release $target_release's ($helper_names). It still serves release $target_release, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action)."
  elif [[ "$helper_state" == older ]]; then
    say "A rollback does not change the root helper: the one installed on this server is release $helper_release's copy, older than release $target_release's ($helper_names)."
    say "As root, run the root step again from a root-owned copy of release $target_release (docs/install-dedicated-server.md, section 7), then restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart $unit"
  elif [[ "$helper_state" == differs ]]; then
    say "A rollback does not change the root helper: the one installed on this server differs from release $target_release's copy ($helper_names), and it is the copy of no release kept on this server."
    say "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of section 7), nothing is needed. Otherwise (the usual case), as root, run the root step again from a root-owned copy of release $target_release (docs/install-dedicated-server.md, section 7), then restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart $unit"
  elif [[ "$helper_state" == missing ]]; then
    say "The root helper's settings file names this account, but its program deckterm-broker is not installed on this server: as root, run the root step from a root-owned copy of release $target_release (docs/install-dedicated-server.md, section 7), then restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart $unit"
  fi
  exit 0
fi
printf 'rollback: the rollback did not finish (exit %s); current -> releases/%s. install.json is unchanged.\n' "$rollback_status" "$now_release" >&2
printf 'Where the reason is: the lines above name the check that stopped it. When release %s did not start or did not answer ("Rollback target failed health or identity verification" above), the reason is not in these lines but in the service'"'"'s own log: journalctl --user -u %s -n 200 --no-pager\n' "$target_release" "$unit" >&2
printf 'Next: read the lines above; a missing or incompatible schema contract means that release cannot use the current database.\n' >&2
if (( rollback_status == 0 )); then
  exit 1
fi
exit "$rollback_status"
