// Terminal output is untrusted (audit 2026-12-11, row S12): a program can
// print DeckTerm's markers and notification escapes as often as it likes.
// These tests feed crafted output through the same parsers the server uses
// and check that what the server does with it (a push to the person's phone,
// a write to the database) stays within a stated bound, while honest output
// keeps its push.
import { expect, test } from "bun:test";
import {
  applyTerminalNotificationEvents,
  createAttentionTracker,
  createTerminalNotificationParseState,
  parseShellIntegrationChunk,
  parseTerminalNotifications,
  type ShellIntegrationParseState,
} from "./telemetry";
import {
  createAgentStatusRecord,
  shouldSendNotificationInputPush,
} from "./agent-status";
import {
  COMPLETION_PUSH_DEDUPE_MS,
  INPUT_PUSH_MIN_SPACING_MS,
  takeCompletionPush,
  type CompletionPushPace,
} from "./services/completion-push-pace";
import { createAgentDoneGate } from "./services/agent-done-gate";
import {
  createAgentResumeRecorder,
  createAgentResumeWriter,
  queueAgentResumeEvents,
  type AgentResumeIntent,
} from "./services/agent-resume-writes";

const NEEDS_INPUT = "\x1b]9;Claude needs your permission to use Bash\x07";
const DONE_NOTE = "\x1b]777;notify;Claude;Task finished\x07";
const marker = (payload: string) => "\x1b]9;9;deckterm;" + payload + "\x07";

// The input-push path of processTerminalNotifications (server.ts), with a
// clock the test drives: parse, accept as attention, push needs-input unless
// the blocked episode already pushed, within the push pace.
function notificationPusher() {
  let parse = createTerminalNotificationParseState();
  let tracker = createAttentionTracker();
  const record = createAgentStatusRecord();
  const pace: CompletionPushPace = {};
  const pushes: Array<{ kind: string; at: number }> = [];
  return {
    pushes,
    pace,
    feed(chunk: string, now: number) {
      const parsed = parseTerminalNotifications(chunk, parse);
      parse = parsed.state;
      const applied = applyTerminalNotificationEvents(tracker, parsed.events, {
        now,
        agentName: null,
      });
      tracker = applied.tracker;
      for (const attention of applied.accepted) {
        if (attention.kind === "needs-input") {
          if (
            shouldSendNotificationInputPush(record) &&
            takeCompletionPush(pace, "input", now)
          ) {
            pushes.push({ kind: "input", at: now });
          }
        } else if (attention.kind === "done") {
          if (takeCompletionPush(pace, "agent", now)) {
            pushes.push({ kind: "agent", at: now });
          }
        }
      }
    },
  };
}

test("a needs-input notification printed in a loop pushes at most once per input spacing", () => {
  const pusher = notificationPusher();
  const start = 1_000_000;
  // Every 500 ms for a minute, as `while :; do printf ...; sleep 0.5; done`.
  for (let t = 0; t < 60_000; t += 500) pusher.feed(NEEDS_INPUT, start + t);
  // The first one goes out; after it, one per 10 s at most (6 a minute).
  expect(pusher.pushes.length).toBeGreaterThan(0);
  expect(pusher.pushes.length).toBeLessThanOrEqual(6);
  for (let i = 1; i < pusher.pushes.length; i++) {
    expect(pusher.pushes[i].at - pusher.pushes[i - 1].at).toBeGreaterThanOrEqual(
      10_000,
    );
  }
  expect(INPUT_PUSH_MIN_SPACING_MS).toBe(10_000);
});

test("honest output keeps its pushes: a done, then a question one second later, then another question after the spacing", () => {
  const pusher = notificationPusher();
  const start = 2_000_000;
  pusher.feed(DONE_NOTE, start);
  pusher.feed(NEEDS_INPUT, start + 1_000);
  pusher.feed(NEEDS_INPUT, start + 12_000);
  expect(pusher.pushes.map((p) => p.kind)).toEqual(["agent", "input", "input"]);
});

test("forged command-finished markers push at most once per completion window", () => {
  const pace: CompletionPushPace = {};
  let state: ShellIntegrationParseState = {
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  };
  let pushes = 0;
  const start = 3_000_000;
  for (let t = 0; t < 60_000; t += 100) {
    const wasRunning = state.running;
    const startParsed = parseShellIntegrationChunk(marker("running;start"), state);
    state = startParsed.state;
    const doneParsed = parseShellIntegrationChunk(marker("running;done;0"), state);
    state = doneParsed.state;
    // server.ts: a running -> not running edge of live output pushes.
    if ((wasRunning || startParsed.state.running) && !state.running) {
      if (takeCompletionPush(pace, "command", start + t)) pushes += 1;
    }
  }
  expect(pushes).toBeGreaterThan(0);
  expect(pushes).toBeLessThanOrEqual(60_000 / COMPLETION_PUSH_DEDUPE_MS);
});

test("forged agent start and done markers do not queue a database write for each one", async () => {
  const runs: AgentResumeIntent[] = [];
  let running = 0;
  let maxRunning = 0;
  const writer = createAgentResumeWriter(async (intent) => {
    running += 1;
    maxRunning = Math.max(maxRunning, running);
    runs.push(intent);
    await Promise.resolve();
    running -= 1;
  });
  const sid = "0f0e0d0c-1111-2222-3333-444455556666";
  let state: ShellIntegrationParseState = {
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  };
  const pair = marker("agent;claude;start;sid=" + sid) + marker("agent;claude;done;0");
  // 200 reads of 50 forged pairs each, then one last start.
  for (let i = 0; i < 200; i++) {
    const parsed = parseShellIntegrationChunk(pair.repeat(50), state);
    state = parsed.state;
    queueAgentResumeEvents(writer, parsed.events);
  }
  const last = parseShellIntegrationChunk(marker("agent;claude;start;sid=" + sid), state);
  queueAgentResumeEvents(writer, last.events);
  // Let every queued write run.
  let seen = -1;
  while (seen !== runs.length) {
    seen = runs.length;
    await Bun.sleep(20);
  }
  expect(maxRunning).toBe(1);
  // One running write and one waiting one at most, whatever was printed.
  expect(runs.length).toBeLessThanOrEqual(3);
  // The last write holds the last marker.
  expect(runs[runs.length - 1]).toEqual({
    type: "start",
    agentName: "claude",
    sessionId: sid,
  });
});

test("honest agent markers in two reads still write start, then done, in that order", async () => {
  const runs: AgentResumeIntent[] = [];
  const writer = createAgentResumeWriter(async (intent) => {
    runs.push(intent);
    await Bun.sleep(5);
  });
  const first = parseShellIntegrationChunk(marker("agent;codex;start"));
  queueAgentResumeEvents(writer, first.events);
  const second = parseShellIntegrationChunk(marker("agent;codex;done;0"), first.state);
  queueAgentResumeEvents(writer, second.events);
  await Bun.sleep(50);
  expect(runs).toEqual([
    { type: "start", agentName: "codex", sessionId: null },
    { type: "done" },
  ]);
});

test("a done edge that arrives while a helper of the agent is still exiting is forwarded by one later look, and a running agent is looked at twice, then dropped", async () => {
  type Term = { id: string };
  const term: Term = { id: "t2" };
  let reads = 0;
  // The wrapper printed its marker; one helper process of the agent is still
  // on its way out at the first look and gone at the second.
  const trees: Array<string[] | null> = [
    ["bash", "node /usr/local/bin/claude --resume"],
    ["bash"],
  ];
  const forwarded: string[] = [];
  const gate = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      reads += 1;
      return trees.length > 1 ? trees.shift()! : trees[0];
    },
    forward: (_term, agentName) => forwarded.push(agentName),
    spacingMs: 20,
  });
  gate.edge(term, "claude");
  await Bun.sleep(100);
  expect(reads).toBe(2);
  expect(forwarded).toEqual(["claude"]);

  // An agent that keeps running: two looks, nothing forwarded, and no third
  // look without a new edge.
  const other: Term = { id: "t3" };
  let otherReads = 0;
  const stuck = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      otherReads += 1;
      return ["bash", "node /usr/local/bin/claude --resume"];
    },
    forward: (_term, agentName) => forwarded.push("stuck:" + agentName),
    spacingMs: 20,
  });
  stuck.edge(other, "claude");
  await Bun.sleep(150);
  expect(otherReads).toBe(2);
  expect(forwarded).toEqual(["claude"]);
});

test("forged agent-done markers in a loop start one process-list read at a time, spaced, and only a gone agent is forwarded", async () => {
  type Term = { id: string };
  const term: Term = { id: "t1" };
  let reads = 0;
  let tree: string[] | null = ["bash", "node /usr/local/bin/claude --resume"];
  const forwarded: string[] = [];
  const gate = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      reads += 1;
      await Bun.sleep(2);
      return tree;
    },
    forward: (_term, agentName) => forwarded.push(agentName),
    spacingMs: 30,
  });
  let state: ShellIntegrationParseState = {
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: "claude",
    agentState: "thinking",
  };
  // 1000 forged done markers in one read, while claude still runs.
  const parsed = parseShellIntegrationChunk(
    marker("agent;claude;done;0").repeat(1000),
    state,
  );
  state = parsed.state;
  for (const event of parsed.events) {
    if (event.type === "agent-done") gate.edge(term, event.agentName);
  }
  await Bun.sleep(120);
  expect(reads).toBeLessThanOrEqual(2);
  expect(forwarded).toEqual([]);
  // The process list cannot be read: still not forwarded.
  tree = null;
  gate.edge(term, "claude");
  await Bun.sleep(80);
  expect(forwarded).toEqual([]);
  // The agent has ended (the wrapper's own marker): forwarded once.
  tree = ["bash"];
  gate.edge(term, "claude");
  await Bun.sleep(80);
  expect(forwarded).toEqual(["claude"]);
});

test("a marker for another agent that arrives before the later look does not cost the real agent its edge", async () => {
  type Term = { id: string };
  const term: Term = { id: "t4" };
  let reads = 0;
  // First look: a helper of claude is still on its way out. Before the later
  // look a program prints the marker for codex. At the later look the helper
  // is gone.
  const trees: string[][] = [
    ["bash", "node /usr/local/bin/claude --resume"],
    ["bash"],
  ];
  const forwarded: string[] = [];
  const gate = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      reads += 1;
      return trees.length > 1 ? trees.shift()! : trees[0];
    },
    forward: (_term, agentName) => forwarded.push(agentName),
    spacingMs: 30,
  });
  gate.edge(term, "claude");
  await Bun.sleep(5);
  gate.edge(term, "codex");
  await Bun.sleep(120);
  expect(forwarded.filter((name) => name === "claude")).toEqual(["claude"]);
  // claude's later look and codex's first look share one read.
  expect(reads).toBe(2);
});

test("two agent names that wait for the same round cost one read of the process list", async () => {
  type Term = { id: string };
  const term: Term = { id: "t5" };
  let reads = 0;
  const forwarded: string[] = [];
  const gate = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      reads += 1;
      await Bun.sleep(5);
      return ["bash"];
    },
    forward: (_term, agentName) => forwarded.push(agentName),
    spacingMs: 30,
  });
  // The first edge starts a read at once; the next two arrive while it runs
  // and wait together for the next round.
  gate.edge(term, "codex");
  gate.edge(term, "claude");
  gate.edge(term, "codex");
  await Bun.sleep(120);
  expect(reads).toBe(2);
  expect(forwarded).toEqual(["codex", "claude", "codex"]);
});

test("agent-done markers of several names printed in a loop still start at most one read per spacing", async () => {
  type Term = { id: string };
  const term: Term = { id: "t6" };
  const spacingMs = 25;
  const readStarts: number[] = [];
  const forwarded: string[] = [];
  const gate = createAgentDoneGate<Term>({
    readProcessTree: async () => {
      readStarts.push(Date.now());
      await Bun.sleep(2);
      // Both agents still run: every marker here is forged.
      return [
        "bash",
        "node /usr/local/bin/claude --resume",
        "node /usr/local/bin/codex",
      ];
    },
    forward: (_term, agentName) => forwarded.push(agentName),
    spacingMs,
  });
  const names = ["claude", "codex"] as const;
  const start = Date.now();
  for (let i = 0; i < 100; i++) {
    gate.edge(term, names[i % 2]);
    await Bun.sleep(2);
  }
  const loopMs = Date.now() - start;
  // Let the rounds the loop left behind finish.
  await Bun.sleep(spacingMs * 4);
  expect(forwarded).toEqual([]);
  // The loop and the two later looks it may leave behind.
  expect(readStarts.length).toBeLessThanOrEqual(
    Math.ceil(loopMs / spacingMs) + 3,
  );
  for (let i = 1; i < readStarts.length; i++) {
    // A timer may fire a millisecond early; never a whole spacing early.
    expect(readStarts[i] - readStarts[i - 1]).toBeGreaterThanOrEqual(
      spacingMs - 2,
    );
  }
});

// S12b: the agent-done marker no longer clears the one-tap resume record by
// itself. The record's writer gets the starts of a read; a done goes to the
// same agent-done gate the task runner's edge goes through, and only the
// gate's verdict (the agent's process has gone) clears the record, and only
// the record of that agent.
//
// As server.ts wires it: the recorder reads the markers first and numbers each
// done marker of the read (how many agent starts it had seen before it); the
// gate carries that number to its verdict.
type GateTerm = { id: string };

function recorderBehindGate(readProcessTree: () => Promise<string[] | null>) {
  const term: GateTerm = { id: "t7" };
  const runs: AgentResumeIntent[] = [];
  const writer = createAgentResumeWriter(async (intent) => {
    runs.push(intent);
  });
  const recorder = createAgentResumeRecorder(writer);
  const gate = createAgentDoneGate<GateTerm>({
    readProcessTree,
    forward: (_term, agentName, startsSeenAtDone) => {
      if (startsSeenAtDone !== undefined) {
        recorder.agentEnded(agentName, startsSeenAtDone);
      }
    },
    spacingMs: 20,
  });
  let state: ShellIntegrationParseState | undefined;
  const print = (...payloads: string[]) => {
    const parsed = parseShellIntegrationChunk(payloads.map(marker).join(""), state);
    state = parsed.state;
    const startsSeenAtEachDone = recorder.output(parsed.events);
    let doneIndex = 0;
    for (const event of parsed.events) {
      if (event.type === "agent-done") {
        gate.edge(term, event.agentName, startsSeenAtEachDone[doneIndex]);
        doneIndex += 1;
      }
    }
  };
  return { runs, print };
}

test("a forged agent-done marker keeps the resume record; the done marker after the agent ended clears it", async () => {
  let tree: string[] = ["bash", "node /usr/local/bin/claude --resume"];
  const { runs, print } = recorderBehindGate(async () => tree);
  const sid = "0f0e0d0c-1111-2222-3333-444455556666";
  print("agent;claude;start;sid=" + sid);
  await Bun.sleep(10);
  expect(runs).toEqual([{ type: "start", agentName: "claude", sessionId: sid }]);
  // Forged while claude runs: for claude itself, and for codex, which does
  // not run at all (the gate passes codex on, but the record is claude's).
  print("agent;claude;done;0", "agent;codex;done;0");
  await Bun.sleep(120);
  expect(runs).toEqual([{ type: "start", agentName: "claude", sessionId: sid }]);
  // claude has ended; the wrapper prints its marker.
  tree = ["bash"];
  print("agent;claude;done;0");
  await Bun.sleep(60);
  expect(runs).toEqual([
    { type: "start", agentName: "claude", sessionId: sid },
    { type: "ended", agentName: "claude" },
  ]);
});

// The recorder alone: print() returns the numbers of the read's done markers,
// and the test plays the gate's verdict with the number it would carry.
function recorderWithRuns() {
  const runs: AgentResumeIntent[] = [];
  const writer = createAgentResumeWriter(async (intent) => {
    runs.push(intent);
  });
  const recorder = createAgentResumeRecorder(writer);
  let state: ShellIntegrationParseState | undefined;
  const print = (...payloads: string[]) => {
    const parsed = parseShellIntegrationChunk(payloads.map(marker).join(""), state);
    state = parsed.state;
    return recorder.output(parsed.events);
  };
  return { runs, recorder, writer, print };
}

test("a done edge whose agent was started again before the gate's verdict keeps the new record", async () => {
  const { runs, recorder, writer, print } = recorderWithRuns();
  print("agent;codex;start");
  // The done and a new start in one read; the gate's verdict comes after.
  const [firstEnd] = print("agent;codex;done;0", "agent;codex;start");
  recorder.agentEnded("codex", firstEnd);
  await Bun.sleep(20);
  expect(runs.every((intent) => intent.type === "start")).toBe(true);
  // After a server restart the recorder knows no start: the verdict goes to
  // the writer with the agent's name, and the database keeps a record of
  // another agent (clearAgentSessionOf matches the name).
  const fresh = createAgentResumeRecorder(writer);
  const [afterRestart] = fresh.output(
    parseShellIntegrationChunk(marker("agent;claude;done;0")).events,
  );
  fresh.agentEnded("claude", afterRestart);
  await Bun.sleep(20);
  expect(runs[runs.length - 1]).toEqual({ type: "ended", agentName: "claude" });
});

test("a short run whose start and done arrive in one read is cleared by its verdict", async () => {
  const { runs, recorder, print } = recorderWithRuns();
  const [end] = print("agent;codex;start", "agent;codex;done;0");
  recorder.agentEnded("codex", end);
  await Bun.sleep(20);
  expect(runs).toEqual([
    { type: "start", agentName: "codex", sessionId: null },
    { type: "ended", agentName: "codex" },
  ]);
});

// Review point 3 (round 3): a done marker for one agent says nothing about
// another, and a verdict clears only when no start came after the done marker
// it answers.
test("a late verdict about an earlier end of agent A does not clear the record of A started again, even after a done marker for agent B", async () => {
  const { runs, recorder, print } = recorderWithRuns();
  print("agent;claude;start;sid=0f0e0d0c-1111-2222-3333-444455556666");
  // A ends; its done marker goes to the gate, whose verdict takes a while.
  const [firstEnd] = print("agent;claude;done;0");
  // A is started again (a new record), then a done marker for B is printed.
  print("agent;claude;start;sid=7a7b7c7d-aaaa-4bbb-8ccc-ddddeeeeffff");
  print("agent;codex;done;0");
  // The gate's late verdict about the FIRST end of A.
  recorder.agentEnded("claude", firstEnd);
  await Bun.sleep(20);
  expect(runs.some((intent) => intent.type === "ended")).toBe(false);
  expect(runs[runs.length - 1]).toEqual({
    type: "start",
    agentName: "claude",
    sessionId: "7a7b7c7d-aaaa-4bbb-8ccc-ddddeeeeffff",
  });
});

test("a plain end still clears", async () => {
  const { runs, recorder, print } = recorderWithRuns();
  print("agent;codex;start");
  const [end] = print("agent;codex;done;0");
  recorder.agentEnded("codex", end);
  await Bun.sleep(20);
  expect(runs).toEqual([
    { type: "start", agentName: "codex", sessionId: null },
    { type: "ended", agentName: "codex" },
  ]);
});

test("two ends of the same agent with a start between them: the first verdict clears nothing, the second clears", async () => {
  const { runs, recorder, print } = recorderWithRuns();
  print("agent;claude;start");
  const [firstEnd] = print("agent;claude;done;0");
  print("agent;claude;start");
  // The verdict about the first end arrives after the new start.
  recorder.agentEnded("claude", firstEnd);
  await Bun.sleep(20);
  expect(runs.some((intent) => intent.type === "ended")).toBe(false);
  // The second session ends; its own verdict clears.
  const [secondEnd] = print("agent;claude;done;0");
  recorder.agentEnded("claude", secondEnd);
  await Bun.sleep(20);
  expect(runs[runs.length - 1]).toEqual({ type: "ended", agentName: "claude" });
  // A done marker for B between the end of A and A's verdict changes nothing
  // about A.
  const second = recorderWithRuns();
  second.print("agent;claude;start");
  const [end] = second.print("agent;claude;done;0");
  second.print("agent;codex;done;0");
  second.recorder.agentEnded("claude", end);
  await Bun.sleep(20);
  expect(second.runs[second.runs.length - 1]).toEqual({ type: "ended", agentName: "claude" });
});

// Re-check of review point 3: the number travels with the check. A done
// marker printed while a check reads the process list (here a forged one for
// the SAME agent, after the agent was started again) waits for the next round
// with its own number; it cannot change what the running check's verdict is
// about.
test("a forged done marker of the same agent, printed while the first check still reads, does not let the late verdict clear the newer record", async () => {
  // The first read of the process list answers late, with what it saw when
  // it began: no claude. Every later read sees the new claude running.
  let releaseFirst: (tree: string[]) => void = () => {};
  let reads = 0;
  const { runs, print } = recorderBehindGate(() => {
    reads += 1;
    if (reads === 1) {
      return new Promise<string[]>((resolve) => {
        releaseFirst = resolve;
      });
    }
    return Promise.resolve(["bash", "node /usr/local/bin/claude"]);
  });
  const second = "7a7b7c7d-aaaa-4bbb-8ccc-ddddeeeeffff";
  print("agent;claude;start;sid=0f0e0d0c-1111-2222-3333-444455556666");
  print("agent;claude;done;0"); // the real end: the first check starts reading
  print("agent;claude;start;sid=" + second); // started again
  print("agent;claude;done;0"); // forged, while the first check still reads
  releaseFirst(["bash"]);
  await Bun.sleep(120); // the forged marker's own check and its later look
  expect(runs.some((intent) => intent.type === "ended")).toBe(false);
  expect(runs[runs.length - 1]).toEqual({
    type: "start",
    agentName: "claude",
    sessionId: second,
  });
  expect(reads).toBe(3);
});

test("the gate hands each verdict the stamp of the newest edge that waited when its round began", async () => {
  const forwarded: Array<[string, number | undefined]> = [];
  let releaseFirst: (tree: string[]) => void = () => {};
  let reads = 0;
  const term: GateTerm = { id: "t8" };
  const gate = createAgentDoneGate<GateTerm>({
    readProcessTree: () => {
      reads += 1;
      if (reads === 1) {
        return new Promise<string[]>((resolve) => {
          releaseFirst = resolve;
        });
      }
      return Promise.resolve(["bash"]);
    },
    forward: (_term, agentName, stamp) => void forwarded.push([agentName, stamp]),
    spacingMs: 20,
  });
  gate.edge(term, "claude", 1); // the first round begins with this edge
  gate.edge(term, "claude", 2); // arrives while that round reads: it waits
  gate.edge(term, "claude", 3); // a newer one before the next round replaces it
  releaseFirst(["bash"]);
  await Bun.sleep(80);
  expect(forwarded).toEqual([
    ["claude", 1],
    ["claude", 3],
  ]);
  expect(reads).toBe(2);
});
