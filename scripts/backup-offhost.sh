#!/usr/bin/env bash
# Copy the newest verified DeckTerm state backup to another host over ssh.
#
# Runs after the nightly backup (ops/systemd/deckterm-backup-offhost.service). Steps:
#   1. verify the newest local set (database, optional audit anchor, manifest) with
#      restore-state.ts, so a damaged set never leaves this host;
#   2. upload each file under a temporary name into a private (0700) folder;
#   3. compare the SHA-256 computed on the remote host with the local one;
#   4. publish the data files first and the manifest last (the manifest marks a
#      complete set, as it does locally);
#   5. keep the newest DECKTERM_OFFHOST_KEEP sets there; only files named exactly
#      deckterm-<backup id>.{db,manifest.json,audit-anchor.log} are ever removed.
#
# Environment:
#   DECKTERM_STATE_DIR       absolute state dir whose backups/ holds the sets (required)
#   DECKTERM_OFFHOST_TARGET  host:folder, folder relative to the remote home (required;
#                            set it in a systemd drop-in, never in the repository)
#   DECKTERM_OFFHOST_KEEP    sets kept on the remote host (default 7)
#   DECKTERM_RESTORE_TOOL    restore-state.ts to verify with (default: next to this script)
#   BUN_BIN, SSH_BIN         overrides for bun and ssh
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose
umask 077

fail() {
  echo "backup-offhost: $*" >&2
  exit 1
}

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
STATE_DIR="${DECKTERM_STATE_DIR:-}"
TARGET="${DECKTERM_OFFHOST_TARGET:-}"
KEEP="${DECKTERM_OFFHOST_KEEP:-7}"
RESTORE_TOOL="${DECKTERM_RESTORE_TOOL:-$SCRIPT_DIR/restore-state.ts}"
SSH="${SSH_BIN:-ssh}"
BUN="${BUN_BIN:-$(command -v bun || true)}"
if [[ -z "$BUN" && -x "$HOME/.bun/bin/bun" ]]; then
  BUN="$HOME/.bun/bin/bun"
fi

[[ "$STATE_DIR" == /* ]] || fail "DECKTERM_STATE_DIR must be an absolute path"
[[ -n "$TARGET" ]] || fail "DECKTERM_OFFHOST_TARGET is not set (host:folder)"
[[ "$KEEP" =~ ^[1-9][0-9]?$ ]] || fail "DECKTERM_OFFHOST_KEEP must be 1-99"
[[ -n "$BUN" && -x "$BUN" ]] || fail "bun is not on PATH"
[[ -f "$RESTORE_TOOL" ]] || fail "restore tool not found: $RESTORE_TOOL"

HOST="${TARGET%%:*}"
FOLDER="${TARGET#*:}"
[[ "$TARGET" == *:* ]] || fail "DECKTERM_OFFHOST_TARGET must be host:folder"
[[ "$HOST" =~ ^[A-Za-z0-9][A-Za-z0-9._@-]*$ ]] || fail "unsafe host in DECKTERM_OFFHOST_TARGET"
[[ "$FOLDER" =~ ^[A-Za-z0-9._-]+(/[A-Za-z0-9._-]+)*$ ]] || fail "folder must be relative and use only A-Z a-z 0-9 . _ -"
IFS=/ read -r -a SEGMENTS <<<"$FOLDER"
for segment in "${SEGMENTS[@]}"; do
  [[ "$segment" != "." && "$segment" != ".." ]] || fail "folder must not contain . or .."
done

# Bun loads .env from its working directory; never let it pick one up.
cd /

BACKUPS="$STATE_DIR/backups"
[[ -d "$BACKUPS" ]] || fail "no backup folder $BACKUPS"
# One copy at a time from this host: the only writer of the remote folder.
exec 9>"$BACKUPS/.offhost-copy.lock"
flock -n 9 || fail "another off-host copy is running"
MANIFEST="$(find "$BACKUPS" -maxdepth 1 -type f -name 'deckterm-*.manifest.json' -print 2>/dev/null | sort | tail -n 1)"
[[ -n "$MANIFEST" ]] || fail "no backup manifest in $BACKUPS"
NAME="$(basename "$MANIFEST")"
[[ "$NAME" =~ ^deckterm-([0-9]{8}T[0-9]{6}Z)\.manifest\.json$ ]] || fail "unexpected manifest name $NAME"
ID="${BASH_REMATCH[1]}"

"$BUN" "$RESTORE_TOOL" verify "$MANIFEST" >/dev/null || fail "local backup $ID failed verification; nothing copied"

FILES=("deckterm-$ID.db")
if [[ -f "$BACKUPS/deckterm-$ID.audit-anchor.log" ]]; then
  FILES+=("deckterm-$ID.audit-anchor.log")
fi
FILES+=("deckterm-$ID.manifest.json") # last: it marks a complete set

SSH_OPTS=(-o BatchMode=yes -o ConnectTimeout=20 -o ServerAliveInterval=15 -o ServerAliveCountMax=4)
remote() {
  "$SSH" "${SSH_OPTS[@]}" -- "$HOST" "$1"
}

# Temporary names are unique to this run, so cleanup only ever removes its own files.
RUN="$(date -u +%Y%m%dT%H%M%SZ)-$$"
INCOMING_PREFIX=".incoming-$RUN-"
cleanup() {
  remote "rm -f -- '$FOLDER'/$INCOMING_PREFIX*" >/dev/null 2>&1 || true
}
trap cleanup EXIT

remote "mkdir -p -- '$FOLDER' && chmod 700 -- '$FOLDER'" || fail "cannot prepare $TARGET"

declare -A LOCAL_HASH
for name in "${FILES[@]}"; do
  LOCAL_HASH[$name]="$(sha256sum -- "$BACKUPS/$name" | cut -d' ' -f1)"
  remote "cat > '$FOLDER/$INCOMING_PREFIX$name'" <"$BACKUPS/$name" || fail "upload of $name failed"
done

incoming=()
for name in "${FILES[@]}"; do incoming+=("'$FOLDER/$INCOMING_PREFIX$name'"); done
REMOTE_SUMS="$(remote "sha256sum -- ${incoming[*]}")" || fail "remote hash check failed"
for name in "${FILES[@]}"; do
  remote_hash="$(awk -v f="$FOLDER/$INCOMING_PREFIX$name" '$2 == f { print $1 }' <<<"$REMOTE_SUMS")"
  [[ "$remote_hash" == "${LOCAL_HASH[$name]}" ]] || fail "remote hash of $name differs from the local copy; nothing published"
done

publish="chmod 600 -- ${incoming[*]}"
for name in "${FILES[@]}"; do
  publish+=" && mv -f -- '$FOLDER/$INCOMING_PREFIX$name' '$FOLDER/$name'"
done
remote "$publish" || fail "publishing $ID on $TARGET failed"
trap - EXIT

# Keep the newest KEEP sets. Only exact backup-set names are considered or removed. The
# manifests go first, so an interrupted prune never leaves a manifest without its data.
LISTING="$(remote "ls -1A -- '$FOLDER'")" || fail "cannot list $TARGET"
mapfile -t IDS < <(grep -E '^deckterm-[0-9]{8}T[0-9]{6}Z\.manifest\.json$' <<<"$LISTING" | sed -E 's/^deckterm-(.*)\.manifest\.json$/\1/' | sort)
manifests=()
data=()
count=${#IDS[@]}
for ((i = 0; i < count - KEEP; i++)); do
  old="${IDS[$i]}"
  [[ "$old" != "$ID" ]] || continue
  manifests+=("'$FOLDER/deckterm-$old.manifest.json'")
  data+=("'$FOLDER/deckterm-$old.db'" "'$FOLDER/deckterm-$old.audit-anchor.log'")
done
if ((${#manifests[@]})); then
  remote "rm -f -- ${manifests[*]} && rm -f -- ${data[*]}" || fail "pruning old sets on $TARGET failed"
fi

kept=$((count < KEEP ? count : KEEP))
echo "backup-offhost: $ID copied to $TARGET and verified there; $kept set(s) kept"
