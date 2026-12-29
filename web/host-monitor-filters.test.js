import { describe, expect, test } from "bun:test";
import { modelLooks } from "./host-monitor-data";
import {
  chips, isTimeOfRun, modelIn, modelsOf, notes, sameTime, shortName, timeBetween, timeIn, timeName, timeNamed, timeOfRun, timeText,
} from "./host-monitor-filters";

// The beginning of a minute.
const S = 1_800_000_000;
const DAY_S = 86_400;
const NONE = { model: null, card: null, time: null };
const MODEL = "vLLM · example-org/example-model";
const at = (hour, minute, day = 22) => new Date(2026, 11, day, hour, minute).getTime() / 1000;

describe("what an address can have", () => {
  test("a model is a name that can be written, of a bounded length, and nothing else", () => {
    for (const name of [MODEL, "<b>x</b>", "a".repeat(200)]) expect(modelIn(name)).toBe(name);
    for (const name of ["", "  ", "a".repeat(201), "a\nb", "a\u007f", "a\ud800", null, undefined, 4, [MODEL]]) expect(modelIn(name)).toBeNull();
  });

  test("a time is two whole seconds, from a minute to thirty days apart", () => {
    const time = { fromS: S, toS: S + 2100 };
    expect([timeNamed(`${S}-${S + 2100}`), timeName(time)]).toEqual([time, `${S}-${S + 2100}`]);
    expect([timeNamed("0-60"), timeNamed(`0-${30 * DAY_S}`)]).toEqual([{ fromS: 0, toS: 60 }, { fromS: 0, toS: 30 * DAY_S }]);
    for (const text of [null, undefined, "", "a-b", "60-0", "0-59", `0-${30 * DAY_S + 1}`, "0.5-100", "-5-100", "0-100-200", " 0-100", "0-999999999999"]) {
      expect([text, timeNamed(text)]).toEqual([text, null]);
    }
    for (const value of [null, undefined, {}, { fromS: "0", toS: "100" }, { fromS: 0.5, toS: 100 }]) expect(timeIn(value)).toBeNull();
  });

  test("two times are the same by their moments, and none is none", () => {
    expect([sameTime({ fromS: 1, toS: 2 }, { fromS: 1, toS: 2 }), sameTime(null, undefined)]).toEqual([true, true]);
    expect([sameTime({ fromS: 1, toS: 2 }, { fromS: 1, toS: 3 }), sameTime({ fromS: 1, toS: 2 }, null)]).toEqual([false, false]);
  });
});

describe("a chosen stretch", () => {
  test("has the whole minutes around both ends, in whatever order they come", () => {
    const time = { fromS: S, toS: S + 120 };
    expect([timeBetween(S + 10, S + 70, S + 1000), timeBetween(S + 70, S + 10, S + 1000)]).toEqual([time, time]);
    // At least one minute.
    for (const [one, another] of [[S + 10, S + 20], [S, S], [S, S + 60]]) expect(timeBetween(one, another, S + 1000)).toEqual({ fromS: S, toS: S + 60 });
  });

  test("ends with the last minute that is over, and is no longer than the server answers", () => {
    expect(timeBetween(S - 600, S + 94, S + 95)).toEqual({ fromS: S - 600, toS: S + 60 });
    expect(timeBetween(S + 70, S + 90, S + 95)).toEqual({ fromS: S, toS: S + 60 });
    expect(timeBetween(S, S + 31 * DAY_S, S + 32 * DAY_S)).toEqual({ fromS: S + DAY_S, toS: S + 31 * DAY_S });
  });

  test("of a run: from its first sight to its end, or to now while it goes on", () => {
    const run = { firstSeenS: S + 10, lastSeenS: S + 170, endedAtS: S + 205, endedUnseen: false };
    expect(timeOfRun(run, S + 1000)).toEqual({ time: { fromS: S, toS: S + 240 }, goesOn: false });
    // Nobody saw the end: only the last sight is known.
    expect(timeOfRun({ ...run, endedUnseen: true }, S + 1000)).toEqual({ time: { fromS: S, toS: S + 180 }, goesOn: false });
    expect(timeOfRun({ ...run, endedAtS: null }, S + 1000)).toEqual({ time: { fromS: S, toS: S + 960 }, goesOn: true });
    // No whole minute of it is over.
    expect(timeOfRun({ ...run, firstSeenS: S + 965, endedAtS: null }, S + 1000)).toBeNull();
    // Known from its record alone, with both times or not.
    expect(timeOfRun({ startedAtS: S, endedAtS: S + 60 }, S + 1000)).toEqual({ time: { fromS: S, toS: S + 60 }, goesOn: false });
    for (const one of [{ startedAtS: S, endedAtS: null }, { startedAtS: null, endedAtS: S }, { startedAtS: S + 60, endedAtS: S }]) expect(timeOfRun(one, S + 1000)).toBeNull();
  });

  test("is that of a run also when the run has gone on or has ended since", () => {
    const own = { time: { fromS: S, toS: S + 600 }, goesOn: false };
    expect([isTimeOfRun(own.time, own), isTimeOfRun({ fromS: S, toS: S + 540 }, own)]).toEqual([true, true]);
    expect([isTimeOfRun({ fromS: S, toS: S + 480 }, own), isTimeOfRun({ fromS: S, toS: S + 480 }, { ...own, goesOn: true })]).toEqual([false, true]);
    expect([isTimeOfRun({ fromS: S - 60, toS: S + 600 }, own), isTimeOfRun(null, own), isTimeOfRun(own.time, null)]).toEqual([false, false, false]);
  });
});

describe("the words", () => {
  const nowMs = at(12, 0) * 1000;

  test("a chip for each filter that holds, with what its button says", () => {
    expect(chips(NONE, nowMs)).toEqual([]);
    expect(chips({ model: MODEL, card: 0, time: { fromS: at(10, 12), toS: at(10, 47) } }, nowMs)).toEqual([
      { id: "model", text: "Model: example-model", title: `Model: ${MODEL}`, spoken: `Remove the filter Model: ${MODEL}` },
      { id: "card", text: "GPU 0", title: "", spoken: "Remove the filter GPU 0" },
      { id: "time", text: "10:12–10:47", title: "", spoken: "Remove the filter 10:12–10:47" },
    ]);
  });

  test("a time of another day has it, and so has an end on another one", () => {
    expect(timeText({ fromS: at(10, 12, 21), toS: at(10, 47, 21) }, nowMs)).toBe("21 Dec 10:12–10:47");
    expect(timeText({ fromS: at(23, 50, 21), toS: at(0, 10) }, nowMs)).toBe("21 Dec 23:50–22 Dec 00:10");
  });

  test("the short name of a model is what stands behind the engine and the place", () => {
    expect([MODEL, "llama.cpp · small.gguf", "small.gguf"].map(shortName)).toEqual(["example-model", "small.gguf", "small.gguf"]);
  });

  test("the models of the range and of now, in the order of their looks; two that would read the same in full", () => {
    const run = (id, model, firstSeenS, overrides = {}) => ({ id, kind: "container", container: "3f2a9c1d7b4e", engine: "vLLM", model, program: "python3", account: "root", settings: [], cards: [0], firstSeenS, ...overrides });
    const runs = [run("c:b", "two/a", S + 60), run("c:a", "one/a", S), run("p:x", null, S + 20, { engine: null, program: "train.py" }), run("c:c", "org/c", S + 90)];
    const summary = { holders: { atMs: S * 1000, list: [run("c:now", "org/now", S + 90, { startedAtS: S + 90, cards: [{ index: 0 }] })] } };
    const listed = modelsOf({ runs }, summary, modelLooks({ runs }, summary));
    expect(listed.map(({ model, label }) => [model, label])).toEqual([
      ["vLLM · one/a", "vLLM · one/a"], ["vLLM · two/a", "vLLM · two/a"], ["vLLM · org/c", "c"], ["vLLM · org/now", "now"],
    ]);
    // The program has a look too, which is not given to anybody else.
    expect(listed.map(({ token }) => token)).toEqual(["--chart-gpu-0", "--chart-gpu-2", "--chart-gpu-3", "--chart-gpu-4"]);
    expect(modelsOf(null, null, new Map())).toEqual([]);
  });

  test("what a filter does not narrow says so, and only then", () => {
    expect(notes({ ...NONE, card: 1 }, 3600)).toEqual({ cards: "", server: "", energy: "" });
    const { cards, server, energy } = notes({ ...NONE, model: MODEL, time: { fromS: S, toS: S + 60 } }, 3600);
    expect(cards).toBe("Not narrowed by the model: a card's figures cannot be told apart by model.");
    expect(server).toBe("Not narrowed by the model: these are the figures of the whole server.");
    expect(energy).toBe("Not narrowed by the model: a card's energy cannot be told apart by model. This is the energy of the last 1 h, not of the chosen time.");
  });
});
