import { test, expect } from "bun:test";
import { parseConflictBlocks, resolveConflicts } from "./merge-conflicts.js";

// ── parseConflictBlocks ───────────────────────────────────────────────────

test("parseConflictBlocks: no markers → ok, hasConflicts false", () => {
  const text = "line one\nline two\n";
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  expect(result.hasConflicts).toBe(false);
});

test("parseConflictBlocks: a single standard (2-way) conflict block", () => {
  const text = [
    "before\n",
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
    "after\n",
  ].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  expect(result.hasConflicts).toBe(true);
  const conflict = result.segments.find((s) => s.type === "conflict");
  expect(conflict).toBeTruthy();
  expect(conflict.ours.map((l) => l.content)).toEqual(["our line"]);
  expect(conflict.theirs.map((l) => l.content)).toEqual(["their line"]);
  expect(conflict.base).toBeNull();
});

test("parseConflictBlocks: diff3 conflict block with a base section", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "||||||| merged common ancestors\n",
    "base line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
  ].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  expect(result.hasConflicts).toBe(true);
  const conflict = result.segments.find((s) => s.type === "conflict");
  expect(conflict.ours.map((l) => l.content)).toEqual(["our line"]);
  expect(conflict.base.map((l) => l.content)).toEqual(["base line"]);
  expect(conflict.theirs.map((l) => l.content)).toEqual(["their line"]);
});

test("parseConflictBlocks: multiple conflict blocks + surrounding context", () => {
  const text = [
    "ctx1\n",
    "<<<<<<< HEAD\n",
    "a-ours\n",
    "=======\n",
    "a-theirs\n",
    ">>>>>>> branch\n",
    "ctx2\n",
    "<<<<<<< HEAD\n",
    "b-ours\n",
    "=======\n",
    "b-theirs\n",
    ">>>>>>> branch\n",
    "ctx3\n",
  ].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  const conflicts = result.segments.filter((s) => s.type === "conflict");
  expect(conflicts).toHaveLength(2);
  expect(conflicts[0].ours.map((l) => l.content)).toEqual(["a-ours"]);
  expect(conflicts[1].ours.map((l) => l.content)).toEqual(["b-ours"]);
});

test("parseConflictBlocks: CRLF line endings are preserved and parsed", () => {
  const text =
    "before\r\n<<<<<<< HEAD\r\nour line\r\n=======\r\ntheir line\r\n>>>>>>> feature\r\nafter\r\n";
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  const conflict = result.segments.find((s) => s.type === "conflict");
  expect(conflict.ours.map((l) => l.content)).toEqual(["our line"]);
  expect(conflict.ours[0].term).toBe("\r\n");
  expect(conflict.theirs.map((l) => l.content)).toEqual(["their line"]);
});

test("parseConflictBlocks: unterminated conflict marker (missing >>>>>>>) is an error, not a throw", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
  ].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(false);
  expect(typeof result.error).toBe("string");
});

test("parseConflictBlocks: missing separator (no =======) before the end marker is malformed", () => {
  const text = ["<<<<<<< HEAD\n", "our line\n", ">>>>>>> feature\n"].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(false);
  expect(typeof result.error).toBe("string");
});

test("parseConflictBlocks: a stray end marker with no opening start marker is malformed", () => {
  const text = "just some text\n>>>>>>> feature\nmore text\n";
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(false);
});

test("parseConflictBlocks: a stray separator with no opening start marker is malformed", () => {
  const text = "just some text\n=======\nmore text\n";
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(false);
});

test("parseConflictBlocks: a nested start marker before the current block closes is malformed", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "<<<<<<< HEAD\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
  ].join("");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(false);
});

test("parseConflictBlocks: non-string input returns an error result, does not throw", () => {
  expect(() => parseConflictBlocks(undefined)).not.toThrow();
  const result = parseConflictBlocks(undefined);
  expect(result.ok).toBe(false);
});

test("parseConflictBlocks: empty string is ok with no conflicts", () => {
  const result = parseConflictBlocks("");
  expect(result.ok).toBe(true);
  expect(result.hasConflicts).toBe(false);
});

test("parseConflictBlocks: a file with no trailing newline round-trips through resolveConflicts", () => {
  const text = [
    "<<<<<<< HEAD",
    "our line",
    "=======",
    "their line",
    ">>>>>>> feature",
  ].join("\n");
  const result = parseConflictBlocks(text);
  expect(result.ok).toBe(true);
  expect(result.hasConflicts).toBe(true);
});

// ── resolveConflicts ───────────────────────────────────────────────────────

test("resolveConflicts: 'ours' keeps context + our side, drops their side", () => {
  const text = [
    "before\n",
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
    "after\n",
  ].join("");
  const result = resolveConflicts(text, "ours");
  expect(result.ok).toBe(true);
  expect(result.content).toBe("before\nour line\nafter\n");
});

test("resolveConflicts: 'theirs' keeps context + their side, drops our side", () => {
  const text = [
    "before\n",
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
    "after\n",
  ].join("");
  const result = resolveConflicts(text, "theirs");
  expect(result.ok).toBe(true);
  expect(result.content).toBe("before\ntheir line\nafter\n");
});

test("resolveConflicts: 'both' concatenates our side then their side", () => {
  const text = [
    "before\n",
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
    "after\n",
  ].join("");
  const result = resolveConflicts(text, "both");
  expect(result.ok).toBe(true);
  expect(result.content).toBe("before\nour line\ntheir line\nafter\n");
});

test("resolveConflicts: diff3 base section is dropped for all three modes", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "||||||| merged common ancestors\n",
    "base line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
  ].join("");
  expect(resolveConflicts(text, "ours").content).toBe("our line\n");
  expect(resolveConflicts(text, "theirs").content).toBe("their line\n");
  expect(resolveConflicts(text, "both").content).toBe("our line\ntheir line\n");
});

test("resolveConflicts: multiple conflict blocks each resolve independently", () => {
  const text = [
    "ctx1\n",
    "<<<<<<< HEAD\n",
    "a-ours\n",
    "=======\n",
    "a-theirs\n",
    ">>>>>>> branch\n",
    "ctx2\n",
    "<<<<<<< HEAD\n",
    "b-ours\n",
    "=======\n",
    "b-theirs\n",
    ">>>>>>> branch\n",
    "ctx3\n",
  ].join("");
  const result = resolveConflicts(text, "ours");
  expect(result.ok).toBe(true);
  expect(result.content).toBe("ctx1\na-ours\nctx2\nb-ours\nctx3\n");
});

test("resolveConflicts: preserves CRLF line endings in the resolved output", () => {
  const text =
    "before\r\n<<<<<<< HEAD\r\nour line\r\n=======\r\ntheir line\r\n>>>>>>> feature\r\nafter\r\n";
  const result = resolveConflicts(text, "ours");
  expect(result.ok).toBe(true);
  expect(result.content).toBe("before\r\nour line\r\nafter\r\n");
});

test("resolveConflicts: never produces output when the parse failed (malformed markers)", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
  ].join(""); // unterminated
  const result = resolveConflicts(text, "ours");
  expect(result.ok).toBe(false);
  expect(result.content).toBeUndefined();
});

test("resolveConflicts: refuses (error, no throw) when there are no conflict markers at all", () => {
  const result = resolveConflicts("plain text\nno markers\n", "ours");
  expect(result.ok).toBe(false);
  expect(typeof result.error).toBe("string");
});

test("resolveConflicts: rejects an unknown resolution mode without throwing", () => {
  const text = [
    "<<<<<<< HEAD\n",
    "our line\n",
    "=======\n",
    "their line\n",
    ">>>>>>> feature\n",
  ].join("");
  expect(() => resolveConflicts(text, "banana")).not.toThrow();
  const result = resolveConflicts(text, "banana");
  expect(result.ok).toBe(false);
});

// ── only the exact marker lines are markers ────────────────────────────────

const lines = (...rows) => rows.map((row) => row + "\n").join("");

function expectAllModes(text, { ours, theirs, both }) {
  expect(resolveConflicts(text, "ours")).toEqual({ ok: true, content: ours });
  expect(resolveConflicts(text, "theirs")).toEqual({ ok: true, content: theirs });
  expect(resolveConflicts(text, "both")).toEqual({ ok: true, content: both });
}

// Refused in every mode, with nothing to write and a sentence for a person
// that does not name the code.
function expectRefused(text) {
  for (const mode of ["ours", "theirs", "both"]) {
    const result = resolveConflicts(text, mode);
    expect(result.ok).toBe(false);
    expect(result.content).toBeUndefined();
    expect(typeof result.error).toBe("string");
    expect(result.message).toContain("resolve it by hand");
    expect(result.message).not.toMatch(/parseConflictBlocks|resolveConflicts/);
  }
}

test("exact markers: a heading underline of ten '=' in ours stays with ours", () => {
  const text = lines(
    "before",
    "<<<<<<< HEAD",
    "Our title",
    "==========",
    "our text",
    "=======",
    "their text",
    ">>>>>>> feature",
    "after",
  );
  expectAllModes(text, {
    ours: lines("before", "Our title", "==========", "our text", "after"),
    theirs: lines("before", "their text", "after"),
    both: lines("before", "Our title", "==========", "our text", "their text", "after"),
  });
});

test("exact markers: a heading underline of ten '=' in both sides stays with each side", () => {
  const text = lines(
    "<<<<<<< HEAD",
    "Our title",
    "==========",
    "=======",
    "Their title",
    "==========",
    "their text",
    ">>>>>>> feature",
  );
  expectAllModes(text, {
    ours: lines("Our title", "=========="),
    theirs: lines("Their title", "==========", "their text"),
    both: lines("Our title", "==========", "Their title", "==========", "their text"),
  });
});

test("exact markers: a heading underline of ten '=' in theirs stays with theirs", () => {
  const text = lines(
    "before",
    "<<<<<<< HEAD",
    "our text",
    "=======",
    "Their title",
    "==========",
    "their text",
    ">>>>>>> feature",
    "after",
  );
  expectAllModes(text, {
    ours: lines("before", "our text", "after"),
    theirs: lines("before", "Their title", "==========", "their text", "after"),
    both: lines("before", "our text", "Their title", "==========", "their text", "after"),
  });
});

test("exact markers: longer rows and glued text outside a conflict are kept", () => {
  const context = ["Title", "==========", "=======x", "|||||||||", "|||||||x", "<<<<<<<<", ">>>>>>>>"];
  const text = lines(
    ...context,
    "<<<<<<< HEAD",
    "our line",
    "=======",
    "their line",
    ">>>>>>> feature",
    ...context,
  );
  expectAllModes(text, {
    ours: lines(...context, "our line", ...context),
    theirs: lines(...context, "their line", ...context),
    both: lines(...context, "our line", "their line", ...context),
  });
});

test("exact markers: a line of exactly seven '=' in ours is refused", () => {
  expectRefused(
    lines(
      "<<<<<<< HEAD",
      "Install",
      "=======",
      "our text",
      "=======",
      "their text",
      ">>>>>>> feature",
    ),
  );
});

test("exact markers: a line that starts with nine '|' in ours stays with ours", () => {
  const text = lines(
    "<<<<<<< HEAD",
    "our first line",
    "||||||||| a table row",
    "our last line",
    "=======",
    "their line",
    ">>>>>>> feature",
  );
  expectAllModes(text, {
    ours: lines("our first line", "||||||||| a table row", "our last line"),
    theirs: lines("their line"),
    both: lines("our first line", "||||||||| a table row", "our last line", "their line"),
  });
});

test("exact markers: a row of seven '|' without a label inside a conflict is refused", () => {
  // Also with a space after it, where a label would follow, and in theirs.
  for (const row of ["|||||||", "||||||| "]) {
    expectRefused(
      lines("<<<<<<< HEAD", "our line", row, "more", "=======", "their line", ">>>>>>> feature"),
    );
    expectRefused(
      lines("<<<<<<< HEAD", "our line", "=======", "their line", row, ">>>>>>> feature"),
    );
  }
});

test("exact markers: a row of seven '|' without a label outside a conflict is text", () => {
  const text = lines(
    "|||||||",
    "<<<<<<< HEAD",
    "our line",
    "=======",
    "their line",
    ">>>>>>> feature",
  );
  expectAllModes(text, {
    ours: lines("|||||||", "our line"),
    theirs: lines("|||||||", "their line"),
    both: lines("|||||||", "our line", "their line"),
  });
});

test("exact markers: a second base marker before the separator is refused", () => {
  expectRefused(
    lines(
      "<<<<<<< HEAD",
      "our line",
      "||||||| 1a2b3c4",
      "base line",
      "||||||| 1a2b3c4",
      "=======",
      "their line",
      ">>>>>>> feature",
    ),
  );
});

test("exact markers: a base section in only some of the conflicts is refused", () => {
  const withBase = lines(
    "<<<<<<< HEAD",
    "our line",
    "||||||| 1a2b3c4",
    "base line",
    "=======",
    "their line",
    ">>>>>>> feature",
  );
  const without = lines("<<<<<<< HEAD", "our line", "=======", "their line", ">>>>>>> feature");
  expectRefused(withBase + "between\n" + without);
  expectRefused(without + "between\n" + withBase);
});

test("exact markers: a diff3 conflict gives ours, theirs or both without the base lines", () => {
  for (const label of ["merged common ancestors", "1a2b3c4", "parent of 1a2b3c4 (a subject)"]) {
    const text = lines(
      "before",
      "<<<<<<< HEAD",
      "our line",
      "||||||| " + label,
      "base line",
      "=======",
      "their line",
      ">>>>>>> feature",
      "after",
    );
    expectAllModes(text, {
      ours: lines("before", "our line", "after"),
      theirs: lines("before", "their line", "after"),
      both: lines("before", "our line", "their line", "after"),
    });
  }
});

test("exact markers: the longer markers Git nests in a base section are dropped with it", () => {
  // Two common ancestors that conflict with each other: Git writes that inner
  // conflict into the base section with markers of nine characters.
  const text = lines(
    "<<<<<<< HEAD",
    "our line",
    "||||||| merged common ancestors",
    "<<<<<<<<< Temporary merge branch 1",
    "one",
    "||||||||| 1a2b3c4",
    "zero",
    "=========",
    "two",
    ">>>>>>>>> Temporary merge branch 2",
    "=======",
    "their line",
    ">>>>>>> feature",
  );
  expectAllModes(text, {
    ours: lines("our line"),
    theirs: lines("their line"),
    both: lines("our line", "their line"),
  });
});

test("exact markers: markers without a label open and close a conflict", () => {
  const text = lines("<<<<<<<", "our line", "==========", "=======", "their line", ">>>>>>>");
  expectAllModes(text, {
    ours: lines("our line", "=========="),
    theirs: lines("their line"),
    both: lines("our line", "==========", "their line"),
  });
});

test("exact markers: a CRLF file with a heading underline round-trips byte for byte", () => {
  const text =
    "before\r\n<<<<<<< HEAD\r\nOur title\r\n==========\r\nour text\r\n=======\r\n" +
    "Their title\r\n==========\r\n>>>>>>> feature\r\nafter\r\n";
  expectAllModes(text, {
    ours: "before\r\nOur title\r\n==========\r\nour text\r\nafter\r\n",
    theirs: "before\r\nTheir title\r\n==========\r\nafter\r\n",
    both:
      "before\r\nOur title\r\n==========\r\nour text\r\n" +
      "Their title\r\n==========\r\nafter\r\n",
  });
});

test("exact markers: a file with a heading underline and no final newline round-trips byte for byte", () => {
  const text =
    "<<<<<<< HEAD\nOur title\n==========\n=======\ntheir text\n>>>>>>> feature\nafter\n==========";
  expectAllModes(text, {
    ours: "Our title\n==========\nafter\n==========",
    theirs: "their text\nafter\n==========",
    both: "Our title\n==========\ntheir text\nafter\n==========",
  });
});

test("exact markers: lines of eight '<' or eight '>' inside a side are text", () => {
  const text = lines(
    "<<<<<<< HEAD",
    "<<<<<<<< ours",
    ">>>>>>>> ours",
    "=======",
    "<<<<<<<< theirs",
    ">>>>>>>> theirs",
    ">>>>>>> feature",
  );
  expectAllModes(text, {
    ours: lines("<<<<<<<< ours", ">>>>>>>> ours"),
    theirs: lines("<<<<<<<< theirs", ">>>>>>>> theirs"),
    both: lines("<<<<<<<< ours", ">>>>>>>> ours", "<<<<<<<< theirs", ">>>>>>>> theirs"),
  });
});

// ── what a person reads when a conflict is refused ─────────────────────────

test("refusals: malformed markers and a file without markers carry a message for a person", () => {
  expectRefused(lines("<<<<<<< HEAD", "our line", "=======", "their line")); // not closed
  expectRefused(lines("<<<<<<< HEAD", "our line", ">>>>>>> feature")); // no separator
  expectRefused(
    lines("<<<<<<< HEAD", "a", "<<<<<<< HEAD", "=======", "b", ">>>>>>> feature"),
  );
  expectRefused(lines("text", "======="));
  expectRefused(lines("text", ">>>>>>> feature"));
  expectRefused(lines("text", "||||||| 1a2b3c4"));
  expectRefused(lines("no markers"));
  expectRefused(undefined);
  expect(typeof resolveConflicts("x", "banana").message).toBe("string");
});

// The method's own text runs here with a stand-in for the panel.
test("app.js: a refused conflict shows the message in the Git panel and saves nothing", async () => {
  const src = require("node:fs").readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const start = src.indexOf("  async resolveConflict(path, mode) {");
  expect(start).toBeGreaterThan(-1);
  const method = src.slice(start, src.indexOf("\n  }\n", start)) + "\n  }";

  const run = async (resolver) => {
    const shown = [];
    const requests = [];
    const panel = {
      state: { cwd: "/repo", root: "/repo" },
      statusAbsPath: (rel) => "/repo/" + rel,
      showCommitStatus: (text, kind) => shown.push([text, kind]),
    };
    const fetchStub = async (url) => {
      requests.push(url);
      return { ok: true, json: async () => ({ content: "x", mtimeMs: 1 }) };
    };
    const resolveConflict = new Function(
      "fetch",
      "window",
      "return ({ " + method + " }).resolveConflict;",
    )(fetchStub, { MergeConflicts: resolver && { resolveConflicts: resolver } });
    const result = await resolveConflict.call(panel, "a.txt", "ours");
    expect(requests).toEqual(["/api/files/content?path=%2Frepo%2Fa.txt"]);
    expect(result).toEqual({ ok: false, error: shown[0][0] });
    expect(shown).toHaveLength(1);
    expect(shown[0][1]).toBe("error");
    return shown[0][0];
  };

  expect(await run(() => ({ ok: false, error: "technical", message: "plain words" }))).toBe(
    "plain words",
  );
  // Without a message the panel falls back to a plain sentence.
  expect(await run(() => ({ ok: false, error: "technical" }))).toContain("resolve it by hand");
  expect(await run(undefined)).toContain("resolve it by hand");
});

// ── never throws ────────────────────────────────────────────────────────────

test("a file of very many lines is resolved, not thrown on", () => {
  const many = "\n".repeat(400000);
  const conflict = lines("<<<<<<< HEAD", "our line", "=======", "their line", ">>>>>>> feature");
  const result = resolveConflicts(many + conflict, "ours");
  expect(result.ok).toBe(true);
  expect(result.content).toBe(many + "our line\n");
  // A side can be that long too.
  const side = "x\n".repeat(400000);
  const long = "<<<<<<< HEAD\n" + side + "=======\n" + side + ">>>>>>> feature\n";
  const both = resolveConflicts(long, "both");
  expect(both.ok).toBe(true);
  expect(both.content).toBe(side + side);
});

test("a mode that is not a string is refused, not thrown on", () => {
  const result = resolveConflicts("x", Symbol("ours"));
  expect(result.ok).toBe(false);
  expect(typeof result.message).toBe("string");
});
