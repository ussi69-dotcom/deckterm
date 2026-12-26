// The hold: the note "the host holds reads back now", one for the process
// (design: docs/plans/2026-12-25-host-monitor-host-pause-design.md, part 4).
//
// The host monitor sees the pause file, and the rest of DeckTerm reads the machine far from
// it. So the monitor says here that a pause was asked for and that it is over, and the places
// whose reads can wait ask here before they read. Nobody else decides anything by it: a
// server without a pause file never sets it.
//
// A place that is counted stands inside: a request that is held back never reaches its count.
// What has begun is never cut off. It is waited for, and until it has come back the monitor
// does not say that the pause is in force.

/** The reads of the rest of DeckTerm that can wait without breaking a terminal. */
export type HostHeldKind = "toolbar" | "process-list" | "operators" | "list-git";
/** The same, in the order in which they are told. */
export const HOST_HELD_KINDS: readonly HostHeldKind[] = ["toolbar", "process-list", "operators", "list-git"];

/** "host": the file is there. "unchecked": it could not be checked. "first-look": not looked at yet. */
export type HostHoldReason = "host" | "unchecked" | "first-look";

export type HostHold = {
  /** The monitor says it, at the moment a pause is asked for and at its end. */
  set(why: HostHoldReason | null): void;
  why(): HostHoldReason | null;
  /** How often a hold has ended: whoever keeps something across reads sees by it that one lay between. */
  ends(): number;
  /** Held: whenHeld() alone, and nothing is read. Else read(), which is open here until it settles. */
  run<T>(kind: HostHeldKind, read: () => Promise<T>, whenHeld: () => T | Promise<T>): Promise<T>;
  /**
   * What has begun and has not come back, each kind once and in the order above. None can
   * begin while held, so then it is what began before.
   */
  open(): HostHeldKind[];
  /** From now on this is called whenever one of those comes back while held, whole or failed. */
  whenOneEnds(tell: () => void): void;
};

export function createHostHold(): HostHold {
  let reason: HostHoldReason | null = null;
  let ended = 0;
  let tellEnd = () => {};
  /** How many of each kind are under way. */
  const underWay = new Map<HostHeldKind, number>();
  const countOf = (kind: HostHeldKind) => underWay.get(kind) ?? 0;

  function cameBack(kind: HostHeldKind): void {
    underWay.set(kind, countOf(kind) - 1);
    // Without a hold nobody waits for it.
    if (reason === null) return;
    try {
      tellEnd();
    } catch {
      // Whoever waits for the end is no reason to fail the read.
    }
  }

  return {
    set(why) {
      // Another reason is still the same hold.
      if (reason !== null && why === null) ended++;
      reason = why;
    },
    why: () => reason,
    ends: () => ended,

    // Up to its first await this runs in the turn of the caller: between the question whether
    // it is held and the read nobody can set a hold, and a counted place keeps its order.
    async run<T>(kind: HostHeldKind, read: () => Promise<T>, whenHeld: () => T | Promise<T>): Promise<T> {
      if (reason !== null) return whenHeld();
      underWay.set(kind, countOf(kind) + 1);
      try {
        return await read();
      } finally {
        cameBack(kind);
      }
    },

    open: () => HOST_HELD_KINDS.filter((kind) => countOf(kind) > 0),
    whenOneEnds(tell) {
      tellEnd = tell;
    },
  };
}

/** The one of this process. */
export const hostHold: HostHold = createHostHold();
