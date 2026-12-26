import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { HEADINGS, overview } from "./host-monitor-overview";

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

const HEALTH = { arrays: [], memoryErrors: { corrected: 0, uncorrected: 0 }, temperatures: [], pressure: null };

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

// A quarter of an hour that ends at half past two, in the time zone of the test.
const at = (hour, minute, second = 0) => new Date(2026, 1, 3, hour, minute, second).getTime() / 1000;
const TO_S = at(14, 30);
const run = (overrides = {}) => ({
  id: "c:one",
  kind: "container",
  container: "3f2a9c1d7b4e",
  account: "root",
  own: false,
  engine: "vLLM",
  model: "example-org/example-model-70b",
  program: "python3",
  settings: [],
  enginePort: null,
  cards: [0],
  startedAtS: null,
  firstSeenS: at(14, 18),
  lastSeenS: TO_S - 5,
  endedAtS: null,
  endedUnseen: false,
  peakMemoryBytes: null,
  ...overrides,
});
const ended = (overrides = {}) => run({ lastSeenS: at(14, 23, 45), endedAtS: at(14, 24), ...overrides });
const recorded = (overrides = {}) => ({
  id: "r:7b1e5a90c3d2",
  container: null,
  startedAtS: at(14, 18),
  endedAtS: at(14, 26),
  record: {
    label: "16-02", kind: "measured", final: true, valid: true, why: [], marks: [], axis: null, value: null, reference: false, numbers: [],
  },
  ...overrides,
});
const answer = (runs, overrides = {}) => ({ fromS: TO_S - 900, toS: TO_S, runs, truncated: false, unknown: [], ...overrides });

const of = (value, runs = null, options = {}) => overview(value, runs, { nowMs: TO_S * 1000, rangeS: 900, ...options });

test("the four headings", () => {
  expect(HEADINGS).toEqual({ cards: "On the cards now", running: "Running now", look: "Needs a look", server: "This server" });
});

test("before the first summary nothing is claimed", () => {
  expect(of(null)).toEqual({
    cards: null,
    running: { known: false },
    look: { known: false, items: [], more: 0 },
    server: { state: "unread", text: "The server's health is not known now" },
  });
});

describe("on the cards now", () => {
  test("a row per card, in the words of its tile", () => {
    const { cards } = of(
      summary({
        gpus: [card(1), card(0, { utilPercent: 96, memoryUsedBytes: 41 * GIB, powerW: 280, tempC: 71.6 })],
        holders: holders(holder("c:one", [0])),
      }),
    );
    expect(cards).toEqual([
      {
        index: 0,
        name: "Example GPU 48GB",
        busy: "96%",
        memory: "41 / 48 GiB",
        power: "280 / 300 W",
        temp: "72 °C",
        holder: {
          text: "vLLM · example-model-70b",
          title: "vLLM · example-org/example-model-70b",
          spoken: "held by vLLM · example-org/example-model-70b",
        },
      },
      {
        index: 1,
        name: "Example GPU 48GB",
        busy: "0%",
        memory: "0 / 48 GiB",
        power: "30 / 300 W",
        temp: "41 °C",
        holder: { text: "Free", title: "", spoken: "free" },
      },
    ]);
  });

  test("none without a card; no holder where the server does not say; n/a where it is not known", () => {
    expect(of(summary({ gpus: [] })).cards).toBeNull();
    expect(of(summary({ provider: "none", gpus: [] })).cards).toBeNull();
    expect(of(summary()).cards.map((row) => row.holder)).toEqual([null, null, null, null]);
    const silent = { utilPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, powerW: null, powerLimitW: null, tempC: null, name: null };
    expect(of(summary({ gpus: [card(0, silent)], holders: null })).cards).toEqual([
      { index: 0, name: "", busy: "n/a", memory: "n/a", power: "n/a", temp: "n/a", holder: { text: "n/a", title: "", spoken: "held by n/a" } },
    ]);
  });

  test("a card that the server says is busy with no process listed says so, until no answer comes", () => {
    const busy = summary({ gpus: [card(0, { utilPercent: 100 })], holders: holders(), watch: watch(concern("card-unheld", { card: 0 })) });
    const text = (options) => of(busy, null, options).cards[0].holder.text;
    expect(text()).toBe("Busy, no process listed");
    expect(text({ missedPolls: 3 })).toBe("No process listed");
  });
});

test("a card that was seen before and is not in the reading has a row without a figure, in its place", () => {
  const gone = { gpu: card(1, { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null }), note: "Missing since 14:20:00" };
  const { cards } = of(summary({ gpus: [card(0), card(2)], holders: holders() }), null, { lost: [gone] });
  expect(cards.map(({ index }) => index)).toEqual([0, 1, 2]);
  expect(cards[1]).toEqual({
    index: 1, name: "Example GPU 48GB", busy: "n/a", memory: "n/a / 48 GiB", power: "n/a / 300 W", temp: "n/a",
    holder: { text: "n/a", title: "", spoken: "held by n/a" }, note: "Missing since 14:20:00",
  });
  expect(cards[0].note).toBeUndefined();
  // Also when it was the only one.
  expect(of(summary({ gpus: [] }), null, { lost: [gone] }).cards).toHaveLength(1);
});

describe("running now", () => {
  const running = (runs, overrides) => of(summary(), answer(runs, overrides)).running;

  test("not known without an answer, and while nobody reads who holds the cards", () => {
    expect(of(summary(), null).running).toEqual({ known: false });
    const unknown = [{ fromS: at(14, 25), toS: TO_S }];
    expect(running([run()], { unknown })).toEqual({ known: false });
    expect(running([ended()], { unknown })).toEqual({ known: false });
    // A stretch that is over says nothing of the present.
    expect(running([run()], { unknown: [{ fromS: at(14, 20), toS: at(14, 21) }] }).rows).toHaveLength(1);
  });

  test("not known while the summary cannot say who holds the cards, whatever the answer said", () => {
    const told = (overrides, options) => [[], [run()], [ended()]].map((runs) => of(summary(overrides), answer(runs), options).running.known);
    const unknown = [false, false, false];
    expect(told({ holders: null })).toEqual(unknown);
    expect(told({ holders: holders(), quiet: true, quietState: "on" })).toEqual(unknown);
    expect(told({ holders: holders(), stale: true })).toEqual(unknown);
    expect(told({ holders: holders() }, { missedPolls: 3 })).toEqual(unknown);
    expect(of(summary({ holders: null }), answer([ended()])).running).toEqual({ known: false });
    // One request without an answer, or a reader that may still read, makes nothing old.
    expect(told({ holders: holders() }, { missedPolls: 2 })).toEqual([true, true, true]);
    expect(told({ holders: holders(), quiet: true, quietState: "stopping" })).toEqual([true, true, true]);
  });

  test("none, and no run in the range at all", () => {
    expect(running([])).toEqual({ known: true, rows: [], more: 0, last: null });
  });

  test("one run: its label and engine, its model, its cards, since when and for how long", () => {
    const going = run({ cards: [0, 1], record: { label: "16-02" } });
    expect(running([going, ended({ id: "c:before" })])).toEqual({
      known: true,
      rows: [
        {
          id: `c:one@${at(14, 18)}`,
          who: "16-02 · vLLM",
          model: "example-org/example-model-70b",
          cards: [
            { index: 0, label: "GPU 0", mark: "●", token: "--chart-gpu-0" },
            { index: 1, label: "GPU 1", mark: "■", token: "--chart-gpu-1" },
          ],
          since: "14:18:00",
          lasted: "12 min",
        },
      ],
      more: 0,
      last: null,
    });
  });

  test("what is not known of a run is not made up", () => {
    const [row] = running([run({ engine: null, model: null, beganUnseen: true })]).rows;
    expect(row).toMatchObject({ who: "python3", model: "n/a", since: "before 14:18:00", lasted: "at least 12 min" });
  });

  test("six runs: the four that began last, and two more", () => {
    const six = [15, 16, 17, 18, 19, 20].map((minute) => run({ id: `c:${minute}`, firstSeenS: at(14, minute) }));
    const { rows, more } = running(six);
    expect(rows.map(({ since }) => since)).toEqual(["14:20:00", "14:19:00", "14:18:00", "14:17:00"]);
    expect(more).toBe(2);
  });

  test("only runs that ended: the last one, by the key it has in the band and in the list", () => {
    const early = ended({ id: "c:early", firstSeenS: at(14, 16), endedAtS: at(14, 17) });
    expect(running([early, ended()])).toEqual({
      known: true, rows: [], more: 0, last: { id: `c:one@${at(14, 18)}`, text: "Last run ended 14:24:00" },
    });
    // Nobody saw its end.
    const unseen = ended({ endedUnseen: true });
    expect(running([unseen]).last.text).toBe("Last run ended after 14:23:45");
  });

  test("a run known from its record alone counts by the end it gives, and not without one", () => {
    expect(running([ended()], { recorded: [recorded()] }).last).toEqual({ id: "r:7b1e5a90c3d2", text: "Last run ended 14:26:00" });
    const open = recorded({ startedAtS: at(14, 28), endedAtS: null });
    expect(running([ended()], { recorded: [open] }).last.text).toBe("Last run ended 14:24:00");
    expect(running([], { recorded: [open] }).last).toBeNull();
  });
});

describe("needs a look", () => {
  const look = (...concerns) => of(summary({ watch: watch(...concerns) })).look;

  test("none, three and seven", () => {
    expect(look()).toEqual({ known: true, items: [], more: 0 });
    const kinds = ["card-gone", "reader-silent", "card-hot", "memory-pressure", "memory-low", "memory-corrected", "memory-uncorrected"];
    const all = kinds.map((kind) => concern(kind, { card: 1 }));
    expect(look(...all.slice(0, 3))).toEqual({
      known: true,
      items: [
        { id: "card-gone", text: "GPU 1 is gone · for 4 min", panel: "cards" },
        { id: "reader-silent", text: "The cards' reader is silent · for 4 min", panel: "cards" },
        { id: "card-hot", text: "GPU 1 is hot: 41 °C, 49 °C under where it slows down · for 4 min", panel: "cards" },
      ],
      more: 0,
    });
    const seven = look(...all);
    expect(seven.items.map(({ id }) => id)).toEqual(kinds.slice(0, 3));
    expect(seven.more).toBe(4);
  });

  test("a kind that only a newer server knows leads nowhere", () => {
    expect(look(concern("something-new")).items[0].panel).toBeNull();
  });

  test("not known is not nothing", () => {
    const NOT_KNOWN = { known: false, items: [], more: 0 };
    expect(of(summary()).look).toEqual(NOT_KNOWN);
    expect(of(summary({ watch: watch(concern("reader-silent")) }), null, { missedPolls: 3 }).look).toEqual(NOT_KNOWN);
  });
});

describe("this server", () => {
  const server = (overrides, options) => of(summary({ health: HEALTH, watch: watch(), ...overrides }), null, options).server;
  const UNREAD = { state: "unread", text: "The server's health is not read here" };
  const full = concern("volume-full", { volume: "/data" }, { figure: 93 });
  const short = concern("memory-pressure");

  test("healthy: its health is read and nothing on it needs a look", () => {
    expect(server({})).toEqual({ state: "fine", text: "The server reads healthy" });
    // The cards and the engines have their own rows.
    const elsewhere = watch(concern("card-hot", { card: 1 }), concern("engine-waiting", { engine: { holderId: "c:one", port: 8000, name: "vLLM", model: null } }));
    expect(server({ watch: elsewhere }).state).toBe("fine");
  });

  test("what needs a look on it is counted, wherever on its tab it is", () => {
    expect(server({ watch: watch(full) })).toEqual({ state: "look", text: "1 thing on the server needs a look" });
    expect(server({ watch: watch(concern("reader-silent"), short, full) })).toEqual({ state: "look", text: "2 things on the server need a look" });
  });

  test("without its health nothing is called healthy, and a full disk is still told", () => {
    expect(server({ health: undefined })).toEqual(UNREAD);
    // Switched off, or not read just now: the field does not say which.
    expect(server({ health: null })).toEqual({ state: "unread", text: "The server's health is not known" });
    expect(server({ health: null, watch: undefined }).text).toBe("The server's health is not known");
    expect(server({ health: null, watch: watch(full) }).text).toBe("1 thing on the server needs a look");
  });

  test("nor when it is not known what needs a look", () => {
    const NOT_NOW = { state: "unread", text: "The server's health is not known now" };
    expect(server({}, { missedPolls: 3 })).toEqual(NOT_NOW);
    expect(server({ health: null }, { missedPolls: 3 })).toEqual(NOT_NOW);
    expect(server({ watch: null })).toEqual(NOT_NOW);
  });
});

describe("while the pause file holds", () => {
  const pausedAs = (overrides = {}) => ({ switchSinceMs: null, fileSinceMs: AT_S * 1000, fileEndedMs: null, switchEndedMs: null, file: "present", stillOpen: [], cardsStopped: true, ...overrides });
  // The three states of the file, with the clauses that each brings.
  const [DURING, BEGAN] = ["until the pause file can be checked", "when reading paused"];
  const STATES = [
    [pausedAs(), "while the host pauses", "when the host paused"],
    [pausedAs({ file: "unknown" }), DURING, BEGAN],
    [pausedAs({ file: "unknown", fileSinceMs: null }), DURING, BEGAN],
  ];
  // As the server answers then: it knows nothing of itself, nor who holds a card.
  const held = (paused, overrides = {}) =>
    summary({
      quiet: true, quietState: "on", paused, holders: null, engines: null, volumes: null, groups: null, health: null, watch: null,
      host: { cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, load1: null },
      ...overrides,
    });
  const full = concern("volume-full", { volume: "/data" }, { figure: 93 });
  const short = concern("memory-pressure");
  const hot = concern("card-hot", { card: 1 }, { figure: 88 });

  test("nothing was open: neither the server nor what needs a look is told as good, and the reason is said", () => {
    for (const [paused, during] of STATES) {
      for (const none of [null, undefined, watch()]) {
        const told = of(held(paused, { watch: none }), answer([run()]));
        expect(told.look).toEqual({ known: false, items: [], more: 0, why: `Not read ${during}` });
        expect(told.server).toEqual({ state: "unread", text: `The server is not read ${during}` });
        expect(told.running).toEqual({ known: false });
      }
    }
  });

  test("what was open is told as past, on the server and elsewhere", () => {
    for (const [paused, during, began] of STATES) {
      const one = of(held(paused, { watch: watch(hot, full) }));
      expect(one.look).toEqual({
        known: true,
        items: [
          { id: "card-hot", text: `GPU 1 was hot: up to 88 °C · not read ${during}`, panel: "cards" },
          { id: "volume-full", text: `/data was up to 93 % full · not read ${during}`, panel: "host.volumes" },
        ],
        more: 0,
      });
      expect(one.server).toEqual({ state: "look", text: `1 thing on the server needed a look ${began}` });
      expect(of(held(paused, { watch: watch(full, short) })).server.text).toBe(`2 things on the server needed a look ${began}`);
      // A hot card is no thing on the server.
      expect(of(held(paused, { watch: watch(hot) })).server.text).toBe(`The server is not read ${during}`);
    }
  });

  test("after it, until the first sample, what was open is told as it was read last", () => {
    const gone = pausedAs({ file: "absent", fileSinceMs: null, cardsStopped: false });
    const told = (overrides) => of(held(gone, { quiet: false, quietState: "off", ...overrides }));
    const waiting = told({ watch: watch(full) });
    expect(waiting.look.items).toEqual([{ id: "volume-full", text: "/data was up to 93 % full · not read again yet", panel: "host.volumes" }]);
    expect(waiting.server).toEqual({ state: "look", text: "1 thing on the server needed a look when last read" });
    expect(told({ watch: watch(full, short) }).server.text).toBe("2 things on the server needed a look when last read");
    const volumes = { atMs: AT_S * 1000, list: [{ id: "data", mount: "/data", totalBytes: 100, usedBytes: 93, fillPercent: 93 }] };
    const read = told({ watch: watch(full), host: summary().host, volumes, health: HEALTH });
    expect(read.look.items[0].text).toBe("/data is 93 % full · for 4 min");
    expect(read.server.text).toBe("1 thing on the server needs a look");
  });

  test("after it the line of the server is of now only when all that it counts was read again", () => {
    const gone = pausedAs({ file: "absent", fileSinceMs: null, fileEndedMs: AT_S * 1000, cardsStopped: false });
    const low = concern("memory-low", {}, { figure: 3 });
    // The first sample is there, and neither the filesystems nor the cards were read again.
    const told = (open, overrides = {}) =>
      of(held(gone, { quiet: false, quietState: "off", atMs: null, host: summary().host, watch: watch(...open), ...overrides })).server.text;
    expect(told([full])).toBe("1 thing on the server needed a look when last read");
    expect(told([low, full])).toBe("2 things on the server needed a look when last read");
    expect(told([low, full], { volumes: { atMs: AT_S * 1000, list: [] } })).toBe("2 things on the server need a look");
    // A card is none of what it counts.
    expect(told([hot, low])).toBe("1 thing on the server needs a look");
  });

  test("without an answer for a while nobody knows whether it still holds", () => {
    const told = of(held(pausedAs(), { watch: watch(full) }), null, { missedPolls: 3 });
    expect(told.look).toEqual({ known: false, items: [], more: 0 });
    expect(told.server).toEqual({ state: "unread", text: "The server's health is not known now" });
  });

  test("a pause by the switch alone, and a file that is not there, change no word", () => {
    for (const paused of [undefined, pausedAs({ file: "none", fileSinceMs: null, switchSinceMs: AT_S * 1000 }), pausedAs({ file: "absent", fileSinceMs: null })]) {
      const told = of(summary({ paused, quiet: true, quietState: "on", health: HEALTH, watch: watch() }));
      expect([told.look, told.server]).toEqual([{ known: true, items: [], more: 0 }, { state: "fine", text: "The server reads healthy" }]);
    }
  });
});

describe("the style sheet", () => {
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const bodyOf = (selector) => {
    const start = css.indexOf(`\n${selector} {`);
    return start === -1 ? "" : css.slice(start, css.indexOf("}", start));
  };

  test("a long name of one word breaks inside its row", () => {
    const body = bodyOf(".host-monitor-overview-run-who");
    expect(body).toContain("min-width: 0;");
    expect(body).toContain("overflow-wrap: anywhere;");
  });

  test("the runs of the range before step back here as in the band", () => {
    const [, parts] = css.match(/\n\.host-monitor-view\[data-waiting-runs="true"\] :is\(([^)]*)\) \{\s*opacity: 0\.4;/);
    expect(parts.split(", ")).toContain(".host-monitor-overview-run");
  });
});
