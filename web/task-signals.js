// Pure signal logic for the global task-status badge + transition toasts.
// Tasks asks the server only while a Tasks surface is open (the freeze of
// December 2026, audit R13); with the panel closed the badge and the toasts
// are brought up to date once each time the page is loaded or shown again
// (shouldFetchTasks). Wiring (poll loop, badge DOM, toast) lives in app.js.

const RUNNING_STATUSES = new Set([
  "worker-running",
  "checks-running",
  "judge-running",
]);

const ATTENTION_STATUSES = new Set(["needs-user", "needs-judge"]);

// Which task buttons are enabled. While any phase runs, nothing starts; a
// finished task can be checked and judged again, but not re-worked. Mirrors
// TASK_TRANSITIONS in backend/task-status.ts (task-status.test.ts checks it).
function taskActionAvailability(status) {
  const running = RUNNING_STATUSES.has(status);
  return {
    start: !running && status !== "complete",
    checks: !running,
    judge: !running,
  };
}

// Transitions worth a toast: a previously running task that now needs the
// user or reached a terminal state.
const NOTABLE_TARGETS = new Set(["needs-user", "complete", "failed"]);

// May the page ask the server for the task list now? (Tasks freeze, audit
// 2026-12-11, R13: Tasks is hardly used, so it no longer polls on every page.)
//   trigger "tick":  the 15-second timer. Asks only while a Tasks surface (the
//                    floating panel, the IDE Tasks view or the Task Board tab)
//                    is open on a visible page.
//   trigger "shown": the page was loaded or became visible again. Asks once even
//                    with the panel closed, so a task that started waiting on
//                    you while you were away still reaches the toolbar badge
//                    and a toast; at most once per minGapMs (now and
//                    lastFetchAt in milliseconds, lastFetchAt null = never).
// unavailable: Tasks is switched off for this person (per-user isolation).
function shouldFetchTasks({
  trigger,
  visible,
  surfaceOpen,
  unavailable,
  now = 0,
  lastFetchAt = null,
  minGapMs = 15000,
} = {}) {
  if (unavailable || !visible) return false;
  if (trigger === "tick") return Boolean(surfaceOpen);
  if (trigger === "shown") {
    return lastFetchAt === null || now - lastFetchAt >= minGapMs;
  }
  return false;
}

// After the server accepted a check run and answered at once (202), follow that
// one task until it has left "checks-running", so its result shows as soon as
// it exists, as it did when the request waited for the checks. Stops as soon as
// isWatching() is false (the Tasks panel closed or the page hidden), after
// maxMs, when the task is gone, or on a failed request. refresh() fetches and
// returns the task list; sleep(ms) waits. Returns why it stopped.
async function followTaskChecks(
  taskId,
  { refresh, isWatching, sleep, intervalMs = 2000, maxMs = 15 * 60 * 1000 },
) {
  for (let waited = 0; waited < maxMs; waited += intervalMs) {
    await sleep(intervalMs);
    if (!isWatching()) return "stopped";
    let tasks;
    try {
      tasks = await refresh();
    } catch {
      return "failed";
    }
    const task = (Array.isArray(tasks) ? tasks : []).find(
      (item) => item.id === taskId,
    );
    if (!task) return "gone";
    if (task.status !== "checks-running") return "settled";
  }
  return "timeout";
}

function computeTaskSignals(tasks) {
  const list = Array.isArray(tasks) ? tasks : [];
  const running = list.filter((t) => RUNNING_STATUSES.has(t.status)).length;
  const needsUser = list.filter((t) => ATTENTION_STATUSES.has(t.status)).length;

  const parts = [];
  if (running > 0) parts.push(`⚙${running}`);
  if (needsUser > 0) parts.push(`⏸${needsUser}`);

  return {
    running,
    needsUser,
    badgeText: parts.length > 0 ? parts.join(" ") : null,
    title:
      parts.length > 0
        ? `${running} task(s) running, ${needsUser} waiting on you`
        : "No active tasks",
  };
}

function diffTaskTransitions(prevTasks, nextTasks) {
  const prevById = new Map(
    (Array.isArray(prevTasks) ? prevTasks : []).map((t) => [t.id, t]),
  );
  const out = [];
  for (const task of Array.isArray(nextTasks) ? nextTasks : []) {
    const prev = prevById.get(task.id);
    if (!prev || prev.status === task.status) continue;
    if (!RUNNING_STATUSES.has(prev.status)) continue;
    if (!NOTABLE_TARGETS.has(task.status)) continue;
    out.push({
      id: task.id,
      title: task.title || "Untitled task",
      from: prev.status,
      to: task.status,
    });
  }
  return out;
}

// --- Agent attention (terminal sessions) ------------------------------------
// The server reports each session's last agent notification as
// `attention: {kind, title, body, at, seq}` (OSC 9/777/99) and OSC 9;4
// `progress: {state, percent}`. The browser remembers the last seq it has
// shown per session (the server-side `attention.seen` setting, shared by every
// device of the actor) so a dot/app badge marks only unseen ones. The old
// per-browser localStorage key below is only read once, for the legacy import.

const ATTENTION_PRIORITY = { info: 1, done: 2, error: 3, "needs-input": 4 };
const PROGRESS_STATES = new Set(["normal", "error", "indeterminate", "paused"]);
const ATTENTION_SEEN_STORAGE_KEY = "deckterm.attention.seen.v1";

function attentionSeq(session) {
  const seq = Number(session?.attention?.seq);
  return Number.isFinite(seq) && seq > 0 ? seq : 0;
}

function hasUnseenAttention(session, lastSeenSeq, options = {}) {
  const kind = session?.attention?.kind;
  if (!Object.prototype.hasOwnProperty.call(ATTENTION_PRIORITY, kind)) {
    return false;
  }
  if (options.isActiveVisible) return false;
  return attentionSeq(session) > (Number(lastSeenSeq) || 0);
}

function topAttentionKind(kinds) {
  let best = null;
  for (const kind of Array.isArray(kinds) ? kinds : []) {
    if (!Object.prototype.hasOwnProperty.call(ATTENTION_PRIORITY, kind)) {
      continue;
    }
    if (!best || ATTENTION_PRIORITY[kind] > ATTENTION_PRIORITY[best]) {
      best = kind;
    }
  }
  return best;
}

function countUnseenAttention(sessions, seenMap, options = {}) {
  const seen = seenMap || {};
  let count = 0;
  for (const session of Array.isArray(sessions) ? sessions : []) {
    if (!session?.id) continue;
    if (
      hasUnseenAttention(session, seen[session.id], {
        isActiveVisible: session.id === options.activeVisibleId,
      })
    ) {
      count += 1;
    }
  }
  return count;
}

// A new event is only "new" against a baseline this page already observed —
// the first poll after load must not replay sounds for old events.
function newAttentionSince(previousSeq, session) {
  if (previousSeq === undefined || previousSeq === null) return null;
  const seq = attentionSeq(session);
  return seq > Number(previousSeq) ? session.attention : null;
}

function parseSeenMap(raw) {
  let parsed;
  try {
    parsed = JSON.parse(raw || "{}");
  } catch {
    return {};
  }
  const out = {};
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
    return out;
  }
  for (const [id, value] of Object.entries(parsed)) {
    const seq = Number(value);
    if (typeof value === "number" && Number.isFinite(seq) && seq > 0) {
      out[id] = seq;
    }
  }
  return out;
}

function pruneSeenMap(seenMap, knownIds) {
  const keep = new Set(Array.isArray(knownIds) ? knownIds : []);
  const out = {};
  for (const [id, seq] of Object.entries(seenMap || {})) {
    if (keep.has(id)) out[id] = seq;
  }
  return out;
}

function normalizeProgress(progress) {
  if (!progress || !PROGRESS_STATES.has(progress.state)) return null;
  const percent = Number(progress.percent);
  return {
    state: progress.state,
    percent:
      progress.percent === null ||
      progress.percent === undefined ||
      !Number.isFinite(percent)
        ? null
        : Math.max(0, Math.min(100, Math.round(percent))),
  };
}

// The title an agent set for its session (OSC 0/2), as the server sends it
// with the session list: already cleaned there, and only for a session in
// which DeckTerm knows an agent runs. Program-controlled text: shown as text,
// never acted on. "" when there is none.
function sessionAgentTitle(session) {
  if (!session?.agentName) return "";
  const title = session.agentTitle;
  return typeof title === "string" ? title.trim() : "";
}

// The one rule that names a session wherever the page names it (tabs,
// Agents and Sessions rows, the palette, in-page notices): the name a person
// gave, then the agent's own session title (audit 2026-12-11, H3: two agents
// in one folder otherwise read the same), then the folder's last segment.
// `source` says which ("name", "title" or "folder"). A prompt that asks the
// person to allow something a program wants uses sessionPermissionTitle.
function describeSessionTitle(session) {
  const name = String(session?.name || "").trim();
  if (name) return { title: name, source: "name" };
  const title = sessionAgentTitle(session);
  if (title) return { title, source: "title" };
  return { title: sessionFolderTitle(session), source: "folder" };
}

// The folder's last segment ("Terminal" without a folder, "/" for the root).
function sessionFolderTitle(session) {
  const cwd = String(session?.cwd || "").trim();
  if (!cwd) return "Terminal";
  const trimmed = cwd.replace(/\/+$/, "");
  if (!trimmed) return "/";
  const parts = trimmed.split("/");
  return parts[parts.length - 1] || trimmed;
}

// A session's name in a prompt that asks the person to allow something a
// program in that session wants (today: a program's copy to the clipboard,
// web/terminal-clipboard.js). The name a person gave, else the folder; never
// the title the program printed, because the program chose that text and
// could word it as a request of its own ("allow DeckTerm to read ~/.ssh?").
// System notifications follow the same idea and keep the folder.
function sessionPermissionTitle(session) {
  return (
    cleanPermissionLabel(session?.name) ||
    cleanPermissionLabel(sessionFolderTitle(session)) ||
    "Terminal"
  );
}

// The folder's name is chosen by whatever made the folder, and a program in
// the terminal can make and enter one named with a line break, a direction
// override or an invisible character, so the prompt could read as two lines
// or show its words in another order (review of the night's work, finding
// 4). The same rule the server applies to an agent's title
// (backend/agent-title.ts): control characters and line breaks become one
// space, invisible formatting characters (direction overrides and isolates,
// zero-width characters, the byte-order mark) and every other character
// Unicode lets a renderer draw as nothing go, spaces are folded, and a long
// name ends with an ellipsis. The cap is the one the copy prompt draws
// (web/terminal-clipboard.js), so that prompt never cuts the name again.
const PERMISSION_LABEL_SPACE_RE = /[\p{Cc}\u2028\u2029]/gu;
const PERMISSION_LABEL_INVISIBLE_RE =
  /[\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;
const PERMISSION_LABEL_MAX_CHARS = 40;

function cleanPermissionLabel(value) {
  const text = String(value ?? "")
    .replace(PERMISSION_LABEL_SPACE_RE, " ")
    .replace(PERMISSION_LABEL_INVISIBLE_RE, "")
    .replace(/\s+/gu, " ")
    .trim();
  const chars = Array.from(text);
  if (chars.length <= PERMISSION_LABEL_MAX_CHARS) return text;
  return chars.slice(0, PERMISSION_LABEL_MAX_CHARS - 1).join("").trimEnd() + "…";
}

function sessionDisplayTitle(session) {
  return describeSessionTitle(session).title;
}

function formatActivityAge(ageMs) {
  const age = Number(ageMs);
  if (!Number.isFinite(age) || age < 0) return "";
  if (age < 60_000) return "just now";
  const minutes = Math.floor(age / 60_000);
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours} h ago`;
  return `${Math.floor(hours / 24)} d ago`;
}

function sessionActivityAt(session) {
  const live = Number(session?.lastActivityAt);
  if (Number.isFinite(live) && live > 0) return live;
  const updated = Date.parse(session?.updatedAt || "");
  if (Number.isFinite(updated)) return updated;
  const created = Number(session?.createdAt);
  return Number.isFinite(created) && created > 0 ? created : 0;
}

// The Sessions list order is the Agents overview order (web/agent-overview.js,
// design 2.4): needs you > done (unseen) > working > idle > no agent > ended.
// Resolved at call time: agent-overview.js is a separate classic script.
function resolveAgentOverview() {
  if (typeof window !== "undefined" && window.AgentOverview) {
    return window.AgentOverview;
  }
  if (typeof require === "function") {
    try {
      return require("./agent-overview.js");
    } catch {
      return null;
    }
  }
  return null;
}

function orderSessionsForPanel(sessions, seenMap, options = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const overview = resolveAgentOverview();
  if (!overview?.orderSessions) return [...list];
  return overview.orderSessions(list, seenMap || {}, options);
}

// --- Toast descriptions (rendered by web/toast-service.js) ------------------

const TASK_TOAST_COPY = {
  complete: { kind: "success", verb: "completed" },
  failed: { kind: "error", verb: "failed" },
  "needs-user": { kind: "warning", verb: "needs your input" },
};

/** Toast model for a task status transition (see diffTaskTransitions). */
function describeTaskTransitionToast(transition) {
  const copy = TASK_TOAST_COPY[transition?.to] || TASK_TOAST_COPY["needs-user"];
  const title =
    typeof transition?.title === "string" && transition.title.trim()
      ? transition.title.trim()
      : "Untitled task";
  return {
    key: `task:${transition?.id || title}`,
    kind: copy.kind,
    title: `Task ${copy.verb}`,
    body: title,
  };
}

const ATTENTION_TOAST_COPY = {
  "needs-input": { kind: "warning", title: "Needs your input" },
  error: { kind: "error", title: "Agent reported an error" },
  done: { kind: "success", title: "Agent finished" },
  info: { kind: "info", title: "Notification" },
};

/**
 * Whether a fresh agent notification deserves an in-page toast. Hidden tabs
 * use the system notification path instead; the session you are looking at
 * already shows its own output, so only a prompt waiting for you toasts there,
 * and not even that while the session's "needs you" card shows on this page
 * (cardShown, look polish B): the card is the signal there.
 */
function shouldToastAttention(
  attention,
  { pageVisible = true, isActiveVisible = false, cardShown = false } = {},
) {
  const kind = attention?.kind;
  if (!Object.prototype.hasOwnProperty.call(ATTENTION_TOAST_COPY, kind)) {
    return false;
  }
  if (!pageVisible) return false;
  if (kind === "needs-input") return !cardShown;
  return !isActiveVisible;
}

/**
 * Look polish B: a "Needs your input" toast lasts only while its session
 * still waits for an answer. The page keeps one entry per session whose toast
 * is up: { waited }, true once the session was seen waiting (the agent's
 * status "blocked") since the toast came. On every refresh of the session
 * list, and when the "needs you" card appears, this decides whether the toast
 * stays (keep) and what the page keeps next (entry):
 *   - the session has no tab on this page any more, or it is the session in
 *     view and its "needs you" card shows (the card is the signal there):
 *     the toast goes;
 *   - the agent waits ("blocked"): it stays, and the session counts as seen
 *     waiting;
 *   - the session was seen waiting and does not wait any more (someone
 *     answered, on this device or another, or the agent stopped): it goes;
 *   - not seen waiting yet (the notice can arrive before the agent's screen
 *     shows the question) or the agent's status is not known (null): it
 *     stays and runs its own time, as before.
 * Sounds and push notifications are not decided here.
 */
function planNeedsInputToast(
  entry,
  { agentStatus = null, cardShown = false, present = true } = {},
) {
  if (!entry || typeof entry !== "object") return { keep: false, entry: null };
  if (!present || cardShown) return { keep: false, entry: null };
  if (agentStatus === "blocked") {
    return { keep: true, entry: { ...entry, waited: true } };
  }
  if (entry.waited) return { keep: false, entry: null };
  return { keep: true, entry };
}

/** Toast model for an agent notification on session `sessionId`. */
function describeAttentionToast(attention, { sessionId = "", label = "" } = {}) {
  const copy = ATTENTION_TOAST_COPY[attention?.kind] || ATTENTION_TOAST_COPY.info;
  const detail = [attention?.title, attention?.body]
    .map((part) => (typeof part === "string" ? part.trim() : ""))
    .filter(Boolean)
    .join(" — ");
  const where = typeof label === "string" ? label.trim() : "";
  return {
    key: `attention:${sessionId}`,
    kind: copy.kind,
    title: where ? `${where}: ${copy.title}` : copy.title,
    body: detail,
  };
}

const TaskSignals = {
  RUNNING_STATUSES,
  taskActionAvailability,
  shouldFetchTasks,
  followTaskChecks,
  computeTaskSignals,
  diffTaskTransitions,
  ATTENTION_SEEN_STORAGE_KEY,
  attentionSeq,
  hasUnseenAttention,
  topAttentionKind,
  countUnseenAttention,
  newAttentionSince,
  parseSeenMap,
  pruneSeenMap,
  normalizeProgress,
  sessionDisplayTitle,
  sessionAgentTitle,
  describeSessionTitle,
  sessionPermissionTitle,
  formatActivityAge,
  sessionActivityAt,
  orderSessionsForPanel,
  describeTaskTransitionToast,
  shouldToastAttention,
  planNeedsInputToast,
  describeAttentionToast,
};

if (typeof window !== "undefined") {
  window.TaskSignals = TaskSignals;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = TaskSignals;
}

if (typeof exports !== "undefined") {
  exports.RUNNING_STATUSES = RUNNING_STATUSES;
  exports.taskActionAvailability = taskActionAvailability;
  exports.shouldFetchTasks = shouldFetchTasks;
  exports.followTaskChecks = followTaskChecks;
  exports.computeTaskSignals = computeTaskSignals;
  exports.diffTaskTransitions = diffTaskTransitions;
  exports.ATTENTION_SEEN_STORAGE_KEY = ATTENTION_SEEN_STORAGE_KEY;
  exports.attentionSeq = attentionSeq;
  exports.hasUnseenAttention = hasUnseenAttention;
  exports.topAttentionKind = topAttentionKind;
  exports.countUnseenAttention = countUnseenAttention;
  exports.newAttentionSince = newAttentionSince;
  exports.parseSeenMap = parseSeenMap;
  exports.pruneSeenMap = pruneSeenMap;
  exports.normalizeProgress = normalizeProgress;
  exports.sessionDisplayTitle = sessionDisplayTitle;
  exports.sessionAgentTitle = sessionAgentTitle;
  exports.describeSessionTitle = describeSessionTitle;
  exports.sessionPermissionTitle = sessionPermissionTitle;
  exports.formatActivityAge = formatActivityAge;
  exports.sessionActivityAt = sessionActivityAt;
  exports.orderSessionsForPanel = orderSessionsForPanel;
  exports.describeTaskTransitionToast = describeTaskTransitionToast;
  exports.shouldToastAttention = shouldToastAttention;
  exports.planNeedsInputToast = planNeedsInputToast;
  exports.describeAttentionToast = describeAttentionToast;
}
