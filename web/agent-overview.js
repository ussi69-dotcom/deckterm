// Agents overview: one pure view model for the desktop Agents panel, the IDE
// "Agents" activity view, the phone summary chip and the Sessions sheet order
// (design docs/plans/2026-10-22-agent-attention-design.md, section 2).
//
// Every session gets a status tier (2.4):
//   0 needs you   agentStatus "blocked"      | fallback: unseen needs-input
//   7 error       "idle" + unseen error      | fallback: unseen error
//   1 done        "idle" + unseen done or needs-input | fallback: unseen done
//   2 working     "working"                  | fallback: running or agentState
//   3 idle        "idle", nothing unseen     | fallback: agent present
//   4 no agent    agentName is null
//   5 resumable   ended row with resume data (slice S3)
//   6 ended       ended row without resume data (Sessions sheet only)
// The error tier came last (look slice 8, docs/plans/2026-12-12-session-signals-look.md),
// so it took the next free number and 0 to 6 keep their meaning (they are
// written into data-tier, which the stylesheet and app.js read). Lists sort by
// TIER_RANK, the order above, not by the number.
// agentStatus wins when it is not null, so an unseen needs-input whose agent
// has moved on (answered on another device) ranks by its status instead.
// "Unseen" means attention.seq above the seen map's value for that session,
// and the active, visible session is never unseen.
//
// Pure functions plus one small browser-only renderer at the bottom
// (renderAgentList). Unit-tested in agent-overview.test.js.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is window.AgentOverview.
(function () {
  const TIER_NEEDS_YOU = 0;
  const TIER_DONE = 1;
  const TIER_WORKING = 2;
  const TIER_IDLE = 3;
  const TIER_NO_AGENT = 4;
  const TIER_RESUMABLE = 5;
  const TIER_ENDED = 6;
  const TIER_ERROR = 7;

  // Sort position per tier: Needs you, Error, Done, Working, Idle, then the
  // rows without a state.
  const TIER_RANK = Object.freeze({
    [TIER_NEEDS_YOU]: 0,
    [TIER_ERROR]: 1,
    [TIER_DONE]: 2,
    [TIER_WORKING]: 3,
    [TIER_IDLE]: 4,
    [TIER_NO_AGENT]: 5,
    [TIER_RESUMABLE]: 6,
    [TIER_ENDED]: 7,
  });

  function tierRank(tier) {
    return TIER_RANK[tier] ?? TIER_RANK[TIER_ENDED];
  }

  // Word label and status icon per tier (rows, chip, Sessions sheet), indexed
  // by the tier number.
  const TIER_LABELS = Object.freeze([
    "Needs you",
    "Done",
    "Working",
    "Idle",
    "Shell",
    "Resume",
    "Ended",
    "Error",
  ]);
  const TIER_ICONS = Object.freeze(["●", "✓", "◐", "○", "·", "↺", "·", "×"]);

  // The six session states of the look (design section 3.1) and their labels.
  // sessionState() in web/terminal-colors.js returns these keys; Offline is
  // about the terminal's connection, so no Agents tier maps to it.
  const STATE_LABELS = Object.freeze({
    offline: "Offline",
    "needs-you": "Needs you",
    error: "Error",
    done: "Done",
    working: "Working",
    idle: "Idle",
  });
  const TIER_STATES = Object.freeze({
    [TIER_NEEDS_YOU]: "needs-you",
    [TIER_ERROR]: "error",
    [TIER_DONE]: "done",
    [TIER_WORKING]: "working",
    [TIER_IDLE]: "idle",
  });

  // Tooltip words for the committed screen-rule status (design 1.9).
  const STATUS_WORDS = Object.freeze({
    blocked: "Needs your answer",
    working: "Working",
    idle: "Idle",
  });
  const AGENT_STATUSES = new Set(["working", "blocked", "idle"]);
  // A status the agent reported itself (OSC 7501, agentStatusRule "osc7501",
  // docs/plans/2026-12-12-agent-reported-status-design.md): plain words, never
  // the agent's own text. Closed sets: anything else is not shown.
  const REPORT_RULE = "osc7501";
  const REPORTED_KIND_WORDS = Object.freeze({
    permission: "asks for permission",
    question: "asks a question",
    auth: "asks you to sign in",
  });
  const ATTENTION_KINDS = new Set(["needs-input", "done", "error", "info"]);

  const PANEL_MIN_WIDTH = 180;
  const PANEL_MAX_WIDTH = 640;
  const PANEL_DEFAULT_WIDTH = 240;
  const SEEN_MAX_ENTRIES = 200;
  const PHONE_SUMMARY_MAX_GROUPS = 3;
  const UUID_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

  // --- Operator sessions (design 2026-11-14) ----------------------------------
  // Long-lived Claude Code sessions that run OUTSIDE DeckTerm (own unit, own
  // tmux server). GET /api/operators lists them; each becomes one row here,
  // and the DeckTerm terminal that is its attached view is left out (the
  // operator row stands for it). With no operators nothing changes.
  const OPERATOR_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
  const OPERATOR_ID_PREFIX = "operator:";
  const OPERATOR_TOOLTIP =
    "Operator: runs outside DeckTerm in its own unit. Opens an attached view; closing it only detaches.";

  // While the host pauses reading nobody looks for operators: the server then
  // answers what its last look saw, with its age (heldAgeMs; null: not known).
  // It does not say whether the pause file was seen or could only not be
  // checked, so the words name no cause.
  // The words for the age are the load chips'. The browser loads
  // server-stats-format.js first; Bun tests require it.
  function heldWords(ageMs) {
    const format =
      (typeof window !== "undefined" && window.ServerStatsFormat) ||
      (typeof require === "function" ? require("./server-stats-format") : null);
    const age = format?.heldAgeText?.(ageMs) || "earlier";
    return `as of ${age}, as reading is paused`;
  }

  function isOperatorRow(session) {
    return session?.kind === "operator";
  }

  function operatorRowId(name) {
    return `${OPERATOR_ID_PREFIX}${name}`;
  }

  // "operator:<name>" -> "<name>", else null.
  function operatorNameFromRowId(id) {
    const value = typeof id === "string" ? id : "";
    if (!value.startsWith(OPERATOR_ID_PREFIX)) return null;
    const name = value.slice(OPERATOR_ID_PREFIX.length);
    return OPERATOR_NAME_RE.test(name) ? name : null;
  }

  function validOperators(operators) {
    return (Array.isArray(operators) ? operators : []).filter(
      (op) =>
        op &&
        typeof op.name === "string" &&
        OPERATOR_NAME_RE.test(op.name) &&
        typeof op.cwd === "string",
    );
  }

  function operatorRow(op) {
    const status = ["working", "blocked", "idle"].includes(op.agentStatus)
      ? op.agentStatus
      : null;
    const agent =
      op.agentName === "claude" || op.agentName === "codex"
        ? op.agentName
        : null;
    return {
      id: operatorRowId(op.name),
      kind: "operator",
      operatorName: op.name,
      name: op.name,
      cwd: op.cwd,
      projectRoot: null,
      // Every operator is an agent session: an unrecognised one is "idle".
      agentName: agent || "operator",
      operatorAgent: agent,
      agentStatus: status,
      agentStatusRule:
        status && typeof op.agentStatusRule === "string"
          ? op.agentStatusRule
          : null,
      agentRulesVersion:
        status && typeof op.agentRulesVersion === "string"
          ? op.agentRulesVersion
          : null,
      lastActivityAt: Number(op.lastActivityAt) || 0,
      attachedTerminalId:
        typeof op.attachedTerminalId === "string" ? op.attachedTerminalId : null,
      sessionStatus: "active",
      status: "active",
      // Without a pause there is no such field; 0 and null say something.
      ...(op.heldAgeMs === undefined ? {} : { heldAgeMs: op.heldAgeMs }),
    };
  }

  // The list every Agents surface renders: DeckTerm's sessions minus the
  // attached views of listed operators, then one row per operator. No
  // operators: the very same array, so DeckTerm's own rows and order stay.
  function mergeOperatorRows(sessions, operators) {
    const list = Array.isArray(sessions) ? sessions : [];
    const ops = validOperators(operators);
    if (!ops.length) return list;
    const names = new Set(ops.map((op) => op.name));
    const viewIds = new Set(
      ops.map((op) => op.attachedTerminalId).filter(Boolean),
    );
    const kept = list.filter(
      (s) =>
        !s ||
        !(
          viewIds.has(s.id) ||
          (typeof s.attachedOperator === "string" &&
            names.has(s.attachedOperator) &&
            isLiveSession(s))
        ),
    );
    return [...kept, ...ops.map(operatorRow)];
  }

  // The operator a DeckTerm terminal is an attached view of (when that
  // operator is listed), else null. Maps the active terminal to its row.
  function operatorForTerminal(terminalId, sessions, operators) {
    if (!terminalId) return null;
    const ops = validOperators(operators);
    if (!ops.length) return null;
    const byView = ops.find((op) => op.attachedTerminalId === terminalId);
    if (byView) return byView.name;
    const session = (Array.isArray(sessions) ? sessions : []).find(
      (s) => s?.id === terminalId,
    );
    const name = session?.attachedOperator;
    return typeof name === "string" && ops.some((op) => op.name === name)
      ? name
      : null;
  }

  function hasAgent(session) {
    return (
      typeof session?.agentName === "string" &&
      session.agentName.trim().length > 0
    );
  }

  // Same predicate as SessionActions.isSessionLive (and bootstrap reconnect):
  // live and detached rows can be attached, ended rows cannot.
  function isLiveSession(session) {
    return (
      Boolean(session) &&
      session.sessionStatus !== "ended" &&
      session.status !== "inactive"
    );
  }

  function attentionSeq(session) {
    const seq = Number(session?.attention?.seq);
    return Number.isFinite(seq) && seq > 0 ? seq : 0;
  }

  // The kind of the session's unseen attention, or null.
  function unseenAttentionKind(session, seenMap, activeVisibleId) {
    const kind = session?.attention?.kind;
    if (!ATTENTION_KINDS.has(kind)) return null;
    if (activeVisibleId && session.id === activeVisibleId) return null;
    const seen = Number((seenMap || {})[session.id]) || 0;
    return attentionSeq(session) > seen ? kind : null;
  }

  function statusTier(session, seenMap = {}, { activeVisibleId = null } = {}) {
    if (!session) return TIER_ENDED;
    if (!isLiveSession(session)) {
      return session.resume ? TIER_RESUMABLE : TIER_ENDED;
    }
    const unseen = unseenAttentionKind(session, seenMap, activeVisibleId);
    const status = session.agentStatus;
    if (hasAgent(session) && AGENT_STATUSES.has(status)) {
      if (status === "blocked") return TIER_NEEDS_YOU;
      if (status === "working") return TIER_WORKING;
      if (unseen === "error") return TIER_ERROR;
      return unseen === "done" || unseen === "needs-input"
        ? TIER_DONE
        : TIER_IDLE;
    }
    if (unseen === "needs-input") return TIER_NEEDS_YOU;
    if (unseen === "error") return TIER_ERROR;
    if (unseen === "done") return TIER_DONE;
    // "Working" is about agents: a shell running a dev server or a build
    // without an agent stays a plain shell row and is not counted.
    if (!hasAgent(session)) return TIER_NO_AGENT;
    const agentState = String(session.agentState || "").toLowerCase();
    if (
      session.running === true ||
      agentState === "thinking" ||
      agentState === "responding"
    ) {
      return TIER_WORKING;
    }
    return TIER_IDLE;
  }

  function finiteOrZero(value) {
    const n = Number(value);
    return Number.isFinite(n) && n > 0 ? n : 0;
  }

  // Most recent change first: agentStatusChangedAt, then attention.at, then
  // lastActivityAt.
  function compareRecency(a, b) {
    const keys = [
      (s) => finiteOrZero(s?.agentStatusChangedAt),
      (s) => finiteOrZero(s?.attention?.at),
      (s) => finiteOrZero(s?.lastActivityAt),
    ];
    for (const key of keys) {
      const diff = key(b) - key(a);
      if (diff !== 0) return diff;
    }
    return 0;
  }

  // Comparator over sessions (tier rank, then recency). Stable when used
  // through orderSessions, which falls back to the original index.
  function compareSessions(a, b, seenMap = {}, options = {}) {
    return (
      tierRank(statusTier(a, seenMap, options)) -
        tierRank(statusTier(b, seenMap, options)) || compareRecency(a, b)
    );
  }

  function orderSessions(sessions, seenMap = {}, options = {}) {
    return (Array.isArray(sessions) ? sessions : [])
      .filter(Boolean)
      .map((session, index) => ({
        session,
        index,
        tier: statusTier(session, seenMap, options),
      }))
      .sort(
        (a, b) =>
          tierRank(a.tier) - tierRank(b.tier) ||
          compareRecency(a.session, b.session) ||
          a.index - b.index,
      )
      .map((entry) => entry.session);
  }

  function trimPath(path) {
    const value = String(path || "").trim();
    if (!value) return "";
    const trimmed = value.replace(/\/+$/, "");
    return trimmed || "/";
  }

  function lastPathSegment(path) {
    const trimmed = trimPath(path);
    if (!trimmed) return "";
    if (trimmed === "/") return "/";
    const parts = trimmed.split("/");
    return parts[parts.length - 1] || trimmed;
  }

  // The default row title: TaskSignals.sessionDisplayTitle, the one rule
  // that names a session (a given name, the agent's session title, the
  // folder). The browser loads task-signals.js first; Bun tests require it.
  function defaultTitle(s) {
    const signals =
      (typeof window !== "undefined" && window.TaskSignals) ||
      (typeof require === "function" ? require("./task-signals") : null);
    return signals?.sessionDisplayTitle?.(s) || lastPathSegment(s?.cwd) || "Terminal";
  }

  function groupKeyFor(session) {
    return trimPath(session?.projectRoot) || trimPath(session?.cwd) || "";
  }

  // Panel groups: live and detached sessions grouped by project (git top
  // level, else cwd), groups ordered by their best row, rows by tier. Ended
  // rows are left out except resumable ones, which form a "Resume" group at
  // the bottom.
  function groupSessions(sessions, seenMap = {}, options = {}) {
    const ordered = orderSessions(sessions, seenMap, options);
    const groups = [];
    const byKey = new Map();
    const resume = [];
    for (const session of ordered) {
      const tier = statusTier(session, seenMap, options);
      if (tier === TIER_ENDED) continue;
      if (tier === TIER_RESUMABLE) {
        resume.push({ session, tier });
        continue;
      }
      const key = groupKeyFor(session);
      let group = byKey.get(key);
      if (!group) {
        group = {
          key,
          label: lastPathSegment(key) || "Other",
          path: key,
          bestTier: tier,
          rows: [],
          resume: false,
        };
        byKey.set(key, group);
        groups.push(group);
      }
      group.rows.push({ session, tier });
    }
    if (resume.length) {
      groups.push({
        key: "__resume__",
        label: "Resume",
        path: "",
        bestTier: TIER_RESUMABLE,
        rows: resume,
        resume: true,
      });
    }
    return groups;
  }

  // Counts per tier of the live sessions. `error` is there only when a
  // session is in error, so the counts of a workspace without errors keep the
  // shape they had before the error tier.
  function summaryCounts(sessions, seenMap = {}, options = {}) {
    const counts = { needsYou: 0, done: 0, working: 0, idle: 0, agents: 0 };
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session || !isLiveSession(session)) continue;
      if (hasAgent(session)) counts.agents += 1;
      const tier = statusTier(session, seenMap, options);
      if (tier === TIER_NEEDS_YOU) counts.needsYou += 1;
      else if (tier === TIER_ERROR) counts.error = (counts.error || 0) + 1;
      else if (tier === TIER_DONE) counts.done += 1;
      else if (tier === TIER_WORKING) counts.working += 1;
      else if (tier === TIER_IDLE) counts.idle += 1;
    }
    return counts;
  }

  // Desktop: "1 needs you · 1 error · 2 done · 1 working" (zero counts left
  // out), "All agents idle" or "No agents running". Phone: symbols and counts
  // ("● 1 · × 1 · ✓ 2", at most three groups) with every count in words in
  // `label` (aria-label and title).
  function summaryText(counts, variant = "desktop") {
    const c = counts || {};
    const errors = Number(c.error) || 0;
    const parts = [
      [c.needsYou, "needs you", TIER_ICONS[TIER_NEEDS_YOU]],
      [errors, errors === 1 ? "error" : "errors", TIER_ICONS[TIER_ERROR]],
      [c.done, "done", TIER_ICONS[TIER_DONE]],
      [c.working, "working", TIER_ICONS[TIER_WORKING]],
    ].filter(([count]) => Number(count) > 0);
    const empty = c.agents > 0 ? "All agents idle" : "No agents running";
    const label = parts.length
      ? parts.map(([count, word]) => `${count} ${word}`).join(" · ")
      : empty;
    if (variant !== "phone") return { text: label, label };
    // The phone chip sits in the top bar beside the tabs: it shows at most
    // PHONE_SUMMARY_MAX_GROUPS groups, the most urgent ones (the parts are in
    // that order), so it is never wider than before the error tier. The
    // label keeps every count.
    const text = parts.length
      ? parts
          .slice(0, PHONE_SUMMARY_MAX_GROUPS)
          .map(([count, , icon]) => `${icon} ${count}`)
          .join(" · ")
      : "All idle";
    return { text, label: parts.length ? `Agents: ${label}` : empty };
  }

  // Look polish A: a count and its word stay on one line, and the summary
  // breaks only after a "·". summaryParts cuts the desktop text into its
  // groups, each keeping the " ·" that follows it ("1 needs you ·", "1 error
  // ·", ..., "1 working"); joined with single spaces they are the text again.
  // A text without a "·" ("All agents idle") is one group.
  function summaryParts(text) {
    const groups = String(text ?? "").split(" · ");
    return groups.map((group, index) =>
      index < groups.length - 1 ? `${group} ·` : group,
    );
  }

  // Puts the summary text into `el` (the Agents panel's and IDE view's
  // .agents-summary, the Sessions sheet's agents bar) as one
  // .agents-summary-part per group, which the stylesheet keeps on one line,
  // with a plain space between the groups, where the line may break. Its
  // textContent, and so what a screen reader reads, is the text unchanged.
  // An element that already shows the text as parts is left alone.
  function fillSummary(el, text) {
    if (!el) return false;
    const value = String(text ?? "");
    const parts = summaryParts(value);
    const already =
      el.textContent === value &&
      el.children.length === (parts.length > 1 ? parts.length : 0);
    if (already) return false;
    if (parts.length < 2) {
      el.textContent = value;
      return true;
    }
    const doc = el.ownerDocument;
    const nodes = [];
    parts.forEach((part, index) => {
      if (index > 0) nodes.push(doc.createTextNode(" "));
      const span = doc.createElement("span");
      span.className = "agents-summary-part";
      span.textContent = part;
      nodes.push(span);
    });
    el.replaceChildren(...nodes);
    return true;
  }

  // The state word on a Sessions row's agent pill ("claude · idle"), in the
  // words of the six states (design section 3.1, in lower case), so the
  // Sessions sheet names a state as the Agents panel does (look polish A):
  // the server's screen status when it has one ("needs you", "working",
  // "idle"); else what the agent's output says, where "thinking" and
  // "responding" are both Working; else "needs you" while a needs-input
  // notification is still fresh. "" where the attention pill already says
  // Needs you, or when nothing is known.
  //   agentStatus, agentState  as the session catalog has them
  //   attentionKind            the kind of the row's unseen attention, or ""
  //   freshNeedsInput          a needs-input notification the agent is
  //                            still waiting on (decided in web/app.js)
  function agentChipState({
    agentStatus = null,
    agentState = null,
    attentionKind = "",
    freshNeedsInput = false,
  } = {}) {
    const status = String(agentStatus || "").trim().toLowerCase();
    const statusState =
      status === "blocked"
        ? "needs-you"
        : status === "working" || status === "idle"
          ? status
          : null;
    if (statusState) {
      return attentionKind === "needs-input" && status === "blocked"
        ? ""
        : STATE_LABELS[statusState].toLowerCase();
    }
    if (!freshNeedsInput) {
      const state = String(agentState || "").toLowerCase();
      return state === "thinking" || state === "responding"
        ? STATE_LABELS.working.toLowerCase()
        : state;
    }
    return attentionKind === "needs-input"
      ? ""
      : STATE_LABELS["needs-you"].toLowerCase();
  }

  // "Next": the first session in sort order that needs you, reported an
  // error or is done, unseen, skipping the active, visible one. Sort order
  // visits them in that order. null = nothing to visit.
  function nextTarget(sessions, seenMap = {}, options = {}) {
    const activeVisibleId = options.activeVisibleId || null;
    for (const session of orderSessions(sessions, seenMap, options)) {
      const tier = statusTier(session, seenMap, options);
      if (tierRank(tier) > tierRank(TIER_DONE)) return null;
      if (session.id && session.id !== activeVisibleId) return session;
    }
    return null;
  }

  // What the Next button says (look slice 11, docs/plans/2026-12-12-session-signals-look.md):
  // "Next request" when the session it goes to needs you (the stylesheet makes
  // it amber), "Next done" when only done or error sessions are left to visit
  // (neutral), and the disabled "Next" with "Nothing needs you" when there is
  // nothing to visit, as before. `kind` ("request", "done" or "") goes into the
  // button's data-next-kind; the title names the session and its state.
  function nextButton(sessions, seenMap = {}, options = {}) {
    const getTitle =
      typeof options.getTitle === "function"
        ? options.getTitle
        : defaultTitle;
    const opts = { activeVisibleId: options.activeVisibleId || null };
    const target = nextTarget(sessions, seenMap, opts);
    if (!target) {
      return {
        target: null,
        kind: "",
        label: "Next",
        title: "Nothing needs you",
        ariaLabel: "Next agent: Nothing needs you",
      };
    }
    const tier = statusTier(target, seenMap, opts);
    const kind = tier === TIER_NEEDS_YOU ? "request" : "done";
    const label = kind === "request" ? "Next request" : "Next done";
    const title = `Go to ${getTitle(target)} (${TIER_LABELS[tier].toLowerCase()})`;
    return { target, kind, label, title, ariaLabel: `${label}: ${title}` };
  }

  // The phone chip shows while an agent runs, and also while any session
  // (agent or not, e.g. "command finished") has an unseen needs-you, error or
  // done that the Sessions sheet lists.
  function showSummaryChip(counts) {
    const c = counts || {};
    return (
      Number(c.agents) > 0 ||
      Number(c.needsYou) > 0 ||
      Number(c.error) > 0 ||
      Number(c.done) > 0
    );
  }

  // --- Focus across a list re-render -----------------------------------------
  // The panel and the IDE view are rebuilt from HTML, which drops keyboard
  // focus. A focusable element's key is its data-* attributes minus the
  // volatile ones (the tier), so a row, the Next button or a per-session
  // action button keeps its identity while its status changes.
  const VOLATILE_FOCUS_DATA = new Set(["tier"]);

  function focusKeyOf(dataset) {
    if (!dataset) return null;
    const parts = Object.keys(dataset)
      .filter((key) => !VOLATILE_FOCUS_DATA.has(key))
      .sort()
      .map((key) => `${key}=${dataset[key]}`);
    return parts.length ? parts.join("&") : null;
  }

  // Index (into nextKeys) to focus after a re-render: the element with the
  // same key when it is still there, else the one now at the old position
  // (clamped to the end), else -1 (nothing was focused or nothing is left).
  function pickFocusIndex(previousKeys, previousKey, nextKeys) {
    const next = Array.isArray(nextKeys) ? nextKeys : [];
    if (!previousKey || !next.length) return -1;
    const same = next.indexOf(previousKey);
    if (same >= 0) return same;
    const before = (Array.isArray(previousKeys) ? previousKeys : []).indexOf(
      previousKey,
    );
    if (before < 0) return -1;
    return Math.min(before, next.length - 1);
  }

  // IDE sidebar sash contract: 180 px .. min(640, floor(50% of the window)).
  function clampPanelWidth(px, innerWidth) {
    const width = Number(innerWidth) > 0 ? Number(innerWidth) : 1280;
    const max = Math.max(
      PANEL_MIN_WIDTH,
      Math.min(PANEL_MAX_WIDTH, Math.floor(width * 0.5)),
    );
    const value = Number.isFinite(Number(px)) ? Number(px) : PANEL_DEFAULT_WIDTH;
    return Math.min(Math.max(Math.round(value), PANEL_MIN_WIDTH), max);
  }

  // A stored agents.panelWidth that is not a finite positive number counts as
  // absent (null = the CSS default).
  function storedPanelWidth(value) {
    const n = typeof value === "number" ? value : Number.NaN;
    return Number.isFinite(n) && n > 0 ? n : null;
  }

  // S3: the resume summary of an ended row ({ agent, mode, cwd }), or null.
  function resumeOf(session) {
    const resume = session?.resume;
    if (!resume || typeof resume !== "object") return null;
    if (resume.agent !== "claude" && resume.agent !== "codex") return null;
    if (!["exact", "last", "pick"].includes(resume.mode)) return null;
    return resume;
  }

  // Button word of a resumable row: "Resume (pick)" when the agent's own
  // picker opens because no exact conversation is known.
  function resumeLabel(session) {
    return resumeOf(session)?.mode === "pick" ? "Resume (pick)" : "Resume";
  }

  // "Resume claude in /w/proj: the same conversation".
  function resumeTooltip(session) {
    const resume = resumeOf(session);
    if (!resume) return TIER_LABELS[TIER_RESUMABLE];
    const what =
      resume.mode === "exact"
        ? "the same conversation"
        : resume.mode === "last"
          ? "Resume uses Codex's most recent conversation in this folder"
          : `opens ${resume.agent}'s conversation picker`;
    const where = resume.cwd ? ` in ${resume.cwd}` : "";
    // `last` is a whole sentence (the known Codex limitation, design 6).
    const joiner = resume.mode === "last" ? ". " : ": ";
    return `Resume ${resume.agent}${where}${joiner}${what}`;
  }

  function reportedWords(session) {
    const reported = session.agentStatusReported;
    if (reported === "error") return "the agent reported an error";
    if (reported === "done") return "reported by the agent (finished)";
    const kind =
      reported === "blocked" &&
      Object.hasOwn(REPORTED_KIND_WORDS, session.agentStatusKind)
        ? REPORTED_KIND_WORDS[session.agentStatusKind]
        : null;
    return kind ? `reported by the agent (${kind})` : "reported by the agent";
  }

  // Row tooltip: "Needs your answer · rule live_blocked_form
  // (claude@2026.10.11.1)". Without a screen-rule status it names the tier and
  // where it came from. Never screen text.
  function tooltipFor(session, tier = null) {
    if (isOperatorRow(session)) {
      const resolved = Number.isInteger(tier) ? tier : statusTier(session);
      const { kind: _kind, ...plain } = session;
      const inner = tooltipFor(
        { ...plain, agentName: session.operatorAgent || "operator" },
        resolved,
      );
      const held =
        session.heldAgeMs === undefined
          ? ""
          : ` · ${heldWords(session.heldAgeMs)}`;
      return `${OPERATOR_TOOLTIP}${held} · ${inner}`;
    }
    if (tier === TIER_RESUMABLE) return resumeTooltip(session);
    const status = session?.agentStatus;
    if (hasAgent(session) && AGENT_STATUSES.has(status)) {
      const word = STATUS_WORDS[status];
      const done =
        status === "idle" && tier === TIER_DONE
          ? "Done, not seen yet · "
          : status === "idle" && tier === TIER_ERROR
            ? "Reported an error, not seen yet · "
            : "";
      if (session.agentStatusRule === REPORT_RULE) {
        return `${done}${word} · ${reportedWords(session)}`;
      }
      const rule =
        typeof session.agentStatusRule === "string" && session.agentStatusRule
          ? ` · rule ${session.agentStatusRule}`
          : "";
      const version =
        rule &&
        typeof session.agentRulesVersion === "string" &&
        session.agentRulesVersion
          ? ` (${session.agentRulesVersion})`
          : "";
      return `${done}${word}${rule}${version}`;
    }
    const resolvedTier = Number.isInteger(tier) ? tier : statusTier(session);
    const word =
      resolvedTier === TIER_NEEDS_YOU
        ? "Needs your answer"
        : resolvedTier === TIER_ERROR
          ? "Reported an error"
          : resolvedTier === TIER_DONE
            ? "Finished"
            : TIER_LABELS[resolvedTier] || "";
    const fromNotification =
      (resolvedTier === TIER_NEEDS_YOU ||
        resolvedTier === TIER_ERROR ||
        resolvedTier === TIER_DONE) &&
      session?.attention?.kind
        ? " · from the agent's notification"
        : "";
    return `${word}${fromNotification}`;
  }

  // --- Seen map (attention.seen) ---------------------------------------------

  // { id: seq } with only finite positive numbers under non-empty short keys.
  function sanitizeSeenMap(value) {
    const out = {};
    if (!value || typeof value !== "object" || Array.isArray(value)) return out;
    for (const [id, raw] of Object.entries(value)) {
      if (!id || id.length > 64) continue;
      if (typeof raw !== "number" || !Number.isFinite(raw) || raw <= 0) continue;
      out[id] = raw;
    }
    return out;
  }

  // Keep the `max` highest seq values (the server keeps the same bound).
  function capSeenMap(map, max = SEEN_MAX_ENTRIES) {
    const entries = Object.entries(map || {});
    if (entries.length <= max) return { ...map };
    entries.sort((a, b) => b[1] - a[1] || (a[0] < b[0] ? -1 : 1));
    return Object.fromEntries(entries.slice(0, max));
  }

  // Per-id max of two seen maps, invalid entries dropped, bounded.
  function mergeSeenMaps(a, b) {
    const out = sanitizeSeenMap(a);
    for (const [id, seq] of Object.entries(sanitizeSeenMap(b))) {
      if (!(out[id] >= seq)) out[id] = seq;
    }
    return capSeenMap(out);
  }

  // A terminal id from a deep link or a service-worker message, or null.
  function sessionIdFromDeepLink(value) {
    const id = typeof value === "string" ? value.trim() : "";
    return UUID_RE.test(id) ? id : null;
  }

  // --- Browser-only renderer -------------------------------------------------

  function escapeHtml(value) {
    return String(value ?? "")
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
  }

  // HTML for the panel body (also used by the IDE view): counts on top, the
  // Next button, then the groups. `getTitle(session)` and `getAge(session)`
  // come from TaskSignals in the browser.
  function renderAgentListHtml(sessions, seenMap, options = {}) {
    const {
      activeVisibleId = null,
      getTitle = defaultTitle,
      getAge = () => "",
    } = options;
    const opts = { activeVisibleId };
    const counts = summaryCounts(sessions, seenMap, opts);
    const summary = summaryText(counts, "desktop");
    const next = nextButton(sessions, seenMap, { ...opts, getTitle });
    const groups = groupSessions(sessions, seenMap, opts);
    const kindAttr = next.kind ? ` data-next-kind="${next.kind}"` : "";
    const head = `<div class="agents-panel-head">
  <div class="agents-summary" data-needs-you="${counts.needsYou}" data-error="${counts.error || 0}" data-done="${counts.done}" data-working="${counts.working}">${escapeHtml(summary.text)}</div>
  <button type="button" class="agents-next-btn"${kindAttr} data-agents-next ${next.target ? "" : "disabled"} title="${escapeHtml(next.title)}" aria-label="${escapeHtml(next.ariaLabel)}">${escapeHtml(next.label)}</button>
</div>`;
    if (!groups.length) {
      return `${head}<div class="agents-empty">No sessions yet.</div>`;
    }
    const body = groups
      .map((group) => {
        const rows = group.rows
          .map(({ session, tier }) => {
            const operator = isOperatorRow(session);
            const title = operator ? session.operatorName : getTitle(session);
            const age = getAge(session);
            const resumable = tier === TIER_RESUMABLE;
            const agentWord = operator
              ? session.operatorAgent || ""
              : resumable
                ? resumeOf(session)?.agent || ""
                : hasAgent(session)
                  ? session.agentName
                  : "";
            const meta = [agentWord, age].filter(Boolean).join(" · ");
            const active = session.id === activeVisibleId;
            const word = resumable ? resumeLabel(session) : TIER_LABELS[tier];
            // The error tier keeps the classes of the red "Error" attention
            // chip in the Sessions sheet (look slice 8); since slice 9 the
            // stylesheet draws no pill behind any status, only its colour.
            const statusAttrs =
              tier === TIER_ERROR
                ? ` class="agents-row-status session-chip-attention" data-tier="${tier}" data-kind="error"`
                : ` class="agents-row-status" data-tier="${tier}"`;
            const operatorAttrs = operator
              ? ` data-operator-name="${escapeHtml(session.operatorName)}"`
              : "";
            const badge = operator
              ? '<span class="agents-row-badge" aria-label="Operator, runs outside DeckTerm">operator</span>'
              : "";
            // Look slice 9: a row with a session state (design 3.1) draws
            // that state's shape in front of its label. The glyph stays in
            // the status as text; the stylesheet hides it next to a shape.
            const state = TIER_STATES[tier];
            const shape = state
              ? `<span class="state-shape state-${state}" aria-hidden="true"></span>`
              : "";
            return `<button type="button" class="agents-row${operator ? " agents-row-operator" : ""}${active ? " active" : ""}" data-agent-session-id="${escapeHtml(session.id)}" data-tier="${tier}"${resumable ? ' data-agent-resume="1"' : ""}${operatorAttrs} title="${escapeHtml(tooltipFor(session, tier))}">
  <span class="agents-row-state">${shape}<span${statusAttrs}><span class="agents-row-icon" aria-hidden="true">${TIER_ICONS[tier]}</span><span class="agents-row-word">${escapeHtml(word)}</span></span></span>
  <span class="agents-row-title">${escapeHtml(title)}</span>
  ${meta || badge ? `<span class="agents-row-meta">${badge}${badge && meta ? " " : ""}${escapeHtml(meta)}</span>` : ""}
</button>`;
          })
          .join("");
        return `<section class="agents-group" data-group-key="${escapeHtml(group.key)}">
  <h4 class="agents-group-title" title="${escapeHtml(group.path || group.label)}"><span class="agents-group-name">${escapeHtml(group.label)}</span><span class="agents-group-count">${group.rows.length}</span></h4>
  ${rows}
</section>`;
      })
      .join("");
    return `${head}<div class="agents-groups">${body}</div>`;
  }

  // --- State changes (look slice 15) -----------------------------------------
  //
  // The lists are rebuilt from HTML on every refresh, so a motion tied to a
  // row's creation would replay each time. Instead the page keeps each
  // session's state from the last render (rowStates, keyed by session id) and
  // marks only the rows whose state really changed since then
  // (changedRowIds). Design 5.2 ("Session change": once per real change) and
  // 5.3 (a reorder never moves) decide what counts:
  //   - the same states again, a reordered list, a filter or sort change:
  //     nothing (a row is found by its session id, not its place);
  //   - the first render (no previous states): nothing;
  //   - a new session or a removed one: nothing (the design names only a
  //     change of a session's state);
  //   - a session whose state changed: its row, if it now has a state shape
  //     (a row losing its shape, an ended session, has nothing to show).
  // Tabs keep their element, so a tab carries its mark itself
  // (nextStateChangeMark).

  // Map of session id to its state name (TIER_STATES) or "" without one.
  function rowStates(sessions, seenMap = {}, options = {}) {
    const states = new Map();
    for (const session of Array.isArray(sessions) ? sessions : []) {
      if (!session?.id) continue;
      states.set(String(session.id), TIER_STATES[statusTier(session, seenMap, options)] || "");
    }
    return states;
  }

  // Session ids whose state changed between two rowStates maps.
  function changedRowIds(previous, next) {
    if (!(previous instanceof Map) || !(next instanceof Map)) return [];
    const changed = [];
    for (const [id, state] of next) {
      if (!previous.has(id)) continue;
      if (state && previous.get(id) !== state) changed.push(id);
    }
    return changed;
  }

  // A tab's mark flips between "a" and "b" on each real change of its state
  // (the stylesheet can restart a motion only when a value changes); it stays
  // as it was on the first paint (no previous state), on the same state
  // again, when the tab loses its state shape, and into or out of Offline.
  function nextStateChangeMark(previousState, nextState, previousMark = "") {
    const before = typeof previousState === "string" ? previousState : null;
    const after = typeof nextState === "string" ? nextState : "";
    if (before === null || !after || before === after) return previousMark || "";
    // Offline is the connection, not the session: it shows at once, and a
    // replay after every attach or reconnect blips through it, so a change
    // into or out of Offline is never marked.
    if (before === "offline" || after === "offline") return previousMark || "";
    return previousMark === "a" ? "b" : "a";
  }

  // How long a state mark stays on: longer than the longest state motion
  // (--dur-glide, 240 ms). Taken away after it, so a list or tab bar that is
  // hidden and shown again (display: none restarts a CSS animation) does not
  // play an old change again.
  const STATE_MARK_HOLD_MS = 1000;

  // Browser only: mark the rendered rows of `ids` (data-state-changed).
  function markChangedRows(container, ids, { win = globalThis } = {}) {
    if (!container?.querySelectorAll || !ids?.length) return 0;
    const wanted = new Set(ids.map(String));
    let marked = 0;
    for (const row of container.querySelectorAll("[data-agent-session-id]")) {
      if (!wanted.has(row.getAttribute("data-agent-session-id"))) continue;
      row.setAttribute("data-state-changed", "");
      win.setTimeout(
        () => row.removeAttribute("data-state-changed"),
        STATE_MARK_HOLD_MS,
      );
      marked += 1;
    }
    return marked;
  }

  const AgentOverview = {
    TIER_NEEDS_YOU,
    TIER_DONE,
    TIER_WORKING,
    TIER_IDLE,
    TIER_NO_AGENT,
    TIER_RESUMABLE,
    TIER_ENDED,
    TIER_ERROR,
    TIER_RANK,
    TIER_LABELS,
    TIER_ICONS,
    STATE_LABELS,
    TIER_STATES,
    tierRank,
    PANEL_MIN_WIDTH,
    PANEL_MAX_WIDTH,
    PANEL_DEFAULT_WIDTH,
    SEEN_MAX_ENTRIES,
    isLiveSession,
    statusTier,
    compareSessions,
    orderSessions,
    groupSessions,
    summaryCounts,
    summaryText,
    summaryParts,
    fillSummary,
    agentChipState,
    nextTarget,
    nextButton,
    showSummaryChip,
    focusKeyOf,
    pickFocusIndex,
    clampPanelWidth,
    storedPanelWidth,
    tooltipFor,
    resumeOf,
    resumeLabel,
    resumeTooltip,
    sanitizeSeenMap,
    mergeSeenMaps,
    sessionIdFromDeepLink,
    renderAgentListHtml,
    rowStates,
    changedRowIds,
    nextStateChangeMark,
    markChangedRows,
    STATE_MARK_HOLD_MS,
    OPERATOR_TOOLTIP,
    isOperatorRow,
    operatorRowId,
    operatorNameFromRowId,
    mergeOperatorRows,
    operatorForTerminal,
  };

  if (typeof window !== "undefined") {
    window.AgentOverview = AgentOverview;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = AgentOverview;
  }
})();
