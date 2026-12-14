// What start-up under per-user isolation does with the shared tmux session of
// a terminal opened before isolation was switched on (a row that is not
// brokered: isolation_reconcile_legacy_row). Its shell runs as the service
// account in DeckTerm's own shared tmux server; DeckTerm never gives such a
// terminal back with isolation on, so the session is ended with its row,
// through the same call a start-up without isolation uses for a session whose
// row is ended (killTmuxSessionIfLast in backend/server.ts). Design
// docs/plans/2026-12-12-isolation-survives-restart-design.md (V6, note of 14
// December 2026) and docs/plans/2026-12-14-isolation-switch-command.md.
//
// Only rows that are NOT brokered come here: a brokered row is never asked
// about on the shared tmux server. The session name is the one DeckTerm
// derives from the row's id; nothing a person typed reaches tmux.

/** What became of the shared session; written into the row's audit data. */
export type LegacySharedSessionOutcome =
  /** tmux ended the session (and its shell and programs). */
  | "ended"
  /** tmux could not end it, but the session is not there (no tmux server
   *  after a reboot, or the shell had exited): nothing runs. */
  | "already_gone"
  /** It could not be ended and may still run: a failed or unanswered stop. */
  | "not_ended"
  /** The tmux backend is off: there is no shared session, nothing was asked. */
  | "no_tmux_backend";

export type LegacySharedSessionDeps = {
  /** TMUX_BACKEND and a shared tmux backend exist. */
  tmuxBackendOn: boolean;
  /** Ends the session; true when it did (killTmuxSessionIfLast). */
  kill: (sessionName: string) => Promise<boolean>;
  /** After a failed stop: whether the session is still there. */
  liveness: (sessionName: string) => Promise<"alive" | "missing" | "unknown">;
  /** The whole attempt (stop, then the liveness question) is bounded by this. */
  timeoutMs: number;
};

export async function endLegacySharedSession(
  sessionName: string,
  deps: LegacySharedSessionDeps,
): Promise<LegacySharedSessionOutcome> {
  if (!deps.tmuxBackendOn) return "no_tmux_backend";
  let timer: ReturnType<typeof setTimeout> | undefined;
  const late = new Promise<LegacySharedSessionOutcome>((resolve) => {
    timer = setTimeout(() => resolve("not_ended"), deps.timeoutMs);
  });
  const attempt = (async (): Promise<LegacySharedSessionOutcome> => {
    if (await deps.kill(sessionName)) return "ended";
    return (await deps.liveness(sessionName)) === "missing" ? "already_gone" : "not_ended";
  })().catch((): LegacySharedSessionOutcome => "not_ended");
  try {
    return await Promise.race([attempt, late]);
  } finally {
    clearTimeout(timer);
  }
}
