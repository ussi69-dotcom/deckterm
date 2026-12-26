import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import { appendFileSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { open, realpath } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHostReadsLedger } from "./host-monitor-reads";
import { createRunRecordsReader, listFolder, readRecordFile, statFile } from "./host-monitor-records";

// The folder here is always one of the test's own with made-up records: no test reads a
// real one.

const T0 = 1_800_000_000_000;
/** A container's id, from a few hex digits. */
const id = (digits: string) => digits.repeat(64).slice(0, 64);
const ID = id("a1");
const run = (container = ID, over: { id?: string; kind?: "container" | "process" } = {}) => ({
  id: `c:${container}`,
  kind: "container" as const,
  ...over,
});

let root: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), "run-records-"));
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** Writes a record; a string is written as it is. */
function put(folder: string, record: object | string): void {
  mkdirSync(join(root, folder), { recursive: true });
  writeFileSync(join(root, folder, "run.json"), typeof record === "string" ? record : JSON.stringify(record));
}
const remove = (path: string) => rmSync(join(root, path), { recursive: true });
const FINAL = { state: "final", valid: true, container_id: ID };

type Options = Parameters<typeof createRunRecordsReader>[0];
function reader(over: Partial<Options> = {}) {
  const at = { ms: T0 };
  const timers = new Map<number, { fn: () => void; ms: number }>();
  let next = 0;
  const records = createRunRecordsReader({
    root,
    now: () => at.ms,
    setTimer: (fn, ms) => {
      timers.set(++next, { fn, ms });
      return next;
    },
    clearTimer: (timer) => void timers.delete(timer as number),
    ...over,
  });
  return {
    at,
    timers,
    records,
    labelOf: (container = ID) => records.recordOf(run(container))?.label ?? null,
    /** Lets everything that waits run into its limit until the pass has ended. */
    async giveUp(reading: Promise<void>): Promise<void> {
      let done = false;
      void reading.then(() => (done = true));
      while (!done) {
        await Bun.sleep(5);
        for (const [timer, { fn }] of [...timers]) {
          timers.delete(timer);
          fn();
        }
      }
    },
  };
}
/** A reader that has read once. */
async function readOnce(over: Partial<Options> = {}) {
  const h = reader(over);
  await h.records.read();
  return h;
}
/** The one record of the folder as it is told. */
async function told(record: object) {
  put("one", { ...FINAL, ...record });
  return (await readOnce()).records.recordOf(run());
}
/** Every read of the disk, by its path below the folder. */
function watched(over: Partial<Options> = {}) {
  const asked: string[] = [];
  const spy = <A extends unknown[], R>(what: string, work: (path: string, ...rest: A) => R) => (path: string, ...rest: A) => {
    asked.push(`${what} ${path.slice(root.length + 1)}`.trim());
    return work(path, ...rest);
  };
  const take = () => asked.splice(0).sort();
  const wrapped = {
    listFolder: spy("list", over.listFolder ?? listFolder),
    statFile: spy("stat", over.statFile ?? statFile),
    readFile: spy("read", over.readFile ?? readRecordFile),
  };
  return { ...reader({ ...over, ...wrapped }), take };
}

describe("where records are found", () => {
  test("one, two and three folders down, and no deeper", async () => {
    for (const [folder, digits] of [["one", "1a"], ["a/two", "2a"], ["a/b/three", "3a"], ["a/b/c/four", "4a"]] as const) {
      put(folder, { ...FINAL, label: folder, container_id: id(digits) });
    }
    const { labelOf, records } = await readOnce();
    expect(["1a", "2a", "3a", "4a"].map((digits) => labelOf(id(digits)))).toEqual(["one", "a/two", "a/b/three", null]);
    // What lies deeper is not meant to be read.
    expect(records.state()).toEqual({ readAtS: T0 / 1000, incomplete: false });
  });

  test("a record's folder is not searched further, and no other file of it is opened", async () => {
    put("one", { ...FINAL, label: "outer" });
    put("one/inner", { ...FINAL, label: "inner", container_id: id("b2") });
    writeFileSync(join(root, "one/notes.json"), "{}");
    const h = watched();
    await h.records.read();
    expect([h.labelOf(), h.labelOf(id("b2"))]).toEqual(["outer", null]);
    expect(h.take()).toEqual(["list", "list one", "read one/run.json"]);
  });

  test("the named folder may be a record's folder itself", async () => {
    put(".", { ...FINAL, label: "only" });
    const h = await readOnce();
    expect(h.labelOf()).toBe("only");
    remove("run.json");
    await h.records.read();
    expect(h.labelOf()).toBeNull();
  });

  test("no link is followed: neither a folder nor a record", async () => {
    const outside = mkdtempSync(join(tmpdir(), "run-records-outside-"));
    try {
      mkdirSync(join(outside, "run"));
      writeFileSync(join(outside, "run/run.json"), JSON.stringify({ ...FINAL, label: "outside" }));
      symlinkSync(outside, join(root, "linked"));
      symlinkSync(join(outside, "run"), join(root, "latest"));
      mkdirSync(join(root, "one"));
      symlinkSync(join(outside, "run/run.json"), join(root, "one/run.json"));
      const { labelOf, records } = await readOnce();
      expect(labelOf()).toBeNull();
      expect(records.state().incomplete).toBe(false);
      // A record that becomes a link between the look at its folder and its read.
      const late = await readOnce({ listFolder: async (path) => (path === root ? [{ name: "one", kind: "folder" }] : [{ name: "run.json", kind: "file" }]) });
      expect(late.labelOf()).toBeNull();
      expect(late.records.state().incomplete).toBe(true);
    } finally {
      rmSync(outside, { recursive: true });
    }
  });

  test("a folder that becomes a link behind the list that named it is skipped like a link", async () => {
    // Its path begins like that of the named folder.
    const outside = mkdtempSync(`${root}-outside-`);
    try {
      mkdirSync(join(outside, "run"));
      writeFileSync(join(outside, "run/run.json"), JSON.stringify({ ...FINAL, label: "outside" }));
      symlinkSync(join(outside, "run"), join(root, "one"));
      symlinkSync(outside, join(root, "deep"));
      put("near", { ...FINAL, label: "near", container_id: id("b2") });
      const swapped = ["one", "deep", "near"].map((name) => ({ name, kind: "folder" as const }));
      const h = watched({ listFolder: async (path) => (path === root ? swapped : listFolder(path)) });
      await h.records.read();
      expect([h.labelOf(), h.labelOf(id("b2")), h.records.state().incomplete]).toEqual([null, "near", false]);
      expect(h.take().filter((each) => each.startsWith("read"))).toEqual(["read near/run.json"]);
    } finally {
      rmSync(outside, { recursive: true });
    }
  });

  test("the named folder itself may be a link", async () => {
    put("a/one", { ...FINAL, label: "one" });
    symlinkSync(join(root, "a"), join(root, "link"));
    symlinkSync(join(root, "a/one"), join(root, "link-to-record"));
    for (const name of ["link", "link-to-record"]) {
      const { labelOf, records } = await readOnce({ root: join(root, name) });
      expect([name, labelOf(), records.state().incomplete]).toEqual([name, "one", false]);
    }
  });

  test("a folder called run.json is no record", async () => {
    mkdirSync(join(root, "one/run.json"), { recursive: true });
    const { labelOf, records } = await readOnce();
    expect([labelOf(), records.state().incomplete]).toEqual([null, false]);
  });

  test("a named folder that is missing gives nothing and says so, and is read when it is there", async () => {
    const h = await readOnce({ root: join(root, "later") });
    expect(h.records.state()).toEqual({ readAtS: T0 / 1000, incomplete: true });
    put("later/one", { ...FINAL, label: "here" });
    h.at.ms += 60_500;
    await h.records.read();
    expect(h.labelOf()).toBe("here");
    expect(h.records.state()).toEqual({ readAtS: T0 / 1000 + 60, incomplete: false });
    remove("later");
    await h.records.read();
    expect(h.labelOf()).toBeNull();
    expect(h.records.state().incomplete).toBe(true);
  });

  test("before the first pass nothing is known", () => {
    expect(reader().records.state()).toEqual({ readAtS: null, incomplete: false });
  });
});

describe("what is read again", () => {
  test("a final record once, also when its file changes; it is forgotten when its folder is gone", async () => {
    put("a/one", { ...FINAL, label: "first" });
    const h = watched();
    await h.records.read();
    expect(h.take()).toEqual(["list", "list a", "list a/one", "read a/one/run.json"]);
    put("a/one", { ...FINAL, label: "changed later" });
    await h.records.read();
    expect(h.take()).toEqual(["list", "list a"]);
    expect(h.labelOf()).toBe("first");
    remove("a/one");
    await h.records.read();
    expect(h.labelOf()).toBeNull();
    put("a/one", { ...FINAL, label: "new" });
    await h.records.read();
    expect(h.labelOf()).toBe("new");
    // With the folder above it goes too.
    remove("a");
    await h.records.read();
    expect(h.labelOf()).toBeNull();
    expect(h.records.state().incomplete).toBe(false);
  });

  test("one that is not final is looked at every time, and read only when it changed", async () => {
    put("one", { container_id: ID, state: "running", label: "one" });
    const h = watched();
    await h.records.read();
    expect(h.records.recordOf(run())).toMatchObject({ label: "one", final: false, valid: null });
    expect(h.take()).toEqual(["list", "list one", "read one/run.json"]);
    await h.records.read();
    expect(h.take()).toEqual(["list", "stat one/run.json"]);
    // The same length, so only its time says it.
    await Bun.sleep(20);
    put("one", { container_id: ID, state: "running", label: "two" });
    await h.records.read();
    expect(h.take()).toEqual(["list", "read one/run.json", "stat one/run.json"]);
    expect(h.labelOf()).toBe("two");
    put("one", { ...FINAL, label: "three" });
    await h.records.read();
    expect(h.records.recordOf(run())).toMatchObject({ label: "three", final: true });
    h.take();
    await h.records.read();
    expect(h.take()).toEqual(["list"]);
  });

  test("one that is not final and whose file is gone is forgotten, and its folder searched", async () => {
    put("one", { container_id: ID, label: "one" });
    const h = await readOnce();
    remove("one/run.json");
    put("one/inner", { ...FINAL, label: "inner" });
    await h.records.read();
    expect(h.labelOf()).toBe("inner");
    expect(h.records.state().incomplete).toBe(false);
  });

  test("a file that does not parse is skipped, said, and tried again", async () => {
    for (const text of ['{"label": "ha', "", "[]", "null", "7"]) {
      put("one", text);
      put("two", { ...FINAL, label: "two", container_id: id("b2") });
      const h = await readOnce();
      expect([text, h.labelOf(), h.labelOf(id("b2")), h.records.state().incomplete]).toEqual([text, null, "two", true]);
      put("one", { ...FINAL, label: "whole" });
      await h.records.read();
      expect([h.labelOf(), h.records.state().incomplete]).toEqual(["whole", false]);
    }
  });

  test("what was known stays while it cannot be read, a record or a whole folder", async () => {
    put("a/one", { container_id: ID, label: "one" });
    let refused = "";
    const h = watched({ listFolder: async (path) => (path.endsWith(refused || "\0") ? Promise.reject(new Error("refused")) : listFolder(path)) });
    await h.records.read();
    put("a/one", '{"label": "tw');
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["one", true]);
    // Two changes in the same instant could not be told apart.
    await Bun.sleep(20);
    put("a/one", { container_id: ID, label: "two" });
    refused = "/a";
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["one", true]);
    refused = "";
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["two", false]);
  });

  test("a file that grew while it was read is no whole record, also when what came parses", async () => {
    put("one", { ...FINAL, label: "one" });
    const some = await open(join(root, "one/run.json"));
    await some.close();
    const handles = Object.getPrototypeOf(some) as typeof some;
    const look = handles.stat;
    const grow = spyOn(handles, "stat").mockImplementation(async function (this: typeof some) {
      const stat = await look.call(this);
      appendFileSync(join(root, "one/run.json"), "\n");
      return stat;
    } as typeof look);
    const h = reader();
    try {
      await h.records.read();
      expect(grow).toHaveBeenCalledTimes(1);
    } finally {
      grow.mockRestore();
    }
    expect([h.labelOf(), h.records.state().incomplete]).toEqual([null, true]);
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["one", false]);
  });

  test("a named folder that is a record's folder keeps an unfinished record while its file cannot be looked at", async () => {
    let refused = false;
    const refuse = <T>(work: (path: string) => Promise<T>) => async (path: string) => {
      if (refused) throw new Error("refused");
      return work(path);
    };
    for (const [state, label] of [["running", "only"], ["final", null]] as const) {
      put(".", { ...FINAL, state, label: "only" });
      refused = false;
      const h = await readOnce({ listFolder: refuse(listFolder), statFile: refuse(statFile) });
      expect([state, h.labelOf(), h.records.state().incomplete]).toEqual([state, "only", false]);
      refused = true;
      await h.records.read();
      expect([state, h.labelOf(), h.records.state().incomplete]).toEqual([state, label, true]);
    }
  });

  test("a file larger than 256 KiB is skipped and said; one of exactly that is read", async () => {
    const base = JSON.stringify({ ...FINAL, label: "large", note: "" });
    const sized = (bytes: number) => base.replace('"note":""', `"note":"${"x".repeat(bytes - base.length)}"`);
    put("one", sized(256 * 1024));
    const h = await readOnce();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["large", false]);
    remove("one");
    put("two", sized(256 * 1024 + 1));
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual([null, true]);
  });
});

describe("the bounds", () => {
  test("of more than 2,000 records those that started last are kept, and none is read twice for that", async () => {
    const place = (i: number) => id((0xa0000 + i).toString(16));
    // The names say nothing of the time.
    for (let i = 0; i < 2_002; i++) {
      put(`run-${(i * 5) % 2_002}`, { ...FINAL, label: String(i), container_id: place(i), started_at: new Date(T0 + i * 1_000).toISOString() });
    }
    const h = watched();
    await h.records.read();
    expect([0, 1, 2, 2_001].map((i) => h.labelOf(place(i)))).toEqual([null, null, "2", "2001"]);
    expect(h.records.state().incomplete).toBe(true);
    h.take();
    await h.records.read();
    expect(h.take()).toEqual(["list"]);
    expect(h.records.state().incomplete).toBe(true);
    // With places free, those that were left out come back.
    for (const i of [2_000, 2_001]) remove(`run-${(i * 5) % 2_002}`);
    await h.records.read();
    await h.records.read();
    expect([0, 1, 2, 2_001].map((i) => h.labelOf(place(i)))).toEqual(["0", "1", "2", null]);
    expect(h.records.state().incomplete).toBe(false);
  }, 30_000);

  test("times that cannot be right push no other record out, and a record with one is still joined while there is room", async () => {
    const place = (i: number) => id((0xa0000 + i).toString(16));
    const wrong = [
      { started_at: "2099-01-01T00:00:00Z" },
      { started_at: "2099-01-01T00:00:00Z", ended_at: new Date(T0).toISOString() },
    ];
    for (let i = 0; i < 2_000; i++) put(`run-${i}`, { ...FINAL, label: "wrong", container_id: place(i), ...wrong[i % wrong.length] });
    // The last by the order of names too.
    put("a-real-one", { ...FINAL, label: "real", started_at: new Date(T0 - 86_400_000).toISOString() });
    const h = await readOnce();
    expect(h.labelOf()).toBe("real");
    expect(h.records.recordedIn(0, T0 / 1000).map(({ record }) => record.label)).toEqual(["real"]);
    expect(Array.from({ length: 2_000 }, (_, i) => h.labelOf(place(i))).filter((label) => label === "wrong")).toHaveLength(1_999);
    expect(h.records.state().incomplete).toBe(true);
  }, 30_000);

  test("at most 4,000 folders are looked at in a pass, the last by name first", async () => {
    for (let i = 1; i < 4_000; i++) mkdirSync(join(root, `f${String(i).padStart(4, "0")}`));
    put("f0000", { ...FINAL, label: "too many" });
    const h = await readOnce();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual([null, true]);
    remove("f0001");
    await h.records.read();
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["too many", false]);
  }, 30_000);

  test("of folders with very many others the last by name are looked at, within the bound of the pass", async () => {
    const many = Array.from({ length: 300_000 }, (_, i) => ({ name: `f${String(i).padStart(6, "0")}`, kind: "folder" as const }));
    put("h/f299999", { ...FINAL, label: "last" });
    const above = [..."abcdefgh"];
    const h = watched({
      listFolder: async (path) => {
        const folder = path.slice(root.length + 1);
        if (folder === "") return above.map((name) => ({ name, kind: "folder" }));
        if (above.includes(folder)) return many;
        return folder === "h/f299999" ? listFolder(path) : [];
      },
    });
    expect(await h.records.read().then(() => "read", () => "failed")).toBe("read");
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["last", true]);
    const lists = h.take().filter((each) => each.startsWith("list"));
    expect([lists.length, lists[8], lists[9], lists.at(-1)]).toEqual([4_000, "list h", "list h/f296009", "list h/f299999"]);
  }, 30_000);

  test("a pass that fails keeps what was known and says that something is missing", async () => {
    put("one", { ...FINAL, label: "one" });
    let broken = false;
    const h = await readOnce({
      now: () => {
        if (broken) throw new Error("broken");
        return T0;
      },
    });
    expect(h.records.state()).toEqual({ readAtS: T0 / 1000, incomplete: false });
    broken = true;
    expect(await h.records.read().then(() => "read", () => "failed")).toBe("failed");
    expect([h.labelOf(), h.records.state()]).toEqual(["one", { readAtS: T0 / 1000, incomplete: true }]);
    broken = false;
    await h.records.read();
    expect(h.records.state().incomplete).toBe(false);
  });

  test("the look at where a folder really lies is given up like every read", async () => {
    put("one", { ...FINAL, label: "one" });
    put("two", { ...FINAL, label: "two", container_id: id("b2") });
    let release = () => {};
    let asked = 0;
    const h = reader({
      realPath: async (path) => {
        if (path.endsWith("/one") && asked++ === 0) await new Promise<void>((resolve) => (release = resolve));
        return realpath(path);
      },
    });
    const reading = h.records.read();
    for (let i = 0; i < 400 && (asked === 0 || h.timers.size !== 1); i++) await Bun.sleep(5);
    expect([asked, ...[...h.timers.values()].map(({ ms }) => ms)]).toEqual([1, 2_000]);
    await h.giveUp(reading);
    expect([h.labelOf(), h.labelOf(id("b2")), h.records.state().incomplete]).toEqual([null, "two", true]);
    release();
    // How soon the released look has come back depends on the machine.
    for (let i = 0; i < 400 && (i === 0 || h.records.state().incomplete); i++) {
      await Bun.sleep(5);
      await h.records.read();
    }
    expect([h.labelOf(), h.records.state().incomplete]).toEqual(["one", false]);
    const refused = await readOnce({ realPath: () => Promise.reject(new Error("refused")) });
    expect([refused.labelOf(), refused.records.state().incomplete]).toEqual([null, true]);
  });

  test("a read that hangs is given up after two seconds, alone, and not asked again before it came back, by no reader", async () => {
    put("one", { ...FINAL, label: "one" });
    put("two", { ...FINAL, label: "two", container_id: id("b2") });
    let release = () => {};
    let opened = 0;
    const over: Partial<Options> = {
      readFile: async (path, maxBytes) => {
        if (path.endsWith("one/run.json") && opened++ === 0) await new Promise<void>((resolve) => (release = resolve));
        return readRecordFile(path, maxBytes);
      },
    };
    const h = reader(over);
    const reading = h.records.read();
    while (opened === 0 || h.timers.size !== 1) await Bun.sleep(1);
    expect([...h.timers.values()].map(({ ms }) => ms)).toEqual([2_000]);
    await h.giveUp(reading);
    expect([h.labelOf(), h.labelOf(id("b2")), h.records.state().incomplete]).toEqual([null, "two", true]);
    await h.records.read();
    const other = reader(over);
    await other.records.read();
    expect([opened, h.timers.size, other.labelOf(), other.records.state().incomplete]).toEqual([1, 0, null, true]);
    release();
    await Bun.sleep(5);
    await h.records.read();
    expect([opened, h.labelOf(), h.records.state().incomplete]).toEqual([2, "one", false]);
  });

  test("a named folder that hangs gives nothing", async () => {
    let release = () => {};
    const h = reader({ listFolder: () => new Promise((resolve) => (release = () => resolve([]))) });
    await h.giveUp(h.records.read());
    expect(h.records.state()).toEqual({ readAtS: T0 / 1000, incomplete: true });
    release();
  });

  test("one pass at a time; one that is ended reads nothing more and changes nothing", async () => {
    put("a/one", { ...FINAL, label: "one" });
    const h = watched();
    await Promise.all([h.records.read(), h.records.read()]);
    expect(h.take()).toEqual(["list", "list a", "list a/one", "read a/one/run.json"]);
    remove("a/one");
    put("a/two", { ...FINAL, label: "two" });
    h.at.ms += 60_000;
    const reading = h.records.read();
    h.records.end();
    await reading;
    expect(h.take()).toEqual(["list"]);
    expect([h.labelOf(), h.records.state()]).toEqual(["one", { readAtS: T0 / 1000, incomplete: false }]);
    await h.records.read();
    expect(h.labelOf()).toBe("two");
  });
});

describe("what is counted", () => {
  test("one read for each pass, however many files it opens", async () => {
    const ledger = createHostReadsLedger();
    put("one", { ...FINAL });
    put("two", { ...FINAL, container_id: id("b2") });
    const h = reader({ ledger });
    // The second call waits for the pass of the first.
    await Promise.all([h.records.read(), h.records.read()]);
    expect(ledger.of("records")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    put("three", "{broken");
    await h.records.read();
    expect(ledger.of("records")).toMatchObject({ times: 2, failures: 0, lastOutcome: "part" });
  });

  test("a named folder that is not there is missing, and one that cannot be listed is a failure", async () => {
    const ledger = createHostReadsLedger();
    await readOnce({ ledger, root: join(root, "later") });
    expect(ledger.of("records")).toMatchObject({ times: 1, failures: 0, lastOutcome: "missing" });
    await readOnce({ ledger, listFolder: () => Promise.reject(new Error("refused")) });
    expect(ledger.of("records")).toMatchObject({ times: 2, failures: 1, lastOutcome: "failed" });
  });

  test("a pass that throws is a failure", async () => {
    const ledger = createHostReadsLedger();
    let first = true;
    const h = reader({
      ledger,
      now: () => {
        if (first) return T0;
        throw new Error("no time");
      },
    });
    await h.records.read();
    first = false;
    await expect(h.records.read()).rejects.toThrow("no time");
    expect(ledger.of("records")).toMatchObject({ times: 2, failures: 1, open: 0 });
  });

  test("a pass that is told to end is no failure, and is open until its last answer came", async () => {
    const ledger = createHostReadsLedger();
    let release: (entries: []) => void = () => {};
    const h = reader({ ledger, listFolder: () => new Promise((resolve) => (release = resolve)) });
    const reading = h.records.read();
    await Bun.sleep(1);
    h.records.end();
    expect(ledger.of("records")).toMatchObject({ times: 0, open: 1 });
    release([]);
    await reading;
    expect(ledger.of("records")).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "part" });
  });

  test("a pass of which one file hangs is counted when it returns, and stays open until that file has come back", async () => {
    const ledger = createHostReadsLedger();
    const records = () => ledger.of("records");
    put("one", { ...FINAL });
    put("two", { ...FINAL, container_id: id("b2") });
    let release = () => {};
    let opened = 0;
    const h = reader({
      ledger,
      readFile: async (path, maxBytes) => {
        if (path.endsWith("one/run.json") && opened++ === 0) await new Promise<void>((resolve) => (release = resolve));
        return readRecordFile(path, maxBytes);
      },
    });
    const reading = h.records.read();
    while (opened === 0 || h.timers.size !== 1) await Bun.sleep(1);
    await h.giveUp(reading);
    expect(records()).toMatchObject({ times: 1, failures: 0, open: 1, lastOutcome: "part" });
    // The next pass does not ask for that file, and ends by itself; an end of the reading changes nothing.
    await h.records.read();
    h.records.end();
    expect(records()).toMatchObject({ times: 2, failures: 0, open: 1 });
    release();
    for (let i = 0; i < 400 && records().open > 0; i++) await Bun.sleep(5);
    expect(records()).toMatchObject({ times: 2, failures: 0, open: 0 });
  });
});

describe("what is told of a record", () => {
  test("every key that is read, and nothing else of the file", async () => {
    const record = await told({
      label: "16-02",
      kind: "measured",
      valid: false,
      why: ["too few requests"],
      marks: ["one retry"],
      started_at: "2030-01-01T10:00:00Z",
      ended_at: "2030-01-01T10:20:00Z",
      numbers: { tokens_per_s: 1234.5, first_token_s: 0.25 },
      axis: "batch-size",
      value: 16,
      command: ["example", "--api-key", "PRIVATE"],
    });
    expect(record).toEqual({
      label: "16-02",
      kind: "measured",
      final: true,
      valid: false,
      why: ["too few requests"],
      marks: ["one retry"],
      axis: "batch-size",
      value: "16",
      reference: false,
      numbers: [{ name: "tokens_per_s", value: 1234.5 }, { name: "first_token_s", value: 0.25 }],
    });
  });

  test("a record that says nothing but its container", async () => {
    put("one", { container_id: ID });
    expect((await readOnce()).records.recordOf(run())).toEqual({
      label: null, kind: null, final: false, valid: null, why: [], marks: [], axis: null, value: null, reference: false, numbers: [],
    });
  });

  test("words are cleaned and cut; what is no text is not told", async () => {
    const long = "x".repeat(200);
    expect(await told({ label: long, kind: long, axis: long, value: long, why: [long, "b", "c", "d"], marks: [long, "b", "c", "d"] })).toMatchObject({
      label: "x".repeat(80),
      kind: "x".repeat(24),
      axis: "x".repeat(60),
      value: "x".repeat(60),
      why: ["x".repeat(160), "b", "c"],
      marks: ["x".repeat(160), "b", "c"],
    });
    expect(await told({ label: " a\u0000\u001b[31m\u202eb\n ", kind: "\u0007", axis: "<b>", value: "\u2028", why: ["\t", 7, null, "ok"], marks: "text" })).toMatchObject({
      label: "a[31mb", kind: null, axis: "<b>", value: null, why: ["ok"], marks: [],
    });
    // Cut between characters, not within one.
    expect((await told({ label: "\u{1f600}".repeat(81) }))!.label).toBe("\u{1f600}".repeat(80));
    expect(await told({ label: 7, kind: ["measured"], state: true, valid: "yes", axis: {}, why: { a: "b" } })).toMatchObject({
      label: null, kind: null, final: false, valid: null, axis: null, why: [],
    });
  });

  test("a number has a plain name and is finite and not over 1e15 in size; twelve at most, in the record's order", async () => {
    const numbers = { "9lives": 1, "two words": 2, "<b>": 3, "": 4, [`a${"b".repeat(40)}`]: 5, text: "6", none: null, yes: true, [`a${"b".repeat(39)}`]: 7, zero: 0, "p95.first-token_s": -1.5 };
    expect((await told({ numbers }))!.numbers).toEqual([
      { name: `a${"b".repeat(39)}`, value: 7 }, { name: "zero", value: 0 }, { name: "p95.first-token_s", value: -1.5 },
    ]);
    put("one", `{"container_id":"${ID}","numbers":{"huge":1e999,"fine":1}}`);
    expect((await readOnce()).records.recordOf(run())!.numbers).toEqual([{ name: "fine", value: 1 }]);
    // Of a size that no figure has: left out as well, on both sides of zero.
    expect((await told({ numbers: { over: 1.1e15, under: -1.1e15, most: 1e15, least: -1e15, tiny: 1e-20 } }))!.numbers).toEqual([
      { name: "most", value: 1e15 }, { name: "least", value: -1e15 }, { name: "tiny", value: 1e-20 },
    ]);
    const many = Object.fromEntries(Array.from({ length: 14 }, (_, i) => [`n${i}`, i]));
    expect((await told({ numbers: many }))!.numbers.map(({ name }) => name)).toEqual(Array.from({ length: 12 }, (_, i) => `n${i}`));
    expect((await told({ numbers: [1, 2] }))!.numbers).toEqual([]);
  });

  test("the reference: a change that is null, or reference true, and only with an axis", async () => {
    for (const [over, reference] of [
      [{ axis: "batch-size", change: null }, true],
      [{ axis: "batch-size", reference: true }, true],
      [{ axis: "batch-size" }, false],
      [{ axis: "batch-size", change: { "batch-size": 16 } }, false],
      [{ axis: "batch-size", reference: "true" }, false],
      [{ change: null }, false],
      [{ reference: true }, false],
      [{ axis: "\u0000", change: null, reference: true }, false],
    ] as const) {
      expect([over, (await told(over))!.reference]).toEqual([over, reference]);
    }
    expect((await told({ value: "16" }))!.value).toBeNull();
    expect((await told({ axis: "ratio", value: 0.5 }))!.value).toBe("0.5");
    expect((await told({ axis: "ratio", value: true }))!.value).toBeNull();
  });
});

describe("the records of a range", () => {
  const S0 = T0 / 1000;
  const HOUR_S = 3_600;
  /** So many seconds from now as a harness writes it. */
  const iso = (s: number) => new Date(T0 + s * 1_000).toISOString();
  const timesIn = async (times: object, fromS = 0, toS = S0 + 10 * 86_400) => {
    put("one", { ...FINAL, ...times });
    return (await readOnce()).records.recordedIn(fromS, toS).map(({ startedAtS, endedAtS }) => [startedAtS, endedAtS]);
  };

  test("each with an id, its times, its container and what is told of it", async () => {
    put("one", { ...FINAL, label: "one", started_at: iso(-600), ended_at: iso(-60), command: ["PRIVATE"] });
    const { records } = await readOnce();
    expect(records.recordedIn(S0 - HOUR_S, S0)).toEqual([
      { id: "r:c:a1a1a1a1a1a1", startedAtS: S0 - 600, endedAtS: S0 - 60, container: "a1a1a1a1a1a1", record: records.recordOf(run())! },
    ]);
    expect(reader().records.recordedIn(0, S0)).toEqual([]);
  });

  test("a start and an end, only one of them, or a time that cannot be right", async () => {
    expect(await timesIn({ started_at: iso(-600), ended_at: iso(-60) })).toEqual([[S0 - 600, S0 - 60]]);
    expect(await timesIn({ started_at: iso(-600), ended_at: iso(-600) })).toEqual([[S0 - 600, S0 - 600]]);
    expect(await timesIn({ started_at: iso(-600) })).toEqual([[S0 - 600, null]]);
    expect(await timesIn({ ended_at: iso(-60) })).toEqual([[null, S0 - 60]]);
    // As other languages write it.
    expect(await timesIn({ started_at: "2027-01-15T08:50:00.123456+01:00" })).toEqual([[S0 - 600, null]]);
    const wrong = ["yesterday", "2027-01-15", "2027-01-15T07:50:00Z or so", "2027-13-15T07:50:00Z", T0 - 600_000, "", null];
    for (const each of wrong) {
      expect([each, await timesIn({ started_at: each, ended_at: iso(-60) })]).toEqual([each, [[null, S0 - 60]]]);
      expect([each, await timesIn({ started_at: iso(-600), ended_at: each })]).toEqual([each, [[S0 - 600, null]]]);
    }
    // Too early or too far ahead, but in the right order.
    expect(await timesIn({ started_at: "1999-12-31T23:59:59Z", ended_at: iso(-60) })).toEqual([[null, S0 - 60]]);
    expect(await timesIn({ started_at: iso(-600), ended_at: iso(86_401) })).toEqual([[S0 - 600, null]]);
    expect(await timesIn({ started_at: "2000-01-01T00:00:00Z", ended_at: iso(86_400) })).toEqual([[946_684_800, S0 + 86_400]]);
  });

  test("a day that does not exist is no time, and not the day after", async () => {
    for (const each of ["2026-02-29T10:00:00Z", "2026-02-31T10:00:00Z", "2026-04-31T10:00:00+02:00", "2026-01-00T10:00:00Z"]) {
      expect([each, await timesIn({ started_at: each })]).toEqual([each, []]);
    }
    expect(await timesIn({ started_at: "2024-02-29T23:30:00-01:00" })).toEqual([[Date.UTC(2024, 2, 1, 0, 30) / 1000, null]]);
  });

  test("a time says its zone, as Z or as hours and minutes; any other is no time", async () => {
    for (const zone of ["Z", "+00:00", "-00:00"]) {
      expect([zone, await timesIn({ started_at: `2027-01-15T07:50:00${zone}` })]).toEqual([zone, [[S0 - 600, null]]]);
    }
    expect(await timesIn({ started_at: "2027-01-15T03:20:00-04:30" })).toEqual([[S0 - 600, null]]);
    for (const zone of ["", "+02", "+0200", "z", " UTC", "+99:00"]) {
      expect([zone, await timesIn({ started_at: `2027-01-15T07:50:00${zone}` })]).toEqual([zone, []]);
    }
  });

  test("without any time that can be right it is in no range, also when its end lies before its start", async () => {
    const reversed = [
      { started_at: iso(-60), ended_at: iso(-600) },
      // Also when one of the two would not be told anyway.
      { started_at: iso(-600), ended_at: "1999-12-31T23:59:59Z" },
      { started_at: iso(86_401), ended_at: iso(-60) },
    ];
    for (const times of [{}, { started_at: "yesterday" }, ...reversed]) {
      expect([times, await timesIn(times)]).toEqual([times, []]);
      // It is known all the same.
      expect((await readOnce()).records.recordOf(run())).not.toBeNull();
    }
  });

  test("one that overlaps the range is in it, one with a single time as a moment", async () => {
    const both = { started_at: iso(-600), ended_at: iso(-300) };
    for (const [times, from, to, there] of [
      [both, -400, 0, true],
      [both, -900, -500, true],
      [both, -500, -400, true],
      [both, -300, 0, true],
      [both, -299, 0, false],
      [both, -900, -600, true],
      [both, -900, -601, false],
      [{ started_at: iso(-600) }, -600, 0, true],
      [{ started_at: iso(-600) }, -599, 0, false],
      [{ ended_at: iso(-300) }, -900, -300, true],
      [{ ended_at: iso(-300) }, -900, -301, false],
    ] as const) {
      expect([times, from, to, (await timesIn(times, S0 + from, S0 + to)).length === 1]).toEqual([times, from, to, there]);
    }
  });

  test("the newest first, whatever the folders are called", async () => {
    for (const [folder, digits, times] of [
      ["a", "1a", { started_at: iso(-300) }],
      ["b", "2a", { started_at: iso(-900), ended_at: iso(-10) }],
      ["c", "3a", { ended_at: iso(-600) }],
    ] as const) put(folder, { ...FINAL, container_id: id(digits), ...times });
    const { records } = await readOnce();
    expect(records.recordedIn(S0 - HOUR_S, S0).map(({ container }) => container?.slice(0, 2))).toEqual(["1a", "3a", "2a"]);
  });

  test("a record without a container has an id of its own that does not change and names no folder", async () => {
    const bare = { state: "final", started_at: iso(-600) };
    put("series/first", bare);
    put("series/second", bare);
    const h = await readOnce();
    const idsOf = ({ records }: typeof h) => records.recordedIn(S0 - HOUR_S, S0).map((each) => each.id).sort();
    const ids = idsOf(h);
    expect(ids).toEqual([expect.stringMatching(/^r:p:[0-9a-f]{12}$/), expect.stringMatching(/^r:p:[0-9a-f]{12}$/)]);
    expect(ids[0]).not.toBe(ids[1]);
    await h.records.read();
    expect(idsOf(h)).toEqual(ids);
    expect(idsOf(await readOnce())).toEqual(ids);
    const told = h.records.recordedIn(S0 - HOUR_S, S0);
    expect(told.map(({ container }) => container)).toEqual([null, null]);
    expect(JSON.stringify(told)).not.toMatch(/series|first|second|run-records/);
  });

  test("a record without a container is never dropped for another one, whatever container that names", async () => {
    put("bare", { state: "final", label: "bare", started_at: iso(-600) });
    const [bare] = (await readOnce()).records.recordedIn(S0 - HOUR_S, S0);
    // Somebody names as a container what the first one's place is told as.
    put("other", { ...FINAL, label: "other", started_at: iso(-60), container_id: bare!.id.slice(-12) });
    const { records } = await readOnce();
    const labels = (to: number) => records.recordedIn(S0 - HOUR_S, S0 + to).map(({ record }) => record.label);
    expect([labels(0), labels(-300)]).toEqual([["other", "bare"], ["bare"]]);
    expect(new Set(records.recordedIn(S0 - HOUR_S, S0).map((each) => each.id)).size).toBe(2);
  });

  test("of several records for one container the one that started last, also when only an earlier one is in the range", async () => {
    put("a", { ...FINAL, label: "early", started_at: iso(-900), ended_at: iso(-100) });
    put("b", { ...FINAL, label: "late", started_at: iso(-600), ended_at: iso(-500), container_id: ID.slice(0, 12) });
    put("c", { ...FINAL, label: "undated" });
    put("d", { ...FINAL, label: "wrong date", started_at: "2099-01-01T00:00:00Z" });
    const { records } = await readOnce();
    const labels = (from: number) => records.recordedIn(S0 + from, S0).map(({ record }) => record.label);
    expect([labels(-HOUR_S), labels(-200)]).toEqual([["late"], []]);
  });
});

describe("the run a record belongs to", () => {
  const labelFor = async (record: object, of: Parameters<ReturnType<typeof reader>["records"]["recordOf"]>[0] = run()) => {
    rmSync(join(root, "one"), { recursive: true, force: true });
    put("one", { state: "final", label: "it", ...record });
    return (await readOnce()).records.recordOf(of)?.label ?? null;
  };

  test("the container's id stands under one of two keys", async () => {
    expect(await labelFor({ container_id: ID })).toBe("it");
    expect(await labelFor({ watch: { container: ID } })).toBe("it");
    expect(await labelFor({ container_id: null, watch: { container: ID } })).toBe("it");
    expect(await labelFor({ container_id: id("b2"), watch: { container: ID } })).toBeNull();
    for (const watch of [null, "text", [], { container: 7 }]) expect(await labelFor({ watch })).toBeNull();
  });

  test("whole or its beginning, of 12 characters at least, on either side", async () => {
    expect(await labelFor({ container_id: ID.slice(0, 12) })).toBe("it");
    expect(await labelFor({ container_id: ID.slice(0, 20) })).toBe("it");
    expect(await labelFor({ container_id: ID.slice(0, 11) })).toBeNull();
    expect(await labelFor({ container_id: `${ID.slice(0, 12)}ffff` })).toBeNull();
    expect(await labelFor({ container_id: `${ID.slice(0, 12)}-name` })).toBeNull();
    expect(await labelFor({ container_id: ID }, run(ID.slice(0, 12)))).toBe("it");
    expect(await labelFor({ container_id: ID }, run(ID.slice(0, 11)))).toBeNull();
    expect(await labelFor({ container_id: id("b2") })).toBeNull();
  });

  test("a second folder with the same id is the same container; a process is none", async () => {
    expect(await labelFor({ container_id: ID }, run(`${ID}#2`))).toBe("it");
    expect(await labelFor({ container_id: ID }, { id: "p:42:1000", kind: "process" })).toBeNull();
    expect(await labelFor({ container_id: ID }, run(ID, { kind: "process" }))).toBeNull();
  });

  test("of several records for one container the one that started last", async () => {
    const at = (hour: string) => `2026-01-01T${hour}:00:00Z`;
    put("a", { ...FINAL, label: "early", started_at: at("10") });
    put("b", { ...FINAL, label: "late", started_at: at("12"), container_id: ID.slice(0, 12) });
    put("c", { ...FINAL, label: "middle", started_at: at("11") });
    put("d", { ...FINAL, label: "undated" });
    put("e", { ...FINAL, label: "no date", started_at: "yesterday" });
    // Times that cannot be right say nothing of the order.
    put("g", { ...FINAL, label: "far ahead", started_at: "2099-01-01T00:00:00Z" });
    put("h", { ...FINAL, label: "reversed", started_at: at("15"), ended_at: at("14") });
    const h = await readOnce();
    expect(h.labelOf()).toBe("late");
    remove("b");
    // Without a start its end says about when it was.
    put("f", { ...FINAL, label: "ended", ended_at: at("13") });
    await h.records.read();
    expect(h.labelOf()).toBe("ended");
  });

  test("a folder that was moved is read as a new one", async () => {
    put("a/one", { ...FINAL, label: "one" });
    const h = await readOnce();
    renameSync(join(root, "a/one"), join(root, "moved"));
    await h.records.read();
    expect(h.labelOf()).toBe("one");
  });
});
