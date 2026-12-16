#!/usr/bin/env bash
# Create the throwaway unix accounts the Alice/Bob isolation e2e maps to
# (plan 2026-07-03-alice-bob-isolation-e2e.md §1.2). Idempotent. Needs sudo.
# Each account: uid >= 1000, member of deckterm-users, /bin/bash shell, home
# 0700, seeded with ~/secret.txt (the cross-read probe target) and a git repo
# authored AS that user.
#
#   sudo scripts/isolation-e2e/setup-accounts.sh
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose

USERS=("dtalice" "dtbob" "dtcarol")
GROUP="deckterm-users"

if [[ "$(id -u)" != "0" ]]; then
  echo "setup-accounts.sh must run as root (sudo)" >&2
  exit 1
fi

getent group "$GROUP" >/dev/null || groupadd --system "$GROUP"

for u in "${USERS[@]}"; do
  if ! getent passwd "$u" >/dev/null; then
    useradd --create-home --shell /bin/bash --user-group "$u"
  fi
  usermod -aG "$GROUP" "$u"
  home="$(getent passwd "$u" | cut -d: -f6)"
  chmod 0700 "$home"
  chown "$u:$u" "$home"

  # Secret marker — the string a cross-user read must never surface.
  secret="THE-SECRET-OF-${u}-DO-NOT-LEAK"
  sudo -u "$u" bash -c "umask 077; printf '%s\n' '$secret' > '$home/secret.txt'"

  # A small git repo authored as the user, for the git-surface asserts.
  repo="$home/repo"
  if [[ ! -d "$repo/.git" ]]; then
    sudo -u "$u" bash -c "
      set -e
      mkdir -p '$repo'
      cd '$repo'
      git init -q
      git config user.email '$u@e2e.local'
      git config user.name '$u'
      printf 'hello from %s\n' '$u' > README.md
      git add README.md
      git commit -q -m 'seed commit for $u'
    "
  fi
  echo "account ready: $u (uid=$(id -u "$u"), home=$home)"
done

# A granted folder reached through a link (isolation plan slice I14): the
# harness lists $alice_home/linked-link in ALLOWED_FILE_ROOTS
# (LINKED_GRANTED_ROOT in harness.ts), a link dtalice made in her own home to
# her folder linked-work. The service account cannot enter her home (0700),
# so the server keeps that spelling; the broker follows the link because
# every folder from / to it (/, /home, her home) belongs to root or dtalice
# and nobody else may write it, and the link is hers (fix rounds 1 and 2: a
# link the SERVER can see is resolved by the server only when the broker
# would follow it, so a link to be tested in the broker must sit where the
# service account cannot look). Inside linked-work, inner-link points back at
# her home: a link BELOW a granted folder must stay refused, even though
# dtalice could read what it points at.
alice_home="$(getent passwd dtalice | cut -d: -f6)"
# Check the whole chain from / to the link, so a host where it does not hold
# fails loudly here instead of in the suite.
for dir in / "$(dirname "$alice_home")"; do
  owner="$(stat -c %u "$dir")"
  mode="$(stat -c %a "$dir")"
  if [[ "$owner" != "0" ]] || (( 8#$mode & 8#022 )); then
    echo "setup-accounts.sh: $dir must be root's and not writable by group or others (owner $owner, mode $mode)" >&2
    exit 1
  fi
done
# An older run left a root-made link here; it is not used any more.
if [[ -L /srv/deckterm-e2e-homes ]]; then rm -f /srv/deckterm-e2e-homes; fi
sudo -u dtalice bash -c "
  set -e
  umask 077
  mkdir -p '$alice_home/linked-work'
  ln -sfn '$alice_home' '$alice_home/linked-work/inner-link'
  ln -sfn linked-work '$alice_home/linked-link'
"
echo "linked granted folder ready: $alice_home/linked-link"

# A granted folder of dtbob's inside a folder every account may write (fix
# round 1 of slice I14): the suite lets dtalice replace it with a link to
# dtbob's private folder, and the broker must then refuse dtbob's file, git
# and search requests there (cwd_link_untrusted). Reset on every run: the
# shared folder (no sticky bit, so dtalice may rename dtbob's entry), dtbob's
# real folder in it, and his private folder with its one file.
bob_home="$(getent passwd dtbob | cut -d: -f6)"
shared=/srv/deckterm-e2e-shared
mkdir -p "$shared"
chown root:root "$shared"
chmod 0777 "$shared"
if [[ -L "$shared/bobwork" ]]; then rm -f "$shared/bobwork"; fi
for moved in "$shared"/bobwork.moved-*; do
  [[ -e "$moved" ]] && rm -rf "$moved"
done
sudo -u dtbob bash -c "
  set -e
  mkdir -p '$shared/bobwork' '$bob_home/private'
  chmod 0755 '$shared/bobwork'
  chmod 0700 '$bob_home/private'
  printf 'BOB-PRIVATE-ORIGINAL\n' > '$bob_home/private/note.txt'
"
echo "shared granted folder ready: $shared/bobwork"

echo "setup-accounts: done"
