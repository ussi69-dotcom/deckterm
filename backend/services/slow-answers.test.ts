import { expect, test } from "bun:test";
import { BROKER_KILL_TIMEOUT_MS } from "./broker-client";
import { OIDC_REQUEST_TIMEOUT_MS } from "./oidc-client";
import { GIT_STATE_FOLDER_CALL_MS } from "../git-readonly";
import { SESSION_STOP_LIMITS } from "./session-stop";
import {
  BUN_IDLE_TIMEOUT_SECONDS,
  COPIED_TIMEOUTS_MS,
  BUN_MAX_IDLE_TIMEOUT_SECONDS,
  SLOW_ANSWER_SECONDS,
  allowAnswerWithin,
  allowSlowAnswer,
  restoreBunIdleLimit,
  slowAnswerSeconds,
  suspendAnswerSeconds,
  unlinkAnswerSeconds,
} from "./slow-answers";
import { UPLOAD_IDLE_TIMEOUT_MS } from "./transfers";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Which route gets which limit (docs/plans/2026-12-16-slow-answers.md).

test("each listed route gets its own bound plus the margin", () => {
  expect(slowAnswerSeconds("POST /api/files/upload")).toBe(35);
  expect(slowAnswerSeconds("POST /api/clipboard/image")).toBe(35);
  expect(slowAnswerSeconds("GET /api/onboarding/doctor")).toBe(31);
  expect(slowAnswerSeconds("GET /auth/callback")).toBe(29);
  // The git reads: their own calls, and the state-folder rule before them
  // (three calls of 2 s).
  expect(slowAnswerSeconds("GET /api/git/status")).toBe(41);
  expect(slowAnswerSeconds("GET /api/git/diff")).toBe(61);
  expect(slowAnswerSeconds("GET /api/git/log")).toBe(51);
  expect(slowAnswerSeconds("GET /api/git/show")).toBe(241);
  expect(slowAnswerSeconds("GET /api/git/commit-files")).toBe(31);
  for (const route of ["branches", "stash"])
    expect(slowAnswerSeconds(`GET /api/git/${route}`)).toBe(21);
  expect(slowAnswerSeconds("GET /api/files/content")).toBe(65);
  expect(slowAnswerSeconds("GET /api/files/download")).toBe(35);
  expect(slowAnswerSeconds("GET /api/browse")).toBe(35);
  // One end of the same session ahead of it, then its own.
  expect(slowAnswerSeconds("DELETE /api/terminals/:id")).toBe(55);
  expect(slowAnswerSeconds("DELETE /api/os-mappings/:userId")).toBe(150);
});

test("a route not listed gets no limit of its own", () => {
  for (const route of [
    "GET /api/health",
    "GET /api/terminals",
    // A body that has fully arrived is never cut by Bun while the handler
    // waits (measured), so the network git actions need no limit.
    "POST /api/git/fetch",
    "POST /api/files/upload/",
    "get /api/git/status",
    "toString",
    "",
  ])
    expect(slowAnswerSeconds(route)).toBeNull();
});

test("every limit is longer than Bun's own and within what Bun accepts", () => {
  for (const seconds of Object.values(SLOW_ANSWER_SECONDS)) {
    expect(seconds).toBeGreaterThan(BUN_IDLE_TIMEOUT_SECONDS);
    expect(seconds).toBeLessThanOrEqual(BUN_MAX_IDLE_TIMEOUT_SECONDS);
  }
});

test("an upload's limit is a little over the body's own idle rule, so DeckTerm's 408 comes first", () => {
  for (const route of ["POST /api/files/upload", "POST /api/clipboard/image"]) {
    const seconds = slowAnswerSeconds(route)!;
    expect(seconds * 1000).toBeGreaterThan(UPLOAD_IDLE_TIMEOUT_MS);
    expect(seconds * 1000).toBeLessThanOrEqual(UPLOAD_IDLE_TIMEOUT_MS + 10_000);
  }
});

test("allowSlowAnswer asks the Bun server for this request's limit", () => {
  const calls: Array<[Request, number]> = [];
  const request = new Request("http://deckterm.test/api/git/status");
  const seconds = allowSlowAnswer(
    { env: { timeout: (r: Request, s: number) => calls.push([r, s]) }, req: { raw: request } },
    "GET /api/git/status",
  );
  expect(seconds).toBe(41);
  expect(calls).toEqual([[request, 41]]);
});

test("the copied timeouts still equal their sources", () => {
  expect(COPIED_TIMEOUTS_MS.BROKER_KILL_TIMEOUT_MS).toBe(BROKER_KILL_TIMEOUT_MS);
  expect(COPIED_TIMEOUTS_MS.OIDC_REQUEST_TIMEOUT_MS).toBe(OIDC_REQUEST_TIMEOUT_MS);
  expect(COPIED_TIMEOUTS_MS.GIT_STATE_FOLDER_CALL_MS).toBe(GIT_STATE_FOLDER_CALL_MS);
  expect(COPIED_TIMEOUTS_MS.SESSION_STOP_HELPER_MS).toBe(SESSION_STOP_LIMITS.helperStopMs);
  expect(COPIED_TIMEOUTS_MS.SESSION_LIVENESS_MS).toBe(SESSION_STOP_LIMITS.livenessMs);
  expect(COPIED_TIMEOUTS_MS.SHARED_SESSION_STOP_MS).toBe(SESSION_STOP_LIMITS.sharedStopMs);
  // brokerExec's default is a parameter default, not a named constant.
  const source = readFileSync(join(import.meta.dir, "broker-client.ts"), "utf8");
  expect(source).toContain(`  timeoutMs = ${COPIED_TIMEOUTS_MS.BROKER_EXEC_DEFAULT_MS.toLocaleString("en-US").replace(",", "_")},`);
});

test("without a Bun server (app.fetch in a test) nothing is set", () => {
  const request = new Request("http://deckterm.test/api/git/status");
  expect(allowSlowAnswer({ req: { raw: request } }, "GET /api/git/status")).toBeNull();
  expect(allowSlowAnswer({ env: {}, req: { raw: request } }, "GET /api/git/status")).toBeNull();
});

// A request whose bound comes from its own work (allowAnswerWithin).

function standIn() {
  const calls: Array<[Request, number]> = [];
  const request = new Request("http://deckterm.test/api/tasks/t1/run-checks", {
    method: "POST",
  });
  const c = {
    env: { timeout: (r: Request, s: number) => calls.push([r, s]) },
    req: { raw: request },
  };
  return { c, calls, request };
}

test("allowAnswerWithin sets a bound up to 255 s and no idle limit past it", () => {
  for (const [bound, expected] of [
    [150, 150],
    [255, 255],
    [256, 0],
    [1000, 0],
  ] as const) {
    const { c, calls, request } = standIn();
    expect(allowAnswerWithin(c, bound)).toBe(expected);
    expect(calls).toEqual([[request, expected]]);
  }
});

test("restoreBunIdleLimit puts Bun's own 10 s back, and does nothing without a server", () => {
  const { c, calls, request } = standIn();
  expect(allowAnswerWithin(c, 1000)).toBe(0);
  restoreBunIdleLimit(c);
  expect(calls).toEqual([
    [request, 0],
    [request, BUN_IDLE_TIMEOUT_SECONDS],
  ]);
  expect(() => restoreBunIdleLimit({ req: { raw: request } })).not.toThrow();
});

test("with no limit, Bun's 10 s come back once the request's own bound has passed", async () => {
  const { c, calls, request } = standIn();
  // A bound of 300 s, its timer shortened to 50 ms for the test.
  expect(allowAnswerWithin(c, 300, 50)).toBe(0);
  expect(calls).toEqual([[request, 0]]);
  await Bun.sleep(150);
  expect(calls).toEqual([
    [request, 0],
    [request, BUN_IDLE_TIMEOUT_SECONDS],
  ]);
});

test("restoreBunIdleLimit before the bound clears the timer: no late call", async () => {
  const { c, calls, request } = standIn();
  expect(allowAnswerWithin(c, 300, 50)).toBe(0);
  restoreBunIdleLimit(c);
  await Bun.sleep(150);
  expect(calls).toEqual([
    [request, 0],
    [request, BUN_IDLE_TIMEOUT_SECONDS],
  ]);
});

test("a bound within 255 s arms no timer", async () => {
  const { c, calls, request } = standIn();
  expect(allowAnswerWithin(c, 150, 50)).toBe(150);
  await Bun.sleep(150);
  expect(calls).toEqual([[request, 150]]);
});

test("a server whose timeout throws (the request has ended) does not break the timer or the restore", async () => {
  const request = new Request("http://deckterm.test/api/tasks/t1/run-checks");
  let calls = 0;
  const c = {
    env: {
      timeout: (_r: Request, s: number) => {
        calls++;
        if (s !== 0) throw new Error("request already ended");
      },
    },
    req: { raw: request },
  };
  expect(allowAnswerWithin(c, 300, 20)).toBe(0);
  await Bun.sleep(100);
  expect(calls).toBe(2);
  // The timer has fired: the request is back on 10 s, the restore does nothing.
  expect(() => restoreBunIdleLimit(c)).not.toThrow();
  expect(calls).toBe(2);
  // Restored before the timer: the throwing call is caught.
  expect(allowAnswerWithin(c, 300, 1000)).toBe(0);
  expect(() => restoreBunIdleLimit(c)).not.toThrow();
  expect(calls).toBe(4);
});

test("allowAnswerWithin itself never throws when the server refuses the limit: the unlink calls it while it stops sessions", () => {
  const request = new Request("http://deckterm.test/api/os-mappings/u1");
  const c = {
    env: {
      timeout: () => {
        throw new Error("request already ended");
      },
    },
    req: { raw: request },
  };
  expect(allowAnswerWithin(c, 300, 1000)).toBeNull();
  expect(allowAnswerWithin(c, 150)).toBeNull();
  expect(() => restoreBunIdleLimit(c)).not.toThrow();
});

test("a second call that cannot set its limit leaves the first one's timer in place", async () => {
  const request = new Request("http://deckterm.test/api/os-mappings/u1");
  const calls: number[] = [];
  let refuse = false;
  const c = {
    env: {
      timeout: (_r: Request, s: number) => {
        if (refuse) throw new Error("request already ended");
        calls.push(s);
      },
    },
    req: { raw: request },
  };
  expect(allowAnswerWithin(c, 300, 60)).toBe(0);
  refuse = true;
  expect(allowAnswerWithin(c, 150)).toBeNull();
  refuse = false;
  await Bun.sleep(150);
  // The first call's timer still fired and put Bun's 10 s back.
  expect(calls).toEqual([0, BUN_IDLE_TIMEOUT_SECONDS]);
});

test("restoreBunIdleLimit calls nothing for a request that never got 0", () => {
  const untouched = standIn();
  restoreBunIdleLimit(untouched.c);
  expect(untouched.calls).toEqual([]);
  const numbered = standIn();
  expect(allowAnswerWithin(numbered.c, 150)).toBe(150);
  restoreBunIdleLimit(numbered.c);
  expect(numbered.calls).toEqual([[numbered.request, 150]]);
});

test("a second allowAnswerWithin on the same request re-arms: only the second timer fires", async () => {
  const { c, calls, request } = standIn();
  expect(allowAnswerWithin(c, 300, 60)).toBe(0);
  await Bun.sleep(20);
  expect(allowAnswerWithin(c, 400, 200)).toBe(0);
  await Bun.sleep(100); // past the first timer, before the second
  expect(calls).toEqual([
    [request, 0],
    [request, 0],
  ]);
  await Bun.sleep(200);
  expect(calls).toEqual([
    [request, 0],
    [request, 0],
    [request, BUN_IDLE_TIMEOUT_SECONDS],
  ]);
});

test("a second call with a number drops the earlier no-limit timer", async () => {
  const { c, calls, request } = standIn();
  expect(allowAnswerWithin(c, 300, 50)).toBe(0);
  expect(allowAnswerWithin(c, 200)).toBe(200);
  await Bun.sleep(150);
  restoreBunIdleLimit(c);
  expect(calls).toEqual([
    [request, 0],
    [request, 200],
  ]);
});

test("allowAnswerWithin keeps Bun's own limit for a bad bound or one Bun's 10 s cover", () => {
  for (const bound of [-1, -300, Number.NaN, Number.POSITIVE_INFINITY, 0, 5, 10]) {
    const { c, calls } = standIn();
    expect(allowAnswerWithin(c, bound)).toBeNull();
    expect(calls).toEqual([]);
  }
});

test("allowAnswerWithin without a Bun server sets nothing", () => {
  const request = new Request("http://deckterm.test/api/tasks/t1/run-checks");
  expect(allowAnswerWithin({ req: { raw: request } }, 150)).toBeNull();
  expect(allowAnswerWithin({ env: {}, req: { raw: request } }, 1000)).toBeNull();
});

test("the unlink bound is the table's 150 s up to 10 terminals and 10 s more for each one over", () => {
  for (const terminals of [0, 1, 10, Number.NaN]) expect(unlinkAnswerSeconds(terminals)).toBe(150);
  expect(unlinkAnswerSeconds(11)).toBe(160);
  expect(unlinkAnswerSeconds(20)).toBe(250);
  // 21 terminals pass Bun's maximum: the route then sets no idle limit.
  expect(unlinkAnswerSeconds(21)).toBe(260);
});

test("the suspend bound grows with every four sessions of the person", () => {
  // 5 + 5 before the stops, 35 for each four, 10 for the account's own tmux
  // server, 5 as margin.
  for (const sessions of [0, 1, 4]) expect(suspendAnswerSeconds(sessions)).toBe(60);
  expect(suspendAnswerSeconds(5)).toBe(95);
  expect(suspendAnswerSeconds(10)).toBe(130);
  // Past Bun's maximum: the route then sets no idle limit.
  expect(suspendAnswerSeconds(25)).toBe(270);
});

// Where the routes set it: after their permission checks, before the wait.
const serverSource = readFileSync(join(import.meta.dir, "..", "server.ts"), "utf8");

function routeBlock(start: string): string {
  const from = serverSource.indexOf(start);
  expect(from).toBeGreaterThan(-1);
  const to = serverSource.indexOf("\n  app.", from + start.length);
  return serverSource.slice(from, to);
}

test("the unlink route sets its bound after the owner gate and before the account lock", () => {
  const block = routeBlock('app.delete("/api/os-mappings/:userId"');
  const gate = block.indexOf("if (!gate.ok) return");
  const limit = block.indexOf("allowAnswerWithin(");
  expect(gate).toBeGreaterThan(-1);
  expect(limit).toBeGreaterThan(gate);
  expect(block.indexOf("unlinkAnswerSeconds(terminalsToStopFor(")).toBeGreaterThan(gate);
  expect(block.indexOf("withOsUidLock(")).toBeGreaterThan(limit);
  expect(block).not.toContain("allowSlowAnswer(");
  // The finally must wait for the delete: no promise returned without await
  // in the try. The one plain return is inside the lock's callback, whose
  // promise the route awaits (`await withOsUidLock(`).
  const tryBlock = block.slice(block.indexOf("    try {\n"), block.indexOf("    } finally {"));
  expect(tryBlock.split("return deleteOsMappingUnderLock(").length - 1).toBe(1);
  expect(tryBlock).toMatch(/const answer = await withOsUidLock\([^]*?return deleteOsMappingUnderLock\(c, userId, gate, state\);\n\s*\}\);/);
  expect(tryBlock.trimEnd().endsWith("return await deleteOsMappingUnderLock(c, userId, gate, state);")).toBe(true);
  expect(block.indexOf("} finally {\n      restoreBunIdleLimit(c);")).toBeGreaterThan(
    block.indexOf("return await deleteOsMappingUnderLock("),
  );
});

test("the unlink sets its bound a second time after the suspension, right before the first stop", () => {
  const from = serverSource.indexOf("async function deleteOsMappingUnderLock(");
  const block = serverSource.slice(from, serverSource.indexOf("\n  }\n", from));
  const suspended = block.indexOf('suspendOsMapping(state.db, { userId, reason: "os_mapping_deleting" });');
  const second = block.indexOf("beforeStops: () => {");
  expect(suspended).toBeGreaterThan(-1);
  expect(second).toBeGreaterThan(suspended);
  expect(block.indexOf("unlinkAnswerSeconds(terminalsToStopFor(state, userId))", second)).toBeGreaterThan(second);
  // revokeUserSessions calls the hook after the wait for the creates in
  // flight and before its first kill.
  const revoke = serverSource.slice(serverSource.indexOf("async function revokeUserSessions("));
  const waited = revoke.indexOf("await waitForBrokeredCreates(");
  const hook = revoke.indexOf("beforeStops?.();");
  expect(waited).toBeGreaterThan(-1);
  expect(hook).toBeGreaterThan(waited);
  expect(revoke.indexOf("await killOwnedTerminalsFor(")).toBeGreaterThan(hook);
  // The hook only sets a time limit, so it runs inside a try: a failure of
  // it must never stop the revocation.
  expect(revoke.slice(hook - 12, hook)).toContain("try {");
});

test("the suspend route sets its bound without isolation, after the owner gate and before the first stop", () => {
  const block = routeBlock('app.post("/api/os-mappings/:userId/suspend"');
  const gate = block.indexOf("if (!gate.ok) return");
  const limit = block.indexOf("allowAnswerWithin(");
  const stops = block.indexOf("await killUserSessions(");
  expect(gate).toBeGreaterThan(-1);
  expect(limit).toBeGreaterThan(gate);
  expect(stops).toBeGreaterThan(limit);
  expect(block.slice(gate, limit)).toContain("if (!isolation) {");
  expect(block.indexOf("} finally {\n      restoreBunIdleLimit(c);")).toBeGreaterThan(stops);
});

test("the stops at once and the wait ahead of each that the suspend bound counts are the server's own", () => {
  expect(serverSource).toContain("const AUTOMATIC_ENDS_AT_ONCE = 4;");
  expect(serverSource).toContain(
    "const LONGEST_STOP_MS =\n  SESSION_STOP_LIMITS.helperStopMs + 2 * SESSION_STOP_LIMITS.livenessMs;",
  );
});

test("the check run sets its bound only without respond-async, after its permission checks", () => {
  const block = routeBlock('app.post("/api/tasks/:id/run-checks"');
  const authorized = block.indexOf("if (!run.ok) return run.response;");
  const decided = block.indexOf("if (!respondAsync) {");
  const limit = block.indexOf("allowAnswerWithin(");
  expect(authorized).toBeGreaterThan(-1);
  expect(decided).toBeGreaterThan(authorized);
  expect(limit).toBeGreaterThan(decided);
  expect(block.indexOf("task.checks.length * (TASK_CHECK_TIMEOUT_MS / 1000)")).toBeGreaterThan(decided);
  expect(block.indexOf("taskRunner.runChecks(")).toBeGreaterThan(limit);
  expect(block.indexOf("} finally {\n      restoreBunIdleLimit(c);")).toBeGreaterThan(
    block.indexOf("return taskErrorResponse(c, err);"),
  );
});
