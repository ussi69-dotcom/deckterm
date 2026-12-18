import { describe, expect, test } from "bun:test";

const {
  EARLIER_ROWS_MAX,
  captureTerminalText,
  keepNewest,
} = require("./terminal-text-snapshot.js");

// A small stand-in for xterm's public buffer: each row is a string padded to
// the terminal width, and a row written as { text, wrapped: true } is a
// wrapped continuation of the row above it.
function fakeTerminal(rowSpecs, { cols = 10, rows = 4, viewportY = null, type = "normal" } = {}) {
  const lines = rowSpecs.map((spec) => {
    const text = typeof spec === "string" ? spec : spec.text;
    const isWrapped = typeof spec === "object" && Boolean(spec.wrapped);
    const padded = text + " ".repeat(Math.max(0, cols - text.length));
    return {
      isWrapped,
      translateToString(trimRight) {
        return trimRight ? padded.replace(/\s+$/u, "") : padded;
      },
    };
  });
  const baseY = Math.max(0, lines.length - rows);
  return {
    cols,
    rows,
    buffer: {
      active: {
        type,
        length: lines.length,
        baseY,
        viewportY: viewportY ?? baseY,
        getLine: (i) => lines[i],
      },
    },
  };
}

describe("captureTerminalText", () => {
  test("joins wrapped rows without a line break and keeps the full row's spaces", () => {
    const term = fakeTerminal(["echo abcde", { text: "fgh  ij   ", wrapped: true }, "$ "], {
      rows: 3,
    });
    const snap = captureTerminalText(term);
    expect(snap.text).toBe("echo abcdefgh  ij\n$");
    expect(snap.empty).toBe(false);
  });

  test("removes cell padding but keeps leading and inner spaces", () => {
    const snap = captureTerminalText(fakeTerminal(["  a  b", "c"], { rows: 2 }));
    expect(snap.text).toBe("  a  b\nc");
  });

  test("drops blank rows at the bottom of the screen", () => {
    const snap = captureTerminalText(fakeTerminal(["one", "", "two", "", "   "], { rows: 5 }));
    expect(snap.text).toBe("one\n\ntwo");
  });

  test("starts at the terminal's own scroll position", () => {
    const term = fakeTerminal(["r0", "r1", "r2", "r3", "r4", "r5"], { rows: 2, viewportY: 1 });
    expect(captureTerminalText(term).text).toBe("r1\nr2");
  });

  test("adds earlier rows from the scrollback above the view, newest last", () => {
    const term = fakeTerminal(["r0", "r1", "r2", "r3", "r4"], { rows: 2 });
    const snap = captureTerminalText(term, { earlierRows: 2 });
    expect(snap.text).toBe("r1\nr2\nr3\nr4");
    expect(snap.earlierRowsIncluded).toBe(2);
    const all = captureTerminalText(term, { earlierRows: 100 });
    expect(all.earlierRowsIncluded).toBe(3);
  });

  test("adds at most 500 earlier rows", () => {
    const rows = Array.from({ length: 700 }, (_, i) => "row" + i);
    const snap = captureTerminalText(fakeTerminal(rows, { rows: 4 }), { earlierRows: 10000 });
    expect(snap.earlierRowsIncluded).toBe(EARLIER_ROWS_MAX);
    expect(snap.text.split("\n").length).toBe(504);
    expect(snap.text.split("\n")[0]).toBe("row196");
  });

  test("never adds earlier rows on the alternate screen", () => {
    const term = fakeTerminal(["a", "b", "c"], { rows: 2, type: "alternate" });
    const snap = captureTerminalText(term, { earlierRows: 500 });
    expect(snap.alternate).toBe(true);
    expect(snap.earlierRowsIncluded).toBe(0);
    expect(snap.text).toBe("b\nc");
  });

  test("the cap keeps the newest lines and says so", () => {
    const term = fakeTerminal(["old line", "middle", "newest"], { rows: 3 });
    const snap = captureTerminalText(term, { maxChars: 15 });
    expect(snap.truncated).toBe(true);
    expect(snap.text).toBe("middle\nnewest");
    expect(captureTerminalText(term).truncated).toBe(false);
  });

  test("an empty screen is empty", () => {
    const snap = captureTerminalText(fakeTerminal(["", "  ", ""], { rows: 3 }));
    expect(snap).toEqual({
      text: "",
      alternate: false,
      earlierRowsIncluded: 0,
      truncated: false,
      empty: true,
    });
    expect(captureTerminalText(null).empty).toBe(true);
  });

  test("wide characters and emoji stay whole", () => {
    const snap = captureTerminalText(fakeTerminal(["中文 ok", "🙂 done"], { rows: 2 }));
    expect(snap.text).toBe("中文 ok\n🙂 done");
  });
});

describe("keepNewest", () => {
  test("never starts on the second half of a surrogate pair", () => {
    const kept = keepNewest("🙂🙂🙂", 3);
    expect(kept.truncated).toBe(true);
    expect(kept.text).toBe("🙂");
  });

  test("leaves short text alone", () => {
    expect(keepNewest("abc", 10)).toEqual({ text: "abc", truncated: false });
  });
});
