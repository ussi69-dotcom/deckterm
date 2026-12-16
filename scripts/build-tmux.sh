#!/usr/bin/env bash
# Builds the private tmux that two DeckTerm servers run, as a person on a
# server would, without root: the recipe of
# docs/plans/2026-10-13-tmux-3.8-upgrade.md as one script (installer plan,
# slice 9). It is optional: DeckTerm supports the distribution's tmux 3.4 or
# newer; build this only when a newer tmux is wanted.
#
#   bash scripts/build-tmux.sh [--prefix <folder>] [--jobs <n>]
#
# What it does, in this order:
#   1. refuses to run as root; it needs no root rights and installs nothing system-wide;
#   2. checks the build tools and lists the missing ones with their package
#      names, for an administrator to install (it installs nothing itself);
#   3. downloads the release archive of the pinned version from tmux's own
#      release page and checks its SHA-256 against the value pinned below,
#      BEFORE unpacking anything; a different checksum stops the script;
#   4. takes libevent, ncurses and byacc from the distribution's own signed
#      packages with "apt-get download" into a private folder (not installed),
#      links libevent statically and builds tmux into the prefix
#      (default ~/opt/tmux-<version>);
#   5. runs the built "tmux -V" and prints the systemd drop-in lines that put
#      the prefix first on the service's PATH. It writes no drop-in and
#      restarts nothing.
#
# Debian and Ubuntu only (it uses apt-get download and dpkg-deb). The work
# folder is a new temporary folder that is removed at the end.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 022

TMUX_VERSION="3.8"
# The GitHub release asset's digest, recorded in the October plan.
TMUX_SHA256="e79c699c7e949dccd0a4a125e17b8d1261e311b16979dbc8eb34542f3966d82e"
TMUX_URL="https://github.com/tmux/tmux/releases/download/${TMUX_VERSION}/tmux-${TMUX_VERSION}.tar.gz"

USAGE="usage: bash scripts/build-tmux.sh [--prefix <absolute folder>] [--jobs <n>]
Builds tmux ${TMUX_VERSION} into the prefix (default ~/opt/tmux-${TMUX_VERSION}) without root."

if [[ "${EUID}" -eq 0 ]]; then
  echo "build-tmux: refused: run it as the account that runs DeckTerm, never as root. Nothing was changed." >&2
  exit 1
fi

prefix=""
jobs=4
while [[ $# -gt 0 ]]; do
  case "$1" in
    -h | --help)
      echo "$USAGE"
      exit 0
      ;;
    --prefix)
      [[ $# -ge 2 ]] || { echo "$USAGE" >&2; exit 2; }
      prefix="$2"
      shift 2
      ;;
    --jobs)
      [[ $# -ge 2 && "$2" =~ ^[1-9][0-9]?$ ]] || { echo "$USAGE" >&2; exit 2; }
      jobs="$2"
      shift 2
      ;;
    *)
      echo "$USAGE" >&2
      exit 2
      ;;
  esac
done

if [[ -z "$prefix" ]]; then
  if [[ -z "${HOME:-}" || "${HOME}" != /* ]]; then
    echo "build-tmux: HOME must be the account's absolute home folder (or pass --prefix)." >&2
    exit 2
  fi
  prefix="$HOME/opt/tmux-${TMUX_VERSION}"
fi
if [[ "$prefix" != /* ]]; then
  echo "build-tmux: the prefix must be an absolute folder: $prefix" >&2
  echo "$USAGE" >&2
  exit 2
fi
if [[ -e "$prefix/bin/tmux" ]]; then
  echo "build-tmux: $prefix/bin/tmux already exists. Remove that folder first, or choose another --prefix. Nothing was changed." >&2
  exit 1
fi

# Build tools: a missing one is listed with its package, never installed.
missing=()
need() {
  local package="$1"
  shift
  local tool
  for tool in "$@"; do
    command -v "$tool" >/dev/null 2>&1 && return 0
  done
  missing+=("$1 (package $package)")
}
need build-essential cc gcc
need make make
need curl curl
need coreutils sha256sum
need coreutils mktemp
need tar tar
need gzip gzip
need apt apt-get
need dpkg dpkg-deb
if [[ ${#missing[@]} -gt 0 ]]; then
  {
    echo "build-tmux: these build tools are missing (the script installs nothing; ask an administrator to install the packages named):"
    printf '  - %s\n' "${missing[@]}"
    echo "Nothing was changed."
  } >&2
  exit 1
fi

work=$(mktemp -d -t build-tmux.XXXXXXXX)
cleanup() { rm -rf "$work"; }
trap cleanup EXIT

archive="$work/tmux-${TMUX_VERSION}.tar.gz"
echo "build-tmux: downloading $TMUX_URL"
curl --fail --silent --show-error --location --proto '=https' --tlsv1.2 -o "$archive" "$TMUX_URL"

# The checksum is checked before anything is unpacked.
read -r actual _ < <(sha256sum "$archive")
if [[ "$actual" != "$TMUX_SHA256" ]]; then
  {
    echo "build-tmux: the downloaded archive's checksum differs from the pinned one; stopping before unpacking."
    echo "  expected: $TMUX_SHA256"
    echo "  found:    $actual"
    echo "Nothing was installed."
  } >&2
  exit 1
fi
echo "build-tmux: checksum matches the pinned SHA-256"

# libevent, ncurses and byacc from the distribution's signed packages,
# unpacked into a private folder: nothing is installed on the system.
sysroot="$work/sysroot"
mkdir -p "$work/debs" "$sysroot" "$work/src"
(cd "$work/debs" && apt-get download libevent-dev libncurses-dev byacc)
for deb in "$work"/debs/*.deb; do
  dpkg-deb -x "$deb" "$sysroot"
done
libevent_core=$(find "$sysroot/usr/lib" -name libevent_core.a -print -quit)
if [[ -z "$libevent_core" ]]; then
  echo "build-tmux: libevent_core.a was not found in the libevent-dev package; stopping. Nothing was installed." >&2
  exit 1
fi

tar -xzf "$archive" -C "$work/src"
cd "$work/src/tmux-${TMUX_VERSION}"
PATH="$sysroot/usr/bin:$PATH" ./configure --prefix="$prefix" YACC=byacc \
  LIBEVENT_CORE_CFLAGS="-I$sysroot/usr/include" LIBEVENT_CORE_LIBS="$libevent_core" \
  LIBEVENT_CFLAGS="-I$sysroot/usr/include" LIBEVENT_LIBS="$libevent_core" \
  LIBTINFO_CFLAGS="-I$sysroot/usr/include" LIBTINFO_LIBS="-l:libtinfo.so.6" CPPFLAGS="-I$sysroot/usr/include"
PATH="$sysroot/usr/bin:$PATH" make -j"$jobs"
make install

built=$("$prefix/bin/tmux" -V)
if [[ "$built" != "tmux ${TMUX_VERSION}" ]]; then
  echo "build-tmux: the built tmux says \"$built\", not \"tmux ${TMUX_VERSION}\"; check $prefix before using it." >&2
  exit 1
fi

cat <<EOF
build-tmux: $built is installed in $prefix/bin.

To make DeckTerm use it, put that folder first on the service's PATH with a
systemd drop-in file. This script writes none and restarts nothing. As the
account that runs DeckTerm, create
  ~/.config/systemd/user/deckterm.service.d/tmux-${TMUX_VERSION}.conf
with these lines:

[Service]
Environment=PATH=$prefix/bin:%h/.local/bin:%h/.bun/bin:/usr/local/bin:/usr/bin:/bin

A tmux client cannot attach to a tmux server of another version, so switch
when the instance's sessions may end: stop the service, stop the tmux server
on DeckTerm's socket (with the tmux that started it), then run
  systemctl --user daemon-reload && systemctl --user start deckterm.service
The doctor (bash scripts/doctor.sh) then shows tmux ${TMUX_VERSION} and warns
if an older tmux server is still running.
EOF
