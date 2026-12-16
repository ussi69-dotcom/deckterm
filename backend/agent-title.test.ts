// The agent's own session title, shown on its tab and its Agents row in place
// of the folder name (audit 2026-12-11, H3: two sessions in one folder could
// not be told apart). A program controls this text, so the server cleans it
// before it leaves (cleanAgentTitle), and a title that keeps changing may
// wake the pages only now and then (createAgentTitleSignal).

import { describe, expect, test } from "bun:test";
import {
  AGENT_TITLE_MAX_CHARS,
  AGENT_TITLE_SIGNAL_INTERVAL_MS,
  cleanAgentTitle,
  createAgentTitleSignal,
} from "./agent-title";

describe("cleanAgentTitle", () => {
  test("drops the status glyph agents animate at the start, so the title does not flicker", () => {
    // Claude Code: ✳ when idle, braille or half circles while it works.
    const frames = ["✳ Fix the login bug", "⠋ Fix the login bug", "⠙ Fix the login bug", "◐ Fix the login bug", "◓ Fix the login bug"];
    expect(new Set(frames.map(cleanAgentTitle))).toEqual(new Set(["Fix the login bug"]));
    // Codex (titles recorded in backend/fixtures/agent-screens).
    expect(cleanAgentTitle("⠸ Create a file named hello.txt containing the ... | scratch")).toBe(
      "Create a file named hello.txt containing the ... | scratch",
    );
    expect(cleanAgentTitle("Create hello.txt with hi | scratch")).toBe("Create hello.txt with hi | scratch");
  });

  // The recorded titles (backend/fixtures/agent-screens). Codex 0.163,
  // 0.171 and 0.177.1 put "Action Required" in front of the task while they
  // wait for an answer, as the first of the " | " parts Codex itself uses:
  //   waiting  "[ ! ] Action Required | Create hello.txt with hi | scratch"
  //   idle     "Create hello.txt with hi | scratch"                  (0.171)
  //   working  "\u2838 Create a file named hello.txt containing the ... | scratch"
  // Claude Code keeps one topic behind its glyph in every state:
  //   "\u2733 Folder listing with Bash" (working, idle, blocked, 2.1.330).
  // The status words go like the glyph, so a waiting Codex tab keeps its task.
  test("drops the status words an agent puts in front of its task", () => {
    expect(cleanAgentTitle("[ ! ] Action Required | Create hello.txt with hi | scratch")).toBe(
      cleanAgentTitle("Create hello.txt with hi | scratch"),
    );
    expect(cleanAgentTitle("[ . ] Action Required | Create hello.txt with hi | scratch")).toBe(
      "Create hello.txt with hi | scratch",
    );
    expect(cleanAgentTitle("[ . ] Action Required | Create bye.txt | x1")).toBe("Create bye.txt | x1");
    expect(cleanAgentTitle("[ . ] Action Required | Create hello.txt containing hi | scratch")).toBe(
      "Create hello.txt containing hi | scratch",
    );
    expect(cleanAgentTitle("\u2733 Folder listing with Bash")).toBe("Folder listing with Bash");
  });

  test("keeps status words that are all there is, or part of the task", () => {
    expect(cleanAgentTitle("[ ! ] Action Required")).toBe("Action Required");
    expect(cleanAgentTitle("[ ! ] Action Required | ")).toBe("Action Required |");
    expect(cleanAgentTitle("Fix the Action Required banner | web")).toBe("Fix the Action Required banner | web");
    expect(cleanAgentTitle("Action Required: rotate the keys")).toBe("Action Required: rotate the keys");
  });

  test("keeps symbols that belong to the words", () => {
    expect(cleanAgentTitle("#123 fix the parser")).toBe("#123 fix the parser");
    expect(cleanAgentTitle("(wip) payments")).toBe("(wip) payments");
    expect(cleanAgentTitle("✳ v2 API: retries")).toBe("v2 API: retries");
  });

  test("removes control and invisible formatting characters", () => {
    const raw =
      "\u202eRefactor\u200b \u2066the\u2069 \u00adcache\ufeff\u200d\u2060 layer\u0007\u001b[31m\u009b\u{e0041}";
    expect(cleanAgentTitle(raw)).toBe("Refactor the cache layer[31m");
    // Hangul fillers draw nothing either.
    expect(cleanAgentTitle("\u3164\u115f")).toBe("");
  });

  test("collapses white space of every kind to one space and trims it", () => {
    expect(cleanAgentTitle("  Write\t\tthe\nrelease \u00a0\u2028 notes  ")).toBe("Write the release notes");
  });

  test("keeps markup as plain text: the page draws the title as text", () => {
    expect(cleanAgentTitle('<img src=x onerror="alert(1)">')).toBe('<img src=x onerror="alert(1)">');
  });

  test("is at most 60 characters; a cut title ends in an ellipsis", () => {
    expect(AGENT_TITLE_MAX_CHARS).toBe(60);
    const sixty = "a".repeat(60);
    expect(cleanAgentTitle(sixty)).toBe(sixty);
    const long = cleanAgentTitle("Migrate the billing service " + "x".repeat(200));
    expect(Array.from(long).length).toBe(60);
    expect(long.endsWith("…")).toBe(true);
    // Counted in characters, not UTF-16 units: an emoji is one.
    expect(Array.from(cleanAgentTitle("Ship it " + "🚀".repeat(100))).length).toBe(60);
    // No space before the ellipsis.
    expect(cleanAgentTitle("word ".repeat(30))).not.toContain(" …");
  });

  test("an empty result means no title", () => {
    expect(cleanAgentTitle("")).toBe("");
    expect(cleanAgentTitle("   ")).toBe("");
    expect(cleanAgentTitle("✳")).toBe("");
    expect(cleanAgentTitle("⠋ ⠋ |")).toBe("");
    expect(cleanAgentTitle("\u200b\u202e\u0007")).toBe("");
    expect(cleanAgentTitle(null)).toBe("");
    expect(cleanAgentTitle(undefined)).toBe("");
    expect(cleanAgentTitle(42)).toBe("");
  });
});

// A driven clock and timers for the signal gate.
function clock() {
  let at = 1_000_000;
  const timers: Array<{ at: number; fn: () => void; id: number }> = [];
  let nextId = 1;
  return {
    now: () => at,
    setTimer: (fn: () => void, ms: number) => {
      const id = nextId++;
      timers.push({ at: at + ms, fn, id });
      return id;
    },
    clearTimer: (id: unknown) => {
      const i = timers.findIndex((t) => t.id === id);
      if (i >= 0) timers.splice(i, 1);
    },
    advance(ms: number) {
      const end = at + ms;
      for (;;) {
        timers.sort((a, b) => a.at - b.at);
        const due = timers[0];
        if (!due || due.at > end) break;
        timers.shift();
        at = due.at;
        due.fn();
      }
      at = end;
    },
    pending: () => timers.length,
  };
}

describe("createAgentTitleSignal", () => {
  test("waits a few seconds between signals of one session", () => {
    expect(AGENT_TITLE_SIGNAL_INTERVAL_MS).toBeGreaterThanOrEqual(3_000);
  });

  test("a first change signals at once", () => {
    const c = clock();
    const sent: string[] = [];
    const gate = createAgentTitleSignal({ send: (owner) => sent.push(owner), ...c });
    gate.changed("t1", "alice");
    expect(sent).toEqual(["alice"]);
  });

  test("a title that changes twenty times a second for a minute signals at most once per interval", () => {
    const c = clock();
    const sent: number[] = [];
    const gate = createAgentTitleSignal({ send: () => sent.push(c.now()), ...c });
    for (let i = 0; i < 20 * 60; i++) {
      gate.changed("t1", "alice");
      c.advance(50);
    }
    c.advance(AGENT_TITLE_SIGNAL_INTERVAL_MS);
    const most = Math.ceil(60_000 / AGENT_TITLE_SIGNAL_INTERVAL_MS) + 1;
    expect(sent.length).toBeGreaterThan(1);
    expect(sent.length).toBeLessThanOrEqual(most);
    for (let i = 1; i < sent.length; i++) {
      expect(sent[i] - sent[i - 1]).toBeGreaterThanOrEqual(AGENT_TITLE_SIGNAL_INTERVAL_MS);
    }
  });

  test("the last change inside the interval is signalled when the interval ends", () => {
    const c = clock();
    const sent: number[] = [];
    const gate = createAgentTitleSignal({ send: () => sent.push(c.now()), ...c });
    const start = c.now();
    gate.changed("t1", "alice");
    c.advance(1_000);
    gate.changed("t1", "alice");
    c.advance(1_000);
    gate.changed("t1", "alice");
    expect(sent).toEqual([start]);
    c.advance(AGENT_TITLE_SIGNAL_INTERVAL_MS);
    expect(sent).toEqual([start, start + AGENT_TITLE_SIGNAL_INTERVAL_MS]);
    // Quiet since: the next change signals at once again.
    c.advance(AGENT_TITLE_SIGNAL_INTERVAL_MS);
    gate.changed("t1", "alice");
    expect(sent.length).toBe(3);
    expect(sent[2]).toBe(c.now());
  });

  test("sessions are counted apart", () => {
    const c = clock();
    const sent: string[] = [];
    const gate = createAgentTitleSignal({ send: (owner) => sent.push(owner), ...c });
    gate.changed("t1", "alice");
    gate.changed("t2", "alice");
    gate.changed("t3", "bob");
    expect(sent).toEqual(["alice", "alice", "bob"]);
  });

  test("a forgotten session leaves no timer and no entry behind", () => {
    const c = clock();
    const sent: string[] = [];
    const gate = createAgentTitleSignal({ send: (owner) => sent.push(owner), ...c });
    gate.changed("t1", "alice");
    gate.changed("t1", "alice");
    expect(c.pending()).toBe(1);
    gate.forget("t1");
    expect(c.pending()).toBe(0);
    expect(gate.size()).toBe(0);
    c.advance(AGENT_TITLE_SIGNAL_INTERVAL_MS * 2);
    expect(sent).toEqual(["alice"]);
  });
});
