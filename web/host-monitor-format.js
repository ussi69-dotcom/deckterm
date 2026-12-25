// The GPU group of the toolbar strip (busy / memory held / hottest card /
// power): short values for the figures, whole sentences for their tooltips,
// and the state of the group. Pure; web/host-monitor.js renders the result.
// The answer it reads is HostSummary in backend/services/host-monitor-types.ts.
//
// A figure the cards do not report is null and reads "n/a", never 0.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  const GIB = 1024 * 1024 * 1024;

  // Number(null) is 0, so a missing figure must not go through Number().
  function known(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  function levelFrom(value, warn, danger) {
    if (value >= danger) return "danger";
    return value >= warn ? "warning" : "normal";
  }

  // One decimal below 10 GiB, none above.
  function gib(bytes) {
    const size = bytes / GIB;
    const tenths = Math.round(size * 10) / 10;
    return String(tenths >= 10 ? Math.round(size) : tenths);
  }

  // [number, unit]: watts up to a kilowatt, kilowatts with one decimal above.
  function wattParts(watts) {
    const whole = Math.round(watts);
    return whole >= 1000 ? [(whole / 1000).toFixed(1), "kW"] : [String(whole), "W"];
  }

  // Every figure carries "chars", the room its widest usual value needs, so
  // the group keeps its width while the numbers change.
  // Memory: "9.9/48G" is longer than "48/48G", so three characters at least.
  function memoryChars(total) {
    const size = gib(total).length;
    return Math.max(3, size) + 1 + size + 1;
  }

  const reporting = (gpus, field) => gpus.filter((gpu) => known(gpu?.[field]) !== null).length;

  // Said when some cards are missing from a total: the server sums a figure over
  // the cards that report it. what: its name, where "it" could be something else.
  function partialNote(gpus, field, what = "it") {
    const count = reporting(gpus, field);
    if (count === 0 || count === gpus.length) return "";
    return ` Only ${count} of ${gpus.length} cards ${count === 1 ? "reports" : "report"} ${what}.`;
  }

  const notReported = (gpus, what) =>
    gpus.length === 1
      ? `The card does not report ${what}.`
      : `None of the cards reports ${what}.`;

  // The title of a figure without a value.
  function missingTitle(gpus, read, name, what) {
    if (!read) return `${name} of the ${gpus.length === 1 ? "card" : "cards"}: not read yet.`;
    return notReported(gpus, what);
  }

  // Why no total stands beside the memory held: one card without its own is enough.
  function noCapacity(gpus) {
    if (gpus.length === 1) return "The card does not report its memory capacity.";
    if (reporting(gpus, "memoryTotalBytes") > 0) return "Not every card reports its memory capacity.";
    return "The cards do not report their memory capacity.";
  }

  function describeBusy(gpus, totals, read) {
    const bars = gpus.map((gpu) => {
      const share = known(gpu?.utilPercent);
      return share === null ? null : Math.min(100, Math.max(0, share));
    });
    const share = known(totals.utilPercent);
    const base = { id: "gpu-busy", label: "GPU", level: "normal", series: "gpus.util", chars: 4, bars };
    if (share === null) {
      return { ...base, value: "n/a", title: missingTitle(gpus, read, "Busy share", "how busy it is") };
    }
    const percent = Math.round(share);
    const meaning = `Busy share ${percent} %: the part of the last moment in which the`;
    if (gpus.length === 1) {
      return { ...base, value: `${percent}%`, title: `${meaning} card ran anything.` };
    }
    const count = reporting(gpus, "utilPercent");
    const each = bars.map((bar) => (bar === null ? "n/a" : `${Math.round(bar)} %`)).join(", ");
    return {
      ...base,
      value: `${percent}%`,
      title:
        `${meaning} cards ran anything, mean of ${count} ${count === 1 ? "card" : "cards"}.` +
        partialNote(gpus, "utilPercent") +
        " One card at full load and a little work on every card can give the same mean: the bars show each card." +
        ` Card by card: ${each}.`,
    };
  }

  function describeMemory(gpus, totals, read) {
    const used = known(totals.memoryUsedBytes);
    const total = known(totals.memoryTotalBytes);
    const base = {
      id: "gpu-mem",
      label: "VRAM",
      level: "normal",
      series: "gpus.mem",
      chars: total === null || total <= 0 ? 5 : memoryChars(total),
    };
    if (used === null) {
      return { ...base, value: "n/a", title: missingTitle(gpus, read, "Memory held", "how much memory it holds") };
    }
    const where = gpus.length === 1 ? "on the card" : "on all cards together";
    const partial = partialNote(gpus, "memoryUsedBytes", "the memory held");
    if (total === null || total <= 0) {
      return {
        ...base,
        value: `${gib(used)}G`,
        title: `Memory held: ${gib(used)} GiB ${where}. ${noCapacity(gpus)}${partial}`,
      };
    }
    const percent = (used / total) * 100;
    return {
      ...base,
      value: `${gib(used)}/${gib(total)}G`,
      level: levelFrom(percent, 90, 98),
      title:
        `Memory held: ${gib(used)} of ${gib(total)} GiB ${where} (${Math.round(percent)} %).` +
        partial +
        " A program can reserve memory up front, so held does not mean in use.",
    };
  }

  function describeTemperature(gpus, totals, read) {
    const hottest = known(totals.hottestC);
    const base = { id: "gpu-temp", label: "TEMP", level: "normal", series: "gpus.temp", chars: 4 };
    if (hottest === null) {
      return { ...base, value: "n/a", title: missingTitle(gpus, read, "Temperature", "its temperature") };
    }
    const card = gpus.find((gpu) => known(gpu?.index) !== null && gpu.index === totals.hottestIndex);
    const limit = known(card?.tempLimitC);
    const margin = limit === null ? null : limit - hottest;
    const degrees = Math.round(hottest);
    const name = card
      ? `card ${card.index}${card.name ? ` (${card.name})` : ""} at `
      : "";
    let distance = ". It does not report when it would slow itself down.";
    if (margin !== null) {
      const left = Math.round(margin);
      distance =
        left > 0
          ? `, ${left} ${left === 1 ? "degree" : "degrees"} before it slows itself down.`
          : ", at or past the point where it slows itself down.";
    }
    return {
      ...base,
      value: `${degrees}°C`,
      level: margin === null ? levelFrom(hottest, 85, 92) : levelFrom(-margin, -10, -3),
      title: `Hottest card: ${name}${degrees} °C${distance}${partialNote(gpus, "tempC")}`,
    };
  }

  function describePower(gpus, totals, read) {
    const drawn = known(totals.powerW);
    const limit = known(totals.powerLimitW);
    const base = { id: "gpu-power", label: "PWR", level: "normal", series: "gpus.power", chars: 5 };
    if (drawn === null) {
      return { ...base, value: "n/a", title: missingTitle(gpus, read, "Power", "how much power it draws") };
    }
    const one = gpus.length === 1;
    const above = limit !== null && limit > 0 && drawn > limit * 1.05;
    let title = `Power: ${wattParts(drawn).join(" ")} drawn by ${one ? "the card" : "all cards together"}`;
    if (limit !== null && limit > 0) {
      title += `, of ${wattParts(limit).join(" ")} ${one ? "it is" : "they are"} allowed`;
    }
    title += "." + partialNote(gpus, "powerW");
    if (above) title += " That is more than 5 % above the limit.";
    return {
      ...base,
      value: wattParts(drawn).join(""),
      // Running at the limit is normal, and a short step over it too.
      level: above ? "warning" : "normal",
      title,
    };
  }

  // Whether the cards were read at all since the server started. Before that
  // it knows the cards but none of their live figures.
  const LIVE_FIELDS = ["utilPercent", "memoryUsedBytes", "powerW", "tempC"];
  function wasRead(summary, gpus) {
    return (
      known(summary.atMs) !== null ||
      LIVE_FIELDS.some((field) => reporting(gpus, field) > 0)
    );
  }

  // Why the reads are paused, from the summary's field "paused": "switch" (on this page),
  // "host" (by the pause file), "both", or "unchecked": the pause file could not be looked
  // at, which counts as a pause whatever the switch says. "first-look": the server has only
  // started and nobody has looked for the file yet, before which nothing is read. null: no
  // cause is told, as by a server from before that field.
  function pauseCause(paused) {
    const bySwitch = known(paused?.switchSinceMs) !== null;
    if (paused?.file === "unknown") return known(paused.fileSinceMs) === null ? "first-look" : "unchecked";
    if (paused?.file === "present") return bySwitch ? "both" : "host";
    return bySwitch ? "switch" : null;
  }

  // Whether the pause file holds the reading: it is there, or could not be looked at, or was
  // not yet. Then the server's own figures are not read either, which the switch leaves on.
  // They are gone from the moment the pause is asked for, so this does not wait for
  // quietState. summary: HostSummary, or HostReads, which has the same field.
  const hostPauses = (summary) => summary?.paused?.file === "present" || summary?.paused?.file === "unknown";

  // The clauses of such a pause for sentences about what is not read in it, or null without
  // one: { during, began }. That the host pauses is said only where the file was seen.
  function heldWords(summary) {
    if (!hostPauses(summary)) return null;
    if (summary.paused.file === "present") return { during: "while the host pauses", began: "when the host paused" };
    return { during: "until the pause file can be checked", began: "when reading paused" };
  }

  // What stands in the place of a figure of the server in such a pause, or null without one:
  // { text, title }, text for a narrow place and title for the tooltip and the spoken name.
  // name: of the figure, as "Server CPU". "n/a" would say that the server does not report it.
  function heldFigure(summary, name) {
    const held = heldWords(summary);
    if (held === null) return null;
    if (pauseCause(summary.paused) === "first-look") {
      return { text: "Not read yet", title: `${name}, not read yet: DeckTerm is looking whether the pause file is there` };
    }
    const text = summary.paused.file === "present" ? "Paused by the host" : "Paused";
    return { text, title: `${name}, not read ${held.during}` };
  }

  // Whether nothing of the server was read yet since the pause file went, or since a start: all
  // its figures are null until the first sample, which can be a minute away. What needs a look
  // is then still told as it was read last. Only where a pause file is set.
  function awaitsSample(summary) {
    if (summary?.paused?.file !== "absent") return false;
    const figures = Object.values(summary.host ?? {});
    return figures.length > 0 && figures.every((value) => known(value) === null);
  }

  // Whether what a concern is about was read since the pause file went, by the field of the
  // summary that has it; undefined where a server never says it. What the switch pauses is not
  // waited for, but where it was on already as the file went nothing was read since either.
  const isTold = (part) => (part === undefined ? undefined : part !== null);
  const switchHeldOn = ({ switchSinceMs, fileEndedMs }) =>
    known(switchSinceMs) !== null && known(fileEndedMs) !== null && switchSinceMs <= fileEndedMs;
  const underSwitch = (isRead) => (summary) => (summary.quiet ? !switchHeldOn(summary.paused) : isRead(summary));
  const ofCards = underSwitch(({ atMs }) => known(atMs) !== null);
  const ofHealth = ({ health }) => isTold(health);
  const OWN_READS = {
    "card-hot": ofCards,
    "card-gone": ofCards,
    "card-unheld": ofCards,
    "volume-full": ({ volumes }) => isTold(volumes),
    "engine-waiting": underSwitch(({ holders }) => isTold(holders)),
    "array-degraded": ofHealth,
    "memory-uncorrected": ofHealth,
    "memory-corrected": ofHealth,
    "sensor-hot": ofHealth,
    // A share of the time between two reads: the first one after a pause has none.
    "memory-pressure": ({ health }) => isTold(health) && known(health.pressure?.memory?.full) !== null,
    // The field stays in a pause; the time in it is gone until a new list came.
    "service-down": ({ services }) => (services === undefined ? undefined : known(services?.atMs) !== null),
  };

  // Whether what an open concern is about was not read again yet since the pause file went. Its
  // own read decides. The first sample of the server does for the others: its memory, a kind
  // that only a newer server knows, and that the cards' reader is silent, which the samples tell.
  function awaitsReading({ kind }, summary) {
    if (summary?.paused?.file !== "absent") return false;
    const isRead = OWN_READS[kind]?.(summary);
    return isRead === undefined ? awaitsSample(summary) : !isRead;
  }

  const PAUSED_NOTE = "Paused: nothing reads the cards";
  const PAUSED_NOTES = {
    host: "Paused by the host: nothing reads the cards",
    both: "Paused by the host and on this page: nothing reads the cards",
    unchecked: "Paused: the pause file could not be checked. Nothing reads the cards",
    "first-look": "Reading has not begun: DeckTerm is looking whether the pause file is there",
  };

  // Asked for only when it is needed: that file needs this one through the data's.
  function resolveReads() {
    if (typeof window !== "undefined" && window.HostMonitorReads) return window.HostMonitorReads;
    return typeof require !== "undefined" ? require("./host-monitor-reads") : null;
  }

  // Told to pause and not in force yet: the card reader has not ended, or another read that
  // the pause ends has not come back. paused: the summary's; an older server sends none.
  function pausingNote(paused) {
    const stillOpen = paused?.stillOpen ?? [];
    if (stillOpen.length === 0) return "Pausing: the card reader was told to stop and has not ended yet";
    const open = resolveReads()?.openText(stillOpen) ?? "";
    return open === "" ? "Pausing: a read of the server has not come back yet" : `Pausing. Still open: ${open}`;
  }

  function readerFault(error) {
    const reason = error === "no answer" ? "" : ` (${error})`;
    return `card reader gives no answer${reason}`;
  }

  // state: for the look; mark: the word beside the figures (null when live);
  // note: the reason in the tooltip.
  // missedPolls: how many of the page's own requests in a row got no answer.
  function describeState(summary, read, missedPolls) {
    if (missedPolls > 0) {
      const which = missedPolls === 1 ? "request" : `${missedPolls} requests`;
      return { state: "stale", mark: "stale", note: `The server did not answer the last ${which}` };
    }
    // "Nothing reads the cards" is a promise somebody may measure by, so only
    // a reader the server says has ended (quietState "on") is called paused, and
    // only when no read that the pause ends is still open.
    const { quietState } = summary;
    const isOpen = (summary.paused?.stillOpen ?? []).length > 0;
    if (quietState === "on" && !isOpen) {
      return { state: "paused", mark: "paused", note: PAUSED_NOTES[pauseCause(summary.paused)] ?? PAUSED_NOTE };
    }
    if (quietState === "stopping" || quietState === "on") {
      return {
        state: "pausing",
        mark: "pausing",
        note: pausingNote(summary.paused),
      };
    }
    if (quietState === "failed") {
      return {
        state: "failed",
        mark: "cannot stop",
        note: "Cannot stop: the card reader could not be stopped and may still be reading the cards",
      };
    }
    // The switch is on, but no state above says what became of the reader.
    if (summary.quiet) {
      return {
        state: "pausing",
        mark: "pausing",
        note: "Pausing: the server did not confirm that the card reader has stopped",
      };
    }
    if (!read) {
      const fault = summary.error ? `: the ${readerFault(summary.error)}` : "";
      return { state: "waiting", mark: "waiting", note: `Waiting for the first reading${fault}` };
    }
    if (summary.error) {
      return { state: "stale", mark: "stale", note: `The ${readerFault(summary.error)}` };
    }
    if (summary.stale) {
      // The server's clock and the browser's may differ, so the note gives
      // the server's own rule (three intervals) instead of an exact age.
      const interval = known(summary.intervalMs);
      const age = interval === null ? "" : ` for more than ${Math.round((3 * interval) / 1000)} s`;
      return { state: "stale", mark: "stale", note: `No fresh data${age}` };
    }
    return { state: "live", mark: null, note: null };
  }

  function describeHostSummary(summary, { missedPolls = 0 } = {}) {
    if (!summary || summary.enabled !== true || summary.provider === "none") return null;
    const gpus = Array.isArray(summary.gpus) ? summary.gpus : [];
    if (gpus.length === 0) return null;
    const totals = summary.totals || {};
    const read = wasRead(summary, gpus);
    return {
      ...describeState(summary, read, missedPolls),
      read,
      synthetic: summary.provider === "synthetic",
      figures: [
        describeBusy(gpus, totals, read),
        describeMemory(gpus, totals, read),
        describeTemperature(gpus, totals, read),
        describePower(gpus, totals, read),
      ],
    };
  }

  // When it was that these concerns needed a look, where nobody can say of all of them that they
  // still do: the pause file holds, or one of them was not read again yet since. null: they do
  // now. concerns: those that a sentence counts, else all that are open.
  function neededWhen(summary, concerns = summary?.watch?.concerns ?? []) {
    const held = heldWords(summary);
    if (held !== null) return held.began;
    return concerns.some((concern) => awaitsReading(concern, summary)) ? "when last read" : null;
  }

  // Whether nobody can say that nothing needs a look.
  const isUnwatched = (summary) => hostPauses(summary) || awaitsSample(summary);

  // How many things the server says need a look; null when that is not known: an
  // older server, one without a sample yet, or a page that got no answer for long. While the
  // pause file holds nobody looks, so that there is none is not known either, nor is it after
  // that before the first sample.
  function lookCount(summary, { missedPolls = 0 } = {}) {
    if (missedPolls !== 0 || !Array.isArray(summary?.watch?.concerns)) return null;
    const count = summary.watch.concerns.length;
    return count === 0 && isUnwatched(summary) ? null : count;
  }

  // summary: for whether that is of now (neededWhen); else the words are those of the past, and
  // none for a count of 0.
  function lookText(count, summary = null) {
    if (count === 0) return isUnwatched(summary) ? "" : "Nothing needs a look";
    const when = neededWhen(summary);
    if (when !== null) return `${count} ${count === 1 ? "thing" : "things"} needed a look ${when}`;
    return `${count} ${count === 1 ? "thing needs" : "things need"} a look`;
  }

  const EXAMPLE_NOTE = "These figures are example data, not real cards.";

  // The whole tooltip of a figure: why it may be old, the figure itself, and
  // whether it is real.
  function figureTooltip(view, figure) {
    const parts = [];
    if (view.note) parts.push(`${view.note}.`);
    const old = view.state === "paused" || view.state === "stale";
    if (old && view.read) parts.push("These are the last figures read.");
    parts.push(figure.title);
    if (view.synthetic) parts.push(EXAMPLE_NOTE);
    return parts.join(" ");
  }

  const HostMonitorFormat = {
    awaitsReading, awaitsSample, describeHostSummary, figureTooltip, heldFigure, heldWords, hostPauses, lookCount, lookText, neededWhen, pauseCause, EXAMPLE_NOTE,
  };

  if (typeof window !== "undefined") {
    window.HostMonitorFormat = HostMonitorFormat;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorFormat;
  }
})();
