import { afterEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostHold, type HostHold } from "./services/host-hold";
import { createHostReadsLedger } from "./services/host-monitor-reads";
import { setHostReadsLedger } from "./services/host-read-counter";
import {
  classifyAgentOutputPhase,
  createGitProjectRootDetector,
  createGitWorktreeDetector,
  getTerminalTelemetry,
  PROJECT_ROOT_CACHE_TTL_MS,
  inferRecoveredTmuxRuntimeState,
  inferTmuxRuntimeState,
  nextAgentMarkerActive,
  inferPolledTmuxAgentState,
  parseShellIntegrationChunk,
  resolveAgentOutputState,
  toSummaryLine,
  applyAgentAttention,
  applyTerminalNotificationEvents,
  classifyAttentionText,
  parseLatestOscTitle,
  latestOscTitleSinceCommandStart,
  sanitizeOscTitle,
  createAttentionTracker,
  createTerminalNotificationParseState,
  parseTerminalNotifications,
  sanitizeNotificationText,
  type AgentName,
  type ShellIntegrationParseState,
  type TerminalNotificationEvent,
  type TmuxRuntimeState,
} from "./telemetry";
import { evaluate } from "./agent-screen-rules";
import {
  applyAgentStatusEvaluation,
  createAgentStatusRecord,
  syncAgentStatusAgent,
  type AgentStatusRecord,
} from "./agent-status";

const START = "\x1b]9;9;deckterm;running;start\x07";
const DONE = (code: number) => `\x1b]9;9;deckterm;running;done;${code}\x07`;
const AGENT_START = (name: string) =>
  `\x1b]9;9;deckterm;agent;${name};start\x07`;
const AGENT_DONE = (name: string, code: number) =>
  `\x1b]9;9;deckterm;agent;${name};done;${code}\x07`;
const TOOL_MARKER = (name: string, summary: string) =>
  `\x1b]9;9;deckterm;tool;${name};${Buffer.from(summary, "utf8").toString("base64")}\x07`;
const RAW_TOOL_MARKER = (payload: string) => `\x1b]9;9;deckterm;${payload}\x07`;

test("parseShellIntegrationChunk emits running start and strips marker text", () => {
  const result = parseShellIntegrationChunk(`${START}hello`);

  expect(result.output).toBe("hello");
  expect(result.events).toEqual([{ type: "running-start" }]);
  expect(result.state).toEqual({
    carry: "",
    running: true,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  });
});

test("parseShellIntegrationChunk emits running done with exit code", () => {
  const initial: ShellIntegrationParseState = {
    carry: "",
    running: true,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  };

  const result = parseShellIntegrationChunk(`done${DONE(7)}`, initial);

  expect(result.output).toBe("done");
  expect(result.events).toEqual([{ type: "running-done", exitCode: 7 }]);
  expect(result.state).toEqual({
    carry: "",
    running: false,
    lastExitCode: 7,
    agentName: null,
    agentState: null,
  });
});

test("parseShellIntegrationChunk keeps incomplete marker carry across chunks", () => {
  const first = parseShellIntegrationChunk("\x1b]9;9;deckterm;running;");
  expect(first.output).toBe("");
  expect(first.events).toEqual([]);
  expect(first.state).toEqual({
    carry: "\x1b]9;9;deckterm;running;",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  });

  const second = parseShellIntegrationChunk(`start\x07prompt`, first.state);
  expect(second.output).toBe("prompt");
  expect(second.events).toEqual([{ type: "running-start" }]);
  expect(second.state).toEqual({
    carry: "",
    running: true,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  });
});

test("parseShellIntegrationChunk tracks active agent markers", () => {
  const result = parseShellIntegrationChunk(
    `${AGENT_START("codex")}hello${AGENT_DONE("codex", 0)}`,
  );

  expect(result.output).toBe("hello");
  expect(result.events).toEqual([
    { type: "agent-start", agentName: "codex" },
    { type: "agent-done", agentName: "codex", exitCode: 0 },
  ]);
  expect(result.state).toEqual({
    carry: "",
    running: false,
    lastExitCode: 0,
    agentName: null,
    agentState: null,
  });
});

// S3: the start marker may carry the agent conversation id, `sid=<uuid>`.
// The marker is pane output (forgeable), so only a lowercase UUID counts.
test("parseShellIntegrationChunk accepts a UUID sid on the agent start", () => {
  const sid = "0f0e0d0c-1111-2222-3333-444455556666";
  const result = parseShellIntegrationChunk(
    `\x1b]9;9;deckterm;agent;claude;start;sid=${sid}\x07hi`,
  );
  expect(result.output).toBe("hi");
  expect(result.events).toEqual([
    { type: "agent-start", agentName: "claude", sessionId: sid },
  ]);
  expect(result.state.agentName).toBe("claude");
});

test("parseShellIntegrationChunk drops a forged or malformed sid but keeps the start", () => {
  const forged = [
    "sid=x;$(id)",
    "sid=0f0e0d0c-1111-2222-3333-444455556666;$(id)",
    "sid=0f0e0d0c-1111-2222-3333-444455556666;sid=0f0e0d0c-1111-2222-3333-444455556667",
    "sid=0F0E0D0C-1111-2222-3333-444455556666",
    "sid=0f0e0d0c-1111-2222-3333-44445555666",
    "sid=0f0e0d0c11112222333344445555666600",
    "sid= 0f0e0d0c-1111-2222-3333-444455556666",
    "sid=0f0e0d0c-1111-2222-3333-444455556666 ",
    "id=0f0e0d0c-1111-2222-3333-444455556666",
    "sid=",
    "sid=$(id)",
    "",
  ];
  for (const extra of forged) {
    const result = parseShellIntegrationChunk(
      `\x1b]9;9;deckterm;agent;codex;start;${extra}\x07`,
    );
    expect(result.events).toEqual([{ type: "agent-start", agentName: "codex" }]);
    expect(
      (result.events[0] as { sessionId?: string }).sessionId,
    ).toBeUndefined();
    expect(result.state.agentName).toBe("codex");
  }
});

test("parseShellIntegrationChunk detects the Codex title reset at turn completion", () => {
  const initial: ShellIntegrationParseState = {
    carry: "",
    running: true,
    lastExitCode: null,
    agentName: "codex",
    agentState: "responding",
  };
  const spinner = "\x1b]0;\u280b deckterm_dev\x07";
  const completed = "\x1b]0;deckterm_dev\x07";

  const working = parseShellIntegrationChunk(spinner, initial);
  expect(working.events).toEqual([]);
  expect(working.output).toBe(spinner);

  const result = parseShellIntegrationChunk(completed, working.state);
  expect(result.events).toEqual([
    { type: "agent-turn-complete", agentName: "codex" },
  ]);
  expect(result.output).toBe(completed);
});

test("parseShellIntegrationChunk ignores a plain title before Codex is active", () => {
  const title = "\x1b]0;deckterm_dev\x07";
  const result = parseShellIntegrationChunk(title);

  expect(result.events).toEqual([]);
  expect(result.output).toBe(title);
});

test("parseShellIntegrationChunk emits a tool-used event for a well-formed tool marker", () => {
  const result = parseShellIntegrationChunk(
    `${TOOL_MARKER("Bash", "ls -la /tmp")}hello`,
  );

  expect(result.output).toBe("hello");
  expect(result.events).toEqual([
    { type: "tool-used", name: "Bash", summary: "ls -la /tmp" },
  ]);
  expect(result.state).toEqual({
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  });
});

test("parseShellIntegrationChunk normalizes multiline/control-char tool summaries to a single line", () => {
  const summary = "line1\nline2\x1b[31m  lots   of \t space";
  const result = parseShellIntegrationChunk(TOOL_MARKER("Read", summary));

  expect(result.events).toEqual([
    { type: "tool-used", name: "Read", summary: "line1 line2 lots of space" },
  ]);
});

test("parseShellIntegrationChunk caps long tool summaries at 80 chars with an ellipsis", () => {
  const longSummary = "x".repeat(120);
  const result = parseShellIntegrationChunk(TOOL_MARKER("Grep", longSummary));

  expect(result.events).toHaveLength(1);
  const event = result.events[0];
  if (event.type !== "tool-used") throw new Error("expected tool-used event");
  expect(event.summary).toHaveLength(80);
  expect(event.summary.endsWith("…")).toBe(true);
  expect(event.summary.slice(0, 79)).toBe("x".repeat(79));
});

test("parseShellIntegrationChunk passes through tool markers with an invalid name", () => {
  for (const badName of ["9bad", "has space", "a".repeat(65)]) {
    const marker = TOOL_MARKER(badName, "irrelevant");
    const result = parseShellIntegrationChunk(marker);
    expect(result.events).toEqual([]);
    expect(result.output).toBe(marker);
  }
});

test("parseShellIntegrationChunk passes through an oversize tool marker payload", () => {
  const marker = RAW_TOOL_MARKER(`tool;Bash;${"A".repeat(3000)}`);
  const result = parseShellIntegrationChunk(marker);

  expect(result.events).toEqual([]);
  expect(result.output).toBe(marker);
});

test("parseShellIntegrationChunk passes through tool markers with the wrong part count", () => {
  for (const payload of ["tool;OnlyName", "tool;A;B;C"]) {
    const marker = RAW_TOOL_MARKER(payload);
    const result = parseShellIntegrationChunk(marker);
    expect(result.events).toEqual([]);
    expect(result.output).toBe(marker);
  }
});

test("parseShellIntegrationChunk passes through tool markers with invalid base64", () => {
  // Bad charset AND bad group lengths ("A", "AAA" — Buffer would forgive
  // these, but parity demands they pass through as malformed).
  for (const bad of ["not_base64!!!", "A", "AAA", "AAAAA", "AA=A"]) {
    const marker = RAW_TOOL_MARKER(`tool;Bash;${bad}`);
    const result = parseShellIntegrationChunk(marker);
    expect(result.events).toEqual([]);
    expect(result.output).toBe(marker);
  }
});

test("parseShellIntegrationChunk emits a tool-used event once a fragmented marker completes", () => {
  const marker = TOOL_MARKER("Bash", "ls -la /tmp");
  const splitAt = Math.floor(marker.length / 2);

  const first = parseShellIntegrationChunk(marker.slice(0, splitAt));
  expect(first.events).toEqual([]);
  expect(first.output).toBe("");
  expect(first.state.carry.length).toBeGreaterThan(0);

  const second = parseShellIntegrationChunk(marker.slice(splitAt), first.state);
  expect(second.events).toEqual([
    { type: "tool-used", name: "Bash", summary: "ls -la /tmp" },
  ]);
  expect(second.output).toBe("");
  expect(second.state.carry).toBe("");
});

test("parseShellIntegrationChunk leaves markerless output byte-identical", () => {
  const input = "just some regular terminal output\nwith no markers at all\n";
  const result = parseShellIntegrationChunk(input);

  expect(result.output).toBe(input);
  expect(result.events).toEqual([]);
  expect(result.state).toEqual({
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  });
});

test("toSummaryLine strips control sequences, collapses whitespace, and caps at 80 chars", () => {
  expect(toSummaryLine("hello   world")).toBe("hello world");
  expect(toSummaryLine("line1\nline2\x1b[31m  lots   of \t space")).toBe(
    "line1 line2 lots of space",
  );

  const capped = toSummaryLine("y".repeat(200));
  expect(capped).toHaveLength(80);
  expect(capped.endsWith("…")).toBe(true);
});

test("classifyAgentOutputPhase treats codex spinner title updates as thinking", () => {
  const phase = classifyAgentOutputPhase(
    "codex",
    "\x1b]0;\u280b deckterm_dev\x07",
  );

  expect(phase).toBe("thinking");
});

test("classifyAgentOutputPhase treats visible agent text as responding", () => {
  const phase = classifyAgentOutputPhase("codex", "Hello from agent");

  expect(phase).toBe("responding");
});

test("resolveAgentOutputState ignores startup codex text before user prompt", () => {
  const nextState = resolveAgentOutputState({
    currentState: "thinking",
    classifiedState: "responding",
    hasUserPrompted: false,
  });

  expect(nextState).toBe("thinking");
});

test("resolveAgentOutputState keeps responding sticky during a response", () => {
  const nextState = resolveAgentOutputState({
    currentState: "responding",
    classifiedState: "thinking",
    hasUserPrompted: true,
  });

  expect(nextState).toBe("responding");
});

test("inferRecoveredTmuxRuntimeState restores active codex session after restart", () => {
  const state = inferRecoveredTmuxRuntimeState({
    paneCurrentCommand: "node",
    processTree: [
      "/bin/bash --rcfile /tmp/deckterm-bash-integration.rc -i",
      "node /home/deploy/.bun/bin/codex --dangerously-bypass-approvals-and-sandbox",
      "/home/deploy/.bun/install/global/node_modules/@openai/codex-linux-x64/vendor/x86_64-unknown-linux-musl/codex/codex --dangerously-bypass-approvals-and-sandbox",
    ],
    capture: "› user prompt\n\nHello from agent",
  });

  expect(state).toEqual({
    running: true,
    agentName: "codex",
    agentState: "responding",
  });
});

test("inferRecoveredTmuxRuntimeState keeps claude in thinking when pane shows working", () => {
  const state = inferRecoveredTmuxRuntimeState({
    paneCurrentCommand: "node",
    processTree: [
      "/bin/bash --rcfile /tmp/deckterm-bash-integration.rc -i",
      "node /usr/local/bin/claude",
      "/usr/local/lib/node_modules/@anthropic-ai/claude-code/bin/claude",
    ],
    capture: "Working...\nRunning stop hooks",
  });

  expect(state).toEqual({
    running: true,
    agentName: "claude",
    agentState: "thinking",
  });
});

test("inferPolledTmuxAgentState keeps idle codex session in thinking when capture is unchanged", () => {
  const capture =
    "› previous prompt\n\n" +
    "• Older response text\n\n" +
    "› Summarize recent commits\n\n" +
    "gpt-5.4 high · ~/deckterm_dev · dev";

  const state = inferPolledTmuxAgentState({
    agentName: "codex",
    previousCapture: capture,
    capture,
  });

  expect(state).toBe("thinking");
});

test("inferPolledTmuxAgentState marks codex responding only when new output appears", () => {
  const previousCapture = "› previous prompt\n";
  const capture = `${previousCapture}\nHello from agent`;

  const state = inferPolledTmuxAgentState({
    agentName: "codex",
    previousCapture,
    capture,
  });

  expect(state).toBe("responding");
});

test("inferTmuxRuntimeState recovers last exit code from tmux capture markers after prompt returns", () => {
  const state = inferTmuxRuntimeState({
    paneCurrentCommand: "bash",
    capture: `prompt\n${START}printf 'listening on port 4174'\n${DONE(0)}prompt`,
    previousCapture: "",
    previousState: {
      running: true,
      lastExitCode: null,
      agentName: null,
      agentState: null,
    },
    hasUserPrompted: false,
  });

  expect(state).toEqual({
    running: false,
    lastExitCode: 0,
    agentName: null,
    agentState: null,
    agentMissedSamples: 0,
  });
});

test("inferTmuxRuntimeState keeps explicit agent markers active even when tmux reports idle bash", () => {
  const state = inferTmuxRuntimeState({
    paneCurrentCommand: "bash",
    capture: `${AGENT_START("codex")}OpenAI Codex\n\x1b]0;\u280b deckterm_dev\x07`,
    previousCapture: "",
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "codex",
      agentState: "thinking",
    },
    hasUserPrompted: false,
  });

  expect(state).toEqual({
    running: false,
    lastExitCode: null,
    agentName: "codex",
    agentState: "thinking",
    agentMissedSamples: 0,
  });
});

test("inferTmuxRuntimeState promotes explicit agent output to responding after user prompt", () => {
  const previousCapture = `${AGENT_START("codex")}Waiting for input\n`;
  const state = inferTmuxRuntimeState({
    paneCurrentCommand: "bash",
    capture: `${previousCapture}Hello from agent`,
    previousCapture,
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "codex",
      agentState: "thinking",
    },
    hasUserPrompted: true,
  });

  expect(state).toEqual({
    running: false,
    lastExitCode: null,
    agentName: "codex",
    agentState: "responding",
    agentMissedSamples: 0,
  });
});

test("inferTmuxRuntimeState preserves explicit agent state across markerless tmux polls", () => {
  const state = inferTmuxRuntimeState({
    paneCurrentCommand: "bash",
    agentMarkerActive: true,
    capture: "OpenAI Codex\n",
    previousCapture: "OpenAI Codex\n",
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "codex",
      agentState: "thinking",
    },
    hasUserPrompted: false,
  });

  expect(state).toEqual({
    running: false,
    lastExitCode: null,
    agentName: "codex",
    agentState: "thinking",
    agentMissedSamples: 0,
  });
});

// A1: an agent found only through the process tree (no open agent;start
// marker) is dropped once the agent process is gone. The tree is sampled, so
// one empty sample is not enough: two consecutive conclusive samples are.
const CLAUDE_GONE_SAMPLE = {
  paneCurrentCommand: "bash",
  processTree: ["-bash"],
  capture: "> \n",
  previousCapture: "> \n",
  hasUserPrompted: true,
};

test("inferTmuxRuntimeState keeps a process-detected agent through one empty process sample", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    previousState: {
      running: false,
      lastExitCode: 130,
      agentName: "claude",
      agentState: "responding",
      agentMissedSamples: 0,
    },
  });

  expect(state.agentName).toBe("claude");
  expect(state.agentMissedSamples).toBe(1);
});

test("inferTmuxRuntimeState clears a process-detected agent after two consecutive empty samples", () => {
  const first = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    previousState: {
      running: false,
      lastExitCode: 130,
      agentName: "claude",
      agentState: "responding",
    },
  });
  const second = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    previousState: first,
  });

  expect(second).toEqual({
    running: false,
    lastExitCode: 130,
    agentName: null,
    agentState: null,
    agentMissedSamples: 0,
  });
});

test("inferTmuxRuntimeState resets the miss count when the agent process shows up again", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    processTree: ["-bash", "claude"],
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "claude",
      agentState: "thinking",
      agentMissedSamples: 1,
    },
  });

  expect(state.agentName).toBe("claude");
  expect(state.agentMissedSamples).toBe(0);
});

test("inferTmuxRuntimeState keeps an agent whose agent;start marker is still open", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    agentMarkerActive: true,
    previousState: {
      running: true,
      lastExitCode: null,
      agentName: "codex",
      agentState: "thinking",
      agentMissedSamples: 1,
    },
  });

  expect(state.agentName).toBe("codex");
  expect(state.agentState).toBe("thinking");
  expect(state.agentMissedSamples).toBe(0);
});

test("inferTmuxRuntimeState does not count a sample where tmux gave no pane command", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    paneCurrentCommand: "",
    processTree: [],
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "claude",
      agentState: "thinking",
      agentMissedSamples: 1,
    },
  });

  expect(state.agentName).toBe("claude");
  expect(state.agentMissedSamples).toBe(1);
});

test("inferTmuxRuntimeState does not count a sample whose process tree read failed", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    processTree: null,
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "claude",
      agentState: "thinking",
      agentMissedSamples: 1,
    },
  });

  expect(state.agentName).toBe("claude");
  expect(state.agentMissedSamples).toBe(1);
});

// While the host pauses reading, no sample knows the process tree. That the server makes "not
// known" of the empty table it then has is tested in host-monitor-api.test.ts.
test("inferTmuxRuntimeState: samples without a known process tree clear no agent, however many", () => {
  let state: TmuxRuntimeState = {
    running: false,
    lastExitCode: null,
    agentName: "claude",
    agentState: "thinking",
    agentMissedSamples: 1,
  };
  for (let sample = 0; sample < 3; sample++) {
    state = inferTmuxRuntimeState({ ...CLAUDE_GONE_SAMPLE, processTree: null, previousState: state });
    expect(state).toMatchObject({ agentName: "claude", agentMissedSamples: 1 });
  }
  // The first known tree after them counts on from there.
  expect(inferTmuxRuntimeState({ ...CLAUDE_GONE_SAMPLE, previousState: state }).agentName).toBeNull();
});

test("inferTmuxRuntimeState clears the agent at once on an explicit agent;done marker", () => {
  const state = inferTmuxRuntimeState({
    ...CLAUDE_GONE_SAMPLE,
    capture: `${AGENT_START("claude")}working\n${AGENT_DONE("claude", 0)}> `,
    previousState: {
      running: false,
      lastExitCode: null,
      agentName: "claude",
      agentState: "responding",
      agentMissedSamples: 0,
    },
  });

  expect(state.agentName).toBeNull();
  expect(state.agentState).toBeNull();
});

test("nextAgentMarkerActive opens on agent;start and closes on agent;done or a returned prompt", () => {
  const start = parseShellIntegrationChunk(AGENT_START("claude")).events;
  const done = parseShellIntegrationChunk(AGENT_DONE("claude", 0)).events;
  const prompt = parseShellIntegrationChunk(DONE(130)).events;
  const output = parseShellIntegrationChunk("plain output").events;

  expect(nextAgentMarkerActive(false, start)).toBe(true);
  expect(nextAgentMarkerActive(true, output)).toBe(true);
  expect(nextAgentMarkerActive(true, done)).toBe(false);
  // The wrapper never printed agent;done (it was interrupted) but the shell
  // prompt came back, so the wrapped agent is no longer in the foreground.
  expect(nextAgentMarkerActive(true, prompt)).toBe(false);
  expect(
    nextAgentMarkerActive(false, [...start, ...done, ...start]),
  ).toBe(true);
});

// ---------------------------------------------------------------------------
// Terminal notification escapes (OSC 9 / 777 / 99, OSC 9;4 progress)
// ---------------------------------------------------------------------------

const OSC9 = (text: string) => `\x1b]9;${text}\x07`;
const OSC777 = (title: string, body: string) =>
  `\x1b]777;notify;${title};${body}\x1b\\`;
const OSC99 = (meta: string, payload: string) =>
  `\x1b]99;${meta};${payload}\x1b\\`;
const PROGRESS = (state: number, percent?: number) =>
  `\x1b]9;4;${state}${percent === undefined ? "" : `;${percent}`}\x07`;
const TMUX_WRAP = (seq: string) =>
  `\x1bPtmux;${seq.replace(/\x1b/g, "\x1b\x1b")}\x1b\\`;

function parseAll(chunks: string[]) {
  let state = createTerminalNotificationParseState();
  const events: TerminalNotificationEvent[] = [];
  for (const chunk of chunks) {
    const result = parseTerminalNotifications(chunk, state);
    state = result.state;
    events.push(...result.events);
  }
  return { events, state };
}

test("parseTerminalNotifications reads an iTerm2 OSC 9 notification", () => {
  const { events } = parseAll([
    `before${OSC9("Claude needs your permission")}after`,
  ]);
  expect(events).toEqual([
    {
      type: "notify",
      source: "osc9",
      title: "",
      body: "Claude needs your permission",
    },
  ]);
});

test("parseTerminalNotifications ignores DeckTerm 9;9 markers and ConEmu subcommands", () => {
  const { events } = parseAll([
    "\x1b]9;9;deckterm;running;start\x07",
    "\x1b]9;9;/home/user\x07",
    "\x1b]9;1;500\x07",
    "\x1b]9;12\x07",
  ]);
  expect(events).toEqual([]);
});

test("parseTerminalNotifications keeps DeckTerm markers authoritative in the shell parser", () => {
  const chunk = `${START}${OSC9("Agent turn complete")}${DONE(0)}`;
  const shell = parseShellIntegrationChunk(chunk);
  expect(shell.events).toEqual([
    { type: "running-start" },
    { type: "running-done", exitCode: 0 },
  ]);
  const { events } = parseAll([chunk]);
  expect(events).toEqual([
    { type: "notify", source: "osc9", title: "", body: "Agent turn complete" },
  ]);
});

test("parseTerminalNotifications reads OSC 777 notify with title and body", () => {
  const { events } = parseAll([OSC777("Claude Code", "Waiting; for input")]);
  expect(events).toEqual([
    {
      type: "notify",
      source: "osc777",
      title: "Claude Code",
      body: "Waiting; for input",
    },
  ]);
});

test("parseTerminalNotifications ignores non-notify OSC 777 payloads", () => {
  expect(parseAll(["\x1b]777;preexec\x07"]).events).toEqual([]);
});

test("parseTerminalNotifications assembles a chunked kitty OSC 99 notification", () => {
  const { events } = parseAll([
    OSC99("i=7:d=0:p=title", "Claude Code"),
    OSC99("i=7:p=body", "Claude is waiting for your input"),
    OSC99("i=7:d=1:a=focus", ""),
  ]);
  expect(events).toEqual([
    {
      type: "notify",
      source: "osc99",
      title: "Claude Code",
      body: "Claude is waiting for your input",
    },
  ]);
});

test("parseTerminalNotifications decodes base64 kitty payloads and ignores unsupported payload types", () => {
  const encoded = Buffer.from("Build finished", "utf8").toString("base64");
  const { events } = parseAll([
    OSC99("i=1:p=?", ""),
    OSC99("i=2:p=icon", "abc"),
    OSC99("e=1", encoded),
  ]);
  expect(events).toEqual([
    { type: "notify", source: "osc99", title: "Build finished", body: "" },
  ]);
});

test("parseTerminalNotifications reads OSC 9;4 progress states", () => {
  const { events } = parseAll([
    PROGRESS(1, 42),
    PROGRESS(3),
    PROGRESS(2, 150),
    PROGRESS(4, 10),
    PROGRESS(0),
  ]);
  expect(events).toEqual([
    { type: "progress", state: "normal", percent: 42 },
    { type: "progress", state: "indeterminate", percent: null },
    { type: "progress", state: "error", percent: 100 },
    { type: "progress", state: "paused", percent: 10 },
    { type: "progress", state: null, percent: null },
  ]);
});

test("parseTerminalNotifications ignores malformed OSC 9;4 progress", () => {
  expect(parseAll(["\x1b]9;4;9;50\x07", "\x1b]9;4;x\x07"]).events).toEqual([]);
});

test("parseTerminalNotifications joins sequences split across chunks", () => {
  const seq = OSC777("Codex", "Approval requested: rm -rf build");
  for (let split = 1; split < seq.length; split++) {
    const { events, state } = parseAll([
      `x${seq.slice(0, split)}`,
      `${seq.slice(split)}y`,
    ]);
    expect(events).toEqual([
      {
        type: "notify",
        source: "osc777",
        title: "Codex",
        body: "Approval requested: rm -rf build",
      },
    ]);
    expect(state.carry).toBe("");
  }
});

test("parseTerminalNotifications unwraps tmux DCS passthrough (Codex/Claude inside tmux)", () => {
  const wrapped = TMUX_WRAP(OSC9("Approval requested: git push"));
  const { events } = parseAll([wrapped.slice(0, 9), wrapped.slice(9)]);
  expect(events).toEqual([
    {
      type: "notify",
      source: "osc9",
      title: "",
      body: "Approval requested: git push",
    },
  ]);
  expect(parseAll([TMUX_WRAP(PROGRESS(1, 5))]).events).toEqual([
    { type: "progress", state: "normal", percent: 5 },
  ]);
});

test("parseTerminalNotifications bounds the carry for an unterminated malicious OSC", () => {
  let state = createTerminalNotificationParseState();
  const huge = "A".repeat(64 * 1024);
  let result = parseTerminalNotifications(`\x1b]9;${huge}`, state);
  expect(result.events).toEqual([]);
  expect(result.state.carry.length).toBeLessThanOrEqual(8192);
  for (let i = 0; i < 20; i++) {
    result = parseTerminalNotifications(huge, result.state);
    expect(result.state.carry.length).toBeLessThanOrEqual(8192);
  }
  // The tail of the oversized sequence never turns into an event, and the
  // parser recovers for the next well-formed notification.
  result = parseTerminalNotifications(`tail\x07${OSC9("done")}`, result.state);
  expect(result.events).toEqual([
    { type: "notify", source: "osc9", title: "", body: "done" },
  ]);
});

test("parseTerminalNotifications sanitizes control characters and caps text at 200 chars", () => {
  const nasty = `‮evil\x00\x08\x9b31m ${"x".repeat(500)}`;
  const { events } = parseAll([OSC777(`T\x7fitle`, nasty)]);
  expect(events).toHaveLength(1);
  const event = events[0] as Extract<
    TerminalNotificationEvent,
    { type: "notify" }
  >;
  expect(event.title).toBe("Title");
  expect(event.body.startsWith("evil31m x")).toBe(true);
  expect(Array.from(event.body).length).toBeLessThanOrEqual(200);
  expect(/[\x00-\x1f\x7f-\x9f‪-‮]/.test(event.body)).toBe(false);
});

test("sanitizeNotificationText collapses whitespace and keeps unicode", () => {
  expect(sanitizeNotificationText("  hotovo\n\t✓  ")).toBe("hotovo ✓");
  expect(sanitizeNotificationText("😀".repeat(300))).toBe("😀".repeat(200));
});

test("classifyAttentionText maps Claude Code and Codex texts to attention kinds", () => {
  const cases: Array<[string, string, AgentName | null, string]> = [
    ["", "Claude needs your permission to use Bash", "claude", "needs-input"],
    ["Permission needed", "Claude needs your permission", null, "needs-input"],
    ["", "Claude is waiting for your input", "claude", "needs-input"],
    ["", "Approval requested: npm test", "codex", "needs-input"],
    ["", "Codex wants to edit src/app.ts", "codex", "needs-input"],
    ["", "Question: which branch?", "codex", "needs-input"],
    ["", "Plan mode prompt: Ship it?", "codex", "needs-input"],
    ["", "Agent turn complete", "codex", "done"],
    ["", "Fixed the failing parser test", "codex", "done"],
    ["", "Task completed", null, "done"],
    ["Build", "finished in 3s", null, "done"],
    ["", "Build failed: 3 errors", null, "error"],
    ["", "Hello there", null, "info"],
  ];
  for (const [title, body, agentName, kind] of cases) {
    expect(classifyAttentionText({ title, body }, { agentName })).toBe(
      kind as never,
    );
  }
});

test("applyTerminalNotificationEvents assigns monotonic seq and rate-limits per session", () => {
  let tracker = createAttentionTracker();
  const notify = (body: string) => ({
    type: "notify" as const,
    source: "osc9" as const,
    title: "",
    body,
  });

  let result = applyTerminalNotificationEvents(
    tracker,
    [notify("Task completed")],
    { now: 10_000, agentName: null },
  );
  tracker = result.tracker;
  expect(result.accepted).toHaveLength(1);
  expect(tracker.attention).toMatchObject({
    kind: "done",
    title: "",
    body: "Task completed",
    at: 10_000,
  });
  const firstSeq = tracker.attention!.seq;
  expect(firstSeq).toBeGreaterThanOrEqual(10_000);

  // Same-or-lower priority inside the 2 s window is dropped.
  result = applyTerminalNotificationEvents(
    tracker,
    [notify("Task completed"), notify("hello")],
    { now: 11_000, agentName: null },
  );
  tracker = result.tracker;
  expect(result.accepted).toHaveLength(0);
  expect(tracker.attention!.seq).toBe(firstSeq);

  // A higher-priority event (needs input) still gets through.
  result = applyTerminalNotificationEvents(
    tracker,
    [notify("Claude needs your permission")],
    { now: 11_500, agentName: "claude" },
  );
  tracker = result.tracker;
  expect(result.accepted.map((a) => a.kind)).toEqual(["needs-input"]);
  expect(tracker.attention!.seq).toBeGreaterThan(firstSeq);

  // After the window anything is accepted again; seq stays monotonic even if
  // the clock goes backwards.
  const before = tracker.attention!.seq;
  result = applyTerminalNotificationEvents(
    tracker,
    [notify("Task completed")],
    { now: 5_000, agentName: null },
  );
  expect(result.accepted).toHaveLength(0);
  result = applyTerminalNotificationEvents(
    result.tracker,
    [notify("Task completed")],
    { now: 20_000, agentName: null },
  );
  expect(result.accepted).toHaveLength(1);
  expect(result.tracker.attention!.seq).toBeGreaterThan(before);
});

test("applyTerminalNotificationEvents tracks and clears progress without rate limiting", () => {
  let result = applyTerminalNotificationEvents(
    createAttentionTracker(),
    [
      { type: "progress", state: "normal", percent: 10 },
      { type: "progress", state: "normal", percent: 20 },
    ],
    { now: 1_000, agentName: null },
  );
  expect(result.tracker.progress).toEqual({
    state: "normal",
    percent: 20,
    at: 1_000,
  });
  expect(result.accepted).toEqual([]);
  result = applyTerminalNotificationEvents(
    result.tracker,
    [{ type: "progress", state: null, percent: null }],
    { now: 1_100, agentName: null },
  );
  expect(result.tracker.progress).toBe(null);
});

// ---------------------------------------------------------------------------
// S1a: Codex "Action Required" title -> needs-input
// ---------------------------------------------------------------------------

function fixtureHeaderValue(file: string, key: string): string {
  const text = readFileSync(
    join(import.meta.dir, "fixtures/agent-screens", file),
    "utf8",
  );
  const header = text.split("\n---\n")[0];
  const line = header
    .split("\n")
    .find((row: string) => row.startsWith(`${key}: `));
  if (!line) throw new Error(`fixture ${file} has no ${key}`);
  return line.slice(key.length + 2);
}

const CODEX_APPROVAL_TITLE = fixtureHeaderValue(
  "codex-0.163-blocked-approval.txt",
  "title",
);
const CODEX_WORKING_TITLE = fixtureHeaderValue(
  "codex-0.163-working-timer.txt",
  "title",
);

test("parseLatestOscTitle returns the latest OSC 0/2 title with BEL or ST", () => {
  expect(parseLatestOscTitle("plain output").title).toBe(null);
  const both = parseLatestOscTitle(
    "a\x1b]0;first\x07b\x1b]2;second\x1b\\c",
  );
  expect(both.title).toBe("second");
  expect(both.state.carry).toBe("");
  // OSC 9 notifications and other OSC numbers are not titles.
  expect(parseLatestOscTitle("\x1b]9;hello\x07\x1b]10;x\x07").title).toBe(
    null,
  );
});

test("parseLatestOscTitle carries an unterminated title into the next chunk", () => {
  const first = parseLatestOscTitle("out\x1b]0;[ . ] Action Req");
  expect(first.title).toBe(null);
  expect(first.state.carry).toBe("\x1b]0;[ . ] Action Req");
  const second = parseLatestOscTitle("uired | x1\x07", first.state);
  expect(second.title).toBe("[ . ] Action Required | x1");
  // A split ST (ESC at the end of one chunk, backslash in the next).
  const splitSt = parseLatestOscTitle("\x1b]2;title\x1b");
  expect(splitSt.state.carry).toBe("\x1b]2;title\x1b");
  expect(parseLatestOscTitle("\\", splitSt.state).title).toBe("title");
});

test("sanitizeOscTitle strips control and bidi characters and caps at 256", () => {
  expect(sanitizeOscTitle("a\tb\u202ec\u0000")).toBe("a bc");
  expect(Array.from(sanitizeOscTitle("✳".repeat(400)))).toHaveLength(256);
});

// S1 retired the S1a title edge detector: the vendored codex.toml rule
// osc_title_blocked does the same through the screen-rule evaluator and the
// agent-status state machine. These are the S1a cases, run against that path.

const CODEX_APPROVAL_SCREEN = (() => {
  const text = readFileSync(
    join(import.meta.dir, "fixtures/agent-screens/codex-0.163-blocked-approval.txt"),
    "utf8",
  );
  return text.slice(text.indexOf("\n---\n", 4) + 5);
})();

function runningAgent(agent: AgentName, now: number): AgentStatusRecord {
  // Past the 3 s start grace, committed as working.
  let record = syncAgentStatusAgent(createAgentStatusRecord(), agent, now)
    .record;
  record = applyAgentStatusEvaluation(
    record,
    evaluate(agent as "claude" | "codex", {
      screen: "",
      title: agent === "codex" ? CODEX_WORKING_TITLE : "\u2810 thinking",
    }),
    { now: now + 3_000 },
  ).record;
  return record;
}

test("S1a: the captured Codex approval title fires needs-input once", () => {
  expect(CODEX_APPROVAL_TITLE).toContain("Action Required");
  const titleOnly = evaluate("codex", {
    screen: "",
    title: CODEX_APPROVAL_TITLE,
  });
  expect(titleOnly).toMatchObject({
    state: "blocked",
    ruleId: "osc_title_blocked",
    region: "osc_title",
  });

  let record = runningAgent("codex", 0);
  expect(record.status).toBe("working");
  const first = applyAgentStatusEvaluation(record, titleOnly, { now: 4_000 });
  expect(first.record.status).toBe("blocked");
  expect(first.effects).toContainEqual({ type: "push", kind: "input" });
  record = first.record;

  // The title blinks between "[ . ]" and "[ ! ]" while the approval is open;
  // a repeated Action Required title does not fire again.
  const repeat = applyAgentStatusEvaluation(
    record,
    evaluate("codex", {
      screen: CODEX_APPROVAL_SCREEN,
      title: CODEX_APPROVAL_TITLE.replace("[ . ]", "[ ! ]"),
    }),
    { now: 6_000 },
  );
  expect(repeat.effects).toEqual([]);
  expect(repeat.record.status).toBe("blocked");
});

test("S1a: a non-Codex agent and a spinner title never fire", () => {
  // Claude's rules have no title blocker: the Codex title alone is no_match.
  const claude = evaluate("claude", { screen: "", title: CODEX_APPROVAL_TITLE });
  expect(claude.state).not.toBe("blocked");
  // No agent: nothing is evaluated or raised.
  const none = applyAgentStatusEvaluation(
    createAgentStatusRecord(),
    evaluate("codex", { screen: "", title: CODEX_APPROVAL_TITLE }),
    { now: 10_000 },
  );
  expect(none.effects).toEqual([]);
  expect(none.record.status).toBe(null);
  // A spinner title is working, not blocked.
  const spinner = evaluate("codex", { screen: "", title: CODEX_WORKING_TITLE });
  expect(spinner).toMatchObject({ state: "working", ruleId: "osc_title_working" });
});

test("S1a: the raised attention carries source title and rule osc_title_blocked", () => {
  const step = applyAgentStatusEvaluation(
    runningAgent("codex", 0),
    evaluate("codex", { screen: "", title: CODEX_APPROVAL_TITLE }),
    { now: 4_000 },
  );
  const raise = step.effects.find((effect) => effect.type === "raise");
  expect(raise).toEqual({
    type: "raise",
    kind: "needs-input",
    source: "title",
    rule: "osc_title_blocked",
  });
  const applied = applyAgentAttention(createAttentionTracker(), "needs-input", {
    now: 50_000,
    source: "title",
    rule: "osc_title_blocked",
  });
  expect(applied.accepted).toMatchObject({
    kind: "needs-input",
    source: "title",
    rule: "osc_title_blocked",
    title: "",
    body: "",
    at: 50_000,
  });
  expect(applied.tracker.attention).toBe(applied.accepted);
});

test("applyAgentAttention keeps the seq and 2 s priority-window rules", () => {
  let applied = applyAgentAttention(createAttentionTracker(), "done", {
    now: 10_000,
    source: "screen",
    rule: "live_prompt_box",
  });
  const firstSeq = applied.accepted!.seq;
  // Same priority inside the window: dropped.
  let next = applyAgentAttention(applied.tracker, "done", {
    now: 11_000,
    source: "screen",
  });
  expect(next.accepted).toBe(null);
  expect(next.tracker).toBe(applied.tracker);
  // Higher priority inside the window: accepted with a larger seq.
  next = applyAgentAttention(applied.tracker, "needs-input", {
    now: 11_000,
    source: "screen",
    rule: "live_blocked_form",
  });
  expect(next.accepted!.seq).toBeGreaterThan(firstSeq);
  // After the window anything is accepted again, with a strictly larger seq.
  applied = applyAgentAttention(next.tracker, "done", {
    now: 20_000,
    source: "screen",
  });
  expect(applied.accepted!.seq).toBeGreaterThan(next.accepted!.seq);
});

test("applyAgentAttention: a screen-proven end of a prompt replaces needs-input inside the window", () => {
  const blocked = applyAgentAttention(createAttentionTracker(), "needs-input", {
    now: 10_000,
    source: "screen",
    rule: "live_blocked_form",
  });
  // Without the flag, done cannot replace needs-input within 2 s.
  expect(
    applyAgentAttention(blocked.tracker, "done", { now: 11_000, source: "screen" })
      .accepted,
  ).toBe(null);
  // blocked -> idle proved by the screen: done is accepted with a larger seq.
  const done = applyAgentAttention(blocked.tracker, "done", {
    now: 11_000,
    source: "screen",
    rule: "live_prompt_box",
    resolvesBlocked: true,
  });
  expect(done.accepted?.kind).toBe("done");
  expect(done.accepted!.seq).toBeGreaterThan(blocked.accepted!.seq);
});

// --- projectRoot (Agents panel grouping, S2) --------------------------------

function projectRootHarness(
  topLevelByCwd: Record<string, string | null>,
  allowed = ["/w"],
  hold?: HostHold,
) {
  const calls: Array<{ cwd: string; args: string[]; env?: Record<string, string> }> = [];
  let clock = 1_000;
  const detect = createGitProjectRootDetector({
    resolveAllowedPath: async (p) =>
      allowed.some((root) => p === root || p.startsWith(`${root}/`)) ? p : null,
    now: () => clock,
    runGit: async (cwd, args, env) => {
      calls.push({ cwd, args, env });
      const top = topLevelByCwd[cwd];
      return top
        ? { exitCode: 0, stdout: `${top}\n`, stderr: "" }
        : { exitCode: 128, stdout: "", stderr: "not a git repository" };
    },
    hold,
  });
  return { detect, calls, advance: (ms: number) => (clock += ms) };
}

test("projectRoot is the hardened git top level of an allowed cwd", async () => {
  const h = projectRootHarness({ "/w/app/src": "/w/app" });
  expect(await h.detect("/w/app/src")).toBe("/w/app");
  expect(h.calls).toHaveLength(1);
  // hardenGitInvocation: fsmonitor, hooks and signature checks off, no optional locks.
  expect(h.calls[0].args).toEqual([
    "-c",
    "core.fsmonitor=false",
    "-c",
    "core.hooksPath=/dev/null",
    "-c",
    "log.showSignature=false",
    "-c",
    "diff.submodule=short",
    "-c",
    "gpg.program=/dev/null",
    "-c",
    "gpg.ssh.program=/dev/null",
    "-c",
    "gpg.x509.program=/dev/null",
    "-c",
    "help.autocorrect=0",
    "-c",
    "fetch.bundleURI=",
    "rev-parse",
    "--show-toplevel",
  ]);
  expect(h.calls[0].env).toEqual({
    GIT_OPTIONAL_LOCKS: "0",
    GIT_NO_LAZY_FETCH: "1",
    GIT_ALLOW_PROTOCOL: "no_protocol",
  });
});

test("projectRoot never runs git outside the allowed roots", async () => {
  const h = projectRootHarness({ "/etc": "/etc" });
  expect(await h.detect("/etc")).toBe(null);
  expect(h.calls).toHaveLength(0);
});

test("projectRoot is null for a top level outside the allowed roots or no repo", async () => {
  const h = projectRootHarness({ "/w/sub": "/" , "/w/plain": null });
  expect(await h.detect("/w/sub")).toBe(null);
  expect(await h.detect("/w/plain")).toBe(null);
});

test("projectRoot is cached per cwd for 60 s, misses included", async () => {
  expect(PROJECT_ROOT_CACHE_TTL_MS).toBe(60_000);
  const h = projectRootHarness({ "/w/app": "/w/app" });
  await Promise.all([h.detect("/w/app"), h.detect("/w/app")]);
  await h.detect("/w/none");
  await h.detect("/w/none");
  expect(h.calls.map((c) => c.cwd)).toEqual(["/w/app", "/w/none"]);
  h.advance(59_000);
  await h.detect("/w/app");
  expect(h.calls).toHaveLength(2);
  h.advance(2_000);
  await h.detect("/w/app");
  expect(h.calls).toHaveLength(3);
});

test("projectRoot while the host pauses reading: what is known however old, and nothing kept of a new folder", async () => {
  const hold = createHostHold();
  const h = projectRootHarness({ "/w/app": "/w/app", "/w/lib": "/w/lib", "/w/new": "/w/new" }, ["/w"], hold);
  await h.detect("/w/app");
  await h.detect("/w/lib");
  hold.set("host");
  h.advance(3_600_000);
  expect(await h.detect("/w/app")).toBe("/w/app");
  expect(await h.detect("/w/new")).toBe(null);
  // Asking for the others threw no old answer away.
  expect(await h.detect("/w/lib")).toBe("/w/lib");
  expect(h.calls).toHaveLength(2);
  expect(hold.open()).toEqual([]);
  hold.set(null);
  expect(await h.detect("/w/new")).toBe("/w/new");
  expect(await h.detect("/w/app")).toBe("/w/app");
  expect(h.calls.map((c) => c.cwd)).toEqual(["/w/app", "/w/lib", "/w/new", "/w/app"]);
});

test("getTerminalTelemetry tells a worktree that is not known apart from none", async () => {
  const terminal = { cwd: "/w/app", createdAt: 0, lastActivityAt: 0, scrollback: [] };
  const flagWith = async (detectWorktree?: () => Promise<boolean | null>) =>
    (await getTerminalTelemetry(terminal, "tmux", { now: 1, detectWorktree })).isWorktree;
  expect(await flagWith(async () => null)).toBe(null);
  expect(await flagWith(async () => true)).toBe(true);
  expect(await flagWith()).toBe(false);
});

test("getTerminalTelemetry reports projectRoot (null without a detector)", async () => {
  const terminal = {
    cwd: "/w/app",
    createdAt: 0,
    lastActivityAt: 0,
    scrollback: [],
  };
  expect(
    (await getTerminalTelemetry(terminal, "tmux", { now: 1 })).projectRoot,
  ).toBe(null);
  expect(
    (
      await getTerminalTelemetry(terminal, "tmux", {
        now: 1,
        detectProjectRoot: async () => "/w/app",
      })
    ).projectRoot,
  ).toBe("/w/app");
  expect(
    (
      await getTerminalTelemetry(terminal, "tmux", {
        now: 1,
        detectProjectRoot: async () => {
          throw new Error("boom");
        },
      })
    ).projectRoot,
  ).toBe(null);
});

// Audit R5: a shell marker split across two reads.
test("parseShellIntegrationChunk: a live chunk of a tmux terminal leaves the pipe's carry alone", () => {
  // The pipe log read ends inside a marker.
  const pipe1 = parseShellIntegrationChunk("out\x1b]9;9;deckterm;running;do");
  expect(pipe1.output).toBe("out");
  expect(pipe1.state.carry).toBe("\x1b]9;9;deckterm;running;do");
  // The live stream of a tmux terminal arrives meanwhile: it is screen output
  // and is passed on whole, and the pipe's carry is kept for the pipe.
  const live = parseShellIntegrationChunk("hello world", pipe1.state, {
    markers: false,
  });
  expect(live.output).toBe("hello world");
  expect(live.events).toEqual([]);
  expect(live.state.carry).toBe("\x1b]9;9;deckterm;running;do");
  // The next pipe read completes the marker: its event is not lost.
  const pipe2 = parseShellIntegrationChunk("ne;0\x07more", live.state);
  expect(pipe2.events).toEqual([{ type: "running-done", exitCode: 0 }]);
  expect(pipe2.output).toBe("more");
  expect(pipe2.state.carry).toBe("");
});

test("parseShellIntegrationChunk carries a read that ends inside the marker's prefix", () => {
  const first = parseShellIntegrationChunk("abc\x1b]9;9;de");
  expect(first.output).toBe("abc");
  expect(first.state.carry).toBe("\x1b]9;9;de");
  const second = parseShellIntegrationChunk(
    "ckterm;running;start\x07prompt",
    first.state,
  );
  expect(second.events).toEqual([{ type: "running-start" }]);
  expect(second.output).toBe("prompt");
  expect(second.state.carry).toBe("");
  // A tail that only looks like the start of a prefix is released once the
  // next chunk shows it is not one.
  const third = parseShellIntegrationChunk("x\x1b", second.state);
  expect(third.output).toBe("x");
  const fourth = parseShellIntegrationChunk("[0mdone", third.state);
  expect(fourth.output).toBe("\x1b[0mdone");
  expect(fourth.state.carry).toBe("");
});

test("parseShellIntegrationChunk caps the carry at 8192 and lets the text through", () => {
  const prefix = "\x1b]9;9;deckterm;";
  const first = parseShellIntegrationChunk(`${prefix}${"a".repeat(8000)}`);
  expect(first.output).toBe("");
  expect(first.state.carry.length).toBe(prefix.length + 8000);
  // The unterminated "marker" outgrows the cap: it is not a marker, and the
  // held text leaves as screen output instead of being held without limit.
  const second = parseShellIntegrationChunk("b".repeat(500), first.state);
  expect(second.output).toBe(`${prefix}${"a".repeat(8000)}${"b".repeat(500)}`);
  expect(second.state.carry).toBe("");
  // A real marker after it is still read.
  const third = parseShellIntegrationChunk(`x${START}y`, second.state);
  expect(third.events).toEqual([{ type: "running-start" }]);
  expect(third.output).toBe("xy");
});

// --- isWorktree flag of a listed row (speed R3) ------------------------------
// Every GET /api/terminals asks this for every listed row. The answer for a
// folder only changes when that folder is added or removed as a git worktree,
// so it is kept per folder for 60 s (the project-root lifetime), misses
// included, and concurrent polls share one git run.

function worktreeHarness(repo: string, hold?: HostHold) {
  const calls: Array<{ cwd: string; args: string[] }> = [];
  let clock = 1_000;
  const detect = createGitWorktreeDetector({
    resolveAllowedPath: async (p) => (p.startsWith("/w/") ? p : null),
    now: () => clock,
    runGit: async (cwd, args) => {
      calls.push({ cwd, args });
      if (!cwd.startsWith(repo)) {
        return { exitCode: 128, stdout: "", stderr: "not a git repository" };
      }
      if (args.includes("--git-common-dir")) {
        return { exitCode: 0, stdout: repo + "/.git\n", stderr: "" };
      }
      return {
        exitCode: 0,
        stdout: "worktree " + repo + "\n\nworktree " + repo + "-wt\n",
        stderr: "",
      };
    },
    hold,
  });
  const revParses = () =>
    calls.filter((c) => c.args.includes("--git-common-dir")).map((c) => c.cwd);
  return { detect, calls, revParses, advance: (ms: number) => (clock += ms) };
}

test("isWorktree asks git once per folder for 60 s, misses included", async () => {
  const h = worktreeHarness("/w/wt-cache");
  const answers = await Promise.all([
    h.detect("/w/wt-cache-wt"),
    h.detect("/w/wt-cache-wt"),
  ]);
  expect(answers).toEqual([true, true]);
  expect(await h.detect("/w/wt-cache-wt")).toBe(true);
  expect(await h.detect("/w/elsewhere")).toBe(false);
  expect(await h.detect("/w/elsewhere")).toBe(false);
  expect(h.revParses()).toEqual(["/w/wt-cache-wt", "/w/elsewhere"]);
  h.advance(59_000);
  expect(await h.detect("/w/wt-cache-wt")).toBe(true);
  expect(h.revParses()).toHaveLength(2);
  h.advance(2_000);
  expect(await h.detect("/w/wt-cache-wt")).toBe(true);
  expect(h.revParses()).toEqual(["/w/wt-cache-wt", "/w/elsewhere", "/w/wt-cache-wt"]);
});

test("isWorktree: a row that moves to another folder gets that folder's own answer", async () => {
  const h = worktreeHarness("/w/wt-move");
  expect(await h.detect("/w/wt-move")).toBe(false);
  expect(await h.detect("/w/wt-move-wt")).toBe(true);
  expect(await h.detect("/w/wt-move")).toBe(false);
  expect(h.revParses()).toEqual(["/w/wt-move", "/w/wt-move-wt"]);
});

test("isWorktree never runs git outside the allowed roots", async () => {
  const h = worktreeHarness("/w/wt-roots");
  expect(await h.detect("/etc")).toBe(false);
  expect(h.calls).toHaveLength(0);
});

test("isWorktree while the host pauses reading: what is known however old, and null for a new folder", async () => {
  const hold = createHostHold();
  const h = worktreeHarness("/w/wt-held", hold);
  expect(await h.detect("/w/wt-held-wt")).toBe(true);
  expect(await h.detect("/w/wt-held")).toBe(false);
  const asked = h.calls.length;
  hold.set("host");
  h.advance(3_600_000);
  expect(await h.detect("/w/wt-held-wt")).toBe(true);
  expect(await h.detect("/w/new")).toBe(null);
  expect(await h.detect("/w/wt-held")).toBe(false);
  expect(h.calls).toHaveLength(asked);
  hold.set(null);
  // That null was not kept.
  expect(await h.detect("/w/new")).toBe(false);
  expect(await h.detect("/w/wt-held-wt")).toBe(true);
  expect(h.revParses()).toEqual(["/w/wt-held-wt", "/w/wt-held", "/w/new", "/w/wt-held-wt"]);
});

test("isWorktree: a look that began before the pause goes on with its second program", async () => {
  const hold = createHostHold();
  const repo = "/w/wt-goes-on";
  const asked: string[] = [];
  const detect = createGitWorktreeDetector({
    resolveAllowedPath: async (p) => p,
    now: () => 1_000,
    runGit: async (_cwd, args) => {
      asked.push(args[0]!);
      hold.set("host");
      const stdout = args.includes("--git-common-dir")
        ? `${repo}/.git\n`
        : `worktree ${repo}\n\nworktree ${repo}-wt\n`;
      return { exitCode: 0, stdout, stderr: "" };
    },
    hold,
  });
  const asking = detect(`${repo}-wt`);
  expect(hold.open()).toEqual(["list-git"]);
  // Another request for the folder shares it.
  expect(await Promise.all([asking, detect(`${repo}-wt`)])).toEqual([true, true]);
  expect(asked).toEqual(["rev-parse", "worktree"]);
  expect(hold.open()).toEqual([]);
});

test("a git that hangs keeps no request of a pause waiting: what finished before is answered, else null", async () => {
  const repo = "/w/wt-hangs";
  const folder = `${repo}-wt`;
  let clock = 1_000;
  let gate = Promise.withResolvers<void>();
  const hold = createHostHold();
  const options = {
    resolveAllowedPath: async (p: string) => p,
    now: () => clock,
    runGit: async (_cwd: string, args: string[]) => {
      await gate.promise;
      const stdout = args.includes("--show-toplevel")
        ? `${folder}\n`
        : args.includes("--git-common-dir")
          ? `${repo}/.git\n`
          : `worktree ${repo}\n\nworktree ${folder}\n`;
      return { exitCode: 0, stdout, stderr: "" };
    },
    hold,
  };
  const atOnce = (asked: Promise<unknown>) =>
    Promise.race([asked, Bun.sleep(1_000).then(() => "still waits")]);
  for (const [detect, answer] of [
    [createGitWorktreeDetector(options), true],
    [createGitProjectRootDetector(options), folder],
  ] as const) {
    // The first look at the folder hangs: nothing is known, also when its time is over.
    gate = Promise.withResolvers<void>();
    const first = detect(folder);
    hold.set("host");
    expect(await atOnce(detect(folder))).toBeNull();
    clock += 61_000;
    expect(await atOnce(detect(folder))).toBeNull();
    expect(hold.open()).toEqual(["list-git"]);
    // It comes back in the pause, and from then on its answer is known.
    gate.resolve();
    expect(await first).toBe(answer);
    expect(await atOnce(detect(folder))).toBe(answer);
    expect(hold.open()).toEqual([]);

    // A later look hangs: the answer before it still counts.
    hold.set(null);
    clock += 61_000;
    gate = Promise.withResolvers<void>();
    const second = detect(folder);
    hold.set("host");
    expect(await atOnce(detect(folder))).toBe(answer);
    clock += 61_000;
    expect(await atOnce(detect(folder))).toBe(answer);
    gate.resolve();
    expect(await second).toBe(answer);
    hold.set(null);
  }
});

// The session title after a restart (review of the session-title slice): a
// new attach reads the pipe log from its end, so the title the running
// program set earlier is recovered from the log's tail. Only a title printed
// after the current command started counts: one printed before it is the
// shell's (usually user@host:folder).
test("latestOscTitleSinceCommandStart recovers the running program's last title from a log tail", () => {
  const m = (payload: string) => "\x1b]9;9;deckterm;" + payload + "\x07";
  const t = (title: string) => "\x1b]0;" + title + "\x07";
  const whole = { wholeLog: true };
  // The shell's title, the command start, then the agent's titles.
  expect(
    latestOscTitleSinceCommandStart(
      t("user@host: ~/shop-api") + m("running;start") + "out" + t("\u2733 Fix the bug") + "more" + t("\u280b Fix the bug\u202e"),
      whole,
    ),
  ).toBe("\u280b Fix the bug");
  // The wrapper's agent start marker (with a session id) counts too, and a
  // tool marker printed by the running agent does not end it.
  expect(
    latestOscTitleSinceCommandStart(
      m("running;start") + m("agent;claude;start;sid=0f0e0d0c-1111-2222-3333-444455556666") + t("Write tests") + m("tool;Bash;c3VtbWFyeQ=="),
      whole,
    ),
  ).toBe("Write tests");
  // Nothing set since the command started: the shell's earlier title is not taken.
  expect(latestOscTitleSinceCommandStart(t("user@host: ~") + m("running;start") + "out", whole)).toBe(null);
  // The command ended: what follows is the shell's.
  expect(
    latestOscTitleSinceCommandStart(m("running;start") + t("Agent title") + m("running;done;0") + t("user@host: ~"), whole),
  ).toBe(null);
  expect(
    latestOscTitleSinceCommandStart(m("agent;codex;start") + t("Agent title") + m("agent;codex;done;0"), whole),
  ).toBe(null);
  // No marker in the whole log: a shell without DeckTerm's integration, no guess.
  expect(latestOscTitleSinceCommandStart("out" + t("user@host: ~"), whole)).toBe(null);
  // No marker in a tail cut from a longer log: all of it is the running
  // program's output (its start lies further back); a sequence cut at the
  // start of the tail is ignored.
  expect(latestOscTitleSinceCommandStart("ix the bug\x07out" + t("Fix the bug"), { wholeLog: false })).toBe("Fix the bug");
  expect(latestOscTitleSinceCommandStart("", { wholeLog: false })).toBe(null);
});

// The host monitor counts each git program that is started for the list of terminals. `git` is
// a stand-in on PATH here: no real git runs.
describe("git for the list, counted", () => {
  const path = process.env.PATH;
  let dir = "";
  afterEach(() => {
    setHostReadsLedger(null);
    if (path === undefined) delete process.env.PATH;
    else process.env.PATH = path;
    rmSync(dir, { recursive: true, force: true });
  });

  function withGit(body: (dir: string) => string, shebang = "#!/bin/sh") {
    dir = mkdtempSync(join(tmpdir(), "dk-list-git-"));
    mkdirSync(join(dir, "bin"));
    writeFileSync(join(dir, "bin", "git"), `${shebang}\n${body(dir)}\n`, { mode: 0o755 });
    process.env.PATH = `${join(dir, "bin")}:/usr/bin:/bin`;
    const ledger = createHostReadsLedger();
    setHostReadsLedger(ledger);
    const resolveAllowedPath = async (inputPath: string) => inputPath;
    return {
      dir,
      root: createGitProjectRootDetector({ resolveAllowedPath }),
      isWorktree: createGitWorktreeDetector({ resolveAllowedPath }),
      count: () => ledger.of("list-git"),
    };
  }

  test("an answer counts once, and what is still known not again", async () => {
    const h = withGit((own) => `echo '${own}'`);
    expect(await Promise.all([h.root(h.dir), h.root(h.dir)])).toEqual([h.dir, h.dir]);
    await h.root(h.dir);
    expect(h.count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
  });

  test("a folder that is in no repository is an answer", async () => {
    const h = withGit(() => 'echo "fatal: not a git repository" >&2\nexit 128');
    expect([await h.root(h.dir), await h.isWorktree(h.dir)]).toEqual([null, false]);
    expect(h.count()).toMatchObject({ times: 2, failures: 0, open: 0, lastOutcome: "whole" });
  });

  test("a list of worktrees that git refuses has failed", async () => {
    const h = withGit((own) => `case "$*" in *worktree*) exit 1 ;; esac\necho '${own}/.git'`);
    expect(await h.isWorktree(h.dir)).toBe(false);
    expect(h.count()).toMatchObject({ times: 2, failures: 1, open: 0 });
  });

  test("one that is killed, and one that cannot be started, have failed", async () => {
    const killed = withGit(() => "kill -KILL $$");
    expect(await killed.root(killed.dir)).toBeNull();
    expect(killed.count()).toMatchObject({ times: 1, failures: 1, open: 0 });
    rmSync(dir, { recursive: true, force: true });
    const none = withGit(() => "", "#!/nonexistent/deckterm-no-such-program");
    expect(await none.root(none.dir)).toBeNull();
    expect(none.count()).toMatchObject({ times: 1, failures: 1, open: 0 });
  });

  test("one that does not answer has failed at its limit", async () => {
    const h = withGit(() => "exec /bin/sleep 20");
    const asked = h.root(h.dir);
    await Bun.sleep(50);
    expect(h.count()).toMatchObject({ times: 0, open: 1 });
    expect(await asked).toBeNull();
    expect(h.count()).toMatchObject({ times: 1, failures: 1, open: 0 });
  }, 15_000);
});
