// The answer to a "needs you" card (design
// docs/plans/2026-12-12-needs-you-card-design.md, section 5).
//
// The page sends the choice together with the fingerprint of the question it
// showed. Here, in one place, the server takes a fresh capture, reads the
// question again, compares, and only then writes the bytes of that one
// choice (or Esc). A different question, or none: nothing is written and the
// answer is 409 with a reason the page explains in one sentence.
//
// The route in server.ts checks first that the caller may type into the
// terminal (terminal.write, the same check as typing), counts the request
// against a rate limit and writes the audit row; this module is the I/O-free
// part, with the capture and the write injected.

import {
  extractNeedsYouCard,
  type NeedsYouCard,
  type NeedsYouInput,
} from "./needs-you-card";

export type NeedsYouChoice =
  | "1"
  | "2"
  | "3"
  | "4"
  | "5"
  | "6"
  | "7"
  | "8"
  | "9"
  | "cancel";

export type NeedsYouAnswerRequest = {
  choice: NeedsYouChoice;
  fingerprint: string;
};

/** Esc: the card's Cancel. */
export const NEEDS_YOU_CANCEL_BYTES = "\x1b";

/**
 * After an answer was written, the same question is not answered again for
 * this long: the agent needs a moment to redraw, and a second tap (or a
 * second device) must not send a digit into whatever comes next.
 */
export const NEEDS_YOU_ANSWER_SETTLE_MS = 3_000;

/** Per terminal: whether an answer is being checked, and the last one sent. */
export type NeedsYouAnswerState = {
  inFlight: boolean;
  last: { fingerprint: string; at: number } | null;
};

export function createNeedsYouAnswerState(): NeedsYouAnswerState {
  return { inFlight: false, last: null };
}

export type NeedsYouAnswerDeps = {
  now(): number;
  /** A fresh visible capture of the pane; null when it failed. */
  capture(): Promise<string | null>;
  /** Agent, committed status, rule and width for this screen. */
  context(screen: string): Omit<NeedsYouInput, "screen">;
  /** Writes through the terminal's input path (the person's own account). */
  write(bytes: string): void;
  /**
   * What this fresh capture read (a card, or none), for the terminal to
   * remember in place of what an older capture read. Not called when the
   * capture failed.
   */
  seen?(card: NeedsYouCard | null): void;
};

export type NeedsYouAnswerReason =
  | "sent"
  | "question_changed"
  | "question_gone"
  | "question_answered"
  | "screen_unreadable"
  | "invalid_answer";

export type NeedsYouAnswerOutcome = {
  status: 200 | 400 | 409 | 503;
  reason: NeedsYouAnswerReason;
  /** The card on the screen now (for the page to redraw), or null. */
  card: NeedsYouCard | null;
  /** The bytes written; only on "sent". */
  bytes?: string;
};

const CHOICES = new Set(["1", "2", "3", "4", "5", "6", "7", "8", "9", "cancel"]);

/** The request body, or null when it is not exactly a choice and a fingerprint. */
export function parseNeedsYouAnswer(body: unknown): NeedsYouAnswerRequest | null {
  if (!body || typeof body !== "object" || Array.isArray(body)) return null;
  const { choice, fingerprint } = body as Record<string, unknown>;
  if (typeof choice !== "string" || !CHOICES.has(choice)) return null;
  if (typeof fingerprint !== "string" || !/^[0-9a-f]{32}$/.test(fingerprint)) {
    return null;
  }
  return { choice: choice as NeedsYouChoice, fingerprint };
}

/**
 * Checks the screen and writes one choice, or nothing. `state` belongs to
 * the terminal: one answer at a time, and none twice for the same question.
 */
export async function answerNeedsYou(
  request: NeedsYouAnswerRequest,
  deps: NeedsYouAnswerDeps,
  state: NeedsYouAnswerState,
): Promise<NeedsYouAnswerOutcome> {
  if (state.inFlight) {
    return { status: 409, reason: "question_answered", card: null };
  }
  state.inFlight = true;
  try {
    const screen = await deps.capture();
    if (typeof screen !== "string") {
      return { status: 503, reason: "screen_unreadable", card: null };
    }
    const card = extractNeedsYouCard({ ...deps.context(screen), screen });
    deps.seen?.(card);
    if (!card) return { status: 409, reason: "question_gone", card: null };
    if (card.fingerprint !== request.fingerprint) {
      return { status: 409, reason: "question_changed", card };
    }
    const last = state.last;
    if (
      last &&
      last.fingerprint === card.fingerprint &&
      deps.now() - last.at < NEEDS_YOU_ANSWER_SETTLE_MS
    ) {
      return { status: 409, reason: "question_answered", card };
    }
    let bytes: string;
    if (request.choice === "cancel") {
      bytes = NEEDS_YOU_CANCEL_BYTES;
    } else {
      const option = card.options.find((o) => o.key === request.choice);
      if (!option) return { status: 400, reason: "invalid_answer", card };
      bytes = option.key;
    }
    state.last = { fingerprint: card.fingerprint, at: deps.now() };
    deps.write(bytes);
    return { status: 200, reason: "sent", card, bytes };
  } finally {
    state.inFlight = false;
  }
}
