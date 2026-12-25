import { test, expect } from "bun:test";
import { describeServerStats, heldAgeText, notShownLine, statLevel } from "./server-stats-format";

const GB = 1024 * 1024 * 1024;

test("statLevel uses warn/danger thresholds", () => {
  expect(statLevel(10)).toBe("");
  expect(statLevel(70)).toBe("warning");
  expect(statLevel(95)).toBe("danger");
  expect(statLevel(85, 80, 95)).toBe("warning");
  expect(statLevel(Number.NaN)).toBe("");
});

test("describeServerStats: short chip values plus exact tooltips", () => {
  const chips = describeServerStats({
    cpu: { usage: 4 },
    memory: {
      percent: 12,
      totalBytes: 64 * GB,
      availableBytes: 56 * GB,
    },
    disk: { percent: 79 },
  });
  expect(chips.map((c) => [c.id, c.label, c.value, c.level])).toEqual([
    ["cpu", "CPU", "4%", ""],
    ["ram", "RAM", "12%", ""],
    ["disk", "Disk", "79%", ""],
  ]);
  expect(chips[0].title).toBe("CPU: 4% busy");
  expect(chips[1].title).toBe(
    "Memory: 12% in use (8.0 GB of 64.0 GB; 56.0 GB available)",
  );
  expect(chips[2].title).toBe("Disk: 79% full");
});

test("describeServerStats: disk warns later than CPU/RAM; missing data shows --", () => {
  const chips = describeServerStats({
    cpu: { usage: 91 },
    memory: { percent: 75 },
    disk: { percent: 85 },
  });
  expect(chips.map((c) => c.level)).toEqual(["danger", "warning", ""]);
  expect(chips[1].title).toBe("Memory: 75% in use");

  const empty = describeServerStats(null);
  expect(empty.map((c) => c.value)).toEqual(["--%", "--%", "--%"]);
  expect(empty.every((c) => c.level === "")).toBe(true);
  expect(empty[0].title).toBe("CPU: no data yet");
});

test("describeServerStats: the disk warns past 90 %, where the host monitor calls a volume full, and is in danger from 95 %", () => {
  for (const [percent, level] of [
    [80, ""],
    [85, ""],
    [89, ""],
    // The share comes rounded up: a shown 90 can still be under the monitor's 90 %.
    [90, ""],
    [91, "warning"],
    [94, "warning"],
    [95, "danger"],
    [100, "danger"],
  ]) {
    const disk = describeServerStats({ disk: { percent } }).find(({ id }) => id === "disk");
    expect([percent, disk.level]).toEqual([percent, level]);
  }
});

test("heldAgeText: one unit, rounded down, and never a guess", () => {
  const S = 1000;
  const MIN = 60 * S;
  const H = 60 * MIN;
  const DAY = 24 * H;
  for (const [ageMs, text] of [
    [0, "0 s ago"],
    [42 * S + 999, "42 s ago"],
    [MIN - 1, "59 s ago"],
    [MIN, "1 min ago"],
    [252 * S, "4 min ago"],
    [H - 1, "59 min ago"],
    [3 * H + 59 * MIN, "3 h ago"],
    [DAY - 1, "23 h ago"],
    [DAY, "1 day ago"],
    [3 * DAY - 1, "2 days ago"],
    [null, "earlier"],
    [undefined, "earlier"],
    [Number.NaN, "earlier"],
  ]) {
    expect([ageMs, heldAgeText(ageMs)]).toEqual([ageMs, text]);
  }
});

// What the server answers while the host pauses reading: the last figures,
// all of them high enough for a warning colour.
const HELD = {
  cpu: { usage: 91 },
  memory: { percent: 75, totalBytes: 64 * GB, availableBytes: 16 * GB },
  disk: { percent: 96 },
  pausedBy: "host",
  ageMs: 252_000,
};

test("describeServerStats: in the host's pause the last figures, with their age and no level", () => {
  const chips = describeServerStats(HELD);
  expect(chips.map((c) => [c.id, c.value, c.level, c.old])).toEqual([
    ["cpu", "91%", "", true],
    ["ram", "75%", "", true],
    ["disk", "96%", "", true],
  ]);
  expect(chips.map((c) => c.title)).toEqual([
    "CPU: 91% busy, read 4 min ago. Paused by the host.",
    "Memory: 75% in use (48.0 GB of 64.0 GB; 16.0 GB available), read 4 min ago. Paused by the host.",
    "Disk: 96% full, read 4 min ago. Paused by the host.",
  ]);
  // The server's clock was set back: it does not know the age.
  expect(describeServerStats({ ...HELD, ageMs: null })[0].title).toBe(
    "CPU: 91% busy, read earlier. Paused by the host.",
  );
});

test("describeServerStats: a pause without figures says so, and never 0%", () => {
  const chips = describeServerStats({ pausedBy: "host", ageMs: null });
  expect(chips.map((c) => [c.value, c.level, c.old])).toEqual(Array(3).fill(["--%", "", true]));
  expect(chips.map((c) => c.title)).toEqual([
    "CPU: not known, as none was read before the pause. Paused by the host.",
    "Memory: not known, as none was read before the pause. Paused by the host.",
    "Disk: not known, as none was read before the pause. Paused by the host.",
  ]);
  const nulls = { cpu: { usage: null }, memory: { percent: null }, disk: { percent: null } };
  for (const stats of [nulls, { ...nulls, pausedBy: "host", ageMs: 1000 }]) {
    expect(describeServerStats(stats).map((c) => c.value)).toEqual(["--%", "--%", "--%"]);
  }
});

test("describeServerStats: only a pause that is certain is told as the host's", () => {
  for (const [pausedBy, reason] of [
    ["unchecked", "Paused: the pause file could not be checked."],
    ["first-look", "Not read yet: DeckTerm is looking for the pause file."],
    // A word this page does not know yet.
    ["another", "Paused."],
  ]) {
    const [cpu] = describeServerStats({ ...HELD, pausedBy });
    expect(cpu).toMatchObject({ title: `CPU: 91% busy, read 4 min ago. ${reason}`, level: "", old: true });
    const [none] = describeServerStats({ pausedBy, ageMs: null });
    expect(none.title).toBe(`CPU: not known, as none was read before the pause. ${reason}`);
  }
});

test("describeServerStats: every title of a pause is one line, which the toolbar needs", () => {
  for (const pausedBy of ["host", "unchecked", "first-look"]) {
    for (const stats of [{ ...HELD, pausedBy }, { ...HELD, pausedBy, ageMs: null }, { pausedBy, ageMs: null }]) {
      for (const { title } of describeServerStats(stats)) expect(title).not.toContain("\n");
    }
  }
});

test("describeServerStats: without pausedBy the figures are of now, as from an older server", () => {
  const { pausedBy: _pausedBy, ageMs: _ageMs, ...fresh } = HELD;
  const chips = describeServerStats(fresh);
  expect(chips.map((c) => [c.title, c.level, c.old])).toEqual([
    ["CPU: 91% busy", "danger", false],
    ["Memory: 75% in use (48.0 GB of 64.0 GB; 16.0 GB available)", "warning", false],
    ["Disk: 96% full", "danger", false],
  ]);
});

test("describeServerStats: a figure that the answer leaves out is not known, and no level speaks for it", () => {
  // A read that began before a pause and came back after it leaves out what it took before.
  const chips = describeServerStats({ cpu: {}, memory: {}, disk: {} });
  expect(chips.map((c) => [c.value, c.level, c.old])).toEqual(Array(3).fill(["--%", "", false]));
  expect(chips.map((c) => c.title)).toEqual(["CPU: no data yet", "Memory: no data yet", "Disk: no data yet"]);
  // One of them alone, beside figures of now.
  const mixed = describeServerStats({ cpu: {}, memory: { percent: 12 }, disk: { percent: 96 } });
  expect(mixed.map((c) => [c.value, c.level])).toEqual([["--%", ""], ["12%", ""], ["96%", "danger"]]);
});

test("notShownLine: one short line with the values that have no room", () => {
  expect(
    notShownLine([
      { label: "RAM", value: "2%" },
      { label: "Disk", value: "51%" },
    ]),
  ).toBe("Not shown here: RAM 2%, Disk 51%.");
  expect(notShownLine([])).toBe("");
  expect(notShownLine()).toBe("");
});
