import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { ACTION_DESCRIPTIONS } from "./feature-guide";
import {
  ASKING_TEXT, DECIDING_TEXT, LIST_COLUMNS, LOOK_AGAIN, LOOK_OLD_MS, TITLE,
  buttonsFor, decisionView, detailView, groundView, laterView, listView, pauseOf, resultView,
  serviceDownText, servicePreview, toastFor, trailRows,
} from "./host-services";

// A moment of one day, in the time zone of the test.
const at = (hour, minute, second = 0) => new Date(2026, 1, 3, hour, minute, second).getTime();
const NOW = at(14, 2, 10);
const SINCE = at(13, 50);
const SINCE_TEXT = "13:50:00";
const ID = "6b1f0c9e2d7a4835b0c1d2e3f4a59687";

const told = (state, overrides = {}) => ({ state, sinceMs: SINCE, reason: null, source: "unit", confirmedAtMs: at(14, 2), ...overrides });
const UNKNOWN = { state: "unknown", sinceMs: null, reason: null, source: null, confirmedAtMs: null };
const service = (overrides = {}, states = {}) => ({
  name: "chat-large", revision: "9f2c41d07ab3", engine: "vLLM", model: "example-org/example-model-70b", cards: [4], container: "5f0c2a91be37",
  states: { definition: told("should-run", { source: "definition" }), instance: told("running"), model: told("ready"), intake: UNKNOWN, ...states },
  operations: [], deciding: false, look: [], asked: null, ...overrides,
});
const operation = (verb, state, overrides = {}) => ({
  id: ID, verb, state, beganAtMs: at(14, 1), endedAtMs: state === "going" ? null : at(14, 1, 47), reason: null, ...overrides,
});
const MAY = { act: true, whyNot: null };
const answer = (list, overrides = {}) => ({
  atMs: NOW, mode: "act", state: "ok", code: null, failingSinceMs: null, toldAtMs: NOW, list, may: MAY, ...overrides,
});
const one = (own, overrides = {}) => ({ ...answer(undefined), service: own, trail: [], trailCut: false, ...overrides });
const paused = (overrides = {}) => ({ intervalMs: 5000, paused: { switchSinceMs: null, fileSinceMs: null, file: "none", stillOpen: [], ...overrides } });
const BY_FILE = paused({ file: "present", fileSinceMs: SINCE });
const UNCHECKED = paused({ file: "unknown", fileSinceMs: SINCE });
const FIRST_LOOK = paused({ file: "unknown" });
const BY_SWITCH = { ...paused({ switchSinceMs: SINCE }), quiet: true };

// Every text of an output. None may show what is missing as a word of the language, nor a 0
// that nobody counted; the card 0 and the clock have theirs.
function textsOf(value) {
  if (typeof value === "string") return [value];
  if (value === null || typeof value !== "object") return [];
  return Object.values(value).flatMap(textsOf);
}
function clean(output) {
  for (const text of textsOf(output)) {
    expect(text).not.toMatch(/\bnull\b|undefined|NaN|\[object/);
    expect(text.replaceAll("GPU 0", "")).not.toMatch(/(^|[\s(])0([\s.,)]|$)/);
  }
  return output;
}

const sectionOf = ({ sections }, id) => sections.find((section) => section.id === id);
const factsOf = (section) => section.parts.flatMap(({ facts }) => facts);
const notesOf = (section) => section.parts.flatMap(({ notes }) => notes);
const detail = (own, options = {}, overrides = {}) => clean(detailView(one(own, overrides), { nowMs: NOW, ...options }));

const STATE_ROWS = [
  ["definition", "should-run", null, "Should run", "It should run, since 13:50:00.", "It should run."],
  ["definition", "should-be-off", null, "Should be off", "It should be off, since 13:50:00, until somebody starts it.", "It should be off, until somebody starts it."],
  ["definition", "taken-out", null, "Taken out", "The host's operator has taken this service out: it cannot be started, and only the operator puts it back.", null],
  ["definition", "unknown", null, "Definition not known", "Whether it should run is not known.", null],
  ["instance", "starting", null, "Starting", "Starting since 13:50:00.", "Starting."],
  ["instance", "running", null, "Running", "Running since 13:50:00.", "Running."],
  ["instance", "ending", null, "Ending", "Ending since 13:50:00.", "Ending."],
  ["instance", "ended", null, "Ended", "Ended at 13:50:00.", "Ended."],
  ["instance", "ended", "never-started", "Not started", "It was not started since the host keeps a record.", null],
  ["instance", "ended", "host-restarted", "Not running", "Not running since the host was started anew.", null],
  ["instance", "failed", "exited", "Failed", "Failed at 13:50:00: its program ended by itself.", "Failed: its program ended by itself."],
  ["instance", "unknown", null, "Instance not known", "Whether it runs is not known.", null],
  ["model", "not-loaded", null, "No model loaded", "No model is loaded.", null],
  ["model", "loading", null, "Model loading", "The model is being loaded since 13:50:00.", "The model is being loaded."],
  ["model", "ready", null, "Model ready", "The model is ready since 13:50:00.", "The model is ready."],
  ["model", "unloading", null, "Model unloading", "The model is being unloaded.", null],
  ["model", "failed", "out-of-memory", "Model failed", "The model could not be loaded: there was not enough memory.", null],
  ["model", "unknown", null, "Model not known", "Whether the model is loaded is not known.", null],
  ["intake", "off", null, "Takes no requests", "It takes no requests.", null],
  ["intake", "on", null, "Takes requests", "It takes requests.", null],
  ["intake", "finishing", null, "Finishing requests", "It takes no new requests and finishes those it has.", null],
  ["intake", "unknown", null, "Intake not known", "Nothing on this server tells whether requests reach it.", null],
];
const THINGS = ["definition", "instance", "model", "intake"];

const REASON_ROWS = [
  ["host-restarted", "the host was started anew"],
  ["start-timeout", "it did not get ready in time"],
  ["exited", "its program ended by itself"],
  ["out-of-memory", "there was not enough memory"],
  ["image-missing", "its image is not on the server"],
  ["model-missing", "its model is not on the server"],
  ["model-failed", "the model could not be loaded"],
  ["stop-timeout", "it did not end in time"],
  ["stopped", "it was stopped before it was ready"],
  ["not-known", "the reason is not known"],
  [null, "the reason is not known"],
  ["a-newer-word", "the reason is not known"],
  ["constructor", "the reason is not known"],
];

describe("the four things of a service", () => {
  const textIn = (thing, state) => factsOf(sectionOf(detail(service({}, { [thing]: state })), "service-state")).find(({ id }) => id === thing);
  const nameIn = (thing, state) => clean(listView(answer([service({}, { [thing]: state })]), { nowMs: NOW })).rows[0].states[THINGS.indexOf(thing)];

  test("each state in the list and in the detail, with its time and without one", () => {
    for (const [thing, state, reason, short, long, without] of STATE_ROWS) {
      const own = told(state, { reason });
      expect([thing, state, nameIn(thing, own), textIn(thing, own).text]).toEqual([thing, state, short, long]);
      expect(textIn(thing, { ...own, sinceMs: null }).text).toBe(without ?? long);
    }
  });

  test("a word that is not known, and a thing that is not there, read as not known", () => {
    for (const [thing, , , short, long] of STATE_ROWS.filter(([, state]) => state === "unknown")) {
      for (const state of [told("a-newer-word"), told("constructor"), undefined]) {
        expect([nameIn(thing, state), textIn(thing, state).text]).toEqual([short, long]);
      }
    }
  });

  test("each reason in its words, and any other as not known", () => {
    for (const [reason, words] of REASON_ROWS) {
      expect(textIn("instance", told("failed", { reason })).text).toBe(`Failed at 13:50:00: ${words}.`);
    }
  });

  test("behind it who says so and when, by the source", () => {
    for (const [source, words] of [
      ["definition", "the definition"], ["unit", "what starts it"], ["launcher", "what starts it"], ["engine", "the engine"], ["gateway", "the gateway"],
      ["note", "a note"], ["driver", "the cards' driver"], ["record", "the host's record"], ["helper", "the host's helper"],
      ["a-newer-word", "a source that is not known"], [null, "a source that is not known"],
    ]) {
      expect(textIn("instance", told("running", { source })).detail).toBe(`${words}, confirmed 14:02:00`);
    }
    expect(textIn("intake", UNKNOWN).detail).toBe("Nothing confirms it");
    expect(textIn("intake", undefined).detail).toBe("Nothing confirms it");
  });
});

describe("the list", () => {
  const view = (own, options = {}) => clean(listView(own, { nowMs: NOW, ...options }));

  test("one line above it and a row per service, in the order of the answer", () => {
    const second = service({ name: "embed-small", cards: [0, 1, 2], model: null }, { instance: told("ended", { reason: "never-started", sinceMs: null }) });
    expect(view(answer([service(), second]))).toEqual({
      state: "shown", line: "Told by the host at 14:02:10.", sentence: "", muted: false,
      rows: [
        {
          key: "chat-large", name: "chat-large", state: "Should run · Running · Model ready · Intake not known",
          states: ["Should run", "Running", "Model ready", "Intake not known"],
          cards: [{ index: 4, label: "GPU 4", mark: "✚", token: "--chart-gpu-4" }],
          model: "vLLM · example-org/example-model-70b", since: SINCE_TEXT, look: "", needsLook: false,
        },
        {
          key: "embed-small", name: "embed-small", state: "Should run · Not started · Model ready · Intake not known",
          states: ["Should run", "Not started", "Model ready", "Intake not known"],
          cards: [0, 1, 2].map((index) => expect.objectContaining({ label: `GPU ${index}` })),
          model: "vLLM", since: "–", look: "", needsLook: false,
        },
      ],
    });
    expect(LIST_COLUMNS.map(([, header]) => header)).toEqual(["Service", "State", "Cards", "Model", "Since", "Look"]);
    for (const [name] of LIST_COLUMNS) expect(Object.keys(view(answer([service()])).rows[0])).toContain(name);
  });

  test("what is not known in a row says so, and a time of another day has its day", () => {
    const [row] = view(answer([service({ engine: null, model: null, cards: [] }, { instance: UNKNOWN })])).rows;
    expect(row).toMatchObject({ model: "not known", since: "not known", cards: [] });
    const old = told("running", { sinceMs: new Date(2026, 1, 2, 9, 0, 5).getTime() });
    expect(view(answer([service({}, { instance: old })])).rows[0].since).toBe("2 Feb 09:00:05");
  });

  test("what needs a look, in the list", () => {
    for (const [look, words] of [
      [["should-run"], "Should run, but does not"],
      [["failed"], "Failed"],
      [["model-failed"], "Model failed"],
      [["should-be-off"], "Runs, but should be off"],
      [["state-not-known"], "State not known"],
      [["a-newer-word"], "Something else needs a look"],
      [["should-be-off", "state-not-known"], "Runs, but should be off · State not known"],
    ]) {
      expect(view(answer([service({ look })])).rows[0]).toMatchObject({ look: words, needsLook: true });
    }
    expect(view(answer([service({ look: undefined })])).rows[0]).toMatchObject({ look: "", needsLook: false });
  });

  const IN_PLACE = [
    ["not-asked-yet", null, "The host was not asked yet."],
    ["no-helper", null, "The host's helper is not there, or not where DeckTerm was told to look, so nothing is known of the services. DeckTerm asks again every 15 seconds."],
    ["not-allowed", null, "DeckTerm may not ask the host's helper. The host's operator gives it that right."],
    ["no-answer", null, "The host's helper gave no answer in time."],
    ["not-understood", null, "The host's helper answered something that DeckTerm does not understand."],
    ["other-version", null, "The host's helper speaks another version than this DeckTerm. One of the two has to be updated."],
    ["helper-error", "internal", "The host's helper reports a fault (internal)."],
    ["helper-error", null, "The host's helper reports a fault."],
    ["a-newer-word", null, "What the host says of its services is not known."],
  ];

  test("nothing defined: the one sentence", () => {
    expect(view(answer([]))).toEqual({
      state: "none", line: "", muted: false, rows: [],
      sentence: "Nothing is defined to run here yet: the host's operator keeps the list of services, and it is empty. What runs on the cards now stands above.",
    });
  });

  test("nothing defined on a server without cards: no word of cards that do not stand there", () => {
    const view = clean(listView(answer([]), { nowMs: NOW, summary: { ...paused(), provider: "none" } }));
    expect([view.state, view.sentence]).toEqual([
      "none", "Nothing is defined to run here yet: the host's operator keeps the list of services, and it is empty.",
    ]);
  });

  test("each state without a list: only its sentence", () => {
    for (const [state, code, sentence] of IN_PLACE) {
      expect(view(answer(null, { state, code, toldAtMs: null }))).toEqual({ state: "unknown", line: "", sentence, muted: false, rows: [] });
    }
  });

  test("each fault with an older list: when it was told, in front, and the rows stay, muted", () => {
    for (const [state, code, sentence] of IN_PLACE) {
      const older = view(answer([service()], { state, code, toldAtMs: at(14, 1, 40) }));
      expect(older).toMatchObject({ state: "older", line: "", sentence: `Last told at 14:01:40. ${sentence}`, muted: true });
      expect(older.rows).toHaveLength(1);
      // Once the server has dropped the list only the sentence is left.
      expect(view(answer(null, { state, code, toldAtMs: at(14, 1, 40) })).sentence).toBe(sentence);
    }
  });

  test("before an answer, and without a newer one from the server", () => {
    const SILENT = "The server does not answer. Trying again.";
    expect(view(null)).toMatchObject({ state: "loading", sentence: "Loading", rows: [] });
    expect(view(null, { failed: true })).toMatchObject({ state: "silent", sentence: SILENT, rows: [] });
    const own = answer([service()]);
    expect(view(own, { failed: true })).toMatchObject({ state: "older", sentence: `Last told at 14:02:10. ${SILENT}`, muted: true });
    // Three intervals of the list, which are 15 seconds or three samples.
    expect(view(own, { nowMs: NOW + 45_000 }).state).toBe("shown");
    expect(view(own, { nowMs: NOW + 45_001 })).toEqual({ state: "silent", line: "", sentence: SILENT, muted: false, rows: [] });
    expect(view(own, { nowMs: NOW + 45_001, summary: { intervalMs: 10_000 } }).state).toBe("shown");
    expect(view(own, { nowMs: NOW + 90_001, summary: { intervalMs: 10_000 } }).state).toBe("silent");
    expect(view(own, { nowMs: null }).line).toBe("Told by the host at 14:02:10.");
  });

  test("a pause by the file: one sentence and no rows, whatever the answer still has", () => {
    const HOST = "The services are not read while the host pauses.";
    const CHECK = "The services are not read until the pause file can be checked.";
    for (const [summary, sentence] of [[BY_FILE, HOST], [UNCHECKED, CHECK], [FIRST_LOOK, CHECK]]) {
      for (const own of [null, answer([service()]), answer(null, { state: "paused" })]) {
        expect(view(own, { summary })).toEqual({ state: "paused", line: "", sentence, muted: false, rows: [] });
      }
    }
    // The answer can know of it before the page does.
    expect(view(answer(null, { state: "paused" }))).toMatchObject({ state: "paused", sentence: HOST });
  });

  test("a pause by the switch leaves the list as it is", () => {
    expect(view(answer([service()]), { summary: BY_SWITCH })).toEqual(view(answer([service()])));
  });
});

describe("which buttons there are", () => {
  const MODES = ["example", "preview", "act"];
  const verbsOf = ({ buttons }) => buttons.map(({ verb }) => verb);

  test("their labels, and their tooltips in the feature guide", () => {
    const { buttons, why } = buttonsFor(service({}, { instance: UNKNOWN }), { mode: "act", may: MAY });
    expect(buttons).toEqual([
      { verb: "start", label: "Start…", tooltip: "service-start" },
      { verb: "stop", label: "Stop…", tooltip: "service-stop" },
      { verb: "restart", label: "Restart…", tooltip: "service-restart" },
    ]);
    expect(why).toBe("");
    for (const { tooltip } of buttons) expect(ACTION_DESCRIPTIONS[tooltip].length).toBeGreaterThan(0);
  });

  test("every combination of the instance, the definition, an operation, an open outcome, a pause, the mode and the right", () => {
    // Whether there is an instance: null where nobody can say.
    const INSTANCES = [
      ["starting", null, true], ["running", null, true], ["ending", null, true],
      ["ended", null, false], ["ended", "never-started", false], ["ended", "host-restarted", false],
      ["failed", "exited", false], ["failed", "stop-timeout", null], ["unknown", null, null], ["a-newer-word", null, null],
    ];
    const RIGHTS = [[MAY, true], [{ act: false, whyNot: "mode" }, false], [{ act: false, whyNot: "role" }, false], [undefined, false]];
    const expected = ({ isThere, definition, going, asked, pause, mayLook }) => {
      if (!mayLook || pause !== null) return [];
      if (going !== null) return going === "stop" ? [] : ["stop"];
      if (asked !== null) return ["stop"];
      if (definition === "taken-out") return isThere === false ? [] : ["stop"];
      if (isThere === null) return ["start", "stop", "restart"];
      if (isThere) return ["stop", "restart"];
      return definition === "should-run" ? ["start", "stop"] : ["start"];
    };
    let count = 0;
    for (const [state, reason, isThere] of INSTANCES)
      for (const definition of ["should-run", "should-be-off", "taken-out", "unknown"])
        for (const going of [null, "start", "stop", "restart"])
          for (const asked of [null, "start", "stop"])
            for (const pause of [null, "file", "unchecked", "first-look", "switch"])
              for (const mode of MODES)
                for (const [may, mayLook] of RIGHTS) {
                  const own = service(
                    { operations: going ? [operation(going, "going")] : [operation("start", "done")], asked: asked && { verb: asked, sinceMs: SINCE } },
                    { definition: told(definition), instance: told(state, { reason }) },
                  );
                  const { buttons, why } = buttonsFor(own, { mode, may, pause, nowMs: NOW });
                  const wanted = expected({ isThere, definition, going, asked, pause, mayLook });
                  const got = verbsOf({ buttons });
                  if (got.join() !== wanted.join() || (got.length === 0 && why === "")) {
                    expect({ state, reason, definition, going, asked, pause, mode, may, got, why }).toEqual({ got: wanted, why: "a sentence" });
                  }
                  count += 1;
                }
    expect(count).toBe(10 * 4 * 4 * 3 * 5 * 3 * 4);
  });

  test("each sentence why there is none, or what limits those that are there", () => {
    const why = (own, options = {}) => clean(buttonsFor(own, { mode: "act", may: MAY, nowMs: NOW, ...options })).why;
    const ended = told("ended");
    for (const [own, options, words] of [
      [service(), { may: { act: false, whyNot: "role" } }, "You can see the services here. Only an owner or administrator who signed in can start or stop them."],
      // Let in by the instance's mode alone, without a sign-in: the same as a person without the role.
      [service(), { may: { act: false, whyNot: "mode" } }, "You can see the services here. Only an owner or administrator who signed in can start or stop them."],
      [service(), { mode: "preview" }, "Starting and stopping are not switched on here. You can look at what would happen."],
      [service(), { pause: "file" }, "The host pauses DeckTerm. Nothing can be started, stopped or looked up until the pause is over. The host's own tools still work."],
      [service(), { pause: "unchecked" }, "The pause file could not be checked, so nothing can be started, stopped or looked up now."],
      [service(), { pause: "first-look" }, "DeckTerm has just started and is looking whether the host pauses. Try again in a few seconds."],
      [service(), { pause: "switch" }, "GPU sampling is paused on this page. A look can make the host ask the cards, so resume first."],
      [service({ operations: [operation("start", "going")] }), {}, "A start is going on since 14:01:00."],
      [service({ operations: [operation("stop", "going", { beganAtMs: null })] }), {}, "A stop is going on."],
      [service({ asked: { verb: "restart", sinceMs: SINCE } }), {}, "The outcome of the last restart is not known yet."],
      [service({}, { definition: told("taken-out"), instance: ended }), {}, "The host has taken this service out."],
      [service(), {}, ""],
    ]) {
      expect(why(own, options)).toBe(words);
    }
    expect(buttonsFor(null, { mode: "act", may: MAY })).toEqual({ buttons: [], why: "" });
  });

  test("the cause of a pause, from the summary and from an answer that knows more", () => {
    for (const [summary, cause] of [
      [null, null], [paused(), null], [BY_FILE, "file"], [paused({ file: "present", fileSinceMs: SINCE, switchSinceMs: SINCE }), "file"],
      [UNCHECKED, "unchecked"], [FIRST_LOOK, "first-look"], [BY_SWITCH, "switch"], [{ quiet: true }, "switch"],
    ]) {
      expect(pauseOf(summary)).toBe(cause);
      expect(pauseOf(summary, "ok")).toBe(cause);
      expect(pauseOf(summary, "paused")).toBe(cause === null || cause === "switch" ? "file" : cause);
    }
  });
});

describe("the detail of a service", () => {
  test("its time is that of the newest thing it shows, which can be newer than the list", () => {
    const line = (states, overrides) => detail(service({ states }), {}, overrides).line;
    const LIST = { toldAtMs: at(14, 1, 50) };
    expect(line({ instance: told("running", { confirmedAtMs: at(14, 1, 58) }), model: told("ready", { confirmedAtMs: at(14, 1, 40) }), definition: UNKNOWN }, LIST)).toBe("Told by the host at 14:01:58.");
    const older = told("running", { confirmedAtMs: at(14, 1, 40) });
    expect(line({ definition: older, instance: older, model: older }, LIST)).toBe("Told by the host at 14:01:50.");
    expect(line({ instance: older }, { toldAtMs: null })).toBe("Told by the host.");
  });

  test("its four sections in their order, with what each has", () => {
    const view = detail(service(), { runRef: "3f9a0c51d2e7" });
    expect([view.state, view.title, view.line, view.sentence, view.muted]).toEqual(["shown", "chat-large", "Told by the host at 14:02:10.", "", false]);
    expect(view.sections.map(({ id, heading }) => [id, heading])).toEqual([
      ["service-state", "State"], ["service-actions", "What can be done"], ["service-about", "What it is"], ["service-trail", "What was done"],
    ]);
    for (const section of view.sections) {
      expect(section.rows).toEqual([]);
      expect(section.parts.length > 0 || section.empty !== "" || (section.buttons ?? []).length > 0).toBe(true);
    }
    expect(factsOf(sectionOf(view, "service-state")).map(({ id, label }) => [id, label])).toEqual([
      ["definition", "Definition"], ["instance", "Instance"], ["model", "Model"], ["intake", "Intake"],
    ]);
    expect(sectionOf(view, "service-actions")).toMatchObject({ empty: "", parts: [], buttons: view.buttons });
    expect(view.buttons.map(({ verb }) => verb)).toEqual(["stop", "restart"]);
    const about = sectionOf(view, "service-about");
    expect(factsOf(about).map(({ id, label, text }) => [id, label, text])).toEqual([
      ["engine", "Engine", "vLLM"], ["model", "Model", "example-org/example-model-70b"], ["cards", "Cards", "GPU 4"], ["revision", "Revision of the definition", "9f2c41d07ab3"],
    ]);
    expect(about.link).toEqual({ text: "Its run", tab: null, detail: { kind: "run", ref: "3f9a0c51d2e7" } });
    expect(view.cards.map(({ index, label }) => [index, label])).toEqual([[4, "GPU 4"]]);
  });

  test("what is not known of it says so, and no way to a run that is not seen", () => {
    const about = sectionOf(detail(service({ engine: null, model: "", cards: [], revision: undefined })), "service-about");
    expect(factsOf(about).map(({ text }) => text)).toEqual(["not known", "not known", "none", "not known"]);
    expect(about.link).toBeNull();
  });

  test("why there is no button stands alone; what limits those that are there stands below them", () => {
    const role = { may: { act: false, whyNot: "role" } };
    expect(sectionOf(detail(service(), {}, role), "service-actions")).toMatchObject({
      empty: "You can see the services here. Only an owner or administrator who signed in can start or stop them.", parts: [], buttons: [],
    });
    const looks = sectionOf(detail(service(), {}, { mode: "preview" }), "service-actions");
    expect([looks.empty, looks.buttons.length, notesOf(looks)]).toEqual([
      "", 2, ["Starting and stopping are not switched on here. You can look at what would happen."],
    ]);
  });

  describe("what needs a look", () => {
    const WHILE = "While a measurement is on, the host refuses both.";
    const TO_DO = "Start it under Defined services, or stop it there to leave it off";
    const notes = (own, overrides) => notesOf(sectionOf(detail(own, {}, overrides), "service-state"));

    test("each of its sentences, with the reason", () => {
      const instance = (state, reason) => ({ instance: told(state, { reason }) });
      for (const [look, states, words] of [
        ["should-run", instance("ended", "host-restarted"), `chat-large should run and does not: the host was started anew, and nothing starts it by itself. ${TO_DO}. ${WHILE}`],
        ["should-run", instance("ended", "exited"), `chat-large should run and does not: its program ended by itself. Nothing starts it by itself. ${TO_DO}. ${WHILE}`],
        ["failed", instance("failed", "start-timeout"), "chat-large should run and has failed: it did not get ready in time. Nothing starts it again by itself."],
        ["model-failed", { model: told("failed", { reason: "out-of-memory" }) }, "chat-large should run, but its model could not be loaded: there was not enough memory."],
        ["should-be-off", {}, "It should be off and still runs. A stop did not finish, or it was started past the host's helper."],
        ["state-not-known", {}, "The host cannot tell the state of this service."],
        ["a-newer-word", {}, "Something else needs a look."],
      ]) {
        expect([look, notes(service({ look: [look] }, states))]).toEqual([look, [words]]);
      }
      expect(notes(service())).toEqual([]);
    });

    test("one that a person stopped needs none: when, by whom, and that it stays off", () => {
      const off = (reason = null) => service({}, { definition: told("should-be-off"), instance: told("ended", { reason }) });
      const stop = { atMs: at(13, 49, 30), verb: "stop", who: "User A", outcome: "done", reason: null };
      expect(notes(off(), { trail: [stop] })).toEqual(["Stopped at 13:50:00 by User A. It stays off until somebody starts it."]);
      for (const trail of [[], [{ ...stop, who: null }], [{ ...stop, outcome: "failed" }], [{ ...stop, verb: "start" }, stop]]) {
        expect(notes(off(), { trail })).toEqual([]);
      }
      expect(notes(off("never-started"), { trail: [stop] })).toEqual([]);
      expect(notes(off(), { trail: [{ ...stop, idle: true }] })).toEqual([]);
      expect(notes(off(), { trail: [{ ...stop, idle: false }] })).toHaveLength(1);
      expect(notes(service(), { trail: [stop] })).toEqual([]);
    });
  });

  test("a name that the host does not define", () => {
    const view = clean(detailView(one(null), { name: "chat-none", nowMs: NOW }));
    expect(view).toMatchObject({ state: "not-defined", title: "chat-none", sentence: "The host defines no service with this name.", buttons: [], sections: [] });
  });

  test("in a pause by the file: the heading, the sentences and the trail", () => {
    const trail = [{ atMs: at(13, 0), verb: "start", who: "User A", outcome: "going", reason: null }];
    for (const [summary, sentence, why] of [
      [BY_FILE, "The services are not read while the host pauses.", "The host pauses DeckTerm. "],
      [UNCHECKED, "The services are not read until the pause file can be checked.", "The pause file could not be checked, "],
      [FIRST_LOOK, "The services are not read until the pause file can be checked.", "DeckTerm has just started "],
    ]) {
      const view = clean(detailView(one(null, { state: "paused", trail }), { name: "chat-large", summary, nowMs: NOW }));
      expect([view.state, view.title, view.sentence, view.buttons]).toEqual(["paused", "chat-large", sentence, []]);
      expect(view.sections.map(({ id }) => id)).toEqual(["service-state", "service-actions", "service-trail"]);
      expect(view.sections[0].empty).toBe(sentence);
      expect(view.sections[1].empty).toStartWith(why);
      expect(factsOf(view.sections[2]).map(({ text }) => text)).toEqual(["Start by User A, going on"]);
    }
  });

  test("a pause by the switch: all of it, and no buttons", () => {
    const view = detail(service(), { summary: BY_SWITCH });
    expect([view.state, view.buttons]).toEqual(["shown", []]);
    expect(sectionOf(view, "service-actions").empty).toStartWith("GPU sampling is paused on this page. ");
  });

  test("a fault: the older one stays, muted; without it the sentence and the trail; before an answer a word", () => {
    const NO_ANSWER = "The host's helper gave no answer in time.";
    expect(detail(service(), {}, { state: "no-answer", toldAtMs: at(14, 2, 5) })).toMatchObject({ state: "older", sentence: `Last told at 14:02:05. ${NO_ANSWER}`, muted: true });
    const without = clean(detailView(one(null, { state: "no-answer" }), { name: "chat-large", nowMs: NOW }));
    expect([without.state, without.sentence, without.sections.map(({ id }) => id)]).toEqual(["unknown", NO_ANSWER, ["service-state", "service-trail"]]);
    expect(clean(detailView(null, { name: "chat-large" }))).toMatchObject({ state: "loading", title: "chat-large", sentence: "Loading", sections: [] });
    expect(clean(detailView(null, { name: "chat-large", failed: true }))).toMatchObject({ state: "silent", sections: [] });
  });
});

const ground = (id, met = true, overrides = {}) => ({ id, met, source: "note", seenAtMs: NOW, cards: [], text: null, ...overrides });
const LEFT_OUT = { seenAtMs: null };

const GROUND_ROWS = [
  ["definition", [], "The definition is complete.", "The definition is not complete, or its image or model is missing.", "Whether the definition is complete could not be checked."],
  ["not-taken-out", [], "It is not taken out.", "The host has taken it out.", "Whether it is taken out is not known."],
  ["not-running", [], "No instance of it is there.", "An instance of it is there.", "Whether an instance is there is not known."],
  ["service-there", [], "There is an instance to end.", "There is no instance to end.", "Whether there is an instance is not known."],
  ["no-operation", [], "Nothing else is being done with it.", "A start of it is going on since 14:01:00.", "Whether something is being done with it is not known."],
  ["cards-note", [0, 1], "No card of this server is taken for a measurement.", "GPU 0 and GPU 1 are taken for a measurement.", "Whether cards are taken for a measurement could not be read."],
  ["measuring-note", [], "The measuring side says that nothing of it runs.", "The measuring side says that it is running something.", "What the measuring side says could not be read, or is too old."],
  ["measuring-over", [], "Every measurement that began is over, and the cards were given free.", "A measurement began and is not told as over, or the cards were not given free.", "Whether the last measurement is over is not known."],
  ["host-window", [], "The host's operator has no window now.", "The host's operator has a window now.", "Whether the host's operator has a window is not known."],
  ["cards-taken-for-it", [5], "The cards can be taken for it.", "GPU 5 is taken by somebody else.", "The host cannot take the cards for a service."],
  ["cards-idle", [4], "GPU 4 is free by the driver's own list.", "Somebody holds GPU 4.", "The cards were asked and gave no usable answer."],
];

describe("the grounds", () => {
  const going = { verb: "start", beganAtMs: at(14, 1) };
  const view = (own, options = {}) => clean(groundView(own, { verb: "start", going, nowMs: NOW, ...options }));

  test("each of the table: met, not met, not known", () => {
    for (const [id, cards, met, notMet, notKnown] of GROUND_ROWS) {
      const own = (value) => view(ground(id, value, { cards }));
      expect(own(true)).toEqual({ id, mark: "met", word: "Met", text: met, behind: ["a note, seen 14:02:10"], isSpoken: true });
      expect(own(false)).toMatchObject({ mark: "not-met", word: "Not met", text: notMet });
      expect(own(null)).toMatchObject({ mark: "not-known", word: "Not known", text: notKnown, behind: ["a note, seen 14:02:10"] });
    }
  });

  test("a stop in the middle of another operation says that it ends that too", () => {
    expect(view(ground("no-operation"), { verb: "stop" }).text).toBe("A start of it is going on since 14:01:00. The stop would end that too.");
    expect(view(ground("no-operation"), { verb: "stop", going: null }).text).toBe("Nothing else is being done with it.");
  });

  test("not looked at is not the same as not known: it has no time, and says that it was meant", () => {
    for (const [id] of GROUND_ROWS) {
      const own = view(ground(id, null, LEFT_OUT));
      expect(own).toMatchObject({ mark: "not-looked-at", word: "Not looked at", behind: [], isSpoken: true });
      expect(own.text).toBe(
        id === "cards-idle"
          ? "The cards were left alone on purpose. The host asks them only when nothing else stands against it, and never while a measurement is on."
          : "The host left this out on purpose, as the start is refused already.",
      );
    }
    expect(view(ground("host-window", null, LEFT_OUT), { verb: "stop" }).text).toBe("The host left this out on purpose, as the stop is refused already.");
  });

  test("cards in a sentence: one, two, three, and none that is named", () => {
    const text = (id, met, cards) => view(ground(id, met, { cards })).text;
    expect(text("cards-note", false, [0])).toBe("GPU 0 is taken for a measurement.");
    expect(text("cards-idle", true, [0, 1, 2])).toBe("GPU 0, GPU 1 and GPU 2 are free by the driver's own list.");
    expect(text("cards-note", false, [])).toBe("Cards are taken for a measurement.");
    expect(text("cards-taken-for-it", false, [])).toBe("Its cards are taken by somebody else.");
    expect(text("cards-idle", true, [])).toBe("The cards are free by the driver's own list.");
    expect(text("cards-idle", false, [])).toBe("Somebody holds the cards.");
  });

  test("another operation that is not told, and one without its time", () => {
    const text = (own) => view(ground("no-operation", false), { going: own }).text;
    expect(text(null)).toBe("Something else is being done with it.");
    expect(text({ verb: "restart", beganAtMs: null })).toBe("A restart of it is going on.");
  });

  test("the host's own text stands behind its words, and is the sentence of a ground that is not known here", () => {
    const text = "no exclusive mark exists yet";
    expect(view(ground("cards-taken-for-it", null, { text })).behind).toEqual(["a note, seen 14:02:10", `The host says: ${text}`]);
    for (const [met, word] of [[true, "Met"], [false, "Not met"], [null, "Not known"]]) {
      expect(view(ground("room-is-cool", met, { text }))).toEqual({
        id: "room-is-cool", mark: met === null ? "not-known" : word.toLowerCase().replace(" ", "-"), word,
        text: `The host says: ${text}`, behind: ["a note, seen 14:02:10"], isSpoken: true,
      });
    }
  });

  test("one that is not known here and has no text has no words", () => {
    for (const text of [null, "", "  ", undefined]) {
      for (const id of ["room-is-cool", "constructor"]) {
        expect(view(ground(id, true, { text }))).toMatchObject({
          isSpoken: false,
          text: `The host has a condition that this DeckTerm does not know (${id}). Nothing can be started from here until DeckTerm knows it.`,
        });
      }
    }
  });

  test("a source that is not known here", () => {
    expect(view(ground("definition", true, { source: "a-newer-word" })).behind).toEqual(["a source that is not known, seen 14:02:10"]);
  });
});

describe("a preview", () => {
  const effect = (overrides = {}) => ({ cards: [4], endsRequests: null, usualMs: null, ...overrides });
  const decision = (would, grounds = [ground("definition")], own = {}) => ({ would, grounds, effect: effect(own) });
  const NOTHING = decision("nothing", []);
  const preview = (decisions, own = service({}, { instance: told("ended") })) => ({
    name: "chat-large", atMs: NOW, id: ID, validForMs: 60_000, service: own, decisions: { start: NOTHING, stop: NOTHING, restart: NOTHING, ...decisions },
  });
  const look = (verb, own, given, options = {}) => clean(servicePreview(preview({ [verb]: own }, given), verb, { mode: "act", mayAct: true, nowMs: NOW + 1000, ...options }));
  const OFF = service({}, { instance: told("ended") });
  const RUNS = service();
  const TAKEN_OUT = service({}, { definition: told("taken-out") });

  test("the heading and the button of each verb", () => {
    for (const [verb, heading, label] of [
      ["start", "What a start of chat-large would do", "Start chat-large now"],
      ["stop", "What a stop of chat-large would do", "Stop chat-large now"],
      ["restart", "What a restart of chat-large would do", "Restart chat-large now"],
    ]) {
      const view = look(verb, decision("begin"), RUNS);
      expect([view.heading, view.act]).toEqual([heading, { isThere: true, label, verb, id: ID }]);
      expect(view.instead).toBeNull();
    }
  });

  test("the effect when it would begin", () => {
    const HOW_LONG = "How long it takes is not known.";
    const REQUESTS = "Whether requests are running is not known. They may be cut off.";
    for (const [verb, own, given, effects] of [
      ["start", {}, OFF, ['It would take GPU 4 and load example-org/example-model-70b. From then on it counts as "should run".', HOW_LONG]],
      ["start", { cards: [] }, { ...OFF, model: null }, ['It would load its model. From then on it counts as "should run".', HOW_LONG]],
      ["stop", {}, RUNS, ["It would end chat-large and give GPU 4 back. It will stay off until somebody starts it.", REQUESTS, HOW_LONG]],
      ["stop", { cards: [] }, RUNS, ["It would end chat-large. It will stay off until somebody starts it.", REQUESTS, HOW_LONG]],
      ["stop", { cards: [] }, OFF, ["It does not run. It would only be noted that it stays off until somebody starts it."]],
      ["stop", { cards: [4, 5] }, TAKEN_OUT, ["It would end chat-large and give GPU 4 and GPU 5 back. It stays taken out.", REQUESTS, HOW_LONG]],
      ["restart", {}, RUNS, ["It would end chat-large and start it again. It keeps GPU 4 meanwhile.", REQUESTS, HOW_LONG]],
      ["restart", { cards: [] }, RUNS, ["It would end chat-large and start it again. It keeps GPU 4 meanwhile.", REQUESTS, HOW_LONG]],
    ]) {
      expect([verb, look(verb, decision("begin", undefined, own), given).effect]).toEqual([verb, effects]);
    }
  });

  test("how long it usually takes, and how many requests it would cut off", () => {
    const usual = (verb, usualMs) => look(verb, decision("begin", undefined, { usualMs }), RUNS).effect.at(-1);
    expect(usual("start", 240_000)).toBe("It is usually ready after about 4 min.");
    expect(usual("restart", 45_000)).toBe("It is usually ready after about 45 s.");
    expect(usual("start", 5_400_000)).toBe("It is usually ready after about 1 h 30 min.");
    expect(usual("stop", 15_000)).toBe("It usually takes about 15 s.");
    const requests = (verb, endsRequests) => look(verb, decision("begin", undefined, { endsRequests }), RUNS).effect.at(-2);
    for (const verb of ["stop", "restart"]) {
      expect(requests(verb, 0)).toBe("No request was running at 14:02:10.");
      expect(requests(verb, 1)).toBe("1 request was running at 14:02:10 and would be cut off if it is not finished in time.");
      expect(requests(verb, 3)).toBe("3 requests were running at 14:02:10 and would be cut off if they are not finished in time.");
      expect(requests(verb, null)).toBe("Whether requests are running is not known. They may be cut off.");
    }
  });

  test("nothing would change", () => {
    for (const [verb, words] of [
      ["start", "It runs already. Nothing would change."],
      ["stop", "It does not run. Nothing would change."],
      ["restart", "It does not run, so there is nothing to restart."],
    ]) {
      expect(look(verb, NOTHING, OFF)).toMatchObject({ effect: [words], grounds: [], above: [], act: { isThere: false }, instead: { id: "would", text: "", offer: null } });
    }
  });

  test("it would be refused: how many conditions are not met, and how many were not looked at", () => {
    const first = (...grounds) => look("start", decision("refuse", grounds), OFF).effect;
    const met = (count) => Array.from({ length: count }, () => ground("definition"));
    const [no, unknown, out] = [ground("host-window", false), ground("measuring-note", null), ground("cards-idle", null, LEFT_OUT)];
    expect(first(...met(5), no, unknown, out)).toEqual(["It would be refused. 2 of 8 conditions are not met, and 1 was not looked at:"]);
    expect(first(...met(6), no, unknown)).toEqual(["It would be refused. 2 of 8 conditions are not met:"]);
    expect(first(...met(1), no)).toEqual(["It would be refused. 1 of 2 conditions is not met:"]);
    expect(first(no, out, out)).toEqual(["It would be refused. 1 of 3 conditions is not met, and 2 were not looked at:"]);
    expect(first(no)).toEqual(["It would be refused. 1 of 1 condition is not met:"]);
    expect(first(...met(1), out)).toEqual(["It would be refused. 1 of 2 conditions was not looked at:"]);
    expect(first()).toEqual(["It would be refused."]);
  });

  test("a decision that is none of the three is not understood, and one without its parts is no reason to fail", () => {
    for (const own of [decision("a-newer-word"), undefined, {}]) {
      const view = look("start", own, OFF);
      expect(view.effect).toEqual(["The host's helper answered something that DeckTerm does not understand."]);
      expect(view.act.isThere).toBe(false);
    }
  });

  test("a measurement is said above the grounds, for each of its signs and each verb", () => {
    const MEASUREMENT = {
      id: "measurement", lead: "",
      text: "A measurement is on. Until it is over the host starts, stops and restarts no service, on any card. In an emergency the host's own tools can.",
    };
    for (const verb of ["start", "stop", "restart"]) {
      for (const id of ["cards-note", "measuring-note", "measuring-over", "host-window"]) {
        expect(look(verb, decision("refuse", [ground("definition"), ground(id, false)]), RUNS).above).toEqual([MEASUREMENT]);
        // That it could not be read does not say that one is on.
        expect(look(verb, decision("refuse", [ground(id, null)]), RUNS).above).toEqual([]);
      }
      expect(look(verb, decision("refuse", [ground("definition", false)]), RUNS).above).toEqual([]);
    }
  });

  test("a server without marks says that it cannot start any service yet", () => {
    const noMark = ground("cards-taken-for-it", null, { source: "helper", text: "no exclusive mark exists yet" });
    const NO_MARKS = {
      id: "no-marks", lead: "This server cannot start any service yet.",
      text: "It has no mark that keeps a measurement and a service off each other's cards, and until it has one the host refuses every start. That is a state of the server and no fault of chat-large.",
    };
    expect(look("start", decision("refuse", [noMark]), OFF).above).toEqual([NO_MARKS]);
    expect(look("start", decision("refuse", [ground("cards-note", false), noMark]), OFF).above.map(({ id }) => id)).toEqual(["measurement", "no-marks"]);
    // Marks that somebody has, a ground that was left out, and another verb do not say it.
    for (const [verb, own] of [["start", ground("cards-taken-for-it", false)], ["start", ground("cards-taken-for-it", null, LEFT_OUT)], ["restart", noMark]]) {
      expect(look(verb, decision("refuse", [own]), OFF).above).toEqual([]);
    }
  });

  test("the sentences below all of it", () => {
    const AGAIN = "The host looks at all of this again when you press.";
    const ONLY = "Starting, stopping and restarting are not switched on here: this is only a look.";
    const EXAMPLE = "This is example data. Nothing on this server is started or stopped.";
    const below = (would, mode) => look("start", decision(would), OFF, { mode }).below;
    expect([below("begin", "act"), below("begin", "preview"), below("begin", "example")]).toEqual([[AGAIN], [ONLY], [AGAIN, EXAMPLE]]);
    expect([below("refuse", "act"), below("refuse", "preview"), below("refuse", "example")]).toEqual([[], [ONLY], [EXAMPLE]]);
  });

  test("the operation that is going on is named in its ground", () => {
    const own = service({ operations: [operation("restart", "going")] });
    expect(look("start", decision("refuse", [ground("no-operation", false)]), own).grounds[0].text).toBe("A restart of it is going on since 14:01:00.");
  });

  describe("the button that acts", () => {
    const GROUNDS = [
      ["all met", [ground("definition"), ground("cards-idle")], true],
      ["one not met", [ground("definition"), ground("cards-idle", false)], false],
      ["one not known", [ground("definition"), ground("cards-idle", null)], false],
      ["one not looked at", [ground("definition"), ground("cards-idle", null, LEFT_OUT)], false],
      ["one that is not known here, with a text", [ground("definition"), ground("room-is-cool", true, { text: "the room is cool" })], true],
      ["one that is not known here, without a text", [ground("definition"), ground("room-is-cool")], false],
    ];

    test("is there only when every one of its conditions holds", () => {
      let there = 0;
      for (const verb of ["start", "stop", "restart"])
        for (const would of ["begin", "nothing", "refuse"])
          for (const [name, grounds, groundsHold] of GROUNDS)
            for (const mode of ["example", "preview", "act"])
              for (const mayAct of [true, false])
                for (const ageMs of [0, LOOK_OLD_MS - 1, LOOK_OLD_MS, 600_000]) {
                  const view = look(verb, decision(would, grounds), RUNS, { mode, mayAct, nowMs: NOW + ageMs });
                  const wanted = would === "begin" && groundsHold && mode !== "preview" && mayAct && ageMs < 55_000;
                  expect({ verb, would, name, mode, mayAct, ageMs, isThere: view.act.isThere }).toEqual({ verb, would, name, mode, mayAct, ageMs, isThere: wanted });
                  expect(view.instead === null).toBe(wanted);
                  if (wanted) there += 1;
                }
      expect(there).toBe(3 * 2 * 2 * 2);
    });

    test("what stands in its place", () => {
      const instead = (own, options) => look("start", own, OFF, options).instead;
      const old = { nowMs: NOW + LOOK_OLD_MS };
      expect(instead(decision("begin"), old)).toEqual({ id: "old", text: "", offer: "Look again" });
      expect(instead(decision("begin"), { mode: "preview" })).toEqual({ id: "mode", text: "", offer: null });
      expect(instead(decision("begin"), { mode: "preview", ...old })).toEqual({ id: "mode", text: "", offer: "Look again" });
      expect(instead(decision("begin"), { mayAct: false })).toEqual({
        id: "role", text: "You can see the services here. Only an owner or administrator who signed in can start or stop them.", offer: null,
      });
      expect(instead(decision("begin", GROUNDS[5][1]), {})).toEqual({ id: "no-words", text: "", offer: null });
      expect(instead(decision("begin", GROUNDS[1][1]), {})).toEqual({ id: "not-met", text: "", offer: null });
      expect(instead(decision("refuse", GROUNDS[1][1]), {})).toEqual({ id: "would", text: "", offer: null });
      expect(LOOK_AGAIN).toBe("Look again");
    });

    test("never by an age that is not known, nor by a mode or a right that is not told", () => {
      for (const options of [{ nowMs: null }, { mode: undefined }, { mode: "a-newer-word" }, { mayAct: undefined }, { mayAct: "yes" }]) {
        expect(look("start", decision("begin"), OFF, options).act.isThere).toBe(false);
      }
    });

    test("not when a state in the preview has no words here; one that is told as not known has", () => {
      const UNSPOKEN = "The host tells a state that this DeckTerm does not know. Nothing can be started from here until DeckTerm knows it.";
      for (const thing of THINGS) {
        const newer = service({}, { [thing]: told("a-newer-word") });
        expect(look("stop", decision("begin"), newer)).toMatchObject({ act: { isThere: false }, instead: { id: "no-words", text: UNSPOKEN } });
        expect(look("stop", decision("begin"), service({}, { [thing]: UNKNOWN })).act.isThere).toBe(true);
      }
    });

    test("not without the list of grounds", () => {
      expect(look("start", { would: "begin", effect: effect() }, OFF).act.isThere).toBe(false);
    });
  });

  test("the rules take a name and words, so that something else than a service can be told by them", () => {
    const words = { begin: ["It would reset GPU 2."], nothing: "Nothing would change.", going: null, isSpoken: true };
    const given = { name: "gpu-2", verb: "restart", decision: decision("begin"), words, id: ID, atMs: NOW, mode: "act", mayAct: true, nowMs: NOW };
    expect(clean(decisionView(given))).toMatchObject({
      heading: "What a restart of gpu-2 would do", effect: ["It would reset GPU 2."], act: { isThere: true, label: "Restart gpu-2 now", id: ID }, instead: null,
    });
    expect(decisionView({ ...given, words: { ...words, isSpoken: undefined } }).act.isThere).toBe(false);
  });
});

describe("the result of a press", () => {
  const result = (status, body, options = {}) => clean(resultView({ verb: "start", route: "act", status, body, nowMs: NOW, ...options }));
  const refused = (reason, overrides = {}) => ({ result: "refused", reason, error: "a sentence of the server", decision: null, ...overrides });
  const NOT_KNOWN_YET =
    "The host gave no answer. Whether it began is not known yet. DeckTerm asks for the state and says it here. Do not press again.";

  test("begun, begun already, and nothing to do: the outcome of what has begun is still to come", () => {
    const plain = { offer: null, grounds: [] };
    expect(result(200, { result: "begun", repeated: false, service: service() })).toEqual({ id: "begun", text: "The host has begun it.", isOpen: true, ...plain });
    expect(result(200, { result: "begun", repeated: true, service: service() })).toEqual({
      id: "begun", text: "The host had begun it already with this same look.", isOpen: true, ...plain,
    });
    expect(result(200, { result: "nothing", repeated: false, service: service() })).toEqual({
      id: "nothing", text: "Nothing had to be done: it is so already.", isOpen: false, ...plain,
    });
  });

  test("refused as something changed: the grounds of now, and a new look", () => {
    const decision = { would: "refuse", grounds: [ground("definition"), ground("host-window", false)], effect: { cards: [], endsRequests: null, usualMs: null } };
    const view = result(409, refused("grounds", { decision }));
    expect(view).toMatchObject({ id: "refused", text: "Refused: something changed since you looked. Nothing was started.", offer: "Look again", isOpen: false });
    expect(view.grounds.map(({ word, text }) => [word, text])).toEqual([["Met", "The definition is complete."], ["Not met", "The host's operator has a window now."]]);
    expect(result(409, refused("grounds"), { verb: "stop" }).text).toBe("Refused: something changed since you looked. Nothing was stopped.");
    expect(result(409, refused("grounds"), { verb: "restart" }).text).toBe("Refused: something changed since you looked. Nothing was restarted.");
  });

  test("each refusal, of the helper and of DeckTerm, with what is offered beside it", () => {
    const BUSY = "Something is being decided for this service right now. Try again in a few seconds.";
    const NOT_TAKEN = "DeckTerm did not take this request. Nothing was sent. Look again.";
    for (const [status, reason, text, offer] of [
      [409, "preview-changed", "Refused: it is not any more what you looked at. Look again before you decide.", "Look again"],
      [409, "preview-expired", "This look is older than a minute. Look again.", "Look again"],
      [409, "preview-unknown", "The host's helper was started anew since you looked and does not know this look any more. Nothing was changed. Look again.", "Look again"],
      [409, "preview_unknown", "DeckTerm does not know this look: it was started anew since, or the look was somebody else's. Nothing was sent. Look again.", "Look again"],
      [503, "busy", BUSY, "Look again"],
      [409, "action_under_way", BUSY, "Look again"],
      [403, "may_not_act", "You can see the services here. Only an owner or administrator who signed in can start or stop them.", null],
      [403, "not_switched_on", "Starting and stopping are not switched on here. You can look at what would happen.", null],
      [409, "paused_by_host", "The host pauses DeckTerm. Nothing can be started, stopped or looked up until the pause is over. The host's own tools still work.", null],
      [409, "paused_on_page", "GPU sampling is paused on this page. A look can make the host ask the cards, so resume first.", null],
      [503, "audit_unavailable", "Nothing was sent, because the audit trail could not be read or written. Try again.", "Look again"],
      [404, "off", "The services are switched off on this server. Nothing was sent.", null],
      [404, "unknown_service", "The host defines no service with this name.", null],
      [400, "invalid_name", NOT_TAKEN, "Look again"],
      [400, "invalid_verb", NOT_TAKEN, "Look again"],
      [400, "invalid_preview", NOT_TAKEN, "Look again"],
    ]) {
      for (const route of ["act", "preview"]) {
        expect([reason, result(status, { error: "x", reason }, { route })]).toEqual([reason, { id: "refused", text, offer, grounds: [], isOpen: false }]);
      }
    }
  });

  test("a pause that is not the host's by what the page knows has its own words", () => {
    const body = { error: "x", reason: "paused_by_host" };
    expect(result(409, body, { pause: "unchecked" }).text).toBe("The pause file could not be checked, so nothing can be started, stopped or looked up now.");
    expect(result(409, body, { pause: "first-look" }).text).toBe("DeckTerm has just started and is looking whether the host pauses. Try again in a few seconds.");
    expect(result(409, body, { pause: "file" }).text).toStartWith("The host pauses DeckTerm. ");
  });

  test("too often: a look and an action", () => {
    const body = { error: "x", reason: "rate_limited" };
    expect(result(429, body, { route: "preview" }).text).toBe("Too many looks in a minute. Wait a moment.");
    expect(result(429, body).text).toBe("Too many actions in a minute. Wait a moment.");
  });

  test("a fault in which certainly nothing began has the state's sentence", () => {
    const FAULT = "The host's helper gave no answer in time.";
    expect(result(503, { error: "x", reason: "no-answer" }, { route: "preview" }).text).toBe(FAULT);
    expect(result(503, { error: "x", reason: "no-answer" })).toMatchObject({ id: "refused", text: `${FAULT} Nothing was started.`, isOpen: false });
    expect(result(503, { error: "x", reason: "helper-error", code: "internal" }, { route: "preview" }).text).toBe("The host's helper reports a fault (internal).");
    expect(result(503, { error: "x", reason: "helper-error", code: "busy" }).text).toStartWith("Something is being decided for this service right now.");
    // A word of the helper's that is one of DeckTerm's own refusals too means the helper's.
    expect(result(503, { error: "x", reason: "helper-error", code: "off" }).text).toBe("The host's helper reports a fault (off). Nothing was started.");
  });

  test("an answer that never came, or that says nothing, is not known for an action, and is never a refusal", () => {
    const open = { id: "not-known", text: NOT_KNOWN_YET, offer: null, grounds: [], isOpen: true };
    expect(result(202, { result: "not-known", service: null })).toEqual(open);
    for (const [status, body] of [[null, null], [0, null], [200, {}], [200, null], [500, { error: "x" }], [502, null], [503, { error: "x", reason: "a-newer-word" }]]) {
      expect([status, result(status, body)]).toEqual([status, open]);
    }
    expect(result(null, null, { route: "preview" })).toMatchObject({ id: "refused", text: "The look did not come back. Look again.", offer: "Look again", isOpen: false });
  });

  test("a look that was answered has no result, and a word that is not known is never shown", () => {
    expect(resultView({ verb: "start", route: "preview", status: 200, body: {} })).toBeNull();
    expect(result(409, refused("a-newer-word")).text).toBe("Refused: the reason is not known. Nothing was started.");
    expect(result(409, refused("a-newer-word"), { route: "preview" }).text).toBe("The look was refused: the reason is not known.");
  });

  test("who is not signed in, or has no account that may, reads the page's own words for that", () => {
    expect(result(403, { error: "x", reason: "user_disabled" }).text).toContain("turned off");
    expect(result(401, { error: "x", reason: "unauthenticated" }).text.length).toBeGreaterThan(20);
    expect(result(403, null).text).toStartWith("You can see the services here. ");
  });

  test("a refusal without a reason that is known here has the server's own words, not those about the role", () => {
    const error = "Untrusted origin or missing X-DeckTerm-Request header";
    for (const route of ["act", "preview"]) expect(result(403, { error }, { route })).toMatchObject({ id: "refused", text: error, offer: null });
  });

  test("the two lines before it", () => {
    expect([TITLE, ASKING_TEXT, DECIDING_TEXT]).toEqual(["Defined services", "Asking the host what this would do.", "Asked for. The host is deciding."]);
  });

  describe("later", () => {
    const later = (own, options = {}) => clean(laterView(own, { id: ID, verb: "start", nowMs: NOW, ...options }));
    const ended = (verb, state, overrides) => service({ operations: [operation(verb, state, overrides)] });

    test("it goes on: also where its answer was lost", () => {
      const own = ended("start", "going");
      expect(later(own)).toEqual({ id: "begun", text: "The host has begun it.", isFinal: false });
      expect(later(own, { wasLost: true })).toEqual({ id: "begun", text: "It had begun, at 14:01:00.", isFinal: false });
    });

    test("done", () => {
      const text = (own, options) => later(own, options).text;
      expect(later(ended("start", "done"))).toEqual({ id: "done", text: "It got ready at 14:01:47.", isFinal: true });
      expect(text(ended("restart", "done"), { verb: "restart" })).toBe("Restarted. It got ready at 14:01:47.");
      const stop = ended("stop", "done");
      expect(text(stop, { verb: "stop" })).toBe("Ended at 14:01:47. GPU 4 given back. It stays off until somebody starts it.");
      expect(text(stop, { verb: "stop", cards: [4, 5] })).toBe("Ended at 14:01:47. GPU 4 and GPU 5 given back. It stays off until somebody starts it.");
      expect(text(stop, { verb: "stop", cards: [], isIdle: true })).toBe("Noted: it stays off until somebody starts it.");
      const out = { ...stop, states: { ...stop.states, definition: told("taken-out") } };
      expect(text(out, { verb: "stop" })).toBe("Ended at 14:01:47. GPU 4 given back. It stays taken out.");
    });

    test("failed", () => {
      const text = (verb, reason) => later(ended(verb, "failed", { reason }), { verb }).text;
      expect(text("start", "start-timeout")).toBe("The start failed at 14:01:47: it did not get ready in time.");
      expect(text("restart", null)).toBe("The restart failed at 14:01:47: the reason is not known.");
      expect(text("stop", "stop-timeout")).toBe("The stop failed at 14:01:47: it did not end in time. Its cards may still be in use.");
    });

    test("an outcome that is open, one that did not begin, and one that cannot be told", () => {
      const act = (outcome, atMs = at(14, 1), id = ID) => ({ id, atMs, verb: "start", who: "User A", outcome, reason: null });
      const sent = { wasLost: true, sinceMs: at(14, 1) };
      expect(later(service({ asked: { verb: "start", sinceMs: at(14, 1) } }), sent)).toEqual({ id: "not-known", text: NOT_KNOWN_YET, isFinal: false });
      expect(later(service(), { ...sent, trail: [act("not-begun")] })).toEqual({ id: "not-begun", text: "It did not begin. Nothing was started or ended.", isFinal: true });
      expect(later(service(), { ...sent, trail: [act("refused")] })).toEqual({ id: "not-begun", text: "It did not begin. Nothing was started or ended.", isFinal: true });
      expect(later(service(), { ...sent, trail: [act("done")] })).toEqual({ id: "done", text: "It is done. Look at its state above.", isFinal: true });
      expect(later(service(), { ...sent, trail: [act("failed")] })).toEqual({ id: "failed", text: "It failed. Look at its state above.", isFinal: true });
      expect(later(service(), { ...sent, trail: [act("not-known")] })).toEqual({
        id: "cannot-be-told", text: "Whether it began can no longer be told. Look at its state above.", isFinal: true,
      });
      // One with another look, or that was refused before it was sent, is another press, however near it is.
      for (const outcome of ["not-begun", "refused", "done", "failed", "not-known"]) {
        for (const id of ["0".repeat(32), null]) expect([outcome, later(service(), { ...sent, trail: [act(outcome, at(14, 1), id)] })]).toEqual([outcome, null]);
      }
      // Without the time nobody can tell.
      expect(later(service(), { trail: [act("not-begun")] })).toBeNull();
      expect(later(null)).toBeNull();
      expect(later(ended("start", "done", { id: "0".repeat(32) }))).toBeNull();
    });

    describe("a press without an answer", () => {
      const OTHER = "0".repeat(32);
      const NOT_BEGUN = { id: "not-begun", text: "It did not begin. Nothing was started or ended.", isFinal: true };
      const act = (outcome, atMs, id = ID) => ({ id, atMs, verb: "start", who: "User A", outcome, reason: null });
      const lost = (options = {}, own = service()) =>
        later(own, { wasLost: true, lookedAtMs: at(14, 0, 30), sinceMs: at(14, 1), passedMs: 70_000, trailCut: false, trail: [], ...options });

      test("without a trace it did not begin, but only once 70 seconds have passed", () => {
        expect(lost({ passedMs: 69_999 })).toBeNull();
        expect(lost({ passedMs: null })).toBeNull();
        expect(lost()).toEqual(NOT_BEGUN);
        // What somebody else did in the same moment is another press.
        expect(lost({ trail: [act("done", at(14, 1, 5), OTHER), act("going", at(14, 1), null)] })).toEqual(NOT_BEGUN);
      });

      test("with a trace that is what counts", () => {
        expect(lost({ trail: [act("done", at(14, 1))] })).toMatchObject({ id: "done", isFinal: true });
        expect(lost({ trail: [act("not-known", at(14, 1))] })).toMatchObject({ id: "cannot-be-told", isFinal: true });
        expect(lost({ trail: [act("going", at(14, 1))] })).toBeNull();
        // One that arrived late.
        expect(lost({ trail: [act("refused", at(14, 2, 2))] })).toEqual(NOT_BEGUN);
        expect(lost({ trail: [act("going", at(14, 2, 2))] })).toBeNull();
        expect(lost({}, service({ asked: { verb: "start", sinceMs: at(14, 1) } }))).toMatchObject({ id: "not-known", isFinal: false });
        expect(lost({}, ended("start", "going"))).toMatchObject({ id: "begun", isFinal: false });
      });

      test("a trail that was cut, or that could not be read, cannot tell it unless it reaches back to the look", () => {
        // Not the last word: a later trail can be whole again.
        const CANNOT = { id: "cannot-be-told", text: "Whether it began can no longer be told. Look at its state above.", isFinal: false };
        expect(lost({ trailCut: true })).toEqual(CANNOT);
        expect(lost({ trailCut: undefined })).toEqual(CANNOT);
        expect(lost({ trailCut: true, passedMs: 69_999 })).toBeNull();
        expect(lost({ trailCut: true, trail: [act("done", at(14, 1, 5), OTHER)] })).toEqual(CANNOT);
        expect(lost({ trailCut: true, trail: [act("done", at(14, 1, 5), OTHER), act("done", at(14, 0), OTHER)] })).toEqual(NOT_BEGUN);
      });

      test("nor is it said of a press that was answered", () => {
        expect(lost({ wasLost: false })).toBeNull();
      });
    });
  });
});

describe("the trail", () => {
  const act = (verb, outcome, overrides = {}) => ({ atMs: at(14, 1), verb, who: "User A", outcome, reason: null, ...overrides });
  const text = (own, operations = []) => clean(trailRows([own], { operations, nowMs: NOW }))[0].text;

  test("each outcome in its words, with who and when", () => {
    expect(clean(trailRows([act("start", "done")], { operations: [operation("start", "done")], nowMs: NOW }))).toEqual([
      { key: `${at(14, 1)} start`, when: "14:01:00", text: "Start by User A, done after 47 s" },
    ]);
    expect(text(act("start", "failed", { reason: "start-timeout" }))).toBe("Start by User A, failed: it did not get ready in time");
    expect(text(act("restart", "going"))).toBe("Restart by User A, going on");
    expect(text(act("start", "not-begun"))).toBe("Start by User A, did not begin");
    expect(text(act("start", "not-known"))).toBe("Start by User A, outcome not known");
    expect(text(act("start", "a-newer-word"))).toBe("Start by User A, outcome not known");
    expect(text(act("start", "done", { who: null }), [operation("start", "done")])).toBe("Start, not through this DeckTerm, done after 47 s");
    expect(text(act("stop", "done", { reason: "host-restarted" }))).toBe("Left off by User A");
  });

  test("how long it took by the act's own end, whatever its operation says", () => {
    const ended = (overrides) => act("start", "done", { endedAtMs: at(14, 2, 5), ...overrides });
    expect(text(ended())).toBe("Start by User A, done after 1 min 5 s");
    expect(text(ended(), [operation("start", "done")])).toBe("Start by User A, done after 1 min 5 s");
    expect(text(ended({ who: null }))).toBe("Start, not through this DeckTerm, done after 1 min 5 s");
    // One that is not known leaves it to the operation, and an end before its beginning tells nothing.
    for (const endedAtMs of [null, undefined]) {
      expect(text(ended({ endedAtMs }), [operation("start", "done")])).toBe("Start by User A, done after 47 s");
      expect(text(ended({ endedAtMs }))).toBe("Start by User A, done");
    }
    expect(text(ended({ endedAtMs: at(14, 0) }))).toBe("Start by User A, done");
    // The other outcomes have no length in their words.
    expect(text(act("start", "failed", { reason: "start-timeout", endedAtMs: at(14, 2, 5) }))).toBe("Start by User A, failed: it did not get ready in time");
  });

  test("a stop that found no instance, as the server says it, and by its reason where it does not", () => {
    const stop = (overrides) => text(act("stop", "done", { endedAtMs: at(14, 1, 1), ...overrides }));
    expect(stop({ idle: true })).toBe("Left off by User A");
    expect(stop({ idle: true, who: null })).toBe("Left off, not through this DeckTerm");
    expect(stop({ idle: false })).toBe("Stop by User A, done after 1 s");
    expect(stop({ idle: false, reason: "never-started" })).toBe("Stop by User A, done after 1 s");
    expect(stop({ reason: "never-started" })).toBe("Left off by User A");
    expect(stop({})).toBe("Stop by User A, done after 1 s");
    // Only one that is done, and only a stop.
    expect(text(act("stop", "going", { idle: true }))).toBe("Stop by User A, going on");
    expect(text(act("start", "done", { idle: true }))).toBe("Start by User A, done");
  });

  test("without an end of its own how long it took is told only by its own operation", () => {
    expect(text(act("start", "done"))).toBe("Start by User A, done");
    expect(text(act("start", "done"), [operation("stop", "done"), operation("start", "going")])).toBe("Start by User A, done");
    expect(text(act("start", "done", { atMs: at(13, 0) }), [operation("start", "done")])).toBe("Start by User A, done");
    expect(text(act("start", "done"), [operation("start", "done", { endedAtMs: at(14, 4, 5) })])).toBe("Start by User A, done after 3 min 5 s");
  });

  test("refused: the first ground that was not met, for every ground, and the refusals of a look", () => {
    const refused = (reason) => text(act("stop", "refused", { reason }));
    expect(refused("cards-note")).toBe("Stop by User A, refused: cards were taken for a measurement, or that could not be read");
    expect(refused("cards-taken-for-it")).toBe("Stop by User A, refused: the cards could not be taken for it");
    for (const [id] of GROUND_ROWS) expect([id, refused(id).endsWith("the reason is not known")]).toEqual([id, false]);
    expect(refused("preview-changed")).toBe("Stop by User A, refused: it was not any more what was looked at");
    for (const reason of ["grounds", "preview-expired", "preview-unknown", "preview_unknown", "busy", "action_under_way"]) {
      expect([reason, refused(reason).endsWith("the reason is not known")]).toEqual([reason, false]);
    }
  });

  test("refused by DeckTerm itself, or by a fault of the exchange: each reason in its words, and only another word is not known", () => {
    const refused = (reason) => text(act("stop", "refused", { reason }));
    for (const [reason, words] of [
      ["may_not_act", "only an owner or administrator who signed in can"],
      ["not_switched_on", "starting and stopping are not switched on here"],
      ["paused_by_host", "the host paused DeckTerm"],
      ["paused_on_page", "GPU sampling was paused on this page"],
      ["rate_limited", "too many actions in a minute"],
      ["audit_unavailable", "the audit trail could not be read or written, so nothing was sent"],
      ["unknown_service", "the host defined no service with this name"],
      ...["invalid_name", "invalid_verb", "invalid_preview"].map((reason) => [reason, "DeckTerm did not take the request"]),
      ...["missing_role", "user_disabled", "bootstrap_required", "identity_conflict", "unauthenticated"].map((reason) => [reason, "this person may not use the Monitor"]),
      ["no-helper", "the host's helper was not there"],
      ["not-allowed", "DeckTerm may not ask the host's helper"],
      ["no-answer", "the host's helper gave no answer"],
      ["not-understood", "the host's helper answered something DeckTerm does not understand"],
      ["other-version", "the host's helper speaks another version"],
      ["helper-error", "the host's helper reported a fault"],
    ]) {
      expect(refused(reason)).toBe(`Stop by User A, refused: ${words}`);
    }
    for (const reason of [null, "a-newer-word", "constructor"]) expect(refused(reason)).toBe("Stop by User A, refused: the reason is not known");
  });

  test("in the detail: a fact per act, that there is none, and that older ones are elsewhere", () => {
    const trail = [act("stop", "going"), act("start", "not-begun", { atMs: at(13, 0) })];
    const full = sectionOf(detail(service(), {}, { trail, trailCut: true }), "service-trail");
    expect(factsOf(full).map(({ label, text: words }) => [label, words])).toEqual([["14:01:00", "Stop by User A, going on"], ["13:00:00", "Start by User A, did not begin"]]);
    expect(notesOf(full)).toEqual(["Older ones stand in Settings, Audit trail."]);
    expect(notesOf(sectionOf(detail(service(), {}, { trail }), "service-trail"))).toEqual([]);
    expect(sectionOf(detail(service()), "service-trail")).toMatchObject({ empty: "Nothing was done with it through this DeckTerm.", parts: [] });
    // One that the server could not read is empty too, and does not say that nothing was done.
    expect(sectionOf(detail(service(), {}, { trailCut: true }), "service-trail")).toMatchObject({ empty: "What was done with it could not be read.", parts: [] });
  });
});

test("the notice once the detail was left: what became of the press, and the way back", () => {
  const notice = (id, verb = "start") => clean(toastFor({ name: "chat-large", verb, result: { id } }));
  expect(notice("begun")).toEqual({ text: "chat-large: start asked for, the host has begun it", action: "Show" });
  expect(notice("nothing", "stop").text).toBe("chat-large: stop asked for, nothing had to be done");
  expect(notice("refused", "restart").text).toBe("chat-large: restart refused, nothing was restarted");
  expect(notice("not-known").text).toBe("chat-large: start asked for, whether it began is not known yet");
  expect(notice("a-newer-word").text).toBe(notice("not-known").text);
});

test("the sentence of the watch: the reason decides whether it ended or failed", () => {
  const TO_DO = "Start it under Defined services, or stop it there to leave it off";
  for (const [reason, words] of REASON_ROWS) {
    const own = clean(serviceDownText({ name: "chat-large", part: "instance", reason }));
    if (reason === "host-restarted") expect(own).toBe(`chat-large should run and does not: the host was started anew, and nothing starts it by itself. ${TO_DO}`);
    else if (["start-timeout", "out-of-memory", "image-missing", "model-missing", "model-failed", "stop-timeout"].includes(reason)) {
      expect(own).toBe(`chat-large should run and has failed: ${words}. Nothing starts it again by itself`);
    } else expect(own).toBe(`chat-large should run and does not: ${words}. Nothing starts it by itself. ${TO_DO}`);
    expect(clean(serviceDownText({ name: "chat-large", part: "model", reason }))).toBe(`chat-large should run, but its model could not be loaded: ${words}`);
    expect(serviceDownText({ name: "chat-large", part: "instance", reason }, { past: true })).toBe("chat-large should have run and did not");
  }
  expect(clean(serviceDownText(undefined, { past: true }))).toBe("A service should have run and did not");
});

test("the file touches neither the page nor the network, and has no clock of its own", () => {
  const source = readFileSync(new URL("./host-services.js", import.meta.url), "utf8").replace(/^\s*\/\/.*$/gm, "");
  expect(source).not.toMatch(/\bdocument\b|\bfetch\b|\bsetTimeout\b|\bsetInterval\b|Date\.now|new Date/);
});
