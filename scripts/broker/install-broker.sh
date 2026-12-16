#!/usr/bin/env bash
# Install the DeckTerm launch broker (design §3.1). Run as root on the DeckTerm
# host. Idempotent. Establishes the single root-owned privilege boundary + the
# pinned NOPASSWD sudoers line for the service account only.
#
#   sudo ./install-broker.sh --service-user deploy [--namespace deckterm]
#
# E2 (admin guide) documents this; the script is the source of truth.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose

SERVICE_USER=""
NAMESPACE="deckterm"
LIB_DIR="/usr/local/lib/deckterm"
ETC_DIR="/etc/deckterm"
SRC_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --service-user) SERVICE_USER="$2"; shift 2 ;;
    --namespace) NAMESPACE="$2"; shift 2 ;;
    *) echo "unknown arg: $1" >&2; exit 2 ;;
  esac
done

if [[ "$(id -u)" != "0" ]]; then
  echo "install-broker.sh must run as root" >&2; exit 1
fi
if [[ -z "$SERVICE_USER" ]]; then
  echo "--service-user <name> is required (the account DeckTerm runs as)" >&2; exit 2
fi

SERVICE_UID="$(id -u "$SERVICE_USER")"
if [[ -z "$SERVICE_UID" || "$SERVICE_UID" -le 0 ]]; then
  echo "could not resolve a non-root uid for $SERVICE_USER" >&2; exit 1
fi

# 1. deckterm-users group (positive opt-in for mappable accounts).
getent group deckterm-users >/dev/null || groupadd --system deckterm-users

# 2. Binaries → root:root 0755 in a root-owned tree.
install -d -o root -g root -m 0755 "$LIB_DIR"
install -o root -g root -m 0755 "$SRC_DIR/deckterm-broker" "$LIB_DIR/deckterm-broker"
install -o root -g root -m 0755 "$SRC_DIR/deckterm-capture" "$LIB_DIR/deckterm-capture"
# B4 fs helper — the fd-based containment boundary for OS-isolated file ops.
install -o root -g root -m 0755 "$SRC_DIR/deckterm-fs-helper" "$LIB_DIR/deckterm-fs-helper"

# 3. Config → root:root 0644, with service_uid pinned to the real account.
# Everything comes from this release's copy, except the per-person limits
# ("person_limits", docs/install-dedicated-server.md): an installed block is
# the administrator's choice and is kept as it is; a first install gets the
# release's defaults. The broker's check below refuses a bad block.
# The defaults' OOMPolicy needs systemd 253 or newer: on an older systemd the
# defaults are written without it (and the step says so), so that the check
# does not refuse a value the administrator never chose. The version is the
# number on the first line of `systemctl --version` ("systemd 255 (...)"),
# or empty when it cannot be read; then nothing is left out and the check
# says what is wrong.
SYSTEMD_VERSION="$(systemctl --version 2>/dev/null | sed -n '1s/^systemd \([0-9][0-9]*\)\b.*/\1/p' || true)"
install -d -o root -g root -m 0755 "$ETC_DIR"
python3 - "$SRC_DIR/broker.json" "$ETC_DIR/broker.json" "$SERVICE_UID" "$NAMESPACE" "$SYSTEMD_VERSION" <<'PY'
import json, os, re, sys
src, dst, service_uid, namespace = sys.argv[1], sys.argv[2], int(sys.argv[3]), sys.argv[4]
systemd_version = sys.argv[5] if len(sys.argv) > 5 else ""
OOM_POLICY_SINCE = 253
with open(src) as fh:
    cfg = json.load(fh)
installed = None
if os.path.isfile(dst):
    with open(dst) as fh:
        installed = json.load(fh)
if isinstance(installed, dict) and "person_limits" in installed:
    cfg["person_limits"] = installed["person_limits"]
else:
    limits = cfg.get("person_limits")
    if (isinstance(limits, dict) and "OOMPolicy" in limits
            and re.fullmatch(r"[0-9]{1,6}", systemd_version)
            and int(systemd_version) < OOM_POLICY_SINCE):
        del limits["OOMPolicy"]
        print("OOMPolicy was left out of person_limits in %s because this host's "
              "systemd (%s) is older than %d, which it needs."
              % (dst, systemd_version, OOM_POLICY_SINCE))
cfg["service_uid"] = service_uid
cfg["namespace"] = namespace
with open(dst, "w") as fh:
    json.dump(cfg, fh, indent=2)
PY
chown root:root "$ETC_DIR/broker.json"
chmod 0644 "$ETC_DIR/broker.json"

# 4. Runtime registry (root 0700) + tmpfiles persistence + capture root.
install -d -o root -g root -m 0700 /run/deckterm-broker
echo "d /run/deckterm-broker 0700 root root -" > /etc/tmpfiles.d/deckterm-broker.conf
# Capture root is 0751 (root:service group): the service group reads spools; a
# mapped user (NOT in the service group) needs only o+x to traverse INTO its own
# root-created 2750 session dir — it still cannot list or read siblings. Parent
# /var/lib/deckterm stays 0755 root:root.
install -d -o root -g root -m 0755 /var/lib/deckterm
install -d -o root -g "$SERVICE_USER" -m 0751 /var/lib/deckterm/capture

# 5. Broker log (root 0600, append-only where supported). Drop any existing
# append-only attr first so a re-run can re-chown/chmod (idempotency).
chattr -a /var/log/deckterm-broker.log 2>/dev/null || true
touch /var/log/deckterm-broker.log
chown root:root /var/log/deckterm-broker.log
chmod 0600 /var/log/deckterm-broker.log
chattr +a /var/log/deckterm-broker.log 2>/dev/null || true

# 6. sudoers drop-in — the service account only, absolute path, no wildcards.
# !pam_session, bound to the helper's path only: sudo still writes its own
# COMMAND= line for every call (the record of who ran what as root), but no
# PAM session is opened, so the two pam_unix(sudo:session) lines per call stay
# out of the journal. man sudoers (1.9.15): a per-command Defaults entry
# ('Defaults!cmnd') may not include arguments, so it covers every call; "If
# PAM session support is disabled, resource limits may not be updated for the
# command being run": the helper sets the limits it needs itself (systemd
# scope properties and setrlimit), not through pam_limits.
SUDOERS="/etc/sudoers.d/deckterm-broker"
cat > "$SUDOERS.tmp" <<EOF
Defaults!$LIB_DIR/deckterm-broker env_reset, !pam_session
$SERVICE_USER ALL=(root) NOPASSWD: $LIB_DIR/deckterm-broker
EOF
chmod 0440 "$SUDOERS.tmp"
chown root:root "$SUDOERS.tmp"
if visudo -c -f "$SUDOERS.tmp"; then
  mv "$SUDOERS.tmp" "$SUDOERS"
else
  rm -f "$SUDOERS.tmp"
  echo "sudoers validation failed — not installed" >&2; exit 1
fi

echo "Running broker self-check…"
"$LIB_DIR/deckterm-broker" check

echo "deckterm-broker installed (service_uid=$SERVICE_UID, namespace=$NAMESPACE)."
