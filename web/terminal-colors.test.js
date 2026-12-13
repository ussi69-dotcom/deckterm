import { test, expect } from "bun:test";
import {
  hashCwdToColor,
  blendWorkspaceColors,
  getWorkspaceSignalDescriptors,
  getPrimaryWorkspaceSignal,
  formatRecentToolsTooltip,
  isAgentWorking,
  agentActivity,
  agentActivityWord,
} from "./terminal-colors";

test("hashCwdToColor is stable", () => {
  expect(hashCwdToColor("/home/user")).toBe(hashCwdToColor("/home/user"));
});

test("blendWorkspaceColors dedupes and caps to 3", () => {
  const colors = blendWorkspaceColors(["#111", "#111", "#222", "#333", "#444"]);
  expect(colors.length).toBe(3);
  expect(colors).toEqual(["#111", "#222", "#333"]);
});

test("getPrimaryWorkspaceSignal prioritizes running over passive workspace signals", () => {
  expect(
    getPrimaryWorkspaceSignal({
      running: true,
      ports: [4174, 3000],
      isWorktree: true,
      cwd: "/home/deploy/deckterm",
    }),
  ).toEqual({
    color: hashCwdToColor("/home/deploy/deckterm"),
    primarySignal: { key: "running", label: "Running", priority: 2 },
  });
});

test("getPrimaryWorkspaceSignal prioritizes agent label over generic running", () => {
  expect(
    getPrimaryWorkspaceSignal({
      running: true,
      agentName: "codex",
      agentState: "thinking",
      cwd: "/home/deploy/deckterm",
    }),
  ).toEqual({
    color: hashCwdToColor("/home/deploy/deckterm"),
    primarySignal: {
      key: "agent",
      label: "Codex",
      priority: 1,
    },
  });
});

test("getWorkspaceSignalDescriptors keeps agent label stable while responding", () => {
  expect(
    getWorkspaceSignalDescriptors({
      running: true,
      agentName: "claude",
      agentState: "responding",
    }),
  ).toEqual([
    {
      key: "agent-responding",
      label: "Claude",
      priority: 1,
    },
    { key: "running", label: "Running", priority: 2 },
  ]);
});

test("getWorkspaceSignalDescriptors produces stable worktree and port descriptors", () => {
  expect(
    getWorkspaceSignalDescriptors({
      running: false,
      ports: [4174, 3000, 4174, 8080],
      isWorktree: true,
    }),
  ).toEqual([
    {
      key: "ports:3000,4174,8080",
      label: "Ports 3000, 4174, 8080",
      priority: 3,
    },
    { key: "worktree", label: "Worktree", priority: 4 },
  ]);
});

test("getPrimaryWorkspaceSignal keeps cwd color behavior deterministic", () => {
  const first = getPrimaryWorkspaceSignal({
    running: false,
    ports: [],
    isWorktree: false,
    cwd: "/srv/worktrees/api",
  });
  const second = getPrimaryWorkspaceSignal({
    running: false,
    ports: [],
    isWorktree: false,
    cwd: "/srv/worktrees/api",
  });

  expect(first).toEqual(second);
  expect(first.color).toBe(hashCwdToColor("/srv/worktrees/api"));
  expect(first.primarySignal).toBeNull();
});

test("formatRecentToolsTooltip formats last-N lines in order, most recent last", () => {
  const recentTools = [
    { name: "Read", summary: "app.js", at: 1 },
    { name: "Edit", summary: "app.js", at: 2 },
    { name: "Bash", summary: "ls -la", at: 3 },
    { name: "Grep", summary: "foo", at: 4 },
    { name: "Write", summary: "bar.txt", at: 5 },
    { name: "Bash", summary: "npm test", at: 6 },
  ];
  expect(formatRecentToolsTooltip(recentTools)).toBe(
    [
      "Edit · app.js",
      "Bash · ls -la",
      "Grep · foo",
      "Write · bar.txt",
      "Bash · npm test",
    ].join("\n"),
  );
});

test("formatRecentToolsTooltip renders name-only when summary is empty", () => {
  expect(formatRecentToolsTooltip([{ name: "Bash", summary: "", at: 1 }])).toBe(
    "Bash",
  );
});

test("formatRecentToolsTooltip skips entries without a string name", () => {
  const recentTools = [
    { name: "Bash", summary: "ls", at: 1 },
    { summary: "no name", at: 2 },
    { name: 42, summary: "not a string name", at: 3 },
    { name: "Grep", summary: "ok", at: 4 },
  ];
  expect(formatRecentToolsTooltip(recentTools)).toBe(
    ["Bash · ls", "Grep · ok"].join("\n"),
  );
});

test("formatRecentToolsTooltip returns empty string for empty/non-array input", () => {
  expect(formatRecentToolsTooltip([])).toBe("");
  expect(formatRecentToolsTooltip(null)).toBe("");
  expect(formatRecentToolsTooltip(undefined)).toBe("");
  expect(formatRecentToolsTooltip("not-an-array")).toBe("");
});

test("formatRecentToolsTooltip respects a custom limit", () => {
  const recentTools = [
    { name: "One", summary: "", at: 1 },
    { name: "Two", summary: "", at: 2 },
    { name: "Three", summary: "", at: 3 },
  ];
  expect(formatRecentToolsTooltip(recentTools, { limit: 2 })).toBe(
    ["Two", "Three"].join("\n"),
  );
});

test("isAgentWorking follows the screen status and falls back to output flow", () => {
  expect(isAgentWorking({ agentStatus: "working", agentState: null })).toBe(true);
  // An idle or blocked agent whose spinner still streams output is not working.
  expect(isAgentWorking({ agentStatus: "idle", agentState: "thinking" })).toBe(false);
  expect(isAgentWorking({ agentStatus: "blocked", agentState: "responding" })).toBe(false);
  // No screen status yet: output flow decides.
  expect(isAgentWorking({ agentStatus: null, agentState: "responding" })).toBe(true);
  expect(isAgentWorking({ agentStatus: null, agentState: "thinking" })).toBe(true);
  expect(isAgentWorking({ agentStatus: null, agentState: null })).toBe(false);
  expect(isAgentWorking()).toBe(false);
});

test("agentActivity prefers the screen status over output flow", () => {
  expect(agentActivity({ agentStatus: "blocked", agentState: "responding" })).toBe("blocked");
  expect(agentActivity({ agentStatus: "idle", agentState: "thinking" })).toBe("idle");
  expect(agentActivity({ agentStatus: "working", agentState: null })).toBe("working");
  expect(agentActivity({ agentStatus: null, agentState: "Responding" })).toBe("responding");
  expect(agentActivity({ agentStatus: null, agentState: null })).toBeNull();
  expect(agentActivity()).toBeNull();
});

test("agentActivityWord names every activity and nothing otherwise", () => {
  expect(agentActivityWord({ agentStatus: "blocked" })).toBe("needs you");
  expect(agentActivityWord({ agentStatus: "working" })).toBe("working");
  expect(agentActivityWord({ agentState: "thinking" })).toBe("thinking");
  expect(agentActivityWord({})).toBe("");
});

test("the tab highlight agrees with the dot", () => {
  const key = (signals) =>
    getWorkspaceSignalDescriptors({ agentName: "claude", ...signals })[0].key;
  // Output is flowing, but the screen says the agent waits: no highlight.
  expect(key({ agentState: "responding", agentStatus: "idle" })).toBe("agent");
  expect(key({ agentState: "responding", agentStatus: "blocked" })).toBe("agent");
  expect(key({ agentState: "thinking", agentStatus: "working" })).toBe("agent-responding");
  // No screen status yet: output flow still decides.
  expect(key({ agentState: "responding" })).toBe("agent-responding");
  expect(key({ agentState: "thinking" })).toBe("agent");
});

test("every working signal maps to the same highlight as isAgentWorking for screen statuses", () => {
  for (const agentStatus of ["blocked", "working", "idle"]) {
    const [descriptor] = getWorkspaceSignalDescriptors({
      agentName: "codex",
      agentState: "thinking",
      agentStatus,
    });
    expect(descriptor.key === "agent-responding").toBe(
      isAgentWorking({ agentStatus, agentState: "thinking" }),
    );
  }
});

// Slice 6 took amber and orange out of the palette, but a folder keeps the
// colour it always had: the hash still picks one of ten slots, and only the
// two slots that held amber and orange point at a fixed substitute.
const OLD_TEN_COLOUR_PALETTE = [
  "#58a6ff",
  "#3fb950",
  "#d29922",
  "#bc8cff",
  "#f778ba",
  "#79c0ff",
  "#7ee787",
  "#ffa657",
  "#ff7b72",
  "#a371f7",
];
const OLD_AMBER_SUBSTITUTES = { "#d29922": "#a371f7", "#ffa657": "#79c0ff" };

test("the copies in web/app.js hold the same slots, and no list holds amber", () => {
  const { readFileSync } = require("node:fs");
  const { fileURLToPath } = require("node:url");
  const app = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  const list = (marker) => {
    const at = app.indexOf(marker);
    const body = app.slice(app.indexOf("[", at) + 1, app.indexOf("];", at));
    return [...body.matchAll(/"(#[0-9a-f]{6})"/g)].map((m) => m[1]);
  };
  const tabSlots = OLD_TEN_COLOUR_PALETTE.map((c) => OLD_AMBER_SUBSTITUTES[c] || c);
  expect(list("const palette = [")).toEqual(tabSlots);
  // Group colours are picked by a running index: seven slots. The third was
  // amber before slice 6 and violet after it, right beside the lilac of the
  // fourth; since slice 7 it is turquoise (the owner's choice, 13 Dec 2026).
  expect(list("const GROUP_COLORS = [")).toEqual([
    "#58a6ff", "#3fb950", "#39c5cf", "#bc8cff", "#f778ba", "#79c0ff", "#7ee787",
  ]);
  for (const colour of [...tabSlots, ...list("const GROUP_COLORS = [")]) {
    expect(["#d29922", "#ffa657"].includes(colour)).toBe(false);
  }
});

test("a folder keeps its old tab colour unless it was amber or orange", () => {
  const oldColour = (cwd) => {
    const input = cwd || "terminal";
    let hash = 2166136261;
    for (let i = 0; i < input.length; i++) {
      hash ^= input.charCodeAt(i);
      hash = Math.imul(hash, 16777619);
    }
    return OLD_TEN_COLOUR_PALETTE[(hash >>> 0) % OLD_TEN_COLOUR_PALETTE.length];
  };
  const samples = [""];
  for (let i = 0; i < 400; i++) {
    samples.push(`/home/user/project-${i}`, `/srv/app${i}/src`, `repo${i * 7}`);
  }
  let substituted = 0;
  for (const cwd of samples) {
    const before = oldColour(cwd);
    const expected = OLD_AMBER_SUBSTITUTES[before] || before;
    if (expected !== before) substituted += 1;
    expect({ cwd, colour: hashCwdToColor(cwd) }).toEqual({ cwd, colour: expected });
  }
  // Both removed slots were hit, so both substitutes were checked.
  expect(substituted).toBeGreaterThan(0);
  const seen = new Set(samples.map(hashCwdToColor));
  expect(seen.has("#d29922") || seen.has("#ffa657")).toBe(false);
  expect(seen.size).toBe(8);
});

// Slice 8 of the session-signals look: one state per session for every
// surface (design section 3.1).
test("sessionState gives Offline while the connection is not connected, whatever the agent says", () => {
  const { sessionState } = require("./terminal-colors");
  for (const connection of ["connecting", "reconnecting", "disconnected"]) {
    for (const agentStatus of ["blocked", "working", "idle", null]) {
      expect(
        sessionState({ connection, agentName: "claude", agentStatus, attention: "error" }),
      ).toBe("offline");
    }
    expect(sessionState({ connection })).toBe("offline");
  }
  expect(sessionState({ connection: "connected", agentName: "claude", agentStatus: "blocked" })).toBe("needs-you");
});

test("sessionState follows the order Offline, Needs you, Error, Done, Working, Idle", () => {
  const { sessionState } = require("./terminal-colors");
  const claude = { connection: "connected", agentName: "claude" };
  expect(sessionState({ ...claude, agentStatus: "blocked", attention: "error" })).toBe("needs-you");
  expect(sessionState({ ...claude, attention: "needs-input" })).toBe("needs-you");
  expect(sessionState({ ...claude, agentStatus: "idle", attention: "error" })).toBe("error");
  expect(sessionState({ ...claude, attention: "error", running: true })).toBe("error");
  expect(sessionState({ ...claude, agentStatus: "idle", attention: "done" })).toBe("done");
  expect(sessionState({ ...claude, attention: "done", agentState: "thinking" })).toBe("done");
  expect(sessionState({ ...claude, agentStatus: "working", attention: "done" })).toBe("working");
  expect(sessionState({ ...claude, agentState: "responding" })).toBe("working");
  expect(sessionState({ ...claude, agentStatus: "idle" })).toBe("idle");
  expect(sessionState({ ...claude })).toBe("idle");
  // A plain shell has no state, also while it runs, unless it reports.
  expect(sessionState({ connection: "connected", running: true })).toBeNull();
  expect(sessionState({ connection: "connected", attention: "info" })).toBeNull();
  expect(sessionState({ connection: "connected", attention: "error" })).toBe("error");
  // No connection known yet: not Offline.
  expect(sessionState({ agentName: "codex", agentStatus: "working" })).toBe("working");
  expect(sessionState()).toBeNull();
});

// Look slice 10: the one state a workspace tab shows.
test("tabState gives a tab one of the six states", () => {
  const { tabState } = require("./terminal-colors");
  const claude = { connection: "connected", agentName: "claude" };
  expect(tabState({ ...claude, agentStatus: "working", attention: "needs-input", connection: "reconnecting" })).toBe("offline");
  expect(tabState({ ...claude, agentStatus: "blocked" })).toBe("needs-you");
  expect(tabState({ ...claude, agentStatus: "idle", attention: "error" })).toBe("error");
  expect(tabState({ ...claude, agentStatus: "idle", attention: "done" })).toBe("done");
  expect(tabState({ ...claude, agentStatus: "working" })).toBe("working");
  expect(tabState({ ...claude, agentStatus: "idle" })).toBe("idle");
});

test("a plain shell has no tab state, also while it runs a command", () => {
  const { tabState } = require("./terminal-colors");
  expect(tabState({ connection: "connected" })).toBeNull();
  expect(tabState({ connection: "connected", running: true })).toBeNull();
  // An info notification puts nothing on the tab (design 3.3).
  expect(tabState({ connection: "connected", attention: "info" })).toBeNull();
  expect(tabState()).toBeNull();
});

test("a non-zero exit is Error on the tab, below Offline and Needs you", () => {
  const { tabState } = require("./terminal-colors");
  expect(tabState({ connection: "connected", exitStatus: "error" })).toBe("error");
  const claude = { connection: "connected", agentName: "claude" };
  expect(tabState({ ...claude, agentStatus: "idle", exitStatus: "error" })).toBe("error");
  expect(tabState({ ...claude, agentStatus: "idle", attention: "done", exitStatus: "error" })).toBe("error");
  expect(tabState({ ...claude, agentStatus: "blocked", exitStatus: "error" })).toBe("needs-you");
  expect(tabState({ connection: "disconnected", exitStatus: "error" })).toBe("offline");
  // Ctrl+C's 130 and a running command never reach the tab as "error"
  // (web/app.js sets exitStatus only then); an empty exitStatus is no error.
  expect(tabState({ connection: "connected", exitStatus: "" })).toBeNull();
});

test("reconnecting and disconnected tabs are Offline, whatever their panes say", () => {
  const { tabState, workspaceConnection } = require("./terminal-colors");
  expect(workspaceConnection(["connected", "reconnecting"])).toBe("reconnecting");
  expect(workspaceConnection(["connecting"])).toBe("reconnecting");
  expect(workspaceConnection(["reconnecting", "disconnected"])).toBe("disconnected");
  expect(workspaceConnection(["connected", "dead"])).toBe("disconnected");
  expect(workspaceConnection(["connected", "connected"])).toBe("connected");
  expect(workspaceConnection([])).toBeNull();
  const claude = { agentName: "claude", agentStatus: "blocked" };
  for (const statuses of [["connected", "reconnecting"], ["disconnected"], ["connecting"]]) {
    expect(tabState({ ...claude, connection: workspaceConnection(statuses) })).toBe("offline");
    expect(tabState({ connection: workspaceConnection(statuses) })).toBe("offline");
  }
  expect(tabState({ ...claude, connection: workspaceConnection(["connected"]) })).toBe("needs-you");
  // No pane known yet is not Offline.
  expect(tabState({ ...claude, connection: workspaceConnection([]) })).toBe("needs-you");
});

test("web/app.js sets the tab state from tabState and the connection from workspaceConnection", () => {
  const { readFileSync } = require("node:fs");
  const { fileURLToPath } = require("node:url");
  const appJs = readFileSync(fileURLToPath(new URL("./app.js", import.meta.url)), "utf8");
  expect(appJs).toContain("TerminalColors.tabState?.(signals)");
  expect(appJs).toContain("TerminalColors.workspaceConnection?.(normalizedStatuses)");
  expect(appJs).toContain("tab.dataset.state = state || \"\";");
  expect(appJs).toContain('<span class="tab-attention state-shape" role="img" hidden></span>');
});
