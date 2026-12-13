// The agent's own status report (OSC 7501) is untrusted terminal output:
// any program can print it. It may change the status badge and raise the
// attention and the push a screen rule could raise, and nothing else. In
// particular it never reaches the S12 "agent is done" gate
// (services/agent-done-gate.ts), whose verdict ends a task's judge step and
// clears the resume record. Design:
// docs/plans/2026-12-12-agent-reported-status-design.md.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  applyAgentStatusReport,
  createAgentStatusRecord,
  serializeAgentStatusRecord,
  syncAgentStatusAgent,
  type AgentStatusEffect,
  type AgentStatusRecord,
} from "./agent-status";
import {
  createProgramStatusParseState,
  parseProgramStatusReports,
} from "./program-status";
import { createAgentDoneGate } from "./services/agent-done-gate";
import {
  parseShellIntegrationChunk,
  type ShellIntegrationParseState,
} from "./telemetry";

const SERVER = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
const FIXTURE = readFileSync(
  join(import.meta.dir, "fixtures", "program-status", "codex-0.177.1-session.bin"),
  "latin1",
);
const marker = (payload: string) => "\x1b]9;9;deckterm;" + payload + "\x07";
const osc7501 = (body: string) => "\x1b]7501;" + body + "\x1b\\";
const MSG = "Delete everything now";

/** The body of a top-level `function name(` in server.ts. */
function functionBody(name: string): string {
  const start = SERVER.indexOf(`\nfunction ${name}(`);
  expect(start).toBeGreaterThan(-1);
  const end = SERVER.indexOf("\n}\n", start);
  return SERVER.slice(start, end + 2);
}

/**
 * The output path of server.ts for one terminal, with a driven clock:
 * shell markers first (an agent-done marker goes to the gate, as
 * applyParsedShellIntegrationState does), then the OSC 7501 reports
 * (processTerminalStatusReports).
 */
function outputPath() {
  const term = { id: "t1" };
  const looks: string[] = [];
  const verdicts: string[] = [];
  const gate = createAgentDoneGate<typeof term>({
    readProcessTree: async () => {
      looks.push("ps");
      return [];
    },
    forward: (_term, agentName) => verdicts.push(agentName),
    wait: async () => {},
  });
  let shell: ShellIntegrationParseState = {
    carry: "",
    running: false,
    lastExitCode: null,
    agentName: null,
    agentState: null,
  };
  let reports = createProgramStatusParseState();
  let record: AgentStatusRecord = createAgentStatusRecord();
  const effects: AgentStatusEffect[] = [];
  return {
    looks,
    verdicts,
    effects,
    get record() {
      return record;
    },
    feed(chunk: string, now: number) {
      const parsed = parseShellIntegrationChunk(chunk, shell);
      shell = parsed.state;
      if (record.agentName !== shell.agentName) {
        const step = syncAgentStatusAgent(record, shell.agentName, now);
        record = step.record;
        effects.push(...step.effects);
      }
      for (const event of parsed.events) {
        if (event.type === "agent-done") gate.edge(term, event.agentName);
      }
      const read = parseProgramStatusReports(chunk, reports);
      reports = read.state;
      for (const value of read.reports) {
        const step = applyAgentStatusReport(record, value, { now, lastInputPushAt: null });
        record = step.record;
        effects.push(...step.effects);
      }
    },
  };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 10));

describe("a report never reaches the agent-done gate", () => {
  test("reported done, idle, error and clear: no look at the process list, no verdict", async () => {
    const path = outputPath();
    path.feed(marker("agent;codex;start"), 0);
    path.feed(FIXTURE, 1_000);
    path.feed(osc7501("state=working:app=codex"), 2_000);
    path.feed(osc7501("state=done:app=codex"), 30_000);
    path.feed(osc7501("state=error:app=codex"), 31_000);
    path.feed(osc7501("state=idle:app=codex:msg=" + btoa(MSG)), 32_000);
    path.feed(osc7501("state=clear"), 33_000);
    await settle();
    expect(path.looks).toEqual([]);
    expect(path.verdicts).toEqual([]);
    // The reports did change the status and raised a done.
    expect(path.effects.some((e) => e.type === "raise" && e.kind === "done")).toBe(true);
  });

  test("the control: DeckTerm's own done marker does reach the gate", async () => {
    const path = outputPath();
    path.feed(marker("agent;codex;start"), 0);
    path.feed(marker("agent;codex;done;0"), 1_000);
    await settle();
    expect(path.looks).toEqual(["ps"]);
    expect(path.verdicts).toEqual(["codex"]);
  });

  test("reports produce only badge, attention and push effects with no text", () => {
    const path = outputPath();
    path.feed(marker("agent;codex;start"), 0);
    path.feed(FIXTURE, 1_000);
    for (const [body, at] of [
      ["state=working:app=codex", 2_000],
      ["state=blocked:app=codex:kind=auth:id=login/ask:msg=" + btoa(MSG), 3_000],
      ["state=done:app=codex", 40_000],
    ] as const) {
      path.feed(osc7501(body), at);
    }
    const allowed = new Set(["nudge", "raise:needs-input", "raise:done", "push:input", "push:agent"]);
    for (const effect of path.effects) {
      const name =
        effect.type === "raise" || effect.type === "push"
          ? `${effect.type}:${effect.kind}`
          : effect.type;
      expect(allowed.has(name)).toBe(true);
    }
    const shown = JSON.stringify([path.effects, serializeAgentStatusRecord(path.record)]);
    expect(shown).not.toContain(MSG);
    expect(shown).not.toContain(btoa(MSG));
    expect(shown).not.toContain("login/ask");
    expect(shown).not.toContain("startup/update");
  });
});

describe("server.ts wiring (source pins)", () => {
  test("the report path calls only the parser, the state machine and the effects runner", () => {
    const body = functionBody("processTerminalStatusReports");
    const calls = new Set(
      [...body.matchAll(/([A-Za-z_][A-Za-z0-9_.]*)\(/g)].map((m) => m[1]),
    );
    calls.delete("processTerminalStatusReports");
    expect([...calls].sort()).toEqual([
      "Date.now",
      "applyAgentStatusReport",
      "parseProgramStatusReports",
      "runAgentStatusEffects",
      "syncAgentStatusRecord",
    ]);
  });

  test("the effects runner and the record sync never touch the gate, the resume record or input", () => {
    for (const name of ["runAgentStatusEffects", "syncAgentStatusRecord"]) {
      const body = functionBody(name);
      for (const forbidden of [
        "agentDoneGate",
        "notifyAgentDone",
        "agentDoneBridge",
        "agentResumeRecorder",
        "recordAgentSession",
        "clearAgentSession",
        "terminal.write",
        "sendInput",
        "closeAndRemoveTerminal",
      ]) {
        expect(body).not.toContain(forbidden);
      }
    }
  });

  test("the gate's one caller is DeckTerm's own agent-done marker", () => {
    const calls = SERVER.split("agentDoneGate.edge(").length - 1;
    expect(calls).toBe(1);
    const at = SERVER.indexOf("agentDoneGate.edge(");
    const before = SERVER.slice(Math.max(0, at - 600), at);
    expect(before).toContain('event.type === "agent-done"');
  });

  test("the OSC 7501 carry is kept and reset wherever the title carry is", () => {
    const count = (text: string) => SERVER.split(text).length - 1;
    expect(count("createProgramStatusParseState()")).toBe(
      count("createOscTitleParseState()"),
    );
    expect(count("programStatusParse: term.programStatusParse")).toBe(
      count("oscTitleParse: term.oscTitleParse"),
    );
    expect(count("resumePipe?.programStatusParse")).toBe(
      count("resumePipe?.oscTitleParse"),
    );
    const skipped = SERVER.slice(SERVER.indexOf("if (delta.skipped) {"));
    const block = skipped.slice(0, skipped.indexOf("}"));
    expect(block).toContain("term.oscTitleParse = createOscTitleParseState();");
    expect(block).toContain("term.programStatusParse = createProgramStatusParseState();");
  });

  test("reports are read from the notification source, after the title", () => {
    const body = functionBody("processTerminalNotifications");
    const title = body.indexOf("processTerminalTitle(term, chunk);");
    const reports = body.indexOf("processTerminalStatusReports(term, chunk);");
    const source = body.indexOf("if (source !== expectedSource) return;");
    expect(source).toBeGreaterThan(-1);
    expect(title).toBeGreaterThan(source);
    expect(reports).toBeGreaterThan(title);
  });

  test("the probe is never answered: nothing in the backend writes an OSC 7501 reply", () => {
    expect(SERVER).not.toMatch(/7501;\?:/);
    expect(SERVER).not.toContain("]7501;?");
  });
});
