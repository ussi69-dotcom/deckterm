const { test, expect } = require("bun:test");
const {
  clampScrollbackLimit,
  allowsSnapZone,
  normalizeReconnectBehavior,
  createAutoFetchController,
} = require("./settings-behavior.js");

test("scrollback defaults safely to the historic 10000-line buffer", () => {
  expect(clampScrollbackLimit(undefined)).toBe(10000);
  expect(clampScrollbackLimit(1)).toBe(200);
  expect(clampScrollbackLimit(999999)).toBe(50000);
});

test("snap modes distinguish disabled, edges, and grid corners", () => {
  expect(allowsSnapZone("off", "left")).toBe(false);
  expect(allowsSnapZone("edges", "left")).toBe(true);
  expect(allowsSnapZone("edges", "top-left")).toBe(false);
  expect(allowsSnapZone("grid", "top-left")).toBe(true);
});

test("reconnect modes reject an unknown persisted value", () => {
  expect(normalizeReconnectBehavior("manual")).toBe("manual");
  expect(normalizeReconnectBehavior("unexpected")).toBe("auto");
});

test("auto-fetch never overlaps and stops when disabled", async () => {
  const scheduled = [];
  let calls = 0;
  let resolveFetch;
  const controller = createAutoFetchController({
    fetchNow: () => {
      calls += 1;
      return new Promise((resolve) => {
        resolveFetch = resolve;
      });
    },
    setTimer: (fn) => {
      scheduled.push(fn);
      return scheduled.length - 1;
    },
    clearTimer: () => {},
  });
  controller.configure(10);
  await scheduled.shift()();
  expect(calls).toBe(1);
  await controller.tick();
  expect(calls).toBe(1);
  resolveFetch();
  await Promise.resolve();
  controller.stop();
  expect(scheduled.length).toBeGreaterThan(0);
});

test("auto-fetch cancellation prevents a queued timer from making a request", async () => {
  const scheduled = [];
  let calls = 0;
  const controller = createAutoFetchController({
    fetchNow: async () => {
      calls += 1;
    },
    setTimer: (fn) => {
      scheduled.push(fn);
      return scheduled.length - 1;
    },
    // Simulate a timer callback already queued when cancellation happens.
    clearTimer: () => {},
  });
  controller.configure(30);
  controller.stop();
  await scheduled[0]();
  expect(calls).toBe(0);
});

// ── Background git fetch: a refusal stops one folder, not all ──────────────
//
// web/app.js used one flag for the whole tab: one refusal (401, 403 or 423)
// for one folder stopped the fetch for every folder until the setting was
// changed or the page reloaded. The test runs the methods' own text.

const { readFileSync } = require("node:fs");
const { join } = require("node:path");

function appMethod(name, params, { isAsync = false, globals = {} } = {}) {
  const src = readFileSync(join(__dirname, "app.js"), "utf8");
  const head = `\n  ${isAsync ? "async " : ""}${name}(${params}) {\n`;
  const start = src.indexOf(head);
  if (start < 0) throw new Error(`app.js has no method ${name}`);
  const bodyStart = start + head.length;
  const body = src.slice(bodyStart, src.indexOf("\n  }\n", bodyStart));
  const names = Object.keys(globals);
  return new Function(
    ...names,
    `return ${isAsync ? "async " : ""}function (${params}) {\n${body}\n};`,
  )(...names.map((key) => globals[key]));
}

test("a refused background git fetch stops that folder only", async () => {
  let cwd = "/work/locked";
  const calls = [];
  const fetchStub = async (url, init) => {
    const body = JSON.parse(init.body);
    calls.push(body.cwd);
    return new Response("{}", { status: body.cwd === "/work/locked" ? 403 : 200 });
  };
  const globals = {
    document: { visibilityState: "visible" },
    navigator: { onLine: true },
    window: {},
    fetch: fetchStub,
  };
  const owner = {
    autoFetchBlockedCwds: new Set(),
    getCurrentDirectoryValue: () => cwd,
  };
  owner.isAutoFetchEligible = appMethod("isAutoFetchEligible", "", { globals });
  owner.runAutoFetch = appMethod("runAutoFetch", "", { isAsync: true, globals });
  owner.applyAutoFetchInterval = appMethod("applyAutoFetchInterval", "value", { globals });

  expect(owner.isAutoFetchEligible()).toBe(true);
  await expect(owner.runAutoFetch()).rejects.toThrow("403");
  expect(owner.isAutoFetchEligible()).toBe(false);

  // Another folder keeps fetching.
  cwd = "/work/open";
  expect(owner.isAutoFetchEligible()).toBe(true);
  await owner.runAutoFetch();
  expect(calls).toEqual(["/work/locked", "/work/open"]);

  // The refused folder stays stopped: no request.
  cwd = "/work/locked";
  await owner.runAutoFetch();
  expect(calls).toEqual(["/work/locked", "/work/open"]);

  // Changing the fetch-interval setting tries it again.
  owner.applyAutoFetchInterval(60);
  expect(owner.isAutoFetchEligible()).toBe(true);
});
