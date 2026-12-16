import { expect, test } from "bun:test";
import { BROKER_KILL_TIMEOUT_MS } from "./broker-client";
import { OIDC_REQUEST_TIMEOUT_MS } from "./oidc-client";
import {
  BUN_IDLE_TIMEOUT_SECONDS,
  COPIED_TIMEOUTS_MS,
  BUN_MAX_IDLE_TIMEOUT_SECONDS,
  SLOW_ANSWER_SECONDS,
  allowSlowAnswer,
  slowAnswerSeconds,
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
  expect(slowAnswerSeconds("GET /api/git/status")).toBe(35);
  expect(slowAnswerSeconds("GET /api/git/diff")).toBe(55);
  expect(slowAnswerSeconds("GET /api/git/log")).toBe(35);
  for (const route of ["branches", "show", "commit-files", "stash"])
    expect(slowAnswerSeconds(`GET /api/git/${route}`)).toBe(15);
  expect(slowAnswerSeconds("GET /api/files/content")).toBe(65);
  expect(slowAnswerSeconds("GET /api/files/download")).toBe(35);
  expect(slowAnswerSeconds("GET /api/browse")).toBe(35);
  expect(slowAnswerSeconds("DELETE /api/terminals/:id")).toBe(20);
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
  expect(seconds).toBe(35);
  expect(calls).toEqual([[request, 35]]);
});

test("the copied timeouts still equal their sources", () => {
  expect(COPIED_TIMEOUTS_MS.BROKER_KILL_TIMEOUT_MS).toBe(BROKER_KILL_TIMEOUT_MS);
  expect(COPIED_TIMEOUTS_MS.OIDC_REQUEST_TIMEOUT_MS).toBe(OIDC_REQUEST_TIMEOUT_MS);
  // brokerExec's default is a parameter default, not a named constant.
  const source = readFileSync(join(import.meta.dir, "broker-client.ts"), "utf8");
  expect(source).toContain(`  timeoutMs = ${COPIED_TIMEOUTS_MS.BROKER_EXEC_DEFAULT_MS.toLocaleString("en-US").replace(",", "_")},`);
});

test("without a Bun server (app.fetch in a test) nothing is set", () => {
  const request = new Request("http://deckterm.test/api/git/status");
  expect(allowSlowAnswer({ req: { raw: request } }, "GET /api/git/status")).toBeNull();
  expect(allowSlowAnswer({ env: {}, req: { raw: request } }, "GET /api/git/status")).toBeNull();
});
