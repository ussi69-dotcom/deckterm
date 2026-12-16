// Keeps each tmux terminal's pipe log (limits S11, part 1; design
// docs/plans/2026-12-12-runaway-limits-design.md).
//
// A tmux terminal's pipe log is a file that tmux pipe-pane appends the pane's
// output to (`exec cat >> <log>`); the server reads it by offset for
// shell-integration markers and notification escapes (readPipeDelta, the 2 s
// pump and the early read after output). Nothing used to shrink it, so a
// flood of output (a runaway log, `yes`) filled the disk the database lives on.
//
// The bound: once a log holds more than its ceiling on disk, the part every
// reader in this server has already read is freed with a punched hole
// (fallocate --punch-hole, which keeps the file's size). The invariant this
// relies on:
//
// - the writer opened the file with O_APPEND (`>>`), so it only ever writes at
//   the current end and never rewrites an earlier byte;
// - a punched hole frees the disk blocks of a range but keeps every offset and
//   the file's size; reading a hole gives zeros;
// - the range freed ends at or below the offset of every LIVE reader of that
//   file (a terminal attached in this server, whose offset the pump advances
//   every 2 s), so a live reader never reads a freed byte;
// - a HELD offset (one kept across a detach until the terminal is attached
//   again, which may never happen) protects only the newest half ceiling: a
//   held offset further back would pin the log and let a flood fill the disk.
//   When the freed range ends above a held offset, the caller is told the end
//   (onFree) BEFORE the punch starts and raises that held offset to the end,
//   so a re-attach resumes after the hole, never inside it;
// - the readers' offsets are asked for after the file was measured and right
//   before fallocate is started, with no await in between, so a reader that
//   attaches while the trimmer runs is counted.
//
// So no live reader loses or re-reads a byte, no offset of a live reader moves,
// and readPipeDelta's rule "a file shorter than the offset starts again at 0"
// never fires because the size never shrinks. A detached reader whose held
// offset was raised skips the output it had not read yet. A log nobody reads
// (a session nothing is attached to) is never read from its start again: the
// next attach starts at the end of the file. Of such a log the newest half
// ceiling is kept. Only regular files are touched: a symbolic link or anything
// else in the pipe folder is left alone.

import { lstat } from "node:fs/promises";

/** Freed ranges end on a whole block (the file system's usual 4 KiB). */
export const PIPE_LOG_BLOCK_BYTES = 4096;

/**
 * The newest part of a log the trimmer keeps for an offset held across a
 * detach and for a log nobody reads: half the ceiling. A reader further
 * behind than this jumps to the newest part of the log (readPipeDelta's keep
 * distance), so the two rules agree on what counts as still readable.
 */
export function pipeLogKeepBytes(ceilingBytes: number): number {
  return Math.floor(ceilingBytes / 2);
}

/** fallocate answers in milliseconds; past this it is killed. */
const PUNCH_TIMEOUT_MS = 5_000;

/**
 * Where to free a log up to, or null when nothing needs freeing: the log holds
 * no more than ceilingBytes on disk, or nothing below the lowest reader is left.
 * readerOffsets are the live readers (each counts as it is); heldOffsets are
 * offsets kept across a detach, which count only down to the newest half
 * ceiling (size - ceilingBytes / 2), the same floor a log nobody reads gets.
 */
export function pipeLogTrimEnd({
  size,
  allocatedBytes,
  readerOffsets,
  heldOffsets = [],
  ceilingBytes,
}: {
  size: number;
  allocatedBytes: number;
  readerOffsets: readonly number[];
  heldOffsets?: readonly number[];
  ceilingBytes: number;
}): number | null {
  if (allocatedBytes <= ceilingBytes) return null;
  const floor = size - pipeLogKeepBytes(ceilingBytes);
  const counted = [...readerOffsets, ...heldOffsets.map((offset) => Math.max(offset, floor))];
  const keepFrom = counted.length > 0 ? Math.min(...counted) : floor;
  const end =
    Math.floor(Math.min(Math.max(keepFrom, 0), size) / PIPE_LOG_BLOCK_BYTES) *
    PIPE_LOG_BLOCK_BYTES;
  return end > 0 ? end : null;
}

export type PipeLogTrimOutcome =
  | { path: string; outcome: "unchanged" }
  | { path: string; outcome: "freed"; freedTo: number }
  | { path: string; outcome: "unsupported" }
  | { path: string; outcome: "failed" };

type PunchResult = "freed" | "unsupported" | "failed";

async function punchHole(
  fallocatePath: string,
  path: string,
  length: number,
): Promise<{ result: PunchResult; said: string }> {
  let proc;
  try {
    proc = Bun.spawn(
      [fallocatePath, "--punch-hole", "--offset", "0", "--length", String(length), path],
      {
        stdin: "ignore",
        stdout: "ignore",
        stderr: "pipe",
        timeout: PUNCH_TIMEOUT_MS,
        killSignal: "SIGKILL",
        env: { PATH: "/usr/bin:/bin", LANG: "C" },
      },
    );
  } catch (err) {
    // No such program: nothing on this machine can free a range.
    return { result: "unsupported", said: err instanceof Error ? err.message : String(err) };
  }
  const [code, said] = await Promise.all([
    proc.exited,
    new Response(proc.stderr).text().catch(() => ""),
  ]);
  if (code === 0) return { result: "freed", said: "" };
  // The file system cannot punch holes (EOPNOTSUPP): it never will.
  if (/not supported/i.test(said)) return { result: "unsupported", said: said.trim() };
  return { result: "failed", said: said.trim() };
}

/** The readers of one log, as they are at the moment of asking. */
export type PipeLogReaders = {
  /** Offsets of handles attached now; the pump advances them. */
  live: readonly number[];
  /** Offsets kept across a detach for a later re-attach. */
  held: readonly number[];
};

export function createPipeLogTrimmer({
  ceilingBytes,
  readersOf,
  onFree = () => {},
  fallocatePath = Bun.which("fallocate", { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }) ??
    "fallocate",
  onUnsupported = () => {},
  onFailed = () => {},
}: {
  ceilingBytes: number;
  /**
   * The readers of a log. Called synchronously right before fallocate is
   * started, so it must read the current state, not a copy made earlier.
   */
  readersOf: (path: string) => PipeLogReaders;
  /**
   * Called synchronously with the end of the range about to be freed, before
   * fallocate starts: a held offset below it must be raised to it. If the
   * punch then fails the raised offset stays; that reader skips output it had
   * not read, and nothing is ever read from a hole.
   */
  onFree?: (path: string, end: number) => void;
  fallocatePath?: string;
  /** Called once: this machine cannot free part of a file. */
  onUnsupported?: (why: string) => void;
  onFailed?: (path: string, why: string) => void;
}) {
  // Where each log was last freed up to, so the same range is not punched
  // again on every tick while a reader stays behind.
  const freedTo = new Map<string, number>();
  let unsupported = false;

  async function trimOne(path: string): Promise<PipeLogTrimOutcome> {
    if (unsupported) return { path, outcome: "unsupported" };
    let info;
    try {
      // lstat: a symbolic link is not followed, so only the log itself is
      // ever punched.
      info = await lstat(path);
    } catch {
      freedTo.delete(path);
      return { path, outcome: "unchanged" };
    }
    if (!info.isFile()) return { path, outcome: "unchanged" };
    // A record past the size is of an earlier log on this path (removed and
    // made again, or emptied): forgotten, or the new log would not be freed
    // until it outgrew the old record.
    if ((freedTo.get(path) ?? 0) > info.size) freedTo.delete(path);
    // A log under its ceiling needs no reader count at all.
    if (info.blocks * 512 <= ceilingBytes) return { path, outcome: "unchanged" };
    // From here to the start of fallocate there is no await: a reader that
    // attached while the file was measured is in this answer.
    const readers = readersOf(path);
    const end = pipeLogTrimEnd({
      size: info.size,
      allocatedBytes: info.blocks * 512,
      readerOffsets: readers.live,
      heldOffsets: readers.held,
      ceilingBytes,
    });
    if (end === null || end <= (freedTo.get(path) ?? 0)) {
      return { path, outcome: "unchanged" };
    }
    onFree(path, end);
    const punched = await punchHole(fallocatePath, path, end);
    if (punched.result === "unsupported") {
      unsupported = true;
      onUnsupported(punched.said || "fallocate --punch-hole is not supported here");
      return { path, outcome: "unsupported" };
    }
    if (punched.result === "failed") {
      onFailed(path, punched.said);
      return { path, outcome: "failed" };
    }
    freedTo.set(path, end);
    return { path, outcome: "freed", freedTo: end };
  }

  return {
    /**
     * Where this trimmer last freed the log up to (0 when never): the bytes
     * below read as zeros. Set once the punch has worked.
     */
    freedEnd(path: string, size?: number): number {
      const end = freedTo.get(path) ?? 0;
      // Freed past the log's size: the record is of an earlier log on this
      // path (removed and made again, or emptied). Forget it, so it never
      // applies to the new log once that grows past it.
      if (size !== undefined && end > size) {
        freedTo.delete(path);
        return 0;
      }
      return end;
    },
    /** Frees what every reader has read, for each log over its ceiling. */
    async run(paths: readonly string[]): Promise<PipeLogTrimOutcome[]> {
      const seen = new Set(paths);
      for (const path of freedTo.keys()) if (!seen.has(path)) freedTo.delete(path);
      const outcomes: PipeLogTrimOutcome[] = [];
      for (const path of paths) outcomes.push(await trimOne(path));
      return outcomes;
    },
  };
}
