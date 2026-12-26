// Who has reserved the cards: the read of the slot file, one small text file that somebody on
// the host writes and removes (design: docs/plans/2026-12-26-host-monitor-slot-design.md).
//
// That the file is there is the reservation; its lines only say more about it. "Nobody has
// reserved them" is told only after a clear "it is not there"; whatever cannot be read is not
// known. The words are somebody else's: they are cleaned and cut here, and a line that is none
// of the keys below is never told.
//
// The path never leaves this module: whoever writes a line for the log gets the code of an
// error and nothing more.

import { PAUSE_FILE_WAIT_MS, createPauseFileLook } from "./host-monitor-pause";
import type { HostReadsLedger } from "./host-monitor-reads";
import { readRecordFile, statFile, timeOf, wordsOf, type RecordFile } from "./host-monitor-records";
import type { HostSlot } from "./host-monitor-types";

/** How often the file is read, or with every sample when those are rarer. */
export const SLOT_FILE_EVERY_MS = 15_000;
/** After this a read is given up. It is a look like that at the pause file, so it has the same limit. */
export const SLOT_FILE_WAIT_MS = PAUSE_FILE_WAIT_MS;
export const MAX_SLOT_FILE_BYTES = 4 * 1024;

const MAX_WHO_CHARS = 80;
const MAX_JOB_CHARS = 160;
const CARD_NUMBER = /^\d{1,3}$/;

/** What the file says of the reservation; null: it does not say it, or not so that it can be read. */
type Reservation = Omit<Extract<HostSlot, { taken: true }>, "taken" | "readAtMs">;

/** Not said as a whole when one part is no number of a card: half a list would name the wrong cards. */
function cardsOf(value: string | undefined): number[] | null {
  const parts = (value ?? "").split(/\s*,\s*|\s+/);
  if (!parts.every((part) => CARD_NUMBER.test(part))) return null;
  return [...new Set(parts.map(Number))].sort((a, b) => a - b);
}

/** Reads the lines "key: value". Of a key that comes twice the first counts, also when its value does not fit. */
export function reservationIn(text: string): Reservation {
  const said = new Map<string, string>();
  // By every sign that ends a line: what follows it is no part of the value before it.
  for (const line of text.split(/[\r\n\u0085\u2028\u2029]/)) {
    const colon = line.indexOf(":");
    if (colon < 0) continue;
    const key = line.slice(0, colon).trim().toLowerCase();
    if (!said.has(key)) said.set(key, line.slice(colon + 1).trim());
  }
  return {
    who: wordsOf(said.get("who"), MAX_WHO_CHARS),
    job: wordsOf(said.get("job"), MAX_JOB_CHARS),
    sinceMs: timeOf(said.get("since")),
    untilMs: timeOf(said.get("until")),
    cards: cardsOf(said.get("cards")),
  };
}

/** What one read learned. slot null: it is not known; code: why, for the log, where the error has a code. */
export type HostSlotSeen = { slot: HostSlot | null; code: string | null };

/**
 * Makes the function that reads the file once. It is the look at the pause file with a read in
 * its first question, and has all of its rules: only where nothing is there the folder is asked
 * for, the limit goes by the clock, there is never a second read beside one that has not come
 * back, and null means that one is under way. So one of these functions serves a monitor for its
 * whole life. atMs: the time of the sample that asks.
 */
export function createSlotFileRead({
  path,
  ledger,
  stat = statFile,
  readFile = readRecordFile,
  setTimer,
  clearTimer,
  clock,
}: {
  /** The absolute path of the slot file. */
  path: string;
  /** Where every read is counted. */
  ledger?: Pick<HostReadsLedger, "begin">;
  stat?: (path: string) => Promise<string | null>;
  readFile?: (path: string, maxBytes: number) => Promise<RecordFile | null>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (timer: unknown) => void;
  /** For the limit: a clock that nobody sets. */
  clock?: () => number;
}): (atMs: number) => Promise<HostSlotSeen | null> {
  /** What the newest read brought; it counts only when its look says that the file is there. */
  let text = "";
  const look = createPauseFileLook({
    path,
    ledger: ledger && { begin: () => ledger.begin("slot") },
    lstat: async (at) => {
      // Looked at first, so that a pipe or a device is not even opened.
      const file = (await stat(at)) === null ? null : await readFile(at, MAX_SLOT_FILE_BYTES);
      // Something is there, but nobody can say what it means.
      if (file === null) throw new Error("not a small plain file");
      text = file.text;
    },
    setTimer,
    clearTimer,
    clock,
  });

  return async (atMs) => {
    const seen = await look();
    if (seen === null) return null;
    if (seen.file === "unknown") return { slot: null, code: seen.code };
    const slot: HostSlot =
      seen.file === "absent"
        ? { taken: false, readAtMs: atMs }
        : { taken: true, ...reservationIn(text), readAtMs: atMs };
    return { slot, code: null };
  };
}
