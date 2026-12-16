import { afterEach, expect, test } from "bun:test";
import { appendFile, mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  DEFAULT_PIPE_LOG_KEEP_BYTES,
  TmuxTerminalBackend,
} from "./tmux-terminal-backend";
import {
  DEFAULT_PIPE_LOG_READS_PER_DRAIN,
  PIPE_LOG_READ_CAP_BYTES,
  drainPipeLog,
  pipeLogReadsPerDrain,
} from "./pipe-log-drain";
import { createPipeLogTrimmer, pipeLogKeepBytes } from "./pipe-log-trim";
import { decodeLogBytes } from "./terminal-output-decoder";

const SERVER = await Bun.file(new URL("../server.ts", import.meta.url)).text();

// The shared tmux server's pipe log reader (docs/plans/2026-12-16-shared-reader-cap.md).
// A tmux terminal's pipe log is the copy of its output the server reads by
// offset for markers and notifications. One read takes at most 1 MiB into
// memory; while more is there the caller reads again at once (drainPipeLog),
// so a burst arrives whole and its last marker is not late; a reader further
// behind than half the pipe log ceiling jumps to the newest part and says
// skipped; a range the trimmer freed (a hole, read as zeros) is never read.
// Real files, read with the real TmuxTerminalBackend.readPipeDelta.

const MiB = 1024 * 1024;
const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function tempLog(name: string): Promise<{ dir: string; path: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dk-cap-"));
  roots.push(dir);
  return { dir, path: join(dir, `deckterm_cap_${name}.log`) };
}

function backendFor(
  dir: string,
  extra: { pipeLogKeepBytes?: number; pipeLogFreedTo?: (path: string, size: number) => number } = {},
): TmuxTerminalBackend {
  // readPipeDelta reads the file only: no tmux server is asked or started.
  return new TmuxTerminalBackend({
    namespace: "pipecap",
    socketPath: join(dir, "unused.sock"),
    pipeDir: dir,
    shellCommandResolver: async () => ["/bin/sh"],
    ...extra,
  });
}

/** Reads like the server's drainTmuxPipe, recording every piece. */
async function drainOnce(
  backend: TmuxTerminalBackend,
  path: string,
  reader: { offset: number },
  maxReads = DEFAULT_PIPE_LOG_READS_PER_DRAIN,
) {
  const pieces: { chunk: string; bytes: number; skipped: boolean; more: boolean }[] = [];
  let reads = 0;
  await drainPipeLog({
    maxReads,
    readDelta: () => {
      reads++;
      return backend.readPipeDelta(path, reader.offset);
    },
    isCurrent: () => true,
    advance: (delta) => {
      pieces.push({
        chunk: delta.chunk,
        bytes: delta.offset - reader.offset,
        skipped: delta.skipped === true,
        more: delta.more === true,
      });
      reader.offset = delta.offset;
    },
    process: () => {},
  });
  return { pieces, reads, text: pieces.map((piece) => piece.chunk).join("") };
}

/** Numbered lines of Czech letters, box drawing and emoji: every cap falls inside some character sooner or later. */
function floodText(bytes: number): string {
  const lines: string[] = [];
  for (let i = 0, total = 0; total < bytes; i++) {
    const line = `${String(i).padStart(7, "0")} Příliš žluťoučký kůň ─┼─ 🙂𝄞 \n`;
    lines.push(line);
    total += Buffer.byteLength(line);
  }
  return lines.join("");
}

/** What the reader returned before the cap, for the same bytes. */
async function uncappedRead(path: string, offset: number) {
  const size = (await stat(path)).size;
  const bytes = await Bun.file(path).slice(offset, size).bytes();
  const { text, consumed } = decodeLogBytes(bytes);
  return { chunk: text, offset: offset + consumed };
}

test("the numbers: a 1 MiB cap, half the ceiling kept, enough reads to come back from there", () => {
  expect(PIPE_LOG_READ_CAP_BYTES).toBe(MiB);
  // The default ceiling (DECKTERM_PIPE_LOG_MAX_MB=16) keeps 8 MiB for a held
  // offset; the reader skips past the same distance.
  expect(pipeLogKeepBytes(16 * MiB)).toBe(8 * MiB);
  expect(DEFAULT_PIPE_LOG_KEEP_BYTES).toBe(pipeLogKeepBytes(16 * MiB));
  expect(pipeLogReadsPerDrain(8 * MiB, MiB)).toBe(DEFAULT_PIPE_LOG_READS_PER_DRAIN);
  expect(DEFAULT_PIPE_LOG_READS_PER_DRAIN).toBe(9);
  // At least two reads, never more than 16 per call.
  expect(pipeLogReadsPerDrain(1, MiB)).toBe(2);
  expect(pipeLogReadsPerDrain(512 * MiB, MiB)).toBe(16);
  // A ceiling under two caps still lets a reader one cap behind read on.
  expect(backendFor(tmpdir(), { pipeLogKeepBytes: 1024 }).pipeLogKeepBytes).toBe(MiB);
});

test("a small read returns exactly what it returned before the cap", async () => {
  const { dir, path } = await tempLog("small");
  const backend = backendFor(dir);
  const text = floodText(200_000);
  const bytes = Buffer.from(text);
  // Whole logs and logs that end inside a character, from several offsets.
  for (const cut of [0, 1, 17, 4096, 65_537, bytes.length - 2, bytes.length - 1, bytes.length]) {
    await writeFile(path, bytes.subarray(0, cut));
    for (const from of [0, 5, Math.floor(cut / 2)]) {
      if (from > cut) continue;
      const now = await backend.readPipeDelta(path, from);
      const before = await uncappedRead(path, from);
      expect({ cut, from, chunk: now.chunk, offset: now.offset }).toEqual({ cut, from, ...before });
      expect(now.skipped).toBeUndefined();
      expect(now.more).toBeUndefined();
    }
  }
  // A log of exactly one cap is still one read.
  await writeFile(path, Buffer.alloc(MiB, 0x61));
  const one = await backend.readPipeDelta(path, 0);
  expect(one.offset).toBe(MiB);
  expect(one.more).toBeUndefined();
});

test("a flood larger than the cap arrives whole and in order in one call, one cap at a time", async () => {
  const { dir, path } = await tempLog("flood");
  const backend = backendFor(dir);
  await writeFile(path, "prompt$ ");
  const reader = { offset: (await backend.readPipeDelta(path, 0)).offset };
  const flood = floodText(Math.floor(3.5 * MiB)) + "LAST-MARKER";
  await appendFile(path, flood);

  const { pieces, reads, text } = await drainOnce(backend, path, reader);
  // No byte lost or doubled, nothing out of order, no character split.
  expect(text.length).toBe(flood.length);
  expect(text === flood).toBe(true);
  expect(text.includes("\uFFFD")).toBe(false);
  expect(reader.offset).toBe((await stat(path)).size);
  // Several reads, each at most one cap, each piece whole characters.
  expect(reads).toBe(4);
  for (const piece of pieces) {
    expect(piece.bytes).toBeLessThanOrEqual(PIPE_LOG_READ_CAP_BYTES);
    expect(Buffer.byteLength(piece.chunk)).toBe(piece.bytes);
    expect(piece.skipped).toBe(false);
  }
  expect(pieces.map((piece) => piece.more)).toEqual([true, true, true, false]);
});

test("a character across the cap is read whole by the next read, wherever the cap falls in it", async () => {
  const { dir, path } = await tempLog("boundary");
  const backend = backendFor(dir);
  for (const char of ["ř", "─", "🙂"]) {
    const width = Buffer.byteLength(char);
    // The character starts 1 to width-1 bytes before the cap (cut inside it)
    // and right at it (not cut).
    for (let before = 0; before < width; before++) {
      const head = "a".repeat(MiB - before);
      const log = head + char + "z".repeat(100) + char + "end";
      await writeFile(path, log);
      const reader = { offset: 0 };
      const { pieces, text } = await drainOnce(backend, path, reader);
      expect({ char, before, same: text === log }).toEqual({ char, before, same: true });
      expect(pieces.length).toBe(2);
      // The first read stops before the character it would cut.
      expect(pieces[0]!.bytes).toBe(MiB - before);
      expect(pieces[1]!.chunk.startsWith(char)).toBe(true);
    }
  }
});

test("a 7 MiB burst's last marker arrives in the first call, not about 12 s later", async () => {
  const { dir, path } = await tempLog("burst");
  const backend = backendFor(dir);
  await writeFile(path, "prompt$ ");
  const burst = floodText(7 * MiB - 100) + "\x1b]777;notify;done;LAST-MARKER\x07";
  const PUMP_MS = 2_000;

  // With the cap alone (one read per call), the marker needs one call per MiB:
  // with the 2 s pump, the seventh call, 12 s after the first.
  const capOnly = { offset: 0 };
  await backend.readPipeDelta(path, 0).then((d) => (capOnly.offset = d.offset));
  await appendFile(path, burst);
  const capOnlyCalls: string[] = [];
  for (let call = 0; call < 20; call++) {
    const { text } = await drainOnce(backend, path, capOnly, 1);
    capOnlyCalls.push(text);
    if (text.includes("LAST-MARKER")) break;
  }
  expect(capOnlyCalls.length).toBe(7);

  // The rule: the caller reads again at once, so the first call delivers it.
  const reader = { offset: 8 };
  const started = performance.now();
  const { text, reads, pieces } = await drainOnce(backend, path, reader);
  const elapsed = performance.now() - started;
  expect(text.endsWith("LAST-MARKER\x07")).toBe(true);
  expect(text === burst).toBe(true);
  expect(reads).toBe(7);
  expect(Math.max(...pieces.map((piece) => piece.bytes))).toBeLessThanOrEqual(MiB);
  console.log(
    `[measure] 7 MiB burst: cap alone delivers the last marker on call ${capOnlyCalls.length} ` +
      `(${(capOnlyCalls.length - 1) * PUMP_MS} ms after the first at the 2 s pump); ` +
      `with the rule on call 1, ${reads} reads in ${elapsed.toFixed(0)} ms`,
  );
});

test("a reader further behind than the keep distance jumps to the newest part, on a character boundary", async () => {
  const { dir, path } = await tempLog("skip");
  const backend = backendFor(dir);
  expect(backend.pipeLogKeepBytes).toBe(8 * MiB);
  // 10 MiB of output; a 4-byte character begins 2 bytes before the newest
  // MiB, so the jump lands inside it.
  const tail = "newest part ─ 🙂 LAST-MARKER\n";
  const tailBytes = Buffer.byteLength(tail);
  const filler = "a".repeat(10 * MiB - MiB - 2);
  const straddling = "🙂";
  const rest = "b".repeat(MiB - 2 - tailBytes);
  await writeFile(path, filler + straddling + rest + tail);
  const size = (await stat(path)).size;
  expect(size).toBe(10 * MiB);

  const delta = await backend.readPipeDelta(path, 0);
  expect(delta.skipped).toBe(true);
  expect(delta.more).toBeUndefined();
  expect(delta.offset).toBe(size);
  // The 2 bytes of the character it jumped into are not text of their own.
  expect(delta.chunk.startsWith("\uFFFD")).toBe(false);
  expect(delta.chunk === rest + tail).toBe(true);

  // Exactly the keep distance behind is not a flood: every byte, no skip, in
  // one call. The cap falls inside the 4-byte character once, so the call
  // needs its one read more.
  const keptReader = { offset: size - 8 * MiB };
  const kept = await drainOnce(backend, path, keptReader);
  expect(kept.pieces.some((piece) => piece.skipped)).toBe(false);
  expect(kept.reads).toBe(9);
  expect(keptReader.offset).toBe(size);
  const expected = (await readFile(path)).subarray(size - 8 * MiB).toString("utf8");
  expect(kept.text === expected).toBe(true);

  // One byte further back: it skips.
  const far = await backend.readPipeDelta(path, size - 8 * MiB - 1);
  expect(far.skipped).toBe(true);

  // The keep distance follows the ceiling the server runs with.
  const small = backendFor(dir, { pipeLogKeepBytes: pipeLogKeepBytes(4 * MiB) });
  expect((await small.readPipeDelta(path, size - 3 * MiB)).skipped).toBe(true);
  expect((await small.readPipeDelta(path, size - 2 * MiB)).skipped).toBeUndefined();
});

test("a range the trimmer freed is never decoded as text, however near the end", async () => {
  const { dir, path } = await tempLog("hole");
  const ceiling = 256 * 1024;
  // A live reader at the end lets the trimmer free almost the whole log.
  let live = 0;
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: ceiling,
    readersOf: () => ({ live: [live], held: [] }),
  });
  const backend = backendFor(dir, { pipeLogFreedTo: (p, size) => trimmer.freedEnd(p, size) });
  const before = floodText(2 * MiB);
  await writeFile(path, before);
  live = (await stat(path)).size;
  const outcomes = await trimmer.run([path]);
  expect(outcomes[0]!.outcome).toBe("freed");
  const freedEnd = trimmer.freedEnd(path);
  expect(freedEnd).toBeGreaterThan(MiB);
  // The freed range reads as zeros.
  const head = await Bun.file(path).slice(0, 4096).bytes();
  expect(head.every((byte) => byte === 0)).toBe(true);
  const after = "after the hole ─ 🙂\n";
  await appendFile(path, after);

  // A reader the trimmer did not count (at 0, well within the keep distance)
  // goes past the hole: no NUL character, and it says it skipped.
  const reader = { offset: 0 };
  const { text, pieces } = await drainOnce(backend, path, reader);
  expect(text.includes("\u0000")).toBe(false);
  expect(pieces[0]!.skipped).toBe(true);
  expect(text.endsWith(after)).toBe(true);
  const fullText = before + after;
  expect(fullText.endsWith(text)).toBe(true);
  expect(reader.offset).toBe((await stat(path)).size);
  // A counted reader (at or past the freed end) reads on unchanged.
  const counted = await backend.readPipeDelta(path, live);
  expect(counted.skipped).toBeUndefined();
  expect(counted.chunk).toBe(after);
});

test("a reader far behind a hole the trimmer of an earlier run made skips it too", async () => {
  // After a restart the trimmer has freed nothing yet, so only the keep
  // distance protects a reader that starts too far back (offset 0).
  const { dir, path } = await tempLog("oldhole");
  const ceiling = 2 * MiB;
  const trimmer = createPipeLogTrimmer({ ceilingBytes: ceiling, readersOf: () => ({ live: [], held: [] }) });
  await writeFile(path, floodText(12 * MiB));
  expect((await trimmer.run([path]))[0]!.outcome).toBe("freed");
  const backend = backendFor(dir);
  const reader = { offset: 0 };
  const { text, pieces } = await drainOnce(backend, path, reader);
  expect(pieces[0]!.skipped).toBe(true);
  expect(text.includes("\u0000")).toBe(false);
  expect(Buffer.byteLength(text)).toBeLessThanOrEqual(MiB);
});

// The server's side of a skip (backend/server.ts). A brokered read's skip
// goes the same way end to end in brokered-runtime-sync.test.ts ("limits
// S11b: a skipped pipe read"); the shared reader's reads take the same path.
test("every pipe read of the server goes through the one place that drops the carries on a skip", () => {
  const drain = SERVER.slice(SERVER.indexOf("async function drainTmuxPipe("));
  const drainBody = drain.slice(0, drain.indexOf("\n}\n"));
  expect(drainBody).toContain("readDelta: () => backend.readPipeDelta(pipePath, term.tmuxPipeOffset),");
  expect(drainBody).toContain("isCurrent: () => terminals.get(term.id) === term,");
  expect(drainBody).toContain("advance: (delta) => advanceTmuxPipe(term, delta),");
  expect(drainBody).toContain("? BROKERED_PIPE_READS_PER_DRAIN");
  expect(drainBody).toContain(": PIPE_LOG_READS_PER_DRAIN,");
  // No other caller reads a pipe log by itself.
  expect(SERVER.match(/\.readPipeDelta\(/g)?.length).toBe(1);
  expect(SERVER.match(/advanceTmuxPipe\(/g)?.length).toBe(2);
  const once = SERVER.slice(SERVER.indexOf("function advanceTmuxPipe("));
  const skipped = once.slice(once.indexOf("if (delta.skipped) {"));
  const block = skipped.slice(0, skipped.indexOf("}"));
  // The marker carry, the notification parser, the title parser and the
  // OSC 7501 status parser all start again; the log decoder keeps no state.
  expect(block).toContain('term.shellIntegrationCarry = "";');
  expect(block).toContain("term.notificationParse = createTerminalNotificationParseState();");
  expect(block).toContain("term.oscTitleParse = createOscTitleParseState();");
  expect(block).toContain("term.programStatusParse = createProgramStatusParseState();");
});

// Review of the branch, fault 1: a handle replaced (detached, and a new one
// put in its place) between the end of a read and the processing of its
// text. The replacement is a continuation already queued when the read
// ends; it runs 0 to 12 microtask hops later, at the first or second read.
// Whenever it lands, the old handle processes nothing after it was replaced,
// and the new handle resumes exactly where the old one's processing ended:
// nothing lost, nothing processed twice.
test("a handle replaced while its read is out processes nothing, and the next handle resumes before the piece", async () => {
  const { dir, path } = await tempLog("replace");
  const backend = backendFor(dir);
  await writeFile(path, floodText(Math.floor(2.5 * MiB)));
  type Handle = { offset: number; processed: string[]; processedWhileReplaced: number };
  for (const replaceAtRead of [1, 2]) {
    for (let hops = 0; hops <= 12; hops++) {
      const attached = new Map<string, Handle>();
      const old: Handle = { offset: 0, processed: [], processedWhileReplaced: 0 };
      attached.set("t", old);
      let resumeFrom = null as number | null;
      let reads = 0;
      const replace = () => {
        // What a detach keeps for the next attach: the old handle's offset.
        resumeFrom = old.offset;
        attached.set("t", { offset: old.offset, processed: [], processedWhileReplaced: 0 });
      };
      await drainPipeLog({
        readDelta: () =>
          backend.readPipeDelta(path, old.offset).then((delta) => {
            if (++reads === replaceAtRead) {
              let queued: Promise<void> = Promise.resolve();
              for (let hop = 0; hop < hops; hop++) queued = queued.then(() => {});
              void queued.then(replace);
            }
            return delta;
          }),
        isCurrent: () => attached.get("t") === old,
        advance: (delta) => {
          old.offset = delta.offset;
        },
        process: (chunk) => {
          if (attached.get("t") !== old) old.processedWhileReplaced++;
          old.processed.push(chunk);
        },
      });
      // Let a replacement that is still queued run.
      for (let hop = 0; hop < 20; hop++) await Promise.resolve();
      const label = { replaceAtRead, hops };
      expect({ ...label, processedWhileReplaced: old.processedWhileReplaced }).toEqual({
        ...label,
        processedWhileReplaced: 0,
      });
      expect({ ...label, resumeFrom }).toEqual({
        ...label,
        resumeFrom: Buffer.byteLength(old.processed.join("")),
      });
      // Replaced before anything ran after the read: that read is not taken.
      if (hops === 0) {
        expect({ ...label, pieces: old.processed.length }).toEqual({ ...label, pieces: replaceAtRead - 1 });
      }
    }
  }
});

// Review of the branch, fault 1, the error rule: a read that fails gives
// nothing and ends the call; an error of the processing reaches the caller.
test("a failed read ends the call quietly; an error of the processing is thrown on", async () => {
  let processed = 0;
  await drainPipeLog({
    readDelta: async () => {
      throw new Error("read failed");
    },
    isCurrent: () => true,
    advance: () => {},
    process: () => {
      processed++;
    },
  });
  expect(processed).toBe(0);
  let offset = 0;
  const failing = drainPipeLog({
    readDelta: async () => ({ chunk: "x", offset: 1 }),
    isCurrent: () => true,
    advance: (delta) => {
      offset = delta.offset;
    },
    process: () => {
      throw new Error("parser failed");
    },
  });
  await expect(failing).rejects.toThrow("parser failed");
  expect(offset).toBe(1);
});

// Review of the branch, fault 2: the trimmer keeps where it freed each log up
// to. A log emptied by hand (`: > log`; the writer, opened with O_APPEND,
// goes on at the new end) or removed and made again on the same path between
// two trim runs is another log: the old record would move every reader of it
// to its end, and lose its markers until it outgrew the record.
test("a freed end of an earlier log on the same path is forgotten: the new log is read from its start", async () => {
  const { dir, path } = await tempLog("regen");
  let live = 0;
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: 256 * 1024,
    readersOf: () => ({ live: [live], held: [] }),
  });
  const backend = backendFor(dir, { pipeLogFreedTo: (p, size) => trimmer.freedEnd(p, size) });
  await writeFile(path, floodText(4 * MiB));
  live = (await stat(path)).size;
  expect((await trimmer.run([path]))[0]!.outcome).toBe("freed");
  const oldEnd = trimmer.freedEnd(path);
  expect(oldEnd).toBeGreaterThan(3 * MiB);

  await writeFile(path, "");
  // A reader past the end of an empty log: not a continuation either.
  expect(await backend.readPipeDelta(path, live)).toEqual({ chunk: "", offset: 0, skipped: true });

  const fresh = "new log ─ 🙂 \x1b]777;notify;done;fresh\x07\n";
  await appendFile(path, fresh);
  const first = await backend.readPipeDelta(path, live);
  expect(first.chunk).toBe(fresh);
  expect(first.skipped).toBe(true);
  expect(first.offset).toBe(Buffer.byteLength(fresh));
  // The record of the earlier log is gone ...
  expect(trimmer.freedEnd(path)).toBe(0);
  // ... so once the new log grows past the old freed end, nothing jumps its reader.
  const grown = floodText(oldEnd + 64 * 1024);
  await appendFile(path, grown);
  const reader = { offset: first.offset };
  const { text, pieces } = await drainOnce(backend, path, reader);
  expect(pieces.some((piece) => piece.skipped)).toBe(false);
  expect(text === grown).toBe(true);
});

test("the trimmer frees a new log on the same path before it outgrows the old freed end", async () => {
  const { dir, path } = await tempLog("regentrim");
  let live = 0;
  const trimmer = createPipeLogTrimmer({
    ceilingBytes: 256 * 1024,
    readersOf: () => ({ live: [live], held: [] }),
  });
  await writeFile(path, floodText(4 * MiB));
  live = (await stat(path)).size;
  expect((await trimmer.run([path]))[0]!.outcome).toBe("freed");
  expect(trimmer.freedEnd(path)).toBeGreaterThan(3 * MiB);
  // Made again on the same path, 1 MiB: over the ceiling, under the old record.
  await writeFile(path, floodText(MiB));
  live = (await stat(path)).size;
  const outcome = (await trimmer.run([path]))[0]!;
  expect(outcome.outcome).toBe("freed");
  expect(trimmer.freedEnd(path)).toBeLessThanOrEqual(live);
});
