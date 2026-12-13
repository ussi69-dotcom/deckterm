// One short-lived command with a hard time limit (limits S11, part 3).
//
// A tmux client hands its stdout to the tmux server, so when the server is
// stopped or wedged a client can hang for ever, and even a client that was
// killed can leave its stdout open (the server holds the other end). Every
// call made here therefore ends within about twice the limit: the process is
// killed (SIGKILL) at the limit, and after it exits its output is awaited for
// at most the limit again. Only the tmux client is ever killed, never a tmux
// server.

export type BoundedCommandResult = {
  /** The exit code; null when it was killed, aborted, failed to start or its
   *  output never ended. */
  code: number | null;
  stdout: string;
  stderr: string;
  /** No answer within the limit (killed, or its output never ended). */
  timedOut: boolean;
};

const NOT_RUN: BoundedCommandResult = { code: null, stdout: "", stderr: "", timedOut: false };

function collect(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) return true;
      if (value) chunks.push(value);
    }
  })().catch(() => false);
  return {
    done,
    cancel: () => void reader.cancel().catch(() => {}),
    text: () => Buffer.concat(chunks).toString("utf8"),
  };
}

export async function runBoundedCommand(
  argv: string[],
  {
    env,
    timeoutMs,
    signal,
    stderr = false,
    cwd,
  }: {
    env?: Record<string, string | undefined>;
    /** The folder the command starts in (default: this process's own). */
    cwd?: string;
    timeoutMs: number;
    signal?: AbortSignal;
    /** Also collect stderr (otherwise it is ignored). */
    stderr?: boolean;
  },
): Promise<BoundedCommandResult> {
  if (signal?.aborted) return NOT_RUN;
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      env,
      ...(cwd ? { cwd } : {}),
      stdin: "ignore",
      stdout: "pipe",
      stderr: stderr ? "pipe" : "ignore",
      timeout: timeoutMs,
      killSignal: "SIGKILL",
      ...(signal ? { signal } : {}),
    });
  } catch {
    return NOT_RUN;
  }
  const out = collect(proc.stdout as ReadableStream<Uint8Array>);
  const err = stderr ? collect(proc.stderr as ReadableStream<Uint8Array>) : null;
  const exitCode = await proc.exited;
  if (proc.signalCode != null || signal?.aborted === true) {
    out.cancel();
    err?.cancel();
    return { ...NOT_RUN, timedOut: signal?.aborted !== true };
  }
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  const finished = await Promise.race([
    Promise.all([out.done, err ? err.done : Promise.resolve(true)]).then(
      ([a, b]) => a && b,
    ),
    new Promise<false>((resolve) => {
      graceTimer = setTimeout(() => resolve(false), timeoutMs);
    }),
  ]);
  if (graceTimer) clearTimeout(graceTimer);
  if (!finished) {
    out.cancel();
    err?.cancel();
    return { ...NOT_RUN, timedOut: true };
  }
  return {
    code: exitCode,
    stdout: out.text(),
    stderr: err ? err.text() : "",
    timedOut: false,
  };
}
