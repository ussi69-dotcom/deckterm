import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, rmSync, symlinkSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { HOST_READ_KINDS, createHostReadsLedger } from "./host-monitor-reads";
import { MAX_SLOT_FILE_BYTES, SLOT_FILE_WAIT_MS, createSlotFileRead, reservationIn } from "./host-monitor-slot";

// The files here are the test's own, in a temporary folder, or stand-ins; the limit's timer and
// its clock are the test's own too, so that no test waits for them.

const T0 = 1_800_000_000_000;
const NOTHING_SAID = { who: null, job: null, sinceMs: null, untilMs: null, cards: null };
const FREE = { slot: { taken: false as const, readAtMs: T0 }, code: null };

let root: string;
let slot: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "host-slot-"));
  slot = join(root, "slot");
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("what the file says", () => {
  test("its five keys, in any order and any letter case, with blanks around them", () => {
    const said = {
      who: "Lab",
      job: "Batch sizes",
      sinceMs: Date.UTC(2030, 0, 31, 9, 30),
      untilMs: Date.UTC(2030, 0, 31, 18),
      cards: [0, 1],
    };
    const lines = ["who: Lab", "job: Batch sizes", "since: 2030-01-31T09:30:00Z", "until: 2030-01-31T19:00:00+01:00", "cards: 0 1"];
    expect(reservationIn(lines.join("\n"))).toEqual(said);
    expect(reservationIn(lines.toReversed().join("\r\n"))).toEqual(said);
    expect(reservationIn("\uFEFF  WHO :Lab  \nJob:Batch sizes\nSINCE:2030-01-31T09:30:00Z\nUntil: 2030-01-31T18:00Z\ncArDs:\t1,0\n")).toEqual(said);
  });

  test("of a key that comes twice the first counts, also when its value does not fit", () => {
    expect(reservationIn("who: first\nWho: second\ncards: all\ncards: 1")).toEqual({ ...NOTHING_SAID, who: "first" });
  });

  test("a value may have a colon in it; a line without one, or with another key, is ignored", () => {
    expect(reservationIn("job: series 3: warm-up\nwho\npassword: example\n: lab\n\ncards 0 1")).toEqual({
      ...NOTHING_SAID,
      job: "series 3: warm-up",
    });
  });

  test("every sign that ends a line ends the value: nothing of another line is told with it", () => {
    for (const end of ["\r", "\u0085", "\u2028", "\u2029"]) {
      expect(reservationIn(`who: lab${end}password: example${end}cards: 1`)).toEqual({ ...NOTHING_SAID, who: "lab", cards: [1] });
    }
  });

  test("an empty text, and one with none of the keys, say nothing more", () => {
    for (const text of ["", "\n\n", "12345", "who:\njob:   \nsince:\nuntil:\ncards:"]) {
      expect([text, reservationIn(text)]).toEqual([text, NOTHING_SAID]);
    }
  });

  test("a time without its zone, or one that does not exist, is not said, and spoils nothing else", () => {
    for (const time of ["2030-01-31T09:30:00", "2030-01-31", "2030-02-31T09:30:00Z", "2030-01-31T25:00:00Z", "18:00", "1800000000", "soon"]) {
      expect([time, reservationIn(`since: ${time}\nuntil: 2030-01-31T18:00:00Z\nwho: lab`)]).toEqual([
        time,
        { ...NOTHING_SAID, who: "lab", untilMs: Date.UTC(2030, 0, 31, 18) },
      ]);
    }
  });

  test("cards are told ascending and once each; with one part that is no number of a card none is", () => {
    const values: Array<[string, number[] | null]> = [
      ["3", [3]],
      ["10, 2,0", [0, 2, 10]],
      ["1 1  0 ,1", [0, 1]],
      ["999", [999]],
      ["1000", null],
      ["0 1 x", null],
      ["0-3", null],
      ["0, -1", null],
      ["1.5", null],
      [",", null],
      ["0,,2", null],
      ["0 1,", null],
    ];
    for (const [value, cards] of values) {
      expect([value, reservationIn(`cards: ${value}`).cards]).toEqual([value, cards]);
    }
  });

  test("words are cut, and have no control and no direction characters", () => {
    const { who, job } = reservationIn(`who: ${"w".repeat(81)}\njob: ${"\u{1F600}".repeat(161)}`);
    expect([who, job]).toEqual(["w".repeat(80), "\u{1F600}".repeat(160)]);
    expect(reservationIn("who: la\u202Eb\u0007\njob: \u2066\u200B")).toEqual({ ...NOTHING_SAID, who: "lab" });
  });
});

describe("one read", () => {
  const own = { setTimer: () => null, clearTimer: () => {}, clock: () => 0 };
  /** Reads a real path once; the limit is never reached here, however slow the machine is. */
  const read = (path: string) => createSlotFileRead({ path, ...own })(T0);
  const failing = (code: string) => async (): Promise<never> => {
    throw Object.assign(new Error(`${code}: ${slot}`), { code });
  };

  test("a file that is there is a reservation, with what it says, also when it is empty", async () => {
    writeFileSync(slot, "who: lab\ncards: 0 1\n");
    expect(await read(slot)).toEqual({ slot: { taken: true, ...NOTHING_SAID, who: "lab", cards: [0, 1], readAtMs: T0 }, code: null });
    writeFileSync(slot, "");
    expect(await read(slot)).toEqual({ slot: { taken: true, ...NOTHING_SAID, readAtMs: T0 }, code: null });
  });

  test("not there with its folder there: nobody has reserved them, and nothing else says so", async () => {
    expect(await read(slot)).toEqual(FREE);
    expect(await read(join(root, "missing", "slot"))).toEqual({ slot: null, code: "ENOENT" });
    writeFileSync(slot, "");
    expect(await read(join(slot, "deeper"))).toEqual({ slot: null, code: "ENOTDIR" });
  });

  test("a link, a folder and a pipe are not known, and none is waited for", async () => {
    const target = join(root, "target");
    writeFileSync(target, "who: lab\n");
    symlinkSync(target, join(root, "link"));
    symlinkSync(join(root, "nowhere"), join(root, "dangling"));
    mkdirSync(join(root, "folder"));
    expect(Bun.spawnSync(["mkfifo", join(root, "pipe")]).exitCode).toBe(0);
    for (const name of ["link", "dangling", "folder", "pipe"]) {
      expect([name, await read(join(root, name))]).toEqual([name, { slot: null, code: null }]);
    }
  });

  test("what became a pipe or a link after the look at it is not waited for and not followed either", async () => {
    const late = () => createSlotFileRead({ path: slot, ...own, stat: async () => "a plain file" })(T0);
    expect(Bun.spawnSync(["mkfifo", slot]).exitCode).toBe(0);
    expect(await late()).toEqual({ slot: null, code: null });
    unlinkSync(slot);
    writeFileSync(join(root, "target"), "who: lab\n");
    symlinkSync(join(root, "target"), slot);
    expect(await late()).toEqual({ slot: null, code: "ELOOP" });
    // One that went in between is not there.
    unlinkSync(slot);
    expect(await late()).toEqual(FREE);
  });

  test("4 KiB are read, one byte more is not known", async () => {
    expect(MAX_SLOT_FILE_BYTES).toBe(4_096);
    const text = "who: lab\n".padEnd(4_096, "x");
    writeFileSync(slot, text);
    expect((await read(slot))?.slot).toMatchObject({ taken: true, who: "lab" });
    writeFileSync(slot, `${text}x`);
    expect(await read(slot)).toEqual({ slot: null, code: null });
  });

  test("without the permission it is not known, and only the code is told", async () => {
    writeFileSync(slot, "who: lab\n");
    for (const over of [{ stat: failing("EACCES") }, { readFile: failing("EACCES") }]) {
      expect(await createSlotFileRead({ path: slot, ...own, ...over })(T0)).toEqual({ slot: null, code: "EACCES" });
    }
  });

  test("every read is counted as one of its kind, a clear answer as whole and any other as failed", async () => {
    const ledger = createHostReadsLedger({ now: () => T0, clock: () => 0 });
    const readOnce = createSlotFileRead({ path: slot, ledger, ...own });
    await readOnce(T0);
    expect(ledger.of("slot")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    writeFileSync(slot, "");
    await readOnce(T0);
    expect(ledger.of("slot")).toMatchObject({ times: 2, failures: 0, lastOutcome: "whole" });
    rmSync(slot);
    mkdirSync(slot);
    await readOnce(T0);
    expect(ledger.of("slot")).toMatchObject({ times: 3, failures: 1, open: 0, lastOutcome: "failed" });
    expect(HOST_READ_KINDS.filter((kind) => ledger.of(kind).times > 0)).toEqual(["slot"]);
  });

  test("one that hangs is not known after its limit and has no second one beside it; its late answer is dropped", async () => {
    const clock = { ms: 0 };
    const limits: Array<{ ms: number; giveUp: () => void }> = [];
    const answers: Array<PromiseWithResolvers<{ text: string; stamp: string }>> = [];
    const readOnce = createSlotFileRead({
      path: slot,
      stat: async () => "a plain file",
      readFile: () => {
        const answer = Promise.withResolvers<{ text: string; stamp: string }>();
        answers.push(answer);
        return answer.promise;
      },
      setTimer: (giveUp, ms) => limits.push({ ms, giveUp }),
      clearTimer: () => {},
      clock: () => clock.ms,
    });
    /** What waits for an answer that is there already gets it. */
    const settled = async () => {
      for (let turn = 0; turn < 20; turn++) await Promise.resolve();
    };

    const first = readOnce(T0);
    await settled();
    // One is under way, and whoever began it gets what it brings.
    expect(await readOnce(T0 + 1)).toBeNull();
    expect(limits.map(({ ms }) => ms)).toEqual([SLOT_FILE_WAIT_MS]);
    expect(SLOT_FILE_WAIT_MS).toBe(2_000);
    clock.ms = 2_000;
    limits[0]!.giveUp();
    const unknown = { slot: null, code: "ETIMEDOUT" };
    expect(await first).toEqual(unknown);
    clock.ms = 15_000;
    expect(await readOnce(T0 + 15_000)).toEqual(unknown);
    expect(answers).toHaveLength(1);

    answers[0]!.resolve({ text: "who: earlier", stamp: "" });
    await settled();
    const next = readOnce(T0 + 30_000);
    await settled();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve({ text: "who: later", stamp: "" });
    expect((await next)?.slot).toMatchObject({ taken: true, who: "later", readAtMs: T0 + 30_000 });
  });
});
