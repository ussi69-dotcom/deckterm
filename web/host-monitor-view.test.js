import { describe, expect, test } from "bun:test";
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
const paused = (overrides = {}) =>
  answer({
    quiet: true,
    quietState: "on",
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
    this.style = {};
    this.listeners = {};
    this.className = "";
    this.text = "";
    this.title = "";
    this.value = "";
    this.hidden = false;
    this.disabled = false;
    this.scrollTop = 0;
    this.scrolledInto = 0;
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
    for (const node of nodes) node.parent = this;
    this.children.push(...nodes);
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
  scrollIntoView() {
    this.scrolledInto += 1;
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

// summaries, quietReplies: taken in order, the last one repeats; each may be a
// function, an Error or a promise. Time moves only by advance().
function harness({ summaries = [reply(200, answer())], history = null, quietReplies = [] } = {}) {
  const state = {
    nowMs: START_MS + 3000,
    hidden: false,
    timers: new Map(),
    summaries: 0,
    asked: [],
    quiet: [],
    charts: [],
    states: [],
    signals: [],
  };
  const doc = { activeElement: null, createElement: (tag) => new FakeElement(tag, doc) };
  const root = doc.createElement("div");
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
    isHidden: () => state.hidden,
    onState: (line) => state.states.push(line),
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
  const one = (name) => root.find("host-monitor-" + name)[0];
  const all = (name) => root.find("host-monitor-" + name);
  const panel = (series) => all("panel").find((el) => el.dataset.series === series);
  const click = async (el) => {
    el.fire("click");
    await settle();
  };
  const open = async (options) => {
    view.open(options);
    await settle();
  };
  const rangeButton = (label) => all("range").find((el) => el.textContent === label);
  const chartOf = (series) => state.charts.find((chart) => panel(series).contains(chart.el));
  return { state, doc, root, view, advance, one, all, panel, click, open, rangeButton, chartOf };
}

const SERVER_KEYS = ["host.cpu", "host.mem", "host.load"];
const cardKeys = (...cards) =>
  ["util", "mem", "temp", "power"].flatMap((figure) => cards.map((index) => `gpu.${index}.${figure}`));

describe("asking the server", () => {
  test("the summary first, then 15 minutes of history for the cards it names", async () => {
    const { state, open } = harness();
    await open();
    expect(state.summaries).toBe(1);
    expect(state.asked).toEqual([[900, [...cardKeys(0, 1), ...SERVER_KEYS]]]);
  });

  test("both again every sample interval, one request at a time", async () => {
    const { state, open, advance } = harness();
    await open();
    await advance(15_000);
    expect(state.summaries).toBe(4);
    expect(state.asked.length).toBe(4);
  });

  test("the pace is the server's own interval, from its first answer on", async () => {
    const slow = harness({ summaries: [reply(200, answer({ intervalMs: 20_000 }))] });
    await slow.open();
    await slow.advance(19_000);
    expect(slow.state.summaries).toBe(1);
    await slow.advance(1000);
    expect(slow.state.summaries).toBe(2);
    await slow.advance(20_000);
    expect(slow.state.summaries).toBe(3);

    // The first pause was planned before the server had said its interval.
    const fast = harness({ summaries: [reply(200, answer({ intervalMs: 1000 }))] });
    await fast.open();
    await fast.advance(1000);
    expect([fast.state.summaries, fast.state.asked.length]).toEqual([2, 2]);
    await fast.advance(2000);
    expect([fast.state.summaries, fast.state.asked.length]).toEqual([4, 4]);
    expect(fast.state.timers.size).toBe(1);
  });

  test("minutes are asked for every minute, quarters every five", async () => {
    const { state, open, advance, click, rangeButton } = harness();
    await open();
    for (const [label, seconds, refreshMs] of [
      ["24 h", 86_400, 60_000],
      ["7 d", 604_800, 300_000],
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

  test("eight cards make three requests", async () => {
    const { state, open } = harness({ summaries: [reply(200, answer({ gpus: range(8, (i) => card(i)) }))] });
    await open();
    expect(state.asked.map(([, keys]) => keys.length)).toEqual([16, 16, 3]);
  });

  test("a hidden page asks nothing, and at once what is due when it is seen again", async () => {
    const { state, view, open, advance, click, rangeButton } = harness();
    const wake = async () => {
      view.wake();
      await settle();
    };
    // Nothing is open yet.
    await wake();
    expect([state.summaries, state.timers.size]).toEqual([0, 0]);
    await open();
    await click(rangeButton("30 d"));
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
    const { state, view, open } = harness({ summaries: [slow, reply(200, answer()), reply(403, {})] });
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
    const { state, open, advance } = harness({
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
    const { state, open, click, rangeButton, chartOf } = harness({
      history: (keys, _range, count) =>
        count === 1 ? slow : reply(200, { t: [7], stepS: 60, series: keys.map((key) => ({ key, avg: [1] })) }),
    });
    await open();
    await click(rangeButton("6 h"));
    expect(state.signals[1].aborted).toBe(true);
    release(reply(200, { t: [1], stepS: 6, series: [] }));
    await settle();
    expect(chartOf("host.cpu").inputs.map((input) => input.t)).toEqual([[7]]);
  });

  test("closing ends every timer and request, destroys the charts and empties the container", async () => {
    let release;
    const slow = new Promise((resolve) => {
      release = resolve;
    });
    const { state, root, view, open, advance } = harness({ history: () => slow });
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
    const { state, open, panel, all } = harness();
    await open();
    await open({ series: "host.mem" });
    expect(state.summaries).toBe(1);
    expect(all("panel").length).toBe(7);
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
    const first = harness({ history: () => reply(403, {}) });
    await first.open();
    expect(first.root.textContent).toBe("The Monitor is not available for this sign-in.");
    const second = harness({ summaries: [reply(200, paused())], quietReplies: [reply(403, {})] });
    await second.open();
    await second.click(second.one("quiet-button"));
    expect(second.root.textContent).toBe("The Monitor is not available for this sign-in.");
  });
});

describe("cards, summary and one card", () => {
  test("a click on a tile picks the card for the four GPU charts, a second one goes back", async () => {
    const { state, open, all, click, chartOf, one } = harness();
    await open();
    const pressed = () => all("tile").map((tile) => tile.getAttribute("aria-pressed"));
    expect(pressed()).toEqual(["false", "false"]);
    state.asked.length = 0;
    await click(all("tile")[1]);
    expect(pressed()).toEqual(["false", "true"]);
    expect(one("mode").value).toBe("1");
    expect(state.asked).toEqual([[900, [...cardKeys(1), ...SERVER_KEYS]]]);
    expect(chartOf("gpus.temp").inputs.at(-1).series.map((line) => line.key)).toEqual(["gpu.1.temp"]);
    expect(chartOf("host.cpu").inputs.at(-1).series.map((line) => line.key)).toEqual(["host.cpu"]);
    await click(all("tile")[1]);
    expect(pressed()).toEqual(["false", "false"]);
    expect(one("mode").value).toBe("cards");
    expect(state.asked.at(-1)).toEqual([900, [...cardKeys(0, 1), ...SERVER_KEYS]]);
  });

  test("the choice above the charts does the same, and offers one line for all cards", async () => {
    const { state, open, one, chartOf, panel } = harness();
    await open();
    const select = one("mode");
    expect(select.children.map((option) => [option.value, option.textContent])).toEqual([
      ["cards", "Cards"],
      ["summary", "Summary"],
      ["0", "GPU 0"],
      ["1", "GPU 1"],
    ]);
    select.value = "summary";
    select.fire("change");
    await settle();
    expect(state.asked.at(-1)[1]).toEqual(["gpus.util", "gpus.mem", "gpus.temp", "gpus.power", ...SERVER_KEYS]);
    expect(chartOf("gpus.util").inputs.at(-1).series.map((line) => line.key)).toEqual(["gpus.util"]);
    select.value = "0";
    select.fire("change");
    await settle();
    expect(panel("gpus.util").find("host-monitor-panel-value")[0].textContent).toBe("GPU 0 · 0%");
  });

  test("hover or focus on a tile brings its lines forward in all four charts", async () => {
    const { open, all, chartOf } = harness();
    await open();
    const tile = all("tile")[1];
    tile.fire("mouseenter");
    for (const figure of ["util", "mem", "temp", "power"]) {
      expect(chartOf("gpus." + figure).highlights).toEqual([`gpu.1.${figure}`]);
    }
    expect(chartOf("host.cpu").highlights).toEqual([]);
    tile.fire("mouseleave");
    expect(chartOf("gpus.util").highlights).toEqual(["gpu.1.util", null]);
    tile.focus();
    expect(chartOf("gpus.util").highlights.at(-1)).toBe("gpu.1.util");
    tile.fire("blur");
    expect(chartOf("gpus.util").highlights.at(-1)).toBeNull();
  });

  test("cards with limits of their own: the highlighted card's limit is drawn", async () => {
    const { open, all, chartOf, panel } = harness({
      summaries: [reply(200, answer({ gpus: [card(0), card(1, { powerLimitW: 250 })] }))],
    });
    await open();
    const named = () => panel("gpus.power").find("host-monitor-limit")[0];
    expect(chartOf("gpus.power").inputs.at(-1).limits).toEqual([]);
    expect(named().hidden).toBe(true);
    all("tile")[1].fire("mouseenter");
    expect(chartOf("gpus.power").inputs.at(-1)).toMatchObject({
      limits: [{ value: 250, label: "" }],
      highlight: "gpu.1.power",
    });
    expect([named().hidden, named().textContent]).toEqual([false, "GPU 1: limit 250 W"]);
    all("tile")[1].fire("mouseleave");
    expect(chartOf("gpus.power").inputs.at(-1)).toMatchObject({ limits: [], highlight: null });
  });

  test("a refresh while a card is highlighted leaves the server's lines as they are", async () => {
    const { open, all, chartOf, advance } = harness();
    await open();
    all("tile")[1].fire("mouseenter");
    await advance(5000);
    expect(chartOf("gpus.util").inputs.at(-1).highlight).toBe("gpu.1.util");
    for (const series of SERVER_KEYS) expect(chartOf(series).inputs.at(-1).highlight).toBeNull();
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
  const lines = ({ all }) => all("tile-holder").map((el) => el.textContent);
  const rowsOf = ({ all }) => all("holder");
  const seenText = (el) => (el.children.length ? el.children.filter(({ hidden }) => !hidden).map(seenText).join("") : el.textContent);
  const cells = (row) => row.children.map(seenText);
  const lit = (elements) => elements.map((el) => el.dataset.lit === "true");

  test("a line in every tile and a row per holder", async () => {
    const page = harness({ summaries: [held(engine(), script())] });
    await page.open();
    expect(lines(page)).toEqual(["vLLM · example-model-70b", "vLLM · example-model-70b", "python · demo", "Free"]);
    expect(page.all("tile-holder")[0].title).toBe("vLLM · example-org/example-model-70b");
    expect(page.all("tile")[0].getAttribute("aria-label")).toContain("held by vLLM · example-org/example-model-70b.");
    expect(page.all("tile")[3].getAttribute("aria-label")).toContain(", free.");
    expect(page.one("holders").hidden).toBe(false);
    expect(page.all("holder-head").map((el) => el.textContent)).toEqual([
      "Holder", "Model", "Cards", "Memory", "Account", "Container", "Running", "Settings",
    ]);
    expect(rowsOf(page).map(cells)).toEqual([
      ["vLLM", "example-org/example-model-70b", "●GPU 041 GiB■GPU 140 GiB", "81 GiB", "root", "3f2a9c1d7b4e", "12 min", "port8000"],
      ["python", "n/a", "▲GPU 26 GiB", "6 GiB", "demoyou", "–", "12 min", ""],
    ]);
    expect(page.all("holder-own").map((el) => el.hidden)).toEqual([true, false]);
    // The full name where the cell cuts it.
    expect(page.all("holder-model")[0].title).toBe("example-org/example-model-70b");
  });

  test("a server that does not send the field: no line and no table", async () => {
    const page = harness();
    await page.open();
    expect(page.all("tile-held").map((el) => el.hidden)).toEqual([true, true]);
    expect(page.all("tile")[0].getAttribute("aria-label")).not.toContain("held");
    expect(page.one("holders").hidden).toBe(true);
  });

  test("not known: n/a in the tiles; nobody: Free; no table for either", async () => {
    for (const [summaryReply, text] of [[notKnown, "n/a"], [held(), "Free"]]) {
      const page = harness({ summaries: [summaryReply] });
      await page.open();
      expect(lines(page)).toEqual([text, text, text, text]);
      expect(page.all("tile-held").some((el) => el.hidden)).toBe(false);
      expect(page.one("holders").hidden).toBe(true);
    }
  });

  test("memory in use or a busy card without a process: the tile says so instead of Free", async () => {
    const used = [{ ...gpus[0], memoryUsedBytes: 44 * GIB }, gpus[1], { ...gpus[2], utilPercent: 95 }];
    const page = harness({ summaries: [reply(200, answer({ gpus: used, holders: { atMs: START_MS, list: [] } }))] });
    await page.open();
    expect(lines(page)).toEqual(["No process listed", "Free", "No process listed"]);
    expect(page.all("tile-holder")[2].title).toBe("This card is in use, but no process is listed for it.");
    expect(page.all("tile")[2].getAttribute("aria-label")).toContain(", in use, but no process is listed.");
  });

  test("a refresh keeps the rows and changes only their text", async () => {
    const later = engine({ cards: [{ index: 0, memoryUsedBytes: 43 * GIB, processes: 1 }, { index: 1, memoryUsedBytes: 40 * GIB, processes: 1 }] });
    const page = harness({ summaries: [held(engine(), script()), held(script(), later)] });
    await page.open();
    const before = rowsOf(page);
    const parts = before[0].children.flatMap((cell) => [cell, ...cell.children]);
    await page.advance(5000);
    expect(rowsOf(page)).toEqual(before);
    expect(rowsOf(page).every((row, i) => row === before[i])).toBe(true);
    expect(before[0].children.flatMap((cell) => [cell, ...cell.children]).every((el, i) => el === parts[i])).toBe(true);
    expect(page.all("holder-card-memory").map((el) => el.textContent)).toEqual(["43 GiB", "40 GiB", "6 GiB"]);
  });

  test("cards and settings that change are drawn again", async () => {
    const moved = engine({
      settings: [{ name: "port", value: "8001" }],
      cards: [{ index: 3, memoryUsedBytes: 5 * GIB, processes: 1 }],
    });
    const page = harness({ summaries: [held(engine()), held(moved)] });
    await page.open();
    await page.advance(5000);
    expect(cells(rowsOf(page)[0])[2]).toBe("◆GPU 35 GiB");
    expect(cells(rowsOf(page)[0])[7]).toBe("port8001");
    expect(lines(page)[0]).toBe("Free");
  });

  test("a holder that ended loses its row and frees its card; the others stay in place", async () => {
    const page = harness({ summaries: [held(engine(), script()), held(script()), held()] });
    await page.open();
    const kept = rowsOf(page)[1];
    rowsOf(page)[0].fire("mouseenter");
    expect(lit(page.all("tile"))).toEqual([true, true, false, false]);
    await page.advance(5000);
    expect(rowsOf(page)).toHaveLength(1);
    expect(rowsOf(page)[0]).toBe(kept);
    expect(lines(page)).toEqual(["Free", "Free", "python · demo", "Free"]);
    // No page says "the pointer left" for a row that is gone.
    expect(lit(page.all("tile"))).toEqual([false, false, false, false]);
    await page.advance(5000);
    expect(page.one("holders").hidden).toBe(true);
  });

  test("a new holder takes its place without moving the others", async () => {
    const page = harness({ summaries: [held(script()), held(engine(), script())] });
    await page.open();
    const [kept] = rowsOf(page);
    await page.advance(5000);
    expect(rowsOf(page).map((row) => cells(row)[0])).toEqual(["vLLM", "python"]);
    expect(rowsOf(page)[1]).toBe(kept);
  });

  test("a tile points at its holders' rows, by hover and by focus", async () => {
    const shared = script({ cards: [{ index: 1, memoryUsedBytes: GIB, processes: 1 }] });
    const page = harness({ summaries: [held(engine(), shared)], history: () => new Promise(() => {}) });
    await page.open();
    const tiles = page.all("tile");
    const seen = () => lit(rowsOf(page));
    expect(page.all("tile-holder")[1].textContent).toBe("2 holders");
    tiles[0].fire("mouseenter");
    expect(seen()).toEqual([true, false]);
    // A refresh leaves it.
    await page.advance(5000);
    expect(seen()).toEqual([true, false]);
    tiles[0].fire("mouseleave");
    expect(seen()).toEqual([false, false]);
    tiles[1].focus();
    expect(seen()).toEqual([true, true]);
    tiles[1].fire("blur", {}, false);
    tiles[3].fire("mouseenter");
    expect(seen()).toEqual([false, false]);
  });

  test("a row points at its cards' tiles, by hover and by focus", async () => {
    const page = harness({ summaries: [held(engine(), script())] });
    await page.open();
    const [first, second] = rowsOf(page);
    const seen = () => lit(page.all("tile"));
    first.fire("mouseenter");
    expect(seen()).toEqual([true, true, false, false]);
    first.fire("mouseleave");
    expect(seen()).toEqual([false, false, false, false]);
    expect(second.tabIndex).toBe(0);
    second.focus();
    expect(seen()).toEqual([false, false, true, false]);
    second.fire("blur", {}, false);
    expect(seen()).toEqual([false, false, false, false]);
  });

  test("a confirmed pause takes the list away before the next summary comes", async () => {
    const page = harness({
      summaries: [held(engine()), new Promise(() => {})],
      quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
    });
    await page.open();
    await page.click(page.one("quiet-button"));
    await page.click(page.one("confirm-pause"));
    expect(lines(page)).toEqual(["n/a", "n/a", "n/a", "n/a"]);
    expect(page.one("holders").hidden).toBe(true);
  });

  test("a pause on a server that does not send the field adds no line", async () => {
    const page = harness({
      summaries: [reply(200, answer()), new Promise(() => {})],
      quietReplies: [reply(200, { quiet: true, quietState: "on", quietSinceMs: START_MS })],
    });
    await page.open();
    await page.click(page.one("quiet-button"));
    await page.click(page.one("confirm-pause"));
    expect(page.all("tile-held").map((el) => el.hidden)).toEqual([true, true]);
  });

  test("a card missing from the reading is not called free", async () => {
    const fewer = reply(200, answer({ gpus: gpus.slice(0, 3), holders: { atMs: START_MS, list: [] } }));
    const page = harness({ summaries: [held(), fewer] });
    await page.open();
    await page.advance(5000);
    expect(lines(page)).toEqual(["Free", "Free", "Free", "n/a"]);
  });

  test("an old list says when it was read", async () => {
    const page = harness({ summaries: [held(engine()), new Error("no answer")] });
    await page.open();
    expect(page.one("holders-note").textContent).toBe("");
    await page.advance(15_000);
    expect(page.one("view").dataset.state).toBe("stale");
    expect(page.one("holders").hidden).toBe(false);
    expect(page.one("holders-note").textContent).toMatch(/^Last read \d\d:\d\d:\d\d$/);
  });

  test("an enlarged panel hides the table with the tiles", async () => {
    const page = harness({ summaries: [held(engine())] });
    await page.open();
    const enlarge = page.panel("gpus.power").find("host-monitor-enlarge")[0];
    await page.click(enlarge);
    await page.advance(5000);
    expect(page.one("holders").hidden).toBe(true);
    await page.click(enlarge);
    expect(page.one("holders").hidden).toBe(false);
  });
});

describe("ranges and the cursor", () => {
  test("the range is a group of buttons on wide windows and a menu on narrow ones, kept in step", async () => {
    const { state, open, one, all, click, rangeButton } = harness();
    await open();
    expect(one("ranges").getAttribute("role")).toBe("radiogroup");
    const checked = () => all("range").filter((el) => el.getAttribute("aria-checked") === "true").map((el) => el.textContent);
    expect(all("range").length).toBe(7);
    expect(checked()).toEqual(["15 min"]);
    await click(rangeButton("1 h"));
    expect(checked()).toEqual(["1 h"]);
    expect(one("range-menu").value).toBe("3600");
    one("range-menu").value = "300";
    one("range-menu").fire("change");
    await settle();
    expect(checked()).toEqual(["5 min"]);
    expect(state.asked.at(-1)[0]).toBe(300);
    // One stop for the Tab key; the arrows move inside the group.
    expect(all("range").map((el) => el.tabIndex)).toEqual([0, -1, -1, -1, -1, -1, -1]);
    all("range")[0].fire("keydown", { key: "ArrowLeft" });
    await settle();
    expect(checked()).toEqual(["30 d"]);
  });

  test("the step of the answer in words", async () => {
    const { open, one, click, rangeButton } = harness({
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
    const { open, advance, all, click, rangeButton, chartOf } = harness({
      history: (keys) => reply(200, { t: [1], stepS: 6, series: keys.map((key) => ({ key, avg: [load] })) }),
    });
    await open();
    const tops = () => ["gpus.power", "host.load"].map((series) => chartOf(series).inputs.at(-1).yMax);
    expect(tops()).toEqual([4400, 4400]);
    load = 2000;
    await advance(5000);
    expect(tops()).toEqual([4400, 4400]);
    // One card alone: other lines in the GPU panels, the same in the server's.
    await click(all("tile")[1]);
    expect(tops()).toEqual([2200, 4400]);
    await click(rangeButton("5 min"));
    expect(tops()).toEqual([2200, 2200]);
  });

  test("one cursor for all legends; without it they show the newest values", async () => {
    const { open, one, panel, chartOf } = harness();
    await open();
    const legend = (series) => panel(series).find("host-monitor-legend-value").map((el) => el.textContent);
    expect(legend("gpus.temp")).toEqual(["3 °C", "3 °C"]);
    expect(one("time").textContent).toBe("Values now");
    chartOf("host.cpu").onCursor(START_MS / 1000 - 12, 0);
    expect(legend("gpus.temp")).toEqual(["1 °C", "1 °C"]);
    expect(legend("host.cpu")).toEqual(["1%"]);
    expect(one("time").textContent).toMatch(/^\d\d:\d\d:\d\d$/);
    // The value now stays the value now.
    expect(panel("gpus.temp").find("host-monitor-panel-value")[0].textContent).toBe("Hottest 51 °C · GPU 1");
    chartOf("host.cpu").onCursor(null, null);
    expect(legend("gpus.temp")).toEqual(["3 °C", "3 °C"]);
    expect(one("time").textContent).toBe("Values now");
  });
});

describe("one panel over the whole area", () => {
  test("its button enlarges it and brings it back, with the scroll position and the focus", async () => {
    const { open, one, all, panel, click, chartOf, doc } = harness();
    await open();
    one("view").scrollTop = 240;
    const button = panel("gpus.power").find("host-monitor-enlarge")[0];
    expect(button.getAttribute("aria-label")).toBe("Enlarge Power");
    await click(button);
    expect(all("panel").filter((el) => !el.hidden)).toEqual([panel("gpus.power")]);
    expect(one("tiles").hidden).toBe(true);
    expect(one("server").hidden).toBe(true);
    expect(one("view").scrollTop).toBe(0);
    expect(button.getAttribute("aria-label")).toBe("Back to all charts");
    expect(chartOf("gpus.power").resized).toBe(1);
    // A chart nobody sees does not move the cursor of the one in view.
    chartOf("gpus.temp").onCursor(START_MS / 1000 - 12, 0);
    expect(one("time").textContent).toBe("Values now");
    await click(button);
    expect(all("panel").some((el) => el.hidden)).toBe(false);
    expect(one("tiles").hidden).toBe(false);
    expect(one("view").scrollTop).toBe(240);
    expect(doc.activeElement).toBe(button);
  });

  test("Escape brings it back and does not close the window; without a panel it is the window's", async () => {
    const { open, one, panel, click } = harness();
    await open();
    await click(panel("host.load").find("host-monitor-enlarge")[0]);
    expect(one("gpu-panels").hidden).toBe(true);
    expect(one("view").fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect(one("gpu-panels").hidden).toBe(false);
    expect(one("view").fire("keydown", { key: "Escape" }).stopped).toBe(false);
  });
});

describe("the panel a toolbar figure leads to", () => {
  test("is scrolled to and outlined for a moment", async () => {
    const { open, panel, advance, view } = harness();
    await open({ series: "gpus.temp" });
    expect(panel("gpus.temp").scrolledInto).toBe(1);
    expect(panel("gpus.temp").classList.contains("is-called")).toBe(true);
    view.focusSeries("host.cpu");
    expect(panel("gpus.temp").classList.contains("is-called")).toBe(false);
    expect(panel("host.cpu").classList.contains("is-called")).toBe(true);
    await advance(2000);
    expect(panel("host.cpu").classList.contains("is-called")).toBe(false);
    view.focusSeries("nothing");
  });

  test("leaves an enlarged panel first", async () => {
    const { open, panel, click, view } = harness();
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
      const { doc, open, one, panel, click } = harness({ summaries: [slow] });
      await open();
      await click(panel(series).find("host-monitor-enlarge")[0]);
      const elsewhere = doc.createElement("textarea");
      elsewhere.focus();
      release(reply(200, answer({ provider: "none", gpus: [], atMs: null })));
      await settle();
      expect(one("view").dataset.enlarged).toBe(String(!left));
      expect(one("gpu-panels").hidden).toBe(true);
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
    const button = h.one("quiet-button");
    expect(button.textContent).toBe("Pause GPU sampling");
    expect(h.one("confirm").hidden).toBe(true);
    await h.click(button);
    expect(h.state.quiet).toEqual([]);
    expect(h.one("confirm").hidden).toBe(false);
    expect(h.one("confirm-text").textContent).toBe(
      "This pauses GPU readings for everyone and leaves a gap in the history. The server's own figures go on.",
    );
    expect(h.doc.activeElement).toBe(h.one("confirm-cancel"));
    await h.click(h.one("confirm-pause"));
    expect(h.state.quiet).toEqual([true]);
    expect(h.one("confirm").hidden).toBe(true);
    expect(button.disabled).toBe(true);
    // Nothing is called paused before the server says so.
    expect(h.one("state-text").textContent).toBe("Live · 3 s ago");
    release(done());
    await settle();
    expect(button.disabled).toBe(false);
    expect(button.textContent).toBe("Resume GPU sampling");
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.state.summaries).toBe(2);
  });

  const loaded = answer({ gpus: [card(0, { utilPercent: 100 }), card(1)], totals: { ...answer().totals, utilPercent: 55 } });
  const pauseWith = async (quietAnswer) => {
    // The summary asked for after the switch does not come.
    const h = harness({ summaries: [reply(200, loaded), new Promise(() => {})], quietReplies: [quietAnswer] });
    await h.open();
    const drawn = {
      busy: () => h.all("tile-busy").map((el) => el.textContent),
      values: () => h.all("panel-value").map((el) => el.textContent),
    };
    expect(drawn.busy()).toEqual(["100%", "10%"]);
    expect(drawn.values()[0]).toBe("Mean 55%");
    await h.click(h.one("quiet-button"));
    await h.click(h.one("confirm-pause"));
    expect(h.state.summaries).toBe(2);
    return { ...h, ...drawn };
  };

  test("a confirmed pause leaves no live figure of the cards, before the next summary comes", async () => {
    const h = await pauseWith(done());
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.busy()).toEqual(["n/a", "n/a"]);
    expect(h.values()).toEqual(["n/a", "n/a", "n/a", "n/a", "32%", "42 / 128 GiB", "3.24"]);
    expect(h.all("tile-note")[0].textContent).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
    // What stays true without a reading stays.
    expect(h.all("tile")[0].getAttribute("aria-label")).toContain("memory n/a / 48 GiB");
    expect(h.all("tile")[0].getAttribute("aria-label")).toContain("power n/a / 300 W");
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
    await h.click(h.one("quiet-button"));
    await h.click(h.one("confirm-cancel"));
    expect(h.one("confirm").hidden).toBe(true);
    expect(h.doc.activeElement).toBe(h.one("quiet-button"));
    await h.click(h.one("quiet-button"));
    expect(h.one("confirm").fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect(h.one("confirm").hidden).toBe(true);
    expect(h.state.quiet).toEqual([]);
  });

  test("resuming asks nothing", async () => {
    const h = harness({
      summaries: [reply(200, paused()), reply(200, answer())],
      quietReplies: [done({ requested: false, quiet: false, quietState: "off", quietSinceMs: null })],
    });
    await h.open();
    await h.click(h.one("quiet-button"));
    expect(h.state.quiet).toEqual([false]);
    expect(h.one("quiet-button").textContent).toBe("Pause GPU sampling");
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
    await h.click(h.one("quiet-button"));
    await h.click(h.one("confirm-pause"));
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
    expect(h.one("state-error").textContent).toBe(error);
    expect(h.state.states.at(-1)).toMatchObject({ kind: "paused", error });
    await h.advance(10_000);
    expect(h.one("state-error").textContent).toBe(error);
    await h.click(h.one("quiet-button"));
    expect(h.one("state-error").textContent).toBe("");
  });

  test("no answer at all: the switch stays where it was and says so", async () => {
    const h = harness({ summaries: [reply(200, paused())], quietReplies: [new Error("offline")] });
    await h.open();
    await h.click(h.one("quiet-button"));
    expect(h.one("quiet-button").disabled).toBe(false);
    expect(h.one("quiet-button").textContent).toBe("Resume GPU sampling");
    expect(h.one("state-error").textContent).toBe("The switch got no answer from the server. Try again.");
  });

  test("a switch that is given up after its deadline says so and can be pressed again", async () => {
    let giveUp;
    const slow = new Promise((_resolve, reject) => {
      giveUp = () => reject(Object.assign(new Error("deadline"), { name: "TimeoutError" }));
    });
    const h = harness({ quietReplies: [slow] });
    await h.open();
    await h.click(h.one("quiet-button"));
    await h.click(h.one("confirm-pause"));
    expect(h.one("quiet-button").disabled).toBe(true);
    giveUp();
    await settle();
    expect(h.one("state-error").textContent).toBe("The switch got no answer from the server. Try again.");
    expect(h.one("quiet-button").disabled).toBe(false);
    expect(h.one("quiet-button").textContent).toBe("Pause GPU sampling");
  });

  test("someone who may no longer use it loses the open question and the open menu", async () => {
    const lost = { summaries: [reply(200, answer()), reply(200, answer({ mayQuiet: false }))] };
    const asked = harness(lost);
    await asked.open();
    await asked.click(asked.one("quiet-button"));
    expect(asked.one("confirm").hidden).toBe(false);
    await asked.advance(5000);
    expect(asked.one("confirm").hidden).toBe(true);
    // Also a press that was already on its way changes nothing.
    await asked.click(asked.one("confirm-pause"));
    expect(asked.state.quiet).toEqual([]);

    const menu = harness(lost);
    await menu.open();
    await menu.click(menu.one("more"));
    await menu.advance(5000);
    expect(menu.one("quiet").dataset.menu).toBe("closed");
    expect(menu.one("more").getAttribute("aria-expanded")).toBe("false");
  });

  test("a summary asked for before the switch does not turn it back", async () => {
    let release;
    const old = new Promise((resolve) => {
      release = resolve;
    });
    const h = harness({ summaries: [reply(200, answer()), old, reply(200, paused())], quietReplies: [done()] });
    await h.open();
    await h.advance(5000);
    await h.click(h.one("quiet-button"));
    await h.click(h.one("confirm-pause"));
    release(reply(200, answer()));
    await settle();
    expect(h.one("state-text").textContent).toBe("GPU sampling paused");
  });

  test("is there only for those who may use it, and only with cards", async () => {
    for (const overrides of [{ mayQuiet: false }, { provider: "none", gpus: [] }]) {
      const h = harness({ summaries: [reply(200, answer(overrides))] });
      await h.open();
      expect(h.one("quiet").hidden).toBe(true);
    }
  });

  test("on a narrow window it sits in a menu that Escape closes", async () => {
    const h = harness();
    await h.open();
    const more = h.one("more");
    expect(more.getAttribute("aria-expanded")).toBe("false");
    await h.click(more);
    expect(more.getAttribute("aria-expanded")).toBe("true");
    expect(h.one("quiet").dataset.menu).toBe("open");
    expect(h.one("quiet-button").fire("keydown", { key: "Escape" }).stopped).toBe(true);
    expect(more.getAttribute("aria-expanded")).toBe("false");
    // A press elsewhere closes it too.
    await h.click(more);
    await h.click(h.one("tiles"));
    expect(more.getAttribute("aria-expanded")).toBe("false");
  });
});

describe("states", () => {
  const notes = (h) => h.all("tile-note").map((el) => el.textContent);
  const chartNotes = (h) => h.all("chart-note").map((el) => el.textContent);

  test("loading: seven panels in place, each says so", async () => {
    const h = harness({ summaries: [new Promise(() => {})] });
    await h.open();
    expect(h.one("state-text").textContent).toBe("Loading");
    expect(h.all("panel").length).toBe(7);
    expect(chartNotes(h)).toEqual(Array(7).fill("Loading"));
    expect(h.one("view").dataset.state).toBe("loading");
  });

  test("live: tiles and the server's row", async () => {
    const h = harness();
    await h.open();
    expect(h.all("tile").map((tile) => tile.getAttribute("aria-label"))[1]).toBe(
      "GPU 1: busy 10%, memory 12 / 48 GiB, temperature 51 °C (slows at 90 °C), power 100 / 300 W.",
    );
    expect(h.all("tile")[1].find("host-monitor-fill")[0].style.width).toBe("10%");
    expect(h.all("server-value").map((el) => el.textContent)).toEqual(["32%", "42 / 128 GiB", "3.24"]);
    expect(chartNotes(h)).toEqual(Array(7).fill(""));
    expect(h.panel("gpus.util").getAttribute("aria-label")).toBe("GPU busy, now Mean 5%");
    // While all is well the last line names the card's model.
    expect(notes(h)).toEqual(["Example GPU 48GB", "Example GPU 48GB"]);
  });

  test("the same tiles and legends stay in the page when a new reading comes", async () => {
    const h = harness();
    await h.open();
    const tile = h.all("tile")[0];
    const entry = h.all("legend-entry")[0];
    await h.advance(5000);
    expect(h.all("tile")[0]).toBe(tile);
    expect(h.all("legend-entry")[0]).toBe(entry);
  });

  test("paused: n/a in the tiles with the time of the last reading, the server goes on", async () => {
    const h = harness({ summaries: [reply(200, answer()), reply(200, paused())] });
    await h.open();
    await h.advance(5000);
    expect(h.one("view").dataset.state).toBe("paused");
    expect(h.all("tile-busy").map((el) => el.textContent)).toEqual(["n/a", "n/a"]);
    expect(notes(h)[0]).toMatch(/^Last reading \d\d:\d\d:\d\d$/);
    expect(h.panel("host.cpu").find("host-monitor-panel-value")[0].textContent).toBe("32%");
  });

  test("no fresh data: the last values stay, with their time", async () => {
    const h = harness({ summaries: [reply(200, answer()), reply(200, answer({ stale: true }))] });
    await h.open();
    await h.advance(37_000);
    expect(h.one("state-text").textContent).toBe("No fresh data for 38 s");
    expect(h.all("tile-busy")[1].textContent).toBe("10%");
    expect(notes(h)[0]).toMatch(/^Last reading /);
  });

  test("three requests without an answer make the figures old, not empty", async () => {
    const h = harness({ summaries: [reply(200, answer()), new Error("offline")] });
    await h.open();
    await h.advance(10_000);
    expect(h.one("view").dataset.state).toBe("live");
    await h.advance(5000);
    expect(h.one("view").dataset.state).toBe("stale");
    expect(h.all("tile-busy")[1].textContent).toBe("10%");
  });

  test("example data is marked in the state line and on every tile", async () => {
    const h = harness({ summaries: [reply(200, answer({ provider: "synthetic" }))] });
    await h.open();
    expect(h.one("demo").hidden).toBe(false);
    expect(h.one("demo").textContent).toBe("Example data");
    expect(notes(h)).toEqual(["Example data", "Example data"]);
    expect(h.all("tile")[0].getAttribute("aria-label")).toMatch(/Example data\.$/);
  });

  test("no cards: one line, and only the server's panels and history", async () => {
    const h = harness({ summaries: [reply(200, answer({ provider: "none", gpus: [], atMs: null }))] });
    await h.open();
    expect(h.one("state-text").textContent).toBe("No cards found on this server");
    expect([h.one("tiles").hidden, h.one("gpu-panels").hidden, h.one("mode").hidden]).toEqual([true, true, true]);
    expect(h.one("view").dataset.cards).toBe("none");
    expect(h.state.asked).toEqual([[900, SERVER_KEYS]]);
    expect(h.panel("host.load").hidden).toBe(false);
  });

  test("a card that disappeared keeps its tile and its line", async () => {
    const h = harness({
      summaries: [reply(200, answer()), reply(200, answer({ atMs: START_MS + 5000, gpus: [card(0)] }))],
    });
    await h.open();
    await h.advance(5000);
    expect(h.all("tile").length).toBe(2);
    expect(h.all("tile-busy")[1].textContent).toBe("n/a");
    expect(notes(h)[0]).toBe("Example GPU 48GB");
    expect(notes(h)[1]).toMatch(/^Missing since \d\d:\d\d:\d\d$/);
    expect(h.state.asked.at(-1)[1]).toContain("gpu.1.util");
  });

  test("a card that appears later gets a tile and its history at once", async () => {
    const h = harness({
      summaries: [reply(200, answer({ gpus: [card(0)] })), reply(200, answer())],
    });
    await h.open();
    await h.click(h.rangeButton("7 d"));
    h.state.asked.length = 0;
    await h.advance(5000);
    expect(h.all("tile").length).toBe(2);
    expect(h.state.asked.map(([, keys]) => keys.includes("gpu.1.mem"))).toEqual([true]);
  });

  test("history that cannot be read or has nothing says so in the charts", async () => {
    const failing = harness({ history: () => reply(500, {}) });
    await failing.open();
    expect(new Set(chartNotes(failing))).toEqual(new Set(["The history could not be read. Trying again."]));
    await failing.advance(5000);
    expect(failing.state.asked.length).toBe(2);
    const empty = harness({
      history: (keys) => reply(200, { t: [1, 2], stepS: 6, series: keys.map((key) => ({ key, avg: [null, null] })) }),
    });
    await empty.open();
    expect(new Set(chartNotes(empty))).toEqual(new Set(["No data in this range"]));
  });

  test("a new range that cannot be read takes the lines of the old one away", async () => {
    const h = harness({
      history: (keys, rangeS) =>
        rangeS === 900
          ? reply(200, { t: [10, 20], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) })
          : reply(500, {}),
    });
    await h.open();
    h.chartOf("host.cpu").onCursor(10, 0);
    await h.click(h.rangeButton("24 h"));
    const nowS = h.state.nowMs / 1000;
    for (const { inputs } of h.state.charts) {
      expect(inputs.at(-1).t).toEqual([nowS - 86_400, nowS]);
      expect(inputs.at(-1).series.flatMap(({ values }) => values).every((value) => value === null)).toBe(true);
    }
    expect(new Set(chartNotes(h))).toEqual(new Set(["The history could not be read. Trying again."]));
    expect(new Set(h.all("legend-value").map((el) => el.textContent))).toEqual(new Set(["n/a"]));
    expect(h.one("resolution").textContent).toBe("2 min averages");
    expect(h.one("view").dataset.waiting).toBe("false");
    // The empty charts have no moment to point at.
    h.chartOf("host.cpu").onCursor(nowS, 1);
    expect(h.one("time").textContent).toBe("Values now");
    h.state.asked.length = 0;
    await h.advance(5000);
    expect(h.state.asked.map(([rangeS]) => rangeS)).toEqual([86_400]);
    // The next range that fails gets its own empty time axis.
    await h.click(h.rangeButton("7 d"));
    const laterS = h.state.nowMs / 1000;
    expect(h.chartOf("host.cpu").inputs.at(-1).t).toEqual([laterS - 604_800, laterS]);
  });

  test("a failed refresh of the same range keeps its lines", async () => {
    const h = harness({
      history: (keys, _rangeS, count) =>
        count > 1
          ? reply(500, {})
          : reply(200, { t: [10, 20], stepS: 6, series: keys.map((key) => ({ key, avg: [1, 2] })) }),
    });
    await h.open();
    await h.advance(5000);
    expect(h.state.asked.length).toBe(2);
    expect(h.chartOf("host.load").inputs.at(-1).series[0].values).toEqual([1, 2]);
    expect(chartNotes(h)).toEqual(Array(7).fill(""));
  });

  test("a refresh that fails says so also where the last answer had nothing", async () => {
    const h = harness({
      history: (keys, _rangeS, count) =>
        count > 1
          ? reply(500, {})
          : reply(200, { t: [10, 20], stepS: 6, series: SERVER_KEYS.map((key) => ({ key, avg: [1, 2] })) }),
    });
    await h.open();
    expect(chartNotes(h)).toEqual([...Array(4).fill("No data in this range"), "", "", ""]);
    await h.advance(5000);
    expect(h.state.asked.length).toBe(2);
    expect(chartNotes(h)).toEqual([
      ...Array(4).fill("The history could not be read. Trying again."),
      "",
      "",
      "",
    ]);
  });

  test("an answer without a line for a panel is no data; loading is said only before an answer", async () => {
    const h = harness({
      history: (keys, _rangeS, count) =>
        count > 1
          ? new Promise(() => {})
          : reply(200, { t: [10, 20], stepS: 6, series: SERVER_KEYS.map((key) => ({ key, avg: [1, 2] })) }),
    });
    await h.open();
    const noData = [...Array(4).fill("No data in this range"), "", "", ""];
    expect(chartNotes(h)).toEqual(noData);
    // Asking again does not make the answer it has unknown.
    await h.advance(5000);
    expect(h.state.asked.length).toBe(2);
    expect(chartNotes(h)).toEqual(noData);
    // Other lines have no answer yet.
    h.one("mode").value = "summary";
    h.one("mode").fire("change");
    await settle();
    expect(chartNotes(h)).toEqual([...Array(4).fill("Loading"), "", "", ""]);
  });

  test("a screen reader hears a change of state, not every reading", async () => {
    const h = harness({ summaries: [reply(200, answer()), reply(200, answer()), reply(200, paused())] });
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

test("resize hands the new size to every chart", async () => {
  const { state, view, open } = harness();
  view.resize();
  await open();
  view.resize();
  expect(state.charts.map((chart) => chart.resized)).toEqual(Array(7).fill(1));
});
