import { afterEach, expect, test } from "bun:test";
import net from "node:net";
import { chmod, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  completeUtf8Length,
  createTerminalOutputDecoder,
  decodeLogBytes,
  logTextEndOffset,
} from "./services/terminal-output-decoder";

// Terminal output is bytes; the page gets text. A character of two to four
// bytes can reach the server in two reads of the terminal: the program wrote
// it in two pieces, or a read ended inside it. Decoding each read on its own
// turned both halves into replacement characters (U+FFFD), so Czech letters,
// box-drawing lines and emoji showed as "�" now and then (audit 2026-12-11).
//
// A real server runs as a child process with a fully explicit environment
// (--no-env-file), a raw terminal (no tmux), and its state folder and HOME
// under a short mkdtemp root; the port comes from the OS. A small program in
// the terminal writes the text in pieces, and the test reads it back over the
// terminal's WebSocket, as a page does.

const REPO_ROOT = join(import.meta.dir, "..");
const childProcesses = new Set<Bun.Subprocess>();
const runRoots: string[] = [];

afterEach(async () => {
  for (const child of childProcesses) {
    child.kill("SIGTERM");
    await child.exited.catch(() => {});
  }
  childProcesses.clear();
  await killProcessesUnder(runRoots);
  await Promise.all(runRoots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function processesReferencing(roots: string[]): Promise<number[]> {
  const ps = Bun.spawn(["ps", "-eo", "pid=,args="], { stdout: "pipe", stderr: "ignore" });
  const out = await new Response(ps.stdout).text();
  await ps.exited;
  const pids: number[] = [];
  for (const line of out.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.*)$/);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === process.pid) continue;
    if (roots.some((root) => match[2]!.includes(`${root}/`))) pids.push(pid);
  }
  return pids;
}

/** Ends the writer programs these tests started, should one outlive its terminal. */
async function killProcessesUnder(roots: string[]): Promise<void> {
  if (roots.length === 0) return;
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const pids = await processesReferencing(roots);
    if (pids.length === 0) return;
    for (const pid of pids) {
      try {
        process.kill(pid, signal);
      } catch {
        // Already gone.
      }
    }
    await Bun.sleep(200);
  }
}

async function getFreePort(): Promise<number> {
  return await new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const address = srv.address();
      if (!address || typeof address === "string") return reject(new Error("no port"));
      const port = address.port;
      srv.close((err) => (err ? reject(err) : resolve(port)));
    });
  });
}

type Harness = { port: number; root: string; workRoot: string; output: string[] };

function drain(stream: ReadableStream<Uint8Array> | number | undefined | null, sink: string[]) {
  if (!stream || typeof stream === "number") return;
  void (async () => {
    const decoder = new TextDecoder();
    for await (const chunk of stream) sink.push(decoder.decode(chunk, { stream: true }));
  })().catch(() => {});
}

async function startRawServer(): Promise<Harness> {
  const root = await mkdtemp(join(tmpdir(), "dtu8-"));
  runRoots.push(root);
  const port = await getFreePort();
  const h: Harness = { port, root, workRoot: join(root, "w"), output: [] };
  const home = join(root, "h");
  await mkdir(h.workRoot, { recursive: true });
  await mkdir(home, { recursive: true });
  // A plain prompt, so nothing of a profile ends up in the output.
  await writeFile(join(home, ".bashrc"), "PS1='$ '\n");
  const env: Record<string, string> = {
    HOME: home,
    USER: process.env.USER || "deckterm-test",
    PATH: process.env.PATH || "/usr/local/bin:/usr/bin:/bin",
    LANG: "C.UTF-8",
    SHELL: "/bin/bash",
    HOST: "127.0.0.1",
    PORT: String(port),
    TMUX_BACKEND: "0",
    DECKTERM_STATE_DIR: join(root, "s"),
    ALLOWED_FILE_ROOTS: h.workRoot,
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_PUBLISH_MODE: "local",
    DECKTERM_OS_ISOLATION: "0",
    DECKTERM_RETENTION_DISABLED: "1",
    CF_ACCESS_REQUIRED: "0",
    CF_ACCESS_TEAM_NAME: "",
    CF_ACCESS_AUD: "",
  };
  const child = Bun.spawn([process.execPath, "--no-env-file", "run", "backend/index.ts"], {
    cwd: REPO_ROOT,
    env,
    stdout: "pipe",
    stderr: "pipe",
  });
  childProcesses.add(child);
  drain(child.stdout, h.output);
  drain(child.stderr, h.output);
  for (let attempt = 0; attempt < 150; attempt++) {
    try {
      const res = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: AbortSignal.timeout(2000) });
      if (res.ok) return h;
    } catch {
      // Not listening yet.
    }
    await Bun.sleep(100);
  }
  throw new Error(`server on port ${port} never became healthy:\n${h.output.join("")}`);
}

// A terminal's socket carries two kinds of text frames: the terminal's output,
// and the server's own frames (JSON objects with a `type`: the state of the
// terminal, the reconnect steps, pong and so on). The page takes its own
// frames out before it draws (socket.onmessage in web/app.js) and so does this
// reader. One of them can arrive between two frames of output: when a program
// ends, `terminal_state` is sent at once and now and then overtakes the last
// piece of output. A reader that kept it counted its 121 characters as output.
const CONTROL_FRAME_TYPES = new Set([
  "ping",
  "pong",
  "reconnect_lifecycle",
  "terminal_state",
  "agents_changed",
  "scroll-position",
  "exit",
  "terminal_dead",
  "terminal_ended",
  "session_handoff",
  "idle_timeout",
]);

function isControlFrame(frame: string): boolean {
  if (!frame.startsWith("{")) return false;
  try {
    const parsed = JSON.parse(frame) as { type?: unknown } | null;
    return typeof parsed?.type === "string" && CONTROL_FRAME_TYPES.has(parsed.type);
  } catch {
    return false;
  }
}

async function openTerminal(h: Harness) {
  const res = await fetch(`http://127.0.0.1:${h.port}/api/terminals`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ cols: 120, rows: 30, cwd: h.workRoot }),
  });
  expect(res.status).toBe(200);
  const { id } = (await res.json()) as { id: string };
  const ws = new WebSocket(`ws://127.0.0.1:${h.port}/ws/terminals/${id}`);
  const received: string[] = [];
  ws.addEventListener("message", (event) => {
    // Output frames are text; a binary frame would fail the test below.
    if (typeof event.data === "string" && isControlFrame(event.data)) return;
    received.push(typeof event.data === "string" ? event.data : "<binary frame>");
  });
  await new Promise<void>((resolve, reject) => {
    ws.addEventListener("open", () => resolve());
    ws.addEventListener("error", () => reject(new Error("socket did not open")));
  });
  const type = (line: string) => ws.send(JSON.stringify({ type: "input", data: line }));
  const text = () => received.join("");
  return { id, ws, type, text };
}

async function waitFor(check: () => boolean, what: string, timeoutMs = 20_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (check()) return;
    await Bun.sleep(50);
  }
  throw new Error(`timed out waiting for ${what}`);
}

const countReplacements = (text: string) => text.split("\uFFFD").length - 1;

/** What the program printed between its two markers, as the page got it. */
function between(text: string, start: string, end: string): string {
  const from = text.lastIndexOf(start);
  const to = text.indexOf(end, from);
  return from >= 0 && to > from ? text.slice(from + start.length, to) : "";
}

test("the server's own frames are told from terminal output", () => {
  // The two state frames as a server sent them around a program's run.
  const started =
    '{"type":"terminal_state","running":true,"lastExitCode":null,"agentName":null,"agentState":null,"agentTurnCompletedAt":null}';
  const ended =
    '{"type":"terminal_state","running":false,"lastExitCode":0,"agentName":null,"agentState":null,"agentTurnCompletedAt":null}';
  expect(ended.length).toBe(121);
  expect([started, ended, '{"type":"pong"}', '{"type":"agents_changed"}'].map(isControlFrame)).toEqual([
    true,
    true,
    true,
    true,
  ]);
  // Output stays output: text, text that only begins like an object, an object
  // with a type the server does not send, and JSON that is not an object.
  expect(
    ["plain ascii ", "{ not json", '{"type":"something a program printed"}', '{"running":false}', "[1,2]", "null"].map(
      isControlFrame,
    ),
  ).toEqual([false, false, false, false, false, false]);
});

test("a character written in two pieces reaches the page whole", async () => {
  const h = await startRawServer();
  const term = await openTerminal(h);
  // Each printf is one write; the pause makes each piece its own read. The
  // markers are printed in two parts, so the typed command line (which the
  // terminal echoes) never contains them.
  const script = [
    "printf '%s%s' BEG IN",
    "printf '\\304'; sleep 0.2; printf '\\215'", // č as 1 + 1 bytes
    "printf '\\342'; sleep 0.2; printf '\\224\\200'", // ─ as 1 + 2
    "printf '\\342\\224'; sleep 0.2; printf '\\200'", // ─ as 2 + 1
    "printf '\\360'; sleep 0.2; printf '\\237\\231\\202'", // 🙂 as 1 + 3
    "printf '\\360\\237'; sleep 0.2; printf '\\231\\202'", // 🙂 as 2 + 2
    "printf '\\360\\237\\231'; sleep 0.2; printf '\\202'", // 🙂 as 3 + 1
    "printf '%s%s\\n' EN D",
    "",
  ].join("\n");
  await writeFile(join(h.workRoot, "split.sh"), script);
  term.type("bash split.sh\r");
  await waitFor(() => /BEGIN[\s\S]*END/.test(term.text()), "the markers around the split characters");
  const shown = between(term.text(), "BEGIN", "END");
  expect({ shown, replacements: countReplacements(shown) }).toEqual({
    shown: "č──🙂🙂🙂",
    replacements: 0,
  });
  term.ws.close();
}, 60_000);

// The same kind of text as people print: Czech, box drawing, symbols, emoji
// and characters outside the first 65536 (four bytes, two UTF-16 units).
const PIECES = [
  "Příliš žluťoučký kůň úpěl ďábelské ódy. ",
  "┌──┬──┐ │ ╔═╗ ╚═╝ ",
  "🙂 ",
  "𝄞 ",
  "ěščřžýáíé ÚŮĎŤŇ ",
  "€ → ✓ ✳ ",
  "plain ascii ",
];

/** A deterministic stream of text lines, about `bytes` long. */
function makeText(bytes: number, seed: number): string {
  let s = seed >>> 0;
  const next = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
  const lines: string[] = [];
  let size = 0;
  let line = "";
  while (size < bytes) {
    const piece = PIECES[Math.floor(next() * PIECES.length)]!;
    line += piece;
    size += Buffer.byteLength(piece);
    if (line.length > 60) {
      lines.push(line);
      line = "";
      size += 1;
    }
  }
  lines.push(line);
  return lines.join("\n") + "\n";
}

test("340 KB of multi-byte text written in pieces of random size reaches the page without a replacement character", async () => {
  const h = await startRawServer();
  const term = await openTerminal(h);
  const text = makeText(340 * 1024, 20261211);
  await writeFile(join(h.workRoot, "stream.txt"), text);
  // Writes the file in pieces of 1 to 4096 bytes (fixed seed), each piece
  // one write, with a short pause now and then so reads end inside pieces.
  await writeFile(
    join(h.workRoot, "writer.js"),
    [
      'const fs = require("node:fs");',
      "const bytes = fs.readFileSync(process.argv[2]);",
      "let s = 7;",
      "const next = () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;",
      "const pause = (ms) => Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);",
      'fs.writeSync(1, "<<" + "S>>");',
      "for (let i = 0, n = 0; i < bytes.length; i += n) {",
      "  n = 1 + Math.floor(next() * 4096);",
      "  fs.writeSync(1, bytes.subarray(i, i + n));",
      "  if (next() < 0.2) pause(2);",
      "}",
      'fs.writeSync(1, "<<" + "E>>");',
      "",
    ].join("\n"),
  );
  term.type(`'${process.execPath}' writer.js stream.txt\r`);
  await waitFor(() => term.text().includes("<<E>>"), "the end of the stream", 30_000);
  const shown = between(term.text(), "<<S>>", "<<E>>");
  // The terminal turns each line feed into CR LF (onlcr); nothing else changes.
  const expected = text.replaceAll("\n", "\r\n");
  const replacements = countReplacements(shown);
  console.log(`[utf8-split] ${Buffer.byteLength(text)} bytes, ${replacements} replacement characters on the page`);
  expect(replacements).toBe(0);
  expect(shown.length).toBe(expected.length);
  expect(shown === expected).toBe(true);
  term.ws.close();
}, 90_000);

// --- the converting functions, with real chunking ---------------------------

const encoder = new TextEncoder();
const once = (bytes: Uint8Array) => new TextDecoder().decode(bytes);

function seeded(seed: number) {
  let s = seed >>> 0;
  return () => (s = (Math.imul(s, 1664525) + 1013904223) >>> 0) / 2 ** 32;
}

// Text, escape sequences and the invalid bytes programs print (binary): a
// stray byte, a lead byte without its continuation, an overlong form, an
// encoded surrogate, a four-byte character cut short. No byte order mark: a
// read that starts with one loses it (TextDecoder's default), today as before.
const STREAM_PIECES = [
  ...PIECES,
  "\x1b[1;31m┃ red\x1b[0m ",
  "\x1b]0;✳ Claude Code\x07",
  "\x1b]9;9;deckterm;running;start\x07",
  "line\r\n",
].map((piece) => encoder.encode(piece));
const INVALID = [
  [0xff],
  [0x80],
  [0xc3, 0x28],
  [0xe2, 0x28, 0xa1],
  [0xc0, 0xaf],
  [0xed, 0xa0, 0x80],
  [0xf0, 0x9f, 0x41],
  [0xe0, 0x80, 0x41],
].map((bytes) => new Uint8Array(bytes));

function mixedStream(bytes: number, seed: number): Uint8Array {
  const next = seeded(seed);
  const parts: Uint8Array[] = [];
  let size = 0;
  while (size < bytes) {
    const from = next() < 0.03 ? INVALID : STREAM_PIECES;
    const part = from[Math.floor(next() * from.length)]!;
    parts.push(part);
    size += part.length;
  }
  const out = new Uint8Array(size);
  let at = 0;
  for (const part of parts) {
    out.set(part, at);
    at += part.length;
  }
  return out;
}

const MiB = 1024 * 1024;
const STREAM = mixedStream(MiB, 20261216);
const WHOLE = once(STREAM);

function decodeInChunks(chunks: Uint8Array[]): string {
  const decoder = createTerminalOutputDecoder();
  let text = "";
  for (const chunk of chunks) text += decoder.decode(chunk);
  return text + decoder.flush();
}

function randomChunks(bytes: Uint8Array, seed: number, maxSize: number): Uint8Array[] {
  const next = seeded(seed);
  const chunks: Uint8Array[] = [];
  for (let at = 0, size = 0; at < bytes.length; at += size) {
    size = 1 + Math.floor(next() * maxSize);
    chunks.push(bytes.subarray(at, at + size));
  }
  return chunks;
}

test("the test stream has multi-byte characters and invalid bytes", () => {
  expect(STREAM.length).toBeGreaterThanOrEqual(MiB);
  expect(WHOLE.includes("ř")).toBe(true);
  expect(WHOLE.includes("🙂")).toBe(true);
  expect(WHOLE.includes("𝄞")).toBe(true);
  // The invalid bytes decode to replacement characters when decoded whole.
  expect(countReplacements(WHOLE)).toBeGreaterThan(1000);
});

test("a live stream cut at every position in a window decodes as the stream decoded once", () => {
  // The window starts in the middle and spans characters of each width and
  // invalid bytes; every cut decodes the whole megabyte, so it is 1024 wide.
  const from = 300_000;
  for (let cut = from; cut < from + 1024; cut++) {
    const text = decodeInChunks([STREAM.subarray(0, cut), STREAM.subarray(cut)]);
    if (text !== WHOLE) throw new Error(`cut at ${cut} changed the text`);
  }
}, 20_000);

test("a live stream in reads of random size (fixed seeds) decodes as the stream decoded once", () => {
  for (const [seed, maxSize] of [
    [1, 9000],
    [2, 9000],
    [3, 4096],
    [4, 256],
    [5, 7],
    [6, 2],
  ] as const) {
    const text = decodeInChunks(randomChunks(STREAM, seed, maxSize));
    expect({ seed, same: text === WHOLE }).toEqual({ seed, same: true });
  }
});

test("a read that ends on a character boundary decodes exactly as it did before", () => {
  // Today's decoding: every read on its own. For reads that never end inside
  // a character the new decoder gives the same text read by read.
  const before = new TextDecoder();
  const decoder = createTerminalOutputDecoder();
  const next = seeded(9);
  for (let at = 0; at < STREAM.length; ) {
    let end = Math.min(STREAM.length, at + 1 + Math.floor(next() * 5000));
    end = at + completeUtf8Length(STREAM.subarray(at, end));
    if (end === at) end = Math.min(STREAM.length, at + 4);
    const read = STREAM.subarray(at, end);
    if (completeUtf8Length(read) === read.length) {
      expect(decoder.decode(read) === before.decode(read)).toBe(true);
    } else {
      decoder.decode(read);
    }
    at = end;
  }
});

test("the decoder holds back at most the 3 bytes of one unfinished character, and flushes them at the end", () => {
  const decoder = createTerminalOutputDecoder();
  const chunks = randomChunks(STREAM.subarray(0, 64 * 1024), 11, 300);
  let text = "";
  let seen = 0;
  for (const chunk of chunks) {
    text += decoder.decode(chunk);
    seen += chunk.length;
    // What came out is the decoding of everything but the last 0 to 3 bytes.
    const held = [0, 1, 2, 3].find(
      (n) => n <= seen && once(STREAM.subarray(0, seen - n)) === text,
    );
    if (held === undefined) throw new Error(`more than 3 bytes held after ${seen} bytes`);
  }
  // The end of the stream: an unfinished character becomes U+FFFD, as before.
  const end = createTerminalOutputDecoder();
  expect(end.decode(new Uint8Array([0x41, 0xf0, 0x9f]))).toBe("A");
  expect(end.flush()).toBe("\uFFFD");
  expect(end.flush()).toBe("");
  // Text the terminal already hands over as a string passes unchanged.
  expect(end.decode("č─")).toBe("č─");
});

test("a log read by offset at every cut in a window decodes as the stream decoded once", () => {
  // A part of the stream that starts and ends on character boundaries, as a
  // log does once the writer has finished writing.
  let from = 500_000;
  while ((STREAM[from]! & 0xc0) === 0x80) from++;
  const slice = STREAM.subarray(from, from + 64 * 1024);
  const part = slice.subarray(0, completeUtf8Length(slice));
  const whole = once(part);
  for (let cut = 1; cut < 4096; cut++) {
    // First read up to the cut; the second goes on from the offset it left.
    const first = decodeLogBytes(part.subarray(0, cut));
    const second = decodeLogBytes(part.subarray(first.consumed));
    expect(first.consumed).toBeGreaterThanOrEqual(cut - 3);
    expect(first.consumed + second.consumed).toBe(part.length);
    if (first.text + second.text !== whole) throw new Error(`cut at ${cut} changed the text`);
  }
});

test("a log read from an offset counted in bytes does not begin with the end of a skipped character", () => {
  const text = "─".repeat(100);
  const bytes = encoder.encode(text);
  for (const offset of [1, 2, 3, 4, 5]) {
    const read = decodeLogBytes(bytes.subarray(offset), { fromArbitraryOffset: true });
    expect(read.text.includes("\uFFFD")).toBe(false);
    expect(read.consumed).toBe(bytes.length - offset);
  }
});

test("a reader starting at the end of a log starts before a character written only in part", async () => {
  const dir = await mkdtemp(join(tmpdir(), "dtu8l-"));
  runRoots.push(dir);
  const path = join(dir, "pipe.log");
  const done = encoder.encode("abc 🙂");
  for (let cut = 0; cut <= done.length; cut++) {
    await Bun.write(path, done.subarray(0, cut));
    const offset = await logTextEndOffset(path, cut);
    // The writer goes on; the first read from the offset sees whole text.
    await Bun.write(path, encoder.encode("abc 🙂 z"));
    const all = await Bun.file(path).bytes();
    // Starting at the size, as before, begins inside the emoji (cuts 5 to 7).
    const fromSize = decodeLogBytes(all.subarray(cut)).text.includes("\uFFFD");
    expect({ cut, fromSize }).toEqual({ cut, fromSize: cut >= 5 && cut <= 7 });
    const read = decodeLogBytes(all.subarray(offset));
    expect({ cut, text: read.text.includes("\uFFFD") }).toEqual({ cut, text: false });
    expect(once(done.subarray(0, offset)) + read.text).toBe("abc 🙂 z");
  }
});

// Review of the night's work, finding 8: U+FEFF (bytes EF BB BF) is a
// character a program may print. The default decoder drops it at the start
// of a decode, so a log read or a stream read that began right at it lost
// it, while one read across it kept it.
test("U+FEFF in output survives wherever a read begins", () => {
  const bytes = Uint8Array.of(0x41, 0xef, 0xbb, 0xbf, 0x42);
  const whole = "A\uFEFFB";
  // A log read by offset: one read, and the same bytes in two reads.
  expect(decodeLogBytes(bytes).text).toBe(whole);
  const first = decodeLogBytes(bytes.subarray(0, 1));
  const second = decodeLogBytes(bytes.subarray(first.consumed));
  expect(first.text + second.text).toBe(whole);
  // A live stream: the same bytes in two reads, and a stream that begins
  // with the character.
  const stream = createTerminalOutputDecoder();
  expect(stream.decode(bytes.subarray(0, 1)) + stream.decode(bytes.subarray(1)) + stream.flush()).toBe(whole);
  const fresh = createTerminalOutputDecoder();
  expect(fresh.decode(bytes.subarray(1)) + fresh.flush()).toBe("\uFEFFB");
});

// Review of the night's work, finding 3: the reader that starts at the end of
// a log knows the log's size from stat() and then reads its last bytes to
// find a character boundary. When only that small read fails, the start is
// the size, as it was before the read existed; the caller's own fallback
// (offset 0) would read the whole log again on the next read that works.
test.skipIf(process.getuid?.() === 0)(
  "a reader starting at the end of a log starts at its size when the last bytes cannot be read",
  async () => {
    const dir = await mkdtemp(join(tmpdir(), "dtu8u-"));
    runRoots.push(dir);
    const path = join(dir, "pipe.log");
    await Bun.write(path, encoder.encode("old output ".repeat(100)));
    const size = Bun.file(path).size;
    // stat() still works on a file nobody may read; the read does not.
    await chmod(path, 0o000);
    try {
      expect(await logTextEndOffset(path, size)).toBe(size);
    } finally {
      await chmod(path, 0o600);
    }
  },
);
