import { test, expect, describe } from "bun:test";
import {
  TIER_NEEDS_YOU,
  TIER_DONE,
  TIER_WORKING,
  TIER_IDLE,
  TIER_NO_AGENT,
  TIER_RESUMABLE,
  TIER_ENDED,
  statusTier,
  compareSessions,
  orderSessions,
  groupSessions,
  summaryCounts,
  summaryText,
  nextTarget,
  clampPanelWidth,
  storedPanelWidth,
  tooltipFor,
  resumeLabel,
  resumeTooltip,
  sanitizeSeenMap,
  mergeSeenMaps,
  sessionIdFromDeepLink,
  renderAgentListHtml,
  showSummaryChip,
  focusKeyOf,
  pickFocusIndex,
  nextButton,
} from "./agent-overview";
import { readFileSync } from "node:fs";

const att = (kind, seq) => ({ kind, seq, at: seq, title: "", body: "" });
const live = (extra) => ({ status: "active", sessionStatus: "active", ...extra });
const agent = (id, extra = {}) =>
  live({ id, agentName: "claude", cwd: "/w/app", ...extra });

describe("statusTier with agentStatus (screen rules)", () => {
  test("blocked needs you, working works, idle is idle", () => {
    expect(statusTier(agent("a", { agentStatus: "blocked" }))).toBe(
      TIER_NEEDS_YOU,
    );
    expect(statusTier(agent("a", { agentStatus: "working" }))).toBe(
      TIER_WORKING,
    );
    expect(statusTier(agent("a", { agentStatus: "idle" }))).toBe(TIER_IDLE);
  });

  test("idle with an unseen done or needs-input is done", () => {
    for (const kind of ["done", "needs-input"]) {
      expect(
        statusTier(agent("a", { agentStatus: "idle", attention: att(kind, 5) })),
      ).toBe(TIER_DONE);
    }
    // Seen: plain idle again.
    expect(
      statusTier(
        agent("a", { agentStatus: "idle", attention: att("done", 5) }),
        { a: 5 },
      ),
    ).toBe(TIER_IDLE);
  });

  test("a stale needs-input ranks by the status instead", () => {
    // Answered on another device: the agent works again.
    expect(
      statusTier(
        agent("a", { agentStatus: "working", attention: att("needs-input", 9) }),
      ),
    ).toBe(TIER_WORKING);
    // ... or finished: unseen, so done rather than needs you.
    expect(
      statusTier(
        agent("a", { agentStatus: "idle", attention: att("needs-input", 9) }),
      ),
    ).toBe(TIER_DONE);
  });

  test("blocked stays needs you even when its attention was seen", () => {
    expect(
      statusTier(
        agent("a", { agentStatus: "blocked", attention: att("needs-input", 3) }),
        { a: 3 },
      ),
    ).toBe(TIER_NEEDS_YOU);
  });
});

describe("statusTier fallback (agentStatus null)", () => {
  test("unseen needs-input needs you, unseen done is done", () => {
    expect(statusTier(agent("a", { attention: att("needs-input", 2) }))).toBe(
      TIER_NEEDS_YOU,
    );
    expect(statusTier(agent("a", { attention: att("done", 2) }))).toBe(
      TIER_DONE,
    );
  });

  test("running or a live agentState is working, for agents only", () => {
    expect(statusTier(agent("a", { running: true }))).toBe(TIER_WORKING);
    // A dev server or a build without an agent stays a plain shell row.
    expect(statusTier(live({ id: "a", running: true }))).toBe(TIER_NO_AGENT);
    expect(statusTier(agent("a", { agentState: "thinking" }))).toBe(
      TIER_WORKING,
    );
    expect(statusTier(agent("a", { agentState: "responding" }))).toBe(
      TIER_WORKING,
    );
  });

  test("an agent with nothing to report is idle; no agent is tier 4", () => {
    expect(statusTier(agent("a"))).toBe(TIER_IDLE);
    expect(statusTier(live({ id: "a" }))).toBe(TIER_NO_AGENT);
    expect(statusTier(live({ id: "a", attention: att("info", 4) }))).toBe(
      TIER_NO_AGENT,
    );
  });

  test("the active, visible session is never unseen", () => {
    const s = agent("a", { attention: att("needs-input", 2) });
    expect(statusTier(s, {}, { activeVisibleId: "a" })).toBe(TIER_IDLE);
    expect(statusTier(s, {}, { activeVisibleId: "b" })).toBe(TIER_NEEDS_YOU);
  });

  test("ended rows: resumable is tier 5, others tier 6", () => {
    expect(
      statusTier({ id: "e", status: "inactive", sessionStatus: "ended" }),
    ).toBe(TIER_ENDED);
    expect(
      statusTier({
        id: "e",
        status: "inactive",
        sessionStatus: "ended",
        resume: { agent: "claude", mode: "exact", cwd: "/w" },
      }),
    ).toBe(TIER_RESUMABLE);
    // A detached (live, not open here) row is not ended.
    expect(
      statusTier({ id: "d", status: "detached", sessionStatus: "active" }),
    ).toBe(TIER_NO_AGENT);
  });
});

describe("ordering", () => {
  test("needs you > done > working > idle > no agent", () => {
    const sessions = [
      live({ id: "shell" }),
      agent("idle"),
      agent("work", { agentStatus: "working" }),
      agent("done", { agentStatus: "idle", attention: att("done", 3) }),
      agent("ask", { agentStatus: "blocked" }),
    ];
    expect(orderSessions(sessions).map((s) => s.id)).toEqual([
      "ask",
      "done",
      "work",
      "idle",
      "shell",
    ]);
  });

  test("ties go to agentStatusChangedAt, then attention.at, then lastActivityAt", () => {
    const a = agent("a", { agentStatus: "working", agentStatusChangedAt: 100 });
    const b = agent("b", { agentStatus: "working", agentStatusChangedAt: 200 });
    expect(orderSessions([a, b]).map((s) => s.id)).toEqual(["b", "a"]);

    const c = agent("c", { attention: att("done", 50) });
    const d = agent("d", { attention: att("done", 70) });
    expect(orderSessions([c, d]).map((s) => s.id)).toEqual(["d", "c"]);

    const e = live({ id: "e", lastActivityAt: 10 });
    const f = live({ id: "f", lastActivityAt: 20 });
    expect(orderSessions([e, f]).map((s) => s.id)).toEqual(["f", "e"]);

    // Full tie keeps the input order.
    const g = live({ id: "g" });
    const h = live({ id: "h" });
    expect(orderSessions([g, h]).map((s) => s.id)).toEqual(["g", "h"]);
    expect(compareSessions(g, h)).toBe(0);
  });
});

describe("groupSessions", () => {
  test("groups by projectRoot, else cwd; groups ordered by their best row", () => {
    const sessions = [
      agent("x1", { cwd: "/w/app/src", projectRoot: "/w/app" }),
      agent("y1", { cwd: "/tmp/scratch", agentStatus: "blocked" }),
      agent("x2", {
        cwd: "/w/app",
        projectRoot: "/w/app",
        agentStatus: "working",
      }),
      { id: "gone", status: "inactive", sessionStatus: "ended", cwd: "/w/app" },
    ];
    const groups = groupSessions(sessions);
    expect(groups.map((g) => [g.label, g.path, g.rows.map((r) => r.session.id)])).toEqual([
      ["scratch", "/tmp/scratch", ["y1"]],
      ["app", "/w/app", ["x2", "x1"]],
    ]);
    expect(groups[0].bestTier).toBe(TIER_NEEDS_YOU);
  });

  test("a repository that is not known (null) groups the session by its folder", () => {
    // The answer while the host pauses reading, for a folder nobody looked at.
    const groups = groupSessions([
      agent("new", { cwd: "/w/new/", projectRoot: null, isWorktree: null }),
      agent("app", { cwd: "/w/app/src", projectRoot: "/w/app" }),
    ]);
    expect(groups.map((g) => [g.label, g.path]).sort()).toEqual([
      ["app", "/w/app"],
      ["new", "/w/new"],
    ]);
  });

  test("resumable ended rows form a Resume group at the bottom", () => {
    const groups = groupSessions([
      {
        id: "r",
        status: "inactive",
        sessionStatus: "ended",
        cwd: "/w",
        resume: { agent: "claude" },
      },
      live({ id: "s", cwd: "/w" }),
    ]);
    expect(groups.map((g) => g.label)).toEqual(["w", "Resume"]);
    expect(groups[1].resume).toBe(true);
  });

  test("a session without a path lands in Other", () => {
    expect(groupSessions([live({ id: "s" })])[0].label).toBe("Other");
  });
});

describe("counts and summary text", () => {
  const sessions = [
    agent("a", { agentStatus: "blocked" }),
    agent("b", { agentStatus: "idle", attention: att("done", 2) }),
    agent("c", { agentStatus: "idle", attention: att("done", 3) }),
    agent("d", { agentStatus: "working" }),
    agent("e", { agentStatus: "idle" }),
    live({ id: "f" }),
    { id: "g", status: "inactive", sessionStatus: "ended", agentName: "claude" },
  ];

  test("summaryCounts counts live sessions by tier", () => {
    expect(summaryCounts(sessions)).toEqual({
      needsYou: 1,
      done: 2,
      working: 1,
      idle: 1,
      agents: 5,
    });
  });

  test("desktop words leave zero counts out", () => {
    expect(summaryText(summaryCounts(sessions)).text).toBe(
      "1 needs you · 2 done · 1 working",
    );
    expect(
      summaryText({ needsYou: 0, done: 1, working: 0, idle: 0, agents: 1 })
        .text,
    ).toBe("1 done");
  });

  test("nothing to report: all agents idle, or no agents running", () => {
    expect(summaryText(summaryCounts([agent("a")])).text).toBe(
      "All agents idle",
    );
    expect(summaryText(summaryCounts([live({ id: "s" })])).text).toBe(
      "No agents running",
    );
    expect(summaryText(summaryCounts([])).text).toBe("No agents running");
  });

  test("phone symbols with the words in the label", () => {
    const phone = summaryText(summaryCounts(sessions), "phone");
    expect(phone.text).toBe("● 1 · ✓ 2 · ◐ 1");
    expect(phone.label).toBe("Agents: 1 needs you · 2 done · 1 working");
    const idle = summaryText(summaryCounts([agent("a")]), "phone");
    expect(idle.text).toBe("All idle");
    expect(idle.label).toBe("All agents idle");
  });
});

describe("nextTarget", () => {
  const ask = agent("ask", { agentStatus: "blocked" });
  const done = agent("done", { agentStatus: "idle", attention: att("done", 4) });
  const work = agent("work", { agentStatus: "working" });

  test("needs you first, then done", () => {
    expect(nextTarget([work, done, ask])?.id).toBe("ask");
  });

  test("skips the active, visible session", () => {
    expect(
      nextTarget([work, done, ask], {}, { activeVisibleId: "ask" })?.id,
    ).toBe("done");
  });

  test("visiting a done session marks it seen, so Next moves on", () => {
    expect(
      nextTarget([work, done], { done: 4 }, { activeVisibleId: null }),
    ).toBe(null);
  });

  test("null (disabled) when nothing needs you", () => {
    expect(nextTarget([work, agent("idle", { agentStatus: "idle" })])).toBe(
      null,
    );
    expect(nextTarget([ask], {}, { activeVisibleId: "ask" })).toBe(null);
    expect(nextTarget([])).toBe(null);
  });
});

describe("clampPanelWidth", () => {
  test("bounds at 768, 1280 and 2560 px windows", () => {
    expect(clampPanelWidth(100, 768)).toBe(180);
    expect(clampPanelWidth(500, 768)).toBe(384);
    expect(clampPanelWidth(300, 768)).toBe(300);
    expect(clampPanelWidth(900, 1280)).toBe(640);
    expect(clampPanelWidth(639.6, 1280)).toBe(640);
    expect(clampPanelWidth(900, 2560)).toBe(640);
    expect(clampPanelWidth(120, 2560)).toBe(180);
  });

  test("never below the 180 px floor, even in a tiny window", () => {
    expect(clampPanelWidth(300, 300)).toBe(180);
  });

  test("a non-number falls back to the 240 px default", () => {
    expect(clampPanelWidth(Number.NaN, 1440)).toBe(240);
  });

  test("storedPanelWidth: only a finite positive number counts", () => {
    expect(storedPanelWidth(320)).toBe(320);
    for (const bad of [null, undefined, 0, -5, "300", Number.NaN, Infinity]) {
      expect(storedPanelWidth(bad)).toBe(null);
    }
  });
});

describe("tooltipFor", () => {
  test("names the rule and the manifest version (design 1.9)", () => {
    expect(
      tooltipFor(
        agent("a", {
          agentStatus: "blocked",
          agentStatusRule: "live_blocked_form",
          agentRulesVersion: "claude@2026.10.11.1",
        }),
      ),
    ).toBe("Needs your answer · rule live_blocked_form (claude@2026.10.11.1)");
  });

  test("without a screen-rule status it says where the tier came from", () => {
    expect(tooltipFor(agent("a", { attention: att("needs-input", 2) }))).toBe(
      "Needs your answer · from the agent's notification",
    );
    expect(tooltipFor(agent("a", { agentState: "thinking" }))).toBe("Working");
  });
});

describe("seen map", () => {
  test("sanitize drops invalid entries", () => {
    expect(
      sanitizeSeenMap({ a: 3, b: "4", c: -1, d: 0, e: Number.NaN, f: 5 }),
    ).toEqual({ a: 3, f: 5 });
    expect(sanitizeSeenMap(null)).toEqual({});
    expect(sanitizeSeenMap([1, 2])).toEqual({});
  });

  test("merge keeps the per-id max and at most 200 entries", () => {
    expect(mergeSeenMaps({ a: 5, b: 2 }, { a: 3, b: 9, c: 1 })).toEqual({
      a: 5,
      b: 9,
      c: 1,
    });
    const big = {};
    for (let i = 1; i <= 250; i += 1) big[`id-${i}`] = i;
    const merged = mergeSeenMaps(big, {});
    expect(Object.keys(merged)).toHaveLength(200);
    expect(merged["id-250"]).toBe(250);
    expect(merged["id-50"]).toBeUndefined();
  });
});

test("sessionIdFromDeepLink accepts only a UUID", () => {
  const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
  expect(sessionIdFromDeepLink(id)).toBe(id);
  expect(sessionIdFromDeepLink(` ${id} `)).toBe(id);
  for (const bad of ["", "abc", "../x", `${id};x`, null, 5]) {
    expect(sessionIdFromDeepLink(bad)).toBe(null);
  }
});

test("renderAgentListHtml: counts, Next, groups and escaped rows", () => {
  const html = renderAgentListHtml(
    [
      agent("ask", { agentStatus: "blocked", name: "<b>x</b>" }),
      agent("w", { agentStatus: "working" }),
    ],
    {},
    { getTitle: (s) => s.name || s.id },
  );
  expect(html).toContain("1 needs you · 1 working");
  expect(html).toContain('data-agents-next ');
  expect(html).not.toContain("data-agents-next disabled");
  expect(html).toContain('data-agent-session-id="ask"');
  expect(html).toContain("&lt;b&gt;x&lt;/b&gt;");
  expect(html).not.toContain("<b>x</b>");
  expect(html).toContain(">Needs you<");

  const none = renderAgentListHtml([agent("w", { agentStatus: "working" })], {});
  expect(none).toContain("data-agents-next disabled");
  expect(none).toContain('title="Nothing needs you"');
});

// The session title (audit 2026-12-11, H3): three agents in one folder read
// apart by their titles; the folder stays the group heading.
test("renderAgentListHtml: rows show each agent's title, the folder heads the group", () => {
  const html = renderAgentListHtml(
    [
      agent("a", { cwd: "/w/shop-api", agentStatus: "working", agentTitle: "Fix the login bug" }),
      agent("b", { cwd: "/w/shop-api", agentStatus: "idle", agentTitle: "Write the payment tests" }),
      agent("c", { cwd: "/w/shop-api", agentStatus: "idle", agentName: "codex", agentTitle: "Review the API docs" }),
      agent("d", { cwd: "/w/shop-api", agentStatus: "idle", agentTitle: "<img src=x onerror=alert(1)>" }),
      agent("e", { cwd: "/w/shop-api", agentStatus: "idle", agentTitle: "Named", name: "billing" }),
    ],
    {},
  );
  const titles = [...html.matchAll(/class="agents-row-title">([^<]*)</g)].map((m) => m[1]);
  expect(titles.sort()).toEqual(
    ["&lt;img src=x onerror=alert(1)&gt;", "Fix the login bug", "Review the API docs", "Write the payment tests", "billing"].sort(),
  );
  expect(html).toContain('<span class="agents-group-name">shop-api</span><span class="agents-group-count">5</span>');
  expect(html).not.toContain("<img");
});

describe("showSummaryChip (phone)", () => {
  test("shown while an agent runs, hidden with nothing to say", () => {
    expect(showSummaryChip({ agents: 1, needsYou: 0, done: 0 })).toBe(true);
    expect(showSummaryChip({ agents: 0, needsYou: 0, done: 0 })).toBe(false);
    expect(showSummaryChip(null)).toBe(false);
  });

  test("an unseen done or needs-input of a session without an agent shows it", () => {
    // A plain shell whose command finished: listed in the Sessions sheet as
    // done, so the chip must not hide it.
    const shellDone = live({
      id: "s",
      cwd: "/w",
      attention: att("done", 4),
    });
    const counts = summaryCounts([shellDone], {});
    expect(counts.agents).toBe(0);
    expect(counts.done).toBe(1);
    expect(showSummaryChip(counts)).toBe(true);

    const shellAsks = live({
      id: "q",
      cwd: "/w",
      attention: att("needs-input", 2),
    });
    const asks = summaryCounts([shellAsks], {});
    expect(asks.needsYou).toBe(1);
    expect(showSummaryChip(asks)).toBe(true);
    // Seen: nothing left to say.
    expect(showSummaryChip(summaryCounts([shellAsks], { q: 2 }))).toBe(false);
  });
});

describe("focus keeping across a re-render", () => {
  test("a key is the data-* attributes without the tier", () => {
    expect(focusKeyOf({ agentSessionId: "a", tier: "0" })).toBe(
      "agentSessionId=a",
    );
    expect(focusKeyOf({ agentSessionId: "a", tier: "2" })).toBe(
      focusKeyOf({ tier: "0", agentSessionId: "a" }),
    );
    expect(focusKeyOf({ agentsNext: "" })).toBe("agentsNext=");
    // Row and an action button of the same session differ by role.
    expect(focusKeyOf({ agentSessionId: "a" })).not.toBe(
      focusKeyOf({ agentSessionId: "a", agentAction: "resume" }),
    );
    expect(focusKeyOf({})).toBeNull();
    expect(focusKeyOf(null)).toBeNull();
  });

  test("the same session and role keeps focus when rows reorder", () => {
    const before = ["agentsNext=", "agentSessionId=a", "agentSessionId=b"];
    const after = ["agentsNext=", "agentSessionId=b", "agentSessionId=a"];
    expect(pickFocusIndex(before, "agentSessionId=a", after)).toBe(2);
    expect(pickFocusIndex(before, "agentsNext=", after)).toBe(0);
  });

  test("a removed element hands focus to the one at its old position", () => {
    const before = ["agentsNext=", "agentSessionId=a", "agentSessionId=b"];
    expect(
      pickFocusIndex(before, "agentSessionId=a", ["agentsNext=", "agentSessionId=b"]),
    ).toBe(1);
    // The last one removed: clamped to the new end.
    expect(
      pickFocusIndex(before, "agentSessionId=b", ["agentsNext=", "agentSessionId=a"]),
    ).toBe(1);
  });

  test("nothing to restore", () => {
    expect(pickFocusIndex(["x"], null, ["x"])).toBe(-1);
    expect(pickFocusIndex(["x"], "x", [])).toBe(-1);
    expect(pickFocusIndex([], "gone", ["y"])).toBe(-1);
  });

  test("rendered rows and Next carry stable keys", () => {
    const sessions = [agent("a", { agentStatus: "blocked" })];
    const html = renderAgentListHtml(sessions, {});
    expect(html).toContain('data-agent-session-id="a"');
    expect(html).toContain("data-agents-next");
    // The same model renders the same HTML (the app skips the DOM write).
    expect(renderAgentListHtml(sessions, {})).toBe(html);
  });
});

// S3: the Agents panel's "Resume" group.
describe("resumable rows", () => {
  const ended = (id, resume) => ({
    id,
    status: "inactive",
    sessionStatus: "ended",
    cwd: "/w/app",
    resume,
  });

  test("label and tooltip name the mode", () => {
    const exact = ended("a", { agent: "claude", mode: "exact", cwd: "/w/app" });
    const last = ended("b", { agent: "codex", mode: "last", cwd: "/w/app" });
    const pick = ended("c", { agent: "codex", mode: "pick", cwd: "/w/app" });
    expect(resumeLabel(exact)).toBe("Resume");
    expect(resumeLabel(last)).toBe("Resume");
    expect(resumeLabel(pick)).toBe("Resume (pick)");
    expect(resumeTooltip(exact)).toBe(
      "Resume claude in /w/app: the same conversation",
    );
    expect(resumeTooltip(last)).toBe(
      "Resume codex in /w/app. Resume uses Codex's most recent conversation in this folder",
    );
    expect(resumeTooltip(pick)).toContain("conversation picker");
    expect(tooltipFor(pick, TIER_RESUMABLE)).toBe(resumeTooltip(pick));
  });

  test("the panel renders a Resume group whose rows carry the resume flag", () => {
    const html = renderAgentListHtml(
      [
        agent("live-1"),
        ended("r-1", { agent: "codex", mode: "pick", cwd: "/w/app" }),
        ended("plain", null),
      ],
      {},
    );
    expect(html).toContain('data-group-key="__resume__"');
    expect(html).toMatch(
      /data-agent-session-id="r-1" data-tier="5" data-agent-resume="1"/,
    );
    expect(html).toContain("Resume (pick)");
    expect(html).toContain("codex");
    // Plain ended rows stay out of the panel; live rows never carry the flag.
    expect(html).not.toContain('data-agent-session-id="plain"');
    expect(html).not.toMatch(/data-agent-session-id="live-1"[^>]*data-agent-resume/);
  });
});

// --- Operator sessions (design docs/plans/2026-11-14-operator-sessions-panel-design.md)

describe("operator rows", () => {
  const {
    mergeOperatorRows,
    operatorForTerminal,
    operatorNameFromRowId,
    operatorRowId,
    isOperatorRow,
  } = require("./agent-overview");

  const own = [
    {
      id: "11111111-1111-4111-8111-111111111111",
      cwd: "/w/proj",
      agentName: "claude",
      agentStatus: "working",
      status: "active",
      sessionStatus: "active",
    },
    {
      id: "22222222-2222-4222-8222-222222222222",
      cwd: "/w/other",
      agentName: null,
      status: "active",
      sessionStatus: "active",
    },
  ];
  const ops = [
    {
      name: "myclaude-operator",
      cwd: "/w/myclaude",
      agentName: "claude",
      agentStatus: "idle",
      agentStatusRule: "live_prompt_box",
      agentRulesVersion: "claude@x",
      lastActivityAt: 1000,
      attachedTerminalId: null,
    },
    {
      name: "aispend-operator",
      cwd: "/w/proj",
      agentName: "claude",
      agentStatus: "blocked",
      agentStatusRule: "live_blocked_form",
      lastActivityAt: 2000,
      attachedTerminalId: null,
    },
  ];

  test("no operators: the very same array, so own rows and order stay", () => {
    expect(mergeOperatorRows(own, [])).toBe(own);
    expect(mergeOperatorRows(own, undefined)).toBe(own);
    expect(mergeOperatorRows(own, [{ name: "Bad Name", cwd: "/x" }])).toBe(own);
    const html = renderAgentListHtml(mergeOperatorRows(own, []), {});
    expect(html).toBe(renderAgentListHtml(own, {}));
  });

  test("each operator is one row with its folder, agent and status tier", () => {
    const merged = mergeOperatorRows(own, ops);
    expect(merged.slice(0, 2)).toEqual(own);
    const rows = merged.slice(2);
    expect(rows.map((r) => r.id)).toEqual([
      "operator:myclaude-operator",
      "operator:aispend-operator",
    ]);
    expect(rows.every(isOperatorRow)).toBe(true);
    expect(statusTier(rows[0])).toBe(TIER_IDLE);
    expect(statusTier(rows[1])).toBe(TIER_NEEDS_YOU);
    // An operator whose agent was not recognised is still an idle agent row.
    const unknown = mergeOperatorRows([], [{ name: "x", cwd: "/w" }])[0];
    expect(statusTier(unknown)).toBe(TIER_IDLE);
  });

  test("the attached view is left out: the operator row stands for it", () => {
    const view = {
      id: "33333333-3333-4333-8333-333333333333",
      cwd: "/w/myclaude",
      attachedOperator: "myclaude-operator",
      status: "active",
      sessionStatus: "active",
    };
    const handTyped = { ...view, id: "44444444-4444-4444-8444-444444444444" };
    const withView = ops.map((op, i) =>
      i === 0 ? { ...op, attachedTerminalId: view.id } : op,
    );
    const merged = mergeOperatorRows([...own, view, handTyped], withView);
    expect(merged.map((s) => s.id)).not.toContain(view.id);
    expect(merged.map((s) => s.id)).not.toContain(handTyped.id);
    // A view of an operator that is not listed stays an ordinary row.
    const orphan = { ...view, attachedOperator: "ended-one" };
    expect(mergeOperatorRows([orphan], ops)[0]).toBe(orphan);
    expect(operatorForTerminal(view.id, [view], withView)).toBe("myclaude-operator");
    expect(operatorForTerminal(handTyped.id, [handTyped], ops)).toBe(
      "myclaude-operator",
    );
    expect(operatorForTerminal(orphan.id, [orphan], ops)).toBeNull();
    expect(operatorForTerminal(view.id, [view], [])).toBeNull();
  });

  test("counts, Next and grouping include operators", () => {
    const merged = mergeOperatorRows(own, ops);
    const counts = summaryCounts(merged, {});
    expect(counts).toMatchObject({ needsYou: 1, working: 1, idle: 1, agents: 3 });
    expect(nextTarget(merged, {})?.id).toBe("operator:aispend-operator");
    // Viewing that operator (its row is the active one) skips it.
    expect(
      nextTarget(merged, {}, { activeVisibleId: "operator:aispend-operator" }),
    ).toBeNull();
    const groups = groupSessions(merged, {});
    const proj = groups.find((g) => g.key === "/w/proj");
    expect(proj.rows.map((r) => r.session.id)).toEqual([
      "operator:aispend-operator",
      own[0].id,
    ]);
  });

  test("the row is marked as an operator that runs outside DeckTerm", () => {
    const html = renderAgentListHtml(mergeOperatorRows([], ops), {});
    expect(html).toContain('data-operator-name="aispend-operator"');
    expect(html).toContain('data-agent-session-id="operator:aispend-operator"');
    expect(html).toContain("agents-row-operator");
    expect(html).toContain(">operator</span>");
    expect(html).toContain("runs outside DeckTerm");
    expect(html).toContain("rule live_blocked_form");
    // The title is the operator's name, not its folder.
    expect(html).toContain('<span class="agents-row-title">myclaude-operator</span>');
  });

  test("in the host's pause the tooltip says how old the row is, behind its first words", () => {
    const { OPERATOR_TOOLTIP } = require("./agent-overview");
    const tooltipAt = (heldAgeMs) =>
      tooltipFor(mergeOperatorRows([], [{ ...ops[0], heldAgeMs }])[0]);
    const status = "Idle · rule live_prompt_box (claude@x)";
    for (const [heldAgeMs, age] of [
      [252_000, "4 min ago"],
      // A look that ended just now, and an age that is not known.
      [0, "0 s ago"],
      [null, "earlier"],
    ]) {
      expect(tooltipAt(heldAgeMs)).toBe(
        `${OPERATOR_TOOLTIP} · as of ${age}, as the host pauses reading · ${status}`,
      );
    }
    // Without a pause, and from an older server, there is no such field.
    const [row] = mergeOperatorRows([], ops);
    expect("heldAgeMs" in row).toBe(false);
    expect(tooltipFor(row)).toBe(`${OPERATOR_TOOLTIP} · ${status}`);
  });

  test("a held row keeps its state and its place, and the list shows its age", () => {
    const held = ops.map((op) => ({ ...op, heldAgeMs: 252_000 }));
    const merged = mergeOperatorRows(own, held);
    const plain = mergeOperatorRows(own, ops);
    expect(orderSessions(merged).map((s) => s.id)).toEqual(orderSessions(plain).map((s) => s.id));
    expect(summaryCounts(merged)).toEqual(summaryCounts(plain));
    const html = renderAgentListHtml(merged, {});
    expect(html.split("as of 4 min ago, as the host pauses reading")).toHaveLength(ops.length + 1);
    expect(renderAgentListHtml(plain, {})).not.toContain("as the host pauses reading");
  });

  test("row ids round-trip and refuse anything else", () => {
    expect(operatorRowId("a-b")).toBe("operator:a-b");
    expect(operatorNameFromRowId("operator:a-b")).toBe("a-b");
    expect(operatorNameFromRowId("operator:A;b")).toBeNull();
    expect(operatorNameFromRowId(own[0].id)).toBeNull();
    expect(operatorNameFromRowId(null)).toBeNull();
  });
});

// --- Hostile values stay text (regression guard) ------------------------------
// Names, folders and agent words come from terminal output or the host. These
// guards pin that they reach the page as text, never as markup.

const HOSTILE = [
  "<img src=x onerror=alert(1)>",
  '"><b style="position:fixed;inset:0">x</b>',
  "'></a><a href=\"//example.invalid\">",
  "</span><script>1</script>",
];

const decodeEntities = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

// Parse an HTML string the way a browser tokenizer would (Bun's HTMLRewriter)
// into a flat element list: tag, decoded attributes, decoded direct text.
async function parseElements(html) {
  const elements = [];
  const open = [];
  await new HTMLRewriter()
    .on("*", {
      element(el) {
        const node = {
          tag: el.tagName,
          attrs: Object.fromEntries(
            [...el.attributes].map(([name, value]) => [
              name,
              decodeEntities(value),
            ]),
          ),
          text: "",
        };
        elements.push(node);
        if (el.canHaveContent) {
          open.push(node);
          el.onEndTag(() => open.pop());
        }
      },
    })
    .onDocument({
      text(chunk) {
        if (open.length) open[open.length - 1].text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  for (const node of elements) node.text = decodeEntities(node.text);
  return elements;
}

// Tag, class and attribute names of every element: the list's shape.
const shapeOf = (elements) =>
  elements.map(
    (n) => `${n.tag}.${n.attrs.class || ""}[${Object.keys(n.attrs).sort().join(",")}]`,
  );
const hasClass = (node, cls) => (node.attrs.class || "").split(" ").includes(cls);

const hostileAgentSessions = (value) => [
  agent(value, {
    agentStatus: "blocked",
    agentStatusRule: value,
    agentName: value,
    name: value,
    cwd: `/srv/${value}`,
  }),
  live({
    kind: "operator",
    id: `operator:${value}`,
    operatorName: value,
    operatorAgent: value,
    cwd: `/srv/op/${value}`,
  }),
];

for (const hostile of HOSTILE) {
  test(`renderAgentListHtml keeps ${JSON.stringify(hostile)} as text in every field`, async () => {
    const render = (value) =>
      renderAgentListHtml(hostileAgentSessions(value), {}, {
        getAge: (s) => (s.kind === "operator" ? value : "age"),
      });
    const expected = shapeOf(await parseElements(render("plain")));
    const sessions = hostileAgentSessions(hostile);
    const elements = await parseElements(render(hostile));

    // No element beyond the list's own, and no injected attribute.
    expect(shapeOf(elements)).toEqual(expected);
    expect(elements.some((n) => ["img", "b", "a", "script"].includes(n.tag))).toBe(false);

    // Next button: its title names the session that needs you.
    const next = elements.find((n) => "data-agents-next" in n.attrs);
    expect(next.attrs.title).toBe(`Go to ${hostile} (needs you)`);

    // The DeckTerm agent row: id, tooltip (with the rule), title, agent word.
    const rows = elements.filter((n) => hasClass(n, "agents-row"));
    const agentRow = rows.find((n) => n.attrs["data-agent-session-id"] === hostile);
    expect(agentRow).toBeTruthy();
    expect(agentRow.attrs.title).toBe(tooltipFor(sessions[0], statusTier(sessions[0])));
    expect(agentRow.attrs.title).toContain(hostile);
    const agentIdx = elements.indexOf(agentRow);
    const afterAgent = elements.slice(agentIdx + 1);
    expect(afterAgent.find((n) => hasClass(n, "agents-row-title")).text).toBe(hostile);
    expect(afterAgent.find((n) => hasClass(n, "agents-row-meta")).text).toBe(`${hostile} · age`);

    // The operator row: id, name attribute, name, agent word and age.
    const opRow = rows.find((n) => n.attrs["data-agent-session-id"] === `operator:${hostile}`);
    expect(opRow).toBeTruthy();
    expect(opRow.attrs["data-operator-name"]).toBe(hostile);
    expect(opRow.attrs.title).toBe(tooltipFor(sessions[1], statusTier(sessions[1])));
    const afterOp = elements.slice(elements.indexOf(opRow) + 1);
    expect(afterOp.find((n) => hasClass(n, "agents-row-title")).text).toBe(hostile);
    expect(afterOp.find((n) => hasClass(n, "agents-row-meta")).text.trim()).toBe(
      `${hostile} · ${hostile}`,
    );

    // Group headers: label as text, path and key as attributes.
    const groups = groupSessions(sessions, {});
    const sections = elements.filter((n) => n.tag === "section");
    const titles = elements.filter((n) => hasClass(n, "agents-group-title"));
    const names = elements.filter((n) => hasClass(n, "agents-group-name"));
    expect(sections.map((n) => n.attrs["data-group-key"])).toEqual(groups.map((g) => g.key));
    expect(titles.map((n) => n.attrs.title)).toEqual(groups.map((g) => g.path || g.label));
    expect(names.map((n) => n.text)).toEqual(groups.map((g) => g.label));
    expect(groups.map((g) => g.path)).toEqual([`/srv/${hostile}`, `/srv/op/${hostile}`]);
  });
}

// Slice 8 of the session-signals look (docs/plans/2026-12-12-session-signals-look.md):
// an agent's unseen error is its own tier, "Error", between Needs you and
// Done. The tier takes the next free number (7), so the numbers 0 to 6 keep
// their meaning, and sorting reads an explicit rank table.
describe("the Error tier (look slice 8)", () => {
  const AO = require("./agent-overview");
  const { sessionState } = require("./terminal-colors");

  test("an unseen error is Error, with and without agentStatus", () => {
    expect(AO.TIER_ERROR).toBe(7);
    expect(
      statusTier(agent("a", { agentStatus: "idle", attention: att("error", 5) })),
    ).toBe(AO.TIER_ERROR);
    expect(statusTier(agent("a", { attention: att("error", 5) }))).toBe(
      AO.TIER_ERROR,
    );
    // A shell without an agent that reports an error.
    expect(statusTier(live({ id: "s", attention: att("error", 5) }))).toBe(
      AO.TIER_ERROR,
    );
    // Seen: idle again.
    expect(
      statusTier(
        agent("a", { agentStatus: "idle", attention: att("error", 5) }),
        { a: 5 },
      ),
    ).toBe(TIER_IDLE);
  });

  test("an unseen done is still Done", () => {
    expect(
      statusTier(agent("a", { agentStatus: "idle", attention: att("done", 5) })),
    ).toBe(TIER_DONE);
    expect(statusTier(agent("a", { attention: att("done", 5) }))).toBe(
      TIER_DONE,
    );
  });

  test("the tier numbers 0 to 6 keep their meaning", () => {
    expect([
      TIER_NEEDS_YOU,
      TIER_DONE,
      TIER_WORKING,
      TIER_IDLE,
      TIER_NO_AGENT,
      TIER_RESUMABLE,
      TIER_ENDED,
      AO.TIER_ERROR,
    ]).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    expect(AO.TIER_LABELS[AO.TIER_ERROR]).toBe("Error");
    expect(AO.TIER_ICONS[AO.TIER_ERROR]).toBe("×");
  });

  test("the six state labels, with Error and Offline", () => {
    expect(AO.STATE_LABELS).toEqual({
      offline: "Offline",
      "needs-you": "Needs you",
      error: "Error",
      done: "Done",
      working: "Working",
      idle: "Idle",
    });
  });

  test("sort order: Needs you, Error, Done, Working, Idle", () => {
    // The most recent change first within a tier would put them the other
    // way round; the rank decides first.
    const sessions = [
      agent("idle", { agentStatus: "idle", agentStatusChangedAt: 50 }),
      agent("work", { agentStatus: "working", agentStatusChangedAt: 40 }),
      agent("done", { agentStatus: "idle", attention: att("done", 2), agentStatusChangedAt: 30 }),
      agent("err", { agentStatus: "idle", attention: att("error", 3), agentStatusChangedAt: 20 }),
      agent("ask", { agentStatus: "blocked", agentStatusChangedAt: 10 }),
    ];
    expect(orderSessions(sessions).map((s) => s.id)).toEqual([
      "ask",
      "err",
      "done",
      "work",
      "idle",
    ]);
    expect(compareSessions(sessions[3], sessions[2])).toBeLessThan(0);
    expect(compareSessions(sessions[3], sessions[4])).toBeGreaterThan(0);
    const groups = groupSessions(sessions);
    expect(groups[0].rows.map((row) => row.tier)).toEqual([0, 7, 1, 2, 3]);
  });

  test("Next visits Needs you, then Error, then Done", () => {
    const ask = agent("ask", { agentStatus: "blocked" });
    const err = agent("err", { agentStatus: "idle", attention: att("error", 3) });
    const done = agent("done", { agentStatus: "idle", attention: att("done", 4) });
    const work = agent("work", { agentStatus: "working" });
    expect(nextTarget([work, done, err, ask])?.id).toBe("ask");
    expect(nextTarget([work, done, err])?.id).toBe("err");
    expect(nextTarget([work, done, err], { err: 3 })?.id).toBe("done");
    expect(nextTarget([work, err], {}, { activeVisibleId: "err" })).toBeNull();
  });

  test("the counts and both summaries name the errors", () => {
    const sessions = [
      agent("a", { agentStatus: "blocked" }),
      agent("b", { agentStatus: "idle", attention: att("error", 2) }),
      agent("c", { agentStatus: "idle", attention: att("done", 3) }),
      agent("d", { agentStatus: "working" }),
    ];
    const counts = summaryCounts(sessions);
    expect(counts).toEqual({
      needsYou: 1,
      error: 1,
      done: 1,
      working: 1,
      idle: 0,
      agents: 4,
    });
    expect(summaryText(counts).text).toBe(
      "1 needs you · 1 error · 1 done · 1 working",
    );
    // The phone chip shows at most three groups (see the next describe).
    expect(summaryText(counts, "phone").text).toBe("● 1 · × 1 · ✓ 1");
    expect(
      summaryText(summaryCounts([agent("a"), agent("b", { agentStatus: "idle", attention: att("error", 2) }), agent("c", { attention: att("error", 4) })])).text,
    ).toBe("2 errors");
  });

  test("the phone summary for one error", () => {
    const counts = summaryCounts([
      agent("b", { agentStatus: "idle", attention: att("error", 2) }),
    ]);
    const phone = summaryText(counts, "phone");
    expect(phone.text).toBe("× 1");
    expect(phone.label).toBe("Agents: 1 error");
    expect(showSummaryChip({ agents: 0, error: 1 })).toBe(true);
  });

  test("the panel draws an error row with the red chip colours, and every other row as before", () => {
    const err = agent("err", { agentStatus: "idle", attention: att("error", 3) });
    const done = agent("done", { agentStatus: "idle", attention: att("done", 4) });
    const html = renderAgentListHtml([err, done], {}, {});
    expect(html).toContain('data-error="1"');
    expect(html).toContain(
      '<span class="agents-row-status session-chip-attention" data-tier="7" data-kind="error"><span class="agents-row-icon" aria-hidden="true">×</span><span class="agents-row-word">Error</span></span>',
    );
    expect(html).toContain(
      '<span class="agents-row-status" data-tier="1"><span class="agents-row-icon" aria-hidden="true">✓</span><span class="agents-row-word">Done</span></span>',
    );
    // Without an error the rows read exactly what they read before.
    const plain = renderAgentListHtml([done], {}, {});
    expect(plain).not.toContain("session-chip-attention");
    expect(plain).toContain('data-error="0"');
  });

  test("the tooltip of an error says so", () => {
    expect(tooltipFor(agent("a", { attention: att("error", 2) }), AO.TIER_ERROR)).toBe(
      "Reported an error · from the agent's notification",
    );
    expect(
      tooltipFor(
        agent("a", { agentStatus: "idle", attention: att("error", 2) }),
        AO.TIER_ERROR,
      ),
    ).toBe("Reported an error, not seen yet · Idle");
  });

  // Every surface computes the same six states: the Agents tiers and
  // sessionState (web/terminal-colors.js) agree on every combination.
  test("statusTier and sessionState give the same state", () => {
    const tierState = AO.TIER_STATES;
    const statuses = [null, "blocked", "working", "idle"];
    const kinds = [null, "needs-input", "done", "error", "info"];
    const agents = [null, "claude"];
    const states = [null, "thinking", "responding"];
    let checked = 0;
    for (const agentStatus of statuses)
      for (const kind of kinds)
        for (const agentName of agents)
          for (const agentState of states)
            for (const running of [false, true]) {
              const session = live({
                id: "x",
                agentName,
                agentStatus,
                agentState,
                running,
                attention: kind ? att(kind, 5) : undefined,
              });
              const tier = statusTier(session);
              const state = sessionState({
                connection: "connected",
                agentName,
                agentStatus,
                agentState,
                running,
                attention: kind,
              });
              expect({ agentStatus, kind, agentName, agentState, running, state: tierState[tier] ?? null }).toEqual({
                agentStatus,
                kind,
                agentName,
                agentState,
                running,
                state,
              });
              checked += 1;
            }
    expect(checked).toBe(240);
  });
});

// Ruling of 12 December on slice 8: the phone's top-bar chip shows at most
// three groups, in the order of urgency (needs you, error, done, working), so
// it is never wider than it was before the error tier. The spoken label and
// the tooltip keep every count; the desktop summary is unchanged.
describe("the phone summary chip shows at most three groups", () => {
  const four = { needsYou: 1, error: 1, done: 1, working: 1, idle: 0, agents: 4 };

  test("with all four kinds it leaves out working, the least urgent", () => {
    const phone = summaryText(four, "phone");
    expect(phone.text).toBe("● 1 · × 1 · ✓ 1");
    expect(phone.label).toBe(
      "Agents: 1 needs you · 1 error · 1 done · 1 working",
    );
    expect(summaryText(four).text).toBe(
      "1 needs you · 1 error · 1 done · 1 working",
    );
  });

  test("three kinds or fewer show in full, whichever they are", () => {
    expect(
      summaryText({ error: 2, done: 1, working: 3, agents: 6 }, "phone").text,
    ).toBe("× 2 · ✓ 1 · ◐ 3");
    expect(
      summaryText({ needsYou: 1, error: 1, working: 1, agents: 3 }, "phone")
        .text,
    ).toBe("● 1 · × 1 · ◐ 1");
    expect(summaryText({ error: 1, agents: 1 }, "phone").text).toBe("× 1");
  });

  test("no combination of counts gives more than three groups", () => {
    for (let mask = 1; mask < 16; mask += 1) {
      const counts = {
        needsYou: mask & 1 ? 1 : 0,
        error: mask & 2 ? 1 : 0,
        done: mask & 4 ? 1 : 0,
        working: mask & 8 ? 1 : 0,
        agents: 4,
      };
      const groups = summaryText(counts, "phone").text.split(" · ").length;
      const present = [1, 2, 4, 8].filter((bit) => mask & bit).length;
      expect({ mask, groups }).toEqual({ mask, groups: Math.min(present, 3) });
    }
  });
});

// The error icon is the multiplication sign U+00D7, not U+2715: in the phone
// chip's font U+2715 draws 10 px wide and U+00D7 7 px, as narrow as the ◐ and
// ● it can push out of the chip, so three groups are never wider than the
// widest chip before the error tier (● ✓ ◐).
test("the error icon is the narrow multiplication sign", () => {
  const AO = require("./agent-overview");
  expect(AO.TIER_ICONS[AO.TIER_ERROR]).toBe("\u00d7");
});

describe("tooltipFor a status the agent reported (OSC 7501)", () => {
  const reported = (extra) =>
    agent("a", { agentName: "codex", agentStatusRule: "osc7501", ...extra });

  test("says in plain words that the agent reported it, with no rule", () => {
    expect(
      tooltipFor(reported({ agentStatus: "working", agentStatusReported: "working" })),
    ).toBe("Working · reported by the agent");
    expect(
      tooltipFor(reported({ agentStatus: "idle", agentStatusReported: "idle" })),
    ).toBe("Idle · reported by the agent");
    expect(
      tooltipFor(reported({ agentStatus: "idle", agentStatusReported: "done" })),
    ).toBe("Idle · reported by the agent (finished)");
  });

  test("names the kind of a reported blocked", () => {
    const words = {
      permission: "asks for permission",
      question: "asks a question",
      auth: "asks you to sign in",
    };
    for (const [kind, text] of Object.entries(words)) {
      expect(
        tooltipFor(
          reported({
            agentStatus: "blocked",
            agentStatusReported: "blocked",
            agentStatusKind: kind,
          }),
        ),
      ).toBe(`Needs your answer · reported by the agent (${text})`);
    }
    // Anything else is not shown.
    expect(
      tooltipFor(
        reported({
          agentStatus: "blocked",
          agentStatusReported: "blocked",
          agentStatusKind: "<b>x</b>",
        }),
      ),
    ).toBe("Needs your answer · reported by the agent");
  });

  test("a reported error shows as idle and says so", () => {
    expect(
      tooltipFor(reported({ agentStatus: "idle", agentStatusReported: "error" })),
    ).toBe("Idle · the agent reported an error");
    expect(
      tooltipFor(
        reported({
          agentStatus: "idle",
          agentStatusReported: "done",
          attention: att("done", 5),
        }),
        TIER_DONE,
      ),
    ).toBe("Done, not seen yet · Idle · reported by the agent (finished)");
  });
});

// Look slice 9: the lists draw the design's state shapes (design 3.1). A row
// with a state gets a .state-shape element with that state's class right in
// front of its status; the glyph stays in the status as text.
describe("state shapes in the Agents rows (look slice 9)", () => {
  const AO9 = require("./agent-overview");
  const rowOf = (html, id) => {
    const start = html.indexOf(`data-agent-session-id="${id}"`);
    expect(start).toBeGreaterThan(-1);
    return html.slice(start, html.indexOf("</button>", start));
  };
  const shapeAndStatus = (state) =>
    `<span class="agents-row-state"><span class="state-shape state-${state}" aria-hidden="true"></span><span class="agents-row-status`;
  const ended = (id, resume) => ({
    id,
    status: "inactive",
    sessionStatus: "ended",
    cwd: "/w/app",
    resume,
  });

  test("each state's row has the shape of its state in front of its status", () => {
    const sessions = [
      agent("needs", { agentStatus: "blocked" }),
      agent("err", { agentStatus: "idle", attention: att("error", 3) }),
      agent("done", { agentStatus: "idle", attention: att("done", 4) }),
      agent("work", { agentStatus: "working" }),
      agent("idle", { agentStatus: "idle" }),
    ];
    const html = renderAgentListHtml(sessions, {}, {});
    for (const [id, state, tier] of [
      ["needs", "needs-you", 0],
      ["err", "error", 7],
      ["done", "done", 1],
      ["work", "working", 2],
      ["idle", "idle", 3],
    ]) {
      const row = rowOf(html, id);
      expect({ id, row: row.includes(shapeAndStatus(state)) }).toEqual({ id, row: true });
      // One shape per row, and only the class of its own state.
      expect({ id, shapes: row.split('class="state-shape').length - 1 }).toEqual({ id, shapes: 1 });
      expect(row).toContain(`data-tier="${tier}"`);
    }
  });

  test("the shape's class always comes from the state of the row's tier", () => {
    for (const [tier, state] of Object.entries(AO9.TIER_STATES)) {
      expect(["needs-you", "error", "done", "working", "idle"]).toContain(state);
      expect(AO9.TIER_LABELS[Number(tier)]).toBe(AO9.STATE_LABELS[state]);
    }
  });

  test("the glyph stays in the status as text, next to the shape", () => {
    const html = renderAgentListHtml([agent("needs", { agentStatus: "blocked" })], {}, {});
    expect(rowOf(html, "needs")).toContain(
      '<span class="state-shape state-needs-you" aria-hidden="true"></span><span class="agents-row-status" data-tier="0"><span class="agents-row-icon" aria-hidden="true">●</span><span class="agents-row-word">Needs you</span></span>',
    );
  });

  test("rows without a state (Resume, Shell) draw no shape and keep their glyph", () => {
    const html = renderAgentListHtml(
      [live({ id: "sh", cwd: "/w/app" }), ended("r-1", { agent: "codex", mode: "last", cwd: "/w/app" })],
      {},
      {},
    );
    const shell = rowOf(html, "sh");
    expect(shell).toContain('data-tier="4"');
    expect(shell).not.toContain("state-shape");
    expect(shell).toContain('<span class="agents-row-icon" aria-hidden="true">·</span><span class="agents-row-word">Shell</span>');
    const resume = rowOf(html, "r-1");
    expect(resume).toContain('data-tier="5"');
    expect(resume).not.toContain("state-shape");
    expect(resume).toContain('<span class="agents-row-icon" aria-hidden="true">↺</span><span class="agents-row-word">Resume</span>');
  });
});

// Look slice 11 (docs/plans/2026-12-12-session-signals-look.md): the Next
// button says where it goes. "Next request" (amber) when the session it goes
// to needs you, "Next done" (neutral) when only done or error sessions are
// left to visit, and the disabled "Next" with "Nothing needs you" as before.
describe("nextButton (look slice 11)", () => {
  const ask = agent("ask", { agentStatus: "blocked", name: "api" });
  const err = agent("err", { agentStatus: "idle", attention: att("error", 3), name: "web" });
  const done = agent("done", { agentStatus: "idle", attention: att("done", 4), name: "docs" });
  const work = agent("work", { agentStatus: "working" });
  const getTitle = (s) => s.name || s.id;

  test('"Next request" when the session it goes to needs you', () => {
    const model = nextButton([work, done, err, ask], {}, { getTitle });
    expect(model.target?.id).toBe("ask");
    expect(model.kind).toBe("request");
    expect(model.label).toBe("Next request");
    expect(model.title).toBe("Go to api (needs you)");
    expect(model.ariaLabel).toBe("Next request: Go to api (needs you)");
  });

  test('"Next done" when only an error or a done session is left', () => {
    const toError = nextButton([work, done, err], {}, { getTitle });
    expect(toError.target?.id).toBe("err");
    expect(toError.kind).toBe("done");
    expect(toError.label).toBe("Next done");
    expect(toError.title).toBe("Go to web (error)");
    expect(toError.ariaLabel).toBe("Next done: Go to web (error)");
    const toDone = nextButton([work, done, err], { err: 3 }, { getTitle });
    expect(toDone.target?.id).toBe("done");
    expect(toDone.kind).toBe("done");
    expect(toDone.label).toBe("Next done");
    expect(toDone.title).toBe("Go to docs (done)");
  });

  test('the session in view that needs you is skipped, so Next says "Next done"', () => {
    const model = nextButton([ask, done], {}, { getTitle, activeVisibleId: "ask" });
    expect(model.target?.id).toBe("done");
    expect(model.kind).toBe("done");
    expect(model.label).toBe("Next done");
  });

  test('disabled "Next" with "Nothing needs you" when nothing is left, as before', () => {
    for (const sessions of [[work], [], [ask]]) {
      const model = nextButton(sessions, {}, { getTitle, activeVisibleId: "ask" });
      expect(model).toEqual({
        target: null,
        kind: "",
        label: "Next",
        title: "Nothing needs you",
        ariaLabel: "Next agent: Nothing needs you",
      });
    }
  });

  test("renderAgentListHtml writes the label and its kind on the button", () => {
    const button = (html) => /<button[^>]*data-agents-next[^>]*>[^<]*<\/button>/.exec(html)?.[0] || "";
    const request = button(renderAgentListHtml([work, done, ask], {}, { getTitle }));
    expect(request).toContain('data-next-kind="request"');
    expect(request).toContain(">Next request</button>");
    expect(request).toContain('aria-label="Next request: Go to api (needs you)"');
    expect(request).toContain('title="Go to api (needs you)"');
    const toDone = button(renderAgentListHtml([work, done], {}, { getTitle }));
    expect(toDone).toContain('data-next-kind="done"');
    expect(toDone).toContain(">Next done</button>");
    const none = button(renderAgentListHtml([work], {}, { getTitle }));
    expect(none).toContain("data-agents-next disabled");
    expect(none).not.toContain("data-next-kind");
    expect(none).toContain(">Next</button>");
    expect(none).toContain('aria-label="Next agent: Nothing needs you"');
  });

  test("the Sessions sheet's Next takes the same label, kind and names from nextButton", () => {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const start = app.indexOf('const bar = document.getElementById("sessions-agents-bar");');
    expect(start).toBeGreaterThan(-1);
    const block = app.slice(start, app.indexOf("\n  }\n", start));
    expect(block).toContain("overview.nextButton(");
    expect(block).toContain("nextBtn.dataset.nextKind = model.kind");
    expect(block).toContain("nextBtn.textContent = model.label");
    expect(block).toContain('nextBtn.setAttribute("aria-label", model.ariaLabel)');
  });
});

// --- Look slice 15: a row is marked once per real change of its state -------
import {
  rowStates,
  changedRowIds,
  nextStateChangeMark,
  markChangedRows,
  STATE_MARK_HOLD_MS,
} from "./agent-overview";

describe("state changes since the last render (look slice 15)", () => {
  const sessions = () => [
    agent("a", { agentStatus: "working" }),
    agent("b", { agentStatus: "idle" }),
    agent("c", { agentStatus: "blocked" }),
  ];

  test("each session's state by id; a plain shell has none", () => {
    const states = rowStates([...sessions(), live({ id: "s", agentName: null, cwd: "/w/app" })], {});
    expect([...states]).toEqual([
      ["a", "working"],
      ["b", "idle"],
      ["c", "needs-you"],
      ["s", ""],
    ]);
  });

  test("the same sessions twice mark nothing", () => {
    expect(changedRowIds(rowStates(sessions(), {}), rowStates(sessions(), {}))).toEqual([]);
  });

  test("the first render marks nothing", () => {
    expect(changedRowIds(null, rowStates(sessions(), {}))).toEqual([]);
  });

  test("one changed state marks one row", () => {
    const before = rowStates(sessions(), {});
    const next = sessions();
    next[0] = agent("a", { agentStatus: "blocked" });
    expect(changedRowIds(before, rowStates(next, {}))).toEqual(["a"]);
  });

  test("a new session, a removed session and a reordered list mark nothing", () => {
    const before = rowStates(sessions(), {});
    const added = [...sessions(), agent("d", { agentStatus: "working" })];
    expect(changedRowIds(before, rowStates(added, {}))).toEqual([]);
    expect(changedRowIds(before, rowStates(sessions().slice(1), {}))).toEqual([]);
    expect(changedRowIds(before, rowStates(sessions().reverse(), {}))).toEqual([]);
  });

  test("seeing a done session is a change; a row that loses its shape is not marked", () => {
    const done = [agent("a", { agentStatus: "idle", attention: att("done", 5) })];
    // Seen (seq 5): Done becomes Idle.
    expect(changedRowIds(rowStates(done, {}), rowStates(done, { a: 5 }))).toEqual(["a"]);
    // A plain shell that starts an agent gains a shape: marked.
    const shell = [live({ id: "a", agentName: null, cwd: "/w/app" })];
    const started = [agent("a", { agentStatus: "working" })];
    expect(changedRowIds(rowStates(shell, {}), rowStates(started, {}))).toEqual(["a"]);
    // The agent ends and the shell has no state again: nothing to move.
    expect(changedRowIds(rowStates(started, {}), rowStates(shell, {}))).toEqual([]);
  });

  test("a tab's mark flips once per real change and stays otherwise", () => {
    // First paint: no previous state.
    expect(nextStateChangeMark(undefined, "working", "")).toBe("");
    // The same state set again (every refresh): unchanged.
    expect(nextStateChangeMark("working", "working", "")).toBe("");
    expect(nextStateChangeMark("working", "working", "a")).toBe("a");
    // A real change flips it.
    expect(nextStateChangeMark("working", "needs-you", "")).toBe("a");
    expect(nextStateChangeMark("needs-you", "idle", "a")).toBe("b");
    expect(nextStateChangeMark("idle", "done", "b")).toBe("a");
    // Offline is the connection (a replay after each attach blips through
    // it): into or out of it is not marked.
    expect(nextStateChangeMark("working", "offline", "a")).toBe("a");
    expect(nextStateChangeMark("offline", "working", "a")).toBe("a");
    // Losing the shape (a plain shell again) keeps the mark.
    expect(nextStateChangeMark("idle", "", "a")).toBe("a");
    // A shell that gains a shape is a change.
    expect(nextStateChangeMark("", "working", "a")).toBe("b");
  });

  test("app.js marks rows only when an Agents list is rebuilt, never on its first paint, and tabs from the previous state", () => {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const render = app.slice(app.indexOf("  renderAgentsOverview() {"), app.indexOf("const counts = overview.summaryCounts("));
    expect(render).toContain("overview.changedRowIds?.(this.agentsRowStates || null, rowStates)");
    // A list not drawn in the previous render (hidden panel, new IDE view) paints fresh.
    expect(render).toContain("!this.agentsRenderedHtml.has(el) || !drawnLastTime.has(el);");
    expect(render).toContain("this.agentsLastTargets = new Set(targets);");
    expect(render).toContain("if (!firstPaint) overview.markChangedRows?.(el, changedIds);");
    // An unchanged list is still not touched.
    expect(render.indexOf("=== html) continue;")).toBeLessThan(render.indexOf("markChangedRows"));
    const tab = app.slice(app.indexOf("  applyWorkspaceTabState(tab) {"), app.indexOf("  getWorkspaceAttention("));
    // Until the server's state of every pane has arrived and the tab is
    // connected, the tab's state is being learnt: no previous state, no mark.
    const prev = tab.indexOf("const previousState = wasKnown ? tab.dataset.state : undefined;");
    expect(prev).toBeGreaterThan(-1);
    expect(prev).toBeLessThan(tab.indexOf('tab.dataset.state = state || "";'));
    expect(tab).toContain("terminal.telemetrySeen &&");
    expect(tab).toContain("terminal.hasConnected &&");
    expect(app).toContain("terminal.telemetrySeen = true;");
    expect(tab).toContain("nextStateChangeMark?.(");
  });
});

describe("a state mark lasts only as long as its motion (look slice 15)", () => {
  test("a row's mark is taken away once its motion is over, so a list or tab shown again does not play it again", () => {
    const timers = [];
    const win = { setTimeout: (fn, ms) => timers.push({ fn, ms }) };
    const row = (id) => {
      const attrs = new Map([["data-agent-session-id", id]]);
      return {
        getAttribute: (k) => (attrs.has(k) ? attrs.get(k) : null),
        setAttribute: (k, v) => attrs.set(k, String(v)),
        removeAttribute: (k) => attrs.delete(k),
        hasAttribute: (k) => attrs.has(k),
      };
    };
    const rows = [row("a"), row("b")];
    const container = { querySelectorAll: () => rows };
    expect(markChangedRows(container, ["a"], { win })).toBe(1);
    expect(rows[0].hasAttribute("data-state-changed")).toBe(true);
    expect(rows[1].hasAttribute("data-state-changed")).toBe(false);
    // One timer, longer than the longest state motion (--dur-glide, 240 ms).
    expect(timers.length).toBe(1);
    expect(timers[0].ms).toBe(STATE_MARK_HOLD_MS);
    expect(STATE_MARK_HOLD_MS).toBeGreaterThan(240);
    expect(STATE_MARK_HOLD_MS).toBeLessThanOrEqual(1000);
    timers[0].fn();
    expect(rows[0].hasAttribute("data-state-changed")).toBe(false);
    // The tab's mark goes the same way after the same time.
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const tab = app.slice(app.indexOf("  applyWorkspaceTabState(tab) {"), app.indexOf("  getWorkspaceAttention("));
    expect(tab).toContain("STATE_MARK_HOLD_MS");
    expect(tab).toContain("delete shape.dataset.stateChange;");
  });
});


// --- Look polish A ----------------------------------------------------------
// docs/plans/2026-12-12-session-signals-look.md, Delivery record "Polish A".
import {
  summaryParts,
  fillSummary,
  agentChipState,
  STATE_LABELS,
} from "./agent-overview";

// A stand-in element: children are spans or text nodes, textContent is
// theirs joined, as in the page.
function fakeElement(doc, tag) {
  const el = {
    tagName: tag,
    ownerDocument: doc,
    className: "",
    childNodes: [],
    get children() {
      return el.childNodes.filter((node) => node.tagName);
    },
    get textContent() {
      return el.childNodes.map((node) => node.textContent).join("");
    },
    set textContent(value) {
      el.childNodes = value === "" ? [] : [doc.createTextNode(String(value))];
    },
    replaceChildren(...nodes) {
      el.childNodes = nodes;
    },
  };
  return el;
}

function fakeDocument() {
  const doc = {
    createElement: (tag) => fakeElement(doc, tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  };
  return doc;
}

describe("the summary keeps a count with its word (look polish A)", () => {
  const four = "1 needs you · 1 error · 1 done · 1 working";

  test("summaryParts cuts after each ·, and the parts joined by spaces are the text", () => {
    expect(summaryParts(four)).toEqual(["1 needs you ·", "1 error ·", "1 done ·", "1 working"]);
    expect(summaryParts(four).join(" ")).toBe(four);
    expect(summaryParts("All agents idle")).toEqual(["All agents idle"]);
    expect(summaryParts(summaryText(summaryCounts([])).text)).toEqual(["No agents running"]);
  });

  test("fillSummary puts each part in a span of its own and leaves the text as it was", () => {
    const doc = fakeDocument();
    const el = fakeElement(doc, "div");
    expect(fillSummary(el, four)).toBe(true);
    expect(el.textContent).toBe(four);
    expect(el.children.map((span) => [span.tagName, span.className, span.textContent])).toEqual([
      ["span", "agents-summary-part", "1 needs you ·"],
      ["span", "agents-summary-part", "1 error ·"],
      ["span", "agents-summary-part", "1 done ·"],
      ["span", "agents-summary-part", "1 working"],
    ]);
    // Between two parts only a plain space, where the line may break.
    expect(el.childNodes.filter((node) => !node.tagName).map((node) => node.textContent)).toEqual([" ", " ", " "]);
    // The same text again changes nothing.
    expect(fillSummary(el, four)).toBe(false);
  });

  test("a summary of one part stays plain text, and a missing element is no error", () => {
    const doc = fakeDocument();
    const el = fakeElement(doc, "div");
    fillSummary(el, four);
    expect(fillSummary(el, "All agents idle")).toBe(true);
    expect(el.textContent).toBe("All agents idle");
    expect(el.children).toEqual([]);
    expect(fillSummary(el, "All agents idle")).toBe(false);
    expect(fillSummary(null, four)).toBe(false);
  });

  test("app.js fills the Agents lists' summary and the Sessions bar's summary in parts", () => {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const replace = app.slice(app.indexOf("  replaceAgentsListHtml(el, html) {"), app.indexOf("  async activateAgentSession("));
    expect(replace).toContain("el.innerHTML = html;");
    expect(replace).toContain('overview?.fillSummary?.(\n      el.querySelector(".agents-summary"),');
    const render = app.slice(app.indexOf("  renderAgentsOverview() {"), app.indexOf("  agentsListFocusables(el) {"));
    expect(render).toContain("overview.fillSummary(summary, overview.summaryText(counts).text)");
    expect(render).not.toContain("summary.textContent =");
  });
});

describe("the Sessions sheet names a state with the Agents panel's word (look polish A)", () => {
  const words = Object.values(STATE_LABELS).map((word) => word.toLowerCase());

  test("the agent pill says the screen status in the states' words", () => {
    expect(agentChipState({ agentStatus: "blocked" })).toBe("needs you");
    expect(agentChipState({ agentStatus: "working" })).toBe("working");
    expect(agentChipState({ agentStatus: "idle" })).toBe("idle");
    expect(agentChipState({ agentStatus: " Idle " })).toBe("idle");
    // The status wins over the output state, as before.
    expect(agentChipState({ agentStatus: "idle", agentState: "thinking" })).toBe("idle");
  });

  test("thinking and responding are both Working, and a fresh needs-input is Needs you", () => {
    expect(agentChipState({ agentState: "thinking" })).toBe("working");
    expect(agentChipState({ agentState: "responding" })).toBe("working");
    expect(agentChipState({ freshNeedsInput: true })).toBe("needs you");
    expect(agentChipState({ freshNeedsInput: true, agentState: "thinking" })).toBe("needs you");
  });

  test("no word where the attention pill already says Needs you, or nothing is known", () => {
    expect(agentChipState({ agentStatus: "blocked", attentionKind: "needs-input" })).toBe("");
    expect(agentChipState({ freshNeedsInput: true, attentionKind: "needs-input" })).toBe("");
    expect(agentChipState({})).toBe("");
    expect(agentChipState()).toBe("");
  });

  test("every word the agent pill can say is one of the states' words", () => {
    const said = new Set();
    for (const agentStatus of [null, "blocked", "working", "idle"]) {
      for (const agentState of [null, "thinking", "responding"]) {
        for (const attentionKind of ["", "needs-input", "done", "error", "info"]) {
          for (const freshNeedsInput of [false, true]) {
            said.add(agentChipState({ agentStatus, agentState, attentionKind, freshNeedsInput }));
          }
        }
      }
    }
    said.delete("");
    expect([...said].filter((word) => !words.includes(word))).toEqual([]);
    expect([...said].sort()).toEqual(["idle", "needs you", "working"]);
  });

  test("the attention pill and the tab tooltip use the states' words, and app.js asks agentChipState", () => {
    const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
    const block = app.slice(app.indexOf("const ATTENTION_KIND_LABELS = Object.freeze({"));
    const labels = new Function(`return ${block.slice(block.indexOf("Object.freeze("), block.indexOf("});") + 2)}`)();
    expect(labels["needs-input"]).toBe(STATE_LABELS["needs-you"]);
    expect(labels.done).toBe(STATE_LABELS.done);
    expect(labels.error).toBe(STATE_LABELS.error);
    // "info" is not a state (design 3.3): its word stays.
    expect(labels.info).toBe("Notification");
    const sessions = app.slice(app.indexOf("  async refreshSessionsPanel() {"), app.indexOf("  updateSessionTerminationCountdowns() {"));
    expect(sessions).toContain("overview.agentChipState({");
    expect(sessions).not.toContain('"needs input"');
    expect(sessions).toContain("ATTENTION_KIND_LABELS[attentionKind]");
  });
});
