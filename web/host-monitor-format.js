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

  // Said when some cards are missing from a total.
  function partialNote(gpus, field) {
    const reporting = gpus.filter((gpu) => known(gpu?.[field]) !== null).length;
    return reporting > 0 && reporting < gpus.length
      ? ` Only ${reporting} of ${gpus.length} cards ${reporting === 1 ? "reports" : "report"} it.`
      : "";
  }

  const notReported = (gpus, what) =>
    gpus.length === 1
      ? `The card does not report ${what}.`
      : `None of the cards reports ${what}.`;

  function describeBusy(gpus, totals) {
    const bars = gpus.map((gpu) => {
      const share = known(gpu?.utilPercent);
      return share === null ? null : Math.min(100, Math.max(0, share));
    });
    const share = known(totals.utilPercent);
    const base = { id: "gpu-busy", label: "GPU", level: "normal", series: "gpus.util", chars: 4, bars };
    if (share === null) {
      return { ...base, value: "n/a", title: notReported(gpus, "how busy it is") };
    }
    const percent = Math.round(share);
    const meaning = `Busy share ${percent} %: the part of the last moment in which the`;
    if (gpus.length === 1) {
      return { ...base, value: `${percent}%`, title: `${meaning} card ran anything.` };
    }
    const reporting = bars.filter((bar) => bar !== null).length;
    const each = bars.map((bar) => (bar === null ? "n/a" : `${Math.round(bar)} %`)).join(", ");
    return {
      ...base,
      value: `${percent}%`,
      title:
        `${meaning} cards ran anything, mean of ${reporting} ${reporting === 1 ? "card" : "cards"}.` +
        partialNote(gpus, "utilPercent") +
        " One card at full load and a little work on every card can give the same mean: the bars show each card." +
        ` Card by card: ${each}.`,
    };
  }

  function describeMemory(gpus, totals) {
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
      return { ...base, value: "n/a", title: notReported(gpus, "how much memory it holds") };
    }
    const where = gpus.length === 1 ? "on the card" : "on all cards together";
    const partial = partialNote(gpus, "memoryUsedBytes");
    if (total === null || total <= 0) {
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
        `Memory held: ${gib(used)} of ${gib(total)} GiB ${where} (${Math.round(percent)} %).${partial}` +
        " A program can reserve memory up front, so held does not mean in use.",
    };
  }

  function describeTemperature(gpus, totals) {
    const hottest = known(totals.hottestC);
    const base = { id: "gpu-temp", label: "TEMP", level: "normal", series: "gpus.temp", chars: 4 };
    if (hottest === null) {
      return { ...base, value: "n/a", title: notReported(gpus, "its temperature") };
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

  function describePower(gpus, totals) {
    const drawn = known(totals.powerW);
    const limit = known(totals.powerLimitW);
    const base = { id: "gpu-power", label: "PWR", level: "normal", series: "gpus.power", chars: 5 };
    if (drawn === null) {
      return { ...base, value: "n/a", title: notReported(gpus, "how much power it draws") };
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

  // missedPolls: how many of the page's own requests in a row got no answer.
  function describeState(summary, missedPolls) {
    if (missedPolls > 0) {
      const which = missedPolls === 1 ? "request" : `${missedPolls} requests`;
      return { state: "stale", note: `The server did not answer the last ${which}` };
    }
    if (summary.quiet) return { state: "paused", note: "Paused: nothing reads the cards" };
    if (summary.error) {
      const reason = summary.error === "no answer" ? "" : ` (${summary.error})`;
      return { state: "stale", note: `The card reader gives no answer${reason}` };
    }
    if (summary.stale) {
      // The server's clock and the browser's may differ, so the note gives
      // the server's own rule (three intervals) instead of an exact age.
      const interval = known(summary.intervalMs);
      const age = interval === null ? "" : ` for more than ${Math.round((3 * interval) / 1000)} s`;
      return { state: "stale", note: `No fresh data${age}` };
    }
    return { state: "live", note: null };
  }

  function describeHostSummary(summary, { missedPolls = 0 } = {}) {
    if (!summary || summary.enabled !== true) return null;
    const gpus = Array.isArray(summary.gpus) ? summary.gpus : [];
    if (gpus.length === 0) return null;
    const totals = summary.totals || {};
    return {
      ...describeState(summary, missedPolls),
      synthetic: summary.provider === "synthetic",
      figures: [
        describeBusy(gpus, totals),
        describeMemory(gpus, totals),
        describeTemperature(gpus, totals),
        describePower(gpus, totals),
      ],
    };
  }

  // The whole tooltip of a figure: why it may be old, the figure itself, and
  // whether it is real.
  function figureTooltip(view, figure) {
    const parts = [];
    if (view.note) parts.push(`${view.note}. These are the last figures read.`);
    parts.push(figure.title);
    if (view.synthetic) parts.push("These figures are example data, not real cards.");
    return parts.join(" ");
  }

  const HostMonitorFormat = { describeHostSummary, figureTooltip };

  if (typeof window !== "undefined") {
    window.HostMonitorFormat = HostMonitorFormat;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorFormat;
  }
})();
