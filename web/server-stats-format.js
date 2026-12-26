// Toolbar server-load chips (CPU / RAM / Disk): short labelled values for the
// chips, exact numbers for their tooltips, and the tooltip line that names the
// figures the toolbar has no room for. While the host pauses reading, the
// tooltips say how old the numbers are and why. Pure; StatsManager in app.js
// renders the result.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  function statLevel(value, warn = 70, danger = 90) {
    const n = Number(value);
    if (!Number.isFinite(n)) return "";
    if (n >= danger) return "danger";
    if (n >= warn) return "warning";
    return "";
  }

  function resolveFormatBytes() {
    if (typeof window !== "undefined" && window.FormatBytes?.formatByteSize) {
      return window.FormatBytes.formatByteSize;
    }
    if (typeof require !== "undefined") {
      try {
        return require("./format-bytes").formatByteSize;
      } catch {
        // fall through
      }
    }
    return (bytes) => `${Math.round(Number(bytes) || 0)} B`;
  }

  // A figure that is not known can come as null, which Number() makes a 0.
  function percentOf(value) {
    if (value === null) return null;
    const n = Number(value);
    return Number.isFinite(n) ? Math.round(n) : null;
  }

  // How long ago something was read, in one unit, rounded down. The server
  // works the age out; it has none (null) when its clock was set back.
  function heldAgeText(ageMs) {
    if (!Number.isFinite(ageMs)) return "earlier";
    const seconds = Math.floor(Math.max(0, ageMs) / 1000);
    if (seconds < 60) return `${seconds} s ago`;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 60) return `${minutes} min ago`;
    const hours = Math.floor(minutes / 60);
    if (hours < 24) return `${hours} h ago`;
    const days = Math.floor(hours / 24);
    return days === 1 ? "1 day ago" : `${days} days ago`;
  }

  // Why the server answers with old figures, by its own word for it (pausedBy).
  const HELD_BECAUSE = {
    host: "Paused by the host.",
    unchecked: "Paused: the pause file could not be checked.",
    "first-look": "Not read yet: DeckTerm is looking for the pause file.",
  };

  // An answer with pausedBy has the figures of the last read before the pause,
  // or none. Its chips are marked as old and have no level, which would speak
  // of now. Every title is one line: the toolbar writes its own second one.
  function describeServerStats(stats, { formatBytes } = {}) {
    const format = formatBytes || resolveFormatBytes();
    const cpu = percentOf(stats?.cpu?.usage);
    const ram = percentOf(stats?.memory?.percent);
    const disk = percentOf(stats?.disk?.percent);
    const value = (n) => (n === null ? "--%" : `${n}%`);
    const old = Boolean(stats?.pausedBy);
    const level = (n, warn, danger) =>
      old || n === null ? "" : statLevel(n, warn, danger);
    const title = (name, n, words) => {
      if (!old) return `${name}: ${n === null ? "no data yet" : words}`;
      const read =
        n === null
          ? "not known, as none was read before the pause"
          : `${words}, read ${heldAgeText(stats.ageMs)}`;
      return `${name}: ${read}. ${HELD_BECAUSE[stats.pausedBy] || "Paused."}`;
    };

    let ramWords = `${ram}% in use`;
    const total = Number(stats?.memory?.totalBytes);
    const available = Number(stats?.memory?.availableBytes);
    if (ram !== null && total > 0 && Number.isFinite(available)) {
      ramWords += ` (${format(total - available)} of ${format(total)}; ${format(available)} available)`;
    }

    return [
      {
        id: "cpu",
        label: "CPU",
        value: value(cpu),
        title: title("CPU", cpu, `${cpu}% busy`),
        level: level(cpu),
        old,
      },
      {
        id: "ram",
        label: "RAM",
        value: value(ram),
        title: title("Memory", ram, ramWords),
        level: level(ram),
        old,
      },
      {
        id: "disk",
        label: "Disk",
        value: value(disk),
        title: title("Disk", disk, `${disk}% full`),
        // The warning begins where the host monitor calls a volume full, so that one page
        // has one rule: WATCH_RULES["volume-full"] in backend/services/host-monitor-watch.ts,
        // from 90 %. The share comes rounded up, so 91 is the first number that is surely
        // past it: a chip that warned at a shown 90 could warn while the monitor is silent.
        level: level(disk, 91, 95),
        old,
      },
    ];
  }

  // The figures the toolbar left out for want of room, as [{ label, value }]:
  // the last line in the tooltip of every figure that is shown.
  function notShownLine(figures = []) {
    if (figures.length === 0) return "";
    return `Not shown here: ${figures.map(({ label, value }) => `${label} ${value}`).join(", ")}.`;
  }

  const ServerStatsFormat = {
    describeServerStats,
    heldAgeText,
    notShownLine,
    statLevel,
  };

  if (typeof window !== "undefined") {
    window.ServerStatsFormat = ServerStatsFormat;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = ServerStatsFormat;
  }
})();
