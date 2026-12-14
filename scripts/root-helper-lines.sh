# DeckTerm: the root helper's lines of scripts/upgrade.sh and scripts/rollback.sh.
# Sourced by both (never run on its own) from the running release's own tree.
# The root helper of per-user isolation lives outside the release
# (docs/install-dedicated-server.md, section 7), so neither an upgrade nor a
# rollback changes it; these lines only say how it compares. They never run
# the root step or sudo, and their outcome never changes the exit status.
#
# Needs from the script that sources it: script_dir, bun_bin, helper_dir,
# helper_settings and helper_owner_uid. Every branch below ends in a command
# that returns 0, so the function is safe under set -e.

# The installed root helper compared with a release's copy (the folder given,
# read as data only, never run) by scripts/root-helper-check.ts of THIS
# release; it answers in fixed words and checked names only. Sets
# helper_state (fits, differs or missing; empty when the server has no root
# helper or it is not this account's), helper_names (the programs that differ,
# "a, b") and helper_problem (why nothing could be compared; empty otherwise).
helper_check() {
  local release_copy=$1 answer="" status=0 state="" owner="" name="" names_text=""
  local -a names=()
  helper_state=""
  helper_names=""
  helper_problem=""
  # No settings file of a root helper: this server has none, nothing to say.
  if [[ ! -e "$helper_settings" && ! -L "$helper_settings" ]]; then
    return 0
  fi
  if [[ ! -f "$script_dir/root-helper-check.ts" ]]; then
    helper_problem="the running release has no scripts/root-helper-check.ts"
    return 0
  fi
  if answer=$(cd "$script_dir/.." && "$bun_bin" --no-env-file --no-install "$script_dir/root-helper-check.ts" compare "$release_copy" \
    --installed "$helper_dir" --settings "$helper_settings" --owner-uid "$helper_owner_uid" 2>/dev/null); then
    status=0
  else
    status=$?
  fi
  if (( status == 3 )); then
    helper_problem="that release's copy of the root helper cannot be read"
    return 0
  fi
  if (( status != 0 )); then
    helper_problem="the comparison stopped (exit $status)"
    return 0
  fi
  if ! read -r state owner names_text <<<"$answer"; then
    state=""
  fi
  if [[ -n "$names_text" ]]; then
    read -r -a names <<<"$names_text"
  fi
  # Not this account's helper (or no telling whose): nothing to say.
  if [[ "$state" == "-" ]] && [[ "$owner" == other || "$owner" == unknown ]]; then
    return 0
  fi
  case "$state" in
    fits|missing)
      if (( ${#names[@]} != 0 )); then state=""; fi
      ;;
    differs)
      if (( ${#names[@]} == 0 )); then state=""; fi
      ;;
    *)
      state=""
      ;;
  esac
  for name in "${names[@]}"; do
    case "$name" in
      deckterm-broker|deckterm-capture|deckterm-fs-helper) ;;
      *) state="" ;;
    esac
  done
  if [[ "$owner" != this || -z "$state" ]]; then
    helper_problem="the comparison gave an answer this command does not read"
    return 0
  fi
  helper_state=$state
  if (( ${#names[@]} > 0 )); then
    helper_names=$(IFS=,; printf '%s' "${names[*]}")
    helper_names=${helper_names//,/, }
  fi
  return 0
}
