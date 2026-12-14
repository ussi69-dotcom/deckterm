import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import ViewFollowModule, {
  followingAfterMove,
  isLayoutSettled,
  isViewAtBottom,
  readBoxSize,
  shouldReturnToBottom,
} from "./view-follow.js";

// The decisions (web/view-follow.js).

test("isViewAtBottom: the view shows the newest screen when viewportY reaches baseY", () => {
  expect(isViewAtBottom({ viewportY: 12, baseY: 12 })).toBe(true);
  expect(isViewAtBottom({ viewportY: 9, baseY: 12 })).toBe(false);
  // A full-screen program (the alternate screen) has no scrollback.
  expect(isViewAtBottom({ viewportY: 0, baseY: 0 })).toBe(true);
  expect(isViewAtBottom(null)).toBe(true);
});

test("readBoxSize reads the box's outer size, or null without a box", () => {
  expect(readBoxSize({ offsetWidth: 390, offsetHeight: 459 })).toEqual({ width: 390, height: 459 });
  expect(readBoxSize(null)).toBe(null);
});

test("isLayoutSettled: only at the size of the last fit and after the frame that follows it", () => {
  const size = { width: 390, height: 459 };
  expect(isLayoutSettled({ size, fittedSize: { width: 390, height: 459 } })).toBe(true);
  // The chips went: the box is taller than at the last fit.
  expect(isLayoutSettled({ size: { width: 390, height: 493 }, fittedSize: size })).toBe(false);
  // A rotation changes the width.
  expect(isLayoutSettled({ size: { width: 844, height: 459 }, fittedSize: size })).toBe(false);
  // Never fitted yet.
  expect(isLayoutSettled({ size, fittedSize: null })).toBe(false);
  // Fitted, but the frame after the fit has not run yet.
  expect(isLayoutSettled({ size, fittedSize: size, settling: true })).toBe(false);
});

test("followingAfterMove: the person or the output decides while the size is settled", () => {
  const size = { width: 390, height: 459 };
  // The output moved a following view along: still following.
  expect(followingAfterMove({ following: true, atBottom: true, size, fittedSize: size })).toBe(true);
  // The person scrolled up: no longer following.
  expect(followingAfterMove({ following: true, atBottom: false, size, fittedSize: size })).toBe(false);
  // The person scrolled back down to the newest line: following again.
  expect(followingAfterMove({ following: false, atBottom: true, size, fittedSize: size })).toBe(true);
});

test("followingAfterMove: a move while the layout changes the size keeps the answer from before", () => {
  const fittedSize = { width: 390, height: 459 };
  const grown = { width: 390, height: 493 };
  // The browser moved the scroll position for the taller box and xterm.js
  // took it for scrolling up: the view was following, so it still is.
  expect(followingAfterMove({ following: true, atBottom: false, size: grown, fittedSize })).toBe(true);
  // The same move, right after the fit (the next frame has not run yet).
  expect(followingAfterMove({ following: true, atBottom: false, size: fittedSize, fittedSize, settling: true })).toBe(true);
  // A view the person had scrolled up stays not following.
  expect(followingAfterMove({ following: false, atBottom: false, size: grown, fittedSize })).toBe(false);
  expect(followingAfterMove({ following: false, atBottom: true, size: grown, fittedSize })).toBe(false);
});

test("shouldReturnToBottom: only a following view that the size change left above the bottom", () => {
  expect(shouldReturnToBottom({ following: true, atBottom: false })).toBe(true);
  expect(shouldReturnToBottom({ following: true, atBottom: true })).toBe(false);
  expect(shouldReturnToBottom({ following: false, atBottom: false })).toBe(false);
  expect(shouldReturnToBottom({ following: false, atBottom: true })).toBe(false);
});

// The page side: the real methods of TerminalManager (app.js), run against a
// small stand-in for xterm.js and its scrolling box.
const APP_TEXT = readFileSync(new URL("./app.js", import.meta.url), "utf8");

function appMethod(name) {
  const start = APP_TEXT.search(new RegExp("\\n  " + name + "\\("));
  if (start < 0) return null;
  const open = APP_TEXT.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP_TEXT.length; i++) {
    if (APP_TEXT[i] === "{") depth++;
    else if (APP_TEXT[i] === "}") {
      depth--;
      if (depth === 0) return APP_TEXT.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

const ROW_PX = 17;

// A stand-in terminal shaped like the recording's phone: 44 columns, a
// scrollback of 10 lines left by the reconnect, the view at the bottom.
//
// What it copies from xterm.js 5.3, as measured on the real page:
// - layout(rows, { viewMovesUp }) is the page's layout giving the scrolling
//   box a new height before any fit. When the box grows, the browser moves
//   its scroll position to fit, and xterm.js takes that for scrolling up:
//   the view moves up (3 lines for 2 rows on the phone) and the box fires
//   "scroll".
// - fit() gives the terminal the box's row count. Fewer rows push the top
//   lines into the scrollback (viewportY and baseY both grow, the cursor
//   being on the last row); more rows leave both alone.
// - scrollToBottom() puts the view at baseY; xterm.js then sets the box's
//   scroll position, which fires "scroll".
function loadPage({ rows = 27, scrollback = 10 } = {}) {
  const frames = [];
  const fakeWindow = { ViewFollow: ViewFollowModule };
  const requestFrame = (fn) => frames.push(fn);
  const cancelFrame = (id) => {
    if (id > 0 && id <= frames.length) frames[id - 1] = null;
  };
  const names = ["fitTerminalState", "normalizeTerminalGeometry", "getTerminalViewport", "trackViewFollowing", "keepViewFollowing"];
  const body = "return ({\n" + names.map(appMethod).filter(Boolean).join(",\n") + "\n});";
  const page = new Function("window", "requestAnimationFrame", "cancelAnimationFrame", body)(fakeWindow, requestFrame, cancelFrame);
  page.normalizeTerminalGrid = (grid) => grid;

  const scrollListeners = new Set();
  const box = {
    offsetWidth: 390,
    offsetHeight: rows * ROW_PX,
    addEventListener: (type, fn) => type === "scroll" && scrollListeners.add(fn),
    removeEventListener: (type, fn) => type === "scroll" && scrollListeners.delete(fn),
  };
  const fireScroll = () => [...scrollListeners].forEach((fn) => fn());
  const element = { querySelector: (selector) => (selector === ".xterm-viewport" ? box : null) };
  const buffer = { viewportY: scrollback, baseY: scrollback };
  const terminal = {
    rows,
    cols: 44,
    buffer: { active: buffer },
    resize(cols, nextRows) {
      this.cols = cols;
      this.rows = nextRows;
    },
    scrollToBottom() {
      if (buffer.viewportY === buffer.baseY) return;
      buffer.viewportY = buffer.baseY;
      fireScroll();
    },
  };
  const fitAddon = {
    fit() {
      const next = Math.round(box.offsetHeight / ROW_PX);
      if (next < terminal.rows) {
        buffer.baseY += terminal.rows - next;
        buffer.viewportY += terminal.rows - next;
      }
      terminal.rows = next;
    },
  };
  const state = { terminal, fitAddon, element };
  state.viewFollow = page.trackViewFollowing?.(terminal, element);

  const layout = (nextRows, { viewMovesUp = 0 } = {}) => {
    box.offsetHeight = nextRows * ROW_PX;
    if (viewMovesUp > 0) {
      buffer.viewportY = Math.max(0, buffer.viewportY - viewMovesUp);
      fireScroll();
    }
  };
  const runFrame = () => {
    const pending = frames.splice(0);
    pending.forEach((fn) => fn?.());
  };
  // The person drags the scroll bar: the box scrolls, xterm.js moves the view.
  const personScrollsTo = (viewportY) => {
    buffer.viewportY = viewportY;
    fireScroll();
  };
  const view = () => ({ rows: terminal.rows, viewportY: buffer.viewportY, baseY: buffer.baseY });
  const fit = () => page.fitTerminalState(state);
  // The terminal as it stands when the agent starts: fitted, settled.
  fit();
  runFrame();
  return { page, state, layout, fit, runFrame, personScrollsTo, view, scrollListeners, frames };
}

test("app.js: the recorded phone run: the chips going and coming leave a following view at the bottom", () => {
  const s = loadPage({ rows: 27, scrollback: 10 });
  expect(s.view()).toEqual({ rows: 27, viewportY: 10, baseY: 10 });
  // The question: the chips hide for a moment and the terminal grows to 29
  // rows; the browser's move reads as 3 lines up before the fit.
  s.layout(29, { viewMovesUp: 3 });
  s.fit();
  s.runFrame();
  expect(s.view()).toEqual({ rows: 29, viewportY: 10, baseY: 10 });
  // The card and the chips: 27 rows again.
  s.layout(27);
  s.fit();
  s.runFrame();
  expect(s.view()).toEqual({ rows: 27, viewportY: 12, baseY: 12 });
  // The answer: the chips go, 29 rows. Before the change the view stayed at
  // 9 against 12 from here on.
  s.layout(29, { viewMovesUp: 3 });
  s.fit();
  s.runFrame();
  expect(s.view()).toEqual({ rows: 29, viewportY: 12, baseY: 12 });
});

test("app.js: the browser's move arriving after the fit, in the next frame, is undone too", () => {
  const s = loadPage({ rows: 27, scrollback: 10 });
  s.layout(29);
  s.fit();
  // The scroll event of the browser's move comes before the next frame's
  // callbacks.
  s.state.terminal.buffer.active.viewportY = 7;
  [...s.scrollListeners].forEach((fn) => fn());
  s.runFrame();
  expect(s.view()).toEqual({ rows: 29, viewportY: 10, baseY: 10 });
});

test("app.js: a view the person scrolled up stays where it is when the layout changes the size", () => {
  const s = loadPage({ rows: 27, scrollback: 10 });
  s.personScrollsTo(5);
  expect(s.state.viewFollow?.following ?? false).toBe(false);
  s.layout(29, { viewMovesUp: 3 });
  s.fit();
  s.runFrame();
  // Where xterm.js and the browser put it, as before this change: never
  // sent to the bottom.
  expect(s.view()).toEqual({ rows: 29, viewportY: 2, baseY: 10 });
  // Back down to the newest line by the person: following again.
  s.personScrollsTo(10);
  s.layout(27);
  s.fit();
  s.layout(29, { viewMovesUp: 3 });
  s.fit();
  s.runFrame();
  expect(s.view()).toEqual({ rows: 29, viewportY: 12, baseY: 12 });
});

test("app.js: a closed terminal stops listening and drops its pending frame", () => {
  const s = loadPage();
  s.layout(29);
  s.fit();
  expect(s.scrollListeners.size).toBe(1);
  s.state.viewFollow.cleanup();
  expect(s.scrollListeners.size).toBe(0);
  expect(s.frames.filter(Boolean).length).toBe(0);
});

test("app.js: every new terminal keeps its view-follow record and closing a terminal cleans it up", () => {
  const opened = APP_TEXT.match(/terminal\.open\(element\);\n\s+const viewFollow = this\.trackViewFollowing\(terminal, element\);/g) || [];
  const opens = APP_TEXT.match(/terminal\.open\(element\);/g) || [];
  expect(opened.length).toBe(opens.length);
  expect((APP_TEXT.match(/\n\s+viewFollow,\n/g) || []).length).toBe(opens.length);
  expect(APP_TEXT.includes("t.viewFollow?.cleanup?.();")).toBe(true);
  // index.html loads the decisions before app.js.
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const follow = html.indexOf('src="/view-follow.js');
  expect(follow).toBeGreaterThan(-1);
  expect(follow).toBeLessThan(html.indexOf('src="/app.js'));
});
