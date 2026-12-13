// How often one terminal may send a completion push to the person's phone or
// browser (web push, services/push-notifications.ts).

// An agent's own "done" notification and DeckTerm's turn/command completion
// detection often fire for the same moment; one push per burst is enough. A
// needs-input push is never swallowed by an earlier completion push.
export const COMPLETION_PUSH_DEDUPE_MS = 5_000;

// S12: needs-input pushes are spaced too, by this much per terminal. The text
// that raises one ("needs your permission", "waiting for your input") is
// terminal output, so a program printing it in a loop pushed to the phone
// every 2 s (the attention window). Same length as the window in which an
// agent's own input push suppresses the screen rule's (agent-status.ts).
export const INPUT_PUSH_MIN_SPACING_MS = 10_000;

export type CompletionPushKind = "agent" | "command" | "input";

export type CompletionPushPace = {
  lastCompletionPushAt?: number;
  lastInputPushAt?: number;
};

/**
 * Whether a push of `kind` may go out now; when it may, it is recorded in
 * `pace` (the terminal) as sent.
 */
export function takeCompletionPush(
  pace: CompletionPushPace,
  kind: CompletionPushKind,
  now: number,
): boolean {
  if (
    kind !== "input" &&
    pace.lastCompletionPushAt &&
    now - pace.lastCompletionPushAt < COMPLETION_PUSH_DEDUPE_MS
  ) {
    return false;
  }
  if (
    kind === "input" &&
    pace.lastInputPushAt &&
    now - pace.lastInputPushAt < INPUT_PUSH_MIN_SPACING_MS
  ) {
    return false;
  }
  pace.lastCompletionPushAt = now;
  if (kind === "input") pace.lastInputPushAt = now;
  return true;
}

