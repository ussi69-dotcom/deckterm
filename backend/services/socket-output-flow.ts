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

// Output that is one JSON object is told apart from the server's own messages.
//
// On a terminal socket the server's messages ({"type":"exit"} and the others)
// are text frames that hold one JSON object, and output is text frames too:
// the page tries each frame as a message first and shows it as text otherwise.
// What a program prints is not the server's word (docs/security-model.md,
// 8.3), so output never leaves as a frame that is one JSON object: it is sent
// as two frames, cut right after its first brace. Neither is a JSON object,
// and the terminal shows the same text in the same order.

/** Longer output between two braces is cut without being parsed: cutting
 *  changes nothing that is shown, so parsing would only cost time. */
const PARSE_LIMIT_CHARS = 4096;

const OPEN_BRACE = 0x7b;
const CLOSE_BRACE = 0x7d;

/** JSON's own white space: space, tab, line feed, carriage return. */
function isJsonSpace(code: number): boolean {
  return code === 0x20 || code === 0x09 || code === 0x0a || code === 0x0d;
}

/** The text frames one piece of output is sent as; joined they are the
 *  output. Ordinary output costs a look at its first character. */
function outputTextFrames(output: string): string[] {
  let first = 0;
  while (isJsonSpace(output.charCodeAt(first))) first++;
  if (output.charCodeAt(first) !== OPEN_BRACE) return [output];
  let last = output.length - 1;
  while (isJsonSpace(output.charCodeAt(last))) last--;
  if (output.charCodeAt(last) !== CLOSE_BRACE) return [output];
  if (output.length <= PARSE_LIMIT_CHARS) {
    try {
      JSON.parse(output);
    } catch {
      return [output];
    }
  }
  // The cut comes after every brace the output begins with. In a JSON object
  // that is its first brace only; output that was not parsed may begin with
  // more, and the second frame must not begin with one: then it is no object.
  let cut = first + 1;
  for (let i = cut; ; i++) {
    const code = output.charCodeAt(i);
    if (code === OPEN_BRACE) cut = i + 1;
    else if (!isJsonSpace(code)) break;
  }
  return [output.slice(0, cut), output.slice(cut)];
}

/**
 * Sends terminal output as text. Every bare output frame goes through here:
 * live output (sendTerminalOutput) and what a page gets again after a
 * reconnect. Answers what the last send() answered, 0 as soon as a frame was
 * dropped.
 */
export function sendOutputText(
  ws: Pick<OutputSocket, "send">,
  output: string,
): number {
  let result = 0;
  for (const frame of outputTextFrames(output)) {
    result = ws.send(frame);
    if (result === 0) break;
  }
  return result;
}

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
 * Sends one piece of live output as text. "overflow": the socket fell behind
 * just now and was closed (the caller may log it once); "skipped": it had
 * fallen behind before and gets nothing more.
 */
export function sendTerminalOutput(
  ws: OutputSocket,
  output: string,
  limitBytes: number = OUTPUT_QUEUE_LIMIT_BYTES,
): "sent" | "overflow" | "skipped" {
  return sendWithinLimit(ws, () => sendOutputText(ws, output), limitBytes);
}

/** The same for output inside the protocol=v2 envelope, which is a message
 *  of the server and stays one frame. */
export function sendOutputEnvelope(
  ws: OutputSocket,
  envelope: string,
): "sent" | "overflow" | "skipped" {
  return sendWithinLimit(ws, () => ws.send(envelope), OUTPUT_QUEUE_LIMIT_BYTES);
}

function sendWithinLimit(
  ws: OutputSocket,
  send: () => number,
  limitBytes: number,
): "sent" | "overflow" | "skipped" {
  if (overflowed.has(ws)) return "skipped";
  const result = send();
  if (result !== 0 && ws.getBufferedAmount() <= limitBytes) return "sent";
  overflowed.add(ws);
  try {
    ws.close(OUTPUT_OVERFLOW_CLOSE_CODE, OUTPUT_OVERFLOW_CLOSE_REASON);
  } catch {
    // Already closed.
  }
  return "overflow";
}
