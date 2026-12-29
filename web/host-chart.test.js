import { afterEach, describe, expect, test } from "bun:test";
import { createChart, planChart } from "./host-chart";

const COLORS = { text: "#aaaaaa", grid: "#333333", cursor: "#ffffff", limit: "#999999" };
const T = [1000, 1005, 1010, 1015];

const line = (index, overrides = {}) => ({
  key: `gpu.${index}.util`,
  label: `GPU ${index}`,
  color: `#11223${index}`,
  mark: "●",
  dash: null,
  width: 1.5,
  values: [10, 20, 30, 40],
  ...overrides,
});

const banded = (index, overrides = {}) =>
  line(index, { min: [5, 15, 25, 35], max: [15, 25, 35, 45], ...overrides });

const input = (overrides = {}) => ({
  width: 460,
  height: 180,
  t: T,
  series: [line(0)],
  yMin: 0,
  yMax: null,
  limits: [],
  format: (value) => `${value} W`,
  colors: COLORS,
  syncKey: null,
  highlight: null,
  ...overrides,
});

const yRange = (plan) => plan.options.scales.y.range();
// The lines a person sees, without the time and the edges of the bands.
const lines = (plan) => plan.options.series.filter((series) => series.width > 0);

describe("planChart", () => {
  test("one line: its data, colour, width and dash, drawn straight and without the library's legend or zoom", () => {
    const plan = planChart(input({ series: [line(0, { dash: [8, 4] })] }));
    expect(plan.data).toEqual([T, [10, 20, 30, 40]]);
    const { options } = plan;
    expect([options.width, options.height]).toEqual([460, 180]);
    expect(options.series.length).toBe(2);
    expect(options.series[1]).toMatchObject({
      label: "GPU 0",
      stroke: "#112230",
      width: 1.5,
      dash: [8, 4],
      alpha: 1,
      spanGaps: false,
    });
    expect(options.bands).toEqual([]);
    expect(options.legend).toEqual({ show: false });
    expect(options.cursor.drag).toEqual({ x: false, y: false, setScale: false });
  });

  test("four lines keep their order, colours and dash patterns", () => {
    const dashes = [null, [10, 5], [4, 4], [10, 4, 2, 4]];
    const plan = planChart(input({ series: dashes.map((dash, index) => line(index, { dash, values: [index, 1, 2, 3] })) }));
    expect(plan.data.length).toBe(5);
    expect(plan.data.slice(1).map((values) => values[0])).toEqual([0, 1, 2, 3]);
    expect(lines(plan).map((series) => series.stroke)).toEqual(["#112230", "#112231", "#112232", "#112233"]);
    expect(lines(plan).map((series) => series.dash)).toEqual([[], [10, 5], [4, 4], [10, 4, 2, 4]]);
  });

  test("dash patterns follow the screen's pixel ratio, which the library does not do itself", () => {
    const plan = planChart(input({ series: [line(0, { dash: [8, 4] })], pixelRatio: 2 }));
    expect(lines(plan)[0].dash).toEqual([16, 8]);
  });

  test("a series with minimum and maximum gets a band behind the lines, in its own colour at 9 %", () => {
    const plan = planChart(input({ series: [banded(0), line(1)] }));
    const [band] = plan.options.bands;
    expect(plan.options.bands.length).toBe(1);
    const [upper, lower] = band.series;
    expect(plan.data[upper]).toEqual([15, 25, 35, 45]);
    expect(plan.data[lower]).toEqual([5, 15, 25, 35]);
    expect(band.fill).toBe("rgb(17 34 48 / 0.09)");
    for (const edge of [upper, lower]) {
      expect(plan.options.series[edge].width).toBe(0);
      expect(plan.options.series[edge].spanGaps).toBe(false);
    }
    // Drawn first, so that no band covers a line.
    const firstLine = plan.options.series.findIndex((series) => series.width > 0);
    expect(Math.max(upper, lower)).toBeLessThan(firstLine);
    expect(plan.data.slice(firstLine)).toEqual([[10, 20, 30, 40], [10, 20, 30, 40]]);
    // The cursor marks the lines, not the edges.
    expect(plan.options.cursor.points.size(null, upper)).toBe(0);
    expect(plan.options.cursor.points.size(null, firstLine)).toBeGreaterThan(0);
    expect(plan.options.cursor.points.fill(null, firstLine + 1)).toBe("#112231");
  });

  test("a series with only one of the two edges has no band", () => {
    const plan = planChart(input({ series: [line(0, { max: [11, 21, 31, 41] })] }));
    expect(plan.options.bands).toEqual([]);
    expect(plan.data.length).toBe(2);
  });

  test("a band takes any CSS colour", () => {
    const fill = (color) => planChart(input({ series: [banded(0, { color })] })).options.bands[0].fill;
    expect(fill("#abc")).toBe("rgb(170 187 204 / 0.09)");
    expect(fill("rgb(1 2 3)")).toBe("color-mix(in srgb, rgb(1 2 3) 9%, transparent)");
  });

  test("a gap stays a gap: nulls reach the library as nulls, in the line and in the band", () => {
    const values = [10, null, null, 40];
    const plan = planChart(input({ series: [banded(0, { values, min: values, max: values })] }));
    expect(plan.data.slice(1)).toEqual([values, values, values]);
    expect(plan.options.series.slice(1).every((series) => series.spanGaps === false)).toBe(true);
  });

  // The library's own path runs on through a gap and is cut off beside it,
  // which leaves the first pixels of a line towards a reading beyond the gap.
  test("a line is made of straight segments and ends at a gap", () => {
    const real = globalThis.Path2D;
    globalThis.Path2D = class {
      steps = [];
      moveTo(x, y) {
        this.steps.push(["move", x, y]);
      }
      lineTo(x, y) {
        this.steps.push(["line", x, y]);
      }
    };
    try {
      const values = [10, 20, null, undefined, 30, 40];
      const plan = planChart(input({ t: [1, 2, 3, 4, 5, 6], series: [line(0, { values })] }));
      const plot = {
        data: plan.data,
        valToPos: (value, scale, canvas) => (canvas ? value * (scale === "x" ? 100 : 1) + 0.2 : null),
      };
      const path = plan.options.series[1].paths(plot, 1, 0, 5);
      expect(path.stroke.steps).toEqual([
        ["move", 100, 10],
        ["line", 200, 20],
        ["move", 500, 30],
        ["line", 600, 40],
      ]);
      expect([path.fill, path.clip]).toEqual([null, null]);
    } finally {
      globalThis.Path2D = real;
    }
  });

  test("the time axis spans the samples, and a minute around a single one", () => {
    const span = (t, min, max) => planChart(input({ t, series: [] })).options.scales.x.range(null, min, max);
    expect(span(T, 1000, 1015)).toEqual([1000, 1015]);
    // The library proposes about three years after a single sample.
    expect(span([1000], 1000, 86401000)).toEqual([970, 1030]);
    expect(span([], null, null)).toEqual([null, null]);
  });

  test("with a span of its own it has that, wherever the samples begin and end", () => {
    for (const t of [T, [1000], []]) expect(planChart(input({ t, series: [], span: [900, 1100] })).options.scales.x.range(null, 1000, 1015)).toEqual([900, 1100]);
  });

  test("a reading alone between two gaps is drawn as a point, nothing else is", () => {
    const pointsOf = (values) => {
      const plan = planChart(input({ series: [line(0, { values })] }));
      const { points } = plan.options.series[1];
      expect(points.show).toBe(false);
      return points.filter({ data: plan.data }, 1);
    };
    expect(pointsOf([10, 20, 30, 40])).toBeNull();
    expect(pointsOf([10, 20, null, 40])).toEqual([3]);
    expect(pointsOf([null, 20, null, null])).toEqual([1]);
    expect(pointsOf([0, null, 30, 40])).toEqual([0]);
  });

  test("an automatic top leaves a tenth of headroom above the highest reading", () => {
    expect(yRange(planChart(input({ series: [line(0, { values: [0, 50, 200, null] })] })))).toEqual([0, 220]);
    // The top of a band is a reading too.
    expect(yRange(planChart(input({ series: [banded(0, { max: [15, 25, 300, 45] })] })))).toEqual([0, 330]);
  });

  test("a limit above the data raises the top, a reading above the limit raises it further", () => {
    const limits = [{ value: 300, label: "Limit 300 W" }];
    expect(yRange(planChart(input({ limits })))).toEqual([0, 330]);
    const over = [line(0, { values: [290, 310, 400, 300] })];
    expect(yRange(planChart(input({ limits, series: over })))).toEqual([0, 440]);
  });

  test("a fixed top is kept, and still never cuts off a reading or a limit", () => {
    expect(yRange(planChart(input({ yMax: 100 })))).toEqual([0, 100]);
    expect(yRange(planChart(input({ yMax: 100, series: [line(0, { values: [10, 120, 30, 40] })] })))).toEqual([0, 120]);
    expect(yRange(planChart(input({ yMax: 100, limits: [{ value: 150, label: "Limit" }] })))).toEqual([0, 150]);
  });

  test("an automatic bottom stays near the readings and does not fall below zero for them", () => {
    const at = (values, overrides) => yRange(planChart(input({ yMin: null, series: [line(0, { values })], ...overrides })));
    expect(at([50, 60, 70, 60])).toEqual([48, 72]);
    expect(at([1, 60, 101, 60])).toEqual([0, 111]);
    // A limit far above does not become the bottom.
    expect(at([50, 60, 70, 60], { limits: [{ value: 90, label: "Slows down at 90 °C" }] })).toEqual([46, 94]);
  });

  test("the axis has a height without any reading, and with a flat line of zeros", () => {
    const none = [null, null, null, null];
    for (const values of [none, [0, 0, 0, 0]]) {
      for (const yMin of [0, null]) {
        expect(yRange(planChart(input({ yMin, series: [line(0, { values })] })))).toEqual([0, 1]);
      }
    }
    expect(yRange(planChart(input({ t: [], series: [] })))).toEqual([0, 1]);
  });

  test("limits are drawn after the lines as thin dashed lines with their labels, inside the axis only", () => {
    const limits = [
      { value: 90, label: "Limit 90 W" },
      { value: -5, label: "Below the axis" },
      { value: null, label: "Not reported" },
    ];
    const plan = planChart(input({ limits }));
    const drawn = [];
    const ctx = {
      canvas: { width: 920 },
      save: () => drawn.push(["save"]),
      restore: () => drawn.push(["restore"]),
      beginPath() {},
      setLineDash: (dash) => drawn.push(["dash", dash]),
      moveTo: (x, y) => drawn.push(["from", x, y]),
      lineTo: (x, y) => drawn.push(["to", x, y]),
      stroke() { drawn.push(["stroke", this.strokeStyle, this.lineWidth]); },
      fillText(text) { drawn.push(["text", text, this.fillStyle]); },
    };
    const [min, max] = yRange(plan);
    for (const hook of plan.options.hooks.draw) {
      hook({
        ctx,
        width: 460,
        bbox: { left: 100, top: 0, width: 800, height: 300 },
        scales: { y: { min, max } },
        valToPos: (value) => 300 - value,
      });
    }
    expect(drawn).toEqual([
      ["save"],
      ["dash", [8, 6]],
      ["from", 100, 210],
      ["to", 900, 210],
      ["stroke", "#999999", 2],
      ["text", "Limit 90 W", "#999999"],
      ["restore"],
    ]);
  });

  test("a highlighted line is 2.5 px, every other one is dimmed, and its band is stronger", () => {
    const series = [banded(0), banded(1), banded(2)];
    const plan = planChart(input({ series, highlight: "gpu.1.util" }));
    expect(lines(plan).map((item) => item.width)).toEqual([1.5, 2.5, 1.5]);
    const alphas = lines(plan).map((item) => item.alpha);
    expect(alphas[1]).toBe(1);
    expect(alphas[0]).toBeLessThan(0.5);
    expect(alphas[2]).toBe(alphas[0]);
    expect(plan.options.bands.map((band) => band.fill)).toEqual([
      "rgb(17 34 48 / 0.09)",
      "rgb(17 34 49 / 0.2)",
      "rgb(17 34 50 / 0.09)",
    ]);
    // The band of a dimmed line is dimmed with it.
    expect(plan.options.series[plan.options.bands[0].series[0]].alpha).toBe(alphas[0]);
  });

  test("a highlight makes no line thinner, and one that is not in this chart dims nothing", () => {
    expect(lines(planChart(input({ series: [line(0, { width: 3 })], highlight: "gpu.0.util" })))[0].width).toBe(3);
    const other = lines(planChart(input({ series: [line(0), line(1)], highlight: "gpu.7.util" })));
    expect(other.map(({ width, alpha }) => [width, alpha])).toEqual([[1.5, 1], [1.5, 1]]);
  });

  test("charts with one sync key share the moment under the cursor, not its height", () => {
    const { cursor } = planChart(input({ syncKey: "monitor" })).options;
    expect(cursor.sync).toEqual({ key: "monitor", setSeries: false, scales: ["x", null] });
    expect([cursor.x, cursor.y]).toEqual([true, false]);
    expect(planChart(input()).options.cursor.sync.key).toBeNull();
  });

  test("the axes: values through the given format, colours from the given ones", () => {
    const [x, y] = planChart(input()).options.axes;
    expect(y.values(null, [0, 50, 100])).toEqual(["0 W", "50 W", "100 W"]);
    expect(y.size(null, ["1200000 W"])).toBeGreaterThan(y.size(null, ["1200 W"]));
    expect(y.size(null, null)).toBeGreaterThan(0);
    // Charts that stand below each other can ask for the same least width.
    const wide = planChart(input({ axisWidth: 72 })).options.axes[1];
    expect([wide.size(null, ["0 W"]), wide.size(null, null)]).toEqual([72, 72]);
    expect(wide.size(null, ["1200000000 W"])).toBeGreaterThan(72);
    for (const axis of [x, y]) {
      expect([axis.stroke, axis.grid.stroke]).toEqual(["#aaaaaa", "#333333"]);
    }
  });

  test("the time axis reads in the browser's local time, with the day where a day begins", () => {
    const [x] = planChart(input()).options.axes;
    const at = (...parts) => new Date(2026, 0, ...parts).getTime() / 1000;
    expect(x.values(null, [at(2, 9, 5, 0), at(2, 9, 5, 30)], 0, 50, 30)).toEqual(["09:05:00", "09:05:30"]);
    expect(x.values(null, [at(2, 23, 0), at(3, 0, 0), at(3, 1, 0)], 0, 50, 3600)).toEqual(["23:00", "3 Jan", "01:00"]);
    expect(x.values(null, [at(2, 0, 0), at(3, 0, 0)], 0, 50, 86400)).toEqual(["2 Jan", "3 Jan"]);
  });

  test("the input is left as it was", () => {
    const given = input({ series: [banded(0)], limits: [{ value: 90, label: "Limit" }], highlight: "gpu.0.util" });
    const before = JSON.stringify(given);
    planChart(given);
    expect(JSON.stringify(given)).toBe(before);
  });
});

// A stand-in for the library: keeps what it was given and what was called.
function fakeLibrary() {
  const made = [];
  class FakePlot {
    constructor(options, data, el) {
      const { width, height, series, bands, scales, axes, hooks, cursor } = options;
      Object.assign(this, { options, data, el, width, height, series, bands, scales, axes, hooks });
      this.cursor = { ...cursor, idx: null };
      this.calls = [];
      made.push(this);
    }
    setData(data) {
      this.data = data;
      this.calls.push("setData");
    }
    setSize({ width, height }) {
      Object.assign(this, { width, height });
      this.calls.push("setSize");
    }
    redraw(...args) {
      this.calls.push(["redraw", ...args]);
    }
    destroy() {
      this.calls.push("destroy");
    }
    // What the library does when the shared cursor moves over this chart.
    moveCursor(idx) {
      this.cursor.idx = idx;
      for (const hook of this.hooks.setCursor) hook(this);
    }
  }
  return { FakePlot, made };
}

const TOKENS = {
  "--text": "#eeeeee",
  "--text-muted": "#888888",
  "--border": "#444444",
  "--chart-gpu-0": "#00ffff",
  "--font-ui": "Example Sans",
};

const without = ({ width, height, colors, ...rest }) => rest;
const read = (value) => (typeof value === "function" ? value() : value);

const realObserver = globalThis.ResizeObserver;
const realAdd = globalThis.addEventListener;
const realRemove = globalThis.removeEventListener;
afterEach(() => {
  globalThis.ResizeObserver = realObserver;
  globalThis.addEventListener = realAdd;
  globalThis.removeEventListener = realRemove;
});

function mount({ size = [460, 180], tokens = { ...TOKENS } } = {}) {
  const observers = [];
  globalThis.ResizeObserver = class {
    constructor(callback) {
      this.callback = callback;
      this.watched = [];
      observers.push(this);
    }
    observe(el) {
      this.watched.push(el);
    }
    disconnect() {
      this.watched = [];
    }
  };
  const el = { clientWidth: size[0], clientHeight: size[1] };
  const { FakePlot, made } = fakeLibrary();
  const moves = [];
  const chart = createChart({
    el,
    uPlot: FakePlot,
    readToken: (name) => tokens[name] ?? "",
    onCursor: (...args) => moves.push(args),
  });
  return { chart, el, made, moves, observers, tokens };
}

describe("createChart", () => {
  test("draws into the element at its size, with colours read from the tokens", () => {
    const { chart, el, made } = mount();
    expect(made.length).toBe(0);
    chart.setData(without(input({ series: [line(0, { color: "--chart-gpu-0" }), line(1)] })));
    expect(made.length).toBe(1);
    const [plot] = made;
    expect(plot.el).toBe(el);
    expect([plot.width, plot.height]).toEqual([460, 180]);
    expect(plot.series.slice(1).map((series) => series.stroke)).toEqual(["#00ffff", "#112231"]);
    expect(plot.axes.map((axis) => [axis.stroke, axis.grid.stroke])).toEqual([
      ["#888888", "#444444"],
      ["#888888", "#444444"],
    ]);
    expect(plot.axes[0].font).toBe("12px Example Sans");
  });

  test("new data is drawn by the same instance, with its new axis, limits and format", () => {
    const { chart, made } = mount();
    chart.setData(without(input()));
    const values = [100, 200, 300, null];
    chart.setData(without(input({ series: [line(0, { values })], format: (value) => `${value} °C` })));
    expect(made.length).toBe(1);
    const [plot] = made;
    expect(plot.calls.filter((call) => call === "setData").length).toBe(1);
    expect(plot.data).toEqual([T, values]);
    expect(plot.scales.y.range()).toEqual([0, 330]);
    chart.setData(without(input({ t: [1000], series: [line(0, { values: [1] })] })));
    expect(plot.scales.x.range(null, 1000, 86401000)).toEqual([970, 1030]);
    chart.setData(without(input({ series: [line(0, { values })], format: (value) => `${value} °C` })));
    expect(plot.axes[1].values(null, [50])).toEqual(["50 °C"]);
  });

  test("another line in the same place takes over its look without a new instance", () => {
    const { chart, made } = mount();
    chart.setData(without(input({ series: [line(0)] })));
    chart.setData(without(input({ series: [line(3, { width: 3, dash: [2, 2] })] })));
    expect(made.length).toBe(1);
    const [, drawn] = made[0].series;
    expect([drawn.label, read(drawn.stroke), drawn.width, drawn.dash]).toEqual(["GPU 3", "#112233", 3, [2, 2]]);
    expect(made[0].cursor.points.fill(null, 1)).toBe("#112233");
  });

  test("another number of lines, or bands where there were none, makes a new instance and ends the old one", () => {
    const { chart, made } = mount();
    chart.setData(without(input({ series: [line(0)] })));
    chart.setData(without(input({ series: [line(0), line(1)] })));
    expect(made.length).toBe(2);
    expect(made[0].calls.at(-1)).toBe("destroy");
    // Three plain lines and one line with its band both hand over three series.
    chart.setData(without(input({ series: [line(0), line(1), line(2)] })));
    chart.setData(without(input({ series: [banded(0)] })));
    expect(made.length).toBe(4);
    expect(made[3].bands.length).toBe(1);
  });

  test("a highlight changes the look only: no new instance and no new data", () => {
    const { chart, made } = mount();
    chart.setData(without(input({ series: [banded(0), banded(1)] })));
    const [plot] = made;
    const look = () => plot.series.filter((series) => series.width > 0).map(({ width, alpha }) => [width, alpha < 1]);
    chart.highlight("gpu.1.util");
    expect(look()).toEqual([[1.5, true], [2.5, false]]);
    expect(plot.bands.map((band) => read(band.fill))).toEqual(["rgb(17 34 48 / 0.09)", "rgb(17 34 49 / 0.2)"]);
    // The axes must be measured again: a plain redraw() cancels a pending
    // measurement of the library.
    expect(plot.calls).toEqual([["redraw", false, true]]);
    chart.highlight("gpu.1.util");
    expect(plot.calls.length).toBe(1);
    // It stays while new samples arrive, until it is taken back.
    const next = without(input({ series: [banded(0), banded(1)] }));
    delete next.highlight;
    chart.setData(next);
    expect(look()).toEqual([[1.5, true], [2.5, false]]);
    chart.highlight(null);
    expect(look()).toEqual([[1.5, false], [1.5, false]]);
    expect(made.length).toBe(1);
  });

  test("follows the size of its element, and does nothing when the size is the same", () => {
    const { chart, el, made, observers } = mount();
    chart.setData(without(input()));
    expect(observers[0].watched).toEqual([el]);
    observers[0].callback();
    expect(made[0].calls).toEqual([]);
    el.clientWidth = 900;
    observers[0].callback();
    expect([made[0].width, made[0].height]).toEqual([900, 180]);
    expect(made[0].calls).toContain("setSize");
    expect(made[0].calls).not.toContain("setData");
    expect(made.length).toBe(1);
  });

  test("a hidden element is drawn when it gets a size, with the newest data", () => {
    const { chart, el, made, observers } = mount({ size: [0, 0] });
    chart.setData(without(input()));
    expect(made.length).toBe(0);
    [el.clientWidth, el.clientHeight] = [460, 180];
    observers[0].callback();
    expect(made.length).toBe(1);
    // Hidden again, new samples, shown at the same size.
    [el.clientWidth, el.clientHeight] = [0, 0];
    observers[0].callback();
    chart.setData(without(input({ series: [line(0, { values: [1, 2, 3, 4] })] })));
    expect(made[0].calls).toEqual([]);
    [el.clientWidth, el.clientHeight] = [460, 180];
    observers[0].callback();
    expect(made[0].data).toEqual([T, [1, 2, 3, 4]]);
  });

  test("without a ResizeObserver it follows the window, until it is destroyed", () => {
    const listeners = new Set();
    globalThis.addEventListener = (type, fn) => listeners.add(`${type}`) && listeners.add(fn);
    globalThis.removeEventListener = (type, fn) => listeners.delete(`${type}`) && listeners.delete(fn);
    globalThis.ResizeObserver = undefined;
    const el = { clientWidth: 460, clientHeight: 180 };
    const { FakePlot, made } = fakeLibrary();
    const chart = createChart({ el, uPlot: FakePlot, readToken: () => "#888888" });
    chart.setData(without(input()));
    el.clientWidth = 700;
    expect([...listeners][0]).toBe("resize");
    [...listeners][1]();
    expect(made[0].width).toBe(700);
    chart.destroy();
    expect(listeners.size).toBe(0);
  });

  test("tells the time and the place under the shared cursor, once per sample", () => {
    const { chart, made, moves } = mount();
    chart.setData(without(input()));
    const [plot] = made;
    plot.moveCursor(null);
    expect(moves).toEqual([]);
    plot.moveCursor(2);
    plot.moveCursor(2);
    plot.moveCursor(0);
    plot.moveCursor(null);
    expect(moves).toEqual([[1010, 2], [1000, 0], [null, null]]);
  });

  test("the cursor under a moving time axis reports the new time at the same place", () => {
    const { chart, made, moves } = mount();
    chart.setData(without(input()));
    made[0].moveCursor(3);
    chart.setData(without(input({ t: T.map((time) => time + 5) })));
    made[0].moveCursor(3);
    expect(moves).toEqual([[1015, 3], [1020, 3]]);
  });

  test("tells where its time lies on the page, while something is drawn", () => {
    const { chart, made } = mount();
    expect(chart.timeAxis()).toBeNull();
    chart.setData(without(input()));
    const [plot] = made;
    plot.over = { getBoundingClientRect: () => ({ left: 50, width: 400 }) };
    Object.assign(plot.scales.x, { min: null, max: null });
    expect(chart.timeAxis()).toBeNull();
    Object.assign(plot.scales.x, { min: 1000, max: 1015 });
    expect(chart.timeAxis()).toEqual({ left: 50, width: 400, fromS: 1000, toS: 1015 });
    chart.destroy();
    expect(chart.timeAxis()).toBeNull();
  });

  test("after destroy nothing is drawn or watched any more", () => {
    const { chart, el, made, observers } = mount();
    chart.setData(without(input()));
    chart.destroy();
    expect(made[0].calls).toEqual(["destroy"]);
    expect(observers[0].watched).toEqual([]);
    el.clientWidth = 900;
    chart.setData(without(input()));
    chart.highlight("gpu.0.util");
    chart.resize();
    chart.destroy();
    expect(made.length).toBe(1);
    expect(made[0].calls).toEqual(["destroy"]);
  });
});
