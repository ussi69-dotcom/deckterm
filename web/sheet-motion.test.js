import { describe, expect, test } from "bun:test";
import {
  SHEET_LEAVE_END_MARGIN_MS,
  SHEET_LEAVE_MAX_MS,
  leaveDurationMs,
  planSheetMotion,
  sheetEnter,
  sheetLeave,
} from "./sheet-motion.js";

// Look slice 15: a phone sheet slides away on close, and while it leaves it
// takes no tap or key (inert at once) and always ends on a timer.

describe("planSheetMotion", () => {
  test("open: a closed sheet enters", () => {
    expect(planSheetMotion("closed", "open")).toEqual({ state: "open", action: "enter" });
    expect(planSheetMotion("open", "open")).toEqual({ state: "open", action: "none" });
  });

  test("close: an open sheet leaves for its animation's length plus two frames", () => {
    expect(planSheetMotion("open", "close", { leaveMs: 160 })).toEqual({
      state: "leaving",
      action: "leave",
      ms: 160 + SHEET_LEAVE_END_MARGIN_MS,
    });
  });

  test("open during close cancels the leave and shows the sheet open", () => {
    expect(planSheetMotion("leaving", "open")).toEqual({ state: "open", action: "cancel-leave" });
    // The timer of the cancelled leave fires later and changes nothing.
    expect(planSheetMotion("open", "leave-end")).toEqual({ state: "open", action: "none" });
    expect(planSheetMotion("closed", "leave-end")).toEqual({ state: "closed", action: "none" });
  });

  test("close twice keeps the one leave", () => {
    expect(planSheetMotion("leaving", "close", { leaveMs: 160 })).toEqual({ state: "leaving", action: "none" });
    expect(planSheetMotion("closed", "close", { leaveMs: 160 })).toEqual({ state: "closed", action: "none" });
  });

  test("close while the page is hidden, with reduced motion, or with no leave animation hides at once", () => {
    const now = { state: "closed", action: "hide-now" };
    expect(planSheetMotion("open", "close", { leaveMs: 160, documentHidden: true })).toEqual(now);
    expect(planSheetMotion("open", "close", { leaveMs: 160, reducedMotion: true })).toEqual(now);
    expect(planSheetMotion("open", "close", { leaveMs: 0 })).toEqual(now);
    expect(planSheetMotion("open", "close", { leaveMs: Number.NaN })).toEqual(now);
  });

  test("the leave timer ends a leave, and a leave is never longer than the cap", () => {
    expect(planSheetMotion("leaving", "leave-end")).toEqual({ state: "closed", action: "finish-leave" });
    expect(planSheetMotion("open", "close", { leaveMs: 60_000 }).ms).toBe(
      SHEET_LEAVE_MAX_MS + SHEET_LEAVE_END_MARGIN_MS,
    );
  });
});

describe("leaveDurationMs", () => {
  test("no animation is no leave", () => {
    expect(leaveDurationMs({ animationName: "none", animationDuration: "0.16s", animationDelay: "0s" })).toBe(0);
    expect(leaveDurationMs(null)).toBe(0);
  });

  test("reads seconds or milliseconds, adds the delay, takes the longest", () => {
    expect(leaveDurationMs({ animationName: "sheet-out", animationDuration: "0.16s", animationDelay: "0s" })).toBe(160);
    expect(leaveDurationMs({ animationName: "sheet-out", animationDuration: "240ms", animationDelay: "0s" })).toBe(240);
    expect(
      leaveDurationMs({ animationName: "sheet-out, scrim-out", animationDuration: "0.1s, 0.16s", animationDelay: "0.05s" }),
    ).toBe(210);
  });
});

// A stand-in for a sheet element: classes, attributes and its document.
function fakeSheet({ hidden = false } = {}) {
  const classes = new Set(["hidden"]);
  const attrs = new Map();
  return {
    ownerDocument: { hidden },
    classList: {
      add: (name) => classes.add(name),
      remove: (name) => classes.delete(name),
      contains: (name) => classes.has(name),
    },
    setAttribute: (name, value) => attrs.set(name, String(value)),
    removeAttribute: (name) => attrs.delete(name),
    hasAttribute: (name) => attrs.has(name),
  };
}

// The stylesheet's answer: a 30 ms leave animation while the sheet carries
// is-leaving (none without it, as on a desktop).
function fakeWindow({ reduce = false, leave = "0.03s" } = {}) {
  return {
    matchMedia: () => ({ matches: reduce }),
    getComputedStyle: (el) =>
      el.classList.contains("is-leaving") && leave
        ? { animationName: "sheet-out", animationDuration: leave, animationDelay: "0s" }
        : { animationName: "none", animationDuration: "0s", animationDelay: "0s" },
  };
}

const wait = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

describe("sheetLeave and sheetEnter", () => {
  test("a leaving sheet is inert at once and the leave ends on its timer, with no animation event", async () => {
    const sheet = fakeSheet();
    expect(sheetLeave(sheet, { win: fakeWindow() })).toBe("leave");
    expect(sheet.hasAttribute("inert")).toBe(true);
    expect(sheet.classList.contains("is-leaving")).toBe(true);
    // Nobody dispatches animationend here: the timer alone ends it.
    await wait(30 + SHEET_LEAVE_END_MARGIN_MS + 40);
    expect(sheet.hasAttribute("inert")).toBe(false);
    expect(sheet.classList.contains("is-leaving")).toBe(false);
    expect(sheet.classList.contains("hidden")).toBe(true);
  });

  test("opening it again during the leave cancels the leave; the old timer changes nothing", async () => {
    const sheet = fakeSheet();
    sheetLeave(sheet, { win: fakeWindow() });
    sheet.classList.remove("hidden");
    expect(sheetEnter(sheet, { wasHidden: true })).toBe("cancel-leave");
    expect(sheet.hasAttribute("inert")).toBe(false);
    expect(sheet.classList.contains("is-leaving")).toBe(false);
    expect(sheet.hasAttribute("data-sheet-resumed")).toBe(true);
    await wait(30 + SHEET_LEAVE_END_MARGIN_MS + 40);
    expect(sheet.classList.contains("hidden")).toBe(false);
    expect(sheet.hasAttribute("inert")).toBe(false);
    // Its next close leaves normally again.
    sheet.classList.add("hidden");
    expect(sheetLeave(sheet, { win: fakeWindow() })).toBe("leave");
    expect(sheet.hasAttribute("data-sheet-resumed")).toBe(false);
  });

  test("closing twice keeps one leave", () => {
    const sheet = fakeSheet();
    expect(sheetLeave(sheet, { win: fakeWindow() })).toBe("leave");
    const timer = sheet._sheetLeaveTimer;
    expect(sheetLeave(sheet, { win: fakeWindow() })).toBe("none");
    expect(sheet._sheetLeaveTimer).toBe(timer);
    clearTimeout(timer);
  });

  test("reduced motion, a hidden page or no leave animation: gone at once, never inert", () => {
    for (const [label, sheet, win] of [
      ["reduced motion", fakeSheet(), fakeWindow({ reduce: true })],
      ["hidden page", fakeSheet({ hidden: true }), fakeWindow()],
      ["no leave animation (desktop)", fakeSheet(), fakeWindow({ leave: null })],
    ]) {
      expect({ label, action: sheetLeave(sheet, { win }) }).toEqual({ label, action: "hide-now" });
      expect({ label, inert: sheet.hasAttribute("inert"), leaving: sheet.classList.contains("is-leaving") }).toEqual({
        label,
        inert: false,
        leaving: false,
      });
    }
  });

  test("a sheet that was not open does not leave", () => {
    const sheet = fakeSheet();
    expect(sheetLeave(sheet, { win: fakeWindow(), wasOpen: false })).toBe("none");
    expect(sheet.classList.contains("is-leaving")).toBe(false);
  });
});

import { readFileSync } from "node:fs";

describe("app.js wires the four phone sheets of design 5.2 \"Phone request\"", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const body = (start, end) => app.slice(app.indexOf(start), app.indexOf(end, app.indexOf(start)));

  test("each close adds hidden first, then leaves; each open cancels a leave", () => {
    for (const [name, close] of [
      ["tools", body("  closeToolsSheet({ restoreFocus = false } = {}) {", "  toggleToolsSheet() {")],
      ["sessions", body("  closeSessionsPanel({ restoreFocus = true } = {}) {", "  updateSessionsAvailableBadge(")],
      ["settings", body("  closeSettingsSheet() {", "  setSetupStatus(")],
    ]) {
      const hidden = close.indexOf('classList.add("hidden")');
      const leave = close.indexOf("SheetMotion?.sheetLeave(");
      expect({ name, hidden: hidden > -1, leaveAfterHidden: leave > hidden }).toEqual({ name, hidden: true, leaveAfterHidden: true });
    }
    for (const [name, open] of [
      ["tools", body("  openToolsSheet({ preserveLayoutEditor = false } = {}) {", "  // restoreFocus: the user dismissed")],
      ["sessions", body("  async openSessionsPanel() {", "  focusSessionsWindowAfterRender(")],
      ["settings", body("  openSettingsSheet() {", "  closeSettingsSheet() {")],
      ["compose", body("  openComposeSheet() {", "  sendComposedText(")],
    ]) {
      expect({ name, enters: open.includes("SheetMotion?.sheetEnter(") }).toEqual({ name, enters: true });
    }
    // The compose sheet leaves from its close callback (web/compose-sheet.js is unchanged).
    expect(body("  openComposeSheet() {", "  sendComposedText(")).toContain("SheetMotion?.sheetLeave(root, {");
  });

  test("Settings never hands focus back to a control inside a sheet that is still leaving", () => {
    expect(body("  async closeSettings(", "  focusSettingsReturnTarget() {")).toContain('!returnFocus.closest("[inert]")');
  });

  test("nothing in the page waits for an animation or transition event", () => {
    for (const name of ["sheet-motion.js", "toast-service.js", "app.js"]) {
      // Code only: the comments explain why no such event is used.
      const src = readFileSync(new URL("./" + name, import.meta.url), "utf8")
        .replace(/\/\*[\s\S]*?\*\//g, "")
        .replace(/^\s*\/\/.*$/gm, "");
      expect({ name, waits: /animationend|transitionend|\.finished\b/.test(src) }).toEqual({ name, waits: false });
    }
  });
});

// Look slice 16: the page's root element carries the class "still" while the
// system asks for reduced motion (web/reduced-motion.js); the sheet reads it.
describe("with the class still on the root element", () => {
  const pageSheet = (still) => {
    const sheet = fakeSheet();
    const classes = new Set(still ? ["still"] : []);
    sheet.ownerDocument = { hidden: false, documentElement: { classList: { contains: (n) => classes.has(n) } } };
    return sheet;
  };

  test("a closed sheet is hidden at once: never is-leaving, never inert", () => {
    // The window itself says nothing about reduced motion: the class decides.
    const sheet = pageSheet(true);
    expect(sheetLeave(sheet, { win: fakeWindow({ reduce: false }) })).toBe("hide-now");
    expect(sheet.classList.contains("is-leaving")).toBe(false);
    expect(sheet.hasAttribute("inert")).toBe(false);
  });

  test("without the class it leaves as before, whatever the window says", () => {
    const sheet = pageSheet(false);
    expect(sheetLeave(sheet, { win: fakeWindow({ reduce: true }) })).toBe("leave");
    clearTimeout(sheet._sheetLeaveTimer);
  });
});
