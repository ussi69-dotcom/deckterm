// Isolation plan slice I10 (round 2): how often the runtime sync may ask a
// brokered terminal's own tmux server about its pane. Every question is one
// run of the root helper through sudo (one system log line), so a brokered
// terminal is asked at most once per BROKERED_SYNC_MIN_INTERVAL_MS, and not at
// all while its pane has printed nothing since the last usable answer, except
// one refresh per BROKERED_SYNC_REFRESH_MS. The first sync of a terminal handle
// (after an attach or a restore) always asks. Legacy terminals do not use this.

export const BROKERED_SYNC_MIN_INTERVAL_MS = 10_000;
export const BROKERED_SYNC_REFRESH_MS = 60_000;

/** What one terminal handle remembers between syncs. */
export type BrokeredSyncPace = {
  /** When its pane was last asked; null before the first sync. */
  lastAskedAt: number | null;
  /** The pane output count taken before the last question that got a usable
   *  answer; null until one did. */
  lastUsableOutputSeq: number | null;
};

export function newBrokeredSyncPace(): BrokeredSyncPace {
  return { lastAskedAt: null, lastUsableOutputSeq: null };
}

/**
 * Whether the sync may ask now. `outputSeq` counts what the pane has printed
 * (live output and the pipe log), read just before this call.
 */
export function shouldAskBrokeredPane(
  pace: BrokeredSyncPace,
  { now, outputSeq }: { now: number; outputSeq: number },
  {
    minIntervalMs = BROKERED_SYNC_MIN_INTERVAL_MS,
    refreshMs = BROKERED_SYNC_REFRESH_MS,
  }: { minIntervalMs?: number; refreshMs?: number } = {},
): boolean {
  if (pace.lastAskedAt === null) return true;
  const sinceAsked = now - pace.lastAskedAt;
  if (sinceAsked < minIntervalMs) return false;
  if (pace.lastUsableOutputSeq === null) return true;
  if (outputSeq !== pace.lastUsableOutputSeq) return true;
  return sinceAsked >= refreshMs;
}
