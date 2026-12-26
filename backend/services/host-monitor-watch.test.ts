import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type {
  GpuReading,
  HostConcern,
  HostEngineFigures,
  HostHealth,
  HostHolder,
  HostRun,
  HostVolume,
} from "./host-monitor-types";
import type { HelperService, Reason, Told } from "./host-services-types";
import { HOST_MONITOR_FILE, createHostMonitorStore, type HostMonitorStore } from "./host-monitor-store";
import { WATCH_RULES, createHostWatch, createWatchRules } from "./host-monitor-watch";

const T0 = 1_800_000_000_000;
const S0 = T0 / 1000;
const EVERY = 5_000;
const LISTS = 15_000;
const MINUTE = 60_000;
const GIB = 1024 ** 3;

const card = (index: number, tempC: number | null, tempMarginC: number | null): GpuReading => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 50,
  memoryUsedBytes: 10 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 100,
  powerLimitW: 300,
  tempC,
  tempMarginC,
});
/** A card that slows down at 90 °C. */
const at = (index: number, tempC: number) => card(index, tempC, 90 - tempC);
const volume = (mount: string, fillPercent: number): HostVolume => ({
  id: mount.slice(1) || "root",
  mount,
  totalBytes: 100 * GIB,
  usedBytes: fillPercent * GIB,
  fillPercent,
});
const holder = (over: Partial<HostHolder> = {}): HostHolder => ({
  id: "c:one",
  kind: "container",
  container: "one",
  account: "root",
  own: false,
  startedAtS: S0 - 100,
  engine: "vLLM",
  model: "example-org/example-model",
  program: "vllm",
  settings: [],
  enginePort: 8_000,
  enginePage: true,
  cards: [{ index: 0, memoryUsedBytes: 10 * GIB, processes: 1 }],
  ...over,
});
const figures = (ms: number, requestsWaiting: number | null, tokensOutPerS: number | null): HostEngineFigures => ({
  holderId: "c:one",
  port: 8_000,
  atMs: T0 + ms,
  requestsRunning: 1,
  requestsWaiting,
  tokensOutPerS,
  tokensInPerS: null,
  firstTokenS: null,
  cachePercent: null,
  tokensOutTotal: null,
  tokensOutGrowth: null,
});
const run = (over: Partial<HostRun> = {}): HostRun => ({
  id: "c:one",
  kind: "container",
  container: "one",
  account: "root",
  own: false,
  engine: "vLLM",
  model: "example-org/example-model",
  program: "vllm",
  settings: [{ name: "port", value: "8000" }],
  enginePort: 8_000,
  cards: [0, 1],
  startedAtS: S0 - 20,
  firstSeenS: S0,
  lastSeenS: S0,
  endedAtS: null,
  endedUnseen: false,
  peakMemoryBytes: null,
  usage: null,
  ...over,
});

const healthy = (): HostHealth => ({
  atMs: T0,
  incomplete: false,
  temperatures: [],
  arrays: [],
  memoryErrors: { corrected: 0, uncorrected: 0 },
  pressure: { cpu: { some: 0 }, memory: { some: 0, full: 0 }, io: { some: 0, full: 0 } },
});

/** One of the four things of a service, as the helper tells it. */
function told(state: "unknown"): Told<never>;
function told<S extends string>(state: S, reason?: Reason | null): Told<S>;
function told(state: string, reason: Reason | null = null): Told<string> {
  const known = state !== "unknown";
  return { state, sinceMs: known ? T0 : null, reason, source: known ? "launcher" : null, confirmedAtMs: known ? T0 : null };
}
/** A service that should run and does; over: what of its states is another. */
const service = (over: Partial<HelperService["states"]> = {}, rest: Partial<HelperService> = {}): HelperService => ({
  name: "chat-large",
  revision: "0123456789ab",
  engine: "vLLM",
  model: "example-org/example-model",
  cards: [2],
  container: null,
  states: {
    definition: told("should-run"),
    instance: told("running"),
    model: told("ready"),
    intake: told("unknown"),
    ...over,
  },
  operations: [],
  deciding: false,
  ...rest,
});
/** The same when its instance has ended. */
const ended = (reason: Reason, rest: Partial<HelperService> = {}) =>
  service({ instance: told("ended", reason), model: told("not-loaded") }, rest);
const going = (verb: "start" | "stop" | "restart"): Pick<HelperService, "operations"> => ({
  operations: [{ id: "0123456789abcdef0123456789abcdef", verb, state: "going", beganAtMs: T0, endedAtMs: null, reason: null }],
});

let dir: string;
let stores: HostMonitorStore[];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "host-monitor-"));
  stores = [];
});
afterEach(() => {
  for (const store of stores) store.close();
  rmSync(dir, { recursive: true, force: true });
});

/** The watch on a file of its own and a clock that the readings move. */
function setup(cards: number[] = []) {
  let nowMs = T0;
  let broken = false;
  let saves = 0;
  const now = () => nowMs;
  const open = (remembered = cards) => {
    const real = createHostMonitorStore({ dir, intervalMs: EVERY, now });
    stores.push(real);
    const store: HostMonitorStore = {
      ...real,
      saveEvents: (saved) => {
        if (broken) throw new Error("disk full");
        saves++;
        real.saveEvents(saved);
      },
      writeState: (key, value) => {
        if (broken) throw new Error("disk full");
        real.writeState(key, value);
      },
    };
    return { store, watch: createHostWatch({ store, intervalMs: EVERY, holdersEveryMs: LISTS, cards: remembered, now }) };
  };
  let current = open();
  const set = (ms: number) => (nowMs = T0 + ms);
  return {
    at: set,
    store: () => current.store,
    saves: () => saves,
    cards: (ms: number, ...gpus: GpuReading[]) => current.watch.takeCards(set(ms), gpus),
    /** An answer with which a card is given up. */
    giveUp: (ms: number, index: number, ...gpus: GpuReading[]) => current.watch.takeCards(set(ms), gpus, [index]),
    startCards: () => current.watch.startCards(),
    /** free: the share of the memory that is free; expected: is the cards' reader to answer? */
    server: (ms: number, free: number | null = 50, expected = false) =>
      current.watch.takeServer(
        set(ms),
        { memoryUsedBytes: free === null ? null : (100 - free) * GIB, memoryTotalBytes: 100 * GIB },
        expected,
      ),
    /** A list of the holders as it comes; null: it could not be read. */
    holders: (ms: number, list: HostHolder[] | null) => {
      const atMs = set(ms);
      current.watch.takeHolders(list && { atMs, list });
    },
    volumes: (ms: number, ...list: HostVolume[]) => current.watch.takeVolumes(set(ms), list),
    engine: (ms: number, waiting: number | null, out: number | null, holders = [holder()]) =>
      current.watch.takeEngines(set(ms), holders.length === 0 ? [] : [figures(ms, waiting, out)], holders),
    /** One read of the server's health, in which everything is in order but what is given. */
    health: (ms: number, over: Partial<HostHealth> = {}) =>
      current.watch.takeHealth({ ...healthy(), atMs: set(ms), ...over }),
    /** A list of the services that the host defines, as it comes. */
    services: (ms: number, ...list: HelperService[]) => current.watch.takeServices({ atMs: set(ms), list }),
    /** It is not known any more. */
    noServices: () => current.watch.takeServices(null),
    /** A list of the holders after which nothing is known of any engine. */
    lists: (ms: number, ...holders: HostHolder[]) => current.watch.takeEngines(set(ms), [], holders),
    /** The same when the page of the holder's engine was asked and did not answer. */
    silent: (ms: number, which: HostHolder) => current.watch.takeEngines(set(ms), [], [which], [which.id]),
    run: (kind: "run-began" | "run-ended", which: HostRun, unseen = false) => current.watch.takeRun(kind, which, unseen),
    drop: (ms: number, kinds: HostConcern["kind"][]) => current.watch.drop(set(ms), kinds),
    hostPauses: (ms: number) => current.watch.hostPauses(set(ms)),
    now: () => current.watch.now()?.concerns ?? [],
    told: () => current.watch.now(),
    kinds: () => (current.watch.now()?.concerns ?? []).map(({ kind }) => kind),
    query: (rangeS = 3_600) => current.watch.query(rangeS),
    breakWrites: (on: boolean) => {
      broken = on;
    },
    restart(how: "clean" | "crash" = "clean", remembered = cards) {
      if (how === "clean") current.watch.flush();
      current.store.close();
      current = open(remembered);
    },
  };
}

describe("a card that is hot", () => {
  test("begins with the third sample in a row within 5 degrees, and tells since the first", () => {
    const h = setup();
    expect(h.told()).toBeNull();
    h.cards(0, at(0, 84), at(2, 85));
    h.cards(5_000, at(0, 84), at(2, 87));
    expect(h.told()).toBeNull();
    h.cards(10_000, at(0, 84), at(2, 86));
    expect(h.now()).toEqual([
      {
        id: expect.any(String),
        kind: "card-hot",
        subject: { card: 2 },
        beganAtS: S0,
        endedAtS: null,
        endedUnseen: false,
        figure: 87,
      },
    ]);
  });

  test("a sample in between begins the count anew; one that is not known does not", () => {
    const h = setup();
    [85, 85, 84, 85, 85].forEach((tempC, i) => h.cards(i * EVERY, at(0, tempC)));
    expect(h.now()).toEqual([]);
    h.cards(25_000, card(0, null, null));
    expect(h.now()).toEqual([]);
    h.cards(30_000, at(0, 85));
    expect(h.now()[0]).toMatchObject({ beganAtS: S0 + 15, figure: 85 });
  });

  test("samples with a long time between them are not in a row", () => {
    const h = setup();
    h.cards(0, at(0, 88));
    h.cards(5_000, at(0, 88));
    h.cards(60_000, at(0, 88));
    expect(h.now()).toEqual([]);
  });

  test("holds at the edge, and ends when it is more than 8 degrees below for three samples", () => {
    const h = setup();
    [85, 88, 85, 84, 82, 82, 81, 81, 82, 81, 81].forEach((tempC, i) => h.cards(i * EVERY, at(0, tempC)));
    expect(h.now()).toHaveLength(1);
    h.cards(55_000, at(0, 80));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-hot", beganAtS: S0, endedAtS: S0 + 45, endedUnseen: false, figure: 88 }),
    ]);
  });

  test("never where a card does not say when it slows down; not known changes nothing", () => {
    const h = setup();
    for (let i = 0; i < 5; i++) h.cards(i * EVERY, card(0, 99, null));
    expect(h.now()).toEqual([]);
    for (let i = 5; i < 8; i++) h.cards(i * EVERY, at(0, 86));
    for (let i = 8; i < 20; i++) h.cards(i * EVERY, card(0, null, null));
    expect(h.now()).toHaveLength(1);
  });
});

describe("a card that is gone", () => {
  test("one that was there before, for three answers of the reader; it ends when the card is back", () => {
    const h = setup();
    h.cards(0, at(0, 50), at(1, 50));
    h.cards(5_000, at(0, 50));
    h.cards(10_000, at(0, 50));
    expect(h.now()).toEqual([]);
    h.cards(15_000, at(0, 50));
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "card-gone", subject: { card: 1 }, beganAtS: S0 + 5, figure: null }),
    ]);
    h.cards(20_000, at(0, 50), at(1, 50));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 20, endedUnseen: false });
  });

  test("also one that is only remembered from before the start", () => {
    const h = setup([0, 3]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50));
    expect(h.now().map(({ subject }) => subject)).toEqual([{ card: 3 }]);
  });

  test("one that the monitor does not know at the next start is closed as unseen, and not looked for", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50));
    expect(h.kinds()).toEqual(["card-gone"]);
    h.at(MINUTE);
    h.restart("clean", [0]);
    h.server(MINUTE);
    for (let i = 0; i < 4; i++) h.cards(MINUTE + i * EVERY, at(0, 50));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-gone", endedAtS: S0 + 60, endedUnseen: true }),
    ]);
    expect(h.store().openConcerns()).toEqual([]);
  });

  test("a restart keeps the card and its concern: told from the first sample on, and by the answers after it", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50));
    const [gone] = h.now();
    h.restart();
    h.server(15_000);
    expect(h.now()).toEqual([gone!]);
    for (let i = 4; i < 10; i++) h.cards(i * EVERY, at(0, 50));
    expect(h.now()).toEqual([gone!]);
  });

  test("one that was hot is then no longer told as hot: nobody knows", () => {
    const h = setup();
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 88));
    expect(h.kinds()).toEqual(["card-hot"]);
    for (let i = 3; i < 6; i++) h.cards(i * EVERY);
    expect(h.kinds()).toEqual(["card-gone"]);
    expect(h.query().concerns[0]).toMatchObject({ kind: "card-hot", endedUnseen: true });
  });

  test("nor when it was hot before a restart and is gone after it", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50), at(1, 88));
    h.restart();
    for (let i = 0; i < 3; i++) h.cards(MINUTE + i * EVERY, at(0, 50));
    expect(h.kinds()).toEqual(["card-gone"]);
    expect(h.query().concerns[0]).toMatchObject({ kind: "card-hot", endedAtS: S0 + 70, endedUnseen: true });
  });

  test("one that is given up is not hot for good either", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50), at(1, 88));
    const [hot] = h.now();
    expect(hot).toMatchObject({ kind: "card-hot", subject: { card: 1 } });
    // The reader was paused for a week, and its first answer does not have the card.
    h.giveUp(7 * 24 * 60 * MINUTE, 1, at(0, 50));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...hot!, endedAtS: S0 + 7 * 86_400, endedUnseen: true }]);
    expect(h.store().openConcerns()).toEqual([]);
  });

  test("one that came back during a pause of the reader ended unseen, however short the pause", () => {
    const h = setup();
    h.cards(0, at(0, 50), at(1, 50));
    for (let i = 1; i < 4; i++) h.cards(i * EVERY, at(0, 50));
    expect(h.kinds()).toEqual(["card-gone"]);
    h.startCards();
    h.cards(25_000, at(0, 50), at(1, 50));
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-gone", endedAtS: S0 + 25, endedUnseen: true }),
    ]);
  });

  test("nor did anybody see when one cooled down during such a pause", () => {
    const h = setup();
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 88));
    expect(h.kinds()).toEqual(["card-hot"]);
    h.startCards();
    h.cards(20_000, at(0, 50));
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-hot", endedAtS: S0 + 20, endedUnseen: true }),
    ]);
  });
});

describe("a card that reads busy while nothing holds it", () => {
  const MIB = 1024 ** 2;
  /** Fully busy, no memory in use, the power of a card that works. */
  const busy = (over: Partial<GpuReading> = {}, index = 0): GpuReading => ({
    ...card(index, 40, 50),
    utilPercent: 100,
    memoryUsedBytes: 3 * MIB,
    powerW: 210,
    ...over,
  });
  const holdsCard = (index: number) => holder({ cards: [{ index, memoryUsedBytes: 10 * GIB, processes: 1 }] });
  /** An answer of the reader every 5 s, both ends included, and every 15 s a list before it; undefined: no list comes. */
  const pass = (h: ReturnType<typeof setup>, fromMs: number, toMs: number, gpu: GpuReading, list?: HostHolder[] | null) => {
    for (let ms = fromMs; ms <= toMs; ms += EVERY) {
      if (list !== undefined && (ms - fromMs) % LISTS === 0) h.holders(ms, list);
      h.cards(ms, gpu);
    }
  };

  test("begins after a minute of such answers, also when the watch starts into it, and tells since the first", () => {
    const h = setup();
    // Nobody was ever seen on it.
    pass(h, 0, 55_000, busy(), []);
    expect(h.kinds()).toEqual([]);
    h.holders(60_000, []);
    h.cards(60_000, busy());
    expect(h.now()).toEqual([
      {
        id: expect.any(String),
        kind: "card-unheld",
        subject: { card: 0 },
        beganAtS: S0,
        endedAtS: null,
        endedUnseen: false,
        figure: 210,
      },
    ]);
    expect(h.store().openConcerns()).toEqual(h.now());
  });

  test("a minute is not enough without three answers", () => {
    const rules = createWatchRules({ intervalMs: MINUTE, holdersEveryMs: MINUTE });
    const answer = (ms: number) => {
      rules.holders({ atMs: T0 + ms, list: [] });
      return rules.cards(T0 + ms, [busy()], []).map(({ kind }) => kind);
    };
    expect([answer(0), answer(MINUTE), answer(2 * MINUTE)]).toEqual([[], [], ["card-unheld"]]);
  });

  test("one answer in between begins the minute anew", () => {
    const h = setup();
    pass(h, 0, 40_000, busy(), []);
    h.cards(45_000, busy({ utilPercent: 89 }));
    pass(h, 50_000, 105_000, busy(), []);
    expect(h.kinds()).toEqual([]);
    pass(h, 110_000, 110_000, busy(), []);
    expect(h.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 + 50 })]);
  });

  test("never while the holders are not known: no list, one that could not be read, one that is too old", () => {
    const none = setup();
    pass(none, 0, 5 * MINUTE, busy());
    expect(none.kinds()).toEqual([]);

    // The last list named nobody, and that is no longer true.
    const failed = setup();
    pass(failed, 0, 40_000, busy(), []);
    pass(failed, 45_000, 5 * MINUTE, busy(), null);
    expect(failed.kinds()).toEqual([]);

    const old = setup();
    old.holders(0, []);
    pass(old, 0, 5 * MINUTE, busy());
    expect(old.kinds()).toEqual([]);

    // A clock that was set back: the list seems to come from later.
    const later = setup();
    later.holders(10 * MINUTE, []);
    pass(later, 0, 5 * MINUTE, busy());
    expect(later.kinds()).toEqual([]);
  });

  test("never with more memory in use than a card that nobody uses has, or when that or the busy share is not known", () => {
    const after = (over: Partial<GpuReading>) => {
      const h = setup();
      pass(h, 0, 2 * MINUTE, busy(over), []);
      return h.kinds();
    };
    expect(after({ memoryUsedBytes: 256 * MIB })).toEqual(["card-unheld"]);
    expect(after({ memoryUsedBytes: 256 * MIB + 1 })).toEqual([]);
    expect(after({ memoryUsedBytes: null })).toEqual([]);
    expect(after({ utilPercent: null })).toEqual([]);
    expect(after({ utilPercent: 90 })).toEqual(["card-unheld"]);
    expect(after({ utilPercent: 89 })).toEqual([]);
  });

  test("never while somebody is listed on the card; a holder of another card does not count", () => {
    const own = setup();
    pass(own, 0, 2 * MINUTE, busy(), [holdsCard(0)]);
    expect(own.kinds()).toEqual([]);
    const other = setup();
    pass(other, 0, 2 * MINUTE, busy(), [holdsCard(1)]);
    expect(other.now()).toEqual([expect.objectContaining({ kind: "card-unheld", subject: { card: 0 } })]);
  });

  test.each([
    ["a holder that appears", busy(), [holdsCard(0)]],
    ["memory in use", busy({ memoryUsedBytes: 10 * GIB }), []],
  ])("%s ends it with the third answer", (_, gpu, list) => {
    const h = setup();
    pass(h, 0, 70_000, busy(), []);
    pass(h, 75_000, 80_000, gpu, list);
    expect(h.kinds()).toEqual(["card-unheld"]);
    h.cards(85_000, gpu);
    expect(h.kinds()).toEqual([]);
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-unheld", beganAtS: S0, endedAtS: S0 + 75, endedUnseen: false }),
    ]);
  });

  test.each([
    ["with a list that names nobody", []],
    ["also while the holders are not known", null],
  ])("less than half busy for three answers ends it, %s; between the two rules it holds", (_, list) => {
    const h = setup();
    pass(h, 0, 70_000, busy(), []);
    const [begun] = h.now();
    expect(h.kinds()).toEqual(["card-unheld"]);
    pass(h, 75_000, 80_000, busy({ utilPercent: 49 }), list);
    pass(h, 85_000, 130_000, busy({ utilPercent: 50 }), []);
    pass(h, 135_000, 140_000, busy({ utilPercent: 49 }), list);
    expect(h.now()).toEqual([begun!]);
    h.cards(145_000, busy({ utilPercent: 0 }));
    expect(h.kinds()).toEqual([]);
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-unheld", endedAtS: S0 + 135, endedUnseen: false }),
    ]);
  });

  test("what is not known does not end it: no list, no busy share, no memory", () => {
    const h = setup();
    pass(h, 0, 60_000, busy(), []);
    const [begun] = h.now();
    expect(h.kinds()).toEqual(["card-unheld"]);
    pass(h, 65_000, 3 * MINUTE, busy(), null);
    pass(h, 185_000, 4 * MINUTE, busy({ utilPercent: null }), []);
    pass(h, 245_000, 5 * MINUTE, busy({ memoryUsedBytes: null }), []);
    pass(h, 305_000, 6 * MINUTE, busy(), []);
    expect(h.now()).toEqual([begun!]);
  });

  describe("while the card is read but the rule cannot decide", () => {
    /** It holds; then so many ms in which the list cannot be read, or the busy share is not known. */
    const gapped = (over: Partial<GpuReading>, list: HostHolder[] | null) => {
      const h = setup();
      pass(h, 0, 60_000, busy(), []);
      const [begun] = h.now();
      expect(h.kinds()).toEqual(["card-unheld"]);
      pass(h, 65_000, 2 * MINUTE, busy(over), list);
      return { h, begun: begun! };
    };

    test.each([
      ["no list", {}, null],
      ["no busy share", { utilPercent: null }, []],
    ])("%s: one good answer after it ends nothing, and the same concern goes on", (_, over, list) => {
      const { h, begun } = gapped(over, list);
      pass(h, 125_000, 125_000, busy({ utilPercent: 49 }), []);
      expect(h.now()).toEqual([begun]);
      pass(h, 130_000, 4 * MINUTE, busy(), []);
      expect(h.now()).toEqual([begun]);
      expect(h.query().concerns).toEqual([begun]);
    });

    test("three good answers after it end it, and that end was seen", () => {
      const { h, begun } = gapped({}, null);
      pass(h, 125_000, 135_000, busy({ utilPercent: 0 }), null);
      expect(h.query().concerns).toEqual([{ ...begun, endedAtS: S0 + 125, endedUnseen: false }]);
    });

    test("good answers before and after it are not in a row", () => {
      const h = setup();
      pass(h, 0, 60_000, busy(), []);
      const [begun] = h.now();
      pass(h, 65_000, 70_000, busy({ utilPercent: 0 }), []);
      pass(h, 75_000, 95_000, busy({ utilPercent: null }), []);
      pass(h, 100_000, 105_000, busy({ utilPercent: 0 }), []);
      expect(h.now()).toEqual([begun!]);
      h.cards(110_000, busy({ utilPercent: 0 }));
      expect(h.query().concerns).toEqual([{ ...begun!, endedAtS: S0 + 100, endedUnseen: false }]);
    });

    test("a gap in the card's own readings still means that nobody saw the end, also when the first answer after it says nothing", () => {
      const h = setup();
      pass(h, 0, 60_000, busy(), []);
      const [begun] = h.now();
      h.cards(80_000, busy({ utilPercent: null }));
      h.cards(85_000, busy({ utilPercent: null }));
      h.cards(90_000, busy({ utilPercent: 0 }));
      expect(h.query().concerns).toEqual([{ ...begun!, endedAtS: S0 + 90, endedUnseen: true }]);
    });

    test("before it begins such a time starts the minute again; one that is not longer than three answers does not", () => {
      const long = setup();
      pass(long, 0, 40_000, busy(), []);
      pass(long, 45_000, 55_000, busy(), null);
      pass(long, 60_000, 115_000, busy(), []);
      expect(long.kinds()).toEqual([]);
      pass(long, 120_000, 120_000, busy(), []);
      expect(long.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 + 60 })]);

      const short = setup();
      pass(short, 0, 40_000, busy(), []);
      pass(short, 45_000, 50_000, busy(), null);
      pass(short, 55_000, 60_000, busy(), []);
      expect(short.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 })]);
    });
  });

  test.each([
    ["the figures of its memory", { memoryUsedBytes: null }, []],
    ["the holders", {}, null],
  ])("a busy share that is known to be too low begins the minute anew, also when %s are not known", (_, missing, list) => {
    const h = setup();
    pass(h, 0, 50_000, busy(), []);
    h.holders(55_000, list);
    h.cards(55_000, busy({ utilPercent: 70, ...missing }));
    pass(h, 60_000, 115_000, busy(), []);
    expect(h.kinds()).toEqual([]);
    pass(h, 120_000, 120_000, busy(), []);
    expect(h.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 + 60 })]);
  });

  test("a list from later than the answer is not known, but for one interval of the reader", () => {
    const h = setup();
    h.holders(30_000, []);
    // The clock was set back by half a minute, and no other list comes.
    pass(h, 0, 2 * MINUTE, busy());
    expect(h.kinds()).toEqual([]);

    // A list and an answer of the same moment, stamped in either order.
    const close = setup();
    for (let ms = 0; ms <= MINUTE; ms += EVERY) {
      close.holders(ms + EVERY, []);
      close.cards(ms, busy());
    }
    expect(close.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 })]);
    const ahead = setup();
    for (let ms = 0; ms <= 2 * MINUTE; ms += EVERY) {
      ahead.holders(ms + EVERY + 1, []);
      ahead.cards(ms, busy());
    }
    expect(ahead.kinds()).toEqual([]);
  });

  describe("a clock that is set back", () => {
    const HOUR = 60 * MINUTE;

    test.each([
      ["by an hour", -HOUR],
      ["by half a minute", 35_000],
    ])("%s while it holds: it goes on, and ends by three answers, seen", (_, fromMs) => {
      const h = setup();
      pass(h, 0, 60_000, busy(), []);
      const [begun] = h.now();
      // The list is from before the change at first: from later than the answers.
      pass(h, fromMs, fromMs + 25_000, busy());
      pass(h, fromMs + 30_000, fromMs + 40_000, busy(), []);
      pass(h, fromMs + 45_000, fromMs + 50_000, busy({ utilPercent: 0 }), []);
      expect(h.now()).toEqual([begun!]);
      h.cards(fromMs + 55_000, busy({ utilPercent: 0 }));
      expect(h.now()).toEqual([]);
      expect(h.store().openConcerns()).toEqual([]);
      const endedAtS = Math.max(S0, S0 + (fromMs + 45_000) / 1000);
      h.at(2 * MINUTE);
      expect(h.query().concerns).toEqual([{ ...begun!, endedAtS, endedUnseen: false }]);
    });

    test.each([
      ["by an hour", -HOUR],
      ["by half a minute", 10_000],
    ])("%s while its minute runs: the minute starts again", (_, fromMs) => {
      const h = setup();
      pass(h, 0, 40_000, busy(), []);
      pass(h, fromMs, fromMs + 55_000, busy(), []);
      expect(h.kinds()).toEqual([]);
      pass(h, fromMs + 60_000, fromMs + 60_000, busy(), []);
      expect(h.now()).toEqual([expect.objectContaining({ kind: "card-unheld", beganAtS: S0 + fromMs / 1000 })]);
    });

    test("also when the rule cannot decide until the clock is past the last answer again", () => {
      const h = setup();
      pass(h, 0, 40_000, busy(), []);
      pass(h, 20_000, 40_000, busy(), null);
      pass(h, 45_000, 100_000, busy(), []);
      expect(h.kinds()).toEqual([]);
      pass(h, 105_000, 105_000, busy(), []);
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 45 })]);
    });
  });

  test("the figure is the highest power while it holds; none where the card does not tell it", () => {
    const h = setup();
    [200, 214, 205].forEach((powerW, i) => pass(h, i * 30_000, i * 30_000 + 25_000, busy({ powerW }), []));
    expect(h.now()[0]).toMatchObject({ kind: "card-unheld", figure: 214 });
    pass(h, 90_000, 90_000, busy({ powerW: 231.5 }), []);
    pass(h, 95_000, 95_000, busy({ powerW: null }), []);
    expect(h.now()[0]).toMatchObject({ figure: 231.5 });
    const none = setup();
    pass(none, 0, 60_000, busy({ powerW: null }), []);
    expect(none.now()[0]).toMatchObject({ kind: "card-unheld", figure: null });
  });

  test("a card that is told as gone is no longer told as this either", () => {
    const h = setup();
    pass(h, 0, 60_000, busy(), []);
    expect(h.kinds()).toEqual(["card-unheld"]);
    for (let ms = 65_000; ms <= 75_000; ms += EVERY) h.cards(ms);
    expect(h.kinds()).toEqual(["card-gone"]);
    expect(h.query().concerns[0]).toMatchObject({ kind: "card-unheld", endedAtS: S0 + 75, endedUnseen: true });
  });

  test("nor is one that is given up", () => {
    const lost = setup([0]);
    pass(lost, 0, 60_000, busy(), []);
    expect(lost.kinds()).toEqual(["card-unheld"]);
    lost.giveUp(7 * 24 * 60 * MINUTE, 0);
    expect(lost.now()).toEqual([]);
    expect(lost.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-unheld", endedAtS: S0 + 7 * 86_400, endedUnseen: true }),
    ]);
  });

  test("the minute before it goes with a card that is gone", () => {
    const h = setup();
    pass(h, 0, 30_000, busy(), []);
    h.giveUp(35_000, 0);
    pass(h, 40_000, 95_000, busy(), []);
    expect(h.kinds()).toEqual([]);
  });

  test("over a pause of the reader nobody saw its end, however short the pause", () => {
    const h = setup();
    pass(h, 0, 60_000, busy(), []);
    h.startCards();
    h.cards(65_000, busy({ utilPercent: 0 }));
    expect(h.query().concerns).toEqual([
      expect.objectContaining({ kind: "card-unheld", endedAtS: S0 + 65, endedUnseen: true }),
    ]);
  });

  test("the list from before a pause of the reader counts no more after it", () => {
    const early = setup();
    pass(early, 0, 45_000, busy(), []);
    early.startCards();
    pass(early, 50_000, 60_000, busy());
    expect(early.kinds()).toEqual([]);
  });

  test("a restart: one that still holds goes on as the same row", () => {
    const h = setup([0]);
    pass(h, 0, 60_000, busy(), []);
    const [begun] = h.now();
    expect(h.kinds()).toEqual(["card-unheld"]);
    h.restart("crash");
    pass(h, 2 * MINUTE, 3 * MINUTE, busy(), []);
    expect(h.now()).toEqual([begun!]);
  });
});

describe("a thing that is read while its figure is not known for a while", () => {
  type Reads = ReturnType<typeof setup>;
  const HEALTH = 30_000;
  const sensor = (celsius: number | null) => ({ id: "nvme-nvme0", kind: "nvme" as const, name: "NVMe nvme0", celsius, limitC: 80 });
  const waits = (full: number | null) => ({
    pressure: { cpu: { some: 0 }, memory: { some: 0, full }, io: { some: 0, full: 0 } },
  });
  /** Every kind that takes several good readings to end: how far apart its readings are, and one of them. */
  const KINDS: [string, number, (h: Reads, ms: number, say: "bad" | "good" | "unknown") => void][] = [
    ["card-hot", EVERY, (h, ms, say) => h.cards(ms, say === "unknown" ? card(0, null, 5) : at(0, say === "bad" ? 88 : 81))],
    ["memory-low", EVERY, (h, ms, say) => h.server(ms, { bad: 2, good: 9, unknown: null }[say])],
    ["sensor-hot", HEALTH, (h, ms, say) => h.health(ms, { temperatures: [sensor({ bad: 78, good: 74, unknown: null }[say])] })],
    ["memory-pressure", HEALTH, (h, ms, say) => h.health(ms, waits({ bad: 40, good: 0, unknown: null }[say]))],
    [
      "card-unheld",
      EVERY,
      (h, ms, say) => {
        h.holders(ms, []);
        const utilPercent = { bad: 100, good: 0, unknown: null }[say];
        h.cards(ms, { ...card(0, 40, 50), utilPercent, memoryUsedBytes: 0 });
      },
    ],
  ];

  test.each(KINDS)("%s: one good reading after it ends nothing; three do, and that was seen", (kind, everyMs, read) => {
    const h = setup();
    let i = 0;
    const say = (what: "bad" | "good" | "unknown", times: number) => {
      for (let left = times; left > 0; left--) read(h, i++ * everyMs, what);
    };
    // The longest of them, a minute at every 5 s.
    say("bad", 13);
    const [begun] = h.now();
    expect(h.kinds().map(String)).toEqual([kind]);
    say("unknown", 5);
    say("good", 1);
    say("bad", 13);
    expect(h.query().concerns).toEqual([begun!]);
    say("unknown", 5);
    const endedAtS = S0 + (i * everyMs) / 1000;
    say("good", 3);
    expect(h.query().concerns).toEqual([{ ...begun!, endedAtS, endedUnseen: false }]);
  });

  test.each(KINDS)("%s: good readings from before and after a clock that is set back are not in a row", (kind, everyMs, read) => {
    const h = setup();
    const say = (what: "bad" | "good" | "unknown", from: number, to = from) => {
      for (let i = from; i <= to; i++) read(h, i * everyMs, what);
    };
    say("bad", 0, 12);
    const [begun] = h.now();
    expect(h.kinds().map(String)).toEqual([kind]);
    say("good", 13, 14);
    say("unknown", 15, 19);
    // Back, first with a reading by which the rule cannot decide.
    say("unknown", 7);
    say("good", 8, 9);
    expect(h.now()).toEqual([begun!]);
    // And back once more, now with a good one.
    say("good", 2, 3);
    expect(h.now()).toEqual([begun!]);
    say("good", 4);
    expect(h.now()).toEqual([]);
    h.at(20 * everyMs);
    const endedAtS = S0 + (2 * everyMs) / 1000;
    expect(h.query().concerns).toEqual([{ ...begun!, endedAtS, endedUnseen: false }]);
  });
});

describe("a reader that is silent", () => {
  /** So many samples without an answer, the first at the given time. */
  const silent = (h: ReturnType<typeof setup>, count: number, fromMs: number) => {
    for (let i = 0; i < count; i++) h.server(fromMs + i * EVERY, 50, true);
  };

  test("after more than six samples in a row, since the first of them, until the next answer", () => {
    const h = setup();
    h.cards(0, at(0, 50));
    silent(h, 6, 5_000);
    expect(h.now()).toEqual([]);
    h.server(35_000, 50, true);
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "reader-silent", subject: {}, beganAtS: S0 + 5, figure: null }),
    ]);
    h.server(40_000, 50, true);
    h.cards(42_000, at(0, 50));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 42, endedUnseen: false });
  });

  test("a clock set forward, or a machine that stood still, is no silence", () => {
    const h = setup();
    h.cards(0, at(0, 50));
    silent(h, 3, 5_000);
    silent(h, 6, 120 * MINUTE);
    expect(h.now()).toEqual([]);
    h.server(120 * MINUTE + 30_000, 50, true);
    expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 7_200 })]);
  });

  test("a clock set back hides none", () => {
    const h = setup();
    h.cards(0, at(0, 50));
    silent(h, 3, 5_000);
    silent(h, 7, -60 * MINUTE);
    expect(h.now()).toEqual([expect.objectContaining({ kind: "reader-silent", beganAtS: S0 - 3_600 })]);
  });

  test("not where none is expected to answer: a pause, a stop, a server without cards", () => {
    const h = setup();
    for (let i = 0; i < 20; i++) h.server(i * EVERY);
    expect(h.now()).toEqual([]);
  });

  test("a pause takes it away: whether it would have answered nobody knows", () => {
    const h = setup();
    silent(h, 7, 0);
    expect(h.kinds()).toEqual(["reader-silent"]);
    h.server(40_000, 50, false);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 40, endedUnseen: true });
  });
});

describe("a filesystem that is full", () => {
  test("from 90 percent until it is below 88, each on its own", () => {
    const h = setup();
    h.volumes(0, volume("/", 40), volume("/data", 89.99));
    expect(h.now()).toEqual([]);
    h.volumes(MINUTE, volume("/", 40), volume("/data", 90));
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "volume-full", subject: { volume: "/data" }, beganAtS: S0 + 60, figure: 90 }),
    ]);
    h.volumes(2 * MINUTE, volume("/", 40), volume("/data", 93.2));
    h.volumes(3 * MINUTE, volume("/", 40), volume("/data", 88));
    expect(h.now()[0]!.figure).toBe(93.2);
    h.volumes(4 * MINUTE, volume("/", 40), volume("/data", 87.9));
    expect(h.now()).toEqual([]);
  });

  test("one that is not in the answer holds; after ten answers nobody knows when it ended", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    for (let i = 1; i < 10; i++) h.volumes(i * MINUTE, volume("/", 40));
    expect(h.kinds()).toEqual(["volume-full"]);
    h.volumes(10 * MINUTE, volume("/", 40));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedUnseen: true });
  });
});

describe("memory that is nearly used up", () => {
  test("below 5 percent free for three samples, until above 8 for three; the least is told", () => {
    const h = setup();
    [4, 4, 5, 4.5, 3, 4, 7, 8, 8.5, 9, 7, 8.1, 9].forEach((free, i) => h.server(i * EVERY, free));
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "memory-low", subject: {}, beganAtS: S0 + 15, figure: 3 }),
    ]);
    h.server(65_000, null);
    h.server(70_000, 9);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 55, endedUnseen: false });
  });
});

describe("the server's health", () => {
  /** The time between two reads. */
  const READS = 30_000;
  const raid = (missing: number | null, running: boolean | null = true, name = "md0") => ({
    name,
    level: "raid1",
    devices: 2,
    missing,
    running,
    action: "idle",
    progress: null,
  });
  const sensor = (celsius: number | null, limitC: number | null = 80, id = "nvme-nvme0") => ({
    id,
    kind: "nvme" as const,
    name: `NVMe ${id.slice(5)}`,
    celsius,
    limitC,
  });
  const errors = (corrected: number | null, uncorrected: number | null = 0) => ({ memoryErrors: { corrected, uncorrected } });
  const waits = (full: number | null) => ({
    pressure: { cpu: { some: 99 }, memory: { some: 99, full }, io: { some: 99, full: 99 } },
  });
  /** The reads one after the other, from the given one on. */
  const reads = (h: ReturnType<typeof setup>, from: number, ...list: Partial<HostHealth>[]) =>
    list.forEach((over, i) => h.health((from + i) * READS, over));

  describe("an array that is degraded", () => {
    test("from the first read with a device missing until none is, each on its own; the most is told", () => {
      const h = setup();
      reads(h, 0, { arrays: [raid(0), raid(0, true, "md1")] });
      expect(h.now()).toEqual([]);
      reads(h, 1, { arrays: [raid(1), raid(0, true, "md1")] });
      expect(h.now()).toEqual([
        {
          id: expect.any(String),
          kind: "array-degraded",
          subject: { array: "md0" },
          beganAtS: S0 + 30,
          endedAtS: null,
          endedUnseen: false,
          figure: 1,
        },
      ]);
      reads(h, 2, { arrays: [raid(2), raid(1, true, "md1")] }, { arrays: [raid(1), raid(1, true, "md1")] });
      expect(h.now().map(({ subject, figure }) => [subject.array, figure])).toEqual([["md0", 2], ["md1", 1]]);
      reads(h, 4, { arrays: [raid(0), raid(1, true, "md1")] });
      expect(h.now().map(({ subject }) => subject.array)).toEqual(["md1"]);
      expect(h.query().concerns[0]).toMatchObject({ subject: { array: "md0" }, endedAtS: S0 + 120, endedUnseen: false, figure: 2 });
    });

    test("one that is not running, without a figure, until it runs; one of a level that can miss none too", () => {
      for (const after of [raid(0), { ...raid(null), level: "raid0" }, { ...raid(null), level: "linear" }]) {
        const h = setup();
        reads(h, 0, { arrays: [raid(null, false)] }, { arrays: [raid(0, false)] });
        expect(h.now()).toEqual([expect.objectContaining({ kind: "array-degraded", figure: null })]);
        reads(h, 2, { arrays: [after] });
        expect(h.now()).toEqual([]);
        h.store().close();
        rmSync(join(dir, HOST_MONITOR_FILE), { force: true });
      }
    });

    test("one that is checked or repaired is none; what is not known neither begins nor ends one", () => {
      const h = setup();
      reads(h, 0, { arrays: [{ ...raid(0), action: "check", progress: 0.5 }] }, { arrays: [raid(null, null)] }, { arrays: [raid(null)] });
      expect(h.now()).toEqual([]);
      reads(h, 3, { arrays: [raid(1)] }, { arrays: [raid(null)] }, { arrays: [raid(0, null)] }, { arrays: null });
      expect(h.kinds()).toEqual(["array-degraded"]);
    });

    test("one that runs again holds until it is known that none is missing, however long that takes", () => {
      const h = setup();
      reads(h, 0, { arrays: [raid(null, false)] }, ...Array.from({ length: 12 }, () => ({ arrays: [raid(null)] })));
      expect(h.now()).toEqual([expect.objectContaining({ kind: "array-degraded", beganAtS: S0, figure: null })]);
      reads(h, 13, { arrays: [{ ...raid(null), level: null }] }, { arrays: [raid(1)] });
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0, figure: 1 })]);
      reads(h, 15, { arrays: [raid(0)] });
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([expect.objectContaining({ endedAtS: S0 + 450, endedUnseen: false, figure: 1 })]);
    });

    test("one that is in none of ten reads is no longer followed: nobody knows when it ended", () => {
      const h = setup();
      reads(h, 0, { arrays: [raid(1)] }, ...Array.from({ length: 9 }, () => ({ arrays: [] })));
      expect(h.kinds()).toEqual(["array-degraded"]);
      // Seen again, the count begins anew.
      reads(h, 10, { arrays: [raid(1)] }, ...Array.from({ length: 9 }, () => ({ arrays: null })));
      expect(h.kinds()).toEqual(["array-degraded"]);
      reads(h, 20, { arrays: [] });
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([expect.objectContaining({ endedAtS: S0 + 600, endedUnseen: true })]);
    });
  });

  test("memory errors that could not be corrected: while the count is above 0, with the highest", () => {
    const h = setup();
    reads(h, 0, errors(0, 0), errors(0, 1), errors(0, 3), errors(0, null), { memoryErrors: null });
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "memory-uncorrected", subject: {}, beganAtS: S0 + 30, figure: 3 }),
    ]);
    reads(h, 5, errors(0, 0));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 150, endedUnseen: false, figure: 3 });
  });

  describe("memory errors that were corrected", () => {
    const HOUR = 3_600_000 / READS;
    const same = (count: number, corrected: number) => Array.from({ length: count }, () => errors(corrected));

    test("begin when the count grows, not by the count itself, and end an hour after the last growth", () => {
      const h = setup();
      reads(h, 0, errors(40), errors(40));
      expect(h.now()).toEqual([]);
      reads(h, 2, errors(42), errors(42), errors(null), errors(47));
      expect(h.now()).toEqual([
        expect.objectContaining({ kind: "memory-corrected", subject: {}, beganAtS: S0 + 60, figure: 7 }),
      ]);
      reads(h, 6, ...same(HOUR - 1, 47));
      expect(h.kinds()).toEqual(["memory-corrected"]);
      reads(h, 5 + HOUR, errors(47));
      expect(h.now()).toEqual([]);
      expect(h.query(7_200).concerns).toEqual([
        expect.objectContaining({ beganAtS: S0 + 60, endedAtS: S0 + 150 + 3_600, endedUnseen: false, figure: 7 }),
      ]);
      // The next one counts from here.
      reads(h, 6 + HOUR, errors(48));
      expect(h.now()).toEqual([expect.objectContaining({ figure: 1 })]);
    });

    test("a count that went back is no growth, and the next growth counts from there", () => {
      const h = setup();
      reads(h, 0, errors(40), errors(3));
      expect(h.now()).toEqual([]);
      reads(h, 2, errors(5));
      expect(h.now()[0]).toMatchObject({ figure: 2 });
    });

    test("a restart changes neither the hour nor the figure, and what was counted meanwhile is in it", () => {
      const h = setup();
      reads(h, 0, errors(1), errors(3));
      h.restart("crash");
      reads(h, 3, errors(3));
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 30, figure: 2 })]);
      h.restart("crash");
      reads(h, 5, errors(7), ...same(HOUR - 1, 7));
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 30, figure: 6 })]);
      reads(h, 5 + HOUR, errors(7));
      expect(h.now()).toEqual([]);
      // Growth nobody watched is one too, as is the end of an hour that passed meanwhile.
      h.restart();
      reads(h, 200, errors(8));
      expect(h.now()).toEqual([expect.objectContaining({ figure: 1 })]);
      h.restart();
      reads(h, 200 + 2 * HOUR, errors(8));
      expect(h.now()).toEqual([]);
      expect(h.query(86_400).concerns.at(-1)).toMatchObject({ endedUnseen: true, figure: 1 });
    });

    test("a growth that is in the file without its concern begins one at the start, until an hour after the growth", () => {
      const h = setup();
      reads(h, 0, errors(40));
      // The power is cut after the count was written and before the concern was.
      h.store().saveEvents = () => {
        throw new Error("no power");
      };
      expect(() => reads(h, 1, errors(42))).toThrow("no power");
      h.restart("crash");
      expect(h.store().openConcerns()).toEqual([]);
      h.server(2 * READS);
      const lost = { kind: "memory-corrected", subject: {}, beganAtS: S0 + 30, endedAtS: null };
      expect(h.now()).toEqual([expect.objectContaining({ ...lost, figure: 2 })]);
      expect(h.store().openConcerns()).toEqual(h.now());
      // The machine counts from 0 again.
      reads(h, 3, ...same(HOUR - 2, 0));
      expect(h.now()).toEqual([expect.objectContaining({ ...lost, figure: 2 })]);
      reads(h, 1 + HOUR, errors(0));
      expect(h.now()).toEqual([]);
      expect(h.query(7_200).concerns).toEqual([
        expect.objectContaining({ beganAtS: S0 + 30, endedAtS: S0 + 30 + 3_600, endedUnseen: false }),
      ]);
      // It is over, also for a clock that was set back since.
      h.at(MINUTE);
      h.restart("crash");
      reads(h, 3, errors(0));
      expect(h.now()).toEqual([]);
    });

    test("a growth of which only the count was written is in the figure after the start, also when the count begins anew", () => {
      const h = setup();
      reads(h, 0, errors(10), errors(11));
      h.store().saveEvents = () => {
        throw new Error("no power");
      };
      expect(() => reads(h, 2, errors(14))).toThrow("no power");
      h.restart("crash");
      expect(h.store().openConcerns()).toEqual([expect.objectContaining({ figure: 1 })]);
      h.server(3 * READS);
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 30, figure: 4 })]);
      expect(h.store().openConcerns()).toEqual(h.now());
      reads(h, 4, errors(14), errors(0), errors(3));
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 30, figure: 7 })]);
    });

    test("a growth after the hour begins another concern; the old one ended with its hour, unseen when nothing was read then", () => {
      const h = setup();
      reads(h, 0, errors(1), errors(2), ...same(HOUR - 2, 2));
      h.restart();
      reads(h, 2 * HOUR, errors(5));
      const old = { beganAtS: S0 + 30, endedAtS: S0 + 30 + 3_600, endedUnseen: true, figure: 1 };
      const next = { beganAtS: S0 + 7_200, endedAtS: null, figure: 3 };
      expect(h.query(86_400).concerns).toEqual([expect.objectContaining(old), expect.objectContaining(next)]);
      // The same while it is read all the time.
      reads(h, 2 * HOUR + 1, ...same(HOUR - 1, 5), errors(6));
      expect(h.query(86_400).concerns.slice(1)).toEqual([
        expect.objectContaining({ ...next, endedAtS: S0 + 10_800, endedUnseen: false }),
        expect.objectContaining({ beganAtS: S0 + 10_800, endedAtS: null, figure: 1 }),
      ]);
    });

    test("one whose end was not written before the process ended does not go on with the next growth", () => {
      const h = setup();
      reads(h, 0, errors(1), errors(2), ...same(HOUR - 1, 2));
      h.store().saveEvents = () => {
        throw new Error("no power");
      };
      expect(() => reads(h, 1 + HOUR, errors(2))).toThrow("no power");
      h.restart("crash");
      reads(h, 3 + HOUR, errors(4));
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 3_690, figure: 2 })]);
      expect(h.query(86_400).concerns[0]).toMatchObject({ beganAtS: S0 + 30, endedUnseen: true, figure: 1 });
    });

    test("a growth after the hour is another concern also when only its count was written before the process ended", () => {
      const h = setup();
      reads(h, 0, errors(1), errors(2));
      h.restart("crash");
      h.store().saveEvents = () => {
        throw new Error("no power");
      };
      expect(() => reads(h, 2 * HOUR, errors(5))).toThrow("no power");
      h.restart("crash");
      h.server((2 * HOUR + 1) * READS);
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 7_200, figure: 3 })]);
      expect(h.query(86_400).concerns[0]).toMatchObject({ beganAtS: S0 + 30, endedUnseen: true, figure: 1 });
    });

    test("one that began at such a start counts what grows after it; a growth of more than an hour ago begins none", () => {
      const h = setup();
      const saved = (grewAtMs: number) =>
        h.store().writeState("memoryErrorsCorrected", JSON.stringify({ count: 42, grewAtMs }));
      saved(T0);
      h.at(3_600_000);
      h.restart("crash");
      reads(h, HOUR, errors(42));
      expect([h.now(), h.query(86_400).concerns]).toEqual([[], []]);
      saved(T0 + 3_600_000);
      h.restart("crash");
      reads(h, HOUR + 1, errors(45));
      expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 3_600, figure: 3 })]);
    });

    test("one that was closed as unseen does not begin anew at a start within the hour", () => {
      const h = setup();
      reads(h, 0, errors(1), errors(3), ...Array.from({ length: 10 }, () => errors(null)));
      h.restart("crash");
      reads(h, 13, errors(3));
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([expect.objectContaining({ endedUnseen: true, figure: 2 })]);
    });
  });

  test("a sensor from 5 degrees under its limit on, until three reads in a row are below that; the highest is told", () => {
    const h = setup();
    reads(h, 0, { temperatures: [sensor(74.9), sensor(99, null, "nvme-nvme1")] });
    expect(h.now()).toEqual([]);
    reads(h, 1, { temperatures: [sensor(75)] }, { temperatures: [sensor(78)] }, { temperatures: [sensor(null)] }, { temperatures: [sensor(75)] });
    expect(h.now()).toEqual([
      expect.objectContaining({
        kind: "sensor-hot",
        subject: { sensor: { id: "nvme-nvme0", name: "NVMe nvme0" } },
        beganAtS: S0 + 30,
        figure: 78,
      }),
    ]);
    reads(h, 5, { temperatures: [sensor(74.9)] }, { temperatures: [sensor(74.9)] });
    expect(h.kinds()).toEqual(["sensor-hot"]);
    reads(h, 7, { temperatures: [sensor(74.9)] });
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 150, endedUnseen: false, figure: 78 });
  });

  test("a sensor that changes between 5 and 6 degrees under its limit at every read is one concern", () => {
    const h = setup();
    reads(h, 0, ...Array.from({ length: 40 }, (_, i) => ({ temperatures: [sensor(i % 2 === 0 ? 75 : 74)] })));
    expect(h.now()).toEqual([expect.objectContaining({ kind: "sensor-hot", beganAtS: S0, figure: 75 })]);
    expect(h.query().concerns).toHaveLength(1);
  });

  test("a sensor that is at least 7 degrees under its limit is no longer hot at that read", () => {
    const h = setup();
    reads(h, 0, { temperatures: [sensor(77)] }, { temperatures: [sensor(73.1)] });
    expect(h.kinds()).toEqual(["sensor-hot"]);
    reads(h, 2, { temperatures: [sensor(77)] }, { temperatures: [sensor(33)] });
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([expect.objectContaining({ endedAtS: S0 + 90, endedUnseen: false, figure: 77 })]);
    reads(h, 4, { temperatures: [sensor(75)] }, { temperatures: [sensor(73)] });
    expect(h.now()).toEqual([]);
  });

  test("a sensor that has no figure for ten reads is no longer told as hot", () => {
    const h = setup();
    reads(h, 0, { temperatures: [sensor(79)] }, ...Array.from({ length: 9 }, () => ({ temperatures: [sensor(null)] })));
    expect(h.kinds()).toEqual(["sensor-hot"]);
    reads(h, 10, { temperatures: [] });
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 300, endedUnseen: true });
  });

  test("memory pressure: three reads in a row from 10 percent on, until three in a row are under it", () => {
    const h = setup();
    reads(h, 0, waits(10), waits(12), waits(9.99), waits(10), waits(11));
    expect(h.now()).toEqual([]);
    reads(h, 5, waits(10));
    expect(h.now()).toEqual([
      expect.objectContaining({ kind: "memory-pressure", subject: {}, beganAtS: S0 + 90, figure: 11 }),
    ]);
    reads(h, 6, waits(40), waits(9), waits(9), waits(10), waits(9), waits(9));
    expect(h.kinds()).toEqual(["memory-pressure"]);
    reads(h, 12, waits(0));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns[0]).toMatchObject({ endedAtS: S0 + 300, endedUnseen: false, figure: 40 });
  });

  test("the pressure of the processors and of the disks is never a concern", () => {
    const h = setup();
    reads(h, 0, ...Array.from({ length: 6 }, () => waits(0)));
    expect(h.now()).toEqual([]);
  });

  test("a restart: what still holds goes on as the same row, what does not ended unseen", () => {
    const h = setup();
    const bad = { arrays: [raid(1)], temperatures: [sensor(79)], ...errors(0, 2), ...waits(20) };
    reads(h, 0, bad, bad, bad);
    const before = h.now();
    expect(h.kinds().sort()).toEqual(["array-degraded", "memory-pressure", "memory-uncorrected", "sensor-hot"]);
    h.restart("crash");
    h.server(3 * READS);
    expect(h.now()).toEqual(before);
    reads(h, 4, bad);
    expect(h.now()).toEqual(before);
    h.restart();
    reads(h, 10, { arrays: [raid(0)], temperatures: [sensor(50)] });
    expect(h.now()).toEqual([]);
    expect(h.query().concerns.map(({ endedAtS, endedUnseen }) => [endedAtS, endedUnseen])).toEqual(
      before.map(() => [S0 + 300, true]),
    );
    expect(h.store().openConcerns()).toEqual([]);
  });

  test("what is not read any more is closed as unseen", () => {
    const h = setup();
    reads(h, 0, errors(1), { arrays: [raid(1)], ...errors(2, 1) });
    h.drop(MINUTE, ["array-degraded", "memory-uncorrected", "memory-corrected"]);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns.map(({ endedUnseen }) => endedUnseen)).toEqual([true, true, true]);
  });
});

describe("an engine that has requests waiting and writes nothing", () => {
  test("for two minutes, until it writes or nothing waits", () => {
    const h = setup();
    for (let ms = 0; ms < 2 * MINUTE; ms += LISTS) h.engine(ms, ms === LISTS ? 12 : 4, 0);
    expect(h.now()).toEqual([]);
    h.engine(2 * MINUTE, 4, 0);
    expect(h.now()).toEqual([
      expect.objectContaining({
        kind: "engine-waiting",
        subject: { engine: { holderId: "c:one", port: 8_000, name: "vLLM", model: "example-org/example-model" } },
        beganAtS: S0,
        figure: 12,
      }),
    ]);
    h.engine(2 * MINUTE + LISTS, 4, 0.5);
    expect(h.now()).toEqual([]);
  });

  test("a rate or a queue that is not known is no silence and no end", () => {
    const h = setup();
    for (let i = 0; i < 20; i++) h.engine(i * LISTS, 4, null);
    for (let i = 20; i < 40; i++) h.engine(i * LISTS, null, 0);
    expect(h.now()).toEqual([]);
    for (let i = 40; i < 49; i++) h.engine(i * LISTS, 4, 0);
    expect(h.now()).toHaveLength(1);
    h.engine(49 * LISTS, null, null);
    h.engine(50 * LISTS, 4, null);
    expect(h.now()).toHaveLength(1);
    h.engine(51 * LISTS, 0, null);
    expect(h.now()).toEqual([]);
  });

  test("the most that waited counts also when the rate of that reading is not known", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    h.engine(9 * LISTS, 25, null);
    expect(h.now()[0]!.figure).toBe(25);
    h.engine(10 * LISTS, 0, null);
    expect(h.query().concerns).toEqual([expect.objectContaining({ endedAtS: S0 + 150, figure: 25 })]);
    // The same before it is a concern.
    for (let i = 20; i < 29; i++) h.engine(i * LISTS, i === 23 ? 30 : 4, i === 23 ? null : 0);
    expect(h.now()).toEqual([expect.objectContaining({ beganAtS: S0 + 300, figure: 30 })]);
  });

  test("holders that wait and go before it is a concern leave nothing behind", () => {
    const rules = createWatchRules({ intervalMs: EVERY, holdersEveryMs: LISTS });
    for (let i = 0; i < 50; i++) {
      const each = holder({ id: `c:${i}` });
      expect(rules.engines(T0 + i * LISTS, [{ ...figures(i * LISTS, 4, 0), holderId: each.id }], [each], [])).toEqual([]);
      expect(rules.pendingCount()).toBe(1);
    }
    rules.engines(T0 + 50 * LISTS, [], [], []);
    expect(rules.pendingCount()).toBe(0);
  });

  const anotherModel = holder({ model: "example-org/another-model" });
  test.each([
    ["another model", [holder()], anotherModel],
    ["another engine", [holder()], holder({ engine: "SGLang", model: null })],
    ["another model than one that was known only later", [holder({ model: null }), holder()], anotherModel],
  ])("%s in the same container waits anew", (_name, first, other) => {
    const h = setup();
    for (let i = 0; i < 8; i++) h.engine(i * LISTS, 4, 0, [first[Math.min(i, first.length - 1)]!]);
    for (let i = 8; i < 16; i++) {
      h.engine(i * LISTS, 4, 0, [other]);
      expect(h.now()).toEqual([]);
    }
    h.engine(16 * LISTS, 4, 0, [other]);
    expect(h.now()).toEqual([
      expect.objectContaining({
        beganAtS: S0 + 120,
        subject: { engine: { holderId: "c:one", port: 8_000, name: other.engine, model: other.model } },
      }),
    ]);
  });

  test("a wait keeps what was known of its engine when the list that makes it a concern does not say it", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0, [i < 8 ? holder() : holder({ model: null })]);
    expect(h.now()[0]!.subject.engine!.model).toBe("example-org/example-model");
  });

  test("one that ended during a pause of the reader ended unseen, however short the pause", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    h.startCards();
    h.engine(9 * LISTS, 0, null);
    expect(h.query().concerns).toEqual([expect.objectContaining({ endedAtS: S0 + 135, endedUnseen: true })]);
  });

  test("a time in which it was not read is not counted", () => {
    const h = setup();
    h.engine(0, 4, 0);
    h.engine(3 * MINUTE, 4, 0);
    expect(h.now()).toEqual([]);
  });

  test("an engine that is gone has nothing waiting", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    expect(h.now()).toHaveLength(1);
    h.engine(9 * LISTS, null, null, []);
    expect(h.now()).toEqual([]);
  });

  test("one that hangs completely keeps its concern, and from the tenth list without figures on it is told so", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    for (let i = 0; i < 3; i++) h.server(8 * LISTS + i);
    const [before] = h.now();
    const silent: HostConcern = { ...before!, noFigures: "unanswered" };
    // Nine without, one that says something, and the count begins anew.
    for (let i = 9; i < 18; i++) h.silent(i * LISTS, holder());
    h.engine(18 * LISTS, 4, 0);
    for (let i = 19; i < 28; i++) h.silent(i * LISTS, holder());
    expect(h.now()).toEqual([before!]);
    // A page that says neither how many wait nor what is written counts as none, but it answered.
    h.engine(28 * LISTS, null, null);
    expect(h.now()).toEqual([{ ...before!, noFigures: "unknown" }]);
    for (let i = 29; i < 100; i++) {
      h.silent(i * LISTS, holder());
      h.server(i * LISTS);
      expect(h.told()?.concerns).toEqual([silent]);
    }
    expect(h.query().concerns).toEqual([silent]);
    // It answers again, though the rule cannot decide by that yet.
    h.engine(100 * LISTS, 4, null);
    expect(h.now()).toEqual([before!]);
    h.engine(101 * LISTS, 4, 0.5);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...before!, endedAtS: S0 + 1_515, endedUnseen: false }]);
  });

  test("while its page is silent: another known model or a holder that is gone is an end somebody saw", () => {
    for (const [turn, list] of [[holder({ model: "example-org/another-model" })], []].entries()) {
      const h = setup();
      const from = turn * 100 * LISTS;
      for (let i = 0; i < 9; i++) h.engine(from + i * LISTS, 4, 0);
      for (let i = 9; i < 30; i++) h.silent(from + i * LISTS, holder());
      expect(h.now()).toEqual([expect.objectContaining({ noFigures: "unanswered" })]);
      const [{ noFigures, ...before }] = h.now() as [HostConcern];
      h.lists(from + 30 * LISTS, ...list);
      expect(h.now()).toEqual([]);
      expect(h.query().concerns.at(-1)).toEqual({ ...before, endedAtS: before.beganAtS + 450, endedUnseen: false });
    }
  });

  test("after a restart it goes on, and what is known again only then may have ended unseen", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    const [before] = h.now();
    for (let i = 9; i < 30; i++) h.silent(i * LISTS, holder());
    h.restart();
    for (let i = 40; i < 49; i++) h.silent(i * LISTS, holder());
    expect(h.now()).toEqual([before!]);
    h.silent(49 * LISTS, holder());
    expect(h.now()).toEqual([{ ...before!, noFigures: "unanswered" }]);
    h.engine(50 * LISTS, 0, 5);
    expect(h.query().concerns).toEqual([{ ...before!, endedAtS: S0 + 750, endedUnseen: true }]);
  });

  test.each([
    ["whose port is not known", [holder({ enginePort: null })]],
    ["whose port another holder claims too", [holder(), holder({ id: "c:two" })]],
  ])("one that is not asked, %s, keeps its concern, and its figures are told as not known", (_name, list) => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    const [before] = h.now();
    for (let i = 9; i < 18; i++) h.lists(i * LISTS, ...list);
    expect(h.now()).toEqual([before!]);
    for (let i = 18; i < 60; i++) {
      h.lists(i * LISTS, ...list);
      expect(h.now()).toEqual([{ ...before!, noFigures: "unknown" }]);
    }
    // What the newest list brought counts.
    h.silent(60 * LISTS, holder());
    expect(h.now()).toEqual([{ ...before!, noFigures: "unanswered" }]);
  });

  describe("a holder that is listed without the engine", () => {
    const nameless = holder({ engine: null, model: null, enginePort: null, program: "python" });
    /** A concern that began at the start, after nine lists. */
    const waiting = () => {
      const h = setup();
      for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
      return { h, before: h.now()[0]! };
    };

    test("one and two such lists are no end; the third in a row is, since the first of them", () => {
      const { h, before } = waiting();
      h.lists(9 * LISTS, nameless);
      expect(h.now()).toEqual([before]);
      h.lists(10 * LISTS, nameless);
      expect(h.now()).toEqual([before]);
      h.lists(11 * LISTS, nameless);
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 135, endedUnseen: false }]);
    });

    test("the engine named again in between begins the count anew, also without its figures", () => {
      const { h, before } = waiting();
      for (const [i, list] of [nameless, nameless, holder(), nameless, nameless].entries()) {
        h.lists((9 + i) * LISTS, list);
        expect(h.now()).toEqual([before]);
      }
      h.lists(14 * LISTS, nameless);
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 180, endedUnseen: false }]);
    });

    const pageless = holder({ enginePage: false });
    test.each([
      ["the same engine without a page of figures", [pageless, pageless, pageless]],
      ["now without an engine, now without a page", [nameless, pageless, nameless]],
      ["the other way round", [pageless, nameless, pageless]],
    ])("%s: over with the third such list too", (_name, lists) => {
      const { h, before } = waiting();
      for (const [i, list] of lists.entries()) {
        expect(h.now()).toEqual([before]);
        h.lists((9 + i) * LISTS, list);
      }
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 135, endedUnseen: false }]);
    });

    test("a list in which it may have a page again begins the count anew", () => {
      const { h, before } = waiting();
      for (const [i, list] of [pageless, pageless, holder({ enginePort: null }), pageless, pageless].entries()) {
        h.lists((9 + i) * LISTS, list);
        expect(h.now()).toEqual([before]);
      }
      h.lists(14 * LISTS, pageless);
      expect(h.now()).toEqual([]);
    });

    test("another engine after such a list is an end at once", () => {
      const { h, before } = waiting();
      h.lists(9 * LISTS, nameless);
      h.lists(10 * LISTS, holder({ engine: "SGLang" }));
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 150, endedUnseen: false }]);
    });

    test.each([["a restart", true], ["a time without lists", false]])("nor is one such list after %s; an end after that is unseen", (_name, restart) => {
      const { h, before } = waiting();
      if (restart) h.restart();
      for (const i of [40, 41]) {
        h.lists(i * LISTS, nameless);
        expect(h.now()).toEqual([before]);
      }
      h.lists(42 * LISTS, nameless);
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 630, endedUnseen: true }]);
    });

    test("lists that were not read in between count neither way", () => {
      const { h, before } = waiting();
      h.lists(9 * LISTS, nameless);
      h.lists(11 * LISTS, nameless);
      expect(h.now()).toEqual([before]);
      h.lists(13 * LISTS, nameless);
      expect(h.query().concerns).toEqual([{ ...before, endedAtS: S0 + 135, endedUnseen: false }]);
    });
  });

  test("another engine in the same container: the old one's concern is over at once, under its own name", () => {
    const others = [
      holder({ engine: "llama.cpp", model: "example-model-q4.gguf", enginePort: 8_080 }),
      holder({ model: "example-org/another-model" }),
    ];
    const h = setup();
    const last = () => h.query(2 * 3_600).concerns.at(-1);
    const waitsFrom = (list: number) => {
      for (let i = 0; i < 9; i++) h.engine((list + i) * LISTS, 4, 0);
      return h.now()[0]!;
    };
    for (const [turn, other] of others.entries()) {
      const before = waitsFrom(turn * 20);
      h.lists((turn * 20 + 9) * LISTS, other);
      expect(h.now()).toEqual([]);
      expect(last()).toEqual({ ...before, endedAtS: S0 + (turn * 20 + 9) * 15, endedUnseen: false });
    }
    // No list was read for a while before: nobody knows when it ended.
    const before = waitsFrom(40);
    h.lists(53 * LISTS, others[0]!);
    expect(last()).toEqual({ ...before, endedAtS: S0 + 53 * 15, endedUnseen: true });
  });

  test("a list that does not say its port or its model is no end; one without its holder is", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    const [before] = h.now();
    expect(before).toBeDefined();
    h.engine(9 * LISTS, null, null, [holder({ enginePort: null })]);
    expect(h.now()).toEqual([before!]);
    h.engine(10 * LISTS, 4, 0, [holder({ model: null })]);
    expect(h.now()).toEqual([before!]);
    h.engine(11 * LISTS, null, null, [holder({ id: "c:two", enginePort: 9_000 })]);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...before!, endedAtS: S0 + 165, endedUnseen: false }]);
  });

  test("what is known of it later is told and written", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0, [holder({ model: null })]);
    expect(h.now()[0]!.subject.engine!.model).toBeNull();
    h.engine(9 * LISTS, 4, 0);
    h.restart();
    expect(h.store().openConcerns()[0]!.subject.engine!.model).toBe("example-org/example-model");
  });

  test("that is written at once: after a crash another model does not take the concern over", () => {
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0, [holder({ model: null })]);
    h.server(9 * LISTS - 1);
    h.lists(9 * LISTS, holder({ enginePort: 8_001 }));
    const [stored] = h.store().openConcerns();
    expect(stored!.subject.engine).toEqual({
      holderId: "c:one",
      port: 8_001,
      name: "vLLM",
      model: "example-org/example-model",
    });
    const saves = h.saves();
    h.lists(10 * LISTS, holder({ enginePort: 8_001 }));
    expect(h.saves()).toBe(saves);
    h.restart("crash");
    h.lists(11 * LISTS, anotherModel);
    expect(h.now()).toEqual([]);
    expect(h.store().openConcerns()).toEqual([]);
  });

  test("two holders of one page are one engine", () => {
    const h = setup();
    const both = [holder(), holder({ id: "c:two" })];
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0, both);
    expect(h.now()).toHaveLength(1);
  });
});

describe("a service that should run and does not", () => {
  const down = (reason: Reason | null, part: "instance" | "model" = "instance") => ({ service: { name: "chat-large", part, reason } });

  test("begins with the second list in a row, tells since the first, and ends with the first in which its model is ready", () => {
    const h = setup();
    h.services(0, ended("exited"));
    expect(h.now()).toEqual([]);
    h.services(LISTS, ended("exited"));
    const [open] = h.now();
    expect(h.now()).toEqual([
      {
        id: expect.any(String),
        kind: "service-down",
        subject: down("exited"),
        beganAtS: S0,
        endedAtS: null,
        endedUnseen: false,
        figure: null,
      },
    ]);
    // It runs again, and its model is on its way.
    h.services(2 * LISTS, service({ model: told("loading") }));
    expect(h.now()).toEqual([open!]);
    h.services(3 * LISTS, service());
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...open!, endedAtS: S0 + 45 }]);
  });

  test("one list between two in which it runs is none", () => {
    const h = setup();
    [ended("exited"), service(), ended("exited"), service()].forEach((which, i) => h.services(i * LISTS, which));
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([]);
  });

  for (const [what, states, subject] of [
    ["an instance that has failed", { instance: told("failed", "start-timeout"), model: told("not-loaded") }, down("start-timeout")],
    ["an instance and a model that have failed", { instance: told("failed", "out-of-memory"), model: told("failed", "model-failed") }, down("out-of-memory")],
    ["a model that has failed", { model: told("failed", "model-failed") }, down("model-failed", "model")],
    ["an instance that has ended without a reason", { instance: told("ended"), model: told("not-loaded") }, down(null)],
  ] as [string, Partial<HelperService["states"]>, HostConcern["subject"]][]) {
    test(what + " is such too, told by its own part", () => {
      const h = setup();
      for (let i = 0; i < 2; i++) h.services(i * LISTS, service(states));
      expect(h.now().map((concern) => concern.subject)).toEqual([subject]);
    });
  }

  test("another reason is the same concern, and the newest is told and written at once", () => {
    const h = setup();
    h.services(0, ended("exited"));
    h.services(LISTS, ended("out-of-memory"));
    const [open] = h.now();
    expect(open).toMatchObject({ beganAtS: S0, subject: down("out-of-memory") });
    h.services(2 * LISTS, service({ model: told("failed", "model-failed") }));
    expect(h.now()).toEqual([{ ...open!, subject: down("model-failed", "model") }]);
    expect(h.store().openConcerns()).toEqual(h.now());
    const saves = h.saves();
    h.services(3 * LISTS, service({ model: told("failed", "model-failed") }));
    expect(h.saves()).toBe(saves);
    expect(h.query().concerns).toHaveLength(1);
  });

  // Each on a file of its own: what one of them ended stays in the history.
  for (const state of ["should-be-off", "taken-out"] as const) {
    test("a stop ends it, and one that is " + state + " never begins", () => {
      const off = { instance: told("ended" as const, "stopped"), model: told("not-loaded" as const) };
      const h = setup();
      for (let i = 0; i < 4; i++) h.services(i * LISTS, service({ ...off, definition: told(state) }));
      expect([state, h.now()]).toEqual([state, []]);

      const stopped = setup();
      for (let i = 0; i < 2; i++) stopped.services(i * LISTS, ended("exited"));
      expect(stopped.kinds()).toEqual(["service-down"]);
      stopped.services(2 * LISTS, service({ ...off, definition: told(state) }));
      expect([state, stopped.now()]).toEqual([state, []]);
      expect(stopped.query().concerns).toMatchObject([{ endedAtS: S0 + 30, endedUnseen: false }]);
    });
  }

  test("an operation that goes on neither begins nor ends it", () => {
    const h = setup();
    for (let i = 0; i < 6; i++) h.services(i * LISTS, ended("exited", going("start")));
    expect(h.now()).toEqual([]);
    // The two around it are not in a row.
    h.services(6 * LISTS, ended("exited"));
    h.services(7 * LISTS, ended("exited", going("start")));
    h.services(8 * LISTS, ended("exited"));
    expect(h.now()).toEqual([]);
    h.services(9 * LISTS, ended("exited"));
    const open = h.now();
    expect(open).toMatchObject([{ beganAtS: S0 + 120 }]);
    // Its own end says how it went, not a state on the way.
    h.services(10 * LISTS, service({}, going("restart")));
    expect(h.now()).toEqual(open);
    h.services(11 * LISTS, service());
    expect(h.now()).toEqual([]);
  });

  const unknown = {
    definition: service({ definition: told("unknown"), instance: told("ended", "exited"), model: told("not-loaded") }),
    instance: service({ instance: told("unknown"), model: told("unknown") }),
    model: service({ model: told("unknown") }),
  };
  for (const [part, which] of Object.entries(unknown)) {
    test("nor does a state that is not known: the " + part, () => {
      const h = setup();
      for (let i = 0; i < 4; i++) h.services(i * LISTS, which);
      expect(h.now()).toEqual([]);
      for (let i = 4; i < 6; i++) h.services(i * LISTS, ended("exited"));
      const open = h.now();
      expect(open).toHaveLength(1);
      for (let i = 6; i < 10; i++) h.services(i * LISTS, which);
      expect(h.now()).toEqual(open);
    });
  }

  test("one that is not in three lists in a row is no longer followed", () => {
    const h = setup();
    const other = service({}, { name: "embed-small" });
    for (let i = 0; i < 2; i++) h.services(i * LISTS, ended("exited"), other);
    const [open] = h.now();
    for (const i of [2, 3]) h.services(i * LISTS, other);
    // It is there again, so the count begins anew.
    h.services(4 * LISTS, ended("exited"), other);
    for (const i of [5, 6]) h.services(i * LISTS, other);
    expect(h.now()).toEqual([open!]);
    h.services(7 * LISTS, other);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...open!, endedAtS: S0 + 105, endedUnseen: true }]);

    // Nor does it begin with two lists that had one without it between them.
    const apart = setup();
    apart.services(0, ended("exited"));
    apart.services(LISTS);
    apart.services(2 * LISTS, ended("exited"));
    expect(apart.now()).toEqual([]);
  });

  test("each service has its own", () => {
    const h = setup();
    for (let i = 0; i < 2; i++) h.services(i * LISTS, ended("exited"), ended("image-missing", { name: "embed-small" }));
    expect(h.now().map(({ subject }) => [subject.service!.name, subject.service!.reason])).toEqual([
      ["chat-large", "exited"],
      ["embed-small", "image-missing"],
    ]);
    h.services(2 * LISTS, service(), ended("image-missing", { name: "embed-small" }));
    expect(h.now().map(({ subject }) => subject.service!.name)).toEqual(["embed-small"]);
  });

  test("a list that is not known any more is no end of it, and of an end meanwhile nobody saw the moment", () => {
    const h = setup();
    h.services(0, ended("exited"));
    h.noServices();
    h.services(LISTS, ended("exited"));
    // What came before the gap does not count.
    expect(h.now()).toEqual([]);
    h.services(2 * LISTS, ended("exited"));
    const [open] = h.now();
    expect(open!.beganAtS).toBe(S0 + 15);
    for (let i = 0; i < 5; i++) h.noServices();
    expect(h.now()).toEqual([open!]);
    h.services(3 * LISTS, service());
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toEqual([{ ...open!, endedAtS: S0 + 45, endedUnseen: true }]);
  });

  for (const how of ["clean", "crash"] as const) {
    test("through a restart of the monitor (" + how + ") it goes on as the same one, and ends unseen when the service runs again", () => {
      const h = setup();
      for (let i = 0; i < 2; i++) h.services(i * LISTS, ended("exited"));
      const open = h.now();
      h.restart(how);
      h.services(10 * LISTS, ended("exited"));
      expect([how, h.now()]).toEqual([how, open]);
      h.restart(how);
      h.services(20 * LISTS, service());
      expect(h.now()).toEqual([]);
      expect(h.query().concerns).toEqual([{ ...open[0]!, endedAtS: S0 + 300, endedUnseen: true }]);
    });
  }

  test("after a restart of the host it is told until somebody starts the service or says that it stays off", () => {
    const restarted = () => {
      const h = setup();
      h.services(0, service());
      for (let i = 1; i < 240; i++) h.services(i * LISTS, ended("host-restarted"));
      expect(h.now()).toMatchObject([{ beganAtS: S0 + 15, subject: down("host-restarted") }]);
      return h;
    };
    const started = restarted();
    started.services(240 * LISTS, service({ instance: told("starting"), model: told("not-loaded") }, going("start")));
    started.services(241 * LISTS, service({ model: told("loading") }, going("start")));
    expect(started.kinds()).toEqual(["service-down"]);
    started.services(242 * LISTS, service());
    expect(started.now()).toEqual([]);

    const stopped = restarted();
    stopped.services(240 * LISTS, ended("host-restarted", going("stop")));
    expect(stopped.kinds()).toEqual(["service-down"]);
    stopped.services(241 * LISTS, service({ definition: told("should-be-off"), instance: told("ended", "host-restarted"), model: told("not-loaded") }));
    expect(stopped.now()).toEqual([]);
  });

  test("where the part is switched off, what was open has ended unseen", () => {
    const h = setup();
    for (let i = 0; i < 2; i++) h.services(i * LISTS, ended("exited"));
    h.drop(2 * LISTS, ["service-down"]);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns).toMatchObject([{ endedAtS: S0 + 30, endedUnseen: true }]);
  });
});

test("the time of the newest sample stands when a reading of a moment before comes after it", () => {
  const h = setup();
  h.server(10_000);
  h.volumes(5_000, volume("/", 95));
  expect(h.told()!.atMs).toBe(T0 + 10_000);
  // A clock that was set back counts with the next sample of the server.
  h.server(2_000);
  expect(h.told()!.atMs).toBe(T0 + 2_000);
});

describe("before everything was looked at", () => {
  test("nothing is told until there are three samples of the server", () => {
    const h = setup();
    h.server(0);
    h.server(5_000);
    expect(h.told()).toBeNull();
    h.server(10_000);
    expect(h.told()).toEqual({ atMs: T0 + 10_000, concerns: [] });
  });

  test("nor, with cards, until their reader answered as often as their rules need, is paused or is found silent", () => {
    const needed = Math.max(WATCH_RULES["card-hot"].beginSamples, WATCH_RULES["card-gone"].beginSamples);
    const answered = setup();
    for (let i = 0; i < 6; i++) answered.server(i * EVERY, 50, true);
    for (let i = 1; i <= needed; i++) {
      expect(answered.told()).toBeNull();
      answered.cards(26_000 + i * EVERY, at(0, 50));
    }
    expect(answered.told()?.concerns).toEqual([]);

    // A card that is hot from the start is never told as nothing.
    const hot = setup();
    for (let i = 0; i < 3; i++) {
      hot.server(i * EVERY, 50, true);
      expect(hot.told()).toBeNull();
      hot.cards(i * EVERY + 1_000, at(0, 88));
    }
    expect(hot.kinds()).toEqual(["card-hot"]);

    // Answers that are too far apart for the rules do not count together.
    const slow = setup();
    for (let i = 0; i < 3; i++) slow.server(i * EVERY, 50, true);
    for (const ms of [11_000, 16_000, 60_000, 65_000]) slow.cards(ms, at(0, 50));
    expect(slow.told()).toBeNull();
    slow.cards(70_000, at(0, 50));
    expect(slow.told()?.concerns).toEqual([]);

    const paused = setup();
    for (let i = 0; i < 3; i++) paused.server(i * EVERY, 50, i < 2);
    expect(paused.told()?.concerns).toEqual([]);

    const silent = setup();
    for (let i = 0; i < 7; i++) silent.server(i * EVERY, 50, true);
    expect(silent.kinds()).toEqual(["reader-silent"]);
  });

  test("what still held at the start is told with the first sample", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    h.restart();
    expect(h.told()).toBeNull();
    h.server(5_000, 50, true);
    expect(h.kinds()).toEqual(["volume-full"]);
  });
});

describe("a pause by the host, in which nothing is read", () => {
  type Reads = ReturnType<typeof setup>;
  const HEALTH = 30_000;
  const HOUR = 60 * MINUTE;
  const raid = (missing: number) => ({
    arrays: [{ name: "md0", level: "raid1", devices: 2, missing, running: true, action: "idle", progress: null }],
  });
  const sensor = (celsius: number) => ({
    temperatures: [{ id: "nvme-nvme0", kind: "nvme" as const, name: "NVMe nvme0", celsius, limitC: 80 }],
  });
  const waits = (full: number) => ({
    pressure: { cpu: { some: 0 }, memory: { some: 0, full }, io: { some: 0, full: 0 } },
  });
  const errors = (corrected: number, uncorrected = 0) => ({ memoryErrors: { corrected, uncorrected } });
  /**
   * Every kind but the corrected memory errors: how far apart its readings are, how many bad
   * ones it needs to begin, one reading, and the cards that are known.
   */
  const KINDS: [string, number, number, (h: Reads, ms: number, isBad: boolean) => void, number[]][] = [
    ["card-hot", EVERY, 3, (h, ms, isBad) => h.cards(ms, at(0, isBad ? 88 : 50)), [0]],
    ["card-gone", EVERY, 3, (h, ms, isBad) => h.cards(ms, ...(isBad ? [] : [at(0, 50)])), [0]],
    [
      "card-unheld",
      EVERY,
      13,
      (h, ms, isBad) => {
        h.holders(ms, []);
        h.cards(ms, { ...card(0, 40, 50), utilPercent: isBad ? 100 : 0, memoryUsedBytes: 0 });
      },
      [0],
    ],
    ["reader-silent", EVERY, 7, (h, ms, isBad) => (isBad ? h.server(ms, 50, true) : h.cards(ms, at(0, 50))), [0]],
    ["memory-low", EVERY, 3, (h, ms, isBad) => h.server(ms, isBad ? 2 : 50), []],
    ["volume-full", MINUTE, 1, (h, ms, isBad) => h.volumes(ms, volume("/data", isBad ? 95 : 50)), []],
    ["engine-waiting", LISTS, 9, (h, ms, isBad) => h.engine(ms, isBad ? 4 : 0, 0), []],
    ["array-degraded", HEALTH, 1, (h, ms, isBad) => h.health(ms, raid(isBad ? 1 : 0)), []],
    ["memory-uncorrected", HEALTH, 1, (h, ms, isBad) => h.health(ms, errors(0, isBad ? 1 : 0)), []],
    ["sensor-hot", HEALTH, 1, (h, ms, isBad) => h.health(ms, sensor(isBad ? 78 : 50)), []],
    ["memory-pressure", HEALTH, 3, (h, ms, isBad) => h.health(ms, waits(isBad ? 40 : 0)), []],
    ["service-down", LISTS, 2, (h, ms, isBad) => h.services(ms, isBad ? ended("exited") : service()), []],
  ];
  /** Bad readings one after the other, the first at the given time; answers when the next one would come. */
  const bad = (h: Reads, everyMs: number, read: (typeof KINDS)[number][3], count: number, fromMs = 0) => {
    for (let i = 0; i < count; i++) read(h, fromMs + i * everyMs, true);
    return fromMs + count * everyMs;
  };

  for (const lastsMs of [0, HOUR]) {
    const length = lastsMs === 0 ? "of less than one interval" : "of an hour";

    test.each(KINDS)(`%s: open through one ${length}, and the first good reading after it ends it as unseen`, (name, everyMs, needed, read, cards) => {
      const h = setup(cards);
      const nextMs = bad(h, everyMs, read, needed);
      const open = h.now();
      expect(open.map((concern) => String(concern.kind))).toEqual([name]);
      h.hostPauses(nextMs - 1_000);
      expect(h.now()).toEqual(open);
      expect(h.query(2 * 3_600).concerns).toEqual(open);
      read(h, nextMs + lastsMs, false);
      expect(h.now()).toEqual([]);
      const endedAtS = S0 + (nextMs + lastsMs) / 1000;
      expect(h.query(2 * 3_600).concerns).toEqual([{ ...open[0]!, endedAtS, endedUnseen: true }]);
    });

    test.each(KINDS)(`%s: one that still holds after one ${length} goes on as the same row`, (_name, everyMs, needed, read, cards) => {
      const h = setup(cards);
      const nextMs = bad(h, everyMs, read, needed);
      const open = h.now();
      h.hostPauses(nextMs - 1_000);
      bad(h, everyMs, read, needed, nextMs + lastsMs);
      expect(open).toHaveLength(1);
      expect(h.now()).toEqual(open);
    });
  }

  test.each(KINDS.filter(([, , needed]) => needed > 1))("%s: bad readings from before it do not count after it, however short it was", (name, everyMs, needed, read, cards) => {
    const h = setup(cards);
    const nextMs = bad(h, everyMs, read, needed - 1);
    h.hostPauses(nextMs - 1_000);
    expect(h.told()).toBeNull();
    const lastMs = bad(h, everyMs, read, needed - 1, nextMs);
    expect(h.now()).toEqual([]);
    read(h, lastMs, true);
    expect(h.now().map(({ kind, beganAtS }) => [String(kind), beganAtS])).toEqual([[name, S0 + nextMs / 1000]]);
  });

  test("good readings from before it and after it are not in a row either", () => {
    const h = setup();
    for (let i = 0; i < 3; i++) h.server(i * EVERY, 2);
    for (let i = 3; i < 5; i++) h.server(i * EVERY, 50);
    const [open] = h.now();
    h.hostPauses(24_000);
    // At the edge first: it holds, and is watched again.
    h.server(25_000, 6);
    for (let i = 6; i < 8; i++) h.server(i * EVERY, 50);
    expect(h.now()).toEqual([open!]);
    h.server(40_000, 50);
    expect(h.query().concerns).toEqual([{ ...open!, endedAtS: S0 + 30, endedUnseen: false }]);
  });

  test("nor are the answers that did not name what a concern is about", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    h.health(0, raid(1));
    const open = h.now();
    expect(open).toHaveLength(2);
    const without = (minute: number) => {
      h.volumes(minute * MINUTE);
      h.health(minute * MINUTE, { arrays: [] });
    };
    for (let minute = 1; minute < 10; minute++) without(minute);
    h.hostPauses(9 * MINUTE + 1_000);
    for (let minute = 10; minute < 19; minute++) without(minute);
    expect(h.now()).toEqual(open);
    without(19);
    expect(h.now()).toEqual([]);
    expect(h.query().concerns.map(({ endedAtS, endedUnseen }) => [endedAtS, endedUnseen])).toEqual([[S0 + 1_140, true], [S0 + 1_140, true]]);
  });

  test("nor the lists that had an engine's holder without the engine; that an engine tells no figures stays told", () => {
    const nameless = holder({ engine: null, model: null, enginePort: null, program: "python" });
    const h = setup();
    for (let i = 0; i < 9; i++) h.engine(i * LISTS, 4, 0);
    const [open] = h.now();
    h.lists(9 * LISTS, nameless);
    h.lists(10 * LISTS, nameless);
    h.hostPauses(10 * LISTS + 1_000);
    h.lists(11 * LISTS, nameless);
    h.lists(12 * LISTS, nameless);
    expect(h.now()).toEqual([open!]);
    for (let i = 13; i < 23; i++) h.silent(i * LISTS, holder());
    const silent: HostConcern = { ...open!, noFigures: "unanswered" };
    expect(h.now()).toEqual([silent]);
    h.hostPauses(22 * LISTS + 1_000);
    expect(h.now()).toEqual([silent]);
  });

  describe("memory errors that were corrected", () => {
    /** The count grew by 3 half a minute after the start. */
    const grown = () => {
      const h = setup();
      h.health(0, errors(5));
      h.health(HEALTH, errors(8));
      const open = h.now();
      expect(open).toEqual([expect.objectContaining({ kind: "memory-corrected", beganAtS: S0 + 30, figure: 3 })]);
      h.hostPauses(HEALTH + 1_000);
      expect(h.now()).toEqual(open);
      return { h, open: open[0]! };
    };

    test("hold after it until the hour since the last growth is over", () => {
      const { h, open } = grown();
      h.health(20 * MINUTE, errors(8));
      expect(h.now()).toEqual([open]);
    });

    test("ended with that hour when the first read comes after it, and nobody saw it", () => {
      const { h, open } = grown();
      h.health(2 * HOUR, errors(8));
      expect(h.now()).toEqual([]);
      expect(h.query(3 * 3_600).concerns).toEqual([{ ...open, endedAtS: S0 + 30 + 3_600, endedUnseen: true }]);
    });

    test("what was counted in it is found by the first read after it, also when the monitor started in it", () => {
      const { h, open } = grown();
      h.restart("crash");
      h.hostPauses(10 * MINUTE);
      expect(h.now()).toEqual([open]);
      h.health(20 * MINUTE, errors(12));
      expect(h.now()).toEqual([{ ...open, figure: 7 }]);
    });
  });

  test("that nothing needs a look is not said in it, and after it only with enough new readings", () => {
    const h = setup();
    const look = (fromMs: number, untilCards: number) => {
      for (let i = 0; i < 3; i++) h.server(fromMs + i * EVERY, 50, true);
      for (let i = 0; i < untilCards; i++) h.cards(fromMs + 11_000 + i * EVERY, at(0, 50));
    };
    look(0, 3);
    expect(h.told()?.concerns).toEqual([]);
    h.hostPauses(22_000);
    expect(h.told()).toBeNull();
    look(25_000, 0);
    expect(h.told()).toBeNull();
    for (const ms of [36_000, 41_000]) h.cards(ms, at(0, 50));
    expect(h.told()).toBeNull();
    h.cards(46_000, at(0, 50));
    expect(h.told()?.concerns).toEqual([]);
  });

  test("a start in it tells what was open, as of that moment; without anything open it says nothing", () => {
    const h = setup();
    h.restart();
    h.hostPauses(1_000);
    expect(h.told()).toBeNull();
    h.volumes(5_000, volume("/data", 95));
    const open = h.now();
    h.restart("crash");
    expect(h.told()).toBeNull();
    h.hostPauses(MINUTE);
    expect(h.told()).toEqual({ atMs: T0 + MINUTE, concerns: open });
    // In a pause that goes on, the time stays that of the first word.
    h.hostPauses(2 * MINUTE);
    expect(h.told()).toEqual({ atMs: T0 + MINUTE, concerns: open });
  });

  test("what the file does not have yet is written at its beginning; a write that fails takes nothing back", () => {
    const h = setup();
    for (let i = 0; i < 3; i++) h.server(i * EVERY, 3);
    h.server(15_000, 2);
    const [open] = h.now();
    expect(open).toMatchObject({ kind: "memory-low", figure: 2 });
    h.breakWrites(true);
    expect(() => h.hostPauses(16_000)).toThrow("disk full");
    expect(h.now()).toEqual([open!]);
    h.breakWrites(false);
    h.hostPauses(17_000);
    h.restart("crash");
    h.hostPauses(18_000);
    expect(h.now()).toEqual([open!]);
    h.server(20_000, 50);
    expect(h.query().concerns).toEqual([{ ...open!, endedAtS: S0 + 20, endedUnseen: true }]);
  });
});

describe("the record", () => {
  test("a concern is in the file from its beginning, a run with what its line needs", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    expect(h.store().openConcerns()).toEqual(h.now());
    h.run("run-began", run());
    h.run("run-ended", run({ lastSeenS: S0 + 60, endedAtS: S0 + 75 }));
    h.at(80_000);
    const { concerns, happenings, truncated } = h.query();
    expect(concerns).toEqual(h.now());
    expect(truncated).toBe(false);
    expect(happenings.map(({ kind, atS }) => [kind, atS])).toEqual([
      ["run-began", S0],
      ["run-ended", S0 + 75],
    ]);
    expect(happenings[1]!.run).toEqual({
      id: "c:one",
      kind: "container",
      container: "one",
      account: "root",
      engine: "vLLM",
      model: "example-org/example-model",
      program: "vllm",
      cards: [0, 1],
      startedAtS: S0 - 20,
      firstSeenS: S0,
      lastSeenS: S0 + 60,
      endedAtS: S0 + 75,
      endedUnseen: false,
      usage: null,
    });
  });

  test("a run that began while nothing was read is told so, when it was first seen", () => {
    const h = setup();
    h.run("run-began", run(), true);
    h.run("run-began", run({ id: "c:two", startedAtS: null, firstSeenS: S0 + 5 }), true);
    h.run("run-began", run({ id: "c:three", firstSeenS: S0 + 15 }));
    h.at(MINUTE);
    expect(h.query().happenings.map(({ run: { id }, atS, unseen }) => [id, atS - S0, unseen])).toEqual([
      ["c:one", 0, true],
      ["c:two", 5, true],
      ["c:three", 15, false],
    ]);
  });

  test("the end of such a run says that it began unseen, also read back; that of another one does not", () => {
    const h = setup();
    const end = { lastSeenS: S0 + 30, endedAtS: S0 + 45 };
    h.run("run-ended", run({ ...end, beganUnseen: true }));
    h.run("run-ended", run({ ...end, id: "c:two" }));
    h.at(MINUTE);
    // Of one second: in no order that means anything.
    const told = () => h.query().happenings.map(({ run }) => [run.id, "beganUnseen" in run, run.beganUnseen]).sort();
    expect(told()).toEqual([["c:one", true, true], ["c:two", false, undefined]]);
    h.restart();
    expect(told()).toEqual([["c:one", true, true], ["c:two", false, undefined]]);
  });

  test("a restart: one that still holds goes on as the same row, one that does not ended unseen", () => {
    const h = setup();
    h.volumes(0, volume("/", 91), volume("/data", 95), volume("/old", 92));
    const before = h.now();
    h.restart();
    expect(h.now()).toEqual([]);
    h.volumes(MINUTE, volume("/", 40), volume("/data", 89), volume("/old", 92));
    expect(h.now().map(({ id }) => id)).toEqual(before.slice(1).map(({ id }) => id));
    expect(h.query().concerns.find(({ subject }) => subject.volume === "/")).toMatchObject({
      id: before[0]!.id,
      endedAtS: S0 + 60,
      endedUnseen: true,
    });
  });

  test("a card that was gone before a restart and is back ended unseen", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50));
    h.restart("crash");
    h.cards(MINUTE, at(0, 50), at(1, 50));
    expect(h.query().concerns).toEqual([expect.objectContaining({ kind: "card-gone", endedUnseen: true })]);
  });

  test("what nobody reads any more is closed as unseen", () => {
    const h = setup([0, 1]);
    for (let i = 0; i < 3; i++) h.cards(i * EVERY, at(0, 50));
    h.volumes(MINUTE, volume("/data", 95));
    h.drop(MINUTE, ["card-hot", "card-gone", "reader-silent"]);
    expect(h.kinds()).toEqual(["volume-full"]);
    expect(h.query().concerns[0]).toMatchObject({ kind: "card-gone", endedUnseen: true });
  });

  test("a write that fails is tried again with the next sample, and the answer has it meanwhile", () => {
    const h = setup();
    h.breakWrites(true);
    expect(() => h.volumes(0, volume("/data", 95))).toThrow("disk full");
    expect(() => h.run("run-began", run())).toThrow("disk full");
    expect(h.now()).toHaveLength(1);
    expect(h.query()).toMatchObject({ concerns: [{ kind: "volume-full" }], happenings: [{ kind: "run-began" }] });
    expect(h.store().openConcerns()).toEqual([]);
    expect(() => h.server(5_000)).toThrow("disk full");
    h.breakWrites(false);
    h.server(10_000);
    expect(h.store().openConcerns()).toHaveLength(1);
    expect(h.query().happenings).toHaveLength(1);
  });

  test("while no write works at all, only the newest thousand wait", () => {
    const h = setup();
    h.breakWrites(true);
    for (let i = 0; i < 10_000; i++) {
      expect(() => h.run("run-began", run({ firstSeenS: S0 + i }))).toThrow("disk full");
    }
    const waitingIn = (fromS: number, toS: number) => {
      h.at(toS * 1_000);
      return h.query(toS - fromS).happenings.length;
    };
    expect(waitingIn(0, 8_999)).toBe(0);
    expect(waitingIn(9_000, 9_499)).toBe(500);
    expect(waitingIn(9_500, 9_999)).toBe(500);
    h.breakWrites(false);
    h.server(10_000_000);
    expect(waitingIn(9_000, 9_499)).toBe(500);
  });

  test("a figure that got worse is written at most once a minute, and with a clean stop", () => {
    const h = setup();
    h.volumes(0, volume("/data", 91));
    h.server(0);
    for (let i = 1; i < 12; i++) {
      h.volumes(i * EVERY, volume("/data", 91 + i / 10));
      h.server(i * EVERY);
    }
    expect(h.saves()).toBe(1);
    h.server(MINUTE);
    expect(h.saves()).toBe(2);
    expect(h.store().openConcerns()[0]!.figure).toBe(92.1);
    h.volumes(MINUTE + EVERY, volume("/data", 94));
    h.restart();
    expect(h.store().openConcerns()[0]!.figure).toBe(94);
  });

  test("at most 2000 rows: those that ended first go, one that still holds never", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    for (let i = 0; i < 2_005; i++) h.run("run-began", run({ firstSeenS: S0 + i }));
    const db = new Database(join(dir, HOST_MONITOR_FILE), { readonly: true });
    const rows = db.query("SELECT count(*) AS n, min(CASE WHEN ended_at_s IS NULL THEN NULL ELSE began_at_s END) AS first FROM events").get();
    db.close();
    expect(rows).toEqual({ n: 2_000, first: S0 + 6 });
    expect(h.store().openConcerns()).toHaveLength(1);
  });

  test("an answer has at most 500, the newest, and what still holds", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    for (let i = 1; i <= 600; i++) h.run("run-began", run({ firstSeenS: S0 + i }));
    h.at(700_000);
    const { concerns, happenings, truncated } = h.query();
    expect([concerns.length, happenings.length, truncated]).toEqual([1, 499, true]);
    expect([happenings[0]!.atS, happenings.at(-1)!.atS]).toEqual([S0 + 102, S0 + 600]);
  });

  test("rows that cannot be told do not count for the 500", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    for (let i = 1; i <= 499; i++) h.run("run-began", run({ firstSeenS: S0 + i }));
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.transaction(() => {
      for (let i = 0; i < 600; i++) {
        db.run("INSERT INTO events VALUES (?, 'another-kind', ?, ?, '{}')", [`x${i}`, S0 + 650, S0 + 650]);
      }
    })();
    db.close();
    h.at(700_000);
    const told = () => {
      const { concerns, happenings, truncated } = h.query();
      return [concerns.length, happenings.length, truncated];
    };
    expect(told()).toEqual([1, 499, false]);
    h.run("run-began", run({ firstSeenS: S0 + 600 }));
    expect(told()).toEqual([1, 499, true]);
  });

  test("a range has what overlaps it", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    h.volumes(MINUTE, volume("/data", 50));
    h.run("run-began", run());
    h.at(10 * MINUTE);
    expect(h.query(300)).toMatchObject({ fromS: S0 + 300, toS: S0 + 600, concerns: [], happenings: [] });
    expect(h.query(570).concerns).toHaveLength(1);
  });

  test("the time without samples is told, exact to a minute", () => {
    const h = setup();
    for (let ms = 0; ms <= 5 * MINUTE; ms += EVERY) h.store().record(T0 + ms, { "host.mem": 1 });
    for (let ms = 10 * MINUTE; ms <= 12 * MINUTE; ms += EVERY) h.store().record(T0 + ms, { "host.mem": 1 });
    h.at(12 * MINUTE);
    expect(h.query(1_200).unknown).toEqual([
      { fromS: S0 - 480, toS: S0 },
      { fromS: S0 + 360, toS: S0 + 600 },
    ]);
    expect(h.query(120).unknown).toEqual([]);
  });

  /** A history from before: samples of the server so far apart, but for one hole. */
  function historyBefore(fromMs: number, everyMs: number, hole: [number, number] = [0, 0], state: Record<string, string> = {}) {
    const store = createHostMonitorStore({ dir, intervalMs: EVERY, now: () => T0 });
    for (let ms = fromMs; ms <= 0; ms += everyMs) {
      if (ms <= hole[0] || ms >= hole[1]) store.record(T0 + ms, { "host.mem": 1 });
    }
    for (const [key, value] of Object.entries(state)) store.writeState(key, value);
    store.close();
  }

  test("the time before events were kept is not told as watched, also after a restart", () => {
    historyBefore(-10 * MINUTE, EVERY);
    const h = setup();
    const unknown = [{ fromS: S0 - 600, toS: S0 }];
    h.server(0);
    for (let ms = 0; ms <= MINUTE; ms += EVERY) h.store().record(T0 + ms, { "host.mem": 1 });
    h.at(MINUTE);
    expect(h.query(660).unknown).toEqual(unknown);
    h.restart();
    expect(h.query(660).unknown).toEqual(unknown);
    expect(h.query(60).unknown).toEqual([]);
  });

  test("beyond 48 hours the time without samples is exact to a quarter of an hour", () => {
    const HOUR = 60 * MINUTE;
    historyBefore(-72 * HOUR, 5 * MINUTE, [-10 * HOUR, -8 * HOUR], { eventsSinceMs: String(T0 - 100 * HOUR) });
    const h = setup();
    expect(h.query(72 * 3_600).unknown).toEqual([{ fromS: S0 - 10 * 3_600 + 900, toS: S0 - 8 * 3_600 }]);
  });

  test("a row of another shape reaches no answer", () => {
    const h = setup();
    h.volumes(0, volume("/data", 95));
    const db = new Database(join(dir, HOST_MONITOR_FILE));
    db.run("INSERT INTO events VALUES ('x', 'card-hot', ?, NULL, '{\"subject\":{\"card\":\"one\"}}')", [S0]);
    db.run("INSERT INTO events VALUES ('y', 'run-began', ?, ?, 'no json')", [S0, S0]);
    db.run("INSERT INTO events VALUES ('z', 'another-kind', ?, ?, '{}')", [S0, S0]);
    db.close();
    expect(h.store().openConcerns()).toHaveLength(1);
    expect(h.query()).toMatchObject({ concerns: [{ kind: "volume-full" }], happenings: [] });
  });
});
