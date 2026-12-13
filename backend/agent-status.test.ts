import { describe, expect, test } from "bun:test";
import type { ScreenRuleResult } from "./agent-screen-rules";
import {
  AGENT_DONE_PUSH_MIN_WORK_MS,
  AGENT_IDLE_HOLD_MS,
  AGENT_INPUT_PUSH_GUARD_MS,
  AGENT_START_GRACE_MS,
  agentStatusNeedsEvaluation,
  applyAgentStatusEvaluation,
  createAgentStatusRecord,
  createAgentsChangedCoalescer,
  markBlockedEpisodePushed,
  selectAgentsChangedSockets,
  shouldSendNotificationInputPush,
  socketWantsAgentsFrames,
  syncAgentStatusAgent,
  type AgentStatusEffect,
  type AgentStatusRecord,
  AGENT_EARLY_REPORT_MS,
  AGENT_REPORT_APPS,
  AGENT_REPORT_RECORDS_MAX,
  AGENT_REPORT_RULE,
  applyAgentStatusReport,
  serializeAgentStatusRecord,
} from "./agent-status";
import type { ProgramStatusReport } from "./program-status";

function result(
  state: ScreenRuleResult["state"],
  ruleId: string,
  extra: Partial<ScreenRuleResult> = {},
): ScreenRuleResult {
  return {
    state,
    ruleId,
    region: "whole_recent",
    visibleIdle: false,
    visibleBlocker: false,
    visibleWorking: false,
    skip: false,
    manifestVersion: "claude@2026.10.11.1",
    ...extra,
  };
}

const WORKING = result("working", "live_turn_working", { visibleWorking: true });
const BLOCKED = result("blocked", "live_blocked_form", { visibleBlocker: true });
const VISIBLE_IDLE = result("idle", "live_prompt_box", {
  region: "prompt_box_body",
  visibleIdle: true,
});
const NO_MATCH = result("idle", "no_match", { region: null });
const SKIP = result("unknown", "transcript_viewer", { skip: true });

/** A Claude record past the start grace (started at t=0). */
function started(): AgentStatusRecord {
  return syncAgentStatusAgent(createAgentStatusRecord(), "claude", 0).record;
}

function apply(
  record: AgentStatusRecord,
  evaluation: ScreenRuleResult,
  now: number,
  lastInputPushAt: number | null = null,
) {
  return applyAgentStatusEvaluation(record, evaluation, {
    now,
    lastInputPushAt,
  });
}

const types = (effects: AgentStatusEffect[]) =>
  effects.map((effect) =>
    effect.type === "raise" || effect.type === "push"
      ? `${effect.type}:${effect.kind}`
      : effect.type,
  );

describe("start grace", () => {
  test("a new agent evaluates nothing for 3 s, then on the first tick after", () => {
    const record = started();
    expect(record.graceUntil).toBe(AGENT_START_GRACE_MS);
    expect(record.status).toBe(null);
    expect(
      agentStatusNeedsEvaluation(record, { now: 2_000, outputSeen: true }),
    ).toBe(false);
    // During the grace an evaluation is ignored.
    expect(apply(record, BLOCKED, 2_999)).toEqual({ record, effects: [] });
    // After it, the first tick evaluates even with no new output.
    expect(
      agentStatusNeedsEvaluation(record, { now: 4_000, outputSeen: false }),
    ).toBe(true);
    const step = apply(record, WORKING, 4_000);
    expect(step.record).toMatchObject({
      status: "working",
      rule: "live_turn_working",
      changedAt: 4_000,
      graceUntil: null,
      rulesVersion: "claude@2026.10.11.1",
    });
    expect(types(step.effects)).toEqual(["nudge"]);
    // Afterwards only new output triggers a capture.
    expect(
      agentStatusNeedsEvaluation(step.record, { now: 6_000, outputSeen: false }),
    ).toBe(false);
    expect(
      agentStatusNeedsEvaluation(step.record, { now: 6_000, outputSeen: true }),
    ).toBe(true);
  });

  test("no agent never evaluates; another agent restarts the grace", () => {
    expect(
      agentStatusNeedsEvaluation(createAgentStatusRecord(), {
        now: 10_000,
        outputSeen: true,
      }),
    ).toBe(false);
    const working = apply(started(), WORKING, 4_000).record;
    const codex = syncAgentStatusAgent(working, "codex", 10_000);
    expect(codex.record).toMatchObject({
      agentName: "codex",
      status: null,
      rule: null,
      graceUntil: 13_000,
    });
    expect(types(codex.effects)).toEqual(["nudge"]);
    // Same agent again: nothing changes.
    expect(syncAgentStatusAgent(codex.record, "codex", 11_000).record).toBe(
      codex.record,
    );
  });

  test("the first commit after the grace raises nothing for idle or working", () => {
    expect(types(apply(started(), NO_MATCH, 3_000).effects)).toEqual(["nudge"]);
    expect(types(apply(started(), WORKING, 3_000).effects)).toEqual(["nudge"]);
  });
});

describe("working -> idle hold", () => {
  test("a non-visible idle is held for one 700 ms re-check, then commits", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const held = apply(working, NO_MATCH, 5_000);
    expect(held.record.status).toBe("working");
    expect(held.record.hold).toEqual({
      since: 5_000,
      recheckAt: 5_000 + AGENT_IDLE_HOLD_MS,
    });
    expect(held.effects).toEqual([
      { type: "recheck", at: 5_000 + AGENT_IDLE_HOLD_MS },
    ]);
    // The re-check is due even without new output.
    expect(
      agentStatusNeedsEvaluation(held.record, { now: 5_700, outputSeen: false }),
    ).toBe(true);
    // An evaluation before the re-check time keeps holding.
    expect(apply(held.record, NO_MATCH, 5_300).record.status).toBe("working");
    const committed = apply(held.record, NO_MATCH, 5_700);
    expect(committed.record).toMatchObject({
      status: "idle",
      rule: "no_match",
      changedAt: 5_700,
      hold: null,
    });
    expect(types(committed.effects)).toEqual(["nudge", "raise:done"]);
  });

  test("a re-check that is not idle drops the hold", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const held = apply(working, NO_MATCH, 5_000).record;
    const dropped = apply(held, WORKING, 5_700);
    expect(dropped.record.status).toBe("working");
    expect(dropped.record.hold).toBe(null);
    expect(dropped.effects).toEqual([]);
    // A later idle starts a new hold instead of committing.
    expect(apply(dropped.record, NO_MATCH, 6_000).record.status).toBe(
      "working",
    );
  });

  test("a skip_state_update result keeps the status and drops the hold", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const held = apply(working, NO_MATCH, 5_000).record;
    const skipped = apply(held, SKIP, 5_700);
    expect(skipped.record.status).toBe("working");
    expect(skipped.record.rule).toBe("live_turn_working");
    expect(skipped.record.hold).toBe(null);
    expect(skipped.effects).toEqual([]);
  });
});

describe("immediate commits", () => {
  test("visible idle, anything into blocked, blocked -> idle and idle -> working", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const visibleIdle = apply(working, VISIBLE_IDLE, 4_000);
    expect(visibleIdle.record.status).toBe("idle");
    expect(visibleIdle.record.hold).toBe(null);

    const toWorking = apply(visibleIdle.record, WORKING, 5_000);
    expect(toWorking.record.status).toBe("working");
    expect(types(toWorking.effects)).toEqual(["nudge"]);

    const toBlocked = apply(toWorking.record, BLOCKED, 6_000);
    expect(toBlocked.record.status).toBe("blocked");

    // blocked -> idle (no_match, not visible) commits at once.
    const toIdle = apply(toBlocked.record, NO_MATCH, 7_000);
    expect(toIdle.record.status).toBe("idle");
    expect(types(toIdle.effects)).toEqual(["nudge", "raise:done"]);
    // The done that ends a blocked episode replaces its needs-input even
    // inside the attention priority window; a done after working does not.
    expect(toIdle.effects).toContainEqual(
      expect.objectContaining({ kind: "done", resolvesBlocked: true }),
    );
    const afterWork = apply(toWorking.record, VISIBLE_IDLE, 8_000);
    expect(afterWork.effects).not.toContainEqual(
      expect.objectContaining({ resolvesBlocked: true }),
    );
  });

  test("a new rule for the same status updates the rule only", () => {
    const blocked = apply(started(), BLOCKED, 3_000).record;
    const step = apply(
      blocked,
      result("blocked", "bash_permission_prompt"),
      5_000,
    );
    expect(step.record.rule).toBe("bash_permission_prompt");
    expect(step.record.changedAt).toBe(3_000);
    expect(step.effects).toEqual([]);
  });
});

describe("done", () => {
  test("idle from working raises done; the push needs 15 s of work in the turn", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const shortTurn = apply(working, VISIBLE_IDLE, 3_000 + 14_999);
    expect(types(shortTurn.effects)).toEqual(["nudge", "raise:done"]);
    expect(shortTurn.effects).toContainEqual({
      type: "raise",
      kind: "done",
      source: "screen",
      rule: "live_prompt_box",
    });

    const again = apply(shortTurn.record, WORKING, 30_000).record;
    const longTurn = apply(
      again,
      VISIBLE_IDLE,
      30_000 + AGENT_DONE_PUSH_MIN_WORK_MS,
    );
    expect(types(longTurn.effects)).toEqual([
      "nudge",
      "raise:done",
      "push:agent",
    ]);
  });

  test("work before and after a blocked prompt counts towards one turn", () => {
    let record = apply(started(), WORKING, 3_000).record;
    record = apply(record, BLOCKED, 13_000).record; // 10 s of work
    record = apply(record, WORKING, 60_000).record; // 47 s waiting for the user
    const done = apply(record, VISIBLE_IDLE, 66_000); // 6 s more work
    expect(types(done.effects)).toEqual(["nudge", "raise:done", "push:agent"]);
    expect(done.record.turnWorkMs).toBe(0);
  });

  test("idle from idle or from the first evaluation raises nothing", () => {
    const idle = apply(started(), VISIBLE_IDLE, 3_000).record;
    expect(apply(idle, NO_MATCH, 5_000).effects).toEqual([]);
  });
});

describe("blocked episode", () => {
  test("pushes once per episode", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const blocked = apply(working, BLOCKED, 5_000);
    expect(types(blocked.effects)).toEqual([
      "nudge",
      "raise:needs-input",
      "push:input",
    ]);
    expect(blocked.effects).toContainEqual({
      type: "raise",
      kind: "needs-input",
      source: "screen",
      rule: "live_blocked_form",
    });
    expect(blocked.record.blockedEpisode).toEqual({
      startedAt: 5_000,
      pushed: true,
    });
    // Still blocked: no second push. A notification in this episode does
    // not push either.
    expect(apply(blocked.record, BLOCKED, 7_000).effects).toEqual([]);
    expect(shouldSendNotificationInputPush(blocked.record)).toBe(false);
    // Leaving blocked ends the episode; the next one pushes again.
    const answered = apply(blocked.record, WORKING, 9_000).record;
    expect(answered.blockedEpisode).toBe(null);
    expect(shouldSendNotificationInputPush(answered)).toBe(true);
    const again = apply(answered, BLOCKED, 30_000, 5_000);
    expect(types(again.effects)).toContain("push:input");
  });

  test("an input push in the last 10 s (the agent's own notification) suppresses the screen push", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const recent = apply(working, BLOCKED, 20_000, 20_000 - 4_000);
    expect(types(recent.effects)).toEqual(["nudge", "raise:needs-input"]);
    expect(recent.record.blockedEpisode?.pushed).toBe(true);
    const old = apply(
      working,
      BLOCKED,
      20_000,
      20_000 - AGENT_INPUT_PUSH_GUARD_MS,
    );
    expect(types(old.effects)).toContain("push:input");
  });

  test("markBlockedEpisodePushed only touches an open episode", () => {
    const none = started();
    expect(markBlockedEpisodePushed(none)).toBe(none);
    const open: AgentStatusRecord = {
      ...none,
      status: "blocked",
      blockedEpisode: { startedAt: 1, pushed: false },
    };
    expect(shouldSendNotificationInputPush(open)).toBe(true);
    const marked = markBlockedEpisodePushed(open);
    expect(marked.blockedEpisode).toEqual({ startedAt: 1, pushed: true });
    expect(shouldSendNotificationInputPush(marked)).toBe(false);
  });

  test("a title idle rule still raises done with source screen", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const step = apply(
      working,
      result("idle", "osc_title_idle", { region: "osc_title", visibleIdle: true }),
      5_000,
    );
    expect(step.effects).toContainEqual({
      type: "raise",
      kind: "done",
      source: "screen",
      rule: "osc_title_idle",
    });
  });

  test("a title rule raises with source title", () => {
    const step = apply(
      started(),
      result("blocked", "osc_title_blocked", { region: "osc_title" }),
      3_000,
    );
    expect(step.effects).toContainEqual({
      type: "raise",
      kind: "needs-input",
      source: "title",
      rule: "osc_title_blocked",
    });
  });
});

describe("agent exit", () => {
  test("clears status, rule, holds, grace and the episode, and raises nothing", () => {
    let record = apply(started(), WORKING, 3_000).record;
    record = apply(record, BLOCKED, 5_000).record;
    const exited = syncAgentStatusAgent(record, null, 6_000);
    expect(exited.record).toEqual(createAgentStatusRecord());
    expect(types(exited.effects)).toEqual(["nudge"]);
    // A late evaluation after exit is ignored.
    expect(apply(exited.record, WORKING, 7_000).effects).toEqual([]);
    // Exit during the grace (nothing committed) needs no nudge.
    expect(syncAgentStatusAgent(started(), null, 1_000).effects).toEqual([]);
  });

  test("a pending hold is cleared on exit", () => {
    const working = apply(started(), WORKING, 3_000).record;
    const held = apply(working, NO_MATCH, 5_000).record;
    expect(held.hold).not.toBe(null);
    expect(syncAgentStatusAgent(held, null, 5_100).record.hold).toBe(null);
  });
});

describe("agents_changed frames", () => {
  test("only agents=1 sockets opt in", () => {
    const url = (query: string) => new URL(`http://x/ws/terminals/id${query}`);
    expect(socketWantsAgentsFrames(url("?agents=1"))).toBe(true);
    expect(socketWantsAgentsFrames(url("?clientId=a&scroll=1&agents=1"))).toBe(
      true,
    );
    expect(socketWantsAgentsFrames(url(""))).toBe(false);
    expect(socketWantsAgentsFrames(url("?agents=true"))).toBe(false);
  });

  test("frames go to open, opted-in sockets of the owner only", () => {
    const sockets = [
      { id: 1, readyState: 1, data: { agents: true, actorUserId: "owner" } },
      { id: 2, readyState: 1, data: { agents: false, actorUserId: "owner" } },
      { id: 3, readyState: 1, data: { actorUserId: "owner" } },
      { id: 4, readyState: 3, data: { agents: true, actorUserId: "owner" } },
      { id: 5, readyState: 1, data: { agents: true, actorUserId: "viewer" } },
    ];
    expect(
      selectAgentsChangedSockets(sockets, "owner").map((ws) => ws.id),
    ).toEqual([1]);
  });

  test("coalesced to at most one per 500 ms per owner", () => {
    let clock = 0;
    const sent: Array<[string, number]> = [];
    const timers: Array<{ at: number; fn: () => void }> = [];
    const coalescer = createAgentsChangedCoalescer({
      send: (owner) => sent.push([owner, clock]),
      now: () => clock,
      setTimer: (fn, ms) => timers.push({ at: clock + ms, fn }),
    });
    coalescer.notify("a");
    coalescer.notify("b");
    expect(sent).toEqual([
      ["a", 0],
      ["b", 0],
    ]);
    clock = 100;
    coalescer.notify("a");
    clock = 200;
    coalescer.notify("a");
    expect(sent).toHaveLength(2);
    expect(timers).toHaveLength(1);
    expect(timers[0].at).toBe(500);
    clock = 500;
    timers.shift()!.fn();
    expect(sent).toEqual([
      ["a", 0],
      ["b", 0],
      ["a", 500],
    ]);
    clock = 1_200;
    coalescer.notify("a");
    expect(sent.at(-1)).toEqual(["a", 1_200]);
  });
});


// ---------------------------------------------------------------------------
// OSC 7501: the agent's own report (design
// docs/plans/2026-12-12-agent-reported-status-design.md).
// ---------------------------------------------------------------------------

function report(
  state: ProgramStatusReport["state"],
  extra: Partial<ProgramStatusReport> = {},
): ProgramStatusReport {
  return {
    state,
    id: "",
    app: state === "clear" ? null : "codex",
    kind: null,
    ...extra,
  };
}

/** A Codex record started at t=0 (the screen grace runs until 3 s). */
function codex(): AgentStatusRecord {
  return syncAgentStatusAgent(createAgentStatusRecord(), "codex", 0).record;
}

function reportAt(
  record: AgentStatusRecord,
  value: ProgramStatusReport,
  now: number,
  lastInputPushAt: number | null = null,
) {
  return applyAgentStatusReport(record, value, { now, lastInputPushAt });
}

describe("OSC 7501 report", () => {
  test("the closed list of reporting agents and their app names", () => {
    expect(AGENT_REPORT_APPS).toEqual({ codex: "codex" });
    expect(AGENT_REPORT_RULE).toBe("osc7501");
  });

  test("a report wins over the screen rule and commits at once", () => {
    const working = apply(codex(), WORKING, 3_000).record;
    expect(working.rule).toBe("live_turn_working");
    const step = reportAt(working, report("idle"), 4_000);
    expect(step.record.status).toBe("idle");
    expect(step.record.rule).toBe("osc7501");
    expect(types(step.effects)).toEqual(["nudge", "raise:done"]);
    expect(step.effects).toContainEqual({
      type: "raise",
      kind: "done",
      source: "screen",
      rule: "osc7501",
    });
  });

  test("after a report the screen's working and idle are ignored", () => {
    let record = reportAt(codex(), report("working"), 500).record;
    for (const [evaluation, at] of [
      [VISIBLE_IDLE, 3_000],
      [NO_MATCH, 4_000],
      [NO_MATCH, 5_000],
    ] as const) {
      const step = apply(record, evaluation, at);
      expect(step.effects).toEqual([]);
      record = step.record;
      expect(record.status).toBe("working");
      expect(record.rule).toBe("osc7501");
      expect(record.hold).toBe(null);
    }
    const idle = reportAt(codex(), report("idle"), 500).record;
    const stillIdle = apply(idle, WORKING, 3_000);
    expect(stillIdle.record.status).toBe("idle");
    expect(stillIdle.effects).toEqual([]);
  });

  test("before any report everything is as before", () => {
    const record = apply(codex(), WORKING, 3_000).record;
    const held = apply(record, NO_MATCH, 5_000);
    expect(types(held.effects)).toEqual(["recheck"]);
    expect(held.record.status).toBe("working");
  });

  test("a new agent, or none, resets the reports and the screen rules decide again", () => {
    const reported = reportAt(codex(), report("working"), 500).record;
    const gone = syncAgentStatusAgent(reported, null, 1_000).record;
    expect(gone).toEqual(createAgentStatusRecord());
    const again = syncAgentStatusAgent(gone, "codex", 2_000).record;
    expect(again.reports).toEqual([]);
    const step = apply(again, VISIBLE_IDLE, 5_000);
    expect(step.record.status).toBe("idle");
    expect(step.record.rule).toBe("live_prompt_box");
    const other = syncAgentStatusAgent(reported, "claude", 1_000).record;
    expect(other.reports).toEqual([]);
    expect(other.status).toBe(null);
  });

  test("a report whose app is not the running agent's is dropped", () => {
    const record = codex();
    for (const app of ["other", "Codex", null]) {
      const step = reportAt(record, report("blocked", { app }), 500);
      expect(step.record).toBe(record);
      expect(step.effects).toEqual([]);
    }
  });

  test("app=claude is dropped even while Claude runs", () => {
    const record = started();
    const step = reportAt(record, report("blocked", { app: "claude" }), 4_000);
    expect(step.record).toBe(record);
    expect(step.effects).toEqual([]);
  });

  test("a record without app takes the app of its nearest ancestor", () => {
    let record = reportAt(codex(), report("working"), 500).record;
    const child = reportAt(record, report("blocked", { id: "tool/run", app: null }), 600);
    expect(child.record.status).toBe("blocked");
    record = codex();
    const orphan = reportAt(record, report("blocked", { id: "tool/run", app: null }), 600);
    expect(orphan.record).toBe(record);
  });

  test("hold and grace do not delay a report", () => {
    // Inside the 3 s start grace.
    const blocked = reportAt(codex(), report("blocked"), 200);
    expect(blocked.record.status).toBe("blocked");
    expect(types(blocked.effects)).toEqual(["nudge", "raise:needs-input", "push:input"]);
    // working -> idle without the 700 ms re-check.
    const working = reportAt(codex(), report("working"), 300).record;
    const idle = reportAt(working, report("idle"), 400);
    expect(idle.record.status).toBe("idle");
    expect(types(idle.effects)).not.toContain("recheck");
    // A pending screen hold is dropped by a report.
    const screenWorking = apply(codex(), WORKING, 3_000).record;
    const held = apply(screenWorking, NO_MATCH, 5_000).record;
    expect(held.hold).not.toBe(null);
    expect(reportAt(held, report("working"), 5_100).record.hold).toBe(null);
  });

  test("done after 20 s of work pushes once; after 5 s it raises done without a push", () => {
    const long = reportAt(codex(), report("working"), 1_000).record;
    const done = reportAt(long, report("done"), 21_000);
    expect(types(done.effects)).toEqual(["nudge", "raise:done", "push:agent"]);
    expect(done.record.status).toBe("idle");
    expect(done.record.reportedState).toBe("done");
    const short = reportAt(codex(), report("working"), 1_000).record;
    expect(types(reportAt(short, report("done"), 6_000).effects)).toEqual([
      "nudge",
      "raise:done",
    ]);
    expect(AGENT_DONE_PUSH_MIN_WORK_MS).toBe(15_000);
  });

  test("error shows as idle and keeps the reported state", () => {
    const working = reportAt(codex(), report("working"), 1_000).record;
    const step = reportAt(working, report("error"), 2_000);
    expect(step.record.status).toBe("idle");
    expect(step.record.reportedState).toBe("error");
    expect(types(step.effects)).toEqual(["nudge", "raise:done"]);
  });

  test("the blocked kind is kept", () => {
    const step = reportAt(codex(), report("blocked", { kind: "permission" }), 500);
    expect(step.record.reportedKind).toBe("permission");
    const working = reportAt(step.record, report("working"), 600);
    expect(working.record.reportedKind).toBe(null);
  });
});

describe("OSC 7501 report: needs you is never silenced", () => {
  test("a working report, then a screen that matches a blocked rule: blocked, effects once", () => {
    const working = reportAt(codex(), report("working"), 500).record;
    const blocked = apply(working, BLOCKED, 3_000);
    expect(blocked.record.status).toBe("blocked");
    expect(blocked.record.rule).toBe("live_blocked_form");
    expect(types(blocked.effects)).toEqual(["nudge", "raise:needs-input", "push:input"]);
    // The screen still shows it: nothing more.
    const again = apply(blocked.record, BLOCKED, 5_000);
    expect(again.effects).toEqual([]);
    // A later report saying working does not hide the prompt.
    const forged = reportAt(again.record, report("working"), 6_000);
    expect(forged.record.status).toBe("blocked");
    expect(forged.effects).toEqual([]);
    expect(shouldSendNotificationInputPush(forged.record)).toBe(false);
    // The screen's next verdict that is not blocked ends it.
    const answered = apply(forged.record, WORKING, 7_000);
    expect(answered.record.status).toBe("working");
    expect(answered.record.rule).toBe("osc7501");
    expect(types(answered.effects)).toEqual(["nudge"]);
  });

  // Seen live on the development instance: the report said blocked with its
  // kind, then the screen rules read the same prompt as blocked and took the
  // source over, so the kind was lost. When both say blocked the report stays
  // the source; the screen wins only over a report that says something else.
  test("a reported blocked stays the source when the screen reads blocked too: rule and kind are kept, nothing is raised twice", () => {
    const reported = reportAt(codex(), report("blocked", { kind: "question" }), 500);
    expect(types(reported.effects)).toEqual(["nudge", "raise:needs-input", "push:input"]);
    const both = apply(reported.record, BLOCKED, 3_000);
    expect(both.record.status).toBe("blocked");
    expect(both.record.rule).toBe("osc7501");
    expect(both.record.reportedState).toBe("blocked");
    expect(both.record.reportedKind).toBe("question");
    expect(both.effects).toEqual([]);
    // The agent reports working while the screen still shows the prompt: the
    // screen wins, under its own rule.
    const hidden = reportAt(both.record, report("working"), 4_000);
    expect(hidden.record.status).toBe("blocked");
    expect(hidden.record.rule).toBe("live_blocked_form");
    expect(hidden.record.reportedKind).toBe(null);
    expect(hidden.effects).toEqual([]);
  });

  test("a screen blocked under a reported idle ends as the usual blocked -> idle", () => {
    const idle = reportAt(codex(), report("idle"), 500).record;
    const blocked = apply(idle, BLOCKED, 3_000).record;
    expect(blocked.status).toBe("blocked");
    const over = apply(blocked, NO_MATCH, 4_000);
    expect(over.record.status).toBe("idle");
    expect(over.effects).toContainEqual({
      type: "raise",
      kind: "done",
      source: "screen",
      rule: "osc7501",
      resolvesBlocked: true,
    });
  });

  test("a skip or unknown screen keeps a screen blocked", () => {
    const working = reportAt(codex(), report("working"), 500).record;
    const blocked = apply(working, BLOCKED, 3_000).record;
    const skipped = apply(blocked, SKIP, 4_000);
    expect(skipped.record.status).toBe("blocked");
    expect(skipped.effects).toEqual([]);
  });

  test("a screen blocked from before the first report stays blocked", () => {
    const blocked = apply(codex(), BLOCKED, 3_000).record;
    const step = reportAt(blocked, report("working"), 4_000);
    expect(step.record.status).toBe("blocked");
    expect(step.effects).toEqual([]);
  });

  test("blocked report, then the agent's own notification: one push", () => {
    const working = reportAt(codex(), report("working"), 500).record;
    const blocked = reportAt(working, report("blocked", { kind: "permission" }), 5_000);
    expect(types(blocked.effects)).toEqual(["nudge", "raise:needs-input", "push:input"]);
    expect(shouldSendNotificationInputPush(blocked.record)).toBe(false);
  });

  test("the agent's own notification, then a blocked report: one push", () => {
    const working = reportAt(codex(), report("working"), 500).record;
    // The notification pushed at 5 000 (server: lastInputPushAt).
    const blocked = reportAt(working, report("blocked"), 5_200, 5_000);
    expect(types(blocked.effects)).toEqual(["nudge", "raise:needs-input"]);
    expect(blocked.record.blockedEpisode?.pushed).toBe(true);
  });
});

describe("OSC 7501 report: records and clear", () => {
  test("the newest record in force decides", () => {
    let record = reportAt(codex(), report("blocked", { id: "x" }), 500).record;
    expect(record.status).toBe("blocked");
    record = reportAt(record, report("working"), 600).record;
    expect(record.status).toBe("working");
    record = reportAt(record, report("idle"), 700).record;
    expect(record.status).toBe("idle");
    // Removing the newest hands back to the next newest.
    record = reportAt(record, report("clear", { id: "" }), 800).record;
    expect(record.reports).toEqual([]);
  });

  test("clear with an id removes that record and the ones below it", () => {
    let record = reportAt(codex(), report("working"), 500).record;
    record = reportAt(record, report("blocked", { id: "a" }), 600).record;
    record = reportAt(record, report("blocked", { id: "a/b" }), 700).record;
    record = reportAt(record, report("blocked", { id: "ab" }), 800).record;
    const step = reportAt(record, report("clear", { id: "a" }), 900);
    expect(step.record.reports.map((r) => r.id)).toEqual(["", "ab"]);
    expect(step.record.status).toBe("blocked");
    const rest = reportAt(step.record, report("clear", { id: "ab" }), 1_000);
    expect(rest.record.status).toBe("working");
  });

  test("a clear that leaves nothing changes no status; the screen rules decide next", () => {
    const blocked = reportAt(
      codex(),
      report("blocked", { id: "startup/update", kind: "question" }),
      500,
    ).record;
    const cleared = reportAt(blocked, report("clear", { id: "startup/update" }), 1_000);
    expect(cleared.record.reports).toEqual([]);
    expect(cleared.record.status).toBe("blocked");
    expect(cleared.effects).toEqual([]);
    const screen = apply(cleared.record, VISIBLE_IDLE, 3_000);
    expect(screen.record.status).toBe("idle");
    expect(screen.record.rule).toBe("live_prompt_box");
    expect(screen.record.reportedState).toBe(null);
  });

  test("a clear can only take reports away, never a status of its own; one that names another program takes nothing", () => {
    const none = codex();
    expect(reportAt(none, report("clear"), 500).record).toBe(none);
    const working = reportAt(codex(), report("working"), 500).record;
    // Another program's clear (the slice's review): as its reports are not
    // read, its clear removes nothing of Codex's.
    const foreign = reportAt(working, report("clear", { app: "other" }), 600);
    expect(foreign.record).toBe(working);
    expect(foreign.effects).toEqual([]);
    // Codex's own clear carries no app, or its own name.
    for (const own of [report("clear"), report("clear", { app: "codex" })]) {
      const bare = reportAt(working, own, 600);
      expect(bare.record.reports).toEqual([]);
      expect(bare.record.status).toBe("working");
      expect(bare.effects).toEqual([]);
    }
  });

  test("at most 64 records are kept, the oldest goes first", () => {
    let record = codex();
    for (let i = 0; i < 70; i++) {
      record = reportAt(record, report("working", { id: "r" + i }), 500 + i).record;
    }
    expect(record.reports.length).toBe(AGENT_REPORT_RECORDS_MAX);
    expect(record.reports[0]?.id).toBe("r6");
  });

  test("the real Codex run, report by report", () => {
    let record = codex();
    const shown: Array<string | null> = [];
    const pushes: string[] = [];
    const run: ProgramStatusReport[] = [
      report("blocked", { id: "startup/update", kind: "question" }),
      report("clear", { id: "startup/update" }),
      report("idle"),
      report("working"),
      report("blocked", { kind: "permission" }),
      report("working"),
      report("idle"),
      report("clear"),
    ];
    let now = 100;
    for (const value of run) {
      const step = reportAt(record, value, now);
      record = step.record;
      shown.push(record.status);
      pushes.push(...types(step.effects).filter((t) => t.startsWith("push")));
      now += 20_000;
    }
    expect(shown).toEqual([
      "blocked",
      "blocked",
      "idle",
      "working",
      "blocked",
      "working",
      "idle",
      "idle",
    ]);
    expect(pushes).toEqual(["push:input", "push:input", "push:agent"]);
  });
});

describe("OSC 7501 report before the agent is named", () => {
  test("a report 1 s before the agent is named is applied", () => {
    const early = reportAt(createAgentStatusRecord(), report("blocked", { kind: "question" }), 10_000);
    expect(early.effects).toEqual([]);
    expect(early.record.status).toBe(null);
    const named = syncAgentStatusAgent(early.record, "codex", 11_000);
    expect(named.record.agentName).toBe("codex");
    expect(named.record.status).toBe("blocked");
    expect(named.record.rule).toBe("osc7501");
    expect(named.record.earlyReport).toBe(null);
    expect(types(named.effects)).toEqual(["nudge", "raise:needs-input", "push:input"]);
  });

  test("the other order: the agent is named first, the report applies directly", () => {
    const named = syncAgentStatusAgent(createAgentStatusRecord(), "codex", 10_000).record;
    expect(reportAt(named, report("blocked"), 10_100).record.status).toBe("blocked");
  });

  test("an agent not named within the bound drops it", () => {
    const early = reportAt(createAgentStatusRecord(), report("blocked"), 10_000).record;
    const late = syncAgentStatusAgent(early, "codex", 10_000 + AGENT_EARLY_REPORT_MS + 1);
    expect(late.record.status).toBe(null);
    expect(late.record.reports).toEqual([]);
    expect(late.effects).toEqual([]);
    expect(AGENT_EARLY_REPORT_MS).toBe(5_000);
  });

  test("a different agent drops it", () => {
    const early = reportAt(createAgentStatusRecord(), report("blocked"), 10_000).record;
    const claude = syncAgentStatusAgent(early, "claude", 10_500);
    expect(claude.record.status).toBe(null);
    expect(claude.record.reports).toEqual([]);
    expect(claude.record.earlyReport).toBe(null);
  });

  test("only the latest early report is kept, and the 10 s input guard applies", () => {
    let record = reportAt(createAgentStatusRecord(), report("blocked"), 10_000).record;
    record = reportAt(record, report("working"), 10_200).record;
    const named = syncAgentStatusAgent(record, "codex", 11_000);
    expect(named.record.status).toBe("working");
    const early = reportAt(createAgentStatusRecord(), report("blocked"), 20_000).record;
    const guarded = syncAgentStatusAgent(early, "codex", 21_000, { lastInputPushAt: 19_000 });
    expect(types(guarded.effects)).toEqual(["nudge", "raise:needs-input"]);
  });

  test("a report kept under no agent never moves from one agent to another", () => {
    const codexRun = syncAgentStatusAgent(createAgentStatusRecord(), "codex", 0).record;
    const report1 = reportAt(codexRun, report("blocked"), 100).record;
    // Codex ends and another Codex is named right away: no early report.
    const ended = syncAgentStatusAgent(report1, null, 200).record;
    expect(ended.earlyReport).toBe(null);
  });
});

describe("the payload", () => {
  test("a reported status names osc7501, the reported state and the blocked kind", () => {
    const blocked = reportAt(codex(), report("blocked", { kind: "auth" }), 500).record;
    expect(serializeAgentStatusRecord(blocked)).toEqual({
      agentStatus: "blocked",
      agentStatusRule: "osc7501",
      agentStatusChangedAt: 500,
      agentRulesVersion: null,
      agentStatusReported: "blocked",
      agentStatusKind: "auth",
    });
    const error = reportAt(blocked, report("error"), 600).record;
    expect(serializeAgentStatusRecord(error)).toMatchObject({
      agentStatus: "idle",
      agentStatusRule: "osc7501",
      agentStatusReported: "error",
      agentStatusKind: null,
    });
  });

  test("a screen-rule status has no reported state or kind", () => {
    const screen = apply(started(), BLOCKED, 3_000).record;
    expect(serializeAgentStatusRecord(screen)).toEqual({
      agentStatus: "blocked",
      agentStatusRule: "live_blocked_form",
      agentStatusChangedAt: 3_000,
      agentRulesVersion: "claude@2026.10.11.1",
      agentStatusReported: null,
      agentStatusKind: null,
    });
    expect(serializeAgentStatusRecord(createAgentStatusRecord())).toEqual({
      agentStatus: null,
      agentStatusRule: null,
      agentStatusChangedAt: null,
      agentRulesVersion: null,
      agentStatusReported: null,
      agentStatusKind: null,
    });
  });
});
