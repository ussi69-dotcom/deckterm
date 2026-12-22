import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import FeatureGuide from "./feature-guide";
import PaletteProviders from "./palette-providers";
import {
  CHIP_STEPS_BY_TIER,
  createChipLinks,
  createHostMonitorStrip,
  createSummaryPoll,
  pickChipStep,
} from "./host-monitor";

const GIB = 1024 * 1024 * 1024;

const answer = (overrides = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  atMs: 1_000_000,
  intervalMs: 5000,
  stale: false,
  error: null,
  gpus: [100, 0, 0, null].map((utilPercent, index) => ({
    index,
    name: "Example GPU 48GB",
    utilPercent,
    memoryUsedBytes: 12 * GIB,
    memoryTotalBytes: 48 * GIB,
    powerW: 100,
    powerLimitW: 600,
    tempC: 50 + index,
    tempLimitC: 90,
  })),
  totals: {
    count: 4,
    utilPercent: 33,
    busyCount: 1,
    memoryUsedBytes: 48 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 400,
    powerLimitW: 2400,
    hottestC: 53,
    hottestIndex: 3,
  },
  ...overrides,
});

const ok = (body) => ({ ok: true, status: 200, json: async () => body });
const refused = (status) => ({ ok: false, status, json: async () => ({}) });
const settle = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

// One pending timer at a time, fired by hand; replies are taken in order and
// the last one repeats. A reply may be an Error or a promise.
function harness(replies) {
  const state = { hidden: false, timer: null, delays: [], requests: 0, updates: [], ended: 0 };
  let nextId = 0;
  const options = {
    fetchSummary: async () => {
      const reply = replies[Math.min(state.requests, replies.length - 1)];
      state.requests += 1;
      if (reply instanceof Error) throw reply;
      return reply;
    },
    setTimer: (fn, ms) => {
      nextId += 1;
      state.timer = { id: nextId, fn };
      state.delays.push(ms);
      return nextId;
    },
    clearTimer: (id) => {
      if (state.timer?.id === id) state.timer = null;
    },
    isHidden: () => state.hidden,
  };
  const tick = async () => {
    const due = state.timer;
    state.timer = null;
    due?.fn();
    await settle();
  };
  return { state, options, tick };
}

function pollHarness(replies) {
  const h = harness(replies);
  const poll = createSummaryPoll({
    ...h.options,
    onUpdate: (summary, missed) => h.state.updates.push([summary?.provider ?? null, missed]),
    onEnd: () => {
      h.state.ended += 1;
    },
  });
  return { ...h, poll };
}

describe("asking the server", () => {
  test("asks at once and then every 10 s", async () => {
    const { state, poll, tick } = pollHarness([ok(answer())]);
    poll.start();
    await settle();
    expect(state.requests).toBe(1);
    await tick();
    await tick();
    expect(state.requests).toBe(3);
    expect(new Set(state.delays)).toEqual(new Set([10000]));
    // A second start changes nothing.
    poll.start();
    await settle();
    expect(state.requests).toBe(3);
  });

  test("a hidden page asks nothing, and once when it is visible again", async () => {
    const { state, poll, tick } = pollHarness([ok(answer())]);
    state.hidden = true;
    poll.start();
    await tick();
    await tick();
    poll.refresh();
    await settle();
    expect(state.requests).toBe(0);
    state.hidden = false;
    poll.refresh();
    await settle();
    expect(state.requests).toBe(1);
  });

  test("requests never overlap", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, poll, tick } = pollHarness([slow, ok(answer())]);
    poll.start();
    await tick();
    poll.refresh();
    await settle();
    expect(state.requests).toBe(1);
    release(ok(answer()));
    await settle();
    await tick();
    expect(state.requests).toBe(2);
  });

  test("stop ends the timer and drops an answer that is still on its way", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, poll } = pollHarness([slow, ok(answer())]);
    poll.start();
    await settle();
    poll.stop();
    expect(state.timer).toBeNull();
    release(ok(answer()));
    await settle();
    expect(state.updates).toEqual([]);
    poll.refresh();
    await settle();
    expect(state.requests).toBe(1);
    // Unlike a refusal, a stop is not for good.
    poll.start();
    await settle();
    expect(state.requests).toBe(2);
    expect(state.updates.length).toBe(1);
  });
});

describe("when the server says no", () => {
  for (const [name, reply] of [
    ["HTTP 403", refused(403)],
    ["HTTP 401", refused(401)],
    ['provider "none"', ok(answer({ provider: "none", gpus: [] }))],
    ["enabled: false", ok({ enabled: false })],
  ]) {
    test(name + " ends the polling for good", async () => {
      const { state, poll, tick } = pollHarness([reply, ok(answer())]);
      poll.start();
      await settle();
      expect(state.ended).toBe(1);
      expect(state.timer).toBeNull();
      await tick();
      poll.refresh();
      poll.start();
      await settle();
      expect(state.requests).toBe(1);
      expect(state.updates).toEqual([]);
    });
  }
});

describe("when nobody answers", () => {
  test("the last answer stays, and each missed poll is counted until one succeeds", async () => {
    const broken = {
      ok: true,
      status: 200,
      json: async () => {
        throw new Error("not JSON");
      },
    };
    const { state, poll, tick } = pollHarness([
      ok(answer()),
      new Error("offline"),
      refused(502),
      broken,
      ok(null),
      ok(answer()),
    ]);
    poll.start();
    await settle();
    for (let i = 0; i < 5; i += 1) await tick();
    expect(state.updates).toEqual([
      ["nvidia-smi", 0],
      ["nvidia-smi", 1],
      ["nvidia-smi", 2],
      ["nvidia-smi", 3],
      ["nvidia-smi", 4],
      ["nvidia-smi", 0],
    ]);
    expect(state.ended).toBe(0);
  });
});

// Just enough of a page for the strip: elements with children, classes,
// attributes, a style and listeners.
class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.style = {};
    this.listeners = {};
    this.className = "";
    this.text = "";
    this.title = "";
    this.hidden = false;
    this.classList = {
      contains: (name) => this.className.split(" ").includes(name),
      toggle: (name, on) => {
        const names = this.className.split(" ").filter((n) => n && n !== name);
        if (on) names.push(name);
        this.className = names.join(" ");
      },
    };
  }
  get textContent() {
    return this.children.length ? this.children.map((child) => child.textContent).join("") : this.text;
  }
  set textContent(value) {
    this.text = value;
  }
  append(...nodes) {
    this.children.push(...nodes);
  }
  replaceChildren(...nodes) {
    this.children = nodes;
  }
  setAttribute(name, value) {
    this.attributes[name] = value;
  }
  removeAttribute(name) {
    delete this.attributes[name];
  }
  addEventListener(type, fn) {
    this.listeners[type] = fn;
  }
  removeEventListener(type, fn) {
    if (this.listeners[type] === fn) delete this.listeners[type];
  }
  find(className) {
    return this.children.flatMap((child) => [
      ...(child.classList.contains(className) ? [child] : []),
      ...child.find(className),
    ]);
  }
}

function stripHarness(replies) {
  const h = harness(replies);
  const events = [];
  const doc = {
    createElement: (tag) => new FakeElement(tag, doc),
    dispatchEvent: (event) => events.push([event.type, event.detail]),
  };
  const root = doc.createElement("div");
  root.hidden = true;
  let changes = 0;
  const told = [];
  const strip = createHostMonitorStrip({
    ...h.options,
    root,
    onAvailable: (available) => told.push(available),
    onChange: () => {
      changes += 1;
    },
  });
  const buttons = () => root.find("host-gpu-figure");
  return { ...h, root, strip, events, buttons, told, changes: () => changes };
}

describe("the strip", () => {
  test("shows four figures as buttons, the busy one with a bar per card", async () => {
    const { root, strip, buttons, changes } = stripHarness([ok(answer())]);
    strip.start();
    expect(root.hidden).toBe(true);
    await settle();
    expect(root.hidden).toBe(false);
    expect(root.dataset.state).toBe("live");
    expect(changes()).toBe(1);
    expect(
      buttons().map((b) => [
        b.tagName,
        b.type,
        b.dataset.action,
        b.dataset.series,
        b.find("host-gpu-label")[0].textContent,
        b.find("host-gpu-value")[0].textContent,
      ]),
    ).toEqual([
      ["button", "button", "monitor", "gpus.util", "GPU", "33%"],
      ["button", "button", "monitor", "gpus.mem", "VRAM", "48/192G"],
      ["button", "button", "monitor", "gpus.temp", "TEMP", "53°C"],
      ["button", "button", "monitor", "gpus.power", "PWR", "400W"],
    ]);
    // The caption, then the bars, then the number.
    expect(buttons()[0].children.map((child) => child.className)).toEqual([
      "host-gpu-label",
      "host-gpu-bars",
      "host-gpu-value",
    ]);
    const bars = root.find("host-gpu-bar");
    expect(root.find("host-gpu-fill").map((fill) => fill.style.height)).toEqual(["100%", "0%", "0%", "0%"]);
    expect(bars.map((bar) => bar.classList.contains("unknown"))).toEqual([false, false, false, true]);
    expect(buttons()[0].attributes["aria-label"]).toBe(buttons()[0].title);
    // Each number has the room of its widest usual text.
    expect(root.find("host-gpu-value").map((value) => value.style.minWidth)).toEqual(["4ch", "8ch", "4ch", "5ch"]);
    expect(root.find("host-gpu-mark").every((mark) => mark.hidden)).toBe(true);
  });

  test("a new answer updates the same buttons; the page hears only of a changed width", async () => {
    const hot = answer({ totals: { ...answer().totals, utilPercent: 100, powerW: 1130, hottestC: 88, hottestIndex: 9 } });
    const { strip, buttons, tick, changes } = stripHarness([
      ok(answer()),
      ok(hot),
      ok({ ...hot, gpus: hot.gpus.slice(0, 2) }),
    ]);
    strip.start();
    await settle();
    const before = buttons();
    await tick();
    expect(buttons()).toEqual(before);
    expect(buttons()[0]).toBe(before[0]);
    expect(buttons()[2].classList.contains("warning")).toBe(true);
    expect(changes()).toBe(1);
    await tick();
    expect(changes()).toBe(2);
  });

  test("a click tells the page which history the figure belongs to", async () => {
    const { strip, buttons, events } = stripHarness([ok(answer())]);
    strip.start();
    await settle();
    buttons()[3].listeners.click();
    expect(events).toEqual([["deckterm:host-monitor-open", { series: "gpus.power" }]]);
  });

  test("a press keeps the keyboard in the terminal", async () => {
    const { strip, buttons } = stripHarness([ok(answer())]);
    strip.start();
    await settle();
    let prevented = 0;
    buttons()[0].listeners.mousedown({ preventDefault: () => (prevented += 1) });
    expect(prevented).toBe(1);
  });

  test("every state but live, and example data, are marked in words", async () => {
    const { root, strip, tick, changes } = stripHarness([
      ok(answer({ quiet: true, quietState: "on" })),
      ok(answer({ provider: "synthetic" })),
      ok(answer({ stale: true })),
      ok(answer({ quiet: true, quietState: "stopping" })),
      ok(answer({ quiet: true, quietState: "failed" })),
      ok(answer({ quiet: true, quietState: undefined })),
    ]);
    const marks = () =>
      root
        .find("host-gpu-mark")
        .filter((mark) => !mark.hidden)
        .map((mark) => mark.textContent);
    strip.start();
    await settle();
    expect([root.dataset.state, marks()]).toEqual(["paused", ["paused"]]);
    await tick();
    expect([root.dataset.state, marks()]).toEqual(["live", ["demo"]]);
    await tick();
    expect([root.dataset.state, marks()]).toEqual(["stale", ["stale"]]);
    await tick();
    expect([root.dataset.state, marks()]).toEqual(["pausing", ["pausing"]]);
    await tick();
    expect([root.dataset.state, marks()]).toEqual(["failed", ["cannot stop"]]);
    await tick();
    expect([root.dataset.state, marks()]).toEqual(["pausing", ["pausing"]]);
    // Each has another width.
    expect(changes()).toBe(6);
  });

  test("the example mark keeps its first letter when its word is hidden, and explains itself", async () => {
    const { root, strip } = stripHarness([ok(answer({ provider: "synthetic" }))]);
    strip.start();
    await settle();
    const demo = root.find("host-gpu-demo")[0];
    expect(demo.children.map((part) => [part.className, part.textContent])).toEqual([
      ["", "d"],
      ["host-gpu-demo-rest", "emo"],
    ]);
    expect(demo.title).toBe("These figures are example data, not real cards.");
  });

  test("before the first reading every card has an empty track, not a dotted one", async () => {
    const unread = answer({ atMs: null, totals: { count: 4 } });
    unread.gpus = unread.gpus.map((gpu) => ({
      ...gpu,
      utilPercent: null,
      memoryUsedBytes: null,
      powerW: null,
      tempC: null,
    }));
    const { root, strip } = stripHarness([ok(unread)]);
    strip.start();
    await settle();
    expect(root.hidden).toBe(false);
    expect(root.dataset.state).toBe("waiting");
    expect(root.find("host-gpu-value").map((value) => value.textContent)).toEqual(Array(4).fill("n/a"));
    const tracks = root.find("host-gpu-bar");
    expect(tracks.map((track) => track.classList.contains("unknown"))).toEqual(Array(4).fill(false));
    expect(root.find("host-gpu-fill").map((fill) => fill.style.height)).toEqual(Array(4).fill("0%"));
  });

  test("two missed polls change nothing, the third marks the last figures stale", async () => {
    const { root, strip, buttons, tick } = stripHarness([ok(answer()), new Error("offline")]);
    strip.start();
    await settle();
    await tick();
    await tick();
    expect(root.dataset.state).toBe("live");
    await tick();
    expect(root.dataset.state).toBe("stale");
    expect(root.hidden).toBe(false);
    expect(buttons()[0].find("host-gpu-value")[0].textContent).toBe("33%");
    expect(buttons()[0].title).toStartWith("The server did not answer the last 3 requests.");
  });

  test("the monitor switched off, a refusal, or an ended sign-in hides a group that was shown", async () => {
    for (const last of [ok({ enabled: false }), refused(403), refused(401)]) {
      const { root, strip, tick, changes, state } = stripHarness([ok(answer()), last]);
      strip.start();
      await settle();
      expect(root.hidden).toBe(false);
      await tick();
      expect(root.hidden).toBe(true);
      expect(changes()).toBe(2);
      expect(state.timer).toBeNull();
    }
  });

  test("a host without the monitor or without cards never shows or moves anything", async () => {
    for (const first of [ok({ enabled: false }), refused(403), new Error("offline"), ok(answer({ gpus: [] }))]) {
      const { root, strip, changes } = stripHarness([first]);
      strip.start();
      await settle();
      expect(root.hidden).toBe(true);
      expect(root.children).toEqual([]);
      expect(changes()).toBe(0);
    }
  });
});

describe("whether this person has the Monitor", () => {
  const start = async (replies) => {
    const h = stripHarness(replies);
    expect(h.strip.isAvailable()).toBe(false);
    h.strip.start();
    await settle();
    return h;
  };

  test("an answer makes it available, and the page hears of it once", async () => {
    const { strip, told, tick } = await start([ok(answer())]);
    expect(strip.isAvailable()).toBe(true);
    await tick();
    await tick();
    expect(told).toEqual([true]);
  });

  test("a host without cards still has it: the server's own figures", async () => {
    for (const first of [answer({ provider: "none", gpus: [] }), answer({ gpus: [] })]) {
      const { root, strip, told } = await start([ok(first)]);
      expect(root.hidden).toBe(true);
      expect(strip.isAvailable()).toBe(true);
      expect(told).toEqual([true]);
    }
  });

  test("a monitor that is off, a refusal or no answer at all never offers it", async () => {
    for (const first of [ok({ enabled: false }), refused(403), refused(401), new Error("offline"), refused(502)]) {
      const { strip, told, tick } = await start([first]);
      await tick();
      expect(strip.isAvailable()).toBe(false);
      expect(told).toEqual([]);
    }
  });

  test("a refusal takes it back, a missed poll does not", async () => {
    for (const last of [ok({ enabled: false }), refused(403), refused(401)]) {
      const { strip, told, tick } = await start([ok(answer()), new Error("offline"), last]);
      await tick();
      expect(strip.isAvailable()).toBe(true);
      await tick();
      expect(strip.isAvailable()).toBe(false);
      expect(told).toEqual([true, false]);
    }
  });
});

describe("the CPU and RAM chips as ways in", () => {
  function chipsHarness() {
    const events = [];
    const doc = {
      createElement: (tag) => new FakeElement(tag, doc),
      dispatchEvent: (event) => events.push([event.type, event.detail]),
    };
    const chips = ["host.cpu", "host.mem"].map((series) => ({ el: doc.createElement("span"), series }));
    return { events, chips, links: createChipLinks([...chips, { el: null, series: "host.load" }]) };
  }
  const press = (chip, type, event = {}) => {
    let prevented = false;
    chip.el.listeners[type]({ preventDefault: () => (prevented = true), ...event });
    return prevented;
  };

  test("plain chips until the Monitor is available, and again when it is not", () => {
    const { chips, links } = chipsHarness();
    const looks = () => chips.map(({ el }) => [el.attributes, Object.keys(el.listeners)]);
    links.setLinked(false);
    expect(looks()).toEqual([[{}, []], [{}, []]]);
    links.setLinked(true);
    links.setLinked(true);
    expect(chips.map(({ el }) => el.attributes)).toEqual([
      { role: "button", tabindex: "0" },
      { role: "button", tabindex: "0" },
    ]);
    links.setLinked(false);
    expect(looks()).toEqual([[{}, []], [{}, []]]);
  });

  test("a click, Enter and Space open the chip's own history", () => {
    const { events, chips, links } = chipsHarness();
    links.setLinked(true);
    press(chips[0], "click");
    expect(press(chips[1], "keydown", { key: "Enter" })).toBe(true);
    expect(press(chips[1], "keydown", { key: " " })).toBe(true);
    expect(press(chips[1], "keydown", { key: "Tab" })).toBe(false);
    // A key held down opens it once.
    press(chips[1], "keydown", { key: "Enter", repeat: true });
    expect(events).toEqual([
      ["deckterm:host-monitor-open", { series: "host.cpu" }],
      ["deckterm:host-monitor-open", { series: "host.mem" }],
      ["deckterm:host-monitor-open", { series: "host.mem" }],
    ]);
    // A press keeps the keyboard in the terminal, like the GPU figures.
    expect(press(chips[0], "mousedown")).toBe(true);
  });
});

describe("how the chips give way", () => {
  // Widths measured at a 1440 px window, with the "demo" mark.
  const TIGHT = { units: 866, values: 773, "busy-labels": 714, busy: 621 };
  const pick = (availableWidth, previousStep) =>
    pickChipStep({ availableWidth, widths: TIGHT, previousStep });

  test("the roomiest step that fits, and the last one when none does", () => {
    expect(pick(900)).toBe("units");
    expect(pick(779)).toBe("values");
    expect(pick(740)).toBe("busy-labels");
    expect(pick(700)).toBe("busy");
    expect(pick(100)).toBe("busy");
  });

  test("a step up needs a few pixels more, a step down none", () => {
    expect(pick(774, "busy-labels")).toBe("busy-labels");
    expect(pick(777, "busy-labels")).toBe("values");
    expect(pick(774, "values")).toBe("values");
    expect(pick(772, "values")).toBe("busy-labels");
  });

  test("without the GPU group there are no steps to pick from", () => {
    expect(pickChipStep({ availableWidth: 900, widths: undefined })).toBeNull();
  });

  // The toolbar picks a tier by its last step, so these widths must fall from
  // tier to tier; the load chips lose their labels in the tight tiers only.
  test("the roomy tiers keep every figure, the tightest only the busy share", () => {
    expect(CHIP_STEPS_BY_TIER).toEqual({
      normal: ["labels", "units"],
      compact: ["labels", "units"],
      tight: ["units", "values", "busy-labels", "busy"],
      "icon-only": ["busy-labels", "busy"],
    });
  });
});

describe("the page wires it", () => {
  const read = (name) => readFileSync(new URL("./" + name, import.meta.url), "utf8");
  const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");

  test("an empty hidden container inside the load chips, and both scripts before app.js", () => {
    const html = read("index.html");
    const chips = html.slice(html.indexOf('id="server-stats"'), html.indexOf("</header>"));
    expect(chips).toMatch(/<div\s+id="host-gpu-stats"[^>]*\shidden\s*><\/div>/);
    const at = (src) => html.indexOf('<script src="/' + src);
    expect(at("host-monitor-format.js")).toBeGreaterThan(-1);
    expect(at("host-monitor-format.js")).toBeLessThan(at("host-monitor.js"));
    expect(at("host-monitor.js")).toBeLessThan(at("app.js"));
    // display: flex would show a hidden container.
    expect(css).toContain(".host-gpu-stats[hidden] { display: none; }");
  });

  // The group is a child of #server-stats, whose width the toolbar's budget
  // measures at every density tier; a change only has to ask for a new pass.
  test("the group counts in the toolbar's width budget and shrinks with its tiers", () => {
    const app = read("app.js");
    const wire = app.slice(app.indexOf("function startHostMonitorStrip("));
    const body = wire.slice(0, wire.indexOf("\n}\n"));
    expect(body).toContain('fetch("/api/host/summary"');
    expect(body).toContain("scheduleDesktopToolbarDensitySync");
    expect(body).toContain("visibilitychange");
    expect(css).toContain(
      '.toolbar[data-tab-density="icon-only"] .host-gpu-figure:not([data-series="gpus.util"])',
    );
    const method = (start) => app.slice(app.indexOf(start), app.indexOf("\n  }\n", app.indexOf(start)));
    const measure = method("  measureDesktopActionWidthsByTier(root) {");
    expect(measure).toContain("CHIP_STEPS_BY_TIER");
    // Without the group no step is left behind, so the chips follow the tier.
    expect(measure).toContain("if (!chipSteps) delete toolbar.dataset.chips;");
    const sync = method("  syncDesktopToolbarDensity() {");
    expect(sync.indexOf("pickChipStep")).toBeGreaterThan(sync.indexOf("toolbar.dataset.tabDensity = density"));
  });

  test("one outline around the group, and a warning sign out of the flow", () => {
    expect(css).toMatch(/\.host-gpu-stats \{[^}]*border: 1px solid var\(--border\);/);
    expect(css).toMatch(/\.host-gpu-figure \+ \.host-gpu-figure \{ border-left: 1px solid/);
    expect(css).toMatch(/\.host-gpu-figure\.warning::before \{ position: absolute;/);
  });

  test("a reader that cannot be stopped reads the error colour, and the example mark is never hidden", () => {
    expect(css).toMatch(/\.host-gpu-stats\[data-state="failed"\] \{ border-color: var\(--error\); \}/);
    // Whatever hides a mark in a tier must leave the example mark out.
    const hiding = css.match(/[^{}]+\{ display: none; \}/g).join(" ");
    const selectors = hiding.split(/,|\{ display: none; \}/).map((s) => s.trim());
    const hidesMark = selectors.filter((s) => /\.host-gpu-(mark|demo)$/.test(s) || /\.host-gpu-mark:/.test(s));
    expect(hidesMark).toEqual([
      '.toolbar[data-tab-density="icon-only"][data-chips="busy"] .host-gpu-mark:not(.host-gpu-demo)',
    ]);
  });
});

// Methods read out of app.js and run against a stand-in page, like the other
// app.js tests (see refusal-surfaces.test.js).
function appMethods(names, globals = {}) {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const sources = names.map((name) => {
    const start = app.search(new RegExp("\\n  (?:async )?" + name + "\\("));
    const end = app.indexOf("\n  }\n", start);
    if (start < 0 || end < 0) throw new Error(name + " not found");
    return app.slice(start + 1, end + 4);
  });
  const keys = Object.keys(globals);
  return new Function(...keys, "return ({" + sources.join(",\n") + "});")(...keys.map((key) => globals[key]));
}

describe("the Monitor's window and sheet", () => {
  function pageHarness({ windowed = true, hasView = true } = {}) {
    const log = [];
    const doc = { activeElement: null, createElement: (tag) => new FakeElement(tag, doc) };
    class HTMLElement extends FakeElement {}
    const control = (name) => {
      const el = new HTMLElement("button", doc);
      el.isConnected = true;
      el.focus = () => {
        doc.activeElement = el;
        log.push("focus " + name);
      };
      return el;
    };
    const root = new HTMLElement("div", doc);
    const closeButton = control("close");
    const panel = new HTMLElement("div", doc);
    panel.className = "setup-panel hidden";
    panel.classList.add = (name) => panel.classList.toggle(name, true);
    panel.classList.remove = (name) => panel.classList.toggle(name, false);
    panel.contains = () => false;
    panel.querySelector = (selector) =>
      ({ "#monitor-panel-body": root, "#monitor-panel-close": closeButton })[selector] || null;
    doc.getElementById = (id) => (id === "monitor-panel" ? panel : null);
    const listeners = {};
    doc.addEventListener = (type, fn) => (listeners[type] ||= []).push(fn);
    const page = {
      document: doc,
      HTMLElement,
      ResizeObserver: class {
        constructor(fn) {
          this.fn = fn;
        }
        observe(el) {
          log.push(el === root ? "watch size" : "watch something else");
          page.resized = this.fn;
        }
        disconnect() {
          log.push("size left alone");
        }
      },
      fetch: async (url, options) => {
        log.push([url, options]);
        return { ok: true };
      },
      hostMonitorSignal: (signal) => signal || "deadline only",
      window: {
        hostMonitorStrip: { refresh: () => log.push("strip asks") },
        HostMonitorView: hasView && {
          createHostMonitorView: (options) => {
            log.push("view made");
            page.options = options;
            return {
              open: ({ series }) => log.push("view open " + series),
              close: () => log.push("view close"),
              resize: () => log.push("view resize"),
              wake: () => log.push("view wake"),
            };
          },
        },
      },
    };
    const manager = Object.assign(
      appMethods(
        ["setupMonitorPanel", "getMonitorPanel", "createMonitorView", "openMonitorPanel", "closeMonitorPanel"],
        page,
      ),
      {
        closeSurfacesForOpen: (id) => log.push("make room for " + id),
        mountOverlayPanel: async (id, el, onClose) => {
          manager.closeFromWindow = onClose;
          return windowed;
        },
        isPanelInSurfaceWindow: () => windowed,
        surfaceWindowManager: { close: (id) => log.push("window close " + id) },
        syncSurfaceButtonState: () => {},
        focusFirstPanelControl: () => log.push("focus first control"),
        focusActiveTerminalSoft: () => log.push("focus terminal"),
        restorePanelFocus: (target) => {
          target?.focus();
          return Boolean(target);
        },
      },
    );
    return { log, doc, page, panel, manager, control, listeners };
  }

  test("a window opens with the view in it, and closing ends the view", async () => {
    const { log, page, panel, manager } = pageHarness();
    await manager.openMonitorPanel({ series: "gpus.temp" });
    expect(panel.classList.contains("hidden")).toBe(false);
    expect(panel.attributes["aria-hidden"]).toBe("false");
    expect(log).toEqual([
      "view made",
      "make room for monitor",
      "view open gpus.temp",
      "watch size",
      "focus first control",
    ]);
    page.resized();
    expect(log.at(-1)).toBe("view resize");

    log.length = 0;
    manager.closeFromWindow();
    expect(panel.classList.contains("hidden")).toBe(true);
    expect(panel.attributes["aria-hidden"]).toBe("true");
    expect(log).toEqual(["size left alone", "view close", "window close monitor", "focus terminal"]);
    // Closing what is closed does nothing.
    log.length = 0;
    manager.closeMonitorPanel();
    expect(log).toEqual([]);
  });

  test("a second way in shows its panel in the same view and leaves the focus", async () => {
    const { log, manager } = pageHarness();
    await manager.openMonitorPanel();
    log.length = 0;
    await manager.openMonitorPanel({ series: "host.cpu" });
    expect(log).toEqual(["make room for monitor", "view open host.cpu"]);
  });

  test("the sheet takes the focus to its close button and gives it back", async () => {
    const { log, doc, manager, control } = pageHarness({ windowed: false });
    control("opener").focus();
    log.length = 0;
    await manager.openMonitorPanel();
    expect(log.at(-1)).toBe("focus close");
    log.length = 0;
    manager.closeMonitorPanel();
    expect(log).toEqual(["size left alone", "view close", "focus opener"]);
  });

  test("without the view's script nothing opens", async () => {
    const { log, panel, manager } = pageHarness({ hasView: false });
    await manager.openMonitorPanel({ series: "gpus.util" });
    expect(log).toEqual([]);
    expect(panel.classList.contains("hidden")).toBe(true);
  });

  test("the view's three requests", async () => {
    const { log, page, manager } = pageHarness();
    await manager.openMonitorPanel();
    log.length = 0;
    const signal = {};
    await page.options.fetchSummary({ signal });
    await page.options.fetchHistory(["gpu.0.util", "host.cpu"], 900, { signal });
    await page.options.postQuiet(true);
    expect(log).toEqual([
      ["/api/host/summary", { signal }],
      ["/api/host/history?keys=gpu.0.util,host.cpu&rangeS=900", { signal }],
      [
        "/api/host/quiet",
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: '{"quiet":true}',
          // Not the view's own signal: a pressed switch outlives the window.
          signal: "deadline only",
        },
      ],
    ]);
  });

  test("a page that is seen again wakes the view, only while the Monitor is open", async () => {
    const { log, manager, listeners } = pageHarness();
    manager.setupMonitorPanel();
    expect(listeners.visibilitychange?.length).toBe(1);
    const [seenAgain] = listeners.visibilitychange;
    seenAgain();
    expect(log).toEqual([]);
    await manager.openMonitorPanel();
    log.length = 0;
    seenAgain();
    expect(log).toEqual(["view wake"]);
    manager.closeMonitorPanel();
    log.length = 0;
    seenAgain();
    expect(log).toEqual([]);
    // One listener for the page, however often the Monitor is opened.
    for (let i = 0; i < 3; i += 1) {
      await manager.openMonitorPanel();
      manager.closeMonitorPanel();
    }
    expect(listeners.visibilitychange.length).toBe(1);
  });

  test("when the view ends, the strip asks at once and learns the same", async () => {
    const { log, page, manager } = pageHarness();
    await manager.openMonitorPanel();
    log.length = 0;
    page.options.onState({ kind: "live" });
    expect(log).toEqual([]);
    page.options.onState({ kind: "ended" });
    expect(log).toEqual(["strip asks"]);
  });
});

describe("where the Monitor is offered", () => {
  const offers = (monitorAvailable) => {
    const providers = [];
    const manager = Object.assign(
      appMethods(["registerCommandPaletteActions"], { window: { FeatureGuide, PaletteProviders }, localStorage: null }),
      {
        monitorAvailable,
        opened: 0,
        openMonitorPanel() {
          this.opened += 1;
        },
        commandPaletteRegistry: { register() {}, registerProvider: (provider) => providers.push(provider) },
      },
    );
    manager.registerCommandPaletteActions();
    const provider = providers.find((candidate) => String(candidate).includes("open-monitor"));
    return { manager, rows: provider() };
  };

  test("the command palette has its row only while it is available", () => {
    expect(offers(false).rows).toEqual([]);
    const { manager, rows } = offers(true);
    expect(rows.map(({ id, title, icon }) => [id, title, icon])).toEqual([["open-monitor", "Open Monitor", "activity"]]);
    expect(rows[0].description).toBe(FeatureGuide.ACTION_DESCRIPTIONS.monitor);
    rows[0].run();
    expect(manager.opened).toBe(1);
  });

  // A figure of the GPU group carries the action's name and opens the Monitor
  // by an event of its own, with its series; the page must not open it twice.
  test("the action opens it, except for a figure that already did", async () => {
    const opened = [];
    const manager = Object.assign(appMethods(["handleSurfaceAction"]), {
      openMonitorPanel: async () => opened.push("open"),
      syncSurfaceButtonState: () => {},
    });
    await manager.handleSurfaceAction("monitor", { dataset: { series: "gpus.util" }, closest: () => null });
    expect(opened).toEqual([]);
    await manager.handleSurfaceAction("monitor", { dataset: {}, closest: () => null });
    expect(opened).toEqual(["open"]);
  });

  test("a change redraws only what may show it", () => {
    const drawn = [];
    const help = { replaceChildren: () => drawn.push("help emptied") };
    const modal = { classList: { contains: () => true } };
    const document = { getElementById: (id) => (id === "help-shortcuts" ? help : modal) };
    const make = (pinned) =>
      Object.assign(appMethods(["noteMonitorAvailable"], { document }), {
        monitorAvailable: false,
        getLayoutPinnedActionIds: () => pinned,
        renderActionSurfaces: () => drawn.push("all"),
        refreshToolsSheetIfOpen: () => drawn.push("open sheet"),
        renderHelpShortcuts: () => drawn.push("help"),
      });
    const manager = make(["files"]);
    manager.noteMonitorAvailable(false);
    expect(drawn).toEqual([]);
    manager.noteMonitorAvailable(true);
    expect(manager.monitorAvailable).toBe(true);
    expect(drawn).toEqual(["open sheet", "help emptied"]);
    drawn.length = 0;
    make(["monitor"]).noteMonitorAvailable(true);
    expect(drawn).toEqual(["all", "help emptied"]);
  });

  test("the page has the sheet, the scripts in order, and the chips wired to the strip", () => {
    const read = (name) => readFileSync(new URL("./" + name, import.meta.url), "utf8");
    const html = read("index.html");
    const sheet = html.slice(html.indexOf('id="monitor-panel"'), html.indexOf("<!-- Sessions Panel"));
    for (const part of ['aria-hidden="true"', 'class="setup-panel-backdrop"', 'id="monitor-panel-close"', 'id="monitor-panel-body"']) {
      expect(sheet).toContain(part);
    }
    const order = ["host-chart.js", "host-monitor-data.js", "host-monitor-view.js", "app.js"].map((src) =>
      html.indexOf('<script src="/' + src),
    );
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Plain chips in the page: only the strip's answer makes them buttons.
    expect(html).toContain('<span class="stat" id="stat-cpu" title="CPU"');
    const app = read("app.js");
    const wire = app.slice(app.indexOf("function startHostMonitorStrip("));
    const body = wire.slice(0, wire.indexOf("\n}\n"));
    expect(body).toContain("noteMonitorAvailable");
    expect(body).toMatch(/"stat-cpu"[^}]*"host\.cpu"/);
    expect(body).toMatch(/"stat-ram"[^}]*"host\.mem"/);
    expect(body).not.toContain("stat-disk");
  });
});
