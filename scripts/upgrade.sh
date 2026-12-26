#!/usr/bin/env bash
# DeckTerm upgrade for a server set up by scripts/install.sh (installer plan,
# slice 13). Run it as the account DeckTerm runs under, from the running
# release:
#
#   bash ~/apps/deckterm/current/scripts/upgrade.sh <version> [--require-attestation] [--with-installed-bun]
#   bash ~/apps/deckterm/current/scripts/upgrade.sh --archive <deckterm-<version>.tar.gz> \
#     --sums <SHA256SUMS> [--require-attestation] [--with-installed-bun]
#
# What it does, in this order, and nothing out of order:
#   1. gets the release archive and SHA256SUMS: downloads both from the
#      project's GitHub release, or copies the two files given with --archive
#      and --sums (a server without internet access) into a private folder;
#   2. checks the archive's SHA-256 against SHA256SUMS;
#   3. checks the archive's provenance attestation with "gh attestation verify"
#      when the GitHub CLI is installed and signed in; --require-attestation
#      makes that check mandatory;
#   4. reads the archive's member list and refuses any link, device or other
#      special file, any absolute path, any ".." and anything outside the one
#      top folder deckterm-<version>/, and an archive without MANIFEST.sha256;
#      then reads the archive's .bun-version and refuses when the Bun in ~/.bun
#      is not exactly the version it names (the driver tries the release with
#      that Bun and the service starts it; a release is tested on the Bun it
#      names); --with-installed-bun upgrades with the installed Bun anyway;
#   5. unpacks into ~/apps/deckterm/incoming/<version>;
#   6. runs the RUNNING release's own driver (scripts/deploy_release.sh of the
#      release "current" points to, never the incoming one's) with
#      REQUIRE_RELEASE_MANIFEST=1, the SHA-256 of the archive's own manifest
#      (RELEASE_MANIFEST_SHA256, read from the checked archive file, not from
#      the unpacked folder), and the port, trial port and unit from
#      shared/install.json.
# Nothing is unpacked before steps 2 to 4 pass. A refusal leaves incoming,
# releases and current as they were; the unpacked copy of this run is removed
# when the run ends, whatever the outcome (the driver copies what it installs).
# No value from the archive or the network reaches a command unquoted.
#
# The root helper of per-user isolation lives outside the release
# (docs/install-dedicated-server.md, section 7), so an upgrade does not change
# it. When its settings file names this account, the end of the run compares it
# with the new release's copy (after a success) or with the incoming copy
# (when the driver stops) and says what is left for an administrator. It only
# prints: it never runs the root step or sudo, and its outcome never changes
# this command's exit status.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

readonly release_repo="ussi69-dotcom/deckterm"
readonly release_base_url="https://github.com/${release_repo}/releases/download"
readonly release_workflow="${release_repo}/.github/workflows/release.yml"
readonly release_id_pattern='^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$'

usage() {
  cat <<USAGE
Usage: $0 <version> [--require-attestation] [--with-installed-bun]
       $0 --archive <deckterm-<version>.tar.gz> --sums <SHA256SUMS> [--require-attestation] [--with-installed-bun]

Upgrades this server's DeckTerm (set up by scripts/install.sh) to a published
release. With a version it downloads deckterm-<version>.tar.gz and SHA256SUMS
from https://github.com/${release_repo}/releases; with --archive and --sums it
uses files you copied in. It checks the checksum, the provenance attestation
when the GitHub CLI (gh) is installed and signed in (--require-attestation:
refuse without that check), and every name in the archive, unpacks it into
~/apps/deckterm/incoming/<version> and hands over to the running release's own
release driver, which backs up the database, tries the new release on the trial
port and switches only when it answers. Ports and the unit come from
~/apps/deckterm/shared/install.json.

The release is tried and started with the Bun in ~/.bun. When that is not
exactly the version the release names in its .bun-version file, upgrade.sh
refuses before it unpacks anything: install that Bun first, then run this
command again. --with-installed-bun upgrades with the installed Bun anyway.

upgrade.sh only installs a release this server does not have yet and that is
not older than the running one. To go back to an earlier release, use
scripts/rollback.sh.
USAGE
}

say() { printf '%s\n' "$*"; }

# Before anything is unpacked: nothing to undo. After step 5 the cleanup
# removes the unpacked folder before the script exits.
refuse() {
  printf 'upgrade: refused: %s\n' "$1" >&2
  printf 'Nothing was installed: the incoming and releases folders and the current link are as they were.\n' >&2
  if [[ -n "${2:-}" ]]; then
    printf 'Next: %s\n' "$2" >&2
  fi
  exit 1
}

usage_error() {
  printf 'upgrade: %s\n' "$1" >&2
  usage >&2
  exit 2
}

# ── Arguments ─────────────────────────────────────────────────────────────
version=""
archive_arg=""
sums_arg=""
archive_given=0
sums_given=0
require_attestation=0
with_installed_bun=0
while (( $# > 0 )); do
  case "$1" in
    --archive)
      (( $# >= 2 )) || usage_error "--archive needs a file"
      (( archive_given == 0 )) || usage_error "--archive is given twice"
      archive_arg=$2; archive_given=1; shift 2 ;;
    --sums)
      (( $# >= 2 )) || usage_error "--sums needs a file"
      (( sums_given == 0 )) || usage_error "--sums is given twice"
      sums_arg=$2; sums_given=1; shift 2 ;;
    --require-attestation)
      require_attestation=1; shift ;;
    --with-installed-bun)
      with_installed_bun=1; shift ;;
    -h|--help)
      usage; exit 0 ;;
    -*)
      usage_error "unknown option" ;;
    *)
      [[ -z "$version" ]] || usage_error "give one version"
      version=$1; shift ;;
  esac
done

if (( archive_given != sums_given )); then
  usage_error "--archive and --sums go together: the archive and the SHA256SUMS file published beside it"
fi
if (( archive_given == 1 )); then
  archive_base=$(basename -- "$archive_arg")
  if [[ ! "$archive_base" =~ ^deckterm-(.+)\.tar\.gz$ ]]; then
    usage_error "the archive must keep its published name, deckterm-<version>.tar.gz"
  fi
  archive_version=${BASH_REMATCH[1]}
  if [[ -n "$version" && "${version#v}" != "$archive_version" ]]; then
    usage_error "the version given and the archive's name do not match"
  fi
  version=$archive_version
fi
if [[ -z "$version" ]]; then
  usage_error "name the version to install, or give --archive and --sums"
fi
# A tag name (v1.2.3) is accepted for the version it names.
if [[ "$version" =~ ^v[0-9] ]]; then
  version=${version#v}
fi
if [[ ! "$version" =~ $release_id_pattern ]]; then
  usage_error "the version may hold only letters, digits, dots, dashes and underscores"
fi
archive_name="deckterm-${version}.tar.gz"
top="deckterm-${version}"

# ── This server ───────────────────────────────────────────────────────────
if [[ "${EUID}" -eq 0 ]]; then
  refuse "upgrade.sh never runs as root" "run it as the account DeckTerm runs under."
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
shared_env="$shared_dir/.env"
contracts_dir="$shared_dir/schema-contracts"
install_record="$shared_dir/install.json"
incoming_dir="$deploy_root/incoming"
incoming_version_dir="$incoming_dir/$version"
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
  refuse "Bun is not installed in ~/.bun, where the installer put it" "install the Bun version the running release names in .bun-version, as the install guide says."
fi
for tool_name in tar sha256sum; do
  command -v "$tool_name" >/dev/null 2>&1 || refuse "the command $tool_name is missing" "install it from the distribution."
done
if ! tar --version 2>/dev/null | grep -q 'GNU tar'; then
  refuse "tar is not GNU tar, whose member listing this check reads" "install GNU tar (the tar package of Debian and Ubuntu)."
fi
systemctl_bin=$(command -v systemctl || true)
flock_bin=$(command -v flock || true)
if [[ -z "$systemctl_bin" || -z "$flock_bin" ]]; then
  refuse "systemctl or flock is missing, and the release driver needs both"
fi

# install.json is read by scripts/install-record.ts: only the installer's
# record passes, and only checked values come back (a release id, two port
# numbers, the unit name). Run from this release's folder, no .env loaded.
record_command() {
  (cd "$script_dir/.." && "$bun_bin" --no-env-file --no-install "$script_dir/install-record.ts" "$@")
}
# The root helper's lines (helper_check) are shared with rollback.sh. Loading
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
  refuse "this server has no install record DeckTerm's installer wrote ($record_text)" "upgrade.sh works only on a server set up by scripts/install.sh (or registered with its --adopt)."
fi
mapfile -t record_values <<<"$record_text"
target_port=${record_values[1]:-}
candidate_port=${record_values[2]:-}
unit=${record_values[3]:-}
if [[ ! "$target_port" =~ ^[0-9]+$ || ! "$candidate_port" =~ ^[0-9]+$ || -z "$unit" ]]; then
  refuse "the install record could not be read"
fi

# The running release: what "current" points to, a folder directly in releases/.
releases_real=$(cd "$releases_dir" 2>/dev/null && pwd -P) || \
  refuse "there is no releases folder at $releases_dir"
active_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)
if [[ -z "$active_dir" || ! -d "$active_dir" || "$(dirname "$active_dir")" != "$releases_real" ]]; then
  refuse "the current link $current_link does not point to a release folder in $releases_dir"
fi
active_release=""
if [[ -f "$active_dir/RELEASE_ID" && ! -L "$active_dir/RELEASE_ID" ]]; then
  active_release=$(<"$active_dir/RELEASE_ID")
fi
if [[ ! "$active_release" =~ $release_id_pattern ]]; then
  refuse "the running release has no valid RELEASE_ID file"
fi
driver="$active_dir/scripts/deploy_release.sh"
if [[ ! -f "$driver" || -L "$driver" ]]; then
  refuse "the running release $active_release has no release driver (scripts/deploy_release.sh)"
fi
if ! grep -q 'REQUIRE_RELEASE_MANIFEST' "$driver"; then
  refuse "the running release $active_release has a release driver from before release archives: it would install the packages from the registry instead of checking the archive's manifest" "upgrade this server once the way it was installed, from a checkout of a newer release."
fi

say "DeckTerm upgrade to release $version: unit $unit, port $target_port, trial port $candidate_port (from $install_record)."
say "Running now: release $active_release (current -> releases/$active_release)."

if [[ "$version" == "$active_release" ]]; then
  refuse "release $version is already the running release, so there is nothing to upgrade" "nothing; to go back to an earlier release use scripts/rollback.sh."
fi
if [[ -e "$releases_dir/$version" || -L "$releases_dir/$version" ]]; then
  refuse "release $version is already installed on this server ($releases_dir/$version), though it is not the running one; upgrade.sh only installs a release this server does not have, and downgrades go through rollback.sh" "to switch back to it, run: bash $current_link/scripts/rollback.sh $version"
fi
# Only two published versions are ordered. A release installed from a checkout
# (a version and a commit) is neither older nor newer than another, so this
# check refuses nothing on a server that runs one.
if record_command older "$version" "$active_release" >/dev/null 2>&1; then
  refuse "release $version is older than the running release $active_release; upgrade.sh only moves forward, downgrades go through rollback.sh" "to go back to a release this server still has, run: bash $current_link/scripts/rollback.sh <release> (without a release it goes back to the previous one)."
fi
if [[ -e "$incoming_version_dir" || -L "$incoming_version_dir" ]]; then
  refuse "$incoming_version_dir already exists, left by an earlier run that was interrupted" "look at it, remove it (rm -r $incoming_version_dir) and run this command again."
fi

# ── Cleanup: the private work folder always; incoming/<version> and incoming
# itself only when this run made them. ────────────────────────────────────
work_dir=""
incoming_created=0
incoming_version_created=0
cleanup() {
  local status=$?
  trap - EXIT INT TERM HUP
  if [[ -n "$work_dir" && -d "$work_dir" ]]; then
    rm -rf -- "$work_dir"
  fi
  if (( incoming_version_created == 1 )) && [[ -d "$incoming_version_dir" && ! -L "$incoming_version_dir" ]]; then
    # An archive may hold a folder without write permission; make the copy
    # removable first, or it would block the next attempt at this version.
    chmod -R u+rwX -- "$incoming_version_dir" 2>/dev/null || true
    rm -rf -- "$incoming_version_dir"
  fi
  if (( incoming_created == 1 )); then
    rmdir -- "$incoming_dir" 2>/dev/null || true
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
trap 'exit 129' HUP

work_dir=$(mktemp -d "${TMPDIR:-/tmp}/deckterm-upgrade.XXXXXX")
chmod 700 "$work_dir"
work_archive="$work_dir/$archive_name"
work_sums="$work_dir/SHA256SUMS"

# ── 1. The archive and SHA256SUMS, copied into the private work folder ─────
if (( archive_given == 1 )); then
  say "Step 1 of 6: using the copied-in files $archive_arg and $sums_arg."
  if [[ ! -f "$archive_arg" || ! -f "$sums_arg" ]]; then
    refuse "the archive or the checksum file given is not a readable file"
  fi
  cp -- "$archive_arg" "$work_archive"
  cp -- "$sums_arg" "$work_sums"
else
  say "Step 1 of 6: downloading $archive_name and SHA256SUMS from the GitHub release v$version."
  command -v curl >/dev/null 2>&1 || refuse "curl is missing, so nothing can be downloaded" "install curl, or copy the files in and use --archive and --sums."
  for asset in "$archive_name" SHA256SUMS; do
    if [[ "$asset" == SHA256SUMS ]]; then asset_file=$work_sums; else asset_file=$work_archive; fi
    if ! curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
        --output "$asset_file" "$release_base_url/v$version/$asset"; then
      refuse "the download of $asset for release v$version failed" "check that the release v$version exists on https://github.com/$release_repo/releases and that this server can reach GitHub, or copy the files in and use --archive and --sums."
    fi
  done
fi

# ── 2. Checksum ───────────────────────────────────────────────────────────
say "Step 2 of 6: checking the archive's SHA-256 against SHA256SUMS."
if (( $(stat -c %s -- "$work_sums") > 65536 )); then
  refuse "the SHA256SUMS file is larger than 64 KiB, so it is not the one the release publishes"
fi
expected_sha=""
matches=0
while IFS= read -r line || [[ -n "$line" ]]; do
  line=${line%$'\r'}
  if [[ "$line" =~ ^([0-9a-f]{64})\ [\ *](.+)$ && "${BASH_REMATCH[2]}" == "$archive_name" ]]; then
    expected_sha=${BASH_REMATCH[1]}
    matches=$((matches + 1))
  fi
done <"$work_sums"
if (( matches != 1 )); then
  refuse "SHA256SUMS does not list $archive_name exactly once" "use the SHA256SUMS file published with release v$version."
fi
actual_sha=$(sha256sum -- "$work_archive")
actual_sha=${actual_sha%% *}
if [[ "$actual_sha" != "$expected_sha" ]]; then
  refuse "the SHA-256 of $archive_name is $actual_sha, but SHA256SUMS lists $expected_sha: the file is damaged or not the published release" "download the archive and SHA256SUMS again, or copy them in again."
fi
say "Checked: the SHA-256 of $archive_name matches SHA256SUMS ($actual_sha)."

# ── 3. Attestation ────────────────────────────────────────────────────────
say "Step 3 of 6: checking the provenance attestation (which workflow built the archive)."
# "Signed in" means gh holds a login for github.com: "gh auth token" for that
# host succeeds. (The overall "gh auth status" also fails when some other
# account or host gh knows is stale, and the check would then be skipped
# although it could run.) A gh too old to know "auth token" is asked for its
# status on github.com instead. With a login the check always runs, and a
# failed check refuses.
gh_bin=$(command -v gh || true)
gh_usable=0
if [[ -n "$gh_bin" ]] && {
  GH_PROMPT_DISABLED=1 "$gh_bin" auth token --hostname github.com >/dev/null 2>&1 ||
    GH_PROMPT_DISABLED=1 "$gh_bin" auth status --hostname github.com >/dev/null 2>&1
}; then
  gh_usable=1
fi
if (( gh_usable == 1 )); then
  if ! GH_PROMPT_DISABLED=1 "$gh_bin" attestation verify "$work_archive" \
      --repo "$release_repo" \
      --signer-workflow "$release_workflow" \
      --source-ref "refs/tags/v$version" \
      --deny-self-hosted-runners >"$work_dir/attestation.log" 2>&1; then
    sed -n '1,20p' "$work_dir/attestation.log" >&2 || true
    refuse "gh could not verify that $archive_name was built by the release workflow of $release_repo from the tag v$version" "use only an archive published on https://github.com/$release_repo/releases; if this server cannot reach GitHub, check the archive on a machine that can (gh attestation verify $archive_name --repo $release_repo) and copy it in."
  fi
  say "Checked: the attestation shows $archive_name was built by $release_workflow from the tag v$version."
elif (( require_attestation == 1 )); then
  if [[ -z "$gh_bin" ]]; then
    refuse "--require-attestation was given, but the GitHub CLI (gh) is not installed, so the attestation cannot be checked" "install gh and sign it in (gh auth login), or check the archive on another machine with gh attestation verify."
  fi
  refuse "--require-attestation was given, but gh is not signed in to github.com, so the attestation cannot be checked" "run gh auth login as this account, or check the archive on another machine with gh attestation verify."
else
  if [[ -z "$gh_bin" ]]; then
    say "Not checked: the GitHub CLI (gh) is not installed. The checksum shows the file is complete, not who built it; use --require-attestation on a company server."
  else
    say "Not checked: gh is installed but not signed in to github.com. The checksum shows the file is complete, not who built it; use --require-attestation on a company server."
  fi
fi

# ── 4. Member list, before anything is unpacked ───────────────────────────
say "Step 4 of 6: checking every name in the archive before unpacking it."
if ! LC_ALL=C tar --list --verbose --numeric-owner --quoting-style=c --gzip \
    --file="$work_archive" >"$work_dir/members.txt" 2>"$work_dir/members.err"; then
  refuse "the archive cannot be read as a gzip-compressed tar file"
fi
declare -A seen_members=()
member_count=0
manifest_member=0
runtime_member=0
while IFS= read -r line; do
  # GNU tar, C quoting: <type><mode> <uid>/<gid> <size> <date> <time> "<name>"...
  # A name with any escape (a quote, a backslash, a control or non-ASCII
  # byte) shows a backslash and is refused.
  if [[ ! "$line" =~ ^(.)[^\"]*\"([^\"\\]*)\"(.*)$ ]]; then
    refuse "the archive holds a name this check does not accept (a quote, backslash, control character or non-ASCII byte)"
  fi
  kind=${BASH_REMATCH[1]}
  name=${BASH_REMATCH[2]}
  case "$kind" in
    -|d) ;;
    *) refuse "the archive holds a member that is not a regular file or folder (a link, device or other special file)" ;;
  esac
  if [[ "$name" == /* ]]; then
    refuse "the archive holds an absolute path"
  fi
  path=${name%/}
  # A second slash at the end or two in a row is an empty part (the split
  # below would drop one at the end).
  if [[ "$path" == */ || "$path" == *//* ]]; then
    refuse "the archive holds a path with an empty, \".\" or \"..\" part"
  fi
  if [[ "$path" != "$top" && "$path" != "$top"/* ]]; then
    refuse "the archive holds a path outside its one top folder $top/"
  fi
  IFS=/ read -r -a parts <<<"$path"
  for part in "${parts[@]}"; do
    if [[ -z "$part" || "$part" == "." || "$part" == ".." ]]; then
      refuse "the archive holds a path with an empty, \".\" or \"..\" part"
    fi
  done
  if [[ -n "${seen_members[$path]+set}" ]]; then
    refuse "the archive holds the same path twice"
  fi
  seen_members[$path]=1
  member_count=$((member_count + 1))
  if [[ "$path" == "$top/MANIFEST.sha256" ]]; then
    [[ "$kind" == "-" ]] || refuse "the archive's MANIFEST.sha256 is not a regular file"
    manifest_member=1
  fi
  if [[ "$path" == "$top/.bun-version" && "$kind" == "-" ]]; then
    runtime_member=1
  fi
done <"$work_dir/members.txt"
if (( member_count == 0 )); then
  refuse "the archive is empty"
fi
if (( manifest_member == 0 )); then
  refuse "the archive has no $top/MANIFEST.sha256, so it is not a release archive" "use the deckterm-<version>.tar.gz published on the release page."
fi
# The manifest's own SHA-256, read straight out of the checked archive file,
# not from an unpacked copy: the driver then accepts only that manifest.
manifest_sha=""
if manifest_sha=$(tar --extract --gzip --to-stdout --file="$work_archive" -- "$top/MANIFEST.sha256" | sha256sum); then
  manifest_sha=${manifest_sha%% *}
fi
if [[ ! "$manifest_sha" =~ ^[0-9a-f]{64}$ ]]; then
  refuse "the archive's MANIFEST.sha256 could not be read"
fi
say "Checked: $member_count names, all regular files and folders inside $top/, no link; its MANIFEST.sha256 has the SHA-256 $manifest_sha."

# The Bun the release names (runtime_named), read like the manifest straight
# out of the checked archive file. The driver tries the release with the Bun in
# ~/.bun and the service starts that one, and a release is tested on exactly
# the Bun it names. With another version installed this command refuses here,
# before anything is unpacked, unless --with-installed-bun was given. (These
# variables have no "bun" in their names: scripts/start-folder.test.ts reads
# such a word, where a command can start, as a start of Bun.)
#
# One version number and nothing else: in the C locale [0-9] is the ten ASCII
# digits only, and a length is a count of bytes.
is_version_number() {
  local LC_ALL=C
  (( ${#1} <= 32 )) && [[ "$1" =~ ^[0-9]+\.[0-9]+\.[0-9]+$ ]]
}
# Sets version_read to the version number a file holds, or to nothing. The file
# must be that number and nothing else, with or without one line feed after
# it. Compared as bytes: a NUL the shell dropped, a space, a carriage return, a
# second line or a second line feed cannot pass. Never fails: when a step
# cannot run, nothing was read.
read_version_file() {
  local file=$1 line="" sum="" sum_with_lf="" sum_without_lf=""
  version_read=""
  IFS= read -r line <"$file" 2>/dev/null || true
  is_version_number "$line" || return 0
  sum=$(sha256sum <"$file" 2>/dev/null) || return 0
  sum_with_lf=$(printf '%s\n' "$line" | sha256sum 2>/dev/null) || return 0
  sum_without_lf=$(printf '%s' "$line" | sha256sum 2>/dev/null) || return 0
  if [[ "$sum" =~ ^[0-9a-f]{64} ]] && [[ "$sum" == "$sum_with_lf" || "$sum" == "$sum_without_lf" ]]; then
    version_read=$line
  fi
  return 0
}
# At most 65 bytes of each answer are kept; a version number and its line feed
# are shorter.
runtime_named=""
if (( runtime_member == 1 )); then
  if tar --extract --gzip --to-stdout --file="$work_archive" -- "$top/.bun-version" 2>/dev/null | head -c 65 >"$work_dir/runtime-named"; then
    read_version_file "$work_dir/runtime-named"
    runtime_named=$version_read
  fi
fi
# Asked in the running release's folder, as every Bun start of this command.
# An answer counts only when the question succeeded.
runtime_installed=""
if (cd "$script_dir/.." && "$bun_bin" --version) 2>/dev/null | head -c 65 >"$work_dir/runtime-installed"; then
  read_version_file "$work_dir/runtime-installed"
  runtime_installed=$version_read
fi
if [[ -n "$runtime_installed" ]]; then
  installed_words="Bun $runtime_installed"
else
  installed_words="a Bun that did not tell its version"
fi
if [[ -n "$runtime_named" && "$runtime_installed" == "$runtime_named" ]]; then
  say "Checked: release $version names Bun $runtime_named (.bun-version), and that is the Bun in ~/.bun."
elif (( with_installed_bun == 1 )); then
  if [[ -n "$runtime_named" ]]; then
    say "Not checked: --with-installed-bun was given. Release $version names Bun $runtime_named (.bun-version); it will be tried and started with $installed_words from ~/.bun. A release is tested on the Bun it names, and the doctor warns as long as the two differ."
  else
    say "Not checked: --with-installed-bun was given, and the archive has no valid .bun-version file. Release $version will be tried and started with $installed_words from ~/.bun."
  fi
elif [[ -z "$runtime_named" ]]; then
  refuse "the archive has no valid .bun-version file (one version number and a line feed), so the Bun that release $version needs cannot be checked" "use the deckterm-<version>.tar.gz published on the release page. --with-installed-bun upgrades with the Bun in ~/.bun without this check."
else
  refuse "release $version names Bun $runtime_named (.bun-version), but ~/.bun holds $installed_words, and the release would be tried and started with that one" "install Bun $runtime_named as this account first (docs/install-dedicated-server.md, section 4, \"When a release names a newer Bun\"), then run this command again. To upgrade with the installed Bun anyway, add --with-installed-bun."
fi

# ── 5. Unpack ─────────────────────────────────────────────────────────────
say "Step 5 of 6: unpacking into $incoming_version_dir."
if [[ ! -e "$incoming_dir" && ! -L "$incoming_dir" ]]; then
  mkdir -m 700 -- "$incoming_dir"
  incoming_created=1
fi
if [[ -L "$incoming_dir" || ! -d "$incoming_dir" ]]; then
  refuse "$incoming_dir is not a folder"
fi
mkdir -m 700 -- "$incoming_version_dir"
incoming_version_created=1
if ! tar --extract --gzip --file="$work_archive" --directory="$incoming_version_dir" \
    --strip-components=1 --no-same-owner --no-same-permissions; then
  refuse "unpacking the archive failed (the partly unpacked folder is removed)"
fi
release_version=""
release_commit=""
if [[ -f "$incoming_version_dir/VERSION" && ! -L "$incoming_version_dir/VERSION" ]]; then
  { IFS= read -r release_version || true; IFS= read -r release_commit || true; } <"$incoming_version_dir/VERSION"
fi
if [[ "$release_version" != "$version" ]]; then
  refuse "the archive's VERSION file does not name release $version (the unpacked folder is removed)"
fi
if [[ "$release_commit" =~ ^[0-9a-f]{40}$ ]]; then
  say "Unpacked: release $version, commit $release_commit."
else
  say "Unpacked: release $version."
fi

# ── 6. The running release's own driver ───────────────────────────────────
# Run from the running release's folder (never the incoming one, whose
# bunfig.toml Bun would read), with a clean environment.
# The driver chosen at the start must still be the running release's: a
# rollback or another upgrade may have moved "current" meanwhile.
still_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)
if [[ "$still_dir" != "$active_dir" ]]; then
  refuse "the running release changed while this command was working (it was $active_release at the start)" "run this command again."
fi
say "Step 6 of 6: handing over to the release driver of the running release $active_release ($driver)."
say "It checks every file against the manifest, backs up the database, tries $version on port $candidate_port, then switches current and restarts $unit on port $target_port; if a check fails it keeps or restores $active_release. Its own lines follow."
set +e
(
  cd "$active_dir" &&
    env -i \
      HOME="$HOME" \
      PATH="$unit_path" \
      LANG=C.UTF-8 \
      XDG_RUNTIME_DIR="${XDG_RUNTIME_DIR:-/run/user/$(id -u)}" \
      SOURCE_DIR="$incoming_version_dir" \
      DEPLOY_ROOT="$deploy_root" \
      RELEASES_DIR="$releases_dir" \
      CURRENT_LINK="$current_link" \
      PREVIOUS_LINK="$previous_link" \
      SHARED_DIR="$shared_dir" \
      SHARED_ENV="$shared_env" \
      SCHEMA_CONTRACTS_DIR="$contracts_dir" \
      TARGET_PORT="$target_port" \
      CANDIDATE_PORT="$candidate_port" \
      HEALTH_PATH=/api/health \
      KEEP_RELEASES=5 \
      SYSTEMD_SERVICE="$unit" \
      SYSTEMCTL_BIN="$systemctl_bin" \
      FLOCK_BIN="$flock_bin" \
      BUN_BIN="$bun_bin" \
      REQUIRE_RELEASE_MANIFEST=1 \
      RELEASE_MANIFEST_SHA256="$manifest_sha" \
      bash "$driver" "$version"
)
driver_status=$?
set -e

now_dir=$(readlink -f -- "$current_link" 2>/dev/null || true)
now_release=$(basename -- "${now_dir:-none}")
if (( driver_status == 0 )) && [[ "$now_dir" == "$releases_real/$version" ]]; then
  if ! record_command set-version "$install_record" "$version" >/dev/null 2>&1; then
    printf 'upgrade: warning: release %s is running, but %s could not be updated; it still names the release installed before.\n' "$version" "$install_record" >&2
  fi
  helper_check "$releases_real/$version/scripts/broker" "$version"
  if [[ -n "$helper_problem" ]]; then
    say "Not checked: the root helper installed on this server was not compared with release $version's copy: $helper_problem."
  elif [[ "$helper_state" == fits ]]; then
    say "Checked: the root helper installed on this server is release $version's copy."
  elif [[ "$helper_state" == newer ]]; then
    # A newer kept release's copy still serves this release: nothing is ordered.
    say "Checked: the root helper installed on this server is release $helper_release's copy, newer than release $version's ($helper_names); it still serves release $version, so nothing is needed (the Setup panel's doctor reports files that differ; that needs no action)."
  fi
  say "Done: DeckTerm $version is running (current -> releases/$version). Release $active_release stays installed (previous -> releases/$active_release)."
  say "The unpacked copy in $incoming_version_dir is removed; the release driver keeps its own copy in releases/$version."
  say "To go back: bash $current_link/scripts/rollback.sh"
  if [[ "$helper_state" == older || "$helper_state" == differs || "$helper_state" == missing ]]; then
    say ""
    if [[ "$helper_state" == older ]]; then
      # An older kept release's copy (the usual case after an upgrade): a plain order.
      say "One more step is left for an administrator: the root helper installed on this server is release $helper_release's copy, older than release $version's ($helper_names)."
      say "DeckTerm runs meanwhile, and the Setup panel's doctor says the same."
      say "As root, run the root step again from a root-owned copy of release $version: docs/install-dedicated-server.md, section 7, \"After every upgrade\"."
    elif [[ "$helper_state" == differs ]]; then
      # No kept release's copy: only here the tools cannot tell; a condition
      # an administrator decides by a fact.
      say "One more step may be left for an administrator: the root helper installed on this server differs from release $version's copy ($helper_names), and it is the copy of no release kept on this server."
      say "DeckTerm runs meanwhile, and the Setup panel's doctor says the same."
      say "If a newer release's root helper was installed on this server before upgrading to that release (the safe order of section 7), nothing is needed. Otherwise (the usual case), as root, run the root step again from a root-owned copy of release $version: docs/install-dedicated-server.md, section 7, \"After every upgrade\"."
    else
      say "One more step is left for an administrator: the root helper's settings file names this account, but its program deckterm-broker is not installed on this server."
      say "DeckTerm runs meanwhile, and the Setup panel's doctor says the same."
      say "As root, run the root step again from a root-owned copy of release $version: docs/install-dedicated-server.md, section 7, \"After every upgrade\"."
    fi
    say "After the root step, restart DeckTerm as this account, because it reads the root helper when it starts (people's terminals stay): systemctl --user restart $unit"
    say "With per-user isolation switched on (DECKTERM_OS_ISOLATION=1), this command prints the exact lines: bash $current_link/scripts/install.sh --isolation"
  fi
  exit 0
fi
printf 'upgrade: the release driver stopped (exit %s); release %s is not running.\n' "$driver_status" "$version" >&2
printf 'current -> releases/%s. The unpacked copy in %s is removed; install.json is unchanged.\n' "$now_release" "$incoming_version_dir" >&2
printf 'Where the reason is: the driver lines above name the check that stopped it. When release %s did not start or did not answer after the switch ("Restarting %s failed" or "Live verification failed" above), the reason is not in these lines but in the service'"'"'s own log: journalctl --user -u %s -n 200 --no-pager\n' "$version" "$unit" "$unit" >&2
# Compared with the incoming copy, which is still there (the cleanup removes
# it when this command exits).
helper_check "$incoming_version_dir/scripts/broker" "$version"
if [[ -n "$helper_problem" ]]; then
  printf 'Not checked: the root helper installed on this server was not compared with release %s'"'"'s copy: %s.\n' "$version" "$helper_problem" >&2
elif [[ "$helper_state" == newer ]]; then
  printf 'The root helper installed on this server is release %s'"'"'s copy, newer than release %s'"'"'s (%s), so it is not the reason.\n' "$helper_release" "$version" "$helper_names" >&2
elif [[ "$helper_state" == older || "$helper_state" == differs || "$helper_state" == missing ]]; then
  if [[ "$helper_state" == older ]]; then
    printf 'The root helper installed on this server is release %s'"'"'s copy, older than release %s'"'"'s (%s). A release that needs a newer root helper refuses to start, so the safe order is: as root, run the root step from a root-owned copy of release %s first (docs/install-dedicated-server.md, section 7, "After every upgrade"; a newer root helper still serves the release running now), then run this command again.\n' "$helper_release" "$version" "$helper_names" "$version" >&2
  elif [[ "$helper_state" == differs ]]; then
    printf 'The root helper installed on this server differs from release %s'"'"'s copy (%s), and it is the copy of no release kept on this server. If a newer release'"'"'s root helper was installed on this server before upgrading to that release (the safe order of section 7), it is not the reason. Otherwise (the usual case) a release that needs a newer root helper refuses to start, and the safe order is: as root, run the root step from a root-owned copy of release %s first (docs/install-dedicated-server.md, section 7, "After every upgrade"; a newer root helper still serves the release running now), then run this command again.\n' "$version" "$helper_names" "$version" >&2
  else
    printf 'The root helper'"'"'s settings file names this account, but its program deckterm-broker is not installed on this server, and a release with per-user isolation does not start without it: as root, run the root step from a root-owned copy of release %s first (docs/install-dedicated-server.md, section 7, "After every upgrade"), then run this command again.\n' "$version" >&2
  fi
fi
printf 'Next: read the driver lines above; after fixing the cause, run this command again.\n' >&2
if (( driver_status == 0 )); then
  exit 1
fi
exit "$driver_status"