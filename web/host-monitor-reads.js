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
//   lines: whole sentences for below the title: the state, since when it counts, and with
//     example data that it is the example's.
//   facts: always empty. The card reader's four stand in a section, below its name.
//   sections: { id, heading, empty, parts, rows, link } as in web/host-monitor-detail.js,
//     always in this order:
//     "reader": the facts "process", "started", "interval" and "starts". An example without a
//       card reader has no such section.
//     "driver", "engines", "files": the three tables, a row per kind, with
//       rows [{ key, what, often, state, last, times, failed, took }], all of them texts.
//       key: the kind. The parts and their headers are READ_COLUMNS.
//     "pauses": a note for each of the newest, the newest first.
//     "not-counted": the one sentence that is always the same.
//
// runReads(run, times, { answer, failed, nowS, intervalMs }) -> { ask, section }
//   run, times: a run of either sort with its times, as runDetail() of
//     web/host-monitor-detail.js hands them to its option "reads": those of data.runTimes(),
//     or of data.recordedTimes() for a run that is known from its record alone.
//   answer: the newest HostReadsWindow for this run, or null. One of another run must not be
//     handed over: ask.id tells them apart.
//   nowS: the server's time of now, as far as it is known: until then a run is told of which
//     nobody reads now whether it goes on. times does not have it for such a one.
//   intervalMs: how often the server samples, as the summary has it; 5 seconds without it.
//   ask: { id, fromS, toS, refreshMs }, the request that is still worth sending, at once and
//     then every refreshMs; null when there is none, or none any more: a run that is over is
//     asked for until its last whole minute is in the answer. id: stays the same while the
//     run goes on.
//   section: the one for runDetail(), with the id "reads". Its part has a fact per kind, with
//     the kind as id, and "starts"; its note is the sentence. Without a count empty says why,
//     and the note tells the pauses all the same, as their times are exact.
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
  const section = (id, heading, { empty = "", parts = [], rows = [], link = null }) => ({ id, heading, empty, parts, rows, link });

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
      kind: "card-list", of: "driver", name: "their list of processes",
      what: "Which processes hold memory on the cards",
      open: "which processes hold memory on the cards",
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

  const openText = (stillOpen) => KINDS.filter(({ kind }) => stillOpen.includes(kind)).map(({ open }) => open).join("; ");

  const readOf = (answer, kind) => (answer.reads ?? []).find((read) => read.kind === kind) ?? null;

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
  const OTHER_READS =
    "Other parts of DeckTerm read the server too, and no pause stops them: the small CPU, memory and disk figures in the toolbar, for every open page, the list of processes that tells which agent runs in a terminal, and DeckTerm's check of its own free disk space.";
  // As many as the server sends at most.
  const MOST_PAUSES = 10;

  // A moment as it is written beside the time of the answer.
  const besideAnswer = ({ atMs }, options) => (ms) => datedClock(ms, { besideMs: atMs, ...options });

  function pausedLine(answer) {
    const { paused } = answer;
    const clock = besideAnswer(answer);
    const since = (ms) => (known(ms) === null ? ", since when is not known" : ` since ${clock(ms)}`);
    switch (data.pauseCause(paused)) {
      case "switch":
        return `Paused on this page${since(paused.switchSinceMs)}: ${NOTHING_READS}`;
      case "host":
        return `Paused by the host${since(paused.fileSinceMs)}: ${NOTHING_READS}`;
      case "both":
        return `Paused by the host${since(paused.fileSinceMs)}, and on this page: ${NOTHING_READS}`;
      case "unchecked":
        return "Paused: the pause file could not be checked. Nothing reads the cards.";
      default:
        return `Paused: ${NOTHING_READS}`;
    }
  }

  function stateText(answer) {
    const { quietState, paused } = answer;
    if (quietState === "failed") return "Cannot stop the reader: it may still be reading the cards.";
    const stillOpen = paused?.stillOpen ?? [];
    // In force is a pause only when no read that it ends is open any more, also where a
    // server says "on" before that.
    if (quietState === "on" && stillOpen.length === 0) return pausedLine(answer);
    // Something pauses and it is not in force.
    if (quietState === "on" || quietState === "stopping" || data.pauseCause(paused) !== null) {
      if (stillOpen.length === 0) return "Pausing. The card reader has not ended yet.";
      const open = openText(stillOpen);
      return open === "" ? "Pausing. A read of the server has not come back yet." : `Pausing. Still open: ${open}.`;
    }
    return "Reading. Nothing is paused.";
  }

  function linesOf(answer, failed) {
    const lines = [
      stateText(answer),
      `Counted since the Monitor started, ${orNotKnown(answer.sinceMs, (ms) => datedClock(ms, { seconds: false }))}. Open pages do not change these counts.`,
    ];
    if (failed) lines.unshift(`The newest counts could not be read. Trying again. These are from ${datedClock(answer.atMs)}.`);
    if (answer.example) lines.push("These are the turns of the example: nothing of this server is read.");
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

  function readState(answer, { kind, state, pausedBy, failingSinceMs, partly }) {
    const by = (cause) => (pausedBy ?? []).includes(cause);
    switch (state) {
      case "off":
        return kind === PAUSE_FILE ? "No pause file is set" : "Off by the deployment";
      case "not-there":
        return "Not there on this server";
      case "paused":
        if (by("file")) return `Paused by the host${by("switch") ? " and on this page" : ""}`;
        return by("switch") ? "Paused on this page" : "Paused";
      case "failing": {
        const clock = besideAnswer(answer, { seconds: false });
        return known(failingSinceMs) === null ? "Failing, since when is not known" : `Failing since ${clock(failingSinceMs)}`;
      }
      case "reading":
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

  function tableSection(answer, [id, heading]) {
    const rows = KINDS.filter(({ of }) => of === id).map((each) => readRow(answer, each)).filter(Boolean);
    return section(id, heading, { empty: rows.length > 0 ? "" : "Not known", rows });
  }

  // One pause of the list. It holds from when the reads had stopped, not from when it was
  // asked for.
  function pauseText({ by, askedMs, stoppedMs, endedMs, endUnseen }) {
    const who = by === "file" ? "By the host" : "On this page";
    const [beganMs, overMs] = [known(stoppedMs), known(endedMs)];
    if (beganMs === null) {
      const asked = `${who}: asked for ${datedClock(askedMs)}`;
      if (overMs === null) return `${asked}, not in force yet`;
      return `${asked}, over by ${datedClock(overMs, { besideMs: askedMs })} without being in force`;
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
    return {
      state: "shown",
      text: "",
      title: TITLE,
      lines: linesOf(answer, failed),
      facts: [],
      sections: [
        ...(readerTold ? [readerSection(answer)] : []),
        ...TABLES.map((table) => tableSection(answer, table)),
        pausesSection(answer),
        section("not-counted", "Not counted here", { parts: [part([], [OTHER_READS])] }),
      ],
    };
  }

  // ------------------------------------------------------------- for one run

  const NO_TIMES = "Its record gives no usable times.";
  const NOT_COUNTED = "Not known: the Monitor did not count its reads then.";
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

  // What kind of end the told time has, behind "this run". besideMs: a moment whose day is
  // said already, or null.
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

  // Whether the answer has the end of a run that is over, so that no other can bring more.
  function hasEnd(answer, span) {
    if (span.going || !answer) return false;
    const whole = wholeRows(span, answer);
    return isEmpty(whole) || answer.toS >= whole.toS;
  }

  function askOf(span, answer) {
    if (hasEnd(answer, span)) return null;
    const fromS = Math.max(span.fromS, span.toS - LONGEST_SPAN_S);
    // The pace of the run's other figures, and never more than once a minute.
    const { refreshMs } = data.tierFor(span.toS - fromS, 0);
    return { id: span.id, fromS, toS: span.toS, refreshMs: Math.max(refreshMs, MINUTE_S * 1000) };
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

  // "the 40 whole minutes of this run"; without "the" where the answer lacks some of them.
  function stepsText(answer, span) {
    const whole = wholeRows(span, answer);
    // Of a run that goes on the end of now is always a little ahead of the answer.
    const all = answer.fromS <= whole.fromS && (span.going || answer.toS >= whole.toS);
    const count = Math.round((answer.toS - answer.fromS) / answer.stepS);
    const unit = answer.stepS === QUARTER_S ? ["whole quarter of an hour", "whole quarters of an hour"] : ["whole minute", "whole minutes"];
    const besideMs = answer.fromS * 1000;
    const seen = span.lastSeenS === null ? "" : ` (last seen ${datedClock(span.lastSeenS * 1000, { besideMs, seconds: false })})`;
    return `${all ? "the " : ""}${count === 1 ? "one" : countText(count)} ${unit[count === 1 ? 0 : 1]} of this run${endText(span, besideMs)}${seen}`;
  }

  // The sum of a figure over several kinds; null when one of them is not known.
  const sumOf = (answer, kinds, figure) =>
    kinds.reduce((sum, { kind }) => {
      const value = known(readOf(answer, kind)?.[figure]);
      return sum === null || value === null ? null : sum + value;
    }, 0);

  const timesText = (times) => (times === null ? "(how often is not known)" : howMany(times, "time"));

  function countsSentence(answer, span) {
    const named = NAMED.map(({ kind, name }) => {
      const read = readOf(answer, kind);
      const times = known(read?.times);
      const files = kind === "processes" && times ? ` (${known(read.files) === null ? "files not known" : howMany(read.files, "file")})` : "";
      return `${name} ${timesText(times)}${files}`;
    });
    const own = `and the server's own files ${timesText(sumOf(answer, OWN_FILES, "times"))}`;
    return `${betweenText(answer)}, ${stepsText(answer, span)}, the Monitor read: ${[...named, own].join(", ")}.`;
  }

  function failuresSentence(answer) {
    const failures = sumOf(answer, [...NAMED, ...OWN_FILES], "failures");
    if (failures === null) return "How many failed is not known.";
    return failures === 0 ? "None failed." : `${countText(failures)} failed.`;
  }

  // The time is worked out from the samples of the server, each of which stands for one
  // interval. At the ends of the window one or two can be missing without any gap: only so
  // much is not told.
  const USUAL_INTERVAL_MS = 5000;
  function unknownSentence({ fromS, toS, sampledS }, intervalMs) {
    const lengthS = toS - fromS;
    const missedS = Math.max(0, lengthS - sampledS);
    const allowedS = Math.min((2 * (known(intervalMs) ?? USUAL_INTERVAL_MS)) / 1000, MINUTE_S);
    if (missedS < allowedS) return "";
    const total = lengthS / MINUTE_S;
    const minutes = Math.round(missedS / MINUTE_S);
    let what = "a part of a minute";
    // Something was counted, so it is never all of them.
    if (missedS >= MINUTE_S) what = minutes < total ? `${countText(minutes)} of these ${howMany(total, "minute")}` : "a part of this time";
    return `For ${what} nothing is known: the Monitor did not run, or did not count.`;
  }

  // "12 min 3 s", "1 h 5 s"
  function exactLength(seconds) {
    const parts = [[Math.floor(seconds / 3600), "h"], [Math.floor(seconds / 60) % 60, "min"], [seconds % 60, "s"]];
    return parts.filter(([size]) => size > 0).map(([size, unit]) => `${size} ${unit}`).join(" ") || "under 1 s";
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

  const wholeSeconds = (ms) => Math.floor(ms / 1000);

  // The pauses that were in force inside the run's time, cut to it. opens, ends: whether that
  // is where they really began and ended.
  function pausesInForce(answer, { fromS, toS }) {
    const [firstMs, lastMs] = [fromS * 1000, toS * 1000];
    return (answer.pauses ?? [])
      .filter(({ stoppedMs }) => known(stoppedMs) !== null)
      .map(({ by, stoppedMs, endedMs, endUnseen }) => {
        const overMs = known(endedMs) ?? Infinity;
        return {
          by, unseen: Boolean(endUnseen),
          fromMs: Math.max(stoppedMs, firstMs), toMs: Math.min(overMs, lastMs),
          opens: stoppedMs > firstMs, ends: overMs < lastMs,
        };
      })
      .filter(({ fromMs, toMs }) => toMs > fromMs)
      .sort((a, b) => a.fromMs - b.fromMs);
  }

  // Who paused all of the run's time, or null. An end that nobody saw can have been earlier.
  function pausedThroughout(pauses, { fromS, toS }) {
    const covers = (causes) => {
      const [first] = joined(pauses.filter(({ by, unseen }) => !unseen && causes.includes(by)));
      return first !== undefined && first.fromMs <= fromS * 1000 && first.toMs >= toS * 1000;
    };
    const [host, page] = [covers(["file"]), covers(["switch"])];
    if (host !== page) return host ? "by the host" : "on this page";
    return host || covers(["file", "switch"]) ? "by the host and on this page" : null;
  }

  function onePause({ by, fromMs, toMs, opens, ends, unseen }, besideMs) {
    const from = datedClock(fromMs, { besideMs });
    let when = "all the time";
    if (opens && ends) when = `from ${from} to ${datedClock(toMs, { besideMs: fromMs })}`;
    else if (opens) when = `from ${from} on`;
    else if (ends) when = `until ${datedClock(toMs, { besideMs })}`;
    return `${by === "file" ? "by the host" : "on this page"} ${when}${unseen ? " (nobody saw its end)" : ""}`;
  }

  // besideMs: a moment whose day is said already, or null.
  function pausesSentence(answer, span, besideMs) {
    if (!Array.isArray(answer.pauses)) return "Whether it was paused is not known.";
    const pauses = pausesInForce(answer, span);
    // Older ones were dropped, or the list was begun only later.
    const more = answer.pausesCut ? " There may have been more pauses: the list of them does not reach back to the beginning of this run." : "";
    if (pauses.length === 0) {
      if (answer.pausesCut) return "Whether it was paused is not known: the list of pauses does not reach back to the beginning of this run.";
      const asked = answer.pauses.some(({ stoppedMs }) => known(stoppedMs) === null);
      return asked ? "It was not paused: a pause that was asked for was not in force." : "It was not paused.";
    }
    const throughout = pausedThroughout(pauses, span);
    if (throughout !== null) return `It was paused ${throughout} for all of this run${endText(span, besideMs)}.`;
    const seconds = joined(pauses).reduce((sum, { fromMs, toMs }) => sum + wholeSeconds(toMs) - wholeSeconds(fromMs), 0);
    const upTo = pauses.some(({ unseen }) => unseen) ? "up to " : "";
    const told = pauses.slice(0, MANY_PAUSES).map((pause) => onePause(pause, besideMs));
    const left = pauses.length - told.length;
    if (left > 0) told.push(`${left} more ${left === 1 ? "time" : "times"}`);
    const list = told.length === 1 ? told[0] : `${told.slice(0, -1).join(", ")} and ${told.at(-1)}`;
    return `It read nothing of the cards for ${upTo}${exactLength(seconds)}: paused ${list}.${more}`;
  }

  // Its rate is over the time that was counted. The pace that was set then is not known.
  function kindFact(answer, { kind, what }) {
    const read = readOf(answer, kind);
    const times = known(read?.times);
    if (times === null) return fact(kind, what, NOT_KNOWN);
    if (times === 0) return fact(kind, what, timesText(0));
    const failures = known(read.failures);
    const took = timeTaken(read);
    const detail = [
      ...(kind === "processes" ? [known(read.files) === null ? "files not known" : howMany(read.files, "file")] : []),
      failures === null ? "how many failed is not known" : `${failures === 0 ? "none" : countText(failures)} failed`,
      took === NOT_KNOWN ? "time taken not known" : took,
    ];
    return fact(kind, what, `${timesText(times)}${rateText(times, answer.sampledS)}`, detail.join(", "));
  }

  function countedPart(answer, span, intervalMs, notes) {
    const starts = fact("starts", "The card reader was started", orNotKnown(answer.readerStarts, timesText));
    const sentence = [
      countsSentence(answer, span),
      failuresSentence(answer),
      unknownSentence(answer, intervalMs),
      pausesSentence(answer, span, answer.fromS * 1000),
    ];
    return part([...KINDS.map((each) => kindFact(answer, each)), starts], [sentence.filter(Boolean).join(" "), ...notes]);
  }

  function runReads(run, times, { answer = null, failed = false, nowS = null, intervalMs = null } = {}) {
    const link = { text: "What the Monitor reads now", tab: null, detail: { kind: "reads" } };
    const build = (content) => section("reads", "What the Monitor read meanwhile", { ...content, link });
    const span = spanOf(run, times, nowS);
    if (span === null) return { ask: null, section: build({ empty: NO_TIMES }) };
    if (isEmpty(span)) return { ask: null, section: build({ empty: tooShort(span) }) };
    const ask = askOf(span, answer);
    if (!answer) return { ask, section: build({ empty: failed ? "These counts could not be read. Trying again." : "Loading" }) };
    // Only while there is another answer to wait for.
    const stale = failed && ask !== null ? [FAILED_AGAIN] : [];
    const why = whyNoCount(answer, span);
    if (why !== "") return { ask, section: build({ empty: why, parts: [part([], [pausesSentence(answer, span, null), ...stale])] }) };
    const late = ask !== null && !span.going ? [END_NOT_YET] : [];
    return { ask, section: build({ parts: [countedPart(answer, span, intervalMs, [...late, ...stale])] }) };
  }

  const HostMonitorReads = { READ_COLUMNS, openText, readsDetail, runReads };

  if (typeof window !== "undefined") {
    window.HostMonitorReads = HostMonitorReads;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorReads;
  }
})();
