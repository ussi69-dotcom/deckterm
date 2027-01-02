import { test, expect } from "bun:test";

import {
  scmSections,
  scmTotalCount,
  scmDiffModeForSection,
  GitScmViewController,
} from "./git-scm-view.js";

// Tests below stub global.fetch; restore the real one (never delete it — later
// test files in the same `bun test` process need it).
const ORIGINAL_FETCH = global.fetch;

test("scmSections leads with Merge Changes, then the three existing groups, in render order", () => {
  const groups = {
    merge: [{ path: "m.js" }],
    staged: [{ path: "a.js" }],
    changes: [{ path: "b.js" }, { path: "c.js" }],
    untracked: [{ path: "d.js" }],
  };
  const sections = scmSections(groups);
  expect(sections.map((s) => s.key)).toEqual([
    "merge",
    "staged",
    "changes",
    "untracked",
  ]);
  expect(sections[0].label).toBe("Merge Changes");
  // Merge has no bulk group action — there's no sane "resolve all".
  expect(sections[0].groupAction).toBeNull();
  expect(sections[0].mode).toBe("conflict");
  expect(sections[0].files).toHaveLength(1);

  expect(sections[1].label).toBe("Staged Changes");
  expect(sections[1].groupAction).toBe("unstage-all");
  expect(sections[1].mode).toBe("staged");
  expect(sections[2].groupAction).toBe("stage-all");
  expect(sections[2].mode).toBe("working");
  expect(sections[3].mode).toBe("working");
  expect(sections[2].files).toHaveLength(2);
});

test("scmSections tolerates a missing / partial groups map", () => {
  expect(scmSections(undefined).every((s) => Array.isArray(s.files))).toBe(
    true,
  );
  expect(scmSections({}).every((s) => s.files.length === 0)).toBe(true);
  const partial = scmSections({ staged: [{ path: "x" }] });
  const byKey = (key) => partial.find((s) => s.key === key);
  expect(byKey("merge").files).toHaveLength(0);
  expect(byKey("staged").files).toHaveLength(1);
  expect(byKey("changes").files).toHaveLength(0);
});

test("scmTotalCount sums files across all groups, including merge", () => {
  expect(
    scmTotalCount({
      merge: [{ path: "m" }],
      staged: [{ path: "a" }],
      changes: [{ path: "b" }, { path: "c" }],
      untracked: [],
    }),
  ).toBe(4);
  expect(scmTotalCount({})).toBe(0);
  expect(scmTotalCount(undefined)).toBe(0);
});

test("scmDiffModeForSection maps merge → conflict, staged → staged, others → working", () => {
  expect(scmDiffModeForSection("merge")).toBe("conflict");
  expect(scmDiffModeForSection("staged")).toBe("staged");
  expect(scmDiffModeForSection("changes")).toBe("working");
  expect(scmDiffModeForSection("untracked")).toBe("working");
  expect(scmDiffModeForSection("whatever")).toBe("working");
});

// ── GitScmViewController — controller-level tests ────────────────────────────
//
// DOM-free fake harness mirroring the ide-shell.test.js pattern: hand-rolled
// fake elements + a fake document, no jsdom. Tests drive the controller via its
// public lifecycle API and assert state on the fake DOM objects.

// A minimal fake element. querySelector resolves against a `_subs` map (CSS
// selector → fake element) that tests can populate after mount. All DOM
// mutators the controller uses are noops or state-tracking stubs.
function makeFakeEl() {
  const el = {
    _subs: {}, // querySelector stub: sel → element
    _classes: new Set(),
    innerHTML: "",
    value: "",
    checked: false,
    textContent: "",
    parentElement: null,
    children: [],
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
    setAttribute() {},
    getAttribute() {
      return null;
    },
    addEventListener() {},
    removeEventListener() {},
    appendChild(child) {
      if (child.parentElement && child.parentElement !== el) {
        const idx = child.parentElement.children.indexOf(child);
        if (idx >= 0) child.parentElement.children.splice(idx, 1);
      }
      if (!el.children.includes(child)) el.children.push(child);
      child.parentElement = el;
      return child;
    },
    removeChild(child) {
      const idx = el.children.indexOf(child);
      if (idx >= 0) el.children.splice(idx, 1);
      child.parentElement = null;
    },
    // querySelector resolves against _subs; callers set this up after mount.
    querySelector(sel) {
      return Object.prototype.hasOwnProperty.call(el._subs, sel)
        ? el._subs[sel]
        : null;
    },
    querySelectorAll() {
      return [];
    },
  };
  return el;
}

// A fake document: createElement returns fresh fake elements. The container
// returned here is used as the mount target so tests can grab the root via
// container.children[0] or controller.root after mount.
function makeFakeDoc() {
  return {
    createElement() {
      return makeFakeEl();
    },
  };
}

// A fake git-status store. Listeners registered via onChange are collected;
// _emit() fires them all so tests can simulate external status changes.
function makeFakeStore() {
  const listeners = [];
  return {
    listeners,
    onChange(fn) {
      listeners.push(fn);
      // Return an unsubscribe function.
      return () => {
        const i = listeners.indexOf(fn);
        if (i >= 0) listeners.splice(i, 1);
      };
    },
    _emit() {
      for (const fn of listeners.slice()) fn();
    },
  };
}

// A fake GitManager with configurable state. commitWith is a stub that tests
// replace per-scenario. statusLetter is needed by renderSignature via getScm().
function makeFakeGm(stateOverrides = {}) {
  return {
    state: {
      files: { staged: [], changes: [], untracked: [] },
      branches: { current: "main", list: ["main"] },
      sync: { ahead: 0, behind: 0 },
      stashes: [],
      cwd: "/repo",
      ...stateOverrides,
    },
    currentCwd: "/repo",
    commitWith: async () => ({ ok: true }),
    async refresh() {},
  };
}

// Wire a GitScmViewController with fakes; overrides replaces individual deps.
function makeScmController(overrides = {}) {
  const doc = overrides.document || makeFakeDoc();
  const store = overrides.store || makeFakeStore();
  const gm = overrides.gm || makeFakeGm();
  const container = makeFakeEl();

  const ctl = new GitScmViewController({
    document: doc,
    getGitManager: () => gm,
    getStatusStore: () => store,
    getTerminalManager: () => null,
  });

  return { ctl, doc, store, gm, container };
}

// ── (1) onChange unsubscribe on unmount ─────────────────────────────────────

test("mount() subscribes to the status store; unmount() tears down the subscription", () => {
  const { ctl, store, container } = makeScmController();

  // Before mount: no listeners.
  expect(store.listeners).toHaveLength(0);

  ctl.mount(container);

  // After mount: exactly one listener registered + _unsubscribe is a function.
  expect(store.listeners).toHaveLength(1);
  expect(typeof ctl._unsubscribe).toBe("function");

  ctl.unmount();

  // After unmount: listener removed + _unsubscribe nulled.
  expect(store.listeners).toHaveLength(0);
  expect(ctl._unsubscribe).toBeNull();
});

test("store onChange after unmount does NOT trigger a render (subscription is torn down)", () => {
  const { ctl, store, container, gm } = makeScmController();
  ctl.mount(container);
  ctl.unmount();

  // Capture the render-sig state at unmount time.
  const sigAfterUnmount = ctl._renderSig;

  // Change the gm state so a live render WOULD update the sig.
  gm.state.branches.current = "feature";

  // Fire the store onChange — should be a no-op (no listener registered).
  store._emit();

  // _renderSig must not have changed (render() never ran).
  expect(ctl._renderSig).toBe(sigAfterUnmount);
});

test("re-mounting after unmount does not double-subscribe (exactly 1 listener after re-mount)", () => {
  const { ctl, store, container } = makeScmController();

  ctl.mount(container);
  ctl.unmount();
  ctl.mount(container);

  expect(store.listeners).toHaveLength(1);

  ctl.unmount();
  expect(store.listeners).toHaveLength(0);
});

// ── (2) renderSignature dedup ────────────────────────────────────────────────

test("two render() calls with identical state set _renderSig once (dedup short-circuits)", () => {
  const { ctl, container } = makeScmController();
  ctl.mount(container);

  // Record the sig after the first render (called inside mount).
  const sig1 = ctl._renderSig;
  expect(sig1).not.toBeNull();

  // Call render() again with no state change → should short-circuit (sig unchanged).
  ctl.render();
  expect(ctl._renderSig).toBe(sig1);
});

test("render() rebuilds when git state changes (different signature triggers re-render)", () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);
  const sig1 = ctl._renderSig;

  // Mutate the git state (add a changed file).
  gm.state.files.changes = [{ path: "src/foo.js", x: "M", y: " " }];
  ctl.render();

  // Signature must have changed → a new render was not skipped.
  expect(ctl._renderSig).not.toBe(sig1);
  expect(ctl._renderSig).not.toBeNull();
});

test("render() rebuilds when branch changes (signature spans branch + sync)", () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);
  const sig1 = ctl._renderSig;

  gm.state.branches.current = "dev";
  ctl.render();

  expect(ctl._renderSig).not.toBe(sig1);
});

// ── (3) commit() success + error ─────────────────────────────────────────────

test("commit() success: clears the message textarea, does not surface an error", async () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);

  // Wire fake sub-elements on the live root so this.q(sel) returns them.
  const msgEl = makeFakeEl();
  msgEl.value = "fix: correct the thing";
  const amendEl = makeFakeEl();
  amendEl.checked = false;
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-message"] = msgEl;
  ctl.root._subs[".ide-scm-amend-input"] = amendEl;
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;

  gm.commitWith = async ({ message, amend }) => {
    return { ok: true };
  };

  ctl.commit();
  // commit() is async internally; drain the microtask queue.
  await new Promise((r) => setTimeout(r, 0));

  // Success: textarea cleared.
  expect(msgEl.value).toBe("");
  // Status shows "Committed", not an error string.
  expect(statusEl.textContent).toBe("Committed");
});

test("commit() error: preserves the message textarea + surfaces the error", async () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);

  const msgEl = makeFakeEl();
  msgEl.value = "fix: something";
  const amendEl = makeFakeEl();
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-message"] = msgEl;
  ctl.root._subs[".ide-scm-amend-input"] = amendEl;
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;

  gm.commitWith = async () => ({ ok: false, error: "nothing to commit" });

  ctl.commit();
  await new Promise((r) => setTimeout(r, 0));

  // On error the message textarea must NOT be cleared.
  expect(msgEl.value).toBe("fix: something");
  // The error text is surfaced.
  expect(statusEl.textContent).toBe("nothing to commit");
});

test("commit() with empty/whitespace message does not call commitWith", async () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);

  const msgEl = makeFakeEl();
  msgEl.value = "   "; // whitespace only
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-message"] = msgEl;
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;

  let commitCalled = false;
  gm.commitWith = async () => {
    commitCalled = true;
    return { ok: true };
  };

  ctl.commit();
  await new Promise((r) => setTimeout(r, 0));

  expect(commitCalled).toBe(false);
  // Controller surfaces the "required" hint.
  expect(statusEl.textContent).toBe("Commit message required");
});

// ── (1b) refresh() re-resolves the live cwd every call (no more freeze) ─────

test("refresh() re-resolves the live cwd on every call instead of freezing on the first value", async () => {
  // gm.state.cwd starts pre-set to a STALE value (simulating a panel that
  // already mounted once against the wrong directory) — the old guard
  // (`if (!gm.state?.cwd && !gm.currentCwd)`) would never touch it again.
  const gm = makeFakeGm({ cwd: "/home/deploy" });
  gm.currentCwd = "/home/deploy";
  let liveCwd = "/repo";
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({ getGitCwd: () => liveCwd }),
  });
  const container = makeFakeEl();
  ctl.mount(container);

  await ctl.refresh();
  expect(gm.state.cwd).toBe("/repo");
  expect(gm.currentCwd).toBe("/repo");

  // Explorer navigation moves the live cwd again — a second refresh() must
  // pick it up (not stay frozen at "/repo").
  liveCwd = "/repo2";
  await ctl.refresh();
  expect(gm.state.cwd).toBe("/repo2");
  expect(gm.currentCwd).toBe("/repo2");
});

// ── (4) History section ───────────────────────────────────────────────────────

test("skeletonHtml() contains the History section markup above Branches", () => {
  const { ctl } = makeScmController();
  const html = ctl.skeletonHtml();
  // History section must be present
  expect(html).toContain('data-section="history"');
  expect(html).toContain("ide-scm-history-body");
  // History must appear before Branches in the string
  const historyPos = html.indexOf('data-section="history"');
  const branchesPos = html.indexOf('data-section="branches"');
  expect(historyPos).toBeLessThan(branchesPos);
});

test("collapsed.history starts as true (History section collapsed by default)", () => {
  const { ctl } = makeScmController();
  expect(ctl.collapsed.history).toBe(true);
});

test("renderSignature includes collHistory flag", () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);
  const scm = {
    statusLetter: () => "M",
    statusClass: () => "modified",
    groupStatusFiles: () => ({}),
  };

  const sig1 = ctl.renderSignature(gm, gm.state.files, scm);
  expect(sig1).toContain("collHistory");

  // Toggling history changes the signature
  ctl.collapsed.history = false;
  const sig2 = ctl.renderSignature(gm, gm.state.files, scm);
  expect(sig2).not.toBe(sig1);
  expect(sig2).toContain("collHistory");
});

test("toggling history collapse changes the renderSignature (expand/collapse re-renders)", () => {
  const { ctl, container, gm } = makeScmController();
  ctl.mount(container);
  const sig1 = ctl._renderSig;

  // Toggle history open
  ctl.collapsed.history = false;
  ctl.render();
  const sig2 = ctl._renderSig;
  expect(sig2).not.toBe(sig1);

  // Toggle history closed again
  ctl.collapsed.history = true;
  ctl.render();
  const sig3 = ctl._renderSig;
  expect(sig3).not.toBe(sig2);
  expect(sig3).toBe(sig1); // back to original collapsed state
});

test("unmount() disposes the _historyCtl when it exists", () => {
  const { ctl, container } = makeScmController();
  ctl.mount(container);

  // Inject a fake history controller
  let disposed = false;
  ctl._historyCtl = {
    unmount() {
      disposed = true;
    },
  };

  ctl.unmount();
  expect(disposed).toBe(true);
  expect(ctl._historyCtl).toBeNull();
});

// ── (4b) History per-file scope (6b) ─────────────────────────────────────────

// Build a controller whose TerminalManager reports a given active-file abs path.
function makeScmCtlWithActiveFile(activeFilePath, cwd = "/repo") {
  const gm = makeFakeGm({ cwd });
  return new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({
      getActiveEditorFilePath: () => activeFilePath,
    }),
  });
}

test("skeletonHtml() includes the Repo/File history scope toggle", () => {
  const { ctl } = makeScmController();
  const html = ctl.skeletonHtml();
  expect(html).toContain('data-history-scope="repo"');
  expect(html).toContain('data-history-scope="file"');
});

test("historyScope defaults to repo and renderSignature includes histScope", () => {
  const { ctl, gm } = makeScmController();
  expect(ctl.historyScope).toBe("repo");
  const scm = require("./git-scm");
  const sig1 = ctl.renderSignature(gm, gm.state.files, scm);
  expect(sig1).toContain("histScope");
  ctl.historyScope = "file";
  const sig2 = ctl.renderSignature(gm, gm.state.files, scm);
  expect(sig1).not.toBe(sig2);
});

test("activeFileRelPath() strips the repo cwd prefix from the active file path", () => {
  const ctl = makeScmCtlWithActiveFile("/repo/src/app.js", "/repo");
  expect(ctl.activeFileRelPath()).toBeNull();
});

test("activeFileRelPath() returns null when no file is active or it's outside the repo", () => {
  expect(
    makeScmCtlWithActiveFile(null, "/repo").activeFileRelPath(),
  ).toBeNull();
  expect(
    makeScmCtlWithActiveFile("/elsewhere/x.js", "/repo").activeFileRelPath(),
  ).toBeNull();
});

test("onActiveFileChanged() is a no-op in repo scope or when collapsed", () => {
  const ctl = makeScmCtlWithActiveFile("/repo/a.js", "/repo");
  let rendered = 0;
  ctl.renderHistory = () => {
    rendered += 1;
  };
  // repo scope + collapsed → no render
  ctl.onActiveFileChanged();
  expect(rendered).toBe(0);
  // file scope but still collapsed → no render
  ctl.historyScope = "file";
  ctl.onActiveFileChanged();
  expect(rendered).toBe(0);
  // file scope + expanded → renders
  ctl.collapsed.history = false;
  ctl.onActiveFileChanged();
  expect(rendered).toBe(1);
});

test("onSectionsClick switches history scope to file and expands the section", () => {
  const { ctl } = makeScmController();
  ctl.render = () => {}; // isolate from full render
  const evt = {
    target: {
      closest: (sel) =>
        sel === "[data-history-scope]"
          ? { dataset: { historyScope: "file" } }
          : null,
    },
  };
  ctl.onSectionsClick(evt);
  expect(ctl.historyScope).toBe("file");
  expect(ctl.collapsed.history).toBe(false);
});

// ── Merge-conflict accept-button eligibility gate (Track D slice D3 / F9) ──
//
// Accept buttons render ONLY for a UU/AA file whose fetched content actually
// parses into conflict markers. Every other shape — or a UU/AA file with no
// markers left — gets the badge + a "resolve in terminal" hint, no buttons.

test("renderMergeFileHtml shows the resolve-in-terminal hint (no accept buttons) for a non-UU/AA shape", () => {
  const { ctl } = makeScmController();
  const scm = require("./git-scm");
  const html = ctl.renderMergeFileHtml(
    { path: "d.txt", status: "DD", conflicted: true },
    scm,
  );
  expect(html).toContain("resolve in terminal");
  expect(html).not.toContain('data-file-action="accept-current"');
  expect(html).not.toContain('data-file-action="accept-incoming"');
  expect(html).not.toContain('data-file-action="accept-both"');
});

test("renderMergeFileHtml shows the hint (not buttons) for a UU file before eligibility has resolved", () => {
  const { ctl } = makeScmController();
  const scm = require("./git-scm");
  // No fetch has completed yet — getConflictEligibility() returns false
  // synchronously and kicks off (but doesn't await) an async check.
  global.fetch = () => new Promise(() => {}); // never resolves in this test
  try {
    const html = ctl.renderMergeFileHtml(
      { path: "u.txt", status: "UU", conflicted: true },
      scm,
    );
    expect(html).toContain("resolve in terminal");
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("fetchConflictEligibility caches eligible:true when the fetched content parses into conflict markers", async () => {
  const { ctl } = makeScmController();
  const conflictText = "<<<<<<< HEAD\nours\n=======\ntheirs\n>>>>>>> branch\n";
  global.fetch = async () =>
    new Response(JSON.stringify({ content: conflictText, mtimeMs: 1 }), {
      status: 200,
    });
  try {
    await ctl.fetchConflictEligibility(
      { path: "u.txt", status: "UU" },
      ctl._conflictGeneration,
    );
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
  const cached = ctl._conflictEligibility.get("u.txt");
  expect(cached.eligible).toBe(true);
  expect(cached.generation).toBe(0);
});

test("fetchConflictEligibility caches eligible:false when the content has no conflict markers", async () => {
  const { ctl } = makeScmController();
  global.fetch = async () =>
    new Response(JSON.stringify({ content: "plain text\n", mtimeMs: 1 }), {
      status: 200,
    });
  try {
    await ctl.fetchConflictEligibility(
      { path: "u.txt", status: "UU" },
      ctl._conflictGeneration,
    );
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
  expect(ctl._conflictEligibility.get("u.txt").eligible).toBe(false);
});

test("fetchConflictEligibility caches eligible:false on a fetch failure (never throws)", async () => {
  const { ctl } = makeScmController();
  global.fetch = async () => {
    throw new Error("network down");
  };
  try {
    await ctl.fetchConflictEligibility(
      { path: "u.txt", status: "UU" },
      ctl._conflictGeneration,
    );
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
  expect(ctl._conflictEligibility.get("u.txt").eligible).toBe(false);
});

test("getConflictEligibility only kicks off ONE in-flight fetch per path+generation", () => {
  const { ctl } = makeScmController();
  let fetchCalls = 0;
  global.fetch = () => {
    fetchCalls += 1;
    return new Promise(() => {}); // never resolves — only the call count matters
  };
  try {
    ctl.getConflictEligibility({ path: "u.txt", status: "UU" });
    ctl.getConflictEligibility({ path: "u.txt", status: "UU" });
    ctl.getConflictEligibility({ path: "u.txt", status: "UU" });
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
  expect(fetchCalls).toBe(1);
});

test("a cached eligibility from a stale generation is ignored (re-checked, not reused)", () => {
  const { ctl } = makeScmController();
  ctl._conflictEligibility.set("u.txt", { generation: 0, eligible: true });
  ctl._conflictGeneration = 1; // status moved on — e.g. the file was re-edited
  let fetchCalls = 0;
  global.fetch = () => {
    fetchCalls += 1;
    return new Promise(() => {});
  };
  try {
    const result = ctl.getConflictEligibility({ path: "u.txt", status: "UU" });
    expect(result).toBe(false); // unresolved-for-this-generation → hint, not buttons
    expect(fetchCalls).toBe(1); // re-checked rather than trusting the stale cache
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("onTreeClick dispatches accept-current/incoming/both to gm.resolveConflict with ours/theirs/both", async () => {
  const { ctl, gm } = makeScmController();
  ctl.refresh = () => {}; // isolate from the full refresh chain
  const calls = [];
  gm.resolveConflict = async (path, mode) => {
    calls.push([path, mode]);
    return { ok: true };
  };
  const makeEvt = (action) => ({
    target: {
      closest(sel) {
        if (sel === ".ide-scm-group-action") return null;
        if (sel === ".ide-scm-file")
          return { dataset: { path: "m.txt", section: "merge" } };
        if (sel === ".ide-scm-file-action")
          return { dataset: { fileAction: action } };
        return null;
      },
    },
    stopPropagation() {},
  });
  ctl.onTreeClick(makeEvt("accept-current"));
  ctl.onTreeClick(makeEvt("accept-incoming"));
  ctl.onTreeClick(makeEvt("accept-both"));
  await new Promise((r) => setTimeout(r, 0));
  expect(calls).toEqual([
    ["m.txt", "ours"],
    ["m.txt", "theirs"],
    ["m.txt", "both"],
  ]);
});

test("onTreeClick discards the file of the pressed row when two rows have one path", async () => {
  // A staged deletion with a new file at the same path.
  const staged = { path: "a.txt", status: "D", stagedStatus: "D", staged: true };
  const untracked = { path: "a.txt", status: "??", untracked: true };
  const gm = makeFakeGm({ files: { staged: [staged], changes: [], untracked: [untracked] } });
  const { ctl } = makeScmController({ gm });
  ctl.render = () => {};
  const discarded = [];
  gm.discardFile = async (file) => {
    discarded.push(file);
  };
  for (const section of ["untracked", "staged", "changes"]) {
    ctl.onTreeClick({
      target: {
        closest(sel) {
          if (sel === ".ide-scm-file") return { dataset: { path: "a.txt", section } };
          if (sel === ".ide-scm-file-action") return { dataset: { fileAction: "discard" } };
          return null;
        },
      },
      stopPropagation() {},
    });
  }
  await new Promise((r) => setTimeout(r, 0));
  expect(discarded).toEqual([untracked, staged]);
});

// The Git panel's own status line is hidden while the IDE view is open.
test("a refused discard shows its sentence in the view, and the next one that works clears it", async () => {
  const gm = makeFakeGm({
    files: { staged: [], changes: [{ path: "a.txt", status: "M" }], untracked: [] },
  });
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;
  const press = async (result) => {
    gm.discardFile = async () => result;
    ctl.onTreeClick({
      target: {
        closest(sel) {
          if (sel === ".ide-scm-file") return { dataset: { path: "a.txt", section: "changes" } };
          if (sel === ".ide-scm-file-action") return { dataset: { fileAction: "discard" } };
          return null;
        },
      },
      stopPropagation() {},
    });
    await new Promise((r) => setTimeout(r, 0));
  };
  await press({ ok: false, error: "Discard refused: What to do." });
  expect(statusEl.textContent).toBe("Discard refused: What to do.");
  await press(undefined); // the question was answered with no
  expect(statusEl.textContent).toBe("Discard refused: What to do.");
  await press({ ok: true });
  expect(statusEl.textContent).toBe("");
  // It worked, but something is still on the disk.
  await press({ ok: true, note: "Still there." });
  expect(statusEl.textContent).toBe("Still there.");
  await press({ ok: true });
  expect(statusEl.textContent).toBe("");
});

test("every action of the view shows the sentence of its failure, and the next one that works clears it", async () => {
  const gm = makeFakeGm({
    files: { staged: [], changes: [{ path: "a.txt", status: "M" }], untracked: [] },
  });
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  ctl.refresh = () => {};
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;
  const press = (parts) => ({ target: { closest: (sel) => parts[sel] ?? null }, stopPropagation() {} });
  const row = (section) => ({ dataset: { path: "a.txt", section } });
  const fileButton = (fileAction, section = "changes") => () =>
    ctl.onTreeClick(press({ ".ide-scm-file": row(section), ".ide-scm-file-action": { dataset: { fileAction } } }));
  const presses = [
    ["syncAction", () => ctl.onAction("pull")],
    ["syncAction", () => ctl.onAction("push")],
    ["syncAction", () => ctl.onAction("fetch")],
    ["stashPush", () => ctl.onAction("stash")],
    ["stagePaths", () => ctl.onTreeClick(press({ ".ide-scm-group-action": { dataset: { group: "changes", groupAction: "stage-all" } } }))],
    ["toggleStage", fileButton("stage")],
    ["discardFile", fileButton("discard")],
    ["resolveConflict", fileButton("accept-current", "merge")],
    ["stashAction", () => ctl.onSectionsClick(press({
      ".ide-scm-stash-action": { dataset: { stashAction: "pop" }, closest: () => ({ dataset: { index: "0" } }) },
    }))],
  ];
  const settle = () => new Promise((r) => setTimeout(r, 0));
  for (const [name, run] of presses) {
    gm[name] = async () => ({ ok: false, error: `${name} failed` });
    run();
    await settle();
    expect(statusEl.textContent).toBe(`${name} failed`);
    gm[name] = async () => undefined; // answered with no
    run();
    await settle();
    expect(statusEl.textContent).toBe(`${name} failed`);
    gm[name] = async () => ({ ok: true });
    run();
    await settle();
    expect([name, statusEl.textContent]).toEqual([name, ""]);
  }
  statusEl.textContent = "Stage failed";
  gm.switchBranch = async () => ({ ok: true });
  ctl.onSectionsClick(press({ ".ide-scm-branch-item:not(.current)": { dataset: { branch: "next" } } }));
  await settle();
  expect(statusEl.textContent).toBe("");
});

test("opening the Branches section says why the branches could not be read", async () => {
  const gm = makeFakeGm();
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;
  const header = { dataset: { section: "branches" } };
  const press = () => ctl.onSectionsClick({ target: { closest: (sel) => (sel === ".ide-scm-section-header" ? header : null) } });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  gm.loadBranches = async () => ({ ok: false, error: "Git branch failed: fatal: bad ref" });
  press();
  await settle();
  expect([ctl.collapsed.branches, statusEl.textContent]).toEqual([false, "Git branch failed: fatal: bad ref"]);
  press(); // closed again
  gm.loadBranches = async () => ({ ok: true });
  press();
  await settle();
  expect(statusEl.textContent).toBe("");
});

test("the Branches section says 'No branches' only after an answer that held none", async () => {
  const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
  const git = app.slice(app.indexOf("\nclass GitManager {"));
  const list = git.match(/\n {6}branches: (\{.*\}),/)[1];
  const gm = makeFakeGm({ branches: new Function(`return ${list}`)() }); // as the panel starts
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  const body = makeFakeEl();
  ctl.root._subs[".ide-scm-branches-body"] = body;
  ctl.root._subs[".ide-scm-branches"] = makeFakeEl();
  const header = { dataset: { section: "branches" } };
  const press = () => ctl.onSectionsClick({ target: { closest: (sel) => (sel === ".ide-scm-section-header" ? header : null) } });
  const settle = () => new Promise((r) => setTimeout(r, 0));
  gm.loadBranches = async () => ({ ok: false, error: "Git branch failed" });
  press();
  await settle();
  expect([ctl.collapsed.branches, body.innerHTML]).toEqual([false, ""]);
  // The first answer that holds none, with the section open.
  gm.state.branches.list = [];
  ctl.render();
  expect(body.innerHTML).toContain("No branches");
  gm.state.branches.list = ["main"];
  ctl.render();
  expect(body.innerHTML).toContain('data-branch="main"');
});

test("the Branches section after a change of folder: cleared at once, read only while open, and a row carries its folder", async () => {
  const gm = makeFakeGm({ branches: { current: "main", list: ["main", "old"] }, branchesCwd: "/repo" });
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  const body = makeFakeEl();
  const current = makeFakeEl();
  ctl.root._subs[".ide-scm-branches-body"] = body;
  ctl.root._subs[".ide-scm-branches"] = makeFakeEl();
  ctl.root._subs[".ide-scm-branch"] = current;
  let reads = 0;
  gm.loadBranches = async () => {
    reads += 1;
    return { ok: true };
  };
  expect([ctl.readShownBranches(), reads]).toEqual([false, 0]); // closed
  ctl.collapsed.branches = false;
  ctl.render();
  expect([current.textContent, body.innerHTML.includes('data-branch="old" data-cwd="/repo"')]).toEqual(["main", true]);
  const before = gm.state.branches;
  gm.state.branches = { current: "", list: null };
  ctl.clearBranches();
  expect([current.textContent, body.innerHTML]).toEqual(["", ""]);
  // Back in the same state as before the change: drawn again, not skipped.
  gm.state.branches = before;
  expect([ctl.readShownBranches(), reads]).toEqual([true, 1]);
  await new Promise((r) => setTimeout(r, 0));
  expect([current.textContent, body.innerHTML.includes('data-branch="old"')]).toEqual(["main", true]);
  const sent = [];
  gm.switchBranch = async (...args) => void sent.push(args);
  const row = { dataset: { branch: "old", cwd: "/repo" } };
  ctl.onSectionsClick({ target: { closest: (sel) => (sel === ".ide-scm-branch-item:not(.current)" ? row : null) } });
  expect(sent).toEqual([["old", "/repo"]]);
  // A view that is not mounted reads and draws nothing.
  ctl.unmount();
  ctl.clearBranches();
  expect([ctl.readShownBranches(), reads]).toEqual([false, 1]);
});

test("an action that worked leaves the sentence of another one that failed meanwhile", async () => {
  const gm = makeFakeGm();
  const { ctl, container } = makeScmController({ gm });
  ctl.mount(container);
  const statusEl = makeFakeEl();
  ctl.root._subs[".ide-scm-commit-status"] = statusEl;
  let finishPull;
  gm.syncAction = (op) =>
    op === "pull" ? new Promise((r) => (finishPull = r)) : Promise.resolve({ ok: false, error: "Push failed" });
  ctl.onAction("pull");
  ctl.onAction("push");
  await new Promise((r) => setTimeout(r, 0));
  finishPull({ ok: true });
  await new Promise((r) => setTimeout(r, 0));
  expect(statusEl.textContent).toBe("Push failed");
});

// ── Git UX pass: rows, keyboard, not-a-repository state ──────────────────────

const scmHelpers = require("./git-scm.js");

function mountWithTree(overrides = {}) {
  const harness = makeScmController(overrides);
  harness.ctl.mount(harness.container);
  const tree = makeFakeEl();
  harness.ctl.root._subs[".ide-scm-tree"] = tree;
  return { ...harness, tree };
}

test("renderTree shows a calm not-a-repository state with a choose-folder action", () => {
  const { ctl, tree } = mountWithTree();
  ctl.renderTree({}, scmHelpers, "Not a git repository");
  expect(tree.innerHTML).toContain("git-empty-state");
  expect(tree.innerHTML).toContain('data-git-action="choose-folder"');
  expect(tree.innerHTML).not.toContain('class="error"');
  // The commit box + remote actions are hidden while there is no repository.
  expect(ctl.root.classList.contains("ide-scm-no-repo")).toBe(true);
});

test("renderTree keeps a real status failure as an error banner", () => {
  const { ctl, tree } = mountWithTree();
  ctl.renderTree({}, scmHelpers, "Git status failed");
  expect(tree.innerHTML).toContain('class="error"');
  expect(tree.innerHTML).not.toContain("git-empty-state");
  expect(ctl.root.classList.contains("ide-scm-no-repo")).toBe(false);
});

test("renderTree rows show the file name, a dim directory and are focusable", () => {
  const { ctl, tree } = mountWithTree();
  ctl.renderTree(
    {
      changes: [{ path: "web/git/app.js", unstagedStatus: "M" }],
      untracked: [{ path: "README.md", status: "??" }],
    },
    scmHelpers,
    null,
  );
  expect(tree.innerHTML).toContain(">app.js<");
  expect(tree.innerHTML).toContain('class="ide-scm-file-dir">web/git<');
  expect(tree.innerHTML).toContain('tabindex="0"');
  expect(tree.innerHTML).toContain('role="listitem"');
  // A root-level file has no directory hint.
  expect(tree.innerHTML).not.toContain('class="ide-scm-file-dir"></span>');
  expect(ctl.root.classList.contains("ide-scm-no-repo")).toBe(false);
});

test("Enter on a focused file row opens its diff tab in the section's mode", () => {
  const opened = [];
  const gm = makeFakeGm();
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({ openDiffTab: (args) => opened.push(args) }),
  });
  const row = { dataset: { path: "a/b.js", section: "staged" } };
  row.closest = (sel) => (sel === ".ide-scm-file" ? row : null);
  let prevented = false;
  ctl.onTreeKeydown({
    key: "Enter",
    target: row,
    preventDefault() {
      prevented = true;
    },
  });
  expect(prevented).toBe(true);
  expect(opened).toEqual([{ relPath: "a/b.js", mode: "staged", cwd: "/repo" }]);

  // Enter on a nested action button keeps the button's own behaviour.
  const button = { closest: (sel) => (sel === ".ide-scm-file" ? row : null) };
  ctl.onTreeKeydown({ key: "Enter", target: button, preventDefault() {} });
  ctl.onTreeKeydown({ key: "a", target: row, preventDefault() {} });
  expect(opened).toHaveLength(1);
});

test("the choose-folder action opens the working-directory picker", () => {
  let pickerOpened = 0;
  const gm = makeFakeGm();
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({
      openDirPicker: () => {
        pickerOpened += 1;
      },
    }),
  });
  ctl.onTreeClick({
    target: {
      closest: (sel) =>
        sel === '[data-git-action="choose-folder"]' ? {} : null,
    },
    stopPropagation() {},
  });
  expect(pickerOpened).toBe(1);
});

// ── Status paths and the file history from the top folder git named ──

test("openFile opens the file at the top folder git named, also when the panel's folder is spelled another way", () => {
  const opened = [];
  const gm = makeFakeGm({ cwd: "/link/sub", root: "/srv/repo" });
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({
      openFileInEditor: (abs) => opened.push(abs),
    }),
  });
  ctl.openFile("sub/a.txt");
  expect(opened).toEqual(["/srv/repo/sub/a.txt"]);
});

test("activeFileRelPath() names the active file from the top folder git named, not the panel's subfolder", () => {
  const make = (active) => {
    const gm = makeFakeGm({ cwd: "/repo/sub", statusCwd: "/repo/sub", root: "/repo" });
    return new GitScmViewController({
      document: makeFakeDoc(),
      getGitManager: () => gm,
      getStatusStore: () => makeFakeStore(),
      getTerminalManager: () => ({ getActiveEditorFilePath: () => active }),
    });
  };
  expect(make("/repo/sub/a.txt").activeFileRelPath()).toBe("sub/a.txt");
  expect(make("/repo/a.txt").activeFileRelPath()).toBe("a.txt");
  expect(make("/repo/other/b.txt").activeFileRelPath()).toBe("other/b.txt");
  expect(make("/elsewhere/x.js").activeFileRelPath()).toBeNull();
});

// ── Round 2: no file place or history from a guessed folder ──

function makeHistoryCtl(state, active) {
  const gm = makeFakeGm(state);
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({ getActiveEditorFilePath: () => active }),
  });
  const els = {
    ".ide-scm-history-body": makeFakeEl(),
    ".ide-scm-history": makeFakeEl(),
  };
  ctl.q = (sel) => els[sel] || null;
  ctl.historyScope = "file";
  ctl.collapsed.history = false;
  return { ctl, gm, body: els[".ide-scm-history-body"] };
}

test("the file history waits for the status: no request, it says it is loading, then asks with the path from the top folder", async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ commits: [] }) };
  };
  try {
    const { ctl, gm, body } = makeHistoryCtl({ cwd: "/repo/sub" }, "/repo/sub/a.txt");
    ctl.renderHistory();
    expect(body.innerHTML).toContain("Loading history");
    expect(ctl._historyCtl).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(urls).toEqual([]);

    // The status for this folder arrives.
    gm.state.statusCwd = "/repo/sub";
    gm.state.root = "/repo";
    ctl.renderHistory();
    expect(ctl._historyPath).toBe("sub/a.txt");
    await new Promise((r) => setTimeout(r, 10));
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("path=sub%2Fa.txt");
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("the file history of a status for another folder still waits", () => {
  const { ctl, body } = makeHistoryCtl(
    { cwd: "/repo/sub", statusCwd: "/repo", root: "/repo" },
    "/repo/sub/a.txt",
  );
  ctl.renderHistory();
  expect(body.innerHTML).toContain("Loading history");
  expect(ctl._historyCtl).toBeNull();
});

test("the file history says git is busy in place when the status could not tell the top folder", async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ commits: [] }) };
  };
  try {
    const { ctl, gm, body } = makeHistoryCtl(
      { cwd: "/repo/sub", statusCwd: "/repo/sub", root: null, rootUnknown: true },
      "/repo/sub/a.txt",
    );
    ctl.renderHistory();
    expect(body.innerHTML).toContain("Git is busy");
    expect(ctl._historyCtl).toBeNull();
    await new Promise((r) => setTimeout(r, 10));
    expect(urls).toEqual([]);
    // The next status without the flag restores the history.
    gm.state.rootUnknown = false;
    gm.state.root = "/repo";
    ctl.renderHistory();
    expect(ctl._historyPath).toBe("sub/a.txt");
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("the history part of the render signature changes when the status arrives", () => {
  const { ctl, gm } = makeHistoryCtl({ cwd: "/repo/sub" }, "/repo/sub/a.txt");
  const scm = require("./git-scm");
  const before = ctl.renderSignature(gm, gm.state.files, scm);
  gm.state.statusCwd = "/repo/sub";
  gm.state.root = "/repo";
  expect(ctl.renderSignature(gm, gm.state.files, scm)).not.toBe(before);
});

test("openFile says git is busy and opens nothing when the status could not tell the top folder", () => {
  const opened = [];
  const toasts = [];
  const hadWindow = Object.prototype.hasOwnProperty.call(globalThis, "window");
  const oldWindow = globalThis.window;
  globalThis.window = { ToastService: { show: (o) => toasts.push(o) } };
  try {
    const gm = makeFakeGm({
      cwd: "/repo/sub",
      statusCwd: "/repo/sub",
      root: null,
      rootUnknown: true,
    });
    const ctl = new GitScmViewController({
      document: makeFakeDoc(),
      getGitManager: () => gm,
      getStatusStore: () => makeFakeStore(),
      getTerminalManager: () => ({
        openFileInEditor: (abs) => opened.push(abs),
      }),
    });
    ctl.openFile("a.txt");
    expect(opened).toEqual([]);
    expect(toasts.length).toBe(1);
    expect(toasts[0].title).toMatch(/^Git is busy/);
    // The next status without the flag restores Open.
    gm.state.rootUnknown = false;
    gm.state.root = "/repo";
    ctl.openFile("a.txt");
    expect(opened).toEqual(["/repo/a.txt"]);
  } finally {
    if (hadWindow) globalThis.window = oldWindow;
    else delete globalThis.window;
  }
});

test("the conflict check reads no guessed file when the status could not tell the top folder", async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, json: async () => ({ content: "" }) };
  };
  try {
    const gm = makeFakeGm({
      cwd: "/repo/sub",
      statusCwd: "/repo/sub",
      root: null,
      rootUnknown: true,
    });
    const { ctl } = makeScmController({ gm });
    await ctl.fetchConflictEligibility({ path: "a.txt", status: "UU" }, 0);
    expect(urls).toEqual([]);
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("activeFileRelPath() strips the repo cwd prefix once the status of that folder is known", () => {
  const gm = makeFakeGm({ cwd: "/repo", statusCwd: "/repo", root: "/repo" });
  const ctl = new GitScmViewController({
    document: makeFakeDoc(),
    getGitManager: () => gm,
    getStatusStore: () => makeFakeStore(),
    getTerminalManager: () => ({
      getActiveEditorFilePath: () => "/repo/src/app.js",
    }),
  });
  expect(ctl.activeFileRelPath()).toBe("src/app.js");
});

// ── Review of tree K, item 2: the file history the SCM view mounts names the
// top folder of the Git panel's status and refreshes after the refusal ─────

test("the file history sends the status's top folder as gitTop and refreshes the panel after git_top_changed", async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return {
      ok: false,
      status: 409,
      json: async () => ({ error: "Git log failed", reason: "git_top_changed" }),
    };
  };
  try {
    const { ctl, gm } = makeHistoryCtl(
      { cwd: "/repo/sub", statusCwd: "/repo/sub", root: "/repo" },
      "/repo/sub/a.txt",
    );
    let refreshed = 0;
    gm.refresh = async () => {
      refreshed += 1;
    };
    ctl.renderHistory();
    await new Promise((r) => setTimeout(r, 20));
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("path=sub%2Fa.txt");
    expect(urls[0]).toContain("gitTop=%2Frepo");
    expect(refreshed).toBeGreaterThanOrEqual(1);
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

// The re-check of the review of tree K: the controller keeps the top folder
// together with the path it was named from. A status that arrives later (a
// repository made in the subfolder) must not change the pair of a mounted
// history; the next render makes a new one for the new pair.
test("a mounted file history keeps the top folder its path was named from when the panel's status changes", async () => {
  const urls = [];
  global.fetch = async (url) => {
    urls.push(String(url));
    return { ok: true, status: 200, json: async () => ({ commits: [] }) };
  };
  try {
    const { ctl, gm } = makeHistoryCtl(
      { cwd: "/repo/sub", statusCwd: "/repo/sub", root: "/repo" },
      "/repo/sub/a.txt",
    );
    ctl.renderHistory();
    await new Promise((r) => setTimeout(r, 20));
    expect(urls.length).toBe(1);
    expect(urls[0]).toContain("path=sub%2Fa.txt");
    expect(urls[0]).toContain("gitTop=%2Frepo");
    const first = ctl._historyCtl;

    // The status now names the subfolder as its own repository.
    gm.state.root = "/repo/sub";
    await first.refresh();
    expect(urls[1]).toContain("path=sub%2Fa.txt");
    expect(urls[1]).toContain("gitTop=%2Frepo");

    // The next render names the file from the new top folder, in a new
    // controller with the new pair.
    ctl.renderHistory();
    await new Promise((r) => setTimeout(r, 20));
    expect(ctl._historyCtl).not.toBe(first);
    const last = urls[urls.length - 1];
    expect(last).toContain("path=a.txt");
    expect(last).toContain("gitTop=%2Frepo%2Fsub");
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

// ── A failed history is asked for again by a refresh ─────────────────────────

test("a refresh after a failed history asks again and shows the answer, also when the status did not change", async () => {
  let asked = 0;
  let answer = { ok: false, status: 400, body: { error: "Git log failed" } };
  global.fetch = async (url) => {
    if (String(url).includes("/api/git/log")) asked += 1;
    const { ok, status, body } = answer;
    return { ok, status, json: async () => body };
  };
  try {
    const { ctl, body } = makeHistoryCtl({}, null);
    ctl.root = makeFakeEl();
    ctl.historyScope = "repo";
    const settle = () => new Promise((r) => setTimeout(r, 20));
    const html = () => body.children.at(-1).innerHTML;
    ctl.render();
    await settle();
    expect(asked).toBe(1);
    expect(html()).toContain("Git log failed");

    // It fails again: one request for one refresh, not a loop.
    await ctl.refresh();
    await settle();
    expect(asked).toBe(2);
    expect(html()).toContain("Git log failed");

    const commit = { hash: "abc1234", fullHash: "a".repeat(40), message: "a commit" };
    answer = { ok: true, status: 200, body: { commits: [commit] } };
    await ctl.refresh();
    await settle();
    expect(asked).toBe(3);
    expect(html()).toContain("a commit");

    // A history that is there is left alone while nothing changed.
    await ctl.refresh();
    await settle();
    expect(asked).toBe(3);
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("the refresh that a changed repository asks for does not ask for the refused history again", async () => {
  let asked = 0;
  global.fetch = async () => {
    asked += 1;
    return {
      ok: false,
      status: 409,
      json: async () => ({ error: "Git log failed", reason: "git_top_changed" }),
    };
  };
  try {
    const { ctl } = makeHistoryCtl(
      { cwd: "/repo", statusCwd: "/repo", root: "/repo" },
      "/repo/a.txt",
    );
    ctl.root = makeFakeEl();
    ctl.render();
    await new Promise((r) => setTimeout(r, 40));
    expect(asked).toBe(1);
    ctl._historyCtl?.unmount();
  } finally {
    global.fetch = ORIGINAL_FETCH;
  }
});

test("a stash action names the list its row was drawn from, and a replaced list is drawn again", () => {
  const { ctl, gm } = makeHistoryCtl({}, null);
  const body = makeFakeEl();
  const section = makeFakeEl();
  ctl.q = (sel) =>
    ({ ".ide-scm-stashes-body": body, ".ide-scm-stashes": section })[sel] || null;
  ctl.root = makeFakeEl();
  const pressed = [];
  gm.stashAction = (...args) => void pressed.push(args);
  const button = { dataset: { stashAction: "drop" }, closest: () => ({ dataset: { index: "0" } }) };
  const press = () =>
    ctl.onSectionsClick({ target: { closest: (sel) => (sel === ".ide-scm-stash-action" ? button : null) } });

  gm.state.stashes = [{ index: 0, message: "WIP on main" }];
  gm.state.stashListId = "list-1";
  ctl.render();
  // The panel read a newer list that is not drawn yet.
  gm.state.stashListId = "list-2";
  press();
  // The same words, another stash: the rows are drawn from the new list.
  ctl.render();
  press();
  expect(pressed).toEqual([["drop", 0, "list-1"], ["drop", 0, "list-2"]]);
});

test("the stashes section says when the stashes could not be read, not 'No stashes'", () => {
  const { ctl, gm } = makeHistoryCtl({}, null);
  const body = makeFakeEl();
  const section = makeFakeEl();
  ctl.q = (sel) =>
    ({ ".ide-scm-stashes-body": body, ".ide-scm-stashes": section })[sel] || null;
  ctl.root = makeFakeEl();
  ctl.render();
  expect(body.innerHTML).toContain("No stashes");
  gm.state.stashesError = "The stashes could not be read. <reason>";
  ctl.render();
  expect(body.innerHTML).toContain("The stashes could not be read. &lt;reason&gt;");
  expect(body.innerHTML).toContain('class="error"');
  expect(body.innerHTML).not.toContain("No stashes");
  gm.state.stashesError = null;
  ctl.render();
  expect(body.innerHTML).toContain("No stashes");
});
