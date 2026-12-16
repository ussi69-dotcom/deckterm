#!/usr/bin/env bash
# DeckTerm root step (installer plan, slice 8; design section 3.2 item 4).
#
# This is the only part of a DeckTerm install that needs root. scripts/install.sh
# (run as the service account, never as root) prints how to run it; an
# administrator runs it once. Without --isolation this one file is all it
# needs, so the printed step copies it first to a place only root can write,
# and the administrator reads and runs that copy:
#
#   sudo install -o root -g root -m 0700 <tree>/scripts/install-root.sh /root/deckterm-install-root.sh
#   sudo bash /root/deckterm-install-root.sh --user <service account>
#
# With --isolation it must run from a copy of the whole release that only root
# can write (see check_root_owned_tree below):
#
#   sudo bash /usr/local/src/deckterm/scripts/install-root.sh --user <service account> --isolation
#
# It does exactly this, and nothing else:
#   1. installs the distribution packages tmux, curl and rsync with apt-get,
#      only when one of them is missing;
#   2. loginctl enable-linger <service account>, so the account's own systemd
#      starts at boot and keeps DeckTerm running after logout;
#   3. writes /etc/needrestart/conf.d/deckterm.conf, so unattended upgrades
#      never restart the DeckTerm units (a restart would end every session);
#   4. only with --isolation: runs scripts/broker/install-broker.sh
#      --service-user <service account>, the per-user isolation plan's own
#      root step. That step copies programs from this tree that root then
#      runs, so with --isolation this script first refuses unless only root
#      can write the tree (see check_root_owned_tree below).
# Firewall, DNS, TLS, the tunnel or proxy and the identity provider stay with
# the people who own them. It is safe to run twice: every step leaves a
# machine that already has it as it is.
#
# Nothing in steps 1 to 3 is copied from the release tree, which the service
# account can write. needrestart reads its configuration files as Perl code,
# as root, so a copied file could make root run whatever the service account
# put there. The file's text is therefore written from this script itself
# (the heredoc below); deploy/needrestart/deckterm.conf is the same text for
# people who read the repository, and a test keeps the two identical.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 022
# Only system folders: never a program found through the caller's PATH.
PATH=/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin
export PATH

usage() {
  echo "usage: sudo bash scripts/install-root.sh --user <service account> [--isolation]" >&2
  exit 2
}

refuse() {
  echo "install-root: refused: $1. Nothing was changed." >&2
  exit 1
}

account=""
account_given=0
isolation=0
while [[ $# -gt 0 ]]; do
  case "$1" in
    --user)
      [[ $# -ge 2 ]] || usage
      account=$2
      account_given=1
      shift 2
      ;;
    --isolation)
      isolation=1
      shift
      ;;
    -h|--help)
      usage
      ;;
    *)
      echo "install-root: unknown argument" >&2
      usage
      ;;
  esac
done
[[ "$account_given" -eq 1 ]] || usage

# The account: a strict name, an account that exists, not root. Checked
# before anything else, so a wrong argument changes nothing.
if [[ ! "$account" =~ ^[a-z_][a-z0-9_-]{0,31}$ ]]; then
  refuse "the account name must be lower-case letters, digits, _ and - (at most 32, starting with a letter or _)"
fi
if [[ "$account" == "root" ]]; then
  refuse "DeckTerm never runs as root; give the service account"
fi
if ! entry=$(getent passwd "$account"); then
  refuse "there is no account named $account"
fi
uid=$(cut -d: -f3 <<<"$entry")
if [[ ! "$uid" =~ ^[0-9]+$ ]] || [[ "$uid" -eq 0 ]]; then
  refuse "the account $account has user id 0; DeckTerm never runs as root"
fi

# Without --isolation, steps 1 to 3 read nothing from the release tree, so a
# copy of this one file works on its own: the installer's printed root step
# copies it to /root/deckterm-install-root.sh first. The tree is looked at only with
# --isolation.
if [[ "$isolation" -eq 1 ]]; then
  script_dir=$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd -P)
  broker_dir="$script_dir/broker"
  broker_installer="$broker_dir/install-broker.sh"
  self="$script_dir/$(basename "${BASH_SOURCE[0]}")"
  if [[ ! -f "$broker_installer" ]]; then
    refuse "--isolation needs scripts/broker/install-broker.sh next to this script"
  fi
fi

# With --isolation, root installs programs from this tree and runs them, so
# only root may be able to change the tree: this script, the broker folder and
# everything in it, and every folder from the broker folder up to /. A
# root-owned file in a folder somebody else can write can be swapped, so the
# whole chain counts. Checked before the root check, so an ordinary account
# can see the refusal too. Without --isolation, steps 1 to 3 read nothing from
# the tree and this check does not run.
isolation_copy="per-user isolation installs programs that root will run, so the root step must run from a copy of the release that only root can write: fetch the release as root into a root-owned folder (for example /usr/local/src/deckterm), check it there, and run that copy's scripts/install-root.sh with the same arguments"
# Every file install-broker.sh installs or runs, checked by name besides the
# walk below (a test keeps this list and that script in step).
broker_files=(install-broker.sh deckterm-broker deckterm-capture deckterm-fs-helper broker.json)
check_root_owned() {
  local path=$1 info owner mode
  if [[ -L "$path" ]]; then
    refuse "$path is a link; $isolation_copy"
  fi
  if ! info=$(stat -c '%u %a' -- "$path"); then
    refuse "the owner and mode of $path cannot be read; $isolation_copy"
  fi
  owner=${info%% *}
  mode=${info##* }
  if [[ "$owner" != "0" ]]; then
    refuse "$path is not owned by root; $isolation_copy"
  fi
  if (( 8#$mode & 8#022 )); then
    refuse "$path can be written by group or others; $isolation_copy"
  fi
}
check_root_owned_tree() {
  local name listing odd entry dir
  check_root_owned "$self"
  for name in "${broker_files[@]}"; do
    if [[ ! -f "$broker_dir/$name" ]]; then
      refuse "$broker_dir/$name is missing; $isolation_copy"
    fi
    check_root_owned "$broker_dir/$name"
  done
  # The listing is taken first and find must succeed: a find that fails
  # midway (an unreadable folder) would otherwise end the walk early unseen.
  if ! odd=$(find "$broker_dir" -mindepth 1 -name $'*\n*' -print -quit); then
    refuse "$broker_dir cannot be listed completely; $isolation_copy"
  fi
  if [[ -n "$odd" ]]; then
    refuse "a name in $broker_dir contains a line break; $isolation_copy"
  fi
  if ! listing=$(find "$broker_dir" -mindepth 1 -printf '%p\n'); then
    refuse "$broker_dir cannot be listed completely; $isolation_copy"
  fi
  while IFS= read -r entry; do
    [[ -z "$entry" ]] || check_root_owned "$entry"
  done <<<"$listing"
  dir=$broker_dir
  while true; do
    check_root_owned "$dir"
    [[ "$dir" == "/" ]] && break
    dir=$(dirname "$dir")
  done
}
if [[ "$isolation" -eq 1 ]]; then
  check_root_owned_tree
fi

if [[ "$EUID" -ne 0 ]]; then
  echo "install-root: this is the root step: run it as root (sudo bash scripts/install-root.sh --user $account$([[ "$isolation" -eq 1 ]] && printf ' --isolation')). Nothing was changed." >&2
  exit 1
fi

# 1. Distribution packages.
missing=()
for package in tmux curl rsync; do
  command -v "$package" >/dev/null 2>&1 || missing+=("$package")
done
if [[ ${#missing[@]} -gt 0 ]]; then
  if ! command -v apt-get >/dev/null 2>&1; then
    refuse "apt-get is not available: install ${missing[*]} with this distribution's package manager, then run this again"
  fi
  echo "Installing tmux curl rsync from the distribution (missing: ${missing[*]})."
  DEBIAN_FRONTEND=noninteractive apt-get update
  DEBIAN_FRONTEND=noninteractive apt-get install -y --no-install-recommends tmux curl rsync
else
  echo "tmux, curl and rsync are installed."
fi

# 2. Lingering for the service account.
loginctl enable-linger "$account"
echo "Lingering is on for $account."

# 3. The needrestart exemption, written from this script (see the top).
install -d -o root -g root -m 0755 /etc/needrestart/conf.d
needrestart_file=/etc/needrestart/conf.d/deckterm.conf
# needrestart reads only names ending in .conf, so the temporary name is
# never read; the trap removes it when anything fails before the rename.
needrestart_tmp=$(mktemp /etc/needrestart/conf.d/.deckterm.conf.XXXXXX)
trap 'rm -f -- "$needrestart_tmp"' EXIT
cat >"$needrestart_tmp" <<'DECKTERM_NEEDRESTART'
# Install as /etc/needrestart/conf.d/deckterm.conf (root-owned, mode 0644).
#
# Ubuntu's needrestart runs after every apt upgrade. In automatic mode
# ($nrconf{restart} = 'a') it restarts every service whose processes map an
# upgraded library. The DeckTerm unit hosts the tmux server and every user
# shell inside it, so an unattended libc/libtinfo/libevent upgrade would
# restart the unit and end every session. Never auto-restart it — deploys
# restart it on purpose, and KillMode=process keeps tmux alive when they do.
#
# The pattern also covers a dev unit and an optional external tmux unit.
$nrconf{override_rc}{qr(^deckterm(-dev|-tmux)?\.service$)} = 0;
DECKTERM_NEEDRESTART
chown root:root "$needrestart_tmp"
chmod 0644 "$needrestart_tmp"
mv -f -- "$needrestart_tmp" "$needrestart_file"
echo "Wrote $needrestart_file."

# 4. Per-user isolation only: the isolation plan's own broker install.
if [[ "$isolation" -eq 1 ]]; then
  echo "Installing the launch broker for per-user isolation."
  bash "$broker_installer" --service-user "$account"
fi

echo "Root step done for $account. Now run, as $account: bash scripts/install.sh with the same options as before."
