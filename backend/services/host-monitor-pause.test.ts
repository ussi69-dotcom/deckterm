import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostHold } from "./host-hold";
import {
  HOST_READER_STATE_FILE,
  PAUSE_FILE_WAIT_MS,
  createHostReaderStateFile,
  createPauseFileLook,
  prepareHostPause,
  removeHostReaderState,
  type HostReaderState,
} from "./host-monitor-pause";
import { HOST_READ_KINDS, createHostReadsLedger } from "./host-monitor-reads";

// The answers of the system are the test's own, and so is the limit's timer. Only the last
// test of the looks asks a real folder, a temporary one.

const T0 = 1_800_000_000_000;
const PATH = "/run/example/quiet";

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "host-pause-"));
});
afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

const failing = (code: string) => async (): Promise<never> => {
  throw Object.assign(new Error(`${code}: ${PATH}`), { code });
};
const folder = async () => ({ isDirectory: () => true });
/** What is waiting for an answer that is there already gets it; no time passes for it. */
const settled = async () => {
  for (let turn = 0; turn < 20; turn++) await Promise.resolve();
};

describe("one look", () => {
  /** The paths each question was asked for, the limits that were set, and a clock that only the test moves. */
  function setup({
    lstat = failing("ENOENT"),
    stat = folder,
  }: {
    lstat?: () => Promise<unknown>;
    stat?: () => Promise<{ isDirectory(): boolean }>;
  } = {}) {
    const clock = { ms: 0 };
    const ledger = createHostReadsLedger({ now: () => T0, clock: () => clock.ms });
    const asked = { lstat: [] as string[], stat: [] as string[] };
    const limits: Array<{ ms: number; giveUp: () => void }> = [];
    const cleared: unknown[] = [];
    const look = createPauseFileLook({
      path: PATH,
      ledger,
      lstat: (path) => {
        asked.lstat.push(path);
        return lstat();
      },
      stat: (path) => {
        asked.stat.push(path);
        return stat();
      },
      setTimer: (giveUp, ms) => limits.push({ ms, giveUp }),
      clearTimer: (timer) => cleared.push(timer),
      clock: () => clock.ms,
    });
    return { look, ledger, asked, limits, cleared, clock, count: () => ledger.of("pause-file") };
  }

  test("whatever is there is present, and its folder is not asked", async () => {
    const { look, ledger, asked, limits, cleared, count } = setup({ lstat: async () => ({}) });
    expect(await look()).toEqual({ file: "present", code: null });
    expect(asked).toEqual({ lstat: [PATH], stat: [] });
    expect(count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    // One limit for the whole look, taken back with its answer.
    expect(limits.map(({ ms }) => ms)).toEqual([PAUSE_FILE_WAIT_MS]);
    expect(PAUSE_FILE_WAIT_MS).toBe(2_000);
    expect(cleared).toEqual([1]);
    // It is a read of this one kind.
    expect(HOST_READ_KINDS.filter((kind) => ledger.of(kind).times > 0)).toEqual(["pause-file"]);
  });

  test("nothing there and its folder is: absent, the only clear no", async () => {
    const { look, asked, limits, count } = setup();
    expect(await look()).toEqual({ file: "absent", code: null });
    expect(asked).toEqual({ lstat: [PATH], stat: ["/run/example"] });
    expect(count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    expect(limits).toHaveLength(1);
  });

  test("a folder that is gone, is none or cannot be looked at says nothing about the file", async () => {
    for (const [stat, code] of [
      [failing("ENOENT"), "ENOENT"],
      [failing("EACCES"), "EACCES"],
      [async () => ({ isDirectory: () => false }), "ENOTDIR"],
    ] as const) {
      const { look, count } = setup({ stat });
      expect(await look()).toEqual({ file: "unknown", code });
      expect({ code, ...count() }).toMatchObject({ code, times: 1, failures: 1, open: 0, lastOutcome: "failed" });
    }
  });

  test("any other error is unknown, and its folder is not asked; only a code is told, never a text", async () => {
    for (const code of ["EACCES", "ENOTDIR", "EIO"]) {
      const { look, asked, count } = setup({ lstat: failing(code) });
      expect(await look()).toEqual({ file: "unknown", code });
      expect(asked.stat).toEqual([]);
      expect(count()).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
    }
    for (const odd of [new Error(PATH), Object.assign(new Error(PATH), { code: PATH }), null]) {
      const { look } = setup({
        lstat: async () => {
          throw odd;
        },
      });
      expect(await look()).toEqual({ file: "unknown", code: null });
    }
  });

  test("one that hangs is unknown at its limit and is not repeated before it is back; its late answer is dropped", async () => {
    const answers: Array<PromiseWithResolvers<unknown>> = [];
    const { look, asked, limits, clock, count } = setup({
      lstat: () => {
        const answer = Promise.withResolvers<unknown>();
        answers.push(answer);
        return answer.promise;
      },
    });
    const first = look();
    // Asked in the same turn.
    expect(answers).toHaveLength(1);
    expect(count()).toMatchObject({ times: 0, open: 1 });
    clock.ms = 2_000;
    limits[0]!.giveUp();
    expect(await first).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    expect(count()).toMatchObject({ times: 1, failures: 1, open: 1, totalMs: 2_000, lastOutcome: "failed" });

    // The next ones say the same without asking, and are no reads.
    clock.ms = 7_000;
    expect(await look()).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    expect(await look()).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    expect([answers.length, limits.length]).toEqual([1, 1]);
    expect(count()).toMatchObject({ times: 1, open: 1 });

    // "Not there", but of an earlier time: the folder is not asked any more, and nobody hears it.
    answers[0]!.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await settled();
    expect(asked.stat).toEqual([]);
    expect(count()).toMatchObject({ times: 1, failures: 1, open: 0, totalMs: 2_000, lastOutcome: "failed" });

    // Now the next look decides.
    const next = look();
    expect(answers).toHaveLength(2);
    answers[1]!.resolve({});
    expect(await next).toEqual({ file: "present", code: null });
    expect(count()).toMatchObject({ times: 2, failures: 1, open: 0, failingSinceMs: null, lastOutcome: "whole" });
  });

  test("the limit holds for both questions together: a folder that hangs is unknown too", async () => {
    const answer = Promise.withResolvers<{ isDirectory(): boolean }>();
    const { look, asked, limits, count } = setup({ stat: () => answer.promise });
    const first = look();
    await settled();
    expect(asked.stat).toHaveLength(1);
    expect(limits).toHaveLength(1);
    limits[0]!.giveUp();
    expect(await first).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    answer.resolve({ isDirectory: () => true });
    await settled();
    // The late "absent" was no good read.
    expect(count()).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
  });

  test("an answer that is heard only after the limit is none, also when the limit's timer has not been heard yet", async () => {
    const gone = Object.assign(new Error("gone"), { code: "ENOENT" });
    const file = () => {
      const answer = Promise.withResolvers<unknown>();
      return { ...setup({ lstat: () => answer.promise }), answer };
    };
    // "Not there" in time is the last that counts; at the limit the folder is not asked any more.
    for (const [ms, seen, folders] of [
      [1_999, { file: "absent", code: null }, 1],
      [2_000, { file: "unknown", code: "ETIMEDOUT" }, 0],
    ] as const) {
      const { look, asked, cleared, clock, count, answer } = file();
      const looking = look();
      clock.ms = ms;
      answer.reject(gone);
      expect([ms, await looking]).toEqual([ms, seen]);
      expect(asked.stat).toHaveLength(folders);
      expect(cleared).toEqual([1]);
      expect(count()).toMatchObject({ times: 1, failures: 1 - folders, open: 0 });
    }
    // The limit passes while the folder is asked for.
    const folderAnswer = Promise.withResolvers<{ isDirectory(): boolean }>();
    const late = setup({ stat: () => folderAnswer.promise });
    const looking = late.look();
    await settled();
    expect(late.asked.stat).toHaveLength(1);
    late.clock.ms = 5_000;
    folderAnswer.resolve({ isDirectory: () => true });
    expect(await looking).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    expect(late.count()).toMatchObject({ times: 1, failures: 1, open: 0, lastOutcome: "failed" });
    // The next one has a limit of its own.
    expect(await late.look()).toEqual({ file: "absent", code: null });
  });

  test("whoever asks beside one that is over its limit is told unknown, also before the limit's timer is heard, and it is counted once", async () => {
    const answer = Promise.withResolvers<unknown>();
    const { look, asked, limits, clock, count } = setup({ lstat: () => answer.promise });
    const first = look();
    clock.ms = 1_999;
    expect(await look()).toBeNull();
    clock.ms = 2_000;
    expect(await look()).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    // It is given up at that moment for whoever began it too.
    expect(await first).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    const givenUp = { times: 1, failures: 1, totalMs: 2_000, lastOutcome: "failed" } as const;
    expect(count()).toMatchObject({ ...givenUp, open: 1 });
    clock.ms = 2_300;
    limits[0]!.giveUp();
    expect(await look()).toEqual({ file: "unknown", code: "ETIMEDOUT" });
    expect(count()).toMatchObject({ ...givenUp, open: 1 });
    expect(asked.lstat).toHaveLength(1);

    answer.reject(Object.assign(new Error("gone"), { code: "ENOENT" }));
    await settled();
    expect(asked.stat).toEqual([]);
    expect(count()).toMatchObject({ ...givenUp, open: 0 });
    void look();
    expect(asked.lstat).toHaveLength(2);
  });

  test("beside one that is under way there is no second one, and whoever asks for it learns nothing", async () => {
    const answer = Promise.withResolvers<unknown>();
    const { look, asked, count } = setup({ lstat: () => answer.promise });
    const first = look();
    expect(await look()).toBeNull();
    expect(asked.lstat).toHaveLength(1);
    answer.resolve({});
    expect(await first).toEqual({ file: "present", code: null });
    expect(count()).toMatchObject({ times: 1, open: 0 });
  });

  test("a limit that comes after the answer changes nothing", async () => {
    const { look, limits, count } = setup();
    await look();
    limits[0]!.giveUp();
    expect(count()).toMatchObject({ times: 1, failures: 0, open: 0 });
    expect(await look()).toEqual({ file: "absent", code: null });
  });

  test("a real folder: a file, a folder and a link that leads nowhere are present, and the content is not looked at", async () => {
    // The limit is never reached here, however slow the machine is.
    const look = (path: string) => createPauseFileLook({ path, setTimer: () => null, clearTimer: () => {}, clock: () => 0 })();
    const quiet = join(root, "quiet");
    expect(await look(quiet)).toEqual({ file: "absent", code: null });
    writeFileSync(quiet, "");
    expect(await look(quiet)).toEqual({ file: "present", code: null });
    // Below a file nothing can be.
    expect(await look(join(quiet, "deeper"))).toEqual({ file: "unknown", code: "ENOTDIR" });
    rmSync(quiet);
    mkdirSync(quiet);
    expect(await look(quiet)).toEqual({ file: "present", code: null });
    rmSync(quiet, { recursive: true });
    symlinkSync(join(root, "nowhere"), quiet);
    expect(await look(quiet)).toEqual({ file: "present", code: null });
    expect(await look(join(root, "missing", "quiet"))).toEqual({ file: "unknown", code: "ENOENT" });
  });
});

const ASKED: HostReaderState = {
  pausedByFile: false,
  reader: "stopping",
  quiet: "file",
  file: "present",
  sinceMs: null,
  readerPid: 4711,
  stillOpen: ["card-list"],
  goesOn: ["pause-file", "own-tmux"],
  pid: 4242,
  writtenAtMs: T0,
};
const IN_FORCE: HostReaderState = {
  ...ASKED,
  pausedByFile: true,
  reader: "stopped",
  sinceMs: T0 + 1_000,
  readerPid: null,
  stillOpen: [],
  writtenAtMs: T0 + 1_000,
};

describe("the state file", () => {
  const target = () => join(root, HOST_READER_STATE_FILE);
  const said = (): HostReaderState => JSON.parse(readFileSync(target(), "utf8"));

  test("its exact text, in a file that only its owner reads", () => {
    expect(createHostReaderStateFile(root).write(ASKED)).toEqual({ ok: true });
    expect(HOST_READER_STATE_FILE).toBe("host-monitor-reader.json");
    expect(readFileSync(target(), "utf8")).toBe(
      [
        "{",
        '  "pausedByFile": false,',
        '  "reader": "stopping",',
        '  "quiet": "file",',
        '  "file": "present",',
        '  "sinceMs": null,',
        '  "readerPid": 4711,',
        '  "stillOpen": [',
        '    "card-list"',
        "  ],",
        '  "goesOn": [',
        '    "pause-file",',
        '    "own-tmux"',
        "  ],",
        '  "pid": 4242,',
        `  "writtenAtMs": ${T0}`,
        "}",
        "",
      ].join("\n"),
    );
    expect(statSync(target()).mode & 0o777).toBe(0o600);
  });

  test("is replaced as a whole, also one that others could read, and leaves nothing beside it", () => {
    writeFileSync(target(), "left by an earlier process", { mode: 0o644 });
    const before = statSync(target()).ino;
    const file = createHostReaderStateFile(root);
    expect(file.write(ASKED)).toEqual({ ok: true });
    const between = statSync(target()).ino;
    expect(file.write(IN_FORCE)).toEqual({ ok: true });
    // Another file each time: nobody can read a half of one.
    expect(between).not.toBe(before);
    expect(statSync(target()).ino).not.toBe(between);
    expect(said()).toEqual(IN_FORCE);
    expect(statSync(target()).mode & 0o777).toBe(0o600);
    expect(readdirSync(root)).toEqual([HOST_READER_STATE_FILE]);
  });

  test("is written only when it says something else, the time of writing aside", () => {
    const file = createHostReaderStateFile(root);
    file.write(ASKED);
    expect(file.write({ ...ASKED, writtenAtMs: T0 + 5_000 })).toEqual({ ok: true });
    expect(said().writtenAtMs).toBe(T0);
    expect(file.write({ ...ASKED, stillOpen: [], writtenAtMs: T0 + 6_000 })).toEqual({ ok: true });
    expect(said()).toEqual({ ...ASKED, stillOpen: [], writtenAtMs: T0 + 6_000 });
    // After it was removed the same is something new.
    expect(file.remove()).toBe(true);
    expect(existsSync(target())).toBe(false);
    file.write({ ...ASKED, stillOpen: [], writtenAtMs: T0 + 7_000 });
    expect(said().writtenAtMs).toBe(T0 + 7_000);
  });

  test("has its own fields and nothing else that the caller's object has", () => {
    const more = { ...ASKED, path: PATH, command: "example --key secret" };
    createHostReaderStateFile(root).write(more);
    expect(said()).toEqual(ASKED);
    expect(readFileSync(target(), "utf8")).not.toContain("example");
  });

  test("a write that fails is told by its code alone, and the next one tries again", () => {
    const missing = join(root, "missing");
    const file = createHostReaderStateFile(missing);
    expect(file.write(ASKED)).toEqual({ ok: false, code: "ENOENT" });
    mkdirSync(missing);
    expect(file.write(ASKED)).toEqual({ ok: true });
    expect(existsSync(join(missing, HOST_READER_STATE_FILE))).toBe(true);
  });

  test("one that cannot be replaced leaves no other file behind, and cannot be removed either", () => {
    // A folder of that name: neither a rename nor a removal of a file does anything to it.
    mkdirSync(target());
    const file = createHostReaderStateFile(root);
    const failed = file.write(ASKED);
    expect(failed.ok).toBe(false);
    expect(JSON.stringify(failed)).not.toContain(root);
    expect(readdirSync(root)).toEqual([HOST_READER_STATE_FILE]);
    expect([file.remove(), removeHostReaderState(root)]).toEqual([false, false]);
    rmSync(target(), { recursive: true });
    expect([file.remove(), removeHostReaderState(root)]).toEqual([true, true]);
  });

  test("whoever removes it learns that it is gone, also when there was none", () => {
    writeFileSync(target(), "{}");
    expect(removeHostReaderState(root)).toBe(true);
    expect(existsSync(target())).toBe(false);
    expect(removeHostReaderState(root)).toBe(true);
    expect(removeHostReaderState(join(root, "missing"))).toBe(true);
  });
});

describe("before the server listens", () => {
  const target = () => join(root, HOST_READER_STATE_FILE);

  test("the hold is set only where the monitor will run and a pause file is set; what an earlier process left goes always", () => {
    for (const [monitorOn, pauseFile, why] of [
      [true, PATH, "first-look"],
      [true, null, null],
      [false, PATH, null],
      [false, null, null],
    ] as const) {
      writeFileSync(target(), JSON.stringify(IN_FORCE));
      const hold = createHostHold();
      expect(prepareHostPause(root, monitorOn, pauseFile, hold)).toBe(true);
      expect([monitorOn, pauseFile, hold.why()]).toEqual([monitorOn, pauseFile, why]);
      expect(existsSync(target())).toBe(false);
    }
  });

  test("a state file that cannot be removed is replaced by one that says that no pause is in force", () => {
    for (const [monitorOn, pauseFile, reader] of [
      [true, PATH, "starting"],
      [true, null, "starting"],
      [false, PATH, "none"],
    ] as const) {
      writeFileSync(target(), JSON.stringify(IN_FORCE));
      expect(prepareHostPause(root, monitorOn, pauseFile, createHostHold(), () => false)).toBe(true);
      expect(JSON.parse(readFileSync(target(), "utf8"))).toMatchObject({
        ...{ pausedByFile: false, reader, quiet: null, file: "unknown", sinceMs: null },
        pid: process.pid,
      });
      expect(readFileSync(target(), "utf8")).not.toContain(PATH);
      expect(readdirSync(root)).toEqual([HOST_READER_STATE_FILE]);
    }
  });

  test("a state file that can be neither removed nor replaced is told, and the hold is set all the same", () => {
    mkdirSync(target());
    const hold = createHostHold();
    expect(prepareHostPause(root, true, PATH, hold)).toBe(false);
    expect(hold.why()).toBe("first-look");
  });
});
