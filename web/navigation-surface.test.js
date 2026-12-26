import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  ACTION_LAYOUT_STORAGE_KEY,
  ACTION_RECENT_WORKSPACES_STORAGE_KEY,
  buildGitBranchActions,
  createNewFolderAction,
  createOpenGitBranchesAction,
  getDesktopActionDensityTier,
  getDesktopActionDensityTierByWidth,
  getDesktopTabLayoutByWidth,
  getTabStripScrollLeft,
  getDesktopPrimaryActionIds,
  getDesktopCustomizableActionIds,
  getDefaultActionLayoutState,
  getAvailableActionIds,
  getMobileActionDensityTier,
  getMobilePrimaryActionIds,
  getMobileCustomizableActionIds,
  getOverflowActionIds,
  joinPath,
  loadActionLayoutState,
  loadRecentWorkspaceEntries,
  pinLayoutAction,
  resetRecentWorkspaceEntries,
  reorderLayoutAction,
  resetActionLayoutState,
  saveActionLayoutState,
  saveRecentWorkspaceEntries,
  shouldShowMobileActionBar,
  upsertRecentWorkspaceEntry,
  unpinLayoutAction,
  validateActionLayoutState,
  validateRecentWorkspaceEntry,
} from "./navigation-surface";

function createMemoryStorage(initial = {}) {
  const entries = new Map(Object.entries(initial));

  return {
    getItem(key) {
      return entries.has(key) ? entries.get(key) : null;
    },
    setItem(key, value) {
      entries.set(key, String(value));
    },
    removeItem(key) {
      entries.delete(key);
    },
    snapshot() {
      return Object.fromEntries(entries.entries());
    },
  };
}

function createThrowingStorage({
  onGet = false,
  onSet = false,
  initial = {},
} = {}) {
  const storage = createMemoryStorage(initial);
  return {
    getItem(key) {
      if (onGet) throw new Error("read-failed");
      return storage.getItem(key);
    },
    setItem(key, value) {
      if (onSet) throw new Error("write-failed");
      return storage.setItem(key, value);
    },
  };
}

test("joinPath appends child names without duplicating separators", () => {
  expect(joinPath("/tmp/example", "notes")).toBe("/tmp/example/notes");
  expect(joinPath("/tmp/example/", "/notes")).toBe("/tmp/example/notes");
  expect(joinPath("/", "notes")).toBe("/notes");
});

test("createNewFolderAction returns null without cwd", () => {
  expect(createNewFolderAction({}, { createFolder: () => {} })).toBeNull();
});

test("createNewFolderAction calls createFolder with the current cwd", () => {
  const calls = [];
  const action = createNewFolderAction(
    { cwd: "/tmp/repo" },
    {
      createFolder: (cwd) => calls.push(cwd),
    },
  );

  expect(action?.title).toBe("New Folder Here...");
  action?.run();
  expect(calls).toEqual(["/tmp/repo"]);
});

test("createOpenGitBranchesAction is only available for git repos", () => {
  expect(
    createOpenGitBranchesAction(
      { cwd: "/tmp/repo", isGitRepo: false },
      { openGitBranches: () => {} },
    ),
  ).toBeNull();
});

test("buildGitBranchActions excludes current branch and switches selected branch", () => {
  const calls = [];
  const actions = buildGitBranchActions(
    {
      cwd: "/tmp/repo",
      isGitRepo: true,
      currentGitBranch: "main",
      gitBranches: ["main", "feature/compact-shell"],
    },
    {
      switchBranch: (cwd, branch) => calls.push({ cwd, branch }),
    },
  );

  expect(actions.map((action) => action.title)).toEqual([
    "feature/compact-shell",
  ]);
  actions[0]?.run();
  expect(calls).toEqual([
    { cwd: "/tmp/repo", branch: "feature/compact-shell" },
  ]);
});

test("loads defaults when storage is empty or invalid", () => {
  const emptyStorage = createMemoryStorage();
  expect(loadActionLayoutState(emptyStorage)).toEqual(
    getDefaultActionLayoutState(),
  );

  const invalidStorage = createMemoryStorage({
    [ACTION_LAYOUT_STORAGE_KEY]: "{",
  });
  expect(loadActionLayoutState(invalidStorage)).toEqual(
    getDefaultActionLayoutState(),
  );
});

test("loads an empty recent workspace list when storage is empty or invalid", () => {
  const emptyStorage = createMemoryStorage();
  expect(loadRecentWorkspaceEntries(emptyStorage)).toEqual([]);

  const invalidStorage = createMemoryStorage({
    [ACTION_RECENT_WORKSPACES_STORAGE_KEY]: "{",
  });
  expect(loadRecentWorkspaceEntries(invalidStorage)).toEqual([]);
});

test("validates layout state by filtering unknown ids and ignoring more", () => {
  expect(
    validateActionLayoutState({
      desktopPinned: [
        "files",
        "font-decrease",
        "more",
        "clipboard",
        "missing",
        "clipboard",
      ],
      mobilePinned: ["paste", "font-increase", "more", "nope"],
    }),
  ).toEqual({
    desktopPinned: ["files", "clipboard"],
    mobilePinned: ["paste"],
  });
});

test("storage read and write failures fall back safely", () => {
  const unreadableStorage = createThrowingStorage({ onGet: true });
  expect(loadActionLayoutState(unreadableStorage)).toEqual(
    getDefaultActionLayoutState(),
  );

  const unwritableStorage = createThrowingStorage({ onSet: true });
  const customState = {
    desktopPinned: ["files", "clipboard", "git"],
    mobilePinned: ["paste", "clipboard"],
  };

  expect(saveActionLayoutState(unwritableStorage, customState)).toEqual({
    desktopPinned: ["files", "clipboard", "git"],
    mobilePinned: ["paste", "clipboard"],
  });
  expect(resetActionLayoutState(unwritableStorage)).toEqual(
    getDefaultActionLayoutState(),
  );
});

test("save and reset layout state round trip through storage", () => {
  const storage = createMemoryStorage();
  const customState = {
    desktopPinned: ["files", "clipboard", "git"],
    mobilePinned: ["paste", "clipboard"],
  };

  saveActionLayoutState(storage, customState);
  expect(loadActionLayoutState(storage)).toEqual({
    desktopPinned: ["files", "clipboard", "git"],
    mobilePinned: ["paste", "clipboard"],
  });

  resetActionLayoutState(storage);
  expect(loadActionLayoutState(storage)).toEqual(getDefaultActionLayoutState());
});

test("validates recent workspace entries by normalizing cwd, labels, and timestamps", () => {
  expect(
    validateRecentWorkspaceEntry({
      cwd: " /tmp/project-a/ ",
      label: "project-a",
      lastUsedAt: "1712265600000",
    }),
  ).toEqual({
    cwd: "/tmp/project-a",
    label: "project-a",
    lastUsedAt: 1712265600000,
  });

  expect(validateRecentWorkspaceEntry({ cwd: "", label: "x" })).toBeNull();
  expect(validateRecentWorkspaceEntry(null)).toBeNull();
});

test("upsertRecentWorkspaceEntry deduplicates by cwd and preserves the latest label snapshot", () => {
  const entries = [
    {
      cwd: "/tmp/project-a",
      label: "project-a",
      lastUsedAt: 1712265600000,
    },
    {
      cwd: "/tmp/project-b",
      label: "project-b",
      lastUsedAt: 1712265700000,
    },
  ];

  expect(
    upsertRecentWorkspaceEntry(entries, {
      cwd: "/tmp/project-a",
      label: "project-a-renamed",
      lastUsedAt: 1712265800000,
    }),
  ).toEqual([
    {
      cwd: "/tmp/project-a",
      label: "project-a-renamed",
      lastUsedAt: 1712265800000,
    },
    {
      cwd: "/tmp/project-b",
      label: "project-b",
      lastUsedAt: 1712265700000,
    },
  ]);
});

test("save and reset recent workspace entries round trip through storage", () => {
  const storage = createMemoryStorage();
  const entries = [
    {
      cwd: "/tmp/project-b",
      label: "project-b",
      lastUsedAt: 1712265700000,
    },
    {
      cwd: "/tmp/project-a",
      label: "project-a",
      lastUsedAt: 1712265600000,
    },
  ];

  saveRecentWorkspaceEntries(storage, entries);
  expect(loadRecentWorkspaceEntries(storage)).toEqual(entries);

  resetRecentWorkspaceEntries(storage);
  expect(loadRecentWorkspaceEntries(storage)).toEqual([]);
});

test("recent workspace entries sort newest first and trim to a fixed limit", () => {
  const seeded = Array.from({ length: 12 }, (_, index) => ({
    cwd: `/tmp/project-${String(index).padStart(2, "0")}`,
    label: `project-${index}`,
    lastUsedAt: 1712265600000 + index * 1000,
  }));

  const trimmed = loadRecentWorkspaceEntries(
    createMemoryStorage({
      [ACTION_RECENT_WORKSPACES_STORAGE_KEY]: JSON.stringify(seeded),
    }),
  );

  expect(trimmed).toHaveLength(10);
  expect(trimmed[0]).toEqual({
    cwd: "/tmp/project-11",
    label: "project-11",
    lastUsedAt: 1712265600000 + 11 * 1000,
  });
  expect(trimmed[9]).toEqual({
    cwd: "/tmp/project-02",
    label: "project-2",
    lastUsedAt: 1712265600000 + 2 * 1000,
  });
});

test("desktop customizable action ids keep more fixed outside the editor", () => {
  const desktopEditable = getDesktopCustomizableActionIds();

  expect(desktopEditable).not.toContain("more");
  expect(desktopEditable).toContain("files");
  expect(desktopEditable).toContain("setup");
  expect(desktopEditable).toContain("tasks");
  expect(desktopEditable).toContain("clipboard");
  expect(desktopEditable).toContain("font-size");
});

test("mobile customizable action ids keep more fixed outside the editor", () => {
  const mobileEditable = getMobileCustomizableActionIds();

  expect(mobileEditable).not.toContain("more");
  expect(mobileEditable).toContain("files");
  expect(mobileEditable).toContain("setup");
  expect(mobileEditable).toContain("tasks");
  expect(mobileEditable).toContain("clipboard");
  expect(mobileEditable).not.toContain("font-size");
});

test("pinLayoutAction treats the combined font stepper as one desktop item", () => {
  const state = getDefaultActionLayoutState();
  const next = pinLayoutAction(state, "desktop", "font-size", 1);

  expect(next.desktopPinned).toEqual(["files", "font-size", "git", "palette"]);
  expect(next.mobilePinned).toEqual(state.mobilePinned);
});

test("pinLayoutAction inserts available actions into the pinned list", () => {
  const desktopDefaults = getDesktopPrimaryActionIds().filter(
    (actionId) => actionId !== "more",
  );
  const next = pinLayoutAction(
    {
      desktopPinned: [...desktopDefaults],
      mobilePinned: getMobilePrimaryActionIds().filter(
        (actionId) => actionId !== "more",
      ),
    },
    "desktop",
    "clipboard",
    1,
  );

  expect(next.desktopPinned).toEqual(["files", "clipboard", "git", "palette"]);
  expect(next.mobilePinned).toEqual(["files", "git", "paste", "compose"]);
});

test("unpinLayoutAction removes an action from the pinned list", () => {
  const desktopDefaults = getDesktopPrimaryActionIds().filter(
    (actionId) => actionId !== "more",
  );
  const next = unpinLayoutAction(
    {
      desktopPinned: ["files", "clipboard", "git", "palette"],
      mobilePinned: getMobilePrimaryActionIds().filter(
        (actionId) => actionId !== "more",
      ),
    },
    "desktop",
    "clipboard",
  );

  expect(next.desktopPinned).toEqual(desktopDefaults);
  expect(next.mobilePinned).toEqual(["files", "git", "paste", "compose"]);
});

test("reorderLayoutAction moves a pinned action within the same surface", () => {
  const desktopDefaults = getDesktopPrimaryActionIds().filter(
    (actionId) => actionId !== "more",
  );
  const next = reorderLayoutAction(
    {
      desktopPinned: ["files", "clipboard", "git", "palette"],
      mobilePinned: getMobilePrimaryActionIds().filter(
        (actionId) => actionId !== "more",
      ),
    },
    "desktop",
    "clipboard",
    3,
  );

  expect(next.desktopPinned).toEqual(["files", "git", "palette", "clipboard"]);
  expect(next.mobilePinned).toEqual(["files", "git", "paste", "compose"]);
  expect(next.desktopPinned).not.toEqual(desktopDefaults);
});

// --- shouldShowMobileActionBar (bug: empty-mobile-action-bar) -------------

test("mobile action bar hides once every pinned action is unpinned", () => {
  expect(shouldShowMobileActionBar([])).toBe(false);
  expect(shouldShowMobileActionBar()).toBe(false);
});

test("mobile action bar shows again as soon as one action is pinned", () => {
  expect(shouldShowMobileActionBar(["paste"])).toBe(true);
  expect(shouldShowMobileActionBar(["files", "git", "paste"])).toBe(true);
});

test("mobile action bar decision ignores the non-removable 'more' slot", () => {
  // Callers are expected to pass pinned ids only (already excluding "more"),
  // but the helper must not be fooled into showing the bar for a pinned list
  // that is only the non-removable slot leaking through.
  expect(shouldShowMobileActionBar(["more"])).toBe(false);
});

test("desktop and mobile density tiers scale differently", () => {
  expect(getDesktopActionDensityTier(3)).toBe("normal");
  expect(getDesktopActionDensityTier(4)).toBe("compact");
  expect(getDesktopActionDensityTier(5)).toBe("tight");
  expect(getDesktopActionDensityTier(6)).toBe("icon-only");

  expect(getMobileActionDensityTier(2)).toBe("normal");
  expect(getMobileActionDensityTier(3)).toBe("compact");
  expect(getMobileActionDensityTier(4)).toBe("tight");
  expect(getMobileActionDensityTier(5)).toBe("icon-only");
});

test("desktop action density tiers resolve from width from largest to smallest footprint", () => {
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 420,
      normalWidth: 400,
      compactWidth: 320,
      tightWidth: 240,
      iconOnlyWidth: 96,
    }),
  ).toBe("normal");
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 300,
      normalWidth: 400,
      compactWidth: 300,
      tightWidth: 240,
      iconOnlyWidth: 96,
    }),
  ).toBe("compact");
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 200,
      normalWidth: 400,
      compactWidth: 300,
      tightWidth: 200,
      iconOnlyWidth: 96,
    }),
  ).toBe("tight");
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 80,
      normalWidth: 400,
      compactWidth: 300,
      tightWidth: 200,
      iconOnlyWidth: 80,
    }),
  ).toBe("icon-only");
});

test("desktop action density tiers step up only past a margin and step down at once", () => {
  const widths = {
    normalWidth: 400,
    compactWidth: 300,
    tightWidth: 200,
    iconOnlyWidth: 80,
    upgradeMargin: 24,
  };
  // No previous tier: the plain width rule, no margin.
  expect(
    getDesktopActionDensityTierByWidth({ ...widths, availableWidth: 300 }),
  ).toBe("compact");
  // Upgrading needs the margin: 3px past the compact boundary stays tight.
  expect(
    getDesktopActionDensityTierByWidth({
      ...widths,
      availableWidth: 303,
      previousTier: "tight",
    }),
  ).toBe("tight");
  expect(
    getDesktopActionDensityTierByWidth({
      ...widths,
      availableWidth: 324,
      previousTier: "tight",
    }),
  ).toBe("compact");
  // A large jump may skip a tier on the way up.
  expect(
    getDesktopActionDensityTierByWidth({
      ...widths,
      availableWidth: 500,
      previousTier: "icon-only",
    }),
  ).toBe("normal");
  // Downgrading applies as soon as the current tier no longer fits.
  expect(
    getDesktopActionDensityTierByWidth({
      ...widths,
      availableWidth: 299,
      previousTier: "compact",
    }),
  ).toBe("tight");
  // Staying put needs no margin.
  expect(
    getDesktopActionDensityTierByWidth({
      ...widths,
      availableWidth: 300,
      previousTier: "compact",
    }),
  ).toBe("compact");
});

test("desktop action density tiers fall back safely for invalid width inputs", () => {
  expect(getDesktopActionDensityTierByWidth()).toBe("normal");
  expect(getDesktopActionDensityTierByWidth(null)).toBe("normal");
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: Number.NaN,
      normalWidth: "wide",
      compactWidth: null,
      tightWidth: undefined,
      iconOnlyWidth: -1,
    }),
  ).toBe("normal");
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: -1,
      normalWidth: 400,
      compactWidth: 300,
      tightWidth: 200,
      iconOnlyWidth: 80,
    }),
  ).toBe("normal");
});

test("desktop action density tiers stay icon-only when available width is below the smallest footprint", () => {
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 60,
      normalWidth: 400,
      compactWidth: 300,
      tightWidth: 200,
      iconOnlyWidth: 80,
    }),
  ).toBe("icon-only");
});

test("desktop action density tiers fail closed for non-monotonic footprint thresholds", () => {
  expect(
    getDesktopActionDensityTierByWidth({
      availableWidth: 390,
      normalWidth: 400,
      compactWidth: 420,
      tightWidth: 240,
      iconOnlyWidth: 96,
    }),
  ).toBe("icon-only");
});

test("desktop tab layout stays single-row when tabs still fit comfortably", () => {
  expect(
    getDesktopTabLayoutByWidth({
      availableWidth: 720,
      tabCount: 4,
      preferredTabWidth: 160,
      minTabWidth: 96,
      wrapThresholdWidth: 120,
      maxRows: 2,
    }),
  ).toEqual({
    rowCount: 1,
    visibleCount: 4,
    overflowCount: 0,
    tabWidth: 160,
    mode: "single",
  });
});

test("desktop tab layout wraps to two rows before tabs shrink below the comfort threshold", () => {
  expect(
    getDesktopTabLayoutByWidth({
      availableWidth: 420,
      tabCount: 6,
      preferredTabWidth: 160,
      minTabWidth: 96,
      wrapThresholdWidth: 120,
      maxRows: 2,
    }),
  ).toEqual({
    rowCount: 2,
    visibleCount: 6,
    overflowCount: 0,
    tabWidth: 137,
    mode: "wrapped",
  });
});

test("desktop tab layout falls back to scroll mode when two rows still cannot fit all tabs", () => {
  expect(
    getDesktopTabLayoutByWidth({
      availableWidth: 240,
      tabCount: 10,
      preferredTabWidth: 160,
      minTabWidth: 96,
      wrapThresholdWidth: 120,
      maxRows: 2,
    }),
  ).toEqual({
    rowCount: 1,
    visibleCount: 2,
    overflowCount: 8,
    tabWidth: 96,
    mode: "scroll",
  });
});

test("desktop tab layout fails closed for invalid inputs", () => {
  expect(getDesktopTabLayoutByWidth()).toEqual({
    rowCount: 1,
    visibleCount: 0,
    overflowCount: 0,
    tabWidth: 160,
    mode: "single",
  });
  expect(
    getDesktopTabLayoutByWidth({
      availableWidth: Number.NaN,
      tabCount: -1,
      preferredTabWidth: 0,
      minTabWidth: -1,
      wrapThresholdWidth: null,
      maxRows: 0,
    }),
  ).toEqual({
    rowCount: 1,
    visibleCount: 0,
    overflowCount: 0,
    tabWidth: 160,
    mode: "single",
  });
});

test("overflow actions contain the secondary utilities", () => {
  const overflow = getOverflowActionIds();
  expect(overflow).toHaveLength(14);
  // The Agents panel action is always reachable in More; on desktop the
  // toolbar's top-left toggle replaces a pinned button.
  expect(overflow[0]).toBe("agents");
  expect(getDesktopPrimaryActionIds()).not.toContain("agents");
  expect(overflow).toContain("palette");
  expect(overflow).toContain("compose");
  expect(overflow).toContain("setup");
  expect(overflow).toContain("settings");
  expect(overflow).toContain("dock-sessions");
  expect(overflow).toContain("tasks");
  expect(overflow).toContain("clipboard");
  expect(overflow).toContain("toggle-extra-keys");
  expect(overflow).toContain("wrap-lines");
  expect(overflow).toContain("fullscreen");
  expect(overflow).not.toContain("font-decrease");
  expect(overflow).not.toContain("font-increase");
  expect(overflow).toContain("help");
  expect(overflow).toContain("linked-view");
  expect(overflow).toContain("monitor");
  for (const pinned of [getDesktopPrimaryActionIds(), getMobilePrimaryActionIds()]) {
    expect(pinned).not.toContain("monitor");
  }
});

test("phones get Compose in the default action bar", () => {
  expect(getMobilePrimaryActionIds()).toEqual([
    "files",
    "git",
    "paste",
    "compose",
    "more",
  ]);
  expect(getDesktopPrimaryActionIds()).not.toContain("compose");
});


// --- Item: the phone tools sheet offers only what a phone shows (phone walk 9, 10) ---
test("the phone layout neither lists nor pins the desktop sessions dock", () => {
  expect(getMobileCustomizableActionIds()).not.toContain("dock-sessions");
  expect(getDesktopCustomizableActionIds()).toContain("dock-sessions");
  const state = getDefaultActionLayoutState();
  expect(getAvailableActionIds("mobile", state.mobilePinned)).not.toContain(
    "dock-sessions",
  );
  expect(getAvailableActionIds("desktop", state.desktopPinned)).toContain(
    "dock-sessions",
  );
  expect(
    validateActionLayoutState({
      desktopPinned: state.desktopPinned,
      mobilePinned: [...state.mobilePinned, "dock-sessions"],
    }).mobilePinned,
  ).not.toContain("dock-sessions");
});

// Methods are read out of app.js and run against a stand-in tools sheet, like
// the other app.js tests (see refusal-surfaces.test.js).
function layoutEditorSetup() {
  return appMethod("setupLayoutEditor");
}

function appMethod(name) {
  const app = readFileSync(join(import.meta.dir, "app.js"), "utf8");
  const start = app.search(new RegExp(`\\n  ${name}\\(`));
  const open = app.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < app.length; i++) {
    if (app[i] === "{") depth++;
    else if (app[i] === "}" && --depth === 0) {
      return new Function("return ({" + app.slice(start + 1, i + 1) + "});")();
    }
  }
  throw new Error(`${name} not found`);
}

// The Monitor is offered only to a person the host monitor answers; without it
// More, the toolbar and the layout editor look as if there were no such action.
test("the Monitor action shows up in More and in a pinned place only while it is offered", () => {
  const manager = (monitorAvailable, pinned) => ({
    ...appMethod("isActionOffered"),
    monitorAvailable,
    companySignIn: false,
    navigationSurface: { getAvailableActionIds },
    getLayoutPinnedActionIds: () => pinned,
    getActionButtonConfig: () => ({}),
  });
  // FIXED_TOOLS_SHEET_ACTION_IDS is a constant of app.js.
  globalThis.FIXED_TOOLS_SHEET_ACTION_IDS = [];
  try {
    for (const mode of ["desktop", "mobile"]) {
      const inMore = (available, pinned = ["files"]) =>
        Object.assign(manager(available, pinned), appMethod("getToolsSheetActionIds")).getToolsSheetActionIds(mode);
      expect(inMore(true)).toContain("monitor");
      expect(inMore(false)).toEqual(inMore(true).filter((id) => id !== "monitor"));
      const pinnedShown = (available) =>
        Object.assign(manager(available, ["files", "monitor"]), appMethod("getPrimaryActionIds")).getPrimaryActionIds(mode);
      expect(pinnedShown(true)).toEqual(["files", "monitor", "more"]);
      expect(pinnedShown(false)).toEqual(["files", "more"]);
    }
  } finally {
    delete globalThis.FIXED_TOOLS_SHEET_ACTION_IDS;
  }
});

test("the layout editor lists the Monitor only while it is offered", () => {
  const shown = (monitorAvailable) => {
    const buckets = {};
    const host = Object.assign(appMethod("isActionOffered"), appMethod("renderLayoutEditor"), {
      monitorAvailable,
      toolsSheet: { querySelector: () => null },
      navigationSurface: { getAvailableActionIds },
      getLayoutEditorMode: () => "desktop",
      getLayoutEditorPinnedKey: () => "desktopPinned",
      getActionLayoutState: () => ({ desktopPinned: ["files"] }),
      renderLayoutEditorChips: (_el, ids, bucket) => {
        buckets[bucket] = ids;
      },
      renderToolsSheetView() {},
    });
    host.renderLayoutEditor();
    return buckets;
  };
  expect(shown(true).available).toContain("monitor");
  expect(shown(false).available).not.toContain("monitor");
  expect(shown(false).pinned).toEqual(["files"]);
});

test("Edit layout opens on the tab of the device in use", () => {
  for (const chrome of ["mobile", "desktop"]) {
    const listeners = {};
    const host = Object.assign(layoutEditorSetup(), {
      layoutEditorMode: "desktop",
      opened: [],
      toolsSheet: {
        querySelector: (selector) => ({
          addEventListener: (type, fn) => {
            listeners[selector] = fn;
          },
        }),
      },
      getActiveChromeMode: () => chrome,
      openLayoutEditor(mode) {
        this.opened.push(mode);
      },
      renderToolsSheetView() {},
    });
    host.setupLayoutEditor();
    listeners["#tools-sheet-edit-layout"]();
    expect(host.opened).toEqual([chrome]);
  }
});

// The tab strip follows the active tab: a phone shows about one tab, and a
// desktop strip scrolls sideways once two rows are full.
test("getTabStripScrollLeft leaves the strip alone when the tab is wholly in view", () => {
  const strip = { viewWidth: 180, contentWidth: 700 };
  expect(getTabStripScrollLeft({ ...strip, scrollLeft: 0, tabStart: 0, tabWidth: 136 })).toBe(0);
  expect(getTabStripScrollLeft({ ...strip, scrollLeft: 130, tabStart: 140, tabWidth: 136 })).toBe(130);
  // Nothing to scroll: every tab fits.
  expect(getTabStripScrollLeft({ viewWidth: 700, contentWidth: 700, scrollLeft: 0, tabStart: 420, tabWidth: 136 })).toBe(0);
});

test("getTabStripScrollLeft brings a tab right of the view to its right edge, with a margin", () => {
  const strip = { viewWidth: 180, contentWidth: 700, scrollLeft: 0 };
  // Tab 3 of five: 280..416; its end plus 8 px sits at the view's end.
  expect(getTabStripScrollLeft({ ...strip, tabStart: 280, tabWidth: 136 })).toBe(244);
  // The last tab: never past the end of the strip.
  expect(getTabStripScrollLeft({ ...strip, tabStart: 564, tabWidth: 136 })).toBe(520);
  // A tab only partly in view counts as out of view.
  expect(getTabStripScrollLeft({ ...strip, tabStart: 140, tabWidth: 136 })).toBe(104);
});

test("getTabStripScrollLeft brings a tab left of the view to its left edge, with a margin", () => {
  const strip = { viewWidth: 180, contentWidth: 700, scrollLeft: 520 };
  expect(getTabStripScrollLeft({ ...strip, tabStart: 140, tabWidth: 136 })).toBe(132);
  // The first tab: never before the start of the strip.
  expect(getTabStripScrollLeft({ ...strip, tabStart: 0, tabWidth: 136 })).toBe(0);
});

test("getTabStripScrollLeft shows the start of a tab wider than the strip", () => {
  // A phone strip of 74 px beside the agents chip, tabs of 136 px.
  const strip = { viewWidth: 74, contentWidth: 700, scrollLeft: 0 };
  expect(getTabStripScrollLeft({ ...strip, tabStart: 280, tabWidth: 136 })).toBe(280);
  expect(getTabStripScrollLeft({ ...strip, scrollLeft: 280, tabStart: 280, tabWidth: 136 })).toBe(280);
  expect(getTabStripScrollLeft({ ...strip, scrollLeft: 400, tabStart: 0, tabWidth: 136 })).toBe(0);
});

test("getTabStripScrollLeft answers a usable number for missing or broken input", () => {
  expect(getTabStripScrollLeft()).toBe(0);
  expect(getTabStripScrollLeft({ viewWidth: 180, contentWidth: 700, scrollLeft: 9999, tabStart: Number.NaN, tabWidth: 0 })).toBe(520);
  expect(getTabStripScrollLeft({ viewWidth: 180, contentWidth: 700, scrollLeft: -40, tabStart: 0, tabWidth: 0 })).toBe(0);
});

test("web/app.js reveals the active tab after a switch and after tabs are added or removed", () => {
  const { readFileSync } = require("node:fs");
  const { fileURLToPath } = require("node:url");
  const appJs = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  expect(appJs).toContain("this.navigationSurface.getTabStripScrollLeft?.({");
  // activateTerminal asks for it once the active class is set.
  const activate = appJs.slice(appJs.indexOf("  activateTerminal(id) {"), appJs.indexOf("  switchTo(id) {"));
  expect(activate).toContain('tab.classList.toggle("active", isActive);');
  expect(activate).toContain("this.scheduleRevealActiveTab();");
  expect(appJs).toContain("this.setupActiveTabReveal();");
});

test("web/app.js keeps the active tab in view when the strip changes its width, unless the person scrolled it away", () => {
  const { readFileSync } = require("node:fs");
  const { fileURLToPath } = require("node:url");
  const appJs = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  const setup = appJs.slice(appJs.indexOf("  setupActiveTabReveal() {"), appJs.indexOf("  setupDesktopTabOverflowScroll() {"));
  // The strip's own width is watched (on a phone the agents chip takes room from it).
  expect(setup.includes("new ResizeObserver(() => {")).toBe(true);
  expect(setup.includes("}).observe(this.tabs);")).toBe(true);
  // It follows only while the active tab was in view; every scroll of the strip notes that.
  expect(setup.includes("if (this.activeTabInView !== false) this.scheduleRevealActiveTab();")).toBe(true);
  expect(setup.includes("this.activeTabInView = this.activeTabScrollTarget() === null;")).toBe(true);
  // A switch, a new tab or a closed one always reveals, and counts as in view again.
  const reveal = appJs.slice(appJs.indexOf("  revealActiveTab() {"), appJs.indexOf("  scheduleRevealActiveTab() {"));
  expect(reveal.includes("this.activeTabInView = true;")).toBe(true);
});
