// Terminal output to a browser socket that cannot keep up (limits S11,
// part 4; design docs/plans/2026-12-12-runaway-limits-design.md).
//
// Bun's ServerWebSocket.send() answers how the frame went: the number of
// bytes sent, -1 when it was queued behind earlier frames (backpressure), or
// 0 when it was dropped because the socket's queue is past its limit. Output
// used to be sent without looking, so a slow client (a phone on a poor link,
// a stalled tab) either queued up to 16 MB in the server's memory or silently
// lost frames, and its screen stayed wrong.
//
// Now a socket whose queue passes OUTPUT_QUEUE_LIMIT_BYTES, or whose frame was
// dropped, gets no more output and is closed with OUTPUT_OVERFLOW_CLOSE_CODE.
// The page reconnects as after any dropped connection, and the reconnect
// redraws the screen: from tmux for a tmux terminal (a fresh pane capture),
// from the server's replay buffer otherwise. Input typed meanwhile waits in
// the page's input queue. No new frame type is needed.

/** Bytes a socket may have queued before it counts as too slow. */
export const OUTPUT_QUEUE_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * 1013 "Try Again Later" (RFC 6455 registry): the server could not deliver
 * to this client now. Any close the page did not ask for makes it reconnect
 * (web/reconnect-classify.js); the code says why in logs and devtools.
 */
export const OUTPUT_OVERFLOW_CLOSE_CODE = 1013;
export const OUTPUT_OVERFLOW_CLOSE_REASON = "output-overflow";

export type OutputSocket = {
  send(data: string): number;
  getBufferedAmount(): number;
  close(code?: number, reason?: string): void;
};

const overflowed = new WeakSet<object>();

/** Whether this socket was closed for falling behind. */
export function isOutputOverflowed(ws: object): boolean {
  return overflowed.has(ws);
}

/**
 * Sends one output frame. "overflow": the socket fell behind just now and was
 * closed (the caller may log it once); "skipped": it had fallen behind
 * before and gets nothing more.
 */
export function sendTerminalOutput(
  ws: OutputSocket,
  frame: string,
  limitBytes: number = OUTPUT_QUEUE_LIMIT_BYTES,
): "sent" | "overflow" | "skipped" {
  if (overflowed.has(ws)) return "skipped";
  const result = ws.send(frame);
  if (result !== 0 && ws.getBufferedAmount() <= limitBytes) return "sent";
  overflowed.add(ws);
  try {
    ws.close(OUTPUT_OVERFLOW_CLOSE_CODE, OUTPUT_OVERFLOW_CLOSE_REASON);
  } catch {
    // Already closed.
  }
  return "overflow";
}
