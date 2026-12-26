// What the Monitor itself reads on the server (design:
// docs/plans/2026-12-24-host-monitor-reads-design.md), as data: the place "What the Monitor
// reads", and for one run the section "What the Monitor read meanwhile". Pure; the view draws
// it. The answers are the two forms of GET /api/host/reads: HostReads, and HostReadsWindow for
// a time between fromS and toS. Every word that a person reads of them is here.
//
// A figure that is not known reads "not known", never 0. A 0 is one that was counted.
//
// readsDetail(answer, { failed, told }) -> { state, text, title, lines, facts, sections }
//   answer: the newest HostReads, or null. failed: whether the last request could not be
//   answered; an older answer stays and the first line says so. told: false when the summary
//   has no field "paused": such a server is not asked, and text says that it does not tell.
//   state: "shown", or without an answer "loading", "failed" or "not-told"; text: the one
//     line of those three, "" when shown. lines and sections are empty then.
//   lines: whole sentences for below the title: the state, while a pause by the host's file
//     is in force what is not read either and what still is, since when it counts, and with
//     example data that it is the example's.
//   facts: always empty. The card reader's four stand in a section, below its name.
//   sections: { id, heading, intro, empty, parts, rows, link } as in web/host-monitor-detail.js,
//     with intro, a line above the rows or "", always in this order:
//     "reader": the facts "process", "started", "interval" and "starts". An example without a
//       card reader has no such section.
//     "driver", "engines", "files": the three tables, a row per kind, with
//       rows [{ key, what, often, state, last, times, failed, took }], all of them texts.
//       key: the kind. The parts and their headers are READ_COLUMNS.
//     "helper": such a table for the questions to the host's helper about its services, where
//       the server asks one. An older server, or one where that part is off, has none.
//     "deckterm": such a table for what the rest of DeckTerm reads, some of which a pause by
//       the host's file holds back, as its intro says where such a file is set; its note says
//       whether operators' sessions are looked for by a timer. An older server does not count
//       these, and then there is no such section.
//     "pauses": a note for each of the newest, the newest first.
//     "not-counted": what is not counted, in the sentences for such a server or an older one.
//
// runReads(run, times, { answer, asked, failed, nowS, intervalMs, example }) -> { ask, section }
//   run, times: a run of either sort with its times, as runDetail() of
//     web/host-monitor-detail.js hands them to its option "reads": those of data.runTimes(),
//     or of data.recordedTimes() for a run that is known from its record alone.
//   answer: the newest HostReadsWindow for this run, or null. One of another run must not be
//     handed over: ask.id tells them apart.
//   asked: the ask that this answer is for, as it was handed out here. It says how far the
//     answer can know of the run; without it an answer is never the last one.
//   nowS: the server's time of now, as far as it is known: until then a run is told of which
//     nobody reads now whether it goes on. times does not have it for such a one.
//   intervalMs: how often the server samples, as the summary has it; 5 seconds without it.
//   example: whether the server shows example data, as the summary has it.
//   ask: { id, fromS, toS, over, refreshMs }, the request that is still worth sending, at once
//     and then every refreshMs; null when there is none, or none any more: a run that is over
//     is asked for until an answer that was asked for after its end has its last whole minute,
//     and tells its pauses until its end. id: stays the same while the run goes on, and with
//     its end. over: whether the run has ended.
//   section: the one for runDetail(), with the id "reads". Its part has a fact per kind, with
//     the kind as id, with those of the host's helper where one of them was counted, and
//     "starts", which the example does not have, and then one per kind of
//     the rest of DeckTerm where the server counts them; its first note is the
//     sentence, and others say what is not known yet. Without a count empty says why, and the
//     note tells the pauses all the same, as their times are exact.
//     link: { text, tab: null, detail: { kind: "reads" } }, the way to the place above. It
//     leads to a detail and to no tab.
//
// openText(stillOpen) -> the reads that a pause still waits for, by their kinds, as they are
//   named inside a sentence; "" when none of them is known here. The toolbar's tooltip
//   (web/host-monitor-format.js) takes the words from here too.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function resolveData() {
    if (typeof window !== "undefined" && window.HostMonitorData) return window.HostMonitorData;
    return typeof require !== "undefined" ? require("./host-monitor-data") : null;
  }

  const data = resolveData();
  const { known, datedClock } = data;

  const NOT_KNOWN = "not known";
  const MINUTE_S = 60;
  const QUARTER_S = 900;
  // The longest time the server takes, and as long as it keeps anything.
  const LONGEST_SPAN_S = 30 * 86_400;

  const fact = (id, label, text, detail = "") => ({ id, label, text, detail });
  const part = (facts, notes = []) => ({ heading: "", facts, notes });
  const section = (id, heading, { intro = "", empty = "", parts = [], rows = [], link = null }) => ({ id, heading, intro, empty, parts, rows, link });

  // ----------------------------------------------------------------- figures

  const orNotKnown = (value, write) => (known(value) === null ? NOT_KNOWN : write(value));
  const countText = data.FORMATS.requests;
  const howMany = (count, one) => `${countText(count)} ${count === 1 ? one : `${one}s`}`;
  // The length of an interval or of a limit: "5 s", "1.5 s".
  const lengthText = (ms) => `${Math.round(ms / 100) / 10} s`;

  // What reads took: "0.24 s", "63 s", "1,204 s".
  function tookText(ms) {
    if (ms === 0) return "0 s";
    if (ms < 5) return "under 0.01 s";
    return ms < 9995 ? `${(ms / 1000).toFixed(2)} s` : `${countText(ms / 1000)} s`;
  }

  function timeTaken({ times, totalMs, longestMs }) {
    if (known(totalMs) === null) return NOT_KNOWN;
    // Nothing was read, so there is no longest one either.
    if (times === 0 && totalMs === 0) return tookText(0);
    return `${tookText(totalMs)}, the longest ${orNotKnown(longestMs, tookText)}`;
  }

  // " · 12 a minute"; empty for less than a minute, which says nothing of a minute yet.
  function rateText(times, seconds) {
    if (times === 0 || !(seconds >= MINUTE_S)) return "";
    const rate = (times * MINUTE_S) / seconds;
    const tenths = Math.round(rate * 10) / 10;
    if (tenths < 0.1) return " · under 0.1 a minute";
    return ` · ${tenths >= 10 ? countText(rate) : tenths} a minute`;
  }

  // --------------------------------------------------------------- the kinds

  const every = (ms) => orNotKnown(ms, (pace) => `every ${lengthText(pace)}`);

  // In the order of the tables, of the facts and of the sentence for a run. of: the table.
  // what: what is read. open: the same inside a sentence. often(everyMs): its pace. per: what
  // its limit is for. name: in the sentence for a run; the kinds without one are the server's
  // own files there, added up.
  const KINDS = [
    {
      kind: "cards", of: "driver", name: "the cards",
      what: "Busy share, memory, power and temperature of the cards",
      open: "busy share, memory, power and temperature of the cards",
      often: (ms) => `${every(ms)}, by one program that keeps running`,
    },
    {
      kind: "card-list", of: "driver", name: "short questions to the cards' driver",
      what: "Short questions to the cards' driver: who holds memory on the cards, and at the start which card is which",
      open: "a short question to the cards' driver",
      often: (ms) => orNotKnown(ms, (pause) => `${lengthText(pause)} after the last answer`),
    },
    {
      kind: "processes", of: "files", name: "processes",
      what: "Account, start, program, engine settings of such a process",
      open: "account, start, program and engine settings of a process",
      often: () => "once each; its start again after a pause",
    },
    {
      kind: "engines", of: "engines", name: "engines", per: " per engine",
      what: "The engines' own figures, one page per engine",
      open: "the engines' own figures",
      often: () => "after every list of holders",
    },
    {
      kind: "records", of: "files", name: "run records", per: " per file",
      what: "The run records in the folder that is set",
      open: "the run records in the folder that is set",
      often: every,
    },
    {
      kind: "slot", of: "files",
      what: "The slot file: who has reserved the cards",
      open: "who has reserved the cards",
      often: every,
    },
    {
      kind: "server", of: "files",
      what: "Processor time, memory and load",
      open: "processor time, memory and load",
      often: every,
    },
    {
      kind: "flows", of: "files",
      what: "What goes to the disks and over the network",
      open: "what goes to the disks and over the network",
      often: every,
    },
    {
      kind: "volumes", of: "files", per: " per filesystem",
      what: "How full the filesystems are",
      open: "how full the filesystems are",
      often: (ms) => (ms === MINUTE_S * 1000 ? "once a minute" : every(ms)),
    },
    {
      kind: "groups", of: "files",
      what: "Who uses the processors and the memory",
      open: "who uses the processors and the memory",
      often: every,
    },
    {
      kind: "health", of: "files", per: " per file",
      what: "Temperatures, software arrays, memory errors, pressure",
      open: "temperatures, software arrays, memory errors and pressure",
      often: every,
    },
    {
      kind: "pause-file", of: "files",
      what: "Whether the pause file is there",
      open: "whether the pause file is there",
      often: every,
    },
  ];
  // The look at the pause file is told among the facts only.
  const PAUSE_FILE = "pause-file";
  const NAMED = KINDS.filter(({ name }) => name);
  const OWN_FILES = KINDS.filter(({ kind, name }) => !name && kind !== PAUSE_FILE);
  // The newest of them. An older server does not tell it, and has no count of it for a time
  // before it was there: the others are added up without it then.
  const SLOT_FILE = "slot";
  const ownFiles = (answer) => OWN_FILES.filter(({ kind }) => kind !== SLOT_FILE || known(readOf(answer, kind)?.times) !== null);

  // What is asked of the host's helper about the services: the Monitor's own reads too, but only
  // where the host has such a helper. Where that part is off nothing is said of it.
  const HELPER_KINDS = [
    {
      kind: "services", name: "the state of the services",
      what: "The state of the services that the host defines",
      open: "the state of the services that the host defines",
      often: (ms) => `${every(ms)}; more often while one is being started or stopped`,
    },
    {
      kind: "service-actions", name: "looks and actions for a service",
      what: "Looks and actions for a service",
      open: "a look or an action for a service",
      often: () => "only when somebody presses",
    },
  ];
  const asksHelper = (answer) => HELPER_KINDS.some(({ kind }) => (readOf(answer, kind)?.state ?? "off") !== "off");
  // An answer for a time tells no state: there a part that is off shows by having no count.
  const countsHelper = (answer) =>
    HELPER_KINDS.some(({ kind }) => {
      const { times, failures } = readOf(answer, kind) ?? {};
      return (known(times) ?? 0) > 0 || (known(failures) ?? 0) > 0;
    });

  // What the rest of DeckTerm reads, in the order of its table, of the facts and of its
  // sentence for a run. Only those that a pause by the host's file holds back can be waited
  // for, so only they have words for that (open).
  const OTHER_KINDS = [
    {
      kind: "toolbar", name: "the toolbar's figures",
      what: "Processor, memory and disk figures for the toolbar",
      open: "the toolbar's figures",
      often: () => "every 10 s for each page that is in view",
    },
    {
      kind: "process-list", name: "the list of all processes",
      what: "The list of all processes, by which DeckTerm tells which agent runs in a terminal",
      open: "the list of all processes for a page",
      often: () => "for the lists of an open page, when an agent says that it is done, when a session is taken up again, and for alerts when an operator session is found",
    },
    {
      kind: "self-check", name: "its check of itself", per: " per check",
      what: "DeckTerm's check of itself: the free space of its own folder, a trial write, a question to its own terminal server",
      often: (ms) => `${every(ms)}; a request for its health starts one more only when none is under way and none of the last 5 s can answer`,
    },
    {
      // A few of these questions have no limit, and some a shorter one.
      kind: "own-tmux", name: "questions to its own terminal server", per: " for most of them",
      what: "Questions to DeckTerm's own terminal server, a short program each",
      often: () => "for each terminal in which an agent prints, and when a terminal is attached, resized or ended",
    },
    {
      kind: "operators", name: "looks for operator sessions", per: " per question",
      what: "The look for operator sessions",
      open: "a look for operator sessions",
      often: () => "with the lists of an open page",
    },
    {
      kind: "list-git", name: "git for the list of terminals", per: " per program",
      what: "git for the folders in the list of terminals",
      open: "git for the list of terminals",
      often: () => "each folder is looked at once a minute at most, which can take several short programs, while a page asks for the list",
    },
  ];
  const isOther = (kind) => OTHER_KINDS.some((each) => each.kind === kind);
  // Whether the server counts them; an older one does not.
  const countsOthers = ({ reads }) => (reads ?? []).some(({ kind }) => isOther(kind));

  const openText = (stillOpen) =>
    [...KINDS, ...HELPER_KINDS, ...OTHER_KINDS].filter(({ kind, open }) => open && stillOpen.includes(kind)).map(({ open }) => open).join("; ");

  const readOf = (answer, kind) => (answer.reads ?? []).find((read) => read.kind === kind) ?? null;

  // What a pause by the host's file holds back beside the reads of the cards, and what goes on
  // in it, each as it is named inside a sentence.
  const HELD_OWN = [
    ["server", "processor time, memory and load"],
    ["flows", "what goes to the disks and over the network"],
    ["volumes", "how full the filesystems are"],
    ["groups", "who uses the server"],
    ["health", "temperatures, software arrays, memory errors and pressure"],
    ["slot", "who has reserved the cards"],
    ["services", "the state of the services that the host defines"],
  ];
  const HELD_OTHERS = [
    ["toolbar", "the toolbar's figures"],
    ["process-list", "the list of all processes for the lists of a page"],
    ["operators", "the look for operator sessions"],
    ["list-git", "git for the list of terminals"],
  ];
  const GOES_ON = [
    ["process-list", "the list of all processes when an agent says that it is done and when a session is taken up again"],
    ["self-check", "DeckTerm's check of itself"],
    ["own-tmux", "questions to its own terminal server"],
  ];
  // "a and b", "a, b, and c"
  const inSeries = (names) => (names.length < 3 ? names.join(" and ") : `${names.slice(0, -1).join(", ")}, and ${names.at(-1)}`);
  const HELD_OTHERS_TEXT = inSeries(HELD_OTHERS.map(([, text]) => text));

  // Whether such a file is set. An older server says "none", or nothing.
  const hasPauseFile = ({ paused }) => (paused?.file ?? "none") !== "none";

  // --------------------------------------------------- the place in the page

  const TITLE = "What the Monitor reads";
  const READ_COLUMNS = [
    ["what", "What"],
    ["often", "How often"],
    ["state", "State"],
    ["last", "Last"],
    ["times", "Times"],
    ["failed", "Failed"],
    ["took", "Time taken"],
  ];
  const TABLES = [
    ["driver", "Asks the cards' driver"],
    ["engines", "Asks the engines"],
    ["files", "Reads files of the server"],
  ];
  const NOTHING_READS = "nothing reads the cards.";
  const EXAMPLE_TURNS = "These are the turns of the example: nothing of this server is read.";
  // What the rest of DeckTerm reads is real with example data too: where it is counted, that is said.
  const EXAMPLE_BESIDE_OTHERS =
    "These are the turns of the example: the Monitor itself reads nothing of this server. The other parts of DeckTerm, below, are counted as they are.";
  // The look at a pause file is real too, and so is the pause.
  const EXAMPLE_WITH_PAUSE_FILE =
    "These are the turns of the example: the Monitor itself reads nothing of this server but whether the pause file is there, and while the host pauses the turns stop too. The other parts of DeckTerm, below, are counted as they are.";
  const EXAMPLE_IN_RUN = "The Monitor's own counts are the turns of the example: it reads nothing of this server.";
  const EXAMPLE_IN_RUN_WITH_PAUSE_FILE =
    "The Monitor's own counts are the turns of the example: it reads nothing of this server but whether the pause file is there.";
  const OTHERS_ARE_REAL = "The other parts of DeckTerm are counted as they are.";
  // The server tells no count of them already where a part of the time lacks them.
  const OTHERS_NOT_KNOWN =
    "What the other parts of DeckTerm read in this time is not known: for at least a part of it they were not counted.";
  const OTHERS_TITLE = "Other parts of DeckTerm";
  // By what the server says of the pause file.
  const OTHERS_INTROS = {
    none: "Read by DeckTerm outside the Monitor. No pause stops these.",
    absent: `Read by DeckTerm outside the Monitor. The switch on this page stops none of these. A pause by the host holds back ${HELD_OTHERS_TEXT}.`,
    held: "Read by DeckTerm outside the Monitor. Some of these are held back now; the state of each says so.",
  };
  const ALERTS_ON =
    "Alerts for operator sessions are on: a timer of 20 seconds makes DeckTerm look for operator sessions, also while no page is open, unless a look is under way or a fresh one can answer; a look that finds one reads the list of all processes.";
  const ALERTS_OFF = "Alerts for operator sessions are off.";
  const alertsHeld = (during) =>
    `Alerts for operator sessions are on, but nobody looks for operator sessions ${during}. One that begins to wait for an answer meanwhile is announced after the pause.`;
  const HELPER_NOT_COUNTED =
    "Where each person has an account of their own on the server, the questions that go through a helper to that person's own terminal server are not counted; those to DeckTerm's shared one are.";
  // Whoever measures has to know what no pause stops, with a pause file and without one.
  // counted: the questions of such a click that are counted all the same.
  const notCountedHere = (counted) => [
    `Not counted, and stopped by no pause: what a person starts by a click (git, search, files, tasks, Setup), but for its questions to DeckTerm's own terminal server${counted}, which are counted above; git that a page starts by itself (its view of changes when the folder changes, and fetching by a timer where a person has set one); the start of the server; and DeckTerm's reads of its own logs and database.`,
    HELPER_NOT_COUNTED,
  ];
  // The same for an older server, which counts nothing of the rest of DeckTerm: what that reads
  // of the server and starts by itself.
  const OTHER_READS = [
    "Other parts of DeckTerm read the server too. They are not counted here, and no pause stops them.",
    "For a page that is in view: the processor, memory and disk figures of the toolbar, every 10 seconds.",
    "For the lists of an open page, also of one that is not in view: the list of all processes, by which DeckTerm tells which agent runs in a terminal. The same list is read when an agent says that it is done, when a session is taken up again, and, where alerts for operator sessions are switched on, when a look for them, which a timer asks for every 20 seconds, finds one.",
    "Once a minute, and when its health is asked for and no fresh check can answer: DeckTerm's check of itself, with the free space of its own folder.",
    "DeckTerm also starts short programs by itself: questions to its own terminal server for each terminal in which an agent prints, and git for the folders in the list of terminals.",
  ];
  // As many as the server sends at most.
  const MOST_PAUSES = 10;

  // A moment as it is written beside the time of the answer.
  const besideAnswer = ({ atMs }, options) => (ms) => datedClock(ms, { besideMs: atMs, ...options });

  // It is in force only since the reads had stopped, which the open entry in the list of
  // pauses has. Without that entry only the moment is known at which it was asked for, and it
  // is told as that.
  function sinceText(answer, by, askedMs) {
    const clock = besideAnswer(answer);
    const open = (answer.pauses ?? []).find((pause) => pause.by === by && known(pause.endedMs) === null);
    const stoppedMs = known(open?.stoppedMs);
    if (stoppedMs === null) return known(askedMs) === null ? ", since when is not known" : ` (asked for ${clock(askedMs)})`;
    const wantedMs = known(askedMs) ?? known(open.askedMs);
    const differs = wantedMs !== null && Math.abs(stoppedMs - wantedMs) >= 1000;
    return ` since ${clock(stoppedMs)}${differs ? ` (asked for ${datedClock(wantedMs, { besideMs: stoppedMs })})` : ""}`;
  }

  function pausedLine(answer) {
    const { paused } = answer;
    switch (data.pauseCause(paused)) {
      case "switch":
        return `Paused on this page${sinceText(answer, "switch", paused.switchSinceMs)}: ${NOTHING_READS}`;
      case "host":
        return `Paused by the host${sinceText(answer, "file", paused.fileSinceMs)}: ${NOTHING_READS}`;
      case "both":
        return `Paused by the host${sinceText(answer, "file", paused.fileSinceMs)}, and on this page: ${NOTHING_READS}`;
      case "unchecked":
        return "Paused: the pause file could not be checked. Nothing reads the cards.";
      case "first-look":
        return "Reading has not begun: DeckTerm is looking whether the pause file is there.";
      default:
        return `Paused: ${NOTHING_READS}`;
    }
  }

  // In force is a pause only when no read that it ends is open any more, also where a
  // server says "on" before that.
  const isInForce = ({ quietState, paused }) => quietState === "on" && (paused?.stillOpen ?? []).length === 0;

  function stateText(answer) {
    const { quietState, paused } = answer;
    if (quietState === "failed") return "Cannot stop the reader: it may still be reading the cards.";
    if (isInForce(answer)) return pausedLine(answer);
    // Something pauses and it is not in force.
    if (quietState === "on" || quietState === "stopping" || data.pauseCause(paused) !== null) {
      const stillOpen = paused?.stillOpen ?? [];
      const pausing = paused?.file === "present" ? "Pausing for the host." : "Pausing.";
      if (stillOpen.length === 0) return `${pausing} The card reader has not ended yet.`;
      const open = openText(stillOpen);
      return open === "" ? `${pausing} A read of the server has not come back yet.` : `${pausing} Still open: ${open}.`;
    }
    return "Reading. Nothing is paused.";
  }

  // What else is not read while a pause by the file is in force, and what still is: two lines,
  // else none. What is off or not there is in neither, as no pause changes it. Before the
  // first look nothing has begun that could be held back.
  function heldLines(answer) {
    if (!data.hostPauses(answer) || !isInForce(answer) || data.pauseCause(answer.paused) === "first-look") return [];
    const named = (kinds) =>
      kinds.filter(([kind]) => !["off", "not-there"].includes(readOf(answer, kind)?.state ?? "off")).map(([, text]) => text);
    const [own, others, goOn] = [named(HELD_OWN), named(HELD_OTHERS), named(GOES_ON)];
    const during = answer.paused.file === "present" ? "while the host pauses" : "until the file can be checked";
    const beside = others.length === 0 ? "" : ` And, of the other parts of DeckTerm: ${inSeries(others)}.`;
    const stillRead = goOn.length === 0 ? "" : ` Still read by the other parts of DeckTerm: ${inSeries(goOn)}.`;
    return [
      // The server's own figures are never off, so there is always one to name.
      ...(own.length === 0 ? [] : [`Not read either ${during}: ${own.join("; ")}.${beside}`]),
      `Still read by the Monitor: only whether the pause file is there.${stillRead}`,
    ];
  }

  function linesOf(answer, failed) {
    const others = countsOthers(answer);
    const pages = others
      ? "Open pages do not change the Monitor's own counts; those of the other parts of DeckTerm follow the pages that are open."
      : "Open pages do not change these counts.";
    const lines = [
      stateText(answer),
      ...heldLines(answer),
      `Counted since the Monitor started, ${orNotKnown(answer.sinceMs, (ms) => datedClock(ms, { seconds: false }))}. ${pages}`,
    ];
    if (failed) lines.unshift(`The newest counts could not be read. Trying again. These are from ${datedClock(answer.atMs)}.`);
    const beside = hasPauseFile(answer) ? EXAMPLE_WITH_PAUSE_FILE : EXAMPLE_BESIDE_OTHERS;
    if (answer.example) lines.push(others ? beside : EXAMPLE_TURNS);
    return lines;
  }

  function readerSection({ cardReader }) {
    const build = (content) => section("reader", "The card reader", content);
    if (!cardReader) return build({ empty: "There is no card reader." });
    const { pid, startedAtMs, intervalMs, starts } = cardReader;
    // One that was started can have a number that nobody knows.
    const none = known(pid) === null && known(startedAtMs) === null;
    return build({
      parts: [
        part([
          fact("process", "Process", none ? "none now" : orNotKnown(pid, String)),
          fact("started", "Started", none ? "none now" : orNotKnown(startedAtMs, (ms) => datedClock(ms))),
          fact("interval", "Interval", orNotKnown(intervalMs, lengthText)),
          fact("starts", "Started so often", orNotKnown(starts, (count) => howMany(count, "time"))),
        ]),
      ],
    });
  }

  // What a paused kind reads while its pause is not in force, else "". The cards wait for
  // their reader to end, the others for a read of their own that has not come back. "failed"
  // says only that nobody saw the reader end: it can have ended all the same.
  function notInForce({ quietState, paused, cardReader }, kind) {
    const stillOpen = paused?.stillOpen ?? [];
    if (kind === "cards" && quietState === "failed") return "Stop not confirmed";
    if (stillOpen.includes(kind)) return "Pausing";
    if (kind !== "cards" || quietState === "on") return "";
    // While the pause waits for a read of another kind the reader can have ended already.
    const runs = known(cardReader?.pid) !== null || known(cardReader?.startedAtMs) !== null;
    return quietState === "stopping" && stillOpen.length > 0 && !runs ? "" : "Pausing";
  }

  // After so many paces without a read nobody can say that a failure still goes on.
  const RECENT_PACES = 3;

  // "Failing since" says that it still fails, so it is only for what is tried again and again:
  // for a kind with a pace whose last read is recent. The cards' program sends by itself, and
  // that nothing comes from it is the failure, so of the cards it always holds. The engines are
  // judged by their rounds: one of a round has failed, and the last read can be a good one.
  function failingText(answer, { kind, failingSinceMs, lastAtMs, everyMs }) {
    const clock = besideAnswer(answer, { seconds: false });
    const [sinceMs, lastMs, paceMs] = [known(failingSinceMs), known(lastAtMs), known(everyMs)];
    const isRecent = paceMs !== null && lastMs !== null && answer.atMs - lastMs <= RECENT_PACES * paceMs;
    if (kind === "cards" || isRecent) return sinceMs === null ? "Failing, since when is not known" : `Failing since ${clock(sinceMs)}`;
    const what = kind === "engines" ? "A read of the last round failed" : "The last read failed";
    if (lastMs === null && sinceMs === null) return what;
    return `${what} (${clock(Math.max(lastMs ?? sinceMs, sinceMs ?? lastMs))})`;
  }

  // What a kind reads that the pause file holds back. alsoHere: whether the switch pauses it too.
  function heldState({ paused }, kind, alsoHere) {
    if (data.pauseCause(paused) === "first-look") return "Not begun: the pause file is being looked for";
    if (paused?.file === "unknown") return "Paused: the pause file could not be checked";
    // The two events are the same on every server that a file can pause, so no field names them.
    if (kind === "process-list") {
      return "Paused by the host for the lists of a page; still read when an agent says that it is done and when a session is taken up again";
    }
    return `Paused by the host${alsoHere ? " and on this page" : ""}`;
  }

  function readState(answer, read) {
    const { kind, state, pausedBy, partly } = read;
    const by = (cause) => (pausedBy ?? []).includes(cause);
    switch (state) {
      case "off":
        if (isOther(kind)) return "Not in this DeckTerm";
        return kind === PAUSE_FILE ? "No pause file is set" : "Off by the deployment";
      case "not-there":
        return "Not there on this server";
      case "paused": {
        const waits = notInForce(answer, kind);
        if (waits !== "") return waits;
        if (by("file")) return heldState(answer, kind, by("switch"));
        return by("switch") ? "Paused on this page" : "Paused";
      }
      case "failing":
        return failingText(answer, read);
      case "reading":
        if (known(read.lastAtMs) === null) return "Nothing read yet";
        return partly ? "Reading; the last one was incomplete" : "Reading";
      default:
        return NOT_KNOWN;
    }
  }

  function readRow(answer, { kind, what, often, per = "" }) {
    const read = readOf(answer, kind);
    if (read === null) return null;
    const limit = known(read.limitMs) === null ? "no limit" : `at most ${lengthText(read.limitMs)}${per}`;
    const countedS = (answer.atMs - answer.sinceMs) / 1000;
    return {
      key: kind,
      what,
      // The pace and the limit are sent also for what is off, and nothing keeps them.
      often: read.state === "off" ? "not read" : `${often(read.everyMs)} · ${limit}`,
      state: readState(answer, read),
      last: known(read.lastAtMs) === null ? "none yet" : besideAnswer(answer)(read.lastAtMs),
      times: orNotKnown(read.times, (times) => `${countText(times)}${rateText(times, countedS)}`),
      failed: orNotKnown(read.failures, countText),
      took: timeTaken(read),
    };
  }

  const rowsOf = (answer, kinds) => kinds.map((each) => readRow(answer, each)).filter(Boolean);

  function tableSection(answer, [id, heading]) {
    const rows = rowsOf(answer, KINDS.filter(({ of }) => of === id));
    return section(id, heading, { empty: rows.length > 0 ? "" : "Not known", rows });
  }

  function helperSection(answer) {
    return section("helper", "Asks the host's helper", { rows: rowsOf(answer, HELPER_KINDS) });
  }

  function othersSection(answer) {
    const { operatorAlerts, paused } = answer;
    const held = data.heldWords(answer);
    const on = held === null ? ALERTS_ON : alertsHeld(held.during);
    const alerts = typeof operatorAlerts === "boolean" ? [part([], [operatorAlerts ? on : ALERTS_OFF])] : [];
    const intro = held === null ? (OTHERS_INTROS[paused?.file] ?? OTHERS_INTROS.none) : OTHERS_INTROS.held;
    return section("deckterm", OTHERS_TITLE, { intro, rows: rowsOf(answer, OTHER_KINDS), parts: alerts });
  }

  // Whether a pause by the file is one in which nobody ever saw the file: it could only not be
  // checked, and is not told as the host's. A server that does not say saw it.
  const isUnchecked = ({ by, seen }) => by === "file" && seen === false;

  // One pause of the list. It holds from when the reads had stopped, not from when it was
  // asked for.
  function pauseText({ by, askedMs, stoppedMs, endedMs, endUnseen, seen }) {
    const byFile = isUnchecked({ by, seen }) ? "The pause file could not be checked" : "By the host";
    const who = by === "file" ? byFile : "On this page";
    const [beganMs, overMs] = [known(stoppedMs), known(endedMs)];
    if (beganMs === null) {
      const asked = `${who}: asked for ${datedClock(askedMs)}`;
      if (overMs === null) return `${asked}, not in force yet`;
      const over = datedClock(overMs, { besideMs: askedMs });
      return endUnseen ? `${asked}, over by ${over}, nobody saw whether it was in force` : `${asked}, over by ${over} without being in force`;
    }
    const began = `${who}: ${datedClock(beganMs)}`;
    if (overMs === null) return `${began}, still going on`;
    const over = datedClock(overMs, { besideMs: beganMs });
    return endUnseen ? `${began}, over by ${over}, nobody saw the end` : `${began} to ${over}`;
  }

  function pausesSection({ pauses }) {
    const build = (content) => section("pauses", "Pauses", content);
    if (!Array.isArray(pauses)) return build({ empty: "Not known" });
    if (pauses.length === 0) return build({ empty: "None that is known" });
    const cut = pauses.length >= MOST_PAUSES ? ["No more than the newest ten are listed here."] : [];
    return build({ parts: [part([], [...pauses.map(pauseText), ...cut])] });
  }

  function readsDetail(answer, { failed = false, told = true } = {}) {
    const without = (state, text) => ({ state, text, title: TITLE, lines: [], facts: [], sections: [] });
    if (!told) return without("not-told", "This server does not tell what the Monitor reads.");
    if (!answer) return failed ? without("failed", "The counts could not be read. Trying again.") : without("loading", "Loading");
    // One of the lines says already that these are the turns of the example.
    const readerTold = Boolean(answer.cardReader) || !answer.example;
    const others = countsOthers(answer);
    const helper = asksHelper(answer);
    const notCounted = others ? notCountedHere(helper ? " and to the host's helper" : "") : OTHER_READS;
    return {
      state: "shown",
      text: "",
      title: TITLE,
      lines: linesOf(answer, failed),
      facts: [],
      sections: [
        ...(readerTold ? [readerSection(answer)] : []),
        ...TABLES.map((table) => tableSection(answer, table)),
        ...(helper ? [helperSection(answer)] : []),
        ...(others ? [othersSection(answer)] : []),
        pausesSection(answer),
        section("not-counted", "Not counted here", { parts: [part([], notCounted)] }),
      ],
    };
  }

  // ------------------------------------------------------------- for one run

  const NO_TIMES = "Its record gives no usable times.";
  const NOT_COUNTED = "Not known: the Monitor has no samples for this time, so its counts are not told.";
  const NO_QUARTER = "No whole quarter of an hour lies inside this run, and minutes are kept for 48 hours only.";
  const NOT_YET = "No whole minute of this run is counted yet.";
  const END_NOT_YET = "The end of this run is not counted yet.";
  const FAILED_AGAIN = "The newest counts could not be read. Trying again.";
  const MANY_PAUSES = 5;

  const tooShort = ({ going }) => `This run is too short${going ? " so far" : ""}: no whole minute lies inside it.`;

  // The run's own time in whole seconds, or null when its record does not give it. A pause
  // begins after the last sight of a run, so one whose end nobody saw is told until it was
  // found gone, and one of which nobody reads now whether it goes on until now (nowS).
  // going: whether it goes on, for all that is known. foundGone: whether nobody saw its end.
  // lastSeenS: its last sight when nobody reads now, else null.
  function spanOf(run, times, nowS) {
    if (known(run.firstSeenS) === null) {
      const recorded = { id: run.id, fromS: Math.ceil(times.startS), toS: Math.floor(times.endS) };
      return times.both ? { ...recorded, going: false, foundGone: false, lastSeenS: null } : null;
    }
    const foundGone = times.state === "unseen";
    const unread = times.state === "unread";
    let { toS } = times;
    if (foundGone) toS = run.endedAtS;
    if (unread) toS = Math.max(toS, known(nowS) ?? toS);
    return {
      id: data.runKey(run), fromS: Math.ceil(run.firstSeenS), toS: Math.floor(toS),
      going: unread || times.state === "running", foundGone, lastSeenS: unread ? run.lastSeenS : null,
    };
  }

  // What kind of end the run's time has, behind "this run", for what is known until then.
  // besideMs: a moment whose day is said already, or null.
  function endText({ toS, going, foundGone }, besideMs) {
    if (foundGone) return ` until ${datedClock(toS * 1000, { besideMs, seconds: false })}, when the run was found gone`;
    return going ? " so far" : "";
  }

  // The whole rows of the answer's length that lie inside a time; none when toS is not later.
  const wholeRows = ({ fromS, toS }, { stepS }) => ({
    fromS: Math.ceil(fromS / stepS) * stepS,
    toS: Math.floor(toS / stepS) * stepS,
  });
  const isEmpty = ({ fromS, toS }) => toS <= fromS;

  // Until when the answer tells the pauses of the run: no further than was asked for, nor than
  // the server knew then. One that does not say what it was asked for knows what it counted.
  function toldUntilS(answer, asked, span) {
    const serverS = known(answer.pausesToS);
    return Math.min(span.toS, known(asked?.toS) ?? serverS ?? answer.toS, serverS ?? Infinity);
  }

  // From when on it tells them: a run can be longer than the longest time that is asked for.
  const toldFromS = (asked, span) => Math.max(span.fromS, known(asked?.fromS) ?? span.toS - LONGEST_SPAN_S);

  // Whether no other answer can bring more: the run is over, this one was asked for after its
  // end, and it has all of its whole rows and its pauses until its end. One from before the
  // end can have the same last whole minute, and lack a pause in the part of a minute behind it.
  function isFinal(answer, asked, span) {
    if (span.going || !answer || !asked?.over || asked.toS !== span.toS) return false;
    if (toldUntilS(answer, asked, span) < span.toS) return false;
    const whole = wholeRows(span, answer);
    return isEmpty(whole) || answer.toS >= whole.toS;
  }

  function askOf(span, answer, asked) {
    if (isFinal(answer, asked, span)) return null;
    const fromS = Math.max(span.fromS, span.toS - LONGEST_SPAN_S);
    // The pace of the run's other figures, and never more than once a minute.
    const { refreshMs } = data.tierFor(span.toS - fromS, 0);
    return { id: span.id, fromS, toS: span.toS, over: !span.going, refreshMs: Math.max(refreshMs, MINUTE_S * 1000) };
  }

  // Why the answer has no count, else "".
  function whyNoCount(answer, span) {
    if (isEmpty(answer)) {
      const whole = wholeRows(span, answer);
      if (isEmpty(whole)) return answer.stepS === QUARTER_S ? NO_QUARTER : tooShort(span);
      return answer.stepS !== QUARTER_S && answer.toS < whole.toS ? NOT_YET : NOT_COUNTED;
    }
    return known(answer.sampledS) !== null && answer.sampledS > 0 ? "" : NOT_COUNTED;
  }

  // "UTC+1", "UTC+5:30", "UTC": the browser's zone at that moment.
  function zoneText(atS) {
    const ahead = -new Date(atS * 1000).getTimezoneOffset();
    if (ahead === 0) return "UTC";
    const minutes = Math.abs(ahead) % 60;
    const hours = Math.floor(Math.abs(ahead) / 60);
    return `UTC${ahead < 0 ? "−" : "+"}${hours}${minutes === 0 ? "" : `:${String(minutes).padStart(2, "0")}`}`;
  }

  function betweenText({ fromS, toS }) {
    const from = datedClock(fromS * 1000, { seconds: false });
    const to = datedClock(toS * 1000, { besideMs: fromS * 1000, seconds: false });
    const [zone, zoneAtEnd] = [zoneText(fromS), zoneText(toS)];
    // The clocks can have been changed meanwhile.
    return `Between ${from}${zone === zoneAtEnd ? "" : ` (${zone})`} and ${to} (${zoneAtEnd})`;
  }

  // "the 40 whole minutes of this run", with " until 10:41" where the answer lacks later ones,
  // and without "the" where it lacks some at the beginning.
  function stepsText(answer, span) {
    const whole = wholeRows(span, answer);
    const all = answer.fromS <= whole.fromS;
    const count = Math.round((answer.toS - answer.fromS) / answer.stepS);
    const unit = answer.stepS === QUARTER_S ? ["whole quarter of an hour", "whole quarters of an hour"] : ["whole minute", "whole minutes"];
    const besideMs = answer.fromS * 1000;
    const end = answer.toS < whole.toS ? ` until ${datedClock(answer.toS * 1000, { besideMs, seconds: false })}` : endText(span, besideMs);
    const seen = span.lastSeenS === null ? "" : ` (last seen ${datedClock(span.lastSeenS * 1000, { besideMs, seconds: false })})`;
    return `${all ? "the " : ""}${count === 1 ? "one" : countText(count)} ${unit[count === 1 ? 0 : 1]} of this run${end}${seen}`;
  }

  // The sum of a figure over several kinds; null when one of them is not known.
  const sumOf = (answer, kinds, figure) =>
    kinds.reduce((sum, { kind }) => {
      const value = known(readOf(answer, kind)?.[figure]);
      return sum === null || value === null ? null : sum + value;
    }, 0);

  const timesText = (times) => (times === null ? "(how often is not known)" : howMany(times, "time"));

  // The files of a kind that has them, else "". A read that was given up can come back in a
  // later minute than the one it is counted in, so there can be files without a read.
  function filesText({ kind, times, files }) {
    if (kind !== "processes" || known(times) === null) return "";
    if (known(files) === null) return times > 0 ? "files not known" : "";
    return times > 0 || files > 0 ? howMany(files, "file") : "";
  }

  // The kinds of the host's helper that belong into the sentences for a run. One without a count
  // is from before the part was there, and says nothing of those that have one.
  const helperKinds = (answer) => (countsHelper(answer) ? HELPER_KINDS.filter(({ kind }) => known(readOf(answer, kind)?.times) !== null) : []);

  function countsSentence(answer, span) {
    const named = [...NAMED, ...helperKinds(answer)].map(({ kind, name }) => {
      const read = readOf(answer, kind);
      const files = read === null ? "" : filesText(read);
      return `${name} ${timesText(known(read?.times))}${files === "" ? "" : ` (${files})`}`;
    });
    const own = `and the server's own files ${timesText(sumOf(answer, ownFiles(answer), "times"))}`;
    return `${betweenText(answer)}, ${stepsText(answer, span)}, the Monitor read: ${[...named, own].join(", ")}.`;
  }

  function failuresSentence(answer) {
    const failures = sumOf(answer, [...NAMED, ...ownFiles(answer), ...helperKinds(answer)], "failures");
    if (failures === null) return "How many failed is not known.";
    return failures === 0 ? "None failed." : `${countText(failures)} failed.`;
  }

  // Whether a count of them is known: a server that counts them has none of a time before it did.
  const knowsOthers = (answer) => OTHER_KINDS.some(({ kind }) => known(readOf(answer, kind)?.times) !== null);

  // What the rest of DeckTerm read in the same time; "" from an older server.
  function othersSentence(answer) {
    if (!countsOthers(answer)) return "";
    if (!knowsOthers(answer)) return OTHERS_NOT_KNOWN;
    const counts = OTHER_KINDS.map(({ kind, name }) => {
      const read = readOf(answer, kind);
      return { name, times: known(read?.times), failures: known(read?.failures) };
    });
    const told = counts.map(({ name, times }) => `${name} ${timesText(times)}`);
    const failures = sumOf(answer, OTHER_KINDS, "failures");
    let failed = "None of these failed.";
    if (failures === null) failed = "How many of these failed is not known.";
    else if (failures > 0) {
      const which = counts.filter((each) => each.failures > 0).map((each) => `${each.name} ${timesText(each.failures)}`);
      failed = `${countText(failures)} of these failed: ${which.join(", ")}.`;
    }
    return `${OTHERS_TITLE} meanwhile: ${told.slice(0, -1).join(", ")}, and ${told.at(-1)}. ${failed}`;
  }

  // The time is worked out from the samples of the server, each of which stands for one
  // interval. At the ends of the window one or two can be missing without any gap: only so
  // much is not told.
  const USUAL_INTERVAL_MS = 5000;
  // whose: whose counts are meant, the Monitor's or those of all sentences before it.
  function unknownSentence({ fromS, toS, sampledS }, intervalMs, whose) {
    const lengthS = toS - fromS;
    const missedS = Math.max(0, lengthS - sampledS);
    const allowedS = Math.min((2 * (known(intervalMs) ?? USUAL_INTERVAL_MS)) / 1000, MINUTE_S);
    if (missedS < allowedS) return "";
    const total = Math.round(lengthS / MINUTE_S);
    // Why they are missing is not known, and counts of that time can be among those that are
    // told: they can be written later, with the next sample.
    return `For ${exactLength(missedS * 1000)} of ${total === 1 ? "this minute" : `these ${howMany(total, "minute")}`} the Monitor has no samples, so ${whose} counts can be incomplete.`;
  }

  // "12 min 3 s", "1 h 5 s"
  function exactLength(ms) {
    return ms < 1000 ? "under 1 s" : secondsText(Math.round(ms / 1000));
  }

  // The same for what it was at most: never less than it can have been.
  const upToLength = (ms) => `up to ${secondsText(Math.ceil(ms / 1000))}`;

  function secondsText(seconds) {
    const parts = [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "min"], [seconds % 60, "s"]];
    return parts.filter(([size]) => size > 0).map(([size, unit]) => `${size} ${unit}`).join(" ");
  }

  // Stretches as they follow each other, those that touch as one.
  function joined(stretches) {
    const found = [];
    for (const { fromMs, toMs } of [...stretches].sort((a, b) => a.fromMs - b.fromMs)) {
      const last = found.at(-1);
      if (last && fromMs <= last.toMs) last.toMs = Math.max(last.toMs, toMs);
      else found.push({ fromMs, toMs });
    }
    return found;
  }

  // How long they are together, in milliseconds: only the sum is ever rounded.
  const lengthOf = (stretches) => joined(stretches).reduce((sum, { fromMs, toMs }) => sum + toMs - fromMs, 0);

  // The pauses inside a time, cut to it. opens, ends: whether that is where they really began
  // and ended. isSure: false where nobody saw the end. Such a one is certain for the moment
  // alone at which it came into force, and where that is not known either, not even then.
  function pausesInside({ pauses }, { fromS, toS }) {
    const [firstMs, lastMs] = [fromS * 1000, toS * 1000];
    return pauses
      .filter(({ stoppedMs, endUnseen }) => known(stoppedMs) !== null || endUnseen)
      .map(({ by, askedMs, stoppedMs, endedMs, endUnseen, seen }) => {
        const beganMs = known(stoppedMs) ?? askedMs;
        const overMs = known(endedMs) ?? Infinity;
        return {
          by, seen, isSure: !endUnseen, wasInForce: known(stoppedMs) !== null, beganMs, overMs,
          fromMs: Math.max(beganMs, firstMs), toMs: Math.min(overMs, lastMs),
          opens: beganMs > firstMs, ends: overMs < lastMs,
        };
      })
      .filter(({ fromMs, toMs }) => toMs > fromMs)
      .sort((a, b) => a.fromMs - b.fromMs);
  }

  function byWhom({ by, seen }) {
    if (isUnchecked({ by, seen })) return "by a failed check of the pause file";
    return by === "file" ? "by the host" : "on this page";
  }

  // "a, b and c"
  const listed = (names) => (names.length < 2 ? names.join() : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`);

  // Who paused all of this time, or null.
  function pausedThroughout(pauses, { fromS, toS }) {
    const covers = (own) => {
      const [first] = joined(own);
      return first !== undefined && first.fromMs <= fromS * 1000 && first.toMs >= toS * 1000;
    };
    const [host, page] = ["file", "switch"].map((cause) => pauses.filter(({ by }) => by === cause));
    const [byHost, onPage] = [covers(host), covers(page)];
    if (!byHost && !onPage && !covers(pauses)) return null;
    // Where one alone held all of the time, the other adds nothing.
    const meant = [...(onPage && !byHost ? [] : host), ...(byHost && !onPage ? [] : page)];
    return listed([...new Set(meant.map(byWhom))]);
  }

  function onePause({ by, seen, fromMs, toMs, opens, ends }, besideMs) {
    const from = datedClock(fromMs, { besideMs });
    let when = "all the time";
    if (opens && ends) when = `from ${from} to ${datedClock(toMs, { besideMs: fromMs })}`;
    else if (opens) when = `from ${from} on`;
    else if (ends) when = `until ${datedClock(toMs, { besideMs })}`;
    return `${byWhom({ by, seen })} ${when}`;
  }

  // One whose end nobody saw, with all that is certain of it.
  function unseenPause({ by, seen, beganMs, overMs, wasInForce }, besideMs) {
    const from = datedClock(beganMs, { besideMs });
    const over = Number.isFinite(overMs) ? ` (it was over by ${datedClock(overMs, { besideMs: beganMs })})` : "";
    const who = byWhom({ by, seen });
    if (wasInForce) return `a pause ${who} began ${from} and nobody saw its end${over}`;
    return `a pause ${who} was asked for ${from} and nobody saw whether it was in force${over}`;
  }

  // The first of them, and how many more there are.
  function listOf(pauses, write) {
    const told = pauses.slice(0, MANY_PAUSES).map(write);
    const left = pauses.length - told.length;
    if (left > 0) told.push(`${left} more ${left === 1 ? "time" : "times"}`);
    return listed(told);
  }

  // For what time the pauses are told, at the beginning of each sentence of them, as each can
  // be quoted alone; "It" when that is all of the run. Without counts no other sentence says
  // which part of the run is meant, so this one does. who: "it" or "the Monitor".
  function timeOfPauses(told, span, besideMs, who) {
    const clock = (atS) => datedClock(atS * 1000, { besideMs });
    const isOld = told.toS < span.toS;
    if (told.fromS <= span.fromS) return isOld ? `Up to ${clock(told.toS)} ${who}` : `${who[0].toUpperCase()}${who.slice(1)}`;
    const where = besideMs === null ? `In the part of this run from ${clock(told.fromS)} on` : "In this part of the run";
    return isOld ? `${where}, up to ${clock(told.toS)}, ${who}` : `${where} ${who}`;
  }

  // told: the time that the answer knows, which ends before the run where it is an older one,
  // and begins after its beginning where the run is longer than what can be asked for.
  // besideMs: a moment whose day is said already, or null. who: "it", or "the Monitor" where the
  // sentence before it is about the rest of DeckTerm.
  function pausesSentence(answer, span, told, besideMs, who = "it") {
    if (!Array.isArray(answer.pauses) || told.toS <= told.fromS) return `Whether ${who} was paused is not known.`;
    const isAll = told.fromS <= span.fromS && told.toS >= span.toS;
    const sentence = (text) => `${timeOfPauses(told, span, besideMs, who)} ${text}`;
    const pauses = pausesInside(answer, told);
    // Older ones were dropped, or the list was begun only later.
    const more = answer.pausesCut ? " There may have been more pauses: the list of them does not reach back to the beginning of this run." : "";
    if (pauses.length === 0) {
      if (answer.pausesCut) return `Whether ${who} was paused is not known: the list of pauses does not reach back to the beginning of this run.`;
      const asked = answer.pauses.some(
        ({ askedMs, stoppedMs, endedMs, endUnseen }) =>
          known(stoppedMs) === null && !endUnseen && askedMs < told.toS * 1000 && (known(endedMs) ?? Infinity) > told.fromS * 1000,
      );
      return sentence(asked ? "was not paused: a pause that was asked for was not in force." : "was not paused.");
    }
    const sure = pauses.filter(({ isSure }) => isSure);
    const throughout = pausedThroughout(sure, told);
    if (throughout !== null) return sentence(`was paused ${throughout} ${isAll ? `for all of this run${endText(span, besideMs)}` : "all the time"}.`);
    const [sureMs, mostMs] = [lengthOf(sure), lengthOf(pauses)];
    const found = [];
    if (sure.length > 0) found.push(sentence(`read nothing of the cards for ${exactLength(sureMs)}: paused ${listOf(sure, (pause) => onePause(pause, besideMs))}.`));
    // Only where one whose end nobody saw can add something to those that are certain.
    if (mostMs > sureMs) {
      const list = listOf(pauses.filter(({ isSure }) => !isSure), (pause) => unseenPause(pause, besideMs));
      // Where the list is cut there can be others, and nobody knows a most of all of them.
      const kept = answer.pausesCut ? " of the pauses that are kept," : "";
      const most = upToLength(mostMs);
      const length = sure.length > 0 ? ` for longer,${kept} ${most} in all` : `${kept === "" ? "" : `,${kept}`} for ${most}`;
      found.push(sentence(`may have been paused${length}: ${list}.`));
    }
    return `${found.join(" ")}${more}`;
  }

  const HELD_IN_RUN = `DeckTerm also read nothing of the server itself, and held back ${HELD_OTHERS_TEXT}. Its look for the pause file, the list of all processes at an agent's end and at a session's return, its check of itself and the questions to its own terminal server went on.`;

  // What a pause by the file holds back beside the cards, once behind the pauses, where one
  // that is certain lies in the run; else "". told: as for pausesSentence().
  function heldSentence(answer, told) {
    if (!Array.isArray(answer.pauses)) return "";
    const byFile = pausesInside(answer, told).filter(({ by, isSure }) => by === "file" && isSure);
    if (byFile.length === 0) return "";
    return `While the ${byFile.every(isUnchecked) ? "pause file could not be checked" : "host paused"}, ${HELD_IN_RUN}`;
  }

  // Since when nothing is known of the run's time, where another answer is waited for, else "".
  function missingText(answer, span, knownToS) {
    const none = isEmpty(answer);
    const clock = (atS, options) => datedClock(atS * 1000, { besideMs: none ? null : answer.fromS * 1000, ...options });
    const whole = wholeRows(span, answer);
    const lacksCounts = !isEmpty(whole) && answer.toS < whole.toS;
    const lacksPauses = knownToS < span.toS;
    if (lacksCounts && lacksPauses) {
      const rows = answer.stepS === QUARTER_S ? "quarters of an hour" : "minutes";
      const what = none ? `in the whole ${rows} of this run` : `after ${clock(answer.toS, { seconds: false })}`;
      return `What the Monitor read ${what} is not known yet, nor whether it was paused after ${clock(knownToS)}.`;
    }
    // Of a run that goes on now is always a little ahead of the answer, and the sentences say
    // until when they hold.
    if (span.going) return "";
    if (lacksPauses) return `Whether it was paused after ${clock(knownToS)} is not known yet.`;
    // Where all is here, only the answer that confirms it is waited for. Without a count
    // empty says that it is still to come.
    return lacksCounts && !none ? END_NOT_YET : "";
  }

  // Its rate is over the time that was counted. The pace that was set then is not known.
  function kindFact(answer, { kind, what }) {
    const read = readOf(answer, kind);
    const times = known(read?.times);
    if (times === null) return fact(kind, what, NOT_KNOWN);
    const failures = known(read.failures);
    const failed = failures === null ? "how many failed is not known" : `${failures === 0 ? "none" : countText(failures)} failed`;
    // Without a read there is still what failed before one came, and files of an earlier one.
    if (times === 0) return fact(kind, what, timesText(0), [filesText(read), failures === 0 ? "" : failed].filter(Boolean).join(", "));
    const took = timeTaken(read);
    const detail = [filesText(read), failed, took === NOT_KNOWN ? "time taken not known" : took];
    return fact(kind, what, `${timesText(times)}${rateText(times, answer.sampledS)}`, detail.filter(Boolean).join(", "));
  }

  // This answer does not say whether a pause file is set: a look that was counted does, and so
  // does a pause by the file.
  const lookedForFile = (answer) =>
    (known(readOf(answer, PAUSE_FILE)?.times) ?? 0) > 0 || (answer.pauses ?? []).some(({ by }) => by === "file");

  function exampleInRun(answer) {
    if (!countsOthers(answer)) return EXAMPLE_TURNS;
    const own = lookedForFile(answer) ? EXAMPLE_IN_RUN_WITH_PAUSE_FILE : EXAMPLE_IN_RUN;
    return knowsOthers(answer) ? `${own} ${OTHERS_ARE_REAL}` : own;
  }

  function countedPart(answer, span, { told, intervalMs, example }, notes) {
    // The example has no card reader that could be started.
    const starts = example ? [] : [fact("starts", "The card reader was started", orNotKnown(answer.readerStarts, timesText))];
    const others = othersSentence(answer);
    const sentence = [
      countsSentence(answer, span),
      failuresSentence(answer),
      others,
      unknownSentence(answer, intervalMs, knowsOthers(answer) ? "these" : "its"),
      pausesSentence(answer, span, told, answer.fromS * 1000, others === "" ? "it" : "the Monitor"),
      heldSentence(answer, told),
      // In the same note, as this is what is quoted.
      example ? exampleInRun(answer) : "",
    ];
    const facts = (kinds) => kinds.map((each) => kindFact(answer, each));
    const ofMonitor = KINDS.filter(({ kind }) => kind !== SLOT_FILE || readOf(answer, kind) !== null);
    const own = [...ofMonitor, ...(countsHelper(answer) ? HELPER_KINDS : [])];
    return part([...facts(own), ...starts, ...(countsOthers(answer) ? facts(OTHER_KINDS) : [])], [sentence.filter(Boolean).join(" "), ...notes]);
  }

  // One from while the run was taken to go on can count more than it: it is none of this run.
  const countsPastEnd = (answer, span) => !span.going && !isEmpty(answer) && answer.toS > wholeRows(span, answer).toS;

  function runReads(run, times, { answer: newest = null, asked = null, failed = false, nowS = null, intervalMs = null, example = false } = {}) {
    const link = { text: "What the Monitor reads now", tab: null, detail: { kind: "reads" } };
    const build = (content) => section("reads", "What the Monitor read meanwhile", { ...content, link });
    const span = spanOf(run, times, nowS);
    if (span === null) return { ask: null, section: build({ empty: NO_TIMES }) };
    if (isEmpty(span)) return { ask: null, section: build({ empty: tooShort(span) }) };
    const answer = newest && !countsPastEnd(newest, span) ? newest : null;
    const ask = askOf(span, answer, asked);
    if (!answer) return { ask, section: build({ empty: failed ? "These counts could not be read. Trying again." : "Loading" }) };
    const told = { fromS: toldFromS(asked, span), toS: toldUntilS(answer, asked, span) };
    // Only while there is another answer to wait for.
    const notes = ask === null ? [] : [missingText(answer, span, told.toS), failed ? FAILED_AGAIN : ""].filter(Boolean);
    const why = whyNoCount(answer, span);
    if (why !== "") {
      const words = [pausesSentence(answer, span, told, null), heldSentence(answer, told), example ? exampleInRun(answer) : ""];
      return { ask, section: build({ empty: why, parts: [part([], [words.filter(Boolean).join(" "), ...notes])] }) };
    }
    return { ask, section: build({ parts: [countedPart(answer, span, { told, intervalMs, example }, notes)] }) };
  }

  const HostMonitorReads = { READ_COLUMNS, openText, readsDetail, runReads };

  if (typeof window !== "undefined") {
    window.HostMonitorReads = HostMonitorReads;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorReads;
  }
})();
