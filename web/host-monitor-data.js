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

  const RANGES = [
    { label: "5 min", seconds: 300 },
    { label: "15 min", seconds: 900, initial: true },
    { label: "1 h", seconds: 3600 },
    { label: "6 h", seconds: 6 * 3600 },
    { label: "24 h", seconds: 24 * 3600 },
    { label: "7 d", seconds: 7 * 86400 },
    { label: "30 d", seconds: 30 * 86400 },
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

  // ---------------------------------------------------------------- ranges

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

  function valueAt(history, key, index) {
    return known(lineOf(history, key)?.avg[index]);
  }

  // Which step holds a line's newest value; null when the line ended earlier.
  function newestIndex(history, key) {
    const values = lineOf(history, key)?.avg ?? [];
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

  // series: the panel's name everywhere, and the toolbar figure that leads here. all / one: the value now for all cards and for one.
  // several: the word before a value of more than one card.
  const PANELS = [
    {
      series: "gpus.util",
      title: "GPU busy",
      sentence: "Share of time in which the card ran anything, however little.",
      format: percentText,
      together: "mean",
      several: "Mean ",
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
    // The sum; an engine that is not known may have written more. Holders that
    // share a page are each told its rate: it counts once for their port.
    now: ({ engines }) => {
      const byPort = new Map(enginesOf(engines).map(({ port, tokensOutPerS }) => [port, known(tokensOutPerS)]));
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

  const extraPanels = (summary) => (summary ? EXTRA_PANELS.filter((panel) => panel.told(summary)) : []);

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
  const panelForSeries = (series) => [...PANELS, ENGINE_PANEL, ...EXTRA_PANELS, ...Object.values(GROUP_PANELS)].find((panel) => panel.series === series) ?? null;

  function valueNow(panel, summary, mode) {
    if (!summary) return NOT_REPORTED;
    if (panel.now) return panel.now(summary);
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
  // does not say it; both only of the engines' lines, of EXTRA_PANELS and of
  // GROUP_PANELS.
  function linesOf(panel, { keys, history, summary, runs, volumes }) {
    if (panel === ENGINE_PANEL) return engineLines({ keys, history, summary, runs });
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
      return { key, card: null, label, title: label, ...serverLook(place) };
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

  // index: the step under the cursor, or null for the newest values, which a panel
  // with lineNow takes from the summary and the others from the history. span: the
  // lowest and highest value of that step where it covers several samples.
  // summary, runs: for the names of the engines. volumes: the filesystems the
  // keys are of; detail: what more there is to say of one now.
  function legendFor(panel, { keys, history, index = null, summary = null, runs = null, volumes = [] }) {
    const format = panel.pastFormat ?? panel.format;
    return linesOf(panel, { keys, history, summary, runs, volumes }).map(({ key, card, label, style, title = "", sample = "" }) => {
      const now = index === null ? panel.lineNow?.(summary, key) : null;
      const row = index ?? newestIndex(history, key);
      const line = lineOf(history, key);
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
        text: now?.text ?? format(row === null ? null : valueAt(history, key, row)),
        detail: now?.detail ?? "",
        span: low === high ? "" : `${panel.number?.(line.min[row]) ?? low} to ${high}`,
      };
    });
  }

  // A tenth of room above the highest reading and the highest limit of the
  // cards shown.
  function automaticTop(panel, { keys, history, summary, mode, top }) {
    const readings = keys.flatMap((key) => {
      const line = lineOf(history, key);
      return line?.max ?? line?.avg ?? [];
    });
    const limits = cardsOf(summary).flatMap((gpu) => limitsFor(panel, { summary, mode, highlighted: gpu.index }));
    const highest = [...readings, ...limits.map(({ value }) => value)].reduce(
      (most, value) => (known(value) !== null && value > most ? value : most),
      0,
    );
    if (highest === 0) return top;
    return Math.max(top ?? 0, Math.round(highest * 110) / 100);
  }

  // What createChart().setData() of web/host-chart.js takes for one panel.
  // top: the top its automatic axis had so far, which only grows; the result
  // holds the next one.
  function chartInput(panel, { keys, history, summary, runs = null, volumes = [], mode, highlighted = null, top = null }) {
    const { min: yMin, max } = axisFor(panel, { summary, mode });
    const nextTop = max === null ? automaticTop(panel, { keys, history, summary, mode, top }) : null;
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
      series: linesOf(panel, { keys, history, summary, runs, volumes }).map(({ key, label, style: { token, dash, width } }) => {
        const line = lineOf(history, key);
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
      syncKey: SYNC_KEY,
      highlight: highlighted === null ? null : cardKey(panel, highlighted),
    };
  }

  // ---------------------------------------------------------------- state

  // What the reading and the switch say, in the words of the window's header.
  // The states are those of the toolbar's GPU group (describeHostSummary).
  function stateLine(summary, { missedPolls = 0, nowMs = null } = {}) {
    const unanswered = missedPolls >= STALE_AFTER_MISSES;
    if (!summary) {
      const text = unanswered ? "The server does not answer. Trying again." : "Loading";
      return { kind: "loading", text, demo: false };
    }
    if (summary.provider === "none" && !unanswered) {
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
    if (state === "paused") return line("paused", "GPU sampling paused");
    if (state === "pausing") return line("pausing", "Pausing GPU sampling");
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
  // these figures, so a card they show in use is not called free either.
  function holderLine(holders, index, { missing = false, memoryUsedBytes = null, utilPercent = null } = {}) {
    if (holders === undefined) return null;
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

  // One per holder, in the order of their first card, so that a row keeps its
  // place whatever the order of the answer.
  function holderRows(holders) {
    return holdersOf(holders)
      .map((holder) => {
        const held = cardsHeld(holder);
        const sizes = held.map(({ memoryUsedBytes }) => known(memoryUsedBytes));
        const complete = sizes.length > 0 && !sizes.includes(null);
        const noContainer = holder.kind === "container" ? NOT_REPORTED : "–";
        // Both times are the server's: the browser's clock may differ.
        const startedAtS = known(holder.startedAtS);
        return {
          id: holder.id,
          who: holderName(holder),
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

  // ---------------------------------------------------------------- engines

  // The summary's engines field, by holder and port: absent from a server that
  // knows nothing of it, null when engines are not read and when the holders
  // are not known.
  const enginesOf = (engines) => (Array.isArray(engines) ? engines : []);
  const ENGINE_KEY = /^engine\.(\d+)\./;
  const HIGHEST_PORT = 65_535;
  // The ports of one history request.
  const MAX_PORTS = KEYS_PER_REQUEST;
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

  // One line per port that has something in the history. It is named after who
  // was on the port in the range, and looks like the first card of the holder
  // that is on it now; of lines of one colour each has a pattern of its own.
  function engineLines({ keys, history, summary, runs }) {
    const drawn = new Map();
    const lines = keys
      .filter((key) => lineOf(history, key)?.avg.some((value) => known(value) !== null))
      .map((key) => {
        const port = Number(ENGINE_KEY.exec(key)[1]);
        const holder = holderOnPort(summary, port);
        const [first] = holder ? cardsHeld(holder) : [];
        const look = first ? cardStyle(first.index) : { ...SERVER_STYLE, mark: "" };
        const place = drawn.get(look.token) ?? 0;
        drawn.set(look.token, place + 1);
        const patterns = patternsFrom(look.dash);
        const dash = patterns[place % patterns.length];
        const { short, full } = enginesOnPort(runs, port, holder);
        const more = full.length - MAX_NAMED;
        // An answer that was cut may lack older ones.
        const count = `${full.length}${runs?.truncated ? "+" : ""} engines`;
        return {
          key,
          card: null,
          port: `port ${port}`,
          name: short.length > 1 ? `port ${port} · ${count}` : (short[0] ?? null),
          title: full.slice(0, MAX_NAMED).join("; ") + (more > 0 ? ` and ${more} more` : ""),
          style: { ...look, dash },
          sample: dashSample(dash),
        };
      });
    return lines.map(({ port, name, ...line }) => {
      const alone = lines.filter((other) => other.name === name).length === 1;
      const named = alone ? name : `${name}, ${port}`;
      return { ...line, label: name === null ? port : named };
    });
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

  // ---------------------------------------------------------------- runs

  // HostRuns, the answer of /api/host/runs: a run is a holder from the first
  // list the monitor saw it in to the last. All times are the server's.
  const runsOf = (answer) => (Array.isArray(answer?.runs) ? answer.runs : []);
  // The holder's id alone may come back after a stretch nobody saw.
  const runKey = ({ id, firstSeenS }) => `${id}@${firstSeenS}`;
  // A start this little before the first sight is the time until the next list
  // was read.
  const FIRST_SIGHT_S = 60;
  const CUT_TEXT = "Not every run of this range is shown: choose a shorter range.";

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

  // What the band's text and the table say of a run's times. It began when its
  // holder says so, if that is before the monitor first saw it: the table of
  // holders counts from there too.
  function runTimes(run, answer, range) {
    const { state, toS } = endOfRun(run, answer, range);
    const beganS = Math.min(known(run.startedAtS) ?? run.firstSeenS, run.firstSeenS);
    // The end nobody saw came some time after the last sight.
    const least = state === "unseen" || state === "unread";
    // Of a run that began after the end of the range no length is known.
    const ahead = known(run.endedAtS) === null && beganS > range.toS;
    const seconds = (least ? run.lastSeenS : toS) - beganS;
    let length = ahead ? NOT_REPORTED : runningText(seconds);
    if (least && !ahead) length = seconds > 0 ? `at least ${seconds < 60 ? duration(seconds) : length}` : NOT_REPORTED;
    return {
      state,
      toS,
      length,
      began: whenText(beganS, range),
      firstSeen: run.firstSeenS - beganS > FIRST_SIGHT_S ? whenText(run.firstSeenS, range) : "",
      ended: whenText(least ? run.lastSeenS : toS, range),
    };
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
    const whole = lengthS < 300 ? `${Math.round(lengthS)} s` : runningText(lengthS);
    if (coveredS <= 0) return `none of ${whole}`;
    if (lengthS < 300) return `${Math.round(coveredS)} of ${whole}`;
    const inMinutes = coveredS >= 60 && lengthS < 3600;
    return `${inMinutes ? Math.floor(coveredS / 60) : runningText(coveredS)} of ${whole}`;
  }

  // The server counts from the monitor's first sight. A run that began earlier
  // (runTimes counts from there) has that time without figures as well.
  function usageOf(run) {
    const missedS = run.firstSeenS - (known(run.startedAtS) ?? run.firstSeenS);
    if (!run.usage || missedS <= FIRST_SIGHT_S) return run.usage;
    return { ...run.usage, lengthS: run.usage.lengthS + missedS };
  }

  function usageFigures(run) {
    const usage = run ? usageOf(run) : null;
    const covered = coveredText(usage ?? {});
    // Of a run whose end nobody saw the figures reach only to its last sight.
    const partly = covered !== "" || Boolean(run?.endedUnseen);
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
    if (full) parts.push(`mean power ${power}`, `hottest ${hottest}`);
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

  // Everything about a run, for its title and for a screen reader. full: also
  // every figure of what its cards did.
  function runText(run, answer, range, { full = false } = {}) {
    const { state, length, began, firstSeen, ended } = runTimes(run, answer, range);
    const lasted = length === NOT_REPORTED ? "" : `, for ${length}`;
    const times = {
      running: `Since ${began}${lasted}, still running.`,
      ended: `From ${began} to ${ended}${lasted}.`,
      unseen: `From ${began}, last seen ${ended}${lasted}, ended while nothing was read.`,
      unread: `From ${began}, last seen ${ended}${lasted}, nothing was read since.`,
    }[state];
    const sentences = [`${holderText(run)} on ${listed(run.cards.map((index) => `GPU ${index}`))}.`, times];
    // Before the rest, which a line that is too long may lose.
    const used = usageText(run, { full });
    if (used) sentences.push(used);
    const { wrote } = usageFigures(run);
    if (wrote) sentences.push(`Wrote ${wrote}.`);
    if (firstSeen) sentences.push(`First seen ${firstSeen}.`);
    if (run.firstSeenS < range.fromS) sentences.push("Began before this range.");
    return sentences.join(" ");
  }

  // One lane per card shown, with places in percent of the range. fromS, toS:
  // the range drawn, which is the charts' own; it may end a little after the
  // answer. row: runs that share a card at the same time lie below each other.
  function runBand(answer, { cards, rangeS, fromS = answer.fromS, toS = answer.toS, old = false }) {
    const range = { fromS, toS, rangeS, old };
    const runs = [...runsOf(answer)].sort((a, b) => a.firstSeenS - b.firstSeenS || (a.id < b.id ? -1 : 1));
    const unread = unreadStretches(answer, range).flatMap((stretch) => {
      const place = placeInRange(stretch.fromS, stretch.toS, range);
      if (!place || place.width === 0) return [];
      const [from, to] = [stretch.fromS, stretch.toS].map((atS) => whenText(atS, range));
      return [{ ...place, text: `Nothing was read from ${from} to ${to}.` }];
    });
    const lanes = cards.map((index) => {
      const rowEnds = [];
      const segments = runs.flatMap((run) => {
        if (!run.cards.includes(index)) return [];
        const end = endOfRun(run, answer, range);
        const open = known(run.endedAtS) === null;
        // An open run is there now, whatever the clock says of its beginning.
        const place = open && run.firstSeenS > toS ? { left: 100, width: 0 } : placeInRange(run.firstSeenS, end.toS, range);
        if (!place) return [];
        const free = rowEnds.findIndex((endS) => endS <= run.firstSeenS);
        const row = free === -1 ? rowEnds.length : free;
        // Nothing follows a run that has not ended.
        rowEnds[row] = open ? Infinity : end.toS;
        return [
          {
            key: runKey(run),
            ...place,
            row,
            state: end.state,
            before: run.firstSeenS < fromS,
            label: holderText(run, { short: true }),
            text: runText(run, answer, range),
          },
        ];
      });
      return { ...namedCard(index), rows: Math.max(1, rowEnds.length), segments, unread };
    });
    const note = answer.truncated ? CUT_TEXT : "";
    let empty = "";
    if (unread.length === 0 && lanes.every(({ segments }) => segments.length === 0)) {
      const elsewhere = runs.length > 0 && lanes.length === 1;
      empty = note || (elsewhere ? `No run on ${lanes[0].label} in this range` : "No run in this range");
    }
    return {
      lanes,
      fromText: whenText(fromS, range),
      toText: whenText(toS, range),
      unread: unread.length > 0,
      // Said beside the runs there are; empty is said in place of the lanes.
      note,
      empty,
    };
  }

  // -------------------------------------------------------------- energy

  // What the cards drew in the range (design:
  // docs/plans/2026-12-23-host-monitor-energy-design.md): arithmetic over the
  // lines the Power panel draws and the server's own line of all cards. The page
  // builds it of plain elements, so it is none of PANELS, which are charts.
  const ENERGY_PANEL = {
    series: "gpus.energy",
    title: "Energy",
    sentence:
      "An estimate from the cards' own power figures, which the Monitor records at its sampling pace, without the rest of the server; \"at least\" means that figures are missing: for more than a tenth of the time, or of one of the cards.",
    hint: 'Choose "Cards" above for each card\'s share.',
    apart: "The cards' figures need not add up to the total: not every card was read all the time.",
  };
  const NO_BARS_TEXT = "Choose 24 h for a bar per hour, 7 d or 30 d for a bar per day.";
  const TOO_FEW_TEXT = "Too few readings in this range for a figure.";
  const ALL_POWER = "gpus.power";
  const cardPower = (index) => `gpu.${index}.power`;
  // The two sums of all cards are the same up to this share of the larger one.
  const SAME_SHARE = 0.01;
  // For so many sampling intervals a step may wait for its first sample.
  const LATE_INTERVALS = 1.5;

  // Each card's line only where the charts have it too; the server's always.
  function energyKeys(cards, mode) {
    if (cards.length === 0) return [];
    return [...(mode === "cards" ? cards.map(cardPower) : []), ALL_POWER];
  }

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

  const sumOf = (values) => values.reduce((sum, value) => sum + value, 0);
  const lengthOf = (steps) => sumOf(steps.map(({ lengthS }) => lengthS));

  // A line on the steps of the range, as far as it counts for energy.
  //   figures: its figure in every step; a single one that is missing between two
  //   others came late, where a step is shorter than two intervals: their mean.
  //   counted: the same without the steps beside a gap, of which nobody knows how
  //   much was read. count: how many steps are time already; those behind them
  //   have just begun and wait for their first sample.
  function readLine({ avg }, steps, { stepS, endS, intervalS }) {
    const own = steps.map(({ i }) => known(avg[i]));
    let count = own.length;
    while (count > 0 && own[count - 1] === null && endS - steps[count - 1].atS < LATE_INTERVALS * intervalS) count -= 1;
    const isGap = (list, place) => place >= 0 && place < count && list[place] === null;
    const figures = own.map((figure, place) => {
      const late = figure === null && place > 0 && place < count - 1 && stepS < 2 * intervalS;
      if (!late || isGap(own, place - 1) || isGap(own, place + 1)) return figure;
      return (own[place - 1] + own[place + 1]) / 2;
    });
    const counted = figures.map((figure, place) => (isGap(figures, place - 1) || isGap(figures, place + 1) ? null : figure));
    return { figures, counted, count };
  }

  // All cards: in every step the server's line, which is the mean of what was read
  // at each sample, added up, and also has a card the page does not know of; the
  // sum of the cards' own lines only where the server's has no figure. differs: the
  // steps in which the two are not the same, so that something was not read all the
  // time.
  function readTogether(own, server, steps) {
    const sumAt = (column, place) => {
      const values = own.map((line) => line[column][place]).filter((value) => value !== null);
      return values.length > 0 ? sumOf(values) : null;
    };
    const serverAt = (place) => server?.figures[place] ?? null;
    return {
      counted: steps.map((_, place) => (serverAt(place) === null ? sumAt("counted", place) : server.counted[place])),
      count: Math.max(...own.map(({ count }) => count), server?.count ?? 0),
      differs: steps.map((_, place) => {
        const [sum, all] = [sumAt("figures", place), serverAt(place)];
        return sum !== null && all !== null && Math.abs(sum - all) > SAME_SHARE * Math.max(sum, all);
      }),
    };
  }

  // The energy of some steps over one line: null when none of them counts; least:
  // too few do for the whole to be told.
  function energyIn(steps, { counted, count }) {
    const passed = steps.filter(({ place }) => place < count);
    const read = passed.filter(({ place }) => counted[place] !== null);
    return {
      energyWh: read.length > 0 ? sumOf(read.map(({ place, lengthS }) => counted[place] * lengthS)) / 3600 : null,
      least: read.length > 0 && lengthOf(read) < COVERED_SHARE * lengthOf(passed),
    };
  }

  // The same of all cards: least also when one of them has too few.
  function energyTogether(steps, together, own) {
    const { energyWh, least } = energyIn(steps, together);
    const isShort = (line) => {
      const card = energyIn(steps, line);
      return card.least || (card.energyWh === null && steps.some(({ place }) => place < line.count));
    };
    const missing = least || own.some(isShort) || steps.some(({ place }) => together.differs[place]);
    return { energyWh, least: energyWh !== null && missing };
  }

  // The energy of the range, of each card and of its hours or days; null when the
  // history does not have the lines. cards: those to be told one by one; without
  // them, or while the history lacks one of their lines, the server's line stands
  // alone. toS: the moment the history is of, which the last step may reach past.
  //   buckets: { key, at, from, until, energyWh, least }: at is the clock where it
  //   begins; from and until are set where the range begins or ends inside it.
  //   differs: whether the cards' lines and the server's do in one of the steps.
  //   read: whether there is a figure at all, even one that does not count.
  function energyOver(history, { cards, rangeS, intervalMs, toS = Infinity, timeZone }) {
    const lines = cards.map((index) => lineOf(history, cardPower(index)));
    const each = lines.length > 0 && lines.every(Boolean);
    const all = lineOf(history, ALL_POWER);
    if ((!each && !all) || history.t.length === 0) return null;
    const { t, stepS } = history;
    const lastS = t.at(-1);
    const nowS = Math.max(lastS, Math.min(toS, lastS + stepS));
    const begun = t
      .map((atS, i) => ({ i, atS, lengthS: atS === lastS ? nowS - lastS : stepS }))
      .filter(({ lengthS }) => lengthS > 0)
      .map((step, place) => ({ ...step, place }));
    const timing = { stepS, endS: nowS, intervalS: intervalMs / 1000 };
    const own = each ? lines.map((line) => readLine(line, begun, timing)) : [];
    const server = all && readLine(all, begun, timing);
    const together = readTogether(own, server, begun);
    const steps = begun.slice(0, together.count);
    const found = {
      span: barSpan(rangeS),
      total: energyTogether(steps, together, own),
      cards: own.map((line, place) => ({ index: cards[place], ...energyIn(steps, line) })),
      buckets: [],
      differs: steps.some(({ place }) => together.differs[place]),
      read: [...own, server].some((line) => line?.figures.some((figure) => figure !== null)),
    };
    if (found.span === null || steps.length === 0) return found;

    const endS = steps.at(-1).atS + steps.at(-1).lengthS;
    const clock = wallClock(timeZone);
    // An hour by the moment it began, so that one that comes twice is two.
    const keyOf = (atS, { year, month, day, minute, second }) =>
      found.span === "day" ? `${day} ${month} ${year}` : Math.floor(atS) - Number(minute) * 60 - Number(second);
    const keyAt = (atS) => keyOf(atS, clock(atS));
    const buckets = new Map();
    for (const step of steps) {
      const at = clock(step.atS);
      const key = keyOf(step.atS, at);
      if (!buckets.has(key)) buckets.set(key, { key, at, from: null, until: null, steps: [] });
      buckets.get(key).steps.push(step);
    }
    const list = [...buckets.values()];
    const [first] = list;
    // The step before would be in it too.
    if (keyAt(t[0] - stepS) === first.key) first.from = first.at;
    if (keyAt(endS) === list.at(-1).key) list.at(-1).until = clock(endS);
    found.buckets = list.map(({ steps: inside, ...bucket }) => ({ ...bucket, ...energyTogether(inside, together, own) }));
    return found;
  }

  const amountOfEnergy = ({ energyWh, least }) => `${least ? "at least " : ""}${energyText(energyWh)}`;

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

  // The panel in words and heights: its value, a bar per hour or day (share: its
  // height in percent of the highest, null when nothing is known of it), a line
  // about the bars or in their place, and every card. null: the history has nothing
  // for it. known: whether there is a total; without one the line says why, or is
  // null when there are no readings either. apart: whether the cards' figures need
  // not add up to the total.
  function energyPanel(history, options) {
    const found = energyOver(history, options);
    if (!found) return null;
    const { span, total, cards, buckets } = found;
    const most = Math.max(...buckets.map(({ energyWh }) => energyWh ?? 0));
    const heightOf = (energyWh) => (energyWh > 0 ? Math.round((energyWh / most) * 100_000) / 1000 : 0);
    const bars = buckets.map((bucket, place) => {
      const { key, energyWh, least } = bucket;
      const unknown = energyWh === null;
      return {
        key,
        state: unknown ? "unknown" : least ? "least" : "known",
        share: unknown ? null : heightOf(energyWh),
        text: `${bucketText(span, bucket)}: ${unknown ? "not known" : amountOfEnergy(bucket)}`,
        label: bucketLabel(span, bucket, place, buckets.length),
      };
    });
    const whole = total.energyWh !== null && !total.least;
    let note = bars.length > 0 ? partsNote(span, buckets) : NO_BARS_TEXT;
    if (total.energyWh === null) note = found.read ? TOO_FEW_TEXT : null;
    return {
      value: `${whole ? "Total " : ""}${amountOfEnergy(total)}`,
      known: total.energyWh !== null,
      apart: total.energyWh !== null && found.differs,
      bars,
      note,
      cards: cards.map((card) => ({ ...namedCard(card.index), text: amountOfEnergy(card) })),
    };
  }

  // Of the segments of another lane the one nearest in time to this one: the
  // smallest distance, and of those that share its time the nearest middle.
  function nearestInTime(segments, { left, width }) {
    const apart = (other) => Math.max(0, other.left - left - width, left - other.left - other.width);
    const middle = (other) => Math.abs(other.left + other.width / 2 - left - width / 2);
    return [...segments].sort((a, b) => apart(a) - apart(b) || middle(a) - middle(b))[0];
  }

  // The runs that ended, the newest first.
  function runRows(answer, { rangeS, fromS = answer?.fromS, toS = answer?.toS }) {
    const range = { fromS, toS, rangeS };
    return runsOf(answer)
      .filter(({ endedAtS }) => known(endedAtS) !== null)
      .sort((a, b) => b.endedAtS - a.endedAtS || b.firstSeenS - a.firstSeenS || (a.id < b.id ? -1 : 1))
      .map((run) => {
        const { state, length, began, ended } = runTimes(run, answer, range);
        return {
          key: runKey(run),
          who: holderName(run),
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
        };
      });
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

  function waitingNow({ subject, figure }, summary) {
    const now = known(enginesOf(summary?.engines).find(({ port }) => port === subject.engine.port)?.requestsWaiting);
    const count = now ?? known(figure);
    const what = count === null ? "requests waiting" : `${now === null ? "up to " : ""}${waitingText(count)}`;
    return `${engineName(subject.engine)} has ${what} and writes nothing`;
  }

  // now: while it holds, with the summary's own figure where that is known, else
  // with the worst; past: once it is over.
  const CONCERN_TEXTS = {
    "card-hot": {
      now: hotNow,
      past: ({ subject, figure }) => `GPU ${subject.card} was hot${upTo(figure, degreesText)}`,
    },
    "card-gone": {
      now: ({ subject }) => `GPU ${subject.card} is gone`,
      past: ({ subject, noLongerExpected }) =>
        `GPU ${subject.card} was gone${noLongerExpected ? " and is no longer expected" : ""}`,
    },
    "reader-silent": {
      now: () => "The cards' reader is silent",
      past: () => "The cards' reader was silent",
    },
    "volume-full": {
      now: fullNow,
      past: ({ subject, figure }) =>
        known(figure) === null ? `${subject.volume} was full` : `${subject.volume} was up to ${fullText(figure)} full`,
    },
    "memory-low": {
      now: memoryNow,
      past: ({ figure }) =>
        `Memory was nearly used up${known(figure) === null ? "" : `: down to ${freeText(figure)} free`}`,
    },
    "engine-waiting": {
      now: waitingNow,
      past: ({ subject, figure }) =>
        `${engineName(subject.engine)} had ${known(figure) === null ? "requests waiting" : `up to ${waitingText(figure)}`} and wrote nothing`,
    },
  };

  function concernText(concern, summary = null) {
    const texts = CONCERN_TEXTS[concern.kind];
    // A kind that only a newer server knows.
    if (!texts) return "Something else needs a look";
    return known(concern.endedAtS) === null ? texts.now(concern, summary) : texts.past(concern);
  }

  // The line on top and one sentence per concern; null when the server does not
  // say, or has not answered for a while. The times are the server's own.
  function watchLine(summary, { missedPolls = 0 } = {}) {
    const format = resolveFormat();
    const count = format.lookCount(summary, { missedPolls: missedPolls >= STALE_AFTER_MISSES ? missedPolls : 0 });
    if (count === null) return null;
    const { atMs, concerns } = summary.watch;
    return {
      text: format.lookText(count),
      items: concerns.map((concern) => ({
        id: concern.id,
        text: `${concernText(concern, summary)} · for ${heldText(atMs / 1000 - concern.beganAtS)}`,
      })),
    };
  }

  function happeningText({ kind, unseen, run }) {
    const who = holderText(run, { short: true });
    const where = `${who} on ${run.cards.map((index) => `GPU ${index}`).join(", ")}`;
    if (kind === "run-began" && unseen) return `A run was already going: ${where} (it began while the holders were not read)`;
    if (kind === "run-began") return `A run began: ${where}`;
    const beganS = Math.min(known(run.startedAtS) ?? run.firstSeenS, run.firstSeenS);
    const seconds = (run.endedUnseen ? run.lastSeenS : (known(run.endedAtS) ?? run.lastSeenS)) - beganS;
    if (!run.endedUnseen) return `A run ended after ${heldText(seconds)}: ${who}`;
    return `A run ended unseen${seconds > 0 ? `, after at least ${heldText(seconds)}` : ""}: ${who}`;
  }

  // The range's concerns and happenings, the newest first; of one second in the
  // order of the answer. held: how long it held. detail: what a run used.
  function eventRows(answer, { rangeS, summary = null }) {
    if (!answer) return [];
    const range = { toS: answer.toS, rangeS };
    const concerns = answer.concerns.map((concern) => {
      const { id, beganAtS, endedAtS, endedUnseen } = concern;
      const length = endedUnseen ? "ended unseen" : heldText(endedAtS - beganAtS);
      const holds = known(endedAtS) === null;
      return { key: id, atS: beganAtS, what: concernText(concern, summary), held: holds ? "still" : length, detail: "" };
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
      sentences.push(`Who held the cards was not read ${stretchesText(holders, range)}: runs that began or ended then are told later or not at all.`);
    }
    return sentences.join(" ");
  }

  // The same in a few words, for the line that opens the list.
  function unwatchedMark(answer, { rangeS }) {
    if ((answer?.unknown ?? []).length > 0) return "not watched all the time";
    return holdersOnlyUnread(answer, rangeS).length > 0 ? "holders not read all the time" : "";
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
    CARD_STYLES,
    ENERGY_PANEL,
    ENGINE_PANEL,
    EXTRA_PANELS,
    FORMATS,
    GROUP_PANELS,
    PANELS,
    RANGES,
    SUMMARY_STYLE,
    axisFor,
    cardKey,
    cardStyle,
    cardsNow,
    chartInput,
    chunk,
    clockText,
    concernText,
    energyKeys,
    energyOver,
    energyPanel,
    engineLine,
    enginePorts,
    eventRows,
    eventsBehind,
    extraPanels,
    groupRows,
    groupsSentence,
    holderLine,
    holderRows,
    holderUsage,
    isCardPanel,
    isServerPanel,
    keysFor,
    legendFor,
    limitsFor,
    mergeHistories,
    momentText,
    nearestInTime,
    newestValue,
    panelForSeries,
    readsEngines,
    resolutionText,
    runBand,
    runRows,
    shareOfRange,
    stateLine,
    styleOf,
    tellsTokens,
    tellsUsage,
    tierFor,
    tiles,
    unwatchedMark,
    unwatchedText,
    valueAt,
    valueNow,
    watchLine,
  };

  if (typeof window !== "undefined") {
    window.HostMonitorData = HostMonitorData;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostMonitorData;
  }
})();
