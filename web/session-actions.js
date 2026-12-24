// Decides what clicking a Session Manager (drawer) row should do, given the
// server catalog entry and whether this browser already holds the tab open.
//
// The drawer lists the server-side session catalog (GET /api/terminals). A row
// can be in three states:
//   - focus:     we already have the tab locally → just switch to it.
//   - attach:    live on the server (tmux running) but not open here → open a
//                tab and reconnect (the real attach path, reconnectToTerminal).
//   - open-here: ended/inactive → nothing to attach to, open a fresh terminal
//                in the session's cwd instead.
//   - resume:    ended, and the server says its agent was alive when the
//                session died (`resume: { agent, mode, cwd }`, slice S3) →
//                one tap reopens the agent conversation in a new terminal.
//                Wins over focus: a crashed session's open tab is dead.
//                Label "Resume", or "Resume (pick)" when the agent's own
//                picker opens (no exact conversation id). Never automatic.
//
// statusClass reflects the *server* liveness for the badge (green ● active /
// grey ○ ended), independent of the action — a locally-open tab whose server
// session has ended still shows the ended badge but stays focusable.
//
// Reconnectability uses the same predicate as bootstrap auto-reconnect
// (checkExistingTerminals): sessionStatus !== "ended" && status !== "inactive".
function isSessionLive(session) {
  const sessionStatus = session && session.sessionStatus;
  const status = session && session.status;
  return sessionStatus !== "ended" && status !== "inactive";
}

const RESUME_AGENTS = new Set(["claude", "codex"]);
const RESUME_MODES = new Set(["exact", "last", "pick"]);

// The server's resume summary for an ended row, or null when absent or not
// one of the known shapes.
function resumeInfo(session) {
  const resume = session && session.resume;
  if (!resume || typeof resume !== "object") return null;
  if (!RESUME_AGENTS.has(resume.agent) || !RESUME_MODES.has(resume.mode)) {
    return null;
  }
  return resume;
}

function planSessionRowAction(session, options) {
  const isLocallyOpen = Boolean(options && options.isLocallyOpen);
  const live = isSessionLive(session);
  const statusClass = live ? "active" : "ended";

  // An ended row the server can resume wins even over a locally open tab:
  // after a tmux crash that tab is dead, and Resume is the useful tap.
  const resume = live ? null : resumeInfo(session);
  if (isLocallyOpen && !resume) {
    return { kind: "focus", label: "Focus", statusClass };
  }
  if (live) {
    return {
      kind: "attach",
      label: session?.terminationScheduledAt ? "Restore" : "Attach",
      statusClass,
    };
  }
  if (resume) {
    return {
      kind: "resume",
      label: resume.mode === "pick" ? "Resume (pick)" : "Resume",
      statusClass,
      agent: resume.agent,
      mode: resume.mode,
    };
  }
  return { kind: "open-here", label: "Open here", statusClass };
}

// --- Sessions sheet rows ------------------------------------------------------
// Every value below can come from terminal output (a folder, a session or
// operator name, an agent name, notification text), so it is escaped here and
// nowhere else. The callers in app.js pass raw values.

// Shared escaper (browser global, or CommonJS under bun); when neither is
// there, the inline copy escapes anyway: a value never passes through as is.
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

// One row of the Sessions sheet for a DeckTerm terminal. view fields (all raw):
//   id, actionKind, actionLabel, statusClass ("active" | "ended"),
//   attentionKind, attentionLabel, attentionText, tier (number or null),
//   tierIcon (null or { tier, icon, label, tooltip, kind }), rowTitle, title,
//   cwd (kind "error": the icon wears the red "Error" chip colours),
//   agentChip (null, { kind: "agent", name, state },
//              { kind: "resume", agent } or { kind: "running" }),
//   meta (array of words joined with " · "), terminationAt (ms or 0),
//   endFailed (true: the session's end did not work yet and the server tries
//   again; the row says so in place of the countdown to terminationAt).
function renderSessionRowHtml(view) {
  const esc = resolveEscapeHtml();
  const v = view || {};
  // A class token: chosen from the two known values, never taken from the view.
  const statusClass = v.statusClass === "active" ? "active" : "ended";
  const dot = statusClass === "active" ? "●" : "○";
  // A class token: only the one known kind, never taken from the view.
  const iconClass =
    v.tierIcon?.kind === "error"
      ? 'agent-tier-icon session-chip-attention" data-kind="error'
      : "agent-tier-icon";
  const icon = v.tierIcon
    ? `<span class="${iconClass}" data-tier="${esc(v.tierIcon.tier)}" role="img" aria-label="${esc(v.tierIcon.label)}" title="${esc(v.tierIcon.tooltip)}">${esc(v.tierIcon.icon)}</span>`
    : "";
  const attentionChip = v.attentionKind
    ? `<span class="session-chip session-chip-attention" data-kind="${esc(v.attentionKind)}">${esc(v.attentionLabel)}</span>`
    : "";
  const chip = v.agentChip;
  const agentChip = !chip
    ? ""
    : chip.kind === "agent"
      ? `<span class="session-chip session-chip-agent">${esc(chip.name)}${chip.state ? ` · ${esc(chip.state)}` : ""}</span>`
      : chip.kind === "resume"
        ? `<span class="session-chip session-chip-agent session-chip-resume">${esc(chip.agent)} · was running</span>`
        : chip.kind === "running"
          ? `<span class="session-chip session-chip-running">Running</span>`
          : "";
  const meta = (v.meta || []).filter(Boolean).map(esc).join(" · ");
  const terminationAt = Number(v.terminationAt) || 0;
  const terminationLine =
    v.endFailed && statusClass === "active"
      ? `<small class="session-termination-countdown">Could not be ended yet. DeckTerm is trying again.</small>`
      : terminationAt
        ? `<small class="session-termination-countdown" data-termination-at="${terminationAt}"></small>`
        : "";
  return `<div class="session-row" role="button" tabindex="0" data-session-id="${esc(v.id)}" data-row-action="${esc(v.actionKind)}" data-attention="${esc(v.attentionKind)}" data-tier="${esc(v.tier ?? "")}" title="${esc(v.rowTitle)}">
          <div class="session-row-main">
            <strong class="session-row-title"><span class="session-badge ${statusClass}">${dot}</span> ${icon}<span class="session-row-name">${esc(v.title)}</span>${attentionChip}${agentChip}</strong>
            <div class="session-row-cwd">${esc(v.cwd)}</div>
            ${v.attentionText ? `<div class="session-row-attention">${esc(v.attentionText)}</div>` : ""}
            <small>${meta}</small>
            ${terminationLine}
          </div>
          <span class="session-row-action" aria-hidden="true">${esc(v.actionLabel)}</span>
        </div>`;
}

// One row of the Sessions sheet for an operator (a session started outside
// DeckTerm). view fields (all raw): id, tier, tooltip, icon, word, name,
// agent, cwd, activity.
function renderOperatorSessionRowHtml(view) {
  const esc = resolveEscapeHtml();
  const v = view || {};
  const word = String(v.word || "");
  const agent = v.agent ? `${esc(v.agent)} · ` : "";
  return `<div class="session-row session-row-operator" role="button" tabindex="0" data-session-id="${esc(v.id)}" data-row-action="operator" data-tier="${esc(v.tier)}" title="${esc(v.tooltip)}">
          <div class="session-row-main">
            <strong class="session-row-title"><span class="session-badge active">●</span> <span class="agent-tier-icon" data-tier="${esc(v.tier)}" role="img" aria-label="${esc(word)}">${esc(v.icon)}</span><span class="session-row-name">${esc(v.name)}</span><span class="session-chip session-chip-operator">operator</span><span class="session-chip session-chip-agent">${agent}${esc(word.toLowerCase())}</span></strong>
            <div class="session-row-cwd">${esc(v.cwd || "")}</div>
            <small>runs outside DeckTerm${v.activity ? ` · last activity ${esc(v.activity)}` : ""}</small>
          </div>
          <span class="session-row-action" aria-hidden="true">Open</span>
        </div>`;
}

// --- Closing a terminal -------------------------------------------------------
// The × on a tile or tab, and Close in an overlay, ask the server to end the
// session later (POST /api/terminals/:id/close-later).

// What the answer means:
//   "scheduled" - the server took the request;
//   "ended"     - 404: there is no such terminal to end any more;
//   "failed"    - anything else, also no answer (status 0) or one that cannot
//                 be read (`result` null): nothing ends the session, so it
//                 runs on.
function closeRequestOutcome({ status, result } = {}) {
  const code = Number(status) || 0;
  if (code >= 200 && code < 300 && result) return "scheduled";
  return code === 404 ? "ended" : "failed";
}

// The words of the notice after a close. `batchSize` counts the terminals
// closed together, which share one notice; a terminal that runs on, or whose
// session had already ended, is always named by itself.
function planCloseNotice({
  outcome,
  label,
  batchSize = 0,
  terminationScheduledAt = null,
  preservedByOtherClient = false,
}) {
  if (outcome === "failed") {
    return {
      kind: "warning",
      title: `${label} is still running`,
      body: "DeckTerm could not schedule its end. Open it from Sessions and close it again.",
    };
  }
  // Nothing was left to end or to restore. Like a terminal that runs on, it is
  // named by itself: the terminals closed with it may not have ended.
  if (outcome === "ended") {
    return {
      kind: "info",
      title: `${label} closed`,
      body: "It had already ended.",
    };
  }
  const plural = batchSize > 1;
  const it = plural ? "them" : "it";
  const scheduled = Boolean(terminationScheduledAt);
  return {
    kind: preservedByOtherClient || scheduled ? "info" : "warning",
    title: `${plural ? `${batchSize} terminals` : label} closed`,
    body: preservedByOtherClient
      ? `${plural ? "They remain" : "It remains"} active in another client. You can restore ${it} from Sessions.`
      : scheduled
        ? `Restore ${it} from Sessions within 15 minutes.`
        : `Automatic termination could not be scheduled. ${plural ? "They remain" : "It remains"} in Sessions.`,
  };
}

const SessionActions = {
  closeRequestOutcome,
  planCloseNotice,
  planSessionRowAction,
  isSessionLive,
  resumeInfo,
  renderSessionRowHtml,
  renderOperatorSessionRowHtml,
};

if (typeof window !== "undefined") {
  window.SessionActions = SessionActions;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SessionActions;
}

if (typeof exports !== "undefined") {
  exports.closeRequestOutcome = closeRequestOutcome;
  exports.planCloseNotice = planCloseNotice;
  exports.planSessionRowAction = planSessionRowAction;
  exports.isSessionLive = isSessionLive;
  exports.resumeInfo = resumeInfo;
  exports.renderSessionRowHtml = renderSessionRowHtml;
  exports.renderOperatorSessionRowHtml = renderOperatorSessionRowHtml;
}
