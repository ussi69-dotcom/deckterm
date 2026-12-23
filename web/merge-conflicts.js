// Pure conflict-marker parser/resolver for the merge-conflict SCM slice (Track
// D, slice D3). DOM-free and network-free so it stays unit-testable in bun
// (same triple-export pattern as web/terminal-colors.js); GitManager (app.js)
// consumes it as a browser global to transform a fetched conflicted file's
// content before writing it back through PUT /api/files/content.
//
// Design (binding, see docs/plans track-d slice D3): accept-current /
// accept-incoming / accept-both are a CLIENT-side transform of the working
// file's conflict markers — no new broker argv surface. Malformed/unterminated
// markers REFUSE (return an error result) rather than throw or produce a
// partial/best-effort resolution; so does a file that can be read in more than
// one way. The caller shows the refusal's `message` to the person.
//
// Conflict marker shape (git's default 2-way style, plus optional diff3 base):
//   <<<<<<< HEAD
//   our lines...
//   ||||||| merged common ancestors      (diff3 and zdiff3 only)
//   base lines...
//   =======
//   their lines...
//   >>>>>>> branch-name
//
// Only a line of exactly this shape is a marker: seven of the character, then
// the end of the line or a space and a label; the separator never has a label,
// the base marker always has one. A longer row ("==========" under a heading)
// or a row with other text glued on ("=======x") is ordinary text.

const START = /^<{7}(?: |$)/;
const BASE = /^\|{7} +[^ ]/;
const SEP = /^={7}$/;
const END = /^>{7}(?: |$)/;
// Seven "|" and no label. Git labels its base marker, and an empty table row
// looks the same, so inside a conflict this line cannot be told apart.
const BARE_BASE = /^\|{7} *$/;

// What a person reads when a conflict is refused.
const LOOKALIKE_MESSAGE =
  "This conflict cannot be resolved with a button: a line inside it looks like one of Git's own marker lines. Open the file and resolve it by hand.";
const STRAY_MESSAGE =
  "This file cannot be resolved with a button: a line outside its conflicts looks like one of Git's own marker lines. Open the file and resolve it by hand.";
const INCOMPLETE_MESSAGE =
  "This conflict cannot be resolved with a button: one of Git's marker lines is missing. Open the file and resolve it by hand.";
const NO_CONFLICT_MESSAGE =
  "No conflict was found in this file. Open the file and resolve it by hand.";
const UNREADABLE_MESSAGE =
  "This file could not be read as text. Open the file and resolve it by hand.";
const UNKNOWN_MODE_MESSAGE =
  "This way of resolving a conflict is not known. Open the file and resolve it by hand.";

// `error` is the technical reason, for logs and tests; `message` says what the
// person should do.
function refuse(error, message) {
  return { ok: false, error, message };
}

// Splits text into line records that carry their own terminator, so the
// original line-ending style (LF or CRLF, and a missing trailing newline) is
// preserved exactly on reconstruction. Each record: { content, term } where
// term is "\n", "\r\n", or undefined (last line with no trailing newline).
function splitIntoLines(text) {
  const parts = text.split(/(\r\n|\n)/);
  const lines = [];
  for (let i = 0; i < parts.length; i += 2) {
    const content = parts[i];
    const term = parts[i + 1];
    const isLast = i === parts.length - 1;
    // The split() on a terminator-ending string produces a trailing "" with no
    // terminator — that's not a real line, it's the empty remainder after the
    // final newline. Drop it so it doesn't round-trip into a phantom blank
    // line when text already ends with a newline.
    if (isLast && content === "" && term === undefined) continue;
    lines.push({ content, term });
  }
  return lines;
}

function joinLines(lines) {
  return lines.map((l) => l.content + (l.term || "")).join("");
}

// Parses conflict-marker blocks out of `text`. Returns:
//   { ok: true, hasConflicts: boolean, segments: [...] }
//   { ok: false, error: string, message: string }
// segments is an ordered list of:
//   { type: "context", lines: [{content, term}, ...] }
//   { type: "conflict", ours: [...], base: [...] | null, theirs: [...] }
// Never throws — markers that are malformed, unterminated or readable in more
// than one way return ok:false instead.
function parseConflictBlocks(text) {
  if (typeof text !== "string") {
    return refuse("parseConflictBlocks: input must be a string", UNREADABLE_MESSAGE);
  }

  let lines;
  try {
    lines = splitIntoLines(text);
  } catch (err) {
    return refuse(
      `parseConflictBlocks: failed to split lines: ${err instanceof Error ? err.message : String(err)}`,
      UNREADABLE_MESSAGE,
    );
  }

  const segments = [];
  let contextBuf = [];
  const flushContext = () => {
    if (contextBuf.length) {
      segments.push({ type: "context", lines: contextBuf });
      contextBuf = [];
    }
  };

  let i = 0;
  while (i < lines.length) {
    const line = lines[i];

    if (START.test(line.content)) {
      flushContext();
      const ours = [];
      const base = [];
      const theirs = [];
      let sawBase = false;
      let sawSep = false;
      let closed = false;
      i++;
      while (i < lines.length) {
        const cur = lines[i];
        if (START.test(cur.content)) {
          return refuse(
            "parseConflictBlocks: nested or unterminated conflict marker (a new '<<<<<<<' appeared before the current block closed)",
            LOOKALIKE_MESSAGE,
          );
        }
        if (BARE_BASE.test(cur.content)) {
          return refuse(
            "parseConflictBlocks: ambiguous line ('|||||||' without a label inside a conflict block)",
            LOOKALIKE_MESSAGE,
          );
        }
        // After the separator a labelled base marker is text of their side:
        // Git writes the base section before the separator.
        if (!sawSep && BASE.test(cur.content)) {
          if (sawBase) {
            return refuse(
              "parseConflictBlocks: ambiguous conflict marker (a second '|||||||' before the '=======' separator)",
              LOOKALIKE_MESSAGE,
            );
          }
          sawBase = true;
          i++;
          continue;
        }
        if (SEP.test(cur.content)) {
          // One of the two is a side's own text, and nothing tells which.
          if (sawSep) {
            return refuse(
              "parseConflictBlocks: ambiguous conflict marker (a second '=======' inside one conflict block)",
              LOOKALIKE_MESSAGE,
            );
          }
          sawSep = true;
          i++;
          continue;
        }
        if (END.test(cur.content)) {
          if (!sawSep) {
            return refuse(
              "parseConflictBlocks: malformed conflict marker (missing '=======' separator before '>>>>>>>')",
              INCOMPLETE_MESSAGE,
            );
          }
          closed = true;
          i++;
          break;
        }
        if (!sawSep) {
          (sawBase ? base : ours).push(cur);
        } else {
          theirs.push(cur);
        }
        i++;
      }
      if (!closed) {
        return refuse(
          "parseConflictBlocks: unterminated conflict marker (no matching '>>>>>>>' found)",
          INCOMPLETE_MESSAGE,
        );
      }
      segments.push({
        type: "conflict",
        ours,
        base: sawBase ? base : null,
        theirs,
      });
      continue;
    }

    // A separator/base/end marker encountered OUTSIDE an open conflict block
    // (no preceding "<<<<<<<") is malformed — never silently treated as
    // ordinary content.
    if (
      SEP.test(line.content) ||
      END.test(line.content) ||
      BASE.test(line.content)
    ) {
      return refuse(
        `parseConflictBlocks: malformed conflict marker ('${line.content.slice(0, 7)}' with no preceding '<<<<<<<')`,
        STRAY_MESSAGE,
      );
    }

    contextBuf.push(line);
    i++;
  }
  flushContext();

  // One merge writes every conflict in one style. A base section in only some of
  // them means that a line of a side was read as a base marker.
  const conflicts = segments.filter((s) => s.type === "conflict");
  if (conflicts.some((c) => c.base) && conflicts.some((c) => !c.base)) {
    return refuse(
      "parseConflictBlocks: ambiguous conflict markers (only some of the conflict blocks have a '|||||||' base section)",
      LOOKALIKE_MESSAGE,
    );
  }

  const hasConflicts = conflicts.length > 0;
  return { ok: true, hasConflicts, segments };
}

// Resolves conflict markers in `text` by keeping "ours", "theirs", or "both"
// (ours then theirs, concatenated) for every conflict block, verbatim context
// otherwise. Returns { ok: true, content: string } or
// { ok: false, error, message }.
// Refuses — never throws, never returns a partial result — when parsing
// failed or found no conflict markers at all, or the mode is unrecognized.
function resolveConflicts(text, mode) {
  if (mode !== "ours" && mode !== "theirs" && mode !== "both") {
    return refuse(
      `resolveConflicts: unknown resolution mode "${String(mode)}" (expected "ours", "theirs", or "both")`,
      UNKNOWN_MODE_MESSAGE,
    );
  }

  const parsed = parseConflictBlocks(text);
  if (!parsed.ok) {
    return refuse(parsed.error, parsed.message);
  }
  if (!parsed.hasConflicts) {
    return refuse(
      "resolveConflicts: no conflict markers found in the given text",
      NO_CONFLICT_MESSAGE,
    );
  }

  // Line by line: a long list spread into one push() call runs into the
  // engine's limit on arguments and throws for a file of some hundred
  // thousand lines.
  const out = [];
  const add = (list) => {
    for (const line of list) out.push(line);
  };
  for (const seg of parsed.segments) {
    if (seg.type === "context") {
      add(seg.lines);
      continue;
    }
    if (mode !== "theirs") add(seg.ours);
    if (mode !== "ours") add(seg.theirs);
  }

  return { ok: true, content: joinLines(out) };
}

if (typeof window !== "undefined") {
  window.MergeConflicts = { parseConflictBlocks, resolveConflicts };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = { parseConflictBlocks, resolveConflicts };
}

if (typeof exports !== "undefined") {
  exports.parseConflictBlocks = parseConflictBlocks;
  exports.resolveConflicts = resolveConflicts;
}
