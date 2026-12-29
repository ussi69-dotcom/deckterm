import { test, expect } from "bun:test";
import {
  groupSearchResults,
  isStaleResponse,
  searchResultLineLabel,
  searchTotalMatches,
  replaceFileEligibilityLabel,
  defaultReplaceCheckedPaths,
  buildReplaceApplyFileList,
  formatReplaceCounts,
  replaceResultBadge,
  leftOutNotice,
  replacePreviewBanner,
  SearchViewController,
} from "./search-view.js";

test("groupSearchResults groups flat matches by file, preserving order", () => {
  const matches = [
    { path: "a.txt", line: 3, col: 1, text: "alpha" },
    { path: "a.txt", line: 7, col: 5, text: "beta" },
    { path: "b.txt", line: 1, col: 2, text: "gamma" },
  ];
  const groups = groupSearchResults(matches);
  expect(groups.map((g) => g.path)).toEqual(["a.txt", "b.txt"]);
  expect(groups[0].matches).toHaveLength(2);
  expect(groups[0].matches[0].line).toBe(3);
  expect(groups[1].matches).toHaveLength(1);
});

test("groupSearchResults tolerates empty / junk input", () => {
  expect(groupSearchResults([])).toEqual([]);
  expect(groupSearchResults(undefined)).toEqual([]);
  expect(groupSearchResults(null)).toEqual([]);
  // Junk entries (no path) are dropped, not crashed on.
  expect(
    groupSearchResults([{ line: 1 }, { path: "x", line: 2 }]),
  ).toHaveLength(1);
});

test("searchTotalMatches counts across groups", () => {
  const groups = groupSearchResults([
    { path: "a", line: 1, text: "" },
    { path: "a", line: 2, text: "" },
    { path: "b", line: 1, text: "" },
  ]);
  expect(searchTotalMatches(groups)).toBe(3);
  expect(searchTotalMatches([])).toBe(0);
  expect(searchTotalMatches(undefined)).toBe(0);
});

test("isStaleResponse drops responses older than the latest request id", () => {
  // A response is stale when its id is LESS than the latest dispatched id.
  expect(isStaleResponse(5, 7)).toBe(true);
  expect(isStaleResponse(7, 7)).toBe(false);
  // A newer id than we know about is NOT stale (defensive).
  expect(isStaleResponse(9, 7)).toBe(false);
  // Junk ids are treated as stale (drop rather than render unknown).
  expect(isStaleResponse(undefined, 7)).toBe(true);
  expect(isStaleResponse(null, 7)).toBe(true);
  expect(isStaleResponse(3, undefined)).toBe(true);
});

test("searchResultLineLabel formats line:col", () => {
  expect(searchResultLineLabel({ line: 12, col: 4 })).toBe("12:4");
  // Missing col defaults to column 1.
  expect(searchResultLineLabel({ line: 5 })).toBe("5:1");
  expect(searchResultLineLabel({})).toBe("1:1");
});

// ── Replace-in-files pure helpers (D4) ───────────────────────────────────────

test("replaceFileEligibilityLabel: global truncation wins over a file's own previewIncomplete", () => {
  expect(replaceFileEligibilityLabel({ previewIncomplete: true }, true)).toBe(
    "narrow your query to replace",
  );
  expect(replaceFileEligibilityLabel({ previewIncomplete: true }, false)).toBe(
    "too many matches — truncated",
  );
  expect(replaceFileEligibilityLabel({ previewIncomplete: false }, false)).toBe(
    "",
  );
});

test("defaultReplaceCheckedPaths: only ELIGIBLE files are pre-checked", () => {
  const files = [
    { path: "a.txt", eligible: true },
    { path: "b.txt", eligible: false },
    { path: "c.txt", eligible: true },
  ];
  const checked = defaultReplaceCheckedPaths(files);
  expect(checked instanceof Set).toBe(true);
  expect([...checked].sort()).toEqual(["a.txt", "c.txt"]);
});

test("defaultReplaceCheckedPaths: tolerates empty/junk input", () => {
  expect(defaultReplaceCheckedPaths(undefined).size).toBe(0);
  expect(defaultReplaceCheckedPaths(null).size).toBe(0);
  expect(defaultReplaceCheckedPaths([]).size).toBe(0);
});

test("buildReplaceApplyFileList: only eligible AND checked files are included, in file order", () => {
  const files = [
    { path: "a.txt", eligible: true },
    { path: "b.txt", eligible: true },
    { path: "c.txt", eligible: false }, // ineligible — excluded even if "checked"
  ];
  const checked = new Set(["c.txt", "a.txt"]); // note: reverse insertion order
  expect(buildReplaceApplyFileList(files, checked)).toEqual(["a.txt"]);
});

test("buildReplaceApplyFileList: accepts a plain array for checkedPaths too", () => {
  const files = [{ path: "a.txt", eligible: true }];
  expect(buildReplaceApplyFileList(files, ["a.txt"])).toEqual(["a.txt"]);
  expect(buildReplaceApplyFileList(files, [])).toEqual([]);
});

test("formatReplaceCounts: summarizes per-state counts", () => {
  expect(
    formatReplaceCounts({
      replaced: 3,
      skipped_conflict: 1,
      skipped_truncated: 0,
      dropped_symlink: 1,
      error: 0,
    }),
  ).toBe("3 replaced, 1 skipped (changed on disk), 1 dropped (symlink)");
});

test("formatReplaceCounts: all-zero counts reads as 'No files changed'", () => {
  expect(
    formatReplaceCounts({
      replaced: 0,
      skipped_conflict: 0,
      skipped_truncated: 0,
      dropped_symlink: 0,
      error: 0,
    }),
  ).toBe("No files changed");
  expect(formatReplaceCounts(null)).toBe("No files changed");
  expect(formatReplaceCounts(undefined)).toBe("No files changed");
});

test("replaceResultBadge: maps every server result state to a label", () => {
  expect(replaceResultBadge("replaced")).toBe("Replaced");
  expect(replaceResultBadge("skipped_conflict")).toBe(
    "Skipped — changed on disk",
  );
  expect(replaceResultBadge("skipped_truncated")).toBe("Skipped — truncated");
  expect(replaceResultBadge("dropped_symlink")).toBe("Dropped — symlink");
  expect(replaceResultBadge("error")).toBe("Error");
  expect(replaceResultBadge("unknown-state")).toBe("");
});

// ── Everyday slice E5: files left out, and a preview a newer search stopped ──

test("leftOutNotice: one plain line from the count, nothing without one", () => {
  expect(leftOutNotice(undefined)).toBe("");
  expect(leftOutNotice(null)).toBe("");
  expect(leftOutNotice({ count: 0, reason: "secret_name" })).toBe("");
  expect(leftOutNotice({ count: 1, reason: "secret_name" })).toBe(
    "1 file was left out because its name looks like a secret",
  );
  expect(leftOutNotice({ count: 3, reason: "secret_name" })).toBe(
    "3 files were left out because their names look like secrets",
  );
  // An unknown reason is not described as a secret name.
  expect(leftOutNotice({ count: 3, reason: "other" })).toBe("");
});

test("replacePreviewBanner: a stopped preview says so before 'too many files'", () => {
  expect(
    replacePreviewBanner({ superseded: true, globallyTruncated: true }),
  ).toBe(
    "A newer search stopped this preview before it finished — press Replace again.",
  );
  expect(replacePreviewBanner({ globallyTruncated: true })).toBe(
    "Too many matching files — narrow your query to replace.",
  );
  expect(replacePreviewBanner({})).toBe("");
  expect(replacePreviewBanner(null)).toBe("");
});

function previewController(data) {
  const ctrl = new SearchViewController({ document: null, fetchImpl: null });
  ctrl._replaceMode = true;
  ctrl._replacePhase = "preview";
  ctrl._replaceData = data;
  return ctrl;
}

test("a replace preview that a newer search stopped offers nothing to apply", () => {
  const withFiles = previewController({
    superseded: true,
    globallyTruncated: true,
    files: [{ path: "/w/a.txt", eligible: false, matchCount: 1, edits: [] }],
  }).renderReplacePreviewHtml();
  expect(withFiles).toContain("A newer search stopped this preview");
  expect(withFiles).not.toContain("ide-replace-confirm-btn");
  const empty = previewController({
    superseded: true,
    globallyTruncated: true,
    files: [],
  }).renderReplacePreviewHtml();
  expect(empty).toContain("A newer search stopped this preview");
  expect(empty).not.toContain("No matches to replace");
});

test("a replace preview shows how many files were left out", () => {
  const withFiles = previewController({
    superseded: false,
    globallyTruncated: false,
    files: [
      {
        path: "/w/a.txt",
        eligible: true,
        matchCount: 1,
        edits: [{ line: 1, before: "a", after: "b" }],
      },
    ],
    leftOut: { count: 1, reason: "secret_name" },
  }).renderReplacePreviewHtml();
  expect(withFiles).toContain(
    "1 file was left out because its name looks like a secret",
  );
  const empty = previewController({
    superseded: false,
    globallyTruncated: false,
    files: [],
    leftOut: { count: 3, reason: "secret_name" },
  }).renderReplacePreviewHtml();
  expect(empty).toContain("No matches to replace.");
  expect(empty).toContain(
    "3 files were left out because their names look like secrets",
  );
});

test("the search view shows how many files were left out, also with no results", async () => {
  const host = { innerHTML: "" };
  const status = { textContent: "" };
  const ctrl = new SearchViewController({
    document: null,
    getTerminalManager: () => ({ currentCwd: "/w" }),
    fetchImpl: async () => ({
      ok: true,
      json: async () => ({
        matches: [],
        truncated: false,
        leftOut: { count: 2, reason: "secret_name" },
        requestId: 1,
      }),
    }),
  });
  ctrl.root = {
    querySelector: (sel) =>
      sel === ".ide-search-results"
        ? host
        : sel === ".ide-search-status"
          ? status
          : null,
  };
  await ctrl.dispatchSearch("needle");
  expect(status.textContent).toBe("No results");
  expect(host.innerHTML).toContain(
    "2 files were left out because their names look like secrets",
  );
});

test("leftOutNotice: an incomplete count says 'at least'", () => {
  expect(
    leftOutNotice({ count: 3, reason: "secret_name", complete: false }),
  ).toBe("At least 3 files were left out because their names look like secrets");
  expect(
    leftOutNotice({ count: 1, reason: "secret_name", complete: false }),
  ).toBe("At least 1 file was left out because its name looks like a secret");
  // Nothing counted and the count is cut short: the search already says it
  // was cut short, so no line about hidden files.
  expect(
    leftOutNotice({ count: 0, reason: "secret_name", complete: false }),
  ).toBe("");
  expect(
    leftOutNotice({ count: 2, reason: "secret_name", complete: true }),
  ).toBe("2 files were left out because their names look like secrets");
});


// ── Everyday slice F1: a file with more matches than a preview shows ────────

test("replaceFileLeftOutNote: a file with too many matches says why it stays out and what to do", () => {
  const { replaceFileLeftOutNote } = require("./search-view.js");
  expect(replaceFileLeftOutNote({ previewIncomplete: true }, false)).toBe(
    "This file has more matches than a preview can show, so it is left out. Replace in it from the editor, or narrow your search.",
  );
  // A preview cut short as a whole already says so in its banner.
  expect(replaceFileLeftOutNote({ previewIncomplete: true }, true)).toBe("");
  expect(replaceFileLeftOutNote({ previewIncomplete: false }, false)).toBe("");
  expect(replaceFileLeftOutNote(null, false)).toBe("");
});

test("a replace preview shows the note under a file with too many matches, the others stay replaceable", () => {
  const ctrl = previewController({
    superseded: false,
    globallyTruncated: false,
    files: [
      {
        path: "/w/long.txt",
        eligible: false,
        previewIncomplete: true,
        matchCount: 50,
        edits: [],
      },
      {
        path: "/w/short.txt",
        eligible: true,
        previewIncomplete: false,
        matchCount: 1,
        edits: [{ line: 1, before: "a", after: "b" }],
      },
    ],
  });
  ctrl._checkedPaths = defaultReplaceCheckedPaths(ctrl._replaceData.files);
  const html = ctrl.renderReplacePreviewHtml();
  expect(html).toContain(
    "This file has more matches than a preview can show, so it is left out.",
  );
  expect(html.match(/ide-replace-file-note/g) || []).toHaveLength(1);
  expect(html).toContain("Replace 1 file");
});


// ── Audit item R6: Undo after a replace ─────────────────────────────────────

const { replaceUndoNote, undoResultBadge, formatUndoCounts } = require("./search-view.js");

test("a finished replace with kept copies offers Undo and says how long the copies are kept", () => {
  expect(replaceUndoNote({ id: "undo_abcdefgh", files: 2, keptDays: 7 })).toBe(
    "The earlier version of each changed file is kept in the Trash for 7 days. Undo puts every changed file back.",
  );
  expect(replaceUndoNote(null)).toBe("");
  expect(replaceUndoNote({})).toBe("");
});

test("each Undo result has a plain badge and the counts read as a sentence", () => {
  expect(undoResultBadge("restored")).toBe("Put back");
  expect(undoResultBadge("changed_since")).toBe("Not put back — changed since");
  expect(undoResultBadge("missing")).toBe("Not put back — file is gone");
  expect(undoResultBadge("nonsense")).toBe("");
  expect(replaceResultBadge("error", "no_copy")).toBe(
    "Not changed — no copy could be kept for Undo",
  );
  expect(replaceResultBadge("error", "no_copy", "no_trash_place")).toBe(
    'Not changed — the Trash needs an allowed folder other than "/"',
  );
  expect(replaceResultBadge("skipped_conflict", "appeared")).toBe(
    "Not changed — a new file took the name; the earlier version is in the Trash",
  );
  expect(undoResultBadge("appeared")).toBe("Not put back — a new file took the name");
  expect(undoResultBadge("copy_changed")).toBe(
    "Not put back — earlier version changed in the Trash",
  );
  expect(formatUndoCounts({ restored: 2, changed_since: 1 })).toBe(
    "2 files put back, 1 not put back (see the reason under each file)",
  );
  expect(formatUndoCounts({ restored: 1 })).toBe("1 file put back");
  expect(formatUndoCounts(null)).toBe("Nothing was put back");
});

test("Undo calls the server with the replace's id and shows each file's result and reason", async () => {
  const calls = [];
  const ctrl = new SearchViewController({
    document: null,
    fetchImpl: async (url, opts) => {
      calls.push([url, JSON.parse(opts.body)]);
      return {
        ok: true,
        json: async () => ({
          ok: true,
          results: [
            { path: "/w/a.txt", state: "restored", reason: "Put back." },
            { path: "/w/b.txt", state: "changed_since", reason: "It changed after the replace, so it was not put back." },
          ],
          counts: { restored: 1, changed_since: 1 },
        }),
      };
    },
  });
  ctrl._replaceMode = true;
  ctrl._replacePhase = "applied";
  ctrl._replaceData = {
    files: [
      { path: "/w/a.txt", eligible: true, matchCount: 1, edits: [] },
      { path: "/w/b.txt", eligible: true, matchCount: 1, edits: [] },
    ],
  };
  ctrl._applyResult = {
    results: [
      { path: "/w/a.txt", state: "replaced" },
      { path: "/w/b.txt", state: "replaced" },
    ],
    counts: { replaced: 2 },
    undo: { id: "undo_abcdefgh", files: 2, keptDays: 7 },
  };
  const before = ctrl.renderReplacePreviewHtml();
  expect(before).toContain("ide-replace-undo-btn");
  expect(before).toContain("kept in the Trash for 7 days");

  await ctrl.undoReplaceApply();
  expect(calls).toEqual([["/api/files/replace/undo", { id: "undo_abcdefgh" }]]);
  expect(ctrl._replacePhase).toBe("undone");
  const after = ctrl.renderReplacePreviewHtml();
  expect(after).not.toContain("ide-replace-undo-btn");
  expect(after).toContain("Put back");
  expect(after).toContain("Not put back — changed since");
  expect(after).toContain("It changed after the replace, so it was not put back.");
  expect(after).toContain("1 file put back, 1 not put back");
});

test("a replace without kept copies (an older server) offers no Undo", () => {
  const ctrl = new SearchViewController({ document: null, fetchImpl: null });
  ctrl._replaceMode = true;
  ctrl._replacePhase = "applied";
  ctrl._replaceData = { files: [{ path: "/w/a.txt", eligible: true, matchCount: 1, edits: [] }] };
  ctrl._applyResult = { results: [{ path: "/w/a.txt", state: "replaced" }], counts: { replaced: 1 } };
  expect(ctrl.renderReplacePreviewHtml()).not.toContain("ide-replace-undo-btn");
});


// M8: search, preview, replace and undo say why the server refused, in
// plain words, also without a browser window.
function refusingController(status, body) {
  const status_ = { textContent: "" };
  const ctrl = new SearchViewController({
    document: null,
    getTerminalManager: () => ({ currentCwd: "/w" }),
    fetchImpl: async () => ({ ok: false, status, json: async () => body }),
  });
  ctrl.root = {
    querySelector: (sel) =>
      sel === ".ide-search-status" ? status_ : sel === ".ide-search-results" ? { innerHTML: "" } : null,
  };
  return { ctrl, status: status_ };
}

test("a refused search shows the refusal sentence, not the server's bare words", async () => {
  const { ctrl, status } = refusingController(403, {
    error: "OS isolation denied",
    reason: "os_mapping_required",
    surface: "files",
  });
  await ctrl.dispatchSearch("needle");
  expect(status.textContent).toContain("not linked to a Unix account");
  expect(status.textContent).not.toContain("OS isolation denied");
});

test("a refused Undo is explained by its reason, and a busy server by its status", async () => {
  const setUp = (status, body) => {
    const made = refusingController(status, body);
    made.ctrl._replaceMode = true;
    made.ctrl._replacePhase = "applied";
    made.ctrl._replaceData = { files: [{ path: "/w/a.txt", eligible: true, matchCount: 1, edits: [] }] };
    made.ctrl._applyResult = {
      results: [{ path: "/w/a.txt", state: "replaced" }],
      counts: { replaced: 1 },
      undo: { id: "undo_abcdefgh", files: 1, keptDays: 7 },
    };
    return made;
  };
  const mapped = setUp(403, { error: "OS isolation denied", reason: "os_mapping_drift", surface: "files_replace" });
  await mapped.ctrl.undoReplaceApply();
  expect(mapped.status.textContent).toContain("has changed since it was linked");
  const busy = setUp(429, { error: "Too many concurrent operations" });
  await busy.ctrl.undoReplaceApply();
  expect(busy.status.textContent).toContain("Wait a moment");
});

test("searchFailureText never shows a bare code", () => {
  const { searchFailureText } = require("./search-view.js");
  expect(searchFailureText({ error: "isolation_busy" }, 400, "Replace failed")).toBe("Replace failed");
  expect(searchFailureText({ error: "Search refused", reason: "cwd_link_untrusted", message: "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path." }, 403, "x")).toContain("real path");
});
