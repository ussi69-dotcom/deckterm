import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { describeAction } from "./feature-guide";
import { parseAddress } from "./host-monitor-detail";
import { READ_COLUMNS, readsDetail } from "./host-monitor-reads";
import { createHostMonitorView } from "./host-monitor-view";

const GIB = 1024 * 1024 * 1024;
const START_MS = 1_800_000_000_000;

const card = (index, overrides = {}) => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 10 * index,
  memoryUsedBytes: 12 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 100,
  powerLimitW: 300,
  tempC: 50 + index,
  tempLimitC: 90,
  ...overrides,
});
const NO_FIGURES = { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null, tempLimitC: null };

const answer = (overrides = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null,
  intervalMs: 5000,
  atMs: START_MS,
  stale: false,
  error: null,
  gpus: [card(0), card(1)],
  totals: {
    count: 2,
    utilPercent: 5,
    busyCount: 1,
    memoryUsedBytes: 24 * GIB,
    memoryTotalBytes: 96 * GIB,
    powerW: 200,
    powerLimitW: 600,
    hottestC: 51,
    hottestIndex: 1,
  },
  host: { cpuPercent: 32, memoryUsedBytes: 42 * GIB, memoryTotalBytes: 128 * GIB, load1: 3.24 },
  mayQuiet: true,
  ...overrides,
});
// In a pause that began while the reader ran: the server keeps every figure of the cards as
// it was read last, with the time of that reading, and knows of no holder.
const paused = (overrides = {}) => answer({ quiet: true, quietState: "on", ...overrides });
// From a server that was started in a pause: nothing was ever read.
const pausedFromStart = (overrides = {}) =>
  paused({
    atMs: null,
    gpus: [card(0, NO_FIGURES), card(1, NO_FIGURES)],
    totals: { count: 2, utilPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, powerW: null, powerLimitW: null, hottestC: null, hottestIndex: null },
    ...overrides,
  });

const reply = (status, body) => ({ ok: status < 400, status, json: async () => body });
const settle = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

// Just enough of a page for the view: elements with children, classes,
// attributes, a style, listeners, focus and scrolling.
class FakeElement {
  constructor(tagName, ownerDocument) {
    this.tagName = tagName;
    this.ownerDocument = ownerDocument;
    this.parent = null;
    this.children = [];
    this.dataset = {};
    this.attributes = {};
    this.style = { setProperty: (name, value) => (this.style[name] = value) };
    this.listeners = {};
    this.className = "";
    this.text = "";
    this.title = "";
    this.value = "";
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.scrolledInto = 0;
    // Set by a test that is about heights.
    this.offsetHeight = 0;
    this.clientHeight = 0;
    this.scrollHeight = 0;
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
    this.children = [];
    this.text = value;
  }
  append(...nodes) {
    // One that stands somewhere else leaves that place, as in a page.
    for (const node of nodes) {
      if (node.parent) node.remove();
      node.parent = this;
      this.children.push(node);
    }
  }
  replaceChildren(...nodes) {
    this.children = [];
    this.append(...nodes);
  }
  remove() {
    this.parent.children = this.parent.children.filter((child) => child !== this);
    this.parent = null;
  }
  insertBefore(node, next) {
    if (node.parent) node.remove();
    node.parent = this;
    this.children.splice(next ? this.children.indexOf(next) : this.children.length, 0, node);
  }
  setAttribute(name, value) {
    this.attributes[name] = String(value);
  }
  getAttribute(name) {
    return this.attributes[name] ?? null;
  }
  addEventListener(type, fn) {
    (this.listeners[type] ||= []).push(fn);
  }
  contains(node) {
    return node === this || this.children.some((child) => child.contains(node));
  }
  focus() {
    this.ownerDocument.activeElement = this;
    this.fire("focus", {}, false);
  }
  // Set by a test that is about places.
  rect = { top: 0, bottom: 0 };
  getBoundingClientRect() {
    return this.rect;
  }
  scrollIntoView({ block }) {
    this.scrolledInto += 1;
    this.scrolledTo = block;
  }
  // Runs the listeners from here up to the root, as a page does.
  fire(type, event = {}, bubbles = true) {
    let stopped = false;
    const full = {
      type,
      target: this,
      preventDefault() {},
      stopPropagation() {
        stopped = true;
      },
      ...event,
    };
    for (let node = this; node && !stopped; node = bubbles ? node.parent : null) {
      for (const fn of node.listeners[type] || []) fn(full);
    }
    return { stopped };
  }
  find(className) {
    return this.children.flatMap((child) => [
      ...(child.classList.contains(className) ? [child] : []),
      ...child.find(className),
    ]);
  }
}

const range = (count, fn) => Array.from({ length: count }, (_, i) => fn(i));

// The server's answer to edges and cards. watts(fromS), read(fromS, toS): the power of
// all cards in the stretch that begins then, and how many seconds of it were read; cards:
// the power of one that is asked for, read as long as the rest.
function energyOf({ watts = () => 200, read = (fromS, toS) => toS - fromS, card: ofCard = () => 100 } = {}) {
  const figure = (power, coveredS, lengthS) => {
    const whole = coveredS > 0 && coveredS * 100 >= lengthS * 90;
    const energyWh = coveredS > 0 ? Math.round((power * (whole ? lengthS : coveredS)) / 36) / 100 : null;
    return { energyWh, coveredS, whole };
  };
  return (edges, cards) => {
    const spans = edges.slice(1).map((toS, i) => ({ fromS: edges[i], toS, coveredS: read(edges[i], toS) }));
    const coveredS = spans.reduce((sum, span) => sum + span.coveredS, 0);
    const lengthS = edges.at(-1) - edges[0];
    const mean = spans.reduce((sum, span) => sum + watts(span.fromS) * span.coveredS, 0) / Math.max(1, coveredS);
    return reply(200, {
      atS: edges.at(-1),
      stretches: spans.map(({ fromS, toS, coveredS: own }) => ({
        fromS,
        toS,
        all: figure(watts(fromS), own, toS - fromS),
        cards: cards.map((index) => ({ index, ...figure(ofCard(index), own, toS - fromS) })),
      })),
      all: { ...figure(mean, coveredS, lengthS), lengthS },
      cards: cards.map((index) => ({ index, ...figure(ofCard(index), coveredS, lengthS), lengthS })),
    });
  };
}

// summaries, quietReplies: taken in order, the last one repeats; each may be a
// function, an Error or a promise. Time moves only by advance().
// runs(rangeS, count): the answer to a request for the runs; without it the view
// is given no way to ask for them.
// events(rangeS, count): the same for what happened.
// run(ref, count): the same for one run by its reference.
// spans(keys, fromS, toS, count): the same for the history between two moments.
// reads(count), readsWindow(fromS, toS, count): the same for what the Monitor reads, now and
// between two moments.
// services(count), service(name, count): the same for the services that the host defines and for
// one of them; look(name, count), act(asked, count): for what an action would do, and for it.
// energy(edges, cards, count): the answer about the energy, by default 100 W on each of
// two cards, all of it read; null: no way to ask for it.
// tab: the one open() opens on when it is not told another place; without it the view's own.
// place: the rest of that place.
// width: that of the element the view is in; without it the view does not know how wide it is.
function harness({ summaries = [reply(200, answer())], history = null, quietReplies = [], runs = null, run = null, spans = null, reads = null, readsWindow = null, events = null, energy = energyOf(), services = null, service = null, look = null, act = null, tab, place = {}, width } = {}) {
  const state = {
    nowMs: START_MS + 3000,
    hidden: false,
    timers: new Map(),
    summaries: 0,
    asked: [],
    askedRuns: [],
    runSignals: [],
    askedOne: [],
    oneSignals: [],
    askedSpans: [],
    spanSignals: [],
    askedReads: 0,
    readsSignals: [],
    askedWindows: [],
    windowSignals: [],
    // What the page was told: each place with whether a detail was added, and how often
    // somebody wanted to go back.
    places: [],
    backs: 0,
    // How the last one wanted to go back.
    lastBack: null,
    askedEvents: [],
    eventSignals: [],
    askedEnergy: [],
    energySignals: [],
    // How far the clock that nobody can set is ahead of the other one.
    steadyAheadMs: 0,
    askedServices: 0,
    askedService: [],
    looks: [],
    acts: [],
    notices: [],
    quiet: [],
    charts: [],
    states: [],
    signals: [],
  };
  const pressed = new Set();
  // What is listened for on the page itself: a press anywhere, and the rest only while a time is
  // being chosen by dragging.
  const listening = new Map([["pointerdown", pressed]]);
  const doc = {
    activeElement: null,
    createElement: (tag) => new FakeElement(tag, doc),
    addEventListener: (type, fn) => {
      if (!listening.has(type)) listening.set(type, new Set());
      listening.get(type).add(fn);
    },
    removeEventListener: (type, fn) => listening.get(type)?.delete(fn),
  };
  // What the page hears before the element that it happens on; says whether it goes on to that.
  const hear = (type, event = {}) => {
    let stopped = false;
    for (const fn of [...(listening.get(type) ?? [])]) fn({ type, preventDefault() {}, stopPropagation: () => (stopped = true), ...event });
    return !stopped;
  };
  const root = doc.createElement("div");
  root.clientWidth = width;
  const take = (list, at) => {
    const next = list[Math.min(at, list.length - 1)];
    if (next instanceof Error) throw next;
    return typeof next === "function" ? next() : next;
  };
  const historyFor = (keys) => ({
    t: [START_MS / 1000 - 12, START_MS / 1000 - 6, START_MS / 1000],
    stepS: 6,
    series: keys.map((key) => ({ key, avg: [1, 2, 3] })),
  });
  let nextTimer = 0;
  const view = createHostMonitorView({
    root,
    fetchSummary: async ({ signal } = {}) => {
      state.signals.push(signal);
      state.summaries += 1;
      return take(summaries, state.summaries - 1);
    },
    fetchHistory: async (keys, rangeS, { signal } = {}) => {
      state.signals.push(signal);
      state.asked.push([rangeS, keys]);
      return history ? history(keys, rangeS, state.asked.length) : reply(200, historyFor(keys));
    },
    fetchRuns:
      runs &&
      (async (rangeS, { signal } = {}) => {
        state.runSignals.push(signal);
        state.askedRuns.push(rangeS);
        return runs(rangeS, state.askedRuns.length);
      }),
    fetchRun:
      run &&
      (async (ref, { signal } = {}) => {
        state.oneSignals.push(signal);
        state.askedOne.push(ref);
        return run(ref, state.askedOne.length);
      }),
    fetchHistorySpan:
      spans &&
      (async (keys, fromS, toS, { signal } = {}) => {
        state.spanSignals.push(signal);
        state.askedSpans.push([keys, fromS, toS]);
        return spans(keys, fromS, toS, state.askedSpans.length);
      }),
    fetchReads:
      reads &&
      (async ({ signal } = {}) => {
        state.readsSignals.push(signal);
        state.askedReads += 1;
        return reads(state.askedReads);
      }),
    fetchReadsWindow:
      readsWindow &&
      (async (fromS, toS, { signal } = {}) => {
        state.windowSignals.push(signal);
        state.askedWindows.push([fromS, toS]);
        return readsWindow(fromS, toS, state.askedWindows.length);
      }),
    fetchEvents:
      events &&
      (async (rangeS, { signal } = {}) => {
        state.eventSignals.push(signal);
        state.askedEvents.push(rangeS);
        return events(rangeS, state.askedEvents.length);
      }),
    fetchEnergy:
      energy &&
      (async (edges, cards, { signal } = {}) => {
        state.energySignals.push(signal);
        state.askedEnergy.push({ edges, cards });
        return energy(edges, cards, state.askedEnergy.length);
      }),
    fetchServices:
      services &&
      (async () => {
        state.askedServices += 1;
        return services(state.askedServices);
      }),
    fetchService:
      service &&
      (async (name) => {
        state.askedService.push(name);
        return service(name, state.askedService.length);
      }),
    postServicePreview:
      look &&
      (async (name) => {
        state.looks.push(name);
        return look(name, state.looks.length);
      }),
    postServiceAct:
      act &&
      (async (asked) => {
        state.acts.push(asked);
        return act(asked, state.acts.length);
      }),
    postQuiet: async (quiet) => {
      state.quiet.push(quiet);
      return take(quietReplies, state.quiet.length - 1);
    },
    createChart: ({ el, onCursor }) => {
      const chart = {
        el,
        onCursor,
        inputs: [],
        highlights: [],
        resized: 0,
        destroyed: false,
        // Set by a test that drags over it.
        axis: null,
        timeAxis: () => chart.axis,
        setData: (input) => chart.inputs.push(input),
        highlight: (key) => chart.highlights.push(key),
        resize: () => {
          chart.resized += 1;
        },
        destroy: () => {
          chart.destroyed = true;
        },
      };
      state.charts.push(chart);
      return chart;
    },
    setTimer: (fn, ms) => {
      nextTimer += 1;
      state.timers.set(nextTimer, { fn, atMs: state.nowMs + ms });
      return nextTimer;
    },
    clearTimer: (id) => state.timers.delete(id),
    now: () => state.nowMs,
    steadyNow: () => state.nowMs + state.steadyAheadMs,
    isHidden: () => state.hidden,
    onState: (line) => state.states.push(line),
    onPlace: (place, { added }) => state.places.push([place, added]),
    onBack: (how) => {
      state.backs += 1;
      state.lastBack = how;
    },
    onNotice: (notice) => state.notices.push(notice),
  });
  const advance = async (ms) => {
    const end = state.nowMs + ms;
    for (;;) {
      const due = [...state.timers].filter(([, timer]) => timer.atMs <= end).sort((a, b) => a[1].atMs - b[1].atMs)[0];
      if (!due) break;
      state.timers.delete(due[0]);
      state.nowMs = due[1].atMs;
      due[1].fn();
      await settle();
    }
    state.nowMs = end;
  };
  // Overview has lanes of its own, made of the same elements as the band on Runs: these
  // are found by lanes() alone.
  const lanes = (name) => (root.find("host-monitor-overview-lanes")[0]?.find("host-monitor-" + name) ?? []);
  const all = (name) => {
    const ofOverview = lanes(name);
    return root.find("host-monitor-" + name).filter((el) => !ofOverview.includes(el));
  };
  const one = (name) => all(name)[0];
  const panel = (series) => all("panel").find((el) => el.dataset.series === series);
  const click = async (el) => {
    // Nobody can press what stands on a tab that is not shown.
    const away = all("tabpanel").find((shown) => shown.hidden && shown.contains(el));
    if (away) throw new Error(`pressed on the hidden tab ${away.dataset.tab}: ${el.className}`);
    el.fire("click");
    await settle();
  };
  // The cases are about a quarter of an hour: that range is chosen as the view opens, unless
  // the place that is asked for has one of its own. An open view keeps the range it has.
  const open = async (options = tab && { tab }) => {
    const opens = root.children.length === 0;
    view.open(opens ? { ...options, place: { rangeS: 900, ...place, ...options?.place } } : options);
    await settle();
  };
  const show = async (id) => {
    view.showTab(id);
    await settle();
  };
  // A choice in a menu, by its button and its entry, as a person makes it.
  const pick = async (menu, label) => {
    await click(one(menu).find("host-monitor-menu-button")[0]);
    const entry = one(menu).find("host-monitor-menu-item").find((el) => el.textContent === label);
    if (!entry) throw new Error(`the menu ${menu} has no "${label}"`);
    await click(entry);
  };
  // What stands on a menu's button.
  const chosenIn = (menu) => one(menu).find("host-monitor-menu-words")[0].textContent;
  const pressOn = (target) => {
    for (const fn of [...pressed]) fn({ target });
  };
  // The button of a range, or its entry in the menu that has those without one.
  const rangeButton = (label) =>
    [...all("range"), ...one("other-ranges").find("host-monitor-menu-item")].find((el) => el.textContent === label);
  const chartOf = (series) => state.charts.find((chart) => panel(series).contains(chart.el));
  return { state, doc, root, view, advance, one, all, lanes, panel, click, open, show, pick, chosenIn, pressed, pressOn, listening, hear, rangeButton, chartOf };
}

// A page that opens on the tab the parts of a case live on.
const onTab = (tab) => (options) => harness({ tab, ...options });
const [onOverview, onRuns, onServer] = ["overview", "runs", "server"].map(onTab);
// Overview with every card in all four of the cards' charts.
const EACH_IN_ALL = { mode: "cards", figure: "all" };
const CHARTS = { tab: "overview", place: EACH_IN_ALL };
const onCharts = (options) => harness({ ...CHARTS, ...options });
// The events over Overview: a view that does not know how wide it is has no room beside it.
const EVENTS = { tab: "overview", detail: { kind: "events" } };
const onEvents = (options) => harness({ place: EVENTS, ...options });
const toEvents = async (page) => {
  page.view.goTo(EVENTS);
  await settle();
};

// The cards of Overview: each with its busy share, its note, and all that is read out of it.
const cardsOf = (page) => page.all("overview-card");
const busyOf = (page) => page.all("overview-busy").map((el) => el.textContent);
const cardNotes = (page) => page.all("overview-note").map((el) => el.textContent);
// A menu's button, and an entry by its label: undefined while the menu has none like that.
const menuButton = (page, menu) => page.one(menu).find("host-monitor-menu-button")[0];
const entryIn = (page, menu, label) => page.one(menu).find("host-monitor-menu-item").find((el) => el.textContent === label);
const readsEntry = (page) => entryIn(page, "more", "Data sources");
// The switch for the reader: "Resume" on the line while it is paused, else in the menu "More".
const switchOf = (page) => (page.one("resume").hidden ? entryIn(page, "more", "Pause GPU sampling") : page.one("resume"));
const switchText = (page) => {
  const el = switchOf(page);
  return el && (el.getAttribute("aria-label") ?? el.textContent);
};
const spokenOf = (page) => cardsOf(page).map((el) => el.getAttribute("aria-label").replace(/ Opens this card\.$/, ""));

const SERVER_KEYS = ["host.cpu", "host.mem", "host.load"];
// What Overview asks for beside the engines' lines.
const TOTAL_POWER = "gpus.power";
const cardKeys = (...cards) =>
  ["util", "mem", "temp", "power"].flatMap((figure) => cards.map((index) => `gpu.${index}.${figure}`));

describe("asking the server", () => {
  test("the summary first, then 15 minutes of history for the cards it names", async () => {
    const { state, open, show } = onCharts();
    await open();
    expect(state.summaries).toBe(1);
    expect(state.asked).toEqual([[900, cardKeys(0, 1)]]);
    await show("server");
    expect(state.asked.slice(1)).toEqual([[900, SERVER_KEYS]]);
  });

  test("both again every sample interval, one request at a time", async () => {
    const { state, open, advance } = onCharts();
    await open();
    await advance(15_000);
    expect(state.summaries).toBe(4);
    expect(state.asked.length).toBe(4);
  });

  test("the pace is the server's own interval, from its first answer on", async () => {
    const slow = onCharts({ summaries: [reply(200, answer({ intervalMs: 20_000 }))] });
    await slow.open();
    await slow.advance(19_000);
    expect(slow.state.summaries).toBe(1);
    await slow.advance(1000);
    expect(slow.state.summaries).toBe(2);
    await slow.advance(20_000);
    expect(slow.state.summaries).toBe(3);

    // The first pause was planned before the server had said its interval.
    const fast = onCharts({ summaries: [reply(200, answer({ intervalMs: 1000 }))] });
    await fast.open();
    await fast.advance(1000);
    expect([fast.state.summaries, fast.state.asked.length]).toEqual([2, 2]);
    await fast.advance(2000);
    expect([fast.state.summaries, fast.state.asked.length]).toEqual([4, 4]);
    expect(fast.state.timers.size).toBe(1);
  });

  test("minutes are asked for every minute, quarters every five", async () => {
    const { state, open, advance, click, rangeButton } = onCharts();
    await open();
    for (const [label, seconds, refreshMs] of [
      ["24 h", 86_400, 60_000],
      ["7 days", 604_800, 300_000],
    ]) {
      state.asked.length = 0;
      await click(rangeButton(label));
      expect(state.asked.map(([asked]) => asked)).toEqual([seconds]);
      await advance(refreshMs - 5000);
      expect(state.asked.length).toBe(1);
      await advance(5000);
      expect(state.asked.length).toBe(2);
    }
  });

  test("eight cards make two requests", async () => {
    const { state, open } = onCharts({ summaries: [reply(200, answer({ gpus: range(8, (i) => card(i)) }))] });
    await open();
    expect(state.asked.map(([, keys]) => keys.length)).toEqual([16, 16]);
  });

  test("a hidden page asks nothing, and at once what is due when it is seen again", async () => {
    const { state, view, open, advance, click, rangeButton } = onCharts();
    const wake = async () => {
      view.wake();
      await settle();
    };
    // Nothing is open yet.
    await wake();
    expect([state.summaries, state.timers.size]).toEqual([0, 0]);
    await open();
    await click(rangeButton("30 days"));
    state.hidden = true;
    state.summaries = 0;
    state.asked.length = 0;
    // Seen again in the middle of an interval.
    await advance(3_602_000);
    await wake();
    expect([state.summaries, state.asked.length]).toEqual([0, 0]);
    state.hidden = false;
    await wake();
    expect([state.summaries, state.asked.length]).toEqual([1, 1]);
    // The next interval starts here, and history that is not due is left alone.
    expect(state.timers.size).toBe(1);
    await advance(4000);
    expect(state.summaries).toBe(1);
    await advance(1000);
    expect([state.summaries, state.asked.length]).toEqual([2, 1]);
  });

  test("being seen again never leaves a second timer or a second request", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, view, open } = onCharts({ summaries: [slow, reply(200, answer()), reply(403, {})] });
    await open();
    for (let i = 0; i < 2; i += 1) {
      view.wake();
      expect([state.timers.size, state.summaries]).toEqual([1, 1]);
    }
    release(reply(200, answer()));
    await settle();
    view.wake();
    view.wake();
    expect([state.timers.size, state.summaries]).toEqual([1, 2]);
    await settle();
    expect(state.timers.size).toBe(1);

    // Closed, then refused for good.
    const quiet = async (summaries) => {
      const asked = state.asked.length;
      view.wake();
      await settle();
      expect([state.timers.size, state.summaries, state.asked.length]).toEqual([0, summaries, asked]);
    };
    view.close();
    await quiet(2);
    await open();
    expect(state.states.at(-1).kind).toBe("ended");
    await quiet(3);
  });

  test("a history request still on its way is not sent again, while the summary keeps its own pace", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, open, advance } = onCharts({
      history: (keys, _range, count) =>
        count === 1 ? slow : reply(200, { t: [1], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) }),
    });
    await open();
    await advance(20_000);
    expect(state.asked.length).toBe(1);
    expect(state.summaries).toBe(5);
    release(reply(200, { t: [1], stepS: 6, series: [] }));
    await settle();
    await advance(5000);
    expect(state.asked.length).toBe(2);
  });

  test("a new range gives up the request on its way and drops its answer", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, open, click, rangeButton, chartOf } = onCharts({
      history: (keys, _range, count) =>
        count === 1 ? slow : reply(200, { t: [7], stepS: 60, series: keys.map((key) => ({ key, avg: [1] })) }),
    });
    await open();
    await click(rangeButton("6 h"));
    expect(state.signals[1].aborted).toBe(true);
    release(reply(200, { t: [1], stepS: 6, series: [] }));
    await settle();
    expect(chartOf("gpus.util").inputs.map((input) => input.t)).toEqual([[7]]);
  });

  test("closing ends every timer and request, destroys the charts and empties the container", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, root, view, open, advance } = onCharts({ history: () => slow });
    await open({ series: "gpus.temp" });
    view.close();
    expect(state.timers.size).toBe(0);
    expect(root.children).toEqual([]);
    expect(state.charts.length).toBe(7);
    expect(state.charts.every((chart) => chart.destroyed)).toBe(true);
    expect(state.signals.at(-1).aborted).toBe(true);
    release(reply(200, { t: [1], stepS: 6, series: [] }));
    await settle();
    await advance(60_000);
    expect(state.summaries).toBe(1);
    expect(state.charts.every((chart) => chart.inputs.length === 0)).toBe(true);
    // Closing twice is harmless, and it can be opened again.
    view.close();
    await open();
    expect(state.summaries).toBe(2);
  });

  test("opening it twice changes nothing but the panel that is shown", async () => {
    const { state, open, panel, all } = onCharts();
    await open();
    await open({ series: "host.mem" });
    expect(state.summaries).toBe(1);
    expect(all("panel").length).toBe(8);
    expect(panel("host.mem").scrolledInto).toBe(1);
  });
});

describe("when the server says no", () => {
  const refusals = [
    ["HTTP 401", reply(401, {}), "The Monitor is not available for this sign-in."],
    ["HTTP 403", reply(403, {}), "The Monitor is not available for this sign-in."],
    ["enabled: false", reply(200, { enabled: false }), "The host monitor is off on this server."],
  ];
  for (const [name, refusal, text] of refusals) {
    test(name + " leaves one plain line and asks nothing any more", async () => {
      const { state, root, view, open, advance } = harness({ summaries: [reply(200, answer()), refusal] });
      await open();
      await advance(5000);
      expect(root.textContent).toBe(text);
      expect(state.states.at(-1)).toMatchObject({ kind: "ended", text });
      expect(state.timers.size).toBe(0);
      expect(state.charts.every((chart) => chart.destroyed)).toBe(true);
      view.close();
      await open();
      await advance(60_000);
      expect(state.summaries).toBe(2);
      expect(root.textContent).toBe(text);
    });
  }

  test("a refused history request and a refused pause count too", async () => {
    const first = onCharts({ history: () => reply(403, {}) });
    await first.open();
    expect(first.root.textContent).toBe("The Monitor is not available for this sign-in.");
    const second = onCharts({ summaries: [reply(200, paused())], quietReplies: [reply(403, {})] });
    await second.open();
    await second.click(switchOf(second));
    await second.click(second.one("confirm-pause"));
    expect(second.root.textContent).toBe("The Monitor is not available for this sign-in.");
  });
});

describe("what the charts of the cards show", () => {
  test("the menu of the cards picks one for the charts, and all of them again", async () => {
    const { state, open, pick, chosenIn, chartOf, show } = onCharts();
    await open();
    expect(chosenIn("cards-menu")).toBe("Each card");
    state.asked.length = 0;
    await pick("cards-menu", "GPU 1");
    expect(chosenIn("cards-menu")).toBe("GPU 1");
    expect(state.asked).toEqual([[900, cardKeys(1)]]);
    expect(chartOf("gpus.temp").inputs.at(-1).series.map((line) => line.key)).toEqual(["gpu.1.temp"]);
    await show("server");
    expect(chartOf("host.cpu").inputs.at(-1).series.map((line) => line.key)).toEqual(["host.cpu"]);
    await show("overview");
    await pick("cards-menu", "Each card");
    expect(state.asked.at(-1)).toEqual([900, cardKeys(0, 1)]);
  });

  test("one line for all cards together, and the value of the one that is chosen", async () => {
    const { state, open, pick, chartOf, panel } = onCharts();
    await open();
    await pick("cards-menu", "All together");
    expect(state.asked.at(-1)[1]).toEqual(["gpus.util", "gpus.mem", "gpus.temp", "gpus.power"]);
    expect(chartOf("gpus.util").inputs.at(-1).series.map((line) => line.key)).toEqual(["gpus.util"]);
    await pick("cards-menu", "GPU 0");
    expect(panel("gpus.util").find("host-monitor-panel-value")[0].textContent).toBe("GPU 0 · 0%");
  });

  test("two menus in the head of the part, each with what is chosen on its button", async () => {
    const page = onOverview();
    await page.open();
    const head = page.one("overtime-head");
    expect(head.children.map((el) => el.textContent || el.className)[0]).toBe("The cards over time");
    const entries = (menu) => page.one(menu).find("host-monitor-menu-item").map((el) => [el.textContent, el.getAttribute("role"), el.getAttribute("aria-checked")]);
    expect(entries("figure-menu")).toEqual(
      ["Power", "Busy", "Memory", "Temperature", "All four"].map((label, place) => [label, "menuitemradio", String(place === 0)]),
    );
    expect(entries("cards-menu")).toEqual(
      ["All together", "Each card", "GPU 0", "GPU 1"].map((label, place) => [label, "menuitemradio", String(place === 0)]),
    );
    expect(["figure-menu", "cards-menu"].map((menu) => page.one(menu).find("host-monitor-menu-button")[0].getAttribute("aria-label"))).toEqual([
      "Figure: Power", "Cards: All together",
    ]);
  });

  test("a figure: its chart alone in the whole width, and only its lines are asked for", async () => {
    const page = onOverview();
    await page.open();
    const shown = () => page.one("gpu-panels").children.filter((el) => !el.hidden).map((el) => el.dataset.series);
    expect([shown(), page.one("gpu-panels").dataset.count, page.state.asked]).toEqual([["gpus.power"], "1", [[900, [TOTAL_POWER]]]]);
    const { resized } = page.chartOf("gpus.temp");
    await page.pick("figure-menu", "Temperature");
    expect([shown(), page.state.asked.at(-1)]).toEqual([["gpus.temp"], [900, ["gpus.temp"]]]);
    // It was built while it was hidden, without a width.
    expect(page.chartOf("gpus.temp").resized).toBe(resized + 1);
    expect(page.chartOf("gpus.temp").inputs.at(-1).series.map(({ key }) => key)).toEqual(["gpus.temp"]);
    await page.pick("figure-menu", "All four");
    expect([shown(), page.one("gpu-panels").dataset.count]).toEqual([["gpus.util", "gpus.mem", "gpus.temp", "gpus.power"], "4"]);
    expect(page.state.asked.at(-1)[1]).toEqual(["gpus.util", "gpus.mem", "gpus.temp", "gpus.power"]);
    // Told as one place each time, and as no new entry.
    expect(page.state.places.map(([{ figure, mode }, added]) => [figure, mode, added])).toEqual([["temperature", "summary", false], ["all", "summary", false]]);
    // What is chosen already changes nothing.
    const asked = page.state.asked.length;
    await page.pick("figure-menu", "All four");
    expect([page.state.asked.length, page.state.places.length]).toEqual([asked, 2]);
  });

  test("the lines of the cards and of the engines are one request up to sixteen, and then two", async () => {
    const list = [8000, 8001].map((port, index) => ({
      id: `c:${port}`, kind: "container", container: null, account: "root", own: false, startedAtS: null, engine: "vLLM", model: `example-org/model-${port}`,
      program: "python3", settings: [], enginePort: port, cards: [{ index, memoryUsedBytes: GIB, processes: 1 }],
    }));
    const engines = list.map(({ id, enginePort }) => ({
      holderId: id, port: enginePort, requestsRunning: 1, requestsWaiting: 0, tokensOutPerS: 100, tokensInPerS: 1, firstTokenS: 0.2, cachePercent: 1,
    }));
    const summary = answer({ gpus: range(4, (index) => card(index)), holders: { atMs: START_MS, list }, engines });
    const page = harness({ summaries: [reply(200, summary)], tab: "overview", place: { mode: "cards" } });
    await page.open();
    const sizes = () => page.state.asked.map(([, keys]) => keys.length);
    expect(sizes()).toEqual([6]);
    page.state.asked.length = 0;
    await page.pick("figure-menu", "All four");
    expect(sizes()).toEqual([16, 2]);
  });

  test("an enlarged chart ends with the figure it is of, and stays with all four", async () => {
    const page = onOverview();
    await page.open();
    await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
    // The menus stay with it.
    expect([page.one("overtime").hidden, page.one("overview-now").hidden]).toEqual([false, true]);
    await page.pick("figure-menu", "All four");
    expect(page.one("view").dataset.enlarged).toBe("true");
    expect(page.all("panel").filter((el) => !el.hidden)).toEqual([page.panel("gpus.power")]);
    await page.pick("figure-menu", "Busy");
    expect([page.one("view").dataset.enlarged, page.panel("gpus.util").hidden, page.panel("gpus.power").hidden]).toEqual(["false", false, true]);
  });

  test("hover or focus on a card brings its lines forward in all four charts", async () => {
    const page = onCharts();
    const { open, chartOf } = page;
    await open();
    const [, own] = cardsOf(page);
    own.fire("mouseenter");
    for (const figure of ["util", "mem", "temp", "power"]) {
      expect(chartOf("gpus." + figure).highlights).toEqual([`gpu.1.${figure}`]);
    }
    expect(chartOf("host.cpu").highlights).toEqual([]);
    own.fire("mouseleave");
    expect(chartOf("gpus.util").highlights).toEqual(["gpu.1.util", null]);
    own.focus();
    expect(chartOf("gpus.util").highlights.at(-1)).toBe("gpu.1.util");
    own.fire("blur");
    expect(chartOf("gpus.util").highlights.at(-1)).toBeNull();
  });

  test("cards with limits of their own: the highlighted card's limit is drawn", async () => {
    const page = onCharts({
      summaries: [reply(200, answer({ gpus: [card(0), card(1, { powerLimitW: 250 })] }))],
    });
    const { open, chartOf, panel } = page;
    await open();
    const named = () => panel("gpus.power").find("host-monitor-limit")[0];
    expect(chartOf("gpus.power").inputs.at(-1).limits).toEqual([]);
    expect(named().hidden).toBe(true);
    cardsOf(page)[1].fire("mouseenter");
    expect(chartOf("gpus.power").inputs.at(-1)).toMatchObject({
      limits: [{ value: 250, label: "" }],
      highlight: "gpu.1.power",
    });
    expect([named().hidden, named().textContent]).toEqual([false, "GPU 1: limit 250 W"]);
    cardsOf(page)[1].fire("mouseleave");
    expect(chartOf("gpus.power").inputs.at(-1)).toMatchObject({ limits: [], highlight: null });
  });

  test("a refresh while a card is highlighted leaves the server's lines as they are", async () => {
    const page = onCharts();
    const { open, all, chartOf, advance, show } = page;
    await open();
    cardsOf(page)[1].fire("mouseenter");
    await advance(5000);
    expect(chartOf("gpus.util").inputs.at(-1).highlight).toBe("gpu.1.util");
    // Also the energy's lines point at a card, and those stand beside them.
    await show("server");
    all("legend-entry").find((el) => el.textContent.includes("GPU 1") && el.parent.parent.dataset.series === "gpus.energy").fire("mouseenter");
    await advance(5000);
    for (const series of SERVER_KEYS) expect(chartOf(series).inputs.at(-1).highlight).toBeNull();
  });
});

describe("a menu", () => {
  const opener = (page, name) => page.one(name).find("host-monitor-menu-button")[0];
  const listOf = (page, name) => page.one(name).find("host-monitor-menu-list")[0];
  const isOpen = (page, name) => {
    expect(opener(page, name).getAttribute("aria-expanded")).toBe(String(!listOf(page, name).hidden));
    return !listOf(page, name).hidden;
  };
  // A key where the keyboard is: what has it then, and whether the page scrolls with it.
  const press = (page, key, more = {}) => {
    let prevented = false;
    page.doc.activeElement.fire("keydown", { key, preventDefault: () => (prevented = true), ...more });
    return [page.doc.activeElement.textContent, prevented];
  };

  test("its button says what it opens, and a press opens it at the chosen entry and closes it again", async () => {
    const page = onOverview();
    await page.open();
    const [button, list] = [opener(page, "figure-menu"), listOf(page, "figure-menu")];
    expect([button.tagName, button.getAttribute("aria-haspopup"), button.getAttribute("aria-controls"), isOpen(page, "figure-menu")]).toEqual(["button", "menu", list.id, false]);
    expect([list.getAttribute("role"), list.getAttribute("aria-label")]).toEqual(["menu", "Figure"]);
    await page.pick("figure-menu", "Memory");
    expect([isOpen(page, "figure-menu"), page.doc.activeElement === button]).toEqual([false, true]);
    await page.click(button);
    expect([isOpen(page, "figure-menu"), page.doc.activeElement.textContent]).toEqual([true, "Memory"]);
    await page.click(button);
    expect(isOpen(page, "figure-menu")).toBe(false);
  });

  test("the arrow keys, Home and End go through it and around; none of them chooses", async () => {
    const page = onOverview();
    await page.open();
    opener(page, "figure-menu").focus();
    // Closed it is opened by them, from its end by the one that goes up.
    expect(press(page, "ArrowUp")).toEqual(["All four", true]);
    for (const [key, to] of [["ArrowDown", "Power"], ["ArrowDown", "Busy"], ["End", "All four"], ["ArrowUp", "Temperature"], ["Home", "Power"], ["ArrowUp", "All four"]]) {
      expect([key, ...press(page, key)]).toEqual([key, to, true]);
    }
    // With a modifier they are the browser's.
    expect(press(page, "ArrowDown", { altKey: true })).toEqual(["All four", false]);
    expect([page.chosenIn("figure-menu"), page.state.places]).toEqual(["Power", []]);
    page.doc.activeElement.fire("click");
    await settle();
    expect([isOpen(page, "figure-menu"), page.chosenIn("figure-menu"), page.doc.activeElement === opener(page, "figure-menu")]).toEqual([false, "All four", true]);
  });

  test("Escape closes it alone and gives the keyboard back; so does the Tab key, which goes on from there", async () => {
    const page = onOverview({ place: { detail: { kind: "card", index: 0 } }, width: 1240 });
    await page.open();
    for (const [key, stopped] of [["Escape", true], ["Tab", false]]) {
      const button = opener(page, "cards-menu");
      button.focus();
      press(page, "ArrowDown");
      expect(isOpen(page, "cards-menu")).toBe(true);
      expect(page.doc.activeElement.fire("keydown", { key }).stopped).toBe(stopped);
      expect([key, isOpen(page, "cards-menu"), page.doc.activeElement === button, page.state.backs]).toEqual([key, false, true, 0]);
    }
    // The next one is for what is open behind it.
    press(page, "Escape");
    expect(page.state.backs).toBe(1);
  });

  test("one is open at a time, a press outside closes it, and nothing listens for that while none is", async () => {
    const page = onOverview();
    await page.open();
    expect(page.pressed.size).toBe(0);
    await page.click(opener(page, "figure-menu"));
    page.pressOn(listOf(page, "figure-menu"));
    expect([isOpen(page, "figure-menu"), page.pressed.size]).toEqual([true, 1]);
    await page.click(opener(page, "cards-menu"));
    expect([isOpen(page, "figure-menu"), isOpen(page, "cards-menu"), page.pressed.size]).toEqual([false, true, 1]);
    const elsewhere = page.doc.createElement("textarea");
    elsewhere.focus();
    page.pressOn(elsewhere);
    // The keyboard stays where the press put it.
    expect([isOpen(page, "cards-menu"), page.pressed.size, page.doc.activeElement === elsewhere]).toEqual([false, 0, true]);
    await page.click(opener(page, "cards-menu"));
    page.view.close();
    expect(page.pressed.size).toBe(0);
  });

  test("it is moved to the left as far as it would leave the Monitor, and no further", async () => {
    const page = onOverview();
    await page.open();
    const [button, list, around] = [opener(page, "cards-menu"), listOf(page, "cards-menu"), page.one("tab-content")];
    around.clientWidth = 390;
    around.rect = { left: 0 };
    for (const [left, right, moved] of [[100, 250, "0px"], [300, 450, "-68px"], [20, 600, "-12px"]]) {
      list.rect = { left, right };
      await page.click(button);
      expect([left, right, list.style.left]).toEqual([left, right, moved]);
      await page.click(button);
    }
  });

  test("a card that comes takes its place in an open menu, and the keyboard stays where it was", async () => {
    const page = onOverview({ summaries: [reply(200, answer({ gpus: [card(1)] })), reply(200, answer())] });
    await page.open();
    await page.pick("cards-menu", "GPU 1");
    opener(page, "cards-menu").focus();
    press(page, "ArrowDown");
    const held = page.doc.activeElement;
    await page.advance(5000);
    expect([page.doc.activeElement === held, page.chosenIn("cards-menu"), isOpen(page, "cards-menu")]).toEqual([true, "GPU 1", true]);
    expect(page.one("cards-menu").find("host-monitor-menu-item").map((el) => el.textContent)).toEqual(["All together", "Each card", "GPU 0", "GPU 1"]);
  });
});

describe("who holds the cards", () => {
  const engine = (overrides = {}) => ({
    id: "c:one",
    kind: "container",
    container: "3f2a9c1d7b4e",
    account: "root",
    own: false,
    startedAtS: START_MS / 1000 - 720,
    engine: "vLLM",
    model: "example-org/example-model-70b",
    program: "python3",
    settings: [{ name: "port", value: "8000" }],
    cards: [
      { index: 0, memoryUsedBytes: 41 * GIB, processes: 1 },
      { index: 1, memoryUsedBytes: 40 * GIB, processes: 1 },
    ],
    ...overrides,
  });
  const script = (overrides = {}) =>
    engine({
      id: "p:two",
      kind: "process",
      container: null,
      account: "demo",
      own: true,
      engine: null,
      model: null,
      program: "python",
      settings: [],
      cards: [{ index: 2, memoryUsedBytes: 6 * GIB, processes: 1 }],
      ...overrides,
    });
  // What the driver itself keeps on a card nobody uses.
  const gpus = range(4, (index) => card(index, { utilPercent: 0, memoryUsedBytes: 0.4 * GIB }));
  const held = (...list) => reply(200, answer({ gpus, holders: { atMs: START_MS, list } }));
  const notKnown = reply(200, answer({ gpus, holders: null }));
  // What Overview says of who holds each card, behind its figures.
  const lines = (page) => spokenOf(page).map((text) => text.replace(/^.*temperature [^,.]*(, )?/, "").replace(/ (Last reading|Missing since) .*$/, ""));
  // The part on Server: its one sentence, or null while it has rows.
  const noneOf = ({ one }) => (one("holders-none").hidden ? null : one("holders-none").textContent);
  const rowsOf = ({ all }) => all("holder");
  const seenText = (el) => (el.children.length ? el.children.filter(({ hidden }) => !hidden).map(seenText).join("") : el.textContent);
  const cells = (row) => row.children.filter(({ hidden }) => !hidden).map(seenText);

  test("a line for every card and a row per holder", async () => {
    const page = onServer({ summaries: [held(engine(), script())] });
    await page.open();
    const vllm = "held by vLLM · example-org/example-model-70b.";
    expect(lines(page)).toEqual([vllm, vllm, "held by python · demo.", "free."]);
    expect([page.one("holders").hidden, page.one("holders-title").textContent, noneOf(page)]).toEqual([false, "Processes on the cards", null]);
    expect(page.all("holder-head").filter(({ hidden }) => !hidden).map((el) => el.textContent)).toEqual([
      "Process", "Model", "Cards", "Memory", "Account", "Container", "Running", "Settings",
    ]);
    expect(rowsOf(page).map(cells)).toEqual([
      ["vLLM", "example-org/example-model-70b", "●GPU 0■GPU 12 of 4", "81 GiB", "root", "3f2a9c1d7b4e", "12 min", "port8000"],
      ["python", "n/a", "▲GPU 21 of 4", "6 GiB", "demoyou", "–", "12 min", ""],
    ]);
    expect(page.all("holder-own").map((el) => el.hidden)).toEqual([true, false]);
    // The full name where the cell cuts it.
    expect(page.all("holder-model")[0].title).toBe("example-org/example-model-70b");
  });

  test("a server that does not send the field: no line and no part of it", async () => {
    const page = onServer();
    await page.open();
    expect(lines(page)).toEqual([".", "."]);
    expect(page.one("holders").hidden).toBe(true);
  });

  test("not known: n/a for the cards; nobody: free; the part says which of the two it is", async () => {
    for (const [summaryReply, text, none] of [
      [notKnown, "held by n/a.", "Which processes are on the cards is not known now"],
      [held(), "free.", "No process is listed on the cards"],
    ]) {
      const page = onServer({ summaries: [summaryReply] });
      await page.open();
      expect(lines(page)).toEqual([text, text, text, text]);
      expect([page.one("holders").hidden, page.one("holders-table").hidden, noneOf(page)]).toEqual([false, true, none]);
    }
    const bare = onServer({ summaries: [reply(200, answer({ provider: "none", gpus: [], holders: null }))] });
    await bare.open();
    expect(noneOf(bare)).toBe("This server has no cards, so nothing holds one.");
  });

  test("memory in use or a busy card without a process: the card says so instead of free", async () => {
    const used = [{ ...gpus[0], memoryUsedBytes: 44 * GIB }, gpus[1], { ...gpus[2], utilPercent: 95 }];
    const page = onOverview({ summaries: [reply(200, answer({ gpus: used, holders: { atMs: START_MS, list: [] } }))] });
    await page.open();
    expect(page.all("overview-words").map((el) => el.textContent)).toEqual(["No process listed", "Free", "No process listed"]);
    expect(page.all("overview-words")[2].title).toBe("This card is in use, but no process is listed for it.");
    expect(lines(page)[2]).toBe("in use, but no process is listed.");
  });

  test("a card that reads busy while no process is listed on it: a sentence for it, and the card says it", async () => {
    const stuck = gpus.map((gpu, index) => (index === 2 ? { ...gpu, utilPercent: 100, memoryUsedBytes: 0, powerW: 215 } : gpu));
    const beganAtS = START_MS / 1000 - 240;
    const unheld = { id: "unheld", kind: "card-unheld", subject: { card: 2 }, beganAtS, endedAtS: null, endedUnseen: false, figure: 231 };
    const own = { gpus: stuck, holders: { atMs: START_MS, list: [] }, watch: { atMs: START_MS, concerns: [unheld] } };
    const page = onOverview({ summaries: [reply(200, answer(own))] });
    await page.open();
    expect(page.all("look-item").map(seenText)).toEqual(["GPU 2 reads busy, but no process is listed on it: 215 W · for 4 min"]);
    expect(page.all("overview-words").map((el) => el.textContent)).toEqual(["Free", "Free", "Busy, no process listed", "Free"]);
    expect(page.all("overview-words")[2].title).toBe("This card reads busy and draws 215 W, but no process is listed on it.");
    expect(spokenOf(page)[2]).toMatch(/power 215 .*, reads busy, but no process is listed on it\./);
  });

  test("a holder is listed on that card again: the sentence is of what was found, the card of what is read", async () => {
    const stuck = gpus.map((gpu, index) => (index === 2 ? { ...gpu, utilPercent: 100, memoryUsedBytes: 0, powerW: 215 } : gpu));
    const unheld = { id: "unheld", kind: "card-unheld", subject: { card: 2 }, beganAtS: START_MS / 1000 - 240, endedAtS: null, endedUnseen: false, figure: 231 };
    const told = (list) => reply(200, answer({ gpus: stuck, holders: { atMs: START_MS, list }, watch: { atMs: START_MS, concerns: [unheld] } }));
    const page = onOverview({ summaries: [told([]), told([engine({ cards: [{ index: 2, memoryUsedBytes: GIB, processes: 1 }] })])] });
    await page.open();
    expect(page.all("overview-words")[2].textContent).toBe("Busy, no process listed");
    await page.advance(5000);
    expect(page.all("look-item").map(seenText)).toEqual(["GPU 2 read busy with no process listed on it; being checked again · for 4 min"]);
    expect(page.all("overview-words")[2].textContent).toStartWith("⚠\uFE0E vLLM");
    expect(spokenOf(page)[2]).toMatch(/held by vLLM.*, read busy with no process listed on it, being checked again\./);
  });

  test("a refresh keeps the rows and changes only their text", async () => {
    const later = engine({ cards: [{ index: 0, memoryUsedBytes: 43 * GIB, processes: 1 }, { index: 1, memoryUsedBytes: 40 * GIB, processes: 1 }] });
    const page = onServer({ summaries: [held(engine(), script()), held(script(), later)] });
    await page.open();
    const before = rowsOf(page);
    const parts = before[0].children.flatMap((cell) => [cell, ...cell.children]);
    await page.advance(5000);
    expect(rowsOf(page)).toEqual(before);
    expect(rowsOf(page).every((row, i) => row === before[i])).toBe(true);
    expect(before[0].children.flatMap((cell) => [cell, ...cell.children]).every((el, i) => el === parts[i])).toBe(true);
    // What each of them has on its cards: another holder can have memory there too.
    expect(page.all("holder-memory").map((el) => [el.textContent, el.title])).toEqual([["83 GiB", "GPU 0: 43 GiB, GPU 1: 40 GiB"], ["6 GiB", "GPU 2: 6 GiB"]]);
  });

  test("cards and settings that change are drawn again", async () => {
    const moved = engine({
      settings: [{ name: "port", value: "8001" }],
      cards: [{ index: 3, memoryUsedBytes: 5 * GIB, processes: 1 }],
    });
    const page = onServer({ summaries: [held(engine()), held(moved)] });
    await page.open();
    await page.advance(5000);
    expect(cells(rowsOf(page)[0])[2]).toBe("◆GPU 31 of 4");
    expect(page.all("holder-memory")[0].title).toBe("GPU 3: 5 GiB");
    expect(cells(rowsOf(page)[0])[7]).toBe("port8001");
    expect(lines(page)[0]).toBe("free.");
  });

  test("a card that two hold is named by both, in its line and in both rows", async () => {
    const shared = script({ cards: [{ index: 1, memoryUsedBytes: GIB, processes: 1 }] });
    const page = onServer({ summaries: [held(engine(), shared)] });
    await page.open();
    expect(lines(page).slice(0, 2)).toEqual(["held by vLLM · example-org/example-model-70b.", "held by vLLM · example-org/example-model-70b; python · demo."]);
    expect(rowsOf(page).map((row) => cells(row)[2])).toEqual(["●GPU 0■GPU 12 of 4", "■GPU 11 of 4"]);
  });

  test("a holder that ended loses its row and frees its card; the others stay in place", async () => {
    const page = onServer({ summaries: [held(engine(), script()), held(script()), held()] });
    await page.open();
    const kept = rowsOf(page)[1];
    await page.advance(5000);
    expect(rowsOf(page)).toHaveLength(1);
    expect(rowsOf(page)[0]).toBe(kept);
    expect(lines(page)).toEqual(["free.", "free.", "held by python · demo.", "free."]);
    // The last row goes with the keyboard on it: the part has it then.
    page.all("holder-open")[0].focus();
    await page.advance(5000);
    expect([page.one("holders").hidden, page.one("holders-table").hidden, noneOf(page)]).toEqual([false, true, "No process is listed on the cards"]);
    expect(page.doc.activeElement).toBe(page.one("holders"));
  });

  test("a new holder takes its place without moving the others", async () => {
    const page = onServer({ summaries: [held(script()), held(engine(), script())] });
    await page.open();
    const [kept] = rowsOf(page);
    await page.advance(5000);
    expect(rowsOf(page).map((row) => cells(row)[0])).toEqual(["vLLM", "python"]);
    expect(rowsOf(page)[1]).toBe(kept);
  });

  test("a confirmed pause takes the list away before the next summary comes", async () => {
    const page = onServer({
      summaries: [held(engine()), new Promise(() => {})],
      quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
    });
    await page.open();
    await page.click(switchOf(page));
    await page.click(page.one("confirm-pause"));
    expect(lines(page)).toEqual(Array(4).fill("held by n/a."));
    expect([rowsOf(page), noneOf(page)]).toEqual([[], "Which processes are on the cards is not known now"]);
  });

  test("a pause on a server that does not send the field adds no line", async () => {
    const page = onServer({
      summaries: [reply(200, answer()), new Promise(() => {})],
      quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
    });
    await page.open();
    await page.click(switchOf(page));
    await page.click(page.one("confirm-pause"));
    expect(lines(page)).toEqual([".", "."]);
    expect(page.one("holders").hidden).toBe(true);
  });

  test("a card missing from the reading is not called free", async () => {
    const fewer = reply(200, answer({ gpus: gpus.slice(0, 3), holders: { atMs: START_MS, list: [] } }));
    const page = onOverview({ summaries: [held(), fewer] });
    await page.open();
    await page.advance(5000);
    expect(lines(page)).toEqual(["free.", "free.", "free.", "held by n/a."]);
  });

  test("an old list says when it was read", async () => {
    const page = onServer({ summaries: [held(engine()), new Error("no answer")] });
    await page.open();
    expect(page.one("holders-note").textContent).toBe("");
    await page.advance(15_000);
    expect(page.one("view").dataset.state).toBe("stale");
    expect([page.one("holders").hidden, page.one("holders-table").hidden]).toEqual([false, false]);
    expect(page.one("holders-note").textContent).toMatch(/^Last read \d\d:\d\d:\d\d$/);
  });

  test("an enlarged panel hides the table, and the cards of Overview", async () => {
    const page = onCharts({ summaries: [held(engine())] });
    await page.open();
    const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
    await page.click(enlarge);
    await page.advance(5000);
    expect([page.one("holders").hidden, page.one("overview-now").hidden]).toEqual([true, true]);
    await page.click(enlarge);
    expect([page.one("holders").hidden, page.one("overview-now").hidden]).toEqual([false, false]);
  });
});

describe("runs over time", () => {
  const NOW_S = START_MS / 1000;
  const runOf = (overrides = {}) => ({
    id: "c:one",
    kind: "container",
    container: "3f2a9c1d7b4e",
    account: "root",
    own: false,
    engine: "vLLM",
    model: "example-org/example-model-70b",
    program: "python3",
    settings: [],
    cards: [0, 1],
    startedAtS: null,
    firstSeenS: NOW_S - 450,
    lastSeenS: NOW_S - 5,
    endedAtS: null,
    endedUnseen: false,
    peakMemoryBytes: 82 * GIB,
    ...overrides,
  });
  const ended = (overrides = {}) =>
    runOf({ id: "c:two", cards: [1], firstSeenS: NOW_S - 810, lastSeenS: NOW_S - 550, endedAtS: NOW_S - 540, peakMemoryBytes: 40 * GIB, ...overrides });
  const manyEnded = (count) =>
    range(count, (i) => ended({ id: `c:${i}`, firstSeenS: NOW_S - 800 + i * 20, endedAtS: NOW_S - 790 + i * 20 }));
  const runsReply = (rangeS, runs, overrides = {}) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, runs, truncated: false, unknown: [], ...overrides });
  // History over the whole range, as the server gives it.
  const fullHistory = (keys, rangeS) =>
    reply(200, {
      t: [NOW_S - rangeS, NOW_S - rangeS / 2, NOW_S],
      stepS: 6,
      series: keys.map((key) => ({ key, avg: [1, 2, 3] })),
    });
  const withRuns = (runs, options = {}) =>
    onRuns({ history: fullHistory, runs: typeof runs === "function" ? runs : (rangeS) => runsReply(rangeS, runs), ...options });
  const lane = ({ all }, place) => all("run-track")[place];
  const segments = (page, place) => lane(page, place).find("host-monitor-run-segment");
  const rowsOf = ({ all }) => all("earlier-run");
  const cells = (row) => row.children.map((cell) => cell.textContent);
  const shownHeads = ({ all }) => all("earlier-cell").filter(({ hidden }) => !hidden).map((el) => el.textContent);
  const lit = (elements) => elements.map((el) => el.dataset.lit === "true");
  // The list of earlier runs behind its line: its text, or null when there is none.
  const toggle = ({ one }) => (one("runs-toggle").hidden ? null : one("runs-toggle-text").textContent);
  const listOpen = ({ one }) => {
    expect(one("runs-toggle").getAttribute("aria-expanded")).toBe(String(!one("earlier").hidden));
    return !one("earlier").hidden;
  };
  const closeList = (page) => page.click(page.one("runs-toggle"));
  const message = ({ one }) => (one("runs-message").hidden ? "" : one("runs-message").textContent);
  // The words of a part that a filter leaves nothing of, with the button behind them.
  const NOTHING_LEFT = "Nothing matches the filterClear all";
  const NONE_ENDED_LEFT = "No ended run matches the filterClear all";

  describe("asking for them", () => {
    test("together with the history, for the same range, and not more often than every 15 seconds", async () => {
      const page = withRuns([]);
      await page.open(CHARTS);
      expect(page.state.askedRuns).toEqual([900]);
      await page.advance(10_000);
      expect([page.state.asked.length, page.state.askedRuns.length]).toEqual([3, 1]);
      await page.advance(5000);
      expect([page.state.asked.length, page.state.askedRuns.length]).toEqual([4, 2]);
      await page.click(page.rangeButton("5 min"));
      expect(page.state.askedRuns).toEqual([900, 900, 300]);
      // Other lines of the same range need no other runs.
      await page.pick("cards-menu", "GPU 1");
      expect(page.state.askedRuns.length).toBe(3);
    });

    test("a longer range asks as often as its history", async () => {
      const page = withRuns([]);
      await page.open();
      await page.click(page.rangeButton("24 h"));
      page.state.askedRuns.length = 0;
      await page.advance(55_000);
      expect(page.state.askedRuns).toEqual([]);
      await page.advance(5000);
      expect(page.state.askedRuns).toEqual([86_400]);
    });

    test("a hidden page asks nothing; a slow answer is not asked for twice", async () => {
      const page = withRuns(() => new Promise(() => {}));
      await page.open();
      await page.advance(60_000);
      expect(page.state.askedRuns.length).toBe(1);
      page.state.hidden = true;
      await page.click(page.rangeButton("1 h"));
      expect(page.state.askedRuns.length).toBe(1);
      page.state.hidden = false;
      page.view.wake();
      await settle();
      expect(page.state.askedRuns).toEqual([900, 3600]);
      expect(page.state.runSignals[0].aborted).toBe(true);
      page.view.close();
      expect(page.state.runSignals[1].aborted).toBe(true);
    });

    test("a server without the route is asked once and shows nothing of it, for good", async () => {
      const page = withRuns(() => reply(404, {}));
      await page.open(CHARTS);
      expect(page.one("runs").hidden).toBe(true);
      await page.advance(60_000);
      await page.click(page.rangeButton("24 h"));
      page.view.close();
      await page.open();
      expect(page.state.askedRuns.length).toBe(1);
      expect(page.one("runs").hidden).toBe(true);
      expect(page.state.asked.length).toBeGreaterThan(10);
    });

    test("without a way to ask nothing is shown either", async () => {
      const page = onRuns();
      await page.open();
      expect(page.one("runs").hidden).toBe(true);
    });

    test("a refusal counts as for the history", async () => {
      for (const status of [401, 403]) {
        const page = withRuns(() => reply(status, {}));
        await page.open();
        expect(page.root.textContent).toBe("The Monitor is not available for this sign-in.");
        expect(page.state.timers.size).toBe(0);
      }
    });

    test("an answer that cannot be read is asked for again after 15 seconds, and says so meanwhile", async () => {
      const page = withRuns((rangeS, count) => (count === 1 ? reply(500, {}) : runsReply(rangeS, [runOf()])));
      await page.open();
      expect(message(page)).toBe("The runs could not be read. Trying again.");
      await page.advance(10_000);
      expect(page.state.askedRuns.length).toBe(1);
      await page.advance(5000);
      expect(page.state.askedRuns.length).toBe(2);
      expect(message(page)).toBe("");
      expect(segments(page, 0)).toHaveLength(1);

      // Also in a range whose history is asked for once in five minutes.
      const long = withRuns((rangeS) => (rangeS === 900 ? runsReply(rangeS, []) : reply(500, {})));
      await long.open();
      await long.click(long.rangeButton("7 days"));
      await long.advance(15_000);
      expect(long.state.askedRuns).toEqual([900, 604_800, 604_800]);
    });

    describe("while the history goes on without them", () => {
      const nowS = (page) => Math.floor(page.state.nowMs / 1000);
      // History and runs that end now, as the server's do. later(count): the
      // answer to the second and any further request for the runs.
      const going = (later) => {
        const page = withRuns((rangeS, count) => (count === 1 ? good(rangeS) : later(rangeS, count)), {
          history: (keys, rangeS) =>
            reply(200, {
              t: [nowS(page) - rangeS, nowS(page)],
              stepS: 6,
              series: keys.map((key) => ({ key, avg: [1, 2] })),
            }),
        });
        const good = (rangeS) =>
          reply(200, { fromS: nowS(page) - rangeS, toS: nowS(page), runs: [runOf()], truncated: false, unknown: [] });
        return { page, good };
      };
      const failed = "The runs could not be read. Trying again.";
      const state = (page) => [segments(page, 0)[0].dataset.state, page.one("runs-key").hidden];
      const line = (page) => page.one("run-text").textContent;

      test("the last answer stays, says that it is old, and draws no run past what it knows", async () => {
        let broken = true;
        const { page, good } = going((rangeS) => (broken ? reply(500, {}) : good(rangeS)));
        await page.open();
        const sentence = line(page);
        await page.advance(15_000);
        expect(line(page)).toBe(failed);
        expect(message(page)).toBe("");
        await page.advance(25_000);
        expect(state(page)).toEqual(["running", true]);
        await page.advance(20_000);
        expect(state(page)).toEqual(["unread", false]);
        expect(segments(page, 0)[0].title).toMatch(/nothing was read since\.$/);
        // The run's own text comes after it, not in its place.
        segments(page, 0)[0].fire("mouseenter");
        expect(line(page)).toBe(`${failed} ${segments(page, 0)[0].title}`);
        segments(page, 0)[0].fire("mouseleave");
        expect(line(page)).toBe(failed);
        broken = false;
        await page.advance(15_000);
        expect(state(page)).toEqual(["running", true]);
        expect(line(page)).toBe(sentence);
      });

      test("the same when no answer comes at all", async () => {
        const { page } = going(() => new Promise(() => {}));
        await page.open();
        await page.advance(40_000);
        expect(state(page)).toEqual(["running", true]);
        await page.advance(20_000);
        expect(state(page)).toEqual(["unread", false]);
      });

      test("a long range waits for the answer on its way before it calls the time unread", async () => {
        let release;
        const { page, good } = going((rangeS, count) => (count === 2 ? good(rangeS) : new Promise((resolve) => (release = resolve))));
        await page.open();
        await page.click(page.rangeButton("24 h"));
        await page.advance(60_000);
        expect(page.state.askedRuns.length).toBe(3);
        expect(state(page)).toEqual(["running", true]);
        release(reply(500, {}));
        await settle();
        expect(state(page)).toEqual(["unread", false]);
      });

      // A month's history has a new step once an hour, and is asked for every five minutes.
      const month = async (later) => {
        const t = range(720, (i) => (Math.floor(NOW_S / 3600) - 719 + i) * 3600);
        const page = withRuns(
          (rangeS, count) =>
            count < 3 ? runsReply(rangeS, [runOf()]) : later(rangeS, count),
          { history: (keys) => reply(200, { t, stepS: 3600, series: keys.map((key) => ({ key, avg: t.map(() => 1) })) }) },
        );
        await page.open();
        await page.click(page.rangeButton("30 days"));
        return page;
      };

      test("a month: 45 seconds after the last answer by the page's own clock, without any new history", async () => {
        const page = await month(() => reply(500, {}));
        // Another choice of cards asks for other lines and, after 15 seconds, for the runs.
        await page.advance(14_000);
        await page.show("overview");
        await page.advance(6000);
        await page.pick("cards-menu", "GPU 0");
        expect(page.state.askedRuns.length).toBe(3);
        const { length } = page.state.asked;
        expect(state(page)).toEqual(["running", true]);
        await page.advance(24_900);
        expect(state(page)).toEqual(["running", true]);
        await page.advance(200);
        expect(state(page)).toEqual(["unread", false]);
        expect(segments(page, 0)[0].title).toMatch(/nothing was read since\.$/);
        expect(page.all("run-gap")).toHaveLength(1);
        expect(page.state.asked.length).toBe(length);
      });

      test("a month that is well: the time between two regular requests is not unread", async () => {
        const page = await month((rangeS) => runsReply(rangeS, [runOf()], { toS: NOW_S + 300 }));
        for (let i = 0; i < 12; i += 1) {
          await page.advance(50_000);
          expect(state(page)).toEqual(["running", true]);
        }
        expect(page.state.askedRuns.length).toBeGreaterThan(3);
      });

      test("the one timer for it starts anew with every answer and ends with the view", async () => {
        const page = await month(() => new Promise(() => {}));
        // The poll of the summary, and this one.
        expect(page.state.timers.size).toBe(2);
        page.view.close();
        expect(page.state.timers.size).toBe(0);

        const { page: often } = going((rangeS) => runsReply(rangeS, [runOf()]));
        await often.open();
        await often.advance(40_000);
        expect(often.state.timers.size).toBe(2);
      });
    });

    test("not on a server without cards", async () => {
      const page = withRuns([], { summaries: [reply(200, answer({ provider: "none", gpus: [], atMs: null }))] });
      await page.open();
      expect(page.state.askedRuns).toEqual([]);
      expect(page.one("runs").hidden).toBe(true);
    });
  });

  describe("the band", () => {
    test("a lane per card with its segments, on a tab of its own", async () => {
      const page = withRuns([ended(), runOf()]);
      await page.open();
      expect(page.one("runs").hidden).toBe(false);
      expect(page.all("run-card").map((el) => el.textContent)).toEqual(["●GPU 0", "■GPU 1"]);
      expect(page.all("run-lane").map((el) => el.getAttribute("aria-label"))).toEqual(["GPU 0", "GPU 1"]);
      expect([segments(page, 0).length, segments(page, 1).length]).toEqual([1, 2]);
      const [first, second] = segments(page, 1);
      expect([first.style.width, second.style.width]).toEqual(["30%", "50%"]);
      expect([first.style.left, second.style.left].map((left) => left.match(/[\d.]+%/)[0])).toEqual(["10%", "50%"]);
      expect([first.dataset.state, second.dataset.state]).toEqual(["ended", "running"]);
      expect(second.tagName).toBe("button");
      expect(second.textContent).toBe("vLLM · example-model-70b");
      expect(second.title).toMatch(/^vLLM · example-org\/example-model-70b on GPU 0 and GPU 1\. Since .*, for 7 min, still running\.$/);
      expect(second.getAttribute("aria-label")).toBe(second.title);
      expect(page.all("run-edge").map((el) => el.textContent.length > 0)).toEqual([true, true]);
      expect(page.one("content").children).toEqual([page.one("tab-content"), page.one("detail")]);
      const order = [...page.one("tab-content").children, page.one("detail")].map((el) => [el.dataset.tab, ...el.children.map((part) => part.className.replace("host-monitor-", ""))]);
      expect(order).toEqual([
        ["overview", "empty", "reserved", "overview-now", "overview-lanes", "engine-panels", "engine-runs", "overtime", "production", "overview-look", "overview-server"],
        ["runs", "reserved", "empty", "runs"],
        ["server", "server", "holders", "panel"],
        // The panel of a detail stands after the tabs' panels and is no tab.
        [undefined, "detail-head", "detail-only", "detail-lines", "detail-facts", "detail-message", "detail-events", "detail-sections"],
      ]);
    });

    test("one card chosen: its lane only; all of them again by the menu above the lanes", async () => {
      const page = withRuns([ended()]);
      await page.open();
      const names = () => page.all("run-card").map((el) => el.textContent);
      // The choice made for the charts holds here too.
      await page.show("overview");
      expect(page.one("lane-cards").hidden).toBe(true);
      await page.pick("cards-menu", "GPU 1");
      await page.show("runs");
      expect([page.one("lane-cards").hidden, page.chosenIn("lane-cards")]).toEqual([false, "GPU 1"]);
      expect(names()).toEqual(["■GPU 1"]);
      await page.pick("lane-cards", "GPU 0");
      expect([message(page), page.one("run-lanes").hidden]).toEqual([NOTHING_LEFT, true]);
      // The list has the runs of the card, and stays to say that there is none.
      expect([toggle(page), page.one("earlier-none").textContent, page.one("earlier-table").hidden]).toEqual(["Run history (0)", NONE_ENDED_LEFT, true]);
      await page.pick("lane-cards", "All cards");
      expect(names()).toEqual(["●GPU 0", "■GPU 1"]);
      expect(message(page)).toBe("");
      expect([toggle(page), page.one("earlier-none").hidden, page.one("earlier-table").hidden]).toEqual(["Run history (1)", true, false]);
    });

    test("no run: one line in place of the lanes, and no list", async () => {
      const page = withRuns([]);
      await page.open();
      expect(message(page)).toBe("No run in this range");
      expect([page.one("run-lanes").hidden, toggle(page)]).toEqual([true, null]);
    });

    test("an unread stretch is on every lane and named in the heading", async () => {
      const unknown = [{ fromS: NOW_S - 450, toS: NOW_S - 360 }];
      const page = withRuns((rangeS) => runsReply(rangeS, [], { unknown }));
      await page.open();
      expect(message(page)).toBe("");
      expect(page.one("runs-key").hidden).toBe(false);
      const gaps = page.all("run-gap");
      expect(gaps.map((el) => [el.style.left.match(/[\d.]+%/)[0], el.style.width])).toEqual([["50%", "10%"], ["50%", "10%"]]);
      expect(gaps[0].getAttribute("aria-label")).toMatch(/^Nothing was read from /);
      // The pointer goes through to the segment below: the heading tells the time.
      expect(page.one("runs-key").title).toBe(gaps[0].getAttribute("aria-label"));
      const read = withRuns([runOf()]);
      await read.open();
      expect([read.one("runs-key").hidden, read.all("run-gap").length]).toEqual([true, 0]);
    });

    test("an unread stretch lies over the segments, inside the lane", async () => {
      const unknown = [{ fromS: NOW_S - 300, toS: NOW_S - 200 }];
      const page = withRuns((rangeS) => runsReply(rangeS, [runOf()], { unknown }));
      await page.open();
      expect(lane(page, 0).children.map((el) => el.className)).toEqual(["host-monitor-run-segments", "host-monitor-run-gaps"]);
    });

    test("an answer that was cut says so", async () => {
      const page = withRuns((rangeS) => runsReply(rangeS, [ended()], { truncated: true }));
      await page.open();
      expect(message(page)).toBe("Not every run of this range is shown: choose a shorter range.");
      expect(page.one("run-lanes").hidden).toBe(false);
      expect(toggle(page)).toBe("Run history (1+)");
    });

    test("a cut answer never says that there was no run", async () => {
      const page = withRuns((rangeS) => runsReply(rangeS, [ended()], { truncated: true }));
      await page.open();
      await page.pick("lane-cards", "GPU 0");
      expect(message(page)).toBe(`${NOTHING_LEFT}Not every run of this range is shown: choose a shorter range.`);
      expect(page.one("run-lanes").hidden).toBe(true);
    });

    test("a refresh keeps the elements and moves them", async () => {
      const later = [ended({ firstSeenS: NOW_S - 720 }), runOf({ firstSeenS: NOW_S - 450, endedAtS: NOW_S, lastSeenS: NOW_S }), runOf({ id: "c:new", firstSeenS: NOW_S - 90 })];
      const first = [ended({ id: "c:gone" }), runOf()];
      const page = withRuns((rangeS, count) => runsReply(rangeS, count === 1 ? first : later));
      await page.open();
      const [, kept] = segments(page, 1);
      const [track] = page.all("run-track");
      await page.advance(15_000);
      expect(page.all("run-track")[0]).toBe(track);
      expect(segments(page, 1)).toHaveLength(3);
      expect(segments(page, 1)[1]).toBe(kept);
      expect(kept.dataset.state).toBe("ended");
      expect(kept.title).toMatch(/for 7 min\.$/);
    });

    test("runs that share a card at the same time lie below each other", async () => {
      const page = withRuns([runOf(), runOf({ id: "p:three", cards: [1], firstSeenS: NOW_S - 300 })]);
      await page.open();
      const tops = segments(page, 1).map((el) => el.style.top);
      expect(new Set(tops).size).toBe(2);
      expect(lane(page, 0).style.height).not.toBe(lane(page, 1).style.height);
    });

    test("the moment under the charts' cursor is a line across the lanes", async () => {
      const page = withRuns([runOf()]);
      await page.open({ tab: "server" });
      const line = page.one("run-cursor");
      expect(line.hidden).toBe(true);
      page.chartOf("host.cpu").onCursor(NOW_S - 450, 1);
      expect([line.hidden, line.style.left]).toEqual([false, "50%"]);
      page.chartOf("host.cpu").onCursor(null, null);
      expect(line.hidden).toBe(true);
    });

    test("an enlarged panel hides it with the other parts", async () => {
      const page = withRuns([ended()]);
      await page.open(CHARTS);
      const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
      await page.click(enlarge);
      await page.advance(15_000);
      expect(page.one("runs").hidden).toBe(true);
      await page.click(enlarge);
      expect(page.one("runs").hidden).toBe(false);
    });
  });

  describe("the band by keyboard", () => {
    // Lane 0: a, b, c in a row. Lane 1: none. Lane 2: d early, e late. Lane 3: f.
    const at = (from, to) => ({ firstSeenS: NOW_S - 900 + from * 9, lastSeenS: NOW_S - 900 + to * 9, endedAtS: NOW_S - 900 + to * 9 });
    const list = [
      ended({ id: "a", cards: [0], ...at(10, 20) }),
      ended({ id: "b", cards: [0], ...at(30, 50) }),
      ended({ id: "c", cards: [0], ...at(60, 90) }),
      ended({ id: "d", cards: [2], ...at(5, 15) }),
      ended({ id: "e", cards: [2], ...at(70, 80) }),
      ended({ id: "f", cards: [3], ...at(0, 95) }),
    ];
    const four = { summaries: [reply(200, answer({ gpus: range(4, (index) => card(index)) }))] };
    const all = (page) => page.all("run-segment");
    const stops = (page) => all(page).filter((el) => el.tabIndex === 0);
    const names = ["a", "b", "c", "d", "e", "f"];
    const focused = (page) => names[all(page).indexOf(page.doc.activeElement)];
    const press = (page, key, event = {}) => {
      let prevented = false;
      page.doc.activeElement.fire("keydown", { key, preventDefault: () => (prevented = true), ...event });
      return [focused(page), prevented];
    };

    test("one stop for the Tab key, where the keyboard was last", async () => {
      const page = withRuns(list, four);
      await page.open();
      expect(stops(page)).toEqual([all(page)[0]]);
      all(page)[0].focus();
      press(page, "ArrowRight");
      expect(stops(page)).toEqual([all(page)[1]]);
      all(page)[1].fire("blur", {}, false);
      await page.advance(15_000);
      expect(stops(page)).toEqual([all(page)[1]]);
      // A press moves it too.
      await page.click(all(page)[4]);
      expect(stops(page)).toEqual([all(page)[4]]);
    });

    test("left and right, Home and End along a lane; it does not turn around", async () => {
      const page = withRuns(list, four);
      await page.open();
      all(page)[0].focus();
      expect(press(page, "ArrowRight")).toEqual(["b", true]);
      expect(press(page, "End")).toEqual(["c", true]);
      expect(press(page, "ArrowRight")).toEqual(["c", true]);
      expect(press(page, "ArrowLeft")).toEqual(["b", true]);
      expect(press(page, "Home")).toEqual(["a", true]);
      expect(press(page, "ArrowLeft")).toEqual(["a", true]);
      expect(page.one("run-text").textContent).toBe(all(page)[0].title);
    });

    test("up and down to the run nearest in time, over a lane without one", async () => {
      const page = withRuns(list, four);
      await page.open();
      all(page)[2].focus();
      expect(press(page, "ArrowDown")).toEqual(["e", true]);
      expect(press(page, "ArrowDown")).toEqual(["f", true]);
      expect(press(page, "ArrowDown")).toEqual(["f", true]);
      all(page)[3].focus();
      expect(press(page, "ArrowUp")).toEqual(["a", true]);
      expect(press(page, "ArrowUp")).toEqual(["a", true]);
    });

    test("the lanes keep their order after one card was shown alone", async () => {
      const page = withRuns(list, four);
      await page.open();
      await page.pick("lane-cards", "GPU 2");
      await page.pick("lane-cards", "All cards");
      all(page)[2].focus();
      expect(press(page, "ArrowDown")).toEqual(["e", true]);
    });

    test("other keys, and arrows with a modifier, are left alone", async () => {
      const page = withRuns(list, four);
      await page.open();
      all(page)[0].focus();
      expect(press(page, "ArrowRight", { altKey: true })).toEqual(["a", false]);
      expect(press(page, "ArrowRight", { ctrlKey: true })).toEqual(["a", false]);
      // The button's own click selects.
      expect(press(page, "Enter")).toEqual(["a", false]);
      expect(press(page, "Tab")).toEqual(["a", false]);
    });

    test("a run that leaves the answer hands the keyboard to its neighbour", async () => {
      const page = withRuns((rangeS, count) => runsReply(rangeS, count === 1 ? list : list.filter(({ id }) => id !== "b")), four);
      await page.open();
      all(page)[1].focus();
      await page.advance(15_000);
      // Of a and c, as far away as each other, the middle of a is nearer.
      expect(page.doc.activeElement).toBe(all(page)[0]);
      expect(stops(page)).toEqual([all(page)[0]]);
      // Without the focus only the stop moves.
      const idle = withRuns((rangeS, count) => runsReply(rangeS, count === 1 ? list : list.slice(1)), four);
      await idle.open();
      await idle.advance(15_000);
      expect(stops(idle)).toEqual([all(idle)[0]]);
      expect(idle.doc.activeElement).toBeNull();
    });

    describe("the keyboard is never left without a place", () => {
      // The second answer is another one.
      const changing = (first, second) => withRuns((rangeS, count) => runsReply(rangeS, count === 1 ? first : second), four);
      const place = (page) => page.doc.activeElement.className.replace("host-monitor-", "");
      const running = runOf({ id: "g", cards: [0], firstSeenS: NOW_S - 200 });

      test("the last segment goes: to the line of earlier runs, else to the band", async () => {
        // Ended, but on a card that has no lane.
        const elsewhere = ended({ id: "h", cards: [7] });
        for (const [second, to] of [[[elsewhere], "runs-toggle"], [[], "run-band"]]) {
          const page = changing([running, elsewhere], second);
          await page.open();
          all(page)[0].focus();
          await page.advance(15_000);
          expect(place(page)).toBe(to);
          expect(page.one(to).hidden).toBe(false);
        }
        const page = changing([running], []);
        await page.open();
        const band = page.one("run-band");
        expect(band.tabIndex).toBe(-1);
        // The one line that is left is inside it.
        expect(band.contains(page.one("runs-message"))).toBe(true);
      });

      test("its lane goes with the card that is chosen, or the range is another one", async () => {
        const page = changing([running], [running]);
        await page.open();
        all(page)[0].focus();
        // By the browser's Back: who takes a card in the menu has the keyboard there.
        page.view.goTo({ tab: "runs", rangeS: 900, mode: 1 });
        await settle();
        expect(place(page)).toBe("run-band");

        const other = withRuns((rangeS) => (rangeS === 900 ? runsReply(rangeS, [running]) : reply(500, {})), four);
        await other.open();
        all(other)[0].focus();
        other.rangeButton("1 h").fire("click");
        await settle();
        expect(message(other)).toBe("The runs could not be read. Trying again.");
        expect(place(other)).toBe("run-band");
      });

      test("nothing takes the focus that was elsewhere", async () => {
        const page = changing([running], []);
        await page.open();
        const elsewhere = menuButton(page, "all-ranges");
        elsewhere.focus();
        await page.advance(15_000);
        expect(page.doc.activeElement).toBe(elsewhere);
      });

      test("newer rows do not push the focused one off the list", async () => {
        const many = manyEnded(12);
        const page = changing(many.slice(0, 10), many);
        await page.open();
        const last = rowsOf(page)[9];
        last.focus();
        await page.advance(15_000);
        expect(page.doc.activeElement).toBe(last);
        expect(rowsOf(page)[11]).toBe(last);
        expect(page.one("more-runs").hidden).toBe(true);
        // Left again, it is a row like the others.
        last.fire("blur", {}, false);
        menuButton(page, "all-ranges").focus();
        await page.advance(15_000);
        expect(rowsOf(page)).toHaveLength(10);
      });

      test("the run of the focused row goes: to the line above it", async () => {
        const page = changing(list, list.slice(1));
        await page.open();
        // "a" is the last but one to have ended.
        const row = rowsOf(page).find((el) => el.title.includes("GPU 0") && el === rowsOf(page)[4]);
        row.focus();
        await page.advance(15_000);
        expect(place(page)).toBe("runs-toggle");
        expect(lit(rowsOf(page)).includes(true)).toBe(false);
      });

      test("the whole panel goes, and its tab with it: to the tab that takes its place", async () => {
        for (const part of ["run-segment", "runs-toggle", "earlier-run"]) {
          const page = withRuns((rangeS, count) => (count === 1 ? runsReply(rangeS, [running, ended()]) : reply(404, {})), four);
          await page.open();
          page.one(part).focus();
          await page.advance(15_000);
          expect(page.one("runs").hidden).toBe(true);
          expect([page.doc.activeElement.id, page.doc.activeElement.hidden]).toEqual(["host-monitor-tab-overview", false]);
          expect(page.doc.activeElement.tabIndex).toBe(0);
          // Nothing is left to wait for but the next summary.
          expect(page.state.timers.size).toBe(1);
        }
        const elsewhere = withRuns((rangeS, count) => (count === 1 ? runsReply(rangeS, [running]) : reply(404, {})), four);
        await elsewhere.open();
        const more = menuButton(elsewhere, "more");
        more.focus();
        await elsewhere.advance(15_000);
        expect(elsewhere.doc.activeElement).toBe(more);
      });

      test("the line itself goes with the last ended run", async () => {
        const page = changing([running, ended()], [running]);
        await page.open();
        page.one("runs-toggle").focus();
        await page.advance(15_000);
        expect(place(page)).toBe("run-band");
      });
    });

    test("the band and its lanes say what they are", async () => {
      const page = withRuns(list, four);
      await page.open();
      const band = page.one("run-band");
      expect([band.getAttribute("role"), band.getAttribute("aria-label")]).toEqual(["group", "Runs per card"]);
      expect(all(page).every((el) => el.getAttribute("aria-label") === el.title && el.title !== "")).toBe(true);
    });
  });

  describe("another range", () => {
    const pending = () => {
      let release;
      const promise = new Promise((resolve) => {
        release = resolve;
      });
      return { promise, release };
    };

    test("the old band steps back with the charts and never stands under the new ones", async () => {
      const history = pending();
      const runs = pending();
      const page = withRuns((rangeS) => (rangeS === 900 ? runsReply(rangeS, [runOf(), ended()]) : runs.promise), {
        history: (keys, rangeS) => (rangeS === 900 ? fullHistory(keys, rangeS) : history.promise),
      });
      await page.open({ tab: "server" });
      page.chartOf("host.cpu").onCursor(NOW_S - 450, 1);
      await page.click(page.rangeButton("1 h"));
      expect(page.one("view").dataset.waitingRuns).toBe("true");
      expect(segments(page, 0)).toHaveLength(1);
      // The charts are there first.
      history.release(fullHistory(["host.cpu"], 3600));
      await settle();
      expect(message(page)).toBe("Loading");
      expect([page.one("run-lanes").hidden, toggle(page), page.one("run-cursor").hidden]).toEqual([true, null, true]);
      runs.release(runsReply(3600, [ended()]));
      await settle();
      expect(message(page)).toBe("");
      expect(page.one("view").dataset.waitingRuns).toBe("false");
      expect(segments(page, 1)[0].style.width).toBe("7.5%");
    });

    test("the runs may be there first, without the cursor of the old charts", async () => {
      const page = withRuns((rangeS) => runsReply(rangeS, [ended()]), {
        history: (keys, rangeS) => (rangeS === 900 ? fullHistory(keys, rangeS) : new Promise(() => {})),
      });
      await page.open({ tab: "server" });
      page.chartOf("host.cpu").onCursor(NOW_S - 450, 1);
      await page.click(page.rangeButton("1 h"));
      expect(segments(page, 1)[0].style.width).toBe("7.5%");
      expect(page.one("run-cursor").hidden).toBe(true);
    });

    test("runs that cannot be read take the old band away", async () => {
      const page = withRuns((rangeS) => (rangeS === 900 ? runsReply(rangeS, [ended()]) : reply(500, {})));
      await page.open();
      await page.click(page.rangeButton("6 h"));
      expect(message(page)).toBe("The runs could not be read. Trying again.");
      expect(toggle(page)).toBeNull();
    });
  });

  describe("earlier runs", () => {
    test("behind a line with their count, open until it is pressed, and closed for as long as the Monitor is open", async () => {
      const page = withRuns((rangeS) => runsReply(rangeS, rangeS === 300 ? [runOf()] : [ended(), ended({ id: "c:new" }), runOf()]));
      await page.open();
      expect([toggle(page), listOpen(page)]).toEqual(["Run history (2)", true]);
      const line = page.one("runs-toggle");
      expect([line.tagName, line.getAttribute("aria-controls")]).toEqual(["button", page.one("earlier").id]);
      await page.advance(15_000);
      expect(listOpen(page)).toBe(true);
      await closeList(page);
      expect(listOpen(page)).toBe(false);
      await page.advance(15_000);
      expect(listOpen(page)).toBe(false);
      // A range without an ended run has no line, and does not forget the choice.
      await page.click(page.rangeButton("5 min"));
      expect([toggle(page), page.one("earlier").hidden]).toEqual([null, true]);
      await page.click(page.rangeButton("1 h"));
      expect([toggle(page), listOpen(page)]).toEqual(["Run history (2)", false]);
      await page.click(line);
      expect(listOpen(page)).toBe(true);
      // Opened anew it starts as before.
      await closeList(page);
      page.view.close();
      await page.open();
      expect(listOpen(page)).toBe(true);
    });

    test("selecting an ended run in the band opens them at its row", async () => {
      const page = withRuns([...manyEnded(25), runOf()]);
      await page.open();
      await closeList(page);
      const view = page.one("view");
      view.scrollTop = 100;
      view.rect = { top: 0, bottom: 600 };
      page.one("bar").rect = { top: 0, bottom: 80 };
      // The oldest is the 25th of the list.
      const [oldest] = segments(page, 1);
      await page.click(oldest);
      expect(listOpen(page)).toBe(true);
      expect(rowsOf(page)).toHaveLength(25);
      expect(lit(rowsOf(page)).indexOf(true)).toBe(24);
      // Also where a press does not give a button the focus, and after the pointer left.
      expect(page.doc.activeElement).toBe(oldest);
      oldest.fire("mouseenter");
      oldest.fire("mouseleave");
      expect(lit(rowsOf(page)).indexOf(true)).toBe(24);
    });

    test("the row is scrolled to only when it is outside the Monitor", async () => {
      const page = withRuns([ended()]);
      await page.open();
      const view = page.one("view");
      view.rect = { top: 0, bottom: 600 };
      page.one("bar").rect = { top: 0, bottom: 80 };
      const [segment] = segments(page, 1);
      const after = async (rect) => {
        view.scrollTop = 100;
        rowsOf(page)[0].rect = rect;
        await page.click(segment);
        return view.scrollTop;
      };
      expect(await after({ top: 80, bottom: 600 })).toBe(100);
      expect(await after({ top: 610, bottom: 634 })).toBeGreaterThanOrEqual(134);
      // Under the bar that stays on top is outside too.
      expect(await after({ top: 60, bottom: 84 })).toBeLessThanOrEqual(80);
    });

    test("nor is it left under the line that says what needs a look", async () => {
      const hot = {
        id: "hot", kind: "card-hot", subject: { card: 1 }, beganAtS: START_MS / 1000 - 240, endedAtS: null, endedUnseen: false, figure: 88,
      };
      const page = withRuns([ended()], { summaries: [reply(200, answer({ watch: { atMs: START_MS, concerns: [hot] } }))] });
      await page.open();
      const view = page.one("view");
      view.rect = { top: 0, bottom: 600 };
      // The bar has it, and is as much higher.
      expect(page.one("bar").contains(page.one("line-look"))).toBe(true);
      page.one("bar").rect = { top: 0, bottom: 130 };
      const [segment] = segments(page, 1);
      const after = async (top) => {
        view.scrollTop = 100;
        rowsOf(page)[0].rect = { top, bottom: top + 24 };
        await page.click(segment);
        return view.scrollTop;
      };
      expect(await after(130)).toBe(100);
      expect(await after(100)).toBeLessThanOrEqual(70);
    });

    test("selecting a run that is still held opens nothing", async () => {
      const page = withRuns([ended(), runOf()]);
      await page.open();
      await closeList(page);
      await page.click(segments(page, 0)[0]);
      expect(listOpen(page)).toBe(false);
    });

    test("a row per ended run, the newest first", async () => {
      const page = withRuns([ended(), ended({ id: "c:new", cards: [0, 1], endedAtS: NOW_S - 60, peakMemoryBytes: null }), runOf()]);
      await page.open();
      // Without the figures of what a run used: a server from before them.
      expect(shownHeads(page)).toEqual(["Run", "Model", "Cards", "Started", "Ended", "Duration", "Most memory"]);
      const [first, second] = rowsOf(page).map(cells);
      expect([first[2], first[6], second[2], second[5], second[6]]).toEqual(["●GPU 0■GPU 1", "n/a", "■GPU 1", "4 min", "40 GiB"]);
      expect(second.slice(0, 2)).toEqual(["vLLM", "example-org/example-model-70b"]);
      expect(rowsOf(page)[1].title).toMatch(/for 4 min\.$/);
      expect(page.one("more-runs").hidden).toBe(true);
    });

    describe("what a run used", () => {
      const usage = (overrides = {}) => ({
        utilPercent: 86.6,
        powerW: 640,
        energyWh: 192,
        hottestC: 78,
        coveredS: 270,
        lengthS: 270,
        ...overrides,
      });
      const part = (row, name) => row.children.find((cell) => cell.dataset.part === name);
      const texts = (row) => ["busy", "energy", "power", "hottest", "covered"].map((name) => part(row, name).textContent);

      test("two more columns, and all five figures in the row's text", async () => {
        const partly = ended({ id: "c:part", usage: usage({ coveredS: 540, lengthS: 780 }), endedAtS: NOW_S - 500 });
        const page = withRuns([ended({ usage: usage() }), partly, ended({ id: "c:old", usage: null, endedAtS: NOW_S - 545 })]);
        await page.open();
        expect(shownHeads(page).slice(6, 9)).toEqual(["Most memory", "Busy", "Energy"]);
        expect(page.one("earlier").dataset.usage).toBe("true");
        const rows = rowsOf(page);
        expect(rows.map(texts)).toEqual([
          ["87%", "at least 192 Wh", "640 W", "78 °C", "9 of 13 min"],
          ["87%", "192 Wh", "640 W", "78 °C", ""],
          ["n/a", "n/a", "n/a", "n/a", ""],
        ]);
        expect(rows[0].title).toMatch(/average power 640 W, hottest 78 °C\. Figures for 9 of 13 min\.$/);
        // A card on a phone says only what there is to say.
        expect(rows.map((row) => part(row, "covered").hidden)).toEqual([false, true, true]);
      });

      test("a server that does not send them has no such columns", async () => {
        const page = withRuns([ended()]);
        await page.open();
        const [row] = rowsOf(page);
        for (const name of ["busy", "energy", "power", "hottest", "covered"]) expect(part(row, name).hidden).toBe(true);
        expect(page.one("earlier").dataset.usage).toBe("false");
        expect(page.one("run-text").textContent).not.toContain("cards' figures");
      });

      test("the line under the lanes: one sentence for the run pointed at, else whose figures they are", async () => {
        const page = withRuns([ended({ usage: usage() }), runOf({ usage: null })]);
        await page.open();
        const line = page.one("run-text");
        expect(line.textContent).toEndWith(
          "Busy and energy are the cards' figures over a run's time: runs that share a card are each told the whole card's.",
        );
        const [first, second] = segments(page, 1);
        first.fire("mouseenter");
        expect(line.textContent).toEndWith("for 4 min. Its cards: busy 87% on average, 192 Wh.");
        expect(first.getAttribute("aria-label")).toBe(line.textContent);
        first.fire("mouseleave");
        rowsOf(page)[0].fire("mouseenter");
        expect(line.textContent).toBe(first.title);
        rowsOf(page)[0].fire("mouseleave");
        second.fire("mouseenter");
        expect(line.textContent).toEndWith("still running.");
      });

      describe("so far, in the table of holders", () => {
        const holding = (id) => ({
          ...runOf({ id }),
          startedAtS: NOW_S - 720,
          cards: [{ index: 0, memoryUsedBytes: 41 * GIB, processes: 1 }],
        });
        const summaries = [reply(200, answer({ holders: { atMs: START_MS, list: [holding("c:one"), holding("c:zero")] } }))];
        const heads = (page) => page.all("holder-head").filter(({ hidden }) => !hidden).map((el) => el.textContent);
        const used = (page) => page.all("holder").map((row) => ["busy", "energy"].map((name) => part(row, name).textContent));
        const plain = ["Process", "Model", "Cards", "Memory", "Account", "Container", "Running", "Settings"];

        test("beside the running time, for the holder whose run is still going", async () => {
          let count = 0;
          const page = withRuns((rangeS) => runsReply(rangeS, [runOf({ usage: usage({ energyWh: 1500 + 100 * count++ }) })]), { summaries });
          await page.open();
          expect(heads(page)).toEqual([...plain.slice(0, 7), "Busy", "Energy used", "Settings"]);
          expect(page.one("holders").dataset.usage).toBe("true");
          expect(used(page)).toEqual([["87%", "1.50 kWh"], ["n/a", "n/a"]]);
          expect(part(page.all("holder")[0], "energy").title).toMatch(/^Its cards so far: busy 87% on average, 1\.50 kWh, average power/);
          await page.advance(15_000);
          expect(used(page)[0]).toEqual(["87%", "1.60 kWh"]);
        });

        test("nothing extra before the first answer, without the route or from an older server", async () => {
          const pages = [
            withRuns(() => new Promise(() => {}), { summaries }),
            withRuns(() => reply(404, {}), { summaries }),
            withRuns(() => reply(500, {}), { summaries }),
            withRuns([runOf()], { summaries }),
            withRuns([ended({ usage: usage() })], { summaries }),
            onRuns({ summaries }),
          ];
          for (const page of pages) {
            await page.open();
            expect(heads(page)).toEqual(plain);
            expect(page.one("holders").dataset.usage).toBe("false");
            expect(part(page.all("holder")[0], "busy").hidden).toBe(true);
          }
        });

        describe("a holder that comes back is a new run", () => {
          const listing = (...ids) => reply(200, answer({ holders: { atMs: START_MS, list: ids.map((id) => ({ ...holding(id), startedAtS: null })) } }));
          const both = listing("c:one", "c:zero");
          const without = listing("c:zero");
          const energy = (page) => used(page).map(([, text]) => text);
          // The first answer tells of two runs, every later one what is given.
          const first = (rangeS) => runsReply(rangeS, [runOf({ usage: usage({ energyWh: 1500 }) }), runOf({ id: "c:zero", usage: usage() })]);

          test("it has no figures until the runs were asked for again", async () => {
            const again = (rangeS) => runsReply(rangeS, [runOf({ usage: usage({ energyWh: 7 }) }), runOf({ id: "c:zero", usage: usage() })]);
            const page = withRuns((rangeS, count) => (count === 1 ? first : again)(rangeS), { summaries: [both, without, both] });
            await page.open();
            expect(energy(page)).toEqual(["1.50 kWh", "192 Wh"]);
            await page.advance(5000);
            expect(energy(page)).toEqual(["192 Wh"]);
            await page.advance(5000);
            // The other one stayed, and keeps its figures.
            expect(energy(page)).toEqual(["n/a", "192 Wh"]);
            await page.advance(5000);
            expect(energy(page)).toEqual(["7 Wh", "192 Wh"]);
          });

          test("an answer that was asked for before it came back does not count", async () => {
            let release;
            const slow = new Promise((resolve) => {
              release = resolve;
            });
            const page = withRuns((rangeS, count) => (count === 2 ? slow : first(rangeS)), { summaries: [both, both, both, both, without, both] });
            await page.open();
            await page.advance(15_000);
            expect(energy(page)).toEqual(["1.50 kWh", "192 Wh"]);
            await page.advance(5000);
            await page.advance(5000);
            release(first(900));
            await settle();
            expect(energy(page)).toEqual(["n/a", "192 Wh"]);
          });

          test("a list that is not known is one without it", async () => {
            const page = withRuns(first, { summaries: [both, reply(200, answer({ holders: null })), both] });
            await page.open();
            await page.advance(10_000);
            expect(heads(page)).toEqual(plain);
          });

          test("one that stays keeps its figures from summary to summary", async () => {
            const page = withRuns((rangeS, count) => (count === 1 ? first(rangeS) : new Promise(() => {})), { summaries: [both] });
            await page.open();
            for (let i = 0; i < 6; i += 1) {
              await page.advance(5000);
              expect(energy(page)).toEqual(["1.50 kWh", "192 Wh"]);
            }
          });
        });

        test("figures that are not refreshed any more are not \"so far\"", async () => {
          const page = withRuns((rangeS, count) => (count === 1 ? runsReply(rangeS, [runOf({ usage: usage() })]) : reply(500, {})), { summaries });
          await page.open();
          await page.advance(40_000);
          expect(heads(page)).toContain("Busy");
          await page.advance(20_000);
          expect(heads(page)).toEqual(plain);
        });
      });
    });

    test("ten rows, and ten more with every press; a new range starts again with ten", async () => {
      const page = withRuns(manyEnded(25));
      await page.open();
      const [newest] = rowsOf(page);
      const more = page.one("more-runs");
      expect([rowsOf(page).length, more.hidden, more.textContent]).toEqual([10, false, "Show more"]);
      await page.click(more);
      expect([rowsOf(page).length, more.hidden]).toEqual([20, false]);
      expect(rowsOf(page)[0]).toBe(newest);
      // A refresh takes nothing back.
      await page.advance(15_000);
      expect(rowsOf(page).length).toBe(20);
      more.focus();
      await page.click(more);
      expect([rowsOf(page).length, more.hidden]).toEqual([25, true]);
      // The button is gone: the keyboard goes on at the first new row.
      expect(page.doc.activeElement).toBe(rowsOf(page)[20]);
      // A press takes the keyboard to the button; on its row it would keep that one in the list.
      page.rangeButton("1 h").focus();
      await page.click(page.rangeButton("1 h"));
      expect([rowsOf(page).length, more.hidden]).toEqual([10, false]);
    });

    test("a pointer that leaves gives the marks back to the segment with the focus", async () => {
      const page = withRuns([ended(), runOf()]);
      await page.open();
      const [first, second] = segments(page, 1);
      first.focus();
      second.fire("mouseenter");
      expect(lit(segments(page, 1))).toEqual([false, true]);
      second.fire("mouseleave");
      expect(lit(segments(page, 1))).toEqual([true, false]);
      expect(page.one("run-text").textContent).toBe(first.title);
    });

    test("a segment points at its row and at itself on the other lanes, by hover and by focus", async () => {
      const page = withRuns([ended({ cards: [0, 1] }), ended({ id: "c:new", endedAtS: NOW_S - 60, firstSeenS: NOW_S - 400 })]);
      await page.open();
      const sentence = page.one("run-text").textContent;
      const [segment] = segments(page, 0);
      const seen = () => [lit(segments(page, 0)), lit(segments(page, 1)), lit(rowsOf(page))];
      const none = [[false], [false, false], [false, false]];
      segment.fire("mouseenter");
      expect(seen()).toEqual([[true], [true, false], [false, true]]);
      // A title is not seen on a touch screen or by keyboard.
      expect(page.one("run-text").textContent).toBe(segment.title);
      await page.advance(15_000);
      expect(seen()).toEqual([[true], [true, false], [false, true]]);
      segment.fire("mouseleave");
      expect(seen()).toEqual(none);
      expect(page.one("run-text").textContent).toBe(sentence);
      segment.focus();
      expect(seen()[2]).toEqual([false, true]);
      segment.fire("blur", {}, false);
      expect(seen()).toEqual(none);
    });

    test("a row points at its segments, by hover and by focus", async () => {
      const page = withRuns([ended({ cards: [0, 1] }), ended({ id: "c:new", endedAtS: NOW_S - 60, firstSeenS: NOW_S - 400 })]);
      await page.open();
      const seen = () => [lit(segments(page, 0)), lit(segments(page, 1))];
      const [newest, oldest] = rowsOf(page);
      oldest.fire("mouseenter");
      expect(seen()).toEqual([[true], [true, false]]);
      oldest.fire("mouseleave");
      expect(newest.tabIndex).toBe(0);
      newest.focus();
      expect(seen()).toEqual([[false], [false, true]]);
      newest.fire("blur", {}, false);
      expect(seen()).toEqual([[false], [false, false]]);
    });

    test("a run that left the answer is no longer pointed at", async () => {
      const page = withRuns((rangeS, count) => runsReply(rangeS, count === 2 ? [] : [ended()]));
      await page.open();
      rowsOf(page)[0].fire("mouseenter");
      await page.advance(30_000);
      expect(lit(rowsOf(page))).toEqual([false]);
    });
  });

  describe("runs known from their record alone", () => {
    const record = (overrides = {}) => ({
      label: "16-02", kind: null, final: true, valid: true, why: [], marks: [], axis: "batch-size", value: "16", reference: false,
      numbers: [{ name: "tokens_per_s", value: 1840 }], ...overrides,
    });
    // A third of the range of fifteen minutes, from its middle on.
    const missed = (overrides = {}, words = {}) => ({
      id: "r:7b1e5a90c3d2", startedAtS: NOW_S - 450, endedAtS: NOW_S - 150, container: "7b1e5a90c3d2", record: record(words), ...overrides,
    });
    const withMissed = (runs, recorded, overrides = {}) => withRuns((rangeS) => runsReply(rangeS, runs, { recorded, recordedTruncated: false, ...overrides }));
    const cell = (row, name) => row.children.find((el) => el.dataset.part === name);
    const ONLY = "16-02, from the record only: no run the Monitor recorded belongs to it.";
    const note = ({ one }) => (one("earlier-note").hidden ? "" : one("earlier-note").textContent);

    test("one more lane, whose stretch leads to the row of the run", async () => {
      const page = withMissed([ended()], [missed()]);
      await page.open();
      expect(page.all("run-card").map((el) => el.textContent)).toEqual(["●GPU 0", "■GPU 1", "○Recorded only"]);
      expect(page.all("run-lane").at(-1).getAttribute("aria-label")).toBe("Recorded only");
      const [stretch] = segments(page, 2);
      expect([stretch.dataset.state, stretch.textContent, stretch.style.width]).toEqual(["recorded", "16-02", "33.333%"]);
      expect(stretch.title).toStartWith(ONLY);
      expect(stretch.getAttribute("aria-label")).toBe(stretch.title);
      await closeList(page);
      await page.click(stretch);
      expect([toggle(page), listOpen(page)]).toEqual(["Run history (2)", true]);
      expect(lit(rowsOf(page))).toEqual([true, false]);
      expect(page.one("run-text").textContent).toBe(stretch.title);
    });

    test("its row stays lit with the next answer, and gives way to the pointer, as a seen run's does", async () => {
      const page = withMissed([ended()], [missed()]);
      await page.open();
      // The newest first: the recorded run, then the one that was seen.
      for (const [stretch, own, other] of [[segments(page, 2)[0], 0, 1], [segments(page, 1)[0], 1, 0]]) {
        const only = (place) => [0, 1].map((row) => row === place);
        stretch.focus();
        await page.click(stretch);
        expect(lit(rowsOf(page))).toEqual(only(own));
        await page.advance(15_000);
        expect(lit(rowsOf(page))).toEqual(only(own));
        // As when the list scrolls another row under a pointer that rests there.
        rowsOf(page)[other].fire("mouseenter");
        expect(lit(rowsOf(page))).toEqual(only(other));
        rowsOf(page)[other].fire("mouseleave");
        expect(lit(rowsOf(page))).toEqual(only(own));
      }
    });

    test("the keyboard reaches it from the cards' lanes", async () => {
      const page = withMissed([ended()], [missed()]);
      await page.open();
      const [seen, stretch] = [segments(page, 1)[0], segments(page, 2)[0]];
      seen.focus();
      seen.fire("keydown", { key: "ArrowDown" });
      expect(page.doc.activeElement).toBe(stretch);
      expect([seen.tabIndex, stretch.tabIndex]).toEqual([-1, 0]);
      stretch.fire("keydown", { key: "ArrowUp" });
      expect(page.doc.activeElement).toBe(seen);
    });

    test("its row says so in words, and what only the Monitor could know is not known", async () => {
      const usage = { utilPercent: 87, powerW: 640, energyWh: 48, hottestC: 78, coveredS: 270, lengthS: 270 };
      const page = withMissed([ended({ usage })], [missed()]);
      await page.open();
      expect(shownHeads(page)).toContain("Run record");
      const [own, seen] = rowsOf(page);
      expect(["who", "model", "cards", "memory", "busy", "energy"].map((name) => cell(own, name).textContent)).toEqual(["16-02", "n/a", "n/a", "n/a", "n/a", "n/a"]);
      expect(cell(own, "source").textContent).toBe(
        "From the record only: no run the Monitor recorded belongs to it. Its own record: batch-size 16; it counts; tokens per s 1,840.",
      );
      expect(own.title).toStartWith(ONLY);
      expect([cell(own, "source").hidden, cell(seen, "source").hidden]).toEqual([false, true]);
      expect(["busy", "energy"].map((name) => cell(seen, name).textContent)).toEqual(["87%", "48 Wh"]);
    });

    test("one with a single time is in the list only", async () => {
      const page = withMissed([], [missed({ endedAtS: null })]);
      await page.open();
      expect(message(page)).toBe("The Monitor saw no run in this range");
      expect(page.one("run-lanes").hidden).toBe(true);
      expect(toggle(page)).toBe("Run history (1)");
    });

    test("more than were answered: one line under the list", async () => {
      const page = withMissed([ended()], [missed()], { recordedTruncated: true });
      await page.open();
      expect(toggle(page)).toBe("Run history (2+)");
      expect(note(page)).toBe("Not every run known from its record only is shown: choose a shorter range.");
      expect(page.one("earlier").children.at(-1)).toBe(page.one("earlier-note"));
      expect(message(page)).toBe("");
    });

    test("more than were answered: the lane and the table of them say it too, until it is over", async () => {
      const seen = ended({ steady: null, record: record() });
      const page = withRuns((rangeS, count) => runsReply(rangeS, [seen], { recorded: [missed()], recordedTruncated: count === 1 }));
      await page.open();
      await page.click(page.one("compare-toggle"));
      const CUT = "Not every run known from its record only is shown: choose a shorter range.";
      const shown = (name) => page.all(name).map((el) => (el.hidden ? "" : el.textContent));
      expect(page.all("compare-model-name").map((el) => el.textContent)).toEqual(["example-org/example-model-70b · batch-size", "Model not known · batch-size"]);
      expect([shown("run-note"), shown("compare-note")]).toEqual([[CUT], ["", CUT]]);
      await page.advance(15_000);
      expect([shown("run-note"), shown("compare-note")]).toEqual([[""], ["", ""]]);
    });

    test("compared along the axis, in a table that names no model", async () => {
      const page = withMissed([], [missed(), missed({ id: "r:two", startedAtS: NOW_S - 100, endedAtS: NOW_S - 50 }, { label: "8-01", value: "8" })]);
      await page.open();
      await page.click(page.one("compare-toggle"));
      expect(page.all("compare-model-name").map((el) => el.textContent)).toEqual(["Model not known · batch-size"]);
      expect(page.all("compare-name").map((el) => el.textContent)).toEqual(["Recorded only · 16", "Recorded only · 8"]);
      await page.click(page.all("compare-name")[0]);
      const [only] = page.all("compared-run");
      expect(["label", "cards", "figure", "steady", "said"].map((name) => cell(only, name).textContent)).toEqual([
        "16-02", "n/a", "1,840", "n/a", "from the record only: no run the Monitor recorded belongs to it",
      ]);
      expect(page.all("compare-sentence").map((el) => el.textContent).join(" ")).toContain("2 of 2 compared runs are known from their records only");
      await closeList(page);
      await page.click(page.all("compared-open")[0]);
      expect(listOpen(page)).toBe(true);
    });

    test("the words of a record are text", async () => {
      const MARKUP = "<b>bold</b>";
      const page = withMissed([], [missed({}, { label: MARKUP, axis: MARKUP, value: MARKUP, marks: [MARKUP] })]);
      await page.open();
      const [own] = rowsOf(page);
      expect([cell(own, "who").textContent, cell(own, "who").children.length]).toEqual([MARKUP, 0]);
      expect([cell(own, "source").textContent.includes(MARKUP), cell(own, "source").children.length]).toEqual([true, 0]);
      expect(segments(page, 2)[0].textContent).toBe(MARKUP);
    });

    test("a server without the fields: no lane, no line, no column of them", async () => {
      const page = withRuns([ended()]);
      await page.open();
      expect(page.all("run-lane")).toHaveLength(2);
      expect([toggle(page), note(page)]).toEqual(["Run history (1)", ""]);
      expect(shownHeads(page)).not.toContain("Run record");
      expect(cell(rowsOf(page)[0], "source").hidden).toBe(true);
    });

    test("they come and go with the answers, and the keyboard stays in the panel", async () => {
      const page = withRuns((rangeS, count) => runsReply(rangeS, [ended()], count === 1 ? { recorded: [missed()], recordedTruncated: true } : {}));
      await page.open();
      const [stretch] = segments(page, 2);
      stretch.focus();
      await page.advance(15_000);
      expect(page.all("run-lane")).toHaveLength(2);
      expect(page.doc.activeElement).toBe(segments(page, 1)[0]);
      expect(note(page)).toBe("");
    });
  });

  describe("runs compared", () => {
    const LAST_S = NOW_S - 60;
    // The run that ended i times a minute before the last one: thirteen minutes long.
    const trial = (i, value, overrides = {}) => {
      const endedAtS = LAST_S - (20 - i) * 1200;
      const firstSeenS = endedAtS - 780;
      return ended({
        id: `c:${i}`,
        cards: [0, 1],
        settings: [{ name: "max-num-seqs", value: "128" }],
        firstSeenS,
        lastSeenS: endedAtS - 5,
        endedAtS,
        steady: {
          fromS: firstSeenS + 180, toS: firstSeenS + 720, utilPercent: 90, powerW: value, hottestC: 70,
          coveredS: 540, tokensOutPerS: null, tokensCoveredS: null, shared: false,
        },
        ...overrides,
      });
    };
    const variant = { settings: [{ name: "max-num-seqs", value: "256" }] };
    const withTokens = (run, tokensOutPerS) => ({ ...run, steady: { ...run.steady, tokensOutPerS, tokensCoveredS: 540 } });
    // Two configurations, mixed in time.
    const MIXED = [trial(0, 1000), trial(1, 1100, variant), trial(2, 1010), trial(3, 1120, variant), trial(4, 1020)];
    const [REFERENCE, VARIANT] = ["vLLM · 2 cards · max-num-seqs 128", "vLLM · 2 cards · max-num-seqs 256"];

    const comparing = async (runs, options) => {
      const page = withRuns(runs, options);
      await page.open();
      return page;
    };
    const line = ({ one }) => (one("compare-toggle").hidden ? null : one("compare-toggle-text").textContent);
    const opened = async (runs, options) => {
      const page = await comparing(runs, options);
      await page.click(page.one("compare-toggle"));
      return page;
    };
    const names = ({ all }) => all("compare-name");
    const part = (row, name) => row.children.find((cell) => cell.dataset.part === name);
    const row = ({ all }, place) => ["who", "runs", "middle", "range", "spread", "against"].map((name) => part(all("compare-row")[place], name).textContent);
    const choices = ({ all }) => all("compare-choice").map((el) => [el.textContent, el.getAttribute("aria-checked")]);
    const choose = (page, label) => page.click(page.all("compare-choice").find((el) => el.textContent === label));
    const detail = ({ all }) => all("compared").filter(({ hidden }) => !hidden);
    const runButtons = (page) => detail(page).flatMap((el) => el.find("host-monitor-compared-open"));
    const litKeys = (page) => lit(segments(page, 0));

    describe("the line", () => {
      test("between the band and the earlier runs, closed until it is pressed", async () => {
        const page = await comparing(MIXED);
        const names = page.one("runs").children.map((el) => el.className.replace("host-monitor-", ""));
        expect(names).toEqual(["runs-header", "run-band", "compare-toggle", "compare", "runs-toggle", "earlier"]);
        const toggle = page.one("compare-toggle");
        const seen = () => [line(page), toggle.getAttribute("aria-expanded"), page.one("compare").hidden];
        expect(seen()).toEqual(["Compare configurations (2)", "false", true]);
        expect([toggle.tagName, toggle.getAttribute("aria-controls")]).toEqual(["button", page.one("compare").id]);
        await page.click(toggle);
        expect(seen()).toEqual(["Compare configurations (2)", "true", false]);
        await page.advance(15_000);
        expect(seen()[2]).toBe(false);
        await page.click(toggle);
        expect(seen()[2]).toBe(true);
      });

      test("not there from an older server, without a known engine, or before an answer", async () => {
        const pages = [
          await comparing([ended()]),
          await comparing([trial(0, 1000, { engine: null })]),
          await comparing(() => new Promise(() => {})),
          await comparing(() => reply(500, {})),
        ];
        for (const page of pages) expect([line(page), page.one("compare").hidden]).toEqual([null, true]);
      });

      test("a range without such runs has no line, and what was open stays open for the next", async () => {
        const page = await opened((rangeS) => runsReply(rangeS, rangeS === 300 ? [] : MIXED));
        await page.click(names(page)[1]);
        await page.click(page.rangeButton("5 min"));
        expect([line(page), page.one("compare").hidden]).toEqual([null, true]);
        await page.click(page.rangeButton("1 h"));
        expect([line(page), page.one("compare").hidden, detail(page).length]).toEqual(["Compare configurations (2)", false, 1]);
      });

      test("a request that fails leaves the last answer of the range", async () => {
        const page = await opened((rangeS, count) => (count === 1 ? runsReply(rangeS, MIXED) : reply(500, {})));
        await page.advance(30_000);
        expect([line(page), names(page).length]).toEqual(["Compare configurations (2)", 2]);
      });
    });

    describe("the tables", () => {
      test("one per model, with the model in its name", async () => {
        const page = await opened([...MIXED, trial(5, 900, { model: "example-org/other" })]);
        const tables = page.all("compare-table");
        expect(tables.map((el) => [el.getAttribute("role"), el.getAttribute("aria-label")])).toEqual([
          ["table", "Compare configurations, example-org/example-model-70b"],
          ["table", "Compare configurations, example-org/other"],
        ]);
        expect(page.all("compare-model-name").map((el) => el.textContent)).toEqual(["example-org/example-model-70b", "example-org/other"]);
      });

      test("a row per configuration, in words", async () => {
        const page = await opened(MIXED);
        expect(page.all("compare-cell").slice(0, 6).map((el) => el.textContent)).toEqual([
          "Configuration", "Runs", "Median", "Lowest–highest", "Spread", "Against the reference",
        ]);
        expect(row(page, 0)).toEqual([REFERENCE, "3", "1,010 W", "1,000 to 1,020 W", "2.0 %", "reference"]);
        expect(row(page, 1)).toEqual([VARIANT, "2", "1,110 W", "1,100 to 1,120 W", "1.8 %", "+9.9 %, too few runs to say more"]);
        expect(names(page)[0].title).toBe("vLLM · example-org/example-model-70b · 2 cards · max-num-seqs 128");
      });

      test("the strip: a dot per run on the table's one scale, whose ends are in the head", async () => {
        const page = await opened(MIXED);
        const head = page.all("compare-cell")[6];
        expect(head.find("host-monitor-compare-end").map((el) => el.textContent)).toEqual(["1,000 W", "1,120 W"]);
        const strips = page.all("compare-strip");
        // The cells say the same in words.
        for (const el of [head, ...strips]) expect(el.getAttribute("aria-hidden")).toBe("true");
        const dots = strips.map((el) => el.find("host-monitor-compare-dot"));
        expect(dots.map((list) => list.length)).toEqual([3, 2]);
        expect(dots[1].map(({ style }) => style.left)).toEqual(["83.333%", "100%"]);
        const [bar] = strips[1].find("host-monitor-compare-bar");
        expect([bar.style.left, bar.style.width]).toEqual(["83.333%", "16.667%"]);
        expect(strips[1].find("host-monitor-compare-mark")[0].style.left).toBe("91.667%");
      });

      test("a run apart is a ring, and a word beside the spread", async () => {
        const page = await opened([1000, 1001, 1002, 1003, 1200].map((value, i) => trial(i, value)));
        expect(page.all("compare-dot").map(({ dataset }) => dataset.apart)).toEqual(["false", "false", "false", "false", "true"]);
        expect(part(page.all("compare-row")[0], "spread").textContent).toBe("20.0 %highest run apart");
      });

      test("without a run that counts there is no strip", async () => {
        const page = await opened([trial(0, 1000, { steady: null })]);
        expect(row(page, 0).slice(1)).toEqual(["0 of 1", "n/a", "n/a", "n/a", "reference; no run counts: no steady part"]);
        expect(page.one("compare-track").hidden).toBe(true);
        expect(page.all("compare-cell")[6].find("host-monitor-compare-end").map((el) => el.textContent)).toEqual(["", ""]);
      });

      test("the sentences stand below", async () => {
        const page = await opened(MIXED);
        const told = page.all("compare-sentence").map((el) => el.textContent);
        expect(told.some((text) => text.startsWith("The runs show what was measured, not what is certain"))).toBe(true);
        expect(told.some((text) => text.includes("Other flags, environment variables"))).toBe(true);
      });

      test("a new answer keeps the rows and changes only their text", async () => {
        const page = await opened((rangeS, count) => runsReply(rangeS, count === 1 ? MIXED : [...MIXED, trial(5, 1130, variant)]));
        const before = page.all("compare-row");
        await page.advance(15_000);
        expect(page.all("compare-row").every((el, i) => el === before[i])).toBe(true);
        expect(row(page, 1).slice(1, 3)).toEqual(["3", "1,120 W"]);
      });
    });

    describe("the choice of the figure", () => {
      const both = MIXED.map((run, i) => withTokens(run, 1800 + i));

      test("tokens first where there are any; the arrow keys go through them", async () => {
        const page = await opened(both);
        expect(choices(page)).toEqual([
          ["Tokens per second", "true"], ["Tokens per Wh", "false"], ["Average power", "false"], ["Busy", "false"], ["Hottest", "false"],
        ]);
        expect(page.one("compare-choices").getAttribute("role")).toBe("radiogroup");
        expect(row(page, 0)[2]).toBe("1,802/s");
        const [first] = page.all("compare-choice");
        first.focus();
        first.fire("keydown", { key: "ArrowLeft" });
        expect(page.doc.activeElement.textContent).toBe("Hottest");
        expect(page.all("compare-choice").map(({ tabIndex }) => tabIndex)).toEqual([-1, -1, -1, -1, 0]);
        expect(row(page, 0)[2]).toBe("70 °C");
        // It stays with the next answer.
        await page.advance(15_000);
        expect(choices(page)[4]).toEqual(["Hottest", "true"]);
        expect(page.doc.activeElement).toBe(page.all("compare-choice")[4]);
      });

      test("without the engines' figures three are left; one that goes gives the focus to the chosen one", async () => {
        const page = await opened((rangeS, count) => runsReply(rangeS, count === 1 ? both : MIXED));
        await choose(page, "Tokens per Wh");
        page.all("compare-choice")[1].focus();
        await page.advance(15_000);
        expect(choices(page)).toEqual([["Average power", "true"], ["Busy", "false"], ["Hottest", "false"]]);
        expect(page.doc.activeElement).toBe(page.all("compare-choice")[0]);
      });

      describe("when the first tokens bring more choices", () => {
        const growing = () => opened((rangeS, count) => runsReply(rangeS, count === 1 ? MIXED : both));

        test("the focus stays on its figure, chosen or not", async () => {
          const page = await growing();
          await choose(page, "Busy");
          page.all("compare-choice")[1].focus();
          await page.advance(15_000);
          expect(choices(page)[3]).toEqual(["Busy", "true"]);
          expect(page.doc.activeElement).toBe(page.all("compare-choice")[3]);

          const unchosen = await growing();
          unchosen.all("compare-choice")[0].focus();
          await unchosen.advance(15_000);
          expect(choices(unchosen).slice(0, 3)).toEqual([["Tokens per second", "true"], ["Tokens per Wh", "false"], ["Average power", "false"]]);
          expect(unchosen.doc.activeElement).toBe(unchosen.all("compare-choice")[2]);
        });

        test("a focus that is somewhere else stays there", async () => {
          const page = await growing();
          names(page)[1].focus();
          await page.advance(15_000);
          expect(choices(page)).toHaveLength(5);
          expect(page.doc.activeElement).toBe(names(page)[1]);
        });
      });

      test("when nothing is left to compare the choice is hidden, and the line takes the focus", async () => {
        const parts = [0, 1].map((card) => trial(0, 1000, { id: `p:${card}`, kind: "process", cards: [card] }));
        for (const before of [MIXED, both]) {
          const page = await opened((rangeS, count) => runsReply(rangeS, count === 1 ? before : parts));
          page.all("compare-choice")[0].focus();
          await page.advance(15_000);
          expect([line(page), page.one("compare-choice-row").hidden]).toEqual(["Compare configurations (0)", true]);
          expect(page.doc.activeElement).toBe(page.one("compare-toggle"));
        }
      });
    });

    describe("an opened configuration", () => {
      test("its settings and its runs, the oldest first, one configuration at a time", async () => {
        const page = await opened(MIXED);
        const [first, second] = names(page);
        expect([first.tagName, first.getAttribute("aria-expanded"), detail(page)]).toEqual(["button", "false", []]);
        await page.click(second);
        expect([first, second].map((el) => el.getAttribute("aria-expanded"))).toEqual(["false", "true"]);
        const [shown] = detail(page);
        expect(second.getAttribute("aria-controls")).toBe(shown.id);
        expect(shown.getAttribute("aria-label")).toBe(VARIANT);
        expect(shown.find("host-monitor-holder-setting").map(({ title }) => title)).toEqual(["max-num-seqs 256"]);
        const rows = shown.find("host-monitor-compared-run");
        expect(rows.map((el) => [part(el, "cards"), part(el, "figure")].map(({ textContent }) => textContent))).toEqual([
          ["●GPU 0■GPU 1", "1,100 W"], ["●GPU 0■GPU 1", "1,120 W"],
        ]);
        expect(part(rows[0], "steady").textContent).toStartWith("9 of 13 min, ");
        // The column of the labels is there only when a run has a record of its own.
        const heads = shown.find("host-monitor-compared-cell").filter(({ hidden }) => !hidden);
        expect(heads.map((el) => el.textContent)).toEqual(["Started", "Cards", "Average power", "Steady part", "Remarks"]);
        expect(rows.map((el) => part(el, "label").hidden)).toEqual([true, true]);
        await page.click(first);
        expect(detail(page).map((el) => el.getAttribute("aria-label"))).toEqual([REFERENCE]);
        await page.click(first);
        expect(detail(page)).toEqual([]);
      });

      test("what is to be said of a run, and that no settings were recorded", async () => {
        const alone = trial(2, 1000, { settings: [] });
        const shared = { ...alone, steady: { ...alone.steady, shared: true } };
        const page = await opened([trial(0, 1000, { settings: [], beganUnseen: true }), trial(1, null, { settings: [], steady: null }), shared]);
        await page.click(names(page)[0]);
        const [shown] = detail(page);
        expect(shown.find("host-monitor-compared-run").map((el) => part(el, "said").textContent)).toEqual([
          "beginning not seen", "not counted: no steady part", "shared a card",
        ]);
        expect(shown.find("host-monitor-compared-none")[0].hidden).toBe(false);
      });

      test("another reference: the others are told against it, until the page is loaded anew", async () => {
        const page = await opened(MIXED);
        await page.click(names(page)[1]);
        const press = () => detail(page)[0].find("host-monitor-compared-reference")[0];
        expect([press().textContent, press().getAttribute("aria-disabled")]).toEqual(["Compare against this", "false"]);
        press().focus();
        await page.click(press());
        // The keyboard stays where it was.
        expect(page.doc.activeElement).toBe(press());
        expect([press().textContent, press().getAttribute("aria-disabled")]).toEqual(["This is the reference", "true"]);
        expect([row(page, 0)[5], row(page, 1)[5]]).toEqual(["−9.0 %, too few runs to say more", "reference"]);
        page.view.close();
        await page.open();
        expect(row(page, 1)[5]).toBe("reference");
      });

      test("a new answer moves neither the focus nor what is open", async () => {
        const page = await opened((rangeS, count) => runsReply(rangeS, count === 1 ? MIXED : [trial(-1, 990, variant), ...MIXED]));
        await page.click(names(page)[1]);
        const button = runButtons(page)[1];
        button.focus();
        await page.advance(15_000);
        // It has the oldest run now, and stands first.
        expect(names(page).map((el) => [el.textContent, el.getAttribute("aria-expanded")])).toEqual([[VARIANT, "true"], [REFERENCE, "false"]]);
        expect(runButtons(page)).toHaveLength(3);
        expect(page.doc.activeElement).toBe(button);
        expect(runButtons(page)[2]).toBe(button);
      });

      test("when what had the focus goes, the line takes it", async () => {
        const leaving = async (focus, next) => {
          const page = await opened((rangeS, count) => runsReply(rangeS, count === 1 ? MIXED : next));
          await page.click(names(page)[1]);
          focus(page).focus();
          await page.advance(15_000);
          return page;
        };
        const without = MIXED.filter((_, i) => i % 2 === 0);
        for (const focus of [(page) => names(page)[1], (page) => runButtons(page)[0], (page) => detail(page)[0].find("host-monitor-compared-reference")[0]]) {
          const page = await leaving(focus, without);
          expect(page.doc.activeElement).toBe(page.one("compare-toggle"));
        }
        // And where the line goes too, the one of the earlier runs, or the band.
        const old = await leaving((page) => names(page)[1], [ended()]);
        expect(old.doc.activeElement).toBe(old.one("runs-toggle"));
        const none = await leaving((page) => names(page)[1], []);
        expect(none.doc.activeElement).toBe(none.one("run-band"));
      });
    });

    describe("with the runs' own records", () => {
      const recordOf = (overrides = {}) => ({
        label: "16-02", kind: null, final: true, valid: true, why: [], marks: [], axis: "batch-size", value: "16", reference: false,
        numbers: [{ name: "tokens_per_s", value: 1840 }], ...overrides,
      });
      const recorded = (i, value, rate, overrides = {}, more = {}) =>
        trial(i, 1000, {
          settings: [],
          record: recordOf({ label: `${value}-0${i}`, value, numbers: [{ name: "tokens_per_s", value: rate }], ...overrides }),
          ...more,
        });
      const withRecords = (rangeS, runs) => runsReply(rangeS, runs, { records: { readAtS: NOW_S - 5, incomplete: false } });
      const plain = [trial(0, 1000), trial(1, 1100, variant)];
      const SERIES = [recorded(2, "16", 1000), recorded(3, "8", 900, { reference: true }), recorded(4, "16", 1020)];
      const openedWith = (runs) => opened((rangeS) => withRecords(rangeS, runs));
      const [SIXTEEN, EIGHT] = ["vLLM · 2 cards · 16", "vLLM · 2 cards · 8"];
      const headings = ({ all }) => all("compare-model-name").map((el) => el.textContent);

      test("a table per axis, with the axis in its heading and its name", async () => {
        const page = await openedWith([...plain, ...SERIES]);
        const model = "example-org/example-model-70b";
        expect(headings(page)).toEqual([model, `${model} · batch-size`]);
        expect(page.all("compare-table").map((el) => el.getAttribute("aria-label"))).toEqual([
          `Compare configurations, ${model}`, `Compare configurations, ${model} · batch-size`,
        ]);
        expect(names(page).map((el) => el.textContent)).toEqual([REFERENCE, VARIANT, EIGHT, SIXTEEN]);
        expect(choices(page)[0]).toEqual(["tokens per s (run record)", "true"]);
        expect(row(page, 3).slice(1)).toEqual(["2", "1,010", "1,000 to 1,020", "2.0 %", "+12.2 %, too few runs to say more"]);
        expect(row(page, 2)[5]).toBe("reference");
      });

      test("each group has a reference of its own, which stays while the page does", async () => {
        const page = await openedWith([...plain, ...SERIES]);
        await choose(page, "Average power");
        for (const place of [1, 3]) {
          await page.click(names(page)[place]);
          await page.click(detail(page)[0].find("host-monitor-compared-reference")[0]);
        }
        const references = () => [0, 1, 2, 3].map((place) => row(page, place)[5] === "reference");
        expect(references()).toEqual([false, true, false, true]);
        // The one that the records name stays first.
        expect(names(page)[2].textContent).toBe(EIGHT);
        page.view.close();
        await page.open();
        await choose(page, "Average power");
        expect(references()).toEqual([false, true, false, true]);
      });

      test("a model whose name reads like a model with its axis has a table and a reference of its own", async () => {
        const NAME = '["m","batch-size"]';
        const runs = [trial(0, 1000, { model: NAME }), trial(1, 1100, { ...variant, model: NAME }), ...SERIES.map((one) => ({ ...one, model: "m" }))];
        const page = await openedWith(runs);
        expect(headings(page)).toEqual([NAME, "m · batch-size"]);
        await choose(page, "Average power");
        await page.click(names(page)[1]);
        await page.click(detail(page)[0].find("host-monitor-compared-reference")[0]);
        expect([0, 1, 2, 3].map((place) => row(page, place)[5] === "reference")).toEqual([false, true, true, false]);
      });

      test("a row that a new answer moves keeps the keyboard", async () => {
        const warm = recorded(3, "8", 1, { reference: true, kind: "warm-up" });
        for (const nameOf of [(page) => names(page)[1], (page) => names(page)[0]]) {
          const page = await opened((rangeS, count) => withRecords(rangeS, count === 1 ? [SERIES[0], warm] : [SERIES[0], warm, recorded(4, "8", 900, { reference: true })]));
          expect(names(page).map((el) => el.textContent)).toEqual([SIXTEEN, EIGHT]);
          const name = nameOf(page);
          name.focus();
          // As in a browser, where a moved element loses the focus on its way.
          for (const el of page.all("compare-row")) {
            el.remove = function () {
              if (this.contains(page.doc.activeElement)) {
                page.doc.activeElement.fire("blur", {}, false);
                page.doc.activeElement = null;
              }
              FakeElement.prototype.remove.call(this);
            };
          }
          await page.advance(15_000);
          expect(names(page).map((el) => el.textContent)).toEqual([EIGHT, SIXTEEN]);
          expect(page.doc.activeElement).toBe(name);
          // Its runs are lit again, too; the newest is listed first.
          expect(lit(rowsOf(page))).toEqual(name.textContent === EIGHT ? [true, true, false] : [false, false, true]);
        }
      });

      test("the runs of an opened one say their labels", async () => {
        const page = await openedWith([...SERIES, recorded(5, "16", 1, { label: "warm-up", kind: "warm-up", marks: ["short queue"] })]);
        await page.click(names(page)[1]);
        const [shown] = detail(page);
        expect(shown.find("host-monitor-compared-cell").filter(({ hidden }) => !hidden).map((el) => el.textContent)).toEqual([
          "Started", "Label", "Cards", "tokens per s (run record)", "Steady part", "Remarks",
        ]);
        const rows = shown.find("host-monitor-compared-run");
        expect(rows.map((el) => [part(el, "label").hidden, part(el, "label").textContent, part(el, "said").textContent])).toEqual([
          [false, "16-02", ""], [false, "16-04", ""], [false, "warm-up", 'not counted: its record says "warm-up"; marked: short queue'],
        ]);
        expect(shown.find("host-monitor-compared-table")[0].dataset.labels).toBe("true");
      });

      test("the column comes and goes with the records", async () => {
        const page = await opened((rangeS, count) => (count === 2 ? withRecords(rangeS, [{ ...plain[0], record: recordOf({ axis: null, value: null }) }, plain[1]]) : runsReply(rangeS, plain)));
        await page.click(names(page)[0]);
        const label = () => {
          const [shown] = detail(page);
          const [cell] = shown.find("host-monitor-compared-run").map((el) => part(el, "label"));
          return [cell.hidden, shown.find("host-monitor-compared-table")[0].dataset.labels];
        };
        expect(label()).toEqual([true, "false"]);
        await page.advance(15_000);
        expect(label()).toEqual([false, "true"]);
        await page.advance(15_000);
        expect(label()).toEqual([true, "false"]);
      });

      test("the first record brings its figures, and the keyboard stays on the one it was on", async () => {
        const page = await opened((rangeS, count) => (count === 1 ? runsReply(rangeS, plain) : withRecords(rangeS, [...plain, ...SERIES])));
        page.all("compare-choice")[1].focus();
        await page.advance(15_000);
        expect(choices(page)).toEqual([["tokens per s (run record)", "true"], ["Average power", "false"], ["Busy", "false"], ["Hottest", "false"]]);
        expect(page.doc.activeElement).toBe(page.all("compare-choice")[2]);
      });

      test("a record's figure that goes gives the keyboard to the chosen one", async () => {
        const page = await opened((rangeS, count) => (count === 1 ? withRecords(rangeS, SERIES) : runsReply(rangeS, plain)));
        page.all("compare-choice")[0].focus();
        await page.advance(15_000);
        expect(choices(page)[0]).toEqual(["Average power", "true"]);
        expect(page.doc.activeElement).toBe(page.all("compare-choice")[0]);
      });

      test("the words of a record are text wherever they stand", async () => {
        const MARKUP = "<b>bold</b>";
        const words = { label: MARKUP, axis: MARKUP, value: MARKUP, marks: [MARKUP] };
        const page = await openedWith([recorded(2, "16", 1000, words), recorded(3, "16", 1000, { ...words, kind: MARKUP })]);
        await page.click(names(page)[0]);
        const [first, second] = detail(page)[0].find("host-monitor-compared-run");
        const label = part(first, "label");
        expect([label.textContent, label.children.length]).toEqual([MARKUP, 0]);
        expect(part(second, "said").textContent).toBe(`not counted: its record says "${MARKUP}"; marked: ${MARKUP}`);
        expect(headings(page)).toEqual([`example-org/example-model-70b · ${MARKUP}`]);
        expect(names(page)[0].textContent).toBe(`vLLM · 2 cards · ${MARKUP}`);
        const [newest] = rowsOf(page);
        expect([part(newest, "who").textContent, part(newest, "who").children.length]).toEqual([`${MARKUP} · vLLM`, 0]);
        expect(newest.title).toContain(`Its own record: ${MARKUP}; ${MARKUP} ${MARKUP}; not counted`);
        newest.fire("mouseenter", {}, false);
        expect(page.one("run-text").textContent).toStartWith(`${MARKUP} · vLLM`);
      });
    });

    describe("from a configuration to its runs", () => {
      const DAY = "24 h";
      const day = async () => {
        const page = await opened(MIXED);
        await page.click(page.rangeButton(DAY));
        return page;
      };

      test("a row that is pointed at, or a name with the focus, lights all its runs", async () => {
        const page = await day();
        const [first, second] = page.all("compare-row");
        const sentence = page.one("run-text").textContent;
        const seen = () => [litKeys(page), lit(segments(page, 1)), lit(rowsOf(page))];
        const none = [0, 1, 2].map(() => [false, false, false, false, false]);
        expect(seen()).toEqual(none);
        second.fire("mouseenter", {}, false);
        const variants = [false, true, false, true, false];
        expect(seen()).toEqual([variants, variants, variants]);
        // It says nothing under the band, which would move the row away from the pointer.
        expect(page.one("run-text").textContent).toBe(sentence);
        await page.advance(60_000);
        expect(litKeys(page)).toEqual(variants);
        names(page)[0].focus();
        expect(litKeys(page)).toEqual(variants);
        second.fire("mouseleave", {}, false);
        expect(litKeys(page)).toEqual([true, false, true, false, true]);
        names(page)[0].fire("blur", {}, false);
        expect(seen()).toEqual(none);
        expect(first.tabIndex).toBeUndefined();
      });

      test("one that leaves the answer while it is pointed at or has the focus leaves no run lit", async () => {
        const without = MIXED.filter((_, i) => i % 2 === 0);
        const pointAt = (page) => page.all("compare-row")[1].fire("mouseenter", {}, false);
        const focus = (page) => names(page)[1].focus();
        for (const hold of [[pointAt], [focus], [pointAt, focus]]) {
          let told = MIXED;
          const page = await opened((rangeS) => runsReply(rangeS, told));
          await page.click(page.rangeButton(DAY));
          const [, leaving] = page.all("compare-row");
          for (const by of hold) by(page);
          expect(litKeys(page)).toEqual([false, true, false, true, false]);
          told = without;
          // As in a browser that says at once that a removed element lost the focus.
          leaving.remove = function () {
            if (this.contains(page.doc.activeElement)) page.doc.activeElement.fire("blur", {}, false);
            FakeElement.prototype.remove.call(this);
          };
          await page.advance(60_000);
          expect(names(page).map((el) => el.textContent)).toEqual(["vLLM · 2 cards"]);
          expect(litKeys(page)).toEqual([false, false, false]);
        }
      });

      test("a run of the opened one is lit alone, and points both ways", async () => {
        const page = await day();
        await page.click(names(page)[1]);
        const rows = detail(page)[0].find("host-monitor-compared-run");
        rows[1].fire("mouseenter", {}, false);
        expect(litKeys(page)).toEqual([false, false, false, true, false]);
        expect(page.one("run-text").textContent).toBe(segments(page, 0)[3].title);
        rows[1].fire("mouseleave", {}, false);
        segments(page, 0)[1].fire("mouseenter");
        expect(lit(rows)).toEqual([true, false]);
      });

      test("choosing a run opens the earlier runs at its row and lights its segment", async () => {
        const page = await comparing([...MIXED, ...manyEnded(12)]);
        await page.click(page.rangeButton(DAY));
        await page.click(page.one("compare-toggle"));
        await page.click(names(page)[1]);
        page.one("view").rect = { top: 0, bottom: 600 };
        const [button] = runButtons(page);
        await closeList(page);
        expect(listOpen(page)).toBe(false);
        await page.click(button);
        expect(listOpen(page)).toBe(true);
        expect(page.doc.activeElement).toBe(button);
        // The oldest but one of seventeen.
        expect(lit(rowsOf(page)).indexOf(true)).toBe(15);
        expect(litKeys(page)).toEqual([false, true, false, false, false]);
      });

      test("one card chosen above: the runs of that card are compared, and where there is none that is said", async () => {
        const page = await opened([...MIXED, trial(5, 1000, { cards: [0] })]);
        expect(line(page)).toBe("Compare configurations (3)");
        await page.pick("lane-cards", "GPU 1");
        expect([line(page), names(page).map((el) => el.textContent)]).toEqual(["Compare configurations (2)", [REFERENCE, VARIANT]]);

        const alone = await opened(MIXED.map((run) => ({ ...run, cards: [0] })));
        const shown = () => [line(alone), alone.one("compare").hidden, alone.one("compare-none").hidden, alone.one("compare-models").hidden];
        expect(shown()).toEqual(["Compare configurations (2)", false, true, false]);
        await alone.pick("lane-cards", "GPU 1");
        expect([...shown(), alone.one("compare-none").textContent]).toEqual(["Compare configurations (0)", false, false, true, NOTHING_LEFT]);
        await alone.click(alone.one("compare-none").find("host-monitor-nothing-clear")[0]);
        expect([...shown(), alone.chosenIn("lane-cards")]).toEqual(["Compare configurations (2)", false, true, false, "All cards"]);
        expect(alone.doc.activeElement).toBe(menuButton(alone, "filter-menu"));
      });
    });
  });
});

describe("ranges and the cursor", () => {
  test("the usual ranges are a group of buttons with a menu for the others; a narrow window has one menu for all, kept in step", async () => {
    const page = onCharts();
    const { state, open, one, all, click, pick, chosenIn, rangeButton } = page;
    await open();
    expect([one("ranges").getAttribute("role"), one("ranges").getAttribute("aria-label")]).toEqual(["radiogroup", "Time range"]);
    const checked = () => all("range").filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.textContent);
    const labels = (menu) => one(menu).find("host-monitor-menu-item").map((el) => el.textContent);
    // What is chosen in the group, on the menu beside it and how that is told, and in the one for all.
    const told = () => [checked(), chosenIn("other-ranges"), menuButton(page, "other-ranges").getAttribute("aria-label"), chosenIn("all-ranges")];
    expect(all("range").map((el) => el.textContent)).toEqual(["15 min", "1 h", "6 h", "24 h"]);
    expect(labels("other-ranges")).toEqual(["5 min", "7 days", "30 days"]);
    expect(labels("all-ranges")).toEqual(["5 min", "15 min", "1 h", "6 h", "24 h", "7 days", "30 days"]);
    expect(told()).toEqual([["15 min"], "Other", "Other time range", "15 min"]);
    expect(menuButton(page, "all-ranges").getAttribute("aria-label")).toBe("Time range: 15 min");
    await click(rangeButton("1 h"));
    expect(told()).toEqual([["1 h"], "Other", "Other time range", "1 h"]);
    expect(menuButton(page, "other-ranges").dataset.chosen).toBe("false");

    // One of the menu: its button says so, and the group is still one stop for the Tab key.
    await pick("other-ranges", "7 days");
    expect(told()).toEqual([[], "7 days", "Other time range: 7 days", "7 days"]);
    expect([menuButton(page, "other-ranges").dataset.chosen, state.asked.at(-1)[0]]).toEqual(["true", 604_800]);
    expect(all("range").map((el) => el.tabIndex)).toEqual([0, -1, -1, -1]);
    await pick("all-ranges", "24 h");
    expect(told()).toEqual([["24 h"], "Other", "Other time range", "24 h"]);
    expect(state.asked.at(-1)[0]).toBe(86_400);
    // The arrows move inside the group.
    expect(all("range").map((el) => el.tabIndex)).toEqual([-1, -1, -1, 0]);
    all("range")[3].fire("keydown", { key: "ArrowRight" });
    await settle();
    expect([checked(), page.doc.activeElement === all("range")[0]]).toEqual([["15 min"], true]);
  });

  test("opened without a range it shows the last six hours", async () => {
    const { state, view, all, chosenIn } = onOverview({ runs: () => reply(200, { fromS: 0, toS: 1, runs: [], truncated: false, unknown: [] }) });
    view.open();
    await settle();
    expect(all("range").filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.textContent)).toEqual(["6 h"]);
    expect([chosenIn("all-ranges"), state.asked, state.askedRuns]).toEqual(["6 h", [[21_600, [TOTAL_POWER]]], [21_600]]);
    // Nobody chose it: the page has nothing to write into its address.
    expect(state.places).toEqual([]);
  });

  test("the step of the answer in words", async () => {
    const { open, one, click, rangeButton } = onCharts({
      history: (keys, rangeS) =>
        reply(200, { t: [1], stepS: rangeS > 3600 ? 120 : 6, series: keys.map((key) => ({ key, avg: [1] })) }),
    });
    await open();
    expect(one("resolution").textContent).toBe("5 s samples");
    await click(rangeButton("24 h"));
    expect(one("resolution").textContent).toBe("2 min averages");
  });

  test("the top of an automatic axis only grows, until a new range or other lines", async () => {
    let load = 4000;
    const { open, advance, pick, click, rangeButton, chartOf, show } = onCharts({
      history: (keys) => reply(200, { t: [1], stepS: 6, series: keys.map((key) => ({ key, avg: [load] })) }),
    });
    await open();
    // On Overview and on Server, one after the other.
    const tops = async () => {
      const found = [chartOf("gpus.power").inputs.at(-1).yMax];
      await show("server");
      found.push(chartOf("host.load").inputs.at(-1).yMax);
      await show("overview");
      return found;
    };
    expect(await tops()).toEqual([4400, 4400]);
    load = 2000;
    await advance(5000);
    expect(await tops()).toEqual([4400, 4400]);
    // One card alone: other lines in the GPU panels, the same in the server's.
    await pick("cards-menu", "GPU 1");
    expect(await tops()).toEqual([2200, 4400]);
    await click(rangeButton("5 min"));
    expect(await tops()).toEqual([2200, 2200]);
  });

  test("one cursor for all legends; without it they show the newest values", async () => {
    const { open, one, panel, chartOf, show } = onCharts();
    await open();
    const legend = (series) => panel(series).find("host-monitor-legend-value").map((el) => el.textContent);
    expect(legend("gpus.temp")).toEqual(["3 °C", "3 °C"]);
    expect(one("time").textContent).toBe("Values now");
    chartOf("gpus.util").onCursor(START_MS / 1000 - 12, 0);
    expect(legend("gpus.temp")).toEqual(["1 °C", "1 °C"]);
    expect(one("time").textContent).toMatch(/^\d\d:\d\d:\d\d$/);
    // The value now stays the value now.
    expect(panel("gpus.temp").find("host-monitor-panel-value")[0].textContent).toBe("Hottest 51 °C · GPU 1");
    chartOf("gpus.util").onCursor(null, null);
    expect(legend("gpus.temp")).toEqual(["3 °C", "3 °C"]);
    expect(one("time").textContent).toBe("Values now");
  });
});

describe("one panel over the whole area", () => {
  test("its button enlarges it and brings it back, with the scroll position and the focus", async () => {
    const { open, one, all, panel, click, chartOf, doc } = onCharts();
    await open();
    one("view").scrollTop = 240;
    const button = panel("gpus.power").find("host-monitor-enlarge")[0];
    const { resized } = chartOf("gpus.power");
    expect(button.getAttribute("aria-label")).toBe("Enlarge Power");
    await click(button);
    expect(all("panel").filter((el) => !el.hidden)).toEqual([panel("gpus.power")]);
    expect(one("overview-now").hidden).toBe(true);
    expect(one("server").hidden).toBe(true);
    expect(one("view").scrollTop).toBe(0);
    expect(button.getAttribute("aria-label")).toBe("Back to all charts");
    expect(chartOf("gpus.power").resized).toBe(resized + 1);
    // A chart nobody sees does not move the cursor of the one in view.
    chartOf("gpus.temp").onCursor(START_MS / 1000 - 12, 0);
    expect(one("time").textContent).toBe("Values now");
    await click(button);
    expect(all("panel").some((el) => el.hidden)).toBe(false);
    expect(one("overview-now").hidden).toBe(false);
    expect(one("view").scrollTop).toBe(240);
    expect(doc.activeElement).toBe(button);
  });

  test("Escape brings it back and does not close the window; without a panel it is the window's", async () => {
    const { open, one, panel, click } = onServer();
    await open();
    await click(panel("host.load").find("host-monitor-enlarge")[0]);
    expect(one("overtime").hidden).toBe(true);
    expect(one("view").fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect(one("overtime").hidden).toBe(false);
    expect(one("view").fire("keydown", { key: "Escape" }).stopped).toBe(false);
  });
});

describe("the panel a toolbar figure leads to", () => {
  test("is scrolled to and outlined for a moment", async () => {
    const { open, panel, advance, view } = onCharts();
    await open({ series: "gpus.temp" });
    // Once more with the first answer, which puts more above it.
    expect(panel("gpus.temp").scrolledInto).toBe(2);
    expect(panel("gpus.temp").classList.contains("is-called")).toBe(true);
    view.focusSeries("host.cpu");
    expect(panel("gpus.temp").classList.contains("is-called")).toBe(false);
    expect(panel("host.cpu").classList.contains("is-called")).toBe(true);
    await advance(2000);
    expect(panel("host.cpu").classList.contains("is-called")).toBe(false);
    view.focusSeries("nothing");
  });

  // The first answer comes when release() says so.
  const slowly = (first = {}) => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const answered = async () => {
      release(reply(200, answer(first)));
      await settle();
    };
    return { ...onCharts({ summaries: [slow] }), answered };
  };

  test("the first answer does not take back who went somewhere else meanwhile", async () => {
    const scrolled = slowly();
    await scrolled.open({ series: "gpus.temp" });
    scrolled.one("view").scrollTop = 70;
    await scrolled.answered();
    expect(scrolled.panel("gpus.temp").scrolledInto).toBe(1);

    const enlarging = slowly();
    await enlarging.open({ series: "gpus.temp" });
    await enlarging.click(enlarging.panel("gpus.util").find("host-monitor-enlarge")[0]);
    await enlarging.answered();
    expect(enlarging.panel("gpus.temp").scrolledInto).toBe(1);
    expect(enlarging.one("view").dataset.enlarged).toBe("true");
  });

  test("nor when the part is there only with the first answer", async () => {
    const volumes = { readAtMs: START_MS, list: [{ id: "root", mount: "/", usedBytes: 40 * GIB, totalBytes: 100 * GIB, fillPercent: 40 }] };
    for (const [scrollTop, jumps] of [[70, 0], [30, 1]]) {
      const page = slowly({ volumes });
      await page.open({ tab: "server" });
      page.one("view").scrollTop = 30;
      page.view.focusSeries("host.volumes");
      expect(page.panel("host.volumes")).toBeUndefined();
      page.one("view").scrollTop = scrollTop;
      await page.answered();
      expect(page.panel("host.volumes").scrolledInto).toBe(jumps);
    }
  });

  test("the scrolling of the jump itself is not taken for the person's", async () => {
    const page = slowly();
    await page.open();
    const el = page.panel("gpus.temp");
    const into = el.scrollIntoView;
    el.scrollIntoView = (options) => {
      into.call(el, options);
      page.one("view").scrollTop = 240;
    };
    page.view.focusSeries("gpus.temp");
    expect([el.scrolledInto, page.one("view").scrollTop]).toEqual([1, 240]);
    await page.answered();
    expect(el.scrolledInto).toBe(2);
  });

  test("one higher than the room below what stays on top is shown from its title on", async () => {
    const { open, one, panel, view } = onCharts();
    await open();
    one("view").clientHeight = 300;
    one("bar").offsetHeight = 80;
    // 220 are left, and the jump adds 12 above the part and 12 below it.
    panel("host.cpu").offsetHeight = 196;
    panel("host.mem").offsetHeight = 197;
    view.focusSeries("host.cpu");
    view.focusSeries("host.mem");
    expect([panel("host.cpu").scrolledTo, panel("host.mem").scrolledTo]).toEqual(["nearest", "start"]);
  });

  test("leaves an enlarged panel first", async () => {
    const { open, panel, click, view } = onCharts();
    await open();
    await click(panel("gpus.util").find("host-monitor-enlarge")[0]);
    view.focusSeries("gpus.mem");
    expect(panel("gpus.mem").hidden).toBe(false);
    expect(panel("gpus.mem").scrolledInto).toBe(1);
  });

  test("a GPU panel enlarged before the first answer is left when there are no cards", async () => {
    for (const [series, left] of [["gpus.util", true], ["host.cpu", false]]) {
      let release;
      const slow = new Promise((resolve) => {
        release = resolve;
      });
      const { doc, open, one, panel, click } = harness({ summaries: [slow], ...(left ? CHARTS : { tab: "server" }) });
      await open();
      await click(panel(series).find("host-monitor-enlarge")[0]);
      const elsewhere = doc.createElement("textarea");
      elsewhere.focus();
      release(reply(200, answer({ provider: "none", gpus: [], atMs: null })));
      await settle();
      expect(one("view").dataset.enlarged).toBe(String(!left));
      expect(one("overtime").hidden).toBe(true);
      expect(one("server").hidden).toBe(false);
      expect(panel("host.cpu").hidden).toBe(false);
      expect(panel("host.load").hidden).toBe(!left);
      // Nobody pressed a button: the keyboard stays where it was.
      expect(doc.activeElement).toBe(elsewhere);
    }
  });
});

describe("the quiet switch", () => {
  const done = (overrides) =>
    reply(200, { requested: true, saved: true, quiet: true, quietState: "on", quietSinceMs: START_MS, ...overrides });

  test("pausing asks once, says what it means, and shows what the server reports", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const h = harness({
      summaries: [reply(200, answer()), reply(200, paused())],
      quietReplies: [slow],
    });
    await h.open();
    expect([switchText(h), h.one("resume").hidden]).toEqual(["Pause GPU sampling", true]);
    expect(h.one("confirm").hidden).toBe(true);
    await h.click(menuButton(h, "more"));
    await h.click(switchOf(h));
    expect(h.state.quiet).toEqual([]);
    expect(h.one("confirm").hidden).toBe(false);
    expect(h.one("confirm-text").textContent).toBe(
      "This pauses GPU readings for everyone and leaves a gap in the history. The server's own figures go on.",
    );
    expect(h.doc.activeElement).toBe(h.one("confirm-cancel"));
    await h.click(h.one("confirm-pause"));
    expect(h.state.quiet).toEqual([true]);
    expect(h.one("confirm").hidden).toBe(true);
    // Nobody can press it again before the answer.
    expect(switchOf(h)).toBeUndefined();
    // Nothing is called paused before the server says so.
    expect(h.one("state-text").textContent).toBe("Live · 3 s ago");
    release(done());
    await settle();
    // "Resume" stands on the line while it is paused, and has the keyboard now.
    const resume = h.one("resume");
    expect([resume.hidden, resume.disabled, resume.textContent, resume.getAttribute("aria-label")]).toEqual([false, false, "Resume", "Resume GPU sampling"]);
    expect([switchOf(h) === resume, h.doc.activeElement === resume]).toEqual([true, true]);
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.state.summaries).toBe(2);
  });

  const loaded = answer({ gpus: [card(0, { utilPercent: 100 }), card(1)], totals: { ...answer().totals, utilPercent: 55 } });
  const pauseWith = async (quietAnswer) => {
    // The summary asked for after the switch does not come.
    const h = onCharts({ summaries: [reply(200, loaded), new Promise(() => {})], quietReplies: [quietAnswer] });
    await h.open();
    const drawn = {
      busy: () => busyOf(h),
      values: () => h.all("panel-value").map((el) => el.textContent),
    };
    expect(drawn.busy()).toEqual(["100%", "10%"]);
    expect(drawn.values()[0]).toBe("Mean 55%");
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(h.state.summaries).toBe(2);
    return { ...h, ...drawn };
  };

  test("a confirmed pause leaves no live figure of the cards, before the next summary comes", async () => {
    const h = await pauseWith(done());
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.busy()).toEqual(["n/a", "n/a"]);
    await h.show("server");
    expect(h.values()).toEqual([...Array(4).fill("n/a"), "32%", "42 / 128 GiB", "3.24", "Total 47 Wh"]);
    await h.show("overview");
    expect(cardNotes(h)[0]).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
    // What stays true without a reading stays.
    expect(spokenOf(h)[0]).toContain("memory n/a / 48 GiB");
    expect(spokenOf(h)[0]).toContain("power n/a / 300 W");
    expect(h.panel("gpus.power").find("host-monitor-limit")[0].textContent).toBe("Limit 300 W");
    expect(h.chartOf("gpus.util").inputs.at(-1).series[0].values).toEqual([1, 2, 3]);
    expect(h.panel("gpus.util").find("host-monitor-legend-value")[0].textContent).toBe("3%");
  });

  test("a reader that may still run keeps the last figures", async () => {
    for (const quietState of ["stopping", "failed"]) {
      const h = await pauseWith(done({ quietState }));
      expect(h.busy()).toEqual(["100%", "10%"]);
      expect(h.values()[0]).toBe("Mean 55%");
    }
  });

  test("Cancel and Escape ask nothing and give the focus back", async () => {
    const h = harness();
    await h.open();
    await h.click(switchOf(h));
    await h.click(h.one("confirm-cancel"));
    expect(h.one("confirm").hidden).toBe(true);
    // To the menu that has it, or to "Resume" itself.
    expect(h.doc.activeElement).toBe(menuButton(h, "more"));
    const resuming = harness({ summaries: [reply(200, paused())] });
    await resuming.open();
    await resuming.click(switchOf(resuming));
    await resuming.click(resuming.one("confirm-cancel"));
    expect(resuming.doc.activeElement).toBe(resuming.one("resume"));
    await h.click(switchOf(h));
    expect(h.one("confirm").fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect(h.one("confirm").hidden).toBe(true);
    expect(h.state.quiet).toEqual([]);
  });

  describe("what runs on the cards", () => {
    const RUNNING = "Something is running on the cards now. Switching the reader changes the conditions inside a running job.";
    const UNKNOWN = "It is not known whether something is running on the cards. If a job is running, switching the reader changes the conditions inside it.";
    const holding = { atMs: START_MS, list: [{ id: "c:one", kind: "container", container: null, account: null, own: false, startedAtS: null, engine: "vLLM", model: null, program: null, settings: [], cards: [{ index: 0, memoryUsedBytes: GIB, processes: 1 }] }] };
    const nobody = { atMs: START_MS, list: [] };
    const idle = [card(0), card(1, { utilPercent: 0 })];
    const asked = ({ one }) => (one("confirm-running").hidden ? "" : one("confirm-running").textContent);
    const started = () => done({ requested: false, quiet: false, quietState: "off", quietSinceMs: null });
    const open = async (body, quietReplies = [started()]) => {
      const h = harness({ summaries: [reply(200, body)], quietReplies });
      await h.open();
      await h.click(switchOf(h));
      return h;
    };

    test("the question before a pause says so, by the holders or by a busy card nobody accounts for", async () => {
      for (const body of [answer({ gpus: idle, holders: holding }), answer({ holders: null }), answer()]) {
        const h = await open(body);
        expect(h.one("confirm").hidden).toBe(false);
        expect(asked(h)).toBe(RUNNING);
        expect(h.one("confirm-text").textContent).toMatch(/^This pauses GPU readings for everyone/);
        // Before the buttons.
        const words = h.one("confirm").children.findIndex((el) => el.contains(h.one("confirm-running")));
        expect(words).toBeLessThan(h.one("confirm").children.indexOf(h.one("confirm-actions")));
      }
    });

    test("a busy card counts beside an empty list too", async () => {
      expect(asked(await open(answer({ holders: nobody })))).toBe(RUNNING);
    });

    test("with cards known to be free a pause asks what it always did, and resuming asks nothing", async () => {
      const h = await open(answer({ gpus: idle, holders: nobody }));
      expect([h.one("confirm").hidden, asked(h)]).toEqual([false, ""]);
      // Its reader has not ended yet, so the list is still told.
      const free = await open(answer({ gpus: idle, quiet: true, quietState: "stopping", holders: nobody }));
      expect(free.state.quiet).toEqual([false]);
      expect(free.one("confirm").hidden).toBe(true);
    });

    test("when it is not known, a pause says that", async () => {
      for (const body of [answer({ gpus: idle, holders: null }), answer({ gpus: idle })]) {
        const h = await open(body);
        expect([h.one("confirm").hidden, asked(h)]).toEqual([false, UNKNOWN]);
      }
    });

    test("the open question follows the cards", async () => {
      const bodies = [answer({ holders: holding }), answer({ gpus: idle, holders: null }), answer({ gpus: idle, holders: nobody })];
      const h = harness({ summaries: bodies.map((body) => reply(200, body)) });
      await h.open();
      await h.click(switchOf(h));
      expect(asked(h)).toBe(RUNNING);
      for (const words of [UNKNOWN, ""]) {
        await h.advance(5000);
        expect([h.one("confirm").hidden, asked(h)]).toEqual([false, words]);
      }
    });

    // After a pause nothing is read, so not known is the usual case, also when a card was busy
    // in the last reading. A reader that could not be stopped goes on telling of the cards.
    for (const [name, overrides, words] of [
      ["while something runs", { quietState: "failed", holders: null }, RUNNING],
      ["when it is not known", { holders: null }, UNKNOWN],
      ["on a server that sends no holders", {}, UNKNOWN],
    ]) {
      test(`resuming asks too, ${name}`, async () => {
        const still = reply(200, paused(overrides));
        const h = harness({ summaries: [still, still, reply(200, answer())], quietReplies: [started()] });
        await h.open();
        await h.click(switchOf(h));
        expect(h.state.quiet).toEqual([]);
        expect(h.one("confirm").getAttribute("aria-label")).toBe("Resume GPU sampling?");
        expect([h.one("confirm-text").textContent, asked(h)]).toEqual(["This starts the GPU readings again for everyone.", words]);
        expect(h.one("confirm-pause").textContent).toBe("Resume sampling");
        expect(h.doc.activeElement).toBe(h.one("confirm-cancel"));
        // The next summary, still paused, leaves the question open.
        await h.advance(5000);
        expect(h.one("confirm").hidden).toBe(false);
        await h.click(h.one("confirm-pause"));
        expect(h.state.quiet).toEqual([false]);
        expect(h.one("confirm").hidden).toBe(true);
        expect(switchText(h)).toBe("Pause GPU sampling");
      });
    }

    test("a question that somebody else answered meanwhile goes away", async () => {
      const h = harness({ summaries: [reply(200, paused({ holders: holding })), reply(200, answer({ holders: holding }))] });
      await h.open();
      await h.click(switchOf(h));
      await h.advance(5000);
      expect(h.one("confirm").hidden).toBe(true);
    });
  });

  test("a pause that could not be saved says so beside the state, until the next try", async () => {
    const error = "The pause is in force but could not be saved: it will not survive a restart.";
    const h = harness({
      summaries: [reply(200, answer()), reply(200, paused())],
      quietReplies: [
        reply(500, { error, requested: true, saved: false, quiet: true, quietState: "on", quietSinceMs: START_MS }),
        done({ requested: false, quiet: false, quietState: "off" }),
      ],
    });
    await h.open();
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.one("state-error").textContent).toBe(error);
    expect(h.state.states.at(-1)).toMatchObject({ kind: "paused", error });
    await h.advance(10_000);
    expect(h.one("state-error").textContent).toBe(error);
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(h.one("state-error").textContent).toBe("");
  });

  test("no answer at all: the switch stays where it was and says so", async () => {
    const h = harness({ summaries: [reply(200, paused())], quietReplies: [new Error("offline")] });
    await h.open();
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(switchOf(h).disabled).toBe(false);
    expect(switchText(h)).toBe("Resume GPU sampling");
    expect(h.one("state-error").textContent).toBe("The switch got no answer from the server. Try again.");
  });

  test("a switch that is given up after its deadline says so and can be pressed again", async () => {
    let giveUp;
    const slow = new Promise((_resolve, reject) => {
      giveUp = () => reject(Object.assign(new Error("deadline"), { name: "TimeoutError" }));
    });
    const h = harness({ quietReplies: [slow] });
    await h.open();
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(switchOf(h)).toBeUndefined();
    giveUp();
    await settle();
    expect(h.one("state-error").textContent).toBe("The switch got no answer from the server. Try again.");
    expect(switchText(h)).toBe("Pause GPU sampling");
    expect(h.doc.activeElement).toBe(menuButton(h, "more"));
  });

  test("someone who may no longer use it loses the open question and the open menu", async () => {
    const lost = { summaries: [reply(200, answer()), reply(200, answer({ mayQuiet: false }))] };
    const asked = harness(lost);
    await asked.open();
    await asked.click(switchOf(asked));
    expect(asked.one("confirm").hidden).toBe(false);
    await asked.advance(5000);
    expect(asked.one("confirm").hidden).toBe(true);
    // Also a press that was already on its way changes nothing.
    await asked.click(asked.one("confirm-pause"));
    expect(asked.state.quiet).toEqual([]);

    const menu = harness(lost);
    await menu.open();
    await menu.click(menuButton(menu, "more"));
    expect(menu.doc.activeElement).toBe(switchOf(menu));
    await menu.advance(5000);
    // Nothing is left in it: it goes, and the keyboard to the shown tab.
    expect([menu.one("more").hidden, menuButton(menu, "more").getAttribute("aria-expanded"), menu.pressed.size]).toEqual([true, "false", 0]);
    expect(menu.doc.activeElement.id).toBe("host-monitor-tab-overview");
  });

  test("a summary asked for before the switch does not turn it back", async () => {
    let release;
    const old = new Promise((resolve) => {
      release = resolve;
    });
    const h = harness({ summaries: [reply(200, answer()), old, reply(200, paused())], quietReplies: [done()] });
    await h.open();
    await h.advance(5000);
    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    release(reply(200, answer()));
    await settle();
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
  });

  test("is there only for those who may use it, and only with cards", async () => {
    for (const overrides of [{ mayQuiet: false }, { provider: "none", gpus: [] }]) {
      const h = harness({ summaries: [reply(200, answer(overrides))] });
      await h.open();
      expect([switchOf(h), h.one("more").hidden, h.one("resume").hidden]).toEqual([undefined, true, true]);
    }
  });

  test("the menu \"More\" has the pause, and while it is paused \"Resume\" stands on the line in its place", async () => {
    const h = onCharts({ summaries: [reply(200, answer()), reply(200, paused())], quietReplies: [done()] });
    await h.open();
    const more = menuButton(h, "more");
    const labels = () => h.one("more").find("host-monitor-menu-item").map((el) => el.textContent);
    expect([more.getAttribute("aria-label"), more.getAttribute("aria-expanded"), labels()]).toEqual(["More", "false", ["Pause GPU sampling"]]);
    // What it has are things to do, of which none is chosen.
    expect(entryIn(h, "more", "Pause GPU sampling").getAttribute("role")).toBe("menuitem");
    await h.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(switchOf(h).fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect([more.getAttribute("aria-expanded"), h.doc.activeElement === more]).toEqual(["false", true]);

    await h.click(switchOf(h));
    await h.click(h.one("confirm-pause"));
    expect(h.one("line").children.filter((el) => !el.hidden && el.contains(switchOf(h)))).toEqual([h.one("resume")]);
    // This server does not tell what is read, so nothing is left for the menu.
    expect([labels(), h.one("more").hidden]).toEqual([[], true]);
  });
});

describe("states", () => {
  const chartNotes = (h) => h.all("chart-note").map((el) => el.textContent);
  // The same of the charts on the shown tab: the four of the cards, or the server's three.
  const shownNotes = (h) =>
    h.all("tabpanel").find((el) => !el.hidden).find("host-monitor-chart-note").map((el) => el.textContent);
  // An answer that has the temperature and the power, and no other line.
  const withLines = (keys) => keys.filter((key) => /temp|power/.test(key)).map((key) => ({ key, avg: [1, 2] }));
  // On Overview, and then on Server.
  const notesOfBoth = async (h) => {
    const found = shownNotes(h);
    await h.show("server");
    found.push(...shownNotes(h));
    await h.show("overview");
    return found;
  };

  test("loading: eight panels in place, each chart says so", async () => {
    const h = onCharts({ summaries: [new Promise(() => {})] });
    await h.open();
    expect(h.one("state-text").textContent).toBe("Loading");
    expect(h.all("panel").length).toBe(8);
    expect(h.one("overtime").hidden).toBe(false);
    expect(chartNotes(h)).toEqual(Array(7).fill("Loading"));
    expect(h.one("view").dataset.state).toBe("loading");
  });

  test("live: the cards and the server's row", async () => {
    const h = onCharts();
    await h.open();
    expect(cardsOf(h).map((el) => el.getAttribute("aria-label"))[1]).toBe(
      "GPU 1, Example GPU 48GB: busy 10%, memory 12 / 48 GiB, power 100 / 300 W, temperature 51 °C (slows at 90 °C). Opens this card.",
    );
    expect(cardsOf(h)[1].find("host-monitor-fill")[0].style.width).toBe("10%");
    expect(h.all("server-value").map((el) => el.textContent)).toEqual(["32%", "42 / 128 GiB", "3.24"]);
    expect(await notesOfBoth(h)).toEqual(Array(7).fill(""));
    expect(h.panel("gpus.util").getAttribute("aria-label")).toBe("GPU busy, now Mean 5%");
    // While all is well there is no note; the card's model is behind it.
    expect(cardNotes(h)).toEqual(["", ""]);
    expect(cardsOf(h).map(({ title }) => title)).toEqual(Array(2).fill("Example GPU 48GB · slows at 90 °C"));
  });

  test("the same cards and legends stay in the page when a new reading comes", async () => {
    const h = onCharts();
    await h.open();
    const [own] = cardsOf(h);
    const entry = h.all("legend-entry")[0];
    await h.advance(5000);
    expect(cardsOf(h)[0]).toBe(own);
    expect(h.all("legend-entry")[0]).toBe(entry);
  });

  test("paused: n/a on the cards with the time of the last reading, the server goes on", async () => {
    const h = onCharts({ summaries: [reply(200, answer()), reply(200, paused())] });
    await h.open();
    await h.advance(5000);
    expect(h.one("view").dataset.state).toBe("paused");
    expect(busyOf(h)).toEqual(["n/a", "n/a"]);
    expect(cardNotes(h)[0]).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
    expect(h.panel("host.cpu").find("host-monitor-panel-value")[0].textContent).toBe("32%");
  });

  test("opened in a pause: the time of the last reading, and without one no note", async () => {
    for (const [summary, note] of [[paused(), /^Last reading \d\d:\d\d:\d\d$/], [pausedFromStart(), /^$/]]) {
      const h = onCharts({ summaries: [reply(200, summary)] });
      await h.open();
      await h.advance(5000);
      expect(busyOf(h)).toEqual(["n/a", "n/a"]);
      expect(cardNotes(h)).toEqual([expect.stringMatching(note), expect.stringMatching(note)]);
      expect(cardsOf(h)[0].title).toStartWith("Example GPU 48GB");
      expect(["util", "mem", "temp", "power"].map((name) => h.panel(`gpus.${name}`).find("host-monitor-panel-value")[0].textContent)).toEqual(Array(4).fill("n/a"));
    }
  });

  test("no fresh data: the last values stay, with their time", async () => {
    const h = onCharts({ summaries: [reply(200, answer()), reply(200, answer({ stale: true }))] });
    await h.open();
    await h.advance(37_000);
    expect(h.one("state-text").textContent).toBe("No fresh data for 38 s");
    expect(busyOf(h)[1]).toBe("10%");
    expect(cardNotes(h)[0]).toMatch(/^Last reading /);
  });

  test("three requests without an answer make the figures old, not empty", async () => {
    const h = onCharts({ summaries: [reply(200, answer()), new Error("offline")] });
    await h.open();
    await h.advance(10_000);
    expect(h.one("view").dataset.state).toBe("live");
    await h.advance(5000);
    expect(h.one("view").dataset.state).toBe("stale");
    expect(busyOf(h)[1]).toBe("10%");
  });

  test("example data is marked in the state line, and on a card that is missing", async () => {
    const shown = (gpus) => reply(200, answer({ provider: "synthetic", gpus }));
    const h = onCharts({ summaries: [shown([card(0), card(1)]), shown([card(0)])] });
    await h.open();
    expect(h.one("demo").hidden).toBe(false);
    expect(h.one("demo").textContent).toBe("Example data");
    await h.advance(5000);
    expect(cardNotes(h)[1]).toMatch(/^Example data · Missing since \d\d:\d\d:\d\d$/);
  });

  test("no cards: one line, and only the server's panels and history", async () => {
    const h = onServer({ summaries: [reply(200, answer({ provider: "none", gpus: [], atMs: null }))] });
    await h.open();
    expect(h.one("state-text").textContent).toBe("No cards found on this server");
    expect(["overview-now", "overtime", "lane-cards"].map((name) => h.one(name).hidden)).toEqual([true, true, true]);
    expect(h.one("view").dataset.cards).toBe("none");
    expect(h.state.asked).toEqual([[900, SERVER_KEYS]]);
    expect(h.panel("host.load").hidden).toBe(false);
  });

  test("a card that disappeared keeps its place and its line", async () => {
    const h = onCharts({
      summaries: [reply(200, answer()), reply(200, answer({ atMs: START_MS + 5000, gpus: [card(0)] }))],
    });
    await h.open();
    await h.advance(5000);
    expect(cardsOf(h).length).toBe(2);
    expect(busyOf(h)[1]).toBe("n/a");
    expect(cardNotes(h)[0]).toBe("");
    expect(cardNotes(h)[1]).toMatch(/^Missing since \d\d:\d\d:\d\d$/);
    expect(h.state.asked.at(-1)[1]).toContain("gpu.1.util");
  });

  test("a card that appears later gets its place and its history at once", async () => {
    const h = onCharts({
      summaries: [reply(200, answer({ gpus: [card(0)] })), reply(200, answer())],
    });
    await h.open();
    await h.click(h.rangeButton("7 days"));
    h.state.asked.length = 0;
    await h.advance(5000);
    expect(cardsOf(h).length).toBe(2);
    expect(h.chosenIn("cards-menu")).toBe("Each card");
    expect(h.state.asked.map(([, keys]) => keys.includes("gpu.1.mem"))).toEqual([true]);
  });

  test("history that cannot be read or has nothing says so in the charts", async () => {
    const failing = onCharts({ history: () => reply(500, {}) });
    await failing.open();
    expect(new Set(await notesOfBoth(failing))).toEqual(new Set(["The history could not be read. Trying again."]));
    failing.state.asked.length = 1;
    await failing.advance(5000);
    expect(failing.state.asked.length).toBe(2);
    const empty = onCharts({
      history: (keys) => reply(200, { t: [1, 2], stepS: 6, series: keys.map((key) => ({ key, avg: [null, null] })) }),
    });
    await empty.open();
    expect(new Set(await notesOfBoth(empty))).toEqual(new Set(["No data in this range"]));
  });

  test("a new range that cannot be read takes the lines of the old one away", async () => {
    for (const [there, first, count] of [[CHARTS, "gpus.util", 4], [{ tab: "server" }, "host.cpu", 3]]) {
      const h = harness({
        ...there,
        history: (keys, rangeS) =>
          rangeS === 900
            ? reply(200, { t: [10, 20], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) })
            : reply(500, {}),
      });
      await h.open();
      h.chartOf(first).onCursor(10, 0);
      await h.click(h.rangeButton("24 h"));
      const nowS = h.state.nowMs / 1000;
      const drawn = h.state.charts.filter(({ inputs }) => inputs.length > 0);
      expect(drawn).toHaveLength(count);
      for (const { inputs } of drawn) {
        expect(inputs.at(-1).t).toEqual([nowS - 86_400, nowS]);
        expect(inputs.at(-1).series.flatMap(({ values }) => values).every((value) => value === null)).toBe(true);
      }
      expect(shownNotes(h)).toEqual(Array(count).fill("The history could not be read. Trying again."));
      // The energy has an answer of its own.
      const ofCharts = h.all("panel").filter((el) => el.dataset.series !== "gpus.energy");
      expect(new Set(ofCharts.flatMap((el) => el.find("host-monitor-legend-value")).map((el) => el.textContent))).toEqual(new Set(["n/a"]));
      expect(h.one("resolution").textContent).toBe("2 min averages");
      expect(h.one("view").dataset.waiting).toBe("false");
      // The empty charts have no moment to point at.
      h.chartOf(first).onCursor(nowS, 1);
      expect(h.one("time").textContent).toBe("Values now");
      h.state.asked.length = 0;
      await h.advance(5000);
      expect(h.state.asked.map(([rangeS]) => rangeS)).toEqual([86_400]);
      // The next range that fails gets its own empty time axis.
      await h.click(h.rangeButton("7 days"));
      const laterS = h.state.nowMs / 1000;
      expect(h.chartOf(first).inputs.at(-1).t).toEqual([laterS - 604_800, laterS]);
    }
  });

  test("a failed refresh of the same range keeps its lines", async () => {
    for (const [there, last, charts] of [[CHARTS, "gpus.power", 4], [{ tab: "server" }, "host.load", 3]]) {
      const h = harness({
        ...there,
        history: (keys, _rangeS, count) =>
          count > 1
            ? reply(500, {})
            : reply(200, { t: [10, 20], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) }),
      });
      await h.open();
      await h.advance(5000);
      expect(h.state.asked.length).toBe(2);
      expect(h.chartOf(last).inputs.at(-1).series[0].values).toEqual([1, 2]);
      expect(shownNotes(h)).toEqual(Array(charts).fill(""));
    }
  });

  test("a refresh that fails says so also where the last answer had nothing", async () => {
    const h = onCharts({
      history: (keys, _rangeS, count) =>
        count > 1
          ? reply(500, {})
          : reply(200, { t: [10, 20], stepS: 6, series: withLines(keys) }),
    });
    await h.open();
    expect(shownNotes(h)).toEqual(["No data in this range", "No data in this range", "", ""]);
    await h.advance(5000);
    expect(h.state.asked.length).toBe(2);
    expect(shownNotes(h)).toEqual([
      "The history could not be read. Trying again.",
      "The history could not be read. Trying again.",
      "",
      "",
    ]);
  });

  test("an answer without a line for a panel is no data; loading is said only before an answer", async () => {
    const h = onCharts({
      history: (keys, _rangeS, count) =>
        count > 1
          ? new Promise(() => {})
          : reply(200, { t: [10, 20], stepS: 6, series: withLines(keys) }),
    });
    await h.open();
    const noData = ["No data in this range", "No data in this range", "", ""];
    expect(shownNotes(h)).toEqual(noData);
    // Asking again does not make the answer it has unknown.
    await h.advance(5000);
    expect(h.state.asked.length).toBe(2);
    expect(shownNotes(h)).toEqual(noData);
    // Other lines have no answer yet, and the server's are the same ones.
    await h.pick("cards-menu", "All together");
    expect(shownNotes(h)).toEqual(Array(4).fill("Loading"));
    const server = onServer({
      history: (keys, _rangeS, count) =>
        count > 1 ? new Promise(() => {}) : reply(200, { t: [10, 20], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) }),
    });
    await server.open();
    await server.pick("energy-cards", "GPU 1");
    expect(shownNotes(server)).toEqual(["", "", ""]);
  });

  test("a screen reader hears a change of state, not every reading", async () => {
    const h = onCharts({ summaries: [reply(200, answer()), reply(200, answer()), reply(200, paused())] });
    await h.open();
    const said = h.one("announcement");
    expect(said.getAttribute("role")).toBe("status");
    expect(said.textContent).toBe("");
    await h.advance(5000);
    expect(said.textContent).toBe("");
    await h.advance(5000);
    expect(said.textContent).toBe("GPU sampling paused");
  });
});

describe("the engines' own figures", () => {
  const NOW_S = START_MS / 1000;
  const holding = (id, port, index, overrides = {}) => ({
    id,
    kind: "container",
    container: "3f2a9c1d7b4e",
    account: "root",
    own: false,
    startedAtS: NOW_S - 720,
    engine: "vLLM",
    model: "example-org/example-model-70b",
    program: "python3",
    settings: [{ name: "port", value: "8999" }],
    enginePort: port,
    enginePage: true,
    cards: [{ index, memoryUsedBytes: 41 * GIB, processes: 1 }],
    ...overrides,
  });
  const figures = (overrides = {}) => ({
    holderId: "c:one",
    port: 8000,
    atMs: START_MS,
    requestsRunning: 6,
    requestsWaiting: 2,
    tokensOutPerS: 150,
    tokensInPerS: 1240,
    firstTokenS: 0.3,
    cachePercent: 37,
    tokensOutTotal: 1_200_000,
    tokensOutGrowth: 2250,
    ...overrides,
  });
  const LINE = "6 running · 2 waiting · 150 tokens/s out · 1,240 tokens/s in · first token 0.30 s · cache 37%";
  const list = [holding("c:one", 8000, 1), holding("c:two", 8001, 0, { engine: "llama.cpp", model: "small.gguf" })];
  const told = (engines, overrides = {}) =>
    reply(200, answer({ holders: { atMs: START_MS, list }, engines, ...overrides }));
  const part = (row, name) => row.children.find((cell) => cell.dataset.part === name);
  const lines = ({ all }) => all("holder").map((row) => (part(row, "engine").hidden ? null : part(row, "engine").textContent));
  const PANEL = "engines.out";
  const noteOf = (page) => page.panel(PANEL).find("host-monitor-chart-note")[0];
  const labels = (page) => page.panel(PANEL).find("host-monitor-legend-label").map((el) => el.textContent);
  const valueOf = (page) => page.panel(PANEL).find("host-monitor-panel-value")[0].textContent;
  const run = (port, overrides = {}) => ({
    ...holding("c:old", port, 0),
    cards: [0],
    startedAtS: null,
    firstSeenS: NOW_S - 800,
    lastSeenS: NOW_S - 550,
    endedAtS: NOW_S - 540,
    endedUnseen: false,
    peakMemoryBytes: 40 * GIB,
    ...overrides,
  });
  const runsReply = (rangeS, runs) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, runs, truncated: false, unknown: [] });

  describe("the line under a holder", () => {
    test("only where the holder has an entry; a refresh writes into the same place", async () => {
      const page = onServer({ summaries: [told([figures()]), told([figures({ requestsWaiting: 0 })]), told([])] });
      await page.open();
      // In the order of the cards: the second holder has the first card.
      expect(lines(page)).toEqual([null, LINE]);
      const cell = part(page.all("holder")[1], "engine");
      expect(cell.title).toContain("while requests wait it looks better than it is");
      await page.advance(5000);
      expect(part(page.all("holder")[1], "engine")).toBe(cell);
      expect(cell.textContent).toStartWith("6 running · 0 waiting · ");
      await page.advance(5000);
      expect(lines(page)).toEqual([null, null]);
    });

    test("nothing known of the engine: a sentence, and n/a at the panel", async () => {
      const none = { requestsRunning: null, requestsWaiting: null, tokensOutPerS: null, tokensInPerS: null, firstTokenS: null, cachePercent: null };
      const page = onServer({ summaries: [told([figures(none)])] });
      await page.open();
      expect(lines(page)).toEqual([null, "The engine's figures are not known right now."]);
      expect(valueOf(page)).toBe("n/a");
    });
  });

  test("engines not read, or a server that does not know them: nothing of them anywhere", async () => {
    for (const engines of [null, undefined]) {
      const page = onServer({ summaries: [told(engines)], runs: (rangeS) => runsReply(rangeS, [run(9000)]) });
      await page.open();
      expect(lines(page)).toEqual([null, null]);
      expect(page.all("holder-head").find((el) => el.dataset.part === "engine").hidden).toBe(true);
      expect([page.all("panel").length, page.state.charts.length, page.panel(PANEL)]).toEqual([8, 7, undefined]);
      await page.show("overview");
      expect(page.state.asked).toEqual([[900, SERVER_KEYS], [900, [TOTAL_POWER]]]);
    }
  });

  describe("the panel", () => {
    test("on Overview behind the lanes, with a line per engine and the sum now", async () => {
      const page = onOverview({ summaries: [told([figures(), figures({ holderId: "c:two", port: 8001 })])] });
      await page.open();
      expect(page.one("gpu-panels").children.map((el) => el.dataset.series)).toEqual(["gpus.util", "gpus.mem", "gpus.temp", "gpus.power"]);
      expect(page.one("engine-panels").children).toEqual([page.panel(PANEL)]);
      expect(page.one("engine-panels").parent.dataset.tab).toBe("overview");
      expect(page.state.asked).toEqual([[900, [TOTAL_POWER, "engine.8000.out", "engine.8001.out"]]]);
      expect(labels(page)).toEqual(["vLLM · example-model-70b", "llama.cpp · small.gguf"]);
      expect(page.chartOf(PANEL).inputs.at(-1).series.map(({ color }) => color)).toEqual(["--chart-gpu-0", "--chart-gpu-1"]);
      expect(valueOf(page)).toBe("Total 300 tokens/s");
      expect(noteOf(page).hidden).toBe(true);
      page.view.close();
      expect(page.state.charts.length).toBe(8);
      expect(page.state.charts.every((chart) => chart.destroyed)).toBe(true);
    });

    test("without a line it says that no engine reported, once that is known", async () => {
      const silent = (keys) => reply(200, { t: [1, 2], stepS: 6, series: keys.map((key) => ({ key, avg: key.startsWith("engine") ? [null, null] : [1, 2] })) });
      const page = onOverview({ summaries: [told([figures()])], history: silent });
      await page.open();
      expect(noteOf(page).textContent).toBe("No engine reported in this range");
      expect(labels(page)).toEqual([]);
      const none = onOverview({ summaries: [told([])] });
      await none.open();
      expect(noteOf(none).textContent).toBe("No engine reported in this range");
      const waiting = onOverview({ summaries: [told([])], runs: () => new Promise(() => {}) });
      await waiting.open();
      expect(noteOf(waiting).textContent).toBe("Loading");
    });

    test("one card chosen: the engines on it, and where there is none that is said", async () => {
      const page = onOverview({ summaries: [told([figures()])] });
      await page.open(CHARTS);
      cardsOf(page)[0].fire("mouseenter");
      expect(page.chartOf(PANEL).highlights).toEqual([]);
      await page.pick("cards-menu", "GPU 1");
      expect(page.state.asked.at(-1)[1]).toEqual([...cardKeys(1), "engine.8000.out"]);
      expect([labels(page), valueOf(page), noteOf(page).hidden]).toEqual([["vLLM · example-model-70b"], "150 tokens/s", true]);
      await page.pick("cards-menu", "GPU 0");
      expect([labels(page), valueOf(page), noteOf(page).textContent]).toEqual([[], "n/a", "Nothing matches the filterClear all"]);
      expect(page.chartOf(PANEL).inputs.at(-1).series).toEqual([]);
    });

    test("another holder on the port gives the line its name and its look", async () => {
      const next = [holding("c:new", 8000, 0, { model: "example-org/new-model" })];
      const page = onOverview({
        summaries: [told([figures()]), told([figures({ holderId: "c:new" })], { holders: { atMs: START_MS, list: next } }), told([], { holders: { atMs: START_MS, list: [] } })],
      });
      await page.open();
      await page.advance(5000);
      expect(labels(page)).toEqual(["vLLM · new-model"]);
      expect(page.panel(PANEL).find("host-monitor-legend-sample")[0].style.color).toBe("var(--chart-gpu-0)");
      // The engine is gone, and so is its port from what is asked for.
      await page.advance(5000);
      expect(labels(page)).toEqual([]);
    });

    test("a port that several engines had: the line has the name of the one that wrote what is drawn", async () => {
      const page = onOverview({
        summaries: [told([figures()])],
        runs: (rangeS) => (rangeS === 900 ? runsReply(rangeS, [run(8000, { model: "example-org/old-model" })]) : reply(500, {})),
      });
      await page.open();
      expect(labels(page)).toEqual(["vLLM · example-model-70b"]);
      const [label] = page.panel(PANEL).find("host-monitor-legend-label");
      expect(label.title).toBe("vLLM · example-org/example-model-70b");
      expect(page.chartOf(PANEL).inputs.at(-1).series[0].label).toBe("vLLM · example-model-70b");
      // The runs of another range say nothing of this one.
      await page.click(page.rangeButton("1 h"));
      expect(labels(page)).toEqual(["vLLM · example-model-70b"]);
    });

    test("engines that followed each other on a port: a line for each, and a row that says when it ran and how fast", async () => {
      const t = [780, 660, 420, 60].map((ago) => NOW_S - ago);
      const old = run(8000, { model: "example-org/old-model", usage: { tokensOutPerS: 25 } });
      const own = run(8000, { id: "c:one", firstSeenS: NOW_S - 500, lastSeenS: NOW_S - 5, endedAtS: null, cards: [1], usage: null });
      const page = onOverview({
        summaries: [told([figures()])],
        runs: (rangeS) => runsReply(rangeS, [old, own, run(null, { id: "c:unread" })]),
        history: (keys) => reply(200, { t, stepS: 60, series: keys.map((key) => ({ key, avg: [20, 30, 140, 150], max: [22, 33, 145, 160], min: [18, 27, 130, 140] })) }),
      });
      await page.open();
      expect(labels(page)).toEqual(["vLLM · old-model", "vLLM · example-model-70b"]);
      const drawn = page.chartOf(PANEL).inputs.at(-1).series;
      expect(drawn.map(({ values }) => values)).toEqual([[20, 30, null, null], [null, null, 140, 150]]);
      expect(drawn.map(({ color }) => color)).toEqual(["--chart-gpu-0", "--chart-gpu-1"]);
      // A run whose engine was not read has no row here.
      const rows = page.all("engine-run");
      const cell = (row, name) => part(row, name).textContent;
      expect(page.one("engine-runs").hidden).toBe(false);
      expect(rows.map((row) => ["who", "cards", "to", "mean", "highest"].map((name) => cell(row, name)))).toEqual([
        ["vLLM · example-model-70b", "GPU 1", "still running", "n/a", "160 tokens/s"],
        ["vLLM · old-model", "GPU 0", cell(rows[1], "to"), "25 tokens/s", "33 tokens/s"],
      ]);
      rows[1].fire("mouseenter");
      expect(page.chartOf(PANEL).highlights).toEqual([drawn[0].key]);
      rows[1].fire("mouseleave");
      expect(page.chartOf(PANEL).highlights.at(-1)).toBeNull();
      await page.click(page.panel(PANEL).find("host-monitor-enlarge")[0]);
      expect(page.one("engine-runs").hidden).toBe(true);
    });

    test("one model on two ports: one colour, a pattern for each line in the legend; the other panels keep their marks", async () => {
      const same = [holding("c:one", 8000, 1), holding("c:two", 8001, 0)];
      const page = onOverview({
        summaries: [told([figures(), figures({ holderId: "c:two", port: 8001 })], { holders: { atMs: START_MS, list: same } })],
      });
      await page.open();
      const samples = page.panel(PANEL).find("host-monitor-legend-sample");
      expect(samples.map(({ style }) => [style.color, style.background])).toEqual([
        ["var(--chart-gpu-0)", "currentColor"],
        ["var(--chart-gpu-0)", "repeating-linear-gradient(90deg, currentColor 0px 9px, transparent 9px 13px)"],
      ]);
      expect(labels(page)).toEqual(["vLLM · example-model-70b, port 8000", "vLLM · example-model-70b, port 8001"]);
      expect(page.chartOf(PANEL).inputs.at(-1).series.map(({ dash }) => dash)).toEqual([[], [9, 4]]);
      await page.pick("cards-menu", "Each card");
      expect(page.panel("gpus.power").find("host-monitor-legend-sample")).toEqual([]);
      expect(page.panel("gpus.power").find("host-monitor-mark")).toHaveLength(2);
    });

    test("a pause leaves it, an answer without engines takes it away", async () => {
      const page = onOverview({
        summaries: [told([figures()]), reply(200, paused({ holders: null, engines: null })), told(null)],
      });
      await page.open();
      await page.click(page.panel(PANEL).find("host-monitor-enlarge")[0]);
      await page.advance(5000);
      expect(page.panel(PANEL).hidden).toBe(false);
      expect(valueOf(page)).toBe("n/a");
      const chart = page.chartOf(PANEL);
      await page.advance(5000);
      expect(page.panel(PANEL)).toBeUndefined();
      expect(chart.destroyed).toBe(true);
      // It was the enlarged one, with the keyboard on its button.
      expect(page.one("view").dataset.enlarged).toBe("false");
      expect(page.doc.activeElement).toBe(page.rangeButton("15 min"));
    });

    test("a confirmed pause leaves no rate from before", async () => {
      const page = onOverview({
        summaries: [told([figures()]), new Promise(() => {})],
        quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
      });
      await page.open();
      await page.click(switchOf(page));
      await page.click(page.one("confirm-pause"));
      expect(valueOf(page)).toBe("n/a");
    });
  });

  describe("engines that ran earlier", () => {
    test("the history of a new range waits for its runs, so that no request is made twice", async () => {
      const order = [];
      const page = onOverview({
        summaries: [told([figures()])],
        runs: (rangeS) => {
          order.push("runs");
          return runsReply(rangeS, [run(rangeS === 900 ? 9000 : 9001)]);
        },
        history: (keys) => {
          order.push(keys.filter((key) => key.startsWith("engine")).join());
          return reply(200, { t: [1, 2], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) });
        },
      });
      await page.open();
      await page.click(page.rangeButton("30 days"));
      expect(order).toEqual(["runs", "engine.8000.out,engine.9000.out", "runs", "engine.8000.out,engine.9001.out"]);
      // The run that is gone names its port's line.
      expect(labels(page)).toEqual(["vLLM · example-model-70b, port 8000", "vLLM · example-model-70b, port 9001"]);
      // Not more often than without engines.
      await page.advance(290_000);
      expect(order.length).toBe(4);
    });

    test("runs that fail or do not answer hold nothing up for longer than an interval", async () => {
      const failing = onOverview({ summaries: [told([figures()])], runs: () => reply(500, {}) });
      await failing.open();
      expect(failing.state.asked.length).toBe(1);
      const silent = onOverview({ summaries: [told([figures()])], runs: () => new Promise(() => {}) });
      await silent.open();
      expect(silent.state.asked.length).toBe(0);
      await silent.advance(5000);
      expect(silent.state.asked.map(([, keys]) => keys.at(-1))).toEqual(["engine.8000.out"]);
    });

    test("a Monitor that was closed meanwhile asks nothing, also when it is open again", async () => {
      let release;
      const slow = new Promise((resolve) => {
        release = resolve;
      });
      const page = onOverview({
        summaries: [told([figures()]), new Promise(() => {})],
        runs: (rangeS, count) => (count === 1 ? slow : runsReply(rangeS, [])),
      });
      await page.open();
      page.view.close();
      await page.open();
      release(runsReply(900, []));
      await settle();
      expect(page.state.asked).toEqual([]);
    });

    test("a page that was hidden meanwhile asks when it is seen again", async () => {
      let release;
      const slow = new Promise((resolve) => {
        release = resolve;
      });
      const page = onOverview({ summaries: [told([figures()])], runs: () => slow });
      await page.open();
      page.state.hidden = true;
      release(runsReply(900, []));
      await settle();
      expect(page.state.asked.length).toBe(0);
      page.state.hidden = false;
      page.view.wake();
      await settle();
      expect(page.state.asked.length).toBe(1);
    });
  });

  describe("what an earlier run wrote", () => {
    const usage = (overrides = {}) => ({
      utilPercent: 87, powerW: 640, energyWh: 187.5, hottestC: 78, coveredS: 8000, lengthS: 8000,
      tokensOut: 1_200_000, tokensOutPerS: 150, tokensOutMore: false, ...overrides,
    });
    const heads = ({ all }) => all("earlier-cell").filter(({ hidden }) => !hidden).map((el) => el.textContent);
    const withRuns = (...runs) => onRuns({ runs: (rangeS) => runsReply(rangeS, runs) });

    test("one more column and a sentence, with n/a and nothing for a run without it", async () => {
      const page = withRuns(run(9000, { usage: usage() }), run(9000, { id: "c:older", endedAtS: NOW_S - 600, usage: usage({ tokensOut: null, tokensOutPerS: null }) }));
      await page.open();
      expect(heads(page).slice(6, 10)).toEqual(["Most memory", "Busy", "Energy", "Tokens/s"]);
      expect(page.one("earlier").dataset.tokens).toBe("true");
      const rows = page.all("earlier-run");
      expect(rows.map((row) => part(row, "tokens").textContent)).toEqual(["150", "n/a"]);
      const sentence = "1.2 M tokens, 150 tokens/s on average, 6.4 k tokens per Wh";
      expect(rows[0].title).toContain(`hottest 78 °C. Wrote ${sentence}.`);
      // The card on a phone has no title: it says it in a place of its own.
      expect(rows.map((row) => [part(row, "wrote").hidden, part(row, "wrote").textContent])).toEqual([[false, sentence], [true, ""]]);
      rows[0].fire("mouseenter");
      expect(page.one("run-text").textContent).toContain(`188 Wh. Wrote ${sentence}.`);
    });

    test("no such column when no run of the answer has it", async () => {
      for (const value of [undefined, null, usage({ tokensOut: null, tokensOutPerS: null }), usage({ tokensOut: undefined, tokensOutPerS: undefined })]) {
        const page = withRuns(run(9000, { usage: value }));
        await page.open();
        expect(heads(page)).not.toContain("Tokens/s");
        expect(page.one("earlier").dataset.tokens).toBe("false");
        const [row] = page.all("earlier-run");
        expect([part(row, "tokens").hidden, part(row, "wrote").hidden]).toEqual([true, true]);
      }
    });
  });
});

describe("the disks and the network", () => {
  const SPACE = "host.volumes";
  const FLOW_KEYS = ["host.disk.read", "host.disk.written", "host.net.received", "host.net.sent"];
  const volume = (id, fillPercent, overrides = {}) => ({
    id,
    mount: id === "root" ? "/" : `/${id}`,
    totalBytes: 100 * GIB,
    usedBytes: fillPercent * GIB,
    fillPercent,
    ...overrides,
  });
  const flows = { diskReadBytesPerS: 2048, diskWrittenBytesPerS: 0, netReceivedBytesPerS: null, netSentBytesPerS: null };
  const told = (list, overrides = {}) =>
    reply(200, answer({ host: { ...answer().host, ...flows }, volumes: list && { atMs: START_MS, list }, ...overrides }));
  const valueOf = (page, series) => page.panel(series).find("host-monitor-panel-value")[0].textContent;
  const legendOf = (page, series = SPACE) =>
    page.panel(series).find("host-monitor-legend-entry").map((entry) =>
      ["label", "value", "detail"].map((part) => entry.find("host-monitor-legend-" + part)[0].textContent),
    );

  test("three panels behind Load, with their keys and values", async () => {
    const page = onServer({ summaries: [told([volume("root", 40), volume("data", 71)])] });
    await page.open();
    const server = page.one("server");
    expect(server.find("host-monitor-panel").map((el) => el.dataset.series)).toEqual([
      "host.cpu", "host.mem", "host.load", SPACE, "host.disk", "host.net",
    ]);
    expect(page.state.asked.flatMap(([, keys]) => keys)).toEqual([
      ...SERVER_KEYS, "host.vol.root.fill", "host.vol.data.fill", ...FLOW_KEYS,
    ]);
    expect([SPACE, "host.disk", "host.net"].map((series) => valueOf(page, series))).toEqual([
      "Fullest 71% · /data", "Total 2 KiB/s", "n/a",
    ]);
    expect(legendOf(page)).toEqual([["/", "40%", "40 / 100 GiB"], ["/data", "71%", "71 / 100 GiB"]]);
    // The legend and the value above it are of the same moment.
    expect(legendOf(page, "host.disk")).toEqual([["Read", "2 KiB/s", ""], ["Written", "0 B/s", ""]]);
    expect(legendOf(page, "host.net")).toEqual([["Received", "n/a", ""], ["Sent", "n/a", ""]]);
    // The row of the server's values keeps its three.
    expect(page.all("server-value").length).toBe(3);
    page.view.close();
    expect(page.state.charts.length).toBe(10);
    expect(page.state.charts.every((chart) => chart.destroyed)).toBe(true);
  });

  test("the same on a server without cards", async () => {
    const page = onServer({ summaries: [told([volume("root", 40)], { provider: "none", gpus: [], atMs: null })] });
    await page.open();
    expect(page.one("overtime").hidden).toBe(true);
    expect([SPACE, "host.disk", "host.net"].map((series) => page.panel(series).hidden)).toEqual([false, false, false]);
    expect(valueOf(page, SPACE)).toBe("40% · 40 / 100 GiB");
  });

  test("a server from before them has none of the three, and is asked for none", async () => {
    const page = onServer();
    await page.open();
    expect(page.all("panel").length).toBe(8);
    expect(page.one("extra-panels").hidden).toBe(true);
    expect(page.state.asked).toEqual([[900, SERVER_KEYS]]);
  });

  test("a volume that comes gets its line, one that goes loses it", async () => {
    const page = onServer({
      summaries: [told([volume("root", 40)]), told([volume("data", 71), volume("root", 40)]), told([volume("data", 72)]), told([])],
    });
    const drawn = () => page.chartOf(SPACE).inputs.at(-1).series.map(({ label }) => label);
    await page.open();
    expect(drawn()).toEqual(["/"]);
    await page.advance(5000);
    expect(drawn()).toEqual(["/data", "/"]);
    // Its history comes with the next request, as an engine's does.
    await page.advance(5000);
    expect(page.state.asked.slice(-2).flatMap(([, keys]) => keys)).toContain("host.vol.data.fill");
    expect(drawn()).toEqual(["/data"]);
    expect(legendOf(page)).toEqual([["/data", "72%", "72 / 100 GiB"]]);
    // The last one goes as well: nothing old stays in the chart.
    await page.advance(5000);
    expect([drawn(), legendOf(page), valueOf(page, SPACE)]).toEqual([[], [], "n/a"]);
  });

  test("while it is not known how full they are the lines stay and the values say so", async () => {
    const page = onServer({ summaries: [told([volume("root", 40)]), told(null)] });
    await page.open();
    await page.advance(5000);
    expect(valueOf(page, SPACE)).toBe("n/a");
    expect(legendOf(page)).toEqual([["/", "n/a", ""]]);
    expect(page.chartOf(SPACE).inputs.at(-1).series[0].values).toEqual([1, 2, 3]);
    expect(page.state.asked.slice(-2).flatMap(([, keys]) => keys)).toContain("host.vol.root.fill");
  });

  test("under the cursor the share of that moment, without the sizes of now", async () => {
    const page = onServer({ summaries: [told([volume("root", 40)])] });
    await page.open();
    page.chartOf(SPACE).onCursor(START_MS / 1000 - 12, 0);
    expect(legendOf(page)).toEqual([["/", "1%", ""]]);
  });

  test("the Disk chip's panel is found although only the first answer brings it", async () => {
    const page = onServer({ summaries: [told([volume("root", 40)])] });
    await page.open({ series: SPACE });
    expect(page.panel(SPACE).scrolledInto).toBe(1);
    expect(page.panel(SPACE).classList.contains("is-called")).toBe(true);
    // Once only.
    await page.advance(5000);
    expect(page.panel(SPACE).scrolledInto).toBe(1);
    expect(page.panel(SPACE).classList.contains("is-called")).toBe(false);

    // Another figure was pressed meanwhile: that one counts.
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const other = onServer({ summaries: [slow] });
    await other.open({ series: SPACE });
    other.view.focusSeries("host.cpu");
    release(told([volume("root", 40)]));
    await settle();
    expect(other.panel(SPACE).scrolledInto).toBe(0);
  });

  test("enlarged alone, with no empty rows beside it; an answer without them brings all back", async () => {
    const page = onServer({ summaries: [told([volume("root", 40)]), reply(200, answer())] });
    await page.open();
    await page.click(page.panel(SPACE).find("host-monitor-enlarge")[0]);
    expect(page.all("panel").filter((el) => !el.hidden)).toEqual([page.panel(SPACE)]);
    expect([page.one("server-panels").hidden, page.one("extra-panels").hidden, page.one("overtime").hidden]).toEqual([true, false, true]);
    await page.click(page.panel(SPACE).find("host-monitor-enlarge")[0]);
    await page.click(page.panel("host.load").find("host-monitor-enlarge")[0]);
    expect([page.one("server-panels").hidden, page.one("extra-panels").hidden]).toEqual([false, true]);
    await page.click(page.panel("host.load").find("host-monitor-enlarge")[0]);

    await page.click(page.panel("host.net").find("host-monitor-enlarge")[0]);
    const chart = page.chartOf("host.net");
    await page.advance(5000);
    expect(page.all("panel").length).toBe(8);
    expect(chart.destroyed).toBe(true);
    expect(page.one("view").dataset.enlarged).toBe("false");
    expect(page.panel("host.load").contains(page.doc.activeElement)).toBe(true);
  });
});

describe("who uses the server", () => {
  const PLACE = "host.groups";
  const group = (kind, label, family, processorsBusy, memoryBytes) => ({
    id: `${kind}:${label}`, kind, label, family, processorsBusy, memoryBytes, tasks: 4,
  });
  const LIST = [
    group("container", "3f9a1c2b4d5e", "containers", 6.4, 8 * GIB),
    group("account", "dev", "account-dev", 1.6, 14 * GIB),
  ];
  const RECORDED = [{ family: "containers", label: "Containers" }, { family: "account-dev", label: "dev" }];
  const groups = (overrides = {}) => ({
    atMs: START_MS,
    processors: 64,
    list: LIST,
    more: { count: 3, processorsBusy: 0.02, memoryBytes: GIB },
    restProcessorsBusy: 0.25,
    truncated: false,
    recorded: RECORDED,
    ...overrides,
  });
  const told = (own = groups(), overrides = {}) => reply(200, answer({ groups: own, ...overrides }));
  const rowsOf = (page) =>
    page.all("group").map((row) => ["who", "processors", "memory", "tasks"].map((part) => row.find("host-monitor-group-" + part)[0].textContent));
  const choice = (page, label) => page.all("groups-choice").find((el) => el.textContent === label);
  const namesOf = (page) => page.panel(PLACE).find("host-monitor-legend-label").map((el) => el.textContent);
  const askedLast = (page) => page.state.asked.at(-1)[1].filter((key) => key.startsWith("group."));

  test("the last part of the server's section: its sentence, a line per family and a table", async () => {
    const page = onServer({ summaries: [told()] });
    await page.open();
    const server = page.one("server");
    expect(server.children.at(-1)).toBe(page.panel(PLACE));
    expect(page.all("panel").length).toBe(9);
    expect(askedLast(page)).toEqual(["group.containers.cpu", "group.account-dev.cpu"]);
    expect(namesOf(page)).toEqual(["Containers", "dev"]);
    expect(page.panel(PLACE).find("host-monitor-panel-value")[0].textContent).toBe("Most 6.4 · 3f9a1c2b4d5e");
    expect(page.panel(PLACE).find("host-monitor-sentence")[0].textContent).toContain("this server has 64");
    // The sentence stands above the chart, the table below it.
    const order = page.panel(PLACE).children.map((el) => el.className);
    expect(order).toEqual([
      "host-monitor-panel-header", "host-monitor-sentence", "host-monitor-groups-choices", "host-monitor-chart-frame",
      "host-monitor-legend", "host-monitor-groups-table",
    ]);
    expect(rowsOf(page)).toEqual([
      ["3f9a1c2b4d5econtainer", "6.4", "8 GiB", "4"],
      ["devaccount", "1.6", "14 GiB", "4"],
      ["3 others", "0.02", "1 GiB", "–"],
      ["Kernel and the rest", "0.25", "–", "–"],
    ]);
    const bars = page.panel(PLACE).find("host-monitor-fill").map((el) => el.style.width);
    expect(bars.slice(0, 2)).toEqual(["10%", "2.5%"]);
  });

  test("the switch changes the chart, the table and the value together, and asks for the other lines at once", async () => {
    const page = onServer({ summaries: [told()] });
    await page.open();
    expect([choice(page, "Processors"), choice(page, "Memory")].map((el) => [el.getAttribute("aria-checked"), el.tabIndex])).toEqual([
      ["true", 0], ["false", -1],
    ]);
    const before = page.state.asked.length;
    await page.click(choice(page, "Memory"));
    expect(page.state.asked.length).toBe(before + 1);
    expect(askedLast(page)).toEqual(["group.containers.mem", "group.account-dev.mem"]);
    expect(rowsOf(page).map(([who]) => who)).toEqual(["devaccount", "3f9a1c2b4d5econtainer", "3 others"]);
    expect(page.panel(PLACE).find("host-monitor-panel-value")[0].textContent).toBe("Most 14 GiB · dev");
    expect(page.chartOf(PLACE).inputs.at(-1).series.map(({ key }) => key)).toEqual(["group.containers.mem", "group.account-dev.mem"]);
    expect(choice(page, "Memory").getAttribute("aria-checked")).toBe("true");
    // By the arrow keys too, and it stays for the next readings.
    choice(page, "Memory").fire("keydown", { key: "ArrowRight" });
    await settle();
    expect(page.doc.activeElement).toBe(choice(page, "Processors"));
    expect(askedLast(page)).toEqual(["group.containers.cpu", "group.account-dev.cpu"]);
    await page.click(choice(page, "Memory"));
    await page.advance(5000);
    expect(rowsOf(page)[0][0]).toBe("devaccount");
    // Choosing what is chosen asks nothing.
    const asked = page.state.asked.length;
    await page.click(choice(page, "Memory"));
    expect(page.state.asked.length).toBe(asked);
  });

  test("the bar stands with the figure that is chosen, and is not there when the server's memory is not known", async () => {
    const host = { ...answer().host, memoryTotalBytes: 80 * GIB };
    const page = onServer({ summaries: [told(groups(), { host }), told(groups(), { host: { ...host, memoryTotalBytes: null } })] });
    await page.open();
    const bars = (part) =>
      page.all("group").flatMap((row) => row.find("host-monitor-group-" + part)[0].find("host-monitor-group-bar"))
        .map((el) => (el.hidden ? null : el.find("host-monitor-fill")[0].style.width));
    expect([bars("processors"), bars("memory")]).toEqual([["10%", "2.5%", "0.03125%", "0.390625%"], []]);
    await page.click(choice(page, "Memory"));
    expect([bars("processors"), bars("memory")]).toEqual([[], ["17.5%", "10%", "1.25%"]]);
    expect(rowsOf(page)[0]).toEqual(["devaccount", "1.6", "14 GiB", "4"]);
    await page.advance(5000);
    expect(bars("memory")).toEqual([null, null, null]);
    await page.click(choice(page, "Processors"));
    expect([bars("processors").slice(0, 2), bars("memory")]).toEqual([["10%", "2.5%"], []]);
  });

  test("a container's row says what runs in it while the holders say so; the column of tasks says what they are", async () => {
    const held = {
      atMs: START_MS,
      list: [{ id: "c:one", kind: "container", container: "3f9a1c2b4d5e", account: "root", own: false, startedAtS: null, engine: "vLLM",
        model: "example-org/example-model-70b", program: null, settings: [], cards: [{ index: 0, memoryUsedBytes: GIB, processes: 1 }] }],
    };
    const page = onServer({ summaries: [told(groups(), { holders: held }), told(groups(), { holders: null })] });
    await page.open();
    const runs = () => page.all("group").map((row) => row.find("host-monitor-group-runs")[0]).map((el) => [el.hidden, el.textContent, el.title]);
    expect(runs()[0]).toEqual([false, "vLLM · example-model-70b", "vLLM · example-org/example-model-70b"]);
    expect(runs()[1]).toEqual([true, "", ""]);
    expect(rowsOf(page)[0][0]).toBe("3f9a1c2b4d5econtainervLLM · example-model-70b");
    const head = page.panel(PLACE).find("host-monitor-group-head").at(-1);
    expect([head.textContent, head.title]).toEqual(["Tasks", "Processes and their threads."]);
    await page.advance(5000);
    expect(runs()[0]).toEqual([true, "", ""]);
  });

  test("the same on a server without cards", async () => {
    const page = onServer({ summaries: [told(groups(), { provider: "none", gpus: [], atMs: null })] });
    await page.open();
    expect(page.panel(PLACE).hidden).toBe(false);
    expect(rowsOf(page)).toHaveLength(4);
  });

  test("an older server, or one where it is switched off, has no such part and is asked for none of it", async () => {
    for (const own of [undefined, null]) {
      const page = onServer({ summaries: [told(own === undefined ? undefined : own, own === undefined ? { groups: undefined } : {})] });
      await page.open();
      expect(page.all("panel").length).toBe(8);
      expect(page.panel(PLACE)).toBeUndefined();
      expect(askedLast(page)).toEqual([]);
    }
  });

  test("a family that comes gets its line, one with nothing in the range has none", async () => {
    let silent = /account/;
    const own = (keys) => ({
      t: [START_MS / 1000 - 6, START_MS / 1000],
      stepS: 6,
      series: keys.map((key) => ({ key, avg: silent.test(key) ? [null, null] : [1, 2] })),
    });
    const page = onServer({
      summaries: [told(), told(groups({ recorded: [...RECORDED, { family: "unit-backup-service", label: "backup.service" }] }))],
      history: (keys) => reply(200, own(keys)),
    });
    await page.open();
    expect(namesOf(page)).toEqual(["Containers"]);
    await page.advance(10_000);
    expect(askedLast(page)).toContain("group.unit-backup-service.cpu");
    expect(namesOf(page)).toEqual(["Containers", "backup.service"]);
    silent = /containers/;
    await page.advance(5000);
    expect(namesOf(page)).toEqual(["dev", "backup.service"]);
    silent = /^group/;
    await page.advance(5000);
    expect(namesOf(page)).toEqual([]);
    expect(page.panel(PLACE).find("host-monitor-chart-note")[0].textContent).toBe("No group used enough in this range to be recorded");
  });

  test("a line that gets another name is the same line: only its name changes, and nothing more is asked for", async () => {
    const family = "unit-web-service_84f085";
    const called = (label) => told(groups({ recorded: [...RECORDED, { family, label }] }));
    const page = onServer({ summaries: ["web1.service", "web*.service", "web2.service"].map(called) });
    await page.open();
    await page.click(page.rangeButton("24 h"));
    const asked = page.state.asked.length;
    const chart = page.chartOf(PLACE);
    const line = () => {
      const { key, color, dash } = chart.inputs.at(-1).series.at(-1);
      return { key, color, dash };
    };
    const before = line();
    expect(before.key).toBe(`group.${family}.cpu`);
    const names = [namesOf(page)];
    for (let i = 0; i < 2; i += 1) {
      await page.advance(5000);
      names.push(namesOf(page));
      expect(line()).toEqual(before);
    }
    expect(names).toEqual(["web1.service", "web*.service", "web2.service"].map((name) => ["Containers", "dev", name]));
    expect(page.chartOf(PLACE)).toBe(chart);
    expect(chart.destroyed).toBeFalsy();
    expect(page.state.asked.length).toBe(asked);
  });

  test("lines the last request did not have are asked for with the next summary, whatever the range", async () => {
    const more = groups({ recorded: [...RECORDED, { family: "unit-backup-service", label: "backup.service" }] });
    const page = onServer({
      // Not known at first, then back, unknown and back again, then with one more.
      summaries: [told(null), told(null), told(), told(), told(null), told(), told(more), told(more)],
    });
    await page.open();
    await page.click(page.rangeButton("24 h"));
    const asked = () => page.state.asked.length;
    const before = asked();
    expect(askedLast(page)).toEqual([]);
    const counts = [];
    for (let i = 0; i < 7; i += 1) {
      await page.advance(5000);
      counts.push(asked() - before);
    }
    // Its next regular request is a minute after the first.
    expect(counts).toEqual([0, 1, 1, 1, 1, 2, 2]);
    expect(askedLast(page)).toEqual(["group.containers.cpu", "group.account-dev.cpu", "group.unit-backup-service.cpu"]);
    expect(namesOf(page)).toEqual(["Containers", "dev", "backup.service"]);
  });

  test("requests that fail are not repeated more often than a summary comes", async () => {
    let fails = false;
    const page = onServer({
      summaries: [told(null), told(null), told()],
      history: (keys) => (fails ? reply(500, {}) : reply(200, { t: [START_MS / 1000], stepS: 60, series: keys.map((key) => ({ key, avg: [1] })) })),
    });
    await page.open();
    await page.click(page.rangeButton("24 h"));
    await page.advance(5000);
    fails = true;
    for (let i = 0; i < 4; i += 1) {
      const before = page.state.asked.length;
      await page.advance(5000);
      expect(page.state.asked.length - before).toBe(1);
    }
    fails = false;
    await page.advance(5000);
    expect(namesOf(page)).toEqual(["Containers", "dev"]);
  });

  test("rows stay in place from reading to reading, and a figure that is not known says so", async () => {
    const page = onServer({
      summaries: [told(), told(groups({ list: [{ ...LIST[1], processorsBusy: null, memoryBytes: null, tasks: null }], more: { count: 3, processorsBusy: null, memoryBytes: null }, restProcessorsBusy: null, truncated: true }))],
    });
    await page.open();
    const dev = page.all("group")[1];
    expect(page.panel(PLACE).find("host-monitor-sentence")[0].textContent).not.toContain("more groups");
    await page.advance(5000);
    expect(page.all("group")[0]).toBe(dev);
    expect(rowsOf(page)).toEqual([
      ["devaccount", "n/a", "n/a", "n/a"], ["3 others", "n/a", "n/a", "–"], ["Kernel and the rest", "n/a", "–", "–"],
    ]);
    expect(page.panel(PLACE).find("host-monitor-sentence")[0].textContent).toContain("There are more groups than are read");
  });

  test("a pause of the cards leaves it", async () => {
    const page = onServer({ summaries: [told()], quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })] });
    await page.open();
    await page.click(switchOf(page));
    await page.click(page.one("confirm-pause"));
    expect(rowsOf(page)).toHaveLength(4);
  });

  test("enlarged alone; an answer without it brings all back and ends its chart", async () => {
    const page = onServer({ summaries: [told(), told(null)] });
    await page.open();
    await page.click(page.panel(PLACE).find("host-monitor-enlarge")[0]);
    expect(page.all("panel").filter((el) => !el.hidden)).toEqual([page.panel(PLACE)]);
    expect([page.one("server").hidden, page.one("server-panels").hidden, page.one("overtime").hidden]).toEqual([false, true, true]);
    const chart = page.chartOf(PLACE);
    await page.advance(5000);
    expect([page.all("panel").length, chart.destroyed, page.one("view").dataset.enlarged]).toEqual([8, true, "false"]);
    expect(page.panel("host.load").contains(page.doc.activeElement)).toBe(true);
  });
});

describe("the server's health", () => {
  const PLACE = "host.health";
  const [TEMP, PRESSURE] = [`${PLACE}.temp`, `${PLACE}.pressure`];
  const NOW_S = START_MS / 1000;
  const sensor = (id, kind, name, celsius, limitC) => ({ id, kind, name, celsius, limitC });
  const CPU = sensor("cpu-0", "cpu", "CPU 1", 61, 100);
  const DISK = sensor("nvme-nvme1", "nvme", "NVMe nvme1", 81, 85);
  const array = (overrides = {}) => ({
    name: "md0", level: "raid1", devices: 2, missing: 0, running: true, action: "idle", progress: null, ...overrides,
  });
  const health = (overrides = {}) => ({
    atMs: START_MS,
    incomplete: false,
    temperatures: [CPU, DISK],
    arrays: [array()],
    memoryErrors: { corrected: 0, uncorrected: 0 },
    pressure: { cpu: { some: 12 }, memory: { some: 0, full: 0 }, io: { some: 3, full: 1 } },
    ...overrides,
  });
  const told = (own = health(), overrides = {}) => reply(200, answer({ health: own, ...overrides }));
  const degraded = { id: "array", kind: "array-degraded", subject: { array: "md0" }, beganAtS: NOW_S - 240, endedAtS: null, endedUnseen: false, figure: 1 };
  const watching = (concerns, own = health({ arrays: [array({ missing: 1 })] })) => told(own, { watch: { atMs: START_MS, concerns } });
  const facts = (page) => page.all("health-fact").map((el) => el.textContent);
  const rows = (page) =>
    page.all("sensor").map((row) => ["name", "now", "limit", "room"].map((part) => row.find("host-monitor-sensor-" + part)[0].textContent));
  const visible = (page) => page.all("panel").filter((el) => !el.hidden).map((el) => el.dataset.series);
  // Of the requests from that one on: they are too many keys for one request.
  const askedFrom = (page, first = 0) => page.state.asked.slice(first).flatMap(([, keys]) => keys).filter((key) => key.startsWith("health."));
  const KEYS = [
    "health.temp.cpu", "health.temp.nvme", "health.temp.nic", "health.pressure.cpu.some", "health.pressure.memory.some",
    "health.pressure.memory.full", "health.pressure.io.some", "health.pressure.io.full",
  ];
  const enlarge = (page, series) => page.panel(series).find("host-monitor-enlarge")[0];

  test("behind the disks and the network, before who uses the server: facts, table and two charts", async () => {
    const groups = { atMs: START_MS, processors: 64, list: [], more: null, restProcessorsBusy: 0, truncated: false, recorded: [] };
    const page = onServer({ summaries: [told(health(), { groups, volumes: { atMs: START_MS, list: [] } })] });
    await page.open();
    expect(page.one("server").children.slice(-3).map((el) => el.dataset.series ?? el.className)).toEqual([
      "host-monitor-extra-panels", PLACE, "host.groups",
    ]);
    expect(page.panel(PLACE).find("host-monitor-panel-title").map((el) => el.textContent)).toEqual(["Server health", "Temperatures", "Pressure"]);
    expect(facts(page)).toEqual(["md0: RAID 1, 2 of 2 devices, in order", "No memory errors since the server started"]);
    expect(rows(page)).toEqual([
      ["CPU 1", "61 °C", "100 °C", "39 °C left"],
      ["NVMe nvme1", "81 °C", "85 °C", "close, 4 °C left"],
    ]);
    expect(page.all("sensor").map((el) => el.dataset.near)).toEqual(["false", "true"]);
    expect(page.one("sensors-table").getAttribute("aria-label")).toBe("Temperatures");
    expect(askedFrom(page)).toEqual(KEYS);
    expect(page.chartOf(TEMP).inputs.at(-1).series.map(({ key }) => key)).toEqual(KEYS.slice(0, 3));
    expect(page.chartOf(PRESSURE).inputs.at(-1).series.map(({ key }) => key)).toEqual(KEYS.slice(3));
    const value = (series) => page.panel(series).find("host-monitor-panel-value")[0].textContent;
    expect([value(TEMP), value(PRESSURE)]).toEqual(["Hottest 81 °C · NVMe nvme1", "Highest 12% · Processors"]);
    expect(page.panel(PRESSURE).find("host-monitor-sentence")[0].textContent).toStartWith("Pressure is the share of the time");
  });

  test("the same on a server without cards", async () => {
    const page = onServer({ summaries: [told(health(), { provider: "none", gpus: [] })] });
    await page.open();
    expect(page.one("server").children.at(-1)).toBe(page.panel(PLACE));
    expect(facts(page)).toHaveLength(2);
    expect(askedFrom(page)).toEqual(KEYS);
  });

  test("an older server, or one where it is not known, has no such panel and is asked for none of it", async () => {
    for (const own of [undefined, null]) {
      const page = onServer({ summaries: [told(own === undefined ? null : own, own === undefined ? { health: undefined } : {})] });
      await page.open();
      expect([page.panel(PLACE), page.panel(TEMP), page.panel(PRESSURE)]).toEqual([undefined, undefined, undefined]);
      expect(askedFrom(page)).toEqual([]);
    }
  });

  test("what is wrong is marked, what is not known says so, and rows stay in place", async () => {
    const page = onServer({
      summaries: [
        told(),
        told(health({ temperatures: [{ ...CPU, celsius: null }], arrays: [array({ missing: 1, action: "recover", progress: 0.42 })], memoryErrors: null, pressure: null, incomplete: true })),
      ],
    });
    await page.open();
    const marks = () => page.all("health-fact").map((el) => el.dataset.look);
    expect(marks()).toEqual(["false", "false"]);
    const [first] = page.all("health-fact");
    const [cpu] = page.all("sensor");
    await page.advance(5000);
    expect([page.all("health-fact")[0], page.all("sensor")[0]]).toEqual([first, cpu]);
    // The sign is for the eye; the words say it too.
    expect(facts(page)).toEqual(["\u26A0\uFE0Emd0: RAID 1, 1 of 2 devices missing, rebuilding, 42 %", "Memory errors: n/a", "Not everything could be read."]);
    expect(first.find("host-monitor-health-mark")[0].getAttribute("aria-hidden")).toBe("true");
    expect(marks()).toEqual(["true", "false", "false"]);
    expect(rows(page)).toEqual([["CPU 1", "n/a", "100 °C", "n/a"]]);
    // The lines stay, the values of now are not known.
    const values = page.panel(TEMP).find("host-monitor-legend-value").map((el) => el.textContent);
    expect(values).toEqual(["n/a", "n/a", "n/a"]);
    expect(page.panel(PRESSURE).find("host-monitor-panel-value")[0].textContent).toBe("n/a");
  });

  test("a server without a sensor has no table, and its chart says why it is empty", async () => {
    const history = (keys) =>
      reply(200, { t: [NOW_S - 6, NOW_S], stepS: 6, series: keys.map((key) => ({ key, avg: key.startsWith("health.temp.") ? [null, null] : [1, 2] })) });
    const page = onServer({ summaries: [told(health({ temperatures: [], arrays: [] }))], history });
    await page.open();
    expect(facts(page)).toEqual(["No memory errors since the server started"]);
    expect(page.one("sensors-table").hidden).toBe(true);
    expect(page.panel(TEMP).find("host-monitor-chart-note")[0].textContent).toBe("No sensor reported in this range");
  });

  test("a kind of sensor that is gone now keeps its line of the range; one that never had a value has none", async () => {
    const values = { "health.temp.nvme": [80, null, null], "health.temp.nic": [null, null, null] };
    const history = (keys) =>
      reply(200, { t: [NOW_S - 12, NOW_S - 6, NOW_S], stepS: 6, series: keys.map((key) => ({ key, avg: values[key] ?? [1, 2, 3] })) });
    const page = onServer({ summaries: [told(health({ temperatures: [CPU] }))], history });
    await page.open();
    expect(askedFrom(page)).toEqual(KEYS);
    expect(page.chartOf(TEMP).inputs.at(-1).series.map(({ key }) => key)).toEqual(KEYS.slice(0, 2));
    const legend = ["label", "value"].map((part) => page.panel(TEMP).find("host-monitor-legend-" + part).map((el) => el.textContent));
    expect(legend).toEqual([["Hottest processor", "Hottest NVMe device"], ["61 °C", "n/a"]]);
  });

  test("lines the last request did not have are asked for with the summary that brings them, whatever the range", async () => {
    const nic = sensor("nic-0", "nic", "Network card 1", 55, 105);
    const page = onServer({ summaries: [told(null), told(null), told(), told(health({ temperatures: [CPU, DISK, nic] }))] });
    await page.open();
    await page.click(page.rangeButton("30 days"));
    await page.advance(5000);
    expect(askedFrom(page)).toEqual([]);
    await page.advance(5000);
    expect(askedFrom(page)).toEqual(KEYS);
    // A sensor that comes later has its line among them.
    const asked = page.state.asked.length;
    await page.advance(25_000);
    expect(page.state.asked.length).toBe(asked);
  });

  test("a chart of it enlarged stands alone; an answer without health brings all back and ends its charts", async () => {
    const page = onServer({ summaries: [told(), told(), told(null)] });
    await page.open();
    await page.click(enlarge(page, PRESSURE));
    expect(visible(page)).toEqual([PLACE, PRESSURE]);
    const own = () => ["health-title", "health-facts", "sensors-table"].map((name) => page.one(name).hidden);
    expect(own()).toEqual([true, true, true]);
    expect([page.one("server").hidden, page.one("server-panels").hidden, page.one("overtime").hidden]).toEqual([false, true, true]);
    await page.advance(5000);
    expect(own()).toEqual([true, true, true]);
    const charts = [page.chartOf(TEMP), page.chartOf(PRESSURE)];
    await page.advance(5000);
    expect([page.panel(PLACE), page.one("view").dataset.enlarged]).toEqual([undefined, "false"]);
    expect(charts.map(({ destroyed }) => destroyed)).toEqual([true, true]);
    expect(page.panel("host.load").contains(page.doc.activeElement)).toBe(true);
    expect(visible(page)).toEqual(["gpus.power", "host.cpu", "host.mem", "host.load", "gpus.energy"]);
  });

  test("another chart enlarged hides all of it, and Escape brings it back", async () => {
    const page = onServer({ summaries: [told()] });
    await page.open();
    await page.click(enlarge(page, "host.load"));
    expect(visible(page)).toEqual(["host.load"]);
    page.one("view").fire("keydown", { key: "Escape" });
    expect(visible(page)).toContain(PLACE);
    expect(page.one("health-facts").hidden).toBe(false);
  });

  test("a pause of the cards leaves it", async () => {
    const page = onServer({ summaries: [told()], quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })] });
    await page.open();
    await page.click(switchOf(page));
    await page.click(page.one("confirm-pause"));
    expect(facts(page)).toHaveLength(2);
    expect(rows(page)).toHaveLength(2);
  });

  describe("the way from what needs a look", () => {
    const gone = { ...degraded, id: "gone", kind: "card-gone", subject: { card: 1 }, figure: null };
    // A kind that only a newer server knows leads nowhere.
    const newer = { ...degraded, id: "newer", kind: "a-newer-kind", subject: {}, figure: null };
    const items = (page) => page.all("look-item").map((el) => el.textContent);
    const links = (page) => page.all("look-open");

    test("a sentence of it is a button that leads to the panel; one of an unknown kind stays text", async () => {
      const page = onEvents({ summaries: [watching([degraded, newer])] });
      await page.open();
      expect(items(page)).toEqual(["The array md0 runs without 1 of its 2 devices · for 4 min", "Something else needs a look · for 4 min"]);
      expect(links(page)).toHaveLength(1);
      const place = page.panel(PLACE);
      await page.click(links(page)[0]);
      expect([place.scrolledInto, place.classList.contains("is-called")]).toEqual([1, true]);
      expect(page.doc.activeElement).toBe(place);
      await page.advance(2000);
      expect(place.classList.contains("is-called")).toBe(false);
      // Another call takes the outline away from it.
      await toEvents(page);
      await page.click(links(page)[0]);
      page.view.focusSeries("host.cpu");
      expect([place.classList.contains("is-called"), page.panel("host.cpu").classList.contains("is-called")]).toEqual([false, true]);
    });

    test("the button stays the same while its sentence changes", async () => {
      const page = onEvents({ summaries: [watching([degraded]), watching([degraded], health({ arrays: [array({ running: false })] }))] });
      await page.open();
      const [link] = links(page);
      link.focus();
      await page.advance(5000);
      expect(links(page)).toEqual([link]);
      expect(link.textContent).toBe("The array md0 is not running · for 4 min");
      expect(page.doc.activeElement).toBe(link);
    });

    test("without the panel the sentence is text again", async () => {
      const page = onEvents({ summaries: [watching([degraded], null), watching([degraded]), watching([degraded], null)] });
      await page.open();
      const text = "The array md0 runs without 1 of its devices · for 4 min";
      expect([items(page), links(page)]).toEqual([[text], []]);
      await page.advance(5000);
      expect(links(page)).toHaveLength(1);
      links(page)[0].focus();
      await page.advance(5000);
      expect([items(page), links(page)]).toEqual([[text], []]);
      // The button took the keyboard with it.
      expect(page.doc.activeElement).toBe(page.one("detail-title"));
    });

    test("a button that goes while other sentences stay does not lose the keyboard", async () => {
      const page = onEvents({ summaries: [watching([degraded, gone]), watching([gone])] });
      await page.open();
      links(page)[0].focus();
      await page.advance(5000);
      expect(items(page)).toEqual(["GPU 1 is gone · for 4 min"]);
      expect(page.doc.activeElement).toBe(page.one("detail-title"));
    });

    describe("the older kinds", () => {
      const volumes = { atMs: START_MS, list: [{ id: "data", mount: "/data", usedBytes: 92 * GIB, totalBytes: 100 * GIB, fillPercent: 92 }] };
      const holder = {
        id: "c:one", kind: "container", container: "3f2a9c1d7b4e", account: "root", own: false, startedAtS: NOW_S - 720, engine: "vLLM",
        model: "example-org/example-model", program: "python3", settings: [], cards: [{ index: 0, memoryUsedBytes: 4 * GIB, processes: 1 }],
      };
      const holders = { atMs: START_MS, list: [holder] };
      const waiting = { holderId: "c:one", port: 8000, name: "vLLM", model: "example-org/example-model" };
      const kinds = [
        ["card-hot", { card: 1 }, 88, (page) => page.one("overview-now")],
        ["card-gone", { card: 1 }, null, (page) => page.one("overview-now")],
        ["reader-silent", {}, null, (page) => page.one("overview-now")],
        ["volume-full", { volume: "/data" }, 92, (page) => page.panel("host.volumes")],
        ["memory-low", {}, 3, (page) => page.panel("host.mem")],
        ["engine-waiting", { engine: waiting }, 4, (page) => page.one("holders")],
      ];
      const concerns = kinds.map(([kind, subject, figure]) => ({ ...degraded, id: kind, kind, subject, figure }));

      test("each sentence is a button that leads to its part, with the outline and the keyboard", async () => {
        const page = onEvents({ summaries: [told(health(), { volumes, holders, watch: { atMs: START_MS, concerns } })] });
        await page.open();
        expect(links(page)).toHaveLength(kinds.length);
        const outlined = () => ["panel", "overview-now", "holders"].flatMap(page.all).filter((el) => el.classList.contains("is-called"));
        for (const [i, [kind, , , placeOf]] of kinds.entries()) {
          const place = placeOf(page);
          const before = place.scrolledInto;
          await toEvents(page);
          await page.click(links(page)[i]);
          expect([kind, place.scrolledInto - before]).toEqual([kind, 1]);
          // The one before has lost its outline.
          expect(outlined()).toEqual([place]);
          expect([kind, place.contains(page.doc.activeElement)]).toEqual([kind, true]);
        }
        await page.advance(2000);
        expect(outlined()).toEqual([]);
        // A part without a button of its own takes the keyboard itself, and says what it is.
        const [running, list] = ["overview-now", "holders"].map(page.one);
        expect([running, list].map((el) => el.tabIndex)).toEqual([-1, -1]);
        const heading = running.find("host-monitor-overview-title")[0];
        expect([running.getAttribute("aria-labelledby"), heading.textContent]).toEqual([heading.id, "Running now"]);
        expect([list.getAttribute("role"), list.getAttribute("aria-label")]).toEqual(["group", "Processes on the cards"]);
      });

      test("where the part is not there the sentence is text", async () => {
        const bare = { provider: "none", gpus: [], holders: null, watch: { atMs: START_MS, concerns } };
        const page = onEvents({ summaries: [told(null, bare)] });
        await page.open();
        expect(items(page)).toHaveLength(kinds.length);
        // Only the server's memory has its chart on every server, and the processes on the cards
        // have a part that says why there are none.
        expect(links(page).map((el) => el.textContent)).toEqual(items(page).slice(4));
      });

      test("the holders' rows take the keyboard along when they go: the part has it then, and without the part the chosen range", async () => {
        const at = (own) => told(null, { holders: own, watch: { atMs: START_MS, concerns: concerns.slice(-1) } });
        for (const after of [{ atMs: START_MS, list: [] }, null, undefined]) {
          for (const inRow of [false, true]) {
            const page = onEvents({ summaries: [at(holders), at(holders), at(after)] });
            await page.open();
            await page.click(links(page)[0]);
            if (inRow) page.all("holder")[0].focus();
            const held = page.doc.activeElement;
            expect(page.one("holders").contains(held)).toBe(true);
            await page.advance(5000);
            expect(page.doc.activeElement).toBe(held);
            await page.advance(5000);
            expect(page.one("holders").hidden).toBe(after === undefined);
            expect(page.doc.activeElement).toBe(after === undefined ? page.rangeButton("15 min") : page.one("holders"));
          }
        }
      });

      test("without a known card the sentence about the reader is text, and Overview says that none has reported", async () => {
        const silent = told(null, { gpus: [], watch: { atMs: START_MS, concerns: concerns.slice(2, 3) } });
        const page = onEvents({ summaries: [silent] });
        await page.open();
        expect([items(page).length, links(page)]).toEqual([1, []]);
        expect(page.one("empty").textContent).toBe("No card has reported yet");
      });

      test("a server that tells its holders, and no more, makes the sentence a button and text again", async () => {
        const at = (own) => told(null, { holders: own, watch: { atMs: START_MS, concerns: concerns.slice(-1) } });
        const page = onEvents({ summaries: [at(undefined), at(holders), at(undefined)] });
        await page.open();
        const counts = [links(page).length];
        for (let i = 0; i < 2; i += 1) {
          await page.advance(5000);
          counts.push(links(page).length);
        }
        expect(counts).toEqual([0, 1, 0]);
      });
    });
  });
});

describe("energy over time", () => {
  const PLACE = "gpus.energy";
  const END_S = START_MS / 1000;
  // Words where the panel or a part of it is missing, so that a test says which.
  const textsOf = (page, name) => page.panel(PLACE)?.find("host-monitor-" + name).map((el) => el.textContent) ?? [PLACE + " is missing"];
  const valueOf = (page) => textsOf(page, "panel-value")[0];
  const bars = (page) => page.panel(PLACE)?.find("host-monitor-energy-bar") ?? [];
  const names = (page) => bars(page).map((el) => el.getAttribute("aria-label"));
  const noteOf = (page) => textsOf(page, "energy-note")[0];
  const NO_BARS = "Choose 24 h for a bar per hour, 7 days or 30 days for a bar per day.";
  const FAILED = "The energy could not be read. Trying again.";
  const day = async (options) => {
    const page = onServer(options);
    await page.open();
    await page.click(page.rangeButton("24 h"));
    return page;
  };
  const choose = (page, label) => page.pick("energy-cards", label);

  describe("the request", () => {
    test("once the cards are known: the edges of the range and each card", async () => {
      const waiting = onServer({ summaries: [new Promise(() => {})] });
      await waiting.open();
      expect(waiting.state.askedEnergy).toEqual([]);
      const page = onServer();
      await page.open();
      // 15 minutes up to now, from the next full minute on.
      expect(page.state.askedEnergy).toEqual([{ edges: [END_S - 840, END_S + 3], cards: [0, 1] }]);
      // The history has no line for it.
      expect(page.state.asked).toEqual([[900, SERVER_KEYS]]);
      await page.click(page.rangeButton("24 h"));
      const { edges } = page.state.askedEnergy.at(-1);
      expect([page.state.askedEnergy.length, edges.length, edges[0], edges.at(-1)]).toEqual([2, 26, END_S - 85_500, END_S + 3]);
    });

    test("a range without bars with every refresh of the history, one with bars every 30 seconds", async () => {
      const page = onServer();
      await page.open();
      const askedIn = async (ms) => {
        const before = page.state.askedEnergy.length;
        await page.advance(ms);
        return page.state.askedEnergy.length - before;
      };
      expect(await askedIn(15_000)).toBe(3);
      await page.click(page.rangeButton("6 h"));
      expect([await askedIn(55_000), await askedIn(5000)]).toEqual([0, 1]);
      for (const label of ["24 h", "7 days", "30 days"]) {
        await page.click(page.rangeButton(label));
        expect([await askedIn(25_000), await askedIn(5000), await askedIn(60_000)]).toEqual([0, 1, 2]);
      }
      // Rarer samples do not make it more often than that.
      const slow = onServer({ summaries: [reply(200, answer({ intervalMs: 20_000 }))] });
      await slow.open();
      await slow.click(slow.rangeButton("7 days"));
      const before = slow.state.askedEnergy.length;
      await slow.advance(120_000);
      expect(slow.state.askedEnergy.length - before).toBe(3);
    });

    test("at once for a card that is new, and nothing more for another choice of cards", async () => {
      const page = onServer({ summaries: [reply(200, answer()), reply(200, answer({ gpus: [card(0), card(1), card(2)] }))] });
      await page.open();
      await page.click(page.rangeButton("24 h"));
      const asked = () => page.state.askedEnergy.splice(0).map(({ cards }) => cards);
      asked();
      await choose(page, "GPU 1");
      await choose(page, "All cards");
      expect(asked()).toEqual([]);
      await page.advance(5000);
      expect(asked()).toEqual([[0, 1, 2]]);
    });

    test("never behind a closed Monitor, a hidden page or an enlarged chart", async () => {
      const page = onServer();
      await page.open();
      const quiet = async () => {
        const before = page.state.askedEnergy.length;
        await page.advance(60_000);
        return page.state.askedEnergy.length - before;
      };
      const enlarge = () => page.panel("host.cpu").find("host-monitor-enlarge")[0];
      await page.click(enlarge());
      expect([page.panel(PLACE).hidden, await quiet()]).toEqual([true, 0]);
      const before = page.state.askedEnergy.length;
      await page.click(enlarge());
      expect([page.panel(PLACE).hidden, page.state.askedEnergy.length - before]).toEqual([false, 1]);
      page.state.hidden = true;
      expect(await quiet()).toBe(0);
      page.state.hidden = false;
      page.view.wake();
      await settle();
      expect(page.state.askedEnergy.length - before).toBe(2);
      page.view.close();
      expect(await quiet()).toBe(0);
      const none = onServer({ summaries: [reply(200, answer({ provider: "none", gpus: [], atMs: null }))] });
      await none.open();
      await none.advance(60_000);
      expect([none.panel(PLACE).hidden, none.state.askedEnergy]).toEqual([true, []]);
    });

    test("an answer to an older question is dropped", async () => {
      const waiting = [];
      const page = onServer({ energy: (edges, cards) => new Promise((resolve) => waiting.push(() => resolve(energyOf()(edges, cards)))) });
      await page.open();
      await page.click(page.rangeButton("24 h"));
      expect([waiting.length, page.state.energySignals[0].aborted]).toEqual([2, true]);
      waiting[0]();
      await settle();
      expect([valueOf(page), noteOf(page)]).toEqual(["n/a", "Loading"]);
      waiting[1]();
      await settle();
      expect([valueOf(page), bars(page).length]).toEqual(["Total 4.75 kWh", 25]);
      // One that comes after the Monitor was closed changes nothing.
      await page.click(page.rangeButton("7 days"));
      page.view.close();
      waiting[2]();
      await settle();
      expect(page.root.children).toEqual([]);
    });

    test("one that fails says so beside the last good figures, and is tried again", async () => {
      let fails = false;
      const page = onServer({ energy: (...asked) => (fails ? reply(500, {}) : energyOf()(...asked)) });
      await page.open();
      const good = valueOf(page);
      fails = true;
      await page.advance(5000);
      expect([valueOf(page), noteOf(page)]).toEqual([good, `${FAILED} ${NO_BARS}`]);
      expect(textsOf(page, "legend-entry")).toHaveLength(2);
      fails = false;
      await page.advance(30_000);
      expect(noteOf(page)).toBe(NO_BARS);
      // From the start there is nothing to stay.
      const never = onServer({ energy: () => reply(200, { nonsense: true }) });
      await never.open();
      expect([valueOf(never), noteOf(never), textsOf(never, "legend-entry")]).toEqual(["n/a", FAILED, []]);
      // The charts go on.
      expect(never.chartOf("host.cpu").inputs.length).toBeGreaterThan(0);
    });

    test("a range that cannot be read leaves no figure of the one before", async () => {
      const page = onServer({ energy: (edges, cards) => (edges.at(-1) - edges[0] > 90_000 ? reply(500, {}) : energyOf()(edges, cards)) });
      await page.open();
      await page.click(page.rangeButton("24 h"));
      expect(bars(page)).toHaveLength(25);
      await page.click(page.rangeButton("7 days"));
      expect([valueOf(page), bars(page).length, noteOf(page), textsOf(page, "legend-entry")]).toEqual(["n/a", 0, FAILED, []]);
      // Back to one that can be: no word of the failure.
      await page.click(page.rangeButton("24 h"));
      expect([bars(page).length, noteOf(page)]).toEqual([25, "The first and the last bar are only a part of their hour."]);
    });

    test("a server without the route has no such panel and is not asked again; a refusal ends the Monitor", async () => {
      const old = onServer({ energy: () => reply(404, { error: "Not found" }) });
      await old.open();
      await old.advance(60_000);
      expect([old.panel(PLACE).hidden, old.state.askedEnergy.length, old.panel("gpus.power").hidden]).toEqual([true, 1, false]);
      const without = onServer({ energy: null });
      await without.open();
      expect(without.panel(PLACE).hidden).toBe(true);
      const refused = onServer({ energy: () => reply(403, {}) });
      await refused.open();
      expect(refused.root.textContent).toBe("The Monitor is not available for this sign-in.");
    });

    test("figures of the range before stand back until the new ones are here", async () => {
      let release = null;
      const page = onServer({
        energy: (edges, cards, count) => (count === 2 ? new Promise((resolve) => (release = () => resolve(energyOf()(edges, cards)))) : energyOf()(edges, cards)),
      });
      await page.open();
      const waits = () => page.panel(PLACE).dataset.waiting;
      expect(waits()).toBe("false");
      const before = valueOf(page);
      await page.click(page.rangeButton("24 h"));
      // The history of the new range is there already.
      expect([waits(), valueOf(page), page.one("view").dataset.waiting]).toEqual(["true", before, "false"]);
      release();
      await settle();
      expect([waits(), bars(page).length]).toEqual(["false", 25]);
    });
  });

  test("behind the rest of the server, with the total of the range and a line per card; no chart and no way to enlarge it", async () => {
    const page = onServer({ energy: energyOf({ watts: () => 400, card: (index) => (index === 1 ? 100 : 300) }) });
    await page.open();
    expect(page.one("server").parent.children.map((el) => el.dataset.series ?? el.className)).toEqual(["host-monitor-server", "host-monitor-holders", PLACE]);
    // 14 minutes and 3 seconds.
    expect(valueOf(page)).toBe("Total 94 Wh");
    expect(page.panel(PLACE).getAttribute("aria-label")).toBe("Energy: Total 94 Wh");
    expect(textsOf(page, "legend-entry")).toEqual(["●GPU 070 Wh", "■GPU 123 Wh"]);
    expect(page.panel(PLACE).find("host-monitor-mark").map((el) => el.style.color)).toEqual(["var(--chart-gpu-0)", "var(--chart-gpu-1)"]);
    expect(page.panel(PLACE).find("host-monitor-enlarge")).toEqual([]);
    expect(page.one("energy-row").hidden).toBe(true);
    expect(noteOf(page)).toBe(NO_BARS);
    expect(textsOf(page, "sentence")[0]).toContain("estimate");
    expect(page.state.charts.length).toBe(7);
  });

  test("a bar per hour with its height, its name and its tooltip, and a few labels", async () => {
    const page = await day();
    expect(bars(page)).toHaveLength(25);
    expect(page.one("energy-row").hidden).toBe(false);
    expect(page.one("energy-row").getAttribute("aria-label")).toBe("Energy per hour");
    expect(names(page)[1]).toMatch(/^\d\d:00 to \d\d:00: 200 Wh$/);
    expect(names(page)[0]).toMatch(/\(part of the hour\): 150 Wh$/);
    expect(bars(page).map((el) => el.title)).toEqual(names(page));
    expect(new Set(bars(page).map((el) => el.getAttribute("role")))).toEqual(new Set(["img"]));
    const heights = page.all("energy-fill").map((el) => el.style.height);
    expect([heights[0], heights[1]]).toEqual(["75%", "100%"]);
    expect(textsOf(page, "energy-label").filter(Boolean).length).toBeGreaterThanOrEqual(4);
    expect(noteOf(page)).toBe("The first and the last bar are only a part of their hour.");
  });

  // The place of the bar whose hour begins then.
  const hour = (fromS) => Math.floor((fromS - (END_S - 86_400)) / 3600);

  test("at least, not known and zero look different without a colour, and at least says how long was read", async () => {
    // The second hour was read for half, the third not at all, and in the fourth nothing was drawn.
    const read = (fromS, toS) => [toS - fromS, 1800, 0][hour(fromS)] ?? toS - fromS;
    const page = await day({ energy: energyOf({ watts: (fromS) => (hour(fromS) === 3 ? 0 : 300), read }) });
    expect(bars(page).slice(0, 5).map((el) => el.dataset.state)).toEqual(["known", "least", "unknown", "known", "known"]);
    expect(names(page).slice(1, 4).map((text) => text.split(": ")[1])).toEqual(["at least 150 Wh, read for 30 min of 1 h", "not known", "0 Wh"]);
    const shown = (name) => page.all(name).slice(0, 5).map((el) => !el.hidden);
    expect(shown("energy-fill")).toEqual([true, true, false, false, true]);
    expect(shown("energy-gap")).toEqual([false, false, true, false, false]);
  });

  test("at least nothing keeps its mark, where a known zero has none", async () => {
    const energy = energyOf({ watts: (fromS) => ([1, 3].includes(hour(fromS)) ? 0 : 300), read: (fromS, toS) => (hour(fromS) === 1 ? 1800 : toS - fromS) });
    const page = await day({ energy });
    const bar = (place) => [names(page)[place].split(": ")[1], bars(page)[place].dataset.state, page.all("energy-fill")[place].hidden];
    expect(bar(1)).toEqual(["at least 0 Wh, read for 30 min of 1 h", "least", false]);
    expect(bar(3)).toEqual(["0 Wh", "known", true]);
  });

  test("a total and a card that are at least say how long was read of how long", async () => {
    const page = onServer({ energy: energyOf({ read: () => 240 }) });
    await page.open();
    expect([valueOf(page), noteOf(page)]).toEqual(["at least 13 Wh", `Read for 4 of 14 min. ${NO_BARS}`]);
    const titles = () => page.panel(PLACE).find("host-monitor-legend-entry").map((el) => el.title);
    expect(titles()).toEqual(["GPU 0: at least 6.7 Wh, read for 4 of 14 min", "GPU 1: at least 6.7 Wh, read for 4 of 14 min"]);
    const whole = onServer();
    await whole.open();
    expect(whole.panel(PLACE).find("host-monitor-legend-entry").map((el) => el.title)).toEqual(["", ""]);
  });

  test("one stop for the keyboard; the arrows, Home and End go along the bars, and the text follows", async () => {
    const page = await day();
    const stops = () => bars(page).map((el, i) => (el.tabIndex === 0 ? i : -1)).filter((i) => i >= 0);
    const press = (key, more = {}) => page.doc.activeElement.fire("keydown", { key, ...more });
    expect(stops()).toEqual([0]);
    bars(page)[0].focus();
    for (const [key, place] of [["ArrowRight", 1], ["End", 24], ["ArrowRight", 24], ["ArrowLeft", 23], ["Home", 0], ["ArrowLeft", 0]]) {
      press(key);
      expect([key, bars(page).indexOf(page.doc.activeElement), stops()]).toEqual([key, place, [place]]);
    }
    press("ArrowRight", { ctrlKey: true });
    expect(stops()).toEqual([0]);
    press("ArrowRight");
    expect(noteOf(page)).toBe(names(page)[1]);
    // The pointer comes first, and what has the focus is told when it leaves.
    bars(page)[5].fire("mouseenter");
    expect(noteOf(page)).toBe(names(page)[5]);
    bars(page)[5].fire("mouseleave");
    expect(noteOf(page)).toBe(names(page)[1]);
    page.doc.activeElement.fire("blur");
    expect(noteOf(page)).toBe("The first and the last bar are only a part of their hour.");
  });

  test("a new range draws its own bars, a refresh keeps those that are still there", async () => {
    const page = await day();
    const before = bars(page);
    before[3]?.focus();
    await page.advance(60_000);
    expect(bars(page)).toHaveLength(25);
    expect(bars(page)[3]).toBe(before[3]);
    expect(page.doc.activeElement).toBe(before[3]);
    await page.click(page.rangeButton("7 days"));
    expect(bars(page)).toHaveLength(8);
    expect(names(page)[1]).toMatch(/^\w{3} \d+ \w{3}: 4\.80 kWh$/);
    expect(page.one("energy-row").getAttribute("aria-label")).toBe("Energy per day");
    // The bar with the keyboard went with its range.
    expect(page.doc.activeElement).toBe(bars(page)[0]);
    await page.click(page.rangeButton("5 min"));
    expect([bars(page).length, page.one("energy-row").hidden]).toEqual([0, true]);
    expect(page.doc.activeElement).toBe(page.panel(PLACE));
    expect(valueOf(page)).toMatch(/^Total 1\d Wh$/);
  });

  // The sentence below the cards, null while it is not there to be read.
  const apartOf = (page) => {
    const el = page.panel(PLACE).find("host-monitor-energy-apart")[0];
    return el && !el.hidden ? el.textContent : null;
  };

  test("the total is the same whatever its menu chooses: every card is listed below it, or the chosen one", async () => {
    // The third card is one the summary does not list.
    const page = onServer({ energy: energyOf({ watts: () => 300 }) });
    await page.open();
    const total = valueOf(page);
    expect([total, page.chosenIn("energy-cards"), textsOf(page, "legend-label")]).toEqual(["Total 70 Wh", "All cards", ["GPU 0", "GPU 1"]]);
    expect(apartOf(page)).toBe(
      "The cards' figures do not add up to the total: a card may have been read for less of the time, or the server has a card that is not listed here.",
    );
    await choose(page, "GPU 1");
    expect([valueOf(page), page.chosenIn("energy-cards"), textsOf(page, "legend-label"), apartOf(page)]).toEqual([total, "GPU 1", ["GPU 1"], null]);
    await choose(page, "All cards");
    expect([valueOf(page), textsOf(page, "legend-label")]).toEqual([total, ["GPU 0", "GPU 1"]]);
    expect(apartOf(page)).not.toBeNull();
    const alike = onServer();
    await alike.open();
    expect(apartOf(alike)).toBeNull();
  });

  test("a card's line in it brings that card forward in the charts", async () => {
    const page = onCharts();
    await page.open();
    await page.show("server");
    const last = () => ["gpus.util", "gpus.power"].map((series) => page.chartOf(series).highlights.at(-1));
    const entry = page.panel(PLACE).find("host-monitor-legend-entry")[1];
    entry.fire("mouseenter");
    expect(last()).toEqual(["gpu.1.util", "gpu.1.power"]);
    entry.fire("mouseleave");
    expect(last()).toEqual([null, null]);
  });

  test("nothing known: n/a, and why", async () => {
    const nothing = await day({ energy: energyOf({ read: () => 0 }) });
    expect([valueOf(nothing), noteOf(nothing), nothing.one("energy-row").hidden]).toEqual(["n/a", "No data in this range", true]);
    const waiting = onServer({ energy: () => new Promise(() => {}) });
    await waiting.open();
    expect([valueOf(waiting), noteOf(waiting)]).toEqual(["n/a", "Loading"]);
  });
});

test("resize hands the new size to every chart", async () => {
  const { state, view, open } = harness();
  view.resize();
  await open();
  view.resize();
  expect(state.charts.map((chart) => chart.resized)).toEqual(Array(7).fill(1));
});

describe("what needs a look", () => {
  const NOW_S = START_MS / 1000;
  const concern = (overrides = {}) => ({
    id: "hot",
    kind: "card-hot",
    subject: { card: 1 },
    beganAtS: NOW_S - 240,
    endedAtS: null,
    endedUnseen: false,
    figure: 88,
    ...overrides,
  });
  const watching = (...concerns) => reply(200, answer({ watch: { atMs: START_MS, concerns } }));
  const run = {
    id: "c:one", kind: "container", container: "one", account: "root", engine: "vLLM", model: "example-org/example-model",
    program: "vllm", cards: [0, 1], startedAtS: null, firstSeenS: NOW_S - 800, lastSeenS: NOW_S - 300, endedAtS: NOW_S - 300,
    endedUnseen: false, usage: null,
  };
  const began = (i) => ({ id: `began ${i}`, kind: "run-began", atS: NOW_S - 800 + i, run });
  const eventsReply = (rangeS, overrides = {}) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, concerns: [], happenings: [], truncated: false, unknown: [], ...overrides });
  const sentences = (page) => page.all("look-item").map((el) => el.textContent);
  const toggle = (page) => page.one("events-toggle-text").textContent;
  const rows = (page) => page.all("event").map((el) => ["what", "held"].map((part) => el.find("host-monitor-event-" + part)[0].textContent));

  test("one line on top while nothing does, and a sentence for each thing that does", async () => {
    const page = onEvents({
      summaries: [watching(), watching(concern({ kind: "card-gone", id: "gone", beganAtS: NOW_S - 30 })), watching(concern(), concern({ id: "low", kind: "memory-low", subject: {}, figure: 3 }))],
    });
    await page.open();
    expect(page.one("look").hidden).toBe(false);
    expect(page.one("look").dataset.clear).toBe("true");
    expect(page.one("look-line").textContent).toBe("✓No alerts");
    expect(page.one("look-list").hidden).toBe(true);
    await page.advance(5000);
    expect(page.one("look-text").textContent).toBe("1 alert");
    expect(page.one("look").dataset.clear).toBe("false");
    expect(sentences(page)).toEqual(["GPU 1 is gone · for 30 s"]);
    await page.advance(5000);
    expect(page.one("look-text").textContent).toBe("2 alerts");
    expect(sentences(page)[0]).toBe("GPU 1 is hot: 51 °C, 39 °C under where it slows down · for 4 min");
  });

  test("its first sentence stays on top, in the bar with the tabs: a jump ends below that", async () => {
    const page = onEvents({ summaries: [watching(concern())] });
    await page.open();
    const [view, bar, look] = ["view", "bar", "look"].map(page.one);
    const top = () => view.style["--host-monitor-top"];
    expect(["line-look", "tabs", "controls"].map((name) => bar.contains(page.one(name)))).toEqual([true, true, true]);
    // All the sentences scroll with the rest of the detail.
    expect(bar.contains(look)).toBe(false);
    Object.assign(look, { offsetHeight: 50 });
    // The bar got a second row.
    bar.offsetHeight = 110;
    page.view.focusSeries("gpus.temp");
    expect(top()).toBe("110px");
    // Another tab has other controls, and another width wraps the line.
    bar.offsetHeight = 80;
    await page.show("server");
    expect(top()).toBe("80px");
    bar.offsetHeight = 140;
    page.view.resize();
    expect(top()).toBe("140px");
    await page.show("overview");
    bar.offsetHeight = 90;
    await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
    expect(top()).toBe("90px");
  });

  test("the line gets its place anew when the header's height changes, until the Monitor is closed", async () => {
    const observers = [];
    const before = globalThis.ResizeObserver;
    globalThis.ResizeObserver = class {
      constructor(onResize) {
        Object.assign(this, { onResize, observed: [], disconnected: false });
        observers.push(this);
      }
      observe(el) {
        this.observed.push(el);
      }
      disconnect() {
        this.disconnected = true;
      }
    };
    try {
      const page = onEvents({ summaries: [watching(concern())] });
      await page.open();
      const [view, bar] = ["view", "bar"].map(page.one);
      expect(observers.map(({ observed }) => observed)).toEqual([[bar]]);
      bar.offsetHeight = 110;
      observers[0].onResize();
      expect(view.style["--host-monitor-top"]).toBe("110px");
      expect(observers[0].disconnected).toBe(false);
      page.view.close();
      expect(observers[0].disconnected).toBe(true);
    } finally {
      globalThis.ResizeObserver = before;
    }
  });

  test("a keyboard in the sentences goes to the detail's heading when they or the line go", async () => {
    const gone = [
      ["nothing needs a look any more", [watching(concern()), watching()], 5000],
      ["the answers stopped", [watching(concern()), new Error("offline")], 15_000],
    ];
    for (const [why, summaries, ms] of gone) {
      const page = onEvents({ summaries });
      await page.open();
      page.one("look-list").focus();
      await page.advance(ms);
      expect([why, page.doc.activeElement === page.one("detail-title")]).toEqual([why, true]);
    }
  });

  test("it stays in the sentences while there are some, and is on the button of a chart that was enlarged", async () => {
    const page = onEvents({ summaries: [watching(concern(), concern({ id: "gone", kind: "card-gone" })), watching(concern())] });
    await page.open();
    page.one("look-list").focus();
    await page.advance(5000);
    expect(page.doc.activeElement).toBe(page.one("look-list"));
    await page.show("overview");
    const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
    await page.click(enlarge);
    expect(page.one("overview-look").hidden).toBe(true);
    expect(page.doc.activeElement).toBe(enlarge);
  });

  test("an older server has no line, and neither has one that does not answer any more", async () => {
    const older = onEvents();
    await older.open();
    expect(older.one("look").hidden).toBe(true);
    const page = onEvents({ summaries: [watching(), new Error("offline")] });
    await page.open();
    await page.advance(10_000);
    expect(page.one("look").hidden).toBe(false);
    await page.advance(5000);
    expect(page.one("look").hidden).toBe(true);
  });

  test("also on a server without cards, with its events", async () => {
    const page = onEvents({
      summaries: [reply(200, answer({ provider: "none", gpus: [], watch: { atMs: START_MS, concerns: [] } }))],
      events: (rangeS) => eventsReply(rangeS),
    });
    await page.open();
    expect(page.one("look").hidden).toBe(false);
    expect(page.one("events").hidden).toBe(false);
    expect(page.state.askedEvents).toEqual([900]);
  });

  test("the events are open at first, with their number, and list the newest first; their line closes them", async () => {
    const page = onEvents({
      summaries: [watching()],
      events: (rangeS) =>
        eventsReply(rangeS, {
          concerns: [concern({ beganAtS: NOW_S - 500, endedAtS: NOW_S - 380 }), concern({ id: "gone", kind: "card-gone", beganAtS: NOW_S - 60 })],
          happenings: [began(0), { id: "ended", kind: "run-ended", atS: NOW_S - 300, run }],
        }),
    });
    await page.open();
    expect(toggle(page)).toBe("Event history (4)");
    const open = () => [page.one("events-toggle").getAttribute("aria-expanded"), page.one("events-box").hidden];
    expect(open()).toEqual(["true", false]);
    await page.click(page.one("events-toggle"));
    expect(open()).toEqual(["false", true]);
    // It stays so while the Monitor is open, whatever is looked at meanwhile.
    await page.show("overview");
    await toEvents(page);
    expect(open()).toEqual(["false", true]);
    await page.click(page.one("events-toggle"));
    expect(open()).toEqual(["true", false]);
    expect(rows(page)).toEqual([
      ["GPU 1 is gone", "still"],
      ["A run ended after 8 min: vLLM · example-model", "–"],
      ["GPU 1 was hot: up to 88 °C", "2 min"],
      ["A run began: vLLM · example-model on GPU 0, GPU 1", "–"],
    ]);
    expect(page.one("more-events").hidden).toBe(true);
  });

  test("ten rows, then ten more with every press", async () => {
    const page = onEvents({ events: (rangeS) => eventsReply(rangeS, { happenings: range(25, began), truncated: true }) });
    await page.open();
    expect(toggle(page)).toBe("Event history (25+)");
    expect(rows(page)).toHaveLength(10);
    await page.click(page.one("more-events"));
    expect(rows(page)).toHaveLength(20);
    page.one("more-events").focus();
    await page.click(page.one("more-events"));
    expect(rows(page)).toHaveLength(25);
    expect(page.one("more-events").hidden).toBe(true);
    expect(page.doc.activeElement).toBe(page.one("events-toggle"));
  });

  test("no event, and a time nobody watched is not told as one in which nothing happened", async () => {
    const page = onEvents({ events: (rangeS) => eventsReply(rangeS, { unknown: [{ fromS: NOW_S - 600, toS: NOW_S - 300 }] }) });
    await page.open();
    expect(toggle(page)).toBe("Event history (0) · not watched all the time");
    expect(page.one("events-message").textContent).toMatch(/^No event in this range\. Nothing was watched from .* to .*: what happened then is not known\.$/);
  });

  test("asked with the history, at most every 15 seconds, and at once for another range", async () => {
    const page = onEvents({ events: (rangeS) => eventsReply(rangeS) });
    await page.open();
    expect(page.state.askedEvents).toEqual([900]);
    await page.advance(10_000);
    expect(page.state.askedEvents.length).toBe(1);
    await page.advance(5000);
    expect(page.state.askedEvents.length).toBe(2);
    await page.click(page.rangeButton("24 h"));
    expect(page.state.askedEvents).toEqual([900, 900, 86_400]);
    page.view.close();
    await page.advance(60_000);
    expect(page.state.askedEvents.length).toBe(3);
  });

  test("a server without the route is asked once and shows nothing of it", async () => {
    const page = onEvents({ summaries: [watching()], events: () => reply(404, {}) });
    await page.open();
    await page.advance(60_000);
    page.view.close();
    await page.open();
    expect(page.state.askedEvents.length).toBe(1);
    expect(page.one("events").hidden).toBe(true);
    expect(page.one("look").hidden).toBe(false);
  });

  test("an answer that cannot be read says so and is asked for again after 15 seconds", async () => {
    const page = onEvents({ events: (rangeS, count) => (count === 1 ? reply(500, {}) : eventsReply(rangeS)) });
    await page.open();
    expect(toggle(page)).toBe("Event history");
    expect(page.one("events-message").textContent).toBe("The events could not be read. Trying again.");
    await page.advance(15_000);
    expect(page.state.askedEvents.length).toBe(2);
    expect(page.one("events-message").textContent).toBe("No event in this range.");
  });

  test("also in a long range, whose history is asked for more rarely", async () => {
    const page = onEvents({ events: (rangeS, count) => (count === 2 ? reply(500, {}) : eventsReply(rangeS)) });
    await page.open();
    await page.click(page.rangeButton("24 h"));
    expect(page.state.askedEvents).toEqual([900, 86_400]);
    await page.advance(15_000);
    expect(page.state.askedEvents).toEqual([900, 86_400, 86_400]);
    await page.advance(30_000);
    expect(page.state.askedEvents.length).toBe(3);
  });

  test("in a long range the events are asked again as soon as a concern began or ended", async () => {
    const open = concern({ id: "hot" });
    const over = { ...open, endedAtS: NOW_S };
    let ended = false;
    const summaries = [...Array(4).fill(watching(open)), watching()];
    const page = onEvents({ summaries, events: (rangeS) => eventsReply(rangeS, { concerns: [ended ? over : open] }) });
    await page.open();
    await page.click(page.rangeButton("24 h"));
    expect(rows(page).map(([, held]) => held)).toEqual(["still"]);
    await page.advance(15_000);
    expect(page.state.askedEvents).toEqual([900, 86_400]);
    ended = true;
    await page.advance(5000);
    expect(page.state.askedEvents).toEqual([900, 86_400, 86_400]);
    expect(rows(page).map(([, held]) => held)).toEqual(["4 min"]);
    await page.advance(15_000);
    expect(page.state.askedEvents.length).toBe(3);
  });

  test("an old answer is not told as the present one", async () => {
    const page = onEvents({
      summaries: [watching(concern())],
      events: (rangeS, count) => (count === 1 ? eventsReply(rangeS, { concerns: [concern()] }) : reply(500, {})),
    });
    await page.open();
    await page.advance(40_000);
    expect(rows(page)).toHaveLength(1);
    await page.advance(10_000);
    expect(toggle(page)).toBe("Event history · not known");
    expect(rows(page)).toHaveLength(0);
    expect(page.one("events-table").hidden).toBe(true);
    expect(page.one("events-message").textContent).toBe("The events could not be read. Trying again. The event history is not known now.");
  });

  test("a refusal ends the Monitor; a chart that is enlarged beside the events leaves them there", async () => {
    const refusedPage = onEvents({ events: () => reply(403, {}) });
    await refusedPage.open();
    expect(refusedPage.root.textContent).toBe("The Monitor is not available for this sign-in.");
    const page = onEvents({ summaries: [watching()], events: (rangeS) => eventsReply(rangeS), width: 1240 });
    await page.open();
    const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
    const parts = () => ["overview-look", "look", "events"].map((name) => page.one(name).hidden);
    await page.click(enlarge);
    expect(parts()).toEqual([true, false, false]);
    await page.click(enlarge);
    expect(parts()).toEqual([false, false, false]);
  });
});

describe("the tabs", () => {
  const NOW_S = START_MS / 1000;
  const IDS = ["overview", "runs", "server"];
  const LABELS = ["Overview", "Runs", "Server"];
  const ENGINE = "engines.out";
  const holder = (overrides = {}) => ({
    id: "c:one", kind: "container", container: "3f2a9c1d7b4e", account: "root", own: false, startedAtS: NOW_S - 720, engine: "vLLM",
    model: "example-org/example-model", program: "python3", settings: [], enginePort: 8000, enginePage: true,
    cards: [{ index: 0, memoryUsedBytes: 4 * GIB, processes: 1 }], ...overrides,
  });
  const engine = {
    holderId: "c:one", port: 8000, atMs: START_MS, requestsRunning: 1, requestsWaiting: 0, tokensOutPerS: 150, tokensInPerS: 10,
    firstTokenS: 0.3, cachePercent: 5, tokensOutTotal: 1000, tokensOutGrowth: 10,
  };
  const health = {
    atMs: START_MS, incomplete: false, temperatures: [], arrays: [], memoryErrors: { corrected: 0, uncorrected: 0 }, pressure: null,
  };
  const concern = (kind, subject = {}, figure = null) => ({
    id: kind, kind, subject, beganAtS: NOW_S - 240, endedAtS: null, endedUnseen: false, figure,
  });
  const watch = (...concerns) => ({ atMs: START_MS, concerns });
  // A server that tells everything.
  const full = (overrides = {}) =>
    answer({ gpus: [card(0), card(1, { utilPercent: 0, memoryUsedBytes: 0 })], holders: { atMs: START_MS, list: [holder()] }, engines: [engine], health, watch: watch(), ...overrides });
  const run = (id, overrides = {}) => ({
    id, kind: "container", container: "3f2a9c1d7b4e", account: "root", own: false, engine: "vLLM", model: "example-org/example-model",
    program: "python3", settings: [], enginePort: null, cards: [0], startedAtS: null, firstSeenS: NOW_S - 450, lastSeenS: NOW_S - 5, endedAtS: null,
    endedUnseen: false, peakMemoryBytes: null, ...overrides,
  });
  const over = (id, overrides = {}) => run(id, { firstSeenS: NOW_S - 800, lastSeenS: NOW_S - 550, endedAtS: NOW_S - 540, ...overrides });
  const runsReply = (rangeS, runs, overrides = {}) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, runs, truncated: false, unknown: [], ...overrides });
  const eventsReply = (rangeS) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, concerns: [], happenings: [], truncated: false, unknown: [] });
  const telling = ({ runs = [run("c:one")], ...options } = {}) =>
    harness({
      summaries: [reply(200, full())],
      runs: typeof runs === "function" ? runs : (rangeS) => runsReply(rangeS, runs),
      events: eventsReply,
      ...options,
    });

  const tabButton = (page, id) => page.all("tab").find((el) => el.dataset.tab === id);
  const tabPanel = (page, id) => page.all("tabpanel").find((el) => el.dataset.tab === id);
  const offered = (page) => page.all("tab").filter((el) => !el.hidden).map((el) => el.dataset.tab);
  // The shown tab, by all that say it.
  const shown = (page) => {
    const chosen = page.all("tab").filter((el) => el.getAttribute("aria-selected") === "true").map((el) => el.dataset.tab);
    const stops = page.all("tab").filter((el) => el.tabIndex === 0).map((el) => el.dataset.tab);
    const panels = page.all("tabpanel").filter((el) => !el.hidden).map((el) => el.dataset.tab);
    const [only] = chosen;
    expect([chosen, stops, panels, page.one("view").dataset.tab]).toEqual([[only], [only], [only], only]);
    return only;
  };
  const visible = (el) => el !== undefined && !el.hidden && (el.parent === null || visible(el.parent));
  const textOf = (el) => (el.children.length ? el.children.filter(({ hidden }) => !hidden).map(textOf).join("") : el.textContent);
  const asked = ({ state }) => ({
    summary: state.summaries,
    history: state.asked.length,
    runs: state.askedRuns.length,
    events: state.askedEvents.length,
    energy: state.askedEnergy.length,
  });
  const more = (after, before) => Object.fromEntries(Object.entries(after).map(([what, count]) => [what, count - before[what]]));

  describe("the list of them", () => {
    test("three, open on Overview, each with its panel; what stays on top is above the panels", async () => {
      const page = telling();
      await page.open();
      expect(page.all("tab").map((el) => el.textContent)).toEqual(LABELS);
      expect(shown(page)).toBe("overview");
      const list = page.one("tabs");
      expect([list.getAttribute("role"), list.getAttribute("aria-label")]).toEqual(["tablist", "Monitor"]);
      for (const id of IDS) {
        const [button, panel] = [tabButton(page, id), tabPanel(page, id)];
        expect([button.tagName, button.id, button.getAttribute("role"), button.getAttribute("aria-controls")]).toEqual([
          "button", `host-monitor-tab-${id}`, "tab", `host-monitor-tabpanel-${id}`,
        ]);
        expect([panel.id, panel.getAttribute("role"), panel.getAttribute("aria-labelledby")]).toEqual([
          `host-monitor-tabpanel-${id}`, "tabpanel", `host-monitor-tab-${id}`,
        ]);
      }
      const bar = page.one("bar");
      expect([bar.contains(page.one("line")), bar.contains(list), bar.contains(page.one("controls"))]).toEqual([true, true, true]);
      expect(bar.contains(page.one("content"))).toBe(false);
    });

    test("each part stands on the tab of its question", async () => {
      const page = telling();
      await page.open();
      const homes = {
        overview: [
          page.one("overview-now"), page.panel(ENGINE), page.one("engine-runs"), page.one("overtime"),
          ...["gpus.util", "gpus.mem", "gpus.temp", "gpus.power"].map(page.panel), page.one("production"),
        ],
        runs: [page.one("runs")],
        server: [...["host.cpu", "host.mem", "host.load", "host.health", "gpus.energy"].map(page.panel), page.one("server-row"), page.one("holders")],
      };
      for (const [id, parts] of Object.entries(homes)) {
        expect([id, parts.map((el) => tabPanel(page, id).contains(el))]).toEqual([id, parts.map(() => true)]);
      }
      // Behind all the rest of the server.
      expect(tabPanel(page, "server").children.at(-1)).toBe(page.panel("gpus.energy"));
      // What happened stands on none of them.
      expect(["look", "events"].map((name) => page.one("detail").contains(page.one(name)))).toEqual([true, true]);
    });

    test("the arrow keys, Home and End move and choose, over a tab that is not offered", async () => {
      const page = harness({ summaries: [reply(200, full())] });
      await page.open();
      expect(offered(page)).toEqual(["overview", "server"]);
      tabButton(page, "overview").focus();
      for (const [key, id] of [["ArrowRight", "server"], ["ArrowRight", "overview"], ["End", "server"], ["Home", "overview"], ["ArrowLeft", "server"], ["ArrowLeft", "overview"]]) {
        let prevented = false;
        page.doc.activeElement.fire("keydown", { key, preventDefault: () => (prevented = true) });
        await settle();
        expect([key, shown(page), page.doc.activeElement.dataset.tab, prevented]).toEqual([key, id, id, true]);
      }
      let prevented = false;
      page.doc.activeElement.fire("keydown", { key: "ArrowRight", ctrlKey: true, preventDefault: () => (prevented = true) });
      page.doc.activeElement.fire("keydown", { key: "ArrowDown", preventDefault: () => (prevented = true) });
      expect([shown(page), prevented]).toEqual(["overview", false]);
    });

    test("a key that is held down goes one tab on, not through all of them", async () => {
      const page = telling();
      await page.open();
      tabButton(page, "overview").focus();
      let prevented = 0;
      const press = (repeat) => page.doc.activeElement.fire("keydown", { key: "ArrowRight", repeat, preventDefault: () => (prevented += 1) });
      press(false);
      press(true);
      press(true);
      await settle();
      // Nor does the page scroll with it.
      expect([shown(page), page.doc.activeElement.dataset.tab, prevented]).toEqual(["runs", "runs", 3]);
      // Only Overview's own history was asked for, and none of Server.
      expect(page.state.asked).toEqual([[900, [TOTAL_POWER, "engine.8000.out"]]]);
    });

    test("a press chooses and has the keyboard; the choice stays for as long as the page lives", async () => {
      const page = telling();
      await page.open();
      page.one("view").scrollTop = 300;
      await page.click(tabButton(page, "server"));
      expect([shown(page), page.doc.activeElement.dataset.tab, page.one("view").scrollTop]).toEqual(["server", "server", 0]);
      page.view.close();
      await page.open();
      expect(shown(page)).toBe("server");
      await page.open({ tab: "runs" });
      expect(shown(page)).toBe("runs");
      await page.open({ tab: "nothing" });
      expect(shown(page)).toBe("runs");
      page.view.showTab("overview");
      expect(shown(page)).toBe("overview");
      page.view.close();
      // Closed there is nothing to show.
      page.view.showTab("server");
      await page.open({ tab: "runs" });
      expect(shown(page)).toBe("runs");
    });

    test("the row scrolls sideways to the chosen one, and nothing else does", async () => {
      const page = telling();
      await page.open();
      const list = page.one("tabs");
      list.scrollLeft = 0;
      list.rect = { left: 0, right: 200 };
      tabButton(page, "server").rect = { left: 380, right: 450 };
      await page.click(tabButton(page, "server"));
      expect(list.scrollLeft).toBeGreaterThanOrEqual(250);
      list.scrollLeft = 250;
      tabButton(page, "overview").rect = { left: -250, right: -170 };
      await page.click(tabButton(page, "overview"));
      expect(list.scrollLeft).toBeLessThanOrEqual(0);
      expect(tabButton(page, "server").scrolledInto).toBe(0);
    });

    test("the range is on every tab, a choice of cards beside what follows it, the time where there are charts", async () => {
      const page = telling();
      await page.open();
      const controls = {};
      for (const id of IDS) {
        await page.show(id);
        controls[id] = ["ranges", "lane-cards", "figure-menu", "cards-menu", "energy-cards", "resolution", "time"].filter((name) => visible(page.one(name)));
      }
      expect(controls).toEqual({
        overview: ["ranges", "figure-menu", "cards-menu", "resolution", "time"],
        // The band has a lane per chosen card.
        runs: ["ranges", "lane-cards"],
        server: ["ranges", "energy-cards", "resolution", "time"],
      });
    });
  });

  describe("what a tab asks for", () => {
    const table = {
      overview: { history: [TOTAL_POWER, "engine.8000.out"], runs: 1, events: 0, energy: 0 },
      runs: { history: [], runs: 1, events: 0, energy: 0 },
      server: {
        history: [...SERVER_KEYS, "health.temp.cpu", "health.temp.nvme", "health.temp.nic", "health.pressure.cpu.some", "health.pressure.memory.some", "health.pressure.memory.full", "health.pressure.io.some", "health.pressure.io.full"],
        runs: 1,
        events: 0,
        energy: 3,
      },
    };
    for (const [id, own] of Object.entries(table)) {
      test(`${id}: over two ticks nothing but its own`, async () => {
        const page = telling();
        await page.open({ tab: id });
        await page.advance(10_000);
        const { summary, history, ...others } = asked(page);
        expect([shown(page), summary, others]).toEqual([id, 3, { runs: own.runs, events: own.events, energy: own.energy }]);
        expect(history).toBe(own.history.length > 0 ? 3 : 0);
        for (const [rangeS, keys] of page.state.asked) expect([rangeS, keys]).toEqual([900, own.history]);
      });
    }

    test("the events over a tab ask for nothing but the events, and beside it for them as well", async () => {
      const over = telling({ place: EVENTS });
      await over.open();
      await over.advance(10_000);
      expect(asked(over)).toEqual({ summary: 3, history: 0, runs: 0, events: 1, energy: 0 });
      const beside = telling({ place: EVENTS, width: 1240 });
      await beside.open();
      await beside.advance(10_000);
      expect(asked(beside)).toEqual({ summary: 3, history: 3, runs: 1, events: 1, energy: 0 });
      // Closed, they are asked for no more.
      beside.view.goTo({ tab: "overview", detail: null });
      await beside.advance(30_000);
      expect(asked(beside).events).toBe(1);
    });

    test("showing a tab asks at once for what it needs, leaving one asks for nothing", async () => {
      const page = telling();
      await page.open();
      const by = async (id) => {
        const before = asked(page);
        await page.show(id);
        return more(asked(page), before);
      };
      const nothing = { summary: 0, history: 0, runs: 0, events: 0, energy: 0 };
      expect(await by("server")).toEqual({ ...nothing, history: 1, energy: 1 });
      // It keeps what it had when it was left.
      expect(await by("overview")).toEqual(nothing);
      expect(await by("runs")).toEqual(nothing);
      const before = asked(page);
      await toEvents(page);
      expect(more(asked(page), before)).toEqual({ ...nothing, events: 1 });
      // What is due by now is asked for at once, too.
      await page.advance(17_000);
      expect(await by("runs")).toEqual({ ...nothing, runs: 1 });
    });

    test("before the first summary, and on a hidden page, showing a tab asks for nothing", async () => {
      const waiting = telling({ summaries: [new Promise(() => {})] });
      await waiting.open();
      for (const id of IDS) await waiting.show(id);
      expect(asked(waiting)).toEqual({ summary: 1, history: 0, runs: 0, events: 0, energy: 0 });
      const page = telling();
      await page.open();
      page.state.hidden = true;
      const before = asked(page);
      for (const id of ["runs", "server"]) await page.show(id);
      expect(asked(page)).toEqual(before);
      page.state.hidden = false;
      page.view.wake();
      await settle();
      expect(more(asked(page), before)).toEqual({ summary: 1, history: 1, runs: 0, events: 0, energy: 1 });
    });

    test("a history still on its way for the tab that was left is given up", async () => {
      let release;
      const slow = new Promise((resolve) => (release = resolve));
      const page = telling({ history: (keys, _rangeS, count) => (count === 1 ? slow : reply(200, { t: [7], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) })) });
      await page.open(CHARTS);
      await page.show("server");
      release(reply(200, { t: [1], stepS: 6, series: [] }));
      await settle();
      expect(page.chartOf("host.cpu").inputs.at(-1).t).toEqual([7]);
      expect(page.chartOf("host.cpu").inputs.at(-1).series[0].values).toEqual([1]);
    });

    describe("the history of a tab that was left", () => {
      const noteOf = (page) => page.panel("gpus.util").find("host-monitor-chart-note")[0];
      const lines = (page) => page.chartOf("gpus.util").inputs.at(-1).series.map(({ values }) => values);
      const oneDay = async (options) => {
        const page = telling(options);
        await page.open(CHARTS);
        await page.click(page.rangeButton("24 h"));
        page.state.asked.length = 0;
        return page;
      };

      test("is drawn on the way back, and asked for again only when it is due", async () => {
        const page = await oneDay();
        await page.advance(20_000);
        for (const id of ["server", "runs"]) {
          await page.show(id);
          await page.show("overview");
          expect([id, noteOf(page).hidden, page.one("view").dataset.waiting, lines(page)]).toEqual([id, true, "false", [[1, 2, 3], [1, 2, 3]]]);
        }
        const ofCards = () => page.state.asked.filter(([, keys]) => keys[0] === "gpu.0.util").length;
        expect(ofCards()).toBe(0);
        // At the range's own pace, counted from the last time they were asked for.
        await page.advance(35_000);
        expect(ofCards()).toBe(0);
        await page.advance(5000);
        expect(ofCards()).toBe(1);
        await page.show("runs");
        await page.advance(65_000);
        expect(ofCards()).toBe(1);
        await page.show("overview");
        expect(ofCards()).toBe(2);
      });

      test("is asked for at once when the range or the choice of cards is another one", async () => {
        const page = await oneDay();
        await page.show("runs");
        await page.click(page.rangeButton("7 days"));
        expect(page.state.asked).toEqual([]);
        let release;
        const linesOf = (...cards) => [604_800, [...cardKeys(...cards), "engine.8000.out"]];
        await page.show("overview");
        expect(page.state.asked).toEqual([linesOf(0, 1)]);
        await page.show("runs");
        await page.pick("lane-cards", "GPU 1");
        await page.show("overview");
        expect(page.state.asked).toEqual([linesOf(0, 1), linesOf(1)]);

        // Until the new one is here the old lines step back.
        const slow = await oneDay({ history: (keys, rangeS) => (rangeS === 604_800 ? new Promise((resolve) => (release = () => resolve(reply(200, { t: [1, 2], stepS: 6, series: keys.map((key) => ({ key, avg: [7, 8] })) })))) : reply(200, { t: [1, 2, 3], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2, 3] })) })) });
        await slow.show("runs");
        await slow.click(slow.rangeButton("7 days"));
        await slow.show("overview");
        expect([slow.one("view").dataset.waiting, lines(slow)[0]]).toEqual(["true", [1, 2, 3]]);
        release();
        await settle();
        expect([slow.one("view").dataset.waiting, lines(slow)[0]]).toEqual(["false", [7, 8]]);
      });

      test("one that was still on its way is asked for again", async () => {
        const page = telling({ history: (keys, _rangeS, count) => (count === 1 ? new Promise(() => {}) : reply(200, { t: [1], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) })) });
        await page.open(CHARTS);
        await page.show("runs");
        expect(page.state.asked.length).toBe(1);
        await page.show("overview");
        expect([page.state.asked.length, lines(page)]).toEqual([2, [[1], [1]]]);
      });

      test("a hidden page asks for nothing on the way back, and only for what is due when it is seen again", async () => {
        const page = await oneDay();
        await page.show("runs");
        page.state.hidden = true;
        await page.show("overview");
        page.state.hidden = false;
        page.view.wake();
        await settle();
        expect(page.state.asked).toEqual([]);
        await page.advance(60_000);
        expect(page.state.asked.length).toBe(1);
      });
    });

    test("the range is one for all tabs, and Runs draws it without any history", async () => {
      const page = telling({ runs: [run("c:one"), over("c:two", { cards: [1] })] });
      await page.open({ tab: "runs" });
      const widths = () => page.all("run-segment").map((el) => el.style.width);
      expect(widths()).toEqual(["50%", "28.889%"]);
      await page.click(page.rangeButton("1 h"));
      expect(page.state.askedRuns).toEqual([900, 3600]);
      expect(widths()).toEqual(["12.5%", "7.222%"]);
      expect(page.state.asked).toEqual([]);
      await page.show("overview");
      expect(page.state.asked).toEqual([[3600, [TOTAL_POWER, "engine.8000.out"]]]);
      // Asked for as often as a history of that range, not more often.
      await page.show("runs");
      await page.click(page.rangeButton("24 h"));
      const before = page.state.askedRuns.length;
      await page.advance(55_000);
      expect(page.state.askedRuns.length).toBe(before);
      await page.advance(5000);
      expect(page.state.askedRuns.length).toBe(before + 1);
    });

    test("another range on Runs: the band steps back until the new runs are here", async () => {
      let release;
      const page = telling({ runs: (rangeS) => (rangeS === 900 ? runsReply(rangeS, [run("c:one")]) : new Promise((resolve) => (release = resolve))) });
      await page.open({ tab: "runs" });
      await page.click(page.rangeButton("1 h"));
      expect([page.all("run-segment").length, page.one("view").dataset.waitingRuns]).toEqual([1, "true"]);
      release(runsReply(3600, []));
      await settle();
      expect([page.all("run-segment").length, page.one("view").dataset.waitingRuns, page.one("runs-message").textContent]).toEqual([0, "false", "No run in this range"]);
    });

    test("a tab without a history waits as long as the runs of the new range do", async () => {
      const waits = (page) => [page.one("view").dataset.waiting, page.one("view").dataset.waitingRuns];
      let release;
      const page = telling({ runs: (rangeS) => (rangeS === 900 ? runsReply(rangeS, [run("c:one")]) : new Promise((resolve) => (release = resolve))) });
      await page.open({ tab: "runs" });
      expect(waits(page)).toEqual(["false", "false"]);
      await page.click(page.rangeButton("1 h"));
      expect(waits(page)).toEqual(["true", "true"]);
      // What happened waits by itself.
      await toEvents(page);
      expect(page.one("view").dataset.waiting).toBe("false");
      await page.show("runs");
      expect(waits(page)).toEqual(["true", "true"]);
      release(runsReply(3600, []));
      await settle();
      expect(waits(page)).toEqual(["false", "false"]);
    });

    describe("the engines' chart, chosen while the runs of a new range are on their way", () => {
      const note = (page) => page.panel(ENGINE).find("host-monitor-chart-note")[0];
      const MONTH_S = 30 * 86_400;
      const pressed = async (answers, overrides = {}) => {
        let release;
        const page = telling({
          summaries: [reply(200, full({ holders: { atMs: START_MS, list: [] }, engines: [], ...overrides }))],
          runs: (rangeS, count) => (rangeS === 900 ? runsReply(rangeS, []) : count > 2 ? answers : new Promise((resolve) => (release = resolve))),
        });
        await page.open({ tab: "runs" });
        await page.click(page.rangeButton("30 days"));
        await page.show("overview");
        expect(note(page).textContent).toBe(overrides.engines ? "" : "Loading");
        return { page, release };
      };

      test("asks for the engines that the runs name as soon as they are there", async () => {
        const gone = runsReply(MONTH_S, [over("c:old", { enginePort: 9000 })]);
        const { page, release } = await pressed(gone);
        expect(page.state.asked).toEqual([[MONTH_S, [TOTAL_POWER]]]);
        release(gone);
        await settle();
        expect(page.state.asked.slice(1)).toEqual([[MONTH_S, [TOTAL_POWER, "engine.9000.out"]]]);
        expect([note(page).hidden, page.chartOf(ENGINE).inputs.at(-1).series.length]).toEqual([true, 1]);
        await page.advance(30_000);
        expect(page.state.asked.length).toBe(2);
      });

      test("without one it says so, and nothing is asked twice", async () => {
        const none = runsReply(MONTH_S, []);
        const { page, release } = await pressed(none);
        release(none);
        await settle();
        expect([page.state.asked, note(page).textContent]).toEqual([[[MONTH_S, [TOTAL_POWER]]], "No engine reported in this range"]);
        // One that runs now is asked for before; the runs name no other.
        const live = await pressed(none, { holders: { atMs: START_MS, list: [holder()] }, engines: [engine] });
        live.release(none);
        await settle();
        expect(live.page.state.asked).toEqual([[MONTH_S, [TOTAL_POWER, "engine.8000.out"]]]);
      });

      test("runs that could not be read at first bring it with the next try", async () => {
        const gone = runsReply(MONTH_S, [over("c:old", { enginePort: 9000 })]);
        const { page, release } = await pressed(gone);
        release(reply(500, {}));
        await settle();
        expect(page.state.asked).toEqual([[MONTH_S, [TOTAL_POWER]]]);
        await page.advance(15_000);
        expect([page.state.asked.slice(1), note(page).hidden]).toEqual([[[MONTH_S, [TOTAL_POWER, "engine.9000.out"]]], true]);
      });
    });

    test("no engine to ask for: none is, and the panel says so", async () => {
      const page = telling({ summaries: [reply(200, full({ engines: [] }))], runs: [] });
      await page.open({ tab: "overview" });
      await page.advance(10_000);
      expect(page.state.asked).toEqual(Array(3).fill([900, [TOTAL_POWER]]));
      expect(page.panel(ENGINE).find("host-monitor-chart-note")[0].textContent).toBe("No engine reported in this range");
    });

    test("a list of events that a summary has overtaken is asked for again as soon as it is shown", async () => {
      const page = telling({ summaries: [reply(200, full()), reply(200, full({ watch: watch(concern("card-hot", { card: 1 }, 88)) }))] });
      await page.open({ place: EVENTS });
      await page.show("overview");
      await page.advance(5000);
      expect(page.state.askedEvents.length).toBe(1);
      await toEvents(page);
      expect(page.state.askedEvents.length).toBe(2);
    });
  });

  test("the charts of a tab get their size when it is shown, before they are drawn", async () => {
    const page = telling();
    await page.open({ tab: "server" });
    const chart = page.chartOf("gpus.power");
    expect([chart.resized, chart.inputs.length]).toEqual([0, 0]);
    const steps = [];
    const { resize, setData } = chart;
    chart.resize = () => (steps.push([page.one("view").dataset.tab, visible(page.panel("gpus.power"))]), resize());
    chart.setData = (input) => (steps.push("drawn"), setData(input));
    await page.click(tabButton(page, "overview"));
    expect(steps[0]).toEqual(["overview", true]);
    expect(steps).toContain("drawn");
    expect(chart.inputs.at(-1).series[0].values).toEqual([1, 2, 3]);
    // Nothing is drawn that nobody sees.
    expect(page.chartOf("gpus.temp").inputs).toEqual([]);
  });

  describe("a jump", () => {
    test("from a toolbar figure shows the tab of its place first", async () => {
      const page = telling();
      await page.open({ series: "gpus.temp" });
      // Of the charts of the cards that is the one with this figure.
      expect([shown(page), page.panel("gpus.temp").classList.contains("is-called"), page.chosenIn("figure-menu")]).toEqual(["overview", true, "Temperature"]);
      expect([page.panel("gpus.temp").hidden, page.panel("gpus.power").hidden]).toEqual([false, true]);
      expect(page.state.places).toEqual([[{ tab: "overview", detail: null, rangeS: 900, mode: "summary", figure: "temperature" }, false]]);
      page.view.focusSeries("host.mem");
      await settle();
      expect([shown(page), page.panel("host.mem").scrolledInto]).toEqual(["server", 1]);
      expect(page.state.asked.at(-1)[1]).toContain("host.mem");
      await page.open({ series: ENGINE });
      expect([shown(page), page.panel(ENGINE).classList.contains("is-called")]).toEqual(["overview", true]);
      // A place wins over a tab.
      await page.open({ series: "gpus.energy", tab: "runs" });
      expect(shown(page)).toBe("server");
    });

    test("before the first answer it is made again with it, unless another tab was chosen meanwhile", async () => {
      for (const [other, tab, jumps] of [[null, "server", 2], ["runs", "runs", 1]]) {
        let release;
        const page = telling({ summaries: [new Promise((resolve) => (release = resolve))] });
        await page.open({ series: "host.mem" });
        expect(shown(page)).toBe("server");
        if (other) await page.click(tabButton(page, other));
        release(reply(200, full()));
        await settle();
        expect([shown(page), page.panel("host.mem").scrolledInto]).toEqual([tab, jumps]);
      }
    });

    test("from a sentence of what needs a look, with the keyboard", async () => {
      const page = telling({ summaries: [reply(200, full({ watch: watch(concern("card-hot", { card: 1 }, 88), concern("memory-low", {}, 3)) }))] });
      await page.open({ place: EVENTS });
      const [hot, low] = page.all("look-open");
      hot.focus();
      await page.click(hot);
      expect([shown(page), page.doc.activeElement === page.one("overview-now")]).toEqual(["overview", true]);
      await toEvents(page);
      await page.click(low);
      expect([shown(page), page.panel("host.mem").contains(page.doc.activeElement)]).toEqual(["server", true]);
    });

    test("to a tab that is not offered, or to a part that is not there, leads nowhere", async () => {
      const page = harness({ summaries: [reply(200, full({ provider: "none", gpus: [], holders: null, engines: null }))] });
      await page.open();
      page.view.focusSeries("gpus.temp");
      page.view.showTab("runs");
      expect([shown(page), page.panel("gpus.temp").scrolledInto]).toEqual(["overview", 0]);
    });
  });

  describe("a tab that stops being offered", () => {
    test("Runs goes when the server has no runs to tell: Overview takes its place and the keyboard", async () => {
      const page = telling({ runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, [run("c:one")]) : reply(404, {})) });
      await page.open({ tab: "runs" });
      page.one("run-segment").focus();
      await page.advance(15_000);
      expect([shown(page), offered(page).includes("runs")]).toEqual(["overview", false]);
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      page.view.close();
      await page.open();
      expect(shown(page)).toBe("overview");
    });

    test("no other one goes, whatever a later answer lacks: only the parts do", async () => {
      const bare = reply(200, answer({ provider: "none", gpus: [], holders: undefined }));
      for (const id of ["overview", "server"]) {
        const page = telling({ summaries: [reply(200, full({ gpus: [] })), bare] });
        await page.open({ tab: id });
        tabButton(page, id).focus();
        await page.advance(5000);
        expect([id, shown(page), offered(page)]).toEqual([id, id, IDS]);
        expect(page.doc.activeElement).toBe(tabButton(page, id));
        expect(["overview-now", "overtime", "holders"].map((name) => page.one(name).hidden)).toEqual([true, true, true]);
        const other = telling({ summaries: [reply(200, full({ gpus: [] })), bare] });
        await other.open({ tab: id });
        const elsewhere = other.doc.createElement("textarea");
        elsewhere.focus();
        await other.advance(5000);
        expect([shown(other), other.doc.activeElement === elsewhere]).toEqual([id, true]);
      }
    });

    test("a tab that is not the shown one goes without a word, and gives a keyboard on it to the chosen one", async () => {
      for (const id of ["overview", "server"]) {
        for (const held of ["runs", id]) {
          const page = telling({ runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, [run("c:one")]) : reply(404, {})) });
          await page.open({ tab: id });
          // As a press does before it is released.
          tabButton(page, held).focus();
          await page.advance(15_000);
          expect([id, shown(page), offered(page), page.doc.activeElement === tabButton(page, id)]).toEqual([id, id, ["overview", "server"], true]);
        }
      }
    });

    test("one that goes before the chosen one leaves that in sight, and a row somebody moved stays", async () => {
      let release;
      // Which tabs there are is known with the first summary.
      const page = harness({ summaries: [new Promise((resolve) => (release = resolve)), reply(200, full())] });
      await page.open({ tab: "server" });
      expect(offered(page)).toEqual(IDS);
      const list = page.one("tabs");
      list.scrollLeft = 0;
      list.rect = { left: 0, right: 200 };
      tabButton(page, "server").rect = { left: 230, right: 300 };
      release(reply(200, full()));
      await settle();
      expect([offered(page), list.scrollLeft]).toEqual([["overview", "server"], 100]);
      list.scrollLeft = 20;
      await page.advance(5000);
      expect(list.scrollLeft).toBe(20);
    });
  });

  test("a change of tab ends the cursor of the chart the pointer still rests on", async () => {
    const page = telling();
    await page.open(CHARTS);
    const legend = (series) => page.panel(series).find("host-monitor-legend-value").map((el) => el.textContent);
    page.chartOf("gpus.util").onCursor(NOW_S - 12, 0);
    expect([page.one("time").textContent === "Values now", legend("gpus.temp")]).toEqual([false, ["1 °C", "1 °C"]]);
    for (const [id, series, values] of [["server", "host.cpu", ["3%"]], ["overview", "gpus.temp", ["3 °C", "3 °C"]]]) {
      tabButton(page, page.one("view").dataset.tab).fire("keydown", { key: id === "server" ? "End" : "Home" });
      await settle();
      expect([shown(page), page.one("time").textContent, page.one("view").dataset.cursor, legend(series)]).toEqual([id, "Values now", "false", values]);
    }
  });

  test("an enlarged chart ends with a change of tab", async () => {
    const page = telling();
    await page.open(CHARTS);
    await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
    expect(page.one("view").dataset.enlarged).toBe("true");
    const before = asked(page);
    await page.click(tabButton(page, "server"));
    expect([shown(page), page.one("view").dataset.enlarged, page.one("server").hidden]).toEqual(["server", "false", false]);
    expect(page.doc.activeElement).toBe(tabButton(page, "server"));
    // Server's own, and nothing for the charts that are behind it.
    expect(more(asked(page), before)).toEqual({ summary: 0, history: 1, runs: 0, events: 0, energy: 1 });
  });

  test("a card that was pointed at on the tab that was left is not brought forward for good", async () => {
    const page = telling();
    await page.open(CHARTS);
    cardsOf(page)[1].fire("mouseenter");
    await page.show("server");
    await page.show("overview");
    expect(page.chartOf("gpus.util").inputs.at(-1).highlight).toBeNull();
  });

  test("a tab, a part or a detail with nothing to show says why", async () => {
    // The words of the first of these that is there, or null.
    const words = async (options, where, name) => {
      const page = telling(options);
      await page.open(where);
      const found = page.all(name).filter((el) => visible(el) && el.textContent !== "");
      return found[0]?.textContent ?? null;
    };
    const ofTab = (options, tab) => words(options, { tab }, "empty");
    const ofHolders = (options) => words(options, { tab: "server" }, "holders-none");
    const ofEvents = (options) => words(options, { place: EVENTS }, "detail-message");
    const waiting = { summaries: [new Promise(() => {})] };
    expect([await ofTab(waiting, "overview"), await ofTab(waiting, "runs"), await ofEvents(waiting)]).toEqual(Array(3).fill("Loading"));
    const summary = (overrides) => ({ summaries: [reply(200, full(overrides))] });
    expect(await ofHolders(summary({ holders: null }))).toBe("Which processes are on the cards is not known now");
    const nobody = { atMs: START_MS, list: [] };
    expect(await ofHolders(summary({ holders: nobody }))).toBe("No process is listed on the cards");
    // A list that is old says nothing of now.
    for (const old of [{ stale: true }, { quiet: true, quietState: "on" }]) {
      expect(await ofHolders(summary({ holders: nobody, ...old }))).toBe("Which processes are on the cards is not known now");
    }
    // Cards that are not in the reading now may come back.
    const unseen = { gpus: [], holders: null };
    expect(await ofTab(summary(unseen), "runs")).toBe("Runs are read with the cards, and no card is known here");
    expect(await ofTab(summary(unseen), "overview")).toBe("No card has reported yet");
    expect(await ofHolders(summary(unseen))).toBe("Which processes are on the cards is not known now");
    // A server without cards is no fault that passes, whatever else its answer says.
    for (const also of [{}, { stale: true }, { quiet: true, quietState: "on" }]) {
      const bare = { provider: "none", ...unseen, ...also };
      expect(await ofTab(summary(bare), "runs")).toBe("This server has no cards, so there are no runs on cards to show.");
      expect(await ofHolders(summary(bare))).toBe("This server has no cards, so nothing holds one.");
    }
    // One that does not tell who holds the cards has nothing to say of it.
    expect(await ofHolders(summary({ provider: "none", gpus: [], holders: undefined }))).toBeNull();
    expect(await ofEvents({ ...summary({ watch: undefined }), events: null })).toBe("This server sends no event history");
    expect([await ofTab({}, "overview"), await ofTab({}, "runs"), await ofHolders({}), await ofEvents({})]).toEqual(Array(4).fill(null));
  });

  describe("the line on top", () => {
    const part = (page, name) => page.one("line-" + name);
    const three = [concern("volume-full", { volume: "/data" }, 92), concern("card-hot", { card: 1 }, 88), concern("something-new")];

    // Do the events stand in the place of the tab's content?
    const atEvents = (page) => visible(page.one("detail-events"));

    test("is a group with the collection, the cards, the services and what needs a look, on every tab", async () => {
      const page = telling();
      await page.open();
      const line = page.one("line");
      expect([line.getAttribute("role"), line.getAttribute("aria-label")]).toEqual(["group", "Now"]);
      expect(line.children.map((el) => el.className.replace("host-monitor-", ""))).toEqual(["status", "resume", "menu host-monitor-more", "line-cards", "line-services", "line-look", "line-more"]);
      for (const id of IDS) {
        await page.show(id);
        expect([id, visible(line)]).toEqual([id, true]);
      }
      expect([textOf(part(page, "cards")), textOf(part(page, "look")), part(page, "more").hidden]).toEqual([
        "1 of 2 cards in use: vLLM · example-model", "✓No alerts", true,
      ]);
      expect(part(page, "cards").title).toBe("vLLM · example-org/example-model on GPU 0");
    });

    test("who has the cards leads to the map that says who has each of them, whatever is known of it", async () => {
      const nobody = { gpus: [card(0, { memoryUsedBytes: 0 })], holders: { atMs: START_MS, list: [] } };
      for (const [own, words] of [[{}, "1 of 2 cards in use: vLLM · example-model"], [nobody, "Cards free"], [{ holders: null }, "Which cards are in use is not known"]]) {
        const page = telling({ summaries: [reply(200, full(own))] });
        await page.open({ tab: "runs" });
        expect(textOf(part(page, "cards"))).toBe(words);
        await page.click(part(page, "cards"));
        const place = page.one("overview-now");
        expect([shown(page), page.doc.activeElement === place, place.classList.contains("is-called")]).toEqual(["overview", true, true]);
      }
    });

    test("what needs a look leads to its place, the rest to the events", async () => {
      const volumes = { atMs: START_MS, list: [{ id: "data", mount: "/data", usedBytes: 92 * GIB, totalBytes: 100 * GIB, fillPercent: 92 }] };
      const page = telling({ summaries: [reply(200, full({ volumes, watch: watch(...three) }))] });
      await page.open();
      expect([part(page, "look").textContent.startsWith("\u26A0\uFE0E"), textOf(part(page, "more"))]).toEqual([true, "+2 more"]);
      expect(part(page, "look").textContent).toContain("/data");
      await page.click(part(page, "look"));
      expect([shown(page), page.panel("host.volumes").contains(page.doc.activeElement)]).toEqual(["server", true]);
      await page.click(part(page, "more"));
      expect([atEvents(page), page.one("view").dataset.tab]).toEqual([true, "server"]);
      // One of a kind nobody knows a place for, and nothing at all.
      for (const concerns of [[three[2]], []]) {
        const other = telling({ summaries: [reply(200, full({ watch: watch(...concerns) }))] });
        await other.open();
        await other.click(part(other, "look"));
        expect(atEvents(other)).toBe(true);
        expect(other.state.places).toEqual([[{ ...EVENTS, rangeS: 900, mode: "summary", figure: "power" }, true]]);
      }
    });

    test("a press goes to its place also when that is shown already", async () => {
      const lost = full({ watch: watch(...three) });
      const page = telling({ summaries: [reply(200, lost)], place: EVENTS });
      await page.open();
      const view = page.one("view");
      view.scrollTop = 300;
      part(page, "more").focus();
      await page.click(part(page, "more"));
      expect([atEvents(page), view.scrollTop, page.state.places]).toEqual([true, 0, []]);
      // The first is about a disk this server tells nothing of: its sentence is text.
      expect(page.doc.activeElement).toBe(page.all("look-item")[0]);
      for (const place of [EVENTS, { tab: "overview" }]) {
        const hot = telling({ summaries: [reply(200, full({ watch: watch(three[1], three[2]) }))], place });
        await hot.open();
        part(hot, "more").focus();
        await hot.click(part(hot, "more"));
        expect([place, atEvents(hot), hot.doc.activeElement === hot.all("look-open")[0]]).toEqual([place, true, true]);
      }

      // With nothing to look at the heading is the place, and the map on its own tab too.
      const calm = telling({ place: EVENTS });
      await calm.open();
      calm.one("view").scrollTop = 300;
      await calm.click(part(calm, "look"));
      expect([atEvents(calm), calm.one("view").scrollTop, calm.doc.activeElement === calm.one("detail-title")]).toEqual([true, 0, true]);
      await calm.show("overview");
      await calm.click(part(calm, "cards"));
      expect([shown(calm), calm.one("overview-now").scrolledInto, calm.doc.activeElement === calm.one("overview-now")]).toEqual(["overview", 1, true]);
    });

    test("a part that nobody tells is not there, and takes no keyboard along", async () => {
      const page = telling({ summaries: [reply(200, full()), reply(200, answer())] });
      await page.open();
      part(page, "cards").focus();
      await page.advance(5000);
      expect(["cards", "services", "look", "more"].map((name) => part(page, name).hidden)).toEqual(Array(4).fill(true));
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
    });
  });

  describe("the Overview", () => {
    const section = (page, name) => page.one("overview-" + name);
    const rows = (page, name) => page.all("overview-" + name).filter(visible);
    const saying = (page, name) => section(page, name).find("host-monitor-overview-none").filter(visible).map((el) => el.textContent);
    const inside = (el, name) => el.find("host-monitor-" + name)[0];
    const nobody = { holders: { atMs: START_MS, list: [] }, engines: [] };
    const free = reply(200, full(nobody));
    const other = { id: "c:two", model: "example-org/other-model", enginePort: 8001 };
    const onSecond = [{ index: 1, memoryUsedBytes: 4 * GIB, processes: 1 }];
    // History over the whole range, as the server gives it.
    const wholeRange = (keys, rangeS) =>
      reply(200, { t: [NOW_S - rangeS, NOW_S - rangeS / 2, NOW_S], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2, 3] })) });
    const lanesSay = (page) => page.lanes("runs-message").filter(visible).map((el) => el.textContent);

    test("its parts from top to bottom, those without a chart named by their heading", async () => {
      const page = telling();
      await page.open();
      const [reserved, look, server] = [page.one("reserved"), section(page, "look"), section(page, "server")];
      const [running, lanes] = [section(page, "now"), section(page, "lanes")];
      // Behind the line that says why there is nothing to show.
      expect(tabPanel(page, "overview").children.slice(1)).toEqual([
        reserved, running, lanes, page.one("engine-panels"), page.one("engine-runs"), page.one("overtime"), page.one("production"), look, server,
      ]);
      const named = [reserved, running, lanes, look, server];
      const headings = named.map((el) => el.children[0]);
      expect(headings.map((el) => [el.tagName, el.textContent])).toEqual([
        ["h3", "Reserved"], ["h3", "Running now"], ["h3", "What ran on the cards"], ["h3", "Alerts"], ["h3", "This server"],
      ]);
      expect(named.map((el) => el.getAttribute("aria-labelledby"))).toEqual(headings.map((el) => el.id));
      // This one has its two menus beside the heading.
      const [heading] = page.one("overtime-head").children;
      expect([heading.tagName, heading.textContent, page.one("overtime").getAttribute("aria-labelledby")]).toEqual(["h3", "The cards over time", heading.id]);
    });

    test("a column per card, which leads to the card's detail, and over it who holds it", async () => {
      const page = telling();
      await page.open();
      const [first, second] = rows(page, "card");
      expect(["name", "busy", "memory", "power", "temp"].map((name) => inside(first, "overview-" + name).textContent)).toEqual([
        "GPU 0", "0%", "12 / 48 GiB", "100 / 300 W", "50 °C",
      ]);
      expect([rows(page, "words").map((el) => el.textContent), second.contains(rows(page, "words")[0])]).toEqual([["Free"], true]);
      expect(first.getAttribute("aria-label")).toBe(
        "GPU 0, Example GPU 48GB: busy 0%, memory 12 / 48 GiB, power 100 / 300 W, temperature 50 °C (slows at 90 °C), held by vLLM · example-org/example-model. Opens this card.",
      );
      const [head, ...others] = rows(page, "head");
      expect(others).toEqual([]);
      expect(["name", "beside", "cards", "tokens", "queue", "first"].map((name) => inside(head, "overview-head-" + name).textContent)).toEqual([
        "example-model", "vLLM", "GPU 0", "150 tokens/s", "1 running, 0 waiting", "first token 0.30 s",
      ]);
      expect(inside(head, "overview-head-since").textContent).toMatch(/^since \d\d:\d\d:\d\d$/);
      expect([inside(head, "overview-head-lasted").textContent, inside(head, "overview-head-note").hidden]).toEqual(["for 7 min", true]);
      expect(inside(head, "overview-head-name").title).toBe("vLLM · example-org/example-model");
      expect(head.getAttribute("aria-label")).toMatch(
        /^vLLM · example-org\/example-model, on GPU 0, 150 tokens\/s, 1 running, 0 waiting, first token 0\.30 s, since .*, for 7 min\. Opens this run under Runs\.$/,
      );
      // The head stands in the row above, over its one card.
      const place = ({ style }) => [style["--column"], style["--row"]];
      expect([place(head), head.style["--count"], place(first), place(second)]).toEqual([["1", "1"], "1", ["1", "2"], ["2", "2"]]);
      first.focus();
      await page.click(first);
      const heading = page.one("detail-title");
      expect([visible(page.one("detail")), heading.textContent, page.doc.activeElement === heading]).toEqual([true, "GPU 0", true]);
      expect([tabPanel(page, "overview").hidden, page.one("view").dataset.tab]).toEqual([true, "overview"]);
    });

    test("a head and its cards stay in the page when a new reading comes, with the new figures", async () => {
      const page = telling({ summaries: [reply(200, full()), reply(200, full({ gpus: [card(0, { utilPercent: 77 }), card(1)], engines: [{ ...engine, tokensOutPerS: 420 }] }))] });
      await page.open();
      const before = [...rows(page, "head"), ...rows(page, "card")];
      await page.advance(5000);
      expect([...rows(page, "head"), ...rows(page, "card")]).toEqual(before);
      expect([inside(before[0], "overview-head-tokens").textContent, inside(before[1], "overview-busy").textContent, inside(before[1], "fill").style.width]).toEqual([
        "420 tokens/s", "77%", "77%",
      ]);
    });

    test("a card that is missing from the newest reading keeps its place and says so", async () => {
      const page = telling({ summaries: [reply(200, full()), reply(200, full({ gpus: [card(0)] }))] });
      await page.open();
      const before = rows(page, "card");
      await page.advance(5000);
      expect(rows(page, "card")).toEqual(before);
      expect(inside(before[1], "overview-busy").textContent).toBe("n/a");
      expect(textOf(before[1])).toMatch(/Missing since \d\d:\d\d:\d\d$/);
      expect(before[1].getAttribute("aria-label")).toMatch(/held by n\/a\. Missing since .*\. Opens this card\.$/);
      expect(textOf(before[0])).not.toContain("Missing");
    });

    test("a press on a head selects its run under Runs where the server sends no reference", async () => {
      const list = [holder(), holder({ ...other, cards: onSecond })];
      const page = telling({ summaries: [reply(200, full({ holders: { atMs: START_MS, list } }))], runs: [run("c:one"), run("c:two", { ...other, cards: [1] })] });
      await page.open();
      expect(rows(page, "head").map((el) => inside(el, "overview-head-name").textContent)).toEqual(["example-model", "other-model"]);
      await page.click(rows(page, "head")[1]);
      const lit = page.all("run-segment").filter((el) => el.dataset.lit === "true");
      expect([shown(page), lit.length, page.doc.activeElement === lit[0]]).toEqual(["runs", 1, true]);
      expect(lit[0].title).toContain("other-model on GPU 1");
    });

    test("a run on a card that the choice of cards hides is shown all the same", async () => {
      const page = telling({ runs: [run("c:one")] });
      await page.open();
      await page.pick("cards-menu", "GPU 1");
      expect(page.lanes("run-card").map((el) => el.textContent)).toEqual(["GPU 1"]);
      await page.click(rows(page, "head")[0]);
      expect([shown(page), page.chosenIn("lane-cards"), page.doc.activeElement === page.one("run-segment")]).toEqual(["runs", "All cards", true]);
    });

    test("none goes on: that is said, with the last one that ended, which leads to its row", async () => {
      const page = telling({ summaries: [free], runs: [over("c:two")] });
      await page.open();
      expect([saying(page, "now"), rows(page, "head")]).toEqual([["No run is going on"], []]);
      const [last] = rows(page, "last");
      expect(last.textContent).toMatch(/^Last run ended \d\d:\d\d:\d\d$/);
      expect(last.getAttribute("aria-label")).toBe(`${last.textContent}. Opens this run under Runs.`);
      await page.click(last);
      expect([shown(page), page.one("earlier").hidden, page.all("earlier-run")[0].dataset.lit]).toEqual(["runs", false, "true"]);
      const none = telling({ summaries: [free], runs: [] });
      await none.open();
      expect([saying(none, "now"), rows(none, "last"), lanesSay(none)]).toEqual([["No run is going on"], [], ["No run in this range"]]);
    });

    test("a run known from its record alone, with one time only, is found in the list", async () => {
      const record = { label: "16-02", kind: null, final: true, valid: true, why: [], marks: [], axis: null, value: null, reference: false, numbers: [] };
      const recorded = [{ id: "r:one", startedAtS: null, endedAtS: NOW_S - 100, container: null, record }];
      const page = telling({ summaries: [free], runs: (rangeS) => runsReply(rangeS, [], { recorded, recordedTruncated: false }) });
      await page.open();
      await page.click(rows(page, "last")[0]);
      expect([shown(page), page.one("earlier").hidden, page.doc.activeElement === page.one("earlier-run")]).toEqual(["runs", false, true]);
    });

    test("in a long range the runs are asked again as soon as somebody came or went, at most every 15 seconds", async () => {
      let going = [];
      const page = telling({ summaries: [free, free, free, free, reply(200, full())], runs: (rangeS) => runsReply(rangeS, going) });
      await page.open({ tab: "runs" });
      await page.click(page.rangeButton("30 days"));
      await page.show("overview");
      going = [run("c:one")];
      const before = page.state.askedRuns.length;
      await page.advance(15_000);
      expect([page.state.askedRuns.length - before, saying(page, "now")]).toEqual([0, ["No run is going on"]]);
      await page.advance(5000);
      expect([page.state.askedRuns.length - before, rows(page, "head").length]).toEqual([1, 1]);
      expect(rows(page, "head")[0].getAttribute("aria-label")).toEndWith(" Opens this run under Runs.");
      // Asked once for it, and then at the range's own pace.
      await page.advance(60_000);
      expect(page.state.askedRuns.length - before).toBe(1);
    });

    test("without an answer for the runs, or with one that is too old, a head leads to its row on Server", async () => {
      const failing = telling({ runs: () => reply(500, {}) });
      await failing.open();
      const [head] = rows(failing, "head");
      // Since when by its own start, 12 minutes ago.
      expect(inside(head, "overview-head-lasted").textContent).toBe("for 12 min");
      expect(head.getAttribute("aria-label")).toEndWith(" Opens Server.");
      expect(lanesSay(failing)).toEqual(["The runs could not be read. Trying again."]);
      await failing.click(head);
      expect([shown(failing), failing.doc.activeElement === failing.all("holder")[0]]).toEqual(["server", true]);
      expect([failing.one("holders").scrolledInto, failing.one("holders").classList.contains("is-called")]).toEqual([1, true]);
      const old = telling({ runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, [run("c:one")]) : reply(500, {})) });
      await old.open();
      expect(rows(old, "head")[0].getAttribute("aria-label")).toEndWith(" Opens this run under Runs.");
      await old.advance(50_000);
      expect(rows(old, "head")[0].getAttribute("aria-label")).toEndWith(" Opens Server.");
      // What ran before is still there.
      expect([lanesSay(old), old.lanes("run-segment").length]).toEqual([["The runs could not be read. Trying again."], 1]);
    });

    describe("while it is not known who holds the cards", () => {
      const NOT_KNOWN = "Which processes are on the cards is not known now";
      const unheld = (overrides = {}) => reply(200, full({ ...nobody, ...overrides }));
      const resting = reply(200, paused({ holders: null, engines: null, health, watch: watch() }));
      const month = async (...summaries) => {
        const page = telling({ summaries: [free, ...summaries], runs: [] });
        await page.open({ tab: "runs" });
        await page.click(page.rangeButton("30 days"));
        await page.show("overview");
        expect(saying(page, "now")).toEqual(["No run is going on"]);
        return page;
      };

      test("no answer of before says that no run goes on", async () => {
        for (const later of [resting, unheld({ holders: null }), unheld({ stale: true }), unheld({ quiet: true, quietState: "on" })]) {
          const page = await month(later);
          await page.advance(5000);
          expect([saying(page, "now"), rows(page, "head"), rows(page, "last")]).toEqual([[NOT_KNOWN], [], []]);
          // Nor that a card is free.
          expect(rows(page, "words").map((el) => el.textContent)).not.toContain("Free");
        }
        const silent = await month(reply(500, {}));
        await silent.advance(15_000);
        expect(saying(silent, "now")).toEqual([NOT_KNOWN]);
      });

      test("a pause and its end ask for the runs again", async () => {
        const page = await month(resting, resting, resting, resting, free);
        const before = page.state.askedRuns.length;
        await page.advance(15_000);
        expect(page.state.askedRuns.length - before).toBe(1);
        await page.advance(10_000);
        expect([page.state.askedRuns.length - before, saying(page, "now")]).toEqual([1, ["No run is going on"]]);
        await page.advance(5000);
        expect(page.state.askedRuns.length - before).toBe(2);
        await page.advance(60_000);
        expect(page.state.askedRuns.length - before).toBe(2);
      });
    });

    test("after a first request that failed, somebody who came is asked for once 15 seconds have passed", async () => {
      const page = telling({
        summaries: [free, free, reply(200, full())],
        runs: (rangeS, count) => (count === 1 ? reply(500, {}) : runsReply(rangeS, [run("c:one")])),
      });
      await page.open();
      await page.advance(10_000);
      const leads = () => rows(page, "head").map((el) => el.getAttribute("aria-label").split(". ").at(-1));
      expect([page.state.askedRuns.length, leads()]).toEqual([1, ["Opens Server."]]);
      await page.advance(5000);
      expect([page.state.askedRuns.length, leads()]).toEqual([2, ["Opens this run under Runs."]]);
    });

    test("a head or a segment that goes does not take the keyboard along", async () => {
      const page = telling({ summaries: [reply(200, full()), free] });
      await page.open();
      rows(page, "head")[0].focus();
      await page.advance(5000);
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      const lane = telling({ runs: (rangeS, count) => runsReply(rangeS, count === 1 ? [run("c:one")] : []) });
      await lane.open();
      lane.lanes("run-segment")[0].focus();
      await lane.advance(15_000);
      expect(lane.doc.activeElement).toBe(tabButton(lane, "overview"));
    });

    describe("what ran on the cards", () => {
      // Two on the first card one after the other, the second of them on both.
      const two = [over("c:two", { ...other, cards: [0] }), run("c:one", { enginePort: 8000, cards: [0, 1] })];

      test("a lane per card with a segment per run; a stretch that was not read lies over all of them", async () => {
        const unknown = [{ fromS: NOW_S - 300, toS: NOW_S - 210 }];
        const page = telling({ history: wholeRange, runs: (rangeS) => runsReply(rangeS, two, { unknown }) });
        await page.open();
        expect(page.lanes("run-track").map((el) => el.find("host-monitor-run-segment").length)).toEqual([2, 1]);
        expect(page.lanes("run-label").map((el) => el.textContent)).toEqual(["vLLM · other-model", "vLLM · example-model", "vLLM · example-model"]);
        expect(page.lanes("run-segment")[1].style.width).toBe("50%");
        expect(page.lanes("run-gap").map((el) => el.style.width)).toEqual(["10%", "10%"]);
        // Its key stands in the heading.
        const [key] = page.lanes("runs-key");
        expect([key.hidden, key.title]).toEqual([false, page.lanes("run-gap")[0].getAttribute("aria-label")]);
        expect(page.lanes("run-edge").map((el) => el.textContent.length > 0)).toEqual([true, true]);
        const read = telling();
        await read.open();
        expect(read.lanes("runs-key")[0].hidden).toBe(true);
      });

      test("a press on a segment opens the run at once, and the way back leads to that segment", async () => {
        const page = telling({ runs: [run("c:one", { ref: "3f9a0c51d2e7", cards: [0, 1] })] });
        await page.open();
        const segment = page.lanes("run-segment")[1];
        segment.focus();
        await page.click(segment);
        expect([page.one("view").dataset.tab, visible(page.one("detail")), page.one("detail-title").textContent]).toEqual(["overview", true, "vLLM · example-org/example-model"]);
        page.view.goTo({ tab: "overview" });
        await settle();
        expect([visible(page.one("detail")), page.doc.activeElement === page.lanes("run-segment")[1]]).toEqual([false, true]);
      });

      test("from a server that sends no reference it leads to the run under Runs", async () => {
        const page = telling({ history: wholeRange, runs: two });
        await page.open();
        await page.click(page.lanes("run-segment")[0]);
        expect([shown(page), page.doc.activeElement === page.all("run-segment")[0]]).toEqual(["runs", true]);
      });

      test("the arrow keys go from segment to segment and from lane to lane; one of them is the stop for the Tab key", async () => {
        const page = telling({ history: wholeRange, runs: two });
        await page.open();
        const segments = page.lanes("run-segment");
        const stops = () => segments.map(({ tabIndex }) => tabIndex);
        expect(stops()).toEqual([0, -1, -1]);
        segments[0].focus();
        for (const [key, to] of [["ArrowRight", 1], ["ArrowDown", 2], ["ArrowUp", 1], ["Home", 0]]) {
          page.doc.activeElement.fire("keydown", { key });
          expect([key, segments.indexOf(page.doc.activeElement), stops().indexOf(0)]).toEqual([key, to, to]);
        }
        // The band on Runs keeps a stop of its own.
        expect(page.all("run-segment").map(({ tabIndex }) => tabIndex)).toEqual([0, -1, -1]);
      });

      test("one cursor for the charts and the lanes", async () => {
        const page = telling({ history: wholeRange, runs: [run("c:one", { enginePort: 8000, cards: [0, 1] })] });
        await page.open();
        const [line] = page.lanes("run-cursor");
        const values = (series) => page.panel(series).find("host-monitor-legend-value").map((el) => el.textContent);
        expect([line.hidden, values("gpus.power"), values(ENGINE)]).toEqual([true, ["3 W"], ["3 tokens/s"]]);
        for (const [from, others] of [["gpus.power", ENGINE], [ENGINE, "gpus.power"]]) {
          page.chartOf(from).onCursor(NOW_S - 450, 1);
          expect([from, line.hidden, line.style.left, page.one("time").textContent === "Values now"]).toEqual([from, false, "50%", false]);
          expect(values(others)).toEqual([others === ENGINE ? "2 tokens/s" : "2 W"]);
          page.chartOf(from).onCursor(null, null);
          expect([from, line.hidden]).toEqual([from, true]);
        }
      });

      test("they step back while the runs of another range are on their way, and wait where there were none", async () => {
        let release;
        const runs = (rangeS) => (rangeS === 900 ? runsReply(rangeS, two) : new Promise((resolve) => (release = resolve)));
        const page = telling({ history: wholeRange, runs });
        await page.open();
        await page.click(page.rangeButton("1 h"));
        expect([page.lanes("run-segment").length, page.one("view").dataset.waitingRuns]).toEqual([3, "true"]);
        // The chart waits for them too: they name the engines that are gone.
        expect(page.state.asked.length).toBe(1);
        release(runsReply(3600, [run("c:one")]));
        await settle();
        expect([page.lanes("run-segment").length, page.one("view").dataset.waitingRuns, page.one("view").dataset.waiting]).toEqual([1, "false", "false"]);
        expect(page.state.asked.slice(1)).toEqual([[3600, [TOTAL_POWER, "engine.8000.out"]]]);
        const late = telling({ runs });
        await late.open({ tab: "runs" });
        await late.click(late.rangeButton("1 h"));
        await late.show("overview");
        expect([lanesSay(late), late.lanes("run-lanes")[0].hidden]).toEqual([["Loading"], true]);
      });
    });

    test("a model has one colour in the chart, in the legend, on the lanes, in the table, over its cards and on them", async () => {
      const [EARLY, LATE] = ["var(--chart-gpu-0)", "var(--chart-gpu-1)"];
      // Both on the first card and on one port, one after the other: neither says whose it is.
      const early = over("c:two", { ...other, enginePort: 8000, cards: [0, 1] });
      const t = [780, 660, 420, 60].map((ago) => NOW_S - ago);
      const page = telling({
        runs: [run("c:one", { enginePort: 8000 }), early],
        history: (keys) => reply(200, { t, stepS: 60, series: keys.map((key) => ({ key, avg: [20, 30, 140, 150] })) }),
      });
      await page.open();
      const drawn = page.chartOf(ENGINE).inputs.at(-1).series;
      expect(drawn.map(({ label, color }) => [label, color])).toEqual([["vLLM · other-model", "--chart-gpu-0"], ["vLLM · example-model", "--chart-gpu-1"]]);
      const samples = (el) => el.find("host-monitor-legend-sample").map(({ style }) => style.color);
      expect(samples(page.panel(ENGINE))).toEqual([EARLY, LATE]);
      expect(page.lanes("run-segment").map((el) => [el.textContent, el.style.color])).toEqual([
        ["vLLM · other-model", EARLY], ["vLLM · example-model", LATE], ["vLLM · other-model", EARLY],
      ]);
      // The newest first.
      expect(page.all("engine-run").map(samples)).toEqual([[LATE], [EARLY]]);
      expect([samples(rows(page, "head")[0]), inside(rows(page, "card")[0], "fill").style.background]).toEqual([[LATE], LATE]);
      // The same on the band under Runs, whose lanes have the marks of their cards without the cards' colours.
      expect(page.all("run-segment").map((el) => el.style.color)).toEqual([EARLY, LATE, EARLY]);
      expect(page.all("run-card").map((el) => [el.textContent, inside(el, "mark").style.color])).toEqual([["●GPU 0", "var(--secondary)"], ["■GPU 1", "var(--secondary)"]]);
    });

    test("it asks for the engines' lines and for what is chosen of the cards in one request", async () => {
      const many = range(20, (i) => ({ ...engine, holderId: `c:${i}`, port: 8000 + i }));
      const page = telling({ summaries: [reply(200, full({ engines: many }))] });
      await page.open();
      expect(page.state.asked.map(([, keys]) => [keys.length, keys[0]])).toEqual([[16, TOTAL_POWER]]);
      const one = telling();
      await one.open();
      await one.pick("cards-menu", "GPU 1");
      expect(one.state.asked).toEqual([[900, [TOTAL_POWER, "engine.8000.out"]], [900, ["gpu.1.power", "engine.8000.out"]]]);
      expect(one.chartOf("gpus.power").inputs.at(-1).series.map(({ key }) => key)).toEqual(["gpu.1.power"]);
      // A server that reads no engine has the power alone.
      const none = telling({ summaries: [reply(200, full({ engines: null }))] });
      await none.open();
      expect([none.state.asked, visible(none.one("engine-panels")), visible(none.one("engine-runs"))]).toEqual([[[900, [TOTAL_POWER]]], false, false]);
    });

    test("an enlarged chart has the room for itself, and gives it back", async () => {
      const page = telling({ runs: [run("c:one", { enginePort: 8000 })] });
      await page.open();
      const parts = () => tabPanel(page, "overview").children.filter(visible);
      const before = parts();
      const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
      await page.click(enlarge);
      expect(parts()).toEqual([page.one("overtime")]);
      // A reading that comes meanwhile brings nothing back.
      await page.advance(5000);
      expect(parts()).toEqual([page.one("overtime")]);
      await page.click(enlarge);
      expect([parts(), page.doc.activeElement === enlarge]).toEqual([before, true]);
      await page.click(page.panel(ENGINE).find("host-monitor-enlarge")[0]);
      expect(parts()).toEqual([page.one("engine-panels")]);
    });

    test("three of what needs a look, each to its place, then all of it", async () => {
      const kinds = [concern("card-gone", { card: 1 }), concern("memory-low", {}, 3), concern("something-new"), concern("card-hot", { card: 1 }, 88)];
      const page = telling({ summaries: [reply(200, full({ watch: watch(...kinds) }))] });
      await page.open();
      expect(rows(page, "concern")).toHaveLength(3);
      expect(rows(page, "concern")[0].getAttribute("aria-label")).toBe("GPU 1 is gone · for 4 min. Opens Overview.");
      expect(rows(page, "concern")[2].getAttribute("aria-label")).toEndWith(". Opens the events.");
      expect(page.one("overview-all").textContent).toBe("All 4");
      const places = [() => page.one("overview-now"), () => page.panel("host.mem"), () => page.one("look")];
      for (const [i, placeOf] of places.entries()) {
        rows(page, "concern")[i].focus();
        await page.click(rows(page, "concern")[i]);
        expect([i, visible(placeOf()), placeOf().contains(page.doc.activeElement)]).toEqual([i, true, true]);
        await page.show("overview");
      }
      await page.click(page.one("overview-all"));
      expect(visible(page.one("look"))).toBe(true);
      expect(page.state.places.at(-1)).toEqual([{ ...EVENTS, rangeS: 900, mode: "summary", figure: "power" }, true]);
    });

    test("nothing needs a look only when the server says so", async () => {
      const page = telling();
      await page.open();
      expect([saying(page, "look"), visible(page.one("overview-all"))]).toEqual([["No alerts"], false]);
      const older = telling({ summaries: [reply(200, answer())] });
      await older.open();
      expect(saying(older, "look")).toEqual(["Whether there are alerts is not known now"]);
    });

    test("one sentence about the server, which leads to its tab", async () => {
      const page = telling({ summaries: [reply(200, full()), reply(200, full({ watch: watch(concern("memory-low", {}, 3)) }))] });
      await page.open();
      const line = page.one("overview-server-line");
      expect(textOf(line)).toBe("✓The server reads healthy");
      expect(line.getAttribute("aria-label")).toBe("The server reads healthy. Opens Server.");
      await page.advance(5000);
      expect(textOf(line)).toBe("\u26A0\uFE0E1 alert on the server");
      await page.click(line);
      expect(shown(page)).toBe("server");
    });

    test("on a server without cards, or without an answer for runs, their sections are not there", async () => {
      const bare = telling({ summaries: [reply(200, full({ provider: "none", gpus: [], holders: null, engines: null }))] });
      await bare.open();
      expect(["now", "lanes", "look", "server"].map((name) => visible(section(bare, name)))).toEqual([false, false, true, true]);
      expect([visible(bare.panel("gpus.power")), bare.state.asked]).toEqual([false, []]);
      const older = telling({ runs: () => reply(404, {}) });
      await older.open();
      expect(["now", "lanes"].map((name) => visible(section(older, name)))).toEqual([true, false]);
      // Its charts do not need the runs.
      expect([visible(older.panel("gpus.power")), visible(older.panel(ENGINE))]).toEqual([true, true]);
    });

    test("no list of earlier runs, no table of the holders and no energy on it", async () => {
      const page = telling();
      await page.open();
      const overview = tabPanel(page, "overview");
      for (const name of ["holders-table", "earlier-table", "holder-setting"]) expect([name, overview.find("host-monitor-" + name)]).toEqual([name, []]);
      expect([overview.contains(page.panel("gpus.energy")), page.state.askedEnergy]).toEqual([false, []]);
    });
  });

  describe("who has reserved the cards", () => {
    const NOT_KNOWN = "Who has reserved the cards is not known now";
    const NOBODY = "Nobody has reserved the cards";
    const BOTH = ["overview", "runs"];
    const nobody = { taken: false, readAtMs: START_MS };
    const taken = (overrides = {}) => ({
      taken: true, who: "Example team", job: "Latency sweep", sinceMs: START_MS - 60_000, untilMs: START_MS + 188 * 60_000, cards: [1], readAtMs: START_MS, ...overrides,
    });
    const having = (slot) => reply(200, full({ slot }));
    const part = (page, id) => tabPanel(page, id).find("host-monitor-reserved")[0];
    const wordsOf = (page, id) =>
      ["said", "job", "who", "cards", "time", "outside"].flatMap((name) => part(page, id).find("host-monitor-reserved-" + name)).filter(({ hidden }) => !hidden).map((el) => el.textContent);
    const empties = (page, id) => tabPanel(page, id).find("host-monitor-empty").filter(visible).map((el) => el.textContent);

    test("the same words first on Overview and first on Runs", async () => {
      const page = telling({ summaries: [having(taken())] });
      await page.open();
      for (const id of BOTH) {
        await page.show(id);
        expect([id, tabPanel(page, id).children.find(({ hidden }) => !hidden) === part(page, id)]).toEqual([id, true]);
        expect(wordsOf(page, id)).toEqual([
          "Latency sweep", "Example team", "GPU 1", expect.stringMatching(/^until (\d+ \w+ )?\d\d:\d\d, in 3 h 8 min$/), "GPU 0 is in use outside the reservation",
        ]);
      }
      const named = BOTH.map((id) => [part(page, id).getAttribute("aria-labelledby"), part(page, id).children[0].id, part(page, id).children[0].textContent]);
      expect(named).toEqual(BOTH.map((id) => [`host-monitor-reserved-title-${id}`, `host-monitor-reserved-title-${id}`, "Reserved"]));
    });

    test("not there without the field, nor before the first summary", async () => {
      for (const summaries of [[reply(200, full())], [new Promise(() => {})]]) {
        const page = telling({ summaries });
        await page.open();
        expect(BOTH.map((id) => part(page, id).hidden)).toEqual([true, true]);
      }
    });

    test("nobody, and not known now: never the one for the other", async () => {
      const page = telling({ summaries: [having(null), having(nobody), reply(500, {})] });
      await page.open();
      const both = () => BOTH.map((id) => wordsOf(page, id));
      expect(both()).toEqual([[NOT_KNOWN], [NOT_KNOWN]]);
      await page.advance(5000);
      expect(both()).toEqual([[NOBODY], [NOBODY]]);
      // The server does not answer, and after three times nobody knows any more.
      await page.advance(10_000);
      expect(both()).toEqual([[NOBODY], [NOBODY]]);
      await page.advance(5000);
      expect(both()).toEqual([[NOT_KNOWN], [NOT_KNOWN]]);
    });

    test("on Runs also while there are no runs, whose own line says so once", async () => {
      const waiting = telling({ summaries: [having(nobody)], runs: () => new Promise(() => {}) });
      await waiting.open({ tab: "runs" });
      expect([visible(part(waiting, "runs")), wordsOf(waiting, "runs"), empties(waiting, "runs")]).toEqual([true, [NOBODY], ["Loading"]]);
      const bare = telling({ summaries: [reply(200, full({ provider: "none", gpus: [], holders: null, engines: null, slot: nobody }))] });
      await bare.open({ tab: "runs" });
      expect([visible(part(bare, "runs")), empties(bare, "runs")]).toEqual([true, ["This server has no cards, so there are no runs on cards to show."]]);
    });

    test("its words are text, and drawing them again takes nothing from anybody", async () => {
      const page = telling({ summaries: [having(taken({ job: "<b>one</b>" })), having(taken({ job: "<b>one</b>", readAtMs: START_MS + 60_000 }))] });
      await page.open();
      const el = part(page, "overview");
      const [job] = el.find("host-monitor-reserved-job");
      expect([job.textContent, job.children, job.title]).toEqual(["<b>one</b>", [], ""]);
      tabButton(page, "overview").focus();
      await page.advance(5000);
      expect(wordsOf(page, "overview")[3]).toEndWith(", in 3 h 7 min");
      expect([part(page, "overview") === el, el.find("host-monitor-reserved-job")[0] === job, page.doc.activeElement === tabButton(page, "overview")]).toEqual([true, true, true]);
      expect([el.getAttribute("role"), el.getAttribute("aria-live")]).toEqual([null, null]);
      // It is nothing that needs a look.
      expect(page.one("overview-look").find("host-monitor-overview-none")[0].textContent).toBe("No alerts");
    });
  });
});

describe("the details", () => {
  const NOW_S = START_MS / 1000;
  const [REF, OTHER, THIRD, FOURTH] = ["3f9a0c51d2e7", "0b1c2d3e4f5a", "9c8b7a6f5e4d", "123456789abc"];
  const RUN_SECTIONS = ["result", "valid", "varied", "against", "cards", "time"];
  const CARD_SECTIONS = ["holders", "release", "margins", "runs"];
  const holder = (overrides = {}) => ({
    id: "c:one", kind: "container", container: "3f2a9c1d7b4e", account: "root", own: false, startedAtS: NOW_S - 720, engine: "vLLM",
    model: "example-org/example-model", program: "python3", settings: [], enginePort: null, enginePage: false,
    cards: [{ index: 0, memoryUsedBytes: 4 * GIB, processes: 1 }], ...overrides,
  });
  const held = (...list) => ({ atMs: START_MS, list });
  const full = (overrides = {}) =>
    answer({ gpus: [card(0), card(1, { utilPercent: 0, memoryUsedBytes: 0 })], holders: held(holder()), watch: { atMs: START_MS, concerns: [] }, ...overrides });
  // One that goes on, and one that ended, whose engine has another name.
  const run = (id, overrides = {}) => ({
    id, ref: REF, kind: "container", container: "3f2a9c1d7b4e", account: "root", own: false, engine: "vLLM", model: "example-org/example-model",
    program: "python3", settings: [], enginePort: null, cards: [0], startedAtS: null, firstSeenS: NOW_S - 450, lastSeenS: NOW_S - 5, endedAtS: null,
    endedUnseen: false, peakMemoryBytes: null, ...overrides,
  });
  const over = (id, overrides = {}) =>
    run(id, { ref: OTHER, engine: "SGLang", firstSeenS: NOW_S - 800, lastSeenS: NOW_S - 550, endedAtS: NOW_S - 540, ...overrides });
  const BOTH = [run("c:one"), over("c:two")];
  const runsReply = (rangeS, runs, overrides = {}) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, runs, truncated: false, unknown: [], ...overrides });
  const oneReply = (runs, overrides = {}) => runsReply(90_000, runs, { unique: true, ...overrides });
  // It ended a day ago: no answer for a short range has it.
  const old = (ref, overrides = {}) =>
    over("c:old", { ref, engine: "Old engine", firstSeenS: NOW_S - 89_000, lastSeenS: NOW_S - 87_010, endedAtS: NOW_S - 87_000, ...overrides });
  const eventsReply = (rangeS) =>
    reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, concerns: [], happenings: [], truncated: false, unknown: [] });
  const telling = ({ runs = BOTH, ...options } = {}) => {
    const page = harness({
      summaries: [reply(200, full())],
      runs: typeof runs === "function" ? runs : (rangeS) => runsReply(rangeS, runs),
      run: () => oneReply([]),
      events: eventsReply,
      ...options,
    });
    // The request for one run can be the third in a row.
    const open = async (...args) => {
      await page.open(...args);
      await settle();
    };
    return { ...page, open };
  };
  const later = () => {
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    return { slow, release };
  };

  const place = (overrides = {}) => ({ tab: "overview", detail: null, rangeS: 900, mode: "summary", figure: "power", ...overrides });
  const ofRun = (ref, overrides = {}) => place({ detail: { kind: "run", ref }, ...overrides });
  const ofCard = (index, overrides = {}) => place({ detail: { kind: "card", index }, ...overrides });
  const goTo = async (page, next) => {
    page.view.goTo(next);
    await settle();
  };
  const visible = (el) => el !== undefined && !el.hidden && (el.parent === null || visible(el.parent));
  const textOf = (el) => (el.children.length ? el.children.filter(({ hidden }) => !hidden).map(textOf).join("") : el.textContent);
  const tabButton = (page, id) => page.all("tab").find((el) => el.dataset.tab === id);
  const tabPanel = (page, id) => page.all("tabpanel").find((el) => el.dataset.tab === id);
  const isOpen = (page) => !page.one("detail").hidden;
  const title = (page) => page.one("detail-title").textContent;
  const message = (page) => (page.one("detail-message").hidden ? "" : page.one("detail-message").textContent);
  const sections = (page) => page.all("detail-section").map((el) => el.dataset.section);
  const section = (page, id) => page.all("detail-section").find((el) => el.dataset.section === id);
  const inSection = (page, id, name) => section(page, id).find("host-monitor-" + name);
  const lead = (row) => row.find("host-monitor-lead")[0];
  const focusOn = (page) => page.doc.activeElement?.dataset.opens ?? page.doc.activeElement?.className.replace("host-monitor-", "");
  const asked = ({ state }) => ({
    summary: state.summaries,
    history: state.asked.length,
    runs: state.askedRuns.length,
    one: state.askedOne.length,
    events: state.askedEvents.length,
    energy: state.askedEnergy.length,
  });
  const NOTHING = { summary: 0, history: 0, runs: 0, one: 0, events: 0, energy: 0 };
  // What change() makes the view ask for.
  const asking = async (page, change) => {
    const before = asked(page);
    await change();
    return Object.fromEntries(Object.entries(asked(page)).map(([what, count]) => [what, count - before[what]]));
  };

  describe("what stands in them", () => {
    test("a run: what it is on top, then six sections in their order, in place of the tab", async () => {
      const page = telling();
      await page.open();
      expect([isOpen(page), sections(page)]).toEqual([false, []]);
      await page.click(page.all("overview-head")[0]);
      expect([isOpen(page), title(page), message(page)]).toEqual([true, "vLLM · example-org/example-model", ""]);
      expect(sections(page)).toEqual(RUN_SECTIONS);
      expect(page.one("detail-line").textContent).toBe("Seen by the Monitor; no record is known now");
      const facts = page.one("detail-facts").children.map((el) => [el.dataset.fact, textOf(el)]);
      expect(facts.map(([id]) => id)).toEqual(["label", "engine", "model", "cards", "account", "began", "ended", "length"]);
      expect(Object.fromEntries(facts)).toMatchObject({ engine: "EnginevLLM", label: "Labelnot known", ended: "Endednot over yet", cards: "Cards●GPU 0" });
      // A section with nothing to say gives its reason in one line.
      expect(inSection(page, "result", "detail-empty").filter(visible).map((el) => el.textContent)).toEqual(["Not over yet"]);
      expect(inSection(page, "valid", "detail-note").map((el) => el.textContent)).toContain("This server reads no run records.");
      expect(visible(page.one("detail"))).toBe(true);
      expect([visible(page.one("line")), visible(page.one("tabs")), visible(page.one("controls"))]).toEqual([true, true, false]);
      expect([tabPanel(page, "overview").hidden, tabButton(page, "overview").getAttribute("aria-selected")]).toEqual([true, "true"]);
      expect(page.one("detail").getAttribute("aria-labelledby")).toBe(page.one("detail-title").id);
    });

    test("a card: how it reads now, then four sections in their order", async () => {
      const page = telling();
      await page.open();
      await page.click(cardsOf(page)[0]);
      expect([title(page), textOf(page.one("detail-name")), sections(page)]).toEqual(["GPU 0", "Example GPU 48GB", CARD_SECTIONS]);
      expect(page.one("detail-line").textContent).toBe("vLLM · example-model");
      const [row] = inSection(page, "holders", "detail-row");
      expect(["who", "model", "memory"].map((name) => row.children.find((el) => el.dataset.part === name).textContent)).toEqual([
        "vLLM", "example-org/example-model", "4 GiB",
      ]);
      expect(inSection(page, "release", "detail-empty")[0].textContent).toBe("Held now");
      const margins = inSection(page, "margins", "detail-fact");
      expect(margins.map((el) => el.dataset.fact)).toEqual(["temp", "power", "mem"]);
      for (const el of margins) expect(el.find("host-monitor-detail-more")[0].textContent).toContain("left against the limit set now");
      expect(inSection(page, "runs", "detail-row").map((el) => lead(el).textContent)).toEqual(["vLLM", "SGLang"]);
      expect(inSection(page, "runs", "detail-link").filter(visible).map((el) => el.textContent)).toEqual(["All under Runs"]);
    });

    test("before the first summary a run's detail says what a card's says", async () => {
      for (const [there, heading] of [[ofRun(REF), "Run"], [ofCard(0), "GPU 0"]]) {
        const page = telling({ summaries: [new Error("no answer")] });
        await page.open({ place: there });
        expect([title(page), message(page), sections(page)]).toEqual([heading, "Loading", []]);
        await page.advance(10_000);
        expect([title(page), message(page)]).toEqual([heading, "The server does not answer. Trying again."]);
      }
    });

    test("a refresh keeps the elements, and a row that goes gives the keyboard to the heading", async () => {
      const page = telling({ runs: (rangeS, count) => runsReply(rangeS, count === 1 ? BOTH : [BOTH[0]]) });
      await page.open();
      await page.click(cardsOf(page)[0]);
      const [stays, goes] = inSection(page, "runs", "detail-row");
      lead(goes).focus();
      await page.advance(5000);
      expect(page.doc.activeElement).toBe(lead(goes));
      await page.advance(10_000);
      expect(inSection(page, "runs", "detail-row")).toEqual([stays]);
      expect(page.doc.activeElement).toBe(page.one("detail-title"));
    });

    test("the words of a record are text", async () => {
      const MARKUP = "<b>bold</b>";
      const record = { label: MARKUP, kind: null, final: true, valid: true, why: [], marks: [MARKUP], axis: MARKUP, value: MARKUP, reference: false, numbers: [] };
      const page = telling({ runs: [over("c:two", { record })] });
      await page.open({ place: ofRun(OTHER) });
      expect([title(page).startsWith(MARKUP), page.one("detail-title").children.length]).toEqual([true, 0]);
      expect(inSection(page, "varied", "detail-text").map((el) => [el.textContent, el.children.length])).toEqual([[MARKUP, 0], [MARKUP, 0]]);
    });
  });

  describe("what is asked for", () => {
    test("the runs and, for a card, the events; nothing of the covered tab, which finds what it had", async () => {
      const page = telling();
      await page.open();
      const there = () => goTo(page, ofCard(0));
      const back = () => goTo(page, place());
      expect(await asking(page, there)).toEqual({ ...NOTHING, events: 1 });
      expect(await asking(page, back)).toEqual(NOTHING);
      await there();
      expect(await asking(page, () => page.advance(10_000))).toEqual({ ...NOTHING, summary: 2 });
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1, runs: 1, events: 1 });
      // Its charts are due by now, and go on from here.
      expect(await asking(page, back)).toEqual({ ...NOTHING, history: 1 });
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1, history: 1 });
    });

    test("a run's detail asks for no events, and the energy under it for nothing", async () => {
      const page = telling();
      await page.open({ tab: "server" });
      expect(await asking(page, () => goTo(page, ofRun(REF, { tab: "server" })))).toEqual(NOTHING);
      expect(await asking(page, () => page.advance(15_000))).toEqual({ ...NOTHING, summary: 3, runs: 1 });
    });

    test("a history on its way for the covered tab is given up, and asked for on the way back", async () => {
      const { slow, release } = later();
      const page = telling({ history: (keys, _rangeS, count) => (count === 1 ? slow : reply(200, { t: [7], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) })) });
      await page.open();
      await goTo(page, ofCard(0));
      expect(page.state.signals[1].aborted).toBe(true);
      release(reply(200, { t: [1], stepS: 6, series: [] }));
      await settle();
      expect(page.chartOf("gpus.power").inputs).toEqual([]);
      expect(await asking(page, () => goTo(page, place()))).toEqual({ ...NOTHING, history: 1 });
      expect(page.chartOf("gpus.power").inputs.at(-1).t).toEqual([7]);
    });

    test("a card's detail that closes gives up the events on their way, and the events themselves are asked for at once", async () => {
      const { slow, release } = later();
      const page = telling({ events: (rangeS, count) => (count === 1 ? slow : eventsReply(rangeS)) });
      await page.open();
      const timers = page.state.timers.size;
      expect(await asking(page, () => goTo(page, ofCard(0)))).toEqual({ ...NOTHING, events: 1 });
      await goTo(page, place());
      expect(page.state.eventSignals[0].aborted).toBe(true);
      release(eventsReply(900));
      await settle();
      // Neither drawn nor waited for to get old.
      expect([page.one("events").hidden, page.state.timers.size]).toEqual([true, timers]);
      expect(await asking(page, () => goTo(page, place(EVENTS)))).toEqual({ ...NOTHING, events: 1 });
      expect(page.one("events").hidden).toBe(false);
    });

    test("a card's events are given up for a run's detail too, but not for the events themselves", async () => {
      const page = telling({ events: () => new Promise(() => {}) });
      await page.open({ place: ofCard(0) });
      await goTo(page, ofRun(REF));
      expect(page.state.eventSignals[0].aborted).toBe(true);
      const other = telling({ events: () => new Promise(() => {}) });
      await other.open({ place: ofCard(0) });
      expect(await asking(other, () => goTo(other, place(EVENTS)))).toEqual(NOTHING);
      expect(other.state.eventSignals[0].aborted).toBe(false);
    });

    test("in a long range the runs are asked again as soon as somebody came", async () => {
      const nobody = reply(200, full({ holders: held() }));
      const page = telling({ summaries: [nobody, nobody, nobody, nobody, reply(200, full())], runs: [] });
      await page.open({ tab: "runs" });
      await page.click(page.rangeButton("30 days"));
      await goTo(page, ofCard(0, { tab: "runs", rangeS: 2_592_000 }));
      expect((await asking(page, () => page.advance(15_000))).runs).toBe(0);
      expect((await asking(page, () => page.advance(5000))).runs).toBe(1);
      expect((await asking(page, () => page.advance(60_000))).runs).toBe(0);
    });
  });

  describe("one run by its reference", () => {
    test("is not asked for while the runs' answer has it", async () => {
      const page = telling();
      await page.open({ place: ofRun(OTHER, { tab: "runs" }) });
      await page.advance(30_000);
      expect([title(page), page.state.askedOne]).toEqual(["SGLang · example-org/example-model", []]);
    });

    test("nor before the runs' answer is there", async () => {
      const { slow, release } = later();
      const page = telling({ runs: () => slow, run: (ref) => oneReply([old(ref)]) });
      await page.open({ place: ofRun(THIRD) });
      expect([message(page), page.state.askedOne]).toEqual(["Loading", []]);
      release(runsReply(900, BOTH));
      await settle();
      expect([title(page), page.state.askedOne, sections(page)]).toEqual(["Old engine · example-org/example-model", [THIRD], RUN_SECTIONS]);
    });

    test("one that ended is asked for once, one that goes on as often as the runs", async () => {
      const ended = telling({ run: (ref) => oneReply([old(ref)]) });
      await ended.open({ place: ofRun(THIRD) });
      await ended.advance(45_000);
      expect(ended.state.askedOne).toEqual([THIRD]);
      const going = telling({ run: (ref) => oneReply([run("c:far", { ref })]) });
      await going.open({ place: ofRun(THIRD) });
      await going.advance(10_000);
      expect(going.state.askedOne).toHaveLength(1);
      await going.advance(5000);
      expect(going.state.askedOne).toHaveLength(2);
      // Behind a closed detail nothing is asked for.
      await goTo(going, place());
      await going.advance(30_000);
      expect(going.state.askedOne).toHaveLength(2);
    });

    test("is asked for when a page is seen again that was hidden as the runs came, and only once", async () => {
      const { slow, release } = later();
      const page = telling({ runs: () => slow, run: (ref) => oneReply([old(ref)]) });
      // A range whose history is not due for a long time.
      await page.open({ place: ofRun(THIRD, { rangeS: 2_592_000 }) });
      page.state.hidden = true;
      release(runsReply(2_592_000, BOTH));
      await settle();
      expect([message(page), page.state.askedOne]).toEqual(["Loading", []]);
      page.state.hidden = false;
      expect((await asking(page, async () => {
        page.view.wake();
        await settle();
      })).one).toBe(1);
      expect([page.state.askedOne, message(page), sections(page)]).toEqual([[THIRD], "", RUN_SECTIONS]);
      await page.advance(30_000);
      expect(page.state.askedOne).toEqual([THIRD]);
    });

    test("two runs with one reference: the server says which is meant", async () => {
      const newer = over("c:three", { engine: "Newer", firstSeenS: NOW_S - 700 });
      const page = telling({ runs: [over("c:two"), newer], run: () => oneReply([newer], { unique: false }) });
      await page.open({ place: ofRun(OTHER) });
      expect([page.state.askedOne, title(page)]).toEqual([[OTHER], "Newer · example-org/example-model"]);
      expect(page.all("detail-line").map((el) => el.textContent)).toContain("Another run has the same address; this is the newer one.");
    });

    test("that word holds when a later answer for the runs has only the other one", async () => {
      const newer = over("c:three", { engine: "Newer", firstSeenS: NOW_S - 700 });
      const page = telling({
        runs: (rangeS, count) => runsReply(rangeS, count === 1 ? [over("c:two"), newer] : [over("c:two")]),
        run: () => oneReply([newer], { unique: false }),
      });
      await page.open({ place: ofRun(OTHER) });
      await page.advance(15_000);
      expect([page.state.askedRuns.length, page.state.askedOne, title(page)]).toEqual([2, [OTHER], "Newer · example-org/example-model"]);
    });

    describe("an answer that a newer one for the runs has overtaken", () => {
      const NOT_FOUND = "No run with this address was found; not every run record could be read.";
      const nothingFound = () => oneReply([], { records: { incomplete: true } });
      // Only the second answer for the runs has the run.
      const comesAndGoes = (rangeS, count) => runsReply(rangeS, count === 2 ? [...BOTH, over("c:third", { ref: THIRD, engine: "Third" })] : BOTH);
      const leaveItsRange = async (page) => {
        await goTo(page, ofRun(THIRD, { rangeS: 3600 }));
        await settle();
      };

      test("is not used again: the run is asked for anew once the runs lack it", async () => {
        const page = telling({ runs: comesAndGoes, run: (ref, count) => (count === 1 ? nothingFound() : oneReply([old(ref)])) });
        await page.open({ place: ofRun(THIRD) });
        expect(message(page)).toBe(NOT_FOUND);
        await page.advance(15_000);
        expect([title(page), message(page), page.state.askedOne]).toEqual(["Third · example-org/example-model", "", [THIRD]]);
        await leaveItsRange(page);
        expect([title(page), message(page), page.state.askedOne]).toEqual(["Old engine · example-org/example-model", "", [THIRD, THIRD]]);
      });

      test("nor when it comes only after them", async () => {
        const { slow, release } = later();
        const page = telling({ runs: comesAndGoes, run: (ref, count) => (count === 1 ? slow : oneReply([old(ref)])) });
        await page.open({ place: ofRun(THIRD) });
        await page.advance(15_000);
        release(nothingFound());
        await settle();
        expect([title(page), message(page), page.state.askedOne]).toEqual(["Third · example-org/example-model", "", [THIRD]]);
        await leaveItsRange(page);
        expect([title(page), message(page), page.state.askedOne]).toEqual(["Old engine · example-org/example-model", "", [THIRD, THIRD]]);
      });

      describe("while it is still on its way", () => {
        // The first request for the run alone is slow, and the runs have had it meanwhile.
        const overtaken = async (again = (ref) => oneReply([old(ref)])) => {
          const { slow, release } = later();
          const page = telling({ runs: comesAndGoes, run: (ref, count) => (count === 1 ? slow : again(ref)) });
          await page.open({ place: ofRun(THIRD) });
          await page.advance(15_000);
          expect([title(page), message(page), page.state.askedOne]).toEqual(["Third · example-org/example-model", "", [THIRD]]);
          const answered = async (body) => {
            release(body);
            await settle();
          };
          return { page, answered };
        };

        test("and comes without the run when the runs lack it again: the run is asked for anew", async () => {
          const second = later();
          const { page, answered } = await overtaken(() => second.slow);
          await leaveItsRange(page);
          expect([message(page), page.state.askedOne]).toEqual(["Loading", [THIRD]]);
          await answered(oneReply([]));
          expect([message(page), page.state.askedOne]).toEqual(["Loading", [THIRD, THIRD]]);
          second.release(oneReply([old(THIRD)]));
          await settle();
          expect([title(page), message(page), page.state.askedOne]).toEqual(["Old engine · example-org/example-model", "", [THIRD, THIRD]]);
        });

        test("the new answer counts, also when it has no run either", async () => {
          const { page, answered } = await overtaken(() => oneReply([]));
          await leaveItsRange(page);
          await answered(oneReply([]));
          await settle();
          await page.advance(30_000);
          expect([message(page), page.state.askedOne]).toEqual(["No run with this address is kept here. Runs are kept for up to 30 days after their end.", [THIRD, THIRD]]);
        });

        test("and says that two runs have the reference: it decides which is meant", async () => {
          const { page, answered } = await overtaken();
          await answered(oneReply([over("c:newer", { ref: THIRD, engine: "Newer" })], { unique: false }));
          expect(title(page)).toBe("Newer · example-org/example-model");
          await leaveItsRange(page);
          expect([title(page), message(page), page.state.askedOne]).toEqual(["Newer · example-org/example-model", "", [THIRD]]);
          expect(page.all("detail-line").map((el) => el.textContent)).toContain("Another run has the same address; this is the newer one.");
        });

        test("and has the run, seen or known from its record alone: it is used", async () => {
          const record = { label: "16-02", kind: "measured", final: true, valid: true, why: [], marks: [], axis: null, value: null, reference: false, numbers: [] };
          const missed = { id: "r:c:5d1c0e7a9b24", ref: THIRD, startedAtS: NOW_S - 89_000, endedAtS: NOW_S - 87_000, container: "5d1c0e7a9b24", record };
          for (const [body, name] of [[oneReply([old(THIRD)]), "Old engine · example-org/example-model"], [oneReply([], { recorded: [missed] }), "16-02"]]) {
            const { page, answered } = await overtaken();
            await leaveItsRange(page);
            await answered(body);
            expect([title(page), message(page), page.state.askedOne]).toEqual([name, "", [THIRD]]);
          }
        });
      });
    });

    test("not kept, and not readable for now, are two things", async () => {
      const page = telling();
      await page.open({ place: ofRun(THIRD) });
      expect([message(page), sections(page)]).toEqual(["No run with this address is kept here. Runs are kept for up to 30 days after their end.", []]);
      const failing = telling({ run: (ref, count) => (count === 1 ? reply(503, {}) : oneReply([old(ref)])) });
      await failing.open({ place: ofRun(THIRD) });
      expect(message(failing)).toBe("This run could not be read. Trying again.");
      await failing.advance(10_000);
      expect(failing.state.askedOne).toHaveLength(1);
      await failing.advance(5000);
      expect([failing.state.askedOne.length, message(failing), sections(failing)]).toEqual([2, "", RUN_SECTIONS]);
    });

    test("a page or a server that cannot be asked: the detail says so, not that the run is not kept", async () => {
      const CANNOT = "The runs of the chosen range do not tell which run has this address, and this page cannot ask the server for one run alone.";
      const without = telling({ run: null });
      await without.open({ place: ofRun(THIRD) });
      expect([message(without), without.state.askedOne]).toEqual([CANNOT, []]);
      const older = telling({ run: () => reply(404, {}) });
      await older.open({ place: ofRun(THIRD) });
      expect(message(older)).toBe(CANNOT);
      await goTo(older, place());
      await goTo(older, ofRun(FOURTH));
      await older.advance(20_000);
      expect([message(older), older.state.askedOne]).toEqual([CANNOT, [THIRD]]);
    });

    test("a refusal ends the Monitor", async () => {
      const page = telling({ run: () => reply(403, {}) });
      await page.open({ place: ofRun(THIRD) });
      expect(page.root.textContent).toBe("The Monitor is not available for this sign-in.");
    });

    test("a late answer for an address that was left is never shown", async () => {
      const { slow, release } = later();
      const page = telling({ run: (ref) => (ref === THIRD ? slow : oneReply([old(ref)])) });
      await page.open({ place: ofRun(THIRD) });
      await goTo(page, ofRun(FOURTH));
      expect(page.state.oneSignals[0].aborted).toBe(true);
      release(oneReply([over("c:late", { ref: THIRD, engine: "Late" })]));
      await settle();
      expect([title(page), page.state.askedOne]).toEqual(["Old engine · example-org/example-model", [THIRD, FOURTH]]);
      // Nor one for a detail that is closed.
      const closed = later();
      const other = telling({ run: () => closed.slow });
      await other.open({ place: ofRun(THIRD) });
      await goTo(other, place());
      expect(other.state.oneSignals[0].aborted).toBe(true);
      closed.release(oneReply([old(THIRD)]));
      await settle();
      expect(isOpen(other)).toBe(false);
    });

    test("the reference of a record gives way to that of its run, without another entry", async () => {
      const page = telling({ run: () => oneReply([old(FOURTH)]) });
      await page.open({ place: ofRun(THIRD, { tab: "runs" }) });
      expect(page.state.places).toEqual([[ofRun(FOURTH, { tab: "runs" }), false]]);
      expect(sections(page)).toEqual(RUN_SECTIONS);
      await page.advance(30_000);
      expect([page.state.places.length, page.state.askedOne]).toEqual([1, [THIRD]]);
    });
  });

  describe("figures over time", () => {
    const OLD_SERVER = "Charts over a run's own time are not here yet: the server answers history only up to now.";
    // The span of OTHER, in whole minutes, and the beginning of REF.
    const [FROM_S, TO_S, GOING_FROM_S] = [NOW_S - 840, NOW_S - 540, NOW_S - 480];
    const FIGURES = ["util", "mem", "power", "temp"];
    const keysOf = (index) => FIGURES.map((figure) => `gpu.${index}.${figure}`);
    const spanBody = (keys, fromS, toS, overrides = {}) => ({
      t: [fromS, fromS + 60], stepS: 60, fromS, toS,
      series: keys.map((key) => ({ key, avg: [10, 20], min: [5, 15], max: [15, 25], figures: { avg: 15, max: 25, coveredS: toS - fromS } })),
      ...overrides,
    });
    const spanReply = (...args) => reply(200, spanBody(...args));
    const withSpans = (options = {}) => {
      const page = telling({ spans: (keys, fromS, toS) => spanReply(keys, fromS, toS), ...options });
      // The figures are asked for behind the runs.
      const open = async (...args) => {
        await page.open(...args);
        await settle();
      };
      return { ...page, open };
    };
    const places = (page) => page.all("detail-chart");
    const drawnIn = (page) => page.state.charts.filter(({ el }) => page.one("detail").contains(el));
    const notes = (page) => places(page).map((el) => el.find("host-monitor-chart-note")[0]).map((el) => (el.hidden ? "" : el.textContent));
    const saysOnly = (page) => section(page, "time").find("host-monitor-detail-empty").filter(visible).map((el) => el.textContent);
    // What each chart says of an older answer.
    const staleIn = (page) => places(page).map((el) => el.find("host-monitor-detail-note")[0]).map((el) => (el.hidden ? "" : el.textContent));
    const OF_CARD = [run("c:one"), over("c:two", { cards: [1] })];
    const never = () => new Promise(() => {});

    test("a run that ended: one request for each chart, and never another one", async () => {
      const page = withSpans();
      await page.open({ place: ofRun(OTHER) });
      expect(page.state.askedSpans).toEqual(keysOf(0).map((key) => [[key], FROM_S, TO_S]));
      expect(sections(page)).toEqual(RUN_SECTIONS);
      expect(places(page).map((el) => [el.dataset.chart, el.find("host-monitor-panel-title")[0].textContent])).toEqual([
        ["busy", "GPU busy"], ["mem", "GPU memory"], ["power", "Power"], ["temp", "Temperature"],
      ]);
      expect([notes(page), saysOnly(page)]).toEqual([["", "", "", ""], []]);
      expect(drawnIn(page).map(({ inputs }) => inputs.at(-1).t)).toEqual(range(4, () => [FROM_S, FROM_S + 60]));
      expect(drawnIn(page).map(({ inputs }) => inputs.at(-1).series.map(({ key }) => key))).toEqual(keysOf(0).map((key) => [key]));
      await page.advance(600_000);
      expect([page.state.askedSpans.length, drawnIn(page).length]).toEqual([4, 4]);
    });

    test("a run that goes on: again when its pace says so and not before, in the same charts", async () => {
      const page = withSpans();
      await page.open({ place: ofRun(REF) });
      expect(page.state.askedSpans.map(([, fromS]) => fromS)).toEqual(range(4, () => GOING_FROM_S));
      const [before, charts] = [places(page), drawnIn(page)];
      await page.advance(55_000);
      expect(page.state.askedSpans.length).toBe(4);
      const drawn = charts[0].inputs.length;
      await page.advance(5000);
      expect(page.state.askedSpans.length).toBe(8);
      expect(charts[0].inputs.length).toBeGreaterThan(drawn);
      await page.advance(55_000);
      expect(page.state.askedSpans.length).toBe(8);
      await page.advance(5000);
      expect(page.state.askedSpans.length).toBe(12);
      expect([places(page), drawnIn(page)]).toEqual([before, charts]);
      expect(charts.some(({ destroyed }) => destroyed)).toBe(false);
    });

    test("a run that ends while it is shown is asked for once more", async () => {
      const ended = run("c:one", { lastSeenS: NOW_S + 5, endedAtS: NOW_S + 10 });
      const page = withSpans({ runs: (rangeS, count) => runsReply(rangeS, [count === 1 ? BOTH[0] : ended]) });
      await page.open({ place: ofRun(REF) });
      expect(page.state.askedSpans.length).toBe(4);
      await page.advance(15_000);
      expect(page.state.askedSpans.slice(4)).toEqual(keysOf(0).map((key) => [[key], GOING_FROM_S, NOW_S + 60]));
      await page.advance(300_000);
      expect(page.state.askedSpans.length).toBe(8);
    });

    test("a request that failed says so and is tried again at the same pace", async () => {
      const page = withSpans({ spans: (keys, fromS, toS, count) => (count <= 4 ? reply(500, {}) : spanReply(keys, fromS, toS)) });
      await page.open({ place: ofRun(OTHER) });
      expect(notes(page)).toEqual(range(4, () => "The history of that time could not be read. Trying again."));
      expect(drawnIn(page)).toEqual([]);
      await page.advance(55_000);
      expect(page.state.askedSpans.length).toBe(4);
      await page.advance(5000);
      expect([page.state.askedSpans.length, notes(page), drawnIn(page).length]).toEqual([8, ["", "", "", ""], 4]);
      await page.advance(300_000);
      expect(page.state.askedSpans.length).toBe(8);
    });

    test("after a failure the older answer stays drawn and says until when it reaches, also while the next request is on its way", async () => {
      const { slow, release } = later();
      const spans = (keys, fromS, toS, count) => {
        if (count > 8) return slow.then(() => spanReply(keys, fromS, toS));
        return count > 4 ? reply(503, { error: "history_unreadable" }) : spanReply(keys, fromS, toS);
      };
      const page = withSpans({ spans });
      await page.open({ place: ofRun(REF) });
      const charts = drawnIn(page);
      expect(staleIn(page)).toEqual(["", "", "", ""]);
      await page.advance(60_000);
      const FAILED = /^The newest figures could not be read\. Trying again\. These reach until \d\d:\d\d:\d\d\.$/;
      expect([page.state.askedSpans.length, notes(page), drawnIn(page)]).toEqual([8, ["", "", "", ""], charts]);
      const said = staleIn(page);
      expect(said.length).toBe(4);
      for (const text of said) expect(text).toMatch(FAILED);
      await page.advance(60_000);
      expect([page.state.askedSpans.length, staleIn(page)]).toEqual([12, said]);
      release();
      await settle();
      expect([staleIn(page), drawnIn(page)]).toEqual([["", "", "", ""], charts]);
    });

    test("when the run ends, the answer from before says until when it reaches, until the one with its end is here", async () => {
      const { slow, release } = later();
      const ended = run("c:one", { lastSeenS: NOW_S + 5, endedAtS: NOW_S + 10 });
      const page = withSpans({
        runs: (rangeS, count) => runsReply(rangeS, [count === 1 ? BOTH[0] : ended]),
        spans: (keys, fromS, toS, count) => (count > 4 ? slow.then(() => spanReply(keys, fromS, toS)) : spanReply(keys, fromS, toS)),
      });
      await page.open({ place: ofRun(REF) });
      await page.advance(20_000);
      expect([page.state.askedSpans.length, drawnIn(page).length]).toEqual([8, 4]);
      for (const text of staleIn(page)) expect(text).toMatch(/^The newest figures are not here yet\. These reach until \d\d:\d\d:\d\d\.$/);
      release();
      await settle();
      expect([staleIn(page), drawnIn(page).length]).toEqual([["", "", "", ""], 4]);
    });

    test("a slow answer is not asked for twice, and its place says that it is on its way", async () => {
      const page = withSpans({ spans: () => new Promise(() => {}) });
      await page.open({ place: ofRun(REF) });
      await page.advance(180_000);
      expect([page.state.askedSpans.length, notes(page)]).toEqual([4, ["Loading", "Loading", "Loading", "Loading"]]);
    });

    test("without a way to ask, the details read as before", async () => {
      const page = withSpans({ spans: null, runs: [run("c:one"), over("c:two", { cards: [1] })] });
      await page.open({ place: ofRun(OTHER) });
      expect([saysOnly(page), places(page)]).toEqual([[OLD_SERVER], []]);
      await goTo(page, ofCard(1));
      expect(sections(page)).toEqual(CARD_SECTIONS);
    });

    test("nothing is asked for on a hidden page, after the detail closed or behind a closed Monitor", async () => {
      const page = withSpans();
      page.state.hidden = true;
      await page.open();
      page.state.hidden = false;
      page.view.wake();
      await settle();
      page.state.hidden = true;
      await goTo(page, ofRun(REF));
      await page.advance(120_000);
      expect(page.state.askedSpans).toEqual([]);
      page.state.hidden = false;
      page.view.wake();
      await settle();
      await settle();
      expect(page.state.askedSpans.length).toBe(4);
      const charts = drawnIn(page);
      expect(charts.length).toBe(4);
      await goTo(page, place());
      expect([charts.every(({ destroyed }) => destroyed), places(page)]).toEqual([true, []]);
      await page.advance(120_000);
      expect(page.state.askedSpans.length).toBe(4);

      await goTo(page, ofRun(REF));
      expect(page.state.askedSpans.length).toBe(8);
      page.view.close();
      expect(page.state.charts.every(({ destroyed }) => destroyed)).toBe(true);
      await page.advance(120_000);
      expect(page.state.askedSpans.length).toBe(8);
    });

    test("an answer for a detail that was left is dropped, whether it closed or another one opened", async () => {
      const { slow, release } = later();
      const page = withSpans({ spans: (keys, fromS, toS, count) => (count <= 8 ? slow : spanReply(keys, fromS, toS)) });
      await page.open({ place: ofRun(REF) });
      await goTo(page, place());
      expect(page.state.spanSignals.map(({ aborted }) => aborted)).toEqual(range(4, () => true));
      await goTo(page, ofRun(REF));
      await goTo(page, ofRun(OTHER));
      expect(page.state.spanSignals.map(({ aborted }) => aborted)).toEqual(range(12, (i) => i < 8));
      release(spanReply(keysOf(0), 60, 120));
      await settle();
      // Of the details' charts: those of Overview have been in view, too.
      const ofTabs = ({ el }) => page.all("panel").some((panel) => panel.contains(el));
      const times = () => page.state.charts.filter((chart) => !ofTabs(chart)).flatMap(({ inputs }) => inputs.map(({ t: [first] }) => first));
      expect(new Set(times())).toEqual(new Set([FROM_S]));
      // What was given up counts as never sent: it is asked for anew.
      await goTo(page, ofRun(REF));
      expect(page.state.askedSpans.length).toBe(16);
      expect(drawnIn(page).map(({ inputs }) => inputs.at(-1).t[0])).toEqual(range(4, () => GOING_FROM_S));
    });

    test("an older server that knows no spans: the sentence from before stands, and it is not asked again", async () => {
      const page = withSpans({ spans: (keys) => reply(200, { t: [7], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) }) });
      await page.open({ place: ofRun(REF) });
      expect([saysOnly(page), places(page), drawnIn(page)]).toEqual([[OLD_SERVER], [], []]);
      await page.advance(300_000);
      expect([page.state.askedSpans.length, saysOnly(page)]).toEqual([4, [OLD_SERVER]]);
    });

    test("that a server knows no spans is found out once for every detail, until the Monitor is opened anew", async () => {
      const page = withSpans({ runs: OF_CARD, spans: (keys) => reply(200, { t: [7], stepS: 6, series: keys.map((key) => ({ key, avg: [1] })) }) });
      await page.open({ place: ofRun(REF) });
      expect(page.state.askedSpans.length).toBe(4);
      await goTo(page, ofRun(OTHER));
      expect([page.state.askedSpans.length, saysOnly(page)]).toEqual([4, [OLD_SERVER]]);
      await goTo(page, ofCard(1));
      expect([page.state.askedSpans.length, saysOnly(page)]).toEqual([4, ["Its figures since then are not here yet: the server answers history only up to now."]]);
      page.view.close();
      await page.open({ place: ofRun(REF) });
      expect(page.state.askedSpans.length).toBe(8);
    });

    test("an answer that is overtaken between its arrival and its use is not used, and neither is a refusal", async () => {
      // However many steps the answer has gone by then, one of which is between the two.
      const overtaken = async (answer, passes) => {
        const { slow, release } = later();
        const page = withSpans({ runs: OF_CARD, spans: (_keys, _fromS, _toS, count) => (count === 1 ? slow : never()) });
        await page.open({ place: ofCard(1) });
        release(answer);
        for (let i = 0; i < passes; i += 1) await Promise.resolve();
        const before = page.root.textContent;
        // Out of the detail and into it again: the same request in another Map.
        page.view.goTo(place());
        page.view.goTo(ofCard(1));
        await settle();
        return { page, before };
      };
      const REFUSED = "The Monitor is not available for this sign-in.";
      for (const passes of range(20, (i) => i)) {
        const { page } = await overtaken(spanReply(keysOf(1), 60, 120), passes);
        expect([passes, page.state.askedSpans.length, notes(page)]).toEqual([passes, 2, ["Loading", "Loading", "Loading", "Loading"]]);
        const refusal = await overtaken(reply(403, {}), passes);
        // One that was used before the change has ended the Monitor rightly.
        expect([passes, refusal.page.root.textContent === REFUSED]).toEqual([passes, refusal.before === REFUSED]);
      }
    });

    test("a refusal ends the Monitor", async () => {
      const page = withSpans({ spans: () => reply(403, {}) });
      await page.open({ place: ofRun(OTHER) });
      expect(page.root.textContent).toBe("The Monitor is not available for this sign-in.");
      expect(page.state.charts.every(({ destroyed }) => destroyed)).toBe(true);
    });

    test("a cursor of their own: the charts of the tab behind keep theirs", async () => {
      const page = withSpans();
      await page.open();
      const behind = page.chartOf("gpus.power");
      const legendOf = (el) => el.find("host-monitor-legend")[0].textContent;
      const [drawn, legend] = [behind.inputs.length, legendOf(page.panel("gpus.power"))];
      await goTo(page, ofRun(OTHER));
      const [busy, memory] = drawnIn(page);
      expect(drawnIn(page).map(({ inputs }) => inputs.at(-1).syncKey)).toEqual(range(4, () => "host-monitor-detail"));

      const timeOf = (el) => el.find("host-monitor-detail-chart-time")[0].textContent;
      expect([legendOf(places(page)[0]), timeOf(places(page)[0])]).toEqual(["●GPU 020%15% to 25%", ""]);
      busy.onCursor(FROM_S, 0);
      expect(legendOf(places(page)[0])).toBe("●GPU 010%5% to 15%");
      expect(timeOf(places(page)[0])).toMatch(/^\d\d:\d\d to \d\d:\d\d$/);
      // Each chart is told by the library itself where the shared cursor is.
      expect(timeOf(places(page)[1])).toBe("");
      memory.onCursor(FROM_S, 0);
      expect(timeOf(places(page)[1])).not.toBe("");
      expect([behind.inputs.length, behind.highlights.filter(Boolean), legendOf(page.panel("gpus.power")), page.one("time").textContent]).toEqual([
        drawn, [], legend, "Values now",
      ]);
      busy.onCursor(null, null);
      expect(timeOf(places(page)[0])).toBe("");

      await goTo(page, place());
      await page.advance(5000);
      expect(behind.inputs.length).toBeGreaterThan(drawn);
      expect(new Set(behind.inputs.map(({ syncKey }) => syncKey))).toEqual(new Set(["host-monitor"]));
    });

    test("a limit has its name; one card's own only while that card is pointed at", async () => {
      const gpus = [card(0), card(1, { powerLimitW: 250 })];
      const page = withSpans({ summaries: [reply(200, full({ gpus }))], runs: [over("c:two", { cards: [0, 1] })] });
      await page.open({ place: ofRun(OTHER) });
      const named = () => places(page).map((el) => el.find("host-monitor-limit")[0]).map((el) => (el.hidden ? "" : el.textContent));
      const SHARED = ["Capacity 48 GiB, the limit set now", "Slows down at 90 °C, the limit set now"];
      expect(named()).toEqual(["", SHARED[0], "", SHARED[1]]);
      const [busy, , power] = drawnIn(page);
      expect(power.inputs.at(-1)).toMatchObject({ limits: [], highlight: null });
      const entry = places(page)[2].find("host-monitor-legend-entry")[1];
      entry.fire("mouseenter");
      expect(named()).toEqual(["", SHARED[0], "GPU 1: limit 250 W, the limit set now", SHARED[1]]);
      expect(power.inputs.at(-1)).toMatchObject({ limits: [{ value: 250, label: "" }], highlight: "gpu.1.power" });
      expect(busy.highlights).toEqual(["gpu.1.util"]);
      entry.fire("mouseleave");
      expect([named()[2], busy.highlights.at(-1)]).toEqual(["", null]);
    });

    test("a limit is neither named nor drawn for a card of the run that is gone", async () => {
      const page = withSpans({ summaries: [reply(200, full({ gpus: [card(0)] }))], runs: [over("c:two", { cards: [0, 1] })] });
      await page.open({ place: ofRun(OTHER) });
      const power = drawnIn(page)[2];
      const [first, gone] = places(page)[2].find("host-monitor-legend-entry");
      const told = () => {
        const limit = places(page)[2].find("host-monitor-limit")[0];
        return [limit.hidden ? "" : limit.textContent, power.inputs.at(-1).limits];
      };
      expect(told()).toEqual(["", []]);
      gone.fire("mouseenter");
      expect(told()).toEqual(["", []]);
      gone.fire("mouseleave");
      first.fire("mouseenter");
      expect(told()).toEqual(["GPU 0: limit 300 W, the limit set now", [{ value: 300, label: "" }]]);
      first.fire("mouseleave");
      expect(told()).toEqual(["", []]);
    });

    test("what is said of the section stands beside its one line when nothing was recorded", async () => {
      const nothing = (keys, fromS, toS) => spanReply(keys, fromS, toS, { series: keys.map((key) => ({ key, avg: [null, null], figures: null })) });
      const page = withSpans({ runs: [over("c:two", { cards: range(17, (i) => i) })], spans: nothing });
      await page.open({ place: ofRun(OTHER) });
      expect([saysOnly(page), places(page)]).toEqual([["Nothing was recorded in that time."], []]);
      expect(inSection(page, "time", "detail-note").filter(visible).map((el) => el.textContent)).toEqual(["1 of its 17 cards is not drawn: a chart has at most 16."]);
    });

    test("a holder that came and went between two answers for the runs: its card waits for the record of that release", async () => {
      const passing = holder({ id: "c:new", cards: [{ index: 1, memoryUsedBytes: 4 * GIB, processes: 1 }] });
      const summaries = [full(), full({ holders: held(holder(), passing) }), full()].map((body) => reply(200, body));
      const newest = run("c:new", { ref: THIRD, cards: [1], firstSeenS: NOW_S - 5, lastSeenS: NOW_S, endedAtS: NOW_S });
      const page = withSpans({ summaries, runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, OF_CARD) : runsReply(rangeS, [...OF_CARD, newest], { toS: NOW_S + 15 })) });
      await page.open({ place: ofCard(1) });
      expect(page.state.askedSpans).toEqual([[keysOf(1), NOW_S - 540, NOW_S + 60]]);
      await page.advance(5000);
      expect(sections(page)).toEqual(CARD_SECTIONS);
      await page.advance(5000);
      const WAITS = "Waiting for the record of its newest release.";
      expect([saysOnly(page), inSection(page, "release", "detail-empty")[0].textContent, places(page)]).toEqual([[WAITS], WAITS, []]);
      expect([page.state.askedRuns.length, page.state.askedSpans.length]).toEqual([1, 1]);
      await page.advance(5000);
      await settle();
      expect(page.state.askedSpans.slice(1)).toEqual([[keysOf(1), NOW_S, NOW_S + 60]]);
      expect([saysOnly(page), notes(page)]).toEqual([[], ["", "", "", ""]]);
    });

    test("a card that is held now has no such section and asks for nothing", async () => {
      const page = withSpans();
      await page.open({ place: ofCard(0) });
      await page.advance(60_000);
      expect([sections(page), page.state.askedSpans]).toEqual([CARD_SECTIONS, []]);
    });

    test("a card since its last release: one request for its four lines, with the figures of the whole time", async () => {
      const page = withSpans({ runs: [run("c:one"), over("c:two", { cards: [1] })] });
      await page.open({ place: ofCard(1) });
      expect(sections(page)).toEqual(["holders", "release", "time", "margins", "runs"]);
      expect(page.state.askedSpans).toEqual([[keysOf(1), NOW_S - 540, NOW_S + 60]]);
      const facts = inSection(page, "time", "detail-fact").map((el) => [el.dataset.fact, el.find("host-monitor-detail-text")[0].textContent]);
      expect(facts.map(([id]) => id)).toEqual(["busy", "mem", "power", "temp"]);
      expect(facts[0][1]).toBe("average 15%, peak 25%");
      expect(drawnIn(page).map(({ inputs }) => inputs.at(-1).series.map(({ key }) => key))).toEqual(keysOf(1).map((key) => [key]));
    });
  });

  describe("the way back", () => {
    test("the tab keeps its scroll place and its open list, and the pressed row gets the keyboard", async () => {
      const page = telling();
      await page.open({ tab: "runs" });
      const view = page.one("view");
      view.scrollTop = 240;
      await page.click(lead(page.one("earlier-run")));
      expect([isOpen(page), view.scrollTop, page.doc.activeElement === page.one("detail-title")]).toEqual([true, 0, true]);
      view.scrollTop = 50;
      await page.advance(15_000);
      await goTo(page, place({ tab: "runs" }));
      expect([isOpen(page), tabPanel(page, "runs").hidden, view.scrollTop, page.one("earlier").hidden]).toEqual([false, false, 240, false]);
      expect(page.doc.activeElement).toBe(lead(page.one("earlier-run")));
      expect(visible(page.one("controls"))).toBe(true);
    });

    test("without the row the chosen tab gets it", async () => {
      const page = telling({ runs: (rangeS, count) => runsReply(rangeS, count === 1 ? BOTH : [BOTH[0]]), run: () => oneReply([BOTH[1]]) });
      await page.open({ tab: "runs" });
      await page.click(lead(page.one("earlier-run")));
      await page.advance(15_000);
      await goTo(page, place({ tab: "runs" }));
      expect(page.doc.activeElement).toBe(tabButton(page, "runs"));
    });

    test("a detail that an address opened takes the keyboard, and leaves it to the chosen tab", async () => {
      const page = telling();
      const elsewhere = page.doc.createElement("textarea");
      elsewhere.focus();
      await page.open({ place: ofCard(0, { tab: "server" }) });
      expect(page.doc.activeElement).toBe(page.one("detail-title"));
      await goTo(page, place({ tab: "server" }));
      expect(page.doc.activeElement).toBe(tabButton(page, "server"));
      // Going back and forward takes it from nobody outside the Monitor.
      elsewhere.focus();
      await goTo(page, ofCard(0, { tab: "server" }));
      await goTo(page, place({ tab: "server" }));
      expect(page.doc.activeElement).toBe(elsewhere);
    });

    test("from detail to detail, one step back each time", async () => {
      const page = telling();
      await page.open();
      const [row] = page.all("overview-head");
      await page.click(row);
      page.one("view").scrollTop = 70;
      await page.click(page.one("detail-card"));
      expect([title(page), sections(page)]).toEqual(["GPU 0", CARD_SECTIONS]);
      await page.click(lead(inSection(page, "runs", "detail-row")[1]));
      expect(title(page)).toBe("SGLang · example-org/example-model");
      expect(page.state.places).toEqual([[ofRun(REF), true], [ofCard(0), true], [ofRun(OTHER), true]]);
      await goTo(page, ofCard(0));
      expect([title(page), focusOn(page)]).toEqual(["GPU 0", `runs c:two@${NOW_S - 800}`]);
      await goTo(page, ofRun(REF));
      expect([title(page), focusOn(page), page.one("view").scrollTop]).toEqual(["vLLM · example-org/example-model", "head card 0", 70]);
      await goTo(page, place());
      expect([isOpen(page), page.doc.activeElement === row, page.one("view").scrollTop]).toEqual([false, true, 0]);
      expect(page.state.places).toHaveLength(3);
    });

    test("forward again from a run to its card: the heading gets the keyboard from the link that is gone", async () => {
      const page = telling();
      await page.open();
      await page.click(page.all("overview-head")[0]);
      await page.click(page.one("detail-card"));
      await goTo(page, ofRun(REF));
      expect(focusOn(page)).toBe("head card 0");
      await goTo(page, ofCard(0));
      expect([title(page), page.doc.activeElement === page.one("detail-title")]).toEqual(["GPU 0", true]);
      // And the way back still knows the link.
      await goTo(page, ofRun(REF));
      expect(focusOn(page)).toBe("head card 0");
    });

    const isAt = (page) => [message(page), focusOn(page), page.one("view").scrollTop];
    const WAITING = ["Loading", "detail-title", 0];
    const RESTORED = ["", "head card 0", 70];

    describe("to the detail of a run that the runs' answer does not have", () => {
      // From that run, scrolled to 70, to its card. answers: those for the run alone after
      // the first one, in their order.
      const onItsCard = async (...answers) => {
        const page = telling({ run: (ref, count) => (count === 1 ? oneReply([old(ref)]) : answers[count - 2]) });
        await page.open({ place: ofRun(THIRD) });
        page.one("view").scrollTop = 70;
        await page.click(page.one("detail-card"));
        expect([title(page), page.one("view").scrollTop]).toEqual(["GPU 0", 0]);
        return page;
      };

      test("its scroll place and the pressed row are restored when the run is there, once", async () => {
        const { slow, release } = later();
        const page = await onItsCard(slow);
        await goTo(page, ofRun(THIRD));
        expect(isAt(page)).toEqual(WAITING);
        release(oneReply([old(THIRD)]));
        await settle();
        expect([title(page), ...isAt(page)]).toEqual(["Old engine · example-org/example-model", ...RESTORED]);
        page.one("view").scrollTop = 0;
        page.one("detail-title").focus();
        await page.advance(15_000);
        expect(isAt(page)).toEqual(["", "detail-title", 0]);
      });

      test("who has scrolled or moved the keyboard meanwhile stays there", async () => {
        const { slow, release } = later();
        const page = await onItsCard(slow);
        await goTo(page, ofRun(THIRD));
        page.one("view").scrollTop = 12;
        tabButton(page, "overview").focus();
        release(oneReply([old(THIRD)]));
        await settle();
        expect([sections(page), page.one("view").scrollTop]).toEqual([RUN_SECTIONS, 12]);
        expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      });

      test("also after forward and back again before the run was there", async () => {
        const { slow, release } = later();
        const page = await onItsCard(new Promise(() => {}), slow);
        await goTo(page, ofRun(THIRD));
        await goTo(page, ofCard(0));
        expect([title(page), focusOn(page)]).toEqual(["GPU 0", "detail-title"]);
        await goTo(page, ofRun(THIRD));
        expect(isAt(page)).toEqual(WAITING);
        release(oneReply([old(THIRD)]));
        await settle();
        expect(isAt(page)).toEqual(RESTORED);
      });
    });

    describe("an open detail whose run leaves the runs' answer", () => {
      // Scrolled to 70 and with the keyboard on a card of the run, which only the first answer
      // for the runs has. release: answers the request for that run alone.
      const leftAlone = async () => {
        const { slow, release } = later();
        const page = telling({
          runs: (rangeS, count) => runsReply(rangeS, count === 1 ? [...BOTH, over("c:third", { ref: THIRD })] : BOTH),
          run: () => slow,
        });
        await page.open({ place: ofRun(THIRD) });
        expect([sections(page), page.state.askedOne]).toEqual([RUN_SECTIONS, []]);
        page.one("view").scrollTop = 70;
        page.one("detail-card").focus();
        await page.advance(15_000);
        expect([page.state.askedOne, sections(page), ...isAt(page)]).toEqual([[THIRD], [], ...WAITING]);
        return { page, release };
      };

      test("gets its scroll place and its row back when the run is there again, once", async () => {
        const { page, release } = await leftAlone();
        release(oneReply([old(THIRD)]));
        await settle();
        expect([title(page), ...isAt(page)]).toEqual(["Old engine · example-org/example-model", ...RESTORED]);
        page.one("view").scrollTop = 0;
        page.one("detail-title").focus();
        await page.advance(15_000);
        expect(isAt(page)).toEqual(["", "detail-title", 0]);
      });

      test("who moved the keyboard out of it meanwhile stays there", async () => {
        const { page, release } = await leftAlone();
        tabButton(page, "overview").focus();
        release(oneReply([old(THIRD)]));
        await settle();
        expect([sections(page), page.one("view").scrollTop]).toEqual([RUN_SECTIONS, 70]);
        expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      });
    });

    test("Back asks the page, and the detail stays until it answers", async () => {
      const page = telling();
      await page.open();
      await page.click(page.all("overview-card")[0]);
      await page.click(page.one("detail-back"));
      expect([page.state.backs, isOpen(page), page.state.places.length]).toEqual([1, true, 1]);
    });

    test("Escape closes the innermost: an enlarged chart, the question, the menu, the detail, then the window", async () => {
      const page = telling();
      await page.open();
      const escape = () => page.one("view").fire("keydown", { key: "Escape" }).stopped;
      await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
      expect([escape(), page.one("view").dataset.enlarged, page.state.backs]).toEqual([true, "false", 0]);
      await page.click(cardsOf(page)[0]);
      await page.click(switchOf(page));
      expect(page.one("confirm").hidden).toBe(false);
      expect([escape(), page.one("confirm").hidden, page.state.backs]).toEqual([true, true, 0]);
      const more = menuButton(page, "more");
      await page.click(more);
      expect(more.getAttribute("aria-expanded")).toBe("true");
      expect([escape(), more.getAttribute("aria-expanded"), page.state.backs]).toEqual([true, "false", 0]);
      expect([escape(), page.state.backs, isOpen(page)]).toEqual([true, 1, true]);
      await goTo(page, place());
      expect([escape(), page.state.backs]).toEqual([false, 1]);
    });

    test("an enlarged chart ends when a detail opens over it", async () => {
      const page = telling();
      await page.open();
      const view = page.one("view");
      view.scrollTop = 90;
      await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
      await goTo(page, ofCard(1));
      expect([title(page), view.dataset.enlarged]).toEqual(["GPU 1", "false"]);
      await goTo(page, place());
      expect([page.one("overview-now").hidden, view.scrollTop]).toEqual([false, 90]);
    });
  });

  describe("beside the tab's content, where the Monitor is wide enough", () => {
    const [WIDE, NARROW] = [1100, 1099];
    const wide = (options) => telling({ width: WIDE, ...options });
    const resize = async (page, width) => {
      page.root.clientWidth = width;
      page.view.resize();
      await settle();
    };
    const isBeside = (page) => [page.one("view").dataset.beside, visible(page.one("detail")), visible(tabPanel(page, page.one("view").dataset.tab))];
    const BESIDE = ["true", true, true];
    const COVERED = ["false", true, false];
    // The way out that is shown.
    const wayOut = (page) => ["detail-back", "detail-close"].filter((name) => visible(page.one(name)));
    const escape = (page) => page.one("view").fire("keydown", { key: "Escape" }).stopped;
    const isMarked = (el) => el.getAttribute("aria-current") === "true";
    const enlarge = (page, series) => page.click(page.panel(series).find("host-monitor-enlarge")[0]);

    test("the tab stays in view with its controls and its scroll place, and its charts are resized once", async () => {
      const page = wide();
      await page.open();
      const chart = page.chartOf("gpus.power");
      const { resized } = chart;
      page.one("view").scrollTop = 240;
      await page.click(cardsOf(page)[0]);
      expect([title(page), ...isBeside(page)]).toEqual(["GPU 0", ...BESIDE]);
      expect([visible(page.one("controls")), page.one("view").scrollTop, chart.resized - resized]).toEqual([true, 240, 1]);
      expect([focusOn(page), tabButton(page, "overview").getAttribute("aria-selected")]).toEqual(["detail-title", "true"]);
      // The style sheet cannot know how high the view is.
      page.one("view").clientHeight = 700;
      page.view.resize();
      expect(page.one("view").style["--host-monitor-height"]).toBe("700px");
      await goTo(page, place());
      expect([isOpen(page), page.one("view").dataset.beside, page.one("view").scrollTop]).toEqual([false, "false", 240]);
    });

    test("one pixel less, or a width that is not known: the detail covers the content as before", async () => {
      for (const width of [NARROW, 0, undefined]) {
        const page = telling({ width });
        await page.open();
        await page.click(cardsOf(page)[0]);
        expect([width, ...isBeside(page), visible(page.one("controls")), wayOut(page)]).toEqual([width, ...COVERED, false, ["detail-back"]]);
      }
    });

    test("the tab goes on asking for what it shows, and the detail asks for its own beside it", async () => {
      const page = wide();
      await page.open();
      expect(await asking(page, () => page.click(cardsOf(page)[0]))).toEqual({ ...NOTHING, events: 1 });
      expect(await asking(page, () => page.advance(10_000))).toEqual({ ...NOTHING, summary: 2, history: 2 });
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1, history: 1, runs: 1, events: 1 });
      // Closed, the tab needs nothing that it does not have.
      expect(await asking(page, () => goTo(page, place()))).toEqual(NOTHING);
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1, history: 1 });
    });

    test("a history on its way for the tab is not given up", async () => {
      const { slow, release } = later();
      const page = wide({ history: () => slow });
      await page.open();
      await page.click(cardsOf(page)[0]);
      expect(page.state.signals[1].aborted).toBe(false);
      release(reply(200, { t: [7], stepS: 6, series: [] }));
      await settle();
      expect(page.chartOf("gpus.power").inputs.at(-1).t).toEqual([7]);
    });

    test("the tab's cursor, its pointer marks and its range work beside the detail", async () => {
      const page = wide({ place: { mode: "cards" } });
      await page.open();
      const chart = page.chartOf("gpus.power");
      chart.onCursor(START_MS / 1000, 2);
      await page.click(cardsOf(page)[0]);
      expect(page.one("view").dataset.cursor).toBe("true");
      chart.onCursor(null, null);
      expect(page.one("view").dataset.cursor).toBe("false");
      cardsOf(page)[1].fire("mouseenter");
      expect(chart.highlights.at(-1)).toBe("gpu.1.power");
      const made = await asking(page, () => page.click(page.rangeButton("1 h")));
      expect(made).toEqual({ ...NOTHING, history: 1, runs: 1, events: 1 });
      expect([title(page), ...isBeside(page)]).toEqual(["GPU 0", ...BESIDE]);
      expect(page.state.places.at(-1)).toEqual([ofCard(0, { rangeS: 3600, mode: "cards" }), false]);
    });

    test("another row pressed in the tab takes the place of the open one, also in the browser's history", async () => {
      const page = wide();
      await page.open();
      const [first, second] = page.all("overview-card");
      const [head] = page.all("overview-head");
      await page.click(first);
      expect([title(page), ...[first, second, head].map(isMarked)]).toEqual(["GPU 0", true, false, false]);
      const { resized } = page.chartOf("gpus.power");
      await page.click(second);
      expect([title(page), focusOn(page), wayOut(page)]).toEqual(["GPU 1", "detail-title", ["detail-close"]]);
      expect([first, second, head].map(isMarked)).toEqual([false, true, false]);
      await page.click(head);
      expect(page.state.places).toEqual([[ofCard(0), true], [ofCard(1), false], [ofRun(REF), false]]);
      expect([first, second, head].map(isMarked)).toEqual([false, false, true]);
      // The segment of the run that is open, the only one in the time of these charts.
      expect(page.lanes("run-segment").map((el) => [el.dataset.leads, isMarked(el)])).toEqual([[`run ${REF}`, true]]);
      expect(page.chartOf("gpus.power").resized).toBe(resized);
      await goTo(page, place());
      expect([isOpen(page), page.doc.activeElement === head, isMarked(head)]).toEqual([false, true, false]);
    });

    test("the row of the open detail pressed again leads to its beginning", async () => {
      const page = wide();
      await page.open();
      const [row] = page.all("overview-card");
      await page.click(row);
      page.one("detail").scrollTop = 80;
      row.focus();
      expect(await asking(page, () => page.click(row))).toEqual(NOTHING);
      expect([page.one("detail").scrollTop, focusOn(page), page.state.places.length]).toEqual([0, "detail-title", 1]);
    });

    test("a mark comes with a row that is drawn later, too", async () => {
      const page = wide();
      await page.open({ place: ofRun(OTHER, { tab: "runs" }) });
      const [row] = page.all("earlier-run");
      expect([lead(row).dataset.leads, isMarked(lead(row))]).toEqual([`run ${OTHER}`, true]);
    });

    test("\"Close\" while no other detail is behind this one, else \"Back\"", async () => {
      const page = wide();
      await page.open();
      const [row] = page.all("overview-head");
      await page.click(row);
      const close = page.one("detail-close");
      expect([wayOut(page), close.getAttribute("aria-label"), close.title]).toEqual([["detail-close"], "Close", "Close (Esc)"]);
      page.one("view").scrollTop = 240;
      page.one("detail").scrollTop = 70;
      await page.click(page.one("detail-card"));
      expect([title(page), wayOut(page), page.one("detail").scrollTop, page.state.places.at(-1)]).toEqual(["GPU 0", ["detail-back"], 0, [ofCard(0), true]]);
      await page.click(page.one("detail-back"));
      expect(page.state.lastBack).toEqual({ closes: false, keeps: true });
      await goTo(page, ofRun(REF));
      expect([wayOut(page), focusOn(page), page.one("detail").scrollTop, page.one("view").scrollTop]).toEqual([["detail-close"], "head card 0", 70, 240]);
      await page.click(close);
      expect([page.state.lastBack, page.state.backs]).toEqual([{ closes: true, keeps: true }, 2]);
      await goTo(page, place());
      expect([isOpen(page), page.doc.activeElement === row, page.one("view").scrollTop]).toEqual([false, true, 240]);
    });

    test("pressed in the tab while another detail is behind the open one: \"Back\" still leads to that", async () => {
      const page = wide();
      await page.open();
      await page.click(page.all("overview-head")[0]);
      await page.click(page.one("detail-card"));
      await page.click(page.all("overview-card")[1]);
      expect([title(page), wayOut(page), page.state.places.at(-1)]).toEqual(["GPU 1", ["detail-back"], [ofCard(1), false]]);
      await goTo(page, ofRun(REF));
      expect(wayOut(page)).toEqual(["detail-close"]);
    });

    test("Escape closes the innermost: an enlarged chart, then the detail, then the window", async () => {
      const page = wide();
      await page.open();
      await page.click(cardsOf(page)[0]);
      await enlarge(page, "gpus.power");
      expect([page.one("view").dataset.enlarged, ...isBeside(page)]).toEqual(["true", ...BESIDE]);
      expect([escape(page), page.one("view").dataset.enlarged, page.state.backs]).toEqual([true, "false", 0]);
      expect([escape(page), page.state.backs, page.state.lastBack]).toEqual([true, 1, { closes: true, keeps: true }]);
      // The keyboard is in the tab, on the button of the chart, and stays there.
      await goTo(page, place());
      expect([focusOn(page), escape(page), page.state.backs]).toEqual(["enlarge", false, 1]);
    });

    test("a detail that opens or closes beside an enlarged chart leaves it enlarged", async () => {
      const page = wide();
      await page.open();
      await enlarge(page, "gpus.power");
      await goTo(page, ofCard(1));
      expect([title(page), page.one("view").dataset.enlarged, ...isBeside(page)]).toEqual(["GPU 1", "true", ...BESIDE]);
      await goTo(page, place());
      expect([isOpen(page), page.one("view").dataset.enlarged]).toEqual([false, "true"]);
      // Under one that covers the tab it ends.
      await goTo(page, ofCard(1));
      await resize(page, NARROW);
      expect([page.one("view").dataset.enlarged, ...isBeside(page)]).toEqual(["false", ...COVERED]);
    });

    test("another tab: the detail stays beside it, and the page is told", async () => {
      const page = wide();
      await page.open();
      await page.click(page.all("overview-card")[0]);
      page.one("detail").scrollTop = 70;
      for (const id of ["runs", "server", "overview"]) {
        const made = await asking(page, () => page.click(tabButton(page, id)));
        expect([id, made.events, title(page), ...isBeside(page)]).toEqual([id, 0, "GPU 0", ...BESIDE]);
        expect([page.one("detail").scrollTop, page.state.places.at(-1)]).toEqual([70, [ofCard(0, { tab: id }), false]]);
        expect(page.doc.activeElement).toBe(tabButton(page, id));
      }
      expect(isMarked(cardsOf(page)[0])).toBe(true);
      // The chosen one again changes nothing.
      await page.click(tabButton(page, "overview"));
      expect([page.state.backs, isOpen(page), page.state.places.length]).toEqual([0, true, 4]);
      // The tab has changed since, so the row it was opened from is forgotten.
      page.one("detail-title").focus();
      await goTo(page, place());
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
    });

    test("a link out of a card's detail to the runs shows them beside it", async () => {
      const page = wide();
      await page.open();
      await page.click(page.all("overview-card")[0]);
      await page.click(inSection(page, "runs", "detail-link")[0]);
      expect([page.one("view").dataset.tab, title(page), ...isBeside(page)]).toEqual(["runs", "GPU 0", ...BESIDE]);
    });

    test("a figure of the toolbar shows its panel beside the detail, and the page is told that this one stays", async () => {
      const page = wide();
      await page.open();
      await page.click(page.all("overview-card")[0]);
      await page.open({ series: "gpus.temp" });
      expect([page.panel("gpus.temp").scrolledInto, ...isBeside(page)]).toEqual([1, ...BESIDE]);
      const told = [[ofCard(0, { figure: "temperature" }), false]];
      expect(page.state.places.slice(1)).toEqual(told);
      await page.open({ series: "host.cpu" });
      told.push([ofCard(0, { tab: "server", figure: "temperature" }), false]);
      expect([isOpen(page), page.state.places.slice(1)]).toEqual([true, told]);
    });

    test("an address opens it beside its tab; without a row to go back to, closing leaves the keyboard to the tab", async () => {
      const page = wide();
      await page.open({ place: ofCard(0) });
      expect([title(page), wayOut(page), ...isBeside(page)]).toEqual(["GPU 0", ["detail-close"], ...BESIDE]);
      expect(asked(page)).toEqual({ ...NOTHING, summary: 1, history: 1, runs: 1, events: 1 });
      await goTo(page, place());
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      // One that was pressed in the tab meanwhile is such a row.
      await goTo(page, ofCard(0));
      const row = cardsOf(page)[1];
      await page.click(row);
      await goTo(page, place());
      expect(page.doc.activeElement).toBe(row);
    });

    test("the window gets narrower and wider again: the detail stays open, the tab's requests stop and go on", async () => {
      const page = wide();
      await page.open();
      page.one("view").scrollTop = 240;
      await page.click(cardsOf(page)[0]);
      page.one("detail").scrollTop = 50;
      cardsOf(page)[0].focus();
      expect(await asking(page, () => resize(page, NARROW))).toEqual(NOTHING);
      expect([title(page), ...isBeside(page), page.one("view").scrollTop, wayOut(page)]).toEqual(["GPU 0", ...COVERED, 50, ["detail-back"]]);
      // What had the keyboard is hidden now.
      expect(page.doc.activeElement).toBe(tabButton(page, "overview"));
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1 });
      const { resized } = page.chartOf("gpus.power");
      expect(await asking(page, () => resize(page, WIDE))).toEqual({ ...NOTHING, history: 1 });
      expect([title(page), ...isBeside(page), wayOut(page)]).toEqual(["GPU 0", ...BESIDE, ["detail-close"]]);
      expect([page.one("view").scrollTop, page.one("detail").scrollTop]).toEqual([240, 50]);
      expect(page.chartOf("gpus.power").resized).toBeGreaterThan(resized);
      expect(await asking(page, () => page.advance(5000))).toEqual({ ...NOTHING, summary: 1, history: 1 });
      // A window that is not shown has no width, which says nothing of the room there is.
      await resize(page, 0);
      expect(isBeside(page)).toEqual(BESIDE);
      expect(page.state.places).toEqual([[ofCard(0), true]]);
      // The way back still has the row.
      page.one("detail-title").focus();
      await goTo(page, place());
      expect(page.doc.activeElement).toBe(cardsOf(page)[0]);
    });

    test("without a detail a change of the width asks for nothing and moves nothing", async () => {
      const page = wide();
      await page.open();
      page.one("view").scrollTop = 240;
      for (const width of [NARROW, WIDE]) {
        expect(await asking(page, () => resize(page, width))).toEqual(NOTHING);
        expect([page.one("view").scrollTop, visible(tabPanel(page, "overview"))]).toEqual([240, true]);
      }
    });

    test("a run that has left the runs' answer keeps the place in the panel, not in the tab", async () => {
      const { slow, release } = later();
      const page = wide({
        runs: (rangeS, count) => runsReply(rangeS, count === 1 ? [...BOTH, over("c:third", { ref: THIRD })] : BOTH),
        run: () => slow,
      });
      await page.open({ place: ofRun(THIRD) });
      page.one("view").scrollTop = 240;
      page.one("detail").scrollTop = 70;
      page.one("detail-card").focus();
      await page.advance(15_000);
      expect([message(page), page.one("detail").scrollTop, page.one("view").scrollTop]).toEqual(["Loading", 0, 240]);
      release(oneReply([old(THIRD)]));
      await settle();
      expect([page.one("detail").scrollTop, focusOn(page), page.one("view").scrollTop]).toEqual([70, "head card 0", 240]);
    });
  });

  describe("the ways in", () => {
    // The place that was told last, with whether an entry was added.
    const opened = (page) => page.state.places.at(-1);

    test("Overview: a run that goes on, the last one that ended, and a card", async () => {
      const page = telling();
      await page.open();
      const [row] = page.all("overview-head");
      expect(row.getAttribute("aria-label")).toEndWith(". Opens this run.");
      await page.click(row);
      expect(opened(page)).toEqual([ofRun(REF), true]);
      await goTo(page, place());
      await page.click(page.all("overview-card")[1]);
      expect([opened(page), title(page)]).toEqual([[ofCard(1), true], "GPU 1"]);
      const quiet = telling({ summaries: [reply(200, full({ holders: held() }))], runs: [over("c:two")] });
      await quiet.open();
      expect(quiet.one("overview-last").getAttribute("aria-label")).toEndWith(". Opens this run.");
      await quiet.click(quiet.one("overview-last"));
      expect(opened(quiet)).toEqual([ofRun(OTHER), true]);
    });

    test("Runs, the band: a press shows the run's row, and Details below names the run pressed last", async () => {
      const page = telling();
      await page.open({ tab: "runs" });
      const details = page.one("run-details");
      expect(visible(details)).toBe(false);
      const of = (engine) => page.all("run-segment").find((el) => el.title.includes(engine));
      await page.click(of("SGLang"));
      expect([isOpen(page), page.one("earlier").hidden, page.one("earlier-run").dataset.lit]).toEqual([false, false, "true"]);
      expect([visible(details), details.textContent]).toEqual([true, "Details of SGLang · example-model"]);
      // Neither the pointer nor the focus on the way there changes it.
      of("vLLM").fire("mouseenter");
      of("vLLM").focus();
      await page.advance(15_000);
      expect(details.textContent).toBe("Details of SGLang · example-model");
      await page.click(details);
      expect(opened(page)).toEqual([ofRun(OTHER, { tab: "runs" }), true]);
      await goTo(page, place({ tab: "runs" }));
      expect(page.doc.activeElement).toBe(details);
      await page.click(of("vLLM"));
      expect(details.textContent).toBe("Details of vLLM · example-model");
    });

    test("Runs, the band: the arrow keys on Details do not jump into the lanes", async () => {
      const page = telling();
      await page.open({ tab: "runs" });
      const [segment] = page.all("run-segment");
      await page.click(segment);
      const details = page.one("run-details");
      details.focus();
      let prevented = 0;
      for (const key of ["ArrowLeft", "ArrowRight", "ArrowUp", "ArrowDown", "Home", "End"]) {
        details.fire("keydown", { key, preventDefault: () => (prevented += 1) });
        expect([key, page.doc.activeElement === details]).toEqual([key, true]);
      }
      expect(prevented).toBe(0);
      // On a segment they go along the lane as before.
      segment.focus();
      segment.fire("keydown", { key: "End", preventDefault: () => (prevented += 1) });
      expect([prevented, page.doc.activeElement.classList.contains("host-monitor-run-segment")]).toEqual([1, true]);
    });

    test("Runs, an earlier run: its name has the row's stop of the Tab key", async () => {
      const page = telling();
      await page.open({ tab: "runs" });
      const row = page.one("earlier-run");
      const name = lead(row);
      expect([name.tagName, name.textContent, row.tabIndex]).toEqual(["button", "SGLang", -1]);
      name.focus();
      expect(row.dataset.lit).toBe("true");
      name.fire("blur", {}, false);
      expect(row.dataset.lit).toBe("false");
      await page.click(name);
      expect(opened(page)).toEqual([ofRun(OTHER, { tab: "runs" }), true]);
    });

    test("Runs, more earlier runs: the keyboard goes on at the name of the first new one", async () => {
      const many = range(12, (i) => over(`c:${i}`, { ref: String(i).padStart(12, "0"), endedAtS: NOW_S - 100 - i }));
      const page = telling({ runs: many });
      await page.open({ tab: "runs" });
      page.one("more-runs").focus();
      await page.click(page.one("more-runs"));
      expect(page.doc.activeElement).toBe(lead(page.all("earlier-run")[10]));
    });

    test("Runs, earlier runs: a name keeps the keyboard when a new run comes on top and the list grows", async () => {
      const many = range(12, (i) => over(`c:${i}`, { ref: String(i).padStart(12, "0"), firstSeenS: NOW_S - 800 + i * 20, endedAtS: NOW_S - 790 + i * 20 }));
      const page = telling({ runs: (rangeS, count) => runsReply(rangeS, count === 1 ? many.slice(0, 10) : many) });
      await page.open({ tab: "runs" });
      // The oldest, at the end of the ten that are shown.
      const name = lead(page.all("earlier-run")[9]);
      name.focus();
      await page.advance(15_000);
      const rows = page.all("earlier-run");
      expect([rows.length, lead(rows[11]) === name, page.doc.activeElement === name]).toEqual([12, true, true]);
      expect(rows.map((row) => row.dataset.lit === "true").indexOf(true)).toBe(11);
      // Each row has one stop for the Tab key, which is its name.
      expect(rows.map((row) => [row.tabIndex, row.find("host-monitor-lead").length])).toEqual(rows.map(() => [-1, 1]));
      expect(rows.some((row) => lead(row).tabIndex === -1)).toBe(false);
      // Left again, it is a row like the others.
      name.fire("blur", {}, false);
      menuButton(page, "all-ranges").focus();
      await page.advance(15_000);
      expect(page.all("earlier-run")).toHaveLength(10);
    });

    test("Runs, earlier runs: a name gets the keyboard back when its row moves", async () => {
      const [first, second] = [over("c:a", { ref: REF }), over("c:b", { endedAtS: NOW_S - 600 })];
      const page = telling({ runs: (rangeS, count) => runsReply(rangeS, count === 1 ? [first, second] : [first, { ...second, endedAtS: NOW_S - 100 }]) });
      await page.open({ tab: "runs" });
      const row = page.all("earlier-run")[1];
      const name = lead(row);
      name.focus();
      // As in a browser: an element that is moved loses the keyboard.
      row.remove = function () {
        if (this.contains(page.doc.activeElement)) page.doc.activeElement = null;
        FakeElement.prototype.remove.call(this);
      };
      await page.advance(15_000);
      expect([page.all("earlier-run")[0] === row, page.doc.activeElement === name]).toEqual([true, true]);
    });

    // Long runs with a steady part, of two configurations.
    const trial = (i, ref, value) => {
      const endedAtS = NOW_S - 60 - (4 - i) * 1200;
      const firstSeenS = endedAtS - 780;
      return over(`c:${i}`, {
        ref, cards: [0, 1], settings: [{ name: "max-num-seqs", value }], firstSeenS, lastSeenS: endedAtS - 5, endedAtS,
        steady: {
          fromS: firstSeenS + 180, toS: firstSeenS + 720, utilPercent: 90, powerW: 1000 + i, hottestC: 70,
          coveredS: 540, tokensOutPerS: null, tokensCoveredS: null, shared: false,
        },
      });
    };
    const trials = [trial(0, REF, "128"), trial(1, OTHER, "256"), trial(2, THIRD, "128"), trial(3, FOURTH, "256")];
    const compared = async (runs) => {
      const page = telling({ runs });
      await page.open({ tab: "runs" });
      await page.click(page.one("compare-toggle"));
      await page.click(page.all("compare-name")[0]);
      return page;
    };

    test("Runs, a compared run", async () => {
      const page = await compared(trials);
      await page.click(page.all("compared-open")[1]);
      expect(opened(page)).toEqual([ofRun(THIRD, { tab: "runs" }), true]);
      await goTo(page, place({ tab: "runs" }));
      // Its configuration is still the opened one.
      expect(page.doc.activeElement).toBe(page.all("compared-open")[1]);
    });

    test("Overview, the cards: a press opens the card's detail and leaves the choice for the charts as it is", async () => {
      const page = telling();
      await page.open();
      await page.pick("cards-menu", "GPU 0");
      expect([isOpen(page), opened(page)]).toEqual([false, [place({ mode: 0 }), false]]);
      const row = cardsOf(page)[1];
      await page.click(row);
      expect(opened(page)).toEqual([ofCard(1, { mode: 0 }), true]);
      await goTo(page, place({ mode: 0 }));
      expect([page.doc.activeElement === row, page.chosenIn("cards-menu")]).toEqual([true, "GPU 0"]);
    });

    test("Server: a holder's cards, and its name once the runs have one of it that goes on", async () => {
      const { slow, release } = later();
      const page = telling({ runs: () => slow });
      await page.open({ tab: "server" });
      const row = page.one("holder");
      const who = row.children.find((el) => el.dataset.part === "who");
      expect([who.textContent, lead(row)]).toEqual(["vLLM", undefined]);
      release(runsReply(900, BOTH));
      await settle();
      // The name is the stop of the Tab key, and the row is none.
      expect([who.textContent, lead(row).tagName, lead(row).tabIndex === -1, row.tabIndex]).toEqual(["vLLM", "button", false, -1]);
      await page.click(lead(row));
      expect(opened(page)).toEqual([ofRun(REF, { tab: "server" }), true]);
      await goTo(page, place({ tab: "server" }));
      expect(page.doc.activeElement).toBe(lead(row));
      await page.click(row.find("host-monitor-holder-open")[0]);
      expect(opened(page)).toEqual([ofCard(0, { tab: "server" }), true]);
      const gone = telling({ runs: [over("c:one")] });
      await gone.open({ tab: "server" });
      expect(lead(gone.one("holder"))).toBeUndefined();
    });

    test("a holder that left and came back does not lead to its earlier run", async () => {
      const again = [run("c:one", { ref: THIRD, firstSeenS: NOW_S - 3 }), over("c:one", { ref: REF, firstSeenS: NOW_S - 450 })];
      const ways = {
        "the table on Server": [{ tab: "server" }, (page) => page.one("holder"), { tab: "server" }],
        "a card's detail": [{ place: ofCard(0) }, (page) => inSection(page, "holders", "detail-row")[0], {}],
      };
      for (const [name, [where, rowOf, under]] of Object.entries(ways)) {
        const page = telling({
          summaries: [reply(200, full()), reply(200, full({ holders: held() })), reply(200, full())],
          runs: (rangeS, count) => runsReply(rangeS, count === 1 ? BOTH : again),
        });
        await page.open(where);
        expect([name, lead(rowOf(page))?.textContent]).toEqual([name, "vLLM"]);
        // Gone and back, both after the runs were asked for.
        await page.advance(10_000);
        expect([name, page.state.askedRuns.length, lead(rowOf(page))]).toEqual([name, 1, undefined]);
        await page.advance(5000);
        await page.click(lead(rowOf(page)));
        expect([name, opened(page)]).toEqual([name, [ofRun(THIRD, under), true]]);
      }
    });

    test("a server that sends no reference: its rows lead where they led", async () => {
      const bare = (runs) => runs.map((each) => ({ ...each, ref: undefined }));
      const page = telling({ runs: bare(BOTH) });
      await page.open();
      expect(page.one("overview-head").getAttribute("aria-label")).toEndWith(". Opens this run under Runs.");
      await page.click(page.one("overview-head"));
      expect([isOpen(page), page.state.places]).toEqual([false, [[place({ tab: "runs" }), false]]]);
      expect(page.doc.activeElement.classList.contains("host-monitor-run-segment")).toBe(true);
      await page.click(page.all("run-segment").find((el) => el.title.includes("SGLang")));
      const row = page.one("earlier-run");
      expect([visible(page.one("run-details")), row.dataset.lit, row.tabIndex, lead(row)]).toEqual([false, "true", 0, undefined]);
      await page.show("server");
      expect(lead(page.one("holder"))).toBeUndefined();
      // A card has its position, so its detail is there; a run in it is plain text.
      await goTo(page, ofCard(0, { tab: "server" }));
      expect(inSection(page, "runs", "detail-row").map((el) => [lead(el), el.children[0].textContent])).toEqual([[undefined, "vLLM"], [undefined, "SGLang"]]);
      const older = await compared(bare(trials));
      await older.click(older.all("compared-open")[1]);
      expect([isOpen(older), older.one("earlier").hidden]).toEqual([false, false]);
    });
  });

  describe("places", () => {
    test("what a person changes is told once, as no new entry; what the page asks for is not", async () => {
      const page = telling();
      await page.open();
      await page.click(tabButton(page, "runs"));
      await page.click(page.rangeButton("1 h"));
      await page.click(tabButton(page, "overview"));
      await page.pick("cards-menu", "GPU 1");
      await page.pick("figure-menu", "Busy");
      const told = [
        place({ tab: "runs" }), place({ tab: "runs", rangeS: 3600 }), place({ rangeS: 3600 }),
        place({ rangeS: 3600, mode: 1 }), place({ rangeS: 3600, mode: 1, figure: "busy" }),
      ];
      expect(page.state.places).toEqual(told.map((each) => [each, false]));
      // The same again is no other place.
      await page.click(tabButton(page, "overview"));
      await page.click(page.rangeButton("1 h"));
      await page.open({ series: "host.cpu" });
      await goTo(page, ofCard(0, { tab: "server" }));
      expect(page.state.places).toHaveLength(told.length);
    });

    test("a run without a reference on a card that is not chosen: two steps, told as one", async () => {
      const page = telling({ runs: [{ ...BOTH[0], ref: undefined }] });
      await page.open({ place: place({ mode: 1 }) });
      await page.click(page.one("overview-head"));
      expect(page.state.places).toEqual([[place({ tab: "runs" }), false]]);
    });

    test("another tab, the line on top and a section's link leave the detail; the chosen tab goes back", async () => {
      const page = telling();
      await page.open();
      await page.click(page.all("overview-card")[0]);
      await page.click(tabButton(page, "overview"));
      expect([page.state.backs, isOpen(page), page.state.places.length]).toEqual([1, true, 1]);
      await page.click(tabButton(page, "server"));
      expect([isOpen(page), page.state.places.at(-1), page.doc.activeElement === tabButton(page, "server")]).toEqual([false, [place({ tab: "server" }), false], true]);
      await goTo(page, ofCard(0, { tab: "server" }));
      await page.click(page.one("line-cards"));
      expect([isOpen(page), page.state.places.at(-1), page.doc.activeElement === page.one("overview-now")]).toEqual([false, [place(), false], true]);
      await goTo(page, ofCard(0, { tab: "server" }));
      await page.click(inSection(page, "runs", "detail-link")[0]);
      expect([isOpen(page), tabPanel(page, "runs").hidden, page.state.places.at(-1)]).toEqual([false, false, [place({ tab: "runs" }), false]]);
      // A toolbar figure, by the page's own call.
      await goTo(page, ofCard(0, { tab: "runs" }));
      page.view.focusSeries("host.cpu");
      expect([isOpen(page), page.state.places.at(-1)]).toEqual([false, [place({ tab: "server" }), false]]);
    });

    test("open() begins at the place: one request for its range and cards", async () => {
      const page = telling();
      await page.open({ place: place({ rangeS: 3600, mode: 1 }) });
      expect([page.state.asked, page.state.askedRuns]).toEqual([[[3600, ["gpu.1.power"]]], [3600]]);
      expect([page.one("view").dataset.tab, page.chosenIn("cards-menu"), page.chosenIn("all-ranges")]).toEqual(["overview", "GPU 1", "1 h"]);
      expect(page.state.places).toEqual([]);
      // Opened anew without one it is as always.
      page.view.close();
      await page.open();
      expect([page.one("view").dataset.tab, page.chosenIn("cards-menu"), isOpen(page)]).toEqual(["overview", "All together", false]);
    });

    test("a card that is not here gives way to all of them, and a tab that is not offered to Overview; the page is told", async () => {
      const page = harness({ summaries: [reply(200, full())] });
      await page.open({ place: place({ mode: 7 }) });
      expect([page.state.asked, page.chosenIn("cards-menu")]).toEqual([[[900, [TOTAL_POWER]]], "All together"]);
      const told = [[place(), false]];
      expect(page.state.places).toEqual(told);
      await goTo(page, place({ mode: 9 }));
      expect(page.chosenIn("cards-menu")).toBe("All together");
      told.push([place(), false]);
      expect(page.state.places).toEqual(told);
      await goTo(page, place({ tab: "runs" }));
      expect(page.one("view").dataset.tab).toBe("overview");
      told.push([place(), false]);
      expect(page.state.places).toEqual(told);
      // What can be taken as it is named is not told.
      await goTo(page, place({ mode: 1 }));
      expect(page.state.places).toEqual(told);
    });

    test("a card and a tab in one address that are both not here are told once", async () => {
      const page = harness({ summaries: [reply(200, answer())] });
      await page.open({ place: place({ tab: "runs", rangeS: 3600, mode: 7 }) });
      expect(page.state.places).toEqual([[place({ rangeS: 3600 }), false]]);
      await page.advance(15_000);
      expect(page.state.places).toHaveLength(1);
    });

    test("a toolbar figure of cards that are not here: their tab is shown, and the page is told of the figure", async () => {
      const page = harness({ summaries: [reply(200, answer({ provider: "none", gpus: [] }))] });
      await page.open({ tab: "server" });
      expect(page.state.places).toEqual([]);
      await page.open({ series: "gpus.temp" });
      expect([page.one("view").dataset.tab, page.state.places]).toEqual(["overview", [[place({ figure: "temperature" }), false]]]);
    });

    test("goTo() changes the range, the figure and the choice of cards at once, and asks for them once", async () => {
      const page = telling();
      await page.open();
      const made = await asking(page, () => goTo(page, place({ rangeS: 3600, mode: 0, figure: "all" })));
      expect([made, page.state.asked.at(-1)]).toEqual([{ ...NOTHING, history: 1, runs: 1 }, [3600, cardKeys(0)]]);
      expect(await asking(page, () => goTo(page, place({ rangeS: 3600, mode: 0, figure: "all" })))).toEqual(NOTHING);
      page.view.close();
      await goTo(page, place(EVENTS));
      expect(page.root.children).toEqual([]);
    });

    test("the tab under a detail stops being offered: the detail stays, over Overview", async () => {
      const page = telling({ runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, BOTH) : reply(404, {})) });
      await page.open({ place: ofCard(0, { tab: "runs" }) });
      await page.advance(15_000);
      expect([isOpen(page), title(page), page.one("view").dataset.tab, tabPanel(page, "overview").hidden]).toEqual([true, "GPU 0", "overview", true]);
      expect(page.state.places).toEqual([[ofCard(0), false]]);
      await goTo(page, place());
      expect([isOpen(page), tabPanel(page, "overview").hidden]).toEqual([false, false]);
    });
  });

  describe("the filters", () => {
    const [MODEL, OTHER_MODEL] = ["vLLM · example-org/example-model", "vLLM · example-org/other-model"];
    // One that goes on, on GPU 0, and one of another model that ended, on GPU 1.
    const PAIR = [run("c:one"), over("c:two", { engine: "vLLM", model: "example-org/other-model", cards: [1] })];
    // The time of the second one in whole minutes.
    const TIME = { fromS: NOW_S - 840, toS: NOW_S - 540 };
    const NOTHING_LEFT = "Nothing matches the filterClear all";
    const NONE_ENDED_LEFT = "No ended run matches the filterClear all";
    const spanReply = (keys, fromS, toS) => {
      const steps = range((toS - fromS) / 60, (i) => i);
      const figures = { avg: 3, max: 5, coveredS: toS - fromS };
      return reply(200, { fromS, toS, stepS: 60, t: steps.map((i) => fromS + i * 60), series: keys.map((key) => ({ key, avg: steps.map((i) => i + 1), figures })) });
    };
    const filtering = (options = {}) => telling({ runs: PAIR, spans: spanReply, ...options });
    const chips = (page) => (page.one("chips").hidden ? [] : page.all("chip-text").map((el) => el.textContent));
    const inMenu = (page) => page.one("filter-menu").find("host-monitor-menu-item").map((el) => [el.textContent, el.getAttribute("aria-checked")]);
    const only = (page) => page.all("only").map((el) => [el.textContent, el.getAttribute("aria-pressed")]);
    const clearIn = (page, name) => page.one(name).find("host-monitor-nothing-clear")[0];
    const faint = (page) => page.all("run-segment").map((el) => el.dataset.faint);
    const spanOf = (page, series) => page.chartOf(series).inputs.at(-1).span;

    describe("the menu and the chips", () => {
      test("the models of the range in their colours, the cards and, once one holds, the way out of all", async () => {
        const page = filtering();
        await page.open();
        const free = [["other-model", "false"], ["example-model", "false"], ["GPU 0", "false"], ["GPU 1", "false"]];
        expect([inMenu(page), page.chosenIn("filter-menu"), chips(page)]).toEqual([free, "Filter", []]);
        const samples = page.one("filter-menu").find("host-monitor-legend-sample").map((el) => el.style.color);
        expect(samples).toEqual(["var(--chart-gpu-0)", "var(--chart-gpu-1)"]);

        // Everything of a model is here already.
        expect(await asking(page, () => page.pick("filter-menu", "example-model"))).toEqual(NOTHING);
        expect(inMenu(page)).toEqual([free[0], ["example-model", "true"], free[2], free[3], ["Clear all", null]]);
        expect([page.chosenIn("filter-menu"), menuButton(page, "filter-menu").dataset.chosen, chips(page)]).toEqual(["Filter", "true", ["Model: example-model"]]);
        expect(page.state.places).toEqual([[place({ model: MODEL }), false]]);
        // The colours stay those of the whole range.
        expect(page.one("filter-menu").find("host-monitor-legend-sample").map((el) => el.style.color)).toEqual(samples);

        // Another one takes its place, and the chosen one pressed again is taken away.
        await page.pick("filter-menu", "other-model");
        await page.pick("filter-menu", "other-model");
        expect(page.state.places.slice(1)).toEqual([[place({ model: OTHER_MODEL }), false], [place(), false]]);
        expect([inMenu(page), chips(page), page.one("chips").hidden]).toEqual([free, [], true]);
      });

      test("the arrow keys go through it as it stands, also past a model that came later", async () => {
        const page = filtering();
        await page.open();
        menuButton(page, "filter-menu").focus();
        const press = (key) => {
          page.doc.activeElement.fire("keydown", { key });
          return page.doc.activeElement.textContent;
        };
        // The model of now is known with the first summary, the other one only with the runs.
        const order = ["other-model", "example-model", "GPU 0", "GPU 1"];
        expect([...order, order[0]].map(() => press("ArrowDown"))).toEqual([...order, order[0]]);
        expect([press("End"), press("Home")]).toEqual(["GPU 1", "other-model"]);
      });

      test("the card is the choice of cards that the other menus have", async () => {
        const page = filtering();
        await page.open();
        await page.pick("filter-menu", "GPU 1");
        expect([page.chosenIn("cards-menu"), chips(page), page.state.places.at(-1)]).toEqual(["GPU 1", ["GPU 1"], [place({ mode: 1 }), false]]);
        await page.pick("cards-menu", "GPU 0");
        expect([chips(page), inMenu(page).slice(2, 4)]).toEqual([["GPU 0"], [["GPU 0", "true"], ["GPU 1", "false"]]]);
        await page.pick("filter-menu", "GPU 0");
        expect([page.chosenIn("cards-menu"), chips(page)]).toEqual(["All together", []]);
        // All cards or each of them is no filter.
        await page.pick("cards-menu", "Each card");
        expect(chips(page)).toEqual([]);
      });

      test("a chip per filter, each taken away by its own button, which hands the keyboard on", async () => {
        const page = filtering();
        await page.open({ place: place({ mode: 0, model: MODEL, time: TIME }) });
        expect(chips(page).map((text) => text.replace(/\d\d:\d\d/g, "_"))).toEqual(["Model: example-model", "GPU 0", "_–_"]);
        expect([page.one("chips").getAttribute("aria-label"), page.all("chips-clear").length]).toEqual(["Filters", 1]);
        const removals = () => page.all("chip-remove");
        expect(removals().map((el) => el.getAttribute("aria-label"))).toEqual([
          `Remove the filter Model: ${MODEL}`, "Remove the filter GPU 0", `Remove the filter ${chips(page)[2]}`,
        ]);
        await page.click(removals()[0]);
        expect([chips(page).length, page.doc.activeElement === removals()[0], page.all("chips-clear").length]).toEqual([2, true, 1]);
        await page.click(removals()[0]);
        // One that holds alone needs no second way out.
        expect([chips(page).length, page.doc.activeElement === removals()[0], page.all("chips-clear").length]).toEqual([1, true, 0]);
        await page.click(removals()[0]);
        expect([chips(page), page.one("chips").hidden, page.doc.activeElement === menuButton(page, "filter-menu")]).toEqual([[], true, true]);
        expect(page.state.places).toEqual([[place({ mode: 0, time: TIME }), false], [place({ time: TIME }), false], [place(), false]]);
      });

      test("\"Clear all\" takes all of them away and is told as one place", async () => {
        const page = filtering();
        await page.open({ place: place({ mode: 0, model: MODEL, time: TIME }) });
        await page.click(page.one("chips-clear"));
        expect([chips(page), page.state.places, page.chosenIn("cards-menu")]).toEqual([[], [[place(), false]], "All together"]);
        expect(page.doc.activeElement).toBe(menuButton(page, "filter-menu"));
      });

      test("a detail in place of the tab has no chips, one beside it leaves them", async () => {
        const page = filtering({ width: 1400 });
        await page.open({ place: place({ model: MODEL }) });
        await page.click(page.all("overview-card")[0]);
        expect(chips(page)).toEqual(["Model: example-model"]);
        const narrow = filtering();
        await narrow.open({ place: ofCard(0, { model: MODEL }) });
        expect(narrow.one("chips").hidden).toBe(true);
        await goTo(narrow, place({ model: MODEL }));
        expect(chips(narrow)).toEqual(["Model: example-model"]);
      });
    });

    describe("a model", () => {
      test("narrows the lanes and the lists; the others stay as outlines, in the colours they had", async () => {
        const page = filtering();
        await page.open({ tab: "runs" });
        const colours = () => page.all("run-segment").map((el) => el.style.color);
        const before = colours();
        expect(faint(page)).toEqual(["false", "false"]);
        await page.pick("filter-menu", "example-model");
        expect([faint(page), colours(), page.one("runs-message").hidden]).toEqual([["false", "true"], before, true]);
        expect(page.all("run-segment")[1].title).toEndWith(" Not of the chosen model.");
        // The only one that ended is of the other model.
        expect([page.one("runs-toggle-text").textContent, page.one("earlier-none").textContent]).toEqual(["Run history (0)", NONE_ENDED_LEFT]);
        await page.pick("filter-menu", "other-model");
        expect([faint(page), page.one("runs-toggle-text").textContent]).toEqual([["true", "false"], "Run history (1)"]);
      });

      test("does not narrow the charts of the cards, the server's and the energy, which say so meanwhile", async () => {
        const page = filtering();
        await page.open();
        const { series } = page.chartOf("gpus.power").inputs.at(-1);
        const said = () => ["overtime-note", "server-note", "energy-narrowed"].map((name) => (page.one(name).hidden ? "" : page.one(name).textContent));
        expect(said()).toEqual(["", "", ""]);
        await page.pick("filter-menu", "example-model");
        expect(said()).toEqual([
          "Not narrowed by the model: a card's figures cannot be told apart by model.",
          "Not narrowed by the model: these are the figures of the whole server.",
          "Not narrowed by the model: a card's energy cannot be told apart by model.",
        ]);
        expect(page.chartOf("gpus.power").inputs.at(-1).series).toEqual(series);
        await page.pick("filter-menu", "example-model");
        expect(said()).toEqual(["", "", ""]);
      });

      test("one that the range does not have keeps its chip and explains the empty page", async () => {
        const gone = "vLLM · example-org/<b>gone";
        const page = filtering();
        await page.open({ place: place({ tab: "runs", model: gone }) });
        expect(chips(page)).toEqual(["Model: <b>gone"]);
        expect(page.all("chip-remove")[0].getAttribute("aria-label")).toBe(`Remove the filter Model: ${gone}`);
        // The outlines say that the cards were not free.
        expect([page.one("runs-message").textContent, page.one("run-lanes").hidden, faint(page)]).toEqual([NOTHING_LEFT, false, ["true", "true"]]);
        await page.click(clearIn(page, "runs-message"));
        expect([chips(page), page.one("runs-message").hidden, faint(page)]).toEqual([[], true, ["false", "false"]]);
        expect([page.state.places, page.doc.activeElement === menuButton(page, "filter-menu")]).toEqual([[[place({ tab: "runs" }), false]], true]);
      });

      test("leaves what is of now as it is", async () => {
        const page = filtering();
        await page.open();
        const now = () => ["overview-head-name", "overview-card", "line-cards", "overview-look"].map((name) => page.all(name).map(textOf));
        const before = now();
        await page.pick("filter-menu", "other-model");
        await page.pick("filter-menu", "GPU 1");
        expect(now()).toEqual(before);
      });
    });

    describe("a time", () => {
      test("the history is asked for between its two moments, once; the charts have it as their axis", async () => {
        const page = filtering();
        await page.open();
        await goTo(page, place({ time: TIME }));
        expect(page.state.askedSpans).toEqual([[[TOTAL_POWER], TIME.fromS, TIME.toS]]);
        expect([spanOf(page, "gpus.power"), page.chartOf("gpus.power").inputs.at(-1).t.length]).toEqual([[TIME.fromS, TIME.toS], 5]);
        // The last step stands in the legend with its moment, and the header has the value of now.
        expect(page.panel("gpus.power").find("host-monitor-legend-value").map((el) => el.textContent)).toEqual(["5 W"]);
        expect(page.one("time").textContent).toMatch(/^\d\d:\d\d to \d\d:\d\d$/);
        expect(page.panel("gpus.power").find("host-monitor-panel-value")[0].textContent).toMatch(/^now [^A-Z]/);
        // It is over, so nothing of it changes; the rest goes on by the range.
        const { history, runs, summary } = await asking(page, () => page.advance(60_000));
        expect([history, runs > 0, summary > 0, page.state.askedSpans.length]).toEqual([0, true, true, 1]);
        // Another figure has other lines.
        await page.pick("figure-menu", "Busy");
        expect(page.state.askedSpans.at(-1)).toEqual([["gpus.util"], TIME.fromS, TIME.toS]);
      });

      test("one that is not over yet is asked for again every minute", async () => {
        const page = filtering();
        await page.open({ place: place({ time: { fromS: NOW_S - 600, toS: NOW_S + 600 } }) });
        expect(page.state.askedSpans.length).toBe(1);
        await page.advance(50_000);
        expect(page.state.askedSpans.length).toBe(1);
        await page.advance(15_000);
        expect(page.state.askedSpans.length).toBe(2);
      });

      test("no range reads as the shown one; a range takes the time away, and so does its chip", async () => {
        const page = filtering();
        await page.open({ place: place({ time: TIME }) });
        const shown = () => [page.all("range").filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.textContent), page.chosenIn("all-ranges")];
        expect([shown(), page.all("range")[0].tabIndex]).toEqual([[[], "Range"], 0]);
        await page.click(page.all("chip-remove")[0]);
        expect([shown(), page.state.asked.at(-1), spanOf(page, "gpus.power")]).toEqual([[["15 min"], "15 min"], [900, [TOTAL_POWER]], undefined]);
        // Also the range that it was chosen in.
        await goTo(page, place({ time: TIME }));
        await page.click(page.rangeButton("15 min"));
        expect([shown(), chips(page), page.state.places.at(-1)]).toEqual([[["15 min"], "15 min"], [], [place(), false]]);
      });

      test("the lanes and the lists have what lies in it", async () => {
        const page = filtering();
        await page.open({ place: place({ tab: "runs", time: TIME }) });
        expect(page.all("run-segment").map((el) => el.title.includes("other-model"))).toEqual([true]);
        expect(page.one("runs-toggle-text").textContent).toBe("Run history (1)");
        const quiet = filtering({ runs: [PAIR[0]] });
        await quiet.open({ place: place({ tab: "runs", time: TIME }) });
        expect([quiet.one("runs-message").textContent, quiet.one("run-lanes").hidden]).toEqual([NOTHING_LEFT, true]);
      });

      test("the events of the range are cut to it", async () => {
        const happenings = [{ id: "began", kind: "run-began", atS: NOW_S - 450, run: PAIR[0] }];
        const page = filtering({ events: (rangeS) => reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, concerns: [], happenings, truncated: false, unknown: [] }) });
        await page.open({ place: place({ detail: { kind: "events" } }) });
        const told = () => [page.one("events-toggle-text").textContent, page.one("events-message").hidden ? "" : page.one("events-message").textContent];
        expect(told()).toEqual(["Event history (1)", ""]);
        await goTo(page, place({ detail: { kind: "events" }, time: TIME }));
        expect(told()).toEqual(["Event history (0)", NOTHING_LEFT]);
        await page.click(clearIn(page, "events-message"));
        expect(told()).toEqual(["Event history (1)", ""]);
      });

      test("a chart without anything in it says that nothing matches", async () => {
        const page = filtering({ spans: (keys, fromS, toS) => reply(200, { fromS, toS, stepS: 60, t: [], series: [] }) });
        await page.open({ place: place({ time: TIME }) });
        const note = page.panel("gpus.power").find("host-monitor-chart-note")[0];
        expect([note.hidden, note.textContent, page.chartOf("gpus.power").inputs.at(-1).t]).toEqual([false, NOTHING_LEFT, [TIME.fromS, TIME.toS]]);
        await page.click(note.find("host-monitor-nothing-clear")[0]);
        expect([note.hidden, page.state.places]).toEqual([true, [[place(), false]]]);
      });

      test("a server that answers no history between two moments shows its range again, and offers no time", async () => {
        const page = filtering({ spans: (keys) => reply(200, { t: [NOW_S - 6, NOW_S], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) }) });
        await page.open({ place: place({ time: TIME }) });
        expect([chips(page), page.state.places, page.state.asked]).toEqual([[], [[place(), false]], [[900, [TOTAL_POWER]]]]);
        await goTo(page, ofRun(OTHER));
        expect(only(page)).toEqual([["Only this model", "false"]]);
        // Nor does a page that cannot ask for it.
        const older = filtering({ spans: null });
        await older.open({ place: place({ time: TIME }) });
        expect([chips(older), older.state.places, older.state.asked]).toEqual([[], [[place(), false]], [[900, [TOTAL_POWER]]]]);
      });
    });

    describe("from a detail", () => {
      test("a run: its model and its time, pressed and pressed again", async () => {
        const page = filtering();
        await page.open({ place: ofRun(OTHER, { tab: "runs" }) });
        expect(only(page)).toEqual([["Only this model", "false"], ["Only this time", "false"]]);
        const press = (at) => page.click(page.all("only")[at]);
        await press(0);
        await press(1);
        expect(only(page)).toEqual([["Only this model", "true"], ["Only this time", "true"]]);
        expect(page.state.places.at(-1)).toEqual([ofRun(OTHER, { tab: "runs", model: OTHER_MODEL, time: TIME }), false]);
        // It is the same detail, in the same words.
        expect(title(page)).toBe(OTHER_MODEL);
        await press(1);
        await press(0);
        expect([only(page).map(([, on]) => on), page.state.places.at(-1)]).toEqual([["false", "false"], [ofRun(OTHER, { tab: "runs" }), false]]);
      });

      test("one that goes on has its time up to the last full minute, and reads as chosen afterwards too", async () => {
        const page = filtering();
        await page.open({ place: ofRun(REF) });
        await page.click(page.all("only")[1]);
        expect(page.state.places.at(-1)).toEqual([ofRun(REF, { time: { fromS: NOW_S - 480, toS: NOW_S } }), false]);
        await page.advance(120_000);
        expect(only(page)[1]).toEqual(["Only this time", "true"]);
      });

      test("a program has no model to choose, and a card has itself", async () => {
        const script = run("p:one", { engine: null, model: null, program: "train.py" });
        const page = filtering({ runs: [script] });
        await page.open({ place: ofRun(REF) });
        expect(only(page).map(([text]) => text)).toEqual(["Only this time"]);
        await goTo(page, ofCard(1));
        expect(only(page)).toEqual([["Only this card", "false"]]);
        await page.click(page.one("only"));
        expect([only(page), page.state.places.at(-1), page.chosenIn("cards-menu")]).toEqual([[["Only this card", "true"]], [ofCard(1, { mode: 1 }), false], "GPU 1"]);
        await page.click(page.one("only"));
        expect([only(page), page.state.places.at(-1)]).toEqual([[["Only this card", "false"]], [ofCard(1), false]]);
        // What the Monitor reads has nothing to choose.
        await goTo(page, place({ detail: { kind: "events" } }));
        expect([only(page), page.one("detail-only").hidden]).toEqual([[], true]);
      });
    });

    describe("chosen by dragging", () => {
      const MOUSE = { pointerType: "mouse", button: 0 };
      // Six hundred pixels for the fifteen minutes, twenty behind the edge of the frame.
      const onChart = async (options) => {
        const page = filtering(options);
        await page.open();
        page.chartOf("gpus.power").axis = { left: 100, width: 600, fromS: NOW_S - 900, toS: NOW_S };
        const frame = page.panel("gpus.power").find("host-monitor-chart-frame")[0];
        frame.rect = { left: 80 };
        const bands = () => frame.find("host-monitor-chosen-time").map((el) => [el.style.left, el.style.width]);
        const listens = () => ["pointermove", "pointerup", "pointercancel", "keydown"].reduce((sum, type) => sum + (page.listening.get(type)?.size ?? 0), 0);
        const down = (clientX, more = {}) => frame.fire("pointerdown", { ...MOUSE, clientX, ...more });
        return { page, bands, listens, down };
      };

      test("a band follows the pointer, and the whole minutes around it are the time", async () => {
        const { page, bands, listens, down } = await onChart();
        down(400);
        expect([bands(), listens()]).toEqual([[], 4]);
        page.hear("pointermove", { clientX: 260 });
        expect(bands()).toEqual([["180px", "140px"]]);
        // Out of the plot it ends at the plot's edge.
        page.hear("pointermove", { clientX: 20 });
        expect(bands()).toEqual([["20px", "300px"]]);
        page.hear("pointermove", { clientX: 200 });
        page.hear("pointerup", { clientX: 200 });
        await settle();
        const time = { fromS: NOW_S - 780, toS: NOW_S - 420 };
        expect([bands(), listens(), page.state.places]).toEqual([[], 0, [[place({ time }), false]]]);
        expect(page.state.askedSpans).toEqual([[[TOTAL_POWER], time.fromS, time.toS]]);
        // The click that the browser sends behind it is none, the next one is.
        expect([page.hear("click"), page.hear("click")]).toEqual([false, true]);
      });

      test("less than eight pixels is a press, and Escape gives the drag up without closing anything", async () => {
        const { page, bands, listens, down } = await onChart();
        down(200);
        page.hear("pointermove", { clientX: 207 });
        page.hear("pointerup", { clientX: 207 });
        expect([bands(), listens(), page.hear("click"), page.state.places]).toEqual([[], 0, true, []]);
        down(200);
        // Before there is a band the key is for whatever is open.
        expect(page.hear("keydown", { key: "Escape" })).toBe(true);
        page.hear("pointermove", { clientX: 400 });
        expect(page.hear("keydown", { key: "Escape" })).toBe(false);
        expect(bands()).toEqual([]);
        page.hear("pointermove", { clientX: 500 });
        page.hear("pointerup", { clientX: 500 });
        expect([bands(), listens(), page.hear("click"), page.state.places]).toEqual([[], 0, false, []]);
      });

      test("only with the mouse, its first button, no other key, over the plot, and where a time can be asked for", async () => {
        const { page, listens, down } = await onChart();
        for (const [clientX, more] of [[200, { pointerType: "touch" }], [200, { button: 2 }], [200, { shiftKey: true }], [200, { ctrlKey: true }], [90, {}], [710, {}]]) {
          down(clientX, more);
          expect([clientX, more, listens()]).toEqual([clientX, more, 0]);
        }
        down(200);
        page.view.close();
        expect(listens()).toBe(0);
        const older = await onChart({ spans: null });
        older.down(200);
        expect(older.listens()).toBe(0);
      });

      test("over the lanes too, where a drag that begins on a segment does not open it", async () => {
        const page = filtering();
        await page.open({ tab: "runs" });
        page.one("run-plot").rect = { left: 0 };
        page.one("run-over").rect = { left: 64, width: 900 };
        page.all("run-segment")[0].fire("pointerdown", { ...MOUSE, clientX: 64 });
        page.hear("pointermove", { clientX: 264 });
        expect(page.one("run-plot").find("host-monitor-chosen-time")).toHaveLength(1);
        page.hear("pointerup", { clientX: 264 });
        await settle();
        const time = { fromS: NOW_S - 900, toS: NOW_S - 660 };
        expect([page.state.places, isOpen(page), page.hear("click")]).toEqual([[[place({ tab: "runs", time }), false]], false, false]);
        // The lanes are of that time now, and so is a drag over them.
        page.one("run-plot").fire("pointerdown", { ...MOUSE, clientX: 514 });
        page.hear("pointermove", { clientX: 964 });
        page.hear("pointerup", { clientX: 964 });
        await settle();
        expect(page.state.places.at(-1)).toEqual([place({ tab: "runs", time: { fromS: NOW_S - 780, toS: NOW_S - 660 } }), false]);
      });
    });
  });

  describe("what the Monitor reads", () => {
    const TITLE = "Data sources";
    const READS = place({ detail: { kind: "reads" } });
    const SECTIONS = ["reader", "driver", "engines", "files", "pauses", "not-counted"];
    const KINDS = [
      ["cards", "driver"], ["card-list", "driver"], ["processes", "files"], ["engines", "engine"], ["records", "files"], ["server", "files"],
      ["flows", "files"], ["volumes", "files"], ["groups", "files"], ["health", "files"], ["pause-file", "files"],
    ];
    const pausedAs = (overrides = {}) => ({ switchSinceMs: null, fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "absent", stillOpen: [], ...overrides });
    const counts = (kind, times) => ({
      times, failures: 0, totalMs: kind === "cards" ? null : 7200, longestMs: kind === "cards" ? null : 40, files: kind === "processes" ? 11 : null,
    });
    // times: how often each was read since an hour ago.
    const readsBody = (overrides = {}, times = 720) => ({
      atMs: START_MS, sinceMs: START_MS - 3_600_000, example: false, quietState: "off", paused: pausedAs(),
      reads: KINDS.map(([kind, of]) => ({
        kind, of, state: "reading", pausedBy: [], failingSinceMs: null, partly: false, everyMs: 5000, limitMs: 2000,
        lastAtMs: START_MS, open: 0, ...counts(kind, times),
      })),
      cardReader: { pid: 4711, startedAtMs: START_MS - 3_600_000, intervalMs: 5000, starts: 1 },
      pauses: [{ by: "switch", askedMs: START_MS - 600_000, stoppedMs: START_MS - 599_000, endedMs: START_MS - 500_000, endUnseen: false }],
      ...overrides,
    });
    // The whole minutes inside what was asked for, all of them counted.
    const windowBody = (fromS, toS) => {
      const [first, last] = [Math.ceil(fromS / 60) * 60, Math.floor(toS / 60) * 60];
      return {
        fromS: first, toS: last, stepS: 60, sampledS: last - first, reads: KINDS.map(([kind, of]) => ({ kind, of, ...counts(kind, 48) })),
        readerStarts: 0, pauses: [], pausesCut: false,
      };
    };
    // The same from a server that counts the other parts of DeckTerm too.
    const OTHERS = ["toolbar", "process-list", "self-check", "own-tmux", "operators", "list-git"];
    const countingBody = (overrides = {}) => {
      const own = readsBody(overrides);
      return {
        ...own, operatorAlerts: false, ...overrides,
        reads: [...own.reads, ...OTHERS.map((kind) => ({ ...own.reads[5], kind, of: "deckterm", everyMs: kind === "self-check" ? 60_000 : null }))],
      };
    };
    const readsReply = (...args) => reply(200, readsBody(...args));
    const windowReply = (fromS, toS) => reply(200, windowBody(fromS, toS));
    const never = () => new Promise(() => {});
    // Whether the server says that the cards' reader has ended and none of their reads is open.
    const [ENDED, RUNS] = [{ cardsStopped: true }, { cardsStopped: false }];
    const told = (overrides = {}) => reply(200, full({ paused: pausedAs(RUNS), ...overrides }));
    // The switch is on, or the host pauses: nothing is known of the cards.
    const resting = (causes) => reply(200, paused({ holders: null, watch: { atMs: START_MS, concerns: [] }, paused: pausedAs({ ...ENDED, ...causes }) }));
    const withReads = (options = {}) => {
      const page = telling({ summaries: [told()], reads: () => readsReply(), readsWindow: windowReply, ...options });
      // What was read during a run is asked for behind the runs.
      const open = async (...args) => {
        await page.open(...args);
        await settle();
      };
      return { ...page, open };
    };
    const linesOf = (page) => page.all("detail-line").map((el) => el.textContent);
    const rowsOf = (page, id) => inSection(page, id, "detail-row");
    const opened = (page) => page.state.places.at(-1);
    const escape = (page) => page.one("view").fire("keydown", { key: "Escape" }).stopped;

    describe("the place", () => {
      test("the words of the rules: its lines, the card reader, three tables, the pauses and what is not counted", async () => {
        const page = withReads();
        await page.open({ place: READS });
        const rules = readsDetail(readsBody());
        expect([isOpen(page), title(page), message(page), linesOf(page)]).toEqual([true, TITLE, "", rules.lines]);
        expect([sections(page), page.one("detail").dataset.kind]).toEqual([SECTIONS, "reads"]);
        expect(inSection(page, "reader", "detail-text").map((el) => el.textContent)).toEqual(rules.sections[0].parts[0].facts.map(({ text }) => text));
        for (const { id, heading, rows } of rules.sections.slice(1, 4)) {
          const [table] = inSection(page, id, "detail-rows-table");
          const [caption] = inSection(page, id, "detail-rows-caption");
          expect([id, table.tagName, table.children[0] === caption, caption.tagName, caption.textContent]).toEqual([id, "table", true, "caption", heading]);
          expect(table.getAttribute("aria-labelledby")).toBe(caption.id);
          const heads = inSection(page, id, "detail-column");
          expect(heads.map((el) => [el.tagName, el.textContent])).toEqual(READ_COLUMNS.map(([, header]) => ["th", header]));
          expect(rowsOf(page, id).map((row) => row.children.map((cell) => cell.textContent))).toEqual(rows.map((row) => READ_COLUMNS.map(([part]) => row[part])));
          // What a narrow sheet writes before each text.
          for (const row of rowsOf(page, id)) expect(row.children.map((cell) => cell.dataset.label)).toEqual(READ_COLUMNS.map(([, header]) => header));
        }
        for (const id of ["pauses", "not-counted"]) {
          const { parts } = rules.sections.find((each) => each.id === id);
          expect(inSection(page, id, "detail-note").map((el) => el.textContent)).toEqual(parts[0].notes);
        }
        expect(page.all("detail-link").filter(visible)).toEqual([]);
        expect([tabPanel(page, "overview").hidden, visible(page.one("controls"))]).toEqual([true, false]);
      });

      test("the other parts of DeckTerm: a fourth table with a line above its rows and one below, before the pauses", async () => {
        // An older server first, as when it is updated meanwhile.
        const page = withReads({ reads: (count) => (count === 1 ? readsReply() : reply(200, countingBody({ operatorAlerts: count === 2 }))) });
        await page.open({ place: READS });
        expect(sections(page)).toEqual(SECTIONS);
        await page.advance(15_000);
        const rules = readsDetail(countingBody({ operatorAlerts: true }));
        expect([linesOf(page), sections(page)]).toEqual([rules.lines, [...SECTIONS.slice(0, 4), "deckterm", ...SECTIONS.slice(4)]]);
        const { heading, intro, rows, parts } = rules.sections.find(({ id }) => id === "deckterm");
        expect(inSection(page, "deckterm", "detail-rows-caption").map((el) => el.textContent)).toEqual([heading]);
        expect(rowsOf(page, "deckterm").map((row) => row.children.map((cell) => cell.textContent))).toEqual(rows.map((row) => READ_COLUMNS.map(([part]) => row[part])));
        const notes = () => inSection(page, "deckterm", "detail-note").map((el) => el.textContent);
        expect(notes()).toEqual([intro, ...parts[0].notes]);
        const order = section(page, "deckterm").children.filter(visible).map((el) => el.className.replace("host-monitor-", ""));
        expect(order).toEqual(["detail-heading", "detail-note", "detail-rows-table", "detail-parts"]);
        const before = rowsOf(page, "deckterm");
        await page.advance(15_000);
        expect([rowsOf(page, "deckterm"), notes()]).toEqual([before, [intro, "Alerts for operator sessions are off."]]);
      });

      test("a kind without a row, and a row that comes later", async () => {
        const page = withReads({ reads: (count) => (count === 1 ? readsReply({ reads: [] }) : readsReply()) });
        await page.open({ place: READS });
        expect(SECTIONS.slice(1, 4).map((id) => [rowsOf(page, id).length, inSection(page, id, "detail-empty")[0].textContent])).toEqual([
          [0, "Not known"], [0, "Not known"], [0, "Not known"],
        ]);
        await page.advance(15_000);
        expect(SECTIONS.slice(1, 4).map((id) => rowsOf(page, id).length)).toEqual([2, 1, 8]);
      });

      test("before the first summary, before an answer, and after a failure", async () => {
        const silent = withReads({ summaries: [new Error("no answer")] });
        await silent.open({ place: READS });
        expect([title(silent), message(silent)]).toEqual([TITLE, "Loading"]);
        await silent.advance(10_000);
        expect([message(silent), silent.state.askedReads]).toEqual(["The server does not answer. Trying again.", 0]);

        const slow = withReads({ reads: never });
        await slow.open({ place: READS });
        expect([title(slow), message(slow), sections(slow)]).toEqual([TITLE, "Loading", []]);

        const page = withReads({ reads: (count) => (count === 2 ? readsReply() : reply(500, {})) });
        await page.open({ place: READS });
        expect([message(page), sections(page)]).toEqual(["The counts could not be read. Trying again.", []]);
        await page.advance(15_000);
        expect([message(page), sections(page)]).toEqual(["", SECTIONS]);
        // The older answer stays, and the first line says so.
        await page.advance(15_000);
        expect([linesOf(page), sections(page)]).toEqual([readsDetail(readsBody(), { failed: true }).lines, SECTIONS]);
      });

      test("a refusal ends the Monitor", async () => {
        const page = withReads({ reads: () => reply(403, {}) });
        await page.open({ place: READS });
        expect([page.root.textContent, page.state.timers.size]).toEqual(["The Monitor is not available for this sign-in.", 0]);
      });

      test("a refresh keeps the elements and changes their text", async () => {
        const page = withReads({ reads: (count) => readsReply({}, count === 1 ? 720 : 1440) });
        await page.open({ place: READS });
        const before = rowsOf(page, "files");
        const times = () => before[0].children.find((cell) => cell.dataset.part === "times").textContent;
        expect(times()).toBe("720 · 12 a minute");
        await page.advance(15_000);
        expect([rowsOf(page, "files"), times()]).toEqual([before, "1,440 · 24 a minute"]);
      });
    });

    describe("what is asked for", () => {
      test("at once and every 15 seconds while it is open and seen; hidden or closed, never", async () => {
        const page = withReads();
        await page.open();
        await page.advance(15_000);
        expect(page.state.askedReads).toBe(0);
        await goTo(page, READS);
        expect(page.state.askedReads).toBe(1);
        await page.advance(14_000);
        expect(page.state.askedReads).toBe(1);
        await page.advance(1000);
        expect(page.state.askedReads).toBe(2);
        await page.advance(15_000);
        expect(page.state.askedReads).toBe(3);

        page.state.hidden = true;
        await page.advance(60_000);
        expect(page.state.askedReads).toBe(3);
        page.state.hidden = false;
        page.view.wake();
        await settle();
        expect(page.state.askedReads).toBe(4);

        await goTo(page, place());
        await page.advance(60_000);
        expect(page.state.askedReads).toBe(4);
        await goTo(page, READS);
        expect(page.state.askedReads).toBe(5);
        page.view.close();
        await page.advance(60_000);
        expect([page.state.askedReads, page.state.timers.size]).toEqual([5, 0]);
      });

      test("also where the summaries come less often", async () => {
        const page = withReads({ summaries: [told({ intervalMs: 60_000 })] });
        await page.open({ place: READS });
        await page.advance(45_000);
        expect([page.state.askedReads, page.state.summaries]).toEqual([4, 1]);
      });

      test("nothing else than the summary", async () => {
        const page = withReads();
        await page.open({ tab: "server" });
        await goTo(page, place({ tab: "server", detail: { kind: "reads" } }));
        expect(await asking(page, () => page.advance(15_000))).toEqual({ ...NOTHING, summary: 3 });
        expect(page.state.askedWindows).toEqual([]);
      });

      test("a confirmed answer of the switch asks at once, and the 15 seconds begin anew", async () => {
        const BY_SWITCH = { switchSinceMs: START_MS };
        const pausing = {
          summaries: [told(), resting(BY_SWITCH)],
          quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
        };
        const inForce = { by: "switch", askedMs: START_MS, stoppedMs: START_MS, endedMs: null, endUnseen: false };
        const after = () => readsReply({ quietState: "on", paused: pausedAs(BY_SWITCH), pauses: [inForce] });
        const press = async (page) => {
          await page.click(switchOf(page));
          await page.click(page.one("confirm-pause"));
          await settle();
        };
        const PAUSED = /^Paused on this page since .*: nothing reads the cards\.$/;

        const page = withReads({ ...pausing, reads: (count) => (count === 1 ? readsReply() : after()) });
        await page.open({ place: READS });
        await page.advance(3000);
        expect([page.state.askedReads, linesOf(page)[0]]).toEqual([1, "Reading. Nothing is paused."]);
        await press(page);
        expect([page.state.quiet, page.state.askedReads]).toEqual([[true], 2]);
        expect(linesOf(page)[0]).toMatch(PAUSED);
        await page.advance(14_000);
        expect(page.state.askedReads).toBe(2);
        await page.advance(1000);
        expect(page.state.askedReads).toBe(3);

        // One that was on its way tells of the time before the switch.
        const { slow, release } = later();
        const early = withReads({ ...pausing, reads: (count) => (count === 1 ? slow : after()) });
        await early.open({ place: READS });
        await press(early);
        expect([early.state.askedReads, early.state.readsSignals[0].aborted]).toEqual([2, true]);
        release(readsReply());
        await settle();
        expect(linesOf(early)[0]).toMatch(PAUSED);

        // While the place is closed nothing is asked for.
        const closed = withReads(pausing);
        await closed.open();
        await press(closed);
        expect([closed.state.quiet, closed.state.askedReads]).toEqual([[true], 0]);
      });

      test("after any answer of the switch the words of before are gone, also when the next request fails", async () => {
        const BY_SWITCH = { switchSinceMs: START_MS };
        const before = () => readsReply({ quietState: "on", paused: pausedAs(BY_SWITCH) });
        const now = { quiet: false, quietState: "off", quietSinceMs: null };
        const FAILED = "The counts could not be read. Trying again.";
        for (const answered of [reply(200, now), reply(409, { error: "Reading is paused by the host.", ...now }), reply(500, {}), new Error("offline")]) {
          const { slow, release } = later();
          const page = withReads({
            summaries: [resting(BY_SWITCH)],
            quietReplies: [answered],
            reads: (count) => [before(), slow][count - 1] ?? reply(500, {}),
          });
          const press = async () => {
            await page.click(switchOf(page));
            await page.click(page.one("confirm-pause"));
            await settle();
          };
          await page.open({ place: READS });
          expect(linesOf(page)[0]).toMatch(/: nothing reads the cards\.$/);
          await press();
          expect([page.state.quiet, page.state.askedReads, message(page), linesOf(page), sections(page)]).toEqual([[false], 2, "Loading", [], []]);
          release(reply(500, {}));
          await settle();
          expect([message(page), linesOf(page), sections(page)]).toEqual([FAILED, [], []]);
        }

        // One that was on its way is given up after a refusal too.
        const { slow, release } = later();
        const early = withReads({
          summaries: [resting(BY_SWITCH)],
          quietReplies: [reply(409, { error: "Reading is paused by the host.", ...now })],
          reads: (count) => (count === 1 ? slow : reply(500, {})),
        });
        await early.open({ place: READS });
        await early.click(switchOf(early));
        await early.click(early.one("confirm-pause"));
        await settle();
        expect([early.state.askedReads, early.state.readsSignals[0].aborted]).toEqual([2, true]);
        release(before());
        await settle();
        expect([message(early), linesOf(early)]).toEqual([FAILED, []]);
      });

      test("a slow answer is not asked for twice", async () => {
        const page = withReads({ reads: never });
        await page.open({ place: READS });
        await page.advance(60_000);
        expect([page.state.askedReads, message(page)]).toEqual([1, "Loading"]);
      });

      test("an answer for a place that was left is dropped, however far it has come", async () => {
        const { slow, release } = later();
        const page = withReads({ reads: (count) => (count === 1 ? slow : readsReply({}, 1440)) });
        await page.open({ place: READS });
        await goTo(page, place());
        expect(page.state.readsSignals[0].aborted).toBe(true);
        release(readsReply());
        await settle();
        expect(isOpen(page)).toBe(false);
        await goTo(page, READS);
        expect(rowsOf(page, "files")[0].children.find((cell) => cell.dataset.part === "times").textContent).toBe("1,440 · 24 a minute");

        for (const passes of range(20, (i) => i)) {
          const { slow: first, release: answerFirst } = later();
          const again = withReads({ reads: (count) => (count === 1 ? first : never()) });
          await again.open({ place: READS });
          answerFirst(readsReply());
          for (let i = 0; i < passes; i += 1) await Promise.resolve();
          again.view.goTo(place());
          again.view.goTo(READS);
          await settle();
          expect([passes, again.state.askedReads, message(again), sections(again)]).toEqual([passes, 2, "Loading", []]);
        }
      });
    });

    describe("the ways in", () => {
      test("the menu \"More\" on top, on every tab and also for who may not pause; the way back gives it the keyboard", async () => {
        for (const mayQuiet of [true, false]) {
          const page = withReads({ summaries: [told({ mayQuiet })] });
          await page.open();
          const way = menuButton(page, "more");
          expect(page.one("more").find("host-monitor-menu-item").map((el) => el.textContent)).toEqual(["Data sources", ...(mayQuiet ? ["Pause GPU sampling"] : [])]);
          expect(readsEntry(page).title).toBe(describeAction("monitor-reads"));
          for (const tab of ["overview", "runs", "server"]) {
            await goTo(page, place({ tab }));
            expect([tab, visible(way)]).toEqual([tab, true]);
            await page.click(way);
            await page.click(readsEntry(page));
            expect([title(page), opened(page)]).toEqual([TITLE, [place({ tab, detail: { kind: "reads" } }), true]]);
            expect(page.doc.activeElement).toBe(page.one("detail-title"));
            await goTo(page, place({ tab }));
            expect([isOpen(page), page.doc.activeElement === way]).toEqual([false, true]);
          }
        }
      });

      test("pressed again while the place is open it leads to its beginning", async () => {
        const page = withReads();
        await page.open();
        await page.click(readsEntry(page));
        page.one("view").scrollTop = 200;
        await page.click(menuButton(page, "more"));
        await page.click(readsEntry(page));
        expect([page.one("view").scrollTop, focusOn(page), page.state.places.length, page.state.askedReads]).toEqual([0, "detail-title", 1, 1]);
      });

      test("it takes the place of the content at every width, and gives it back to the detail beside the tab", async () => {
        const page = withReads({ width: 1400 });
        await page.open();
        page.one("view").scrollTop = 240;
        await page.click(page.all("overview-card")[0]);
        page.one("detail").scrollTop = 70;
        await page.click(readsEntry(page));
        expect([title(page), page.one("view").dataset.beside, tabPanel(page, "overview").hidden]).toEqual([TITLE, "false", true]);
        expect([visible(page.one("detail-back")), page.one("view").scrollTop, opened(page)]).toEqual([true, 0, [READS, true]]);
        expect((await asking(page, () => page.advance(5000))).history).toBe(0);
        expect([escape(page), page.state.lastBack]).toEqual([true, { closes: false, keeps: false }]);
        await goTo(page, ofCard(0));
        expect([title(page), page.one("view").dataset.beside, tabPanel(page, "overview").hidden]).toEqual(["GPU 0", "true", false]);
        expect([page.one("view").scrollTop, page.one("detail").scrollTop, focusOn(page)]).toEqual([240, 70, "line reads"]);
        await goTo(page, place());
        expect([isOpen(page), page.one("view").scrollTop]).toEqual([false, 240]);
      });

      test("the link in the question of the switch, which stays open meanwhile", async () => {
        const page = withReads();
        await page.open();
        await page.click(switchOf(page));
        const way = page.one("confirm-reads");
        expect([visible(way), way.tagName, way.textContent]).toEqual([true, "button", "Data sources"]);
        way.focus();
        await page.click(way);
        expect([title(page), focusOn(page), page.one("confirm").hidden, page.state.quiet]).toEqual([TITLE, "detail-title", false, []]);
        await goTo(page, place());
        expect([isOpen(page), page.doc.activeElement === way]).toEqual([false, true]);
        // Escape closes the question first, then the place.
        await page.click(way);
        expect([escape(page), page.one("confirm").hidden, page.state.backs]).toEqual([true, true, 0]);
        expect([escape(page), page.state.backs]).toEqual([true, 1]);
      });

      test("Back and Escape ask the page, and the place stays until it answers", async () => {
        const page = withReads();
        await page.open();
        await page.click(readsEntry(page));
        await page.click(page.one("detail-back"));
        expect([page.state.backs, isOpen(page)]).toEqual([1, true]);
        expect([escape(page), page.state.backs, isOpen(page)]).toEqual([true, 2, true]);
        await goTo(page, place());
        expect([isOpen(page), escape(page)]).toEqual([false, false]);
      });

      test("its address opens it over the tab in it, and the tab gets the keyboard from it", async () => {
        const page = withReads();
        await page.open({ place: place({ tab: "server", detail: { kind: "reads" } }) });
        expect([title(page), page.one("view").dataset.tab, focusOn(page), page.state.places]).toEqual([TITLE, "server", "detail-title", []]);
        await goTo(page, place({ tab: "server" }));
        expect([isOpen(page), page.doc.activeElement === tabButton(page, "server")]).toEqual([false, true]);
      });

      test("from an older server there is none, and it is not asked", async () => {
        const page = withReads({ summaries: [reply(200, full())] });
        await page.open({ place: ofRun(OTHER) });
        expect([readsEntry(page) !== undefined, sections(page)]).toEqual([false, RUN_SECTIONS]);
        await page.click(switchOf(page));
        expect([page.one("confirm").hidden, visible(page.one("confirm-reads"))]).toEqual([false, false]);
        await goTo(page, READS);
        expect([title(page), message(page), sections(page)]).toEqual([TITLE, "This server does not tell what the Monitor reads.", []]);
        await page.advance(60_000);
        expect([page.state.askedReads, page.state.askedWindows]).toEqual([0, []]);
      });

      test("nor on a page that cannot ask: its address shows the tab under it, and the page is told", async () => {
        const page = withReads({ reads: null, readsWindow: null });
        await page.open({ place: place({ detail: { kind: "reads" } }) });
        expect([isOpen(page), page.one("view").dataset.tab, page.state.places]).toEqual([false, "overview", [[place(), false]]]);
        expect(readsEntry(page) !== undefined).toBe(false);
        await goTo(page, ofRun(OTHER));
        expect(sections(page)).toEqual(RUN_SECTIONS);
      });
    });

    describe("during one run", () => {
      const OVER = [NOW_S - 800, NOW_S - 540];
      const empty = (page) => inSection(page, "reads", "detail-empty").filter(visible).map((el) => el.textContent);
      const notes = (page) => inSection(page, "reads", "detail-note").map((el) => el.textContent);

      test("a run that ended: one request, the sentence and a fact for each kind", async () => {
        const page = withReads();
        await page.open({ place: ofRun(OTHER) });
        expect(sections(page)).toEqual([...RUN_SECTIONS, "reads"]);
        expect(page.state.askedWindows).toEqual([OVER]);
        expect(notes(page)).toHaveLength(1);
        expect(notes(page)[0]).toContain(", the 4 whole minutes of this run, the Monitor read: the cards 48 times, ");
        expect(notes(page)[0]).toEndWith(" None failed. It was not paused.");
        expect(inSection(page, "reads", "detail-fact").map((el) => el.dataset.fact)).toEqual([...KINDS.map(([kind]) => kind), "starts"]);
        await page.advance(300_000);
        expect([page.state.askedWindows.length, page.state.askedReads]).toEqual([1, 0]);
      });

      test("a server that counts the other parts of DeckTerm: a second sentence and their facts", async () => {
        const counting = (fromS, toS) => {
          const own = windowBody(fromS, toS);
          return reply(200, { ...own, reads: [...own.reads, ...OTHERS.map((kind) => ({ kind, of: "deckterm", ...counts(kind, 7) }))] });
        };
        const page = withReads({ readsWindow: counting });
        await page.open({ place: ofRun(OTHER) });
        expect(notes(page)).toHaveLength(1);
        expect(notes(page)[0]).toContain(" None failed. Other parts of DeckTerm meanwhile: the toolbar's figures 7 times, ");
        expect(notes(page)[0]).toEndWith(" None of these failed. The Monitor was not paused.");
        expect(inSection(page, "reads", "detail-fact").map((el) => el.dataset.fact)).toEqual([...KINDS.map(([kind]) => kind), "starts", ...OTHERS]);
      });

      test("one that goes on is asked for again every minute", async () => {
        const page = withReads();
        await page.open({ place: ofRun(REF) });
        expect(page.state.askedWindows.map(([fromS]) => fromS)).toEqual([NOW_S - 450]);
        expect(notes(page)[0]).toContain(" of this run so far, the Monitor read: ");
        await page.advance(55_000);
        expect(page.state.askedWindows.length).toBe(1);
        await page.advance(5000);
        expect(page.state.askedWindows.length).toBe(2);
        await page.advance(60_000);
        expect(page.state.askedWindows.length).toBe(3);
      });

      test("one that ends is asked for once more after its end, also when its last whole minute was here", async () => {
        // The same last whole minute at both requests, and a pause between them.
        const ended = run("c:one", { lastSeenS: NOW_S + 35, endedAtS: NOW_S + 40 });
        const inPause = { by: "switch", askedMs: START_MS + 10_000, stoppedMs: START_MS + 10_000, endedMs: START_MS + 20_000, endUnseen: false };
        const page = withReads({
          runs: (rangeS, count) => (count === 1 ? runsReply(rangeS, BOTH, { toS: NOW_S + 3 }) : runsReply(rangeS, [ended], { toS: NOW_S + 45 })),
          readsWindow: (fromS, toS, count) => reply(200, { ...windowBody(fromS, toS), pauses: count === 1 ? [] : [inPause] }),
        });
        await page.open({ place: ofRun(REF) });
        expect(page.state.askedWindows).toEqual([[NOW_S - 450, NOW_S + 3]]);
        await page.advance(30_000);
        expect(page.state.askedWindows.length).toBe(1);
        expect(notes(page)[0]).toMatch(/ of this run, the Monitor read: .* Up to .*\d\d:\d\d:03 it was not paused\.$/);
        expect(notes(page).slice(1)).toEqual([expect.stringMatching(/^Whether it was paused after .*\d\d:\d\d:03 is not known yet\.$/)]);
        await page.advance(30_000);
        expect(page.state.askedWindows.slice(1)).toEqual([[NOW_S - 450, NOW_S + 40]]);
        expect(notes(page)).toEqual([expect.stringMatching(/ None failed\. It read nothing of the cards for 10 s: paused on this page from .*\d\d:\d\d:10 to .*\d\d:\d\d:20\.$/)]);
        await page.advance(300_000);
        expect(page.state.askedWindows.length).toBe(2);
      });

      test("one that goes on while the next requests fail: until when the answer holds, and since when nothing is known", async () => {
        const page = withReads({
          runs: (rangeS, count) => runsReply(rangeS, BOTH, { toS: NOW_S + 15 * (count - 1) }),
          readsWindow: (fromS, toS, count) => (count === 1 ? windowReply(fromS, toS) : reply(503, { error: "history_unreadable" })),
        });
        await page.open({ place: ofRun(REF) });
        expect(notes(page)[0]).toContain(" of this run so far, the Monitor read: ");
        await page.advance(120_000);
        expect(page.state.askedWindows.length).toBeGreaterThan(1);
        expect(notes(page)[0]).toMatch(/ of this run until .*\d\d:\d\d, the Monitor read: .* Up to .*\d\d:\d\d:\d\d it was not paused\.$/);
        expect(notes(page).slice(1)).toEqual([
          expect.stringMatching(/^What the Monitor read after .* is not known yet, nor whether it was paused after .*\.$/),
          "The newest counts could not be read. Trying again.",
        ]);
      });

      test("with example data its sentence says so, and no start of a card reader is told", async () => {
        const page = withReads({ summaries: [told({ provider: "synthetic" })] });
        await page.open({ place: ofRun(OTHER) });
        expect(notes(page)[0]).toEndWith(" It was not paused. These are the turns of the example: nothing of this server is read.");
        expect(inSection(page, "reads", "detail-fact").map((el) => el.dataset.fact)).toEqual(KINDS.map(([kind]) => kind));
      });

      test("one of which nobody reads now whether it goes on: until now, and again every minute", async () => {
        const unknown = [{ fromS: NOW_S - 60, toS: NOW_S }];
        for (const answers of [
          { runs: (rangeS) => runsReply(rangeS, BOTH, { unknown }) },
          // The chosen range does not have it: it is asked for by itself.
          { runs: [], run: () => oneReply([run("c:one")], { unknown }) },
        ]) {
          const page = withReads(answers);
          await page.open({ place: ofRun(REF) });
          expect(page.state.askedWindows).toEqual([[NOW_S - 450, NOW_S]]);
          expect(notes(page)[0]).toMatch(/ of this run so far \(last seen \d\d:\d\d\), the Monitor read: /);
          await page.advance(60_000);
          expect(page.state.askedWindows.length).toBe(2);
        }
      });

      test("how much may be missing goes by how often the server samples", async () => {
        for (const [intervalMs, words] of [
          [10_000, " None failed. It was not paused."],
          [5000, " None failed. For 15 s of these 4 minutes the Monitor has no samples, so its counts can be incomplete. It was not paused."],
        ]) {
          const page = withReads({
            summaries: [told({ intervalMs })],
            readsWindow: (fromS, toS) => reply(200, { ...windowBody(fromS, toS), sampledS: 225 }),
          });
          await page.open({ place: ofRun(OTHER) });
          expect(notes(page)[0]).toEndWith(words);
        }
      });

      test("on its way, and after a failure, which is tried again", async () => {
        const slow = withReads({ readsWindow: never });
        await slow.open({ place: ofRun(REF) });
        await slow.advance(180_000);
        expect([slow.state.askedWindows.length, empty(slow)]).toEqual([1, ["Loading"]]);

        const page = withReads({ readsWindow: (fromS, toS, count) => (count === 1 ? reply(503, { error: "history_unreadable" }) : windowReply(fromS, toS)) });
        await page.open({ place: ofRun(OTHER) });
        expect(empty(page)).toEqual(["These counts could not be read. Trying again."]);
        await page.advance(60_000);
        expect([page.state.askedWindows, empty(page), notes(page).length]).toEqual([[OVER, OVER], [], 1]);
      });

      test("nothing on a hidden page, and what is on its way is given up with the detail", async () => {
        const { slow, release } = later();
        const page = withReads({ readsWindow: (fromS, toS, count) => (count === 1 ? slow : windowReply(fromS, toS)) });
        await page.open();
        page.state.hidden = true;
        await goTo(page, ofRun(REF));
        await page.advance(120_000);
        expect(page.state.askedWindows).toEqual([]);
        page.state.hidden = false;
        page.view.wake();
        await settle();
        await settle();
        expect(page.state.askedWindows.length).toBe(1);
        // Another run: the answer for the one before is not told of it.
        await goTo(page, ofRun(OTHER));
        expect(page.state.windowSignals[0].aborted).toBe(true);
        release(windowReply(NOW_S - 450, NOW_S));
        await settle();
        expect(page.state.askedWindows.slice(1)).toEqual([OVER]);
        expect(notes(page)[0]).toContain(", the 4 whole minutes of this run, ");
        await goTo(page, place());
        await page.advance(120_000);
        expect(page.state.askedWindows.length).toBe(2);
      });

      test("a refusal ends the Monitor", async () => {
        const page = withReads({ readsWindow: () => reply(403, {}) });
        await page.open({ place: ofRun(OTHER) });
        expect(page.root.textContent).toBe("The Monitor is not available for this sign-in.");
      });

      test("its link leads to what is read now, and the way back to the link", async () => {
        const page = withReads();
        await page.open();
        await page.click(page.all("overview-head")[0]);
        const [link] = inSection(page, "reads", "detail-link");
        expect([visible(link), link.textContent]).toEqual([true, "Data sources now"]);
        page.one("view").scrollTop = 300;
        link.focus();
        await page.click(link);
        expect([title(page), opened(page), focusOn(page)]).toEqual([TITLE, [READS, true], "detail-title"]);
        await goTo(page, ofRun(REF));
        expect([sections(page).at(-1), focusOn(page), page.one("view").scrollTop]).toEqual(["reads", "reads link", 300]);
      });

      test("a page that can ask only for what is read now has no such section", async () => {
        const page = withReads({ readsWindow: null });
        await page.open({ place: ofRun(OTHER) });
        expect([sections(page), readsEntry(page) !== undefined]).toEqual([RUN_SECTIONS, true]);
      });
    });

    describe("a pause by the host", () => {
      const SENTENCE = "Reading is paused by the host. It goes on when the pause file is gone.";
      const BY_SWITCH = { switchSinceMs: START_MS };
      const BY_HOST = { file: "present", fileSinceMs: START_MS };
      const state = (page) => page.one("state-text").textContent;

      test("no button for as long as the host pauses or the file could not be checked, whatever the switch says", async () => {
        for (const [causes, words] of [
          [BY_HOST, /^Paused by the host since \d\d:\d\d$/],
          [{ ...BY_HOST, ...BY_SWITCH }, /^Paused by the host and on this page$/],
          [{ file: "unknown", fileSinceMs: START_MS }, /^Paused: the pause file could not be checked$/],
          [{ file: "unknown", fileSinceMs: START_MS, ...BY_SWITCH }, /^Paused: the pause file could not be checked$/],
          [{ file: "unknown" }, /^Looking for the pause file$/],
          [{ file: "unknown", ...BY_SWITCH }, /^Looking for the pause file$/],
        ]) {
          const page = withReads({ summaries: [resting(causes), told()] });
          await page.open();
          expect(state(page)).toMatch(words);
          expect([switchOf(page) !== undefined, readsEntry(page) !== undefined]).toEqual([false, true]);
          await page.advance(5000);
          expect([switchOf(page) !== undefined, switchText(page)]).toEqual([true, "Pause GPU sampling"]);
        }
      });

      test("a pause of the page keeps its button", async () => {
        const page = withReads({ summaries: [resting(BY_SWITCH)] });
        await page.open();
        expect([state(page), visible(switchOf(page)), switchText(page)]).toEqual(["GPU sampling paused", true, "Resume GPU sampling"]);
      });

      test("one that begins while a question is open closes it, and the keyboard goes to what stands beside it", async () => {
        for (const [first, causes] of [[told(), BY_HOST], [resting(BY_SWITCH), { ...BY_HOST, ...BY_SWITCH }]]) {
          const page = withReads({ summaries: [first, resting(causes)] });
          await page.open();
          await page.click(switchOf(page));
          expect([page.one("confirm").hidden, page.doc.activeElement === page.one("confirm-cancel")]).toEqual([false, true]);
          await page.advance(5000);
          expect([page.one("confirm").hidden, page.doc.activeElement === menuButton(page, "more"), page.state.quiet]).toEqual([true, true, []]);
        }
      });

      test("a 409 to a resume shows the server's sentence and changes nothing; it goes with the pause", async () => {
        const { slow, release } = later();
        const page = withReads({
          summaries: [resting(BY_SWITCH), slow, resting(BY_SWITCH)],
          quietReplies: [reply(409, { error: SENTENCE, quiet: false, quietState: "off", quietSinceMs: null })],
        });
        await page.open();
        await page.click(switchOf(page));
        await page.click(page.one("confirm-pause"));
        const error = () => page.one("state-error").textContent;
        expect([page.state.quiet, error(), page.one("confirm").hidden]).toEqual([[false], SENTENCE, true]);
        expect([state(page), switchText(page)]).toEqual(["GPU sampling paused", "Resume GPU sampling"]);
        // The summary is asked for at once, and has the cause.
        release(resting({ ...BY_HOST, ...BY_SWITCH }));
        await settle();
        expect([state(page), switchOf(page) !== undefined, error()]).toEqual(["Paused by the host and on this page", false, SENTENCE]);
        await page.advance(5000);
        expect([state(page), switchOf(page) !== undefined, error()]).toEqual(["GPU sampling paused", true, ""]);
      });

      test("the sentence of a 409 goes with the next summary also when that pause was over before any had it", async () => {
        const { slow, release } = later();
        const page = withReads({
          summaries: [resting(BY_SWITCH), slow, resting(BY_SWITCH)],
          quietReplies: [reply(409, { error: SENTENCE, quiet: false, quietState: "off", quietSinceMs: null })],
        });
        await page.open();
        await page.click(switchOf(page));
        await page.click(page.one("confirm-pause"));
        const error = () => page.one("state-error").textContent;
        expect(error()).toBe(SENTENCE);
        release(resting(BY_SWITCH));
        await settle();
        expect([state(page), switchOf(page) !== undefined, error()]).toEqual(["GPU sampling paused", true, ""]);
      });

      describe("the server's own figures", () => {
        const UNCHECKED = { file: "unknown", fileSinceMs: START_MS };
        const FIRST_LOOK = { file: "unknown" };
        const FLOWS = { diskReadBytesPerS: 2048, diskWrittenBytesPerS: 0, netReceivedBytesPerS: 1024, netSentBytesPerS: 0 };
        const OF_SERVER = {
          host: { ...answer().host, ...FLOWS },
          volumes: { atMs: START_MS, list: [{ id: "root", mount: "/", totalBytes: 100 * GIB, usedBytes: 40 * GIB, fillPercent: 40 }] },
          groups: { atMs: START_MS, processors: 64, list: [], more: null, restProcessorsBusy: 0, truncated: false, recorded: [] },
          health: {
            atMs: START_MS, incomplete: false, temperatures: [], arrays: [], memoryErrors: { corrected: 0, uncorrected: 0 },
            pressure: { cpu: { some: 12 }, memory: { some: 0, full: 0 }, io: { some: 3, full: 1 } },
          },
        };
        const reading = () => told(OF_SERVER);
        // What the server knows of itself is gone with the first summary of the pause.
        const holding = (causes, overrides = {}) =>
          reply(200, paused({
            host: Object.fromEntries(Object.keys(OF_SERVER.host).map((field) => [field, null])),
            volumes: null, groups: null, health: null, holders: null, engines: null, watch: null,
            paused: pausedAs({ ...(overrides.quietState === "stopping" ? RUNS : ENDED), ...causes }), ...overrides,
          }));
        const PANELS = [
          ["host.cpu", "Server CPU"], ["host.mem", "Server memory"], ["host.load", "Load"],
          ["host.volumes", "Disk space"], ["host.disk", "Disk activity"], ["host.net", "Network"],
        ];
        const headerOf = (page, series) => page.panel(series).find("host-monitor-panel-value")[0];
        const rowOf = (page) => page.all("server-value").map((el) => el.textContent);
        const partsThere = (page) => ["host.health", "host.groups"].map((series) => page.panel(series) !== undefined);
        // The line in place of the parts that are gone; undefined: it is not in the page.
        const unread = (page) => page.one("unread")?.textContent;
        const linesFor = (during) => ({
          both: `Temperatures, software arrays, memory errors and pressure, and who uses the server, are not read ${during}. They and their charts come back after it.`,
          health: `Temperatures, software arrays, memory errors and pressure are not read ${during}. They and their charts come back after it.`,
          groups: `Who uses the server is not read ${during}. It and its chart come back after it.`,
        });
        const BY_FILE = linesFor("while the host pauses");
        // As long as it is not known what this server reads.
        const GENERAL = "The server is not read while the host pauses.";
        // The answer of the reads comes behind the summary that makes the page ask for it.
        const nextSummary = async (page) => {
          await page.advance(5000);
          await settle();
        };
        // What this server reads, but for these kinds.
        const lacking = (state, ...kinds) => {
          const body = readsBody();
          return reply(200, { ...body, reads: body.reads.map((read) => (kinds.includes(read.kind) ? { ...read, state } : read)) });
        };

        test("words in their place in each state of the file; health and who uses the server go, a line says why, and all come back", async () => {
          const NOT_CHECKED = "until the pause file can be checked";
          for (const [causes, text, why, during] of [
            [BY_HOST, "Paused by the host", "not read while the host pauses", "while the host pauses"],
            [{ ...BY_HOST, ...BY_SWITCH }, "Paused by the host", "not read while the host pauses", "while the host pauses"],
            [UNCHECKED, "Paused", `not read ${NOT_CHECKED}`, NOT_CHECKED],
            [FIRST_LOOK, "Not read yet", "not read yet: DeckTerm is looking whether the pause file is there", NOT_CHECKED],
          ]) {
            const page = withReads({ summaries: [reading(), holding(causes), reading()] });
            await page.open({ tab: "server" });
            const before = () => {
              expect([rowOf(page), partsThere(page), unread(page)]).toEqual([["32%", "42 / 128 GiB", "3.24"], [true, true], undefined]);
              expect(page.panel("host.cpu").getAttribute("aria-label")).toBe("Server CPU, now 32%");
              expect([headerOf(page, "host.cpu").title, page.all("server-value")[0].title]).toEqual(["", ""]);
            };
            before();
            await nextSummary(page);
            expect(rowOf(page)).toEqual([text, text, text]);
            expect(page.all("server-value").map((el) => el.title)).toEqual(PANELS.slice(0, 3).map(([, title]) => `${title}, ${why}`));
            for (const [series, title] of PANELS) {
              const header = headerOf(page, series);
              expect([series, header.textContent, header.title, page.panel(series).getAttribute("aria-label")]).toEqual([
                series, text, `${title}, ${why}`, `${title}, ${why}`,
              ]);
            }
            expect([partsThere(page), unread(page)]).toEqual([[false, false], linesFor(during).both]);
            expect(visible(page.one("unread"))).toBe(true);
            await nextSummary(page);
            before();
          }
        });

        test("the switch alone changes none of it, and nothing more is asked for", async () => {
          const page = withReads({ summaries: [reply(200, paused({ ...OF_SERVER, holders: null, watch: { atMs: START_MS, concerns: [] }, paused: pausedAs(BY_SWITCH) }))] });
          await page.open({ tab: "server" });
          await nextSummary(page);
          expect([rowOf(page), partsThere(page), unread(page), page.state.askedReads]).toEqual([["32%", "42 / 128 GiB", "3.24"], [true, true], undefined, 0]);
          expect(page.panel("host.cpu").getAttribute("aria-label")).toBe("Server CPU, now 32%");
        });

        test("the line names only what this server reads, by one answer that is asked for on this tab alone", async () => {
          for (const [reads, line] of [
            [() => readsReply(), BY_FILE.both],
            [() => lacking("off", "groups"), BY_FILE.health],
            [() => lacking("not-there", "health"), BY_FILE.groups],
            [() => lacking("off", "health", "groups"), undefined],
          ]) {
            const page = withReads({ summaries: [reading(), holding(BY_HOST)], reads });
            await page.open();
            await nextSummary(page);
            expect(page.state.askedReads).toBe(0);
            await goTo(page, place({ tab: "server" }));
            await settle();
            expect([page.state.askedReads, unread(page)]).toEqual([1, line]);
            await page.advance(60_000);
            await goTo(page, place());
            await goTo(page, place({ tab: "server" }));
            expect([page.state.askedReads, unread(page)]).toEqual([1, line]);
          }
        });

        test("without that answer no part is named and nothing is said to come back, and it is asked for again", async () => {
          const page = withReads({ summaries: [holding(BY_HOST)], reads: (count) => (count === 1 ? reply(500, {}) : lacking("off", "groups")) });
          await page.open({ tab: "server" });
          await settle();
          expect([page.state.askedReads, unread(page)]).toEqual([1, GENERAL]);
          await page.advance(15_000);
          await settle();
          expect([page.state.askedReads, unread(page)]).toEqual([2, BY_FILE.health]);
          // A page that cannot ask.
          const mute = withReads({ summaries: [holding(BY_HOST)], reads: null, readsWindow: null });
          await mute.open({ tab: "server" });
          expect([mute.state.askedReads, unread(mute)]).toEqual([0, GENERAL]);
          // Nor before the file could be looked at.
          const starting = withReads({ summaries: [holding(FIRST_LOOK)], reads: never });
          await starting.open({ tab: "server" });
          expect([starting.state.askedReads, unread(starting)]).toEqual([1, "The server is not read until the pause file can be checked."]);
        });

        test("an enlarged chart hides the line for as long as it is large", async () => {
          const page = withReads({ summaries: [holding(BY_HOST)] });
          await page.open({ tab: "server" });
          const enlarge = page.panel("host.cpu").find("host-monitor-enlarge")[0];
          await page.click(enlarge);
          expect(unread(page)).toBeUndefined();
          await page.click(enlarge);
          expect(unread(page)).toBe(BY_FILE.both);
        });

        test("Overview and Events: what was open is told as past, and without anything nothing is called good", async () => {
          const full = { id: "full", kind: "volume-full", subject: { volume: "/data" }, beganAtS: NOW_S - 240, endedAtS: null, endedUnseen: false, figure: 92 };
          for (const [causes, during, began] of [
            [BY_HOST, "while the host pauses", "when the host paused"],
            [UNCHECKED, "until the pause file can be checked", "when reading paused"],
            [FIRST_LOOK, "until the pause file can be checked", "when reading paused"],
          ]) {
            const page = withReads({ summaries: [holding(causes, { watch: { atMs: START_MS, concerns: [full] } }), holding(causes)] });
            const none = (name) => page.one(`overview-${name}`).find("host-monitor-overview-none").filter(visible).map((el) => el.textContent);
            const server = () => page.one("overview-server-line").find("host-monitor-overview-text")[0].textContent;
            const sentence = `/data was up to 92 % full · not read ${during}`;
            await page.open();
            const [concern] = page.all("overview-concern");
            expect([concern.find("host-monitor-overview-text")[0].textContent, concern.getAttribute("aria-label")]).toEqual([sentence, `${sentence}. Opens Server.`]);
            expect([server(), none("look"), none("now")]).toEqual([`1 alert on the server ${began}`, [], ["Which processes are on the cards is not known now"]]);
            expect([visible(page.one("line-look")), page.one("line-text").textContent]).toEqual([true, sentence]);
            await goTo(page, place({ detail: { kind: "events" } }));
            expect([page.one("look-text").textContent, page.all("look-item").map((el) => el.textContent)]).toEqual([`1 alert ${began}`, [sentence]]);
            await goTo(page, place());

            await nextSummary(page);
            expect([page.all("overview-concern"), none("look"), server()]).toEqual([[], [`Not read ${during}`], `The server is not read ${during}`]);
            expect([visible(page.one("line-look")), page.one("look").hidden, page.one("overview-server").dataset.state]).toEqual([false, true, "unread"]);
          }
        });

        test("a 409 that says what pauses: the page takes that from it at once, and nothing of the server stays as if it were of now", async () => {
          for (const [quietState, stillOpen, words] of [
            ["on", [], "Paused by the host and on this page"],
            ["stopping", ["volumes"], "Pausing for the host"],
          ]) {
            const refusal = {
              error: SENTENCE, reason: "paused_by_host", quiet: true, quietState, quietSinceMs: START_MS,
              paused: pausedAs({ ...ENDED, ...BY_HOST, ...BY_SWITCH, stillOpen }),
            };
            const legend = () => page.panel("host.cpu").find("host-monitor-legend-value")[0].textContent;
            const before = paused({
              ...OF_SERVER, holders: null, watch: { atMs: START_MS, concerns: [] }, slot: { taken: false, readAtMs: START_MS }, paused: pausedAs(BY_SWITCH),
            });
            const reserved = () => page.one("reserved-said").textContent;
            const page = withReads({ summaries: [reply(200, before), never(), reply(200, before)], quietReplies: [reply(409, refusal)] });
            await page.open({ tab: "server" });
            expect([partsThere(page), legend(), reserved()]).toEqual([[true, true], "3%", "Nobody has reserved the cards"]);
            await page.click(switchOf(page));
            await page.click(page.one("confirm-pause"));
            await settle();
            // The summary behind it is asked for and does not come.
            expect([page.state.quiet, page.state.summaries]).toEqual([[false], 2]);
            expect([state(page), page.one("state-error").textContent]).toEqual([words, SENTENCE]);
            expect([switchOf(page) !== undefined, page.one("confirm").hidden, page.doc.activeElement === menuButton(page, "more")]).toEqual([false, true, true]);
            expect([rowOf(page), partsThere(page), unread(page)]).toEqual([Array(3).fill("Paused by the host"), [false, false], GENERAL]);
            expect([headerOf(page, "host.volumes").textContent, legend()]).toEqual(["Paused by the host", "n/a"]);
            expect(reserved()).toBe("Who has reserved the cards is not known now");
            expect(visible(page.one("line-look"))).toBe(false);
          }
        });

        test("cards that the switch has stopped stay without figures while the pause file comes and a filesystem hangs", async () => {
          const hanging = holding({ ...ENDED, ...BY_HOST, ...BY_SWITCH, stillOpen: ["volumes"] }, { quietState: "stopping" });
          const page = withReads({ summaries: [told({ ...OF_SERVER, gpus: [card(0), card(1)] }), resting(BY_SWITCH), hanging] });
          await page.open();
          const texts = (name) => page.all(name).map((el) => el.textContent);
          expect(texts("overview-busy")).toEqual(["0%", "10%"]);
          for (const [words, header] of [["GPU sampling paused", "n/a"], ["Pausing for the host", "Paused by the host"]]) {
            await nextSummary(page);
            expect([state(page), texts("overview-busy"), headerOf(page, "gpus.util").textContent]).toEqual([words, ["n/a", "n/a"], header]);
            for (const note of texts("overview-note")) expect(note).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
          }
        });

        test("a legend without a pointer has no figure from before a pause, neither in it nor after it until there is a newer one", async () => {
          for (const [pause, tab, series, shown, during] of [
            [resting(BY_SWITCH), "overview", "gpus.power", "3 W", "n/a"],
            [holding(BY_HOST), "overview", "gpus.power", "3 W", "n/a"],
            [holding(BY_HOST), "server", "host.cpu", "3%", "n/a"],
            // The switch leaves the server's own figures on.
            [resting(BY_SWITCH), "server", "host.cpu", "3%", "3%"],
          ]) {
            let newestS = START_MS / 1000;
            const history = (keys) =>
              reply(200, { t: [newestS - 12, newestS - 6, newestS], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2, 3] })) });
            const page = withReads({ summaries: [reading(), pause, reading()], history });
            const legend = () => page.panel(series).find("host-monitor-legend-value")[0].textContent;
            await page.open({ tab });
            expect([series, legend()]).toEqual([series, shown]);
            for (let i = 0; i < 2; i += 1) {
              await nextSummary(page);
              expect([series, i, legend()]).toEqual([series, i, during]);
            }
            newestS += 20;
            await nextSummary(page);
            expect([series, legend()]).toEqual([series, shown]);
          }
        });

        test("nor on a page that saw nothing of the pause, by the end that the server tells", async () => {
          for (const [ended, tab, series, shown, first] of [
            [{ fileEndedMs: START_MS }, "overview", "gpus.power", "3 W", "n/a"],
            [{ switchEndedMs: START_MS }, "overview", "gpus.power", "3 W", "n/a"],
            [{ fileEndedMs: START_MS }, "server", "host.cpu", "3%", "n/a"],
            [{ switchEndedMs: START_MS }, "server", "host.cpu", "3%", "3%"],
          ]) {
            let newestS = START_MS / 1000;
            const history = (keys) =>
              reply(200, { t: [newestS - 12, newestS - 6, newestS], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2, 3] })) });
            // The cards and the server were read again, and the history does not have it yet.
            const after = told({ ...OF_SERVER, atMs: START_MS + 1000, paused: pausedAs({ ...RUNS, ...ended }) });
            const page = withReads({ summaries: [after], history });
            const legend = () => page.panel(series).find("host-monitor-legend-value")[0].textContent;
            await page.open({ tab });
            expect([series, legend()]).toEqual([series, first]);
            newestS += 20;
            await nextSummary(page);
            expect([series, legend()]).toEqual([series, shown]);
          }
        });

        test("the cards' last figures stand nowhere as if they were of now once the pause is in force, though the server keeps them", async () => {
          const engine = {
            holderId: "c:one", port: 8000, atMs: START_MS, requestsRunning: 1, requestsWaiting: 0, tokensOutPerS: 150, tokensInPerS: 100,
            firstTokenS: 0.3, cachePercent: 10, tokensOutTotal: 1000, tokensOutGrowth: 10,
          };
          const CARD_PANELS = [
            ["gpus.util", "GPU busy"], ["gpus.mem", "GPU memory"], ["gpus.temp", "Temperature"], ["gpus.power", "Power"], ["engines.out", "Tokens per second"],
          ];
          const texts = (page, name) => page.all(name).map((el) => el.textContent);
          const overviewBusy = (page) => texts(page, "overview-busy");
          for (const [causes, text, why] of [
            [BY_HOST, "Paused by the host", "not read while the host pauses"],
            [{ ...BY_HOST, ...BY_SWITCH }, "Paused by the host", "not read while the host pauses"],
            [UNCHECKED, "Paused", "not read until the pause file can be checked"],
            [FIRST_LOOK, "Not read yet", "not read yet: DeckTerm is looking whether the pause file is there"],
          ]) {
            const started = pausedFromStart({ holders: null, engines: null, watch: null, paused: pausedAs(causes) });
            const page = withReads({
              summaries: [
                told({ ...OF_SERVER, gpus: [card(0), card(1)], engines: [engine] }),
                holding(causes, { quietState: "stopping" }),
                holding(causes),
                // The server was started anew in the same pause.
                reply(200, started),
              ],
            });
            await page.open();
            expect([headerOf(page, "gpus.util").textContent, headerOf(page, "engines.out").textContent]).toEqual(["Mean 5%", "150 tokens/s"]);
            // While it is only asked for the reader may still deliver.
            await nextSummary(page);
            expect([headerOf(page, "gpus.util").textContent, overviewBusy(page)]).toEqual(["Mean 5%", ["0%", "10%"]]);
            for (let i = 0; i < 2; i += 1) {
              await nextSummary(page);
              expect(overviewBusy(page)).toEqual(["n/a", "n/a"]);
              for (const note of cardNotes(page)) expect(note).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
              for (const [series, title] of CARD_PANELS) {
                const header = headerOf(page, series);
                expect([series, header.textContent, header.title, page.panel(series).getAttribute("aria-label")]).toEqual([
                  series, text, `${title}, ${why}`, `${title}, ${why}`,
                ]);
              }
            }
          }
        });
      });
    });
  });
});

describe("the services that the host defines", () => {
  const NAME = "embed-small";
  const LOOK_ID = "0d4e8a7b1c2f4356a9b8c7d6e5f40312";
  const CONTAINER = "5f0c2a91be37";
  const ACT = { name: NAME, verb: "start", preview: LOOK_ID };
  const PLACE = { tab: "overview", detail: { kind: "service", name: NAME } };

  const thing = (state, overrides = {}) => ({ state, sinceMs: START_MS - 60_000, reason: null, source: "unit", confirmedAtMs: START_MS, ...overrides });
  const NOT_TOLD = thing("unknown", { sinceMs: null, source: null, confirmedAtMs: null });
  const OFF = {
    definition: thing("should-be-off"), instance: thing("ended", { sinceMs: null, reason: "never-started" }), model: thing("not-loaded"), intake: NOT_TOLD,
  };
  const ON = { definition: thing("should-run"), instance: thing("running"), model: thing("ready"), intake: NOT_TOLD };
  const service = (overrides = {}) => ({
    name: NAME, revision: "9f2c41d07ab3", engine: "vLLM", model: "example-org/example-embed", cards: [1], container: null, states: OFF,
    operations: [], deciding: false, look: [], asked: null, ...overrides,
  });
  const operation = (state, overrides = {}) => ({ id: LOOK_ID, verb: "start", state, beganAtMs: START_MS + 1000, endedAtMs: null, reason: null, ...overrides });
  // The server's time stands still in every answer; only the page's moves.
  const base = { atMs: START_MS, mode: "act", state: "ok", code: null, failingSinceMs: null, toldAtMs: START_MS, may: { act: true, whyNot: null } };
  const listReply = (list = [service()], overrides = {}) => reply(200, { ...base, list, ...overrides });
  const oneReply = (one = service(), overrides = {}) => reply(200, { ...base, service: one, trail: [], trailCut: false, ...overrides });
  const ground = (id, overrides = {}) => ({ id, met: true, source: "unit", seenAtMs: START_MS, cards: [], text: null, ...overrides });
  const decision = (would, grounds = []) => ({ would, grounds, effect: { cards: [1], endsRequests: null, usualMs: 45_000 } });
  const lookReply = (start = decision("begin", [ground("definition"), ground("not-running")])) =>
    reply(200, {
      mode: "act", name: NAME, atMs: START_MS, id: LOOK_ID, validForMs: 60_000, service: service(),
      decisions: { start, stop: decision("nothing"), restart: decision("nothing") },
    });
  const begunReply = () => reply(200, { result: "begun", repeated: false, service: service({ operations: [operation("going")] }) });

  const summaryOf = (overrides = {}) =>
    reply(200, answer({ holders: { atMs: START_MS, list: [] }, services: { state: "ok", atMs: START_MS, defined: 1, ready: 0, needLook: 0 }, ...overrides }));
  const pausedAs = (overrides) => ({
    switchSinceMs: null, fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "absent", stillOpen: [], cardsStopped: true, ...overrides,
  });
  const byFile = () => summaryOf({ quiet: true, quietState: "on", holders: null, paused: pausedAs({ file: "present", fileSinceMs: START_MS }) });
  const bySwitch = () => summaryOf({ quiet: true, quietState: "on", holders: null, paused: pausedAs({ switchSinceMs: START_MS }) });

  const telling = (options = {}) =>
    harness({
      tab: "overview", summaries: [summaryOf()], services: () => listReply(), service: () => oneReply(), look: () => lookReply(), act: begunReply, ...options,
    });
  // A server that has the tab Runs, though no run.
  const withoutRuns = { runs: (rangeS) => reply(200, { fromS: START_MS / 1000 - rangeS, toS: START_MS / 1000, runs: [], truncated: false, unknown: [] }) };
  const later = () => {
    let release;
    const slow = new Promise((resolve) => (release = resolve));
    return { slow, release };
  };
  // What asks after an answer needs a second round.
  const settled = async () => {
    await settle();
    await settle();
  };
  const open = async (page, ...args) => {
    await page.open(...args);
    await settled();
  };
  const press = async (page, el) => {
    await page.click(el);
    await settled();
  };
  const goTo = async (page, place) => {
    page.view.goTo(place);
    await settled();
  };
  const inSight = (el) => el !== undefined && !el.hidden && (el.parent === null || inSight(el.parent));
  const lead = (page) => page.all("lead").find((el) => el.dataset.opens === `service ${NAME}`);
  const verbs = (page) => page.all("press-verb").filter(inSight).map((el) => el.textContent);
  const verb = (page, name) => page.all("press-verb").find((el) => el.dataset.verb === name);
  const actions = (page) => page.all("detail-section").find((el) => el.dataset.section === "service-actions");
  const heading = (page) => actions(page).find("host-monitor-detail-heading")[0];
  const line = (page) => (inSight(page.one("press-line")) ? page.one("press-line").textContent : "");
  const why = (page) => actions(page).find("host-monitor-detail-empty")[0].textContent;
  const isThere = (page, name) => inSight(page.one(`press-${name}`));

  const onDetail = async (options) => {
    const page = telling(options);
    await open(page);
    await press(page, lead(page));
    return page;
  };
  const onNewPreview = async (options) => {
    const page = await onDetail(options);
    await press(page, verb(page, "start"));
    return page;
  };
  // Its acting button takes a press now.
  const onPreview = async (options) => {
    const page = await onNewPreview(options);
    await page.advance(500);
    return page;
  };

  describe("what is asked for", () => {
    test("the list when Overview is shown and every 15 seconds while it is, never on a hidden page or a closed Monitor", async () => {
      const page = telling(withoutRuns);
      const { state, view, advance, show } = page;
      await open(page);
      expect([state.askedServices, state.askedService]).toEqual([1, []]);
      await advance(14_000);
      expect(state.askedServices).toBe(1);
      await advance(1000);
      await settled();
      expect(state.askedServices).toBe(2);
      await show("runs");
      await advance(60_000);
      expect(state.askedServices).toBe(2);
      await show("overview");
      expect(state.askedServices).toBe(3);
      state.hidden = true;
      await advance(60_000);
      expect(state.askedServices).toBe(3);
      state.hidden = false;
      view.wake();
      await settled();
      expect(state.askedServices).toBe(4);
      view.close();
      expect(state.timers.size).toBe(0);
      await advance(60_000);
      expect([state.askedServices, state.looks, state.acts]).toEqual([4, [], []]);
    });

    test("one request at a time, and an answer that comes after the tab was left is dropped", async () => {
      const { slow, release } = later();
      const page = telling({ ...withoutRuns, services: (count) => (count === 1 ? slow : listReply([])) });
      await open(page);
      expect(page.one("production-sentence").textContent).toBe("Loading");
      await page.advance(40_000);
      expect(page.state.askedServices).toBe(1);
      await page.show("runs");
      release(listReply());
      await settled();
      expect(page.all("defined")).toEqual([]);
      await page.show("overview");
      expect(page.state.askedServices).toBe(2);
      expect(page.one("production-sentence").textContent).toStartWith("Nothing is defined to run here yet");
    });

    test("one service while its detail is open, at the same pace, and the list not meanwhile", async () => {
      const page = await onDetail();
      expect([page.state.askedServices, page.state.askedService]).toEqual([1, [NAME]]);
      await page.advance(15_000);
      await settled();
      expect([page.state.askedServices, page.state.askedService]).toEqual([1, [NAME, NAME]]);
      await goTo(page, { tab: "overview" });
      await page.advance(10_000);
      expect([page.state.askedServices, page.state.askedService.length]).toEqual([2, 2]);
    });

    test("both of them while the detail stands beside the list", async () => {
      const page = await onDetail({ ...withoutRuns, width: 1400 });
      expect([page.one("view").dataset.beside, inSight(page.one("production")), lead(page).getAttribute("aria-current")]).toEqual(["true", true, "true"]);
      expect([page.state.askedServices, page.state.askedService]).toEqual([1, [NAME]]);
      await page.advance(15_000);
      await settled();
      expect([page.state.askedServices, page.state.askedService.length]).toEqual([2, 2]);
      // No other tab has ways to a service.
      await page.show("runs");
      expect([page.one("detail").hidden, page.state.places.at(-1)[0].detail]).toEqual([true, null]);
    });

    test("the computer's clock is set back an hour: it goes on being asked", async () => {
      const page = await onDetail();
      const hourMs = 3_600_000;
      page.state.nowMs -= hourMs;
      // What was set by a length of time ends after that length all the same.
      for (const timer of page.state.timers.values()) timer.atMs -= hourMs;
      await page.advance(15_000);
      await settled();
      expect(page.state.askedService).toEqual([NAME, NAME]);
    });

    test("an older server is asked nothing: Overview is as without them, and the address of a service leads to it", async () => {
      const page = telling({ summaries: [reply(200, answer({ holders: { atMs: START_MS, list: [] } }))] });
      await open(page, { place: { ...PLACE, rangeS: 900, mode: "summary", figure: "power" } });
      await page.advance(60_000);
      expect([page.state.askedServices, page.state.askedService]).toEqual([0, []]);
      expect([page.one("production").hidden, page.one("detail").hidden]).toEqual([true, true]);
      expect(page.state.places).toEqual([[{ tab: "overview", detail: null, rangeS: 900, mode: "summary", figure: "power" }, false]]);
      expect([page.one("line-services").hidden, page.all("empty").find(inSight)]).toEqual([true, undefined]);
    });

    test("nor is a server asked by a page that has no way to ask, whatever the summary says", async () => {
      const page = telling({ act: null, summaries: [summaryOf({ holders: undefined })] });
      await open(page);
      expect(page.state.askedServices).toBe(0);
      expect([page.one("production").hidden, page.one("line-services").hidden]).toEqual([true, true]);
    });

    test("a 404 of either route makes the part go, and nothing is asked again", async () => {
      const gone = () => reply(404, { error: "off", reason: "off" });
      const list = telling({ services: gone });
      await open(list);
      await list.advance(60_000);
      expect([list.state.askedServices, list.one("production").hidden]).toEqual([1, true]);

      const one = await onDetail({ service: gone });
      expect([one.one("detail").hidden, one.one("production").hidden]).toEqual([true, true]);
      expect(one.state.places.at(-1)).toEqual([{ tab: "overview", detail: null, rangeS: 900, mode: "summary", figure: "power" }, false]);
      await one.advance(60_000);
      expect([one.state.askedServices, one.state.askedService.length]).toEqual([1, 1]);
    });

    test("a request that fails leaves the older rows, muted, and is sent again", async () => {
      const page = telling({ services: (count) => (count === 2 ? reply(500, {}) : listReply()) });
      await open(page);
      expect([page.one("production").dataset.muted, page.one("production-line").textContent]).toEqual(["false", expect.stringMatching(/^Told by the host at /)]);
      await page.advance(15_000);
      await settled();
      expect([page.all("defined").length, page.one("production").dataset.muted, page.one("production-line").textContent]).toEqual([1, "true", ""]);
      await page.advance(15_000);
      await settled();
      expect([page.state.askedServices, page.one("production").dataset.muted]).toEqual([3, "false"]);
    });
  });

  describe("the list and the detail", () => {
    test("they stand on Overview below the charts, and the line on top says how many are ready and leads there", async () => {
      const page = telling({ summaries: [summaryOf({ services: { state: "ok", atMs: START_MS, defined: 3, ready: 2, needLook: 0 } })] });
      await open(page, { tab: "runs" });
      const [part, way] = [page.one("production"), page.one("line-services")];
      const order = part.parent.children;
      expect([part.parent.dataset.tab, order.indexOf(part) - order.indexOf(page.one("overtime"))]).toEqual(["overview", 1]);
      expect([way.hidden, way.textContent]).toEqual([false, "Services: 2 of 3 ready"]);
      await press(page, way);
      expect([page.one("view").dataset.tab, page.doc.activeElement === part, part.classList.contains("is-called")]).toEqual(["overview", true, true]);
      // An enlarged chart has the room for itself.
      await page.click(page.panel("gpus.power").find("host-monitor-enlarge")[0]);
      expect(part.hidden).toBe(true);
    });

    test("the address of the tab they had leads to them, or to the top of Overview where there are none", async () => {
      const place = parseAddress("?monitor=services");
      const page = telling();
      await open(page, { place });
      expect([page.one("view").dataset.tab, page.one("production").classList.contains("is-called"), page.one("production").hidden]).toEqual(["overview", true, false]);
      expect([page.one("production").scrolledInto, page.state.places]).toEqual([2, []]);
      const older = telling({ summaries: [reply(200, answer({ holders: { atMs: START_MS, list: [] } }))] });
      await open(older, { place });
      expect([older.one("view").dataset.tab, older.one("production").hidden, older.one("view").scrollTop, older.state.places]).toEqual(["overview", true, 0, []]);
    });

    test("a row per service without a button that acts; its name and its cards lead to their details", async () => {
      const page = telling({ services: () => listReply([service({ states: ON, look: ["should-be-off"] })]) });
      await open(page);
      const [row] = page.all("defined");
      const cell = (part) => row.children.find((el) => el.dataset.part === part);
      expect(cell("state").textContent).toBe("Should run · Running · Model ready · Intake not known");
      expect(cell("model").textContent).toBe("vLLM · example-org/example-embed");
      expect([row.find("host-monitor-defined-sign")[0].hidden, row.find("host-monitor-defined-look-text")[0].textContent]).toEqual([false, "Runs, but should be off"]);
      expect(page.all("press-verb")).toEqual([]);
      await press(page, cell("cards").children[0]);
      expect(page.state.places.at(-1)[0].detail).toEqual({ kind: "card", index: 1 });
    });

    test("four sections in their order, and the buttons with their lines of the guide", async () => {
      const page = await onDetail();
      expect(page.state.places.at(-1)).toEqual([{ ...PLACE, rangeS: 900, mode: "summary", figure: "power" }, true]);
      expect(page.one("detail-title").textContent).toBe(NAME);
      expect(page.all("detail-section").map((el) => el.dataset.section)).toEqual(["service-state", "service-actions", "service-about", "service-trail"]);
      expect([verbs(page), verb(page, "start").title]).toEqual([["Start…"], describeAction("service-start")]);
      expect(page.all("detail-card").map((el) => el.dataset.opens)).toEqual(["head card 1"]);
    });

    test("the way back has the row and its keyboard, also after a long stay", async () => {
      const page = await onDetail();
      await page.advance(120_000);
      page.view.goTo({ tab: "overview" });
      // Before the list is answered anew.
      expect(page.doc.activeElement).toBe(lead(page));
      expect(page.one("production-line").textContent).toMatch(/^Told by the host at /);
    });

    const holder = {
      id: "c:one", kind: "container", container: CONTAINER, account: "root", own: false, startedAtS: null, engine: "vLLM", model: "example-org/example-embed",
      program: "python3", settings: [], enginePort: null, enginePage: false, cards: [{ index: 1, memoryUsedBytes: 4 * GIB, processes: 1 }],
    };

    test("a holder of a service has its name behind its own", async () => {
      const page = telling({
        summaries: [summaryOf({ holders: { atMs: START_MS, list: [holder] } })],
        services: () => listReply([service({ states: ON, container: CONTAINER })]),
      });
      await open(page);
      expect(page.one("holder").children[0].textContent).toBe(`vLLM · service ${NAME}`);
    });

    test("\"Its run\" leads to the run of its holder, and is not there while none is seen", async () => {
      const [NOW_S, REF] = [START_MS / 1000, "3f9a0c51d2e7"];
      const run = {
        id: "c:one", ref: REF, kind: "container", container: CONTAINER, account: "root", own: false, engine: "vLLM", model: "example-org/example-embed",
        program: "python3", settings: [], enginePort: null, cards: [1], startedAtS: null, firstSeenS: NOW_S - 450, lastSeenS: NOW_S - 5, endedAtS: null,
        endedUnseen: false, peakMemoryBytes: null,
      };
      const link = (page) => page.all("detail-section").find((el) => el.dataset.section === "service-about").find("host-monitor-detail-link")[0];
      const page = await onDetail({
        summaries: [summaryOf({ holders: { atMs: START_MS, list: [holder] } })],
        runs: (rangeS) => reply(200, { fromS: NOW_S - rangeS, toS: NOW_S, runs: [run], truncated: false, unknown: [] }),
        service: () => oneReply(service({ states: ON, container: CONTAINER })),
      });
      expect([link(page).hidden, link(page).textContent]).toEqual([false, "Its run"]);
      await press(page, link(page));
      expect(page.state.places.at(-1)[0]).toMatchObject({ tab: "overview", detail: { kind: "run", ref: REF } });

      expect(link(await onDetail()).hidden).toBe(true);
    });

    test("one that the host has taken out has no button but a stop of what still runs, and says why", async () => {
      const definition = thing("taken-out");
      const off = await onDetail({ service: () => oneReply(service({ states: { ...OFF, definition } })) });
      expect([verbs(off), why(off)]).toEqual([[], "The host has taken this service out."]);
      const on = await onDetail({ service: () => oneReply(service({ states: { ...ON, definition } })) });
      expect([verbs(on), actions(on).find("host-monitor-detail-note").map((el) => el.textContent)]).toEqual([["Stop…"], ["The host has taken this service out."]]);
      expect(on.all("detail-section").find((el) => el.dataset.section === "service-state").textContent).toContain(
        "The host's operator has taken this service out: it cannot be started, and only the operator puts it back.",
      );
    });

    test("one that the host does not define: its name, one sentence, and nothing to press", async () => {
      const page = await onDetail({ service: () => oneReply(null) });
      expect([page.one("detail-title").textContent, page.one("detail-message").textContent]).toEqual([NAME, "The host defines no service with this name."]);
      expect([page.one("detail-message").hidden, page.all("detail-section"), verbs(page)]).toEqual([false, [], []]);
      // It is an answer all the same: the detail stays, and it is asked for again.
      await page.advance(15_000);
      await settled();
      expect([page.one("detail").hidden, page.state.askedService.length]).toEqual([false, 2]);
    });
  });

  describe("from the button to the result", () => {
    test("one press asks for one preview, however often it is pressed until the answer", async () => {
      const { slow, release } = later();
      const page = await onDetail({ look: () => slow });
      const start = verb(page, "start");
      start.fire("click");
      start.fire("click");
      await settled();
      expect([page.state.looks, line(page), verbs(page)]).toEqual([[NAME], "Asking the host what this would do.", []]);
      release(lookReply());
      await settled();
      expect([page.state.looks, page.state.acts]).toEqual([[NAME], []]);
      expect(heading(page).textContent).toBe(`What a start of ${NAME} would do`);
      expect(page.one("press-act").textContent).toBe(`Start ${NAME} now`);
      expect(page.all("ground").map((el) => el.dataset.mark)).toEqual(["met", "met"]);
    });

    test("the keyboard goes to the heading of the preview, never to the button that acts", async () => {
      const page = await onPreview();
      expect(page.doc.activeElement).toBe(heading(page));
    });

    test("nor is it taken from somebody who went on meanwhile", async () => {
      const { slow, release } = later();
      const page = await onDetail({ look: () => slow });
      await press(page, verb(page, "start"));
      page.one("detail-back").focus();
      release(lookReply());
      await settled();
      expect([isThere(page, "act"), page.doc.activeElement]).toEqual([true, page.one("detail-back")]);
    });

    test("one press sends one action: the button is off in the same turn", async () => {
      const { slow, release } = later();
      const page = await onPreview({ act: () => slow });
      const act = page.one("press-act");
      act.fire("click");
      // Nothing was awaited since the press.
      expect([page.state.acts, act.disabled, line(page), isThere(page, "cancel")]).toEqual([[ACT], true, "Asked for. The host is deciding.", false]);
      act.fire("click");
      await press(page, act);
      const asked = page.state.askedService.length;
      release(begunReply());
      await settled();
      act.fire("click");
      await settled();
      expect(page.state.acts).toEqual([ACT]);
      expect([line(page), page.doc.activeElement]).toEqual(["The host has begun it.", page.one("press-line")]);
      expect(page.state.askedService.length).toBe(asked + 1);
    });

    test("nothing but a press on that button sends an action", async () => {
      const others = [
        "detail-back", "press-cancel", "press-again", "press-line", "press-verb", "detail-heading", "detail-title", "detail-card", "ground", "tab",
        "line-cards", "menu-button", "menu-item", "resume", "press",
      ];
      for (const name of others) {
        const page = await onPreview();
        expect(isThere(page, "act")).toBe(true);
        for (const el of page.all(name)) {
          el.fire("click");
          for (const key of ["Enter", " ", "Escape"]) el.fire("keydown", { key });
        }
        await settled();
        expect([name, page.state.acts]).toEqual([name, []]);
      }
      const page = await onPreview();
      await page.advance(300_000);
      page.state.hidden = true;
      page.view.wake();
      page.state.hidden = false;
      page.view.wake();
      await settled();
      expect(page.state.acts).toEqual([]);
    });

    test("nor does a key that is held, the second click of a double click, or Enter right after the preview", async () => {
      const page = await onPreview();
      const act = page.one("press-act");
      const prevented = (event) => {
        let count = 0;
        act.fire("keydown", { ...event, preventDefault: () => (count += 1) });
        return count;
      };
      // Without its default a key makes no click.
      expect([prevented({ key: "Enter", repeat: true }), prevented({ key: " ", repeat: true }), prevented({ key: "Enter" })]).toEqual([1, 1, 0]);
      act.fire("click", { detail: 2 });
      page.doc.activeElement.fire("keydown", { key: "Enter" });
      await settled();
      expect(page.state.acts).toEqual([]);
      act.fire("click", { detail: 1 });
      act.fire("click", { detail: 2 });
      await settled();
      expect(page.state.acts).toEqual([ACT]);
    });

    test("a refusal has no button that acts, and says what stands against it", async () => {
      const refusal = decision("refuse", [
        ground("cards-note", { met: false, source: "note", cards: [0] }), ground("cards-idle", { met: null, source: "driver", seenAtMs: null, cards: [1] }),
      ]);
      const page = await onPreview({ look: () => lookReply(refusal) });
      expect(page.all("ground").map((el) => [el.dataset.mark, el.find("host-monitor-ground-word")[0].textContent])).toEqual([
        ["not-met", "Not met:"], ["not-looked-at", "Not looked at:"],
      ]);
      expect([isThere(page, "act"), isThere(page, "cancel"), isThere(page, "above")]).toEqual([false, true, true]);
      page.one("press-act").fire("click");
      await settled();
      expect(page.state.acts).toEqual([]);
    });

    test("a preview gets old by the page's clock: the button goes, and what takes its place has the keyboard", async () => {
      const page = await onDetail();
      await page.advance(1000);
      await press(page, verb(page, "start"));
      const act = page.one("press-act");
      act.focus();
      await page.advance(54_900);
      expect([isThere(page, "act"), isThere(page, "again")]).toEqual([true, false]);
      await page.advance(200);
      expect([isThere(page, "act"), isThere(page, "again"), page.one("press-again").textContent]).toEqual([false, true, "Look again"]);
      expect(page.doc.activeElement).toBe(page.one("press-again"));
      act.fire("click");
      await settled();
      expect([page.state.acts, page.state.looks.length]).toEqual([[], 1]);
      await press(page, page.one("press-again"));
      expect([page.state.looks.length, isThere(page, "act")]).toEqual([2, true]);
    });

    test("its age counts from the question, not from the answer", async () => {
      const { slow, release } = later();
      const page = await onDetail({ look: () => slow });
      await press(page, verb(page, "start"));
      await page.advance(6000);
      release(lookReply());
      await settled();
      await page.advance(48_900);
      expect([isThere(page, "act"), isThere(page, "again")]).toEqual([true, false]);
      await page.advance(200);
      expect([isThere(page, "act"), isThere(page, "again")]).toEqual([false, true]);
    });

    test("its acting button is off for the first half second: a press then sends nothing and leaves the preview as it is", async () => {
      const page = await onNewPreview();
      const act = page.one("press-act");
      await page.advance(100);
      expect([isThere(page, "act"), act.disabled]).toEqual([true, true]);
      await press(page, act);
      expect([page.state.acts, page.state.looks.length, isThere(page, "act"), isThere(page, "cancel"), line(page)]).toEqual([[], 1, true, true, ""]);
      await page.advance(500);
      // It was only enabled.
      expect([page.state.acts, act.disabled]).toEqual([[], false]);
      await press(page, act);
      await press(page, act);
      expect(page.state.acts).toEqual([ACT]);
    });

    test("a new look begins that half second again", async () => {
      const page = await onPreview();
      const act = page.one("press-act");
      expect(act.disabled).toBe(false);
      await page.advance(55_000);
      await press(page, page.one("press-again"));
      await page.advance(499);
      expect([isThere(page, "act"), act.disabled]).toEqual([true, true]);
      await press(page, act);
      expect(page.state.acts).toEqual([]);
      await page.advance(1);
      await press(page, act);
      expect(page.state.acts).toEqual([ACT]);
    });

    test("its timers go with it", async () => {
      const page = await onDetail();
      const before = page.state.timers.size;
      await press(page, verb(page, "start"));
      expect(page.state.timers.size).toBe(before + 2);
      await press(page, page.one("press-cancel"));
      expect(page.state.timers.size).toBe(before);
      await press(page, verb(page, "start"));
      page.view.close();
      expect(page.state.timers.size).toBe(0);
    });

    test("also when the computer's clock was set back, and a press before the page was drawn again sends nothing", async () => {
      const page = await onPreview();
      page.state.steadyAheadMs = 55_000;
      expect(isThere(page, "act")).toBe(true);
      page.one("press-act").fire("click");
      await settled();
      expect([page.state.acts, isThere(page, "act"), isThere(page, "again")]).toEqual([[], false, true]);
    });

    test("Escape is Cancel first, then the Monitor's own; both give the keyboard back to the button", async () => {
      for (const cancel of [(page) => heading(page).fire("keydown", { key: "Escape" }), (page) => page.one("press-cancel").fire("click")]) {
        const page = await onPreview();
        cancel(page);
        expect([page.state.backs, isThere(page, "act"), verbs(page), heading(page).textContent]).toEqual([0, false, ["Start…"], "What can be done"]);
        expect(page.doc.activeElement).toBe(verb(page, "start"));
        page.doc.activeElement.fire("keydown", { key: "Escape" });
        expect([page.state.backs, page.state.acts]).toEqual([1, []]);
      }
    });

    test("a preview whose answer comes after Back or Escape is dropped", async () => {
      for (const leave of [(page) => page.view.goTo({ tab: "overview" }), (page) => heading(page).fire("keydown", { key: "Escape" })]) {
        const { slow, release } = later();
        const page = await onDetail({ look: () => slow });
        await press(page, verb(page, "start"));
        leave(page);
        release(lookReply());
        await settled();
        await goTo(page, PLACE);
        expect([isThere(page, "act"), line(page), page.state.notices]).toEqual([false, "", []]);
      }
    });

    test("an action whose detail, or the whole Monitor, was left is told once by the notice, with the way back", async () => {
      for (const leave of [(page) => page.view.goTo({ tab: "overview" }), (page) => page.view.close()]) {
        const { slow, release } = later();
        const page = await onPreview({ act: () => slow });
        await press(page, page.one("press-act"));
        leave(page);
        release(begunReply());
        await settled();
        expect(page.state.notices).toEqual([{ text: `${NAME}: start asked for, the host has begun it`, action: "Show", place: PLACE }]);
        expect(page.state.acts).toEqual([ACT]);
      }
    });

    test("who comes back before the answer finds the action there, and no notice", async () => {
      const { slow, release } = later();
      const page = await onPreview({ act: () => slow });
      await press(page, page.one("press-act"));
      await goTo(page, { tab: "overview" });
      await goTo(page, PLACE);
      expect([line(page), verbs(page), page.one("press-act").disabled]).toEqual(["Asked for. The host is deciding.", [], true]);
      release(begunReply());
      await settled();
      expect([line(page), page.state.notices, page.state.acts]).toEqual(["The host has begun it.", [], [ACT]]);
    });

    test("an answer that meets a detail which is not drawn yet is told with the first summary", async () => {
      const [answered, summary] = [later(), later()];
      const page = await onPreview({ act: () => answered.slow, summaries: [summaryOf(), () => summary.slow] });
      await press(page, page.one("press-act"));
      page.view.close();
      await open(page, { place: { ...PLACE, rangeS: 900, mode: "summary", figure: "power" } });
      expect(page.all("press")).toEqual([]);
      answered.release(begunReply());
      await settled();
      summary.release(summaryOf());
      await settled();
      expect([line(page), page.state.notices, page.state.acts]).toEqual(["The host has begun it.", [], [ACT]]);
    });

    test("what became of it is told with the answers about the service, until it is final", async () => {
      const going = service({ states: { ...ON, instance: thing("starting"), model: thing("loading") }, operations: [operation("going")] });
      const ready = service({ states: ON, operations: [operation("done", { endedAtMs: START_MS + 45_000 })] });
      const page = await onPreview({ service: (_name, count) => oneReply([service(), going, ready][count - 1] ?? ready) });
      await press(page, page.one("press-act"));
      expect([line(page), verbs(page)]).toEqual(["The host has begun it.", ["Stop…"]]);
      await page.advance(15_000);
      await settled();
      expect([line(page), verbs(page)]).toEqual([expect.stringMatching(/^It got ready at \d\d:\d\d:\d\d\.$/), ["Stop…", "Restart…"]]);
      expect(page.state.acts).toEqual([ACT]);
    });

    test("an answer that got lost is told as not known, without a button to press again", async () => {
      for (const lost of [() => reply(202, { result: "not-known", service: service({ asked: { verb: "start", sinceMs: START_MS } }) }), () => Promise.reject(new Error("no answer"))]) {
        const asked = service({ asked: { verb: "start", sinceMs: START_MS } });
        const page = await onPreview({ act: lost, service: (_name, count) => oneReply(count === 1 ? service() : asked) });
        await press(page, page.one("press-act"));
        expect(line(page)).toStartWith("The host gave no answer. Whether it began is not known yet.");
        expect([isThere(page, "again"), verbs(page), page.state.acts]).toEqual([false, ["Stop…"], [ACT]]);
      }
    });

    test("a press without an answer and without a trace did not begin, once 70 seconds have passed", async () => {
      const act = () => Promise.reject(new Error("no answer"));
      const page = await onPreview({ act });
      await press(page, page.one("press-act"));
      await page.advance(60_000);
      await settled();
      expect(line(page)).toStartWith("The host gave no answer. Whether it began is not known yet.");
      await page.advance(15_000);
      await settled();
      expect([line(page), page.state.acts]).toEqual(["It did not begin. Nothing was started or ended.", [ACT]]);

      const cut = await onPreview({ act, service: () => oneReply(service(), { trailCut: true }) });
      await press(cut, cut.one("press-act"));
      await cut.advance(75_000);
      await settled();
      expect([line(cut), verbs(cut), cut.state.acts]).toEqual(["Whether it began can no longer be told. Look at its state above.", ["Start…"], [ACT]]);
    });

    test("its row is found also where the preview was long on its way", async () => {
      const { slow, release } = later();
      const row = { id: LOOK_ID, atMs: START_MS + 600, verb: "start", who: "User A", outcome: "going", reason: null, endedAtMs: null };
      const page = await onDetail({
        look: () => slow, act: () => Promise.reject(new Error("no answer")),
        service: (_name, count) => oneReply(service(), { trail: count === 1 ? [] : [row] }),
      });
      await press(page, verb(page, "start"));
      await page.advance(4000);
      release(lookReply());
      await settled();
      await page.advance(500);
      await press(page, page.one("press-act"));
      await page.advance(75_000);
      await settled();
      expect([line(page), page.state.acts]).toEqual([expect.stringMatching(/^The host gave no answer\./), [ACT]]);
    });

    test("while nothing newer is known of the service than before the answer, no button goes by it", async () => {
      const { slow, release } = later();
      const page = await onPreview({ act: () => reply(500, {}), service: (_name, count) => (count === 1 ? oneReply() : slow) });
      await press(page, page.one("press-act"));
      expect(verbs(page)).toEqual([]);
      release(oneReply());
      await settled();
      // The server does not know of the press either, so it can still be on its way.
      expect(verbs(page)).toEqual([]);
      await page.advance(75_000);
      await settled();
      expect([line(page), verbs(page)]).toEqual(["It did not begin. Nothing was started or ended.", ["Start…"]]);
    });

    test("a preview goes by its own mode and its own service, not by those of the detail before it", async () => {
      const look = async () => {
        const body = await lookReply().json();
        return reply(200, { ...body, mode: "example", service: service({ model: "example-org/other-model" }) });
      };
      const page = await onPreview({ look });
      const texts = page.one("detail").textContent;
      expect(texts).toContain("This is example data. Nothing on this server is started or stopped.");
      expect(texts).toContain("example-org/other-model");
      expect(texts).not.toContain("example-org/example-embed");
    });

    test("a refusal by the grounds of now shows them and offers another look", async () => {
      const refused = reply(409, { result: "refused", reason: "grounds", error: "Refused", decision: decision("refuse", [ground("not-running", { met: false })]) });
      const page = await onPreview({ act: () => refused });
      await press(page, page.one("press-act"));
      expect(line(page)).toBe("Refused: something changed since you looked. Nothing was started.");
      expect([page.all("ground").map((el) => el.dataset.mark), isThere(page, "act")]).toEqual([["not-met"], false]);
      await press(page, page.one("press-again"));
      expect([page.state.looks.length, page.state.acts, isThere(page, "act")]).toEqual([2, [ACT], true]);
    });

    test("a refused action or look does not end the Monitor", async () => {
      const refused = () => reply(403, { error: "No", reason: "may_not_act" });
      const looked = await onPreview({ look: refused });
      expect([line(looked), looked.state.acts]).toEqual([expect.stringMatching(/^You can see the services here\./), []]);
      const acted = await onPreview({ act: refused });
      await press(acted, acted.one("press-act"));
      expect(line(acted)).toMatch(/^You can see the services here\./);
    });
  });

  describe("who may, and pauses", () => {
    test("who may only look has one sentence and no button", async () => {
      const page = await onDetail({ service: () => oneReply(service(), { may: { act: false, whyNot: "role" } }) });
      expect([verbs(page), why(page)]).toEqual([[], expect.stringMatching(/^You can see the services here\./)]);
    });

    test("a pause by the file closes an open preview and leaves one sentence, but an answer under way is told", async () => {
      const page = await onPreview({ summaries: [summaryOf(), byFile()] });
      await page.advance(5000);
      expect([isThere(page, "act"), verbs(page), heading(page).textContent]).toEqual([false, [], "What can be done"]);
      expect(why(page)).toStartWith("The host pauses DeckTerm.");
      page.one("press-act").fire("click");
      await settled();
      expect(page.state.acts).toEqual([]);

      const { slow, release } = later();
      const sent = await onPreview({ summaries: [summaryOf(), byFile()], act: () => slow });
      await press(sent, sent.one("press-act"));
      await sent.advance(5000);
      expect(line(sent)).toBe("Asked for. The host is deciding.");
      release(begunReply());
      await settled();
      expect([line(sent), sent.state.acts]).toEqual(["The host has begun it.", [ACT]]);
    });

    test("in it the list has its one sentence; by the switch it goes on, without buttons in the detail", async () => {
      const file = telling({ summaries: [byFile()] });
      await open(file);
      expect([file.all("defined"), file.one("production-sentence").textContent]).toEqual([[], "The services are not read while the host pauses."]);

      const page = await onDetail({ summaries: [bySwitch()] });
      expect([page.all("defined").length, verbs(page)]).toEqual([1, []]);
      expect(why(page)).toStartWith("GPU sampling is paused on this page.");
    });

    test("a preview that comes in a pause is not shown", async () => {
      const { slow, release } = later();
      const page = await onDetail({ summaries: [summaryOf(), byFile()], look: () => slow });
      await press(page, verb(page, "start"));
      await page.advance(5000);
      release(lookReply());
      await settled();
      expect([isThere(page, "act"), line(page)]).toEqual([false, ""]);
    });
  });
});

test("a part of the view that did not load is named", () => {
  const source = readFileSync(new URL("./host-monitor-view.js", import.meta.url), "utf8");
  const page = { HostMonitorData: {}, HostMonitorTabs: {}, HostMonitorOverview: {}, HostMonitorDetail: {}, HostMonitorViewParts: { dom: () => ({}) } };
  // As classic scripts have it: no module and no require.
  new Function("window", "module", "require", source)(page, undefined, undefined);
  const make = () => page.HostMonitorView.createHostMonitorView({ root: { ownerDocument: {} }, createChart: () => null });
  expect(make).toThrow('The part "charts" of the Monitor\'s view did not load');
});

// The window around the view gives the keyboard to its first control: not to a tab that
// is not the chosen one, which the Tab key passes by.
test("the first control of a panel is one the Tab key stops at", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const start = app.indexOf("\n  focusFirstPanelControl(");
  const source = app.slice(start + 1, app.indexOf("\n  }\n", start) + 4);
  const { focusFirstPanelControl } = new Function(`return ({${source}});`)();
  const focused = [];
  const control = (name, { tabIndex = 0, hidden = false, boxes = 1 } = {}) => ({
    tabIndex, hidden, getClientRects: () => ({ length: boxes }), focus: () => focused.push(name),
  });
  const first = (...controls) => focusFirstPanelControl({ querySelectorAll: () => controls });
  first(control("Overview", { tabIndex: -1 }), control("Runs", { hidden: true }), control("earlier", { boxes: 0 }), control("Server"), control("range"));
  expect(focused).toEqual(["Server"]);
  first(control("Overview", { tabIndex: -1 }));
  first();
  expect(focused).toEqual(["Server"]);
});
