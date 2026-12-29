import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import FeatureGuide from "./feature-guide";
import PaletteProviders from "./palette-providers";
import HostMonitor, { createChipLinks, createHostMonitorStrip, createSummaryPoll } from "./host-monitor";
import HostMonitorData from "./host-monitor-data";
import HostMonitorDetail from "./host-monitor-detail";
import HostMonitorTabs from "./host-monitor-tabs";
import NavigationSurface from "./navigation-surface";
import ServerStatsFormat from "./server-stats-format";
import ToolbarLayout from "./toolbar-layout";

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

// The three states of the pause file in which nothing is read: it is there, it could not be
// looked at, and it was not yet.
const HELD_BY = [
  { switchSinceMs: null, fileSinceMs: 1_000_000, fileEndedMs: null, switchEndedMs: null, file: "present", stillOpen: [], cardsStopped: true },
  { switchSinceMs: null, fileSinceMs: 1_000_000, fileEndedMs: null, switchEndedMs: null, file: "unknown", stillOpen: [], cardsStopped: true },
  { switchSinceMs: null, fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "unknown", stillOpen: [], cardsStopped: true },
];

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

  // A page opened while DeckTerm has no owner yet (HTTP 503).
  test("a server whose setup is not finished is asked again", async () => {
    const { state, poll, tick } = pollHarness([refused(503), refused(503), ok(answer())]);
    poll.start();
    await settle();
    await tick();
    await tick();
    expect(state.requests).toBe(3);
    expect(state.ended).toBe(0);
    expect(new Set(state.delays)).toEqual(new Set([10000]));
    expect(state.updates).toEqual([
      [null, 1],
      [null, 2],
      ["nvidia-smi", 0],
    ]);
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

function stripHarness(replies, { withChip = false } = {}) {
  const h = harness(replies);
  const events = [];
  const doc = {
    createElement: (tag) => new FakeElement(tag, doc),
    dispatchEvent: (event) => events.push([event.type, event.detail]),
  };
  const root = doc.createElement("div");
  root.hidden = true;
  const chip = withChip ? doc.createElement("span") : null;
  let changes = 0;
  const told = [];
  const volumes = [];
  const strip = createHostMonitorStrip({
    ...h.options,
    root,
    chip,
    onAvailable: (available) => told.push(available),
    onVolumes: (given) => volumes.push(given),
    onChange: () => {
      changes += 1;
    },
  });
  const buttons = () => root.find("host-gpu-figure");
  return { ...h, root, chip, strip, events, buttons, told, volumes, changes: () => changes };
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
    // The switch's word stands in the busy figure, the others beside the figures.
    const marks = () => [
      ...root.find("host-gpu-word"),
      ...root.find("host-gpu-mark").filter((mark) => !mark.hidden),
    ].map((mark) => mark.textContent);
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

  test("the last figures of a pause raise no warning; it comes back with the first reading", async () => {
    const hot = (hottestC, overrides = {}) => ok(answer({ totals: { ...answer().totals, hottestC }, ...overrides }));
    const on = { quiet: true, quietState: "on" };
    const bySwitch = { ...on, paused: { switchSinceMs: 1_000_000, fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "absent", stillOpen: [], cardsStopped: true } };
    for (const [degrees, level] of [[85, "warning"], [89, "danger"]]) {
      for (const pause of [on, bySwitch, ...HELD_BY.map((paused) => ({ ...on, paused }))]) {
        const { root, strip, buttons, tick } = stripHarness([
          hot(degrees), hot(degrees, { ...pause, quietState: "stopping" }), hot(degrees, pause), hot(degrees),
        ]);
        const levels = () => ["warning", "danger"].filter((name) => buttons()[2].classList.contains(name));
        const value = () => buttons()[2].find("host-gpu-value")[0].textContent;
        strip.start();
        await settle();
        expect(levels()).toEqual([level]);
        // Until it is in force the reader may still deliver.
        await tick();
        expect([root.dataset.state, levels()]).toEqual(["pausing", [level]]);
        await tick();
        expect([root.dataset.state, levels(), value()]).toEqual(["paused", [], `${degrees}°C`]);
        await tick();
        expect([root.dataset.state, levels()]).toEqual(["live", [level]]);
      }
    }
  });

  // The toolbar never leaves out the busy figure, so neither the word in it.
  test("while the switch is not off its word stands where the busy share was, and the bars may go", async () => {
    const { root, strip, buttons, tick } = stripHarness([
      ok(answer()),
      ok(answer({ quiet: true, quietState: "on" })),
      ok(answer({ quiet: true, quietState: "stopping" })),
      ok(answer({ quiet: true, quietState: "failed" })),
      ok(answer({ quiet: true, quietState: undefined })),
      ok(answer({ stale: true })),
    ]);
    const busy = () => {
      const value = buttons()[0].find("host-gpu-value")[0];
      const bars = buttons()[0].find("host-gpu-bars")[0];
      return [
        value.textContent,
        value.classList.contains("host-gpu-word"),
        value.style.minWidth,
        bars.dataset.mark,
        root.find("host-gpu-mark")[0].hidden,
      ];
    };
    const plain = (stateHidden) => ["33%", false, "4ch", undefined, stateHidden];
    const word = (text) => [text, true, "", "bars", true];
    strip.start();
    await settle();
    expect(busy()).toEqual(plain(true));
    for (const text of ["paused", "pausing", "cannot stop", "pausing"]) {
      await tick();
      expect(busy()).toEqual(word(text));
      // The other figures keep their values, and the title the busy share.
      expect(buttons()[1].find("host-gpu-value")[0].textContent).toBe("48/192G");
      expect(buttons()[0].title).toContain("Busy share 33 %");
    }
    await tick();
    expect(busy()).toEqual(plain(false));
  });

  // The toolbar shows a mark whole or not at all, so what it says is in the
  // group's own name and title too.
  test("the marks are whole words, and the group says the same in its name", async () => {
    const { root, strip, tick } = stripHarness([
      ok(answer({ provider: "synthetic" })),
      ok(answer({ provider: "synthetic", quiet: true, quietState: "on" })),
      ok(answer()),
    ]);
    const said = () => [root.attributes["aria-label"], root.title];
    const note = "These figures are example data, not real cards.";
    strip.start();
    await settle();
    const [state, demo] = root.find("host-gpu-mark");
    expect([demo.children, demo.textContent, demo.dataset.mark]).toEqual([[], "demo", "demo"]);
    expect(state.dataset.mark).toBe("state");
    expect(said()).toEqual(["GPU cards, example data", note]);
    await tick();
    expect(said()).toEqual(["GPU cards, paused, example data", note]);
    await tick();
    expect(said()).toEqual(["GPU cards", ""]);
  });

  test("a page opened before setup is finished shows the group once the server answers", async () => {
    const { root, strip, state, told, tick } = stripHarness([refused(503), ok(answer())]);
    strip.start();
    await settle();
    expect(root.hidden).toBe(true);
    expect(told).toEqual([]);
    expect(state.timer).not.toBeNull();
    await tick();
    expect(root.hidden).toBe(false);
    expect(told).toEqual([true]);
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

describe("whether the server says how full its disks are", () => {
  const start = async (replies) => {
    const h = stripHarness(replies);
    h.strip.start();
    await settle();
    return h;
  };
  const root = { id: "root", mount: "/", totalBytes: 440 * GIB, usedBytes: 180 * GIB, fillPercent: 43.16 };
  const full = (list = [root]) => ok(answer({ volumes: { atMs: 1_000_000, list } }));

  test("the page hears of it when it changes, and a missed poll changes nothing", async () => {
    const { volumes, tick } = await start([full(), full(), new Error("offline"), ok(answer({ volumes: null })), full()]);
    expect(volumes).toEqual([true]);
    await tick();
    await tick();
    expect(volumes).toEqual([true]);
    await tick();
    expect(volumes).toEqual([true, false]);
    await tick();
    expect(volumes).toEqual([true, false, true]);
  });

  test("while the host pauses none is listed, and that changes nothing; what is said after it does", async () => {
    for (const paused of HELD_BY) {
      const held = ok(answer({ quiet: true, quietState: "on", paused, volumes: null }));
      const { volumes, tick } = await start([full(), held, held, full(), ok(answer({ volumes: null }))]);
      for (let i = 0; i < 3; i += 1) await tick();
      expect(volumes).toEqual([true]);
      await tick();
      expect(volumes).toEqual([true, false]);
      // A page that is opened meanwhile learns of them after the pause.
      const early = await start([held, full()]);
      expect(early.volumes).toEqual([]);
      await early.tick();
      expect(early.volumes).toEqual([true]);
      // Who may not read the summary any more has no such chart either.
      const ended = await start([full(), held, refused(403)]);
      await ended.tick();
      await ended.tick();
      expect(ended.volumes).toEqual([true, false]);
    }
  });

  test("an older server, or one without a filesystem to show, never says so", async () => {
    for (const first of [ok(answer()), ok(answer({ volumes: null })), full([]), ok({ enabled: false }), refused(403)]) {
      const { volumes, tick } = await start([first]);
      await tick();
      expect(volumes).toEqual([]);
    }
  });

  test("a host without cards says it with its one answer; a refusal takes it back", async () => {
    const alone = await start([ok(answer({ provider: "none", gpus: [], volumes: { atMs: 1, list: [root] } }))]);
    expect(alone.volumes).toEqual([true]);
    const { volumes, tick } = await start([full(), refused(403)]);
    await tick();
    expect(volumes).toEqual([true, false]);
  });
});

describe("the sign that something needs a look", () => {
  const start = async (replies) => {
    const h = stripHarness(replies, { withChip: true });
    h.strip.start();
    await settle();
    const signs = (place) => place.find("host-look-sign").filter(({ hidden }) => !hidden).map((el) => el.attributes["aria-label"]);
    return { ...h, onGroup: () => signs(h.root), onChip: () => signs(h.chip) };
  };
  const watching = (count, overrides = {}) =>
    ok(answer({ watch: { atMs: 1_000_000, concerns: Array.from({ length: count }, (_, id) => ({ id })) }, ...overrides }));
  const alone = { provider: "none", gpus: [] };

  test("on the group, with how many in its name; nothing while there is none", async () => {
    const { onGroup, onChip, tick, changes, root } = await start([watching(0), watching(1), watching(2), watching(0)]);
    expect(root.find("host-look-sign")).toEqual([]);
    await tick();
    expect(onGroup()).toEqual(["1 thing needs a look"]);
    await tick();
    expect(onGroup()).toEqual(["2 things need a look"]);
    expect(root.find("host-look-sign")).toHaveLength(1);
    expect(root.find("host-look-sign")[0].attributes.role).toBe("img");
    await tick();
    expect([onGroup(), onChip()]).toEqual([[], []]);
    // The toolbar has nothing to share out anew.
    expect(changes()).toBe(1);
  });

  test("not known is no sign: an older server, no sample yet, no answer for a while, a refusal", async () => {
    for (const reply of [ok(answer()), watching(0, { watch: null })]) {
      expect((await start([reply])).onGroup()).toEqual([]);
    }
    const { onGroup, tick } = await start([watching(1), new Error("offline")]);
    await tick();
    await tick();
    expect(onGroup()).toHaveLength(1);
    await tick();
    expect(onGroup()).toEqual([]);
    const refusedLater = await start([watching(1), refused(403)]);
    await refusedLater.tick();
    expect(refusedLater.onGroup()).toEqual([]);
  });

  test("while the host pauses its name is of the past; without anything open there is no sign", async () => {
    for (const [place, words] of ["when the host paused", "when reading paused", "when reading paused"].entries()) {
      const held = { quiet: true, quietState: "on", paused: HELD_BY[place] };
      const { onGroup, tick, root } = await start([watching(1, held), watching(2, held), watching(0, held), watching(0, { ...held, watch: null }), watching(1)]);
      expect(onGroup()).toEqual([`1 thing needed a look ${words}`]);
      expect(root.find("host-look-sign")[0].title).toBe(`1 thing needed a look ${words}`);
      await tick();
      expect(onGroup()).toEqual([`2 things needed a look ${words}`]);
      await tick();
      expect(onGroup()).toEqual([]);
      await tick();
      expect(onGroup()).toEqual([]);
      await tick();
      expect(onGroup()).toEqual(["1 thing needs a look"]);
      // On the chip too, where there is no group.
      const chip = await start([watching(1, { ...alone, ...held })]);
      expect(chip.onChip()).toEqual([`1 thing needed a look ${words}`]);
    }
  });

  test("on a host without cards it is on the chip, and the server is asked on for it", async () => {
    const { state, root, chip, told, onGroup, onChip, tick } = await start([watching(0, alone), watching(1, alone), watching(0, alone)]);
    expect([root.hidden, told, onChip()]).toEqual([true, [true], []]);
    await tick();
    expect([onGroup(), onChip()]).toEqual([[], ["1 thing needs a look"]]);
    expect(chip.attributes["aria-describedby"]).toBe(chip.find("host-look-sign")[0].id);
    await tick();
    expect(onChip()).toEqual([]);
    expect(chip.attributes["aria-describedby"]).toBeUndefined();
    expect(state.requests).toBe(3);
  });

  test("a click opens the Monitor at its top, not at the chip's chart", async () => {
    const { root, events } = await start([watching(1)]);
    let stopped = false;
    root.find("host-look-sign")[0].listeners.click({ stopPropagation: () => (stopped = true) });
    expect(events).toEqual([["deckterm:host-monitor-open", {}]]);
    expect(stopped).toBe(true);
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

  // The room is what the three chips take as the plain tiers draw them, so the
  // tier, the brand and the tabs are settled before the group is looked at.
  test("the group has no say in the toolbar's tier, and only then shares out the room", () => {
    const app = read("app.js");
    const wire = app.slice(app.indexOf("function startHostMonitorStrip("));
    const body = wire.slice(0, wire.indexOf("\n}\n"));
    expect(body).toContain('fetch("/api/host/summary"');
    expect(body).toContain("scheduleDesktopToolbarDensitySync");
    expect(body).toContain("visibilitychange");
    const from = app.indexOf("  syncDesktopToolbarDensity() {");
    const sync = app.slice(from, app.indexOf("\n  }\n", from));
    const order = [
      'toolbar.dataset.chips = "bare"',
      "measureDesktopActionWidthsByTier(",
      "planToolbarBrand",
      "syncDesktopTabLayout();\n    const tabCopyFitChanged",
      "this.fitServerStats(",
    ].map((part) => sync.indexOf(part));
    expect(order[0]).toBeGreaterThan(-1);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // Out of the flow while the room is measured, but never unfocusable.
    expect(css).toContain('.toolbar[data-chips="bare"] .host-gpu-stats { position: absolute; }');
  });

  test("a label is hidden only while the toolbar is measured", () => {
    const rules = css.match(/[^{}]+\{[^{}]*display: none;[^{}]*\}/g);
    const hiding = rules.filter((rule) => /\.(stat-label|host-gpu-label)\b/.test(rule.split("{")[0]));
    expect(hiding.length).toBe(1);
    expect(hiding[0].trim()).toStartWith('.toolbar[data-chips="bare"]:is(');
    expect(css).toContain(".server-stats [data-no-room] { display: none; }");
  });

  // Tier, tabs, figures and boxes are worked out with every number three
  // characters wide, so a load that goes from 9 % to 100 % changes none of them.
  test("the toolbar is measured with numbers of one width", () => {
    expect(css).toContain(".toolbar[data-measuring] .server-stats .stat-value { width: 3ch; }");
    const app = read("app.js");
    const from = app.indexOf("  syncDesktopToolbarDensity() {");
    const sync = app.slice(from, app.indexOf("\n  }\n", from));
    const set = sync.indexOf('toolbar.dataset.measuring = ""');
    expect(set).toBeGreaterThan(-1);
    expect(set).toBeLessThan(sync.indexOf("measureDesktopActionWidthsByTier("));
  });

  test("the sign that something needs a look is out of the flow, and no part the toolbar measures", () => {
    expect(css).toMatch(/\.host-look-sign \{ position: absolute;/);
    expect(css).toMatch(/\.host-gpu-stats \{ position: relative;/);
    expect(css).toContain(".host-look-sign[hidden] { display: none; }");
    const app = read("app.js");
    const from = app.indexOf("  stripFigures() {");
    expect(app.slice(from, app.indexOf("\n  }\n", from))).not.toContain("host-look-sign");
    const wire = app.slice(app.indexOf("function startHostMonitorStrip("));
    expect(wire.slice(0, wire.indexOf("\n}\n"))).toMatch(/chip: document\.getElementById\("stat-cpu"\)/);
  });

  test("one outline around the group, and a warning sign out of the flow", () => {
    expect(css).toMatch(/\.host-gpu-stats \{[^}]*border: 1px solid var\(--border\);/);
    expect(css).toMatch(/\.host-gpu-figure \+ \.host-gpu-figure \{ border-left: 1px solid/);
    expect(css).toMatch(/\.host-gpu-figure\.warning::before \{ position: absolute;/);
  });

  test("a reader that cannot be stopped reads the error colour, and no tier cuts or hides a mark", () => {
    expect(css).toMatch(/\.host-gpu-stats\[data-state="failed"\] \{ border-color: var\(--error\); \}/);
    const hiding = css.match(/[^{}]+\{ display: none; \}/g).join(" ");
    const selectors = hiding.split(/,|\{ display: none; \}/).map((s) => s.trim());
    expect(selectors.filter((s) => /\.host-gpu-(mark|demo)/.test(s))).toEqual([".host-gpu-mark[hidden]"]);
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

// The strip as the toolbar's pass sees it: elements of given widths. A chip or
// figure with data-no-room, and the group while the room is measured, take none.
describe("sharing out the strip's room", () => {
  const FULL = { "stat-cpu": 60, "stat-ram": 60, "stat-disk": 66, "gpus.util": 90, "gpus.mem": 90, "gpus.temp": 60, "gpus.power": 66 };
  // What a chip saves without its box.
  const BOX = 16;

  // word: the switch's state stands in the busy figure, whose bars may go.
  function toolbarHarness({ group = true, word = false } = {}) {
    const doc = {
      createElement: (tag) => new FakeElement(tag, doc),
      getElementById: (id) => (id === "server-stats" ? stats : id === "host-gpu-stats" ? root : null),
    };
    const make = (key, label, value) => {
      const el = doc.createElement("span");
      el.className = key.startsWith("stat-") ? "stat" : "host-gpu-figure";
      if (key.startsWith("stat-")) el.id = key;
      else el.dataset.series = key;
      el.title = label + " in full";
      el.hasAttribute = (name) => name in el.attributes;
      const box = () => (el.id && toolbar.dataset.chips === "plain" ? BOX : 0);
      el.getBoundingClientRect = () => ({ width: el.hasAttribute("data-no-room") ? 0 : FULL[key] - box() });
      el.querySelector = (selector) => ({ textContent: selector.includes("label") ? label : value });
      return el;
    };
    const chips = [make("stat-cpu", "CPU", "2%"), make("stat-ram", "RAM", "3%"), make("stat-disk", "Disk", "51%")];
    const figures = group
      ? [
          make("gpus.util", "GPU", "25%"),
          make("gpus.mem", "VRAM", "43/192G"),
          make("gpus.temp", "TEMP", "70°C"),
          make("gpus.power", "PWR", "600W"),
        ]
      : [];
    const bars = doc.createElement("span");
    bars.className = "host-gpu-bars";
    bars.dataset.mark = "bars";
    bars.hasAttribute = (name) => name in bars.attributes;
    bars.getBoundingClientRect = () => ({ width: 18 });
    const sum = (els) => els.reduce((total, el) => total + el.getBoundingClientRect().width, 0);
    const root = doc.createElement("div");
    root.hidden = !group;
    root.getBoundingClientRect = () => ({ width: group ? sum(figures) + 2 : 0 });
    const stats = doc.createElement("div");
    stats.querySelectorAll = () => [...chips, ...figures, ...(word ? [bars] : [])];
    const toolbar = { dataset: { tabDensity: "tight", chips: "bare" } };
    let bare = 113;
    stats.getBoundingClientRect = () => ({ width: toolbar.dataset.chips === "bare" ? bare : 999 });
    // One number: three characters, one for each of the three chips to grow by.
    stats.querySelector = () => ({ getBoundingClientRect: () => ({ width: 21 }) });
    const manager = Object.assign(
      appMethods(["stripFigures", "clearServerStatsFit", "measureServerStats", "fitServerStats", "nameHiddenFigures"], {
        document: doc,
        window: { ToolbarLayout, ServerStatsFormat },
        getComputedStyle: (el) => (el === root ? { marginLeft: "8px" } : { columnGap: "4px" }),
      }),
      { toolbar },
    );
    const all = [...chips, ...figures];
    const fit = (room, free = 0) => {
      manager.clearServerStatsFit();
      toolbar.dataset.chips = "bare";
      toolbar.dataset.measuring = "";
      bare = room;
      manager.fitServerStats(free);
      return all.filter((el) => !el.hasAttribute("data-no-room")).map((el) => el.id || el.dataset.series);
    };
    return { manager, toolbar, stats, all, bars, fit };
  }

  test("the busy figure with the switch's word gives up its bars, never the word", () => {
    const { fit, bars, all } = toolbarHarness({ word: true });
    const barsShown = () => !bars.hasAttribute("data-no-room");
    // 90 wide with 18 of bars and their gap of 4, in an outline of 2.
    expect([fit(92), barsShown()]).toEqual([["gpus.util"], true]);
    expect([fit(91), barsShown()]).toEqual([["gpus.util"], false]);
    expect([fit(10), barsShown()]).toEqual([["gpus.util"], false]);
    expect([fit(164), barsShown()]).toEqual([["stat-cpu", "gpus.util"], true]);
    // Bars are no figure: no tooltip names them.
    expect(all[3].title).not.toContain("undefined");
    expect(bars.title).toBe("");
  });

  test("the shown figures fit the chips' room and the free room of the tabs", () => {
    const { fit, stats, toolbar } = toolbarHarness();
    expect(fit(113)).toEqual(["gpus.util"]);
    // The strip keeps the room it was given, so nothing beside it moves.
    expect(stats.style.minWidth).toBe("113px");
    expect(toolbar.dataset.chips).toBeUndefined();
    expect(fit(113, 72)).toEqual(["stat-cpu", "gpus.util"]);
    expect(fit(216, 400)).toHaveLength(7);
    // The same room gives the same figures, whatever was shown before.
    expect(fit(113)).toEqual(["gpus.util"]);
  });

  test("without the group the chips give way from the last", () => {
    const { fit } = toolbarHarness({ group: false });
    expect(fit(194)).toEqual(["stat-cpu", "stat-ram", "stat-disk"]);
    expect(fit(130)).toEqual(["stat-cpu", "stat-ram"]);
    expect(fit(80)).toEqual(["stat-cpu"]);
  });

  test("the chips drop their boxes only for one more figure, and take them back", () => {
    const { fit, toolbar } = toolbarHarness({ group: false });
    const look = () => [toolbar.dataset.chips, "measuring" in toolbar.dataset];
    expect([fit(194).length, look()]).toEqual([3, [undefined, false]]);
    expect([fit(193).length, look()]).toEqual([3, ["plain", false]]);
    expect([fit(130).length, look()]).toEqual([2, [undefined, false]]);
    expect([fit(110).length, look()]).toEqual([2, ["plain", false]]);
    expect([fit(80).length, look()]).toEqual([1, [undefined, false]]);
    expect([fit(194).length, look()]).toEqual([3, [undefined, false]]);
  });

  test("the title of what is shown names what is not", () => {
    const { fit, all } = toolbarHarness();
    fit(113, 142);
    const [cpu, ram, disk, busy] = all;
    const line = "Not shown here: Disk 51%, VRAM 43/192G, TEMP 70°C, PWR 600W.";
    for (const el of [cpu, ram, busy]) expect(el.title.split("\n").slice(1)).toEqual([line]);
    expect(cpu.title).toBe("CPU in full\n" + line);
    expect(disk.title).toBe("Disk in full");
    // Room for everything: no line.
    fit(216, 400);
    expect(all.map((el) => el.title.includes("\n"))).toEqual(all.map(() => false));
  });
});

// The toolbar's own pass, the strip's start-up and the load chips' update as
// app.js has them, on a page whose elements have the widths measured in a
// 1440 px window. It tells its observers of a changed title as a browser does.
describe("the strip on a page", () => {
  const WIDTHS = {
    boxed: { "stat-cpu": 66, "stat-ram": 68, "stat-disk": 70 },
    plain: { "stat-cpu": 47, "stat-ram": 49, "stat-disk": 51 },
    group: { "gpus.util": 90, "gpus.mem": 106, "gpus.temp": 76, "gpus.power": 78 },
    bare: { normal: 216, compact: 216, tight: 113, "icon-only": 107 },
    actions: { normal: 344, compact: 338, tight: 306, "icon-only": 148 },
  };
  const LOAD = { cpu: { usage: 2 }, memory: { percent: 3 }, disk: { percent: 51 } };

  function realPage(summary) {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const observers = [];
    const within = (parent, el) => parent.children.some((child) => child === el || within(child, el));
    class PageElement extends FakeElement {
      get title() {
        return this.titleText;
      }
      set title(value) {
        this.titleText = value;
        for (const observer of observers) observer.changed(this, "title");
      }
      hasAttribute(name) {
        return name in this.attributes;
      }
      // Any of the class names in the selector.
      querySelectorAll(selector) {
        if (selector === "[data-no-room]") return parts().filter((el) => el.hasAttribute("data-no-room"));
        const names = selector.split(",").map((part) => part.trim());
        return names.flatMap((name) => (name.includes("[") ? [] : this.find(name.slice(1))));
      }
      querySelector(selector) {
        return this.querySelectorAll(selector)[0] || null;
      }
    }
    class MutationObserver {
      constructor(fn) {
        this.fn = fn;
        observers.push(this);
      }
      observe(target, options) {
        Object.assign(this, { target, options });
      }
      changed(el, name) {
        const { subtree, attributeFilter = [] } = this.options || {};
        if (this.due || !subtree || !attributeFilter.includes(name) || !within(this.target, el)) return;
        this.due = true;
        queueMicrotask(() => {
          this.due = false;
          this.fn();
        });
      }
    }
    const ids = {};
    const document = {
      hidden: false,
      createElement: (tag) => {
        const el = new PageElement(tag, document);
        el.getBoundingClientRect = () => ({ width: widthOf(el) });
        return el;
      },
      getElementById: (id) => ids[id] || null,
      addEventListener: () => {},
    };
    const make = (id, className = "") => {
      const el = document.createElement("div");
      ids[id] = el;
      el.id = id;
      el.className = className;
      return el;
    };
    const stats = make("server-stats", "server-stats");
    for (const [id, label] of [["stat-cpu", "CPU"], ["stat-ram", "RAM"], ["stat-disk", "Disk"]]) {
      const chip = make(id, "stat");
      for (const [className, text] of [["stat-label", label], ["stat-value", "--%"]]) {
        const span = document.createElement("span");
        span.className = className;
        span.textContent = text;
        chip.append(span);
      }
      stats.append(chip);
    }
    const root = make("host-gpu-stats", "host-gpu-stats");
    root.hidden = true;
    stats.append(root);
    const actions = make("desktop-primary-actions");
    Object.defineProperty(actions, "scrollWidth", { get: () => widthOf(actions) });
    const tabs = make("terminals-tabs");
    const tab = document.createElement("div");
    tabs.querySelectorAll = () => [tab];
    tabs.style = { setProperty() {}, removeProperty() {} };
    const toolbar = { dataset: {}, querySelector: () => null };

    const parts = () => [...stats.find("stat"), ...stats.find("host-gpu-figure")];
    const visible = (el) => !el.hasAttribute("data-no-room") && !(root.hidden && within(root, el));
    const sum = (els) => els.filter(visible).reduce((total, el) => total + widthOf(el), 0);
    function widthOf(el) {
      const { chips, tabDensity = "normal" } = toolbar.dataset;
      if (el === actions) return WIDTHS.actions[actions.dataset.density || "normal"];
      // One tab, which takes what the others leave.
      if (el === tabs) return 785 - widthOf(actions) - widthOf(stats);
      if (el === root) return root.hidden ? 0 : sum(root.find("host-gpu-figure")) + 2;
      if (el === stats) {
        if (chips === "bare") return WIDTHS.bare[tabDensity];
        return Math.max(parseFloat(stats.style.minWidth) || 0, sum(stats.find("stat")) + widthOf(root));
      }
      if (el.classList.contains("stat-value")) return 21;
      if (el.id in WIDTHS.boxed) return visible(el) ? WIDTHS[chips === "plain" ? "plain" : "boxed"][el.id] : 0;
      return visible(el) ? WIDTHS.group[el.dataset.series] || 0 : 0;
    }

    const page = { chrome: "desktop", summary };
    const globals = {
      document,
      MutationObserver,
      window: { ToolbarLayout, ServerStatsFormat, HostMonitor },
      getComputedStyle: (el) =>
        el === root ? { marginLeft: "8px" } : { columnGap: toolbar.dataset.chips === "plain" ? "8px" : "6px" },
      requestAnimationFrame: () => {},
      fetch: async () => ok(page.summary),
    };
    const manager = Object.assign(
      appMethods(
        [
          "syncDesktopToolbarDensity",
          "measureDesktopActionWidthsByTier",
          "getDesktopTabReserveWidth",
          "getDesktopTabLayout",
          "syncDesktopTabLayout",
          "stripFigures",
          "clearServerStatsFit",
          "measureServerStats",
          "fitServerStats",
          "nameHiddenFigures",
        ],
        globals,
      ),
      {
        toolbar,
        tabs,
        navigationSurface: NavigationSurface,
        getActiveChromeMode: () => page.chrome,
        getPrimaryActionIds: () => [],
        syncDesktopTabCopyFits: () => false,
        syncToolbarOverlayOffset: () => {},
        scheduleDesktopToolbarDensitySync() {
          this.syncDesktopToolbarDensity();
        },
      },
    );
    const loadChips = Object.assign(appMethods(["updateUI"], globals), {
      cpuEl: ids["stat-cpu"],
      ramEl: ids["stat-ram"],
      diskEl: ids["stat-disk"],
    });
    const from = app.indexOf("function startHostMonitorStrip(");
    const source = app.slice(from, app.indexOf("\n}\n", from) + 2);
    const start = new Function(...Object.keys(globals), source + "return startHostMonitorStrip;")(
      ...Object.values(globals),
    );
    const name = (el) => el.id || el.dataset.series;
    return Object.assign(page, {
      manager,
      toolbar,
      stats,
      loadChips,
      parts,
      start: () => start(manager),
      shown: () => parts().filter(visible),
      names: () => parts().filter(visible).map(name),
    });
  }

  const opened = async (run) => {
    const page = realPage(answer());
    page.loadChips.updateUI(LOAD);
    const strip = page.start();
    try {
      await settle();
      expect(page.toolbar.dataset.tabDensity).toBe("normal");
      expect(page.names()).toEqual(["stat-cpu", "stat-ram", "gpus.util"]);
      await run(page, strip);
    } finally {
      strip.stop();
    }
  };
  const count = (text, part) => text.split(part).length - 1;

  test("a new value of a hidden figure reaches the title of every one that is shown, once", () =>
    opened(async (page, strip) => {
      const line = (disk, temp) => `Not shown here: Disk ${disk}, VRAM 48/192G, TEMP ${temp}, PWR 400W.`;
      const said = () => page.shown().map((el) => el.title.split("\n").slice(1));
      expect(said()).toEqual(Array(3).fill([line("51%", "53°C")]));

      // The load chips' own update, as it comes from the server every 10 s.
      page.loadChips.updateUI({ ...LOAD, disk: { percent: 64 } });
      await settle();
      expect(said()).toEqual(Array(3).fill([line("64%", "53°C")]));
      for (const el of page.shown()) {
        expect([count(el.title, "Not shown here"), count(el.title, "Disk 64%")]).toEqual([1, 1]);
      }

      // The cards' next answer: only a hidden figure has changed.
      page.summary = answer({ totals: { ...answer().totals, hottestC: 61 } });
      strip.refresh();
      await settle();
      expect(said()).toEqual(Array(3).fill([line("64%", "61°C")]));
      // A hidden figure's own title has no such line.
      const hidden = page.parts().filter((el) => !page.shown().includes(el));
      expect(hidden.map((el) => count(el.title, "Not shown here"))).toEqual([0, 0, 0, 0]);
    }));

  test("a desktop page that becomes a phone's gives every figure back", () =>
    opened(async (page) => {
      expect(page.stats.style.minWidth).toBe("216px");
      expect(page.toolbar.dataset.chips).toBe("plain");
      page.chrome = "mobile";
      page.manager.syncDesktopToolbarDensity();
      await settle();
      expect(page.names()).toEqual([
        "stat-cpu",
        "stat-ram",
        "stat-disk",
        "gpus.util",
        "gpus.mem",
        "gpus.temp",
        "gpus.power",
      ]);
      expect(page.parts().map((el) => el.title).filter((title) => /\n|Not shown/.test(title))).toEqual([]);
      expect(page.stats.style.minWidth).toBe("");
      expect(["chips", "measuring", "tabDensity"].filter((key) => key in page.toolbar.dataset)).toEqual([]);
      // And back again: the same figures as before.
      page.chrome = "desktop";
      page.manager.syncDesktopToolbarDensity();
      expect(page.names()).toEqual(["stat-cpu", "stat-ram", "gpus.util"]);
    }));
});

// The address and the history of one browser tab, as far as the page uses them. back()
// and go() of its history are only noted: a browser goes later, and tells the page then; here
// that is go() of the browser.
function fakeBrowser(url, state = null) {
  const entries = [{ url, state }];
  const browser = { entries, at: 0, calls: [], listeners: {}, refuses: false };
  const here = () => new URL(entries[browser.at].url, "https://deckterm.example");
  const write = (name, put) => (nextState, _title, nextUrl) => {
    if (browser.refuses) throw new Error("too many changes");
    put({ url: nextUrl, state: nextState });
    browser.calls.push([name, nextUrl]);
  };
  browser.location = {
    get href() {
      return here().href;
    },
    get pathname() {
      return here().pathname;
    },
    get search() {
      return here().search;
    },
    get hash() {
      return here().hash;
    },
  };
  browser.history = {
    get state() {
      return entries[browser.at].state;
    },
    pushState: write("add", (entry) => {
      entries.splice(browser.at + 1, entries.length, entry);
      browser.at += 1;
    }),
    replaceState: write("replace", (entry) => {
      entries[browser.at] = entry;
    }),
    back: () => browser.calls.push(["back"]),
    go: (steps) => browser.calls.push(["go", steps]),
  };
  browser.go = (steps) => {
    browser.at += steps;
    for (const fn of browser.listeners.popstate || []) fn({ state: browser.history.state });
  };
  return browser;
}

describe("the Monitor's window and sheet", () => {
  function pageHarness({ windowed = true, hasView = true, viewError = "", url = "/", state = null } = {}) {
    const log = [];
    const browser = fakeBrowser(url, state);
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
    const backdrop = control("backdrop");
    const panel = new HTMLElement("div", doc);
    panel.className = "setup-panel hidden";
    panel.classList.add = (name) => panel.classList.toggle(name, true);
    panel.classList.remove = (name) => panel.classList.toggle(name, false);
    panel.contains = () => false;
    panel.querySelector = (selector) =>
      ({ "#monitor-panel-body": root, "#monitor-panel-close": closeButton, ".setup-panel-backdrop": backdrop })[selector] || null;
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
      hostMonitorFetch: (url, options) => page.fetch(url, options),
      hostMonitorSignal: (signal) => signal || "deadline only",
      location: browser.location,
      history: browser.history,
      console: { error: (...words) => log.push("console: " + words.join(" ")) },
      window: {
        location: browser.location,
        addEventListener: (type, fn) => (browser.listeners[type] ||= []).push(fn),
        HostMonitorDetail,
        HostMonitorTabs,
        hostMonitorStrip: { refresh: () => log.push("strip asks") },
        HostMonitorView: hasView && {
          createHostMonitorView: (options) => {
            if (viewError) throw new Error(viewError);
            log.push("view made");
            page.options = options;
            return {
              open: ({ series, place }) => {
                page.openedAt = place;
                log.push("view open " + series);
              },
              goTo: (place) => log.push(["view goes to", place]),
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
        [
          "setupMonitorPanel",
          "getMonitorPanel",
          "createMonitorView",
          "openMonitorPanel",
          "closeMonitorPanel",
          "writeMonitorAddress",
          "monitorPlaceFor",
          "monitorSteps",
          "leaveMonitorDetail",
          "followMonitorAddress",
          "openMonitorFromAddress",
          "consumeSessionBootParam",
          "waitForBootstrap",
          "reconcileSurfaceWindowsForViewport",
          "closeOverlaySheetsForWindow",
        ],
        page,
      ),
      {
        closeSurfacesForOpen: (id) => log.push("make room for " + id),
        mountOverlayPanel: async (id, el, onClose) => {
          manager.closeFromWindow = onClose;
          return windowed;
        },
        isPanelInSurfaceWindow: (el) => windowed && el === panel,
        isWindowedSurfaces: () => windowed,
        getSessionsPanel: () => null,
        getSetupPanel: () => null,
        openSessionFromDeepLink: (id) => log.push("session " + id),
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
    return { log, doc, page, panel, manager, control, listeners, browser, closeButton, backdrop };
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

  test("the view's ten requests", async () => {
    const { log, page, manager } = pageHarness();
    await manager.openMonitorPanel();
    log.length = 0;
    const signal = {};
    await page.options.fetchSummary({ signal });
    await page.options.fetchHistory(["gpu.0.util", "host.cpu"], 900, { signal });
    await page.options.fetchHistorySpan(["gpu.0.util", "gpu.2.util"], 1000, 4600, { signal });
    await page.options.fetchRuns(900, { signal });
    await page.options.fetchRun("3f9a0c51d2e7", { signal });
    await page.options.fetchEvents(900, { signal });
    await page.options.fetchEnergy([1000, 4600], [0, 2], { signal });
    await page.options.fetchReads({ signal });
    await page.options.fetchReadsWindow(1020, 4560, { signal });
    await page.options.postQuiet(true);
    expect(log).toEqual([
      ["/api/host/summary", { signal }],
      ["/api/host/history?keys=gpu.0.util,host.cpu&rangeS=900", { signal }],
      ["/api/host/history?keys=gpu.0.util,gpu.2.util&fromS=1000&toS=4600", { signal }],
      ["/api/host/runs?rangeS=900", { signal }],
      ["/api/host/run?ref=3f9a0c51d2e7", { signal }],
      ["/api/host/events?rangeS=900", { signal }],
      ["/api/host/energy?edges=1000,4600&cards=0,2", { signal }],
      ["/api/host/reads", { signal }],
      ["/api/host/reads?fromS=1020&toS=4560", { signal }],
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

  describe("its address", () => {
    const REF = "3f9a0c51d2e7";
    const place = (overrides = {}) => ({ tab: "overview", detail: null, rangeS: 21_600, mode: "summary", figure: "power", ...overrides });
    const aRun = place({ tab: "runs", detail: { kind: "run", ref: REF }, rangeS: 3600 });
    const RUN_URL = `/?monitor=run&run=${REF}&from=runs&range=3600`;
    const aCard = place({ tab: "runs", detail: { kind: "card", index: 2 }, rangeS: 3600 });
    const CARD_URL = "/?monitor=card&card=2&from=runs&range=3600";
    const isOpen = ({ panel }) => !panel.classList.contains("hidden");

    // A page that listens, with the Monitor closed.
    function pageAt(url, options = {}) {
      const h = pageHarness({ url, ...options });
      h.manager.setupMonitorPanel();
      return h;
    }

    // The same with the Monitor opened by its button, and nothing noted yet.
    async function openPage(url = "/", options = {}) {
      const h = pageAt(url, options);
      await h.manager.openMonitorPanel();
      h.log.length = 0;
      h.browser.calls.length = 0;
      return h;
    }

    // As the page starts: its other parameter first.
    async function start(url, options) {
      const h = pageAt(url, options);
      const hasSession = h.manager.consumeSessionBootParam();
      await h.manager.openMonitorFromAddress({ hasSession });
      return h;
    }

    test("the button writes the shown tab into the entry, and foreign parameters stay", async () => {
      const { page, manager, browser } = pageAt("/?debug=1#top");
      await manager.openMonitorPanel();
      expect(browser.calls).toEqual([["replace", "/?debug=1&monitor=overview#top"]]);
      expect(page.openedAt).toBeUndefined();
      await manager.openMonitorPanel({ series: "host.cpu" });
      expect(browser.calls.at(-1)).toEqual(["replace", "/?debug=1&monitor=server#top"]);
      // Pressed again it changes nothing.
      await manager.openMonitorPanel();
      expect(browser.calls.length).toBe(2);
      manager.closeMonitorPanel();
      expect(browser.calls.at(-1)).toEqual(["replace", "/?debug=1#top"]);
      // The view shows the tab it had, and so says the address.
      await manager.openMonitorPanel();
      expect(browser.calls.at(-1)).toEqual(["replace", "/?debug=1&monitor=server#top"]);
      expect(browser.entries.length).toBe(1);
    });

    test("a change in the view replaces the entry and keeps its state; a detail adds one that says so", async () => {
      const { page, browser } = await openPage("/?debug=1", { state: { other: 1 } });
      page.options.onPlace(place({ tab: "runs", rangeS: 3600, mode: "cards", figure: "all" }), { added: false });
      expect(browser.calls).toEqual([["replace", "/?debug=1&monitor=runs&range=3600&cards=each&figure=all"]]);
      expect(browser.history.state).toEqual({ other: 1 });
      page.options.onPlace(aRun, { added: true });
      expect(browser.calls.at(-1)).toEqual(["add", `/?debug=1&${RUN_URL.slice(2)}`]);
      expect(browser.entries.map(({ state }) => state)).toEqual([{ other: 1 }, { monitorAdded: true }]);
      // Another reference of the same run: the entry is still the page's own.
      page.options.onPlace({ ...aRun, detail: { kind: "run", ref: "0b1c2d3e4f5a" } }, { added: false });
      expect(browser.calls.at(-1)[0]).toBe("replace");
      expect(browser.location.search).toContain("run=0b1c2d3e4f5a");
      expect(browser.entries.map(({ state }) => state)).toEqual([{ other: 1 }, { monitorAdded: true }]);
    });

    test("a figure of the toolbar leaves the detail and keeps the range; without one the detail stays", async () => {
      const { page, manager, browser } = await openPage();
      page.options.onPlace(aRun, { added: true });
      browser.calls.length = 0;
      await manager.openMonitorPanel();
      expect(browser.calls).toEqual([]);
      await manager.openMonitorPanel({ series: "host.cpu" });
      expect(browser.calls).toEqual([["replace", "/?monitor=server&range=3600"]]);
      // A new opening starts with the usual range.
      manager.closeMonitorPanel();
      await manager.openMonitorPanel();
      expect(browser.location.search).toBe("?monitor=server");
    });

    test("Back in a detail goes one step in the browser, once, and the view follows it", async () => {
      const { log, page, browser } = await openPage();
      page.options.onPlace(place({ tab: "runs", rangeS: 3600 }), { added: false });
      page.options.onPlace(aRun, { added: true });
      page.options.onPlace(aCard, { added: true });
      browser.calls.length = 0;
      page.options.onBack();
      page.options.onBack();
      expect(browser.calls).toEqual([["back"]]);
      // The view is told only when the browser has gone.
      expect(log).toEqual([]);
      browser.go(-1);
      expect(log).toEqual([["view goes to", aRun]]);
      page.options.onBack();
      expect(browser.calls).toEqual([["back"], ["back"]]);
      browser.go(-1);
      expect(log.at(-1)).toEqual(["view goes to", place({ tab: "runs", rangeS: 3600 })]);
      browser.go(1);
      expect(log.at(-1)).toEqual(["view goes to", aRun]);
      // Nothing was written on the way.
      expect(browser.calls).toEqual([["back"], ["back"]]);
      expect(browser.entries.map(({ url }) => url)).toEqual(["/?monitor=runs&range=3600", RUN_URL, CARD_URL]);
    });

    test("\"Close\" leaves every detail in one step, and the entry it ends on says what is shown", async () => {
      const { log, page, browser } = await openPage();
      page.options.onPlace(aRun, { added: true });
      page.options.onPlace(aCard, { added: true });
      expect(browser.entries.map(({ state }) => state)).toEqual([null, { monitorAdded: true }, { monitorAdded: true, monitorSteps: 2 }]);
      // Beside the detail the tab and the range could be changed.
      page.options.onPlace({ ...aCard, tab: "server", rangeS: 86_400 }, { added: false });
      browser.calls.length = 0;
      page.options.onBack({ closes: true, keeps: true });
      page.options.onBack({ closes: true, keeps: true });
      expect([browser.calls, log]).toEqual([[["go", -2]], []]);
      browser.go(-2);
      expect(log).toEqual([["view goes to", place({ tab: "server", rangeS: 86_400 })]]);
      expect(browser.calls.slice(1)).toEqual([["replace", "/?monitor=server&range=86400"]]);
      expect([browser.at, browser.entries.length]).toEqual([0, 3]);
      // Going forward and back in the browser itself follows the entries as they are.
      browser.go(1);
      expect(log.at(-1)).toEqual(["view goes to", aRun]);
      browser.go(-1);
      expect(log.at(-1)).toEqual(["view goes to", place({ tab: "server", rangeS: 86_400 })]);
      expect(browser.calls).toHaveLength(2);
    });

    test("one step back to the detail before keeps the tab and the range of now as well", async () => {
      const { log, page, browser } = await openPage();
      page.options.onPlace(aRun, { added: true });
      page.options.onPlace(aCard, { added: true });
      page.options.onPlace({ ...aCard, rangeS: 86_400 }, { added: false });
      browser.calls.length = 0;
      page.options.onBack({ closes: false, keeps: true });
      expect(browser.calls).toEqual([["back"]]);
      browser.go(-1);
      expect(log).toEqual([["view goes to", { ...aRun, rangeS: 86_400 }]]);
      expect(browser.location.search).toContain("range=86400");
      expect(browser.history.state).toEqual({ monitorAdded: true });
    });

    test("\"Close\" in a detail behind which there is only one from outside shows the tab, in the same entry", async () => {
      const { log, page, browser } = await start(RUN_URL);
      page.options.onPlace(aCard, { added: true });
      expect(browser.history.state).toEqual({ monitorAdded: true, monitorSteps: 0 });
      log.length = 0;
      browser.calls.length = 0;
      page.options.onBack({ closes: true, keeps: true });
      expect(browser.calls).toEqual([["replace", "/?monitor=runs&range=3600"]]);
      expect(log).toEqual([["view goes to", place({ tab: "runs", rangeS: 3600 })]]);
    });

    test("Back in a detail that was opened from outside shows the tab under it", async () => {
      const { log, page, browser } = await start(RUN_URL);
      expect(page.openedAt).toEqual(aRun);
      log.length = 0;
      page.options.onBack();
      expect(browser.calls).toEqual([["replace", "/?monitor=runs&range=3600"]]);
      expect(log).toEqual([["view goes to", place({ tab: "runs", rangeS: 3600 })]]);
    });

    test("an entry that the page added is known as its own after a reload too", async () => {
      const { log, page, browser } = await start(RUN_URL, { state: { monitorAdded: true } });
      log.length = 0;
      page.options.onBack();
      expect(browser.calls).toEqual([["back"]]);
      expect(log).toEqual([]);
    });

    test("a browser that refuses an entry: the view goes back to what the current one says", async () => {
      const { log, page, manager, browser } = await openPage("/?monitor=overview");
      browser.refuses = true;
      page.options.onPlace(aRun, { added: true });
      expect(browser.calls).toEqual([]);
      expect(log).toEqual([["view goes to", place()]]);
      expect(manager.monitorPlace).toEqual(place());
      // The next one is added as always.
      browser.refuses = false;
      page.options.onPlace(aRun, { added: true });
      expect(browser.calls).toEqual([["add", RUN_URL]]);
      expect(log).toHaveLength(1);
    });

    test("a second detail whose entry is refused: the first one stays, and Back leaves that one only", async () => {
      const { log, page, browser } = await openPage("/?monitor=overview");
      page.options.onPlace(aRun, { added: true });
      browser.refuses = true;
      page.options.onPlace(aCard, { added: true });
      expect(log).toEqual([["view goes to", aRun]]);
      browser.calls.length = 0;
      page.options.onBack();
      expect(browser.calls).toEqual([["back"]]);
      browser.go(-1);
      expect(log.at(-1)).toEqual(["view goes to", place()]);
    });

    test("a refused change of the current entry moves nothing", async () => {
      const { log, page, browser } = await openPage("/?monitor=overview");
      browser.refuses = true;
      page.options.onPlace(place({ tab: "runs" }), { added: false });
      expect([log, browser.calls, browser.location.search]).toEqual([[], [], "?monitor=overview"]);
    });

    test("where the view cannot show a place as it is named, the one it shows has the last word", async () => {
      const h = pageAt("/?monitor=overview&cards=7");
      let shown = place();
      const { createHostMonitorView } = h.page.window.HostMonitorView;
      h.page.window.HostMonitorView.createHostMonitorView = (options) => ({
        ...createHostMonitorView(options),
        open: () => options.onPlace(shown, { added: false }),
      });
      await h.manager.openMonitorFromAddress();
      expect(h.browser.calls).toEqual([["replace", "/?monitor=overview"]]);
      expect(h.manager.monitorPlace).toEqual(place());
      // A figure of the toolbar whose tab is not there.
      await h.manager.openMonitorPanel({ series: "host.cpu" });
      expect(h.browser.location.search).toBe("?monitor=overview");
      // One of the cards: only the view knows which of their charts it leads to.
      shown = place({ figure: "temperature" });
      await h.manager.openMonitorPanel({ series: "gpus.temp" });
      expect(h.browser.location.search).toBe("?monitor=overview&figure=temperature");
      expect(h.manager.monitorPlace).toEqual(shown);
      expect([h.browser.entries.length, h.log.filter(Array.isArray)]).toEqual([1, []]);
    });

    test("an address without a place leaves the open Monitor on its tab, and gets that place", async () => {
      const h = await openPage();
      h.browser.entries.unshift({ url: "/?debug=1", state: null });
      h.browser.at = 1;
      h.page.options.onPlace(aRun, { added: false });
      h.browser.calls.length = 0;
      h.browser.go(-1);
      expect(h.log).toEqual([["view goes to", place({ tab: "runs", rangeS: 3600 })]]);
      // In the same entry: a reload opens the Monitor there again.
      expect(h.browser.calls).toEqual([["replace", "/?debug=1&monitor=runs&range=3600"]]);
      expect([h.browser.at, h.browser.entries.length, h.browser.history.state]).toEqual([0, 2, null]);
      expect(isOpen(h)).toBe(true);
    });

    test("going back never opens a closed Monitor; the entry loses its parameters", async () => {
      const h = await openPage("/?debug=1");
      h.page.options.onPlace(aRun, { added: true });
      h.manager.closeMonitorPanel();
      expect(h.browser.location.search).toBe("?debug=1");
      h.log.length = 0;
      h.browser.calls.length = 0;
      h.browser.go(-1);
      expect(h.browser.calls).toEqual([["replace", "/?debug=1"]]);
      expect(h.log).toEqual([]);
      expect(isOpen(h)).toBe(false);
    });

    test("every way to close it removes its parameters and no other", async () => {
      const escape = { key: "Escape", preventDefault() {}, stopPropagation() {} };
      const ways = {
        "the window's own": [true, ({ manager }) => manager.closeFromWindow()],
        "a window that became too narrow": [
          true,
          ({ manager }) => {
            manager.isWindowedSurfaces = () => false;
            manager.reconcileSurfaceWindowsForViewport();
          },
        ],
        "the sheet's button": [false, ({ closeButton }) => closeButton.listeners.click()],
        "beside the sheet": [false, ({ backdrop }) => backdrop.listeners.click()],
        "Escape in the sheet": [false, ({ panel }) => panel.listeners.keydown(escape)],
        "a window over the sheet": [false, ({ manager }) => manager.closeOverlaySheetsForWindow()],
      };
      for (const [name, [windowed, close]] of Object.entries(ways)) {
        const h = await openPage("/?debug=1&q=a%20b#top", { windowed });
        h.page.options.onPlace(aRun, { added: true });
        close(h);
        expect([name, isOpen(h), h.browser.calls.at(-1)]).toEqual([name, false, ["replace", "/?debug=1&q=a%20b#top"]]);
      }
    });

    test("the page starts with the Monitor at the place of its address", async () => {
      const h = await start(CARD_URL);
      expect(isOpen(h)).toBe(true);
      expect(h.page.openedAt).toEqual(aCard);
      expect(h.browser.calls).toEqual([]);
      const without = await start("/?debug=1");
      expect(isOpen(without)).toBe(false);
      expect(without.log).toEqual([]);
      expect(without.browser.calls).toEqual([]);
    });

    test("an unknown tab and a reference that is not one count as left out", async () => {
      const unknown = await start("/?monitor=nowhere");
      expect(unknown.page.openedAt).toEqual(place());
      expect(unknown.browser.location.search).toBe("?monitor=overview");
      const malformed = await start("/?monitor=run&run=../x&from=server");
      expect(malformed.page.openedAt).toEqual(place({ tab: "server" }));
      expect(malformed.browser.location.search).toBe("?monitor=server");
    });

    test("an address of before opens where its tab went, and is written anew in the same entry", async () => {
      const each = { mode: "cards", figure: "all" };
      const cases = [
        ["measuring&range=3600", place({ tab: "runs", rangeS: 3600 }), "runs&range=3600"],
        ["cards", place(each), "overview&cards=each&figure=all"],
        ["cards&cards=2", place({ ...each, mode: 2 }), "overview&cards=2&figure=all"],
        // Which part of the tab is meant only the view has to know.
        ["services", place({ part: HostMonitorData.SERVICES_PLACE }), "overview"],
        ["events", place({ detail: { kind: "events" } }), "events&from=overview"],
        ["card&card=2&from=cards", place({ ...each, detail: { kind: "card", index: 2 } }), "card&card=2&from=overview&cards=each&figure=all"],
      ];
      for (const [old, shown, now] of cases) {
        const h = await start(`/?debug=1&monitor=${old}`);
        expect([old, h.page.openedAt]).toEqual([old, shown]);
        expect([old, h.browser.location.search]).toEqual([old, `?debug=1&monitor=${now}`]);
        expect([old, h.browser.entries.length]).toEqual([old, 1]);
      }
    });

    test("a session in the address wins on a phone; a desktop follows both", async () => {
      const phone = await start("/?session=abc&monitor=events&debug=1", { windowed: false });
      expect(phone.log).toEqual(["session abc"]);
      expect(isOpen(phone)).toBe(false);
      expect(phone.browser.location.search).toBe("?debug=1");
      const desktop = await start("/?session=abc&monitor=events&debug=1");
      expect(desktop.log.slice(0, 2)).toEqual(["session abc", "view made"]);
      expect(isOpen(desktop)).toBe(true);
      expect(desktop.page.openedAt).toEqual(place({ detail: { kind: "events" } }));
      expect(desktop.browser.location.search).toBe("?debug=1&monitor=events&from=overview");
      // Without a session a phone follows the address too.
      expect(isOpen(await start("/?monitor=events", { windowed: false }))).toBe(true);
    });

    test("it waits for the terminals, and what was done meanwhile counts", async () => {
      const waiting = (url) => {
        const h = pageAt(url);
        let started;
        h.manager.bootstrapPromise = new Promise((resolve) => {
          started = resolve;
        });
        return { ...h, started, opening: h.manager.openMonitorFromAddress() };
      };
      const first = waiting(RUN_URL);
      await settle();
      expect(first.log).toEqual([]);
      first.started();
      await first.opening;
      expect(first.page.openedAt).toEqual(aRun);

      // Opened and closed by hand before that: it stays closed.
      const second = waiting(RUN_URL);
      await second.manager.openMonitorPanel();
      second.manager.closeMonitorPanel();
      second.log.length = 0;
      second.started();
      await second.opening;
      expect(second.log).toEqual([]);
      expect(isOpen(second)).toBe(false);

      // Terminals that could not be started do not keep it closed.
      const third = pageAt(RUN_URL);
      third.manager.bootstrapPromise = Promise.reject(new Error("no terminal"));
      await third.manager.openMonitorFromAddress();
      expect(isOpen(third)).toBe(true);
    });

    test("a detail that took the focus keeps it", async () => {
      const h = pageAt(RUN_URL);
      const heading = h.control("heading");
      h.panel.contains = (el) => el === heading;
      const { createHostMonitorView } = h.page.window.HostMonitorView;
      h.page.window.HostMonitorView.createHostMonitorView = (options) => {
        const view = createHostMonitorView(options);
        return { ...view, open: () => heading.focus() };
      };
      await h.manager.openMonitorFromAddress();
      expect(h.doc.activeElement).toBe(heading);
      expect(h.log.filter((line) => line.startsWith("focus"))).toEqual(["focus heading"]);
    });

    test("a view that cannot be made is told once, and nothing opens", async () => {
      const h = await start("/?debug=1&monitor=events", { viewError: "a part is missing" });
      await h.manager.openMonitorPanel();
      expect(h.log).toEqual(["console: The Monitor did not load: a part is missing"]);
      expect(isOpen(h)).toBe(false);
      expect(h.browser.location.search).toBe("?debug=1");
    });

    test("the page reads it at its start, after the session", () => {
      const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
      const from = app.indexOf("\n  initAgentsOverview() {");
      const init = app.slice(from, app.indexOf("\n  }\n", from));
      const session = init.indexOf("const hasSession = this.consumeSessionBootParam();");
      expect(session).toBeGreaterThan(-1);
      expect(init.indexOf("this.openMonitorFromAddress({ hasSession })")).toBeGreaterThan(session);
    });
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
    const order = [
      "host-chart.js",
      "host-monitor-data.js",
      "host-monitor-tabs.js",
      "host-monitor-detail.js",
      "host-monitor-view-dom.js",
      "host-monitor-view-detail.js",
      "host-monitor-view.js",
      "app.js",
    ].map((src) => html.indexOf('<script src="/' + src));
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
    // Disk only while the server says how full its filesystems are.
    expect(body).toMatch(/"stat-disk"[^}]*"host\.volumes"/);
    expect(body).toMatch(/onVolumes: \(given\) => diskLink\.setLinked\(given\)/);
  });
});
