// The services that the host defines, and their control, in the Monitor (design:
// docs/plans/2026-12-25-host-monitor-services-design.md, part 5), as data: the list, the detail
// of one service with its buttons, a preview with its grounds, the result of a press, the trail
// and the notice. Every sentence of this part is here. Pure; the view draws it.
//
// The page never says more than the host said. What is not known reads as not known, never as 0,
// and what this file has no words for can never be confirmed. A word of the host that is not in
// a table is never shown as it came; its own text of a ground is shown behind "The host says:"
// and nowhere else. The page shows all of it as text, never as markup.
//
// WHAT THE SERVER SENDS (backend/services/host-services-types.ts)
//
//   HostServicesSummary, in the summary under "services"; absent where the part is off or the
//     server is older: { state, atMs, defined, ready, needLook }.
//   HostServicesAnswer, GET /api/host/services:
//     { atMs, mode, state, code, failingSinceMs, toldAtMs, list, may }
//     mode: "example", "preview" (looks, and never an action) or "act".
//     state: "ok", "not-asked-yet", "paused" (by the pause file only), or a fault: "no-helper",
//       "not-allowed", "no-answer", "not-understood", "other-version", "helper-error" with code.
//     toldAtMs: the time of the list. list: services, or null while it is not known.
//     may: { act, whyNot }: act says whether this person may start and stop, and look at what
//       that would do. whyNot is null, "role" (signed in, but neither owner nor administrator) or
//       "mode" (let in without a sign-in). That only looks are switched on is mode, not may.
//   HostOneService, GET /api/host/service?name=: the same without list, and with service (null
//     with the state "ok": the host defines none with this name), trail and trailCut.
//     service: { name, revision, engine, model, cards, container, states, operations, deciding,
//       look, asked }
//       states: definition, instance, model and intake, each
//         { state, sinceMs, reason, source, confirmedAtMs }.
//       operations: the newest two, { id, verb, state, beganAtMs, endedAtMs, reason }.
//       look: words of LOOKS. asked: { verb, sinceMs } of an action without an outcome, or null.
//     trail: the newest acts first, { atMs, verb, who, outcome, reason, endedAtMs, idle }.
//       endedAtMs: when the outcome was written down; null or absent: not ended, or not known.
//       idle: whether a stop found no instance to end; absent where the server cannot say.
//       None of them and trailCut: the trail could not be read.
//   HostServicePreview, the 200 of POST /api/host/services/preview:
//     { name, atMs, id, validForMs, service, decisions: { start, stop, restart } }
//     decision: { would, grounds, effect: { cards, endsRequests, usualMs } }
//       would: "begin", "nothing" or "refuse".
//       ground: { id, met, source, seenAtMs, cards, text }. met null with a time: it was looked
//         at and could not be told; without one: it was left out on purpose.
//   HostServiceResult, the answer of POST /api/host/services/act:
//     200 { result: "begun" | "nothing", repeated, service }, 202 { result: "not-known", service },
//     409 { result: "refused", reason, error, decision }.
//   A refusal of DeckTerm itself, of either POST: a status with { error, reason }.
//
// WHAT THIS FILE GIVES
//
// All times are the server's, and so has to be nowMs. Left out, a time stands beside that of
// the answer.
//
// listView(answer, { summary, nowMs, failed }) -> { state, line, sentence, muted, rows }
//   answer: the newest one, or null. failed: whether the last request could not be answered.
//   state: "shown"; "older", the rows are of an older list; else without rows: "none" (nothing
//     is defined), "loading", "silent" (the server does not answer), "paused" or "unknown".
//   line: "Told by the host at 14:02:10.", only when shown. sentence: what stands in place of
//     the list, or with "older" above it; "" when shown. muted: true with "older".
//   rows: { key, name, state, states, cards, model, since, look, needsLook }. The parts of the
//     six columns and their headers are LIST_COLUMNS. state: the four things in one line;
//     states: the same as a list, for a narrow page. cards: as data.namedCard() gives them.
//
// detailView(one, { name, summary, nowMs, failed, runRef })
//     -> { state, title, line, sentence, muted, cards, buttons, sections }
//   name: the one of the address. runRef: the reference of the run of its holder while the
//     Monitor sees it, else null.
//   state: as above, or "not-defined". Without the service sections has only what is still
//     known: in a pause the sentences and the trail, else the sentence and the trail.
//   sections: { id, heading, empty, parts, rows, link } as in web/host-monitor-detail.js, in
//     this order: "service-state", "service-actions", "service-about", "service-trail". rows is
//     always empty. "service-actions" has one field more, buttons, the same as beside it.
//   cards: the service's, for the fact "cards". buttons: as buttonsFor() gives them.
//
// buttonsFor(service, { mode, may, pause, nowMs }) -> { buttons, why }
//   pause: as pauseOf(summary, state) gives it. buttons: [{ verb, label, tooltip }], tooltip
//   being the key in web/feature-guide.js. why: why there is none, or what limits those that
//   are there; "" when there is nothing to say.
//
// servicePreview(preview, verb, { mode, mayAct, nowMs }) -> what decisionView() gives
// decisionView({ name, verb, decision, words, id, atMs, mode, mayAct, nowMs })
//     -> { heading, effect, above, grounds, below, act, instead }
//   It knows no service, only a name and words: { begin, nothing, going, isSpoken }, the
//   sentences when it would begin, the one when nothing would change, the operation that goes
//   on ({ verb, beganAtMs } or null), and whether all states in the preview have words.
//   effect: sentences. above: [{ id, lead, text }] over the grounds, lead to be set in bold, or
//   "". grounds: as groundView(). below: sentences under all of it.
//   act: { isThere, label, verb, id }: the button that acts, id being the preview's.
//   instead: null while it is there, else { id, text, offer }: why not, "" where the view says
//   so already, and offer null or LOOK_AGAIN.
//
// groundView(ground, { verb, going, nowMs }) -> { id, mark, word, text, behind, isSpoken }
//   mark: "met", "not-met", "not-known" or "not-looked-at"; word: the same to be read, before
//   the text. behind: up to two lines, the source with its time and the host's own text.
//
// resultView({ verb, route, status, body, nowMs, pause })
//     -> { id, text, offer, grounds, isOpen }, or null for a preview that was answered
//   route: "act" or "preview", the one that was asked. status: null or 0 when no answer came.
//   isOpen: whether the outcome is still to come, which laterView() then says: of an action
//     that has begun, and of one of which that is not known.
//
// laterView(service, { id, verb, cards, isIdle, wasLost, trail, trailCut, lookedAtMs, sinceMs, passedMs, nowMs })
//     -> { id, text, isFinal }, or null when there is nothing to say
//   What became of a press: id is that of its preview, cards those of its effect. isIdle:
//   there was no instance to end. wasLost: its answer never came. trail, trailCut: the
//   detail's, by which an outcome without an operation is found. lookedAtMs, sinceMs: the
//   time of its preview, and when it was sent. passedMs: how long ago that was for the page
//   when this answer about the service came.
//
// trailRows(trail, { operations, nowMs }) -> [{ key, when, text }]
// toastFor({ name, verb, result }) -> { text, action }, result being what resultView() gave
// pauseOf(summary, state) -> null, "file", "unchecked", "first-look" or "switch"
// serviceDownText({ name, part, reason }, { past }) -> the sentence of the watch's concern

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  // Asked for only when a refusal is none of this part's own.
  function resolveAccessDenied() {
    if (typeof window !== "undefined" && window.AccessDenied) return window.AccessDenied;
    return typeof require !== "undefined" ? require("./access-denied") : null;
  }

  const data = resolveData();
  const { known } = data;

  const NOT_KNOWN = "not known";
  const NO_REASON = "the reason is not known";
  const TITLE = "Defined services";
  const ASKING_TEXT = "Asking the host what this would do.";
  const DECIDING_TEXT = "Asked for. The host is deciding.";
  const LOOK_AGAIN = "Look again";
  // A preview holds for a minute; what is left is for the way.
  const LOOK_OLD_MS = 55_000;
  // As the server asks the helper: at least so far apart, and with every third sample.
  const LEAST_PACE_MS = 15_000;
  const SAMPLES_PER_LIST = 3;
  const OLD_PACES = 3;
  // The server gives an action so long to be decided: its row can be so much older than its operation.
  const DECIDED_WITHIN_MS = 15_000;
  // After a minute the preview of a press is of no use, and the rest is for the way: a press
  // that left no trace by then leaves none any more.
  const TRACE_WITHIN_MS = 70_000;

  // ----------------------------------------------------------------- words

  const isText = (value) => typeof value === "string" && value.trim() !== "";
  const wordIn = (table, word) => (typeof word === "string" && Object.hasOwn(table, word) ? table[word] : null);
  const listOf = (value) => (Array.isArray(value) ? value : []);
  const lowerFirst = (text) => text[0].toLowerCase() + text.slice(1);

  // "a", "a and b", "a, b and c"
  const joined = (names) => (names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);
  const cardLabels = (cards) => joined(listOf(cards).map((index) => data.namedCard(index).label));
  // The cards as the subject of a sentence, with their verb; other: the words when none is named.
  const cardsAre = (cards, other) => {
    const names = listOf(cards);
    return names.length === 0 ? `${other} are` : `${cardLabels(names)} ${names.length === 1 ? "is" : "are"}`;
  };

  const clock = (atMs, nowMs) => data.datedClock(atMs, { besideMs: nowMs });
  // "" without a time: the part of the sentence with it is then left out.
  const timed = (before, atMs, nowMs, after = "") => (known(atMs) === null ? "" : before + clock(atMs, nowMs) + after);

  // How long something took: "47 s", "3 min 5 s", "1 h 20 min".
  function lengthText(ms) {
    if (ms < 1000) return "under 1 s";
    const seconds = Math.round(ms / 1000);
    const parts = seconds < 3600 ? [[Math.floor(seconds / 60), "min"], [seconds % 60, "s"]] : [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "min"]];
    return parts.filter(([size]) => size > 0).map(([size, unit]) => `${size} ${unit}`).join(" ");
  }

  // The same of what is only usual: whole minutes from a minute and a half on.
  const aboutText = (ms) => lengthText(ms < 90_000 ? ms : Math.round(ms / 60_000) * 60_000);

  const SOURCES = {
    definition: "the definition",
    unit: "what starts it",
    launcher: "what starts it",
    engine: "the engine",
    gateway: "the gateway",
    note: "a note",
    driver: "the cards' driver",
    record: "the host's record",
    helper: "the host's helper",
  };
  const sourceText = (source) => wordIn(SOURCES, source) ?? "a source that is not known";

  const REASONS = {
    "host-restarted": "the host was started anew",
    "start-timeout": "it did not get ready in time",
    exited: "its program ended by itself",
    "out-of-memory": "there was not enough memory",
    "image-missing": "its image is not on the server",
    "model-missing": "its model is not on the server",
    "model-failed": "the model could not be loaded",
    "stop-timeout": "it did not end in time",
    stopped: "it was stopped before it was ready",
  };
  const reasonText = (reason) => wordIn(REASONS, reason) ?? NO_REASON;

  // verb: at the beginning of a sentence. noun: inside one. nothing: what did not happen.
  const VERBS = {
    start: { verb: "Start", noun: "start", nothing: "Nothing was started.", tooltip: "service-start" },
    stop: { verb: "Stop", noun: "stop", nothing: "Nothing was stopped.", tooltip: "service-stop" },
    restart: { verb: "Restart", noun: "restart", nothing: "Nothing was restarted.", tooltip: "service-restart" },
  };
  const nounOf = (verb) => wordIn(VERBS, verb)?.noun ?? "change";
  const nothingWas = (verb) => wordIn(VERBS, verb)?.nothing ?? "Nothing was changed.";

  // ------------------------------------------------------- the four things

  // Of each state: list, the words in the list, and detail, the sentence in the detail.
  const THINGS = {
    definition: {
      label: "Definition",
      states: {
        "should-run": { list: "Should run", detail: ({ since }) => `It should run${since(", since ")}.` },
        "should-be-off": { list: "Should be off", detail: ({ since }) => `It should be off${since(", since ")}, until somebody starts it.` },
        "taken-out": {
          list: "Taken out",
          detail: () => "The host's operator has taken this service out: it cannot be started, and only the operator puts it back.",
        },
        unknown: { list: "Definition not known", detail: () => "Whether it should run is not known." },
      },
    },
    instance: {
      label: "Instance",
      states: {
        starting: { list: "Starting", detail: ({ since }) => `Starting${since(" since ")}.` },
        running: { list: "Running", detail: ({ since }) => `Running${since(" since ")}.` },
        ending: { list: "Ending", detail: ({ since }) => `Ending${since(" since ")}.` },
        ended: { list: "Ended", detail: ({ since }) => `Ended${since(" at ")}.` },
        failed: { list: "Failed", detail: ({ since, reason }) => `Failed${since(" at ")}: ${reason}.` },
        unknown: { list: "Instance not known", detail: () => "Whether it runs is not known." },
      },
    },
    model: {
      label: "Model",
      states: {
        "not-loaded": { list: "No model loaded", detail: () => "No model is loaded." },
        loading: { list: "Model loading", detail: ({ since }) => `The model is being loaded${since(" since ")}.` },
        ready: { list: "Model ready", detail: ({ since }) => `The model is ready${since(" since ")}.` },
        unloading: { list: "Model unloading", detail: () => "The model is being unloaded." },
        failed: { list: "Model failed", detail: ({ reason }) => `The model could not be loaded: ${reason}.` },
        unknown: { list: "Model not known", detail: () => "Whether the model is loaded is not known." },
      },
    },
    intake: {
      label: "Intake",
      states: {
        off: { list: "Takes no requests", detail: () => "It takes no requests." },
        on: { list: "Takes requests", detail: () => "It takes requests." },
        finishing: { list: "Finishing requests", detail: () => "It takes no new requests and finishes those it has." },
        unknown: { list: "Intake not known", detail: () => "Nothing on this server tells whether requests reach it." },
      },
    },
  };
  // An instance that ended has two reasons that say more than its state.
  const ENDED_BY = {
    "never-started": { list: "Not started", detail: () => "It was not started since the host keeps a record." },
    "host-restarted": { list: "Not running", detail: () => "Not running since the host was started anew." },
  };

  function wordsOfState(thing, told) {
    const { states } = THINGS[thing];
    const ended = thing === "instance" && told?.state === "ended" ? wordIn(ENDED_BY, told.reason) : null;
    return ended ?? wordIn(states, told?.state) ?? states.unknown;
  }

  function confirmedText(told, nowMs) {
    if (known(told?.confirmedAtMs) === null) return "Nothing confirms it";
    return `${sourceText(told.source)}, confirmed ${clock(told.confirmedAtMs, nowMs)}`;
  }

  function stateFact(thing, told, nowMs) {
    const since = (before) => timed(before, told?.sinceMs, nowMs);
    const text = wordsOfState(thing, told).detail({ since, reason: reasonText(told?.reason) });
    return { id: thing, label: THINGS[thing].label, text, detail: confirmedText(told, nowMs) };
  }

  const stateNames = (service) => Object.keys(THINGS).map((thing) => wordsOfState(thing, service.states?.[thing]).list);
  // Whether each of the four was said in a word that this file has.
  const hasWords = (service) => Object.entries(THINGS).every(([thing, { states }]) => wordIn(states, service?.states?.[thing]?.state) !== null);

  // Whether there is an instance: null where nobody can say. One that did not end in time has
  // failed and may be there all the same.
  function hasInstance(service) {
    const { state, reason } = service?.states?.instance ?? {};
    if (["starting", "running", "ending"].includes(state)) return true;
    if (state === "ended" || (state === "failed" && reason !== "stop-timeout")) return false;
    return null;
  }

  // ------------------------------------------------------ what needs a look

  const LEAVE_OR_START = "Start it under Defined services, or stop it there to leave it off";
  const WHILE_MEASURING = "While a measurement is on, the host refuses both.";
  const HOST_ANEW = "host-restarted";
  const shouldRunText = (name, reason) =>
    reason === HOST_ANEW
      ? `${name} should run and does not: the host was started anew, and nothing starts it by itself. ${LEAVE_OR_START}`
      : `${name} should run and does not: ${reasonText(reason)}. Nothing starts it by itself. ${LEAVE_OR_START}`;
  const failedText = (name, reason) => `${name} should run and has failed: ${reasonText(reason)}. Nothing starts it again by itself`;
  const modelFailedText = (name, reason) => `${name} should run, but its model could not be loaded: ${reasonText(reason)}`;

  // list: in the list. detail: whole sentences for the detail, from the name and the states.
  const LOOKS = {
    "should-run": { list: "Should run, but does not", detail: (name, { instance }) => `${shouldRunText(name, instance?.reason)}. ${WHILE_MEASURING}` },
    failed: { list: "Failed", detail: (name, { instance }) => `${failedText(name, instance?.reason)}.` },
    "model-failed": { list: "Model failed", detail: (name, { model }) => `${modelFailedText(name, model?.reason)}.` },
    "should-be-off": {
      list: "Runs, but should be off",
      detail: () => "It should be off and still runs. A stop did not finish, or it was started past the host's helper.",
    },
    "state-not-known": { list: "State not known", detail: () => "The host cannot tell the state of this service." },
  };
  // A word that only a newer server knows.
  const OTHER_LOOK = { list: "Something else needs a look", detail: () => "Something else needs a look." };
  const looksOf = (service) => listOf(service.look).map((look) => wordIn(LOOKS, look) ?? OTHER_LOOK);

  // The watch tells the part and the reason, not whether the instance ended or failed. These
  // reasons are only of one that failed; of the others it is true either way that it does not run.
  const REASONS_OF_FAILURE = ["start-timeout", "out-of-memory", "image-missing", "model-missing", "model-failed", "stop-timeout"];

  function serviceDownText(service, { past = false } = {}) {
    const { part, reason } = service ?? {};
    const name = isText(service?.name) ? service.name : "A service";
    if (past) return `${name} should have run and did not`;
    if (part === "model") return modelFailedText(name, reason);
    return REASONS_OF_FAILURE.includes(reason) ? failedText(name, reason) : shouldRunText(name, reason);
  }

  // ------------------------------------------------- what the host answers

  const STATES = {
    "not-asked-yet": () => "The host was not asked yet.",
    "no-helper": () =>
      "The host's helper is not there, or not where DeckTerm was told to look, so nothing is known of the services. DeckTerm asks again every 15 seconds.",
    "not-allowed": () => "DeckTerm may not ask the host's helper. The host's operator gives it that right.",
    "no-answer": () => "The host's helper gave no answer in time.",
    "not-understood": () => "The host's helper answered something that DeckTerm does not understand.",
    "other-version": () => "The host's helper speaks another version than this DeckTerm. One of the two has to be updated.",
    "helper-error": (code) => `The host's helper reports a fault${isText(code) ? ` (${code})` : ""}.`,
  };
  const stateSentence = ({ state, code }) => wordIn(STATES, state)?.(code) ?? "What the host says of its services is not known.";

  // On a server without cards nothing stands above the list.
  const NOTHING_DEFINED_NO_CARDS = "Nothing is defined to run here yet: the host's operator keeps the list of services, and it is empty.";
  const NOTHING_DEFINED = `${NOTHING_DEFINED_NO_CARDS} What runs on the cards now stands above.`;
  const NOT_DEFINED = "The host defines no service with this name.";
  // The words of the Monitor's own line for the same case.
  const SILENT = "The server does not answer. Trying again.";

  // Why nothing may be pressed now: the pause of the summary, or of an answer that knows more of
  // it. A file that could not be looked at counts as one that is there.
  function pauseOf(summary, state = null) {
    const cause = data.pauseCause(summary?.paused);
    if (cause === "host" || cause === "both") return "file";
    if (cause === "unchecked" || cause === "first-look") return cause;
    if (state === "paused") return "file";
    return cause === "switch" || summary?.quiet ? "switch" : null;
  }

  const notReadText = (summary) => `The services are not read ${data.heldWords(summary)?.during ?? "while the host pauses"}.`;

  // What an answer is worth now. has: whether it has what is asked for. isKnown: whether that
  // may be shown. An answer that the page could not renew gets old by the rule of the server's own list.
  function toldOf(answer, { has, summary, nowMs, failed }) {
    const without = (state, sentence) => ({ isKnown: false, state, line: "", sentence, muted: false });
    if (data.hostPauses(summary) || answer?.state === "paused") return without("paused", notReadText(summary));
    if (!answer) return failed ? without("silent", SILENT) : without("loading", "Loading");
    const paceMs = Math.max(LEAST_PACE_MS, SAMPLES_PER_LIST * (known(summary?.intervalMs) ?? 0));
    if (known(nowMs) !== null && nowMs - answer.atMs > OLD_PACES * paceMs) return without("silent", SILENT);
    if (!has) return without("unknown", stateSentence(answer));
    const besideMs = known(nowMs) ?? answer.atMs;
    if (answer.state === "ok" && !failed) {
      const line = known(answer.toldAtMs) === null ? "Told by the host." : `Told by the host at ${clock(answer.toldAtMs, besideMs)}.`;
      return { isKnown: true, state: "shown", line, sentence: "", muted: false };
    }
    const last = timed("Last told at ", answer.toldAtMs, besideMs, ". ");
    return { isKnown: true, state: "older", line: "", sentence: `${last}${answer.state === "ok" ? SILENT : stateSentence(answer)}`, muted: true };
  }

  // --------------------------------------------------------------- the list

  const LIST_COLUMNS = [
    ["name", "Service"],
    ["state", "State"],
    ["cards", "Cards"],
    ["model", "Model"],
    ["since", "Since"],
    ["look", "Look"],
  ];

  function listRow(service, nowMs) {
    const { name, engine, model, cards } = service;
    const states = stateNames(service);
    const instance = service.states?.instance;
    const since = timed("", instance?.sinceMs, nowMs);
    const looks = looksOf(service);
    return {
      key: name,
      name,
      state: states.join(" · "),
      states,
      cards: listOf(cards).map((index) => data.namedCard(index)),
      model: [engine, model].filter(isText).join(" · ") || NOT_KNOWN,
      // One that was never started is in no state since any time.
      since: since || (instance?.state === "ended" && instance.reason === "never-started" ? "–" : NOT_KNOWN),
      look: looks.map(({ list }) => list).join(" · "),
      needsLook: looks.length > 0,
    };
  }

  function listView(answer, { summary = null, nowMs = null, failed = false } = {}) {
    const { isKnown, ...told } = toldOf(answer, { has: Array.isArray(answer?.list), summary, nowMs, failed });
    if (!isKnown) return { ...told, rows: [] };
    if (answer.list.length === 0 && told.state === "shown") {
      return { ...told, state: "none", line: "", sentence: summary?.provider === "none" ? NOTHING_DEFINED_NO_CARDS : NOTHING_DEFINED, rows: [] };
    }
    return { ...told, rows: answer.list.map((service) => listRow(service, known(nowMs) ?? answer.atMs)) };
  }

  // ---------------------------------------------------- the buttons there are

  const NO_RIGHT = "You can see the services here. Only an owner or administrator who signed in can start or stop them.";
  const NOT_SWITCHED_ON = "Starting and stopping are not switched on here. You can look at what would happen.";
  const PAUSES = {
    file: "The host pauses DeckTerm. Nothing can be started, stopped or looked up until the pause is over. The host's own tools still work.",
    unchecked: "The pause file could not be checked, so nothing can be started, stopped or looked up now.",
    "first-look": "DeckTerm has just started and is looking whether the host pauses. Try again in a few seconds.",
    switch: "GPU sampling is paused on this page. A look can make the host ask the cards, so resume first.",
  };

  const operationsOf = (service) => listOf(service?.operations);
  const goingOf = (service) => operationsOf(service).find(({ state }) => state === "going") ?? null;

  // Which verbs there are, and what is to be said of it. The host decides anew at every look, so
  // this keeps away only what could never be of use.
  function verbsFor(service, { mode, nowMs }) {
    const going = goingOf(service);
    if (going) {
      const why = `A ${nounOf(going.verb)} is going on${timed(" since ", going.beganAtMs, nowMs)}.`;
      return { verbs: going.verb === "stop" ? [] : ["stop"], why };
    }
    if (service.asked) return { verbs: ["stop"], why: `The outcome of the last ${nounOf(service.asked.verb)} is not known yet.` };
    const isThere = hasInstance(service);
    const definition = service.states?.definition?.state;
    if (definition === "taken-out") return { verbs: isThere === false ? [] : ["stop"], why: "The host has taken this service out." };
    const why = mode === "preview" ? NOT_SWITCHED_ON : "";
    if (isThere === null) return { verbs: ["start", "stop", "restart"], why };
    if (isThere) return { verbs: ["stop", "restart"], why };
    // A stop without an instance takes back the wish that it runs.
    return { verbs: definition === "should-run" ? ["start", "stop"] : ["start"], why };
  }

  const buttonOf = (verb) => ({ verb, label: `${VERBS[verb].verb}…`, tooltip: VERBS[verb].tooltip });
  // Whoever may not act gets no button, also none that only looks: the server refuses both.
  // That only looks are switched on is the answer's mode, not a word of may.
  const mayLook = (may) => may?.act === true;

  function buttonsFor(service, { mode, may, pause = null, nowMs = null }) {
    if (!service) return { buttons: [], why: "" };
    if (!mayLook(may)) return { buttons: [], why: NO_RIGHT };
    if (pause !== null) return { buttons: [], why: wordIn(PAUSES, pause) ?? PAUSES.file };
    const { verbs, why } = verbsFor(service, { mode, nowMs });
    return { buttons: verbs.map(buttonOf), why };
  }

  // -------------------------------------------------------------- the grounds

  const MARKS = { met: "Met", "not-met": "Not met", "not-known": "Not known", "not-looked-at": "Not looked at" };

  // refused: in the trail, which has the ground's name alone and not whether it was not met or
  // not known. The words there hold for both.
  const GROUNDS = {
    definition: {
      met: () => "The definition is complete.",
      notMet: () => "The definition is not complete, or its image or model is missing.",
      notKnown: "Whether the definition is complete could not be checked.",
      refused: "the definition was not complete, or could not be checked",
    },
    "not-taken-out": {
      met: () => "It is not taken out.",
      notMet: () => "The host has taken it out.",
      notKnown: "Whether it is taken out is not known.",
      refused: "the host had taken it out, or could not tell",
    },
    "not-running": {
      met: () => "No instance of it is there.",
      notMet: () => "An instance of it is there.",
      notKnown: "Whether an instance is there is not known.",
      refused: "an instance of it was there, or that was not known",
    },
    "service-there": {
      met: () => "There is an instance to end.",
      notMet: () => "There is no instance to end.",
      notKnown: "Whether there is an instance is not known.",
      refused: "there was no instance to end, or that was not known",
    },
    "no-operation": {
      met: ({ verb, going, nowMs }) =>
        going && verb === "stop"
          ? `A ${nounOf(going.verb)} of it is going on${timed(" since ", going.beganAtMs, nowMs)}. The stop would end that too.`
          : "Nothing else is being done with it.",
      notMet: ({ going, nowMs }) =>
        going ? `A ${nounOf(going.verb)} of it is going on${timed(" since ", going.beganAtMs, nowMs)}.` : "Something else is being done with it.",
      notKnown: "Whether something is being done with it is not known.",
      refused: "something else was being done with it, or that was not known",
    },
    "cards-note": {
      met: () => "No card of this server is taken for a measurement.",
      notMet: ({ cards }) => `${cardsAre(cards, "Cards")} taken for a measurement.`,
      notKnown: "Whether cards are taken for a measurement could not be read.",
      refused: "cards were taken for a measurement, or that could not be read",
    },
    "measuring-note": {
      met: () => "The measuring side says that nothing of it runs.",
      notMet: () => "The measuring side says that it is running something.",
      notKnown: "What the measuring side says could not be read, or is too old.",
      refused: "the measuring side was running something, or what it said could not be read",
    },
    "measuring-over": {
      met: () => "Every measurement that began is over, and the cards were given free.",
      notMet: () => "A measurement began and is not told as over, or the cards were not given free.",
      notKnown: "Whether the last measurement is over is not known.",
      refused: "a measurement was not told as over, or the cards were not given free",
    },
    "host-window": {
      met: () => "The host's operator has no window now.",
      notMet: () => "The host's operator has a window now.",
      notKnown: "Whether the host's operator has a window is not known.",
      refused: "the host's operator had a window, or that was not known",
    },
    "cards-taken-for-it": {
      met: () => "The cards can be taken for it.",
      notMet: ({ cards }) => `${cardsAre(cards, "Its cards")} taken by somebody else.`,
      notKnown: "The host cannot take the cards for a service.",
      refused: "the cards could not be taken for it",
    },
    "cards-idle": {
      met: ({ cards }) => `${cardsAre(cards, "The cards")} free by the driver's own list.`,
      notMet: ({ cards }) => `Somebody holds ${cardLabels(cards) || "the cards"}.`,
      notKnown: "The cards were asked and gave no usable answer.",
      notLookedAt:
        "The cards were left alone on purpose. The host asks them only when nothing else stands against it, and never while a measurement is on.",
      refused: "the cards were not known to be free",
    },
  };
  // Each of them says that a measurement, or a window of the host's operator, is on.
  const SIGNS = ["cards-note", "measuring-note", "measuring-over", "host-window"];

  function markOf({ met, seenAtMs }) {
    if (met === true) return "met";
    if (met === false) return "not-met";
    return known(seenAtMs) === null ? "not-looked-at" : "not-known";
  }

  const unknownGroundText = (id) =>
    `The host has a condition that this DeckTerm does not know (${isText(id) ? id : "without a name"}). Nothing can be started from here until DeckTerm knows it.`;

  function groundText(ground, mark, { verb, going, nowMs }) {
    const words = wordIn(GROUNDS, ground.id);
    if (words === null) return isText(ground.text) ? `The host says: ${ground.text}` : unknownGroundText(ground.id);
    if (mark === "met") return words.met({ cards: ground.cards, verb, going, nowMs });
    if (mark === "not-met") return words.notMet({ cards: ground.cards, going, nowMs });
    if (mark === "not-known") return words.notKnown;
    return words.notLookedAt ?? `The host left this out on purpose, as the ${nounOf(verb)} is refused already.`;
  }

  function groundView(ground, { verb, going = null, nowMs = null }) {
    const isOurs = wordIn(GROUNDS, ground.id) !== null;
    const mark = markOf(ground);
    const besideMs = known(nowMs) ?? known(ground.seenAtMs);
    const behind = [];
    if (known(ground.seenAtMs) !== null) behind.push(`${sourceText(ground.source)}, seen ${clock(ground.seenAtMs, besideMs)}`);
    // Of a ground that is not ours the text is the sentence itself.
    if (isOurs && isText(ground.text)) behind.push(`The host says: ${ground.text}`);
    return {
      id: ground.id,
      mark,
      word: MARKS[mark],
      text: groundText(ground, mark, { verb, going, nowMs: besideMs }),
      behind,
      isSpoken: isOurs || isText(ground.text),
    };
  }

  // -------------------------------------------------------------- a preview

  const MEASUREMENT_ON =
    "A measurement is on. Until it is over the host starts, stops and restarts no service, on any card. In an emergency the host's own tools can.";
  const NO_MARKS_LEAD = "This server cannot start any service yet.";
  const noMarksText = (name) =>
    `It has no mark that keeps a measurement and a service off each other's cards, and until it has one the host refuses every start. That is a state of the server and no fault of ${name}.`;
  const ONLY_A_LOOK = "Starting, stopping and restarting are not switched on here: this is only a look.";
  const EXAMPLE_DATA = "This is example data. Nothing on this server is started or stopped.";
  const LOOKED_AT_AGAIN = "The host looks at all of this again when you press.";
  const UNSPOKEN = "The host tells a state that this DeckTerm does not know. Nothing can be started from here until DeckTerm knows it.";

  // "2 of 8 conditions are not met, and 1 was not looked at": those that could not be told
  // count as not met, and those that were left out are counted apart.
  function refusedText(marks) {
    const count = (...which) => marks.filter((mark) => which.includes(mark)).length;
    const [notMet, leftOut] = [count("not-met", "not-known"), count("not-looked-at")];
    const were = (size) => (size === 1 ? "was" : "were");
    const conditions = marks.length === 1 ? "condition" : "conditions";
    if (notMet === 0 && leftOut === 0) return "It would be refused.";
    if (notMet === 0) return `It would be refused. ${leftOut} of ${marks.length} ${conditions} ${were(leftOut)} not looked at:`;
    const rest = leftOut === 0 ? "" : `, and ${leftOut} ${were(leftOut)} not looked at`;
    return `It would be refused. ${notMet} of ${marks.length} ${conditions} ${notMet === 1 ? "is" : "are"} not met${rest}:`;
  }

  function effectOf({ would }, words, marks) {
    if (would === "begin") return words.begin;
    if (would === "nothing") return [words.nothing];
    return [would === "refuse" ? refusedText(marks) : STATES["not-understood"]()];
  }

  function sentencesAbove({ would }, { name, verb, grounds, marks }) {
    if (would !== "refuse") return [];
    const markOfId = (id) => marks[grounds.findIndex((ground) => ground.id === id)];
    const above = [];
    if (SIGNS.some((id) => markOfId(id) === "not-met")) above.push({ id: "measurement", lead: "", text: MEASUREMENT_ON });
    if (verb === "start" && markOfId("cards-taken-for-it") === "not-known") above.push({ id: "no-marks", lead: NO_MARKS_LEAD, text: noMarksText(name) });
    return above;
  }

  // Why the button that acts is not there, or null. The first reason is told; one that the view
  // says elsewhere has no text here. An age that is not known is no young one.
  function whyNoAct({ would, views, isSpoken, mode, mayAct, isOld }) {
    const offer = isOld ? LOOK_AGAIN : null;
    const why = (id, text = "") => ({ id, text, offer });
    if (would !== "begin") return why("would");
    if (!isSpoken) return why("no-words", UNSPOKEN);
    if (views.some((view) => !view.isSpoken)) return why("no-words");
    if (views.some(({ mark }) => mark !== "met")) return why("not-met");
    if (mode !== "act" && mode !== "example") return why("mode");
    if (mayAct !== true) return why("role", NO_RIGHT);
    return isOld ? why("old") : null;
  }

  function decisionView({ name, verb, decision, words, id = null, atMs, mode, mayAct, nowMs = null }) {
    const grounds = listOf(decision?.grounds);
    const besideMs = known(nowMs) ?? atMs;
    const views = grounds.map((ground) => groundView(ground, { verb, going: words.going ?? null, nowMs: besideMs }));
    const marks = views.map(({ mark }) => mark);
    const would = decision?.would;
    const isOld = known(nowMs) === null || known(atMs) === null || nowMs - atMs >= LOOK_OLD_MS;
    const instead = whyNoAct({ would, views, isSpoken: words.isSpoken === true && Array.isArray(decision?.grounds), mode, mayAct, isOld });
    return {
      heading: `What a ${nounOf(verb)} of ${name} would do`,
      effect: effectOf({ would }, words, marks),
      above: sentencesAbove({ would }, { name, verb, grounds, marks }),
      grounds: views,
      below: [
        // There is nothing to press without the button.
        ...(instead === null ? [LOOKED_AT_AGAIN] : []),
        ...(mode === "preview" ? [ONLY_A_LOOK] : []),
        ...(mode === "example" ? [EXAMPLE_DATA] : []),
      ],
      act: { isThere: instead === null, label: `${wordIn(VERBS, verb)?.verb ?? "Change"} ${name} now`, verb, id },
      instead,
    };
  }

  const usualText = (verb, usualMs) => {
    if (known(usualMs) === null) return "How long it takes is not known.";
    return verb === "stop" ? `It usually takes about ${aboutText(usualMs)}.` : `It is usually ready after about ${aboutText(usualMs)}.`;
  };

  function requestsText(count, atMs) {
    const at = clock(atMs, atMs);
    if (known(count) === null) return "Whether requests are running is not known. They may be cut off.";
    if (count === 0) return `No request was running at ${at}.`;
    if (count === 1) return `1 request was running at ${at} and would be cut off if it is not finished in time.`;
    return `${data.FORMATS.requests(count)} requests were running at ${at} and would be cut off if they are not finished in time.`;
  }

  const NOTHING_TO_DO = {
    start: "It runs already. Nothing would change.",
    stop: "It does not run. Nothing would change.",
    restart: "It does not run, so there is nothing to restart.",
  };

  // What it would do when it begins, in the words of a service.
  function beginSentences(service, verb, { effect, atMs }) {
    const { name } = service;
    const isTakenOut = service.states?.definition?.state === "taken-out";
    const cards = cardLabels(effect?.cards);
    const usual = usualText(verb, effect?.usualMs);
    if (verb === "start") {
      const model = isText(service.model) ? service.model : "its model";
      return [`It would ${cards ? `take ${cards} and ` : ""}load ${model}. From then on it counts as "should run".`, usual];
    }
    const requests = requestsText(effect?.endsRequests, atMs);
    if (verb === "restart") {
      const kept = cards || cardLabels(service.cards);
      return [`It would end ${name} and start it again.${kept ? ` It keeps ${kept} meanwhile.` : ""}`, requests, usual];
    }
    if (hasInstance(service) === false) {
      return [isTakenOut ? "It does not run. It stays taken out." : "It does not run. It would only be noted that it stays off until somebody starts it."];
    }
    const after = isTakenOut ? "It stays taken out." : "It will stay off until somebody starts it.";
    return [`It would end ${name}${cards ? ` and give ${cards} back` : ""}. ${after}`, requests, usual];
  }

  function servicePreview(preview, verb, { mode, mayAct, nowMs = null }) {
    const { name, atMs, id, service } = preview;
    const decision = preview.decisions?.[verb];
    return decisionView({
      name, verb, decision, id, atMs, mode, mayAct, nowMs,
      words: {
        begin: beginSentences({ ...service, name }, verb, { effect: decision?.effect, atMs }),
        nothing: wordIn(NOTHING_TO_DO, verb) ?? "Nothing would change.",
        going: goingOf(service),
        isSpoken: hasWords(service),
      },
    });
  }

  // -------------------------------------------------------- after a press

  const BUSY = "Something is being decided for this service right now. Try again in a few seconds.";
  const NO_ANSWER_YET =
    "The host gave no answer. Whether it began is not known yet. DeckTerm asks for the state and says it here. Do not press again.";
  const NOT_TAKEN = "DeckTerm did not take this request. Nothing was sent. Look again.";
  const TOO_OFTEN = {
    preview: "Too many looks in a minute. Wait a moment.",
    act: "Too many actions in a minute. Wait a moment.",
  };

  // The refusals by their reason, of the helper and of DeckTerm itself. text: from the verb.
  // offer: whether a new look is of use at once.
  const REFUSALS = {
    grounds: { text: (verb) => `Refused: something changed since you looked. ${nothingWas(verb)}`, offer: true },
    "preview-changed": { text: () => "Refused: it is not any more what you looked at. Look again before you decide.", offer: true },
    "preview-expired": { text: () => "This look is older than a minute. Look again.", offer: true },
    "preview-unknown": {
      text: () => "The host's helper was started anew since you looked and does not know this look any more. Nothing was changed. Look again.",
      offer: true,
    },
    preview_unknown: {
      text: () => "DeckTerm does not know this look: it was started anew since, or the look was somebody else's. Nothing was sent. Look again.",
      offer: true,
    },
    busy: { text: () => BUSY, offer: true },
    action_under_way: { text: () => BUSY, offer: true },
    may_not_act: { text: () => NO_RIGHT, offer: false },
    not_switched_on: { text: () => NOT_SWITCHED_ON, offer: false },
    paused_on_page: { text: () => PAUSES.switch, offer: false },
    audit_unavailable: { text: () => "Nothing was sent, because the audit trail could not be read or written. Try again.", offer: true },
    off: { text: () => "The services are switched off on this server. Nothing was sent.", offer: false },
    unknown_service: { text: () => NOT_DEFINED, offer: false },
    "unknown-name": { text: () => NOT_DEFINED, offer: false },
    invalid_name: { text: () => NOT_TAKEN, offer: true },
    invalid_verb: { text: () => NOT_TAKEN, offer: true },
    invalid_preview: { text: () => NOT_TAKEN, offer: true },
  };

  // The state of the pause, or of the exchange, that a refusal has as its reason; else null.
  function refusedByState(reason, { route, verb, code, pause }) {
    if (reason === "paused_by_host" || reason === "paused") {
      return pause === "unchecked" || pause === "first-look" ? PAUSES[pause] : PAUSES.file;
    }
    const sentence = wordIn(STATES, reason)?.(code) ?? null;
    if (sentence === null) return null;
    // Such a refusal of an action is one that certainly never began.
    return route === "act" ? `${sentence} ${nothingWas(verb)}` : sentence;
  }

  function resultView({ verb, route = "act", status = null, body = null, nowMs = null, pause = null }) {
    const { result, reason } = body ?? {};
    const code = body?.code ?? null;
    const view = (id, text, { offer = false, grounds = [], isOpen = false } = {}) => ({ id, text, offer: offer ? LOOK_AGAIN : null, grounds, isOpen });
    if (route === "preview" && status === 200) return null;
    if (route === "act" && status === 200 && result === "begun") {
      return body.repeated === true
        ? view("begun", "The host had begun it already with this same look.", { isOpen: true })
        : view("begun", "The host has begun it.", { isOpen: true });
    }
    if (route === "act" && status === 200 && result === "nothing") return view("nothing", "Nothing had to be done: it is so already.");
    if (status === 429 || reason === "rate_limited") return view("refused", TOO_OFTEN[route]);
    // Of the helper's own words only these two have a sentence here: another one could be the word of something else.
    const refusal = (code === "busy" || code === "unknown-name" ? REFUSALS[code] : null) ?? wordIn(REFUSALS, reason);
    if (refusal !== null && status >= 400) {
      const going = goingOf(body.service);
      const grounds = listOf(body.decision?.grounds).map((ground) => groundView(ground, { verb, going, nowMs }));
      return view("refused", refusal.text(verb), { offer: refusal.offer, grounds });
    }
    const byState = status >= 400 ? refusedByState(reason, { route, verb, code, pause }) : null;
    if (byState !== null) return view("refused", byState);
    if (status === 401 || status === 403) {
      // A refusal without a known reason can have another cause than the role: the server's own words come first.
      return view("refused", resolveAccessDenied()?.refusalText(body, { status, fallback: NO_RIGHT }) ?? NO_RIGHT);
    }
    if (status >= 400 && status < 500) {
      return view("refused", `${route === "act" ? "Refused: " : "The look was refused: "}${NO_REASON}.${route === "act" ? ` ${nothingWas(verb)}` : ""}`);
    }
    // What came does not say what became of it. Of an action that is an answer of its own.
    if (route === "act") return view("not-known", NO_ANSWER_YET, { isOpen: true });
    return view("refused", "The look did not come back. Look again.", { offer: true });
  }

  function doneText({ verb, endedAtMs }, { cards, isIdle, isTakenOut, nowMs }) {
    // In the past: somebody else can have ended it since.
    if (verb === "start") return `It got ready${timed(" at ", endedAtMs, nowMs)}.`;
    if (verb === "restart") return `Restarted. It got ready${timed(" at ", endedAtMs, nowMs)}.`;
    const after = isTakenOut ? "It stays taken out." : "It stays off until somebody starts it.";
    if (isIdle) return isTakenOut ? after : "Noted: it stays off until somebody starts it.";
    const given = cardLabels(cards);
    return `Ended${timed(" at ", endedAtMs, nowMs)}. ${given ? `${given} given back. ` : ""}${after}`;
  }

  const CANNOT_BE_TOLD = "Whether it began can no longer be told. Look at its state above.";
  const DID_NOT_BEGIN = { id: "not-begun", text: "It did not begin. Nothing was started or ended.", isFinal: true };
  // The outcomes in the trail of what certainly never began.
  const hasNotBegun = ({ outcome }) => outcome === "not-begun" || outcome === "refused";

  // What the trail knows of a press that has no operation; null when it cannot tell.
  function laterByTrail({ id, wasLost, trail, trailCut, lookedAtMs, sinceMs, passedMs }) {
    if (known(sinceMs) === null) return null;
    // Its row is never older than the look that it was decided on.
    const fromMs = known(lookedAtMs) ?? sinceMs;
    // By its look alone: somebody else can have asked for the same in the same moment.
    const act = listOf(trail).find((each) => isText(id) && each.id === id);
    if (act && hasNotBegun(act)) return DID_NOT_BEGIN;
    // Nothing had to be done, or its operation is not among the newest two any more.
    if (act?.outcome === "done") return { id: "done", text: "It is done. Look at its state above.", isFinal: true };
    if (act?.outcome === "failed") return { id: "failed", text: "It failed. Look at its state above.", isFinal: true };
    if (act?.outcome === "not-known") return { id: "cannot-be-told", text: CANNOT_BE_TOLD, isFinal: true };
    // The server writes a row before it sends anything to the host, and refuses a preview that is
    // older than a minute. So once that is over, a press without a row was never sent and cannot be
    // any more; one that DeckTerm refused has a row without its look. By a trail that does not reach
    // back to the look, or that could not be read, it cannot be told, unless a later one can.
    const isOver = wasLost && known(passedMs) !== null && passedMs >= TRACE_WITHIN_MS;
    const reachesBack = !trailCut || listOf(trail).some(({ atMs }) => atMs < fromMs);
    if (!isOver || act) return null;
    return reachesBack ? DID_NOT_BEGIN : { id: "cannot-be-told", text: CANNOT_BE_TOLD, isFinal: false };
  }

  function laterView(service, {
    id, verb, cards = null, isIdle = false, wasLost = false, trail = [], trailCut = true, lookedAtMs = null, sinceMs = null, passedMs = null, nowMs = null,
  }) {
    const operation = operationsOf(service).find((each) => each.id === id);
    if (operation) {
      const own = { ...operation, verb };
      if (own.state === "done") {
        const isTakenOut = service.states?.definition?.state === "taken-out";
        return { id: "done", text: doneText(own, { cards: cards ?? service.cards, isIdle, isTakenOut, nowMs }), isFinal: true };
      }
      if (own.state === "failed") {
        const text = `The ${nounOf(verb)} failed${timed(" at ", own.endedAtMs, nowMs)}: ${reasonText(own.reason)}.`;
        return { id: "failed", text: verb === "stop" ? `${text} Its cards may still be in use.` : text, isFinal: true };
      }
      return { id: "begun", text: wasLost ? `It had begun${timed(", at ", own.beganAtMs, nowMs)}.` : "The host has begun it.", isFinal: false };
    }
    if (service?.asked) return { id: "not-known", text: NO_ANSWER_YET, isFinal: false };
    // Without an operation the trail is what knows it. Its row was written just before it was sent.
    return laterByTrail({ id, wasLost, trail, trailCut, lookedAtMs, sinceMs, passedMs });
  }

  // -------------------------------------------------------------- the trail

  const REFUSED_WORDS = {
    grounds: "something had changed since the look",
    "preview-changed": "it was not any more what was looked at",
    "preview-expired": "the look was older than a minute",
    "preview-unknown": "the host's helper did not know the look any more",
    preview_unknown: "DeckTerm did not know the look",
    busy: "something else was being decided for it",
    action_under_way: "something else was being decided for it",
    may_not_act: "only an owner or administrator who signed in can",
    not_switched_on: "starting and stopping are not switched on here",
    paused_by_host: "the host paused DeckTerm",
    paused_on_page: "GPU sampling was paused on this page",
    rate_limited: "too many actions in a minute",
    audit_unavailable: "the audit trail could not be read or written, so nothing was sent",
    unknown_service: "the host defined no service with this name",
    invalid_name: "DeckTerm did not take the request",
    invalid_verb: "DeckTerm did not take the request",
    invalid_preview: "DeckTerm did not take the request",
    // The decision who may read the Monitor.
    missing_role: "this person may not use the Monitor",
    user_disabled: "this person may not use the Monitor",
    bootstrap_required: "this person may not use the Monitor",
    identity_conflict: "this person may not use the Monitor",
    unauthenticated: "this person may not use the Monitor",
    // The faults of the exchange, by the state that stands as the reason.
    "no-helper": "the host's helper was not there",
    "not-allowed": "DeckTerm may not ask the host's helper",
    "no-answer": "the host's helper gave no answer",
    "not-understood": "the host's helper answered something DeckTerm does not understand",
    "other-version": "the host's helper speaks another version",
    "helper-error": "the host's helper reported a fault",
  };
  // The reasons of a stop that found no instance.
  const WITHOUT_INSTANCE = ["never-started", HOST_ANEW];
  // The server says it where it can; else the reason may.
  const foundNone = ({ idle, reason }) => (typeof idle === "boolean" ? idle : WITHOUT_INSTANCE.includes(reason));

  // By the act's own end. Without one the helper's operation has it, while it is one of the newest two.
  function tookMs({ verb, atMs, endedAtMs }, operations) {
    if (known(endedAtMs) !== null) return endedAtMs - atMs;
    const own = listOf(operations)
      .filter((each) => each.verb === verb && known(each.endedAtMs) !== null && Math.abs(each.beganAtMs - atMs) <= DECIDED_WITHIN_MS)
      .sort((a, b) => Math.abs(a.beganAtMs - atMs) - Math.abs(b.beganAtMs - atMs))[0];
    return own ? own.endedAtMs - own.beganAtMs : null;
  }

  function outcomeText(act, operations) {
    switch (act.outcome) {
      case "going":
        return "going on";
      case "done": {
        const took = tookMs(act, operations);
        return took === null || took < 0 ? "done" : `done after ${lengthText(took)}`;
      }
      case "failed":
        return `failed: ${reasonText(act.reason)}`;
      case "refused":
        return `refused: ${wordIn(GROUNDS, act.reason)?.refused ?? wordIn(REFUSED_WORDS, act.reason) ?? NO_REASON}`;
      case "not-begun":
        return "did not begin";
      default:
        return "outcome not known";
    }
  }

  function trailRows(trail, { operations = [], nowMs = null } = {}) {
    return listOf(trail).map((act) => {
      const verb = wordIn(VERBS, act.verb)?.verb ?? "Change";
      const by = isText(act.who) ? ` by ${act.who}` : ", not through this DeckTerm";
      const isLeftOff = act.verb === "stop" && act.outcome === "done" && foundNone(act);
      return {
        key: `${act.atMs} ${act.verb}`,
        when: clock(act.atMs, nowMs),
        text: isLeftOff ? `Left off${by}` : `${verb}${by}, ${outcomeText(act, operations)}`,
      };
    });
  }

  // -------------------------------------------------------------- the detail

  const section = (id, heading, { empty = "", parts = [], link = null }) => ({ id, heading, empty, parts, rows: [], link });
  const part = (facts, notes = []) => ({ heading: "", facts, notes });
  const fact = (id, label, text, detail = "") => ({ id, label, text: isText(text) ? text : NOT_KNOWN, detail });

  // A stop that a person asked for leaves nothing that needs a look, only who did it.
  function stoppedNote(service, trail, nowMs) {
    const { definition, instance } = service.states ?? {};
    const [newest] = listOf(trail);
    if (definition?.state !== "should-be-off" || hasInstance(service) !== false) return [];
    if (newest?.verb !== "stop" || newest.outcome !== "done" || !isText(newest.who)) return [];
    if (foundNone(newest) || WITHOUT_INSTANCE.includes(instance?.reason)) return [];
    const at = timed(" at ", known(instance?.sinceMs) ?? newest.atMs, nowMs);
    return [`Stopped${at} by ${newest.who}. It stays off until somebody starts it.`];
  }

  function stateSection(service, trail, nowMs) {
    const facts = Object.keys(THINGS).map((thing) => stateFact(thing, service.states?.[thing], nowMs));
    const looks = looksOf(service).map(({ detail }) => detail(service.name, service.states ?? {}));
    return section("service-state", "State", { parts: [part(facts, [...looks, ...stoppedNote(service, trail, nowMs)])] });
  }

  function actionsSection({ buttons, why }) {
    const parts = buttons.length > 0 && why !== "" ? [part([], [why])] : [];
    return { ...section("service-actions", "What can be done", { empty: buttons.length > 0 ? "" : why, parts }), buttons };
  }

  function aboutSection({ engine, model, cards, revision }, runRef) {
    return section("service-about", "What it is", {
      parts: [
        part([
          fact("engine", "Engine", engine),
          fact("model", "Model", model),
          fact("cards", "Cards", listOf(cards).length === 0 ? "none" : listOf(cards).map((index) => data.namedCard(index).label).join(", ")),
          fact("revision", "Revision of the definition", revision),
        ]),
      ],
      link: isText(runRef) ? { text: "Its run", tab: null, detail: { kind: "run", ref: runRef } } : null,
    });
  }

  function trailSection({ trail, trailCut }, operations, nowMs) {
    const rows = trailRows(trail, { operations, nowMs });
    const cut = trailCut ? ["Older ones stand in Settings, Audit trail."] : [];
    // The server cuts an empty trail only when it could not read it, which is no sign that nothing was done.
    const none = trailCut ? "What was done with it could not be read." : "Nothing was done with it through this DeckTerm.";
    if (rows.length === 0) return section("service-trail", "What was done", { empty: none });
    const facts = rows.map(({ key, when, text }) => ({ id: key, label: when, text, detail: "" }));
    return section("service-trail", "What was done", { parts: [part(facts, cut)] });
  }

  // A service is asked for by itself too, so what stands in its detail can be newer than the list.
  function lastToldAtMs({ toldAtMs, service }) {
    if (known(toldAtMs) === null) return null;
    const confirmed = Object.values(service?.states ?? {}).map((thing) => known(thing?.confirmedAtMs) ?? toldAtMs);
    return Math.max(toldAtMs, ...confirmed);
  }

  function detailView(one, { name, summary = null, nowMs = null, failed = false, runRef = null } = {}) {
    const service = one?.service ?? null;
    const answer = one && { ...one, toldAtMs: lastToldAtMs(one) };
    const { isKnown, ...told } = toldOf(answer, { has: service !== null, summary, nowMs, failed });
    const besideMs = known(nowMs) ?? one?.atMs ?? null;
    const base = { title: service?.name ?? name ?? "Service", cards: [], buttons: [] };
    // With a list and without this name the host has answered.
    if (!isKnown && told.state === "unknown" && one.state === "ok") {
      return { ...base, ...told, state: "not-defined", sentence: NOT_DEFINED, sections: [] };
    }
    if (!isKnown) {
      const pause = pauseOf(summary, one?.state);
      const sections = one
        ? [
            section("service-state", "State", { empty: told.sentence }),
            ...(told.state === "paused" ? [actionsSection({ buttons: [], why: PAUSES[pause] ?? PAUSES.file })] : []),
            trailSection(one, [], besideMs),
          ]
        : [];
      return { ...base, ...told, sections };
    }
    const actions = buttonsFor(service, { mode: one.mode, may: one.may, pause: pauseOf(summary, one.state), nowMs: besideMs });
    return {
      ...base,
      ...told,
      cards: listOf(service.cards).map((index) => data.namedCard(index)),
      buttons: actions.buttons,
      sections: [
        stateSection(service, one.trail, besideMs),
        actionsSection(actions),
        aboutSection(service, runRef),
        trailSection(one, service.operations, besideMs),
      ],
    };
  }

  // -------------------------------------------------------------- the notice

  // Told once where the detail was left before the answer came.
  function toastFor({ name, verb, result }) {
    const noun = nounOf(verb);
    const texts = {
      begun: `${noun} asked for, the host has begun it`,
      nothing: `${noun} asked for, nothing had to be done`,
      "not-known": `${noun} asked for, whether it began is not known yet`,
      refused: `${noun} refused, ${lowerFirst(nothingWas(verb)).replace(/\.$/, "")}`,
    };
    return { text: `${name}: ${wordIn(texts, result?.id) ?? texts["not-known"]}`, action: "Show" };
  }

  const HostServices = {
    ASKING_TEXT,
    DECIDING_TEXT,
    LIST_COLUMNS,
    LOOK_AGAIN,
    LOOK_OLD_MS,
    TITLE,
    TRACE_WITHIN_MS,
    buttonsFor,
    decisionView,
    detailView,
    groundView,
    laterView,
    listView,
    pauseOf,
    resultView,
    serviceDownText,
    servicePreview,
    toastFor,
    trailRows,
  };

  if (typeof window !== "undefined") {
    window.HostServices = HostServices;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostServices;
  }
})();
