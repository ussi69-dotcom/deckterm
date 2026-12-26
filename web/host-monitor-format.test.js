import { describe, expect, test } from "bun:test";
import { awaitsSample, describeHostSummary, figureTooltip, heldFigure, heldWords, hostPauses, lookCount, lookText, pauseCause } from "./host-monitor-format";

const GIB = 1024 * 1024 * 1024;

const card = (index, overrides = {}) => ({
  index,
  name: "Example GPU 48GB",
  utilPercent: 87,
  memoryUsedBytes: 40.75 * GIB,
  memoryTotalBytes: 48 * GIB,
  powerW: 275,
  powerLimitW: 600,
  tempC: 60,
  tempLimitC: 90,
  ...overrides,
});

// A whole answer of four cards; cards and totals can be changed separately,
// because the server computes the totals.
const summary = ({ gpus, totals, ...rest } = {}) => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null,
  intervalMs: 5000,
  atMs: 1_000_000,
  stale: false,
  error: null,
  gpus: gpus || [card(0), card(1), card(2, { tempC: 74 }), card(3)],
  totals: {
    count: 4,
    utilPercent: 87,
    busyCount: 4,
    memoryUsedBytes: 163 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 1100,
    powerLimitW: 2400,
    hottestC: 74,
    hottestIndex: 2,
    ...totals,
  },
  host: { cpuPercent: 4, memoryUsedBytes: null, memoryTotalBytes: null, load1: null },
  mayQuiet: false,
  ...rest,
});

const figure = (input, id) =>
  describeHostSummary(input).figures.find((entry) => entry.id === id);

describe("when there is nothing to show", () => {
  test("no answer, the monitor off, and a host without cards give null", () => {
    expect(describeHostSummary(null)).toBeNull();
    expect(describeHostSummary(undefined)).toBeNull();
    expect(describeHostSummary({ enabled: false })).toBeNull();
    expect(describeHostSummary({ ...summary(), provider: "none", gpus: [] })).toBeNull();
    expect(describeHostSummary({ ...summary(), provider: "none" })).toBeNull();
    expect(describeHostSummary({ enabled: true })).toBeNull();
  });
});

describe("the four figures", () => {
  test("short values in a fixed order, each with its history series", () => {
    const view = describeHostSummary(summary());
    expect(view.state).toBe("live");
    expect(view.note).toBeNull();
    expect(view.synthetic).toBe(false);
    expect(view.figures.map((f) => [f.id, f.label, f.value, f.level, f.series])).toEqual([
      ["gpu-busy", "GPU", "87%", "normal", "gpus.util"],
      ["gpu-mem", "VRAM", "163/192G", "normal", "gpus.mem"],
      ["gpu-temp", "TEMP", "74°C", "normal", "gpus.temp"],
      ["gpu-power", "PWR", "1.1kW", "normal", "gpus.power"],
    ]);
  });

  test("a figure no card reports is n/a with a reason, never 0", () => {
    const silent = {
      utilPercent: null,
      memoryUsedBytes: null,
      powerW: null,
      tempC: null,
      tempLimitC: null,
    };
    const view = describeHostSummary(
      summary({
        gpus: [card(0, silent)],
        totals: {
          count: 1,
          utilPercent: null,
          busyCount: null,
          memoryUsedBytes: null,
          powerW: null,
          hottestC: null,
          hottestIndex: null,
        },
      }),
    );
    for (const entry of view.figures) {
      expect({ id: entry.id, value: entry.value, level: entry.level }).toEqual({
        id: entry.id,
        value: "n/a",
        level: "normal",
      });
      expect(entry.title).toContain("does not report");
    }
    expect(view.figures[0].bars).toEqual([null]);
    const several = summary({ totals: { utilPercent: null } });
    expect(figure(several, "gpu-busy").title).toBe("None of the cards reports how busy it is.");
  });

  test("a real zero is shown as zero", () => {
    const idle = summary({ totals: { utilPercent: 0, memoryUsedBytes: 0, powerW: 0 } });
    expect(figure(idle, "gpu-busy").value).toBe("0%");
    expect(figure(idle, "gpu-mem").value).toBe("0/192G");
    expect(figure(idle, "gpu-power").value).toBe("0W");
  });

  test("each figure keeps the room of its widest usual value", () => {
    const chars = (total) =>
      describeHostSummary(summary({ totals: { memoryTotalBytes: total === null ? null : total * GIB } })).figures.map(
        (f) => f.chars,
      );
    // "100%", "192/192G", "74°C", "1.1kW"
    expect(chars(192)).toEqual([4, 8, 4, 5]);
    // "9.9/48G" is longer than "48/48G".
    expect(chars(48)[1]).toBe(7);
    expect(chars(1128)[1]).toBe(10);
    expect(chars(null)[1]).toBe(5);
  });

  test("missing totals do not throw", () => {
    const view = describeHostSummary({ ...summary(), totals: undefined });
    expect(view.figures.map((f) => f.value)).toEqual(["n/a", "n/a", "n/a", "n/a"]);
  });
});

describe("busy", () => {
  test("one bar per card, kept between 0 and 100, null for a card that does not report", () => {
    const gpus = [
      card(0, { utilPercent: 100 }),
      card(1, { utilPercent: 0 }),
      card(2, { utilPercent: null }),
      card(3, { utilPercent: 104 }),
    ];
    const busy = figure(summary({ gpus }), "gpu-busy");
    expect(busy.bars).toEqual([100, 0, null, 100]);
    expect(busy.title).toContain("mean of 3 cards");
    expect(busy.title).toContain("Card by card: 100 %, 0 %, n/a, 100 %.");
    expect(busy.title).toContain("Only 3 of 4 cards report it.");
  });

  test("full load is the normal state, not a warning", () => {
    expect(figure(summary({ totals: { utilPercent: 100 } }), "gpu-busy").level).toBe("normal");
  });

  test("the title says what the share means, in whole sentences", () => {
    const { title } = figure(summary(), "gpu-busy");
    expect(title).toStartWith(
      "Busy share 87 %: the part of the last moment in which the cards ran anything, mean of 4 cards.",
    );
    expect(title).toContain("the bars show each card.");
  });

  test("one card has no mean and no comparison", () => {
    const { title } = figure(
      summary({ gpus: [card(0)], totals: { count: 1 } }),
      "gpu-busy",
    );
    expect(title).toBe("Busy share 87 %: the part of the last moment in which the card ran anything.");
  });
});

describe("memory held", () => {
  const held = (used, total = 192) =>
    figure(
      summary({
        totals: { memoryUsedBytes: used * GIB, memoryTotalBytes: total === null ? null : total * GIB },
      }),
      "gpu-mem",
    );

  test("one decimal below 10 GiB, none above", () => {
    expect(held(5.24, 48).value).toBe("5.2/48G");
    expect(held(9.97, 48).value).toBe("10/48G");
    expect(held(162.6).value).toBe("163/192G");
    expect(held(3, 8).value).toBe("3/8G");
  });

  test("warns from 90 %, danger from 98 %", () => {
    expect(held(89.9, 100).level).toBe("normal");
    expect(held(90, 100).level).toBe("warning");
    expect(held(97.9, 100).level).toBe("warning");
    expect(held(98, 100).level).toBe("danger");
  });

  test("a total the cards do not report is left out", () => {
    const titleOf = (...totals) =>
      figure(
        summary({
          gpus: totals.map((total, index) => card(index, { memoryTotalBytes: total })),
          totals: { memoryUsedBytes: 40 * GIB, memoryTotalBytes: null },
        }),
        "gpu-mem",
      ).title;
    const entry = held(40, null);
    expect(entry.value).toBe("40G");
    expect(entry.level).toBe("normal");
    expect(titleOf(null, null)).toBe("Memory held: 40 GiB on all cards together. The cards do not report their memory capacity.");
    expect(titleOf(48 * GIB, null)).toBe("Memory held: 40 GiB on all cards together. Not every card reports its memory capacity.");
    expect(titleOf(null)).toBe("Memory held: 40 GiB on the card. The card does not report its memory capacity.");
  });
});

describe("the hottest card", () => {
  const hot = (tempC, tempLimitC) =>
    figure(
      summary({
        gpus: [card(0), card(1, { tempC, tempLimitC })],
        totals: { count: 2, hottestC: tempC, hottestIndex: 1 },
      }),
      "gpu-temp",
    );

  test("the level follows the margin to the slow-down point when it is known", () => {
    expect(hot(79, 90).level).toBe("normal");
    expect(hot(80, 90).level).toBe("warning");
    expect(hot(86, 90).level).toBe("warning");
    expect(hot(87, 90).level).toBe("danger");
    // A card built for more heat is not in danger at 93.
    expect(hot(93, 110).level).toBe("normal");
  });

  test("without a margin the level follows the temperature", () => {
    expect(hot(84, null).level).toBe("normal");
    expect(hot(85, null).level).toBe("warning");
    expect(hot(92, null).level).toBe("danger");
  });

  test("the title names the card and the degrees left", () => {
    expect(hot(74, 90).title).toBe(
      "Hottest card: card 1 (Example GPU 48GB) at 74 °C, 16 degrees before it slows itself down.",
    );
    expect(hot(89, 90).title).toContain("1 degree before");
    expect(hot(91, 90).title).toContain("past the point where it slows itself down");
    expect(hot(74, null).title).toBe(
      "Hottest card: card 1 (Example GPU 48GB) at 74 °C. It does not report when it would slow itself down.",
    );
  });
});

describe("power", () => {
  const drawn = (powerW, powerLimitW = 2400) =>
    figure(summary({ totals: { powerW, powerLimitW } }), "gpu-power");

  test("watts below a kilowatt, kilowatts with one decimal from there", () => {
    expect(drawn(870).value).toBe("870W");
    expect(drawn(999.6).value).toBe("1.0kW");
    expect(drawn(1149).value).toBe("1.1kW");
  });

  test("running at the limit is normal; more than 5 % above warns; never danger", () => {
    expect(drawn(2400).level).toBe("normal");
    expect(drawn(2520).level).toBe("normal");
    expect(drawn(2521).level).toBe("warning");
    expect(drawn(9000).level).toBe("warning");
    expect(drawn(9000, null).level).toBe("normal");
  });
});

describe("the state of the group", () => {
  const stateOf = (overrides, options) => {
    const { state, note } = describeHostSummary(summary(overrides), options);
    return { state, note };
  };
  const quietAs = (quietState, overrides = {}) =>
    describeHostSummary(summary({ quiet: true, quietState, ...overrides }));

  test("it is paused once the reader has really stopped, even when the last reading is old or failed", () => {
    expect(stateOf({ quiet: true, quietState: "on", stale: true, error: "exited" })).toEqual({
      state: "paused",
      note: "Paused: nothing reads the cards",
    });
    expect(quietAs("on").mark).toBe("paused");
  });

  describe("whose pause it is, where the server tells", () => {
    const causeOf = (overrides) => ({ switchSinceMs: null, fileSinceMs: null, file: "absent", stillOpen: [], ...overrides });
    const CAUSES = [
      [{ switchSinceMs: 1000 }, "switch", "Paused: nothing reads the cards"],
      [{ switchSinceMs: 1000, file: "none" }, "switch", "Paused: nothing reads the cards"],
      [{ file: "present", fileSinceMs: 1000 }, "host", "Paused by the host: nothing reads the cards"],
      [{ file: "present", fileSinceMs: 1000, switchSinceMs: 1000 }, "both", "Paused by the host and on this page: nothing reads the cards"],
      [{ file: "unknown", fileSinceMs: 1000 }, "unchecked", "Paused: the pause file could not be checked. Nothing reads the cards"],
      [{ file: "unknown", fileSinceMs: 1000, switchSinceMs: 1000 }, "unchecked", "Paused: the pause file could not be checked. Nothing reads the cards"],
      [{ file: "unknown" }, "first-look", "Reading has not begun: DeckTerm is looking whether the pause file is there"],
      [{ file: "unknown", switchSinceMs: 1000 }, "first-look", "Reading has not begun: DeckTerm is looking whether the pause file is there"],
    ];

    test("the tooltip begins with it", () => {
      for (const [told, cause, note] of CAUSES) {
        const paused = causeOf(told);
        expect([told, pauseCause(paused)]).toEqual([told, cause]);
        const view = quietAs("on", { paused });
        expect([view.state, view.mark, view.note]).toEqual(["paused", "paused", note]);
        expect(figureTooltip(view, view.figures[0])).toBe(`${note}. These are the last figures read. ${view.figures[0].title}`);
      }
    });

    test("without a cause it reads as before", () => {
      for (const paused of [undefined, null, causeOf({}), causeOf({ file: "none" })]) {
        expect(pauseCause(paused)).toBeNull();
        expect(quietAs("on", { paused }).note).toBe("Paused: nothing reads the cards");
      }
    });

    test("a cause alone is no pause: only the server's word that the reader has ended", () => {
      const paused = causeOf({ file: "present", fileSinceMs: 1000 });
      expect(quietAs("stopping", { paused }).state).toBe("pausing");
      expect(quietAs("failed", { paused }).state).toBe("failed");
    });

    test("before the first reading: that nobody has looked for the file yet, and nothing of last figures", () => {
      const view = quietAs("on", { paused: causeOf({ file: "unknown" }), atMs: null, gpus: [card(0, { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null })], totals: { utilPercent: null } });
      expect(figureTooltip(view, view.figures[0])).toBe(
        "Reading has not begun: DeckTerm is looking whether the pause file is there. Busy share of the card: not read yet.",
      );
    });

    test("a read outside the Monitor that the pause waits for has its words too", () => {
      const paused = causeOf({ file: "present", fileSinceMs: 1000, stillOpen: ["operators", "toolbar"] });
      expect(quietAs("stopping", { paused }).note).toBe("Pausing. Still open: the toolbar's figures; a look for operator sessions");
    });
  });

  test("a reader that was told to stop and has not ended is pausing, not paused", () => {
    const view = quietAs("stopping", { stale: true });
    expect([view.state, view.mark]).toEqual(["pausing", "pausing"]);
    expect(view.note).toBe("Pausing: the card reader was told to stop and has not ended yet");
  });

  test("a read that the pause still waits for is named as the place of the reads names it", () => {
    const noteOf = (stillOpen) =>
      quietAs("stopping", { paused: { switchSinceMs: 1000, fileSinceMs: null, file: "none", stillOpen } }).note;
    expect(noteOf([])).toBe("Pausing: the card reader was told to stop and has not ended yet");
    expect(noteOf(["engines"])).toBe("Pausing. Still open: the engines' own figures");
    expect(noteOf(["engines", "card-list"])).toBe("Pausing. Still open: a short question to the cards' driver; the engines' own figures");
    // One that this page has no word for.
    expect(noteOf(["something-new"])).toBe("Pausing: a read of the server has not come back yet");
    const view = quietAs("stopping", { paused: { stillOpen: ["engines"] } });
    expect([view.state, view.mark]).toEqual(["pausing", "pausing"]);
    expect(figureTooltip(view, view.figures[0])).toBe(`Pausing. Still open: the engines' own figures. ${view.figures[0].title}`);
  });

  test("a server that says it is on while a read is still open: not in force, as the place of the reads says", () => {
    const view = quietAs("on", { paused: { switchSinceMs: 1000, fileSinceMs: null, file: "none", stillOpen: ["card-list"] } });
    expect([view.state, view.mark, view.note]).toEqual(["pausing", "pausing", "Pausing. Still open: a short question to the cards' driver"]);
    expect(figureTooltip(view, view.figures[0])).not.toMatch(/paused|nothing reads/i);
  });

  test("a reader that could not be stopped is a fault, and may still be reading", () => {
    const view = quietAs("failed", { error: "timeout" });
    expect([view.state, view.mark]).toEqual(["failed", "cannot stop"]);
    expect(view.note).toBe(
      "Cannot stop: the card reader could not be stopped and may still be reading the cards",
    );
  });

  test("only a reader that has stopped is said to read nothing", () => {
    for (const quietState of ["off", "stopping", "failed"]) {
      const view = quietAs(quietState);
      const words = [view.mark, ...view.figures.map((entry) => figureTooltip(view, entry))].join(" ");
      expect({ quietState, claims: /paused|nothing reads/i.test(words) }).toEqual({ quietState, claims: false });
    }
  });

  test("a switch that is on without a confirmed stop is pausing, never paused", () => {
    for (const quietState of [undefined, null, "", "off", "something new"]) {
      const view = quietAs(quietState);
      expect({ quietState, state: view.state, mark: view.mark, note: view.note }).toEqual({
        quietState,
        state: "pausing",
        mark: "pausing",
        note: "Pausing: the server did not confirm that the card reader has stopped",
      });
      const words = view.figures.map((entry) => figureTooltip(view, entry)).join(" ");
      expect({ quietState, claims: /paused|nothing reads/i.test(words) }).toEqual({ quietState, claims: false });
    }
    expect(stateOf({ quiet: false, quietState: undefined }).state).toBe("live");
  });

  test("an old reading names its age limit, not a time the page cannot know", () => {
    expect(stateOf({ stale: true })).toEqual({
      state: "stale",
      note: "No fresh data for more than 15 s",
    });
    expect(stateOf({ stale: true, intervalMs: undefined }).note).toBe("No fresh data");
  });

  test("a failed read says so", () => {
    expect(stateOf({ error: "no answer" })).toEqual({
      state: "stale",
      note: "The card reader gives no answer",
    });
    expect(stateOf({ stale: true, error: "exited" }).note).toBe(
      "The card reader gives no answer (exited)",
    );
  });

  test("requests nobody answered make any last answer stale", () => {
    expect(stateOf({}, { missedPolls: 3 })).toEqual({
      state: "stale",
      note: "The server did not answer the last 3 requests",
    });
    expect(stateOf({ quiet: true, quietState: "on" }, { missedPolls: 4 }).state).toBe("stale");
  });
});

describe("before the first reading", () => {
  const unread = (overrides = {}) => {
    const silent = { utilPercent: null, memoryUsedBytes: null, powerW: null, tempC: null, tempLimitC: null };
    return summary({
      gpus: [0, 1, 2, 3].map((index) => card(index, silent)),
      totals: {
        utilPercent: null,
        busyCount: null,
        memoryUsedBytes: null,
        memoryTotalBytes: null,
        powerW: null,
        powerLimitW: null,
        hottestC: null,
        hottestIndex: null,
      },
      atMs: null,
      ...overrides,
    });
  };

  test("known cards without a reading are waiting, not stale and not paused", () => {
    for (const stale of [false, true]) {
      const view = describeHostSummary(unread({ stale }));
      expect([view.state, view.mark, view.note, view.read]).toEqual([
        "waiting",
        "waiting",
        "Waiting for the first reading",
        false,
      ]);
      expect(view.figures.map((f) => [f.value, f.level])).toEqual(Array(4).fill(["n/a", "normal"]));
      expect(view.figures[0].bars).toEqual([null, null, null, null]);
    }
  });

  test("a figure nobody has read yet is not called unreported or old", () => {
    const view = describeHostSummary(unread());
    expect(figureTooltip(view, view.figures[0])).toBe(
      "Waiting for the first reading. Busy share of the cards: not read yet.",
    );
    for (const entry of view.figures) {
      expect(figureTooltip(view, entry)).not.toMatch(/None of the cards|last figures/);
    }
  });

  test("a reader that fails before its first reading says so while it waits", () => {
    const view = describeHostSummary(unread({ error: "exited" }));
    expect([view.state, view.note]).toEqual([
      "waiting",
      "Waiting for the first reading: the card reader gives no answer (exited)",
    ]);
  });

  test("a switch that was on before the first reading is paused, without old figures", () => {
    const view = describeHostSummary(unread({ quiet: true, quietState: "on" }));
    expect(view.state).toBe("paused");
    expect(figureTooltip(view, view.figures[3])).toBe(
      "Paused: nothing reads the cards. Power of the cards: not read yet.",
    );
  });

  test("a reading in which the cards report nothing is not waiting", () => {
    expect(describeHostSummary(unread({ atMs: 5 })).state).toBe("live");
  });
});

describe("a figure and its limit", () => {
  // The server sums a figure over the cards that report it, and has a limit only when all of these have one.
  test("nothing is added up here from the cards when the server sent no total", () => {
    const full = [card(0, { memoryUsedBytes: 48 * GIB, powerW: 900 }), card(1, { memoryUsedBytes: 48 * GIB, powerW: 900 })];
    const view = describeHostSummary(
      summary({
        gpus: full,
        totals: { memoryUsedBytes: null, memoryTotalBytes: null, powerW: null, powerLimitW: null },
      }),
    );
    expect([view.figures[1], view.figures[3]].map((f) => [f.value, f.level])).toEqual([
      ["n/a", "normal"],
      ["n/a", "normal"],
    ]);
  });

  test("cards missing from a sum are named", () => {
    const gpus = [card(0), card(1, { memoryUsedBytes: null }), card(2, { powerW: null }), card(3)];
    expect(figure(summary({ gpus }), "gpu-mem").title).toContain("Only 3 of 4 cards report the memory held.");
    expect(figure(summary({ gpus }), "gpu-power").title).toContain("Only 3 of 4 cards report it.");
  });

  test("cards without a capacity and cards without the memory held: each sentence names its own thing", () => {
    const gpus = [card(0), card(1, { memoryTotalBytes: null }), card(2, { memoryUsedBytes: null })];
    const title = figure(summary({ gpus, totals: { memoryUsedBytes: 81.5 * GIB, memoryTotalBytes: null } }), "gpu-mem").title;
    expect(title).toBe(
      "Memory held: 82 GiB on all cards together. Not every card reports its memory capacity. Only 2 of 3 cards report the memory held.",
    );
  });

  test("a card without a limit is in the sum: no limit is named, and no card is called missing", () => {
    const gpus = [card(0), card(1, { powerLimitW: null })];
    expect(figure(summary({ gpus, totals: { powerW: 600, powerLimitW: null } }), "gpu-power").title).toBe(
      "Power: 600 W drawn by all cards together.",
    );
  });

  test("no warning without the limit", () => {
    expect(figure(summary({ totals: { memoryTotalBytes: null } }), "gpu-mem").level).toBe("normal");
    expect(figure(summary({ totals: { powerW: 9000, powerLimitW: null } }), "gpu-power").level).toBe("normal");
  });
});

describe("while the pause file holds", () => {
  const paused = (overrides) => ({ paused: { switchSinceMs: null, fileSinceMs: 1000, fileEndedMs: null, switchEndedMs: null, file: "present", stillOpen: [], cardsStopped: true, ...overrides } });
  const PRESENT = paused();
  const UNCHECKED = paused({ file: "unknown" });
  const FIRST_LOOK = paused({ file: "unknown", fileSinceMs: null });
  // The file does not hold the reading, or nobody says anything of one.
  const NOT_HELD = [null, undefined, {}, { paused: null }, paused({ file: "none", fileSinceMs: null }), paused({ file: "absent", fileSinceMs: null, switchSinceMs: 1000 })];

  test("it holds while it is there, cannot be checked or was not looked at, whatever became of the reader", () => {
    for (const held of [PRESENT, UNCHECKED, FIRST_LOOK]) {
      for (const quietState of ["on", "stopping", "failed"]) expect(hostPauses({ ...held, quietState })).toBe(true);
    }
    for (const summary of NOT_HELD) expect([summary, hostPauses(summary)]).toEqual([summary, false]);
  });

  test("its clauses: the host is named only where the file was seen", () => {
    expect(heldWords(PRESENT)).toEqual({ during: "while the host pauses", began: "when the host paused" });
    for (const held of [UNCHECKED, FIRST_LOOK]) {
      expect(heldWords(held)).toEqual({ during: "until the pause file can be checked", began: "when reading paused" });
    }
    for (const summary of NOT_HELD) expect(heldWords(summary)).toBeNull();
  });

  test("what stands in the place of a figure of the server", () => {
    const BY_HOST = { text: "Paused by the host", title: "Server CPU, not read while the host pauses" };
    expect(heldFigure(PRESENT, "Server CPU")).toEqual(BY_HOST);
    expect(heldFigure(paused({ switchSinceMs: 1000 }), "Server CPU")).toEqual(BY_HOST);
    expect(heldFigure(UNCHECKED, "Server CPU")).toEqual({ text: "Paused", title: "Server CPU, not read until the pause file can be checked" });
    expect(heldFigure(FIRST_LOOK, "Load")).toEqual({
      text: "Not read yet", title: "Load, not read yet: DeckTerm is looking whether the pause file is there",
    });
    for (const summary of NOT_HELD) expect(heldFigure(summary, "Server CPU")).toBeNull();
  });

  test("how many things needed a look: in the past, and never that nothing does", () => {
    expect([1, 2].map((count) => lookText(count, PRESENT))).toEqual(["1 thing needed a look when the host paused", "2 things needed a look when the host paused"]);
    for (const held of [UNCHECKED, FIRST_LOOK]) expect(lookText(2, held)).toBe("2 things needed a look when reading paused");
    for (const held of [PRESENT, UNCHECKED, FIRST_LOOK]) {
      expect(lookText(0, held)).toBe("");
      expect([lookCount({ ...held, watch: { concerns: [] } }), lookCount({ ...held, watch: null }), lookCount({ ...held, watch: { concerns: [{}] } })]).toEqual([null, null, 1]);
    }
  });

  test("without it, and with an older server, the count reads as before", () => {
    for (const summary of [undefined, ...NOT_HELD]) {
      expect([0, 1, 2].map((count) => lookText(count, summary))).toEqual(["Nothing needs a look", "1 thing needs a look", "2 things need a look"]);
    }
    expect(lookCount({ watch: { concerns: [] } })).toBe(0);
    expect(lookCount({ watch: { concerns: [] } }, { missedPolls: 1 })).toBeNull();
  });

  test("after it, until the first sample of the server, things needed a look when last read, and none is not known", () => {
    const NOTHING = { cpuPercent: null, memoryUsedBytes: null, memoryTotalBytes: null, load1: null };
    const gone = { ...paused({ file: "absent", fileSinceMs: null, cardsStopped: false }), host: NOTHING };
    expect(awaitsSample(gone)).toBe(true);
    const open = (count) => ({ ...gone, watch: { concerns: Array(count).fill({ kind: "memory-low" }) } });
    expect([0, 1, 2].map((count) => lookText(count, open(count)))).toEqual(["", "1 thing needed a look when last read", "2 things needed a look when last read"]);
    expect([lookCount({ ...gone, watch: { concerns: [] } }), lookCount({ ...gone, watch: { concerns: [{}] } })]).toEqual([null, 1]);
    // The first sample has the memory; the processor's share comes with the second one.
    const sampled = { ...gone, host: { ...NOTHING, memoryUsedBytes: 1, memoryTotalBytes: 2 } };
    expect([awaitsSample(sampled), lookText(1, { ...open(1), ...sampled }), lookCount({ ...sampled, watch: { concerns: [] } })]).toEqual([false, "1 thing needs a look", 0]);
    // A filesystem has a read of its own, which comes later or earlier than that sample.
    const full = { watch: { concerns: [{ kind: "volume-full" }] } };
    expect(lookText(1, { ...sampled, ...full, volumes: null })).toBe("1 thing needed a look when last read");
    expect(lookText(1, { ...gone, ...full, volumes: { atMs: 1, list: [] } })).toBe("1 thing needs a look");
    // So have the services of the host: the field is there all the time, and its time only with a new list.
    const down = { watch: { concerns: [{ kind: "service-down" }] } };
    const services = (atMs) => ({ services: { state: atMs === null ? "not-asked-yet" : "ok", atMs, defined: null, ready: null, needLook: null } });
    expect(lookText(1, { ...sampled, ...down, ...services(null) })).toBe("1 thing needed a look when last read");
    expect(lookText(1, { ...gone, ...down, ...services(1) })).toBe("1 thing needs a look");
    // A server without that part never says it: then the first sample decides, as for a kind that is not known.
    expect([gone, sampled].map((summary) => lookText(1, { ...summary, ...down }))).toEqual(["1 thing needed a look when last read", "1 thing needs a look"]);
    // Without the setting nothing is different, whatever the server knows of itself.
    for (const summary of [{ host: NOTHING }, { ...paused({ file: "none", fileSinceMs: null }), host: NOTHING }]) {
      expect([awaitsSample(summary), lookText(1, summary), lookCount({ ...summary, watch: { concerns: [] } })]).toEqual([false, "1 thing needs a look", 0]);
    }
  });
});

describe("figureTooltip", () => {
  test("a live figure is its title alone", () => {
    const view = describeHostSummary(summary());
    expect(figureTooltip(view, view.figures[3])).toBe(view.figures[3].title);
  });

  test("the state comes first, and old figures are called old", () => {
    const view = describeHostSummary(summary({ quiet: true, quietState: "on" }));
    expect(figureTooltip(view, view.figures[2])).toBe(
      "Paused: nothing reads the cards. These are the last figures read. " + view.figures[2].title,
    );
  });

  test("example figures are called example data", () => {
    const view = describeHostSummary(summary({ provider: "synthetic" }));
    expect(view.synthetic).toBe(true);
    expect(figureTooltip(view, view.figures[0])).toEndWith(
      "These figures are example data, not real cards.",
    );
  });
});
