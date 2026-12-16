import { afterEach, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { chmod, mkdir, mkdtemp, open, rm, stat, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";
import { PIPE_LOG_READ_CAP_BYTES } from "./pipe-log-drain";
import {
  PIPE_LOG_BLOCK_BYTES,
  type PipeLogReaders,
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

/** No reader of any log. */
const noReaders = (): PipeLogReaders => ({ live: [], held: [] });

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
  let offset = 0;
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: ceiling,
    readersOf: () => ({ live: [offset], held: [] }),
  });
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
      await trimmer.run([path]);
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
  let live = 0;
  let received = "";
  // A second attached handle stops reading part way (a live reader far
  // behind; its offset stays where it stopped) and reads on later from that
  // offset. The trimmer honours a live reader however far behind; the reader
  // itself reads every byte of a reader within its keep distance (half the
  // pipe log ceiling the server runs with, 8 MiB by default here), at most
  // 1 MiB per read, and moves one further behind to the newest MiB.
  // It stops after the first read past 400,000 bytes, so it stops at or below
  // 400,000 + 1 MiB (one read is at most 1 MiB), and the rest it reads on later
  // (about 2.69 MB in all) is always more than one read: the resumed reader
  // must read on while the log says there is more, as the server does.
  let stored: number | null = null;
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: ceiling,
    readersOf: () => ({ live: stored === null ? [live] : [live, stored], held: [] }),
  });
  let freedWhileWriting = 0;
  let rounds = 0;
  while (true) {
    const finished = writerDone;
    const delta = await backend.readPipeDelta(path, live);
    received += delta.chunk;
    live = delta.offset;
    if (stored === null && live > 400_000) stored = live;
    for (const outcome of await trimmer.run([path])) {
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
  // The stored offset is still valid: the handle reading on reads exactly
  // the bytes from there on, nothing freed, nothing shifted.
  expect(stored).not.toBeNull();
  expect(expected.length - stored!).toBeGreaterThan(PIPE_LOG_READ_CAP_BYTES);
  let resumedText = "";
  let resumedAt = stored!;
  let resumedReads = 0;
  for (;;) {
    const resumed = await backend.readPipeDelta(path, resumedAt);
    expect(resumed.skipped).toBeUndefined();
    resumedText += resumed.chunk;
    resumedAt = resumed.offset;
    resumedReads++;
    if (!resumed.more) break;
  }
  expect(resumedReads).toBeGreaterThan(1);
  expect(resumedText === expected.slice(stored!)).toBe(true);
  expect(resumedAt).toBe(expected.length);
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
  let expected = "";
  let live = 0;
  let behind: number[] = [];
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: ceiling,
    readersOf: () => ({ live: [live, ...behind], held: [] }),
  });
  try {
    for (let i = 0; i < 8; i++) {
      const text = piece(i, 64 * 1024);
      await writer.write(text);
      expected += text;
    }
    // A second handle stopped reading here and reads on later from this
    // stored offset; the first handle has read everything since. Both are
    // attached (live readers), and the trimmer honours a live reader however
    // far behind. (An offset HELD across a detach is honoured only inside the
    // newest half ceiling: see the held-offset tests below.)
    const stored = 300_000;
    behind = [stored];
    live = (await backend.readPipeDelta(path, 0)).offset;
    await trimmer.run([path]);
    // Something was freed, but not past the stored offset.
    expect((await readRange(path, 0, 4096)).every((byte) => byte === 0)).toBe(true);
    const resumed = await backend.readPipeDelta(path, stored);
    expect(resumed.chunk === expected.slice(stored)).toBe(true);
    // Once that reader is gone the rest can go too.
    behind = [];
    await trimmer.run([path]);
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
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling, readersOf: noReaders });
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
  const outcomes = await trimmer.run([path]);
  expect(outcomes).toEqual([{ path, outcome: "freed", freedTo: Math.floor((expected.length - ceiling / 2) / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES }]);
  const size = (await stat(path)).size;
  expect(size).toBe(expected.length);
  const keptFrom = (outcomes[0] as { freedTo: number }).freedTo;
  expect((await readRange(path, keptFrom, size)).toString() === expected.slice(keptFrom)).toBe(true);
  expect(await allocatedBytes(path)).toBeLessThanOrEqual(ceiling / 2 + 2 * PIPE_LOG_BLOCK_BYTES);
  // The same point is not punched again on the next tick.
  expect(await trimmer.run([path])).toEqual([{ path, outcome: "unchanged" }]);
});

test("a missing file or a missing fallocate is reported, never thrown", async () => {
  const dir = await tempDir();
  const gone = join(dir, "deckterm_pipetrim_gone.log");
  const trimmer = createPipeLogTrimmer({ ceilingBytes: 4096, readersOf: noReaders });
  expect(await trimmer.run([gone])).toEqual([{ path: gone, outcome: "unchanged" }]);

  const path = join(dir, "deckterm_pipetrim_d.log");
  await Bun.write(path, "y".repeat(64 * 1024));
  const unsupported: string[] = [];
  const noTool = createPipeLogTrimmer({
    ceilingBytes: 4096,
    readersOf: noReaders,
    fallocatePath: join(dir, "no-such-fallocate"),
    onUnsupported: (why) => unsupported.push(why),
  });
  expect(await noTool.run([path])).toEqual([{ path, outcome: "unsupported" }]);
  // Said once, then the trimmer stops trying.
  expect(await noTool.run([path])).toEqual([{ path, outcome: "unsupported" }]);
  expect(unsupported).toHaveLength(1);
  expect((await stat(path)).size).toBe(64 * 1024);
});

/** A stand-in for fallocate that only notes that it was started. */
async function fakeFallocate(dir: string): Promise<{ path: string; marker: string }> {
  const path = join(dir, "fake-fallocate");
  const marker = join(dir, "fallocate-ran");
  await writeFile(path, `#!/bin/sh\necho ran >> '${marker}'\nexit 0\n`);
  await chmod(path, 0o755);
  return { path, marker };
}

async function exists(path: string): Promise<boolean> {
  return stat(path).then(
    () => true,
    () => false,
  );
}

test("held offsets count only down to the newest half ceiling; live offsets always count", () => {
  const ceiling = 1024 * 1024;
  const size = 3_000_000;
  const floorEnd = Math.floor((size - ceiling / 2) / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES;
  const base = { size, allocatedBytes: size, ceilingBytes: ceiling };
  // A held offset far behind does not pin the log: the end is the floor.
  expect(pipeLogTrimEnd({ ...base, readerOffsets: [], heldOffsets: [100] })).toBe(floorEnd);
  expect(pipeLogTrimEnd({ ...base, readerOffsets: [2_999_000], heldOffsets: [100] })).toBe(floorEnd);
  // A held offset inside the newest half ceiling is honoured.
  expect(pipeLogTrimEnd({ ...base, readerOffsets: [2_999_000], heldOffsets: [2_700_001] })).toBe(
    Math.floor(2_700_001 / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES,
  );
  // A live offset is honoured however far behind, held offsets or not.
  expect(pipeLogTrimEnd({ ...base, readerOffsets: [100_000], heldOffsets: [100] })).toBe(
    Math.floor(100_000 / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES,
  );
  expect(pipeLogTrimEnd({ ...base, readerOffsets: [100], heldOffsets: [] })).toBeNull();
});

test("a symbolic link or a folder in the pipe folder is never punched", async () => {
  const dir = await tempDir();
  const target = join(dir, "big-file");
  await Bun.write(target, "y".repeat(512 * 1024));
  const link = join(dir, "deckterm_pipetrim_link.log");
  await symlink(target, link);
  const folder = join(dir, "deckterm_pipetrim_folder.log");
  await mkdir(folder);
  const fake = await fakeFallocate(dir);
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: 64 * 1024,
    readersOf: noReaders,
    fallocatePath: fake.path,
  });
  expect(await trimmer.run([link, folder])).toEqual([
    { path: link, outcome: "unchanged" },
    { path: folder, outcome: "unchanged" },
  ]);
  expect(await exists(fake.marker)).toBe(false);
  expect(await allocatedBytes(target)).toBeGreaterThanOrEqual(512 * 1024);
});

test("a reader that attaches while the trimmer runs is honoured", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_late.log");
  const content = piece(0, 6 * 64 * 1024);
  await Bun.write(path, content);
  let readers: PipeLogReaders = { live: [], held: [] };
  const trimmer = createPipeLogTrimmer({ ceilingBytes: 128 * 1024, readersOf: () => readers });
  // run() has started (it is measuring the file) when a reader attaches at
  // an offset far below what a log nobody reads would keep.
  const running = trimmer.run([path]);
  const late = 100_000;
  readers = { live: [late], held: [] };
  const [outcome] = await running;
  expect(outcome).toEqual({ path, outcome: "freed", freedTo: Math.floor(late / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES });
  expect((outcome as { freedTo: number }).freedTo).toBeLessThanOrEqual(late);
  expect((await readRange(path, late, content.length)).toString() === content.slice(late)).toBe(true);
});

test("a held offset far behind is raised to the freed end before the punch starts", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_held.log");
  const size = 6 * 64 * 1024;
  await Bun.write(path, piece(0, size));
  const ceiling = 128 * 1024;
  const fake = await fakeFallocate(dir);
  let held = [10];
  const calls: Array<{ path: string; end: number; punchStarted: boolean }> = [];
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: ceiling,
    readersOf: () => ({ live: [], held }),
    fallocatePath: fake.path,
    onFree: (freedPath, end) => {
      calls.push({ path: freedPath, end, punchStarted: existsSync(fake.marker) });
      // What the server does: raise every held offset below the end.
      held = held.map((offset) => Math.max(offset, end));
    },
  });
  const floorEnd = Math.floor((size - ceiling / 2) / PIPE_LOG_BLOCK_BYTES) * PIPE_LOG_BLOCK_BYTES;
  expect(await trimmer.run([path])).toEqual([{ path, outcome: "freed", freedTo: floorEnd }]);
  expect(calls).toEqual([{ path, end: floorEnd, punchStarted: false }]);
  expect(await exists(fake.marker)).toBe(true);
  expect(held).toEqual([floorEnd]);
});

// A read can end inside a character: tmux appends the pane's output in the
// pieces it read them in, and the server reads whatever is there. The reader
// stops before an unfinished character and reads it whole next time, so the
// title, notification and status texts parsed from the log keep their
// Czech letters and symbols.
test("a character the log holds only part of is read whole by the next read", async () => {
  const dir = await tempDir();
  const path = join(dir, "deckterm_pipetrim_u.log");
  const backend = backendFor(dir);
  const text = "Příliš ─ ✳ 🙂 𝄞 end";
  const bytes = Buffer.from(text);
  // Every place the first read can end, including inside each character.
  for (let cut = 0; cut <= bytes.length; cut++) {
    await Bun.write(path, bytes.subarray(0, cut));
    const first = await backend.readPipeDelta(path, 0);
    await Bun.write(path, bytes);
    const second = await backend.readPipeDelta(path, first.offset);
    expect({ cut, text: first.chunk + second.chunk }).toEqual({ cut, text });
    expect(second.offset).toBe(bytes.length);
  }
});
