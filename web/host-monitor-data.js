// The Monitor (design: docs/plans/2026-12-22-host-monitor-view-design.md) as
// data: which history a range and a choice of cards need, the answers put
// together, and every text, limit and axis of its tiles and charts. Pure;
// web/host-monitor-view.js draws the result. The answers it reads are
// HostSummary, HostHistory, HostRuns and HostEvents in backend/services/host-monitor-types.ts.
//
// A figure nobody reported is null and reads "n/a", never 0.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  const GIB = 1024 * 1024 * 1024;
  const NOT_REPORTED = "n/a";
  // The most keys one history request may name.
  const KEYS_PER_REQUEST = 16;
  // From here on, memory in use on a card without a listed process is not the
  // driver's own share any more.
  const UNEXPLAINED_MEMORY_BYTES = GIB;
  // Missed polls in a row before the figures on screen are called old, as in
  // the toolbar's GPU group.
  const STALE_AFTER_MISSES = 3;
  // How many of the last steps may be empty before a line counts as ended.
  // The step that holds "now" often has no sample yet.
  const FRESH_STEPS = 3;
  // The charts of the Monitor share one cursor.
  const SYNC_KEY = "host-monitor";

  // seldom: it stands in a menu behind the others where these have a button each.
  const RANGES = [
    { label: "5 min", seconds: 300, seldom: true },
    { label: "15 min", seconds: 900 },
    { label: "1 h", seconds: 3600 },
    // Long enough to have what ran before what runs now.
    { label: "6 h", seconds: 6 * 3600, initial: true },
    { label: "24 h", seconds: 24 * 3600 },
    { label: "7 days", seconds: 7 * 86400, seldom: true },
    { label: "30 days", seconds: 30 * 86400, seldom: true },
  ];

  // One look per card for as long as the page lives; colour says which card,
  // never how loaded it is. dash: lengths of line and gap in CSS pixels.
  const LONG_DASH = [9, 4];
  const SHORT_DASH = [3, 3];
  const DASH_DOT = [9, 3, 2, 3];
  const CARD_STYLES = [
    { mark: "●", dash: [] },
    { mark: "■", dash: LONG_DASH },
    { mark: "▲", dash: SHORT_DASH },
    { mark: "◆", dash: DASH_DOT },
    { mark: "✚", dash: [] },
    { mark: "×", dash: LONG_DASH },
    { mark: "▼", dash: SHORT_DASH },
    { mark: "⬡", dash: DASH_DOT },
  ].map((style, index) => ({ token: `--chart-gpu-${index}`, width: 1.5, ...style }));
  const SUMMARY_STYLE = { token: "--chart-summary", mark: "—", dash: [], width: 3 };
  // The server's own lines stand alone in their charts: the summary's colour,
  // as thin as a card's line.
  const SERVER_STYLE = { ...SUMMARY_STYLE, width: 1.5 };

  const cardStyle = (index) => CARD_STYLES[index % CARD_STYLES.length];

  function resolveFormat() {
    if (typeof window !== "undefined" && window.HostMonitorFormat) {
      return window.HostMonitorFormat;
    }
    return typeof require !== "undefined" ? require("./host-monitor-format") : null;
  }

  // Asked for only when it is needed: that file needs this one. A page that has not loaded it
  // offers nothing of the services.
  function resolveServices() {
    if (typeof window !== "undefined" && window.HostServices) return window.HostServices;
    return typeof require !== "undefined" ? require("./host-services") : null;
  }

  // The rules of a pause by the host's file, which the toolbar shares: whether it holds, its
  // clauses inside a sentence, and what stands in the place of a figure of the server.
  // summary: the newest one, or null.
  const hostPauses = (summary) => resolveFormat().hostPauses(summary);
  const heldWords = (summary) => resolveFormat().heldWords(summary);
  const heldFigure = (summary, name) => resolveFormat().heldFigure(summary, name);
  const awaitsSample = (summary) => resolveFormat().awaitsSample(summary);
  const awaitsReading = (concern, summary) => resolveFormat().awaitsReading(concern, summary);
  const neededWhen = (summary, concerns) => resolveFormat().neededWhen(summary, concerns);

  // Whether a pause of the cards is in force, by whatever cause: nothing reads them now, and
  // what the summary has of them is what was read last. One that is only asked for is none yet.
  // The server says it by itself, as quietState also waits for reads that are none of the cards:
  // where the switch has stopped them already, a filesystem that hangs as the pause file comes
  // does not make their last figures new. Without such a file, and with an older server, it is
  // quietState that counts.
  function cardsRest(summary) {
    if (!summary?.quiet) return false;
    const stopped = summary.paused?.cardsStopped;
    return hasPauseFile(summary) && typeof stopped === "boolean" ? stopped : summary.quietState === "on";
  }

  // Whether a pause file is set on this server. Without one the page is as it was before there
  // was such a setting.
  const hasPauseFile = (summary) => (summary?.paused?.file ?? "none") !== "none";

  // Until when the figures from before the newest pause reach, in milliseconds by the server's
  // clock: of the cards and their engines, which either cause pauses, and of the server itself,
  // which only the file does. The server says when the last pause of each cause ended, also to a
  // page that saw nothing of it. While one goes on its beginning does, as nothing is recorded in
  // it, and with an older server that is all there is. summary: as the server gave it; before:
  // what was known until now.
  const NEVER_PAUSED = { cards: -Infinity, server: -Infinity };
  function readUntil(summary, before = NEVER_PAUSED) {
    if (!hasPauseFile(summary)) return before;
    const { fileSinceMs, fileEndedMs, switchEndedMs } = summary.paused;
    const newest = (...times) => Math.max(...times.map((time) => known(time) ?? -Infinity));
    return {
      // The reader can still have delivered after the pause was asked for.
      cards: newest(before.cards, fileEndedMs, switchEndedMs, ...(cardsRest(summary) ? [summary.quietSinceMs, summary.atMs] : [])),
      server: newest(before.server, fileEndedMs, ...(hostPauses(summary) ? [fileSinceMs] : [])),
    };
  }

  // Number(null) is 0, so a missing figure must not go through Number().
  function known(value) {
    return typeof value === "number" && Number.isFinite(value) ? value : null;
  }

  // ---------------------------------------------------------------- units

  const orMissing = (write) => (value) => (known(value) === null ? NOT_REPORTED : write(value));

  // One decimal below ten, none above.
  function short(size) {
    const tenths = Math.round(size * 10) / 10;
    return String(tenths >= 10 ? Math.round(size) : tenths);
  }

  const gib = (bytes) => short(bytes / GIB);

  // An amount of bytes in the unit that leaves at most three digits before the
  // point. size: one of that unit in bytes.
  const BYTE_UNITS = ["B", "KiB", "MiB", "GiB", "TiB", "PiB"];
  function byteUnit(bytes) {
    let size = 1;
    let place = 0;
    while (Math.round(bytes / size) >= 1000 && place < BYTE_UNITS.length - 1) {
      size *= 1024;
      place += 1;
    }
    return { size, name: BYTE_UNITS[place] };
  }

  const inKilowatts = (watts) => Math.round(watts) >= 1000;

  const percentText = orMissing((value) => `${Math.round(value)}%`);
  // How full a filesystem is, up to the next whole percent as df tells it; a
  // hundredth is the finest share there is.
  const fillText = orMissing((value) => `${Math.ceil(Math.round(value * 100) / 100)}%`);
  const bytesText = orMissing((value) => `${gib(value)} GiB`);
  const wattsText = orMissing((value) =>
    inKilowatts(value) ? `${(value / 1000).toFixed(2)} kW` : `${Math.round(value)} W`,
  );
  const degreesText = orMissing((value) => `${Math.round(value)} °C`);
  // Whole watt-hours up to a kilowatt-hour, a tenth below ten; then three digits
  // or more. What is more than nothing never reads as zero.
  const energyText = orMissing((value) => {
    if (value >= 99_950) return `${grouped(value / 1000)} kWh`;
    if (Math.round(value) >= 1000) return `${(value / 1000).toFixed(value < 9995 ? 2 : 1)} kWh`;
    if (value >= 9.95 || value <= 0) return `${Math.round(value)} Wh`;
    return `${Math.max(1, Math.round(value * 10)) / 10} Wh`;
  });
  const loadText = orMissing((value) => value.toFixed(2));
  // Whole numbers with their thousands apart, the same in every browser.
  const grouped = (value) => Math.round(value).toLocaleString("en-US");
  const countText = orMissing(grouped);
  const rateNumber = orMissing((value) => (value > 0 && value < 0.5 ? "under 1" : grouped(value)));
  const rateText = orMissing((value) => `${rateNumber(value)} tokens/s`);
  // The share of the time in which something waited: a little of it is not none.
  const waitedShareText = orMissing((value) => (value > 0 && value < 0.05 ? "under 0.1%" : `${short(value)}%`));
  // Bytes per second of the disks and the network.
  const flowText = orMissing((value) => {
    if (value > 0 && value < 1) return "under 1 B/s";
    const { size, name } = byteUnit(value);
    return `${short(value / size)} ${name}/s`;
  });
  // Memory of anything from a small service to the whole server.
  const sizeText = orMissing((value) => {
    const { size, name } = byteUnit(value);
    return `${short(value / size)} ${name}`;
  });
  // Processors in use: "0.42", "6.4".
  const processorsText = orMissing((value) => {
    if (value > 0 && value < 0.005) return "under 0.01";
    return value.toFixed(value < 0.995 ? 2 : 1);
  });
  // The same of the history, whose two decimals make a 0 of 0.004.
  const pastProcessorsText = orMissing((value) => (value < 0.01 ? "under 0.01" : processorsText(value)));
  const secondsText = orMissing((value) => `${value.toFixed(value < 9.995 ? 2 : 1)} s`);

  // The format of every kind of series (HostSeriesKind).
  const FORMATS = {
    percent: percentText,
    bytes: bytesText,
    watts: wattsText,
    celsius: degreesText,
    load: loadText,
    tokens: rateText,
    requests: countText,
    seconds: secondsText,
    bytesPerS: flowText,
    processors: processorsText,
  };

  // An amount of tokens: "950", "12.4 k", "1.2 M".
  function amountText(value) {
    if (value < 9.95) return String(Math.round(value * 10) / 10);
    if (value < 999.5) return String(Math.round(value));
    const units = ["k", "M", "B"];
    let size = value / 1000;
    let place = 0;
    while (size >= 999.95 && place < units.length - 1) {
      size /= 1000;
      place += 1;
    }
    return `${Math.round(size * 10) / 10} ${units[place]}`;
  }

  // "12 / 48 GiB", "12 GiB" without a total, "n/a" without either.
  function memoryPair(used, total) {
    if (known(total) === null || total <= 0) return bytesText(used);
    return `${known(used) === null ? NOT_REPORTED : gib(used)} / ${bytesText(total)}`;
  }

  // A disk's sizes: "180 / 440 GiB", "312 GiB / 7.3 TiB".
  function sizePair(used, total) {
    const [part, whole] = [used, total].map((bytes) => {
      const { size, name } = byteUnit(bytes);
      return { text: short(bytes / size), name };
    });
    return `${part.text}${part.name === whole.name ? "" : ` ${part.name}`} / ${whole.text} ${whole.name}`;
  }

  // The unit is said once when both are in it: "298 / 300 W".
  function powerPair(drawn, limit) {
    if (known(limit) === null || limit <= 0) return wattsText(drawn);
    const sameUnit = known(drawn) !== null && inKilowatts(drawn) === inKilowatts(limit);
    const first = sameUnit ? wattsText(drawn).replace(/ \S+$/, "") : wattsText(drawn);
    return `${first} / ${wattsText(limit)}`;
  }

  // --------------------------------------------------------------- filters

  // What the Monitor is narrowed to (design: docs/plans/2026-12-29-host-monitor-one-screen-design.md,
  // "The filters"), here and below as filter: at most one model by its full name (modelNameOf),
  // one card by its position and one stretch of time { fromS, toS }; null where nothing is chosen.
  const NO_FILTER = { model: null, card: null, time: null };
  const isFiltered = ({ model, card, time }) => model !== null || card !== null || time !== null;

  // The full name of the model of a holder or a run; null without one: a program is no model, and
  // the name of an unnamed container has its id in it, which belongs into no address.
  const modelNameOf = (who) => (who?.engine && who.model ? holderText(who) : null);

  // Is a holder or a run of the chosen model and on the chosen card? One that nobody knows (null)
  // is not. The time is asked for by itself (ranIn).
  function fits(who, { model, card }) {
    if (model !== null && modelNameOf(who) !== model) return false;
    // A run names its cards by their positions, a holder has what it holds on each.
    return card === null || (who?.cards ?? []).some((held) => (held?.index ?? held) === card);
  }

  // Did a run that was seen have a part in the chosen time? range: that of its answer, up to now.
  const ranIn = (run, answer, range, time) =>
    time === null || placeInRange(run.firstSeenS, endOfRun(run, answer, range).toS, time) !== null;
  const passes = (run, answer, range, filter) => fits(run, filter) && ranIn(run, answer, range, filter.time);

  // The same of a run known from its record alone: neither its model nor its cards are known, and
  // with one time that one counts.
  function passesRecorded(run, { model, card, time }) {
    if (model !== null || card !== null) return false;
    if (time === null) return true;
    const [startS, endS] = [known(run.startedAtS), known(run.endedAtS)];
    return (startS ?? endS) !== null && placeInRange(startS ?? endS, endS ?? startS, time) !== null;
  }

  // The range as the texts take it: with a chosen time a run "began before" that. Its end stays
  // that of the answer, or a run that goes on would seem to be as long as the chosen time.
  const toldRange = (range, { time }) => (time === null ? range : { ...range, fromS: time.fromS });

  // The answers are for a range that ends now, and a chosen time can begin before that. "" when it
  // does not. what: what the answer has, as the beginning of the sentence.
  function knownFromText(answer, { rangeS, time = null }, what) {
    if (!answer || time === null || answer.fromS - time.fromS <= MINUTE_S) return "";
    return `${what} are known here only from ${whenText(answer.fromS, { toS: answer.toS, rangeS })} on: what was before is not told.`;
  }

  // ---------------------------------------------------------------- ranges

  const MINUTE_S = 60;
  const RAW_KEEP_S = 3600;
  const MINUTES_KEEP_S = 48 * 3600;
  const MAX_STEPS = 720;

  // Samples come a little further apart than the interval, so the server's
  // finest step is a little longer too, and may be a fraction of a second.
  const sampleStepS = (intervalMs) => (intervalMs + Math.min(1000, intervalMs / 5)) / 1000;

  // What the server will answer from, by the rule of query() in
  // backend/services/host-monitor-store.ts: samples up to an hour, minutes up
  // to two days, quarters of an hour beyond, and never more than 720 steps.
  //   stepS: seconds between two points; refreshMs: how often a new point is
  //   worth a request.
  function tierFor(rangeS, intervalMs) {
    if (rangeS <= RAW_KEEP_S) {
      const stepS = Math.max(Math.ceil(rangeS / MAX_STEPS), sampleStepS(intervalMs));
      return { stepS, refreshMs: intervalMs };
    }
    const bucketS = rangeS <= MINUTES_KEEP_S ? 60 : 900;
    return {
      stepS: bucketS * Math.ceil(rangeS / bucketS / MAX_STEPS),
      refreshMs: bucketS === 60 ? 60_000 : 300_000,
    };
  }

  // The same for a time that is over, which the server answers from its minutes for as long as it
  // keeps them (span() in the same file). nowS: the server's time of now.
  const spanStepS = ({ fromS }, nowS) => (nowS - fromS <= MINUTES_KEEP_S ? MINUTE_S : 900);

  function duration(seconds) {
    if (seconds < 60) return `${Math.round(seconds)} s`;
    if (seconds < 3600) return `${Math.round(seconds / 60)} min`;
    return `${Math.round(seconds / 3600)} h`;
  }

  // Said of the step the server really answered with: soon after a restart it
  // answers a short range from the minutes too.
  function resolutionText(stepS, intervalMs) {
    const single = stepS <= sampleStepS(intervalMs);
    return single ? `${duration(intervalMs / 1000)} samples` : `${duration(stepS)} averages`;
  }

  const pad = (value) => String(value).padStart(2, "0");
  const WEEKDAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  function clockText(atMs, { seconds = true } = {}) {
    const at = new Date(atMs);
    const minutes = `${pad(at.getHours())}:${pad(at.getMinutes())}`;
    return seconds ? `${minutes}:${pad(at.getSeconds())}` : minutes;
  }

  // "24 Dec 10:00:02"; without the day when that is the day of besideMs, a moment that
  // stands beside it.
  function datedClock(atMs, { besideMs = null, seconds = true } = {}) {
    const at = new Date(atMs);
    const sameDay = known(besideMs) !== null && new Date(besideMs).toDateString() === at.toDateString();
    return `${sameDay ? "" : `${at.getDate()} ${MONTHS[at.getMonth()]} `}${clockText(atMs, { seconds })}`;
  }

  // The moment under the cursor in the browser's own time zone: a sample's
  // second, or the span an average covers; with the day in longer ranges.
  function momentText(atS, { stepS, rangeS }) {
    const at = new Date(atS * 1000);
    const day = rangeS > 43_200 ? `${WEEKDAYS[at.getDay()]} ${at.getDate()} ${MONTHS[at.getMonth()]}, ` : "";
    if (stepS < 60) return day + clockText(atS * 1000);
    const end = clockText((atS + stepS) * 1000, { seconds: false });
    return `${day}${clockText(atS * 1000, { seconds: false })} to ${end}`;
  }

  // ---------------------------------------------------------------- history

  // One card's line in a panel: "gpus.mem" of card 2 is "gpu.2.mem".
  const cardKey = (panel, index) => panel.series.replace("gpus.", `gpu.${index}.`);

  // The keys of every panel, by its series. mode: "cards" (a line per card),
  // "summary" (one line for all) or the index of one card. cards: the indexes
  // this host has. ports: the engines' (enginePorts), when engines are read.
  // extras: the panels of extraPanels; volumes: the filesystems with a line.
  // groups: { panel, families }, the chosen one of GROUP_PANELS and the families
  // the history has, when the server says who uses it.
  function keysFor({ mode, cards, ports = null, extras = [], volumes = [], groups = null }) {
    const shown = mode === "cards" ? cards : [mode];
    const keysOf = (panel) => {
      if (isServerPanel(panel)) return [panel.series];
      if (cards.length === 0) return [];
      if (mode === "summary") return [panel.series];
      return shown.map((index) => cardKey(panel, index));
    };
    const keys = Object.fromEntries(PANELS.map((panel) => [panel.series, keysOf(panel)]));
    for (const panel of extras) keys[panel.series] = panel.keys(volumes);
    if (groups) keys[groups.panel.series] = groups.panel.keys(groups.families);
    if (ports) keys[ENGINE_PANEL.series] = ports.map((port) => `engine.${port}.out`);
    return keys;
  }

  function chunk(keys, size = KEYS_PER_REQUEST) {
    const parts = [];
    for (let at = 0; at < keys.length; at += size) parts.push(keys.slice(at, at + size));
    return parts;
  }

  const COLUMNS = ["avg", "min", "max"];

  // A finer answer on the steps of a coarser one: mean, lowest and highest of
  // what falls into each step. A figure nobody reported counts for none of them.
  function coarsen(answer, t, stepS) {
    const series = answer.series.map((line) => {
      const buckets = t.map(() => []);
      let step = 0;
      answer.t.forEach((at, i) => {
        while (step < t.length && at >= t[step] + stepS) step += 1;
        if (step < t.length && at >= t[step]) buckets[step].push(i);
      });
      const over = (column, join) =>
        buckets.map((rows) => {
          const values = rows.map((i) => (line[column] ?? line.avg)[i]).filter((value) => known(value) !== null);
          return values.length ? join(values) : null;
        });
      return {
        ...line,
        avg: over("avg", (values) => values.reduce((a, b) => a + b, 0) / values.length),
        min: over("min", (values) => Math.min(...values)),
        max: over("max", (values) => Math.max(...values)),
      };
    });
    return { t, stepS, series };
  }

  const timesOf = (answers) => [...new Set(answers.flatMap(({ t }) => t))].sort((a, b) => a - b);

  // Several answers as one: every line on the same times. Answers that crossed
  // a step meet on all their times, with null where one has nothing.
  function mergeHistories(answers) {
    const [first] = answers;
    if (!first) return { t: [], stepS: 0, series: [] };
    const stepS = Math.max(...answers.map((answer) => answer.stepS));
    // The steps of every coarse answer: one of them may lack a step another has.
    const steps = timesOf(answers.filter((answer) => answer.stepS === stepS));
    const parts = answers.map((answer) => (answer.stepS === stepS ? answer : coarsen(answer, steps, stepS)));
    const sameTimes = parts.every(
      ({ t }) => t.length === first.t.length && t.every((at, i) => at === parts[0].t[i]),
    );
    if (sameTimes) return { t: parts[0].t, stepS, series: parts.flatMap((part) => part.series) };
    const t = timesOf(parts);
    const series = parts.flatMap((part) => {
      const rowAt = new Map(part.t.map((at, i) => [at, i]));
      return part.series.map((line) => {
        const moved = { ...line };
        for (const column of COLUMNS) {
          if (!line[column]) continue;
          moved[column] = t.map((at) => line[column][rowAt.get(at)] ?? null);
        }
        return moved;
      });
    });
    return { t, stepS, series };
  }

  const lineOf = (history, key) => history?.series.find((line) => line.key === key) ?? null;

  // Did the answer bring the line without any value?
  function isEmptyLine(history, key) {
    const line = lineOf(history, key);
    return line !== null && line.avg.every((value) => known(value) === null);
  }

  function valueAt(history, key, index) {
    return known(lineOf(history, key)?.avg[index]);
  }

  // The history of a line that is drawn: all of its key, or only the steps that are its own.
  function drawnLine(history, { key, of = key, only = null }) {
    const line = lineOf(history, of);
    if (line === null || only === null) return line;
    const own = (values) => values?.map((value, step) => (only[step] ? value : null));
    return { ...line, avg: own(line.avg), min: own(line.min), max: own(line.max) };
  }

  // Which step holds a line's newest value; null when the line ended earlier.
  const newestIndex = (history, key) => newestOf(lineOf(history, key));
  function newestOf(line) {
    const values = line?.avg ?? [];
    for (let i = values.length - 1; i >= 0 && i >= values.length - FRESH_STEPS; i -= 1) {
      if (known(values[i]) !== null) return i;
    }
    return null;
  }

  function newestValue(history, key) {
    const index = newestIndex(history, key);
    return index === null ? null : valueAt(history, key, index);
  }

  // ---------------------------------------------------------------- panels

  const cardsOf = (summary) => (Array.isArray(summary?.gpus) ? summary.gpus : []);
  const cardOf = (summary, index) => cardsOf(summary).find((gpu) => gpu.index === index) ?? null;

  // The least room for the names of the vertical axis on Overview, so that its charts and its
  // lanes begin at one place.
  const TIMELINE_AXIS_PX = 72;

  // series: the panel's name everywhere, and the toolbar figure that leads here. all / one: the value now for all cards and for one.
  // several: the word before a value of more than one card; a mean of the cards in one moment, so
  // that "average" stays the word for one over time. axisWidth: that room.
  const PANELS = [
    {
      series: "gpus.util",
      title: "GPU busy",
      sentence: "Share of time in which the card ran anything, however little.",
      format: percentText,
      together: "mean",
      several: "Mean ",
      axisWidth: TIMELINE_AXIS_PX,
      all: ({ totals }) => percentText(totals?.utilPercent),
      one: (gpu) => percentText(gpu?.utilPercent),
    },
    {
      series: "gpus.mem",
      title: "GPU memory",
      sentence: "Memory can stay reserved while a card is idle.",
      format: bytesText,
      together: "total",
      several: "",
      axisWidth: TIMELINE_AXIS_PX,
      all: ({ totals }) => memoryPair(totals?.memoryUsedBytes, totals?.memoryTotalBytes),
      one: (gpu) => memoryPair(gpu?.memoryUsedBytes, gpu?.memoryTotalBytes),
    },
    {
      series: "gpus.temp",
      title: "Temperature",
      sentence: "A card slows itself down at the temperature it reports.",
      format: degreesText,
      together: "the hottest",
      several: "Hottest ",
      axisWidth: TIMELINE_AXIS_PX,
      all: ({ totals }, several) => {
        const text = degreesText(totals?.hottestC);
        const named = several && known(totals?.hottestC) !== null && known(totals?.hottestIndex) !== null;
        return named ? `${text} · GPU ${totals.hottestIndex}` : text;
      },
      one: (gpu) => degreesText(gpu?.tempC),
    },
    {
      series: "gpus.power",
      title: "Power",
      sentence: "Running at the limit is normal; a short overshoot is too.",
      format: wattsText,
      together: "total",
      several: "Total ",
      axisWidth: TIMELINE_AXIS_PX,
      all: ({ totals }) => wattsText(totals?.powerW),
      one: (gpu) => wattsText(gpu?.powerW),
    },
    {
      series: "host.cpu",
      title: "Server CPU",
      sentence: "Share of time all cores spent working.",
      format: percentText,
      now: ({ host }) => percentText(host?.cpuPercent),
    },
    {
      series: "host.mem",
      title: "Server memory",
      sentence: "Memory in use on the server, apart from the cards' own.",
      format: bytesText,
      now: ({ host }) => memoryPair(host?.memoryUsedBytes, host?.memoryTotalBytes),
    },
    {
      series: "host.load",
      title: "Load",
      sentence: "Average number of tasks running or waiting.",
      format: loadText,
      now: ({ host }) => loadText(host?.load1),
    },
  ];

  // The choice of cards as the Monitor opens: one line for all of them together.
  const USUAL_MODE = "summary";
  // What "The cards over time" can show, each choice with the series of its charts. The last
  // one has all that there are; the first one is the usual.
  const CARD_FIGURES = [
    { id: "power", label: "Power", series: ["gpus.power"] },
    { id: "busy", label: "Busy", series: ["gpus.util"] },
    { id: "memory", label: "Memory", series: ["gpus.mem"] },
    { id: "temperature", label: "Temperature", series: ["gpus.temp"] },
    { id: "all", label: "All four", series: ["gpus.power", "gpus.util", "gpus.mem", "gpus.temp"] },
  ];
  const USUAL_FIGURE = CARD_FIGURES[0].id;
  const figureNamed = (id) => CARD_FIGURES.find((figure) => figure.id === id) ?? null;
  // The choice that shows this series alone; null: it is none of the cards' charts.
  const figureOf = (series) => CARD_FIGURES.find((figure) => figure.series.includes(series))?.id ?? null;
  // Is this series in view with that choice? Those that are none of the cards' charts always are.
  const figureShows = (id, series) => figureOf(series) === null || figureNamed(id).series.includes(series);

  // The engines' own panel, there only while the server reads engines. Its
  // lines are the engines', whichever cards the others show.
  const ENGINE_PANEL = {
    series: "engines.out",
    title: "Tokens per second",
    sentence: "What each engine wrote, by its own count.",
    format: FORMATS.tokens,
    // Without the unit: in front of another rate, and on the axis under the title.
    number: rateNumber,
    axis: (value) => (Math.round(value * 100) / 100).toLocaleString("en-US"),
    nothing: "No engine reported in this range",
    axisWidth: TIMELINE_AXIS_PX,
    // The sum; an engine that is not known may have written more. Holders that
    // share a page are each told its rate: it counts once for their port. With a chosen model
    // or card only of those engines.
    now: ({ engines, holders }, filter = NO_FILTER) => {
      const isMeant = ({ holderId }) => fits(holdersOf(holders).find(({ id }) => id === holderId), filter);
      const byPort = new Map(enginesOf(engines).filter(isMeant).map(({ port, tokensOutPerS }) => [port, known(tokensOutPerS)]));
      const rates = [...byPort.values()];
      const reported = rates.filter((rate) => rate !== null);
      if (reported.length === 0) return NOT_REPORTED;
      const text = FORMATS.tokens(reported.reduce((sum, rate) => sum + rate, 0));
      if (reported.length < rates.length) return `At least ${text}`;
      return rates.length > 1 ? `Total ${text}` : text;
    },
  };

  const volumeKey = ({ id }) => `host.vol.${id}.fill`;
  const volumesNow = (summary) => (Array.isArray(summary?.volumes?.list) ? summary.volumes.list : []);
  const volumeSizes = ({ usedBytes, totalBytes }) => sizePair(usedBytes, totalBytes);

  // Two lines, in and out; the value now is both together. lines: of each its
  // key, its name and its field of HostReading.
  const flowPanel = ({ lines, ...panel }) => ({
    ...panel,
    format: flowText,
    keys: () => lines.map(({ key }) => key),
    labels: Object.fromEntries(lines.map(({ key, label }) => [key, label])),
    told: ({ host }) => lines.some(({ field }) => host?.[field] !== undefined),
    now: ({ host }) => {
      const [first, second] = lines.map(({ field }) => known(host?.[field]));
      return first === null || second === null ? NOT_REPORTED : `Total ${flowText(first + second)}`;
    },
    lineNow: (summary, key) => ({
      text: flowText(summary?.host?.[lines.find((line) => line.key === key)?.field]),
      detail: "",
    }),
  });

  // The server's panels that an older server has no figures for. told: whether
  // this one has; keys: the lines, volumes being the filesystems to draw; lineNow:
  // what the summary says of one line, so that the legend agrees with the header.
  const EXTRA_PANELS = [
    {
      series: "host.volumes",
      title: "Disk space",
      sentence: "How full each of the server's filesystems is.",
      format: fillText,
      keys: (volumes) => volumes.map(volumeKey),
      told: ({ volumes }) => volumes !== undefined,
      // The legend has them all.
      now: (summary) => {
        const list = volumesNow(summary);
        if (list.length === 0) return NOT_REPORTED;
        const fullest = list.reduce((most, volume) => (volume.fillPercent > most.fillPercent ? volume : most));
        const fill = fillText(fullest.fillPercent);
        return list.length > 1 ? `Fullest ${fill} · ${fullest.mount}` : `${fill} · ${volumeSizes(fullest)}`;
      },
      // A share, and its sizes beside it.
      lineNow: (summary, key) => {
        const volume = volumesNow(summary).find((each) => volumeKey(each) === key);
        return { text: fillText(volume?.fillPercent), detail: volume ? volumeSizes(volume) : "" };
      },
    },
    flowPanel({
      series: "host.disk",
      title: "Disk activity",
      sentence: "What is read from and written to all disks together.",
      lines: [
        { key: "host.disk.read", label: "Read", field: "diskReadBytesPerS" },
        { key: "host.disk.written", label: "Written", field: "diskWrittenBytesPerS" },
      ],
    }),
    flowPanel({
      series: "host.net",
      title: "Network",
      sentence: "What all network adapters together receive and send.",
      lines: [
        { key: "host.net.received", label: "Received", field: "netReceivedBytesPerS" },
        { key: "host.net.sent", label: "Sent", field: "netSentBytesPerS" },
      ],
    }),
  ];

  // The part of the server's health, and its two charts. A line per kind of sensor:
  // the hottest of that kind. Every line is asked for, as a kind that is gone now may
  // have been there in the range; one without a value in it is not drawn.
  const HEALTH_SERIES = "host.health";
  // Three parts that are no panel: what runs now on each card, the processes on the cards with
  // their engines, and the services that the host defines.
  const CARDS_PLACE = "cards";
  const HOLDERS_PLACE = "holders";
  const SERVICES_PLACE = "defined-services";
  const SENSOR_LINES = [
    { kind: "cpu", label: "Hottest processor" },
    { kind: "nvme", label: "Hottest NVMe device" },
    { kind: "nic", label: "Hottest network card" },
  ];
  const sensorKey = ({ kind }) => `health.temp.${kind}`;
  const sensorsNow = (summary) => summary?.health?.temperatures ?? [];

  // Of the sensors of these kinds; null when none of them says how hot it is.
  function hottestOf(summary, kinds) {
    const told = sensorsNow(summary).filter(({ kind, celsius }) => kinds.includes(kind) && known(celsius) !== null);
    return told.reduce((most, sensor) => (most === null || sensor.celsius > most.celsius ? sensor : most), null);
  }

  const PRESSURE_LINES = [
    ["cpu", "some", "Processors", "Some programs waited for the processors"],
    ["memory", "some", "Memory, some", "Some programs waited for memory"],
    ["memory", "full", "Memory, all", "All programs waited for memory at the same time"],
    ["io", "some", "Disks, some", "Some programs waited for the disks"],
    ["io", "full", "Disks, all", "All programs waited for the disks at the same time"],
  ].map(([what, who, label, title]) => ({
    key: `health.pressure.${what}.${who}`,
    label,
    title,
    now: (summary) => known(summary?.health?.pressure?.[what]?.[who]),
  }));

  const labelsOf = (lines) => Object.fromEntries(lines.map(({ key, label }) => [key, label]));
  const toldHealth = ({ health }) => Boolean(health);
  const HEALTH_PANELS = [
    {
      series: `${HEALTH_SERIES}.temp`,
      title: "Temperatures",
      sentence: "The hottest sensor of each kind; the table has them all.",
      nothing: "No sensor reported in this range",
      format: degreesText,
      emptyTop: 100,
      ownColours: true,
      labels: labelsOf(SENSOR_LINES.map((line) => ({ ...line, key: sensorKey(line) }))),
      keys: () => SENSOR_LINES.map(sensorKey),
      told: toldHealth,
      now: (summary) => {
        const hottest = hottestOf(summary, SENSOR_LINES.map(({ kind }) => kind));
        return hottest ? `Hottest ${degreesText(hottest.celsius)} · ${hottest.name}` : NOT_REPORTED;
      },
      lineNow: (summary, key) => {
        const { kind } = SENSOR_LINES.find((line) => sensorKey(line) === key);
        return { text: degreesText(hottestOf(summary, [kind])?.celsius), detail: "" };
      },
    },
    {
      series: `${HEALTH_SERIES}.pressure`,
      title: "Pressure",
      sentence:
        "Pressure is the share of the time in which programs waited for the processors, for memory or for the disks. " +
        "Waiting for the processors or the disks is ordinary during a build or while a model loads.",
      format: waitedShareText,
      axis: (value) => `${Math.round(value * 100) / 100}%`,
      // A little pressure must not fill the chart, and there is no more than all the time.
      tops: { least: 10, most: 100 },
      ownColours: true,
      labels: labelsOf(PRESSURE_LINES),
      titles: Object.fromEntries(PRESSURE_LINES.map(({ key, title }) => [key, title])),
      keys: () => PRESSURE_LINES.map(({ key }) => key),
      told: toldHealth,
      now: (summary) => {
        const told = PRESSURE_LINES.map(({ label, now }) => ({ label, share: now(summary) })).filter(({ share }) => share !== null);
        if (told.length === 0) return NOT_REPORTED;
        const most = told.reduce((highest, line) => (line.share > highest.share ? line : highest));
        return most.share > 0 ? `Highest ${waitedShareText(most.share)} · ${most.label}` : waitedShareText(0);
      },
      lineNow: (summary, key) => ({
        text: waitedShareText(PRESSURE_LINES.find((line) => line.key === key).now(summary)),
        detail: "",
      }),
    },
  ];

  const EXTRA_AND_HEALTH = [...EXTRA_PANELS, ...HEALTH_PANELS];
  const extraPanels = (summary) => (summary ? EXTRA_AND_HEALTH.filter((panel) => panel.told(summary)) : []);

  // Who uses the server: two panels for one place, of which the page shows the one
  // that is chosen. amountOf: a group's figure the table is sorted by; total: what the
  // server has of it; ending: of the keys of its lines.
  const groupPanel = ({ amountOf, total, ending, ...panel }) => ({
    series: "host.groups",
    title: "Who uses the server",
    // The page has groupsSentence in its place.
    sentence: "",
    nothing: "No group used enough in this range to be recorded",
    ...panel,
    amountOf,
    total,
    keys: (families) => families.map((family) => `group.${family}${ending}`),
    now: (summary) => {
      const [most] = groupsBy(amountOf, summary);
      const amount = most ? known(amountOf(most)) : null;
      return amount === null ? NOT_REPORTED : `Most ${panel.format(amount)} · ${most.label}`;
    },
  });
  const GROUP_PANELS = {
    processors: groupPanel({
      choice: "Processors",
      ending: ".cpu",
      format: processorsText,
      pastFormat: pastProcessorsText,
      axis: (value) => String(Math.round(value * 100) / 100),
      emptyTop: 1,
      amountOf: ({ processorsBusy }) => processorsBusy,
      total: (summary) => summary.groups.processors,
    }),
    memory: groupPanel({
      choice: "Memory",
      ending: ".mem",
      format: sizeText,
      emptyTop: GIB,
      amountOf: ({ memoryBytes }) => memoryBytes,
      total: (summary) => summary.host?.memoryTotalBytes,
    }),
  };

  const isServerPanel = (panel) => panel.series.startsWith("host.");
  const isCardPanel = (panel) => panel.series.startsWith("gpus.");
  const panelForSeries = (series) => [...PANELS, ENGINE_PANEL, ...EXTRA_AND_HEALTH, ...Object.values(GROUP_PANELS)].find((panel) => panel.series === series) ?? null;

  // What a panel's header has in place of a figure while the pause file holds, as heldFigure()
  // gives it, or null. The server's own go as soon as that pause is asked for; the cards' and
  // the engines' only when it is in force, as their reader may still deliver until then.
  const heldValue = (panel, summary) =>
    isServerPanel(panel) || cardsRest(summary) ? heldFigure(summary, panel.title) : null;

  function valueNow(panel, summary, mode, filter = NO_FILTER) {
    if (!summary) return NOT_REPORTED;
    const held = heldValue(panel, summary);
    if (held !== null) return held.text;
    if (panel.now) return panel.now(summary, filter);
    if (typeof mode === "number") return `GPU ${mode} · ${panel.one(cardOf(summary, mode))}`;
    const several = cardsOf(summary).length > 1;
    const text = panel.all(summary, several);
    return several && !text.startsWith(NOT_REPORTED) ? panel.several + text : text;
  }

  const LIMITS = {
    "gpus.mem": {
      of: (gpu) => gpu.memoryTotalBytes,
      all: (summary) => summary.totals?.memoryTotalBytes,
      label: (value) => `Capacity ${bytesText(value)}`,
    },
    "gpus.temp": {
      of: (gpu) => gpu.tempLimitC,
      label: (value) => `Slows down at ${degreesText(value)}`,
    },
    "gpus.power": {
      of: (gpu) => gpu.powerLimitW,
      all: (summary) => summary.totals?.powerLimitW,
      label: (value) => `Limit ${wattsText(value)}`,
    },
    // server: one limit, whatever cards are chosen.
    "host.mem": {
      server: (summary) => summary.host?.memoryTotalBytes,
      label: (value) => `Capacity ${bytesText(value)}`,
    },
  };

  const positive = (value) => (known(value) !== null && value > 0 ? value : null);
  const inSentence = (text) => text[0].toLowerCase() + text.slice(1);

  // The lines worth drawing across a chart: at most one, so that labels never
  // lie over each other. highlighted: the index of the card under the pointer.
  function limitsFor(panel, { summary, mode, highlighted = null }) {
    const rule = LIMITS[panel.series];
    if (!rule || !summary) return [];
    const line = (value, label = rule.label) =>
      positive(value) === null ? [] : [{ value, label: label(value) }];
    if (rule.server) return line(rule.server(summary));
    if (typeof mode === "number") return line(rule.of(cardOf(summary, mode) ?? {}));
    if (mode === "summary" && rule.all) return line(rule.all(summary));
    const limits = cardsOf(summary).map(rule.of).filter((value) => positive(value) !== null);
    const shared = new Set(limits.map((value) => Math.round(value))).size === 1;
    if (shared) return line(limits[0]);
    if (mode === "summary") {
      return limits.length === 0
        ? []
        : line(Math.min(...limits), (value) => `First card ${inSentence(rule.label(value))}`);
    }
    if (highlighted === null) return [];
    return line(rule.of(cardOf(summary, highlighted) ?? {}), (value) => `GPU ${highlighted}: ${inSentence(rule.label(value))}`);
  }

  // The temperature axis starts here, not at zero: no card is that cold.
  const COLDEST_C = 20;
  // The top of an automatic axis with nothing to draw.
  const EMPTY_TOPS = { "gpus.temp": 100, "gpus.power": 100, "gpus.mem": GIB, "host.mem": GIB, "host.load": 1, "engines.out": 10, "host.disk": 1024, "host.net": 1024 };

  // max null: the top follows the values, with room above them and the limit.
  function axisFor(panel, { summary, mode }) {
    if (panel.format === percentText || panel.format === fillText) return { min: 0, max: 100 };
    if (panel.series === "host.mem") return { min: 0, max: positive(summary?.host?.memoryTotalBytes) };
    if (panel.series === "gpus.temp") return { min: COLDEST_C, max: null };
    if (panel.series !== "gpus.mem") return { min: 0, max: null };
    if (mode === "summary") return { min: 0, max: positive(summary?.totals?.memoryTotalBytes) };
    const shown = cardsOf(summary).filter((gpu) => mode === "cards" || gpu.index === mode);
    return { min: 0, max: positive(Math.max(0, ...shown.map((gpu) => known(gpu.memoryTotalBytes) ?? 0))) };
  }

  // The look of a line, by its key.
  function styleOf(key) {
    const card = /^gpu\.(\d+)\./.exec(key);
    if (card) return cardStyle(Number(card[1]));
    return key.startsWith("gpus.") ? SUMMARY_STYLE : SERVER_STYLE;
  }

  // The lines of a panel: key, name, look and card (null: not a card's own).
  // title: the name in full, sample: the pattern for the legend, where the mark
  // does not say it; both only of the engines' lines, of EXTRA_PANELS, of
  // HEALTH_PANELS and of GROUP_PANELS.
  // filter: only the engines' lines are narrowed by it.
  function linesOf(panel, { keys, history, summary, runs, volumes, looks, filter }) {
    if (panel === ENGINE_PANEL) return engineLines({ keys, history, summary, runs, looks, filter });
    if (HEALTH_PANELS.includes(panel)) return extraLines(panel, { keys: keys.filter((key) => !isEmptyLine(history, key)), volumes });
    if (EXTRA_PANELS.includes(panel)) return extraLines(panel, { keys, volumes });
    if (Object.values(GROUP_PANELS).includes(panel)) return groupLines({ keys, history, summary });
    return keys.map((key) => {
      const card = /^gpu\.(\d+)\./.exec(key);
      let label = "Server";
      if (card) label = `GPU ${card[1]}`;
      else if (key.startsWith("gpus.")) label = `All cards, ${panel.together}`;
      return { key, card: card ? Number(card[1]) : null, label, style: styleOf(key) };
    });
  }

  // A line of a panel whose lines each have a colour of their own, from the cards'
  // set and with its dash as a second sign. By its place among all lines the panel
  // can have, so it stays when others come and go.
  function ownLook(panel, key) {
    const { token, dash } = cardStyle(Object.keys(panel.labels).indexOf(key));
    return { style: { ...SERVER_STYLE, token, mark: "", dash }, sample: dashSample(dash) };
  }

  // Lines of the server that no card's look fits: its own colour with the
  // patterns of the set, as an engine's without a holder. More than four take the
  // next colours, so that no two of the volumes look the same.
  function serverLook(place) {
    const patterns = patternsFrom([]);
    const dash = patterns[place % patterns.length];
    const { token } = [SERVER_STYLE, ...CARD_STYLES][Math.floor(place / patterns.length)];
    return { style: { ...SERVER_STYLE, token, mark: "", dash }, sample: dashSample(dash) };
  }

  function extraLines(panel, { keys, volumes }) {
    const mounts = new Map(volumes.map((volume) => [volumeKey(volume), volume.mount]));
    return keys.map((key, place) => {
      const label = panel.labels?.[key] ?? mounts.get(key) ?? key;
      const look = panel.ownColours ? ownLook(panel, key) : serverLook(place);
      return { key, card: null, label, title: panel.titles?.[key] ?? label, ...look };
    });
  }

  // One line per family with something in the range. Its look is that of its place
  // among all that the history has, so it stays when others come and go. The server
  // says what it is called; two of one name have their family's.
  function groupLines({ keys, history, summary }) {
    const labels = new Map(summary?.groups?.recorded.map(({ family, label }) => [family, label]));
    const lines = keys
      .map((key, place) => ({ key, card: null, ...serverLook(place) }))
      .filter(({ key }) => lineOf(history, key)?.avg.some((value) => known(value) !== null))
      .map((line) => {
        const family = line.key.slice(line.key.indexOf(".") + 1, line.key.lastIndexOf("."));
        const members = groupsNow(summary).filter((group) => group.family === family);
        const name = labels.get(family) ?? family;
        const named = members.map(({ label }) => label);
        const more = named.length - MAX_NAMED;
        const title = named.slice(0, MAX_NAMED).join("; ") + (more > 0 ? ` and ${more} more` : "");
        return { ...line, family, name, title: title || name };
      });
    return lines.map(({ family, name, ...line }) => {
      const alone = lines.filter((other) => other.name === name).length === 1;
      return { ...line, label: alone ? name : family };
    });
  }

  // The lines of the cards and of their engines, and those of the counts of reads.
  const isOfCards = (key) => /^(gpus?|engine)\./.test(key);
  const isCount = (key) => key.startsWith("reads.");

  // Whether the newest step of a line, which begins at atMs, is from before the last pause: by
  // what is known of that pause (readUntil), and as long as the summary has no reading since.
  function isFromBefore(key, atMs, { summary, until }) {
    if (isCount(key)) return false;
    if (isOfCards(key)) return atMs <= until.cards || (hasPauseFile(summary) && known(summary.atMs) === null);
    return atMs <= until.server || awaitsSample(summary);
  }

  // index: the step under the cursor, or null for the newest values, which a panel
  // with lineNow takes from the summary and the others from the history. span: the
  // lowest and highest value of that step where it covers several samples.
  // summary, runs: for the names of the engines, and for their looks unless looks has them
  // (modelLooks). volumes: the filesystems the keys are of; detail: what more there is to
  // say of one now.
  // While the summary's pause file holds there is no newest value of a figure of the
  // machine: in a long range the last steps are hours, and the last figure in them would
  // read as if it were of now. Only the counts of reads go on. Where such a file is set, the
  // same holds for the cards and the engines in a pause by the switch alone.
  // readUntil: what readUntil() gives, for a legend that tells of now: after a pause a step that
  // begins before its end is not the newest value either. null: of a time that may be long over.
  // filter: as linesOf takes it, here and in chartInput.
  function legendFor(panel, { keys, history, index = null, summary = null, runs = null, volumes = [], looks, readUntil: until = null, filter = NO_FILTER }) {
    const format = panel.pastFormat ?? panel.format;
    const held = index === null && hostPauses(summary);
    const cardsHeld = held || (index === null && hasPauseFile(summary) && cardsRest(summary));
    return linesOf(panel, { keys, history, summary, runs, volumes, looks, filter }).map((each) => {
      const { key, card, label, style, title = "", sample = "" } = each;
      const line = drawnLine(history, each);
      const unread = isOfCards(key) ? cardsHeld : held && !isCount(key);
      const now = index === null && !unread ? panel.lineNow?.(summary, key) : null;
      const newest = unread ? null : newestOf(line);
      const isOld = newest !== null && until !== null && isFromBefore(key, history.t[newest] * 1000, { summary, until });
      const row = index ?? (isOld ? null : newest);
      const low = format(row === null ? null : line?.min?.[row]);
      const high = format(row === null ? null : line?.max?.[row]);
      return {
        key,
        card,
        mark: style.mark,
        token: style.token,
        label,
        title,
        sample,
        text: now?.text ?? format(row === null ? null : line?.avg[row]),
        detail: now?.detail ?? "",
        span: low === high ? "" : `${panel.number?.(line.min[row]) ?? low} to ${high}`,
      };
    });
  }

  // A tenth of room above the highest reading and the highest limit of the
  // cards shown. lines: those that are drawn (linesOf).
  function automaticTop(panel, { lines, history, summary, mode, top }) {
    const readings = lines.flatMap((each) => {
      const line = drawnLine(history, each);
      return line?.max ?? line?.avg ?? [];
    });
    const limits = cardsOf(summary).flatMap((gpu) => limitsFor(panel, { summary, mode, highlighted: gpu.index }));
    const highest = [...readings, ...limits.map(({ value }) => value)].reduce(
      (most, value) => (known(value) !== null && value > most ? value : most),
      0,
    );
    const { least = null, most = Infinity } = panel.tops ?? {};
    if (highest === 0) return top ?? least;
    return Math.min(most, Math.max(top ?? 0, least ?? 0, Math.round(highest * 110) / 100));
  }

  // What createChart().setData() of web/host-chart.js takes for one panel.
  // top: the top its automatic axis had so far, which only grows; the result
  // holds the next one.
  function chartInput(panel, { keys, history, summary, runs = null, volumes = [], looks, mode, highlighted = null, top = null, filter = NO_FILTER }) {
    const { min: yMin, max } = axisFor(panel, { summary, mode });
    const lines = linesOf(panel, { keys, history, summary, runs, volumes, looks, filter });
    const nextTop = max === null ? automaticTop(panel, { lines, history, summary, mode, top }) : null;
    const yMax = max ?? nextTop ?? panel.emptyTop ?? EMPTY_TOPS[panel.series];
    // Memory is drawn in GiB, so that the axis is labelled at round GiB; bytes
    // per second and what the groups hold in the unit of the top, which all labels
    // then have.
    const flows = panel.format === flowText;
    const amount = flows || panel.format === sizeText ? byteUnit(yMax) : null;
    const unit = amount?.size ?? (panel.format === bytesText ? GIB : 1);
    const scaled = (values) => values?.map((value) => (known(value) === null ? null : value / unit));
    const amountLabel = (value) =>
      value === 0 ? "0" : `${Math.round(value * 100) / 100} ${amount.name}${flows ? "/s" : ""}`;
    const nothing = history.t.map(() => null);
    return {
      t: history.t,
      series: lines.map((each) => {
        const { key, label, style: { token, dash, width } } = each;
        const line = drawnLine(history, each);
        const drawn = { key, label, color: token, dash, width, values: scaled(line?.avg ?? nothing) };
        return line?.min && line?.max ? { ...drawn, min: scaled(line.min), max: scaled(line.max) } : drawn;
      }),
      format: panel.axis ?? (amount ? amountLabel : (value) => panel.format(value * unit)),
      yMin,
      yMax: yMax / unit,
      top: nextTop,
      // The page writes the name of the limit beside the chart (limitsFor):
      // inside, it would lie over the lines near it.
      limits: limitsFor(panel, { summary, mode, highlighted }).map(({ value }) => ({ value: value / unit, label: "" })),
      ...(panel.axisWidth && { axisWidth: panel.axisWidth }),
      syncKey: SYNC_KEY,
      highlight: highlighted === null ? null : cardKey(panel, highlighted),
    };
  }

  // ---------------------------------------------------------------- state

  // The cause of a pause, by the rule of the toolbar's tooltip. paused: as the summary has it.
  const pauseCause = (paused) => resolveFormat().pauseCause(paused);

  // Of a pause that holds. A server from before a pause by the host sends no cause.
  function pausedText({ paused }, nowMs) {
    const cause = pauseCause(paused);
    if (cause === "first-look") return "Looking for the pause file";
    if (cause === "unchecked") return "Paused: the pause file could not be checked";
    if (cause === "both") return "Paused by the host and on this page";
    if (cause !== "host") return "GPU sampling paused";
    const sinceMs = known(paused.fileSinceMs);
    // Without a time of now nobody can tell whether it was another day.
    const since = sinceMs === null ? "" : ` since ${datedClock(sinceMs, { besideMs: known(nowMs) ?? sinceMs, seconds: false })}`;
    return `Paused by the host${since}`;
  }

  // What the reading and the switch say, in the words of the window's header.
  // The states are those of the toolbar's GPU group (describeHostSummary).
  function stateLine(summary, { missedPolls = 0, nowMs = null } = {}) {
    const unanswered = missedPolls >= STALE_AFTER_MISSES;
    if (!summary) {
      const text = unanswered ? "The server does not answer. Trying again." : "Loading";
      return { kind: "loading", text, demo: false };
    }
    // Without cards too the host's pause is what counts: the server is not read either.
    if (summary.provider === "none" && !unanswered && !hostPauses(summary)) {
      return { kind: "none", text: "No cards found on this server", demo: false };
    }
    // The toolbar shows nothing without cards; here the state still counts.
    const { state, note, synthetic } = resolveFormat().describeHostSummary(
      {
        ...summary,
        provider: summary.provider === "none" ? "" : summary.provider,
        // A pause that was asked for is one only when the server says so.
        quietState: summary.quietState ?? (summary.quiet ? "stopping" : "off"),
        gpus: cardsOf(summary).length > 0 ? cardsOf(summary) : [{}],
      },
      { missedPolls: unanswered ? missedPolls : 0 },
    );
    const line = (kind, text) => ({ kind, text, demo: synthetic });
    if (state === "paused") return line("paused", pausedText(summary, nowMs));
    if (state === "pausing") return line("pausing", summary.paused?.file === "present" ? "Pausing for the host" : "Pausing GPU sampling");
    if (state === "failed") {
      return line("cannot-stop", "Cannot stop the reader: it may still be reading the cards");
    }
    if (state === "waiting") return line("waiting", note);
    // The server's clock and the browser's may differ. The server says whether
    // the reading is old; an age that contradicts it is left out.
    const old = 3 * summary.intervalMs;
    const ageMs = known(nowMs) === null || known(summary.atMs) === null ? null : nowMs - summary.atMs;
    if (state === "stale") {
      const aged = !unanswered && !summary.error && ageMs !== null && ageMs > old;
      return line("stale", aged ? `No fresh data for ${duration(ageMs / 1000)}` : note);
    }
    const plausible = ageMs !== null && ageMs >= 0 && ageMs <= old + summary.intervalMs;
    return line("live", plausible ? `Live · ${duration(ageMs / 1000)} ago` : "Live");
  }

  // ---------------------------------------------------------------- tiles

  function shareOf(value, total) {
    if (known(value) === null || positive(total) === null) return null;
    return Math.min(100, Math.max(0, (value / total) * 100));
  }

  // One per card, in the order of their numbers. live: whether the card
  // reports anything at all now.
  function tiles(summary) {
    return cardsOf(summary)
      .map((gpu) => {
        const { mark, token } = cardStyle(gpu.index);
        const slows = positive(gpu.tempLimitC);
        return {
          index: gpu.index,
          label: `GPU ${gpu.index}`,
          name: gpu.name || "",
          mark,
          token,
          busy: { text: percentText(gpu.utilPercent), share: shareOf(gpu.utilPercent, 100) },
          memory: {
            text: memoryPair(gpu.memoryUsedBytes, gpu.memoryTotalBytes),
            share: shareOf(gpu.memoryUsedBytes, gpu.memoryTotalBytes),
          },
          temperature: {
            text: degreesText(gpu.tempC),
            limit: slows === null ? "" : `slows at ${degreesText(slows)}`,
          },
          power: { text: powerPair(gpu.powerW, gpu.powerLimitW) },
          live: [gpu.utilPercent, gpu.memoryUsedBytes, gpu.powerW, gpu.tempC].some((value) => known(value) !== null),
        };
      })
      .sort((a, b) => a.index - b.index);
  }

  // ---------------------------------------------------------------- holders

  // The summary's holders field: absent from a server that does not say, null
  // when it is not known, else { atMs, list }; an empty list means free cards.
  const holdersOf = (holders) => (Array.isArray(holders?.list) ? holders.list : []);
  const cardsHeld = (holder) => (Array.isArray(holder.cards) ? holder.cards : []);

  function namedCard(index) {
    const { mark, token } = cardStyle(index);
    return { index, label: `GPU ${index}`, mark, token };
  }

  function holderName(holder) {
    const unnamed = holder.container ? `Container ${holder.container}` : "Container";
    return holder.engine || holder.program || (holder.kind === "container" ? unnamed : "Process");
  }

  // "example-org/example-model" is "example-model" where there is little room.
  const shortModel = (model) => model?.replace(/\/+$/, "").split("/").pop() || model;

  function holderText(holder, { short = false } = {}) {
    const name = holderName(holder);
    // A container's id says which one; an account beside it would only be cut.
    if (!holder.engine && !holder.program && holder.kind === "container") return name;
    const model = short ? shortModel(holder.model) : holder.model;
    const detail = holder.engine ? model : holder.account;
    return detail ? `${name} · ${detail}` : name;
  }

  // The same in two parts, for the head over the cards of a holder: its model, or what it is
  // without one, and beside it the engine or the account.
  function holderParts(holder) {
    if (holder.engine && holder.model) return { name: shortModel(holder.model), beside: holder.engine };
    // A container's id says which one, as in holderText.
    const alone = holder.engine || (!holder.program && holder.kind === "container");
    return { name: holderName(holder), beside: alone ? "" : holder.account || "" };
  }

  // Whether something runs on the cards now: "running" by a holder or a busy
  // card, "free" only by an answered, empty list, else "unknown" (as after a
  // pause, when nothing is read).
  function cardsNow(summary) {
    const list = summary?.holders?.list;
    const busy = cardsOf(summary).some(({ utilPercent }) => (known(utilPercent) ?? 0) > 0);
    if (busy || (Array.isArray(list) && list.length > 0)) return "running";
    return Array.isArray(list) ? "free" : "unknown";
  }

  // The line in a card's tile, its full text and the words for a screen reader;
  // null when the server does not say. missing: the card is not in the reading,
  // so a list without it does not make it free. memoryUsedBytes, utilPercent:
  // what the card itself reports, or null. The list is read less often than
  // these figures, so a card they show in use is not called free either. unheld:
  // what the server says of this contradiction, once it has lasted (unheldState); powerW: for
  // its title.
  function holderLine(holders, index, { unheld = null, powerW = null, ...own } = {}) {
    if (holders === undefined) return null;
    if (unheld === "now") {
      const draws = known(powerW) === null ? "" : ` and draws ${wattsText(powerW)}`;
      return {
        text: "Busy, no process listed",
        title: `This card reads busy${draws}, but no process is listed on it.`,
        spoken: "reads busy, but no process is listed on it",
      };
    }
    const line = ordinaryLine(holders, index, own);
    if (unheld === null) return line;
    const again = unheld === "past" ? "" : "being checked again";
    return {
      text: `${WARNING_SIGN} ${line.text}`,
      title: [line.title.replace(/\.$/, ""), `This card ${[UNHELD_BEFORE, again].filter(Boolean).join("; ")}.`].filter(Boolean).join(". "),
      spoken: [line.spoken, UNHELD_BEFORE, again].filter(Boolean).join(", "),
    };
  }

  // What was found last of a card that is being checked again, or that nobody reads now.
  const UNHELD_BEFORE = "read busy with no process listed on it";
  // As a character of the text, not as a picture.
  const WARNING_SIGN = "\u26A0\uFE0E";

  function ordinaryLine(holders, index, { missing = false, memoryUsedBytes = null, utilPercent = null }) {
    const own = holdersOf(holders).filter((holder) => cardsHeld(holder).some((held) => held.index === index));
    if (own.length === 0) {
      if (holders === null || missing) {
        return { text: NOT_REPORTED, title: "", spoken: `held by ${NOT_REPORTED}` };
      }
      if ((known(memoryUsedBytes) ?? 0) >= UNEXPLAINED_MEMORY_BYTES || (known(utilPercent) ?? 0) > 0) {
        return {
          text: "No process listed",
          title: "This card is in use, but no process is listed for it.",
          spoken: "in use, but no process is listed",
        };
      }
      return { text: "Free", title: "", spoken: "free" };
    }
    const all = own.map((holder) => holderText(holder)).join("; ");
    if (own.length === 1) return { text: holderText(own[0], { short: true }), title: all, spoken: `held by ${all}` };
    const text = `${own.length} holders`;
    return { text, title: `${text}: ${all}`, spoken: `held by ${all}` };
  }

  // "12 min", "3 h 5 min", "2 d 4 h": the two largest units.
  function runningText(seconds) {
    if (known(seconds) === null) return NOT_REPORTED;
    const minutes = Math.floor(seconds / 60);
    if (minutes < 1) return "under 1 min";
    const hours = Math.floor(minutes / 60);
    const pair = (large, largeUnit, small, smallUnit) =>
      small > 0 ? `${large} ${largeUnit} ${small} ${smallUnit}` : `${large} ${largeUnit}`;
    if (hours < 1) return `${minutes} min`;
    if (hours < 24) return pair(hours, "h", minutes % 60, "min");
    return pair(Math.floor(hours / 24), "d", hours % 24, "h");
  }

  // The name of the service that a holder belongs to, or null. By the first characters of the
  // container's id and never by the cards: two can hold one card.
  const CONTAINER_CHARS = 12;
  function serviceOf({ container }, services) {
    if (!container || container.length < CONTAINER_CHARS) return null;
    const id = container.slice(0, CONTAINER_CHARS);
    return services.find((service) => service.container?.slice(0, CONTAINER_CHARS) === id)?.name ?? null;
  }

  // One per holder, in the order of their first card, so that a row keeps its
  // place whatever the order of the answer. services: those that the host defines, where
  // they are known; a holder that belongs to one has its name behind its own.
  function holderRows(holders, services = null) {
    return holdersOf(holders)
      .map((holder) => {
        const held = cardsHeld(holder);
        const sizes = held.map(({ memoryUsedBytes }) => known(memoryUsedBytes));
        const complete = sizes.length > 0 && !sizes.includes(null);
        const noContainer = holder.kind === "container" ? NOT_REPORTED : "–";
        // Both times are the server's: the browser's clock may differ.
        const startedAtS = known(holder.startedAtS);
        const service = serviceOf(holder, services ?? []);
        return {
          id: holder.id,
          who: service === null ? holderName(holder) : `${holderName(holder)} · service ${service}`,
          model: holder.model || NOT_REPORTED,
          cards: held.map(({ index, memoryUsedBytes }) => ({ ...namedCard(index), memory: bytesText(memoryUsedBytes) })),
          // A sum without one of its cards would be too small.
          memory: bytesText(complete ? sizes.reduce((sum, size) => sum + size, 0) : null),
          account: holder.account || NOT_REPORTED,
          own: Boolean(holder.own && holder.account),
          container: holder.container || noContainer,
          running: runningText(startedAtS === null ? null : holders.atMs / 1000 - startedAtS),
          settings: (holder.settings || []).map(({ name, value }) => ({ name, value })),
        };
      })
      .sort((a, b) => (a.cards[0]?.index ?? Infinity) - (b.cards[0]?.index ?? Infinity) || (a.id < b.id ? -1 : 1));
  }

  // ---------------------------------------------------------------- groups

  // The summary's groups field: absent from an older server, null when it is
  // switched off or not known.
  const groupsNow = (summary) => (Array.isArray(summary?.groups?.list) ? summary.groups.list : []);

  // Those that use most first; what is not known comes last.
  function groupsBy(amountOf, summary) {
    const amount = (group) => known(amountOf(group)) ?? -1;
    return [...groupsNow(summary)].sort((a, b) => amount(b) - amount(a));
  }

  // The engine and model in a container, in the words of the holders' part, or null:
  // it holds no card, its engine is not known, or nothing is known of the holders.
  function runsIn({ kind, label }, summary) {
    if (kind !== "container") return null;
    const holder = holdersOf(summary.holders).find(({ container }) => container === label);
    return holder?.engine ? { text: holderText(holder, { short: true }), title: holderText(holder) } : null;
  }

  // The rows of the table, by the panel that is chosen; share: of what the server has
  // of that, for the bar. The others and the rest are no groups: what there is not to
  // say of them is a dash.
  function groupRows(summary, choice) {
    const groups = summary?.groups;
    if (!groups) return [];
    const { amountOf, total } = GROUP_PANELS[choice];
    const row = ({ id, who, figures, ...cells }) => ({
      id,
      who,
      kind: "",
      runs: null,
      busy: processorsText(figures.processorsBusy),
      memory: sizeText(figures.memoryBytes),
      tasks: "–",
      share: shareOf(amountOf(figures), total(summary)),
      ...cells,
    });
    const rows = groupsBy(amountOf, summary).map((group) => {
      const { id, label, kind, tasks } = group;
      return row({ id, who: label, figures: group, kind, runs: runsIn(group, summary), tasks: countText(tasks) });
    });
    if (groups.more) {
      const { count } = groups.more;
      rows.push(row({ id: "others", who: `${count} ${count === 1 ? "other" : "others"}`, figures: groups.more }));
    }
    if (choice === "processors") {
      const figures = { processorsBusy: groups.restProcessorsBusy };
      rows.push(row({ id: "rest", who: "Kernel and the rest", figures, memory: "–" }));
    }
    return rows;
  }

  function groupsSentence(summary) {
    const { processors, truncated, restProcessorsBusy } = summary.groups;
    // The rest is not known when a folder has more entries than are looked at.
    const others = known(restProcessorsBusy) === null ? "the sums cover only the groups that were read" : "the others are in the rest";
    return (
      "From the system's own accounting of its control groups: programs that start and end within seconds are counted too, " +
      `1.0 is one processor fully busy (this server has ${countText(processors)}), ` +
      "and a line is drawn only while a group uses enough to be recorded." +
      (truncated ? ` There are more groups than are read: ${others}.` : "")
    );
  }

  // ---------------------------------------------------------------- health

  // The summary's health field: absent from an older server, null when it is
  // switched off, not read yet or too old.

  const howMany = (count, one) => `${countText(count)} ${count === 1 ? one : `${one}s`}`;
  // Rounded down from the share itself, so only what is done reads 100 %. The last
  // digits of the product are noise: 0.29 * 100 is a little less than 29.
  const doneText = (share) => `${share >= 1 ? 100 : Math.min(99, Math.floor(share * 100 + 1e-9))} %`;

  // What an array does, by the system's name for it; idle is nothing.
  const ARRAY_ACTIONS = {
    check: "being checked",
    repair: "being repaired",
    resync: "being synchronised",
    recover: "rebuilding",
    reshape: "being reshaped",
  };

  // Levels without redundancy: such an array can miss no device, so it has no count
  // of those that are missing.
  const LEVELS_WITHOUT_REDUNDANCY = ["raid0", "linear"];

  function arrayDevices({ level, devices, missing }) {
    const all = known(devices);
    const gone = known(missing);
    if (all === null && gone === null) return "devices n/a";
    if (gone === null && LEVELS_WITHOUT_REDUNDANCY.includes(level)) return howMany(all, "device");
    if (gone === null) return `n/a of ${howMany(all, "device")}`;
    if (gone === 0) return all === null ? "no device missing" : `${countText(all)} of ${howMany(all, "device")}`;
    return all === null ? `${howMany(gone, "device")} missing` : `${countText(gone)} of ${howMany(all, "device")} missing`;
  }

  // In order is said only of an array that is known to run with all its devices; one
  // that runs and has no count of missing devices is running. Only where it is not
  // known whether it runs, its state is not known.
  function arrayState({ missing, running, action, progress }) {
    if (running === false) return "not running";
    if (action && action !== "idle") {
      const what = ARRAY_ACTIONS[action] ?? action;
      return known(progress) === null ? what : `${what}, ${doneText(progress)}`;
    }
    if (known(missing) > 0) return "";
    if (running !== true) return "state n/a";
    return missing === 0 ? "in order" : "running";
  }

  function arrayFact(array) {
    const { name, level, missing, running } = array;
    const parts = [level?.replace(/^raid(?=\d)/, "RAID "), arrayDevices(array), arrayState(array)];
    return { key: `array ${name}`, text: `${name}: ${parts.filter(Boolean).join(", ")}`, look: known(missing) > 0 || running === false };
  }

  function memoryErrorsText({ corrected, uncorrected }) {
    if (corrected === 0 && uncorrected === 0) return "No memory errors since the server started";
    if (known(corrected) === null && known(uncorrected) === null) return "Memory errors: n/a";
    return `Memory errors: ${countText(corrected)} corrected, ${countText(uncorrected)} uncorrected since the server started`;
  }

  // One sentence each; look: whether it is something to look at. A server without
  // such arrays has nothing to say of them.
  function healthFacts(summary) {
    const health = summary?.health;
    if (!health) return [];
    const { arrays, memoryErrors, incomplete } = health;
    const facts = arrays ? arrays.map(arrayFact) : [{ key: "arrays", text: "Software arrays: n/a", look: false }];
    const errors = memoryErrors ?? { corrected: null, uncorrected: null };
    facts.push({ key: "memory-errors", text: memoryErrorsText(errors), look: known(errors.uncorrected) > 0 });
    if (incomplete) facts.push({ key: "incomplete", text: "Not everything could be read.", look: false });
    return facts;
  }

  // This close to its limit a sensor is marked; the server calls it a concern then. By
  // the figures of the summary, and their distance to a hundredth of a degree, as the
  // server rounds it: the bare difference of two decimals can be a hair off.
  const CLOSE_C = 5;
  const isClose = ({ celsius, limitC }) =>
    known(celsius) !== null && known(limitC) !== null && Math.round((limitC - celsius) * 100) / 100 <= CLOSE_C;

  function roomText(sensor) {
    const { celsius, limitC } = sensor;
    if (known(celsius) === null || known(limitC) === null) return NOT_REPORTED;
    if (celsius >= limitC) return "reached";
    const left = `${Math.ceil(Math.round((limitC - celsius) * 100) / 100)} °C left`;
    return isClose(sensor) ? `close, ${left}` : left;
  }

  // The table of temperatures, in the server's order.
  function sensorRows(summary) {
    return sensorsNow(summary).map((sensor) => ({
      id: sensor.id,
      name: sensor.name,
      now: degreesText(sensor.celsius),
      limit: degreesText(sensor.limitC),
      room: roomText(sensor),
      near: isClose(sensor),
    }));
  }

  // ---------------------------------------------------------------- engines

  // The summary's engines field, by holder and port: absent from a server that
  // knows nothing of it, null when engines are not read and when the holders
  // are not known.
  const enginesOf = (engines) => (Array.isArray(engines) ? engines : []);
  const ENGINE_KEY = /^engine\.(\d+)\./;
  const HIGHEST_PORT = 65_535;
  // As many ports as fill one history request together with the power of all cards.
  const MAX_PORTS = KEYS_PER_REQUEST - 1;
  // The engines of one port, or the groups of one line, that a title names.
  const MAX_NAMED = 5;
  const ENGINE_UNKNOWN_TEXT = "The engine's figures are not known right now.";
  const ENGINE_TITLE =
    "The engine's own figures. Tokens per second and the time to first token are means since the read before. " +
    "The time to first token counts only requests that got one: while requests wait it looks better than it is.";

  // Whether this server reads engines. before: what was known until now, which
  // stays while a summary without a list of holders cannot say it.
  function readsEngines({ engines, holders }, before = false) {
    return Array.isArray(engines) || (before && engines === null && holders === null);
  }

  // The port on the server behind which the engine of a holder or a run is; null
  // when it is not known. Its port setting may be one of a container's own network.
  function portOf({ enginePort }) {
    return Number.isInteger(enginePort) && enginePort >= 1 && enginePort <= HIGHEST_PORT ? enginePort : null;
  }

  // The ports to ask the history for: the engines' of now and those of the
  // range's runs, the newest first when there are too many.
  function enginePorts(summary, answer) {
    const now = enginesOf(summary?.engines).map(({ port }) => port);
    const before = runsOf(answer).map(portOf).reverse();
    const ports = [...new Set([...now, ...before])].filter((port) => port !== null);
    return ports.slice(0, MAX_PORTS).sort((a, b) => a - b);
  }

  // Who is on a port now: the holder whose page was read there, else one whose
  // engine is behind it.
  function holderOnPort(summary, port) {
    const list = holdersOf(summary?.holders);
    const read = enginesOf(summary?.engines).find((figures) => figures.port === port);
    return list.find(({ id }) => id === read?.holderId) ?? list.find((holder) => portOf(holder) === port) ?? null;
  }

  // Who was on a port in the range of the runs, and is on it now: each engine and
  // model once, the newest first. now: holderOnPort.
  function enginesOnPort(answer, port, now) {
    const runs = runsOf(answer)
      .filter((run) => portOf(run) === port)
      .sort((a, b) => (known(b.endedAtS) ?? Infinity) - (known(a.endedAtS) ?? Infinity) || b.firstSeenS - a.firstSeenS);
    const seen = new Map();
    for (const holder of now ? [now, ...runs] : runs) {
      const full = holderText(holder);
      if (!seen.has(full)) seen.set(full, holderText(holder, { short: true }));
    }
    return { short: [...seen.values()], full: [...seen.keys()] };
  }

  // The patterns of the set, from a line's own on.
  function patternsFrom(dash) {
    const set = [[], LONG_DASH, SHORT_DASH, DASH_DOT];
    const own = set.indexOf(dash);
    return own > 0 ? [...set.slice(own), ...set.slice(0, own)] : set;
  }

  // A pattern as a CSS background, in the lengths it has in the chart.
  function dashSample(dash) {
    if (dash.length === 0) return "currentColor";
    let at = 0;
    const stops = dash.map((length, place) => {
      const from = at;
      at += length;
      return `${place % 2 === 0 ? "currentColor" : "transparent"} ${from}px ${at}px`;
    });
    return `repeating-linear-gradient(90deg, ${stops.join(", ")})`;
  }

  // The look of every engine and model of the runs, by its full name (holderText), in the
  // order in which each first began, and behind them of those on the cards that no run has
  // yet. By it a model has one colour in the chart, on the lanes, in the table and over the
  // cards, whichever cards it was on.
  function modelLooks(answer, summary) {
    const beginning = ({ startedAtS }) => known(startedAtS) ?? Infinity;
    const holders = [...holdersOf(summary?.holders)].sort((a, b) => beginning(a) - beginning(b) || (a.id < b.id ? -1 : 1));
    const names = new Set([...byBeginning(runsOf(answer)), ...holders].map((who) => holderText(who)));
    return new Map([...names].map((full, place) => [full, modelLook(place)]));
  }

  // One line per port that has something in the history, named after who was on the port in
  // the range and in the colour of that engine and model (looks: modelLooks). Where several
  // engines followed each other on a port, each has a line of its own with its own steps
  // (of: the key in the history, only: those steps). A line of which nobody knows whose it
  // is looks like the server's own.
  // With a filter it goes by the steps on every port: of each line only what an engine of the
  // chosen model and card wrote is left, in the look and with the name that the line has without
  // it. A chosen time can be before anything that is known of a port: a line has the name of who
  // is there now only where that one was there then.
  function engineLines({ keys, history, summary, runs, looks = modelLooks(runs, summary), filter = NO_FILTER }) {
    const narrowed = isFiltered(filter);
    const lines = portLines({ keys, history, summary, runs, looks }).flatMap((line) => {
      const port = Number(ENGINE_KEY.exec(line.key)[1]);
      const holder = holderOnPort(summary, port);
      if (!narrowed && enginesOnPort(runs, port, holder).full.length < 2) return [line];
      const parts = enginesInTime(lineOf(history, line.key), history, runs, port, holder, filter);
      if (parts.length === 0) return [line];
      return parts.map(({ full, name, only }) => ({
        key: `${line.key} ${full ?? ""}`,
        of: line.key,
        only,
        full,
        card: null,
        port: `port ${port}`,
        label: name ?? `port ${port}`,
        title: full ?? "Which engine this was is not known.",
        style: styleOfModel(looks, full),
      }));
    });
    const named = withPatterns(lines).map((line) => {
      const alone = line.full === null || lines.every((other) => other.key === line.key || other.label !== line.label);
      return { ...line, label: alone ? line.label : `${line.label}, ${line.port ?? `port ${ENGINE_KEY.exec(line.key)[1]}`}` };
    });
    return narrowed ? named.filter(({ only }) => only.some(Boolean)) : named;
  }

  const styleOfModel = (looks, full) => looks.get(full)?.style ?? { ...SERVER_STYLE, mark: "" };

  // Of lines that would look the same, as those of one model on two ports, each has a
  // pattern of its own; the first keeps that of its look.
  function withPatterns(lines) {
    const used = new Map();
    return lines.map((line) => {
      const { token, dash: own } = line.style;
      const before = used.get(token) ?? [];
      const patterns = patternsFrom(own);
      const dash = patterns.find((pattern) => !before.includes(pattern.join())) ?? patterns[before.length % patterns.length];
      used.set(token, [...before, dash.join()]);
      return { ...line, style: { ...line.style, dash }, sample: dashSample(dash) };
    });
  }

  // port and name are only for the label.
  function portLines({ keys, history, summary, runs, looks }) {
    const lines = keys
      .filter((key) => lineOf(history, key)?.avg.some((value) => known(value) !== null))
      .map((key) => {
        const port = Number(ENGINE_KEY.exec(key)[1]);
        const { short, full } = enginesOnPort(runs, port, holderOnPort(summary, port));
        const more = full.length - MAX_NAMED;
        // An answer that was cut may lack older ones.
        const count = `${full.length}${runs?.truncated ? "+" : ""} engines`;
        return {
          key,
          card: null,
          port: `port ${port}`,
          name: short.length > 1 ? `port ${port} · ${count}` : (short[0] ?? null),
          title: full.slice(0, MAX_NAMED).join("; ") + (more > 0 ? ` and ${more} more` : ""),
          style: styleOfModel(looks, full.length === 1 ? full[0] : null),
        };
      });
    return lines.map(({ port, name, ...line }) => {
      const alone = lines.filter((other) => other.name === name).length === 1;
      const named = alone ? name : `${name}, ${port}`;
      return { ...line, label: name === null ? port : named };
    });
  }

  // Which engine wrote what on a port that several had in the range: one entry per engine
  // and model with something in the history, in the order of their first step, and one
  // without a name for the steps in which nobody is known on the port. only: which steps
  // are its own, and with a filter also of the chosen model and card. Empty when none of them has
  // a step here; with a filter there is an entry for every step.
  const NEAR_RUN_S = 60;
  function enginesInTime(line, { t, stepS }, answer, port, holder, filter) {
    const spans = runsOf(answer)
      .filter((run) => portOf(run) === port)
      .map((run) => {
        // Another holder is on the port by now: this one is gone, only its end is not told yet.
        const left = known(run.endedAtS) === null && holder !== null && holder.id !== run.id;
        return { who: run, fromS: run.firstSeenS, toS: left ? run.lastSeenS : (known(run.endedAtS) ?? Infinity) };
      });
    if (holder !== null && !spans.some(({ who, toS }) => who.id === holder.id && toS === Infinity)) {
      // In a time that is chosen it was there only from its own start on.
      const leastS = filter.time === null ? -Infinity : (known(holder.startedAtS) ?? Infinity);
      spans.push({ who: holder, fromS: Math.max(leastS, ...spans.map(({ toS }) => toS)), toS: Infinity });
    }
    // The one with most of the step, else the nearest: a page is read a little after the list.
    const near = Math.max(stepS, NEAR_RUN_S);
    const ownerAt = (atS) => {
      const shares = spans
        .map(({ who, fromS, toS }) => ({ who, fromS, share: Math.min(toS, atS + stepS) - Math.max(fromS, atS) }))
        .filter(({ share }) => share > -near)
        .sort((a, b) => b.share - a.share || b.fromS - a.fromS);
      return shares[0]?.who ?? null;
    };
    const narrows = filter.model !== null || filter.card !== null;
    const parts = new Map();
    line.avg.forEach((value, step) => {
      if (known(value) === null) return;
      const who = ownerAt(t[step]);
      const full = who === null ? null : holderText(who);
      if (!parts.has(full)) parts.set(full, { full, short: who && holderText(who, { short: true }), only: t.map(() => false) });
      parts.get(full).only[step] = !narrows || fits(who, filter);
    });
    const found = [...parts.values()];
    if (!isFiltered(filter) && found.every(({ full }) => full === null)) return [];
    // The same short name from two places is still two models.
    return found.map((part) => ({ ...part, name: found.some((other) => other !== part && other.short === part.short) ? part.full : part.short }));
  }

  // The look of the model that began as this one of all. After as many as there are colours
  // they begin again, with other patterns.
  function modelLook(place) {
    const { token, dash: own } = cardStyle(place);
    const patterns = patternsFrom(own);
    const dash = patterns[Math.floor(place / CARD_STYLES.length) % patterns.length];
    return { style: { ...SERVER_STYLE, token, mark: "", dash }, sample: dashSample(dash) };
  }

  // The runs of the range whose engine was read, the newest first: which model it was, on
  // which cards, from when to when, and how fast it wrote. place: where it lies in the
  // range, in percent. look: that of its line in the panel above, or without one that of its
  // engine and model. mean is over the whole run, highest that of the steps in the range.
  // more: how many there are besides. With a filter only those that pass it, placed in the chosen
  // time; nothing: whether it is the filter that leaves none. knownFrom: knownFromText().
  const MAX_ENGINE_RUNS = 12;
  function engineRuns(answer, { keys, history, summary, looks = modelLooks(answer, summary), filter = NO_FILTER, ...whole }) {
    const range = toldRange(whole, filter);
    const lines = history ? engineLines({ keys, history, summary, runs: answer, looks, filter }) : [];
    const read = runsOf(answer).filter((run) => portOf(run) !== null);
    const found = read.flatMap((run) => {
      if (!fits(run, filter)) return [];
      const port = portOf(run);
      const times = runTimes(run, answer, range);
      const open = known(run.endedAtS) === null;
      const place = placeOfRun(run, times.toS, range, filter);
      return place ? [{ run, port, times, open, place }] : [];
    });
    found.sort((a, b) => b.open - a.open || b.times.toS - a.times.toS || b.run.firstSeenS - a.run.firstSeenS || (a.run.id < b.run.id ? -1 : 1));
    const rows = found.slice(0, MAX_ENGINE_RUNS).map(({ run, port, times, place }) => {
      const key = `engine.${port}.out`;
      const full = holderText(run);
      const own = lines.filter(({ key: name, of = name }) => of === key);
      const line = own.find((each) => each.full === full) ?? own.find((each) => each.full === undefined);
      const { style, sample } = line ?? looks.get(full);
      const drawn = drawnLine(history, line ?? { key });
      const steps = (drawn?.max ?? drawn?.avg ?? []).filter((value, step) => known(value) !== null && history.t[step] + history.stepS > run.firstSeenS && history.t[step] <= times.toS);
      return {
        key: runKey(run),
        line: line?.key ?? null,
        look: { token: style.token, sample },
        who: holderText(run, { short: true }),
        cards: shortCards(run.cards),
        place,
        state: times.state,
        before: run.firstSeenS < range.fromS,
        from: times.began,
        to: { running: "still running", ended: times.ended }[times.state] ?? `after ${times.ended}`,
        length: times.length,
        mean: FORMATS.tokens(run.usage?.tokensOutPerS),
        highest: FORMATS.tokens(steps.length === 0 ? null : steps.reduce((most, value) => Math.max(most, value))),
        text: runText(run, answer, range, { full: true }),
      };
    });
    const knownFrom = read.length > 0 ? knownFromText(answer, { ...range, time: filter.time }, "Runs") : "";
    return { rows, more: found.length - rows.length, cut: Boolean(answer?.truncated), nothing: isFiltered(filter) && rows.length === 0 && read.length > 0 && knownFrom === "", knownFrom };
  }

  // "GPU 0 to 3", "GPU 0, 2": the cards of a run where there is little room.
  function shortCards(indexes) {
    const sorted = [...indexes].sort((a, b) => a - b);
    if (sorted.length === 0) return NOT_REPORTED;
    const inRow = sorted.length > 2 && sorted.at(-1) - sorted[0] === sorted.length - 1;
    return `GPU ${inRow ? `${sorted[0]} to ${sorted.at(-1)}` : sorted.join(", ")}`;
  }

  // What an engine says about itself, under its holder's row; null without a
  // line. title: how to read it.
  function engineLine(engines, holderId) {
    const figures = enginesOf(engines).find((entry) => entry.holderId === holderId);
    if (!figures) return null;
    const { requestsRunning, requestsWaiting, tokensOutPerS, tokensInPerS, firstTokenS, cachePercent } = figures;
    const said = (value, text) => (known(value) === null ? [] : [text]);
    // Always both: without the queue the time to first token misleads.
    const requests = [`${FORMATS.requests(requestsRunning)} running`, `${FORMATS.requests(requestsWaiting)} waiting`];
    const parts = [
      ...(known(requestsRunning) === null && known(requestsWaiting) === null ? [] : requests),
      ...said(tokensOutPerS, `${FORMATS.tokens(tokensOutPerS)} out`),
      ...said(tokensInPerS, `${FORMATS.tokens(tokensInPerS)} in`),
      ...said(firstTokenS, `first token ${FORMATS.seconds(firstTokenS)}`),
      ...said(cachePercent, `cache ${FORMATS.percent(cachePercent)}`),
    ];
    if (parts.length === 0) return { text: ENGINE_UNKNOWN_TEXT, title: "" };
    return { text: parts.join(" · "), title: ENGINE_TITLE };
  }

  // The same in parts, for the head over the cards of a holder; null without a line. A part
  // is "" where there is nothing to say of it, and note says that nothing is known.
  function engineParts(engines, holderId) {
    const figures = enginesOf(engines).find((entry) => entry.holderId === holderId);
    if (!figures) return null;
    const { requestsRunning, requestsWaiting, tokensOutPerS, firstTokenS } = figures;
    const nothing = [requestsRunning, requestsWaiting, tokensOutPerS, firstTokenS].every((value) => known(value) === null);
    if (nothing) return { tokens: "", queue: "", firstToken: "", note: ENGINE_UNKNOWN_TEXT, title: "" };
    return {
      tokens: known(tokensOutPerS) === null ? `${NOT_REPORTED} tokens/s` : FORMATS.tokens(tokensOutPerS),
      queue: `${FORMATS.requests(requestsRunning)} running, ${FORMATS.requests(requestsWaiting)} waiting`,
      firstToken: known(firstTokenS) === null ? "" : `first token ${FORMATS.seconds(firstTokenS)}`,
      note: "",
      title: ENGINE_TITLE,
    };
  }

  // ---------------------------------------------------------------- runs

  // HostRuns, the answer of /api/host/runs: a run is a holder from the first
  // list the monitor saw it in to the last. All times are the server's.
  const runsOf = (answer) => (Array.isArray(answer?.runs) ? answer.runs : []);
  // The runs known from their harness's record alone (HostRecordedRun): none that the monitor
  // recorded belongs to it, so nothing of their cards, engine or model is known. Its id is the
  // key. A server from before them sends no such field.
  const recordedOf = (answer) => (Array.isArray(answer?.recorded) ? answer.recorded : []);
  const byBeginning = (runs) => [...runs].sort((a, b) => a.firstSeenS - b.firstSeenS || (a.id < b.id ? -1 : 1));
  // The holder's id alone may come back after a stretch nobody saw.
  const runKey = ({ id, firstSeenS }) => `${id}@${firstSeenS}`;
  // A start this little before the first sight is the time until the next list
  // was read.
  const FIRST_SIGHT_S = 60;
  const CUT_TEXT = "Not every run of this range is shown: choose a shorter range.";
  const RECORDED_CUT_TEXT = "Not every run known from its record only is shown: choose a shorter range.";
  const recordedNote = (answer) => (answer?.recordedTruncated ? RECORDED_CUT_TEXT : "");

  function shareOfRange(atS, { fromS, toS }) {
    const share = ((atS - fromS) / (toS - fromS)) * 100;
    return Math.round(Math.min(100, Math.max(0, share)) * 1000) / 1000;
  }

  // Where a stretch lies in the range, or null when it lies outside.
  function placeInRange(fromS, toS, range) {
    if (toS < range.fromS || fromS > range.toS || (toS === range.fromS && fromS < toS)) return null;
    const left = shareOfRange(fromS, range);
    return { left, width: Math.round((shareOfRange(toS, range) - left) * 1000) / 1000 };
  }

  // Where a run lies in the range, or in the chosen time; null: outside. An open run is there now,
  // whatever the clock says of its beginning.
  function placeOfRun(run, toS, range, { time }) {
    if (time !== null) return placeInRange(run.firstSeenS, toS, time);
    if (known(run.endedAtS) === null && run.firstSeenS > range.toS) return { left: 100, width: 0 };
    return placeInRange(run.firstSeenS, toS, range);
  }

  // A clock time; with the day in longer ranges, as under the charts' cursor,
  // and wherever it is not the day the range ends on.
  function whenText(atS, { toS, rangeS }) {
    const day = new Date(atS * 1000);
    const lastDay = new Date(toS * 1000).toDateString() === day.toDateString();
    if (lastDay && rangeS <= 43_200) return clockText(atS * 1000, { seconds: rangeS <= RAW_KEEP_S });
    return `${day.getDate()} ${MONTHS[day.getMonth()]}, ${clockText(atS * 1000, { seconds: false })}`;
  }

  // The stretches in which nobody read who holds the cards. One that lasts
  // until the answer goes on until the end of the band. range.old: the page
  // has waited too long for the next answer, so nothing is known since this one.
  function unreadStretches(answer, range) {
    const stretches = (answer.unknown || []).map(({ fromS, toS }) => ({
      fromS,
      toS: toS >= answer.toS ? range.toS : toS,
    }));
    const covered = stretches.some(({ toS }) => toS === range.toS);
    if (!covered && range.old && range.toS > answer.toS) stretches.push({ fromS: answer.toS, toS: range.toS });
    return stretches;
  }

  // How a run ended, and until when it is known to have held its cards:
  //   "running": still held; "ended": found gone; "unseen": gone while nothing
  //   was read; "unread": nothing is read now, so nobody knows.
  // An end never lies before the beginning, also after the server's clock was
  // set back.
  function endOfRun(run, answer, range) {
    if (known(run.endedAtS) !== null) {
      return run.endedUnseen ? { state: "unseen", toS: run.lastSeenS } : { state: "ended", toS: run.endedAtS };
    }
    const unread = unreadStretches(answer, range).find(({ toS }) => toS === range.toS);
    if (unread) return { state: "unread", toS: Math.max(run.lastSeenS, unread.fromS, run.firstSeenS) };
    return { state: "running", toS: Math.max(range.toS, run.firstSeenS) };
  }

  // From when on a run's length counts. It began when its holder says so, if that
  // is before the monitor first saw it: the table of holders counts from there too.
  // One that began while the holders were not read counts from the first sight: its
  // container may be days older than the moment it took a card.
  function countedFromS({ startedAtS, firstSeenS, beganUnseen }) {
    return beganUnseen ? firstSeenS : Math.min(known(startedAtS) ?? firstSeenS, firstSeenS);
  }

  // What the band's text and the table say of a run's times.
  function runTimes(run, answer, range) {
    const { state, toS } = endOfRun(run, answer, range);
    const beganS = countedFromS(run);
    // The end nobody saw came some time after the last sight, and a beginning nobody
    // saw some time before the first.
    const endUnseen = state === "unseen" || state === "unread";
    const least = endUnseen || Boolean(run.beganUnseen);
    // Of a run that began after the end of the range no length is known.
    const ahead = known(run.endedAtS) === null && beganS > range.toS;
    const seconds = (endUnseen ? run.lastSeenS : toS) - beganS;
    let length = ahead ? NOT_REPORTED : runningText(seconds);
    if (least && !ahead) length = seconds > 0 ? `at least ${seconds < 60 ? duration(seconds) : length}` : NOT_REPORTED;
    return {
      state,
      toS,
      length,
      began: `${run.beganUnseen ? "before " : ""}${whenText(beganS, range)}`,
      firstSeen: run.firstSeenS - beganS > FIRST_SIGHT_S ? whenText(run.firstSeenS, range) : "",
      ended: whenText(endUnseen ? run.lastSeenS : toS, range),
    };
  }

  // Since when a holder is there and for how long: by its run that goes on (run, or null; answer
  // and range are the runs'), else by its own start. "" where that is not known. atMs: when
  // the holders were read.
  function heldTimes({ startedAtS }, { run, answer, range, atMs }) {
    if (run) {
      const { began, length } = runTimes(run, answer, range);
      return { since: began, lasted: length };
    }
    if (known(startedAtS) === null || known(atMs) === null) return { since: "", lasted: "" };
    const nowS = atMs / 1000;
    return { since: whenText(startedAtS, { toS: nowS, rangeS: range.rangeS }), lasted: runningText(nowS - startedAtS) };
  }

  // What the cards of a run did meanwhile (HostRunUsage), in words. usage: null
  // when that is not known; a server from before these figures sends no field.
  const tellsUsage = (answer) => runsOf(answer).some(({ usage }) => usage !== undefined);
  // With less than this share of a run covered, its energy is only a part.
  const COVERED_SHARE = 0.9;

  // "9 of 13 min": how much of a run the figures are for; empty when it is
  // (nearly) all of it.
  function coveredText({ coveredS, lengthS }) {
    if (known(coveredS) === null || known(lengthS) === null || coveredS >= COVERED_SHARE * lengthS) return "";
    return partText({ coveredS, lengthS });
  }

  function partText({ coveredS, lengthS }) {
    const whole = lengthS < 300 ? `${Math.round(lengthS)} s` : runningText(lengthS);
    if (coveredS <= 0) return `none of ${whole}`;
    if (lengthS < 300) return `${Math.round(coveredS)} of ${whole}`;
    const inMinutes = coveredS >= 60 && lengthS < 3600;
    return `${inMinutes ? Math.floor(coveredS / 60) : runningText(coveredS)} of ${whole}`;
  }

  // The server counts from the monitor's first sight. A run that began earlier
  // (runTimes counts from there) has that time without figures as well.
  function usageOf(run) {
    const missedS = run.firstSeenS - countedFromS(run);
    if (!run.usage || missedS <= FIRST_SIGHT_S) return run.usage;
    return { ...run.usage, lengthS: run.usage.lengthS + missedS };
  }

  function usageFigures(run) {
    const usage = run ? usageOf(run) : null;
    const covered = coveredText(usage ?? {});
    // Of a run whose beginning or end nobody saw the figures are only of the time between.
    const partly = covered !== "" || Boolean(run?.endedUnseen || run?.beganUnseen);
    const energy = energyText(usage?.energyWh);
    return {
      busy: percentText(usage?.utilPercent),
      energy: partly && energy !== NOT_REPORTED ? `at least ${energy}` : energy,
      power: wattsText(usage?.powerW),
      hottest: degreesText(usage?.hottestC),
      covered,
      tokens: rateNumber(usage?.tokensOutPerS),
      wrote: wroteText(run, { partOfEnergy: partly }),
    };
  }

  const tellsTokens = (answer) =>
    runsOf(answer).some(({ usage }) => known(usage?.tokensOutPerS) !== null || known(usage?.tokensOut) !== null);

  // What the engine of a run wrote, by its own count; empty when that is not
  // known. tokensOutMore: it may have written more, says the server.
  // partOfEnergy: the energy of its cards is not all there.
  function wroteText(run, { partOfEnergy }) {
    const tokens = known(run?.usage?.tokensOut);
    if (tokens === null) return "";
    const { tokensOutPerS, tokensOutMore, energyWh } = run.usage;
    const parts = [`${tokensOutMore ? "at least " : ""}${amountText(tokens)} tokens`];
    if (known(tokensOutPerS) !== null) parts.push(`${rateText(tokensOutPerS)} on average`);
    // A part of one over the whole of the other would say nothing.
    if (!tokensOutMore && !partOfEnergy && positive(energyWh) !== null) {
      parts.push(`${amountText(tokens / energyWh)} tokens per Wh`);
    }
    return parts.join(", ");
  }

  // "Its cards", because a card that was shared did not work for this run alone.
  // full: with the figures that have no column.
  function usageText(run, { full = false, subject = "Its cards" } = {}) {
    if (!run?.usage) return full && run?.usage === null ? `${subject}: ${NOT_REPORTED}.` : "";
    const { busy, energy, power, hottest, covered } = usageFigures(run);
    const parts = [
      `busy ${busy}${busy === NOT_REPORTED ? "" : " on average"}`,
      energy === NOT_REPORTED ? `energy ${energy}` : energy,
    ];
    if (full) parts.push(`average power ${power}`, `hottest ${hottest}`);
    return `${subject}: ${parts.join(", ")}.${full && covered ? ` Figures for ${covered}.` : ""}`;
  }

  // What the holders' cards did since their runs began, by the holder's id; null
  // when there is no figure for any of them. The id may belong to an earlier
  // run: told(id) says whether the answer can know this holder. The starts are
  // not compared: a holder's moves when its oldest process ends, its run's stays.
  function holderUsage(holders, answer, told = () => true) {
    const going = new Map(
      runsOf(answer)
        .filter(({ id, endedAtS, usage }) => known(endedAtS) === null && usage && told(id))
        .map((run) => [run.id, run]),
    );
    const list = holdersOf(holders);
    if (!list.some(({ id }) => going.has(id))) return null;
    return new Map(
      list.map(({ id }) => {
        const { busy, energy } = usageFigures(going.get(id));
        return [id, { busy, energy, text: usageText(going.get(id), { full: true, subject: "Its cards so far" }) }];
      }),
    );
  }

  function listed(names) {
    return names.length < 2 ? names.join() : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
  }

  // A run's own record (HostRunRecord): what the harness that started the run wrote of
  // it, a warm-up or a measurement, with figures of its own. null: no record names this
  // run; a server from before the records sends no field. All its words are text that a
  // file gave: the page shows them and never reads them as markup.
  const MEASURED = "measured";
  // Three digits, as the other figures that are compared, with the sign of the others.
  const recordNumber = (value) => `${value < 0 ? "−" : ""}${threeDigits(Math.abs(value))}`;
  // "tokens_per_s" is "tokens per s".
  const inWords = (name) => name.replaceAll("_", " ");
  const markedText = ({ marks }) => (marks.length > 0 ? `marked: ${marks.join(", ")}` : "");
  const axisOf = ({ record }) => record?.axis ?? null;
  const axisValueOf = ({ record }) => record.value ?? NOT_REPORTED;

  // Why a run does not count by its own record; null: it does, or it has none.
  function whyNotByRecord({ record }) {
    if (!record) return null;
    if (!record.final) return "its record is not finished";
    if (record.kind !== null && record.kind !== MEASURED) return `its record says "${record.kind}"`;
    if (record.valid === null) return "its record does not say that it is valid";
    if (!record.valid) return ["its record says not valid", record.why.join(", ")].filter(Boolean).join(": ");
    return null;
  }

  // Everything a run's record says, in one sentence. alone: it is all that is known of the
  // run, whose label is said already: also what the first reason not to count leaves out.
  function recordText(run, { alone = false } = {}) {
    const { record } = run;
    const why = whyNotByRecord(run);
    const parts = [
      alone ? "" : record.label,
      axisOf(run) === null ? "" : `${axisOf(run)} ${axisValueOf(run)}${record.reference ? " (reference)" : ""}`,
      why === null ? "it counts" : `not counted: ${why}`,
      ...(alone ? unsaidByReason(record) : []),
      recordNumbers(record).map(({ label, text }) => `${label} ${text}`).join(", "),
      markedText(record),
    ];
    return `Its own record: ${parts.filter(Boolean).join("; ")}.`;
  }

  // The harness's own figures, in the record's order, each with its name in words.
  const recordNumbers = ({ numbers }) => numbers.map(({ name, value }) => ({ name, label: inWords(name), text: recordNumber(value) }));

  // The kind and the validity a record gives, without what whyNotByRecord says of it.
  function unsaidByReason({ final, kind, valid, why }) {
    const kindSaid = kind === null || (final && kind !== MEASURED);
    const validSaid = final && (kind === null || kind === MEASURED);
    const validity = { true: "valid", false: ["not valid", why.join(", ")].filter(Boolean).join(": ") }[valid];
    return [kindSaid ? "" : `kind "${kind}"`, validSaid ? "" : (validity ?? "not said whether valid")];
  }

  // ------------------------------------- runs known from their record alone

  // The server knows that no run it recorded belongs to the record, and not why: nobody
  // may have watched, or the run may have held no card. One that names no container can be
  // of a run that was seen.
  const FROM_RECORD = "from the record only: no run the Monitor recorded belongs to it";
  const NAMELESS = "its record names no container, so the same run may also be listed as seen";
  const inCapital = (text) => `${text[0].toUpperCase()}${text.slice(1)}`;
  // The same with every sentence that belongs to it. name: of the run, where it leads.
  const whereFrom = ({ container }, name = "") =>
    [`${name ? `${name}, ${FROM_RECORD}` : inCapital(FROM_RECORD)}.`, container ? "" : `${inCapital(NAMELESS)}.`].filter(Boolean).join(" ");

  const recordedName = ({ record, container }) => record.label || (container ? `Container ${container}` : "Unnamed run");

  // The times the record gives; one that it does not give is not known, nor is the length.
  function recordedTimes(run, range) {
    const [startS, endS] = [known(run.startedAtS), known(run.endedAtS)];
    const both = startS !== null && endS !== null && endS >= startS;
    return {
      startS,
      endS,
      both,
      began: startS === null ? NOT_REPORTED : whenText(startS, range),
      ended: endS === null ? NOT_REPORTED : whenText(endS, range),
      length: both ? runningText(endS - startS) : NOT_REPORTED,
    };
  }

  // As runText, for such a run.
  function recordedText(run, range, { full = false } = {}) {
    const { startS, endS, both, began, ended, length } = recordedTimes(run, range);
    let times = `From ${began} to ${ended}${both ? `, for ${length}` : ""}.`;
    if (startS === null && endS === null) times = "Its record gives no usable times.";
    else if (endS === null) times = `Began ${began}, its record gives no usable end.`;
    else if (startS === null) times = `Ended ${ended}, its record gives no usable start.`;
    const sentences = [whereFrom(run, recordedName(run)), times];
    const notCounted = whyNotByRecord(run);
    if (full) sentences.push(recordText(run, { alone: true }));
    else if (notCounted !== null) sentences.push(`Not counted: ${notCounted}.`);
    if (startS !== null && startS < range.fromS) sentences.push("Began before this range.");
    return sentences.join(" ");
  }

  // The lane of the runs whose record gives both times, below the cards' lanes; none when
  // there is no such run in the range. What was not read says nothing of them. drawn: the time
  // that the lanes are of.
  function recordedLane(answer, range, drawn, filter) {
    const rowEnds = [];
    const segments = recordedOf(answer)
      .filter((run) => recordedTimes(run, range).both && passesRecorded(run, filter))
      .sort((a, b) => a.startedAtS - b.startedAtS || (a.id < b.id ? -1 : 1))
      .flatMap((run) => {
        const place = placeInRange(run.startedAtS, run.endedAtS, drawn);
        if (!place) return [];
        return [
          {
            key: run.id,
            ...place,
            row: freeRow(rowEnds, run.startedAtS, run.endedAtS),
            state: "recorded",
            before: run.startedAtS < range.fromS,
            label: recordedName(run),
            text: recordedText(run, range),
          },
        ];
      });
    if (segments.length === 0) return [];
    return [{ index: "recorded", label: "Recorded only", mark: "○", token: "--secondary", rows: rowEnds.length, segments, unread: [] }];
  }

  // The label its harness gave a run leads where the run is named.
  const withLabel = ({ record }, name) => (record?.label ? `${record.label} · ${name}` : name);

  // Everything about a run, for its title and for a screen reader. full: also
  // every figure of what its cards did, and all its record says.
  function runText(run, answer, range, { full = false } = {}) {
    const { state, length, began, firstSeen, ended } = runTimes(run, answer, range);
    const lasted = length === NOT_REPORTED ? "" : `, for ${length}`;
    const times = {
      running: `Since ${began}${lasted}, still running.`,
      ended: `From ${began} to ${ended}${lasted}.`,
      unseen: `From ${began}, last seen ${ended}${lasted}, ended while nothing was read.`,
      unread: `From ${began}, last seen ${ended}${lasted}, nothing was read since.`,
    }[state];
    const sentences = [`${withLabel(run, holderText(run))} on ${listed(run.cards.map((index) => `GPU ${index}`))}.`, times];
    const notCounted = whyNotByRecord(run);
    if (full && run.record) sentences.push(recordText(run));
    else if (notCounted !== null) sentences.push(`Not counted: ${notCounted}.`);
    // Before the rest, which a line that is too long may lose.
    const used = usageText(run, { full });
    if (used) sentences.push(used);
    const { wrote } = usageFigures(run);
    if (wrote) sentences.push(`Wrote ${wrote}.`);
    if (firstSeen) sentences.push(`First seen ${firstSeen}.`);
    if (run.firstSeenS < range.fromS) sentences.push("Began before this range.");
    return sentences.join(" ");
  }

  // The first row of a lane that is free from startS on, which is taken until endS.
  function freeRow(rowEnds, startS, endS) {
    const free = rowEnds.findIndex((takenS) => takenS <= startS);
    const row = free === -1 ? rowEnds.length : free;
    rowEnds[row] = endS;
    return row;
  }

  // One lane per card shown, with places in percent of the range, and one for the runs
  // known from their record alone. fromS, toS: the range drawn, which is the charts' own;
  // it may end a little after the answer. row: runs that share a card at the same time lie
  // below each other. looks: with them (modelLooks) every segment has the colour of its model.
  // filter: a run of another model than the chosen one stays as an outline (faint), so that
  // nobody takes a card for free; with a chosen time the lanes are of that time. nothing: whether
  // it is the filter that leaves no run; bare: whether the lanes have nothing at all then.
  function runBand(answer, { cards, rangeS, fromS = answer.fromS, toS = answer.toS, old = false, looks = null, filter = NO_FILTER }) {
    const range = toldRange({ fromS, toS, rangeS, old }, filter);
    const drawn = filter.time ?? range;
    const runs = byBeginning(runsOf(answer));
    const knownFrom = knownFromText(answer, { rangeS, time: filter.time }, "Runs");
    const unread = unreadStretches(answer, range).flatMap((stretch) => {
      const place = placeInRange(stretch.fromS, stretch.toS, drawn);
      if (!place || place.width === 0) return [];
      const [from, to] = [stretch.fromS, stretch.toS].map((atS) => whenText(atS, range));
      return [{ ...place, text: `Nothing was read from ${from} to ${to}.` }];
    });
    // Nor is a card free where nothing is known of its runs.
    if (knownFrom) unread.unshift({ ...placeInRange(drawn.fromS, answer.fromS, drawn), text: knownFrom });
    const lanes = cards.map((index) => {
      const rowEnds = [];
      const segments = runs.flatMap((run) => {
        if (!run.cards.includes(index)) return [];
        const end = endOfRun(run, answer, range);
        const open = known(run.endedAtS) === null;
        const place = placeOfRun(run, end.toS, range, filter);
        if (!place) return [];
        const faint = !fits(run, filter);
        return [
          {
            key: runKey(run),
            ...place,
            // Nothing follows a run that has not ended.
            row: freeRow(rowEnds, run.firstSeenS, open ? Infinity : end.toS),
            state: end.state,
            before: run.firstSeenS < drawn.fromS,
            label: holderText(run, { short: true }),
            text: `${runText(run, answer, range)}${faint ? " Not of the chosen model." : ""}`,
            ...(looks && { token: looks.get(holderText(run)).style.token }),
            ...(faint && { faint }),
          },
        ];
      });
      return { ...namedCard(index), rows: Math.max(1, rowEnds.length), segments, unread };
    });
    const recorded = recordedLane(answer, range, drawn, filter);
    const note = [answer.truncated ? CUT_TEXT : "", knownFrom].filter(Boolean).join(" ");
    let empty = "";
    const bare = unread.length === 0 && recorded.length === 0 && lanes.every(({ segments }) => segments.length === 0);
    const all = runs.length + recordedOf(answer).length;
    const shown = [...lanes, ...recorded].some(({ segments }) => segments.some(({ faint = false }) => !faint));
    const nothing = isFiltered(filter) && !shown && all > 0 && knownFrom === "";
    if (bare && !nothing) {
      const elsewhere = runs.length > 0 && lanes.length === 1;
      // One with less than two times is in the list of runs only.
      const none = recordedOf(answer).length > 0 ? "The Monitor saw no run in this range" : "No run in this range";
      empty = note || (elsewhere ? `No run on ${lanes[0].label} in this range` : none);
    }
    return {
      lanes: [...lanes, ...recorded],
      fromText: whenText(drawn.fromS, range),
      toText: whenText(drawn.toS, range),
      unread: unread.length > 0,
      // Said beside the runs there are; empty is said in place of the lanes.
      note,
      // The same of the runs on the lane "Recorded only".
      recordedNote: recordedNote(answer),
      empty,
      nothing,
      bare,
    };
  }

  // ------------------------------------------------------- runs compared

  // The runs of one configuration side by side, and one configuration beside
  // another (design: docs/plans/2026-12-23-host-monitor-compare-design.md). A figure is
  // of a run's steady part (HostRunSteady), which the server finds, or one that the
  // harness wrote into the run's own record. What is told here was measured; nothing
  // here says that a difference is proven.

  // From so many counted runs on one of them can be apart from the rest, and from
  // so many on both sides it is said how two configurations lie to each other.
  const LEAST_FOR_APART = 5;
  const LEAST_FOR_ORDER = 3;
  // A spread that is written as less than this, in the figure's own differences, has
  // no run apart.
  const LEAST_SPREAD = 2;
  // How many of the settings that differ a configuration is called by, or more where
  // another one would read the same.
  const NAMED_SETTINGS = 3;

  // Three digits at least, and whole numbers from a hundred on.
  const threeDigits = (value) => (value < 100 ? String(Number(value.toPrecision(3))) : grouped(value));
  const tenth = (value) => String(Math.round(value * 10) / 10);

  // In what the difference of two values is told; of: null when it cannot be.
  const IN_PERCENT = {
    // A base below 0 turns no difference around; one of 0, or next to it, has no percent.
    of: (difference, base) => known((difference / Math.abs(base)) * 100),
    write: (value) => `${value.toFixed(1)} %`,
  };
  const IN_POINTS = {
    of: (difference) => difference,
    write: (value) => `${tenth(value)} ${tenth(value) === "1" ? "point" : "points"}`,
  };
  const IN_DEGREES = { of: (difference) => difference, write: (value) => `${tenth(value)} °C` };

  // What can be compared, in the order of the choice. of: the figure of a steady
  // part, or null; readS: for how many seconds of it there were readings.
  const COMPARED = {
    tokens: {
      label: "Tokens per second",
      ofTokens: true,
      unit: "/s",
      write: threeDigits,
      differences: IN_PERCENT,
      of: ({ tokensOutPerS }) => known(tokensOutPerS),
      readS: ({ tokensCoveredS }) => known(tokensCoveredS),
    },
    perWh: {
      label: "Tokens per Wh",
      ofTokens: true,
      unit: "/Wh",
      write: threeDigits,
      differences: IN_PERCENT,
      of: ({ tokensOutPerS, powerW }) =>
        known(tokensOutPerS) === null || positive(powerW) === null ? null : (tokensOutPerS * 3600) / powerW,
      readS: ({ coveredS, tokensCoveredS }) =>
        known(coveredS) === null || known(tokensCoveredS) === null ? null : Math.min(coveredS, tokensCoveredS),
    },
    power: {
      label: "Average power",
      unit: " W",
      write: threeDigits,
      differences: IN_PERCENT,
      of: ({ powerW }) => known(powerW),
      readS: ({ coveredS }) => known(coveredS),
    },
    busy: {
      label: "Busy",
      unit: "%",
      write: tenth,
      differences: IN_POINTS,
      of: ({ utilPercent }) => known(utilPercent),
      readS: ({ coveredS }) => known(coveredS),
    },
    hottest: {
      label: "Hottest",
      unit: " °C",
      write: tenth,
      differences: IN_DEGREES,
      of: ({ hottestC }) => known(hottestC),
      readS: ({ coveredS }) => known(coveredS),
    },
  };

  // A number of the runs' records as a figure to compare. of: from a record, or null.
  const recordFigure = (name) => ({
    label: `${inWords(name)} (run record)`,
    ofRecord: true,
    unit: "",
    write: recordNumber,
    differences: IN_PERCENT,
    of: ({ numbers }) => numbers.find((number) => number.name === name)?.value ?? null,
  });
  // So many of them are offered, those of the runs that count by their record first.
  const OFFERED_NUMBERS = 12;
  // The name of such a choice; none of COMPARED has a colon.
  const recordChoice = (name) => `record:${name}`;

  // A run's value of a figure, also of a run that does not count; null without one.
  function valueIn(run, figure) {
    const source = figure.ofRecord ? run.record : run.steady;
    return source ? figure.of(source) : null;
  }

  const NO_TOKENS_TEXT =
    "No run here has tokens per second for its steady part (that takes a steady part, and the engines' own figures read while it lasted): power and busy share alone do not say which configuration is faster.";
  const STEADY_TEXT =
    "Every figure is of a run's steady part: its longest stretch at working power, without the minutes at both ends.";
  const OF_RECORD_TEXT =
    "This figure is from each run's own record, written by the harness that started the run: it is of the harness's own measuring window, not of the steady part.";
  const INCOMPLETE_TEXT = "Not every run record could be read or kept: a run may lack its own here.";
  const CHANCE_TEXT =
    "The runs show what was measured, not what is certain: with few runs a small difference can be chance.";
  const LONGER_TEXT = "Choose a longer range to compare more runs.";

  const labelOf = ({ label }) => (typeof label === "string" ? label.trim() : "");

  // What a run was started with, without where it listens.
  const listedSettings = (run) => (run.settings ?? []).filter(({ name }) => name !== "port");

  // The same as it is shown, name to value: the values of a repeated name are joined.
  function settingsOf(run) {
    const settings = new Map();
    for (const { name, value } of listedSettings(run)) {
      settings.set(name, settings.has(name) ? `${settings.get(name)}, ${value}` : value);
    }
    return settings;
  }

  const portSettingOf = (run) => (run.settings ?? []).find(({ name }) => name === "port")?.value ?? null;

  // Two runs with the same key are of the same configuration. null: its engine or
  // its model is not known, and it is compared with nothing. The values of a repeated
  // name stay apart and in their order. What the run's harness varied is a part of it,
  // which can be something the monitor does not see itself.
  function configurationKey(run) {
    if (!run.engine || !run.model) return null;
    const settings = listedSettings(run)
      .map(({ name, value }) => [name, value])
      .sort(([a], [b]) => (a === b ? 0 : a < b ? -1 : 1));
    const varied = axisOf(run) === null ? [] : [axisOf(run), run.record.value];
    return JSON.stringify([run.engine, run.model, run.cards.length, labelOf(run), settings, ...varied]);
  }

  // Configurations are compared within a model, and within an axis where their harness
  // varied one: this names the group, for its table and for the reference chosen in it.
  // One kind of text for all, as a model's name can read like any other.
  const groupKey = (model, axis) => JSON.stringify([model, axis]);

  // Outside a container every process on the cards is a run of its own, so an engine
  // on two cards can be two of them.
  function partOfOneEngine(entry, entries) {
    if (entry.run.kind !== "process" || entry.same === null) return false;
    const lengthS = ({ run, toS }) => toS - run.firstSeenS;
    return entries.some((other) => {
      if (other === entry || other.run.kind !== "process" || other.same !== entry.same) return false;
      if (portSettingOf(other.run) !== portSettingOf(entry.run)) return false;
      const togetherS = Math.min(entry.toS, other.toS) - Math.max(entry.run.firstSeenS, other.run.firstSeenS);
      return togetherS > Math.min(lengthS(entry), lengthS(other)) / 2;
    });
  }

  // only: the run is known from its record alone, whose word it is that it is over.
  const hasEnded = ({ run, only }) => known(run.endedAtS) !== null || Boolean(only && run.record.final);

  // Why a run does not count for a figure; null: it does.
  function whyNot(entry, figure) {
    const { run, state, only } = entry;
    if (!only && !hasEnded(entry)) return state === "running" ? "still running" : "no end seen yet";
    if (figure.ofRecord && !run.record) return "no record";
    const byRecord = whyNotByRecord(run);
    if (byRecord !== null) return byRecord;
    if (figure.ofRecord) return valueIn(run, figure) === null ? "figure not in its record" : null;
    if (!run.steady) return "no steady part";
    const read = { coveredS: figure.readS(run.steady), lengthS: run.steady.toS - run.steady.fromS };
    if (coveredText(read) !== "") return `read for ${partText(read)}`;
    return read.coveredS === null || valueIn(run, figure) === null ? "figure not known" : null;
  }

  // Whether it is a measurement by its own record, whatever the figure.
  const countsByRecord = (entry) => Boolean(entry.run.record) && hasEnded(entry) && whyNotByRecord(entry.run) === null;

  // The container of a run, whose second control-group folder has "#2" after its id.
  const containerOf = ({ id }) => id.split("#")[0];

  // A container that lets its cards go and takes them again, or has them in two folders,
  // makes two runs with one record, which is one measurement: the entry it counts with,
  // by the container. That is the one that lasted longest, of equal ones the later.
  // entries: the oldest first.
  function oneRunPerRecord(entries) {
    const lengthS = ({ run, toS }) => toS - run.firstSeenS;
    const chosen = new Map();
    for (const entry of entries.filter(countsByRecord)) {
      const other = chosen.get(containerOf(entry.run));
      if (!other || lengthS(entry) >= lengthS(other)) chosen.set(containerOf(entry.run), entry);
    }
    return chosen;
  }

  // "9 of 13 min, 14:02 to 14:11": how much of the run the figures are of, and when.
  function steadyText({ run, toS }, range) {
    if (!run.steady) return known(run.endedAtS) === null ? NOT_REPORTED : "none";
    const { steady } = run;
    // It begins and ends at a full minute.
    const inMinutes = { ...range, rangeS: Math.max(range.rangeS, RAW_KEEP_S + 1) };
    const [from, to] = [steady.fromS, steady.toS].map((atS) => whenText(atS, inMinutes));
    const [day, clock] = to.split(", ");
    const until = clock && from.startsWith(`${day}, `) ? clock : to;
    return `${partText({ coveredS: steady.toS - steady.fromS, lengthS: toS - run.firstSeenS })}, ${from} to ${until}`;
  }

  // The figures of a run's steady part as the comparison writes them, or null without one:
  // { figures: [{ name, label, text }], when, shared }. A figure that was read for less of
  // that part than counts says for how much; shared: undefined when the server does not say.
  function steadyFigures(run, answer, range) {
    const { steady } = run;
    if (!steady) return null;
    const figures = ["tokens", "power", "busy", "hottest"].map((name) => {
      const figure = COMPARED[name];
      const value = figure.of(steady);
      const read = coveredText({ coveredS: figure.readS(steady), lengthS: steady.toS - steady.fromS });
      const text = value === null ? NOT_REPORTED : `${figure.write(value)}${figure.unit}${read && `, read for ${read}`}`;
      return { name, label: figure.label, text };
    });
    return { figures, when: steadyText({ run, toS: endOfRun(run, answer, range).toS }, range), shared: steady.shared };
  }

  // values: from the lowest to the highest, at least one. The spread is null for one
  // value and where it cannot be told. apart: "lowest", "highest" or null, when the
  // others lie within a third of the whole distance; that is never true of both.
  function statisticsOf(values, differences) {
    const half = values.length / 2;
    const middle = (values[Math.ceil(half) - 1] + values[Math.floor(half)]) / 2;
    const [lowest, highest] = [values[0], values.at(-1)];
    const spread = values.length < 2 ? null : differences.of(highest - lowest, middle);
    let apart = null;
    // As it is written: what reads "2.0 %" counts as 2.
    if (values.length >= LEAST_FOR_APART && spread !== null && parseFloat(differences.write(spread)) >= LEAST_SPREAD) {
      const third = (highest - lowest) / 3;
      if (highest - values[1] <= third) apart = "lowest";
      else if (values.at(-2) - lowest <= third) apart = "highest";
    }
    return { count: values.length, middle, lowest, highest, spread, apart };
  }

  // The first settings in which the configurations of one engine with this model
  // differ, and as many more as it takes to tell this one from each of the others.
  // Those of another engine have other names and would all be "not set". Among those
  // of an axis the value on it comes last, unless a setting that is told has said it.
  function configurationLabel(configuration, others) {
    const alike = others.filter(({ run }) => run.engine === configuration.run.engine);
    const names = [...new Set(alike.flatMap(({ settings }) => [...settings.keys()]))];
    const differing = names.filter((name) => new Set(alike.map(({ settings }) => settings.get(name))).size > 1);
    const headOf = ({ run, only }) => (only ? RECORDED_ONLY : [labelOf(run), run.engine, cardsText(run)].filter(Boolean).join(" · "));
    const head = headOf(configuration);
    const varied = ({ run }) => (axisOf(run) === null ? "" : axisValueOf(run));
    // How many settings it takes until the other one differs; 0: it is this one.
    const neededFor = ({ settings }) => differing.findIndex((name) => settings.get(name) !== configuration.settings.get(name)) + 1;
    const needed = alike
      .filter((other) => headOf(other) === head && varied(other) === varied(configuration))
      .map(neededFor);
    const told = differing.slice(0, Math.max(NAMED_SETTINGS, ...needed));
    const more = differing.length - told.length;
    const text = [head, ...told.map((name) => `${name} ${configuration.settings.get(name) ?? "not set"}`)].join(" · ");
    const saysValue = (one) => told.some((name) => one.settings.get(name) === varied(one));
    // Without their values these two would have one name.
    const sameWithout = (other) =>
      varied(other) !== varied(configuration) &&
      headOf(other) === head &&
      told.every((name) => other.settings.get(name) === configuration.settings.get(name)) &&
      saysValue(other);
    const value = saysValue(configuration) && !alike.some(sameWithout) ? "" : varied(configuration);
    return [more > 0 ? `${text} and ${more} more` : text, value].filter(Boolean).join(" · ");
  }

  // What a configuration is called of which no run was seen.
  const RECORDED_ONLY = "Recorded only";
  const cardsText = ({ cards }) => `${cards.length} ${cards.length === 1 ? "card" : "cards"}`;

  // How far a value is from a base, with its sign.
  function distanceText(value, base, { differences }) {
    const difference = differences.of(value - base, base);
    const size = difference === null ? NOT_REPORTED : differences.write(Math.abs(difference));
    // What rounds to nothing has no direction.
    const sign = difference === null || parseFloat(size) === 0 ? "" : difference > 0 ? "+" : "−";
    return `${sign}${size}`;
  }

  // How one run stands against the runs of the reference of its group; nulls for a run
  // that does not count and beside a reference without one that does. difference: from
  // their middle, null also where it cannot be told.
  function runAgainst({ why, value }, reference, figure) {
    if (why !== null || !reference) return { difference: null, place: null };
    const difference = distanceText(value, reference.middle, figure);
    let place = "within";
    if (value > reference.highest) place = "above";
    else if (value < reference.lowest) place = "below";
    return { difference: difference === NOT_REPORTED ? null : difference, place };
  }

  // How a configuration stands against the reference of its group.
  function againstText(own, reference, figure) {
    if (!reference) return "no run of the reference counts";
    let order = "the runs overlap";
    if (Math.min(own.count, reference.count) < LEAST_FOR_ORDER) order = "too few runs to say more";
    else if (own.lowest > reference.highest) order = "every run above every run of the reference";
    else if (own.highest < reference.lowest) order = "every run below every run of the reference";
    return `${distanceText(own.middle, reference.middle, figure)}, ${order}`;
  }

  // The configurations in the order of their first run. Of the runs known from their record
  // alone the engine, the model and the settings are not known, and the same name of an axis
  // does not say that it was the same experiment: they are compared with each other only
  // (only), in tables without a model, with one row per value of an axis.
  //   groups: [key, entries] of the configurations that were seen.
  function withRecorded(groups, recorded) {
    const seen = groups.map(([key, own]) => ({ key, only: false, model: own[0].run.model, run: own[0].run, own }));
    const alone = new Map();
    for (const entry of recorded) {
      const key = JSON.stringify(["recorded", axisOf(entry.run), entry.run.record.value]);
      const row = alone.get(key) ?? { key, only: true, model: null, run: entry.run, own: [] };
      row.own.push(entry);
      alone.set(key, row);
    }
    const beganS = ({ run, only }) => (only ? (known(run.startedAtS) ?? run.endedAtS) : run.firstSeenS);
    const inTime = (a, b) => beganS(a) - beganS(b);
    return [...seen, ...[...alone.values()].filter(({ own }) => own.some(hasEnded))]
      .map((configuration) => ({ ...configuration, own: [...configuration.own].sort(inTime) }))
      .sort((a, b) => inTime(a.own[0], b.own[0]));
  }

  // What is to be said of the runs known from their record alone.
  //   recorded: all of them that have ended; compared: those that are, of all.
  function recordedSentences({ recorded, compared, all, ofRecord }) {
    const one = (count) => count === 1;
    const are = (count) => `known from ${one(count) ? "its record" : "their records"} only`;
    if (!ofRecord) {
      const count = recorded.length;
      if (count === 0) return [];
      return [`${count} ${one(count) ? "run" : "runs"} ${are(count)} ${one(count) ? "is" : "are"} not compared by this figure: the Monitor has none of ${one(count) ? "it" : "them"}.`];
    }
    const [count, without] = [compared, recorded.filter(({ run }) => axisOf(run) === null).length];
    return [
      count === 0
        ? ""
        : `${count} of ${all} compared ${one(all) ? "run" : "runs"} ${one(count) ? "is" : "are"} ${are(count)}: ${
            one(count)
              ? "its engine, model and settings are not known, so it is compared in a table of its own, by its axis and value"
              : "their engine, model and settings are not known, so they are compared in tables of their own, by their axis and value"
          }.`,
      without === 0
        ? ""
        : `${without} ${one(without) ? "run" : "runs"} ${are(without)} ${one(without) ? "was left out: its record names" : "were left out: their records name"} no axis.`,
    ];
  }

  // Everything the comparison shows, or null when there is nothing to compare and from
  // a server that knows no steady part.
  //   figure: the name of the choice that was made, or null; one that these runs do not
  //   have gives way to the first they have;
  //   references: a group's key -> that of the configuration that was chosen for it;
  //   range: { rangeS, fromS, toS, old } as the band is drawn with;
  //   filter: only the runs that pass it are compared.
  // For the detail of one run it also has
  //   of each group its reference: { key, label, statistics (statisticsOf, or null when none
  //     of its runs counts), middle, range }, the last two as its row writes them;
  //   of each configuration its own: { key, value, text, why, difference, place } per run:
  //     its value of the figure (null: not known) and the same written, why it does not
  //     count (null: it does), and runAgainst;
  //   leftOut: { key, why } of each run of the answer that is in no group.
  function compareRuns(answer, { figure: wanted = null, references = new Map(), range: whole, filter = NO_FILTER }) {
    const range = toldRange(whole, filter);
    // What a run is beside others, a part of one engine or the second one of a container, is
    // said by all of them, whatever the filter leaves.
    const everyEntry = runsOf(answer)
      .map((run) => ({ run, key: runKey(run), same: configurationKey(run), ...endOfRun(run, answer, range) }))
      .sort((a, b) => a.run.firstSeenS - b.run.firstSeenS || (a.run.id < b.run.id ? -1 : 1));
    const everyPart = new Set(everyEntry.filter((entry) => partOfOneEngine(entry, everyEntry)));
    const entries = everyEntry.filter(({ run }) => passes(run, answer, range, filter));
    const onlyRecorded = recordedOf(answer)
      .filter((run) => passesRecorded(run, filter))
      .map((run) => ({ run, key: run.id, only: true }));
    // By the axis and the value alone it is known what such a run stands beside.
    const recorded = onlyRecorded.filter(({ run }) => axisOf(run) !== null);
    const tellsSteady = entries.some(({ run }) => run.steady !== undefined);
    if (
      !(tellsSteady && entries.some((entry) => entry.same !== null && hasEnded(entry))) &&
      !recorded.some((entry) => hasEnded(entry) && entry.run.record.numbers.length > 0)
    ) {
      return null;
    }

    const parts = new Set(entries.filter((entry) => everyPart.has(entry)));
    const together = new Map();
    for (const entry of entries) {
      if (entry.same === null || parts.has(entry)) continue;
      together.set(entry.same, [...(together.get(entry.same) ?? []), entry]);
    }
    const groups = [...together].filter(([, own]) => own.some(hasEnded));
    const compared = groups.flatMap(([, own]) => own);
    const inOrder = entries.filter((entry) => compared.includes(entry));
    const countedWith = oneRunPerRecord(everyEntry.filter((entry) => entry.same !== null && !everyPart.has(entry)));
    // Whether a figure of the records can count this very run.
    const isMeasurement = (entry) => (entry.only ? countsByRecord(entry) : countedWith.get(containerOf(entry.run)) === entry);
    const reasonOf = (entry, figure) => {
      const why = whyNot(entry, figure);
      if (why !== null || !figure.ofRecord || isMeasurement(entry)) return why;
      return "its record counts with another run of this container";
    };

    const tellTokens = compared.some(({ run }) => known(run.steady?.tokensOutPerS) !== null);
    // What the harness measured itself comes first, by the oldest run that has it: a
    // warm-up's numbers push out none of a measurement's.
    const withRecord = [...inOrder, ...recorded];
    const numbers = [...withRecord.filter(countsByRecord), ...withRecord].flatMap(({ run }) => run.record?.numbers ?? []);
    const allNames = [...new Set(numbers.map(({ name }) => name))];
    const recordNames = allNames.slice(0, OFFERED_NUMBERS);
    const notOffered = allNames.length - recordNames.length;
    // The monitor's own figures are of the runs it saw.
    const ownFigures = compared.length > 0 || recordNames.length === 0 ? Object.entries(COMPARED) : [];
    const figures = new Map([
      ...recordNames.map((name) => [recordChoice(name), recordFigure(name)]),
      ...ownFigures.filter(([, { ofTokens }]) => tellTokens || !ofTokens),
    ]);
    const countsIn = (list) => (name) => figures.has(name) && list.some((entry) => reasonOf(entry, figures.get(name)) === null);
    const usual = tellTokens && countsIn(compared)("tokens") ? "tokens" : "power";
    const ofRecords = recordNames.map(recordChoice);
    // By what counts in the runs that were seen, and only then by what the others have.
    const first = [...ofRecords, usual].find(countsIn(compared)) ?? ofRecords.find(countsIn(recorded));
    const chosen = [wanted, first, usual, ofRecords[0]].find((name) => figures.has(name));
    const figure = figures.get(chosen);
    const withUnit = (value) => `${figure.write(value)}${figure.unit}`;

    const configurations = withRecorded(groups, figure.ofRecord ? recorded : []).map(({ key, only, model, run, own }) => {
      const list = own.map((entry) => {
        const why = reasonOf(entry, figure);
        return { ...entry, why, value: valueIn(entry.run, figure) };
      });
      const values = list.filter(({ why }) => why === null).map(({ value }) => value).sort((a, b) => a - b);
      const statistics = values.length > 0 ? statisticsOf(values, figure.differences) : null;
      return {
        key,
        only,
        model,
        run,
        settings: settingsOf(run),
        list,
        statistics,
        saidToBe: own.some(({ run }) => run.record?.reference),
        measured: own.some(isMeasurement),
      };
    });

    // Of each model the runs without an axis, then those of one axis after the other. The
    // tables without a model stand last.
    const modelsInOrder = [...new Set(configurations.map(({ model }) => model))].sort((a, b) => Number(a === null) - Number(b === null));
    const parted = modelsInOrder.flatMap((model) => {
      const axes = [...new Set(configurations.filter((one) => one.model === model).map(({ run }) => axisOf(run)))];
      return [...axes.filter((axis) => axis === null), ...axes.filter((axis) => axis !== null)].map((axis) => ({ model, axis }));
    });
    const models = parted.map(({ model, axis }) => {
      const unordered = configurations.filter((one) => one.model === model && axisOf(one.run) === axis);
      const key = groupKey(model, axis);
      // A warm-up can say it too: only one with a run that counts is it.
      const byRecords = unordered.find(({ saidToBe, measured }) => saidToBe && measured);
      // It stands first in a group with an axis, whatever is chosen on the page.
      const own = axis === null || !byRecords ? unordered : [byRecords, ...unordered.filter((one) => one !== byRecords)];
      const reference =
        own.find((configuration) => configuration.key === references.get(key)) ??
        byRecords ??
        unordered.find(({ measured }) => measured) ??
        unordered[0];
      const counted = own.flatMap(({ statistics }) => statistics ?? []);
      const [least, most] = [Math.min(...counted.map(({ lowest }) => lowest)), Math.max(...counted.map(({ highest }) => highest))];
      // Values that are all the same stand in the middle.
      const placeOf = (value) => (most > least ? Math.round(((value - least) / (most - least)) * 100_000) / 1000 : 50);
      return {
        key,
        model,
        axis,
        // The reference can be among those that were left out.
        note: model === null ? recordedNote(answer) : "",
        // The two ends of the strips' one scale.
        scale: counted.length > 0 ? [withUnit(least), withUnit(most)] : null,
        reference: {
          key: reference.key,
          label: configurationLabel(reference, own),
          statistics: reference.statistics,
          middle: reference.statistics ? withUnit(reference.statistics.middle) : NOT_REPORTED,
          range: rangeText(reference.statistics, figure),
        },
        configurations: own.map((configuration) => {
          const { key, only, run, settings, list, statistics } = configuration;
          const isReference = configuration === reference;
          const apartValue = statistics?.apart ? statistics[statistics.apart] : null;
          const isApart = ({ why, value }) => why === null && value === apartValue;
          const ended = list.filter(hasEnded).length;
          const count = statistics?.count ?? 0;
          const why = `no run counts: ${[...new Set(list.filter(hasEnded).map((entry) => entry.why))].join(", ")}`;
          const against = statistics && !isReference ? againstText(statistics, reference.statistics, figure) : "";
          return {
            key,
            label: configurationLabel(configuration, own),
            title: [
              ...(only ? [RECORDED_ONLY, "engine, model and settings not known"] : [labelOf(run), run.engine, model, cardsText(run)]),
              ...[...settings].map((pair) => pair.join(" ")),
              axis === null ? "" : `${axis} ${axisValueOf(run)}`,
            ].filter(Boolean).join(" · "),
            settings: [...settings].map(([name, value]) => ({ name, value })),
            isReference,
            runs: count === ended ? String(count) : `${count} of ${ended}`,
            middle: statistics ? withUnit(statistics.middle) : NOT_REPORTED,
            range: rangeText(statistics, figure),
            spread: count === 1 ? "one run" : (known(statistics?.spread) === null ? NOT_REPORTED : figure.differences.write(statistics.spread)),
            apart: statistics?.apart ? `${statistics.apart} run apart` : "",
            against: [isReference ? "reference" : "", statistics ? against : why].filter(Boolean).join("; "),
            strip: statistics && {
              left: placeOf(statistics.lowest),
              width: Math.round((placeOf(statistics.highest) - placeOf(statistics.lowest)) * 1000) / 1000,
              middle: placeOf(statistics.middle),
              dots: list
                .filter((entry) => entry.why === null)
                .map((entry) => ({ key: entry.key, left: placeOf(entry.value), apart: isApart(entry) })),
            },
            runKeys: list.map((entry) => entry.key),
            own: list.map((entry) => ({
              key: entry.key,
              value: entry.value,
              text: entry.value === null ? NOT_REPORTED : withUnit(entry.value),
              why: entry.why,
              ...runAgainst(entry, reference.statistics, figure),
            })),
            list: list.map((entry) => ({
              key: entry.key,
              label: entry.run.record?.label ?? NOT_REPORTED,
              cards: entry.only ? [] : entry.run.cards.map(namedCard),
              started: (entry.only ? recordedTimes(entry.run, range) : runTimes(entry.run, answer, range)).began,
              figure: entry.value === null ? NOT_REPORTED : withUnit(entry.value),
              steady: entry.only ? NOT_REPORTED : steadyText(entry, range),
              said: [
                entry.only ? FROM_RECORD : "",
                entry.only && !entry.run.container ? NAMELESS : "",
                entry.why === null ? "" : `not counted: ${entry.why}`,
                isApart(entry) ? "apart" : "",
                entry.run.beganUnseen ? "beginning not seen" : "",
                entry.run.endedUnseen ? "end not seen" : "",
                // The server knows the whole record, this answer only the runs of the range.
                entry.run.steady?.shared === true ? "shared a card" : "",
                entry.run.record ? markedText(entry.run.record) : "",
              ].filter(Boolean).join("; "),
              // What the band says of it.
              text: entry.only ? recordedText(entry.run, range) : runText(entry.run, answer, range),
            })),
          };
        }),
      };
    });

    const unnamed = entries.filter((entry) => entry.same === null && hasEnded(entry)).length;
    const labelled = compared.some(({ run }) => labelOf(run) !== "");
    const shown = configurations.flatMap(({ list }) => list);
    const varied = shown.some(({ run }) => axisOf(run) !== null);
    const shownEnded = shown.filter(hasEnded);
    const shownKeys = new Set(shown.map(({ key }) => key));
    const whyLeftOut = (entry) => {
      if (entry.only && axisOf(entry.run) === null) return "its record names no axis";
      if (entry.only && !figure.ofRecord) return "the Monitor has no such figure of a run known from its record only";
      if (!entry.only && entry.same === null) return "its engine or model is not known";
      if (parts.has(entry)) return "it ran at the same time as another run with the same settings, and they look like parts of one engine";
      // Its whole configuration has no run that ended.
      return whyNot(entry, figure) ?? "no end seen yet";
    };
    const by = `${labelled ? "label, " : ""}engine, model, number of cards`;
    const alone = configurations.every(({ statistics }) => (statistics?.count ?? 0) < 2);
    const count = configurations.length;
    return {
      line: `Compare configurations (${count})`,
      figure: chosen,
      choices: [...figures].map(([name, { label }]) => ({ name, label })),
      // Whether a run here has a record of its own, and so a label.
      recorded: shown.some(({ run }) => Boolean(run.record)),
      models,
      leftOut: [...entries, ...onlyRecorded].filter(({ key }) => !shownKeys.has(key)).map((entry) => ({ key: entry.key, why: whyLeftOut(entry) })),
      sentences: [
        alone && range.rangeS < RANGES.at(-1).seconds && !isFiltered(filter) ? LONGER_TEXT : "",
        figure.ofRecord ? OF_RECORD_TEXT : STEADY_TEXT,
        ...recordedSentences({
          recorded: onlyRecorded.filter(hasEnded),
          compared: shownEnded.filter(({ only }) => only).length,
          all: shownEnded.length,
          ofRecord: figure.ofRecord,
        }),
        CHANCE_TEXT,
        tellTokens || count === 0 || recordNames.length > 0 ? "" : NO_TOKENS_TEXT,
        notOffered > 0
          ? `The records name ${notOffered} more ${notOffered === 1 ? "figure that is" : "figures that are"} not offered here.`
          : "",
        answer.records?.incomplete ? INCOMPLETE_TEXT : "",
        parts.size > 0
          ? `${parts.size} runs were left out: they ran at the same time with the same settings and look like parts of one engine.`
          : "",
        unnamed === 1 ? "1 ended run was left out: its engine or model is not known." : "",
        unnamed > 1 ? `${unnamed} ended runs were left out: their engine or model is not known.` : "",
        varied
          ? `Runs are put together by ${by}, the settings listed here, and the axis and value of their records. Other flags and environment variables are seen only where a record names them, the engine's version and the load not at all: runs that differ only in what is not seen count as the same.`
          : `Runs are put together by ${by} and the settings listed here. Other flags, environment variables, the engine's version and the load are not seen: runs that differ only in those count as the same.`,
      ].filter(Boolean),
    };
  }

  // "1,822 to 1,861/s"; the unit is said once.
  function rangeText(statistics, { write, unit }) {
    if (!statistics) return NOT_REPORTED;
    if (statistics.count === 1) return "–";
    const [lowest, highest] = [write(statistics.lowest), write(statistics.highest)];
    return `${lowest === highest ? "" : `${lowest} to `}${highest}${unit}`;
  }

  // -------------------------------------------------------------- energy

  // What the cards drew in the range (design:
  // docs/plans/2026-12-23-host-monitor-energy-design.md): the server answers it
  // between the edges that are worked out here (HostEnergy, GET /api/host/energy).
  // The page builds the panel of plain elements, so it is none of PANELS, which
  // are charts.
  const ENERGY_PANEL = {
    series: "gpus.energy",
    title: "Energy",
    sentence:
      "An estimate from the cards' own power figures at the Monitor's sampling pace, without the rest of the server. A plain figure stands for the whole time when at least nine tenths of it were read; \"at least\" is what the readings give.",
    apart:
      "The cards' figures do not add up to the total: a card may have been read for less of the time, or the server has a card that is not listed here.",
  };
  const NO_BARS_TEXT = "Choose 24 h for a bar per hour, 7 days or 30 days for a bar per day.";
  const NO_ENERGY_TEXT = "No data in this range";
  // The cards' figures and the total are the same up to this share of the total.
  const SAME_SHARE = 0.01;

  // What a bar of the range stands for; null: the range has none.
  function barSpan(rangeS) {
    if (rangeS <= 6 * 3600) return null;
    return rangeS <= 86_400 ? "hour" : "day";
  }

  // Reads the clock on the wall of a zone, by default the browser's own.
  function wallClock(timeZone) {
    const format = new Intl.DateTimeFormat("en-US", {
      timeZone,
      hourCycle: "h23",
      year: "numeric",
      month: "short",
      day: "numeric",
      weekday: "short",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
    return (atS) => Object.fromEntries(format.formatToParts(atS * 1000).map(({ type, value }) => [type, value]));
  }

  const dayOf = ({ year, month, day }) => `${day} ${month} ${year}`;
  // How far into its hour a clock is, in seconds.
  const intoHour = ({ minute, second }) => Number(minute) * 60 + Number(second);

  // The moments between which the energy of a range is asked for, ending now. The
  // first is the range's start on the next full quarter of an hour, or minute in a
  // range without bars: the history's rows begin there, so none is cut and nothing
  // before the range counts. Then every start of an hour or a day on the wall of
  // the zone; the clock is asked again at each hour, so a day may have 23 or 25.
  function energyEdges(nowS, rangeS, timeZone) {
    const span = barSpan(rangeS);
    const endS = Math.floor(nowS);
    const rowS = span === null ? 60 : 900;
    const edges = [Math.ceil((endS - rangeS) / rowS) * rowS];
    if (span !== null) {
      const clock = wallClock(timeZone);
      let at = clock(edges[0]);
      for (let atS = edges[0] + 3600 - intoHour(at); atS < endS; atS += 3600 - intoHour(at)) {
        const next = clock(atS);
        if (span === "hour" || dayOf(next) !== dayOf(at)) edges.push(atS);
        at = next;
      }
    }
    return [...edges, endS];
  }

  // The stretches of the answer as hours or days: { key, at, from, until, all }: at is
  // the clock where it begins; from and until are set where the range begins or ends
  // inside the hour or day. One without a length has not begun, or has no sample yet.
  function energyBuckets(stretches, span, timeZone) {
    const clock = wallClock(timeZone);
    // An hour by the moment it began, so that one that comes twice is two.
    const keyAt = (atS) => {
      const at = clock(atS);
      return span === "day" ? dayOf(at) : atS - intoHour(at);
    };
    return stretches
      .filter(({ fromS, toS }) => toS > fromS)
      .map(({ fromS, toS, all }) => {
        const key = keyAt(fromS);
        return {
          key,
          at: clock(fromS),
          from: keyAt(fromS - 1) === key ? clock(fromS) : null,
          until: keyAt(toS) === key ? clock(toS) : null,
          all: { ...all, lengthS: toS - fromS },
        };
      });
  }

  const isLeast = ({ energyWh, whole }) => energyWh !== null && !whole;
  const amountOfEnergy = (figure) => `${isLeast(figure) ? "at least " : ""}${energyText(figure.energyWh)}`;
  // "at least 120 Wh, read for 30 min of 1 h"
  const energyInFull = (figure) => `${amountOfEnergy(figure)}${isLeast(figure) ? `, read for ${partText(figure)}` : ""}`;

  // "13:00 to 14:00", "Mon 14 Dec"; with the part of it that is in the range.
  function bucketText(span, { at, from, until }) {
    const time = ({ hour, minute }) => `${hour}:${minute}`;
    const part = from || until ? ` (part of the ${span})` : "";
    if (span === "hour") {
      const next = pad((Number(at.hour) + 1) % 24);
      return `${from ? time(from) : `${at.hour}:00`} to ${until ? time(until) : `${next}:00`}${part}`;
    }
    let times = "";
    if (from && until) times = `, ${time(from)} to ${time(until)}`;
    else if (from) times = `, from ${time(from)}`;
    else if (until) times = `, until ${time(until)}`;
    return `${at.weekday} ${at.day} ${at.month}${times}${part}`;
  }

  // Few enough to stand below the bars of a phone: every sixth hour; of the days
  // every other one or, in a long range, one a week, back from the last.
  function bucketLabel(span, { at }, place, count) {
    if (span === "hour") return Number(at.hour) % 6 === 0 ? at.hour : "";
    return (count - 1 - place) % (count > 10 ? 7 : 2) === 0 ? `${at.day} ${at.month}` : "";
  }

  function partsNote(span, buckets) {
    const [first, last] = [buckets[0].from, buckets.at(-1).until];
    if (first && last && buckets.length > 1) return `The first and the last bar are only a part of their ${span}.`;
    if (!first && !last) return "";
    return `The ${first ? "first" : "last"} bar is only a part of its ${span}.`;
  }

  // An answer of the server (HostEnergy) in words and heights: the value, a bar per
  // hour or day (share: its height in percent of the highest, null when nothing is
  // known of it), a line about the time that was read and the bars, and the cards
  // that were asked for. known: whether there is a total. apart: whether the cards'
  // figures do not add up to it. The bars are not said to: each stands for its own time.
  function energyPanel({ stretches, all, cards }, { rangeS, timeZone }) {
    const span = barSpan(rangeS);
    const buckets = span === null ? [] : energyBuckets(stretches, span, timeZone);
    const most = Math.max(...buckets.map((bucket) => bucket.all.energyWh ?? 0));
    const heightOf = (energyWh) => (energyWh > 0 ? Math.round((energyWh / most) * 100_000) / 1000 : 0);
    const bars = buckets.map((bucket, place) => {
      const unknown = bucket.all.energyWh === null;
      return {
        key: bucket.key,
        state: unknown ? "unknown" : isLeast(bucket.all) ? "least" : "known",
        share: unknown ? null : heightOf(bucket.all.energyWh),
        text: `${bucketText(span, bucket)}: ${unknown ? "not known" : energyInFull(bucket.all)}`,
        label: bucketLabel(span, bucket, place, buckets.length),
      };
    });
    const isKnown = all.energyWh !== null;
    const notes = [isLeast(all) ? `Read for ${partText(all)}.` : "", bars.length > 0 ? partsNote(span, buckets) : NO_BARS_TEXT];
    const sum = cards.reduce((so, { energyWh }) => so + (energyWh ?? 0), 0);
    return {
      value: `${isKnown && all.whole ? "Total " : ""}${amountOfEnergy(all)}`,
      known: isKnown,
      apart: isKnown && cards.length > 0 && Math.abs(sum - all.energyWh) > SAME_SHARE * all.energyWh,
      bars,
      note: isKnown ? notes.filter(Boolean).join(" ") : NO_ENERGY_TEXT,
      cards: cards.map((card) => {
        const look = namedCard(card.index);
        return { ...look, text: amountOfEnergy(card), title: isLeast(card) ? `${look.label}: ${energyInFull(card)}` : "" };
      }),
    };
  }

  // Of the segments of another lane the one nearest in time to this one: the
  // smallest distance, and of those that share its time the nearest middle.
  function nearestInTime(segments, { left, width }) {
    const apart = (other) => Math.max(0, other.left - left - width, left - other.left - other.width);
    const middle = (other) => Math.abs(other.left + other.width / 2 - left - width / 2);
    return [...segments].sort((a, b) => apart(a) - apart(b) || middle(a) - middle(b))[0];
  }

  // The runs that ended, and those known from their record alone, the newest first. Of
  // such a one the end counts, or the beginning where no end is given.
  function runRows(answer, { rangeS, fromS = answer?.fromS, toS = answer?.toS, filter = NO_FILTER }) {
    const range = toldRange({ fromS, toS, rangeS }, filter);
    const seen = runsOf(answer)
      .filter((run) => known(run.endedAtS) !== null && passes(run, answer, range, filter))
      .map((run) => ({ run, endS: run.endedAtS, startS: run.firstSeenS }));
    const recorded = recordedOf(answer).filter((run) => passesRecorded(run, filter)).map((run) => {
      const [startS, endS] = [known(run.startedAtS), known(run.endedAtS)];
      return { run, only: true, endS: endS ?? startS ?? 0, startS: startS ?? endS ?? 0 };
    });
    return [...seen, ...recorded]
      .sort((a, b) => b.endS - a.endS || b.startS - a.startS || (a.run.id < b.run.id ? -1 : 1))
      .map(({ run, only }) => {
        if (only) return recordedRow(run, range);
        const { state, length, began, ended } = runTimes(run, answer, range);
        return {
          key: runKey(run),
          who: withLabel(run, holderName(run)),
          model: run.model || NOT_REPORTED,
          cards: run.cards.map(namedCard),
          started: began,
          ended: state === "unseen" ? `after ${ended}` : ended,
          duration: length,
          memory: bytesText(run.peakMemoryBytes),
          ...usageFigures(run),
          text: runText(run, answer, range, { full: true }),
          // What the band says of it.
          line: runText(run, answer, range),
          // Its record has a line of its own only where nothing else is known of the run.
          source: "",
        };
      });
  }

  function recordedRow(run, range) {
    const { began, ended, length } = recordedTimes(run, range);
    return {
      key: run.id,
      who: recordedName(run),
      model: NOT_REPORTED,
      cards: [],
      started: began,
      ended,
      duration: length,
      memory: NOT_REPORTED,
      ...usageFigures(null),
      text: recordedText(run, range, { full: true }),
      line: recordedText(run, range),
      source: `${whereFrom(run)} ${recordText(run, { alone: true })}`,
    };
  }

  // ---------------------------------------------------- what needs a look

  // The summary's watch field and HostEvents, the answer of /api/host/events:
  // concerns, which hold for a while, and happenings, which have a time only. The
  // server sends no sentence; all of them are here.

  const heldText = (seconds) => (seconds < 60 ? `${Math.max(0, Math.round(seconds))} s` : runningText(seconds));
  const upTo = (figure, write) => (known(figure) === null ? "" : `: up to ${write(figure)}`);
  // As df rounds: a filesystem is never told as emptier than it is.
  const fullText = (percent) => `${Math.ceil(Math.round(percent * 100) / 100)} %`;
  const freeText = (percent) => (percent < 1 ? "under 1 %" : `${Math.floor(percent)} %`);
  const waitingText = (count) => `${countText(count)} ${count === 1 ? "request" : "requests"} waiting`;

  function engineName({ port, name, model }) {
    if (!name) return `The engine on port ${port}`;
    return model ? `${name} · ${shortModel(model)}` : name;
  }

  function hotNow({ subject, figure }, summary) {
    const gpu = cardOf(summary, subject.card);
    const temp = known(gpu?.tempC);
    if (temp === null) return `GPU ${subject.card} is hot${upTo(figure, degreesText)}`;
    const limit = known(gpu.tempLimitC);
    const left = limit === null ? null : Math.round(limit - temp);
    let distance = "";
    if (left !== null) distance = left > 0 ? `, ${left} °C under where it slows down` : ", at or past where it slows down";
    return `GPU ${subject.card} is hot: ${degreesText(temp)}${distance}`;
  }

  // At least so busy a card still counts as busy; the server ends the concern below it.
  const STILL_BUSY_PERCENT = 50;

  // Does what the page has now say itself that this card is busy and that no process is
  // listed on it? The server sends no list of holders that is too old.
  function readsUnheld(summary, index, options) {
    if (!summary || stateLine(summary, options).kind !== "live" || !Array.isArray(summary.holders?.list)) return false;
    if (holdersOf(summary.holders).some((holder) => cardsHeld(holder).some((held) => held.index === index))) return false;
    return (known(cardOf(summary, index)?.utilPercent) ?? 0) >= STILL_BUSY_PERCENT;
  }

  // Whether the server says of this card that it reads busy while no process is listed on
  // it: "now" while what is read bears that out, "checked" while it does not, which is
  // before the concern ends and while the lists fail, "past" while the pause file holds and
  // nothing is checked; null when it does not say so.
  function unheldState(summary, index, { missedPolls = 0 } = {}) {
    if (missedPolls >= STALE_AFTER_MISSES) return null;
    const holds = (summary?.watch?.concerns ?? []).some(({ kind, subject }) => kind === "card-unheld" && subject.card === index);
    if (!holds) return null;
    if (hostPauses(summary)) return "past";
    return readsUnheld(summary, index, { missedPolls }) ? "now" : "checked";
  }

  function unheldNow({ subject, figure }, summary, options) {
    if (!readsUnheld(summary, subject.card, options)) return `GPU ${subject.card} ${UNHELD_BEFORE}; being checked again`;
    const power = known(cardOf(summary, subject.card)?.powerW);
    return `GPU ${subject.card} reads busy, but no process is listed on it${power === null ? upTo(figure, wattsText) : `: ${wattsText(power)}`}`;
  }

  function fullNow({ subject, figure }, summary) {
    const fill = known(volumesNow(summary).find(({ mount }) => mount === subject.volume)?.fillPercent);
    if (fill !== null) return `${subject.volume} is ${fullText(fill)} full`;
    return `${subject.volume} is full${upTo(figure, fullText)}`;
  }

  function memoryNow({ figure }, summary) {
    const used = shareOf(summary?.host?.memoryUsedBytes, summary?.host?.memoryTotalBytes);
    if (used !== null) return `Memory is nearly used up: ${freeText(100 - used)} free`;
    return `Memory is nearly used up${known(figure) === null ? "" : `: down to ${freeText(figure)} free`}`;
  }

  // The requests that wait at the concern's own engine now. Another one may have its
  // port by now, and holders that share a page are each told its figures. Figures
  // that name no holder are its own only when the port has one holder and that is the
  // concern's, still with its engine and model.
  function queueNow({ holderId, port, name, model }, summary) {
    const isOwn = (figures) => {
      if (figures.port !== port) return false;
      if (figures.holderId) return figures.holderId === holderId;
      const [holder, ...others] = holdersOf(summary.holders).filter(({ enginePort }) => enginePort === port);
      if (holder === undefined || others.length > 0) return false;
      return holder.id === holderId && holder.engine === name && holder.model === model;
    };
    return known(enginesOf(summary?.engines).find(isOwn)?.requestsWaiting);
  }

  // noFigures: for a while no figure of it came; "unanswered": its page was asked.
  function waitingNow({ subject, figure, noFigures }, summary) {
    if (noFigures) {
      const why = noFigures === "unanswered" ? "its figures page no longer answers" : "its figures are not known now";
      return `${waitedText({ subject, figure })}, and ${why}`;
    }
    const now = queueNow(subject.engine, summary);
    const count = now ?? known(figure);
    const what = count === null ? "requests waiting" : `${now === null ? "up to " : ""}${waitingText(count)}`;
    return `${engineName(subject.engine)} has ${what} and writes nothing`;
  }

  function waitedText({ subject, figure }) {
    const what = known(figure) === null ? "requests waiting" : `up to ${waitingText(figure)}`;
    return `${engineName(subject.engine)} had ${what} and wrote nothing`;
  }

  function degradedNow({ subject, figure }, summary) {
    const array = summary?.health?.arrays?.find(({ name }) => name === subject.array);
    const missing = known(array?.missing) > 0 ? array.missing : known(figure);
    if (array?.running === false || missing === null) return `The array ${subject.array} is not running`;
    // How many it should have is known only of an array that misses some now.
    const all = known(array?.missing) > 0 && known(array.devices) !== null ? `${countText(array.devices)} ` : "";
    return `The array ${subject.array} runs without ${countText(missing)} of its ${all}devices`;
  }

  function uncorrectedText(count, since = "") {
    if (known(count) === null) return "There were memory errors that could not be corrected";
    return `Memory errors that could not be corrected: ${countText(count)}${since}`;
  }

  function uncorrectedNow({ figure }, summary) {
    const now = known(summary?.health?.memoryErrors?.uncorrected);
    return uncorrectedText(now > 0 ? now : figure, " since the server started");
  }

  const correctedText = (count, when = "") =>
    `Memory errors were corrected${known(count) === null ? "" : `: ${countText(count)}${when}`}`;

  // The concern can hold for a few reads after the sensor is no longer close: "is" only
  // while the table marks it, else what is known of the highest and of now.
  function sensorNow({ subject, figure }, summary) {
    const { id, name } = subject.sensor;
    const sensor = sensorsNow(summary).find((each) => each.id === id);
    const celsius = known(sensor?.celsius);
    if (sensor && isClose(sensor)) {
      return `${name} is ${celsius >= sensor.limitC ? "at or past" : "close to"} its limit: ${degreesText(celsius)}`;
    }
    const parts = [
      known(figure) !== null && `${degreesText(figure)} at most`,
      celsius !== null && `now ${degreesText(celsius)}`,
    ].filter(Boolean);
    return `${name} was close to its limit${parts.length > 0 ? `: ${parts.join(", ")}` : ""}`;
  }

  const waitedForMemory = (share, most = "") =>
    `programs waited for it${known(share) === null ? "" : ` ${most}${share > 0 && share < 1 ? "under 1" : Math.round(share)} % of the time`}`;

  function pressureNow({ figure }, summary) {
    const now = known(summary?.health?.pressure?.memory?.full);
    return `The server is short of memory: ${now === null ? waitedForMemory(figure, "up to ") : waitedForMemory(now)}`;
  }

  // Its words stand with the others of the services.
  function serviceText({ service }, { past }) {
    const words = resolveServices();
    if (words === null) return past ? "Something else needed a look" : "Something else needs a look";
    return words.serviceDownText(service, { past });
  }

  // now: while it holds, with the summary's own figure where that is known, else
  // with the worst; past: once it is over. panel: the part of the Monitor that the
  // sentence on top leads to, by its series or one of the three places without one.
  const CONCERN_TEXTS = {
    "card-hot": {
      now: hotNow,
      past: ({ subject, figure }) => `GPU ${subject.card} was hot${upTo(figure, degreesText)}`,
      panel: CARDS_PLACE,
    },
    "card-gone": {
      now: ({ subject }) => `GPU ${subject.card} is gone`,
      past: ({ subject, noLongerExpected }) =>
        `GPU ${subject.card} was gone${noLongerExpected ? " and is no longer expected" : ""}`,
      panel: CARDS_PLACE,
    },
    "card-unheld": {
      now: unheldNow,
      past: ({ subject, figure }) => `GPU ${subject.card} read busy, but no process was listed on it${upTo(figure, wattsText)}`,
      panel: CARDS_PLACE,
    },
    "reader-silent": {
      now: () => "The cards' reader is silent",
      past: () => "The cards' reader was silent",
      panel: CARDS_PLACE,
    },
    "volume-full": {
      now: fullNow,
      past: ({ subject, figure }) =>
        known(figure) === null ? `${subject.volume} was full` : `${subject.volume} was up to ${fullText(figure)} full`,
      panel: "host.volumes",
    },
    "memory-low": {
      now: memoryNow,
      past: ({ figure }) =>
        `Memory was nearly used up${known(figure) === null ? "" : `: down to ${freeText(figure)} free`}`,
      panel: "host.mem",
    },
    "engine-waiting": {
      now: waitingNow,
      past: waitedText,
      panel: HOLDERS_PLACE,
    },
    "array-degraded": {
      now: degradedNow,
      past: ({ subject, figure }) =>
        `The array ${subject.array} ${known(figure) === null ? "was not running" : `ran without ${countText(figure)} of its devices`}`,
      panel: HEALTH_SERIES,
    },
    "memory-uncorrected": {
      now: uncorrectedNow,
      past: ({ figure }) => uncorrectedText(figure),
      panel: HEALTH_SERIES,
    },
    "memory-corrected": {
      now: ({ figure }) => correctedText(figure, " lately"),
      past: ({ figure }) => correctedText(figure),
      panel: HEALTH_SERIES,
    },
    "sensor-hot": {
      now: sensorNow,
      past: ({ subject, figure }) => `${subject.sensor.name} was close to its limit${upTo(figure, degreesText)}`,
      panel: HEALTH_SERIES,
    },
    "memory-pressure": {
      now: pressureNow,
      past: ({ figure }) => `The server was short of memory: ${waitedForMemory(figure, "up to ")}`,
      panel: HEALTH_SERIES,
    },
    "service-down": {
      now: ({ subject }) => serviceText(subject, { past: false }),
      past: ({ subject }) => serviceText(subject, { past: true }),
      panel: SERVICES_PLACE,
    },
  };

  // Why a concern without an end is told in the words of the past, or null. They claim nothing
  // of now: those of the present take the last figures as if they were. So it is while the pause
  // file holds, and after that until what the concern is about was read again.
  function whyPast(concern, summary) {
    if (known(concern.endedAtS) !== null) return null;
    const held = heldWords(summary);
    if (held !== null) return `not read ${held.during}`;
    return awaitsReading(concern, summary) ? "not read again yet" : null;
  }

  function concernText(concern, summary = null, { missedPolls = 0 } = {}) {
    const texts = CONCERN_TEXTS[concern.kind];
    const why = whyPast(concern, summary);
    if (why !== null) return `${texts ? texts.past(concern) : "Something else needed a look"} · ${why}`;
    // A kind that only a newer server knows.
    if (!texts) return "Something else needs a look";
    return known(concern.endedAtS) === null ? texts.now(concern, summary, { missedPolls }) : texts.past(concern);
  }

  // The line on top and one sentence per concern, with the part it leads to where
  // there is one; null when the server does not
  // say, or has not answered for a while, and when the pause file holds and nothing was open
  // before. The times are the server's own; in such a pause, and until what it is about was
  // read again, a length would stand still.
  function watchLine(summary, { missedPolls = 0 } = {}) {
    const format = resolveFormat();
    const count = format.lookCount(summary, { missedPolls: missedPolls >= STALE_AFTER_MISSES ? missedPolls : 0 });
    if (count === null) return null;
    const { atMs, concerns } = summary.watch;
    return {
      text: format.lookText(count, summary),
      items: concerns.map((concern) => {
        const panel = CONCERN_TEXTS[concern.kind]?.panel;
        const what = concernText(concern, summary, { missedPolls });
        const text = whyPast(concern, summary) !== null ? what : `${what} · for ${heldText(atMs / 1000 - concern.beganAtS)}`;
        return { id: concern.id, text, ...(panel && { panel }) };
      }),
    };
  }

  function happeningText({ kind, unseen, run }) {
    const who = holderText(run, { short: true });
    const where = `${who} on ${run.cards.map((index) => `GPU ${index}`).join(", ")}`;
    if (kind === "run-began" && unseen) return `A run was already going: ${where} (it began while the processes on the cards were not read)`;
    if (kind === "run-began") return `A run began: ${where}`;
    const seconds = (run.endedUnseen ? run.lastSeenS : (known(run.endedAtS) ?? run.lastSeenS)) - countedFromS(run);
    if (!run.endedUnseen) return `A run ended after ${run.beganUnseen ? "at least " : ""}${heldText(seconds)}: ${who}`;
    return `A run ended unseen${seconds > 0 ? `, after at least ${heldText(seconds)}` : ""}: ${who}`;
  }

  // The events of a chosen time by what the page has of the range: what held or happened in it,
  // and of the stretches in which nothing was watched or read the part in it. The end of the
  // answer stays: by it the times are written.
  function eventsInTime(answer, time) {
    if (!answer || time === null) return answer;
    const { fromS, toS } = time;
    const cut = (stretches) =>
      stretches
        ?.filter((stretch) => stretch.toS > fromS && stretch.fromS < toS)
        .map((stretch) => ({ fromS: Math.max(stretch.fromS, fromS), toS: Math.min(stretch.toS, toS) }));
    return {
      ...answer,
      concerns: answer.concerns.filter(({ beganAtS, endedAtS }) => beganAtS <= toS && (known(endedAtS) ?? Infinity) >= fromS),
      happenings: answer.happenings.filter(({ atS }) => atS >= fromS && atS <= toS),
      unknown: cut(answer.unknown),
      holdersUnread: cut(answer.holdersUnread),
    };
  }

  // The range's concerns and happenings, the newest first; of one second in the
  // order of the answer. held: how long it held, or that it still does, or that nobody reads
  // now whether it does, or has read it again yet. detail: what a run used.
  function eventRows(answer, { rangeS, summary = null, missedPolls = 0 }) {
    if (!answer) return [];
    const range = { toS: answer.toS, rangeS };
    const still = (concern) => {
      if (whyPast(concern, summary) === null) return "still";
      return hostPauses(summary) ? "not read now" : "not read yet";
    };
    const concerns = answer.concerns.map((concern) => {
      const { id, beganAtS, endedAtS, endedUnseen } = concern;
      const length = endedUnseen ? "ended unseen" : heldText(endedAtS - beganAtS);
      const holds = known(endedAtS) === null;
      return { key: id, atS: beganAtS, what: concernText(concern, summary, { missedPolls }), held: holds ? still(concern) : length, detail: "" };
    });
    const happenings = answer.happenings.map((happening) => {
      const { id, atS, kind, run } = happening;
      const detail = kind === "run-ended" ? usageText(run) : "";
      return { key: id, atS, what: happeningText(happening), held: "–", detail };
    });
    return [...concerns, ...happenings]
      .sort((a, b) => b.atS - a.atS)
      .map(({ atS, ...row }) => ({ ...row, when: whenText(atS, range) }));
  }

  // The stretches in which only the holders were not read. Where nothing was watched
  // they were not either, and that is said already; what is left beside such a
  // stretch is no longer than its own ends are exact.
  function holdersOnlyUnread(answer, rangeS) {
    const exactS = rangeS <= 48 * 3600 ? 60 : 900;
    let left = answer?.holdersUnread ?? [];
    for (const { fromS, toS } of answer?.unknown ?? []) {
      left = left.flatMap((stretch) => {
        if (toS < stretch.fromS || fromS > stretch.toS) return [stretch];
        const parts = [{ fromS: stretch.fromS, toS: fromS }, { fromS: toS, toS: stretch.toS }];
        return parts.filter((part) => part.toS - part.fromS > exactS);
      });
    }
    return left;
  }

  const MAX_UNWATCHED = 3;
  function stretchesText(stretches, range) {
    const named = stretches
      .slice(-MAX_UNWATCHED)
      .map(({ fromS, toS }) => `from ${whenText(fromS, range)} to ${whenText(toS, range)}`);
    const more = stretches.length - named.length;
    if (more > 0) named.unshift(`${more} earlier ${more === 1 ? "time" : "times"}`);
    return listed(named);
  }

  // The time in which the monitor took no sample, and the time in which it did but
  // the holders were not read, which says something of the runs only: how the cards
  // were may be known, and a reader that is silent has a row of its own. A sentence
  // for each. A run that began or ended in such a time is told by the next list,
  // one that did both is not.
  function unwatchedText(answer, { rangeS }) {
    const range = { toS: answer?.toS, rangeS };
    const nothing = answer?.unknown ?? [];
    const holders = holdersOnlyUnread(answer, rangeS);
    const sentences = [];
    if (nothing.length > 0) sentences.push(`Nothing was watched ${stretchesText(nothing, range)}: what happened then is not known.`);
    if (holders.length > 0) {
      sentences.push(`The processes on the cards were not read ${stretchesText(holders, range)}: runs that began or ended then are told later or not at all.`);
    }
    return sentences.join(" ");
  }

  // The same in a few words, for the line that opens the list.
  function unwatchedMark(answer, { rangeS }) {
    if ((answer?.unknown ?? []).length > 0) return "not watched all the time";
    return holdersOnlyUnread(answer, rangeS).length > 0 ? "processes not read all the time" : "";
  }

  // Does the answer have other concerns without an end than the summary says hold
  // now? Not when the summary does not say.
  function eventsBehind(answer, summary) {
    const held = summary?.watch?.concerns;
    if (!answer || !Array.isArray(held)) return false;
    const open = new Set(answer.concerns.filter(({ endedAtS }) => known(endedAtS) === null).map(({ id }) => id));
    return open.size !== held.length || held.some(({ id }) => !open.has(id));
  }

  const HostMonitorData = {
    CARDS_PLACE,
    CARD_FIGURES,
    CARD_STYLES,
    CUT_TEXT,
    ENERGY_PANEL,
    ENGINE_PANEL,
    EXTRA_PANELS,
    FORMATS,
    FROM_RECORD,
    GROUP_PANELS,
    HEALTH_PANELS,
    HEALTH_SERIES,
    HOLDERS_PLACE,
    INCOMPLETE_TEXT,
    NAMELESS,
    NEVER_PAUSED,
    NO_FILTER,
    NOT_REPORTED,
    PANELS,
    RANGES,
    RECORDED_CUT_TEXT,
    SERVICES_PLACE,
    SUMMARY_STYLE,
    USUAL_FIGURE,
    USUAL_MODE,
    axisFor,
    barSpan,
    cardKey,
    cardStyle,
    cardsNow,
    cardsRest,
    chartInput,
    chunk,
    clockText,
    compareRuns,
    concernText,
    configurationKey,
    datedClock,
    energyEdges,
    energyPanel,
    engineLine,
    engineParts,
    enginePorts,
    engineRuns,
    eventRows,
    figureNamed,
    figureOf,
    figureShows,
    eventsBehind,
    eventsInTime,
    extraPanels,
    groupRows,
    groupsSentence,
    healthFacts,
    heldFigure,
    heldTimes,
    heldValue,
    heldWords,
    holderLine,
    holderName,
    holderParts,
    holderRows,
    holderText,
    holderUsage,
    hostPauses,
    inCapital,
    isCardPanel,
    isFiltered,
    isServerPanel,
    keysFor,
    known,
    knownFromText,
    legendFor,
    limitsFor,
    mergeHistories,
    modelLooks,
    modelNameOf,
    momentText,
    namedCard,
    nearestInTime,
    neededWhen,
    newestValue,
    panelForSeries,
    pauseCause,
    readUntil,
    readsEngines,
    recordNumbers,
    recordedName,
    recordedTimes,
    resolutionText,
    runBand,
    runKey,
    runRows,
    runTimes,
    runningText,
    sensorRows,
    shareOfRange,
    shortCards,
    shortModel,
    spanStepS,
    stateLine,
    steadyFigures,
    styleOf,
    tellsTokens,
    tellsUsage,
    tierFor,
    tiles,
    unheldState,
    unreadStretches,
    unsaidByReason,
    unwatchedMark,
    unwatchedText,
    usageFigures,
    valueAt,
    valueNow,
    watchLine,
    whyNotByRecord,
    withLabel,
  };

  if (typeof window !== "undefined") {
    window.HostMonitorData = HostMonitorData;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorData;
  }
})();
