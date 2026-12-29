import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { chartInput, ENGINE_PANEL } from "./host-monitor-data";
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
  expect(HEADINGS).toEqual({ now: "Running now", lanes: "What ran on the cards", look: "Needs a look", server: "This server" });
});

test("before the first summary nothing is claimed", () => {
  expect(of(null)).toEqual({
    running: null,
    look: { known: false, items: [], more: 0 },
    server: { state: "unread", text: "The server's health is not known now" },
  });
});

const figures = (holderId, overrides = {}) => ({
  holderId, port: 8000, atMs: AT_S * 1000, requestsRunning: 8, requestsWaiting: 0, tokensOutPerS: 150, tokensInPerS: 1240, firstTokenS: 0.3,
  cachePercent: 37, tokensOutTotal: 1_200_000, tokensOutGrowth: 2250, ...overrides,
});

describe("running now", () => {
  const running = (value, runs = null, options = {}) => of(value, runs, options).running;
  const headsOf = ({ parts }) => parts.flatMap(({ heads }) => heads);
  const cardsOf = ({ parts }) => parts.flatMap(({ cards }) => cards);
  // Where each head stands: its name, its first column, how many cards it covers, its row.
  const places = (told) => headsOf(told).map(({ name, from, count, row }) => [name, from, count, row]);
  // What is read after each other: the names of the heads, the numbers of the cards.
  const inOrder = ({ parts }) => parts.map(({ heads, cards }) => [heads.map(({ name }) => name), cards.map(({ index }) => index)]);
  const model = (id, cards, name, overrides = {}) => holder(id, cards, { model: `example-org/${name}`, ...overrides });

  test("one model on four cards: one head over all of them, with what its engine does", () => {
    const told = running(summary({ holders: holders(holder("c:one", [0, 1, 2, 3])), engines: [figures("c:one")] }));
    expect([told.columns, told.rows, told.text, told.last]).toEqual([4, 1, "", null]);
    expect(headsOf(told)).toEqual([
      {
        key: "c:one 0", holder: "c:one", run: null, name: "example-model-70b", beside: "vLLM", title: "vLLM · example-org/example-model-70b",
        token: "--chart-gpu-0", sample: "currentColor", from: 0, count: 4, row: 0, cards: "GPU 0 to 3",
        figures: { tokens: "150 tokens/s", queue: "8 running, 0 waiting", firstToken: "first token 0.30 s", note: "", title: expect.any(String) },
        since: expect.stringMatching(/^since .+$/), lasted: "for 1 h",
        spoken: expect.stringMatching(/^vLLM · example-org\/example-model-70b, on GPU 0 to 3, 150 tokens\/s, 8 running, 0 waiting, first token 0\.30 s, since .+, for 1 h$/),
      },
    ]);
    // Every card has the colour of the model on it, and no word that the head says already.
    expect(cardsOf(told).map(({ index, column, token, words, note }) => [index, column, token, words, note])).toEqual(
      [0, 1, 2, 3].map((index) => [index, index, "--chart-gpu-0", "", ""]),
    );
  });

  test("a card in its figures, and all of it in words", () => {
    const [first, second] = cardsOf(running(summary({
      gpus: [card(1), card(0, { utilPercent: 96, memoryUsedBytes: 41 * GIB, powerW: 280, tempC: 71.6 })],
      holders: holders(holder("c:one", [0])),
    })));
    expect(first).toMatchObject({
      index: 0, label: "GPU 0", name: "Example GPU 48GB", busy: { text: "96%", share: 96 }, power: "280 / 300 W", temp: "72 °C", slows: "slows at 90 °C", note: "",
      spoken: "GPU 0, Example GPU 48GB: busy 96%, memory 41 / 48 GiB, power 280 / 300 W, temperature 72 °C (slows at 90 °C), held by vLLM · example-org/example-model-70b.",
    });
    expect(first.memory.text).toBe("41 / 48 GiB");
    expect(second).toMatchObject({ index: 1, words: "Free", token: null, spoken: expect.stringMatching(/, free\.$/) });
  });

  test("four models: a head over each card, each in a colour of its own", () => {
    const told = running(summary({ holders: holders(...[3, 2, 1, 0].map((index) => model(`c:${index}`, [index], `m${index}`))) }));
    expect(places(told)).toEqual([["m0", 0, 1, 0], ["m1", 1, 1, 0], ["m2", 2, 1, 0], ["m3", 3, 1, 0]]);
    expect(new Set(headsOf(told).map(({ token }) => token)).size).toBe(4);
    expect(headsOf(told).map(({ token }) => token)).toEqual(cardsOf(told).map(({ token }) => token));
    expect(inOrder(told)).toEqual([[["m0"], [0]], [["m1"], [1]], [["m2"], [2]], [["m3"], [3]]]);
  });

  test("cards that do not lie side by side: the head is there over each group", () => {
    const told = running(summary({ holders: holders(model("c:split", [0, 1, 3], "split"), model("c:mid", [2], "mid")) }));
    expect(places(told)).toEqual([["split", 0, 2, 0], ["mid", 2, 1, 0], ["split", 3, 1, 0]]);
    expect(headsOf(told).filter(({ name }) => name === "split").map(({ key, cards }) => [key, cards])).toEqual([["c:split 0", "GPU 0, 1, 3"], ["c:split 3", "GPU 0, 1, 3"]]);
    expect(inOrder(told)).toEqual([[["split"], [0, 1]], [["mid"], [2]], [["split"], [3]]]);
  });

  test("two holders on one card: both heads stand above it, one below the other", () => {
    const told = running(summary({ holders: holders(model("c:wide", [0, 1], "wide"), model("c:small", [1], "small"), model("c:other", [2, 3], "other")) }));
    expect([told.rows, places(told)]).toEqual([2, [["wide", 0, 2, 0], ["small", 1, 1, 1], ["other", 2, 2, 0]]]);
    // They share a card, so they are read before both.
    expect(inOrder(told)).toEqual([[["wide", "small"], [0, 1]], [["other"], [2, 3]]]);
    // The card has the colour of the first of them.
    expect(cardsOf(told)[1].token).toBe(headsOf(told)[0].token);
  });

  test("free, in use with no process listed, and busy without one: each card says it", () => {
    const told = running(
      summary({
        gpus: fourCards({ 1: { memoryUsedBytes: 20 * GIB }, 2: { utilPercent: 100 }, 3: { utilPercent: 0 } }),
        holders: holders(holder("c:one", [0])),
        watch: watch(concern("card-unheld", { card: 2 })),
      }),
    );
    expect(cardsOf(told).map(({ words }) => words)).toEqual(["", "No process listed", "Busy, no process listed", "Free"]);
    // In a narrow window the first card behind those of a head begins a row.
    expect(cardsOf(told).map(({ apart }) => apart)).toEqual([false, true, false, false]);
    expect(told.text).toBe("");
  });

  test("a card that the server still calls busy without a process keeps that word also under a head", () => {
    const told = running(summary({ gpus: [card(0)], holders: holders(holder("c:one", [0])), watch: watch(concern("card-unheld", { card: 0 })) }));
    expect(cardsOf(told)[0].words).toBe("\u26A0\uFE0E vLLM · example-model-70b");
    // Until no answer comes any more.
    const stuck = summary({ gpus: [card(0, { utilPercent: 100 })], holders: holders(), watch: watch(concern("card-unheld", { card: 0 })) });
    expect(cardsOf(running(stuck))[0].words).toBe("Busy, no process listed");
    expect(cardsOf(running(stuck, null, { missedPolls: 3 }))[0].words).toBe("");
  });

  test("a card that is missing from the reading keeps its place, with or without a holder", () => {
    const gone = { gpu: card(1, { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null }), note: "Missing since 14:20:00" };
    const told = running(summary({ gpus: [card(0), card(2)], holders: holders() }), null, { lost: [gone] });
    expect(cardsOf(told).map(({ index }) => index)).toEqual([0, 1, 2]);
    expect(cardsOf(told)[1]).toMatchObject({
      name: "Example GPU 48GB", busy: { text: "n/a", share: null }, power: "n/a / 300 W", temp: "n/a", words: "", note: "Missing since 14:20:00",
      spoken: "GPU 1, Example GPU 48GB: busy n/a, memory n/a / 48 GiB, power n/a / 300 W, temperature n/a (slows at 90 °C), held by n/a. Missing since 14:20:00.",
    });
    expect(cardsOf(told)[0].note).toBe("");
    const held = running(summary({ gpus: [card(0), card(2)], holders: holders(holder("c:one", [0, 1])) }), null, { lost: [gone] });
    expect([places(held), cardsOf(held)[1].note]).toEqual([[["example-model-70b", 0, 2, 0]], "Missing since 14:20:00"]);
    // Also when it was the only one, and one that only the list of holders names.
    expect(cardsOf(running(summary({ gpus: [] }), null, { lost: [gone] }))).toHaveLength(1);
    const unread = running(summary({ gpus: [card(0)], holders: holders(holder("c:one", [0, 5])) }));
    expect(cardsOf(unread).map(({ index, busy, memory }) => [index, busy.text, memory.text])).toEqual([[0, "0%", "0 / 48 GiB"], [5, "n/a", "n/a"]]);
  });

  test("figures that are not of now: the card says when they were read, and one without a limit nothing of it", () => {
    const own = summary({ gpus: [card(0), card(1, { tempLimitC: null })], holders: holders() });
    const [first, second] = cardsOf(running(own, null, { notes: new Map([[0, "Last reading 14:20:00"], [1, ""]]) }));
    expect([first.note, first.spoken.endsWith(" Last reading 14:20:00.")]).toEqual(["Last reading 14:20:00", true]);
    expect([second.note, second.slows, second.spoken]).toEqual(["", "", expect.stringMatching(/temperature 41 °C, free\.$/)]);
  });

  test("nothing without a card; no word of holders from a server that does not tell them", () => {
    expect(running(summary({ gpus: [] }))).toBeNull();
    expect(running(summary({ provider: "none", gpus: [] }))).toBeNull();
    const older = running(summary());
    expect([older.text, older.last, headsOf(older), cardsOf(older).map(({ words }) => words)]).toEqual(["", null, [], ["", "", "", ""]]);
  });

  test("while it is not known who holds the cards that is said, whatever the answer for the runs has", () => {
    const NOT_KNOWN = "Who holds the cards is not known now";
    const told = (overrides, options) => [[], [run()], [ended()]].map((runs) => running(summary(overrides), answer(runs), options)).map(({ text, last }) => [text, last]);
    const unknown = Array(3).fill([NOT_KNOWN, null]);
    expect(told({ holders: null })).toEqual(unknown);
    expect(told({ holders: holders(), quiet: true, quietState: "on" })).toEqual(unknown);
    expect(told({ holders: holders(), stale: true })).toEqual(unknown);
    expect(told({ holders: holders() }, { missedPolls: 3 })).toEqual(unknown);
    // An old list still says who it was, beside that word.
    const old = running(summary({ holders: holders(holder("c:one", [0])), stale: true }));
    expect([old.text, headsOf(old).length]).toEqual([NOT_KNOWN, 1]);
    // One request without an answer, or a reader that may still read, makes nothing old.
    for (const [overrides, options] of [[{ holders: holders() }, { missedPolls: 2 }], [{ holders: holders(), quiet: true, quietState: "stopping" }, {}]]) {
      expect(told(overrides, options).map(([text]) => text)).toEqual(Array(3).fill("No run is going on"));
    }
    // Not a word of "free", which nobody knows either.
    for (const [overrides, options] of [[{ holders: null }, {}], [{ holders: holders(), stale: true }, {}], [{ holders: holders() }, { missedPolls: 3 }]]) {
      const cards = cardsOf(running(summary(overrides), null, options));
      expect(cards.map(({ words, spoken }) => [words, spoken.endsWith("held by n/a.")])).toEqual(Array(4).fill(["", true]));
    }
  });

  test("by its run: its label, since when and for how long, and its key; else by its own start", () => {
    const going = run({ record: { label: "16-02" } });
    const own = summary({ holders: holders(holder("c:one", [0])) });
    const [head] = headsOf(running(own, answer([going, ended({ id: "c:before" })])));
    expect(head).toMatchObject({ run: `c:one@${at(14, 18)}`, beside: "16-02 · vLLM", since: "since 14:18:00", lasted: "for 12 min", figures: null });
    expect(head.spoken).toStartWith("16-02 · vLLM · example-org/example-model-70b, on GPU 0, since 14:18:00");
    // An answer that cannot know this holder, and one that has another run of it only.
    for (const [runs, options] of [[[going], { told: () => false }], [[ended()], {}]]) {
      expect(headsOf(running(own, answer(runs), options))[0]).toMatchObject({ run: null, beside: "vLLM", lasted: "for 1 h" });
    }
    // Whose beginning nobody saw is told so.
    expect(headsOf(running(own, answer([run({ beganUnseen: true })])))[0]).toMatchObject({ since: "since before 14:18:00", lasted: "for at least 12 min" });
    expect(headsOf(running(summary({ holders: holders(holder("c:one", [0], { startedAtS: null })) })))[0]).toMatchObject({ since: "", lasted: "" });
  });

  test("a program without an engine, and an engine of which nothing is known, make nothing up", () => {
    const script = holder("p:two", [1], { kind: "process", container: null, account: "demo", engine: null, model: null, program: "python" });
    const bare = holder("c:three", [2], { engine: null, model: null, program: null });
    const nothing = figures("c:one", { requestsRunning: null, requestsWaiting: null, tokensOutPerS: null, firstTokenS: null });
    const told = headsOf(running(summary({ holders: holders(holder("c:one", [0], { model: null }), script, bare), engines: [nothing] })));
    expect(told.map(({ name, beside }) => [name, beside])).toEqual([["vLLM", ""], ["python", "demo"], ["Container 3f2a9c1d7b4e", ""]]);
    expect(told.map((head) => head.figures)).toEqual([
      { tokens: "", queue: "", firstToken: "", note: "The engine's figures are not known right now.", title: "" }, null, null,
    ]);
    const [part] = headsOf(running(summary({ holders: holders(holder("c:one", [0])), engines: [figures("c:one", { tokensOutPerS: null, requestsWaiting: null, firstTokenS: null })] })));
    expect(part.figures).toMatchObject({ tokens: "n/a tokens/s", queue: "8 running, n/a waiting", firstToken: "", note: "" });
  });

  describe("nothing runs", () => {
    const free = summary({ holders: holders() });

    test("that is said, with the run that ended last, by the key it has in the band and in the list", () => {
      const early = ended({ id: "c:early", firstSeenS: at(14, 16), endedAtS: at(14, 17) });
      const told = running(free, answer([early, ended()]));
      expect([told.text, told.last, told.rows]).toEqual(["No run is going on", { id: `c:one@${at(14, 18)}`, text: "Last run ended 14:24:00" }, 0]);
      expect(cardsOf(told).map(({ words, apart }) => [words, apart])).toEqual(Array(4).fill(["Free", false]));
      // Nobody saw its end.
      expect(running(free, answer([ended({ endedUnseen: true })])).last.text).toBe("Last run ended after 14:23:45");
    });

    test("no such run without an answer, without one that ended, or while the answer still has one that goes on", () => {
      for (const runs of [null, answer([]), answer([ended({ id: "c:before" }), run()])]) expect([running(free, runs).text, running(free, runs).last]).toEqual(["No run is going on", null]);
    });

    test("a run known from its record alone counts by the end it gives, and not without one", () => {
      expect(running(free, answer([ended()], { recorded: [recorded()] })).last).toEqual({ id: "r:7b1e5a90c3d2", text: "Last run ended 14:26:00" });
      const open = recorded({ startedAtS: at(14, 28), endedAtS: null });
      expect(running(free, answer([ended()], { recorded: [open] })).last.text).toBe("Last run ended 14:24:00");
      expect(running(free, answer([], { recorded: [open] })).last).toBeNull();
    });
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
        expect([told.running.text, told.running.last]).toEqual(["Who holds the cards is not known now", null]);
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

  test("a long name of one word breaks inside its head", () => {
    const body = bodyOf(":is(.host-monitor-overview-head-name, .host-monitor-overview-head-beside)");
    expect(body).toContain("min-width: 0;");
    expect(body).toContain("overflow-wrap: anywhere;");
  });

  test("the lanes keep the room of the charts' axis free, so that a moment is at one place in both", () => {
    const { axisWidth } = chartInput(ENGINE_PANEL, { keys: [], history: { t: [], stepS: 0, series: [] }, summary: null, mode: "cards" });
    expect(bodyOf(".host-monitor-overview-lanes .host-monitor-run-lanes")).toContain(`--run-names: ${axisWidth}px;`);
  });

  test("the runs of the range before step back here as in the band", () => {
    const [, parts] = css.match(/\n\.host-monitor-view\[data-waiting-runs="true"\] :is\(([^)]*)\) \{\s*opacity: 0\.4;/);
    expect(parts.split(", ")).toContain(".host-monitor-run-track");
  });
});
