import { test, expect } from "bun:test";
import {
  statusLetter,
  statusClass,
  groupStatusFiles,
  syncLabel,
  diffSources,
  diffModeForSelection,
  splitRepoPath,
  orderFileSections,
  isNotRepositoryStatus,
  gitSyncActions,
  buildFileTree,
  notRepositoryStateHtml,
  statusWord,
  gitStatusFilePath,
  gitStatusRoot,
} from "./git-scm.js";

test("statusLetter follows VS Code letters", () => {
  expect(statusLetter({ stagedStatus: "M" })).toBe("M");
  expect(statusLetter({ unstagedStatus: "D" })).toBe("D");
  expect(statusLetter({ status: "??" })).toBe("U");
  expect(statusLetter({ isRenamed: true, stagedStatus: "R" })).toBe("R");
  expect(statusLetter({})).toBe("?");
});

test("statusLetter returns C for a conflicted file, ahead of every other classification", () => {
  expect(statusLetter({ conflicted: true, stagedStatus: "U" })).toBe("C");
  expect(statusLetter({ conflicted: true, status: "UU" })).toBe("C");
  // conflicted wins even over signals that would otherwise say untracked/renamed.
  expect(
    statusLetter({ conflicted: true, status: "??", unstagedStatus: "?" }),
  ).toBe("C");
  expect(
    statusLetter({ conflicted: true, isRenamed: true, stagedStatus: "R" }),
  ).toBe("C");
});

test("statusClass maps letters to color classes", () => {
  expect(statusClass("M")).toBe("git-status-modified");
  expect(statusClass("A")).toBe("git-status-added");
  expect(statusClass("D")).toBe("git-status-deleted");
  expect(statusClass("U")).toBe("git-status-untracked");
  expect(statusClass("R")).toBe("git-status-renamed");
  expect(statusClass("C")).toBe("git-status-conflict");
  expect(statusClass("X")).toBe("");
});

test("groupStatusFiles splits staged / changes / untracked", () => {
  const groups = groupStatusFiles([
    { path: "s.js", stagedStatus: "M", section: "staged" },
    { path: "c.js", unstagedStatus: "M", section: "changes" },
    { path: "u.js", status: "??", unstagedStatus: "?", section: "changes" },
  ]);
  expect(groups.staged.map((f) => f.path)).toEqual(["s.js"]);
  expect(groups.changes.map((f) => f.path)).toEqual(["c.js"]);
  expect(groups.untracked.map((f) => f.path)).toEqual(["u.js"]);
  expect(groups.merge).toEqual([]);
});

test("groupStatusFiles puts conflicted files in the merge bucket, ahead of staged/changes/untracked", () => {
  const groups = groupStatusFiles([
    { path: "m.js", status: "UU", conflicted: true, section: "merge" },
    // A conflicted file whose section server-side happened to say "staged"
    // (e.g. an XY code with a non-"?" first letter) still routes to merge —
    // `conflicted` wins over `section`.
    { path: "m2.js", status: "AA", conflicted: true, section: "staged" },
    { path: "s.js", stagedStatus: "M", section: "staged" },
    { path: "c.js", unstagedStatus: "M", section: "changes" },
  ]);
  expect(groups.merge.map((f) => f.path)).toEqual(["m.js", "m2.js"]);
  expect(groups.merge.every((f) => f.conflicted === true)).toBe(true);
  expect(groups.staged.map((f) => f.path)).toEqual(["s.js"]);
  expect(groups.changes.map((f) => f.path)).toEqual(["c.js"]);
});

test("syncLabel renders ahead/behind arrows", () => {
  expect(syncLabel(0, 0)).toBe("");
  expect(syncLabel(2, 0)).toBe("2↑");
  expect(syncLabel(0, 3)).toBe("3↓");
  expect(syncLabel(2, 3)).toBe("3↓ 2↑");
});

test("diffSources picks original/modified refs per mode", () => {
  // working tree: index vs disk
  expect(diffSources("working", { path: "a.js" })).toEqual({
    original: { kind: "git-show", ref: "INDEX" },
    modified: { kind: "worktree" },
  });
  // staged: HEAD vs index
  expect(diffSources("staged", { path: "a.js" })).toEqual({
    original: { kind: "git-show", ref: "HEAD" },
    modified: { kind: "git-show", ref: "INDEX" },
  });
  // untracked: empty vs disk
  expect(diffSources("working", { path: "u.js", untracked: true })).toEqual({
    original: { kind: "empty" },
    modified: { kind: "worktree" },
  });
  // deleted in worktree: index vs empty
  expect(diffSources("working", { path: "d.js", unstagedStatus: "D" })).toEqual(
    {
      original: { kind: "git-show", ref: "INDEX" },
      modified: { kind: "empty" },
    },
  );
  // commit mode: parent vs commit
  expect(diffSources("commit", { path: "a.js" }, "abc123")).toEqual({
    original: { kind: "git-show", ref: "abc123~1" },
    modified: { kind: "git-show", ref: "abc123" },
  });
  // conflict mode: ours (STAGE2) vs theirs (STAGE3), regardless of file shape.
  expect(diffSources("conflict", { path: "m.js", conflicted: true })).toEqual({
    original: { kind: "git-show", ref: "STAGE2" },
    modified: { kind: "git-show", ref: "STAGE3" },
  });
});

test("splitRepoPath separates the file name from its repo-relative directory", () => {
  expect(splitRepoPath("web/git/app.js")).toEqual({
    name: "app.js",
    dir: "web/git",
  });
  expect(splitRepoPath("README.md")).toEqual({ name: "README.md", dir: "" });
  // An untracked directory entry keeps its trailing slash on the name.
  expect(splitRepoPath("docs/drafts/")).toEqual({
    name: "drafts/",
    dir: "docs",
  });
  expect(splitRepoPath("")).toEqual({ name: "", dir: "" });
  expect(splitRepoPath(undefined)).toEqual({ name: "", dir: "" });
});

test("orderFileSections renders non-empty groups first and marks empty ones", () => {
  const sections = [
    { key: "merge", files: [], hideWhenEmpty: true },
    { key: "staged", files: [] },
    { key: "changes", files: [] },
    { key: "untracked", files: [{ path: "a" }, { path: "b" }] },
  ];
  const ordered = orderFileSections(sections);
  expect(ordered.map((s) => s.key)).toEqual(["untracked", "staged", "changes"]);
  expect(ordered.map((s) => s.empty)).toEqual([false, true, true]);
  // Input is not mutated.
  expect(sections[1].empty).toBeUndefined();
});

test("orderFileSections keeps the original order among non-empty groups", () => {
  const ordered = orderFileSections([
    { key: "merge", files: [{ path: "m" }], hideWhenEmpty: true },
    { key: "staged", files: [{ path: "s" }] },
    { key: "changes", files: [] },
    { key: "untracked", files: [{ path: "u" }] },
  ]);
  expect(ordered.map((s) => s.key)).toEqual([
    "merge",
    "staged",
    "untracked",
    "changes",
  ]);
  expect(orderFileSections(undefined)).toEqual([]);
});

test("isNotRepositoryStatus recognises the server's non-repository probe result", () => {
  expect(
    isNotRepositoryStatus({
      error: "Not a git repository",
      isRepository: false,
    }),
  ).toBe(true);
  // Older servers sent only the error string.
  expect(isNotRepositoryStatus({ error: "Not a git repository" })).toBe(true);
  expect(isNotRepositoryStatus({ error: "Forbidden path" })).toBe(false);
  expect(isNotRepositoryStatus({ error: "Git status failed" })).toBe(false);
  expect(isNotRepositoryStatus({ branch: "main", files: [] })).toBe(false);
  expect(isNotRepositoryStatus(null)).toBe(false);
});

test("gitSyncActions describes pull/push/fetch/stash with lucide icons", () => {
  const actions = gitSyncActions({ upstream: "origin/main" });
  expect(actions.map((a) => a.op)).toEqual(["pull", "push", "fetch", "stash"]);
  for (const a of actions) {
    expect(typeof a.icon).toBe("string");
    expect(a.icon.length).toBeGreaterThan(0);
    expect(typeof a.label).toBe("string");
  }
  expect(actions.find((a) => a.op === "pull").disabled).toBe(false);
  expect(actions.find((a) => a.op === "push").label).toBe("Push");
});

test("gitSyncActions without an upstream disables Pull and offers Publish", () => {
  const actions = gitSyncActions({ upstream: null });
  const pull = actions.find((a) => a.op === "pull");
  const push = actions.find((a) => a.op === "push");
  expect(pull.disabled).toBe(true);
  expect(push.disabled).toBe(false);
  expect(push.label).toBe("Publish branch");
  expect(push.title).toContain("push -u origin");
  expect(gitSyncActions(undefined).find((a) => a.op === "pull").disabled).toBe(
    true,
  );
});

// Per-user isolation (plan slice I12): when the status lists network git,
// Pull, Push and Fetch are disabled with the plain sentence as their hint,
// like Pull without an upstream. Without the option nothing changes.
test("gitSyncActions with network git unavailable disables pull, push and fetch with the sentence as hint", () => {
  const sentence = "Push, pull and fetch are not available here.";
  const actions = gitSyncActions(
    { upstream: "origin/main" },
    { networkUnavailable: sentence },
  );
  for (const op of ["pull", "push", "fetch"]) {
    const action = actions.find((a) => a.op === op);
    expect(action.disabled).toBe(true);
    expect(action.title).toBe(sentence);
  }
  expect(actions.find((a) => a.op === "stash").disabled).toBe(false);
  expect(gitSyncActions({ upstream: "origin/main" }, {})).toEqual(
    gitSyncActions({ upstream: "origin/main" }),
  );
});

test("buildFileTree nests files under folders", () => {
  const root = buildFileTree([
    { path: "a/b/one.txt" },
    { path: "a/two.txt" },
    { path: "top.txt" },
  ]);
  expect(root.files.map((f) => f.path)).toEqual(["top.txt"]);
  const a = root.folders.get("a");
  expect(a.fullPath).toBe("a");
  expect(a.files.map((f) => f.path)).toEqual(["a/two.txt"]);
  expect(a.folders.get("b").fullPath).toBe("a/b");
});

test("buildFileTree compact mode merges single-child folder chains", () => {
  const root = buildFileTree(
    [
      { path: "tmp/docs/deep/x.md" },
      { path: "tmp/docs/y.md" },
      { path: "solo/only/child/z.md" },
    ],
    { compact: true },
  );
  // "solo/only/child" has no files until the leaf, so it collapses to one node.
  const solo = root.folders.get("solo/only/child");
  expect(solo).toBeDefined();
  expect(solo.name).toBe("solo/only/child");
  expect(solo.fullPath).toBe("solo/only/child");
  expect(solo.files.map((f) => f.path)).toEqual(["solo/only/child/z.md"]);
  // "tmp" has a single child folder "docs" (which has a file), so it merges
  // to "tmp/docs"; "deep" stays a child because "docs" also holds a file.
  const docs = root.folders.get("tmp/docs");
  expect(docs.name).toBe("tmp/docs");
  expect(docs.fullPath).toBe("tmp/docs");
  expect(docs.files.map((f) => f.path)).toEqual(["tmp/docs/y.md"]);
  expect(docs.folders.get("deep").fullPath).toBe("tmp/docs/deep");
});

const escapeForTest = (t) =>
  String(t)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

test("notRepositoryStateHtml is a calm empty state with a choose-folder action", () => {
  const html = notRepositoryStateHtml("/home/me/notes", escapeForTest);
  expect(html).toContain("git-empty-state");
  expect(html).toContain("Not a Git repository");
  expect(html).toContain("/home/me/notes");
  expect(html).toContain('data-git-action="choose-folder"');
  // Not the red error banner.
  expect(html).not.toContain('class="error"');
});

test("notRepositoryStateHtml escapes the folder path", () => {
  const html = notRepositoryStateHtml('/tmp/<b>"x"', escapeForTest);
  expect(html).toContain("/tmp/&lt;b&gt;&quot;x&quot;");
  expect(html).not.toContain("<b>");
  // Without a path it still explains the state.
  expect(notRepositoryStateHtml("", escapeForTest)).toContain(
    "Not a Git repository",
  );
});

test("statusWord spells out a status letter for screen readers", () => {
  expect(statusWord("M")).toBe("modified");
  expect(statusWord("A")).toBe("added");
  expect(statusWord("D")).toBe("deleted");
  expect(statusWord("U")).toBe("untracked");
  expect(statusWord("R")).toBe("renamed");
  expect(statusWord("C")).toBe("conflict");
  expect(statusWord("?")).toBe("changed");
});

// git status lists paths from the repository's top folder (the answer's
// `root`), wherever the panel's folder is; a file path is joined to that top.
test("gitStatusFilePath joins a status path to the repository's top folder", () => {
  expect(gitStatusFilePath("/srv/repo/sub", "sub/a.txt", "/srv/repo")).toBe(
    "/srv/repo/sub/a.txt",
  );
  expect(gitStatusFilePath("/srv/repo/sub", "other/b.txt", "/srv/repo")).toBe(
    "/srv/repo/other/b.txt",
  );
  expect(gitStatusFilePath("/srv/repo/sub/", "sub/a.txt", "/srv/repo/")).toBe(
    "/srv/repo/sub/a.txt",
  );
});

test("gitStatusFilePath leaves a panel at the top folder as it was", () => {
  expect(gitStatusFilePath("/srv/repo", "a.txt", "/srv/repo")).toBe(
    "/srv/repo/a.txt",
  );
  expect(gitStatusFilePath("/srv/repo/", "sub/a.txt", "/srv/repo")).toBe(
    "/srv/repo/sub/a.txt",
  );
});

test("gitStatusFilePath without a root joins to the panel's folder as before", () => {
  expect(gitStatusFilePath("/srv/repo/sub", "sub/a.txt", null)).toBe(
    "/srv/repo/sub/sub/a.txt",
  );
  expect(gitStatusFilePath("/srv/repo/sub", "sub/a.txt", undefined)).toBe(
    "/srv/repo/sub/sub/a.txt",
  );
  expect(gitStatusFilePath("/srv/repo/sub/", "a.txt", "")).toBe(
    "/srv/repo/sub/a.txt",
  );
});

test("gitStatusFilePath ignores a root the panel's folder does not lie inside", () => {
  // Another spelling of the folder (a link in the path) or another repository:
  // keep today's join rather than guess.
  expect(gitStatusFilePath("/link/sub", "sub/a.txt", "/srv/repo")).toBe(
    "/link/sub/sub/a.txt",
  );
  expect(gitStatusFilePath("/srv/repository/sub", "a.txt", "/srv/repo")).toBe(
    "/srv/repository/sub/a.txt",
  );
});

test("gitStatusRoot takes the answer's root only when the server says it lies inside the granted root", () => {
  expect(gitStatusRoot({ root: "/srv/repo", rootInGrant: true })).toBe(
    "/srv/repo",
  );
  // An older server sends root without the flag and does not run git from
  // the top folder, so the page keeps joining to its own folder.
  expect(gitStatusRoot({ root: "/srv/repo" })).toBe(null);
  expect(gitStatusRoot({ root: "/srv", rootInGrant: false })).toBe(null);
  expect(gitStatusRoot({ root: null })).toBe(null);
  expect(gitStatusRoot({ error: "Not a git repository" })).toBe(null);
  expect(gitStatusRoot(null)).toBe(null);
});

// ── Status paths and file history name the file from the top folder git named ──
// git prints status paths from the repository's top folder. The page builds a
// file's place from that folder also when the panel's path calls may not
// start there (the top folder lies above the granted folder, or belongs to
// another repository), and lets the file routes decide.

const {
  gitStatusTop,
  gitTopFilePath,
  gitTopRelPath,
} = require("./git-scm.js");

test("gitStatusTop gives the top folder git named, also when the path calls cannot start there", () => {
  expect(gitStatusTop({ root: "/srv/repo", rootInGrant: true })).toBe(
    "/srv/repo",
  );
  // The top folder lies above the granted folder: the file routes decide.
  expect(gitStatusTop({ root: "/srv", rootInGrant: false })).toBe("/srv");
  // An older answer without the flag, no root, a relative root, an error.
  expect(gitStatusTop({ root: "/srv/repo" })).toBe(null);
  expect(gitStatusTop({ root: null, rootInGrant: false })).toBe(null);
  expect(gitStatusTop({ root: "srv", rootInGrant: false })).toBe(null);
  expect(gitStatusTop({ error: "Not a git repository" })).toBe(null);
  expect(gitStatusTop(null)).toBe(null);
});

test("gitTopFilePath joins a status path to a top folder above the granted folder, not to the subfolder's same-named file", () => {
  // Panel in /srv/grant/sub; git's top folder /srv lies above /srv/grant.
  expect(gitTopFilePath("/srv/grant/sub", "a.txt", "/srv")).toBe("/srv/a.txt");
  expect(gitTopFilePath("/srv/grant/sub", "grant/sub/a.txt", "/srv")).toBe(
    "/srv/grant/sub/a.txt",
  );
  expect(gitTopFilePath("/srv/grant/sub/", "other/b.txt", "/srv/")).toBe(
    "/srv/other/b.txt",
  );
});

test("gitTopFilePath uses the top folder also when the panel's folder is spelled another way", () => {
  expect(gitTopFilePath("/link/sub", "sub/a.txt", "/srv/repo")).toBe(
    "/srv/repo/sub/a.txt",
  );
  expect(gitTopFilePath("/x", "a.txt", "/")).toBe("/a.txt");
});

test("gitTopFilePath joins to the panel's folder only when no top folder is known", () => {
  expect(gitTopFilePath("/srv/repo/sub", "a.txt", null)).toBe(
    "/srv/repo/sub/a.txt",
  );
  expect(gitTopFilePath("/srv/repo/sub/", "a.txt", "")).toBe(
    "/srv/repo/sub/a.txt",
  );
  expect(gitTopFilePath("/srv/repo/sub", "a.txt", "relative")).toBe(
    "/srv/repo/sub/a.txt",
  );
});

test("gitTopRelPath names an editor file from the top folder git named", () => {
  expect(
    gitTopRelPath("/srv/repo/sub/a.txt", "/srv/repo/sub", "/srv/repo"),
  ).toBe("sub/a.txt");
  expect(
    gitTopRelPath("/srv/repo/other/b.txt", "/srv/repo/sub", "/srv/repo"),
  ).toBe("other/b.txt");
  expect(gitTopRelPath("/srv/repo/a.txt", "/srv/repo/sub", "/srv/repo/")).toBe(
    "a.txt",
  );
  expect(gitTopRelPath("/a.txt", "/sub", "/")).toBe("a.txt");
  // Not inside the top folder (also a sibling that only shares the start).
  expect(gitTopRelPath("/srv/repository/a.txt", "/srv/repo", "/srv/repo")).toBe(
    null,
  );
  expect(gitTopRelPath("/srv/repo", "/srv/repo", "/srv/repo")).toBe(null);
  expect(gitTopRelPath(null, "/srv/repo", "/srv/repo")).toBe(null);
});

test("gitTopRelPath without a known top folder names the file from the panel's folder as before", () => {
  expect(gitTopRelPath("/repo/src/app.js", "/repo", null)).toBe("src/app.js");
  expect(gitTopRelPath("/elsewhere/x.js", "/repo", null)).toBe(null);
});

// app.js is one classic script a test cannot load: these read its text for the
// wiring of each Git panel action that turns a status path into a file place.
function appMethod(signature) {
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  const start = src.indexOf(signature);
  if (start < 0) return "";
  return src.slice(start, src.indexOf("\n  }\n", start));
}

function expectPanelJoinsToGitTop() {
  expect(appMethod("    try {\n      // Fetch status through the shared")).toContain(
    "this.state.root = gitStatusTop(statusData);",
  );
  expect(appMethod("  statusAbsPath(relPath) {")).toContain("gitTopFilePath(");
}

test("Open in the Git panel opens the file at the top folder git named", () => {
  expectPanelJoinsToGitTop();
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  const open = src.indexOf('action?.classList.contains("git-file-open")');
  expect(open).toBeGreaterThan(0);
  expect(src.slice(open, open + 200)).toContain(
    "this.statusAbsPath(el.dataset.path)",
  );
});

test("the diff's working-tree read takes the file at the top folder git named", () => {
  expectPanelJoinsToGitTop();
  expect(appMethod("  async fetchDiffSource(source, relPath, options) {")).toContain(
    "this.statusAbsPath(relPath)",
  );
  expect(appMethod("  async gitRepoRoot(cwd) {")).toContain("gitStatusTop(");
  expect(appMethod("  async fetchDiffTabSources(ref) {")).toContain(
    "gitTopFilePath(cwd, relPath",
  );
  expect(appMethod("  async canReopenDiffTab(tab) {")).toContain(
    "gitTopFilePath(cwd, r.relPath",
  );
});

test("the merge-conflict resolve reads and writes the file at the top folder git named", () => {
  expectPanelJoinsToGitTop();
  expect(appMethod("  async resolveConflict(path, mode) {")).toContain(
    "const abs = this.statusAbsPath(path);",
  );
});

test("the Git panel's file history shows why the server refused it", () => {
  expect(appMethod("  async showTimeline(path) {")).toContain(
    'formatGitError(data, "Git log failed")',
  );
});

// ── Round 2: the top folder is not known yet, or the server could not tell ──
// Until the status for the panel's folder is known the file history sends
// nothing; when the status says `rootUnknown` (git busy, timed out or not
// started) no file place is built from a guessed folder and the person reads
// one sentence instead.

const {
  GIT_TOP_UNKNOWN_NOTICE,
  gitStatusRootUnknown,
  gitHistoryTarget,
} = require("./git-scm.js");

test("gitStatusRootUnknown is true only for a status that says rootUnknown: true", () => {
  expect(gitStatusRootUnknown({ root: null, rootUnknown: true })).toBe(true);
  expect(gitStatusRootUnknown({ root: "/srv/repo", rootInGrant: true })).toBe(
    false,
  );
  expect(gitStatusRootUnknown({ rootUnknown: "true" })).toBe(false);
  expect(gitStatusRootUnknown({ error: "Git status failed" })).toBe(false);
  expect(gitStatusRootUnknown(null)).toBe(false);
});

test("the busy notice is one plain sentence that says git is busy and to try again", () => {
  expect(GIT_TOP_UNKNOWN_NOTICE).toMatch(/^Git is busy/);
  expect(GIT_TOP_UNKNOWN_NOTICE).toMatch(/try again in a moment\.$/);
  expect(GIT_TOP_UNKNOWN_NOTICE.split(". ").length).toBe(1);
});

test("gitHistoryTarget waits while the status of the panel's folder is not known", () => {
  expect(gitHistoryTarget("/repo/sub/a.txt", "/repo/sub", { known: false })).toEqual(
    { state: "loading" },
  );
  expect(gitHistoryTarget("/repo/sub/a.txt", "/repo/sub", null)).toEqual({
    state: "loading",
  });
});

test("gitHistoryTarget says git is busy when the status could not tell the top folder", () => {
  expect(
    gitHistoryTarget("/repo/sub/a.txt", "/repo/sub", {
      known: true,
      rootUnknown: true,
      top: null,
    }),
  ).toEqual({ state: "busy" });
});

test("gitHistoryTarget names the file from the top folder once the status is known", () => {
  const known = { known: true, rootUnknown: false, top: "/repo" };
  expect(gitHistoryTarget("/repo/sub/a.txt", "/repo/sub", known)).toEqual({
    state: "path",
    path: "sub/a.txt",
  });
  expect(gitHistoryTarget("/repo/other/b.txt", "/repo/sub", known)).toEqual({
    state: "path",
    path: "other/b.txt",
  });
  expect(gitHistoryTarget("/elsewhere/x.js", "/repo/sub", known)).toEqual({
    state: "path",
    path: null,
  });
  // No file open: the hint, whatever the status.
  expect(gitHistoryTarget(null, "/repo/sub", { known: false })).toEqual({
    state: "path",
    path: null,
  });
});

test("gitHistoryTarget keeps today's path where the status names no top folder (not a repository)", () => {
  expect(
    gitHistoryTarget("/plain/a.txt", "/plain", {
      known: true,
      rootUnknown: false,
      top: null,
    }),
  ).toEqual({ state: "path", path: "a.txt" });
});

function expectPanelRefusesAGuessedPlace() {
  expect(appMethod("    try {\n      // Fetch status through the shared")).toContain(
    "this.state.rootUnknown = gitStatusRootUnknown(statusData);",
  );
  expect(appMethod("  statusAbsPath(relPath) {")).toContain(
    "if (this.state.rootUnknown) return null;",
  );
}

test("Open in the Git panel says git is busy instead of opening a guessed file", () => {
  expectPanelRefusesAGuessedPlace();
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  const open = src.indexOf('action?.classList.contains("git-file-open")');
  const handler = src.slice(open, open + 400);
  expect(handler).toContain("const abs = this.statusAbsPath(el.dataset.path);");
  expect(handler).toContain("if (!abs) notifyGitTopUnknown();");
});

test("the diff's working-tree read says git is busy instead of reading a guessed file", () => {
  expectPanelRefusesAGuessedPlace();
  const source = appMethod("  async fetchDiffSource(source, relPath, options) {");
  expect(source).toContain("if (!abs) {\n        notifyGitTopUnknown();");
  const tab = appMethod("  async fetchDiffTabSources(ref) {");
  expect(tab).toContain("if (!top) return { error: GIT_TOP_UNKNOWN_NOTICE };");
  expect(tab).not.toContain("notifyGitTopUnknown");
  expect(appMethod("  async canReopenDiffTab(tab) {")).toContain(
    "if (await this.gitRepoRootUnknown(cwd)) return true;",
  );
  expect(appMethod("  async gitRepoRootUnknown(cwd) {")).toContain(
    "gitStatusRootUnknown(",
  );
});

test("the merge-conflict resolve says git is busy instead of reading or writing a guessed file", () => {
  expectPanelRefusesAGuessedPlace();
  const resolve = appMethod("  async resolveConflict(path, mode) {");
  expect(resolve).toContain("if (!abs) {\n      notifyGitTopUnknown();");
  // Nothing is fetched before that check.
  expect(resolve.indexOf("if (!abs)")).toBeLessThan(resolve.indexOf("fetch("));
});

test("the Git panel's file history says git is busy in place and asks nothing", () => {
  const timeline = appMethod("  async showTimeline(path) {");
  expect(timeline).toContain("if (this.state.rootUnknown) {");
  expect(timeline).toContain("GIT_TOP_UNKNOWN_NOTICE");
  expect(timeline.indexOf("this.state.rootUnknown")).toBeLessThan(
    timeline.indexOf("fetch("),
  );
});

// ── Review of tree K, item 2: a path call names the top folder its status
// showed (`gitTop`), and a refusal because it changed refreshes the status ──

const { gitTopBody, withGitTopParam, isGitTopChanged } = require("./git-scm.js");

test("gitTopBody sends the status's top folder as spelled, and nothing without one", () => {
  expect(gitTopBody("/srv/repo")).toEqual({ gitTop: "/srv/repo" });
  expect(gitTopBody("/")).toEqual({ gitTop: "/" });
  expect(gitTopBody(null)).toEqual({});
  expect(gitTopBody(undefined)).toEqual({});
  expect(gitTopBody("")).toEqual({});
  expect(gitTopBody("relative/repo")).toEqual({});
  expect({ cwd: "/srv/repo/sub", paths: ["a.txt"], ...gitTopBody("/srv/repo") }).toEqual({
    cwd: "/srv/repo/sub",
    paths: ["a.txt"],
    gitTop: "/srv/repo",
  });
});

test("withGitTopParam sets gitTop on the query only with a known top folder", () => {
  const params = new URLSearchParams({ cwd: "/srv/repo/sub", path: "a.txt" });
  expect(withGitTopParam(params, "/srv/repo")).toBe(params);
  expect(params.get("gitTop")).toBe("/srv/repo");
  const none = withGitTopParam(new URLSearchParams({ cwd: "/x" }), null);
  expect(none.has("gitTop")).toBe(false);
});

test("isGitTopChanged is true only for the server's git_top_changed refusal", () => {
  expect(isGitTopChanged({ error: "Git add failed", reason: "git_top_changed" })).toBe(true);
  expect(isGitTopChanged({ error: "Git add failed", reason: "git_top_unknown" })).toBe(false);
  expect(isGitTopChanged({ error: "Git add failed" })).toBe(false);
  expect(isGitTopChanged(null)).toBe(false);
});

test("the changed-repository refusal reads as one line through the git error formatter", () => {
  const { formatGitError } = require("./git-error.js");
  const message =
    "The repository under this folder changed since this list was made. Nothing was changed. Refresh the Git panel and try again.";
  expect(
    formatGitError(
      { error: "Git add failed", reason: "git_top_changed", message },
      "Stage failed",
    ),
  ).toBe(`Git add failed: ${message}`);
});

// Every place in app.js that sends one of the path calls sends gitTop from
// the status's top folder, shows the refusal through formatGitError and
// refreshes the status after it.
// Each sender reads the status's top folder once, as its first statement,
// before any wait: a status that arrives during the action must not pair the
// old path with a new top folder (the re-check of the review of tree K).
function expectTopReadFirst(method) {
  const read = method.indexOf("const seenTop = this.state.root;");
  expect(read).toBeGreaterThan(0);
  const firstWait = method.indexOf("await ");
  expect(firstWait).toBeGreaterThan(read);
  // nothing but the signature and comment lines comes before it
  const before = method.slice(method.indexOf("{\n") + 2, read);
  expect(before.split("\n").every((line) => line.trim() === "" || line.trim().startsWith("//"))).toBe(true);
  // and the live value is not read again for the request
  expect(method).not.toContain("gitTopBody(this.state.root)");
  expect(method).not.toContain("withGitTopParam(params, this.state.root)");
}

test("app.js: no sender reads the top folder at the moment of the request", () => {
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  expect(src).not.toContain("gitTopBody(this.state.root)");
  expect(src).not.toContain("withGitTopParam(params, this.state.root)");
  expect(src.split("gitTopBody(seenTop)").length - 1).toBe(4);
  expect(src.split("withGitTopParam(params, seenTop)").length - 1).toBe(2);
});

// The resolve flow reads and saves the file before it stages: a status that
// arrives in between (a repository made in the subfolder, say) changes the
// panel's top folder, and the stage step must still name the one the path
// was listed by, so the server refuses it. The method's own text runs here
// with a stand-in for the panel.
test("app.js: the resolve's stage step names the top folder the path was listed by, also when a status arrives while the file is saved", async () => {
  const text = appMethod("  async resolveConflict(path, mode) {") + "\n  }";
  const requests = [];
  const panel = {
    state: { cwd: "/repo/sub", root: "/repo", selectedPath: null, rootUnknown: false },
    currentCwd: "/repo/sub",
    statusAbsPath(rel) {
      return `${this.state.root}/${rel}`;
    },
    showCommitStatus() {},
    async refresh() {},
  };
  const fetchStub = async (url, init = {}) => {
    requests.push({ url: String(url), init });
    if (String(url).startsWith("/api/files/content?")) {
      return { ok: true, json: async () => ({ content: "x", mtimeMs: 1 }) };
    }
    if (url === "/api/files/content") {
      // The status refresh lands while the save is on its way.
      panel.state.root = "/repo/sub";
      return { ok: true, json: async () => ({}) };
    }
    return { ok: true, json: async () => ({}) };
  };
  const make = new Function(
    "fetch",
    "window",
    "formatGitError",
    "gitTopBody",
    "isGitTopChanged",
    "notifyGitTopUnknown",
    "GIT_TOP_UNKNOWN_NOTICE",
    `return ({ ${text} }).resolveConflict;`,
  );
  const resolveConflict = make(
    fetchStub,
    { MergeConflicts: { resolveConflicts: () => ({ ok: true, content: "y" }) } },
    (data, fallback) => fallback,
    gitTopBody,
    isGitTopChanged,
    () => {},
    "busy",
  );
  const result = await resolveConflict.call(panel, "a.txt", "ours");
  expect(result).toEqual({ ok: true });
  const read = requests[0];
  expect(read.url).toBe("/api/files/content?path=%2Frepo%2Fa.txt");
  const stage = requests.find((r) => r.url === "/api/git/resolve-stage");
  expect(JSON.parse(stage.init.body)).toEqual({
    cwd: "/repo/sub",
    paths: ["a.txt"],
    resolution: "ours",
    gitTop: "/repo",
  });
});

test("app.js: stage and unstage (stagePaths) send gitTop and refresh after the refusal", () => {
  const m = appMethod("  async stagePaths(paths, unstage) {");
  expect(m).toContain("body: JSON.stringify({ cwd, paths, ...gitTopBody(seenTop) }),");
  expectTopReadFirst(m);
  expect(m).toContain("formatGitError(data,");
  expect(m).toContain("if (isGitTopChanged(data)) await this.refresh();");
});

test("app.js: stage and unstage of one file (toggleStage) send gitTop and refresh after the refusal", () => {
  const m = appMethod("  async toggleStage(path, isCurrentlyStaged) {");
  expect(m).toContain("...gitTopBody(seenTop),");
  expectTopReadFirst(m);
  expect(m).toContain("if (isGitTopChanged(data)) await this.refresh();");
});

test("app.js: discard sends gitTop and refreshes after every failure", () => {
  const m = appMethod("  async discardFile(file) {");
  expect(m).toContain("...gitTopBody(seenTop),");
  expectTopReadFirst(m);
  expect(m).toContain('formatGitError(data, "Discard failed")');
});

// A staged deletion and a new file at its path are two rows with one path:
// the request says which of them was pressed.
test("app.js: discard of an untracked row says that it means the untracked file, and no other row does", async () => {
  const text = appMethod("  async discardFile(file) {") + "\n  }";
  const asked = [];
  const bodies = [];
  const make = new Function(
    "fetch",
    "window",
    "statusLetter",
    "formatGitError",
    "gitTopBody",
    "discardKeptNote",
    `return ({ ${text} }).discardFile;`,
  );
  const discardFile = make(
    async (_url, init) => {
      bodies.push(JSON.parse(init.body));
      return { json: async () => ({ ok: true }) };
    },
    {
      confirm: (question) => {
        asked.push(question);
        return true;
      },
    },
    statusLetter,
    (data, fallback) => fallback,
    gitTopBody,
    () => "",
  );
  const panel = { state: { cwd: "/repo", root: "/repo" }, showCommitStatus() {}, async refresh() {} };
  await discardFile.call(panel, { path: "a.txt", status: "??", untracked: true });
  await discardFile.call(panel, { path: "a.txt", status: "D", stagedStatus: "D", staged: true });
  const body = { cwd: "/repo", paths: ["a.txt"], confirm: true, gitTop: "/repo" };
  expect(bodies).toEqual([{ ...body, untracked: true }, body]);
  expect(asked).toEqual([
    "Delete untracked file a.txt?",
    "Discard changes to a.txt? This cannot be undone.",
  ]);
});

test("app.js: a row's buttons act on the row's own file when two rows have one path", () => {
  expect(appMethod("  renderTreeNode(node, sectionKey, depth, startIndex) {")).toContain(
    'data-untracked="${letter === "U"}"',
  );
  expect(appMethod("  renderFiles() {")).toContain(
    'f.path === el.dataset.path &&\n              (statusLetter(f) === "U") === (el.dataset.untracked === "true"),',
  );
});

test("app.js: the resolve's stage step sends gitTop and refreshes after the refusal", () => {
  const m = appMethod("  async resolveConflict(path, mode) {");
  expect(m).toContain('fetch("/api/git/resolve-stage"');
  expect(m).toContain("...gitTopBody(seenTop),");
  expectTopReadFirst(m);
  expect(m).toContain("if (isGitTopChanged(stageData)) await this.refresh();");
});

test("app.js: the diff of a path sends gitTop and refreshes after the refusal", () => {
  const m = appMethod("  async showPatchDiff(path) {");
  expect(m).toContain('params.set("path", path);\n        withGitTopParam(params, seenTop);');
  expectTopReadFirst(m);
  expect(m).toContain("if (isGitTopChanged(data)) void this.refresh();");
});

test("app.js: the history of a path sends gitTop and refreshes after the refusal", () => {
  const m = appMethod("  async showTimeline(path) {");
  expect(m).toContain("withGitTopParam(params, seenTop);");
  expect(m).toContain("if (isGitTopChanged(data)) void this.refresh();");
  expectTopReadFirst(m);
});

test("app.js: no other place sends a path call without gitTop", () => {
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  for (const route of [
    '"/api/git/stage"',
    '"/api/git/unstage"',
    '"/api/git/discard"',
    '"/api/git/resolve-stage"',
    "`/api/git/diff?",
  ]) {
    let at = src.indexOf(route);
    expect(at).toBeGreaterThan(0);
    while (at >= 0) {
      const around = src.slice(at, at + 500);
      expect(/gitTopBody\(|withGitTopParam\(|params\.toString\(\)/.test(around)).toBe(true);
      at = src.indexOf(route, at + 1);
    }
  }
});


// --- Item: the selected Git file has its diff shown (phone walk 12) ---
test("diffModeForSelection shows the side that has the selected file's changes", () => {
  const onlyStaged = { staged: [{ path: "a.md" }], changes: [], untracked: [] };
  const onlyChanged = { staged: [], changes: [{ path: "a.md" }], untracked: [] };
  const both = { staged: [{ path: "a.md" }], changes: [{ path: "a.md" }] };
  const untracked = { staged: [], changes: [], untracked: [{ path: "a.md" }] };
  expect(diffModeForSelection("working", onlyStaged, "a.md")).toBe("staged");
  expect(diffModeForSelection("staged", onlyChanged, "a.md")).toBe("working");
  expect(diffModeForSelection("staged", untracked, "a.md")).toBe("working");
  expect(diffModeForSelection("working", onlyChanged, "a.md")).toBe("working");
  expect(diffModeForSelection("staged", onlyStaged, "a.md")).toBe("staged");
  expect(diffModeForSelection("working", both, "a.md")).toBe("working");
  expect(diffModeForSelection("staged", both, "a.md")).toBe("staged");
  expect(diffModeForSelection("commit", onlyStaged, "a.md")).toBe("commit");
  expect(diffModeForSelection("conflict", onlyChanged, "a.md")).toBe("conflict");
  expect(diffModeForSelection("working", null, "a.md")).toBe("working");
  // The status lists a file that is staged and changed again in one row.
  const again = { staged: [{ path: "a.md", unstagedStatus: "M" }], changes: [], untracked: [] };
  expect(diffModeForSelection("working", again, "a.md", false)).toBe("working");
  expect(diffModeForSelection("staged", again, "a.md", false)).toBe("staged");
  // A staged deletion and a new file at its path: each row has one side.
  const twoRows = { staged: [{ path: "a.md" }], changes: [], untracked: [{ path: "a.md" }] };
  expect(diffModeForSelection("working", twoRows, "a.md", false)).toBe("staged");
  expect(diffModeForSelection("staged", twoRows, "a.md", true)).toBe("working");
  expect(diffModeForSelection("commit", twoRows, "a.md", false)).toBe("commit");
});

// GitManager methods read out of app.js and run against a stand-in panel. The
// stand-in refresh() draws the rows and runs renderFiles()'s own selection
// step, read out of app.js too.
function renderFilesSelectionStep() {
  const src = require("node:fs").readFileSync(
    new URL("./app.js", import.meta.url),
    "utf8",
  );
  const start = src.indexOf("    // Keep the selection when its file is still listed");
  const endMark = "    this.highlightSelectedFile();\n";
  const end = src.indexOf(endMark, start);
  if (start < 0 || end < 0) throw new Error("renderFiles selection step not found");
  return new Function(src.slice(start, end + endMark.length));
}

function gitPanelHost(files) {
  const names = [
    "  async show(cwd) {",
    "  isSelectedRow(el) {",
    "  selectedRowAt(rows) {",
    "  selectRow(el) {",
    "  findFile(path) {",
    "  stageSelectedFile() {",
    "  navigateFiles(delta) {",
    "  highlightSelectedFile() {",
    "  showSelectedDiff() {",
    "  showListedSelectionDiff() {",
    "  activateFileRow(el) {",
    "  async toggleStage(path, isCurrentlyStaged) {",
  ];
  const body = names
    .map((signature) => appMethod(signature))
    .filter(Boolean)
    .map((text) => text + "\n  }");
  const make = new Function(
    "window",
    "document",
    "fetch",
    "diffModeForSelection",
    "statusLetter",
    "gitTopBody",
    "formatGitError",
    "isGitTopChanged",
    "return ({\n" + body.join(",\n") + "\n});",
  );
  const methods = make(
    {},
    { getElementById: () => null, activeElement: null },
    async () => ({ json: async () => ({ ok: true }) }),
    diffModeForSelection,
    statusLetter,
    () => ({}),
    (data, fallback) => fallback,
    () => false,
  );
  const selectionStep = renderFilesSelectionStep();
  const host = Object.assign(methods, {
    shown: [],
    rows: [],
    filesAfterRefresh: files,
    state: {
      selectedPath: null,
      selectedUntracked: false,
      selectedIndex: 0,
      diffMode: "working",
      rightView: "diff",
      files: { staged: [], changes: [], untracked: [] },
      root: "/repo",
    },
    panel: { classList: { remove() {}, contains: () => false } },
    async refresh() {
      this.state.files = this.filesAfterRefresh;
      this.rows = this.getAllFiles().map((file, index) => ({
        dataset: {
          path: file.path,
          index: String(index),
          untracked: String(file.untracked === true),
        },
        marked: false,
        classList: {
          toggle: (name, on) => {
            if (name === "selected") host.rows[index].marked = on;
          },
        },
        scrollIntoView() {},
      }));
      selectionStep.call(this);
    },
    getAllFiles() {
      const f = this.state.files;
      return [...f.staged, ...f.changes, ...f.untracked];
    },
    fileRows() {
      return this.rows;
    },
    markedPaths() {
      return this.rows.filter((row) => row.marked).map((row) => row.dataset.path);
    },
    showDiff(path) {
      this.shown.push(`${path} (${this.state.diffMode})`);
    },
    isSingleColumnLayout: () => false,
    updateDiffModeUI() {},
    showCommitStatus() {},
  });
  return host;
}

const changedReadme = {
  staged: [],
  changes: [{ path: "README.md" }],
  untracked: [{ path: "notes.txt" }],
};

test("app.js: Git opens with no row marked as selected, so none is marked without its diff", async () => {
  const host = gitPanelHost(changedReadme);
  await host.show("/repo");
  expect(host.markedPaths()).toEqual([]);
  expect(host.shown).toEqual([]);
  // The first j then marks the first row.
  host.navigateFiles(1);
  expect(host.markedPaths()).toEqual(["README.md"]);
});

test("app.js: a row the person picked keeps its diff after a stage and an unstage, on the side with its changes", async () => {
  const host = gitPanelHost(changedReadme);
  await host.show("/repo");
  host.activateFileRow(host.rows[0]);
  expect(host.shown).toEqual(["README.md (working)"]);
  host.filesAfterRefresh = {
    staged: [{ path: "README.md" }],
    changes: [],
    untracked: [{ path: "notes.txt" }],
  };
  await host.toggleStage("README.md", false);
  expect(host.markedPaths()).toEqual(["README.md"]);
  expect(host.shown.at(-1)).toBe("README.md (staged)");
  host.filesAfterRefresh = changedReadme;
  await host.toggleStage("README.md", true);
  expect(host.shown.at(-1)).toBe("README.md (working)");
  // Opening Git again keeps the picked row and shows its diff.
  await host.show("/repo");
  expect(host.markedPaths()).toEqual(["README.md"]);
  expect(host.shown.at(-1)).toBe("README.md (working)");
});

// A staged deletion and a new file at its path are two rows with one path.
test("app.js: Space and the diff take the selected one of two rows with one path", async () => {
  const removed = { path: "notes.txt", status: "D", stagedStatus: "D", staged: true };
  const fresh = { path: "notes.txt", status: "??", untracked: true };
  const host = gitPanelHost({ staged: [removed], changes: [], untracked: [fresh] });
  await host.show("/repo");
  const staged = [];
  host.toggleStage = (path, isStaged) => staged.push([path, isStaged]);
  const marked = () => host.rows.map((row) => row.marked);

  host.activateFileRow(host.rows[1]);
  expect(marked()).toEqual([false, true]);
  expect(host.findFile("notes.txt")).toBe(fresh);
  host.stageSelectedFile();
  expect(host.shown.at(-1)).toBe("notes.txt (working)");

  // k and j move between the two rows; Enter shows the selected one.
  host.navigateFiles(-1);
  expect(marked()).toEqual([true, false]);
  expect(host.findFile("notes.txt")).toBe(removed);
  host.stageSelectedFile();
  host.showSelectedDiff();
  expect(host.shown.at(-1)).toBe("notes.txt (staged)");
  host.navigateFiles(1);
  expect(marked()).toEqual([false, true]);
  expect(staged).toEqual([["notes.txt", undefined], ["notes.txt", true]]);

  // The selection stays on its row when the list is drawn anew.
  await host.refresh();
  expect(marked()).toEqual([false, true]);
  // Once the path has one row again, that row is the selected one.
  const added = { path: "notes.txt", status: "M", stagedStatus: "M", staged: true };
  host.filesAfterRefresh = { staged: [added], changes: [], untracked: [] };
  await host.refresh();
  expect(marked()).toEqual([true]);
  expect(host.findFile("notes.txt")).toBe(added);
});

test("app.js: focus on a row selects it also when the other row of its path is selected, and the diff reads the selected file", () => {
  expect(appMethod("  renderFiles() {")).toContain("if (this.isSelectedRow(el)) return;");
  expect(appMethod("  async showDiff(path) {")).toContain("const file = this.findFile(resolvedPath) || {");
});

test("app.js: the sentence of every discard refusal is shown in the panel and handed to the caller", async () => {
  const { discardKeptNote, formatGitError } = require("./git-error.js");
  const text = appMethod("  async discardFile(file) {") + "\n  }";
  let answer;
  const make = new Function(
    "fetch",
    "window",
    "statusLetter",
    "formatGitError",
    "gitTopBody",
    "discardKeptNote",
    `return ({ ${text} }).discardFile;`,
  );
  const discardFile = make(
    async () => ({ json: async () => answer }),
    { confirm: () => true },
    statusLetter,
    formatGitError,
    gitTopBody,
    discardKeptNote,
  );
  const shown = [];
  const panel = {
    state: { cwd: "/repo", root: "/repo" },
    showCommitStatus: (...args) => shown.push(args),
    async refresh() {},
  };
  const message = 'What to do about "a.txt".';
  for (const reason of [
    "path_in_the_way",
    "nested_repository",
    "staged_deletion",
    "unresolved_conflict",
    "intent_to_add",
    "submodule",
    "only_staged",
  ]) {
    answer = { error: "Discard refused", reason, paths: ["a.txt"], message };
    const result = await discardFile.call(panel, { path: "a.txt", status: "M" });
    expect(shown.pop()).toEqual([`Discard refused: ${message}`, "error"]);
    expect(result).toEqual({ ok: false, error: `Discard refused: ${message}` });
  }
  // The row was of an older list: that one is read again first.
  answer = { error: "Discard refused", reason: "nothing_to_discard", paths: ["a.txt"], message };
  const error = `Discard refused: ${message} The list was read again.`;
  panel.refresh = async () => void shown.push("refresh");
  expect(await discardFile.call(panel, { path: "a.txt", status: "M" })).toEqual({ ok: false, error });
  expect(shown.splice(0)).toEqual(["refresh", [error, "error"]]);
  panel.refresh = async () => {};
  answer = { ok: true };
  expect(await discardFile.call(panel, { path: "a.txt", status: "M" })).toEqual({ ok: true });
  expect(shown).toEqual([[""]]);
});

// The actions of the Git panel, read out of app.js, on a panel with a real
// status line. `answer` is the server's (a function that throws: no answer).
function gitActionPanel() {
  const { discardKeptNote, formatGitError } = require("./git-error.js");
  const text = [
    "  async loadBranches() {",
    "  async switchBranch(branch, cwd = this.state.cwd || this.currentCwd) {",
    "  async syncAction(op) {",
    "  async stashPush() {",
    "  async stashAction(action, index, listId = null) {",
    "  async stagePaths(paths, unstage) {",
    "  async discardFile(file) {",
    "  async resolveConflict(path, mode) {",
    "  async toggleStage(path, isCurrentlyStaged) {",
    '  showCommitStatus(text, kind = "info") {',
  ].map((signature) => appMethod(signature) + "\n  }");
  const line = { textContent: "", className: "" };
  const window = {
    confirm: () => true,
    prompt: () => "",
    MergeConflicts: { resolveConflicts: () => ({ ok: true, content: "y" }) },
  };
  const page = { answer: () => ({ ok: true }), line, refreshes: 0, window };
  const methods = new Function(
    "fetch",
    "window",
    "console",
    "statusLetter",
    "formatGitError",
    "formatGitCheckoutError",
    "gitTopBody",
    "isGitTopChanged",
    "setTimeout",
    "discardKeptNote",
    "return ({\n" + text.join(",\n") + "\n});",
  )(
    async () => {
      const data = page.answer();
      return { ok: !data.error, status: data.error ? 409 : 200, json: async () => data };
    },
    window,
    { error() {} },
    statusLetter,
    formatGitError,
    () => "",
    gitTopBody,
    isGitTopChanged,
    () => 0,
    discardKeptNote,
  );
  page.git = Object.assign(methods, {
    state: { cwd: "/repo", root: "/repo", branches: { current: "main" }, sync: { upstream: "origin/main" } },
    panel: { querySelector: (sel) => (sel === "#git-commit-status" ? line : null) },
    statusAbsPath: (path) => `/repo/${path}`,
    async refresh() {
      page.refreshes += 1;
    },
    renderSyncState() {},
    renderBranches() {},
    showListedSelectionDiff() {},
  });
  return page;
}

test("app.js: an action of the Git panel that worked takes away the sentence of an earlier failure", async () => {
  const page = gitActionPanel();
  for (const [name, ...args] of [
    ["discardFile", { path: "a.txt", status: "M" }],
    ["stagePaths", ["a.txt"], false],
    ["toggleStage", "a.txt", true],
    ["stashAction", "pop", 0],
    ["switchBranch", "next"],
  ]) {
    page.git.showCommitStatus("Discard refused: What to do.", "error");
    await page.git[name](...args);
    expect([name, page.line.textContent, page.line.className]).toEqual([name, "", "git-commit-status info"]);
  }
});

// The IDE Source Control view shows what these hand back, because the panel's
// status line is hidden there.
test("app.js: every action hands its caller the sentence the Git panel shows, also when no answer came", async () => {
  const page = gitActionPanel();
  const noAnswer = () => {
    throw new TypeError("Failed to fetch");
  };
  const refusal = () => ({ error: "Git failed", message: "What to do." });
  const said = "Git failed: What to do.";
  for (const [name, args, lost] of [
    ["syncAction", ["pull"], "pull failed: network error"],
    ["syncAction", ["push"], "push failed: network error"],
    ["syncAction", ["fetch"], "fetch failed: network error"],
    ["stashPush", [], "Stash failed: network error"],
    ["stashAction", ["pop", 0], "Stash failed: network error"],
    ["stagePaths", [["a.txt"], false], "Stage failed: network error"],
    ["stagePaths", [["a.txt"], true], "Unstage failed: network error"],
    ["toggleStage", ["a.txt", false], "Stage failed: network error"],
    ["toggleStage", ["a.txt", true], "Unstage failed: network error"],
    ["discardFile", [{ path: "a.txt", status: "M" }], "Discard failed: network error"],
    ["resolveConflict", ["a.txt", "ours"], "Resolve failed: network error"],
  ]) {
    for (const [answer, error] of [[refusal, said], [noAnswer, lost]]) {
      page.answer = answer;
      page.line.textContent = "";
      const result = await page.git[name](...args);
      expect([name, result]).toEqual([name, { ok: false, error }]);
      expect([name, page.line.textContent, page.line.className]).toEqual([name, error, "git-commit-status error"]);
    }
    page.answer = () => ({ ok: true, content: "x" });
    expect([name, await page.git[name](...args)]).toEqual([name, { ok: true }]);
  }
  expect(await page.git.switchBranch("next")).toEqual({ ok: true });
  // Without the Git actions on this server the same sentence goes both ways.
  page.window.AccessDenied = { describeUnavailableSurface: () => ({ text: "Not here." }) };
  expect(await page.git.syncAction("pull")).toEqual({ ok: false, error: "Not here." });
});

test("app.js: a list of branches that could not be read says why and keeps the old one", async () => {
  const page = gitActionPanel();
  const { git, line } = page;
  git.state.branches.list = ["main", "old"];
  const lost = () => {
    throw new TypeError("Failed to fetch");
  };
  for (const [answer, error] of [
    [() => ({ error: "Git branch failed", message: "fatal: bad ref" }), "Git branch failed: fatal: bad ref"],
    [() => ({ error: "Not a git repository", reason: "not_a_repository" }), "Not a git repository"],
    [() => ({}), "The server's answer could not be read."],
    [lost, "The branches could not be read: network error"],
  ]) {
    page.answer = answer;
    line.textContent = "";
    expect(await git.loadBranches()).toEqual({ ok: false, error });
    expect([line.textContent, line.className]).toEqual([error, "git-commit-status error"]);
    expect(git.state.branches).toEqual({ current: "main", list: ["main", "old"] });
  }
  page.answer = () => ({ branches: ["main", "new"] });
  expect(await git.loadBranches()).toEqual({ ok: true });
  expect([line.textContent, git.state.branches.list]).toEqual(["", ["main", "new"]]);
});

test("app.js: an answer about the branches of a folder that the panel has left is ignored, an error too", async () => {
  const page = gitActionPanel();
  const { git, line } = page;
  for (const [name, answer] of [
    ["a list", () => ({ branches: ["other"], current: "other" })],
    ["a refusal", () => ({ error: "Git branch failed" })],
    ["no answer", () => { throw new TypeError("Failed to fetch"); }],
  ]) {
    git.state.cwd = "/repo";
    git.state.branches = { current: "main", list: ["main"] };
    line.textContent = "Commit failed";
    page.answer = () => {
      git.state.cwd = "/next"; // the panel moves while the server is asked
      return answer();
    };
    expect([name, await git.loadBranches()]).toEqual([name, undefined]);
    expect([name, line.textContent, git.state.branches]).toEqual([
      name,
      "Commit failed",
      { current: "main", list: ["main"] },
    ]);
  }
  // A refresh in the same folder meanwhile changes nothing: the answer counts.
  git.state.cwd = "/repo";
  git._refreshGeneration = 1;
  page.answer = () => {
    git._refreshGeneration += 1;
    return { branches: ["main", "new"] };
  };
  expect(await git.loadBranches()).toEqual({ ok: true });
  expect(git.state.branches.list).toEqual(["main", "new"]);
});

test("app.js: a discard that failed or got no answer reads the status again and keeps its sentence", async () => {
  const page = gitActionPanel();
  page.answer = () => ({ error: "Discard failed", message: "Some files may already be restored." });
  await page.git.discardFile({ path: "a.txt", status: "M" });
  expect([page.refreshes, page.line.textContent]).toEqual([1, "Discard failed: Some files may already be restored."]);
  page.answer = () => {
    throw new TypeError("Failed to fetch");
  };
  await page.git.discardFile({ path: "a.txt", status: "M" });
  expect([page.refreshes, page.line.textContent]).toEqual([2, "Discard failed: network error"]);
});

test("app.js: a discard that left something on the disk says so in the panel and to its caller", async () => {
  const page = gitActionPanel();
  page.answer = () => ({ ok: true, discarded: { tracked: [], untracked: [] }, kept: ["build/"] });
  const note = '"build" is still on the disk because Git ignores it or could not remove it.';
  expect(await page.git.discardFile({ path: "build/", status: "??", untracked: true })).toEqual({ ok: true, note });
  expect([page.refreshes, page.line.textContent, page.line.className]).toEqual([1, note, "git-commit-status info"]);
  // The next one that leaves nothing is silent and takes the sentence away.
  page.answer = () => ({ ok: true, discarded: { tracked: [], untracked: ["a.txt"] } });
  expect(await page.git.discardFile({ path: "a.txt", status: "??", untracked: true })).toEqual({ ok: true });
  expect(page.line.textContent).toBe("");
});
