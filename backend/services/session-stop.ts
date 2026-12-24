// Stops the session behind one terminal and says whether that is proven.
//
// A session may be told "ended" only when its programs are known to be gone,
// so a stop that failed or did not answer is not the last word: whether the
// session is still there decides. A refused stop of a session that is gone is
// a success; a stop without an answer is one too when the session is missing.
//
// Four kinds of session, each with its own stop and its own proof:
//   shared_server  a session in DeckTerm's own tmux server
//   person_server  a session in the tmux server of one person's account,
//                  reached through the root helper
//   raw_process    a terminal without tmux, a child of this process
//   raw_unit       a terminal without tmux under per-user isolation, a unit
//                  of the root helper
//
// Pure: every call that reaches tmux, the root helper, a process or the clock
// is handed in. stopSession always settles and never rejects: each call has a
// limit of its own here as well, whatever limit it keeps itself, and a call
// that throws counts as a call that failed. When not even a limit can be
// started, nothing is proven: the result is failed, "unknown".

/** The limits of one attempt, in milliseconds. */
export type SessionStopLimits = {
  /** The stop in the shared tmux server. */
  sharedStopMs: number;
  /** A stop through the root helper (a person's session, a raw unit). */
  helperStopMs: number;
  /** The question whether the session is still there. In a person's server
   *  it is two requests (the proof of the server, then its list), each with
   *  this limit. */
  livenessMs: number;
  /** How long a raw process gets to exit after SIGTERM, and after SIGKILL. */
  processExitMs: number;
};

export const SESSION_STOP_LIMITS: Readonly<SessionStopLimits> = {
  sharedStopMs: 5_000,
  helperStopMs: 15_000,
  livenessMs: 5_000,
  processExitMs: 2_000,
};

type Liveness = "alive" | "missing" | "unknown";

/** What is used of TmuxTerminalBackend. */
export type SharedServerBackend = {
  stopSessionExact(
    sessionName: string,
    timeoutMs: number,
  ): Promise<"ended" | "failed" | "no_answer">;
  sessionLiveness(sessionName: string, timeoutMs: number): Promise<Liveness>;
};

/** What is used of BrokeredTmuxBackend. */
export type PersonServerBackend = {
  /** Rejects when the root helper or tmux refused. */
  kill(sessionName: string): Promise<void>;
  sessionLiveness(sessionName: string, timeoutMs: number): Promise<Liveness>;
};

/** What is used of the child process of a raw terminal. */
export type RawProcess = {
  readonly exited: Promise<unknown>;
  readonly exitCode: number | null;
  readonly signalCode: string | number | null;
  kill(signal: "SIGTERM" | "SIGKILL"): void;
};

export type SessionStopTarget =
  | {
      kind: "shared_server";
      sessionName: string;
      /** Whether another terminal uses this tmux session. */
      usedElsewhere: () => boolean;
      backend: SharedServerBackend;
    }
  | {
      kind: "person_server";
      sessionName: string;
      usedElsewhere: () => boolean;
      /** Null when the account the session runs as is not the one the person
       *  is linked to now: there is nobody to ask as. */
      backend: PersonServerBackend | null;
    }
  | {
      kind: "raw_process";
      proc: RawProcess;
      /** Closes the terminal line, which hangs up what listens to that. */
      closeTerminal: () => void;
    }
  | {
      kind: "raw_unit";
      terminalId: string;
      /** Null: the unit is proven gone. "timeout": the root helper did not
       *  answer in time. Any other text: why it could not stop the unit. */
      stopUnit: (target: { session: string }) => Promise<string | null>;
    };

export type SessionStopFailure =
  /** The stop got no answer in time, and what followed told nothing. */
  | "no_answer"
  /** The session is still there. */
  | "still_running"
  /** The stop failed, and whether the session is there cannot be told. */
  | "unknown"
  /** Nobody to ask as (see person_server); no stop was asked. */
  | "account_unavailable"
  /** The process has not exited, not even after SIGKILL. */
  | "process_remains";

export type SessionStopResult =
  /** The session was there or may have been, and is gone now. */
  | { outcome: "stopped" }
  /** The session had ended before the stop. */
  | { outcome: "already_gone" }
  /** Another terminal uses the session: no stop was asked, and only this
   *  terminal may end. */
  | { outcome: "kept_for_view" }
  /** mayStop said no: no stop was asked and nothing may end. */
  | { outcome: "not_wanted" }
  | { outcome: "failed"; detail: SessionStopFailure };

/** Calls `fire` once after `ms`; the answer cancels it. */
export type StartTimer = (fire: () => void, ms: number) => () => void;

export type SessionStopOptions = {
  /** Asked right before the stop, with nothing awaited in between. */
  mayStop?: () => boolean;
  /**
   * False: the stop is asked once and a failed one is not followed by the
   * question whether the session is still there. For taking a person's access
   * away, where the stop of their whole server follows and is the proof.
   * "stopped" then only says that the stop was answered as done: in a
   * person's server that answer comes from a program the person controls, so
   * it must not end the terminal's record by itself.
   */
  askLiveness?: boolean;
  limits?: Partial<SessionStopLimits>;
  startTimer?: StartTimer;
};

const startRealTimer: StartTimer = (fire, ms) => {
  const timer = setTimeout(fire, ms);
  return () => clearTimeout(timer);
};

type Answer<T> = { kind: "answered"; value: T } | { kind: "threw" } | { kind: "no_answer" };

/** One call with a limit. The call starts at once, before this returns. */
function callWithin<T>(
  call: () => Promise<T>,
  ms: number,
  startTimer: StartTimer,
): Promise<Answer<T>> {
  return new Promise((resolve) => {
    const cancel = startTimer(() => resolve({ kind: "no_answer" }), ms);
    const finish = (answer: Answer<T>) => {
      resolve(answer);
      try {
        cancel();
      } catch {
        // the answer is there; a late timer changes nothing
      }
    };
    try {
      call().then(
        (value) => finish({ kind: "answered", value }),
        () => finish({ kind: "threw" }),
      );
    } catch {
      finish({ kind: "threw" });
    }
  });
}

const failed = (detail: SessionStopFailure): SessionStopResult => ({
  outcome: "failed",
  detail,
});

export async function stopSession(
  target: SessionStopTarget,
  options: SessionStopOptions = {},
): Promise<SessionStopResult> {
  try {
    return await stopOnce(target, options);
  } catch {
    return failed("unknown");
  }
}

async function stopOnce(
  target: SessionStopTarget,
  options: SessionStopOptions,
): Promise<SessionStopResult> {
  const startTimer = options.startTimer ?? startRealTimer;
  const limits = { ...SESSION_STOP_LIMITS, ...options.limits };

  // From here to the start of the stop nothing is awaited, so both answers
  // still hold when the stop is asked. mayStop comes first: a terminal that
  // somebody opened again must stay as it is, also when its session has a
  // second view and would not be stopped anyway.
  if (options.mayStop && !options.mayStop()) return { outcome: "not_wanted" };
  if ("usedElsewhere" in target && target.usedElsewhere()) {
    return { outcome: "kept_for_view" };
  }

  switch (target.kind) {
    case "raw_process":
      return stopRawProcess(target, limits, startTimer);
    case "raw_unit": {
      const answer = await callWithin(
        () => target.stopUnit({ session: target.terminalId }),
        limits.helperStopMs,
        startTimer,
      );
      if (answer.kind === "answered" && answer.value === null) return { outcome: "stopped" };
      const silent =
        answer.kind === "no_answer" ||
        (answer.kind === "answered" && answer.value === "timeout");
      return failed(silent ? "no_answer" : "unknown");
    }
    case "shared_server": {
      const { backend, sessionName } = target;
      const answer = await callWithin(
        () => backend.stopSessionExact(sessionName, limits.sharedStopMs),
        limits.sharedStopMs,
        startTimer,
      );
      if (answer.kind === "answered" && answer.value === "ended") return { outcome: "stopped" };
      const silent =
        answer.kind === "no_answer" ||
        (answer.kind === "answered" && answer.value === "no_answer");
      return afterFailedStop(silent, () =>
        callWithin(
          () => backend.sessionLiveness(sessionName, limits.livenessMs),
          limits.livenessMs,
          startTimer,
        ),
      );
    }
    case "person_server": {
      const { backend, sessionName } = target;
      if (!backend) return failed("account_unavailable");
      const answer = await callWithin(
        () => backend.kill(sessionName),
        limits.helperStopMs,
        startTimer,
      );
      if (answer.kind === "answered") return { outcome: "stopped" };
      return afterFailedStop(answer.kind === "no_answer", () =>
        callWithin(
          () => backend.sessionLiveness(sessionName, limits.livenessMs),
          2 * limits.livenessMs,
          startTimer,
        ),
      );
    }
  }

  /** `silent`: the stop got no answer in time, so it may still have worked. */
  async function afterFailedStop(
    silent: boolean,
    askLiveness: () => Promise<Answer<Liveness>>,
  ): Promise<SessionStopResult> {
    const cannotTell = failed(silent ? "no_answer" : "unknown");
    if (options.askLiveness === false) return cannotTell;
    const answer = await askLiveness();
    if (answer.kind !== "answered") return cannotTell;
    if (answer.value === "missing") return { outcome: silent ? "stopped" : "already_gone" };
    // The backends answer "unknown" also when their own limit ran out, so
    // whether anything answered at all is read from the stop.
    return answer.value === "alive" ? failed("still_running") : cannotTell;
  }
}

async function stopRawProcess(
  { proc, closeTerminal }: Extract<SessionStopTarget, { kind: "raw_process" }>,
  limits: SessionStopLimits,
  startTimer: StartTimer,
): Promise<SessionStopResult> {
  if (proc.exitCode !== null || proc.signalCode !== null) return { outcome: "already_gone" };
  // A step that throws (the process is gone, the line is closed) proves
  // nothing; only the exit does.
  const attempt = (step: () => void) => {
    try {
      step();
    } catch {
      // the exit decides
    }
  };
  const exits = async () =>
    (await callWithin(() => proc.exited, limits.processExitMs, startTimer)).kind === "answered";
  attempt(() => proc.kill("SIGTERM"));
  attempt(closeTerminal);
  if (await exits()) return { outcome: "stopped" };
  attempt(() => proc.kill("SIGKILL"));
  return (await exits()) ? { outcome: "stopped" } : failed("process_remains");
}

// --- Trying again by itself ------------------------------------------------

const MINUTE_MS = 60_000;
const RETRY_AFTER_MS = [1 * MINUTE_MS, 5 * MINUTE_MS, 15 * MINUTE_MS];
const LOGGED_FAILURES = 3;
const FAILURE_LOG_INTERVAL_MS = 60 * MINUTE_MS;

/** When the next automatic try may start after `failures` (1 or more) failed
 *  ones, the last at `failedAt`: after 1 minute, then 5, then 15 each time. */
export function nextStopTry(failures: number, failedAt: number): number {
  return failedAt + RETRY_AFTER_MS[Math.min(failures, RETRY_AFTER_MS.length) - 1]!;
}

/** Whether a failed automatic try gets a log line: the first three of a
 *  session do, later ones once an hour, so a session that can never be
 *  stopped does not fill the log. */
export function stopFailureLogDue(failures: number, lastLoggedAt: number, now: number): boolean {
  return failures <= LOGGED_FAILURES || now - lastLoggedAt >= FAILURE_LOG_INTERVAL_MS;
}

/**
 * The failed automatic stops of each terminal, in memory only: after a restart
 * every terminal may be tried at once. Only automatic tries are counted here;
 * a person who ends a terminal is told the result and may try again at will.
 */
export class StopRetryPacing {
  private readonly failures = new Map<
    string,
    { failures: number; failedAt: number; loggedAt: number }
  >();

  constructor(private readonly now: () => number = Date.now) {}

  mayTry(terminalId: string, by: "automatic" | "person"): boolean {
    if (by === "person") return true;
    const last = this.failures.get(terminalId);
    return !last || this.now() >= nextStopTry(last.failures, last.failedAt);
  }

  /** Notes a failed automatic try. Answers how many there were in a row and
   *  whether this one is to be logged. */
  failed(terminalId: string): { failures: number; log: boolean } {
    const now = this.now();
    const last = this.failures.get(terminalId);
    const failures = (last?.failures ?? 0) + 1;
    const loggedAt = last?.loggedAt ?? -Infinity;
    const log = stopFailureLogDue(failures, loggedAt, now);
    this.failures.set(terminalId, { failures, failedAt: now, loggedAt: log ? now : loggedAt });
    return { failures, log };
  }

  /** The terminal has ended, whoever ended it. */
  succeeded(terminalId: string): void {
    this.failures.delete(terminalId);
  }
}
