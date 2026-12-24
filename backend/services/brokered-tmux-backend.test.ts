import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import {
  chmodSync,
  closeSync,
  fstatSync,
  mkdtempSync,
  openSync,
  readSync,
  rmSync,
  writeFileSync,
  writeSync,
} from "node:fs";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

// Capture every broker-client call so we can assert command assembly without
// spawning the real root broker. mock.module must be set BEFORE importing the
// backend (which binds the functions at import time).
type Call = { fn: string; opts: any };
const calls: Call[] = [];
let execResult = { code: 0, stdout: "", stderr: "" };

// mock.module is process-global and leaks into sibling test files that share
// this process (e.g. terminal-backend-exec.test.ts imports the pure
// resolveBrokerPath/buildBrokerArgv), so SPREAD the real module and override
// only the three side-effecting spawn functions.
const realBrokerClient = await import("./broker-client");
mock.module("./broker-client", () => ({
  ...realBrokerClient,
  brokerExec: async (opts: any) => {
    calls.push({ fn: "brokerExec", opts });
    return execResult;
  },
  brokerSpawn: (opts: any) => {
    calls.push({ fn: "brokerSpawn", opts });
    return { pid: 4242, exited: Promise.resolve(0), kill() {} } as any;
  },
  brokerKill: async (target: any) => {
    calls.push({ fn: "brokerKill", opts: target });
    return 0;
  },
}));

const {
  BrokeredTmuxBackend,
  BrokeredTmuxBackendCache,
  BROKERED_PIPE_KEEP_BYTES,
  BROKERED_PIPE_READS_PER_DRAIN,
} = await import("./brokered-tmux-backend");
const { drainPipeLog } = await import("./pipe-log-drain");
const { RawTerminalBackend } = await import("./raw-terminal-backend");

const EXEC = { uid: 2000, gid: 2000, osUsername: "alice" };

beforeEach(() => {
  calls.length = 0;
  execResult = { code: 0, stdout: "", stderr: "" };
});

function backend(captureRoot = "/var/lib/deckterm/capture") {
  return new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot,
    exec: EXEC,
  });
}

test("createSession assembles new-session with broker identity + session name", async () => {
  const b = backend();
  const session = await b.createSession(
    "abc12345-0000-0000-0000-000000000000",
    "/home/alice",
    80,
    24,
    "user_a",
    "a@example.com",
  );
  // sessionName doubles as broker --session id and -t target.
  expect(session.sessionName).toBe(
    "deckterm_decktermdev_abc12345-0000-0000-0000-000000000000",
  );
  const newSession = calls.find(
    (c) => c.fn === "brokerExec" && c.opts.profileArgs?.[0] === "new-session",
  );
  expect(newSession).toBeTruthy();
  expect(newSession!.opts.profile).toBe("tmux");
  expect(newSession!.opts.username).toBe("alice");
  expect(newSession!.opts.uid).toBe(2000);
  expect(newSession!.opts.profileArgs).toEqual([
    "new-session",
    "-d",
    "-s",
    session.sessionName,
    "-x",
    "80",
    "-y",
    "24",
    "-c",
    "/home/alice",
  ]);
  // pipe.log path is under the capture dir keyed by the session name.
  expect(session.pipePath).toBe(
    `/var/lib/deckterm/capture/${session.sessionName}/pipe.log`,
  );
  // Capture wiring passes ONLY the fixed -o + validated -t (broker owns cmd).
  const pipePane = calls.find(
    (c) => c.fn === "brokerExec" && c.opts.profileArgs?.[0] === "pipe-pane",
  );
  expect(pipePane!.opts.profileArgs).toEqual([
    "pipe-pane",
    "-o",
    "-t",
    session.sessionName,
  ]);
});

test("attach spawns a PTY attach-session through the broker", async () => {
  const b = backend();
  const term = {} as Bun.Terminal;
  await b.attach("deckterm_decktermdev_s1", {
    cwd: "/home/alice",
    cols: 100,
    rows: 40,
    terminal: term,
    waitForClient: true,
  });
  const spawn = calls.find((c) => c.fn === "brokerSpawn");
  expect(spawn).toBeTruthy();
  expect(spawn!.opts.profile).toBe("tmux");
  expect(spawn!.opts.profileArgs).toEqual([
    "attach-session",
    "-t",
    "deckterm_decktermdev_s1",
  ]);
  expect(spawn!.opts.terminal).toBe(term);
});

test("kill uses kill-session; killServer stops the per-uid server scope", async () => {
  const b = backend();
  await b.kill("deckterm_decktermdev_s1");
  const killSession = calls.find(
    (c) => c.fn === "brokerExec" && c.opts.profileArgs?.[0] === "kill-session",
  );
  expect(killSession!.opts.profileArgs).toEqual([
    "kill-session",
    "-t",
    "deckterm_decktermdev_s1",
  ]);

  calls.length = 0;
  await b.killServer();
  expect(calls).toEqual([{ fn: "brokerKill", opts: { tmuxServerUid: 2000 } }]);
});

test("sessionExists maps has-session exit code", async () => {
  const b = backend();
  execResult = { code: 0, stdout: "", stderr: "" };
  expect(await b.sessionExists("deckterm_decktermdev_s1")).toBe(true);
  execResult = { code: 1, stdout: "", stderr: "" };
  expect(await b.sessionExists("deckterm_decktermdev_s1")).toBe(false);
});

test("scrollHistory enters tmux copy mode and bounds the line count", async () => {
  const b = backend();
  expect(
    await b.scrollHistory("deckterm_decktermdev_s1", "up", 500),
  ).toBe(true);
  expect(
    calls
      .filter((c) => c.fn === "brokerExec")
      .map((c) => c.opts.profileArgs),
  ).toEqual([
    [
      "display-message",
      "-t",
      "deckterm_decktermdev_s1",
      "-p",
      "#{alternate_on}",
    ],
    ["copy-mode", "-e", "-t", "deckterm_decktermdev_s1"],
    [
      "send-keys",
      "-X",
      "-N",
      "100",
      "-t",
      "deckterm_decktermdev_s1",
      "scroll-up",
    ],
  ]);

  calls.length = 0;
  expect(
    await b.scrollHistory("deckterm_decktermdev_s1", "down", 12),
  ).toBe(true);
  expect(calls[1]?.opts.profileArgs).toEqual([
    "send-keys",
    "-X",
    "-N",
    "12",
    "-t",
    "deckterm_decktermdev_s1",
    "scroll-down",
  ]);
});

test("scrollHistory refuses copy-mode on the alternate screen", async () => {
  const b = backend();
  execResult = { code: 0, stdout: "1\n", stderr: "" };
  expect(await b.scrollHistory("deckterm_decktermdev_s1", "up", 5)).toBe(
    false,
  );
  expect(
    calls.filter((c) => c.opts.profileArgs?.[0] === "copy-mode"),
  ).toHaveLength(0);

  // An unreadable state keeps today's behaviour (scroll) rather than refusing.
  calls.length = 0;
  execResult = { code: 71, stdout: "", stderr: "not permitted" };
  await b.scrollHistory("deckterm_decktermdev_s1", "up", 5);
  expect(
    calls.filter((c) => c.opts.profileArgs?.[0] === "copy-mode"),
  ).toHaveLength(1);
});

test("brokered backend opts out of scroll control and never asks the broker for it", async () => {
  const b = backend();
  // The broker refuses display-message formats, goto-line and copy-mode -q:
  // the server must route touch drags to scrollHistory and skip the rest.
  expect(b.supportsScrollControl).toBe(false);
  expect(await b.readScrollState()).toBeNull();
  expect(await b.scrollToPosition()).toBe(false);
  expect(await b.exitScroll()).toBe(false);
  expect(await b.cancelScroll()).toBe(false);
  expect(calls).toHaveLength(0);
});

test("cache returns one backend instance per uid", () => {
  const cache = new BrokeredTmuxBackendCache({
    namespace: "deckterm-dev",
    captureRoot: "/var/lib/deckterm/capture",
  });
  const a1 = cache.get({ uid: 2000, gid: 2000, osUsername: "alice" });
  const a2 = cache.get({ uid: 2000, gid: 2000, osUsername: "alice" });
  const bob = cache.get({ uid: 2001, gid: 2001, osUsername: "bob" });
  expect(a1).toBe(a2);
  expect(a1).not.toBe(bob);
  expect(cache.peek(2000)).toBe(a1);
  expect(cache.peek(9999)).toBeUndefined();
});

// --- fd-safe readPipeDelta (real files; the security-load-bearing bit) -------

let dir: string;
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "brokered-spool-"));
});
afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

test("readPipeDelta reads a delta from a regular owner-owned spool", async () => {
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: dir,
    // The test process owns the temp file; point the backend uid at ourselves
    // so the owner assertion passes.
    exec: { uid: process.getuid!(), gid: process.getgid!(), osUsername: "me" },
  });
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, "hello");
  let delta = await b.readPipeDelta(spool, 0);
  expect(delta.chunk).toBe("hello");
  expect(delta.offset).toBe(5);

  writeFileSync(spool, "hello world");
  delta = await b.readPipeDelta(spool, delta.offset);
  expect(delta.chunk).toBe(" world");
  expect(delta.offset).toBe(11);
});

test("readPipeDelta ignores a spool owned by another uid (swap defense)", async () => {
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: dir,
    // Expected owner uid deliberately different from the file's real owner.
    exec: { uid: (process.getuid!() ?? 0) + 12345, gid: 0, osUsername: "x" },
  });
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, "attacker-controlled");
  chmodSync(spool, 0o644);
  const delta = await b.readPipeDelta(spool, 0);
  // Owner mismatch ⇒ treated as corrupt, no bytes replayed.
  expect(delta.chunk).toBe("");
  expect(delta.offset).toBe(0);
});

// Limits S11b: under isolation deckterm-capture frees all but the newest
// BROKERED_PIPE_KEEP_BYTES of a big log with a punched hole (reads as zeros).
// A reader further behind than that cannot tell output from a hole, so it
// resumes at the newest MAX_PIPE_DELTA_BYTES (1 MiB) instead of reading zeros
// a megabyte at a time.
function sparseSpool(path: string, holeBytes: number, tail: Buffer) {
  const fd = openSync(path, "w");
  try {
    writeSync(fd, tail, 0, tail.length, holeBytes);
  } finally {
    closeSync(fd);
  }
}

function selfBackend(captureRoot: string) {
  return new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot,
    exec: { uid: process.getuid!(), gid: process.getgid!(), osUsername: "me" },
  });
}

test("readPipeDelta skips a reader far behind past the hole to the newest MiB", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  // 12 MiB hole, then 8 MiB of output ending in a marker.
  const tail = Buffer.alloc(8 * MiB, "y");
  tail.write("FLOOD-END\n", tail.length - 10, "latin1");
  sparseSpool(spool, 12 * MiB, tail);
  const b = selfBackend(dir);
  for (const from of [0, 4096, 11 * MiB]) {
    const delta = await b.readPipeDelta(spool, from);
    expect(delta.offset).toBe(20 * MiB);
    expect(delta.chunk.length).toBe(MiB);
    expect(delta.chunk.includes("\0")).toBe(false);
    expect(delta.chunk.endsWith("FLOOD-END\n")).toBe(true);
  }
  expect(BROKERED_PIPE_KEEP_BYTES).toBe(8 * MiB);
});

test("readPipeDelta reads every byte of a reader within the newest kept part", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  const body = Buffer.alloc(9 * MiB);
  for (let i = 0; i < body.length; i++) body[i] = 97 + (i % 26);
  writeFileSync(spool, body);
  const b = selfBackend(dir);
  // Exactly the kept part behind: read from where it was, not skipped.
  let offset = 1 * MiB;
  let text = "";
  while (offset < body.length) {
    const delta = await b.readPipeDelta(spool, offset);
    text += delta.chunk;
    offset = delta.offset;
  }
  expect(text).toBe(body.subarray(1 * MiB).toString("latin1"));
});

// Fix round 1 (outside review): the writer is another process, so it can add
// output and free the log's head between the reader's fstat and its read.
// The reader stands exactly 8 MiB behind a 16 MiB log (no skip); before its
// read the "capture program" adds 1 MiB and frees [0, 9 MiB) (zeros).
function racingBackend(captureRoot: string, spool: string, races: number, grow = 1024 * 1024) {
  const MiB = 1024 * 1024;
  let left = races;
  const realFs = { openSync, fstatSync, readSync, closeSync };
  return new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot,
    exec: { uid: process.getuid!(), gid: process.getgid!(), osUsername: "me" },
    pipeFs: {
      ...realFs,
      readSync: ((fd: number, buf: Buffer, off: number, len: number, pos: number) => {
        if (left > 0) {
          left--;
          const size = fstatSync(fd).size;
          const w = openSync(spool, "r+");
          try {
            writeSync(w, Buffer.alloc(grow, "b"), 0, grow, size);
            const freeTo = size + grow - 8 * MiB;
            writeSync(w, Buffer.alloc(freeTo), 0, freeTo, 0);
          } finally {
            closeSync(w);
          }
        }
        return readSync(fd, buf, off, len, pos);
      }) as typeof readSync,
    },
  });
}

test("readPipeDelta never returns bytes freed between its fstat and its read", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, Buffer.alloc(16 * MiB, "a"));
  const b = racingBackend(dir, spool, 1);
  const delta = await b.readPipeDelta(spool, 8 * MiB);
  expect(delta.chunk.includes("\0")).toBe(false);
  // Moved to the newest MiB of the size seen after the read, and said so.
  expect(delta.chunk).toBe("b".repeat(MiB));
  expect(delta.offset).toBe(17 * MiB);
  expect(delta.skipped).toBe(true);
});

test("readPipeDelta gives up after two discarded reads: empty chunk at the newest MiB", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, Buffer.alloc(16 * MiB, "a"));
  // The writer races every read, adding 9 MiB each time: every read starts
  // further back than the newest 8 MiB of the size after it.
  const b = racingBackend(dir, spool, 1000, 9 * MiB);
  const delta = await b.readPipeDelta(spool, 8 * MiB);
  expect(delta.chunk).toBe("");
  // Two reads, 9 MiB more after each: 34 MiB, minus the newest MiB.
  expect(delta.offset).toBe(33 * MiB);
  expect(delta.skipped).toBe(true);
});

test("readPipeDelta says it skipped only when it did", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, Buffer.alloc(12 * MiB, "a"));
  const b = selfBackend(dir);
  expect((await b.readPipeDelta(spool, 0)).skipped).toBe(true);
  expect((await b.readPipeDelta(spool, 4 * MiB)).skipped).toBeUndefined();
});

// A read can end inside a character: the capture program appends output in
// the pieces it got, a read takes at most 1 MiB, and a reader far behind
// resumes at an offset counted in bytes. Each cut falls on a character
// boundary, so no replacement character (U+FFFD) is made from half of one.
test("readPipeDelta reads a character the spool holds only part of whole on the next read", async () => {
  const b = selfBackend(dir);
  const spool = join(dir, "pipe.log");
  const text = "Příliš ─ ✳ 🙂 𝄞 end";
  const bytes = Buffer.from(text);
  for (let cut = 0; cut <= bytes.length; cut++) {
    writeFileSync(spool, bytes.subarray(0, cut));
    const first = await b.readPipeDelta(spool, 0);
    writeFileSync(spool, bytes);
    const second = await b.readPipeDelta(spool, first.offset);
    expect({ cut, text: first.chunk + second.chunk }).toEqual({ cut, text });
    expect(second.offset).toBe(bytes.length);
  }
});

test("readPipeDelta ends a 1 MiB read on a character boundary", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  // The 1 MiB cut falls inside the first "─" (three bytes).
  const text = "a".repeat(MiB - 1) + "─".repeat(1000);
  writeFileSync(spool, text);
  const b = selfBackend(dir);
  let offset = 0;
  let read = "";
  while (offset < Buffer.byteLength(text)) {
    const delta = await b.readPipeDelta(spool, offset);
    read += delta.chunk;
    offset = delta.offset;
  }
  expect(read.includes("\uFFFD")).toBe(false);
  expect(read === text).toBe(true);
});

test("readPipeDelta resumes a reader far behind at a character boundary", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  // 12 MiB of "─" (three bytes each): the newest MiB starts inside one.
  const count = 4 * MiB;
  writeFileSync(spool, "─".repeat(count));
  expect((3 * count - MiB) % 3).not.toBe(0);
  const b = selfBackend(dir);
  const delta = await b.readPipeDelta(spool, 0);
  expect(delta.skipped).toBe(true);
  expect(delta.offset).toBe(3 * count);
  expect(delta.chunk.includes("\uFFFD")).toBe(false);
  expect(delta.chunk === "─".repeat(delta.chunk.length)).toBe(true);
  expect(delta.chunk.length).toBe(Math.floor(MiB / 3));
});

// Second slice of the shared reader's cap (docs/plans/2026-12-16-shared-reader-cap.md):
// a read takes at most 1 MiB and says `more` when the spool holds more, so
// the server's drainTmuxPipe reads on at once instead of 1 MiB per pump.
async function drainBrokered(
  b: InstanceType<typeof BrokeredTmuxBackend>,
  spool: string,
  reader: { offset: number },
) {
  const pieces: { chunk: string; more: boolean; skipped: boolean }[] = [];
  let reads = 0;
  await drainPipeLog({
    maxReads: BROKERED_PIPE_READS_PER_DRAIN,
    readDelta: () => {
      reads++;
      return b.readPipeDelta(spool, reader.offset);
    },
    isCurrent: () => true,
    advance: (delta) => {
      pieces.push({ chunk: delta.chunk, more: delta.more === true, skipped: delta.skipped === true });
      reader.offset = delta.offset;
    },
    process: () => {},
  });
  return { pieces, reads, text: pieces.map((piece) => piece.chunk).join("") };
}

test("readPipeDelta says more while the spool holds more, so one drain reads a flood whole", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  const lines: string[] = [];
  for (let i = 0, total = 0; total < 3.5 * MiB; i++) {
    const line = `${String(i).padStart(7, "0")} Příliš žluťoučký kůň ─┼─ 🙂𝄞\n`;
    lines.push(line);
    total += Buffer.byteLength(line);
  }
  const flood = lines.join("") + "LAST-MARKER";
  writeFileSync(spool, flood);
  const reader = { offset: 0 };
  const { pieces, reads, text } = await drainBrokered(selfBackend(dir), spool, reader);
  expect(text.length).toBe(flood.length);
  expect(text === flood).toBe(true);
  expect(reads).toBe(4);
  expect(pieces.map((piece) => piece.more)).toEqual([true, true, true, false]);
  expect(pieces.some((piece) => piece.skipped)).toBe(false);
  expect(reader.offset).toBe(Buffer.byteLength(flood));
});

test("a 7 MiB burst's last marker arrives in the first drain, not 1 MiB per pump", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, "prompt$ ");
  const b = selfBackend(dir);
  const reader = { offset: (await b.readPipeDelta(spool, 0)).offset };
  const burst = "y".repeat(7 * MiB - 100) + "\x1b]777;notify;done;LAST-MARKER\x07";
  writeFileSync(spool, "prompt$ " + burst);
  const { text, reads } = await drainBrokered(b, spool, reader);
  expect(text === burst).toBe(true);
  expect(reads).toBe(7);
  // The same number of reads per call as the shared reader at its default:
  // the keep distance (8 MiB) over the cap (1 MiB), plus one.
  expect(BROKERED_PIPE_READS_PER_DRAIN).toBe(9);
});

test("readPipeDelta never says more for a reader at the end or one it moved to the end", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, "pipe.log");
  writeFileSync(spool, Buffer.alloc(12 * MiB, "a"));
  const b = selfBackend(dir);
  // Skipped to the newest MiB: read to the end, nothing more.
  const far = await b.readPipeDelta(spool, 0);
  expect(far.skipped).toBe(true);
  expect(far.more).toBeUndefined();
  expect((await b.readPipeDelta(spool, 12 * MiB - 100)).more).toBeUndefined();
  // Exactly one cap left: one read, nothing more.
  expect((await b.readPipeDelta(spool, 11 * MiB)).more).toBeUndefined();
  expect((await b.readPipeDelta(spool, 11 * MiB - 1)).more).toBe(true);
});

test("readPipeDelta reads a spool shorter than its offset from the start and says skipped, also when empty", async () => {
  const spool = join(dir, "pipe.log");
  const b = selfBackend(dir);
  // Another spool on the same path (or this one emptied): empty first.
  writeFileSync(spool, "");
  expect(await b.readPipeDelta(spool, 5000)).toEqual({ chunk: "", offset: 0, skipped: true });
  const fresh = "new spool ─ 🙂 \x1b]777;notify;done;fresh\x07\n";
  writeFileSync(spool, fresh);
  const first = await b.readPipeDelta(spool, 5000);
  expect(first.chunk).toBe(fresh);
  expect(first.offset).toBe(Buffer.byteLength(fresh));
  expect(first.skipped).toBe(true);
  // A continuation of the same spool is no skip.
  writeFileSync(spool, fresh + "more");
  const next = await b.readPipeDelta(spool, first.offset);
  expect(next).toEqual({ chunk: "more", offset: Buffer.byteLength(fresh) + 4 });
});

test("readPipeDelta returns empty for a missing spool", async () => {
  const b = backend(dir);
  const delta = await b.readPipeDelta(join(dir, "nope", "pipe.log"), 0);
  expect(delta.chunk).toBe("");
});

// --- raw backend brokered path ----------------------------------------------

test("raw backend attach with exec spawns the pty profile through the broker", async () => {
  const raw = new RawTerminalBackend({
    shellCommandResolver: async () => ["/bin/bash", "-l"],
  });
  await raw.attach("abc12345-raw", {
    cwd: "/home/alice",
    cols: 80,
    rows: 24,
    terminal: {} as Bun.Terminal,
    exec: { uid: 2000, gid: 2000, osUsername: "alice" },
  });
  const spawn = calls.find((c) => c.fn === "brokerSpawn");
  expect(spawn).toBeTruthy();
  expect(spawn!.opts.profile).toBe("pty");
  expect(spawn!.opts.session).toBe("abc12345-raw");
  expect(spawn!.opts.username).toBe("alice");
  expect(spawn!.opts.uid).toBe(2000);
  expect(spawn!.opts.cwd).toBe("/home/alice");
});

test("raw backend kill routes a brokered session through brokerKill", async () => {
  const raw = new RawTerminalBackend({
    shellCommandResolver: async () => ["/bin/bash", "-l"],
  });
  await raw.attach("abc12345-raw", {
    cwd: "/home/alice",
    cols: 80,
    rows: 24,
    terminal: {} as Bun.Terminal,
    exec: { uid: 2000, gid: 2000, osUsername: "alice" },
  });
  calls.length = 0;
  await raw.kill("abc12345-raw");
  expect(calls.find((c) => c.fn === "brokerKill")?.opts).toEqual({
    session: "abc12345-raw",
  });
});

test("raw backend attach without exec never touches the broker (legacy)", async () => {
  const raw = new RawTerminalBackend({
    shellCommandResolver: async () => ["/bin/true"],
  });
  await raw.attach("legacy-1", {
    cwd: process.cwd(),
    cols: 80,
    rows: 24,
    terminal: undefined,
  });
  expect(calls.filter((c) => c.fn === "brokerSpawn")).toHaveLength(0);
});


// --- broker protocol 3 (isolation plan slice I4) ----------------------------

type Facts = {
  scopeActive: boolean;
  serverProven: boolean | null;
  listenerPid: number | null;
  processUidMatches: boolean | null;
  processInScope: boolean | null;
  recordPresent: boolean | null;
  recordBootMatches: boolean | null;
  processIsRecorded: boolean | null;
};
// verify-server: the socket's listener (pid 4242 from the kernel) is the
// server the broker started and recorded.
const PROVEN: Facts = {
  scopeActive: true,
  serverProven: true,
  listenerPid: 4242,
  processUidMatches: true,
  processInScope: true,
  recordPresent: true,
  recordBootMatches: true,
  processIsRecorded: true,
};
const S1 = "deckterm_decktermdev_s1";

function backendWith(
  protocol: number | null,
  verify: (uid: number) => Promise<Facts | null> = async () => PROVEN,
) {
  const verifyCalls: unknown[][] = [];
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: "/var/lib/deckterm/capture",
    exec: EXEC,
    brokerProtocol: () => protocol,
    verifyServer: async (...args: [number]) => {
      verifyCalls.push(args);
      return verify(args[0]);
    },
  });
  return { b, verifyCalls };
}

const execArgs = () =>
  calls.filter((c) => c.fn === "brokerExec").map((c) => c.opts.profileArgs);

test("liveness with a broker before protocol 3, or no handshake, asks nothing and is unknown", async () => {
  for (const protocol of [null, 1, 2]) {
    calls.length = 0;
    const { b, verifyCalls } = backendWith(protocol);
    expect(await b.sessionLiveness(S1)).toBe("unknown");
    expect(calls).toHaveLength(0);
    expect(verifyCalls).toHaveLength(0);
  }
});

test("liveness asks for the proof first (uid only, never a pid), then lists the proven server", async () => {
  const { b, verifyCalls } = backendWith(3);
  execResult = { code: 0, stdout: `4242\t${S1}\n4242\tdeckterm_decktermdev_s2\n`, stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("alive");
  expect(verifyCalls).toEqual([[2000]]);
  expect(execArgs()).toEqual([["list-sessions", "-F", "#{pid}\t#{session_name}"]]);
  expect(calls[0]!.opts.username).toBe("alice");
  // A prefix of the name is not the session.
  calls.length = 0;
  execResult = { code: 0, stdout: `4242\t${S1}x\n`, stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("missing");
});

test("liveness is missing when the proven server lacks the session", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "4242\tdeckterm_decktermdev_s2\n", stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("missing");
});

test("liveness is missing when the per-user server scope is inactive, without listing", async () => {
  const inactive: Facts = {
    ...PROVEN,
    scopeActive: false,
    serverProven: false,
    listenerPid: null,
  };
  const { b } = backendWith(3, async () => inactive);
  execResult = { code: 0, stdout: `4242\t${S1}\n`, stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("missing");
  expect(calls).toHaveLength(0);
});

test("liveness trusts the list only after a true proof: false or cannot-tell is unknown and nothing is listed", async () => {
  execResult = { code: 0, stdout: `4242\t${S1}\n`, stderr: "" };
  const notProven: Facts[] = [
    { ...PROVEN, serverProven: false, processIsRecorded: false },
    { ...PROVEN, serverProven: false, recordPresent: false, recordBootMatches: null, processIsRecorded: null },
    { ...PROVEN, serverProven: false, recordBootMatches: false },
    { ...PROVEN, serverProven: false, processInScope: false },
    { ...PROVEN, serverProven: false, processUidMatches: false },
    { ...PROVEN, serverProven: null, processInScope: null },
    { ...PROVEN, serverProven: null, listenerPid: null, processUidMatches: null, processInScope: null },
  ];
  for (const facts of notProven) {
    calls.length = 0;
    expect(await backendWith(3, async () => facts).b.sessionLiveness(S1)).toBe("unknown");
    expect(calls).toHaveLength(0);
  }
  // Even a list without the session proves nothing then.
  execResult = { code: 0, stdout: "4242\tdeckterm_decktermdev_s2\n", stderr: "" };
  expect(
    await backendWith(3, async () => notProven[0]!).b.sessionLiveness(S1),
  ).toBe("unknown");
});

test("liveness is unknown when the list does not come from the proven pid", async () => {
  execResult = { code: 0, stdout: `4243\t${S1}\n`, stderr: "" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
  execResult = { code: 0, stdout: "4243\tdeckterm_decktermdev_s2\n", stderr: "" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
});

test("liveness is unknown on exit 71 or a timeout", async () => {
  // The list is refused (exit 71) or killed by the timeout after a proof.
  execResult = { code: 71, stdout: "", stderr: "deckterm-broker: tmux_server_foreign" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
  execResult = { code: 143, stdout: "", stderr: "" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
  // verify-server refused (exit 71) or timed out: the client gives null.
  execResult = { code: 0, stdout: `4242\t${S1}\n`, stderr: "" };
  expect(await backendWith(3, async () => null).b.sessionLiveness(S1)).toBe("unknown");
  const slow = backendWith(3, () => new Promise((resolve) => setTimeout(() => resolve(null), 20)));
  expect(await slow.b.sessionLiveness(S1)).toBe("unknown");
  const thrown = backendWith(3, async () => {
    throw new Error("spawn failed");
  });
  expect(await thrown.b.sessionLiveness(S1)).toBe("unknown");
  // A list the backend cannot read.
  execResult = { code: 0, stdout: "not a list\n", stderr: "" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
  execResult = { code: 0, stdout: `4242\t${S1}\n4243\tdeckterm_decktermdev_s2\n`, stderr: "" };
  expect(await backendWith(3).b.sessionLiveness(S1)).toBe("unknown");
});

test("the pipe is not re-armed when #{pane_pipe} is 1", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "1\n", stderr: "" };
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  expect(execArgs()).toContainEqual(["display-message", "-t", S1, "-p", "#{pane_pipe}"]);
  expect(execArgs().filter((a) => a[0] === "pipe-pane")).toHaveLength(0);

  calls.length = 0;
  const session = await b.createSession(
    "abc12345-0000-0000-0000-000000000000",
    "/home/alice",
    80,
    24,
    "user_a",
    "a@example.com",
  );
  expect(execArgs()).toContainEqual([
    "display-message",
    "-t",
    session.sessionName,
    "-p",
    "#{pane_pipe}",
  ]);
  expect(execArgs().filter((a) => a[0] === "pipe-pane")).toHaveLength(0);
});

test("the pipe is armed once when #{pane_pipe} is 0, and not at all when it cannot be read", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "0\n", stderr: "" };
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  const args = execArgs();
  const asked = args.findIndex((a) => a[0] === "display-message");
  const armed = args.findIndex((a) => a[0] === "pipe-pane");
  expect(asked).toBeGreaterThanOrEqual(0);
  expect(armed).toBeGreaterThan(asked);
  expect(args.filter((a) => a[0] === "pipe-pane")).toEqual([["pipe-pane", "-o", "-t", S1]]);

  calls.length = 0;
  execResult = { code: 71, stdout: "", stderr: "not permitted" };
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  expect(execArgs().filter((a) => a[0] === "pipe-pane")).toHaveLength(0);
});

test("the pipe is neither asked about nor armed without a true proof of the server", async () => {
  execResult = { code: 0, stdout: "0\n", stderr: "" };
  for (const verify of [
    async () => ({ ...PROVEN, serverProven: false, processIsRecorded: false }),
    async () => ({ ...PROVEN, serverProven: null, processInScope: null }),
    async () => null,
  ] as ((uid: number) => Promise<Facts | null>)[]) {
    calls.length = 0;
    const { b, verifyCalls } = backendWith(3, verify);
    await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
    expect(verifyCalls).toEqual([[2000]]);
    expect(execArgs().filter((a) => a[0] === "display-message")).toHaveLength(0);
    expect(execArgs().filter((a) => a[0] === "pipe-pane")).toHaveLength(0);
  }
});

test("with a broker before protocol 3, or no handshake, create sends today's requests without the refused history-limit call", async () => {
  for (const protocol of [null, 2]) {
    calls.length = 0;
    const { b } = backendWith(protocol);
    const session = await b.createSession(
      "abc12345-0000-0000-0000-000000000000",
      "/home/alice",
      80,
      24,
      "user_a",
      "a@example.com",
    );
    const name = session.sessionName;
    expect(execArgs()).toEqual([
      ["new-session", "-d", "-s", name, "-x", "80", "-y", "24", "-c", "/home/alice"],
      ["set-option", "-t", name, "status", "off"],
      ["resize-window", "-t", name, "-x", "80", "-y", "24"],
      ["pipe-pane", "-o", "-t", name],
    ]);
  }
});

function scriptedControl(
  b: InstanceType<typeof BrokeredTmuxBackend>,
  answer: (args: string[]) => { code: number; stdout: string; stderr: string },
) {
  const seen: string[][] = [];
  (b as any).control = async (_session: string, args: string[]) => {
    seen.push(args);
    return answer(args);
  };
  return seen;
}

const INFO_FORMAT = "#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_path}";

test("getSessionInfo reads numbers first, the path last and whole, the command on its own", async () => {
  const { b } = backendWith(3);
  let info = "100\t40\t777\t/home/alice/my\tdir\n";
  let command = "vim\n";
  const seen = scriptedControl(b, (args) => ({
    code: 0,
    stdout: args[4] === INFO_FORMAT ? info : command,
    stderr: "",
  }));
  // A tab (and a newline) inside the folder name cannot shift the fields.
  expect(await b.getSessionInfo(S1)).toEqual({
    cwd: "/home/alice/my\tdir",
    cols: 100,
    rows: 40,
    panePid: 777,
    paneCurrentCommand: "vim",
  });
  expect(seen).toEqual([
    ["display-message", "-t", S1, "-p", INFO_FORMAT],
    ["display-message", "-t", S1, "-p", "#{pane_current_command}"],
  ]);
  info = "100\t40\t777\t/home/alice/a\nb\n";
  command = "my\tcmd\n";
  expect(await b.getSessionInfo(S1)).toMatchObject({
    cwd: "/home/alice/a\nb",
    paneCurrentCommand: "my\tcmd",
  });
  // The wrong number of fields, or a number that is not digits: unknown.
  const unknown = { cwd: "", cols: 120, rows: 30, panePid: 0, paneCurrentCommand: "" };
  for (const bad of [
    "100\t40\n",
    "100\t40\t777\n",
    "/home/alice\t100\t40\t777\tvim\n",
    "100\tx\t777\t/home/alice\n",
    "-1\t40\t777\t/home/alice\n",
    "100\t40\t777\t/home/alice",
    "",
  ]) {
    info = bad;
    seen.length = 0;
    expect(await b.getSessionInfo(S1)).toEqual(unknown);
    expect(seen).toHaveLength(1);
  }
});

test("getSessionInfo never invents a folder", async () => {
  const unknown = { cwd: "", cols: 120, rows: 30, panePid: 0, paneCurrentCommand: "" };
  execResult = { code: 71, stdout: "", stderr: "not permitted" };
  expect(await backendWith(3).b.getSessionInfo(S1)).toEqual(unknown);
  // A broker before protocol 3 is not asked at all.
  calls.length = 0;
  expect(await backendWith(2).b.getSessionInfo(S1)).toEqual(unknown);
  expect(await backendWith(null).b.getSessionInfo(S1)).toEqual(unknown);
  expect(calls).toHaveLength(0);
});

const CLIENTS_FORMAT = "#{client_tty}\t#{client_width}\t#{client_height}\t#{session_name}";

/** A backend whose own tmux server has S1 at `from`; every request and the
 *  attach client's resize are recorded in the order they happen. */
function resizable(
  from: { cols: number; rows: number },
  {
    protocol = 3,
    clients = () => "",
    windowCode = 0,
  }: { protocol?: number; clients?: () => string; windowCode?: number } = {},
) {
  const { b } = backendWith(protocol);
  const steps: string[][] = scriptedControl(b, (args) => {
    if (args[4] === INFO_FORMAT) {
      return { code: 0, stdout: `${from.cols}\t${from.rows}\t777\t/home/alice\n`, stderr: "" };
    }
    if (args[0] === "list-clients") return { code: 0, stdout: clients(), stderr: "" };
    if (args[0] === "resize-window") return { code: windowCode, stdout: "", stderr: "" };
    return { code: 0, stdout: "", stderr: "" };
  });
  return {
    steps,
    resize: (cols: number, rows: number) =>
      b.resizeAttached(S1, cols, rows, () => {
        steps.push(["client", String(cols), String(rows)]);
      }),
  };
}
const askSize = ["display-message", "-t", S1, "-p", INFO_FORMAT];
const askClients = ["list-clients", "-F", CLIENTS_FORMAT, "-t", S1];
const windowTo = (cols: number, rows: number) =>
  ["resize-window", "-t", S1, "-x", String(cols), "-y", String(rows)];

test("resizeAttached grows the window before the attach client, and only where it grows", async () => {
  const grown = resizable({ cols: 80, rows: 24 });
  await grown.resize(120, 40);
  expect(grown.steps).toEqual([
    askSize,
    windowTo(120, 40),
    ["client", "120", "40"],
    askClients,
    windowTo(120, 40),
  ]);
  const mixed = resizable({ cols: 80, rows: 40 });
  await mixed.resize(120, 24);
  expect(mixed.steps).toEqual([
    askSize,
    windowTo(120, 40),
    ["client", "120", "24"],
    askClients,
    windowTo(120, 24),
  ]);
});

test("resizeAttached shrinks the attach client before the window and waits until tmux has taken its size", async () => {
  let asked = 0;
  const shrunk = resizable(
    { cols: 120, rows: 40 },
    { clients: () => `/dev/pts/7\t${++asked === 1 ? "120\t40" : "80\t24"}\t${S1}\n` },
  );
  await shrunk.resize(80, 24);
  expect(shrunk.steps).toEqual([
    askSize,
    ["client", "80", "24"],
    askClients,
    askClients,
    windowTo(80, 24),
  ]);
});

test("resizeAttached does not wait for long for a client that never takes the size", async () => {
  const stuck = resizable(
    { cols: 120, rows: 40 },
    { clients: () => `/dev/pts/7\t120\t40\t${S1}\n` },
  );
  const started = Date.now();
  await stuck.resize(80, 24);
  expect(Date.now() - started).toBeLessThan(2000);
  expect(stuck.steps.at(-1)).toEqual(windowTo(80, 24));
});

test("resizeAttached with a broker before protocol 3 resizes without asking for the window's size", async () => {
  const old = resizable({ cols: 80, rows: 24 }, { protocol: 2 });
  await old.resize(120, 40);
  expect(old.steps).toEqual([["client", "120", "40"], askClients, windowTo(120, 40)]);
});

test("a resize the broker or tmux refuses is an error, for a create or an attach it is not", async () => {
  const refused = resizable({ cols: 80, rows: 24 }, { windowCode: 71 });
  await expect(refused.resize(120, 40)).rejects.toThrow(
    "tmux did not confirm the window's new size (exit code 71)",
  );
  // The attach client still got its size.
  expect(refused.steps).toContainEqual(["client", "120", "40"]);

  execResult = { code: 1, stdout: "", stderr: "can't find window" };
  const { b } = backendWith(3);
  await expect(b.resize(S1, 80, 24)).rejects.toThrow("exit code 1");
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  expect(calls.filter((c) => c.fn === "brokerSpawn")).toHaveLength(1);
});

/** Runs `use` with a backend whose requests reach a real tmux server of the
 *  test's own instead of the root helper. */
async function withRealTmux(
  use: (real: {
    b: InstanceType<typeof BrokeredTmuxBackend>;
    run: (args: string[]) => Promise<string>;
    env: Record<string, string>;
    argv: (args: string[]) => string[];
  }) => Promise<void>,
) {
  const dir = mkdtempSync(join(tmpdir(), "dk-brs-"));
  const env = { PATH: process.env.PATH!, HOME: dir, TERM: "xterm-256color", LANG: "C.UTF-8" };
  const argv = (args: string[]) => ["tmux", "-f", "/dev/null", "-S", join(dir, "t.sock"), ...args];
  const control = async (args: string[]) => {
    const proc = Bun.spawn(argv(args), { env, stdout: "pipe", stderr: "pipe" });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
  };
  const run = async (args: string[]) => (await control(args)).stdout.trim();
  const { b } = backendWith(3);
  (b as any).control = (_session: string, args: string[]) => control(args);
  try {
    await use({ b, run, env, argv });
  } finally {
    const pid = Number(await run(["display-message", "-p", "#{pid}"]));
    if (pid > 0) process.kill(pid, "SIGTERM");
    rmSync(dir, { recursive: true, force: true });
  }
}

test.skipIf(!Bun.which("tmux"))("resizeAttached moves a real tmux window that was resized by command before", async () => {
  await withRealTmux(async ({ b, run, env, argv }) => {
    await run(["new-session", "-d", "-s", S1, "-x", "120", "-y", "30", "/bin/sh"]);
    await run(["set-option", "-t", S1, "status", "off"]);
    await b.resize(S1, 120, 30);
    const terminal = new Bun.Terminal({ cols: 120, rows: 30, data() {} });
    // As the root helper starts it: with the PTY as its controlling terminal,
    // so the kernel tells the client about each new size.
    const client = Bun.spawn(["setsid", "--ctty", "--wait", ...argv(["attach-session", "-t", S1])], {
      env,
      terminal,
    });
    try {
      const sizes = () =>
        run(["list-clients", "-F", "#{window_width}x#{window_height} #{client_width}x#{client_height}"]);
      for (let i = 0; i < 100 && (await sizes()) === ""; i++) await Bun.sleep(50);
      expect(await sizes()).toBe("120x30 120x30");

      // The client alone does not move the window.
      terminal.resize(150, 40);
      for (let i = 0; i < 100 && !(await sizes()).endsWith("150x40"); i++) await Bun.sleep(50);
      expect(await sizes()).toBe("120x30 150x40");

      for (const [cols, rows] of [[150, 40], [70, 20], [90, 15]] as const) {
        await b.resizeAttached(S1, cols, rows, () => terminal.resize(cols, rows));
        expect(await sizes()).toBe(`${cols}x${rows} ${cols}x${rows}`);
      }
    } finally {
      client.kill();
      terminal.close();
    }
  });
}, 20_000);

test.skipIf(!Bun.which("tmux"))("a real window split into two halves keeps them across an attach and resizes", async () => {
  await withRealTmux(async ({ b, run }) => {
    const { sessionName: name } = await b.createSession("split-01", "/", 100, 30, "user_a", "a@example.com");
    await run(["split-window", "-h", "-t", name]);
    const widths = async () =>
      (await run(["list-panes", "-t", name, "-F", "#{pane_width}"])).split("\n").map(Number);
    const expectHalves = async (cols: number) => {
      const [left, right] = await widths();
      // One column is the line between the panes.
      expect(left + right + 1).toBe(cols);
      expect(Math.abs(left - right)).toBeLessThanOrEqual(1);
    };
    await expectHalves(100);
    await b.attach(name, { cwd: "/", cols: 120, rows: 30, terminal: {} as Bun.Terminal });
    await expectHalves(120);
    await b.resizeAttached(name, 150, 40, () => {});
    await expectHalves(150);
    await b.resizeAttached(name, 80, 24, () => {});
    await expectHalves(80);
  });
}, 20_000);

test.skipIf(!Bun.which("tmux"))("a zoomed pane of a real window stays zoomed across resizes", async () => {
  await withRealTmux(async ({ b, run }) => {
    const { sessionName: name } = await b.createSession("zoomed-1", "/", 80, 24, "user_a", "a@example.com");
    await run(["split-window", "-h", "-t", name]);
    const zoomed = () => run(["display-message", "-p", "-t", name, "#{window_zoomed_flag} #{pane_width}x#{pane_height}"]);
    await run(["resize-pane", "-Z", "-t", name]);
    expect(await zoomed()).toBe("1 80x24");
    await b.resizeAttached(name, 130, 35, () => {});
    expect(await zoomed()).toBe("1 130x35");
    await b.resizeAttached(name, 90, 20, () => {});
    expect(await zoomed()).toBe("1 90x20");
  });
}, 20_000);

test.skipIf(!Bun.which("tmux"))("the only pane of a real window has the asked size after a create, an attach and each resize", async () => {
  await withRealTmux(async ({ b, run }) => {
    const { sessionName: name } = await b.createSession("single-1", "/", 100, 30, "user_a", "a@example.com");
    const pane = () => run(["list-panes", "-t", name, "-F", "#{window_width}x#{window_height} #{pane_width}x#{pane_height}"]);
    expect(await pane()).toBe("100x30 100x30");
    await b.attach(name, { cwd: "/", cols: 120, rows: 35, terminal: {} as Bun.Terminal });
    expect(await pane()).toBe("120x35 120x35");
    for (const [cols, rows] of [[150, 40], [70, 20]] as const) {
      await b.resizeAttached(name, cols, rows, () => {});
      expect(await pane()).toBe(`${cols}x${rows} ${cols}x${rows}`);
    }
  });
}, 20_000);

test("the cache hands every backend the protocol the start-up handshake read", async () => {
  let protocol: number | null = 2;
  const cache = new BrokeredTmuxBackendCache({
    namespace: "deckterm-dev",
    captureRoot: "/var/lib/deckterm/capture",
    brokerProtocol: () => protocol,
  });
  const alice = cache.get({ uid: 2000, gid: 2000, osUsername: "alice" });
  execResult = { code: 0, stdout: "80\t24\t1\t/home/alice\n", stderr: "" };
  expect((await alice.getSessionInfo(S1)).cwd).toBe("");
  expect(calls).toHaveLength(0);
  protocol = 3;
  expect((await alice.getSessionInfo(S1)).cwd).toBe("/home/alice");
  expect(calls).toHaveLength(2);
});

// Isolation plan slice I6: tmux's own creation time of a new session, read
// right after new-session with one fixed format, as the mapped account.
test("with a protocol-3 broker, create reads the session's creation time right after new-session", async () => {
  const { SESSION_CREATED_FORMAT } = await import("./brokered-tmux-backend");
  expect(SESSION_CREATED_FORMAT).toBe("#{session_name}\t#{session_created}\t#{pid}");
  const { b } = backendWith(3);
  const id = "abc12345-0000-0000-0000-000000000000";
  const name = `deckterm_decktermdev_${id}`;
  const created = Math.floor(Date.now() / 1000) - 3;
  execResult = { code: 0, stdout: `${name}\t${created}\t4242\n`, stderr: "" };
  const session = await b.createSession(id, "/home/alice", 80, 24, "user_a", "a@example.com");
  expect(session.tmuxSessionCreated).toBe(created);
  const args = execArgs();
  expect(args[0][0]).toBe("new-session");
  expect(args[1]).toEqual(["list-sessions", "-F", SESSION_CREATED_FORMAT]);
  expect(args.filter((a) => a[0] === "list-sessions")).toHaveLength(1);
  const read = calls.filter((c) => c.fn === "brokerExec")[1];
  expect([read.opts.username, read.opts.uid, read.opts.session]).toEqual(["alice", 2000, name]);

  // An answer that does not list the session is no creation time; the
  // session is still made.
  calls.length = 0;
  execResult = { code: 0, stdout: "other\t5\t9\n", stderr: "" };
  const refused = await b.createSession(id, "/home/alice", 80, 24, "user_a", "a@example.com");
  expect(refused.tmuxSessionCreated).toBeNull();
  expect(refused.sessionName).toBe(name);
});

test("parseSessionCreated accepts exactly one well-formed line for the session, never a future time", async () => {
  const { parseSessionCreated } = await import("./brokered-tmux-backend");
  const name = "deckterm_decktermdev_s1";
  const now = 1_800_000_000;
  expect(parseSessionCreated(`other\t5\t9\n${name}\t${now - 10}\t4242\n`, name, now)).toBe(now - 10);
  expect(parseSessionCreated(`${name}\t${now}\t4242`, name, now)).toBe(now);
  const refused = [
    "",
    "garbage",
    `${name}\t${now + 1}\t4242\n`,
    `${name}\tsoon\t4242\n`,
    `${name}\t0\t4242\n`,
    `${name}\t-5\t4242\n`,
    `${name}\t12.5\t4242\n`,
    `${name}\t${now - 1}\tpid\n`,
    `${name}\t${now - 1}\n`,
    `${name}\t${now - 1}\t4242\textra\n`,
    `${name}\t${now - 1}\t4242\n${name}\t${now - 2}\t4242\n`,
    `${name}x\t${now - 1}\t4242\n`,
  ];
  for (const text of refused) {
    expect([text, parseSessionCreated(text, name, now)]).toEqual([text, null]);
  }
});

// Root helper start-folder fix, round 2: only new-session needs a folder (the
// helper enters it as the person and passes it as -c). Every other tmux call
// sends "/", so a session whose start folder (or, after a restart, its pane's
// folder) was removed can still be attached to, asked about and ended, also
// through an older root helper that enters the folder it is given for every
// tmux command and dies (exit 71) when that folder is gone.
test("only new-session sends the terminal's folder; every other tmux call sends /", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "0\n", stderr: "" };
  const folder = "/home/alice/task-worktree";
  const session = await b.createSession(
    "abc12345-0000-0000-0000-000000000000",
    folder,
    80,
    24,
    "user_a",
    "a@example.com",
  );
  const name = session.sessionName;
  await b.attach(name, { cwd: folder, cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  await b.capture(name);
  await b.sessionExists(name);
  await b.sessionLiveness(name);
  await b.kill(name);
  const tmuxCalls = calls.filter(
    (c) => (c.fn === "brokerExec" || c.fn === "brokerSpawn") && c.opts.profile === "tmux",
  );
  const created = tmuxCalls.filter((c) => c.opts.profileArgs[0] === "new-session");
  expect(created.map((c) => c.opts.cwd)).toEqual([folder]);
  const others = tmuxCalls.filter((c) => c.opts.profileArgs[0] !== "new-session");
  // attach-session, has-session, the kill, capture-pane, list-sessions, ...
  expect(others.length).toBeGreaterThan(8);
  expect(others.some((c) => c.fn === "brokerSpawn")).toBe(true);
  expect(
    others.filter((c) => c.opts.cwd !== "/").map((c) => [c.opts.profileArgs[0], c.opts.cwd]),
  ).toEqual([]);
});

test("after a restart the pane's folder is not sent with the attach or its calls", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "0\n", stderr: "" };
  // The folder the person's pane reported, which may since have been removed.
  await b.attach(S1, { cwd: "/home/alice/removed", cols: 80, rows: 24, terminal: {} as Bun.Terminal });
  await b.kill(S1);
  const tmuxCalls = calls.filter(
    (c) => (c.fn === "brokerExec" || c.fn === "brokerSpawn") && c.opts.profile === "tmux",
  );
  expect(tmuxCalls.length).toBeGreaterThan(3);
  expect(tmuxCalls.map((c) => c.opts.cwd).filter((cwd) => cwd !== "/")).toEqual([]);
});

// Round 4: the root helper refuses new-session when the person cannot enter
// the folder or it does not exist ("chdir(...) failed as user", the same line
// from a helper before or after the start-folder fix). createSession turns
// exactly that refusal into BrokerStartFolderRefusedError, which the create
// path answers with one plain sentence instead of a bare 500.
test("a new-session refused for its folder throws the start-folder refusal; other failures stay plain", async () => {
  const client = realBrokerClient as Record<string, any>;
  const Refused = client.BrokerStartFolderRefusedError;
  const refusedLine = client.brokerRefusedStartFolder;
  expect(typeof Refused).toBe("function");
  expect(typeof refusedLine).toBe("function");
  const b = backend();
  execResult = {
    code: 71,
    stdout: "",
    stderr:
      "deckterm-broker: chdir('/home/alice/gone') failed as user: [Errno 2] No such file or directory: '/home/alice/gone'\n",
  };
  const err = await b
    .createSession("abc12345-0000-0000-0000-000000000000", "/home/alice/gone", 80, 24, "u", "e")
    .catch((e: unknown) => e);
  expect(err).toBeInstanceOf(Refused);

  execResult = { code: 71, stdout: "", stderr: "deckterm-broker: server_state_unknown: x\n" };
  const other = await b
    .createSession("abc12345-0000-0000-0000-000000000001", "/home/alice", 80, 24, "u", "e")
    .catch((e: unknown) => e);
  expect(other instanceof Refused).toBe(false);
  expect(String((other as Error).message)).toContain("new-session failed (71)");

  // The helper's line in the error output of a command that failed with its
  // own status (tmux ends with 1) is a person's program printing it, not the
  // helper: no calm sentence for it.
  execResult = {
    code: 1,
    stdout: "",
    stderr: "deckterm-broker: chdir('/home/alice/gone') failed as user: [Errno 2] No such file or directory\n",
  };
  const printed = await b
    .createSession("abc12345-0000-0000-0000-000000000002", "/home/alice", 80, 24, "u", "e")
    .catch((e: unknown) => e);
  expect(printed instanceof Refused).toBe(false);
  expect(String((printed as Error).message)).toContain("new-session failed (1)");

  // Only the helper's own exit status with its own line, at the start of a
  // line, about a folder.
  const status = client.BROKER_REFUSAL_EXIT_STATUS;
  expect(status).toBe(71);
  expect(refusedLine(status, "deckterm-broker: chdir('/srv/p') failed as user: [Errno 13] Permission denied")).toBe(true);
  expect(refusedLine(status, "note\ndeckterm-broker: chdir('/srv/p') failed as user: x")).toBe(true);
  expect(refusedLine(status, "echo deckterm-broker: chdir('/srv/p') failed as user: x")).toBe(false);
  expect(refusedLine(status, "deckterm-broker: chdir('/') failed as user: x")).toBe(false);
  expect(refusedLine(status, undefined)).toBe(false);
  for (const wrong of [0, 1, 2, 70, 72, 127, null, undefined, "71"]) {
    expect(refusedLine(wrong, "deckterm-broker: chdir('/srv/p') failed as user: x")).toBe(false);
  }
});


// Lead B of the review follow-up: an attach (a re-attach, or a restore after a
// service restart) starts reading the spool at its end, as the shared-server
// reader does, before a character written only in part. It used to start at
// what one read from 0 reached: for a spool between 1 MiB and 8 MiB that was
// 1 MiB, so the polls after it read the old output again (its markers, titles
// and "needs input" / "done" escapes, which push notifications).
test("an attach starts reading the spool at its end, whatever its size", async () => {
  const MiB = 1024 * 1024;
  const b = selfBackend(dir);
  const spool = join(dir, S1, "pipe.log");
  await mkdir(join(dir, S1), { recursive: true });
  const attach = async () =>
    (await b.attach(S1, { cwd: "/home/me", cols: 80, rows: 24, terminal: {} } as any)).pipeOffset;
  const cases: Array<[string, Buffer]> = [
    ["empty", Buffer.alloc(0)],
    ["small", Buffer.from("hello")],
    ["2 MiB", Buffer.alloc(2 * MiB, "o")],
    ["7.5 MiB", Buffer.alloc(7.5 * MiB, "o")],
  ];
  for (const [name, body] of cases) {
    writeFileSync(spool, body);
    expect({ name, offset: await attach() }).toEqual({ name, offset: body.length });
  }
  // Over the kept part, with a hole in front (the capture program's trim).
  sparseSpool(spool, 12 * MiB, Buffer.alloc(8 * MiB, "y"));
  expect(await attach()).toBe(20 * MiB);
  // A character written only in part: the start is before it, so the first
  // read takes it whole.
  const emoji = Buffer.from("🙂");
  writeFileSync(spool, Buffer.concat([Buffer.alloc(2 * MiB, "o"), emoji.subarray(0, 2)]));
  expect(await attach()).toBe(2 * MiB);
  // No spool yet (a new session): 0, as before.
  rmSync(spool);
  expect(await attach()).toBe(0);
});

test("an attach whose last spool bytes cannot be read starts at the size, never at 0", async () => {
  const MiB = 1024 * 1024;
  const spool = join(dir, S1, "pipe.log");
  await mkdir(join(dir, S1), { recursive: true });
  writeFileSync(spool, Buffer.alloc(3 * MiB, "o"));
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: dir,
    exec: { uid: process.getuid!(), gid: process.getgid!(), osUsername: "me" },
    pipeFs: {
      openSync,
      fstatSync,
      closeSync,
      readSync: (() => {
        throw new Error("EIO");
      }) as any,
    },
  });
  const { pipeOffset } = await b.attach(S1, { cwd: "/home/me", cols: 80, rows: 24, terminal: {} } as any);
  expect(pipeOffset).toBe(3 * MiB);
});

// The review of this fix: a read that returns fewer bytes than asked for
// throws nothing. A boundary guessed from part of the tail would put the
// start before bytes the reader then reads again.
test("an attach whose last spool bytes come back short starts at the size", async () => {
  const spool = join(dir, S1, "pipe.log");
  await mkdir(join(dir, S1), { recursive: true });
  writeFileSync(spool, Buffer.concat([Buffer.alloc(4095, "o"), Buffer.from("ABC")]));
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: dir,
    exec: { uid: process.getuid!(), gid: process.getgid!(), osUsername: "me" },
    pipeFs: {
      openSync,
      fstatSync,
      closeSync,
      readSync: ((_fd: number, buffer: Buffer) => {
        buffer[0] = 0xf0; // the lead byte of a 4-byte character, alone
        return 1;
      }) as any,
    },
  });
  const { pipeOffset } = await b.attach(S1, { cwd: "/home/me", cols: 80, rows: 24, terminal: {} } as any);
  expect(pipeOffset).toBe(4098);
});
