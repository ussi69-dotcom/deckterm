// Where the rest of DeckTerm counts what it reads of the machine
// (design: docs/plans/2026-12-24-host-monitor-reads-design.md, "The other parts of DeckTerm, counted").
//
// The ledger belongs to the host monitor, and these reads are made far from it. So the server
// puts the monitor's ledger here while the monitor runs, and the places that read ask for a
// count here. Without a ledger (the monitor is off) nothing is counted and nothing is made.
//
// A count is only taken around what is done anyway. Whatever goes wrong in the counting ends
// here: the place that reads never sees it.

import type { HostOneRead, HostReadsLedger } from "./host-monitor-reads";
import type { HostReadKind } from "./host-monitor-types";

let ledger: Pick<HostReadsLedger, "begin"> | null = null;

/** The ledger to count in from now on; null: none. A read that is open stays with its own. */
export function setHostReadsLedger(next: Pick<HostReadsLedger, "begin"> | null): void {
  ledger = next;
}

function quietly(step: () => void): void {
  try {
    step();
  } catch {
    // A count that is lost is no reason to fail the read.
  }
}

/** One read begins; null: nobody counts. It must be ended, also when the read throws. */
export function countHostRead(kind: HostReadKind): HostOneRead | null {
  if (!ledger) return null;
  try {
    const read = ledger.begin(kind);
    return {
      gaveUp: (as) => quietly(() => read.gaveUp(as)),
      end: (outcome, files) => quietly(() => read.end(outcome, files)),
    };
  } catch {
    return null;
  }
}
