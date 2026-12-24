// How a terminal's session is stopped and what counts as proof that it stopped
// (backend/services/session-stop.ts), with stand-ins for tmux, the root helper
// and the process, and a clock that only moves when a test moves it.
import type { Subprocess } from "bun";
import { describe, expect, test } from "bun:test";
import type { BrokeredTmuxBackend } from "./brokered-tmux-backend";
import {
  nextStopTry,
  stopFailureLogDue,
  StopRetryPacing,
  stopSession,
  type PersonServerBackend,
  type RawProcess,
  type SessionStopTarget,
  type SharedServerBackend,
  type StartTimer,
} from "./session-stop";
import type { TmuxTerminalBackend } from "./tmux-terminal-backend";

// Checked by the compiler only: the real backends and a real process fit as
// they are, without a wrapper.
type Fits<Wanted, Real extends Wanted> = Real;
export type RealCallsFit = [
  Fits<SharedServerBackend, TmuxTerminalBackend>,
  Fits<PersonServerBackend, BrokeredTmuxBackend>,
  Fits<RawProcess, Subprocess>,
];

const NAME = "deckterm_t_1";
const MINUTE = 60_000;
const HOUR = 60 * MINUTE;

const never = <T>() => new Promise<T>(() => {});
const boom = () => {
  throw new Error("could not start");
};

/** Lets every promise that can go on without the clock go on. */
async function settle() {
  for (let i = 0; i < 50; i++) await Promise.resolve();
}

function fakeClock() {
  let now = 0;
  const timers = new Set<{ at: number; fire: () => void }>();
  const startTimer: StartTimer = (fire, ms) => {
    const timer = { at: now + ms, fire };
    timers.add(timer);
    return () => void timers.delete(timer);
  };
  return {
    startTimer,
    pending: () => timers.size,
    async advance(ms: number) {
      now += ms;
      for (const timer of [...timers]) {
        if (timer.at > now) continue;
        timers.delete(timer);
        timer.fire();
      }
      await settle();
    },
  };
}

type Liveness = "alive" | "missing" | "unknown";

/** A terminal in the shared tmux server; every call is written down. */
function shared(
  over: {
    stop?: () => Promise<"ended" | "failed" | "no_answer">;
    liveness?: () => Promise<Liveness>;
    usedElsewhere?: () => boolean;
  } = {},
) {
  const calls: string[] = [];
  const target: SessionStopTarget = {
    kind: "shared_server",
    sessionName: NAME,
    usedElsewhere: over.usedElsewhere ?? (() => false),
    backend: {
      stopSessionExact: (name, ms) => {
        calls.push(`stop:${name}:${ms}`);
        return (over.stop ?? (async () => "ended" as const))();
      },
      sessionLiveness: (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        return (over.liveness ?? (async () => "alive" as const))();
      },
    },
  };
  return { target, calls };
}

/** A terminal in the tmux server of one person's account. */
function person(
  over: {
    kill?: () => Promise<void>;
    liveness?: () => Promise<Liveness>;
    usedElsewhere?: () => boolean;
  } = {},
) {
  const calls: string[] = [];
  const target: SessionStopTarget = {
    kind: "person_server",
    sessionName: NAME,
    usedElsewhere: over.usedElsewhere ?? (() => false),
    backend: {
      kill: (name) => {
        calls.push(`kill:${name}`);
        return (over.kill ?? (async () => {}))();
      },
      sessionLiveness: (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        return (over.liveness ?? (async () => "alive" as const))();
      },
    },
  };
  return { target, calls };
}

/** A terminal without tmux; the process ends at the signal named, if any. */
function rawProcess(endsAt?: "SIGTERM" | "SIGKILL", over: { throws?: boolean } = {}) {
  const calls: string[] = [];
  let ended!: (code: number) => void;
  const proc = {
    exited: new Promise<number>((resolve) => (ended = resolve)),
    exitCode: null as number | null,
    signalCode: null as string | null,
    kill: (signal: "SIGTERM" | "SIGKILL") => {
      calls.push(signal);
      if (signal === endsAt) ended(0);
      if (over.throws) boom();
    },
  };
  const target: SessionStopTarget = {
    kind: "raw_process",
    proc,
    closeTerminal: () => {
      calls.push("close");
      if (over.throws) boom();
    },
  };
  return { target, calls, proc };
}

/** A terminal without tmux that is a unit of the root helper. */
function rawUnit(answer: () => Promise<string | null>) {
  const calls: string[] = [];
  const target: SessionStopTarget = {
    kind: "raw_unit",
    terminalId: "t1",
    stopUnit: ({ session }) => {
      calls.push(`unit:${session}`);
      return answer();
    },
  };
  return { target, calls };
}

describe("stopSession: the shared tmux server", () => {
  test("shared: a stop that tmux carried out is proof, nothing more is asked", async () => {
    const { target, calls } = shared();
    const clock = fakeClock();
    expect(await stopSession(target, clock)).toEqual({ outcome: "stopped" });
    expect(calls).toEqual([`stop:${NAME}:5000`]);
    expect(clock.pending()).toBe(0);
  });

  test("shared: a refused stop of a session that is gone is a success", async () => {
    const { target, calls } = shared({
      stop: async () => "failed",
      liveness: async () => "missing",
    });
    expect(await stopSession(target, fakeClock())).toEqual({ outcome: "already_gone" });
    expect(calls).toEqual([`stop:${NAME}:5000`, `liveness:${NAME}:5000`]);
  });

  test("shared: a stop without an answer in time is proven when the session is missing", async () => {
    const { target } = shared({
      stop: async () => "no_answer",
      liveness: async () => "missing",
    });
    expect(await stopSession(target, fakeClock())).toEqual({ outcome: "stopped" });
  });

  test("shared: a session that is still there after the stop is still_running", async () => {
    for (const answer of ["failed", "no_answer"] as const) {
      const { target } = shared({ stop: async () => answer });
      expect(await stopSession(target, fakeClock())).toEqual({
        outcome: "failed",
        detail: "still_running",
      });
    }
  });

  test("shared: a refused stop and a liveness that cannot be told is unknown", async () => {
    const { target } = shared({
      stop: async () => "failed",
      liveness: async () => "unknown",
    });
    expect(await stopSession(target, fakeClock())).toEqual({
      outcome: "failed",
      detail: "unknown",
    });
  });

  test("shared: no answer to the stop and none to the question is no_answer", async () => {
    const { target } = shared({
      stop: async () => "no_answer",
      liveness: async () => "unknown",
    });
    expect(await stopSession(target, fakeClock())).toEqual({
      outcome: "failed",
      detail: "no_answer",
    });
  });

  test("shared: calls that never settle still give a result, after 5 s and 5 s", async () => {
    const { target, calls } = shared({ stop: never, liveness: never });
    const clock = fakeClock();
    let result: unknown = null;
    void stopSession(target, clock).then((r) => (result = r));
    await clock.advance(4_999);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    await clock.advance(4_999);
    expect(result).toBeNull();
    await clock.advance(1);
    expect(result).toEqual({ outcome: "failed", detail: "no_answer" });
    expect(clock.pending()).toBe(0);
  });

  test("shared: a stop that never settles is proven when the session is missing", async () => {
    const { target } = shared({ stop: never, liveness: async () => "missing" });
    const clock = fakeClock();
    const result = stopSession(target, clock);
    await clock.advance(5_000);
    expect(await result).toEqual({ outcome: "stopped" });
  });

  test("shared: calls that throw or reject give a failed result, not a rejection", async () => {
    for (const fault of [boom, () => Promise.reject(new Error("lost"))]) {
      const { target } = shared({ stop: fault, liveness: fault });
      expect(await stopSession(target, fakeClock())).toEqual({
        outcome: "failed",
        detail: "unknown",
      });
    }
  });

  test("shared: the caller's own limits are used", async () => {
    const { target, calls } = shared({ stop: async () => "failed" });
    await stopSession(target, {
      ...fakeClock(),
      limits: { sharedStopMs: 30, livenessMs: 40 },
    });
    expect(calls).toEqual([`stop:${NAME}:30`, `liveness:${NAME}:40`]);
  });
});

describe("stopSession: a person's own tmux server", () => {
  test("person: a kill that succeeds is proof, nothing more is asked", async () => {
    const { target, calls } = person();
    expect(await stopSession(target, fakeClock())).toEqual({ outcome: "stopped" });
    expect(calls).toEqual([`kill:${NAME}`]);
  });

  test("person: a failed kill of a session that is gone is a success", async () => {
    const { target, calls } = person({
      kill: async () => boom(),
      liveness: async () => "missing",
    });
    expect(await stopSession(target, fakeClock())).toEqual({ outcome: "already_gone" });
    expect(calls).toEqual([`kill:${NAME}`, `liveness:${NAME}:5000`]);
  });

  test("person: a failed kill is still_running or unknown, as the question answers", async () => {
    for (const [liveness, detail] of [
      ["alive", "still_running"],
      ["unknown", "unknown"],
    ] as const) {
      const { target } = person({ kill: async () => boom(), liveness: async () => liveness });
      expect(await stopSession(target, fakeClock())).toEqual({ outcome: "failed", detail });
    }
  });

  test("person: a kill gets 15 s and the question 10 s, then it is no_answer", async () => {
    const { target, calls } = person({ kill: never, liveness: never });
    const clock = fakeClock();
    let result: unknown = null;
    void stopSession(target, clock).then((r) => (result = r));
    await clock.advance(14_999);
    expect(calls).toHaveLength(1);
    await clock.advance(1);
    expect(calls).toHaveLength(2);
    await clock.advance(9_999);
    expect(result).toBeNull();
    await clock.advance(1);
    expect(result).toEqual({ outcome: "failed", detail: "no_answer" });
  });

  test("person: a kill past its limit is proven when the session is missing", async () => {
    const { target } = person({ kill: never, liveness: async () => "missing" });
    const clock = fakeClock();
    const result = stopSession(target, clock);
    await clock.advance(15_000);
    expect(await result).toEqual({ outcome: "stopped" });
  });

  test("person: without a usable account nothing is asked and it is account_unavailable", async () => {
    const { target } = person();
    expect(
      await stopSession({ ...target, backend: null } as SessionStopTarget, fakeClock()),
    ).toEqual({ outcome: "failed", detail: "account_unavailable" });
  });
});

describe("stopSession: a terminal without tmux", () => {
  test("raw process: SIGTERM and the closed terminal line end it", async () => {
    const { target, calls } = rawProcess("SIGTERM");
    const clock = fakeClock();
    expect(await stopSession(target, clock)).toEqual({ outcome: "stopped" });
    expect(calls).toEqual(["SIGTERM", "close"]);
    expect(clock.pending()).toBe(0);
  });

  test("raw process: SIGKILL follows after 2 s", async () => {
    const { target, calls } = rawProcess("SIGKILL");
    const clock = fakeClock();
    const result = stopSession(target, clock);
    await clock.advance(1_999);
    expect(calls).toEqual(["SIGTERM", "close"]);
    await clock.advance(1);
    expect(await result).toEqual({ outcome: "stopped" });
    expect(calls).toEqual(["SIGTERM", "close", "SIGKILL"]);
  });

  test("raw process: one that is there 2 s after SIGKILL is process_remains", async () => {
    const { target } = rawProcess();
    const clock = fakeClock();
    let result: unknown = null;
    void stopSession(target, clock).then((r) => (result = r));
    await clock.advance(2_000);
    await clock.advance(1_999);
    expect(result).toBeNull();
    await clock.advance(1);
    expect(result).toEqual({ outcome: "failed", detail: "process_remains" });
  });

  test("raw process: one that had already exited gets no signal", async () => {
    for (const ended of [{ exitCode: 0 }, { signalCode: "SIGHUP" }]) {
      const { target, calls, proc } = rawProcess();
      Object.assign(proc, ended);
      expect(await stopSession(target, fakeClock())).toEqual({ outcome: "already_gone" });
      expect(calls).toEqual([]);
    }
  });

  test("raw process: steps that throw do not end the attempt", async () => {
    const { target, calls } = rawProcess("SIGKILL", { throws: true });
    const clock = fakeClock();
    const result = stopSession(target, clock);
    await clock.advance(2_000);
    expect(await result).toEqual({ outcome: "stopped" });
    expect(calls).toEqual(["SIGTERM", "close", "SIGKILL"]);
  });

  test("raw unit: the root helper's answer decides", async () => {
    for (const [answer, expected] of [
      [null, { outcome: "stopped" }],
      ["timeout", { outcome: "failed", detail: "no_answer" }],
      ["exit 71", { outcome: "failed", detail: "unknown" }],
    ] as const) {
      const { target, calls } = rawUnit(async () => answer);
      expect(await stopSession(target, fakeClock())).toEqual(expected);
      expect(calls).toEqual(["unit:t1"]);
    }
  });

  test("raw unit: a helper that throws is unknown, one that never answers no_answer", async () => {
    expect(await stopSession(rawUnit(async () => boom()).target, fakeClock())).toEqual({
      outcome: "failed",
      detail: "unknown",
    });
    const clock = fakeClock();
    const result = stopSession(rawUnit(never).target, clock);
    await clock.advance(15_000);
    expect(await result).toEqual({ outcome: "failed", detail: "no_answer" });
  });
});

describe("stopSession: whether a stop is asked at all", () => {
  const no = () => false;
  const yes = () => true;

  test("mayStop false: not_wanted and no stop, for every kind", async () => {
    for (const { target, calls } of [
      shared(),
      person(),
      rawProcess("SIGTERM"),
      rawUnit(async () => null),
    ]) {
      expect(await stopSession(target, { ...fakeClock(), mayStop: no })).toEqual({
        outcome: "not_wanted",
      });
      expect(calls).toEqual([]);
    }
  });

  test("a session another terminal uses is kept_for_view and gets no stop", async () => {
    for (const { target, calls } of [
      shared({ usedElsewhere: yes }),
      person({ usedElsewhere: yes }),
    ]) {
      expect(await stopSession(target, { ...fakeClock(), mayStop: yes })).toEqual({
        outcome: "kept_for_view",
      });
      expect(calls).toEqual([]);
    }
  });

  test("not_wanted comes before kept_for_view, kept_for_view before account_unavailable", async () => {
    const { target } = person({ usedElsewhere: yes });
    const noAccount = { ...target, backend: null } as SessionStopTarget;
    expect(await stopSession(target, { ...fakeClock(), mayStop: no })).toEqual({
      outcome: "not_wanted",
    });
    expect(await stopSession(noAccount, fakeClock())).toEqual({ outcome: "kept_for_view" });
  });

  test("a check that throws gives a failed result and no stop", async () => {
    const wanted = shared();
    expect(await stopSession(wanted.target, { ...fakeClock(), mayStop: boom })).toEqual({
      outcome: "failed",
      detail: "unknown",
    });
    const used = shared({ usedElsewhere: boom });
    expect(await stopSession(used.target, fakeClock())).toEqual({
      outcome: "failed",
      detail: "unknown",
    });
    expect([...wanted.calls, ...used.calls]).toEqual([]);
  });
});

describe("stopSession: askLiveness false", () => {
  test("askLiveness false: one stop, and a success is passed on", async () => {
    const { target, calls } = person();
    expect(await stopSession(target, { ...fakeClock(), askLiveness: false })).toEqual({
      outcome: "stopped",
    });
    expect(calls).toEqual([`kill:${NAME}`]);
  });

  test("askLiveness false: a failed stop is not followed by the question", async () => {
    const refused = person({ kill: async () => boom(), liveness: async () => "missing" });
    expect(await stopSession(refused.target, { ...fakeClock(), askLiveness: false })).toEqual({
      outcome: "failed",
      detail: "unknown",
    });
    expect(refused.calls).toEqual([`kill:${NAME}`]);

    const silent = person({ kill: never, liveness: async () => "missing" });
    const clock = fakeClock();
    const result = stopSession(silent.target, { ...clock, askLiveness: false });
    await clock.advance(15_000);
    expect(await result).toEqual({ outcome: "failed", detail: "no_answer" });
    expect(silent.calls).toEqual([`kill:${NAME}`]);
  });
});

describe("stopSession: always settles", () => {
  const unknown = { outcome: "failed", detail: "unknown" } as const;

  test("a timer that cannot be started gives a failed result, for every kind", async () => {
    const raw = rawProcess("SIGTERM");
    for (const { target } of [shared(), person(), raw, rawUnit(async () => null)]) {
      expect(await stopSession(target, { startTimer: boom })).toEqual(unknown);
    }
    // The process was asked before the wait for its exit began.
    expect(raw.calls).toEqual(["SIGTERM", "close"]);
  });

  test("a timer that cannot be started for the question after a failed stop gives a failed result", async () => {
    for (const { target } of [
      shared({ stop: async () => "failed", liveness: async () => "missing" }),
      person({ kill: async () => boom(), liveness: async () => "missing" }),
    ]) {
      let started = 0;
      const startTimer: StartTimer = () => (started++ === 0 ? () => {} : boom());
      expect(await stopSession(target, { startTimer })).toEqual(unknown);
      expect(started).toBe(2);
    }
  });

  test("a timer that cannot be cancelled does not hold back the answer", async () => {
    let result: unknown = "pending";
    void stopSession(shared().target, { startTimer: () => boom }).then((r) => (result = r));
    await settle();
    expect(result).toEqual({ outcome: "stopped" });
  });
});

describe("the pace of automatic tries", () => {
  function pacing() {
    let now = 1_000_000;
    const pace = new StopRetryPacing(() => now);
    return { pace, advance: (ms: number) => void (now += ms) };
  }

  test("nextStopTry: 1 minute, then 5, then 15 each time", () => {
    expect([1, 2, 3, 4, 50].map((failures) => nextStopTry(failures, 7) - 7)).toEqual([
      MINUTE,
      5 * MINUTE,
      15 * MINUTE,
      15 * MINUTE,
      15 * MINUTE,
    ]);
  });

  test("an automatic try waits 1, 5, 15 and 15 minutes after each failure", () => {
    const { pace, advance } = pacing();
    expect(pace.mayTry("t1", "automatic")).toBe(true);
    for (const [index, minutes] of [1, 5, 15, 15].entries()) {
      expect(pace.failed("t1").failures).toBe(index + 1);
      advance(minutes * MINUTE - 1);
      expect(pace.mayTry("t1", "automatic")).toBe(false);
      advance(1);
      expect(pace.mayTry("t1", "automatic")).toBe(true);
    }
  });

  test("a success forgets the failures", () => {
    const { pace, advance } = pacing();
    pace.failed("t1");
    pace.failed("t1");
    pace.succeeded("t1");
    expect(pace.mayTry("t1", "automatic")).toBe(true);
    expect(pace.failed("t1").failures).toBe(1);
    advance(MINUTE);
    expect(pace.mayTry("t1", "automatic")).toBe(true);
  });

  test("a person's own End is never held back", () => {
    const { pace } = pacing();
    pace.failed("t1");
    expect(pace.mayTry("t1", "automatic")).toBe(false);
    expect(pace.mayTry("t1", "person")).toBe(true);
  });

  test("one terminal's failures do not hold back another", () => {
    const { pace } = pacing();
    pace.failed("t1");
    pace.failed("t1");
    expect(pace.mayTry("t2", "automatic")).toBe(true);
    expect(pace.failed("t2").failures).toBe(1);
    pace.succeeded("t2");
    expect(pace.mayTry("t1", "automatic")).toBe(false);
  });

  test("stopFailureLogDue: the first three failures, then once an hour", () => {
    expect([1, 2, 3].map((n) => stopFailureLogDue(n, 100, 100))).toEqual([true, true, true]);
    expect(stopFailureLogDue(4, 100, 100 + HOUR - 1)).toBe(false);
    expect(stopFailureLogDue(4, 100, 100 + HOUR)).toBe(true);
  });

  test("failed() says which failures to log, for each terminal on its own", () => {
    const { pace, advance } = pacing();
    const logged: number[] = [];
    for (let i = 0; i < 12; i++) {
      const { failures, log } = pace.failed("t1");
      if (log) logged.push(failures);
      advance(15 * MINUTE);
    }
    // Every fourth try of 15 minutes is an hour after the last line.
    expect(logged).toEqual([1, 2, 3, 7, 11]);
    expect(pace.failed("t2").log).toBe(true);
  });
});
