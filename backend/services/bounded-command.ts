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
// - The leader exits by itself before any limit. That is the usual order
//   (the exit is often seen before the end of the pipes), so the pipes then
//   get an IDLE limit of GROUP_DRAIN_MS: each chunk with bytes starts the wait
//   again (an empty one does not), and the wait is declared over only after
//   the reads had the event loop's I/O turn (see idleDrain below), so a late
//   event loop does not cut output that was waiting. Beside it a last bound,
//   GROUP_DRAIN_MAX_MS from the leader's exit, ends a pipe that keeps
//   trickling. Either way only the reads stop: the call returns the leader's
//   own exit code with everything read, marked `pipesHeld`, and says for
//   each pipe whether its end was seen (stdoutEnded, stderrEnded). Nothing
//   is signalled: what holds the pipe (a background child of a hook that left
//   the group, say) is left alone, as it would be in a terminal.
// - The time limit or the output limit (GROUP_OUTPUT_MAX_BYTES for stdout and
//   stderr together) fires while the leader has not ended: the whole group
//   gets SIGTERM, and GROUP_KILL_GRACE_MS later SIGKILL, also when the call
//   has answered by then (a child that ignores SIGTERM and closed its pipes
//   would survive otherwise). GROUP_DRAIN_MS after the SIGKILL the reads are
//   given up and the call answers at once, without waiting for the leader
//   any longer. So a stopped call answers about 2 s after its limit; its code
//   is the leader's (128 + the signal) or, when the leader reported nothing
//   or 0, GROUP_STOPPED_CODE. The output limit reached after the leader ended
//   only stops the reads. A group is stopped at most once per call.
//
// Why the signals reach only this call's processes. The SIGTERM is sent only
// while this process has not seen the leader end (its exit has not been
// reported here). Until the leader is reaped its pid cannot be given to
// another process, so the group id is still this call's; what this process
// has seen can lag behind the kernel's reaping, but the leader is reaped by
// this process's own runtime, which reports the exit when it reaps it. The
// SIGKILL follows after the grace on a timer, which a blocked event loop can
// delay; by then the leader may have been reaped and the group emptied, and
// the id could name another group only if the kernel's pid counter wrapped
// (pid_max, at least 32,768 process starts) between that reaping and the
// SIGKILL. Signals are never sent once the leader was seen ending by itself
// before a limit.
//
// Prompts. Without a controlling terminal nothing in the group can ask on a
// terminal. Whatever waits in another way (a credential helper, an
// SSH_ASKPASS program, a hook) is bounded by the time limit and ends with the
// group.

export const GROUP_KILL_GRACE_MS = 1_000;
export const GROUP_DRAIN_MS = 1_000;
// The last bound of the drain after the leader's exit. Everything the leader
// wrote is in the pipe when it exits, and reading a full pipe takes
// milliseconds; 3 s leave room for a late event loop and for a child's last
// write, and keep a call within its limit + 3 s, under the 5 s margin of the
// per-request limits in slow-answers.ts (a git read: 10 s + 5 s).
export const GROUP_DRAIN_MAX_MS = 3_000;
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
  /** The time limit fired and stopped the group. */
  timedOut: boolean;
  /** The output limit fired (the output is cut). */
  tooLarge: boolean;
  /** The leader ended by itself, but a pipe had not ended when the drain did
   *  (idle limit or last bound): the reads were stopped, nothing signalled. */
  pipesHeld: boolean;
  /** The end of each pipe was seen (not stopped by this function). */
  stdoutEnded: boolean;
  stderrEnded: boolean;
  /** A signal to the group failed for another reason than "no such group". */
  signalError?: string;
  /** The process group of the call (the leader's pid), for tests. */
  pgid: number;
};

/** The command was not started: Bun.spawn threw (the folder to start in is
 *  gone, the program is not on PATH). No process ran and nothing was read.
 *  The message is that of Bun's error, which is the cause. */
export class CommandStartError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = "CommandStartError";
  }
}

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
  const state = { failed: false, error: undefined as unknown, ended: false };
  let stopped = false;
  const done = (async () => {
    for (;;) {
      const { done: end, value } = await reader.read();
      if (stopped) return;
      if (end) {
        state.ended = true;
        return;
      }
      if (value && value.byteLength > 0) {
        if (!onBytes(value.byteLength)) return;
        chunks.push(value);
      }
    }
  })().catch((error) => {
    if (stopped) return;
    state.failed = true;
    state.error = error;
  });
  return {
    done,
    state,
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
    drainMaxMs = GROUP_DRAIN_MAX_MS,
    maxOutputBytes = GROUP_OUTPUT_MAX_BYTES,
    onStart,
    spawn,
    signal: signalForTests,
  }: {
    cwd?: string;
    env?: Record<string, string | undefined>;
    timeoutMs: number;
    graceMs?: number;
    drainMs?: number;
    drainMaxMs?: number;
    maxOutputBytes?: number;
    /** Tests: told the group id as soon as the command has started. */
    onStart?: (pgid: number) => void;
    /** Tests: a stand-in for Bun.spawn. */
    spawn?: (argv: string[], options: Record<string, unknown>) => SpawnedGroup;
    /** Tests: a stand-in for process.kill(-pgid, signal). */
    signal?: (pgid: number, signal: "SIGTERM" | "SIGKILL") => void;
  },
): Promise<GroupCommandResult> {
  const options = {
    ...(cwd ? { cwd } : {}),
    ...(env ? { env } : {}),
    stdout: "pipe",
    stderr: "pipe",
    detached: true,
  } as const;
  // A failure to start throws, as Bun.spawn did before: now a
  // CommandStartError with Bun's error as its cause, so that a caller can tell
  // "never started" from an error while the output was read.
  let proc: SpawnedGroup;
  try {
    proc = spawn ? spawn(argv, options) : Bun.spawn(argv, options);
  } catch (error) {
    throw new CommandStartError(error);
  }
  const pgid = proc.pid;

  const leader = {
    settled: false,
    code: null as number | null,
    failed: false,
    error: undefined as unknown,
  };
  let timedOut = false;
  let tooLarge = false;
  let stopping = false;
  let endedByItself = false;
  let answered = false;
  let signalError: string | undefined;
  const signalGroup = (signal: "SIGTERM" | "SIGKILL") => {
    if (endedByItself) return;
    try {
      if (signalForTests) signalForTests(pgid, signal);
      else process.kill(-pgid, signal);
    } catch (error) {
      if ((error as { code?: string }).code === "ESRCH") return;
      const line = `${signal} to process group ${pgid} failed: ${(error as { code?: string }).code ?? "error"}`;
      // After the answer nobody reads the result: log it here, one line.
      if (answered) console.warn(`[process-group] ${line}`);
      else signalError = line;
    }
  };

  const timers = new Set<ReturnType<typeof setTimeout>>();
  const later = (fn: () => void, ms: number) => {
    const timer = setTimeout(() => {
      timers.delete(timer);
      fn();
    }, ms);
    timers.add(timer);
    return timer;
  };
  let giveUp!: () => void;
  const givenUp = new Promise<"givenUp">((resolve) => {
    giveUp = () => resolve("givenUp");
  });
  let outputBytes = 0;
  // Chunks with bytes count as activity, for the drain's idle limit below.
  let activity = 0;
  let lastActivityAt = 0;
  let out: ReturnType<typeof collectBytes> | null = null;
  let err: ReturnType<typeof collectBytes> | null = null;

  // The one way a group is stopped (time limit, output limit, or a call that
  // threw), at most once per call and never once the leader was seen ending:
  // SIGTERM now, SIGKILL after the grace on a timer that the end of the call
  // does not clear. Answers whether it stopped the group.
  const stopGroup = (): boolean => {
    if (stopping || endedByItself || leader.settled) return false;
    stopping = true;
    signalGroup("SIGTERM");
    const kill = setTimeout(() => signalGroup("SIGKILL"), graceMs);
    (kill as { unref?: () => void }).unref?.();
    later(giveUp, graceMs + drainMs);
    return true;
  };
  const countBytes = (n: number) => {
    activity++;
    lastActivityAt = performance.now();
    outputBytes += n;
    if (outputBytes <= maxOutputBytes) return true;
    tooLarge = true;
    out?.cancel();
    err?.cancel();
    // After the leader ended this only stops the reads (stopGroup refuses).
    stopGroup();
    return false;
  };

  // The drain after a leader that ended by itself: an IDLE limit, never the
  // clock alone, and a last bound. One idle timer at a time. When the idle
  // clock fires, the reads first get the event loop's I/O turn: the loop may
  // simply be late (a long synchronous piece of work), with the rest of the
  // output and the end of file waiting in the pipe. setImmediate, then
  // setTimeout(0), then setImmediate guarantees at least one whole turn of
  // the loop, and so one I/O poll, after the clock (a timer set from an
  // immediate cannot run before the loop has gone round once); data that was
  // waiting is then read and counted, and the wait starts again. At
  // drainMaxMs the drain ends whatever arrives.
  const idleDrain = () =>
    new Promise<"drain">((resolve) => {
      lastActivityAt = performance.now();
      let idleTimer: ReturnType<typeof setTimeout> | null = null;
      const arm = (ms: number) => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          timers.delete(idleTimer);
        }
        idleTimer = later(onClock, ms);
      };
      const onClock = () => {
        idleTimer = null;
        const idle = performance.now() - lastActivityAt;
        if (idle < drainMs) return void arm(drainMs - idle);
        const before = activity;
        setImmediate(() => {
          later(() => {
            setImmediate(() => {
              if (activity !== before) arm(drainMs);
              else resolve("drain");
            });
          }, 0);
        });
      };
      arm(drainMs);
      later(() => resolve("drain"), drainMaxMs);
    });

  let threw = true;
  try {
    const exited = proc.exited.then(
      (code) => {
        leader.code = code;
        leader.settled = true;
      },
      (error) => {
        leader.failed = true;
        leader.error = error;
        leader.settled = true;
      },
    );
    out = collectBytes(proc.stdout as ReadableStream<Uint8Array>, countBytes);
    err = collectBytes(proc.stderr as ReadableStream<Uint8Array>, countBytes);
    onStart?.(pgid);
    later(() => {
      if (stopGroup()) timedOut = true;
    }, timeoutMs);
    const pipes = Promise.all([out.done, err.done]);
    const all = Promise.all([pipes, exited]).then(() => "all" as const);
    let outcome: "all" | "leader" | "givenUp" | "drain" = await Promise.race([
      all,
      exited.then(() => "leader" as const),
      givenUp,
    ]);
    if (outcome === "leader" && !stopping) {
      // The leader ended by itself before any limit: never signal from now
      // on; the pipes get the drain.
      endedByItself = true;
      for (const timer of timers) clearTimeout(timer);
      timers.clear();
      outcome = await Promise.race([pipes.then(() => "all" as const), idleDrain()]);
    } else if (outcome === "leader") {
      outcome = await Promise.race([all, givenUp]);
    }
    out.cancel();
    err.cancel();
    await Promise.all([out.done, err.done]);
    if (out.state.failed) throw out.state.error;
    if (err.state.failed) throw err.state.error;
    if (leader.failed) throw leader.error;
    const stopped = timedOut || tooLarge;
    const code =
      leader.code !== null && !(stopped && leader.code === 0)
        ? leader.code
        : GROUP_STOPPED_CODE;
    threw = false;
    return {
      code,
      stdout: out.text(),
      stderr: err.text(),
      timedOut,
      tooLarge,
      pipesHeld: outcome === "drain",
      stdoutEnded: out.state.ended,
      stderrEnded: err.state.ended,
      ...(signalError ? { signalError } : {}),
      pgid,
    };
  } finally {
    if (threw) {
      // Let a pending report of the leader's exit run first, so a leader
      // that had already ended is not signalled; then stop the group through
      // the one stop (it does nothing if the group was stopped already).
      await Promise.resolve();
      stopGroup();
    }
    answered = true;
    for (const timer of timers) clearTimeout(timer);
    timers.clear();
    out?.cancel();
    err?.cancel();
  }
}
