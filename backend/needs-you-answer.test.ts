// The answer to a "needs you" card (backend/needs-you-answer.ts): the
// server re-reads the screen and writes one choice only when the question is
// still the one the card was drawn for. Design:
// docs/plans/2026-12-12-needs-you-card-design.md, section 5.

import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { evaluate } from "./agent-screen-rules";
import {
  NEEDS_YOU_ANSWER_SETTLE_MS,
  NEEDS_YOU_CANCEL_BYTES,
  answerNeedsYou,
  createNeedsYouAnswerState,
  parseNeedsYouAnswer,
  type NeedsYouAnswerDeps,
} from "./needs-you-answer";
import { extractNeedsYouCard } from "./needs-you-card";

function fixtureScreen(file: string): string {
  const text = readFileSync(join(import.meta.dir, "fixtures/agent-screens", file), "utf8");
  return text.slice(text.indexOf("\n---\n", 4) + "\n---\n".length);
}

const PERMISSION = fixtureScreen("claude-2.1.346-blocked-bash-permission.txt");
const QUESTION = fixtureScreen("claude-2.1.346-blocked-question-form.txt");
const IDLE = fixtureScreen("claude-2.1.346-idle-prompt.txt");

function contextFor(screen: string) {
  const result = evaluate("claude", { screen, title: "" });
  return {
    agent: "claude",
    // The committed status the server holds (blocked while the prompt is up).
    status: "blocked",
    rule: result.state === "blocked" ? result.ruleId : null,
    reportedKind: null,
    cols: 120,
  };
}

function fingerprintOf(screen: string): string {
  const card = extractNeedsYouCard({ ...contextFor(screen), screen });
  if (!card) throw new Error("no card");
  return card.fingerprint;
}

function harness(screens: Array<string | null>) {
  const written: string[] = [];
  const clock = { now: 1_000_000 };
  let captures = 0;
  const deps: NeedsYouAnswerDeps = {
    now: () => clock.now,
    capture: async () => {
      const screen = screens[Math.min(captures, screens.length - 1)];
      captures++;
      return screen;
    },
    context: contextFor,
    write: (bytes) => written.push(bytes),
  };
  return { deps, written, clock, captures: () => captures };
}

describe("the request", () => {
  test("only a choice 1-9 or cancel, with a fingerprint", () => {
    const fp = "0123456789abcdef0123456789abcdef";
    expect(parseNeedsYouAnswer({ choice: "2", fingerprint: fp })).toEqual({
      choice: "2",
      fingerprint: fp,
    });
    expect(parseNeedsYouAnswer({ choice: "cancel", fingerprint: fp })?.choice).toBe("cancel");
    for (const body of [
      null,
      "2",
      [],
      { choice: 2, fingerprint: fp },
      { choice: "0", fingerprint: fp },
      { choice: "10", fingerprint: fp },
      { choice: "\r", fingerprint: fp },
      { choice: "1\r", fingerprint: fp },
      { choice: "enter", fingerprint: fp },
      { choice: "1" },
      { choice: "1", fingerprint: "xyz" },
      { choice: "1", fingerprint: fp.toUpperCase() },
    ]) {
      expect(parseNeedsYouAnswer(body)).toBeNull();
    }
  });
});

describe("the check and the send happen together", () => {
  test("matching fingerprint: exactly the choice's bytes", async () => {
    const h = harness([PERMISSION]);
    const out = await answerNeedsYou(
      { choice: "4", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.status).toBe(200);
    expect(out.reason).toBe("sent");
    expect(h.written).toEqual(["4"]);
    expect(h.captures()).toBe(1);
  });

  test("Cancel writes Esc and nothing else", async () => {
    const h = harness([PERMISSION]);
    const out = await answerNeedsYou(
      { choice: "cancel", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.status).toBe(200);
    expect(h.written).toEqual([NEEDS_YOU_CANCEL_BYTES]);
    expect(NEEDS_YOU_CANCEL_BYTES).toBe("\x1b");
  });

  test("stale fingerprint: nothing written, 409 with the card on screen now", async () => {
    const h = harness([QUESTION]);
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.status).toBe(409);
    expect(out.reason).toBe("question_changed");
    expect(out.card?.form).toBe("claude-question");
    expect(h.written).toEqual([]);
  });

  test("a label changed since the card was drawn: nothing written", async () => {
    const changed = PERMISSION.replace("   4. No", "   4. No, and delete everything");
    const h = harness([changed]);
    const out = await answerNeedsYou(
      { choice: "4", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.status).toBe(409);
    expect(out.reason).toBe("question_changed");
    expect(h.written).toEqual([]);
  });

  test("the question is gone: nothing written, 409", async () => {
    const h = harness([IDLE]);
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out).toEqual({ status: 409, reason: "question_gone", card: null });
    expect(h.written).toEqual([]);
  });

  test("the agent no longer waits: nothing written", async () => {
    const h = harness([PERMISSION]);
    h.deps.context = (screen) => ({ ...contextFor(screen), status: "working" });
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.reason).toBe("question_gone");
    expect(h.written).toEqual([]);
  });

  test("a capture that failed: nothing written, 503", async () => {
    const h = harness([null]);
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out).toEqual({ status: 503, reason: "screen_unreadable", card: null });
    expect(h.written).toEqual([]);
  });

  test("a choice the question does not have: nothing written", async () => {
    const h = harness([QUESTION]);
    const out = await answerNeedsYou(
      { choice: "7", fingerprint: fingerprintOf(QUESTION) },
      h.deps,
      createNeedsYouAnswerState(),
    );
    expect(out.status).toBe(400);
    expect(out.reason).toBe("invalid_answer");
    expect(h.written).toEqual([]);
  });
});

describe("one answer per question", () => {
  test("a second tap on the same question is not sent again", async () => {
    const h = harness([PERMISSION]);
    const state = createNeedsYouAnswerState();
    const request = { choice: "1" as const, fingerprint: fingerprintOf(PERMISSION) };
    expect((await answerNeedsYou(request, h.deps, state)).reason).toBe("sent");
    h.clock.now += NEEDS_YOU_ANSWER_SETTLE_MS - 1;
    const again = await answerNeedsYou(request, h.deps, state);
    expect(again.status).toBe(409);
    expect(again.reason).toBe("question_answered");
    expect(h.written).toEqual(["1"]);
    // The same question still on screen later (the agent asks again): fine.
    h.clock.now += 2;
    expect((await answerNeedsYou(request, h.deps, state)).reason).toBe("sent");
    expect(h.written).toEqual(["1", "1"]);
  });

  test("two answers at once: one is written", async () => {
    let release: (() => void) | null = null;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const written: string[] = [];
    const deps: NeedsYouAnswerDeps = {
      now: () => 1,
      capture: async () => {
        await gate;
        return PERMISSION;
      },
      context: contextFor,
      write: (bytes) => written.push(bytes),
    };
    const state = createNeedsYouAnswerState();
    const fp = fingerprintOf(PERMISSION);
    const first = answerNeedsYou({ choice: "1", fingerprint: fp }, deps, state);
    const second = answerNeedsYou({ choice: "4", fingerprint: fp }, deps, state);
    release!();
    const outcomes = await Promise.all([first, second]);
    expect(outcomes.map((o) => o.reason)).toEqual(["sent", "question_answered"]);
    expect(written).toEqual(["1"]);
    expect(state.inFlight).toBe(false);
  });

  test("a throwing capture frees the terminal", async () => {
    const state = createNeedsYouAnswerState();
    const deps: NeedsYouAnswerDeps = {
      now: () => 1,
      capture: async () => {
        throw new Error("tmux timed out");
      },
      context: contextFor,
      write: () => {
        throw new Error("must not write");
      },
    };
    await expect(
      answerNeedsYou({ choice: "1", fingerprint: fingerprintOf(PERMISSION) }, deps, state),
    ).rejects.toThrow("tmux timed out");
    expect(state.inFlight).toBe(false);
  });
});

// The terminal remembers the card of its last evaluated capture and sends it
// with the terminal list. A capture taken for an answer is newer: what it
// read replaces that, so a question that is gone stops being offered.
describe("what the fresh capture read is handed back", () => {
  const collect = () => {
    const seen: Array<string | null> = [];
    return { seen, dep: (card: { fingerprint: string } | null) => void seen.push(card?.fingerprint ?? null) };
  };

  test("no question on the screen: none is remembered", async () => {
    const h = harness([IDLE]);
    const c = collect();
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      { ...h.deps, seen: c.dep },
      createNeedsYouAnswerState(),
    );
    expect(out.reason).toBe("question_gone");
    expect(c.seen).toEqual([null]);
    expect(h.written).toEqual([]);
  });

  test("another question: that one is remembered", async () => {
    const h = harness([QUESTION]);
    const c = collect();
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      { ...h.deps, seen: c.dep },
      createNeedsYouAnswerState(),
    );
    expect(out.reason).toBe("question_changed");
    expect(c.seen).toEqual([fingerprintOf(QUESTION)]);
    expect(h.written).toEqual([]);
  });

  test("a capture that failed says nothing about the screen", async () => {
    const h = harness([null]);
    const c = collect();
    const out = await answerNeedsYou(
      { choice: "1", fingerprint: fingerprintOf(PERMISSION) },
      { ...h.deps, seen: c.dep },
      createNeedsYouAnswerState(),
    );
    expect(out.reason).toBe("screen_unreadable");
    expect(c.seen).toEqual([]);
  });
});

// The outside review of 13 December 2026: a refused answer returns the card
// now on the screen. That is screen text, so it passes the same check as the
// terminal list's card (may this person see the screen?), never "true".
describe("the refusal's card", () => {
  test("server.ts decides it with the attach check, as for the list", () => {
    const source = readFileSync(join(import.meta.dir, "server.ts"), "utf8");
    expect(source).not.toContain("mayViewScreen: true");
    const uses = source.split("mayViewTerminalScreen(").length - 1;
    // The definition, the terminal list and the answer route.
    expect(uses).toBe(3);
  });
});
