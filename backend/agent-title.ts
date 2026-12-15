// The agent's own session title, shown on its tab and its Agents row in
// place of the folder name (audit 2026-12-11, H3: two agents in one folder
// could not be told apart). The window title (OSC 0 / OSC 2) is text a
// program prints, so it is cleaned here, on the server, before it is sent
// with the session list, and the page draws it as text only. It names a
// session and never triggers anything.

/** A title is at most this many characters, an ellipsis included. */
export const AGENT_TITLE_MAX_CHARS = 60;

/**
 * A title change alone wakes a person's pages (the agents_changed frame) at
 * most once per this window per session. Agents animate a glyph in front of
 * their title many times a second; that glyph is dropped below, but a
 * program could also change the words that fast.
 */
export const AGENT_TITLE_SIGNAL_INTERVAL_MS = 5_000;

// Line breaks and tabs become spaces; every other control character goes.
const WHITESPACE_CONTROL_RE = /[\t\n\v\f\r\u0085]/g;
// Control characters, invisible formatting characters (direction overrides
// and isolates, zero-width characters, the byte-order mark, soft hyphens, tag
// characters) and every other character Unicode lets a renderer draw as
// nothing (Hangul fillers, variation selectors), plus lone surrogates.
const INVISIBLE_RE = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}]/gu;
// Leading words made of symbols only: the spinner or status glyph agents
// animate at the start of their title ("✳ ", "⠋ ", "◐ ", Codex's "[ ! ] ").
// A symbol stuck to a letter or a digit ("#123", "(wip)") is kept.
const LEADING_GLYPHS_RE = /^(?:[^\p{L}\p{N}\s]+(?:\s+|$))+/u;

/** The title to show for an agent's raw window title; "" means no title. */
export function cleanAgentTitle(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const words = raw
    .replace(WHITESPACE_CONTROL_RE, " ")
    .replace(INVISIBLE_RE, "")
    .replace(/\s+/gu, " ")
    .trim()
    .replace(LEADING_GLYPHS_RE, "");
  const chars = Array.from(words);
  if (chars.length <= AGENT_TITLE_MAX_CHARS) return words;
  return chars.slice(0, AGENT_TITLE_MAX_CHARS - 1).join("").trimEnd() + "…";
}

/**
 * Lets a session's title change wake its owner's pages at once, then at most
 * once per `intervalMs`; changes inside the window are carried by one signal
 * at its end, so the last title is never left unsent. `send(ownerId)` goes
 * to the per-person coalescer of the agents_changed frame.
 */
export function createAgentTitleSignal({
  send,
  now = () => Date.now(),
  setTimer = (fn, ms) => setTimeout(fn, ms),
  clearTimer = (id) => clearTimeout(id as ReturnType<typeof setTimeout>),
  intervalMs = AGENT_TITLE_SIGNAL_INTERVAL_MS,
}: {
  send: (ownerId: string) => void;
  now?: () => number;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (id: unknown) => void;
  intervalMs?: number;
}) {
  const sessions = new Map<
    string,
    { ownerId: string; lastSentAt: number; timer: unknown }
  >();
  return {
    changed(sessionId: string, ownerId: string) {
      let entry = sessions.get(sessionId);
      if (!entry) {
        entry = { ownerId, lastSentAt: -Infinity, timer: null };
        sessions.set(sessionId, entry);
      }
      entry.ownerId = ownerId;
      if (entry.timer !== null) return;
      const wait = entry.lastSentAt + intervalMs - now();
      if (wait <= 0) {
        entry.lastSentAt = now();
        send(ownerId);
        return;
      }
      const pending = entry;
      pending.timer = setTimer(() => {
        pending.timer = null;
        pending.lastSentAt = now();
        send(pending.ownerId);
      }, wait);
    },
    /** The session ended: no signal is left waiting for it. */
    forget(sessionId: string) {
      const entry = sessions.get(sessionId);
      if (entry?.timer != null) clearTimer(entry.timer);
      sessions.delete(sessionId);
    },
    size: () => sessions.size,
  };
}
