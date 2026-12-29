import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import * as data from "./host-monitor-data";
import { TABS, asksOf, cardLine, cardsPart, keepsDetail, knowsHolders, lookPart, tabOf, tabsFor } from "./host-monitor-tabs";

const GIB = 1024 * 1024 * 1024;
const AT_S = 1_800_000_000;

const card = (index, overrides = {}) => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 0,
  memoryUsedBytes: 0,
  memoryTotalBytes: 48 * GIB,
  powerW: 30,
  powerLimitW: 300,
  tempC: 40 + index,
  tempLimitC: 90,
  ...overrides,
});
const fourCards = (own = {}) => [0, 1, 2, 3].map((index) => card(index, own[index]));

const holder = (id, cards, overrides = {}) => ({
  id,
  kind: "container",
  container: "3f2a9c1d7b4e",
  account: "root",
  own: false,
  startedAtS: AT_S - 3600,
  engine: "vLLM",
  model: "example-org/example-model-70b",
  program: "python3",
  settings: [],
  enginePort: null,
  cards: cards.map((index) => ({ index, memoryUsedBytes: 41 * GIB, processes: 1 })),
  ...overrides,
});
const holders = (...list) => ({ atMs: AT_S * 1000, list });

const concern = (kind, subject = {}, overrides = {}) => ({
  id: kind, kind, subject, figure: null, beganAtS: AT_S - 240, endedAtS: null, endedUnseen: false, ...overrides,
});
const watch = (...concerns) => ({ atMs: AT_S * 1000, concerns });

const summary = (overrides = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null,
  intervalMs: 5000,
  atMs: AT_S * 1000,
  stale: false,
  error: null,
  gpus: fourCards(),
  totals: {},
  host: { cpuPercent: 10, memoryUsedBytes: 42 * GIB, memoryTotalBytes: 128 * GIB, load1: 1 },
  mayQuiet: true,
  ...overrides,
});

const ALL = ["overview", "measuring", "services", "cards", "server", "events"];

test("six tabs in a fixed order", () => {
  expect(TABS).toEqual([
    { id: "overview", label: "Overview" },
    { id: "measuring", label: "Measuring" },
    { id: "services", label: "Services" },
    { id: "cards", label: "Cards" },
    { id: "server", label: "Server" },
    { id: "events", label: "Events" },
  ]);
});

describe("which tabs are offered", () => {
  test("all of them before the first summary", () => {
    expect(tabsFor(null)).toEqual(ALL);
    expect(tabsFor(null, { tellsRuns: false })).toEqual(ALL);
  });

  test("Measuring only where the runs are told", () => {
    const told = summary({ holders: holders() });
    expect(tabsFor(told, { tellsRuns: true })).toEqual(ALL);
    expect(tabsFor(told, { tellsRuns: false })).toEqual(ALL.filter((id) => id !== "measuring"));
    expect(tabsFor(told)).toEqual(ALL.filter((id) => id !== "measuring"));
  });

  test("Services when the server tells of holders or of engines, also that they are not known", () => {
    const services = (overrides) => tabsFor(summary(overrides)).includes("services");
    expect(services({})).toBe(false);
    expect(services({ holders: undefined, engines: undefined })).toBe(false);
    for (const told of [{ holders: null }, { holders: holders() }, { engines: null }, { engines: [] }]) expect(services(told)).toBe(true);
  });

  test("Services when the server tells of the services that the host defines, also without a card", () => {
    const told = { state: "ok", atMs: AT_S * 1000, defined: 0, ready: 0, needLook: 0 };
    expect(tabsFor(summary({ services: told }))).toEqual(ALL.filter((id) => id !== "measuring"));
    expect(tabsFor(summary({ provider: "none", gpus: [], services: told }))).toEqual(["overview", "services", "server", "events"]);
    expect(tabsFor(summary({ provider: "none", gpus: [], services: undefined }))).toEqual(["overview", "server", "events"]);
  });

  test("Cards with a card, or with a provider that may still find one", () => {
    const cards = (overrides) => tabsFor(summary(overrides)).includes("cards");
    expect(cards({})).toBe(true);
    expect(cards({ gpus: [] })).toBe(true);
    expect(cards({ provider: "none" })).toBe(true);
    expect(cards({ provider: "none", gpus: [] })).toBe(false);
  });

  test("Overview, Server and Events are always there", () => {
    expect(tabsFor(summary({ provider: "none", gpus: [] }))).toEqual(["overview", "server", "events"]);
  });
});

describe("the tab of a place", () => {
  test("the parts without a chart", () => {
    expect(tabOf(data.CARDS_PLACE)).toBe("cards");
    expect(tabOf(data.HOLDERS_PLACE)).toBe("services");
    expect(tabOf(data.SERVICES_PLACE)).toBe("services");
    expect(tabOf(data.HEALTH_SERIES)).toBe("server");
  });

  test("every panel there is", () => {
    const tabsOf = (panels) => panels.map(({ series }) => [series, tabOf(series)]);
    expect(tabsOf(data.PANELS)).toEqual([
      ["gpus.util", "cards"],
      ["gpus.mem", "cards"],
      ["gpus.temp", "cards"],
      ["gpus.power", "cards"],
      ["host.cpu", "server"],
      ["host.mem", "server"],
      ["host.load", "server"],
    ]);
    expect(tabsOf([data.ENGINE_PANEL, data.TOTAL_POWER_PANEL])).toEqual([["engines.out", "overview"], ["overview.power", "overview"]]);
    // Its series is named as the cards' are.
    expect(tabsOf([data.ENERGY_PANEL])).toEqual([["gpus.energy", "server"]]);
    const ofServer = [...data.EXTRA_PANELS, ...data.HEALTH_PANELS, ...Object.values(data.GROUP_PANELS)];
    expect(ofServer.length).toBeGreaterThan(5);
    for (const [series, tab] of tabsOf(ofServer)) expect([series, tab]).toEqual([series, "server"]);
  });

  test("no tab for what is no place", () => {
    for (const place of ["nothing", "gpus.nothing", "constructor", "", null, undefined]) expect(tabOf(place)).toBeNull();
  });
});

test("what each tab asks for beside the summary", () => {
  const asked = (tab) => Object.entries(asksOf(tab)).filter(([, wanted]) => wanted).map(([what]) => what);
  expect(Object.fromEntries(ALL.map((tab) => [tab, asked(tab)]))).toEqual({
    overview: ["history", "runs"],
    measuring: ["runs"],
    services: ["runs", "services"],
    cards: ["history", "runs"],
    server: ["history", "runs", "energy"],
    events: ["events"],
  });
  expect(asksOf("events")).toEqual({ history: false, runs: false, events: true, energy: false, services: false });
  for (const tab of ["nothing", "constructor", null]) {
    expect(asksOf(tab)).toEqual({ history: false, runs: false, events: false, energy: false, services: false });
  }
});

test("the tabs beside which a detail of each kind stays", () => {
  const kept = (kind) => ALL.filter((tab) => keepsDetail(tab, kind));
  expect(["run", "card", "service", "reads", "nothing"].map(kept)).toEqual([
    ["overview", "measuring", "services", "cards"],
    ["overview", "measuring", "services", "cards"],
    ["services"],
    [],
    [],
  ]);
});

describe("who has the cards, on top", () => {
  const NOT_KNOWN = { text: "Who has the cards is not known", title: "", tab: "services" };
  const inUse = { memoryUsedBytes: 20 * GIB };

  test("nothing without a summary, a card or a server that says who holds them", () => {
    expect(cardsPart(null)).toBeNull();
    expect(cardsPart(summary({ gpus: [], holders: holders() }))).toBeNull();
    expect(cardsPart(summary())).toBeNull();
  });

  test("free cards", () => {
    expect(cardsPart(summary({ holders: holders() }))).toEqual({ text: "Cards free", title: "", tab: "cards" });
  });

  test("one holder: how many cards it has, its short name, and its full one in the title", () => {
    expect(cardsPart(summary({ holders: holders(holder("c:one", [0, 1])) }))).toEqual({
      text: "2 of 4 cards held: vLLM · example-model-70b",
      title: "vLLM · example-org/example-model-70b on GPU 0, GPU 1",
      tab: "services",
    });
  });

  test("several: the one with the most cards leads, the first of equals, and the others are counted", () => {
    const small = holder("c:small", [0], { engine: "SGLang", model: "example-org/example-small" });
    const large = holder("c:large", [1, 2]);
    expect(cardsPart(summary({ holders: holders(small, large) }))).toEqual({
      text: "3 of 4 cards held: vLLM · example-model-70b +1",
      title: "SGLang · example-org/example-small on GPU 0; vLLM · example-org/example-model-70b on GPU 1, GPU 2",
      tab: "services",
    });
    const other = holder("c:other", [3], { model: "example-org/example-other" });
    // By their cards, so that the name on top does not change with the order of the answer.
    for (const list of [[small, other], [other, small]]) {
      expect(cardsPart(summary({ holders: holders(...list) })).text).toBe("2 of 4 cards held: SGLang · example-small +1");
    }
  });

  test("two holders of one card hold one card", () => {
    const both = holders(holder("c:one", [0]), holder("c:two", [0], { model: "example-org/example-other" }));
    expect(cardsPart(summary({ holders: both })).text).toBe("1 of 4 cards held: vLLM · example-model-70b +1");
  });

  test("cards in use with no listed process, alone and beside a holder", () => {
    const used = summary({ gpus: fourCards({ 1: inUse, 2: { utilPercent: 7 } }), holders: holders() });
    expect(cardsPart(used)).toEqual({ text: "2 of 4 cards in use, no process listed", title: "", tab: "cards" });
    expect(cardsPart({ ...used, holders: holders(holder("c:one", [0])) }).text).toBe(
      "1 of 4 cards held: vLLM · example-model-70b · 2 with no process listed",
    );
  });

  test("a card that the server says is busy with no process listed is never among the free ones", () => {
    const unheld = watch(concern("card-unheld", { card: 2 }));
    const busy = summary({ gpus: fourCards({ 2: { utilPercent: 100 } }), holders: holders(), watch: unheld });
    expect(cardLine(busy, busy.gpus[2]).text).toBe("Busy, no process listed");
    expect(cardsPart(busy).text).toBe("1 of 4 cards in use, no process listed");
    // While it is checked again the server still says so.
    const checked = summary({ holders: holders(), watch: unheld });
    expect(cardLine(checked, checked.gpus[2]).text).toBe("\u26A0\uFE0E Free");
    expect(cardsPart(checked).text).toBe("1 of 4 cards in use, no process listed");
  });

  test("a holder of a card that is not in the reading is named, and holds none of those that are", () => {
    const gone = summary({ gpus: [card(0), card(1)], holders: holders(holder("c:one", [1, 5])) });
    expect(cardsPart(gone).text).toBe("1 of 2 cards held: vLLM · example-model-70b");
    expect(cardsPart({ ...gone, holders: holders(holder("c:one", [5])) })).toEqual({
      text: "Cards free",
      title: "vLLM · example-org/example-model-70b on GPU 5",
      tab: "cards",
    });
  });

  test("not known: no list, a paused reader, and figures that are old", () => {
    const list = holders(holder("c:one", [0]));
    expect(cardsPart(summary({ holders: null }))).toEqual(NOT_KNOWN);
    expect(cardsPart(summary({ holders: list, quiet: true, quietState: "on" }))).toEqual(NOT_KNOWN);
    expect(cardsPart(summary({ holders: list, stale: true }))).toEqual(NOT_KNOWN);
    expect(cardsPart(summary({ holders: list, error: "no answer" }))).toEqual(NOT_KNOWN);
    expect(cardsPart(summary({ holders: list }), { missedPolls: 3 })).toEqual(NOT_KNOWN);
    // One request without an answer makes nothing old.
    expect(cardsPart(summary({ holders: list }), { missedPolls: 2 }).text).toMatch(/^1 of 4 cards held/);
    // A reader that is only told to stop may still read.
    expect(cardsPart(summary({ holders: list, quiet: true, quietState: "stopping" })).text).toMatch(/^1 of 4 cards held/);
  });

  test("the rule behind it: who holds the cards is known only of the present", () => {
    const list = holders();
    expect(knowsHolders(summary({ holders: list }), { missedPolls: 2 })).toBe(true);
    // A server that never tells of them says nothing is unknown either.
    expect(knowsHolders(summary())).toBe(true);
    expect(knowsHolders(null)).toBe(false);
    expect(knowsHolders(summary({ holders: null }))).toBe(false);
    expect(knowsHolders(summary({ holders: list, quiet: true, quietState: "on" }))).toBe(false);
    expect(knowsHolders(summary({ holders: list, stale: true }))).toBe(false);
    expect(knowsHolders(summary({ holders: list }), { missedPolls: 3 })).toBe(false);
  });

  test("example data reads like any other: the mark beside it says what it is", () => {
    const list = holders(holder("c:one", [0, 1, 2, 3]));
    expect(cardsPart(summary({ provider: "synthetic", holders: list })).text).toBe("4 of 4 cards held: vLLM · example-model-70b");
  });
});

describe("what needs a look, on top", () => {
  const hot = concern("card-hot", { card: 1 }, { figure: 88 });
  const full = concern("volume-full", { volume: "/data" }, { figure: 93 });
  const silent = concern("reader-silent");

  test("nothing where it is not known", () => {
    expect(lookPart(null)).toBeNull();
    expect(lookPart(summary())).toBeNull();
    expect(lookPart(summary({ watch: null }))).toBeNull();
    expect(lookPart(summary({ watch: watch(hot) }), { missedPolls: 3 })).toBeNull();
  });

  test("nothing needs a look", () => {
    expect(lookPart(summary({ watch: watch() }))).toEqual({ clear: true, text: "Nothing needs a look", panel: null, more: 0 });
  });

  test("the first sentence, where it leads, and how many more there are", () => {
    expect(lookPart(summary({ watch: watch(full) }))).toEqual({
      clear: false, text: "/data is full: up to 93 % · for 4 min", panel: "host.volumes", more: 0,
    });
    expect(lookPart(summary({ watch: watch(silent, hot, full) }))).toEqual({
      clear: false, text: "The cards' reader is silent · for 4 min", panel: "cards", more: 2,
    });
    // A kind that only a newer server knows leads nowhere.
    expect(lookPart(summary({ watch: watch(concern("something-new")) }))).toMatchObject({ clear: false, panel: null, more: 0 });
  });

  test("a service that should run and does not leads to the part with the services", () => {
    const down = concern("service-down", { service: { name: "chat-large", part: "instance", reason: "exited" } });
    const part = lookPart(summary({ watch: watch(down) }));
    expect(part).toMatchObject({ clear: false, panel: data.SERVICES_PLACE, more: 0 });
    expect(part.text).toStartWith("chat-large should run and does not: its program ended by itself. ");
    expect(tabOf(part.panel)).toBe("services");
  });

  test("while the pause file holds what was open is told as past, and nothing is called clear", () => {
    const pausedAs = (overrides = {}) => ({ switchSinceMs: null, fileSinceMs: AT_S * 1000, file: "present", stillOpen: [], ...overrides });
    for (const [paused, during] of [
      [pausedAs(), "while the host pauses"],
      [pausedAs({ file: "unknown" }), "until the pause file can be checked"],
      [pausedAs({ file: "unknown", fileSinceMs: null }), "until the pause file can be checked"],
    ]) {
      const held = (own) => summary({ quiet: true, quietState: "on", paused, holders: null, watch: own });
      expect([lookPart(held(null)), lookPart(held(watch()))]).toEqual([null, null]);
      expect(lookPart(held(watch(full, hot)))).toEqual({
        clear: false, text: `/data was up to 93 % full · not read ${during}`, panel: "host.volumes", more: 1,
      });
      expect(cardsPart(held(null))).toEqual({ text: "Who has the cards is not known", title: "", tab: "services" });
    }
    // The switch alone leaves the server's figures on, and with them the words of the present.
    const bySwitch = summary({ quiet: true, quietState: "on", paused: pausedAs({ file: "none", fileSinceMs: null, switchSinceMs: AT_S * 1000 }), watch: watch() });
    expect(lookPart(bySwitch)).toMatchObject({ clear: true, text: "Nothing needs a look" });
  });
});

test("the page loads both files after the data and before the view", () => {
  const html = readFileSync(new URL("./index.html", import.meta.url), "utf8");
  const order = ["data", "tabs", "overview", "view"].map((name) => html.search(new RegExp(`<script src="/host-monitor-${name}\\.js\\?v=\\d{8}[a-z]"></script>`)));
  expect(order).not.toContain(-1);
  expect(order).toEqual([...order].sort((a, b) => a - b));
});
