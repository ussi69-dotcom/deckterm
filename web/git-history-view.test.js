import { test, expect } from "bun:test";
import { historyRows, GitHistoryViewController } from "./git-history-view.js";

// ── historyRows pure helper ───────────────────────────────────────────────────

test("historyRows maps commits to display rows with expected fields", () => {
  const commits = [
    {
      hash: "abc1234",
      fullHash: "abc1234abcdef1234abcdef1234abcdef12345678",
      message: "fix: correct the thing",
      author: "Alice",
      date: "2020-01-01T00:00:00Z",
      graph: "*",
    },
    {
      hash: "def5678",
      fullHash: "def5678def5678def5678def5678def567890ab",
      message: "feat: add stuff\n\nLonger body here.",
      author: "Bob",
      date: "2020-01-02T00:00:00Z",
      graph: "| *",
    },
  ];
  const rows = historyRows(commits);
  expect(rows).toHaveLength(2);

  expect(rows[0].shortHash).toBe("abc1234");
  expect(rows[0].fullHash).toBe("abc1234abcdef1234abcdef1234abcdef12345678");
  expect(rows[0].subject).toBe("fix: correct the thing");
  expect(rows[0].author).toBe("Alice");
  expect(rows[0].graph).toBe("*");
  // dateLabel should be a non-empty relative string (exact value is time-dependent)
  expect(typeof rows[0].dateLabel).toBe("string");
  expect(rows[0].dateLabel.length).toBeGreaterThan(0);

  // Multi-line message: subject is first line only
  expect(rows[1].subject).toBe("feat: add stuff");
  expect(rows[1].graph).toBe("| *");
});

test("historyRows returns empty array for empty/null input", () => {
  expect(historyRows([])).toHaveLength(0);
  expect(historyRows(null)).toHaveLength(0);
  expect(historyRows(undefined)).toHaveLength(0);
});

test("historyRows skips entries without a hash", () => {
  const commits = [
    {
      hash: "abc1234",
      fullHash: "abc1234abc1234abc1234abc1234abc123456789",
      message: "ok",
      author: "A",
      date: "",
    },
    { message: "no hash at all" },
    null,
  ];
  const rows = historyRows(commits);
  expect(rows).toHaveLength(1);
  expect(rows[0].shortHash).toBe("abc1234");
});

test("historyRows uses fullHash.slice(0,7) when hash is missing", () => {
  const commits = [
    {
      fullHash: "aaabbbcccdddeee111222333444555666777888",
      message: "only fullHash",
      author: "X",
      date: "",
    },
  ];
  const rows = historyRows(commits);
  expect(rows[0].shortHash).toBe("aaabbbc");
});

test("historyRows dateLabel is empty string for missing/invalid date", () => {
  const commits = [
    {
      hash: "aaa0000",
      fullHash: "aaa0000aaa0000aaa0000aaa0000aaa000012345",
      message: "m",
      author: "A",
      date: "",
    },
    {
      hash: "bbb1111",
      fullHash: "bbb1111bbb1111bbb1111bbb1111bbb111123456",
      message: "m",
      author: "A",
      date: "not-a-date",
    },
  ];
  const rows = historyRows(commits);
  expect(rows[0].dateLabel).toBe("");
  expect(rows[1].dateLabel).toBe("");
});

// ── GitHistoryViewController DOM-free harness ─────────────────────────────────
//
// Uses the same minimal fake-element + fake-document pattern as git-scm-view.test.js.

function makeFakeEl() {
  const el = {
    _children: [],
    _listeners: {},
    _classes: new Set(),
    innerHTML: "",
    textContent: "",
    dataset: {},
    parentElement: null,
    classList: {
      toggle(name, force) {
        const want = force === undefined ? !el._classes.has(name) : !!force;
        if (want) el._classes.add(name);
        else el._classes.delete(name);
        return want;
      },
      add(...names) {
        for (const n of names) el._classes.add(n);
      },
      remove(...names) {
        for (const n of names) el._classes.delete(n);
      },
      contains(name) {
        return el._classes.has(name);
      },
    },
    getAttribute() {
      return null;
    },
    setAttribute() {},
    addEventListener(type, fn) {
      (el._listeners[type] = el._listeners[type] || []).push(fn);
    },
    removeEventListener(type, fn) {
      const arr = el._listeners[type] || [];
      const i = arr.indexOf(fn);
      if (i >= 0) arr.splice(i, 1);
    },
    appendChild(child) {
      if (child.parentElement && child.parentElement !== el) {
        const idx = child.parentElement._children.indexOf(child);
        if (idx >= 0) child.parentElement._children.splice(idx, 1);
      }
      if (!el._children.includes(child)) el._children.push(child);
      child.parentElement = el;
      return child;
    },
    removeChild(child) {
      const idx = el._children.indexOf(child);
      if (idx >= 0) el._children.splice(idx, 1);
      child.parentElement = null;
    },
    querySelector(sel) {
      // Resolve against el._subs if present
      if (el._subs && Object.prototype.hasOwnProperty.call(el._subs, sel)) {
        return el._subs[sel];
      }
      return null;
    },
    querySelectorAll() {
      return [];
    },
    closest(sel) {
      // Minimal: check dataset.fullHash for .ide-history-row
      if (sel === ".ide-history-row" && el.dataset?.fullHash !== undefined)
        return el;
      return null;
    },
    _subs: {},
  };
  return el;
}

function makeFakeDoc() {
  return {
    createElement() {
      return makeFakeEl();
    },
  };
}

// A fetch stub that resolves with the given commits array.
function makeFetchStub(commits, { status = 200 } = {}) {
  return async (url) => {
    makeFetchStub._lastUrl = url;
    return {
      ok: status >= 200 && status < 300,
      status,
      json: async () => ({ commits }),
    };
  };
}
makeFetchStub._lastUrl = null;

function makeController(overrides = {}) {
  const doc = overrides.document || makeFakeDoc();
  const container = makeFakeEl();
  const tmCalls = [];
  const ctl = new GitHistoryViewController({
    document: doc,
    fetchImpl: overrides.fetchImpl || makeFetchStub([]),
    getTerminalManager: () => ({
      openDiffTab(opts) {
        tmCalls.push(opts);
      },
    }),
    getCwd: () => overrides.cwd || "/repo",
    path: overrides.path || null,
  });
  return { ctl, container, doc, tmCalls };
}

// ── mount / unmount ───────────────────────────────────────────────────────────

test("mount() appends a root element to the container", async () => {
  const { ctl, container } = makeController();
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 10));
  expect(container._children).toHaveLength(1);
  expect(container._children[0].className).toBe("ide-history-view");
  ctl.unmount();
});

test("unmount() removes the root from the container", async () => {
  const { ctl, container } = makeController();
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 10));
  ctl.unmount();
  expect(container._children).toHaveLength(0);
  expect(ctl.root).toBeNull();
});

test("double mount() is safe (unmounts first before re-mounting)", async () => {
  const { ctl, container } = makeController();
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 10));
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 10));
  // Only one root child after double mount
  expect(container._children).toHaveLength(1);
  ctl.unmount();
});

// ── lazy fetch ────────────────────────────────────────────────────────────────

test("mount() fetches /api/git/log with the cwd", async () => {
  let capturedUrl = null;
  const fetchStub = async (url) => {
    capturedUrl = url;
    return { ok: true, json: async () => ({ commits: [] }) };
  };
  const { ctl, container } = makeController({
    fetchImpl: fetchStub,
    cwd: "/my/repo",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  expect(capturedUrl).toContain("/api/git/log");
  expect(capturedUrl).toContain(encodeURIComponent("/my/repo"));
  ctl.unmount();
});

test("when path is set, fetch URL includes path param (per-file scoping 6b)", async () => {
  let capturedUrl = null;
  const fetchStub = async (url) => {
    capturedUrl = url;
    return { ok: true, json: async () => ({ commits: [] }) };
  };
  const { ctl, container } = makeController({
    fetchImpl: fetchStub,
    cwd: "/repo",
    path: "src/foo.js",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  expect(capturedUrl).toContain("path=");
  expect(capturedUrl).toContain(encodeURIComponent("src/foo.js"));
  ctl.unmount();
});

test("when path is null, fetch URL does NOT include path param (repo-wide 6a)", async () => {
  let capturedUrl = null;
  const fetchStub = async (url) => {
    capturedUrl = url;
    return { ok: true, json: async () => ({ commits: [] }) };
  };
  const { ctl, container } = makeController({
    fetchImpl: fetchStub,
    path: null,
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  expect(capturedUrl).not.toContain("path=");
  ctl.unmount();
});

// ── empty + error states ──────────────────────────────────────────────────────

test("empty commits list renders 'No history' message", async () => {
  const fetchStub = async () => ({
    ok: true,
    json: async () => ({ commits: [] }),
  });
  const { ctl, container } = makeController({ fetchImpl: fetchStub });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  const root = container._children[0];
  expect(root.innerHTML).toContain("No history");
  ctl.unmount();
});

test("fetch error renders an error message", async () => {
  const fetchStub = async () => {
    throw new Error("network failure");
  };
  const { ctl, container } = makeController({ fetchImpl: fetchStub });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  const root = container._children[0];
  expect(root.innerHTML).toContain("network failure");
  ctl.unmount();
});

test("HTTP error response renders an error message", async () => {
  const fetchStub = async () => ({
    ok: false,
    status: 403,
    json: async () => ({ error: "Forbidden path" }),
  });
  const { ctl, container } = makeController({ fetchImpl: fetchStub });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  const root = container._children[0];
  expect(root.innerHTML).toContain("Forbidden path");
  ctl.unmount();
});

// A click on the row of `hash`, as the browser would report it.
function clickRow(ctl, hash) {
  const row = makeFakeEl();
  row.dataset.fullHash = hash;
  ctl._onClick({
    target: { closest: (sel) => (sel === ".ide-history-row" ? row : null) },
  });
}

const settle = () => new Promise((r) => setTimeout(r, 10));

function commitNamed(message, digit) {
  return {
    hash: digit.repeat(7),
    fullHash: digit.repeat(40),
    message,
    author: "A",
    date: "",
    graph: "*",
  };
}

test("a commit's file list that could not be read is shown as a failure, not as 'No files', and is asked again", async () => {
  const commit = commitNamed("one", "a");
  const answers = [
    async () => ({
      ok: false,
      status: 400,
      json: async () => ({
        error: "Git diff-tree failed",
        message: "fatal: bad object <aaaa>",
      }),
    }),
    async () => {
      throw new Error("network failure");
    },
    // An answer that is no file list (a sign-in page, say) is no empty commit.
    async () => ({
      ok: true,
      status: 200,
      json: async () => {
        throw new SyntaxError("not JSON");
      },
    }),
    async () => ({ ok: true, status: 200, json: async () => ({ files: [] }) }),
  ];
  const { ctl, container } = makeController({
    fetchImpl: async (url) =>
      String(url).includes("/api/git/commit-files")
        ? answers.shift()()
        : { ok: true, json: async () => ({ commits: [commit] }) },
  });
  ctl.mount(container);
  await settle();
  const root = container._children[0];

  clickRow(ctl, commit.fullHash);
  await settle();
  expect(root.innerHTML).toContain(
    "Git diff-tree failed: fatal: bad object &lt;aaaa&gt;",
  );
  expect(root.innerHTML).not.toContain("No files");

  // Collapsed and expanded again: the list is asked for again.
  clickRow(ctl, commit.fullHash);
  clickRow(ctl, commit.fullHash);
  await settle();
  expect(root.innerHTML).toContain("network failure");
  expect(root.innerHTML).not.toContain("bad object");
  expect(root.innerHTML).not.toContain("No files");

  clickRow(ctl, commit.fullHash);
  clickRow(ctl, commit.fullHash);
  await settle();
  expect(root.innerHTML).toContain("ide-history-error");
  expect(root.innerHTML).not.toContain("No files");

  // A commit that really changed no file still says so.
  clickRow(ctl, commit.fullHash);
  clickRow(ctl, commit.fullHash);
  await settle();
  expect(root.innerHTML).toContain("No files");
  expect(root.innerHTML).not.toContain("ide-history-error");
  ctl.unmount();
});

test("a history answer that holds no list is shown as a failure, not as 'No history'", async () => {
  for (const body of [{}, { commits: null }, { commits: "none" }, null]) {
    const { ctl, container } = makeController({
      fetchImpl: async () => ({ ok: true, status: 200, json: async () => body }),
    });
    ctl.mount(container);
    await settle();
    const html = container._children[0].innerHTML;
    expect(html).toContain("The server&#39;s answer could not be read.");
    expect(html).toContain("ide-history-error");
    expect(html).not.toContain("No history");
    ctl.unmount();
  }
});

// ── The list belongs to the folder shown ──────────────────────────────────────

// A controller whose folder can change, and whose answers the test gives.
function folderHarness() {
  const state = { cwd: "/old" };
  const waiting = [];
  const ctl = new GitHistoryViewController({
    document: makeFakeDoc(),
    fetchImpl: (url) =>
      new Promise((resolve) => {
        waiting.push({
          url: String(url),
          answer: (body, status = 200) =>
            resolve({
              ok: status < 300,
              status,
              json: async () => body,
            }),
        });
      }),
    getTerminalManager: () => null,
    getCwd: () => state.cwd,
  });
  const container = makeFakeEl();
  ctl.mount(container);
  return { state, waiting, ctl, html: () => container._children[0].innerHTML };
}

test("a late history answer of the folder before is not shown for the new folder", async () => {
  const { state, waiting, ctl, html } = folderHarness();
  // The folder changes while the first folder's history is still loading.
  state.cwd = "/new";
  void ctl.refresh();
  expect(waiting.map((w) => w.url)).toEqual([
    "/api/git/log?cwd=%2Fold&limit=50",
    "/api/git/log?cwd=%2Fnew&limit=50",
  ]);
  waiting[0].answer({ commits: [commitNamed("old commit", "a")] });
  await settle();
  expect(html()).toContain("Loading history");
  expect(html()).not.toContain("old commit");
  waiting[1].answer({ commits: [commitNamed("new commit", "b")] });
  await settle();
  expect(html()).toContain("new commit");
  expect(html()).not.toContain("old commit");
  // The same folder asked twice at once is still one request.
  void ctl.refresh();
  void ctl.refresh();
  expect(waiting).toHaveLength(3);
  ctl.unmount();
});

test("a failed file list of the folder before is not carried over to the new folder", async () => {
  // Two copies of one repository hold the same commit.
  const commit = commitNamed("shared", "c");
  const { state, waiting, ctl, html } = folderHarness();
  waiting[0].answer({ commits: [commit] });
  await settle();
  clickRow(ctl, commit.fullHash);
  expect(waiting[1].url).toContain("commit-files?cwd=%2Fold");
  state.cwd = "/new";
  void ctl.refresh();
  waiting[1].answer({ error: "Git diff-tree failed" }, 400);
  waiting[2].answer({ commits: [commit] });
  await settle();
  expect(html()).toContain("shared");
  expect(html()).not.toContain("Git diff-tree failed");
  // The commit opens again with the new folder's own answer.
  clickRow(ctl, commit.fullHash);
  expect(waiting[3].url).toContain("commit-files?cwd=%2Fnew");
  waiting[3].answer({ files: [{ status: "M", path: "a.txt" }] });
  await settle();
  expect(html()).toContain("a.txt");
  ctl.unmount();
});

// ── The Git panel's own history list and file timeline (app.js) ───────────────
//
// GitManager is no module export, so its methods are read out of app.js and
// run against a stand-in panel and answers the test gives.

function gitManagerHost() {
  const { readFileSync } = require("node:fs");
  const scm = require("./git-scm.js");
  const { formatGitError, gitDiskSide, gitShowSide } = require("./git-error.js");
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const src = app.slice(app.indexOf("class GitManager {"));
  const bodies = [
    "  async refresh() {",
    "  async loadHistory(cwd, stale) {",
    "  renderStatusFailure(statusData, cwd) {",
    "  async loadStashes(cwd, stale) {",
    "  async stashAction(action, index, listId = null) {",
    "  renderStashes() {",
    "  renderHistory() {",
    "  clearTimeline() {",
    "  clearDiff() {",
    "  async showDiff(path) {",
    "  async showPatchDiff(path) {",
    "  async fetchDiffSource(source, relPath, options) {",
    "  async fetchRevisionContent(ref, relPath, options) {",
    "  async renderMergeDiff(original, modified, relPath) {",
    "  async buildMergeView(container, original, modified, relPath) {",
    "  async showTimelineDiff(index) {",
    "  async showTimeline(path) {",
    "  renderTimeline(path) {",
    "  toggleBranches() {",
    "  async loadBranches() {",
    "  renderBranches() {",
    "  async switchBranch(branch, cwd = this.state.cwd || this.currentCwd) {",
  ]
    .map((signature) => {
      const start = src.indexOf("\n" + signature + "\n");
      return start < 0
        ? ""
        : src
            .slice(start, src.indexOf("\n  }\n", start))
            .replace('import("/vendor/codemirror.js")', "loadEditor()") + "\n  }";
    })
    .filter(Boolean);
  const waiting = [];
  const fetchStub = (url, init) =>
    new Promise((resolve, reject) => {
      waiting.push({
        url: String(url),
        sent: init?.body ? JSON.parse(init.body) : null,
        answer: (body, status = 200) =>
          resolve({ ok: status < 300, status, json: async () => body }),
        fail: () => reject(new Error("network failure")),
      });
    });
  const globals = {
    ...scm,
    formatGitError,
    gitDiskSide,
    gitShowSide,
    // The diff editor's code, asked for with the first diff.
    loadEditor: () => fetchStub("the diff editor"),
    fetch: fetchStub,
    window: { GitTimeline: require("./git-timeline.js") },
    console: { error() {} },
  };
  const elements = new Map();
  // The Branches list starts closed; its rows are read out of its HTML.
  const branchList = makeFakeEl();
  branchList.classList.add("hidden");
  let rows = [];
  branchList.querySelectorAll = () => {
    rows = [...branchList.innerHTML.matchAll(/git-branch-item " data-branch="([^"]*)"/g)].map(
      ([, branch]) => ({
        dataset: { branch },
        addEventListener(_type, handler) {
          this.press = handler;
        },
      }),
    );
    return rows;
  };
  elements.set("#git-branches", branchList);
  const host = new Function(
    ...Object.keys(globals),
    "return ({\n" + bodies.join(",\n") + "\n});",
  )(...Object.values(globals));
  const quiet = [
    "renderSyncState",
    "renderFiles",
    "highlightSelectedFile",
    "updateDiffModeUI",
    "closeOverflowMenu",
    "showCommitStatus",
  ];
  Object.assign(host, Object.fromEntries(quiet.map((name) => [name, () => {}])), {
    state: {
      cwd: "/old",
      branches: {},
      commits: [],
      stashes: [],
      rightView: "diff",
      selectedPath: null,
    },
    _refreshGeneration: 0,
    _timelineRequest: 0,
    _diffRequest: 0,
    panel: {
      classList: { add() {}, remove() {}, toggle() {}, contains: () => false },
      querySelector(sel) {
        if (!elements.has(sel)) elements.set(sel, makeFakeEl());
        return elements.get(sel);
      },
    },
    getAllFiles: () => [{ path: "a.txt" }],
    findFile: (path) => ({ path, status: "M" }),
    statusAbsPath: (path) => `${host.state.root}/${path}`,
    getDiffLayout: () => "inline",
    showDiffContent(text) {
      this.panel.querySelector("#git-diff").innerHTML = text;
    },
    escapeHtml: (text) => String(text ?? ""),
    truncateMessage: (text) => text,
    formatDate: () => "",
  });
  // Answers the oldest request not answered yet, whose address must match.
  const next = async (part, action) => {
    const request = waiting.shift();
    expect(request?.url).toContain(part);
    action(request);
    await settle();
  };
  return {
    host,
    waiting,
    next,
    window: globals.window,
    branches: () => branchList.innerHTML,
    branchRows: () => rows,
    history: () => host.panel.querySelector("#git-history").innerHTML,
    timeline: () => host.panel.querySelector("#git-timeline").innerHTML,
    stashes: () => host.panel.querySelector("#git-stashes").innerHTML,
  };
}

const statusOf = (root) => ({ branch: "main", files: [], root, rootInGrant: true });

test("app.js: a failed history call shows its reason in the Git panel, not 'No commits' or the rows from before", async () => {
  const { host, next, history } = gitManagerHost();
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) =>
    r.answer({ commits: [commitNamed("old commit", "a")] }),
  );
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  expect(history()).toContain("old commit");

  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) =>
    r.answer({ error: "Git log failed", message: "fatal: bad object HEAD" }, 400),
  );
  expect(history()).toContain("Git log failed: fatal: bad object HEAD");
  expect(history()).toContain('class="error"');
  expect(history()).not.toContain("old commit");
  expect(host.state.commits).toEqual([]);
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));

  // No answer at all is a failure too, and the stashes are still asked for.
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.fail());
  expect(history()).toContain("Failed to load history");
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));

  // A repository without a commit still says so.
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  expect(history()).toContain("No commits");
});

test("app.js: a history answer that holds no list is shown as a failure in the Git panel, not as 'No commits'", async () => {
  for (const body of [{}, { commits: null }, { commits: "none" }]) {
    const { host, next, history } = gitManagerHost();
    void host.refresh();
    await next("/api/git/status", (r) => r.answer(statusOf("/old")));
    await next("/api/git/log", (r) => r.answer(body));
    expect(history()).toContain("The server's answer could not be read.");
    expect(history()).toContain('class="error"');
    expect(history()).not.toContain("No commits");
    expect(host.state.commits).toEqual([]);
    // The stashes are still asked for.
    await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  }
});

test("app.js: a failed stash list says so in the Git panel and takes the old rows away", async () => {
  const { host, next, stashes } = gitManagerHost();
  const refreshWith = async (action) => {
    void host.refresh();
    await next("/api/git/status", (r) => r.answer(statusOf("/old")));
    await next("/api/git/log", (r) => r.answer({ commits: [] }));
    await next("/api/git/stash", action);
  };
  const failures = [
    [
      (r) => r.answer({ error: "Git stash failed", message: "fatal: bad ref" }, 400),
      "Git stash failed: fatal: bad ref",
    ],
    [(r) => r.answer({}), "The server's answer could not be read."],
    [(r) => r.answer({ stashes: null }), "The server's answer could not be read."],
    [(r) => r.fail(), "The stashes could not be read."],
  ];
  for (const [action, reason] of failures) {
    await refreshWith((r) =>
      r.answer({ stashes: [{ index: 0, message: "old stash" }] }),
    );
    expect(stashes()).toContain("old stash");
    expect(stashes()).not.toContain('class="error"');

    await refreshWith(action);
    expect(stashes()).toContain("The stashes could not be read.");
    expect(stashes()).toContain(reason);
    expect(stashes()).toContain('class="error"');
    expect(stashes()).not.toContain("old stash");
    expect(host.state.stashes).toEqual([]);
  }
  // A repository without a stash shows neither rows nor an error.
  await refreshWith((r) => r.answer({ stashes: [] }));
  expect(stashes()).toBe("");
});

test("app.js: a stash action names the list its row was in, and a list that changed is read again and said", async () => {
  const { host, next, waiting, stashes } = gitManagerHost();
  const said = [];
  host.showCommitStatus = (text, kind) => said.push([text, kind]);
  const readList = async (answer) => {
    await next("/api/git/status", (r) => r.answer(statusOf("/old")));
    await next("/api/git/log", (r) => r.answer({ commits: [] }));
    await next("/api/git/stash?", (r) => r.answer(answer));
  };
  // The pressed row goes with the list it was drawn from.
  const pressed = [];
  const container = host.panel.querySelector("#git-stashes");
  let press;
  container.querySelectorAll = () => [{ addEventListener: (_type, handler) => (press = handler) }];
  const action = host.stashAction;
  host.stashAction = (...args) => void pressed.push(args);
  void host.refresh();
  await readList({ stashes: [{ index: 0, message: "mine" }], listId: "list-1" });
  const click = { target: { dataset: { action: "pop" }, closest: () => ({ dataset: { index: "0" } }) } };
  const firstRow = press;
  host.state.stashListId = "list-2";
  firstRow(click);
  expect(pressed).toEqual([["pop", 0, "list-1"]]);
  host.stashAction = action;

  const refused = host.stashAction("pop", 0, "list-1");
  expect(waiting[0].sent).toEqual({ cwd: "/old", action: "pop", index: 0, listId: "list-1" });
  await next("/api/git/stash", (r) =>
    r.answer({ error: "Git stash failed", reason: "stash_list_changed", message: "changed" }, 409),
  );
  await readList({ stashes: [{ index: 0, message: "an agent's" }, { index: 1, message: "mine" }], listId: "list-3" });
  const result = await refused;
  expect(result.ok).toBe(false);
  expect(result.error).toContain("nothing was done");
  expect(said.at(-1)).toEqual([result.error, "error"]);
  expect(stashes()).toContain("an agent's");

  // A server that names no list gets the request as before.
  void host.stashAction("apply", 1);
  expect(waiting[0].sent).toEqual({ cwd: "/old", action: "apply", index: 1 });
});

test("app.js: the Git panel never shows the stashes of the folder before", async () => {
  const { host, next, stashes } = gitManagerHost();
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) =>
    r.answer({ stashes: [{ index: 0, message: "old stash" }] }),
  );
  expect(stashes()).toContain("old stash");

  host.state.cwd = "/new";
  void host.refresh();
  expect(stashes()).toBe("");
  expect(host.state.stashes).toEqual([]);
  // Also when the status of the new folder never arrives.
  await next("/api/git/status?cwd=%2Fnew", (r) => r.fail());
  expect(stashes()).not.toContain("old stash");
});

test("app.js: a file timeline answer that holds no list is shown as a failure, not as an empty history", async () => {
  for (const body of [{}, { commits: null }, { commits: "none" }]) {
    const { host, next, timeline } = gitManagerHost();
    void host.showTimeline("a.txt");
    await next("/api/git/log", (r) => r.answer(body));
    expect(timeline()).toContain("The server's answer could not be read.");
    expect(timeline()).toContain('class="error"');
    expect(timeline()).not.toContain("No commit history");
  }
  // A file without a commit still says so.
  const { host, next, timeline } = gitManagerHost();
  void host.showTimeline("a.txt");
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  expect(timeline()).toContain("No commit history for this file");
});

test("app.js: the file timeline asks for as many commits as it says", async () => {
  const { host, next } = gitManagerHost();
  void host.showTimeline("a.txt");
  await next("limit=50", (r) => r.answer({ commits: [{ hash: "c0" }] }));
  expect(host.state.timelineEntries).toHaveLength(1);
});

test("app.js: the Git panel's history never shows the commits of the folder before", async () => {
  const { host, next, history } = gitManagerHost();
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) =>
    r.answer({ commits: [commitNamed("old commit", "a")] }),
  );
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));

  host.state.cwd = "/new";
  void host.refresh();
  expect(history()).toContain("Loading history");
  expect(host.state.commits).toEqual([]);
  // The status of the new folder does not arrive: no endless "Loading".
  await next("/api/git/status?cwd=%2Fnew", (r) => r.fail());
  expect(history()).toContain("Failed to load history");
  expect(history()).not.toContain("old commit");

  // A status that failed says why; it does not claim there are no commits.
  void host.refresh();
  await next("/api/git/status?cwd=%2Fnew", (r) =>
    r.answer({ error: "Git status failed", message: "fatal: bad object HEAD" }, 502),
  );
  expect(history()).toContain("Git status failed: fatal: bad object HEAD");
  expect(history()).not.toContain("No commits");
});

test("app.js: the file timeline belongs to the file and the folder shown", async () => {
  const { host, waiting, next, timeline } = gitManagerHost();
  host.state.rightView = "timeline";
  host.state.root = "/old";
  // Two files clicked one after the other: the first one's late answer is
  // dropped.
  void host.showTimeline("a.txt");
  void host.showTimeline("b.txt");
  const [first, second] = waiting.splice(0);
  second.answer({ commits: [commitNamed("commit of b", "b")] });
  await settle();
  first.answer({ commits: [commitNamed("commit of a", "a")] });
  await settle();
  expect(timeline()).toContain("commit of b");
  expect(timeline()).not.toContain("commit of a");

  // The folder changes while a history is loading: neither the rows nor the
  // late answer stay, and no file is selected until one is picked in the new one.
  host.state.selectedPath = "a.txt";
  void host.showTimeline("a.txt");
  const [late] = waiting.splice(0);
  host.state.cwd = "/new";
  void host.refresh();
  expect(timeline()).not.toContain("commit of");
  late.answer({ commits: [commitNamed("commit of old a", "c")] });
  await settle();
  expect(timeline()).not.toContain("commit of old a");
  await next("/api/git/status?cwd=%2Fnew", (r) => r.answer(statusOf("/new")));
  await next("/api/git/log?cwd=%2Fnew&limit=30", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  expect([waiting, timeline()]).toEqual([[], expect.stringContaining("Select a file")]);
  void host.showTimeline("a.txt");
  await next("/api/git/log?cwd=%2Fnew&path=a.txt", (r) =>
    r.answer({ commits: [commitNamed("commit of new a", "d")] }),
  );
  expect(timeline()).toContain("commit of new a");
});

// ── row click → openDiffTab ───────────────────────────────────────────────────

test("file-scope commit click calls openDiffTab with mode:'commit' and the fullHash", async () => {
  const commits = [
    {
      hash: "abc1234",
      fullHash: "abc1234abc1234abc1234abc1234abc123456789",
      message: "fix: something",
      author: "Alice",
      date: "2020-01-01T00:00:00Z",
      graph: "*",
    },
  ];
  const fetchStub = async () => ({ ok: true, json: async () => ({ commits }) });
  const { ctl, container, tmCalls } = makeController({
    fetchImpl: fetchStub,
    path: "a.js",
    cwd: "/repo",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));

  // Simulate a click on a row by calling _onClick with a fake event whose
  // target.closest(".ide-history-row") returns a row element with dataset.fullHash.
  const fakeRow = makeFakeEl();
  fakeRow.dataset.fullHash = "abc1234abc1234abc1234abc1234abc123456789";
  const fakeEvent = {
    target: {
      closest(sel) {
        return sel === ".ide-history-row" ? fakeRow : null;
      },
    },
  };
  ctl._onClick(fakeEvent);

  expect(tmCalls).toHaveLength(1);
  expect(tmCalls[0].mode).toBe("commit");
  expect(tmCalls[0].commit).toBe("abc1234abc1234abc1234abc1234abc123456789");
  expect(tmCalls[0].cwd).toBe("/repo");
  ctl.unmount();
});

test("row click with path set passes relPath to openDiffTab (6b)", async () => {
  const fetchStub = async () => ({
    ok: true,
    json: async () => ({ commits: [] }),
  });
  const { ctl, container, tmCalls } = makeController({
    fetchImpl: fetchStub,
    path: "src/bar.ts",
    cwd: "/repo",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));

  const fakeRow = makeFakeEl();
  fakeRow.dataset.fullHash = "deadbeefdeadbeefdeadbeefdeadbeefdeadbeef";
  ctl._onClick({
    target: {
      closest(sel) {
        return sel === ".ide-history-row" ? fakeRow : null;
      },
    },
  });

  expect(tmCalls).toHaveLength(1);
  expect(tmCalls[0].relPath).toBe("src/bar.ts");
  expect(tmCalls[0].mode).toBe("commit");
  expect(tmCalls[0].commit).toBe("deadbeefdeadbeefdeadbeefdeadbeefdeadbeef");
  ctl.unmount();
});

test("repo-scope commit click expands to its files (no openDiffTab) and fetches commit-files", async () => {
  const hash = "cafecafecafecafecafecafecafecafecafecafe";
  let lastUrl = null;
  const fetchStub = async (url) => {
    lastUrl = url;
    if (String(url).includes("/api/git/commit-files")) {
      return {
        ok: true,
        json: async () => ({
          files: [
            { status: "M", path: "src/app.js" },
            { status: "A", path: "docs/new.md" },
          ],
        }),
      };
    }
    return { ok: true, json: async () => ({ commits: [] }) };
  };
  const { ctl, container, tmCalls } = makeController({
    fetchImpl: fetchStub,
    path: null,
    cwd: "/repo",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));

  const fakeRow = makeFakeEl();
  fakeRow.dataset.fullHash = hash;
  ctl._onClick({
    target: {
      closest(sel) {
        return sel === ".ide-history-row" ? fakeRow : null;
      },
    },
  });
  await new Promise((r) => setTimeout(r, 20));

  // Repo-scope click expands, never opens a diff tab directly.
  expect(tmCalls).toHaveLength(0);
  expect(ctl._expanded.has(hash)).toBe(true);
  expect(lastUrl).toContain("/api/git/commit-files");
  expect(lastUrl).toContain(`commit=${hash}`);
  expect(ctl._commitFiles.get(hash)).toHaveLength(2);

  // A second click collapses it.
  ctl._onClick({
    target: { closest: (sel) => (sel === ".ide-history-row" ? fakeRow : null) },
  });
  expect(ctl._expanded.has(hash)).toBe(false);
  ctl.unmount();
});

test("clicking a file inside an expanded commit opens its single-file commit diff", async () => {
  const fetchStub = async () => ({
    ok: true,
    json: async () => ({ commits: [] }),
  });
  const { ctl, container, tmCalls } = makeController({
    fetchImpl: fetchStub,
    path: null,
    cwd: "/repo",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));

  const fakeFile = makeFakeEl();
  fakeFile.dataset.path = "src/app.js";
  fakeFile.dataset.commit = "f00ff00ff00ff00ff00ff00ff00ff00ff00ff00f";
  ctl._onClick({
    target: {
      closest(sel) {
        if (sel === ".ide-history-file") return fakeFile;
        return null;
      },
    },
  });

  expect(tmCalls).toHaveLength(1);
  expect(tmCalls[0].relPath).toBe("src/app.js");
  expect(tmCalls[0].mode).toBe("commit");
  expect(tmCalls[0].commit).toBe("f00ff00ff00ff00ff00ff00ff00ff00ff00ff00f");
  expect(tmCalls[0].cwd).toBe("/repo");
  ctl.unmount();
});

test("row click does nothing when terminalManager has no openDiffTab", async () => {
  const fetchStub = async () => ({
    ok: true,
    json: async () => ({ commits: [] }),
  });
  const { ctl, container } = makeController({ fetchImpl: fetchStub });
  // Override tm with one lacking openDiffTab
  ctl.getTerminalManagerFn = () => ({});
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));

  // Should not throw
  const fakeRow = makeFakeEl();
  fakeRow.dataset.fullHash = "aabbccdd";
  expect(() => {
    ctl._onClick({
      target: {
        closest(sel) {
          return sel === ".ide-history-row" ? fakeRow : null;
        },
      },
    });
  }).not.toThrow();
  ctl.unmount();
});

// ── A refused file history says why ──

test("a file history the server refuses shows its reason instead of an empty list", async () => {
  const message =
    "This folder is inside a repository whose top folder cannot be used from here (it lies outside the folder you have access to, belongs to another repository, or the server's root helper is older than this release). Open the Git panel in the repository's top folder.";
  const fetchStub = async () => ({
    ok: false,
    status: 409,
    json: async () => ({
      error: "Git log failed",
      reason: "git_top_unavailable",
      message,
    }),
  });
  const { ctl, container } = makeController({
    fetchImpl: fetchStub,
    path: "a.txt",
  });
  ctl.mount(container);
  await new Promise((r) => setTimeout(r, 20));
  const root = container._children[0];
  expect(root.innerHTML).toContain("Git log failed");
  expect(root.innerHTML).toContain(
    "Open the Git panel in the repository&#39;s top folder.",
  );
  expect(root.innerHTML).not.toContain("No history");
  ctl.unmount();
});

// ── Review of tree K, item 2: the file history names the top folder its
// status showed, and a refusal because it changed asks for a fresh status ──

test("a file history sends the gitTop it was made with, on every load; the repository history does not", async () => {
  const urls = [];
  const fetchStub = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ commits: [] }) };
  };
  const make = (path) =>
    new GitHistoryViewController({
      document: makeFakeDoc(),
      fetchImpl: fetchStub,
      getTerminalManager: () => null,
      getCwd: () => "/repo/sub",
      gitTop: "/repo",
      path,
    });
  const file = make("sub/a.txt");
  file.mount(makeFakeEl());
  await new Promise((r) => setTimeout(r, 20));
  expect(urls[0]).toContain("path=sub%2Fa.txt");
  expect(urls[0]).toContain("gitTop=%2Frepo");
  // A later load asks with the same pair: the top folder is a value kept
  // with the path, not read again from the panel.
  await file.refresh();
  expect(urls[1]).toContain("path=sub%2Fa.txt");
  expect(urls[1]).toContain("gitTop=%2Frepo");
  file.unmount();
  const repoWide = make(null);
  repoWide.mount(makeFakeEl());
  await new Promise((r) => setTimeout(r, 20));
  expect(urls[2]).not.toContain("gitTop=");
  repoWide.unmount();
});

test("a file history refused because the repository changed shows the message and calls onGitTopChanged", async () => {
  let changed = 0;
  const message =
    "The repository under this folder changed since this list was made. Nothing was changed. Refresh the Git panel and try again.";
  const ctl = new GitHistoryViewController({
    document: makeFakeDoc(),
    fetchImpl: async () => ({
      ok: false,
      status: 409,
      json: async () => ({
        error: "Git log failed",
        reason: "git_top_changed",
        message,
      }),
    }),
    getTerminalManager: () => null,
    getCwd: () => "/repo/sub",
    gitTop: "/repo",
    onGitTopChanged: () => {
      changed += 1;
    },
    path: "sub/a.txt",
  });
  ctl.mount(makeFakeEl());
  await new Promise((r) => setTimeout(r, 20));
  expect(changed).toBe(1);
  expect(ctl._error).toBe(`Git log failed: ${message}`);
  ctl.unmount();
});

test("a turned-off account: the history asks nothing and shows the refusal's sentence", async () => {
  const { setCallerAccountOff, describeAccessDenied } = require("./access-denied");
  const asked = [];
  const { ctl, container } = makeController({
    fetchImpl: async (url) => {
      asked.push(url);
      return { ok: true, status: 200, json: async () => ({ commits: [], files: [] }) };
    },
  });
  setCallerAccountOff(true);
  try {
    ctl.mount(container);
    await new Promise((r) => setTimeout(r, 10));
    await ctl._loadCommitFiles("abc");
    const { text } = describeAccessDenied({ reason: "user_disabled" });
    expect(ctl._error).toBe(text);
    expect(ctl._filesErrors.get("abc")).toBe(text);
    expect(asked).toEqual([]);
  } finally {
    setCallerAccountOff(false);
    ctl.unmount();
  }
});

// ── The Branches list of the Git panel after a change of folder ──────────────

// The panel in /old, with the branches of /old on screen.
async function panelWithBranches() {
  const panel = gitManagerHost();
  const { host, next } = panel;
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  host.toggleBranches();
  await next("/api/git/branches?cwd=%2Fold", (r) => r.answer({ branches: ["main", "old"], current: "main" }));
  expect(panel.branchRows().map((row) => row.dataset.branch)).toEqual(["old"]);
  return panel;
}

test("app.js: in another folder the old branches go at once and the open Branches list is read for it", async () => {
  const { host, waiting, next, branches, branchRows } = await panelWithBranches();
  const [oldRow] = branchRows();
  host.state.cwd = "/new";
  void host.refresh();
  expect([branches(), host.state.branches, host.panel.querySelector("#git-branch").textContent]).toEqual([
    "",
    { current: "", list: null },
    "",
  ]);
  await next("/api/git/status?cwd=%2Fnew", (r) => r.answer(statusOf("/new")));
  await next("/api/git/branches?cwd=%2Fnew", (r) => r.answer({ branches: ["main", "old", "new"], current: "main" }));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  // A row of the old list sends nothing, also when the new folder has that branch.
  oldRow.press();
  await settle();
  expect(waiting).toEqual([]);
  // A refresh in the same folder keeps the list and does not read it again.
  void host.refresh();
  expect(branchRows().map((row) => row.dataset.branch)).toEqual(["old", "new"]);
  await next("/api/git/status", (r) => r.answer(statusOf("/new")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  expect(waiting).toEqual([]);
  branchRows()[1].press();
  await next("/api/git/checkout", (r) => r.fail());
});

test("app.js: a closed Branches list, or a folder that is no repository, reads no branches after a change of folder", async () => {
  const closed = await panelWithBranches();
  closed.host.toggleBranches();
  closed.host.state.cwd = "/new";
  void closed.host.refresh();
  await closed.next("/api/git/status", (r) => r.answer(statusOf("/new")));
  expect(closed.waiting.map((r) => r.url)).toEqual(["/api/git/log?cwd=%2Fnew&limit=30"]);

  const none = await panelWithBranches();
  none.host.state.cwd = "/plain";
  void none.host.refresh();
  await none.next("/api/git/status", (r) => r.answer({ error: "Not a git repository", reason: "not_a_repository" }));
  expect([none.waiting, none.branches()]).toEqual([[], ""]);
});

test("app.js: 'Try again' of a lost checkout sends nothing once the panel has left the folder", async () => {
  const { host, waiting, next, branchRows, window } = await panelWithBranches();
  let notice = null;
  window.terminalManager = { showRefusalNotice: (options) => (notice = options) };
  branchRows()[0].press();
  await next("/api/git/checkout", (r) => r.fail());
  void notice.retry();
  await next("/api/git/checkout", (r) => r.fail());
  host.state.cwd = "/new";
  await notice.retry();
  expect(waiting).toEqual([]);
});

test("app.js: the IDE's Branches section is cleared at once, and read in place of the panel's own list when it is open", async () => {
  const { host, waiting, next, window } = await panelWithBranches();
  const calls = [];
  window.terminalManager = {
    scmView: {
      render() {},
      clearBranches: () => calls.push("cleared"),
      readShownBranches: () => Boolean(calls.push("read")),
    },
    async refreshExplorerDecorations() {},
  };
  host.state.cwd = "/new";
  void host.refresh();
  expect(calls).toEqual(["cleared"]);
  await next("/api/git/status", (r) => r.answer(statusOf("/new")));
  expect(calls).toEqual(["cleared", "read"]);
  expect(waiting.map((r) => r.url)).toEqual(["/api/git/log?cwd=%2Fnew&limit=30"]);
});

// ── The diff pane of the Git panel after a change of folder ─────────────────

// The panel in /old after its status, with no file chosen.
async function panelInOldFolder() {
  const panel = gitManagerHost();
  const { host, next } = panel;
  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  const pane = host.panel.querySelector("#git-diff");
  const title = host.panel.querySelector("#git-diff-title");
  return { ...panel, pane, title, shown: () => [title.textContent, pane.innerHTML] };
}

test("app.js: another folder empties the diff pane and forgets the selected file; the same folder changes nothing of them", async () => {
  const { host, next, shown } = await panelInOldFolder();
  Object.assign(host.state, {
    selectedPath: "a.txt",
    selectedIndex: 3,
    selectedUntracked: true,
    diffMode: "commit",
    selectedCommit: "abc",
  });
  let ended = 0;
  host._mergeView = { destroy: () => void ended++ };
  host.panel.querySelector("#git-diff-title").textContent = "a.txt @ abc";
  host.panel.querySelector("#git-diff").innerHTML = "text of the old folder";

  void host.refresh();
  await next("/api/git/status", (r) => r.answer(statusOf("/old")));
  await next("/api/git/log", (r) => r.answer({ commits: [] }));
  await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  expect(shown()).toEqual(["a.txt @ abc", "text of the old folder"]);
  expect([host.state.selectedPath, host.state.selectedCommit, ended]).toEqual(["a.txt", "abc", 0]);

  host.state.cwd = "/new";
  void host.refresh();
  const empty = { selectedPath: null, selectedIndex: -1, selectedUntracked: false, diffMode: "working", selectedCommit: null };
  // At once, and after the status, also when it lists a file of the same name.
  expect(shown()).toEqual(["Diff", ""]);
  expect(host.state).toMatchObject(empty);
  await next("/api/git/status", (r) => r.answer(statusOf("/new")));
  expect(shown()).toEqual(["Diff", ""]);
  expect(host.state).toMatchObject(empty);
  expect([host._mergeView, ended]).toEqual([null, 1]);
});

test("app.js: a diff of the folder before that comes late is not drawn, and asks nothing more", async () => {
  const side = (r) => r.answer({ content: "old" });
  const press = {
    file: (host) => void host.showDiff("a.txt"),
    history: (host) => {
      host.state.timelineEntries = [{ hash: "c2", shortHash: "c2" }, { hash: "c1", shortHash: "c1" }];
      host.state.timelinePath = "a.txt";
      void host.showTimelineDiff(0);
    },
  };
  const unreadable = (r) => r.answer({ error: "Binary file cannot be edited" }, 415);
  // What is answered before the panel moves, and what comes after it.
  for (const [name, open, before, late] of [
    ["the two sides", press.file, [], side],
    ["a side that would fall back to the patch", press.file, [], unreadable],
    ["the patch", press.file, [unreadable, unreadable], (r) => r.answer({ diff: "old patch" })],
    ["a patch that failed", press.file, [unreadable, unreadable], (r) => r.answer({ error: "Git diff failed" }, 400)],
    ["a patch without an answer", press.file, [unreadable, unreadable], (r) => r.fail()],
    ["the diff editor", press.file, [side, side], (r) => r.answer({})],
    ["an editor that did not load", press.file, [side, side], (r) => r.fail()],
    ["a revision", press.history, [], side],
    ["a revision that failed", press.history, [], (r) => r.answer({ error: "Git show failed" }, 502)],
  ]) {
    const { host, waiting, shown } = await panelInOldFolder();
    open(host);
    for (const answer of before) answer(waiting.shift());
    await settle();
    const pending = waiting.splice(0);
    expect([name, pending.length > 0]).toEqual([name, true]);
    host.state.cwd = "/new";
    void host.refresh();
    for (const request of pending) late(request);
    await settle();
    expect([name, ...shown()]).toEqual([name, "Diff", ""]);
    expect([name, waiting.map((r) => r.url)]).toEqual([name, ["/api/git/status?cwd=%2Fnew"]]);
  }
});

test("app.js: a refresh of the same folder does not stop the diff that is being read", async () => {
  const { host, waiting, shown } = await panelInOldFolder();
  void host.showDiff("a.txt");
  const pending = waiting.splice(0);
  void host.refresh();
  for (const request of pending) request.answer({ error: "Binary file cannot be edited" }, 415);
  await settle();
  const patch = waiting.find((r) => r.url.startsWith("/api/git/diff?"));
  patch.answer({ diff: "the patch" });
  await settle();
  expect(shown()).toEqual(["a.txt (Working Tree)", "the patch"]);
});

test("app.js: a checkout closes the Branches list of its own folder only, and never opens one", async () => {
  const refreshed = async ({ next }) => {
    await next("/api/git/status", (r) => r.answer(statusOf("/x")));
    await next("/api/git/log", (r) => r.answer({ commits: [] }));
    await next("/api/git/stash", (r) => r.answer({ stashes: [] }));
  };
  for (const [name, whileRunning, closed] of [
    ["the list is still open", async () => {}, true],
    ["the person has closed it", async ({ host }) => host.toggleBranches(), true],
    [
      "the panel has moved, and shows the new folder's list",
      async (panel) => {
        panel.host.state.cwd = "/new";
        void panel.host.refresh();
        await panel.next("/api/git/status?cwd=%2Fnew", (r) => r.answer(statusOf("/new")));
        await panel.next("/api/git/branches?cwd=%2Fnew", (r) => r.answer({ branches: ["main"], current: "main" }));
        await panel.next("/api/git/log", (r) => r.answer({ commits: [] }));
        await panel.next("/api/git/stash", (r) => r.answer({ stashes: [] }));
      },
      false,
    ],
    [
      "the panel has moved, and the list is closed there",
      async (panel) => {
        panel.host.toggleBranches();
        panel.host.state.cwd = "/new";
        void panel.host.refresh();
        await refreshed(panel);
      },
      true,
    ],
  ]) {
    const panel = await panelWithBranches();
    const { host, waiting, branchRows } = panel;
    branchRows()[0].press();
    const [checkout] = waiting.splice(0);
    expect(checkout.url).toBe("/api/git/checkout");
    await whileRunning(panel);
    checkout.answer({ ok: true });
    await settle();
    await refreshed(panel);
    const list = host.panel.querySelector("#git-branches");
    expect([name, list.classList.contains("hidden"), waiting]).toEqual([name, closed, []]);
  }
});
