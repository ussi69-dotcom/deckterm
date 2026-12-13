import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Fullscreen on a phone (phone walk 2026-12-11, finding 3): a phone's tiles
// are sized in pixels from the terminal container, so turning fullscreen on
// or off left the terminal in view at its old size (empty space below it in
// fullscreen, the prompt line behind the extra keys after leaving). Like the
// other app.js tests, the method is read out of app.js and run against
// stand-ins for the page.

const APP = readFileSync(join(import.meta.dir, "app.js"), "utf8");

// The source of one class method of app.js ("  name(...) {...}").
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

function fakePage() {
  const classes = new Set();
  const classList = {
    toggle(name, force) {
      const on = force === undefined ? !classes.has(name) : Boolean(force);
      if (on) classes.add(name);
      else classes.delete(name);
      return on;
    },
    contains: (name) => classes.has(name),
  };
  const exitClasses = new Set(["hidden"]);
  const exitButton = {
    classList: {
      toggle(name, force) {
        if (force) exitClasses.add(name);
        else exitClasses.delete(name);
      },
    },
  };
  return {
    document: {
      body: { classList },
      getElementById: (id) => (id === "fullscreen-exit" ? exitButton : null),
    },
    classes,
  };
}

function loadToggle() {
  const page = fakePage();
  const timers = [];
  const body = "return ({\n" + methodSource("toggleFullscreen") + "\n});";
  const methods = new Function("document", "setTimeout", body)(
    page.document,
    (fn, ms) => timers.push({ fn, ms }),
  );
  const steps = [];
  const active = { id: "t1" };
  methods.activeId = "t1";
  methods.terminals = new Map([["t1", active]]);
  methods.tileManager = {
    activeWorkspaceId: "w1",
    normalizeWorkspaceTiles: (workspaceId) =>
      steps.push(`tiles:${workspaceId}`),
  };
  methods.fitTerminalState = (state) => steps.push(`fit:${state.id}`);
  methods.syncTerminalSize = (id) => steps.push(`server:${id}`);
  const runTimers = () => {
    while (timers.length) timers.shift().fn();
  };
  return { methods, page, steps, runTimers };
}

test("turning fullscreen on and off sizes the tiles again, then fits the terminal in view and tells the server", () => {
  const { methods, page, steps, runTimers } = loadToggle();

  methods.toggleFullscreen();
  expect(page.classes.has("fullscreen")).toBe(true);
  runTimers();
  expect(steps).toEqual(["tiles:w1", "fit:t1", "server:t1"]);

  steps.length = 0;
  methods.toggleFullscreen();
  expect(page.classes.has("fullscreen")).toBe(false);
  runTimers();
  expect(steps).toEqual(["tiles:w1", "fit:t1", "server:t1"]);
});

test("with no terminal in view, fullscreen sizes and fits nothing", () => {
  const { methods, steps, runTimers } = loadToggle();
  methods.activeId = null;
  methods.toggleFullscreen();
  runTimers();
  expect(steps).toEqual([]);
});
