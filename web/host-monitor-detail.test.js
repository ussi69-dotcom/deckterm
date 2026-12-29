import { describe, expect, test } from "bun:test";
import { CARD_FIGURES, chartInput, legendFor, panelForSeries, RANGES, SERVICES_PLACE, tierFor } from "./host-monitor-data";
import { askDue, cardDetail, findRun, ignoresSpans, parseAddress, runCase, runDetail, writeAddress } from "./host-monitor-detail";
import { runReads } from "./host-monitor-reads";

const GIB = 1024 * 1024 * 1024;
const REF = "3f9a0c51d2e7";
const OTHER_REF = "0b1c2d3e4f5a";

// A quarter of an hour that ends at half past two, in the time zone of the test.
const at = (hour, minute, second = 0) => new Date(2026, 1, 3, hour, minute, second).getTime() / 1000;
const TO_S = at(14, 30);

const run = (overrides = {}) => ({
  id: "c:one",
  ref: REF,
  kind: "container",
  container: "7b1e5a90c3d2",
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
  lastSeenS: at(14, 23, 45),
  endedAtS: at(14, 24),
  endedUnseen: false,
  peakMemoryBytes: 41 * GIB,
  usage: null,
  steady: null,
  record: null,
  ...overrides,
});
const going = { lastSeenS: TO_S - 5, endedAtS: null };
const record = (overrides = {}) => ({
  label: "16-02",
  kind: "measured",
  final: true,
  valid: true,
  why: [],
  marks: [],
  axis: "batch-size",
  value: "16",
  reference: false,
  numbers: [{ name: "tokens_per_s", value: 1840 }],
  ...overrides,
});
// A run that no list of holders had.
const alone = (overrides = {}, told = {}) => ({
  id: "r:c:7b1e5a90c3d2",
  ref: REF,
  startedAtS: at(14, 18),
  endedAtS: at(14, 24),
  container: "7b1e5a90c3d2",
  record: record(told),
  ...overrides,
});
const READ = { readAtS: TO_S - 20, incomplete: false };
const answer = (runs, overrides = {}) => ({
  fromS: TO_S - 900, toS: TO_S, runs, truncated: false, unknown: [], records: READ, recorded: [], recordedTruncated: false, ...overrides,
});
const RANGE = { rangeS: 900, fromS: TO_S - 900, toS: TO_S, old: false };

const sectionOf = (detail, id) => detail.sections.find((section) => section.id === id);
const factsOf = (section) => Object.fromEntries(section.parts.flatMap(({ facts }) => facts.map(({ id, text }) => [id, text])));
const notesOf = (section) => section.parts.flatMap(({ notes }) => notes);

describe("addresses", () => {
  const place = (overrides = {}) => ({ tab: "overview", detail: null, rangeS: 21_600, mode: "summary", figure: "power", ...overrides });
  // What an address of the tab Cards means that names no card: every card in all four charts.
  const EACH = { mode: "cards", figure: "all" };

  test("without the parameter the Monitor is closed, whatever else is there", () => {
    for (const search of ["", "?", "?session=abc", `?run=${REF}&range=3600`, null, undefined]) expect(parseAddress(search)).toBeNull();
  });

  test("the detail of a run over a tab, in the range it was opened from", () => {
    const search = `?monitor=run&run=${REF}&from=runs&range=86400`;
    const read = place({ tab: "runs", detail: { kind: "run", ref: REF }, rangeS: 86_400 });
    expect(parseAddress(search)).toEqual(read);
    expect(writeAddress("", read)).toBe(search);
  });

  test("there and back, with what is usual left out", () => {
    const pairs = [
      ["?monitor=overview", place()],
      ["?monitor=events&from=overview", place({ detail: { kind: "events" } })],
      ["?monitor=events&from=runs&range=3600", place({ tab: "runs", detail: { kind: "events" }, rangeS: 3600 })],
      ["?monitor=runs&range=900", place({ tab: "runs", rangeS: 900 })],
      ["?monitor=overview&cards=0", place({ mode: 0 })],
      ["?monitor=runs&model=vLLM%20%C2%B7%20example-org%2Fexample-model", place({ tab: "runs", model: "vLLM · example-org/example-model" })],
      ["?monitor=overview&cards=1&time=1800000000-1800002100", place({ mode: 1, time: { fromS: 1_800_000_000, toS: 1_800_002_100 } })],
      ["?monitor=card&card=0&from=runs&model=%3Cb%3E%26x%3D1&time=0-60", place({ tab: "runs", detail: { kind: "card", index: 0 }, model: "<b>&x=1", time: { fromS: 0, toS: 60 } })],
      ["?monitor=overview&cards=each&figure=all", place(EACH)],
      ["?monitor=overview&figure=busy", place({ figure: "busy" })],
      ["?monitor=server&range=3600&cards=each", place({ tab: "server", rangeS: 3600, mode: "cards" })],
      ["?monitor=card&card=0&from=overview", place({ detail: { kind: "card", index: 0 } })],
      ["?monitor=card&card=11&from=server&cards=3&figure=temperature", place({ tab: "server", detail: { kind: "card", index: 11 }, mode: 3, figure: "temperature" })],
    ];
    for (const [search, read] of pairs) {
      expect(parseAddress(search)).toEqual(read);
      expect(writeAddress("", read)).toBe(search);
    }
    for (const { seconds } of RANGES) expect(parseAddress(writeAddress("", place({ rangeS: seconds }))).rangeS).toBe(seconds);
    for (const { id } of CARD_FIGURES) expect(parseAddress(writeAddress("", place({ figure: id }))).figure).toBe(id);
  });

  test("an address with a tab of before leads to where that is now, and is written in the new form", () => {
    const run = { detail: { kind: "run", ref: REF } };
    const service = { detail: { kind: "service", name: "chat-large" } };
    for (const [old, read, now] of [
      ["?monitor=measuring", place({ tab: "runs" }), "?monitor=runs"],
      ["?monitor=measuring&range=900&cards=2", place({ tab: "runs", rangeS: 900, mode: 2 }), "?monitor=runs&range=900&cards=2"],
      ["?monitor=cards", place(EACH), "?monitor=overview&cards=each&figure=all"],
      ["?monitor=cards&cards=1", place({ mode: 1, figure: "all" }), "?monitor=overview&cards=1&figure=all"],
      // The choice of before that is the usual one now.
      ["?monitor=cards&cards=summary", place({ figure: "all" }), "?monitor=overview&figure=all"],
      ["?monitor=server&cards=summary", place({ tab: "server" }), "?monitor=server"],
      ["?monitor=services&range=3600", place({ rangeS: 3600, part: SERVICES_PLACE }), "?monitor=overview&range=3600"],
      ["?monitor=events", place({ detail: { kind: "events" } }), "?monitor=events&from=overview"],
      [`?monitor=run&run=${REF}&from=measuring`, place({ ...run, tab: "runs" }), `?monitor=run&run=${REF}&from=runs`],
      [`?monitor=run&run=${REF}&from=events`, place(run), `?monitor=run&run=${REF}&from=overview`],
      ["?monitor=card&card=1&from=cards", place({ ...EACH, detail: { kind: "card", index: 1 } }), "?monitor=card&card=1&from=overview&cards=each&figure=all"],
      // Under a detail the tab is shown as it is, and closing it goes to no part of it.
      ["?monitor=service&service=chat-large&from=services", place(service), "?monitor=service&service=chat-large&from=overview"],
      ["?monitor=reads&from=measuring", place({ tab: "runs", detail: { kind: "reads" } }), "?monitor=reads&from=runs"],
    ]) {
      expect([old, parseAddress(old)]).toEqual([old, read]);
      expect([old, writeAddress(old, read)]).toEqual([old, now]);
      const { part, ...rest } = read;
      expect([old, parseAddress(now)]).toEqual([old, rest]);
    }
  });

  test("a value that is not in the table counts as left out", () => {
    for (const search of ["?monitor", "?monitor=", "?monitor=nothing", "?monitor=constructor", "?monitor=overview&range=901", "?monitor=overview&range=1e3", "?monitor=overview&cards=all", "?monitor=overview&cards=cards", "?monitor=overview&figure=", "?monitor=overview&figure=noise", "?monitor=overview&cards=-1", "?monitor=overview&cards=01", "?monitor=overview&model=", "?monitor=overview&model=a%0Ab", `?monitor=overview&model=${"a".repeat(201)}`, "?monitor=overview&time=100-130", "?monitor=overview&time=200-100", "?monitor=overview&time=now"]) {
      expect([search, parseAddress(search)]).toEqual([search, place()]);
    }
    // A detail of nothing is the tab under it.
    for (const ref of ["", "3f9a0c51d2e", `${REF}0`, "3f9a0c51d2eg", "3F9A0C51D2EG", "c:one@1800000000"]) {
      const search = `?monitor=run&run=${encodeURIComponent(ref)}&from=runs`;
      expect([ref, parseAddress(search)]).toEqual([ref, place({ tab: "runs" })]);
    }
    for (const card of ["", "x", "-1", "1.5", "12345"]) expect(parseAddress(`?monitor=card&card=${card}&from=server`)).toEqual(place({ tab: "server" }));
    // The other detail's own parameter does not help.
    expect(parseAddress(`?monitor=card&run=${REF}`).detail).toBeNull();
    expect(parseAddress(`?monitor=run&run=${REF}&from=run`).tab).toBe("overview");
  });

  test("what the Monitor reads is a detail with nothing beside its kind, over the tab it was opened from", () => {
    const pairs = [
      ["?monitor=reads&from=server", place({ tab: "server", detail: { kind: "reads" } })],
      ["?monitor=reads&from=runs&range=3600&cards=1", place({ tab: "runs", detail: { kind: "reads" }, rangeS: 3600, mode: 1 })],
    ];
    for (const [search, read] of pairs) {
      expect(parseAddress(search)).toEqual(read);
      expect(writeAddress("", read)).toBe(search);
    }
    expect(writeAddress("?session=abc&monitor=reads&from=server", null)).toBe("?session=abc");
    // What belongs to another detail is not taken along.
    expect(parseAddress(`?monitor=reads&run=${REF}&card=1`)).toEqual(place({ detail: { kind: "reads" } }));
    expect(writeAddress("", place({ detail: { kind: "reads", ref: REF, index: 1 } }))).toBe("?monitor=reads&from=overview");
    // It is no tab.
    expect(parseAddress("?monitor=card&card=1&from=reads").tab).toBe("overview");
  });

  test("a service has its name in the address, over the tab it was opened from", () => {
    const longest = `a${"-".repeat(39)}`;
    const pairs = [
      ["?monitor=service&service=chat-large&from=overview", place({ detail: { kind: "service", name: "chat-large" } })],
      ["?monitor=service&service=4&from=server&range=3600", place({ tab: "server", detail: { kind: "service", name: "4" }, rangeS: 3600 })],
      [`?monitor=service&service=${longest}&from=overview`, place({ detail: { kind: "service", name: longest } })],
    ];
    for (const [search, read] of pairs) {
      expect(parseAddress(search)).toEqual(read);
      expect(writeAddress("", read)).toBe(search);
    }
    // What belongs to another detail is not taken along, nor is the name left behind.
    expect(parseAddress(`?monitor=service&service=chat-large&run=${REF}&card=1&from=overview`)).toEqual(pairs[0][1]);
    expect(writeAddress("?session=abc&monitor=service&service=chat-large&from=overview", place({ tab: "server" }))).toBe("?session=abc&monitor=server");
    expect(writeAddress("?session=abc&monitor=service&service=chat-large&from=overview", null)).toBe("?session=abc");
    // It is no tab.
    expect(parseAddress("?monitor=card&card=1&from=service").tab).toBe("overview");
  });

  test("a name that no service can have counts as left out, and is never written", () => {
    const tab = place({ tab: "server" });
    for (const name of ["", "-chat", "Chat-Large", "chat_large", "chat large", "chat/large", "chat.large", "a".repeat(41), "chat-large\n"]) {
      expect([name, parseAddress(`?monitor=service&service=${encodeURIComponent(name)}&from=server`)]).toEqual([name, tab]);
      expect([name, writeAddress("", place({ tab: "server", detail: { kind: "service", name } }))]).toEqual([name, "?monitor=server"]);
    }
    expect(parseAddress("?monitor=service&from=server")).toEqual(tab);
    for (const name of [null, undefined, 4, ["chat-large"]]) expect(writeAddress("", place({ detail: { kind: "service", name } }))).toBe("?monitor=overview");
  });

  test("a reference in capital digits is the same one, and is written in small ones", () => {
    for (const ref of ["3F9A0C51D2E7", "3f9A0c51D2e7"]) {
      const read = parseAddress(`?monitor=run&run=${ref}&from=runs`);
      expect(read).toEqual(place({ tab: "runs", detail: { kind: "run", ref: REF } }));
      expect(writeAddress("", read)).toBe(`?monitor=run&run=${REF}&from=runs`);
      expect(writeAddress("", place({ detail: { kind: "run", ref } }))).toBe(`?monitor=run&run=${REF}&from=overview`);
    }
  });

  test("every other parameter stays as it is written, in its order", () => {
    const search = "?session=a%20b&monitor=cards&flag&q=x+y&cards=1&%3Fz=1&q=2";
    expect(writeAddress(search, place({ tab: "runs" }))).toBe("?session=a%20b&flag&q=x+y&%3Fz=1&q=2&monitor=runs");
    expect(writeAddress(search, null)).toBe("?session=a%20b&flag&q=x+y&%3Fz=1&q=2");
    expect(writeAddress(`?monitor=run&run=${REF}&from=events&range=3600&card=1&cards=2&figure=all`, null)).toBe("");
    expect([writeAddress("", null), writeAddress("?", null), writeAddress(null, null)]).toEqual(["", "", ""]);
    expect(writeAddress("?session=abc&monitor=runs&model=a&time=0-60", null)).toBe("?session=abc");
    // Nor is a value written that would not be read.
    expect(writeAddress("", place({ model: "a\nb", time: { fromS: 0, toS: 1 } }))).toBe("?monitor=overview");
    // Also one that is written in another way.
    expect(writeAddress("?a=1&%6Donitor=cards", null)).toBe("?a=1");
  });

  test("nothing of a run but its reference is ever written", () => {
    const seen = run({ id: "c:7b1e5a90c3d2aa" });
    for (const ref of [seen.id, `${seen.id}@${seen.firstSeenS}`, null, undefined, "", { id: seen.id }]) {
      expect(writeAddress("", place({ tab: "runs", detail: { ...seen, kind: "run", ref } }))).toBe("?monitor=runs");
    }
    const search = writeAddress("", place({ detail: { ...seen, kind: "run" } }));
    expect(search).toBe(`?monitor=run&run=${REF}&from=overview`);
    expect(search).not.toContain("7b1e5a90c3d2");
  });

  test("a place that only names its tab is enough, and what is none is not written", () => {
    expect(writeAddress("", { tab: "server" })).toBe("?monitor=server");
    expect(writeAddress("", { tab: "x&y=1", detail: { kind: "card", index: -1 }, rangeS: 7, mode: "a=b" })).toBe("?monitor=overview");
  });
});

describe("the three ways in which a run is known", () => {
  test("the first line of each", () => {
    const told = answer([]);
    expect(runCase(run({ record: record() }), told)).toEqual({ id: "both", line: "Seen by the Monitor, with a record of its own", why: "" });
    expect(runCase(alone(), told)).toEqual({ id: "recorded", line: "From the record only: no run the Monitor recorded belongs to it", why: "" });
    expect(runCase(run(), told)).toMatchObject({ id: "seen", line: "Seen by the Monitor; no record is known now" });
  });

  test("why no record is known: none is read, none names the container, or it has no container", () => {
    const why = (overrides, told) => runCase(run(overrides), answer([], told)).why;
    const process = { kind: "process", container: null };
    const NONE = "This server reads no run records.";
    expect([why({}, { records: null }), why({}, { records: undefined }), why(process, { records: null })]).toEqual([NONE, NONE, NONE]);
    expect(why({})).toBe("No record that is known now names this run's container.");
    expect(why(process)).toBe("A record is matched by its container, and this run is a process outside one.");
  });

  test("records that could not all be read are said where one of them could be this run's", () => {
    const told = answer([], { records: { ...READ, incomplete: true } });
    expect(runCase(run(), told).why).toBe(
      "No record that is known now names this run's container. Not every run record could be read or kept: a run may lack its own here.",
    );
    expect(runCase(run({ kind: "process", container: null }), told).why).not.toContain("could be read");
    expect(runCase(run({ record: record() }), told).why).toBe("");
  });

  test("a record without a container may be of a run that was seen", () => {
    expect(runCase(alone({ container: null }), answer([])).why).toBe("Its record names no container, so the same run may also be listed as seen.");
  });
});

describe("which run an address means", () => {
  const detail = (options) => runDetail(REF, { range: RANGE, ...options });

  test("one of the answer for the range, seen or known from its record alone", () => {
    expect(findRun(answer([run({ ref: OTHER_REF }), run()]), REF)).toMatchObject({ run: { ref: REF }, count: 1 });
    expect(findRun(answer([], { recorded: [alone()] }), REF)).toMatchObject({ run: { id: "r:c:7b1e5a90c3d2" }, count: 1 });
    expect(findRun(answer([run(), run({ id: "c:two" })]), REF).count).toBe(2);
    for (const nothing of [[null, REF], [answer([]), REF], [answer([run({ ref: undefined })]), undefined]]) expect(findRun(...nothing)).toEqual({ run: null, count: 0 });
  });

  test("its key is the one it has in the lists", () => {
    expect(detail({ runs: answer([run()]) })).toMatchObject({ state: "shown", text: "", note: "", key: `c:one@${at(14, 18)}` });
    expect(detail({ runs: answer([], { recorded: [alone()] }) }).key).toBe("r:c:7b1e5a90c3d2");
  });

  test("a run outside the range is shown from the answer for it alone", () => {
    const one = answer([run({ firstSeenS: at(9, 0), lastSeenS: at(9, 29), endedAtS: at(9, 30) })], { fromS: at(9, 0), unique: true });
    const told = detail({ runs: answer([]), one });
    expect([told.state, told.note]).toEqual(["shown", ""]);
    // Its own answer is five and a half hours long.
    expect(factsOf({ parts: [{ facts: told.head.facts }] })).toMatchObject({ began: "09:00", ended: "09:30", length: "30 min" });
    expect(sectionOf(told, "against").empty).toBe("Not compared: it is not among the runs of the last 15 min.");
  });

  test("two runs with one reference: the one the server answers, and that there is another", () => {
    const [older, newer] = [run({ id: "c:older", firstSeenS: at(14, 16) }), run({ id: "c:newer" })];
    const one = answer([newer], { unique: false });
    const told = detail({ runs: answer([older, newer]), one });
    expect([told.key, told.note]).toEqual([`c:newer@${at(14, 18)}`, "Another run has the same address; this is the newer one."]);
    // Also when the range has only the older one.
    expect(detail({ runs: answer([older]), one }).key).toBe(`c:newer@${at(14, 18)}`);
    expect(detail({ runs: answer([older, newer]) }).state).toBe("loading");
  });

  test("not kept, not readable and not answered yet are three things", () => {
    const NONE = { ref: null, note: "", key: null, case: null, head: null, sections: [] };
    const kept = answer([], { unique: true });
    expect(detail({ runs: answer([]), one: kept })).toEqual({
      state: "not-kept", text: "No run with this address is kept here. Runs are kept for up to 30 days after their end.", ...NONE,
    });
    expect(detail({ runs: answer([]), failed: true })).toEqual({ state: "failed", text: "This run could not be read. Trying again.", ...NONE });
    expect(detail({ runs: answer([]) })).toEqual({ state: "loading", text: "Loading", ...NONE });
    expect(detail({}).state).toBe("loading");
    // A run that is there is shown, whatever the last request came to.
    expect(detail({ runs: answer([run()]), failed: true }).state).toBe("shown");
    expect(runDetail("c:one", { runs: answer([run()]) }).state).toBe("not-kept");
  });

  test("not found while not every record could be read: that is said instead", () => {
    const told = (records) => detail({ runs: answer([]), one: answer([], { records, unique: true }) });
    const { state, text } = told({ ...READ, incomplete: true });
    expect([state, text]).toEqual(["not-kept", "No run with this address was found; not every run record could be read."]);
    for (const records of [READ, null, undefined]) expect(told(records).text).toStartWith("No run with this address is kept here.");
  });

  test("the reference of a record is answered with the run that was seen, whose own one belongs into the address", () => {
    const one = answer([run({ ref: OTHER_REF, record: record() })], { unique: true });
    const told = detail({ runs: answer([]), one });
    expect([told.state, told.ref, told.key, told.case.id]).toEqual(["shown", OTHER_REF, `c:one@${at(14, 18)}`, "both"]);
    // With that one in the address it is the same run, from either answer.
    expect(runDetail(told.ref, { runs: answer([]), range: RANGE, one })).toEqual(told);
    expect(runDetail(told.ref, { runs: one, range: RANGE })).toMatchObject({ state: "shown", ref: OTHER_REF, key: told.key });
    expect(detail({ runs: answer([run()]) }).ref).toBe(REF);
  });
});

describe("the detail of a run", () => {
  const detail = (own, { runs = answer([own]), ...options } = {}) => runDetail(REF, { runs, range: RANGE, ...options });
  const only = (own) => runDetail(REF, { runs: answer([], { recorded: [own] }), range: RANGE });

  test("six sections in their order, in every case", () => {
    const headings = [
      ["result", "Result"], ["valid", "Valid or not, and why"], ["varied", "What was varied"],
      ["against", "Against the reference"], ["cards", "Its cards"], ["time", "Over its time"],
    ];
    for (const told of [detail(run()), detail(run({ record: record() })), detail(run(going)), only(alone())]) {
      expect(told.sections.map(({ id, heading }) => [id, heading])).toEqual(headings);
      // A section says something, or in one line why not.
      for (const { id, empty, parts } of told.sections) expect([id, empty === ""]).toEqual([id, parts.length > 0]);
    }
  });

  describe("what the Monitor read meanwhile", () => {
    const meanwhile = { id: "reads", heading: "What the Monitor read meanwhile", empty: "Loading", parts: [], rows: [], link: null };
    const idsOf = ({ sections }) => sections.map(({ id }) => id);

    test("is the last section, and nothing else changes by it", () => {
      const [without, told] = [detail(run()), detail(run(), { reads: meanwhile })];
      expect(told.sections).toEqual([...without.sections, meanwhile]);
      expect({ ...told, sections: [] }).toEqual({ ...without, sections: [] });
      for (const reads of [null, undefined, () => null]) expect(idsOf(detail(run(), { reads }))).toEqual(idsOf(without));
    });

    test("can be worked out for the very run that is shown, with its times", () => {
      const asked = [];
      const reads = (...given) => {
        asked.push(given);
        return meanwhile;
      };
      const seen = run(going);
      expect(idsOf(detail(seen, { reads })).at(-1)).toBe("reads");
      const recorded = runDetail(REF, { runs: answer([], { recorded: [alone()] }), range: RANGE, reads });
      expect(idsOf(recorded).at(-1)).toBe("reads");
      expect(asked.map(([own]) => own)).toEqual([seen, alone()]);
      expect(asked[0][1]).toMatchObject({ state: "running", toS: TO_S });
      expect(asked[1][1]).toMatchObject({ both: true, startS: at(14, 18), endS: at(14, 24) });
      // Without a run there is nothing to work out.
      expect(runDetail(REF, { runs: answer([]), range: RANGE, reads }).sections).toEqual([]);
      expect(asked).toHaveLength(2);
    });

    test("fits the section of the rules for the reads", () => {
      let ask = null;
      const told = detail(run(), {
        reads: (own, times) => {
          const found = runReads(own, times);
          ask = found.ask;
          return found.section;
        },
      });
      expect(told.sections.at(-1)).toMatchObject({ id: "reads", heading: "What the Monitor read meanwhile", empty: "Loading" });
      expect(ask).toMatchObject({ fromS: at(14, 18), toS: at(14, 24) });
    });
  });

  test("on top what it is, on which cards and from when to when", () => {
    const { head } = detail(run({ cards: [0, 2], record: record(), startedAtS: at(14, 10) }));
    expect(head.title).toBe("16-02 · vLLM · example-org/example-model-70b");
    expect(head.facts).toEqual([
      { id: "label", label: "Label", text: "16-02", detail: "" },
      { id: "engine", label: "Engine", text: "vLLM", detail: "" },
      { id: "model", label: "Model", text: "example-org/example-model-70b", detail: "" },
      { id: "cards", label: "Cards", text: "GPU 0, GPU 2", detail: "" },
      { id: "account", label: "Account", text: "root", detail: "" },
      { id: "began", label: "Began", text: "14:10:00", detail: "first seen 14:18:00" },
      { id: "ended", label: "Ended", text: "14:24:00", detail: "" },
      { id: "length", label: "Length", text: "14 min", detail: "" },
    ]);
    expect(head.cards.map(({ index }) => index)).toEqual([0, 2]);
  });

  test("what is not known of it is said, and never 0", () => {
    const facts = (told) => factsOf({ parts: [{ facts: told.head.facts }] });
    expect(facts(detail(run({ engine: null, model: null, account: null })))).toMatchObject({
      label: "not known", engine: "not known", model: "not known", account: "not known",
    });
    // Only a record that is there can have given none.
    expect(facts(detail(run({ record: record({ label: null }) }))).label).toBe("none given");
    const { head } = only(alone({ endedAtS: null }));
    expect([head.title, head.cards]).toEqual(["16-02", []]);
    expect(facts({ head })).toEqual({
      label: "16-02", engine: "not known", model: "not known", cards: "not known", account: "not known", began: "14:18:00", ended: "not known", length: "not known",
    });
  });

  test("an end that is not there, or that nobody saw", () => {
    const ended = (own, options) => factsOf({ parts: [{ facts: detail(own, options).head.facts }] }).ended;
    expect(ended(run(going))).toBe("not over yet");
    expect(ended(run({ endedUnseen: true }))).toBe("after 14:23:45");
    const own = run({ ...going, lastSeenS: at(14, 25) });
    expect(ended(own, { runs: answer([own], { unknown: [{ fromS: at(14, 25), toS: TO_S }] }) })).toBe("not known, last seen 14:25:00");
  });

  describe("its result", () => {
    const steady = (overrides = {}) => ({
      fromS: at(14, 19), toS: at(14, 23), utilPercent: 90, powerW: 1000, hottestC: 70, coveredS: 240, tokensOutPerS: 1840, tokensCoveredS: 240, shared: false, ...overrides,
    });
    const result = (own, options) => sectionOf(detail(own, options), "result");

    test("the harness's own figures first, then those of the steady part", () => {
      const { parts, empty } = result(run({ record: record(), steady: steady() }));
      expect(empty).toBe("");
      expect(parts.map(({ heading, facts }) => [heading, facts.map(({ label, text }) => [label, text])])).toEqual([
        ["From its own record", [["tokens per s", "1,840"]]],
        [
          "Steady part, the longest stretch at working power",
          [["Tokens per second", "1,840/s"], ["Average power", "1,000 W"], ["Busy", "90%"], ["Hottest", "70 °C"], ["Time", "4 of 6 min, 14:19 to 14:23"]],
        ],
      ]);
    });

    test("a figure of it that is not known is not 0", () => {
      expect(factsOf(result(run({ steady: steady({ tokensOutPerS: null, tokensCoveredS: null }) })))).toMatchObject({ tokens: "not known", power: "1,000 W" });
    });

    test("without a steady part: none, not over yet, or no end seen", () => {
      expect(result(run()).empty).toBe("No steady part is known of this run: a longest stretch at working power.");
      expect(result(run(going)).empty).toBe("Not over yet");
      const unread = answer([run(going)], { unknown: [{ fromS: at(14, 25), toS: TO_S }] });
      expect(result(run(going), { runs: unread }).empty).toBe("No end seen yet");
      // Beside figures of its record it is a remark.
      const both = result(run({ ...going, record: record() }));
      expect([both.empty, factsOf(both), notesOf(both)]).toEqual(["", { tokens_per_s: "1,840" }, ["Not over yet"]]);
    });

    test("known from its record alone", () => {
      const NONE = "The Monitor has no figures of its own for this run.";
      expect(notesOf(sectionOf(only(alone()), "result"))).toEqual([NONE]);
      expect(sectionOf(only(alone({}, { numbers: [] })), "result").empty).toBe(NONE);
    });
  });

  describe("whether it is valid", () => {
    const notes = (own, options) => notesOf(sectionOf(detail(own, options), "valid"));

    test("by its record, with the record's marks", () => {
      expect(notes(run({ record: record() }))).toEqual(["It counts by its record."]);
      expect(notes(run({ record: record({ marks: ["short queue", "one repeated"] }) }))).toEqual(["It counts by its record.", "Marked: short queue, one repeated."]);
    });

    test("every reason not to count, and what the record says besides", () => {
      const first = (own) => notes(run({ record: record(own) }));
      expect(first({ final: false, valid: null })).toEqual([
        "Not counted: its record is not finished.", 'Its record also says: kind "measured"; not said whether valid.',
      ]);
      expect(first({ kind: "warm-up", valid: false, why: ["too short"] })).toEqual([
        'Not counted: its record says "warm-up".', "Its record also says: not valid: too short.",
      ]);
      expect(first({ kind: null, valid: false, why: ["two requests failed", "too short"] })).toEqual([
        "Not counted: its record says not valid: two requests failed, too short.",
      ]);
      expect(first({ kind: null, valid: null })).toEqual(["Not counted: its record does not say that it is valid."]);
    });

    test("without a record nothing says so, and why there is none", () => {
      expect(notes(run())).toEqual(["Nothing says whether this run is valid.", "No record that is known now names this run's container."]);
    });

    test("a beginning and an end that nobody saw, or that the record does not give", () => {
      const BEGAN = "Nobody saw its beginning: it was already going when the Monitor first saw it.";
      expect(notes(run({ record: record(), beganUnseen: true, endedUnseen: true })).slice(1)).toEqual([BEGAN, "Nobody saw its end: it ended while nothing was read."]);
      const own = run({ ...going, record: record() });
      expect(notes(own).slice(1)).toEqual([]);
      const unread = answer([own], { unknown: [{ fromS: at(14, 25), toS: TO_S }] });
      expect(notes(own, { runs: unread }).slice(1)).toEqual(["No end seen yet: nothing was read since its last sight."]);
      const given = (times) => notesOf(sectionOf(only(alone(times)), "valid")).slice(1);
      expect(given({})).toEqual([]);
      expect(given({ endedAtS: null })).toEqual(["Its record gives no usable end."]);
      expect(given({ startedAtS: null })).toEqual(["Its record gives no usable start."]);
      expect(given({ startedAtS: null, endedAtS: null })).toEqual(["Its record gives no usable times."]);
    });
  });

  describe("what was varied", () => {
    const varied = (own) => sectionOf(detail(run(own)), "varied");
    const settings = [{ name: "max-num-seqs", value: "128" }, { name: "port", value: "8000" }];

    test("the axis, its value there and whether it is the reference, then the settings", () => {
      const { parts } = varied({ record: record({ reference: true }), settings });
      expect(parts.map(({ heading, facts, notes }) => [heading, facts.map(({ label, text }) => [label, text]), notes])).toEqual([
        ["", [["Varied", "batch-size"], ["Its value", "16"]], ["By its record this run is the reference there."]],
        ["Started with", [["max-num-seqs", "128"], ["port", "8000"]], []],
      ]);
      const other = varied({ record: record({ value: null }) });
      expect([factsOf(other).value, notesOf(other)]).toEqual(["not known", ["By its record this run is not the reference there.", "No start settings are known."]]);
    });

    test("nothing varied, or nobody says so", () => {
      expect(notesOf(varied({ settings }))).toEqual(["No record is known, so nothing says what was varied."]);
      expect(notesOf(varied({ settings, record: record({ axis: null, value: null }) }))).toEqual(["Its record names nothing that was varied."]);
      expect(varied({}).empty).toBe("No record is known, so nothing says what was varied. No start settings are known.");
    });
  });

  describe("against the reference", () => {
    const HOURS = { rangeS: 6 * 3600, fromS: at(8, 30), toS: TO_S, old: false };
    // The i-th run: thirteen minutes on two cards, from nine o'clock on every twenty.
    const trial = (i, powerW, overrides = {}) => {
      const firstSeenS = at(9, i * 20);
      return run({
        id: `c:${i}`, ref: String(i).padStart(12, "0"), cards: [0, 1], settings: [{ name: "max-num-seqs", value: "128" }],
        firstSeenS, lastSeenS: firstSeenS + 775, endedAtS: firstSeenS + 780,
        steady: {
          fromS: firstSeenS + 180, toS: firstSeenS + 720, utilPercent: 90, powerW, hottestC: 70, coveredS: 540, tokensOutPerS: null, tokensCoveredS: null, shared: false,
        },
        ...overrides,
      });
    };
    const more = { settings: [{ name: "max-num-seqs", value: "256" }] };
    const three = [trial(0, 1000), trial(1, 1010), trial(2, 1020)];
    const against = (i, runs, { recorded = [], truncated = false, recordedTruncated = false, ...options } = {}) => {
      const told = answer(runs, { fromS: HOURS.fromS, recorded, truncated, recordedTruncated });
      return sectionOf(runDetail(String(i).padStart(12, "0"), { runs: told, range: HOURS, ...options }), "against");
    };

    test("its value, the reference by name, the middle and the range of its runs, and where it lies", () => {
      const section = against(3, [...three, trial(3, 1050, more)]);
      expect(section.parts[0].facts.map(({ label, text }) => [label, text])).toEqual([
        ["Figure", "Average power"], ["This run", "1,050 W"], ["Reference", "vLLM · 2 cards · max-num-seqs 128"],
        ["Its runs that count", "3"], ["Their median", "1,010 W"], ["Their range", "1,000 to 1,020 W"],
      ]);
      expect(notesOf(section)).toEqual(["Among the runs of the last 6 h: +4.0 % from the median of the reference, above every run of the reference."]);
    });

    test("below, within, and a run of the reference itself", () => {
      expect(notesOf(against(3, [...three, trial(3, 900, more)]))[0]).toEndWith("−10.9 % from the median of the reference, below every run of the reference.");
      expect(notesOf(against(3, [...three, trial(3, 1015, more)]))[0]).toEndWith("+0.5 % from the median of the reference, within the range of the reference's runs.");
      const own = against(0, three);
      expect(own.parts[0].facts[2].detail).toBe("this run is one of its own");
      expect(notesOf(own)[0]).toContain("−1.0 % from the median");
    });

    test("the figure and the reference that are chosen under Runs", () => {
      const runs = [...three, trial(3, 1050, more)];
      expect(factsOf(against(3, runs, { figure: "busy" }))).toMatchObject({ figure: "Busy", value: "90%", middle: "90%" });
      const first = against(0, [trial(0, 1000), trial(1, 1050, more)]);
      expect(factsOf(first)).toMatchObject({ count: "1", range: "one run" });
    });

    test("a run that does not count says why, and is not placed", () => {
      const short = trial(3, 1050, more);
      short.steady.coveredS = 300;
      const section = against(3, [...three, short]);
      expect([factsOf(section).value, notesOf(section)]).toEqual(["1,050 W", ["Not compared: read for 5 of 9 min."]]);
      expect(notesOf(against(3, [...three, trial(3, null, more)]))).toEqual(["Not compared: figure not known."]);
      expect(notesOf(against(3, [trial(0, null), trial(3, 1050, more)]))).toEqual(["Not compared: no run of the reference counts."]);
    });

    test("a run that is in no group says why", () => {
      expect(against(3, [...three, trial(3, 1050, { engine: null })]).empty).toBe("Not compared: its engine or model is not known.");
      expect(against(3, [...three, trial(3, null, { ...more, endedAtS: null, steady: null })]).empty).toBe("Not compared: still running.");
      // Also where there is nothing to compare at all.
      expect(against(3, [trial(3, null, { endedAtS: null, steady: null })]).empty).toBe("Not compared: still running.");
      expect(against(3, [trial(3, 1050, { model: null })]).empty).toBe("Not compared: there is nothing to compare among the runs of the last 6 h.");
    });

    test("one that is known from its record alone, by a figure of the records and by one of the Monitor's", () => {
      const missed = (i, rate) => alone({ id: `r:${i}`, ref: String(i).padStart(12, "0"), startedAtS: at(9, i * 20), endedAtS: at(9, i * 20 + 13) }, { value: String(i), numbers: [{ name: "tokens_per_s", value: rate }] });
      const recorded = [missed(4, 1000), missed(5, 1100)];
      const own = against(5, three, { recorded, figure: "record:tokens_per_s" });
      expect(factsOf(own)).toMatchObject({ figure: "tokens per s (run record)", value: "1,100", reference: "Recorded only · 4" });
      expect(against(5, three, { recorded, figure: "power" }).empty).toBe("Not compared: the Monitor has no such figure of a run known from its record only.");
    });

    test("outside the range, missing from an answer that was cut, and while the runs are not here", () => {
      const one = answer([trial(3, 1050)], { fromS: at(10, 0), unique: true });
      expect(against(3, three, { one }).empty).toBe("Not compared: it is not among the runs of the last 6 h.");
      // It can be in the range all the same.
      const CUT = "Not compared: it is not among the runs that were answered; the server left some out.";
      const unseen = answer([], { recorded: [alone({ ref: "000000000003" })], unique: true });
      expect(against(3, three, { one: unseen }).empty).toBe("Not compared: it is not among the runs of the last 6 h.");
      // Seen runs and those known from their record alone are cut each by themselves; whichever
      // was, the same is said of a run of either kind.
      for (const cut of [{ truncated: true }, { recordedTruncated: true }]) {
        expect(against(3, three, { one, ...cut }).empty).toBe(CUT);
        expect(against(3, three, { one: unseen, ...cut }).empty).toBe(CUT);
      }
      const waiting = runDetail("000000000003", { runs: null, one });
      expect(sectionOf(waiting, "against").empty).toBe("Not known now: the runs to compare with are not here.");
    });

    test("beside an answer that was cut it speaks of the answered runs only, whichever list was cut", () => {
      const ANSWERED = "among the runs that were answered; the server left some out";
      for (const cut of [{ truncated: true }, { recordedTruncated: true }]) {
        expect(against(3, [trial(3, 1050, { model: null })], cut).empty).toBe(`Not compared: there is nothing to compare ${ANSWERED}.`);
        expect(notesOf(against(3, [trial(0, null), trial(3, 1050, more)], cut))).toEqual([`Not compared: no run of the reference counts ${ANSWERED}.`]);
        expect(notesOf(against(3, [...three, trial(3, 1050, more)], cut))).toEqual([
          `+4.0 % from the median of the reference, above every run of the reference, ${ANSWERED}.`,
        ]);
      }
      // What is said of the run itself needs no other run.
      expect(against(3, [trial(3, null, { endedAtS: null, steady: null })], { truncated: true }).empty).toBe("Not compared: still running.");
    });
  });

  describe("what its cards did", () => {
    const usage = (overrides = {}) => ({
      utilPercent: 86.6, powerW: 640.4, energyWh: 192.12, hottestC: 78, coveredS: 360, lengthS: 360, tokensOut: 540_000, tokensOutMore: false, tokensOutPerS: 1500, ...overrides,
    });
    const cards = (own) => sectionOf(detail(run(own)), "cards");
    const WHOLE = "Busy, power, energy and hottest are the whole cards', whoever else held them; the most memory is this run's own, and the tokens are its engine's.";
    const NOT_SAID = "It is not known whether its cards were shared.";

    test("every figure, and how much of the run was read", () => {
      expect(factsOf(cards({ usage: usage() }))).toEqual({
        busy: "87%", power: "640 W", energy: "192 Wh", hottest: "78 °C", covered: "all of it, or nearly", memory: "41 GiB", tokens: "1,500",
        wrote: "540 k tokens, 1,500 tokens/s on average, 2.8 k tokens per Wh",
      });
      expect(factsOf(cards({ usage: usage({ coveredS: 120 }) }))).toMatchObject({ energy: "at least 192 Wh", covered: "2 of 6 min" });
    });

    test("a figure that is not known is said to be so", () => {
      const nothing = usage({ utilPercent: null, powerW: null, energyWh: null, hottestC: null, tokensOut: null, tokensOutPerS: null });
      expect(factsOf(cards({ usage: nothing, peakMemoryBytes: null }))).toEqual({
        busy: "not known", power: "not known", energy: "not known", hottest: "not known", covered: "all of it, or nearly", memory: "not known", tokens: "not known", wrote: "not known",
      });
      expect(factsOf(cards({ usage: null }))).toMatchObject({ busy: "not known", covered: "not known", memory: "41 GiB" });
      expect(cards({ usage: null, peakMemoryBytes: null }).empty).toBe("What its cards did is not known.");
    });

    test("whether they were shared, which is known of a steady part only", () => {
      const steady = { fromS: at(14, 19), toS: at(14, 23), utilPercent: 90, powerW: 1000, hottestC: 70, coveredS: 240, tokensOutPerS: null, tokensCoveredS: null };
      const shared = (value) => notesOf(cards({ usage: usage(), steady: value }));
      expect(shared(null)).toEqual([WHOLE, NOT_SAID]);
      expect(shared(steady)).toEqual([WHOLE, NOT_SAID]);
      expect(shared({ ...steady, shared: true })[1]).toBe(
        "In its steady part it shared a card with another run: busy, power, energy and hottest are not of this run alone.",
      );
      expect(shared({ ...steady, shared: false })[1]).toBe("In its steady part it shared no card with another run.");
    });

    test("all of a run whose beginning or end nobody saw was not read: only the time between its sights", () => {
      const covered = (own) => factsOf(cards({ usage: usage(), ...own })).covered;
      const BETWEEN = "all the time between its first and last sight, or nearly";
      expect([covered({ beganUnseen: true }), covered({ endedUnseen: true })]).toEqual([BETWEEN, BETWEEN]);
      expect(covered({ endedUnseen: true, usage: usage({ coveredS: 120 }) })).toBe("2 of 6 min");
      expect(covered({})).toBe("all of it, or nearly");
    });

    test("so far, while it goes on; nothing of a run known from its record alone", () => {
      expect(notesOf(cards({ ...going, usage: usage() }))[0]).toBe("So far: this run is not over yet.");
      expect(sectionOf(only(alone()), "cards").empty).toBe("Nothing is known of its cards: all there is of this run is its record.");
    });
  });

  test("over its time there is only a sentence yet", () => {
    expect(sectionOf(detail(run()), "time")).toEqual({
      id: "time", heading: "Over its time", empty: "Charts over a run's own time are not here yet: the server answers history only up to now.", parts: [], rows: [], link: null,
    });
  });
});

describe("the detail of a card", () => {
  const card = (index, overrides = {}) => ({
    index, name: "Example GPU 48GB", utilPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 48 * GIB, powerW: 30, powerLimitW: 300, tempC: 40, tempLimitC: 90, ...overrides,
  });
  const holder = (id, cards, overrides = {}) => ({
    id, kind: "container", container: "7b1e5a90c3d2", account: "root", own: false, startedAtS: TO_S - 3600, engine: "vLLM", model: "example-org/example-model-70b",
    program: "python3", settings: [], enginePort: null, cards: cards.map((index) => ({ index, memoryUsedBytes: (40 + index) * GIB, processes: 1 })), ...overrides,
  });
  const holders = (...list) => ({ atMs: TO_S * 1000, list });
  const summary = (overrides = {}) => ({
    enabled: true, provider: "nvidia-smi", quiet: false, quietState: "off", quietSinceMs: null, intervalMs: 5000, atMs: TO_S * 1000, stale: false, error: null,
    gpus: [card(0), card(1)], totals: {}, host: {}, holders: holders(), watch: { atMs: TO_S * 1000, concerns: [] }, mayQuiet: true, ...overrides,
  });
  const events = (overrides = {}) => ({
    fromS: TO_S - 900, toS: TO_S, concerns: [], happenings: [], truncated: false, unknown: [], holdersUnread: [], ...overrides,
  });
  const unheld = (overrides = {}) => ({
    id: "w:1", kind: "card-unheld", subject: { card: 1 }, figure: 210, beganAtS: at(14, 25), endedAtS: at(14, 26), endedUnseen: false, ...overrides,
  });
  const detail = (index, overrides = {}, options = {}) => cardDetail(index, { summary: summary(overrides), runs: answer([]), range: RANGE, events: events(), ...options });

  test("four sections in their order, in every state", () => {
    const headings = [["holders", "Processes on this card now"], ["release", "After the last release"], ["margins", "Margins"], ["runs", "Recent runs"]];
    for (const told of [detail(1), detail(1, { holders: holders(holder("c:one", [1])) }), detail(5), detail(1, { holders: null }), cardDetail(1)]) {
      expect(told.sections.map(({ id, heading }) => [id, heading])).toEqual(headings);
    }
    expect(detail(1).head).toEqual({ title: "GPU 1", name: "Example GPU 48GB", mark: "■", token: "--chart-gpu-1", state: "free", text: "Free", note: "" });
  });

  describe("who holds it now", () => {
    const now = (index, overrides, options) => {
      const told = detail(index, overrides, options);
      return [told.head.state, sectionOf(told, "holders").empty];
    };

    test("free, in use without a listed process, missing and not known are four answers", () => {
      expect(now(1)).toEqual(["free", "Free"]);
      expect(now(1, { gpus: [card(0), card(1, { memoryUsedBytes: 20 * GIB })] })).toEqual(["unlisted", "This card is in use, but no process is listed for it."]);
      expect(now(5)).toEqual(["missing", "Missing from the reading"]);
      expect(now(1, { holders: null })).toEqual(["unknown", "Not known now"]);
    });

    test("while nothing is read, or nobody answers, nothing is known, also not that a card is missing", () => {
      const NOT_NOW = ["unknown", "Not known now"];
      for (const old of [{ stale: true }, { quiet: true, quietState: "on" }, { error: "no answer" }]) expect([now(1, old), now(5, old)]).toEqual([NOT_NOW, NOT_NOW]);
      expect(now(1, {}, { missedPolls: 3 })).toEqual(NOT_NOW);
      expect(now(1, {}, { missedPolls: 2 })[0]).toBe("free");
      expect(now(1, {}, { summary: null })).toEqual(NOT_NOW);
      expect(now(1, { holders: undefined })).toEqual(["unknown", "This server does not say which processes are on its cards"]);
    });

    test("a card that the server still calls busy without a process is not free", () => {
      const watch = { atMs: TO_S * 1000, concerns: [unheld({ endedAtS: null })] };
      expect(now(1, { watch })).toEqual(["unlisted", "This card read busy with no process listed on it; being checked again."]);
      const busy = now(1, { watch, gpus: [card(0), card(1, { utilPercent: 100, powerW: 210 })] });
      expect(busy).toEqual(["unlisted", "This card reads busy and draws 210 W, but no process is listed on it."]);
    });

    test("each holder with its memory on this card, and its run once the runs have it", () => {
      const held = { holders: holders(holder("c:one", [0, 1]), holder("c:two", [1], { model: null }), holder("c:three", [0])) };
      const runs = answer([
        run({ ref: OTHER_REF, firstSeenS: at(14, 16), endedAtS: at(14, 17) }),
        run({ ...going, cards: [0, 1], record: record() }),
      ]);
      const told = detail(1, held, { runs });
      expect(told.head).toMatchObject({ state: "held", text: "2 holders" });
      expect(sectionOf(told, "holders")).toMatchObject({
        empty: "",
        rows: [
          { key: "c:one", ref: REF, who: "16-02 · vLLM", model: "example-org/example-model-70b", memory: "41 GiB", running: "1 h" },
          { key: "c:two", ref: null, who: "vLLM", model: "not known", memory: "41 GiB", running: "1 h" },
        ],
      });
      // An older server sends no reference, and a wrong one leads nowhere.
      for (const ref of [undefined, "c:one"]) expect(sectionOf(detail(1, held, { runs: answer([run({ ...going, ref })]) }), "holders").rows[0].ref).toBeNull();
    });

    test("a holder that the runs' answer cannot know yet leads to no run: the one with its id is an earlier one", () => {
      const held = { holders: holders(holder("c:one", [1]), holder("c:two", [1])) };
      const runs = answer([run({ ...going, cards: [1], record: record() }), run({ ...going, id: "c:two", ref: OTHER_REF, cards: [1] })]);
      const rows = (options) => sectionOf(detail(1, held, { runs, ...options }), "holders").rows.map(({ ref, who }) => [ref, who]);
      expect(rows({ told: (id) => id === "c:two" })).toEqual([[null, "vLLM"], [OTHER_REF, "vLLM"]]);
      expect(rows({ told: () => true })).toEqual([[REF, "16-02 · vLLM"], [OTHER_REF, "vLLM"]]);
    });

    test("a card that was seen before keeps its name, and a holder of it is still named", () => {
      const lost = { gpu: card(5, { tempC: null }), note: "Missing since 14:20:00" };
      expect(detail(5, {}, { lost }).head).toMatchObject({ name: "Example GPU 48GB", state: "missing", note: "Missing since 14:20:00" });
      const held = detail(5, { holders: holders(holder("c:one", [5])) }, { lost });
      expect(held.head.state).toBe("held");
      expect(notesOf(sectionOf(held, "holders"))).toEqual(["Missing from the reading."]);
    });
  });

  describe("after the last release", () => {
    const release = (overrides, options) => sectionOf(detail(1, overrides, options), "release");
    const over = run({ cards: [0, 1] });
    const runs = answer([run({ id: "c:before", ref: OTHER_REF, cards: [1], firstSeenS: at(14, 16), endedAtS: at(14, 17) }), over, run({ id: "c:other", cards: [0], endedAtS: at(14, 28) })]);
    const QUIET = "Since then the server has not found it busy without a listed process.";
    const NOT_ALL = "Whether the server found it busy without a listed process since then is not known for all of the time.";

    test("held now, none in the range, and not known", () => {
      expect(release({ holders: holders(holder("c:one", [1])) }, { runs }).empty).toBe("Held now");
      expect(release().empty).toBe("No release in this range");
      expect(release({ holders: null }, { runs }).empty).toBe("Not known now");
      expect(release({ stale: true }, { runs }).empty).toBe("Not known now");
      expect(release({}, { runs: null }).empty).toBe("Not known now");
    });

    test("none among the runs of an answer that was cut: it is not said that there is none", () => {
      expect(release({}, { runs: answer([], { truncated: true }) }).empty).toBe("None among the runs that were answered; the server left some out.");
    });

    test("while it is not known who holds the cards no release is named, also of a card that is missing", () => {
      const missing = (overrides) => {
        const told = detail(5, overrides, { runs: answer([run({ cards: [5] })]) });
        const { empty, rows } = sectionOf(told, "release");
        return [told.head.state, empty, rows.length];
      };
      // Not read now, and a server that does not say.
      for (const holders of [null, undefined]) expect(missing({ holders })).toEqual(["missing", "Not known now", 0]);
      expect(missing({})).toEqual(["missing", "", 1]);
    });

    test("the run that ended last on this card, when, and how the card reads now", () => {
      const section = release({}, { runs });
      expect(section.rows).toEqual([
        { key: `c:one@${at(14, 18)}`, ref: REF, who: "vLLM", model: "example-org/example-model-70b", started: "14:18:00", ended: "14:24:00", duration: "6 min" },
      ]);
      expect(factsOf(section)).toEqual({ released: "14:24:00", now: "Free" });
      expect(notesOf(section)).toEqual([QUIET]);
      expect(factsOf(release({ gpus: [card(1, { utilPercent: 7 })] }, { runs })).now).toBe("No process listed");
    });

    test("a run without an end that held it: when it let the card go is not told", () => {
      const open = answer([over, run({ ...going, id: "c:open", cards: [1] })]);
      expect(release({}, { runs: open }).empty).toBe("Not known now: a run that held this card has no end yet, and when it let the card go is not told.");
    });

    test("whether the server found it busy without a process since then", () => {
      const said = (told, overrides) => notesOf(release(overrides, { runs, events: told }));
      const FOUND = "Since then: GPU 1 read busy, but no process was listed on it: up to 210 W.";
      expect(said(events({ concerns: [unheld()] }))).toEqual([FOUND]);
      expect(said(events({ concerns: [unheld({ id: "w:0", figure: 100 }), unheld({ beganAtS: at(14, 27), endedAtS: at(14, 28) })] }))).toEqual([`${FOUND} It was found so 2 times.`]);
      // Of another card, or before.
      expect(said(events({ concerns: [unheld({ subject: { card: 0 } }), unheld({ id: "w:2", beganAtS: at(14, 16), endedAtS: at(14, 17) })] }))).toEqual([QUIET]);
      // The summary knows it before the events do.
      const watch = { atMs: TO_S * 1000, concerns: [unheld({ endedAtS: null })] };
      expect(said(events(), { watch })[0]).toBe("Since then: GPU 1 read busy with no process listed on it; being checked again.");
    });

    test("that it was not is said only of a time that was watched as a whole", () => {
      const said = (told) => notesOf(release({}, { runs, events: told }));
      const stretch = (from, to) => ({ unknown: [{ fromS: from, toS: to }] });
      for (const told of [null, events({ fromS: at(14, 25) }), events({ truncated: true }), events(stretch(at(14, 25), at(14, 26)))]) expect(said(told)).toEqual([NOT_ALL]);
      expect(said(events(stretch(at(14, 20), at(14, 21))))).toEqual([QUIET]);
      const unread = { ...runs, unknown: [{ fromS: at(14, 25), toS: at(14, 27) }] };
      expect(notesOf(release({}, { runs: unread }))[0]).toBe("The processes on the cards were not read all the time since then.");
    });

    test("events that end before the runs do say nothing of the time since then", () => {
      const said = (toS, answered = runs) => notesOf(release({}, { runs: answered, events: events({ toS }) }));
      expect([said(at(14, 23)), said(at(14, 25)), said(TO_S - 31)]).toEqual([[NOT_ALL], [NOT_ALL], [NOT_ALL]]);
      // Both are asked for every 15 seconds, one a little after the other.
      expect([said(TO_S - 30), said(TO_S)]).toEqual([[QUIET], [QUIET]]);
      // However short that is, a release after the events is not in them.
      expect(said(TO_S - 20, answer([run({ cards: [1], lastSeenS: TO_S - 15, endedAtS: TO_S - 10 })]))).toEqual([NOT_ALL]);
    });

    test("a concern without an end in events that end before the release says nothing of the time since then", () => {
      // It held before the run took the card, and ended since these events were answered.
      const open = unheld({ beganAtS: at(14, 16), endedAtS: null });
      const said = (toS) => notesOf(release({}, { runs, events: events({ toS, concerns: [open] }) }));
      expect([said(at(14, 17)), said(at(14, 24))]).toEqual([[NOT_ALL], [NOT_ALL]]);
      // In events that reach past the release it still held after it.
      const [found, ...others] = said(at(14, 24, 1));
      expect(found).toStartWith("Since then: GPU 1 ");
      expect(others).toEqual([]);
    });

    describe("a concern that only an older summary still holds", () => {
      // It ended before the run took the card, and the runs' answer is newer than the summary.
      const short = answer([run({ cards: [1], firstSeenS: at(14, 23, 20), lastSeenS: at(14, 23, 55), endedAtS: at(14, 24) })]);
      const ended = unheld({ beganAtS: at(14, 20), endedAtS: at(14, 23, 10) });
      const watch = { atMs: TO_S * 1000, concerns: [{ ...ended, endedAtS: null }] };
      const said = (atMs, told = { concerns: [ended] }) => notesOf(release({ atMs, watch }, { runs: short, events: events(told) }));
      const HOLDS = "Since then: GPU 1 read busy with no process listed on it; being checked again.";

      test("is not counted when the summary was read before the release, or nobody knows when", () => {
        for (const atMs of [at(14, 23) * 1000, at(14, 24) * 1000, null, undefined]) expect([atMs, said(atMs)]).toEqual([atMs, [NOT_ALL]]);
        // Nor without an answer for the events.
        expect(notesOf(release({ atMs: at(14, 23) * 1000, watch }, { runs: short, events: null }))).toEqual([NOT_ALL]);
      });

      test("is counted when the summary was read after it", () => {
        for (const atMs of [at(14, 24) * 1000 + 1, TO_S * 1000]) expect([atMs, said(atMs)]).toEqual([atMs, [HOLDS]]);
      });

      test("counts by the events all the same when they have it after the release", () => {
        const atMs = at(14, 23) * 1000;
        expect(said(atMs, { concerns: [{ ...ended, endedAtS: null }] })).toEqual([HOLDS]);
        expect(said(atMs, { concerns: [{ ...ended, endedAtS: at(14, 26) }] })).toEqual([
          "Since then: GPU 1 read busy, but no process was listed on it: up to 210 W.",
        ]);
      });
    });

    test("without the lists of holders the server could not have found it so", () => {
      const said = (from, to) => notesOf(release({}, { runs, events: events({ holdersUnread: [{ fromS: from, toS: to }] }) }));
      expect(said(at(14, 25), at(14, 26))).toEqual([NOT_ALL]);
      expect(said(at(14, 20), at(14, 21))).toEqual([QUIET]);
      // An older server sends no such field.
      expect(notesOf(release({}, { runs, events: events({ holdersUnread: undefined }) }))).toEqual([QUIET]);
    });

    test("after an end that nobody saw everything counts from the last sight", () => {
      const unseen = (overrides = {}) => answer([run({ cards: [1], lastSeenS: at(14, 21), endedUnseen: true })], overrides);
      const said = (told, answered = unseen()) => notesOf(release({}, { runs: answered, events: events(told) }));
      const between = { fromS: at(14, 21, 30), toS: at(14, 23) };
      expect(said({ concerns: [unheld({ beganAtS: between.fromS, endedAtS: between.toS })] })).toEqual([
        "Since then: GPU 1 read busy, but no process was listed on it: up to 210 W.",
      ]);
      expect(said({ unknown: [between] })).toEqual([NOT_ALL]);
      expect(said({ holdersUnread: [between] })).toEqual([NOT_ALL]);
      expect(said({ fromS: at(14, 22) })).toEqual([NOT_ALL]);
      expect(said({}, unseen({ unknown: [between] }))[0]).toBe("The processes on the cards were not read all the time since then.");
      expect(said({})).toEqual([QUIET]);
    });

    test("an end that nobody saw", () => {
      expect(factsOf(release({}, { runs: answer([run({ cards: [1], endedUnseen: true })]) })).released).toBe("after 14:23:45");
    });
  });

  describe("margins", () => {
    const margins = (own, overrides = {}) => sectionOf(detail(1, { gpus: [card(0), card(1, own)], ...overrides }), "margins");
    const told = (own) => margins(own).parts[0].facts.map(({ label, text, detail: distance }) => [label, text, distance]);

    test("each with its distance against the limit set now", () => {
      expect(told({ tempC: 71.6, powerW: 280, memoryUsedBytes: 41 * GIB })).toEqual([
        ["Temperature", "72 °C", "Slows down at 90 °C: 18 °C left against the limit set now"],
        ["Power", "280 W", "Limit 300 W: 20 W left against the limit set now"],
        ["Memory", "41 GiB", "Capacity 48 GiB: 7 GiB left against the limit set now"],
      ]);
    });

    test("at a limit, past it and next to it; power may pass its own for a moment", () => {
      const distances = (own) => told(own).map(([, , distance]) => distance.split(": ")[1]);
      expect(distances({ tempC: 90, powerW: 310, memoryUsedBytes: 48 * GIB - 1 })).toEqual([
        "nothing left against the limit set now", "10 W over the limit set now", "next to nothing left against the limit set now",
      ]);
      expect(notesOf(margins({}))).toEqual(["Power: Running at the limit is normal; a short overshoot is too."]);
    });

    test("a limit that is not known has no distance, and neither has a figure that is not", () => {
      expect(told({ tempLimitC: null, powerLimitW: null, memoryTotalBytes: null }).map(([, , distance]) => distance)).toEqual(Array(3).fill("limit not known"));
      expect(told({ tempC: null, powerW: null, memoryUsedBytes: null })).toEqual([
        ["Temperature", "not known", "Slows down at 90 °C, the limit set now"],
        ["Power", "not known", "Limit 300 W, the limit set now"],
        ["Memory", "not known", "Capacity 48 GiB, the limit set now"],
      ]);
    });

    test("not from an old reading, nor of a card that is not in it; whoever holds the card", () => {
      expect(margins({}, { stale: true }).empty).toBe("Not known now");
      expect(sectionOf(detail(5), "margins").empty).toBe("Missing from the reading");
      expect(margins({}, { holders: null }).empty).toBe("");
    });
  });

  describe("recent runs", () => {
    const LINK = { text: "All under Runs", tab: "runs" };
    const recent = (runs) => sectionOf(detail(1, {}, { runs }), "runs");
    const ended = (i, overrides = {}) => run({ id: `c:${i}`, ref: String(i).padStart(12, "0"), cards: [1], firstSeenS: at(14, 15, i), lastSeenS: at(14, 16, i), endedAtS: at(14, 16, i), ...overrides });

    test("those that held this card, the newest first, with one that goes on before all", () => {
      const { rows, link, empty } = recent(answer([ended(1), run({ ...going, cards: [0, 1], id: "c:open" }), ended(2), ended(3, { cards: [0] })], { recorded: [alone()] }));
      expect(rows.map(({ key, ended: end }) => [key.split("@")[0], end])).toEqual([["c:open", "not over yet"], ["c:2", "14:16:02"], ["c:1", "14:16:01"]]);
      expect([rows[1].ref, link, empty]).toEqual(["000000000002", LINK, ""]);
    });

    test("ten at most", () => {
      const { rows } = recent(answer(Array.from({ length: 12 }, (_, i) => ended(i))));
      expect(rows.map(({ key }) => key.split("@")[0])).toEqual([11, 10, 9, 8, 7, 6, 5, 4, 3, 2].map((i) => `c:${i}`));
    });

    test("none, not known, and an answer that was cut", () => {
      const CUT = "Not every run of this range is shown: choose a shorter range.";
      expect(recent(answer([ended(1, { cards: [0] })]))).toMatchObject({ empty: "No run on GPU 1 in this range", rows: [], link: LINK });
      expect(recent(null)).toMatchObject({ empty: "Not known now", link: LINK });
      expect(recent(answer([], { truncated: true }))).toMatchObject({
        empty: "None among the runs that were answered; the server left some out.", rows: [], parts: [], link: LINK,
      });
      expect(notesOf(recent(answer([ended(1)], { truncated: true })))).toEqual([CUT]);
    });
  });
});

describe("figures over time", () => {
  const DAY_S = 86_400;
  const OLD_SERVER = "Charts over a run's own time are not here yet: the server answers history only up to now.";
  const NOTHING = "Nothing was recorded in that time.";
  const QUARTERS = "The charts of this time are drawn in averages over quarters of an hour, because its beginning is older than the minutes are kept.";
  const STEPS = "The steps of these charts are whole minutes, or whole quarters of an hour: the first and the last can reach beyond the run.";
  const TOO_OLD = "This time is older than the history is kept.";
  const BEFORE_RELEASE = "The first step of these charts, and the peaks, can include up to a quarter of an hour from before the release.";
  const FAILED_UNTIL = "The newest figures could not be read. Trying again. These reach until";
  const WAITING_UNTIL = "The newest figures are not here yet. These reach until";
  const card = (index, overrides = {}) => ({
    index, name: "Example GPU 48GB", utilPercent: 0, memoryUsedBytes: 0, memoryTotalBytes: 48 * GIB, powerW: 30, powerLimitW: 300, tempC: 40, tempLimitC: 90, ...overrides,
  });
  const holder = (id, cards, overrides = {}) => ({
    id, kind: "container", container: "7b1e5a90c3d2", account: "root", own: false, startedAtS: TO_S - 3600, engine: "vLLM", model: "example-org/example-model-70b",
    program: "python3", settings: [], enginePort: null, cards: cards.map((index) => ({ index, memoryUsedBytes: 40 * GIB, processes: 1 })), ...overrides,
  });
  const summary = (overrides = {}) => ({
    enabled: true, provider: "nvidia-smi", quiet: false, quietState: "off", quietSinceMs: null, intervalMs: 5000, atMs: TO_S * 1000, stale: false, error: null,
    gpus: [card(0), card(1)], totals: {}, host: {}, holders: { atMs: TO_S * 1000, list: [] }, watch: { atMs: TO_S * 1000, concerns: [] }, mayQuiet: true, ...overrides,
  });

  // What the server answers to one request: a value and its figures for every key; values has
  // others by their key, null for a line without anything.
  const answerTo = (ask, values = {}, overrides = {}) => {
    const toS = Math.min(ask.toS, TO_S);
    const valueOf = (key) => (values[key] === undefined ? 5 : values[key]);
    return {
      t: [ask.fromS, ask.fromS + 60], stepS: 60, fromS: ask.fromS, toS,
      series: ask.keys.map((key) => ({
        key, avg: [valueOf(key), null], figures: valueOf(key) === null ? null : { avg: valueOf(key), max: valueOf(key) + 2, coveredS: toS - ask.fromS },
      })),
      ...overrides,
    };
  };
  const without = ({ fromS, toS, ...rest }) => rest;
  const sent = (ask, overrides = {}) => ({ ask, askedAtMs: 0, failed: false, answer: null, ...overrides });
  // The section once every request of it has the answer that make(ask, place) gives.
  const answered = (tell, make = (ask) => answerTo(ask)) => tell(new Map(tell(new Map()).asks.map((ask, place) => [ask.id, sent(ask, { answer: make(ask, place) })])));
  const statesOf = ({ charts }) => charts.map(({ id, state }) => [id, state]);

  describe("over a run's time", () => {
    const over = (own, { runs = answer([own]), range = RANGE, now = summary() } = {}) => (history) =>
      sectionOf(runDetail(REF, { runs, range, summary: now, history }), "time");
    const asks = (own, options) => over(own, options)(new Map()).asks;
    const spanOf = (own, options) => asks(own, options).map(({ fromS, toS, final }) => [fromS, toS, final])[0];

    test("one request per chart, each with the keys of the run's cards", () => {
      const section = over(run({ cards: [0, 2] }))(new Map());
      expect(section).toMatchObject({ id: "time", heading: "Over its time", empty: "", parts: [], rows: [], link: null });
      expect(section.asks.map(({ keys }) => keys)).toEqual([
        ["gpu.0.util", "gpu.2.util"], ["gpu.0.mem", "gpu.2.mem"], ["gpu.0.power", "gpu.2.power"], ["gpu.0.temp", "gpu.2.temp"],
      ]);
      expect(section.charts.map(({ id, title, keys, ask, state, text }) => [id, title, keys, ask, state, text])).toEqual(
        [["busy", "GPU busy"], ["mem", "GPU memory"], ["power", "Power"], ["temp", "Temperature"]].map(([id, title], place) => [
          id, title, section.asks[place].keys, section.asks[place].id, "loading", "Loading",
        ]),
      );
      expect(new Set(section.asks.map(({ id }) => id)).size).toBe(4);
    });

    test("the tokens only where the engine's port is known", () => {
      const own = over(run({ enginePort: 8000 }))(new Map());
      expect(own.charts.at(-1)).toMatchObject({ id: "tokens", title: "Tokens per second", keys: ["engine.8000.out"] });
      expect(own.asks.at(-1).keys).toEqual(["engine.8000.out"]);
      for (const enginePort of [null, undefined, 0, 70_000]) {
        expect(over(run({ enginePort }))(new Map()).charts.map(({ id }) => id)).toEqual(["busy", "mem", "power", "temp"]);
      }
    });

    test("without a card and a port there is nothing to ask", () => {
      expect(over(run({ cards: [] }))(new Map())).toMatchObject({
        empty: "There are no charts: neither its cards nor its engine's port are known.", asks: [], charts: [],
      });
      expect(over(run({ cards: [], enginePort: 8000 }))(new Map()).charts.map(({ id }) => id)).toEqual(["tokens"]);
    });

    test("a run that ended: the whole minutes from its first to its last sight, once", () => {
      expect(spanOf(run())).toEqual([at(14, 18), at(14, 24), true]);
      expect(spanOf(run({ firstSeenS: at(14, 18, 59), lastSeenS: at(14, 24) }))).toEqual([at(14, 18), at(14, 25), true]);
      // By its last sight, not by when it was found gone.
      expect(spanOf(run({ lastSeenS: at(14, 21, 5), endedUnseen: true }))).toEqual([at(14, 18), at(14, 22), true]);
    });

    test("one that is shorter than a minute is still asked for a whole one", () => {
      expect(spanOf(run({ firstSeenS: at(14, 20, 10), lastSeenS: at(14, 20, 30), endedAtS: at(14, 20, 40) }))).toEqual([at(14, 20), at(14, 21), true]);
      expect(spanOf(run({ firstSeenS: at(14, 20), lastSeenS: at(14, 20), endedAtS: at(14, 20, 5) }))).toEqual([at(14, 20), at(14, 21), true]);
      expect(spanOf(run({ firstSeenS: at(14, 20, 50), lastSeenS: at(14, 21, 10), endedAtS: at(14, 21, 20) }))).toEqual([at(14, 20), at(14, 22), true]);
    });

    test("one that goes on: until the end of this minute, at the pace of a range of its length, never under a minute", () => {
      expect(spanOf(run(going))).toEqual([at(14, 18), at(14, 31), false]);
      // The summary can be newer than the runs.
      expect(spanOf(run(going), { now: summary({ atMs: at(14, 31, 5) * 1000 }) })).toEqual([at(14, 18), at(14, 32), false]);
      expect(spanOf(run(going), { now: null })).toEqual([at(14, 18), at(14, 31), false]);
      for (const [lengthS, refreshMs] of [[600, 60_000], [2 * 3600, 60_000], [3 * DAY_S, 300_000]]) {
        const [ask] = asks(run({ ...going, firstSeenS: TO_S - lengthS }));
        expect([lengthS, ask.refreshMs]).toEqual([lengthS, refreshMs]);
        expect(ask.refreshMs).toBe(Math.max(60_000, tierFor(ask.toS - ask.fromS, 5000).refreshMs));
      }
      // A span's answer has steps of a minute at the shortest: a faster sampler asks no more often.
      expect(asks(run(going), { now: summary({ intervalMs: 2000 }) })[0].refreshMs).toBe(60_000);
    });

    test("while nobody knows whether it goes on, only until its last sight", () => {
      const own = run({ ...going, lastSeenS: at(14, 25) });
      expect(spanOf(own, { runs: answer([own], { unknown: [{ fromS: at(14, 25), toS: TO_S }] }) })).toEqual([at(14, 18), at(14, 26), true]);
    });

    test("its requests keep their ids while it goes on, and so does what was answered", () => {
      const later = { range: { ...RANGE, toS: TO_S + 60 }, now: summary({ atMs: (TO_S + 60) * 1000 }) };
      for (const firstSeenS of [at(14, 18), TO_S - 40 * DAY_S]) {
        const own = run({ ...going, firstSeenS });
        const [first, second] = [asks(own), asks(own, later)];
        expect(second.map(({ id }) => id)).toEqual(first.map(({ id }) => id));
        expect(second[0].toS).toBe(first[0].toS + 60);
      }
      // Another run of the same cards has others.
      expect(asks(run({ firstSeenS: at(14, 17) }))[0].id).not.toBe(asks(run())[0].id);
    });

    test("never more than the 30 days that the server takes, which is said", () => {
      const tell = over(run({ ...going, firstSeenS: TO_S - 40 * DAY_S }));
      const [ask] = tell(new Map()).asks;
      expect(ask.toS - ask.fromS).toBe(30 * DAY_S);
      expect(notesOf(tell(new Map()))).toEqual(["Only the last 30 days are drawn: the history is kept no longer."]);
      expect(notesOf(over(run(going))(new Map()))).toEqual([]);
    });

    test("of more than 16 cards the first 16, and how many are not drawn", () => {
      const many = (count) => over(run({ cards: Array.from({ length: count }, (_, i) => i), enginePort: 8000 }))(new Map());
      const section = many(17);
      expect(section.asks.map(({ keys }) => keys.length)).toEqual([16, 16, 16, 16, 1]);
      expect(section.asks[0].keys.at(-1)).toBe("gpu.15.util");
      expect(notesOf(section)).toEqual(["1 of its 17 cards is not drawn: a chart has at most 16."]);
      expect(notesOf(many(19))).toEqual(["3 of its 19 cards are not drawn: a chart has at most 16."]);
      expect(notesOf(many(16))).toEqual([]);
    });

    test("a run known from its record alone has no charts, which is said", () => {
      const section = over(null, { runs: answer([], { recorded: [alone()] }) })(new Map());
      expect(section).toMatchObject({ empty: "There are no charts: all there is of this run is its record.", asks: [], charts: [], parts: [] });
    });

    test("an answer is drawn, each chart from its own", () => {
      const tell = over(run({ enginePort: 8000 }));
      const section = answered(tell);
      expect([section.empty, section.parts]).toEqual(["", [{ heading: "", facts: [], notes: [STEPS] }]]);
      expect(statesOf(section)).toEqual([["busy", "drawn"], ["mem", "drawn"], ["power", "drawn"], ["temp", "drawn"], ["tokens", "drawn"]]);
      for (const { keys, text, history } of section.charts) expect([history.series.map(({ key }) => key), text]).toEqual([keys, ""]);
      // One answer is here, one failed, the others are on their way.
      const [first, second] = tell(new Map()).asks;
      const some = tell(new Map([[first.id, sent(first, { answer: answerTo(first) })], [second.id, sent(second, { failed: true })]]));
      expect(statesOf(some).map(([, state]) => state)).toEqual(["drawn", "failed", "loading", "loading", "loading"]);
      expect(some.charts[1]).toMatchObject({ text: "The history of that time could not be read. Trying again.", history: null });
      // What was answered before stays when a later request fails.
      expect(tell(new Map([[first.id, sent(first, { failed: true, answer: answerTo(first) })]])).charts[0].state).toBe("drawn");
    });

    test("an older server answers the last hour without its ends: never drawn, and not asked again", () => {
      const section = answered(over(run(going)), (ask) => without(answerTo(ask)));
      expect(section).toMatchObject({ empty: OLD_SERVER, parts: [], asks: [], charts: [] });
      // Also when it is known from the first answer only.
      const tell = over(run());
      const [first] = tell(new Map()).asks;
      expect(tell(new Map([[first.id, sent(first, { answer: without(answerTo(first)) })]]))).toMatchObject({ empty: OLD_SERVER, asks: [], charts: [] });
    });

    test("only quarters of an hour are left: said once, and only then", () => {
      const tell = over(run());
      expect(notesOf(answered(tell, (ask) => answerTo(ask, {}, { stepS: 900 })))).toEqual([QUARTERS, STEPS]);
      expect(notesOf(answered(tell))).toEqual([STEPS]);
    });

    test("that the first and the last step can reach beyond the run is said as soon as there is a line", () => {
      const tell = over(run());
      expect(notesOf(tell(new Map()))).toEqual([]);
      const [first] = tell(new Map()).asks;
      expect(notesOf(tell(new Map([[first.id, sent(first, { answer: answerTo(first) })]])))).toEqual([STEPS]);
    });

    test("the tokens are what the port answered, whichever engine was on it", () => {
      const { charts } = over(run({ enginePort: 8000 }))(new Map());
      expect(charts.at(-1).sentence).toBe("What the port of its engine answered: the tokens that whichever engine was on it wrote, by that engine's own count.");
      expect(charts[0].sentence).toBe(panelForSeries("gpus.util").sentence);
    });

    test("an older answer after a failed request stays drawn and says until when it reaches", () => {
      const tell = over(run(going));
      const [first, second] = tell(new Map()).asks;
      const history = new Map([[first.id, sent(first, { failed: true, answer: answerTo(first) })], [second.id, sent(second, { answer: answerTo(second) })]]);
      const section = tell(history);
      expect(section.charts.map(({ state, stale }) => [state, stale])).toEqual([
        ["drawn", `${FAILED_UNTIL} 14:30:00.`], ["drawn", ""], ["loading", ""], ["loading", ""],
      ]);
      // With the day in a longer range, as every time of the page.
      expect(over(run(going), { range: { ...RANGE, rangeS: DAY_S } })(history).charts[0].stale).toBe(`${FAILED_UNTIL} 3 Feb, 14:30.`);
      // Without an older answer the chart itself says that it failed.
      expect(tell(new Map([[first.id, sent(first, { failed: true })]])).charts[0]).toMatchObject({ state: "failed", stale: "" });
    });

    test("once the run is over, the answer from while it went on says until when it reaches, until the final one is here", () => {
      const [before] = over(run(going))(new Map()).asks;
      const answer = answerTo(before, {}, { toS: at(14, 28) });
      const tell = over(run({ lastSeenS: at(14, 29), endedAtS: at(14, 29, 5) }));
      const [final] = tell(new Map()).asks;
      expect([final.id, before.final, final.final]).toEqual([before.id, false, true]);
      const stale = (last) => tell(new Map([[final.id, last]])).charts[0];
      // Before the final request is sent, while it is on its way, and after it failed.
      expect(stale(sent(before, { answer, answered: before }))).toMatchObject({ state: "drawn", stale: `${WAITING_UNTIL} 14:28:00.` });
      expect(stale(sent(final, { answer, answered: before })).stale).toBe(`${WAITING_UNTIL} 14:28:00.`);
      expect(stale(sent(final, { failed: true, answer, answered: before })).stale).toBe(`${FAILED_UNTIL} 14:28:00.`);
      expect(stale(sent(final, { answer: answerTo(final), answered: final })).stale).toBe("");
      // While it goes on, the answer before is as good as it gets.
      expect(over(run(going))(new Map([[before.id, sent(before, { answer, answered: { ...before, toS: at(14, 29) } })]])).charts[0].stale).toBe("");
    });

    test("once a server is known to ignore spans, nothing is asked for and the sentence for it stands", () => {
      expect([ignoresSpans(without(answerTo(asks(run())[0]))), ignoresSpans(answerTo(asks(run())[0]))]).toEqual([true, false]);
      const known = sectionOf(runDetail(REF, { runs: answer([run()]), range: RANGE, summary: summary(), history: new Map(), spansIgnored: true }), "time");
      expect(known).toMatchObject({ empty: OLD_SERVER, parts: [], asks: [], charts: [] });
    });

    test("where nothing was recorded it is still said which part of the run that is", () => {
      const nothing = (ask) => answerTo(ask, Object.fromEntries(ask.keys.map((key) => [key, null])));
      const wide = answered(over(run({ cards: Array.from({ length: 17 }, (_, i) => i) })), nothing);
      expect([wide.empty, wide.charts, notesOf(wide)]).toEqual([NOTHING, [], ["1 of its 17 cards is not drawn: a chart has at most 16."]]);
      const long = answered(over(run({ ...going, firstSeenS: TO_S - 40 * DAY_S })), nothing);
      expect([long.empty, notesOf(long)]).toEqual([NOTHING, ["Only the last 30 days are drawn: the history is kept no longer."]]);
      // Nor is an older answer with nothing in it the newest word.
      const tell = over(run(going));
      const failed = tell(new Map(tell(new Map()).asks.map((ask) => [ask.id, sent(ask, { failed: true, answer: nothing(ask) })])));
      expect([failed.empty, notesOf(failed)]).toEqual([NOTHING, [`${FAILED_UNTIL} 14:30:00.`]]);
    });

    test("nothing in any series: one sentence for all, or one in the chart it is about", () => {
      const nothing = (ask) => answerTo(ask, Object.fromEntries(ask.keys.map((key) => [key, null])));
      for (const make of [nothing, (ask) => answerTo(ask, {}, { series: [] })]) {
        const section = answered(over(run(going)), make);
        expect(section).toMatchObject({ empty: NOTHING, parts: [], charts: [] });
        // It can still come.
        expect(section.asks.length).toBe(4);
      }
      const { empty, charts } = answered(over(run({ enginePort: 8000 })), (ask, place) => (place === 4 ? nothing(ask) : answerTo(ask)));
      expect([empty, charts.map(({ text }) => text)]).toEqual(["", ["", "", "", "", NOTHING]]);
      expect(charts[4]).toMatchObject({ state: "nothing", history: null });
      // One card of two with a figure is something, and 0 is one.
      expect(answered(over(run({ cards: [0, 1] })), (ask) => answerTo(ask, { "gpu.0.util": null, "gpu.1.util": 0 })).charts[0].state).toBe("drawn");
    });

    describe("where the server no longer keeps all of the time", () => {
      const nulls = (ask) => Object.fromEntries(ask.keys.map((key) => [key, null]));
      // Both ends at the first quarter that is kept, and no step.
      const gone = (ask) => answerTo(ask, {}, { t: [], stepS: 900, fromS: at(14, 45), toS: at(14, 45), series: ask.keys.map((key) => ({ key, avg: [], figures: null })) });
      const long = (overrides = {}) => run({ firstSeenS: at(13, 0), ...overrides });
      const from = (fromS, values = () => ({})) => (ask) => answerTo(ask, values(ask), { t: [fromS, fromS + 900], stepS: 900, fromS });

      test("a time that is older than what is kept: that is said, not that nothing was recorded", () => {
        const dueLater = ([ask], make) => [1, 60_000].map((nowMs) => askDue(ask, sent(ask, { answer: make(ask) }), { nowMs, intervalMs: 5000 }));
        for (const make of [gone, (ask) => answerTo(ask, nulls(ask), { stepS: 900, fromS: ask.toS, toS: ask.toS + 900 })]) {
          const over30Days = run({ firstSeenS: TO_S - 40 * DAY_S });
          for (const own of [run(), over30Days]) {
            const section = answered(over(own), make);
            expect(section).toMatchObject({ empty: TOO_OLD, parts: [], charts: [] });
            // Of a run that ended it is not asked again.
            expect(dueLater(section.asks, make)).toEqual([false, false]);
          }
          const open = answered(over(run(going)), make);
          expect([open.empty, open.asks.length]).toEqual([TOO_OLD, 4]);
          expect(dueLater(open.asks, make)).toEqual([false, true]);
        }
        // One chart only: it says so itself.
        const { empty, charts } = answered(over(run({ enginePort: 8000 })), (ask, place) => (place === 4 ? gone(ask) : answerTo(ask)));
        expect([empty, charts[4].state, charts[4].text, charts[4].history]).toEqual(["", "nothing", TOO_OLD, null]);
      });

      test("a time whose beginning is no longer kept: from when on it is drawn", () => {
        const drawnFrom = (when) => `The charts of this time are drawn from ${when} on: what is older is no longer kept.`;
        const section = answered(over(long()), from(at(13, 30)));
        expect([section.empty, notesOf(section)]).toEqual(["", [drawnFrom("13:30:00"), QUARTERS, STEPS]]);
        // With the day in a longer range, as every time of the page.
        expect(notesOf(answered(over(long(), { range: { ...RANGE, rangeS: DAY_S } }), from(at(13, 30))))[0]).toBe(drawnFrom("3 Feb, 13:30"));
        // Up to one step is only how the steps lie.
        expect(notesOf(answered(over(long()), from(at(13, 15))))).toEqual([QUARTERS, STEPS]);
        // It is less than the last 30 days, which are then not named.
        expect(notesOf(answered(over(long({ firstSeenS: TO_S - 40 * DAY_S })), from(at(14, 0))))).toEqual([drawnFrom("14:00:00"), QUARTERS, STEPS]);
      });

      test("nothing in the part that is still kept says nothing of the part before it", () => {
        const NOTHING_FROM = "Nothing was recorded from 13:30:00 on, and what is older is no longer kept.";
        expect(answered(over(long()), from(at(13, 30), nulls))).toMatchObject({ empty: NOTHING_FROM, parts: [], charts: [] });
        const { charts } = answered(over(long({ enginePort: 8000 })), (ask, place) => (place === 4 ? from(at(13, 30), nulls)(ask) : answerTo(ask)));
        expect(charts.map(({ text }) => text)).toEqual(["", "", "", "", NOTHING_FROM]);
      });

      test("an answer for all of the time without a value says that nothing was recorded", () => {
        expect(answered(over(long()), (ask) => answerTo(ask, nulls(ask))).empty).toBe(NOTHING);
        expect(answered(over(long()), from(at(13, 15), nulls)).empty).toBe(NOTHING);
        // Empty because none of it was over yet: that is no time from long ago.
        expect(answered(over(run(going)), (ask) => answerTo(ask, nulls(ask), { t: [], toS: ask.fromS })).empty).toBe(NOTHING);
      });
    });

    test("a limit is the one set now, and of the run's own cards", () => {
      const limits = (gpus, cards) => Object.fromEntries(over(run({ cards, enginePort: 8000 }), { now: summary({ gpus }) })(new Map()).charts.map((chart) => [chart.id, chart.limits]));
      const other = card(1, { powerLimitW: 250 });
      expect(limits([card(0), other], [0])).toEqual({
        busy: [],
        mem: [{ card: null, value: 48 * GIB, label: "Capacity 48 GiB, the limit set now" }],
        power: [{ card: null, value: 300, label: "Limit 300 W, the limit set now" }],
        temp: [{ card: null, value: 90, label: "Slows down at 90 °C, the limit set now" }],
        tokens: [],
      });
      expect(limits([card(0), other], [0, 1]).power).toEqual([
        { card: 0, value: 300, label: "GPU 0: limit 300 W, the limit set now" }, { card: 1, value: 250, label: "GPU 1: limit 250 W, the limit set now" },
      ]);
      expect(limits([card(0, { powerLimitW: null })], [0]).power).toEqual([]);
      expect(over(run(), { now: null })(new Map()).charts.flatMap((chart) => chart.limits)).toEqual([]);
    });

    test("a limit holds for all cards of a chart only when each of them is there and has it", () => {
      const powerOf = (gpus, cards) => over(run({ cards }), { now: summary({ gpus }) })(new Map()).charts[2].limits;
      const own = [{ card: 0, value: 300, label: "GPU 0: limit 300 W, the limit set now" }];
      // One of its cards is gone from the summary, or its limit is not known.
      expect(powerOf([card(0)], [0, 1])).toEqual(own);
      expect(powerOf([card(0), card(1, { powerLimitW: null })], [0, 1])).toEqual(own);
      expect(powerOf([], [0, 1])).toEqual([]);
      expect(powerOf([card(0), card(1)], [0, 1])).toEqual([{ card: null, value: 300, label: "Limit 300 W, the limit set now" }]);
    });

    test("what is told of a chart is what the page draws one from, but for the cursor", () => {
      const now = summary({
        gpus: [card(0), card(1, { powerLimitW: 250 })],
        holders: { atMs: TO_S * 1000, list: [holder("c:later", [1], { engine: "Other engine", enginePort: 8000 })] },
      });
      const { charts } = answered(over(run({ enginePort: 8000 }), { now }));
      const inputs = charts.map((chart) => chartInput(panelForSeries(chart.series), chart));
      expect(inputs.map(({ series }) => series.map(({ key }) => key))).toEqual(charts.map(({ keys }) => keys));
      expect(inputs[2].limits).toEqual([{ value: 300, label: "" }]);
      // The engine that has the port now is not the run's.
      expect(legendFor(panelForSeries("engines.out"), charts[4]).map(({ label }) => label)).toEqual(["vLLM · example-model-70b"]);
      // The charts of the covered tab have another cursor.
      expect(new Set(charts.map(({ sync }) => sync))).toEqual(new Set(["host-monitor-detail"]));
      for (const { syncKey } of inputs) expect(syncKey).not.toBe("host-monitor-detail");
    });
  });

  describe("since a card's last release", () => {
    const released = (overrides = {}) => run({ cards: [1], lastSeenS: at(14, 24), endedAtS: at(14, 24, 10), ...overrides });
    const told = (runs, now = summary()) => (history) => cardDetail(1, { summary: now, runs, range: RANGE, history });
    const since = (runs, now) => (history) => sectionOf(told(runs, now)(history), "time");
    const usual = answer([released()]);

    test("one request for its four lines, from the first whole minute after the release to now", () => {
      const { sections } = told(usual)(new Map());
      expect(sections.map(({ id }) => id)).toEqual(["holders", "release", "time", "margins", "runs"]);
      const section = since(usual)(new Map());
      expect(section).toMatchObject({ heading: "Since its last release", empty: "", parts: [], rows: [], link: null });
      expect(section.asks).toEqual([
        { id: expect.any(String), keys: ["gpu.1.util", "gpu.1.mem", "gpu.1.power", "gpu.1.temp"], fromS: at(14, 25), toS: at(14, 31), final: false, refreshMs: 60_000 },
      ]);
      expect(section.charts.map(({ id, keys, ask, state, sync }) => [id, keys, ask, state, sync])).toEqual(
        [["busy", "util"], ["mem", "mem"], ["power", "power"], ["temp", "temp"]].map(([id, name]) => [
          id, [`gpu.1.${name}`], section.asks[0].id, "loading", "host-monitor-detail",
        ]),
      );
      expect(section.charts[2].limits).toEqual([{ card: null, value: 300, label: "Limit 300 W, the limit set now" }]);
      // Released with the beginning of a minute: that one is whole.
      expect(since(answer([released({ endedAtS: at(14, 24) })]))(new Map()).asks[0].fromS).toBe(at(14, 24));
    });

    test("the mean and the highest value are the server's, never worked out here", () => {
      const figures = { "gpu.1.util": [3, 40], "gpu.1.mem": [2 * GIB, 6 * GIB], "gpu.1.power": [31, 95], "gpu.1.temp": [38, 52] };
      // The points say something else.
      const make = (ask) => ({
        ...answerTo(ask),
        series: ask.keys.map((key) => ({ key, avg: [1, 2], figures: { avg: figures[key][0], max: figures[key][1], coveredS: 300 } })),
      });
      const section = answered(since(usual), make);
      expect(section.parts).toEqual([{
        heading: "",
        facts: [
          { id: "busy", label: "GPU busy", text: "average 3%, peak 40%", detail: "" },
          { id: "mem", label: "GPU memory", text: "average 2 GiB, peak 6 GiB", detail: "" },
          { id: "power", label: "Power", text: "average 31 W, peak 95 W", detail: "" },
          { id: "temp", label: "Temperature", text: "average 38 °C, peak 52 °C", detail: "" },
        ],
        notes: [],
      }]);
      expect(section.charts.map(({ state }) => state)).toEqual(Array(4).fill("drawn"));
    });

    test("figures that are not there are not known, and never 0", () => {
      const section = answered(since(usual), (ask) => answerTo(ask, { "gpu.1.temp": null }));
      expect(factsOf(section)).toMatchObject({ busy: "average 5%, peak 7%", temp: "not known" });
      expect(statesOf(section).at(-1)).toEqual(["temp", "nothing"]);
      // Points without figures: they are not worked out from the points.
      const bare = answered(since(usual), (ask) => {
        const { series, ...rest } = answerTo(ask);
        return { ...rest, series: series.map((line) => ({ ...line, figures: null })) };
      });
      expect(Object.values(factsOf(bare))).toEqual(Array(4).fill("not known"));
    });

    test("less than 90 % of the time that was answered: how much was read", () => {
      const read = (coveredS) => {
        const section = answered(since(usual), (ask) => {
          const { series, ...rest } = answerTo(ask);
          return { ...rest, series: series.map((line, place) => (place === 0 ? { ...line, figures: { ...line.figures, coveredS } } : line)) };
        });
        return section.parts[0].facts.map(({ detail }) => detail);
      };
      // Asked until 14:31, answered until 14:30: five minutes.
      expect(read(0.89 * 300)).toEqual(["read for 4 of 5 min", "", "", ""]);
      expect(read(0.9 * 300)).toEqual(["", "", "", ""]);
    });

    test("an older server, quarters only, and nothing at all", () => {
      expect(answered(since(usual), (ask) => without(answerTo(ask)))).toMatchObject({
        empty: "Its figures since then are not here yet: the server answers history only up to now.", parts: [], asks: [], charts: [],
      });
      expect(notesOf(answered(since(usual), (ask) => answerTo(ask, {}, { stepS: 900 })))).toEqual([QUARTERS, BEFORE_RELEASE]);
      const nothing = answered(since(usual), (ask) => answerTo(ask, Object.fromEntries(ask.keys.map((key) => [key, null]))));
      expect(nothing).toMatchObject({ empty: NOTHING, parts: [], charts: [] });
      expect(nothing.asks.length).toBe(1);
    });

    test("in quarters of an hour the first step can begin before the release, which is said only then", () => {
      const said = (own, stepS) => notesOf(answered(since(answer([released(own)])), (ask) => answerTo(ask, {}, { stepS })));
      expect(said({}, 900)).toEqual([QUARTERS, BEFORE_RELEASE]);
      expect(said({}, 60)).toEqual([]);
      // Asked from the beginning of a quarter on: no step has anything from before the release.
      for (const endedAtS of [at(14, 15), at(14, 14, 30)]) {
        expect(said({ firstSeenS: at(14, 5), lastSeenS: at(14, 14, 20), endedAtS }, 900)).toEqual([QUARTERS]);
      }
    });

    test("held now, or no release that is known: no such section, and the one before says why", () => {
      const why = (runs, now) => {
        const { sections } = told(runs, now)(new Map());
        return [sections.some(({ id }) => id === "time"), sections.find(({ id }) => id === "release").empty];
      };
      expect(why(usual, summary({ holders: { atMs: TO_S * 1000, list: [holder("c:new", [1])] } }))).toEqual([false, "Held now"]);
      expect(why(answer([]))).toEqual([false, "No release in this range"]);
      expect(why(usual, summary({ holders: null }))).toEqual([false, "Not known now"]);
      expect(why(null)).toEqual([false, "Not known now"]);
      const open = answer([released(), run({ ...going, id: "c:open", cards: [1] })]);
      expect(why(open)).toEqual([false, "Not known now: a run that held this card has no end yet, and when it let the card go is not told."]);
      expect(why(usual)).toEqual([true, ""]);
      // Nor on a page that draws no charts.
      expect(told(usual)(null).sections.map(({ id }) => id)).toEqual(["holders", "release", "margins", "runs"]);
    });

    test("in the minute of the release there is nothing to ask for yet", () => {
      const late = answer([released({ lastSeenS: at(14, 29, 30), endedAtS: at(14, 29, 40) })]);
      expect(since(late)(new Map())).toMatchObject({ empty: "The first whole minute since then has not begun yet.", asks: [], charts: [] });
      // Five seconds into the next one.
      const [ask] = since(late, summary({ atMs: (TO_S + 5) * 1000 }))(new Map()).asks;
      expect([ask.fromS, ask.toS]).toEqual([TO_S, TO_S + 60]);
    });

    test("a release that nobody saw counts from when the run was found gone, which is said", () => {
      const section = since(answer([released({ lastSeenS: at(14, 21), endedUnseen: true })]))(new Map());
      expect(section.asks[0].fromS).toBe(at(14, 25));
      expect(notesOf(section)).toEqual(["Nobody saw the release itself: this counts from when the run was found gone."]);
      // Also where nothing was recorded since then.
      const nothing = answered(since(answer([released({ lastSeenS: at(14, 21), endedUnseen: true })])), (ask) => answerTo(ask, Object.fromEntries(ask.keys.map((key) => [key, null]))));
      expect([nothing.empty, notesOf(nothing)]).toEqual([NOTHING, ["Nobody saw the release itself: this counts from when the run was found gone."]]);
    });

    test("figures of an older answer after a failed request say until when they reach, as each chart does", () => {
      const tell = since(usual);
      const [ask] = tell(new Map()).asks;
      const section = tell(new Map([[ask.id, sent(ask, { failed: true, answer: answerTo(ask, {}, { toS: at(14, 27) }) })]]));
      const stale = `${FAILED_UNTIL} 14:27:00.`;
      expect(factsOf(section).busy).toBe("average 5%, peak 7%");
      expect(notesOf(section)).toEqual([stale]);
      expect(section.charts.map((chart) => [chart.state, chart.stale])).toEqual(Array(4).fill(["drawn", stale]));
    });

    test("a server that ignores spans has no figures since then, and is not asked for them", () => {
      const { sections } = cardDetail(1, { summary: summary(), runs: usual, range: RANGE, history: new Map(), spansIgnored: true });
      expect(sections.find(({ id }) => id === "time")).toMatchObject({
        empty: "Its figures since then are not here yet: the server answers history only up to now.", asks: [], charts: [],
      });
    });

    describe("while the lists have shown a holder whose end the runs do not have yet", () => {
      const WAITS = "Waiting for the record of its newest release.";
      const lastHeld = (atS, ...ids) => ({ ids, atMs: atS * 1000 + 400 });
      const shown = (runs, held, history = new Map()) => {
        const { sections } = cardDetail(1, { summary: summary(), runs, range: RANGE, history, lastHeld: held });
        return Object.fromEntries(sections.map((section) => [section.id, section]));
      };
      const newer = (overrides = {}) => run({ id: "c:new", ref: OTHER_REF, cards: [1], firstSeenS: at(14, 26), lastSeenS: at(14, 27, 5), endedAtS: at(14, 27, 10), ...overrides });

      test("no older release is taken for the newest: both sections wait, and nothing is asked for", () => {
        for (const runs of [usual, answer([])]) {
          const { release, time } = shown(runs, lastHeld(at(14, 27), "c:new"));
          expect([release.empty, release.rows]).toEqual([WAITS, []]);
          expect(time).toMatchObject({ empty: WAITS, parts: [], asks: [], charts: [] });
        }
        // Nor on a page that draws no charts.
        const { release, time } = shown(usual, lastHeld(at(14, 27), "c:new"), null);
        expect([release.empty, time]).toEqual([WAITS, undefined]);
      });

      test("an end from before that list is of an earlier run with the same id", () => {
        expect(shown(usual, lastHeld(at(14, 27), "c:one")).time.empty).toBe(WAITS);
        // Found gone within the second of the list: the runs have whole seconds.
        expect(shown(usual, lastHeld(at(14, 24, 10), "c:one")).time.asks.length).toBe(1);
      });

      test("once the runs have the end of everyone who was on it, it counts from there", () => {
        const both = lastHeld(at(14, 27), "c:new", "c:beside");
        expect(shown(answer([released(), newer()]), both).time.empty).toBe(WAITS);
        const { release, time } = shown(answer([released(), newer(), newer({ id: "c:beside" })]), both);
        expect(release.rows.length).toBe(1);
        expect(time.asks[0].fromS).toBe(at(14, 28));
      });

      describe("in an answer that was cut", () => {
        const LEFT_OUT = "None among the runs that were answered; the server left some out.";
        const cut = (...runs) => answer(runs, { truncated: true });
        const told = (runs, held) => {
          const { release, time } = shown(runs, held);
          return [release.empty, release.rows.length, time?.empty, time?.asks.length];
        };

        test("a holder that is not in it is not waited for, and no older run is its release", () => {
          const held = lastHeld(at(14, 27), "c:new");
          for (const runs of [cut(released()), cut()]) expect(told(runs, held)).toEqual([LEFT_OUT, 0, undefined, undefined]);
          // The run with its id ended before that list: it is an earlier one.
          expect(told(cut(released()), lastHeld(at(14, 27), "c:one"))).toEqual([LEFT_OUT, 0, undefined, undefined]);
          // One of two is missing.
          expect(told(cut(released(), newer()), lastHeld(at(14, 27), "c:new", "c:beside"))).toEqual([LEFT_OUT, 0, undefined, undefined]);
          // The same answer without a cut can still get it.
          for (const runs of [usual, answer([])]) expect(told(runs, held)).toEqual([WAITS, 0, WAITS, 0]);
        });

        test("a holder that is in it without an end is waited for", () => {
          // The lists can know of a card of a run before the runs do.
          const open = newer({ ...going, cards: [0] });
          expect(told(cut(released(), open), lastHeld(at(14, 27), "c:new"))).toEqual([WAITS, 0, WAITS, 0]);
          expect(told(cut(released(), open), lastHeld(at(14, 27), "c:new", "c:beside"))).toEqual([WAITS, 0, WAITS, 0]);
          // Once its end is there, it counts from it.
          expect(shown(cut(released(), newer()), lastHeld(at(14, 27), "c:new")).time.asks[0].fromS).toBe(at(14, 28));
        });
      });

      test("a holder that was seen last before the runs' answer begins had ended by then", () => {
        expect(shown(usual, lastHeld(TO_S - 1000, "c:long-ago")).time.asks[0].fromS).toBe(at(14, 25));
        expect(shown(answer([]), lastHeld(TO_S - 1000, "c:long-ago")).release.empty).toBe("No release in this range");
      });
    });
  });

  describe("when to ask", () => {
    const ask = (overrides = {}) => ({ id: "a", keys: ["gpu.0.util"], fromS: at(14, 18), toS: at(14, 24), final: true, refreshMs: 60_000, ...overrides });
    const due = (wanted, last, afterMs) => askDue(wanted, last && sent(wanted, last), { nowMs: afterMs, intervalMs: 5000 });

    test("what was never asked for at once, and a run that ended only once", () => {
      expect(due(ask(), undefined, 0)).toBe(true);
      expect(due(ask(), {}, 3_600_000)).toBe(false);
    });

    test("a run that goes on at its pace, with half an interval of slack", () => {
      const open = ask({ final: false });
      expect([due(open, {}, 57_499), due(open, {}, 57_500)]).toEqual([false, true]);
    });

    test("once more when a run that went on is over, and again at the pace after a failure", () => {
      expect(due(ask(), { ask: ask({ final: false }) }, 1)).toBe(true);
      expect(due(ask(), { ask: ask({ toS: at(14, 23) }) }, 1)).toBe(true);
      expect([due(ask(), { failed: true }, 1), due(ask(), { failed: true }, 60_000)]).toEqual([false, true]);
    });
  });
});
