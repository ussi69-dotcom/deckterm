import { test, expect } from "bun:test";
import {
  ACTIVITY_HEADER,
  ACTIVITY_WINDOW_MS,
  SIGNIN_REQUIRED_EVENT,
  installApiClient,
} from "./api-client.js";

// Company sign-in, slice O7 (docs/plans/2026-12-12-company-sign-in-oidc.md,
// 12.7): the fetch wrapper adds the activity header only within 60 seconds of
// a trusted input event, keeps the request marker exactly as before, and
// announces a 401 signin_required answer.

const ORIGIN = "https://deckterm.example.test";

function fakePage({ answer } = {}) {
  const listeners = {};
  const calls = [];
  const announced = [];
  let clock = 1_000_000;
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
  installApiClient(win, { href: `${ORIGIN}/`, origin: ORIGIN }, () => clock);
  return {
    win,
    calls,
    announced,
    listeners,
    advance: (ms) => {
      clock += ms;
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

test("a 401 signin_required answer is announced; other answers are not", async () => {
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
    () => new Response("Unauthorized", { status: 401 }),
    json(403, { reason: "signin_required" }),
    json(200, { reason: "signin_required" }),
  ]) {
    const page = fakePage({ answer });
    await page.win.fetch("/api/terminals");
    await Bun.sleep(0);
    expect(page.announced).toEqual([]);
  }
});
