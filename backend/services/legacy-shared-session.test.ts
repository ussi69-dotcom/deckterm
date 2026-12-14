// The shared tmux session of a terminal opened before per-user isolation
// (backend/services/legacy-shared-session.ts), with stand-ins for tmux.
import { describe, expect, test } from "bun:test";
import { endLegacySharedSession, type LegacySharedSessionDeps } from "./legacy-shared-session";

function deps(over: Partial<LegacySharedSessionDeps> = {}) {
  const calls: string[] = [];
  const d: LegacySharedSessionDeps = {
    tmuxBackendOn: true,
    liveness: async (name, ms) => {
      calls.push(`liveness:${name}:${ms}`);
      return { liveness: "alive", timedOut: false };
    },
    stop: async (name, ms) => {
      calls.push(`stop:${name}:${ms}`);
      return "ended";
    },
    mayStop: () => true,
    livenessTimeoutMs: 300,
    stopTimeoutMs: 400,
    ...over,
  };
  return { d, calls };
}

describe("endLegacySharedSession", () => {
  test("the tmux backend off: there is no shared session and nothing is asked", async () => {
    const { d, calls } = deps({ tmuxBackendOn: false });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("no_tmux_backend");
    expect(calls).toEqual([]);
  });

  test("a session that is there: liveness first, then one stop, each with its own limit", async () => {
    const { d, calls } = deps();
    expect(await endLegacySharedSession("dk_t1", d)).toBe("ended");
    expect(calls).toEqual(["liveness:dk_t1:300", "stop:dk_t1:400"]);
  });

  test("a session that is already gone is asked no stop", async () => {
    const { d, calls } = deps({
      liveness: async (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        return { liveness: "missing", timedOut: false };
      },
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("already_gone");
    expect(calls).toEqual(["liveness:dk_t1:300"]);
  });

  test("a liveness question that ran into its limit: nothing more is asked, not ended", async () => {
    const { d, calls } = deps({
      liveness: async (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        return { liveness: "unknown", timedOut: true };
      },
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
    expect(calls).toEqual(["liveness:dk_t1:300"]);
  });

  test("a session that cannot be told is still stopped once", async () => {
    const { d, calls } = deps({
      liveness: async (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        return { liveness: "unknown", timedOut: false };
      },
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("ended");
    expect(calls).toEqual(["liveness:dk_t1:300", "stop:dk_t1:400"]);
  });

  test("a stop that fails, does not answer in time or throws: not ended", async () => {
    for (const answer of ["failed", "no_answer"] as const) {
      const { d } = deps({ stop: async () => answer });
      expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
    }
    const { d } = deps({
      stop: async () => {
        throw new Error("tmux could not start");
      },
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
  });

  test("a probe that times out after the caller was superseded returns not_reached, not not_ended", async () => {
    let wanted = true;
    const { d, calls } = deps({
      liveness: async (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        wanted = false;
        return { liveness: "unknown", timedOut: true };
      },
      mayStop: () => wanted,
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_reached");
    expect(calls).toEqual(["liveness:dk_t1:300"]);
  });

  test("no stop starts when mayStop says no after the liveness answer", async () => {
    let wanted = true;
    const { d, calls } = deps({
      liveness: async (name, ms) => {
        calls.push(`liveness:${name}:${ms}`);
        wanted = false;
        return { liveness: "alive", timedOut: false };
      },
      mayStop: () => wanted,
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_reached");
    expect(calls).toEqual(["liveness:dk_t1:300"]);
  });
});
