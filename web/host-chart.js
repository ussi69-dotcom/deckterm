// The charts of the Monitor: the only file that talks to the chart library
// (uPlot, web/assets/uplot-*.iife.min.js). planChart says what the library is
// given, without touching the page; createChart keeps one chart in one element.
// Design: docs/plans/2026-12-22-host-monitor-view-design.md.
//
// A reading that is missing is null and stays a gap; nothing is joined over it.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  const HIGHLIGHT_WIDTH = 2.5;
  const DIMMED_ALPHA = 0.3;
  const BAND_ALPHA = 0.09;
  const BAND_ALPHA_HIGHLIGHT = 0.2;
  // The room an automatic axis leaves above the highest reading or limit.
  const HEADROOM = 0.1;
  const CURSOR_POINT_PX = 7;
  const LONE_POINT_PX = 4;
  // Seconds shown on each side of the only sample there is.
  const LONE_SAMPLE_S = 30;
  const DAY_S = 86400;
  const FONT_PX = 12;
  const AXIS_PX = 40;
  const FALLBACK_FAMILY = "system-ui, sans-serif";
  const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

  const known = (value) => typeof value === "number" && Number.isFinite(value);

  // The card colours are hex tokens; any other CSS colour is mixed by the
  // browser.
  function withAlpha(color, alpha) {
    const hex = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(color)?.[1];
    if (!hex) return `color-mix(in srgb, ${color} ${Math.round(alpha * 100)}%, transparent)`;
    const full = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
    const parts = [0, 2, 4].map((at) => parseInt(full.slice(at, at + 2), 16));
    return `rgb(${parts.join(" ")} / ${alpha})`;
  }

  // [bottom, top] of the vertical axis. A fixed end is kept unless a reading
  // or a limit lies beyond it: a chart never cuts one off.
  function yRange({ series, limits, yMin, yMax }) {
    let lowest = null;
    let highest = null;
    for (const { values, min, max } of series) {
      for (const list of [values, min, max]) {
        for (const value of list || []) {
          if (!known(value)) continue;
          if (lowest === null || value < lowest) lowest = value;
          if (highest === null || value > highest) highest = value;
        }
      }
    }
    for (const { value } of limits) {
      if (highest === null || value > highest) highest = value;
    }
    const floor = known(yMin) ? Math.min(yMin, lowest ?? yMin) : (lowest ?? 0);
    const ceiling = Math.max(highest ?? floor, floor);
    const span = ceiling - floor;
    const room = span > 0 ? span * HEADROOM : Math.max(Math.abs(ceiling) * HEADROOM, 1);
    let bottom = floor;
    if (!known(yMin)) bottom = floor >= 0 ? Math.max(0, floor - room) : floor - room;
    const top = known(yMax) ? Math.max(yMax, ceiling) : ceiling + room;
    return [bottom, top > bottom ? top : bottom + 1];
  }

  const two = (number) => String(number).padStart(2, "0");

  // Labels of the time axis in the browser's own time zone: the time of day,
  // and the date where a day begins. stepS: seconds between two labels.
  function timeLabels(times, stepS) {
    return times.map((time) => {
      const date = new Date(time * 1000);
      const [hours, minutes, seconds] = [date.getHours(), date.getMinutes(), date.getSeconds()];
      if (stepS >= DAY_S || hours + minutes + seconds === 0) {
        return `${date.getDate()} ${MONTHS[date.getMonth()]}`;
      }
      const clock = `${two(hours)}:${two(minutes)}`;
      return stepS < 60 ? `${clock}:${two(seconds)}` : clock;
    });
  }

  // A line of straight segments that ends at a gap and starts anew after it.
  // The library's own path runs on through a gap and is cut off beside it,
  // which leaves the first pixels of a line towards the reading beyond.
  function linePath(plot, place, from, to) {
    const [times] = plot.data;
    const values = plot.data[place];
    const stroke = new Path2D();
    let drawing = false;
    for (let index = from; index <= to; index += 1) {
      if (values[index] == null) {
        drawing = false;
        continue;
      }
      const x = Math.round(plot.valToPos(times[index], "x", true));
      const y = Math.round(plot.valToPos(values[index], "y", true));
      if (drawing) stroke.lineTo(x, y);
      else stroke.moveTo(x, y);
      drawing = true;
    }
    return { stroke, fill: null, clip: null, band: null, gaps: null, flags: 0 };
  }

  // Places of the readings with a gap on both sides. A line needs two
  // readings, so without a point these would not be seen at all.
  function loneReadings(values) {
    const places = [];
    values.forEach((value, index) => {
      if (value != null && values[index - 1] == null && values[index + 1] == null) places.push(index);
    });
    return places.length > 0 ? places : null;
  }

  // Runs after the lines are drawn, in the canvas's own pixels.
  function drawLimits(plot, { limits, color, family }) {
    const { ctx, bbox } = plot;
    const { min, max } = plot.scales.y;
    const inside = limits.filter(({ value }) => value >= min && value <= max);
    if (inside.length === 0) return;
    const ratio = ctx.canvas.width / plot.width;
    ctx.save();
    ctx.strokeStyle = color;
    ctx.fillStyle = color;
    ctx.lineWidth = ratio;
    ctx.setLineDash([4 * ratio, 3 * ratio]);
    ctx.font = `${FONT_PX * ratio}px ${family}`;
    ctx.textAlign = "left";
    for (const { value, label } of inside) {
      const y = Math.round(plot.valToPos(value, "y", true));
      ctx.beginPath();
      ctx.moveTo(bbox.left, y);
      ctx.lineTo(bbox.left + bbox.width, y);
      ctx.stroke();
      // Above the line, or below it when the top of the chart is too near.
      const above = y - bbox.top >= (FONT_PX + 4) * ratio;
      ctx.textBaseline = above ? "bottom" : "top";
      ctx.fillText(label, bbox.left + 4 * ratio, y + (above ? -2 : 3) * ratio);
    }
    ctx.restore();
  }

  // The library draws its cursor line with a colour of its own stylesheet.
  function paintCursor(plot, color) {
    const cursorLine = plot.over?.querySelector(".u-cursor-x");
    if (cursorLine) cursorLine.style.borderRightColor = color;
  }

  // Everything the library is given for one chart: { options, data }. The
  // edges of the bands come before the lines, so no band covers a line.
  //   fontFamily, pixelRatio: optional, for the canvas.
  //   axisWidth: optional, the least width of the vertical axis with its labels.
  //   span: optional, [from, to] in seconds: the time axis, wherever the samples begin and end.
  function planChart(input) {
    const { width, height, t, series, format, colors } = input;
    const { syncKey = null, highlight = null, fontFamily = FALLBACK_FAMILY, pixelRatio = 1, axisWidth = AXIS_PX, span = null } = input;
    const limits = (input.limits || []).filter(({ value }) => known(value));
    // A line of another chart may be the highlighted one: nothing is dimmed.
    const highlighted = series.some(({ key }) => key === highlight) ? highlight : null;
    const alphaOf = ({ key }) => (highlighted === null || key === highlighted ? 1 : DIMMED_ALPHA);

    const banded = series.filter(({ min, max }) => min && max);
    const firstLine = 1 + banded.length * 2;
    const lineColor = (place) => series[place - firstLine]?.color ?? "transparent";
    const edge = (item, name) => ({
      label: `${item.label} ${name}`,
      width: 0,
      alpha: alphaOf(item),
      spanGaps: false,
      points: { show: false },
    });
    const range = yRange({ series, limits, yMin: input.yMin, yMax: input.yMax });
    const font = `${FONT_PX}px ${fontFamily}`;
    const axis = {
      stroke: colors.text,
      font,
      grid: { stroke: colors.grid, width: 1 },
      ticks: { stroke: colors.grid, width: 1, size: 4 },
    };

    const options = {
      width,
      height,
      legend: { show: false },
      select: { show: false },
      scales: {
        // The library would show about three years for a single sample.
        x: {
          time: true,
          range: (_plot, from, to) =>
            span ?? (t.length === 1 ? [t[0] - LONE_SAMPLE_S, t[0] + LONE_SAMPLE_S] : [from, to]),
        },
        y: { range: () => range },
      },
      axes: [
        {
          ...axis,
          size: 26,
          space: 64,
          values: (_plot, times, _axis, _space, stepS) => timeLabels(times, stepS),
        },
        {
          ...axis,
          space: 28,
          size: (_plot, labels) => Math.max(axisWidth, 14 + 7 * Math.max(0, ...(labels || []).map((label) => label.length))),
          values: (_plot, values) => values.map((value) => String(format(value))),
        },
      ],
      series: [
        {},
        ...banded.flatMap((item) => [edge(item, "maximum"), edge(item, "minimum")]),
        ...series.map((item) => ({
          label: item.label,
          stroke: item.color,
          width: item.key === highlighted ? Math.max(item.width, HIGHLIGHT_WIDTH) : item.width,
          dash: (item.dash || []).map((length) => length * pixelRatio),
          alpha: alphaOf(item),
          spanGaps: false,
          paths: linePath,
          points: {
            show: false,
            filter: (plot, place) => loneReadings(plot.data[place]),
            size: LONE_POINT_PX,
            width: 0,
            fill: item.color,
          },
        })),
      ],
      bands: banded.map((item, index) => ({
        series: [1 + index * 2, 2 + index * 2],
        fill: withAlpha(item.color, item.key === highlighted ? BAND_ALPHA_HIGHLIGHT : BAND_ALPHA),
      })),
      cursor: {
        x: true,
        y: false,
        drag: { x: false, y: false, setScale: false },
        points: {
          size: (_plot, place) => (place >= firstLine ? CURSOR_POINT_PX : 0),
          fill: (_plot, place) => lineColor(place),
          stroke: (_plot, place) => lineColor(place),
        },
        // Only the time is shared: the charts have different units.
        sync: { key: syncKey, setSeries: false, scales: ["x", null] },
      },
      hooks: {
        init: [(plot) => paintCursor(plot, colors.cursor)],
        draw: [(plot) => drawLimits(plot, { limits, color: colors.limit, family: fontFamily })],
      },
    };
    const data = [
      t,
      ...banded.flatMap(({ min, max }) => [max, min]),
      ...series.map(({ values }) => values),
    ];
    return { options, data };
  }

  // What an instance cannot take over later: which place holds which kind of
  // line, and the charts it shares its cursor with.
  function shapeOf({ series, bands, cursor }) {
    return JSON.stringify([series.length, bands.length, cursor.sync.key]);
  }

  // Gives a living instance the look and the axes of a new plan of the same
  // shape. The library turns colours into functions when it starts, and calls
  // them at every drawing.
  function adopt(plot, options) {
    const always = (value) => () => value;
    options.series.forEach((next, place) => {
      if (place === 0) return;
      const drawn = plot.series[place];
      const { label, width, dash, alpha } = next;
      Object.assign(drawn, { label, width, dash, alpha, stroke: always(next.stroke ?? null) });
      if (next.points.fill) drawn.points.fill = always(next.points.fill);
    });
    options.bands.forEach((band, index) => {
      plot.bands[index].fill = always(band.fill);
    });
    options.axes.forEach((next, index) => {
      const drawn = plot.axes[index];
      drawn.values = next.values;
      drawn.stroke = always(next.stroke);
      drawn.grid.stroke = always(next.grid.stroke);
      drawn.ticks.stroke = always(next.ticks.stroke);
    });
    plot.scales.x.range = options.scales.x.range;
    plot.scales.y.range = options.scales.y.range;
    Object.assign(plot.cursor.points, options.cursor.points);
    plot.hooks.draw = options.hooks.draw;
    options.hooks.init.forEach((hook) => hook(plot));
  }

  // One chart in el, which gives it its size (a hidden el is drawn when it is
  // shown). A colour of a series is a CSS colour or the name of a token.
  //   onCursor(timeSeconds | null, index | null): the shared cursor moved to
  //     another sample, or left.
  function createChart({
    el,
    uPlot = window.uPlot,
    readToken = (name) => getComputedStyle(el).getPropertyValue(name).trim(),
    onCursor,
  }) {
    let input = null;
    let highlighted = null;
    let plot = null;
    let shape = "";
    // Samples the instance has not been given yet.
    let fresh = false;
    let destroyed = false;
    let cursorTime = null;
    let cursorIndex = null;

    function plan(width, height) {
      const text = readToken("--text-muted");
      return planChart({
        ...input,
        width,
        height,
        series: input.series.map((item) => ({
          ...item,
          color: item.color.startsWith("--") ? readToken(item.color) || text : item.color,
        })),
        colors: { text, grid: readToken("--border"), cursor: readToken("--text"), limit: text },
        highlight: highlighted,
        fontFamily: readToken("--font-ui") || FALLBACK_FAMILY,
        pixelRatio: globalThis.devicePixelRatio || 1,
      });
    }

    function reportCursor({ cursor, data }) {
      const index = cursor.idx ?? null;
      const time = index === null ? null : (data[0][index] ?? null);
      if (time === cursorTime && index === cursorIndex) return;
      cursorTime = time;
      cursorIndex = index;
      onCursor?.(time, index);
    }

    function draw() {
      const { clientWidth: width, clientHeight: height } = el;
      if (destroyed || !input || !(width > 0 && height > 0)) return;
      const { options, data } = plan(width, height);
      const nextShape = shapeOf(options);
      if (!plot || nextShape !== shape) {
        plot?.destroy();
        options.hooks.setCursor = [reportCursor];
        plot = new uPlot(options, data, el);
        shape = nextShape;
        fresh = false;
        return;
      }
      adopt(plot, options);
      if (plot.width !== width || plot.height !== height) plot.setSize({ width, height });
      if (fresh) plot.setData(data);
      fresh = false;
      // Drawn once, after this script. The second argument has the axes
      // measured again: without it redraw() cancels that for the calls above.
      plot.redraw(false, true);
    }

    function setData(next) {
      input = next;
      fresh = true;
      if (next.highlight !== undefined) highlighted = next.highlight;
      draw();
    }

    function highlight(key) {
      if (key === highlighted) return;
      highlighted = key;
      draw();
    }

    function resize() {
      const same = plot && plot.width === el.clientWidth && plot.height === el.clientHeight;
      if (!same || fresh) draw();
    }

    // Where the lines are on the page and which time that is: { left, width } in its pixels and
    // { fromS, toS }; null while nothing is drawn.
    function timeAxis() {
      const { min, max } = plot?.scales.x ?? {};
      if (!plot?.over || !known(min) || !known(max)) return null;
      const { left, width } = plot.over.getBoundingClientRect();
      return { left, width, fromS: min, toS: max };
    }

    const observer = typeof ResizeObserver === "function" ? new ResizeObserver(resize) : null;
    if (observer) observer.observe(el);
    else globalThis.addEventListener?.("resize", resize);

    function destroy() {
      if (destroyed) return;
      destroyed = true;
      if (observer) observer.disconnect();
      else globalThis.removeEventListener?.("resize", resize);
      plot?.destroy();
      plot = null;
    }

    return { setData, highlight, resize, timeAxis, destroy };
  }

  const HostChart = { createChart, planChart };

  if (typeof window !== "undefined") {
    window.HostChart = HostChart;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = HostChart;
  }
})();
