// What start-up under per-user isolation does with the shared tmux session of
// a terminal opened before isolation was switched on (a row that is not
// brokered: isolation_reconcile_legacy_row). Its shell runs as the service
// account in DeckTerm's own shared tmux server; DeckTerm never gives such a
// terminal back with isolation on, so the session is ended with its row.
// Design docs/plans/2026-12-12-isolation-survives-restart-design.md (V6, note
// of 14 December 2026) and docs/plans/2026-12-14-isolation-switch-command.md.
//
// The order: first whether the session is there (by exact name, with its own
// limit); a session that is gone is asked nothing more and logs nothing.
// Otherwise, if the caller still wants it (mayStop), ONE stop by exact name,
// with its own limit. Each tmux client has its own limit and is killed at
// it; after a limit nothing more is asked.
//
// Only rows that are NOT brokered come here: a brokered row is never asked
// about on the shared tmux server. The session name is the one DeckTerm
// derives from the row's id; nothing a person typed reaches tmux.

/** What became of the shared session; written into the row's audit data. */
export type LegacySharedSessionOutcome =
  /** tmux ended the session (and its shell and programs). */
  | "ended"
  /** The session is not there (no tmux server after a reboot, or the shell
   *  had exited): nothing runs, and no stop was asked. */
  | "already_gone"
  /** It may still run: the liveness question or the stop failed, or did not
   *  answer within its limit. */
  | "not_ended"
  /** The tmux backend is off: there is no shared session, nothing was asked. */
  | "no_tmux_backend";

/** "not_reached": no stop was started because `mayStop` said no (start-up
 *  stopped waiting, or the row is no longer active). The caller leaves the
 *  row as it is; it is judged again when next opened. */
export type LegacySharedSessionResult = LegacySharedSessionOutcome | "not_reached";

export type LegacySharedSessionDeps = {
  /** TMUX_BACKEND and a shared tmux backend exist. */
  tmuxBackendOn: boolean;
  /** Whether the exact session is there; the probe is killed at the limit,
   *  and `timedOut` says so. */
  liveness: (
    sessionName: string,
    timeoutMs: number,
  ) => Promise<{ liveness: "alive" | "missing" | "unknown"; timedOut: boolean }>;
  /** One stop by exact name; the tmux client is killed at the limit. */
  stop: (
    sessionName: string,
    timeoutMs: number,
  ) => Promise<"ended" | "failed" | "no_answer">;
  /** Asked right after the liveness answer, before anything else. */
  mayStop: () => boolean;
  livenessTimeoutMs: number;
  stopTimeoutMs: number;
};

export async function endLegacySharedSession(
  sessionName: string,
  deps: LegacySharedSessionDeps,
): Promise<LegacySharedSessionResult> {
  if (!deps.tmuxBackendOn) return "no_tmux_backend";
  let probe: Awaited<ReturnType<LegacySharedSessionDeps["liveness"]>>;
  try {
    probe = await deps.liveness(sessionName, deps.livenessTimeoutMs);
  } catch {
    probe = { liveness: "unknown", timedOut: false };
  }
  if (probe.liveness === "missing") return "already_gone";
  // Asked before a failed or timed-out probe becomes a final outcome: a
  // caller that was superseded meanwhile (start-up stopped waiting, or the
  // row was ended) records nothing.
  if (!deps.mayStop()) return "not_reached";
  // After a limit nothing more is asked about this session.
  if (probe.timedOut) return "not_ended";
  try {
    return (await deps.stop(sessionName, deps.stopTimeoutMs)) === "ended"
      ? "ended"
      : "not_ended";
  } catch {
    return "not_ended";
  }
}
