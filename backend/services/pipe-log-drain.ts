// Reads a tmux terminal's pipe log in pieces of at most one read cap
// (docs/plans/2026-12-16-shared-reader-cap.md).
//
// A pipe log reader takes at most PIPE_LOG_READ_CAP_BYTES (1 MiB) into memory
// in one read and says `more` when the log holds more after it. With only the
// cap, a busy terminal's reader would fall behind: the pump reads every 2 s,
// so a 7 MiB burst would deliver its last marker (a command ended, "needs
// input") about 12 s late, and the trimmer, which never frees past a live
// reader, could not free the burst in the meantime. So a caller reads again
// at once while there is more, piece by piece: each piece is processed before
// the next is read, so at most one piece is held at a time, and the event
// loop runs between two reads, so a flood cannot hold up the server.

/**
 * The most bytes of a pipe log one read takes into memory, for the shared
 * tmux server's reader and the brokered (per-user) reader alike.
 */
export const PIPE_LOG_READ_CAP_BYTES = 1024 * 1024;

/** One read of a pipe log, as TmuxTerminalBackend.readPipeDelta returns it. */
export type PipeLogPiece = {
  chunk: string;
  offset: number;
  /** The read jumped over output it did not read: carries start again. */
  skipped?: boolean;
  /** The log holds more after this read: read again at once. */
  more?: boolean;
};

/**
 * Reads per call at the default ceiling: one call takes a reader from the
 * farthest it may be behind (the keep distance, 8 MiB at the default 16 MiB
 * ceiling) to the end, one 1 MiB piece at a time, and one read more. See
 * pipeLogReadsPerDrain.
 */
export const DEFAULT_PIPE_LOG_READS_PER_DRAIN = 9;

/**
 * Most reads one call makes, whatever the ceiling. A reader that still has
 * more after them goes on at the next pump or early read (the pump walks the
 * terminals one after another, so not at a fixed time), and is then under the
 * skip rule like any reader: if it has fallen further behind than the keep
 * distance by then, it skips to the newest part. 16 MiB of reading and
 * parsing is the most one call does in one go.
 */
export const MAX_PIPE_LOG_READS_PER_DRAIN = 16;

/**
 * How many reads one call makes for a reader that may be keepBytes behind
 * before it skips: enough to reach the end from there, plus one, at most
 * MAX_PIPE_LOG_READS_PER_DRAIN. The one more read takes what the others left:
 * a read that ends inside a character leaves its first bytes (up to 3) for
 * the next read, so keepBytes / capBytes reads can fall a few bytes short.
 */
export function pipeLogReadsPerDrain(keepBytes: number, capBytes: number): number {
  return Math.min(
    MAX_PIPE_LOG_READS_PER_DRAIN,
    Math.max(1, Math.ceil(keepBytes / capBytes)) + 1,
  );
}

const nextTurn = () => new Promise<void>((resolve) => setImmediate(resolve));

/**
 * Reads one handle's pipe log until it holds nothing more or maxReads reads
 * were made. After each read, in ONE synchronous step with no await in it:
 * the handle must still be the attached one (else nothing is taken and the
 * offset stays where the next handle resumes from), then `advance` moves the
 * offset (and drops the carries on a skip), then `process` takes the text.
 * So no piece is ever processed by a handle that was replaced, and no offset
 * moves past a piece nobody processed. Between two reads the event loop has a
 * turn. A read that throws gives nothing and ends the call (as a failed read
 * gave nothing before); an error of `process` is the caller's and is thrown
 * on.
 */
export async function drainPipeLog<P extends PipeLogPiece>({
  readDelta,
  isCurrent,
  advance,
  process,
  maxReads = DEFAULT_PIPE_LOG_READS_PER_DRAIN,
  yieldBetweenReads = nextTurn,
}: {
  /** One read from the handle's current offset. */
  readDelta: () => Promise<P>;
  /** The handle is still the one attached. */
  isCurrent: () => boolean;
  /** Moves the handle's offset to the piece's (and resets on a skip). */
  advance: (piece: P) => void;
  process: (chunk: string) => void;
  maxReads?: number;
  yieldBetweenReads?: () => Promise<void>;
}): Promise<void> {
  for (let reads = 0; reads < maxReads; reads++) {
    if (reads > 0) await yieldBetweenReads();
    let piece: P;
    try {
      piece = await readDelta();
    } catch {
      return;
    }
    // From here to the end of the step: no await.
    if (!isCurrent()) return;
    advance(piece);
    if (piece.chunk) process(piece.chunk);
    if (!piece.more) return;
  }
}
