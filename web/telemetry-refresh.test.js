import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FALLBACK_POLL_MS,
  HIDDEN_POLL_MS,
  NO_SIGNAL_POLL_MS,
  OUTPUT_REFRESH_DELAY_MS,
  OUTPUT_REFRESH_MIN_GAP_MS,
  applyTelemetryRows,
  createTelemetryRefreshScheduler,
} from "./telemetry-refresh.js";

// A fake clock with timers, so the schedule runs without a browser.
function harness({ hidden = false, signal = true } = {}) {
  let clock = 100_000;
  let nextId = 1;
  const timeouts = new Map();
  const intervals = new Map();
  const state = { hidden, signal, inFlight: false, lastStart: 0, starts: [] };
  const scheduler = createTelemetryRefreshScheduler({
    refresh: () => {
      if (state.inFlight) return;
      state.lastStart = clock;
      state.starts.push(clock);
    },
    isRefreshing: () => state.inFlight,
    lastRefreshAt: () => state.lastStart,
    isHidden: () => state.hidden,
    hasSignalChannel: () => state.signal,
    now: () => clock,
    timers: {
      setTimeout: (fn, ms) => {
        const id = nextId++;
        timeouts.set(id, { fn, at: clock + ms });
        return id;
      },
      clearTimeout: (id) => timeouts.delete(id),
      setInterval: (fn, ms) => {
        const id = nextId++;
        intervals.set(id, { fn, every: ms, next: clock + ms });
        return id;
      },
      clearInterval: (id) => intervals.delete(id),
    },
  });
  const advance = (ms) => {
    const end = clock + ms;
    for (;;) {
      let due = null;
      for (const [id, t] of timeouts) {
        if (t.at <= end && (!due || t.at < due.at)) due = { kind: "t", id, at: t.at };
      }
      for (const [id, t] of intervals) {
        if (t.next <= end && (!due || t.next < due.at)) due = { kind: "i", id, at: t.next };
      }
      if (!due) break;
      clock = due.at;
      if (due.kind === "t") {
        const t = timeouts.get(due.id);
        timeouts.delete(due.id);
        t.fn();
      } else {
        const t = intervals.get(due.id);
        t.next += t.every;
        t.fn();
      }
    }
    clock = end;
  };
  // A refresh happened just now, so the fallback is not due.
  state.lastStart = clock;
  return { scheduler, state, advance, now: () => clock };
}

test("output on a visible page: the first burst refreshes after 150 ms, as before", () => {
  const h = harness();
  h.advance(OUTPUT_REFRESH_MIN_GAP_MS);
  h.scheduler.onOutput();
  h.advance(OUTPUT_REFRESH_DELAY_MS - 1);
  expect(h.state.starts).toHaveLength(0);
  h.advance(1);
  expect(h.state.starts).toHaveLength(1);
});

test("continuous output refreshes at most once per 5 s, not once per burst", () => {
  const h = harness();
  h.advance(OUTPUT_REFRESH_MIN_GAP_MS);
  // One burst a second for a minute.
  for (let second = 0; second < 60; second++) {
    h.scheduler.onOutput();
    h.advance(1_000);
  }
  expect(h.state.starts.length).toBeGreaterThanOrEqual(11);
  expect(h.state.starts.length).toBeLessThanOrEqual(13);
  for (let i = 1; i < h.state.starts.length; i++) {
    expect(h.state.starts[i] - h.state.starts[i - 1]).toBeGreaterThanOrEqual(
      OUTPUT_REFRESH_MIN_GAP_MS,
    );
  }
});

test("a hidden page never refreshes for output", () => {
  const h = harness({ hidden: true });
  for (let second = 0; second < 25; second++) {
    h.scheduler.onOutput();
    h.advance(1_000);
  }
  expect(h.state.starts).toEqual([]);
});

test("a page hidden while an output refresh waits drops it", () => {
  const h = harness();
  h.advance(OUTPUT_REFRESH_MIN_GAP_MS);
  h.scheduler.onOutput();
  h.state.hidden = true;
  h.scheduler.onVisibilityChange();
  h.advance(OUTPUT_REFRESH_MIN_GAP_MS);
  expect(h.state.starts).toEqual([]);
  expect(h.scheduler.hasPendingOutputRefresh()).toBe(false);
});

test("becoming visible refreshes once at once", () => {
  const h = harness({ hidden: true });
  h.state.hidden = false;
  h.scheduler.onVisibilityChange();
  expect(h.state.starts).toEqual([h.now()]);
});

test("the change signal refreshes at once, visible or hidden", () => {
  const h = harness({ hidden: true });
  h.scheduler.onSignal();
  expect(h.state.starts).toEqual([h.now()]);
  h.state.hidden = false;
  h.advance(10);
  h.scheduler.onSignal();
  expect(h.state.starts).toHaveLength(2);
});

test("a signal during a refresh in flight gets one more refresh after it", () => {
  const h = harness();
  h.state.inFlight = true;
  h.scheduler.onSignal();
  h.scheduler.onSignal();
  expect(h.state.starts).toEqual([]);
  h.state.inFlight = false;
  h.scheduler.refreshDone();
  expect(h.state.starts).toHaveLength(1);
  h.scheduler.refreshDone();
  expect(h.state.starts).toHaveLength(1);
});

test("fallback poll: 15 s with an open socket, 5 s without, 30 s hidden", () => {
  expect(FALLBACK_POLL_MS).toBe(15_000);
  expect(NO_SIGNAL_POLL_MS).toBe(5_000);
  expect(HIDDEN_POLL_MS).toBe(30_000);
  const quiet = harness();
  quiet.scheduler.start();
  quiet.advance(60_000);
  expect(quiet.state.starts).toHaveLength(4);

  const noSocket = harness({ signal: false });
  noSocket.scheduler.start();
  noSocket.advance(60_000);
  expect(noSocket.state.starts).toHaveLength(12);

  const hidden = harness({ hidden: true });
  hidden.scheduler.start();
  hidden.advance(60_000);
  expect(hidden.state.starts).toHaveLength(2);
});

test("any refresh restarts the fallback wait", () => {
  const h = harness();
  h.scheduler.start();
  h.advance(10_000);
  h.scheduler.onSignal();
  h.advance(14_000);
  expect(h.state.starts).toHaveLength(1);
  h.advance(1_000);
  expect(h.state.starts).toHaveLength(2);
  h.scheduler.stop();
  h.advance(60_000);
  expect(h.state.starts).toHaveLength(2);
});

test("one poll redraws the tabs once, not once per terminal", () => {
  const terminals = new Map([
    ["a", { id: "a" }],
    ["b", { id: "b" }],
    ["c", { id: "c" }],
  ]);
  const applied = [];
  let renders = 0;
  const count = applyTelemetryRows({
    terminals,
    rows: [{ id: "a" }, { id: "c" }, { id: "other" }, null],
    applyRow: (terminal, id, row) => applied.push([terminal.id, id, row.id]),
    render: () => {
      renders += 1;
    },
  });
  expect(count).toBe(2);
  expect(applied).toEqual([
    ["a", "a", "a"],
    ["c", "c", "c"],
  ]);
  expect(renders).toBe(1);
});

// The page wiring in app.js (no browser here): output and the signal go
// through the scheduler, and the poll applies its rows without a redraw per
// terminal.
const app = readFileSync(join(import.meta.dir, "app.js"), "utf8");
const index = readFileSync(join(import.meta.dir, "index.html"), "utf8");

test("app.js hands output and the change signal to the scheduler", () => {
  expect(app).not.toContain("this.queueTelemetryRefresh();");
  expect(app.match(/this\.noteTerminalOutput\(\);/g)?.length).toBe(2);
  expect(app).toContain("this.telemetryScheduler.onSignal()");
  expect(app).toContain("this.telemetryScheduler.refreshDone()");
});

test("the poll applies rows with render: false and redraws once", () => {
  const start = app.indexOf("  async refreshTerminalTelemetry() {");
  const body = app.slice(start, app.indexOf("\n  getWorkspaceTerminals(", start));
  expect(body).toContain("applyTelemetryRows");
  expect(body).toContain("{ render: false }");
  expect(body.match(/this\.updateTabGroups\(\)/g)?.length ?? 0).toBe(1);
});

test("index.html loads the module before app.js", () => {
  const moduleAt = index.indexOf('src="/telemetry-refresh.js');
  expect(moduleAt).toBeGreaterThan(0);
  expect(moduleAt).toBeLessThan(index.indexOf('src="/app.js'));
});
