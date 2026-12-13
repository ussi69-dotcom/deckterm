// Screen-rule agent status: the pure state machine (design section 1.3-1.6).
//
// Hysteresis constants are ported from herdr src/pane/agent_detection.rs:5-13
// (Apache-2.0, commit 2ecf19a; see THIRD_PARTY_NOTICES.md) and adapted to
// DeckTerm's 2 s pipe-pump tick:
// - start grace: 3 s after an agent appears, nothing is evaluated;
// - working -> idle from a rule that is not visible_idle (or no_match) waits
//   for one re-check 700 ms later; still idle commits, anything else drops it;
// - no other hold: visible idle, anything into blocked, blocked -> idle and
//   idle -> working commit at once.
//
// The clock is injected (`now`), so tests drive it without timers. The server
// owns the I/O: captures, pushes, attention and the agents_changed frame.

import type { ScreenRuleResult } from "./agent-screen-rules";
import type {
  ProgramStatusKind,
  ProgramStatusReport,
  ProgramStatusState,
} from "./program-status";

export const AGENT_START_GRACE_MS = 3_000;
export const AGENT_IDLE_HOLD_MS = 700;
/** A "done" push needs at least this much work in the finished turn. */
export const AGENT_DONE_PUSH_MIN_WORK_MS = 15_000;
/** An input push in this window (the agent's own notification) suppresses the screen push. */
export const AGENT_INPUT_PUSH_GUARD_MS = 10_000;
/** agents_changed frames: at most one per owner per this window. */
export const AGENTS_CHANGED_COALESCE_MS = 500;

export type AgentStatus = "working" | "blocked" | "idle";
export type AgentStatusAttentionSource = "screen" | "title";

// ---------------------------------------------------------------------------
// OSC 7501: the agent's own report of its status (parser:
// program-status.ts; design docs/plans/2026-12-12-agent-reported-status-design.md).
// Untrusted output like the screen: it may set the badge and raise what a
// screen rule could raise, nothing else.
// ---------------------------------------------------------------------------

/** agentStatusRule of a status that came from the agent's report. */
export const AGENT_REPORT_RULE = "osc7501";
/**
 * A report read while no agent is named waits this long for one. The pipe
 * pump and the process poll each run every 2 s, so a starting agent's first
 * report and the poll that names it are at most two ticks (plus one ps run)
 * apart.
 */
export const AGENT_EARLY_REPORT_MS = 5_000;
/** Reports in force per terminal (the specification's minimum). */
export const AGENT_REPORT_RECORDS_MAX = 64;
/**
 * The closed list of agents that report without being asked, by DeckTerm
 * agent name, with the OSC 7501 app name each reports under. Claude Code
 * reports only after the terminal answers its probe, which tmux 3.8 does not
 * (and DeckTerm never does in its place), so it is not here: a report saying
 * app=claude is not from Claude.
 */
export const AGENT_REPORT_APPS: Readonly<Record<string, string>> = Object.freeze({
  codex: "codex",
});

export type AgentReportedState = Exclude<ProgramStatusState, "clear">;

export type AgentReportRecord = {
  /** "" is the root record. */
  id: string;
  app: string | null;
  state: AgentReportedState;
  kind: ProgramStatusKind | null;
};

export type AgentStatusRecord = {
  agentName: string | null;
  /** Committed status; null when no agent runs or during the start grace. */
  status: AgentStatus | null;
  rule: string | null;
  changedAt: number | null;
  rulesVersion: string | null;
  /** Set while the start grace runs (and until the first evaluation after it). */
  graceUntil: number | null;
  /** Pending working -> idle hold. */
  hold: { since: number; recheckAt: number } | null;
  /** Start of the current working stretch. */
  workingSince: number | null;
  /** Working time accumulated in the current turn (since the last idle). */
  turnWorkMs: number;
  /** From the commit of blocked to the commit of any other status. */
  blockedEpisode: { startedAt: number; pushed: boolean } | null;
  /** OSC 7501 records in force for this agent run, newest last. Empty: the
   *  screen rules decide, as before reports existed. */
  reports: AgentReportRecord[];
  /** The latest screen-rule verdict was blocked (kept through skip and
   *  unknown): it wins over a reported working or idle. */
  screenBlocked: { rule: string; source: AgentStatusAttentionSource } | null;
  /** The latest report read while no agent was named, with its time. */
  earlyReport: { report: ProgramStatusReport; at: number } | null;
  /** What the report said when the committed status came from it. */
  reportedState: AgentReportedState | null;
  reportedKind: ProgramStatusKind | null;
};

export type AgentStatusEffect =
  | {
      type: "raise";
      kind: "needs-input" | "done";
      source: AgentStatusAttentionSource;
      rule: string;
      /**
       * The screen proved the earlier needs-input is over (blocked -> idle),
       * so this done replaces it even inside the 2 s priority window.
       */
      resolvesBlocked?: boolean;
    }
  | { type: "push"; kind: "input" | "agent" }
  /** A committed change: tell the owner's opted-in pages to refetch. */
  | { type: "nudge" }
  /** Evaluate again at this time (the working -> idle re-check). */
  | { type: "recheck"; at: number };

export type AgentStatusStep = {
  record: AgentStatusRecord;
  effects: AgentStatusEffect[];
};

export function createAgentStatusRecord(): AgentStatusRecord {
  return {
    agentName: null,
    status: null,
    rule: null,
    changedAt: null,
    rulesVersion: null,
    graceUntil: null,
    hold: null,
    workingSince: null,
    turnWorkMs: 0,
    blockedEpisode: null,
    reports: [],
    screenBlocked: null,
    earlyReport: null,
    reportedState: null,
    reportedKind: null,
  };
}

/**
 * Follows the terminal's agent. A new agent (from none or another agent)
 * resets everything and starts the grace; no agent clears everything and
 * raises nothing (the "command finished" path covers the returned prompt).
 */
export function syncAgentStatusAgent(
  record: AgentStatusRecord,
  agentName: string | null,
  now: number,
  { lastInputPushAt = null }: { lastInputPushAt?: number | null } = {},
): AgentStatusStep {
  if (record.agentName === agentName) return { record, effects: [] };
  const next = createAgentStatusRecord();
  next.agentName = agentName;
  next.graceUntil = agentName ? now + AGENT_START_GRACE_MS : null;
  // The page shows the status, so a cleared status is a change it must see.
  // A changed rule alone is not: the next poll carries it.
  const effects: AgentStatusEffect[] =
    record.status !== null ? [{ type: "nudge" }] : [];
  // OSC 7501: a report read while no agent was named belongs to the agent
  // named now if it comes within AGENT_EARLY_REPORT_MS and names that agent
  // (applyAgentStatusReport checks the name). Never across two agents.
  const early = record.agentName === null ? record.earlyReport : null;
  if (
    agentName &&
    early &&
    now - early.at >= 0 &&
    now - early.at <= AGENT_EARLY_REPORT_MS
  ) {
    const step = applyAgentStatusReport(next, early.report, {
      now,
      lastInputPushAt,
    });
    return { record: step.record, effects: [...effects, ...step.effects] };
  }
  return { record: next, effects };
}

/**
 * Whether the pump should take a capture now. `outputSeen` is true when the
 * pane printed something since the last evaluation; an unchanged screen cannot
 * change the result unless a grace or a hold is pending.
 */
export function agentStatusNeedsEvaluation(
  record: AgentStatusRecord,
  { now, outputSeen }: { now: number; outputSeen: boolean },
): boolean {
  if (!record.agentName) return false;
  if (record.graceUntil !== null) return now >= record.graceUntil;
  if (record.hold) return outputSeen || now >= record.hold.recheckAt;
  return outputSeen;
}

function attentionSource(result: ScreenRuleResult): AgentStatusAttentionSource {
  return result.region === "osc_title" ? "title" : "screen";
}

/** Applies one rule evaluation. */
export function applyAgentStatusEvaluation(
  record: AgentStatusRecord,
  result: ScreenRuleResult,
  {
    now,
    lastInputPushAt = null,
  }: { now: number; lastInputPushAt?: number | null },
): AgentStatusStep {
  if (!record.agentName) return { record, effects: [] };
  if (record.graceUntil !== null && now < record.graceUntil) {
    return { record, effects: [] };
  }
  const next: AgentStatusRecord = {
    ...record,
    graceUntil: null,
    rulesVersion: result.manifestVersion,
  };
  const effects: AgentStatusEffect[] = [];

  // skip_state_update (and an unknown state) keeps the committed status and
  // rule. It is not idle, so a pending hold is dropped.
  if (result.skip || result.state === "unknown") {
    next.hold = null;
    return { record: next, effects };
  }

  next.screenBlocked =
    result.state === "blocked"
      ? { rule: result.ruleId, source: attentionSource(result) }
      : null;
  // OSC 7501: while a report is in force it decides between working and
  // idle; only the screen's blocked still counts (settleReportedStatus).
  if (next.reports.length > 0) {
    next.hold = null;
    return settleReportedStatus(next, record.status, {
      now,
      lastInputPushAt,
      effects,
    });
  }

  const previous = record.status;
  const target = result.state;

  if (previous === "working" && target === "idle" && !result.visibleIdle) {
    if (!next.hold) {
      const recheckAt = now + AGENT_IDLE_HOLD_MS;
      next.hold = { since: now, recheckAt };
      effects.push({ type: "recheck", at: recheckAt });
      return { record: next, effects };
    }
    if (now < next.hold.recheckAt) return { record: next, effects };
    // The re-check is still idle: commit below.
  }
  next.hold = null;
  next.reportedState = null;
  next.reportedKind = null;
  commitStatus(next, previous, target, {
    rule: result.ruleId,
    source: attentionSource(result),
    now,
    lastInputPushAt,
    effects,
  });
  return { record: next, effects };
}

/**
 * Moves `next` from `previous` to `target` with the effects of that edge
 * (shared by the screen rules and the reports): same status only updates the
 * rule; a commit nudges, raises needs-input (one push per blocked episode,
 * none within the input-push guard) or done (the push after 15 s of work).
 */
function commitStatus(
  next: AgentStatusRecord,
  previous: AgentStatus | null,
  target: AgentStatus,
  {
    rule,
    source,
    now,
    lastInputPushAt,
    effects,
  }: {
    rule: string;
    source: AgentStatusAttentionSource;
    now: number;
    lastInputPushAt: number | null;
    effects: AgentStatusEffect[];
  },
): void {
  if (previous === target) {
    next.rule = rule;
    return;
  }

  // Commit.
  if (previous === "working" && next.workingSince !== null) {
    next.turnWorkMs += Math.max(0, now - next.workingSince);
    next.workingSince = null;
  }
  if (target === "working") next.workingSince = now;
  next.status = target;
  next.rule = rule;
  next.changedAt = now;
  effects.push({ type: "nudge" });

  if (previous === "blocked") next.blockedEpisode = null;

  if (target === "blocked") {
    effects.push({
      type: "raise",
      kind: "needs-input",
      source,
      rule,
    });
    const recentInputPush =
      lastInputPushAt !== null &&
      now - lastInputPushAt >= 0 &&
      now - lastInputPushAt < AGENT_INPUT_PUSH_GUARD_MS;
    if (!recentInputPush) effects.push({ type: "push", kind: "input" });
    // Either way this episode has pushed: a later notification for the same
    // prompt must not push again.
    next.blockedEpisode = { startedAt: now, pushed: true };
  } else if (target === "idle") {
    if (previous === "working" || previous === "blocked") {
      // Design 1.4: done is always source "screen" (only needs-input keeps
      // the S1a "title" source for osc_title_blocked).
      effects.push({
        type: "raise",
        kind: "done",
        source: "screen",
        rule,
        ...(previous === "blocked" ? { resolvesBlocked: true } : {}),
      });
      if (next.turnWorkMs >= AGENT_DONE_PUSH_MIN_WORK_MS) {
        effects.push({ type: "push", kind: "agent" });
      }
    }
    next.turnWorkMs = 0;
  }
}

/** The shown status of a reported state: done and error show as idle. */
function reportedStatus(state: AgentReportedState): AgentStatus {
  if (state === "working") return "working";
  if (state === "blocked") return "blocked";
  return "idle";
}

/**
 * The status while a report is in force: the screen's blocked wins over a
 * reported working or idle (a report never hides a prompt), else the newest
 * report decides.
 */
function settleReportedStatus(
  next: AgentStatusRecord,
  previous: AgentStatus | null,
  {
    now,
    lastInputPushAt,
    effects = [],
  }: {
    now: number;
    lastInputPushAt: number | null;
    effects?: AgentStatusEffect[];
  },
): AgentStatusStep {
  const newest = next.reports[next.reports.length - 1];
  if (!newest) return { record: next, effects };
  // When the report says blocked too, it stays the source (its kind is kept);
  // the screen wins only over a report that says something else.
  if (next.screenBlocked && newest.state !== "blocked") {
    next.reportedState = null;
    next.reportedKind = null;
    commitStatus(next, previous, "blocked", {
      rule: next.screenBlocked.rule,
      source: next.screenBlocked.source,
      now,
      lastInputPushAt,
      effects,
    });
    return { record: next, effects };
  }
  next.reportedState = newest.state;
  next.reportedKind = newest.state === "blocked" ? newest.kind : null;
  commitStatus(next, previous, reportedStatus(newest.state), {
    rule: AGENT_REPORT_RULE,
    // Attention marks keep their known sources; rule "osc7501" says where
    // this one came from.
    source: "screen",
    now,
    lastInputPushAt,
    effects,
  });
  return { record: next, effects };
}

/** The app of the nearest ancestor record (root included) that has one. */
function inheritedApp(reports: AgentReportRecord[], id: string): string | null {
  if (id === "") return null;
  const segments = id.split("/");
  for (let depth = segments.length - 1; depth >= 0; depth--) {
    const ancestor = segments.slice(0, depth).join("/");
    const found = reports.find((r) => r.id === ancestor && r.app !== null);
    if (found) return found.app;
  }
  return null;
}

/**
 * Applies one OSC 7501 report. It counts only for an agent DeckTerm sees
 * running (record.agentName), on the closed list AGENT_REPORT_APPS, and only
 * when its app (or its nearest ancestor's) names that agent. With no agent
 * named it is kept as the early report (syncAgentStatusAgent). A clear only
 * removes records (one that names another program removes nothing); when
 * none is left the status stays and the screen rules
 * decide from their next evaluation. Commits at once: no grace, no hold.
 */
export function applyAgentStatusReport(
  record: AgentStatusRecord,
  report: ProgramStatusReport,
  {
    now,
    lastInputPushAt = null,
  }: { now: number; lastInputPushAt?: number | null },
): AgentStatusStep {
  if (!record.agentName) {
    return { record: { ...record, earlyReport: { report, at: now } }, effects: [] };
  }
  if (!Object.hasOwn(AGENT_REPORT_APPS, record.agentName)) {
    return { record, effects: [] };
  }
  const app = AGENT_REPORT_APPS[record.agentName];
  if (report.state === "clear") {
    // A clear that names another program is that program's: its reports are
    // not read, so its clear removes nothing. Codex's own carries no app.
    if (report.app !== null && report.app !== app) return { record, effects: [] };
    const reports =
      report.id === ""
        ? []
        : record.reports.filter(
            (r) => r.id !== report.id && !r.id.startsWith(`${report.id}/`),
          );
    if (reports.length === record.reports.length) return { record, effects: [] };
    const next: AgentStatusRecord = { ...record, reports };
    if (reports.length === 0) return { record: next, effects: [] };
    return settleReportedStatus(next, record.status, { now, lastInputPushAt });
  }
  const reportApp = report.app ?? inheritedApp(record.reports, report.id);
  if (reportApp !== app) return { record, effects: [] };
  const reports = record.reports.filter((r) => r.id !== report.id);
  reports.push({
    id: report.id,
    app: report.app,
    state: report.state,
    kind: report.kind,
  });
  const next: AgentStatusRecord = {
    ...record,
    reports: reports.slice(-AGENT_REPORT_RECORDS_MAX),
    hold: null,
  };
  return settleReportedStatus(next, record.status, { now, lastInputPushAt });
}

/** The status fields of the terminal payload (GET /api/terminals). */
export function serializeAgentStatusRecord(record: AgentStatusRecord) {
  const committed = record.agentName !== null && record.status !== null;
  const reported = committed && record.rule === AGENT_REPORT_RULE;
  return {
    agentStatus: committed ? record.status : null,
    agentStatusRule: committed ? record.rule : null,
    agentStatusChangedAt: committed ? record.changedAt : null,
    agentRulesVersion: committed ? record.rulesVersion : null,
    agentStatusReported: reported ? record.reportedState : null,
    agentStatusKind:
      reported && record.status === "blocked" ? record.reportedKind : null,
  };
}

/**
 * The agent printed its own needs-input notification. It pushes as today,
 * unless the terminal is in a blocked episode that already pushed.
 */
export function shouldSendNotificationInputPush(
  record: AgentStatusRecord,
): boolean {
  return !record.blockedEpisode?.pushed;
}

/** Records that a notification push went out during a blocked episode. */
export function markBlockedEpisodePushed(
  record: AgentStatusRecord,
): AgentStatusRecord {
  if (!record.blockedEpisode || record.blockedEpisode.pushed) return record;
  return { ...record, blockedEpisode: { ...record.blockedEpisode, pushed: true } };
}

// ---------------------------------------------------------------------------
// agents_changed coalescing: leading edge at once, then at most one frame per
// owner per AGENTS_CHANGED_COALESCE_MS.
// ---------------------------------------------------------------------------

export function createAgentsChangedCoalescer({
  send,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  intervalMs = AGENTS_CHANGED_COALESCE_MS,
}: {
  send: (ownerId: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  intervalMs?: number;
}) {
  const lastSentAt = new Map<string, number>();
  const pending = new Set<string>();
  const fire = (ownerId: string) => {
    lastSentAt.set(ownerId, now());
    send(ownerId);
  };
  return {
    notify(ownerId: string) {
      if (pending.has(ownerId)) return;
      const last = lastSentAt.get(ownerId);
      const wait = last === undefined ? 0 : last + intervalMs - now();
      if (wait <= 0) {
        fire(ownerId);
        return;
      }
      pending.add(ownerId);
      setTimer(() => {
        pending.delete(ownerId);
        fire(ownerId);
      }, wait);
    },
  };
}

/** `agents=1` in the terminal socket URL opts the page in to agents_changed. */
export function socketWantsAgentsFrames(url: URL): boolean {
  return url.searchParams.get("agents") === "1";
}

/**
 * The sockets that get an owner's agents_changed frame: open, opted in with
 * `agents=1`, and opened by the owner (not a shared viewer of the terminal).
 */
export function selectAgentsChangedSockets<
  T extends {
    readyState: number;
    data: { agents?: boolean; actorUserId: string };
  },
>(sockets: Iterable<T>, ownerId: string): T[] {
  const selected: T[] = [];
  for (const ws of sockets) {
    if (ws.readyState !== 1) continue;
    if (ws.data.agents !== true) continue;
    if (ws.data.actorUserId !== ownerId) continue;
    selected.push(ws);
  }
  return selected;
}
