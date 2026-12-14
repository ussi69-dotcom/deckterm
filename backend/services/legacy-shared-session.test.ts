// The shared tmux session of a terminal opened before per-user isolation
// (backend/services/legacy-shared-session.ts), with stand-ins for tmux.
import { describe, expect, test } from "bun:test";
import { endLegacySharedSession, type LegacySharedSessionDeps } from "./legacy-shared-session";

function deps(over: Partial<LegacySharedSessionDeps> = {}) {
  const calls: string[] = [];
  const d: LegacySharedSessionDeps = {
    tmuxBackendOn: true,
    kill: async (name) => {
      calls.push("kill:" + name);
      return true;
    },
    liveness: async (name) => {
      calls.push("liveness:" + name);
      return "alive";
    },
    timeoutMs: 1000,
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

  test("a stop that works: one stop of that session, nothing else", async () => {
    const { d, calls } = deps();
    expect(await endLegacySharedSession("dk_t1", d)).toBe("ended");
    expect(calls).toEqual(["kill:dk_t1"]);
  });

  test("a failed stop of a session that is not there: already gone, nothing runs", async () => {
    const calls: string[] = [];
    const { d } = deps({
      kill: async (name) => (calls.push("kill:" + name), false),
      liveness: async (name) => (calls.push("liveness:" + name), "missing"),
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("already_gone");
    expect(calls).toEqual(["kill:dk_t1", "liveness:dk_t1"]);
  });

  test("a failed stop of a session that is there, or cannot be told: not ended", async () => {
    for (const answer of ["alive", "unknown"] as const) {
      const { d } = deps({ kill: async () => false, liveness: async () => answer });
      expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
    }
    const { d } = deps({
      kill: async () => {
        throw new Error("tmux refused");
      },
    });
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
  });

  test("a stop that never answers: not ended, within the bound", async () => {
    const { d } = deps({ kill: () => new Promise<boolean>(() => {}), timeoutMs: 50 });
    const started = Date.now();
    expect(await endLegacySharedSession("dk_t1", d)).toBe("not_ended");
    expect(Date.now() - started).toBeLessThan(1000);
  });
});
