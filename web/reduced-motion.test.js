import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  REDUCED_MOTION_QUERY,
  STILL_CLASS,
  applyStill,
  blinkWishFromCsi,
  createStillWatcher,
  cursorBlinkFor,
  isStill,
  prefersReducedMotion,
  scrollBehavior,
} from "./reduced-motion.js";

// Look slice 16: the system's "reduce motion" setting is mirrored as the class
// "still" on the root element, kept in step while the page is open, and every
// script reads that one class.

// A stand-in for the root element's class list.
function fakeRoot(initial = []) {
  const classes = new Set(initial);
  return {
    classes,
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
  };
}

// A stand-in window whose setting can change while the "page" is open.
// legacy: a MediaQueryList with addListener only (older Safari).
function fakeWindow({ reduce = false, legacy = false } = {}) {
  const listeners = new Set();
  const queries = [];
  const list = {
    matches: reduce,
    ...(legacy
      ? { addListener: (fn) => listeners.add(fn), removeListener: (fn) => listeners.delete(fn) }
      : {
          addEventListener: (type, fn) => type === "change" && listeners.add(fn),
          removeEventListener: (type, fn) => type === "change" && listeners.delete(fn),
        }),
  };
  return {
    queries,
    listeners,
    matchMedia: (query) => {
      queries.push(query);
      return list;
    },
    set(value) {
      list.matches = value;
      for (const fn of [...listeners]) fn({ matches: value });
    },
  };
}

describe("the setting", () => {
  test("on, off, and a window without matchMedia (or one that throws)", () => {
    expect(prefersReducedMotion(fakeWindow({ reduce: true }))).toBe(true);
    expect(prefersReducedMotion(fakeWindow({ reduce: false }))).toBe(false);
    expect(prefersReducedMotion({})).toBe(false);
    expect(prefersReducedMotion(null)).toBe(false);
    expect(
      prefersReducedMotion({
        matchMedia: () => {
          throw new Error("no media");
        },
      }),
    ).toBe(false);
    const win = fakeWindow();
    prefersReducedMotion(win);
    expect(win.queries).toEqual(["(prefers-reduced-motion: reduce)"]);
    expect(REDUCED_MOTION_QUERY).toBe("(prefers-reduced-motion: reduce)");
    expect(STILL_CLASS).toBe("still");
  });

  test("applyStill sets and clears the class and tolerates no element", () => {
    const root = fakeRoot();
    expect(applyStill(root, true)).toBe(true);
    expect(root.classes.has("still")).toBe(true);
    expect(applyStill(root, false)).toBe(false);
    expect(root.classes.has("still")).toBe(false);
    expect(applyStill(null, true)).toBe(true);
  });
});

describe("createStillWatcher keeps the class in step with the setting", () => {
  test("the setting on: the class is set at once", () => {
    const root = fakeRoot();
    const watcher = createStillWatcher({ view: fakeWindow({ reduce: true }), root });
    expect(root.classes.has("still")).toBe(true);
    expect(watcher.isStill()).toBe(true);
  });

  test("the setting off: no class, and a class left from before is cleared", () => {
    const root = fakeRoot(["still"]);
    const watcher = createStillWatcher({ view: fakeWindow({ reduce: false }), root });
    expect(root.classes.has("still")).toBe(false);
    expect(watcher.isStill()).toBe(false);
  });

  test("the setting changes while the page is open: the class follows, listeners hear each real change once", () => {
    for (const legacy of [false, true]) {
      const root = fakeRoot();
      const win = fakeWindow({ legacy });
      const watcher = createStillWatcher({ view: win, root });
      const heard = [];
      watcher.subscribe((still) => heard.push(still));
      win.set(true);
      expect({ legacy, still: root.classes.has("still") }).toEqual({ legacy, still: true });
      win.set(true); // the same value again: no news
      win.set(false);
      expect({ legacy, still: root.classes.has("still") }).toEqual({ legacy, still: false });
      expect({ legacy, heard }).toEqual({ legacy, heard: [true, false] });
      // stop() ends the watch: a later change touches nothing.
      watcher.stop();
      win.set(true);
      expect({ legacy, still: root.classes.has("still"), heard: heard.length, left: win.listeners.size }).toEqual({
        legacy,
        still: false,
        heard: 2,
        left: 0,
      });
    }
  });

  test("a listener that throws does not stop the others", () => {
    const root = fakeRoot();
    const win = fakeWindow();
    const watcher = createStillWatcher({ view: win, root });
    const heard = [];
    const warn = console.warn;
    console.warn = () => {};
    try {
      watcher.subscribe(() => {
        throw new Error("boom");
      });
      const unsubscribe = watcher.subscribe((still) => heard.push(still));
      win.set(true);
      unsubscribe();
      win.set(false);
    } finally {
      console.warn = warn;
    }
    expect(heard).toEqual([true]);
    expect(root.classes.has("still")).toBe(false);
  });

  test("no matchMedia at all: no class, no error, never still", () => {
    const root = fakeRoot();
    const watcher = createStillWatcher({ view: {}, root });
    expect(root.classes.has("still")).toBe(false);
    expect(watcher.isStill()).toBe(false);
    expect(watcher.subscribe(() => {})).toBeInstanceOf(Function);
    watcher.stop();
    expect(() => createStillWatcher({})).not.toThrow();
  });
});

describe("isStill reads the one source", () => {
  test("the root element's class decides, whatever the window says", () => {
    expect(isStill({ doc: { documentElement: fakeRoot(["still"]) }, view: fakeWindow({ reduce: false }) })).toBe(true);
    expect(isStill({ doc: { documentElement: fakeRoot() }, view: fakeWindow({ reduce: true }) })).toBe(false);
  });

  test("with no page root to read (a stand-in), the window's setting answers", () => {
    expect(isStill({ doc: null, view: fakeWindow({ reduce: true }) })).toBe(true);
    expect(isStill({ doc: { hidden: false }, view: fakeWindow({ reduce: false }) })).toBe(false);
    expect(isStill({ doc: null, view: null })).toBe(false);
  });

  test("a program's cursor requests: DECSET 12 blinks, DECRST 12 is steady, DECSCUSR odd or 0 blinks", () => {
    expect(blinkWishFromCsi("decset", [12])).toBe(true);
    expect(blinkWishFromCsi("decset", [25, 12])).toBe(true);
    expect(blinkWishFromCsi("decset", [2004])).toBeUndefined();
    expect(blinkWishFromCsi("decrst", [12, 25])).toBe(false);
    expect(blinkWishFromCsi("decrst", [1049])).toBeUndefined();
    expect([0, 1, 2, 3, 4, 5, 6].map((p) => blinkWishFromCsi("decscusr", [p]))).toEqual([true, true, false, true, false, true, false]);
    expect(blinkWishFromCsi("decscusr", [])).toBe(true);
    expect(blinkWishFromCsi("decset", [[12]])).toBe(true);
    expect(blinkWishFromCsi("other", [12])).toBeUndefined();
  });

  test("the cursor never blinks while still; otherwise it does what its program last asked", () => {
    expect(cursorBlinkFor({ still: true, wish: true })).toBe(false);
    expect(cursorBlinkFor({ still: true, wish: false })).toBe(false);
    expect(cursorBlinkFor({ still: false, wish: true })).toBe(true);
    expect(cursorBlinkFor({ still: false, wish: false })).toBe(false);
    // A program that said nothing: it blinks, as before.
    expect(cursorBlinkFor({ still: false })).toBe(true);
    expect(cursorBlinkFor()).toBe(true);
  });

  test("a scroll into view jumps while still and glides otherwise", () => {
    expect(scrollBehavior(true)).toBe("auto");
    expect(scrollBehavior(false)).toBe("smooth");
  });
});

describe("the page wires it", () => {
  const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

  test("index.html loads it in <head>, before the stylesheets, without defer or async", () => {
    const html = read("index.html");
    const head = html.slice(0, html.indexOf("</head>"));
    const tag = /<script src="\/reduced-motion\.js\?v=[^"]+"><\/script>/.exec(head);
    expect(tag).not.toBeNull();
    expect(tag.index).toBeLessThan(head.indexOf('<link rel="stylesheet"'));
    // No inline script: the content security policy allows only files.
    expect(/<script(?![^>]*\bsrc=)[^>]*>/.test(html)).toBe(false);
  });

  test("the toast service and the sheet module read the class, not matchMedia", () => {
    for (const name of ["toast-service.js", "sheet-motion.js"]) {
      const src = read(name);
      expect({ name, matchMedia: src.includes("matchMedia") }).toEqual({ name, matchMedia: false });
      expect({ name, reads: src.includes("isStill({") }).toEqual({ name, reads: true });
    }
    // Nothing else in the page asks for the setting itself.
    expect(read("app.js").includes("prefers-reduced-motion")).toBe(false);
  });

  test("the terminal cursor never blinks while still, for every open terminal, and does what its program asked after", () => {
    const app = read("app.js");
    expect(app).toContain("cursorBlink: this.cursorBlinkWanted(true),");
    expect(app).not.toContain("cursorBlink: true");
    const body = (start) => app.slice(app.indexOf(start), app.indexOf("\n  }\n", app.indexOf(start)));
    expect(body("  cursorBlinkWanted(wish = true) {")).toContain("motion.cursorBlinkFor({ still: motion.pageIsStill(), wish })");
    const apply = body("  applyCursorBlink() {");
    expect(apply).toContain("for (const [, entry] of this.terminals)");
    expect(apply).toContain("terminal.options.cursorBlink = this.cursorBlinkWanted(");
    expect(apply).toContain("terminal._cursorBlinkWish");
    expect(body("  initCursorBlink() {")).toContain("window.ReducedMotion?.onPageChange?.(() => this.applyCursorBlink())");
    expect(body("  init() {\n    // The last directory")).toContain("this.initCursorBlink();");
    // Each new terminal notes its program's requests, and xterm.js still
    // applies them itself (the handlers return false).
    const create = app.slice(app.indexOf("  createXtermInstance(id) {"), app.indexOf("const fitAddon = new FitAddon.FitAddon();"));
    expect(create).toContain("this.watchCursorBlinkRequests(terminal);");
    const watch = app.slice(app.indexOf("  watchCursorBlinkRequests(terminal) {"), app.indexOf('parser.registerCsiHandler({ intermediates: " ", final: "q" }, note("decscusr"));') + 80);
    expect(watch).toContain('parser.registerCsiHandler({ prefix: "?", final: "h" }, note("decset"));');
    expect(watch).toContain('parser.registerCsiHandler({ prefix: "?", final: "l" }, note("decrst"));');
    expect(watch).toContain("return false;");
    expect(watch).toContain("if (motion.pageIsStill()) {");
  });

  test("every smooth scroll in app.js jumps while still", () => {
    const app = read("app.js");
    expect(app).not.toMatch(/behavior:\s*"smooth"/);
    // globalThis is the page's window; a test that runs a class of app.js
    // without a window finds no ReducedMotion and keeps "smooth".
    expect(app.match(/behavior: globalThis\.ReducedMotion\?\.pageScrollBehavior\?\.\(\) \|\| "smooth"/g)?.length).toBe(3);
  });
});
