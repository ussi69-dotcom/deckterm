import { expect, test } from "bun:test";

const {
  normalizeWindowBounds,
  computeSnapZone,
  boundsForSnapZone,
  serializeWindowLayout,
  deserializeWindowLayout,
  clampDockHeight,
  dockStateFromSettings,
  isDesktopSurfaceWidth,
  computeBottomChromeInset,
  planDockPlaceholder,
  OVERLAY_SURFACE_WINDOWS,
  overlayWindowBounds,
  planSurfaceOpenCloses,
  planSurfaceToggle,
  planSessionsWindowFocus,
  DOCK_DEFAULT_HEIGHT_PCT,
} = require("./surface-windows.js");

test("normalizeWindowBounds clamps size and position into the 0-100 area", () => {
  expect(
    normalizeWindowBounds({ x: -10, y: 120, width: 150, height: 5 }),
  ).toEqual({ x: 0, y: 90, width: 100, height: 10 });

  // window pushed past the right edge slides back inside
  expect(normalizeWindowBounds({ x: 80, y: 0, width: 40, height: 50 })).toEqual(
    { x: 60, y: 0, width: 40, height: 50 },
  );

  // minimum size is enforced
  expect(
    normalizeWindowBounds(
      { x: 0, y: 0, width: 1, height: 1 },
      { minWidthPct: 20, minHeightPct: 15 },
    ),
  ).toEqual({ x: 0, y: 0, width: 20, height: 15 });
});

test("computeSnapZone detects edges with corner priority", () => {
  const t = 5;
  expect(computeSnapZone({ x: 50, y: 50 }, t)).toBe(null);
  expect(computeSnapZone({ x: 2, y: 50 }, t)).toBe("left");
  expect(computeSnapZone({ x: 99, y: 50 }, t)).toBe("right");
  expect(computeSnapZone({ x: 50, y: 1 }, t)).toBe("top");
  expect(computeSnapZone({ x: 50, y: 99 }, t)).toBe("bottom");
  // corners beat edges
  expect(computeSnapZone({ x: 2, y: 2 }, t)).toBe("top-left");
  expect(computeSnapZone({ x: 99, y: 1 }, t)).toBe("top-right");
  expect(computeSnapZone({ x: 1, y: 99 }, t)).toBe("bottom-left");
  expect(computeSnapZone({ x: 99, y: 99 }, t)).toBe("bottom-right");
  // exactly on the threshold is not inside the zone
  expect(computeSnapZone({ x: 5, y: 50 }, t)).toBe(null);
});

test("boundsForSnapZone returns VS Code-style halves, quadrants and maximize", () => {
  expect(boundsForSnapZone("left")).toEqual({
    x: 0,
    y: 0,
    width: 50,
    height: 100,
  });
  expect(boundsForSnapZone("right")).toEqual({
    x: 50,
    y: 0,
    width: 50,
    height: 100,
  });
  expect(boundsForSnapZone("top")).toEqual({
    x: 0,
    y: 0,
    width: 100,
    height: 100,
  });
  expect(boundsForSnapZone("bottom")).toEqual({
    x: 0,
    y: 50,
    width: 100,
    height: 50,
  });
  expect(boundsForSnapZone("top-left")).toEqual({
    x: 0,
    y: 0,
    width: 50,
    height: 50,
  });
  expect(boundsForSnapZone("bottom-right")).toEqual({
    x: 50,
    y: 50,
    width: 50,
    height: 50,
  });
  expect(boundsForSnapZone("nonsense")).toBe(null);
});

test("window layout serialization round-trips and survives garbage", () => {
  const layout = {
    files: { x: 64, y: 4, width: 34, height: 90, snapZone: null },
    git: { x: 50, y: 0, width: 50, height: 100, snapZone: "right" },
  };
  const restored = deserializeWindowLayout(serializeWindowLayout(layout));
  expect(restored).toEqual(layout);

  expect(deserializeWindowLayout(null)).toEqual({});
  expect(deserializeWindowLayout("not json at all")).toEqual({});
  expect(deserializeWindowLayout(42)).toEqual({});

  // entries with broken bounds are dropped, valid ones survive
  const mixed = deserializeWindowLayout({
    good: { x: 10, y: 10, width: 40, height: 40 },
    bad: { x: "NaN", width: 40 },
    worse: "string",
  });
  expect(Object.keys(mixed)).toEqual(["good"]);
  expect(mixed.good.snapZone).toBe(null);
});

test("clampDockHeight keeps the sessions dock between 15% and 75%", () => {
  expect(clampDockHeight(35)).toBe(35);
  expect(clampDockHeight(5)).toBe(15);
  expect(clampDockHeight(90)).toBe(75);
  expect(clampDockHeight("nonsense")).toBe(DOCK_DEFAULT_HEIGHT_PCT);
  expect(clampDockHeight(undefined)).toBe(DOCK_DEFAULT_HEIGHT_PCT);
});

test("dockStateFromSettings tolerates garbage and fills defaults", () => {
  expect(dockStateFromSettings(null)).toEqual({
    enabled: false,
    heightPct: DOCK_DEFAULT_HEIGHT_PCT,
  });
  expect(dockStateFromSettings({ enabled: true, heightPct: 40 })).toEqual({
    enabled: true,
    heightPct: 40,
  });
  expect(dockStateFromSettings({ enabled: 1, heightPct: 200 })).toEqual({
    enabled: true,
    heightPct: 75,
  });
  expect(dockStateFromSettings("junk")).toEqual({
    enabled: false,
    heightPct: DOCK_DEFAULT_HEIGHT_PCT,
  });
});

test("isDesktopSurfaceWidth uses the 768px breakpoint (A4a)", () => {
  expect(isDesktopSurfaceWidth(767)).toBe(false);
  expect(isDesktopSurfaceWidth(768)).toBe(true);
  expect(isDesktopSurfaceWidth(320)).toBe(false);
  expect(isDesktopSurfaceWidth(1920)).toBe(true);
  // non-finite / garbage input degrades to "not desktop" rather than throwing
  expect(isDesktopSurfaceWidth(undefined)).toBe(false);
  expect(isDesktopSurfaceWidth("nonsense")).toBe(false);
});

test("absent or invalid snap settings preserve the default corner quadrants", () => {
  const { normalizeSnapBehavior } = require("./surface-windows.js");
  expect(normalizeSnapBehavior(undefined)).toBe("grid");
  expect(normalizeSnapBehavior("invalid")).toBe("grid");
  expect(normalizeSnapBehavior("off")).toBe("off");
  expect(normalizeSnapBehavior("edges")).toBe("edges");
  expect(boundsForSnapZone(computeSnapZone({ x: 1, y: 1 }))).toEqual({
    x: 0,
    y: 0,
    width: 50,
    height: 50,
  });
});

test("computeBottomChromeInset measures the bottom bars a floating surface must clear", () => {
  // iPad: extra keys from y=1052, action bar from y=1105, viewport 1180.
  expect(
    computeBottomChromeInset(1180, [
      { top: 1052, height: 53 },
      { top: 1105, height: 75 },
    ]),
  ).toBe(128);
  // Hidden bars (zero height / missing) do not count.
  expect(
    computeBottomChromeInset(1180, [{ top: 0, height: 0 }, null]),
  ).toBe(0);
  expect(computeBottomChromeInset(1180, [])).toBe(0);
  // A bar scrolled out below the viewport never yields a negative inset.
  expect(computeBottomChromeInset(800, [{ top: 900, height: 40 }])).toBe(0);
  // Junk viewport → 0.
  expect(computeBottomChromeInset(NaN, [{ top: 10, height: 5 }])).toBe(0);
});

test("planDockPlaceholder fills the area above the docked terminals with surface actions", () => {
  const plan = planDockPlaceholder();
  expect(plan.title).toBeTruthy();
  expect(plan.hint).toBeTruthy();
  expect(plan.actions.map((action) => action.id)).toEqual([
    "files",
    "git",
    "tasks",
    "palette",
    "undock",
  ]);
  for (const action of plan.actions) {
    expect(action.label).toBeTruthy();
    expect(action.icon).toBeTruthy();
  }
  // Keyboard hints are optional and come from the caller's registry.
  const hinted = planDockPlaceholder({
    keysFor: (id) => (id === "palette" ? "Ctrl+Shift+P" : ""),
  });
  expect(hinted.actions.find((a) => a.id === "palette").keys).toBe(
    "Ctrl+Shift+P",
  );
  expect(hinted.actions.find((a) => a.id === "files").keys).toBe("");
});

test("Sessions, Setup and Monitor have desktop window configs that fit the layer", () => {
  for (const id of ["sessions", "setup", "monitor"]) {
    const config = OVERLAY_SURFACE_WINDOWS[id];
    expect(config).toBeTruthy();
    expect(config.title).toBeTruthy();
    expect(config.icon).toBeTruthy();
    // Default geometry is already normalized (inside 0-100, never clamped).
    expect(normalizeWindowBounds(config.bounds)).toEqual(config.bounds);
    expect(config.minWidthPx).toBeGreaterThanOrEqual(320);
    expect(config.minHeightPx).toBeGreaterThanOrEqual(240);
  }
  // One or two sessions should not leave a mostly empty window.
  expect(OVERLAY_SURFACE_WINDOWS.sessions.bounds.height).toBeGreaterThanOrEqual(
    42,
  );
  expect(OVERLAY_SURFACE_WINDOWS.sessions.bounds.height).toBeLessThanOrEqual(
    45,
  );
  // Sessions is a list: a narrower window than Setup's long report.
  expect(OVERLAY_SURFACE_WINDOWS.sessions.bounds.width).toBeLessThan(
    OVERLAY_SURFACE_WINDOWS.setup.bounds.width,
  );
  expect(Object.isFrozen(OVERLAY_SURFACE_WINDOWS)).toBe(true);
});

test("planSurfaceOpenCloses: desktop windows coexist, phone sheets keep today's exclusions", () => {
  // Desktop: opening a window only dismisses the More (tools) sheet.
  for (const id of ["sessions", "setup", "tasks", "monitor"]) {
    expect(planSurfaceOpenCloses(id, { windowed: true })).toEqual(["tools"]);
  }
  // Phone / narrow: the old behaviour, and the Monitor makes way like Setup.
  expect(planSurfaceOpenCloses("sessions", { windowed: false })).toEqual([
    "tools",
    "tasks",
    "setup",
    "monitor",
  ]);
  expect(planSurfaceOpenCloses("monitor", { windowed: false })).toEqual([
    "tools",
    "tasks",
    "setup",
    "sessions",
  ]);
  expect(planSurfaceOpenCloses("setup", { windowed: false })).toEqual([
    "tools",
    "tasks",
    "monitor",
  ]);
  expect(planSurfaceOpenCloses("tasks", { windowed: false })).toEqual([
    "tools",
    "setup",
    "monitor",
  ]);
  expect(planSurfaceOpenCloses("unknown", { windowed: false })).toEqual([
    "tools",
  ]);
});

test("overlayWindowBounds: the Monitor opens at 1240 x 780, centred, whatever the screen", () => {
  const { monitor, setup } = OVERLAY_SURFACE_WINDOWS;
  expect(overlayWindowBounds(monitor, { width: 2480, height: 1000 })).toEqual({
    x: 25,
    y: 11,
    width: 50,
    height: 78,
  });
  // A smaller layer keeps a margin around the window.
  expect(overlayWindowBounds(monitor, { width: 900, height: 500 })).toEqual({
    x: 2,
    y: 2,
    width: 96,
    height: 96,
  });
  // No size to go by, or a window placed in percent: the config's own bounds.
  expect(overlayWindowBounds(monitor, { width: 0, height: 0 })).toEqual(monitor.bounds);
  expect(overlayWindowBounds(monitor)).toEqual(monitor.bounds);
  expect(overlayWindowBounds(setup, { width: 1920, height: 1000 })).toEqual(setup.bounds);
  expect([monitor.minWidthPx, monitor.minHeightPx]).toEqual([420, 360]);
});

test("planSurfaceToggle: a buried open window comes to the front before it closes", () => {
  expect(planSurfaceToggle({ open: false, frontmost: false })).toBe("open");
  expect(planSurfaceToggle({ open: true, frontmost: true })).toBe("close");
  expect(planSurfaceToggle({ open: true, frontmost: false })).toBe("front");
  // Sheets have no z-order: an open sheet always closes.
  expect(planSurfaceToggle({ open: true })).toBe("close");
});

test("planSessionsWindowFocus: first row after render, New session only for an empty list", () => {
  // Rows rendered and the user has not moved focus: the first row's action.
  expect(
    planSessionsWindowFocus({ listState: "rows", focusUnchanged: true }),
  ).toBe("row");
  // Only "Open here" rows (ended sessions): Enter on one would create a
  // terminal, so focus stays on Refresh.
  expect(
    planSessionsWindowFocus({
      listState: "rows",
      focusUnchanged: true,
      hasSafeRow: false,
    }),
  ).toBe(null);
  // Empty list: New session is the only useful action.
  expect(
    planSessionsWindowFocus({ listState: "empty", focusUnchanged: true }),
  ).toBe("new");
  // Load failed: stay on the harmless Refresh button.
  expect(
    planSessionsWindowFocus({ listState: "error", focusUnchanged: true }),
  ).toBe(null);
  // The user already moved focus: never steal it.
  for (const listState of ["rows", "empty", "error"]) {
    expect(planSessionsWindowFocus({ listState, focusUnchanged: false })).toBe(
      null,
    );
  }
});
