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

// One command in a process group of its own, for a call whose children may
// outlive it (limits of slow answers, second slice: docs/plans/
// 2026-12-16-slow-answers.md). A network git call is the case: git starts
// git-remote-http (or ssh), which inherits git's stderr. Sending SIGTERM to
// git alone leaves that helper running, and a wait for the end of the pipes
// then never ends while the helper holds one open (measured: a fetch from a
// remote that accepted the connection and never answered got no answer after
// 120 s, and the helpers were still running).
//
// So the command starts in a new session (Bun.spawn `detached`, which calls
// setsid(): the command becomes the leader of a new process group whose id is
// its pid, with no controlling terminal). When the limit fires, the whole
// group gets SIGTERM; whatever is still in it GROUP_KILL_GRACE_MS later gets
// SIGKILL; and if a pipe is still open GROUP_DRAIN_MS after that (held by a
// process that left the group, which git and its helpers do not do), the
// reads are given up. A call therefore ends at most about 2 s after its
// limit. A call that ends in time is read exactly as before: both pipes to
// their end, decoded as UTF-8 the way Response.text() does.
//
// Why this is safe. The group id is the leader's pid, which the kernel does
// not give to a new process while any member of the group is alive; the
// signals are sent only while the call is still running (never after it
// settled). Without a controlling terminal ssh cannot ask for a password or a
// host key on a terminal, so it fails at once instead of waiting.

export const GROUP_KILL_GRACE_MS = 1_000;
export const GROUP_DRAIN_MS = 1_000;

export type GroupCommandResult = {
  /** The exit code as Bun reports it (128 + the signal for a killed call). */
  code: number;
  stdout: string;
  stderr: string;
  /** The limit fired before the command and its pipes ended. */
  timedOut: boolean;
  /** The process group of the call (the leader's pid), for tests. */
  pgid: number;
};

function collectBytes(stream: ReadableStream<Uint8Array>) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end) return;
      if (value) chunks.push(value);
    }
  })().catch(() => {});
  return {
    done,
    cancel: () => void reader.cancel().catch(() => {}),
    // TextDecoder drops a leading byte order mark and replaces invalid bytes,
    // as Response.text() did before.
    text: () => new TextDecoder().decode(Buffer.concat(chunks)),
  };
}

export async function runCommandGroup(
  argv: string[],
  {
    cwd,
    env,
    timeoutMs,
    graceMs = GROUP_KILL_GRACE_MS,
    drainMs = GROUP_DRAIN_MS,
    onStart,
  }: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs: number;
    graceMs?: number;
    drainMs?: number;
    /** Tests: told the group id as soon as the command has started. */
    onStart?: (pgid: number) => void;
  },
): Promise<GroupCommandResult> {
  const proc = Bun.spawn(argv, {
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  });
  const pgid = proc.pid;
  onStart?.(pgid);
  const out = collectBytes(proc.stdout as ReadableStream<Uint8Array>);
  const err = collectBytes(proc.stderr as ReadableStream<Uint8Array>);
  let settled = false;
  let timedOut = false;
  const signalGroup = (signal: "SIGTERM" | "SIGKILL") => {
    if (settled) return;
    try {
      process.kill(-pgid, signal);
    } catch {
      // the group is already gone
    }
  };
  const timers: ReturnType<typeof setTimeout>[] = [];
  let giveUp!: () => void;
  const givenUp = new Promise<void>((resolve) => {
    giveUp = resolve;
  });
  timers.push(
    setTimeout(() => {
      timedOut = true;
      signalGroup("SIGTERM");
      timers.push(
        setTimeout(() => {
          signalGroup("SIGKILL");
          timers.push(setTimeout(giveUp, drainMs));
        }, graceMs),
      );
    }, timeoutMs),
  );
  const ended = Promise.all([out.done, err.done, proc.exited]);
  await Promise.race([ended, givenUp]);
  settled = true;
  for (const timer of timers) clearTimeout(timer);
  out.cancel();
  err.cancel();
  // The leader is dead by now (it ended, or it got SIGKILL), so this is short.
  const code = await proc.exited;
  return { code, stdout: out.text(), stderr: err.text(), timedOut, pgid };
}
