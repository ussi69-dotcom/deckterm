// VS Code Tasks sidebar view (IDE shell, phase 5 — slice 6).
//
// Re-skins the existing task panel into a sidebar view mounted in the IDE
// activity-bar registry (Explorer 1st, Source Control 2nd, Tasks 3rd):
//   - a compact "new task" affordance + refresh on top
//   - the tasks rendered as a list OR a kanban board (reusing the persisted
//     tasks.view mode + task-board.js's groupTasksForBoard columns)
//   - a per-task selection + an inline detail/actions strip for the selected
//     task (start / run-checks / judge), reusing the live task operations
//
// It does NOT own task logic. All fetches + mutations reuse the live
// TerminalManager task operations (refreshTasks / handleTaskAction /
// createTaskFromForm / selectTask + the shared this.taskState model). The view
// only re-skins presentation into the sidebar; it never adds backend endpoints.
//
// ViewHost contract (mirrors git-scm-view.js): mount(container) builds the Tasks
// skeleton into the container + subscribes to live task updates; unmount()
// removes it AND tears down the poll subscription (the task model lives in the
// TerminalManager's taskState, so a re-mount restores from state); resize() is a
// no-op (no measured editors live here).
//
// The pure helpers (board grouping wrapper + a render signature) are DOM-free +
// unit-tested in bun.

// ── task-board.js bridge (browser globals OR CommonJS under bun) ─────────────

// Resolve the shared HTML escaper (browser global OR CommonJS under bun). This
// is the single security primitive for escaping user-controlled text into
// innerHTML — including ATTRIBUTE contexts (it escapes " and ' too). Falls back
// to an inline copy of the same algorithm if the module can't be resolved, so
// the view never silently degrades to an unsafe escape.
function resolveEscapeHtml() {
  if (typeof window !== "undefined" && window.HtmlEscape?.escapeHtml) {
    return window.HtmlEscape.escapeHtml;
  }
  if (typeof require !== "undefined") {
    try {
      return require("./html-escape").escapeHtml;
    } catch {
      // fall through to the inline copy
    }
  }
  return (text) =>
    String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
}

// The page's one flag for a person whose account is turned off
// (web/access-denied.js); false where the module cannot be resolved.
function isAccountOff() {
  if (typeof window !== "undefined" && window.AccessDenied) {
    return Boolean(window.AccessDenied.callerAccountOff?.());
  }
  if (typeof require !== "undefined") {
    try {
      return Boolean(require("./access-denied").callerAccountOff());
    } catch {
      // fall through
    }
  }
  return false;
}

function getBoard() {
  if (typeof groupTasksForBoard === "function") {
    return { groupTasksForBoard };
  }
  if (typeof window !== "undefined" && window.TaskBoard?.groupTasksForBoard) {
    return { groupTasksForBoard: window.TaskBoard.groupTasksForBoard };
  }
  if (typeof require !== "undefined") {
    try {
      return require("./task-board");
    } catch {
      return null;
    }
  }
  return null;
}

// task-board.js also owns the shared empty state + list/board toggle content.
// Falls back to inline copies so the view never breaks on a stale cached
// task-board.js (it is a separate static file).
function getTaskBoardHelpers() {
  const mod =
    (typeof window !== "undefined" && window.TaskBoard) ||
    (typeof require !== "undefined"
      ? (() => {
          try {
            return require("./task-board");
          } catch {
            return null;
          }
        })()
      : null);
  return {
    taskEmptyState:
      mod?.taskEmptyState ||
      (() => ({
        icon: "list-checks",
        title: "No tasks yet",
        hint: "",
        action: { id: "new", label: "New task" },
      })),
    taskViewToggleContent:
      mod?.taskViewToggleContent ||
      (({ mode, hasBoardTab } = {}) =>
        hasBoardTab || mode !== "board"
          ? { icon: "layout-grid", label: "Board", title: "Switch view" }
          : { icon: "list", label: "List", title: "Switch view" }),
  };
}

// Swap freshly inserted <i data-lucide> placeholders under `root` for SVGs
// (no-op under bun). Uniquely named: every web module is a classic script, so
// a shared top-level name would resolve to whichever script loaded last.
function renderTasksViewIcons(root) {
  if (!root || typeof window === "undefined" || !window.lucide?.createIcons) {
    return;
  }
  try {
    window.lucide.createIcons({ root });
  } catch {
    // cosmetic
  }
}

// ── Pure helpers (DOM-free, unit-tested) ─────────────────────────────────────

// Group tasks into the kanban board columns, dropping empty columns so the
// sidebar stays compact. Reuses task-board.js's groupTasksForBoard (the single
// source of column truth); pure over a task list. Returns [] when the board
// module isn't resolvable (defensive — the DOM render then shows the flat list).
function tasksBoardColumns(tasks, board) {
  const b = board || getBoard();
  if (!b || typeof b.groupTasksForBoard !== "function") return [];
  return b.groupTasksForBoard(tasks).filter((c) => c.tasks.length > 0);
}

// Total number of tasks (across the model). Pure.
function tasksTotalCount(tasks) {
  return Array.isArray(tasks) ? tasks.length : 0;
}

// Bun tests have no window; the browser loads task-signals.js first.
function resolveTaskSignals() {
  if (typeof window !== "undefined" && window.TaskSignals) {
    return window.TaskSignals;
  }
  return require("./task-signals");
}

// The set of task statuses that are safe to use verbatim as the trailing token
// of a `ide-tasks-badge-<token>` CSS class. Mirrors task-board.js's column
// status truth (draft/ready/paused/worker-running/checks-running/judge-running/
// needs-judge/needs-user/complete/failed). Anything else (a space, odd chars, a
// future/unknown status) maps to "unknown" so a raw user-controlled status can
// never inject a surprising class token — even though esc() also quote-escapes,
// the class token gets an explicit allow-list, not just escaping.
const TASKS_BADGE_STATUS_TOKENS = new Set([
  "draft",
  "ready",
  "paused",
  "worker-running",
  "checks-running",
  "judge-running",
  "needs-judge",
  "needs-user",
  "complete",
  "failed",
]);

// Map a task status to a safe CSS class token via the allow-list above. Pure.
function tasksBadgeStatusClass(status) {
  return TASKS_BADGE_STATUS_TOKENS.has(status) ? status : "unknown";
}

// Which layout a Tasks view instance renders. Pure decision seam:
//   - the "board" variant (the editor-area Task Board tab) ALWAYS renders the
//     board — a full-width kanban is the tab's whole point.
//   - the sidebar variant renders the compact LIST whenever the manager can
//     open a board tab (`hasBoardTab`) — the sidebar stays the quick-selection
//     list and the board lives in the editor area (backlog 2026-07-05).
//   - legacy fallback (no board tab available): the shared persisted mode.
function tasksViewRenderMode({ variant, hasBoardTab, sharedMode } = {}) {
  if (variant === "board") return "board";
  if (hasBoardTab) return "list";
  return sharedMode === "board" ? "board" : "list";
}

// A cheap content signature over EVERYTHING the Tasks view paints, so identical
// re-renders (e.g. a self-induced poll that returns the same tasks) can be
// skipped — mirrors git-scm-view's renderSignature dedupe. Spans each task's
// id+status+title+workingDirectory+projectRoot+workerProvider+checks (every
// rendered field), the selected id, the view mode (list|board), and the
// loading/status flags. Returns null when the input is too sparse to fingerprint
// (then render() never dedupes). Pure.
function tasksRenderSignature({ tasks, selectedId, viewMode, status } = {}) {
  try {
    const list = Array.isArray(tasks) ? tasks : [];
    // Project EVERY field the list/board/detail render paths paint, not just
    // id/status/title — otherwise a change to e.g. workingDirectory, projectRoot,
    // workerProvider, or a check's label/command (all rendered) with an unchanged
    // id/status/title would dedupe to the same signature → stale sidebar.
    return JSON.stringify({
      tasks: list.map((t) => ({
        id: t.id,
        status: t.status || "",
        title: t.title || "",
        workingDirectory: t.workingDirectory || "",
        projectRoot: t.projectRoot || "",
        workerProvider: t.workerProvider || "",
        checks: Array.isArray(t.checks)
          ? t.checks.map((c) => `${c.label || ""}:${c.command || ""}`)
          : [],
      })),
      selected: selectedId || "",
      view: viewMode === "board" ? "board" : "list",
      status: status || "",
    });
  } catch {
    return null;
  }
}

// Display labels for a task message's `from` field (S8: task detail message
// timeline). Unknown/missing values fall back to the raw string so a future
// `from` enum value still renders something sane instead of "undefined".
const TASK_MESSAGE_FROM_LABELS = {
  user: "You",
  judge: "Judge",
  system: "System",
};

// Display labels for a task message's `delivery` field. Unknown/missing
// values fall back to "Pending" (mirrors the backend's default state for a
// message that hasn't been delivered yet).
const TASK_MESSAGE_DELIVERY_LABELS = {
  pending: "Pending",
  delivered: "Delivered",
  failed: "Failed",
};

// Map a raw task-message record to plain display strings for the timeline row
// (fromLabel/bodyText/deliveryLabel/deliveryTitle). Pure + DOM-free: callers
// paint these via textContent/title, never innerHTML — this helper never
// produces markup, only text. `deliveryTitle` carries the failure reason (for
// a `title` attribute tooltip) and is "" for any non-failed delivery. Pure.
function formatTaskMessageRow(msg) {
  const m = msg && typeof msg === "object" ? msg : {};
  const from = typeof m.from === "string" ? m.from : "";
  const fromLabel = TASK_MESSAGE_FROM_LABELS[from] || from;
  const bodyText = typeof m.body === "string" ? m.body : "";
  const deliveryKey = TASK_MESSAGE_DELIVERY_LABELS[m.delivery]
    ? m.delivery
    : "pending";
  const deliveryLabel = TASK_MESSAGE_DELIVERY_LABELS[deliveryKey];
  const deliveryTitle =
    deliveryKey === "failed" && m.failureReason ? String(m.failureReason) : "";
  return { fromLabel, bodyText, deliveryLabel, deliveryTitle };
}

// A cheap content signature over a task's message list, so the detail panel
// can skip re-rendering the messages section when a refresh returns the same
// data (mirrors tasksRenderSignature above). Spans id+delivery+body length per
// message — a body EDIT would be unusual (messages are append-only) but a
// length change still catches it; content itself is deliberately left out to
// keep the signature cheap. Returns null on non-array input so a caller can
// tell "nothing to compare" apart from a real signature. Pure.
function taskMessagesSignature(messages) {
  if (!Array.isArray(messages)) return null;
  try {
    return JSON.stringify(
      messages.map((m) => ({
        id: m?.id ?? null,
        delivery: m?.delivery ?? "",
        len: typeof m?.body === "string" ? m.body.length : 0,
      })),
    );
  } catch {
    return null;
  }
}

// ── DOM controller (browser-only) ────────────────────────────────────────────

// Options:
//   document        the DOM document (defaults to global document)
//   getTaskManager  () => the live TerminalManager (owns taskState + ops)
//   pollIntervalMs  live-refresh poll cadence while mounted (default 15000)
//   variant         "sidebar" (default) — the IDE activity-bar view;
//                   "board" — the full-width editor-area Task Board tab
class TasksViewController {
  constructor(options = {}) {
    this.doc =
      options.document || (typeof document !== "undefined" ? document : null);
    this.variant = options.variant === "board" ? "board" : "sidebar";
    this.getTaskManagerFn =
      typeof options.getTaskManager === "function"
        ? options.getTaskManager
        : () =>
            options.taskManager ||
            (typeof window !== "undefined" ? window.terminalManager : null);
    this.pollIntervalMs =
      typeof options.pollIntervalMs === "number" && options.pollIntervalMs > 0
        ? options.pollIntervalMs
        : 15000;

    this.root = null; // the mounted skeleton element
    this.container = null; // the host slot
    this._renderSig = null;
    // Live-update subscription to tear down on unmount (a poll interval here).
    this._unsubscribe = null;
  }

  get taskManager() {
    return this.getTaskManagerFn();
  }

  // The shared task model lives on the TerminalManager (poll-on-open). The view
  // reads it; it never owns a separate copy.
  get taskState() {
    return this.taskManager?.taskState || { items: [], selectedId: null };
  }

  // ── ViewHost lifecycle ──────────────────────────────────────────────────────

  // Build the Tasks skeleton into the container + wire events. Template-owning:
  // mount generates the markup, unmount removes it. Subscribes to live updates
  // (a poll) so an external task transition refreshes us, and refreshes once now.
  mount(container) {
    if (!container || !this.doc) return;
    if (this.root) this.unmount();
    this.container = container;
    const root = this.doc.createElement("div");
    root.className =
      this.variant === "board"
        ? "ide-tasks-view ide-tasks-board-view"
        : "ide-tasks-view";
    root.innerHTML = this.skeletonHtml();
    container.appendChild(root);
    renderTasksViewIcons(root);
    this.root = root;
    this._renderSig = null;
    this.bindEvents();

    // Subscribe to live updates: poll the task model on a cadence while mounted.
    // render() dedupes by a content signature, so an unchanged poll is a no-op
    // rebuild while a genuine transition rebuilds us. Torn down in unmount().
    if (typeof setInterval === "function") {
      const timer = setInterval(() => void this.pollTick(), this.pollIntervalMs);
      this._unsubscribe = () => {
        if (typeof clearInterval === "function") clearInterval(timer);
      };
    }

    // Render whatever the manager already has, then refresh from the server.
    this.render();
    void this.refresh();
  }

  // Detach listeners + tear down the poll + remove the skeleton. The task model
  // persists on the TerminalManager, so a later mount() restores from state.
  unmount() {
    if (this._unsubscribe) {
      try {
        this._unsubscribe();
      } catch {
        // best-effort
      }
      this._unsubscribe = null;
    }
    if (this.root && this.root.parentElement) {
      this.root.parentElement.removeChild(this.root);
    }
    this.root = null;
    this.container = null;
    this._renderSig = null;
  }

  dispose() {
    this.unmount();
  }

  // No measured editors live in the Tasks view, so resize is a no-op — kept for
  // the ViewHost contract.
  resize() {}

  // ── Data ────────────────────────────────────────────────────────────────────

  // Re-fetch tasks through the TerminalManager's existing operation (it updates
  // the shared taskState + the global signal badge), then re-render. Failures are
  // surfaced by the manager; never throw into the view.
  async refresh() {
    const tm = this.taskManager;
    if (!tm || typeof tm.refreshTasks !== "function") return;
    try {
      await tm.refreshTasks();
    } catch {
      // refresh failures are surfaced via the manager's status; never throw.
    }
    this.render();
  }

  // One tick of the live-update poll. Asks the server nothing while the page
  // is hidden or this view is not on screen (unmounted, IDE mode left, or the
  // Task Board tab behind another editor tab): Tasks polls only while it is
  // open (Tasks freeze, audit 2026-12-11, R13). Nothing either once the
  // person's account is turned off.
  async pollTick() {
    if (isAccountOff()) return;
    if (this.doc?.visibilityState === "hidden") return;
    const root = this.root;
    if (!root) return;
    if (
      typeof root.getClientRects === "function" &&
      root.getClientRects().length === 0
    ) {
      return;
    }
    await this.refresh();
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  skeletonHtml() {
    // The board-tab variant IS the board — no list/board affordance there.
    const viewBtn =
      this.variant === "board"
        ? ""
        : '<button type="button" class="ide-tasks-action" data-action="view" title="Toggle list / board"></button>';
    return `
      <div class="ide-tasks-actions">
        <button type="button" class="ide-tasks-action" data-action="new" title="New task"><i data-lucide="plus"></i><span>Task</span></button>
        <span class="ide-tasks-actions-spacer"></span>
        ${viewBtn}
        <button type="button" class="ide-tasks-action" data-action="refresh" title="Refresh" aria-label="Refresh"><i data-lucide="refresh-cw"></i></button>
      </div>
      <div class="ide-tasks-status"></div>
      <div class="ide-tasks-list"></div>
      <div class="ide-tasks-detail"></div>
    `;
  }

  q(sel) {
    return this.root ? this.root.querySelector(sel) : null;
  }

  // Delegate to the shared HTML escaper (escapes & < > " ' — safe for the
  // attribute interpolation sites below: data-task-id, title=, class tokens).
  esc(text) {
    return resolveEscapeHtml()(text);
  }

  // Can the manager open the full-width Task Board editor tab right now?
  // (IDE mode with live editor tabs.) Decides both the sidebar layout (list
  // only) and what the "Board" button does.
  hasBoardTab() {
    const tm = this.taskManager;
    return typeof tm?.openTaskBoardTab === "function" && tm.canOpenTaskBoardTab
      ? Boolean(tm.canOpenTaskBoardTab())
      : false;
  }

  viewMode() {
    const tm = this.taskManager;
    const sharedMode =
      tm && typeof tm.getTaskViewMode === "function"
        ? tm.getTaskViewMode()
        : "list";
    return tasksViewRenderMode({
      variant: this.variant,
      hasBoardTab: this.hasBoardTab(),
      sharedMode,
    });
  }

  render() {
    if (!this.root) return;
    const state = this.taskState;
    const tasks = Array.isArray(state.items) ? state.items : [];
    const selectedId = state.selectedId || null;
    const viewMode = this.viewMode();
    const status = this._statusText || "";

    // Dedupe: skip the DOM rebuild when nothing the Tasks view shows changed —
    // mirrors git-scm-view's signature guard. A poll that returns identical tasks
    // is a no-op rebuild; a genuine transition (different signature) rebuilds.
    const sig = tasksRenderSignature({ tasks, selectedId, viewMode, status });
    if (sig !== null && sig === this._renderSig) return;
    this._renderSig = sig;

    // Reflect the view button: with a board tab available it OPENS the
    // full-width board in the editor area; legacy fallback toggles in place.
    const viewBtn = this.q('[data-action="view"]');
    if (viewBtn) {
      const content = getTaskBoardHelpers().taskViewToggleContent({
        mode: viewMode,
        hasBoardTab: this.hasBoardTab(),
      });
      viewBtn.title = content.title;
      if (viewBtn.dataset.label !== content.label) {
        viewBtn.dataset.label = content.label;
        viewBtn.innerHTML = `<i data-lucide="${this.esc(content.icon)}"></i><span>${this.esc(content.label)}</span>`;
        renderTasksViewIcons(viewBtn);
      }
    }

    const statusEl = this.q(".ide-tasks-status");
    if (statusEl) statusEl.textContent = status;

    this.renderList(tasks, selectedId, viewMode);
    this.renderDetail(tasks.find((t) => t.id === selectedId) || null);
  }

  renderList(tasks, selectedId, viewMode) {
    const list = this.q(".ide-tasks-list");
    if (!list) return;
    if (tasks.length === 0) {
      list.classList.remove("board");
      list.innerHTML = this.emptyStateHtml();
      renderTasksViewIcons(list);
      return;
    }
    if (viewMode === "board") {
      list.classList.add("board");
      list.innerHTML = this.boardHtml(tasks, selectedId);
      return;
    }
    list.classList.remove("board");
    list.innerHTML = tasks
      .map((task) => this.taskRowHtml(task, selectedId))
      .join("");
  }

  emptyStateHtml() {
    const state = getTaskBoardHelpers().taskEmptyState({
      surface: this.variant,
    });
    const action = state.action
      ? `<button type="button" class="ide-tasks-empty-action" data-action="${this.esc(state.action.id)}"><i data-lucide="plus"></i><span>${this.esc(state.action.label)}</span></button>`
      : "";
    return `
      <div class="ide-tasks-empty">
        <i class="ide-tasks-empty-icon" data-lucide="${this.esc(state.icon)}"></i>
        <p class="ide-tasks-empty-title">${this.esc(state.title)}</p>
        ${state.hint ? `<p class="ide-tasks-empty-hint">${this.esc(state.hint)}</p>` : ""}
        ${action}
      </div>`;
  }

  taskRowHtml(task, selectedId) {
    const active = task.id === selectedId ? " active" : "";
    const title = task.title || "Untitled task";
    const statusText = task.status || "ready";
    const meta = task.workingDirectory || task.projectRoot || "";
    return `
      <button type="button" class="ide-tasks-item${active}" data-task-id="${this.esc(task.id)}">
        <span class="ide-tasks-item-header">
          <span class="ide-tasks-item-title" title="${this.esc(title)}">${this.esc(title)}</span>
          <span class="ide-tasks-badge ide-tasks-badge-${tasksBadgeStatusClass(statusText)}">${this.esc(statusText)}</span>
        </span>
        <span class="ide-tasks-item-meta" title="${this.esc(meta)}">${this.esc(meta)}</span>
      </button>`;
  }

  boardHtml(tasks, selectedId) {
    const columns = tasksBoardColumns(tasks);
    if (columns.length === 0)
      return tasks.map((t) => this.taskRowHtml(t, selectedId)).join("");
    return columns
      .map((column) => {
        const cards = column.tasks
          .map((task) => {
            const active = task.id === selectedId ? " active" : "";
            const title = task.title || "Untitled task";
            const meta = `${task.status || ""} · ${task.workerProvider || ""}`;
            return `
              <button type="button" class="ide-tasks-item ide-tasks-card${active}" data-task-id="${this.esc(task.id)}">
                <span class="ide-tasks-item-title" title="${this.esc(title)}">${this.esc(title)}</span>
                <span class="ide-tasks-item-meta">${this.esc(meta)}</span>
              </button>`;
          })
          .join("");
        return `
          <div class="ide-tasks-column">
            <div class="ide-tasks-column-label">${this.esc(column.label)} (${column.tasks.length})</div>
            ${cards}
          </div>`;
      })
      .join("");
  }

  renderDetail(task) {
    const detail = this.q(".ide-tasks-detail");
    if (!detail) return;
    if (!task) {
      detail.innerHTML = "";
      return;
    }
    const title = task.title || "Untitled task";
    const statusText = task.status || "ready";
    const meta = task.workingDirectory || task.projectRoot || "";
    const checks = (task.checks || [])
      .map((c) => `<li>${this.esc(c.label)}: ${this.esc(c.command)}</li>`)
      .join("");
    // A phase that is already running disables its own trigger (and Start
    // while ANY phase runs) so the primary button reflects reality instead
    // of offering a second worker for a running task.
    const availability = resolveTaskSignals().taskActionAvailability(statusText);
    const startDisabled = !availability.start;
    const checksDisabled = !availability.checks;
    const judgeDisabled = !availability.judge;
    detail.innerHTML = `
      <div class="ide-tasks-detail-header">
        <span class="ide-tasks-detail-title" title="${this.esc(title)}">${this.esc(title)}</span>
        <span class="ide-tasks-badge ide-tasks-badge-${tasksBadgeStatusClass(statusText)}">${this.esc(statusText)}</span>
      </div>
      <div class="ide-tasks-detail-meta" title="${this.esc(meta)}">${this.esc(meta)}</div>
      <ul class="ide-tasks-checks">${checks || "<li>No checks</li>"}</ul>
      <div class="ide-tasks-detail-actions">
        <button type="button" class="ide-tasks-detail-action primary" data-task-action="start"${startDisabled ? " disabled" : ""}>Start Worker</button>
        <button type="button" class="ide-tasks-detail-action" data-task-action="checks"${checksDisabled ? " disabled" : ""}>Run Checks</button>
        <button type="button" class="ide-tasks-detail-action" data-task-action="judge"${judgeDisabled ? " disabled" : ""}>Run Judge</button>
      </div>`;
  }

  // ── Events ───────────────────────────────────────────────────────────────────

  bindEvents() {
    if (!this.root) return;

    // Action row (delegated).
    const actions = this.q(".ide-tasks-actions");
    if (actions) {
      actions.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-action]");
        if (!btn) return;
        this.onAction(btn.dataset.action);
      });
    }

    // List (delegated): task selection.
    const list = this.q(".ide-tasks-list");
    if (list) {
      list.addEventListener("click", (e) => {
        // The empty state's primary action (New task).
        const actionBtn = e.target.closest("[data-action]");
        if (actionBtn) {
          this.onAction(actionBtn.dataset.action);
          return;
        }
        const item = e.target.closest("[data-task-id]");
        if (!item) return;
        const tm = this.taskManager;
        if (tm && typeof tm.selectTask === "function") {
          tm.selectTask(item.dataset.taskId);
        }
        this.render();
      });
    }

    // Detail (delegated): task actions (start / checks / judge).
    const detail = this.q(".ide-tasks-detail");
    if (detail) {
      detail.addEventListener("click", (e) => {
        const btn = e.target.closest("[data-task-action]");
        if (!btn) return;
        const tm = this.taskManager;
        if (tm && typeof tm.handleTaskAction === "function") {
          void tm
            .handleTaskAction(btn.dataset.taskAction)
            .then(() => this.render());
        }
      });
    }
  }

  onAction(action) {
    const tm = this.taskManager;
    if (!tm) return;
    switch (action) {
      case "refresh":
        void this.refresh();
        break;
      case "view":
        // IDE with editor tabs live: the sidebar stays a list; "Board" opens
        // the full-width Task Board tab. Legacy fallback: in-place toggle.
        if (this.hasBoardTab()) {
          tm.openTaskBoardTab();
        } else if (typeof tm.toggleTaskViewMode === "function") {
          tm.toggleTaskViewMode();
          this.render();
        }
        break;
      case "new":
        // Reuse the existing full task-creation form (the floating task panel),
        // focusing the title — task creation stays the panel's job; the sidebar
        // view re-skins the list/board + actions, not the create form.
        if (typeof tm.openTaskPanel === "function") {
          void tm.openTaskPanel({ focusTitle: true });
        }
        break;
    }
  }
}

// ── Exports (triple pattern) ─────────────────────────────────────────────────

const TasksViewModule = {
  tasksBoardColumns,
  tasksTotalCount,
  tasksBadgeStatusClass,
  tasksViewRenderMode,
  tasksRenderSignature,
  formatTaskMessageRow,
  taskMessagesSignature,
  TasksViewController,
  renderTasksViewIcons,
};

if (typeof window !== "undefined") {
  window.TasksView = TasksViewModule;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TasksViewModule;
}

if (typeof exports !== "undefined") {
  exports.tasksBoardColumns = tasksBoardColumns;
  exports.tasksTotalCount = tasksTotalCount;
  exports.tasksBadgeStatusClass = tasksBadgeStatusClass;
  exports.tasksViewRenderMode = tasksViewRenderMode;
  exports.tasksRenderSignature = tasksRenderSignature;
  exports.formatTaskMessageRow = formatTaskMessageRow;
  exports.taskMessagesSignature = taskMessagesSignature;
  exports.TasksViewController = TasksViewController;
  exports.renderTasksViewIcons = renderTasksViewIcons;
}
