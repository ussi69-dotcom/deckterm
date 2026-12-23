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

  const reporting = (gpus, fields) =>
    gpus.filter((gpu) => fields.every((field) => known(gpu?.[field]) !== null)).length;

  // Said when some cards are missing from a total. The server sums a figure
  // and its limit over the same cards, so a card counts when it has both.
  function partialNote(gpus, ...fields) {
    const count = reporting(gpus, fields);
    if (count === 0 || count === gpus.length) return "";
    return ` Only ${count} of ${gpus.length} cards ${count === 1 ? "reports" : "report"} ${fields.length > 1 ? "both" : "it"}.`;
  }

  const notReported = (gpus, what) =>
    gpus.length === 1
      ? `The card does not report ${what}.`
      : `None of the cards reports ${what}.`;

  // The title of a figure without a value. ratio: the figure's own field and
  // what is said when cards report that but not the limit it is held against.
  function missingTitle(gpus, read, name, what, ratio) {
    if (!read) return `${name} of the ${gpus.length === 1 ? "card" : "cards"}: not read yet.`;
    const alone = ratio && reporting(gpus, [ratio.field]) > 0;
    return notReported(gpus, alone ? ratio.what : what);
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
    const count = reporting(gpus, ["utilPercent"]);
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
      const title = missingTitle(gpus, read, "Memory held", "how much memory it holds", {
        field: "memoryUsedBytes",
        what: "both how much memory it holds and how much it has",
      });
      return { ...base, value: "n/a", title };
    }
    const where = gpus.length === 1 ? "on the card" : "on all cards together";
    if (total === null || total <= 0) {
      const partial = partialNote(gpus, "memoryUsedBytes");
      const who = gpus.length === 1 ? "The card does" : "The cards do";
      return {
        ...base,
        value: `${gib(used)}G`,
        title: `Memory held: ${gib(used)} GiB ${where}. ${who} not report how much they have.${partial}`,
      };
    }
    const percent = (used / total) * 100;
    return {
      ...base,
      value: `${gib(used)}/${gib(total)}G`,
      level: levelFrom(percent, 90, 98),
      title:
        `Memory held: ${gib(used)} of ${gib(total)} GiB ${where} (${Math.round(percent)} %).` +
        partialNote(gpus, "memoryUsedBytes", "memoryTotalBytes") +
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
      const title = missingTitle(gpus, read, "Power", "how much power it draws", {
        field: "powerW",
        what: "both how much power it draws and its limit",
      });
      return { ...base, value: "n/a", title };
    }
    const one = gpus.length === 1;
    const above = limit !== null && limit > 0 && drawn > limit * 1.05;
    let title = `Power: ${wattParts(drawn).join(" ")} drawn by ${one ? "the card" : "all cards together"}`;
    if (limit !== null && limit > 0) {
      title += `, of ${wattParts(limit).join(" ")} ${one ? "it is" : "they are"} allowed`;
    }
    title += "." + (limit === null ? partialNote(gpus, "powerW") : partialNote(gpus, "powerW", "powerLimitW"));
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
      LIVE_FIELDS.some((field) => reporting(gpus, [field]) > 0)
    );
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
    // a reader the server says has ended (quietState "on") is called paused.
    const { quietState } = summary;
    if (quietState === "on") {
      return { state: "paused", mark: "paused", note: "Paused: nothing reads the cards" };
    }
    if (quietState === "stopping") {
      return {
        state: "pausing",
        mark: "pausing",
        note: "Pausing: the card reader was told to stop and has not ended yet",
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

  // How many things the server says need a look; null when that is not known: an
  // older server, one without a sample yet, or a page that got no answer for long.
  function lookCount(summary, { missedPolls = 0 } = {}) {
    return missedPolls === 0 && Array.isArray(summary?.watch?.concerns) ? summary.watch.concerns.length : null;
  }

  const lookText = (count) =>
    count === 0 ? "Nothing needs a look" : `${count} ${count === 1 ? "thing needs" : "things need"} a look`;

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

  const HostMonitorFormat = { describeHostSummary, figureTooltip, lookCount, lookText, EXAMPLE_NOTE };

  if (typeof window !== "undefined") {
    window.HostMonitorFormat = HostMonitorFormat;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorFormat;
  }
})();
