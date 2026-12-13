import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  TOAST_ACTION_MIN_TIMEOUT_MS,
  TOAST_DEFAULT_TIMEOUT_MS,
  TOAST_MAX_ACTIONS,
  TOAST_MAX_VISIBLE,
  createToastTimer,
  normalizeToast,
  planToastStack,
  shouldDropRepeatedNotice,
} from "./toast-service.js";

const noop = () => {};

describe("normalizeToast", () => {
  test("needs a title or a body", () => {
    expect(normalizeToast({})).toBeNull();
    expect(normalizeToast({ title: "   " })).toBeNull();
    expect(normalizeToast(null)).toBeNull();
    // A body alone is promoted to the title.
    const promoted = normalizeToast({ body: "Only a body" });
    expect(promoted.title).toBe("Only a body");
    expect(promoted.body).toBe("");
  });

  test("unknown kinds fall back to info", () => {
    expect(normalizeToast({ title: "x", kind: "pending" }).kind).toBe("info");
    for (const kind of ["info", "success", "warning", "error"]) {
      expect(normalizeToast({ title: "x", kind }).kind).toBe(kind);
    }
  });

  test("keeps at most two valid actions", () => {
    const toast = normalizeToast({
      title: "x",
      actions: [
        { label: "Undo", run: noop },
        { label: "", run: noop },
        { label: "Broken" },
        { label: "Open", run: noop, dismiss: false },
        { label: "Third", run: noop },
      ],
    });
    expect(TOAST_MAX_ACTIONS).toBe(2);
    expect(toast.actions.map((action) => action.label)).toEqual([
      "Undo",
      "Open",
    ]);
    expect(toast.actions[0].dismiss).toBe(true);
    expect(toast.actions[1].dismiss).toBe(false);
  });

  test("timeouts: kind default, raised with actions, explicit, or sticky", () => {
    expect(normalizeToast({ title: "x", kind: "success" }).timeoutMs).toBe(
      TOAST_DEFAULT_TIMEOUT_MS.success,
    );
    expect(
      normalizeToast({
        title: "x",
        kind: "success",
        actions: [{ label: "Undo", run: noop }],
      }).timeoutMs,
    ).toBe(TOAST_ACTION_MIN_TIMEOUT_MS);
    expect(normalizeToast({ title: "x", timeoutMs: 1234 }).timeoutMs).toBe(
      1234,
    );
    expect(normalizeToast({ title: "x", timeoutMs: null }).timeoutMs).toBe(
      null,
    );
    expect(normalizeToast({ title: "x", timeoutMs: 0 }).timeoutMs).toBe(null);
  });

  test("clips long text and trims keys", () => {
    const toast = normalizeToast({
      title: "t".repeat(500),
      body: "b".repeat(2000),
      key: "  clipboard  ",
    });
    expect(Array.from(toast.title).length).toBe(200);
    expect(toast.title.endsWith("…")).toBe(true);
    expect(Array.from(toast.body).length).toBe(600);
    expect(toast.key).toBe("clipboard");
    expect(normalizeToast({ title: "x", key: "  " }).key).toBeNull();
  });

  test("dismissible unless explicitly disabled; keeps an element id", () => {
    expect(normalizeToast({ title: "x" }).dismissible).toBe(true);
    expect(normalizeToast({ title: "x", dismissible: false }).dismissible).toBe(
      false,
    );
    expect(
      normalizeToast({ title: "x", id: "session-close-toast" }).elementId,
    ).toBe("session-close-toast");
  });
});

describe("planToastStack", () => {
  const toast = (name, { key = null, actions = [] } = {}) => ({
    name,
    key,
    actions,
  });
  const names = (entries) => entries.map((entry) => entry.name);

  test("appends below the limit", () => {
    const plan = planToastStack([toast("a")], toast("b"));
    expect(names(plan.entries)).toEqual(["a", "b"]);
    expect(plan.replaced).toBeNull();
    expect(plan.evicted).toEqual([]);
  });

  test("the same key replaces in place instead of stacking", () => {
    const first = toast("a", { key: "clipboard" });
    const plan = planToastStack(
      [first, toast("b")],
      toast("a2", { key: "clipboard" }),
    );
    expect(names(plan.entries)).toEqual(["a2", "b"]);
    expect(plan.replaced).toBe(first);
  });

  test("shows at most three: the oldest toast without actions goes first", () => {
    expect(TOAST_MAX_VISIBLE).toBe(3);
    const undo = toast("undo", { actions: [{ label: "Undo" }] });
    const plan = planToastStack(
      [undo, toast("copied"), toast("saved")],
      toast("new"),
    );
    expect(names(plan.entries)).toEqual(["undo", "saved", "new"]);
    expect(names(plan.evicted)).toEqual(["copied"]);
  });

  test("when every older toast has actions, the oldest goes", () => {
    const withAction = (name) => toast(name, { actions: [{ label: "Open" }] });
    const plan = planToastStack(
      [withAction("a"), withAction("b"), withAction("c")],
      toast("d"),
    );
    expect(names(plan.entries)).toEqual(["b", "c", "d"]);
    expect(names(plan.evicted)).toEqual(["a"]);
  });

  test("does not mutate the input list", () => {
    const entries = [toast("a"), toast("b"), toast("c")];
    planToastStack(entries, toast("d"));
    expect(names(entries)).toEqual(["a", "b", "c"]);
  });
});

describe("createToastTimer", () => {
  function makeClock() {
    const clock = { now: 0, timers: [] };
    clock.fn = () => clock.now;
    clock.setTimer = (fn, ms) => {
      const timer = { fn, at: clock.now + ms, cleared: false };
      clock.timers.push(timer);
      return timer;
    };
    clock.clearTimer = (timer) => {
      timer.cleared = true;
    };
    clock.advance = (ms) => {
      clock.now += ms;
      for (const timer of [...clock.timers]) {
        if (!timer.cleared && !timer.fired && timer.at <= clock.now) {
          timer.fired = true;
          timer.fn();
        }
      }
    };
    return clock;
  }

  const makeTimer = (clock, durationMs, onExpire) =>
    createToastTimer({
      durationMs,
      onExpire,
      now: clock.fn,
      setTimer: clock.setTimer,
      clearTimer: clock.clearTimer,
    });

  test("expires after its duration", () => {
    const clock = makeClock();
    let expired = 0;
    const timer = makeTimer(clock, 1000, () => expired++);
    clock.advance(999);
    expect(expired).toBe(0);
    clock.advance(1);
    expect(expired).toBe(1);
    expect(timer.isDone()).toBe(true);
  });

  test("hover pauses the countdown and resume continues from the remainder", () => {
    const clock = makeClock();
    let expired = 0;
    const timer = makeTimer(clock, 1000, () => expired++);
    clock.advance(400);
    timer.pause("hover");
    expect(timer.isPaused()).toBe(true);
    expect(timer.remainingMs()).toBe(600);
    clock.advance(5000);
    expect(expired).toBe(0);
    timer.resume("hover");
    clock.advance(599);
    expect(expired).toBe(0);
    clock.advance(1);
    expect(expired).toBe(1);
  });

  test("stays paused until every reason is released", () => {
    const clock = makeClock();
    let expired = 0;
    const timer = makeTimer(clock, 1000, () => expired++);
    timer.pause("hover");
    timer.pause("focus");
    timer.resume("hover");
    clock.advance(2000);
    expect(expired).toBe(0);
    expect(timer.isPaused()).toBe(true);
    timer.resume("focus");
    clock.advance(1000);
    expect(expired).toBe(1);
  });

  test("cancel stops it for good", () => {
    const clock = makeClock();
    let expired = 0;
    const timer = makeTimer(clock, 1000, () => expired++);
    timer.cancel();
    timer.resume("hover");
    clock.advance(5000);
    expect(expired).toBe(0);
  });
});

describe("shouldDropRepeatedNotice", () => {
  const base = { now: 10_000, lastShownAt: 9_000, cooldownMs: 2000 };

  test("drops a success notice that follows another within the cooldown", () => {
    expect(shouldDropRepeatedNotice({ ...base, type: "success" })).toBe(true);
    expect(
      shouldDropRepeatedNotice({ ...base, type: "success", lastShownAt: 7_000 }),
    ).toBe(false);
  });

  test("never drops other kinds of notice", () => {
    expect(shouldDropRepeatedNotice({ ...base, type: "error" })).toBe(false);
    expect(shouldDropRepeatedNotice({ ...base, type: "info" })).toBe(false);
  });

  test("never drops a notice that replaces one that stays until closed", () => {
    // "Uploading image…" stays until the result replaces it; dropping the
    // result left it on screen for good.
    expect(
      shouldDropRepeatedNotice({ ...base, type: "success", replacesSticky: true }),
    ).toBe(false);
  });

  test("the clipboard notices use the rule and remember a notice that stays", () => {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    expect(app).toContain("window.ToastService?.shouldDropRepeatedNotice?.({");
    expect(app).toContain("this.stickyToastShown = timeoutMs === null;");
  });
});

// --- Look slice 15: a toast leaves across 10 px and its neighbours move -----
import { planToastLeave, planToastMoves, longestTransitionMs } from "./toast-service.js";

describe("the leave sequence (look slice 15)", () => {
  test("a dismissed or timed-out toast stays for its leave, then goes", () => {
    // The stylesheet's leave is 100 ms (--dur-quick); one frame is added.
    for (const reason of ["dismiss", "timeout", "action", "programmatic"]) {
      expect({ reason, wait: planToastLeave({ reason, leaveMs: 100 }) }).toEqual({ reason, wait: 116 });
    }
  });

  test("an evicted toast, reduced motion, a hidden page or no leave: gone at once", () => {
    expect(planToastLeave({ reason: "evicted", leaveMs: 100 })).toBe(0);
    expect(planToastLeave({ reason: "dismiss", leaveMs: 100, reducedMotion: true })).toBe(0);
    expect(planToastLeave({ reason: "timeout", leaveMs: 100, documentHidden: true })).toBe(0);
    expect(planToastLeave({ reason: "dismiss", leaveMs: 0 })).toBe(0);
    expect(planToastLeave({ reason: "dismiss", leaveMs: Number.NaN })).toBe(0);
  });

  test("a leave never holds a toast longer than a second", () => {
    expect(planToastLeave({ reason: "dismiss", leaveMs: 60_000 })).toBe(1016);
  });

  test("the leave's length is read from the toast's transition", () => {
    expect(longestTransitionMs({ transitionDuration: "0.1s, 0.1s", transitionDelay: "0s, 0s" })).toBe(100);
    expect(longestTransitionMs({ transitionDuration: "160ms", transitionDelay: "20ms" })).toBe(180);
    expect(longestTransitionMs({ transitionDuration: "0s", transitionDelay: "0s" })).toBe(0);
    expect(longestTransitionMs(null)).toBe(0);
  });
});

describe("neighbours move to their new places (look slice 15)", () => {
  test("the toasts that shifted start from their old place; new and gone ones do not move", () => {
    const before = new Map([
      ["1", 700],
      ["2", 772],
      ["3", 844],
    ]);
    // Toast 2 left: 3 moved up by 72 px; 1 stayed.
    const after = new Map([
      ["1", 700],
      ["3", 772],
    ]);
    expect(planToastMoves(before, after)).toEqual([{ id: "3", dy: 72 }]);
    // A new toast 4 at the bottom pushed 1 and 3 up by 80 px; 4 enters by itself.
    const added = new Map([
      ["1", 620],
      ["3", 692],
      ["4", 772],
    ]);
    expect(planToastMoves(after, added)).toEqual([
      { id: "1", dy: 80 },
      { id: "3", dy: 80 },
    ]);
  });

  test("no change, or less than a pixel, moves nothing", () => {
    const same = new Map([["1", 700]]);
    expect(planToastMoves(same, new Map([["1", 700.4]]))).toEqual([]);
    expect(planToastMoves(null, same)).toEqual([]);
  });

  test("the service measures, edits and then moves; it removes a leaving toast only on its timer", () => {
    const src = readFileSync(new URL("./toast-service.js", import.meta.url), "utf8");
    expect(src).not.toMatch(/transitionend|animationend|getAnimations/);
    const show = src.slice(src.indexOf("  show(options) {"), src.indexOf("  /** Dismiss by key"));
    expect(show.indexOf("const before = this.measureStack();")).toBeLessThan(show.indexOf("region.appendChild(entry.el);"));
    expect(show.indexOf("this.moveNeighbours(before);")).toBeGreaterThan(show.indexOf('this.remove(evicted, "evicted")'));
    const remove = src.slice(src.indexOf("  remove(entry, reason) {"), src.indexOf("  notifyClose(entry, reason) {"));
    expect(remove).toContain("planToastLeave({");
    expect(remove).toContain("setTimeout(");
  });
});

test("a leaving toast is inert from the moment it starts to leave, so its action cannot run twice", () => {
  const src = readFileSync(new URL("./toast-service.js", import.meta.url), "utf8");
  const remove = src.slice(src.indexOf("  remove(entry, reason) {"), src.indexOf("  notifyClose(entry, reason) {"));
  expect(remove.indexOf('el.setAttribute("inert", "")')).toBeGreaterThan(-1);
  expect(remove.indexOf('el.setAttribute("inert", "")')).toBeLessThan(remove.indexOf("setTimeout("));
  // A node a same-key replace reuses is never inert.
  const render = src.slice(src.indexOf("  render(entry) {"), src.indexOf("  reducedMotion() {"));
  expect(render).toContain('el.removeAttribute("inert")');
});

// Look slice 16: with reduced motion the root element carries the class
// "still" (web/reduced-motion.js), and the service reads that class.
describe("with the class still on the root element", () => {
  const { ToastService } = require("./toast-service.js");
  // A toast element that is still on screen, and a page whose stylesheet
  // gives a leaving toast a 100 ms transition.
  const fakeToast = () => {
    const classes = new Set(["toast"]);
    const attrs = new Map();
    return {
      removed: false,
      classList: { add: (n) => classes.add(n), remove: (n) => classes.delete(n), contains: (n) => classes.has(n) },
      setAttribute: (n, v) => attrs.set(n, String(v)),
      removeAttribute: (n) => attrs.delete(n),
      hasAttribute: (n) => attrs.has(n),
      remove() {
        this.removed = true;
      },
    };
  };
  const page = (still) => {
    const classes = new Set(still ? ["still"] : []);
    return {
      hidden: false,
      documentElement: { classList: { contains: (n) => classes.has(n) } },
      addEventListener: () => {},
    };
  };
  const win = {
    getComputedStyle: () => ({ transitionProperty: "opacity, transform", transitionDuration: "0.1s, 0.1s", transitionDelay: "0s" }),
  };
  const dismissed = (still) => {
    const service = new ToastService({ document: page(still), window: win });
    const el = fakeToast();
    const entry = { id: 1, el, timer: null };
    el._toastEntry = entry;
    service.remove(entry, "dismiss");
    return { service, el };
  };

  test("a dismissed toast is removed at once, and its neighbours do not glide", () => {
    const { service, el } = dismissed(true);
    expect(el.removed).toBe(true);
    expect(el.hasAttribute("inert")).toBe(false);
    // The neighbours: nothing is measured or moved.
    let measured = false;
    service.measureStack = () => {
      measured = true;
      return new Map([["2", 40]]);
    };
    service.moveNeighbours(new Map([["2", 0]]));
    expect(measured).toBe(false);
  });

  test("without the class the same toast leaves for its transition's length", () => {
    const { el } = dismissed(false);
    expect(el.removed).toBe(false);
    expect(el.hasAttribute("inert")).toBe(true);
  });
});
