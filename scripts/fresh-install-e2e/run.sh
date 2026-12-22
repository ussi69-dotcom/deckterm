#!/usr/bin/env bash
# Fresh-install CI test (installer plan, slice 10:
# docs/plans/2026-12-12-first-run-and-installer.md). On a throwaway
# GitHub-hosted Ubuntu 24.04 machine it checks that the host can give a new
# account its own systemd, then runs fresh-install.e2e.test.ts, which makes
# the account and follows docs/install-dedicated-server.md section 1.
#
#   bash scripts/fresh-install-e2e/run.sh          CI only: creates accounts,
#                                                  installs packages, runs the root step
#   bash scripts/fresh-install-e2e/run.sh --signin CI only: the same with the company
#                                                  sign-in profile (signin.e2e.test.ts,
#                                                  installer slice 15), on its own machine
#   bash scripts/fresh-install-e2e/run.sh --restore CI only: install, back up, lose the
#                                                  machine, install again and restore
#                                                  (restore.e2e.test.ts, restore R2),
#                                                  on its own machine
#   bash scripts/fresh-install-e2e/run.sh --guide  CI only: install through the guide
#                                                  (bash scripts/install.sh --guide) with
#                                                  the answers piped in (guide.e2e.test.ts),
#                                                  on its own machine
#   bash scripts/fresh-install-e2e/run.sh --isolation CI only: the company install, company
#                                                  sign-in with per-user isolation, from the
#                                                  first command to a colleague's terminal
#                                                  under their own account
#                                                  (isolation.e2e.test.ts), on its own machine
#   bash scripts/fresh-install-e2e/run.sh --isolation-later CI only: per-user isolation
#                                                  added to a company install made without
#                                                  it, in the order of the guide's section 7
#                                                  (isolation.e2e.test.ts, steps L01-L99),
#                                                  on its own machine
#   bash scripts/fresh-install-e2e/run.sh --list   prints the steps and their time
#                                                  budgets; changes nothing
#
# It fails loud (never skips) when the host cannot support the test.
set -euo pipefail
unset CDPATH # with it, a relative cd looks in other folders first and prints the one it chose

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/../.." && pwd)"

if [[ "${1:-}" == "--list" && $# -eq 1 ]]; then
  # In the checkout, as every Bun start below: Bun reads a bunfig.toml from the folder it is started in.
  cd "$REPO_ROOT"
  exec bun "$REPO_ROOT/scripts/fresh-install-e2e/steps.ts" --list
fi
pass=cloudflare
if [[ "${1:-}" == "--signin" && $# -eq 1 ]]; then
  pass=signin
  shift
elif [[ "${1:-}" == "--restore" && $# -eq 1 ]]; then
  pass=restore
  shift
elif [[ "${1:-}" == "--guide" && $# -eq 1 ]]; then
  pass=guide
  shift
elif [[ "${1:-}" == "--isolation" && $# -eq 1 ]]; then
  pass=isolation
  shift
elif [[ "${1:-}" == "--isolation-later" && $# -eq 1 ]]; then
  pass=isolation-later
  shift
fi
if [[ $# -ne 0 ]]; then
  echo "usage: bash scripts/fresh-install-e2e/run.sh [--signin | --restore | --guide | --isolation | --isolation-later | --list]" >&2
  exit 2
fi

say() { printf '\n\033[1m[fresh-install] %s\033[0m\n' "$*"; }
die() { printf '\n\033[1;31m[fresh-install] FAIL: %s\033[0m\n' "$*" >&2; exit 1; }

# Never on a machine that matters: the test makes accounts and runs the root
# step, which installs packages and writes under /etc.
[[ "${GITHUB_ACTIONS:-}" == "true" ]] \
  || die "this test creates accounts, installs packages and runs the root step as root: it runs only on a throwaway GitHub-hosted machine (GITHUB_ACTIONS=true)"

# Everything from here on also goes to job.log, so step 20 can check that the
# log holds no setup token. Not a fixed /tmp name; the upload globs for it.
LOG_DIR=$(mktemp -d /tmp/deckterm-fresh-install-e2e.XXXXXX)
exec > >(tee -a "$LOG_DIR/job.log") 2>&1

# ── Preflight (fail loud) ──────────────────────────────────────────────────
say "00 preflight"
for tool in bun git openssl script journalctl systemctl loginctl systemd-analyze getent sudo timeout sha256sum; do
  command -v "$tool" >/dev/null || die "$tool not found"
done
sudo -n true 2>/dev/null || die "passwordless sudo unavailable: the test creates an account and runs the root step"
[[ -d /run/systemd/system ]] || die "this machine does not run systemd (the installer needs it)"
if getent passwd deckterm >/dev/null; then
  die "an account named deckterm exists already: this test needs a fresh machine"
fi
say "systemd state: $(systemctl is-system-running 2>/dev/null || true)"
if [[ "$pass" == "isolation" || "$pass" == "isolation-later" ]]; then
  # The root step with --isolation installs the root helper (python3, visudo),
  # and the root helper starts each person's programs with sudo systemd-run
  # --scope: a host without them is a host problem, not an installer problem.
  # Looked up as root, through sudo's own PATH, as the root step runs them.
  for tool in python3 visudo ps; do
    sudo -n sh -c 'command -v "$1"' sh "$tool" >/dev/null || die "$tool not found for root (the root helper for per-user isolation needs it)"
  done
  sudo -n systemd-run --scope --quiet true 2>/dev/null \
    || die "sudo systemd-run --scope does not work on this host (the root helper for per-user isolation needs it)"
fi

# ── Probe: does lingering give a brand-new account its own systemd? ────────
# The installer runs as the service account and needs `systemctl --user`.
# A person logs in (over SSH) and gets it from the login. The job has no
# login: it reaches the account with sudo -u and XDG_RUNTIME_DIR=/run/user/<uid>,
# which exists once lingering has started the account's user manager. A
# throwaway account proves that works here before the real one is made, so a
# host problem is never reported as an installer problem.
probe=dtlingerprobe
say "00 probe: a fresh account ($probe) with lingering on reaches its own systemd"
sudo -n useradd --create-home --shell /bin/bash "$probe" || die "could not create the probe account"
probe_uid=$(id -u "$probe")
sudo -n loginctl enable-linger "$probe" || die "loginctl enable-linger failed for a fresh account"
reached=0
for _ in $(seq 1 30); do
  if sudo -n -u "$probe" -- env -i HOME="/home/$probe" PATH=/usr/bin:/bin \
       XDG_RUNTIME_DIR="/run/user/$probe_uid" systemctl --user show-environment >/dev/null 2>&1; then
    reached=1
    break
  fi
  sleep 1
done
(( reached == 1 )) || die "a fresh account's own systemd (systemctl --user) did not answer within 30 s after loginctl enable-linger, through sudo -u with XDG_RUNTIME_DIR=/run/user/$probe_uid: this host cannot run the installer the way the guide describes"
say "probe ok: lingering started the user manager of $probe (uid $probe_uid)"
sudo -n loginctl disable-linger "$probe" || true
sudo -n loginctl terminate-user "$probe" 2>/dev/null || true
for _ in $(seq 1 10); do
  sudo -n userdel --remove "$probe" 2>/dev/null && break
  sleep 1
done

# ── The test ───────────────────────────────────────────────────────────────
cd "$REPO_ROOT"
# Each step has its own limit (steps.ts); --timeout only bounds a hung hook.
if [[ "$pass" == "signin" ]]; then
  say "S01-S21 the documented install with company sign-in, step by step"
  export FRESH_INSTALL_E2E=signin FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
  exec bun test --timeout 300000 ./scripts/fresh-install-e2e/signin.e2e.test.ts
fi
if [[ "$pass" == "restore" ]]; then
  say "R01-R16 install, back up, lose the machine, install again and restore, step by step"
  export FRESH_INSTALL_E2E=restore FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
  exec bun test --timeout 300000 ./scripts/fresh-install-e2e/restore.e2e.test.ts
fi
if [[ "$pass" == "guide" ]]; then
  say "G01-G12 the guided install, with the answers piped in, step by step"
  export FRESH_INSTALL_E2E=guide FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
  exec bun test --timeout 300000 ./scripts/fresh-install-e2e/guide.e2e.test.ts
fi
if [[ "$pass" == "isolation" ]]; then
  say "U01-U17, U99 the company install with per-user isolation, step by step"
  export FRESH_INSTALL_E2E=isolation FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
  exec bun test --timeout 300000 ./scripts/fresh-install-e2e/isolation.e2e.test.ts
fi
if [[ "$pass" == "isolation-later" ]]; then
  say "L01-L17, L99 per-user isolation added to a company install made without it, step by step"
  export FRESH_INSTALL_E2E=isolation-later FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
  exec bun test --timeout 300000 ./scripts/fresh-install-e2e/isolation.e2e.test.ts
fi
say "01-21 the documented install, step by step"
export FRESH_INSTALL_E2E=1 FRESH_INSTALL_E2E_LOG_DIR="$LOG_DIR"
exec bun test --timeout 300000 ./scripts/fresh-install-e2e/fresh-install.e2e.test.ts
