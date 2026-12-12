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
// - the range freed ends at or below the lowest offset any reader of that file
//   holds (live handles and the offsets kept across a detach), so no reader
//   ever reads a freed byte, and no offset has to move.
//
// So nothing is lost or read twice, a reader that resumes from a stored offset
// reads the bytes it would have read before, and readPipeDelta's rule "a file
// shorter than the offset starts again at 0" never fires because the size never
// shrinks. A log no reader in this server follows (a session nothing is
// attached to) is never read from its start again: the next attach starts at
// the end of the file. Of such a log the newest half ceiling is kept.

import { stat } from "node:fs/promises";

/** Freed ranges end on a whole block (the file system's usual 4 KiB). */
export const PIPE_LOG_BLOCK_BYTES = 4096;

/** fallocate answers in milliseconds; past this it is killed. */
const PUNCH_TIMEOUT_MS = 5_000;

/**
 * Where to free a log up to, or null when nothing needs freeing: the log holds
 * no more than ceilingBytes on disk, or nothing below the lowest reader is left.
 */
export function pipeLogTrimEnd({
  size,
  allocatedBytes,
  readerOffsets,
  ceilingBytes,
}: {
  size: number;
  allocatedBytes: number;
  readerOffsets: readonly number[];
  ceilingBytes: number;
}): number | null {
  if (allocatedBytes <= ceilingBytes) return null;
  const keepFrom =
    readerOffsets.length > 0
      ? Math.min(...readerOffsets)
      : size - Math.floor(ceilingBytes / 2);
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

export function createPipeLogTrimmer({
  ceilingBytes,
  fallocatePath = Bun.which("fallocate", { PATH: "/usr/bin:/bin:/usr/sbin:/sbin" }) ??
    "fallocate",
  onUnsupported = () => {},
  onFailed = () => {},
}: {
  ceilingBytes: number;
  fallocatePath?: string;
  /** Called once: this machine cannot free part of a file. */
  onUnsupported?: (why: string) => void;
  onFailed?: (path: string, why: string) => void;
}) {
  // Where each log was last freed up to, so the same range is not punched
  // again on every tick while a reader stays behind.
  const freedTo = new Map<string, number>();
  let unsupported = false;

  async function trimOne(path: string, readerOffsets: readonly number[]): Promise<PipeLogTrimOutcome> {
    if (unsupported) return { path, outcome: "unsupported" };
    let info;
    try {
      info = await stat(path);
    } catch {
      freedTo.delete(path);
      return { path, outcome: "unchanged" };
    }
    const end = pipeLogTrimEnd({
      size: info.size,
      allocatedBytes: info.blocks * 512,
      readerOffsets,
      ceilingBytes,
    });
    if (end === null || end <= (freedTo.get(path) ?? 0)) {
      return { path, outcome: "unchanged" };
    }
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
    /** Frees what every reader has read, for each log over its ceiling. */
    async run(
      files: ReadonlyArray<{ path: string; readerOffsets: readonly number[] }>,
    ): Promise<PipeLogTrimOutcome[]> {
      const seen = new Set(files.map((file) => file.path));
      for (const path of freedTo.keys()) if (!seen.has(path)) freedTo.delete(path);
      const outcomes: PipeLogTrimOutcome[] = [];
      for (const file of files) outcomes.push(await trimOne(file.path, file.readerOffsets));
      return outcomes;
    },
  };
}
