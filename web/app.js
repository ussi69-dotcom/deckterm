// DeckTerm - Floating Tiling Window Manager
// Version 2.0 - Complete rewrite with smart tiling, groups, and mobile support

// =============================================================================
// DEBUG PANEL (temporary - remove after fixing)
// =============================================================================
(function () {
  const APP_VERSION = "20260119a";
  const DEBUG_MODE = location.search.includes("debug=1");
  if (!DEBUG_MODE) return;

  const originalLog = console.log;
  console.log = function (...args) {
    originalLog.apply(console, args);
    const msg = args
      .map((a) => (typeof a === "object" ? JSON.stringify(a) : String(a)))
      .join(" ");
    if (msg.includes("[ExtraKeys]") || msg.includes("[Debug]")) {
      const panel = document.getElementById("debug-panel");
      const log = document.getElementById("debug-log");
      if (panel && log) {
        panel.classList.add("visible");
        const line = document.createElement("div");
        line.textContent = new Date().toLocaleTimeString() + " " + msg;
        log.appendChild(line);
        log.scrollTop = log.scrollHeight;
        // Keep only last 20 lines
        while (log.children.length > 20) log.removeChild(log.firstChild);
      }
    }
  };

  // Track where keyboard input goes
  document.addEventListener(
    "input",
    (e) => {
      console.log(
        "[Debug] INPUT event on:",
        e.target.tagName,
        e.target.className,
        "value:",
        e.data,
      );
    },
    true,
  );

  document.addEventListener(
    "keydown",
    (e) => {
      if (e.key.length === 1 || e.key === "Enter") {
        console.log(
          "[Debug] KEYDOWN:",
          e.key,
          "target:",
          e.target.tagName,
          e.target.className,
        );
      }
    },
    true,
  );

  console.log("[Debug] App version:", APP_VERSION);
})();

// =============================================================================
// CONSTANTS
// =============================================================================

const KEY_SEQUENCES = {
  ESC: "\x1b",
  TAB: "\t",
  UP: "\x1b[A",
  DOWN: "\x1b[B",
  LEFT: "\x1b[D",
  RIGHT: "\x1b[C",
  HOME: "\x1b[H",
  END: "\x1b[F",
  PGUP: "\x1b[5~",
  PGDN: "\x1b[6~",
  INS: "\x1b[2~",
  DEL: "\x1b[3~",
  F1: "\x1bOP",
  F2: "\x1bOQ",
  F3: "\x1bOR",
  F4: "\x1bOS",
  F5: "\x1b[15~",
  F6: "\x1b[17~",
  F7: "\x1b[18~",
  F8: "\x1b[19~",
  F9: "\x1b[20~",
  F10: "\x1b[21~",
  F11: "\x1b[23~",
  F12: "\x1b[24~",
  // Agent quick-reply chips (quick-replies.js) send through the same table.
  ENTER: "\r",
  SHIFT_TAB: "\x1b[Z",
  CTRL_C: "\x03",
};

const TERMINAL_FONT_FAMILY =
  '"JetBrains Mono", "Symbols Nerd Font", "Cascadia Code", "Fira Code", Menlo, Monaco, "Courier New", monospace';
const TERMINAL_LINE_HEIGHT = 1.2;
// Scrollback-search match highlighting (GitHub-dark yellows; the overview
// ruler colors are required fields of the SearchAddon decorations API).
// Colours live in web/search-overlay.js; this fallback only covers a stale
// cached copy of that file.
const TERMINAL_SEARCH_DECORATIONS = window.SearchOverlay
  ?.SEARCH_DECORATIONS || {
  matchBackground: "#3d3214",
  matchOverviewRuler: "#9e6a03",
  activeMatchBackground: "#b35c00",
  activeMatchColorOverviewRuler: "#ffd33d",
};
const TERMINAL_PADDING_X = 16;
const TERMINAL_PADDING_Y = 16;
const FONT_METRIC_WAIT_MS = 350;
const DESKTOP_MAX_TERMINAL_COLS = 240;
const DESKTOP_MAX_TERMINAL_ROWS = 60;
const DIRECTORY_DRAFT_LOCK_MS = 800;
// Quick-open (Ctrl+P) file-tree cache TTL — the git branch cache never
// expires (branch switches invalidate it explicitly), but the tree fetch
// walks the live filesystem, so it is re-fetched after this window.
const COMMAND_PALETTE_TREE_TTL_MS = 30000;
// SurfaceWindow id for the IDE Explorer pop-out (slice 3). Distinct from the
// terminal-mode "files" window so their persisted geometries don't collide.
const IDE_EXPLORER_WINDOW_ID = "ide-explorer";
const APP_DEFAULT_TERMINAL_COLS =
  window.TerminalSizing?.DEFAULT_TERMINAL_COLS || 120;
const APP_DEFAULT_TERMINAL_ROWS =
  window.TerminalSizing?.DEFAULT_TERMINAL_ROWS || 30;

const TILE_CONFIG = {
  MIN_WIDTH: 250,
  MIN_HEIGHT: 180,
  RESIZE_HANDLE: 8,
  SNAP_THRESHOLD: 12,
  GAP: 4,
  ANIMATION_MS: 200,
};

// Picked by a running group index, so the list keeps its seven slots and
// every group keeps its colour; the third slot held amber (amber means only
// "needs you") and now holds violet, a colour no other group slot uses.
const GROUP_COLORS = [
  "#58a6ff",
  "#3fb950",
  "#39c5cf",
  "#bc8cff",
  "#f778ba",
  "#79c0ff",
  "#7ee787",
];

const DEBUG = location.search.includes("debug=1");
const dbg = (...args) => {
  if (DEBUG) console.log("[deckterm]", ...args);
};

// WebGL2 capability probe for the `terminal.renderer` "auto" setting — cached
// after the first call so it only runs once per page load, not once per
// terminal. A throwaway canvas never gets attached to the DOM.
let _cachedWebgl2ProbeResult = null;
function probeWebgl2Support() {
  if (_cachedWebgl2ProbeResult !== null) return _cachedWebgl2ProbeResult;
  try {
    const canvas = document.createElement("canvas");
    _cachedWebgl2ProbeResult = Boolean(canvas.getContext("webgl2"));
  } catch {
    _cachedWebgl2ProbeResult = false;
  }
  return _cachedWebgl2ProbeResult;
}
const TerminalColors =
  window.TerminalColors ||
  (() => {
    const SIGNAL_PRIORITIES = {
      agent: 1,
      running: 2,
      ports: 3,
      worktree: 4,
    };
    // The same ten slots as web/terminal-colors.js: the slots that held
    // amber and orange hold violet and light blue, so other folders keep
    // their colour.
    const palette = [
      "#58a6ff",
      "#3fb950",
      "#a371f7",
      "#bc8cff",
      "#f778ba",
      "#79c0ff",
      "#7ee787",
      "#79c0ff",
      "#ff7b72",
      "#a371f7",
    ];

    const hashCwdToColor = (cwd) => {
      const input = cwd || "terminal";
      let hash = 2166136261;
      for (let i = 0; i < input.length; i++) {
        hash ^= input.charCodeAt(i);
        hash = Math.imul(hash, 16777619);
      }
      const index = (hash >>> 0) % palette.length;
      return palette[index];
    };

    const blendWorkspaceColors = (colors, maxColors = 3) => {
      const unique = [];
      const seen = new Set();
      for (const color of colors) {
        if (!color || seen.has(color)) continue;
        seen.add(color);
        unique.push(color);
        if (unique.length >= maxColors) break;
      }
      return unique.length > 0 ? unique : [palette[0]];
    };

    const hexToRgba = (hex, alpha = 1) => {
      const raw = (hex || "#58a6ff").replace("#", "");
      if (raw.length !== 6) return `rgba(88, 166, 255, ${alpha})`;
      const r = parseInt(raw.slice(0, 2), 16);
      const g = parseInt(raw.slice(2, 4), 16);
      const b = parseInt(raw.slice(4, 6), 16);
      return `rgba(${r}, ${g}, ${b}, ${alpha})`;
    };

    const normalizePorts = (ports) => {
      if (!Array.isArray(ports)) return [];
      return [
        ...new Set(
          ports
            .map((port) => Number(port))
            .filter((port) => Number.isInteger(port) && port > 0),
        ),
      ].sort((left, right) => left - right);
    };

    const formatAgentLabel = (agentName, agentState) => {
      if (!agentName || !agentState) return null;
      const normalizedAgent =
        String(agentName).trim().toLowerCase() === "claude"
          ? "Claude"
          : String(agentName).trim().toLowerCase() === "codex"
            ? "Codex"
            : null;
      if (!normalizedAgent) return null;
      return normalizedAgent;
    };

    const getWorkspaceSignalDescriptors = ({
      running = false,
      busy = false,
      agentName = null,
      agentState = null,
      ports = [],
      isWorktree = false,
    } = {}) => {
      const isRunning = Boolean(running || busy);
      const descriptors = [];
      const agentLabel = formatAgentLabel(agentName, agentState);
      if (agentLabel) {
        const normalizedAgentState = String(agentState).trim().toLowerCase();
        descriptors.push({
          key:
            normalizedAgentState === "responding"
              ? "agent-responding"
              : "agent",
          label: agentLabel,
          priority: SIGNAL_PRIORITIES.agent,
        });
      }
      if (isRunning) {
        descriptors.push({
          key: "running",
          label: "Running",
          priority: SIGNAL_PRIORITIES.running,
        });
      }

      const normalizedPorts = normalizePorts(ports);
      if (normalizedPorts.length > 0) {
        descriptors.push({
          key: `ports:${normalizedPorts.join(",")}`,
          label: `Ports ${normalizedPorts.join(", ")}`,
          priority: SIGNAL_PRIORITIES.ports,
        });
      }

      if (isWorktree) {
        descriptors.push({
          key: "worktree",
          label: "Worktree",
          priority: SIGNAL_PRIORITIES.worktree,
        });
      }

      return descriptors;
    };

    const getPrimaryWorkspaceSignal = ({
      running = false,
      busy = false,
      agentName = null,
      agentState = null,
      ports = [],
      isWorktree = false,
      cwd,
    } = {}) => ({
      color: hashCwdToColor(cwd),
      primarySignal:
        getWorkspaceSignalDescriptors({
          running,
          busy,
          agentName,
          agentState,
          ports,
          isWorktree,
        })[0] || null,
    });

    return {
      hashCwdToColor,
      blendWorkspaceColors,
      hexToRgba,
      normalizePorts,
      getWorkspaceSignalDescriptors,
      getPrimaryWorkspaceSignal,
    };
  })();

if (!window.TerminalColors) {
  window.TerminalColors = TerminalColors;
}

// Input types that belong to an IME composition (see the touch fallback).
const COMPOSITION_INPUT_TYPES = new Set([
  "insertCompositionText",
  "deleteCompositionText",
  "insertFromComposition",
]);

const inputFallbackHelpers =
  window.InputFallback ||
  (() => {
    const shouldUseMobileInputFallback = ({
      isMobile = false,
      hasTouch = false,
      isVirtualKeyboardOpen = false,
    } = {}) => Boolean((isMobile && hasTouch) || isVirtualKeyboardOpen);

    return { shouldUseMobileInputFallback };
  })();

const normalizeWorkspacePorts = (ports) => {
  if (typeof TerminalColors.normalizePorts === "function") {
    return TerminalColors.normalizePorts(ports);
  }
  if (!Array.isArray(ports)) return [];
  return [
    ...new Set(
      ports
        .map((port) => Number(port))
        .filter((port) => Number.isInteger(port) && port > 0),
    ),
  ].sort((left, right) => left - right);
};

// Agent attention (OSC notifications): the words of the attention pill on a
// Sessions row and of the attention line in a tab's tooltip, and the window
// inside which an agent's own "done" notification is folded into DeckTerm's
// completion alert for the same moment. The three kinds that are session
// states use the state's one word (design section 3.1, the same as the
// Agents panel; look polish A); "info" is not a state.
const ATTENTION_KIND_LABELS = Object.freeze({
  "needs-input": "Needs you",
  done: "Done",
  error: "Error",
  info: "Notification",
});
const ATTENTION_ALERT_DEDUPE_MS = 8000;

// One-line "what it does / when it helps" text per action, shared with the
// tooltips, Help modal and command palette (web/feature-guide.js).
const describeFeature = (actionId) =>
  window.FeatureGuide?.describeAction?.(actionId) || "";

const ACTION_BUTTON_CONFIG = Object.freeze({
  agents: Object.freeze({
    label: "Agents",
    icon: "bot",
    action: "agents",
    desktopId: "desktop-agents-btn",
    toolsId: "tools-sheet-agents",
    desktopTone: "secondary",
    description: describeFeature("agents"),
  }),
  files: Object.freeze({
    label: "Files",
    icon: "folder-open",
    action: "file-manager",
    desktopId: "desktop-files-btn",
    mobileId: "mobile-files-btn",
    toolsId: "tools-sheet-files",
    desktopTone: "primary",
    description: describeFeature("files"),
  }),
  git: Object.freeze({
    label: "Git",
    icon: "git-branch",
    action: "git",
    desktopId: "desktop-git-btn",
    mobileId: "mobile-git-btn",
    toolsId: "tools-sheet-git",
    desktopTone: "primary",
    description: describeFeature("git"),
  }),
  palette: Object.freeze({
    label: "Palette",
    icon: "search",
    action: "palette",
    desktopId: "command-palette-trigger",
    toolsId: "tools-sheet-palette",
    desktopTone: "secondary",
    description: describeFeature("palette"),
  }),
  tasks: Object.freeze({
    label: "Tasks",
    icon: "list-checks",
    action: "tasks",
    toolsId: "tools-sheet-tasks",
    desktopTone: "secondary",
    description: describeFeature("tasks"),
  }),
  // Shown only where the host monitor answers this person (isActionOffered).
  monitor: Object.freeze({
    label: "Monitor",
    icon: "activity",
    action: "monitor",
    toolsId: "tools-sheet-monitor",
    desktopTone: "secondary",
    description: describeFeature("monitor"),
  }),
  setup: Object.freeze({
    label: "Setup",
    icon: "shield-check",
    action: "setup",
    toolsId: "tools-sheet-setup",
    desktopTone: "secondary",
    description: describeFeature("setup"),
  }),
  settings: Object.freeze({
    label: "Settings",
    icon: "settings",
    action: "settings",
    toolsId: "tools-sheet-settings",
    desktopTone: "secondary",
    description: describeFeature("settings"),
  }),
  clipboard: Object.freeze({
    label: "Clipboard",
    icon: "clipboard",
    action: "clipboard",
    toolsId: "tools-sheet-clipboard",
    desktopTone: "secondary",
    description: describeFeature("clipboard"),
  }),
  // A still, selectable text copy of the terminal (web/select-text-sheet.js):
  // a phone cannot select in the canvas the terminal is drawn on. Always in
  // the tools sheet (FIXED_TOOLS_SHEET_ACTION_IDS), never pinned.
  "select-text": Object.freeze({
    label: "Select text",
    icon: "text-cursor-input",
    action: "select-text",
    toolsId: "tools-sheet-select-text",
    desktopTone: "secondary",
    description: describeFeature("select-text"),
  }),
  "toggle-extra-keys": Object.freeze({
    label: "Extra Keys",
    icon: "keyboard",
    action: "toggle-extra-keys",
    toolsId: "tools-sheet-extra-keys",
    desktopTone: "secondary",
    description: describeFeature("toggle-extra-keys"),
  }),
  "wrap-lines": Object.freeze({
    label: "Wrap",
    icon: "wrap-text",
    action: "wrap-lines",
    toolsId: "tools-sheet-wrap",
    desktopTone: "secondary",
    description: describeFeature("wrap-lines"),
  }),
  "dock-sessions": Object.freeze({
    label: "Dock",
    icon: "panel-bottom",
    action: "dock-sessions",
    toolsId: "tools-sheet-dock-sessions",
    desktopTone: "secondary",
    description: describeFeature("dock-sessions"),
  }),
  fullscreen: Object.freeze({
    label: "Fullscreen",
    icon: "maximize-2",
    action: "fullscreen",
    toolsId: "tools-sheet-fullscreen",
    desktopTone: "secondary",
    description: describeFeature("fullscreen"),
  }),
  help: Object.freeze({
    label: "Help",
    icon: "help-circle",
    action: "help",
    toolsId: "tools-sheet-help",
    desktopTone: "secondary",
    description: describeFeature("help"),
  }),
  "linked-view": Object.freeze({
    label: "Linked View",
    icon: "copy-plus",
    action: "linked-view",
    toolsId: "tools-sheet-linked-view",
    desktopTone: "secondary",
    description: describeFeature("linked-view"),
  }),
  "font-size": Object.freeze({
    label: "Font size",
    icon: "type",
    action: "font-size",
    kind: "stepper",
    description: describeFeature("font-size"),
  }),
  paste: Object.freeze({
    label: "Paste",
    icon: "clipboard-paste",
    action: "paste",
    mobileId: "mobile-paste-btn",
    toolsId: "tools-sheet-paste",
    desktopTone: "secondary",
    description: describeFeature("paste"),
  }),
  compose: Object.freeze({
    label: "Compose",
    icon: "message-square-text",
    action: "compose",
    mobileId: "mobile-compose-btn",
    toolsId: "tools-sheet-compose",
    desktopTone: "secondary",
    description: describeFeature("compose"),
  }),
  copy: Object.freeze({
    label: "Copy",
    icon: "copy",
    action: "copy",
    toolsId: "tools-sheet-copy",
    desktopTone: "secondary",
    description: describeFeature("copy"),
  }),
  // Company sign-in only (getToolsSheetActionIds adds it when the server
  // reports it); never pinnable.
  "sign-out": Object.freeze({
    label: "Sign out",
    icon: "log-out",
    action: "sign-out",
    toolsId: "tools-sheet-sign-out",
    desktopTone: "secondary",
    description: describeFeature("sign-out"),
  }),
  more: Object.freeze({
    label: "More",
    icon: "ellipsis",
    action: "toggle-tools-sheet",
    desktopId: "desktop-more-btn",
    mobileId: "mobile-more-btn",
    desktopTone: "secondary",
    description: describeFeature("more"),
  }),
});

const FIXED_TOOLS_SHEET_ACTION_IDS = Object.freeze(["copy", "select-text"]);

// =============================================================================
// RECONNECTING WEBSOCKET
// =============================================================================

class ReconnectingWebSocket {
  constructor(url, terminalId, callbacks) {
    this.url = url;
    this.terminalId = terminalId;
    this.callbacks = callbacks;
    this.ws = null;
    this.retryCount = 0;
    this.maxRetries = 10;
    this.baseDelay = 1000;
    this.maxDelay = 30000;
    this.reconnectTimer = null;
    this.heartbeatInterval = null;
    this.heartbeatTimeout = null;
    this.heartbeatSocket = null;
    this.intentionallyClosed = false;
    this.reconnectGeneration = 0;
    this.openedOnce = false;
    this.awaitingReconnectReady = false;
    // Set when the server closed the socket with 1012 ("server restarting",
    // its graceful stop): when that happened and how many quick tries since.
    this.restartSince = null;
    this.restartTries = 0;
    // Input typed while the transport is connecting/reconnecting is held here
    // (bounded: 8 KB / 15 s) and flushed in order once the connection is
    // ready, instead of being silently dropped. Never replayed after an
    // intentional close or after the terminal ended.
    this.inputQueue = window.InputQueue ? new window.InputQueue() : null;
    this.inputQueueTimer = null;
    // Touch-layout pages open the socket with `scroll=1` and then receive
    // {type:"scroll-position"} frames: whether the tmux pane is scrolled back
    // (copy-mode) and where. Desktop pages never opt in and keep this null.
    this.scrollState =
      ReconnectingWebSocket.wantsScrollPosition(url) && window.ScrollIndicator
        ? window.ScrollIndicator.createScrollPositionState()
        : null;
    // M8b: at most one "why was it refused?" question per failed series
    // (reconnect-classify.js); an open connection or Retry starts a new one.
    this.refusalCheck =
      window.ReconnectClassify?.createRefusalCheckGate?.() || null;
    this.refusal = null;
    // The session runs, but the server cannot open it right now: the page
    // waits for it (reconnect-classify.js, planWaitingTry). `waiting` is what
    // the last failed try found, `waitingSince` when the wait began.
    this.waiting = false;
    this.waitingSince = null;
    // The server's last answer said that it is bringing the session back.
    this.restoring = false;
    this.connect();
  }

  static wantsScrollPosition(url) {
    return /[?&]scroll=1(?:&|$)/.test(String(url || ""));
  }

  connect() {
    if (this.intentionallyClosed) return;
    // The person's account is turned off: the server refuses every socket.
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.stopForAccountOff();
      return;
    }
    const isReconnectTransport = this.openedOnce || this.retryCount > 0;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.stopHeartbeat();
    // The wait's next try is under way: its countdown is over.
    if (this.waiting) this.callbacks.onStatusChange("waiting", { delay: 0 });

    const previousSocket = this.ws;
    this.ws = null;

    // Replacing a connecting/open transport must invalidate it before close
    // can synchronously fire. Every callback below is generation-bound, so a
    // late event from this previous socket cannot mutate the new connection.
    if (previousSocket && previousSocket.readyState < WebSocket.CLOSING) {
      try {
        previousSocket.close();
      } catch {}
    }

    const socket = new WebSocket(this.url);
    this.ws = socket;
    // Company sign-in: a connect that never opened is told apart from a
    // dropped connection when the socket closes (classifySocketClose).
    let socketOpened = false;

    socket.onopen = () => {
      if (!this.isCurrentSocket(socket)) return;
      socketOpened = true;
      this.refusalCheck?.reset();
      this.waiting = false;
      this.waitingSince = null;
      this.restartSince = null;
      this.restartTries = 0;
      this.startHeartbeat(socket);
      // A new transport may restart the server's scroll-position sequence.
      this.scrollState?.resetSequence();
      this.openedOnce = true;
      this.awaitingReconnectReady = isReconnectTransport;
      this.callbacks.onTransportOpen?.(isReconnectTransport);
      if (!isReconnectTransport && this.isCurrentSocket(socket)) {
        this.markConnectionReady(false, socket);
      }
      // Deliver input queued while connecting right after open. On a
      // reconnect this lands during the server's replay window, exactly
      // like input typed there always has, and never waits on a `ready`
      // that might not come.
      this.flushQueuedInput(socket);
    };
    socket.onmessage = (e) => {
      if (!this.isCurrentSocket(socket)) return;
      try {
        const data = JSON.parse(e.data);
        if (data.type === "ping") {
          socket.send(JSON.stringify({ type: "pong" }));
          return;
        }
        if (data.type === "pong") {
          this.clearHeartbeatTimeout(socket);
          return;
        }
        if (data.type === "reconnect_lifecycle") {
          // The first browser transport can still be attaching to an already
          // running tmux session. In that case `openedOnce` is false, so the
          // socket cannot infer replay from its transport generation alone.
          // Let the server lifecycle become authoritative before accepting
          // the matching `ready` event below.
          if (data.phase === "replay-start") {
            this.awaitingReconnectReady = true;
          }
          this.callbacks.onLifecycle?.(data);
          if (
            data.phase === "ready" &&
            this.awaitingReconnectReady &&
            this.isCurrentSocket(socket)
          ) {
            this.markConnectionReady(true, socket);
          }
          return;
        }
        if (data.type === "terminal_state") {
          this.callbacks.onTerminalState?.(data);
          return;
        }
        if (data.type === "agents_changed") {
          // Content-free (agents=1 sockets only): an agent's screen-rule
          // status changed, so the page refetches /api/terminals now.
          window.dispatchEvent(new Event("deckterm:agents-changed"));
          return;
        }
        if (data.type === "scroll-position") {
          // Never terminal text. Stale or malformed frames are dropped.
          const state = this.scrollState?.apply(data);
          if (state) this.callbacks.onScrollPosition?.(state);
          return;
        }
        if (data.type === "exit") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.stopHeartbeat(socket);
          this.callbacks.onStatusChange("exited", data.code);
          return;
        }
        if (data.type === "terminal_dead") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.stopHeartbeat(socket);
          this.callbacks.onStatusChange("dead");
          return;
        }
        if (data.type === "terminal_ended") {
          // Someone else ended this session (`by`: an administrator or
          // another person); the server closes the socket right after this.
          window.ToastService?.show?.({
            key: "terminal-ended-by-someone-else",
            kind: "warning",
            title:
              data.by === "administrator"
                ? "An administrator ended this session."
                : "Another person ended this session.",
          });
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.stopHeartbeat(socket);
          this.callbacks.onStatusChange("dead");
          return;
        }
        if (data.type === "idle_timeout") {
          // The server ends a session nothing happened in for a long time;
          // it closes the socket right after this.
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.stopHeartbeat(socket);
          this.callbacks.onStatusChange("dead", { reason: "idle_timeout" });
          return;
        }
        if (data.type === "session_handoff") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.stopHeartbeat(socket);
          this.callbacks.onStatusChange("taken_over", data);
          socket.close();
          return;
        }
      } catch {}
      this.callbacks.onMessage(e.data);
    };
    socket.onclose = (event) => {
      if (socket !== this.ws) return;
      this.awaitingReconnectReady = false;
      this.stopHeartbeat(socket);
      if (this.intentionallyClosed) return;
      // Graceful stop: the server is restarting. Reconnect at once, then
      // quickly while the new server starts (scheduleReconnect), without
      // using up the retry budget meant for real outages.
      if (window.ReconnectClassify?.isServerRestartClose?.(event?.code)) {
        this.restartSince = Date.now();
        this.restartTries = 0;
        this.retryCount = 0;
        this.scheduleReconnect(socket);
        return;
      }
      if (window.ReconnectClassify?.isAccountOffClose?.(event?.code)) {
        void this.askAboutAccount(socket);
        return;
      }
      // Company sign-in (design 5.4): 4401 means the sign-in session ended;
      // a failed connect (1006) asks /api/auth/me once before deciding.
      const decision =
        window.ReconnectClassify?.classifySocketClose?.({
          code: event?.code,
          opened: socketOpened,
          companySignIn: Boolean(this.callbacks.isCompanySignIn?.()),
        }) || "retry";
      if (decision === "signin") {
        this.stopForSignIn();
        return;
      }
      if (decision === "probe") {
        void this.probeSignIn(socket);
        return;
      }
      this.scheduleReconnect(socket);
    };
    socket.onerror = () => {};
  }

  isCurrentSocket(socket) {
    return Boolean(socket && socket === this.ws && !this.intentionallyClosed);
  }

  // The sign-in session ended: no reconnect loop. The terminal keeps running
  // on the server; signing in again re-attaches it.
  stopForSignIn() {
    this.intentionallyClosed = true;
    this.awaitingReconnectReady = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    this.discardQueuedInput({ notify: true });
    this.stopHeartbeat();
    this.callbacks.onStatusChange("signin_required");
  }

  // The person's account is turned off (TerminalManager.showAccountDisabled):
  // no socket and no reconnect on this page any more. A terminal that had
  // ended or stopped before keeps the state it has.
  stopForAccountOff() {
    const stoppedBefore = this.intentionallyClosed;
    this.intentionallyClosed = true;
    this.awaitingReconnectReady = false;
    this.waiting = false;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    // Without the "retype it" notice: the page's one notice says why.
    this.discardQueuedInput();
    this.stopHeartbeat();
    if (this.ws && this.ws.readyState < WebSocket.CLOSING) {
      try {
        this.ws.close();
      } catch {}
    }
    if (!stoppedBefore) this.callbacks.onStatusChange("refused");
  }

  // The server closed the socket because the person's account is turned off.
  // The page reads the status first: an account that is off stops this
  // terminal (stopForAccountOff), any other answer is the normal reconnect,
  // and so is none within the read's time limit (loadSetupStatus).
  async askAboutAccount(socket) {
    await this.callbacks.onAccountOff?.();
    this.scheduleReconnect(socket);
  }

  // One GET /api/auth/me after a failed connect in company sign-in mode: 401
  // stops with "Sign in again", any other outcome is the normal reconnect.
  async probeSignIn(socket) {
    const generation = this.reconnectGeneration;
    let authMeStatus = 0;
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      authMeStatus = res.status;
    } catch {
      authMeStatus = 0;
    }
    if (
      !this.isCurrentSocket(socket) ||
      generation !== this.reconnectGeneration
    )
      return;
    const outcome =
      window.ReconnectClassify?.classifySocketClose?.({
        code: 1006,
        opened: false,
        companySignIn: true,
        authMeStatus,
      }) || "retry";
    if (outcome === "signin") {
      this.stopForSignIn();
      return;
    }
    this.scheduleReconnect(socket);
  }

  // `known`: what the server just answered, when it was asked already.
  scheduleReconnect(socket = this.ws, known = null) {
    if (!this.isCurrentSocket(socket)) return;
    const generation = this.reconnectGeneration;
    const reconnectBehavior = this.callbacks.getReconnectBehavior?.() || "auto";
    if (reconnectBehavior !== "auto") {
      // Prompt and manual are non-blocking. The overlay provides one explicit
      // reconnect action instead of native confirm loops during an outage.
      this.awaitingReconnectReady = false;
      this.callbacks.onStatusChange(
        reconnectBehavior === "prompt"
          ? "reconnect_prompt"
          : "reconnect_manual",
      );
      return;
    }
    // After a "server restarting" close: quick, steady tries for a while,
    // outside the normal backoff and retry budget (reconnect-classify.js).
    const restartDelay =
      this.restartSince === null
        ? null
        : (window.ReconnectClassify?.restartReconnectDelay?.({
            tries: this.restartTries,
            sinceMs: Date.now() - this.restartSince,
          }) ?? null);
    if (restartDelay !== null) {
      this.restartTries++;
      this.callbacks.onStatusChange("reconnecting", {
        attempt: 1,
        maxRetries: this.maxRetries,
        delay: restartDelay,
        restarting: true,
      });
      const tryAgain = () => {
        this.reconnectTimer = setTimeout(() => {
          if (
            this.isCurrentSocket(socket) &&
            generation === this.reconnectGeneration &&
            (this.callbacks.getReconnectBehavior?.() || "auto") === "auto"
          )
            this.connect();
        }, restartDelay);
      };
      if (restartDelay === 0) {
        tryAgain();
        return;
      }
      // A try failed: the new server is not up yet, or it is and cannot open
      // the session now. Then the page waits for the session from here on.
      this.askServerWhy().then((outcome) => {
        if (
          !this.isCurrentSocket(socket) ||
          generation !== this.reconnectGeneration
        )
          return;
        if (outcome !== "waiting") {
          tryAgain();
          return;
        }
        this.restartSince = null;
        this.retryCount = window.ReconnectClassify.retryStartCount({
          waiting: true,
        });
        this.scheduleReconnect(socket, outcome);
      });
      return;
    }
    this.restartSince = null;
    if (this.retryCount >= this.maxRetries) {
      this.awaitingReconnectReady = false;
      this.discardQueuedInput({ notify: true });
      this.callbacks.onStatusChange("failed");
      return;
    }
    const delay = Math.min(
      this.baseDelay * Math.pow(2, this.retryCount),
      this.maxDelay,
    );
    this.retryCount++;

    // From the 3rd failed attempt on, classify whether this is permanent
    // (terminal gone, or access blocked because the server isn't
    // bootstrapped / denies us) versus a transient drop. A failed WS upgrade
    // surfaces only as "Expected 101", so we probe over HTTP instead of
    // looping pointlessly. Re-classifying every later attempt matters: when
    // the outage starts server-side, attempt 3's probe also fails (→ retry),
    // and the server may come back only to report the terminal as ended —
    // without re-checking, the client would churn to 10/10 "Connection lost"
    // instead of switching to the accurate dead/blocked overlay.
    if (this.retryCount >= (window.ReconnectClassify?.ASK_FROM_TRY ?? 3)) {
      // Once the page has waited for this session, every try asks again.
      if (this.waitingSince !== null) this.refusalCheck?.reset();
      const classified = known
        ? Promise.resolve(known)
        : this.classifyReconnect();
      classified.then((outcome) => {
        if (
          !this.isCurrentSocket(socket) ||
          generation !== this.reconnectGeneration
        )
          return;
        this.waiting = outcome === "waiting";
        const currentBehavior =
          this.callbacks.getReconnectBehavior?.() || "auto";
        if (currentBehavior !== "auto") {
          this.callbacks.onStatusChange(
            currentBehavior === "prompt"
              ? "reconnect_prompt"
              : "reconnect_manual",
          );
          return;
        }
        if (outcome === "gone") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.callbacks.onStatusChange("dead");
          return;
        }
        if (outcome === "blocked") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.callbacks.onStatusChange("setup_required");
          return;
        }
        // M8b: the server said why it refuses the upgrade. Sign-in ended
        // (company sign-in, or the sign-in in front of DeckTerm that the
        // catalog's 401 showed) stops with "Your sign-in has ended"; any
        // other refusal stops with its sentence instead of trying again.
        if (outcome === "signin") {
          this.stopForSignIn();
          return;
        }
        if (outcome === "refused") {
          this.intentionallyClosed = true;
          this.awaitingReconnectReady = false;
          this.discardQueuedInput({ notify: true });
          this.callbacks.onStatusChange("refused", this.refusal);
          return;
        }
        let nextDelay = delay;
        if (this.waiting) {
          const plan = window.ReconnectClassify.planWaitingTry({
            waitingSince: this.waitingSince,
            now: Date.now(),
            retryCount: this.retryCount,
            maxRetries: this.maxRetries,
            restoring: this.restoring,
          });
          this.waitingSince = plan.waitingSince;
          this.retryCount = plan.retryCount;
          if (plan.giveUp) {
            this.waiting = false;
            this.awaitingReconnectReady = false;
            this.discardQueuedInput({ notify: true });
            this.callbacks.onStatusChange("failed");
            return;
          }
          nextDelay = plan.delay;
          this.callbacks.onStatusChange("waiting", { delay: nextDelay });
        } else {
          // Genuinely transient — continue reconnecting.
          this.callbacks.onStatusChange("reconnecting", {
            attempt: this.retryCount,
            maxRetries: this.maxRetries,
            delay,
          });
        }
        if (!this.isCurrentSocket(socket)) return;
        this.reconnectTimer = setTimeout(() => {
          if (
            this.isCurrentSocket(socket) &&
            generation === this.reconnectGeneration &&
            (this.callbacks.getReconnectBehavior?.() || "auto") === "auto"
          )
            this.connect();
        }, nextDelay);
      });
      return;
    }

    this.callbacks.onStatusChange("reconnecting", {
      attempt: this.retryCount,
      maxRetries: this.maxRetries,
      delay,
    });
    if (!this.isCurrentSocket(socket)) return;
    this.reconnectTimer = setTimeout(() => {
      if (
        this.isCurrentSocket(socket) &&
        generation === this.reconnectGeneration &&
        (this.callbacks.getReconnectBehavior?.() || "auto") === "auto"
      )
        this.connect();
    }, delay);
  }

  // The upgrade's own checks, answered as JSON (reconnect-classify.js).
  async askServerWhy() {
    const classify = window.ReconnectClassify;
    const answer = await classify.askWhyRefused(fetch, this.url);
    this.refusalCheck?.note?.(answer);
    this.restoring = answer.payload?.restoring === true;
    const outcome = classify.classifyRefusalCheck({
      ...answer,
      companySignIn: Boolean(this.callbacks.isCompanySignIn?.()),
    });
    if (outcome === "refused") this.refusal = answer;
    return outcome;
  }

  async classifyReconnect() {
    // M8b: once per failed series, ask the server why first (the upgrade's
    // own checks, answered as JSON). A clear answer decides; no answer or
    // "it would be accepted now" falls through to the probes below.
    this.refusal = null;
    const classify = window.ReconnectClassify;
    if (classify?.askWhyRefused && this.refusalCheck?.take()) {
      const outcome = await this.askServerWhy();
      if (outcome !== "retry") return outcome;
    }
    let catalogOk = false;
    let catalogStatus = 0;
    let terminalInCatalog = false;
    let terminalEnded = false;
    let terminalDetached = false;
    let bootstrapped = null;
    let signInEnded = false;
    try {
      const res = await fetch(`/api/terminals`);
      catalogOk = res.ok;
      catalogStatus = res.status;
      // A 401 means the sign-in ended when Cloudflare Access wrote it, or
      // when this page's person signed in at the edge (the page's own rule).
      signInEnded =
        res.status === 401 &&
        Boolean(
          window.AccessDenied?.endsSignIn?.({
            kind: window.ApiClient?.answeredByAccess?.(res)
              ? "access"
              : "unauthorized",
            edgeSignIn: Boolean(this.callbacks.isEdgeSignIn?.()),
          }),
        );
      if (res.ok) {
        const terminals = await res.json();
        const entry = terminals.find((t) => t.id === this.terminalId);
        terminalInCatalog = Boolean(entry);
        terminalEnded = Boolean(
          entry && !window.SessionActions.isSessionLive(entry),
        );
        terminalDetached = entry?.status === "detached";
      }
    } catch {
      // Network error — treat as transient, keep retrying.
      return "retry";
    }
    // Only the ambiguous "terminal still listed but socket won't open" case
    // needs the extra probe; resolve it against the bootstrap gate.
    if (catalogOk && terminalInCatalog && !terminalEnded) {
      try {
        const sres = await fetch(`/api/foundation/status`);
        if (sres.ok) {
          const status = await sres.json();
          bootstrapped = status?.bootstrap?.bootstrapped ?? null;
        }
      } catch {
        /* leave bootstrapped null → classified as retry */
      }
    }
    return window.ReconnectClassify.classifyReconnectFailure({
      catalogOk,
      catalogStatus,
      terminalInCatalog,
      terminalEnded,
      terminalDetached,
      checkUnanswered: Boolean(this.refusalCheck?.unanswered?.()),
      bootstrapped,
      signInEnded,
    });
  }

  send(data) {
    if (this.ws?.readyState === WebSocket.OPEN) {
      this.ws.send(data);
      return true;
    }
    return false;
  }

  // True when input would go straight out: socket open, nothing queued.
  isReadyForInput() {
    return (
      this.ws?.readyState === WebSocket.OPEN &&
      !(this.inputQueue && this.inputQueue.length > 0)
    );
  }

  // Send terminal input, queueing it while the transport is not ready. Input
  // already queued keeps its place: new input goes behind it until the flush,
  // so keystrokes never reorder. Returns true when the input was sent or
  // queued, false when it was refused (closed or ended terminal).
  sendInput(data) {
    if (typeof data !== "string" || !data) return false;
    // Sent or queued: the page's session-list refresh follows a submitted
    // line more closely than plain output (web/telemetry-refresh.js).
    this.callbacks.onInput?.(data);
    const queue = this.inputQueue;
    const canSendNow =
      this.ws?.readyState === WebSocket.OPEN &&
      !(queue && queue.length > 0);
    if (canSendNow || !queue) {
      this.leaveScrollbackBeforeInput(this.ws, data);
      return this.send(JSON.stringify({ type: "input", data }));
    }
    if (this.intentionallyClosed) return false;
    const dropped = queue.push(data);
    if (dropped > 0) this.callbacks.onInputDropped?.(dropped);
    this.scheduleQueuedInputExpiry();
    return true;
  }

  flushQueuedInput(socket = this.ws) {
    const queue = this.inputQueue;
    if (!queue || queue.length === 0) return;
    if (
      !this.isCurrentSocket(socket) ||
      socket.readyState !== WebSocket.OPEN
    ) {
      return;
    }
    this.clearQueuedInputExpiry();
    const { items, dropped } = queue.drain();
    if (dropped > 0) this.callbacks.onInputDropped?.(dropped);
    for (const data of items) {
      // Terminal replies queued ahead of the first real keystroke go out
      // as they are; the first keystroke leaves scrollback first.
      this.leaveScrollbackBeforeInput(socket, data);
      socket.send(JSON.stringify({ type: "input", data }));
    }
  }

  // Keys typed into a pane that is scrolled back would be eaten by tmux
  // copy-mode. When the pane is or may be scrolled back (a frame said so, or
  // a touch-scroll / scroll-to went out that no inMode=false frame has
  // answered yet), stop any touch fling and ask the server to return to the
  // latest output first; it writes the input that follows only after that
  // exit finished, so nothing is reordered. One scroll-latest per leave:
  // markLeft() clears the state until the next scroll. Terminal replies
  // (cursor reports, focus reports, ...) are not typing and never leave.
  leaveScrollbackBeforeInput(socket = this.ws, data) {
    const helpers = window.ScrollIndicator;
    if (!this.scrollState || !helpers) return false;
    if (helpers.isTerminalReply(data)) return false;
    // Real typing ends a fling even before it was confirmed by the server.
    this.callbacks.onHaltTouchScroll?.();
    if (!helpers.shouldLeaveScrollbackForInput(this.scrollState, data)) {
      return false;
    }
    if (socket?.readyState !== WebSocket.OPEN) return false;
    socket.send(JSON.stringify({ type: "scroll-latest" }));
    this.callbacks.onScrollPosition?.(this.scrollState.markLeft());
    return true;
  }

  // Touch scroll controls (touch-scroll, scroll-to, scroll-latest). Only
  // sent while the socket is open: a scroll gesture is not worth queueing.
  // A jump (scroll-to, scroll-latest) first stops any touch fling, so a late
  // touch-scroll batch cannot land after it.
  sendScrollControl(message) {
    if (!message || typeof message.type !== "string") return false;
    if (message.type === "scroll-latest") {
      this.callbacks.onHaltTouchScroll?.();
      if (!this.send(JSON.stringify({ type: "scroll-latest" }))) return false;
      if (this.scrollState) {
        this.callbacks.onScrollPosition?.(this.scrollState.markLeft());
      }
      return true;
    }
    if (message.type === "scroll-to") {
      this.callbacks.onHaltTouchScroll?.();
    }
    // scroll-to 0 can only leave scrollback; anything else may enter it.
    this.scrollState?.markScrollIntent({
      mayEnter: !(message.type === "scroll-to" && message.position === 0),
    });
    return this.send(JSON.stringify(message));
  }

  discardQueuedInput({ notify = false } = {}) {
    this.clearQueuedInputExpiry();
    const discarded = this.inputQueue?.clear() || 0;
    if (notify && discarded > 0) this.callbacks.onInputDropped?.(discarded);
    return discarded;
  }

  scheduleQueuedInputExpiry() {
    if (this.inputQueueTimer) return;
    const waitMs = this.inputQueue?.msUntilNextExpiry();
    if (waitMs === null || waitMs === undefined) return;
    this.inputQueueTimer = setTimeout(() => {
      this.inputQueueTimer = null;
      const dropped = this.inputQueue?.prune() || 0;
      if (dropped > 0) this.callbacks.onInputDropped?.(dropped);
      this.scheduleQueuedInputExpiry();
    }, waitMs + 50);
  }

  clearQueuedInputExpiry() {
    clearTimeout(this.inputQueueTimer);
    this.inputQueueTimer = null;
  }

  close() {
    this.intentionallyClosed = true;
    // The user closed this terminal: never replay what was typed into it.
    this.discardQueuedInput();
    this.stopHeartbeat();
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    const socket = this.ws;
    this.ws = null;
    socket?.close();
  }

  retry() {
    this.retryCount =
      window.ReconnectClassify?.retryStartCount?.({ waiting: this.waiting }) ??
      0;
    this.waitingSince = null;
    this.refusalCheck?.reset();
    this.intentionallyClosed = false;
    this.awaitingReconnectReady = false;
    this.connect();
  }

  // "now", "again" or "none": what reconnectNow() does for this socket
  // (reconnect-classify.js, reconnectNowDecision).
  reconnectNowDecision() {
    return (
      window.ReconnectClassify?.reconnectNowDecision?.({
        closedOnPurpose: this.intentionallyClosed,
        behavior: this.callbacks.getReconnectBehavior?.() || "auto",
        socketClosed: !this.ws || this.ws.readyState === WebSocket.CLOSED,
        waitingForTry: this.reconnectTimer !== null,
        retryCount: this.retryCount,
        maxRetries: this.maxRetries,
      }) || "none"
    );
  }

  // Every try of the last series failed ("Connection lost").
  hasGivenUp() {
    return this.reconnectNowDecision() === "again";
  }

  // The browser is online again, or the page is visible again: a socket
  // that waits for its next try tries now, one that has given up starts a
  // new series. A socket closed on purpose stays closed.
  reconnectNow() {
    const decision = this.reconnectNowDecision();
    if (decision === "now") this.connect();
    else if (decision === "again") this.retry();
    return decision;
  }

  applyReconnectBehavior(behavior) {
    this.reconnectGeneration += 1;
    clearTimeout(this.reconnectTimer);
    this.reconnectTimer = null;
    if (this.intentionallyClosed) return;
    const disconnected = !this.ws || this.ws.readyState === WebSocket.CLOSED;
    if (behavior !== "auto") {
      if (disconnected) {
        this.callbacks.onStatusChange(
          behavior === "prompt" ? "reconnect_prompt" : "reconnect_manual",
        );
      }
      return;
    }
    // Re-enabling auto reconnect must resume a connection paused in prompt or
    // manual mode. Connecting/open sockets continue undisturbed.
    if (disconnected) this.retry();
  }

  markConnectionReady(resumed, socket = this.ws) {
    if (!this.isCurrentSocket(socket)) return;
    this.retryCount = 0;
    this.awaitingReconnectReady = false;
    this.callbacks.onStatusChange(
      "connected",
      resumed ? { resumed: true } : {},
    );
  }

  startHeartbeat(socket = this.ws) {
    if (!this.isCurrentSocket(socket)) return;
    this.stopHeartbeat();
    this.heartbeatSocket = socket;
    this.heartbeatInterval = setInterval(() => {
      if (
        !this.isCurrentSocket(socket) ||
        socket !== this.heartbeatSocket ||
        socket.readyState !== WebSocket.OPEN
      ) {
        return;
      }
      socket.send(JSON.stringify({ type: "ping" }));
      this.clearHeartbeatTimeout(socket);
      this.heartbeatTimeout = setTimeout(() => {
        if (
          this.isCurrentSocket(socket) &&
          socket === this.heartbeatSocket &&
          socket.readyState === WebSocket.OPEN
        ) {
          socket.close();
        }
      }, 5000);
    }, 25000);
  }

  stopHeartbeat(socket = null) {
    if (socket && socket !== this.heartbeatSocket) return;
    clearInterval(this.heartbeatInterval);
    this.heartbeatInterval = null;
    this.clearHeartbeatTimeout(socket);
    this.heartbeatSocket = null;
  }

  clearHeartbeatTimeout(socket = null) {
    if (socket && socket !== this.heartbeatSocket) return;
    clearTimeout(this.heartbeatTimeout);
    this.heartbeatTimeout = null;
  }

  get readyState() {
    return this.ws?.readyState ?? WebSocket.CLOSED;
  }
}

// =============================================================================
// TILE - Individual floating window
// =============================================================================

class Tile {
  constructor(id, terminalId, container, onCloseRequest, onDetachRequest) {
    this.id = id;
    this.terminalId = terminalId;
    this.container = container;
    this.onCloseRequest = onCloseRequest;
    this.onDetachRequest = onDetachRequest;
    this.groupId = null;
    this.element = null;
    this.terminalWrapper = null;
    this.closeConfirmVisible = false;
    this.onDocumentClick = null;

    this.bounds = { x: 0, y: 0, width: 100, height: 100 };

    this.isResizing = false;
    this.resizeEdge = null;
    this.dragStartBounds = null;
    this.dragStartMouse = null;

    this.createElement();
  }

  createElement() {
    this.element = document.createElement("div");
    this.element.className = "tile";
    this.element.dataset.tileId = this.id;
    this.element.dataset.terminalId = this.terminalId;
    this.element.setAttribute("role", "group");

    this.terminalWrapper = document.createElement("div");
    this.terminalWrapper.className = "terminal-wrapper";
    this.terminalWrapper.id = `terminal-${this.terminalId}`;
    this.element.appendChild(this.terminalWrapper);

    this.createCloseButton();
    this.createResizeHandles();
    this.setupResizeHandlers();
    this.container.appendChild(this.element);
  }

  createCloseButton() {
    const closeContainer = document.createElement("div");
    closeContainer.className = "tile-close-container";

    const detachBtn = document.createElement("button");
    detachBtn.className = "tile-detach-btn";
    detachBtn.type = "button";
    detachBtn.textContent = "↗";
    detachBtn.title = "Move pane to a new tab";
    detachBtn.setAttribute("aria-label", "Move pane to a new tab");

    const closeBtn = document.createElement("button");
    closeBtn.className = "tile-close-btn";
    closeBtn.type = "button";
    closeBtn.innerHTML = "&times;";
    closeBtn.title = "Close terminal";
    closeBtn.setAttribute("aria-label", "Close terminal");

    const confirmPopup = document.createElement("div");
    confirmPopup.className = "tile-close-confirm";
    confirmPopup.innerHTML = `
      <button class="confirm-close">Close</button>
      <button class="confirm-cancel">Cancel</button>
    `;

    closeBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      this.showCloseConfirm();
    });

    detachBtn.addEventListener("click", (e) => {
      e.stopPropagation();
      if (this.onDetachRequest) this.onDetachRequest(this.terminalId);
    });

    confirmPopup
      .querySelector(".confirm-close")
      .addEventListener("click", (e) => {
        e.stopPropagation();
        this.hideCloseConfirm();
        if (this.onCloseRequest) this.onCloseRequest(this.terminalId);
      });

    confirmPopup
      .querySelector(".confirm-cancel")
      .addEventListener("click", (e) => {
        e.stopPropagation();
        this.hideCloseConfirm();
      });

    this.onDocumentClick = (e) => {
      if (this.closeConfirmVisible && !closeContainer.contains(e.target)) {
        this.hideCloseConfirm();
      }
    };
    document.addEventListener("click", this.onDocumentClick);

    closeContainer.appendChild(detachBtn);
    closeContainer.appendChild(closeBtn);
    closeContainer.appendChild(confirmPopup);
    this.element.appendChild(closeContainer);
    this.detachButton = detachBtn;
    this.closeConfirm = confirmPopup;
  }

  showCloseConfirm() {
    this.closeConfirmVisible = true;
    this.element.classList.add("close-confirm-open");
    this.closeConfirm.classList.add("visible");
  }

  hideCloseConfirm() {
    this.closeConfirmVisible = false;
    this.element.classList.remove("close-confirm-open");
    this.closeConfirm.classList.remove("visible");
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
    edges.forEach((edge) => {
      const handle = document.createElement("div");
      handle.className = `tile-resize-handle tile-resize-${edge}`;
      handle.dataset.edge = edge;
      this.element.appendChild(handle);
    });
  }

  setupResizeHandlers() {
    const handles = this.element.querySelectorAll(".tile-resize-handle");

    handles.forEach((handle) => {
      handle.addEventListener("mousedown", (e) =>
        this.startResize(e, handle.dataset.edge),
      );
      handle.addEventListener(
        "touchstart",
        (e) => {
          e.preventDefault();
          const touch = e.touches[0];
          this.startResize(
            {
              clientX: touch.clientX,
              clientY: touch.clientY,
              preventDefault: () => {},
            },
            handle.dataset.edge,
          );
        },
        { passive: false },
      );
    });
  }

  startResize(e, edge) {
    e.preventDefault();
    this.isResizing = true;
    this.resizeEdge = edge;
    this.dragStartBounds = { ...this.bounds };
    this.dragStartMouse = { x: e.clientX, y: e.clientY };
    this.element.classList.add("resizing");

    document.addEventListener("mousemove", this.onResize);
    document.addEventListener("mouseup", this.endResize);
    document.addEventListener("touchmove", this.onTouchResize, {
      passive: false,
    });
    document.addEventListener("touchend", this.endResize);
  }

  onResize = (e) => {
    if (!this.isResizing) return;

    const containerRect = this.container.getBoundingClientRect();
    const deltaX =
      ((e.clientX - this.dragStartMouse.x) / containerRect.width) * 100;
    const deltaY =
      ((e.clientY - this.dragStartMouse.y) / containerRect.height) * 100;

    const minW = (TILE_CONFIG.MIN_WIDTH / containerRect.width) * 100;
    const minH = (TILE_CONFIG.MIN_HEIGHT / containerRect.height) * 100;

    const newBounds = { ...this.dragStartBounds };

    // Calculate new bounds based on edge
    if (this.resizeEdge.includes("right")) {
      newBounds.width = Math.max(minW, this.dragStartBounds.width + deltaX);
    }
    if (this.resizeEdge.includes("left")) {
      const newWidth = Math.max(minW, this.dragStartBounds.width - deltaX);
      newBounds.x =
        this.dragStartBounds.x + this.dragStartBounds.width - newWidth;
      newBounds.width = newWidth;
    }
    if (this.resizeEdge.includes("bottom")) {
      newBounds.height = Math.max(minH, this.dragStartBounds.height + deltaY);
    }
    if (this.resizeEdge.includes("top")) {
      const newHeight = Math.max(minH, this.dragStartBounds.height - deltaY);
      newBounds.y =
        this.dragStartBounds.y + this.dragStartBounds.height - newHeight;
      newBounds.height = newHeight;
    }

    // Emit resize event for TileManager to handle pushing
    this.element.dispatchEvent(
      new CustomEvent("tileresize", {
        bubbles: true,
        detail: { tile: this, newBounds, edge: this.resizeEdge },
      }),
    );
  };

  onTouchResize = (e) => {
    e.preventDefault();
    const touch = e.touches[0];
    this.onResize({ clientX: touch.clientX, clientY: touch.clientY });
  };

  endResize = () => {
    this.isResizing = false;
    this.resizeEdge = null;
    this.element.classList.remove("resizing");

    document.removeEventListener("mousemove", this.onResize);
    document.removeEventListener("mouseup", this.endResize);
    document.removeEventListener("touchmove", this.onTouchResize);
    document.removeEventListener("touchend", this.endResize);

    window.dispatchEvent(new Event("resize"));
  };

  updatePosition() {
    const isMobile = platformDetector.isMobile;

    if (isMobile) {
      const containerRect = this.container.getBoundingClientRect();
      const minWidth = Math.min(TILE_CONFIG.MIN_WIDTH, containerRect.width);
      const minHeight = Math.min(TILE_CONFIG.MIN_HEIGHT, containerRect.height);

      const width = Math.max(
        minWidth,
        (this.bounds.width / 100) * containerRect.width,
      );
      const height = Math.max(
        minHeight,
        (this.bounds.height / 100) * containerRect.height,
      );
      const left = (this.bounds.x / 100) * containerRect.width;
      const top = (this.bounds.y / 100) * containerRect.height;

      this.element.style.left = `${left}px`;
      this.element.style.top = `${top}px`;
      this.element.style.width = `${width}px`;
      this.element.style.height = `${height}px`;
    } else {
      this.element.style.left = `${this.bounds.x}%`;
      this.element.style.top = `${this.bounds.y}%`;
      this.element.style.width = `${this.bounds.width}%`;
      this.element.style.height = `${this.bounds.height}%`;
    }
  }

  setActive(active) {
    this.element.classList.toggle("active", active);
  }

  setGroupColor(color) {
    this.element.style.setProperty("--group-color", color || "transparent");
    this.element.classList.toggle("grouped", !!color);
  }

  destroy() {
    if (this.onDocumentClick) {
      document.removeEventListener("click", this.onDocumentClick);
    }
    this.element.remove();
  }
}

// =============================================================================
// TILE GROUP - Visual grouping of tiles
// =============================================================================

class TileGroup {
  constructor(id, color) {
    this.id = id;
    this.color = color;
    this.tileIds = new Set();
  }

  addTile(tileId) {
    this.tileIds.add(tileId);
  }

  removeTile(tileId) {
    this.tileIds.delete(tileId);
    return this.tileIds.size === 0;
  }

  get size() {
    return this.tileIds.size;
  }
}

// =============================================================================
// WORKSPACE - Container for one or more terminals
// =============================================================================

class Workspace {
  constructor(id, tabNum) {
    this.id = id;
    this.tabNum = tabNum;
    this.terminalIds = new Set();
    this.label = `Tab ${tabNum}`;
  }

  addTerminal(terminalId) {
    this.terminalIds.add(terminalId);
  }

  removeTerminal(terminalId) {
    this.terminalIds.delete(terminalId);
    return this.terminalIds.size === 0;
  }

  get count() {
    return this.terminalIds.size;
  }

  get isMulticolor() {
    return this.terminalIds.size > 1;
  }
}

// =============================================================================
// PLATFORM DETECTOR - Enhanced mobile/desktop detection
// =============================================================================

class PlatformDetector {
  constructor() {
    this.hasTouch = navigator.maxTouchPoints > 0;
    this.isCoarsePointer = window.matchMedia("(pointer: coarse)").matches;
    this.noHover = window.matchMedia("(hover: none)").matches;
    this.smallScreen = window.innerWidth < 768;

    // Listen for changes
    window.matchMedia("(pointer: coarse)").addEventListener("change", (e) => {
      this.isCoarsePointer = e.matches;
      this.notifyChange();
    });

    window.addEventListener("resize", () => {
      this.smallScreen = window.innerWidth < 768;
      this.notifyChange();
    });

    this.listeners = [];
  }

  get isMobile() {
    return (
      (this.isCoarsePointer && this.noHover) ||
      (this.hasTouch && this.smallScreen)
    );
  }

  get isDesktop() {
    return !this.isMobile;
  }

  onChange(callback) {
    this.listeners.push(callback);
    return () => {
      this.listeners = this.listeners.filter((cb) => cb !== callback);
    };
  }

  notifyChange() {
    this.listeners.forEach((cb) => cb(this));
  }
}

const platformDetector = new PlatformDetector();

function syncInteractionModeClasses() {
  document.body.classList.toggle("touch-input-mode", platformDetector.hasTouch);
}

// The page's one test for text fields lives in keyboard-shortcuts.js (unit
// tested there). isTextEntryElement: an element the user types text into,
// xterm's hidden textarea included. isKeyInTextField: a key typed into such a
// field outside the terminal; page-wide shortcuts that the field uses itself
// (Ctrl+Z, CodeMirror's Ctrl+G ...) must leave it alone.
function isTextEntryElement(element) {
  return Boolean(window.KeyboardShortcuts?.isTextEntryElement?.(element));
}

function isKeyInTextField(event) {
  return Boolean(window.KeyboardShortcuts?.isKeyInTextField?.(event));
}

// =============================================================================
// TILE MANAGER - Smart tiling window manager
// =============================================================================

class TileManager {
  constructor(container) {
    this.container = container;
    this.tiles = new Map(); // terminalId -> Tile
    this.groups = new Map(); // groupId -> TileGroup
    this.workspaces = new Map(); // workspaceId -> Workspace
    this.activeTileId = null;
    this.activeWorkspaceId = null;
    this.colorIndex = 0;
    this.workspaceIndex = 0;
    this.isMobile = platformDetector.isMobile;

    // Undo stack
    this.undoStack = [];
    this.undoTimeout = null;

    this.init();
  }

  init() {
    // Listen for tile resize events
    this.container.addEventListener("tileresize", (e) => {
      this.handleTileResize(e.detail.tile, e.detail.newBounds, e.detail.edge);
    });

    // Handle window resize
    window.addEventListener("resize", () => {
      const wasMobile = this.isMobile;
      this.isMobile = platformDetector.isMobile;
      if (!this.activeWorkspaceId) return;
      if (wasMobile !== this.isMobile) {
        const activeWorkspaceId = this.activeWorkspaceId;
        const workspaceIds = new Set(
          Array.from(this.tiles.values(), (tile) => tile.workspaceId).filter(
            Boolean,
          ),
        );
        workspaceIds.forEach((workspaceId) => this.relayout(workspaceId));
        this.showWorkspace(activeWorkspaceId);
        if (this.isMobile && this.activeTileId) {
          this.setActive(this.activeTileId);
        }
      } else {
        // Mobile uses pixel geometry derived from percentage bounds. Refresh
        // those pixels on portrait/landscape changes even when the interaction
        // mode remains mobile, otherwise the old portrait width survives.
        this.normalizeWorkspaceTiles(this.activeWorkspaceId);
      }
    });

    // Keyboard shortcuts. Ctrl+Z in a text field is the field's own undo
    // (the commit box, Settings, CodeMirror): never the layout's.
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.key === "z" && !isKeyInTextField(e)) {
        e.preventDefault();
        this.undo();
      }
    });

    this.setupTouchGestures();
  }

  getBoundsConstraints() {
    const rect = this.container.getBoundingClientRect();
    const safeWidth = Math.max(rect.width, 1);
    const safeHeight = Math.max(rect.height, 1);
    const minWidthPct = Math.min(
      100,
      (TILE_CONFIG.MIN_WIDTH / safeWidth) * 100,
    );
    const minHeightPct = Math.min(
      100,
      (TILE_CONFIG.MIN_HEIGHT / safeHeight) * 100,
    );
    return { minWidthPct, minHeightPct };
  }

  normalizeBounds(bounds) {
    const width = Math.max(1, Math.min(100, bounds.width));
    const height = Math.max(1, Math.min(100, bounds.height));
    const x = Math.max(0, Math.min(100 - width, bounds.x));
    const y = Math.max(0, Math.min(100 - height, bounds.y));
    return { x, y, width, height };
  }

  normalizeWorkspaceTiles(workspaceId = null) {
    const targetWorkspaceId = workspaceId || this.activeWorkspaceId;
    const tiles = targetWorkspaceId
      ? this.getWorkspaceTiles(targetWorkspaceId)
      : Array.from(this.tiles.values());
    tiles.forEach((tile) => {
      tile.bounds = this.normalizeBounds(tile.bounds);
      tile.updatePosition();
    });
  }

  ensureTileVisible(terminalId) {
    // Touch layouts (phones, touch tablets) never scroll here: on a phone
    // the tile stack is always in view and a scrollIntoView only panned the
    // page (iOS) under the keyboard. Same test as
    // TerminalManager.isTouchLayout(). Desktop keeps its smooth scroll.
    if (
      platformDetector.isMobile ||
      (platformDetector.hasTouch && platformDetector.isCoarsePointer)
    ) {
      return;
    }
    const tile = this.tiles.get(terminalId);
    if (!tile || tile.element.style.display === "none") return;
    tile.element.scrollIntoView({
      block: "nearest",
      inline: "nearest",
      // A jump instead of a glide with reduced motion (look slice 16).
      behavior: globalThis.ReducedMotion?.pageScrollBehavior?.() || "smooth",
    });
  }

  setupTouchGestures() {
    if (!this.isMobile) return;

    let touchStartX = 0;
    let touchStartY = 0;
    let scrollLeft = 0;
    let scrollTop = 0;
    let isTwoFingerPan = false;

    this.container.addEventListener(
      "touchstart",
      (e) => {
        if (e.touches.length === 2) {
          isTwoFingerPan = true;
          touchStartX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          touchStartY = (e.touches[0].clientY + e.touches[1].clientY) / 2;
          scrollLeft = this.container.scrollLeft;
          scrollTop = this.container.scrollTop;
        }
      },
      { passive: true },
    );

    this.container.addEventListener(
      "touchmove",
      (e) => {
        if (isTwoFingerPan && e.touches.length === 2) {
          const touchX = (e.touches[0].clientX + e.touches[1].clientX) / 2;
          const touchY = (e.touches[0].clientY + e.touches[1].clientY) / 2;

          const deltaX = touchStartX - touchX;
          const deltaY = touchStartY - touchY;

          this.container.scrollLeft = scrollLeft + deltaX;
          this.container.scrollTop = scrollTop + deltaY;
        }
      },
      { passive: true },
    );

    this.container.addEventListener(
      "touchend",
      () => {
        isTwoFingerPan = false;
      },
      { passive: true },
    );
  }

  createTile(
    terminalId,
    workspaceId,
    split = false,
    onCloseRequest = null,
    onDetachRequest = null,
  ) {
    const tileId = `tile-${terminalId}`;
    const tile = new Tile(
      tileId,
      terminalId,
      this.container,
      onCloseRequest,
      onDetachRequest,
    );
    tile.workspaceId = workspaceId;
    this.tiles.set(terminalId, tile);

    if (split && this.activeTileId) {
      // Split: position next to active tile
      this.positionNewTile(tile);
    } else {
      // New workspace: take full space, hide other workspaces
      tile.bounds = { x: 0, y: 0, width: 100, height: 100 };
    }

    tile.bounds = this.normalizeBounds(tile.bounds);
    tile.updatePosition();
    this.normalizeWorkspaceTiles(workspaceId);
    this.showWorkspace(workspaceId);

    if (DEBUG) {
      const rect = this.container.getBoundingClientRect();
      dbg("createTile", {
        terminalId,
        workspaceId,
        split,
        bounds: { ...tile.bounds },
        container: { w: rect.width, h: rect.height },
      });
    }

    return tile.terminalWrapper;
  }

  // Show only tiles from specific workspace
  showWorkspace(workspaceId) {
    this.activeWorkspaceId = workspaceId;
    this.tiles.forEach((tile) => {
      if (tile.workspaceId === workspaceId) {
        tile.element.style.display = "block";
      } else {
        tile.element.style.display = "none";
      }
    });
    this.normalizeWorkspaceTiles(workspaceId);
    if (DEBUG) {
      dbg("showWorkspace", {
        workspaceId,
        tiles: this.getWorkspaceTiles(workspaceId).length,
      });
    }
  }

  // Get tiles for a workspace
  getWorkspaceTiles(workspaceId) {
    const tiles = [];
    this.tiles.forEach((tile) => {
      if (tile.workspaceId === workspaceId) {
        tiles.push(tile);
      }
    });
    return tiles;
  }

  // Merge two workspaces
  mergeWorkspaces(fromWorkspaceId, toWorkspaceId) {
    this.tiles.forEach((tile) => {
      if (tile.workspaceId === fromWorkspaceId) {
        tile.workspaceId = toWorkspaceId;
      }
    });
    // Relayout the merged workspace
    this.relayout(toWorkspaceId);
  }

  moveTileToWorkspace(terminalId, workspaceId) {
    const tile = this.tiles.get(terminalId);
    if (!tile || !workspaceId) return null;
    const previousWorkspaceId = tile.workspaceId;
    tile.workspaceId = workspaceId;
    tile.bounds = { x: 0, y: 0, width: 100, height: 100 };
    if (previousWorkspaceId) this.relayout(previousWorkspaceId);
    this.relayout(workspaceId);
    return previousWorkspaceId;
  }

  // Relayout tiles in a specific workspace
  relayoutWorkspace(workspaceId) {
    const tiles = this.getWorkspaceTiles(workspaceId);
    if (tiles.length === 0) return;

    const count = tiles.length;
    if (count === 1) {
      tiles[0].bounds = this.normalizeBounds({
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });
      tiles[0].updatePosition();
      return;
    }

    // Grid layout
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const cellWidth = 100 / cols;
    const cellHeight = 100 / rows;

    tiles.forEach((tile, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);
      tile.bounds = {
        x: col * cellWidth,
        y: row * cellHeight,
        width: cellWidth,
        height: cellHeight,
      };
      tile.bounds = this.normalizeBounds(tile.bounds);
      tile.updatePosition();
    });
    if (DEBUG) {
      dbg("relayoutWorkspace", { workspaceId, count: tiles.length });
    }
  }

  // Position a new tile next to the active one
  positionNewTile(newTile) {
    if (this.tiles.size === 1) {
      // First tile takes full space
      newTile.bounds = this.normalizeBounds({
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });
      return;
    }

    const activeTile = this.tiles.get(this.activeTileId);
    if (!activeTile) {
      // No active tile, fill remaining space
      newTile.bounds = this.normalizeBounds({
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });
      this.relayout(newTile.workspaceId);
      return;
    }

    // Determine split direction based on active tile shape
    const containerRect = this.container.getBoundingClientRect();
    const tileW = (activeTile.bounds.width / 100) * containerRect.width;
    const tileH = (activeTile.bounds.height / 100) * containerRect.height;

    const splitHorizontal = tileW >= tileH;

    this.saveUndo();

    if (splitHorizontal) {
      // Split horizontally (new tile to the right)
      const newWidth = activeTile.bounds.width / 2;
      activeTile.bounds.width = newWidth;
      newTile.bounds = {
        x: activeTile.bounds.x + newWidth,
        y: activeTile.bounds.y,
        width: newWidth,
        height: activeTile.bounds.height,
      };
    } else {
      // Split vertically (new tile below)
      const newHeight = activeTile.bounds.height / 2;
      activeTile.bounds.height = newHeight;
      newTile.bounds = {
        x: activeTile.bounds.x,
        y: activeTile.bounds.y + newHeight,
        width: activeTile.bounds.width,
        height: newHeight,
      };
    }

    activeTile.bounds = this.normalizeBounds(activeTile.bounds);
    newTile.bounds = this.normalizeBounds(newTile.bounds);
    activeTile.updatePosition();
    newTile.updatePosition();
  }

  // Handle tile resize with push neighbors. Each neighbour is pushed by the
  // side it touches, measured from the tile's bounds before this step
  // (TerminalSizing.planTileResize).
  handleTileResize(tile, newBounds, edge) {
    const containerRect = this.container.getBoundingClientRect();
    const safeWidth = Math.max(containerRect.width, 1);
    const safeHeight = Math.max(containerRect.height, 1);
    const minW = (TILE_CONFIG.MIN_WIDTH / safeWidth) * 100;
    const minH = (TILE_CONFIG.MIN_HEIGHT / safeHeight) * 100;
    const normalizedNewBounds = this.normalizeBounds(newBounds);

    const others = this.getWorkspaceTiles(tile.workspaceId).filter(
      (other) => other !== tile,
    );
    const plan = window.TerminalSizing?.planTileResize?.({
      bounds: tile.bounds,
      newBounds: normalizedNewBounds,
      edge,
      others: others.map((other) => other.bounds),
      minWidth: minW,
      minHeight: minH,
    });
    // null: a neighbour would get smaller than the minimum size.
    if (!plan) return;

    // Apply the resize and push the affected neighbors
    tile.bounds = { ...normalizedNewBounds };
    for (const { index, bounds } of plan.pushes) {
      others[index].bounds = this.normalizeBounds(bounds);
    }

    // Update all tile positions
    this.normalizeWorkspaceTiles(tile.workspaceId);
  }

  // Remove a tile
  removeTile(terminalId) {
    const tile = this.tiles.get(terminalId);
    if (!tile) return;
    const workspaceId = tile.workspaceId;

    this.saveUndo();

    // Remove from group if grouped
    if (tile.groupId) {
      this.removeFromGroup(terminalId);
    }

    tile.destroy();
    this.tiles.delete(terminalId);

    // Redistribute space to remaining tiles
    if (workspaceId) this.relayout(workspaceId);
  }

  // Relayout tiles to fill space, scoped to workspace if provided
  relayout(workspaceId = null) {
    const targetWorkspaceId = workspaceId || this.activeWorkspaceId;
    const tileArray = targetWorkspaceId
      ? this.getWorkspaceTiles(targetWorkspaceId)
      : Array.from(this.tiles.values());
    if (tileArray.length === 0) return;

    if (this.isMobile) {
      // Mobile: stack mode - one tile takes full space
      tileArray.forEach((tile, i) => {
        tile.bounds = this.normalizeBounds({
          x: 0,
          y: 0,
          width: 100,
          height: 100,
        });
        tile.element.style.display =
          tile.terminalId === this.activeTileId ? "block" : "none";
        tile.updatePosition();
      });
      return;
    }

    // Desktop: distribute tiles in a grid
    const count = tileArray.length;

    if (count === 1) {
      tileArray[0].bounds = this.normalizeBounds({
        x: 0,
        y: 0,
        width: 100,
        height: 100,
      });
      tileArray[0].element.style.display = "block";
      tileArray[0].updatePosition();
      return;
    }

    // Calculate optimal grid
    const cols = Math.ceil(Math.sqrt(count));
    const rows = Math.ceil(count / cols);
    const cellWidth = 100 / cols;
    const cellHeight = 100 / rows;

    tileArray.forEach((tile, i) => {
      const col = i % cols;
      const row = Math.floor(i / cols);

      tile.bounds = {
        x: col * cellWidth,
        y: row * cellHeight,
        width: cellWidth,
        height: cellHeight,
      };
      tile.bounds = this.normalizeBounds(tile.bounds);
      tile.element.style.display = "block";
      tile.updatePosition();
    });
    if (DEBUG) {
      dbg("relayout", {
        workspaceId: targetWorkspaceId || "all",
        count: tileArray.length,
      });
    }
  }

  // Set active tile
  setActive(terminalId) {
    this.activeTileId = terminalId;

    this.tiles.forEach((tile, id) => {
      tile.setActive(id === terminalId);

      if (this.isMobile) {
        tile.element.style.display = id === terminalId ? "block" : "none";
      }
    });

    if (this.isMobile) {
      const workspaceId = this.tiles.get(terminalId)?.workspaceId;
      if (workspaceId) this.relayout(workspaceId);
    }

    this.ensureTileVisible(terminalId);
  }

  // Create a group from tiles
  createGroup(terminalIds) {
    const groupId = `group-${Date.now()}`;
    const color = GROUP_COLORS[this.colorIndex % GROUP_COLORS.length];
    this.colorIndex++;

    const group = new TileGroup(groupId, color);

    terminalIds.forEach((id) => {
      const tile = this.tiles.get(id);
      if (tile) {
        tile.groupId = groupId;
        tile.setGroupColor(color);
        group.addTile(id);
      }
    });

    this.groups.set(groupId, group);
    return group;
  }

  // Add tile to existing group
  addToGroup(terminalId, groupId) {
    const tile = this.tiles.get(terminalId);
    const group = this.groups.get(groupId);

    if (!tile || !group) return;

    // Remove from previous group if any
    if (tile.groupId && tile.groupId !== groupId) {
      this.removeFromGroup(terminalId);
    }

    tile.groupId = groupId;
    tile.setGroupColor(group.color);
    group.addTile(terminalId);
  }

  // Remove tile from its group
  removeFromGroup(terminalId) {
    const tile = this.tiles.get(terminalId);
    if (!tile || !tile.groupId) return;

    const group = this.groups.get(tile.groupId);
    if (group) {
      const isEmpty = group.removeTile(terminalId);
      if (isEmpty) {
        this.groups.delete(tile.groupId);
      }
    }

    tile.groupId = null;
    tile.setGroupColor(null);
  }

  // Get group for a terminal
  getGroup(terminalId) {
    const tile = this.tiles.get(terminalId);
    if (!tile || !tile.groupId) return null;
    return this.groups.get(tile.groupId);
  }

  // Merge two tiles into a group
  mergeTiles(terminalId1, terminalId2) {
    this.saveUndo();

    const tile1 = this.tiles.get(terminalId1);
    const tile2 = this.tiles.get(terminalId2);

    if (!tile1 || !tile2) return;

    // Check if either is already in a group
    if (tile2.groupId) {
      // Add tile1 to tile2's group
      this.addToGroup(terminalId1, tile2.groupId);
    } else if (tile1.groupId) {
      // Add tile2 to tile1's group
      this.addToGroup(terminalId2, tile1.groupId);
    } else {
      // Create new group
      this.createGroup([terminalId1, terminalId2]);
    }
  }

  // Save state for undo
  saveUndo() {
    const state = {
      tiles: new Map(),
      groups: new Map(),
    };

    this.tiles.forEach((tile, id) => {
      state.tiles.set(id, {
        bounds: { ...tile.bounds },
        groupId: tile.groupId,
      });
    });

    this.groups.forEach((group, id) => {
      state.groups.set(id, {
        color: group.color,
        tileIds: new Set(group.tileIds),
      });
    });

    this.undoStack.push(state);
    if (this.undoStack.length > 10) this.undoStack.shift();

    // Clear undo after 5 seconds
    clearTimeout(this.undoTimeout);
    this.undoTimeout = setTimeout(() => {
      this.undoStack = [];
    }, 5000);
  }

  // Undo last action
  undo() {
    const state = this.undoStack.pop();
    if (!state) return;

    // Restore tile positions
    state.tiles.forEach((data, id) => {
      const tile = this.tiles.get(id);
      if (tile) {
        tile.bounds = data.bounds;
        tile.updatePosition();
      }
    });

    // Restore groups
    this.groups.clear();
    state.groups.forEach((data, id) => {
      const group = new TileGroup(id, data.color);
      data.tileIds.forEach((tileId) => group.addTile(tileId));
      this.groups.set(id, group);

      // Update tile colors
      data.tileIds.forEach((tileId) => {
        const tile = this.tiles.get(tileId);
        if (tile) {
          tile.groupId = id;
          tile.setGroupColor(data.color);
        }
      });
    });
  }

  // Get wrapper element for terminal
  getWrapper(terminalId) {
    return this.tiles.get(terminalId)?.terminalWrapper;
  }
}

// =============================================================================
// EXTRA KEYS MANAGER
// =============================================================================

class ExtraKeysManager {
  constructor(terminalManager) {
    this.tm = terminalManager;
    this.modifiers = { ctrl: false, alt: false, shift: false };
    this.visible = this.loadVisibilityState();
    this.extraKeysEl = null;
    this.debugEl = null;
    this.lastInput = "";
    this.init();
  }

  createDebugOverlay() {
    // Create visible debug overlay for mobile testing
    const el = document.createElement("div");
    el.id = "modifier-debug";
    el.style.cssText = `
      position: fixed;
      top: 50px;
      right: 10px;
      background: rgba(0,0,0,0.9);
      color: #0f0;
      font-family: monospace;
      font-size: 12px;
      padding: 8px;
      border-radius: 4px;
      z-index: 99999;
      max-width: 200px;
      pointer-events: none;
    `;
    el.textContent = "MOD: --- | IN: --- | OUT: ---";
    document.body.appendChild(el);
    this.debugEl = el;
  }

  updateDebug(input = null, output = null) {
    if (!this.debugEl) return;
    const m = this.modifiers;
    const modStr =
      [m.ctrl ? "CTRL" : "", m.alt ? "ALT" : "", m.shift ? "SHIFT" : ""]
        .filter(Boolean)
        .join("+") || "---";

    let text = `MOD: ${modStr}`;
    if (input !== null) {
      this.lastInput = input;
      text += ` | IN: "${input}"`;
    }
    if (output !== null) {
      text += ` | OUT: "${output}"`;
      if (output !== input) {
        text += " ✓";
      }
    }
    this.debugEl.textContent = text;
  }

  init() {
    const extraKeys = document.getElementById("extra-keys");
    if (!extraKeys) return;

    // Only create debug overlay when ?debug=1 is in URL
    if (DEBUG) {
      this.createDebugOverlay();
    }

    // GLOBAL input listener to catch ALL input events
    document.addEventListener(
      "input",
      (e) => {
        const dbg = document.getElementById("modifier-debug");
        if (dbg) {
          const mods = this.modifiers;
          const modStr =
            [mods.ctrl ? "C" : "", mods.alt ? "A" : "", mods.shift ? "S" : ""]
              .filter(Boolean)
              .join("+") || "-";
          dbg.textContent = `[INPUT] data="${e.data}" mod=${modStr} tgt=${e.target?.className?.slice(0, 15)}`;
        }
      },
      true,
    );

    const toggle = document.getElementById("extra-keys-toggle");
    const row2 = document.querySelector(".extra-keys-row-2");

    let touchedKey = null;
    // touchstart is preventDefault-ed (keeps focus in the terminal so the
    // on-screen keyboard stays up), which also blocks native scrolling of
    // the key rows. Swipes are therefore scrolled by hand: a horizontal move
    // past EK_SWIPE_SLOP_PX turns the touch into a row scroll, not a key.
    const EK_SWIPE_SLOP_PX = 8;
    let swipe = null;
    // Whether the terminal had focus (keyboard up) when the finger landed.
    // On touch layouts only then does touchend hand focus back: a tap with
    // the keyboard closed must not open it. Other layouts always refocus.
    let refocusOnTouchEnd = false;

    extraKeys.addEventListener(
      "touchstart",
      (e) => {
        refocusOnTouchEnd =
          !this.tm?.isTouchLayout?.() ||
          Boolean(this.tm?.isTerminalInputFocused?.());
        const btn = e.target.closest(".ek-btn, .ek-toggle");
        dbg("[ExtraKeys] touchstart, btn:", btn?.dataset?.key || btn?.id);
        if (btn) {
          e.preventDefault();
          e.stopImmediatePropagation();
          touchedKey =
            btn.dataset.key ||
            (btn.id === "extra-keys-toggle" ? "TOGGLE" : null);
          dbg("[ExtraKeys] touchedKey set to:", touchedKey);
          const row = btn.closest(".extra-keys-row");
          const touch = e.touches?.[0];
          swipe =
            row && touch
              ? {
                  row,
                  startX: touch.clientX,
                  startScrollLeft: row.scrollLeft,
                  active: false,
                }
              : null;
        }
      },
      { passive: false, capture: true },
    );

    extraKeys.addEventListener(
      "touchmove",
      (e) => {
        const touch = e.touches?.[0];
        if (!swipe || !touch) return;
        const dx = touch.clientX - swipe.startX;
        if (!swipe.active && Math.abs(dx) < EK_SWIPE_SLOP_PX) return;
        e.preventDefault();
        swipe.active = true;
        touchedKey = null;
        swipe.row.scrollLeft = swipe.startScrollLeft - dx;
      },
      { passive: false, capture: true },
    );

    extraKeys.addEventListener(
      "touchend",
      (e) => {
        dbg("[ExtraKeys] touchend, touchedKey:", touchedKey);
        e.preventDefault();
        e.stopImmediatePropagation();
        swipe = null;
        if (touchedKey) {
          if (touchedKey === "TOGGLE") {
            this.setExtraKeysRow2Collapsed(!row2.classList.contains("hidden"));
          } else {
            this.handleKey(touchedKey);
          }
          touchedKey = null;
        }
        if (refocusOnTouchEnd) {
          refocusOnTouchEnd = false;
          setTimeout(() => this.refocusTerminal(), 10);
        }
      },
      { passive: false, capture: true },
    );

    extraKeys.addEventListener("mousedown", (e) => {
      if (e.target.closest(".ek-btn, .ek-toggle")) {
        e.preventDefault();
      }
    });

    extraKeys.addEventListener("click", (e) => {
      const btn = e.target.closest(".ek-btn");
      const tog = e.target.closest(".ek-toggle");
      if (btn && btn.dataset.key) {
        e.preventDefault();
        this.handleKey(btn.dataset.key);
      } else if (tog && row2 && toggle) {
        e.preventDefault();
        this.setExtraKeysRow2Collapsed(!row2.classList.contains("hidden"));
      }
    });

    // Store reference and apply initial visibility
    this.extraKeysEl = extraKeys;

    // Apply initial visibility state
    // On desktop: load from localStorage (default: hidden)
    // On mobile: always visible
    this.updateVisibility();

    // Restore the persisted secondary-row collapsed state (default: collapsed).
    // settingsStore's cache is empty until settingsReady resolves (a server
    // round-trip), so applying it synchronously here always reads the
    // fallback on a fresh browser/profile — apply now (so there's no flash
    // of the wrong state once localStorage IS warm) and re-apply once
    // settingsReady resolves in case the synchronous read missed a
    // server-persisted value.
    // Default is collapsed (F-keys are rarely needed; one row leaves the
    // terminal more room); an explicit expand is persisted per actor.
    this.setExtraKeysRow2Collapsed(
      Boolean(
        this.tm?.settingsStore?.get("terminal.extraKeysRow2Collapsed", true),
      ),
      { persist: false },
    );
    void this.tm?.settingsReady?.then(() => {
      this.setExtraKeysRow2Collapsed(
        Boolean(
          this.tm?.settingsStore?.get("terminal.extraKeysRow2Collapsed", true),
        ),
        { persist: false },
      );
    });

    this.quickRepliesEl = document.getElementById("quick-replies");
    this.renderQuickReplies();
    this.needsYouEl = document.getElementById("needs-you-card");
    this.needsYouKey = "";
    this.needsYouBusy = false;
    // Which question the person folded to its title (the card covers the
    // bottom of the terminal), and the fold while the on-screen keyboard is
    // open: needs-you-card.js planNeedsYouFold decides. A new question shows
    // unfolded again.
    this.needsYouFold = null;
    // A tap on the head must not take focus from the terminal: on a phone
    // that closes the on-screen keyboard the person is typing with.
    this.needsYouEl?.addEventListener("mousedown", (e) => {
      if (e.target?.closest?.("button[data-toggle]")) e.preventDefault();
    });
    this.needsYouEl?.addEventListener("click", (e) => {
      if (e.target?.closest?.("button[data-toggle]")) {
        this.toggleNeedsYouFolded();
        return;
      }
      const button = e.target?.closest?.("button[data-choice]");
      if (button) void this.answerNeedsYou(button.getAttribute("data-choice"));
    });
    this.setupRowOverflowFade();

    // Setup toggle button handler
    document
      .querySelector('[data-action="toggle-extra-keys"]')
      ?.addEventListener("click", () => this.toggle());

    // Keyboard shortcut: Ctrl+.
    document.addEventListener("keydown", (e) => {
      if (e.ctrlKey && e.key === ".") {
        e.preventDefault();
        this.toggle();
      }
    });
  }

  handleKey(key) {
    dbg("[ExtraKeys] handleKey called:", key);
    if (!key) return;

    // Handle modifiers FIRST - they don't need an active terminal
    const upperKey = key.toUpperCase();
    if (upperKey === "CTRL" || upperKey === "ALT" || upperKey === "SHIFT") {
      dbg("[ExtraKeys] Toggling modifier:", upperKey);
      this.toggleModifier(upperKey.toLowerCase());
      return;
    }

    // For actual key sequences, we need an active terminal
    const active = this.tm.terminals.get(this.tm.activeId);
    dbg("[ExtraKeys] Active terminal:", this.tm.activeId, "ws:", !!active?.ws);
    if (!active?.ws) return;

    // Mouse-owning apps (Claude Code) handle PgUp/PgDn themselves; only
    // route keys to tmux history otherwise (see shouldRouteScrollToTmux).
    const tmuxScrollRequest =
      active.backendMode === "tmux" &&
      window.ExtraKeysScroll?.shouldRouteScrollToTmux?.(
        active.backendMode,
        active.terminal?.modes?.mouseTrackingMode,
      ) !== false
        ? window.ExtraKeysScroll?.getTmuxScrollRequestFromKey?.(key)
        : null;
    if (tmuxScrollRequest) {
      active.ws.send(
        JSON.stringify({ type: "scrollback", ...tmuxScrollRequest }),
      );
      this.resetModifiers();
      return;
    }

    let sequence = KEY_SEQUENCES[key] || key;

    if (this.modifiers.ctrl && key.length === 1) {
      const charCode = key.toUpperCase().charCodeAt(0);
      if (charCode >= 65 && charCode <= 90) {
        sequence = String.fromCharCode(charCode - 64);
      }
    }

    if (this.modifiers.alt) sequence = "\x1b" + sequence;

    if (this.modifiers.shift && key.length === 1) {
      sequence = sequence.toUpperCase();
    }

    // Queued send (ReconnectingWebSocket.sendInput): a key tapped while the
    // socket reconnects is held and flushed in order instead of dropped.
    active.ws.sendInput(sequence);
    this.resetModifiers();
    // Snap the view back to the prompt on synthetic key input, except for
    // scrollback-navigation keys (PgUp/PgDn). Single source of truth lives in
    // extra-keys-scroll.js; if it somehow isn't loaded, fall back to a
    // conservative inline denylist so PgUp/PgDn still never snap.
    const scrollPred = window.ExtraKeysScroll?.shouldScrollToPromptForKey;
    const shouldScroll = scrollPred
      ? scrollPred(key)
      : key !== "PGUP" && key !== "PGDN";
    if (shouldScroll) this.tm.scrollActiveTerminalToPrompt();
  }

  toggleModifier(mod) {
    this.modifiers[mod] = !this.modifiers[mod];
    dbg(
      "[ExtraKeys] toggleModifier:",
      mod,
      "->",
      this.modifiers[mod],
      "all:",
      JSON.stringify(this.modifiers),
    );
    this.updateModifierUI();
    this.updateDebug(); // Update visible debug overlay
  }

  resetModifiers() {
    dbg(
      "[ExtraKeys] resetModifiers called (stack):",
      new Error().stack?.split("\n").slice(1, 4).join(" <- "),
    );
    this.modifiers = { ctrl: false, alt: false, shift: false };
    this.updateModifierUI();
    this.updateDebug(); // Update visible debug overlay
  }

  updateModifierUI() {
    const btns = document.querySelectorAll(".ek-btn.ek-modifier");
    dbg(
      "[ExtraKeys] updateModifierUI, found buttons:",
      btns.length,
      "modifiers:",
      this.modifiers,
    );
    btns.forEach((btn) => {
      const mod = btn.dataset.key.toLowerCase();
      const latched = Boolean(this.modifiers[mod]);
      btn.classList.toggle("active", latched);
      btn.setAttribute("aria-pressed", latched ? "true" : "false");
    });
  }

  refocusTerminal() {
    const active = this.tm.terminals.get(this.tm.activeId);
    dbg("[ExtraKeys] refocusTerminal, activeId:", this.tm.activeId);
    if (active?.terminal) {
      // MUST use terminal.focus() so xterm.js processes input correctly
      active.terminal.focus();
      dbg("[ExtraKeys] terminal.focus() called");
    }
  }

  // Phones/tablets (platformDetector.isMobile) and desktops remember the bar
  // separately (extra-keys-visibility.js): desktop reads
  // terminal.extraKeysVisible (default hidden), touch reads
  // terminal.extraKeysVisibleTouch (default visible). Neither falls back to
  // the other's value, so a choice made on the phone never changes desktop.
  getVisibilityDeviceClass() {
    return platformDetector.isMobile ? "touch" : "desktop";
  }

  loadVisibilityState() {
    const deviceClass = this.getVisibilityDeviceClass();
    return (
      window.ExtraKeysVisibility?.readVisible?.(
        this.tm?.settingsStore,
        deviceClass,
      ) ?? deviceClass === "touch"
    );
  }

  // Apply visibility WITHOUT persisting (the runtime side effect entry point).
  applyVisibility(visible) {
    this.visible = Boolean(visible);
    this.updateVisibility();
    // Showing/hiding the row (and its ⋯ toggle) changes how much vertical
    // space the terminal has. Mobile tiles use pixel geometry, so the layout
    // pass in handleViewportResize must re-run now (not on the next
    // visualViewport event) to re-fit the terminal into the freed/consumed
    // space, same as setExtraKeysRow2Collapsed does.
    this.tm?.handleViewportResize?.();
  }

  setVisible(visible) {
    // Persist under THIS device's key only (desktop vs touch); with a
    // settings runtime the side effect then applies it.
    const runtime = this.tm?.settingsRuntime || null;
    window.ExtraKeysVisibility?.persistVisible?.(
      {
        runtime,
        store: this.tm?.settingsStore,
        deviceClass: this.getVisibilityDeviceClass(),
      },
      visible,
    );
    if (!runtime) this.applyVisibility(visible);
  }

  toggle() {
    this.setVisible(!this.visible);
  }

  updateVisibility() {
    if (!this.extraKeysEl) return;

    const toggleBtn = document.getElementById("extra-keys-toggle-btn");

    if (this.visible) {
      this.extraKeysEl.classList.remove("hidden");
      toggleBtn?.classList.add("active");
    } else {
      this.extraKeysEl.classList.add("hidden");
      toggleBtn?.classList.remove("active");
    }
    this.updateRowOverflowFades();
  }

  // Collapse/expand the secondary extra-keys row + sync the toggle glyph, and
  // persist the choice (per-actor) so it survives reloads. The compact
  // keyboard-open CSS hides the row independently; this governs the resting state.
  setExtraKeysRow2Collapsed(collapsed, { persist = true } = {}) {
    const row2 = document.querySelector(".extra-keys-row-2");
    const toggle = document.getElementById("extra-keys-toggle");
    if (!row2) return;
    row2.classList.toggle("hidden", Boolean(collapsed));
    if (toggle) {
      const label = collapsed ? "Show function keys" : "Hide function keys";
      toggle.textContent = collapsed ? "⋯" : "⋮";
      toggle.title = label;
      toggle.setAttribute("aria-label", label);
      toggle.setAttribute("aria-expanded", collapsed ? "false" : "true");
    }
    this.updateRowOverflowFade(row2);
    if (persist) {
      this.tm?.settingsStore?.set(
        "terminal.extraKeysRow2Collapsed",
        Boolean(collapsed),
      );
    }
    // Re-run the layout pass (see handleViewportResize) immediately so a
    // row-2 collapse/expand re-fits the terminal into the freed/consumed
    // vertical space right away, not on the next viewport event.
    this.tm?.handleViewportResize?.();
  }

  // Agent quick-reply chips live in the first extra-keys row, so they share
  // its focus-preserving touch handling and the handleKey send path.
  renderQuickReplies() {
    const root = this.quickRepliesEl;
    const replies = window.QuickReplies?.QUICK_REPLIES;
    if (!root || !replies) return;
    root.replaceChildren(
      ...replies.map((reply) => {
        const chip = document.createElement("span");
        chip.className = "ek-btn ek-chip";
        chip.dataset.key = reply.key;
        chip.dataset.replyId = reply.id;
        chip.setAttribute("role", "button");
        chip.setAttribute("aria-label", reply.ariaLabel);
        // A menu number is drawn as a key (look slice 11); the chip's text
        // and name stay the same.
        if (/^[0-9]$/.test(reply.label)) {
          const key = document.createElement("kbd");
          key.textContent = reply.label;
          chip.append(key);
        } else {
          chip.textContent = reply.label;
        }
        return chip;
      }),
    );
  }

  // Show the chips while the active terminal runs an agent on a touch
  // layout. A visibility change resizes the terminal area, so it re-runs the
  // viewport layout pass unless the caller is that pass.
  syncQuickReplies({ relayout = true } = {}) {
    const root = this.quickRepliesEl;
    const helpers = window.QuickReplies;
    if (!root || !helpers) return;
    const active = this.tm?.terminals?.get(this.tm.activeId);
    const visible = this.quickRepliesVisibleFor(active);
    root.dataset.state = helpers.getQuickReplyState({
      agentState: active?.agentState ?? null,
    });
    this.syncNeedsYouCard(active, visible);
    if (root.hidden === !visible) return;
    root.hidden = !visible;
    this.updateRowOverflowFade(root);
    if (relayout) this.tm?.handleViewportResize?.();
  }

  // Whether the chips show for this terminal when it is the active one
  // (quick-replies.js decides: touch layouts, an agent running).
  quickRepliesVisibleFor(terminal) {
    const helpers = window.QuickReplies;
    if (!helpers) return false;
    return helpers.shouldShowQuickReplies({
      touchLayout: Boolean(this.tm?.isTouchLayout?.()),
      agentName: terminal?.agentName ?? null,
      agentState: terminal?.agentState ?? null,
      agentStatus: terminal?.agentStatus ?? null,
      attention: terminal?.attention ?? null,
      attentionBaselineSeq: terminal?.quickReplyAttentionBaseline ?? null,
    });
  }

  // Whether the "needs you" card shows for this terminal when it is the
  // active one, from the terminal's latest data (the page asks this before
  // the card is drawn again, look polish B).
  needsYouCardShownFor(terminal) {
    const helpers = window.NeedsYouCard;
    if (!this.needsYouEl || !helpers || !terminal) return false;
    return helpers.shouldShowNeedsYouCard({
      chipsVisible: this.quickRepliesVisibleFor(terminal),
      agentStatus: terminal.agentStatus ?? null,
      card: helpers.normalizeNeedsYouCard(terminal.needsYou ?? null),
      answeredFingerprint: terminal.needsYouAnswered ?? null,
    });
  }

  // The "needs you" card above the chips: the agent's question with one
  // button per choice, only where the chips show and only while the agent
  // waits (needs-you-card.js decides). It floats over the terminal (see
  // .needs-you-anchor in styles.css), so showing or hiding it needs no
  // layout pass and never resizes the terminal.
  syncNeedsYouCard(active, chipsVisible) {
    const el = this.needsYouEl;
    const helpers = window.NeedsYouCard;
    if (!el || !helpers) return;
    const card = helpers.normalizeNeedsYouCard(active?.needsYou ?? null);
    const show = helpers.shouldShowNeedsYouCard({
      chipsVisible,
      agentStatus: active?.agentStatus ?? null,
      card,
      answeredFingerprint: active?.needsYouAnswered ?? null,
    });
    const question = show ? `${this.tm?.activeId}:${card.fingerprint}` : "";
    // While the on-screen keyboard is open the card shows folded to its head.
    const fold = helpers.planNeedsYouFold(this.needsYouFold, {
      question,
      keyboardOpen: document.body.classList.contains("virtual-keyboard-open"),
    });
    this.needsYouFold = fold.state;
    const collapsed = show && fold.collapsed;
    const key = question + (collapsed ? ":folded" : "");
    if (key !== this.needsYouKey) {
      this.needsYouKey = key;
      el.dataset.busy = "false";
      if (show) helpers.renderNeedsYouCard(document, el, card, { collapsed });
      else el.replaceChildren();
    }
    el.hidden = !show;
    // The card is the signal now: a "Needs your input" toast about this
    // session goes (look polish B).
    if (show) this.tm?.syncNeedsInputToasts?.();
  }

  // The card's head: fold the question now shown to its title, or unfold it.
  toggleNeedsYouFolded() {
    const helpers = window.NeedsYouCard;
    const id = this.tm?.activeId;
    const active = this.tm?.terminals?.get(id);
    const card = helpers?.normalizeNeedsYouCard(active?.needsYou ?? null);
    if (!card) return;
    const question = `${id}:${card.fingerprint}`;
    this.needsYouFold = helpers.planNeedsYouFold(this.needsYouFold, {
      question,
      keyboardOpen: document.body.classList.contains("virtual-keyboard-open"),
      tap: true,
    }).state;
    this.syncQuickReplies({ relayout: false });
  }

  // A tap on the card: the server re-reads the screen and types the choice
  // only if the question is still the one drawn (409 otherwise, explained
  // in one sentence by access-denied.js).
  async answerNeedsYou(choice) {
    const helpers = window.NeedsYouCard;
    const id = this.tm?.activeId;
    const active = this.tm?.terminals?.get(id);
    if (!helpers || !active || this.needsYouBusy) return;
    const card = helpers.normalizeNeedsYouCard(active.needsYou ?? null);
    const body = helpers.buildNeedsYouAnswerBody(card, choice);
    if (!body) return;
    this.needsYouBusy = true;
    if (this.needsYouEl) this.needsYouEl.dataset.busy = "true";
    let result;
    try {
      const response = await fetch(
        `/api/terminals/${encodeURIComponent(id)}/needs-you`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify(body),
        },
      );
      const payload = await response.json().catch(() => null);
      result = helpers.planNeedsYouAnswerResult({
        status: response.status,
        payload,
        describe: (p, status) =>
          window.AccessDenied?.refusalText?.(p, { status }) ?? "",
      });
    } catch {
      result = helpers.planNeedsYouAnswerResult({ status: 0, payload: null });
    } finally {
      this.needsYouBusy = false;
    }
    if (result.kind === "sent") {
      active.needsYouAnswered = card.fingerprint;
    } else {
      window.ToastService?.show?.({
        key: "needs-you-answer",
        kind: "warning",
        title: result.message,
      });
      if ("card" in result) active.needsYou = result.card;
    }
    // Draw again from scratch (a hidden card keeps no question).
    this.needsYouKey = null;
    this.syncQuickReplies();
  }

  setupRowOverflowFade() {
    if (!this.extraKeysEl) return;
    this.extraKeysEl.querySelectorAll(".extra-keys-row").forEach((row) => {
      row.addEventListener("scroll", () => this.updateRowOverflowFade(row), {
        passive: true,
      });
    });
    window.addEventListener("resize", () => this.updateRowOverflowFades());
    this.updateRowOverflowFades();
  }

  updateRowOverflowFades() {
    this.extraKeysEl
      ?.querySelectorAll(".extra-keys-row")
      .forEach((row) => this.updateRowOverflowFade(row));
  }

  // Fade the row edge(s) that hide keys, as a hint that the row scrolls.
  updateRowOverflowFade(row) {
    const getFade = window.MobileLayout?.getRowOverflowFade;
    if (!row || !getFade) return;
    const fade = getFade({
      scrollLeft: row.scrollLeft,
      scrollWidth: row.scrollWidth,
      clientWidth: row.clientWidth,
    });
    row.classList.toggle("ek-fade-start", fade.start);
    row.classList.toggle("ek-fade-end", fade.end);
  }
}

// =============================================================================
// STATS MANAGER
// =============================================================================

class StatsManager {
  constructor() {
    this.cpuEl = document.getElementById("stat-cpu");
    this.ramEl = document.getElementById("stat-ram");
    this.diskEl = document.getElementById("stat-disk");
    this.init();
  }

  init() {
    this.fetchStats();
    // Every 10 s while the tab is visible; a hidden tab skips the poll and
    // refreshes as soon as it becomes visible again.
    setInterval(() => {
      if (!document.hidden) this.fetchStats();
    }, 10000);
    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) this.fetchStats();
    });
  }

  async fetchStats() {
    if (window.AccessDenied?.callerAccountOff?.()) return;
    try {
      const res = await fetch("/api/stats");
      if (!res.ok) return;
      const stats = await res.json();
      this.updateUI(stats);
    } catch {}
  }

  updateUI(stats) {
    // Labelled chips ("CPU 4%") with exact numbers in the tooltip; the pure
    // formatting lives in web/server-stats-format.js.
    const describe = window.ServerStatsFormat?.describeServerStats;
    if (!describe) {
      this.updateUILegacy(stats);
      return;
    }
    const elements = { cpu: this.cpuEl, ram: this.ramEl, disk: this.diskEl };
    for (const chip of describe(stats)) {
      const el = elements[chip.id];
      if (!el) continue;
      const valueEl = el.querySelector(".stat-value");
      if (valueEl) valueEl.textContent = chip.value;
      else el.textContent = chip.value;
      el.title = chip.title;
      el.setAttribute("aria-label", chip.title);
      el.classList.toggle("warning", chip.level === "warning");
      el.classList.toggle("danger", chip.level === "danger");
      // Read before a pause by the host: the muted colour (styles.css).
      if (chip.old) el.setAttribute("data-old", "");
      else el.removeAttribute("data-old");
    }
  }

  // Fallback for a stale cached index.html without server-stats-format.js.
  updateUILegacy(stats) {
    const set = (el, value, label) => {
      if (!el) return;
      const valueEl = el.querySelector(".stat-value");
      if (valueEl) valueEl.textContent = `${value}%`;
      else el.textContent = `${value}%`;
      el.title = `${label}: ${value}%`;
    };
    set(this.cpuEl, stats.cpu.usage, "CPU");
    this.updateClass(this.cpuEl, stats.cpu.usage);
    set(this.ramEl, stats.memory.percent, "RAM");
    this.updateClass(this.ramEl, stats.memory.percent);
    set(this.diskEl, stats.disk.percent, "Disk");
    this.updateClass(this.diskEl, stats.disk.percent, 91, 95);
  }

  updateClass(el, value, warn = 70, danger = 90) {
    if (!el) return;
    el.classList.remove("warning", "danger");
    if (value >= danger) el.classList.add("danger");
    else if (value >= warn) el.classList.add("warning");
  }
}

// A request of the Monitor that hangs is given up, so the ones after it still
// go out. signal: the view's own, for a request it no longer needs.
function hostMonitorSignal(signal) {
  const deadline = AbortSignal.timeout?.(15000);
  if (!signal || !deadline) return signal || deadline;
  return AbortSignal.any?.([signal, deadline]) || signal;
}

// Every request of the Monitor goes through here. For a turned-off account it
// is the refusal the server would give, unasked: the view then ends as after it.
async function hostMonitorFetch(url, options) {
  if (window.AccessDenied?.callerAccountOff?.()) {
    const refusal = { error: "DeckTerm account disabled", reason: "user_disabled" };
    return new Response(JSON.stringify(refusal), { status: 403 });
  }
  return fetch(url, options);
}

// The GPU group beside the load chips (web/host-monitor.js). It sits inside
// #server-stats and shares the room of the chips; when its width changes the
// room is shared out again. A new reading writes the tooltips of the chips and
// the figures anew, so those that are shown name the ones without room again.
// It also learns whether this person has the Monitor: only then is the action
// offered, and are the CPU and RAM chips ways into it. Disk is one while the
// server also says how full its filesystems are: an older one has no history of it.
function startHostMonitorStrip(manager) {
  const stats = document.getElementById("server-stats");
  if (stats && manager) {
    new MutationObserver(() => manager.nameHiddenFigures()).observe(stats, {
      subtree: true,
      attributeFilter: ["title"],
    });
  }
  const root = document.getElementById("host-gpu-stats");
  const create = window.HostMonitor?.createHostMonitorStrip;
  if (!root || !create) return null;
  const chipLinks = window.HostMonitor.createChipLinks([
    { el: document.getElementById("stat-cpu"), series: "host.cpu" },
    { el: document.getElementById("stat-ram"), series: "host.mem" },
  ]);
  const diskLink = window.HostMonitor.createChipLinks([
    { el: document.getElementById("stat-disk"), series: "host.volumes" },
  ]);
  const strip = create({
    root,
    // Says that something needs a look where there is no GPU group.
    chip: document.getElementById("stat-cpu"),
    onAvailable: (available) => {
      manager?.noteMonitorAvailable?.(available);
      chipLinks.setLinked(available);
    },
    onVolumes: (given) => diskLink.setLinked(given),
    // Given up before the next poll is due, so a request that hangs counts
    // as missed instead of holding up the ones after it. For a turned-off
    // account it is the refusal the server would give, unasked.
    fetchSummary: async () =>
      window.AccessDenied?.callerAccountOff?.()
        ? { ok: false, status: 403 }
        : fetch("/api/host/summary", { signal: AbortSignal.timeout?.(9000) }),
    isHidden: () => document.hidden,
    onChange: () => manager?.scheduleDesktopToolbarDensitySync?.(),
  });
  document.addEventListener("visibilitychange", () => strip.refresh());
  strip.start();
  return strip;
}

// =============================================================================
// CLIPBOARD MANAGER - OSC52 + History
// =============================================================================

class ClipboardManager {
  constructor(manager = null) {
    this.manager = manager;
    this.history = [];
    this.maxHistory = 20;
    this.maxItemSize = 200 * 1024; // 200KB
    this.panel = null;
    this.pendingCopy = null;
    this.lastToastTime = 0;
    this.toastDebounceMs = 2000; // 2 seconds
    // The notice on screen stays until closed or replaced ("Uploading image…").
    this.stickyToastShown = false;
    // Seed with the schema default for terminal.autoCopy; the settings runtime
    // applies the canonical (and migrated) value once the store resolves. No
    // legacy localStorage read here — the migration owns that.
    const defaults =
      window.SettingsSchema?.defaultsOf?.(
        window.SettingsSchema.SETTINGS_SCHEMA,
      ) || {};
    this.autoCopyEnabled = Boolean(defaults["terminal.autoCopy"]);
    // terminal.programCopy: may a program's OSC 52 copy reach the clipboard
    // (web/terminal-clipboard.js has the rules). Seeded from the schema
    // default; without the schema it stays off.
    this.programCopyEnabled = Boolean(defaults["terminal.programCopy"]);
    this.terminalCopyGate =
      window.TerminalClipboard?.createTerminalCopyGate?.() || null;
    this.selectionDebounceTimer = null;
    this.init();
  }

  init() {
    this.createPanel();
  }

  createPanel() {
    this.panel = document.createElement("div");
    this.panel.id = "clipboard-panel";
    this.panel.className = "clipboard-panel hidden";

    // Build panel structure using DOM methods for security
    const header = document.createElement("div");
    header.className = "clipboard-header";

    const title = document.createElement("h3");
    title.textContent = "Clipboard";
    header.appendChild(title);

    const closeBtn = document.createElement("button");
    closeBtn.className = "clipboard-close";
    closeBtn.textContent = "\u00D7"; // &times;
    closeBtn.addEventListener("click", () => this.hidePanel());
    header.appendChild(closeBtn);

    const settings = document.createElement("div");
    settings.className = "clipboard-settings";

    const label = document.createElement("label");
    label.className = "setting-row";

    const checkbox = document.createElement("input");
    checkbox.type = "checkbox";
    checkbox.id = "auto-copy-toggle";
    checkbox.checked = this.autoCopyEnabled;
    checkbox.addEventListener("change", (e) => {
      this.setAutoCopyEnabled(e.target.checked);
    });

    const labelText = document.createElement("span");
    labelText.textContent = "Auto-copy on selection";

    label.appendChild(checkbox);
    label.appendChild(labelText);
    settings.appendChild(label);

    const list = document.createElement("div");
    list.className = "clipboard-list";

    this.panel.appendChild(header);
    this.panel.appendChild(settings);
    this.panel.appendChild(list);

    document.getElementById("app").appendChild(this.panel);
  }

  // OSC 52 from a terminal: a program asks to put text on the clipboard
  // (registered per terminal in createXtermInstance). What a program prints
  // is untrusted, so web/terminal-clipboard.js decides: only the terminal the
  // person is looking at, not a reconnect replay, at most one copy a second
  // and 200 KB, never a read request, and only while terminal.programCopy is
  // on. Nothing here ever writes back to the terminal. Without the rules
  // module nothing is copied.
  handleTerminalCopy(terminalId, data) {
    const gate = this.terminalCopyGate;
    if (!gate) return;
    const manager = this.manager;
    const term = manager?.terminals?.get?.(terminalId) || null;
    const decision = gate.decide({
      terminalId,
      data,
      // Named by its folder (or a name the person gave), never by the
      // title the program printed: this asks the person on the program's
      // behalf (TaskSignals.sessionPermissionTitle).
      label: term
        ? window.TaskSignals?.sessionPermissionTitle?.(term) ||
          manager.formatCwdLabel?.(term.cwd || "") ||
          "Terminal"
        : "",
      enabled: this.programCopyEnabled,
      focusedTerminalId: manager?.getActiveVisibleTerminalId?.() ?? null,
      replaying: Boolean(term?.clipboardReplaying),
    });
    if (decision.action !== "write") {
      if (decision.notice) window.ToastService?.show(decision.notice);
      return;
    }
    void this.copyTerminalText(decision);
  }

  // A copy the rules took: history, clipboard, and one notice that names the
  // terminal and the count (always shown, not debounced: copies are already
  // at most one a second).
  async copyTerminalText({ text, chars, label, notice }) {
    this.addToHistory(text);
    try {
      await navigator.clipboard.writeText(text);
      this.stickyToastShown = false;
      window.ToastService?.show({ ...notice, className: "clipboard-toast" });
    } catch (err) {
      // The browser refuses a write without the page's focus: one click on
      // the notice's Copy takes it.
      console.warn("Clipboard API failed, showing fallback:", err);
      this.pendingCopy = text;
      const pending = window.TerminalClipboard.pendingNotice(label, chars);
      this.showToast(pending.title, "pending", text);
    }
  }

  // Side effect for terminal.programCopy. `enabled` is already a bool.
  applyProgramCopy(enabled) {
    this.programCopyEnabled = Boolean(enabled);
  }

  async copyToClipboard(text) {
    // Add to history first
    this.addToHistory(text);

    try {
      await navigator.clipboard.writeText(text);
      this.showToast("Copied to clipboard!", "success");
    } catch (err) {
      // Clipboard API failed (no user gesture)
      console.warn("Clipboard API failed, showing fallback:", err);
      this.pendingCopy = text;
      this.showToast("Click to copy", "pending", text);
    }
  }

  copyWithGesture(text) {
    navigator.clipboard
      .writeText(text)
      .then(() => {
        this.showToast("Copied!", "success");
        this.pendingCopy = null;
      })
      .catch((err) => {
        console.error("Copy failed even with gesture:", err);
        this.showToast("Copy failed", "error");
      });
  }

  addToHistory(text) {
    // Prevent duplicates
    const existing = this.history.findIndex((h) => h.text === text);
    if (existing !== -1) {
      this.history.splice(existing, 1);
    }

    this.history.unshift({
      text,
      timestamp: Date.now(),
      preview: text.substring(0, 100) + (text.length > 100 ? "..." : ""),
    });

    // Trim history
    if (this.history.length > this.maxHistory) {
      this.history.pop();
    }

    this.renderHistory();
  }

  renderHistory() {
    const list = this.panel.querySelector(".clipboard-list");
    list.innerHTML = this.history
      .map(
        (item, i) => `
      <div class="clipboard-item" data-index="${i}">
        <span class="item-preview">${this.escapeHtml(item.preview)}</span>
        <span class="item-time">${this.formatTime(item.timestamp)}</span>
        <button class="item-copy" data-index="${i}">Copy</button>
      </div>
    `,
      )
      .join("");

    list.querySelectorAll(".item-copy").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const idx = parseInt(e.target.dataset.index);
        this.copyWithGesture(this.history[idx].text);
      });
    });
  }

  // Clipboard notices go through the shared toast service under one key, so
  // a new clipboard notice replaces the previous one instead of stacking.
  // `type` keeps the historical vocabulary: success | error | pending |
  // download. "pending" with data offers a Copy action (the async clipboard
  // needs a user gesture); "download" offers the oversized text as a file.
  showToast(message, type, data = null, { timeoutMs } = {}) {
    const now = Date.now();

    // Debounce success toasts (2 second cooldown), but never the one that
    // replaces a notice that stays until closed.
    if (
      window.ToastService?.shouldDropRepeatedNotice?.({
        type,
        now,
        lastShownAt: this.lastToastTime,
        cooldownMs: this.toastDebounceMs,
        replacesSticky: this.stickyToastShown,
      })
    ) {
      return; // Skip toast, too soon
    }

    if (type === "success") {
      this.lastToastTime = now;
    }

    const actions = [];
    let kind = "info";
    if (type === "success") kind = "success";
    else if (type === "error") kind = "error";
    else if (type === "download") {
      kind = "warning";
      if (typeof data === "string") {
        actions.push({
          label: "Download",
          primary: true,
          run: () => this.downloadText(data),
        });
      }
    } else if (type === "pending") {
      kind = data ? "info" : "warning";
      if (data && this.pendingCopy) {
        actions.push({
          label: "Copy",
          primary: true,
          // copyWithGesture's result replaces this toast via the same key.
          dismiss: false,
          run: () => {
            if (this.pendingCopy) this.copyWithGesture(this.pendingCopy);
          },
        });
      }
    }

    this.stickyToastShown = timeoutMs === null;
    window.ToastService?.show({
      key: "clipboard",
      className: "clipboard-toast",
      kind,
      title: message,
      actions,
      timeoutMs:
        timeoutMs !== undefined
          ? timeoutMs
          : type === "success"
            ? 2500
            : undefined,
    });
  }

  hideToast() {
    this.stickyToastShown = false;
    window.ToastService?.dismiss("clipboard");
  }

  downloadText(text) {
    try {
      const blob = new Blob([text], { type: "text/plain;charset=utf-8" });
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = `deckterm-clipboard-${Date.now()}.txt`;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    } catch (err) {
      console.error("Clipboard download failed:", err);
      this.showToast("Download failed", "error");
    }
  }

  showPanel() {
    this.panel.classList.remove("hidden");
    this.renderHistory();
  }

  hidePanel() {
    this.panel.classList.add("hidden");
  }

  togglePanel() {
    this.panel.classList.toggle("hidden");
    if (!this.panel.classList.contains("hidden")) {
      this.renderHistory();
    }
  }

  setAutoCopyEnabled(enabled) {
    // Persist through the settings runtime/store; the terminal.autoCopy side
    // effect (applyAutoCopy) updates local state + the checkbox.
    const runtime = this.manager?.settingsRuntime;
    if (runtime) {
      runtime.apply("terminal.autoCopy", Boolean(enabled));
    } else {
      this.applyAutoCopy(Boolean(enabled));
      this.manager?.settingsStore?.set(
        "terminal.autoCopy",
        this.autoCopyEnabled,
      );
    }
  }

  // Side effect for terminal.autoCopy. `enabled` is already coerced to bool.
  applyAutoCopy(enabled) {
    this.autoCopyEnabled = Boolean(enabled);
    const checkbox = document.getElementById("auto-copy-toggle");
    if (checkbox) checkbox.checked = this.autoCopyEnabled;
  }

  // Called when terminal selection changes
  handleSelectionChange(terminal) {
    if (!this.autoCopyEnabled) return;

    // Clear previous timer
    if (this.selectionDebounceTimer) {
      clearTimeout(this.selectionDebounceTimer);
    }

    // Debounce 300ms
    this.selectionDebounceTimer = setTimeout(() => {
      const selection = terminal.getSelection();
      if (selection && selection.length > 0) {
        this.copyToClipboard(selection);
      }
    }, 300);
  }

  // Handle Ctrl+V paste with size warning and image support
  async handlePaste(
    terminalWs,
    clipboardData = null,
    terminal = null,
    inputState = null,
  ) {
    if (clipboardData) {
      const handled = await this.handleClipboardDataTransfer(
        clipboardData,
        terminalWs,
        terminal,
        inputState,
      );
      if (handled) return;
    }

    const clipboardApi = navigator.clipboard;
    let clipboardReadError = null;

    try {
      if (typeof clipboardApi?.read === "function") {
        const clipboardItems = await clipboardApi.read();
        if (
          await this.handleClipboardItems(
            clipboardItems,
            terminalWs,
            terminal,
            inputState,
          )
        )
          return;
      }
    } catch (err) {
      clipboardReadError = err;
      console.warn("Clipboard item read failed:", err);
    }

    try {
      if (typeof clipboardApi?.readText === "function") {
        const text = await clipboardApi.readText();
        if (text) {
          this.handleTextPaste(text, terminalWs, terminal, inputState);
          return;
        }
      }
    } catch (readErr) {
      const effectiveError = readErr || clipboardReadError;
      if (effectiveError) {
        console.warn("Clipboard text read failed:", effectiveError);
      }
      this.showClipboardUnavailableToast();
      return;
    }

    if (
      clipboardReadError ||
      !clipboardApi ||
      (typeof clipboardApi.read !== "function" &&
        typeof clipboardApi.readText !== "function")
    ) {
      this.showClipboardUnavailableToast();
    }
  }

  showClipboardUnavailableToast() {
    this.showToast(
      "Clipboard unavailable here. Use system paste in terminal.",
      "pending",
    );
  }

  async handleClipboardItems(
    clipboardItems,
    terminalWs,
    terminal = null,
    inputState = null,
  ) {
    for (const item of clipboardItems) {
      const imageType = item.types.find((t) => t.startsWith("image/"));
      if (imageType) {
        const blob = await item.getType(imageType);
        await this.handleImagePaste(blob, terminalWs, terminal, inputState);
        return true;
      }

      if (item.types.includes("text/plain")) {
        const blob = await item.getType("text/plain");
        const text = await blob.text();
        if (!text) continue;
        this.handleTextPaste(text, terminalWs, terminal, inputState);
        return true;
      }
    }

    return false;
  }

  async handleClipboardDataTransfer(
    clipboardData,
    terminalWs,
    terminal = null,
    inputState = null,
  ) {
    if (!clipboardData) return false;

    const items = Array.from(clipboardData.items || []);
    const imageItem = items.find(
      (item) => item.kind === "file" && item.type.startsWith("image/"),
    );
    if (imageItem) {
      const file = imageItem.getAsFile?.();
      if (file) {
        await this.handleImagePaste(file, terminalWs, terminal, inputState);
        return true;
      }
    }

    const text = clipboardData.getData?.("text/plain");
    if (text) {
      this.handleTextPaste(text, terminalWs, terminal, inputState);
      return true;
    }

    return false;
  }

  handleTextPaste(text, terminalWs, terminal = null, inputState = null) {
    const sizeBytes = new Blob([text]).size;
    const sizeKB = sizeBytes / 1024;

    if (sizeKB > 5) {
      this.showPasteConfirmation(
        text,
        sizeBytes,
        terminalWs,
        terminal,
        inputState,
      );
    } else {
      this.executePaste(text, terminalWs, terminal, inputState);
    }
  }

  async handleImagePaste(blob, terminalWs, terminal = null, inputState = null) {
    this.showToast("Uploading image…", "info", null, { timeoutMs: null });

    try {
      // The upload the Compose sheet's photos use too (web/image-upload.js);
      // a refusal comes back in plain words (web/access-denied.js).
      const upload = window.ImageUpload;
      const result = await upload.uploadImage(blob);

      // Send path to terminal
      this.executePaste(
        upload.imagePasteText(result.path),
        terminalWs,
        terminal,
        inputState,
      );
      this.showToast(`Image saved: ${result.filename}`, "success");
    } catch (err) {
      console.error("Image upload failed:", err);
      this.showToast("Image upload failed: " + err.message, "error");
    }
  }

  showPasteConfirmation(
    text,
    sizeBytes,
    terminalWs,
    terminal = null,
    inputState = null,
  ) {
    const modal = document.getElementById("paste-modal");
    const sizeEl = document.getElementById("paste-size");
    const previewEl = document.getElementById("paste-preview");
    const confirmBtn = document.getElementById("paste-confirm");
    const cancelBtn = document.getElementById("paste-cancel");
    const closeBtn = modal.querySelector(".modal-close");

    // Format size — sub-KB keeps the spelled-out "bytes"; the KB/MB/GB ladder
    // comes from the shared formatter (web/format-bytes.js).
    const sizeStr =
      sizeBytes < 1024
        ? `${sizeBytes} bytes`
        : window.FormatBytes.formatByteSize(sizeBytes);

    // SECURITY: Use textContent to prevent XSS from clipboard content
    sizeEl.textContent = sizeStr;
    const preview = text.substring(0, 500) + (text.length > 500 ? "\n..." : "");
    previewEl.textContent = preview;

    modal.classList.remove("hidden");

    // Cleanup previous listeners
    const cleanup = () => {
      modal.classList.add("hidden");
      confirmBtn.onclick = null;
      cancelBtn.onclick = null;
      closeBtn.onclick = null;
    };

    confirmBtn.onclick = () => {
      cleanup();
      this.executePaste(text, terminalWs, terminal, inputState);
    };

    cancelBtn.onclick = cleanup;
    closeBtn.onclick = cleanup;
  }

  executePaste(text, terminalWs, terminal = null, inputState = null) {
    // Route text through xterm's public paste API whenever the terminal is
    // available. It normalizes newlines and adds bracketed-paste markers when
    // the running TUI requested them. Writing clipboard text straight to the
    // PTY bypasses that contract, so Codex can interpret every pasted newline
    // as a separate Enter and queue the remaining lines.
    if (typeof terminal?.paste === "function" && inputState) {
      // terminal.paste() emits synchronously through terminal.onData(). Mark
      // that emission so the shared mobile-input pipeline can send xterm's
      // transformed payload unchanged instead of treating it as keyboard
      // input (fallback-echo dedupe and sticky modifiers do not apply to
      // clipboard contents).
      inputState.pasteDepth += 1;
      try {
        terminal.paste(text);
      } finally {
        inputState.pasteDepth -= 1;
      }
      return;
    }
    // No xterm instance to paste through: send the raw text through the
    // queued input path so a paste during a reconnect is not lost.
    terminalWs?.sendInput?.(text);
  }

  escapeHtml(text) {
    // Delegate to the shared escaper (escapes & < > " ' — safe for the quoted
    // attribute interpolation sites in the legacy git panel: data-branch,
    // data-path, data-folder-key, title="${message}", etc.). The old
    // textContent→innerHTML round-trip left " and ' intact → attribute-breakout
    // stored XSS when a branch/file/commit/stash value contained a quote.
    if (typeof window !== "undefined" && window.HtmlEscape?.escapeHtml) {
      return window.HtmlEscape.escapeHtml(text);
    }
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  formatTime(timestamp) {
    const now = Date.now();
    const diff = now - timestamp;
    if (diff < 60000) return "just now";
    if (diff < 3600000) return `${Math.floor(diff / 60000)}m ago`;
    return new Date(timestamp).toLocaleTimeString();
  }
}

// =============================================================================
// GIT MANAGER - Git panel integration
// =============================================================================

class GitManager {
  constructor() {
    this.panel = null;
    this.state = {
      cwd: null,
      files: { staged: [], changes: [] },
      branches: { current: "", list: null }, // list null: not read yet
      branchesCwd: null, // the folder the branches were asked in
      commits: [],
      stashes: [],
      stashListId: null, // which list the rows are from; an action names it
      stashesError: null, // why the stash list could not be read
      selectedIndex: 0,
      selectedPath: null,
      selectedUntracked: false, // which row, when two have the selected path
      activePanel: "files", // 'files' | 'history' | 'branches'
      diff: null,
      diffMode: "working", // 'working' | 'staged' | 'commit'
      rightView: "diff", // 'diff' | 'timeline'
      timelineEntries: [],
      timelinePath: null,
      timelineCwd: null, // the folder the timeline was asked in
      historyCwd: null, // the folder `commits` belongs to
      historyLoading: false,
      historyError: null,
      selectedCommit: null,
      collapsedFolders: new Set(),
      loading: false,
    };
    // Keep currentCwd for backward compatibility with existing methods
    this.currentCwd = null;
    // Monotonic refresh() generation: a slow response from a superseded
    // refresh() (stale cwd) must not clobber the state/DOM a newer refresh()
    // already wrote. See refresh() below.
    this._refreshGeneration = 0;
    // Counts the timeline requests: only the newest one's answer is shown.
    this._timelineRequest = 0;
    // The same for the diff pane.
    this._diffRequest = 0;
    this.init();
  }

  init() {
    this.createPanel();
    this.setupKeyboardShortcuts();
  }

  createPanel() {
    this.panel = document.createElement("div");
    this.panel.id = "git-panel";
    this.panel.className = "side-panel hidden";
    const syncButtons = gitSyncActions(null)
      .map(
        (a) =>
          `<button type="button" id="git-${a.op}-btn" class="git-header-btn git-sync-btn git-header-inline" data-git-op="${a.op}" title="${a.title}" aria-label="${a.label}"><i data-lucide="${a.icon}">${a.glyph}</i></button>`,
      )
      .join("");
    const overflowItems = gitSyncActions(null)
      .map(
        (a) =>
          `<button type="button" class="git-overflow-item" role="menuitem" data-git-op="${a.op}" title="${a.title}"><i data-lucide="${a.icon}">${a.glyph}</i><span class="git-overflow-label">${a.label}</span></button>`,
      )
      .join("");
    // Static HTML template - no user input, safe for innerHTML. The header
    // sits above both columns so its Close control is always pinned at the
    // top right; Pull/Push/Fetch/Stash show inline when the panel is wide and
    // move into the overflow menu when it is narrow (container query in
    // styles.css). Icons are lucide placeholders whose text is the fallback.
    this.panel.innerHTML = `
      <div class="panel-header git-panel-header">
        <h3>Git</h3>
        <span id="git-branch" class="git-branch clickable" role="button" tabindex="0" title="Click to switch branch"></span>
        <span id="git-sync-label" class="git-sync-label" title="Commits behind↓ / ahead↑"></span>
        <div class="git-header-actions">
          ${syncButtons}
          <button type="button" class="panel-refresh git-header-btn" title="Refresh (r)" aria-label="Refresh"><i data-lucide="refresh-cw">&#x21bb;</i></button>
          <div class="git-overflow">
            <button type="button" class="git-header-btn git-overflow-btn" title="More actions" aria-label="More actions" aria-haspopup="menu" aria-expanded="false" aria-controls="git-overflow-menu"><i data-lucide="ellipsis">&#x22ef;</i></button>
            <div id="git-overflow-menu" class="git-overflow-menu hidden" role="menu" aria-label="Git actions">${overflowItems}</div>
          </div>
        </div>
        <button type="button" class="panel-close git-header-btn" title="Close (Esc)" aria-label="Close panel"><i data-lucide="x">&times;</i></button>
      </div>
      <div class="git-panel-layout">
        <div class="git-left-panel">
          <div id="git-files" class="git-files"></div>
          <div id="git-stashes" class="git-stashes"></div>
          <div id="git-branches" class="git-branches hidden"></div>
        </div>
        <div class="git-right-panel">
          <div class="git-diff-header">
            <span id="git-diff-title" class="git-diff-title">Diff</span>
            <div class="git-diff-controls">
              <div class="git-right-views git-segmented" role="group" aria-label="Right pane">
                <button type="button" class="git-right-view active" data-view="diff" aria-pressed="true" title="Diff of the selected file">Diff</button>
                <button type="button" class="git-right-view" data-view="timeline" aria-pressed="false" title="Commit history of the selected file">Timeline</button>
              </div>
              <div class="git-diff-modes">
                <div class="git-segmented" role="group" aria-label="Compare">
                  <button type="button" class="git-diff-mode active" data-mode="working" aria-pressed="true">Working Tree</button>
                  <button type="button" class="git-diff-mode" data-mode="staged" aria-pressed="false">Staged</button>
                  <button type="button" class="git-diff-mode" data-mode="commit" aria-pressed="false">Commit</button>
                </div>
                <button type="button" id="git-diff-layout" class="git-header-btn git-diff-layout" title="Toggle split / inline diff" aria-label="Toggle split / inline diff"><i data-lucide="columns-2">&#x2aff;</i></button>
              </div>
            </div>
          </div>
          <div id="git-timeline" class="git-timeline hidden"></div>
          <div id="git-diff" class="git-diff"></div>
          <div class="git-history-header">
            <span>History</span>
          </div>
          <div id="git-history" class="git-history"></div>
        </div>
      </div>
      <div class="git-bottom-bar">
        <div class="git-commit-area">
          <textarea id="git-message" placeholder="Commit message..." rows="2"></textarea>
          <label class="git-amend" title="Amend the last commit"><input type="checkbox" id="git-amend" /> Amend</label>
          <button id="git-commit-btn" class="btn btn-primary">Commit</button>
          <span id="git-commit-status" class="git-commit-status"></span>
        </div>
        <div class="git-shortcuts">
          <span><kbd>j</kbd>/<kbd>k</kbd> navigate</span>
          <span><kbd>Space</kbd> stage</span>
          <span><kbd>Enter</kbd> diff</span>
          <span><kbd>c</kbd> commit</span>
          <span><kbd>b</kbd> branches</span>
        </div>
      </div>
    `;
    document.getElementById("app").appendChild(this.panel);

    // Event listeners
    this.panel
      .querySelector(".panel-close")
      .addEventListener("click", () => this.hide());
    this.panel
      .querySelector(".panel-refresh")
      .addEventListener("click", () => this.refresh());
    this.panel
      .querySelector("#git-commit-btn")
      .addEventListener("click", () => this.commit());
    const branchEl = this.panel.querySelector("#git-branch");
    branchEl.addEventListener("click", () => this.toggleBranches());
    branchEl.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" && e.key !== " ") return;
      e.preventDefault();
      e.stopPropagation();
      this.toggleBranches();
    });
    // Pull/Push/Fetch/Stash: the inline header buttons and the overflow menu
    // items share one data-git-op dispatcher.
    this.panel.querySelectorAll("[data-git-op]").forEach((btn) => {
      btn.addEventListener("click", () => {
        this.closeOverflowMenu();
        this.runHeaderAction(btn.dataset.gitOp);
      });
    });
    this.panel
      .querySelector(".git-overflow-btn")
      .addEventListener("click", (e) => {
        e.stopPropagation();
        this.toggleOverflowMenu();
      });
    document.addEventListener("pointerdown", (e) => {
      if (!this.isOverflowMenuOpen()) return;
      if (e.target.closest?.(".git-overflow")) return;
      this.closeOverflowMenu();
    });
    // Not-a-repository empty state: "Choose folder" opens the working
    // directory picker (delegated — the state is re-rendered on refresh).
    this.panel.querySelector("#git-files").addEventListener("click", (e) => {
      if (e.target.closest?.('[data-git-action="choose-folder"]')) {
        this.chooseWorkingDirectory();
      }
    });
    this.panel.querySelector("#git-amend").addEventListener("change", (e) => {
      const messageEl = this.panel.querySelector("#git-message");
      if (e.target.checked && !messageEl.value.trim()) {
        messageEl.value = this.state.commits[0]?.message || "";
      }
    });
    this.panel
      .querySelectorAll(".git-diff-mode:not(.git-diff-layout)")
      .forEach((btn) => {
        btn.addEventListener("click", () => this.setDiffMode(btn.dataset.mode));
      });
    this.panel
      .querySelector("#git-diff-layout")
      .addEventListener("click", () => {
        const next = this.getDiffLayout() === "split" ? "inline" : "split";
        const runtime = window.terminalManager?.settingsRuntime;
        if (runtime) runtime.apply("git.diffMode", next);
        else window.terminalManager?.settingsStore?.set("git.diffMode", next);
        if (this.state.selectedPath) {
          this.showDiff(this.state.selectedPath);
        }
      });
    this.panel.querySelectorAll(".git-right-view").forEach((btn) => {
      btn.addEventListener("click", () => this.setRightView(btn.dataset.view));
    });
    // The panel is built after the page-level lucide pass; hydrate its icon
    // placeholders now (their text content stays as the fallback otherwise).
    window.lucide?.createIcons?.();
  }

  runHeaderAction(op) {
    if (op === "stash") return this.stashPush();
    if (op === "pull" || op === "push" || op === "fetch") {
      return this.syncAction(op);
    }
    return undefined;
  }

  isOverflowMenuOpen() {
    const menu = this.panel?.querySelector("#git-overflow-menu");
    return Boolean(menu && !menu.classList.contains("hidden"));
  }

  toggleOverflowMenu(force) {
    const menu = this.panel?.querySelector("#git-overflow-menu");
    const btn = this.panel?.querySelector(".git-overflow-btn");
    if (!menu || !btn) return;
    const open =
      force === undefined ? menu.classList.contains("hidden") : force;
    menu.classList.toggle("hidden", !open);
    btn.setAttribute("aria-expanded", open ? "true" : "false");
    if (open) menu.querySelector(".git-overflow-item:not(:disabled)")?.focus();
  }

  closeOverflowMenu() {
    if (this.isOverflowMenuOpen()) this.toggleOverflowMenu(false);
  }

  // Opens the working-directory picker from the not-a-repository state. The
  // picker commits the chosen folder through commitWorkingDirectory(), which
  // refreshes this panel against the new cwd.
  chooseWorkingDirectory() {
    const tm = window.terminalManager;
    if (tm?.openDirPicker) {
      void tm.openDirPicker();
      return;
    }
    document.getElementById("directory")?.focus();
  }

  // True when the panel renders as one column (phones / narrow windows): the
  // files, diff and history then share a single scroll container.
  isSingleColumnLayout() {
    const layout = this.panel?.querySelector(".git-panel-layout");
    if (!layout || typeof getComputedStyle !== "function") return false;
    return getComputedStyle(layout).display === "block";
  }

  // Switches the right pane between the Diff editor and the per-file Timeline.
  setRightView(view) {
    if (!view || view === this.state.rightView) {
      if (view === "timeline") this.showTimeline(this.state.selectedPath);
      return;
    }
    this.state.rightView = view;
    this.updateRightViewUI();
    if (view === "timeline") {
      this.showTimeline(this.state.selectedPath);
    } else if (this.state.selectedPath) {
      this.showDiff(this.state.selectedPath);
    }
  }

  updateRightViewUI() {
    const view = this.state.rightView || "diff";
    this.panel.querySelectorAll(".git-right-view").forEach((btn) => {
      const active = btn.dataset.view === view;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
    const isTimeline = view === "timeline";
    const timelineEl = this.panel.querySelector("#git-timeline");
    const diffEl = this.panel.querySelector("#git-diff");
    const modesEl = this.panel.querySelector(".git-diff-modes");
    if (timelineEl) timelineEl.classList.toggle("hidden", !isTimeline);
    // Diff editor stays visible in timeline mode (a clicked commit renders into
    // it); only the working/staged/commit mode buttons are hidden, since they
    // do not apply to a historical revision.
    if (modesEl) modesEl.classList.toggle("hidden", isTimeline);
    if (diffEl && !this.state.selectedPath) {
      diffEl.classList.toggle("hidden", isTimeline);
    } else if (diffEl) {
      diffEl.classList.remove("hidden");
    }
  }

  setupKeyboardShortcuts() {
    document.addEventListener("keydown", (e) => {
      // Only handle when git panel is open and focus is in no text entry:
      // a field (the commit box, CodeMirror in the file editor) or the
      // terminal keeps j, k, Space, c, b, r and the arrows for itself. Any
      // other input too: Space toggles the Amend checkbox.
      if (this.panel.classList.contains("hidden")) return;
      if (isTextEntryElement(e.target) || e.target.tagName === "INPUT") {
        // Escape leaves a plain text box; CodeMirror keeps its own Escape.
        if (e.key === "Escape" && !e.target.isContentEditable) {
          e.target.blur();
        }
        return;
      }

      // Overflow menu: Escape closes it (not the panel), arrows move focus.
      if (this.isOverflowMenuOpen()) {
        if (e.key === "Escape") {
          e.preventDefault();
          this.closeOverflowMenu();
          this.panel.querySelector(".git-overflow-btn")?.focus();
          return;
        }
        if (e.target.closest?.("#git-overflow-menu")) {
          if (e.key === "ArrowDown" || e.key === "ArrowUp") {
            e.preventDefault();
            const items = [
              ...this.panel.querySelectorAll(
                ".git-overflow-item:not(:disabled)",
              ),
            ];
            const at = items.indexOf(document.activeElement);
            const step = e.key === "ArrowDown" ? 1 : -1;
            items[(at + step + items.length) % items.length]?.focus();
          }
          return;
        }
      }

      // Enter/Space on a focused button keep their native activation; the
      // panel shortcuts below would otherwise swallow them.
      if (
        (e.key === "Enter" || e.key === " ") &&
        e.target.closest?.("button, [role='button'], a[href]")
      ) {
        return;
      }

      switch (e.key) {
        case "j":
        case "ArrowDown":
          e.preventDefault();
          this.navigateFiles(1);
          break;
        case "k":
        case "ArrowUp":
          e.preventDefault();
          this.navigateFiles(-1);
          break;
        case " ":
          e.preventDefault();
          this.stageSelectedFile();
          break;
        case "Enter":
          e.preventDefault();
          this.showSelectedDiff();
          break;
        case "c":
          e.preventDefault();
          this.panel.querySelector("#git-message").focus();
          break;
        case "b":
          e.preventDefault();
          this.toggleBranches();
          break;
        case "r":
          e.preventDefault();
          this.refresh();
          break;
        case "Tab":
          e.preventDefault();
          this.switchPanel();
          break;
        case "Escape":
          e.preventDefault();
          this.hide();
          break;
      }
    });
  }

  // Selection is keyed by path: the tree renders folders before files and
  // sorts each level, so a row's position never matches getAllFiles() order.
  // data-index is only the row's position in the rendered list.
  fileRows() {
    return [...this.panel.querySelectorAll(".git-file")];
  }

  // A staged deletion and a new file at its path are two rows with one path,
  // so the selection also keeps which of the two it is on.
  isSelectedRow(el) {
    return (
      el.dataset.path === this.state.selectedPath &&
      (el.dataset.untracked === "true") === this.state.selectedUntracked
    );
  }

  selectedRowAt(rows) {
    const at = rows.findIndex((el) => this.isSelectedRow(el));
    if (at !== -1) return at;
    return rows.findIndex((el) => el.dataset.path === this.state.selectedPath);
  }

  selectRow(el) {
    this.state.selectedPath = el.dataset.path;
    this.state.selectedUntracked = el.dataset.untracked === "true";
  }

  // The listed file at `path`; of two, the one whose row is selected.
  findFile(path) {
    if (!path) return null;
    const files = this.getAllFiles().filter((f) => f.path === path);
    return (
      files.find(
        (f) => (statusLetter(f) === "U") === this.state.selectedUntracked,
      ) ||
      files[0] ||
      null
    );
  }

  navigateFiles(delta) {
    const rows = this.fileRows();
    if (rows.length === 0) return;
    let at = this.selectedRowAt(rows);
    if (at === -1) at = Math.min(this.state.selectedIndex, rows.length - 1);
    const next = Math.max(0, Math.min(rows.length - 1, at + delta));
    this.state.selectedIndex = next;
    this.selectRow(rows[next]);
    this.highlightSelectedFile();
    // Keyboard users who focused a row keep focus on the selection.
    if (document.activeElement?.classList?.contains("git-file")) {
      rows[next].focus();
    }
  }

  highlightSelectedFile() {
    const rows = this.fileRows();
    let selectedAt = this.selectedRowAt(rows);
    if (selectedAt === -1 && rows.length > 0 && this.state.selectedIndex >= 0) {
      selectedAt = Math.min(this.state.selectedIndex, rows.length - 1);
    }
    rows.forEach((el, i) => el.classList.toggle("selected", i === selectedAt));

    const selected = rows[selectedAt];
    if (selected) {
      this.selectRow(selected);
      this.state.selectedIndex = selectedAt;
      selected.scrollIntoView({
        block: "nearest",
        behavior: globalThis.ReducedMotion?.pageScrollBehavior?.() || "smooth",
      });
    }
  }

  stageSelectedFile() {
    const file = this.findFile(this.state.selectedPath);
    if (file) {
      this.toggleStage(file.path, file.staged);
    }
  }

  // The diff of the selected row, on the side that has its changes
  // (diffModeForSelection).
  showSelectedDiff() {
    const path = this.state.selectedPath;
    if (!path || !this.fileRows().some((el) => el.dataset.path === path)) return;
    const mode = diffModeForSelection(
      this.state.diffMode || "working",
      this.state.files,
      path,
      this.state.selectedUntracked,
    );
    if (mode !== this.state.diffMode) {
      this.state.diffMode = mode;
      this.updateDiffModeUI();
    }
    this.showDiff(path);
  }

  // After the file list is drawn anew (Git opened, a stage or an unstage),
  // the row shown as selected gets its diff. Without this the panel showed a
  // selected row with no diff, or the diff from before the stage.
  showListedSelectionDiff() {
    if (this.panel.classList.contains("hidden")) return;
    if (this.state.rightView === "timeline") return;
    this.showSelectedDiff();
  }

  switchPanel() {
    const panels = ["files", "history", "branches"];
    const currentIndex = panels.indexOf(this.state.activePanel);
    this.state.activePanel = panels[(currentIndex + 1) % panels.length];
    this.updateActivePanelUI();
  }

  updateActivePanelUI() {
    // Visual feedback for active panel
    this.panel
      .querySelectorAll(".git-left-panel > div, .git-right-panel > div")
      .forEach((el) => {
        el.classList.remove("panel-active");
      });

    const activeEl = this.panel.querySelector(`#git-${this.state.activePanel}`);
    if (activeEl) {
      activeEl.classList.add("panel-active");
    }
  }

  setDiffMode(mode) {
    if (!mode) return;
    this.state.diffMode = mode;
    this.updateDiffModeUI();

    if (mode !== "commit") {
      this.state.selectedCommit = null;
    }

    if (this.state.selectedPath) {
      this.showDiff(this.state.selectedPath);
    }
  }

  updateDiffModeUI() {
    this.panel.querySelectorAll(".git-diff-mode").forEach((btn) => {
      const active = btn.dataset.mode === this.state.diffMode;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-pressed", active ? "true" : "false");
    });
  }

  toggleBranches() {
    const branchesEl = this.panel.querySelector("#git-branches");
    branchesEl.classList.toggle("hidden");
    if (!branchesEl.classList.contains("hidden")) {
      this.loadBranches();
    }
  }

  // A press in the panel while the person's account is turned off sends
  // nothing, here and in the methods below: the page's one card or notice says
  // why. The panel's own reads (refresh) get the refusal from the status store.
  async loadBranches() {
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const cwd = this.state.cwd || this.currentCwd;
    this.state.branchesCwd = cwd;
    // The panel has moved to another folder: neither the list nor an error of
    // this one belongs there. Nothing is handed back then.
    const stale = () => (this.state.cwd || this.currentCwd) !== cwd;
    try {
      const res = await fetch(
        `/api/git/branches?cwd=${encodeURIComponent(cwd)}`,
      );
      const data = await res.json();
      if (stale()) return;

      // The list from before stays, and the panel's line says why.
      if (!res.ok || data.error || !Array.isArray(data.branches)) {
        const error =
          res.ok && !data.error
            ? "The server's answer could not be read."
            : formatGitError(data, "The branches could not be read", res.status);
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }

      this.showCommitStatus("");
      this.state.branches.list = data.branches;
      this.state.branches.current = data.current || this.state.branches.current;
      this.renderBranches();
      return { ok: true };
    } catch (err) {
      if (stale()) return;
      console.error("Load branches error:", err);
      const error = "The branches could not be read: network error";
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  renderBranches() {
    const container = this.panel.querySelector("#git-branches");
    if (!this.state.branches.list) {
      container.innerHTML = "";
      return;
    }

    const cwd = this.state.branchesCwd;
    const html = this.state.branches.list
      .map((branch) => {
        const isCurrent = branch === this.state.branches.current;
        return `
        <div class="git-branch-item ${isCurrent ? "current" : ""}" data-branch="${this.escapeHtml(branch)}">
          <span class="git-branch-icon">${isCurrent ? "●" : "○"}</span>
          <span class="git-branch-name">${this.escapeHtml(branch)}</span>
        </div>
      `;
      })
      .join("");

    container.innerHTML = html || '<p class="muted">No branches</p>';

    // Add click handlers
    container
      .querySelectorAll(".git-branch-item:not(.current)")
      .forEach((el) => {
        el.addEventListener("click", () => {
          this.switchBranch(el.dataset.branch, cwd);
        });
      });
  }

  // `cwd`: the folder whose list the pressed row came from. Nothing is sent
  // once the panel has left it.
  async switchBranch(branch, cwd = this.state.cwd || this.currentCwd) {
    if (cwd !== (this.state.cwd || this.currentCwd)) return;
    if (branch === this.state.branches.current) return;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();

    let status = 0;
    try {
      const res = await fetch("/api/git/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, branch }),
      });
      status = res.status;

      const data = await res.json();

      if (data.error) {
        window.terminalManager?.showRefusalNotice?.({
          key: "git-checkout",
          title: "Couldn't switch branch",
          status,
          payload: data,
          message: formatGitCheckoutError(data),
        });
        return;
      }

      // It worked: a sentence that an earlier failure left is gone, here and
      // after the other actions that report nothing of their own.
      this.showCommitStatus("");
      // Refresh everything
      await this.refresh();
      // Hide the branch list, unless it is another folder's by now.
      if ((this.state.cwd || this.currentCwd) === cwd)
        this.panel.querySelector("#git-branches")?.classList.add("hidden");
      return { ok: true };
    } catch (err) {
      console.error("Switch branch error:", err);
      window.terminalManager?.showRefusalNotice?.({
        key: "git-checkout",
        title: "Couldn't switch branch",
        status,
        message: "The server's answer could not be read.",
        retry: () => this.switchBranch(branch, cwd),
      });
    }
  }

  async show(cwd) {
    // An explicit cwd arg still wins (existing call sites always pass the
    // active workspace's cwd); otherwise resolve the canonical LIVE cwd
    // (explorer path / active workspace) instead of trusting a stale DOM read.
    this.state.cwd =
      cwd ||
      window.terminalManager?.getGitCwd?.() ||
      document.getElementById("directory")?.value ||
      "~";
    this.currentCwd = this.state.cwd; // Keep backward compatibility
    this.panel.classList.remove("hidden");
    // Git opens with no row marked as selected (index -1) until the person
    // picks one, as the diff area then reads "Diff" with nothing in it. A row
    // still selected from before keeps its mark and gets its diff.
    this.state.selectedIndex = -1;
    await this.refresh();
    this.showListedSelectionDiff();
  }

  hide() {
    this.closeOverflowMenu();
    this.panel.classList.add("hidden");
    // In windowed mode the panel lives inside a SurfaceWindow that must
    // close with it (the in-panel × and Esc call hide() directly).
    window.terminalManager?.surfaceWindowManager?.close("git");
    window.terminalManager?.syncSurfaceButtonState?.();
  }

  toggle() {
    this.panel.classList.contains("hidden") ? this.show() : this.hide();
  }

  // ── ViewHost contract (IDE shell slice 5) ───────────────────────────────────
  // GitManager conforms to the ViewHost lifecycle so the live instance can be
  // re-hosted (its #git-panel moved into another container) without recreation.
  // The IDE sidebar SCM presentation is a separate re-skin (git-scm-view.js) that
  // reuses this instance's git OPERATIONS; these methods cover the legacy
  // floating-window / terminal-mode panel re-host. mount(container) moves the
  // panel element into the container + reveals it; unmount() returns it home +
  // hides it (model state lives in this.state, so a re-mount restores from it).
  mount(container) {
    if (!container || !this.panel) return;
    if (this.panel.parentElement !== container)
      container.appendChild(this.panel);
    this.panel.classList.remove("hidden");
  }

  unmount() {
    if (!this.panel) return;
    const home = document.getElementById("app");
    if (home && this.panel.parentElement !== home) home.appendChild(this.panel);
    this.panel.classList.add("hidden");
  }

  dispose() {
    this.unmount();
  }

  // The diff editor (#git-diff) is a CodeMirror MergeView that needs a measure
  // pass when its container resizes. Trigger a cheap re-measure on the live
  // view rather than re-fetching the whole diff over the network — the diff
  // CONTENT does not change on a layout resize, only the rendered geometry.
  // For a split MergeView the sub-editors are on .a/.b; for an inline
  // EditorView requestMeasure() is directly on the view.
  resize() {
    if (this.panel?.classList.contains("hidden")) return;
    const mv = this._mergeView;
    if (!mv) return;
    // EditorView (inline unified mode) exposes requestMeasure() directly.
    if (typeof mv.requestMeasure === "function") {
      mv.requestMeasure();
      return;
    }
    // MergeView (split mode) exposes .a and .b EditorViews.
    mv.a?.requestMeasure?.();
    mv.b?.requestMeasure?.();
  }

  async refresh() {
    // Resolve the cwd LIVE every call — explorer navigation / a committed
    // working-dir field change moves the canonical cwd AFTER this panel first
    // mounted, and trusting the cached state.cwd is exactly the stuck-cwd bug
    // (the old set-once guard). Falls back to the cached field only when no
    // live source is available (e.g. GitManager used standalone in a test).
    const tm = window.terminalManager;
    const liveCwd = tm?.getGitCwd?.();
    const cwd = liveCwd || this.state.cwd || this.currentCwd;
    if (!cwd) return;
    this.state.cwd = cwd;
    this.currentCwd = cwd;
    this.state.loading = true;

    // Monotonic generation guard: if a NEWER refresh() starts before this one's
    // network round trips land, this (now-stale) call must not clobber the
    // newer state it would otherwise overwrite.
    const generation = ++this._refreshGeneration;
    const stale = () => generation !== this._refreshGeneration;

    // The commit list, the stashes, the file timeline, the branches, the selected
    // file and its diff belong to one folder: another folder starts without them.
    if (this.state.historyCwd !== cwd) {
      this.state.historyCwd = cwd;
      this.state.commits = [];
      this.state.historyError = null;
      this.state.historyLoading = true;
      this.state.stashes = [];
      this.state.stashesError = null;
      this.state.branches = { current: "", list: null };
      this.state.branchesCwd = null;
      this.panel.querySelector("#git-branch").textContent = "";
      this.renderHistory();
      this.renderStashes();
      this.clearTimeline();
      this.renderBranches();
      this.state.selectedPath = null;
      this.state.selectedIndex = -1;
      this.state.selectedUntracked = false;
      this.state.selectedCommit = null;
      this.state.diffMode = "working";
      this.updateDiffModeUI();
      this.highlightSelectedFile();
      this.clearDiff();
      tm?.scmView?.clearBranches?.();
    }

    try {
      // Fetch status through the shared, deduping GitStatusStore instead of a
      // raw fetch. refreshStatus() force-refetches + repopulates the cache +
      // EMITS onChange (the IDE SCM view's subscriber re-renders from it) — the
      // same effect the old separate force-refresh call below used to produce
      // as a SECOND, redundant fetch; that call is gone (see below).
      const statusData = tm?.gitStatusStore
        ? await tm.gitStatusStore.refreshStatus(cwd)
        : await fetch(`/api/git/status?cwd=${encodeURIComponent(cwd)}`).then(
            (r) => r.json(),
          );
      if (stale()) return;
      // Status paths are relative to the repository's top folder git named,
      // also when the path calls cannot start there; see statusAbsPath().
      this.state.root = gitStatusTop(statusData);
      // The server could not tell where the path calls belong: no file place
      // is built from a guessed folder until a status without the flag.
      this.state.rootUnknown = gitStatusRootUnknown(statusData);
      // The file history asks only once the status of this folder is known.
      this.state.statusCwd = cwd;

      if (statusData.error) {
        this.renderStatusFailure(statusData, cwd);
        return;
      }
      this.state.error = null;
      this.state.notRepository = false;
      this.panel.classList.remove("git-no-repo");

      const prevSelectedPath = this.state.selectedPath;
      const prevDiffMode = this.state.diffMode;

      // groupStatusFiles (git-scm.js) splits into staged/changes/untracked
      // with VS Code semantics; sync state powers the push/pull header UI.
      this.state.files = groupStatusFiles(statusData.files);
      this.state.sync = {
        upstream: statusData.upstream || null,
        ahead: statusData.ahead || 0,
        behind: statusData.behind || 0,
      };
      this.state.branches.current = statusData.branch;

      this.panel.querySelector("#git-branch").textContent = statusData.branch;
      this.renderSyncState();
      this.renderFiles();
      // The status store emitted onChange BEFORE this method updated state,
      // so the IDE Source Control view may have rendered the previous cwd's
      // result; re-render it from the settled state (deduped by signature).
      tm?.scmView?.render?.();
      // An open list of branches is read once for a folder the panel came to:
      // the IDE's section, else the panel's own.
      if (
        this.state.branchesCwd !== cwd &&
        !tm?.scmView?.readShownBranches?.() &&
        !this.panel.classList.contains("hidden") &&
        !this.panel.querySelector("#git-branches").classList.contains("hidden")
      )
        void this.loadBranches();

      if (prevSelectedPath) {
        const allFiles = this.getAllFiles();
        const nextIndex = allFiles.findIndex(
          (f) => f.path === prevSelectedPath,
        );
        if (nextIndex !== -1) {
          this.state.selectedPath = prevSelectedPath;
          this.highlightSelectedFile();
          this.state.diffMode = prevDiffMode;
          this.updateDiffModeUI();
        }
      }
      if (
        this.state.rightView === "timeline" &&
        this.state.timelineCwd !== cwd
      ) {
        void this.showTimeline(this.state.selectedPath);
      }

      // Keep explorer git decorations in sync with the panel. The store's
      // refreshStatus() above already repopulated the cache + emitted
      // onChange, so this just re-derives decorations from the now-fresh
      // cache (no extra network call).
      if (tm) void tm.refreshExplorerDecorations();

      if (stale()) return;

      await this.loadHistory(cwd, stale);
      if (stale()) return;

      await this.loadStashes(cwd, stale);
    } catch (err) {
      console.error("Git refresh error:", err);
      // The history was never asked for: say so instead of loading for ever.
      if (!stale() && this.state.historyLoading) {
        this.state.historyLoading = false;
        this.state.historyError = "Failed to load history";
        this.renderHistory();
      }
    } finally {
      if (!stale()) this.state.loading = false;
    }
  }

  // Asks for the commit list of `cwd` and shows it, or why it could not be
  // read. An answer that a newer refresh() has overtaken is dropped.
  async loadHistory(cwd, stale) {
    let commits = [];
    let error = null;
    try {
      const res = await fetch(
        `/api/git/log?cwd=${encodeURIComponent(cwd)}&limit=30`,
      );
      const data = await res.json();
      if (!res.ok || data.error) {
        error = formatGitError(data, "Git log failed");
      } else if (Array.isArray(data.commits)) {
        commits = data.commits;
      } else {
        // An answer without a list says nothing about the history.
        error = "The server's answer could not be read.";
      }
    } catch (err) {
      console.error("Git history error:", err);
      error = "Failed to load history";
    }
    if (stale()) return;
    this.state.commits = commits;
    this.state.historyError = error;
    this.state.historyLoading = false;
    this.renderHistory();
  }

  // Asks for the stash list of `cwd` (pop/apply/drop UI lives in
  // #git-stashes) and shows it, or that it could not be read.
  async loadStashes(cwd, stale) {
    let stashes = [];
    let listId = null;
    let error = null;
    const unread = "The stashes could not be read.";
    try {
      const res = await fetch(`/api/git/stash?cwd=${encodeURIComponent(cwd)}`);
      const data = await res.json();
      if (!res.ok || data.error) {
        error = `${unread} ${formatGitError(data, "Git stash failed")}`;
      } else if (Array.isArray(data.stashes)) {
        stashes = data.stashes;
        listId = typeof data.listId === "string" ? data.listId : null;
      } else {
        // An answer without a list does not say that there are no stashes.
        error = `${unread} The server's answer could not be read.`;
      }
    } catch (err) {
      console.error("Git stash list error:", err);
      error = unread;
    }
    if (stale()) return;
    this.state.stashes = stashes;
    this.state.stashListId = listId;
    this.state.stashesError = error;
    this.renderStashes();
  }

  // The status probe failed. A folder outside any repository is a normal
  // state (calm empty state + "Choose folder"); anything else is a real error.
  // Either way the previous repository's files, history, stashes and branch
  // must not linger, and the branch slot stays empty instead of "not …".
  renderStatusFailure(statusData, cwd) {
    const notRepository = isNotRepositoryStatus(statusData);
    // The IDE source-control view shows this line as it is, so it is the
    // same plain sentence the classic panel shows, never a raw code.
    this.state.error = notRepository
      ? statusData.error
      : formatGitError(statusData, statusData.error || "Git status failed");
    this.state.notRepository = notRepository;
    this.state.files = { merge: [], staged: [], changes: [], untracked: [] };
    this.state.commits = [];
    // The history was not asked for, so it does not claim "No commits".
    this.state.historyError = notRepository ? null : this.state.error;
    this.state.historyLoading = false;
    this.state.stashes = [];
    this.state.stashesError = null;
    this.state.sync = { upstream: null, ahead: 0, behind: 0 };
    this.state.branches.current = "";
    this.state.selectedPath = null;
    this.state.selectedIndex = 0;
    this.closeOverflowMenu();
    this.panel.classList.toggle("git-no-repo", notRepository);
    this.panel.querySelector("#git-branch").textContent = "";
    this.panel.querySelector("#git-branches")?.classList.add("hidden");
    this.renderSyncState();
    this.renderStashes();
    this.renderHistory();
    this.clearDiff();
    this.panel.querySelector("#git-files").innerHTML = notRepository
      ? notRepositoryStateHtml(cwd, (t) => this.escapeHtml(t))
      : `<p class="error">${this.escapeHtml(this.state.error)}</p>`;
    window.lucide?.createIcons?.();
    window.terminalManager?.scmView?.render?.();
  }

  renderStatus(files) {
    const container = this.panel.querySelector("#git-files");
    if (files.length === 0) {
      container.innerHTML = '<p class="muted">No changes</p>';
      return;
    }

    container.innerHTML = files
      .map(
        (f) => `
      <div class="git-file" data-path="${f.path}">
        <span class="git-file-status ${this.statusClass(f.status)}">${f.status}</span>
        <span class="git-file-path">${f.path}</span>
        <button class="git-file-diff" title="View diff">diff</button>
        <button class="git-file-stage" title="Stage/Unstage">+/-</button>
      </div>
    `,
      )
      .join("");

    container.querySelectorAll(".git-file-diff").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const path = e.target.closest(".git-file").dataset.path;
        this.showDiff(path);
      });
    });

    container.querySelectorAll(".git-file-stage").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const el = e.target.closest(".git-file");
        const files = this.getAllFiles();
        const file = files[parseInt(el.dataset.index)];
        if (file) {
          this.toggleStage(file.path, file.staged);
        }
      });
    });
  }

  statusClass(status) {
    if (status.includes("M")) return "modified";
    if (status.includes("A")) return "added";
    if (status.includes("D")) return "deleted";
    if (status.includes("?")) return "untracked";
    return "";
  }

  getAllFiles() {
    // Order must match renderFiles() section order — row data-index points
    // into this list.
    return [
      ...(this.state.files.merge || []),
      ...this.state.files.staged,
      ...this.state.files.changes,
      ...(this.state.files.untracked || []),
    ];
  }

  renderFiles() {
    const container = this.panel.querySelector("#git-files");
    const sections = [
      {
        // Merge conflicts are read-only here (visibility only — accept
        // actions live in the IDE SCM view; the terminal is the mobile
        // resolve tool). Without this section a conflicted file, which the
        // server now classifies as section:"merge", would show NOWHERE in
        // the classic panel (pre-D3 it mis-showed under Staged).
        key: "merge",
        label: "Merge Conflicts",
        icon: "!",
        hideWhenEmpty: true,
        files: this.state.files.merge || [],
        groupAction: null,
        groupActionIcon: "",
        groupActionTitle: "",
      },
      {
        key: "staged",
        label: "Staged Changes",
        icon: "\u2713",
        files: this.state.files.staged,
        groupAction: "unstage-all",
        groupActionIcon: "minus",
        groupActionTitle: "Unstage all",
      },
      {
        key: "changes",
        label: "Changes",
        icon: "\u2022",
        files: this.state.files.changes,
        groupAction: "stage-all",
        groupActionIcon: "plus",
        groupActionTitle: "Stage all",
      },
      {
        key: "untracked",
        label: "Untracked",
        icon: "\u25cb",
        files: this.state.files.untracked || [],
        groupAction: "stage-all",
        groupActionIcon: "plus",
        groupActionTitle: "Stage all",
      },
    ];

    // Groups with files render first (in their usual order); empty groups
    // follow as one compact header line each. Row data-index is the row's
    // position in render order; file lookups go by path and row (see findFile()).
    let html = "";
    let rowIndex = 0;
    orderFileSections(sections).forEach((section) => {
      const files = section.files;
      const countLabel = `${files.length} ${files.length === 1 ? "file" : "files"}`;
      if (section.empty) {
        html += `
        <div class="git-file-group git-file-group-${section.key} is-empty">
          <div class="git-file-group-header">
            <span class="git-file-group-label">${section.label}</span>
            <span class="git-file-group-count" aria-label="${countLabel}">0</span>
          </div>
        </div>
      `;
        return;
      }
      const { html: treeHtml, nextIndex } = this.renderSectionTree(
        files,
        section,
        rowIndex,
      );
      rowIndex = nextIndex;

      html += `
        <div class="git-file-group git-file-group-${section.key}">
          <div class="git-file-group-header">
            <span class="git-file-group-icon ${section.key}" aria-hidden="true">${section.icon}</span>
            <span class="git-file-group-label">${section.label}</span>
            <span class="git-file-group-count" aria-label="${countLabel}">${files.length}</span>
            ${
              section.groupAction
                ? `<button type="button" class="git-group-action" data-group="${section.key}" data-group-action="${section.groupAction}" title="${section.groupActionTitle}" aria-label="${section.groupActionTitle}"><i data-lucide="${section.groupActionIcon}" aria-hidden="true"></i><span class="git-group-action-label" aria-hidden="true">${section.groupActionTitle}</span></button>`
                : ""
            }
          </div>
          <div class="git-file-group-items" role="list" aria-label="${section.label}">
            ${treeHtml}
          </div>
        </div>
      `;
    });

    if (this.getAllFiles().length === 0) {
      html = '<p class="muted centered">No changes</p>';
    }

    container.innerHTML = html;
    // Row and group actions are lucide placeholders; hydrate just this list.
    try {
      window.lucide?.createIcons?.({ root: container });
    } catch {
      // icons are decorative; buttons keep their aria-labels
    }

    // Keep the selection when its file is still listed; otherwise fall back
    // to the first rendered row (highlightSelectedFile picks it by index),
    // unless no row was selected since Git opened (index -1).
    if (!this.findFile(this.state.selectedPath)) {
      this.state.selectedPath = null;
      this.state.selectedIndex = Math.min(this.state.selectedIndex, 0);
    }
    this.highlightSelectedFile();

    container.querySelectorAll(".git-tree-folder").forEach((el) => {
      const toggleFolder = () => {
        const key = el.dataset.folderKey;
        if (!key) return;
        if (this.state.collapsedFolders.has(key)) {
          this.state.collapsedFolders.delete(key);
        } else {
          this.state.collapsedFolders.add(key);
        }
        this.renderFiles();
        container
          .querySelector(
            `.git-tree-folder[data-folder-key="${CSS.escape(key)}"]`,
          )
          ?.focus();
      };
      el.addEventListener("click", toggleFolder);
      el.addEventListener("keydown", (e) => {
        if (e.key !== "Enter" && e.key !== " ") return;
        e.preventDefault();
        e.stopPropagation();
        toggleFolder();
      });
    });

    // Add event listeners
    container.querySelectorAll(".git-file").forEach((el) => {
      el.addEventListener("click", (e) => {
        // By path and kind: a staged deletion and a new file at its path are
        // two rows with one path.
        const file =
          this.getAllFiles().find(
            (f) =>
              f.path === el.dataset.path &&
              (statusLetter(f) === "U") === (el.dataset.untracked === "true"),
          ) || null;

        // Action buttons hold lucide SVGs: match the button, not the target.
        const action = e.target.closest?.(
          ".git-file-stage, .git-file-open, .git-file-discard",
        );
        if (action?.classList.contains("git-file-stage")) {
          this.toggleStage(el.dataset.path, file?.staged);
          return;
        }

        if (action?.classList.contains("git-file-open")) {
          const abs = this.statusAbsPath(el.dataset.path);
          if (!abs) notifyGitTopUnknown();
          else window.terminalManager?.openFileInEditor?.(abs);
          return;
        }

        if (action?.classList.contains("git-file-discard")) {
          this.discardFile(file || { path: el.dataset.path });
          return;
        }

        this.activateFileRow(el);
      });
      // Keyboard: Enter opens the row like a click; focusing a row selects
      // it so Space (stage) and j/k continue from there.
      el.addEventListener("keydown", (e) => {
        if (e.target !== el || e.key !== "Enter") return;
        e.preventDefault();
        e.stopPropagation();
        this.activateFileRow(el);
      });
      el.addEventListener("focus", () => {
        if (this.isSelectedRow(el)) return;
        this.state.selectedIndex = parseInt(el.dataset.index, 10);
        this.selectRow(el);
        this.highlightSelectedFile();
      });
    });

    container.querySelectorAll(".git-group-action").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        e.stopPropagation();
        const group = btn.dataset.group;
        const action = btn.dataset.groupAction;
        const files = this.state.files[group] || [];
        if (files.length === 0) return;
        this.stagePaths(
          files.map((f) => f.path),
          action === "unstage-all",
        );
      });
    });
  }

  // Select a file row and open it in the right pane (diff or timeline). On a
  // one-column layout the diff sits below the file list, so bring it into
  // view — otherwise a tap on a phone seems to do nothing.
  activateFileRow(el) {
    this.state.selectedIndex = parseInt(el.dataset.index, 10);
    this.selectRow(el);
    this.highlightSelectedFile();
    if (this.state.rightView === "timeline") {
      this.showTimeline(el.dataset.path);
    } else {
      this.showSelectedDiff();
    }
    if (this.isSingleColumnLayout()) {
      this.panel
        .querySelector(".git-diff-header")
        ?.scrollIntoView({
          block: "start",
          behavior: globalThis.ReducedMotion?.pageScrollBehavior?.() || "smooth",
        });
    }
  }

  renderSyncState() {
    const el = this.panel.querySelector("#git-sync-label");
    if (!el) return;
    const sync = this.state.sync || { ahead: 0, behind: 0, upstream: null };
    el.textContent = syncLabel(sync.ahead, sync.behind);
    // Pull only makes sense with an upstream; Push without one publishes the
    // branch (-u origin <branch>), VS Code-style. The inline buttons and the
    // overflow menu items carry the same data-git-op.
    // Per-user isolation (slice I12): Pull, Push and Fetch disabled with the
    // plain sentence as their hint when the status lists network git.
    const networkUnavailable =
      window.AccessDenied?.describeUnavailableSurface?.("git")?.text || "";
    for (const action of gitSyncActions(sync, { networkUnavailable })) {
      this.panel
        .querySelectorAll(`[data-git-op="${action.op}"]`)
        .forEach((btn) => {
          btn.disabled = action.disabled;
          btn.setAttribute("title", action.title);
          if (btn.classList.contains("git-overflow-item")) {
            const label = btn.querySelector(".git-overflow-label");
            if (label) label.textContent = action.label;
          } else {
            btn.setAttribute("aria-label", action.label);
          }
        });
    }
  }

  // This and the panel's other actions below return { ok, error? } with the
  // sentence of the status line, for the IDE Source Control view, which has a
  // line of its own; nothing when nothing was done (the person answered no).
  async syncAction(op) {
    const btn = this.panel.querySelector(`#git-${op}-btn`);
    if (btn?.disabled) return;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    if (op !== "stash") {
      const unavailable =
        window.AccessDenied?.describeUnavailableSurface?.("git")?.text;
      if (unavailable) {
        this.showCommitStatus(unavailable, "error");
        return { ok: false, error: unavailable };
      }
    }
    const menuItem = this.panel.querySelector(
      `.git-overflow-item[data-git-op="${op}"]`,
    );
    const cwd = this.state.cwd || this.currentCwd;
    const body = { cwd };
    if (op === "push" && !this.state.sync?.upstream) {
      body.setUpstream = true;
      body.remote = "origin";
      body.branch = this.state.branches.current;
    }
    if (btn) btn.disabled = true;
    if (menuItem) menuItem.disabled = true;
    try {
      const res = await fetch(`/api/git/${op}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const data = await res.json();
      if (data.error) {
        const error = formatGitError(
          data,
          `${op[0].toUpperCase()}${op.slice(1)} failed`,
        );
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }
      this.showCommitStatus(
        `${op[0].toUpperCase()}${op.slice(1)} done`,
        "success",
      );
      await this.refresh();
      return { ok: true };
    } catch (err) {
      console.error(`Git ${op} error:`, err);
      const error = `${op} failed: network error`;
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    } finally {
      if (btn) btn.disabled = false;
      if (menuItem) menuItem.disabled = false;
      this.renderSyncState();
    }
  }

  async stashPush() {
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const message = window.prompt("Stash message (optional):");
    if (message === null) return; // cancelled
    const cwd = this.state.cwd || this.currentCwd;
    try {
      const res = await fetch("/api/git/stash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          action: "push",
          message: message.trim() || undefined,
        }),
      });
      const data = await res.json();
      if (data.error) {
        const error = formatGitError(data, "Stash failed");
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }
      this.showCommitStatus("Stashed", "success");
      await this.refresh();
      return { ok: true };
    } catch (err) {
      console.error("Stash error:", err);
      const error = "Stash failed: network error";
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  // `listId`: the list whose row was pressed. When the stashes changed since
  // (an agent in the same repository), the server does nothing and answers 409.
  async stashAction(action, index, listId = null) {
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    if (
      action === "drop" &&
      window.terminalManager?.confirmDestructive !== false &&
      !window.confirm("Drop this stash? This cannot be undone.")
    ) {
      return;
    }
    const cwd = this.state.cwd || this.currentCwd;
    try {
      const res = await fetch("/api/git/stash", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          action,
          index,
          ...(listId ? { listId } : {}),
        }),
      });
      const data = await res.json();
      if (data.error) {
        let error = formatGitError(data, "Stash failed");
        if (data.reason === "stash_list_changed") {
          await this.refresh();
          error = "The stashes changed in the meantime, so nothing was done. Look at the list again and choose once more.";
        }
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }
      this.showCommitStatus("");
      await this.refresh();
      return { ok: true };
    } catch (err) {
      console.error("Stash action error:", err);
      const error = "Stash failed: network error";
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  renderStashes() {
    const container = this.panel.querySelector("#git-stashes");
    if (!container) return;
    if (this.state.stashesError) {
      container.innerHTML = `<p class="error">${this.escapeHtml(this.state.stashesError)}</p>`;
      return;
    }
    const stashes = this.state.stashes || [];
    const listId = this.state.stashListId || null;
    if (stashes.length === 0) {
      container.innerHTML = "";
      return;
    }
    const rows = stashes
      .map(
        (s) => `
      <div class="git-stash-item" data-index="${s.index}">
        <span class="git-stash-icon" title="Stash">${"≡"}</span>
        <span class="git-stash-msg" title="${this.escapeHtml(s.message)}">${this.escapeHtml(s.message)}</span>
        <button class="git-stash-action" data-action="apply" title="Apply (keep stash)">apply</button>
        <button class="git-stash-action" data-action="pop" title="Pop (apply + drop)">pop</button>
        <button class="git-stash-action git-stash-drop" data-action="drop" title="Drop">${"×"}</button>
      </div>`,
      )
      .join("");
    container.innerHTML = `<div class="git-stash-header">Stashes (${stashes.length})</div>${rows}`;

    container.querySelectorAll(".git-stash-action").forEach((btn) => {
      btn.addEventListener("click", (e) => {
        const item = e.target.closest(".git-stash-item");
        const index = parseInt(item.dataset.index, 10);
        this.stashAction(e.target.dataset.action, index, listId);
      });
    });
  }

  async stagePaths(paths, unstage) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const failed = unstage ? "Unstage failed" : "Stage failed";
    try {
      const cwd = this.state.cwd || this.currentCwd;
      const res = await fetch(unstage ? "/api/git/unstage" : "/api/git/stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, paths, ...gitTopBody(seenTop) }),
      });
      const data = await res.json();
      if (data.error) {
        const error = formatGitError(data, failed);
        this.showCommitStatus(error, "error");
        if (isGitTopChanged(data)) await this.refresh();
        return { ok: false, error };
      }
      this.showCommitStatus("");
      await this.refresh();
      this.showListedSelectionDiff();
      return { ok: true };
    } catch (err) {
      console.error("Stage paths error:", err);
      const error = `${failed}: network error`;
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  async discardFile(file) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const untracked = statusLetter(file) === "U";
    const question = untracked
      ? `Delete untracked file ${file.path}?`
      : `Discard changes to ${file.path}? This cannot be undone.`;
    if (
      window.terminalManager?.confirmDestructive !== false &&
      !window.confirm(question)
    ) {
      return;
    }
    try {
      const cwd = this.state.cwd || this.currentCwd;
      const res = await fetch("/api/git/discard", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          paths: [file.path],
          confirm: true,
          // A staged deletion and a new file at its path are two rows with one
          // path; this says that the untracked one is meant.
          ...(untracked ? { untracked: true } : {}),
          ...gitTopBody(seenTop),
        }),
      });
      const data = await res.json();
      if (data.error) {
        let error = formatGitError(data, "Discard failed");
        // The row was of a list that is no longer right: it is read first.
        const stale = data.reason === "nothing_to_discard";
        if (stale) {
          await this.refresh();
          error += " The list was read again.";
        }
        this.showCommitStatus(error, "error");
        // Some files may be removed or restored already: the list is read
        // again, and the sentence does not wait for it.
        if (!stale) void this.refresh();
        return { ok: false, error };
      }
      // Silent, unless something is still on the disk.
      const note = discardKeptNote(data.kept);
      this.showCommitStatus(note);
      if (this.state.selectedPath === file.path) {
        this.state.selectedPath = null;
      }
      await this.refresh();
      return note ? { ok: true, note } : { ok: true };
    } catch (err) {
      console.error("Discard error:", err);
      const error = "Discard failed: network error";
      this.showCommitStatus(error, "error");
      void this.refresh();
      return { ok: false, error };
    }
  }

  // Resolves a merge conflict for `path` (Track D slice D3): a CLIENT-side
  // transform of the working file's conflict markers — no new broker argv
  // surface. Fetch the working content → resolveConflicts() (pure parser,
  // web/merge-conflicts.js) picks ours/theirs/both → write back through the
  // EXISTING mtime-guarded PUT /api/files/content (atomic, mapped-uid,
  // audited there as file.write) → stage the resolved path through the new
  // POST /api/git/resolve-stage (writes the explicit merge.resolve audit row).
  // mode: "ours" | "theirs" | "both". Returns { ok, error? }; never throws.
  async resolveConflict(path, mode) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    if (window.AccessDenied?.callerAccountOff?.()) {
      window.terminalManager?.explainAccountOff?.();
      return { ok: false, error: window.AccessDenied.accountOffNotice().body };
    }
    const cwd = this.state.cwd || this.currentCwd;
    const abs = this.statusAbsPath(path);
    if (!abs) {
      notifyGitTopUnknown();
      return { ok: false, error: GIT_TOP_UNKNOWN_NOTICE };
    }
    try {
      const getRes = await fetch(
        `/api/files/content?path=${encodeURIComponent(abs)}`,
      );
      const getData = await getRes.json().catch(() => ({}));
      if (!getRes.ok || typeof getData.content !== "string") {
        const error = formatGitError(
          getData,
          "Could not read the conflicted file",
        );
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }

      const resolver = window.MergeConflicts?.resolveConflicts;
      const resolved = resolver ? resolver(getData.content, mode) : null;
      if (!resolved || !resolved.ok) {
        const message =
          resolved?.message ||
          "This conflict cannot be resolved with a button. Open the file and resolve it by hand.";
        this.showCommitStatus(message, "error");
        return { ok: false, error: message };
      }

      const putRes = await fetch("/api/files/content", {
        method: "PUT",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          path: abs,
          content: resolved.content,
          expectedMtimeMs: getData.mtimeMs,
        }),
      });
      const putData = await putRes.json().catch(() => ({}));
      if (!putRes.ok) {
        const fallback =
          putData?.reason === "mtime_conflict"
            ? "File changed on disk since it was opened — reload and try again"
            : "Failed to save the resolved file";
        const error = formatGitError(putData, fallback);
        this.showCommitStatus(error, "error");
        return { ok: false, error };
      }

      const stageRes = await fetch("/api/git/resolve-stage", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          paths: [path],
          resolution: mode,
          ...gitTopBody(seenTop),
        }),
      });
      const stageData = await stageRes.json().catch(() => ({}));
      if (!stageRes.ok) {
        const error = formatGitError(
          stageData,
          "Resolved file saved, but staging failed",
        );
        this.showCommitStatus(error, "error");
        if (isGitTopChanged(stageData)) await this.refresh();
        return { ok: false, error };
      }

      this.showCommitStatus("Resolved", "success");
      if (this.state.selectedPath === path) {
        this.state.selectedPath = null;
      }
      await this.refresh();
      return { ok: true };
    } catch (err) {
      console.error("Resolve conflict error:", err);
      const error = "Resolve failed: network error";
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  renderSectionTree(files, section, startIndex) {
    if (files.length === 0) {
      return {
        html: '<p class="muted centered">No files</p>',
        nextIndex: startIndex,
      };
    }

    const root = this.buildFileTree(files);
    const rendered = this.renderTreeNode(root, section.key, 0, startIndex);
    return { html: rendered.html, nextIndex: rendered.nextIndex };
  }

  // Compact folders (single-child chains render as one "a/b" node) keep deep
  // paths from eating the row width; see buildFileTree in git-scm.js.
  buildFileTree(files) {
    return buildFileTree(files, { compact: true });
  }

  renderTreeNode(node, sectionKey, depth, startIndex) {
    let html = "";
    let index = startIndex;

    const folders = Array.from(node.folders?.values?.() || []).sort((a, b) =>
      a.name.localeCompare(b.name),
    );
    folders.forEach((folder) => {
      const folderKey = `${sectionKey}:${folder.fullPath}`;
      const collapsed = this.state.collapsedFolders.has(folderKey);
      html += `
        <div class="git-tree-folder" data-node-type="folder" data-folder-key="${this.escapeHtml(folderKey)}" role="button" tabindex="0" aria-expanded="${collapsed ? "false" : "true"}" style="--tree-depth:${depth}">
          <span class="git-tree-chevron" aria-hidden="true">${collapsed ? "\u25b8" : "\u25be"}</span>
          <span class="git-tree-folder-name" title="${this.escapeHtml(folder.fullPath)}">${this.escapeHtml(folder.name)}</span>
        </div>
      `;
      if (!collapsed) {
        const rendered = this.renderTreeNode(
          folder,
          sectionKey,
          depth + 1,
          index,
        );
        html += rendered.html;
        index = rendered.nextIndex;
      }
    });

    const files = [...(node.files || [])].sort((a, b) =>
      a.path.localeCompare(b.path),
    );
    files.forEach((file) => {
      const { name: fileName, dir } = splitRepoPath(file.path);
      const letter = statusLetter(file);
      const isSelected =
        this.state.selectedPath === file.path &&
        this.state.selectedUntracked === (letter === "U");
      const colorClass = statusClass(letter);
      const discardTitle =
        letter === "U" ? "Delete untracked file" : "Discard changes";
      const stageTitle = file.staged ? "Unstage" : "Stage";
      const pathAttr = this.escapeHtml(file.path);
      html += `
        <div class="git-file ${isSelected ? "selected" : ""}" role="listitem" tabindex="0" aria-label="${this.escapeHtml(fileName)}, ${statusWord(letter)}${dir ? `, in ${this.escapeHtml(dir)}` : ""}" data-path="${pathAttr}" data-untracked="${letter === "U"}" data-index="${index}" style="--tree-depth:${depth}">
          <span class="git-file-label" title="${pathAttr}">
            <span class="git-file-path ${colorClass}">${this.escapeHtml(fileName || file.path)}</span>
            ${dir ? `<span class="git-file-dir">${this.escapeHtml(dir)}</span>` : ""}
          </span>
          <div class="git-file-actions">
            <button type="button" class="git-file-open" title="Open file" aria-label="Open ${this.escapeHtml(fileName)}"><i data-lucide="file-symlink" aria-hidden="true"></i></button>
            <button type="button" class="git-file-discard" title="${discardTitle}" aria-label="${discardTitle}: ${this.escapeHtml(fileName)}"><i data-lucide="undo-2" aria-hidden="true"></i></button>
            <button type="button" class="git-file-stage" title="${stageTitle}" aria-label="${stageTitle} ${this.escapeHtml(fileName)}"><i data-lucide="${file.staged ? "minus" : "plus"}" aria-hidden="true"></i></button>
          </div>
          <span class="git-file-status ${colorClass}">${this.escapeHtml(letter)}</span>
        </div>
      `;
      index++;
    });

    return { html, nextIndex: index };
  }

  getStatusGlyph(file) {
    if (file.stagedStatus) return file.stagedStatus;
    if (file.unstagedStatus) return file.unstagedStatus;
    if (file.status) return file.status;
    return "?";
  }

  truncatePath(path, maxLen = 30) {
    if (path.length <= maxLen) return path;
    return "..." + path.slice(-maxLen + 3);
  }

  // Empties the diff pane, as before a file is chosen; a diff still on its way
  // is dropped when it comes.
  clearDiff() {
    this._diffRequest += 1;
    const diffTitle = this.panel.querySelector("#git-diff-title");
    if (diffTitle) diffTitle.textContent = "Diff";
    const diffEl = this.panel.querySelector("#git-diff");
    if (diffEl) {
      diffEl.innerHTML = "";
      // Without a file the timeline view has no diff pane (updateRightViewUI).
      diffEl.classList.toggle("hidden", this.state.rightView === "timeline");
    }
    this._mergeView?.destroy?.();
    this._mergeView = null;
  }

  async showDiff(path) {
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const request = ++this._diffRequest;
    const mode = this.state.diffMode || "working";
    this.state.selectedPath = path || this.state.selectedPath;
    const resolvedPath = path || this.state.selectedPath;
    const titlePath = resolvedPath || "Diff";
    const modeLabel =
      mode === "staged"
        ? "Staged"
        : mode === "commit"
          ? "Commit"
          : "Working Tree";
    this.panel.querySelector("#git-diff-title").textContent =
      `${titlePath} (${modeLabel})`;
    this.panel.querySelector("#git-diff").innerHTML =
      '<p class="muted">Loading...</p>';

    // Whole-commit view (no file selected) stays a raw patch — the merge
    // editor compares exactly one file.
    if (!resolvedPath || (mode === "commit" && !this.state.selectedCommit)) {
      await this.showPatchDiff(resolvedPath);
      return;
    }

    try {
      const file = this.findFile(resolvedPath) || {
        path: resolvedPath,
      };
      const sources = diffSources(mode, file, this.state.selectedCommit);
      const [original, modified] = await Promise.all([
        // The older side of a first commit, or of a repository without one.
        this.fetchDiffSource(sources.original, resolvedPath, {
          noCommitIsEmpty: mode !== "conflict",
        }),
        this.fetchDiffSource(sources.modified, resolvedPath),
      ]);
      // Another diff or another folder is shown by now.
      if (request !== this._diffRequest) return;
      if (original === null || modified === null) {
        // Binary/unreadable on either side — the unified patch still renders,
        // or says why it cannot.
        await this.showPatchDiff(resolvedPath);
        return;
      }
      await this.renderMergeDiff(original, modified, resolvedPath);
    } catch (err) {
      if (request !== this._diffRequest) return;
      console.warn("Merge diff failed, falling back to patch:", err);
      await this.showPatchDiff(resolvedPath);
    }
  }

  // Legacy unified-patch rendering (diff2html / plain text) — fallback path.
  async showPatchDiff(path) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    const request = this._diffRequest;
    try {
      const cwd = this.state.cwd || this.currentCwd;
      const mode = this.state.diffMode || "working";
      const params = new URLSearchParams({ cwd });
      if (path) {
        params.set("path", path);
        withGitTopParam(params, seenTop);
      }
      if (mode === "staged") {
        params.set("staged", "1");
      } else if (mode === "commit" && this.state.selectedCommit) {
        params.set("commit", this.state.selectedCommit);
      }

      const res = await fetch(`/api/git/diff?${params.toString()}`);
      const data = await res.json();
      if (request !== this._diffRequest) return;

      if (data.error) {
        // formatGitError adds the server's reason (a refused path call says
        // why in `message`), which the bare `error` would leave out.
        this.panel.querySelector("#git-diff").innerHTML =
          `<p class="error">${this.escapeHtml(formatGitError(data, "Git diff failed"))}</p>`;
        if (isGitTopChanged(data)) void this.refresh();
        return;
      }

      this.showDiffContent(data.diff, path || "");
    } catch (err) {
      if (request !== this._diffRequest) return;
      console.error("Diff error:", err);
      this.panel.querySelector("#git-diff").innerHTML =
        '<p class="error">Failed to load diff</p>';
    }
  }

  // The file path of a path the status listed: joined to the repository's
  // top folder git named, which git status paths are relative to
  // (gitTopFilePath in git-scm.js), or to the panel's folder when that top is
  // not known. The file routes decide whether the person may open it. null
  // when the status could not tell the top folder (rootUnknown): no guess.
  statusAbsPath(relPath) {
    if (this.state.rootUnknown) return null;
    return gitTopFilePath(
      this.state.cwd || this.currentCwd || "",
      relPath,
      this.state.root,
    );
  }

  // Resolves a diffSources() descriptor to document text: "" only when the
  // answer says that the file is not there (gitShowSide and gitDiskSide in
  // git-error.js decide that). null = anything else that is no text (binary, too
  // large, a submodule, a folder, a refusal) → caller falls back to the patch
  // view, which says why when git has no diff either.
  async fetchDiffSource(source, relPath, options) {
    if (source.kind === "empty") return "";
    let side;
    if (source.kind === "worktree") {
      const abs = this.statusAbsPath(relPath);
      if (!abs) {
        notifyGitTopUnknown();
        return null;
      }
      let answer = null;
      try {
        const res = await fetch(
          `/api/files/content?path=${encodeURIComponent(abs)}`,
        );
        answer = { status: res.status, body: await res.json().catch(() => null) };
      } catch (err) {
        console.error("Diff side read error:", err);
      }
      side = gitDiskSide(answer);
    } else {
      side = await this.fetchRevisionContent(source.ref, relPath, options);
    }
    return side.error ? null : side.text;
  }

  getDiffLayout() {
    // Narrow screens always get the inline diff; otherwise the persisted
    // preference (settings KV, phase 1) decides.
    if (window.innerWidth < 768) return "inline";
    return (
      window.terminalManager?.settingsStore?.get("git.diffMode", "split") ||
      "split"
    );
  }

  async renderMergeDiff(original, modified, relPath) {
    const container = this.panel.querySelector("#git-diff");
    // The first diff waits for the editor's code.
    const request = this._diffRequest;
    this.cm ||= await import("/vendor/codemirror.js");
    if (request !== this._diffRequest) return;
    this._mergeView?.destroy?.();
    this._mergeView = null;
    this._mergeView = await this.buildMergeView(
      container,
      original,
      modified,
      relPath,
    );
  }

  // Render a merge diff into an editor TAB body (IDE slice 4). Returns the view
  // so the tab controller can keep it; reuses the exact CodeMirror machinery as
  // the git panel diff. Each call owns its own view (no shared _mergeView).
  async renderMergeDiffInto(container, original, modified, relPath) {
    return this.buildMergeView(container, original, modified, relPath);
  }

  // Shared merge-view builder (git panel + editor tab). Reads the diff-layout
  // preference (split vs inline). Returns the live view/MergeView.
  async buildMergeView(container, original, modified, relPath) {
    this.cm ||= await import("/vendor/codemirror.js");
    if (!container) return null;
    container.innerHTML = "";

    const langName = window.FileEditorModule?.detectEditorLanguage?.(relPath);
    const langExt =
      langName && typeof this.cm[langName] === "function"
        ? [this.cm[langName]()]
        : [];
    const shared = [
      this.cm.EditorView.editable.of(false),
      this.cm.EditorState.readOnly.of(true),
      this.cm.oneDark,
      ...langExt,
    ];

    if (this.getDiffLayout() === "inline") {
      return new this.cm.EditorView({
        doc: modified,
        extensions: [
          ...shared,
          this.cm.unifiedMergeView({
            original,
            mergeControls: false,
            collapseUnchanged: { margin: 3, minSize: 4 },
          }),
        ],
        parent: container,
      });
    }

    return new this.cm.MergeView({
      a: { doc: original, extensions: shared },
      b: { doc: modified, extensions: shared },
      parent: container,
      collapseUnchanged: { margin: 3, minSize: 4 },
    });
  }

  // Empties the timeline; an answer still on its way is dropped when it comes.
  clearTimeline() {
    this._timelineRequest += 1;
    this.state.timelineEntries = [];
    this.state.timelinePath = null;
    this.state.timelineCwd = null;
    const container = this.panel.querySelector("#git-timeline");
    if (container) {
      container.innerHTML =
        '<p class="muted centered">Select a file to see its history</p>';
    }
  }

  // Per-file timeline: lists the commit history of the selected file and lets
  // the user diff any revision against its previous revision (root commit ->
  // empty tree). Reuses renderMergeDiff for the diff itself.
  async showTimeline(path) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const container = this.panel.querySelector("#git-timeline");
    if (!container) return;
    const resolvedPath = path || this.state.selectedPath;

    if (!resolvedPath) {
      this.clearTimeline();
      return;
    }
    const cwd = this.state.cwd || this.currentCwd;
    const request = ++this._timelineRequest;
    this.state.timelineCwd = cwd;

    // The status could not tell the top folder: say so in place, ask nothing.
    if (this.state.rootUnknown) {
      this.state.timelineEntries = [];
      this.state.timelinePath = null;
      container.innerHTML = `<p class="muted centered">${this.escapeHtml(GIT_TOP_UNKNOWN_NOTICE)}</p>`;
      return;
    }

    container.innerHTML = '<p class="muted centered">Loading history…</p>';
    try {
      const params = new URLSearchParams({
        cwd,
        path: resolvedPath,
        limit: window.GitTimeline.TIMELINE_LIMIT,
      });
      withGitTopParam(params, seenTop);
      const res = await fetch(`/api/git/log?${params.toString()}`);
      const data = await res.json();
      // Another file or another folder is shown by now.
      if (request !== this._timelineRequest) return;
      if (data.error) {
        container.innerHTML = `<p class="error">${this.escapeHtml(formatGitError(data, "Git log failed"))}</p>`;
        if (isGitTopChanged(data)) void this.refresh();
        return;
      }
      // An answer without a list says nothing about the file's history.
      if (!Array.isArray(data.commits)) {
        container.innerHTML =
          '<p class="error">The server\'s answer could not be read.</p>';
        return;
      }
      const entries = window.GitTimeline.buildTimelineEntries(data.commits);
      this.state.timelineEntries = entries;
      this.state.timelinePath = resolvedPath;
      this.renderTimeline(resolvedPath);
    } catch (err) {
      if (request !== this._timelineRequest) return;
      console.error("Timeline error:", err);
      container.innerHTML = '<p class="error">Failed to load history</p>';
    }
  }

  renderTimeline(path) {
    const container = this.panel.querySelector("#git-timeline");
    if (!container) return;
    const entries = this.state.timelineEntries || [];

    if (entries.length === 0) {
      container.innerHTML =
        '<p class="muted centered">No commit history for this file</p>';
      return;
    }

    const rows = entries
      .map(
        (e, i) => `
      <div class="git-timeline-row" data-index="${i}" title="${this.escapeHtml(e.message)}">
        <span class="git-timeline-hash">${this.escapeHtml(e.shortHash)}</span>
        <span class="git-timeline-message">${this.escapeHtml(this.truncateMessage(e.message))}</span>
        <span class="git-timeline-meta">${this.escapeHtml(e.author)} · ${this.escapeHtml(e.relativeDate)}</span>
      </div>`,
      )
      .join("");
    container.innerHTML = `<div class="git-timeline-path">${this.escapeHtml(path)}</div>${rows}`;

    container.querySelectorAll(".git-timeline-row").forEach((el) => {
      el.addEventListener("click", () => {
        container
          .querySelectorAll(".git-timeline-row")
          .forEach((r) => r.classList.remove("selected"));
        el.classList.add("selected");
        this.showTimelineDiff(parseInt(el.dataset.index, 10));
      });
    });
  }

  async showTimelineDiff(index) {
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const entries = this.state.timelineEntries || [];
    const entry = entries[index];
    const path = this.state.timelinePath || this.state.selectedPath;
    if (!entry || !path) return;

    // IDE mode (slice 5): open the revision diff as a commit-mode EDITOR TAB
    // (keyed on the commit sha) instead of the legacy in-panel #git-diff pane.
    const tm = window.terminalManager;
    if (tm?.isIdeModeActive?.() && tm.openDiffTab) {
      tm.openDiffTab({
        relPath: path,
        mode: "commit",
        cwd: this.state.cwd || this.currentCwd,
        commit: entry.hash || entry.shortHash,
        title: `${path} @ ${entry.shortHash}`,
      });
      return;
    }

    const request = ++this._diffRequest;
    const diffEl = this.panel.querySelector("#git-diff");
    if (diffEl) diffEl.classList.remove("hidden");
    diffEl.innerHTML = '<p class="muted">Loading…</p>';
    this.panel.querySelector("#git-diff-title").textContent =
      `${path} @ ${entry.shortHash}`;

    // prevCommit = next-older revision of THIS file (undefined for the last
    // row, which is compared with the commit's parent).
    const prevEntry = entries[index + 1];
    const { ref, prevRef } = window.GitTimeline.revPairForCommit(entry, prevEntry);

    try {
      const [original, modified] = await Promise.all([
        this.fetchRevisionContent(prevRef, path, { noCommitIsEmpty: !prevEntry }),
        this.fetchRevisionContent(ref, path),
      ]);
      if (request !== this._diffRequest) return;
      const error = original.error || modified.error;
      if (error) {
        diffEl.innerHTML = `<p class="error">${this.escapeHtml(error)}</p>`;
        return;
      }
      await this.renderMergeDiff(original.text, modified.text, path);
    } catch (err) {
      if (request !== this._diffRequest) return;
      console.error("Timeline diff error:", err);
      diffEl.innerHTML = '<p class="error">Failed to load revision diff</p>';
    }
  }

  // One side of a diff via /api/git/show: { text }, or { error } with the
  // sentence to show (gitShowSide in git-error.js, which takes `options`).
  async fetchRevisionContent(ref, relPath, options) {
    let answer = null;
    try {
      const cwd = this.state.cwd || this.currentCwd;
      const params = new URLSearchParams({ cwd, commit: ref, path: relPath });
      const res = await fetch(`/api/git/show?${params.toString()}`);
      answer = { status: res.status, body: await res.json().catch(() => null) };
    } catch (err) {
      console.error("Revision read error:", err);
    }
    return gitShowSide(answer, options);
  }

  async toggleStage(path, isCurrentlyStaged) {
    // The top folder of the status this path was listed by, read here before
    // any wait: a status that arrives meanwhile must not change it (gitTopBody).
    const seenTop = this.state.root;
    if (window.AccessDenied?.callerAccountOff?.())
      return window.terminalManager?.explainAccountOff?.();
    const failed = isCurrentlyStaged ? "Unstage failed" : "Stage failed";
    try {
      const cwd = this.state.cwd || this.currentCwd;
      const endpoint = isCurrentlyStaged
        ? "/api/git/unstage"
        : "/api/git/stage";
      const res = await fetch(endpoint, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          cwd,
          paths: [path],
          ...gitTopBody(seenTop),
        }),
      });

      const data = await res.json();

      if (data.error) {
        console.error("Stage/unstage error:", data.error);
        // The same line stagePaths() shows, so a refused call says why.
        const error = formatGitError(data, failed);
        this.showCommitStatus(error, "error");
        if (isGitTopChanged(data)) await this.refresh();
        return { ok: false, error };
      }

      this.showCommitStatus("");
      // Refresh file list
      await this.refresh();
      this.showListedSelectionDiff();
      return { ok: true };
    } catch (err) {
      console.error("Toggle stage error:", err);
      const error = `${failed}: network error`;
      this.showCommitStatus(error, "error");
      return { ok: false, error };
    }
  }

  // Legacy panel commit: reads the hidden #git-message / #git-amend controls,
  // then delegates to the parameterized commitWith() op. The IDE SCM view calls
  // commitWith() directly (no hidden-DOM mirroring).
  async commit() {
    const message = this.panel.querySelector("#git-message").value.trim();
    const amendEl = this.panel.querySelector("#git-amend");
    const amend = !!amendEl?.checked;
    const result = await this.commitWith({ message, amend });
    // On success the legacy panel clears its own controls (commitWith doesn't
    // touch DOM, so the caller owns its inputs).
    if (result?.ok) {
      this.panel.querySelector("#git-message").value = "";
      if (amendEl) amendEl.checked = false;
    }
    return result;
  }

  // Parameterized commit op (DOM-free): POST /api/git/commit with an explicit
  // message + amend flag, surface status, refresh on success. Returns
  // { ok: true } | { ok: false, error } so any caller (legacy panel OR the IDE
  // SCM view) can reflect the outcome in its own UI without reading DOM nodes.
  async commitWith({ message, amend } = {}) {
    if (window.AccessDenied?.callerAccountOff?.()) {
      window.terminalManager?.explainAccountOff?.();
      return { ok: false, error: window.AccessDenied.accountOffNotice().body };
    }
    const trimmed = (message || "").trim();
    if (!trimmed) {
      this.showCommitStatus("Commit message required", "error");
      return { ok: false, error: "Commit message required" };
    }

    const cwd = this.state.cwd || this.currentCwd;
    const doAmend = Boolean(amend);
    try {
      const res = await fetch("/api/git/commit", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd, message: trimmed, amend: doAmend }),
      });

      const data = await res.json();
      if (data.error) {
        // git puts "nothing to commit" on stdout; the backend now folds that
        // into `message`, so surface the real reason instead of a bare error.
        const formatGit =
          typeof formatGitError === "function"
            ? formatGitError
            : (p) => (p && p.error) || "Commit failed";
        const msg = formatGit(data, "Commit failed");
        this.showCommitStatus(msg, "error");
        return { ok: false, error: msg };
      }

      this.showCommitStatus(doAmend ? "Amended" : "Committed", "success");
      await this.refresh();
      return { ok: true };
    } catch (err) {
      console.error("Commit error:", err);
      this.showCommitStatus("Commit failed: network error", "error");
      return { ok: false, error: "Commit failed: network error" };
    }
  }

  showCommitStatus(text, kind = "info") {
    const el = this.panel.querySelector("#git-commit-status");
    if (!el) return;
    el.textContent = text;
    el.className = `git-commit-status ${kind}`;
    clearTimeout(this._commitStatusTimer);
    if (kind === "success") {
      this._commitStatusTimer = setTimeout(() => {
        el.textContent = "";
        el.className = "git-commit-status";
      }, 3000);
    }
  }

  escapeHtml(text) {
    // Delegate to the shared escaper (escapes & < > " ' — safe in quoted
    // attributes, e.g. the timeline/commit title="${message}" sites). See the
    // matching note on the other escapeHtml: the old round-trip left quotes
    // intact → attribute-breakout stored XSS.
    if (typeof window !== "undefined" && window.HtmlEscape?.escapeHtml) {
      return window.HtmlEscape.escapeHtml(text);
    }
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  renderHistory() {
    const container = this.panel.querySelector("#git-history");

    if (this.state.historyLoading) {
      container.innerHTML = '<p class="muted centered">Loading history…</p>';
      return;
    }
    if (this.state.historyError) {
      container.innerHTML = `<p class="error">${this.escapeHtml(this.state.historyError)}</p>`;
      return;
    }
    if (this.state.commits.length === 0) {
      container.innerHTML = '<p class="muted centered">No commits</p>';
      return;
    }

    const html = this.state.commits
      .map(
        (commit) => `
      <div class="git-commit-item" data-hash="${this.escapeHtml(commit.hash)}" title="${this.escapeHtml(commit.message)}">
        <span class="git-commit-graph">${this.escapeHtml(commit.graph)}</span>
        <span class="git-commit-hash">${this.escapeHtml(commit.hash)}</span>
        <span class="git-commit-message">${this.escapeHtml(this.truncateMessage(commit.message))}</span>
        <span class="git-commit-date">${this.formatDate(commit.date)}</span>
      </div>
    `,
      )
      .join("");

    container.innerHTML = html;

    // Click to show commit diff
    container.querySelectorAll(".git-commit-item").forEach((el) => {
      el.addEventListener("click", () => {
        this.showCommitDiff(el.dataset.hash);
      });
    });
  }

  truncateMessage(msg, maxLen = 50) {
    if (msg.length <= maxLen) return msg;
    return msg.slice(0, maxLen - 3) + "...";
  }

  formatDate(isoDate) {
    const date = new Date(isoDate);
    const now = new Date();
    const diffDays = Math.floor((now - date) / (1000 * 60 * 60 * 24));

    if (diffDays === 0) return "today";
    if (diffDays === 1) return "yesterday";
    if (diffDays < 7) return `${diffDays}d ago`;
    if (diffDays < 30) return `${Math.floor(diffDays / 7)}w ago`;
    return `${Math.floor(diffDays / 30)}mo ago`;
  }

  async showCommitDiff(hash) {
    this.state.selectedCommit = hash;
    this.state.diffMode = "commit";
    this.updateDiffModeUI();
    await this.showDiff(this.state.selectedPath);
  }

  showDiffContent(diffText, filename = "") {
    const container = this.panel.querySelector("#git-diff");

    if (!diffText || diffText.trim() === "") {
      container.innerHTML = '<p class="muted centered">No changes</p>';
      return;
    }

    // Check if diff2html is available
    if (typeof Diff2Html !== "undefined") {
      try {
        const diffHtml = Diff2Html.html(diffText, {
          drawFileList: false,
          matching: "lines",
          outputFormat: "line-by-line",
          renderNothingWhenEmpty: false,
        });
        container.innerHTML = diffHtml;
        return;
      } catch (err) {
        console.warn("diff2html error, falling back to plain text:", err);
      }
    }

    // Fallback to plain text with basic highlighting
    const lines = diffText
      .split("\n")
      .map((line) => {
        let className = "";
        if (line.startsWith("+") && !line.startsWith("+++"))
          className = "diff-add";
        else if (line.startsWith("-") && !line.startsWith("---"))
          className = "diff-del";
        else if (line.startsWith("@")) className = "diff-hunk";
        return `<div class="diff-line ${className}">${this.escapeHtml(line)}</div>`;
      })
      .join("");

    container.innerHTML = `<pre class="diff-plain">${lines}</pre>`;
  }
}

// =============================================================================
// SESSION REGISTRY - Persistent session tracking for reconnection
// =============================================================================

class SessionRegistry {
  constructor() {
    this.storageKey = "deckterm-session-registry";
    this.sessions = this.load();
  }

  load() {
    try {
      const stored = localStorage.getItem(this.storageKey);
      return stored ? JSON.parse(stored) : {};
    } catch {
      return {};
    }
  }

  save() {
    try {
      localStorage.setItem(this.storageKey, JSON.stringify(this.sessions));
    } catch (err) {
      console.warn("[SessionRegistry] Failed to save:", err);
    }
  }

  // Register a new terminal session
  register(terminalId, data) {
    this.sessions[terminalId] = {
      workspaceId: data.workspaceId,
      cwd: data.cwd,
      tabNum: data.tabNum,
      createdAt: Date.now(),
      ...data,
    };
    this.save();
    dbg("[SessionRegistry] Registered:", terminalId, this.sessions[terminalId]);
  }

  // Update session data (e.g., when cwd changes)
  update(terminalId, data) {
    if (this.sessions[terminalId]) {
      Object.assign(this.sessions[terminalId], data);
      this.save();
    }
  }

  // Remove a session when terminal is closed
  remove(terminalId) {
    delete this.sessions[terminalId];
    this.save();
    dbg("[SessionRegistry] Removed:", terminalId);
  }

  // Get session data for a terminal ID (for reconnection)
  get(terminalId) {
    return this.sessions[terminalId] || null;
  }

  // Check if we have saved state for a terminal ID
  has(terminalId) {
    return terminalId in this.sessions;
  }

  // Get all saved session IDs
  getAllIds() {
    return Object.keys(this.sessions);
  }

  // Clean up sessions that don't exist on server
  cleanup(serverTerminalIds) {
    const serverIdSet = new Set(serverTerminalIds);
    let removed = 0;
    for (const id of Object.keys(this.sessions)) {
      if (!serverIdSet.has(id)) {
        delete this.sessions[id];
        removed++;
      }
    }
    if (removed > 0) {
      this.save();
      dbg("[SessionRegistry] Cleaned up", removed, "stale sessions");
    }
  }

  // Clear all sessions
  clear() {
    this.sessions = {};
    this.save();
  }
}

// =============================================================================
// SETTINGS MANAGER - VS Code-style two-pane settings window
// =============================================================================

// Renders the settings window content (category sidebar + search + a control
// per setting + a read-only Server Config section). Reads/writes through the
// shared settingsStore; live changes flow through the settings runtime so side
// effects apply even when the window is closed. Pure render helpers live in
// settings-ui.js; coercion + schema in settings-schema.js.
class SettingsManager {
  constructor({ settingsStore, runtime, fetchImpl } = {}) {
    this.settingsStore = settingsStore || null;
    this.runtime = runtime || null;
    this.fetchImpl =
      fetchImpl ||
      (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.ui = window.SettingsUI || null;
    this.activeCategory = null;
    this.query = "";
    this.envLoaded = false;
    this.envRows = [];
    this.root = null;
    // B3-S5: role-gated "Users" category, appended after the schema-derived
    // categories (never disturbs their order). Visibility + the resolved
    // actor come from GET /api/foundation/status (fetched once per open).
    this.usersAdmin = window.UsersAdmin || null;
    this.usersAdminVisible = false;
    this.usersAdminCurrentUser = null;
    // "oidc" when the server reports company sign-in: the Users screen then
    // adds a person by object ID (web/users-admin.js).
    this.usersAdminSignInMode = null;
    this.usersAdminController = null;
    // Audit S5: the "Audit trail" category, after "Users", for the same
    // people (web/audit-trail.js; the server gates every request).
    this.auditTrail = window.AuditTrail || null;
    this.auditTrailVisible = false;
    this.auditTrailController = null;
  }

  // The schema as this device sees it: per-device settings (the extra-keys
  // bar) show only the current device class's entry, so the one "Show extra
  // keys bar" toggle edits this phone's/desktop's own value. Read on every
  // render because platformDetector.isMobile can change with the viewport.
  get schema() {
    const all = window.SettingsSchema?.SETTINGS_SCHEMA || [];
    const forDevice = window.SettingsSchema?.schemaForDevice;
    if (!forDevice) return all;
    return forDevice(all, platformDetector.isMobile ? "touch" : "desktop");
  }

  // Build (once) the detached content element the SurfaceWindow will host.
  buildContent() {
    if (this.root) return this.root;
    const root = document.createElement("div");
    root.className = "settings-panel";
    root.innerHTML = `
      <aside class="settings-sidebar" role="tablist" aria-label="Settings categories"></aside>
      <div class="settings-main">
        <div class="settings-search">
          <input type="search" class="settings-search-input"
            placeholder="Search settings" aria-label="Search settings" />
        </div>
        <div class="settings-list" role="region" aria-label="Settings"></div>
      </div>
    `;
    this.sidebarEl = root.querySelector(".settings-sidebar");
    this.searchInputEl = root.querySelector(".settings-search-input");
    this.listEl = root.querySelector(".settings-list");

    this.searchInputEl.addEventListener("input", () => {
      // The audit trail has its own filters; the search box is hidden there.
      if (this.activeCategory === "Audit trail" && this.auditTrailVisible) {
        return;
      }
      this.query = this.searchInputEl.value || "";
      // The Users tab filters its own rows. Rendering the list again would
      // load every user and their grants again on each keystroke.
      if (
        this.activeCategory === "Users" &&
        this.usersAdminVisible &&
        this.usersAdminController
      ) {
        this.usersAdminController.setFilter(this.query);
        return;
      }
      this.renderList();
      this.loadServerConfigForCurrentView();
    });
    this.sidebarEl.addEventListener("click", (e) => {
      const btn = e.target.closest("[data-settings-category]");
      if (!btn) return;
      this.activeCategory = btn.dataset.settingsCategory;
      this.query = "";
      if (this.searchInputEl) this.searchInputEl.value = "";
      this.renderSidebar();
      this.renderList();
      this.loadServerConfigForCurrentView();
    });
    this.listEl.addEventListener("change", (e) => this.handleControlChange(e));
    // A floating desktop surface is deliberately not modal, but its own Escape
    // key closes Settings and gives focus back to the action that opened it.
    root.addEventListener("keydown", (event) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      window.terminalManager?.closeSettings?.();
    });

    this.root = root;
    return root;
  }

  renderSidebar() {
    if (!this.sidebarEl) return;
    const categories = window.SettingsSchema?.categoriesOf?.(this.schema) || [];
    // Appended AFTER the schema-derived categories so their order/tests are
    // undisturbed; absent entirely for members/disabled/logged-out actors.
    if (this.usersAdminVisible) categories.push("Users");
    if (this.auditTrailVisible) categories.push("Audit trail");
    if (!this.activeCategory && categories.length) {
      this.activeCategory = categories[0];
    }
    this.sidebarEl.replaceChildren();
    for (const category of categories) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "settings-category-btn";
      btn.dataset.settingsCategory = category;
      btn.setAttribute("role", "tab");
      const active = !this.query && category === this.activeCategory;
      btn.classList.toggle("active", active);
      btn.setAttribute("aria-selected", active ? "true" : "false");
      btn.textContent = category;
      this.sidebarEl.appendChild(btn);
    }
  }

  // The list shows either the active category (no query) or the search results
  // across all categories (with a query).
  renderList() {
    if (!this.listEl || !this.ui) return;
    this.listEl.replaceChildren();

    // The search box says what it searches: people and sessions on the
    // Users tab, the settings on every other tab.
    const onUsersTab =
      this.activeCategory === "Users" && this.usersAdminVisible;
    const searchLabel =
      this.usersAdmin?.settingsSearchLabel?.(onUsersTab) || "Search settings";
    this.searchInputEl?.setAttribute("placeholder", searchLabel);
    this.searchInputEl?.setAttribute("aria-label", searchLabel);

    // The audit trail (S5) is its own panel with its own filters, so the
    // settings search box is hidden while it shows.
    const onAuditTab =
      this.activeCategory === "Audit trail" && this.auditTrailVisible;
    const searchBox = this.searchInputEl?.closest?.(".settings-search");
    if (searchBox) searchBox.hidden = onAuditTab;
    if (onAuditTab) {
      this.renderSidebar();
      this.renderAuditPanel();
      return;
    }

    // "Users" is a custom, non-schema category (B3-S5) — its panel is owned
    // by the users-admin module, not the settings-schema group/search view.
    if (this.activeCategory === "Users" && this.usersAdminVisible) {
      this.renderSidebar();
      this.renderUsersPanel();
      return;
    }

    const trimmed = this.query.trim();
    let groups;
    if (trimmed) {
      groups = this.ui.filterSchemaView(this.schema, trimmed);
    } else {
      groups = this.ui
        .groupByCategory(this.schema)
        .filter((g) => g.category === this.activeCategory);
    }
    this.renderSidebar();

    if (!groups.length) {
      const empty = document.createElement("p");
      empty.className = "settings-empty";
      empty.textContent = "No settings match your search.";
      this.listEl.appendChild(empty);
    }

    for (const group of groups) {
      if (trimmed) {
        const heading = document.createElement("h3");
        heading.className = "settings-group-heading";
        heading.textContent = group.category;
        this.listEl.appendChild(heading);
      }
      for (const def of group.entries) {
        const pushStatus =
          def.key === "notifications.pushEnabled"
            ? window.terminalManager?.pushNotifications?.getStatus?.()
            : null;
        const stored = pushStatus
          ? pushStatus.enabled
          : this.settingsStore?.get(def.key, def.default);
        const descriptor = this.ui.buildControlDescriptor(def, stored);
        if (descriptor && pushStatus) {
          descriptor.value = pushStatus.enabled;
          descriptor.description = pushStatus.description;
          descriptor.disabled =
            pushStatus.busy ||
            (!pushStatus.enabled &&
              ["unsupported", "unavailable", "blocked"].includes(
                pushStatus.state,
              ));
        }
        if (descriptor)
          this.listEl.appendChild(this.renderControlRow(descriptor));
      }
    }

    if (this.shouldRenderServerConfig()) {
      this.listEl.appendChild(this.renderServerConfig());
    }
  }

  shouldRenderServerConfig() {
    const query = this.query.trim().toLowerCase();
    if (!query) return this.activeCategory === "Advanced";
    return query
      .split(/\s+/)
      .some((term) =>
        [
          "server",
          "config",
          "configuration",
          "diagnostics",
          "environment",
          "port",
          "host",
        ].includes(term),
      );
  }

  loadServerConfigForCurrentView() {
    if (!this.shouldRenderServerConfig() || this.envLoaded) return;
    void this.loadServerConfig().then(() => this.renderList());
  }

  focusSearch() {
    this.searchInputEl?.focus?.({ preventScroll: true });
  }

  // Touch layouts: focusing the search field would pop the on-screen
  // keyboard over the panel, so focus lands on the active category tab.
  focusActiveCategory() {
    const tab =
      this.sidebarEl?.querySelector?.('[aria-selected="true"]') ||
      this.sidebarEl?.querySelector?.(".settings-category-btn");
    tab?.focus?.({ preventScroll: true });
  }

  renderControlRow(descriptor) {
    const row = document.createElement("div");
    row.className = "settings-row";
    row.dataset.settingKey = descriptor.key;

    const labelWrap = document.createElement("div");
    labelWrap.className = "settings-row-label";
    const label = document.createElement("label");
    label.className = "settings-row-title";
    label.textContent = descriptor.label;
    labelWrap.appendChild(label);
    if (descriptor.description) {
      const desc = document.createElement("p");
      desc.className = "settings-row-desc";
      desc.textContent = descriptor.description;
      labelWrap.appendChild(desc);
    }

    const controlWrap = document.createElement("div");
    controlWrap.className = "settings-row-control";
    const control = this.buildControlElement(descriptor);
    if (control.id) label.setAttribute("for", control.id);
    controlWrap.appendChild(control);

    row.appendChild(labelWrap);
    row.appendChild(controlWrap);
    return row;
  }

  buildControlElement(descriptor) {
    const id = `setting-${descriptor.key.replace(/[^a-z0-9]+/gi, "-")}`;
    let el;
    switch (descriptor.type) {
      case "toggle": {
        el = document.createElement("input");
        el.type = "checkbox";
        el.className = "settings-control settings-toggle";
        el.checked = Boolean(descriptor.value);
        break;
      }
      case "number": {
        el = document.createElement("input");
        el.type = "number";
        el.className = "settings-control settings-number";
        if (typeof descriptor.min === "number") el.min = String(descriptor.min);
        if (typeof descriptor.max === "number") el.max = String(descriptor.max);
        el.value = String(descriptor.value);
        break;
      }
      case "select": {
        el = document.createElement("select");
        el.className = "settings-control settings-select";
        for (const opt of descriptor.options || []) {
          const option = document.createElement("option");
          option.value = opt.value;
          option.textContent = opt.label || opt.value;
          if (opt.value === descriptor.value) option.selected = true;
          el.appendChild(option);
        }
        break;
      }
      case "text":
      default: {
        el = document.createElement("input");
        el.type = "text";
        el.className = "settings-control settings-text";
        el.value = descriptor.value == null ? "" : String(descriptor.value);
        break;
      }
    }
    el.id = id;
    el.dataset.settingKey = descriptor.key;
    el.dataset.settingType = descriptor.type;
    el.disabled = Boolean(descriptor.disabled);
    return el;
  }

  async handleControlChange(e) {
    const el = e.target.closest("[data-setting-key]");
    if (!el) return;
    const key = el.dataset.settingKey;
    const raw = el.type === "checkbox" ? el.checked : el.value;
    if (key === "notifications.pushEnabled") {
      el.disabled = true;
      await window.terminalManager?.pushNotifications?.setEnabled?.(
        Boolean(raw),
      );
      this.renderList();
      return;
    }
    if (this.runtime) {
      this.runtime.apply(key, raw);
    } else if (this.settingsStore) {
      const def = this.schema.find((d) => d.key === key);
      const value = window.SettingsSchema?.coerceValue?.(def, raw) ?? raw;
      this.settingsStore.set(key, value);
    }
  }

  renderServerConfig() {
    const section = document.createElement("section");
    section.className = "settings-server-config";
    const heading = document.createElement("h3");
    heading.className = "settings-group-heading";
    heading.textContent = "Server Config";
    section.appendChild(heading);

    const note = document.createElement("p");
    note.className = "settings-server-note";
    note.textContent = "Read-only server configuration.";
    section.appendChild(note);

    const table = document.createElement("div");
    table.className = "settings-env-table";
    if (!this.envRows.length) {
      const empty = document.createElement("p");
      empty.className = "settings-empty";
      empty.textContent = this.envLoaded
        ? "No server config available."
        : "Loading server config…";
      table.appendChild(empty);
    }
    for (const row of this.envRows) {
      const envRow = document.createElement("div");
      envRow.className = "settings-env-row";
      const key = document.createElement("code");
      key.className = "settings-env-key";
      key.textContent = row.key;
      const value = document.createElement("span");
      value.className = "settings-env-value";
      value.textContent = row.value;
      const desc = document.createElement("p");
      desc.className = "settings-env-desc";
      desc.textContent = row.description || "";
      envRow.appendChild(key);
      envRow.appendChild(value);
      envRow.appendChild(desc);
      table.appendChild(envRow);
    }
    section.appendChild(table);
    return section;
  }

  // Fetches /api/foundation/status and derives Users-category visibility +
  // the resolved actor for the users-admin module's gate (shouldShowUsersCategory
  // — plan §7 Codex #15: non-null user, role owner|admin, disabled === false).
  // Any fetch/parse failure hides the category (fail-closed, matches the
  // server's own deny-by-default posture).
  async loadUsersAdminStatus() {
    this.usersAdminVisible = false;
    this.usersAdminCurrentUser = null;
    this.auditTrailVisible = false;
    if (!this.fetchImpl || !this.usersAdmin) return;
    try {
      const res = await this.fetchImpl("/api/foundation/status");
      if (!res || !res.ok) return;
      const status = await res.json();
      this.usersAdminCurrentUser = status?.auth?.user || null;
      this.usersAdminSignInMode =
        status?.auth?.actor?.source === "oidc" ? "oidc" : null;
      this.usersAdminVisible = Boolean(
        this.usersAdmin.shouldShowUsersCategory?.(status),
      );
      this.auditTrailVisible = Boolean(
        this.auditTrail?.shouldShowAuditCategory?.(status),
      );
    } catch {
      // Non-fatal — the category is simply absent.
    }
  }

  // Mounts the users-admin DOM controller into a fresh host inside the
  // settings list. The controller owns its own fetch/render/action wiring
  // (web/users-admin.js); this is intentionally the entire integration point.
  renderUsersPanel() {
    if (!this.usersAdmin) return;
    const host = document.createElement("div");
    host.className = "users-admin-host";
    this.listEl.appendChild(host);
    if (!this.usersAdminController) {
      this.usersAdminController = new this.usersAdmin.UsersAdminController({
        fetchImpl: this.fetchImpl,
        getCurrentUser: () => this.usersAdminCurrentUser,
        getSignInMode: () => this.usersAdminSignInMode,
      });
    }
    this.usersAdminController.setFilter(this.query);
    this.usersAdminController.mount(host);
  }

  // Mounts the audit-trail controller (web/audit-trail.js), like the Users
  // panel above. The controller keeps its filters and rows between visits.
  renderAuditPanel() {
    if (!this.auditTrail) return;
    const host = document.createElement("div");
    host.className = "audit-trail-host";
    this.listEl.appendChild(host);
    if (!this.auditTrailController) {
      this.auditTrailController = new this.auditTrail.AuditTrailController({
        fetchImpl: this.fetchImpl,
      });
    }
    this.auditTrailController.mount(host);
  }

  async loadServerConfig() {
    if (this.envLoaded || !this.fetchImpl) return;
    try {
      const res = await this.fetchImpl("/api/settings/env-info");
      if (res && res.ok) {
        const body = await res.json();
        if (Array.isArray(body?.env)) this.envRows = body.env;
      }
    } catch {
      // Non-fatal — the section renders an empty/error state.
    } finally {
      this.envLoaded = true;
    }
  }

  async render() {
    this.buildContent();
    await this.loadUsersAdminStatus();
    this.renderSidebar();
    this.renderList();
    if (this.shouldRenderServerConfig()) {
      await this.loadServerConfig();
      // Re-render the server-config section now that rows are loaded.
      this.renderList();
    }
  }
}

// =============================================================================
// TERMINAL MANAGER - Main orchestrator
// =============================================================================

class TerminalManager {
  constructor() {
    this.terminals = new Map();
    this.activeId = null;
    this.tabIndex = 0;
    this.workspaceIndex = 0;
    // Canonical settings (terminal.fontSize / terminal.wrapLines) are applied
    // by the settings runtime once the store + legacy migration resolve; seed
    // with the schema defaults here so terminals constructed before that have a
    // sane value. No legacy localStorage read — the migration owns that.
    const settingsDefaults =
      window.SettingsSchema?.defaultsOf?.(
        window.SettingsSchema.SETTINGS_SCHEMA,
      ) || {};
    this.fontSize =
      typeof settingsDefaults["terminal.fontSize"] === "number"
        ? settingsDefaults["terminal.fontSize"]
        : 14;
    this.wrapLines = Boolean(settingsDefaults["terminal.wrapLines"]);
    this.scrollbackLimit =
      window.SettingsBehavior?.clampScrollbackLimit?.(
        settingsDefaults["terminal.scrollbackLimit"],
      ) || 10000;
    this.reconnectBehavior = "auto";
    this.confirmDestructive = true;
    // Folders whose background git fetch the server refused (401, 403, 423).
    this.autoFetchBlockedCwds = new Set();
    this.autoFetchController = null;
    this.draggingTabId = null;
    this.draggingWorkspaceId = null;
    this.workspaceLastActive = new Map(); // workspaceId -> terminalId
    this.resizeDebounceMs = 80;
    this.debugMode = false;
    this.bootstrapPromise = null;
    this.bootstrapPending = false;
    // First run: the GET /api/foundation/status the launcher's setup card is
    // planned from, and what this page has learned since (a bootstrap_required
    // refusal, the last POST /api/bootstrap error, a finished setup).
    this.setupStatus = null;
    this.setupStatusStale = false;
    this.setupStatusPromise = null;
    this.setupRefused = false;
    this.setupBootstrapError = null;
    this.setupJustFinished = false;
    // Company sign-in (slice O7): learned from GET /api/foundation/status (the
    // actor's source is "oidc"). signedInAs is the name or e-mail GET
    // /api/auth/me answered, kept in memory only; nothing is stored.
    this.companySignIn = false;
    this.signedInAs = null;
    // "Say where you are" (web/page-title.js): this instance's name from the
    // same status answer (null: none set), and the last needs-you count the
    // tab title showed.
    this.instanceName = null;
    this.pageTitleWaiting = 0;
    this.signInEnded = false;
    // The person closed the "Your sign-in has ended" notice (showSignInEnded).
    this.signInNoticeClosed = false;
    this.signingOut = false;
    // Sign-in in front of DeckTerm (Cloudflare Access): true, for good, once
    // a status answer names a person who signed in there (noteEdgeSignIn).
    this.edgeSignIn = false;
    window.addEventListener("deckterm:signin-required", () =>
      this.showSignInEnded(),
    );
    // A 401 that Cloudflare Access wrote means the sign-in ended, in every
    // mode; any other 401 only where this page's person signed in at the
    // edge (web/api-client.js announces both, AccessDenied.endsSignIn decides).
    window.addEventListener("deckterm:access-signin-ended", () =>
      this.showSignInEnded(),
    );
    window.addEventListener("deckterm:unauthorized", () => {
      if (
        window.AccessDenied?.endsSignIn?.({
          kind: "unauthorized",
          edgeSignIn: this.edgeSignIn,
        })
      ) {
        this.showSignInEnded();
      }
    });
    // The server refused a request because this person's account is turned off.
    window.addEventListener("deckterm:account-disabled", () =>
      void this.noteAccountRefused(),
    );
    this.telemetryRefreshTimer = null;
    this.telemetryRefreshPromise = null;
    this.telemetryRefreshInterval = null;
    this.viewportSyncFrame = 0;
    this.viewportFocusTimer = null;
    // Tallest resting visible height per orientation ("portrait" /
    // "landscape"); keyboard detection measures drops against it.
    this.viewportBaselines = {};
    this.viewportLayoutKey = "";
    this.notificationMode =
      settingsDefaults["notifications.soundMode"] || "unfocused";
    this.notificationSound = settingsDefaults["notifications.sound"] || "chime";
    this.notificationVolume =
      settingsDefaults["notifications.soundVolume"] || "loud";
    this.notificationLastEnabledMode =
      this.notificationMode === "off" ? "unfocused" : this.notificationMode;
    this.notificationSettingsInitialized = false;
    this.notificationSoundPlayer =
      window.NotificationSounds?.createCompletionSoundPlayer?.() || null;
    this.pushNotifications = window.PushNotifications?.PushNotificationManager
      ? new window.PushNotifications.PushNotificationManager({
          onChange: () => this.settingsManager?.renderList?.(),
        })
      : null;
    this.clientInstanceId = this.getOrCreateClientInstanceId();
    this._sessionCatalog = [];
    this.sessionsReturnFocus = null;
    this.commandPaletteGitCache = new Map();
    this.handledPaneShortcutEvents = new WeakSet();
    // Quick-open (Ctrl+P) file tree cache, keyed by cwd. Providers are SYNC
    // (same constraint as the git cache above), so the tree is prefetched on
    // palette open (buildCommandPaletteContext) and read back synchronously
    // from here by the quick-open provider. TTL'd (not cached forever like
    // the git cache) since the filesystem can change underneath a long-lived
    // session; keyed by cwd so switching workspaces naturally misses the
    // cache and refetches rather than needing an explicit invalidation hook.
    this.commandPaletteTreeCache = new Map();
    this.rightSurface = "none";
    this.taskState = {
      items: [],
      selectedId: null,
      loading: false,
      messages: [],
      messagesTaskId: null,
    };
    // pickedProfile: the publishing profile the person chose in Setup's list
    // since the panel opened (null: none, so checks use the profile the
    // server runs). runningProfile: that running profile, as the last check
    // made without a pick reported it. reportPicked: the shown report was
    // made for a picked profile. Decisions: web/setup-bootstrap.js.
    this.setupState = {
      report: null,
      applyResult: null,
      loading: false,
      pickedProfile: null,
      runningProfile: null,
      reportPicked: false,
    };

    // Session registry for reconnection persistence
    this.sessionRegistry = new SessionRegistry();

    this.container = document.getElementById("terminal-container");
    this.tabs = document.getElementById("terminals-tabs");
    this.directoryInput = document.getElementById("directory");
    this.toolsSheetDirectoryInput = document.getElementById(
      "tools-sheet-directory",
    );
    this.toolbar = document.querySelector(".toolbar");
    this.connectionStatus = document.getElementById("connection-status");
    this.toolsSheet = document.getElementById("tools-sheet");
    this.navigationSurface = window.NavigationSurface || {};
    this.actionLayoutState = null;
    this.layoutEditorMode = "desktop";
    this.layoutEditorOpen = false;
    this.layoutDragState = null;
    this.desktopToolbarDensityFrame = 0;
    this.handleSurfaceActionClick = this.handleSurfaceActionClick.bind(this);
    this.handleLayoutDragMove = this.handleLayoutDragMove.bind(this);
    this.handleLayoutDragEnd = this.handleLayoutDragEnd.bind(this);
    this.handleLayoutDragCancel = this.handleLayoutDragCancel.bind(this);

    this.tileManager = new TileManager(this.container);
    // Server-side actor-scoped settings (window layout, dock, prefs). The
    // load races nothing: window/dock consumers await settingsReady first.
    this.settingsStore =
      window.SettingsStore?.createSettingsStore?.({
        onOwnerChanged: () => this.showSettingsOwnerChanged(),
        onCopyReplaced: (dropped) => this.showReplacedSettings(dropped),
        onSettingsFull: () => this.showSettingsFull(),
        onWriteRefused: (message) => this.showSettingsRefused(message),
      }) || null;
    // Load server-side settings, then run the one-time legacy-localStorage
    // migration BEFORE any consumer reads, so canonical keys are populated and
    // consumers never need a legacy fallback. The migrated flag is only set
    // after the flush resolves (so the debounced PUT can't be lost).
    // Saved commands and recent folders belong to the signed-in person: they
    // are kept in the person's settings (web/person-lists.js), never in this
    // browser's local storage, where the next person on the browser would
    // see them.
    this.personListStorage = this.createPersonListStorage();
    this.settingsReady = this.settingsStore
      ? this.settingsStore
          .load()
          .catch(() => ({}))
          .then(() => this.runSettingsMigration())
          .then(() => this.importBrowserLists())
          .catch(() => {})
      : Promise.resolve({});
    this.surfaceWindowManager = null;
    this.settingsRuntime = null;
    this.settingsManager = null;
    this.clipboardManager = new ClipboardManager(this);
    this.commandPaletteRegistry = null;
    this.commandPalette = null;

    this.init();
  }

  getOrCreateClientInstanceId() {
    try {
      const key = "deckterm-client-instance-id";
      const existing = sessionStorage.getItem(key);
      if (existing) return existing;
      const next = crypto.randomUUID();
      sessionStorage.setItem(key, next);
      return next;
    } catch {
      return `deckterm-${Date.now()}-${Math.random().toString(16).slice(2)}`;
    }
  }

  init() {
    // The last directory is restored from the canonical files.defaultCwd via the
    // settings runtime (applyDefaultCwd) once the store + migration resolve — no
    // synchronous legacy localStorage read here.

    this.initTaskSignalBadge();
    this.initCompletionSoundControl();
    void this.pushNotifications?.initialize?.();
    this.initSessionsDock();
    this.initSettingsRuntime();
    this.initIdeShell();
    this.initAgentsOverview();
    this.initCursorBlink();

    // Button handlers
    document
      .getElementById("new-terminal")
      ?.addEventListener("click", () => this.createTerminal());
    document
      .getElementById("browse")
      ?.addEventListener("click", () => this.openDirPicker());
    document
      .getElementById("dir-close")
      ?.addEventListener("click", () => this.closeDirPicker());
    document
      .getElementById("dir-cancel")
      ?.addEventListener("click", () => this.closeDirPicker());
    document
      .getElementById("dir-select")
      ?.addEventListener("click", () => this.selectDir());

    // A keystroke is a draft: shown, not saved as the default folder; the
    // change handler saves the committed value.
    this.directoryInput?.addEventListener("input", (event) => {
      this.setDirectoryValue(event.target.value, {
        force: true,
        userDraft: true,
        persist: false,
      });
    });
    this.directoryInput?.addEventListener("change", (event) => {
      this.setDirectoryValue(event.target.value, {
        force: true,
        userDraft: true,
      });
      // Committed value (change = blur/Enter commit for text inputs) — unlike
      // the input-event draft handler above, this one navigates.
      void this.commitWorkingDirectory(event.target.value);
    });
    this.toolsSheetDirectoryInput?.addEventListener("input", (event) => {
      this.setDirectoryValue(event.target.value, {
        force: true,
        userDraft: true,
        persist: false,
      });
    });
    this.toolsSheetDirectoryInput?.addEventListener("change", (event) => {
      this.setDirectoryValue(event.target.value, {
        force: true,
        userDraft: true,
      });
      void this.commitWorkingDirectory(event.target.value);
    });

    // Toolbar action buttons
    this.setupToolbarActions();
    this.setupCommandPalette();
    this.updateWrapButton();
    this.updateLinkedViewButton();

    // Fullscreen
    document
      .getElementById("fullscreen-exit")
      ?.addEventListener("click", () => this.toggleFullscreen());

    // Mobile toolbar toggle
    const toolbarToggle = document.getElementById("toolbar-toggle");
    if (toolbarToggle) {
      toolbarToggle.addEventListener("click", () => this.toggleToolsSheet());
    }
    this.setupToolsSheet();
    this.setupTaskPanel();
    this.setupSetupPanel();
    this.setupMonitorPanel();
    this.setupSessionsPanel();

    // Sessions button trigger
    const sessionsBtn = document.getElementById("sessions-btn");
    if (sessionsBtn) {
      sessionsBtn.addEventListener("click", () => this.toggleSessionsPanel());
    }
    this.setupLayoutEditor();
    this.setupDesktopTabOverflowScroll();
    this.setupActiveTabReveal();
    this.syncToolbarOverlayOffset();

    // Help modal
    this.setupHelpModal();
    this.applyStaticFeatureTooltips();

    // Keyboard shortcuts
    this.setupKeyboardShortcuts();

    // Window resize
    let resizeTimeout;
    let resizeBaseline = null;
    window.addEventListener("resize", () => {
      const resizeStartTerminal = this.terminals.get(this.activeId);
      if (!resizeBaseline && resizeStartTerminal?.terminal) {
        resizeBaseline = {
          id: this.activeId,
          cols: resizeStartTerminal.terminal.cols,
          rows: resizeStartTerminal.terminal.rows,
        };
      }
      clearTimeout(resizeTimeout);
      resizeTimeout = setTimeout(() => {
        const active = this.terminals.get(this.activeId);
        const baseline = resizeBaseline;
        resizeBaseline = null;
        if (DEBUG) {
          dbg("window.resize", {
            activeId: this.activeId,
            workspaceId: active?.workspaceId || null,
            cols: active?.terminal?.cols,
            rows: active?.terminal?.rows,
          });
        }
        if (active) {
          const previousCols =
            baseline?.id === this.activeId
              ? baseline.cols
              : active.terminal?.cols;
          const previousRows =
            baseline?.id === this.activeId
              ? baseline.rows
              : active.terminal?.rows;
          this.fitTerminalState(active);
          this.syncTerminalSize(this.activeId);
          if (
            active.terminal?.cols !== previousCols ||
            active.terminal?.rows !== previousRows
          ) {
            this.showDimensionOverlay(this.activeId);
          } else if (this.debugMode) {
            // A sub-cell pixel resize can leave the grid unchanged while the
            // diagnostic container dimensions still need to be refreshed.
            this.updateDebugOverlay(this.activeId);
          }
        }
        this.scheduleDesktopToolbarDensitySync();
      }, 150);
    });

    this.setupViewportResizeHandling();

    // Initialize sub-managers
    this.extraKeys = new ExtraKeysManager(this);
    const FileExplorerCtor =
      window.FileExplorerController?.FileExplorerController;
    this.fileExplorer = FileExplorerCtor ? new FileExplorerCtor() : null;
    // Shared git-status cache feeding the explorer's VS Code-style decorations
    // (and reusable by the git panel). A git mutation can invalidate it later.
    const GitStatusStoreCtor = window.GitStatusStore?.GitStatusStore;
    this.gitStatusStore = GitStatusStoreCtor ? new GitStatusStoreCtor() : null;
    if (this.fileExplorer) {
      // Re-derive git decorations whenever the explorer navigates.
      this.fileExplorer.onDirLoaded = () =>
        void this.refreshExplorerDecorations();
    }
    // Both the header × and footer Close button route through the
    // controller's onRequestClose hook so they both run the full
    // closeFileExplorer() chokepoint (content + hosting SurfaceWindow +
    // right-surface bookkeeping) instead of only hiding the panel content.
    if (this.fileExplorer) {
      this.fileExplorer.onRequestClose = () => this.closeFileExplorer();
      this.fileExplorer.getDefaultOpener = () =>
        document.getElementById("mobile-files-btn");
      // The breadcrumb starts at the allowed root that holds the folder.
      this.fileExplorer.getAllowedRoots = () => this.allowedRoots || null;
    }
    if (this.fileExplorer && window.FileEditorModule) {
      this.fileEditor = new window.FileEditorModule.FileEditor();
      // In IDE mode an explorer file click opens a preview editor TAB; outside
      // IDE mode it keeps the terminal-mode modal/SurfaceWindow behavior.
      this.fileExplorer.onOpenFile = (path, intent) => {
        this.recordPaletteFileOpen(path);
        this.handleExplorerOpenFile(path, intent);
      };
      // A reload or a closed browser tab would drop unsaved editor text, so the
      // browser asks first. With nothing unsaved the page is left as usual.
      window.addEventListener("beforeunload", (event) => {
        const unsaved = window.FileEditorModule.hasUnsavedEditorText(
          this.fileEditor.dirty,
          this.editorTabHandles?.values(),
        );
        if (!unsaved) return;
        event.preventDefault();
        event.returnValue = "";
      });
    }
    platformDetector.onChange(() => {
      this.renderActionSurfaces();
      this.syncSurfaceButtonState();
    });
    this.renderActionSurfaces();

    // Mobile swipe support
    this.setupMobileSwipe();
    this.setupTerminalRenderRecovery();
    this.setupReconnectOnReturn();
    this.startTelemetryRefreshLoop();
    document.addEventListener("visibilitychange", () => {
      // Coming back to the page clears the active session's attention.
      if (document.visibilityState === "visible") this.updateTabGroups();
    });

    // Check for existing terminals
    this.startBootstrap();
  }

  startBootstrap() {
    if (this.bootstrapPromise) return this.bootstrapPromise;

    window.__decktermBootstrapReady = false;
    this.setBootstrapPending(true);

    this.bootstrapPromise = (async () => {
      try {
        await this.checkExistingTerminals();
      } finally {
        this.setBootstrapPending(false);
        window.__decktermBootstrapReady = true;
      }
    })();

    window.__decktermBootstrapPromise = this.bootstrapPromise;
    return this.bootstrapPromise;
  }

  async waitForBootstrap() {
    await (this.bootstrapPromise || Promise.resolve());
  }

  async waitForFontMetrics() {
    if (!document.fonts?.ready) return;
    await Promise.race([
      document.fonts.ready.catch(() => {}),
      new Promise((resolve) => setTimeout(resolve, FONT_METRIC_WAIT_MS)),
    ]);
  }

  getActiveRenderCellSize() {
    const active = this.getActiveTerminal();
    const dims = active?.terminal?._core?._renderService?.dimensions;
    const cellWidth = dims?.css?.cell?.width;
    const cellHeight = dims?.css?.cell?.height;

    if (cellWidth > 0 && cellHeight > 0) {
      return { cellWidth, cellHeight };
    }

    return null;
  }

  measureTerminalCellSize() {
    const liveMetrics = this.getActiveRenderCellSize();
    if (liveMetrics) return liveMetrics;

    const probe = document.createElement("span");
    probe.textContent = "MMMMMMMMMM";
    probe.style.position = "absolute";
    probe.style.left = "-9999px";
    probe.style.top = "-9999px";
    probe.style.visibility = "hidden";
    probe.style.whiteSpace = "pre";
    probe.style.fontFamily = TERMINAL_FONT_FAMILY;
    probe.style.fontSize = `${this.fontSize}px`;
    probe.style.lineHeight = String(TERMINAL_LINE_HEIGHT);
    document.body.appendChild(probe);

    try {
      const rect = probe.getBoundingClientRect();
      const cellWidth = rect.width / probe.textContent.length;
      const cellHeight = rect.height;

      if (cellWidth > 0 && cellHeight > 0) {
        return { cellWidth, cellHeight };
      }
    } finally {
      probe.remove();
    }

    return null;
  }

  estimateInitialTerminalSize(split = false) {
    const active = this.getActiveTerminal();
    const predictedPixels = window.TerminalSizing?.predictInitialTilePixels?.({
      containerWidth: this.container?.clientWidth || window.innerWidth,
      containerHeight: this.container?.clientHeight || window.innerHeight,
      split,
      activeTileWidth: active?.element?.clientWidth || 0,
      activeTileHeight: active?.element?.clientHeight || 0,
    }) || {
      width: this.container?.clientWidth || window.innerWidth,
      height: this.container?.clientHeight || window.innerHeight,
    };
    const cellMetrics = this.measureTerminalCellSize();
    const estimated = window.TerminalSizing?.estimateTerminalGrid?.({
      width: predictedPixels.width,
      height: predictedPixels.height,
      cellWidth: cellMetrics?.cellWidth || 0,
      cellHeight: cellMetrics?.cellHeight || 0,
      horizontalPadding: TERMINAL_PADDING_X,
      verticalPadding: TERMINAL_PADDING_Y,
      fallbackCols: APP_DEFAULT_TERMINAL_COLS,
      fallbackRows: APP_DEFAULT_TERMINAL_ROWS,
    }) || {
      cols: APP_DEFAULT_TERMINAL_COLS,
      rows: APP_DEFAULT_TERMINAL_ROWS,
    };

    return this.normalizeTerminalGrid(estimated);
  }

  normalizeTerminalGrid({ cols, rows }) {
    const sizing = window.TerminalSizing;
    return (
      sizing?.normalizeTerminalGrid?.({
        cols,
        rows,
        // Fewer rows on touch while the keyboard is open (R2); undefined from
        // a stale cached terminal-sizing.js keeps the old 8-row floor.
        minRows: sizing.minTerminalRows?.({
          touch: this.isTouchLayout(),
          keyboardOpen: document.body.classList.contains(
            "virtual-keyboard-open",
          ),
        }),
        maxCols: platformDetector.isMobile
          ? Number.POSITIVE_INFINITY
          : DESKTOP_MAX_TERMINAL_COLS,
        maxRows: platformDetector.isMobile
          ? Number.POSITIVE_INFINITY
          : DESKTOP_MAX_TERMINAL_ROWS,
      }) || { cols, rows }
    );
  }

  normalizeTerminalGeometry(terminalState) {
    const terminal = terminalState?.terminal;
    if (!terminal) return null;

    const normalized = this.normalizeTerminalGrid({
      cols: terminal.cols,
      rows: terminal.rows,
    });

    if (
      normalized.cols !== terminal.cols ||
      normalized.rows !== terminal.rows
    ) {
      terminal.resize(normalized.cols, normalized.rows);
    }

    return normalized;
  }

  fitTerminalState(terminalState) {
    if (!terminalState?.fitAddon || !terminalState?.terminal) return null;
    // Deferred callers (rAF/timers) can outlive a closed terminal; fitting a
    // disposed xterm throws inside its render service.
    if (terminalState.disposed) return null;
    terminalState.fitAddon.fit();
    const geometry = this.normalizeTerminalGeometry(terminalState);
    this.keepViewFollowing(terminalState);
    return geometry;
  }

  // Remembers whether the terminal's view follows its output (the rule and
  // why it is needed: web/view-follow.js). The listener is added after
  // terminal.open(), so it runs after xterm.js's own scroll handler has
  // moved the view. Returns the record kept on the terminal as viewFollow.
  trackViewFollowing(terminal, element) {
    const helpers = window.ViewFollow;
    const follow = {
      following: true,
      fittedSize: null,
      settling: false,
      settleFrame: 0,
      cleanup: null,
    };
    const box = element?.querySelector?.(".xterm-viewport");
    if (!helpers || !box) return follow;
    const onScroll = () => {
      follow.following = helpers.followingAfterMove({
        following: follow.following,
        atBottom: helpers.isViewAtBottom(terminal.buffer?.active),
        size: helpers.readBoxSize(box),
        fittedSize: follow.fittedSize,
        settling: follow.settling,
      });
    };
    box.addEventListener("scroll", onScroll, { passive: true });
    follow.cleanup = () => {
      box.removeEventListener("scroll", onScroll);
      if (follow.settleFrame) cancelAnimationFrame(follow.settleFrame);
      follow.settleFrame = 0;
    };
    return follow;
  }

  // After every fit: a view that followed the output before the size change
  // goes back to the bottom, now and once more in the next frame (the
  // browser can still move the scroll position for the new size until
  // then). A view the person scrolled up stays where it is.
  keepViewFollowing(terminalState) {
    const helpers = window.ViewFollow;
    const follow = terminalState?.viewFollow;
    const terminal = terminalState?.terminal;
    if (!helpers || !follow || !terminal) return;
    const returnIfFollowing = () => {
      const atBottom = helpers.isViewAtBottom(terminal.buffer?.active);
      if (helpers.shouldReturnToBottom({ following: follow.following, atBottom })) {
        terminal.scrollToBottom();
      }
    };
    follow.fittedSize = helpers.readBoxSize(
      this.getTerminalViewport(terminalState),
    );
    follow.settling = true;
    returnIfFollowing();
    if (follow.settleFrame) cancelAnimationFrame(follow.settleFrame);
    follow.settleFrame = requestAnimationFrame(() => {
      follow.settleFrame = 0;
      follow.settling = false;
      if (terminalState.disposed) return;
      returnIfFollowing();
    });
  }

  fitTerminal(id) {
    return this.fitTerminalState(this.terminals.get(id));
  }

  setBootstrapPending(isPending) {
    this.bootstrapPending = isPending;
    document.body.dataset.bootstrapState = isPending ? "pending" : "ready";
    this.syncNewTerminalButtons();
    // Bootstrap may end with zero terminals (nothing to restore and the
    // create failed): show the launcher instead of a blank canvas.
    // A page of a person whose account is turned off says that instead.
    if (!isPending) {
      if (window.AccessDenied?.callerAccountOff?.()) this.showAccountDisabled();
      else this.syncWorkspaceLauncher();
    }
    // The session the page settled on is the one the user sees.
    if (!isPending && this.agentsRenderedHtml) this.syncAttentionIndicators();
  }

  // The page's New buttons: the toolbar's (desktop, phone and phone landscape
  // share it) and the Sessions list's. The toolbar's waits for the page start;
  // both are off for good once the person's account is turned off, and only a
  // reload brings them back.
  syncNewTerminalButtons() {
    const off = Boolean(window.AccessDenied?.callerAccountOff?.());
    for (const id of ["new-terminal", "sessions-new-btn"]) {
      const button = document.getElementById(id);
      if (!button) continue;
      button.disabled =
        off || (id === "new-terminal" && Boolean(this.bootstrapPending));
      if (off) button.setAttribute("aria-disabled", "true");
    }
  }

  // --- Zero-terminal launcher -------------------------------------------------
  // Shown in #terminal-container whenever no terminal is open (after
  // bootstrap): New terminal, restorable/recent sessions, recent directories
  // and key shortcuts. Planning/DOM: web/workspace-launcher.js.

  syncWorkspaceLauncher({ refresh = false } = {}) {
    if (!window.WorkspaceLauncher || !this.container) return;
    const show = !this.bootstrapPending && this.terminals.size === 0;
    let root = document.getElementById("workspace-launcher");
    if (!show) {
      // Step 2 of the setup card is done once any terminal is open.
      if (this.terminals.size > 0) {
        this.setupJustFinished = false;
        this.workspaceLauncherAfterTerminals = true;
      }
      if (root) root.hidden = true;
      this.workspaceLauncherVisible = false;
      return;
    }
    // The card of a turned-off account says what its notice said.
    if (window.AccessDenied?.callerAccountOff?.()) {
      window.ToastService?.dismiss?.("account-off");
    }
    if (!root) {
      root = document.createElement("div");
      root.id = "workspace-launcher";
      root.className = "workspace-launcher";
      this.container.appendChild(root);
    }
    const wasVisible = Boolean(this.workspaceLauncherVisible);
    // Look slice 15: the launcher fades up when the last terminal closed,
    // not when the page opens with none (design 5.2 "Empty workspace").
    if (!wasVisible) {
      root.toggleAttribute(
        "data-entering",
        Boolean(this.workspaceLauncherAfterTerminals),
      );
    }
    root.hidden = false;
    this.workspaceLauncherVisible = true;
    if (!wasVisible || refresh) {
      void this.refreshWorkspaceLauncher({ focus: !wasVisible });
    }
  }

  async refreshWorkspaceLauncher({ focus = false } = {}) {
    const root = document.getElementById("workspace-launcher");
    if (!root || root.hidden) return;
    const token = (this.workspaceLauncherToken =
      (this.workspaceLauncherToken || 0) + 1);
    // Re-rendering replaces the buttons: remember whether focus was inside so
    // it can come back (otherwise a refresh drops focus to <body>).
    const focusNewButton = () =>
      root
        .querySelector(
          "#launcher-new-terminal, #launcher-setup-token, #launcher-finish-setup, #launcher-open-first-terminal:not(:disabled), #launcher-reload",
        )
        ?.focus({ preventScroll: true });
    let keepFocus = focus || root.contains(document.activeElement);
    // Paint at once from the cached catalog, then again with fresh data.
    this.renderWorkspaceLauncher(root, { loading: !this._sessionCatalog });
    if (keepFocus) focusNewButton();
    // The account is turned off: the card stands, and nothing is asked.
    if (window.AccessDenied?.callerAccountOff?.()) return;
    // Re-read the foundation status only while it can still change the card.
    const setupStatusReady =
      !this.setupStatus ||
      this.setupStatusStale ||
      this.setupStatus.httpStatus ||
      this.setupStatus.bootstrap?.bootstrapped === false
        ? this.loadSetupStatus()
        : null;
    try {
      const res = await fetch("/api/terminals", {
        headers: { "x-deckterm-client-id": this.clientInstanceId },
      });
      if (res.ok) {
        this._sessionCatalog = await res.json();
        this.updateSessionsAvailableBadge(this._sessionCatalog);
      }
    } catch {
      // Keep the cached catalog; the launcher still offers New terminal.
    }
    if (setupStatusReady) await setupStatusReady;
    if (token !== this.workspaceLauncherToken || root.hidden) return;
    keepFocus = keepFocus || root.contains(document.activeElement);
    this.renderWorkspaceLauncher(root, { loading: false });
    if (keepFocus) focusNewButton();
  }

  renderWorkspaceLauncher(root, { loading = false } = {}) {
    const api = window.WorkspaceLauncher;
    if (!api || !root) return;
    // A repaint must not drop a token the person is typing.
    const typedToken = root.querySelector("#launcher-setup-token")?.value || "";
    const catalog = Array.isArray(this._sessionCatalog)
      ? this._sessionCatalog
      : [];
    const standalone = Boolean(
      window.matchMedia?.("(display-mode: standalone)")?.matches,
    );
    api.renderWorkspaceLauncher(
      root,
      document,
      {
        loading,
        sessions: api.planLauncherSessions(catalog, {
          openIds: [...this.terminals.keys()],
          titleOf: window.TaskSignals?.sessionDisplayTitle,
        }),
        directories: api.planRecentDirectories({
          currentCwd: this.getCurrentDirectoryValue(),
          catalog,
          recentFolders: this.loadRecentWorkspaceEntries(),
        }),
        shortcuts: api.planLauncherShortcuts(
          window.KeyboardShortcuts?.KEYBOARD_SHORTCUTS,
        ),
        newHint: api.newTerminalHint({ standalone }),
        tips: window.FeatureGuide?.planLauncherTips?.(
          window.FeatureGuide.LAUNCHER_TIPS,
          window.KeyboardShortcuts?.KEYBOARD_SHORTCUTS,
        ),
        setup: this.planLauncherSetup(),
      },
      {
        onNewTerminal: () => void this.createTerminal(),
        onSession: (id) => void this.handleSessionRowActivate(id),
        onDirectory: (cwd) => void this.createTerminal(false, { cwd }),
        onFinishSetup: (token) => void this.finishSetupFromLauncher(token),
        onOpenFirstTerminal: () => void this.openFirstTerminalAfterSetup(),
        onReload: () => window.location.reload(),
        onCopyCommand: (text) => void this.clipboardManager?.copyToClipboard(text),
        onCopyText: (text) => api.copyText(text, navigator.clipboard),
      },
    );
    const tokenInput = root.querySelector("#launcher-setup-token");
    if (tokenInput && typedToken) tokenInput.value = typedToken;
    const finishButton = root.querySelector("#launcher-finish-setup");
    const finishHint = window.FeatureGuide?.describeAction?.("finish-setup");
    if (finishButton && finishHint) finishButton.title = finishHint;
    initLucideIcons();
  }

  // GET /api/foundation/status for the launcher's setup card. A 401 is kept
  // as { httpStatus, reason } (its body is usually plain text); any other
  // failure leaves the status unknown, which keeps the normal launcher. So
  // does an answer that has not ended after 8 s: a terminal that waits for it
  // (ReconnectingWebSocket.askAboutAccount) must not wait for ever.
  loadSetupStatus() {
    if (this.setupStatusPromise) return this.setupStatusPromise;
    this.setupStatusPromise = (async () => {
      try {
        const res = await fetch("/api/foundation/status", {
          signal: AbortSignal.timeout?.(8000),
        });
        if (res.status === 401) {
          // The sign-in ended on this open page: the one notice says it, so
          // the last known status stays and the launcher does not turn into
          // the "could not sign you in" card underneath the notice.
          if (
            window.AccessDenied?.signInNoticeCovers401?.({
              signInEnded: this.signInEnded,
              edgeSignIn: this.edgeSignIn,
            })
          ) {
            this.setupStatusStale = false;
            return this.setupStatus;
          }
          const body = await res.json().catch(() => null);
          this.setupStatus = { httpStatus: 401, reason: body?.reason || null };
          this.setupStatusStale = false;
          this.noteSetupAccess(this.setupStatus);
        } else if (res.ok) {
          this.setupStatus = await res.json();
          this.setupStatusStale = false;
          this.noteCompanySignIn(this.setupStatus);
          this.noteEdgeSignIn(this.setupStatus);
          this.noteInstanceName(this.setupStatus);
          this.noteUnavailableSurfaces(this.setupStatus);
          this.noteSetupAccess(this.setupStatus);
        }
      } catch {
        // Unknown status: New terminal and its refusal toast still work.
      } finally {
        this.setupStatusPromise = null;
      }
      return this.setupStatus;
    })();
    return this.setupStatusPromise;
  }

  planLauncherSetup() {
    return (
      window.WorkspaceLauncher?.planLauncherSetup?.(this.setupStatus, {
        refused: this.setupRefused,
        bootstrapError: this.setupBootstrapError,
        justFinished: this.setupJustFinished,
      }) || null
    );
  }

  // POST /api/bootstrap, shared by the Setup panel and the launcher's setup
  // card. Resolves { ok, payload, error } and never throws.
  async postBootstrap(token) {
    try {
      const body = window.SetupBootstrap?.buildBootstrapRequest
        ? window.SetupBootstrap.buildBootstrapRequest(token)
        : {};
      const res = await fetch("/api/bootstrap", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const payload = await res.json().catch(() => ({}));
      if (res.ok) return { ok: true, payload, error: null };
      // The server's reason IS the diagnosis ("Bootstrap token expired",
      // "Bootstrap token not found", "identity mismatch") — keep it verbatim.
      const error =
        payload.error ||
        payload.message ||
        window.AccessDenied?.describeAccessDenied?.(payload, {
          status: res.status,
        })?.text ||
        `Setup failed (HTTP ${res.status}).`;
      return { ok: false, payload, error };
    } catch {
      return {
        ok: false,
        payload: null,
        error: "Could not reach the server. Check your connection, then try again.",
      };
    }
  }

  // Either surface finished setup: the launcher card moves to step 2.
  onBootstrapFinished(payload) {
    // The same login now resolves to a person, so the server names a new
    // settings owner. Tell the settings store, or its next write would be
    // refused as another person's and this page would stop saving.
    void this.settingsStore?.reidentify?.();
    this.setupJustFinished = true;
    this.setupRefused = false;
    this.setupBootstrapError = null;
    this.setupStatusStale = true;
    const email = payload?.user?.email;
    // The launcher card itself says setup is finished; on a phone a toast
    // would cover its heading.
    if (!this.workspaceLauncherVisible) {
      this.notify({
        key: "setup-finished",
        kind: "success",
        title: "Setup finished",
        body: email
          ? `${email} is now the owner of this server.`
          : "You are now the owner of this server.",
      });
    }
    this.syncWorkspaceLauncher({ refresh: true });
  }

  async finishSetupFromLauncher(token) {
    if (this.launcherSetupBusy) return;
    this.launcherSetupBusy = true;
    const button = document.getElementById("launcher-finish-setup");
    if (button) button.disabled = true;
    try {
      const result = await this.postBootstrap(token);
      if (result.ok) {
        this.onBootstrapFinished(result.payload);
        return;
      }
      this.setupBootstrapError = result.error;
      this.syncWorkspaceLauncher({ refresh: true });
    } finally {
      this.launcherSetupBusy = false;
      if (button?.isConnected) button.disabled = false;
    }
  }

  async openFirstTerminalAfterSetup() {
    await this.createTerminal();
  }

  // "Finish setup" on a refusal: the launcher's setup card when no terminal
  // is open, otherwise the Setup panel with its doctor run, because the
  // panel's own Finish setup button appears only in the doctor's report.
  async openFinishSetup() {
    this.setupRefused = true;
    if (this.terminals.size === 0 && !this.bootstrapPending) {
      this.setupStatusStale = true;
      this.syncWorkspaceLauncher();
      await this.refreshWorkspaceLauncher({ focus: true });
      return;
    }
    await this.openSetupPanel();
    if (!this.setupState.report) await this.runSetupDoctor();
  }

  // The locked-terminal overlay's Open Setup: lead to Finish setup while no
  // owner exists, to the plain Setup panel otherwise (a missing grant).
  async openSetupForRefusal() {
    await this.loadSetupStatus();
    if (this.setupStatus?.bootstrap?.bootstrapped === false) {
      await this.openFinishSetup();
      return;
    }
    await this.openSetupPanel();
  }

  // One toast for a refused or failed request: the reason in plain words
  // (AccessDenied.planRefusalNotice) and the action that can fix it.
  showRefusalNotice({
    key,
    title,
    status,
    payload = null,
    message = "",
    retry = null,
    notice = null,
  } = {}) {
    // The account is turned off and the page says so already, on the card or
    // in the one notice: no second toast for it.
    if (
      payload?.reason === "user_disabled" &&
      window.AccessDenied?.callerAccountOff?.()
    ) {
      return this.showAccountDisabled();
    }
    const setupRefusal = payload?.reason === "bootstrap_required";
    // The setup card is (or, once page load settles, will be) on screen:
    // no terminal is open and the status plans a card for this refusal.
    const setupCardShowing =
      setupRefusal &&
      this.terminals.size === 0 &&
      window.WorkspaceLauncher?.planLauncherSetup?.(this.setupStatus, {
        refused: true,
        bootstrapError: this.setupBootstrapError,
      })?.kind === "setup";
    const planner = window.AccessDenied?.planRefusalNotice;
    const plan =
      notice ||
      (planner
        ? planner({
            title,
            status,
            payload,
            message,
            scope: key,
            setupCardShowing,
          })
        : {
            kind: "error",
            title,
            body: message,
            action: retry ? "retry" : null,
          });
    // Company sign-in: an ended session gets the one "Sign in again" notice.
    if (plan?.action === "signin") return this.showSignInEnded({ again: true });
    // Sign-in in front of DeckTerm: a 401 on an open page is the same one
    // notice, not a second toast in other words with a setup card under it.
    // The person asked for something, so a notice they closed comes back.
    if (
      Number(status) === 401 &&
      window.AccessDenied?.signInNoticeCovers401?.({
        signInEnded: this.signInEnded,
        edgeSignIn: this.edgeSignIn,
      })
    ) {
      return this.showSignInEnded({ again: true });
    }
    // A refusal that setup can lift also turns the launcher into the card.
    if (setupRefusal || Number(status) === 401) {
      if (setupRefusal) this.setupRefused = true;
      this.setupStatusStale = true;
      this.syncWorkspaceLauncher({ refresh: true });
    }
    if (!plan) return null;
    const actions = [];
    if (plan.action === "finish-setup") {
      actions.push({
        label: "Finish setup",
        primary: true,
        run: () => void this.openFinishSetup(),
      });
    } else if (plan.action === "setup") {
      actions.push({
        label: "Open Setup",
        primary: true,
        run: () => void this.openSetupPanel(),
      });
    } else if (plan.action === "reload") {
      actions.push({
        label: "Reload page",
        primary: true,
        run: () => window.location.reload(),
      });
    } else if (plan.action === "retry" && typeof retry === "function") {
      actions.push({ label: "Retry", primary: true, run: () => void retry() });
    }
    // One toast per kind of refusal: the same refusal replaces its earlier
    // toast (toast-service dedupes by key) instead of stacking copies.
    return this.notify({
      key: plan.key || key,
      kind: plan.kind || "error",
      title: plan.title || title,
      body: plan.body,
      actions,
    });
  }

  // Company sign-in (design 5.3-5.5). The server reports it through the
  // status answer: in that mode every actor's source is "oidc".
  noteCompanySignIn(status) {
    if (this.companySignIn || status?.auth?.actor?.source !== "oidc") return;
    this.companySignIn = true;
    void this.loadSignedInIdentity();
    this.refreshToolsSheetIfOpen();
  }

  // Sign-in in front of DeckTerm: the status answer names a person who came
  // through Cloudflare (a verified Access token, or the e-mail header of the
  // one-person tunnel mode). Kept for good, like companySignIn: once that
  // sign-in has ended, a status refresh answers 401 and names nobody.
  noteEdgeSignIn(status) {
    if (this.edgeSignIn) return;
    if (window.AccessDenied?.isEdgeSignInSource?.(status?.auth?.actor?.source)) {
      this.edgeSignIn = true;
    }
  }

  // "Say where you are": the instance's name (DECKTERM_INSTANCE_NAME) from
  // the status answer's runtime.instanceName, which needs the same sign-in as
  // the rest of the page. Untrusted text: checked again (page-title.js) and
  // drawn with textContent only, beside the brand mark and in the tab title.
  noteInstanceName(status) {
    const name =
      window.PageTitle?.normalizeInstanceName?.(status?.runtime?.instanceName) ??
      null;
    if (name === this.instanceName) return;
    this.instanceName = name;
    const label = document.getElementById("toolbar-instance");
    if (label) {
      label.textContent = name || "";
      label.hidden = !name;
      if (name) label.title = window.PageTitle.instanceLabelTitle(name);
      else label.removeAttribute("title");
    }
    // The same name under the titles of the tools and Sessions sheets, where
    // a phone shows it (its toolbar label yields to the tabs).
    for (const slot of document.querySelectorAll("[data-instance-name]")) {
      const text = slot.querySelector(".sheet-instance-name");
      if (text) text.textContent = name || "";
      slot.hidden = !name;
      if (name) slot.title = window.PageTitle.instanceLabelTitle(name);
      else slot.removeAttribute("title");
    }
    this.syncPageTitle();
    // The label takes toolbar room: measure the tab strip again, so the
    // label and the mark give way together when the tabs need the room.
    this.syncDesktopToolbarDensity();
  }

  // The browser tab title: "(2) dev · DeckTerm". `waiting` is the needs-you
  // count renderAgentsOverview reads for the Agents chip and panel (one
  // source, no poll of its own); a call without it keeps the last count. While
  // the person's account is turned off nobody can refresh it: no count.
  syncPageTitle(waiting = this.pageTitleWaiting) {
    this.pageTitleWaiting = waiting;
    const title = window.PageTitle?.pageTitle?.({
      instanceName: this.instanceName,
      waiting: window.AccessDenied?.callerAccountOff?.() ? 0 : waiting,
    });
    if (title && document.title !== title) document.title = title;
  }

  // Who is signed in, for the Sign out row: the display name and e-mail of
  // GET /api/auth/me, in memory only.
  async loadSignedInIdentity() {
    try {
      const res = await fetch("/api/auth/me", { credentials: "same-origin" });
      if (!res.ok) return;
      const me = await res.json();
      const pick = (value) =>
        typeof value === "string" && value.trim() ? value.trim() : "";
      const name = pick(me?.displayName);
      const email = pick(me?.email);
      this.signedInAs =
        name && email && name !== email ? `${name} (${email})` : name || email || null;
    } catch {
      return;
    }
    this.refreshToolsSheetIfOpen();
  }

  // The strip in the toolbar learned whether the host monitor answers this
  // person (web/host-monitor.js). Most people have the Monitor in More, which
  // is drawn when it opens; the toolbar is drawn again only for a pinned one.
  noteMonitorAvailable(available) {
    if (Boolean(this.monitorAvailable) === available) return;
    this.monitorAvailable = available;
    const pinned = ["desktop", "mobile"].some((mode) =>
      this.getLayoutPinnedActionIds(mode).includes("monitor"),
    );
    if (pinned) this.renderActionSurfaces();
    else this.refreshToolsSheetIfOpen();
    // Help keeps its rows once drawn, and one of them is the Monitor's.
    document.getElementById("help-shortcuts")?.replaceChildren();
    if (!document.getElementById("help-modal")?.classList.contains("hidden")) {
      this.renderHelpShortcuts();
    }
  }

  refreshToolsSheetIfOpen() {
    if (this.toolsSheet && !this.toolsSheet.classList.contains("hidden")) {
      this.renderToolsSheetGrid();
    }
  }

  // The sign-in ended on this open page: one notice with one action, shown
  // once per page (AccessDenied.signInEndedNotice, raisesSignInNotice).
  //   - Company sign-in: a terminal socket closed with 4401, a failed connect
  //     that /api/auth/me answered with 401, or an API call answered 401
  //     signin_required. The action is the sign-in page, and the notice stays
  //     until used: the server closed the terminals' sockets.
  //   - Sign-in in front of DeckTerm (Cloudflare Access): an API call got a
  //     401 that Access wrote, or any 401 where this page's person signed in
  //     there. The action is a reload, which leads through that sign-in. A
  //     terminal that is still connected keeps working meanwhile: this notice
  //     never closes a socket; a socket stops only when its own reconnect
  //     finds the sign-in ended (ReconnectingWebSocket.classifyReconnect). So
  //     this one can be closed. A refused poll does not bring it back; a
  //     refused request of the person, or a terminal that stops, does
  //     (`again`), so nothing they do goes unexplained.
  showSignInEnded({ again = false } = {}) {
    if (this.signingOut) return null;
    const raise =
      window.AccessDenied?.raisesSignInNotice?.({
        shown: this.signInEnded,
        closed: this.signInNoticeClosed,
        again,
      }) ?? !this.signInEnded;
    if (!raise) return null;
    this.signInEnded = true;
    this.signInNoticeClosed = false;
    const notice = window.AccessDenied?.signInEndedNotice?.({
      companySignIn: this.companySignIn,
    }) ?? {
      title: "Your sign-in has ended",
      body: "Reload the page to sign in again.",
      actionLabel: "Reload page",
      action: "reload",
      dismissible: true,
    };
    return this.notify({
      key: "signin-ended",
      kind: "warning",
      title: notice.title,
      body: notice.body,
      timeoutMs: 0,
      dismissible: notice.dismissible,
      onClose: (reason) => {
        if (reason !== "replaced") this.signInNoticeClosed = true;
      },
      actions: [
        {
          label: notice.actionLabel,
          primary: true,
          run: () =>
            notice.action === "signin"
              ? this.signInAgain()
              : window.location.reload(),
        },
      ],
    });
  }

  // The server refused something because this person's account is turned off
  // (web/api-client.js, or a terminal's own refusal check). The status answer
  // decides (noteSetupAccess), so one odd refusal never closes a working page.
  // Company sign-in signs such a person out, and that has its own notice.
  async noteAccountRefused() {
    if (this.companySignIn || window.AccessDenied?.callerAccountOff?.()) return;
    await this.loadSetupStatus();
  }

  // The status says that this person's account is turned off. The page stops
  // asking the server (every poll reads AccessDenied.callerAccountOff), closes
  // its terminals' connections and says it once: on the launcher's card when no
  // terminal is open, otherwise in one notice that stays, with the terminals'
  // last output in view. While the page is still restoring its terminals it
  // waits (setBootstrapPending). The New buttons are off at once. A reload is
  // the way back once the account is turned on again; nothing about this is
  // stored.
  showAccountDisabled() {
    this.stopForDisabledAccount();
    this.syncNewTerminalButtons();
    // What nobody can refresh any more is hidden or greyed (styles.css).
    document.body.dataset.accountOff = "true";
    this.syncPageTitle();
    this.updateAppBadge(0);
    this.closeOpenSettings();
    if (this.bootstrapPending) return null;
    // The refusal that led here may have put up a toast with the same words.
    window.ToastService?.dismiss?.("refusal:user_disabled");
    if (this.terminals.size === 0) {
      this.syncWorkspaceLauncher({ refresh: true });
      return null;
    }
    if (window.ToastService?.has?.("account-off")) return null;
    const notice = window.AccessDenied.accountOffNotice();
    return this.notify({
      key: "account-off",
      kind: "warning",
      title: notice.title,
      body: notice.body,
      timeoutMs: 0,
      dismissible: false,
      actions: [
        {
          label: notice.actionLabel,
          primary: true,
          run: () => window.location.reload(),
        },
      ],
    });
  }

  // The person pressed something that needs the server while their account is
  // turned off: nothing is sent, and the one card or notice says why. The
  // card's button takes the focus, so that the press is seen to be answered.
  explainAccountOff() {
    this.showAccountDisabled();
    document.getElementById("launcher-reload")?.focus({ preventScroll: true });
    return null;
  }

  // Settings on screen (a window, the phone sheet or an editor tab) would take
  // changes that are not saved any more, and lie over the card that says why.
  closeOpenSettings() {
    const sheet = document.getElementById("settings-sheet");
    const isTab = this.editorTabs?.model.state.tabs.some(
      (tab) => window.EditorTabs.tabKey(tab) === "settings:global",
    );
    const inIde = this.isIdeModeActive();
    const isOpen =
      this.surfaceWindowManager?.isOpen?.("settings") ||
      (sheet && !sheet.classList.contains("hidden")) ||
      (inIde && isTab);
    if (isOpen) void this.closeSettings();
    // IDE mode keeps its tabs while the terminals are shown: this one would
    // come back with it.
    if (isTab && !inIde) this.editorTabs.closeKey("settings:global");
  }

  stopForDisabledAccount() {
    for (const [id, t] of this.terminals) {
      t.ws?.stopForAccountOff?.();
      this.updateOverlay(id, "refused");
    }
  }

  // The sign-in page, coming back to this address afterwards.
  signInAgain() {
    const back = `${window.location.pathname}${window.location.search}`;
    window.location.assign(
      back && back !== "/"
        ? `/auth/login?return_to=${encodeURIComponent(back)}`
        : "/auth/login",
    );
  }

  // POST /api/auth/logout (web/api-client.js adds the request marker), then
  // the address the answer names: the issuer's sign-out page, which brings the
  // browser back to /auth/signed-out. Only an http(s) address is followed;
  // without one the browser goes to /auth/signed-out itself. A 401 means the
  // session had already ended, which is signed out too. Push goes off on this
  // device first, while the server still knows whose it is.
  async signOut() {
    if (this.signingOut) return;
    this.signingOut = true;
    try {
      await this.pushNotifications?.disableForSignOut?.();
    } catch {
      // Whatever happens to push, the session must end.
    }
    let res = null;
    try {
      res = await fetch("/api/auth/logout", {
        method: "POST",
        credentials: "same-origin",
      });
    } catch {
      res = null;
    }
    if (!res || (!res.ok && res.status !== 401)) {
      this.signingOut = false;
      this.notify({
        key: "sign-out-failed",
        kind: "error",
        title: "Sign-out did not work",
        body: "Check your connection, then try again.",
      });
      return;
    }
    const answer = res.ok ? await res.json().catch(() => null) : null;
    this.forgetSignedOutPerson();
    window.location.assign(this.signOutDestination(answer?.redirect));
  }

  // What the page keeps of the person in this browser and gets again from the
  // server, or can do without: the recent messages, the record of sessions,
  // the offline copy of the settings, the palette's recent list and the order
  // of the tabs. The old lists and settings that are not moved to a person yet
  // stay: this browser holds their only copy.
  forgetSignedOutPerson() {
    this.sessionRegistry?.clear();
    for (const [area, key] of [
      ["sessionStorage", window.ComposeSheet?.COMPOSE_HISTORY_STORAGE_KEY],
      ["localStorage", window.SettingsStore?.SETTINGS_CACHE_STORAGE_KEY],
      ["localStorage", window.PaletteProviders?.PALETTE_MRU_KEY],
      ["localStorage", window.ToolbarLayout?.TAB_ORDER_STORAGE_KEY],
    ]) {
      try {
        if (key) window[area].removeItem(key);
      } catch {
        // Storage is not available: nothing is kept there either.
      }
    }
  }

  signOutDestination(redirect) {
    if (typeof redirect === "string" && redirect) {
      try {
        const url = new URL(redirect, window.location.href);
        if (url.protocol === "https:" || url.protocol === "http:") {
          return url.href;
        }
      } catch {
        // Not an address: fall back to the signed-out page.
      }
    }
    return "/auth/signed-out";
  }

  setupViewportResizeHandling() {
    const scheduleViewportSync = () => {
      if (this.viewportSyncFrame) return;
      this.viewportSyncFrame = requestAnimationFrame(() => {
        this.viewportSyncFrame = 0;
        this.handleViewportResize({ fromViewportEvent: true });
      });
    };

    // Keyboard detection depends on focus as well as on height (a height
    // drop only counts as a keyboard while an input is focused), and the
    // Android resizes-content keyboard resizes the layout viewport too.
    window.addEventListener("resize", scheduleViewportSync);
    window.addEventListener("orientationchange", scheduleViewportSync);
    document.addEventListener("focusin", scheduleViewportSync);
    document.addEventListener("focusout", scheduleViewportSync);

    const viewport = window.visualViewport;
    if (viewport) {
      viewport.addEventListener("resize", scheduleViewportSync);
      viewport.addEventListener("scroll", scheduleViewportSync);
      if ("onscrollend" in viewport) {
        viewport.addEventListener("scrollend", scheduleViewportSync);
      }
    }
    // The bottom bars change height on their own (chips row, extra-keys
    // toggle, function keys); floating surfaces must follow them.
    if (typeof ResizeObserver === "function") {
      const observer = new ResizeObserver(() => this.syncBottomChromeInset());
      for (const id of ["extra-keys", "mobile-action-bar"]) {
        const el = document.getElementById(id);
        if (el) observer.observe(el);
      }
    }
    this.handleViewportResize({ fromViewportEvent: true });
  }

  // --bottom-chrome-inset: how much of the viewport bottom the touch chrome
  // (extra keys + action bar) covers. Touch tablets float Files/Git above the
  // terminal; styles.css stops them above this inset so they never cover the
  // keys and buttons. 0 on desktop.
  syncBottomChromeInset() {
    const compute = window.SurfaceWindows?.computeBottomChromeInset;
    if (typeof compute !== "function") return;
    let inset = 0;
    if (this.isTouchLayout()) {
      const rects = ["extra-keys", "mobile-action-bar"].map((id) => {
        const el = document.getElementById(id);
        return el && el.getClientRects().length
          ? el.getBoundingClientRect()
          : null;
      });
      const viewport = window.visualViewport;
      const viewportBottom = viewport
        ? viewport.offsetTop + viewport.height
        : window.innerHeight;
      inset = compute(viewportBottom, rects);
    }
    const value = `${inset}px`;
    if (this.bottomChromeInset === value) return;
    this.bottomChromeInset = value;
    document.documentElement.style.setProperty("--bottom-chrome-inset", value);
  }

  // Touch-first layouts: phones (mobile chrome) and coarse-pointer tablets.
  isTouchLayout() {
    return (
      platformDetector.isMobile ||
      (platformDetector.hasTouch && platformDetector.isCoarsePointer)
    );
  }

  setupTerminalRenderRecovery() {
    const recover = () => {
      if (!this.activeId) return;
      requestAnimationFrame(() => {
        this.performReconnectLayoutSync(this.activeId, {
          forceResize: true,
          scrollToPrompt: this.getReconnectScrollToPrompt(),
        });
      });
    };

    document.addEventListener("visibilitychange", () => {
      if (!document.hidden) recover();
    });
    window.addEventListener("pageshow", recover);
    window.addEventListener("focus", recover);
  }

  setupToolbarActions() {
    document.addEventListener("click", this.handleSurfaceActionClick);
  }

  // Width alone (smallScreen) misses a phone in landscape — e.g. 844x390 is
  // >=768px wide but is still a touch device with no hover, so
  // platformDetector.isMobile is true (it ORs in isCoarsePointer && noHover
  // independent of width). Consult both so a landscape phone gets mobile
  // chrome while a narrow desktop *window* still does too (bug:
  // landscape-phone-gets-desktop-chrome). isWindowedSurfaces() already makes
  // the same isMobile check for Files/Git/Tasks/Editor; this keeps the
  // toolbar/action-bar chrome decision consistent with it.
  getActiveChromeMode() {
    return platformDetector.smallScreen || platformDetector.isMobile
      ? "mobile"
      : "desktop";
  }

  // Stamps body.chrome-mobile so CSS can key off the SAME mobile decision as
  // getActiveChromeMode() (isMobile OR smallScreen) instead of only the
  // width-based @media breakpoints, which a landscape phone slips past.
  syncChromeModeClass() {
    document.body.classList.toggle(
      "chrome-mobile",
      this.getActiveChromeMode() === "mobile",
    );
  }

  getActionButtonConfig(actionId) {
    return ACTION_BUTTON_CONFIG[actionId] || null;
  }

  // The Monitor is offered only while the host monitor answers this person
  // (noteMonitorAvailable); every other action always is.
  isActionOffered(actionId) {
    return actionId !== "monitor" || Boolean(this.monitorAvailable);
  }

  getLayoutPinnedActionIds(mode) {
    const normalizedMode = mode === "mobile" ? "mobile" : "desktop";
    const state = this.getActionLayoutState();
    const key = normalizedMode === "mobile" ? "mobilePinned" : "desktopPinned";
    return Array.isArray(state[key]) ? [...state[key]] : [];
  }

  getToolsSheetActionIds(mode = this.getActiveChromeMode()) {
    const available =
      this.navigationSurface.getAvailableActionIds?.(
        mode,
        this.getLayoutPinnedActionIds(mode),
      ) || [];
    const actionIds = [...available];

    FIXED_TOOLS_SHEET_ACTION_IDS.forEach((actionId) => {
      if (!actionIds.includes(actionId)) {
        actionIds.push(actionId);
      }
    });
    if (this.companySignIn && !actionIds.includes("sign-out")) {
      actionIds.push("sign-out");
    }

    return actionIds.filter(
      (actionId) =>
        this.getActionButtonConfig(actionId) && this.isActionOffered(actionId),
    );
  }

  getPrimaryActionIds(mode) {
    const normalizedMode = mode === "mobile" ? "mobile" : "desktop";
    const actionIds = [...this.getLayoutPinnedActionIds(normalizedMode)];

    actionIds.push("more");

    return actionIds.filter(
      (actionId) =>
        this.getActionButtonConfig(actionId) && this.isActionOffered(actionId),
    );
  }

  getActionButtonId(actionId, surface) {
    const config = this.getActionButtonConfig(actionId);
    if (!config) return null;
    if (surface === "desktop-primary") return config.desktopId || null;
    if (surface === "mobile-primary") return config.mobileId || null;
    if (surface === "tools-sheet") return config.toolsId || null;
    return null;
  }

  createActionButton(
    actionId,
    surface,
    density = "normal",
    { showDescription = false } = {},
  ) {
    const config = this.getActionButtonConfig(actionId);
    if (!config) return null;

    const button = document.createElement("button");
    button.type = "button";
    button.dataset.action = config.action;
    button.dataset.actionId = actionId;
    button.dataset.actionSurface = surface;
    button.dataset.density = density;

    const elementId = this.getActionButtonId(actionId, surface);
    if (elementId) {
      button.id = elementId;
    }

    const label = config.label;
    // Sign out says who is signed in (text only, from /api/auth/me).
    const description =
      (actionId === "sign-out" && this.signedInAs
        ? `Signed in as ${this.signedInAs}`
        : config.description) || "";
    // Tooltip: "Label — what it does (Shortcut)". The name stays the label.
    button.title =
      window.FeatureGuide?.tooltipForAction?.(
        actionId,
        label,
        window.KeyboardShortcuts?.KEYBOARD_SHORTCUTS,
      ) || description || label;
    button.setAttribute("aria-label", label);
    if (description) {
      button.setAttribute("aria-description", description);
    }

    if (surface === "desktop-primary") {
      const toneClass =
        config.desktopTone === "primary"
          ? "toolbar-action-btn-primary"
          : "toolbar-action-btn-secondary";
      button.className = `toolbar-action-btn ${toneClass}`;
      if (actionId === "palette") {
        button.setAttribute("aria-haspopup", "dialog");
        button.setAttribute("aria-controls", "command-palette");
      }
    } else if (surface === "mobile-primary") {
      button.className = "mobile-action-btn";
    } else if (surface === "landscape-primary") {
      button.className = "landscape-action-btn";
    } else {
      button.className = "tools-sheet-btn";
    }

    const icon = document.createElement("i");
    icon.dataset.lucide = config.icon;
    button.appendChild(icon);

    const text = document.createElement("span");
    text.textContent = label;
    if (surface === "tools-sheet" && description && showDescription) {
      // Work-group rows are full width, so they have room for a second line
      // saying what the action does (the compact 2-column groups keep the
      // description in the tooltip / aria-description only).
      button.classList.add("has-description");
      const wrap = document.createElement("span");
      wrap.className = "tools-sheet-btn-text";
      text.className = "tools-sheet-btn-label";
      const detail = document.createElement("span");
      detail.className = "tools-sheet-btn-description";
      detail.textContent = description;
      wrap.append(text, detail);
      button.appendChild(wrap);
    } else {
      button.appendChild(text);
    }

    return button;
  }

  renderPrimaryActionBar(root, mode, surface) {
    if (!root) return;

    const actionIds = this.getPrimaryActionIds(mode);
    const density =
      this.navigationSurface.getActionDensityTier?.(
        mode,
        Math.max(0, actionIds.length - 1),
      ) || "normal";

    root.replaceChildren();
    root.dataset.density = density;

    if (surface === "mobile-primary") {
      // actionIds always includes the non-removable "more" slot (see
      // getPrimaryActionIds), so actionIds.length is never 0 even when every
      // pin has been removed — check the PINNED ids only (bug:
      // empty-mobile-action-bar). Pure decision lives in navigationSurface so
      // it's covered without a DOM.
      const pinnedActionIds = actionIds.filter((id) => id !== "more");
      const wasHidden = root.hidden;
      const isEmpty = !(
        this.navigationSurface.shouldShowMobileActionBar?.(pinnedActionIds) ??
        pinnedActionIds.length > 0
      );
      root.hidden = isEmpty;
      root.setAttribute("aria-hidden", isEmpty ? "true" : "false");
      root.style.setProperty(
        "--mobile-action-bar-columns",
        String(actionIds.length || 1),
      );
      // Hiding/showing the bar changes how much vertical space the
      // terminal/extra-keys have (--mobile-action-bar-height reclaimed) —
      // xterm's pixel-fit needs an explicit resize pass, CSS reflow alone
      // won't trigger it (mirrors ExtraKeysManager's row-2 collapse doing
      // the same via handleViewportResize).
      if (wasHidden !== isEmpty) {
        this.handleViewportResize?.();
      }
    }

    actionIds.forEach((actionId) => {
      if (actionId === "font-size") {
        root.appendChild(this.createFontSizeStepper(surface));
      } else {
        const button = this.createActionButton(actionId, surface, density);
        if (button) {
          root.appendChild(button);
        }
      }
    });
  }

  // Phone landscape hides the bottom action bar (styles.css), so its pinned
  // actions also render as icon buttons in the toolbar row (shown only under
  // body.phone-landscape). "More" is left out: the Menu button opens Tools.
  renderLandscapeActionBar(root) {
    if (!root) return;
    root.replaceChildren();
    this.getPrimaryActionIds("mobile")
      .filter((actionId) => actionId !== "more" && actionId !== "font-size")
      .forEach((actionId) => {
        const button = this.createActionButton(actionId, "landscape-primary");
        if (button) root.appendChild(button);
      });
  }

  // Width of every density-elastic toolbar group (primary actions, IDE
  // toggle, server-load chips) at each tier, measured by applying the tier and
  // reading the layout. Actions use scrollWidth (their bar clips).
  measureDesktopActionWidthsByTier(root) {
    const toolbar = this.toolbar;
    if (!root || !toolbar) return null;

    const ideButton = document.getElementById("ide-toggle-btn");
    const stats = document.getElementById("server-stats");
    const previousDensity = root.dataset.density || "normal";
    const previousTabDensity = toolbar.dataset.tabDensity || "";
    const tiers = window.ToolbarLayout?.TOOLBAR_DENSITY_TIERS || [
      "normal",
      "compact",
      "tight",
      "icon-only",
    ];
    const widthOf = (element) =>
      element && !element.hidden && element.offsetParent !== null
        ? Math.ceil(element.getBoundingClientRect().width || 0)
        : 0;
    const groups = { actions: {}, ide: {}, stats: {} };

    tiers.forEach((tier) => {
      root.dataset.density = tier;
      toolbar.dataset.tabDensity = tier;
      groups.actions[tier] = Math.ceil(root.scrollWidth);
      groups.ide[tier] = widthOf(ideButton);
      groups.stats[tier] = widthOf(stats);
    });

    root.dataset.density = previousDensity;
    if (previousTabDensity) {
      toolbar.dataset.tabDensity = previousTabDensity;
    } else {
      delete toolbar.dataset.tabDensity;
    }

    const sum = window.ToolbarLayout?.sumTierWidths;
    const widthsByTier = sum
      ? sum([groups.actions, groups.ide, groups.stats])
      : groups.actions;
    // Current (applied-tier) footprint of the same groups.
    widthsByTier.current =
      Math.ceil(root.getBoundingClientRect().width || 0) +
      widthOf(ideButton) +
      widthOf(stats);
    return widthsByTier;
  }

  // The parts of the load strip that take room: the three chips and, while the
  // GPU group is shown, its figures and marks, and the bars of the busy figure
  // when they may go without it (web/host-monitor.js marks them then).
  stripFigures() {
    const noGroup = document.getElementById("host-gpu-stats")?.hidden !== false;
    const parts =
      document
        .getElementById("server-stats")
        ?.querySelectorAll(
          ".stat, .host-gpu-figure, .host-gpu-mark, .host-gpu-bars[data-mark]",
        ) || [];
    return Array.from(parts)
      .filter((el) => !noGroup || el.classList.contains("stat"))
      .map((el) => ({ el, part: el.dataset.series || el.dataset.mark || el.id }));
  }

  // Every part of the strip shown, as before it was shared out.
  clearServerStatsFit() {
    delete this.toolbar.dataset.chips;
    delete this.toolbar.dataset.measuring;
    const stats = document.getElementById("server-stats");
    if (stats) stats.style.minWidth = "";
    // Also in a group that is hidden by now.
    for (const el of stats?.querySelectorAll("[data-no-room]") || []) {
      el.removeAttribute("data-no-room");
    }
    this.nameHiddenFigures();
  }

  // The strip's parts and the gaps between them as they are drawn right now.
  measureServerStats(stats) {
    const widthOf = (el) => el?.getBoundingClientRect().width || 0;
    const group = document.getElementById("host-gpu-stats");
    const figures = this.stripFigures().map((figure) => ({
      ...figure,
      width: widthOf(figure.el),
    }));
    const inGroup = figures.filter(
      ({ el, part }) => part !== "bars" && !el.classList.contains("stat"),
    );
    const widths = Object.fromEntries(figures.map(({ part, width }) => [part, width]));
    // The bars are measured inside the busy figure: with their gap they are the
    // part of its width that can go.
    if (widths.bars) {
      const busy = figures.find(({ part }) => part === "gpus.util");
      widths.bars += parseFloat(getComputedStyle(busy.el).columnGap) || 0;
      widths["gpus.util"] -= widths.bars;
    }
    return {
      widths,
      chipGap: parseFloat(getComputedStyle(stats).columnGap) || 0,
      groupLead: group ? parseFloat(getComputedStyle(group).marginLeft) || 0 : 0,
      groupEdge:
        inGroup.length > 0
          ? widthOf(group) - inGroup.reduce((sum, { width }) => sum + width, 0)
          : 0,
    };
  }

  // Shares out the room of the load strip once tier, brand and tabs are
  // settled. The room is what the three chips take as the tier's own rules
  // draw them (data-chips="bare", still set here) and freeRoom, the part of
  // the tab strip no tab uses. The strip never gets narrower than those chips,
  // so what is beside it stays where it is whatever the strip shows. The chips
  // are measured once with their boxes and once without (data-chips="plain");
  // toolbar-layout.js planLoadStrip decides, this measures and applies.
  fitServerStats(freeRoom) {
    const toolbar = this.toolbar;
    const stats = document.getElementById("server-stats");
    if (!stats) return;
    const widthOf = (el) => el?.getBoundingClientRect().width || 0;
    const chipsRoom = widthOf(stats);
    // A number is measured three characters wide and "100%" has four, so the
    // three chips can grow by three characters: the width of one number.
    const freeReserve = widthOf(stats.querySelector(".stat-value"));
    delete toolbar.dataset.chips;
    const boxed = this.measureServerStats(stats);
    toolbar.dataset.chips = "plain";
    const plain = this.measureServerStats(stats);
    const plan = window.ToolbarLayout?.planLoadStrip?.({
      chipsRoom,
      freeRoom,
      freeReserve,
      boxed,
      plain,
    });
    if (!plan || plan.boxes) delete toolbar.dataset.chips;
    delete toolbar.dataset.measuring;
    if (!plan) return;
    for (const { el, part } of this.stripFigures()) {
      if (boxed.widths[part] > 0 && !plan.shown.includes(part)) {
        el.setAttribute("data-no-room", "");
      }
    }
    stats.style.minWidth = `${chipsRoom}px`;
    this.nameHiddenFigures();
  }

  // A figure without room is not lost: the tooltip of each one that is shown
  // ends with a line that names it with its value. Safe to repeat: the line
  // is written only where it differs.
  nameHiddenFigures() {
    const text = (el, selector) => el.querySelector(selector)?.textContent || "";
    const figures = this.stripFigures().filter(({ el }) => !el.dataset.mark);
    const hidden = figures.filter(({ el }) => el.hasAttribute("data-no-room"));
    const line =
      window.ServerStatsFormat?.notShownLine?.(
        hidden.map(({ el }) => ({
          label: text(el, ".stat-label, .host-gpu-label"),
          value: text(el, ".stat-value, .host-gpu-value"),
        })),
      ) || "";
    for (const { el } of figures) {
      const own = el.title.split("\n")[0];
      const title = line && !el.hasAttribute("data-no-room") ? `${own}\n${line}` : own;
      if (el.title !== title) el.title = title;
    }
  }

  getDesktopTabLayout() {
    const tabs = this.tabs;
    if (!tabs) {
      return {
        rowCount: 1,
        visibleCount: 0,
        overflowCount: 0,
        tabWidth: 160,
        mode: "single",
      };
    }

    const tabCount = tabs.querySelectorAll(".tab").length;
    const availableWidth = Math.floor(tabs.getBoundingClientRect().width || 0);
    const baseTabWidth =
      tabCount <= 1 ? 280 : tabCount <= 2 ? 240 : tabCount <= 3 ? 200 : 160;
    // Wide screens: let tabs grow into the free strip (up to 360px, sharing
    // it as if there were one more tab, so a lone tab stays wider than each
    // of two) instead of leaving a dead gap before the directory field.
    const preferredTabWidth = Math.max(
      baseTabWidth,
      Math.min(360, Math.floor(availableWidth / (tabCount + 1)) - 4),
    );
    return (
      this.navigationSurface.getDesktopTabLayoutByWidth?.({
        availableWidth,
        tabCount,
        preferredTabWidth,
        minTabWidth: 96,
        wrapThresholdWidth: 118,
        maxRows: 2,
        gap: 4,
      }) || {
        rowCount: 1,
        visibleCount: tabCount,
        overflowCount: 0,
        tabWidth: 160,
        mode: "single",
      }
    );
  }

  getDesktopTabReserveWidth(tabCount) {
    const shared = window.ToolbarLayout?.getDesktopTabReserveWidth;
    if (shared) return shared(tabCount);
    const count = Math.max(0, Math.trunc(Number(tabCount) || 0));
    if (!count) return 0;
    const widthFor = (columns, tabWidth) =>
      columns * tabWidth + Math.max(0, columns - 1) * 4;
    if (count <= 4) return widthFor(count, 144);
    return Math.max(widthFor(5, 118), widthFor(Math.ceil(count / 2), 96));
  }

  syncDesktopTabLayout() {
    const toolbar = this.toolbar;
    const tabs = this.tabs;
    if (!toolbar || !tabs) return false;

    if (this.getActiveChromeMode() !== "desktop") {
      delete toolbar.dataset.tabRows;
      delete tabs.dataset.layout;
      delete tabs.dataset.rows;
      delete tabs.dataset.overflowCount;
      tabs.style.removeProperty("--desktop-tab-columns");
      tabs.style.removeProperty("--desktop-tab-width");
      return false;
    }

    const previousLayout = tabs.dataset.layout || "single";
    const previousRows = tabs.dataset.rows || "1";
    const layout = this.getDesktopTabLayout();
    const columnCount = Math.max(
      1,
      Math.ceil(layout.visibleCount / Math.max(1, layout.rowCount)),
    );

    tabs.dataset.layout = layout.mode;
    tabs.dataset.rows = String(layout.rowCount);
    tabs.dataset.overflowCount = String(layout.overflowCount);
    tabs.style.setProperty("--desktop-tab-columns", String(columnCount));
    tabs.style.setProperty("--desktop-tab-width", `${layout.tabWidth}px`);
    toolbar.dataset.tabRows = String(layout.rowCount);

    return (
      previousLayout !== layout.mode || previousRows !== String(layout.rowCount)
    );
  }

  tabCopyStageFits(tab, stage, slack = 0) {
    const copy = tab?.querySelector(".tab-copy");
    const label = tab?.querySelector(".tab-label");
    const meta = tab?.querySelector(".tab-meta");
    const badge = tab?.querySelector(".tab-signal-badge");
    const close = tab?.querySelector(".tab-close");
    if (!copy || !label) return true;

    if (stage === "truncated") {
      return copy.getBoundingClientRect().width >= 72 + slack;
    }

    const labelFits = label.scrollWidth <= label.clientWidth + 1 - slack;
    const secondary =
      meta && !meta.hidden ? meta : badge && !badge.hidden ? badge : null;
    const secondaryFits =
      !secondary || secondary.scrollWidth <= secondary.clientWidth + 1 - slack;
    if (!labelFits || !secondaryFits) {
      return false;
    }

    if (!close) {
      return true;
    }

    const closeRect = close.getBoundingClientRect();
    const labelRect = label.getBoundingClientRect();
    const secondaryRect = secondary
      ? secondary.getBoundingClientRect()
      : labelRect;

    return (
      Math.max(labelRect.right, secondaryRect.right) <=
      closeRect.left + 1 - slack
    );
  }

  // Copy-fit stage order, roomiest first. Index comparisons drive the
  // hysteresis below.
  static TAB_COPY_FIT_STATES = [
    "roomy",
    "compact",
    "wrapped",
    "truncated",
    "cramped",
  ];

  syncDesktopTabCopyFit(tab) {
    if (!tab) return false;

    // The stages are measured with the badge's full word, as before look
    // polish A; whether the badge shows only its dot is decided after them
    // (syncDesktopTabBadgeFits), so it never changes a stage.
    if (tab.dataset.badgeFit) delete tab.dataset.badgeFit;
    const previous = tab.dataset.copyFit || "";
    const copy = tab.querySelector(".tab-copy");
    const label = tab.querySelector(".tab-label");
    if (!copy || !label) {
      delete tab.dataset.copyFit;
      return previous !== "";
    }

    const states = ["roomy", "compact", "wrapped"];
    let nextState = "truncated";

    for (const state of states) {
      tab.dataset.copyFit = state;
      if (this.tabCopyStageFits(tab, state)) {
        nextState = state;
        break;
      }
    }

    if (nextState === "truncated") {
      tab.dataset.copyFit = nextState;
      if (!this.tabCopyStageFits(tab, nextState)) {
        nextState = "cramped";
      }
    }

    // Hysteresis: borderline measurements would otherwise flip-flop a tab
    // between adjacent stages on successive syncs (each flip re-truncates
    // labels — visible flicker). Upgrading to a ROOMIER stage requires the
    // fit to pass with headroom; downgrades (content stopped fitting) apply
    // immediately.
    const order = TerminalManager.TAB_COPY_FIT_STATES;
    const prevIdx = order.indexOf(previous);
    const nextIdx = order.indexOf(nextState);
    if (prevIdx !== -1 && nextIdx !== -1 && nextIdx < prevIdx) {
      tab.dataset.copyFit = nextState;
      if (!this.tabCopyStageFits(tab, nextState, 12)) {
        nextState = previous;
      }
    }

    tab.dataset.copyFit = nextState;
    return previous !== nextState;
  }

  syncDesktopTabCopyFits() {
    const toolbar = this.toolbar;
    const tabs = this.tabs;
    if (!tabs) return false;

    if (this.getActiveChromeMode() !== "desktop") {
      let cleared = false;
      tabs.querySelectorAll(".tab").forEach((tab) => {
        if (tab.dataset.badgeFit) delete tab.dataset.badgeFit;
        if (tab.dataset.copyFit) {
          delete tab.dataset.copyFit;
          cleared = true;
        }
      });
      return cleared;
    }

    const beforeHeight = Math.ceil(
      toolbar?.getBoundingClientRect().height || 0,
    );
    let changed = false;
    tabs.querySelectorAll(".tab").forEach((tab) => {
      if (this.syncDesktopTabCopyFit(tab)) {
        changed = true;
      }
    });

    const afterHeight = Math.ceil(toolbar?.getBoundingClientRect().height || 0);
    this.syncDesktopTabBadgeFits(tabs);
    return changed || beforeHeight !== afterHeight;
  }

  // Badges that carry a leading dot (an agent's name, "Running"). Ports and
  // worktree badges have no dot to fall back to and stay as they were.
  static TAB_BADGE_DOT_SIGNALS = ["agent", "agent-responding", "running"];

  // Look polish A: a tab never shows a cut word in its badge. When the
  // badge's word does not fit the room the tab's copy-fit stage gives it,
  // the badge shows its dot only, as a whole small pill (data-badge-fit=
  // "dot" on the tab; web/styles.css keeps the badge's slot, so the label
  // keeps every pixel). The full word stays in the badge's text, so the
  // tab's tooltip and accessible name still carry it. Run right after the
  // stage pass, whose last measurement left the layout up to date: every
  // tab is read first and written after, so this adds no layout pass, only
  // two width reads per tab with a visible badge.
  syncDesktopTabBadgeFits(tabs) {
    if (!tabs) return;
    const decisions = Array.from(tabs.querySelectorAll(".tab")).map(
      (tab) => [tab, this.tabBadgeNeedsDot(tab)],
    );
    for (const [tab, dot] of decisions) {
      if (dot) tab.dataset.badgeFit = "dot";
      else if (tab.dataset.badgeFit) delete tab.dataset.badgeFit;
    }
  }

  tabBadgeNeedsDot(tab) {
    const badge = tab?.querySelector(".tab-signal-badge");
    if (!badge || badge.hidden) return false;
    if (
      !TerminalManager.TAB_BADGE_DOT_SIGNALS.includes(tab.dataset.primarySignal)
    ) {
      return false;
    }
    return badge.scrollWidth > badge.clientWidth + 1;
  }

  syncToolbarOverlayOffset() {
    const toolbarHeight = Math.ceil(
      this.toolbar?.getBoundingClientRect().height || 0,
    );
    if (toolbarHeight > 0) {
      document.documentElement.style.setProperty(
        "--toolbar-overlay-offset",
        `${toolbarHeight}px`,
      );
    }
  }

  syncDesktopToolbarDensity() {
    const toolbar = this.toolbar;
    const actionBar = document.getElementById("desktop-primary-actions");
    if (!toolbar || !actionBar) return;

    if (this.getActiveChromeMode() !== "desktop") {
      delete toolbar.dataset.tabDensity;
      delete toolbar.dataset.brand;
      delete toolbar.dataset.instance;
      this.clearServerStatsFit();
      this.lastDesktopDensityTier = null;
      this.syncDesktopTabLayout();
      this.syncToolbarOverlayOffset();
      return;
    }

    // Every width below is measured with the brand mark and the instance
    // name shown in full, so neither the tier nor the brand plan depends on
    // what gave way last time (no flip-flop at a boundary).
    if (toolbar.dataset.brand) delete toolbar.dataset.brand;
    if (toolbar.dataset.instance) delete toolbar.dataset.instance;
    // The same for the load strip: until fitServerStats() below it is the
    // three chips as the tier's plain rules draw them, without the GPU group,
    // so the group never changes the tier, the brand or the tabs.
    this.clearServerStatsFit();
    toolbar.dataset.chips = "bare";
    // Its numbers count three characters each, whatever they are now, so no
    // change of digits moves a tier, a tab or a figure.
    toolbar.dataset.measuring = "";

    // Budget: the elastic groups (actions, IDE toggle, server-load chips)
    // plus the tab strip share one width; the tabs keep their reserve and
    // the tier is the roomiest whose elastic footprint fits the rest.
    const widthsByTier = this.measureDesktopActionWidthsByTier(actionBar);
    const elasticWidth =
      widthsByTier?.current ??
      Math.ceil(actionBar.getBoundingClientRect().width || 0);
    const tabsWidth = Math.ceil(this.tabs?.getBoundingClientRect().width || 0);
    const tabCount = this.tabs?.querySelectorAll(".tab").length || 0;
    const availableWidth = Math.max(
      0,
      elasticWidth + tabsWidth - this.getDesktopTabReserveWidth(tabCount),
    );
    const fallbackDensity =
      actionBar.dataset.density ||
      this.navigationSurface.getActionDensityTier?.(
        "desktop",
        Math.max(0, this.getPrimaryActionIds("desktop").length - 1),
      ) ||
      "normal";

    const nextDensity =
      widthsByTier &&
      this.navigationSurface.getDesktopActionDensityTierByWidth?.({
        availableWidth,
        normalWidth: widthsByTier.normal,
        compactWidth: widthsByTier.compact,
        tightWidth: widthsByTier.tight,
        iconOnlyWidth: widthsByTier["icon-only"],
        // Hysteresis against the tier this method last chose (not the
        // initial render's guess), so a window near a boundary keeps one
        // tier instead of moving every tab 35-55px on each sync.
        previousTier: this.lastDesktopDensityTier || null,
        upgradeMargin: 24,
      });

    const density = nextDensity || fallbackDensity;
    if (nextDensity) this.lastDesktopDensityTier = nextDensity;
    actionBar.dataset.density = density;
    toolbar.dataset.tabDensity = density;

    // When the strip is still short of its reserve at the chosen tier, the
    // brand group gives way: the mark first, then the instance name shrinks,
    // then it hides (toolbar-layout.js planToolbarBrand decides; this only
    // measures and applies). Each width includes the gap the element takes.
    const brand = toolbar.querySelector(".toolbar-brand");
    const label = toolbar.querySelector(".toolbar-instance");
    // The gap of the flex row the group sits in (its own parent is
    // display: contents, so the gap belongs to an ancestor).
    const rowGap = (el) => {
      let row = el?.parentElement;
      while (row && getComputedStyle(row).display === "contents") {
        row = row.parentElement;
      }
      return row ? parseFloat(getComputedStyle(row).columnGap) || 0 : 0;
    };
    const outerWidth = (el) => {
      if (!el || el.hidden) return 0;
      const width = el.getBoundingClientRect().width || 0;
      return width > 0 ? Math.ceil(width + rowGap(el)) : 0;
    };
    const labelWidth = outerWidth(label);
    const compactWidth = labelWidth
      ? Math.ceil(
          (parseFloat(
            getComputedStyle(label).getPropertyValue(
              "--toolbar-instance-compact-width",
            ),
          ) || 0) + rowGap(label),
        )
      : 0;
    const plan = window.ToolbarLayout?.planToolbarBrand?.({
      tabsWidth: Math.floor(this.tabs?.getBoundingClientRect().width || 0),
      reserveWidth: this.getDesktopTabReserveWidth(tabCount),
      brandWidth: outerWidth(brand),
      labelWidth,
      labelCompactWidth: compactWidth,
      tabCount,
    });
    if (plan?.brand === "hidden") toolbar.dataset.brand = "hidden";
    if (plan && plan.label !== "full") toolbar.dataset.instance = plan.label;

    const tabLayoutChanged = this.syncDesktopTabLayout();
    const tabCopyFitChanged = this.syncDesktopTabCopyFits();
    this.fitServerStats(
      window.ToolbarLayout?.getFreeTabStripWidth?.({
        ...this.getDesktopTabLayout(),
        tabsWidth: Math.floor(this.tabs?.getBoundingClientRect().width || 0),
        tabCount,
      }) || 0,
    );
    if (tabLayoutChanged || tabCopyFitChanged) {
      requestAnimationFrame(() => {
        const active = this.getActiveTerminal();
        if (!active) return;
        this.fitTerminalState(active);
        this.syncTerminalSize(this.activeId);
      });
    }

    this.syncToolbarOverlayOffset();
  }

  scheduleDesktopToolbarDensitySync() {
    if (this.desktopToolbarDensityFrame) return;
    this.desktopToolbarDensityFrame = requestAnimationFrame(() => {
      this.desktopToolbarDensityFrame = 0;
      this.syncDesktopToolbarDensity();
    });
  }

  renderToolsSheetGrid() {
    const grid = this.toolsSheet?.querySelector("#tools-sheet-grid");
    if (!grid) return;

    const mode = this.getActiveChromeMode();
    const actionIds = this.getToolsSheetActionIds(mode);
    const fontSizePinned =
      this.getLayoutPinnedActionIds(mode).includes("font-size");
    grid.replaceChildren();
    grid.dataset.mode = mode;
    grid.dataset.empty = "false";

    const terminalActions = new Set([
      "clipboard",
      "select-text",
      "paste",
      "toggle-extra-keys",
      "wrap-lines",
      "dock-sessions",
      "fullscreen",
    ]);
    const preferenceActions = new Set(["settings", "setup", "help", "sign-out"]);
    const groups = [
      {
        label: "Work",
        describe: true,
        ids: actionIds.filter(
          (id) =>
            id !== "font-size" &&
            !terminalActions.has(id) &&
            !preferenceActions.has(id),
        ),
      },
      {
        label: "Terminal",
        // Select text sits right after Clipboard (it is a fixed entry, so it
        // arrives at the end of actionIds).
        ids: (() => {
          const ids = actionIds.filter(
            (id) => terminalActions.has(id) && id !== "select-text",
          );
          if (actionIds.includes("select-text")) {
            const at = ids.indexOf("clipboard");
            ids.splice(at >= 0 ? at + 1 : ids.length, 0, "select-text");
          }
          return ids;
        })(),
        fontSize: !fontSizePinned,
      },
      {
        label: "Preferences and help",
        ids: actionIds.filter((id) => preferenceActions.has(id)),
      },
    ];
    for (const group of groups) {
      if (!group.ids.length && !group.fontSize) continue;
      const heading = document.createElement("h3");
      heading.className = "tools-sheet-group-title";
      heading.textContent = group.label;
      grid.appendChild(heading);
      for (const actionId of group.ids) {
        const button = this.createActionButton(
          actionId,
          "tools-sheet",
          "normal",
          {
            showDescription:
              group.describe === true || actionId === "sign-out",
          },
        );
        if (button) grid.appendChild(button);
      }
      if (group.fontSize)
        grid.appendChild(this.createFontSizeStepper("tools-sheet"));
    }
    this.syncFontSizeStepper();
    // The sheet is rebuilt at runtime, after the one-time page bootstrap icon
    // pass. Hydrate the newly inserted placeholders so the compact stepper and
    // dynamic action buttons never render as empty hit targets.
    if (window.lucide?.createIcons) {
      window.lucide.createIcons();
    }
  }

  createFontSizeStepper(surface = "tools-sheet") {
    const inToolbar = surface === "desktop-primary";
    const group = document.createElement("div");
    group.id = inToolbar ? "desktop-font-size" : "tools-sheet-font-size";
    group.className = inToolbar
      ? "font-size-stepper toolbar-font-stepper"
      : "font-size-stepper tools-sheet-font-stepper";
    group.dataset.actionId = "font-size";
    group.dataset.actionSurface = surface;
    group.setAttribute("role", "group");
    group.setAttribute("aria-label", "Font size");

    const label = document.createElement("span");
    label.className = "tools-sheet-font-label";
    label.textContent = "Font size";
    group.appendChild(label);

    const controls = document.createElement("span");
    controls.className = "tools-sheet-font-controls";

    const createStepButton = (action, labelText, iconName) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "tools-sheet-font-button";
      button.dataset.action = action;
      button.dataset.actionSurface = surface;
      button.setAttribute("aria-label", labelText);
      button.title = labelText;
      const icon = document.createElement("i");
      icon.dataset.lucide = iconName;
      button.appendChild(icon);
      return button;
    };

    controls.appendChild(
      createStepButton("font-decrease", "Decrease font size", "minus"),
    );
    const value = document.createElement("output");
    value.className = "tools-sheet-font-value";
    value.setAttribute("aria-live", "polite");
    controls.appendChild(value);
    controls.appendChild(
      createStepButton("font-increase", "Increase font size", "plus"),
    );
    group.appendChild(controls);
    return group;
  }

  syncFontSizeStepper() {
    document.querySelectorAll(".font-size-stepper").forEach((group) => {
      const value = group.querySelector("output");
      if (value) {
        value.textContent = group.classList.contains("toolbar-font-stepper")
          ? `${this.fontSize}`
          : `${this.fontSize}px`;
      }
      const decrease = group.querySelector('[data-action="font-decrease"]');
      const increase = group.querySelector('[data-action="font-increase"]');
      if (decrease) decrease.disabled = this.fontSize <= 8;
      if (increase) increase.disabled = this.fontSize >= 32;
    });
  }

  // The tab strip follows the active tab. Where the strip scrolls sideways (a
  // phone shows about one tab; a narrow desktop strip scrolls once two rows
  // are full) a switch, a new terminal or a closed one could leave the active
  // tab out of view, and so could the strip getting narrower (on a phone the
  // agents chip takes room from it the moment an agent needs you). The strip
  // moves only as far as needed, and only then: a person who scrolled the
  // strip to look at other tabs is left alone until the next switch or until
  // a tab is added or removed.
  //
  // Where the strip should be scrolled to for the active tab to be in view,
  // or null when it is in view (or nothing scrolls).
  activeTabScrollTarget() {
    const tabs = this.tabs;
    const tab = tabs?.querySelector(".tab.active");
    if (!tabs || !tab) return null;
    if (tabs.scrollWidth <= tabs.clientWidth + 1) return null;
    const stripBox = tabs.getBoundingClientRect();
    const tabBox = tab.getBoundingClientRect();
    const next = this.navigationSurface.getTabStripScrollLeft?.({
      scrollLeft: tabs.scrollLeft,
      viewWidth: tabs.clientWidth,
      contentWidth: tabs.scrollWidth,
      tabStart:
        tabBox.left - stripBox.left - tabs.clientLeft + tabs.scrollLeft,
      tabWidth: tabBox.width,
    });
    return Number.isFinite(next) && Math.abs(next - tabs.scrollLeft) >= 1
      ? next
      : null;
  }

  revealActiveTab() {
    const next = this.activeTabScrollTarget();
    if (next !== null) this.tabs.scrollLeft = next;
    this.activeTabInView = true;
  }

  // Once per frame, after the layout of a new or removed tab has settled.
  scheduleRevealActiveTab() {
    if (this.revealActiveTabFrame) return;
    this.revealActiveTabFrame = requestAnimationFrame(() => {
      this.revealActiveTabFrame = 0;
      this.revealActiveTab();
    });
  }

  setupActiveTabReveal() {
    if (!this.tabs || typeof MutationObserver === "undefined") return;
    new MutationObserver(() => this.scheduleRevealActiveTab()).observe(
      this.tabs,
      { childList: true },
    );
    // Every move of the strip (the person's, or the reveal's own) notes
    // whether the active tab is still in view.
    this.tabs.addEventListener(
      "scroll",
      () => {
        this.activeTabInView = this.activeTabScrollTarget() === null;
      },
      { passive: true },
    );
    // A strip that changes its width keeps the active tab in view, unless
    // the person had scrolled it away.
    if (typeof ResizeObserver === "undefined") return;
    new ResizeObserver(() => {
      if (this.activeTabInView !== false) this.scheduleRevealActiveTab();
    }).observe(this.tabs);
  }

  setupDesktopTabOverflowScroll() {
    if (!this.tabs) return;

    this.tabs.addEventListener(
      "wheel",
      (event) => {
        if (this.getActiveChromeMode() !== "desktop") return;
        if (this.tabs.dataset.layout !== "scroll") return;
        if (this.tabs.scrollWidth <= this.tabs.clientWidth + 1) return;

        const primaryDelta =
          Math.abs(event.deltaX) > 0 ? event.deltaX : event.deltaY;
        if (!Number.isFinite(primaryDelta) || primaryDelta === 0) return;

        event.preventDefault();
        this.tabs.scrollLeft += primaryDelta;
      },
      { passive: false },
    );
  }

  renderActionSurfaces() {
    this.syncChromeModeClass();
    this.renderPrimaryActionBar(
      document.getElementById("desktop-primary-actions"),
      "desktop",
      "desktop-primary",
    );
    this.renderPrimaryActionBar(
      document.getElementById("mobile-action-bar"),
      "mobile",
      "mobile-primary",
    );
    this.renderLandscapeActionBar(
      document.getElementById("landscape-primary-actions"),
    );
    this.renderToolsSheetGrid();
    initLucideIcons();
    this.syncSurfaceButtonState();
    this.updateWrapButton();
    this.updateLinkedViewButton();
    this.scheduleDesktopToolbarDensitySync();
  }

  // Whether the Files explorer and the Git panel / IDE SCM view are on screen
  // right now. Windowed surfaces can be open simultaneously; the exclusive
  // right-surface notion only applies to the mobile sheets.
  getFilesGitVisibility(surface = this.getRightSurface()) {
    const windowed = this.isWindowedSurfaces();
    let filesOpen = windowed
      ? Boolean(this.fileExplorer?.isOpen)
      : surface === "files";
    let gitOpen = windowed
      ? Boolean(
          window.gitManager &&
          !window.gitManager.panel?.classList.contains("hidden"),
        )
      : surface === "git";
    // IDE mode: Files/Git mirror the sidebar view (the explorer element is
    // permanently "open" there, so its isOpen flag would keep Files lit).
    if (this.isIdeModeActive() && this.ideShell) {
      const sidebarOpen = !this.ideShell.isSidebarCollapsed?.();
      const view = this.ideShell.activeView?.();
      filesOpen =
        Boolean(this.surfaceWindowManager?.isOpen?.("files")) ||
        (sidebarOpen && view === window.IdeShell?.VIEW_EXPLORER);
      gitOpen =
        Boolean(this.surfaceWindowManager?.isOpen?.("git")) ||
        (sidebarOpen && view === window.IdeShell?.VIEW_SCM);
    }
    return { filesOpen, gitOpen };
  }

  syncSurfaceButtonState() {
    const surface = this.getRightSurface();
    const moreOpen = Boolean(
      this.toolsSheet && !this.toolsSheet.classList.contains("hidden"),
    );
    const tasksOpen = Boolean(
      document.getElementById("task-panel") &&
      !document.getElementById("task-panel").classList.contains("hidden"),
    );
    const setupOpen = Boolean(
      document.getElementById("setup-panel") &&
      !document.getElementById("setup-panel").classList.contains("hidden"),
    );
    const monitorPanel = this.getMonitorPanel();
    const monitorOpen = Boolean(
      monitorPanel && !monitorPanel.classList.contains("hidden"),
    );
    const paletteOpen = this.isCommandPaletteOpen();

    const { filesOpen, gitOpen } = this.getFilesGitVisibility(surface);
    const ideMode = this.isIdeModeActive();

    document.querySelectorAll("[data-action-id]").forEach((button) => {
      const actionId = button.dataset.actionId;
      if (actionId === "files") {
        button.classList.toggle("active", filesOpen);
      } else if (actionId === "git") {
        button.classList.toggle("active", gitOpen);
      } else if (actionId === "tasks") {
        button.classList.toggle("active", tasksOpen);
      } else if (actionId === "setup") {
        button.classList.toggle("active", setupOpen);
      } else if (actionId === "monitor") {
        button.classList.toggle("active", monitorOpen);
      } else if (actionId === "settings") {
        button.classList.toggle(
          "active",
          Boolean(this.surfaceWindowManager?.isOpen?.("settings")),
        );
      } else if (actionId === "more") {
        button.classList.toggle("active", moreOpen);
      } else if (actionId === "palette") {
        button.classList.toggle("active", paletteOpen);
      } else if (actionId === "dock-sessions") {
        button.classList.toggle("active", Boolean(this.dockState?.enabled));
      } else if (actionId === "ide") {
        button.classList.toggle("active", ideMode);
        button.setAttribute("aria-pressed", ideMode ? "true" : "false");
      } else if (actionId === "agents") {
        const agentsShown = this.isAgentsOverviewShown();
        button.classList.toggle("active", agentsShown);
        button.setAttribute("aria-pressed", agentsShown ? "true" : "false");
      }
      // Files/Git toolbar buttons are toggles: announce the state too.
      if (
        button.classList.contains("toolbar-action-btn") &&
        (actionId === "files" || actionId === "git")
      ) {
        button.setAttribute(
          "aria-pressed",
          button.classList.contains("active") ? "true" : "false",
        );
      }
    });

    const agentsToggle = this.agentsPanelToggle;
    if (agentsToggle) {
      const agentsShown = this.isAgentsOverviewShown();
      const label = agentsShown
        ? "Hide the Agents panel"
        : "Show the Agents panel";
      agentsToggle.setAttribute("aria-pressed", agentsShown ? "true" : "false");
      agentsToggle.setAttribute("aria-label", label);
      agentsToggle.title = `${label} (Ctrl+Shift+L)`;
      // IDE mode drives its Agents view, not the hidden desktop panel.
      agentsToggle.setAttribute(
        "aria-controls",
        ideMode ? "agents-ide-view" : "agents-panel",
      );
    }
  }

  async handleSurfaceAction(action, button) {
    if (action === "linked-view") this.createLinkedView();
    else if (action === "file-manager") await this.openFileExplorer();
    else if (action === "git") await this.openGitPanel();
    else if (action === "tasks") await this.openTaskPanel();
    else if (action === "setup") await this.openSetupPanel();
    else if (action === "monitor") {
      // A figure of the GPU group (it names a series) opened the Monitor by
      // its own event already.
      if (!button?.dataset.series) await this.openMonitorPanel();
    } else if (action === "settings") await this.openSettings();
    else if (action === "toggle-tools-sheet") this.toggleToolsSheet();
    else if (action === "open-dir-picker") this.openDirPicker();
    else if (action === "clipboard") this.clipboardManager.togglePanel();
    else if (action === "copy") this.copySelection();
    else if (action === "paste") await this.pasteClipboard();
    else if (action === "compose") this.openComposeSheet();
    else if (action === "select-text") this.openSelectTextSheet();
    else if (action === "font-decrease") this.changeFontSize(-1);
    else if (action === "font-increase") this.changeFontSize(1);
    else if (action === "toggle-extra-keys") this.extraKeys?.toggle();
    else if (action === "fullscreen") this.toggleFullscreen();
    else if (action === "wrap-lines") this.toggleWrapLines();
    else if (action === "dock-sessions") this.toggleSessionsDock();
    else if (action === "toggle-ide") this.toggleIdeMode();
    else if (action === "agents") this.toggleAgentsPanel();
    else if (action === "help") this.openHelp();
    else if (action === "palette") this.toggleCommandPalette();
    else if (action === "sign-out") await this.signOut();

    if (
      button?.closest("#tools-sheet") &&
      action !== "toggle-tools-sheet" &&
      action !== "palette" &&
      action !== "font-decrease" &&
      action !== "font-increase"
    ) {
      this.closeToolsSheet();
    }

    if (button?.closest("#tools-sheet") && action === "palette") {
      this.closeToolsSheet();
    }

    this.syncSurfaceButtonState();
  }

  handleSurfaceActionClick(event) {
    const button = event.target.closest("[data-action]");
    if (!button || button.disabled) return;
    void this.handleSurfaceAction(button.dataset.action, button);
  }

  getCurrentDirectoryValue() {
    return (
      this.directoryInput?.value.trim() ||
      this.toolsSheetDirectoryInput?.value.trim() ||
      ""
    );
  }

  markDirectoryDraftEdited() {
    this.directoryDraftEditedAt = Date.now();
  }

  shouldPreserveDirectoryDraft(nextValue) {
    const activeElement = document.activeElement;
    const directoryFocused =
      activeElement === this.directoryInput ||
      activeElement === this.toolsSheetDirectoryInput;
    const hasRecentDraft =
      Date.now() - (this.directoryDraftEditedAt || 0) < DIRECTORY_DRAFT_LOCK_MS;
    const currentValue = this.getCurrentDirectoryValue();

    return (
      (directoryFocused || hasRecentDraft) &&
      Boolean(currentValue) &&
      currentValue !== nextValue
    );
  }

  normalizeWorkspaceCwd(value) {
    const cwd = String(value || "").trim();
    if (!cwd) return "";
    if (cwd === "/") return cwd;
    return cwd.replace(/\/+$/, "");
  }

  setDirectoryValue(
    value,
    { force = false, userDraft = false, persist = true } = {},
  ) {
    const next = String(value || "");
    if (userDraft) {
      this.markDirectoryDraftEdited();
    } else if (!force && this.shouldPreserveDirectoryDraft(next)) {
      return this.getCurrentDirectoryValue();
    }

    if (this.directoryInput && this.directoryInput.value !== next) {
      this.directoryInput.value = next;
    }
    if (this.directoryInput) this.directoryInput.title = next;
    if (
      this.toolsSheetDirectoryInput &&
      this.toolsSheetDirectoryInput.value !== next
    ) {
      this.toolsSheetDirectoryInput.value = next;
    }
    if (this.toolsSheetDirectoryInput)
      this.toolsSheetDirectoryInput.title = next;
    // Persist the last directory as the canonical files.defaultCwd. Write
    // directly to the store (NOT via runtime.apply) to avoid re-dispatching the
    // applyDefaultCwd side effect on every cwd change / OSC7 update (which would
    // recurse). The value is only a navigation default; the backend file gates
    // remain the authorization boundary (Codex #4 — do not trust it).
    // persist:false — a live cwd the shell merely `cd`-ed into is shown but
    // never saved: only values the user commits become the default.
    if (persist) this.settingsStore?.set("files.defaultCwd", next);
  }

  setupToolsSheet() {
    if (!this.toolsSheet) return;

    const close = () => this.closeToolsSheet({ restoreFocus: true });

    this.toolsSheet
      .querySelector(".tools-sheet-backdrop")
      ?.addEventListener("click", close);
    this.toolsSheet
      .querySelector("#tools-sheet-close")
      ?.addEventListener("click", close);
    // Modal sheet: Escape closes it, Tab cycles inside it.
    this.toolsSheet.addEventListener("keydown", (event) => {
      if (this.toolsSheet.classList.contains("hidden")) return;
      if (event.key === "Escape" && !event.isComposing) {
        event.preventDefault();
        event.stopPropagation();
        close();
        return;
      }
      if (event.key !== "Tab") return;
      const focusable = this.getToolsSheetFocusableElements();
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      const inside = this.toolsSheet.contains(document.activeElement);
      if (event.shiftKey && (document.activeElement === first || !inside)) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && (document.activeElement === last || !inside)) {
        event.preventDefault();
        first.focus();
      }
    });
  }

  getToolsSheetFocusableElements() {
    const panel = this.toolsSheet?.querySelector(".tools-sheet-panel");
    if (!panel || this.toolsSheet.classList.contains("hidden")) return [];
    return Array.from(
      panel.querySelectorAll(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter(
      (element) =>
        !element.hidden &&
        !element.closest("[hidden], .hidden") &&
        element.getClientRects().length > 0,
    );
  }

  // First control on open: the first action tile (not the directory field,
  // which would pop the on-screen keyboard on touch).
  focusToolsSheetFirstControl() {
    const focusable = this.getToolsSheetFocusableElements();
    const target =
      focusable.find((element) => element.closest("#tools-sheet-grid")) ||
      focusable.find(
        (element) =>
          !element.matches('input:not([type="checkbox"]), textarea'),
      ) ||
      focusable[0];
    target?.focus({ preventScroll: true });
  }

  // The visible More / Menu trigger that should get focus back on close.
  getToolsSheetTrigger() {
    const opener = this.toolsSheetOpener;
    if (
      opener?.isConnected &&
      !this.toolsSheet?.contains(opener) &&
      opener.getClientRects().length > 0
    ) {
      return opener;
    }
    return (
      Array.from(
        document.querySelectorAll(
          '#toolbar-toggle, [data-action="toggle-tools-sheet"]',
        ),
      ).find(
        (element) =>
          !this.toolsSheet?.contains(element) &&
          element.getClientRects().length > 0,
      ) || null
    );
  }

  setupTaskPanel() {
    const panel = document.getElementById("task-panel");
    if (!panel) return;

    const intro = panel.querySelector("#task-panel-intro");
    if (intro) intro.textContent = window.FeatureGuide?.PANEL_INTROS?.tasks || "";

    panel
      .querySelector(".task-panel-backdrop")
      ?.addEventListener("click", () => this.closeTaskPanel());
    panel
      .querySelector("#task-panel-close")
      ?.addEventListener("click", () => this.closeTaskPanel());
    panel.querySelector("#task-form")?.addEventListener("submit", (event) => {
      event.preventDefault();
      void this.createTaskFromForm();
    });
    panel.querySelector("#task-list")?.addEventListener("click", (event) => {
      const item = event.target.closest("[data-task-id]");
      if (!item) return;
      this.selectTask(item.dataset.taskId);
    });
    panel
      .querySelector("#task-view-toggle")
      ?.addEventListener("click", () => this.toggleTaskViewMode());
    panel.querySelector("#task-detail")?.addEventListener("click", (event) => {
      const button = event.target.closest("[data-task-action]");
      if (!button) return;
      void this.handleTaskAction(button.dataset.taskAction);
    });
  }

  setupSetupPanel() {
    const panel = document.getElementById("setup-panel");
    if (!panel) return;

    panel
      .querySelector(".setup-panel-backdrop")
      ?.addEventListener("click", () => this.closeSetupPanel());
    panel
      .querySelector("#setup-panel-close")
      ?.addEventListener("click", () => this.closeSetupPanel());
    panel
      .querySelector("#setup-run-doctor")
      ?.addEventListener("click", () => this.runSetupDoctor());
    panel
      .querySelector("#setup-apply-safe")
      ?.addEventListener("click", () => this.applySetupProfile());
    panel
      .querySelector("#setup-profile")
      ?.addEventListener("change", (event) =>
        this.pickSetupProfile(event.target.value),
      );
    panel.addEventListener("click", (event) => {
      const toggle = event.target.closest("[data-setup-details-toggle]");
      if (!toggle) return;
      const details = panel.querySelector("#setup-snippets");
      if (!details) return;
      const isHidden = details.hasAttribute("hidden");
      if (isHidden) {
        details.removeAttribute("hidden");
        toggle.textContent = "Hide details";
      } else {
        details.setAttribute("hidden", "");
        toggle.textContent = "Show details";
      }
    });
  }

  setupMonitorPanel() {
    const panel = this.getMonitorPanel();
    if (!panel) return;
    const intro = panel.querySelector("#monitor-panel-intro");
    if (intro) {
      intro.textContent = window.FeatureGuide?.PANEL_INTROS?.monitor || "";
    }
    const close = () => this.closeMonitorPanel();
    panel
      .querySelector(".setup-panel-backdrop")
      ?.addEventListener("click", close);
    panel
      .querySelector("#monitor-panel-close")
      ?.addEventListener("click", close);
    // The browser's Back and Forward, and a phone's back gesture.
    window.addEventListener("popstate", () => this.followMonitorAddress());
    // Escape closes the sheet; in a window it is the window's own key. The
    // view keeps it for itself while something inside it is open.
    panel.addEventListener("keydown", (event) => {
      if (event.key !== "Escape" || event.isComposing) return;
      if (this.isPanelInSurfaceWindow(panel)) return;
      event.preventDefault();
      event.stopPropagation();
      close();
    });
    // The GPU figures and the CPU, RAM and Disk chips (web/host-monitor.js).
    document.addEventListener("deckterm:host-monitor-open", (event) => {
      void this.openMonitorPanel({ series: event.detail?.series });
    });
    // The view asks nothing while the page is hidden.
    document.addEventListener("visibilitychange", () => {
      if (!panel.classList.contains("hidden")) this.monitorView?.wake?.();
    });
  }

  getMonitorPanel() {
    return document.getElementById("monitor-panel");
  }

  // The keyboard is in the open Monitor. What focuses a terminal by itself (a
  // reconnect, the second look of focusTerminal) then leaves it there.
  monitorHasKeyboard() {
    const panel = this.getMonitorPanel();
    return Boolean(
      panel &&
        !panel.classList.contains("hidden") &&
        panel.contains(document.activeElement),
    );
  }

  getTaskPanel() {
    return document.getElementById("task-panel");
  }

  getSetupPanel() {
    return document.getElementById("setup-panel");
  }

  getSessionsPanel() {
    return document.getElementById("sessions-panel");
  }

  setupSessionsPanel() {
    const panel = this.getSessionsPanel();
    if (!panel) return;
    panel
      .querySelector(".task-panel-backdrop")
      ?.addEventListener("click", () => this.closeSessionsPanel());
    panel
      .querySelector("#sessions-panel-close")
      ?.addEventListener("click", () => this.closeSessionsPanel());
    panel
      .querySelector("#sessions-refresh-btn")
      ?.addEventListener("click", () => this.refreshSessionsPanel());
    panel.querySelector("#sessions-new-btn")?.addEventListener("click", () => {
      this.closeSessionsPanel({ restoreFocus: false });
      void this.createTerminal();
    });
    panel.addEventListener("keydown", (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        this.closeSessionsPanel();
        return;
      }
      if (event.key !== "Tab") return;
      // The phone sheet is modal and traps Tab; the desktop window is not.
      if (this.isPanelInSurfaceWindow(panel)) return;
      const focusable = this.getSessionsFocusableElements();
      if (focusable.length === 0) return;
      const first = focusable[0];
      const last = focusable[focusable.length - 1];
      if (event.shiftKey && document.activeElement === first) {
        event.preventDefault();
        last.focus();
      } else if (!event.shiftKey && document.activeElement === last) {
        event.preventDefault();
        first.focus();
      }
    });
    const list = panel.querySelector("#sessions-list");
    list?.addEventListener("click", (event) => {
      const row = event.target.closest("[data-session-id]");
      if (!row) return;
      void this.handleSessionRowActivate(row.dataset.sessionId);
    });
    // Keyboard affordance: rows are role="button", so Enter/Space activate them.
    list?.addEventListener("keydown", (event) => {
      if (event.key !== "Enter" && event.key !== " ") return;
      const row = event.target.closest("[data-session-id]");
      if (!row) return;
      event.preventDefault();
      void this.handleSessionRowActivate(row.dataset.sessionId);
    });
    panel
      .querySelector("#sessions-next-agent")
      ?.addEventListener("click", () => {
        void this.goToNextAgent().then((went) => {
          if (went) this.closeSessionsPanel({ restoreFocus: false });
        });
      });
  }

  getSessionsFocusableElements() {
    const panel = this.getSessionsPanel();
    if (!panel || panel.classList.contains("hidden")) return [];
    return Array.from(
      panel.querySelectorAll(
        'button:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ),
    ).filter((element) => !element.hidden && element.offsetParent !== null);
  }

  // Shared escaper with a local copy when it is missing: never returns the
  // input unchanged.
  escapeHtml(text) {
    if (typeof window !== "undefined" && window.HtmlEscape?.escapeHtml) {
      return window.HtmlEscape.escapeHtml(text);
    }
    return String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // A Sessions-sheet row for an operator (design 2026-11-14): name, folder,
  // status, the "operator" chip, and "Open" (an attached view).
  renderOperatorSessionRow(s, tierOptions, now) {
    const overview = window.AgentOverview;
    const signals = window.TaskSignals;
    const tier = overview.statusTier(s, {}, tierOptions);
    const activityAt = signals?.sessionActivityAt?.(s) || 0;
    const activity =
      activityAt && signals?.formatActivityAge
        ? signals.formatActivityAge(now - activityAt)
        : "";
    // Escaping happens inside the shared row builder (session-actions.js).
    return window.SessionActions.renderOperatorSessionRowHtml({
      id: s.id,
      tier,
      tooltip: overview.tooltipFor(s, tier),
      icon: overview.TIER_ICONS[tier],
      word: overview.TIER_LABELS[tier] || "",
      name: s.operatorName,
      agent: s.operatorAgent || "",
      cwd: s.cwd || "",
      activity,
    });
  }


  async handleSessionRowActivate(sessionId) {
    if (!sessionId) return;
    const operatorName =
      window.AgentOverview?.operatorNameFromRowId?.(sessionId) ?? null;
    if (operatorName) {
      await this.openOperatorView(operatorName);
      this.closeSessionsPanel({ restoreFocus: false });
      return;
    }
    const session = (this._sessionCatalog || []).find(
      (s) => s.id === sessionId,
    );
    if (!session) {
      // Catalog moved on under us — re-fetch rather than act on stale data.
      await this.refreshSessionsPanel();
      return;
    }
    const action = window.SessionActions.planSessionRowAction(session, {
      isLocallyOpen: this.terminals.has(sessionId),
    });
    switch (action.kind) {
      case "focus":
        this.switchTo(sessionId);
        break;
      case "attach":
        if (window.AccessDenied?.callerAccountOff?.()) {
          this.explainAccountOff();
          break;
        }
        // A double click must not mount the session twice (the Agents
        // panel shares this guard).
        this.sessionAttachesInFlight ||= new Set();
        if (this.sessionAttachesInFlight.has(sessionId)) break;
        this.sessionAttachesInFlight.add(sessionId);
        try {
          await this.cancelScheduledTerminalClose(sessionId);
          await this.reconnectToTerminal(
            sessionId,
            session.cwd,
            this.sessionRegistry.get(sessionId),
            {
              backendMode: session.backendMode || null,
              supportsLinkedView: Boolean(session.supportsLinkedView),
            },
          );
        } finally {
          this.sessionAttachesInFlight.delete(sessionId);
        }
        this.switchTo(sessionId);
        break;
      case "open-here":
        await this.createTerminal(false, { cwd: session.cwd });
        break;
      case "resume":
        await this.resumeAgentSession(sessionId);
        break;
    }
    this.updateSessionsAvailableBadge();
    this.closeSessionsPanel({ restoreFocus: false });
  }

  // S3 one-tap resume: the server reopens the agent conversation of an ENDED
  // session in a new terminal in the agent's folder (POST
  // /api/terminals/:id/resume, through the normal create path). Only ever
  // called from a tap or a key press on a "Resume" control, never at boot
  // or on reconnect.
  async resumeAgentSession(sessionId) {
    const session = (this._sessionCatalog || []).find(
      (s) => s?.id === sessionId,
    );
    const resume = window.SessionActions?.resumeInfo?.(session);
    if (!session || !resume) {
      await this.refreshSessionsPanel();
      return false;
    }
    // A double tap must not start the agent twice.
    this.agentResumesInFlight ||= new Set();
    if (this.agentResumesInFlight.has(sessionId)) return false;
    this.agentResumesInFlight.add(sessionId);
    const url = `/api/terminals/${encodeURIComponent(sessionId)}/resume`;
    let result = null;
    try {
      result = await this.createTerminal(false, {
        cwd: resume.cwd,
        createRequest: ({ cols, rows }) =>
          fetch(url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({ cols, rows }),
          }),
      });
    } finally {
      this.agentResumesInFlight.delete(sessionId);
    }
    if (result?.resumed && result.resumed.typed === false) {
      this.notify({
        key: "agent-resume-folder",
        kind: "info",
        title: "Opened a shell without resuming",
        body: `${resume.cwd} is no longer available, so ${resume.agent} was not started.`,
      });
    }
    if (result?.resumed?.typed) {
      // The server cleared the ended row's resume data: drop the button now
      // instead of waiting for the next catalog refresh.
      this._sessionCatalog = (this._sessionCatalog || []).map((s) =>
        s?.id === sessionId ? { ...s, resume: null } : s,
      );
    }
    this.renderAgentsOverview();
    this.queueTelemetryRefresh(0);
    return Boolean(result);
  }

  // Desktop: Sessions is a SurfaceWindow (non-modal, terminals stay usable);
  // phones keep the modal sheet. Either way the 1 s termination countdown
  // runs only while the list is on screen.
  async openSessionsPanel() {
    const panel = this.getSessionsPanel();
    if (!panel) return;
    const wasHidden = panel.classList.contains("hidden");
    this.closeSurfacesForOpen("sessions");
    // Captured after the More sheet closed (it hands focus to its trigger).
    if (wasHidden || !this.sessionsReturnFocus) {
      this.sessionsReturnFocus =
        document.activeElement instanceof HTMLElement &&
        !panel.contains(document.activeElement)
          ? document.activeElement
          : document.getElementById("sessions-btn");
    }
    const inWindow = await this.mountOverlayPanel("sessions", panel, () =>
      this.closeSessionsPanel(),
    );
    panel
      .querySelector(".sessions-panel-shell")
      ?.setAttribute("aria-modal", inWindow ? "false" : "true");
    panel.classList.remove("hidden");
    panel.setAttribute("aria-hidden", "false");
    window.SheetMotion?.sheetEnter(panel, { wasHidden });
    document
      .getElementById("sessions-btn")
      ?.setAttribute("aria-expanded", "true");
    const refreshed = this.refreshSessionsPanel();
    clearInterval(this.sessionsCountdownTimer);
    this.sessionsCountdownTimer = setInterval(
      () => this.updateSessionTerminationCountdowns(),
      1000,
    );
    this.syncSurfaceButtonState();
    if (!inWindow) {
      panel
        .querySelector("#sessions-panel-close")
        ?.focus({ preventScroll: true });
      return;
    }
    // Park focus on Refresh while the list loads, then move it to the first
    // row (or New session for an empty list) unless the user moved it.
    const parked = panel.querySelector("#sessions-refresh-btn");
    parked?.focus({ preventScroll: true });
    const listState = await refreshed;
    this.focusSessionsWindowAfterRender(panel, listState, parked);
  }

  focusSessionsWindowAfterRender(panel, listState, parked) {
    if (panel.classList.contains("hidden")) return;
    // "Open here" and "Resume" rows create a terminal on Enter; never land
    // on one.
    const safeRow = panel.querySelector(
      '#sessions-list .session-row:not([data-row-action="open-here"]):not([data-row-action="resume"])',
    );
    const target = window.SurfaceWindows?.planSessionsWindowFocus?.({
      listState,
      focusUnchanged: Boolean(parked) && document.activeElement === parked,
      hasSafeRow: Boolean(safeRow),
    });
    const el =
      target === "row"
        ? safeRow
        : target === "new"
          ? panel.querySelector("#sessions-new-btn")
          : null;
    el?.focus({ preventScroll: true });
  }

  toggleSessionsPanel() {
    const panel = this.getSessionsPanel();
    if (!panel) return;
    const open = !panel.classList.contains("hidden");
    const inWindow = open && this.isPanelInSurfaceWindow(panel);
    const plan =
      window.SurfaceWindows?.planSurfaceToggle?.({
        open,
        frontmost: inWindow
          ? Boolean(this.surfaceWindowManager?.isFrontmost?.("sessions"))
          : undefined,
      }) || (open ? "close" : "open");
    if (plan === "close") this.closeSessionsPanel();
    else if (plan === "front") {
      this.surfaceWindowManager?.bringToFront("sessions");
      const row = panel.querySelector(
        '#sessions-list .session-row:not([data-row-action="open-here"]):not([data-row-action="resume"])',
      );
      if (row) row.focus({ preventScroll: true });
      else panel.querySelector("#sessions-refresh-btn")?.focus();
    } else void this.openSessionsPanel();
  }

  closeSessionsPanel({ restoreFocus = true } = {}) {
    const panel = this.getSessionsPanel();
    if (!panel) return;
    const inWindow = this.isPanelInSurfaceWindow(panel);
    const wasOpen = !panel.classList.contains("hidden");
    panel.classList.add("hidden");
    panel.setAttribute("aria-hidden", "true");
    // The phone sheet slides away, inert from now on (look slice 15); a
    // window closes at once (the stylesheet gives it no leave).
    window.SheetMotion?.sheetLeave(panel, {
      panel: panel.querySelector(".task-panel-shell"),
      wasOpen,
    });
    if (inWindow) this.surfaceWindowManager?.close("sessions");
    clearInterval(this.sessionsCountdownTimer);
    this.sessionsCountdownTimer = null;
    document
      .getElementById("sessions-btn")
      ?.setAttribute("aria-expanded", "false");
    this.syncSurfaceButtonState();
    const returnTarget = this.sessionsReturnFocus;
    this.sessionsReturnFocus = null;
    if (!restoreFocus) return;
    if (!inWindow) {
      if (returnTarget?.isConnected) {
        returnTarget.focus({ preventScroll: true });
      }
      return;
    }
    // A window can outlive its opener's visibility (palette, More sheet,
    // toast): fall back to the terminal the user was working in.
    if (!this.restorePanelFocus(returnTarget)) this.focusActiveTerminalSoft();
  }

  updateSessionsAvailableBadge(sessions = this._sessionCatalog || []) {
    const trigger = document.getElementById("sessions-btn");
    const badge = document.getElementById("sessions-available-badge");
    if (!trigger || !badge) return;
    const available = Array.isArray(sessions)
      ? sessions.filter((session) => {
          const live =
            session?.active === true ||
            session?.status === "active" ||
            session?.sessionStatus === "active";
          return live && session?.id && !this.terminals.has(session.id);
        }).length
      : 0;
    badge.hidden = available === 0;
    badge.textContent = available > 99 ? "99+" : String(available || "");
    const label = available ? `Sessions, ${available} available` : "Sessions";
    trigger.setAttribute("aria-label", label);
    trigger.title =
      window.FeatureGuide?.formatTooltip({
        label,
        description: window.FeatureGuide.describeAction("sessions"),
      }) || label;
  }

  async refreshSessionsPanel() {
    const list = document.getElementById("sessions-list");
    if (!list) return;
    list.innerHTML = "<div class='task-item'>Loading sessions…</div>";
    // The sentence of a refusal that explains itself stands alone.
    let explained = false;
    try {
      if (window.AccessDenied?.callerAccountOff?.()) {
        // The refusal the server would give, unasked.
        explained = true;
        throw new Error(window.AccessDenied.accountOffNotice().body);
      }
      const operatorsPromise = this.fetchOperatorCatalog();
      const res = await fetch("/api/terminals", {
        headers: { "x-deckterm-client-id": this.clientInstanceId },
      });
      if (!res.ok) {
        // The refusal in plain words (web/access-denied.js), not "HTTP 403".
        const body = await res.json().catch(() => null);
        const { status } = res;
        explained = Boolean(
          window.AccessDenied?.describeAccessDenied?.(body, { status }),
        );
        throw new Error(
          window.AccessDenied?.refusalText?.(body, { status }) ||
            `HTTP ${res.status}`,
        );
      }
      const terminalRows = await res.json();
      // Keep the catalog so the click handler can resolve cwd/flags per row.
      this._sessionCatalog = terminalRows;
      this._operatorCatalog = await operatorsPromise;
      this.updateSessionsAvailableBadge(terminalRows);
      this.renderAgentsOverview();
      // Running operators (sessions outside DeckTerm) are rows here too.
      const sessions = this.agentsOverviewSessions();
      if (!sessions.length) {
        list.innerHTML = "<div class='task-item'>No sessions yet.</div>";
        return "empty";
      }
      const signals = window.TaskSignals;
      const seen = this.getAttentionSeenMap();
      const now = Date.now();
      // Agents overview order (needs you > done > working > idle > shell).
      const overview = window.AgentOverview;
      const tierOptions = this.agentsOverviewOptions();
      const ordered = signals?.orderSessionsForPanel
        ? signals.orderSessionsForPanel(sessions, seen, tierOptions)
        : sessions;
      list.innerHTML = ordered
        .map((s) => {
          if (overview?.isOperatorRow?.(s)) {
            return this.renderOperatorSessionRow(s, tierOptions, now);
          }
          const isLocallyOpen = this.terminals.has(s.id);
          const action = window.SessionActions.planSessionRowAction(s, {
            isLocallyOpen,
          });
          const status = s.sessionStatus || s.status || "unknown";
          const mode = s.mode || "write";
          const title =
            signals?.sessionDisplayTitle?.(s) || s.cwd || "Terminal";
          const tier = overview?.statusTier?.(s, seen, tierOptions) ?? null;
          // Tier numbers are not in sort order (Error is 7), so the tiers
          // with an icon are named one by one.
          const tierIcon =
            tier !== null &&
            (tier <= overview.TIER_IDLE ||
              tier === overview.TIER_RESUMABLE ||
              tier === overview.TIER_ERROR)
              ? {
                  tier,
                  icon: overview.TIER_ICONS[tier],
                  label: overview.TIER_LABELS[tier],
                  tooltip: overview.tooltipFor(s, tier),
                  kind: tier === overview.TIER_ERROR ? "error" : "",
                }
              : null;
          const unseen = signals?.hasUnseenAttention?.(s, seen[s.id], {
            isActiveVisible: s.id === this.getActiveVisibleTerminalId(),
          });
          const attentionKind = unseen ? s.attention.kind : "";
          const attentionText = attentionKind
            ? [s.attention.title, s.attention.body].filter(Boolean).join(" — ")
            : "";
          // A needs-input notification the agent is still waiting on beats
          // agentState ("thinking" is only "no new output"). It is fresh while
          // the agent is not streaming and nothing (typing, agent output) has
          // happened since it arrived; the slack covers the prompt render.
          const attentionAt = Number(s.attention?.at) || 0;
          const freshNeedsInput =
            s.attention?.kind === "needs-input" &&
            attentionAt > 0 &&
            String(s.agentState || "").toLowerCase() !== "responding" &&
            (Number(s.lastActivityAt) || 0) <= attentionAt + 15_000;
          // The screen-rule status, when the server has one, wins over
          // agentState (which only says whether output is flowing). The
          // word is the state's word, as in the Agents panel
          // (web/agent-overview.js agentChipState); "" when the attention
          // pill already says "Needs you".
          const agentState = overview.agentChipState({
            agentStatus: s.agentStatus,
            agentState: s.agentState,
            attentionKind,
            freshNeedsInput,
          });
          const agentChip = s.agentName
            ? { kind: "agent", name: s.agentName, state: agentState }
            : action.kind === "resume"
              ? { kind: "resume", agent: action.agent }
              : s.running
                ? { kind: "running" }
                : null;
          const activityAt = signals?.sessionActivityAt?.(s) || 0;
          const activity =
            activityAt && signals?.formatActivityAge
              ? signals.formatActivityAge(now - activityAt)
              : "";
          const meta = [
            status,
            mode,
            s.sessionName ? "tmux" : "",
            activity ? `last activity ${activity}` : "",
          ];
          const rowTitle =
            action.kind === "resume"
              ? overview?.resumeTooltip?.(s) || action.label
              : `Session ${s.id}`;
          // Escaping happens inside the shared row builder (session-actions.js).
          return window.SessionActions.renderSessionRowHtml({
            id: s.id,
            actionKind: action.kind,
            actionLabel: action.label,
            statusClass: action.statusClass,
            attentionKind,
            attentionLabel: attentionKind
              ? ATTENTION_KIND_LABELS[attentionKind] || "Attention"
              : "",
            attentionText,
            tier,
            tierIcon,
            rowTitle,
            title,
            cwd: s.cwd || "",
            agentChip,
            meta,
            terminationAt: Number(s.terminationScheduledAt) || 0,
            endFailed: Boolean(s.endFailed),
          });
        })
        .join("");
      this.updateSessionTerminationCountdowns();
      return "rows";
    } catch (err) {
      list.innerHTML = `<div class='task-item'>${explained ? "" : "Failed to load sessions: "}${this.escapeHtml(err?.message)}</div>`;
      return "error";
    }
  }

  updateSessionTerminationCountdowns() {
    let expired = false;
    document.querySelectorAll("[data-termination-at]").forEach((element) => {
      const remainingMs = Number(element.dataset.terminationAt) - Date.now();
      if (remainingMs <= 0) {
        element.textContent = "Ending now…";
        expired = true;
        return;
      }
      const totalSeconds = Math.ceil(remainingMs / 1000);
      const minutes = Math.floor(totalSeconds / 60);
      const seconds = totalSeconds % 60;
      element.textContent = `Restorable · ends in ${minutes}:${String(seconds).padStart(2, "0")}`;
    });
    if (expired && !this.sessionsExpiryRefreshPending) {
      this.sessionsExpiryRefreshPending = true;
      setTimeout(() => {
        this.sessionsExpiryRefreshPending = false;
        if (!this.getSessionsPanel()?.classList.contains("hidden")) {
          void this.refreshSessionsPanel();
        }
      }, 1500);
    }
  }

  async cancelScheduledTerminalClose(sessionId) {
    try {
      await fetch(
        `/api/terminals/${encodeURIComponent(sessionId)}/close-later`,
        {
          method: "DELETE",
          headers: { "x-deckterm-client-id": this.clientInstanceId },
        },
      );
    } catch {
      // The WebSocket attach path also cancels the deadline server-side.
    }
  }

  setTaskStatus(message) {
    const status = document.getElementById("task-status");
    if (status) status.textContent = message || "";
  }

  async openTaskPanel({ focusTitle = false } = {}) {
    const panel = this.getTaskPanel();
    if (!panel) return;

    this.closeSurfacesForOpen("tasks");
    if (this.isWindowedSurfaces()) {
      await this.openSurfaceWindow("tasks", {
        title: "Tasks",
        icon: "▦",
        contentEl: panel,
        bounds: { x: 20, y: 8, width: 60, height: 80 },
        minWidthPx: 420,
        onClose: () => this.closeTaskPanel(),
      });
    } else {
      this.releaseSurfaceWindowContent("tasks", panel);
    }
    panel.classList.remove("hidden");
    panel.setAttribute("aria-hidden", "false");
    const rootInput = panel.querySelector("#task-project-root");
    if (rootInput && !rootInput.value) {
      rootInput.value = this.getCurrentDirectoryValue() || "";
    }
    await this.refreshTasks();
    await this.refreshHarnessOptions();
    if (focusTitle) {
      panel.querySelector("#task-title")?.focus();
    }
    this.syncSurfaceButtonState();
  }

  // Rebuild the worker/judge provider selects from live availability probes.
  // Best-effort only: on any failure the static claude/codex options baked
  // into index.html remain untouched as the no-JS/failure fallback.
  async refreshHarnessOptions() {
    const panel = this.getTaskPanel();
    if (!panel) return;
    const selects = [
      panel.querySelector("#task-worker-provider"),
      panel.querySelector("#task-judge-provider"),
    ].filter(Boolean);
    if (!selects.length) return;
    try {
      const payload = await this.fetchTaskJson("/api/harnesses");
      const harnesses = Array.isArray(payload?.harnesses)
        ? payload.harnesses
        : [];
      if (!harnesses.length) return;
      // Fallback when the current selection is gone/unavailable: claude if
      // available, else the first available harness, else claude (the server
      // re-validates on create either way).
      const claudeAvailable = harnesses.some(
        (harness) => harness.id === "claude" && harness.available !== false,
      );
      const firstAvailable = harnesses.find(
        (harness) => harness.available !== false,
      );
      const fallbackId = claudeAvailable
        ? "claude"
        : firstAvailable?.id || "claude";
      for (const select of selects) {
        const currentValue = select.value;
        const keepCurrent = harnesses.some(
          (harness) =>
            harness.id === currentValue && harness.available !== false,
        );
        while (select.firstChild) select.removeChild(select.firstChild);
        for (const harness of harnesses) {
          const option = document.createElement("option");
          option.value = harness.id;
          option.textContent =
            harness.available === false
              ? `${harness.label} (unavailable)`
              : harness.label;
          if (harness.available === false) option.disabled = true;
          select.appendChild(option);
        }
        select.value = keepCurrent ? currentValue : fallbackId;
      }
    } catch (err) {
      console.debug("Failed to load harness availability", err);
    }
  }

  closeTaskPanel() {
    const panel = this.getTaskPanel();
    if (!panel) return;
    panel.classList.add("hidden");
    panel.setAttribute("aria-hidden", "true");
    this.surfaceWindowManager?.close("tasks");
    this.syncSurfaceButtonState();
  }

  // --- Settings runtime + window ---------------------------------------------

  // Construct the app-level settings runtime and apply every setting once on
  // startup, so side effects (CSS vars, etc.) take hold even if the settings
  // window is never opened. Real consumers are registered in Task 3; here we
  // wire appearance.accent as a demo CSS-var side effect.
  // One-time migration of the six legacy localStorage keys onto the canonical
  // settings store. Flush-before-flag: only after the debounced PUT resolves do
  // we record `settings.migratedV1`, so the migrated values can't be lost if the
  // tab closes mid-flight. Idempotent (the migration helper no-ops when flagged).
  // The old keys belong to one person, as the old lists do (importBrowserLists):
  // nothing runs before an answer has named whose settings these are, and the
  // keys are removed once they were saved or this person's were moved before.
  async runSettingsMigration() {
    if (
      !this.settingsStore?.owner ||
      !window.SettingsMigration?.migrateLegacySettings
    ) {
      return;
    }
    const schema = window.SettingsSchema?.SETTINGS_SCHEMA || [];
    const flagKey =
      window.SettingsMigration.MIGRATED_FLAG_KEY || "settings.migratedV1";
    const deprecated =
      window.SettingsMigration.migrateDeprecatedStoreSettings?.(
        this.settingsStore,
        schema,
      ) || { migrated: [], activationMarked: false };
    const storage = typeof localStorage !== "undefined" ? localStorage : null;
    if (!storage) {
      if (deprecated.migrated.length || deprecated.activationMarked) {
        await this.settingsStore.flush();
      }
      return;
    }
    const owner = this.settingsStore.owner;
    const result = window.SettingsMigration.migrateLegacySettings(
      storage,
      this.settingsStore,
      schema,
    );
    const removeOldKeys = () =>
      window.SettingsMigration.removeLegacySettings?.(storage);
    if (result.alreadyMigrated) removeOldKeys();
    if (
      result.alreadyMigrated &&
      !deprecated.migrated.length &&
      !deprecated.activationMarked
    )
      return;
    try {
      // Keep values and the marker in one merge PUT. settingsStore.flush()
      // rejects and requeues on failure, so the marker cannot be accepted
      // remotely without the values it certifies.
      if (!result.alreadyMigrated) this.settingsStore.set(flagKey, true);
      await this.settingsStore.flush();
      // A flush can resolve without having saved them (a turned-off account, a
      // store that was emptied meanwhile), so the server is asked. The
      // function runs only on its answer; without one nothing is confirmed.
      let confirmed = false;
      await this.settingsStore.refresh(flagKey, (_local, server) => {
        confirmed = server === true;
        return server;
      });
      if (confirmed && this.settingsStore.owner === owner) removeOldKeys();
    } catch {
      // A failed flush leaves the flag unset; the next load+migration retries.
    }
  }

  // The storage object the saved-commands and recent-folder modules write
  // through: the person's settings. Without the settings store or the module
  // (a stale cached script) the lists live in this tab's memory only, never
  // in the browser's shared local storage.
  createPersonListStorage() {
    const lists = window.PersonLists;
    if (lists?.createSettingsListStorage && this.settingsStore) {
      return lists.createSettingsListStorage(this.settingsStore);
    }
    const memory = new Map();
    return {
      getItem: (key) => (memory.has(key) ? memory.get(key) : null),
      setItem: (key, value) => memory.set(key, String(value)),
      removeItem: (key) => memory.delete(key),
    };
  }

  // One-time move of the lists this browser held before they belonged to the
  // person (old local storage keys) into the signed-in person's settings. The
  // old keys are removed only after the save succeeded, so they go to one
  // person only; a failed save leaves them for the next page load.
  // It runs only when the settings store knows whose settings it holds (a
  // successful load); otherwise it waits for the next page load.
  async importBrowserLists() {
    const lists = window.PersonLists;
    const storage = typeof localStorage !== "undefined" ? localStorage : null;
    if (!lists?.importBrowserListsOnce || !this.settingsStore || !storage) return;
    if (!this.settingsStore.owner) return;
    const result = await lists.importBrowserListsOnce(storage, this.settingsStore);
    const left = Number(result?.notImported) || 0;
    if (left > 0 && result?.keptAside === false) {
      this.notify({
        key: "saved-commands-not-imported",
        kind: "warning",
        title: "Some saved commands were not moved to your account",
        body: `${left} saved ${left === 1 ? "command was" : "commands were"} too long or over the limit and could not be set aside. ${left === 1 ? "It stays" : "They stay"} in this browser's old list; DeckTerm tries again the next time this page loads.`,
      });
    } else if (left > 0) {
      const limits = lists.PERSON_LIST_BOUNDS || {};
      this.notify({
        key: "saved-commands-not-imported",
        kind: "warning",
        title: "Some saved commands were not moved to your account",
        body: `${left} saved ${left === 1 ? "command was" : "commands were"} too long or over the limit (a name up to ${limits.commandNameLength} characters, a command up to ${limits.commandLength}, at most ${limits.savedCommands} commands). ${left === 1 ? "It is" : "They are"} still in this browser but no longer shown.`,
      });
    }
  }

  // The settings store found that this browser is now signed in as someone
  // else: this page saves nothing more. One notice with a Reload action.
  showSettingsOwnerChanged() {
    this.notify({
      key: "settings-owner-changed",
      kind: "warning",
      title: "This page needs a reload",
      body: "This browser is now signed in as another person, or your account was changed since this page opened, so this page no longer saves your changes. Reload the page to go on.",
      actions: [{ label: "Reload", run: () => window.location.reload() }],
    });
  }

  // The first settings load had no answer, and what the page showed until now
  // is not known to be of the person whom the server names (web/settings-store.js:
  // this browser's copy was made for somebody else, or there was none). The
  // page takes over the new values, as at its start; only an editor tab with
  // unsaved changes stays. Nothing here is a change to save. `dropped` names
  // the settings changed meanwhile and not saved: the person is told once. The
  // "seen" marks do not count, the page sets them by itself.
  showReplacedSettings(dropped = []) {
    this._attentionSeen = null;
    this.setDirectoryValue("", { force: true, persist: false });
    // No sound is played as a sample.
    this.notificationSettingsInitialized = false;
    this.settingsRuntime?.applyAll();
    this.notificationSettingsInitialized = true;
    const cwd = this.terminals.get(this.activeId)?.cwd;
    if (cwd) this.setDirectoryValue(cwd, { force: true, persist: false });
    // It shows the current and the recent folders (nothing while it is hidden).
    void this.refreshWorkspaceLauncher();
    this.settingsManager?.renderList?.();
    if (this.editorTabs) {
      const unsaved = this.editorTabs.model.state.tabs.filter((tab) =>
        this.editorTabHandles?.get(window.EditorTabs.tabKey(tab))?.isDirty?.(),
      );
      this.setRestoredEditorTabs({ tabs: unsaved, activeKey: null });
    }
    this.ideShell?.applyMode();
    void this.restoreEditorTabs();
    if (dropped.some((key) => key !== "attention.seen")) {
      this.notify({
        key: "settings-replaced",
        kind: "warning",
        title: "Some changes were not saved",
        body: "Your settings were read from the server just now, and changes made before that were not saved.",
      });
    }
  }

  // The server refused a settings write because this person's store is full
  // (web/settings-store.js drops that change; the key keeps one toast).
  showSettingsFull() {
    this.notify({
      key: "settings-full",
      kind: "warning",
      title: "Your settings are full",
      body: "This change was not saved. Remove saved commands or recent folders you no longer need.",
    });
  }

  // The server refused a settings write for another reason (a value too
  // large, a malformed list; web/settings-store.js drops that change). The
  // server's sentence names internal keys, so it goes to the console only.
  showSettingsRefused(message) {
    console.warn("Settings change refused by the server:", String(message ?? ""));
    this.notify({
      key: "settings-refused",
      kind: "warning",
      title: "A setting was not saved",
      body: "The server refused this change, so it was not saved. Reload the page to see what is saved.",
    });
  }

  initSettingsRuntime() {
    if (!window.SettingsRuntime?.createSettingsRuntime || !this.settingsStore) {
      return;
    }
    this.settingsRuntime = window.SettingsRuntime.createSettingsRuntime({
      store: this.settingsStore,
      schema: window.SettingsSchema?.SETTINGS_SCHEMA || [],
      sideEffects: {
        "appearance.accent": (value) => this.applyAccentColor(value),
        // The six migrated legacy settings — applied live when changed in the
        // settings window AND once on startup via applyAll(). Each receives the
        // already-coerced value (numbers clamped to the schema range).
        "terminal.fontSize": (value) => this.applyFontSize(value),
        "terminal.wrapLines": (value) => this.applyWrapLines(value),
        "terminal.autoCopy": (value) =>
          this.clipboardManager?.applyAutoCopy(value),
        "terminal.programCopy": (value) =>
          this.clipboardManager?.applyProgramCopy(value),
        // terminal.extraKeysVisible (desktop) and
        // terminal.extraKeysVisibleTouch (phones/tablets): each only acts on
        // its own device class, so applyAll() never hides a phone's bar via
        // the desktop default (nor shows a desktop's via the touch default).
        ...this.createExtraKeysVisibilitySideEffects(),
        "tasks.view": (value) => this.applyTaskView(value),
        // Agents overview: each device class reads only its own key.
        "agents.panelVisible": () => this.syncAgentsPanelVisibility(),
        "agents.summaryVisibleTouch": () => this.renderAgentsOverview(),
        "files.defaultCwd": (value) => this.applyDefaultCwd(value),
        "editor.autosave": (value) => this.applyEditorAutosave(value),
        "terminal.renderer": (value) => this.applyRendererSetting(value),
        "terminal.scrollbackLimit": (value) => this.applyScrollbackLimit(value),
        "windows.snapBehavior": (value) => this.applySnapBehavior(value),
        "git.diffMode": (value) => this.applyGitDiffMode(value),
        "git.autoFetchInterval": (value) => this.applyAutoFetchInterval(value),
        "workspace.reconnectBehavior": (value) =>
          this.applyReconnectBehavior(value),
        "workspace.confirmDestructive": (value) =>
          this.applyConfirmDestructive(value),
        "notifications.soundMode": (value) =>
          this.applyCompletionSoundMode(value),
        "notifications.sound": (value) =>
          this.applyCompletionSoundSelection(value),
        "notifications.soundVolume": (value) =>
          this.applyCompletionSoundVolume(value),
      },
    });
    // Settings load + migration are async; apply once they resolve so the store
    // is populated with the canonical (and migrated) values.
    void this.settingsReady.then(() => {
      this.settingsRuntime?.applyAll();
      this.notificationSettingsInitialized = true;
    });
  }

  initCompletionSoundControl() {
    const button = document.getElementById("notification-sound-toggle");
    button?.addEventListener("click", () => this.toggleCompletionSounds());

    // Browsers require a user gesture before Web Audio may start. Terminal
    // use naturally provides one; priming here avoids losing the first finish.
    const unlock = () => void this.notificationSoundPlayer?.unlock?.();
    document.addEventListener("pointerdown", unlock, {
      once: true,
      capture: true,
    });
    document.addEventListener("keydown", unlock, { once: true, capture: true });
    this.updateCompletionSoundButton();
  }

  applyCompletionSoundMode(value) {
    const mode = ["always", "unfocused", "off"].includes(value)
      ? value
      : "unfocused";
    this.notificationMode = mode;
    if (mode !== "off") this.notificationLastEnabledMode = mode;
    this.updateCompletionSoundButton();
  }

  applyCompletionSoundSelection(value) {
    const sound = ["chime", "ping", "bell", "pop"].includes(value)
      ? value
      : "chime";
    this.notificationSound = sound;
    if (this.notificationSettingsInitialized) {
      void this.notificationSoundPlayer?.play?.(sound, this.notificationVolume);
    }
  }

  applyCompletionSoundVolume(value) {
    const volume = ["normal", "loud", "maximum"].includes(value)
      ? value
      : "loud";
    this.notificationVolume = volume;
    if (this.notificationSettingsInitialized) {
      void this.notificationSoundPlayer?.play?.(this.notificationSound, volume);
    }
  }

  toggleCompletionSounds() {
    const next =
      this.notificationMode === "off"
        ? this.notificationLastEnabledMode || "unfocused"
        : "off";
    if (this.settingsRuntime) {
      this.settingsRuntime.apply("notifications.soundMode", next);
    } else {
      this.settingsStore?.set("notifications.soundMode", next);
      this.applyCompletionSoundMode(next);
    }
  }

  updateCompletionSoundButton() {
    const button = document.getElementById("notification-sound-toggle");
    if (!button) return;
    const labels = {
      always: "Completion sounds: always",
      unfocused: "Completion sounds: only when DeckTerm is unfocused",
      off: "Completion sounds: off",
    };
    const label = labels[this.notificationMode] || labels.unfocused;
    button.dataset.mode = this.notificationMode;
    button.title = `${label}. Click to ${this.notificationMode === "off" ? "turn on" : "turn off"}.`;
    button.setAttribute("aria-label", button.title);
    button.setAttribute(
      "aria-pressed",
      this.notificationMode === "off" ? "false" : "true",
    );
  }

  playCompletionSound() {
    const shouldPlay =
      window.NotificationSounds?.shouldPlayCompletionSound?.(
        this.notificationMode,
        {
          documentHidden: Boolean(document.hidden),
          documentFocused:
            typeof document.hasFocus === "function"
              ? document.hasFocus()
              : true,
        },
      ) || false;
    if (shouldPlay) {
      void this.notificationSoundPlayer?.play?.(
        this.notificationSound,
        this.notificationVolume,
      );
    }
    return shouldPlay;
  }

  applyAccentColor(name) {
    const map = {
      blue: "var(--accent-blue)",
      green: "var(--accent-green)",
      purple: "#a371f7",
      pink: "#f778ba",
    };
    const color = map[name] || map.blue;
    document.documentElement.style.setProperty("--color-accent", color);
  }

  // Side effects for the per-device extra-keys visibility keys (values
  // coerced to bool). Delegates to ExtraKeysManager without re-persisting.
  // They fire from an explicit toggle (settingsRuntime.apply — the value is
  // already persisted) AND from the startup applyAll() sweep, which resolves
  // an UNSET key to its schema default: hidden for desktop, visible for touch.
  // A key only acts on its own device class (see extra-keys-visibility.js).
  createExtraKeysVisibilitySideEffects() {
    return (
      window.ExtraKeysVisibility?.createSideEffects?.({
        getDeviceClass: () => (platformDetector.isMobile ? "touch" : "desktop"),
        applyVisibility: (visible) =>
          this.extraKeys?.applyVisibility(Boolean(visible)),
      }) || {}
    );
  }

  // Side effect for files.defaultCwd. A path value used purely as a navigation
  // default — NOT trusted as authorized (Codex #4); the backend file gates still
  // apply on the resulting loadDir. Only restores a non-empty stored value, and
  // never saves it again: it comes from the store.
  applyDefaultCwd(value) {
    const dir = typeof value === "string" ? value : "";
    if (dir) this.setDirectoryValue(dir, { force: true, persist: false });
  }

  // Side effect for editor.autosave ("off"|"1000"|"5000"). Live-updates every
  // currently open editor-tab handle's debounce interval — new tabs pick up
  // the setting at mount time via mountEditorFileTab. A handle whose last save
  // failed stays non-autosaving regardless of this call (setAutosaveIntervalMs
  // only changes the interval, never clears the failed/re-arm state — see
  // createAutosaveController in file-editor.js).
  applyEditorAutosave(value) {
    const ms = window.FileEditorModule?.parseAutosaveMs?.(value) ?? null;
    this.editorAutosaveMs = ms;
    for (const handle of this.editorTabHandles?.values() || []) {
      handle?.setAutosaveIntervalMs?.(ms);
    }
  }

  // Side effect for terminal.renderer ("auto"|"default"). Switching TO
  // "default" tears down every currently loaded WebGL addon immediately
  // (cheap: dispose + fall back to xterm's default renderer). Switching to
  // "auto" is intentionally a no-op for terminals that already exist —
  // retrofitting a live terminal onto WebGL is non-trivial (re-fit/re-render
  // plumbing) and out of scope here; it only takes effect for new terminals
  // created after the switch (see setupTerminalRenderer).
  applyRendererSetting(value) {
    if (value !== "default") return;
    for (const [, t] of this.terminals) {
      if (!t.webglAddon) continue;
      const addon = t.webglAddon;
      try {
        addon.dispose();
      } catch (err) {
        if (DEBUG) dbg("webglAddon.dispose (setting switch) error", { err });
      }
      t.webglAddon = null;
      if (t.terminal?._webglAddon === addon) t.terminal._webglAddon = null;
    }
  }

  applyScrollbackLimit(value) {
    const limit =
      window.SettingsBehavior?.clampScrollbackLimit?.(value) || 10000;
    this.scrollbackLimit = limit;
    // xterm applies this live. A user explicitly lowering it may release old
    // lines; first activation preserves the historic 10k default.
    for (const [, entry] of this.terminals) {
      if (entry.terminal?.options) entry.terminal.options.scrollback = limit;
    }
  }

  // The terminal cursor (look slice 16, design open point 6). A program in the
  // terminal decides whether its cursor blinks, as in any terminal (tmux, for
  // one, asks for a steady cursor when it attaches); while the system asks for
  // reduced motion the cursor never blinks, whatever the program asks, and
  // when the setting goes off it does again what the program last asked for.
  // web/reduced-motion.js keeps the root element's class "still" in step with
  // the setting; every open terminal follows a change without a reload.
  initCursorBlink() {
    this.stopCursorBlinkWatch?.();
    this.stopCursorBlinkWatch =
      window.ReducedMotion?.onPageChange?.(() => this.applyCursorBlink()) ||
      null;
  }

  cursorBlinkWanted(wish = true) {
    const motion = window.ReducedMotion;
    if (!motion?.cursorBlinkFor) return wish !== false;
    return motion.cursorBlinkFor({ still: motion.pageIsStill(), wish });
  }

  applyCursorBlink() {
    for (const [, entry] of this.terminals) {
      const terminal = entry.terminal;
      if (!terminal?.options) continue;
      terminal.options.cursorBlink = this.cursorBlinkWanted(
        terminal._cursorBlinkWish,
      );
    }
  }

  // Notes what the program asks for (DECSET/DECRST 12, DECSCUSR) and lets
  // xterm.js apply it as usual; while still, takes the blink back right after
  // (before the next frame is drawn).
  watchCursorBlinkRequests(terminal) {
    const motion = window.ReducedMotion;
    const parser = terminal?.parser;
    if (!motion?.blinkWishFromCsi || !parser?.registerCsiHandler) return;
    terminal._cursorBlinkWish = true;
    const note = (kind) => (params) => {
      const wish = motion.blinkWishFromCsi(kind, params);
      if (wish !== undefined) {
        terminal._cursorBlinkWish = wish;
        if (motion.pageIsStill()) {
          queueMicrotask(() => {
            terminal.options.cursorBlink = this.cursorBlinkWanted(
              terminal._cursorBlinkWish,
            );
          });
        }
      }
      return false;
    };
    parser.registerCsiHandler({ prefix: "?", final: "h" }, note("decset"));
    parser.registerCsiHandler({ prefix: "?", final: "l" }, note("decrst"));
    parser.registerCsiHandler({ intermediates: " ", final: "q" }, note("decscusr"));
  }

  applySnapBehavior(value) {
    this.snapBehavior =
      window.SettingsBehavior?.normalizeSnapBehavior?.(value) || "grid";
  }

  applyGitDiffMode(value) {
    this.gitDiffMode = value === "inline" ? "inline" : "split";
    if (window.gitManager?.state?.selectedPath) {
      void window.gitManager.showDiff(window.gitManager.state.selectedPath);
    }
  }

  isAutoFetchEligible() {
    const cwd = this.getCurrentDirectoryValue?.();
    return Boolean(
      cwd &&
      !window.AccessDenied?.callerAccountOff?.() &&
      !this.autoFetchBlockedCwds.has(cwd) &&
      // Per-user isolation (slice I12): never fetch when the status lists
      // network git as unavailable.
      !window.AccessDenied?.unavailableSurface?.("git") &&
      document.visibilityState === "visible" &&
      navigator.onLine !== false,
    );
  }

  async runAutoFetch() {
    const cwd = this.getCurrentDirectoryValue?.();
    if (!cwd || !this.isAutoFetchEligible()) return;
    const response = await fetch("/api/git/fetch", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ cwd }),
    });
    // Access/isolation blocks must not create a periodic error loop. A
    // refusal stops the fetch for this folder only; others keep fetching.
    if ([401, 403, 423].includes(response.status)) {
      this.autoFetchBlockedCwds.add(cwd);
    }
    if (!response.ok) throw new Error(`Git fetch failed: ${response.status}`);
    if (
      window.gitManager &&
      !window.gitManager.panel?.classList.contains("hidden") &&
      (window.gitManager.state.cwd || window.gitManager.currentCwd) === cwd
    ) {
      await window.gitManager.refresh();
    }
  }

  applyAutoFetchInterval(value) {
    this.autoFetchBlockedCwds.clear(); // changing the control explicitly re-enables
    this.autoFetchController ||=
      window.SettingsBehavior?.createAutoFetchController?.({
        fetchNow: () => this.runAutoFetch(),
        isEligible: () => this.isAutoFetchEligible(),
      });
    this.autoFetchController?.configure(value);
  }

  applyReconnectBehavior(value) {
    this.reconnectBehavior =
      window.SettingsBehavior?.normalizeReconnectBehavior?.(value) || "auto";
    for (const [, terminal] of this.terminals) {
      terminal.ws?.applyReconnectBehavior?.(this.reconnectBehavior);
    }
  }

  applyConfirmDestructive(value) {
    // Keep the safe default effective until individual destructive flows adopt
    // this preference. Merely opening Settings must never disable safeguards.
    this.confirmDestructive = value !== false;
  }

  async openSettings() {
    // A viewport transition may still have a deferred focus restoration from
    // the previous close. Opening Settings again makes that restoration stale.
    this.settingsFocusRestoreGeneration =
      (this.settingsFocusRestoreGeneration || 0) + 1;
    this.settingsReturnFocus =
      document.activeElement instanceof HTMLElement
        ? document.activeElement
        : null;
    this.closeToolsSheet();
    if (window.AccessDenied?.callerAccountOff?.()) return this.explainAccountOff();
    // IDE mode: open as an editor tab (singleton, pinned). SurfaceWindow is NOT
    // used — the tab IS the settings UI. (Codex fix 7: single UI per mode.)
    if (this.isIdeModeActive() && this.editorTabs) {
      this.editorTabs.openSettings();
      this.settingsManager?.focusSearch?.();
      return;
    }
    if (!this.settingsManager) {
      this.settingsManager = new SettingsManager({
        settingsStore: this.settingsStore,
        runtime: this.settingsRuntime,
      });
    }
    const content = this.settingsManager.buildContent();
    if (this.isWindowedSurfaces()) {
      // Desktop: the existing SurfaceWindow path.
      await this.openSurfaceWindow("settings", {
        title: "Settings",
        icon: "⚙",
        contentEl: content,
        bounds: { x: 16, y: 8, width: 68, height: 82 },
        minWidthPx: 520,
        minHeightPx: 360,
        onClose: () => this.closeSettings(),
      });
    } else {
      // Mobile (or a narrow desktop window where windowed surfaces are off):
      // there is no floating-window host, so host the same detached content
      // in the static full-screen sheet (mirrors openFileExplorer/
      // openGitPanel's mobile-sheet fallback). releaseSurfaceWindowContent
      // reparents the content out of any SurfaceWindow body it was
      // previously mounted in (e.g. after a desktop->mobile resize).
      this.releaseSurfaceWindowContent("settings", content);
      const body = document.getElementById("settings-sheet-body");
      if (body && content && content.parentElement !== body) {
        body.appendChild(content);
      }
      this.openSettingsSheet();
    }
    await this.settingsManager.render();
    const touch = this.isTouchLayout();
    requestAnimationFrame(() =>
      touch
        ? this.settingsManager?.focusActiveCategory?.()
        : this.settingsManager?.focusSearch?.(),
    );
    this.syncSurfaceButtonState();
  }

  async closeSettings({ repairViewportFocus = false } = {}) {
    if (this.isIdeModeActive() && this.editorTabs)
      await this.editorTabs.closeKey("settings:global");
    this.surfaceWindowManager?.close("settings");
    this.closeSettingsSheet();
    this.syncSurfaceButtonState();
    const returnFocus = this.settingsReturnFocus;
    this.settingsReturnFocus = null;
    // A control inside a sheet that is still sliding away (inert, look
    // slice 15) cannot take focus: use the fallback, as when it is hidden.
    if (
      returnFocus?.isConnected &&
      returnFocus.getClientRects().length &&
      !returnFocus.closest("[inert]")
    ) {
      returnFocus.focus({ preventScroll: true });
    } else {
      this.focusSettingsReturnTarget();
    }
    // A resize can make the terminal's own responsive focus work run after
    // this synchronous close. Only the viewport reconciliation path needs a
    // deferred repair: ordinary closes must leave a user's next focus choice
    // alone.
    if (repairViewportFocus) this.scheduleSettingsReturnFocus();
  }

  focusSettingsReturnTarget() {
    const preferredId = this.isWindowedSurfaces()
      ? "desktop-more-btn"
      : "mobile-more-btn";
    const preferred = document.getElementById(preferredId);
    if (preferred?.getClientRects().length) {
      preferred.focus({ preventScroll: true });
      return;
    }
    const fallbackId =
      preferredId === "desktop-more-btn"
        ? "mobile-more-btn"
        : "desktop-more-btn";
    const fallback = document.getElementById(fallbackId);
    if (fallback?.getClientRects().length) {
      fallback.focus({ preventScroll: true });
    }
  }

  scheduleSettingsReturnFocus() {
    const generation = (this.settingsFocusRestoreGeneration || 0) + 1;
    this.settingsFocusRestoreGeneration = generation;
    requestAnimationFrame(() => {
      requestAnimationFrame(() => {
        window.setTimeout(() => {
          if (this.settingsFocusRestoreGeneration !== generation) return;
          const sheet = document.getElementById("settings-sheet");
          if (
            this.surfaceWindowManager?.isOpen?.("settings") ||
            (sheet && !sheet.classList.contains("hidden"))
          ) {
            return;
          }
          const active = document.activeElement;
          // Focus that fell back to <body> was lost, not chosen: the same
          // viewport change re-renders the action bars and removes the
          // button the synchronous close had just focused.
          const focusLost = !active || active === document.body;
          const activeIsVisible =
            active instanceof HTMLElement && active.getClientRects().length;
          // The responsive terminal lifecycle can focus xterm's helper
          // textarea after Settings closes. Repair that stale focus, but do
          // not override a visible control selected by the user meanwhile.
          if (
            !focusLost &&
            activeIsVisible &&
            !active.classList.contains("xterm-helper-textarea")
          ) {
            return;
          }
          this.focusSettingsReturnTarget();
        }, 0);
      });
    });
  }

  // Static mobile sheet host for Settings (index.html #settings-sheet) —
  // the counterpart to FileExplorerController's own show()/hidden-class
  // toggling, which Settings has no equivalent controller for.
  openSettingsSheet() {
    const sheet = document.getElementById("settings-sheet");
    if (!sheet) return;
    const wasHidden = sheet.classList.contains("hidden");
    sheet.classList.remove("hidden");
    sheet.setAttribute("aria-hidden", "false");
    window.SheetMotion?.sheetEnter(sheet, { wasHidden });
    // The sheet shell, not its backdrop wrapper, is the one modal dialog.
    // This avoids nested dialog semantics when the content is reparented.
    const shell = sheet.querySelector(".settings-sheet-shell");
    shell?.setAttribute("role", "dialog");
    shell?.setAttribute("aria-modal", "true");
    if (!sheet.dataset.wired) {
      sheet.dataset.wired = "1";
      document
        .getElementById("settings-sheet-close")
        ?.addEventListener("click", () => this.closeSettings());
      sheet
        .querySelector(".settings-sheet-backdrop")
        ?.addEventListener("click", () => this.closeSettings());
      sheet.addEventListener("keydown", (event) => {
        if (event.key === "Escape") {
          event.preventDefault();
          this.closeSettings();
          return;
        }
        if (event.key !== "Tab") return;
        const focusable = [
          ...sheet.querySelectorAll(
            "button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href]",
          ),
        ].filter((el) => !el.closest(".hidden"));
        if (!focusable.length) return;
        const first = focusable[0];
        const last = focusable[focusable.length - 1];
        if (event.shiftKey && document.activeElement === first) {
          event.preventDefault();
          last.focus();
        } else if (!event.shiftKey && document.activeElement === last) {
          event.preventDefault();
          first.focus();
        }
      });
    }
  }

  closeSettingsSheet() {
    const sheet = document.getElementById("settings-sheet");
    if (!sheet) return;
    const wasOpen = !sheet.classList.contains("hidden");
    sheet.classList.add("hidden");
    sheet.setAttribute("aria-hidden", "true");
    // On a phone the sheet slides away, inert from now on (look slice 15).
    window.SheetMotion?.sheetLeave(sheet, {
      panel: sheet.querySelector(".settings-sheet-shell"),
      wasOpen,
    });
  }

  setSetupStatus(message) {
    const status = document.getElementById("setup-status");
    if (status) status.textContent = message || "";
  }

  // Desktop: Setup is a SurfaceWindow next to the others; phones keep the
  // sheet (and its historical behaviour: no focus move, no focus return).
  async openSetupPanel() {
    const panel = this.getSetupPanel();
    if (!panel) return;

    const wasHidden = panel.classList.contains("hidden");
    this.closeSurfacesForOpen("setup");
    if (wasHidden) {
      this.setupReturnFocus =
        document.activeElement instanceof HTMLElement &&
        !panel.contains(document.activeElement)
          ? document.activeElement
          : null;
    }
    const inWindow = await this.mountOverlayPanel("setup", panel, () =>
      this.closeSetupPanel(),
    );
    // A fresh opening starts from the profile the server runs again.
    if (wasHidden) this.resetSetupProfileForOpen();
    panel.classList.remove("hidden");
    panel.setAttribute("aria-hidden", "false");
    this.renderSetupReport(this.setupState.report);
    this.syncSurfaceButtonState();
    if (inWindow) this.focusFirstPanelControl(panel);
  }

  // The person chose an entry in Setup's "Publishing profile" list. Its
  // first entry (value "") means "the profile this server runs".
  pickSetupProfile(value) {
    this.setupState.pickedProfile =
      typeof value === "string" && value ? value : null;
    this.renderSetupReport(this.setupState.report);
  }

  // Forget the pick of an earlier opening (and a report made for it), so a
  // reopened Setup checks the profile the server runs.
  resetSetupProfileForOpen() {
    const next = window.SetupBootstrap?.setupProfileStateOnOpen?.(
      this.setupState,
    );
    if (!next) return;
    const { listValue, ...state } = next;
    Object.assign(this.setupState, state);
    const list = document.getElementById("setup-profile");
    if (list) list.value = listValue;
  }

  closeSetupPanel({ restoreFocus = true } = {}) {
    const panel = this.getSetupPanel();
    if (!panel) return;
    const wasOpen = !panel.classList.contains("hidden");
    const inWindow = this.isPanelInSurfaceWindow(panel);
    panel.classList.add("hidden");
    panel.setAttribute("aria-hidden", "true");
    if (inWindow) this.surfaceWindowManager?.close("setup");
    this.syncSurfaceButtonState();
    const returnTarget = this.setupReturnFocus;
    this.setupReturnFocus = null;
    if (!restoreFocus || !inWindow || !wasOpen) return;
    if (!this.restorePanelFocus(returnTarget)) {
      this.focusSettingsReturnTarget();
    }
  }

  // The Monitor's view (web/host-monitor-view.js) and its requests; null
  // when its script, or that of a part of it, did not load.
  createMonitorView(root) {
    const create = window.HostMonitorView?.createHostMonitorView;
    if (!create) return null;
    const options = {
      root,
      fetchSummary: ({ signal } = {}) =>
        hostMonitorFetch("/api/host/summary", { signal: hostMonitorSignal(signal) }),
      fetchHistory: (keys, rangeS, { signal } = {}) =>
        hostMonitorFetch(
          `/api/host/history?keys=${keys.map(encodeURIComponent).join(",")}&rangeS=${rangeS}`,
          { signal: hostMonitorSignal(signal) },
        ),
      fetchHistorySpan: (keys, fromS, toS, { signal } = {}) =>
        hostMonitorFetch(
          `/api/host/history?keys=${keys.map(encodeURIComponent).join(",")}&fromS=${fromS}&toS=${toS}`,
          { signal: hostMonitorSignal(signal) },
        ),
      fetchRuns: (rangeS, { signal } = {}) =>
        hostMonitorFetch(`/api/host/runs?rangeS=${rangeS}`, {
          signal: hostMonitorSignal(signal),
        }),
      fetchRun: (ref, { signal } = {}) =>
        hostMonitorFetch(`/api/host/run?ref=${encodeURIComponent(ref)}`, {
          signal: hostMonitorSignal(signal),
        }),
      fetchReads: ({ signal } = {}) =>
        hostMonitorFetch("/api/host/reads", { signal: hostMonitorSignal(signal) }),
      fetchReadsWindow: (fromS, toS, { signal } = {}) =>
        hostMonitorFetch(`/api/host/reads?fromS=${fromS}&toS=${toS}`, {
          signal: hostMonitorSignal(signal),
        }),
      fetchEvents: (rangeS, { signal } = {}) =>
        hostMonitorFetch(`/api/host/events?rangeS=${rangeS}`, {
          signal: hostMonitorSignal(signal),
        }),
      fetchEnergy: (edges, cards, { signal } = {}) =>
        hostMonitorFetch(`/api/host/energy?edges=${edges.join(",")}&cards=${cards.join(",")}`, {
          signal: hostMonitorSignal(signal),
        }),
      fetchServices: ({ signal } = {}) =>
        hostMonitorFetch("/api/host/services", { signal: hostMonitorSignal(signal) }),
      fetchService: (name, { signal } = {}) =>
        hostMonitorFetch(`/api/host/service?name=${encodeURIComponent(name)}`, {
          signal: hostMonitorSignal(signal),
        }),
      postServicePreview: (name) =>
        hostMonitorFetch("/api/host/services/preview", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name }),
          signal: hostMonitorSignal(),
        }),
      postServiceAct: ({ name, verb, preview }) =>
        hostMonitorFetch("/api/host/services/act", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ name, verb, preview }),
          // The server itself waits up to 15 seconds for the host: its answer
          // that nobody knows what became of it must still arrive.
          signal: AbortSignal.timeout?.(20000),
        }),
      // An action was answered after its detail, or the whole Monitor, was left.
      onNotice: ({ text, action, place }) =>
        this.notify({
          key: `host-service-${place.detail.name}`,
          kind: "info",
          title: text,
          actions: [
            {
              label: action,
              run: () =>
                void this.openMonitorPanel({
                  place: { ...this.monitorPlace, ...place },
                }),
            },
          ],
        }),
      postQuiet: (quiet) =>
        hostMonitorFetch("/api/host/quiet", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ quiet }),
          // Only the deadline: a switch that was pressed is still sent when
          // the window closes right after.
          signal: hostMonitorSignal(),
        }),
      isHidden: () => document.hidden,
      // Refused, or the monitor is off: the strip asks at once, gets the same
      // answer and takes the offer back.
      onState: ({ kind }) => {
        if (kind === "ended") window.hostMonitorStrip?.refresh?.();
      },
      onPlace: (place, { added = false } = {}) =>
        this.writeMonitorAddress(place, { added }),
      onBack: (how) => this.leaveMonitorDetail(how),
    };
    try {
      return create(options);
    } catch (error) {
      // Every press on the Monitor tries again; one line is enough.
      if (!this.monitorViewFailed) {
        console.error("The Monitor did not load:", error?.message);
      }
      this.monitorViewFailed = true;
      return null;
    }
  }

  // --- The Monitor's address (web/host-monitor-detail.js; design
  // docs/plans/2026-12-24-host-monitor-details-design.md) ---------------------

  // Writes what the Monitor shows into the page's query, or with null that it
  // is closed; every other parameter stays. added: as a new entry in the
  // browser's history, so that Back returns from it. That entry's state says
  // that the page made it: only then is there surely a step to go back. For a
  // detail that was opened out of another one it also says how many steps back
  // the last entry without a detail is; 0: there is none. When the
  // browser refuses to add it, the view goes back to what the current one says.
  writeMonitorAddress(place, { added = false } = {}) {
    const address = window.HostMonitorDetail;
    if (!address) return;
    const outOfDetail = Boolean(this.monitorPlace?.detail);
    const search = address.writeAddress(location.search, place);
    // Kept after a close too: the next opening shows the same tab.
    if (place) this.monitorPlace = address.parseAddress(search);
    if (search === location.search) return;
    const url = `${location.pathname}${search}${location.hash}`;
    try {
      if (added) {
        const state = { monitorAdded: true };
        if (outOfDetail) {
          const steps = this.monitorSteps();
          state.monitorSteps = steps === 0 ? 0 : steps + 1;
        }
        history.pushState(state, "", url);
      } else history.replaceState(history.state, "", url);
    } catch {
      // Keep going: a browser may refuse many changes in a short time. But a
      // detail without an entry of its own must not stand there: Back would
      // leave the one before it too.
      if (added) this.followMonitorAddress();
    }
  }

  // What the view shows when it is opened without a place: the tab of the
  // series, else the one shown last. An opening starts with the usual range
  // and all cards; an open Monitor keeps its own, and a figure that leads to a
  // tab leaves the detail.
  monitorPlaceFor(series, wasHidden) {
    const last = this.monitorPlace;
    const home = window.HostMonitorTabs?.tabOf(series) ?? null;
    const tab = home ?? last?.tab;
    if (wasHidden || !last) return { tab, detail: null };
    return { ...last, tab, detail: home === null ? last.detail : null };
  }

  // How many steps back in the browser the last entry without a detail is, by
  // the shown one; 0: the page did not make them all.
  monitorSteps() {
    const { monitorAdded, monitorSteps = 1 } = history.state ?? {};
    return monitorAdded === true ? monitorSteps : 0;
  }

  // "Back", "Close" or Escape in a detail. One step in the browser where the
  // page made the entry, and as many as there are details with closes; popstate
  // then shows the place. Else, as with an address opened from outside, the tab
  // under the detail takes over the entry. keeps: the entry that is shown then
  // gets the tab, the range and the choice of cards of now.
  leaveMonitorDetail({ closes = false, keeps = false } = {}) {
    // A second press before the browser has gone back would leave the page.
    if (this.monitorGoesBack) return;
    if (closes ? this.monitorSteps() > 0 : history.state?.monitorAdded === true) {
      this.monitorGoesBack = true;
      this.monitorKeeps = keeps;
      if (closes) history.go(-this.monitorSteps());
      else history.back();
      return;
    }
    this.writeMonitorAddress({ ...this.monitorPlace, detail: null });
    this.monitorView?.goTo(this.monitorPlace);
  }

  // The browser went back or forward. That never opens a closed Monitor, and
  // an address without a place leaves an open one on its tab: the entry gets
  // that place, or a reload of it would close the Monitor. What could be changed
  // beside the detail that was left by its own button stays (leaveMonitorDetail).
  followMonitorAddress() {
    this.monitorGoesBack = false;
    const kept = this.monitorKeeps;
    this.monitorKeeps = false;
    const panel = this.getMonitorPanel();
    if (!panel || panel.classList.contains("hidden")) {
      this.writeMonitorAddress(null);
      return;
    }
    const place = window.HostMonitorDetail?.parseAddress(location.search);
    if (place && !kept) this.monitorPlace = place;
    else
      this.writeMonitorAddress({
        ...this.monitorPlace,
        detail: place?.detail ?? null,
      });
    this.monitorView?.goTo(this.monitorPlace);
  }

  // The address the page was loaded with. hasSession: it named a session too;
  // on a phone that one wins, as the Monitor's sheet would cover its terminal.
  async openMonitorFromAddress({ hasSession = false } = {}) {
    const readPlace = () =>
      window.HostMonitorDetail?.parseAddress(location.search);
    if (!readPlace()) return;
    if (hasSession && !this.isWindowedSurfaces()) {
      this.writeMonitorAddress(null);
      return;
    }
    // After the terminals, which take the focus, and after the saved layout: a
    // restored IDE mode closes the Monitor's window. It is applied right after
    // the settings are there, so the next task is late enough.
    await this.waitForBootstrap().catch(() => {});
    await this.settingsReady;
    await new Promise((resolve) => setTimeout(resolve, 0));
    // Read again: by now somebody may have opened or closed the Monitor.
    const place = readPlace();
    if (!place || !this.getMonitorPanel()?.classList.contains("hidden")) return;
    await this.openMonitorPanel({ place });
  }

  // Desktop: a SurfaceWindow; phones: a sheet. The view lives only while the
  // surface is open, so nothing is asked for behind a closed one. series: the
  // panel to show, also when the Monitor is open already. place: what to show
  // instead, as an address says it.
  async openMonitorPanel({ series, place } = {}) {
    const panel = this.getMonitorPanel();
    const root = panel?.querySelector("#monitor-panel-body");
    if (root) this.monitorView ||= this.createMonitorView(root);
    if (!root || !this.monitorView) {
      // It stays closed, and an address must not say otherwise.
      this.writeMonitorAddress(null);
      return;
    }

    const wasHidden = panel.classList.contains("hidden");
    this.closeSurfacesForOpen("monitor");
    // Captured after the More sheet closed (it hands focus to its trigger).
    if (wasHidden) {
      this.monitorReturnFocus =
        document.activeElement instanceof HTMLElement &&
        !panel.contains(document.activeElement)
          ? document.activeElement
          : null;
    }
    const inWindow = await this.mountOverlayPanel("monitor", panel, () =>
      this.closeMonitorPanel(),
    );
    panel.classList.remove("hidden");
    panel.setAttribute("aria-hidden", "false");
    // Written before the view opens: that may find that it cannot show this
    // place, and then has the last word (onPlace).
    this.writeMonitorAddress(place || this.monitorPlaceFor(series, wasHidden));
    // Shown first: the charts take their size from the page.
    this.monitorView.open({ series, place });
    this.syncSurfaceButtonState();
    if (!wasHidden) return;
    this.monitorResizeObserver ||= new ResizeObserver(() =>
      this.monitorView.resize(),
    );
    this.monitorResizeObserver.observe(root);
    // A detail has put the focus on its own heading.
    if (place?.detail && panel.contains(document.activeElement)) return;
    if (inWindow) this.focusFirstPanelControl(panel);
    else {
      panel
        .querySelector("#monitor-panel-close")
        ?.focus({ preventScroll: true });
    }
  }

  closeMonitorPanel({ restoreFocus = true } = {}) {
    const panel = this.getMonitorPanel();
    if (!panel || panel.classList.contains("hidden")) return;
    const inWindow = this.isPanelInSurfaceWindow(panel);
    this.monitorResizeObserver?.disconnect();
    this.monitorView?.close();
    this.monitorGoesBack = false;
    this.monitorKeeps = false;
    this.writeMonitorAddress(null);
    panel.classList.add("hidden");
    panel.setAttribute("aria-hidden", "true");
    if (inWindow) this.surfaceWindowManager?.close("monitor");
    this.syncSurfaceButtonState();
    const returnTarget = this.monitorReturnFocus;
    this.monitorReturnFocus = null;
    if (!restoreFocus) return;
    if (!this.restorePanelFocus(returnTarget) && inWindow) {
      this.focusActiveTerminalSoft();
    }
  }

  // --- Setup / Sessions / Monitor hosting (window on desktop, sheet on phones)

  isPanelInSurfaceWindow(panel) {
    return Boolean(
      panel?.parentElement?.classList?.contains("surface-window-body"),
    );
  }

  // Dismiss what opening `id` replaces (surface-windows.js
  // planSurfaceOpenCloses): only the More sheet on desktop, the old mutual
  // exclusions between the phone sheets otherwise.
  closeSurfacesForOpen(id) {
    const plan = window.SurfaceWindows?.planSurfaceOpenCloses?.(id, {
      windowed: this.isWindowedSurfaces(),
    }) || ["tools"];
    for (const target of plan) {
      if (target === "tools") this.closeToolsSheet();
      else if (target === "tasks") this.closeTaskPanel();
      else if (target === "setup")
        this.closeSetupPanel({ restoreFocus: false });
      else if (target === "monitor")
        this.closeMonitorPanel({ restoreFocus: false });
      else if (target === "sessions") {
        this.closeSessionsPanel({ restoreFocus: false });
      }
    }
  }

  // Mount Setup/Sessions/Monitor in their SurfaceWindow on desktop (true), or
  // give the element back to #app for the sheet (false).
  async mountOverlayPanel(id, panel, onClose) {
    const config = window.SurfaceWindows?.OVERLAY_SURFACE_WINDOWS?.[id];
    if (config && this.isWindowedSurfaces()) {
      const win = await this.openSurfaceWindow(id, {
        title: config.title,
        icon: config.icon,
        contentEl: panel,
        bounds: window.SurfaceWindows.overlayWindowBounds(
          config,
          document
            .getElementById("surface-windows-layer")
            ?.getBoundingClientRect(),
        ),
        minWidthPx: config.minWidthPx,
        minHeightPx: config.minHeightPx,
        onClose,
        onEscape: onClose,
      });
      if (win) return true;
    }
    this.releaseSurfaceWindowContent(id, panel);
    return false;
  }

  focusFirstPanelControl(panel) {
    const first = Array.from(
      panel?.querySelectorAll?.(
        'button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), [href], [tabindex]:not([tabindex="-1"])',
      ) || [],
    ).find((el) => !el.hidden && el.tabIndex >= 0 && el.getClientRects().length > 0);
    first?.focus({ preventScroll: true });
  }

  restorePanelFocus(target) {
    if (!target?.isConnected || !target.getClientRects().length) return false;
    target.focus({ preventScroll: true });
    return document.activeElement === target;
  }

  focusActiveTerminalSoft() {
    if (this.activeId && this.terminals.has(this.activeId)) {
      this.focusTerminal(this.activeId, { ensureVisible: false });
    }
  }

  renderSetupReport(report) {
    const summary = document.getElementById("setup-summary");
    const wizard = document.getElementById("setup-wizard");
    const remediations = document.getElementById("setup-remediations");
    const snippets = document.getElementById("setup-snippets");
    const checks = document.getElementById("setup-checks");
    const recommendations = document.getElementById("setup-recommendations");
    const output = document.getElementById("setup-output-text");
    if (
      !summary ||
      !wizard ||
      !remediations ||
      !snippets ||
      !checks ||
      !recommendations ||
      !output
    )
      return;
    output.closest(".setup-output")?.setAttribute("hidden", "");

    summary.replaceChildren();
    wizard.replaceChildren();
    remediations.replaceChildren();
    // A good report moves the checks and recommendations into the details
    // section; keep them there when emptying it, or a failed check after a
    // good one would drop them from the page until a reload.
    snippets.replaceChildren(checks, recommendations);
    snippets.setAttribute("hidden", "");
    checks.replaceChildren();
    recommendations.replaceChildren();
    output.textContent = "";

    if (!report) {
      const empty = document.createElement("div");
      empty.className = "setup-empty";
      empty.textContent = "Doctor has not run yet";
      summary.appendChild(empty);
      return;
    }

    this.renderSetupCurrentConfig(report, summary);
    this.renderSetupWizard(report.wizard, { wizard, remediations, snippets });

    const checkList = document.createElement("ul");
    (Array.isArray(report.checks) ? report.checks : []).forEach((check) => {
      const item = document.createElement("li");
      item.className = `setup-check ${check.status || "failed"}`;
      const badge = document.createElement("span");
      badge.textContent = check.status || "failed";
      const message = document.createElement("div");
      message.textContent = check.message || check.raw || "Unknown check";
      item.append(badge, message);
      checkList.appendChild(item);
    });
    if (!checkList.children.length) {
      const item = document.createElement("li");
      item.className = "setup-check failed";
      item.textContent = "No doctor checks were reported";
      checkList.appendChild(item);
    }
    checks.appendChild(checkList);

    const recommendationList = document.createElement("ul");
    (Array.isArray(report.recommendations)
      ? report.recommendations
      : []
    ).forEach((recommendation) => {
      const item = document.createElement("li");
      item.textContent = recommendation;
      recommendationList.appendChild(item);
    });
    recommendations.appendChild(recommendationList);

    output.textContent = [report.stdout, report.stderr]
      .filter(Boolean)
      .join("\n")
      .trim();
    snippets.append(
      checks,
      recommendations,
      this.renderSetupOutputSection(output.textContent),
    );
  }

  renderSetupCurrentConfig(report, target) {
    const status = String(report.status || "failed");
    target.dataset.status = status;

    const section = document.createElement("section");
    section.className = "setup-current";

    const header = document.createElement("div");
    header.className = "setup-section-header";
    const title = document.createElement("h4");
    title.textContent = "Current config";
    const badge = document.createElement("span");
    badge.className = `setup-status-badge ${status}`;
    badge.textContent =
      status === "ok"
        ? "Ready"
        : status === "warning"
          ? "Needs changes"
          : "Blocked";
    header.append(title, badge);

    const rows = document.createElement("div");
    rows.className = "setup-state-grid";
    const bindLabel =
      report.config?.host === "0.0.0.0" ? "Public bind" : "Local bind";
    const requestContext = report.requestContext || {};
    const accessPath = requestContext.viaCloudflare
      ? "Cloudflare request detected"
      : "Local/direct request";
    const accessValidation = report.config?.cfAccessRequired
      ? "Required by DeckTerm"
      : "Not required by DeckTerm";
    const liveTunnel =
      requestContext.viaCloudflare && requestContext.cfAccessJwtPresent;
    const foundation = report.foundation || {};
    const actor = foundation.auth?.actor || null;
    const actorSource =
      actor?.source === "cloudflare_access"
        ? "Cloudflare Access"
        : actor?.source === "legacy_dev"
          ? "Dev anonymous"
          : "Unknown";
    const identity = actor
      ? `${actor.email || actor.id || "unknown"} (${actorSource})`
      : "Unknown";
    const runtimeEnv = foundation.runtime?.environment || "unknown";
    const backendMode = foundation.runtime?.backendMode || "unknown";
    const bootstrap = foundation.bootstrap
      ? foundation.bootstrap.bootstrapped
        ? "Complete"
        : `Pending (${foundation.bootstrap.mode || "token"})`
      : "Unknown";
    const warningLabels = {
      broad_home_root: "home root grant",
      link_untrusted: "refused: a link another account could change",
    };
    const roots = Array.isArray(foundation.roots) ? foundation.roots : [];
    const rootSummary = roots.length
      ? roots
          .map((root) => {
            const warning = root.warning
              ? `, ${warningLabels[root.warning] || root.warning}`
              : "";
            return `${root.name || "root"}: ${root.path || "?"} (${root.status || "unknown"}${warning})`;
          })
          .join(" · ")
      : "No registered roots";
    const stateRows = [
      ["Publishing mode", report.config?.publishMode || "local"],
      [
        "Network bind",
        // Both ports when the settings file names another port than the one
        // the server is bound to (the next restart moves it).
        report.runtime?.port &&
        String(report.runtime.port) !== String(report.config?.port)
          ? `${bindLabel} (${report.config?.host || "?"}:${report.config?.port || "?"} configured, running on port ${report.runtime.port} until the next restart)`
          : `${bindLabel} (${report.config?.host || "?"}:${report.config?.port || "?"})`,
      ],
      ["Access path", accessPath],
      ["CF Access validation", accessValidation],
      ["Identity", identity],
      ["Runtime env", `${runtimeEnv} / ${backendMode}`],
      ["Bootstrap", bootstrap],
      ["Registered project roots", rootSummary],
      [
        "Persistent terminals",
        report.config?.tmuxBackend ? "tmux on" : "tmux off",
      ],
    ];
    if (liveTunnel) {
      stateRows.push(["Live tunnel", "JWT reaching DeckTerm"]);
    }
    stateRows.forEach(([label, value]) => {
      const row = document.createElement("div");
      row.className = "setup-state-row";
      if (label === "Registered project roots") {
        row.classList.add("setup-state-row-wide");
      }
      const rowLabel = document.createElement("span");
      rowLabel.textContent = label;
      const rowValue = document.createElement("strong");
      rowValue.textContent = value;
      row.append(rowLabel, rowValue);
      rows.appendChild(row);
    });

    const disclaimer = document.createElement("div");
    disclaimer.className = "setup-disclaimer";
    disclaimer.innerHTML = `⚠️ <strong>OS-Level Isolation Note:</strong> DeckTerm enforces multiuser boundaries at the application level. However, all terminal processes run under the same Unix user account on the host. Application permissions do not provide process or filesystem sandboxing between users.`;
    disclaimer.style.marginTop = "1rem";
    disclaimer.style.fontSize = "0.8rem";
    disclaimer.style.opacity = "0.75";
    disclaimer.style.lineHeight = "1.3";
    disclaimer.style.borderLeft = "2px solid var(--border-color, #30363d)";
    disclaimer.style.paddingLeft = "0.75rem";

    section.append(header, rows);

    // Backlog P0: a fresh install can render, authenticate and show READY yet
    // cannot open a terminal until POST /api/bootstrap has run. Offer it here.
    const bootstrapPlan =
      typeof window.SetupBootstrap?.planBootstrapAction === "function"
        ? window.SetupBootstrap.planBootstrapAction(foundation.bootstrap)
        : null;
    if (bootstrapPlan) {
      const action = document.createElement("div");
      action.className = "setup-bootstrap-action";
      const hint = document.createElement("p");
      hint.className = "setup-bootstrap-hint";
      hint.textContent = bootstrapPlan.hint;
      action.appendChild(hint);
      const controls = document.createElement("div");
      controls.className = "setup-bootstrap-controls";
      if (bootstrapPlan.needsToken) {
        const input = document.createElement("input");
        input.type = "password";
        input.id = "setup-bootstrap-token";
        input.autocomplete = "off";
        input.placeholder = "Bootstrap token";
        input.setAttribute("aria-label", "Bootstrap token");
        controls.appendChild(input);
      }
      const button = document.createElement("button");
      button.type = "button";
      button.id = "setup-finish-bootstrap";
      button.className = "btn btn-primary";
      button.textContent = bootstrapPlan.label;
      button.addEventListener("click", () => this.finishSetupBootstrap());
      controls.appendChild(button);
      action.appendChild(controls);
      section.appendChild(action);
    }

    section.appendChild(disclaimer);
    target.appendChild(section);
  }

  async finishSetupBootstrap() {
    if (this.setupState.loading) return;
    this.setupState.loading = true;
    this.setSetupStatus("Finishing setup...");
    try {
      const token = document.getElementById("setup-bootstrap-token")?.value;
      const result = await this.postBootstrap(token);
      if (!result.ok) throw new Error(result.error || "Bootstrap failed");
      const payload = result.payload;
      this.setupState.loading = false;
      this.setSetupStatus(
        `Setup finished — ${payload.user?.email || "you"} is now the owner.`,
      );
      this.onBootstrapFinished(payload);
      await this.runSetupDoctor();
      return;
    } catch (err) {
      this.setSetupStatus(
        err instanceof Error ? err.message : "Bootstrap failed",
      );
    } finally {
      this.setupState.loading = false;
    }
  }

  renderSetupOutputSection(text) {
    const section = document.createElement("section");
    section.className = "setup-output";
    const title = document.createElement("h4");
    title.textContent = "Doctor Output";
    const pre = document.createElement("pre");
    pre.textContent = text;
    section.append(title, pre);
    return section;
  }

  renderSetupWizard(plan, targets) {
    if (!plan || !targets) return;
    // The list shows the person's pick, else the profile this report was
    // made for (with no pick: the profile the server runs).
    const profileSelect = document.getElementById("setup-profile");
    const shownProfile = this.setupState.pickedProfile || plan.profile;
    if (profileSelect && shownProfile) {
      profileSelect.value = shownProfile;
    }

    const header = document.createElement("section");
    header.className = "setup-target";
    const headerTop = document.createElement("div");
    headerTop.className = "setup-section-header";
    const title = document.createElement("h4");
    title.textContent = "Target profile";
    const badge = document.createElement("span");
    badge.className = "setup-target-badge";
    badge.textContent = plan.profileLabel || "Setup profile";
    headerTop.append(title, badge);
    header.appendChild(headerTop);
    targets.wizard.appendChild(header);

    const steps = document.createElement("section");
    steps.className = "setup-next-steps";
    const stepsHeader = document.createElement("div");
    stepsHeader.className = "setup-section-header";
    const remediationTitle = document.createElement("h4");
    remediationTitle.textContent = "Next steps";
    const stepsMeta = document.createElement("span");
    stepsMeta.textContent = "Apply in order";
    stepsHeader.append(remediationTitle, stepsMeta);
    steps.appendChild(stepsHeader);

    const remediationList = document.createElement("ol");
    remediationList.className = "setup-remediation-list";
    const rows = Array.isArray(plan.remediations) ? plan.remediations : [];
    rows.forEach((row) => {
      const item = document.createElement("li");
      item.className = "setup-remediation";
      const itemTitle = document.createElement("div");
      itemTitle.className = "setup-remediation-title";
      itemTitle.textContent = row.title || row.id || "Fix";
      const detail = document.createElement("div");
      detail.className = "setup-remediation-detail";
      detail.textContent = row.detail || "";
      item.append(itemTitle, detail);

      remediationList.appendChild(item);
    });
    if (!rows.length) {
      const empty = document.createElement("div");
      empty.className = "setup-empty";
      empty.textContent = "No fixes needed for this profile";
      remediationList.appendChild(empty);
    }
    steps.appendChild(remediationList);
    targets.remediations.appendChild(steps);

    const advanced = document.createElement("section");
    advanced.className = "setup-advanced";
    const advancedHeader = document.createElement("div");
    advancedHeader.className = "setup-section-header";
    const snippetsTitle = document.createElement("h4");
    snippetsTitle.textContent = "Full generated config";
    const toggle = document.createElement("button");
    toggle.type = "button";
    toggle.className = "btn";
    toggle.dataset.setupDetailsToggle = "true";
    toggle.textContent = "Show details";
    advancedHeader.append(snippetsTitle, toggle);
    advanced.appendChild(advancedHeader);
    targets.remediations.appendChild(advanced);

    (Array.isArray(plan.snippetList) ? plan.snippetList : []).forEach(
      (snippet) => {
        const section = document.createElement("article");
        section.className = "setup-snippet";
        const label = document.createElement("div");
        label.className = "setup-snippet-label";
        label.textContent = snippet.label || "Snippet";
        const pre = document.createElement("pre");
        pre.textContent = snippet.content || "";
        section.append(label, pre);
        targets.snippets.appendChild(section);
      },
    );
  }

  async runSetupDoctor() {
    if (this.setupState.loading) return;
    this.setupState.loading = true;
    this.setSetupStatus("Running doctor...");
    try {
      // Only a profile the person picked is named; with none the server
      // checks against the profile it runs (never the list's first entry).
      const pickedProfile =
        window.SetupBootstrap?.planSetupProfileRequest?.(this.setupState)
          ?.doctor || null;
      const publicOrigin =
        document.getElementById("setup-public-origin")?.value?.trim() || "";
      const params = new URLSearchParams();
      if (pickedProfile) params.set("profile", pickedProfile);
      if (publicOrigin) params.set("publicOrigin", publicOrigin);
      const query = params.toString();
      const res = await fetch(
        query ? `/api/onboarding/doctor?${query}` : "/api/onboarding/doctor",
      );
      const report = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          report.error || report.message || "Doctor request failed",
        );
      }
      this.setupState.report = report;
      Object.assign(
        this.setupState,
        window.SetupBootstrap?.setupProfileStateAfterReport?.({
          report,
          pickedProfile,
          runningProfile: this.setupState.runningProfile,
        }) || {},
      );
      this.renderSetupReport(report);
      this.setSetupStatus(`Doctor finished: ${report.status || "failed"}`);
    } catch (err) {
      this.setupState.report = null;
      this.setupState.reportPicked = false;
      this.renderSetupReport(null);
      this.setSetupStatus(err instanceof Error ? err.message : "Doctor failed");
    } finally {
      this.setupState.loading = false;
    }
  }

  async applySetupProfile() {
    if (this.setupState.loading) return;
    this.setupState.loading = true;
    this.setSetupStatus("Applying safe settings...");
    try {
      // The person's pick, else the profile the server runs as the last
      // check reported it. Never the list's first entry, and never no
      // profile at all (the server would read that as "local").
      const profile =
        window.SetupBootstrap?.planSetupProfileRequest?.(this.setupState)
          ?.apply || null;
      if (!profile) {
        this.setSetupStatus(
          "Press Check first, so Setup knows which profile this server runs, or pick a profile in the list.",
        );
        return;
      }
      const publicOrigin =
        document.getElementById("setup-public-origin")?.value?.trim() || "";
      const res = await fetch("/api/onboarding/apply", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        // No folder from the New-terminal field: the server never takes
        // ALLOWED_FILE_ROOTS from the page.
        body: JSON.stringify({ profile, publicOrigin }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(
          payload.error || payload.message || "Setup apply failed",
        );
      }
      this.setupState.applyResult = payload;
      this.setupState.report = payload.report || null;
      Object.assign(
        this.setupState,
        window.SetupBootstrap?.setupProfileStateAfterReport?.({
          report: this.setupState.report,
          pickedProfile: this.setupState.pickedProfile,
          runningProfile: this.setupState.runningProfile,
        }) || {},
      );
      this.renderSetupReport(this.setupState.report);
      this.setSetupStatus(
        "Safe settings written. Restart DeckTerm before opening it publicly.",
      );
    } catch (err) {
      this.setSetupStatus(
        err instanceof Error ? err.message : "Setup apply failed",
      );
    } finally {
      this.setupState.loading = false;
    }
  }

  async fetchTaskJson(url, options = {}) {
    const res = await fetch(url, options);
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      // The refusal in plain words (web/access-denied.js); the task status
      // line shows this text as it is.
      throw new Error(
        window.AccessDenied?.refusalText?.(payload, {
          status: res.status,
          fallback: "Task request failed",
        }) ||
          payload.error ||
          payload.message ||
          "Task request failed",
      );
    }
    return payload;
  }

  async refreshTasks({ selectedId = this.taskState.selectedId } = {}) {
    const panel = this.getTaskPanel();
    // Refresh when ANY task surface is live: the classic panel OR the IDE
    // sidebar tasks view. The old hidden-panel-only guard made every refresh
    // a no-op in IDE mode (the classic panel is hidden there), so the
    // sidebar rendered stale statuses forever — Start Worker kept showing
    // "ready" until the user left the IDE.
    const ideTasksMounted = Boolean(document.querySelector(".ide-tasks-view"));
    const panelVisible = Boolean(panel && !panel.classList.contains("hidden"));
    if (!panelVisible && !ideTasksMounted) return;
    // Per-user isolation (slice I12): the panel says Tasks do not work in
    // this mode, in its own status line, and asks the server nothing.
    const tasksUnavailable = this.unavailableSentence("tasks");
    if (tasksUnavailable) {
      this.taskState.items = [];
      this.taskState.selectedId = null;
      this.renderTasks();
      this.setTaskStatus(tasksUnavailable);
      return;
    }
    this.taskState.loading = true;
    this.setTaskStatus("Loading tasks...");
    try {
      const tasks = await this.fetchTaskJson("/api/tasks");
      this.updateTaskSignals(tasks);
      this.taskState.items = Array.isArray(tasks) ? tasks : [];
      this.taskState.selectedId =
        selectedId &&
        this.taskState.items.some((task) => task.id === selectedId)
          ? selectedId
          : this.taskState.items[0]?.id || null;
      this.renderTasks();
      this.setTaskStatus("");
      if (this.taskState.selectedId) {
        await this.refreshTaskMessages();
      }
    } catch (err) {
      this.setTaskStatus(
        err instanceof Error ? err.message : "Failed to load tasks",
      );
    } finally {
      this.taskState.loading = false;
    }
  }

  // S8 (Traycer patterns): fetch the message timeline for the currently
  // selected task and re-render the detail panel. Guards against a stale
  // response landing after the selection changed mid-flight (checked BEFORE
  // writing to taskState, not just before the re-render) — a slow fetch for
  // task A must never overwrite messages while task B is now selected.
  // Failures are non-fatal: the last-known message list stays on screen.
  async refreshTaskMessages() {
    const taskId = this.taskState.selectedId;
    if (!taskId) return;
    try {
      const payload = await this.fetchTaskJson(
        `/api/tasks/${encodeURIComponent(taskId)}/messages`,
      );
      if (this.taskState.selectedId !== taskId) return;
      this.taskState.messages = Array.isArray(payload?.messages)
        ? payload.messages
        : [];
      this.taskState.messagesTaskId = taskId;
      this.renderTaskDetail(this.getSelectedTask());
    } catch (err) {
      console.debug("Failed to load task messages", err);
    }
  }

  // --- Global task-status badge + transition toasts -------------------------
  // Tasks asks the server only while a Tasks surface is open (the Tasks
  // freeze, audit 2026-12-11, R13): every 15 s while the panel, the IDE Tasks
  // view or the Task Board tab is open on a visible page. With all of them
  // closed the page asks once when it is loaded and once each time it is shown
  // again, so a task that started waiting on you while you were away still
  // reaches the badge and a toast. Logic: web/task-signals.js.

  // Is a Tasks surface open and on screen: the floating panel, or an IDE Tasks
  // view (sidebar or Task Board tab) that is rendered? A view left mounted
  // behind IDE mode or another editor tab has no layout boxes.
  isTaskSurfaceOpen() {
    const panel = this.getTaskPanel();
    if (panel && !panel.classList.contains("hidden")) return true;
    return Array.from(document.querySelectorAll(".ide-tasks-view")).some(
      (view) => view.getClientRects().length > 0,
    );
  }

  initTaskSignalBadge() {
    const status = this.connectionStatus;
    if (!status?.parentElement || !window.TaskSignals) return;
    const badge = document.createElement("button");
    badge.type = "button";
    badge.id = "task-signal-badge";
    badge.className = "task-signal-badge hidden";
    badge.addEventListener("click", () => void this.openTaskPanel());
    status.parentElement.insertBefore(badge, status);
    this.taskSignalBadge = badge;
    this.taskSignalLast = null;

    const poll = async (trigger) => {
      if (window.AccessDenied?.callerAccountOff?.()) return;
      const ask = window.TaskSignals.shouldFetchTasks({
        trigger,
        visible: document.visibilityState === "visible",
        surfaceOpen: this.isTaskSurfaceOpen(),
        // Per-user isolation (slice I12): no Tasks, so nothing to poll.
        unavailable: Boolean(
          window.AccessDenied?.unavailableSurface?.("tasks"),
        ),
        now: Date.now(),
        lastFetchAt: this.taskSignalFetchedAt ?? null,
      });
      if (!ask) return;
      this.taskSignalFetchedAt = Date.now();
      try {
        const res = await fetch("/api/tasks");
        if (!res.ok) return;
        this.updateTaskSignals(await res.json());
      } catch {
        // Offline/transient — the reconnect overlay owns that messaging.
      }
    };
    this.taskSignalTimer = setInterval(() => void poll("tick"), 15000);
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") void poll("shown");
    });
    void poll("shown");
  }

  updateTaskSignals(tasks) {
    this.taskSignalFetchedAt = Date.now();
    if (!this.taskSignalBadge || !window.TaskSignals) return;
    const signals = window.TaskSignals.computeTaskSignals(tasks);
    this.taskSignalBadge.classList.toggle("hidden", !signals.badgeText);
    this.taskSignalBadge.textContent = signals.badgeText || "";
    this.taskSignalBadge.title = signals.title;

    if (this.taskSignalLast) {
      const transitions = window.TaskSignals.diffTaskTransitions(
        this.taskSignalLast,
        tasks,
      );
      for (const transition of transitions) {
        this.showTaskToast(transition);
      }
    }
    this.taskSignalLast = Array.isArray(tasks) ? tasks : [];
  }

  // Shared toast entry point (web/toast-service.js). Returns the toast handle,
  // or null when the service is unavailable (e.g. a stale cached script).
  notify(options) {
    return window.ToastService?.show?.(options) ?? null;
  }

  showTaskToast(transition) {
    const describe = window.TaskSignals?.describeTaskTransitionToast;
    if (typeof describe !== "function") return;
    this.notify({
      ...describe(transition),
      actions: [
        { label: "Open", run: () => void this.openTaskPanel() },
      ],
    });
  }

  getTaskViewMode() {
    // Canonical tasks.view from the store (schema default "list").
    const defaults =
      window.SettingsSchema?.defaultsOf?.(
        window.SettingsSchema.SETTINGS_SCHEMA,
      ) || {};
    const fallback = defaults["tasks.view"] || "list";
    return this.settingsStore?.get("tasks.view", fallback) === "board"
      ? "board"
      : "list";
  }

  toggleTaskViewMode() {
    const next = this.getTaskViewMode() === "board" ? "list" : "board";
    // Persist + apply through the runtime; applyTaskView re-renders.
    if (this.settingsRuntime) {
      this.settingsRuntime.apply("tasks.view", next);
    } else {
      this.settingsStore?.set("tasks.view", next);
      this.renderTasks();
    }
  }

  // Side effect for tasks.view (value already coerced to a valid option).
  applyTaskView() {
    this.renderTasks();
  }

  syncTaskViewToggle() {
    const toggle = document.getElementById("task-view-toggle");
    if (!toggle) return;
    const mode = this.getTaskViewMode();
    const content = window.TaskBoard?.taskViewToggleContent?.({ mode }) || {
      icon: mode === "board" ? "list" : "layout-grid",
      label: mode === "board" ? "List" : "Board",
      title: mode === "board" ? "Switch to list view" : "Switch to board view",
    };
    toggle.title = content.title;
    if (toggle.dataset.label === content.label) return;
    toggle.dataset.label = content.label;
    const icon = document.createElement("i");
    icon.dataset.lucide = content.icon;
    const label = document.createElement("span");
    label.textContent = content.label;
    toggle.replaceChildren(icon, label);
    initLucideIcons();
  }

  // Calm "no tasks" state for the floating panel (shared copy: task-board.js).
  renderTaskEmptyState(list) {
    const state = window.TaskBoard?.taskEmptyState?.({ surface: "panel" }) || {
      icon: "list-checks",
      title: "No tasks yet",
      hint: "",
    };
    const empty = document.createElement("div");
    empty.className = "task-empty-state";
    const icon = document.createElement("i");
    icon.dataset.lucide = state.icon;
    const title = document.createElement("p");
    title.className = "task-empty-title";
    title.textContent = state.title;
    empty.append(icon, title);
    if (state.hint) {
      const hint = document.createElement("p");
      hint.className = "task-empty-hint";
      hint.textContent = state.hint;
      empty.appendChild(hint);
    }
    list.appendChild(empty);
    initLucideIcons();
  }

  renderTasks() {
    this.syncTaskViewToggle();
    // Zero tasks: one calm empty state in either view (five empty "(0)"
    // board columns say nothing useful).
    if (
      this.getTaskViewMode() === "board" &&
      this.taskState.items.length > 0
    ) {
      this.renderTaskBoard();
      return;
    }
    const list = document.getElementById("task-list");
    if (!list) return;
    list.classList.remove("task-board");
    list.replaceChildren();

    if (this.taskState.items.length === 0) {
      this.renderTaskEmptyState(list);
      this.renderTaskDetail(null);
      return;
    }

    this.taskState.items.forEach((task) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = "task-item";
      button.dataset.taskId = task.id;
      button.classList.toggle("active", task.id === this.taskState.selectedId);

      const header = document.createElement("div");
      header.className = "task-item-header";
      const title = document.createElement("div");
      title.className = "task-item-title";
      title.textContent = task.title || "Untitled task";
      const badge = document.createElement("span");
      badge.className = "task-badge";
      badge.textContent = task.status || "ready";
      header.append(title, badge);

      const meta = document.createElement("div");
      meta.className = "task-item-meta";
      meta.textContent = task.workingDirectory || task.projectRoot || "";

      button.append(header, meta);
      list.appendChild(button);
    });

    this.renderTaskDetail(
      this.taskState.items.find(
        (task) => task.id === this.taskState.selectedId,
      ) || null,
    );
  }

  // Kanban board view inside the task panel (read-only MVP, see
  // docs/plans/2026-06-12-task-board-design.md). Column logic: task-board.js.
  renderTaskBoard() {
    const list = document.getElementById("task-list");
    if (!list || !window.TaskBoard) return;
    list.classList.add("task-board");
    list.replaceChildren();

    const columns = window.TaskBoard.groupTasksForBoard(this.taskState.items);
    for (const column of columns) {
      const columnEl = document.createElement("div");
      columnEl.className = "task-board-column";

      const label = document.createElement("div");
      label.className = "task-board-column-label";
      label.textContent = `${column.label} (${column.tasks.length})`;
      columnEl.appendChild(label);

      for (const task of column.tasks) {
        const card = document.createElement("button");
        card.type = "button";
        card.className = "task-item task-board-card";
        card.dataset.taskId = task.id;
        card.classList.toggle("active", task.id === this.taskState.selectedId);

        const title = document.createElement("div");
        title.className = "task-item-title";
        title.textContent = task.title || "Untitled task";

        const meta = document.createElement("div");
        meta.className = "task-item-meta";
        meta.textContent = `${task.status} · ${task.workerProvider || ""}`;

        card.append(title, meta);
        columnEl.appendChild(card);
      }

      list.appendChild(columnEl);
    }

    this.renderTaskDetail(
      this.taskState.items.find(
        (task) => task.id === this.taskState.selectedId,
      ) || null,
    );
  }

  renderTaskDetail(task) {
    const detail = document.getElementById("task-detail");
    if (!detail) return;
    detail.replaceChildren();
    if (!task) return;

    const header = document.createElement("div");
    header.className = "task-detail-header";
    const title = document.createElement("div");
    title.className = "task-detail-title";
    title.textContent = task.title || "Untitled task";
    const badge = document.createElement("span");
    badge.className = "task-badge";
    badge.textContent = task.status || "ready";
    header.append(title, badge);

    const meta = document.createElement("div");
    meta.className = "task-detail-meta";
    meta.textContent = task.workingDirectory || task.projectRoot || "";

    const checks = document.createElement("ul");
    checks.className = "task-checks";
    (task.checks || []).forEach((check) => {
      const item = document.createElement("li");
      item.textContent = `${check.label}: ${check.command}`;
      checks.appendChild(item);
    });
    if (!checks.children.length) {
      const item = document.createElement("li");
      item.textContent = "No checks";
      checks.appendChild(item);
    }

    const actions = document.createElement("div");
    actions.className = "task-actions";
    // Mirror the IDE sidebar: a running phase disables its trigger so the
    // primary button reflects the live status.
    const availability = window.TaskSignals.taskActionAvailability(task.status);
    [
      ["start", "Start Worker"],
      ["checks", "Run Checks"],
      ["judge", "Run Judge"],
    ].forEach(([action, label]) => {
      const button = document.createElement("button");
      button.type = "button";
      button.className = action === "start" ? "btn btn-primary" : "btn";
      button.dataset.taskAction = action;
      button.textContent = label;
      button.disabled = !availability[action];
      actions.appendChild(button);
    });

    const checkOutput = this.renderTaskCheckOutput(task);
    const rounds = this.renderTaskRounds(task);
    const messages = this.renderTaskMessages(task);

    detail.append(header, meta, checks, checkOutput, rounds, messages, actions);
  }

  renderTaskCheckOutput(task) {
    const section = document.createElement("section");
    section.className = "task-check-output";
    const title = document.createElement("h4");
    title.textContent = "Last check output";
    section.appendChild(title);

    const results = task.lastCheckRun?.results || [];
    if (!results.length) {
      const empty = document.createElement("div");
      empty.className = "task-detail-meta";
      empty.textContent = "No check run yet";
      section.appendChild(empty);
      return section;
    }

    results.forEach((result) => {
      const item = document.createElement("div");
      item.className = "task-check-result";
      const label = document.createElement("div");
      label.className = "task-check-label";
      label.textContent = `${result.label || result.command} exited ${result.exitCode}`;
      const output = document.createElement("pre");
      output.textContent =
        [result.stdout, result.stderr].filter(Boolean).join("\n").trim() ||
        "(no output)";
      item.append(label, output);
      section.appendChild(item);
    });

    return section;
  }

  renderTaskRounds(task) {
    const section = document.createElement("section");
    section.className = "task-rounds";
    const title = document.createElement("h4");
    title.textContent = "Round history";
    section.appendChild(title);

    const rounds = Array.isArray(task.rounds) ? task.rounds : [];
    if (!rounds.length) {
      const empty = document.createElement("div");
      empty.className = "task-detail-meta";
      empty.textContent = "No rounds yet";
      section.appendChild(empty);
      return section;
    }

    const list = document.createElement("ol");
    rounds.forEach((round) => {
      const item = document.createElement("li");
      const type = round.type || "event";
      const status = round.status ? ` ${round.status}` : "";
      const success =
        typeof round.success === "boolean"
          ? round.success
            ? " success"
            : " failed"
          : "";
      item.textContent = `${type}${status}${success}`;
      list.appendChild(item);
    });
    section.appendChild(list);
    return section;
  }

  // S8 (Traycer patterns): message timeline + compose box for the selected
  // task. Messages live on this.taskState.messages (only valid when
  // messagesTaskId matches the task being painted — a stale set from a prior
  // selection is never shown). createElement/textContent only: message
  // bodies are user/judge-originated text, never innerHTML.
  renderTaskMessages(task) {
    const section = document.createElement("section");
    section.className = "task-messages";
    const title = document.createElement("h4");
    title.textContent = "Messages";
    section.appendChild(title);

    const messages =
      this.taskState.messagesTaskId === task.id ? this.taskState.messages : [];

    const list = document.createElement("div");
    list.className = "task-message-list";
    if (!messages.length) {
      const empty = document.createElement("div");
      empty.className = "task-detail-meta";
      empty.textContent = "No messages yet";
      list.appendChild(empty);
    } else {
      messages.forEach((msg) => {
        const formatted = window.TasksView?.formatTaskMessageRow
          ? window.TasksView.formatTaskMessageRow(msg)
          : {
              fromLabel: typeof msg?.from === "string" ? msg.from : "",
              bodyText: typeof msg?.body === "string" ? msg.body : "",
              deliveryLabel:
                msg?.delivery === "delivered"
                  ? "Delivered"
                  : msg?.delivery === "failed"
                    ? "Failed"
                    : "Pending",
              deliveryTitle:
                msg?.delivery === "failed" && msg?.failureReason
                  ? String(msg.failureReason)
                  : "",
            };

        const row = document.createElement("div");
        row.className = "task-message-row";

        const rowHeader = document.createElement("div");
        rowHeader.className = "task-message-row-header";

        const from = document.createElement("span");
        from.className = "task-message-from";
        const time = msg?.createdAt
          ? new Date(msg.createdAt).toLocaleTimeString()
          : "";
        from.textContent = time
          ? `${formatted.fromLabel} · ${time}`
          : formatted.fromLabel;

        const deliveryClass =
          msg?.delivery === "delivered" || msg?.delivery === "failed"
            ? msg.delivery
            : "pending";
        const delivery = document.createElement("span");
        delivery.className = `task-message-delivery task-message-delivery-${deliveryClass}`;
        delivery.textContent = formatted.deliveryLabel;
        if (formatted.deliveryTitle) delivery.title = formatted.deliveryTitle;

        rowHeader.append(from, delivery);

        const body = document.createElement("div");
        body.className = "task-message-body";
        body.textContent = formatted.bodyText;

        row.append(rowHeader, body);
        list.appendChild(row);
      });
    }
    section.appendChild(list);

    const compose = document.createElement("div");
    compose.className = "task-message-compose";

    const target = document.createElement("select");
    target.className = "task-message-target";
    [
      ["worker", "Worker"],
      ["judge", "Judge"],
    ].forEach(([value, label]) => {
      const option = document.createElement("option");
      option.value = value;
      option.textContent = label;
      target.appendChild(option);
    });
    target.value = "worker";

    const input = document.createElement("textarea");
    input.className = "task-message-input";
    input.placeholder = "Message the running agent…";

    const send = document.createElement("button");
    send.type = "button";
    send.className = "btn btn-primary";
    send.textContent = "Send";
    send.addEventListener("click", () => {
      void this.sendTaskMessage(task, target, input, send);
    });

    compose.append(target, input, send);
    section.appendChild(compose);

    return section;
  }

  // POST a new task message, then refresh the timeline. A "delivered"/"failed"
  // response is still an HTTP success (the message was recorded either way) —
  // only a "failed" delivery surfaces via setTaskStatus; a request-level error
  // (bad `to`, empty body, 404) is caught and shown the same way.
  async sendTaskMessage(task, targetSelect, textarea, sendButton) {
    if (!task) return;
    const to = targetSelect?.value === "judge" ? "judge" : "worker";
    const body = textarea?.value || "";
    sendButton.disabled = true;
    try {
      const payload = await this.fetchTaskJson(
        `/api/tasks/${encodeURIComponent(task.id)}/messages`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ to, body }),
        },
      );
      textarea.value = "";
      if (payload?.delivery === "failed") {
        this.setTaskStatus(
          `Delivery failed: ${payload.reason || "unknown reason"}`,
        );
      }
      await this.refreshTaskMessages();
    } catch (err) {
      this.setTaskStatus(
        err instanceof Error ? err.message : "Failed to send message",
      );
    } finally {
      sendButton.disabled = false;
    }
  }

  selectTask(taskId) {
    this.taskState.selectedId = taskId || null;
    this.renderTasks();
    if (this.taskState.selectedId) {
      void this.refreshTaskMessages();
    }
  }

  getSelectedTask() {
    return (
      this.taskState.items.find(
        (task) => task.id === this.taskState.selectedId,
      ) || null
    );
  }

  async createTaskFromForm() {
    const panel = this.getTaskPanel();
    if (!panel) return;
    const tasksUnavailable = this.unavailableSentence("tasks");
    if (tasksUnavailable) {
      this.setTaskStatus(tasksUnavailable);
      return;
    }
    const body = {
      projectRoot: panel.querySelector("#task-project-root")?.value || "",
      title: panel.querySelector("#task-title")?.value || "",
      description: panel.querySelector("#task-description")?.value || "",
      workerProvider:
        panel.querySelector("#task-worker-provider")?.value || "claude",
      judgeProvider:
        panel.querySelector("#task-judge-provider")?.value || "claude",
      useWorktree: Boolean(panel.querySelector("#task-use-worktree")?.checked),
    };

    this.setTaskStatus("Creating task...");
    try {
      const task = await this.fetchTaskJson("/api/tasks", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify(body),
      });
      const titleInput = panel.querySelector("#task-title");
      const descriptionInput = panel.querySelector("#task-description");
      if (titleInput) titleInput.value = "";
      if (descriptionInput) descriptionInput.value = "";
      await this.refreshTasks({ selectedId: task.id });
    } catch (err) {
      this.setTaskStatus(
        err instanceof Error ? err.message : "Failed to create task",
      );
    }
  }

  async handleTaskAction(action) {
    const tasksUnavailable = this.unavailableSentence("tasks");
    if (tasksUnavailable) {
      this.setTaskStatus(tasksUnavailable);
      return;
    }
    const task = this.getSelectedTask();
    if (!task) return;
    const endpoint =
      action === "start"
        ? "start"
        : action === "checks"
          ? "run-checks"
          : action === "judge"
            ? "judge"
            : "";
    if (!endpoint) return;

    this.setTaskStatus(
      `${action === "checks" ? "Running checks" : "Starting"}...`,
    );
    try {
      // Checks can run for minutes: ask the server to answer as soon as the
      // run is claimed (202, status "checks-running") and follow the task
      // below while the panel stays open.
      const payload = await this.fetchTaskJson(
        `/api/tasks/${encodeURIComponent(task.id)}/${endpoint}`,
        endpoint === "run-checks"
          ? { method: "POST", headers: { Prefer: "respond-async" } }
          : { method: "POST" },
      );
      if (payload.terminal) {
        await this.reconnectToTerminal(
          payload.terminal.id,
          payload.terminal.cwd,
          null,
          {
            showReconnectBanner: false,
            isReconnection: false,
            backendMode: payload.terminal.backendMode || null,
            supportsLinkedView: Boolean(payload.terminal.supportsLinkedView),
          },
        );
      }
      await this.refreshTasks({ selectedId: task.id });
      if (
        endpoint === "run-checks" &&
        payload?.status === "checks-running" &&
        window.TaskSignals?.followTaskChecks
      ) {
        this.setTaskStatus("Running checks...");
        const outcome = await window.TaskSignals.followTaskChecks(task.id, {
          refresh: () => this.fetchTaskJson("/api/tasks"),
          isWatching: () =>
            document.visibilityState === "visible" && this.isTaskSurfaceOpen(),
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        });
        if (outcome === "settled") await this.refreshTasks();
        else this.setTaskStatus("");
      }
    } catch (err) {
      this.setTaskStatus(
        err instanceof Error ? err.message : "Task action failed",
      );
    }
  }

  setupLayoutEditor() {
    if (!this.toolsSheet) return;

    this.toolsSheet
      .querySelector("#tools-sheet-edit-layout")
      ?.addEventListener("click", () =>
        // Opens on the tab of the device in use (Mobile on a phone).
        this.openLayoutEditor(this.getActiveChromeMode()),
      );

    this.toolsSheet
      .querySelector("#layout-editor-mode-desktop")
      ?.addEventListener("click", () => this.setLayoutEditorMode("desktop"));

    this.toolsSheet
      .querySelector("#layout-editor-mode-mobile")
      ?.addEventListener("click", () => this.setLayoutEditorMode("mobile"));

    this.toolsSheet
      .querySelector("#layout-editor-reset")
      ?.addEventListener("click", () => this.resetLayoutEditorDefaults());

    this.toolsSheet
      .querySelector("#layout-editor-done")
      ?.addEventListener("click", () => this.closeToolsSheet());

    this.toolsSheet
      .querySelector("#layout-editor")
      ?.addEventListener("pointerdown", (event) =>
        this.handleLayoutChipPointerDown(event),
      );

    this.renderToolsSheetView();
  }

  setOverflowToggleState(isOpen) {
    document
      .querySelectorAll('[data-action="toggle-tools-sheet"], #toolbar-toggle')
      .forEach((btn) => {
        btn.classList.toggle("active", isOpen);
        if (!btn.closest("#tools-sheet")) {
          btn.setAttribute("aria-expanded", isOpen ? "true" : "false");
        }
      });
  }

  openToolsSheet({ preserveLayoutEditor = false } = {}) {
    if (!this.toolsSheet) return;
    if (!preserveLayoutEditor) {
      this.layoutEditorOpen = false;
    }
    const wasHidden = this.toolsSheet.classList.contains("hidden");
    if (wasHidden) {
      const active = document.activeElement;
      this.toolsSheetOpener =
        active instanceof HTMLElement &&
        active.matches('#toolbar-toggle, [data-action="toggle-tools-sheet"]')
          ? active
          : null;
    }
    this.toolsSheet.classList.remove("hidden");
    this.toolsSheet.setAttribute("aria-hidden", "false");
    // A sheet opened again while it slides away stays open (look slice 15).
    window.SheetMotion?.sheetEnter(this.toolsSheet, { wasHidden });
    this.setOverflowToggleState(true);
    this.renderToolsSheetView();
    this.syncSurfaceButtonState();
    if (wasHidden) this.focusToolsSheetFirstControl();
  }

  // restoreFocus: the user dismissed the sheet (Escape, X, backdrop, the
  // trigger again) -> focus returns to the More / Menu button. Closes caused
  // by opening another surface leave focus to that surface.
  closeToolsSheet({ restoreFocus = false } = {}) {
    if (!this.toolsSheet) return;
    const wasOpen = !this.toolsSheet.classList.contains("hidden");
    const focusWasInside = this.toolsSheet.contains(document.activeElement);
    this.cleanupLayoutDrag({ rerender: false });
    this.layoutEditorOpen = false;
    this.toolsSheet.classList.add("hidden");
    this.toolsSheet.setAttribute("aria-hidden", "true");
    // On a phone the sheet slides away, inert from now on (look slice 15).
    window.SheetMotion?.sheetLeave(this.toolsSheet, {
      panel: this.toolsSheet.querySelector(".tools-sheet-panel"),
      wasOpen,
    });
    this.setOverflowToggleState(false);
    this.renderToolsSheetView();
    this.syncSurfaceButtonState();
    if (wasOpen && (restoreFocus || focusWasInside)) {
      const stranded =
        !document.activeElement ||
        document.activeElement === document.body ||
        this.toolsSheet.contains(document.activeElement);
      if (restoreFocus || stranded) {
        this.getToolsSheetTrigger()?.focus({ preventScroll: true });
      }
    }
    if (wasOpen) this.toolsSheetOpener = null;
  }

  toggleToolsSheet() {
    if (!this.toolsSheet) return;
    if (this.toolsSheet.classList.contains("hidden")) {
      this.openToolsSheet();
    } else {
      this.closeToolsSheet({ restoreFocus: true });
    }
  }

  getLayoutActionLabel(actionId) {
    return (
      this.getActionButtonConfig(actionId)?.label || actionId.replace(/-/g, " ")
    );
  }

  getDefaultLayoutEditorState() {
    const desktopPinned =
      this.navigationSurface.getDesktopPrimaryActionIds?.() || [];
    const mobilePinned =
      this.navigationSurface.getMobilePrimaryActionIds?.() || [];

    return {
      desktopPinned: desktopPinned.filter((actionId) => actionId !== "more"),
      mobilePinned: mobilePinned.filter((actionId) => actionId !== "more"),
    };
  }

  getActionLayoutState() {
    if (!this.actionLayoutState) {
      this.actionLayoutState =
        this.navigationSurface.loadActionLayoutState?.(localStorage) ||
        this.getDefaultLayoutEditorState();
    }
    return this.actionLayoutState;
  }

  setActionLayoutState(nextState, { persist = true } = {}) {
    const next =
      this.navigationSurface.validateActionLayoutState?.(nextState) ||
      nextState ||
      this.getDefaultLayoutEditorState();
    this.actionLayoutState = persist
      ? this.navigationSurface.saveActionLayoutState?.(localStorage, next) ||
        next
      : next;
    this.renderActionSurfaces();
    return this.actionLayoutState;
  }

  resetActionLayoutState() {
    this.actionLayoutState =
      this.navigationSurface.resetActionLayoutState?.(localStorage) ||
      this.getDefaultLayoutEditorState();
    this.renderActionSurfaces();
    return this.actionLayoutState;
  }

  getLayoutEditorMode() {
    return this.layoutEditorMode === "mobile" ? "mobile" : "desktop";
  }

  getLayoutEditorPinnedKey() {
    return this.getLayoutEditorMode() === "mobile"
      ? "mobilePinned"
      : "desktopPinned";
  }

  openLayoutEditor(mode = this.layoutEditorMode) {
    if (!this.toolsSheet) return;
    this.layoutEditorMode = mode === "mobile" ? "mobile" : "desktop";
    this.layoutEditorOpen = true;
    this.openToolsSheet({ preserveLayoutEditor: true });
    this.renderLayoutEditor();
  }

  setLayoutEditorMode(mode) {
    this.layoutEditorMode = mode === "mobile" ? "mobile" : "desktop";
    this.layoutEditorOpen = true;
    if (this.toolsSheet?.classList.contains("hidden")) {
      this.openToolsSheet({ preserveLayoutEditor: true });
    } else {
      this.renderToolsSheetView();
    }
    this.renderLayoutEditor();
  }

  renderLayoutEditorChips(container, actionIds, bucket) {
    if (!container) return;
    container.replaceChildren();
    container.dataset.layoutBucket = bucket;

    actionIds.forEach((actionId) => {
      const chip = document.createElement("button");
      chip.type = "button";
      chip.className = "tools-sheet-layout-chip";
      chip.dataset.layoutActionId = actionId;
      chip.dataset.layoutBucket = bucket;
      chip.textContent = this.getLayoutActionLabel(actionId);
      chip.title = this.getLayoutActionLabel(actionId);
      container.appendChild(chip);
    });
  }

  renderLayoutEditor() {
    if (!this.toolsSheet) return;
    const root = this.toolsSheet.querySelector("#layout-editor");
    const mode = this.getLayoutEditorMode();
    const state = this.getActionLayoutState();
    const pinnedKey = this.getLayoutEditorPinnedKey();
    const offered = (actionId) => this.isActionOffered(actionId);
    const allPinned = Array.isArray(state[pinnedKey]) ? state[pinnedKey] : [];
    const pinned = allPinned.filter(offered);
    const available = (
      this.navigationSurface.getAvailableActionIds?.(mode, allPinned) || []
    ).filter(offered);

    if (root) {
      root.dataset.mode = mode;
      root.setAttribute(
        "aria-hidden",
        this.layoutEditorOpen ? "false" : "true",
      );
      root.classList.toggle("hidden", !this.layoutEditorOpen);
    }

    this.toolsSheet
      .querySelector("#layout-editor-mode-desktop")
      ?.classList.toggle("active", mode === "desktop");
    this.toolsSheet
      .querySelector("#layout-editor-mode-mobile")
      ?.classList.toggle("active", mode === "mobile");

    this.toolsSheet
      .querySelector("#layout-editor-mode-desktop")
      ?.setAttribute("aria-pressed", mode === "desktop" ? "true" : "false");
    this.toolsSheet
      .querySelector("#layout-editor-mode-mobile")
      ?.setAttribute("aria-pressed", mode === "mobile" ? "true" : "false");

    this.renderLayoutEditorChips(
      this.toolsSheet.querySelector("#layout-editor-pinned-actions"),
      pinned,
      "pinned",
    );
    this.renderLayoutEditorChips(
      this.toolsSheet.querySelector("#layout-editor-available-actions"),
      available,
      "available",
    );
    this.renderToolsSheetView();
  }

  renderToolsSheetView() {
    if (!this.toolsSheet) return;
    const editing = this.layoutEditorOpen;
    this.toolsSheet.classList.toggle("tools-sheet-editing", editing);
    this.renderToolsSheetGrid();

    const editButton = this.toolsSheet.querySelector(
      "#tools-sheet-edit-layout",
    );
    if (editButton) {
      editButton.hidden = editing;
      editButton.setAttribute("aria-hidden", editing ? "true" : "false");
    }

    const grid = this.toolsSheet.querySelector(".tools-sheet-grid");
    if (grid) {
      grid.hidden = editing;
      grid.setAttribute("aria-hidden", editing ? "true" : "false");
    }

    const editorRoot = this.toolsSheet.querySelector("#layout-editor");
    if (editorRoot) {
      editorRoot.hidden = !editing;
      editorRoot.setAttribute("aria-hidden", editing ? "false" : "true");
    }
  }

  resetLayoutEditorDefaults() {
    this.resetActionLayoutState();
    this.renderLayoutEditor();
  }

  handleLayoutChipPointerDown(event) {
    if (!this.layoutEditorOpen) return;
    if (event.pointerType === "mouse" && event.button !== 0) return;

    const chip = event.target.closest(".tools-sheet-layout-chip");
    if (!chip) return;

    const actionId = chip.dataset.layoutActionId;
    const sourceBucket = chip.dataset.layoutBucket;
    if (!actionId || !sourceBucket) return;

    event.preventDefault();
    this.cleanupLayoutDrag({ rerender: false });

    const ghost = document.createElement("div");
    ghost.className = "tools-sheet-layout-ghost";
    ghost.textContent = this.getLayoutActionLabel(actionId);
    document.body.appendChild(ghost);

    const placeholder = document.createElement("div");
    placeholder.className = "tools-sheet-layout-placeholder";
    placeholder.setAttribute("aria-hidden", "true");

    chip.classList.add("is-dragging", "drag-source-hidden");
    chip.insertAdjacentElement("afterend", placeholder);

    this.layoutDragState = {
      actionId,
      sourceBucket,
      mode: this.getLayoutEditorMode(),
      sourceChip: chip,
      placeholder,
      ghost,
      dropBucket: sourceBucket,
      dropIndex: null,
    };

    this.updateLayoutDragTarget(event.clientX, event.clientY);
    document.addEventListener("pointermove", this.handleLayoutDragMove);
    document.addEventListener("pointerup", this.handleLayoutDragEnd);
    document.addEventListener("pointercancel", this.handleLayoutDragCancel);
  }

  getLayoutEditorBucket(bucket) {
    const suffix = bucket === "available" ? "available" : "pinned";
    return (
      this.toolsSheet?.querySelector(`#layout-editor-${suffix}-actions`) || null
    );
  }

  updateLayoutDragGhostPosition(clientX, clientY) {
    const ghost = this.layoutDragState?.ghost;
    if (!ghost) return;
    ghost.style.left = `${clientX}px`;
    ghost.style.top = `${clientY}px`;
  }

  getLayoutDropIndex(container, clientX, clientY) {
    const chips = Array.from(
      container.querySelectorAll(".tools-sheet-layout-chip"),
    ).filter((chip) => !chip.classList.contains("drag-source-hidden"));

    if (chips.length === 0) {
      return 0;
    }

    for (let index = 0; index < chips.length; index++) {
      const rect = chips[index].getBoundingClientRect();
      const midX = rect.left + rect.width / 2;
      const isAboveRow = clientY < rect.top;
      const isWithinRow = clientY >= rect.top && clientY <= rect.bottom;
      if (isAboveRow) {
        return index;
      }
      if (isWithinRow && clientX < midX) {
        return index;
      }
    }

    return chips.length;
  }

  getLayoutDropContext(clientX, clientY) {
    const buckets = [
      { bucket: "pinned", element: this.getLayoutEditorBucket("pinned") },
      { bucket: "available", element: this.getLayoutEditorBucket("available") },
    ].filter((entry) => entry.element);

    for (const entry of buckets) {
      const rect = entry.element.getBoundingClientRect();
      const inset = 18;
      const withinBounds =
        clientX >= rect.left - inset &&
        clientX <= rect.right + inset &&
        clientY >= rect.top - inset &&
        clientY <= rect.bottom + inset;

      if (!withinBounds) continue;

      return {
        bucket: entry.bucket,
        element: entry.element,
        index:
          entry.bucket === "pinned"
            ? this.getLayoutDropIndex(entry.element, clientX, clientY)
            : entry.element.querySelectorAll(".tools-sheet-layout-chip").length,
      };
    }

    return null;
  }

  moveLayoutPlaceholder(container, index) {
    const placeholder = this.layoutDragState?.placeholder;
    if (!placeholder || !container) return;

    const chips = Array.from(
      container.querySelectorAll(".tools-sheet-layout-chip"),
    ).filter((chip) => !chip.classList.contains("drag-source-hidden"));
    const target = chips[Math.max(0, Math.min(index, chips.length - 1))];

    if (!target) {
      container.appendChild(placeholder);
      return;
    }

    if (index >= chips.length) {
      container.appendChild(placeholder);
    } else {
      container.insertBefore(placeholder, target);
    }
  }

  updateLayoutDragTarget(clientX, clientY) {
    if (!this.layoutDragState) return;

    this.updateLayoutDragGhostPosition(clientX, clientY);

    const pinnedBucket = this.getLayoutEditorBucket("pinned");
    const availableBucket = this.getLayoutEditorBucket("available");
    [pinnedBucket, availableBucket].forEach((bucket) => {
      bucket?.classList.add("is-drop-target");
      bucket?.classList.remove("is-drop-active");
    });

    const dropContext = this.getLayoutDropContext(clientX, clientY);
    if (!dropContext) {
      this.layoutDragState.dropBucket = null;
      this.layoutDragState.dropIndex = null;
      return;
    }

    dropContext.element.classList.add("is-drop-active");
    this.layoutDragState.dropBucket = dropContext.bucket;
    this.layoutDragState.dropIndex = dropContext.index;
    this.moveLayoutPlaceholder(dropContext.element, dropContext.index);
  }

  layoutStatesEqual(left, right) {
    const leftDesktop = Array.isArray(left?.desktopPinned)
      ? left.desktopPinned
      : [];
    const leftMobile = Array.isArray(left?.mobilePinned)
      ? left.mobilePinned
      : [];
    const rightDesktop = Array.isArray(right?.desktopPinned)
      ? right.desktopPinned
      : [];
    const rightMobile = Array.isArray(right?.mobilePinned)
      ? right.mobilePinned
      : [];

    return (
      leftDesktop.join("\n") === rightDesktop.join("\n") &&
      leftMobile.join("\n") === rightMobile.join("\n")
    );
  }

  applyLayoutDragResult() {
    if (!this.layoutDragState) return false;

    const { actionId, sourceBucket, dropBucket, dropIndex, mode } =
      this.layoutDragState;
    const state = this.getActionLayoutState();
    let nextState = state;

    if (sourceBucket === "available" && dropBucket === "pinned") {
      nextState =
        this.navigationSurface.pinLayoutAction?.(
          state,
          mode,
          actionId,
          dropIndex,
        ) || state;
    } else if (sourceBucket === "pinned" && dropBucket === "available") {
      nextState =
        this.navigationSurface.unpinLayoutAction?.(state, mode, actionId) ||
        state;
    } else if (sourceBucket === "pinned" && dropBucket === "pinned") {
      nextState =
        this.navigationSurface.reorderLayoutAction?.(
          state,
          mode,
          actionId,
          dropIndex,
        ) || state;
    }

    if (this.layoutStatesEqual(state, nextState)) {
      return false;
    }

    this.setActionLayoutState(nextState);
    return true;
  }

  cleanupLayoutDrag({ rerender = true } = {}) {
    if (!this.layoutDragState) return;

    document.removeEventListener("pointermove", this.handleLayoutDragMove);
    document.removeEventListener("pointerup", this.handleLayoutDragEnd);
    document.removeEventListener("pointercancel", this.handleLayoutDragCancel);

    const { sourceChip, placeholder, ghost } = this.layoutDragState;
    sourceChip?.classList.remove("is-dragging", "drag-source-hidden");
    placeholder?.remove();
    ghost?.remove();

    [
      this.getLayoutEditorBucket("pinned"),
      this.getLayoutEditorBucket("available"),
    ].forEach((bucket) => {
      bucket?.classList.remove("is-drop-target", "is-drop-active");
    });

    this.layoutDragState = null;

    if (rerender && this.layoutEditorOpen) {
      this.renderLayoutEditor();
    }
  }

  handleLayoutDragMove(event) {
    if (!this.layoutDragState) return;
    event.preventDefault();
    this.updateLayoutDragTarget(event.clientX, event.clientY);
  }

  handleLayoutDragEnd(event) {
    if (!this.layoutDragState) return;
    this.updateLayoutDragTarget(event.clientX, event.clientY);
    this.applyLayoutDragResult();
    this.cleanupLayoutDrag({ rerender: true });
  }

  handleLayoutDragCancel() {
    this.cleanupLayoutDrag({ rerender: true });
  }

  setupCommandPalette() {
    const ActionRegistryCtor = window.ActionRegistry?.ActionRegistry;
    const CommandPaletteCtor =
      window.CommandPaletteController?.CommandPaletteController;
    const root = document.getElementById("command-palette");
    const input = document.getElementById("command-palette-input");
    const results = document.getElementById("command-palette-results");

    if (
      !ActionRegistryCtor ||
      !CommandPaletteCtor ||
      !root ||
      !input ||
      !results
    ) {
      return;
    }

    this.commandPaletteRegistry = new ActionRegistryCtor();
    this.paletteMru =
      window.PaletteProviders?.createPaletteMruStore?.(window.localStorage) ||
      null;
    this.commandPalette = new CommandPaletteCtor({
      root,
      input,
      results,
      registry: this.commandPaletteRegistry,
      onRun: (result) => this.recordPaletteUse(result),
      rankOf: (result) => this.getPaletteUseRank(result),
    });

    root.addEventListener("click", (event) => {
      if (event.target === root) {
        this.closeCommandPalette();
      }
    });
    // Touch screens have no Esc key: a visible Cancel (coarse pointers only,
    // styles.css) is their way out besides tapping the backdrop.
    document
      .getElementById("command-palette-cancel")
      ?.addEventListener("click", () => this.closeCommandPalette());

    // The controller closes itself on Escape and after running a command,
    // bypassing closeCommandPalette(); follow the root's visibility so the
    // toolbar Palette button never stays lit on a closed palette.
    if (typeof MutationObserver === "function") {
      let wasOpen = !root.classList.contains("hidden");
      new MutationObserver(() => {
        const isOpen = !root.classList.contains("hidden");
        if (isOpen === wasOpen) return;
        wasOpen = isOpen;
        this.syncSurfaceButtonState();
      }).observe(root, { attributes: true, attributeFilter: ["class"] });
    }

    this.registerCommandPaletteActions();
  }

  loadRecentWorkspaceEntries() {
    const loadRecentWorkspaceEntries =
      this.navigationSurface.loadRecentWorkspaceEntries;
    if (typeof loadRecentWorkspaceEntries !== "function") {
      return [];
    }

    return loadRecentWorkspaceEntries(this.personListStorage);
  }

  saveRecentWorkspaceEntries(entries) {
    const saveRecentWorkspaceEntries =
      this.navigationSurface.saveRecentWorkspaceEntries;
    if (typeof saveRecentWorkspaceEntries !== "function") {
      return Array.isArray(entries) ? [...entries] : [];
    }

    return saveRecentWorkspaceEntries(this.personListStorage, entries);
  }

  rememberRecentWorkspace({ cwd, label } = {}) {
    const upsertRecentWorkspaceEntry =
      this.navigationSurface.upsertRecentWorkspaceEntry;
    if (typeof upsertRecentWorkspaceEntry !== "function") {
      return [];
    }

    const normalizedCwd = this.normalizeWorkspaceCwd(cwd);
    if (!normalizedCwd) {
      return this.loadRecentWorkspaceEntries();
    }

    const nextEntries = upsertRecentWorkspaceEntry(
      this.loadRecentWorkspaceEntries(),
      {
        cwd: normalizedCwd,
        label: String(label || "").trim() || this.formatCwdLabel(normalizedCwd),
        lastUsedAt: Date.now(),
      },
    );

    return this.saveRecentWorkspaceEntries(nextEntries);
  }

  rememberWorkspaceById(workspaceId, preferredCwd = null) {
    if (!workspaceId) return [];
    const snapshot = this.getWorkspaceSnapshot(workspaceId, preferredCwd);
    return this.rememberRecentWorkspace({
      cwd: preferredCwd || snapshot.cwd,
      label: snapshot.label,
    });
  }

  findWorkspaceIdByCwd(cwd) {
    const targetCwd = this.normalizeWorkspaceCwd(cwd);
    if (!targetCwd) return null;

    for (const tab of this.tabs.querySelectorAll(".tab")) {
      const workspaceId = tab.dataset.workspaceId;
      if (!workspaceId) continue;

      const snapshot = this.getWorkspaceSnapshot(workspaceId);
      if (this.normalizeWorkspaceCwd(snapshot.cwd) === targetCwd) {
        return workspaceId;
      }
    }

    return null;
  }

  async switchOrCreateWorkspaceForCwd(cwd) {
    const targetCwd = this.normalizeWorkspaceCwd(cwd);
    if (!targetCwd) return false;

    this.setDirectoryValue(targetCwd, { force: true });

    const existingWorkspaceId = this.findWorkspaceIdByCwd(targetCwd);
    const existingTerminalId = existingWorkspaceId
      ? this.resolveWorkspaceTerminalId(existingWorkspaceId)
      : null;

    if (existingTerminalId) {
      this.switchTo(existingTerminalId);
      return true;
    }

    await this.createTerminal(false);
    return true;
  }

  getCommandPaletteQuery() {
    return String(this.commandPalette?.input?.value || "").trim();
  }

  // Palette MRU: files opened (absolute paths) and commands run (action ids).
  recordPaletteUse(result) {
    const id = String(result?.id || "");
    if (!id || !this.paletteMru) return;
    if (id.startsWith("quick-open:") || id.startsWith("recent-file:")) {
      return; // recorded by the file open itself (recordPaletteFileOpen)
    }
    this.paletteMru.touch("commands", id);
  }

  recordPaletteFileOpen(path) {
    if (path) this.paletteMru?.touch("files", String(path));
  }

  getPaletteUseRank(result) {
    const id = String(result?.id || "");
    if (!this.paletteMru || !id) return -1;
    if (id.startsWith("recent-file:")) {
      return this.paletteMru.rankOf("files", id.slice("recent-file:".length));
    }
    return this.paletteMru.rankOf("commands", id);
  }

  openFileFromPalette(path) {
    this.recordPaletteFileOpen(path);
    this.handleExplorerOpenFile(path, { pinned: true });
  }

  paletteFileIcon(name) {
    return (
      window.FileExplorerController?.fileIconName?.({ name, isDir: false }) ||
      "file"
    );
  }

  // Quick-open file row: basename as the title, its directory (relative to
  // the searched project) as the dim detail.
  buildPaletteFileAction(file, { id, keywords, priority, detailPrefix = "" }) {
    const split = window.PaletteProviders.splitFilePath(
      file.relativePath || file.path,
    );
    const truncate = window.PaletteProviders.truncatePathMiddle;
    const detail = [detailPrefix, split.dir ? truncate(split.dir, 56) : ""]
      .filter(Boolean)
      .join(" · ");
    return {
      id,
      title: split.base || file.path,
      group: "Files",
      icon: this.paletteFileIcon(split.base),
      keywords,
      meta: detail ? [detail] : null,
      priority,
      run: () => this.openFileFromPalette(file.path),
    };
  }

  isPaletteDirectoryQuery(query) {
    const value = String(query || "").trim();
    return value.startsWith("/") || value.startsWith("~/");
  }

  // Quick-open activates on a "bare" query: some non-empty text that isn't
  // one of the other prefix modes (directory jump "/" "~/", session switch
  // "@", saved command "$") — mirrors how those providers gate on their own
  // prefix/emptiness rather than overlapping with each other.
  isPaletteBareQuery(query) {
    const value = String(query || "").trim();
    if (!value) return false;
    if (this.isPaletteDirectoryQuery(value)) return false;
    if (value.startsWith("@") || value.startsWith("$")) return false;
    return true;
  }

  async resolvePaletteDirectory(path) {
    const targetPath = String(path || "").trim();
    if (!targetPath) return null;

    let status = 0;
    let payload = null;
    try {
      const res = await fetch(
        `/api/browse?path=${encodeURIComponent(targetPath)}&files=true`,
      );
      status = res.status;
      payload = await res.json().catch(() => ({}));
      if (!res.ok || payload.error) {
        throw new Error(payload.error || "Cannot open directory");
      }

      return this.normalizeWorkspaceCwd(payload.path || targetPath);
    } catch (err) {
      const message =
        err instanceof Error ? err.message : "Cannot open directory";
      this.showRefusalNotice({
        key: "palette-directory",
        title: "Couldn't open that folder",
        status,
        payload,
        message,
      });
      return null;
    }
  }

  async goToDirectoryFromPalette(path) {
    const resolvedPath = await this.resolvePaletteDirectory(path);
    if (!resolvedPath) return false;
    return this.switchOrCreateWorkspaceForCwd(resolvedPath);
  }

  async revealCurrentCwdInFilesFromPalette(cwd) {
    const targetCwd = this.normalizeWorkspaceCwd(cwd);
    if (!targetCwd) return false;

    const { workspaceId } = this.getActiveWorkspaceContext();
    if (!workspaceId || !this.fileExplorer) return false;

    this.setDirectoryValue(targetCwd, { force: true });

    if (
      window.gitManager &&
      !window.gitManager.panel?.classList.contains("hidden")
    ) {
      window.gitManager.hide();
    }

    const targetPath = this.fileExplorer.openForWorkspace(
      workspaceId,
      targetCwd,
    );
    this.rightSurface = "files";

    if (targetPath) {
      await this.fileExplorer.loadDir(targetPath, workspaceId);
    }

    this.syncSurfaceButtonState();
    return true;
  }

  async focusGitBranchCheckoutFromPalette(cwd) {
    const targetCwd = this.normalizeWorkspaceCwd(cwd);
    if (!targetCwd) return false;

    const gitContext = await this.ensureCommandPaletteGitContext(targetCwd);

    requestAnimationFrame(async () => {
      if (!this.commandPalette) return;
      this.closeToolsSheet();
      this.commandPalette.open({
        ...this.getCommandPaletteContext(),
        cwd: targetCwd,
        gitBranches: gitContext.gitBranches || [],
        currentGitBranch: gitContext.currentGitBranch || "",
        isGitRepo: Boolean(gitContext.isGitRepo),
      });
      this.commandPalette?.setQuery("branch");
      this.syncSurfaceButtonState();
    });

    return true;
  }

  registerCommandPaletteActions() {
    if (!this.commandPaletteRegistry) return;
    const NavigationSurface = window.NavigationSurface || {};
    const createNewFolderAction =
      NavigationSurface.createNewFolderAction || (() => null);
    const createOpenGitBranchesAction =
      NavigationSurface.createOpenGitBranchesAction || (() => null);
    const buildGitBranchActions =
      NavigationSurface.buildGitBranchActions || (() => []);

    const actions = [
      {
        id: "new-terminal",
        title: "New Terminal",
        group: "Actions",
        icon: "square-terminal",
        keybinding: "Ctrl+N",
        keywords: ["workspace", "shell", "tab"],
        priority: 50,
        run: () => this.createTerminal(),
      },
      {
        id: "agents",
        title: "Agents Panel",
        group: "Views",
        icon: "bot",
        keywords: ["agents", "overview", "sessions", "projects", "needs you"],
        priority: 46,
        run: () => this.toggleAgentsPanel(),
      },
      {
        id: "next-agent",
        title: "Next Agent",
        group: "Actions",
        icon: "skip-forward",
        keywords: ["agent", "needs you", "attention", "done", "next"],
        priority: 47,
        run: () => this.goToNextAgent(),
      },
      {
        id: "split-workspace",
        title: "Split Workspace",
        group: "Actions",
        icon: "columns-2",
        keybinding: "Ctrl+Shift+D",
        keywords: ["split", "pane", "terminal"],
        priority: 45,
        run: () => this.splitWorkspace(),
      },
      {
        id: "detach-terminal-pane",
        title: "Move Pane to New Tab",
        group: "Actions",
        icon: "square-arrow-out-up-right",
        keywords: ["detach", "unmerge", "ungroup", "pane", "tab"],
        priority: 45,
        run: () => this.detachTerminalToWorkspace(),
      },
      {
        id: "new-task-workspace",
        title: "New Task Workspace",
        group: "Actions",
        icon: "bot",
        keywords: ["agent", "worker", "judge", "task"],
        priority: 44,
        run: () => this.openTaskPanel({ focusTitle: true }),
      },
      {
        id: "open-tasks",
        title: "Open Tasks",
        group: "Actions",
        icon: "list-todo",
        keywords: ["agent", "runner", "worker", "judge"],
        priority: 43,
        run: () => this.openTaskPanel(),
      },
      {
        id: "open-git",
        title: "Open Git",
        group: "Actions",
        icon: "git-branch",
        keywords: ["repo", "branch", "diff"],
        priority: 40,
        run: () => this.openGitPanel(),
      },
      {
        id: "open-file-manager",
        title: "Open File Manager",
        group: "Actions",
        icon: "folder-open",
        keywords: ["files", "explorer", "browse"],
        priority: 40,
        run: () => this.openFileExplorer(),
      },
      {
        id: "compose-message",
        title: "Compose message…",
        group: "Actions",
        icon: "message-square-text",
        keywords: ["compose", "write", "message", "prompt", "send", "dictate"],
        priority: 35,
        run: () => this.openComposeSheet(),
      },
      {
        id: "open-clipboard",
        title: "Open Clipboard",
        group: "Actions",
        icon: "clipboard",
        keywords: ["paste", "copy", "history"],
        priority: 30,
        run: () => this.clipboardManager.togglePanel(),
      },
      {
        id: "select-text",
        title: "Select text…",
        group: "Actions",
        icon: "text-cursor-input",
        keywords: ["select", "copy", "text", "snapshot", "phone"],
        priority: 30,
        run: () => this.openSelectTextSheet(),
      },
      {
        id: "open-settings",
        title: "Open Settings",
        group: "Actions",
        icon: "settings",
        keywords: ["settings", "preferences", "config", "options"],
        priority: 35,
        run: () => this.openSettings(),
      },
      {
        id: "search-terminal",
        title: "Search in Terminal",
        group: "Views",
        icon: "search",
        keywords: ["find", "search", "terminal"],
        run: () => this.openTerminalSearch(),
      },
      {
        id: "toggle-line-wrap",
        title: "Toggle Line Wrap",
        group: "Views",
        icon: "wrap-text",
        keywords: ["wrap", "lines", "overflow"],
        run: () => this.toggleWrapLines(),
      },
      {
        id: "toggle-sessions-dock",
        title: "Dock Sessions to Bottom",
        group: "Views",
        icon: "panel-bottom",
        keywords: ["dock", "panel", "bottom", "sessions", "terminal"],
        run: () => this.toggleSessionsDock(),
      },
      {
        id: "toggle-fullscreen",
        title: "Toggle Fullscreen",
        group: "Views",
        icon: "maximize",
        keybinding: "F11",
        keywords: ["fullscreen", "focus", "zen"],
        run: () => this.toggleFullscreen(),
      },
      {
        id: "font-increase",
        title: "Increase Font Size",
        group: "Views",
        icon: "zoom-in",
        keybinding: "Ctrl+=",
        keywords: ["zoom", "font", "larger"],
        run: () => this.changeFontSize(1),
      },
      {
        id: "font-decrease",
        title: "Decrease Font Size",
        group: "Views",
        icon: "zoom-out",
        keybinding: "Ctrl+-",
        keywords: ["zoom", "font", "smaller"],
        run: () => this.changeFontSize(-1),
      },
      {
        id: "open-help",
        title: "Open Help",
        group: "Views",
        icon: "circle-help",
        keywords: ["shortcuts", "docs", "help"],
        run: () => this.openHelp(),
      },
      {
        id: "toggle-ide-mode",
        title: "Toggle IDE Mode",
        group: "Views",
        icon: "layout-panel-left",
        keywords: ["ide", "editor", "mode", "workspace"],
        run: () => this.toggleIdeMode(),
      },
    ];

    // Hints come from the shortcut registry (the Help modal's source), so a
    // palette row never advertises a key the app does not handle.
    const hintedActions =
      window.KeyboardShortcuts?.withShortcutHints?.(actions) || actions;
    // Each row also says in one line what it does (web/feature-guide.js).
    const describe = (list) =>
      window.FeatureGuide?.withPaletteDescriptions?.(list) || list;
    describe(hintedActions).forEach((action) =>
      this.commandPaletteRegistry.register(action),
    );

    // Only where the host monitor answers this person.
    this.commandPaletteRegistry.registerProvider(() =>
      this.monitorAvailable
        ? describe([
            {
              id: "open-monitor",
              title: "Open Monitor",
              group: "Actions",
              icon: "activity",
              keywords: ["gpu", "cpu", "memory", "temperature", "power", "load", "charts", "history"],
              priority: 35,
              run: () => this.openMonitorPanel(),
            },
          ])
        : [],
    );

    // Company sign-in only: Sign out, saying who is signed in.
    this.commandPaletteRegistry.registerProvider(() =>
      this.companySignIn
        ? describe([
            {
              id: "sign-out",
              title: "Sign Out",
              group: "Actions",
              icon: "log-out",
              keywords: ["sign out", "log out", "logout", "account"],
              meta: this.signedInAs ? [`Signed in as ${this.signedInAs}`] : null,
              run: () => void this.signOut(),
            },
          ])
        : [],
    );

    this.commandPaletteRegistry.registerProvider(() => {
      const query = this.getCommandPaletteQuery();
      if (!this.isPaletteDirectoryQuery(query)) {
        return [];
      }

      return [
        {
          id: `go-to-directory:${query}`,
          title: "Go to Directory...",
          group: "Actions",
          icon: "folder-input",
          keywords: [query, "directory", "cwd", "jump", "open path"],
          meta: [query],
          priority: 48,
          run: () => this.goToDirectoryFromPalette(query),
        },
      ];
    });

    // Quick-open (Ctrl+P default experience) — bare queries fuzzy-match file
    // paths from the per-cwd cached tree (prefetched in
    // buildCommandPaletteContext / ensureCommandPaletteTreeContext). The
    // query is carried as a keyword (same trick as go-to-directory/"@"/"$")
    // so results survive the registry's own title/keyword scoring; ordering
    // comes from this provider via descending priority.
    this.commandPaletteRegistry.registerProvider((context = {}) => {
      const query = this.getCommandPaletteQuery();
      const files = Array.isArray(context.quickOpenFiles)
        ? context.quickOpenFiles
        : [];

      // Empty query: the few most recently opened files of this project.
      if (!query) {
        const byPath = new Map(files.map((file) => [file.path, file]));
        return (this.paletteMru?.list("files") || [])
          .map((path) => byPath.get(path))
          .filter(Boolean)
          .slice(0, 5)
          .map((file, index) =>
            this.buildPaletteFileAction(file, {
              id: `recent-file:${file.path}`,
              keywords: [],
              priority: 30 - index,
              detailPrefix: "recent",
            }),
          );
      }
      if (!this.isPaletteBareQuery(query)) return [];

      // Per-user isolation (slice I12): no file list in this mode. One row
      // says so; choosing it shows the reason and what to use instead.
      if (context.quickOpenUnavailable) {
        const sentence = context.quickOpenUnavailable;
        return [
          {
            id: "quick-open-unavailable",
            title: "Quick open is not available here",
            group: "Files",
            icon: "info",
            keywords: [query],
            description:
              window.FeatureGuide?.describePaletteAction?.(
                "quick-open-unavailable",
              ) || "",
            priority: 50,
            run: () =>
              this.notify({
                key: "quick-open-unavailable",
                kind: "info",
                title: "Quick open is not available here",
                body: sentence,
              }),
          },
        ];
      }

      // One MRU snapshot per query: rankOf per candidate re-read and
      // re-parsed localStorage for every one of up to 5000 files.
      const fileRank = this.paletteMru?.rankLookup?.("files");
      const matches = window.PaletteProviders.filterQuickOpenFiles(
        query,
        files,
        50,
        { mruRank: fileRank ? (file) => fileRank(file.path) : undefined },
      );

      return matches.map((file, index) =>
        this.buildPaletteFileAction(file, {
          id: `quick-open:${file.path}`,
          keywords: [query],
          priority: 50 - index,
        }),
      );
    });

    this.commandPaletteRegistry.registerProvider((context = {}) => {
      const contextualActions = [];
      const newFolderAction = createNewFolderAction(context, {
        createFolder: (cwd) => this.createFolderFromPalette(cwd),
      });

      if (newFolderAction) {
        contextualActions.push({ icon: "folder-plus", ...newFolderAction });
      }

      if (context.canCreateLinkedView) {
        contextualActions.push({
          id: "open-linked-view",
          title: "Open Linked View",
          group: "Contextual",
          icon: "link",
          keywords: ["tmux", "linked", "shared"],
          run: () => this.createLinkedView(),
        });
      }

      if (context.hasExtraKeys) {
        contextualActions.push({
          id: "toggle-extra-keys",
          title: "Toggle Extra Keys",
          group: "Contextual",
          icon: "keyboard",
          keywords: ["keyboard", "modifiers", "mobile"],
          meta: context.extraKeysVisible ? ["Visible"] : ["Hidden"],
          run: () => this.extraKeys?.toggle(),
        });
      }

      if (context.cwd) {
        contextualActions.push({
          id: `reveal-cwd:${context.cwd}`,
          title: "Reveal Current CWD in Files",
          group: "Contextual",
          icon: "folder-search",
          keywords: ["files", "explorer", "cwd", "reveal", context.cwd],
          meta: [window.PaletteProviders.truncatePathMiddle(context.cwd, 56)],
          priority: 38,
          run: () => this.revealCurrentCwdInFilesFromPalette(context.cwd),
        });
      }

      if (context.isGitRepo && context.cwd) {
        contextualActions.push({
          id: `checkout-git-branch:${context.cwd}`,
          title: "Checkout Git Branch",
          group: "Contextual",
          icon: "git-branch",
          keywords: ["checkout", "branch", "git", context.cwd],
          meta: context.currentGitBranch
            ? [`Current: ${context.currentGitBranch}`]
            : null,
          priority: 37,
          run: () => this.focusGitBranchCheckoutFromPalette(context.cwd),
        });
      }

      const openGitBranchesAction = createOpenGitBranchesAction(context, {
        openGitBranches: (cwd) => this.openGitBranchesFromPalette(cwd),
      });
      if (openGitBranchesAction) {
        contextualActions.push({ icon: "git-branch", ...openGitBranchesAction });
      }

      contextualActions.push(
        ...buildGitBranchActions(context, {
          switchBranch: (cwd, branch) =>
            this.switchGitBranchFromPalette(cwd, branch),
        }).map((action) => ({ icon: "git-branch", ...action })),
      );

      if (context.paneCount > 1) {
        contextualActions.push(
          {
            id: "focus-next-pane",
            title: "Focus Next Pane",
            group: "Contextual",
            icon: "arrow-down",
            keybinding: "Alt+Shift+↓",
            keywords: ["pane", "terminal", "next", "down"],
            run: () => this.switchToAdjacentPane(1),
          },
          {
            id: "focus-previous-pane",
            title: "Focus Previous Pane",
            group: "Contextual",
            icon: "arrow-up",
            keybinding: "Alt+Shift+↑",
            keywords: ["pane", "terminal", "previous", "up"],
            run: () => this.switchToAdjacentPane(-1),
          },
        );
      }

      // IDE-gated editor-tab commands: only meaningful with the IDE editor
      // area live and at least one open tab.
      if (context.isIdeMode && context.hasEditorTabs) {
        contextualActions.push({
          id: "close-editor-tab",
          title: "Close Editor Tab",
          group: "Contextual",
          icon: "x",
          keywords: ["editor", "tab", "close"],
          run: () => this.closeActiveEditorTabFromPalette(),
        });
        contextualActions.push({
          id: "next-editor-tab",
          title: "Next Editor Tab",
          group: "Contextual",
          icon: "chevron-right",
          keywords: ["editor", "tab", "next"],
          run: () => this.stepActiveEditorTab(1),
        });
        contextualActions.push({
          id: "previous-editor-tab",
          title: "Previous Editor Tab",
          group: "Contextual",
          icon: "chevron-left",
          keywords: ["editor", "tab", "previous", "prev"],
          run: () => this.stepActiveEditorTab(-1),
        });
      }

      if (this.canOpenTaskBoardTab()) {
        contextualActions.push({
          id: "open-task-board-tab",
          title: "Open Task Board",
          group: "Contextual",
          icon: "square-kanban",
          keywords: ["tasks", "board", "kanban", "agent"],
          run: () => this.openTaskBoardTab(),
        });
      }

      return describe(contextualActions);
    });

    this.commandPaletteRegistry.registerProvider(() => {
      const truncate = window.PaletteProviders.truncatePathMiddle;
      return this.loadRecentWorkspaceEntries()
        .map((entry) => {
          const cwd = this.normalizeWorkspaceCwd(entry.cwd);
          if (!cwd) return null;
          // An open workspace in this cwd already has its own row below;
          // listing it again as "recent" would only duplicate it.
          if (this.findWorkspaceIdByCwd(cwd)) return null;

          return {
            id: `recent-workspace:${cwd}`,
            title: entry.label || this.formatCwdLabel(cwd),
            group: "Workspaces",
            icon: "history",
            keywords: [
              entry.label,
              cwd,
              `recent ${entry.label}`,
              "recent workspace",
            ],
            meta: ["Recent workspace", truncate(cwd, 56)],
            priority: 42,
            run: () => this.switchOrCreateWorkspaceForCwd(cwd),
          };
        })
        .filter(Boolean);
    });

    this.commandPaletteRegistry.registerProvider(() => {
      return Array.from(this.tabs.querySelectorAll(".tab"))
        .map((tab) => {
          const workspaceId = tab.dataset.workspaceId;
          if (!workspaceId) return null;

          const snapshot = this.getWorkspaceSnapshot(workspaceId);
          const targetId = this.resolveWorkspaceTerminalId(workspaceId);
          if (!targetId) return null;

          const rawTabText = tab.textContent?.trim() || "";
          const condensedTabText = rawTabText.replace(/\s+/g, "");
          const index = tab.dataset.index || "";
          // The tab's own name (an agent's session title, else the folder);
          // the folder stays a keyword and in the detail line.
          const label = snapshot.tabLabel || snapshot.label || "Workspace";
          const metadata = [];

          if (workspaceId === this.terminals.get(this.activeId)?.workspaceId) {
            metadata.push("Active");
          }
          if (snapshot.cwd) {
            metadata.push(
              window.PaletteProviders.truncatePathMiddle(snapshot.cwd, 56),
            );
          }
          if (snapshot.count > 1) {
            metadata.push(`${snapshot.count} terminals`);
          }
          snapshot.descriptors.forEach((descriptor) => {
            metadata.push(descriptor.label);
          });

          return {
            id: `workspace:${workspaceId}`,
            title: label,
            group: "Workspaces",
            icon: "square-terminal",
            keywords: [
              workspaceId,
              index,
              label,
              `${index} ${label}`,
              `${index}${label}`,
              rawTabText,
              condensedTabText,
              snapshot.cwd,
              this.formatCwdLabel(snapshot.cwd),
            ],
            meta: metadata,
            run: () => this.switchTo(targetId),
          };
        })
        .filter(Boolean);
    });

    // "@" mode — fuzzy session switch over the server catalog. Each action
    // carries the raw query as a keyword so it survives registry scoring
    // (same trick as the go-to-directory provider); ordering comes from the
    // provider via descending priority.
    this.commandPaletteRegistry.registerProvider(() => {
      const query = this.getCommandPaletteQuery();
      const text = window.PaletteProviders.parsePrefixQuery(query, "@");
      if (text === null) return [];

      const entries = window.PaletteProviders.filterSessions({
        sessions: this._sessionCatalog || [],
        text,
        isLocallyOpen: (id) => this.terminals.has(id),
        planAction: (session, options) =>
          window.SessionActions.planSessionRowAction(session, options),
      });

      return entries.map((entry, index) => {
        const described = window.PaletteProviders.describePaletteSession(
          entry.session,
          entry.plan,
        );
        return {
          id: `palette-session:${entry.session.id}`,
          title: described.title,
          group: "Sessions",
          icon: entry.session.agentName ? "bot" : "square-terminal",
          keywords: [query],
          meta: [described.hint, described.detail],
          priority: 100 - index,
          run: () => void this.handleSessionRowActivate(entry.session.id),
        };
      });
    });

    // "$" mode — the person's saved commands (kept in their settings on the
    // server), typed into the active terminal only when they pick one here.
    this.savedCommandsStore = window.PaletteProviders.createSavedCommandsStore(
      this.personListStorage,
    );
    this.commandPaletteRegistry.registerProvider(() => {
      const query = this.getCommandPaletteQuery();
      const text = window.PaletteProviders.parsePrefixQuery(query, "$");
      if (text === null) return [];

      const commands = window.PaletteProviders.filterSavedCommands(
        this.savedCommandsStore.list(),
        text,
      );

      const actions = commands.map((entry, index) => ({
        id: `palette-command:${entry.name}`,
        title: entry.name,
        group: "Commands",
        icon: "terminal",
        keywords: [query],
        meta: [entry.command],
        priority: 100 - index,
        run: () => this.runSavedCommand(entry.command),
      }));

      actions.push({
        id: "palette-command-save",
        title: "Save command…",
        group: "Commands",
        icon: "bookmark",
        keywords: [query],
        meta: ["new $ shortcut"],
        priority: 1,
        run: () => this.promptSaveCommand(text),
      });
      if (commands.length > 0) {
        actions.push({
          id: "palette-command-remove",
          title: "Remove command…",
          group: "Commands",
          icon: "trash-2",
          keywords: [query],
          meta: ["delete a $ shortcut"],
          priority: 0,
          run: () => this.promptRemoveCommand(),
        });
      }
      return actions;
    });
  }

  runSavedCommand(command) {
    const active = this.getActiveTerminal();
    if (!active?.ws) return;
    // Queued send: a saved command run while the socket reconnects is held
    // (bounded 8 KB / 15 s) and flushed in order, not silently dropped.
    active.ws.sendInput(`${command}\r`);
    active.terminal?.focus();
  }

  // Saved commands can change only while this page knows whose settings it
  // holds (web/person-lists.js listsWritable). Otherwise one plain notice.
  savedCommandsWritable() {
    const writable = window.PersonLists?.listsWritable;
    if (typeof writable !== "function" || writable(this.settingsStore)) return true;
    this.notify({
      key: "saved-commands-unavailable",
      kind: "info",
      title: "Saved commands are not available yet",
      body: "Saved commands are not available until this page has reached the server. Reload the page.",
    });
    return false;
  }

  promptSaveCommand(prefillName = "") {
    if (!this.savedCommandsWritable()) return;
    const name = window.prompt("Command name (palette: $name)", prefillName);
    if (!name?.trim()) return;
    const existing = this.savedCommandsStore
      .list()
      .find((entry) => entry.name === name.trim());
    const command = window.prompt(
      `Shell command for "${name.trim()}"`,
      existing?.command || "",
    );
    if (!command?.trim()) return;
    if (!this.savedCommandsStore.save(name, command)) {
      const limits = window.PaletteProviders.SAVED_COMMANDS_LIMITS;
      this.notify({
        key: "saved-command-refused",
        kind: "error",
        title: "Command not saved",
        body: limits
          ? `A name can be up to ${limits.nameLength} characters, a command up to ${limits.commandLength}, and you can keep up to ${limits.count} commands.`
          : "The name, the command or the list is too long.",
      });
    }
  }

  promptRemoveCommand() {
    if (!this.savedCommandsWritable()) return;
    const names = this.savedCommandsStore
      .list()
      .map((entry) => entry.name)
      .join(", ");
    const name = window.prompt(`Remove which command? (${names})`);
    if (!name?.trim()) return;
    this.savedCommandsStore.remove(name.trim());
  }

  getCommandPaletteContext() {
    const activeTerminal = this.getActiveTerminal();
    const cwd = activeTerminal?.cwd || this.getCurrentDirectoryValue() || "";
    const gitContext = this.commandPaletteGitCache.get(cwd) || {
      isGitRepo: false,
      gitBranches: [],
      currentGitBranch: "",
    };
    const treeContext = this.commandPaletteTreeCache.get(cwd) || {
      files: [],
      truncated: false,
    };
    const isIdeMode = this.isIdeModeActive();

    return {
      activeId: this.activeId,
      cwd,
      canCreateLinkedView: this.canCreateLinkedView(activeTerminal),
      hasExtraKeys: Boolean(this.extraKeys),
      extraKeysVisible: Boolean(this.extraKeys?.visible),
      gitBranches: gitContext.gitBranches || [],
      currentGitBranch: gitContext.currentGitBranch || "",
      isGitRepo: Boolean(gitContext.isGitRepo),
      wrapLines: this.wrapLines,
      quickOpenFiles: treeContext.files || [],
      quickOpenTruncated: Boolean(treeContext.truncated),
      quickOpenUnavailable: this.unavailableSentence("files_tree"),
      isIdeMode,
      hasEditorTabs: Boolean(isIdeMode && this.editorTabs?.model?.hasTabs()),
      paneCount: this.getActiveWorkspacePaneIds().length,
    };
  }

  isCommandPaletteOpen() {
    return Boolean(
      this.commandPalette &&
      !document.getElementById("command-palette")?.classList.contains("hidden"),
    );
  }

  refreshCommandPalette() {
    if (!this.commandPalette || !this.isCommandPaletteOpen()) return;
    this.commandPalette.context = this.getCommandPaletteContext();
    this.commandPalette.refreshResults();
  }

  async ensureCommandPaletteGitContext(cwd) {
    const nextCwd = String(cwd || "").trim();
    // The person's account is turned off: nothing is asked, and no branch from
    // before is offered.
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.commandPaletteGitCache.clear();
      return { isGitRepo: false, gitBranches: [], currentGitBranch: "" };
    }
    // A good answer, or "not a repository", is kept for a short time only,
    // so new branches appear; a failed one is never kept, so the next open
    // asks again.
    if (
      !nextCwd ||
      window.CommandPaletteController?.isGitContextFresh?.(
        this.commandPaletteGitCache.get(nextCwd),
        Date.now(),
      )
    ) {
      return (
        this.commandPaletteGitCache.get(nextCwd) || {
          isGitRepo: false,
          gitBranches: [],
          currentGitBranch: "",
        }
      );
    }

    try {
      const res = await fetch(
        `/api/git/branches?cwd=${encodeURIComponent(nextCwd)}`,
      );
      const data = await res.json().catch(() => ({}));
      const notGitRepo = res.ok && data?.reason === "not_a_repository";
      const payload =
        res.ok && !data.error
          ? {
              isGitRepo: true,
              gitBranches: Array.isArray(data.branches) ? data.branches : [],
              currentGitBranch: String(data.current || ""),
              fetchedAt: Date.now(),
            }
          : {
              isGitRepo: false,
              gitBranches: [],
              currentGitBranch: "",
              ...(notGitRepo ? { notGitRepo: true, fetchedAt: Date.now() } : {}),
            };

      if (payload.isGitRepo || payload.notGitRepo) {
        this.commandPaletteGitCache.set(nextCwd, payload);
      } else this.commandPaletteGitCache.delete(nextCwd);
      return payload;
    } catch {
      const payload = {
        isGitRepo: false,
        gitBranches: [],
        currentGitBranch: "",
      };
      this.commandPaletteGitCache.delete(nextCwd);
      return payload;
    }
  }

  // Quick-open file tree: fetch on palette open, cache per-cwd with a 30s TTL
  // (the palette provider below is SYNC, same constraint as the git cache —
  // see ensureCommandPaletteGitContext). Keying by cwd means a workspace
  // switch is a natural cache miss (no separate invalidation hook needed);
  // the TTL re-fetches a still-cached cwd's tree if it has gone stale.
  async ensureCommandPaletteTreeContext(cwd) {
    const nextCwd = String(cwd || "").trim();
    const empty = { files: [], truncated: false, fetchedAt: 0 };
    if (!nextCwd) return empty;
    // As for the branches above.
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.commandPaletteTreeCache.clear();
      return empty;
    }

    const cached = this.commandPaletteTreeCache.get(nextCwd);
    if (cached && Date.now() - cached.fetchedAt < COMMAND_PALETTE_TREE_TTL_MS) {
      return cached;
    }
    // Per-user isolation (slice I12): the file list is not available in
    // this mode; the palette shows one row that explains, and nothing is
    // asked of the server.
    const treeUnavailable = this.unavailableSentence("files_tree");
    if (treeUnavailable) {
      return { ...empty, unavailable: treeUnavailable };
    }

    try {
      const res = await fetch(
        `/api/files/tree?cwd=${encodeURIComponent(nextCwd)}`,
      );
      const data = await res.json().catch(() => ({}));
      const payload = {
        files:
          res.ok && !data.error && Array.isArray(data.files) ? data.files : [],
        truncated: Boolean(data.truncated),
        fetchedAt: Date.now(),
      };
      this.commandPaletteTreeCache.set(nextCwd, payload);
      return payload;
    } catch {
      const payload = { files: [], truncated: false, fetchedAt: Date.now() };
      this.commandPaletteTreeCache.set(nextCwd, payload);
      return payload;
    }
  }

  async buildCommandPaletteContext() {
    const cwd =
      this.getActiveTerminal()?.cwd || this.getCurrentDirectoryValue() || "";
    await Promise.all([
      this.ensureCommandPaletteGitContext(cwd),
      this.ensureCommandPaletteTreeContext(cwd),
    ]);
    return this.getCommandPaletteContext();
  }

  async openCommandPalette() {
    if (!this.commandPalette) return;
    this.closeToolsSheet();
    // Fire-and-forget catalog refresh so the "@" sessions mode has fresh
    // entries by the time the user types; results re-render per keystroke.
    void this.refreshSessionsPanel();
    this.commandPalette.open(await this.buildCommandPaletteContext());
    this.syncSurfaceButtonState();
  }

  closeCommandPalette() {
    this.commandPalette?.close();
    this.syncSurfaceButtonState();
  }

  async toggleCommandPalette() {
    if (!this.commandPalette) return;
    if (this.isCommandPaletteOpen()) {
      this.closeCommandPalette();
      return;
    }
    await this.openCommandPalette();
  }

  async createFolderFromPalette(cwd) {
    const nextCwd = String(cwd || "").trim();
    if (!nextCwd) return;

    if (this.fileExplorer?.createFolder) {
      const { workspaceId } = this.getActiveWorkspaceContext();
      await this.fileExplorer.createFolder(nextCwd, null, workspaceId);
    }
  }

  async openGitBranchesFromPalette(cwd) {
    await this.openGitPanel();
    if (window.gitManager?.panel?.classList.contains("hidden")) return;
    const branchesEl = window.gitManager.panel.querySelector("#git-branches");
    if (branchesEl?.classList.contains("hidden")) {
      window.gitManager.toggleBranches();
    } else {
      await window.gitManager.loadBranches();
    }
  }

  async switchGitBranchFromPalette(cwd, branch) {
    // A palette that was open when the account was turned off has old rows.
    if (window.AccessDenied?.callerAccountOff?.()) return this.explainAccountOff();
    const nextCwd = String(cwd || "").trim();
    const nextBranch = String(branch || "").trim();
    if (!nextCwd || !nextBranch) return;

    try {
      const res = await fetch("/api/git/checkout", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cwd: nextCwd, branch: nextBranch }),
      });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok || payload.error) {
        this.showRefusalNotice({
          key: "git-checkout",
          title: "Couldn't switch branch",
          status: res.status,
          payload,
          message: formatGitCheckoutError(payload),
        });
        return;
      }

      const cached = this.commandPaletteGitCache.get(nextCwd);
      this.commandPaletteGitCache.set(nextCwd, {
        isGitRepo: true,
        gitBranches: cached?.gitBranches || [],
        currentGitBranch: nextBranch,
      });

      if (
        window.gitManager &&
        !window.gitManager.panel?.classList.contains("hidden") &&
        (window.gitManager.state.cwd || window.gitManager.currentCwd) ===
          nextCwd
      ) {
        await window.gitManager.refresh();
      }
    } catch (err) {
      this.showRefusalNotice({
        key: "git-checkout",
        title: "Couldn't switch branch",
        status: 0,
        retry: () => this.switchGitBranchFromPalette(cwd, branch),
      });
      console.error("Switch branch error:", err);
    }
  }

  getTerminalTextarea(terminalState) {
    return terminalState?.element?.querySelector(".xterm-helper-textarea");
  }

  getTerminalViewport(terminalState) {
    return terminalState?.element?.querySelector(".xterm-viewport");
  }

  scheduleTerminalMetricStabilization(id) {
    const rerender = () => {
      const t = this.terminals.get(id);
      if (!t?.fitAddon || !t?.terminal) return;

      try {
        this.fitTerminalState(t);
        t.terminal.refresh(0, Math.max(0, t.terminal.rows - 1));
        this.syncTerminalSize(id);
      } catch (err) {
        console.warn(`[terminal] metric stabilization failed for ${id}:`, err);
      }
    };

    requestAnimationFrame(rerender);
    setTimeout(() => requestAnimationFrame(rerender), 150);

    // The terminal font is a web font and createTerminal waits for it at most
    // FONT_METRIC_WAIT_MS: on a slow connection the terminal opens with a
    // fallback font and xterm measures that font's cells. xterm measures again
    // only when a font option changes, so a fit alone kept the wrong rows
    // until the next real resize. Once the font is in, measure again.
    const fonts = document.fonts;
    if (fonts?.check && fonts?.load) {
      const font = `${this.fontSize}px ${TERMINAL_FONT_FAMILY}`;
      if (!fonts.check(font)) {
        fonts
          .load(font)
          .catch(() => {})
          .then(() =>
            requestAnimationFrame(() => {
              const t = this.terminals.get(id);
              if (!t?.terminal) return;
              this.remeasureTerminalFont(t);
              rerender();
            }),
          );
      }
    }
    // Faces that arrive later still (bold, italic): fit and repaint once
    // every font the page asked for is in, as before.
    if (fonts?.ready) {
      fonts.ready.then(() => requestAnimationFrame(rerender)).catch(() => {});
    }
  }

  // xterm ignores a font option set to the value it already has: step
  // through another family and back, so it measures its cells again.
  remeasureTerminalFont(terminalState) {
    const options = terminalState?.terminal?.options;
    if (!options) return;
    const family = options.fontFamily;
    options.fontFamily = "monospace";
    options.fontFamily = family;
  }

  focusTerminal(
    id,
    { syncSize = false, scrollToPrompt = false, ensureVisible = true } = {},
  ) {
    const terminalState = this.terminals.get(id);
    if (!terminalState?.terminal) return;

    if (ensureVisible) {
      this.tileManager.ensureTileVisible(id);
    }

    terminalState.terminal.focus();

    // later: a moment after the call. By then the Monitor may have opened from
    // the page's address and taken the keyboard; it keeps it.
    const syncPromptVisibility = (later = false) => {
      const textarea = this.getTerminalTextarea(terminalState);
      if (!(later && this.monitorHasKeyboard())) {
        textarea?.focus?.({ preventScroll: true });
      }

      if (scrollToPrompt) {
        terminalState.terminal.scrollToBottom();
        const viewport = this.getTerminalViewport(terminalState);
        if (viewport) {
          viewport.scrollTop = viewport.scrollHeight;
        }
      }
    };

    syncPromptVisibility();
    requestAnimationFrame(() => {
      syncPromptVisibility(true);
    });

    if (scrollToPrompt) {
      setTimeout(() => syncPromptVisibility(true), 32);
    }

    if (syncSize) {
      this.fitTerminalState(terminalState);
      this.syncTerminalSize(id);
    }
  }

  // /ws/terminals/:id socket URL. Touch-layout pages add `scroll=1` so the
  // server sends them scroll-position frames for the touch scroll indicator.
  // Desktop pages never do (a page without the handler would print the
  // frames as terminal text). Every page that knows `agents_changed` adds
  // `agents=1` (same opt-in mechanism, design 1.8).
  terminalSocketUrl(id) {
    const protocol = location.protocol === "https:" ? "wss:" : "ws:";
    const scroll = this.isTouchLayout() ? "&scroll=1" : "";
    return `${protocol}//${location.host}/ws/terminals/${id}?clientId=${encodeURIComponent(this.clientInstanceId)}${scroll}&agents=1`;
  }

  bindTerminalActivation(id, element) {
    if (!element) return null;
    const activate = () => this.activateTerminal(id);
    element.addEventListener("pointerdown", activate);
    element.addEventListener("focusin", activate);
    return () => {
      element.removeEventListener("pointerdown", activate);
      element.removeEventListener("focusin", activate);
    };
  }

  formatCwdLabel(cwd) {
    if (!cwd) return "Terminal";
    const cleaned = cwd.replace(/\/+$/, "");
    if (!cleaned) return "/";
    const parts = cleaned.split("/");
    const last = parts[parts.length - 1];
    return last || "/";
  }

  normalizeConnectionStatus(status) {
    const normalized = String(status || "")
      .trim()
      .toLowerCase();
    if (normalized === "connected") return "connected";
    if (normalized === "connecting" || normalized === "reconnecting") {
      return normalized;
    }
    // Waiting for a session the server cannot open yet: still trying.
    if (normalized === "waiting") return "reconnecting";
    if (
      [
        "disconnected",
        "failed",
        "dead",
        "exited",
        "taken_over",
        "setup_required",
        "refused",
      ].includes(normalized)
    ) {
      return "disconnected";
    }
    return "disconnected";
  }

  getTerminalConnectionStatus(terminal) {
    if (!terminal) return "disconnected";
    if (
      terminal.awaitingReconnectReady ||
      terminal.ws?.awaitingReconnectReady
    ) {
      return "reconnecting";
    }

    if (terminal.connectionStatus) {
      return this.normalizeConnectionStatus(terminal.connectionStatus);
    }

    // readyState is an initialization fallback only. Once DeckTerm has an
    // application-level status, reconnect replay readiness owns the truth.
    if (terminal.ws?.readyState === WebSocket.OPEN) return "connected";
    if (terminal.ws?.readyState === WebSocket.CONNECTING) return "connecting";
    return "disconnected";
  }

  getConnectionStatusLabel(status) {
    const normalized = this.normalizeConnectionStatus(status);
    if (normalized === "connected") return "Connected";
    if (normalized === "connecting") return "Connecting";
    if (normalized === "reconnecting") return "Reconnecting";
    return "Disconnected";
  }

  getPaneActivityState(terminal) {
    const signals = {
      agentStatus: terminal?.agentStatus,
      agentState: terminal?.agentState,
    };
    const activity = TerminalColors.agentActivity?.(signals) ?? null;
    const rawAgentName = String(terminal?.agentName || "").trim();
    const agentName = rawAgentName
      ? rawAgentName.charAt(0).toUpperCase() + rawAgentName.slice(1)
      : "Agent";

    if (activity) {
      const word = TerminalColors.agentActivityWord(signals);
      return {
        key: activity,
        label: word.charAt(0).toUpperCase() + word.slice(1),
        accessibleLabel: `${agentName} ${word}`,
      };
    }
    if (terminal?.running || terminal?.busy) {
      return {
        key: "running",
        label: "Running",
        accessibleLabel: "Command running",
      };
    }
    return { key: "idle", label: "Idle", accessibleLabel: "Idle" };
  }

  getActiveTerminal() {
    if (!this.activeId) return null;
    return this.terminals.get(this.activeId) || null;
  }

  canCreateLinkedView(terminal = this.getActiveTerminal()) {
    return Boolean(
      terminal &&
      terminal.backendMode === "tmux" &&
      terminal.supportsLinkedView,
    );
  }

  updateLinkedViewButton() {
    const isAvailable = this.canCreateLinkedView();
    document
      .querySelectorAll('[data-action="linked-view"]')
      .forEach((button) => {
        button.hidden = !isAvailable;
        button.disabled = !isAvailable;
        button.setAttribute("aria-hidden", isAvailable ? "false" : "true");
      });
    this.refreshCommandPalette();
    this.scheduleDesktopToolbarDensitySync();
  }

  updateWorkspaceLabel(workspaceId, cwd) {
    if (!workspaceId) return;
    this.tabs.querySelectorAll(".tab").forEach((tab) => {
      if (tab.dataset.workspaceId === workspaceId) {
        this.renderWorkspaceTab(tab, cwd);
      }
    });
    this.scheduleDesktopToolbarDensitySync();
  }

  startTelemetryRefreshLoop() {
    this.queueTelemetryRefresh(0);
    // The session list refreshes on the server's change signal, after output
    // on a visible page (at most once per 5 s) and on a slow fallback poll
    // (15 s visible, 30 s hidden). Each poll costs tmux and git work on the
    // server for every live session. web/telemetry-refresh.js explains the
    // timing. Hidden tabs never stop: the signal still refreshes them, so
    // agent attention reaches the local notification fallback.
    this.telemetryScheduler.start();
    if (!this.telemetryVisibilityHandler) {
      this.telemetryVisibilityHandler = () =>
        this.telemetryScheduler.onVisibilityChange();
      document.addEventListener(
        "visibilitychange",
        this.telemetryVisibilityHandler,
      );
    }
  }

  // Created on first use: output can arrive before the refresh loop starts.
  get telemetryScheduler() {
    if (!this._telemetryScheduler) {
      this._telemetryScheduler =
        window.TelemetryRefresh.createTelemetryRefreshScheduler({
          refresh: () => this.queueTelemetryRefresh(0),
          isRefreshing: () => Boolean(this.telemetryRefreshPromise),
          lastRefreshAt: () => this.telemetryLastStartedAt || 0,
          isHidden: () => document.hidden,
          // Every terminal socket opts in to the change signal (agents=1).
          hasSignalChannel: () =>
            [...this.terminals.values()].some(
              (terminal) => terminal.ws?.ws?.readyState === WebSocket.OPEN,
            ),
        });
    }
    return this._telemetryScheduler;
  }

  // Terminal output: a visible page refreshes the session list soon (the
  // live folder after "cd"), at most once per 5 s; a hidden page never does.
  noteTerminalOutput() {
    this.telemetryScheduler.onOutput();
  }

  // Terminal input: a submitted line or an interrupt (Enter, Ctrl-C) is what
  // changes the session list (folder, running command, ports), so the output
  // that answers it refreshes the list as soon as it goes quiet.
  noteTerminalInput(data) {
    if (window.TelemetryRefresh.isSubmittingInput(data)) {
      this.telemetryScheduler.onSubmit();
    }
  }

  queueTelemetryRefresh(delay = 150) {
    if (this.telemetryRefreshTimer) clearTimeout(this.telemetryRefreshTimer);
    this.telemetryRefreshTimer = setTimeout(() => {
      this.telemetryRefreshTimer = null;
      void this.refreshTerminalTelemetry();
    }, delay);
  }

  async refreshTerminalTelemetry() {
    if (window.AccessDenied?.callerAccountOff?.()) return;
    if (this.telemetryRefreshPromise) return this.telemetryRefreshPromise;
    this.telemetryRefreshPromise = (async () => {
      try {
        // Lets a cwd learned while this poll is in flight (OSC 7) win over
        // the older server snapshot.
        const requestStartedAt = Date.now();
        this.telemetryLastStartedAt = requestStartedAt;
        // Operators (sessions outside DeckTerm) load next to the terminals.
        const operatorsPromise = this.fetchOperatorCatalog();
        const response = await fetch("/api/terminals");
        if (!response.ok) return;
        const serverTerminals = await response.json();
        // Live cwd adoption checks the allowed roots (cached after once).
        await this.ensureAllowedRoots();
        this._sessionCatalog = Array.isArray(serverTerminals)
          ? serverTerminals
          : [];
        this._operatorCatalog = await operatorsPromise;
        this.updateSessionsAvailableBadge(this._sessionCatalog);
        // Every row first, then one redraw of the tabs (not one per
        // terminal).
        window.TelemetryRefresh.applyTelemetryRows({
          terminals: this.terminals,
          rows: this._sessionCatalog,
          render: () => {
            this.pruneAttentionSeen(this._sessionCatalog);
            this.updateTabGroups();
            // A "Needs your input" toast goes once its session stops
            // waiting, whoever answered (look polish B).
            this.syncNeedsInputToasts();
          },
          applyRow: (terminal, id, next) => {
            // Before the runtime state, so the tab badge dot uses this poll's
            // screen status, not the previous one.
            terminal.agentStatus = next.agentStatus ?? null;
            // The server's state of this terminal has arrived (look slice
            // 15: until then its tab's state is being learnt, not changing).
            const moved = Boolean(terminal.telemetrySeen);
            terminal.telemetrySeen = true;
            // The "needs you" card (needs-you-card.js) and the question this
            // page already answered, kept only while the agent still waits.
            terminal.needsYou = next.needsYou ?? null;
            // The agent's session title names the tab (server-cleaned; only
            // while an agent runs).
            terminal.agentTitle = window.TaskSignals?.sessionAgentTitle?.(next) || null;
            terminal.needsYouAnswered =
              window.NeedsYouCard?.keepAnsweredFingerprint?.(
                terminal.needsYouAnswered,
                terminal.agentStatus,
              ) ?? null;
            this.applyTerminalRuntimeState(
              id,
              {
                running: Boolean(next.running ?? next.busy),
                lastExitCode:
                  typeof next.lastExitCode === "number"
                    ? next.lastExitCode
                    : null,
                agentName: next.agentName || null,
                agentState: next.agentState || null,
                agentTurnCompletedAt: next.agentTurnCompletedAt || null,
              },
              { render: false },
            );
            terminal.ports = normalizeWorkspacePorts(next.ports);
            // null: not looked at while the host pauses reading, so the tab
            // keeps the mark it has.
            if (next.isWorktree !== null) {
              terminal.isWorktree = Boolean(next.isWorktree);
            }
            terminal.backendMode = next.backendMode || null;
            terminal.supportsLinkedView = Boolean(next.supportsLinkedView);
            terminal.recentTools = Array.isArray(next.recentTools)
              ? next.recentTools
              : [];
            this.applyTerminalAttention(terminal, next, id);
            // Under tmux the server reads the pane's live cwd on every poll, so
            // it is authoritative (bash emits no OSC 7 and tmux would not
            // forward it). The raw backend only knows the spawn cwd, so there
            // it just fills a missing client cwd.
            const liveCwd = window.LiveCwd?.resolveServerLiveCwd?.({
              clientCwd: terminal.cwd,
              serverCwd: next.cwd,
              backendMode: next.backendMode || terminal.backendMode,
              clientCwdUpdatedAt: terminal.cwdUpdatedAt || 0,
              requestStartedAt,
            });
            if (liveCwd) this.applyLiveCwd(id, liveCwd, { moved });
          },
        });
        this.updateLinkedViewButton();
      } catch (err) {
        dbg("telemetry refresh failed", err);
      } finally {
        this.telemetryRefreshPromise = null;
        this.telemetryScheduler.refreshDone();
      }
    })();
    return this.telemetryRefreshPromise;
  }

  getWorkspaceTerminals(workspaceId) {
    if (!workspaceId) return [];
    const terminals = [];
    this.terminals.forEach((terminal, id) => {
      if (terminal.workspaceId === workspaceId) {
        terminals.push({ id, ...terminal });
      }
    });
    return terminals;
  }

  uniqueOrderedValues(values = []) {
    const result = [];
    const seen = new Set();
    values.forEach((value) => {
      const normalized = String(value || "").trim();
      if (!normalized || seen.has(normalized)) return;
      seen.add(normalized);
      result.push(normalized);
    });
    return result;
  }

  summarizeWorkspaceValues(values = [], maxVisible = 2) {
    const ordered = this.uniqueOrderedValues(values);
    if (ordered.length === 0) return "";
    const visible = ordered.slice(0, maxVisible);
    const hiddenCount = Math.max(0, ordered.length - visible.length);
    return hiddenCount > 0
      ? `${visible.join(" • ")} +${hiddenCount}`
      : visible.join(" • ");
  }

  getWorkspaceFolderLabels(terminals = [], fallbackCwd = "") {
    return this.uniqueOrderedValues(
      terminals.map((terminal) =>
        this.formatCwdLabel(terminal.cwd || fallbackCwd || "Terminal"),
      ),
    );
  }

  getWorkspaceFolderPaths(terminals = [], fallbackCwd = "") {
    return this.uniqueOrderedValues(
      terminals.map((terminal) => terminal.cwd || fallbackCwd || "Terminal"),
    );
  }

  getWorkspaceSourceIds(terminals = [], fallbackWorkspaceId = "") {
    return this.uniqueOrderedValues(
      terminals.map(
        (terminal) =>
          terminal.originalWorkspaceId ||
          terminal.workspaceId ||
          fallbackWorkspaceId,
      ),
    );
  }

  getWorkspaceStatusLabels(terminals = []) {
    return this.uniqueOrderedValues(
      terminals.flatMap((terminal) =>
        TerminalColors.getWorkspaceSignalDescriptors({
          running: terminal.running,
          busy: terminal.busy,
          agentName: terminal.agentName,
          agentState: terminal.agentState,
          ports: terminal.ports,
          isWorktree: terminal.isWorktree,
        }).map((descriptor) => descriptor.label),
      ),
    );
  }

  getWorkspaceSnapshot(workspaceId, preferredCwd = null) {
    const terminals = this.getWorkspaceTerminals(workspaceId);
    const activeTerminalId = this.resolveWorkspaceTerminalId(workspaceId);
    const activeTerminal = activeTerminalId
      ? this.terminals.get(activeTerminalId)
      : null;
    const fallbackTerminal = terminals[0] || null;
    const cwd =
      preferredCwd || activeTerminal?.cwd || fallbackTerminal?.cwd || "";
    const ports = normalizeWorkspacePorts(
      terminals.flatMap((terminal) => terminal.ports || []),
    );
    const running = terminals.some((terminal) =>
      Boolean(terminal.running ?? terminal.busy),
    );
    const agentTerminal = activeTerminal?.agentState
      ? activeTerminal
      : terminals.find((terminal) => terminal.agentState) || null;
    const agentName = agentTerminal?.agentName || null;
    const agentState = agentTerminal?.agentState || null;
    const agentStatus = agentTerminal?.agentStatus || null;
    const agentRunning = Boolean(
      agentTerminal?.running ?? agentTerminal?.busy,
    );
    const agentWorking = TerminalColors.isAgentWorking
      ? TerminalColors.isAgentWorking({ agentStatus, agentState })
      : ["thinking", "responding"].includes(String(agentState || ""));
    const recentTools = agentTerminal?.recentTools || [];
    const isWorktree = terminals.some((terminal) =>
      Boolean(terminal.isWorktree),
    );
    const workspaceAttention = this.getWorkspaceAttention(terminals);
    const progressTerminal = activeTerminal?.progress
      ? activeTerminal
      : terminals.find((terminal) => terminal.progress) || null;
    // Red is reserved for failures: the last command in some pane exited
    // non-zero (Ctrl+C's 130 is a user choice, not an error).
    const exitStatus =
      !running &&
      terminals.some(
        (terminal) =>
          typeof terminal.lastExitCode === "number" &&
          terminal.lastExitCode !== 0 &&
          terminal.lastExitCode !== 130,
      )
        ? "error"
        : "";
    const descriptors = TerminalColors.getWorkspaceSignalDescriptors({
      running,
      agentName,
      agentState,
      agentStatus,
      ports,
      isWorktree,
    });
    const primarySignalDescriptor = TerminalColors.getPrimaryWorkspaceSignal({
      running,
      agentName,
      agentState,
      agentStatus,
      ports,
      isWorktree,
      cwd,
    }).primarySignal;
    const folderLabels = this.getWorkspaceFolderLabels(terminals, cwd);
    const folderPaths = this.getWorkspaceFolderPaths(terminals, cwd);
    const singleLabel = this.workspaceTabLabel(terminals, activeTerminal, cwd);
    const sourceWorkspaceIds = this.getWorkspaceSourceIds(
      terminals,
      workspaceId,
    );
    const statusLabels = this.getWorkspaceStatusLabels(terminals);
    const isMergedWorkspace = sourceWorkspaceIds.length > 1;

    return {
      count: terminals.length,
      sourceWorkspaceIds,
      colors: terminals.map((terminal) =>
        TerminalColors.hashCwdToColor(terminal.cwd || cwd || "terminal"),
      ),
      cwd,
      label: this.formatCwdLabel(cwd),
      folderLabels,
      folderPaths,
      folderSummary: this.summarizeWorkspaceValues(folderLabels, 2),
      running,
      agentName,
      agentState,
      agentStatus,
      agentRunning,
      agentWorking,
      recentTools,
      ports,
      isWorktree,
      attentionKind: workspaceAttention.kind,
      attentionText: workspaceAttention.text,
      progress: progressTerminal?.progress || null,
      exitStatus,
      descriptors,
      statusLabels,
      statusSummary: this.summarizeWorkspaceValues(statusLabels, 2),
      tabLabel: isMergedWorkspace
        ? this.summarizeWorkspaceValues(folderLabels, 2)
        : singleLabel.label,
      tabLabelSource: isMergedWorkspace ? "folder" : singleLabel.source,
      tabMeta: isMergedWorkspace
        ? this.summarizeWorkspaceValues(statusLabels, 2)
        : "",
      isMergedWorkspace,
      showSignalBadge: !isMergedWorkspace,
      primarySignal: primarySignalDescriptor?.key?.startsWith("ports:")
        ? "ports"
        : primarySignalDescriptor?.key || "none",
      primarySignalLabel: primarySignalDescriptor?.label || "",
    };
  }

  // A tab's name (audit 2026-12-11, H3): the name a person gave, then the
  // session title of the agent in the pane in use (several agents in one
  // folder read apart), then the folder. `source` says which ("name",
  // "title", "folder"); the stylesheet caps a name or title on a phone.
  workspaceTabLabel(terminals = [], activeTerminal = null, cwd = "") {
    const terminal = activeTerminal || terminals[0] || null;
    const named = terminal
      ? window.TaskSignals?.describeSessionTitle?.(terminal)
      : null;
    if (named && named.source !== "folder") {
      return { label: named.title, source: named.source };
    }
    return { label: this.formatCwdLabel(cwd), source: "folder" };
  }

  // A session's name wherever the page names it to the person (notices, the
  // compose sheet, pane controls): TaskSignals.sessionDisplayTitle, the same
  // rule as the tab and the Agents row. System notifications, which can
  // show on a lock screen, keep the folder name instead (program text stays
  // out of them).
  sessionDisplayName(terminal) {
    return (
      window.TaskSignals?.sessionDisplayTitle?.(terminal) ||
      this.formatCwdLabel(terminal?.cwd || "") ||
      "Terminal"
    );
  }

  composeWorkspaceTooltip(snapshot) {
    const lines = [
      snapshot.isMergedWorkspace
        ? `Folders: ${snapshot.folderPaths.join(" • ") || "Terminal"}`
        : snapshot.cwd || "Terminal",
    ];
    // A tab named after its agent's title keeps its folder here, under the
    // whole title (the label may end in an ellipsis).
    if (snapshot.tabLabelSource === "title" && snapshot.tabLabel) {
      lines.unshift(snapshot.tabLabel);
    }
    lines.push(
      `Workspace: ${snapshot.count} terminal${snapshot.count === 1 ? "" : "s"}`,
    );
    if (snapshot.isMergedWorkspace) {
      lines.push(`Statuses: ${snapshot.statusLabels.join(" • ") || "none"}`);
    } else if (snapshot.descriptors.length > 0) {
      lines.push(
        `Signals: ${snapshot.descriptors.map((d) => d.label).join(" • ")}`,
      );
    } else {
      lines.push("Signals: none");
    }
    if (snapshot.attentionKind) {
      const kindLabel =
        ATTENTION_KIND_LABELS[snapshot.attentionKind] || "Attention";
      lines.push(
        snapshot.attentionText
          ? `${kindLabel}: ${snapshot.attentionText}`
          : kindLabel,
      );
    }
    if (snapshot.progress) {
      lines.push(
        snapshot.progress.percent !== null
          ? `Progress: ${snapshot.progress.percent}%`
          : "Progress: working…",
      );
    }
    let tooltip = lines.join("\n");
    const toolsTooltip = window.TerminalColors?.formatRecentToolsTooltip?.(
      snapshot.recentTools,
    );
    if (toolsTooltip) {
      tooltip += `\n\nRecent tools:\n${toolsTooltip}`;
    }
    return tooltip;
  }

  applyWorkspaceSignals(tab, snapshot) {
    const signalBadge = tab.querySelector(".tab-signal-badge");

    tab.dataset.primarySignal = snapshot.primarySignal;
    tab.dataset.running = snapshot.running ? "true" : "false";
    tab.dataset.busy = snapshot.running ? "true" : "false";
    tab.dataset.agentName = snapshot.agentName || "";
    tab.dataset.agentState = snapshot.agentState || "none";
    tab.dataset.agentWorking = snapshot.agentWorking ? "true" : "false";
    tab.dataset.ports = snapshot.ports.join(",");
    tab.dataset.isWorktree = snapshot.isWorktree ? "true" : "false";
    tab.dataset.exitStatus = snapshot.exitStatus || "";
    tab.dataset.attention = snapshot.attentionKind || "";

    // The tab's one state (look slice 10). The connection part is kept by
    // applyWorkspaceConnectionState, which applies the state again.
    const stateSignals = this.getWorkspaceTabSignals(tab);
    Object.assign(stateSignals, {
      agentName: snapshot.agentName,
      agentStatus: snapshot.agentStatus,
      agentState: snapshot.agentState,
      running: snapshot.agentRunning,
      attention: snapshot.attentionKind,
      exitStatus: snapshot.exitStatus,
      tooltip: this.composeWorkspaceTooltip(snapshot),
    });
    this.applyWorkspaceTabState(tab);

    const progressEl = tab.querySelector(".tab-progress");
    const progress = snapshot.progress;
    tab.dataset.progress = progress ? progress.state : "";
    if (progressEl) {
      progressEl.hidden = !progress;
      progressEl.style.setProperty(
        "--tab-progress",
        progress && progress.percent !== null ? `${progress.percent}%` : "0%",
      );
      progressEl.dataset.state = progress ? progress.state : "";
    }

    if (signalBadge) {
      signalBadge.textContent = snapshot.showSignalBadge
        ? snapshot.primarySignalLabel
        : "";
      signalBadge.dataset.signal = snapshot.primarySignal;
      signalBadge.hidden =
        !snapshot.showSignalBadge || !snapshot.primarySignalLabel;
      signalBadge.setAttribute(
        "aria-hidden",
        snapshot.showSignalBadge && snapshot.primarySignalLabel
          ? "false"
          : "true",
      );
    }
  }

  // render: false lets the session-list poll apply every row first and
  // redraw the tabs once at the end.
  applyTerminalRuntimeState(id, nextState = {}, { render = true } = {}) {
    const terminal = this.terminals.get(id);
    if (!terminal) return;

    const prevRunning = Boolean(terminal.running ?? terminal.busy);
    const prevAgentActive = ["thinking", "responding"].includes(
      String(terminal.agentState || "").toLowerCase(),
    );
    const nextRunning = Boolean(nextState.running);
    const nextExitCode =
      typeof nextState.lastExitCode === "number"
        ? nextState.lastExitCode
        : null;
    const nextAgentName =
      typeof nextState.agentName === "string" && nextState.agentName
        ? nextState.agentName
        : null;
    const nextAgentState =
      typeof nextState.agentState === "string" && nextState.agentState
        ? nextState.agentState
        : null;
    const nextAgentActive = ["thinking", "responding"].includes(
      String(nextAgentState || "").toLowerCase(),
    );
    const previousAgentTurnCompletedAt = Number(
      terminal.agentTurnCompletedAt || 0,
    );
    const nextAgentTurnCompletedAt = Object.prototype.hasOwnProperty.call(
      nextState,
      "agentTurnCompletedAt",
    )
      ? Number(nextState.agentTurnCompletedAt || 0)
      : previousAgentTurnCompletedAt;
    const completedAgentTurn =
      nextAgentTurnCompletedAt > 0 &&
      nextAgentTurnCompletedAt !== previousAgentTurnCompletedAt;

    // A new agent session: attention seen so far belongs to an earlier run
    // and must not drive its quick-reply chips.
    const quickReplies = window.QuickReplies;
    if (typeof quickReplies?.quickReplyAttentionBaseline === "function") {
      terminal.quickReplyAttentionBaseline =
        quickReplies.quickReplyAttentionBaseline({
          previousAgentName: terminal.agentName || null,
          nextAgentName,
          attention: terminal.attention || null,
          currentBaseline: terminal.quickReplyAttentionBaseline ?? null,
        });
    }

    terminal.running = nextRunning;
    terminal.busy = nextRunning;
    terminal.lastExitCode = nextExitCode;
    terminal.agentName = nextAgentName;
    terminal.agentState = nextAgentState;
    terminal.agentTurnCompletedAt = nextAgentTurnCompletedAt || null;

    if (
      completedAgentTurn ||
      ((prevRunning || prevAgentActive) && !nextRunning && !nextAgentActive)
    ) {
      this.maybeNotifyCommandFinished(terminal);
    }

    if (render) this.updateTabGroups();
  }

  maybeNotifyCommandFinished(terminal) {
    terminal.lastCompletionAlertAt = Date.now();
    this.playCompletionSound();
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    if (!document.hidden) return;

    const label = this.formatCwdLabel(terminal.cwd || "Terminal");
    const exitCode =
      typeof terminal.lastExitCode === "number" ? terminal.lastExitCode : 0;
    const body =
      exitCode === 0
        ? `${label}: command completed successfully`
        : `${label}: command exited with code ${exitCode}`;

    if (this.pushNotifications?.hasActiveSubscription?.()) return;
    if (this.pushNotifications?.showLocalFallback) {
      void this.pushNotifications.showLocalFallback("Command finished", {
        body,
        tag: `deckterm-local-${terminal.id}`,
      });
      return;
    }
    try {
      new Notification("Command finished", { body });
    } catch (err) {
      console.warn("Command completion notification failed:", err);
    }
  }

  // --- Agent attention (OSC 9/777/99 notifications, OSC 9;4 progress) -------
  // The server keeps each session's last agent notification as
  // `attention: {kind,title,body,at,seq}`; this browser remembers the last seq
  // it has shown per session (localStorage) so tabs and the app badge mark
  // only unseen events. Alerts reuse the completion sound/notification path.

  applyTerminalAttention(terminal, next, id = terminal?.id) {
    const signals = window.TaskSignals;
    // A stale cached task-signals.js (older than this app.js) lacks the
    // attention helpers: skip attention rather than break telemetry refresh.
    if (typeof signals?.newAttentionSince !== "function" || !terminal) return;
    const baseline = terminal.attentionSeqBaseline;
    const fresh = signals.newAttentionSince(baseline, next);
    terminal.attentionSeqBaseline = signals.attentionSeq(next);
    terminal.attention = next?.attention || null;
    terminal.progress = signals.normalizeProgress(next?.progress);
    terminal.lastActivityAt = Number(next?.lastActivityAt) || null;
    if (fresh) {
      this.maybeNotifyAttention(terminal, fresh);
      this.maybeToastAttention(id, terminal, fresh);
    }
  }

  // In-page toast for a fresh agent notification while the page is visible
  // (hidden tabs get the system notification above). Open jumps to it.
  maybeToastAttention(id, terminal, attention) {
    const signals = window.TaskSignals;
    if (
      !id ||
      typeof signals?.shouldToastAttention !== "function" ||
      typeof signals?.describeAttentionToast !== "function"
    ) {
      return;
    }
    const needsInput = attention?.kind === "needs-input";
    const show = signals.shouldToastAttention(attention, {
      pageVisible: document.visibilityState === "visible",
      isActiveVisible: id === this.getActiveVisibleTerminalId(),
      // The session in view whose "needs you" card shows gets no toast: the
      // card is the signal there (look polish B).
      cardShown: needsInput && this.isNeedsYouCardShownFor(id),
    });
    if (!show) return;
    const actions =
      id === this.activeId
        ? []
        : [
            {
              label: "Open",
              primary: true,
              run: () => {
                if (this.terminals.has(id)) this.switchTo(id);
              },
            },
          ];
    const toast = signals.describeAttentionToast(attention, {
      sessionId: id,
      label: this.sessionDisplayName(terminal),
    });
    this.notify({ ...toast, actions });
    // Remember a "Needs your input" toast, so it goes as soon as its session
    // stops waiting (syncNeedsInputToasts). Any other notice of the session
    // has just replaced it under the same key.
    this._needsInputToasts ||= new Map();
    if (needsInput) {
      this._needsInputToasts.set(id, {
        key: toast.key,
        waited: terminal?.agentStatus === "blocked",
      });
    } else {
      this._needsInputToasts.delete(id);
    }
  }

  // The session in view whose "needs you" card shows (on a phone or tablet,
  // where the card is drawn): the card is the signal there.
  isNeedsYouCardShownFor(id) {
    if (!id || id !== this.getActiveVisibleTerminalId()) return false;
    return Boolean(
      this.extraKeys?.needsYouCardShownFor?.(this.terminals.get(id)),
    );
  }

  // Look polish B: dismiss each "Needs your input" toast whose session no
  // longer waits for an answer (someone answered, on this device or
  // another), or whose session is in view with its card showing.
  // task-signals.js planNeedsInputToast decides; a toast that ran its time
  // or was closed by hand is forgotten.
  syncNeedsInputToasts() {
    const signals = window.TaskSignals;
    const shown = this._needsInputToasts;
    if (!shown?.size || typeof signals?.planNeedsInputToast !== "function") {
      return;
    }
    for (const [id, entry] of [...shown]) {
      if (!window.ToastService?.has?.(entry.key)) {
        shown.delete(id);
        continue;
      }
      const terminal = this.terminals.get(id);
      const plan = signals.planNeedsInputToast(entry, {
        agentStatus: terminal?.agentStatus ?? null,
        cardShown: this.isNeedsYouCardShownFor(id),
        present: Boolean(terminal),
      });
      if (plan.keep) {
        shown.set(id, plan.entry);
        continue;
      }
      shown.delete(id);
      window.ToastService?.dismiss?.(entry.key);
    }
  }

  maybeNotifyAttention(terminal, attention) {
    if (attention.kind !== "needs-input" && attention.kind !== "done") return;
    const now = Date.now();
    // An agent's own "done" notification usually lands next to DeckTerm's
    // turn/command completion detection — one alert per burst.
    if (
      attention.kind === "done" &&
      now - (Number(terminal.lastCompletionAlertAt) || 0) <
        ATTENTION_ALERT_DEDUPE_MS
    ) {
      return;
    }
    terminal.lastCompletionAlertAt = now;
    this.playCompletionSound();
    if (typeof Notification === "undefined") return;
    if (Notification.permission !== "granted") return;
    if (!document.hidden) return;
    if (this.pushNotifications?.hasActiveSubscription?.()) return;

    const title =
      attention.kind === "needs-input"
        ? "Agent needs your input"
        : "Agent finished";
    const label = this.formatCwdLabel(terminal.cwd || "Terminal");
    const detail = [attention.title, attention.body]
      .filter(Boolean)
      .join(" — ");
    const body = detail ? `${label}: ${detail}` : label;
    if (this.pushNotifications?.showLocalFallback) {
      void this.pushNotifications.showLocalFallback(title, {
        body,
        tag: `deckterm-local-${terminal.id}`,
      });
      return;
    }
    try {
      new Notification(title, { body });
    } catch (err) {
      console.warn("Agent attention notification failed:", err);
    }
  }

  // Seen map (terminal id -> highest attention seq seen), shared by every
  // device of the actor through the server setting `attention.seen`, which
  // the server merges per id by max (design section 3). Kept in memory here;
  // writes go through settingsStore (debounced PUT).
  getAttentionSeenMap() {
    if (!this._attentionSeen) {
      this._attentionSeen =
        window.AgentOverview?.sanitizeSeenMap?.(
          this.settingsStore?.get?.("attention.seen", null),
        ) || {};
    }
    return this._attentionSeen;
  }

  saveAttentionSeenMap() {
    if (window.AccessDenied?.callerAccountOff?.()) return;
    const merge = window.AgentOverview?.mergeSeenMaps;
    const value = merge
      ? merge(this._attentionSeen || {}, {})
      : this._attentionSeen || {};
    this.settingsStore?.set?.("attention.seen", value);
  }

  // One-time import of the old per-browser seen map (localStorage
  // deckterm.attention.seen.v1) into the server setting, then the local key
  // is removed. Runs once settings have loaded.
  importLegacyAttentionSeen() {
    const key =
      window.TaskSignals?.ATTENTION_SEEN_STORAGE_KEY ||
      "deckterm.attention.seen.v1";
    const merge = window.AgentOverview?.mergeSeenMaps;
    // Anything marked before the settings arrived joins the loaded value.
    const early = this._attentionSeen || {};
    this._attentionSeen = null;
    if (merge) {
      this._attentionSeen = merge(this.getAttentionSeenMap(), early);
    }
    let raw = null;
    try {
      raw = localStorage.getItem(key);
    } catch {
      return;
    }
    if (!raw) return;
    const legacy = window.TaskSignals?.parseSeenMap?.(raw) || {};
    if (Object.keys(legacy).length && merge) {
      this._attentionSeen = merge(this.getAttentionSeenMap(), legacy);
      this.saveAttentionSeenMap();
    }
    try {
      localStorage.removeItem(key);
    } catch {
      // Private mode: the import simply runs again next time.
    }
  }

  // Coming back to the page: fold the server's seen map (another device may
  // have viewed a session meanwhile) into ours by max, then re-render.
  async refreshAttentionSeenFromServer() {
    const merge = window.AgentOverview?.mergeSeenMaps;
    if (!this.settingsStore?.refresh || !merge) return;
    if (window.AccessDenied?.callerAccountOff?.()) return;
    const local = this.getAttentionSeenMap();
    const merged = await this.settingsStore.refresh(
      "attention.seen",
      (cached, server) => merge(merge(cached, server), local),
    );
    this._attentionSeen = window.AgentOverview.sanitizeSeenMap(merged);
    this.updateTabGroups();
    this.renderAgentsOverview();
  }

  // Ids the catalog no longer lists are dropped from memory only: the server
  // keeps the 200 most recent entries itself, and a write could not remove
  // them anyway (it merges by max).
  pruneAttentionSeen(catalog) {
    if (!Array.isArray(catalog) || catalog.length === 0) return;
    const seen = this.getAttentionSeenMap();
    const pruned = window.TaskSignals?.pruneSeenMap?.(
      seen,
      catalog.map((session) => session?.id).filter(Boolean),
    );
    if (pruned && Object.keys(pruned).length !== Object.keys(seen).length) {
      this._attentionSeen = pruned;
    }
  }

  getActiveVisibleTerminalId() {
    return document.visibilityState === "visible" ? this.activeId : null;
  }

  markAttentionSeen(id) {
    const seq = window.TaskSignals?.attentionSeq?.(this.terminals.get(id));
    if (!seq) return false;
    const seen = this.getAttentionSeenMap();
    if ((seen[id] || 0) >= seq) return false;
    seen[id] = seq;
    this.saveAttentionSeenMap();
    return true;
  }

  isTerminalAttentionUnseen(id, terminal = this.terminals.get(id)) {
    return Boolean(
      window.TaskSignals?.hasUnseenAttention?.(
        terminal,
        this.getAttentionSeenMap()[id],
        { isActiveVisible: id === this.getActiveVisibleTerminalId() },
      ),
    );
  }

  // Marks the active, visible session as seen and refreshes the app badge.
  syncAttentionIndicators() {
    const activeVisibleId = this.getActiveVisibleTerminalId();
    // While the page attaches its sessions one by one at load, each becomes
    // active for a moment; only the one it settles on counts as seen.
    if (activeVisibleId && !this.bootstrapPending) {
      this.markAttentionSeen(activeVisibleId);
    }
    // Seen and "active, visible" both feed the Agents overview tiers.
    this.renderAgentsOverview();
    const signals = window.TaskSignals;
    if (typeof signals?.countUnseenAttention !== "function") return;
    const sessions = new Map();
    for (const session of this._sessionCatalog || []) {
      if (session?.id && session.active !== false) {
        sessions.set(session.id, session);
      }
    }
    this.terminals.forEach((terminal, id) => {
      sessions.set(id, { id, attention: terminal.attention });
    });
    this.updateAppBadge(
      signals.countUnseenAttention(
        Array.from(sessions.values()),
        this.getAttentionSeenMap(),
        { activeVisibleId },
      ),
    );
  }

  // As in the page title, nobody is counted while the person's account is
  // turned off.
  updateAppBadge(waiting) {
    const count = window.AccessDenied?.callerAccountOff?.() ? 0 : waiting;
    if (this._appBadgeCount === count) return;
    this._appBadgeCount = count;
    try {
      if (count > 0 && typeof navigator.setAppBadge === "function") {
        void navigator.setAppBadge(count).catch(() => {});
      } else if (count === 0 && typeof navigator.clearAppBadge === "function") {
        void navigator.clearAppBadge().catch(() => {});
      }
    } catch {
      // Badging API unsupported or blocked: the tab dots still show it.
    }
  }

  // What decides a tab's state, kept per tab element: the signals of its
  // last snapshot and its connection (see applyWorkspaceTabState).
  getWorkspaceTabSignals(tab) {
    if (!this.workspaceTabSignals) this.workspaceTabSignals = new WeakMap();
    let signals = this.workspaceTabSignals.get(tab);
    if (!signals) {
      signals = {};
      this.workspaceTabSignals.set(tab, signals);
    }
    return signals;
  }

  // One state per tab (look slice 10, design section 3.1): Offline, Needs
  // you, Error, Done, Working or Idle, from TerminalColors.tabState. The tab
  // carries it as data-state; its .tab-attention element (once the 8 px
  // attention dot) is the 12 px state shape, drawn by the .state-shape rules,
  // with the state's name as its accessible name, and the tab's tooltip says
  // it too. A plain shell with nothing to report shows no shape.
  applyWorkspaceTabState(tab) {
    const { tooltip = "", ...signals } = this.getWorkspaceTabSignals(tab);
    const state = TerminalColors.tabState?.(signals) ?? null;
    const label = state
      ? window.AgentOverview?.STATE_LABELS?.[state] || state
      : "";
    // A tab's state is known once the server's state of every pane in it
    // has arrived and it is connected; until then (a page that just loaded,
    // a new tab) its state is being learnt, not changing, so nothing is
    // marked, and the first known state is not a change either.
    if (!this.workspaceTabStateKnown) this.workspaceTabStateKnown = new WeakMap();
    const wasKnown = this.workspaceTabStateKnown.get(tab) === true;
    const previousState = wasKnown ? tab.dataset.state : undefined;
    tab.dataset.state = state || "";
    if (tooltip) tab.title = label ? `${tooltip}\nState: ${label}` : tooltip;
    const shape = tab.querySelector(".tab-attention");
    if (!shape) return;
    shape.hidden = !state;
    for (const name of Array.from(shape.classList)) {
      if (name.startsWith("state-") && name !== "state-shape") {
        shape.classList.remove(name);
      }
    }
    if (state) shape.classList.add(`state-${state}`);
    shape.setAttribute("aria-label", label);
    // Look slice 15: the shape's data-state-change flips ("a", "b") once per
    // real change of the tab's state, never when the same state is set again.
    const mark = window.AgentOverview?.nextStateChangeMark?.(
      previousState,
      state || "",
      shape.dataset.stateChange || "",
    );
    if (mark && mark !== shape.dataset.stateChange) {
      shape.dataset.stateChange = mark;
      // Taken away once the motion is over, so a tab bar shown again does
      // not play an old change again.
      clearTimeout(shape.stateChangeTimer);
      shape.stateChangeTimer = setTimeout(() => {
        delete shape.dataset.stateChange;
      }, window.AgentOverview?.STATE_MARK_HOLD_MS ?? 1000);
    }
    if (!wasKnown && state !== "offline") {
      const panes = this.getWorkspaceTerminals(tab.dataset.workspaceId);
      if (
        panes.length &&
        panes.every(
          (terminal) =>
            terminal.telemetrySeen &&
            terminal.hasConnected &&
            this.getTerminalConnectionStatus(terminal) === "connected",
        )
      ) {
        this.workspaceTabStateKnown.set(tab, true);
      }
    }
  }

  getWorkspaceAttention(terminals = []) {
    const signals = window.TaskSignals;
    const unseen = terminals.filter((terminal) =>
      this.isTerminalAttentionUnseen(terminal.id, terminal),
    );
    const kind = signals?.topAttentionKind?.(
      unseen.map((terminal) => terminal.attention?.kind),
    );
    const source = kind
      ? unseen.find((terminal) => terminal.attention?.kind === kind)
      : null;
    return {
      kind: kind || null,
      text: source
        ? [source.attention.title, source.attention.body]
            .filter(Boolean)
            .join(" — ")
        : "",
    };
  }

  renderWorkspaceTab(tab, preferredCwd = null) {
    const dot = tab.querySelector(".tab-dot");
    const countBadge = tab.querySelector(".tab-count");
    const labelEl = tab.querySelector(".tab-label");
    const metaEl = tab.querySelector(".tab-meta");
    const snapshot = this.getWorkspaceSnapshot(
      tab.dataset.workspaceId,
      preferredCwd,
    );
    const blended = TerminalColors.blendWorkspaceColors(snapshot.colors);

    // textContent: an agent's title is program-controlled text, never markup.
    if (labelEl) labelEl.textContent = snapshot.tabLabel || snapshot.label;
    tab.dataset.labelSource = snapshot.tabLabelSource || "folder";
    if (metaEl) {
      metaEl.textContent = snapshot.tabMeta || "";
      metaEl.hidden = !snapshot.tabMeta;
    }
    tab.dataset.summaryMode = snapshot.isMergedWorkspace ? "merged" : "single";

    if (snapshot.count > 1) {
      tab.classList.add("multicolor");
      tab.classList.remove("grouped");
      const color1 = blended[0] || "#58a6ff";
      const color2 = blended[1] || color1;
      const color3 = blended[2] || color2;
      tab.style.setProperty("--color-1", TerminalColors.hexToRgba(color1, 0.2));
      tab.style.setProperty("--color-2", TerminalColors.hexToRgba(color2, 0.2));
      tab.style.setProperty("--color-3", TerminalColors.hexToRgba(color3, 0.2));
      tab.style.setProperty("--color-1-solid", color1);
      tab.style.setProperty("--color-2-solid", color2);
      tab.style.setProperty("--color-3-solid", color3);
      tab.style.setProperty(
        "--tab-border",
        TerminalColors.hexToRgba(color1, 0.35),
      );
      if (countBadge) {
        countBadge.textContent = String(snapshot.count);
        countBadge.title = `${snapshot.count} panes`;
        countBadge.setAttribute("aria-label", `${snapshot.count} panes`);
      }
      if (dot) dot.style.removeProperty("background-color");
    } else {
      tab.classList.remove("multicolor", "grouped");
      const singleColor = blended[0] || "#58a6ff";
      if (dot) dot.style.backgroundColor = singleColor;
      tab.style.setProperty("--color-1-solid", singleColor);
      tab.style.removeProperty("--color-1");
      tab.style.removeProperty("--color-2");
      tab.style.removeProperty("--color-3");
      tab.style.removeProperty("--color-2-solid");
      tab.style.removeProperty("--color-3-solid");
      tab.style.removeProperty("--tab-border");
      tab.style.removeProperty("--group-color");
      if (countBadge) {
        countBadge.textContent = "";
        countBadge.removeAttribute("title");
        countBadge.removeAttribute("aria-label");
      }
    }

    this.applyWorkspaceSignals(tab, snapshot);
    this.applyWorkspaceConnectionState(tab, tab.dataset.workspaceId);
  }

  applyWorkspaceConnectionState(tab, workspaceId, fallbackStatuses = []) {
    if (!tab) return;
    const workspaceStatuses = workspaceId
      ? this.getWorkspaceTerminals(workspaceId).map((terminal) =>
          this.getTerminalConnectionStatus(terminal),
        )
      : fallbackStatuses;
    const normalizedStatuses = workspaceStatuses.map((paneStatus) =>
      this.normalizeConnectionStatus(paneStatus),
    );
    const hasDisconnectedPane = normalizedStatuses.includes("disconnected");
    const hasReconnectingPane = normalizedStatuses.some((paneStatus) =>
      ["connecting", "reconnecting"].includes(paneStatus),
    );

    tab.classList.toggle("disconnected", hasDisconnectedPane);
    tab.classList.toggle(
      "reconnecting",
      !hasDisconnectedPane && hasReconnectingPane,
    );
    // A lost connection is the tab's Offline state (look slice 10).
    this.getWorkspaceTabSignals(tab).connection =
      TerminalColors.workspaceConnection?.(normalizedStatuses) ?? null;
    this.applyWorkspaceTabState(tab);
  }

  parseOsc7Cwd(data) {
    return window.LiveCwd?.parseOsc7Cwd?.(data) ?? null;
  }

  attachOsc7Handler(id, terminal) {
    if (!terminal?.parser?.registerOscHandler) return null;
    return terminal.parser.registerOscHandler(7, (data) => {
      const cwd = this.parseOsc7Cwd(data);
      if (!cwd) return false;
      // Under tmux the server's pane cwd is authoritative; a stray OSC 7 in
      // the output (forgeable by anything printed) is swallowed.
      const t = this.terminals.get(id);
      if (window.LiveCwd?.acceptsOsc7Cwd?.(t?.backendMode || null) === false)
        return true;
      // Old output that the server sends again (marked until it is parsed,
      // see handleReconnectLifecycle) names old folders, also after the
      // server's first answer.
      this.applyLiveCwd(id, cwd, {
        source: "osc7",
        moved: Boolean(t?.telemetrySeen) && !t?.clipboardReplaying,
      });
      if (DEBUG) dbg("osc7 cwd", { id, cwd });
      return true;
    });
  }

  // One path for every live cwd change (OSC 7 from the shell, or the server's
  // tmux pane cwd from the telemetry poll): the terminal's cwd, tab/workspace
  // label and session registry always follow. Only the server source may move
  // the active terminal's working-directory field and the Files/Git surfaces
  // (planLiveCwdAdoption): OSC 7 is forgeable by printed output. The field
  // keeps a draft the user is editing (setDirectoryValue's draft lock).
  // moved: false while this page is only learning where the shell already was
  // (before and at the first answer of the server): that is no recent folder.
  applyLiveCwd(id, cwd, { source = "server", moved = true } = {}) {
    const t = this.terminals.get(id);
    if (!t || t.disposed || typeof cwd !== "string" || !cwd) return false;
    const previousCwd = t.cwd;
    t.cwdUpdatedAt = Date.now();
    if (previousCwd === cwd) return false;
    t.cwd = cwd;
    const active = Boolean(t.workspaceId) && this.activeId === id;
    if (active) {
      this.updateWorkspaceLabel(t.workspaceId, cwd);
      if (moved) this.rememberWorkspaceById(t.workspaceId, cwd);
    }
    t.cwdIsLive = true;
    const plan = this.planLiveCwdSurfaces({
      source,
      active,
      cwd,
      workspaceId: t.workspaceId,
      previousCwd,
    });
    if (plan.field) this.setDirectoryValue(cwd, { persist: false });
    this.followLiveCwdInSurfaces(t.workspaceId, cwd, plan);
    this.updateTabGroups();
    this.sessionRegistry.update(id, { cwd });
    return true;
  }

  // M8b: whether a folder refusal offers Open Setup follows the server's
  // own onboarding decision, answered as auth.maySetup (web/access-denied.js).
  // The same answer's auth.notInvited (a person who passed Cloudflare Access
  // but has no DeckTerm account) turns the folder refusals into the sentence
  // that asks them to send their ID to the owner. Its auth.user.disabled (the
  // person's account is turned off) stops this page until it is loaded again.
  noteSetupAccess(status) {
    const mayOf = window.AccessDenied?.maySetupFromStatus;
    window.AccessDenied?.setCallerMaySetup?.(mayOf ? mayOf(status) : false);
    const notInvitedOf = window.AccessDenied?.notInvitedFromStatus;
    window.AccessDenied?.setCallerNotInvited?.(
      notInvitedOf ? notInvitedOf(status) : false,
    );
    if (window.AccessDenied?.accountDisabledFromStatus?.(status)) {
      window.AccessDenied.setCallerAccountOff(true);
      // The card is planned from the answer that says so.
      this.setupStatus = status;
      this.showAccountDisabled();
    }
  }

  // Per-user isolation (plan slice I12): the features the server lists as
  // unavailable in this mode (runtime.unavailableSurfaces, empty with
  // isolation off), read from status answers this page already fetches, so
  // the buttons explain instead of sending a request that is refused.
  noteUnavailableSurfaces(status) {
    const list = status?.runtime?.unavailableSurfaces;
    window.AccessDenied?.setUnavailableSurfaces?.(list);
    if (Array.isArray(list) && list.length) window.gitManager?.renderSyncState?.();
  }

  // The plain sentence for a listed surface, or "" when it is not listed.
  unavailableSentence(surface) {
    return window.AccessDenied?.describeUnavailableSurface?.(surface)?.text || "";
  }

  // Allowed roots (realpaths) from /api/foundation/status, cached so a live
  // cwd outside them never lands in the working-directory field. null until
  // known; a failed fetch is retried after a minute, a good list is
  // refreshed every 5 minutes.
  async ensureAllowedRoots() {
    const now = Date.now();
    const age = now - (this.allowedRootsFetchedAt || 0);
    if (this.allowedRoots ? age < 5 * 60_000 : age < 60_000) {
      return this.allowedRoots;
    }
    if (this.allowedRootsPromise) return this.allowedRootsPromise;
    this.allowedRootsFetchedAt = now;
    this.allowedRootsPromise = (async () => {
      try {
        const res = await fetch("/api/foundation/status");
        if (!res.ok) return this.allowedRoots;
        const status = await res.json();
        this.noteUnavailableSurfaces(status);
        this.noteSetupAccess(status);
        const roots = (Array.isArray(status?.roots) ? status.roots : [])
          .filter((root) => root && root.status !== "missing")
          .map((root) => root.path)
          .filter((path) => typeof path === "string" && path);
        if (roots.length) this.allowedRoots = roots;
      } catch (err) {
        if (DEBUG) dbg("allowed roots fetch failed", err);
      } finally {
        this.allowedRootsPromise = null;
      }
      return this.allowedRoots;
    })();
    return this.allowedRootsPromise;
  }

  // true / false, or null while the roots list is unknown.
  isCwdInAllowedRoots(cwd) {
    return (
      window.LiveCwd?.isCwdWithinRoots?.(cwd, this.allowedRoots || null) ??
      null
    );
  }

  planLiveCwdSurfaces({ source, active, cwd, workspaceId, previousCwd }) {
    const explorer = this.fileExplorer;
    const explorerOnWorkspace = Boolean(
      explorer && workspaceId && explorer.currentWorkspaceId === workspaceId,
    );
    const explorerPath = explorerOnWorkspace ? explorer.currentPath : null;
    const { filesOpen, gitOpen } = this.getFilesGitVisibility();
    return (
      window.LiveCwd?.planLiveCwdAdoption?.({
        source,
        active,
        inRoots: this.isCwdInAllowedRoots(cwd),
        explorerOnWorkspace: explorerOnWorkspace && Boolean(explorerPath),
        explorerFollows: window.LiveCwd.shouldSurfaceFollowCwd({
          surfacePath: explorerPath,
          previousCwd,
        }),
        filesVisible: filesOpen,
        gitVisible: gitOpen,
      }) || { field: false, explorer: "none", git: false }
    );
  }

  // Move the Files explorer (and with it the Git panel, which resolves its
  // cwd from the explorer first) to the new cwd — only while it still shows
  // the terminal's previous cwd (a user who navigated it elsewhere keeps
  // their place), and only reload/refresh what is on screen. A hidden
  // explorer just records the new path and drops its stale listing, so
  // opening Files (or Git, via getGitCwd) loads the current cwd.
  followLiveCwdInSurfaces(workspaceId, cwd, plan) {
    const explorer = this.fileExplorer;
    if (explorer && plan.explorer === "load") {
      // loadDir records the new path synchronously, so the git refresh
      // below already resolves the new cwd through getGitCwd().
      Promise.resolve(explorer.loadDir(cwd, workspaceId)).catch((err) => {
        if (DEBUG) dbg("live cwd explorer follow failed", err);
      });
    } else if (explorer && plan.explorer === "retarget") {
      explorer.setWorkspacePath(workspaceId, cwd);
      explorer.setWorkspaceItems(workspaceId, []);
    }
    if (plan.git) {
      Promise.resolve(window.gitManager?.refresh?.()).catch((err) => {
        if (DEBUG) dbg("live cwd git refresh failed", err);
      });
    }
  }

  updateWrapButton() {
    document.querySelectorAll('[data-action="wrap-lines"]').forEach((btn) => {
      btn.classList.toggle("active", this.wrapLines);
      const state = this.wrapLines ? "Line wrap: on" : "Line wrap: off";
      const what = describeFeature("wrap-lines");
      btn.title = what ? `${state} — ${what}` : state;
    });
    this.refreshCommandPalette();
  }

  toggleWrapLines() {
    const next = !this.wrapLines;
    // Persist + apply through the runtime so the change is live everywhere.
    if (this.settingsRuntime) {
      this.settingsRuntime.apply("terminal.wrapLines", next);
    } else {
      this.applyWrapLines(next);
      this.settingsStore?.set("terminal.wrapLines", this.wrapLines);
    }
  }

  // Side effect for terminal.wrapLines. `enabled` is already coerced to bool.
  applyWrapLines(enabled) {
    this.wrapLines = Boolean(enabled);
    this.updateWrapButton();
    for (const [, t] of this.terminals) {
      t.preferredCols = 0;
    }
    if (this.activeId) {
      const active = this.terminals.get(this.activeId);
      if (active) this.fitTerminalState(active);
      this.syncTerminalSize(this.activeId);
    }
  }

  setupHelpModal() {
    const helpBtn = document.getElementById("help-btn");
    const helpModal = document.getElementById("help-modal");
    const helpClose = document.getElementById("help-close");
    const helpModalClose = document.getElementById("help-modal-close");

    if (helpBtn && helpModal) {
      helpBtn.addEventListener("click", () => this.openHelp());
    }

    if (helpClose) {
      helpClose.addEventListener("click", () => this.closeHelp());
    }

    if (helpModalClose) {
      helpModalClose.addEventListener("click", () => this.closeHelp());
    }

    // Close on modal background click
    if (helpModal) {
      helpModal.addEventListener("click", (e) => {
        if (e.target === helpModal) this.closeHelp();
      });
      helpModal.addEventListener("keydown", (e) => {
        if (e.key !== "Escape") return;
        e.preventDefault();
        e.stopPropagation();
        this.closeHelp({ refocus: true });
      });
    }
  }

  // Tooltips for the buttons that live in index.html rather than in
  // ACTION_BUTTON_CONFIG, worded from the same table as every other surface.
  applyStaticFeatureTooltips() {
    const guide = window.FeatureGuide;
    if (!guide) return;
    const shortcuts = window.KeyboardShortcuts?.KEYBOARD_SHORTCUTS;
    const set = (id, label, featureId, shortcut = "") => {
      const el = document.getElementById(id);
      if (!el) return;
      el.title = guide.formatTooltip({
        label,
        description: guide.describeAction(featureId),
        shortcut: shortcut || guide.shortcutLabelForAction(featureId, shortcuts),
      });
    };
    set("sessions-btn", "Sessions", "sessions");
    set("ide-toggle-btn", "IDE layout", "ide");
    // Ctrl+N only reaches an installed app window (see keyboard-shortcuts.js),
    // which is why the browser tooltip never promised more than "Ctrl+N".
    set("new-terminal", "New terminal", "new-terminal", "Ctrl+N");
  }

  // Rows come from web/keyboard-shortcuts.js (one list, no hand-kept table).
  renderHelpShortcuts() {
    const shortcuts = window.KeyboardShortcuts;
    const container = document.getElementById("help-shortcuts");
    if (!shortcuts || !container || container.childElementCount) return;
    shortcuts.renderHelpShortcuts(container, document);
    window.FeatureGuide?.renderWhatsWhat(container, document, shortcuts.KEYBOARD_SHORTCUTS, {
      hidden: this.monitorAvailable ? [] : ["monitor"],
    });
    const footnote = document.getElementById("help-footnote");
    if (footnote) footnote.textContent = shortcuts.SHORTCUT_FOOTNOTE || "";
  }

  openHelp() {
    this.closeToolsSheet();
    this.renderHelpShortcuts();
    const modal = document.getElementById("help-modal");
    modal?.classList.remove("hidden");
    document.getElementById("help-close")?.focus({ preventScroll: true });
    this.syncSurfaceButtonState();
  }

  closeHelp({ refocus = false } = {}) {
    const modal = document.getElementById("help-modal");
    if (!modal || modal.classList.contains("hidden")) return;
    modal.classList.add("hidden");
    if (refocus) this.getActiveTerminal()?.terminal?.focus();
  }

  getActiveWorkspaceContext() {
    const active = this.getActiveTerminal();
    return {
      workspaceId: active?.workspaceId || null,
      cwd: active?.cwd || this.getCurrentDirectoryValue() || "/",
    };
  }

  // Canonical LIVE cwd for the Git panel/SCM view — the single authoritative
  // source both the classic Git window and the IDE SCM view must resolve on
  // EVERY refresh (never cache once). Prefers the file explorer's live current
  // path (the most specific, user-navigated location); falls back to the
  // active workspace's terminal cwd when the explorer hasn't been opened yet.
  getGitCwd() {
    return (
      this.fileExplorer?.currentPath || this.getActiveWorkspaceContext().cwd
    );
  }

  // A COMMITTED working-dir value (change/Enter on the toolbar field, or a
  // Browse-picker selection — never a raw keystroke draft) atomically drives
  // explorer navigation + a git refresh, alongside the files.defaultCwd
  // persistence the call sites already do via setDirectoryValue(). One
  // authoritative cwd source driving explorer + git + new-terminal default,
  // per the VS Code-grade workspace plan's cwd invariant.
  async commitWorkingDirectory(value) {
    const cwd = this.normalizeWorkspaceCwd(value);
    if (!cwd) return;

    const { workspaceId } = this.getActiveWorkspaceContext();
    if (this.fileExplorer && workspaceId) {
      if (this.fileExplorer.currentWorkspaceId !== workspaceId) {
        // reveal:false — changing the working dir must navigate the explorer,
        // not pop it open (regression: Browse/toolbar commit opened Files).
        this.fileExplorer.openForWorkspace(workspaceId, cwd, null, {
          reveal: false,
        });
      }
      await this.fileExplorer.loadDir(cwd, workspaceId);
    }

    await window.gitManager?.refresh();
  }

  // Fetch git status for the explorer's current directory (via the shared
  // store), build the decoration map (git-decorations.js), and set it on the
  // explorer snapshot so rows render status badges/colors. Silently skips when
  // the dir is not a git repo (status error) or the store/explorer is absent.
  async refreshExplorerDecorations(options = {}) {
    if (!this.fileExplorer || !this.gitStatusStore) return;
    if (!window.GitDecorations?.buildDecorationMap) return;

    const workspaceId = this.fileExplorer.currentWorkspaceId;
    const cwd = this.fileExplorer.currentPath;
    if (!workspaceId || !cwd) return;

    let status;
    try {
      status = options.force
        ? await this.gitStatusStore.refreshStatus(cwd)
        : await this.gitStatusStore.getStatus(cwd);
    } catch {
      return;
    }

    // Not a git repo (or status failed) → clear decorations silently.
    if (!status || status.error || !status.root) {
      this.fileExplorer.setDecorations(workspaceId, {});
      return;
    }

    const decorations = window.GitDecorations.buildDecorationMap(
      status.files,
      status.root,
    );
    const folderDecorations = window.GitDecorations.buildFolderDecorationMap
      ? window.GitDecorations.buildFolderDecorationMap(
          status.files,
          status.root,
        )
      : {};
    this.fileExplorer.setDecorations(
      workspaceId,
      decorations,
      folderDecorations,
    );
  }

  getRightSurface() {
    const filesOpen = Boolean(this.fileExplorer?.isOpen);
    const gitOpen = Boolean(
      window.gitManager &&
      !window.gitManager.panel?.classList.contains("hidden"),
    );
    const nextSurface = filesOpen ? "files" : gitOpen ? "git" : "none";
    this.rightSurface = nextSurface;
    return nextSurface;
  }

  // Desktop mounts Files/Git/Tasks/Editor into movable, snappable
  // SurfaceWindows; mobile keeps the fullscreen sheets. The width check
  // matches the file explorer's own sheet breakpoint so a narrow desktop
  // window and the explorer agree on which mode is active.
  isWindowedSurfaces() {
    return (
      !platformDetector.isMobile &&
      (window.SurfaceWindows?.isDesktopSurfaceWidth?.(window.innerWidth) ??
        window.innerWidth >= 768) &&
      Boolean(window.SurfaceWindows?.SurfaceWindowManager)
    );
  }

  // isWindowedSurfaces() is only consulted at window-OPEN time, but
  // PlatformDetector fires on every resize. Without this, a floating
  // SurfaceWindow opened on desktop stays open (and overflows the viewport,
  // CSS min-width and all) after the viewport shrinks below the desktop
  // breakpoint. Closing here reuses each surface's own close chokepoint so
  // right-surface bookkeeping / aria / persisted layout all stay consistent.
  // No-op on desktop (isWindowedSurfaces() true) and a no-op per surface that
  // isn't open (each close path already tolerates being called when closed).
  reconcileSurfaceWindowsForViewport() {
    if (this.isWindowedSurfaces()) {
      // Growing past the desktop breakpoint: close the mobile Settings sheet
      // (its terminal-mode counterpart of a SurfaceWindow) so it isn't left
      // open/stuck underneath the now-available windowed surfaces.
      const sheet = document.getElementById("settings-sheet");
      if (sheet && !sheet.classList.contains("hidden")) {
        void this.closeSettings({ repairViewportFocus: true });
      }
      return;
    }
    this.closeFileExplorer?.();
    this.closeGitPanel?.();
    this.closeTaskPanel?.();
    // Setup/Sessions/Monitor windows close too; they reopen as sheets.
    if (this.isPanelInSurfaceWindow(this.getSessionsPanel())) {
      this.closeSessionsPanel({ restoreFocus: false });
    }
    if (this.isPanelInSurfaceWindow(this.getSetupPanel())) {
      this.closeSetupPanel({ restoreFocus: false });
    }
    if (this.isPanelInSurfaceWindow(this.getMonitorPanel())) {
      this.closeMonitorPanel({ restoreFocus: false });
    }
    if (this.surfaceWindowManager?.isOpen?.("settings")) {
      void this.closeSettings({ repairViewportFocus: true });
    }
    this.fileEditor?.close();
  }

  async ensureSurfaceWindowManager() {
    if (!this.isWindowedSurfaces()) return null;
    if (this.surfaceWindowManager) return this.surfaceWindowManager;
    // Saved geometry must be loaded before the manager reads it.
    await this.settingsReady;
    if (!this.surfaceWindowManager) {
      const layer = document.getElementById("surface-windows-layer");
      if (!layer) return null;
      this.surfaceWindowManager =
        new window.SurfaceWindows.SurfaceWindowManager({
          container: layer,
          settingsStore: this.settingsStore,
        });
    }
    return this.surfaceWindowManager;
  }

  // The Sessions/Setup/Monitor sheets and the More sheet stack above the floating
  // windows (styles.css) with a backdrop that dims them. A window opened while
  // one of those sheets is up (palette action, shortcut) would land under that
  // backdrop, so opening a window dismisses the sheets first. Sessions/Setup
  // already hosted in their own windows are windows, not sheets: they stay.
  closeOverlaySheetsForWindow() {
    const isSheetOpen = (el) =>
      Boolean(
        el &&
        !el.classList.contains("hidden") &&
        !this.isPanelInSurfaceWindow(el),
      );
    if (isSheetOpen(this.getSessionsPanel())) {
      this.closeSessionsPanel({ restoreFocus: false });
    }
    if (isSheetOpen(this.getSetupPanel())) {
      this.closeSetupPanel({ restoreFocus: false });
    }
    if (isSheetOpen(this.getMonitorPanel())) {
      this.closeMonitorPanel({ restoreFocus: false });
    }
    const isOpen = (el) => Boolean(el && !el.classList.contains("hidden"));
    if (isOpen(this.toolsSheet)) this.closeToolsSheet();
  }

  async openSurfaceWindow(id, config) {
    const manager = await this.ensureSurfaceWindowManager();
    if (!manager) return null;
    if (!manager.get(id)) manager.register({ id, ...config });
    const win = manager.get(id);
    // The content element may have been reparented back to #app by a
    // mode switch (viewport crossed the sheet breakpoint) — reclaim it.
    if (
      config?.contentEl &&
      win?.bodyEl &&
      config.contentEl.parentElement !== win.bodyEl
    ) {
      win.bodyEl.appendChild(config.contentEl);
    }
    this.closeOverlaySheetsForWindow();
    manager.open(id);
    return win;
  }

  // --- Sessions bottom dock (VS Code panel semantics) -----------------------

  initSessionsDock() {
    this.dockState = { enabled: false, heightPct: 35 };
    // The IDE terminal-panel split height is persisted independently of the
    // sessions dock (its own --ide-terminal-height var + dock.ide key) so the two
    // docking modes never overwrite each other.
    this.ideDockHeightPct =
      window.SurfaceWindows?.DOCK_DEFAULT_HEIGHT_PCT || 35;
    // IDE sidebar width in px; null = the CSS default. Restored below.
    this.ideSidebarWidthPx = null;
    this.dockSash = document.getElementById("dock-sash");
    this.dockSash?.addEventListener("pointerdown", (e) =>
      this.startDockSashDrag(e),
    );
    this.dockSash?.addEventListener("dblclick", () =>
      this.setDockHeight(window.SurfaceWindows?.DOCK_DEFAULT_HEIGHT_PCT || 35),
    );
    void this.settingsReady.then(() => {
      const stored = window.SurfaceWindows?.dockStateFromSettings?.(
        this.settingsStore?.get("dock.sessions", null),
      );
      if (stored?.enabled) {
        this.dockState = stored;
        this.applyDockState({ persist: false });
      }
      const ideStored = this.settingsStore?.get("dock.ide", null);
      if (ideStored && Number.isFinite(Number(ideStored.heightPct))) {
        this.ideDockHeightPct =
          window.SurfaceWindows?.clampDockHeight?.(ideStored.heightPct) ??
          this.ideDockHeightPct;
      }
      this.applyIdeDockHeight();
      const sidebarStored = Number(
        this.settingsStore?.get("ide.sidebarWidth", null),
      );
      if (Number.isFinite(sidebarStored) && sidebarStored > 0) {
        this.ideSidebarWidthPx = this.clampIdeSidebarWidth(sidebarStored);
      }
      this.applyIdeSidebarWidth();
    });
  }

  // Pixel floor for the IDE terminal panel's height. Unlike the tiled/floating
  // terminal invariant of 24 rows (bug A3c, which protects a different UI —
  // see DEFAULT_MIN_PANEL_ROWS), the IDE bottom panel behaves like a VS Code
  // integrated terminal, so it uses the much smaller IDE_MIN_PANEL_ROWS floor
  // instead — otherwise the pixel floor eats far more height than the sash's
  // own 15% minimum (DOCK_MIN_HEIGHT_PCT), capping editor/Settings growth.
  // Computed from live cell metrics when a terminal is mounted, falling back
  // to a conservative estimate otherwise (see measureTerminalCellSize).
  // `chrome` accounts for the panel's border-top plus the terminal's own
  // vertical padding (TERMINAL_PADDING_Y), PLUS one extra cell of headroom:
  // the renderer's row-fit floors against real tile chrome that measurement
  // can't see (observed ~10px beyond padding+border), and without the margin
  // the floor lands exactly one row short (live-measured at 1440x900).
  getIdeTerminalPanelMinHeightPx() {
    const cellMetrics = this.measureTerminalCellSize();
    const cellHeight = cellMetrics?.cellHeight || 0;
    return (
      window.TerminalSizing?.minPanelHeightPx?.({
        cellHeight,
        minRows: window.TerminalSizing?.IDE_MIN_PANEL_ROWS,
        chrome: TERMINAL_PADDING_Y + 1 + Math.ceil(cellHeight || 20),
      }) ?? 0
    );
  }

  // Push the persisted IDE terminal-panel height into its CSS var (read by the
  // has-tabs split rule). Independent of the sessions dock's --dock-height.
  // The stored percentage is clamped against a live pixel floor here — not
  // rewritten into this.ideDockHeightPct — so neither the 35% default nor a
  // sash drag that lands below it can ever render fewer than 24 rows
  // (bug A3c; this is the single choke point both paths go through).
  applyIdeDockHeight() {
    const area = document.getElementById("workspace-area");
    if (!area) return;
    const colHeightPx =
      this.ideShell?.mainColumnEl?.getBoundingClientRect?.().height || 0;
    const pct =
      window.TerminalSizing?.clampPanelHeightPercent?.({
        pct: this.ideDockHeightPct,
        containerHeightPx: colHeightPx,
        minHeightPx: this.getIdeTerminalPanelMinHeightPx(),
      }) ?? this.ideDockHeightPct;
    area.style.setProperty("--ide-terminal-height", `${pct}%`);
  }

  // Reset the IDE terminal-panel split to the default height (double-click the
  // sash), mirroring the sessions-dock double-click-to-reset affordance.
  resetIdeTerminalSash() {
    this.ideDockHeightPct =
      window.SurfaceWindows?.DOCK_DEFAULT_HEIGHT_PCT || 35;
    this.applyIdeDockHeight();
    window.dispatchEvent(new Event("resize"));
    this.settingsStore?.set("dock.ide", { heightPct: this.ideDockHeightPct });
  }

  // --- IDE sidebar width (right-edge sash) ----------------------------------
  // Persisted separately (ide.sidebarWidth, px) from dock.ide so the two
  // writers can never clobber each other. Null = the CSS default (280px).

  clampIdeSidebarWidth(px) {
    const max = Math.min(640, Math.floor((window.innerWidth || 1280) * 0.5));
    return Math.min(Math.max(Math.round(px), 180), Math.max(180, max));
  }

  applyIdeSidebarWidth() {
    const root = document.documentElement;
    if (Number.isFinite(this.ideSidebarWidthPx)) {
      root.style.setProperty(
        "--ide-sidebar-width",
        `${Math.round(this.ideSidebarWidthPx)}px`,
      );
    } else {
      root.style.removeProperty("--ide-sidebar-width");
    }
  }

  startIdeSidebarSashDrag(e) {
    e.preventDefault();
    const sidebar = this.ideShell?.sidebarEl;
    if (!sidebar) return;
    const rect = sidebar.getBoundingClientRect();
    const sash = this.ideShell?.sidebarSashEl;
    sash?.classList.add("dragging");
    const apply = (clientX) => {
      this.ideSidebarWidthPx = this.clampIdeSidebarWidth(clientX - rect.left);
      this.applyIdeSidebarWidth();
      window.dispatchEvent(new Event("resize"));
    };
    const onMove = (ev) => apply(ev.clientX);
    const onEnd = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
      sash?.classList.remove("dragging");
      this.settingsStore?.set("ide.sidebarWidth", this.ideSidebarWidthPx);
      // Same drag-end settle as the terminal sash (bug A3b): explicitly
      // refit every visible terminal instead of relying on the debounced
      // synthetic resize.
      for (const [id, t] of this.terminals) {
        if (!t?.element || t.element.offsetParent === null) continue;
        this.performReconnectLayoutSync(id, { forceResize: true });
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
  }

  resetIdeSidebarSash() {
    this.ideSidebarWidthPx = null;
    this.applyIdeSidebarWidth();
    window.dispatchEvent(new Event("resize"));
    this.settingsStore?.set("ide.sidebarWidth", null);
  }

  // --- Agents overview (S2): desktop panel, IDE view, phone chip -----------
  // Design docs/plans/2026-10-22-agent-attention-design.md section 2. The
  // view model is web/agent-overview.js; this wires it to the DOM, the
  // settings (agents.panelVisible desktop, agents.summaryVisibleTouch touch,
  // agents.panelWidth, attention.seen) and the IDE sidebar sash contract.

  initAgentsOverview() {
    this.agentsPanel = document.getElementById("agents-panel");
    this.agentsPanelBody = document.getElementById("agents-panel-body");
    this.agentsPanelSash = document.getElementById("agents-panel-sash");
    this.agentsSummaryChip = document.getElementById("agents-summary-chip");
    // Agents panel width in px; null = the CSS default (240 px).
    this.agentsPanelWidthPx = null;
    this.agentsIdeContainer = null;
    this.agentsPanelShown = false;
    this.agentsRenderedHtml = new WeakMap();

    this.agentsPanelSash?.addEventListener("pointerdown", (e) =>
      this.startAgentsPanelSashDrag(e),
    );
    this.agentsPanelSash?.addEventListener("dblclick", () =>
      this.resetAgentsPanelSash(),
    );
    // The toolbar's top-left toggle: same as Ctrl+Shift+L, and it stays in
    // place while the panel is hidden.
    this.agentsPanelToggle = document.getElementById("agents-panel-toggle");
    this.agentsPanelToggle?.addEventListener("click", () =>
      this.toggleAgentsPanel(),
    );
    const onListClick = (event) => {
      if (event.target.closest("[data-agents-next]")) {
        void this.goToNextAgent();
        return;
      }
      const row = event.target.closest("[data-agent-session-id]");
      if (!row) return;
      // The "Resume" group: one tap reopens the agent conversation.
      if (row.dataset.agentResume === "1") {
        void this.resumeAgentSession(row.dataset.agentSessionId);
        return;
      }
      void this.activateAgentSession(row.dataset.agentSessionId);
    };
    this.agentsPanelBody?.addEventListener("click", onListClick);
    this.onAgentsListClick = onListClick;
    this.agentsSummaryChip?.addEventListener("click", () => {
      void this.openSessionsPanel();
    });

    // The server's change signal (agents_changed frame): refresh now.
    window.addEventListener("deckterm:agents-changed", () =>
      this.telemetryScheduler.onSignal(),
    );
    window.addEventListener("resize", () => {
      // Re-clamp (not saved) so the panel never exceeds half of a shrunken
      // window, and re-check the 768 px breakpoint.
      if (Number.isFinite(this.agentsPanelWidthPx)) this.applyAgentsPanelWidth();
      this.syncAgentsPanelVisibility();
    });
    platformDetector.onChange(() => {
      this.syncAgentsPanelVisibility();
      this.renderAgentsOverview();
    });
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState !== "visible") return;
      void this.refreshAttentionSeenFromServer();
    });
    // Push deep link: the service worker posts the session to an open window.
    navigator.serviceWorker?.addEventListener?.("message", (event) => {
      if (event.data?.type !== "deckterm-open-session") return;
      void this.openSessionFromDeepLink(event.data.terminalId);
    });

    void this.settingsReady.then(() => {
      this.agentsPanelWidthPx = window.AgentOverview?.storedPanelWidth?.(
        this.settingsStore?.get("agents.panelWidth", null),
      );
      this.applyAgentsPanelWidth();
      this.importLegacyAttentionSeen();
      this.syncAgentsPanelVisibility({ refit: false });
      // A saved "hidden" changes nothing above, so set the toggle state here.
      this.syncSurfaceButtonState();
      this.renderAgentsOverview();
    });
    // A boot URL `/?session=<id>` (push deep link with no window open).
    // The Monitor's place in the same URL comes after it.
    void (this.bootstrapPromise || Promise.resolve()).then(() => {
      const hasSession = this.consumeSessionBootParam();
      return this.openMonitorFromAddress({ hasSession });
    });
  }

  // Fullscreen hides the panel too: not eligible there, so the panel state,
  // the toolbar's aria-pressed and the terminal width follow reality.
  isAgentsPanelEligible() {
    return (
      !platformDetector.isMobile &&
      window.innerWidth >= 768 &&
      !document.body.classList.contains("ide-mode") &&
      !document.body.classList.contains("chrome-mobile") &&
      !document.body.classList.contains("fullscreen")
    );
  }

  // desktop reads only agents.panelVisible (never the touch key), with its
  // own default, so a cleared store shows the panel.
  readAgentsPanelSetting() {
    return this.settingsStore?.get("agents.panelVisible", true) !== false;
  }

  readAgentsChipSetting() {
    return this.settingsStore?.get("agents.summaryVisibleTouch", true) !== false;
  }

  // Panel or IDE view currently on screen (toolbar button state).
  isAgentsOverviewShown() {
    if (this.isIdeModeActive?.() && this.ideShell) {
      return (
        this.ideShell.activeView?.() === "agents" &&
        !this.ideShell.isSidebarCollapsed?.()
      );
    }
    return Boolean(this.agentsPanelShown);
  }

  syncAgentsPanelVisibility({ refit = true } = {}) {
    const panel = this.agentsPanel;
    if (!panel) return;
    const show = this.isAgentsPanelEligible() && this.readAgentsPanelSetting();
    panel.hidden = !show;
    if (this.agentsPanelSash) this.agentsPanelSash.hidden = !show;
    const changed = show !== this.agentsPanelShown;
    this.agentsPanelShown = show;
    if (show && changed) this.renderAgentsOverview();
    if (changed) {
      this.syncSurfaceButtonState();
      if (refit) this.refitVisibleTerminalsForAgentsPanel();
    }
  }

  // Same settle as the IDE sidebar sash drag end: a synthetic resize, then
  // an explicit refit of every visible terminal.
  refitVisibleTerminalsForAgentsPanel() {
    window.dispatchEvent(new Event("resize"));
    requestAnimationFrame(() => {
      for (const [id, t] of this.terminals) {
        if (!t?.element || t.element.offsetParent === null) continue;
        this.performReconnectLayoutSync(id, { forceResize: true });
      }
    });
  }

  setAgentsPanelVisible(visible) {
    const value = Boolean(visible);
    if (this.settingsRuntime) {
      this.settingsRuntime.apply("agents.panelVisible", value);
    } else {
      this.settingsStore?.set("agents.panelVisible", value);
      this.syncAgentsPanelVisibility();
    }
    // A deliberate layout choice: save it now, not after the debounce, so a
    // reload right after the toggle keeps it.
    void this.settingsStore?.flush?.().catch(() => {});
    if (!value) this.focusActiveTerminalSoft?.();
  }

  // Toolbar button, palette action and Ctrl+Shift+L. Desktop default view:
  // flip agents.panelVisible. IDE mode: show or collapse the Agents activity
  // view. Phones and narrow windows (no panel there): the sorted Sessions
  // sheet.
  toggleAgentsPanel() {
    // Fullscreen hides the panel: a toggle there would flip the saved setting
    // with nothing on screen, so it does nothing.
    if (document.body.classList.contains("fullscreen")) return;
    if (this.isIdeModeActive?.() && this.ideShell) {
      this.ideShell.onActivityClick?.("agents");
      this.syncSurfaceButtonState();
      return;
    }
    if (!this.isAgentsPanelEligible()) {
      void this.openSessionsPanel();
      return;
    }
    this.setAgentsPanelVisible(!this.readAgentsPanelSetting());
  }

  // The active row: an operator's attached view counts as that operator's
  // row (design 2026-11-14), so Next never "goes" to the one on screen.
  agentsOverviewOptions() {
    const activeId = this.getActiveVisibleTerminalId();
    const overview = window.AgentOverview;
    const operator = overview?.operatorForTerminal?.(
      activeId,
      this._sessionCatalog,
      this._operatorCatalog,
    );
    return {
      activeVisibleId: operator ? overview.operatorRowId(operator) : activeId,
    };
  }

  // DeckTerm's sessions plus one row per running operator (the operator's
  // attached view folded into its row). Every Agents surface uses this.
  agentsOverviewSessions() {
    const sessions = Array.isArray(this._sessionCatalog)
      ? this._sessionCatalog
      : [];
    return (
      window.AgentOverview?.mergeOperatorRows?.(
        sessions,
        this._operatorCatalog,
      ) ?? sessions
    );
  }

  // GET /api/operators. A refused or unknown answer (older server, feature
  // off) is no operators; a network failure keeps the last list. So does the
  // refusal of a server that may not look while the host pauses reading and
  // has no list itself: nobody says then how old the kept rows are.
  async fetchOperatorCatalog() {
    const lastList = () =>
      Array.isArray(this._operatorCatalog) ? this._operatorCatalog : [];
    try {
      const res = await fetch("/api/operators");
      if (res.status === 503) {
        const refusal = await res.json().catch(() => null);
        if (refusal?.reason === "paused_by_host") {
          return lastList().map((row) => ({ ...row, heldAgeMs: null }));
        }
      }
      if (!res.ok) return [];
      const list = await res.json();
      return Array.isArray(list) ? list : [];
    } catch {
      return lastList();
    }
  }

  // Choosing an operator row: focus its attached view when this page has it,
  // attach the live one the server knows, else open a new attached view
  // (POST /api/operators/:name/attach, the normal create path). Closing
  // that terminal only detaches; DeckTerm never stops an operator.
  async openOperatorView(name) {
    const overview = window.AgentOverview;
    if (!overview || !name) return false;
    const operator = (this._operatorCatalog || []).find((o) => o?.name === name);
    for (const id of this.terminals.keys()) {
      if (overview.operatorForTerminal(id, this._sessionCatalog, this._operatorCatalog) === name) {
        this.switchTo(id);
        return true;
      }
    }
    const viewId = operator?.attachedTerminalId;
    if (viewId && (this._sessionCatalog || []).some((s) => s?.id === viewId)) {
      return this.activateAgentSession(viewId);
    }
    this.operatorAttachesInFlight ||= new Set();
    if (this.operatorAttachesInFlight.has(name)) return false;
    this.operatorAttachesInFlight.add(name);
    const url = `/api/operators/${encodeURIComponent(name)}/attach`;
    let result = null;
    try {
      // The POST first, so its answer decides before any tile is built (and
      // without createTerminal's failure alert). After the boot restore, so
      // an already-open view is known here.
      await this.waitForBootstrap?.();
      await this.waitForFontMetrics?.();
      if (window.AccessDenied?.callerAccountOff?.()) {
        this.explainAccountOff();
        return false;
      }
      const { cols, rows } = this.estimateInitialTerminalSize(false);
      let res;
      let body = {};
      try {
        res = await fetch(url, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ cols, rows }),
        });
        body = await res.json().catch(() => ({}));
      } catch {
        res = null;
      }
      // A 200 that is not a terminal (a login page from a proxy) counts as
      // a failure.
      if (res?.ok && typeof body?.id !== "string") res = null;
      if (res?.ok && body?.existing && this.terminals.has(body.id)) {
        // The server's open view is already a tile in this page.
        this.switchTo(body.id);
        result = true;
      } else if (res?.ok) {
        result = await this.createTerminal(false, {
          cwd: body.cwd || operator?.cwd,
          createRequest: async () =>
            new Response(JSON.stringify(body), {
              status: 200,
              headers: { "Content-Type": "application/json" },
            }),
        });
      } else {
        if (res?.status === 404) {
          // Ended meanwhile: drop the row now; the next poll agrees.
          this._operatorCatalog = (this._operatorCatalog || []).filter(
            (o) => o?.name !== name,
          );
          this.renderAgentsOverview();
        }
        this.notify?.({
          key: "operator-attach",
          kind: "info",
          title:
            res?.status === 404
              ? `${name} is no longer running`
              : `Could not open ${name}`,
          body:
            res?.status === 404
              ? "The operator ended or is not available to you."
              : window.AccessDenied?.refusalText?.(body, {
                  status: res?.status,
                  fallback: "Try again in a moment.",
                }) ||
                body?.error ||
                "Try again in a moment.",
        });
      }
    } finally {
      this.operatorAttachesInFlight.delete(name);
    }
    this.queueTelemetryRefresh(0);
    return Boolean(result);
  }

  // Render the panel, the IDE view, the phone chip and the Sessions bar from
  // the last /api/terminals catalog. Cheap: DOM is touched only on change.
  renderAgentsOverview() {
    const overview = window.AgentOverview;
    if (!overview || !this.agentsRenderedHtml) return;
    const sessions = this.agentsOverviewSessions();
    const seen = this.getAttentionSeenMap();
    const opts = this.agentsOverviewOptions();
    const signals = window.TaskSignals;
    const now = Date.now();
    const listOptions = {
      ...opts,
      getTitle: (s) =>
        signals?.sessionDisplayTitle?.(s) || s?.cwd || "Terminal",
      getAge: (s) => {
        const at = signals?.sessionActivityAt?.(s) || 0;
        return at ? signals?.formatActivityAge?.(now - at) || "" : "";
      },
    };
    const targets = [];
    // A list that was not drawn in the previous render (the panel was hidden,
    // the IDE view just mounted) paints fresh: nothing in it is marked.
    const drawnLastTime = this.agentsLastTargets || new Set();
    if (this.agentsPanelShown && this.agentsPanelBody) {
      targets.push(this.agentsPanelBody);
    }
    if (this.agentsIdeContainer?.isConnected) targets.push(this.agentsIdeContainer);
    // Look slice 15: the rows whose session's state really changed since the
    // last render (keyed by session id; none on a first render, a reorder or
    // the same states again) carry data-state-changed once.
    const rowStates = overview.rowStates?.(sessions, seen, opts) || null;
    const changedIds =
      overview.changedRowIds?.(this.agentsRowStates || null, rowStates) || [];
    this.agentsRowStates = rowStates;
    if (targets.length) {
      const html = overview.renderAgentListHtml(sessions, seen, listOptions);
      for (const el of targets) {
        // Unchanged model, unchanged DOM. The row age is minute-grained
        // ("just now", "3 min ago"), so it changes the HTML at most once a
        // minute per row.
        if (this.agentsRenderedHtml.get(el) === html) continue;
        const firstPaint =
          !this.agentsRenderedHtml.has(el) || !drawnLastTime.has(el);
        this.agentsRenderedHtml.set(el, html);
        this.replaceAgentsListHtml(el, html);
        if (!firstPaint) overview.markChangedRows?.(el, changedIds);
      }
    }
    this.agentsLastTargets = new Set(targets);

    const counts = overview.summaryCounts(sessions, seen, opts);
    // The tab title counts the sessions that wait for the person; a hidden
    // tab gets here too (the server's change signal refreshes it).
    this.syncPageTitle(counts.needsYou);
    const chip = this.agentsSummaryChip;
    if (chip) {
      const showChip =
        platformDetector.isMobile &&
        this.readAgentsChipSetting() &&
        overview.showSummaryChip(counts);
      chip.hidden = !showChip;
      if (showChip) {
        const phone = overview.summaryText(counts, "phone");
        if (chip.textContent !== phone.text) chip.textContent = phone.text;
        chip.setAttribute("aria-label", `${phone.label}. Open Sessions`);
        chip.title = phone.label;
        chip.dataset.attention =
          counts.needsYou > 0
            ? "needs-you"
            : counts.error > 0
              ? "error"
              : counts.done > 0
                ? "done"
                : "";
      }
    }

    const bar = document.getElementById("sessions-agents-bar");
    if (bar) {
      const summary = document.getElementById("sessions-agents-summary");
      // A count and its word stay on one line (look polish A).
      if (summary) overview.fillSummary(summary, overview.summaryText(counts).text);
      const nextBtn = document.getElementById("sessions-next-agent");
      if (nextBtn) {
        // The same words as the Agents panel's Next (look slice 11): "Next
        // request" (amber) or "Next done" (neutral), disabled "Next" when
        // nothing is left to visit.
        const model = overview.nextButton(sessions, seen, {
          ...opts,
          getTitle: listOptions.getTitle,
        });
        nextBtn.disabled = !model.target;
        if (model.kind) nextBtn.dataset.nextKind = model.kind;
        else delete nextBtn.dataset.nextKind;
        if (nextBtn.textContent !== model.label) nextBtn.textContent = model.label;
        nextBtn.title = model.title;
        nextBtn.setAttribute("aria-label", model.ariaLabel);
      }
    }
  }

  // Rebuild an Agents list (panel or IDE view) and keep keyboard focus: when
  // focus was on a button inside it, the button with the same key (same
  // session and role) gets it back, else the one now at its old position.
  agentsListFocusables(el) {
    return Array.from(
      el.querySelectorAll("button:not([disabled]), a[href], [tabindex]"),
    );
  }

  replaceAgentsListHtml(el, html) {
    const overview = window.AgentOverview;
    const focused = document.activeElement;
    const hadFocus =
      focused && focused !== el && el.contains(focused) && overview?.focusKeyOf;
    const previousKeys = hadFocus
      ? this.agentsListFocusables(el).map((node) =>
          overview.focusKeyOf(node.dataset),
        )
      : null;
    const previousKey = hadFocus ? overview.focusKeyOf(focused.dataset) : null;
    el.innerHTML = html;
    // A count and its word stay on one line (look polish A).
    overview?.fillSummary?.(
      el.querySelector(".agents-summary"),
      el.querySelector(".agents-summary")?.textContent,
    );
    if (!hadFocus) return;
    const items = this.agentsListFocusables(el);
    const index = overview.pickFocusIndex(
      previousKeys,
      previousKey,
      items.map((node) => overview.focusKeyOf(node.dataset)),
    );
    if (index >= 0) items[index].focus({ preventScroll: true });
  }

  // Focus a session from the panel, Next or a deep link: switch to an open
  // tab, or attach a live session that is not open here. Ended rows are
  // never re-created from here.
  async activateAgentSession(sessionId) {
    if (!sessionId) return false;
    const operatorName =
      window.AgentOverview?.operatorNameFromRowId?.(sessionId) ?? null;
    if (operatorName) return this.openOperatorView(operatorName);
    if (this.terminals.has(sessionId)) {
      this.switchTo(sessionId);
      this.markAttentionSeen(sessionId);
      this.renderAgentsOverview();
      return true;
    }
    const session = (this._sessionCatalog || []).find(
      (s) => s?.id === sessionId,
    );
    if (!session) return false;
    const action = window.SessionActions?.planSessionRowAction?.(session, {
      isLocallyOpen: false,
    });
    if (action?.kind !== "attach") return false;
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.explainAccountOff();
      return false;
    }
    // A double click must not mount the session twice (the Sessions sheet
    // shares this guard).
    this.sessionAttachesInFlight ||= new Set();
    if (this.sessionAttachesInFlight.has(sessionId)) return false;
    this.sessionAttachesInFlight.add(sessionId);
    try {
      await this.cancelScheduledTerminalClose(sessionId);
      await this.reconnectToTerminal(
        sessionId,
        session.cwd,
        this.sessionRegistry.get(sessionId),
        {
          backendMode: session.backendMode || null,
          supportsLinkedView: Boolean(session.supportsLinkedView),
        },
      );
    } finally {
      this.sessionAttachesInFlight.delete(sessionId);
    }
    this.switchTo(sessionId);
    this.updateSessionsAvailableBadge();
    this.queueTelemetryRefresh(0);
    return true;
  }

  // "Next": needs you first, then an unseen error, then done-unseen, skipping
  // the active, visible session. Visiting a done session marks it seen, so the next press moves
  // on. Returns whether it went somewhere.
  async goToNextAgent() {
    const overview = window.AgentOverview;
    if (!overview) return false;
    const target = overview.nextTarget(
      this.agentsOverviewSessions(),
      this.getAttentionSeenMap(),
      this.agentsOverviewOptions(),
    );
    if (!target) {
      this.notify?.({
        key: "agents-next",
        kind: "info",
        title: "Nothing needs you",
        body: "No agent is waiting for an answer or finished unseen.",
      });
      return false;
    }
    const went = await this.activateAgentSession(target.id);
    if (went) this.focusActiveTerminalSoft?.();
    return went;
  }

  // Push deep link (service-worker message or boot `?session=`): only a UUID
  // that is in this actor's own /api/terminals list is acted on.
  async openSessionFromDeepLink(rawId) {
    const id = window.AgentOverview?.sessionIdFromDeepLink?.(rawId);
    if (!id) return false;
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.explainAccountOff();
      return false;
    }
    try {
      const res = await fetch("/api/terminals", {
        headers: { "x-deckterm-client-id": this.clientInstanceId },
      });
      if (!res.ok) return false;
      const sessions = await res.json();
      if (!Array.isArray(sessions)) return false;
      this._sessionCatalog = sessions;
    } catch {
      return false;
    }
    if (!(this._sessionCatalog || []).some((s) => s?.id === id)) return false;
    return this.activateAgentSession(id);
  }

  // Returns whether the URL named a session.
  consumeSessionBootParam() {
    let url;
    try {
      url = new URL(window.location.href);
    } catch {
      return false;
    }
    if (!url.searchParams.has("session")) return false;
    const raw = url.searchParams.get("session");
    url.searchParams.delete("session");
    try {
      history.replaceState(
        history.state,
        "",
        `${url.pathname}${url.search}${url.hash}`,
      );
    } catch {
      // Keep going: the parameter is harmless if it stays.
    }
    void this.openSessionFromDeepLink(raw);
    return true;
  }

  // --- Agents panel width (right-edge sash, IDE sidebar sash contract) ------

  clampAgentsPanelWidth(px) {
    return (
      window.AgentOverview?.clampPanelWidth?.(px, window.innerWidth) ??
      this.clampIdeSidebarWidth(px)
    );
  }

  applyAgentsPanelWidth() {
    const root = document.documentElement;
    if (Number.isFinite(this.agentsPanelWidthPx)) {
      root.style.setProperty(
        "--agents-panel-width",
        `${this.clampAgentsPanelWidth(this.agentsPanelWidthPx)}px`,
      );
    } else {
      root.style.removeProperty("--agents-panel-width");
    }
  }

  startAgentsPanelSashDrag(e) {
    e.preventDefault();
    const panel = this.agentsPanel;
    if (!panel || panel.hidden) return;
    const rect = panel.getBoundingClientRect();
    const sash = this.agentsPanelSash;
    sash?.classList.add("dragging");
    const apply = (clientX) => {
      this.agentsPanelWidthPx = this.clampAgentsPanelWidth(clientX - rect.left);
      this.applyAgentsPanelWidth();
      window.dispatchEvent(new Event("resize"));
    };
    const onMove = (ev) => apply(ev.clientX);
    const onEnd = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
      sash?.classList.remove("dragging");
      this.settingsStore?.set("agents.panelWidth", this.agentsPanelWidthPx);
      void this.settingsStore?.flush?.().catch(() => {});
      for (const [id, t] of this.terminals) {
        if (!t?.element || t.element.offsetParent === null) continue;
        this.performReconnectLayoutSync(id, { forceResize: true });
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
  }

  resetAgentsPanelSash() {
    this.agentsPanelWidthPx = null;
    this.applyAgentsPanelWidth();
    this.settingsStore?.set("agents.panelWidth", null);
    void this.settingsStore?.flush?.().catch(() => {});
    this.refitVisibleTerminalsForAgentsPanel();
  }

  // IDE mode: the same list as an activity-bar view (design 2.5). It uses the
  // IDE sidebar and its width; agents.panelVisible does not affect it.
  initAgentsIdeView() {
    if (!this.ideShell) return;
    this.ideShell.addView({
      id: "agents",
      icon: "bot",
      title: "Agents",
      mount: (container) => {
        const view = document.createElement("div");
        view.className = "agents-ide-view";
        // The corner toggle's aria-controls target in IDE mode.
        view.id = "agents-ide-view";
        view.addEventListener("click", (event) => this.onAgentsListClick?.(event));
        container.replaceChildren(view);
        this.agentsIdeContainer = view;
        this.renderAgentsOverview();
      },
      unmount: () => {
        this.agentsIdeContainer?.remove();
        this.agentsIdeContainer = null;
      },
      resize: () => this.renderAgentsOverview(),
    });
  }

  applyDockState({ persist = true } = {}) {
    const enabled = this.dockState.enabled && this.isWindowedSurfaces();
    document.body.classList.toggle("sessions-docked", enabled);
    document
      .getElementById("workspace-area")
      ?.style.setProperty("--dock-height", `${this.dockState.heightPct}%`);
    if (persist) {
      this.settingsStore?.set("dock.sessions", {
        enabled: this.dockState.enabled,
        heightPct: this.dockState.heightPct,
      });
    }
    this.syncDockPlaceholder(enabled);
    // xterm instances must refit to the resized terminal area.
    window.dispatchEvent(new Event("resize"));
    this.syncSurfaceButtonState();
  }

  // The main area above the docked terminals: the surfaces that open there
  // and the way back (surface-windows.js planDockPlaceholder). Open windows
  // cover it; styles.css hides it outside the dock and in IDE mode.
  syncDockPlaceholder(enabled) {
    let root = document.getElementById("dock-placeholder");
    if (!enabled) {
      if (root) root.hidden = true;
      return;
    }
    if (!root) {
      const plan = window.SurfaceWindows?.planDockPlaceholder?.({
        keysFor: (id) => {
          if (id !== "palette") return "";
          const KS = window.KeyboardShortcuts;
          const row = KS?.KEYBOARD_SHORTCUTS?.find(
            (shortcut) => shortcut.id === "command-palette",
          );
          return row?.keys?.[0] ? KS.formatCombo(row.keys[0]) : "";
        },
      });
      const area = document.getElementById("workspace-area");
      if (!plan || !area) return;
      root = document.createElement("div");
      root.id = "dock-placeholder";
      root.className = "dock-placeholder";
      const title = document.createElement("p");
      title.className = "dock-placeholder-title";
      title.textContent = plan.title;
      const hint = document.createElement("p");
      hint.className = "dock-placeholder-hint";
      hint.textContent = plan.hint;
      const actions = document.createElement("div");
      actions.className = "dock-placeholder-actions";
      const run = {
        files: () => this.openFileExplorer(),
        git: () => this.openGitPanel(),
        tasks: () => this.openTaskPanel(),
        palette: () => this.openCommandPalette(),
        undock: () => this.toggleSessionsDock(),
      };
      for (const action of plan.actions) {
        const btn = document.createElement("button");
        btn.type = "button";
        btn.className = "dock-placeholder-action";
        btn.dataset.dockAction = action.id;
        const icon = document.createElement("i");
        icon.dataset.lucide = action.icon;
        icon.setAttribute("aria-hidden", "true");
        const label = document.createElement("span");
        label.textContent = action.label;
        btn.append(icon, label);
        if (action.keys) {
          const kbd = document.createElement("kbd");
          kbd.textContent = action.keys;
          btn.appendChild(kbd);
        }
        btn.addEventListener("click", () => void run[action.id]?.());
        actions.appendChild(btn);
      }
      root.append(title, hint, actions);
      area.insertBefore(
        root,
        document.getElementById("surface-windows-layer") || null,
      );
      try {
        window.lucide?.createIcons?.({ root });
      } catch {
        // decorative
      }
    }
    root.hidden = false;
  }

  toggleSessionsDock() {
    this.dockState.enabled = !this.dockState.enabled;
    this.applyDockState();
  }

  // --- IDE shell (phase 5, slice 2) -----------------------------------------

  // Build the IDE shell controller and apply the stored (viewport-gated) mode
  // once settings resolve. The controller reparents the single #file-explorer
  // element + toggles `body.ide-mode`; terminals are docked via CSS only (no
  // PTY/WebSocket teardown — the mode-transition contract).
  initIdeShell() {
    if (!window.IdeShell?.IdeShellController) return;
    this.ideShell = new window.IdeShell.IdeShellController({
      document,
      settingsStore: this.settingsStore,
      isDesktop: () => this.isWindowedSurfaces(),
      getExplorerView: () => this.fileExplorer,
      // Release-before-reparent: free the Files surface-window BEFORE the shell
      // moves #file-explorer into the sidebar (avoids racing stale window state).
      beforeEnterIde: () => this.beforeEnterIdeMode(),
      onEnterIde: () => this.onEnterIdeMode(),
      onExitIde: () => this.onExitIdeMode(),
      onViewChange: () => {
        // A live cwd change while the Explorer view was hidden only
        // retargeted it; load the listing once it is shown again.
        this.ensureIdeExplorerLoaded();
        this.syncSurfaceButtonState();
      },
      // Refit terminals + re-render the explorer after the container resizes.
      afterRender: () => {
        window.dispatchEvent(new Event("resize"));
        this.fileExplorer?.resize?.();
        this.ensureIdeExplorerLoaded();
        this.syncSurfaceButtonState();
        // Deferred refit after the terminal reparent + layout settle: fit the
        // active terminal once its container has a nonzero rect (fitting
        // immediately after a reparent can compute bad dimensions).
        requestAnimationFrame(() => {
          if (!this.activeId) return;
          if ((this.container?.clientHeight || 0) <= 0) return;
          this.fitTerminal(this.activeId);
          this.syncTerminalSize(this.activeId);
        });
      },
      // Focus preservation across the switch (contract: active focus is kept).
      captureFocus: () => this.captureIdeFocusTarget(),
      restoreFocus: (target) => this.restoreIdeFocusTarget(target),
      terminalExists: (id) => this.terminals.has(id),
      // Lossless explorer state: capture its prior presentation on enter and
      // restore the EXACT same state on exit.
      readExplorerState: () => this.readExplorerPresentation(),
      restoreExplorerState: (state) => this.restoreExplorerPresentation(state),
      // Slice-3 pop-out/dock: open/close a dedicated floating SurfaceWindow that
      // hosts the SAME #file-explorer element while detached (the controller does
      // the reparent + ViewHost rebind — these hooks only own window plumbing).
      detachExplorerWindow: (el) => this.detachIdeExplorerWindow(el),
      dockExplorerWindow: () => this.dockIdeExplorerWindow(),
      // Resize the IDE terminal panel by dragging the in-column sash; double-click
      // resets it to the default height.
      startTerminalSashDrag: (e) => this.startIdeTerminalSashDrag(e),
      resetTerminalSash: () => this.resetIdeTerminalSash(),
      // Resize the sidebar by dragging its right-edge sash; double-click
      // resets to the default width.
      startSidebarSashDrag: (e) => this.startIdeSidebarSashDrag(e),
      resetSidebarSash: () => this.resetIdeSidebarSash(),
    });
    this.initEditorTabs();
    this.initScmView();
    this.initTasksView();
    this.initSearchView();
    this.initAgentsIdeView();
    // The IDE toggle is desktop-only; reveal/hide it as the viewport crosses the
    // breakpoint and re-apply the resolved mode (a narrow viewport renders
    // terminal WITHOUT overwriting the stored desktop preference).
    platformDetector.onChange(() => this.syncIdeAffordance());
    // A floating SurfaceWindow is only closed/converted at open time
    // (isWindowedSurfaces()) — without this, one left open on desktop
    // survives a resize below the 768px breakpoint and overflows the mobile
    // viewport (A4a).
    platformDetector.onChange(() => this.reconcileSurfaceWindowsForViewport());
    void this.settingsReady.then(async () => {
      // The version stamp and the empty tab list it seeds are written only
      // over settings whose owner is known; the next page load does it else.
      if (this.settingsStore?.owner)
        window.IdeShell.migrateLayoutState(this.settingsStore);
      // The Explorer can restore directly into a detached floating window on
      // reload, so the surface-window manager must exist BEFORE applyMode() runs
      // enterIde(). ensureSurfaceWindowManager no-ops off-desktop / when absent.
      // try/finally so a manager failure still applies IDE mode — a detached
      // restore just degrades to the docked sidebar (Codex slice-3 review #4).
      try {
        await this.ensureSurfaceWindowManager();
      } finally {
        this.syncIdeAffordance();
        this.ideShell?.applyMode();
        // Restore persisted editor tabs AFTER the shell is rendered (the editor
        // area exists only once enterIde() ran). Revalidates each tab through the
        // gated endpoints + silently drops dead ones.
        void this.restoreEditorTabs();
      }
    });
  }

  // --- IDE editor tabs (phase 5, slice 4) -----------------------------------

  // Build the editor-tabs controller that renders a tab bar + content host into
  // the IDE editor area. File bodies reuse FileEditor's CodeMirror machinery
  // (mountInto) + the phase-3 HEAD change-bar gutter; diff bodies reuse
  // renderMergeDiff. The controller never imports CodeMirror itself.
  initEditorTabs() {
    if (!window.EditorTabs?.EditorTabsController) return;
    // Per-tab live editor/diff handles, keyed by tabKey (for save/refresh/teardown).
    this.editorTabHandles = new Map();
    this.editorTabs = new window.EditorTabs.EditorTabsController({
      document,
      // The editor area + placeholder are created lazily on first enterIde, so
      // resolve them through getters every render.
      areaEl: () => this.ideShell?.editorAreaEl || null,
      placeholderEl: () =>
        this.ideShell?.editorAreaEl?.querySelector(".ide-editor-placeholder") ||
        null,
      mountFileBody: (hostEl, tab) => this.mountEditorFileTab(hostEl, tab),
      mountDiffBody: (hostEl, tab) => this.mountEditorDiffTab(hostEl, tab),
      // Settings body: build the settings content element and render it into
      // the tab body host. No teardown — settings state lives in settingsStore.
      mountSettingsBody: (hostEl) => this.mountEditorSettingsTab(hostEl),
      // Task Board body: a full-width board-variant Tasks view (backlog
      // 2026-07-05 — the kanban board gets the editor area, the sidebar stays
      // the quick-selection list).
      mountTasksBody: (hostEl) => this.mountEditorTasksTab(hostEl),
      onActiveBodyMeasure: () => this.refreshActiveEditorTab(),
      // Destroy the live CodeMirror view/handle when a tab body is torn down.
      onBodyTeardown: (key) => {
        const handle = this.editorTabHandles?.get(key);
        handle?.destroy?.();
        this.editorTabHandles?.delete(key);
      },
      // Open-at-line: scroll a freshly-mounted file tab to a search-hit line +
      // place the cursor there. The controller owns the reveal target; we own
      // the live CodeMirror handle, so it delegates here.
      onRevealLine: (key, target) => this.revealEditorTabLine(key, target),
      // Dirty-check for user-initiated file-tab close (Codex fix 3): ask the
      // live handle whether the file has unsaved changes.
      isDirtyImpl: (key) => {
        const handle = this.editorTabHandles?.get(key);
        return typeof handle?.isDirty === "function" ? handle.isDirty() : false;
      },
      // Persist descriptors only (never content). Debounced via settingsStore.
      // Also notify the SCM History view so file-scoped (6b) history follows the
      // active editor file when the active tab changes.
      // Restoring is not a change: a tab that the check at a reload left out
      // must not be saved as closed.
      onChange: (state) => {
        if (!this.restoringEditorTabs)
          this.settingsStore?.set(
            window.EditorTabs.EDITOR_TABS_KEY,
            window.EditorTabs.serializeTabs(state),
          );
        this.scmView?.onActiveFileChanged?.();
      },
    });
  }

  // Absolute path of the active editor FILE tab, or null. Used by the SCM
  // History view's file scope (6b) to follow the active file. File tabs carry
  // their absolute path as a string `ref`; diff/settings tabs return null.
  getActiveEditorFilePath() {
    const tab = this.editorTabs?.model?.activeTab?.();
    if (!tab || tab.type !== window.EditorTabs?.TAB_FILE) return null;
    const ref = tab.ref;
    return typeof ref === "string" ? ref : ref?.relPath || null;
  }

  // --- IDE Source Control view (phase 5, slice 5) ---------------------------

  // Build the SCM sidebar view + register it as the second activity-bar view
  // (Explorer first). The view re-skins the git panel into a VS Code SCM tree;
  // it reuses the live GitManager's git OPERATIONS + the shared git-status-store
  // (decoration sync), and opens diffs as editor tabs via openDiffTab.
  initScmView() {
    if (!window.GitScmView?.GitScmViewController || !this.ideShell) return;
    this.scmView = new window.GitScmView.GitScmViewController({
      document,
      getGitManager: () => window.gitManager || null,
      getTerminalManager: () => this,
      getStatusStore: () => this.gitStatusStore || null,
    });
    this.ideShell.addView({
      id: window.IdeShell.VIEW_SCM,
      icon: "git-branch",
      title: "Source Control",
      mount: (container) => this.scmView.mount(container),
      unmount: () => this.scmView.unmount(),
      resize: () => this.scmView.resize(),
    });
  }

  // --- IDE Tasks view (phase 5, slice 6) ------------------------------------

  // Build the Tasks sidebar view + register it as the third activity-bar view
  // (Explorer 1st, Source Control 2nd, Tasks 3rd). The view re-skins the task
  // panel into a sidebar list/board; it reuses the live task OPERATIONS on this
  // TerminalManager (refreshTasks / handleTaskAction / selectTask /
  // toggleTaskViewMode / openTaskPanel + the shared taskState model). The
  // floating #task-panel keeps working (additive — the view subscribes via a
  // poll on mount and tears it down on unmount).
  initTasksView() {
    if (!window.TasksView?.TasksViewController || !this.ideShell) return;
    this.tasksView = new window.TasksView.TasksViewController({
      document,
      getTaskManager: () => this,
    });
    this.ideShell.addView({
      id: window.IdeShell.VIEW_TASKS,
      icon: "list-checks",
      title: "Tasks",
      mount: (container) => this.tasksView.mount(container),
      unmount: () => this.tasksView.unmount(),
      resize: () => this.tasksView.resize(),
    });
  }

  // --- IDE Search view (phase 5, slice 7) -----------------------------------

  // Build the Search sidebar view + register it as the 4th activity-bar view
  // (Explorer 1st, Source Control 2nd, Tasks 3rd, Search 4th). The view
  // dispatches a debounced, request-id'd query to the gated + bounded backend
  // POST /api/files/search; clicking a result opens the file at the line via
  // the editor-tabs open-at-line path.
  initSearchView() {
    if (!window.SearchView?.SearchViewController || !this.ideShell) return;
    this.searchView = new window.SearchView.SearchViewController({
      document,
      getTerminalManager: () => this,
    });
    this.ideShell.addView({
      id: window.IdeShell.VIEW_SEARCH,
      icon: "search",
      title: "Search",
      mount: (container) => this.searchView.mount(container),
      unmount: () => this.searchView.unmount(),
      resize: () => this.searchView.resize(),
    });
  }

  // Explorer file open: route to an editor TAB in IDE mode, else the modal.
  // The explorer passes the click intent: a single open action previews; a
  // double-click pins (VS Code semantics). Terminal-mode modal is unchanged.
  handleExplorerOpenFile(path, { pinned = false } = {}) {
    if (this.isIdeModeActive() && this.editorTabs) {
      this.editorTabs.openFile(path, { preview: !pinned });
      return;
    }
    void this.openFileInEditor(path);
  }

  // Is the IDE editor area live (rendered IDE mode)? Tabs only make sense then.
  isIdeModeActive() {
    return this.ideShell?.renderedMode?.() === "ide" && this.ideShell?.rendered;
  }

  // Mount a file editor into a tab body via FileEditor.mountInto (reuses the
  // gated load + the phase-3 gutter). Editing the file pins the preview tab
  // (VS Code "edit promotes to pinned"). The returned handle drives refresh.
  // False when the tab stays but shows only why the file could not be read.
  async mountEditorFileTab(hostEl, tab) {
    if (!this.fileEditor?.mountInto) return;
    const key = window.EditorTabs.tabKey(tab);
    let failure = null;
    const handle = await this.fileEditor.mountInto(hostEl, tab.ref, {
      onEdit: () => this.editorTabs?.model.pin(key),
      // Seed the initial debounce from the current editor.autosave setting
      // (applyEditorAutosave keeps every ALREADY-open tab's interval live —
      // this only covers the mount-time value for a freshly opened tab).
      autosaveMs: this.editorAutosaveMs ?? null,
      onLoadFailure: (answer) => (failure = answer),
    });
    if (!handle) {
      // The server was away, busy or cannot show this file: the tab stays and
      // says so. Closing it here would also take it out of the saved tabs.
      if (failure && ![403, 404].includes(failure.status)) {
        const line = document.createElement("p");
        line.className = "muted";
        line.textContent = failure.text;
        hostEl.replaceChildren(line);
        return false;
      }
      // Binary by its name, 403 or 404: drop the tab so we don't leave an
      // empty body. Silent — matches the revalidation contract.
      this.editorTabs?.closeKey(key);
      return;
    }
    // Wrap save() with a minimal success toast (failures already surface their
    // own alert from mountInto's save). The Mod-s keymap inside the editor view
    // routes through this wrapped handle, so a successful Ctrl/Cmd+S flashes
    // "Saved" — keeping feedback cheap without a status bar. Autosave also
    // goes through this wrapper; it stays quiet while autosave is on.
    const innerSave = handle.save;
    if (typeof innerSave === "function") {
      handle.save = async () => {
        const ok = await innerSave();
        if (ok && !this.editorAutosaveMs) {
          this.notify({
            key: "editor-save",
            kind: "success",
            title: "Saved",
            body: String(tab.ref || "").split("/").pop(),
            timeoutMs: 2000,
          });
        }
        return ok;
      };
    }
    this.editorTabHandles?.set(key, handle);
  }

  // Open-at-line: scroll the live editor for a tab to a 1-based line + place the
  // cursor there. Reuses the tab's CodeMirror EditorView handle (handle.view).
  // Best-effort + total: a missing handle/view or out-of-range line is a no-op,
  // so a search hit on a file that since shrank never throws.
  async revealEditorTabLine(key, target) {
    if (!key || !target) return;
    const line = Number.isFinite(target.line) ? target.line : 1;
    const col = Number.isFinite(target.col) ? target.col : 1;
    const handle = this.editorTabHandles?.get(key);
    const view = handle?.view;
    if (!view?.state?.doc || typeof view.dispatch !== "function") return;
    try {
      const cm = await import("/vendor/codemirror.js");
      const doc = view.state.doc;
      const lineNo = Math.min(Math.max(1, line), doc.lines);
      const lineInfo = doc.line(lineNo);
      // Clamp the column to the line length; col is 1-based.
      const anchor = Math.min(
        lineInfo.from + Math.max(0, col - 1),
        lineInfo.to,
      );
      view.dispatch({
        selection: { anchor },
        effects: cm.EditorView.scrollIntoView(anchor, { y: "center" }),
      });
      try {
        view.focus();
      } catch {
        // best-effort focus
      }
    } catch {
      // best-effort — never break the open on a reveal failure
    }
  }

  // Mount a merge diff into a tab body, reusing the git panel's renderMergeDiff
  // machinery. The diff ref carries everything needed to re-fetch both sides.
  // Mount the settings UI into a settings editor tab body. Builds the content
  // element once (settingsManager.buildContent is idempotent) and appends it.
  // No handle registration needed — settings has no CodeMirror view to destroy.
  async mountEditorSettingsTab(hostEl) {
    if (!this.settingsManager) {
      this.settingsManager = new SettingsManager({
        settingsStore: this.settingsStore,
        runtime: this.settingsRuntime,
      });
    }
    const content = this.settingsManager.buildContent();
    hostEl.appendChild(content);
    await this.settingsManager.render();
    if (hostEl.isConnected && hostEl.getClientRects().length)
      this.settingsManager.focusSearch();
  }

  // Mount the full-width Task Board into the editor-area tab body: a second
  // TasksViewController instance in the "board" variant. It shares the live
  // taskState + operations on this manager (its own poll subscription is torn
  // down via the editorTabHandles destroy hook when the tab closes).
  mountEditorTasksTab(hostEl) {
    if (!window.TasksView?.TasksViewController) return;
    const view = new window.TasksView.TasksViewController({
      document,
      getTaskManager: () => this,
      variant: "board",
    });
    view.mount(hostEl);
    this.editorTabHandles?.set("tasks:board", {
      destroy: () => view.dispose(),
      refresh: () => {},
    });
  }

  // Can the Task Board editor tab open right now? (IDE mode with live tabs.)
  canOpenTaskBoardTab() {
    return Boolean(this.isIdeModeActive() && this.editorTabs);
  }

  // Open (or focus) the singleton Task Board editor tab.
  openTaskBoardTab() {
    if (!this.canOpenTaskBoardTab()) return;
    this.editorTabs.openTasksBoard();
  }

  // Close the active editor tab (palette command). Goes through
  // requestCloseKey — the single user-initiated-close chokepoint — so a
  // dirty file tab still prompts before discarding.
  closeActiveEditorTabFromPalette() {
    if (!this.isIdeModeActive() || !this.editorTabs) return;
    const key = this.editorTabs.model.state.activeKey;
    if (!key) return;
    this.editorTabs.requestCloseKey(key);
  }

  // Activate the next/previous editor tab (direction +1/-1), wrapping around.
  // No-op with 0 or 1 tabs (nothing to step to).
  stepActiveEditorTab(direction) {
    if (!this.isIdeModeActive() || !this.editorTabs) return;
    const state = this.editorTabs.model.state;
    const tabs = Array.isArray(state?.tabs) ? state.tabs : [];
    if (tabs.length < 2) return;
    const keys = tabs.map((tab) => window.EditorTabs.tabKey(tab));
    const currentIndex = keys.indexOf(state.activeKey);
    if (currentIndex < 0) return;
    const nextIndex = (currentIndex + direction + keys.length) % keys.length;
    this.editorTabs.model.activate(keys[nextIndex]);
  }

  // False when the tab shows only why a side could not be read.
  async mountEditorDiffTab(hostEl, tab) {
    const r = tab.ref || {};
    const key = window.EditorTabs.tabKey(tab);
    const showFailure = (text) => {
      hostEl.replaceChildren();
      const err = document.createElement("p");
      err.className = "muted";
      err.textContent = text;
      hostEl.appendChild(err);
      return false;
    };
    try {
      const [original, modified] = await this.fetchDiffTabSources(r);
      const error = original.error || modified.error;
      if (error) return showFailure(error);
      // Reuse the GitManager's CodeMirror merge-view machinery (split/inline per
      // the diff-layout preference) — rendered into the tab body, not #git-diff.
      if (window.gitManager?.renderMergeDiffInto) {
        const view = await window.gitManager.renderMergeDiffInto(
          hostEl,
          original.text,
          modified.text,
          r.relPath,
        );
        // Register a teardown handle so closing/clearing the tab destroys the
        // live CodeMirror EditorView/MergeView (symmetric with the file path);
        // otherwise diff views leak listeners + state. The handle's no-op
        // refresh keeps refreshActiveEditorTab() total across tab types.
        if (view?.destroy) {
          this.editorTabHandles?.set(key, {
            destroy: () => view.destroy(),
            refresh: () => {},
          });
        }
      }
    } catch {
      return showFailure("Failed to load diff.");
    }
  }

  // The repository's top folder git named for a git panel folder, from the
  // shared status cache (fetched once when absent); null when unknown. A diff
  // tab's relPath is a status path, relative to that top folder.
  async gitRepoRoot(cwd) {
    try {
      return gitStatusTop(await this.gitStatusStore?.getStatus?.(cwd));
    } catch {
      return null;
    }
  }

  // True when the cached status of a git panel folder says the server could
  // not tell where its paths belong (rootUnknown): no file place is built.
  async gitRepoRootUnknown(cwd) {
    try {
      return gitStatusRootUnknown(await this.gitStatusStore?.getStatus?.(cwd));
    } catch {
      return false;
    }
  }

  // Resolve a diff tab's two document sides through the gated git/file
  // endpoints: each is { text }, or { error } with the sentence to show.
  async fetchDiffTabSources(ref) {
    const cwd = ref.cwd || this.currentCwd || "";
    const relPath = ref.relPath;
    const mode = ref.mode || "working";
    const read = async (url) => {
      try {
        const res = await fetch(url);
        return { status: res.status, body: await res.json().catch(() => null) };
      } catch (err) {
        console.error("Diff side read error:", err);
        return null;
      }
    };
    const showAt = async (commit, options) => {
      const params = new URLSearchParams({ cwd, commit, path: relPath });
      return gitShowSide(await read(`/api/git/show?${params.toString()}`), options);
    };
    // The older side of a first commit, or of a repository without a commit.
    const showBefore = (commit) => showAt(commit, { noCommitIsEmpty: true });
    const worktree = async () => {
      // No guessed place: a file that is not there would look deleted.
      const top = await this.gitRepoRoot(cwd);
      if (!top) return { error: GIT_TOP_UNKNOWN_NOTICE };
      const abs = gitTopFilePath(cwd, relPath, top);
      return gitDiskSide(
        await read(`/api/files/content?path=${encodeURIComponent(abs)}`),
      );
    };
    if (mode === "staged") {
      // Staged side: the gated /api/git/show route maps "INDEX" → git's :0
      // (server rejects a raw ":0" — its commit regex disallows the colon).
      return Promise.all([showBefore("HEAD"), showAt("INDEX")]);
    }
    if (mode === "commit" && ref.commit) {
      return Promise.all([showBefore(`${ref.commit}~1`), showAt(ref.commit)]);
    }
    if (mode === "conflict") {
      // Merge conflict (Track D slice D3): ours (index stage 2) vs theirs
      // (index stage 3) — the gated /api/git/show route maps the STAGE2/
      // STAGE3 sentinels to git's :2/:3. Never the raw working file, which
      // still carries the conflict markers.
      return Promise.all([showAt("STAGE2"), showAt("STAGE3")]);
    }
    // working tree (default): HEAD vs the on-disk file.
    return Promise.all([showBefore("HEAD"), worktree()]);
  }

  // Open a diff as an editor tab (the SCM list in slice 5 calls this). cwd
  // defaults to the active git panel cwd so an explicit cwd is optional.
  openDiffTab({ relPath, mode = "working", cwd, commit, title } = {}) {
    if (!this.editorTabs || !relPath) return;
    this.editorTabs.openDiff({
      relPath,
      mode,
      cwd:
        cwd ||
        window.gitManager?.state?.cwd ||
        window.gitManager?.currentCwd ||
        this.currentCwd ||
        "",
      commit,
      title:
        title ||
        `${relPath} (${
          mode === "staged"
            ? "Staged"
            : mode === "commit"
              ? "Commit"
              : mode === "conflict"
                ? "Merge Conflict"
                : "Working Tree"
        })`,
    });
  }

  // Refresh (measure) the active editor-tab body after a resize / activation.
  refreshActiveEditorTab() {
    const tab = this.editorTabs?.model.activeTab?.();
    if (!tab) return;
    const key = window.EditorTabs.tabKey(tab);
    this.editorTabHandles?.get(key)?.refresh?.();
  }

  // Persist + revalidated restore (Codex xhigh). Reads the v3 descriptors and
  // re-opens each through the gated file/git endpoints; a tab that cannot be
  // opened again (canReopenTab) is SILENTLY dropped. Only runs in IDE mode
  // (the editor area must exist); terminal mode leaves the descriptors persisted.
  async restoreEditorTabs() {
    // First of all: every call makes an older restore stale, also one that
    // then has nothing to do.
    const restore = (this.editorTabsRestore = {});
    if (!this.editorTabs || !this.isIdeModeActive()) return;
    // The person's account is turned off: no file can be read, and Settings,
    // which the page closed then (closeOpenSettings), must not come back.
    if (window.AccessDenied?.callerAccountOff?.()) return;
    const raw = this.settingsStore?.get(
      window.EditorTabs.EDITOR_TABS_KEY,
      null,
    );
    const restored = window.EditorTabs.deserializeTabs(raw);
    if (!restored.tabs.length) return;
    const survived = await window.EditorTabs.filterRestoredTabs(
      restored,
      (tab) => this.canReopenTab(tab),
    );
    // A later restore has begun meanwhile: its settings count.
    if (this.editorTabsRestore !== restore) return;
    if (window.AccessDenied?.callerAccountOff?.()) return; // since then
    // A tab opened while the server was asked stays, after the restored ones.
    const { tabKey } = window.EditorTabs;
    const keys = new Set(survived.tabs.map(tabKey));
    const open = this.editorTabs.model.state.tabs.filter((tab) => !keys.has(tabKey(tab)));
    this.setRestoredEditorTabs({ ...survived, tabs: [...survived.tabs, ...open] });
  }

  // The model tells its hook at once, so the mark covers this one call.
  setRestoredEditorTabs(state) {
    this.restoringEditorTabs = true;
    try {
      this.editorTabs.restoreState(state);
    } finally {
      this.restoringEditorTabs = false;
    }
  }

  // Probe whether a persisted tab can still be opened through the capability
  // layer. We attempt the SAME gated load(s) the body mount would do. A file tab
  // is dropped only when the answer says that the file is not there (404) or
  // that the person may not open it (403); after any other failure, no answer
  // among them, it stays, and opening it says why. A diff tab has a rule of its
  // own (canReopenDiffTab). The probe never renders — it only validates access +
  // existence.
  async canReopenTab(tab) {
    // Settings tabs: always restorable — no network probe needed (Codex fix 1,
    // type-scoped restore). filterRestoredTabs handles deduplication.
    if (tab.type === window.EditorTabs.TAB_SETTINGS) return true;
    try {
      if (tab.type === window.EditorTabs.TAB_DIFF) {
        return await this.canReopenDiffTab(tab);
      }
      const res = await fetch(
        `/api/files/content?path=${encodeURIComponent(tab.ref)}`,
      );
      return ![403, 404].includes(res.status);
    } catch {
      return true;
    }
  }

  // Diff-tab revalidation. A diff renders through one or two GATED endpoints
  // depending on its mode; every probe it needs must be "renderable" or the tab
  // is dropped. NOT renderable = 400 (malformed ref) and 401/403 (access denied →
  // root no longer authorized). Everything else is renderable, no answer too: a
  // 404 is a legitimate add/delete side of a diff (a file that doesn't exist on
  // one of the two compared refs), and after any other failure the tab says why,
  // as one opened by hand. For the file on the disk a 403 with `missing` is that
  // 404 where per-user isolation is off (gitDiskSide in git-error.js). We require
  // ALL probes to be renderable, so an access-denied git side drops even if the
  // working file is still readable.
  async canReopenDiffTab(tab) {
    const r = tab.ref || {};
    const cwd = (r.cwd || this.currentCwd || "").replace(/\/$/, "");
    const mode = r.mode || "working";

    // Probe a gated endpoint. `missing`: a 403 that says so is a deleted file.
    const probe = async (url, { missing = false } = {}) => {
      const res = await fetch(url).catch(() => null);
      if (missing && res?.status === 403)
        return (await res.json().catch(() => null))?.missing === true;
      return ![400, 401, 403].includes(res?.status);
    };
    const showProbe = (commit) =>
      probe(
        `/api/git/show?${new URLSearchParams({ cwd, commit, path: r.relPath }).toString()}`,
      );
    const fileProbe = async () => {
      // No guessed place: keep the tab; opening it says git is busy.
      if (await this.gitRepoRootUnknown(cwd)) return true;
      const root = await this.gitRepoRoot(cwd);
      const abs = gitTopFilePath(cwd, r.relPath, root);
      return probe(`/api/files/content?path=${encodeURIComponent(abs)}`, {
        missing: true,
      });
    };

    // Map mode → the exact (endpoint, ref) probes the diff actually renders.
    let probes;
    if (mode === "staged") {
      // HEAD vs the staged INDEX (the /api/git/show route maps "INDEX" → :0).
      probes = [showProbe("HEAD"), showProbe("INDEX")];
    } else if (mode === "commit" && r.commit) {
      // commit~1 vs commit.
      probes = [showProbe(`${r.commit}~1`), showProbe(r.commit)];
    } else if (mode === "conflict") {
      // Merge conflict: ours (STAGE2 → :2) vs theirs (STAGE3 → :3).
      probes = [showProbe("STAGE2"), showProbe("STAGE3")];
    } else {
      // working tree (default): HEAD vs the on-disk working file.
      probes = [showProbe("HEAD"), fileProbe()];
    }

    const results = await Promise.all(probes);
    // Conflict diffs are meaningful with a single existing stage (UD/DU/AU/UA
    // — one side deleted/absent renders ours-vs-empty; showAt() already
    // substitutes "" for a missing stage). Only a conflict with NO stage at
    // all (DD) has nothing to show. Every other mode needs both sides.
    if (mode === "conflict") return results.some(Boolean);
    return results.every(Boolean);
  }

  // Show the IDE toggle only on desktop; keep its pressed state in sync and let
  // the controller reconcile the rendered mode to the current viewport.
  syncIdeAffordance() {
    const btn = document.getElementById("ide-toggle-btn");
    const desktop = this.isWindowedSurfaces();
    if (btn) {
      btn.hidden = !desktop;
      const ide = this.ideShell?.renderedMode?.() === "ide";
      btn.classList.toggle("active", ide);
      btn.setAttribute("aria-pressed", ide ? "true" : "false");
    }
    // Re-apply so a viewport crossing 768px docks/undocks correctly.
    this.ideShell?.applyMode();
  }

  toggleIdeMode() {
    if (!this.ideShell || !this.isWindowedSurfaces()) return;
    this.ideShell.toggle();
    this.syncIdeAffordance();
  }

  // Run BEFORE the shell reparents #file-explorer into the sidebar. If the Files
  // surface-window currently HOSTS the explorer element, release it FIRST so the
  // reparent doesn't race stale surface-window state / no-op against a moved node.
  // Other floating windows are left as-is (they float above the shell — pop-out/
  // dock is slice 3).
  beforeEnterIdeMode() {
    this.releaseSurfaceWindowContent(
      "files",
      document.getElementById("file-explorer"),
    );
  }

  // Entering IDE mode (after reparent): the `body.ide-mode` class (set by the
  // controller) docks the terminal container to the bottom panel via CSS only —
  // no PTY touch. Close the terminal-mode settings SurfaceWindow if open so
  // there aren't two settings UIs simultaneously (Codex fix 7). "files" is
  // handled separately (reparented into the sidebar, not closed) — every
  // OTHER floating surface window (tasks/git/editor) is closed here too:
  // those windows are positioned relative to the whole viewport, so left
  // open they'd float on top of the freshly-painted IDE shell, visually
  // disconnected from it.
  onEnterIdeMode() {
    ["settings", "tasks", "git", "editor"].forEach((id) =>
      this.surfaceWindowManager?.close(id),
    );
    // Setup/Sessions windows follow the same rule (they still open as
    // floating windows inside IDE mode, like Tasks). Close them through their
    // own paths so the countdown timer and aria state stop with them.
    if (this.isPanelInSurfaceWindow(this.getSessionsPanel())) {
      this.closeSessionsPanel({ restoreFocus: false });
    }
    if (this.isPanelInSurfaceWindow(this.getSetupPanel())) {
      this.closeSetupPanel({ restoreFocus: false });
    }
    if (this.isPanelInSurfaceWindow(this.getMonitorPanel())) {
      this.closeMonitorPanel({ restoreFocus: false });
    }
    // The scrollback-search overlay is positioned relative to the active
    // terminal's tile, which the IDE reflow can detach/resize mid-session —
    // close it rather than let it float over stale geometry (bug A2).
    this.closeTerminalSearch();
    this.applyIdeDockHeight();
    this.ensureIdeExplorerLoaded();
    this.syncAgentsPanelVisibility({ refit: false });
  }

  // Leaving IDE mode: removing `body.ide-mode` (by the controller) restores the
  // full-bleed TileManager presentation exactly (we only toggled CSS + moved one
  // element). The explorer's prior state is restored via restoreExplorerPresentation.
  // We do NOT auto-spawn a SurfaceWindow for settings on exit (Codex fix 7).
  onExitIdeMode() {
    // Same rationale as onEnterIdeMode: the terminal reparents back to the
    // TileManager layout, so any open search overlay must be disposed rather
    // than left bound to a container it's about to leave.
    this.closeTerminalSearch();
    // The Agents panel returns according to its setting.
    this.syncAgentsPanelVisibility({ refit: false });
  }

  // In IDE mode the Explorer lives permanently in the sidebar, so it must load the
  // active workspace's directory itself (the legacy Files surface is what loads it
  // in terminal mode). No-op once the active workspace's tree is loaded — so the
  // frequent afterRender/workspace-sync calls never re-open or reset a browsed
  // subdirectory. Only acts on first load or when the active workspace changed.
  ensureIdeExplorerLoaded() {
    if (!this.fileExplorer || !this.isIdeModeActive()) return;
    const { workspaceId, cwd } = this.getActiveWorkspaceContext();
    if (!workspaceId) return;
    const sameWorkspace = this.fileExplorer.currentWorkspaceId === workspaceId;
    const hasItems =
      this.fileExplorer.getWorkspaceItems(workspaceId).length > 0;
    if (sameWorkspace && hasItems) return;
    const targetPath = this.fileExplorer.openForWorkspace(workspaceId, cwd);
    if (targetPath) void this.fileExplorer.loadDir(targetPath, workspaceId);
  }

  // Snapshot the focus target before a mode switch. An active terminal wins (its
  // xterm is the natural focus); else, if the explorer holds focus, remember it.
  captureIdeFocusTarget() {
    const activeId = this.activeId || null;
    const active = this.terminals.get(activeId);
    if (active?.terminal) {
      return window.IdeShell.captureFocusTarget({ activeTerminalId: activeId });
    }
    const explorerEl = document.getElementById("file-explorer");
    const ae = document.activeElement;
    const focusInExplorer = Boolean(
      explorerEl && ae && explorerEl.contains(ae),
    );
    return window.IdeShell.captureFocusTarget({
      activeControl: focusInExplorer ? "explorer" : null,
    });
  }

  // Refocus the resolved target on the live DOM (the controller already checked
  // the terminal still exists). Best-effort — never throws into the switch.
  restoreIdeFocusTarget(target) {
    if (!target) return;
    if (target.kind === "terminal" && target.terminalId) {
      this.focusTerminal(target.terminalId, { ensureVisible: true });
      return;
    }
    if (target.kind === "control" && target.control === "explorer") {
      const explorerEl = document.getElementById("file-explorer");
      if (!explorerEl) return;
      // Focus the first focusable explorer control, else the container itself.
      const focusable = explorerEl.querySelector(
        'button, [href], input, [tabindex]:not([tabindex="-1"])',
      );
      (focusable || explorerEl).focus?.({ preventScroll: true });
    }
  }

  // Flat DOM read of the explorer's prior presentation (parent, open, surface
  // window host) for a lossless restore on IDE exit.
  readExplorerPresentation() {
    const explorerEl = document.getElementById("file-explorer");
    const parent = explorerEl?.parentElement || null;
    const inSurfaceWindow = Boolean(
      parent?.classList?.contains("surface-window-body"),
    );
    return {
      parentId: parent?.id || null,
      isOpen: Boolean(explorerEl && !explorerEl.classList.contains("hidden")),
      surfaceWindow: inSurfaceWindow ? "files" : null,
    };
  }

  // Restore the explorer to its captured prior presentation on IDE exit. If it
  // was OPEN before, re-present it (in a surface window when that's where it was);
  // if it was CLOSED, keep it closed in #app. Never force-hides an open explorer.
  restoreExplorerPresentation(state) {
    const explorerEl = document.getElementById("file-explorer");
    if (!explorerEl) return;
    const home = document.getElementById("app");
    if (home && explorerEl.parentElement !== home) home.appendChild(explorerEl);

    const wasOpen = Boolean(state?.isOpen);
    if (!wasOpen) {
      // Closed before IDE → keep closed. Rebind the view to the home skeleton.
      explorerEl.classList.add("hidden");
      const view = this.fileExplorer;
      if (view) {
        view.unmount?.();
        view.mount?.(explorerEl);
        view.isOpen = false;
      }
      return;
    }

    // Open before IDE → re-open via the normal path (this rebinds + re-presents,
    // re-hosting in the Files surface-window on desktop just like the user left it).
    explorerEl.classList.remove("hidden");
    const view = this.fileExplorer;
    if (view) {
      view.unmount?.();
      view.mount?.(explorerEl);
    }
    void this.openFileExplorer();
  }

  // --- IDE Explorer pop-out window (slice 3) --------------------------------

  // Open (or reuse) the floating Explorer SurfaceWindow and host the given
  // #file-explorer element in it. Returns the window body element so the IDE
  // shell controller can run its ViewHost rebind against it (the SAME element +
  // controller are reused — no recreation). Synchronous: by the time IDE mode is
  // active the surface-window manager + settings are already resolved.
  detachIdeExplorerWindow(explorerEl) {
    const manager = this.surfaceWindowManager;
    if (!manager || !explorerEl) return null;
    if (!manager.get(IDE_EXPLORER_WINDOW_ID)) {
      manager.register({
        id: IDE_EXPLORER_WINDOW_ID,
        title: "Explorer",
        icon: "▤",
        // Default bounds when no saved geometry exists; the manager prefers the
        // persisted windows.layout entry for this id when present.
        bounds: { x: 6, y: 6, width: 30, height: 80 },
        // Closing via the window's × docks the Explorer back to the sidebar.
        onClose: () => this.ideShell?.dockExplorer(),
      });
    }
    const win = manager.get(IDE_EXPLORER_WINDOW_ID);
    if (!win?.bodyEl) return null;
    if (explorerEl.parentElement !== win.bodyEl) {
      win.bodyEl.appendChild(explorerEl);
    }
    manager.open(IDE_EXPLORER_WINDOW_ID);
    return win.bodyEl;
  }

  // Close the floating Explorer window (used when docking back to the sidebar or
  // when leaving IDE mode). The controller reparents the element out separately.
  dockIdeExplorerWindow() {
    this.surfaceWindowManager?.close(IDE_EXPLORER_WINDOW_ID);
  }

  setDockHeight(pct) {
    this.dockState.heightPct =
      window.SurfaceWindows?.clampDockHeight?.(pct) ?? this.dockState.heightPct;
    this.applyDockState();
  }

  // Drag the IDE terminal-panel sash. Measures the IDE main column so the split
  // is scoped to grid-column 3 and never reaches the sidebar. Persists to its own
  // --ide-terminal-height var + dock.ide key, independent of the sessions dock.
  startIdeTerminalSashDrag(e) {
    e.preventDefault();
    const col = this.ideShell?.mainColumnEl;
    if (!col) return;
    const rect = col.getBoundingClientRect();
    const sash = this.ideShell?.terminalSashEl;
    sash?.classList.add("dragging");
    const apply = (clientY) => {
      const pct = ((rect.bottom - clientY) / Math.max(rect.height, 1)) * 100;
      this.ideDockHeightPct =
        window.SurfaceWindows?.clampDockHeight?.(pct) ?? this.ideDockHeightPct;
      this.applyIdeDockHeight();
      window.dispatchEvent(new Event("resize"));
    };
    const onMove = (ev) => apply(ev.clientY);
    const onEnd = () => {
      document.removeEventListener("pointermove", onMove);
      document.removeEventListener("pointerup", onEnd);
      document.removeEventListener("pointercancel", onEnd);
      sash?.classList.remove("dragging");
      this.settingsStore?.set("dock.ide", {
        heightPct: this.ideDockHeightPct,
      });
      // Per-move work above only sets the CSS var + fires a debounced
      // synthetic `resize` (window listener refits just the ACTIVE terminal,
      // 150ms later, and never calls refresh()). That leaves a gap where a
      // fast drag-and-release can settle on a stale/corrupted paint for any
      // terminal that isn't the active one. Explicitly run the full
      // fit -> resize(force) -> refresh sequence for every currently visible
      // terminal right now instead of relying on that debounce (bug A3b).
      for (const [id, t] of this.terminals) {
        if (!t?.element || t.element.offsetParent === null) continue;
        this.performReconnectLayoutSync(id, { forceResize: true });
      }
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onEnd);
    document.addEventListener("pointercancel", onEnd);
  }

  startDockSashDrag(e) {
    e.preventDefault();
    const area = document.getElementById("workspace-area");
    if (!area) return;
    const rect = area.getBoundingClientRect();
    this.dockSash?.classList.add("dragging");
    const onMove = (ev) => {
      const pct = ((rect.bottom - ev.clientY) / Math.max(rect.height, 1)) * 100;
      this.dockState.heightPct =
        window.SurfaceWindows?.clampDockHeight?.(pct) ??
        this.dockState.heightPct;
      this.applyDockState({ persist: false });
    };
    const onUp = () => {
      document.removeEventListener("pointermove", onMove);
      this.dockSash?.classList.remove("dragging");
      this.applyDockState();
    };
    document.addEventListener("pointermove", onMove);
    document.addEventListener("pointerup", onUp, { once: true });
  }

  async openFileInEditor(path) {
    if (!this.fileEditor) return;
    // open() returns false when the file is not shown (a binary file, a fetch
    // error, or the person kept the unsaved text of the open file). The editor
    // then keeps the file, title and window it had.
    if (!(await this.fileEditor.open(path))) return;
    const modal = document.getElementById("file-editor-modal");
    if (!modal || modal.classList.contains("hidden")) return;
    if (this.isWindowedSurfaces()) {
      const win = await this.openSurfaceWindow("editor", {
        title: path,
        icon: "✎",
        contentEl: modal,
        bounds: { x: 12, y: 6, width: 76, height: 86 },
        minWidthPx: 480,
        minHeightPx: 320,
        onClose: () => this.fileEditor.close(),
      });
      win?.setTitle(path);
    } else {
      this.releaseSurfaceWindowContent("editor", modal);
      // As sheets (phones), the Files sheet sits above the editor, so a file
      // opened from it would open out of sight: close Files, the editor is
      // then in view.
      if (this.getRightSurface() === "files") this.closeFileExplorer();
    }
  }

  // Panels originally live in #app; sheets expect them there. Used when a
  // panel opens in sheet mode after having been mounted in a window.
  releaseSurfaceWindowContent(id, contentEl) {
    if (!contentEl) return;
    this.surfaceWindowManager?.close(id);
    if (contentEl.parentElement?.classList?.contains("surface-window-body")) {
      document.getElementById("app")?.appendChild(contentEl);
    }
  }

  async openFileExplorer() {
    if (!this.fileExplorer) return null;
    if (window.AccessDenied?.callerAccountOff?.()) return this.explainAccountOff();

    const { workspaceId, cwd } = this.getActiveWorkspaceContext();
    if (!workspaceId) return null;

    if (this.isWindowedSurfaces()) {
      // Windows coexist — no mutual exclusion with the git panel.
      await this.openSurfaceWindow("files", {
        title: "Files",
        icon: "▤",
        contentEl: document.getElementById("file-explorer"),
        bounds: { x: 64, y: 4, width: 34, height: 92 },
        onClose: () => this.closeFileExplorer(),
      });
    } else {
      this.releaseSurfaceWindowContent(
        "files",
        document.getElementById("file-explorer"),
      );
      if (
        window.gitManager &&
        !window.gitManager.panel?.classList.contains("hidden")
      ) {
        window.gitManager.hide();
      }
    }

    // The breadcrumb needs the allowed roots (cached after the first time).
    await this.ensureAllowedRoots();
    const targetPath = this.fileExplorer.openForWorkspace(workspaceId, cwd);
    this.rightSurface = "files";

    if (targetPath) {
      await this.fileExplorer.loadDir(targetPath, workspaceId);
    }

    this.syncSurfaceButtonState();
    return targetPath;
  }

  closeFileExplorer() {
    this.fileExplorer?.close();
    this.surfaceWindowManager?.close("files");
    this.getRightSurface();
    this.syncSurfaceButtonState();
  }

  async toggleFileExplorer() {
    if (this.getRightSurface() === "files") {
      this.closeFileExplorer();
      return;
    }
    await this.openFileExplorer();
  }

  async openGitPanel() {
    if (window.AccessDenied?.callerAccountOff?.()) return this.explainAccountOff();
    const { cwd } = this.getActiveWorkspaceContext();
    if (!cwd) return null;

    if (this.isWindowedSurfaces()) {
      if (window.gitManager?.panel) {
        await this.openSurfaceWindow("git", {
          title: "Git",
          icon: "⎇",
          contentEl: window.gitManager.panel,
          bounds: { x: 50, y: 0, width: 50, height: 100 },
          minWidthPx: 480,
          minHeightPx: 320,
          onClose: () => this.closeGitPanel(),
        });
      }
    } else {
      this.releaseSurfaceWindowContent("git", window.gitManager?.panel);
      if (this.fileExplorer?.isOpen) {
        this.fileExplorer.close();
      }
    }

    this.rightSurface = "git";
    const result = await window.gitManager?.show(cwd);
    this.syncSurfaceButtonState();
    return result;
  }

  closeGitPanel() {
    window.gitManager?.hide();
    this.surfaceWindowManager?.close("git");
    this.getRightSurface();
    this.syncSurfaceButtonState();
  }

  async toggleGitPanel() {
    if (this.getRightSurface() === "git") {
      this.closeGitPanel();
      return;
    }
    await this.openGitPanel();
  }

  async syncRightSurfaceForWorkspace() {
    if (this.isIdeModeActive()) this.ensureIdeExplorerLoaded();
    const surface = this.getRightSurface();
    const { workspaceId, cwd } = this.getActiveWorkspaceContext();
    if (!workspaceId) return;

    if (surface === "files") {
      const targetPath = this.fileExplorer?.openForWorkspace(workspaceId, cwd);
      if (targetPath) {
        await this.fileExplorer.loadDir(targetPath, workspaceId);
      }
      return;
    }

    if (surface === "git") {
      await window.gitManager?.show(cwd);
    }
  }

  setupKeyboardShortcuts() {
    document.addEventListener("keydown", (e) => {
      if (this.handledPaneShortcutEvents.has(e)) return;
      if (
        (e.ctrlKey || e.metaKey) &&
        e.shiftKey &&
        e.key.toLowerCase() === "p"
      ) {
        e.preventDefault();
        this.toggleCommandPalette();
        return;
      }
      // Ctrl+P — quick-open is the default no-prefix palette experience;
      // opens the SAME palette as Ctrl+Shift+P. preventDefault is essential
      // here (unlike the shift variant, plain Ctrl/Cmd+P is the browser's
      // print-dialog shortcut).
      if (
        (e.ctrlKey || e.metaKey) &&
        !e.shiftKey &&
        e.key.toLowerCase() === "p"
      ) {
        e.preventDefault();
        this.toggleCommandPalette();
        return;
      }
      if (this.isCommandPaletteOpen()) {
        return;
      }
      // Keys a text field uses itself (CodeMirror: Ctrl+G find next,
      // Alt+Shift+arrows select or copy lines; macOS: Alt+Shift+arrows select
      // words) stay with the field. The terminal is not a text field here.
      const inTextField = isKeyInTextField(e);
      if (e.ctrlKey && e.key === "n") {
        e.preventDefault();
        this.createTerminal();
      }
      if (e.ctrlKey && e.key === "w" && this.activeId) {
        e.preventDefault();
        this.closeTerminal(this.activeId);
      }
      if (
        e.ctrlKey &&
        e.key === "g" &&
        !inTextField &&
        this.terminals.size >= 2
      ) {
        e.preventDefault();
        this.groupWithPrevious();
      }
      if (e.ctrlKey && e.shiftKey && e.key === "G") {
        e.preventDefault();
        this.ungroupCurrent();
      }
      if (e.ctrlKey && e.shiftKey && e.key === "D") {
        e.preventDefault();
        this.splitWorkspace();
      }
      // Agents panel (Ctrl+Shift+L) and Next agent (Ctrl+Shift+X): like every
      // Ctrl+Shift+letter they produce no terminal input, so they work inside
      // a terminal too.
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "l") {
        e.preventDefault();
        this.toggleAgentsPanel();
      }
      if (e.ctrlKey && e.shiftKey && !e.altKey && e.key.toLowerCase() === "x") {
        e.preventDefault();
        void this.goToNextAgent();
      }
      if (e.ctrlKey && e.key >= "1" && e.key <= "9") {
        e.preventDefault();
        this.switchToIndex(parseInt(e.key));
      }
      if (e.ctrlKey && e.key === "Tab") {
        e.preventDefault();
        this.switchToNext(e.shiftKey ? -1 : 1);
      }
      if (
        !inTextField &&
        e.altKey &&
        e.shiftKey &&
        e.key === "ArrowRight"
      ) {
        e.preventDefault();
        this.switchToNext(1);
      }
      if (!inTextField && e.altKey && e.shiftKey && e.key === "ArrowLeft") {
        e.preventDefault();
        this.switchToNext(-1);
      }
      if (
        !inTextField &&
        e.altKey &&
        e.shiftKey &&
        e.key === "ArrowDown" &&
        this.switchToAdjacentPane(1)
      ) {
        e.preventDefault();
        return;
      }
      if (
        !inTextField &&
        e.altKey &&
        e.shiftKey &&
        e.key === "ArrowUp" &&
        this.switchToAdjacentPane(-1)
      ) {
        e.preventDefault();
        return;
      }
      // Ctrl+Shift+F is the documented scrollback search everywhere (inside a
      // terminal it is caught by the xterm key handler first). Plain Ctrl+F
      // only reaches here outside a terminal; it keeps working as before.
      if (e.ctrlKey && e.key.toLowerCase() === "f") {
        e.preventDefault();
        this.openTerminalSearch();
      }
      if (e.key === "F11") {
        e.preventDefault();
        this.toggleFullscreen();
      }
      if (
        e.key === "Escape" &&
        document.body.classList.contains("fullscreen")
      ) {
        e.preventDefault();
        this.toggleFullscreen();
      }
      if (e.ctrlKey && (e.key === "+" || e.key === "=")) {
        e.preventDefault();
        this.changeFontSize(1);
      }
      if (e.ctrlKey && e.key === "-") {
        e.preventDefault();
        this.changeFontSize(-1);
      }
      // Help: Ctrl+Shift+? works everywhere (it never produces terminal
      // input). F1 and a bare `?` only count outside the terminal — TUIs such
      // as htop use F1 — and `?` not inside an editable field.
      const helpShortcut = window.KeyboardShortcuts?.isHelpShortcut;
      const inTerminal = Boolean(e.target?.closest?.(".xterm"));
      if (
        helpShortcut
          ? helpShortcut(e, {
              inTerminal,
              editable: inTextField,
            })
          : !inTerminal && (e.key === "F1" || (e.key === "?" && !inTextField))
      ) {
        e.preventDefault();
        this.openHelp();
      }
      // Ctrl+Alt+D - Toggle debug mode
      if (e.ctrlKey && e.altKey && e.key === "d") {
        e.preventDefault();
        this.toggleDebugMode();
      }
    });
  }

  setupMobileSwipe() {
    let touchStartX = 0;
    let touchStartY = 0;

    this.container.addEventListener(
      "touchstart",
      (e) => {
        touchStartX = e.touches[0].clientX;
        touchStartY = e.touches[0].clientY;
      },
      { passive: true },
    );

    this.container.addEventListener(
      "touchend",
      (e) => {
        const touchEndX = e.changedTouches[0].clientX;
        const touchEndY = e.changedTouches[0].clientY;
        const deltaX = touchEndX - touchStartX;
        const deltaY = touchEndY - touchStartY;

        // Only swipe if horizontal movement is dominant
        if (Math.abs(deltaX) > 50 && Math.abs(deltaX) > Math.abs(deltaY) * 2) {
          if (deltaX > 0)
            this.switchToNext(-1); // Swipe right = previous
          else this.switchToNext(1); // Swipe left = next
        }
      },
      { passive: true },
    );
  }

  shouldBootstrapLinkedView(terminalInfo) {
    return Boolean(
      window.BootstrapRouting?.shouldBootstrapLinkedView?.({
        supportsLinkedView: Boolean(terminalInfo?.supportsLinkedView),
        hasForeignConnection: Boolean(terminalInfo?.hasForeignConnection),
      }),
    );
  }

  async bootstrapLinkedView(sourceTerminal) {
    const res = await fetch(
      `/api/terminals/${encodeURIComponent(sourceTerminal.id)}/linked-view`,
      { method: "POST" },
    );
    const payload = await res.json().catch(() => ({}));
    if (!res.ok) {
      throw new Error(payload.error || "Failed to create linked view");
    }

    await this.reconnectToTerminal(payload.id, payload.cwd, null, {
      showReconnectBanner: false,
      isReconnection: false,
      backendMode: payload.backendMode || null,
      supportsLinkedView: Boolean(payload.supportsLinkedView),
    });
  }

  // The person's terminals as the server lists them, asked again after one and
  // after three seconds when the answer is no answer: no connection, a server
  // error (502 while DeckTerm restarts), too many requests, or no list in it.
  // { terminals } for a list, { refused: true } for a refusal, {} for neither.
  async readTerminalList() {
    for (const waitMs of [0, 1000, 3000]) {
      if (waitMs) await new Promise((resolve) => setTimeout(resolve, waitMs));
      if (window.AccessDenied?.callerAccountOff?.()) return { refused: true };
      try {
        const res = await fetch("/api/terminals", {
          headers: { "X-DeckTerm-Client-Id": this.clientInstanceId },
        });
        if (res.ok) {
          const terminals = await res.json();
          if (Array.isArray(terminals)) return { terminals };
        } else if (res.status < 500 && res.status !== 429) {
          return { refused: true };
        }
      } catch (err) {
        console.error("Failed to list the terminals:", err);
      }
    }
    return {};
  }

  // The list could not be read: terminals may be running, so none is opened by
  // itself. The launcher is on screen, and its New terminal still works: a tab
  // that it opens gets a number of its own, past those of the saved tabs, so
  // the next page load does not put a running terminal into it.
  showTerminalListUnread() {
    for (const saved of Object.values(this.sessionRegistry.sessions || {})) {
      const workspace = parseInt(String(saved?.workspaceId).replace("ws-", ""), 10);
      if (workspace > this.workspaceIndex) this.workspaceIndex = workspace;
      if (saved?.tabNum > this.tabIndex) this.tabIndex = saved.tabNum;
    }
    window.ToastService?.show?.({
      key: "terminal-list-unread",
      kind: "warning",
      title: "Your terminals could not be loaded",
      body: "The server's list of them could not be read. What runs in them goes on.",
      timeoutMs: 0,
      actions: [
        {
          label: "Reload page",
          primary: true,
          run: () => window.location.reload(),
        },
      ],
    });
  }

  // The Sessions list and the Agents panel do not wait for the page start, so a
  // terminal can be open already, or on its way, when its turn comes here.
  isOpenOrOpening(id) {
    return this.terminals.has(id) || Boolean(this.sessionAttachesInFlight?.has(id));
  }

  async checkExistingTerminals() {
    const setupStatusReady = this.loadSetupStatus();
    try {
      const listed = await this.readTerminalList();
      if (!listed.terminals && !listed.refused) {
        await setupStatusReady;
        // Nobody signed in, or setup is pending: the launcher's card says it.
        if (!this.planLauncherSetup()) this.showTerminalListUnread();
        return;
      }
      // A refused list is not a list: what the status says decides below.
      const serverTerminals = listed.terminals || [];
      const reconnectableTerminals = serverTerminals.filter(
        (terminal) =>
          terminal?.sessionStatus !== "ended" &&
          terminal?.status !== "inactive" &&
          !terminal?.terminationScheduledAt,
      );

      if (reconnectableTerminals.length > 0) {
        dbg(
          `[DeckTerm] Reconnecting to ${reconnectableTerminals.length} existing terminal(s)...`,
        );

        // Clean up stale sessions from registry
        this.sessionRegistry.cleanup(reconnectableTerminals.map((t) => t.id));

        const savedSessionsById = Object.fromEntries(
          reconnectableTerminals
            .map((t) => [t.id, this.sessionRegistry.get(t.id)])
            .filter(([, savedSession]) => Boolean(savedSession)),
        );
        const bootstrapActions =
          window.BootstrapRouting?.planBootstrapTerminals?.({
            serverTerminals: reconnectableTerminals,
            savedSessionsById,
          }) || [];

        this.restoringTabOrder = true;
        try {
          for (const action of bootstrapActions) {
            // The status arrived meanwhile: the account is turned off.
            if (window.AccessDenied?.callerAccountOff?.()) break;
            const terminalInfo = reconnectableTerminals.find(
              (terminal) => terminal.id === action.terminalId,
            );
            if (!terminalInfo || this.isOpenOrOpening(terminalInfo.id)) continue;

            if (action.type === "linked-view") {
              await this.bootstrapLinkedView(terminalInfo);
              continue;
            }

            await this.reconnectToTerminal(
              terminalInfo.id,
              terminalInfo.cwd,
              action.savedSession,
              {
                backendMode: terminalInfo.backendMode || null,
                supportsLinkedView: Boolean(terminalInfo.supportsLinkedView),
                agentTurnCompletedAt: terminalInfo.agentTurnCompletedAt || null,
              },
            );
          }
        } finally {
          this.restoringTabOrder = false;
          this.persistTabOrder();
        }
        return;
      }
      // Nothing to reconnect: the registry keeps only what the server lists
      // for this person (nothing, for an empty list).
      if (listed.terminals)
        this.sessionRegistry.cleanup(serverTerminals.map((t) => t?.id));
    } catch (err) {
      console.error("Failed to check existing terminals:", err);
    }
    if (this.terminals.size > 0) return;
    // While setup is pending, or nobody could be signed in, a terminal cannot
    // open: leave the launcher's card on screen instead of trying anyway.
    await setupStatusReady;
    if (this.planLauncherSetup()) return;
    await this.createTerminal(false, { skipBootstrapWait: true });
  }

  async reconnectToTerminal(id, cwd, savedSession = null, options = {}) {
    const {
      showReconnectBanner = true,
      isReconnection = true,
      backendMode = null,
      supportsLinkedView = false,
      agentTurnCompletedAt = null,
    } = options;
    // Use saved workspace info if available, otherwise create new
    let workspaceId;
    let tabNum;
    const restoredCwd =
      typeof savedSession?.cwd === "string" && savedSession.cwd
        ? savedSession.cwd
        : cwd;

    if (savedSession?.workspaceId) {
      // Restore from saved session
      workspaceId = savedSession.workspaceId;
      tabNum = savedSession.tabNum || ++this.tabIndex;
      // Ensure workspaceIndex stays in sync
      const wsNum = parseInt(workspaceId.replace("ws-", ""), 10);
      if (wsNum > this.workspaceIndex) this.workspaceIndex = wsNum;
      if (tabNum > this.tabIndex) this.tabIndex = tabNum;
      dbg("[Reconnect] Restoring session:", id, savedSession);
    } else {
      // New workspace for this terminal
      this.workspaceIndex++;
      workspaceId = `ws-${this.workspaceIndex}`;
      this.tabIndex++;
      tabNum = this.tabIndex;
      dbg("[Reconnect] New workspace for:", id, workspaceId);
    }

    const workspaceAlreadyRestored =
      this.tileManager.getWorkspaceTiles(workspaceId).length > 0;
    const element = this.tileManager.createTile(
      id,
      workspaceId,
      false,
      (tid) => this.closeTerminal(tid),
      (tid) => this.detachTerminalToWorkspace(tid),
    );
    const overlay = this.createOverlay(element.parentElement);
    const dimensionOverlay = this.createDimensionOverlay(element.parentElement);

    const sizeWarning = document.createElement("div");
    sizeWarning.className = "size-warning";
    sizeWarning.textContent = "Terminal too small. Minimum size: 60x16";
    element.parentElement.appendChild(sizeWarning);

    // Build debug overlay with DOM methods (safe, no innerHTML)
    const debugOverlay = document.createElement("div");
    debugOverlay.className = "debug-overlay";
    const debugFields = ["container", "calculated", "actual", "delta"];
    const debugLabels = ["Container:", "Calculated:", "Actual:", "Delta:"];
    debugFields.forEach((field, i) => {
      const row = document.createElement("div");
      row.className = "debug-row";
      const label = document.createElement("span");
      label.className = "debug-label";
      label.textContent = debugLabels[i];
      const value = document.createElement("span");
      value.className = "debug-value";
      value.dataset.field = field;
      value.textContent = "0x0";
      row.appendChild(label);
      row.appendChild(value);
      debugOverlay.appendChild(row);
    });
    element.parentElement.appendChild(debugOverlay);

    const terminal = this.createXtermInstance(id);
    terminal.open(element);
    const viewFollow = this.trackViewFollowing(terminal, element);
    const activationCleanup = this.bindTerminalActivation(id, element);
    const selectionEdgeCleanup =
      window.TerminalSelection?.attachSelectionEdgeAutoScroll?.(
        terminal,
        element,
      ) || null;
    const webglAddon = this.setupTerminalRenderer(id, terminal);
    const osc7Disposable = this.attachOsc7Handler(id, terminal);

    const fitAddon = terminal._fitAddon;
    fitAddon.fit();
    this.normalizeTerminalGeometry({ terminal });

    dbg(`[reconnect] Attempting to reconnect terminal ${id}...`);
    if (showReconnectBanner) {
      terminal.write(
        "\x1b[33m[Reconnecting to existing terminal...]\x1b[0m\r\n",
      );
    }

    const wsUrl = this.terminalSocketUrl(id);
    dbg(`[reconnect] WebSocket URL: ${wsUrl}`);

    const ws = new ReconnectingWebSocket(wsUrl, id, {
      onInput: (data) => this.noteTerminalInput(data),
      onMessage: (data) => {
        // Log first 100 chars of received data for debugging
        if (data.length > 0 && data.length < 200) {
          dbg(`[reconnect] Received data for ${id}: ${data.length} bytes`);
        }
        terminal.write(data);
        this.noteTerminalOutput();
      },
      onStatusChange: (status, extra) => {
        dbg(`[reconnect] Status change for ${id}: ${status}`, extra);
        this.handleStatusChange(id, status, extra);
      },
      onLifecycle: (message) => {
        dbg(`[reconnect] Lifecycle for ${id}: ${message.phase}`, message);
        this.handleReconnectLifecycle(id, message);
      },
      onTerminalState: (message) => {
        this.applyTerminalRuntimeState(id, message);
      },
      onScrollPosition: (state) =>
        this.terminals.get(id)?.touchScroll?.render(state),
      onHaltTouchScroll: () => this.terminals.get(id)?.touchScroll?.halt(),
      onInputDropped: () => this.showInputDroppedNotice(id),
      getReconnectBehavior: () => this.reconnectBehavior,
      isCompanySignIn: () => this.companySignIn,
      isEdgeSignIn: () => this.edgeSignIn,
      onAccountOff: () => this.noteAccountRefused(),
    });

    const inputState = this.createInputState();
    const onDataDisposable = terminal.onData((data) => {
      // Debug: direct DOM update
      const dbg = document.getElementById("modifier-debug");
      if (dbg)
        dbg.textContent = `onData1: "${data}" | mods: ${JSON.stringify(this.extraKeys?.modifiers)}`;

      // xterm reads an emptied helper textarea as "" (see the touch
      // fallback); there is nothing to forward.
      if (!data) return;
      // What xterm forwards claims the DOM event it came from (F17).
      inputState.keystroke?.xtermData(data);

      if (inputState.pasteDepth > 0) {
        ws.sendInput(data);
        return;
      }

      const finalData = this.applyExtraKeyModifiers(data);
      ws.sendInput(finalData);
    });

    const inputFallbackCleanup = this.attachMobileInputFallback(
      ws,
      element,
      inputState,
    );
    const pasteFallbackCleanup = this.attachClipboardPasteFallback(
      ws,
      element,
      terminal,
      inputState,
    );
    const tmuxScrollbackCleanup = this.attachTmuxScrollbackWheel(
      ws,
      element,
      backendMode,
      () => terminal.modes?.mouseTrackingMode,
    );
    const touchScroll = this.attachTouchScrollGesture(element, id, {
      ws,
      terminal,
      backendMode,
    });
    dbg("[ExtraKeys] attachMobileInputFallback (reconnect)", {
      id,
      attached: !!inputFallbackCleanup,
    });

    this.terminals.set(id, {
      terminal,
      fitAddon,
      webglAddon,
      ws,
      element,
      overlay,
      dimensionOverlay,
      sizeWarning,
      debugOverlay,
      dimensionTimer: null,
      cwd: restoredCwd,
      running: false,
      busy: false,
      lastExitCode: null,
      agentName: null,
      agentState: null,
      agentTurnCompletedAt,
      ports: [],
      isWorktree: false,
      recentTools: [],
      backendMode,
      supportsLinkedView,
      tabNum,
      workspaceId,
      originalWorkspaceId: savedSession?.originalWorkspaceId || workspaceId,
      resizeObserver: null,
      resizeTimer: null,
      preferredCols: 0,
      lastSentCols: null,
      lastSentRows: null,
      fitFrame: 0,
      onDataDisposable,
      osc7Disposable,
      inputFallbackCleanup,
      pasteFallbackCleanup,
      tmuxScrollbackCleanup,
      touchScroll,
      activationCleanup,
      selectionEdgeCleanup,
      viewFollow,
      inputState,
      hasConnected: false, // Track if WebSocket has ever successfully connected
      isReconnection,
      awaitingReconnectReady: false,
      connectionStatus: "connecting",
    });
    this.syncWorkspaceLauncher();

    dbg(`[reconnect] Terminal ${id} stored in Map with isReconnection=true`);

    // Register with session registry for future reconnection
    this.sessionRegistry.register(id, {
      workspaceId,
      cwd: restoredCwd,
      tabNum,
      originalWorkspaceId: savedSession?.originalWorkspaceId || workspaceId,
    });

    if (!this.getWorkspaceTab(workspaceId)) {
      this.addTab(id, restoredCwd, tabNum, workspaceId);
    } else {
      this.retargetWorkspaceTab(workspaceId);
      // Restored panes can share a workspace before telemetry has completed.
      // Refresh pane count/detach chrome immediately instead of depending on
      // a later catalog response to reveal the multi-pane state.
      this.updateTabGroups();
    }
    if (workspaceAlreadyRestored) {
      this.tileManager.relayout(workspaceId);
    }
    this.queueTelemetryRefresh(0);
    this.switchTo(id);
    this.attachResizeObserver(id);
    this.scheduleTerminalMetricStabilization(id);

    setTimeout(() => {
      this.fitTerminal(id);
      this.syncTerminalSize(id);
      this.disableMobileKeyboardFeatures(element);
    }, 200);
  }

  // Disable autocorrect, autocomplete, etc. on mobile - must use setAttribute for mobile browsers
  disableMobileKeyboardFeatures(element) {
    const textarea = element.querySelector(".xterm-helper-textarea");
    if (textarea) {
      textarea.setAttribute("autocomplete", "off");
      textarea.setAttribute("autocorrect", "off");
      textarea.setAttribute("autocapitalize", "off");
      textarea.setAttribute("spellcheck", "false");
      textarea.setAttribute("data-gramm", "false"); // Grammarly
      textarea.setAttribute("data-gramm_editor", "false");
      // For iOS
      textarea.setAttribute("inputmode", "text");
      dbg("[ExtraKeys] Mobile keyboard features disabled on textarea");
    }
  }

  createInputState() {
    return {
      pasteDepth: 0,
      // Which path owns the current keystroke on touch layouts (F17).
      keystroke: inputFallbackHelpers.createKeystrokeArbiter?.() || null,
    };
  }

  applyExtraKeyModifiers(data, options = {}) {
    let finalData = data;
    const mods = this.extraKeys?.modifiers;

    // ALWAYS log for debugging mobile issues
    dbg("[ExtraKeys] applyExtraKeyModifiers called:", {
      data: JSON.stringify(data),
      hasExtraKeys: !!this.extraKeys,
      mods: mods ? JSON.stringify(mods) : "null",
    });

    // Always update debug overlay to show input was received
    this.extraKeys?.updateDebug(data, null);

    if (!this.extraKeys || !mods || !data) {
      dbg(
        "[ExtraKeys] applyExtraKeyModifiers: early return - no extraKeys or mods or data",
      );
      this.extraKeys?.updateDebug(data, "[NO MODS]");
      return finalData;
    }

    const hasModifier = mods.ctrl || mods.alt || mods.shift;
    if (!hasModifier) {
      dbg("[ExtraKeys] applyExtraKeyModifiers: no modifier active");
      this.extraKeys?.updateDebug(data, data + " [no mod]");
      return finalData;
    }

    dbg("[ExtraKeys] applyExtraKeyModifiers: APPLYING modifier!", {
      mods,
    });

    if (mods.ctrl) {
      // CTRL: convert each alphabetic char to control code
      finalData = "";
      for (const char of data) {
        const charCode = char.toUpperCase().charCodeAt(0);
        if (charCode >= 65 && charCode <= 90) {
          finalData += String.fromCharCode(charCode - 64);
        } else {
          finalData += char;
        }
      }
      if (options.log) {
        dbg("[ExtraKeys] Applied CTRL, finalData:", JSON.stringify(finalData));
      }
      // Don't reset - modifiers stay active until user toggles them off
    } else if (mods.alt) {
      // ALT: prefix entire string with ESC
      finalData = "\x1b" + data;
      if (options.log) dbg("[ExtraKeys] Applied ALT");
      // Don't reset - modifiers stay active until user toggles them off
    } else if (mods.shift) {
      // SHIFT: uppercase entire string
      finalData = data.toUpperCase();
      if (options.log) {
        dbg("[ExtraKeys] Applied SHIFT, finalData:", JSON.stringify(finalData));
      }
      // Don't reset - modifiers stay active until user toggles them off
    }

    // Update visible debug overlay with input/output
    this.extraKeys?.updateDebug(data, finalData);

    return finalData;
  }

  attachMobileInputFallback(ws, element, inputState = null) {
    if (!ws || !element) {
      dbg("[ExtraKeys] mobile input fallback skipped", {
        reason: !ws ? "no-ws" : "no-element",
      });
      return null;
    }
    const textarea = element.querySelector(".xterm-helper-textarea");
    if (!textarea) {
      dbg("[ExtraKeys] mobile input fallback skipped", {
        reason: "no-textarea",
        childCount: element.childElementCount,
      });
      return null;
    }

    if (DEBUG) {
      dbg("[ExtraKeys] mobile input fallback attached", {
        isMobile: platformDetector.isMobile,
        hasTouch: platformDetector.hasTouch,
        isCoarsePointer: platformDetector.isCoarsePointer,
        noHover: platformDetector.noHover,
        smallScreen: platformDetector.smallScreen,
      });
    }

    let lastValue = textarea.value || "";
    const keystroke = inputState?.keystroke || null;
    // IME compositions are sent once, at commit; while composing, the text
    // stays in the helper textarea and xterm's composition view shows it.
    const composer = inputFallbackHelpers.createCompositionTracker?.() || null;
    const shouldUseFallback = () =>
      inputFallbackHelpers.shouldUseMobileInputFallback({
        isMobile: platformDetector.isMobile,
        hasTouch: platformDetector.hasTouch,
        isVirtualKeyboardOpen: document.body.classList.contains(
          "virtual-keyboard-open",
        ),
      });

    // The fallback always empties the helper textarea in the same event it
    // sends from. xterm's own deferred readers (CompositionHelper after
    // compositionend, the keyCode 229 diff) read the textarea on a zero
    // timeout, so they find nothing and cannot send the text a second time.
    const clearHelper = () => {
      textarea.value = "";
      lastValue = "";
    };

    const sendCommittedData = (source, inputType, data, e) => {
      if (!data) {
        return false;
      }

      const finalData = this.applyExtraKeyModifiers(data);
      ws.sendInput(finalData);
      // Typing returns the view to the prompt. This path bypasses xterm's
      // own scrollOnUserInput (it never reaches triggerDataEvent), and the
      // viewport passes no longer snap to the bottom on touch.
      if (this.isTouchLayout()) this.scrollActiveTerminalToPrompt();

      if (DEBUG) {
        dbg("[ExtraKeys] mobile input fallback:", {
          source,
          inputType,
          composed: e?.composed,
          data,
          finalData,
        });
      }

      clearHelper();
      return true;
    };

    const commitTextareaValue = (source, e) => {
      // Debug: direct DOM update
      const dbg = document.getElementById("modifier-debug");
      if (dbg)
        dbg.textContent = `commit:${source} | touch:${platformDetector.hasTouch}`;

      // Only use the fallback for mobile-style text entry or an open virtual
      // keyboard; hybrid desktops should stay on xterm's native key handling.
      if (!shouldUseFallback()) {
        if (dbg) dbg.textContent = `!touch - skipping`;
        return;
      }
      const inputType = e?.inputType || source || "";
      let data = typeof e?.data === "string" ? e.data : "";
      const currentValue = textarea.value || "";

      if (!data) {
        if (currentValue.startsWith(lastValue)) {
          data = currentValue.slice(lastValue.length);
        } else if (lastValue.startsWith(currentValue)) {
          const diff = lastValue.length - currentValue.length;
          if (diff > 0) data = "\x7f".repeat(diff);
        } else {
          data = currentValue;
        }
      }

      if (!data) {
        lastValue = currentValue;
        return;
      }

      sendCommittedData(source, inputType, data, e);
    };
    const handler = (e) => {
      if (DEBUG) {
        dbg("[ExtraKeys] mobile input event", {
          hasTouch: platformDetector.hasTouch,
          inputType: e?.inputType,
          isComposing: e?.isComposing,
          composed: e?.composed,
          data: e?.data,
        });
      }
      // Did xterm's own input listener already forward this event's text?
      // (Asked for every event, so the claim never outlives it.)
      const forwardedByXterm = keystroke?.takeInputEcho() || false;
      // Hybrid touch desktops should ignore the fallback and let xterm own input.
      if (!shouldUseFallback()) {
        lastValue = textarea.value || "";
        return;
      }
      if (!e) {
        return;
      }

      const inputType = e.inputType || "";
      const data = typeof e.data === "string" ? e.data : null;
      if (inputType === "insertCompositionText") {
        // Composing: nothing is sent until the commit.
        composer?.update(data ?? "");
        lastValue = textarea.value || "";
        return;
      }
      if (inputType === "deleteCompositionText") {
        lastValue = textarea.value || "";
        return;
      }
      if (inputType === "insertFromComposition" && composer) {
        // WebKit's commit, before or after compositionend: sent once.
        sendCommittedData(
          "insertFromComposition",
          inputType,
          composer.commitFromInput(data),
          e,
        );
        clearHelper();
        return;
      }
      if (forwardedByXterm) {
        clearHelper();
        return;
      }
      commitTextareaValue("input", e);
    };

    const compositionHandler = (type) => (e) => {
      if (DEBUG) {
        dbg("[ExtraKeys] composition event", {
          type,
          data: e?.data,
          isComposing: e?.isComposing,
          inputType: e?.inputType,
          value: textarea.value,
        });
      }
      if (!shouldUseFallback()) return;
      if (type === "start") {
        composer?.start();
      }
      if (type === "end") {
        if (!composer) {
          commitTextareaValue("compositionend", e);
          return;
        }
        sendCommittedData("compositionend", "", composer.end(e?.data), e);
        clearHelper();
      }
    };

    // Keystroke bookkeeping for the arbiter. These listeners sit on the
    // terminal element in the capture phase, so they run before xterm's own
    // textarea listeners and before any stopPropagation of a handled key.
    const keydownCapture = (e) => {
      if (e.target !== textarea) return;
      keystroke?.keydown();
      if (!composer || !shouldUseFallback()) return;
      // A real key (not an IME key, not a lone modifier) ends a composition:
      // commit its text here and empty the textarea before xterm's
      // CompositionHelper would send the same text from it. IME keys
      // (229 / isComposing) leave the composition and its confirmation alone.
      const wasActive = composer.active;
      const committed = composer.keydown({
        keyCode: e.keyCode,
        isComposing: e.isComposing,
      });
      if (wasActive && !composer.active) {
        sendCommittedData("keydown", "", committed, e);
        clearHelper();
      }
    };
    const keypressCapture = (e) => {
      if (e.target === textarea) keystroke?.keypress();
    };
    // Runs before xterm's own input listener, which forwards an uncancelled
    // insertText by itself (after a keyup).
    const inputCapture = (e) => {
      if (e.target !== textarea) return;
      keystroke?.inputEvent();
      if (!composer || !shouldUseFallback()) return;
      const inputType = e.inputType || "";
      if (COMPOSITION_INPUT_TYPES.has(inputType)) return;
      if (inputType === "insertText" && !e.isComposing) {
        // A browser repeating the composition it just committed, with no
        // (or a non-cancelable) beforeinput: stop it before xterm sends it.
        if (composer.confirmText(typeof e.data === "string" ? e.data : "")) {
          e.stopPropagation();
          clearHelper();
        }
        return;
      }
      composer.edit();
    };
    const keyupCapture = (e) => {
      if (e.target === textarea) keystroke?.keyup();
    };

    const beforeInputHandler = (e) => {
      if (DEBUG) {
        dbg("[ExtraKeys] beforeinput", {
          inputType: e?.inputType,
          data: e?.data,
          isComposing: e?.isComposing,
          value: textarea.value,
        });
      }

      if (!shouldUseFallback() || !e || e.isComposing) {
        return;
      }

      const inputType = e.inputType || "";
      if (inputType !== "insertText") {
        // Any edit other than a confirmation closes the confirmation window.
        if (!COMPOSITION_INPUT_TYPES.has(inputType)) composer?.edit();
        if (inputType !== "insertReplacementText") return;
      }

      const data = typeof e.data === "string" ? e.data : "";
      if (!data) {
        return;
      }

      // Plain text while a composition is still marked active: it ended
      // without compositionend (the text it carries is sent below).
      if (composer?.active) composer.abandon();

      // A browser repeating the composition it just committed. If this
      // beforeinput cannot be cancelled, the input event that follows is the
      // confirmation and inputCapture stops it before xterm sends it.
      if (inputType === "insertText" && composer?.matchesConfirmation(data)) {
        if (e.cancelable) {
          e.preventDefault();
          composer.confirmText(data);
        }
        return;
      }
      if (inputType === "insertText") composer?.confirmText(data);

      e.preventDefault();
      // xterm already sent this keystroke from its keypress handler (A-Z,
      // space and keys with keyCode < 48 on a hardware keyboard or a soft
      // keyboard that reports key codes): cancel the insertion, send nothing.
      if (inputType === "insertText" && keystroke?.takeKeypressEcho()) {
        return;
      }
      sendCommittedData("beforeinput", inputType, data, e);
    };

    const compositionStartHandler = compositionHandler("start");
    const compositionUpdateHandler = compositionHandler("update");
    const compositionEndHandler = compositionHandler("end");

    textarea.addEventListener("input", handler, true);
    textarea.addEventListener(
      "compositionstart",
      compositionStartHandler,
      true,
    );
    textarea.addEventListener(
      "compositionupdate",
      compositionUpdateHandler,
      true,
    );
    textarea.addEventListener("compositionend", compositionEndHandler, true);
    textarea.addEventListener("beforeinput", beforeInputHandler, true);
    element.addEventListener("keydown", keydownCapture, true);
    element.addEventListener("keypress", keypressCapture, true);
    element.addEventListener("keyup", keyupCapture, true);
    element.addEventListener("input", inputCapture, true);

    return () => {
      textarea.removeEventListener("input", handler, true);
      textarea.removeEventListener(
        "compositionstart",
        compositionStartHandler,
        true,
      );
      textarea.removeEventListener(
        "compositionupdate",
        compositionUpdateHandler,
        true,
      );
      textarea.removeEventListener(
        "compositionend",
        compositionEndHandler,
        true,
      );
      textarea.removeEventListener("beforeinput", beforeInputHandler, true);
      element.removeEventListener("keydown", keydownCapture, true);
      element.removeEventListener("keypress", keypressCapture, true);
      element.removeEventListener("keyup", keyupCapture, true);
      element.removeEventListener("input", inputCapture, true);
    };
  }

  attachClipboardPasteFallback(
    ws,
    element,
    terminal = null,
    inputState = null,
  ) {
    if (!ws || !element) return null;

    const textarea = element.querySelector(".xterm-helper-textarea");
    if (!textarea) return null;

    const pasteHandler = (event) => {
      if (!event.clipboardData) return;
      event.preventDefault();
      // stopImmediatePropagation is essential: xterm.js registers its own
      // `paste` listeners on the inner .xterm element + helper textarea, and
      // preventDefault alone does NOT stop them from firing. Without this we
      // paste twice (once here, once via xterm's onData). We attach on the
      // container in the capture phase (below) so this handler always runs
      // before xterm's descendant listeners, then halt the event here.
      event.stopImmediatePropagation();
      this.clipboardManager
        .handlePaste(ws, event.clipboardData, terminal, inputState)
        .catch((err) => {
          console.error("Clipboard paste fallback failed:", err);
        });
    };

    // Capture phase on the container (an ancestor of the .xterm element and
    // helper textarea) guarantees we intercept before xterm's own listeners.
    element.addEventListener("paste", pasteHandler, true);
    return () => {
      element.removeEventListener("paste", pasteHandler, true);
    };
  }

  attachTmuxScrollbackWheel(ws, element, backendMode, getMouseTrackingMode) {
    if (backendMode !== "tmux") return null;
    let pendingLines = 0;
    let pendingFrame = 0;
    const flush = () => {
      pendingFrame = 0;
      const lines = pendingLines;
      pendingLines = 0;
      if (!lines) return;
      ws.send(
        JSON.stringify({
          type: "scrollback",
          direction: lines > 0 ? "up" : "down",
          lines: Math.abs(lines),
        }),
      );
    };
    const wheelHandler = (event) => {
      if (event.ctrlKey || event.metaKey) return;
      // Apps that took the mouse (Claude Code, Codex, vim+mouse) scroll
      // themselves: fall through so xterm.js sends them SGR mouse events.
      const mouseTrackingMode = getMouseTrackingMode?.();
      const routeToTmux = window.ExtraKeysScroll?.shouldRouteScrollToTmux
        ? window.ExtraKeysScroll.shouldRouteScrollToTmux(
            backendMode,
            mouseTrackingMode,
          )
        : (mouseTrackingMode ?? "none") === "none";
      if (!routeToTmux) return;
      const request = window.ExtraKeysScroll?.getTmuxScrollRequestFromWheel?.(
        event.deltaY,
        event.deltaMode,
      );
      if (!request) return;
      event.preventDefault();
      event.stopPropagation();
      const signedLines =
        request.direction === "up" ? request.lines : -request.lines;
      pendingLines = Math.max(-100, Math.min(100, pendingLines + signedLines));
      if (!pendingFrame) pendingFrame = requestAnimationFrame(flush);
    };
    element.addEventListener("wheel", wheelHandler, {
      capture: true,
      passive: false,
    });
    return () => {
      if (pendingFrame) cancelAnimationFrame(pendingFrame);
      element.removeEventListener("wheel", wheelHandler, true);
    };
  }

  // One-finger vertical drags on touch layouts (phones, touch tablets). The
  // page only turns the drag into whole lines and sends
  // {type:"touch-scroll", direction, lines, col, row}; the server routes it
  // from tmux's live pane state (history, wheel reports for a mouse app, or
  // arrow keys for a full-screen app), because the browser's own xterm buffer
  // and mouse-mode state are not reliable under tmux. Pure maths:
  // web/touch-scroll.js. Returns { render(state), halt(), cleanup() } or
  // null. halt() stops the fling and drops every line not yet sent; the
  // socket calls it (onHaltTouchScroll) before a jump or before typing leaves
  // scrollback, and render() calls it when the server says the pane is no
  // longer scrolled back.
  attachTouchScrollGesture(element, terminalId, { ws, terminal, backendMode }) {
    const TouchScroll = window.TouchScroll;
    if (!TouchScroll || !element || !ws || !terminal) return null;
    if (backendMode !== "tmux" || !this.isTouchLayout()) return null;

    const tracker = TouchScroll.createTouchScrollTracker();
    let cell = null;
    let lockedVertical = false;
    const pump = TouchScroll.createTouchScrollPump({
      tracker,
      send: (message) => ws.sendScrollControl(message),
      getCell: () => cell,
      requestFrame: (fn) => requestAnimationFrame(fn),
      cancelFrame: (id) => cancelAnimationFrame(id),
      now: () => performance.now(),
    });
    const halt = () => pump.halt();
    const indicator = this.createTouchScrollIndicator(
      element.parentElement,
      ws,
      { onUserControl: halt },
    );
    const queueLines = (lines) => pump.queue(lines);
    const stopMomentum = () => pump.stopMomentum();

    const screenRect = () =>
      element.querySelector(".xterm-screen")?.getBoundingClientRect() || null;

    // Long press opens Select text: one finger held still for 500 ms. More
    // than 10 px of movement, a scroll, a second finger or touchcancel end
    // it, so one-finger scrolling, the two-finger pan and the edge swipes
    // behave as before. Once it fired, the rest of that touch is ignored
    // until the finger lifts (its click would land on the new sheet).
    const LONG_PRESS_MS = 500;
    const LONG_PRESS_SLOP_PX = 10;
    let longPress = null; // { x, y, timer }
    let longPressFired = false;
    const cancelLongPress = () => {
      if (longPress?.timer) clearTimeout(longPress.timer);
      longPress = null;
    };
    const startLongPress = (touch) => {
      cancelLongPress();
      if (this.isAnySheetOpen()) return;
      longPress = {
        x: touch.clientX,
        y: touch.clientY,
        timer: setTimeout(() => {
          longPress = null;
          if (this.isAnySheetOpen()) return;
          longPressFired = true;
          // The touch is not a scroll any more.
          tracker.cancel();
          halt();
          try {
            navigator.vibrate?.(15);
          } catch {}
          this.openSelectTextSheet({ terminalId });
        }, LONG_PRESS_MS),
      };
    };
    // The browser's own long-press menu would compete; only on this surface.
    const onContextMenu = (event) => {
      if (event.cancelable) event.preventDefault();
    };

    // Capture phase on the wrapper: runs before xterm's own touch handlers on
    // .xterm and before the #terminal-container swipe/pan listeners.
    const onTouchStart = (event) => {
      stopMomentum();
      lockedVertical = false;
      if (event.touches.length !== 1) {
        // A second finger belongs to the two-finger pan.
        cancelLongPress();
        tracker.cancel();
        return;
      }
      const touch = event.touches[0];
      longPressFired = false;
      startLongPress(touch);
      const rect = screenRect();
      cell = TouchScroll.cellFromPoint({
        x: touch.clientX,
        y: touch.clientY,
        rect,
        cols: terminal.cols,
        rows: terminal.rows,
      });
      tracker.start({
        x: touch.clientX,
        y: touch.clientY,
        t: event.timeStamp,
        rowHeight: rect && terminal.rows ? rect.height / terminal.rows : 16,
      });
    };
    const onTouchMove = (event) => {
      if (event.touches.length !== 1) {
        cancelLongPress();
        tracker.cancel();
        return;
      }
      const touch = event.touches[0];
      if (longPressFired) {
        // The finger that opened Select text: nothing of it scrolls.
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        return;
      }
      if (
        longPress &&
        Math.hypot(touch.clientX - longPress.x, touch.clientY - longPress.y) >
          LONG_PRESS_SLOP_PX
      ) {
        cancelLongPress();
      }
      const { phase, linesDelta } = tracker.move({
        x: touch.clientX,
        y: touch.clientY,
        t: event.timeStamp,
      });
      // Pending (maybe a tap) and sideways swipes are left alone.
      if (phase !== "vertical") return;
      cancelLongPress();
      lockedVertical = true;
      // No native pan, no pull-to-refresh, no xterm local touch scroll.
      if (event.cancelable) event.preventDefault();
      event.stopPropagation();
      queueLines(linesDelta);
    };
    const onTouchEnd = (event) => {
      if (event.touches.length > 0) return;
      cancelLongPress();
      if (longPressFired) {
        // No compat mouse events or click: the sheet now lies under the
        // finger, and the release must not press anything in it.
        longPressFired = false;
        lockedVertical = false;
        if (event.cancelable) event.preventDefault();
        event.stopPropagation();
        tracker.cancel();
        return;
      }
      if (lockedVertical && event.cancelable) {
        // A drag is not a tap: no compat mousedown, so xterm does not focus
        // its textarea and the keyboard stays closed.
        event.preventDefault();
      }
      lockedVertical = false;
      const { momentum } = tracker.end({ t: event.timeStamp });
      if (momentum) pump.startMomentum();
    };
    const onTouchCancel = () => {
      cancelLongPress();
      longPressFired = false;
      lockedVertical = false;
      tracker.cancel();
    };

    element.dataset.touchScroll = "on";
    element.addEventListener("touchstart", onTouchStart, {
      capture: true,
      passive: true,
    });
    element.addEventListener("touchmove", onTouchMove, {
      capture: true,
      passive: false,
    });
    element.addEventListener("touchend", onTouchEnd, {
      capture: true,
      passive: false,
    });
    element.addEventListener("touchcancel", onTouchCancel, {
      capture: true,
      passive: true,
    });
    element.addEventListener("contextmenu", onContextMenu);

    return {
      render: (state) => {
        // The pane is back at the latest output (Jump to latest, typing,
        // tmux leaving copy-mode at the bottom, another viewer): nothing
        // still in flight may take it back into the history.
        if (state && !state.inMode) halt();
        indicator.render(state);
      },
      halt,
      cleanup: () => {
        halt();
        cancelLongPress();
        element.removeEventListener("contextmenu", onContextMenu);
        element.removeEventListener("touchstart", onTouchStart, true);
        element.removeEventListener("touchmove", onTouchMove, true);
        element.removeEventListener("touchend", onTouchEnd, true);
        element.removeEventListener("touchcancel", onTouchCancel, true);
        delete element.dataset.touchScroll;
        indicator.destroy();
      },
    };
  }

  // Right-edge scroll handle plus a "Jump to latest" pill, shown on a touch
  // tile while its tmux pane is scrolled back. It sits above the tile's
  // resize edges and keeps its touches to itself, so dragging it never
  // resizes the tile or switches sessions. Geometry: web/scroll-indicator.js.
  createTouchScrollIndicator(tileElement, ws, { onUserControl } = {}) {
    const helpers = window.ScrollIndicator;
    const root = document.createElement("div");
    root.className = "touch-scroll-indicator";
    root.hidden = true;

    const track = document.createElement("div");
    track.className = "touch-scroll-track";
    const handle = document.createElement("div");
    handle.className = "touch-scroll-handle";
    handle.setAttribute("role", "scrollbar");
    handle.setAttribute("aria-orientation", "vertical");
    handle.setAttribute("aria-label", "Scroll position in the session history");
    handle.title = describeFeature("scroll-handle");
    const thumb = document.createElement("div");
    thumb.className = "touch-scroll-thumb";
    handle.appendChild(thumb);
    track.appendChild(handle);

    const latest = document.createElement("button");
    latest.type = "button";
    latest.className = "touch-scroll-latest";
    latest.setAttribute("aria-label", "Jump to latest");
    latest.title = describeFeature("jump-to-latest");
    const arrow = document.createElement("span");
    arrow.setAttribute("aria-hidden", "true");
    arrow.textContent = "↓";
    latest.append(arrow, document.createTextNode(" Latest"));

    root.append(track, latest);
    tileElement?.appendChild(root);

    let state = { inMode: false, position: 0, total: 0, rows: 0 };
    let drag = null;

    const place = (position) => {
      const geometry = helpers.computeIndicatorGeometry({
        position,
        total: state.total,
        rows: state.rows,
        trackPx: track.clientHeight,
      });
      handle.style.height = `${geometry.handlePx}px`;
      handle.style.transform = `translateY(${geometry.offsetPx}px)`;
      handle.setAttribute("aria-valuemin", "0");
      handle.setAttribute("aria-valuemax", String(state.total));
      handle.setAttribute("aria-valuenow", String(state.total - position));
      return geometry;
    };

    const render = (next) => {
      if (next) state = { ...state, ...next };
      root.hidden = !state.inMode && !drag;
      if (root.hidden) return;
      place(drag ? drag.position : state.position);
    };

    const throttle = helpers.createLatestWinsThrottle({
      send: (position) =>
        ws.sendScrollControl({ type: "scroll-to", position }),
    });
    // The track changes height with the keyboard and is 0 while the tile is
    // hidden; re-place the handle whenever it does.
    const trackObserver =
      typeof ResizeObserver === "function"
        ? new ResizeObserver(() => {
            if (!root.hidden) place(drag ? drag.position : state.position);
          })
        : null;
    trackObserver?.observe(track);

    // Keep every touch on the indicator away from the terminal, the tile
    // resize edges and the session swipe.
    const stop = (event) => event.stopPropagation();
    const stopAndPrevent = (event) => {
      event.stopPropagation();
      if (event.cancelable) event.preventDefault();
    };
    for (const type of ["touchstart", "touchmove", "touchend", "mousedown"]) {
      handle.addEventListener(type, stopAndPrevent, { passive: false });
    }
    for (const type of ["touchstart", "touchmove", "touchend", "pointerdown"]) {
      latest.addEventListener(type, stop, { passive: true });
    }
    // Touching the pill or the handle ends any fling still running on the
    // terminal, so it cannot pull the pane back into the history.
    latest.addEventListener("touchstart", () => onUserControl?.(), {
      passive: true,
    });
    // Tapping the pill must not take focus from the terminal (keyboard).
    latest.addEventListener("mousedown", (event) => event.preventDefault());
    latest.addEventListener("click", (event) => {
      event.stopPropagation();
      onUserControl?.();
      throttle.cancel();
      ws.sendScrollControl({ type: "scroll-latest" });
    });

    handle.addEventListener("pointerdown", (event) => {
      event.stopPropagation();
      event.preventDefault();
      onUserControl?.();
      const geometry = place(state.position);
      drag = {
        pointerId: event.pointerId,
        startY: event.clientY,
        startPosition: state.position,
        travelPx: geometry.travelPx,
        position: state.position,
      };
      handle.classList.add("dragging");
      try {
        handle.setPointerCapture(event.pointerId);
      } catch {}
    });
    handle.addEventListener("pointermove", (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.stopPropagation();
      const position = helpers.positionFromHandleDrag({
        startPosition: drag.startPosition,
        deltaPx: event.clientY - drag.startY,
        total: state.total,
        travelPx: drag.travelPx,
      });
      if (position === drag.position) return;
      drag.position = position;
      place(position);
      throttle.push(position);
    });
    const endDrag = (event) => {
      if (!drag || event.pointerId !== drag.pointerId) return;
      event.stopPropagation();
      throttle.flush();
      // Show where the handle was let go until the server's next frame.
      state = { ...state, position: drag.position };
      drag = null;
      handle.classList.remove("dragging");
      render();
    };
    handle.addEventListener("pointerup", endDrag);
    handle.addEventListener("pointercancel", endDrag);

    return {
      render,
      destroy: () => {
        throttle.cancel();
        trackObserver?.disconnect();
        root.remove();
      },
    };
  }

  createXtermInstance(id) {
    const terminal = new Terminal({
      theme: {
        background: "#0d1117",
        foreground: "#c9d1d9",
        cursor: "#58a6ff",
        cursorAccent: "#0d1117",
        selectionBackground: "#264f78",
        black: "#484f58",
        red: "#ff7b72",
        green: "#3fb950",
        yellow: "#d29922",
        blue: "#58a6ff",
        magenta: "#bc8cff",
        cyan: "#39c5cf",
        white: "#b1bac4",
        brightBlack: "#6e7681",
        brightRed: "#ffa198",
        brightGreen: "#56d364",
        brightYellow: "#e3b341",
        brightBlue: "#79c0ff",
        brightMagenta: "#d2a8ff",
        brightCyan: "#56d4dd",
        brightWhite: "#f0f6fc",
      },
      fontFamily: TERMINAL_FONT_FAMILY,
      fontSize: this.fontSize,
      lineHeight: TERMINAL_LINE_HEIGHT,
      scrollback: this.scrollbackLimit || 10000,
      // Blinks, except while the system asks for reduced motion (look slice 16).
      cursorBlink: this.cursorBlinkWanted(true),
      allowProposedApi: true,
      scrollOnUserInput: true,
      smoothScrollDuration: 0,
    });

    this.watchCursorBlinkRequests(terminal);

    const fitAddon = new FitAddon.FitAddon();
    const webLinksAddon = new WebLinksAddon.WebLinksAddon();
    const searchAddon = new SearchAddon.SearchAddon();
    terminal.loadAddon(fitAddon);
    terminal.loadAddon(webLinksAddon);
    terminal.loadAddon(searchAddon);
    terminal._fitAddon = fitAddon;
    terminal._searchAddon = searchAddon;

    // Unicode11: correct wide-char (CJK/emoji) column metrics. Always on,
    // independent of the terminal.renderer setting. Guarded so a missing
    // vendor script degrades gracefully instead of crashing terminal creation.
    if (typeof window.Unicode11Addon !== "undefined") {
      try {
        terminal.loadAddon(new window.Unicode11Addon.Unicode11Addon());
        terminal.unicode.activeVersion = "11";
      } catch (err) {
        console.warn("[terminal] Failed to load Unicode11 addon", err);
      }
    } else {
      console.warn(
        "[terminal] Unicode11Addon vendor script not loaded; using default unicode version",
      );
    }

    // OSC 52 (a program's copy): handled here and nowhere else. The rules in
    // web/terminal-clipboard.js decide by the terminal it came from; true
    // tells xterm.js the sequence is handled, and nothing answers it.
    if (terminal.parser?.registerOscHandler) {
      terminal.parser.registerOscHandler(52, (data) => {
        this.clipboardManager.handleTerminalCopy(id, data);
        return true;
      });
    }

    // Intercept Ctrl+V for clipboard paste with large content warning
    terminal.attachCustomKeyEventHandler((event) => {
      if (
        event.type === "keydown" &&
        event.altKey &&
        event.shiftKey &&
        (event.key === "ArrowDown" || event.key === "ArrowUp")
      ) {
        const switched = this.switchToAdjacentPane(
          event.key === "ArrowDown" ? 1 : -1,
        );
        if (switched) {
          event.preventDefault();
          this.handledPaneShortcutEvents.add(event);
          return false;
        }
      }

      if (
        event.type === "keydown" &&
        !event.altKey &&
        !event.ctrlKey &&
        !event.metaKey
      ) {
        const termData = this.terminals.get(id);
        // Mouse-owning apps (Claude Code) handle PgUp/PgDn themselves; only
        // route keys to tmux history otherwise (see shouldRouteScrollToTmux).
        const scrollRequest =
          termData?.backendMode === "tmux" &&
          window.ExtraKeysScroll?.shouldRouteScrollToTmux?.(
            termData.backendMode,
            termData.terminal?.modes?.mouseTrackingMode,
          ) !== false
            ? window.ExtraKeysScroll?.getTmuxScrollRequestFromKey?.(event.key)
            : null;
        if (scrollRequest) {
          event.preventDefault();
          termData.ws?.send(
            JSON.stringify({ type: "scrollback", ...scrollRequest }),
          );
          return false;
        }
      }

      // Ctrl+Shift+F: scrollback search overlay
      if (
        event.ctrlKey &&
        event.shiftKey &&
        event.type === "keydown" &&
        (event.key === "F" || event.key === "f")
      ) {
        event.preventDefault();
        // The event still bubbles to the document shortcut handler, which
        // also maps Ctrl+Shift+F: mark it handled so search opens once.
        this.handledPaneShortcutEvents.add(event);
        this.openTerminalSearch();
        return false;
      }
      // Ctrl+V or Cmd+V
      if (
        (event.ctrlKey || event.metaKey) &&
        event.key.toLowerCase() === "v" &&
        event.type === "keydown"
      ) {
        this.activateTerminal(id);
        if (event.shiftKey) {
          // Ctrl+Shift+V (and similar "paste as plain text"): the browser
          // fires a native `paste` event that attachClipboardPasteFallback
          // already handles exactly once. Returning false only stops xterm
          // from emitting a literal ^V (0x16); we deliberately do NOT
          // preventDefault here — otherwise the native paste is cancelled
          // and nothing pastes. Intercepting here too would paste twice.
          return false;
        }
        event.preventDefault();
        const termData = this.terminals.get(id);
        if (termData?.ws) {
          this.clipboardManager.handlePaste(
            termData.ws,
            null,
            termData.terminal,
            termData.inputState,
          );
        }
        return false; // Prevent default xterm handling
      }
      return true; // Allow other keys
    });

    // Auto-copy on selection (if enabled)
    terminal.onSelectionChange(() => {
      this.clipboardManager?.handleSelectionChange(terminal);
    });

    return terminal;
  }

  // GPU renderer wiring for the `terminal.renderer` setting (auto|default).
  // Called once per terminal, right after terminal.open(). Returns the loaded
  // WebglAddon instance (to be tracked as termData.webglAddon) or null when
  // the addon was not loaded — leaving xterm 5.3.0's default renderer active,
  // exactly as before this setting existed.
  //
  // "default": never loads the addon (byte-identical to pre-existing
  // behavior — the addon script is never even evaluated into behavior).
  // "auto" (also the fallback for unset/unknown values): loads the addon only
  // when a cached, once-per-page WebGL2 probe succeeded. Any failure while
  // constructing/loading the addon disposes it and falls back to default.
  setupTerminalRenderer(id, terminal) {
    const setting =
      this.settingsStore?.get("terminal.renderer", "auto") ?? "auto";
    const probeResult = probeWebgl2Support();
    const plan =
      window.TerminalRenderer?.decideRendererPlan?.(setting, probeResult) || {};
    if (!plan.loadWebgl) return null;

    if (typeof window.WebglAddon === "undefined") {
      console.warn(
        "[terminal-renderer] WebglAddon vendor script not loaded; using default renderer",
      );
      return null;
    }

    let webglAddon = null;
    try {
      webglAddon = new window.WebglAddon.WebglAddon();
      terminal.loadAddon(webglAddon);
      webglAddon.onContextLoss(() => {
        try {
          webglAddon.dispose();
        } catch (err) {
          if (DEBUG)
            dbg("[renderer] webgl dispose-on-context-loss error", { id, err });
        }
        const t = this.terminals.get(id);
        if (t) t.webglAddon = null;
        if (terminal._webglAddon === webglAddon) terminal._webglAddon = null;
        console.warn(
          `[terminal-renderer] WebGL context lost for terminal ${id}; fell back to default renderer`,
        );
      });
    } catch (err) {
      console.warn(
        "[terminal-renderer] Failed to load WebGL addon, using default renderer",
        err,
      );
      try {
        webglAddon?.dispose?.();
      } catch {
        // Already in a bad state — nothing more to clean up.
      }
      return null;
    }

    terminal._webglAddon = webglAddon;
    return webglAddon;
  }

  createOverlay(parentElement) {
    const overlay = document.createElement("div");
    overlay.className = "terminal-overlay hidden";
    overlay.innerHTML = `
      <div class="overlay-content">
        <div class="overlay-icon"></div>
        <div class="overlay-message"></div>
        <div class="overlay-actions"></div>
      </div>
    `;
    parentElement.appendChild(overlay);
    return overlay;
  }

  // --- Scrollback search (Ctrl+Shift+F) -------------------------------------
  // One shared bar + controller, rebound to the active terminal's SearchAddon
  // on each open. State logic lives in web/search-overlay.js.

  ensureSearchBar() {
    if (this.searchBar) return this.searchBar;
    const bar = document.createElement("div");
    bar.className = "terminal-search-bar hidden";
    bar.dataset.placement = "bottom";
    bar.setAttribute("role", "search");
    bar.innerHTML = `
      <i class="search-bar-icon" data-lucide="search" aria-hidden="true"></i>
      <input type="text" class="search-input" placeholder="Search scrollback" aria-label="Search terminal scrollback" spellcheck="false" autocomplete="off" />
      <span class="search-count" aria-live="polite"></span>
      <button type="button" class="search-btn" data-search-act="prev" title="Previous match (Shift+Enter)" aria-label="Previous match"><i data-lucide="chevron-up"></i></button>
      <button type="button" class="search-btn" data-search-act="next" title="Next match (Enter)" aria-label="Next match"><i data-lucide="chevron-down"></i></button>
      <button type="button" class="search-btn search-btn-close" data-search-act="close" title="Close (Esc)" aria-label="Close search"><i data-lucide="x"></i></button>
    `;
    const input = bar.querySelector(".search-input");
    input.addEventListener("input", () => {
      this.searchController?.setQuery(input.value);
    });
    input.addEventListener("keydown", (e) => {
      if (e.key === "Enter" || e.key === "F3") {
        e.preventDefault();
        if (e.shiftKey) this.searchController?.prev();
        else this.searchController?.next();
      } else if (e.key === "Escape") {
        e.preventDefault();
        // Only the bar closes: in fullscreen the page's own Escape handler
        // would also leave fullscreen.
        e.stopPropagation();
        this.closeTerminalSearch({ refocus: true });
      }
    });
    bar.addEventListener("click", (e) => {
      // Buttons hold lucide SVGs: resolve the button, not the clicked icon.
      const act = e.target?.closest?.("[data-search-act]")?.dataset?.searchAct;
      if (act === "prev") this.searchController?.prev();
      else if (act === "next") this.searchController?.next();
      else if (act === "close") this.closeTerminalSearch({ refocus: true });
    });
    this.searchBar = bar;
    return bar;
  }

  // Keep the floating bar off the active match: it sits at the tile's bottom
  // edge and dodges to the top only when the active match is under it (pure
  // rule: SearchOverlay.searchBarPlacement).
  syncSearchBarPlacement(terminal, { reset = false } = {}) {
    const bar = this.searchBar;
    if (!bar) return;
    if (reset) bar.dataset.placement = "bottom";
    const placementFn = window.SearchOverlay?.searchBarPlacement;
    if (!placementFn || !terminal) return;
    const rows = terminal.rows || 0;
    const screen = terminal.element?.querySelector(".xterm-screen");
    const cellHeight =
      rows && screen ? screen.getBoundingClientRect().height / rows : 0;
    const barHeight = bar.getBoundingClientRect().height || 40;
    // The bar's height plus its 8px inset from the tile edge.
    const coveredRows = cellHeight
      ? Math.ceil((barHeight + 8) / cellHeight)
      : 2;
    const selection = terminal.getSelectionPosition?.();
    const viewportY = terminal.buffer?.active?.viewportY ?? 0;
    const activeRow = selection ? selection.start.y - viewportY : null;
    // Columns the bar overlaps (it is right-aligned over the screen).
    let barCols = null;
    let activeCols = null;
    if (screen && terminal.cols && selection) {
      const screenRect = screen.getBoundingClientRect();
      const barRect = bar.getBoundingClientRect();
      const cellWidth = screenRect.width / terminal.cols;
      if (cellWidth > 0 && barRect.width > 0) {
        barCols = [
          Math.floor((barRect.left - screenRect.left) / cellWidth),
          Math.ceil((barRect.right - screenRect.left) / cellWidth),
        ];
        // A single-line match; a wrapped one spans to the row end.
        activeCols =
          selection.end.y === selection.start.y
            ? [selection.start.x, selection.end.x]
            : [selection.start.x, terminal.cols];
      }
    }
    bar.dataset.placement = placementFn({
      activeRow,
      rows,
      coveredRows,
      current: bar.dataset.placement,
      activeCols,
      barCols,
    });
  }

  openTerminalSearch() {
    const active = this.getActiveTerminal();
    const addon = active?.terminal?._searchAddon;
    if (!addon) return;

    const bar = this.ensureSearchBar();
    const host = active.element?.parentElement || active.element;
    if (bar.parentElement !== host) host.appendChild(bar);
    // lucide only swaps <i data-lucide> placeholders that are in the document.
    if (bar.querySelector("i[data-lucide]")) initLucideIcons();

    this.searchResultsDisposable?.dispose?.();
    this.searchController = window.SearchOverlay.createSearchController({
      searchApi: {
        findNext: (q, opts) =>
          addon.findNext(q, {
            ...opts,
            decorations: TERMINAL_SEARCH_DECORATIONS,
          }),
        findPrevious: (q, opts) =>
          addon.findPrevious(q, {
            ...opts,
            decorations: TERMINAL_SEARCH_DECORATIONS,
          }),
        clearDecorations: () => addon.clearDecorations(),
      },
      onState: (state) => this.renderSearchState(state),
    });
    this.searchResultsDisposable = addon.onDidChangeResults?.((r) => {
      this.searchController?.handleResults(
        r || { resultIndex: -1, resultCount: 0 },
      );
      this.syncSearchBarPlacement(active.terminal);
    });
    this.syncSearchBarPlacement(active.terminal, { reset: true });

    // Prefill: short single-line selection wins, then the last search.
    const selection = active.terminal.getSelection?.()?.trim() || "";
    const prefill =
      selection && selection.length <= 200 && !selection.includes("\n")
        ? selection
        : this.searchLastQuery || "";
    const input = bar.querySelector(".search-input");
    input.value = prefill;
    this.searchController.open(prefill ? { query: prefill } : undefined);
    input.focus();
    input.select();
  }

  closeTerminalSearch({ refocus = false } = {}) {
    if (!this.searchController) return;
    this.searchLastQuery =
      this.searchController.getState().query || this.searchLastQuery || "";
    this.searchController.close();
    this.searchController = null;
    this.searchResultsDisposable?.dispose?.();
    this.searchResultsDisposable = null;
    this.searchBar?.classList.add("hidden");
    if (refocus) this.getActiveTerminal()?.terminal?.focus();
  }

  renderSearchState(state) {
    const bar = this.ensureSearchBar();
    bar.classList.toggle("hidden", !state.open);
    const count = bar.querySelector(".search-count");
    const format = window.SearchOverlay?.formatSearchCount;
    count.textContent = format
      ? format(state)
      : !state.query || state.resultCount === null
        ? ""
        : `${state.resultIndex + 1}/${state.resultCount}`;
    bar.classList.toggle(
      "no-results",
      Boolean(state.query) && state.resultCount === 0,
    );
  }

  createDimensionOverlay(container) {
    const overlay = document.createElement("div");
    overlay.className = "dimension-overlay";
    overlay.textContent = "80x24";
    container.appendChild(overlay);
    return overlay;
  }

  updateOverlay(id, status, extra = {}) {
    const t = this.terminals.get(id);
    if (!t?.overlay) return;

    const overlay = t.overlay;
    const icon = overlay.querySelector(".overlay-icon");
    const message = overlay.querySelector(".overlay-message");
    const actions = overlay.querySelector(".overlay-actions");

    // Any status change invalidates a running next-attempt countdown.
    clearInterval(t.reconnectCountdownTimer);
    t.reconnectCountdownTimer = null;

    // The person's account is turned off: the page's one notice says why the
    // terminal stopped, and its last output stays in view.
    if (window.AccessDenied?.callerAccountOff?.()) {
      overlay.classList.add("hidden");
      return;
    }

    const formatAttempt = window.ReconnectClassify.formatReconnectAttempt;
    // M8b: Open Setup only where it can help (before the first owner exists,
    // or for a caller the server lets into Setup, auth.maySetup); the server
    // enforces the same (decideSetupAccess).
    const offersSetup =
      window.AccessDenied?.setupOverlayOffersSetup?.({
        bootstrapped: this.setupStatus?.bootstrap?.bootstrapped,
      }) ?? true;
    // Look polish B: the seconds named are true when shown (counted down
    // below; none for a wait of a second or less, reconnect-classify.js).
    const secondsLeft =
      window.ReconnectClassify.reconnectSecondsLeft ?? (() => 0);
    // The sentence of the two overlays that count down to the next try.
    const countdownMessage = (left) =>
      status === "waiting"
        ? window.ReconnectClassify.formatWaitingForSession({
            secondsLeft: left,
          })
        : formatAttempt({
            attempt: extra.attempt,
            maxRetries: extra.maxRetries,
            secondsLeft: left,
          });
    const firstCountdown = ["reconnecting", "waiting"].includes(status)
      ? countdownMessage(secondsLeft({ delayMs: extra.delay }))
      : "";
    const overlayConfigs = {
      connected: { hidden: true },
      // While the connection is down the overlay shows the look's Offline
      // shape, drawn by the stylesheet (.overlay-icon[data-mark="offline"]),
      // not an emoji.
      reconnecting: {
        mark: "offline",
        message: firstCountdown,
        actions: "",
      },
      // The session runs, but the server cannot open it right now; the page
      // tries again by itself (ReconnectingWebSocket).
      waiting: {
        mark: "offline",
        message: firstCountdown,
        actions: `
        <button class="btn" data-overlay-action="retry">Retry</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      reconnect_prompt: {
        mark: "offline",
        message: "Connection lost. Reconnect when you are ready.",
        actions:
          '<button class="btn btn-primary" data-overlay-action="retry">Reconnect</button>',
      },
      reconnect_manual: {
        icon: "⏸️",
        message: "Connection lost. Automatic reconnect is off.",
        actions:
          '<button class="btn btn-primary" data-overlay-action="retry">Reconnect</button>',
      },
      failed: {
        icon: "❌",
        message: "Connection lost",
        actions: `
        <button class="btn" data-overlay-action="retry">Retry</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      dead: {
        icon: "💀",
        message:
          window.ReconnectClassify.endedOverlayMessage?.(extra) ??
          "Terminal no longer exists",
        actions: `
        <button class="btn btn-primary" data-overlay-action="new-terminal">New Terminal</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      setup_required: {
        icon: "🔒",
        message:
          "Terminal access is locked — server setup (bootstrap) or permission is required.",
        actions: `
        ${offersSetup ? '<button class="btn btn-primary" data-overlay-action="setup">Open Setup</button>' : ""}
        <button class="btn" data-overlay-action="retry">Retry</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      // M8b: the server refused this terminal's connection and said why
      // (ReconnectingWebSocket asked once); reconnecting has stopped.
      refused: {
        icon: "🔒",
        message:
          status === "refused"
            ? window.ReconnectClassify.refusedOverlayMessage?.(
                extra || {},
                window.AccessDenied?.refusalText,
              )
            : "",
        actions: `
        <button class="btn btn-primary" data-overlay-action="new-terminal">New Terminal</button>
        <button class="btn" data-overlay-action="retry">Retry</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      signin_required: {
        icon: "🔒",
        message:
          "Your sign-in has ended. This terminal keeps running; sign in again to reconnect.",
        actions: "",
      },
      taken_over: {
        icon: "📱",
        message: "Session resumed on another device",
        actions: `
        <button class="btn" data-overlay-action="retry">Resume Here</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
      exited: {
        icon: "⏹️",
        message: `Process exited with code ${extra}`,
        actions: `
        <button class="btn btn-primary" data-overlay-action="new-terminal">New Terminal</button>
        <button class="btn" data-overlay-action="close">Close</button>
      `,
      },
    };

    const config = overlayConfigs[status];
    if (config?.hidden) {
      overlay.classList.add("hidden");
    } else if (config) {
      overlay.classList.remove("hidden");
      icon.textContent = config.icon || "";
      if (config.mark) icon.dataset.mark = config.mark;
      else delete icon.dataset.mark;
      message.textContent = config.message;
      actions.innerHTML = config.actions;
      actions.onclick = (event) => {
        const target = event.target instanceof Element ? event.target : null;
        const button = target?.closest("[data-overlay-action]");
        if (!button) return;
        const action = button.dataset.overlayAction;
        if (action === "retry") {
          this.retryConnection(id);
          return;
        }
        if (action === "new-terminal") {
          this.closeTerminal(id);
          this.createTerminal();
          return;
        }
        if (action === "setup") {
          void this.openSetupForRefusal();
          return;
        }
        if (action === "close") {
          this.closeTerminal(id);
        }
      };

      if (firstCountdown && extra.delay > 1000) {
        const startedAt = Date.now();
        t.reconnectCountdownTimer = setInterval(() => {
          const left = secondsLeft({
            delayMs: extra.delay,
            elapsedMs: Date.now() - startedAt,
          });
          message.textContent = countdownMessage(left);
          if (left <= 0) {
            clearInterval(t.reconnectCountdownTimer);
            t.reconnectCountdownTimer = null;
          }
        }, 1000);
      }
    }
  }

  handleStatusChange(id, status, extra) {
    const t = this.terminals.get(id);
    const waitingForReplay = Boolean(
      status === "connected" &&
      (t?.awaitingReconnectReady || t?.ws?.awaitingReconnectReady),
    );
    const effectiveStatus = waitingForReplay ? "reconnecting" : status;

    if (t) {
      t.connectionStatus = effectiveStatus;
      if (
        !["connecting", "reconnecting"].includes(
          this.normalizeConnectionStatus(effectiveStatus),
        )
      ) {
        t.awaitingReconnectReady = false;
      }
      // Look slice 15: the tile's reconnecting chip names the attempt
      // (written to the tile in updatePaneControls). Only shown, never used
      // to decide when or how often to reconnect.
      t.reconnectChip =
        window.ReconnectClassify?.nextReconnectChip?.(t.reconnectChip || null, {
          status: effectiveStatus,
          attempt: extra?.attempt,
          maxRetries: extra?.maxRetries,
        }) ?? null;
    }

    this.updateOverlay(id, effectiveStatus, extra);
    if (effectiveStatus === "signin_required") {
      this.showSignInEnded({ again: true });
    }
    if (
      effectiveStatus === "refused" &&
      extra?.payload?.reason === "user_disabled"
    ) {
      void this.noteAccountRefused();
    }
    if (id === this.activeId) {
      this.updateConnectionStatus(
        t
          ? this.getTerminalConnectionStatus(t)
          : this.normalizeConnectionStatus(effectiveStatus),
      );
    }

    if (effectiveStatus === "connected") {
      // Mark terminal as successfully connected
      if (t) {
        t.hasConnected = true;
        dbg(`[reconnect] Terminal ${id} marked as hasConnected=true`);
      }

      this.performReconnectLayoutSync(id, {
        forceResize: true,
        scrollToPrompt: this.getReconnectScrollToPrompt(),
      });
    } else if (waitingForReplay) {
      dbg(`[reconnect] Transport connected for ${id}, waiting for ready`);
    }

    const tab =
      this.getWorkspaceTab(t?.workspaceId) ||
      this.tabs.querySelector(`[data-id="${id}"]`);
    dbg(
      `[reconnect] Tab update for ${id}: status=${effectiveStatus}, tab found=${!!tab}, hasConnected=${t?.hasConnected}`,
    );
    if (tab) {
      this.applyWorkspaceConnectionState(tab, t?.workspaceId, [
        effectiveStatus,
      ]);
      dbg(`[reconnect] Workspace ${t?.workspaceId || id} status updated`);
    } else if (t) {
      console.warn(`[reconnect] Tab not found for ${id}!`);
    }
    this.updatePaneControls();
  }

  retryConnection(id) {
    this.terminals.get(id)?.ws?.retry();
    // One Retry for all: every other terminal that has given up tries again
    // too, so a phone back from a network drop needs one tap, not one per
    // terminal.
    for (const [otherId, t] of this.terminals) {
      if (otherId === id || t.disposed) continue;
      if (t.ws?.hasGivenUp?.()) t.ws.retry();
    }
  }

  // When the browser reports it is online again, or the page becomes
  // visible again, every terminal that waits for its next try, or has given
  // up, tries again at once instead of waiting out its backoff or showing
  // "Connection lost" for good.
  setupReconnectOnReturn() {
    window.addEventListener("online", () => this.reconnectWaitingTerminals());
    document.addEventListener("visibilitychange", () => {
      if (document.visibilityState === "visible") {
        this.reconnectWaitingTerminals();
      }
    });
  }

  reconnectWaitingTerminals() {
    // Still offline: the "online" event comes later and tries then.
    if (navigator.onLine === false) return;
    for (const t of this.terminals.values()) {
      if (!t.disposed) t.ws?.reconnectNow?.();
    }
  }

  // Notice when input typed during a connect/reconnect could not be delivered
  // (queue bound hit, input too old, or the terminal ended before the
  // connection came back). One toast per terminal; repeats replace it.
  showInputDroppedNotice(id) {
    const t = this.terminals.get(id);
    if (!t || t.disposed) return;
    const label = this.formatCwdLabel?.(t.cwd || "") || "";
    this.notify({
      key: `input-dropped:${id}`,
      kind: "warning",
      title: "Input not sent — connection was down",
      body: label
        ? `${label}: retype it once the terminal is connected.`
        : "Retype it once the terminal is connected.",
      timeoutMs: 6000,
    });
  }

  // Touch layouts keep a reader who scrolled back where they are on
  // reconnect and tab return; only a view already at the prompt is pinned
  // there. Other layouts keep the old rule (touch-capable: always snap).
  getReconnectScrollToPrompt() {
    if (this.isTouchLayout()) return "if-at-bottom";
    return platformDetector.hasTouch;
  }

  isTerminalAtBottom(t) {
    const buffer = t?.terminal?.buffer?.active;
    if (!buffer) return true;
    return buffer.viewportY >= buffer.baseY;
  }

  // scrollToPrompt: true, false, or "if-at-bottom" (decided before the
  // re-fit, which can move the viewport).
  performReconnectLayoutSync(
    id,
    { forceResize = false, scrollToPrompt = false } = {},
  ) {
    const t = this.terminals.get(id);
    if (!t?.fitAddon || !t?.terminal) return;

    requestAnimationFrame(() => {
      if (t.disposed) return;
      try {
        if (scrollToPrompt === "if-at-bottom") {
          scrollToPrompt = this.isTerminalAtBottom(t);
        }
        this.fitTerminalState(t);
        this.sendResize(id, t.terminal.cols, t.terminal.rows, {
          force: forceResize,
        });
        t.terminal.refresh(0, Math.max(0, t.terminal.rows - 1));
        if (scrollToPrompt) {
          t.terminal.scrollToBottom();
          const viewport = this.getTerminalViewport(t);
          if (viewport) viewport.scrollTop = viewport.scrollHeight;
        }
      } catch (err) {
        console.warn(`[reconnect] Layout sync failed for ${id}:`, err);
      }
    });
  }

  handleReconnectLifecycle(id, message) {
    const t = this.terminals.get(id);
    if (!t) return;

    if (message.phase === "replay-start") {
      // Output replayed after a reconnect is old output: an OSC 52 copy in it
      // is dropped (web/terminal-clipboard.js) until "ready" below. Each
      // replay is numbered, so an older replay's end cannot clear this one.
      window.TerminalClipboard?.beginReplay(t);
      // The replay clears the scrollback and writes it again: a reader who
      // scrolled back is put back at "ready", as far from the end as before.
      // Touch devices go to the prompt instead (the layout sync below).
      const view = t.terminal?.buffer?.active;
      if (view && !platformDetector.hasTouch) {
        t.replayLinesFromEnd ||= view.baseY - view.viewportY;
      }
      t.awaitingReconnectReady = true;
      t.connectionStatus = "reconnecting";
      if (id === this.activeId) {
        this.updateConnectionStatus("reconnecting");
      }
      const tab = this.getWorkspaceTab(t.workspaceId);
      if (tab) this.applyWorkspaceConnectionState(tab, t.workspaceId);
      this.updatePaneControls();
      return;
    }

    if (message.phase === "replay-complete") {
      this.performReconnectLayoutSync(id, {
        forceResize: true,
        scrollToPrompt: platformDetector.hasTouch,
      });
      t.ws?.send(JSON.stringify({ type: "resume-ready" }));
      return;
    }

    if (message.phase === "ready") {
      t.awaitingReconnectReady = false;
      const linesFromEnd = t.replayLinesFromEnd;
      if (linesFromEnd > 0) {
        t.replayLinesFromEnd = 0;
        t.terminal.write("", () => {
          if (t.disposed) return;
          const end = t.terminal.buffer.active.baseY;
          t.terminal.scrollToLine(Math.max(0, end - linesFromEnd));
        });
      }
      if (t.clipboardReplaying) {
        // xterm.js parses written output later; the callback of an empty
        // write runs once everything written before it (the replay) is
        // parsed, so the flag stays up for all of the replay. It clears only
        // this replay's mark: a newer replay that started meanwhile stays
        // marked until its own "ready".
        const replay = t.clipboardReplaySeq;
        const end = () => window.TerminalClipboard?.endReplay(t, replay);
        if (typeof t.terminal?.write === "function") {
          t.terminal.write("", end);
        } else {
          end();
        }
      }
      if (id === this.activeId) {
        if (this.isTouchLayout()) {
          // On touch, focus means the keyboard: a reconnect never opens it.
          // Re-assert focus only when this terminal already had it, and keep
          // a reader who scrolled back where they are.
          if (this.getTerminalTextarea(t) === document.activeElement) {
            this.focusTerminal(id, {
              syncSize: false,
              scrollToPrompt: this.isTerminalAtBottom(t),
              ensureVisible: false,
            });
          }
          return;
        }
        // A reload that opens the Monitor from the address is a reconnect for
        // the terminal behind it: the keyboard stays where it is.
        if (this.monitorHasKeyboard()) return;
        this.focusTerminal(id, {
          syncSize: false,
          scrollToPrompt: platformDetector.hasTouch,
          ensureVisible: false,
        });
      }
    }
  }

  scheduleResize(id) {
    const t = this.terminals.get(id);
    if (!t) return;
    if (t.resizeTimer) clearTimeout(t.resizeTimer);
    t.resizeTimer = setTimeout(() => {
      this.syncTerminalSize(id);
    }, this.resizeDebounceMs);
  }

  showDimensionOverlay(id) {
    const t = this.terminals.get(id);
    if (!t?.dimensionOverlay || !t.terminal) return;
    // Touch layouts: the keyboard or the extra-keys row resizing the grid
    // is expected; a COLSxROWS badge mid-screen there is only noise (the
    // viewport pass sets this window, see handleViewportResize).
    if (
      this.isTouchLayout() &&
      performance.now() < (this.dimensionOverlaySuppressedUntil || 0)
    ) {
      if (this.debugMode) this.updateDebugOverlay(id);
      return;
    }

    const cols = t.terminal.cols;
    const rows = t.terminal.rows;

    t.dimensionOverlay.textContent = `${cols}x${rows}`;
    t.dimensionOverlay.classList.add("visible");

    // Clear existing timer
    if (t.dimensionTimer) clearTimeout(t.dimensionTimer);

    // Hide after 1 second
    t.dimensionTimer = setTimeout(() => {
      t.dimensionOverlay.classList.remove("visible");
    }, 1000);

    if (this.debugMode) {
      this.updateDebugOverlay(id);
    }
  }

  toggleDebugMode() {
    this.debugMode = !this.debugMode;
    for (const [id, t] of this.terminals) {
      if (t.debugOverlay) {
        t.debugOverlay.classList.toggle("visible", this.debugMode);
        if (this.debugMode) {
          this.updateDebugOverlay(id);
        }
      }
    }
    dbg(`[debug] Terminal debug mode: ${this.debugMode ? "ON" : "OFF"}`);
  }

  updateDebugOverlay(id) {
    const t = this.terminals.get(id);
    if (!t?.debugOverlay || !t.terminal || !t.element || !this.debugMode)
      return;

    const containerWidth = t.element.offsetWidth;
    const containerHeight = t.element.offsetHeight;

    // Calculate expected dimensions based on cell size
    const dims = t.terminal._core._renderService?.dimensions;
    const cellWidth = dims?.css?.cell?.width || 9;
    const cellHeight = dims?.css?.cell?.height || 18;

    const expectedCols = Math.floor((containerWidth - 16) / cellWidth); // 16px padding
    const expectedRows = Math.floor((containerHeight - 16) / cellHeight);

    const actualCols = t.terminal.cols;
    const actualRows = t.terminal.rows;

    const deltaCol = actualCols - expectedCols;
    const deltaRow = actualRows - expectedRows;

    const fields = t.debugOverlay.querySelectorAll("[data-field]");
    fields.forEach((field) => {
      const name = field.dataset.field;
      if (name === "container")
        field.textContent = `${containerWidth}x${containerHeight}px`;
      if (name === "calculated")
        field.textContent = `${expectedCols}x${expectedRows}`;
      if (name === "actual") field.textContent = `${actualCols}x${actualRows}`;
      if (name === "delta") {
        const sign1 = deltaCol >= 0 ? "+" : "";
        const sign2 = deltaRow >= 0 ? "+" : "";
        field.textContent = `${sign1}${deltaCol} / ${sign2}${deltaRow}`;
        field.classList.toggle("mismatch", deltaCol !== 0 || deltaRow !== 0);
      }
    });
  }

  syncTerminalSize(id) {
    const t = this.terminals.get(id);
    if (!t?.terminal) return;
    const fitCols = t.terminal.cols;
    const fitRows = t.terminal.rows;
    // Keep sizing anchored to the current container size to avoid stale oversizing.
    t.preferredCols = fitCols;
    this.sendResize(id, fitCols, fitRows);
  }

  attachResizeObserver(id) {
    const t = this.terminals.get(id);
    if (!t?.element || !t.fitAddon) return;

    if (t.resizeObserver) {
      t.resizeObserver.disconnect();
    }

    const observer = new ResizeObserver(() => {
      if (t.disposed) return;
      if (!t.element || t.element.offsetParent === null) return;
      if (t.fitFrame) return;
      t.fitFrame = requestAnimationFrame(() => {
        t.fitFrame = 0;
        if (t.disposed) return;
        try {
          const prevCols = t.terminal?.cols;
          const prevRows = t.terminal?.rows;
          this.fitTerminalState(t);
          // fitTerminalState only recomputes cols/rows and tells the PTY —
          // it does NOT repaint the buffer. Every other resize path in this
          // file (performReconnectLayoutSync, scheduleTerminalMetricStabilization,
          // toggleFullscreen) follows fit with an explicit refresh; this was the
          // one ResizeObserver-driven path that skipped it, which let a resize
          // mid-drag (IDE sash, dock sash) leave stale/corrupted glyph rows
          // until something else happened to repaint (bug A3a).
          t.terminal.refresh(0, Math.max(0, t.terminal.rows - 1));

          // Match compact chrome behavior to the SAME mobile decision as the
          // toolbar/action-bar chrome swap (getActiveChromeMode / chrome-mobile),
          // not just the width-based smallScreen check. A landscape phone (e.g.
          // 844x390) gets mobile chrome via isMobile even though it isn't
          // smallScreen by width alone — it must not be held to the desktop
          // 60x16 threshold with the warning left un-suppressed.
          const cols = t.terminal.cols;
          const rows = t.terminal.rows;
          const usesCompactLayout = this.getActiveChromeMode() === "mobile";
          const minCols = usesCompactLayout ? 40 : 60;
          const minRows = usesCompactLayout ? 12 : 16;
          const isTooSmall = cols < minCols || rows < minRows;

          // Hide the warning for compact layouts where the bottom action bar
          // is expected, for the bottom dock where a short terminal strip is
          // the whole point, and for the IDE mode bottom panel — its fixed
          // activity-bar + sidebar chrome routinely squeezes the main column
          // below 60 cols at ordinary desktop widths even though the
          // resulting terminal is perfectly usable (same class of
          // "intentionally short/narrow docked panel" as sessionsDocked).
          const sessionsDocked =
            document.body.classList.contains("sessions-docked");
          const ideDocked = document.body.classList.contains("ide-mode");
          if (t.sizeWarning) {
            const showWarning =
              isTooSmall && !usesCompactLayout && !sessionsDocked && !ideDocked;
            t.sizeWarning.classList.toggle("visible", showWarning);
            if (showWarning) {
              // Keep the warning copy honest — render the ACTUAL thresholds
              // used above instead of a hardcoded string that can drift.
              t.sizeWarning.textContent = `Terminal too small. Minimum size: ${minCols}x${minRows}`;
            }
          }

          // A selection does not survive a grid change: tmux redraws the pane
          // at the new size, so the selected cells now hold other text (or
          // nothing). Left in place it showed as a stray highlight block in
          // the inactive pane after a split, and a copy would take the wrong
          // text (R3). Only on a real grid change, never per keystroke, and
          // not on touch layouts, where the keyboard opening or closing
          // resizes the grid in the middle of a long-press copy.
          if (
            (t.terminal.cols !== prevCols || t.terminal.rows !== prevRows) &&
            !this.isTouchLayout() &&
            t.terminal.hasSelection?.()
          ) {
            t.terminal.clearSelection();
          }
          // Always send resize - terminal will work even if small
          this.scheduleResize(id);

          // Only flash the ColsxRows overlay when the GRID actually changed —
          // sub-cell container jitter (toolbar reflow, badge updates, 1px
          // sash noise) used to storm every visible terminal with overlays.
          if (t.terminal.cols !== prevCols || t.terminal.rows !== prevRows) {
            this.showDimensionOverlay(id);
          }
        } catch (err) {
          if (DEBUG) dbg("resizeObserver error", { id, err });
        }
      });
    });

    observer.observe(t.element);
    t.resizeObserver = observer;
  }

  // Create a new terminal in a new workspace (split=false) or current workspace (split=true)
  async createTerminal(split = false, options = {}) {
    // `createRequest({ cols, rows })` replaces the POST /api/terminals call
    // (S3 resume: the server creates the terminal and types the command).
    const {
      skipBootstrapWait = false,
      cwd: cwdOverride,
      createRequest = null,
    } = options;
    // What the server answered, for the refusal toast: { status, payload }.
    // `answered` tells "no answer at all" apart from a failure in this page.
    let refusal = null;
    let answered = false;

    try {
      // Inside the try: a failure here used to be an unhandled rejection
      // that only the console showed.
      if (!skipBootstrapWait) {
        await this.waitForBootstrap();
      }
      await this.waitForFontMetrics();

      // The person's account is turned off: nothing is sent, whatever asked
      // for the terminal, and the card or the notice says why.
      if (window.AccessDenied?.callerAccountOff?.()) {
        this.showAccountDisabled();
        return null;
      }

      let cwd = cwdOverride || this.getCurrentDirectoryValue() || undefined;
      const { cols, rows } = this.estimateInitialTerminalSize(split);

      const postTerminal = (requestCwd) =>
        createRequest
          ? createRequest({ cols, rows })
          : fetch("/api/terminals", {
              method: "POST",
              headers: { "Content-Type": "application/json" },
              body: JSON.stringify({ cwd: requestCwd, cols, rows }),
            });
      let res = await postTerminal(cwd);
      answered = true;

      if (!res.ok) {
        // Surface the backend's real reason (e.g. SQLITE_BUSY-driven 500,
        // max-terminals limit, bad cwd) instead of a generic, doubled message.
        let reason = `HTTP ${res.status}`;
        let denialReason = null;
        let denialPayload = null;
        try {
          const body = await res.json();
          denialPayload = body;
          reason = body.message || body.error || reason;
          denialReason = body.reason || null;
        } catch (_) {
          /* non-JSON body — keep the status code */
        }
        // An implicit cwd (the field / saved default) outside the allowed
        // roots: start in the server's default root instead of failing.
        if (
          !createRequest &&
          window.LiveCwd?.shouldRetryCreateWithoutCwd?.({
            status: res.status,
            reason: denialReason,
            cwd,
            explicitCwd: Boolean(cwdOverride),
          })
        ) {
          const rejectedCwd = cwd;
          cwd = undefined;
          res = await postTerminal(undefined);
          if (res.ok) {
            this.notify({
              key: "terminal-default-root",
              kind: "info",
              title: "Opened in the default folder",
              body: `${rejectedCwd} is outside the allowed folders.`,
            });
          } else {
            reason = `HTTP ${res.status}`;
            denialPayload = null;
            try {
              const body = await res.json();
              denialPayload = body;
              reason = body.message || body.error || reason;
            } catch (_) {
              /* non-JSON body — keep the status code */
            }
          }
        }
        if (!res.ok) {
          refusal = { status: res.status, payload: denialPayload };
          throw new Error(reason);
        }
      }

      const terminalInfo = await res.json();
      const { id } = terminalInfo;
      const resolvedCwd = terminalInfo.cwd || cwd;

      // Determine workspace ID
      let workspaceId;
      if (split && this.activeId) {
        // Add to current workspace
        workspaceId = this.terminals.get(this.activeId)?.workspaceId;
      }
      if (!workspaceId) {
        // New workspace
        this.workspaceIndex++;
        workspaceId = `ws-${this.workspaceIndex}`;
      }

      const element = this.tileManager.createTile(
        id,
        workspaceId,
        split,
        (tid) => this.closeTerminal(tid),
        (tid) => this.detachTerminalToWorkspace(tid),
      );
      const overlay = this.createOverlay(element.parentElement);
      const dimensionOverlay = this.createDimensionOverlay(
        element.parentElement,
      );

      const sizeWarning = document.createElement("div");
      sizeWarning.className = "size-warning";
      sizeWarning.textContent = "Terminal too small. Minimum size: 60x16";
      element.parentElement.appendChild(sizeWarning);

      // Build debug overlay with DOM methods (safe, no innerHTML)
      const debugOverlay = document.createElement("div");
      debugOverlay.className = "debug-overlay";
      const debugFields = ["container", "calculated", "actual", "delta"];
      const debugLabels = ["Container:", "Calculated:", "Actual:", "Delta:"];
      debugFields.forEach((field, i) => {
        const row = document.createElement("div");
        row.className = "debug-row";
        const label = document.createElement("span");
        label.className = "debug-label";
        label.textContent = debugLabels[i];
        const value = document.createElement("span");
        value.className = "debug-value";
        value.dataset.field = field;
        value.textContent = "0x0";
        row.appendChild(label);
        row.appendChild(value);
        debugOverlay.appendChild(row);
      });
      element.parentElement.appendChild(debugOverlay);

      const terminal = this.createXtermInstance(id);
      terminal.open(element);
      const viewFollow = this.trackViewFollowing(terminal, element);
      const activationCleanup = this.bindTerminalActivation(id, element);
      const selectionEdgeCleanup =
        window.TerminalSelection?.attachSelectionEdgeAutoScroll?.(
          terminal,
          element,
        ) || null;
      const webglAddon = this.setupTerminalRenderer(id, terminal);
      const osc7Disposable = this.attachOsc7Handler(id, terminal);

      const fitAddon = terminal._fitAddon;
      fitAddon.fit();
      this.normalizeTerminalGeometry({ terminal });

      const ws = new ReconnectingWebSocket(
        this.terminalSocketUrl(id),
        id,
        {
          onInput: (data) => this.noteTerminalInput(data),
          onMessage: (data) => {
            terminal.write(data);
            this.noteTerminalOutput();
          },
          onStatusChange: (status, extra) =>
            this.handleStatusChange(id, status, extra),
          onLifecycle: (message) => this.handleReconnectLifecycle(id, message),
          onTerminalState: (message) =>
            this.applyTerminalRuntimeState(id, message),
          onScrollPosition: (state) =>
            this.terminals.get(id)?.touchScroll?.render(state),
          onHaltTouchScroll: () =>
            this.terminals.get(id)?.touchScroll?.halt(),
          onInputDropped: () => this.showInputDroppedNotice(id),
          getReconnectBehavior: () => this.reconnectBehavior,
          isCompanySignIn: () => this.companySignIn,
          isEdgeSignIn: () => this.edgeSignIn,
          onAccountOff: () => this.noteAccountRefused(),
        },
      );

      const inputState = this.createInputState();
      const onDataDisposable = terminal.onData((data) => {
        // Debug: direct DOM update to see if onData fires at all
        const debugEl = document.getElementById("modifier-debug");
        if (debugEl) {
          debugEl.textContent = `onData: "${data}" | mods: ${JSON.stringify(this.extraKeys?.modifiers)}`;
        }

        // xterm reads an emptied helper textarea as "" (see the touch
        // fallback); there is nothing to forward.
        if (!data) return;
        // What xterm forwards claims the DOM event it came from (F17).
        inputState.keystroke?.xtermData(data);

        if (inputState.pasteDepth > 0) {
          ws.sendInput(data);
          return;
        }

        const mods = this.extraKeys?.modifiers;
        dbg("[ExtraKeys] onData:", JSON.stringify(data), "mods:", mods);
        const finalData = this.applyExtraKeyModifiers(data, {
          log: true,
        });
        ws.sendInput(finalData);
      });

      const inputFallbackCleanup = this.attachMobileInputFallback(
        ws,
        element,
        inputState,
      );
      const pasteFallbackCleanup = this.attachClipboardPasteFallback(
        ws,
        element,
        terminal,
        inputState,
      );
      const tmuxScrollbackCleanup = this.attachTmuxScrollbackWheel(
        ws,
        element,
        terminalInfo.backendMode,
        () => terminal.modes?.mouseTrackingMode,
      );
      const touchScroll = this.attachTouchScrollGesture(element, id, {
        ws,
        terminal,
        backendMode: terminalInfo.backendMode,
      });
      dbg("[ExtraKeys] attachMobileInputFallback (create)", {
        id,
        attached: !!inputFallbackCleanup,
      });

      this.tabIndex++;
      const tabNum = this.tabIndex;
      this.terminals.set(id, {
        terminal,
        fitAddon,
        webglAddon,
        ws,
        element,
        overlay,
        dimensionOverlay,
        sizeWarning,
        debugOverlay,
        dimensionTimer: null,
        cwd: resolvedCwd,
        running: false,
        busy: false,
        lastExitCode: null,
        agentName: null,
        agentState: null,
        agentTurnCompletedAt: terminalInfo.agentTurnCompletedAt || null,
        ports: [],
        isWorktree: false,
        recentTools: [],
        backendMode: terminalInfo.backendMode || null,
        supportsLinkedView: Boolean(terminalInfo.supportsLinkedView),
        tabNum,
        workspaceId,
        originalWorkspaceId: workspaceId,
        resizeObserver: null,
        resizeTimer: null,
        preferredCols: 0,
        lastSentCols: null,
        lastSentRows: null,
        fitFrame: 0,
        onDataDisposable,
        osc7Disposable,
        inputFallbackCleanup,
        pasteFallbackCleanup,
        tmuxScrollbackCleanup,
        touchScroll,
        activationCleanup,
        selectionEdgeCleanup,
        viewFollow,
        inputState,
        awaitingReconnectReady: false,
        connectionStatus: "connecting",
      });
      this.syncWorkspaceLauncher();

      // Register with session registry for reconnection persistence
      this.sessionRegistry.register(id, {
        workspaceId,
        cwd: resolvedCwd,
        tabNum,
        originalWorkspaceId: workspaceId,
      });

      // Only add tab for new workspaces, not splits
      if (!split) {
        this.addTab(id, resolvedCwd, tabNum, workspaceId);
      } else {
        // Update tab badge count for split workspaces
        this.updateTabGroups();
      }
      this.queueTelemetryRefresh(0);
      this.switchTo(id);
      this.attachResizeObserver(id);
      this.scheduleTerminalMetricStabilization(id);

      // Disable mobile keyboard autocorrect etc.
      setTimeout(() => this.disableMobileKeyboardFeatures(element), 100);
      return terminalInfo;
    } catch (err) {
      console.error("Failed to create terminal:", err);
      const message = err instanceof Error ? err.message : String(err || "");
      const title = "Couldn't open a terminal";
      this.showRefusalNotice({
        key: "terminal-create",
        title,
        status: refusal ? refusal.status : 0,
        payload: refusal?.payload || null,
        message,
        retry: () => this.createTerminal(split, options),
        // The server did answer and accept: the failure is in this page.
        notice:
          answered && !refusal
            ? {
                kind: "error",
                title,
                body: `${message || "Something went wrong in this page"}. Reload the page, then try again.`,
                action: "reload",
              }
            : null,
      });
      return null;
    }
  }

  async createLinkedView() {
    if (!this.activeId) return;
    const active = this.getActiveTerminal();
    if (!this.canCreateLinkedView(active)) return;
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.explainAccountOff();
      return;
    }

    let status = 0;
    let payload = null;
    try {
      const res = await fetch(
        `/api/terminals/${encodeURIComponent(this.activeId)}/linked-view`,
        { method: "POST" },
      );
      status = res.status;
      payload = await res.json().catch(() => ({}));
      if (!res.ok) {
        throw new Error(payload.error || "Failed to create linked view");
      }

      await this.reconnectToTerminal(payload.id, payload.cwd, null, {
        showReconnectBanner: false,
        isReconnection: false,
        backendMode: payload.backendMode || null,
        supportsLinkedView: Boolean(payload.supportsLinkedView),
      });
    } catch (err) {
      console.error("Failed to create linked view:", err);
      this.showRefusalNotice({
        key: "linked-view",
        title: "Couldn't open a linked view",
        status,
        payload: status && status >= 400 ? payload : null,
        message: err instanceof Error ? err.message : "",
        retry: () => this.createLinkedView(),
      });
    }
  }

  addTab(id, cwd, tabNum, workspaceId) {
    const existingTab = this.getWorkspaceTab(workspaceId);
    if (existingTab) {
      this.retargetWorkspaceTab(workspaceId, id);
      this.renderWorkspaceTab(existingTab, cwd);
      return existingTab;
    }
    const tab = document.createElement("div");
    tab.className = "tab";
    tab.dataset.id = id;
    tab.dataset.workspaceId = workspaceId;
    tab.dataset.index = tabNum % 9 || 9;
    tab.tabIndex = 0;
    tab.setAttribute("role", "tab");
    tab.setAttribute("aria-selected", "false");

    const label = this.formatCwdLabel(cwd);
    tab.innerHTML = `
      <span class="tab-dot"></span>
      <span class="tab-index"></span>
      <span class="tab-count"></span>
      <span class="tab-copy">
        <span class="tab-label"></span>
        <span class="tab-meta" hidden></span>
        <span class="tab-signal-badge" hidden aria-hidden="true"></span>
      </span>
      <button class="tab-close" title="Close workspace" aria-label="Close workspace">&times;</button>
      <span class="tab-attention state-shape" role="img" hidden></span>
      <span class="tab-progress" hidden aria-hidden="true"></span>
    `;
    // textContent: a cwd basename is user data, never markup.
    tab.querySelector(".tab-index").textContent = String(tabNum);
    tab.querySelector(".tab-label").textContent = label;

    tab.querySelector(".tab-close").addEventListener("click", (e) => {
      e.stopPropagation();
      this.closeWorkspace(workspaceId);
    });

    tab.addEventListener("click", (e) => {
      if (e.target.closest(".tab-close")) return;
      const targetId = this.resolveWorkspaceTerminalId(workspaceId, id);
      if (targetId) this.switchTo(targetId);
    });
    tab.addEventListener("keydown", (e) => {
      if (e.target.closest(".tab-close")) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        const targetId = this.resolveWorkspaceTerminalId(workspaceId, id);
        if (targetId) this.switchTo(targetId);
      }
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault();
        const tabs = Array.from(this.tabs.querySelectorAll(".tab"));
        const currentIndex = tabs.indexOf(tab);
        if (currentIndex === -1 || tabs.length <= 1) return;
        const direction = e.key === "ArrowRight" ? 1 : -1;
        const nextIndex =
          (currentIndex + direction + tabs.length) % tabs.length;
        tabs[nextIndex]?.focus();
      }
    });

    // Drag and drop for merging workspaces
    tab.draggable = true;
    tab.addEventListener("dragstart", (e) => {
      e.dataTransfer.setData("text/plain", workspaceId);
      tab.classList.add("dragging");
      this.draggingTabId = id;
      this.draggingWorkspaceId = workspaceId;
    });
    tab.addEventListener("dragend", () => {
      tab.classList.remove("dragging");
      this.draggingTabId = null;
      this.draggingWorkspaceId = null;
      this.clearDropTargets();
    });
    tab.addEventListener("dragover", (e) => {
      e.preventDefault();
      if (
        this.draggingWorkspaceId &&
        this.draggingWorkspaceId !== workspaceId
      ) {
        tab.classList.add("drop-target");
      }
    });
    tab.addEventListener("dragleave", () => {
      tab.classList.remove("drop-target");
    });
    tab.addEventListener("drop", (e) => {
      e.preventDefault();
      const draggedWsId = e.dataTransfer.getData("text/plain");
      if (draggedWsId && draggedWsId !== workspaceId) {
        // Merge dragged workspace into this workspace
        this.mergeWorkspacesUI(draggedWsId, workspaceId);
      }
      this.clearDropTargets();
    });

    this.insertTabAtSavedRank(tab);
    this.renumberTabs();
    this.updateTabGroups();
    return tab;
  }

  // Reload re-creates tabs in the server's session order; while that startup
  // restore runs, put each one back at its saved position
  // (web/toolbar-layout.js). New tabs and unknown ones append.
  insertTabAtSavedRank(tab) {
    const helpers = window.ToolbarLayout;
    const existing = Array.from(this.tabs.querySelectorAll(".tab"));
    if (
      !this.restoringTabOrder ||
      !helpers?.getTabInsertionIndex ||
      existing.length === 0
    ) {
      this.tabs.appendChild(tab);
      return;
    }
    const savedOrder = helpers.loadTabOrder(this.getTabOrderStorage());
    const index = helpers.getTabInsertionIndex(
      savedOrder,
      existing.map((element) => element.dataset.workspaceId),
      tab.dataset.workspaceId,
    );
    const before = existing[index];
    if (before) this.tabs.insertBefore(tab, before);
    else this.tabs.appendChild(tab);
  }

  getTabOrderStorage() {
    try {
      return window.localStorage;
    } catch {
      return null;
    }
  }

  // Saved on every render that changes the order; skipped while startup is
  // still re-attaching tabs (a partial order would overwrite the saved one).
  persistTabOrder() {
    const helpers = window.ToolbarLayout;
    if (!helpers?.saveTabOrder || this.restoringTabOrder) return;
    const ids = Array.from(this.tabs.querySelectorAll(".tab"))
      .map((tab) => tab.dataset.workspaceId)
      .filter(Boolean);
    // An empty strip (startup before the restore, or every tab closed) keeps
    // the saved ranks; the next real tab overwrites them anyway.
    if (ids.length === 0) return;
    const key = ids.join("|");
    if (key === this.persistedTabOrderKey) return;
    this.persistedTabOrderKey = key;
    helpers.saveTabOrder(this.getTabOrderStorage(), ids);
  }

  clearDropTargets() {
    this.tabs
      .querySelectorAll(".tab")
      .forEach((t) => t.classList.remove("drop-target", "dragging"));
  }

  // Tab numbers (and the Ctrl+1..9 targets) follow the visual order on every
  // render; creation-time numbers drifted after closes/merges ("1", "3").
  renumberTabs() {
    Array.from(this.tabs.querySelectorAll(".tab")).forEach((tab, index) => {
      const number = String(index + 1);
      if (index < 9) tab.dataset.index = number;
      else delete tab.dataset.index;
      const indexEl = tab.querySelector(".tab-index");
      if (indexEl && indexEl.textContent !== number) {
        indexEl.textContent = number;
      }
    });    this.persistTabOrder();
  }

  updateTabGroups() {
    this.syncAttentionIndicators();
    this.renumberTabs();
    this.tabs.querySelectorAll(".tab").forEach((tab) => {
      this.renderWorkspaceTab(tab);
    });
    this.updatePaneControls();
    this.refreshCommandPalette();
    this.scheduleDesktopToolbarDensitySync();
  }

  getWorkspaceTab(workspaceId) {
    if (!workspaceId) return null;
    return (
      Array.from(this.tabs.querySelectorAll(".tab")).find(
        (tab) => tab.dataset.workspaceId === workspaceId,
      ) || null
    );
  }

  retargetWorkspaceTab(workspaceId, preferredId = null) {
    const tab = this.getWorkspaceTab(workspaceId);
    if (!tab) return null;
    const preferredTerminal = preferredId
      ? this.terminals.get(preferredId)
      : null;
    const terminalId =
      preferredTerminal?.workspaceId === workspaceId
        ? preferredId
        : this.resolveWorkspaceTerminalId(workspaceId);
    if (terminalId && this.terminals.has(terminalId)) {
      tab.dataset.id = terminalId;
    }
    return tab;
  }

  updatePaneControls() {
    this.tileManager.tiles.forEach((tile, id) => {
      const terminal = this.terminals.get(id);
      const paneCount = terminal
        ? this.getWorkspaceTerminals(terminal.workspaceId).length
        : 0;
      const canDetach = paneCount > 1;
      const connectionStatus = this.getTerminalConnectionStatus(terminal);
      const connectionLabel = this.getConnectionStatusLabel(connectionStatus);
      const activity = this.getPaneActivityState(terminal);
      const cwd = terminal?.cwd || "Terminal";

      tile.element.classList.toggle("workspace-multi-pane", canDetach);
      tile.element.dataset.connectionStatus = connectionStatus;
      const chip =
        connectionStatus === "reconnecting" ? terminal?.reconnectChip : null;
      if (chip?.label) tile.element.dataset.reconnectLabel = chip.label;
      else delete tile.element.dataset.reconnectLabel;
      if (chip?.fade) tile.element.dataset.reconnectFade = chip.fade;
      else delete tile.element.dataset.reconnectFade;
      tile.element.dataset.activity = activity.key;
      tile.element.title = `${cwd}\n${connectionLabel} • ${activity.accessibleLabel}`;
      tile.element.setAttribute(
        "aria-label",
        `Terminal pane: ${cwd}. ${connectionLabel}. ${activity.accessibleLabel}.`,
      );

      if (tile.detachButton) {
        const label = terminal?.cwd
          ? `Move ${this.sessionDisplayName(terminal)} pane to a new tab`
          : "Move pane to a new tab";
        tile.detachButton.title = label;
        tile.detachButton.setAttribute("aria-label", label);
      }
    });
    // Agent runtime state changes land here (applyTerminalRuntimeState ->
    // updateTabGroups), so the quick-reply chips follow the agent.
    this.extraKeys?.syncQuickReplies?.();
  }

  groupWithPrevious() {
    const ids = Array.from(this.terminals.keys());
    const currentIndex = ids.indexOf(this.activeId);
    if (currentIndex > 0) {
      const prevId = ids[currentIndex - 1];
      this.tileManager.mergeTiles(this.activeId, prevId);
      this.updateTabGroups();
    }
  }

  ungroupCurrent() {
    if (!this.activeId) return;
    const terminal = this.terminals.get(this.activeId);
    if (this.getWorkspaceTerminals(terminal?.workspaceId).length > 1) {
      this.detachTerminalToWorkspace(this.activeId);
      return;
    }
    this.tileManager.removeFromGroup(this.activeId);
    this.updateTabGroups();
  }

  detachTerminalToWorkspace(id = this.activeId) {
    const terminal = this.terminals.get(id);
    if (!terminal?.workspaceId) return false;

    const sourceWorkspaceId = terminal.workspaceId;
    const sourceTerminals = this.getWorkspaceTerminals(sourceWorkspaceId);
    if (sourceTerminals.length <= 1) return false;

    this.workspaceIndex += 1;
    const workspaceId = `ws-${this.workspaceIndex}`;
    this.tabIndex += 1;
    const tabNum = this.tabIndex;
    const sourceSurvivor = sourceTerminals.find((item) => item.id !== id);

    terminal.workspaceId = workspaceId;
    terminal.originalWorkspaceId = workspaceId;
    terminal.tabNum = tabNum;
    this.tileManager.moveTileToWorkspace(id, workspaceId);
    this.sessionRegistry.update(id, {
      workspaceId,
      originalWorkspaceId: workspaceId,
      tabNum,
    });

    if (sourceSurvivor) {
      this.workspaceLastActive.set(sourceWorkspaceId, sourceSurvivor.id);
      this.retargetWorkspaceTab(sourceWorkspaceId, sourceSurvivor.id);
    }
    this.workspaceLastActive.set(workspaceId, id);
    this.addTab(id, terminal.cwd, tabNum, workspaceId);
    this.tileManager.relayout(sourceWorkspaceId);
    this.tileManager.relayout(workspaceId);
    this.updateTabGroups();
    this.switchTo(id);
    return true;
  }

  splitWorkspace() {
    // Create a new terminal in the same workspace (splits the active tile)
    if (!this.activeId) return;
    this.createTerminal(true); // true = split current workspace
  }

  // Close all terminals in a workspace
  closeWorkspace(workspaceId) {
    const terminalsToClose = [];
    this.terminals.forEach((t, id) => {
      if (t.workspaceId === workspaceId) {
        terminalsToClose.push(id);
      }
    });

    // Close all terminals in this workspace
    for (const id of terminalsToClose) {
      this.closeTerminal(id);
    }

    // Remove the tab
    this.tabs.querySelector(`[data-workspace-id="${workspaceId}"]`)?.remove();
    this.workspaceLastActive.delete(workspaceId);
    this.updateTabGroups();
  }

  // Merge one workspace into another (for drag-drop merging)
  mergeWorkspacesUI(fromWorkspaceId, toWorkspaceId) {
    // Update all terminals from the source workspace to the target workspace
    this.terminals.forEach((t, id) => {
      if (t.workspaceId === fromWorkspaceId) {
        t.workspaceId = toWorkspaceId;
        this.sessionRegistry.update(id, {
          workspaceId: toWorkspaceId,
          originalWorkspaceId: t.originalWorkspaceId || fromWorkspaceId,
        });
      }
    });
    const rememberedFrom = this.workspaceLastActive.get(fromWorkspaceId);
    if (rememberedFrom) {
      this.workspaceLastActive.set(toWorkspaceId, rememberedFrom);
      this.workspaceLastActive.delete(fromWorkspaceId);
    }

    // Merge tiles in tile manager
    this.tileManager.mergeWorkspaces(fromWorkspaceId, toWorkspaceId);

    // Remove the old tab
    this.tabs
      .querySelector(`[data-workspace-id="${fromWorkspaceId}"]`)
      ?.remove();
    this.retargetWorkspaceTab(toWorkspaceId);

    // Update tab display
    this.updateTabGroups();

    // `switchTo` owns workspace visibility and active-tab state. Calling
    // showWorkspace first can make activation look like a no-op when the
    // active terminal came from the removed source tab.
    const targetId = this.resolveWorkspaceTerminalId(
      toWorkspaceId,
      this.activeId,
    );
    if (targetId) this.switchTo(targetId);
  }

  resolveWorkspaceTerminalId(workspaceId, fallbackId = null) {
    if (!workspaceId) return fallbackId;
    const remembered = this.workspaceLastActive.get(workspaceId);
    if (
      remembered &&
      this.terminals.has(remembered) &&
      this.terminals.get(remembered)?.workspaceId === workspaceId
    ) {
      return remembered;
    }

    for (const [id, terminal] of this.terminals) {
      if (terminal.workspaceId === workspaceId) {
        return id;
      }
    }

    return fallbackId;
  }

  getActiveWorkspacePaneIds() {
    const workspaceId = this.terminals.get(this.activeId)?.workspaceId;
    if (!workspaceId) return [];
    return this.tileManager
      .getWorkspaceTiles(workspaceId)
      .map((tile) => tile.terminalId)
      .filter((id) => this.terminals.has(id));
  }

  switchToAdjacentPane(direction) {
    const paneIds = this.getActiveWorkspacePaneIds();
    if (paneIds.length < 2) return false;

    const currentIndex = paneIds.indexOf(this.activeId);
    const step = direction < 0 ? -1 : 1;
    const nextIndex =
      currentIndex === -1
        ? 0
        : (currentIndex + step + paneIds.length) % paneIds.length;
    const targetId = paneIds[nextIndex];
    if (!targetId) return false;

    this.switchTo(targetId);
    return true;
  }

  activateTerminal(id) {
    if (!this.terminals.has(id)) return false;
    const t = this.terminals.get(id);
    const changed =
      this.activeId !== id ||
      this.tileManager.activeTileId !== id ||
      this.tileManager.activeWorkspaceId !== t?.workspaceId;
    if (!changed) return false;

    // The search bar/controller are bound to the previous terminal's addon.
    this.closeTerminalSearch();

    this.activeId = id;
    if (t?.workspaceId) {
      this.workspaceLastActive.set(t.workspaceId, id);
    }
    if (t?.workspaceId) {
      this.tileManager.showWorkspace(t.workspaceId);
    }
    this.tileManager.setActive(id);
    if (t?.workspaceId && t.cwd) {
      // A live cwd (the shell's `cd`) is shown but not saved as the default,
      // and one known to be outside the allowed roots stays out of the field
      // (New terminal would only get a 403 there). While the page starts it
      // opens or restores terminals by itself: nobody chose their folders, so
      // none is saved, neither as the default nor as a recent one.
      const chosen = !this.bootstrapPending;
      if (this.isCwdInAllowedRoots(t.cwd) !== false) {
        this.setDirectoryValue(t.cwd, {
          force: true,
          persist: chosen && !t.cwdIsLive,
        });
      }
      this.updateWorkspaceLabel(t.workspaceId, t.cwd);
      if (chosen) this.rememberWorkspaceById(t.workspaceId, t.cwd);
    }
    if (DEBUG) {
      dbg("activateTerminal", {
        terminalId: id,
        workspaceId: t?.workspaceId || null,
        cols: t?.terminal?.cols,
        rows: t?.terminal?.rows,
      });
    }

    // Highlight tab by workspaceId (works for multi-terminal workspaces)
    const activeWorkspaceId = t?.workspaceId;
    this.tabs.querySelectorAll(".tab").forEach((tab) => {
      const isActive = tab.dataset.workspaceId === activeWorkspaceId;
      tab.classList.toggle("active", isActive);
      tab.setAttribute("aria-selected", isActive ? "true" : "false");
    });
    this.scheduleRevealActiveTab();
    if (this.markAttentionSeen(id)) this.updateTabGroups();

    this.updateConnectionStatus(this.getTerminalConnectionStatus(t));
    this.updateLinkedViewButton();
    this.refreshCommandPalette();
    this.extraKeys?.syncQuickReplies?.();
    void this.syncRightSurfaceForWorkspace();
    return true;
  }

  switchTo(id) {
    if (!this.terminals.has(id)) return;
    this.activateTerminal(id);
    this.focusTerminal(id, {
      syncSize: true,
      scrollToPrompt: platformDetector.hasTouch,
    });
  }

  switchToIndex(index) {
    const tab = this.tabs.querySelector(`[data-index="${index}"]`);
    if (!tab) return;
    const workspaceId = tab.dataset.workspaceId;
    const targetId = this.resolveWorkspaceTerminalId(
      workspaceId,
      tab.dataset.id,
    );
    if (targetId) this.switchTo(targetId);
  }

  switchToNext(direction) {
    const tabs = Array.from(
      this.tabs.querySelectorAll(".tab[data-workspace-id]"),
    );
    if (tabs.length < 2) return;
    const activeWorkspaceId = this.terminals.get(this.activeId)?.workspaceId;
    const currentIndex = Math.max(
      0,
      tabs.findIndex((tab) => tab.dataset.workspaceId === activeWorkspaceId),
    );
    const newIndex = (currentIndex + direction + tabs.length) % tabs.length;
    const targetTab = tabs[newIndex];
    const targetId = this.resolveWorkspaceTerminalId(
      targetTab.dataset.workspaceId,
      targetTab.dataset.id,
    );
    if (targetId) this.switchTo(targetId);
  }

  async closeTerminal(id) {
    const t = this.terminals.get(id);
    if (!t) return;
    const terminalLabel = this.sessionDisplayName(t);
    const closingWorkspaceId = t.workspaceId;
    const wasActive = id === this.activeId;
    // Snapshot what Undo needs before the registry entry goes away. A
    // terminal whose process already ended has nothing to restore.
    const terminalEnded = ["exited", "dead"].includes(t.connectionStatus);
    const undoEntry = terminalEnded
      ? null
      : this.rememberClosedSessionForUndo(id, t);

    if (wasActive) this.closeTerminalSearch();

    // Everything deferred (rAF fits, resize timers, layout syncs) checks this
    // before touching the xterm instance.
    t.disposed = true;
    t.ws?.close();
    t.inputFallbackCleanup?.();
    t.pasteFallbackCleanup?.();
    t.tmuxScrollbackCleanup?.();
    t.touchScroll?.cleanup();
    t.activationCleanup?.();
    t.selectionEdgeCleanup?.();
    t.viewFollow?.cleanup?.();
    if (t.resizeObserver) t.resizeObserver.disconnect();
    if (t.resizeTimer) clearTimeout(t.resizeTimer);
    if (t.dimensionTimer) clearTimeout(t.dimensionTimer);
    if (t.reconnectCountdownTimer) clearInterval(t.reconnectCountdownTimer);
    if (t.fitFrame) cancelAnimationFrame(t.fitFrame);
    t.composeSubmit?.cancel();
    t.resizeObserver = null;
    t.resizeTimer = null;
    t.fitFrame = 0;
    t.onDataDisposable?.dispose?.();
    t.osc7Disposable?.dispose?.();
    // The webgl addon must be disposed BEFORE terminal.dispose() — disposing
    // it after the terminal is gone throws in some xterm versions.
    if (t.webglAddon) {
      try {
        t.webglAddon.dispose();
      } catch (err) {
        if (DEBUG) dbg("webglAddon.dispose error", { id, err });
      }
      t.webglAddon = null;
    }
    this.quiesceXtermForDispose(t.terminal);
    try {
      t.terminal?.dispose?.();
    } catch (err) {
      if (DEBUG) dbg("terminal.dispose error", { id, err });
    }
    this.tileManager.removeTile(id);
    this.terminals.delete(id);
    this.sessionRegistry.remove(id);
    this.syncWorkspaceLauncher();

    const workspaceFallback =
      this.resolveWorkspaceTerminalId(closingWorkspaceId);
    if (workspaceFallback) {
      this.workspaceLastActive.set(closingWorkspaceId, workspaceFallback);
      this.retargetWorkspaceTab(closingWorkspaceId, workspaceFallback);
      this.tileManager.relayout(closingWorkspaceId);
    } else {
      this.workspaceLastActive.delete(closingWorkspaceId);
      this.getWorkspaceTab(closingWorkspaceId)?.remove();
    }
    this.updateTabGroups();

    if (wasActive) {
      const nextId = workspaceFallback || this.terminals.keys().next().value;
      if (nextId) this.switchTo(nextId);
      else {
        this.activeId = null;
        this.tileManager.activeTileId = null;
        this.tileManager.activeWorkspaceId = null;
        this.updateConnectionStatus("disconnected");
      }
    }
    this.updateLinkedViewButton();

    await this.scheduleTerminalClose(id, {
      label: terminalLabel,
      canUndo: Boolean(undoEntry),
    });
  }

  // Asks the server to end a closed terminal's session later, and says what
  // came of it (session-actions.js: closeRequestOutcome, planCloseNotice).
  async scheduleTerminalClose(id, { label, canUndo }) {
    if (window.AccessDenied?.callerAccountOff?.()) return this.explainAccountOff();
    let status = 0;
    let result = null;
    try {
      const response = await fetch(
        `/api/terminals/${encodeURIComponent(id)}/close-later`,
        {
          method: "POST",
          headers: { "x-deckterm-client-id": this.clientInstanceId },
        },
      );
      status = response.status;
      result = await response.json();
    } catch (err) {
      console.warn("Could not schedule terminal close:", err);
    }
    const outcome = window.SessionActions.closeRequestOutcome({
      status,
      result,
    });
    if (outcome === "scheduled") {
      this.showSessionCloseToast(id, label, { outcome, result, canUndo });
      this.queueTelemetryRefresh(0);
      // The closed session is now restorable: list it in the launcher.
      this.syncWorkspaceLauncher({ refresh: true });
      return;
    }
    if (status) {
      console.warn(`Could not schedule terminal close: HTTP ${status}`);
    }
    // Nothing was scheduled: the session is gone, or it runs on. Neither is
    // a close that Undo takes back. One that runs on is not counted among the
    // terminals closed with it either.
    if (outcome === "failed" && this.closeUndoBatch) {
      this.closeUndoBatch.entries = this.closeUndoBatch.entries.filter(
        (entry) => entry.id !== id,
      );
    }
    this.showSessionCloseToast(id, label, { outcome, canUndo: false });
  }

  // xterm 5.3 leaves two deferred callbacks un-cancelled on dispose: the
  // render service's paused-resize idle task (queued when a hidden terminal
  // is resized) and the viewport's refresh animation frame. Either firing
  // after dispose throws "Cannot read properties of undefined (reading
  // 'handleResize' / 'dimensions')". Neutralize both before disposing.
  quiesceXtermForDispose(terminal) {
    const core = terminal?._core;
    if (!core) return;
    try {
      // set() replaces whatever resize is queued with a no-op.
      core._renderService?._pausedResizeTask?.set?.(() => {});
    } catch {}
    const viewport = core.viewport;
    if (!viewport) return;
    try {
      if (viewport._refreshAnimationFrame != null) {
        cancelAnimationFrame(viewport._refreshAnimationFrame);
        viewport._refreshAnimationFrame = null;
      }
      // The viewport also schedules syncScrollArea from timers we cannot
      // reach; make any late call a no-op on this dead instance.
      viewport.syncScrollArea = () => {};
      viewport._innerRefresh = () => {};
    } catch {}
  }

  // Closes that happen together (closing a multi-pane tab closes every pane
  // synchronously) share one Undo batch.
  rememberClosedSessionForUndo(id, t) {
    const now = Date.now();
    const batch = this.closeUndoBatch;
    const entry = {
      id,
      cwd: t.cwd || "",
      savedSession: this.sessionRegistry.get(id) || null,
      backendMode: t.backendMode || null,
      supportsLinkedView: Boolean(t.supportsLinkedView),
      wasActive: id === this.activeId,
    };
    // A close while the previous close toast is still up joins its batch:
    // that toast is replaced, so it must say "N terminals closed" and its
    // Undo must reopen all of them, not only the latest.
    const toastStillShown = Boolean(window.ToastService?.has?.("session-close"));
    if (batch && (now - batch.startedAt < 1000 || toastStillShown)) {
      batch.entries.push(entry);
    } else {
      this.closeUndoBatch = { startedAt: now, entries: [entry] };
    }
    return entry;
  }

  // Undo for the close toast: reattach every session closed in the last
  // batch through the same path the Sessions panel's "Restore" uses
  // (cancel the scheduled termination, then reconnect into the saved
  // workspace slot).
  async undoRecentSessionClose() {
    const batch = this.closeUndoBatch;
    this.closeUndoBatch = null;
    window.ToastService?.dismiss?.("session-close");
    if (!batch?.entries?.length) return;
    if (window.AccessDenied?.callerAccountOff?.()) {
      this.explainAccountOff();
      return;
    }
    let focusId = null;
    for (const entry of batch.entries) {
      if (this.terminals.has(entry.id)) continue;
      await this.cancelScheduledTerminalClose(entry.id);
      await this.reconnectToTerminal(entry.id, entry.cwd, entry.savedSession, {
        backendMode: entry.backendMode,
        supportsLinkedView: entry.supportsLinkedView,
      });
      if (entry.wasActive || !focusId) focusId = entry.id;
    }
    if (focusId && this.terminals.has(focusId)) this.switchTo(focusId);
    this.updateSessionsAvailableBadge();
    this.queueTelemetryRefresh(0);
  }

  // The close toast keeps id="session-close-toast" (e2e) and offers Undo
  // (reattach the batch just closed) plus a shortcut into Sessions. A terminal
  // that runs on has a toast of its own: the toast of a terminal closed in the
  // same moment must not replace it.
  showSessionCloseToast(
    id,
    label,
    { outcome, result = null, canUndo = false } = {},
  ) {
    const batchSize = this.closeUndoBatch?.entries?.length || 0;
    const plural = batchSize > 1;
    const notice = window.SessionActions.planCloseNotice({
      outcome,
      label,
      batchSize,
      terminationScheduledAt: result?.terminationScheduledAt,
      preservedByOtherClient: Boolean(result?.preservedByOtherClient),
    });
    const actions = [];
    if (canUndo && batchSize > 0) {
      actions.push({
        label: "Undo",
        primary: true,
        ariaLabel: plural ? `Reopen ${batchSize} terminals` : `Reopen ${label}`,
        run: () => this.undoRecentSessionClose(),
      });
    }
    actions.push({ label: "Sessions", run: () => this.openSessionsPanel() });
    this.notify({
      ...(outcome === "failed"
        ? { key: `session-close-failed:${id}` }
        : { key: "session-close", id: "session-close-toast" }),
      className: "session-close-toast",
      ...notice,
      actions,
      timeoutMs: 15000,
    });
  }

  sendResize(id, colsOverride = null, rowsOverride = null, options = {}) {
    const t = this.terminals.get(id);
    if (!t?.ws) return;
    const { force = false } = options;
    const cols = colsOverride ?? t.terminal.cols;
    const rows = rowsOverride ?? t.terminal.rows;
    if (!force && t.lastSentCols === cols && t.lastSentRows === rows) {
      return;
    }
    t.lastSentCols = cols;
    t.lastSentRows = rows;
    t.ws.send(JSON.stringify({ type: "resize", cols, rows }));
  }

  updateConnectionStatus(status) {
    if (!this.connectionStatus) return;
    const indicator = window.ToolbarLayout?.getToolbarStatusIndicator?.({
      status,
      terminalCount: this.terminals.size,
    });
    const state = indicator?.state || this.normalizeConnectionStatus(status);
    const label = indicator?.label || this.getConnectionStatusLabel(state);
    // Connected is a muted dot; a lost connection is the Offline state shape
    // (look slice 10, design 3.4 item 8). The dot's glyph stays as text.
    const offline = ["connecting", "reconnecting", "disconnected"].includes(
      state,
    );
    this.connectionStatus.className =
      "status-dot " + state + (offline ? " state-shape state-offline" : "");
    this.connectionStatus.title = label;
    this.connectionStatus.setAttribute("aria-label", label);
  }

  changeFontSize(delta) {
    const next = this.fontSize + delta;
    // Persist + clamp through the runtime (coerceValue clamps to the schema
    // min/max); the terminal.fontSize side effect (applyFontSize) does the work.
    if (this.settingsRuntime) {
      this.settingsRuntime.apply("terminal.fontSize", next);
    } else {
      this.applyFontSize(next);
      this.settingsStore?.set("terminal.fontSize", this.fontSize);
    }
  }

  // Side effect for terminal.fontSize. `value` is already coerced/clamped by the
  // runtime; clamp defensively too (Codex #4 — clamp host-affecting numbers at
  // the application site) before applying it to every terminal.
  applyFontSize(value) {
    const n = Number(value);
    this.fontSize = Number.isFinite(n) ? Math.max(8, Math.min(32, n)) : 14;
    for (const [, t] of this.terminals) {
      t.terminal.options.fontSize = this.fontSize;
      t.preferredCols = 0;
      this.fitTerminalState(t);
    }
    if (this.activeId) this.syncTerminalSize(this.activeId);
    this.syncFontSizeStepper();
  }

  // Layout pass for touch devices. Sizes the app shell from the visual
  // viewport (so the on-screen keyboard really shrinks the terminal instead
  // of covering it), flags keyboard-open / phone-landscape for the compact
  // chrome CSS, then re-fits the active terminal. Pure decisions live in
  // mobile-layout.js (window.MobileLayout).
  //
  // fromViewportEvent: viewport/focus listeners pass true and the re-fit is
  // skipped when nothing changed (visualViewport scroll fires often while
  // panning). Direct callers (extra-keys toggles, action-bar changes) omit
  // it: their chrome change needs the re-fit even at the same viewport size.
  //
  // On touch layouts a viewport pass never moves focus (focus follows taps
  // only: pulling it back re-opened the keyboard the user just dismissed)
  // and scrolls to the prompt only when the keyboard has just opened.
  handleViewportResize({ fromViewportEvent = false } = {}) {
    const helpers = window.MobileLayout;
    if (!helpers) return;

    const viewport = window.visualViewport;
    const touch = this.isTouchLayout();
    const orientation = helpers.getOrientation({
      screenOrientationType: window.screen?.orientation?.type,
      screenWidth: window.screen?.width,
      screenHeight: window.screen?.height,
      innerWidth: window.innerWidth,
      innerHeight: window.innerHeight,
    });
    const inputFocused = this.isEditableElementFocused();
    const layout = helpers.computeViewportLayout({
      touch,
      orientation,
      innerHeight: window.innerHeight,
      visualHeight: viewport?.height,
      visualOffsetTop: viewport?.offsetTop,
      visualScale: viewport?.scale,
      inputFocused,
      baselines: this.viewportBaselines,
    });
    this.viewportBaselines = layout.baselines;

    const root = document.documentElement;
    const body = document.body;
    if (layout.appHeight !== null) {
      root.style.setProperty("--app-vvh", `${layout.appHeight}px`);
      root.style.setProperty("--app-vv-top", `${layout.appTop}px`);
    } else {
      root.style.removeProperty("--app-vvh");
      root.style.removeProperty("--app-vv-top");
    }
    body.classList.toggle("vv-sized", layout.appHeight !== null);
    body.classList.toggle("virtual-keyboard-open", layout.keyboardOpen);
    body.classList.toggle("phone-landscape", layout.phoneLandscape);
    this.extraKeys?.syncQuickReplies?.({ relayout: false });
    this.syncBottomChromeInset();

    const sample = {
      appHeight: layout.appHeight,
      appTop: layout.appTop,
      keyboardOpen: layout.keyboardOpen,
      phoneLandscape: layout.phoneLandscape,
      chipsHidden: Boolean(this.extraKeys?.quickRepliesEl?.hidden),
      inputFocused,
    };
    const decision = helpers.getViewportPassDecision(
      this.viewportLayoutSample || null,
      sample,
      { direct: !fromViewportEvent },
    );
    this.viewportLayoutSample = sample;
    const changed = decision.refitKey !== this.viewportLayoutKey;
    this.viewportLayoutKey = decision.refitKey;
    if (touch) {
      // The keyboard (or the key row) changing the grid is not news to the
      // user: keep the COLSxROWS badge hidden while it settles.
      if (decision.keyboardResize) {
        this.dimensionOverlaySuppressedUntil = performance.now() + 1000;
      }
      if (decision.keyboardOpened) this.viewportScrollToPromptPending = true;
      if (!layout.keyboardOpen) this.viewportScrollToPromptPending = false;
    }
    if (fromViewportEvent && !changed) return;

    // Mobile tiles use pixel geometry from the container rect; refresh it so
    // the tile follows the new shell height (window "resize" alone does not
    // fire for an iOS keyboard). The tile ResizeObserver then re-fits xterm.
    if (this.tileManager?.isMobile) {
      this.tileManager.normalizeWorkspaceTiles(
        this.tileManager.activeWorkspaceId,
      );
    }
    this.extraKeys?.updateRowOverflowFades?.();

    const activeId = this.activeId;
    if (!this.terminals.get(activeId)) return;
    if (this.viewportFocusTimer) clearTimeout(this.viewportFocusTimer);
    this.viewportFocusTimer = setTimeout(
      () => {
        this.viewportFocusTimer = null;
        const active = this.terminals.get(activeId);
        if (!active || activeId !== this.activeId) return;
        if (this.isTouchLayout()) {
          // Re-fit only. Focus stays where the user put it, and the view
          // moves to the prompt only because the keyboard just opened.
          const scrollToPrompt = Boolean(this.viewportScrollToPromptPending);
          this.viewportScrollToPromptPending = false;
          this.fitTerminalState(active);
          this.syncTerminalSize(activeId);
          if (scrollToPrompt) this.scrollActiveTerminalToPrompt();
          this.disableMobileKeyboardFeatures(active.element);
          return;
        }
        const scrollToPrompt = layout.keyboardOpen || platformDetector.hasTouch;
        if (
          this.isEditableElementFocused() &&
          !this.isTerminalInputFocused()
        ) {
          // Another input (sheet form, palette) owns focus: re-fit only,
          // never pull focus back into the terminal.
          this.fitTerminalState(active);
          this.syncTerminalSize(activeId);
          if (scrollToPrompt) this.scrollActiveTerminalToPrompt();
          return;
        }
        this.focusTerminal(activeId, { syncSize: true, scrollToPrompt });
        this.disableMobileKeyboardFeatures(active.element);
      },
      layout.keyboardOpen ? 50 : 0,
    );
  }

  // The terminal's hidden textarea counts: on a phone it is what holds the
  // keyboard open.
  isEditableElementFocused() {
    const el = document.activeElement;
    if (!el || el === document.body) return false;
    return isTextEntryElement(el);
  }

  isTerminalInputFocused() {
    const el = document.activeElement;
    return Boolean(el?.classList?.contains("xterm-helper-textarea"));
  }

  scrollActiveTerminalToPrompt() {
    const active = this.terminals.get(this.activeId);
    try {
      active?.terminal?.scrollToBottom?.();
    } catch {
      /* best-effort */
    }
  }

  copySelection() {
    const active = this.terminals.get(this.activeId);
    if (!active) return;
    const selection = active.terminal.getSelection();
    if (selection)
      navigator.clipboard.writeText(selection).catch(console.error);
  }

  // --- Compose sheet (web/compose-sheet.js) ---------------------------------
  // A real text box for writing a message to the active terminal (phones
  // first; desktop through the palette). It targets the terminal that was
  // active when it opened.
  openComposeSheet() {
    const helpers = window.ComposeSheet;
    const targetId = this.activeId;
    const target = this.terminals.get(targetId);
    if (!helpers?.ComposeSheet || !target) {
      if (!target) {
        this.notify({
          key: "compose",
          kind: "warning",
          title: "No terminal to write to",
          body: "Open a terminal first.",
        });
      }
      return;
    }
    this.closeToolsSheet?.();
    if (!this.composeSheet) {
      // Recent messages live for this tab only (they can hold secrets);
      // the old persistent localStorage copy is deleted.
      let storage = null;
      let legacyStorage = null;
      try {
        storage = window.sessionStorage;
      } catch {
        storage = null;
      }
      try {
        legacyStorage = window.localStorage;
      } catch {
        legacyStorage = null;
      }
      this.composeSheet = new helpers.ComposeSheet({
        document,
        storage,
        legacyStorage,
        // A page whose browser is signed in as somebody else now shows none.
        historyOwner: () =>
          this.settingsStore?.ownerChanged ? null : this.settingsStore?.owner,
        intro: window.FeatureGuide?.PANEL_INTROS?.compose || "",
        // Photos upload like a desktop image paste (web/image-upload.js);
        // one that fails is announced through the toast service.
        imageUpload: window.ImageUpload || null,
        // Only the sheet shrinks: a pasted screenshot stays as it is.
        prepareImage: window.ImageShrink
          ? (file) => window.ImageShrink.prepareImageForUpload(file)
          : null,
        notify: (notice) => this.notify(notice),
        onSend: (plan) => this.sendComposedText(this.composeTargetId, plan),
        onClose: ({ restoreFocus }) => {
          // On a phone the sheet slides away, inert from now on (look
          // slice 15). Focus already left it (ComposeSheet.close blurs).
          const root = this.composeSheet?.root;
          window.SheetMotion?.sheetLeave(root, {
            panel: root?.querySelector(".compose-sheet-panel"),
            wasOpen: true,
          });
          // On touch, refocusing xterm would pop the keyboard back up.
          if (restoreFocus && !this.isTouchLayout() && this.activeId) {
            this.focusTerminal(this.activeId);
          }
        },
      });
    }
    this.composeTargetId = targetId;
    const composeWasHidden = !this.composeSheet.isOpen;
    this.composeSheet.open({
      targetLabel: this.sessionDisplayName(target),
    });
    window.SheetMotion?.sheetEnter(this.composeSheet.root, {
      wasHidden: composeWasHidden,
    });
  }

  // --- Select text (web/select-text-sheet.js) -------------------------------
  // A still snapshot of the active terminal's text in a sheet, where a phone's
  // own selection handles and Copy menu work (the terminal is drawn on a
  // canvas they cannot reach). From the tools sheet, the palette, or a long
  // press on the terminal on touch layouts.
  openSelectTextSheet({ terminalId = null } = {}) {
    const helpers = window.SelectTextSheet;
    const snapshots = window.TerminalTextSnapshot;
    // The long-pressed terminal, else the active one.
    const targetId =
      terminalId && this.terminals.has(terminalId) ? terminalId : this.activeId;
    const target = this.terminals.get(targetId);
    if (!helpers?.SelectTextSheet || !snapshots || !target?.terminal) {
      if (!target) {
        this.notify({
          key: "select-text",
          kind: "warning",
          title: "No terminal to select from",
          body: "Open a terminal first.",
        });
      }
      return;
    }
    // Close the tools sheet first, so the focus it gives back is the one
    // this sheet returns to.
    this.closeToolsSheet?.();
    if (!this.selectTextSheet) {
      this.selectTextSheet = new helpers.SelectTextSheet({
        document,
        // The terminal of the moment the sheet opened (selectTextTargetId),
        // even if another one becomes active underneath.
        takeSnapshot: (includeEarlier) => {
          const t = this.terminals.get(this.selectTextTargetId);
          return snapshots.captureTerminalText(t?.terminal, {
            earlierRows: includeEarlier ? helpers.SELECT_TEXT_EARLIER_ROWS : 0,
          });
        },
        writeClipboard: async (text) => {
          await navigator.clipboard.writeText(text);
          // Copies made here join the Clipboard panel's list like any other.
          this.clipboardManager?.addToHistory?.(text);
        },
        notify: (notice) => this.notify(notice),
        onClose: ({ restoreFocus, previousFocus }) => {
          const root = this.selectTextSheet?.root;
          window.SheetMotion?.sheetLeave(root, {
            panel: root?.querySelector(".select-text-sheet-panel"),
            wasOpen: true,
          });
          if (!restoreFocus) return;
          // On touch, focusing xterm's input would pop the keyboard up.
          const isTerminalInput = Boolean(
            previousFocus?.classList?.contains("xterm-helper-textarea"),
          );
          if (
            previousFocus?.isConnected &&
            !previousFocus.closest?.("[inert], .hidden") &&
            !(isTerminalInput && this.isTouchLayout())
          ) {
            previousFocus.focus({ preventScroll: true });
          } else if (!this.isTouchLayout() && this.activeId) {
            this.focusTerminal(this.activeId);
          }
        },
      });
    }
    this.selectTextTargetId = targetId;
    const wasHidden = !this.selectTextSheet.isOpen;
    this.selectTextSheet.open({
      targetLabel: this.sessionDisplayName(target),
      // Under tmux the page's xterm holds only the screen (measured: buffer
      // length = rows), so "Include earlier output" could never add a row;
      // the sheet says to scroll back first instead.
      earlierAvailable: target.backendMode !== "tmux",
    });
    window.SheetMotion?.sheetEnter(this.selectTextSheet.root, { wasHidden });
  }

  // A sheet already covers the terminal: a long press must not open another.
  isAnySheetOpen() {
    return Boolean(
      document.querySelector(
        ".tools-sheet:not(.hidden), .compose-sheet:not(.hidden), .settings-sheet:not(.hidden)",
      ),
    );
  }

  // Paste through xterm (bracketed-paste markers when the program asked for
  // them), then — for Send — a separate deferred Enter once that input has
  // settled (see scheduleDeferredSubmit). Only a connected terminal accepts
  // the text (deliverComposePlan); otherwise it stays in the sheet.
  sendComposedText(id, plan) {
    const helpers = window.ComposeSheet;
    const t = this.terminals.get(id);
    if (!plan || !t || t.disposed || !t.ws || !helpers) {
      this.notify({
        key: "compose",
        kind: "error",
        title: "Message not sent",
        body: "That terminal is no longer open.",
      });
      return false;
    }
    const result = helpers.deliverComposePlan({
      plan,
      isReady: () => t.ws.isReadyForInput?.(),
      paste: (text) =>
        this.clipboardManager.executePaste(
          text,
          t.ws,
          t.terminal,
          t.inputState,
        ),
      scheduleSubmit: () => this.scheduleComposeSubmit(id, t, plan),
    });
    if (!result.accepted) {
      this.notify({
        key: `compose-kept:${id}`,
        kind: "warning",
        title: "Not connected — message kept",
        body: "Your message is still in the compose box. Send it again once the terminal reconnects.",
      });
      return false;
    }
    return true;
  }

  scheduleComposeSubmit(id, t, plan) {
    const helpers = window.ComposeSheet;
    t.composeSubmit?.cancel();
    t.composeSubmit = helpers.scheduleDeferredSubmit({
      // The paste went straight out (deliverComposePlan only accepts ready
      // input).
      readyAtStart: true,
      delayMs: plan.submitDelayMs,
      isReady: () =>
        this.terminals.get(id) === t &&
        !t.disposed &&
        Boolean(t.ws?.isReadyForInput?.()),
      send: () => {
        t.composeSubmit = null;
        t.ws.sendInput("\r");
      },
      onGiveUp: () => {
        t.composeSubmit = null;
        if (this.terminals.get(id) !== t || t.disposed) return;
        this.notify({
          key: `compose-submit:${id}`,
          kind: "warning",
          title: "Message inserted but not submitted",
          body: "The terminal was not connected. Press Enter once it is.",
        });
      },
    });
  }

  async pasteClipboard() {
    const active = this.terminals.get(this.activeId);
    if (!active?.ws) return;
    try {
      await this.clipboardManager.handlePaste(
        active.ws,
        null,
        active.terminal,
        active.inputState,
      );
    } catch (err) {
      console.error("Paste failed:", err);
    }
  }

  toggleFullscreen() {
    document.body.classList.toggle("fullscreen");
    const exitBtn = document.getElementById("fullscreen-exit");
    if (exitBtn)
      exitBtn.classList.toggle(
        "hidden",
        !document.body.classList.contains("fullscreen"),
      );
    // The Agents panel is not eligible in fullscreen: hide it on enter and
    // bring the saved choice back on exit (refits the visible terminals when
    // the panel's width comes or goes).
    this.syncAgentsPanelVisibility?.();
    const active = this.terminals.get(this.activeId);
    if (active)
      setTimeout(() => {
        // On a phone a tile's size is set in pixels from the container, so
        // it keeps its old size when fullscreen grows or shrinks the
        // container. Size the tiles again first, as a terminal switch does;
        // the fit below then measures the new size and tells the server.
        this.tileManager?.normalizeWorkspaceTiles(
          this.tileManager.activeWorkspaceId,
        );
        this.fitTerminalState(active);
        this.syncTerminalSize(this.activeId);
      }, 100);
  }

  async openDirPicker() {
    document.getElementById("dir-modal")?.classList.remove("hidden");
    await this.loadDir(this.getCurrentDirectoryValue() || "/");
  }

  closeDirPicker() {
    document.getElementById("dir-modal")?.classList.add("hidden");
  }

  async loadDir(path) {
    let status = 0;
    try {
      const res = await fetch(`/api/browse?path=${encodeURIComponent(path)}`);
      status = res.status;
      const data = await res.json();
      if (data.error) {
        this.showRefusalNotice({
          key: "dir-picker",
          title: "Couldn't open that folder",
          status,
          payload: data,
        });
        return;
      }

      this.currentDirPath = data.path;
      this.selectedDir = data.path;
      this.renderDirBreadcrumb(data.path);
      this.renderDirList(data);
    } catch (err) {
      console.error("Failed to load directory:", err);
      this.showRefusalNotice({
        key: "dir-picker",
        title: "Couldn't open that folder",
        status,
        message: "The server's answer could not be read.",
      });
    }
  }

  renderDirBreadcrumb(path) {
    const breadcrumb = document.getElementById("dir-breadcrumb");
    if (breadcrumb) {
      // DOM nodes, not markup: a folder name is file-system data.
      breadcrumb.replaceChildren(
        ...window.DirPicker.buildDirBreadcrumbNodes(document, path),
      );
      breadcrumb
        .querySelectorAll("a")
        .forEach((a) =>
          a.addEventListener("click", () => this.loadDir(a.dataset.path)),
        );
    }
  }

  renderDirList(data) {
    const list = document.getElementById("dir-list");
    if (!list) return;
    list.innerHTML = "";

    if (data.path !== "/") {
      const parent = data.path.split("/").slice(0, -1).join("/") || "/";
      const parentEl = window.DirPicker.createDirItem(document, "..");
      parentEl.addEventListener("click", () => this.loadDir(parent));
      parentEl.addEventListener("dblclick", () => this.loadDir(parent));
      list.appendChild(parentEl);
    }

    for (const dir of data.dirs) {
      const el = window.DirPicker.createDirItem(document, dir);
      el.addEventListener("click", () => {
        list
          .querySelectorAll(".dir-item")
          .forEach((i) => i.classList.remove("selected"));
        el.classList.add("selected");
        this.selectedDir = data.path + "/" + dir;
      });
      el.addEventListener("dblclick", () =>
        this.loadDir(data.path + "/" + dir),
      );
      list.appendChild(el);
    }
  }

  selectDir() {
    const dir = this.selectedDir || this.currentDirPath;
    if (dir) {
      this.setDirectoryValue(dir, { force: true });
      void this.commitWorkingDirectory(dir);
    }
    this.closeDirPicker();
  }
}

// =============================================================================
// INITIALIZATION
// =============================================================================

function initLucideIcons() {
  if (typeof lucide !== "undefined") {
    lucide.createIcons();
    return true;
  }
  return false;
}

document.addEventListener("DOMContentLoaded", () => {
  syncInteractionModeClasses();
  platformDetector.onChange(() => syncInteractionModeClasses());

  document
    .getElementById("debug-panel-close")
    ?.addEventListener("click", () => {
      document.getElementById("debug-panel")?.classList.remove("visible");
    });

  if (!initLucideIcons()) {
    let retries = 0;
    const tryInit = () => {
      if (initLucideIcons()) return;
      retries++;
      if (retries < 5) {
        setTimeout(tryInit, 100 * Math.pow(2, retries));
      } else {
        // Fallback icons
        const fallbacks = {
          plus: "+",
          menu: "≡",
          folder: "📁",
          "folder-open": "📂",
          "copy-plus": "⧉+",
          "more-horizontal": "⋯",
          "chevron-up": "↑",
          "chevron-down": "↓",
          "chevron-left": "←",
          "chevron-right": "→",
          x: "×",
          copy: "📋",
          "clipboard-paste": "📥",
          "sliders-horizontal": "⚙",
          "zoom-in": "+",
          "zoom-out": "-",
          "maximize-2": "⛶",
          "minimize-2": "⛶",
          upload: "↑",
          "folder-plus": "📁+",
          "refresh-cw": "↻",
        };
        document.querySelectorAll("[data-lucide]").forEach((el) => {
          const icon = el.getAttribute("data-lucide");
          if (fallbacks[icon]) {
            el.textContent = fallbacks[icon];
            el.style.fontSize = "16px";
          }
        });
      }
    };
    setTimeout(tryInit, 100);
  }

  window.terminalManager = new TerminalManager();
  window.statsManager = new StatsManager();
  window.hostMonitorStrip = startHostMonitorStrip(window.terminalManager);
  window.gitManager = new GitManager();
});
