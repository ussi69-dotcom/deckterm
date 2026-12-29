const { test, expect, describe } = require("bun:test");
const {
  TIMELINE_LIMIT,
  relativeDate,
  buildTimelineEntries,
  revPairForCommit,
} = require("./git-timeline.js");

// Sample /api/git/log?path= response shape (newest first), per backend.
const LOG = [
  {
    hash: "aaaaaaa",
    fullHash: "aaaaaaa1111111111111111111111111111aaaa",
    message: "third change",
    author: "Alice",
    date: "2026-06-16T10:00:00Z",
    graph: "*",
  },
  {
    hash: "bbbbbbb",
    fullHash: "bbbbbbb2222222222222222222222222222bbbb",
    message: "second change",
    author: "Bob",
    date: "2026-06-10T10:00:00Z",
    graph: "*",
  },
  {
    hash: "ccccccc",
    fullHash: "ccccccc3333333333333333333333333333cccc",
    message: "add file",
    author: "Carol",
    date: "2026-06-01T10:00:00Z",
    graph: "*",
  },
];

describe("buildTimelineEntries", () => {
  test("maps commits to display rows with full + short hash", () => {
    const rows = buildTimelineEntries(LOG);
    expect(rows.length).toBe(3);
    expect(rows[0].hash).toBe(LOG[0].fullHash);
    expect(rows[0].shortHash).toBe("aaaaaaa");
    expect(rows[0].message).toBe("third change");
    expect(rows[0].author).toBe("Alice");
    expect(typeof rows[0].relativeDate).toBe("string");
  });

  test("derives short hash from full hash when hash field missing", () => {
    const rows = buildTimelineEntries([
      { fullHash: "deadbeef0000000000000000000000000000beef", message: "x" },
    ]);
    expect(rows[0].shortHash).toBe("deadbee");
    expect(rows[0].hash).toBe("deadbeef0000000000000000000000000000beef");
  });

  test("handles empty / non-array input", () => {
    expect(buildTimelineEntries([])).toEqual([]);
    expect(buildTimelineEntries(null)).toEqual([]);
    expect(buildTimelineEntries(undefined)).toEqual([]);
  });
});

describe("revPairForCommit", () => {
  test("a commit diffs against the previous (older) revision", () => {
    const rows = buildTimelineEntries(LOG);
    const pair = revPairForCommit(rows[0], rows[1]);
    expect(pair.ref).toBe(LOG[0].fullHash);
    expect(pair.prevRef).toBe(LOG[1].fullHash);
  });

  test("the last row diffs against the commit's parent, however long the list is", () => {
    for (const count of [1, 3, TIMELINE_LIMIT]) {
      const rows = buildTimelineEntries(Array.from({ length: count }, (_, i) => ({ hash: `c${i}` })));
      const last = `c${count - 1}`;
      expect(revPairForCommit(rows.at(-1), undefined)).toEqual({ ref: last, prevRef: `${last}~1` });
    }
  });
});

describe("relativeDate", () => {
  test("empty / invalid input -> empty string", () => {
    expect(relativeDate("")).toBe("");
    expect(relativeDate(null)).toBe("");
    expect(relativeDate("not-a-date")).toBe("");
  });

  test("recent date -> today", () => {
    expect(relativeDate(new Date().toISOString())).toBe("today");
  });

  test("days / weeks / months ago", () => {
    const ago = (days) => new Date(Date.now() - days * 86400000).toISOString();
    expect(relativeDate(ago(1))).toBe("yesterday");
    expect(relativeDate(ago(3))).toBe("3d ago");
    expect(relativeDate(ago(14))).toBe("2w ago");
    expect(relativeDate(ago(60))).toBe("2mo ago");
  });
});
