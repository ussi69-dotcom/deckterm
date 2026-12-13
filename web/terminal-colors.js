// Ten hash slots, so a working folder keeps the colour it has always had.
// Amber means only "needs you": the two slots that held amber and orange now
// hold a fixed substitute far from amber (violet and light blue), so only the
// folders that hashed to those two slots change colour, once. Eight distinct
// colours remain.
const PALETTE = [
  "#58a6ff",
  "#3fb950",
  "#a371f7", // was amber
  "#bc8cff",
  "#f778ba",
  "#79c0ff",
  "#7ee787",
  "#79c0ff", // was orange
  "#ff7b72",
  "#a371f7",
];

const SIGNAL_PRIORITIES = {
  agent: 1,
  running: 2,
  ports: 3,
  worktree: 4,
};

function hashCwdToColor(cwd) {
  const input = cwd || "terminal";
  let hash = 2166136261;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 16777619);
  }
  const index = (hash >>> 0) % PALETTE.length;
  return PALETTE[index];
}

function blendWorkspaceColors(colors, maxColors = 3) {
  const unique = [];
  const seen = new Set();
  for (const color of colors) {
    if (!color || seen.has(color)) continue;
    seen.add(color);
    unique.push(color);
    if (unique.length >= maxColors) break;
  }
  return unique.length > 0 ? unique : [PALETTE[0]];
}

function hexToRgba(hex, alpha = 1) {
  const raw = hex.replace("#", "");
  if (raw.length !== 6) return `rgba(88, 166, 255, ${alpha})`;
  const r = parseInt(raw.slice(0, 2), 16);
  const g = parseInt(raw.slice(2, 4), 16);
  const b = parseInt(raw.slice(4, 6), 16);
  return `rgba(${r}, ${g}, ${b}, ${alpha})`;
}

function normalizePorts(ports) {
  if (!Array.isArray(ports)) return [];
  return [
    ...new Set(
      ports
        .map((port) => Number(port))
        .filter((port) => Number.isInteger(port) && port > 0),
    ),
  ].sort((left, right) => left - right);
}

function formatAgentLabel(agentName, agentState) {
  if (!agentName || !agentState) return null;
  const normalizedAgent =
    String(agentName).trim().toLowerCase() === "claude"
      ? "Claude"
      : String(agentName).trim().toLowerCase() === "codex"
        ? "Codex"
        : null;

  if (!normalizedAgent) return null;
  return normalizedAgent;
}

function getWorkspaceSignalDescriptors({
  running = false,
  busy = false,
  agentName = null,
  agentState = null,
  agentStatus = null,
  ports = [],
  isWorktree = false,
} = {}) {
  const isRunning = Boolean(running || busy);
  const descriptors = [];
  const agentLabel = formatAgentLabel(agentName, agentState);
  if (agentLabel) {
    const activity = agentActivity({ agentStatus, agentState });
    descriptors.push({
      key:
        activity === "responding" || activity === "working"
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
}

function formatRecentToolsTooltip(recentTools, { limit = 5 } = {}) {
  if (!Array.isArray(recentTools) || recentTools.length === 0) return "";
  const valid = recentTools.filter(
    (entry) => entry && typeof entry.name === "string" && entry.name,
  );
  if (valid.length === 0) return "";
  const recent = valid.slice(-limit);
  return recent
    .map((entry) => {
      const summary = typeof entry.summary === "string" ? entry.summary : "";
      return summary ? `${entry.name} · ${summary}` : entry.name;
    })
    .join("\n");
}

function getPrimaryWorkspaceSignal({
  running = false,
  busy = false,
  agentName = null,
  agentState = null,
  agentStatus = null,
  ports = [],
  isWorktree = false,
  cwd,
} = {}) {
  return {
    color: hashCwdToColor(cwd),
    primarySignal:
      getWorkspaceSignalDescriptors({
        running,
        busy,
        agentName,
        agentState,
        agentStatus,
        ports,
        isWorktree,
      })[0] || null,
  };
}

// Whether an agent is doing work right now (drives the pulsing badge dot).
// The server's screen-rule status (working / blocked / idle) wins: it reads
// the agent's own screen. agentState (thinking / responding) only says that
// output is flowing, so it is the fallback when no screen status exists yet.
// What the agent is doing, with one answer for every surface. The server's
// screen status (blocked / working / idle) wins. agentState only says whether
// output is flowing, so it decides only while no screen status exists yet.
function agentActivity({ agentStatus = null, agentState = null } = {}) {
  const status = String(agentStatus || "").trim().toLowerCase();
  if (status === "blocked" || status === "working" || status === "idle") {
    return status;
  }
  const state = String(agentState || "").trim().toLowerCase();
  return state === "thinking" || state === "responding" ? state : null;
}

const AGENT_ACTIVITY_WORDS = {
  blocked: "needs you",
  working: "working",
  idle: "idle",
  thinking: "thinking",
  responding: "responding",
};

/** The word to show for agentActivity, or "" when the agent has none. */
function agentActivityWord(signals) {
  return AGENT_ACTIVITY_WORDS[agentActivity(signals)] || "";
}

// The one state a session shows on every surface (look slice 8, design
// section 3.1 of docs/plans/2026-12-12-session-signals-look-design.md):
// "offline", "needs-you", "error", "done", "working" or "idle", or null for a
// plain shell with nothing to report (a running build is not a state).
// signals:
//   connection   "connected", "connecting", "reconnecting" or "disconnected";
//                left out = not known, which is not Offline
//   agentName, agentStatus (the server's screen status), agentState,
//   running      as the session catalog has them
//   attention    the kind of the session's UNSEEN attention, or null
// Offline wins whatever the agent says. Then it reads like the Agents tiers
// (web/agent-overview.js statusTier, kept in step by a unit test): a screen
// status wins over a notification the agent has moved on from, so Needs you,
// Error, Done, Working, Idle in that order otherwise.
function sessionState({
  connection = null,
  agentName = null,
  agentStatus = null,
  agentState = null,
  running = false,
  attention = null,
} = {}) {
  const link = String(connection || "").trim().toLowerCase();
  if (link && link !== "connected") return "offline";
  const hasAgent =
    typeof agentName === "string" && agentName.trim().length > 0;
  const status = String(agentStatus || "").trim().toLowerCase();
  if (hasAgent && (status === "blocked" || status === "working" || status === "idle")) {
    if (status === "blocked") return "needs-you";
    if (status === "working") return "working";
    if (attention === "error") return "error";
    return attention === "done" || attention === "needs-input" ? "done" : "idle";
  }
  if (attention === "needs-input") return "needs-you";
  if (attention === "error") return "error";
  if (attention === "done") return "done";
  if (!hasAgent) return null;
  const state = String(agentState || "").trim().toLowerCase();
  if (running === true || state === "thinking" || state === "responding") {
    return "working";
  }
  return "idle";
}

// The connection of a workspace tab, from the connection statuses of its
// panes: "disconnected" when any pane is disconnected, "reconnecting" when any
// pane is (re)connecting, "connected" when every pane is connected, and null
// when no pane is known (which is not Offline). A status this list does not
// know counts as disconnected, as normalizeConnectionStatus in web/app.js does.
function workspaceConnection(statuses = []) {
  const list = (Array.isArray(statuses) ? statuses : []).map((status) =>
    String(status || "").trim().toLowerCase(),
  );
  if (list.length === 0) return null;
  const known = ["connected", "connecting", "reconnecting"];
  if (list.some((status) => !known.includes(status))) return "disconnected";
  if (list.some((status) => status !== "connected")) return "reconnecting";
  return "connected";
}

// The one state a workspace tab shows (look slice 10): the session state of
// sessionState() above, and an Error after a command in the tab exited with a
// non-zero code (exitStatus "error", which web/app.js sets only while nothing
// in the tab runs). That Error ranks where Error ranks in design 3.1: below
// Offline and Needs you, above Done, Working and Idle. A plain shell with
// nothing to report (also a running build) has no state: null.
function tabState({ exitStatus = "", ...signals } = {}) {
  const state = sessionState(signals);
  if (state === "offline" || state === "needs-you" || state === "error") {
    return state;
  }
  return exitStatus === "error" ? "error" : state;
}

function isAgentWorking(signals) {
  const activity = agentActivity(signals);
  return (
    activity === "working" ||
    activity === "thinking" ||
    activity === "responding"
  );
}

if (typeof window !== "undefined") {
  window.TerminalColors = {
    hashCwdToColor,
    blendWorkspaceColors,
    hexToRgba,
    getWorkspaceSignalDescriptors,
    getPrimaryWorkspaceSignal,
    formatRecentToolsTooltip,
    isAgentWorking,
    agentActivity,
    agentActivityWord,
    sessionState,
    workspaceConnection,
    tabState,
  };
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = {
    hashCwdToColor,
    blendWorkspaceColors,
    hexToRgba,
    getWorkspaceSignalDescriptors,
    getPrimaryWorkspaceSignal,
    formatRecentToolsTooltip,
    isAgentWorking,
    agentActivity,
    agentActivityWord,
    sessionState,
    workspaceConnection,
    tabState,
  };
}

if (typeof exports !== "undefined") {
  exports.hashCwdToColor = hashCwdToColor;
  exports.blendWorkspaceColors = blendWorkspaceColors;
  exports.hexToRgba = hexToRgba;
  exports.getWorkspaceSignalDescriptors = getWorkspaceSignalDescriptors;
  exports.getPrimaryWorkspaceSignal = getPrimaryWorkspaceSignal;
  exports.formatRecentToolsTooltip = formatRecentToolsTooltip;
  exports.isAgentWorking = isAgentWorking;
  exports.agentActivity = agentActivity;
  exports.agentActivityWord = agentActivityWord;
  exports.sessionState = sessionState;
  exports.workspaceConnection = workspaceConnection;
  exports.tabState = tabState;
}
