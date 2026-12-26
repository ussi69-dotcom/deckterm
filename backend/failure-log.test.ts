import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  FAILURE_LOG_REPEAT_MS,
  createFailureLogger,
  failureLine,
} from "./failure-log";

// Part D of the operator-visibility work (audit of 11 December, item R2):
// failures that used to print only with OPENCODE_WEB_DEBUG=1 now print as one
// error line always. The table lists every such failure in server.ts by its
// tag and text (texts with ${...} are matched as written in the source).

const FAILURE_MESSAGES: ReadonlyArray<[tag: string, text: string]> = [
  ["terminal", "an exit listener failed"],
  ["agent-status", "the agent-done bridge failed"],
  ["events", "failed to append ${kind} event for ${terminalId}"],
  ["resume", "agent row write failed for ${term.id}"],
  ["reconnect", "tmux refresh capture failed for ${terminalId}"],
  ["reconnect", "redraw resize failed for ${terminalId}"],
  ["tmux", "kill-session failed for ${sessionName}"],
  ["tmux", "could not end ${sessionName} (${stop.detail})"],
  ["revocation", "markTerminalSessionEnded failed for ${term.id}"],
  ["revocation", "closeTerminalSockets failed for ${term.id}"],
  ["revocation", "removeTerminalState failed for ${term.id}"],
  ["revocation", "killTmuxSessionIfLast failed for ${term.id}"],
  ["revocation", "proc.kill failed for ${term.id}"],
  ["revocation", "terminal.close failed for ${term.id}"],
  ["revocation", "audit write failed for ${terminalId}"],
  ["revocation", "binding lookup failed for ${terminalId}"],
  ["revocation", "recorded session lookup failed for ${userId}"],
  ["revocation", "markTerminalSessionEnded failed for ${row.id}"],
  ["revocation", "audit write failed for ${row.id}"],
  ["revocation", "audit write failed for ${userId}"],
  ["revocation", "recording the session failed for ${term.id}"],
  ["revocation", "could not end ${id} (${detail})"],
  ["revocation", "audit write failed for ${id}"],
  ["revocation", "taking the access of ${userId} away failed"],
  ["terminal", "resize failed for ${term.id}"],
  ["terminal", "write failed for ${term.id}"],
  ["tmux", "scroll control failed for ${term.id}"],
  ["reconnect", "tmux replay failed for ${terminalId}, falling back to in-memory buffer"],
  ["reconnect", "scroll position failed for ${terminalId}"],
  ["agent-status", "evaluation failed for ${term.id}"],
  ["sessions", "failed to mark session ${id} ended"],
  ["sessions", "could not end ${id} (${detail})"],
  ["sessions", "could not end ${name}, whose terminal had ended (${detail})"],
  ["sessions", "looking for sessions left behind by ${userId} failed"],
  ["sessions", "clearing the agent row failed for ${id}"],
  ["sessions", "cleanup failed for ${id}"],
  ["sessions", "audit write failed for ${id}"],
  ["sessions", "recording the linked view failed for ${terminal.id}"],
  ["tasks", "transition audit failed"],
  ["tasks", "terminal-exit sync failed"],
  ["tasks", "judge-completion sync failed"],
  ["os-mapping", "brokerKill tmux-server failed for ${userId}"],
  [
    "os-mapping",
    "removing the link of ${userId}: the home folder of the Unix account could not be looked up, so a folder given outside the record may be left to this person (see Settings, Users)",
  ],
  ["os-mapping", "mapping delete failed for ${userId}"],
  ["tasks", "message PTY write failed"],
  ["tasks", "message outcome append failed for ${msgId}"],
  ["tmux", "runtime sync failed for ${term.id}"],
  ["tmux", "runtime sync failed for ${t.id}"],
  ["operators", "discovery failed"],
  ["upload", "upload failed"],
  ["close-later", "could not end ${id} (${detail})"],
  ["close-later", "looking for closed tabs failed"],
  ["ws", "post-registration audit write failed for ${terminalId}"],
  ["tmux", "${scrollMessage.type} failed for ${terminalId}"],
  ["tmux", "scrollback ${direction} failed for ${terminalId}"],
  ["cleanup", "could not end ${id} (${detail})"],
  ["reaper", "could not end ${id} (${detail})"],
  ["tmux", "pipe pump failed"],
  ["operators", "blocked alert check failed"],
  ["account", "the row of a refused request could not be written"],
];

const source = readFileSync(join(import.meta.dir, "server.ts"), "utf8");

function literal(text: string): string {
  return text.includes("${") ? `\`${text}\`` : JSON.stringify(text);
}

describe("failure messages no longer depend on the debug switch", () => {
  test.each(FAILURE_MESSAGES)("[%s] %s", (tag, text) => {
    // Printed through logFailure, which ignores OPENCODE_WEB_DEBUG ...
    // (Compared as booleans: a failing toContain would print all of server.ts.)
    const call = `logFailure(${JSON.stringify(tag)}, ${literal(text)}`;
    expect([call, source.includes(call)]).toEqual([call, true]);
    // ... and never through debug(), which prints only with it.
    const debugCalls = source.match(/\bdebug\(\s*[`"][^`"]*[`"]/g) ?? [];
    for (const call of debugCalls) {
      expect([call, call.toLowerCase().includes(text.toLowerCase())]).toEqual([call, false]);
    }
  });

  test("the table holds every failure the audit item asked for (at least the 27 it counted)", () => {
    expect(FAILURE_MESSAGES.length).toBeGreaterThanOrEqual(27);
  });

  test("logFailure prints with OPENCODE_WEB_DEBUG unset and set alike", () => {
    for (const value of [undefined, "0", "1"]) {
      const printed: string[] = [];
      const saved = process.env.OPENCODE_WEB_DEBUG;
      if (value === undefined) delete process.env.OPENCODE_WEB_DEBUG;
      else process.env.OPENCODE_WEB_DEBUG = value;
      try {
        createFailureLogger({ print: (line) => printed.push(line) })(
          "tmux",
          "kill-session failed for t1",
          new Error("boom"),
        );
      } finally {
        if (saved === undefined) delete process.env.OPENCODE_WEB_DEBUG;
        else process.env.OPENCODE_WEB_DEBUG = saved;
      }
      expect(printed).toEqual(["[tmux] kill-session failed for t1: Error: boom"]);
    }
  });
});

describe("one line, nothing more than asked", () => {
  test("a multi-line error message keeps its first line only, without a stack", () => {
    const err = new Error("first line\nsecond line with a path /secret/thing");
    const line = failureLine("db", "write failed", err);
    expect(line).toBe("[db] write failed: Error: first line");
    expect(line).not.toContain("\n");
    expect(line).not.toContain("at ");
  });

  test("a long message is cut at 160 characters", () => {
    const line = failureLine("db", "write failed", new Error("x".repeat(500)));
    expect(line.length).toBeLessThan(200);
    expect(line.endsWith("...")).toBe(true);
  });

  test("{ detail: false } prints the error's name only", () => {
    const line = failureLine("upload", "upload failed", new TypeError("my-file-name.txt: denied"), {
      detail: false,
    });
    expect(line).toBe("[upload] upload failed: TypeError");
  });

  test("without an error, the text alone", () => {
    expect(failureLine("tasks", "message outcome append failed for m1")).toBe(
      "[tasks] message outcome append failed for m1",
    );
  });

  test("a repeating failure prints once per minute and then says how many were held back", () => {
    const printed: string[] = [];
    let now = 0;
    const log = createFailureLogger({ print: (l) => printed.push(l), now: () => now });
    log("tmux", "pipe pump failed", new Error("e"));
    log("tmux", "pipe pump failed", new Error("e"));
    log("tmux", "pipe pump failed", new Error("e"));
    log("tmux", "other failure", new Error("e"));
    expect(printed).toEqual([
      "[tmux] pipe pump failed: Error: e",
      "[tmux] other failure: Error: e",
    ]);
    now += FAILURE_LOG_REPEAT_MS;
    log("tmux", "pipe pump failed", new Error("e"));
    expect(printed.at(-1)).toBe("[tmux] pipe pump failed: Error: e (2 more like this held back)");
  });
});
