import { describe, expect, test } from "bun:test";
import { slotWords } from "./host-monitor-slot";

// A moment of the third of February, or of another day, in the time zone of the test.
const ms = (hour, minute, second = 0, day = 3) => new Date(2026, 1, day, hour, minute, second).getTime();
const READ_MS = ms(14, 47);

const holder = (id, ...cards) => ({ id, kind: "container", engine: "vLLM", cards: cards.map((index) => ({ index, memoryUsedBytes: 1, processes: 1 })) });
const holders = (...list) => ({ atMs: READ_MS, list });

const taken = (overrides = {}) => ({
  taken: true, who: "Example team", job: "Latency sweep", sinceMs: ms(14, 45), untilMs: ms(17, 55), cards: [0, 1], readAtMs: READ_MS, ...overrides,
});
const summary = (overrides = {}) => ({
  enabled: true, provider: "nvidia-smi", quiet: false, quietState: "off", quietSinceMs: null, intervalMs: 5000, atMs: READ_MS, stale: false,
  error: null, gpus: [0, 1, 2, 3].map((index) => ({ index })), totals: {}, host: {}, holders: holders(), slot: taken(), mayQuiet: true, ...overrides,
});
const NOTHING = { said: "", job: "", who: "", cards: "", time: "", outside: "" };
const of = (slot, overrides = {}, options = {}) => slotWords(summary({ slot, ...overrides }), options);
const timeOf = (overrides) => of(taken(overrides)).time;

test("without a summary, and from a server without the field, there is nothing to say", () => {
  expect(slotWords(null)).toBeNull();
  expect(slotWords(summary({ slot: undefined }))).toBeNull();
  const { slot, ...older } = summary();
  expect([slot.taken, slotWords(older)]).toEqual([true, null]);
});

test("not known now, and nobody", () => {
  expect(of(null)).toEqual({ ...NOTHING, said: "Who has reserved the cards is not known now" });
  expect(of({ taken: false, readAtMs: READ_MS })).toEqual({ ...NOTHING, said: "Nobody has reserved the cards" });
});

test("without an answer for a while nobody knows whether what it said still holds", () => {
  for (const slot of [taken(), { taken: false, readAtMs: READ_MS }]) {
    expect(of(slot, {}, { missedPolls: 2 })).toEqual(of(slot));
    expect(of(slot, {}, { missedPolls: 3 })).toEqual(of(null));
  }
});

describe("reserved", () => {
  test("the job, who, the cards and the time", () => {
    expect(of(taken())).toEqual({ ...NOTHING, job: "Latency sweep", who: "Example team", cards: "GPU 0 and 1", time: "until 17:55, in 3 h 8 min" });
  });

  test("one of the job and who is enough", () => {
    expect(of(taken({ who: null }))).toMatchObject({ said: "", job: "Latency sweep", who: "" });
    expect(of(taken({ job: null }))).toMatchObject({ said: "", job: "", who: "Example team" });
  });

  test("neither of them, and a file that says nothing at all", () => {
    const BY_WHOM = "The cards are reserved; by whom is not said";
    expect(of(taken({ who: null, job: null }))).toEqual({ ...NOTHING, said: BY_WHOM, cards: "GPU 0 and 1", time: "until 17:55, in 3 h 8 min" });
    expect(of(taken({ who: null, job: null, sinceMs: null, untilMs: null, cards: null }))).toEqual({ ...NOTHING, said: BY_WHOM, cards: "which cards is not said" });
  });

  test("the cards by their names", () => {
    const cards = (list) => of(taken({ cards: list })).cards;
    expect([cards([2]), cards([0, 3]), cards([0, 1, 3]), cards(null)]).toEqual(["GPU 2", "GPU 0 and 3", "GPU 0, 1 and 3", "which cards is not said"]);
  });

  test("the words of the file stay as they are", () => {
    expect(of(taken({ job: "<b>one</b>", who: "a & b" }))).toMatchObject({ job: "<b>one</b>", who: "a & b" });
  });
});

describe("the time", () => {
  test("until when, by the server's clock, with the day when that is another", () => {
    expect(timeOf({ untilMs: ms(14, 47, 20) })).toBe("until 14:47, in under 1 min");
    expect(timeOf({ untilMs: ms(15, 0) })).toBe("until 15:00, in 13 min");
    expect(timeOf({ untilMs: ms(9, 30, 0, 4) })).toBe("until 4 Feb 09:30, in 18 h 43 min");
  });

  test("past its end it is said and not judged", () => {
    expect(timeOf({ untilMs: ms(14, 35) })).toBe("was to end at 14:35, 12 min ago");
    expect(timeOf({ untilMs: READ_MS })).toBe("was to end at 14:47, under 1 min ago");
    expect(timeOf({ untilMs: ms(23, 50, 0, 2) })).toBe("was to end at 2 Feb 23:50, 14 h 57 min ago");
    expect(of(taken({ untilMs: ms(14, 35) }))).toMatchObject({ said: "", job: "Latency sweep", cards: "GPU 0 and 1" });
  });

  test("without an end since when, and without both nothing", () => {
    expect(timeOf({ untilMs: null })).toBe("since 14:45");
    expect(timeOf({ untilMs: null, sinceMs: ms(22, 5, 0, 2) })).toBe("since 2 Feb 22:05");
    expect(timeOf({ untilMs: null, sinceMs: null })).toBe("");
  });
});

describe("a card outside the reservation", () => {
  const outside = (list, slot = {}, overrides = {}, options = {}) => of(taken(slot), { holders: list, ...overrides }, options).outside;

  test("one that is held and not in the list is named, each once", () => {
    expect(outside(holders(holder("c:one", 0), holder("c:two", 3)))).toBe("GPU 3 is in use outside the reservation");
    expect(outside(holders(holder("c:one", 3, 2), holder("c:two", 3)))).toBe("GPU 2 and 3 are in use outside the reservation");
  });

  test("none, also when a reserved card stands empty", () => {
    expect(outside(holders())).toBe("");
    expect(outside(holders(holder("c:one", 1)))).toBe("");
  });

  test("without a list of cards nothing is outside it", () => {
    expect(outside(holders(holder("c:one", 3)), { cards: null })).toBe("");
  });

  test("while it is not known who holds the cards nothing is said of them", () => {
    const list = holders(holder("c:one", 3));
    expect(outside(null)).toBe("");
    expect(outside(undefined)).toBe("");
    expect(outside(list, {}, { stale: true })).toBe("");
    expect(outside(list, {}, { quiet: true, quietState: "on" })).toBe("");
  });
});
