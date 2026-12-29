// Content-agnostic floating windows for workspace surfaces (Files, Git,
// Tasks, Editor). Gives every surface the chrome terminals already have via
// TileManager — title-bar drag, 8-edge resize, edge/half/quadrant snapping,
// z-order — without TileManager's neighbor-pushing tiling semantics, which
// only make sense for terminals.
//
// Coordinates are percentages of the windowing layer (the manager's
// container), so windows keep their relative place when the layer shrinks —
// e.g. when the sessions area is docked to the bottom.
//
// Pure geometry helpers are exported for bun tests; the DOM classes are only
// exercised in the browser (Playwright covers them).

const SURFACE_WINDOW_DEFAULT_MIN_WIDTH_PX = 320;
const SURFACE_WINDOW_DEFAULT_MIN_HEIGHT_PX = 240;
const SURFACE_WINDOW_SNAP_THRESHOLD_PCT = 4;
const SURFACE_WINDOW_LAYOUT_SETTINGS_KEY = "windows.layout";

// Desktop/mobile breakpoint for floating SurfaceWindows — matches the file
// explorer's own sheet breakpoint so a narrow desktop window and the explorer
// agree on which mode is active. Pure so it can be unit tested and reused by
// both the open-time check (isWindowedSurfaces) and the resize-time reconcile
// (TerminalManager.reconcileSurfaceWindowsForViewport).
const SURFACE_WINDOW_DESKTOP_MIN_WIDTH_PX = 768;

function isDesktopSurfaceWidth(width) {
  return Number(width) >= SURFACE_WINDOW_DESKTOP_MIN_WIDTH_PX;
}

// Touch tablets keep the phone's bottom chrome (extra keys, action bar)
// while Files/Git float above the terminal. The inset is how much of the
// viewport bottom that chrome covers, so a floating surface can stop above
// it. rects: bounding rects of the bottom bars (hidden ones have height 0).
function computeBottomChromeInset(viewportBottom, rects) {
  const bottom = Number(viewportBottom);
  if (!Number.isFinite(bottom)) return 0;
  let top = bottom;
  for (const rect of Array.isArray(rects) ? rects : []) {
    const height = Number(rect?.height);
    const rectTop = Number(rect?.top);
    if (!(height > 0) || !Number.isFinite(rectTop)) continue;
    top = Math.min(top, rectTop);
  }
  return Math.max(0, Math.round(bottom - top));
}

const SNAP_ZONE_BOUNDS = Object.freeze({
  left: Object.freeze({ x: 0, y: 0, width: 50, height: 100 }),
  right: Object.freeze({ x: 50, y: 0, width: 50, height: 100 }),
  top: Object.freeze({ x: 0, y: 0, width: 100, height: 100 }),
  bottom: Object.freeze({ x: 0, y: 50, width: 100, height: 50 }),
  "top-left": Object.freeze({ x: 0, y: 0, width: 50, height: 50 }),
  "top-right": Object.freeze({ x: 50, y: 0, width: 50, height: 50 }),
  "bottom-left": Object.freeze({ x: 0, y: 50, width: 50, height: 50 }),
  "bottom-right": Object.freeze({ x: 50, y: 50, width: 50, height: 50 }),
});

function normalizeWindowBounds(
  bounds,
  { minWidthPct = 10, minHeightPct = 10 } = {},
) {
  const width = Math.max(minWidthPct, Math.min(100, Number(bounds.width) || 0));
  const height = Math.max(
    minHeightPct,
    Math.min(100, Number(bounds.height) || 0),
  );
  const x = Math.max(0, Math.min(100 - width, Number(bounds.x) || 0));
  const y = Math.max(0, Math.min(100 - height, Number(bounds.y) || 0));
  return { x, y, width, height };
}

function computeSnapZone(
  pointer,
  thresholdPct = SURFACE_WINDOW_SNAP_THRESHOLD_PCT,
) {
  const x = Number(pointer?.x);
  const y = Number(pointer?.y);
  if (!Number.isFinite(x) || !Number.isFinite(y)) return null;

  const nearLeft = x < thresholdPct;
  const nearRight = x > 100 - thresholdPct;
  const nearTop = y < thresholdPct;
  const nearBottom = y > 100 - thresholdPct;

  if (nearTop && nearLeft) return "top-left";
  if (nearTop && nearRight) return "top-right";
  if (nearBottom && nearLeft) return "bottom-left";
  if (nearBottom && nearRight) return "bottom-right";
  if (nearLeft) return "left";
  if (nearRight) return "right";
  if (nearTop) return "top";
  if (nearBottom) return "bottom";
  return null;
}

function boundsForSnapZone(zone) {
  const bounds = SNAP_ZONE_BOUNDS[zone];
  return bounds ? { ...bounds } : null;
}

function isValidBoundsValue(value) {
  return Number.isFinite(Number(value));
}

function serializeWindowLayout(layout) {
  const result = {};
  for (const [id, entry] of Object.entries(layout || {})) {
    if (!entry || typeof entry !== "object") continue;
    result[id] = {
      x: entry.x,
      y: entry.y,
      width: entry.width,
      height: entry.height,
      snapZone: entry.snapZone || null,
    };
  }
  return result;
}

function deserializeWindowLayout(value) {
  let parsed = value;
  if (typeof value === "string") {
    try {
      parsed = JSON.parse(value);
    } catch {
      return {};
    }
  }
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return {};
  }
  const layout = {};
  for (const [id, entry] of Object.entries(parsed)) {
    if (!entry || typeof entry !== "object" || Array.isArray(entry)) continue;
    if (
      !isValidBoundsValue(entry.x) ||
      !isValidBoundsValue(entry.y) ||
      !isValidBoundsValue(entry.width) ||
      !isValidBoundsValue(entry.height)
    ) {
      continue;
    }
    layout[id] = {
      x: Number(entry.x),
      y: Number(entry.y),
      width: Number(entry.width),
      height: Number(entry.height),
      snapZone: SNAP_ZONE_BOUNDS[entry.snapZone] ? entry.snapZone : null,
    };
  }
  return layout;
}

// --- Sessions bottom dock (VS Code panel semantics) ------------------------

const DOCK_DEFAULT_HEIGHT_PCT = 35;
const DOCK_MIN_HEIGHT_PCT = 15;
const DOCK_MAX_HEIGHT_PCT = 75;

function clampDockHeight(pct) {
  const value = Number(pct);
  if (!Number.isFinite(value)) return DOCK_DEFAULT_HEIGHT_PCT;
  return Math.max(DOCK_MIN_HEIGHT_PCT, Math.min(DOCK_MAX_HEIGHT_PCT, value));
}

function dockStateFromSettings(value) {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { enabled: false, heightPct: DOCK_DEFAULT_HEIGHT_PCT };
  }
  return {
    enabled: Boolean(value.enabled),
    heightPct: clampDockHeight(value.heightPct),
  };
}

// What the main area shows while the terminals are docked to the bottom and
// no window covers it (it used to be ~545 px of empty black): the surfaces
// that open there, plus the way back. keysFor(id) may supply a key hint.
function planDockPlaceholder({ keysFor = () => "" } = {}) {
  const actions = [
    { id: "files", label: "Files", icon: "folder-open" },
    { id: "git", label: "Git", icon: "git-branch" },
    { id: "tasks", label: "Tasks", icon: "list-todo" },
    { id: "palette", label: "Command palette", icon: "search" },
    { id: "undock", label: "Undock terminals", icon: "panel-bottom-close" },
  ];
  return {
    title: "Terminals are docked below",
    hint: "Files, Git, Tasks and the editor open here as windows.",
    actions: actions.map((action) => ({
      ...action,
      keys: String((typeof keysFor === "function" && keysFor(action.id)) || ""),
    })),
  };
}

// --- Setup, Sessions and Monitor as desktop windows ------------------------

// Setup and Sessions used to be overlay panels with a backdrop on every
// layout. On desktop they now open as windows like Files/Git/Tasks/Editor
// (owner decision 2026-10-13); phones keep the sheets. Default geometry is in
// layer percentages: Sessions is a narrow list near the left (the Files
// window defaults to the right edge), Setup a wide report in the middle.
// The Monitor's charts want the same room on every screen, so its default is
// given in pixels (sizePx, see overlayWindowBounds); its bounds stand in where
// the layer has no size to measure.
const OVERLAY_SURFACE_WINDOWS = Object.freeze({
  sessions: Object.freeze({
    title: "Sessions",
    icon: "❐",
    bounds: Object.freeze({ x: 3, y: 4, width: 34, height: 44 }),
    minWidthPx: 380,
    minHeightPx: 260,
  }),
  setup: Object.freeze({
    title: "Setup",
    icon: "⚑",
    bounds: Object.freeze({ x: 22, y: 5, width: 54, height: 88 }),
    minWidthPx: 520,
    minHeightPx: 320,
  }),
  monitor: Object.freeze({
    title: "Monitor",
    icon: "∿",
    // Wide enough for a detail beside the tab's content at once (BESIDE_FROM_PX in
    // host-monitor-view.js).
    sizePx: Object.freeze({ width: 1240, height: 780 }),
    bounds: Object.freeze({ x: 16, y: 8, width: 68, height: 82 }),
    minWidthPx: 420,
    minHeightPx: 360,
  }),
});

// The most of the layer a window with a size in pixels takes by default.
const OVERLAY_WINDOW_MAX_PCT = 96;

// Where a window of OVERLAY_SURFACE_WINDOWS opens for the first time, in layer
// percentages. layer: the windowing layer's width and height in pixels.
function overlayWindowBounds(config, layer) {
  const { sizePx, bounds } = config;
  if (!sizePx || !(layer?.width > 0) || !(layer?.height > 0)) {
    return { ...bounds };
  }
  const share = (px, of) => Math.min(OVERLAY_WINDOW_MAX_PCT, (px / of) * 100);
  const width = share(sizePx.width, layer.width);
  const height = share(sizePx.height, layer.height);
  return { x: (100 - width) / 2, y: (100 - height) / 2, width, height };
}

// What opening a surface dismisses. "tools" is the More sheet, which always
// closes. Windows coexist on desktop; the phone sheets keep their historical
// exclusions (Sessions closes Tasks + Setup, Setup and Tasks close each other);
// the Monitor's sheet and those three close each other.
const SHEET_EXCLUSIONS = Object.freeze({
  sessions: Object.freeze(["tasks", "setup", "monitor"]),
  setup: Object.freeze(["tasks", "monitor"]),
  tasks: Object.freeze(["setup", "monitor"]),
  monitor: Object.freeze(["tasks", "setup", "sessions"]),
});

function planSurfaceOpenCloses(id, { windowed = false } = {}) {
  if (windowed) return ["tools"];
  return ["tools", ...(SHEET_EXCLUSIONS[id] || [])];
}

// A toolbar toggle for a surface: closed → open; open and on top → close;
// open but buried under other windows → bring it to the front first. Sheets
// have no z-order (frontmost undefined), so an open sheet just closes.
// Where focus goes once the Sessions window's list has rendered. open()
// parks focus on the harmless Refresh button while the list loads (Enter
// right after opening must never create a terminal); after the first render
// focus moves to the first row (its Focus/Attach/Restore action), or to New
// session when there are no sessions — but only if the user has not moved
// focus meanwhile. "Safe" rows are Focus/Attach/Restore; an "Open here" row
// creates a terminal, so with only those focus stays on Refresh, as it does
// after a failed load.
function planSessionsWindowFocus({
  listState,
  focusUnchanged,
  hasSafeRow = true,
} = {}) {
  if (!focusUnchanged) return null;
  if (listState === "rows") return hasSafeRow ? "row" : null;
  if (listState === "empty") return "new";
  return null;
}

function planSurfaceToggle({ open = false, frontmost } = {}) {
  if (!open) return "open";
  if (frontmost === false) return "front";
  return "close";
}

// ---------------------------------------------------------------------------
// DOM classes (browser only)
// ---------------------------------------------------------------------------

class SurfaceWindow {
  constructor({
    id,
    title,
    icon = "",
    contentEl,
    manager,
    bounds,
    minWidthPx = SURFACE_WINDOW_DEFAULT_MIN_WIDTH_PX,
    minHeightPx = SURFACE_WINDOW_DEFAULT_MIN_HEIGHT_PX,
    onClose = null,
    onEscape = null,
  }) {
    this.id = id;
    this.manager = manager;
    this.minWidthPx = minWidthPx;
    this.minHeightPx = minHeightPx;
    this.onClose = onClose;
    // Optional: Escape anywhere in the window (titlebar included) runs this.
    // Opt-in so the existing Files/Git/Tasks/Editor windows keep their keys.
    this.onEscape = onEscape;
    this.bounds = { x: 20, y: 10, width: 60, height: 75, ...bounds };
    this.snapZone = this.bounds.snapZone || null;
    this.restoreBounds = null;
    this.isOpen = false;

    this.dragState = null;
    this.resizeState = null;

    this.element = document.createElement("section");
    this.element.className = "surface-window hidden";
    this.element.dataset.windowId = id;
    this.element.setAttribute("role", "dialog");
    this.element.setAttribute("aria-label", title);

    this.titlebarEl = document.createElement("header");
    this.titlebarEl.className = "surface-window-titlebar";
    // Static template; icon and title are injected via textContent below.
    this.titlebarEl.innerHTML = `
      <span class="surface-window-icon"></span>
      <span class="surface-window-title"></span>
      <span class="surface-window-actions">
        <button class="surface-window-btn surface-window-maximize" title="Maximize / restore">⛶</button>
        <button class="surface-window-btn surface-window-close" title="Close">×</button>
      </span>
    `;
    this.titlebarEl.querySelector(".surface-window-icon").textContent = icon;
    this.titlebarEl.querySelector(".surface-window-title").textContent = title;

    this.bodyEl = document.createElement("div");
    this.bodyEl.className = "surface-window-body";
    if (contentEl) this.bodyEl.appendChild(contentEl);

    this.element.appendChild(this.titlebarEl);
    this.element.appendChild(this.bodyEl);
    this.createResizeHandles();
    this.bindEvents();
  }

  setTitle(title) {
    const el = this.titlebarEl.querySelector(".surface-window-title");
    if (el) el.textContent = title;
  }

  createResizeHandles() {
    const edges = [
      "top",
      "right",
      "bottom",
      "left",
      "top-left",
      "top-right",
      "bottom-left",
      "bottom-right",
    ];
    for (const edge of edges) {
      const handle = document.createElement("div");
      handle.className = `surface-window-resize surface-window-resize-${edge}`;
      handle.dataset.edge = edge;
      this.element.appendChild(handle);
    }
  }

  bindEvents() {
    this.element.addEventListener("pointerdown", () => {
      this.manager?.bringToFront(this.id);
    });
    this.element.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (typeof this.onEscape !== "function") return;
      e.preventDefault();
      e.stopPropagation();
      this.onEscape();
    });

    this.titlebarEl.addEventListener("pointerdown", (e) => {
      if (e.target.closest(".surface-window-btn")) return;
      e.preventDefault();
      this.startDrag(e);
    });
    this.titlebarEl.addEventListener("dblclick", (e) => {
      if (e.target.closest(".surface-window-btn")) return;
      this.toggleMaximize();
    });

    this.titlebarEl
      .querySelector(".surface-window-maximize")
      .addEventListener("click", () => this.toggleMaximize());
    this.titlebarEl
      .querySelector(".surface-window-close")
      .addEventListener("click", () => {
        if (typeof this.onClose === "function") this.onClose();
        else this.manager?.close(this.id);
      });

    for (const handle of this.element.querySelectorAll(
      ".surface-window-resize",
    )) {
      handle.addEventListener("pointerdown", (e) => {
        e.preventDefault();
        e.stopPropagation();
        this.manager?.bringToFront(this.id);
        this.startResize(e, handle.dataset.edge);
      });
    }
  }

  containerRect() {
    return this.manager.container.getBoundingClientRect();
  }

  pointerPct(e) {
    const rect = this.containerRect();
    return {
      x: ((e.clientX - rect.left) / Math.max(rect.width, 1)) * 100,
      y: ((e.clientY - rect.top) / Math.max(rect.height, 1)) * 100,
    };
  }

  minPctConstraints() {
    const rect = this.containerRect();
    return {
      minWidthPct: Math.min(
        100,
        (this.minWidthPx / Math.max(rect.width, 1)) * 100,
      ),
      minHeightPct: Math.min(
        100,
        (this.minHeightPx / Math.max(rect.height, 1)) * 100,
      ),
    };
  }

  startDrag(e) {
    // Dragging a snapped/maximized window releases it at its remembered size,
    // centered under the cursor (Windows/VS Code behavior).
    if (this.snapZone && this.restoreBounds) {
      const pointer = this.pointerPct(e);
      const width = this.restoreBounds.width;
      const height = this.restoreBounds.height;
      this.bounds = normalizeWindowBounds(
        { x: pointer.x - width / 2, y: pointer.y - 2, width, height },
        this.minPctConstraints(),
      );
      this.snapZone = null;
      this.applyBounds();
    }
    this.dragState = {
      startBounds: { ...this.bounds },
      startPointer: { x: e.clientX, y: e.clientY },
      activeZone: null,
    };
    this.element.classList.add("dragging");
    this.onDragMove = (ev) => this.handleDragMove(ev);
    this.onDragEnd = (ev) => this.endDrag(ev);
    document.addEventListener("pointermove", this.onDragMove);
    document.addEventListener("pointerup", this.onDragEnd, { once: true });
  }

  handleDragMove(e) {
    if (!this.dragState) return;
    const rect = this.containerRect();
    const deltaX =
      ((e.clientX - this.dragState.startPointer.x) / Math.max(rect.width, 1)) *
      100;
    const deltaY =
      ((e.clientY - this.dragState.startPointer.y) / Math.max(rect.height, 1)) *
      100;
    this.bounds = normalizeWindowBounds(
      {
        ...this.dragState.startBounds,
        x: this.dragState.startBounds.x + deltaX,
        y: this.dragState.startBounds.y + deltaY,
      },
      this.minPctConstraints(),
    );
    this.applyBounds();

    const candidate = computeSnapZone(this.pointerPct(e));
    const behavior = this.manager?.getSnapBehavior?.() || "grid";
    const zone = this.manager?.allowsSnapZone?.(behavior, candidate)
      ? candidate
      : null;
    if (zone !== this.dragState.activeZone) {
      this.dragState.activeZone = zone;
      this.manager?.showSnapPreview(zone);
    }
  }

  endDrag(e) {
    document.removeEventListener("pointermove", this.onDragMove);
    this.element.classList.remove("dragging");
    const zone = this.dragState?.activeZone;
    this.dragState = null;
    this.manager?.showSnapPreview(null);
    if (
      zone &&
      this.manager?.allowsSnapZone?.(this.manager.getSnapBehavior(), zone)
    ) {
      this.applySnapZone(zone);
    }
    this.manager?.persistLayout();
  }

  applySnapZone(zone) {
    const bounds = boundsForSnapZone(zone);
    if (!bounds) return;
    if (!this.snapZone) this.restoreBounds = { ...this.bounds };
    this.snapZone = zone;
    this.bounds = bounds;
    this.applyBounds();
  }

  toggleMaximize() {
    if (this.snapZone === "top") {
      // restore
      this.bounds = this.restoreBounds
        ? normalizeWindowBounds(this.restoreBounds, this.minPctConstraints())
        : { x: 20, y: 10, width: 60, height: 75 };
      this.snapZone = null;
    } else {
      this.applySnapZone("top");
    }
    this.applyBounds();
    this.manager?.persistLayout();
  }

  startResize(e, edge) {
    this.resizeState = {
      edge,
      startBounds: { ...this.bounds },
      startPointer: { x: e.clientX, y: e.clientY },
    };
    this.snapZone = null;
    this.element.classList.add("resizing");
    this.onResizeMove = (ev) => this.handleResizeMove(ev);
    this.onResizeEnd = () => this.endResize();
    document.addEventListener("pointermove", this.onResizeMove);
    document.addEventListener("pointerup", this.onResizeEnd, { once: true });
  }

  handleResizeMove(e) {
    if (!this.resizeState) return;
    const rect = this.containerRect();
    const { edge, startBounds, startPointer } = this.resizeState;
    const deltaX =
      ((e.clientX - startPointer.x) / Math.max(rect.width, 1)) * 100;
    const deltaY =
      ((e.clientY - startPointer.y) / Math.max(rect.height, 1)) * 100;
    const { minWidthPct, minHeightPct } = this.minPctConstraints();
    const next = { ...startBounds };

    if (edge.includes("right")) {
      next.width = Math.max(minWidthPct, startBounds.width + deltaX);
    }
    if (edge.includes("left")) {
      const width = Math.max(minWidthPct, startBounds.width - deltaX);
      next.x = startBounds.x + startBounds.width - width;
      next.width = width;
    }
    if (edge.includes("bottom")) {
      next.height = Math.max(minHeightPct, startBounds.height + deltaY);
    }
    if (edge.includes("top")) {
      const height = Math.max(minHeightPct, startBounds.height - deltaY);
      next.y = startBounds.y + startBounds.height - height;
      next.height = height;
    }

    this.bounds = normalizeWindowBounds(next, { minWidthPct, minHeightPct });
    this.applyBounds();
  }

  endResize() {
    document.removeEventListener("pointermove", this.onResizeMove);
    this.element.classList.remove("resizing");
    this.resizeState = null;
    this.manager?.persistLayout();
  }

  applyBounds() {
    this.element.style.left = `${this.bounds.x}%`;
    this.element.style.top = `${this.bounds.y}%`;
    this.element.style.width = `${this.bounds.width}%`;
    this.element.style.height = `${this.bounds.height}%`;
  }

  open() {
    this.isOpen = true;
    this.element.classList.remove("hidden");
    this.applyBounds();
  }

  close() {
    this.isOpen = false;
    this.element.classList.add("hidden");
  }
}

function normalizeSnapBehavior(value) {
  return ["off", "edges", "grid"].includes(value) ? value : "grid";
}

class SurfaceWindowManager {
  constructor({ container, settingsStore = null, baseZIndex = 640 }) {
    this.container = container;
    this.settingsStore = settingsStore;
    this.baseZIndex = baseZIndex;
    this.windows = new Map();
    this.zOrder = [];

    this.snapPreviewEl = document.createElement("div");
    this.snapPreviewEl.className = "surface-window-snap-preview hidden";
    this.container.appendChild(this.snapPreviewEl);

    const stored = this.settingsStore?.get(
      SURFACE_WINDOW_LAYOUT_SETTINGS_KEY,
      null,
    );
    this.savedLayout = deserializeWindowLayout(stored);
  }

  getSnapBehavior() {
    const value = this.settingsStore?.get("windows.snapBehavior", "grid");
    return normalizeSnapBehavior(value);
  }

  allowsSnapZone(behavior, zone) {
    if (!zone || behavior === "off") return false;
    return (
      behavior === "grid" || ["left", "right", "top", "bottom"].includes(zone)
    );
  }

  register({
    id,
    title,
    icon,
    contentEl,
    bounds,
    minWidthPx,
    minHeightPx,
    onClose,
    onEscape,
  }) {
    if (this.windows.has(id)) return this.windows.get(id);
    const saved = this.savedLayout[id];
    const win = new SurfaceWindow({
      id,
      title,
      icon,
      contentEl,
      manager: this,
      bounds: saved || bounds,
      minWidthPx,
      minHeightPx,
      onClose,
      onEscape,
    });
    if (saved?.snapZone) {
      win.snapZone = saved.snapZone;
      win.restoreBounds = bounds ? { ...bounds } : null;
    }
    this.windows.set(id, win);
    this.container.appendChild(win.element);
    return win;
  }

  get(id) {
    return this.windows.get(id) || null;
  }

  isOpen(id) {
    return Boolean(this.windows.get(id)?.isOpen);
  }

  open(id) {
    const win = this.windows.get(id);
    if (!win) return;
    win.open();
    this.bringToFront(id);
  }

  close(id) {
    const win = this.windows.get(id);
    if (!win) return;
    win.close();
  }

  toggle(id) {
    if (this.isOpen(id)) this.close(id);
    else this.open(id);
  }

  // Whether `id` is the top-most OPEN window (closed windows keep their
  // z-order slot, so they must not count).
  isFrontmost(id) {
    for (let i = this.zOrder.length - 1; i >= 0; i -= 1) {
      if (this.isOpen(this.zOrder[i])) return this.zOrder[i] === id;
    }
    return false;
  }

  bringToFront(id) {
    if (!this.windows.has(id)) return;
    this.zOrder = this.zOrder.filter((entry) => entry !== id);
    this.zOrder.push(id);
    this.zOrder.forEach((windowId, index) => {
      const win = this.windows.get(windowId);
      if (win) win.element.style.zIndex = String(this.baseZIndex + index);
      if (win) win.element.classList.toggle("active", windowId === id);
    });
  }

  showSnapPreview(zone) {
    const bounds = zone ? boundsForSnapZone(zone) : null;
    if (!bounds) {
      this.snapPreviewEl.classList.add("hidden");
      return;
    }
    this.snapPreviewEl.style.left = `${bounds.x}%`;
    this.snapPreviewEl.style.top = `${bounds.y}%`;
    this.snapPreviewEl.style.width = `${bounds.width}%`;
    this.snapPreviewEl.style.height = `${bounds.height}%`;
    this.snapPreviewEl.classList.remove("hidden");
  }

  persistLayout() {
    if (!this.settingsStore) return;
    const layout = {};
    for (const [id, win] of this.windows) {
      layout[id] = { ...win.bounds, snapZone: win.snapZone };
    }
    this.savedLayout = { ...this.savedLayout, ...layout };
    this.settingsStore.set(
      SURFACE_WINDOW_LAYOUT_SETTINGS_KEY,
      serializeWindowLayout(this.savedLayout),
    );
  }
}

const SurfaceWindows = {
  normalizeSnapBehavior,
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
  SURFACE_WINDOW_LAYOUT_SETTINGS_KEY,
  SURFACE_WINDOW_SNAP_THRESHOLD_PCT,
  SURFACE_WINDOW_DESKTOP_MIN_WIDTH_PX,
};

if (typeof document !== "undefined") {
  SurfaceWindows.SurfaceWindow = SurfaceWindow;
  SurfaceWindows.SurfaceWindowManager = SurfaceWindowManager;
}

if (typeof window !== "undefined") {
  window.SurfaceWindows = SurfaceWindows;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SurfaceWindows;
}
