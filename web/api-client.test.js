import { test, expect } from "bun:test";
import {
  ACCESS_SIGNIN_ENDED_EVENT,
  ACTIVITY_HEADER,
  ACTIVITY_WINDOW_MS,
  REQUESTED_WITH_HEADER,
  REQUESTED_WITH_VALUE,
  SIGNIN_REQUIRED_EVENT,
  UNAUTHORIZED_EVENT,
  answeredByAccess,
  installApiClient,
} from "./api-client.js";

// Company sign-in, slice O7 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.7): the fetch wrapper adds the activity header only within 60 seconds of
// a trusted input event, keeps the request marker exactly as before, and
// announces a 401 signin_required answer.

const ORIGIN = "https://deckterm.example.test";

function fakePage({ answer, twoClocks = false } = {}) {
  const listeners = {};
  const calls = [];
  const announced = [];
  let clock = 1_000_000;
  // With twoClocks the wall clock and the monotonic clock move separately.
  let monoClock = 5_000;
  const win = {
    fetch: async (input, init) => {
      calls.push({ input, init });
      return answer ? answer() : new Response("{}", { status: 200 });
    },
    addEventListener: (type, fn, options) => {
      (listeners[type] ||= []).push({ fn, options });
    },
    dispatchEvent: (event) => {
      announced.push(event.type);
      return true;
    },
    Event,
  };
  installApiClient(
    win,
    { href: `${ORIGIN}/`, origin: ORIGIN },
    twoClocks ? { wall: () => clock, mono: () => monoClock } : () => clock,
  );
  return {
    win,
    calls,
    announced,
    listeners,
    advance: (ms) => {
      clock += ms;
    },
    advanceMono: (ms) => {
      monoClock += ms;
    },
    input: (type, isTrusted) => {
      for (const { fn } of listeners[type] || []) fn({ type, isTrusted });
    },
    headers: (index = calls.length - 1) => {
      const { input, init } = calls[index];
      return new Headers(
        init?.headers || (input instanceof Request ? input.headers : undefined),
      );
    },
  };
}

test("header only within 60 s of a trusted input event", async () => {
  const page = fakePage();
  // Key, pointer and touch are watched in the capture phase, so a terminal
  // that stops the event still counts as input.
  for (const type of ["keydown", "pointerdown", "touchstart"]) {
    expect(page.listeners[type]).toHaveLength(1);
    expect(page.listeners[type][0].options).toMatchObject({ capture: true });
  }

  await page.win.fetch("/api/terminals");
  expect(page.headers().has(ACTIVITY_HEADER)).toBe(false);

  for (const type of ["keydown", "pointerdown", "touchstart"]) {
    page.advance(ACTIVITY_WINDOW_MS + 1);
    await page.win.fetch("/api/terminals");
    expect(page.headers().has(ACTIVITY_HEADER)).toBe(false);
    page.input(type, true);
    await page.win.fetch("/api/terminals");
    expect(page.headers().get(ACTIVITY_HEADER)).toBe("1");
  }

  page.advance(ACTIVITY_WINDOW_MS);
  await page.win.fetch("/api/files?path=x", { method: "POST" });
  expect(page.headers().get(ACTIVITY_HEADER)).toBe("1");

  // One millisecond past the minute: a poll extends nothing.
  page.advance(1);
  await page.win.fetch("/api/tasks");
  expect(page.headers().has(ACTIVITY_HEADER)).toBe(false);

  // Never on a page, an asset or another origin, even right after input.
  page.input("keydown", true);
  await page.win.fetch("/index.html");
  expect(page.calls.at(-1).init).toBeUndefined();
  await page.win.fetch("https://other.example.test/api/terminals");
  expect(page.calls.at(-1).init).toBeUndefined();
  expect(ACTIVITY_WINDOW_MS).toBe(60_000);
});

test("a clock set backwards, or a computer that slept, does not turn a poll into activity", async () => {
  // Both clocks agree: the header is there.
  const ok = fakePage({ twoClocks: true });
  ok.input("keydown", true);
  ok.advance(30_000);
  ok.advanceMono(30_000);
  await ok.win.fetch("/api/terminals");
  expect(ok.headers().get(ACTIVITY_HEADER)).toBe("1");

  // The wall clock was set back ten minutes after the input. Six real
  // minutes later the wall clock still reads "before the input".
  const setBack = fakePage({ twoClocks: true });
  setBack.input("keydown", true);
  setBack.advance(-600_000 + 360_000);
  setBack.advanceMono(360_000);
  await setBack.win.fetch("/api/terminals");
  expect(setBack.headers().has(ACTIVITY_HEADER)).toBe(false);
  // Even a moment after the input, a wall clock that reads earlier than the
  // input is no proof of recent input.
  const justSetBack = fakePage({ twoClocks: true });
  justSetBack.input("keydown", true);
  justSetBack.advance(-600_000);
  justSetBack.advanceMono(1_000);
  await justSetBack.win.fetch("/api/terminals");
  expect(justSetBack.headers().has(ACTIVITY_HEADER)).toBe(false);

  // The computer slept for ten minutes and its monotonic clock stood still.
  const slept = fakePage({ twoClocks: true });
  slept.input("pointerdown", true);
  slept.advance(600_000);
  slept.advanceMono(1_000);
  await slept.win.fetch("/api/terminals");
  expect(slept.headers().has(ACTIVITY_HEADER)).toBe(false);

  // Both together: two minutes of sleep on a standing monotonic clock, then
  // the wall clock corrected back by 100 seconds. Each clock alone reads
  // "within the minute"; they disagree by 20 seconds, so it does not count.
  const both = fakePage({ twoClocks: true });
  both.input("keydown", true);
  both.advance(120_000 - 100_000);
  both.advanceMono(1_000);
  await both.win.fetch("/api/terminals");
  expect(both.headers().has(ACTIVITY_HEADER)).toBe(false);
  // Clocks that differ by a few seconds (a small time correction) still count.
  const small = fakePage({ twoClocks: true });
  small.input("keydown", true);
  small.advance(12_000);
  small.advanceMono(8_000);
  await small.win.fetch("/api/terminals");
  expect(small.headers().get(ACTIVITY_HEADER)).toBe("1");

  // New real input counts again at once.
  slept.input("keydown", true);
  await slept.win.fetch("/api/terminals");
  expect(slept.headers().get(ACTIVITY_HEADER)).toBe("1");
});

test("untrusted (script-made) events do not count", async () => {
  const page = fakePage();
  for (const type of ["keydown", "pointerdown", "touchstart"]) {
    page.input(type, false);
    page.input(type, undefined);
  }
  for (const { fn } of page.listeners.keydown) fn(null);
  await page.win.fetch("/api/terminals");
  expect(page.headers().has(ACTIVITY_HEADER)).toBe(false);
  await page.win.fetch("/api/settings", { method: "PUT" });
  expect(page.headers().has(ACTIVITY_HEADER)).toBe(false);
  // Only the three input kinds are watched: no timer or scroll hook.
  expect(Object.keys(page.listeners).sort()).toEqual([
    "keydown",
    "pointerdown",
    "touchstart",
  ]);
});

test("the marker header is unchanged", async () => {
  const page = fakePage();
  for (const method of ["POST", "PUT", "PATCH", "DELETE", "post"]) {
    await page.win.fetch("/api/terminals", {
      method,
      headers: { "Content-Type": "application/json" },
    });
    expect(page.headers().get("X-DeckTerm-Request")).toBe("1");
    expect(page.headers().get("Content-Type")).toBe("application/json");
  }
  // Safe methods, pages and other origins never carry it.
  for (const method of ["GET", "HEAD", "OPTIONS"]) {
    await page.win.fetch("/api/terminals", { method });
    expect(page.headers().has("X-DeckTerm-Request")).toBe(false);
  }
  await page.win.fetch("/auth/login", { method: "POST" });
  expect(page.headers().has("X-DeckTerm-Request")).toBe(false);
  await page.win.fetch("https://other.example.test/api/x", { method: "POST" });
  expect(page.headers().has("X-DeckTerm-Request")).toBe(false);
  // A Request object keeps its own headers and gets the marker.
  await page.win.fetch(
    new Request(`${ORIGIN}/api/bootstrap`, {
      method: "POST",
      headers: { "Content-Type": "text/plain" },
    }),
  );
  expect(page.headers().get("X-DeckTerm-Request")).toBe("1");
  expect(page.headers().get("Content-Type")).toBe("text/plain");
  // With recent input the marker is the same and the activity header joins.
  page.input("keydown", true);
  await page.win.fetch("/api/terminals", { method: "POST" });
  expect(page.headers().get("X-DeckTerm-Request")).toBe("1");
  expect(page.headers().get(ACTIVITY_HEADER)).toBe("1");
  await page.win.fetch("/api/terminals");
  expect(page.headers().has("X-DeckTerm-Request")).toBe(false);
});

test("a 401 signin_required answer is announced as that; any other 401 as unauthorized; other statuses not at all", async () => {
  const json = (status, body) => () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const ended = fakePage({
    answer: json(401, { error: "Sign-in required", reason: "signin_required" }),
  });
  const response = await ended.win.fetch("/api/terminals");
  // The caller still reads the answer itself.
  expect(await response.json()).toEqual({
    error: "Sign-in required",
    reason: "signin_required",
  });
  await Bun.sleep(0);
  expect(ended.announced).toEqual([SIGNIN_REQUIRED_EVENT]);

  for (const answer of [
    json(401, { reason: "cloudflare_access_required" }),
    json(401, { error: "Unauthorized" }),
    () => new Response("Unauthorized", { status: 401 }),
  ]) {
    const page = fakePage({ answer });
    await page.win.fetch("/api/terminals");
    await Bun.sleep(0);
    expect(page.announced).toEqual([UNAUTHORIZED_EVENT]);
  }
  for (const answer of [
    json(403, { reason: "signin_required" }),
    json(200, { reason: "signin_required" }),
    () => new Response("busy", { status: 503 }),
  ]) {
    const page = fakePage({ answer });
    await page.win.fetch("/api/terminals");
    await Bun.sleep(0);
    expect(page.announced).toEqual([]);
  }
});

// Sign-in in front of DeckTerm
// (docs/plans/2026-12-22-edge-signin-ended-design.md): the header that makes
// Cloudflare Access answer 401 instead of a redirect, and how its answer is
// told apart from the server's own.
const ACCESS_CHALLENGE =
  'Cloudflare-Access resource_metadata="https://deckterm.example.test/.well-known/cloudflare-access-protected-resource/api/terminals"';
const accessAnswer = (extraHeaders = {}, status = 401) => () =>
  new Response("<html><body>401 Unauthorized</body></html>", {
    status,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "WWW-Authenticate": ACCESS_CHALLENGE,
      ...extraHeaders,
    },
  });

test("every same-origin /api/ request says a page sent it; nothing else does", async () => {
  expect(REQUESTED_WITH_HEADER).toBe("X-Requested-With");
  expect(REQUESTED_WITH_VALUE).toBe("XMLHttpRequest");
  const page = fakePage();
  // Reads and writes alike, with and without recent input.
  for (const method of ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"]) {
    await page.win.fetch("/api/terminals", { method });
    expect(page.headers().get(REQUESTED_WITH_HEADER)).toBe(REQUESTED_WITH_VALUE);
  }
  await page.win.fetch("/api/health");
  expect(page.headers().get(REQUESTED_WITH_HEADER)).toBe(REQUESTED_WITH_VALUE);
  page.input("keydown", true);
  await page.win.fetch("/api/terminals");
  expect(page.headers().get(REQUESTED_WITH_HEADER)).toBe(REQUESTED_WITH_VALUE);
  // The caller's own headers stay, on an init and on a Request object.
  await page.win.fetch("/api/files", { headers: { Accept: "text/plain" } });
  expect(page.headers().get("Accept")).toBe("text/plain");
  expect(page.headers().get(REQUESTED_WITH_HEADER)).toBe(REQUESTED_WITH_VALUE);
  await page.win.fetch(
    new Request(`${ORIGIN}/api/settings`, { headers: { "If-None-Match": "x" } }),
  );
  expect(page.headers().get("If-None-Match")).toBe("x");
  expect(page.headers().get(REQUESTED_WITH_HEADER)).toBe(REQUESTED_WITH_VALUE);
  // A read without recent input still carries neither of the other two.
  const quiet = fakePage();
  await quiet.win.fetch("/api/terminals");
  expect(quiet.headers().has("X-DeckTerm-Request")).toBe(false);
  expect(quiet.headers().has(ACTIVITY_HEADER)).toBe(false);
  // Pages, the sign-in routes, a terminal's refusal check and other origins
  // are passed on untouched.
  for (const [target, init] of [
    ["/", undefined],
    ["/auth/login", { method: "POST" }],
    ["/ws/terminals/t1?clientId=c", { method: "POST" }],
    ["/apiary", undefined],
    ["https://other.example.test/api/x", undefined],
  ]) {
    await quiet.win.fetch(target, init);
    expect(quiet.headers().has(REQUESTED_WITH_HEADER)).toBe(false);
    expect(quiet.calls.at(-1).init).toBe(init);
  }
});

test("a 401 that Cloudflare Access wrote is announced at once, before the caller reads it", async () => {
  const page = fakePage({ answer: accessAnswer() });
  const response = await page.win.fetch("/api/terminals");
  // No waiting: the event is out when the caller gets the answer.
  expect(page.announced).toEqual([ACCESS_SIGNIN_ENDED_EVENT]);
  expect(response.status).toBe(401);
  expect(await response.text()).toContain("401 Unauthorized");
  await Bun.sleep(0);
  expect(page.announced).toEqual([ACCESS_SIGNIN_ENDED_EVENT]);
  // Once per answer, also for a write.
  await page.win.fetch("/api/settings", { method: "PUT", body: "{}" });
  expect(page.announced).toEqual([
    ACCESS_SIGNIN_ENDED_EVENT,
    ACCESS_SIGNIN_ENDED_EVENT,
  ]);
  // The page can ask the same question about an answer it fetched itself.
  expect(page.win.ApiClient.answeredByAccess(response)).toBe(true);
});

test("which answers count as written by Cloudflare Access", () => {
  expect(answeredByAccess(accessAnswer()())).toBe(true);
  // Any letter case, with or without parameters.
  for (const challenge of ["cloudflare-access", "CLOUDFLARE-ACCESS realm=x", " Cloudflare-Access"]) {
    expect(
      answeredByAccess(accessAnswer({ "WWW-Authenticate": challenge })()),
    ).toBe(true);
  }
  // Not a 401, another scheme, a name that only starts the same, no header.
  expect(answeredByAccess(accessAnswer({}, 403)())).toBe(false);
  expect(answeredByAccess(accessAnswer({}, 302)())).toBe(false);
  for (const challenge of ["Bearer", 'Basic realm="x"', "Cloudflare-AccessX", "X Cloudflare-Access"]) {
    expect(
      answeredByAccess(accessAnswer({ "WWW-Authenticate": challenge })()),
    ).toBe(false);
  }
  expect(answeredByAccess(new Response("Unauthorized", { status: 401 }))).toBe(false);
  // A JSON body is the server's own answer, whatever headers came with it.
  expect(
    answeredByAccess(accessAnswer({ "Content-Type": "application/json" })()),
  ).toBe(false);
  // Nothing to look at.
  expect(answeredByAccess(null)).toBe(false);
  expect(answeredByAccess({ status: 401 })).toBe(false);
});

test("the server's own JSON answer wins over the header of Cloudflare Access", async () => {
  const withBody = (body) => () =>
    new Response(JSON.stringify(body), {
      status: 401,
      headers: {
        "Content-Type": "application/json",
        "WWW-Authenticate": ACCESS_CHALLENGE,
      },
    });
  const company = fakePage({
    answer: withBody({ error: "Sign-in required", reason: "signin_required" }),
  });
  await company.win.fetch("/api/terminals");
  await Bun.sleep(0);
  expect(company.announced).toEqual([SIGNIN_REQUIRED_EVENT]);

  const other = fakePage({ answer: withBody({ error: "Unauthorized" }) });
  await other.win.fetch("/api/terminals");
  await Bun.sleep(0);
  expect(other.announced).toEqual([UNAUTHORIZED_EVENT]);
});

// A person whose account is turned off: the server refuses with a 403 whose
// reason is "user_disabled". The page is told once per answer; it then asks
// the status before it closes anything (app.js, noteAccountRefused).
test("a 403 user_disabled answer is announced as a turned-off account, no other answer is", async () => {
  const json = (status, body) => () =>
    new Response(JSON.stringify(body), {
      status,
      headers: { "Content-Type": "application/json" },
    });
  const body = {
    error: "DeckTerm account disabled",
    message: "x",
    reason: "user_disabled",
    resourceType: "server",
    resourceId: "*",
  };
  const off = fakePage({ answer: json(403, body) });
  const response = await off.win.fetch("/api/stats");
  // The caller still reads the answer itself.
  expect(await response.json()).toEqual(body);
  await Bun.sleep(0);
  expect(off.announced).toEqual(["deckterm:account-disabled"]);
  // Another origin's answer says nothing about this page's person.
  await off.win.fetch("https://other.example.test/api/stats");
  await Bun.sleep(0);
  expect(off.announced).toHaveLength(1);

  for (const answer of [
    json(403, { reason: "missing_capability" }),
    json(403, { error: "user_disabled" }),
    json(403, null),
    json(200, body),
    json(409, body),
    json(503, body),
    () => new Response("Forbidden", { status: 403 }),
  ]) {
    const page = fakePage({ answer });
    await page.win.fetch("/api/stats");
    await Bun.sleep(0);
    expect(page.announced).toEqual([]);
  }
});
