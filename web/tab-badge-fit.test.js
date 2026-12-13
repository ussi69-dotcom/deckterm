import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";

// Look polish A (docs/plans/2026-12-12-session-signals-look.md, Delivery
// record): a tab never shows a cut word in its badge. When the badge's word
// (an agent's name, "Running") does not fit the room the tab's copy-fit
// stage gives it, the tab gets data-badge-fit="dot" and the stylesheet shows
// the badge's dot only. The stage itself is decided exactly as before, with
// the full word. Like the other app.js tests, the methods are read out of
// app.js and run against stand-ins for the tabs, whose widths follow a small
// model of the real layout (measured in the page at 1440 px: a 122 px tab
// gives its copy 36 px; the badge's slot is 64 px).

const APP = readFileSync(join(import.meta.dir, "app.js"), "utf8");

// The source of one class method of app.js ("  name(...) {...}"), or "".
function methodSource(name) {
  const start = APP.search(new RegExp("\\n  " + name + "\\("));
  if (start < 0) return "";
  const open = APP.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP.length; i++) {
    if (APP[i] === "{") depth++;
    else if (APP[i] === "}") {
      depth--;
      if (depth === 0) return APP.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

// A static array field of TerminalManager ("  static NAME = [...];"), or "".
function staticSource(name) {
  const match = APP.match(new RegExp("\\n  static " + name + " = \\[[\\s\\S]*?\\];"));
  return match ? match[0].trim() : "";
}

const METHODS = [
  "tabCopyStageFits",
  "syncDesktopTabCopyFit",
  "syncDesktopTabCopyFits",
  "syncDesktopTabBadgeFits",
  "tabBadgeNeedsDot",
];

function loadManager() {
  const body = [
    staticSource("TAB_COPY_FIT_STATES"),
    staticSource("TAB_BADGE_DOT_SIGNALS"),
    ...METHODS.map(methodSource),
  ].join("\n");
  // eslint-disable-next-line no-new-func
  return new Function(
    `class TerminalManager {\n${body}\n}\nreturn TerminalManager;`,
  )();
}

// The layout: every dataset write makes it stale, and the first width read
// after that lays the page out again (counted).
function makePage() {
  const page = { layouts: 0, dirty: true };
  const read = () => {
    if (page.dirty) {
      page.layouts += 1;
      page.dirty = false;
    }
  };
  page.read = read;
  return page;
}

const STACKED = new Set(["wrapped", "truncated", "cramped"]);
const BORDER = 2;

// One tab: copy (the column the label and badge share), label width and the
// badge's word width (its padding and dot included, as scrollWidth).
function makeTab(page, { copy, label, badge = null, signal = "agent" }) {
  const data = {};
  const dataset = new Proxy(data, {
    set(target, key, value) {
      target[key] = String(value);
      page.dirty = true;
      return true;
    },
    deleteProperty(target, key) {
      delete target[key];
      page.dirty = true;
      return true;
    },
  });
  dataset.primarySignal = badge === null ? "none" : signal;
  const stage = () => data.copyFit || "";
  const dot = () =>
    data.badgeFit === "dot" &&
    ["agent", "agent-responding", "running"].includes(data.primarySignal);
  const rect = (width) => ({ width, left: 0, right: width });
  const copyEl = {
    getBoundingClientRect: () => (page.read(), rect(copy)),
  };
  const labelEl = {
    get scrollWidth() {
      page.read();
      return label;
    },
    get clientWidth() {
      page.read();
      // One row: the label shares the copy with the badge's 64 px slot.
      return STACKED.has(stage()) ? copy : Math.max(0, copy - 64 - 6);
    },
    getBoundingClientRect: () => (page.read(), rect(Math.min(label, copy))),
  };
  const badgeEl = {
    hidden: badge === null,
    get scrollWidth() {
      page.read();
      return dot() ? 16 : badge;
    },
    get clientWidth() {
      page.read();
      if (dot()) return 16;
      // Stacked: 64 px but never wider than the copy (max-width: 100%).
      return (STACKED.has(stage()) ? Math.min(64, copy) : 64) - BORDER;
    },
    getBoundingClientRect: () => (page.read(), rect(Math.min(64, copy))),
  };
  const closeEl = {
    getBoundingClientRect: () => (page.read(), { left: 1000, right: 1024 }),
  };
  const parts = {
    ".tab-copy": copyEl,
    ".tab-label": labelEl,
    ".tab-meta": null,
    ".tab-signal-badge": badgeEl,
    ".tab-close": closeEl,
  };
  return {
    dataset,
    data,
    badge: badgeEl,
    querySelector: (selector) => parts[selector] ?? null,
  };
}

function makeManager(tabs, page, mode = "desktop") {
  const TerminalManager = loadManager();
  const manager = Object.create(TerminalManager.prototype);
  manager.toolbar = {
    getBoundingClientRect: () => (page.read(), { height: 64 }),
  };
  manager.tabs = { querySelectorAll: () => tabs };
  manager.getActiveChromeMode = () => mode;
  return manager;
}

// Five tabs at 1440 px as in the look pictures: 36 px of copy each.
const CLAUDE = 48; // "Claude" with the badge's padding and dot
const RUNNING = 52;
const PORTS = 52; // "Ports 4174"

test("an agent's name that does not fit its cramped tab shows the dot only", () => {
  const page = makePage();
  const tab = makeTab(page, { copy: 36, label: 30, badge: CLAUDE });
  makeManager([tab], page).syncDesktopTabCopyFits();
  expect(tab.data.copyFit).toBe("cramped");
  expect(tab.data.badgeFit).toBe("dot");
});

test("a name that fits keeps its word, and its stage is unchanged", () => {
  const page = makePage();
  const tab = makeTab(page, { copy: 110, label: 30, badge: CLAUDE });
  makeManager([tab], page).syncDesktopTabCopyFits();
  expect(tab.data.copyFit).toBe("roomy");
  expect(tab.data.badgeFit).toBeUndefined();
});

test("the stage is measured with the full word: a dot left from the last pass never makes a tab roomier", () => {
  const page = makePage();
  const tab = makeTab(page, { copy: 36, label: 30, badge: CLAUDE });
  const manager = makeManager([tab], page);
  manager.syncDesktopTabCopyFits();
  // Measured with the dot in place, the badge would fit and the tab would
  // move up to "wrapped"; the next pass must keep "cramped".
  expect(manager.syncDesktopTabCopyFits()).toBe(false);
  expect(tab.data.copyFit).toBe("cramped");
  expect(tab.data.badgeFit).toBe("dot");
});

test("a badge whose word fits again gets its word back", () => {
  const page = makePage();
  const tab = makeTab(page, { copy: 36, label: 30, badge: CLAUDE });
  const manager = makeManager([tab], page);
  manager.syncDesktopTabCopyFits();
  expect(tab.data.badgeFit).toBe("dot");
  // The window grew: the same tab now has room.
  const wide = makeTab(page, { copy: 110, label: 30, badge: CLAUDE });
  wide.dataset.badgeFit = "dot";
  makeManager([wide], page).syncDesktopTabCopyFits();
  expect(wide.data.badgeFit).toBeUndefined();
});

test("Running falls back to its dot too; ports and worktree badges, which have no dot, stay as they were", () => {
  const page = makePage();
  const running = makeTab(page, { copy: 36, label: 30, badge: RUNNING, signal: "running" });
  const ports = makeTab(page, { copy: 36, label: 30, badge: PORTS, signal: "ports" });
  const worktree = makeTab(page, { copy: 36, label: 30, badge: 48, signal: "worktree" });
  makeManager([running, ports, worktree], page).syncDesktopTabCopyFits();
  expect(running.data.badgeFit).toBe("dot");
  expect(ports.data.badgeFit).toBeUndefined();
  expect(worktree.data.badgeFit).toBeUndefined();
  expect([running, ports, worktree].map((tab) => tab.data.copyFit)).toEqual([
    "cramped",
    "cramped",
    "cramped",
  ]);
});

test("a tab without a badge, or with a hidden one, is never marked", () => {
  const page = makePage();
  const plain = makeTab(page, { copy: 36, label: 30 });
  makeManager([plain], page).syncDesktopTabCopyFits();
  expect(plain.data.copyFit).toBe("wrapped");
  expect(plain.data.badgeFit).toBeUndefined();
});

test("the decision adds no layout pass to the stage pass", () => {
  // The same five tabs twice: once with agent and Running badges (three of
  // them marked), once with ports badges of the same widths, which are never
  // read for a dot. Both passes must lay the page out equally often.
  const tabsFor = (page, signal) => [
    makeTab(page, { copy: 36, label: 30, badge: CLAUDE, signal }),
    makeTab(page, { copy: 36, label: 30, badge: CLAUDE, signal }),
    makeTab(page, { copy: 36, label: 30, badge: RUNNING, signal }),
    makeTab(page, { copy: 110, label: 30, badge: CLAUDE, signal }),
    makeTab(page, { copy: 36, label: 30 }),
  ];
  const withDecision = makePage();
  const marked = tabsFor(withDecision, "agent");
  makeManager(marked, withDecision).syncDesktopTabCopyFits();
  expect(marked.map((tab) => tab.data.badgeFit || "")).toEqual(["dot", "dot", "dot", "", ""]);

  const stagesOnly = makePage();
  const plain = tabsFor(stagesOnly, "ports");
  makeManager(plain, stagesOnly).syncDesktopTabCopyFits();
  expect(plain.map((tab) => tab.data.badgeFit || "")).toEqual(["", "", "", "", ""]);
  expect(withDecision.layouts).toBe(stagesOnly.layouts);
  expect(marked.map((tab) => tab.data.copyFit)).toEqual(plain.map((tab) => tab.data.copyFit));
});

test("outside the desktop tab strip the mark is cleared with the stage", () => {
  const page = makePage();
  const tab = makeTab(page, { copy: 36, label: 30, badge: CLAUDE });
  tab.dataset.copyFit = "cramped";
  tab.dataset.badgeFit = "dot";
  makeManager([tab], page, "mobile").syncDesktopTabCopyFits();
  expect(tab.data.copyFit).toBeUndefined();
  expect(tab.data.badgeFit).toBeUndefined();
});
