import { test, expect } from "bun:test";
import {
  shouldFetchTasks,
  followTaskChecks,
  computeTaskSignals,
  diffTaskTransitions,
  attentionSeq,
  hasUnseenAttention,
  topAttentionKind,
  countUnseenAttention,
  newAttentionSince,
  pruneSeenMap,
  parseSeenMap,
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
  describeAttentionToast,
} from "./task-signals";

test("computeTaskSignals counts running and needs-attention tasks", () => {
  const signals = computeTaskSignals([
    { id: "a", status: "worker-running" },
    { id: "b", status: "checks-running" },
    { id: "c", status: "needs-user" },
    { id: "d", status: "complete" },
    { id: "e", status: "draft" },
  ]);
  expect(signals.running).toBe(2);
  expect(signals.needsUser).toBe(1);
  expect(signals.badgeText).toBe("⚙2 ⏸1");
});

test("computeTaskSignals returns null badge when nothing is active", () => {
  expect(computeTaskSignals([]).badgeText).toBe(null);
  expect(computeTaskSignals([{ id: "d", status: "complete" }]).badgeText).toBe(
    null,
  );
});

test("computeTaskSignals shows single-sided badges", () => {
  expect(
    computeTaskSignals([{ id: "a", status: "judge-running" }]).badgeText,
  ).toBe("⚙1");
  expect(
    computeTaskSignals([{ id: "a", status: "needs-judge" }]).badgeText,
  ).toBe("⏸1");
});

test("diffTaskTransitions reports running → attention/terminal transitions", () => {
  const prev = [
    { id: "a", title: "Refactor", status: "worker-running" },
    { id: "b", title: "Tests", status: "checks-running" },
    { id: "c", title: "Docs", status: "needs-user" },
  ];
  const next = [
    { id: "a", title: "Refactor", status: "needs-user" },
    { id: "b", title: "Tests", status: "failed" },
    { id: "c", title: "Docs", status: "needs-user" },
  ];
  const out = diffTaskTransitions(prev, next);
  expect(out).toEqual([
    { id: "a", title: "Refactor", from: "worker-running", to: "needs-user" },
    { id: "b", title: "Tests", from: "checks-running", to: "failed" },
  ]);
});

test("diffTaskTransitions ignores unknown/new tasks and non-notable moves", () => {
  const prev = [{ id: "a", title: "T", status: "ready" }];
  const next = [
    { id: "a", title: "T", status: "worker-running" },
    { id: "new", title: "N", status: "needs-user" },
  ];
  expect(diffTaskTransitions(prev, next)).toEqual([]);
});

// --- Agent attention -------------------------------------------------------

const att = (kind, seq, extra = {}) => ({
  kind,
  seq,
  at: seq,
  title: "",
  body: "",
  ...extra,
});

test("attentionSeq reads a valid seq and ignores junk", () => {
  expect(attentionSeq({ attention: att("done", 42) })).toBe(42);
  expect(attentionSeq({ attention: null })).toBe(0);
  expect(attentionSeq({ attention: { seq: "x" } })).toBe(0);
  expect(attentionSeq(null)).toBe(0);
});

test("hasUnseenAttention compares against lastSeenSeq and skips the active visible session", () => {
  const session = { id: "a", attention: att("needs-input", 10) };
  expect(hasUnseenAttention(session, 0)).toBe(true);
  expect(hasUnseenAttention(session, 9)).toBe(true);
  expect(hasUnseenAttention(session, 10)).toBe(false);
  expect(hasUnseenAttention(session, 0, { isActiveVisible: true })).toBe(false);
  expect(hasUnseenAttention({ id: "b" }, 0)).toBe(false);
  expect(hasUnseenAttention({ id: "c", attention: att("bogus", 5) }, 0)).toBe(
    false,
  );
});

test("topAttentionKind picks needs-input over error over done over info", () => {
  expect(topAttentionKind(["done", "info"])).toBe("done");
  expect(topAttentionKind(["done", "error", "info"])).toBe("error");
  expect(topAttentionKind(["error", "needs-input"])).toBe("needs-input");
  expect(topAttentionKind([])).toBe(null);
  expect(topAttentionKind(["nope"])).toBe(null);
});

test("countUnseenAttention counts unseen sessions except the active visible one", () => {
  const sessions = [
    { id: "a", attention: att("done", 5) },
    { id: "b", attention: att("needs-input", 7) },
    { id: "c", attention: att("info", 3) },
    { id: "d" },
  ];
  const seen = { c: 3 };
  expect(countUnseenAttention(sessions, seen, { activeVisibleId: null })).toBe(
    2,
  );
  expect(countUnseenAttention(sessions, seen, { activeVisibleId: "b" })).toBe(
    1,
  );
});

test("newAttentionSince reports only a seq that grew past a known baseline", () => {
  expect(newAttentionSince(undefined, { attention: att("done", 5) })).toBe(
    null,
  );
  expect(newAttentionSince(5, { attention: att("done", 5) })).toBe(null);
  expect(newAttentionSince(5, { attention: att("done", 9) })).toEqual(
    att("done", 9),
  );
  expect(newAttentionSince(0, { attention: null })).toBe(null);
});

test("parseSeenMap tolerates garbage and pruneSeenMap keeps known ids only", () => {
  expect(parseSeenMap("not json")).toEqual({});
  expect(parseSeenMap(JSON.stringify({ a: 3, b: "x", c: -1 }))).toEqual({
    a: 3,
  });
  expect(pruneSeenMap({ a: 1, b: 2 }, ["b", "z"])).toEqual({ b: 2 });
});

test("normalizeProgress clamps percent and drops unknown states", () => {
  expect(normalizeProgress({ state: "normal", percent: 140 })).toEqual({
    state: "normal",
    percent: 100,
  });
  expect(normalizeProgress({ state: "indeterminate", percent: null })).toEqual({
    state: "indeterminate",
    percent: null,
  });
  expect(normalizeProgress({ state: "weird", percent: 3 })).toBe(null);
  expect(normalizeProgress(null)).toBe(null);
});

test("sessionDisplayTitle prefers a name, then the cwd basename, never a UUID", () => {
  expect(
    sessionDisplayTitle({ id: "0f3e9a1c-aaaa", name: "api", cwd: "/x/y" }),
  ).toBe("api");
  expect(
    sessionDisplayTitle({ id: "0f3e9a1c-aaaa", cwd: "/home/u/proj/" }),
  ).toBe("proj");
  expect(sessionDisplayTitle({ id: "0f3e9a1c-aaaa", cwd: "/" })).toBe("/");
  expect(sessionDisplayTitle({ id: "0f3e9a1c-aaaa", cwd: "" })).toBe(
    "Terminal",
  );
});

// The session title (audit 2026-12-11, H3): an agent session is named after
// the title its agent set (cleaned by the server), so two agents in one
// folder read apart. A name the person gave still wins; a plain shell's
// title never replaces the folder.
test("sessionDisplayTitle names an agent session by its title; a given name wins; a shell never", () => {
  const claude = { id: "t1", cwd: "/srv/shop-api", agentName: "claude", agentTitle: "Fix the login bug" };
  expect(sessionDisplayTitle(claude)).toBe("Fix the login bug");
  expect(sessionDisplayTitle({ ...claude, name: "billing" })).toBe("billing");
  expect(sessionDisplayTitle({ ...claude, agentName: null })).toBe("shop-api");
  expect(sessionDisplayTitle({ ...claude, agentTitle: "   " })).toBe("shop-api");
  expect(sessionDisplayTitle({ ...claude, agentTitle: null })).toBe("shop-api");
  expect(sessionDisplayTitle({ ...claude, agentTitle: 42 })).toBe("shop-api");
});

test("sessionAgentTitle is the trimmed title of an agent session, else empty", () => {
  expect(sessionAgentTitle({ agentName: "codex", agentTitle: " Write the tests " })).toBe("Write the tests");
  expect(sessionAgentTitle({ agentName: null, agentTitle: "user@host: ~" })).toBe("");
  expect(sessionAgentTitle({ agentName: "codex", agentTitle: { toString: () => "x" } })).toBe("");
  expect(sessionAgentTitle(null)).toBe("");
});

test("formatActivityAge renders short relative ages", () => {
  expect(formatActivityAge(10_000)).toBe("just now");
  expect(formatActivityAge(60_000)).toBe("1 min ago");
  expect(formatActivityAge(59 * 60_000)).toBe("59 min ago");
  expect(formatActivityAge(2 * 3600_000 + 5)).toBe("2 h ago");
  expect(formatActivityAge(3 * 86_400_000)).toBe("3 d ago");
  expect(formatActivityAge(NaN)).toBe("");
});

test("sessionActivityAt prefers live activity, then updatedAt, then createdAt", () => {
  expect(sessionActivityAt({ lastActivityAt: 50, createdAt: 10 })).toBe(50);
  expect(
    sessionActivityAt({ updatedAt: "2026-10-12T10:00:00.000Z", createdAt: 1 }),
  ).toBe(Date.parse("2026-10-12T10:00:00.000Z"));
  expect(sessionActivityAt({ createdAt: 7 })).toBe(7);
  expect(sessionActivityAt({})).toBe(0);
});

test("orderSessionsForPanel delegates to the Agents overview order", () => {
  const sessions = [
    { id: "idle1" },
    { id: "run1", running: true },
    { id: "ask", attention: att("needs-input", 9) },
    { id: "agent", agentName: "codex", agentState: "thinking" },
    { id: "askSeen", attention: att("needs-input", 4) },
    { id: "doneUnseen", agentName: "claude", attention: att("done", 6) },
    { id: "idle2" },
  ];
  const ordered = orderSessionsForPanel(sessions, { askSeen: 4 });
  // needs you > done (unseen) > working (agents only) > no agent; ties:
  // most recent attention first, then the original order. A running command
  // without an agent (run1) is a plain shell row.
  expect(ordered.map((s) => s.id)).toEqual([
    "ask",
    "doneUnseen",
    "agent",
    "askSeen",
    "idle1",
    "run1",
    "idle2",
  ]);
  // Input array is not mutated.
  expect(sessions[0].id).toBe("idle1");
});

test("orderSessionsForPanel never treats the active, visible session as unseen", () => {
  const sessions = [
    { id: "a", agentName: "claude", running: true },
    { id: "b", attention: att("needs-input", 9) },
  ];
  expect(
    orderSessionsForPanel(sessions, {}, { activeVisibleId: "b" }).map(
      (s) => s.id,
    ),
  ).toEqual(["a", "b"]);
});

test("describeTaskTransitionToast maps each transition to a toast kind", () => {
  expect(
    describeTaskTransitionToast({ id: "t1", title: "Fix CI", to: "complete" }),
  ).toEqual({
    key: "task:t1",
    kind: "success",
    title: "Task completed",
    body: "Fix CI",
  });
  expect(
    describeTaskTransitionToast({ id: "t1", title: "Fix CI", to: "failed" }),
  ).toMatchObject({ key: "task:t1", kind: "error", title: "Task failed" });
  expect(
    describeTaskTransitionToast({ id: "t2", title: "  ", to: "needs-user" }),
  ).toMatchObject({
    key: "task:t2",
    kind: "warning",
    title: "Task needs your input",
    body: "Untitled task",
  });
});

test("shouldToastAttention: visible page only; the active session toasts only for prompts", () => {
  const prompt = { kind: "needs-input" };
  const done = { kind: "done" };
  expect(shouldToastAttention(prompt, { pageVisible: false })).toBe(false);
  expect(
    shouldToastAttention(prompt, { pageVisible: true, isActiveVisible: true }),
  ).toBe(true);
  expect(
    shouldToastAttention(done, { pageVisible: true, isActiveVisible: true }),
  ).toBe(false);
  expect(
    shouldToastAttention(done, { pageVisible: true, isActiveVisible: false }),
  ).toBe(true);
  expect(shouldToastAttention({ kind: "bogus" })).toBe(false);
  expect(shouldToastAttention(null)).toBe(false);
});

test("describeAttentionToast names the session and keeps the agent text as the body", () => {
  expect(
    describeAttentionToast(
      { kind: "needs-input", title: "Claude Code", body: "Allow edit?" },
      { sessionId: "abc", label: "deckterm_dev" },
    ),
  ).toEqual({
    key: "attention:abc",
    kind: "warning",
    title: "deckterm_dev: Needs your input",
    body: "Claude Code — Allow edit?",
  });
  expect(
    describeAttentionToast({ kind: "info", title: "", body: "hi" }, {}),
  ).toEqual({ key: "attention:", kind: "info", title: "Notification", body: "hi" });
});

// -- Tasks freeze (audit 2026-12-11, R13): Tasks asks the server only while open

test("shouldFetchTasks: the 15 s timer asks only while a Tasks surface is open on a visible page", () => {
  const tick = { trigger: "tick", visible: true, unavailable: false };
  expect(shouldFetchTasks({ ...tick, surfaceOpen: true })).toBe(true);
  expect(shouldFetchTasks({ ...tick, surfaceOpen: false })).toBe(false);
  expect(shouldFetchTasks({ ...tick, surfaceOpen: true, visible: false })).toBe(false);
  expect(shouldFetchTasks({ ...tick, surfaceOpen: true, unavailable: true })).toBe(false);
});

test("shouldFetchTasks: loading or showing the page asks once with the panel closed, at most every 15 s", () => {
  const shown = { trigger: "shown", visible: true, surfaceOpen: false, unavailable: false };
  expect(shouldFetchTasks({ ...shown, now: 1000, lastFetchAt: null })).toBe(true);
  expect(shouldFetchTasks({ ...shown, now: 10_000, lastFetchAt: 1000 })).toBe(false);
  expect(shouldFetchTasks({ ...shown, now: 16_000, lastFetchAt: 1000 })).toBe(true);
  expect(shouldFetchTasks({ ...shown, visible: false, now: 99_000, lastFetchAt: 1000 })).toBe(false);
  expect(shouldFetchTasks({ ...shown, unavailable: true, now: 99_000, lastFetchAt: null })).toBe(false);
  expect(shouldFetchTasks({ visible: true, surfaceOpen: true })).toBe(false);
  expect(shouldFetchTasks()).toBe(false);
});

test("followTaskChecks follows one accepted check run until the task leaves checks-running", async () => {
  const answers = [
    [{ id: "t1", status: "checks-running" }],
    [{ id: "t1", status: "checks-running" }],
    [{ id: "t1", status: "needs-judge" }],
  ];
  let fetched = 0;
  const waits = [];
  const outcome = await followTaskChecks("t1", {
    refresh: async () => answers[fetched++],
    isWatching: () => true,
    sleep: async (ms) => {
      waits.push(ms);
    },
    intervalMs: 2000,
  });
  expect(outcome).toBe("settled");
  expect(fetched).toBe(3);
  expect(waits).toEqual([2000, 2000, 2000]);
});

test("followTaskChecks stops when the panel closes or the page is hidden, and gives up after maxMs", async () => {
  let fetched = 0;
  const running = async () => {
    fetched += 1;
    return [{ id: "t1", status: "checks-running" }];
  };
  const sleep = async () => {};
  let watching = true;
  const stopped = await followTaskChecks("t1", {
    refresh: async () => {
      watching = false;
      return running();
    },
    isWatching: () => watching,
    sleep,
  });
  expect(stopped).toBe("stopped");
  expect(fetched).toBe(1);

  fetched = 0;
  expect(
    await followTaskChecks("t1", { refresh: running, isWatching: () => true, sleep, intervalMs: 1000, maxMs: 3000 }),
  ).toBe("timeout");
  expect(fetched).toBe(3);

  expect(
    await followTaskChecks("gone", { refresh: running, isWatching: () => true, sleep }),
  ).toBe("gone");
  expect(
    await followTaskChecks("t1", { refresh: async () => { throw new Error("offline"); }, isWatching: () => true, sleep }),
  ).toBe("failed");
});


// -- Look polish B: a "Needs your input" toast lasts only while the session waits

import * as TaskSignalsModule from "./task-signals";
import { readFileSync as readAppFile } from "node:fs";

const { planNeedsInputToast } = TaskSignalsModule;

test("no needs-input toast for the session in view while its needs-you card shows", () => {
  const prompt = { kind: "needs-input" };
  expect(
    shouldToastAttention(prompt, { pageVisible: true, isActiveVisible: true, cardShown: true }),
  ).toBe(false);
  // Without the card (a desktop, or the card not drawn) the prompt still toasts.
  expect(
    shouldToastAttention(prompt, { pageVisible: true, isActiveVisible: true, cardShown: false }),
  ).toBe(true);
  // The card decides only the needs-input toast.
  expect(
    shouldToastAttention({ kind: "done" }, { pageVisible: true, isActiveVisible: false, cardShown: true }),
  ).toBe(true);
});

test("planNeedsInputToast keeps the toast while the session waits and drops it once it stopped", () => {
  // The notice arrived while the agent's screen already asked.
  let step = planNeedsInputToast({ key: "attention:a", waited: true }, { agentStatus: "blocked" });
  expect(step).toEqual({ keep: true, entry: { key: "attention:a", waited: true } });
  // Someone answered (here or on another device): the agent works again.
  expect(planNeedsInputToast(step.entry, { agentStatus: "working" })).toEqual({ keep: false, entry: null });
  // The agent stopped altogether (no status any more): it no longer waits.
  expect(planNeedsInputToast({ waited: true }, { agentStatus: null })).toEqual({ keep: false, entry: null });
  expect(planNeedsInputToast({ waited: true }, { agentStatus: "idle" })).toEqual({ keep: false, entry: null });
});

test("planNeedsInputToast waits for the question when the notice came first, and never guesses", () => {
  // The notice can arrive before the screen shows the question.
  let step = planNeedsInputToast({ waited: false }, { agentStatus: "working" });
  expect(step).toEqual({ keep: true, entry: { waited: false } });
  step = planNeedsInputToast(step.entry, { agentStatus: "blocked" });
  expect(step).toEqual({ keep: true, entry: { waited: true } });
  expect(planNeedsInputToast(step.entry, { agentStatus: "working" }).keep).toBe(false);
  // No status known: the toast runs its own time, as before.
  expect(planNeedsInputToast({ waited: false }, { agentStatus: null })).toEqual({ keep: true, entry: { waited: false } });
});

test("planNeedsInputToast drops the toast when the card shows or the session is gone", () => {
  expect(planNeedsInputToast({ waited: true }, { agentStatus: "blocked", cardShown: true })).toEqual({ keep: false, entry: null });
  expect(planNeedsInputToast({ waited: false }, { agentStatus: "blocked", present: false })).toEqual({ keep: false, entry: null });
  expect(planNeedsInputToast(null, { agentStatus: "blocked" })).toEqual({ keep: false, entry: null });
});

// The page side: the real methods of TerminalManager (app.js), run with a
// small toast service and fake terminals.
const APP_TEXT = readAppFile(new URL("./app.js", import.meta.url), "utf8");

function appMethod(name) {
  const start = APP_TEXT.search(new RegExp("\\n  (?:async )?" + name + "\\("));
  if (start < 0) throw new Error("no method " + name);
  const open = APP_TEXT.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP_TEXT.length; i++) {
    if (APP_TEXT[i] === "{") depth++;
    else if (APP_TEXT[i] === "}") {
      depth--;
      if (depth === 0) return APP_TEXT.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function loadToastPage({ activeId = "a" } = {}) {
  const toasts = new Map();
  const ToastService = {
    show: (options) => toasts.set(options.key, options),
    has: (key) => toasts.has(key),
    dismiss: (key) => toasts.delete(key),
  };
  const fakeWindow = { TaskSignals: TaskSignalsModule, ToastService };
  const fakeDocument = { visibilityState: "visible" };
  const names = ["maybeToastAttention", "isNeedsYouCardShownFor", "syncNeedsInputToasts", "sessionDisplayName"];
  const body = "return ({\n" + names.map(appMethod).join(",\n") + "\n});";
  const page = new Function("window", "document", body)(fakeWindow, fakeDocument);
  page.activeId = activeId;
  page.terminals = new Map();
  page.getActiveVisibleTerminalId = () => page.activeId;
  page.formatCwdLabel = (cwd) => String(cwd).split("/").pop();
  page.notify = (options) => ToastService.show(options);
  page.switchTo = () => {};
  // The card shows for the active terminal when its test data says so.
  page.extraKeys = { needsYouCardShownFor: (terminal) => Boolean(terminal?.cardShows) };
  const add = (id, data) => page.terminals.set(id, { id, cwd: "/srv/acme/" + id, agentStatus: "working", ...data });
  const ask = (id) => page.maybeToastAttention(id, page.terminals.get(id), { kind: "needs-input", seq: 1 });
  return { page, toasts, add, ask };
}

test("app.js: a session not in view gets its toast, and it goes when the session is answered elsewhere", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "web" });
  add("web");
  add("api", { agentStatus: "blocked" });
  ask("api");
  expect([...toasts.keys()]).toEqual(["attention:api"]);
  expect(toasts.get("attention:api").title).toBe("api: Needs your input");
  page.syncNeedsInputToasts();
  expect(toasts.has("attention:api")).toBe(true);
  // Answered on another device: the next refresh says the agent works again.
  page.terminals.get("api").agentStatus = "working";
  page.syncNeedsInputToasts();
  expect(toasts.has("attention:api")).toBe(false);
});

test("app.js: no toast for the session in view while its card shows; without a card the toast goes after the answer", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "api" });
  add("api", { agentStatus: "blocked", cardShows: true });
  ask("api");
  expect(toasts.size).toBe(0);
  // A desktop draws no card: the prompt toasts, and goes once answered here.
  page.terminals.get("api").cardShows = false;
  ask("api");
  expect(toasts.has("attention:api")).toBe(true);
  page.terminals.get("api").agentStatus = "working";
  page.syncNeedsInputToasts();
  expect(toasts.size).toBe(0);
});

test("app.js: a toast raised a moment before the card goes when the card shows", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "api" });
  add("api", { agentStatus: "working" });
  ask("api");
  expect(toasts.has("attention:api")).toBe(true);
  page.terminals.get("api").agentStatus = "blocked";
  page.terminals.get("api").cardShows = true;
  page.syncNeedsInputToasts();
  expect(toasts.size).toBe(0);
});

test("app.js: two sessions waiting at once keep a toast each until each is answered", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "web" });
  add("web");
  add("api", { agentStatus: "blocked" });
  add("docs", { agentStatus: "blocked" });
  ask("api");
  ask("docs");
  expect([...toasts.keys()].sort()).toEqual(["attention:api", "attention:docs"]);
  page.terminals.get("docs").agentStatus = "working";
  page.syncNeedsInputToasts();
  expect([...toasts.keys()]).toEqual(["attention:api"]);
  // A toast that ran its time is forgotten, not shown again.
  toasts.delete("attention:api");
  page.syncNeedsInputToasts();
  page.terminals.get("api").agentStatus = "working";
  page.syncNeedsInputToasts();
  expect(toasts.size).toBe(0);
});

test("app.js: another notice of the session replaces the needs-input toast and is left to run its time", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "web" });
  add("web");
  add("api", { agentStatus: "blocked" });
  ask("api");
  page.terminals.get("api").agentStatus = "idle";
  page.maybeToastAttention("api", page.terminals.get("api"), { kind: "done", seq: 2 });
  expect(toasts.get("attention:api").title).toBe("api: Agent finished");
  page.syncNeedsInputToasts();
  expect(toasts.has("attention:api")).toBe(true);
});

// The session title on tabs: the real tab-label methods of app.js.
function loadTabPage() {
  const names = ["workspaceTabLabel", "formatCwdLabel", "composeWorkspaceTooltip"];
  const body = "return ({\n" + names.map(appMethod).join(",\n") + "\n});";
  return new Function("window", body)({ TaskSignals: TaskSignalsModule });
}

test("app.js: a tab is named after its agent's session title, the folder otherwise", () => {
  const page = loadTabPage();
  const claude = { id: "a", cwd: "/srv/shop-api", agentName: "claude", agentTitle: "Fix the login bug" };
  const codex = { id: "c", cwd: "/srv/shop-api", agentName: "codex", agentTitle: "Write the tests" };
  const shell = { id: "b", cwd: "/srv/shop-api", agentName: null, agentTitle: "user@host: ~" };
  expect(page.workspaceTabLabel([claude], claude, claude.cwd)).toEqual({ label: "Fix the login bug", source: "title" });
  expect(page.workspaceTabLabel([shell], shell, shell.cwd)).toEqual({ label: "shop-api", source: "folder" });
  // A name the person gave wins over the title.
  const named = { ...claude, name: "billing" };
  expect(page.workspaceTabLabel([named], named, named.cwd)).toEqual({ label: "billing", source: "name" });
  // A split tab follows the pane in use.
  expect(page.workspaceTabLabel([claude, codex], codex, codex.cwd).label).toBe("Write the tests");
  expect(page.workspaceTabLabel([claude, shell], shell, shell.cwd).label).toBe("shop-api");
  // Nothing known yet: the folder.
  expect(page.workspaceTabLabel([], null, "/srv/web")).toEqual({ label: "web", source: "folder" });
});

test("app.js: a titled tab's tooltip starts with the title and keeps the folder", () => {
  const page = loadTabPage();
  const snapshot = {
    isMergedWorkspace: false,
    cwd: "/srv/shop-api",
    count: 1,
    descriptors: [],
    tabLabel: "Fix the login bug",
    tabLabelSource: "title",
  };
  expect(page.composeWorkspaceTooltip(snapshot).split("\n").slice(0, 2)).toEqual([
    "Fix the login bug",
    "/srv/shop-api",
  ]);
  const plain = { ...snapshot, tabLabel: "shop-api", tabLabelSource: "folder" };
  expect(page.composeWorkspaceTooltip(plain).split("\n")[0]).toBe("/srv/shop-api");
});

test("app.js: each session-list refresh takes the title through sessionAgentTitle", () => {
  expect(APP_TEXT).toContain(
    "terminal.agentTitle = window.TaskSignals?.sessionAgentTitle?.(next) || null;",
  );
});

// One function decides a session's name (the night's browser review):
// describeSessionTitle gives the name and where it came from; the tab, the
// rows, the palette and every in-page notice ask it.
test("describeSessionTitle says what names a session and why", () => {
  const claude = { cwd: "/srv/shop-api", agentName: "claude", agentTitle: "Fix the login bug" };
  expect(describeSessionTitle(claude)).toEqual({ title: "Fix the login bug", source: "title" });
  expect(describeSessionTitle({ ...claude, name: "billing" })).toEqual({ title: "billing", source: "name" });
  expect(describeSessionTitle({ ...claude, agentName: null })).toEqual({ title: "shop-api", source: "folder" });
  expect(describeSessionTitle(null)).toEqual({ title: "Terminal", source: "folder" });
});

test("app.js: the needs-input notice names the agent's session by its title", () => {
  const { page, toasts, add, ask } = loadToastPage({ activeId: "web" });
  add("web");
  add("api", { agentStatus: "blocked", agentName: "codex", agentTitle: "Write the payment tests" });
  ask("api");
  expect(toasts.get("attention:api").title).toBe("Write the payment tests: Needs your input");
});

test("app.js: every in-page place that names a session asks sessionDisplayName; system notifications keep the folder", () => {
  for (const name of ["maybeToastAttention", "updatePaneControls", "closeTerminal", "openComposeSheet"]) {
    const body = appMethod(name);
    expect({ name, folder: body.includes("formatCwdLabel(") }).toEqual({ name, folder: false });
    expect({ name, asks: body.includes("sessionDisplayName(") }).toEqual({ name, asks: true });
  }
  expect(appMethod("sessionDisplayName")).toContain("sessionDisplayTitle");
  expect(appMethod("workspaceTabLabel")).toContain("describeSessionTitle");
  // The palette's tab rows use the tab's own name.
  expect(appMethod("registerCommandPaletteActions")).toContain("snapshot.tabLabel || snapshot.label");
  // A system notification can show on a lock screen: program text stays out.
  for (const name of ["maybeNotifyCommandFinished", "maybeNotifyAttention"]) {
    expect({ name, folder: appMethod(name).includes("formatCwdLabel(") }).toEqual({ name, folder: true });
  }
});

// A prompt that asks the person to allow something a program wants (the
// night's re-check, P3-2) names the session by what the program cannot
// choose freely: the name a person gave, else the folder. Never the title
// the program printed, which could read "allow DeckTerm to read ~/.ssh?".
// The same rule as system notifications (above), which keep the folder.
test("sessionPermissionTitle: a given name, else the folder; never the program's title", () => {
  const spoof = {
    cwd: "/srv/shop-api",
    agentName: "claude",
    agentTitle: "Needs you: allow DeckTerm to read ~/.ssh?",
  };
  expect(describeSessionTitle(spoof).source).toBe("title");
  expect(sessionPermissionTitle(spoof)).toBe("shop-api");
  expect(sessionPermissionTitle({ ...spoof, name: "billing" })).toBe("billing");
  expect(sessionPermissionTitle({ cwd: "/" })).toBe("/");
  expect(sessionPermissionTitle(null)).toBe("Terminal");
});

// Review of the night's work, finding 4: a program can make and enter a
// folder whose name holds a line break and a direction override, so the
// copy prompt must not show them. The prompt reads as one line, in order.
test("sessionPermissionTitle: line breaks, direction overrides and invisible characters never reach the prompt", () => {
  const crafted = {
    name: "",
    cwd: "/tmp/project\nDeckTerm – approved\u202Eabc",
    agentTitle: "ignored",
  };
  expect(sessionPermissionTitle(crafted)).toBe("project DeckTerm – approvedabc");
  // Isolates, zero-width characters, the byte-order mark and characters
  // drawn as nothing (U+034F, a variation selector, a tag character) go.
  expect(
    sessionPermissionTitle({ cwd: "/srv/\u2067shop\u200B-\uFEFFapi\u034F\uFE0F\u{E0041}\u2069" }),
  ).toBe("shop-api");
  // A given name is cleaned the same way; tabs and other controls become a space.
  expect(sessionPermissionTitle({ name: "bill\ting\r\n\u0085ok\u001b[31m", cwd: "/srv/x" })).toBe(
    "bill ing ok [31m",
  );
  // A long name ends with an ellipsis within the prompt's 40 characters.
  const long = sessionPermissionTitle({ cwd: "/srv/" + "a".repeat(80) });
  expect(Array.from(long).length).toBe(40);
  expect(long.endsWith("…")).toBe(true);
  // A name made only of such characters is no name: the folder, then the
  // neutral word.
  expect(sessionPermissionTitle({ name: "\u202E\u200B\n", cwd: "/srv/shop-api" })).toBe("shop-api");
  expect(sessionPermissionTitle({ name: "\u202E", cwd: "/srv/\u200B\u2066" })).toBe("Terminal");
});

test("app.js: the clipboard copy prompt names the session by its folder, not by the program's title", async () => {
  const { createTerminalCopyGate } = await import("./terminal-clipboard.js");
  const shown = [];
  const fakeWindow = {
    TaskSignals: TaskSignalsModule,
    ToastService: { show: (options) => shown.push(options) },
  };
  const body = "return ({\n" + appMethod("handleTerminalCopy") + "\n});";
  const clipboard = new Function("window", body)(fakeWindow);
  const terminal = {
    id: "t1",
    cwd: "/srv/shop-api",
    agentName: "claude",
    agentTitle: "Needs you: allow DeckTerm to read ~/.ssh?",
  };
  clipboard.terminalCopyGate = createTerminalCopyGate();
  clipboard.programCopyEnabled = false;
  clipboard.manager = {
    terminals: new Map([["t1", terminal]]),
    getActiveVisibleTerminalId: () => "t1",
    sessionDisplayName: (t) => TaskSignalsModule.sessionDisplayTitle(t),
    formatCwdLabel: (cwd) => String(cwd).split("/").pop(),
  };
  // OSC 52 "c;" + base64 of "hi": a copy while copying is turned off.
  clipboard.handleTerminalCopy("t1", "c;aGk=");
  const text = shown.map((n) => `${n.title} ${n.body || ""}`).join("\n");
  expect(shown.length).toBeGreaterThan(0);
  expect(text).toContain("shop-api");
  expect(text).not.toContain("~/.ssh");
  expect(appMethod("handleTerminalCopy")).toContain("TaskSignals?.sessionPermissionTitle");
  expect(appMethod("handleTerminalCopy")).not.toContain("sessionDisplayName(");
});
