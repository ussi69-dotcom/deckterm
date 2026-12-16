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
// outlive it (slow answers, second slice: docs/plans/2026-12-16-slow-answers.md).
// A network git call is the case: git starts git-remote-http (or ssh), which
// inherits git's stderr. Sending SIGTERM to git alone left that helper
// running, and a wait for the end of the pipes then never ended while the
// helper held one open (measured: a fetch from a remote that accepted the
// connection and never answered got no answer after 120 s, and the helpers
// were still running).
//
// The command starts in a new session (Bun.spawn `detached`, which calls
// setsid() in the child: it leads a new process group whose id is its pid,
// without a controlling terminal). Three ways a call ends:
//
// - It ends by itself: the leader exits and both pipes reach their end. Read
//   exactly as before (both pipes to the end, decoded like Response.text()).
// - The leader exits by itself before the limit. That is the usual order
//   (the exit is often seen before the end of the pipes), so the pipes then
//   get an IDLE limit of GROUP_DRAIN_MS: the reads go on as long as output
//   arrives, and stop only after GROUP_DRAIN_MS without a byte, and only
//   after the reads had the event loop's I/O turn (see idleDrain below), so a
//   late event loop never cuts output that was waiting. Only a pipe really
//   held open (by a background child of a hook that left the group, say)
//   ends this way: the call returns the leader's own exit code with
//   everything read, marked `pipesHeld`. Nothing is signalled: what holds
//   the pipe is left alone, as it would be in a terminal.
// - The time limit or the output limit (GROUP_OUTPUT_MAX_BYTES for stdout and
//   stderr together) fires first: the whole group gets SIGTERM, and
//   GROUP_KILL_GRACE_MS later SIGKILL, also when the call has answered by
//   then (a child that ignores SIGTERM and closed its pipes would survive
//   otherwise). GROUP_DRAIN_MS after the SIGKILL the reads are given up and
//   the call answers at once, without waiting for the leader any longer. So a
//   stopped call answers at most about 2 s after its limit; its code is the
//   leader's (128 + the signal) or, when the leader reported nothing or 0,
//   GROUP_STOPPED_CODE.
//
// Why the signals reach only this call's processes. The SIGTERM is sent only
// while the leader has not been reaped (alive or a zombie, its pid cannot be
// given to another process, so the group id is still this call's). The
// SIGKILL after the grace may come after the leader was reaped and the group
// emptied; its id could then name another group only if the kernel's pid
// counter wrapped (pid_max, at least 32,768 process starts) within that one
// second. Signals are never sent to a leader that ended by itself before the
// limit.
//
// Prompts. Without a controlling terminal nothing in the group can ask on a
// terminal (ssh's password and host key questions fail at once). Whatever
// waits in another way (a credential helper, SSH_ASKPASS, a hook) is bounded
// by the time limit and ends with the group.

export const GROUP_KILL_GRACE_MS = 1_000;
export const GROUP_DRAIN_MS = 1_000;
// Stdout and stderr together. No caller of runGit caps its output, so this is
// the only bound: a hook or a pathological repository could otherwise fill
// memory within the time limit (chunks, the joined buffer and the string are
// three copies). The largest honest outputs are a whole working tree's diff
// or status and `git show` of one file at a ref; the page already refuses to
// edit a file over 2 MiB, and a JSON answer of 64 MiB is far past what the
// panels can show.
export const GROUP_OUTPUT_MAX_BYTES = 64 * 1024 * 1024;
/** The code of a stopped call whose leader reported nothing (or 0). */
export const GROUP_STOPPED_CODE = 124;

export type GroupCommandResult = {
  /** The leader's exit code as Bun reports it (128 + the signal for a killed
   *  leader); GROUP_STOPPED_CODE for a stopped call without one. */
  code: number;
  stdout: string;
  stderr: string;
  /** The time limit fired. */
  timedOut: boolean;
  /** The output limit fired (the output is cut). */
  tooLarge: boolean;
  /** The leader ended by itself, but a process outside the group still held
   *  a pipe after the drain: the reads were stopped, nothing was signalled. */
  pipesHeld: boolean;
  /** A signal to the group failed for another reason than "no such group". */
  signalError?: string;
  /** The process group of the call (the leader's pid), for tests. */
  pgid: number;
};

type SpawnedGroup = {
  pid: number;
  exited: Promise<number>;
  stdout: unknown;
  stderr: unknown;
};

function collectBytes(
  stream: ReadableStream<Uint8Array>,
  onBytes: (n: number) => boolean,
) {
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let error: unknown = null;
  let stopped = false;
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (end || stopped) return;
      if (value) {
        if (!onBytes(value.byteLength)) return;
        chunks.push(value);
      }
    }
  })().catch((err) => {
    if (!stopped) error = err;
  });
  return {
    done,
    get error() {
      return error;
    },
    cancel: () => {
      stopped = true;
      void reader.cancel().catch(() => {});
    },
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
    maxOutputBytes = GROUP_OUTPUT_MAX_BYTES,
    onStart,
    spawn,
  }: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs: number;
    graceMs?: number;
    drainMs?: number;
    maxOutputBytes?: number;
    /** Tests: told the group id as soon as the command has started. */
    onStart?: (pgid: number) => void;
    /** Tests: a stand-in for Bun.spawn. */
    spawn?: (argv: string[], options: Record<string, unknown>) => SpawnedGroup;
  },
): Promise<GroupCommandResult> {
  const options = {
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  } as const;
  // A failure to start throws, as Bun.spawn did before.
  const proc: SpawnedGroup = spawn ? spawn(argv, options) : Bun.spawn(argv, options);
  const pgid = proc.pid;

  let leaderExit: number | null = null;
  let leaderError: unknown = null;
  let leaderSettled = false;
  const exited = proc.exited.then(
    (code) => {
      leaderExit = code;
      leaderSettled = true;
    },
    (err) => {
      leaderError = err;
      leaderSettled = true;
    },
  );

  let timedOut = false;
  let tooLarge = false;
  let stopping = false;
  let endedByItself = false;
  let signalError: string | undefined;
  const signalGroup = (signal: "SIGTERM" | "SIGKILL") => {
    if (endedByItself) return;
    try {
      process.kill(-pgid, signal);
    } catch (err) {
      if ((err as { code?: string }).code !== "ESRCH") {
        signalError = `${signal}: ${String(err)}`;
      }
    }
  };

  const timers: ReturnType<typeof setTimeout>[] = [];
  let giveUp!: () => void;
  const givenUp = new Promise<"givenUp">((resolve) => {
    giveUp = () => resolve("givenUp");
  });
  let outputBytes = 0;
  // Every chunk counts as activity, for the drain's idle limit below.
  let activity = 0;
  let lastActivityAt = 0;
  let out: ReturnType<typeof collectBytes> | null = null;
  let err: ReturnType<typeof collectBytes> | null = null;

  // The time limit or the output limit: stop the whole group.
  const stopGroup = () => {
    if (stopping || endedByItself) return;
    stopping = true;
    if (!leaderSettled) signalGroup("SIGTERM");
    // Not cleared when the call answers: the SIGKILL follows in any case.
    const kill = setTimeout(() => signalGroup("SIGKILL"), graceMs);
    (kill as { unref?: () => void }).unref?.();
    timers.push(setTimeout(giveUp, graceMs + drainMs));
  };
  const countBytes = (n: number) => {
    activity++;
    lastActivityAt = performance.now();
    outputBytes += n;
    if (outputBytes <= maxOutputBytes) return true;
    tooLarge = true;
    out?.cancel();
    err?.cancel();
    stopGroup();
    return false;
  };

  // The drain after a leader that ended by itself: an IDLE limit, never the
  // clock alone. It ends only after drainMs in which no chunk arrived (each
  // chunk starts the wait again; the end of the pipes ends the race at once),
  // and even then only after the reads had the event loop's I/O turn: when
  // the clock fires the loop may simply be late (a long synchronous piece of
  // work), with the rest of the output and the end of file waiting in the
  // pipe. setImmediate, then setTimeout(0), then setImmediate guarantees at
  // least one whole turn of the loop, and so one I/O poll, after the clock
  // (a timer set from an immediate cannot run before the loop has gone round
  // once); data that was waiting is then read and counted, and the wait
  // starts again.
  const idleDrain = () =>
    new Promise<"drain">((resolve) => {
      lastActivityAt = performance.now();
      const arm = (ms: number) => timers.push(setTimeout(onClock, ms));
      const onClock = () => {
        const idle = performance.now() - lastActivityAt;
        if (idle < drainMs) return void arm(drainMs - idle);
        const before = activity;
        setImmediate(() => {
          timers.push(
            setTimeout(() => {
              setImmediate(() => {
                if (activity !== before) arm(drainMs);
                else resolve("drain");
              });
            }, 0),
          );
        });
      };
      arm(drainMs);
    });

  let threw = true;
  try {
    out = collectBytes(proc.stdout as ReadableStream<Uint8Array>, countBytes);
    err = collectBytes(proc.stderr as ReadableStream<Uint8Array>, countBytes);
    onStart?.(pgid);
    timers.push(
      setTimeout(() => {
        timedOut = true;
        stopGroup();
      }, timeoutMs),
    );
    const pipes = Promise.all([out.done, err.done]);
    const all = Promise.all([pipes, exited]).then(() => "all" as const);
    let outcome: "all" | "leader" | "givenUp" | "drain" = await Promise.race([
      all,
      exited.then(() => "leader" as const),
      givenUp,
    ]);
    if (outcome === "leader" && !stopping) {
      // The leader ended by itself before any limit: never signal from now
      // on; give the pipes a short drain.
      endedByItself = true;
      for (const timer of timers) clearTimeout(timer);
      outcome = await Promise.race([
        pipes.then(() => "all" as const),
        idleDrain(),
      ]);
    } else if (outcome === "leader") {
      outcome = await Promise.race([all, givenUp]);
    }
    out.cancel();
    err.cancel();
    await Promise.all([out.done, err.done]);
    if (out.error || err.error) throw out.error || err.error;
    if (leaderError) throw leaderError;
    const stopped = timedOut || tooLarge;
    const code =
      leaderExit !== null && !(stopped && leaderExit === 0)
        ? leaderExit
        : GROUP_STOPPED_CODE;
    threw = false;
    return {
      code,
      stdout: out.text(),
      stderr: err.text(),
      timedOut,
      tooLarge,
      pipesHeld: outcome === "drain",
      ...(signalError ? { signalError } : {}),
      pgid,
    };
  } finally {
    for (const timer of timers) clearTimeout(timer);
    out?.cancel();
    err?.cancel();
    // A call that threw has nobody left to read it: stop what it started
    // (only while the leader is not reaped, so the group id is still ours).
    if (threw && !leaderSettled && !endedByItself) {
      stopping = true;
      signalGroup("SIGTERM");
      const kill = setTimeout(() => signalGroup("SIGKILL"), graceMs);
      (kill as { unref?: () => void }).unref?.();
    }
  }
}
