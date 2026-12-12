// Reads a tmux terminal's pipe log soon after live output (speed R3).
//
// A tmux terminal's shell-integration markers (a command started or ended,
// an agent started) and its notification escapes ("needs input", "done")
// reach the server only through the pipe log (tmux pipe-pane): tmux drops
// those escapes from the attach stream. The pipe pump reads every log every
// 2 s. Before speed R3 the page also polled the session list after every
// burst of output, and that poll read the log at once, so a finished command
// or a notification showed up within a fraction of a second. The page no
// longer polls on output, so the server reads the log of a terminal that
// printed itself, DELAY_MS after the output: a file read, no child process,
// at most one per terminal per DELAY_MS. The 2 s pump stays the backstop.

export const PIPE_READ_AFTER_OUTPUT_MS = 200;

type Timer = ReturnType<typeof setTimeout>;

export function createOutputPipeReadScheduler<T extends object>({
  read,
  delayMs = PIPE_READ_AFTER_OUTPUT_MS,
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (timer) => clearTimeout(timer),
}: {
  /** Reads and processes the terminal's new pipe output. */
  read: (term: T) => Promise<void> | void;
  delayMs?: number;
  setTimer?: (fn: () => void, ms: number) => Timer;
  clearTimer?: (timer: Timer) => void;
}) {
  const pending = new Map<T, Timer>();
  return {
    /** Live output arrived: read the log once, delayMs from the first output. */
    schedule(term: T): void {
      if (pending.has(term)) return;
      pending.set(
        term,
        setTimer(() => {
          pending.delete(term);
          void Promise.resolve()
            .then(() => read(term))
            .catch(() => {});
        }, delayMs),
      );
    },
    /** The terminal is gone: drop a read that has not run yet. */
    cancel(term: T): void {
      const timer = pending.get(term);
      if (timer === undefined) return;
      clearTimer(timer);
      pending.delete(term);
    },
    pendingCount: (): number => pending.size,
  };
}
