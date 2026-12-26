import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import {
  OUTPUT_OVERFLOW_CLOSE_CODE,
  isOutputOverflowed,
  sendTerminalOutput,
} from "./socket-output-flow";

// Limits S11, part 4: a browser socket that cannot take terminal output as
// fast as it comes must not grow the server's memory without bound or lose
// frames silently. This runs a real Bun WebSocket server and a real client
// that stops reading (a paused TCP socket), so the server's queue really fills.

const cleanups: Array<() => void> = [];
afterEach(() => {
  for (const fn of cleanups.splice(0)) fn();
});

test("a client that stops reading is closed with 1013 once its queue passes the limit, and gets nothing more", async () => {
  const limit = 256 * 1024;
  const outcomes: string[] = [];
  let maxQueued = 0;
  let closeCode = 0;
  let sendsAfterOverflow = 0;
  const opened = Promise.withResolvers<any>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("no", { status: 400 });
    },
    websocket: {
      open(ws) {
        opened.resolve(ws);
      },
      message() {},
      close(_ws, code) {
        closeCode = code;
      },
    },
  });
  cleanups.push(() => server.stop(true));

  // A raw client: handshake, then stop reading.
  const client = net.connect(Number(server.port), "127.0.0.1");
  cleanups.push(() => client.destroy());
  await new Promise<void>((resolve) => client.once("connect", () => resolve()));
  client.write(
    [
      "GET / HTTP/1.1",
      `Host: 127.0.0.1:${server.port}`,
      "Upgrade: websocket",
      "Connection: Upgrade",
      "Sec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==",
      "Sec-WebSocket-Version: 13",
      "",
      "",
    ].join("\r\n"),
  );
  await new Promise<void>((resolve) => client.once("data", () => resolve()));
  client.pause();
  const ws = await opened.promise;

  const frame = "x".repeat(64 * 1024);
  for (let i = 0; i < 2000; i++) {
    const outcome = sendTerminalOutput(ws, frame, limit);
    outcomes.push(outcome);
    maxQueued = Math.max(maxQueued, ws.getBufferedAmount());
    if (outcome === "skipped") sendsAfterOverflow++;
    if (outcome !== "sent" && i > 0 && outcomes.includes("overflow") && sendsAfterOverflow > 3) break;
    if (i % 16 === 0) await Bun.sleep(1);
  }
  expect(outcomes).toContain("overflow");
  expect(outcomes.filter((o) => o === "overflow")).toHaveLength(1);
  expect(isOutputOverflowed(ws)).toBe(true);
  // Bounded: never much more than the limit plus one frame in memory.
  expect(maxQueued).toBeLessThanOrEqual(limit + frame.length);
  // Everything after the overflow is skipped, not queued.
  expect(outcomes.slice(outcomes.indexOf("overflow") + 1).every((o) => o === "skipped")).toBe(true);
  for (let i = 0; i < 100 && closeCode === 0; i++) await Bun.sleep(20);
  expect(closeCode).toBe(OUTPUT_OVERFLOW_CLOSE_CODE);
});

test("a client that keeps up gets every frame", async () => {
  const received: string[] = [];
  const opened = Promise.withResolvers<any>();
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch(req, srv) {
      if (srv.upgrade(req)) return;
      return new Response("no", { status: 400 });
    },
    websocket: { open: (ws) => opened.resolve(ws), message() {} },
  });
  cleanups.push(() => server.stop(true));
  const client = new WebSocket(`ws://127.0.0.1:${server.port}/`);
  cleanups.push(() => client.close());
  client.addEventListener("message", (e) => received.push(String(e.data)));
  const ws = await opened.promise;
  for (let i = 0; i < 200; i++) expect(sendTerminalOutput(ws, `frame ${i}`, 4096)).toBe("sent");
  for (let i = 0; i < 100 && received.length < 200; i++) await Bun.sleep(10);
  expect(received).toEqual(Array.from({ length: 200 }, (_, i) => `frame ${i}`));
});

test("a dropped frame (send answers 0) also closes the socket", () => {
  const closed: number[] = [];
  const ws = {
    send: () => 0,
    getBufferedAmount: () => 0,
    close: (code?: number) => void closed.push(code ?? 0),
  };
  expect(sendTerminalOutput(ws, "a")).toBe("overflow");
  expect(sendTerminalOutput(ws, "b")).toBe("skipped");
  expect(closed).toEqual([OUTPUT_OVERFLOW_CLOSE_CODE]);
});

// Output that is one JSON object. The page reads such a text frame as a
// message of the server (web/app.js), so output never leaves as one.

/** The frames one piece of output is sent as. */
function framesOf(output: string): string[] {
  const frames: string[] = [];
  const outcome = sendTerminalOutput(
    {
      send: (frame) => frames.push(frame),
      getBufferedAmount: () => 0,
      close: () => {},
    },
    output,
  );
  expect(outcome).toBe("sent");
  expect(frames.join("")).toBe(output);
  return frames;
}

function isJsonObject(frame: string): boolean {
  try {
    const value = JSON.parse(frame);
    return typeof value === "object" && value !== null && !Array.isArray(value);
  } catch {
    return false;
  }
}

test("output that is one JSON object is sent in two pieces, cut right after its first brace", () => {
  const cases: Array<[string, string, string]> = [
    ['{"type":"exit"}', "{", '"type":"exit"}'],
    ["{}", "{", "}"],
    [' \t\r\n{ "type" : "exit" } \r\n\t ', " \t\r\n{", ' "type" : "exit" } \r\n\t '],
    ['{"a":{"type":"exit"}}', "{", '"a":{"type":"exit"}}'],
    // A character of two UTF-16 units right behind the cut and before it.
    ['{"\u{1F600}":"\u{1F600}"}', "{", '"\u{1F600}":"\u{1F600}"}'],
  ];
  for (const [output, head, tail] of cases) {
    expect(framesOf(output)).toEqual([head, tail]);
    expect([head, tail].some(isJsonObject)).toBe(false);
  }
});

test("every other output is sent as it is, in one frame", () => {
  for (const output of [
    "",
    " \r\n",
    "$ ls\r\n",
    "{",
    "}",
    " { ",
    "{ echo hi; }",
    '{{"type":"exit"}',
    '{"type":"exit"}{"type":"exit"}',
    '{"type":"exit"} $ ',
    '\u001b[1m{"type":"exit"}',
    // A no-break space is not JSON white space, so this parses as nothing.
    '\u00a0{"type":"exit"}',
    // JSON, but no object: the page shows these as text.
    '[{"type":"exit"}]',
    "42",
    '"exit"',
    "null",
    "true",
    "\u{1F600}{}\u{1F600}",
  ]) {
    expect(framesOf(output)).toEqual([output]);
  }
});

test("large output between two braces is cut without being parsed, and no piece is one JSON object", () => {
  const megabytes = "x".repeat(4 * 1024 * 1024);
  const parse = JSON.parse;
  let parsed = 0;
  JSON.parse = ((text: string) => {
    parsed = Math.max(parsed, text.length);
    return parse(text);
  }) as typeof JSON.parse;
  let sent: string[][];
  try {
    sent = [
      framesOf('{"type":"exit","x":"' + megabytes + '"}'),
      // No JSON as a whole, but it would be one object without its first
      // brace: the cut comes after all the braces it begins with.
      framesOf('{ {{"type":"exit"}' + " ".repeat(megabytes.length)),
      framesOf(megabytes),
    ];
  } finally {
    JSON.parse = parse;
  }
  expect(sent.map((frames) => frames.length)).toEqual([2, 2, 1]);
  expect(sent[0][0]).toBe("{");
  expect(sent[1][0]).toBe("{ {{");
  expect(sent.flat().some(isJsonObject)).toBe(false);
  expect(parsed).toBeLessThanOrEqual(4096);
});

test("when the first piece already finds the socket too far behind, the second is not sent", () => {
  const frames: string[] = [];
  const ws = {
    send: (frame: string) => {
      frames.push(frame);
      return 0;
    },
    getBufferedAmount: () => 0,
    close: () => {},
  };
  expect(sendTerminalOutput(ws, '{"type":"exit"}')).toBe("overflow");
  expect(frames).toEqual(["{"]);
  expect(sendTerminalOutput(ws, '{"type":"exit"}')).toBe("skipped");
  expect(frames).toEqual(["{"]);
});
