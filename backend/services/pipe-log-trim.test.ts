import { afterEach, expect, test } from "bun:test";
import { mkdtemp, open, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";
import {
  PIPE_LOG_BLOCK_BYTES,
  createPipeLogTrimmer,
  pipeLogTrimEnd,
} from "./pipe-log-trim";

// Limits S11, part 1: a tmux terminal's pipe log (the copy of its output that
// tmux pipe-pane appends and the server reads for markers and notifications)
// must not grow without bound. These tests run against a real file, written
// the way tmux writes it in production: `exec cat >> <log>`, a writer that
// opened the file with O_APPEND. The server reads it with the real
// TmuxTerminalBackend.readPipeDelta, by offset, as the pump does.
//
// The invariant they prove: freeing the start of the file (a punched hole,
// fallocate --punch-hole) never moves an offset, never shrinks the file's
// size, never touches a byte at or after the lowest offset any reader still
// holds, and the writer keeps appending at the end. So no reader loses or
// re-reads a byte, and a reader that resumes from a stored offset reads the
// same bytes it would have read before.

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempDir(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), "dk-pipe-"));
  roots.push(dir);
  return dir;
}

function backendFor(dir: string): TmuxTerminalBackend {
  // readPipeDelta reads the file only: no tmux server is asked or started.
  return new TmuxTerminalBackend({
    namespace: "pipetrim",
    socketPath: join(dir, "unused.sock"),
    pipeDir: dir,
    shellCommandResolver: async () => ["/bin/sh"],
  });
}

/** The production writer: a shell that execs `cat >> log` (O_APPEND). */
function startWriter(path: string) {
  const proc = Bun.spawn(["/bin/sh", "-c", 'umask 077; exec cat >> "$1"', "sh", path], {
    stdin: "pipe",
    stdout: "ignore",
    stderr: "ignore",
  });
  let written = 0;
  return {
    async write(text: string) {
      proc.stdin.write(text);
      await proc.stdin.flush();
      written += Buffer.byteLength(text);
      // cat copies on its own schedule: wait until the bytes are in the file.
      for (let i = 0; i < 400; i++) {
        if ((await stat(path)).size >= written) return;
        await Bun.sleep(5);
      }
      throw new Error("the writer did not write in time");
    },
    async stop() {
      proc.stdin.end();
      await proc.exited;
    },
  };
}

/** Numbered lines, so a lost or repeated piece shows. */
function piece(index: number, bytes: number): string {
  const line = `piece ${String(index).padStart(6, "0")} `;
  let out = "";
  while (out.length + line.length + 1 <= bytes) out += `${line}\n`;
  return out.padEnd(bytes - 1, "x") + "\n";
}

async function allocatedBytes(path: string): Promise<number> {
  return (await stat(path)).blocks * 512;
}

async function readRange(path: string, start: number, end: number): Promise<Buffer> {
  const handle = await open(path, "r");
  try {
    const buf = Buffer.alloc(end - start);
    await handle.read(buf, 0, buf.length, start);
    return buf;
  } finally {
    await handle.close();
  }
}

test("the trim point: nothing below the ceiling, never past the lowest reader, whole blocks only", () => {
  const ceiling = 1024 * 1024;
  // Under the ceiling: nothing to do.
  expect(pipeLogTrimEnd({ size: 900_000, allocatedBytes: 900_000, readerOffsets: [900_000], ceilingBytes: ceiling })).toBeNull();
  // Over it: up to the lowest reader, rounded down to a whole block.
  expect(
    pipeLogTrimEnd({ size: 3_000_000, allocatedBytes: 3_000_000, readerOffsets: [2_999_999, 2_000_001], ceilingBytes: ceiling }),
  ).toBe(Math.floor(2_000_001 / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES);
  // No reader in this process (the next attach starts at the end of the
  // file): keep the last half ceiling, free the rest.
  expect(pipeLogTrimEnd({ size: 3_000_000, allocatedBytes: 3_000_000, readerOffsets: [], ceilingBytes: ceiling })).toBe(
    Math.floor((3_000_000 - ceiling / 2) / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES,
  );
  // A reader at the very start: nothing can be freed.
  expect(pipeLogTrimEnd({ size: 3_000_000, allocatedBytes: 3_000_000, readerOffsets: [100], ceilingBytes: ceiling })).toBeNull();
  // A reader past the end (a stale offset) is clamped to the size.
  expect(pipeLogTrimEnd({ size: 2 * ceiling, allocatedBytes: 2 * ceiling, readerOffsets: [10 * ceiling], ceilingBytes: ceiling })).toBe(2 * ceiling);
});

test("a flooded log stays under its ceiling on disk while the reader gets every byte exactly once", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_a.log");
  const backend = backendFor(dir);
  await Bun.write(path, "");
  const writer = startWriter(path);
  const ceiling = 256 * 1024;
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling });
  let offset = 0;
  let expected = "";
  let received = "";
  let maxAllocated = 0;
  try {
    for (let i = 0; i < 48; i++) {
      const text = piece(i, 64 * 1024);
      await writer.write(text);
      expected += text;
      const delta = await backend.readPipeDelta(path, offset);
      received += delta.chunk;
      offset = delta.offset;
      await trimmer.run([{ path, readerOffsets: [offset] }]);
      maxAllocated = Math.max(maxAllocated, await allocatedBytes(path));
    }
    // Writing goes on after the trims: new bytes land at the end.
    const tail = piece(999, 10_000);
    await writer.write(tail);
    expected += tail;
    const last = await backend.readPipeDelta(path, offset);
    received += last.chunk;
    offset = last.offset;
  } finally {
    await writer.stop();
  }
  expect(received.length).toBe(expected.length);
  expect(received === expected).toBe(true);
  const info = await stat(path);
  // Offsets never move: the size is everything ever written.
  expect(info.size).toBe(Buffer.byteLength(expected));
  expect(offset).toBe(info.size);
  // 3 MiB went through; the disk never held much more than the ceiling plus
  // one write (the 64 KiB piece written since the last trim) and a block.
  expect(maxAllocated).toBeLessThanOrEqual(ceiling + 64 * 1024 + 2 * PIPE_LOG_BLOCK_BYTES);
  expect(await allocatedBytes(path)).toBeLessThan(ceiling);
  // The freed start reads as zeros: the bytes really left the disk.
  expect((await readRange(path, 0, 4096)).every((byte) => byte === 0)).toBe(true);
});

test("bytes appended while the server reads and trims are neither lost nor read twice, and a stored offset stays valid", async () => {
  // The writer appends without pause the whole time: a producer feeds
  // `exec cat >> log` (the pipe-pane command form, O_APPEND) through a pipe,
  // while this loop reads by offset and trims, as the pump does every tick.
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_e.log");
  const backend = backendFor(dir);
  await Bun.write(path, "");
  const lines = 400_000;
  const writer = Bun.spawn(
    // Three bursts with pauses, so the writer is still appending across
    // several read-and-trim rounds however fast this machine is.
    [
      "/bin/sh",
      "-c",
      '{ seq 1 150000; sleep 0.2; seq 150001 300000; sleep 0.2; seq 300001 "$2"; } | (umask 077; exec cat >> "$1")',
      "sh",
      path,
      String(lines),
    ],
    { stdin: "ignore", stdout: "ignore", stderr: "ignore" },
  );
  let writerDone = false;
  void writer.exited.then(() => {
    writerDone = true;
  });
  const ceiling = 64 * 1024;
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling });
  let live = 0;
  let received = "";
  // A second handle detaches part way (its offset is stored, as
  // rememberTmuxPipeResume does) and re-attaches later from that offset.
  let stored: number | null = null;
  let freedWhileWriting = 0;
  let rounds = 0;
  while (true) {
    const finished = writerDone;
    const delta = await backend.readPipeDelta(path, live);
    received += delta.chunk;
    live = delta.offset;
    if (stored === null && live > 1_000_000) stored = live;
    const readers = stored === null ? [live] : [live, stored];
    for (const outcome of await trimmer.run([{ path, readerOffsets: readers }])) {
      if (outcome.outcome === "freed" && !finished) freedWhileWriting++;
    }
    rounds++;
    if (finished && (await stat(path)).size === live) break;
    await Bun.sleep(1);
  }
  const expected = Array.from({ length: lines }, (_, i) => `${i + 1}\n`).join("");
  expect(received.length).toBe(expected.length);
  expect(received === expected).toBe(true);
  // Trims really ran while the writer was appending.
  expect(freedWhileWriting).toBeGreaterThan(0);
  expect(rounds).toBeGreaterThan(2);
  // The stored offset is still valid: the re-attached handle reads exactly
  // the bytes from there on, nothing freed, nothing shifted.
  expect(stored).not.toBeNull();
  const resumed = await backend.readPipeDelta(path, stored!);
  expect(resumed.chunk === expected.slice(stored!)).toBe(true);
  expect(resumed.offset).toBe(expected.length);
  // Everything below the stored offset that was over the ceiling is gone.
  expect((await readRange(path, 0, 4096)).every((byte) => byte === 0)).toBe(true);
});

test("a reader resuming from a stored offset still reads the original bytes", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_b.log");
  const backend = backendFor(dir);
  await Bun.write(path, "");
  const writer = startWriter(path);
  const ceiling = 128 * 1024;
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling });
  let expected = "";
  let live = 0;
  try {
    for (let i = 0; i < 8; i++) {
      const text = piece(i, 64 * 1024);
      await writer.write(text);
      expected += text;
    }
    // A detached handle stored its offset here (the pipe resume hand-off);
    // the live handle has read everything since.
    const stored = 300_000;
    live = (await backend.readPipeDelta(path, 0)).offset;
    await trimmer.run([{ path, readerOffsets: [live, stored] }]);
    // Something was freed, but not past the stored offset.
    expect((await readRange(path, 0, 4096)).every((byte) => byte === 0)).toBe(true);
    const resumed = await backend.readPipeDelta(path, stored);
    expect(resumed.chunk === expected.slice(stored)).toBe(true);
    // Once that reader is gone the rest can go too.
    await trimmer.run([{ path, readerOffsets: [live] }]);
    expect(await allocatedBytes(path)).toBeLessThanOrEqual(PIPE_LOG_BLOCK_BYTES * 2);
  } finally {
    await writer.stop();
  }
});

test("a log no reader in this process follows keeps only its newest part", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_c.log");
  await Bun.write(path, "");
  const writer = startWriter(path);
  const ceiling = 128 * 1024;
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling });
  let expected = "";
  try {
    for (let i = 0; i < 6; i++) {
      const text = piece(i, 64 * 1024);
      await writer.write(text);
      expected += text;
    }
  } finally {
    await writer.stop();
  }
  const outcomes = await trimmer.run([{ path, readerOffsets: [] }]);
  expect(outcomes).toEqual([{ path, outcome: "freed", freedTo: Math.floor((expected.length - ceiling / 2) / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES }]);
  const size = (await stat(path)).size;
  expect(size).toBe(expected.length);
  const keptFrom = (outcomes[0] as { freedTo: number }).freedTo;
  expect((await readRange(path, keptFrom, size)).toString() === expected.slice(keptFrom)).toBe(true);
  expect(await allocatedBytes(path)).toBeLessThanOrEqual(ceiling / 2 + 2 * PIPE_LOG_BLOCK_BYTES);
  // The same point is not punched again on the next tick.
  expect(await trimmer.run([{ path, readerOffsets: [] }])).toEqual([{ path, outcome: "unchanged" }]);
});

test("a missing file or a missing fallocate is reported, never thrown", async () => {
  const dir = await tempDir();
  const gone = join(dir, "deckterm_pipetrim_gone.log");
  const trimmer = createPipeLogTrimmer({ ceilingBytes: 4096 });
  expect(await trimmer.run([{ path: gone, readerOffsets: [] }])).toEqual([{ path: gone, outcome: "unchanged" }]);

  const path = join(dir, "deckterm_pipetrim_d.log");
  await Bun.write(path, "y".repeat(64 * 1024));
  const unsupported: string[] = [];
  const noTool = createPipeLogTrimmer({
    ceilingBytes: 4096,
    fallocatePath: join(dir, "no-such-fallocate"),
    onUnsupported: (why) => unsupported.push(why),
  });
  expect(await noTool.run([{ path, readerOffsets: [] }])).toEqual([{ path, outcome: "unsupported" }]);
  // Said once, then the trimmer stops trying.
  expect(await noTool.run([{ path, readerOffsets: [] }])).toEqual([{ path, outcome: "unsupported" }]);
  expect(unsupported).toHaveLength(1);
  expect((await stat(path)).size).toBe(64 * 1024);
});
