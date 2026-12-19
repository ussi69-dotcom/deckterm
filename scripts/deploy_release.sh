#!/usr/bin/env bash
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

first_install=0
if [[ $# -eq 2 && "$1" == "--first-install" ]]; then
  first_install=1
  shift
fi

if [[ $# -ne 1 ]]; then
  cat >&2 <<USAGE
Usage: $0 <release-id>
       $0 --first-install <release-id>

Without a flag the driver upgrades a host that already runs DeckTerm: it backs
up the state database, tries the new release on the candidate port, checks the
database shape, switches the current link, restarts the service and rolls back
by itself when a check fails.

--first-install puts the very first release on an empty host, where there is no
database to back up and no earlier release to roll back to. DECKTERM_STATE_DIR
must be set in the shared settings file itself, to an absolute path without a
"$" reference; it is never guessed. The mode is refused when anything shows an
earlier install: a current or previous link (or any file or folder in their
place), a DeckTerm state file in that state folder (deckterm.db and its -wal,
-shm and -journal files, bootstrap-token, state-owner.lock.sqlite, runtime.json,
backups, tmux), or any entry in the schema-contracts folder. It is also refused
when the state folder is the same as, inside or around the releases folder, the
schema-contracts folder, the candidate area or the current or previous link
path; when something already listens on the target port; and when the service
unit is already active. DECKTERM_STATE_DIR must not pass through the deploy
root: once the current link exists the path is resolved again, and a change
stops the run before the service starts. On a host that already has DeckTerm, run the driver
without the flag, or register the install with the installer's --adopt. The
service is started with "start", never "restart". When a first install fails or
is interrupted, it removes only what it created (the current link, the release
folder and the candidate's private state, and stops the service this run
started or tried to start), never the state folder. Running the same command
again with the same release id retries it as long as the service had not yet
written into the state folder. When the service had started and written there
before the failure, the retry is refused, because DeckTerm has already run with
that folder: find out why the service failed in its journal and, only if the
new server holds nothing you need, empty the state folder yourself before you
run the command again.

A release archive made by scripts/build-release.ts carries MANIFEST.sha256 and
its runtime packages in node_modules. When SOURCE_DIR holds that file, the
driver checks every file of SOURCE_DIR against it before it creates anything,
copies the bundled node_modules with the release, checks the copy again and
does not run "bun install"; it also removes group and other write permission
from the copy. A missing, extra or different file, or any symbolic link,
refuses the release before anything is promoted or started. Without the file
the driver installs the packages from the lock file, as it always has, unless
REQUIRE_RELEASE_MANIFEST=1 is set, which refuses such a release.

On its own the manifest catches an incomplete or damaged copy and a file
changed without its manifest line. RELEASE_MANIFEST_SHA256 is the SHA-256 of
MANIFEST.sha256 as it is in the verified archive (the upgrade command
computes it from the archive and passes it). When it is set, both checks also
require the manifest to hash to it, which stops anyone who can write the
incoming folder from changing a file and its manifest line together; it must
be 64 lowercase hex digits and SOURCE_DIR must have a manifest, or the release
is refused before anything changes.
USAGE
  exit 1
fi

release_id=$1
if [[ ! "$release_id" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || \
   [[ "$release_id" == "." ]] || [[ "$release_id" == ".." ]]; then
  echo "Invalid release ID: use one safe path token." >&2
  exit 1
fi

script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
source_dir=${SOURCE_DIR:-$(pwd)}
deploy_root=${DEPLOY_ROOT:-$HOME/apps/deckterm}
releases_dir=${RELEASES_DIR:-"${deploy_root}/releases"}
current_link=${CURRENT_LINK:-"${deploy_root}/current"}
previous_link=${PREVIOUS_LINK:-"${deploy_root}/previous"}
shared_dir=${SHARED_DIR:-"${deploy_root}/shared"}
shared_env=${SHARED_ENV:-"${shared_dir}/.env"}
contracts_dir=${SCHEMA_CONTRACTS_DIR:-"${shared_dir}/schema-contracts"}
target_port=${TARGET_PORT:-4173}
candidate_port=${CANDIDATE_PORT:-4273}
health_path=${HEALTH_PATH:-/api/health}
keep_releases=${KEEP_RELEASES:-5}
systemd_service=${SYSTEMD_SERVICE:-}
systemctl_bin=${SYSTEMCTL_BIN:-systemctl}
flock_bin=${FLOCK_BIN:-$(command -v flock || true)}
xdg_runtime_dir=${XDG_RUNTIME_DIR:-"/run/user/$(id -u)"}
bun_bin=${BUN_BIN:-$(command -v bun || true)}

candidate_pid=""
candidate_root=""
candidate_log=""
current_target=""
current_release=""
had_previous_link=0
original_previous_link=""
release_dir=""
release_created=0
promoted=0

if [[ -z "$bun_bin" ]] && [[ -n "${HOME:-}" ]] && [[ -x "$HOME/.bun/bin/bun" ]]; then
  bun_bin="$HOME/.bun/bin/bun"
fi
if [[ -z "$bun_bin" || ! -x "$bun_bin" ]]; then
  echo "bun binary not found" >&2
  exit 1
fi
if [[ -z "$flock_bin" || ! -x "$flock_bin" ]]; then
  echo "flock binary not found" >&2
  exit 1
fi
export PATH="$(dirname "$bun_bin"):$PATH"

if [[ ! "$target_port" =~ ^[0-9]+$ ]] || [[ ! "$candidate_port" =~ ^[0-9]+$ ]]; then
  echo "TARGET_PORT and CANDIDATE_PORT must be numeric." >&2
  exit 1
fi
if [[ ! "$keep_releases" =~ ^[1-9][0-9]*$ ]]; then
  echo "KEEP_RELEASES must be a positive integer." >&2
  exit 1
fi
if [[ ! -d "$source_dir" ]]; then
  echo "Source directory not found: $source_dir" >&2
  exit 1
fi
# The source folder is read again after a change of folder (the manifest check
# runs from the driver's own folder), where a relative path would name another
# folder. Made absolute once, against the folder the driver was started in.
# -P: links are followed before ".." is applied, as the folder test above and
# every later read of the path do; the shell's own way would cut "link/.."
# first and could land in another folder. "./" keeps a name that starts with a
# dash a name. The path is printed with a slash after it and the slash is cut
# again, so a name that ends in a line feed keeps it.
if [[ "$source_dir" != /* ]]; then
  source_dir=$(cd -Pe -- "./$source_dir" && printf '%s/' "$PWD")
  source_dir=${source_dir%/}
fi
# The settings file is used after changes of folder (the backup, the first
# install's state question, the trial server) and the release's .env link
# points to it as written, so a relative path would name another file in each
# place. Refused before anything is created or read through it.
if [[ "$shared_env" != /* ]]; then
  echo "Refused: the shared settings file $shared_env is not an absolute path; set SHARED_ENV (or DEPLOY_ROOT or SHARED_DIR) to an absolute path. Nothing was changed." >&2
  exit 1
fi
if [[ ! -f "$shared_env" ]]; then
  echo "Shared environment file not found: $shared_env" >&2
  exit 1
fi

mkdir -p "$releases_dir" "$shared_dir" "$contracts_dir"
releases_dir=$(cd "$releases_dir" && pwd -P)
shared_dir=$(cd "$shared_dir" && pwd -P)
contracts_dir=$(cd "$contracts_dir" && pwd -P)
chmod 700 "$contracts_dir"
release_dir="${releases_dir}/${release_id}"

# The script process owns descriptor 9 for its full lifetime. Long-lived
# candidate/service children explicitly close it before exec, so the lock
# cannot survive this script's cleanup or crash through a descendant.
release_lock="${shared_dir}/.release-operation.lock"
if [[ -L "$release_lock" ]] || [[ -e "$release_lock" && ! -f "$release_lock" ]]; then
  echo "Release-operation lock path is unsafe." >&2
  exit 1
fi
exec 9>>"$release_lock"
chmod 600 "$release_lock"
if ! "$flock_bin" --nonblock 9; then
  echo "Another DeckTerm deployment or rollback is already running." >&2
  exit 75
fi

trusted_backup_tool="${script_dir}/backup-state.ts"
trusted_restore_tool="${script_dir}/restore-state.ts"
trusted_release_tool="${script_dir}/release-state.ts"
trusted_health_waiter="${script_dir}/wait_for_health.sh"
for trusted_tool in \
  "$trusted_backup_tool" "$trusted_restore_tool" \
  "$trusted_release_tool" "$trusted_health_waiter"; do
  if [[ ! -f "$trusted_tool" || -L "$trusted_tool" ]]; then
    echo "Trusted release tool is missing or unsafe: $trusted_tool" >&2
    exit 1
  fi
done

# Starts a trusted tool with nothing from the folder this driver was started
# in: Bun would load a .env from that folder and run the preload entries of a
# bunfig.toml there. A start that needs the settings names the file instead
# (--env-file="$shared_env") and also carries --config=/dev/null.
run_trusted() {
  "$bun_bin" --no-env-file --config=/dev/null "$@"
}

# ── Release archive with a manifest (installer plan, slice 12) ───────────
# Only when SOURCE_DIR holds MANIFEST.sha256 (a file, a link or anything else
# at that name). The checker is this driver's own copy, never the incoming
# release's. Without the file nothing below runs and the driver works as it
# always has, unless REQUIRE_RELEASE_MANIFEST=1 says that this release must be
# an archive with a manifest (so a manifest removed from it cannot turn it
# into an unchecked commit archive).
#
# What the check guards against: without RELEASE_MANIFEST_SHA256 the manifest
# catches an incomplete or damaged copy and a change of a file alone; someone
# who can write the incoming folder can change a file and its manifest line
# together. RELEASE_MANIFEST_SHA256, the SHA-256 of MANIFEST.sha256 as it is in
# the verified archive, held outside the folder, closes that: both checks then
# also require the manifest's own bytes to hash to it. When the variable is set
# at all (even empty) it must be 64 lowercase hex digits and the source must
# have a manifest.
release_manifest=0
trusted_manifest_tool="${script_dir}/release-manifest.ts"
release_manifest_pin=()
# rsync options for an archive's copy: no file or folder of the release is ever
# created writable by its group or by other accounts (modes come from the
# incoming folder). Empty without a manifest, so that path runs the same rsync
# as before.
release_rsync_modes=()
if [[ -n "${RELEASE_MANIFEST_SHA256+set}" ]]; then
  if [[ ! "$RELEASE_MANIFEST_SHA256" =~ ^[0-9a-f]{64}$ ]]; then
    echo "Release ${release_id} refused: RELEASE_MANIFEST_SHA256 must be the SHA-256 of MANIFEST.sha256, 64 lowercase hex digits. Nothing was changed." >&2
    exit 1
  fi
  release_manifest_pin=(--manifest-sha256 "$RELEASE_MANIFEST_SHA256")
fi
if [[ -e "$source_dir/MANIFEST.sha256" || -L "$source_dir/MANIFEST.sha256" ]]; then
  release_manifest=1
  release_rsync_modes=(--chmod=go-w)
  if [[ ! -f "$trusted_manifest_tool" || -L "$trusted_manifest_tool" ]]; then
    echo "Trusted release tool is missing or unsafe: $trusted_manifest_tool" >&2
    exit 1
  fi
elif [[ "${REQUIRE_RELEASE_MANIFEST:-}" == "1" ]]; then
  echo "Release ${release_id} refused: REQUIRE_RELEASE_MANIFEST=1, but $source_dir has no MANIFEST.sha256. Nothing was changed." >&2
  exit 1
elif (( ${#release_manifest_pin[@]} > 0 )); then
  echo "Release ${release_id} refused: RELEASE_MANIFEST_SHA256 is set, but $source_dir has no MANIFEST.sha256. Nothing was changed." >&2
  exit 1
fi

# Exits when the folder differs from its MANIFEST.sha256 in any way (or, with
# RELEASE_MANIFEST_SHA256, when the manifest itself is not the expected one).
# Run from this driver's own folder, with no .env file loaded and no
# bunfig.toml read.
verify_release_manifest() {
  if ! (cd "$script_dir" && run_trusted "$trusted_manifest_tool" verify "$1" "${release_manifest_pin[@]}"); then
    echo "Release ${release_id} refused: $2 does not match its MANIFEST.sha256. Nothing was promoted or started." >&2
    exit 1
  fi
}

is_direct_release_dir() {
  local target=$1
  [[ -d "$target" ]] || return 1
  local resolved
  resolved=$(cd "$target" && pwd -P) || return 1
  [[ "$(dirname "$resolved")" == "$releases_dir" ]]
}

read_release_marker() {
  local target=$1
  local marker="${target}/RELEASE_ID"
  [[ -f "$marker" && ! -L "$marker" ]] || return 1
  local value
  value=$(<"$marker")
  [[ "$value" =~ ^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$ ]] || return 1
  printf '%s' "$value"
}

stop_candidate() {
  # Explicit status: a bare return inside the EXIT trap returns the status of
  # the command before the trap (the failing exit), which set -e then turns
  # into an early exit that skips the rest of cleanup.
  if [[ -z "$candidate_pid" ]]; then
    return 0
  fi
  if kill -0 "$candidate_pid" 2>/dev/null; then
    kill -TERM "$candidate_pid" 2>/dev/null || true
    for _attempt in $(seq 1 50); do
      if ! kill -0 "$candidate_pid" 2>/dev/null; then
        break
      fi
      sleep 0.1
    done
    if kill -0 "$candidate_pid" 2>/dev/null; then
      kill -KILL "$candidate_pid" 2>/dev/null || true
    fi
  fi
  wait "$candidate_pid" 2>/dev/null || true
  candidate_pid=""
}

candidate_is_running() {
  [[ -n "$candidate_pid" ]] || return 1
  kill -0 "$candidate_pid" 2>/dev/null || return 1
  local state
  state=$(ps -o stat= -p "$candidate_pid" 2>/dev/null || true)
  [[ -n "$state" && "$state" != Z* ]]
}

remove_candidate_root() {
  if [[ -z "$candidate_root" ]]; then
    return 0
  fi
  if [[ -d "$candidate_root" ]] && \
     [[ "$(dirname "$candidate_root")" == "$shared_dir" ]] && \
     [[ "$(basename "$candidate_root")" == ".candidate-${release_id}."* ]]; then
    rm -rf -- "$candidate_root"
  else
    echo "Refusing unsafe candidate cleanup path: $candidate_root" >&2
  fi
  candidate_root=""
  candidate_log=""
}

# ── First-install mode (--first-install) ─────────────────────────────────
# Only used with the flag. These record what this run created, so cleanup
# removes exactly that and nothing that was there before.
first_install_linked=0
first_install_started=0
first_install_start_pending=0
first_install_contract=""
first_install_contract_created=0

first_install_refuse() {
  echo "First install refused: $1. Nothing was deleted." >&2
  exit 1
}

first_install_refuse_found() {
  echo "First install refused: $1. This host already has (or had) DeckTerm: run this driver without --first-install to upgrade it, or register it with the installer's --adopt. Nothing was deleted." >&2
  exit 1
}

# The state folder holds what DeckTerm writes when it runs. Besides an earlier
# install, that is also what an earlier first install leaves when its service
# started and wrote there before the run failed: cleanup never touches the
# state folder, so the same command cannot simply be run again.
first_install_refuse_state() {
  local journal="its journal"
  if [[ -n "$systemd_service" ]]; then
    journal="its journal (journalctl --user -u $systemd_service)"
  fi
  echo "First install refused: found $1, so DeckTerm has already run with the state folder $2. If an earlier first install on this host failed after the service had started, find out why in $journal and, only if this new server holds nothing you need, empty the state folder yourself, then run the same command again. Otherwise this host already has (or had) DeckTerm: run this driver without --first-install to upgrade it, or register it with the installer's --adopt. Nothing was deleted." >&2
  exit 1
}

# First install does not guess the state folder: the service may get another
# HOME than this driver, so the default HOME/.deckterm could name the wrong
# folder. DECKTERM_STATE_DIR must be set in the shared settings file itself,
# without a "$" reference (Bun would expand it, an unknown name to nothing),
# and Bun, reading only that file under an empty environment, must give an
# absolute path. Nothing is inherited and nothing is defaulted; anything else
# is "cannot tell", which refuses.
first_install_state_dir() {
  local value state_line='^[[:space:]]*(export[[:space:]]+)?DECKTERM_STATE_DIR[[:space:]]*='
  grep -Eq "$state_line" "$shared_env" || return 1
  if grep -E "$state_line" "$shared_env" | grep -q '[$]'; then
    return 1
  fi
  value=$(
    cd "$script_dir/.." &&
      env -i PATH="$PATH" \
        "$bun_bin" --env-file="$shared_env" --config=/dev/null --eval \
        'process.stdout.write((process.env.DECKTERM_STATE_DIR || "") + ".");'
  ) || return 1
  value=${value%.}
  [[ "$value" == /* && "$value" != *$'\n'* ]] || return 1
  printf '%s' "$value"
}

# What DeckTerm writes into its state folder when it runs. Any of them shows
# an earlier install (checks) or state worth keeping (cleanup).
first_install_state_names=(
  deckterm.db deckterm.db-wal deckterm.db-shm deckterm.db-journal
  bootstrap-token state-owner.lock.sqlite runtime.json backups tmux
)
# The state folder as given in the settings file and as resolved by the
# checks; kept so the path can be resolved again once the current link exists.
first_install_state_path=""
first_install_state_resolved=""

first_install_state_overlaps() {
  local state=$1 protected=$2
  [[ "$state" == / || "$state" == "$protected" || \
     "$state" == "$protected"/* || "$protected" == "$state"/* ]]
}

# Prints the first place a first install creates or removes that the resolved
# state folder is the same as, inside or around, and succeeds; fails when
# there is none. The link paths are resolved without following the link
# itself, so the answer is the same before and after the link exists.
first_install_state_overlap_found() {
  local state=$1 current_path previous_path
  current_path="$(realpath -m -- "$(dirname "$current_link")")/$(basename "$current_link")"
  previous_path="$(realpath -m -- "$(dirname "$previous_link")")/$(basename "$previous_link")"
  if first_install_state_overlaps "$state" "$releases_dir"; then
    printf 'the releases folder %s' "$releases_dir"
  elif first_install_state_overlaps "$state" "$contracts_dir"; then
    printf 'the schema-contracts folder %s' "$contracts_dir"
  elif first_install_state_overlaps "$state" "$current_path"; then
    printf 'the current link path %s' "$current_path"
  elif first_install_state_overlaps "$state" "$previous_path"; then
    printf 'the previous link path %s' "$previous_path"
  elif [[ "$state" == "$shared_dir"/.candidate-* || \
          "$shared_dir" == "$state" || "$shared_dir" == "$state"/* ]]; then
    printf 'the candidate area %s/.candidate-*' "$shared_dir"
  else
    return 1
  fi
}

# Succeeds when the resolved state folder is this run's release folder or lies
# inside it, and holds something: the folder itself (when it is not the
# release folder) or any file DeckTerm writes into its state folder.
first_install_state_in_release() {
  local state=$1 name
  [[ "$state" == "$release_dir" || "$state" == "$release_dir"/* ]] || return 1
  if [[ "$state" != "$release_dir" ]] && [[ -e "$state" || -L "$state" ]]; then
    return 0
  fi
  for name in "${first_install_state_names[@]}"; do
    if [[ -e "$state/$name" || -L "$state/$name" ]]; then
      return 0
    fi
  done
  return 1
}

first_install_checks() {
  local deploy_root_real current_parent path state_dir state_real name unit_state hit
  deploy_root_real=$(cd "$deploy_root" 2>/dev/null && pwd -P) || \
    first_install_refuse "the deploy root $deploy_root is not a folder"
  current_parent=$(cd "$(dirname "$current_link")" 2>/dev/null && pwd -P) || \
    current_parent=""
  for path in "$releases_dir" "$shared_dir" "$contracts_dir" "$current_parent"; do
    if [[ "$path" != "$deploy_root_real" && "$path" != "$deploy_root_real"/* ]]; then
      first_install_refuse "the releases, shared and schema-contract folders and the current link must all be inside the deploy root $deploy_root_real"
    fi
  done
  for path in "$current_link" "$previous_link"; do
    if [[ -e "$path" || -L "$path" ]]; then
      first_install_refuse_found "$path already exists (a release link, file or folder)"
    fi
  done
  state_dir=$(first_install_state_dir) || \
    first_install_refuse "cannot tell which state folder the service would use: set DECKTERM_STATE_DIR in $shared_env to an absolute path, without a \$ reference"
  # Canonical path, following links of the parts that exist (GNU realpath -m).
  state_real=$(realpath -m -- "$state_dir") || \
    first_install_refuse "cannot resolve the state folder $state_dir"
  if hit=$(first_install_state_overlap_found "$state_real"); then
    first_install_refuse "the state folder $state_dir (resolved: $state_real) is the same as, inside or around $hit, which a first install creates or removes; set DECKTERM_STATE_DIR to a folder outside them"
  fi
  first_install_state_path=$state_dir
  first_install_state_resolved=$state_real
  if [[ -L "$state_dir" && ! -e "$state_dir" ]] || \
     [[ -e "$state_dir" && ! -d "$state_dir" ]]; then
    first_install_refuse "the state folder path $state_dir exists but is not a folder"
  fi
  if [[ -d "$state_dir" && ! -x "$state_dir" ]]; then
    first_install_refuse "cannot look inside the state folder $state_dir"
  fi
  for name in "${first_install_state_names[@]}"; do
    if [[ -e "$state_dir/$name" || -L "$state_dir/$name" ]]; then
      first_install_refuse_state "$state_dir/$name" "$state_dir"
    fi
  done
  # Any entry in the schema-contracts folder is the record of an earlier
  # install. A failed first install removes the contract it wrote, so a retry
  # finds the folder empty again.
  for path in "$contracts_dir"/* "$contracts_dir"/.[!.]* "$contracts_dir"/..?*; do
    if [[ -e "$path" || -L "$path" ]]; then
      first_install_refuse_found "found $path, a schema contract record of an earlier install"
    fi
  done
  # On an empty host nothing listens on the service's port. Something that does
  # would make the service fail after it wrote its state folder, the one failure
  # a retry cannot recover from by itself (the retry then refuses that folder,
  # see first_install_refuse_state).
  if ss -ltnH "sport = :${target_port}" 2>/dev/null | grep -q .; then
    first_install_refuse "something already listens on the target port ${target_port}; stop it or choose another TARGET_PORT"
  fi
  # A unit that already runs (an older hand install, another port) is not this
  # run's to restart or stop. A failing or unknown answer counts as not active.
  if [[ -n "$systemd_service" ]]; then
    unit_state=$(XDG_RUNTIME_DIR="$xdg_runtime_dir" "$systemctl_bin" --user is-active "$systemd_service" 2>/dev/null 9>&- || true)
    case "$unit_state" in
      active|activating|reloading|refreshing|deactivating)
        first_install_refuse "the unit $systemd_service is already $unit_state; stop it, or choose another SYSTEMD_SERVICE"
        ;;
    esac
  fi
}

# Runs from cleanup after a failed or interrupted first install. It stops the
# service only if this run started it, removes the current link only if this
# run made it and it still points at this run's release folder, and removes
# the schema contract only if this run wrote it. It never touches the state
# folder, the previous link or anything that existed before the run.
first_install_cleanup() {
  # "pending" covers a signal that arrives while the start command runs: bash
  # runs the trap only after that command returned, before its result is
  # recorded. The checks proved the unit inactive before this run, so what
  # runs then was started by this run. A start that returned failure is
  # stopped too: a unit with Restart=on-failure would otherwise keep trying to
  # start from the release folder this cleanup removes.
  if (( first_install_started == 1 || first_install_start_pending == 1 )) && \
     [[ -n "$systemd_service" ]]; then
    XDG_RUNTIME_DIR="$xdg_runtime_dir" "$systemctl_bin" --user stop "$systemd_service" 9>&- || true
  fi
  # Second layer behind the check after the link: resolved again here, while
  # the current link may still exist, the state folder may lie in this run's
  # release folder. Then that folder is left in place (the release-folder
  # removal below skips it), with one line; link and contract go as usual.
  local state_now=""
  if [[ -n "$first_install_state_path" ]]; then
    state_now=$(realpath -m -- "$first_install_state_path" 2>/dev/null) || state_now=""
  fi
  if [[ -n "$state_now" ]] && (( release_created == 1 )) && \
     first_install_state_in_release "$state_now"; then
    release_created=0
    echo "First install cleanup: the state folder $first_install_state_path resolves to $state_now, inside the release folder $release_dir, so that folder was left in place; move the state out by hand before you remove it." >&2
  fi
  if (( first_install_linked == 1 )) && [[ -L "$current_link" ]] && \
     [[ "$(readlink "$current_link")" == "$release_dir" ]]; then
    rm -f -- "$current_link"
  fi
  if (( first_install_contract_created == 1 )) && \
     [[ -f "$first_install_contract" && ! -L "$first_install_contract" ]] && \
     [[ "$(dirname "$first_install_contract")" == "$contracts_dir" ]]; then
    rm -f -- "$first_install_contract"
  fi
  # Once no current link names it, the release folder counts as never
  # promoted, so the release-folder removal below takes it away (only when this
  # run created it, and only as a direct child of the releases folder).
  if [[ ! -L "$current_link" ]] || \
     [[ "$(readlink "$current_link")" != "$release_dir" ]]; then
    promoted=0
  fi
  return 0
}

cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  stop_candidate
  if (( status != 0 )) && [[ -n "$candidate_log" && -f "$candidate_log" ]]; then
    echo "Candidate log:" >&2
    sed -n '1,240p' "$candidate_log" >&2 || true
  fi
  remove_candidate_root
  if (( status != 0 && first_install == 1 )); then
    first_install_cleanup
  fi
  if (( status != 0 && release_created == 1 && promoted == 0 )) && \
     [[ -d "$release_dir" ]] && is_direct_release_dir "$release_dir"; then
    rm -rf -- "$release_dir"
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

if (( first_install == 1 )); then
  first_install_checks
fi

if [[ -L "$current_link" ]]; then
  current_target=$(readlink -f "$current_link" || true)
  if [[ -n "$current_target" ]] && ! is_direct_release_dir "$current_target"; then
    echo "Current release is outside the configured releases directory." >&2
    exit 1
  fi
  if [[ -n "$current_target" ]]; then
    current_release=$(read_release_marker "$current_target" || true)
    if [[ -z "$current_release" ]]; then
      echo "Current release has no valid RELEASE_ID marker." >&2
      exit 1
    fi
  fi
fi

# Remember the rollback pointer as it was, so a failed promotion can put it
# back instead of leaving it on the release that is still running.
if [[ -L "$previous_link" ]]; then
  had_previous_link=1
  original_previous_link=$(readlink "$previous_link")
fi

if [[ -e "$release_dir" || -L "$release_dir" ]]; then
  echo "Release already exists: $release_dir" >&2
  exit 1
fi
if (( release_manifest == 1 )); then
  verify_release_manifest "$source_dir" "the incoming folder $source_dir"
fi
mkdir "$release_dir"
release_created=1

rsync -a --delete "${release_rsync_modes[@]}" \
  --exclude '.git' \
  --exclude '.github' \
  --exclude '.worktrees' \
  --exclude '.env' \
  --exclude '.env.local' \
  --exclude '.env.development' \
  --exclude '.env.production' \
  --exclude '.env.test' \
  --exclude 'node_modules' \
  --exclude 'tests/node_modules' \
  --exclude 'tests/test-results' \
  --exclude 'playwright-report' \
  --exclude 'blob-report' \
  --exclude 'test-results' \
  "$source_dir"/ "$release_dir"/

# A release archive: its bundled packages go with it (the copy above leaves
# every node_modules out). The copy is what will run, so it is checked again:
# a file changed after the first check stops here, and with
# RELEASE_MANIFEST_SHA256 also a file changed together with its manifest line.
# Both copies already drop group and other write (--chmod=go-w), so no file
# or folder of the release is ever writable by another account; the chmod
# below is a second line before that check.
if (( release_manifest == 1 )); then
  rsync -a "${release_rsync_modes[@]}" "$source_dir/node_modules/" "$release_dir/node_modules/"
  chmod -R go-w "$release_dir"
  verify_release_manifest "$release_dir" "the copy in $release_dir"
  echo "Release ${release_id}: every file matches its manifest; using its bundled packages, not the package registry."
fi

printf '%s\n' "$release_id" >"$release_dir/RELEASE_ID"
chmod 600 "$release_dir/RELEASE_ID"

# Without a manifest (a commit archive): install from the lock file, as always.
if (( release_manifest == 0 )); then
(
  cd "$release_dir"
  env -i HOME="${HOME:?}" PATH="$PATH" \
    "$bun_bin" --no-env-file install --frozen-lockfile --ignore-scripts
)
fi
ln -sfn "$shared_env" "$release_dir/.env"

if ss -ltnH "sport = :${candidate_port}" 2>/dev/null | grep -q .; then
  echo "Candidate port ${candidate_port} is already in use; refusing release." >&2
  ss -ltnp "sport = :${candidate_port}" 2>/dev/null >&2 || true
  exit 1
fi

# ── First install: the separate path of --first-install ─────────────────
# No live state exists to back up and no earlier release exists to compare
# with or roll back to. The candidate runs on an empty private state folder
# (umask 077, inside the 0700 candidate root, removed with it, so a setup token
# it writes never leaves it); its schema becomes the baseline contract that the
# next normal upgrade checks against. The normal path below is not used.
if (( first_install == 1 )); then
  candidate_root=$(mktemp -d "${shared_dir}/.candidate-${release_id}.XXXXXX")
  chmod 700 "$candidate_root"
  candidate_log="${candidate_root}/candidate.log"
  candidate_state="${candidate_root}/state"
  candidate_capture="${candidate_root}/capture"
  candidate_tmp="${candidate_root}/tmp"
  candidate_workspace="${candidate_root}/workspace"
  mkdir -m 700 "$candidate_state" "$candidate_capture" "$candidate_tmp" \
    "$candidate_workspace"

  candidate_namespace="preflight-${release_id:0:24}-${candidate_port}"
  (
    exec 9>&-
    cd "$release_dir"
    exec env -i \
      HOME="${HOME:?}" \
      PATH="$PATH" \
      TMPDIR="$candidate_tmp" \
      PORT="$candidate_port" \
      HOST="127.0.0.1" \
      DECKTERM_PREFLIGHT=1 \
      DECKTERM_RELEASE="$release_id" \
      DECKTERM_STATE_DIR="$candidate_state" \
      DECKTERM_CAPTURE_ROOT="$candidate_capture" \
      ALLOWED_FILE_ROOTS="$candidate_workspace" \
      DECKTERM_RETENTION_DISABLED=1 \
      TMUX_BACKEND=0 \
      TMUX_SESSION_NAMESPACE="$candidate_namespace" \
      "$bun_bin" --env-file="$shared_env" backend/index.ts
  ) >"$candidate_log" 2>&1 &
  candidate_pid=$!

  candidate_url="http://127.0.0.1:${candidate_port}${health_path}"
  "$trusted_health_waiter" "$candidate_url" 45
  if ! candidate_is_running; then
    echo "Candidate exited after reporting health; refusing release." >&2
    exit 1
  fi
  run_trusted "$trusted_release_tool" health \
    "$candidate_url" "$release_id" preflight >/dev/null
  if ! candidate_is_running; then
    echo "Candidate exited during exact health verification; refusing release." >&2
    exit 1
  fi
  stop_candidate

  first_install_contract="$contracts_dir/${release_id}.json"
  if [[ ! -e "$first_install_contract" && ! -L "$first_install_contract" ]]; then
    first_install_contract_created=1
  fi
  run_trusted "$trusted_release_tool" capture \
    "$candidate_state/deckterm.db" "$release_id" \
    "$first_install_contract" >/dev/null
  remove_candidate_root

  # Marked before the link exists, so an interruption right after ln is
  # cleaned up too; cleanup checks that the link really names this release.
  first_install_linked=1
  ln -sT "$release_dir" "$current_link"
  promoted=1

  # A state path that passes through the new current link resolves differently
  # now. Resolve it again before anything starts: a change, or an overlap with
  # a place cleanup removes, stops here, so no state is ever written there.
  first_install_state_after=$(realpath -m -- "$first_install_state_path") || \
    first_install_state_after=""
  if [[ -z "$first_install_state_after" || \
        "$first_install_state_after" != "$first_install_state_resolved" ]] || \
     first_install_state_overlap_found "$first_install_state_after" >/dev/null; then
    echo "First install stopped: the path of the state folder $first_install_state_path changes once the current link exists (${first_install_state_resolved} before, ${first_install_state_after:-unresolvable} now); DECKTERM_STATE_DIR must not pass through the deploy root. Nothing was started; removing what this run created." >&2
    exit 1
  fi

  if [[ -n "$systemd_service" ]]; then
    first_install_start_pending=1
    if ! XDG_RUNTIME_DIR="$xdg_runtime_dir" "$systemctl_bin" --user start "$systemd_service" 9>&-; then
      # "pending" stays set, so cleanup stops the unit: with Restart=on-failure
      # it would otherwise keep trying to start from a folder cleanup removes.
      echo "First install: starting ${systemd_service} failed for release ${release_id}; removing what this run created." >&2
      exit 1
    fi
    first_install_started=1
    first_install_start_pending=0
  fi

  live_url="http://127.0.0.1:${target_port}${health_path}"
  if ! "$trusted_health_waiter" "$live_url" 45 || \
     ! run_trusted "$trusted_release_tool" health \
        "$live_url" "$release_id" live >/dev/null; then
    echo "First install: live verification failed for release ${release_id}; stopping the service and removing what this run created." >&2
    exit 1
  fi
  echo "Verified: DeckTerm is serving release ${release_id}."
  echo "First install done. A new server keeps its one-time setup token in its own state folder; this driver never reads or prints it."
  exit 0
fi

# This is the only intentional write to production state before promotion. It
# creates a WAL-consistent, hashed and integrity-checked recovery point. The
# candidate receives a restored copy and never opens the live database.
backup_path=$(
  cd "$script_dir/.."
  env -i HOME="${HOME:?}" PATH="$PATH" \
    "$bun_bin" --env-file="$shared_env" --config=/dev/null "$trusted_backup_tool" \
      --use-server-state-default
)
if [[ "$backup_path" != *.db ]]; then
  echo "Backup command did not return a database path." >&2
  exit 1
fi
backup_manifest="${backup_path%.db}.manifest.json"
run_trusted "$trusted_backup_tool" --verify "$backup_manifest" >/dev/null

candidate_root=$(mktemp -d "${shared_dir}/.candidate-${release_id}.XXXXXX")
chmod 700 "$candidate_root"
candidate_log="${candidate_root}/candidate.log"
candidate_state="${candidate_root}/state"
candidate_capture="${candidate_root}/capture"
candidate_tmp="${candidate_root}/tmp"
candidate_workspace="${candidate_root}/workspace"
mkdir -m 700 "$candidate_capture" "$candidate_tmp" "$candidate_workspace"
run_trusted "$trusted_restore_tool" restore \
  "$backup_manifest" "$candidate_state" >/dev/null

baseline_contract="${candidate_root}/baseline-schema.json"
candidate_contract="${candidate_root}/candidate-schema.json"
if [[ -n "$current_release" ]]; then
  run_trusted "$trusted_release_tool" capture \
    "$backup_path" "$current_release" "$baseline_contract" >/dev/null
fi

candidate_namespace="preflight-${release_id:0:24}-${candidate_port}"
(
  exec 9>&-
  cd "$release_dir"
  exec env -i \
    HOME="${HOME:?}" \
    PATH="$PATH" \
    TMPDIR="$candidate_tmp" \
    PORT="$candidate_port" \
    HOST="127.0.0.1" \
    DECKTERM_PREFLIGHT=1 \
    DECKTERM_RELEASE="$release_id" \
    DECKTERM_STATE_DIR="$candidate_state" \
    DECKTERM_CAPTURE_ROOT="$candidate_capture" \
    ALLOWED_FILE_ROOTS="$candidate_workspace" \
    DECKTERM_RETENTION_DISABLED=1 \
    TMUX_BACKEND=0 \
    TMUX_SESSION_NAMESPACE="$candidate_namespace" \
    "$bun_bin" --env-file="$shared_env" backend/index.ts
) >"$candidate_log" 2>&1 &
candidate_pid=$!

candidate_url="http://127.0.0.1:${candidate_port}${health_path}"
"$trusted_health_waiter" "$candidate_url" 45
if ! candidate_is_running; then
  echo "Candidate exited after reporting health; refusing release." >&2
  exit 1
fi
run_trusted "$trusted_release_tool" health \
  "$candidate_url" "$release_id" preflight >/dev/null
if ! candidate_is_running; then
  echo "Candidate exited during exact health verification; refusing release." >&2
  exit 1
fi

# A successful preflight is stopped before any symlink or service change. The
# remaining checks inspect only the verified backup and private migrated copy.
stop_candidate
run_trusted "$trusted_backup_tool" --verify "$backup_manifest" >/dev/null
run_trusted "$trusted_release_tool" capture \
  "$candidate_state/deckterm.db" "$release_id" "$candidate_contract" >/dev/null
if [[ -n "$current_release" ]]; then
  run_trusted "$trusted_release_tool" check-contracts \
    "$baseline_contract" "$current_release" \
    "$candidate_contract" "$release_id" >/dev/null
  current_contract="$contracts_dir/${current_release}.json"
  if [[ -e "$current_contract" || -L "$current_contract" ]]; then
    run_trusted "$trusted_release_tool" check-contracts \
      "$current_contract" "$current_release" \
      "$candidate_contract" "$release_id" >/dev/null
  else
    run_trusted "$trusted_release_tool" capture \
      "$backup_path" "$current_release" "$current_contract" >/dev/null
  fi
fi
run_trusted "$trusted_release_tool" capture \
  "$candidate_state/deckterm.db" "$release_id" \
  "$contracts_dir/${release_id}.json" >/dev/null
remove_candidate_root

restore_previous_link() {
  if (( had_previous_link == 1 )); then
    ln -sfnT "$original_previous_link" "$previous_link"
  elif [[ -L "$previous_link" ]]; then
    rm -f -- "$previous_link"
  fi
}

rollback_live() {
  if [[ -z "$current_target" || -z "$current_release" ]]; then
    echo "No prior release is available for automatic rollback." >&2
    return 1
  fi
  # rollback_live runs as an if condition, where set -e is off: check each step.
  ln -sfnT "$current_target" "$current_link" || return 1
  restore_previous_link || return 1
  if [[ -n "$systemd_service" ]]; then
    if ! XDG_RUNTIME_DIR="$xdg_runtime_dir" "$systemctl_bin" --user restart "$systemd_service" 9>&-; then
      return 1
    fi
  fi
  local rollback_url="http://127.0.0.1:${target_port}${health_path}"
  "$trusted_health_waiter" "$rollback_url" 45 || return 1
  run_trusted "$trusted_release_tool" health \
    "$rollback_url" "$current_release" live >/dev/null
}

if [[ -n "$current_target" ]]; then
  ln -sfnT "$current_target" "$previous_link"
fi
ln -sfnT "$release_dir" "$current_link"
promoted=1

if [[ -n "$systemd_service" ]]; then
  if ! XDG_RUNTIME_DIR="$xdg_runtime_dir" "$systemctl_bin" --user restart "$systemd_service" 9>&-; then
    echo "Restarting ${systemd_service} failed for release ${release_id}; restoring the prior release." >&2
    if rollback_live; then
      # Verified back on the prior release: drop the failed release (cleanup)
      # so the same release ID can be deployed again.
      promoted=0
    else
      echo "Automatic rollback also failed health or identity verification." >&2
    fi
    exit 1
  fi
fi

live_url="http://127.0.0.1:${target_port}${health_path}"
if ! "$trusted_health_waiter" "$live_url" 45 || \
   ! run_trusted "$trusted_release_tool" health \
      "$live_url" "$release_id" live >/dev/null; then
  echo "Live verification failed for release ${release_id}; restoring the prior release." >&2
  if rollback_live; then
    promoted=0
  else
    echo "Automatic rollback also failed health or identity verification." >&2
  fi
  exit 1
fi
echo "Verified: DeckTerm is serving release ${release_id}."

mapfile -t old_releases < <(
  find "$releases_dir" -mindepth 1 -maxdepth 1 -type d -printf '%T@ %p\n' |
    sort -n | cut -d' ' -f2-
)
remaining_releases=${#old_releases[@]}
retained_current=$(readlink -f "$current_link" 2>/dev/null || true)
retained_previous=$(readlink -f "$previous_link" 2>/dev/null || true)
for old_release in "${old_releases[@]}"; do
  (( remaining_releases <= keep_releases )) && break
  if is_direct_release_dir "$old_release" && \
     [[ "$old_release" != "$retained_current" ]] && \
     [[ "$old_release" != "$retained_previous" ]]; then
    rm -rf -- "$old_release"
    ((remaining_releases--))
  fi
done
