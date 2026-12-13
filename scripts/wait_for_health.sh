#!/usr/bin/env bash
set -euo pipefail

if [[ $# -lt 1 || $# -gt 3 ]]; then
  echo "Usage: $0 <url> [timeout_seconds] [interval_seconds]" >&2
  exit 1
fi

url=$1
timeout_seconds=${2:-30}
interval_seconds=${3:-1}

elapsed=0
last_error=""
while (( elapsed < timeout_seconds )); do
  # --max-time: a request accepted but never answered must fail and retry,
  # not stall the whole wait (and with it CI or Deploy Main).
  # A try that fails is kept, not printed: while a server starts, "could not
  # connect" is the normal answer, and printing each one made a good start
  # look like a failure. Only the last one is shown, if the wait times out.
  if last_error=$(curl -fsS --max-time 5 "$url" 2>&1 >/dev/null); then
    exit 0
  fi

  sleep "$interval_seconds"
  elapsed=$((elapsed + interval_seconds))
done

echo "Timed out waiting for health check: $url" >&2
if [[ -n "$last_error" ]]; then
  echo "Last error: ${last_error//$'\n'/ }" >&2
fi
exit 1
