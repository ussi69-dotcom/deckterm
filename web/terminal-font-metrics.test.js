import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// The terminal font (JetBrains Mono) is a web font. createTerminal waits for
// it at most FONT_METRIC_WAIT_MS, so on a slow connection a terminal opens
// with a fallback font and xterm measures that font's cells (19px rows where
// the real font has 21px). xterm measures again only when a font option
// changes: a fit with the old cell size changes nothing, so the terminal kept
// the wrong rows until the next real resize (e2e flake 2026-12-16: 33 rows
// before fullscreen, 29 after). Like the other app.js tests, the method is
// read out of app.js and run against stand-ins for the page.

const APP = readFileSync(join(import.meta.dir, "app.js"), "utf8");

function methodSource(name) {
  const start = APP.search(new RegExp("\\n  (async )?" + name + "\\("));
  if (start < 0) throw new Error("no method " + name);
  const open = APP.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP.length; i++) {
    if (APP[i] === "{") depth++;
    else if (APP[i] === "}") {
      depth--;
      if (depth === 0) return APP.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function load({ fontLoaded }) {
  let resolveFont;
  let rejectFont;
  const fontPromise = new Promise((resolve, reject) => {
    resolveFont = resolve;
    rejectFont = reject;
  });
  const loads = [];
  const fonts = {
    status: fontLoaded ? "loaded" : "loading",
    check: () => fontLoaded,
    load: (spec) => {
      loads.push(spec);
      return fontPromise;
    },
    ready: Promise.resolve(),
  };
  const frames = [];
  const timers = [];
  const body =
    "return ({\n" +
    methodSource("scheduleTerminalMetricStabilization") +
    ",\n" +
    methodSource("remeasureTerminalFont") +
    "\n});";
  const methods = new Function(
    "document",
    "requestAnimationFrame",
    "setTimeout",
    "TERMINAL_FONT_FAMILY",
    body,
  )(
    { fonts },
    (fn) => frames.push(fn),
    (fn) => timers.push(fn),
    '"JetBrains Mono", monospace',
  );
  const steps = [];
  const familySets = [];
  const options = {};
  let family = '"JetBrains Mono", monospace';
  Object.defineProperty(options, "fontFamily", {
    get: () => family,
    set: (value) => {
      familySets.push(value);
      family = value;
    },
  });
  const terminalState = {
    fitAddon: {},
    terminal: { options, rows: 33, refresh: () => steps.push("refresh") },
  };
  methods.fontSize = 14;
  methods.terminals = new Map([["t1", terminalState]]);
  methods.fitTerminalState = () => steps.push("fit");
  methods.syncTerminalSize = (id) => steps.push("server:" + id);
  const flush = async () => {
    for (let round = 0; round < 5; round++) {
      await Promise.resolve();
      while (timers.length) timers.shift()();
      while (frames.length) frames.shift()();
    }
  };
  return { methods, loads, familySets, steps, resolveFont, rejectFont, flush, get family() { return family; } };
}

test("a terminal opened before its font arrived is measured again once the font is in", async () => {
  const page = load({ fontLoaded: false });
  page.methods.scheduleTerminalMetricStabilization("t1");
  await page.flush();
  expect(page.loads).toEqual(['14px "JetBrains Mono", monospace']);
  expect(page.familySets).toEqual([]);

  page.steps.length = 0;
  page.resolveFont([]);
  await page.flush();
  // xterm ignores the same value: the family changes and comes back, so
  // xterm measures the cells again; then the fit and the server follow.
  expect(page.familySets.length).toBe(2);
  expect(page.familySets[0]).not.toBe('"JetBrains Mono", monospace');
  expect(page.family).toBe('"JetBrains Mono", monospace');
  expect(page.steps).toEqual(["fit", "refresh", "server:t1"]);
});

test("a terminal opened with its font already in is not measured again", async () => {
  const page = load({ fontLoaded: true });
  page.methods.scheduleTerminalMetricStabilization("t1");
  await page.flush();
  expect(page.loads).toEqual([]);
  expect(page.familySets).toEqual([]);
});

test("a font face that fails to load still has the terminal measured again", async () => {
  // fonts.load fails when any face of the family list fails; the first face
  // (the one that sets the cell size) may still have arrived.
  const page = load({ fontLoaded: false });
  page.methods.scheduleTerminalMetricStabilization("t1");
  await page.flush();
  page.steps.length = 0;
  page.rejectFont(new Error("NetworkError"));
  await page.flush();
  expect(page.familySets.length).toBe(2);
  expect(page.steps).toEqual(["fit", "refresh", "server:t1"]);
});

test("a terminal closed before its font arrived is left alone", async () => {
  const page = load({ fontLoaded: false });
  page.methods.scheduleTerminalMetricStabilization("t1");
  await page.flush();
  page.methods.terminals.delete("t1");
  page.steps.length = 0;
  page.resolveFont([]);
  await page.flush();
  expect(page.familySets).toEqual([]);
  expect(page.steps).toEqual([]);
});
