import { describe, expect, test } from "bun:test";
import { createHostMonitor } from "../backend/services/host-monitor";
import { createHostMonitorStore } from "../backend/services/host-monitor-store";
import { recordedTimes, runTimes } from "./host-monitor-data";
import { READ_COLUMNS, openText, readsDetail, runReads } from "./host-monitor-reads";

// A moment of the third of February, or of another day, in the time zone of the test.
const ms = (hour, minute, second = 0, day = 3) => new Date(2026, 1, day, hour, minute, second).getTime();
const at = (...moment) => ms(...moment) / 1000;
const DAY_S = 86_400;

const sectionOf = ({ sections }, id) => sections.find((section) => section.id === id);
const notesOf = ({ parts }) => parts.flatMap(({ notes }) => notes);
const factsOf = ({ parts }) => parts.flatMap(({ facts }) => facts);

const ORDER = ["cards", "card-list", "processes", "engines", "records", "server", "flows", "volumes", "groups", "health", "pause-file"];
// What the rest of DeckTerm reads, which an older server does not count.
const OTHERS = ["toolbar", "process-list", "self-check", "own-tmux", "operators", "list-git"];
// What is asked of the host's helper, which only a host with defined services has.
const HELPER = ["services", "service-actions"];

describe("what the Monitor reads", () => {
  // By its kind; the figures are those of an hour and forty minutes.
  const OF = { cards: "driver", "card-list": "driver", engines: "engine" };
  const read = (kind, overrides = {}) => ({
    kind, of: OF[kind] ?? "files", state: "reading", pausedBy: [], failingSinceMs: null, partly: false, everyMs: 5000, limitMs: null,
    lastAtMs: ms(10, 29, 57), open: 0, times: 1204, failures: 0, totalMs: 63_000, longestMs: 240, files: null, ...overrides,
  });
  const USUAL = {
    cards: { totalMs: null, longestMs: null },
    "card-list": { everyMs: 15_000, limitMs: 5000, times: 400 },
    processes: { everyMs: null, limitMs: 5000, times: 2, files: 11 },
    engines: { everyMs: 15_000, limitMs: 2000 },
    records: { everyMs: 60_000, limitMs: 2000 },
    volumes: { everyMs: 60_000, limitMs: 2000 },
    groups: { everyMs: 15_000, limitMs: 2000 },
    health: { everyMs: 30_000, limitMs: 2000 },
    "pause-file": { limitMs: 2000 },
  };
  // Without a pause file, which is also what an older server says.
  const pausedAs = (overrides = {}) => ({ switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [], ...overrides });
  // changed: by the kind, what is other than usual.
  const answer = (overrides = {}, changed = {}) => ({
    atMs: ms(10, 30), sinceMs: ms(8, 50), example: false, quietState: "off", paused: pausedAs(),
    reads: ORDER.map((kind) => read(kind, { ...USUAL[kind], ...changed[kind] })),
    cardReader: { pid: 4711, startedAtMs: ms(8, 50, 1), intervalMs: 5000, starts: 1 },
    pauses: [], ...overrides,
  });
  const row = (kind, overrides) => readsDetail(answer({}, { [kind]: overrides })).sections.flatMap(({ rows }) => rows).find(({ key }) => key === kind);

  test("before an answer, after a failure, and for a server that does not tell", () => {
    const NONE = { title: "What the Monitor reads", lines: [], facts: [], sections: [] };
    expect(readsDetail(null)).toEqual({ state: "loading", text: "Loading", ...NONE });
    expect(readsDetail(null, { failed: true })).toEqual({ state: "failed", text: "The counts could not be read. Trying again.", ...NONE });
    expect(readsDetail(null, { told: false, failed: true })).toEqual({ state: "not-told", text: "This server does not tell what the Monitor reads.", ...NONE });
  });

  test("the title and the sections in their order", () => {
    const told = readsDetail(answer());
    expect([told.state, told.text, told.title, told.facts]).toEqual(["shown", "", "What the Monitor reads", []]);
    expect(told.sections.map(({ id, heading }) => [id, heading])).toEqual([
      ["reader", "The card reader"], ["driver", "Asks the cards' driver"], ["engines", "Asks the engines"], ["files", "Reads files of the server"],
      ["pauses", "Pauses"], ["not-counted", "Not counted here"],
    ]);
    for (const { id, parts, rows, empty } of told.sections) expect([id, empty === ""]).toEqual([id, parts.length > 0 || rows.length > 0]);
  });

  describe("the lines below the title", () => {
    const first = (quietState, paused) => readsDetail(answer({ quietState, paused: pausedAs(paused) })).lines[0];
    const TWO_PAST = ms(10, 0, 2);

    test("reading", () => {
      expect(first("off")).toBe("Reading. Nothing is paused.");
      expect(first("off", { file: "absent" })).toBe("Reading. Nothing is paused.");
    });

    test("each cause of a pause, and both", () => {
      expect(first("on", { switchSinceMs: TWO_PAST })).toBe("Paused on this page (asked for 10:00:02): nothing reads the cards.");
      expect(first("on", { file: "present", fileSinceMs: TWO_PAST })).toBe("Paused by the host (asked for 10:00:02): nothing reads the cards.");
      expect(first("on", { file: "present", fileSinceMs: TWO_PAST, switchSinceMs: ms(9, 0) })).toBe(
        "Paused by the host (asked for 10:00:02), and on this page: nothing reads the cards.",
      );
    });

    test("in force since the reads had stopped, with the moment it was asked for where that is another", () => {
      const line = (paused, pauses) => readsDetail(answer({ quietState: "on", paused: pausedAs(paused), pauses })).lines[0];
      const open = (overrides) => ({ by: "switch", askedMs: ms(10, 0), stoppedMs: ms(10, 0, 37), endedMs: null, endUnseen: false, ...overrides });
      const bySwitch = { switchSinceMs: ms(10, 0) };
      const LATER = "Paused on this page since 10:00:37 (asked for 10:00:00): nothing reads the cards.";
      expect(line(bySwitch, [open()])).toBe(LATER);
      // Neither the other cause nor one that is over says when this one came into force.
      expect(line(bySwitch, [open({ by: "file", stoppedMs: ms(10, 1) }), open(), open({ stoppedMs: ms(9, 0), endedMs: ms(9, 30) })])).toBe(LATER);
      expect(line({ file: "present", fileSinceMs: ms(10, 0) }, [open({ by: "file" })])).toBe("Paused by the host since 10:00:37 (asked for 10:00:00): nothing reads the cards.");
      expect(line({ file: "present", fileSinceMs: ms(10, 0), ...bySwitch }, [open({ by: "file" }), open({ stoppedMs: ms(10, 2) })])).toBe(
        "Paused by the host since 10:00:37 (asked for 10:00:00), and on this page: nothing reads the cards.",
      );
      // Less than a second apart it is one moment.
      expect(line(bySwitch, [open({ stoppedMs: ms(10, 0) + 999 })])).toBe("Paused on this page since 10:00:00: nothing reads the cards.");
      expect(line(bySwitch, [open({ stoppedMs: ms(10, 0) + 1000 })])).toBe("Paused on this page since 10:00:01 (asked for 10:00:00): nothing reads the cards.");
      // Without its entry only the moment is known at which it was asked for, and it is told as that.
      for (const pauses of [[], undefined, [open({ stoppedMs: null })], [open({ endedMs: ms(10, 1) })]]) {
        expect(line(bySwitch, pauses)).toBe("Paused on this page (asked for 10:00:00): nothing reads the cards.");
      }
    });

    test("one from another day has its day, and a time that is not known is said", () => {
      expect(first("on", { switchSinceMs: ms(10, 0, 2, 2) })).toBe("Paused on this page (asked for 2 Feb 10:00:02): nothing reads the cards.");
      expect(first("on", { file: "present" })).toBe("Paused by the host, since when is not known: nothing reads the cards.");
      expect(first("on")).toBe("Paused: nothing reads the cards.");
    });

    test("a file that could not be checked, whatever the switch says", () => {
      for (const switchSinceMs of [null, TWO_PAST]) {
        expect(first("on", { file: "unknown", fileSinceMs: TWO_PAST, switchSinceMs })).toBe("Paused: the pause file could not be checked. Nothing reads the cards.");
      }
    });

    test("not in force yet: what is still open, and never that nothing reads", () => {
      expect(first("stopping", { switchSinceMs: TWO_PAST, stillOpen: ["card-list"] })).toBe("Pausing. Still open: a short question to the cards' driver.");
      expect(first("stopping", { switchSinceMs: TWO_PAST, stillOpen: ["engines", "card-list"] })).toBe(
        "Pausing. Still open: a short question to the cards' driver; the engines' own figures.",
      );
      expect(first("stopping", { switchSinceMs: TWO_PAST })).toBe("Pausing. The card reader has not ended yet.");
      expect(first("stopping", { switchSinceMs: TWO_PAST, stillOpen: ["something-new"] })).toBe("Pausing. A read of the server has not come back yet.");
      // The server names a cause and does not say that it is in force.
      expect(first("off", { switchSinceMs: TWO_PAST })).toBe("Pausing. The card reader has not ended yet.");
    });

    test("not in force yet and asked for by the host: that it is the host's, also where the switch is on too", () => {
      for (const switchSinceMs of [null, ms(9, 0)]) {
        const byHost = { file: "present", fileSinceMs: TWO_PAST, switchSinceMs };
        expect(first("stopping", { ...byHost, stillOpen: ["card-list"] })).toBe("Pausing for the host. Still open: a short question to the cards' driver.");
        for (const quietState of ["stopping", "off"]) expect(first(quietState, byHost)).toBe("Pausing for the host. The card reader has not ended yet.");
        expect(first("on", { ...byHost, stillOpen: ["something-new"] })).toBe("Pausing for the host. A read of the server has not come back yet.");
      }
      // The four reads of the rest of DeckTerm that it holds back, behind the Monitor's own.
      const stillOpen = ["list-git", "operators", "process-list", "toolbar", "volumes"];
      expect(first("stopping", { file: "present", fileSinceMs: TWO_PAST, stillOpen })).toBe(
        "Pausing for the host. Still open: how full the filesystems are; the toolbar's figures; the list of all processes for a page; a look for operator sessions; git for the list of terminals.",
      );
      expect(openText(["self-check", "own-tmux"])).toBe("");
      // Of a file that could not be checked it is not said that the host pauses.
      expect(first("stopping", { file: "unknown", fileSinceMs: TWO_PAST })).toBe("Pausing. The card reader has not ended yet.");
    });

    test("before the first look: that nothing has begun, whatever the switch says, and no more lines", () => {
      for (const switchSinceMs of [null, TWO_PAST]) {
        const { lines } = readsDetail(answer({ quietState: "on", paused: pausedAs({ file: "unknown", switchSinceMs }) }));
        expect(lines[0]).toBe("Reading has not begun: DeckTerm is looking whether the pause file is there.");
        expect(lines[1]).toStartWith("Counted since the Monitor started, ");
      }
    });

    test("a server that says it is on while a read is still open: not in force", () => {
      expect(first("on", { switchSinceMs: TWO_PAST, stillOpen: ["engines"] })).toBe("Pausing. Still open: the engines' own figures.");
      expect(first("on", { file: "unknown", fileSinceMs: TWO_PAST, stillOpen: ["processes"] })).toBe(
        "Pausing. Still open: account, start, program and engine settings of a process.",
      );
    });

    test("a reader that cannot be stopped", () => {
      expect(first("failed", { switchSinceMs: TWO_PAST, stillOpen: ["cards"] })).toBe("Cannot stop the reader: it may still be reading the cards.");
    });

    test("since when it counts, and that open pages change nothing", () => {
      expect(readsDetail(answer()).lines).toEqual([
        "Reading. Nothing is paused.",
        "Counted since the Monitor started, 3 Feb 08:50. Open pages do not change these counts.",
      ]);
    });

    test("example data is called the example's, only then", () => {
      expect(readsDetail(answer({ example: true })).lines.slice(2)).toEqual(["These are the turns of the example: nothing of this server is read."]);
    });

    test("an older answer after a failure stays, and says from when it is", () => {
      const told = readsDetail(answer(), { failed: true });
      expect(told.state).toBe("shown");
      expect(told.lines.slice(0, 2)).toEqual(["The newest counts could not be read. Trying again. These are from 3 Feb 10:30:00.", "Reading. Nothing is paused."]);
    });
  });

  describe("the card reader", () => {
    const facts = (cardReader) => factsOf(sectionOf(readsDetail(answer({ cardReader })), "reader")).map(({ label, text }) => [label, text]);

    test("its four facts", () => {
      expect(facts({ pid: 4711, startedAtMs: ms(8, 50, 1), intervalMs: 5000, starts: 1 })).toEqual([
        ["Process", "4711"], ["Started", "3 Feb 08:50:01"], ["Interval", "5 s"], ["Started so often", "1 time"],
      ]);
    });

    test("none now, and what is not known", () => {
      expect(facts({ pid: null, startedAtMs: null, intervalMs: 1500, starts: 3 })).toEqual([
        ["Process", "none now"], ["Started", "none now"], ["Interval", "1.5 s"], ["Started so often", "3 times"],
      ]);
      expect(facts({ pid: 4711, startedAtMs: null, intervalMs: 5000, starts: 0 })[1]).toEqual(["Started", "not known"]);
      expect(facts({ pid: 4711, startedAtMs: null, intervalMs: 5000, starts: 0 })[3]).toEqual(["Started so often", "0 times"]);
      expect(sectionOf(readsDetail(answer({ cardReader: null })), "reader")).toMatchObject({ empty: "There is no card reader.", parts: [] });
    });

    test("one that was started and whose number is not known is there", () => {
      expect(facts({ pid: null, startedAtMs: ms(8, 50, 1), intervalMs: 5000, starts: 1 }).slice(0, 2)).toEqual([["Process", "not known"], ["Started", "3 Feb 08:50:01"]]);
    });

    test("the example has none, and then no section for it", () => {
      const ids = (overrides) => readsDetail(answer({ example: true, ...overrides })).sections.map(({ id }) => id);
      expect(ids({ cardReader: null })).toEqual(["driver", "engines", "files", "pauses", "not-counted"]);
      expect(ids()[0]).toBe("reader");
    });
  });

  describe("the three tables", () => {
    test("a row per kind, in the design's order and words", () => {
      const told = readsDetail(answer());
      const table = (id) => sectionOf(told, id).rows.map(({ key, what, often }) => [key, what, often]);
      expect(table("driver")).toEqual([
        ["cards", "Busy share, memory, power and temperature of the cards", "every 5 s, by one program that keeps running · no limit"],
        ["card-list", "Short questions to the cards' driver: who holds memory on the cards, and at the start which card is which", "15 s after the last answer · at most 5 s"],
      ]);
      expect(table("engines")).toEqual([["engines", "The engines' own figures, one page per engine", "after every list of holders · at most 2 s per engine"]]);
      expect(table("files")).toEqual([
        ["processes", "Account, start, program, engine settings of such a process", "once each; its start again after a pause · at most 5 s"],
        ["records", "The run records in the folder that is set", "every 60 s · at most 2 s per file"],
        ["server", "Processor time, memory and load", "every 5 s · no limit"],
        ["flows", "What goes to the disks and over the network", "every 5 s · no limit"],
        ["volumes", "How full the filesystems are", "once a minute · at most 2 s per filesystem"],
        ["groups", "Who uses the processors and the memory", "every 15 s · at most 2 s"],
        ["health", "Temperatures, software arrays, memory errors, pressure", "every 30 s · at most 2 s per file"],
        ["pause-file", "Whether the pause file is there", "every 5 s · at most 2 s"],
      ]);
    });

    test("the slot file has a row beside the run records, and none with a server that does not tell it", () => {
      const own = answer();
      const withSlot = (overrides = {}, others = {}) => ({ ...own, ...others, reads: [...own.reads, read("slot", { everyMs: 15_000, limitMs: 2000, ...overrides })] });
      const files = (told) => sectionOf(readsDetail(told), "files").rows;
      expect(files(own).map(({ key }) => key)).not.toContain("slot");
      expect(files(withSlot()).slice(0, 4).map(({ key }) => key)).toEqual(["processes", "records", "slot", "server"]);
      const [, , row] = files(withSlot());
      expect([row.what, row.often, row.state]).toEqual(["The slot file: who has reserved the cards", "every 15 s · at most 2 s", "Reading"]);
      expect(files(withSlot({ state: "off" }))[2]).toMatchObject({ often: "not read", state: "Off by the deployment" });
      // A pause by the host ends it too, and says so.
      const byHost = { quietState: "on", paused: pausedAs({ file: "present", fileSinceMs: ms(10, 0) }) };
      const heldLine = (state) => readsDetail(withSlot({ state, pausedBy: ["file"] }, byHost)).lines[1];
      expect(heldLine("paused")).toEndWith("; temperatures, software arrays, memory errors and pressure; who has reserved the cards.");
      expect(heldLine("off")).toEndWith("; temperatures, software arrays, memory errors and pressure.");
      expect(openText(["slot"])).toBe("who has reserved the cards");
    });

    test("each row has a text for every column", () => {
      expect(READ_COLUMNS.map(([, header]) => header)).toEqual(["What", "How often", "State", "Last", "Times", "Failed", "Time taken"]);
      const rows = readsDetail(answer()).sections.flatMap((section) => section.rows);
      expect(rows).toHaveLength(11);
      for (const each of rows) for (const [name] of READ_COLUMNS) expect([each.key, name, typeof each[name]]).toEqual([each.key, name, "string"]);
    });

    test("a pace that is another is told as it is", () => {
      expect(row("server", { everyMs: 1000 }).often).toBe("every 1 s · no limit");
      expect(row("volumes", { everyMs: 90_000 }).often).toStartWith("every 90 s");
      expect(row("server", { everyMs: null }).often).toBe("not known · no limit");
    });

    test("what is off has no pace and no limit, also where the server sends them", () => {
      for (const kind of ["pause-file", "records", "cards", "processes"]) expect([kind, row(kind, { state: "off" }).often]).toEqual([kind, "not read"]);
      expect(row("records", { state: "paused", pausedBy: ["switch"] }).often).toBe("every 60 s · at most 2 s per file");
    });

    test("the words of each state", () => {
      const state = (overrides, kind = "server") => row(kind, overrides).state;
      expect(state({ state: "off" })).toBe("Off by the deployment");
      expect(state({ state: "off" }, "pause-file")).toBe("No pause file is set");
      expect(state({ state: "not-there" })).toBe("Not there on this server");
      expect(state({ state: "paused", pausedBy: ["switch"] })).toBe("Paused on this page");
      expect(state({ state: "paused", pausedBy: ["file"] })).toBe("Paused by the host");
      for (const pausedBy of [["switch", "file"], ["file", "switch"]]) expect(state({ state: "paused", pausedBy })).toBe("Paused by the host and on this page");
      expect(state({ state: "failing", failingSinceMs: ms(10, 2, 40) })).toBe("Failing since 10:02");
      expect(state({ state: "failing", failingSinceMs: ms(10, 2, 40, 2) })).toBe("Failing since 2 Feb 10:02");
      expect(state({ state: "failing" })).toBe("Failing, since when is not known");
      expect(state({ state: "reading" })).toBe("Reading");
      expect(state({ state: "reading", partly: true })).toBe("Reading; the last one was incomplete");
      expect(state({ state: "something new" })).toBe("not known");
    });

    test("failing is only what is tried again and again and was tried lately; else the last read failed", () => {
      const failing = (overrides, kind = "server") => row(kind, { state: "failing", failingSinceMs: ms(10, 2, 40), ...overrides }).state;
      // The answer is of 10:30:00, and three paces of 5 seconds are 15.
      expect(failing({ lastAtMs: ms(10, 29, 45) })).toBe("Failing since 10:02");
      expect(failing({ lastAtMs: ms(10, 29, 44) })).toBe("The last read failed (10:29)");
      expect(failing({ lastAtMs: ms(10, 2, 40) }, "health")).toBe("The last read failed (10:02)");
      expect(failing({ lastAtMs: ms(10, 2, 40, 2), failingSinceMs: ms(10, 1, 0, 2) }, "health")).toBe("The last read failed (2 Feb 10:02)");
      // A kind without a pace is read when a process is new, which can be hours from now.
      expect(failing({ lastAtMs: ms(10, 29, 59), failingSinceMs: ms(10, 29, 59) }, "processes")).toBe("The last read failed (10:29)");
      // A failure that is later than the last read that came is the one that is meant.
      expect(failing({ lastAtMs: ms(9, 0) })).toBe("The last read failed (10:02)");
      expect(failing({ lastAtMs: null })).toBe("The last read failed (10:02)");
      expect(failing({ lastAtMs: null, failingSinceMs: null })).toBe("The last read failed");
      // The cards' program sends by itself: that nothing has come for long is its failure.
      expect(failing({ lastAtMs: ms(10, 2, 20) }, "cards")).toBe("Failing since 10:02");
      expect(failing({ lastAtMs: null }, "cards")).toBe("Failing since 10:02");
    });

    test("of the engines a read of the last round failed: the last one of all can be a good one", () => {
      const failing = (overrides) => row("engines", { state: "failing", failingSinceMs: ms(10, 0, 59), ...overrides }).state;
      expect(failing({ lastAtMs: ms(10, 1, 1) })).toBe("A read of the last round failed (10:01)");
      expect(failing({ lastAtMs: null, failingSinceMs: null })).toBe("A read of the last round failed");
      // Three paces of 15 seconds.
      expect(failing({ lastAtMs: ms(10, 29, 15) })).toBe("Failing since 10:00");
      expect(failing({ lastAtMs: ms(10, 29, 14) })).toBe("A read of the last round failed (10:29)");
    });

    test("a kind that has never read is not said to be reading", () => {
      for (const kind of ["processes", "engines", "cards"]) {
        expect([kind, row(kind, { times: 0, lastAtMs: null }).state, row(kind, { times: 0, lastAtMs: null, open: 1 }).state]).toEqual([kind, "Nothing read yet", "Nothing read yet"]);
      }
    });

    test("paused is only what the pause has really ended", () => {
      const ENDED = ["cards", "card-list", "processes", "engines", "records"];
      const NO_READER = { pid: null, startedAtMs: null, intervalMs: 5000, starts: 1 };
      const states = (quietState, stillOpen, overrides = {}) => {
        const changed = Object.fromEntries(ENDED.map((kind) => [kind, { state: "paused", pausedBy: ["switch"] }]));
        const told = readsDetail(answer({ quietState, paused: pausedAs({ switchSinceMs: ms(10, 0), stillOpen }), ...overrides }, changed));
        const rows = told.sections.flatMap(({ rows: all }) => all);
        return ENDED.map((kind) => rows.find(({ key }) => key === kind).state);
      };
      const PAUSED = "Paused on this page";
      expect(states("on", [])).toEqual([PAUSED, PAUSED, PAUSED, PAUSED, PAUSED]);
      expect(states("stopping", [])).toEqual(["Pausing", PAUSED, PAUSED, PAUSED, PAUSED]);
      expect(states("stopping", ["card-list", "engines"])).toEqual(["Pausing", "Pausing", PAUSED, "Pausing", PAUSED]);
      // The reader has ended, and only the engines are waited for.
      expect(states("stopping", ["engines"], { cardReader: NO_READER })).toEqual([PAUSED, PAUSED, PAUSED, "Pausing", PAUSED]);
      expect(states("stopping", ["engines"], { cardReader: { ...NO_READER, startedAtMs: ms(8, 50) } })[0]).toBe("Pausing");
      expect(states("stopping", ["cards"], { cardReader: NO_READER })[0]).toBe("Pausing");
      expect(states("failed", ["engines"])).toEqual(["Stop not confirmed", PAUSED, PAUSED, "Pausing", PAUSED]);
      // A server that says "on" too early, and one that does not say that the pause is in force.
      expect(states("on", ["processes"])).toEqual([PAUSED, PAUSED, "Pausing", PAUSED, PAUSED]);
      expect(states("off", [])[0]).toBe("Pausing");
    });

    test("the last one: its time, with the day when it was another, or none yet", () => {
      expect(row("server", {}).last).toBe("10:29:57");
      expect(row("server", { lastAtMs: ms(23, 0, 5, 2) }).last).toBe("2 Feb 23:00:05");
      expect(row("server", { lastAtMs: null }).last).toBe("none yet");
    });

    test("how many, with the rate over the whole time", () => {
      expect(row("server", {}).times).toBe("1,204 · 12 a minute");
      expect(row("server", { times: 250 }).times).toBe("250 · 2.5 a minute");
      expect(row("server", { times: 2 }).times).toBe("2 · under 0.1 a minute");
      expect(row("server", { times: 0 }).times).toBe("0");
    });

    test("no rate while less than a minute was counted", () => {
      const young = readsDetail(answer({ sinceMs: ms(10, 29, 30) }, { server: { times: 6 } }));
      expect(sectionOf(young, "files").rows.find(({ key }) => key === "server").times).toBe("6");
    });

    test("how many failed, and the time taken", () => {
      expect([row("server", {}).failed, row("server", { failures: 1500 }).failed]).toEqual(["0", "1,500"]);
      const took = (totalMs, longestMs, times = 1204) => row("server", { totalMs, longestMs, times }).took;
      expect(took(63_000, 240)).toBe("63 s, the longest 0.24 s");
      expect(took(1_204_000, 12_300)).toBe("1,204 s, the longest 12 s");
      expect(took(8, 2)).toBe("0.01 s, the longest under 0.01 s");
      expect(took(0, null, 0)).toBe("0 s");
    });

    test("a figure that is not known is never a 0", () => {
      expect(row("cards", {}).took).toBe("not known");
      expect(row("server", { longestMs: null }).took).toBe("63 s, the longest not known");
      const { times, failed, took } = row("server", { times: null, failures: null, totalMs: null, longestMs: null });
      expect([times, failed, took]).toEqual(["not known", "not known", "not known"]);
    });

    test("a kind that the answer lacks has no row, and one that is new here none either", () => {
      const reads = [read("server"), read("something-new")];
      const told = readsDetail(answer({ reads }));
      expect(sectionOf(told, "files").rows.map(({ key }) => key)).toEqual(["server"]);
      expect(sectionOf(told, "driver")).toMatchObject({ empty: "Not known", rows: [] });
    });
  });

  describe("the pauses", () => {
    const pause = (overrides = {}) => ({ by: "file", askedMs: ms(10, 0, 1), stoppedMs: ms(10, 0, 2), endedMs: ms(11, 0, 7), endUnseen: false, ...overrides });
    const told = (...pauses) => sectionOf(readsDetail(answer({ pauses })), "pauses");
    const line = (overrides) => notesOf(told(pause(overrides)))[0];

    test("over, still going on, and an end that nobody saw", () => {
      expect(line()).toBe("By the host: 3 Feb 10:00:02 to 11:00:07");
      expect(line({ by: "switch" })).toBe("On this page: 3 Feb 10:00:02 to 11:00:07");
      expect(line({ endedMs: ms(11, 0, 7, 4) })).toBe("By the host: 3 Feb 10:00:02 to 4 Feb 11:00:07");
      expect(line({ endedMs: null })).toBe("By the host: 3 Feb 10:00:02, still going on");
      expect(line({ endUnseen: true })).toBe("By the host: 3 Feb 10:00:02, over by 11:00:07, nobody saw the end");
    });

    test("one that was not in force is not told as one that was", () => {
      expect(line({ stoppedMs: null, endedMs: null })).toBe("By the host: asked for 3 Feb 10:00:01, not in force yet");
      expect(line({ stoppedMs: null, endedMs: ms(10, 0, 4) })).toBe("By the host: asked for 3 Feb 10:00:01, over by 10:00:04 without being in force");
      expect(line({ stoppedMs: null, endedMs: ms(10, 0, 4), endUnseen: true })).toBe("By the host: asked for 3 Feb 10:00:01, over by 10:00:04, nobody saw whether it was in force");
    });

    test("one in which nobody saw the file is not told as the host's", () => {
      expect(line({ seen: false })).toBe("The pause file could not be checked: 3 Feb 10:00:02 to 11:00:07");
      expect(line({ seen: false, endedMs: null })).toBe("The pause file could not be checked: 3 Feb 10:00:02, still going on");
      expect(line({ seen: false, stoppedMs: null, endedMs: null })).toBe("The pause file could not be checked: asked for 3 Feb 10:00:01, not in force yet");
      expect(line({ seen: true })).toBe("By the host: 3 Feb 10:00:02 to 11:00:07");
      expect(line({ by: "switch", seen: false })).toBe("On this page: 3 Feb 10:00:02 to 11:00:07");
    });

    test("in the order of the answer; none is said, and so is that there can be more", () => {
      expect(notesOf(told(pause({ by: "switch" }), pause())).map((note) => note.split(":")[0])).toEqual(["On this page", "By the host"]);
      expect(told()).toMatchObject({ empty: "None that is known", parts: [] });
      const ten = notesOf(told(...Array.from({ length: 10 }, () => pause())));
      expect(ten).toHaveLength(11);
      expect(ten.at(-1)).toBe("No more than the newest ten are listed here.");
      expect(sectionOf(readsDetail(answer({ pauses: undefined })), "pauses").empty).toBe("Not known");
    });
  });

  describe("a server that counts the other parts of DeckTerm too", () => {
    const USUAL_OTHERS = { "self-check": { everyMs: 60_000, limitMs: 2000 }, "own-tmux": { limitMs: 5000 }, operators: { limitMs: 2000 }, "list-git": { limitMs: 3000 } };
    const counting = (overrides = {}, changed = {}) => {
      const own = answer(overrides, changed);
      const others = OTHERS.map((kind) => read(kind, { of: "deckterm", everyMs: null, ...USUAL_OTHERS[kind], ...changed[kind] }));
      return { ...own, operatorAlerts: false, reads: [...own.reads, ...others], ...overrides };
    };
    const table = (...args) => sectionOf(readsDetail(counting(...args)), "deckterm");
    const other = (kind, overrides) => table({}, { [kind]: overrides }).rows.find(({ key }) => key === kind);

    test("a fourth table before the pauses, with a line above its rows; the other three stay as they are", () => {
      const [told, older] = [readsDetail(counting()), readsDetail(answer())];
      expect(told.sections.map(({ id }) => id)).toEqual(["reader", "driver", "engines", "files", "deckterm", "pauses", "not-counted"]);
      expect(table()).toMatchObject({ heading: "Other parts of DeckTerm", intro: "Read by DeckTerm outside the Monitor. No pause stops these.", empty: "" });
      for (const id of ["reader", "driver", "engines", "files", "pauses"]) expect(sectionOf(told, id)).toEqual(sectionOf(older, id));
      expect(told.sections.filter(({ intro }) => intro !== "").map(({ id }) => id)).toEqual(["deckterm"]);
    });

    test("its rows, in their order and words, with a text for every column", () => {
      expect(table().rows.map(({ key, what, often }) => [key, what, often])).toEqual([
        ["toolbar", "Processor, memory and disk figures for the toolbar", "every 10 s for each page that is in view · no limit"],
        [
          "process-list", "The list of all processes, by which DeckTerm tells which agent runs in a terminal",
          "for the lists of an open page, when an agent says that it is done, when a session is taken up again, and for alerts when an operator session is found · no limit",
        ],
        [
          "self-check", "DeckTerm's check of itself: the free space of its own folder, a trial write, a question to its own terminal server",
          "every 60 s; a request for its health starts one more only when none is under way and none of the last 5 s can answer · at most 2 s per check",
        ],
        [
          "own-tmux", "Questions to DeckTerm's own terminal server, a short program each",
          "for each terminal in which an agent prints, and when a terminal is attached, resized or ended · at most 5 s for most of them",
        ],
        ["operators", "The look for operator sessions", "with the lists of an open page · at most 2 s per question"],
        [
          "list-git", "git for the folders in the list of terminals",
          "each folder is looked at once a minute at most, which can take several short programs, while a page asks for the list · at most 3 s per program",
        ],
      ]);
      for (const each of table().rows) for (const [name] of READ_COLUMNS) expect([each.key, name, typeof each[name]]).toEqual([each.key, name, "string"]);
      expect(other("toolbar", {})).toMatchObject({ state: "Reading", last: "10:29:57", times: "1,204 · 12 a minute", failed: "0", took: "63 s, the longest 0.24 s" });
    });

    test("the words of a state: a part that is not there, a failure with and without a pace, and what is not known", () => {
      for (const kind of OTHERS) expect([kind, other(kind, { state: "off" }).state, other(kind, { state: "off" }).often]).toEqual([kind, "Not in this DeckTerm", "not read"]);
      const failing = { state: "failing", failingSinceMs: ms(10, 2, 40), lastAtMs: ms(10, 2, 40) };
      for (const kind of OTHERS) expect([kind, other(kind, failing).state]).toEqual([kind, "The last read failed (10:02)"]);
      expect(other("list-git", { ...failing, lastAtMs: ms(10, 29, 59) }).state).toBe("The last read failed (10:29)");
      expect(other("self-check", { ...failing, lastAtMs: ms(10, 29) }).state).toBe("Failing since 10:02");
      expect(other("operators", { times: 0, lastAtMs: null }).state).toBe("Nothing read yet");
      expect(other("toolbar", { partly: true }).state).toBe("Reading; the last one was incomplete");
      expect(other("toolbar", { times: null, failures: null, totalMs: null })).toMatchObject({ times: "not known", failed: "not known", took: "not known" });
    });

    test("no pause touches them", () => {
      const pause = { quietState: "on", paused: pausedAs({ switchSinceMs: ms(10, 0) }) };
      expect(table(pause).rows.map(({ state }) => state)).toEqual(OTHERS.map(() => "Reading"));
      expect(readsDetail(counting(pause)).lines[0]).toBe("Paused on this page (asked for 10:00:00): nothing reads the cards.");
    });

    test("the line below it: whether operator sessions are looked for by a timer, and none where the server does not say", () => {
      const alerts = (operatorAlerts) => notesOf(table({ operatorAlerts }));
      expect(alerts(true)).toEqual([
        "Alerts for operator sessions are on: a timer of 20 seconds makes DeckTerm look for operator sessions, also while no page is open, unless a look is under way or a fresh one can answer; a look that finds one reads the list of all processes.",
      ]);
      expect(alerts(false)).toEqual(["Alerts for operator sessions are off."]);
      expect(table({ operatorAlerts: undefined }).parts).toEqual([]);
    });

    test("the lines below the title: which counts follow the open pages, and what is real beside the example", () => {
      const COUNTED =
        "Counted since the Monitor started, 3 Feb 08:50. Open pages do not change the Monitor's own counts; those of the other parts of DeckTerm follow the pages that are open.";
      expect(readsDetail(counting()).lines).toEqual(["Reading. Nothing is paused.", COUNTED]);
      expect(readsDetail(counting({ example: true })).lines.slice(1)).toEqual([
        COUNTED,
        "These are the turns of the example: the Monitor itself reads nothing of this server. The other parts of DeckTerm, below, are counted as they are.",
      ]);
    });

    test("what is still not counted: two sentences, always the same", () => {
      for (const overrides of [{}, { operatorAlerts: true }, { example: true }]) {
        expect(notesOf(sectionOf(readsDetail(counting(overrides)), "not-counted"))).toEqual([
          "Not counted, and stopped by no pause: what a person starts by a click (git, search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server, which are counted above; git that a page starts by itself (its view of changes when the folder changes, and fetching by a timer where a person has set one); the start of the server; and DeckTerm's reads of its own logs and database.",
          "Where each person has an account of their own on the server, the questions that go through a helper to that person's own terminal server are not counted; those to DeckTerm's shared one are.",
        ]);
      }
    });

    test("an older server has no such table", () => {
      expect(sectionOf(readsDetail(answer()), "deckterm")).toBeUndefined();
    });

    describe("and asks the host's helper for its services", () => {
      const USUAL_HELPER = {
        services: { everyMs: 15_000, limitMs: 5000, times: 400 },
        "service-actions": { everyMs: null, limitMs: 15_000, times: 3, totalMs: 4200, longestMs: 3100 },
      };
      const asking = (overrides = {}, changed = {}) => {
        const own = counting(overrides, changed);
        return { ...own, reads: [...own.reads, ...HELPER.map((kind) => read(kind, { of: "helper", ...USUAL_HELPER[kind], ...changed[kind] }))] };
      };
      const table = (...args) => sectionOf(readsDetail(asking(...args)), "helper");
      const statesOf = (...args) => table(...args).rows.map(({ state }) => state);

      test("a table behind the Monitor's other three, with a text for every column", () => {
        expect(readsDetail(asking()).sections.map(({ id }) => id)).toEqual(["reader", "driver", "engines", "files", "helper", "deckterm", "pauses", "not-counted"]);
        expect(table()).toEqual({
          id: "helper", heading: "Asks the host's helper", intro: "", empty: "", parts: [], link: null,
          rows: [
            {
              key: "services", what: "The state of the services that the host defines",
              often: "every 15 s; more often while one is being started or stopped · at most 5 s",
              state: "Reading", last: "10:29:57", times: "400 · 4 a minute", failed: "0", took: "63 s, the longest 0.24 s",
            },
            {
              key: "service-actions", what: "Looks and actions for a service", often: "only when somebody presses · at most 15 s",
              state: "Reading", last: "10:29:57", times: "3 · under 0.1 a minute", failed: "0", took: "4.20 s, the longest 3.10 s",
            },
          ],
        });
        expect(statesOf({}, { "service-actions": { times: 0, lastAtMs: null } })).toEqual(["Reading", "Nothing read yet"]);
      });

      test("what a person starts by a click is counted where it is a question to the helper", () => {
        const [first, second] = notesOf(sectionOf(readsDetail(asking()), "not-counted"));
        expect(first).toContain(
          "(git, search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server and to the host's helper, which are counted above; git that a page starts by itself",
        );
        expect(second).toBe(notesOf(sectionOf(readsDetail(counting()), "not-counted"))[1]);
      });

      test("where the part is off, and with a server that has neither kind, all reads as before", () => {
        const off = { state: "off", times: 0, lastAtMs: null };
        expect(readsDetail(asking({}, { services: off, "service-actions": off }))).toEqual(readsDetail(counting()));
        const paused = { quietState: "on", paused: pausedAs({ file: "present", fileSinceMs: ms(10, 0) }) };
        expect(readsDetail(asking(paused, { services: off, "service-actions": off })).lines).toEqual(readsDetail(counting(paused)).lines);
      });

      test("in a pause by the host the list is named among what is not read; the switch ends the looks and actions alone", () => {
        const byFile = { state: "paused", pausedBy: ["file"] };
        const held = [
          { quietState: "on", paused: pausedAs({ file: "present", fileSinceMs: ms(10, 0) }) },
          { services: byFile, "service-actions": byFile },
        ];
        expect(readsDetail(asking(...held)).lines[1]).toContain(
          "; temperatures, software arrays, memory errors and pressure; the state of the services that the host defines. And, of the other parts of DeckTerm: ",
        );
        expect(statesOf(...held)).toEqual(["Paused by the host", "Paused by the host"]);
        const bySwitch = { quietState: "on", paused: pausedAs({ switchSinceMs: ms(10, 0) }) };
        expect(statesOf(bySwitch, { "service-actions": { state: "paused", pausedBy: ["switch"] } })).toEqual(["Reading", "Paused on this page"]);
      });

      test("one that a pause still waits for has its words", () => {
        const waiting = { quietState: "stopping", paused: pausedAs({ switchSinceMs: ms(10, 0), stillOpen: ["service-actions"] }) };
        expect(readsDetail(asking(waiting)).lines[0]).toBe("Pausing. Still open: a look or an action for a service.");
        expect(openText(HELPER)).toBe("the state of the services that the host defines; a look or an action for a service");
      });
    });

    describe("with a pause file", () => {
      const CARDS = ["cards", "card-list", "processes", "engines", "records"];
      const OWN = ["server", "flows", "volumes", "groups", "health"];
      const HELD = ["toolbar", "process-list", "operators", "list-git"];
      const NO_READER = { pid: null, startedAtMs: null, intervalMs: 5000, starts: 1 };
      const PRESENT = { file: "present", fileSinceMs: ms(10, 0) };
      const UNCHECKED = { file: "unknown", fileSinceMs: ms(10, 0) };
      const FIRST_LOOK = { file: "unknown", fileSinceMs: null };
      // As the server answers while the file holds: the switch pauses the cards' kinds only.
      const held = (paused, overrides = {}, changed = {}) => {
        const cards = { state: "paused", pausedBy: paused.switchSinceMs ? ["switch", "file"] : ["file"] };
        const states = [...CARDS.map((kind) => [kind, cards]), ...[...OWN, ...HELD].map((kind) => [kind, { state: "paused", pausedBy: ["file"] }])];
        return counting({ quietState: "on", paused: pausedAs(paused), cardReader: NO_READER, ...overrides }, { ...Object.fromEntries(states), ...changed });
      };
      const linesOf = (...args) => readsDetail(held(...args)).lines;
      const statesOf = (...args) => {
        const rows = readsDetail(held(...args)).sections.flatMap(({ rows: all }) => all);
        return (kinds) => kinds.map((kind) => rows.find(({ key }) => key === kind).state);
      };
      const NOT_READ =
        "processor time, memory and load; what goes to the disks and over the network; how full the filesystems are; who uses the server; temperatures, software arrays, memory errors and pressure. And, of the other parts of DeckTerm: the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals.";
      const STILL_READ =
        "Still read by the Monitor: only whether the pause file is there. Still read by the other parts of DeckTerm: the list of all processes when an agent says that it is done and when a session is taken up again, DeckTerm's check of itself, and questions to its own terminal server.";

      test("two more lines behind the first while it is in force: what is not read either, and what still is", () => {
        const lines = linesOf(PRESENT);
        expect(lines.slice(0, 3)).toEqual(["Paused by the host (asked for 10:00:00): nothing reads the cards.", `Not read either while the host pauses: ${NOT_READ}`, STILL_READ]);
        expect(lines[3]).toStartWith("Counted since the Monitor started, ");
        expect(linesOf({ ...PRESENT, switchSinceMs: ms(9, 0) }).slice(1)).toEqual(lines.slice(1));
        expect(linesOf(UNCHECKED).slice(0, 3)).toEqual([
          "Paused: the pause file could not be checked. Nothing reads the cards.", `Not read either until the file can be checked: ${NOT_READ}`, STILL_READ,
        ]);
      });

      test("neither line while it is not in force, before the first look, for the switch alone and with an older server", () => {
        const cases = [
          linesOf(PRESENT, { quietState: "stopping" }),
          linesOf({ ...PRESENT, stillOpen: ["volumes"] }),
          linesOf(PRESENT, { quietState: "failed" }),
          linesOf(FIRST_LOOK),
          ...["none", "absent"].map((file) => readsDetail(counting({ quietState: "on", paused: pausedAs({ file, switchSinceMs: ms(10, 0) }) })).lines),
        ];
        for (const lines of cases) {
          expect(lines).toHaveLength(2);
          expect(lines[1]).toStartWith("Counted since the Monitor started, ");
        }
      });

      test("what is off or not there is in neither line", () => {
        const [, notRead, stillRead] = linesOf(PRESENT, {}, {
          groups: { state: "off" }, health: { state: "not-there" }, operators: { state: "off" }, "list-git": { state: "off" }, "own-tmux": { state: "off" },
        });
        expect(notRead).toBe(
          "Not read either while the host pauses: processor time, memory and load; what goes to the disks and over the network; how full the filesystems are. And, of the other parts of DeckTerm: the toolbar's figures and the list of all processes for the lists of a page.",
        );
        expect(stillRead).toBe(
          "Still read by the Monitor: only whether the pause file is there. Still read by the other parts of DeckTerm: the list of all processes when an agent says that it is done and when a session is taken up again and DeckTerm's check of itself.",
        );
        const none = Object.fromEntries(OTHERS.map((kind) => [kind, { state: "off" }]));
        const alone = linesOf(PRESENT, {}, none);
        expect(alone[1]).toEndWith("; temperatures, software arrays, memory errors and pressure.");
        expect(alone[2]).toBe("Still read by the Monitor: only whether the pause file is there.");
      });

      test("the state of every row, in each state of the file", () => {
        const BY_HOST = "Paused by the host";
        const LISTS = "Paused by the host for the lists of a page; still read when an agent says that it is done and when a session is taken up again";
        const all = [...CARDS, ...OWN, ...HELD];
        const byHost = all.map((kind) => (kind === "process-list" ? LISTS : BY_HOST));
        expect(statesOf(PRESENT)(all)).toEqual(byHost);
        // The switch pauses only the cards' kinds too.
        const both = statesOf({ ...PRESENT, switchSinceMs: ms(9, 0) });
        expect([both(CARDS), both([...OWN, ...HELD])]).toEqual([CARDS.map(() => "Paused by the host and on this page"), byHost.slice(CARDS.length)]);
        for (const switchSinceMs of [null, ms(9, 0)]) {
          expect(statesOf({ ...UNCHECKED, switchSinceMs })(all)).toEqual(all.map(() => "Paused: the pause file could not be checked"));
          expect(statesOf({ ...FIRST_LOOK, switchSinceMs })(all)).toEqual(all.map(() => "Not begun: the pause file is being looked for"));
        }
        for (const paused of [PRESENT, UNCHECKED]) expect(statesOf(paused)(["self-check", "own-tmux", "pause-file"])).toEqual(["Reading", "Reading", "Reading"]);
        expect(statesOf(UNCHECKED, {}, { "pause-file": { state: "failing", failingSinceMs: ms(10, 2, 40) } })(["pause-file"])).toEqual(["Failing since 10:02"]);
      });

      test("one that is still open is pausing", () => {
        const states = statesOf({ ...PRESENT, stillOpen: ["volumes", "toolbar", "process-list"] }, { quietState: "stopping" });
        expect(states(["volumes", "toolbar", "process-list", "cards", "health", "operators"])).toEqual([
          "Pausing", "Pausing", "Pausing", "Paused by the host", "Paused by the host", "Paused by the host",
        ]);
      });

      test("the line above the table, by what the server says of the file", () => {
        const intro = (paused) => table({ paused }).intro;
        for (const paused of [undefined, null, pausedAs()]) expect(intro(paused)).toBe("Read by DeckTerm outside the Monitor. No pause stops these.");
        expect(intro(pausedAs({ file: "absent" }))).toBe(
          "Read by DeckTerm outside the Monitor. The switch on this page stops none of these. A pause by the host holds back the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals.",
        );
        for (const paused of [PRESENT, UNCHECKED, FIRST_LOOK]) {
          expect(intro(pausedAs(paused))).toBe("Read by DeckTerm outside the Monitor. Some of these are held back now; the state of each says so.");
        }
      });

      test("the line below it: while the file holds nobody looks for operator sessions", () => {
        const alerts = (paused, operatorAlerts = true) => notesOf(table({ paused: pausedAs(paused), operatorAlerts }));
        const words = (when) => [
          `Alerts for operator sessions are on, but nobody looks for operator sessions ${when}. One that begins to wait for an answer meanwhile is announced after the pause.`,
        ];
        expect(alerts(PRESENT)).toEqual(words("while the host pauses"));
        for (const paused of [UNCHECKED, FIRST_LOOK]) expect(alerts(paused)).toEqual(words("until the pause file can be checked"));
        expect(alerts(PRESENT, false)).toEqual(["Alerts for operator sessions are off."]);
        expect(alerts({ file: "absent" })[0]).toStartWith("Alerts for operator sessions are on: a timer of 20 seconds ");
      });

      test("what is not counted: also that no pause stops it, and git that a page starts by itself", () => {
        for (const paused of [{ file: "absent" }, PRESENT, UNCHECKED, FIRST_LOOK]) {
          expect(notesOf(sectionOf(readsDetail(counting({ paused: pausedAs(paused) })), "not-counted"))).toEqual([
            "Not counted, and stopped by no pause: what a person starts by a click (git, search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server, which are counted above; git that a page starts by itself (its view of changes when the folder changes, and fetching by a timer where a person has set one); the start of the server; and DeckTerm's reads of its own logs and database.",
            "Where each person has an account of their own on the server, the questions that go through a helper to that person's own terminal server are not counted; those to DeckTerm's shared one are.",
          ]);
        }
      });

      test("with example data the look at the file is real, and the pause stops the turns", () => {
        for (const paused of [{ file: "absent" }, PRESENT]) {
          expect(readsDetail(counting({ example: true, paused: pausedAs(paused) })).lines.at(-1)).toBe(
            "These are the turns of the example: the Monitor itself reads nothing of this server but whether the pause file is there, and while the host pauses the turns stop too. The other parts of DeckTerm, below, are counted as they are.",
          );
        }
      });
    });
  });

  test("with an older server what is not counted is always the same five sentences: what is read, for whom, and how often", () => {
    const SENTENCES = [
      "Other parts of DeckTerm read the server too. They are not counted here, and no pause stops them.",
      "For a page that is in view: the processor, memory and disk figures of the toolbar, every 10 seconds.",
      "For the lists of an open page, also of one that is not in view: the list of all processes, by which DeckTerm tells which agent runs in a terminal. The same list is read when an agent says that it is done, when a session is taken up again, and, where alerts for operator sessions are switched on, when a look for them, which a timer asks for every 20 seconds, finds one.",
      "Once a minute, and when its health is asked for and no fresh check can answer: DeckTerm's check of itself, with the free space of its own folder.",
      "DeckTerm also starts short programs by itself: questions to its own terminal server for each terminal in which an agent prints, and git for the folders in the list of terminals.",
    ];
    for (const overrides of [{}, { quietState: "on", paused: pausedAs({ switchSinceMs: ms(10, 0) }) }, { example: true }]) {
      expect(notesOf(sectionOf(readsDetail(answer(overrides)), "not-counted"))).toEqual(SENTENCES);
    }
  });
});

describe("what the Monitor read during one run", () => {
  // Its first and last whole minutes begin at 10:01 and at 10:40.
  const run = (overrides = {}) => ({
    id: "c:one", firstSeenS: at(10, 0, 20), startedAtS: null, lastSeenS: at(10, 41, 30), endedAtS: at(10, 41, 40), endedUnseen: false, cards: [0], ...overrides,
  });
  const recorded = (overrides = {}) => ({ id: "r:c:one", startedAtS: at(10, 0, 20), endedAtS: at(10, 41, 40), container: null, ...overrides });
  const COUNTS = { cards: 480, "card-list": 157, processes: 2, engines: 157, records: 40, server: 480, flows: 480, volumes: 40, groups: 160, health: 80, "pause-file": 480 };
  // changed: by the kind, what is other than usual.
  const window = (overrides = {}, changed = {}) => ({
    fromS: at(10, 1), toS: at(10, 41), stepS: 60, sampledS: 2400,
    reads: ORDER.map((kind) => ({
      kind, of: "files", times: COUNTS[kind], failures: 0,
      totalMs: kind === "cards" ? null : 3000, longestMs: kind === "cards" ? null : 240, files: kind === "processes" ? 11 : null, ...changed[kind],
    })),
    readerStarts: 0, pauses: [], pausesCut: false, ...overrides,
  });
  const pause = (overrides = {}) => ({ by: "file", askedMs: ms(10, 10, 1), stoppedMs: ms(10, 10, 2), endedMs: ms(10, 22, 5), endUnseen: false, ...overrides });

  const timesOf = (own, { toS = at(10, 50), unknown = [] } = {}) => {
    const range = { rangeS: 3600, fromS: toS - 3600, toS, old: false };
    return own.firstSeenS === undefined ? recordedTimes(own, range) : runTimes(own, { fromS: range.fromS, toS, unknown }, range);
  };
  // The answer is taken to be the one for what is asked for now, unless asked is another.
  const told = (own, options = {}, moment = {}) => {
    const [times, nowS] = [timesOf(own, moment), moment.toS ?? at(10, 50)];
    return runReads(own, times, { nowS, asked: runReads(own, times, { nowS }).ask, ...options });
  };
  // Its sentence for an answer, and what is said of a part of it.
  const sentence = (answer, own = run(), moment = {}) => notesOf(told(own, { answer }, moment).section)[0];

  // Runs as if the browser's zone were so many minutes ahead of UTC at a moment.
  function inZone(aheadAt, act) {
    const real = Date.prototype.getTimezoneOffset;
    Date.prototype.getTimezoneOffset = function () {
      return -aheadAt(this.getTime());
    };
    try {
      return act();
    } finally {
      Date.prototype.getTimezoneOffset = real;
    }
  }

  const NO_SAMPLES = "the Monitor has no samples, so its counts can be incomplete.";
  // What stands behind the pauses where one by the file that is certain is among them. The
  // tests of the pauses alone leave it out.
  const HELD =
    " While the host paused, DeckTerm also read nothing of the server itself, and held back the toolbar's figures, the list of all processes for the lists of a page, the look for operator sessions, and git for the list of terminals. Its look for the pause file, the list of all processes at an agent's end and at a session's return, its check of itself and the questions to its own terminal server went on.";
  const withoutHeld = (words) => words.replace(HELD, "");

  describe("the time to ask for", () => {
    const askOf = (own, options, moment) => told(own, options, moment).ask;
    const going = { lastSeenS: at(10, 49, 55), endedAtS: null };

    test("a run that is over: from its first sight to its end", () => {
      expect(askOf(run())).toEqual({ id: `c:one@${at(10, 0, 20)}`, fromS: at(10, 0, 20), toS: at(10, 41, 40), over: true, refreshMs: 60_000 });
    });

    test("one that goes on: until now, with the same id later", () => {
      const [now, later] = [askOf(run(going)), askOf(run(going), {}, { toS: at(10, 55) })];
      expect([now.fromS, now.toS, later.toS]).toEqual([at(10, 0, 20), at(10, 50), at(10, 55)]);
      expect(later.id).toBe(now.id);
    });

    test("where nobody saw the end: until it was found gone, and no longer", () => {
      const unseen = run({ endedUnseen: true, endedAtS: at(10, 48) });
      expect(askOf(unseen).toS).toBe(at(10, 48));
      expect(askOf(unseen, { answer: window() })).not.toBeNull();
      expect(askOf(unseen, { answer: window({ toS: at(10, 48) }) })).toBeNull();
    });

    test("where nobody reads now: until now, with the same id later, and again", () => {
      const unreadUntil = (toS) => ({ toS, unknown: [{ fromS: at(10, 45), toS }] });
      const own = run({ endedAtS: null });
      const [now, later] = [askOf(own, {}, unreadUntil(at(10, 50))), askOf(own, {}, unreadUntil(at(10, 55)))];
      expect([now.fromS, now.toS, later.toS]).toEqual([at(10, 0, 20), at(10, 50), at(10, 55)]);
      expect(later.id).toBe(now.id);
      expect(askOf(own, { answer: window({ toS: at(10, 50) }) }, unreadUntil(at(10, 50)))).not.toBeNull();
      // Without a time of now until the reading ended, never beyond what is known.
      expect(askOf(own, { nowS: null }, unreadUntil(at(10, 50))).toS).toBe(at(10, 45));
    });

    test("one known from its record alone: from the record's start to its end", () => {
      expect(askOf(recorded())).toEqual({ id: "r:c:one", fromS: at(10, 0, 20), toS: at(10, 41, 40), over: true, refreshMs: 60_000 });
    });

    test("never more than the 30 days that the server takes, and a longer time less often", () => {
      const long = run({ ...going, firstSeenS: at(10, 50) - 40 * DAY_S });
      const ask = askOf(long);
      expect([ask.fromS, ask.toS, ask.refreshMs]).toEqual([at(10, 50) - 30 * DAY_S, at(10, 50), 300_000]);
      expect(ask.id).toBe(`c:one@${long.firstSeenS}`);
    });

    test("one that is over is asked for until its last whole minute is in the answer", () => {
      expect(askOf(run(), { answer: window({ toS: at(10, 40) }) })).not.toBeNull();
      expect(askOf(run(), { answer: window() })).toBeNull();
      // One that goes on always has more to come.
      expect(askOf(run(going), { answer: window({ toS: at(10, 50) }) })).not.toBeNull();
    });

    test("one that is over is asked for once more after its end, also when its last whole minute is here", () => {
      const early = askOf(run(going), {}, { toS: at(10, 41, 10) });
      expect(early).toMatchObject({ toS: at(10, 41, 10), over: false });
      const after = askOf(run(), { answer: window(), asked: early });
      expect(after).toMatchObject({ id: early.id, toS: at(10, 41, 40), over: true });
      expect(askOf(run(), { answer: window(), asked: after })).toBeNull();
      // One from the very second of its end is from before it was known to be over.
      expect(askOf(run(), { answer: window(), asked: { ...after, over: false } })).not.toBeNull();
      // Its end is another now, or nobody knows what the answer is for.
      expect(askOf(run(), { answer: window(), asked: { ...after, toS: at(10, 41, 35) } })).not.toBeNull();
      expect(askOf(run(), { answer: window(), asked: null })).not.toBeNull();
      // Too short for any count it can have a pause as well.
      const short = run({ endedAtS: at(10, 1, 40) });
      const nothing = window({ toS: at(10, 1), sampledS: 0 });
      expect(askOf(short, { answer: nothing, asked: early })).not.toBeNull();
      expect(askOf(short, { answer: nothing })).toBeNull();
    });

    test("a server that says until when it tells the pauses: the last answer tells them until the end", () => {
      expect(askOf(run(), { answer: window({ pausesToS: at(10, 41, 39) }) })).not.toBeNull();
      expect(askOf(run(), { answer: window({ pausesToS: at(10, 41, 40) }) })).toBeNull();
    });

    test("nothing more comes where no whole minute lies inside, or no whole quarter of an hour", () => {
      const nothing = { fromS: at(10, 1), toS: at(10, 1), sampledS: 0 };
      expect(askOf(run({ endedAtS: at(10, 1, 40) }), { answer: window(nothing) })).toBeNull();
      expect(askOf(run({ firstSeenS: at(10, 5), endedAtS: at(10, 25) }), { answer: window({ ...nothing, stepS: 900 }) })).toBeNull();
    });
  });

  test("the section's heading and its way to the place, in every case", () => {
    const cases = [told(run()), told(run(), { failed: true }), told(run(), { answer: window() }), told(recorded({ startedAtS: null }))];
    for (const { section } of cases) {
      expect([section.id, section.heading, section.rows]).toEqual(["reads", "What the Monitor read meanwhile", []]);
      expect(section.link).toEqual({ text: "What the Monitor reads now", tab: null, detail: { kind: "reads" } });
    }
  });

  test("before an answer, and after a failure", () => {
    expect(told(run()).section).toMatchObject({ empty: "Loading", parts: [] });
    expect(told(run(), { failed: true }).section).toMatchObject({ empty: "These counts could not be read. Trying again.", parts: [] });
  });

  test("the whole sentence", () => {
    const words = inZone(() => 60, () => sentence(window()));
    expect(words).toBe(
      "Between 3 Feb 10:01 and 10:41 (UTC+1), the 40 whole minutes of this run, the Monitor read: the cards 480 times, short questions to the cards' driver 157 times, processes 2 times (11 files), engines 157 times, run records 40 times, and the server's own files 1,240 times. None failed. It was not paused.",
    );
    // A run that is known from its record alone has the same one.
    expect(inZone(() => 60, () => sentence(window(), recorded()))).toBe(words);
  });

  test("the zone, also where the clocks were changed meanwhile", () => {
    const between = (aheadAt) => inZone(aheadAt, () => sentence(window())).split(",")[0];
    expect(between(() => 0)).toBe("Between 3 Feb 10:01 and 10:41 (UTC)");
    expect(between(() => 330)).toBe("Between 3 Feb 10:01 and 10:41 (UTC+5:30)");
    expect(between(() => -180)).toBe("Between 3 Feb 10:01 and 10:41 (UTC−3)");
    expect(between((atMs) => (atMs < ms(10, 30) ? 120 : 60))).toBe("Between 3 Feb 10:01 (UTC+2) and 10:41 (UTC+1)");
  });

  test("over midnight the end has its day", () => {
    const own = run({ firstSeenS: at(23, 49, 30), endedAtS: at(0, 10, 30, 4) });
    const words = inZone(() => 0, () => sentence(window({ fromS: at(23, 50), toS: at(0, 10, 0, 4), sampledS: 1200 }), own, { toS: at(0, 30, 0, 4) }));
    expect(words).toStartWith("Between 3 Feb 23:50 and 4 Feb 00:10 (UTC), the 20 whole minutes of this run, ");
  });

  test("whole quarters of an hour, one minute, and a run that goes on", () => {
    const quarters = sentence(window({ fromS: at(10, 15), toS: at(11, 15), stepS: 900, sampledS: 3600 }), run({ firstSeenS: at(10, 5), endedAtS: at(11, 20) }), { toS: at(11, 30) });
    expect(quarters).toContain(", the 4 whole quarters of an hour of this run, the Monitor read: ");
    const minute = sentence(window({ toS: at(10, 2), sampledS: 60 }), run({ endedAtS: at(10, 2, 30) }));
    expect(minute).toContain(", the one whole minute of this run, the Monitor read: ");
    const going = run({ endedAtS: null, lastSeenS: at(10, 49, 55) });
    expect(sentence(window({ toS: at(10, 50), sampledS: 2940 }), going)).toContain(", the 49 whole minutes of this run so far, the Monitor read: ");
    // Later ones are over and not in the answer.
    expect(sentence(window(), going)).toContain(", the 40 whole minutes of this run until 10:41, the Monitor read: ");
  });

  describe("an answer that is older than the end of the run's time", () => {
    const going = run({ endedAtS: null, lastSeenS: at(10, 49, 55) });
    const early = (overrides = {}, asked = {}) => ({
      answer: window({ toS: at(10, 5), sampledS: 240, ...overrides }), asked: { id: "c:one", fromS: at(10, 0, 20), toS: at(10, 5, 43), over: false, ...asked },
    });
    const notes = (own, options) => notesOf(told(own, options).section);
    const LATER = "What the Monitor read after 10:05 is not known yet, nor whether it was paused after 10:05:43.";

    test("says until when it holds, in the counts and in the pauses, and since when nothing is known", () => {
      const [words, ...others] = notes(going, { ...early(), failed: true });
      expect(words).toContain(", the 4 whole minutes of this run until 10:05, the Monitor read: ");
      expect(words).toEndWith(" None failed. Up to 10:05:43 it was not paused.");
      expect(words).not.toContain("so far");
      expect(others).toEqual([LATER, "The newest counts could not be read. Trying again."]);
      // Nothing failed, and the next one has only not come.
      expect(notes(going, early()).slice(1)).toEqual([LATER]);
      // The same for a run that has ended since.
      expect(notes(run(), early())).toEqual([words, LATER]);
    });

    test("its pauses are told no further than it reaches", () => {
      const pausedAt = (overrides) => withoutHeld(notes(going, early({ pauses: [pause({ stoppedMs: ms(10, 3), endedMs: null, ...overrides })] }))[0]).split("None failed. ")[1];
      expect(pausedAt()).toBe("Up to 10:05:43 it read nothing of the cards for 2 min 43 s: paused by the host from 10:03:00 on.");
      expect(pausedAt({ stoppedMs: ms(9, 0) })).toBe("Up to 10:05:43 it was paused by the host all the time.");
      expect(pausedAt({ stoppedMs: null, askedMs: ms(10, 3) })).toBe("Up to 10:05:43 it was not paused: a pause that was asked for was not in force.");
      expect(pausedAt({ endedMs: ms(10, 30), endUnseen: true })).toBe(
        "Up to 10:05:43 it may have been paused for up to 2 min 43 s: a pause by the host began 10:03:00 and nobody saw its end (it was over by 10:30:00).",
      );
    });

    test("nor further than the server says that it tells them", () => {
      expect(notes(going, early({ pausesToS: at(10, 5, 30) }))[0]).toEndWith(" Up to 10:05:30 it was not paused.");
      expect(notes(going, early({ pausesToS: at(10, 5, 50) }))[0]).toEndWith(" Up to 10:05:43 it was not paused.");
      // Nobody says what it was asked for: as far as it counted.
      expect(notes(going, { ...early(), asked: null })[0]).toEndWith(" Up to 10:05:00 it was not paused.");
      expect(notes(going, early({ pausesToS: at(10, 0, 10) }))[0]).toEndWith(" Whether it was paused is not known.");
    });

    test("with the last whole minute of a run that has ended only the pauses are open", () => {
      const asked = { toS: at(10, 41, 10) };
      const all = { toS: at(10, 41), sampledS: 2400 };
      const [words, ...others] = notes(run(), early(all, asked));
      expect(words).toContain(", the 40 whole minutes of this run, the Monitor read: ");
      expect(words).toEndWith(" Up to 10:41:10 it was not paused.");
      expect(others).toEqual(["Whether it was paused after 10:41:10 is not known yet."]);
      // Without a count as well.
      const short = told(run({ endedAtS: at(10, 1, 40) }), early({ toS: at(10, 1), sampledS: 0 }, { toS: at(10, 1, 20) }));
      expect(notesOf(short.section)).toEqual(["Up to 3 Feb 10:01:20 it was not paused.", "Whether it was paused after 3 Feb 10:01:20 is not known yet."]);
    });

    test("one without any whole minute, while the next ones fail: the whole minutes that are missing are told", () => {
      const NOTHING = { fromS: at(10, 1), toS: at(10, 1), sampledS: 0 };
      const first = early(NOTHING, { toS: at(10, 0, 40) });
      const { section } = told(going, { ...first, failed: true }, { toS: at(10, 12) });
      expect(section.empty).toBe("No whole minute of this run is counted yet.");
      expect(notesOf(section)).toEqual([
        "Up to 3 Feb 10:00:40 it was not paused.",
        "What the Monitor read in the whole minutes of this run is not known yet, nor whether it was paused after 3 Feb 10:00:40.",
        "The newest counts could not be read. Trying again.",
      ]);
      // While none of them is over there is none to miss.
      expect(notesOf(told(going, first, { toS: at(10, 0, 50) }).section)).toEqual(["Up to 3 Feb 10:00:40 it was not paused."]);
    });

    test("one that has all of a run that has ended says nothing of what is missing while it is confirmed", () => {
      // It was asked for until later, while the run was taken to go on.
      const { ask, section } = told(run(), early({ toS: at(10, 41), sampledS: 2400 }, { toS: at(10, 41, 50) }));
      expect(ask).toMatchObject({ toS: at(10, 41, 40), over: true });
      expect(notesOf(section)).toHaveLength(1);
      expect(notesOf(section)[0]).toEndWith(" None failed. It was not paused.");
    });

    test("both sentences of a pause whose end nobody saw have its limit", () => {
      const pauses = [
        pause({ by: "switch", stoppedMs: ms(10, 2), endedMs: ms(10, 3) }),
        pause({ stoppedMs: ms(10, 4), endedMs: ms(10, 4, 30), endUnseen: true }),
      ];
      const said = (overrides) => notes(going, early({ pauses, ...overrides }))[0].split("None failed. ")[1];
      const SURE = "Up to 10:05:43 it read nothing of the cards for 1 min: paused on this page from 10:02:00 to 10:03:00.";
      const UNSEEN = "a pause by the host began 10:04:00 and nobody saw its end (it was over by 10:04:30).";
      expect(said()).toBe(`${SURE} Up to 10:05:43 it may have been paused for longer, up to 1 min 30 s in all: ${UNSEEN}`);
      expect(said({ pausesCut: true })).toStartWith(`${SURE} Up to 10:05:43 it may have been paused for longer, of the pauses that are kept, up to 1 min 30 s in all: ${UNSEEN} There may `);
    });

    test("one that counts more than the run is none of it", () => {
      const { ask, section } = told(run({ endedAtS: at(10, 4, 50) }), early());
      expect([ask.toS, section.empty, section.parts]).toEqual([at(10, 4, 50), "Loading", []]);
    });
  });

  describe("a run that is longer than what can be asked for", () => {
    const own = run({ firstSeenS: at(10, 50) - 40 * DAY_S, lastSeenS: at(10, 49, 55), endedAtS: null });
    const fromS = at(10, 50) - 30 * DAY_S;
    const [first, last] = [Math.ceil(fromS / 900) * 900, at(10, 45)];
    const answer = (overrides = {}) => window({ fromS: first, toS: last, stepS: 900, sampledS: last - first, ...overrides });
    // Days before the part that is asked for, and inside the run.
    const before = pause({ askedMs: (fromS - 5 * DAY_S) * 1000, stoppedMs: (fromS - 5 * DAY_S) * 1000, endedMs: (fromS - 4 * DAY_S) * 1000 });
    const said = (overrides, options = {}) => withoutHeld(notesOf(told(own, { answer: answer(overrides), ...options }).section)[0]).split("None failed. ")[1];

    test("its pauses are told of the part that was asked for, and of no more", () => {
      expect(said({ pauses: [before] })).toBe("In this part of the run it was not paused.");
      expect(said()).toBe("In this part of the run it was not paused.");
      // Neither does one from before that was never in force say anything of it.
      expect(said({ pauses: [{ ...before, stoppedMs: null }] })).toBe("In this part of the run it was not paused.");
      expect(said({ pauses: [{ ...before, endedMs: null }] })).toBe("In this part of the run it was paused by the host all the time.");
      expect(said({ pauses: [before, pause()] })).toBe("In this part of the run it read nothing of the cards for 12 min 3 s: paused by the host from 3 Feb 10:10:02 to 10:22:05.");
      const unseen = said({ pauses: [pause({ endUnseen: true })] });
      expect(unseen).toStartWith("In this part of the run it may have been paused for up to 12 min 3 s: ");
    });

    test("with an answer that is older as well, and without any count", () => {
      const asked = { id: "c:one", fromS, toS: at(10, 47), over: false };
      expect(said({}, { asked })).toMatch(/^In this part of the run, up to 3 Feb 10:47:00, it was not paused\.$/);
      const { section } = told(own, { answer: answer({ sampledS: 0 }) });
      expect(notesOf(section)[0]).toMatch(/^In the part of this run from \d+ Jan \d\d:\d\d:00 on it was not paused\.$/);
    });
  });

  test("example data is called the example's in the sentence itself, and nothing is said of a card reader", () => {
    const TURNS = " These are the turns of the example: nothing of this server is read.";
    const example = told(run(), { answer: window({ readerStarts: 1 }), example: true }).section;
    expect(notesOf(example)).toHaveLength(1);
    expect(notesOf(example)[0]).toEndWith(` It was not paused.${TURNS}`);
    expect(factsOf(example).map(({ id }) => id)).toEqual(ORDER);
    expect(notesOf(told(run(), { answer: window({ sampledS: 0 }), example: true }).section)).toEqual([`It was not paused.${TURNS}`]);
    expect(notesOf(told(run(), { answer: window() }).section)[0]).not.toContain("example");
  });

  test("a run whose end nobody saw: until it was found gone, with a pause that began after its last sight", () => {
    const own = run({ endedUnseen: true, endedAtS: at(10, 48, 10) });
    const pauses = [pause({ by: "switch", stoppedMs: ms(10, 42), endedMs: ms(10, 47, 30) })];
    const words = inZone(() => 0, () => sentence(window({ toS: at(10, 48), sampledS: 2820, pauses }), own));
    expect(words).toStartWith("Between 3 Feb 10:01 and 10:48 (UTC), the 47 whole minutes of this run until 10:48, when the run was found gone, the Monitor read: the cards ");
    expect(words).toEndWith(" It read nothing of the cards for 5 min 30 s: paused on this page from 10:42:00 to 10:47:30.");
  });

  test("a run of which nobody reads now whether it goes on: until now, with the pause that is the reason", () => {
    const unread = { unknown: [{ fromS: at(10, 42), toS: at(10, 50) }] };
    const pauses = [pause({ by: "switch", stoppedMs: ms(10, 42), endedMs: null })];
    const words = inZone(() => 0, () => sentence(window({ toS: at(10, 50), sampledS: 2940, pauses }), run({ endedAtS: null }), unread));
    expect(words).toStartWith("Between 3 Feb 10:01 and 10:50 (UTC), the 49 whole minutes of this run so far (last seen 10:41), the Monitor read: the cards ");
    expect(words).toEndWith(" It read nothing of the cards for 8 min: paused on this page from 10:42:00 on.");
  });

  test("an answer that lacks some of the run does not call it all of them", () => {
    const early = told(run(), { answer: window({ toS: at(10, 40), sampledS: 2340 }) });
    expect(notesOf(early.section)[0]).toContain(", the 39 whole minutes of this run until 10:40, the Monitor read: ");
    expect(notesOf(early.section)[1]).toBe("The end of this run is not counted yet.");
    expect(notesOf(told(run(), { answer: window() }).section)).toHaveLength(1);
    expect(sentence(window({ fromS: at(10, 11), sampledS: 1800 }))).toContain(", 30 whole minutes of this run, ");
  });

  test("how many failed, without the look at the pause file", () => {
    expect(sentence(window({}, { engines: { failures: 2 }, health: { failures: 1 }, "pause-file": { failures: 5 } }))).toContain(" times. 3 failed. It was");
    expect(sentence(window({}, { engines: { failures: null } }))).toContain(" How many failed is not known. ");
  });

  test("a count that is not known is said so, and a 0 is one that was counted", () => {
    const words = sentence(window({}, { engines: { times: null }, flows: { times: null }, records: { times: 0 }, processes: { times: 1, files: 1 } }));
    expect(words).toContain("engines (how often is not known), run records 0 times, and the server's own files (how often is not known).");
    expect(words).toContain("processes 1 time (1 file),");
    expect(sentence(window({}, { processes: { files: null } }))).toContain("processes 2 times (files not known),");
    expect(sentence(window({}, { processes: { times: 0, files: 0 } }))).toContain("processes 0 times, engines");
  });

  test("files and failures are told also where nothing was read", () => {
    const answer = window({}, { processes: { times: 0, files: 8, failures: 0, totalMs: 0, longestMs: 0 }, cards: { times: 0, failures: 3 } });
    expect(sentence(answer)).toContain("the cards 0 times, short questions");
    expect(sentence(answer)).toContain("processes 0 times (8 files), engines");
    const of = Object.fromEntries(factsOf(told(run(), { answer }).section).map((fact) => [fact.id, [fact.text, fact.detail]]));
    expect([of.processes, of.cards]).toEqual([["0 times", "8 files"], ["0 times", "3 failed"]]);
  });

  test("the facts above it, one per kind", () => {
    const facts = factsOf(told(run(), { answer: window({ readerStarts: 1 }, { records: { times: 0 }, engines: { failures: 2 }, groups: { times: null, failures: null } }) }).section);
    expect(facts.map(({ id }) => id)).toEqual([...ORDER, "starts"]);
    const of = Object.fromEntries(facts.map((fact) => [fact.id, fact]));
    expect(of.cards).toEqual({ id: "cards", label: "Busy share, memory, power and temperature of the cards", text: "480 times · 12 a minute", detail: "none failed, time taken not known" });
    expect([of.engines.text, of.engines.detail]).toEqual(["157 times · 3.9 a minute", "2 failed, 3.00 s, the longest 0.24 s"]);
    expect(of.processes.detail).toBe("11 files, none failed, 3.00 s, the longest 0.24 s");
    expect([of.records.text, of.records.detail]).toEqual(["0 times", ""]);
    expect([of.groups.text, of.groups.detail]).toEqual(["not known", ""]);
    expect(of["pause-file"].text).toBe("480 times · 12 a minute");
    expect(of.starts).toMatchObject({ label: "The card reader was started", text: "1 time" });
    const unknown = factsOf(told(run(), { answer: window({ readerStarts: null }) }).section).at(-1);
    expect(unknown.text).toBe("not known");
  });

  test("the slot file is one of the server's own files where it was counted, and a fact where the server tells it", () => {
    const own = window();
    const withSlot = (counts) => ({ ...own, reads: [...own.reads, { kind: "slot", of: "files", times: 160, failures: 0, totalMs: 160, longestMs: 2, files: null, ...counts }] });
    const factOf = (answer) => factsOf(told(run(), { answer }).section).find(({ id }) => id === "slot");
    expect(sentence(withSlot())).toContain(", run records 40 times, and the server's own files 1,400 times. None failed.");
    expect(sentence(withSlot({ failures: 3 }))).toContain(" times. 3 failed. ");
    expect(factOf(withSlot())).toMatchObject({ label: "The slot file: who has reserved the cards", text: "160 times · 4 a minute" });
    // From a time before the server read it, the others are told as they were.
    const before = withSlot({ times: null, failures: null, totalMs: null, longestMs: null });
    expect(sentence(before)).toBe(sentence(own));
    expect([factOf(before).text, factOf(own)]).toEqual(["not known", undefined]);
  });

  describe("where the host's helper was asked for its services", () => {
    const asking = (services, actions) => {
      const own = window();
      const helper = [["services", services], ["service-actions", actions]].map(([kind, counts]) => ({
        kind, of: "helper", times: 0, failures: 0, totalMs: 3000, longestMs: 240, files: null, ...counts,
      }));
      return { ...own, reads: [...own.reads, ...helper] };
    };
    const NOT_COUNTED = { times: null, failures: null, totalMs: null, longestMs: null };
    const idsOf = (answer) => factsOf(told(run(), { answer }).section).map(({ id }) => id);

    test("both kinds stand among the Monitor's own, in the sentence and in the facts", () => {
      const answer = asking({ times: 160 }, { times: 2 });
      expect(sentence(answer)).toContain(
        ", run records 40 times, the state of the services 160 times, looks and actions for a service 2 times, and the server's own files 1,240 times. None failed. It was not paused.",
      );
      expect(idsOf(answer)).toEqual([...ORDER, ...HELPER, "starts"]);
      expect(sentence(asking({ times: 160, failures: 2 }, { times: 2, failures: 1 }))).toContain(" times. 3 failed. ");
    });

    test("where none of them was counted nothing is said of them, as with an older server", () => {
      for (const counts of [{}, NOT_COUNTED]) {
        expect(sentence(asking(counts, counts))).toBe(sentence(window()));
        expect(idsOf(asking(counts, counts))).toEqual([...ORDER, "starts"]);
      }
    });

    test("one without a count is not known, and does not hide what is known of the others", () => {
      const answer = asking({ times: 160 }, NOT_COUNTED);
      expect(sentence(answer)).toContain(", the state of the services 160 times, and the server's own files 1,240 times. None failed. ");
      expect(factsOf(told(run(), { answer }).section).find(({ id }) => id === "service-actions").text).toBe("not known");
    });
  });

  describe("what the other parts of DeckTerm read meanwhile", () => {
    const OTHER_COUNTS = { toolbar: 24, "process-list": 9, "self-check": 4, "own-tmux": 120, operators: 0, "list-git": 3 };
    const counting = (overrides = {}, changed = {}) => {
      const own = window(overrides, changed);
      const others = OTHERS.map((kind) => ({ kind, of: "deckterm", times: OTHER_COUNTS[kind], failures: 0, totalMs: 3000, longestMs: 240, files: null, ...changed[kind] }));
      return { ...own, reads: [...own.reads, ...others] };
    };
    const TOLD =
      "Other parts of DeckTerm meanwhile: the toolbar's figures 24 times, the list of all processes 9 times, its check of itself 4 times, questions to its own terminal server 120 times, looks for operator sessions 0 times, and git for the list of terminals 3 times.";
    const NOT_KNOWN = Object.fromEntries(OTHERS.map((kind) => [kind, { times: null, failures: null, totalMs: null, longestMs: null }]));

    test("a second sentence behind the Monitor's, which stays as it is, and before the pauses", () => {
      const [first] = sentence(window()).split(" It was not paused.");
      expect(sentence(counting())).toBe(`${first} ${TOLD} None of these failed. The Monitor was not paused.`);
      // Their failures are none of the Monitor's, nor the other way round.
      const failed = sentence(counting({}, { engines: { failures: 3 }, toolbar: { failures: 1 }, "list-git": { failures: 2 } }));
      expect(failed).toContain(` times. 3 failed. ${TOLD} 3 of these failed: the toolbar's figures 1 time, git for the list of terminals 2 times. The Monitor was `);
    });

    test("the pauses are told of the Monitor by its name", () => {
      const end = (overrides) => withoutHeld(sentence(counting(overrides))).split(" None of these failed. ")[1];
      expect(end({ pauses: [pause()] })).toBe("The Monitor read nothing of the cards for 12 min 3 s: paused by the host from 10:10:02 to 10:22:05.");
      expect(end({ pausesToS: at(10, 30) })).toBe("Up to 10:30:00 the Monitor was not paused.");
      expect(end({ pausesCut: true })).toBe("Whether the Monitor was paused is not known: the list of pauses does not reach back to the beginning of this run.");
      expect(end({ pauses: undefined })).toBe("Whether the Monitor was paused is not known.");
    });

    test("time without a sample is told of all these counts", () => {
      expect(sentence(counting({ sampledS: 2220 }))).toEndWith(
        " None of these failed. For 3 min of these 40 minutes the Monitor has no samples, so these counts can be incomplete. The Monitor was not paused.",
      );
    });

    test("a count that is not known is said so", () => {
      const words = sentence(counting({}, { "own-tmux": { times: null, failures: null } }));
      expect(words).toContain(", questions to its own terminal server (how often is not known), looks for operator sessions 0 times, ");
      expect(words).toContain(" 3 times. How many of these failed is not known. The Monitor was not paused.");
    });

    test("a time in which nobody counted them: said in one sentence, with and without example data, and never that they were counted", () => {
      const UNCOUNTED = "What the other parts of DeckTerm read in this time is not known: for at least a part of it they were not counted.";
      // The look at the pause file was counted, so it is no turn of the example.
      const TURNS = "The Monitor's own counts are the turns of the example: it reads nothing of this server but whether the pause file is there.";
      const [first] = sentence(window()).split(" It was not paused.");
      const words = `${first} ${UNCOUNTED} The Monitor was not paused.`;
      expect(sentence(counting({}, NOT_KNOWN))).toBe(words);
      const example = told(run(), { answer: counting({}, NOT_KNOWN), example: true }).section;
      expect(notesOf(example)).toEqual([`${words} ${TURNS}`]);
      const others = factsOf(example).slice(-OTHERS.length);
      expect(others.map(({ id, text, detail }) => [id, text, detail])).toEqual(OTHERS.map((kind) => [kind, "not known", ""]));
      // Only the Monitor's counts are told, so only they can be incomplete.
      expect(sentence(counting({ sampledS: 2220 }, NOT_KNOWN))).toEndWith(` ${UNCOUNTED} For 3 min of these 40 minutes ${NO_SAMPLES} The Monitor was not paused.`);
      // Without any count the reason for that stands alone.
      expect(notesOf(told(run(), { answer: counting({ sampledS: 0 }, NOT_KNOWN), example: true }).section)).toEqual([`It was not paused. ${TURNS}`]);
      const { section } = told(run(), { answer: counting({ sampledS: 0 }, NOT_KNOWN) });
      expect([section.empty, notesOf(section)]).toEqual(["Not known: the Monitor has no samples for this time, so its counts are not told.", ["It was not paused."]]);
    });

    test("a fact for each of them, behind the Monitor's; an older server has none", () => {
      const facts = factsOf(told(run(), { answer: counting({}, { "own-tmux": { failures: 2 }, "list-git": { times: null } }) }).section);
      expect(facts.map(({ id }) => id)).toEqual([...ORDER, "starts", ...OTHERS]);
      const of = Object.fromEntries(facts.map((fact) => [fact.id, fact]));
      expect(of.toolbar).toEqual({ id: "toolbar", label: "Processor, memory and disk figures for the toolbar", text: "24 times · 0.6 a minute", detail: "none failed, 3.00 s, the longest 0.24 s" });
      expect(of["own-tmux"].detail).toBe("2 failed, 3.00 s, the longest 0.24 s");
      expect([of.operators.text, of.operators.detail, of["list-git"].text]).toEqual(["0 times", "", "not known"]);
      expect(factsOf(told(run(), { answer: window() }).section).map(({ id }) => id)).toEqual([...ORDER, "starts"]);
    });

    test("with example data they are real, and only the Monitor's are the example's", () => {
      const turns = (what) => `The Monitor's own counts are the turns of the example: it reads ${what}. The other parts of DeckTerm are counted as they are.`;
      const TURNS = turns("nothing of this server");
      const example = told(run(), { answer: counting({}, { "pause-file": { times: 0 } }), example: true }).section;
      expect(notesOf(example)[0]).toEndWith(` ${TOLD} None of these failed. The Monitor was not paused. ${TURNS}`);
      expect(factsOf(example).map(({ id }) => id)).toEqual([...ORDER, ...OTHERS]);
      // A look that was counted, and a pause by the file, say that there is one.
      const WITH_FILE = turns("nothing of this server but whether the pause file is there");
      for (const answer of [counting(), counting({ pauses: [pause()] }, { "pause-file": { times: null } })]) {
        expect(notesOf(told(run(), { answer, example: true }).section)[0]).toEndWith(` ${WITH_FILE}`);
      }
    });
  });

  describe("time without a sample", () => {
    test("how many of them", () => {
      expect(sentence(window({ sampledS: 2220 }))).toContain(` None failed. For 3 min of these 40 minutes ${NO_SAMPLES} It was not paused.`);
      expect(sentence(window({ toS: at(10, 2), sampledS: 20 }), run({ endedAtS: at(10, 2, 30) }))).toContain(` For 40 s of this minute ${NO_SAMPLES} `);
      expect(sentence(window({ toS: at(10, 3), sampledS: 20 }), run({ endedAtS: at(10, 3, 30) }))).toContain(` For 1 min 40 s of these 2 minutes ${NO_SAMPLES} `);
      expect(sentence(window({ toS: at(10, 4), sampledS: 90 }), run({ endedAtS: at(10, 4, 30) }))).toContain(` For 1 min 30 s of these 3 minutes ${NO_SAMPLES} `);
    });

    // What is said behind the failures of so many seconds without a sample.
    const missing = (seconds, options = {}) =>
      notesOf(told(run(), { answer: window({ sampledS: 2400 - seconds }), ...options }).section)[0].split(" None failed. ")[1];
    const said = (what) => `For ${what} ${NO_SAMPLES} It was not paused.`;

    test("a small share of a long run is told as well", () => {
      const hour = sentence(window({ toS: at(11, 1), sampledS: 3420 }), run({ endedAtS: at(11, 1, 10) }), { toS: at(11, 10) });
      expect(hour).toContain(` For 3 min of these 60 minutes ${NO_SAMPLES} `);
      expect(missing(60)).toBe(said("1 min of these 40 minutes"));
      expect(missing(59)).toBe(said("59 s of these 40 minutes"));
    });

    test("less than two samples are not told, and never as much as a minute", () => {
      expect([missing(9), missing(10)]).toEqual(["It was not paused.", said("10 s of these 40 minutes")]);
      expect([missing(39, { intervalMs: 20_000 }), missing(40, { intervalMs: 20_000 })]).toEqual(["It was not paused.", said("40 s of these 40 minutes")]);
      expect([missing(59, { intervalMs: 60_000 }), missing(60, { intervalMs: 60_000 })]).toEqual(["It was not paused.", said("1 min of these 40 minutes")]);
    });
  });

  describe("the pauses", () => {
    const all = (pauses, own = run(), overrides = {}, moment = {}) => sentence(window({ pauses, ...overrides }), own, moment).split(/None failed\. /)[1];
    const paused = (...args) => withoutHeld(all(...args));

    test("for how long, and by whom", () => {
      expect(paused([pause()])).toBe("It read nothing of the cards for 12 min 3 s: paused by the host from 10:10:02 to 10:22:05.");
      expect(paused([pause({ by: "switch", endedMs: ms(10, 10, 30) })])).toBe("It read nothing of the cards for 28 s: paused on this page from 10:10:02 to 10:10:30.");
    });

    test("behind one by the file, once, what it held back beside the cards and what went on", () => {
      const twice = [pause({ endedMs: ms(10, 11) }), pause({ stoppedMs: ms(10, 20), endedMs: ms(10, 21) })];
      expect(all(twice)).toBe(
        `It read nothing of the cards for 1 min 58 s: paused by the host from 10:10:02 to 10:11:00 and by the host from 10:20:00 to 10:21:00.${HELD}`,
      );
      // For all of the run, and where the list of pauses is cut.
      expect(all([pause({ stoppedMs: ms(9, 0), endedMs: null })])).toBe(`It was paused by the host for all of this run.${HELD}`);
      expect(all([pause()], run(), { pausesCut: true })).toEndWith(` to the beginning of this run.${HELD}`);
    });

    test("not behind one by the switch, one that lies outside, one not in force, or one whose end nobody saw", () => {
      for (const pauses of [
        [], [pause({ by: "switch" })], [pause({ stoppedMs: ms(9, 0), endedMs: ms(10, 0, 20) })], [pause({ stoppedMs: null, endedMs: null })], [pause({ endUnseen: true })],
        [pause({ by: "switch" }), pause({ endUnseen: true, endedMs: ms(10, 30) })],
      ]) {
        expect(all(pauses)).not.toContain("DeckTerm also read nothing");
      }
    });

    test("one in which nobody saw the file: by a failed check, never by the host", () => {
      const NEVER_SEEN = HELD.replace("the host paused", "the pause file could not be checked");
      const unchecked = (overrides = {}) => pause({ seen: false, ...overrides });
      const whole = { stoppedMs: ms(9, 0), endedMs: ms(11, 0) };
      expect(all([unchecked()])).toBe(`It read nothing of the cards for 12 min 3 s: paused by a failed check of the pause file from 10:10:02 to 10:22:05.${NEVER_SEEN}`);
      expect(all([unchecked(whole)])).toBe(`It was paused by a failed check of the pause file for all of this run.${NEVER_SEEN}`);
      expect(all([unchecked(whole), pause({ ...whole, by: "switch" })])).toBe(`It was paused by a failed check of the pause file and on this page for all of this run.${NEVER_SEEN}`);
      expect(all([unchecked({ endUnseen: true })])).toBe(
        "It may have been paused for up to 12 min 3 s: a pause by a failed check of the pause file began 10:10:02 and nobody saw its end (it was over by 10:22:05).",
      );
      // One that was seen among them: the host paused.
      expect(all([unchecked({ endedMs: ms(10, 11) }), pause({ stoppedMs: ms(10, 20), seen: true })])).toEndWith(
        `: paused by a failed check of the pause file from 10:10:02 to 10:11:00 and by the host from 10:20:00 to 10:22:05.${HELD}`,
      );
    });

    test("a time in which both held counts once", () => {
      expect(paused([pause(), pause({ by: "switch", stoppedMs: ms(10, 20), endedMs: ms(10, 30) })])).toBe(
        "It read nothing of the cards for 19 min 58 s: paused by the host from 10:10:02 to 10:22:05 and on this page from 10:20:00 to 10:30:00.",
      );
    });

    test("only the part inside the run counts, to its exact ends", () => {
      expect(paused([pause({ stoppedMs: ms(9, 0), endedMs: ms(10, 5, 20) })])).toBe("It read nothing of the cards for 5 min: paused by the host until 10:05:20.");
      expect(paused([pause({ stoppedMs: ms(10, 41, 10), endedMs: null })])).toBe("It read nothing of the cards for 30 s: paused by the host from 10:41:10 on.");
      // One that ended before the run, or began after it, touches it at most.
      expect(paused([pause({ stoppedMs: ms(9, 0), endedMs: ms(10, 0, 20) })])).toBe("It was not paused.");
    });

    test("for all of the run, by either or by both", () => {
      const all = { stoppedMs: ms(9, 0), endedMs: ms(11, 0) };
      expect(paused([pause(all)])).toBe("It was paused by the host for all of this run.");
      expect(paused([pause({ ...all, by: "switch", endedMs: null })])).toBe("It was paused on this page for all of this run.");
      expect(paused([pause(all), pause({ ...all, by: "switch" })])).toBe("It was paused by the host and on this page for all of this run.");
      expect(paused([pause(all), pause({ by: "switch" })])).toBe("It was paused by the host for all of this run.");
      const inTurn = [pause({ stoppedMs: ms(9, 0) }), pause({ by: "switch", stoppedMs: ms(10, 15), endedMs: null })];
      expect(paused(inTurn)).toBe("It was paused by the host and on this page for all of this run.");
      expect(paused([pause({ ...all, endedMs: null })], run({ endedAtS: null, lastSeenS: at(10, 49, 55) }))).toBe("It was paused by the host for all of this run so far.");
      expect(paused([pause(all)], run({ endedUnseen: true, endedAtS: at(10, 48) }), { toS: at(10, 48), sampledS: 2820 })).toBe(
        "It was paused by the host for all of this run until 10:48, when the run was found gone.",
      );
    });

    test("an end that nobody saw can have been earlier", () => {
      expect(paused([pause({ endUnseen: true })])).toBe(
        "It may have been paused for up to 12 min 3 s: a pause by the host began 10:10:02 and nobody saw its end (it was over by 10:22:05).",
      );
      expect(paused([pause({ stoppedMs: ms(9, 0), endedMs: ms(11, 0), endUnseen: true })])).toBe(
        "It may have been paused for up to 41 min 20 s: a pause by the host began 09:00:00 and nobody saw its end (it was over by 11:00:00).",
      );
    });

    test("one whose end nobody saw stands apart from those that are certain", () => {
      const unseen = pause({ stoppedMs: ms(10, 20), endedMs: ms(10, 30), endUnseen: true });
      expect(paused([pause({ by: "switch" }), unseen])).toBe(
        "It read nothing of the cards for 12 min 3 s: paused on this page from 10:10:02 to 10:22:05. It may have been paused for longer, up to 19 min 58 s in all: a pause by the host began 10:20:00 and nobody saw its end (it was over by 10:30:00).",
      );
      // Within a certain one it changes nothing.
      expect(paused([pause({ by: "switch", endedMs: ms(10, 30) }), unseen])).toBe("It read nothing of the cards for 19 min 58 s: paused on this page from 10:10:02 to 10:30:00.");
      expect(paused([pause({ by: "switch", stoppedMs: ms(9, 0), endedMs: null }), unseen])).toBe("It was paused on this page for all of this run.");
      // Nor is it known of one that was asked for whether it ever came into force.
      expect(paused([pause({ stoppedMs: null, endUnseen: true })])).toBe(
        "It may have been paused for up to 12 min 4 s: a pause by the host was asked for 10:10:01 and nobody saw whether it was in force (it was over by 10:22:05).",
      );
    });

    test("the lengths are added as they are, and only the sum is rounded", () => {
      const from = (stoppedMs, length) => pause({ stoppedMs, endedMs: stoppedMs + length });
      expect(paused([from(ms(10, 5, 0) + 999, 2)])).toStartWith("It read nothing of the cards for under 1 s: ");
      expect(paused([from(ms(10, 5, 0) + 50, 900), from(ms(10, 6, 0) + 50, 900)])).toStartWith("It read nothing of the cards for 2 s: ");
      expect(paused([from(ms(10, 5), 59_700)])).toStartWith("It read nothing of the cards for 1 min: ");
    });

    test("what it was at most is rounded up", () => {
      const most = (length) => paused([pause({ stoppedMs: ms(10, 5), endedMs: ms(10, 5) + length, endUnseen: true })]).split(": ")[0];
      expect(most(1400)).toBe("It may have been paused for up to 2 s");
      expect(most(1000)).toBe("It may have been paused for up to 1 s");
      expect(most(300)).toBe("It may have been paused for up to 1 s");
      expect(most(59_001)).toBe("It may have been paused for up to 1 min");
      const sure = pause({ by: "switch", stoppedMs: ms(10, 4), endedMs: ms(10, 4, 10) });
      expect(paused([sure, pause({ stoppedMs: ms(10, 5), endedMs: ms(10, 5) + 1400, endUnseen: true })])).toContain(" for longer, up to 12 s in all: ");
    });

    test("one that was asked for and not in force is no pause", () => {
      expect(paused([pause({ stoppedMs: null, endedMs: null })])).toBe("It was not paused: a pause that was asked for was not in force.");
    });

    test("where the list of them does not have all of the run, that is said", () => {
      const NOT_KNOWN = "Whether it was paused is not known: the list of pauses does not reach back to the beginning of this run.";
      expect(paused([], run(), { pausesCut: true })).toBe(NOT_KNOWN);
      // Neither one that was not in force nor one outside the run says anything of the rest.
      expect(paused([pause({ stoppedMs: null, endedMs: null })], run(), { pausesCut: true })).toBe(NOT_KNOWN);
      expect(paused([pause({ stoppedMs: ms(9, 0), endedMs: ms(10, 0, 20) })], run(), { pausesCut: true })).toBe(NOT_KNOWN);
      // What is the most of those that are kept is not the most of all.
      expect(paused([pause({ endUnseen: true })], run(), { pausesCut: true })).toStartWith("It may have been paused, of the pauses that are kept, for up to 12 min 3 s: ");
      expect(paused([pause()], run(), { pausesCut: true })).toEndWith(
        " to 10:22:05. There may have been more pauses: the list of them does not reach back to the beginning of this run.",
      );
    });

    test("of many the first five, and how many more", () => {
      const many = Array.from({ length: 7 }, (_, i) => pause({ stoppedMs: ms(10, 5 + i), endedMs: ms(10, 5 + i, 10) }));
      const words = paused(many);
      expect(words).toStartWith("It read nothing of the cards for 1 min 10 s: paused by the host from 10:05:00 to 10:05:10, by the host from ");
      expect(words).toEndWith(", by the host from 10:09:00 to 10:09:10 and 2 more times.");
    });
  });

  describe("no count at all: why, and the pauses all the same", () => {
    const why = (own, overrides, moment) => {
      const { section } = told(own, { answer: window(overrides) }, moment);
      return [section.empty, factsOf(section), notesOf(section)];
    };
    const nothing = { fromS: at(10, 1), toS: at(10, 1), sampledS: 0, readerStarts: null, reads: ORDER.map((kind) => ({ kind, of: "files", times: null, failures: null, totalMs: null, longestMs: null, files: null })) };

    test("without a sample no count is told, and it is not said that there is none", () => {
      expect(why(run(), { ...nothing, toS: at(10, 41), pausesCut: true })).toEqual([
        "Not known: the Monitor has no samples for this time, so its counts are not told.", [],
        ["Whether it was paused is not known: the list of pauses does not reach back to the beginning of this run."],
      ]);
      // The list can have all of a time in which nothing was counted.
      expect(why(run(), { ...nothing, toS: at(10, 41) })[2]).toEqual(["It was not paused."]);
      expect(why(run(), { ...nothing, toS: at(10, 41), pauses: [pause()] })[2]).toEqual([
        `It read nothing of the cards for 12 min 3 s: paused by the host from 3 Feb 10:10:02 to 10:22:05.${HELD}`,
      ]);
    });

    test("no whole minute lies inside", () => {
      const short = { firstSeenS: at(10, 0, 20), endedAtS: at(10, 1, 40) };
      expect(why(run(short), nothing)).toEqual(["This run is too short: no whole minute lies inside it.", [], ["It was not paused."]]);
      expect(why(run({ endedAtS: null, lastSeenS: at(10, 1, 30) }), nothing, { toS: at(10, 1, 40) })[0]).toBe("This run is too short so far: no whole minute lies inside it.");
      // Without any length there is nothing to ask for.
      const none = told(run({ endedUnseen: true, lastSeenS: at(10, 0, 20), endedAtS: at(10, 0, 20) }));
      expect([none.ask, none.section.empty]).toEqual([null, "This run is too short: no whole minute lies inside it."]);
    });

    test("no whole quarter of an hour, once the minutes are gone", () => {
      const own = run({ firstSeenS: at(10, 5), endedAtS: at(10, 25) });
      expect(why(own, { ...nothing, stepS: 900 })[0]).toBe("No whole quarter of an hour lies inside this run, and minutes are kept for 48 hours only.");
    });

    test("its whole minutes are not written yet", () => {
      const { ask, section } = told(run({ endedAtS: at(10, 2, 30) }), { answer: window(nothing) });
      expect(section.empty).toBe("No whole minute of this run is counted yet.");
      expect(ask).not.toBeNull();
    });

    test("a record without usable times: nothing to ask for", () => {
      for (const own of [recorded({ startedAtS: null }), recorded({ endedAtS: null }), recorded({ endedAtS: at(9, 0) })]) {
        const { ask, section } = told(own, { answer: window() });
        expect([ask, section.empty, section.parts]).toEqual([null, "Its record gives no usable times.", []]);
      }
    });
  });

  test("an older answer after a failure stays, and says that there is no newer one", () => {
    const own = run({ endedAtS: null, lastSeenS: at(10, 49, 55) });
    expect(notesOf(told(own, { answer: window(), failed: true }).section).slice(1)).toEqual(["The newest counts could not be read. Trying again."]);
    // Nothing newer is waited for.
    expect(notesOf(told(run(), { answer: window(), failed: true }).section)).toHaveLength(1);
  });
});

// The answers above are made by hand. These are the server's own, from its Monitor with the
// example provider, and they are handed on as they come.
describe("both sides together", () => {
  // Time moves only by advance().
  function ownClock(startMs) {
    let now = startMs;
    let nextId = 1;
    const timers = new Map();
    const add = (every) => (fn, delay) => {
      timers.set(nextId, { at: now + delay, every: every ? delay : null, fn });
      return nextId++;
    };
    const drop = (id) => void timers.delete(id);
    return {
      deps: { now: () => now, setTimer: add(false), clearTimer: drop, setRepeat: add(true), clearRepeat: drop },
      advance(length) {
        const end = now + length;
        for (;;) {
          const [next] = [...timers].filter(([, { at: due }]) => due <= end).sort((a, b) => a[1].at - b[1].at);
          if (!next) break;
          const [id, timer] = next;
          now = timer.at;
          if (timer.every === null) timers.delete(id);
          else timer.at += timer.every;
          timer.fn();
        }
        now = end;
      },
    };
  }

  test("what a person reads of the example, and then of a pause", async () => {
    const clock = ownClock(ms(10, 0));
    const failures = [];
    // The example asks none of the readers of the machine.
    const never = () => {
      throw new Error("this test reads no machine");
    };
    const monitor = createHostMonitor({
      mode: "synthetic", intervalMs: 5000, stateDir: "not-used", groups: "auto", health: "auto",
      createStore: (options) => createHostMonitorStore({ ...options, dir: null }),
      createCardReader: never, fetchEnginePage: never, readHost: never, createFlows: never, readVolumes: never,
      createGroups: never, createHealth: never, createRecords: never,
      logFailure: (_tag, message) => failures.push(message),
      ...clock.deps,
    });
    const rowsOf = (told) => told.sections.flatMap(({ rows }) => rows);
    const rowOf = (told, kind) => rowsOf(told).find(({ key }) => key === kind);
    // A run that is known from its record alone, so that it can lie in a pause: what the page
    // asks the server for, and what it says of the answer.
    const readsDuring = (startedAtS, endedAtS) => {
      const own = { id: "r:c:one", startedAtS, endedAtS, container: null };
      const times = recordedTimes(own, { rangeS: 3600, toS: endedAtS });
      const { ask } = runReads(own, times);
      return runReads(own, times, { asked: ask, answer: monitor.readsWindow(ask.fromS, ask.toS) });
    };

    await monitor.start();
    try {
      clock.advance(5 * 60_000);
      const now = monitor.reads();
      const place = readsDetail(now);
      expect(place.lines).toEqual([
        "Reading. Nothing is paused.",
        "Counted since the Monitor started, 3 Feb 10:00. Open pages do not change the Monitor's own counts; those of the other parts of DeckTerm follow the pages that are open.",
        "These are the turns of the example: the Monitor itself reads nothing of this server. The other parts of DeckTerm, below, are counted as they are.",
      ]);
      expect(place.sections.map(({ id }) => id)).toEqual(["driver", "engines", "files", "deckterm", "pauses", "not-counted"]);
      expect(rowsOf(place).map(({ key, times }) => [key, times.split(" ")[0]])).toEqual(
        ["cards", "card-list", "engines", "processes", "records", "slot", "server", "flows", "volumes", "groups", "health", "pause-file", ...OTHERS].map((kind) => [
          kind, String(now.reads.find((read) => read.kind === kind).times),
        ]),
      );
      // One at the start and one with every interval since.
      expect([rowOf(place, "cards").times, rowOf(place, "card-list").times, rowOf(place, "server").times]).toEqual([
        "61 · 12 a minute", "21 · 4.2 a minute", "61 · 12 a minute",
      ]);
      expect([rowOf(place, "cards").state, rowOf(place, "cards").failed, rowOf(place, "cards").last]).toEqual(["Reading", "0", "10:05:00"]);
      expect([rowOf(place, "pause-file").state, rowOf(place, "pause-file").often, rowOf(place, "pause-file").times]).toEqual(["No pause file is set", "not read", "0"]);

      // Nobody told this Monitor of a tmux server or of operators, and nothing else of DeckTerm runs here.
      expect(OTHERS.map((kind) => rowOf(place, kind).state)).toEqual([
        "Nothing read yet", "Nothing read yet", "Nothing read yet", "Not in this DeckTerm", "Not in this DeckTerm", "Nothing read yet",
      ]);
      expect(rowOf(place, "self-check").often).toStartWith("every 60 s; a request for its health starts one more only when none is under way and none of the last 5 s can answer · at most ");
      expect(notesOf(sectionOf(place, "deckterm"))).toEqual(["Alerts for operator sessions are off."]);

      const before = readsDuring(at(10, 0, 20), at(10, 4, 40));
      // The end is in the answer, so nothing is asked for again.
      expect([before.ask, before.section.empty, notesOf(before.section).length]).toEqual([null, "", 1]);
      expect(notesOf(before.section)[0]).toMatch(
        /^Between 3 Feb 10:01 and 10:04 \(UTC.*\), the 3 whole minutes of this run, the Monitor read: the cards 36 times, short questions to the cards' driver 12 times, processes \d+ times?( \(\d+ files?\))?, engines \d+ times?, run records 3 times, and the server's own files 105 times\. None failed\. Other parts of DeckTerm meanwhile: the toolbar's figures 0 times, .*, and git for the list of terminals 0 times\. None of these failed\. The Monitor was not paused\.$/,
      );

      await monitor.setQuiet(true);
      clock.advance(5 * 60_000);
      const paused = readsDetail(monitor.reads());
      expect(paused.lines[0]).toBe("Paused on this page since 10:05:00: nothing reads the cards.");
      expect([rowOf(paused, "cards").state, rowOf(paused, "cards").times]).toEqual(["Paused on this page", "61 · 6.1 a minute"]);
      expect([rowOf(paused, "server").state, rowOf(paused, "server").times]).toEqual(["Reading", "121 · 12 a minute"]);
      expect(notesOf(sectionOf(paused, "pauses"))).toEqual(["On this page: 3 Feb 10:05:00, still going on"]);

      const [words] = notesOf(readsDuring(at(10, 0, 20), at(10, 8, 40)).section);
      // The last sample of the cards came with the switch.
      expect(words).toContain(", the 7 whole minutes of this run, the Monitor read: the cards 49 times, ");
      expect(words).toContain(" None failed. Other parts of DeckTerm meanwhile: ");
      expect(words).toEndWith(" None of these failed. The Monitor read nothing of the cards for 3 min 40 s: paused on this page from 10:05:00 on.");
      expect(failures).toEqual([]);
    } finally {
      await monitor.stop();
    }
  });
});
