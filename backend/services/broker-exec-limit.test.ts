import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROKER_OUTPUT_TOO_LARGE, brokerExec, readLimited } from "./broker-client";
import {
  BROKERED_CAPTURE_MAX_BYTES,
  BROKERED_CONTROL_MAX_BYTES,
  BROKERED_VISIBLE_CAPTURE_MAX_BYTES,
  BrokeredTmuxBackend,
} from "./brokered-tmux-backend";

/**
 * Isolation plan slice I10 (round 2): brokerExec reads a broker's answer with
 * a byte limit when the caller gives one. Past it, the broker is ended and
 * the answer is a failure with empty output, at once.
 *
 * Nothing runs as root: PATH starts with a stand-in `sudo` that runs the rest
 * as the test user, and DECKTERM_BROKER_PATH (honoured only in development)
 * points at a stand-in broker, as backend/broker-version-startup.test.ts does.
 * The stand-in records its pid, prints as many bytes as its second-last
 * argument says, then waits as many seconds as its last one (30 s: only the
 * limit can end it early). Round 3 adds modes chosen by environment
 * variables the stand-in inherits: STANDIN_BYTES (print that many bytes and
 * exit, whatever the arguments), and STANDIN_MODE "stubborn-print" / "stubborn-
 * quiet" (ignore SIGTERM and print forever, or print nothing forever). This
 * file changes PATH and other variables of its own process, so it runs as its
 * own chained `bun test` call.
 */

let root = "";
let brokerPath = "";
const previousPath = process.env.PATH;
const env = () => ({ DECKTERM_RUNTIME_ENV: "development", DECKTERM_BROKER_PATH: brokerPath });

beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "dk-bel-"));
  writeFileSync(
    join(root, "sudo"),
    '#!/bin/sh\nif [ "$1" = "-n" ]; then shift; fi\nexec "$@"\n',
  );
  chmodSync(join(root, "sudo"), 0o755);
  brokerPath = join(root, "broker");
  writeFileSync(
    brokerPath,
    [
      "#!/bin/sh",
      `echo $$ >> ${join(root, "pid")}`,
      'if [ -n "$STANDIN_BYTES" ]; then head -c "$STANDIN_BYTES" /dev/zero | tr "\\0" a; exit 0; fi',
      'if [ "$STANDIN_MODE" = stubborn-print ]; then trap "" TERM PIPE; while :; do head -c 65536 /dev/zero | tr "\\0" a; done; fi',
      'if [ "$STANDIN_MODE" = stubborn-quiet ]; then trap "" TERM; while :; do sleep 1; done; fi',
      'bytes=0; wait=0; for arg in "$@"; do bytes=$wait; wait=$arg; done',
      'head -c "$bytes" /dev/zero | tr "\\0" a',
      'exec sleep "$wait"',
      "",
    ].join("\n"),
  );
  chmodSync(brokerPath, 0o755);
  process.env.PATH = `${root}:${previousPath ?? "/usr/bin:/bin"}`;
});

afterAll(() => {
  // A stand-in still running after a failed case is ended here. Only a
  // process that still runs the stand-in is touched: a recorded pid may have
  // been given to an unrelated process since.
  for (const pid of existsSync(join(root, "pid")) ? standInPids() : []) {
    try {
      const cmdline = readFileSync(`/proc/${pid}/cmdline`, "utf8");
      if (!cmdline.includes(brokerPath)) continue;
      process.kill(Number(pid), "SIGKILL");
    } catch {
      // already gone
    }
  }
  delete process.env.STANDIN_MODE;
  delete process.env.STANDIN_BYTES;
  delete process.env.DECKTERM_BROKER_PATH;
  delete process.env.DECKTERM_RUNTIME_ENV;
  process.env.PATH = previousPath;
  rmSync(root, { recursive: true, force: true });
});

const request = (bytes: number, waitSeconds = 30) => ({
  session: "deckterm_test_limit",
  username: "nobody",
  uid: 65534,
  gid: 65534,
  cwd: "/",
  profile: "tmux" as const,
  profileArgs: ["capture-pane", String(bytes), String(waitSeconds)],
});

/** The pids of every stand-in started, oldest first. */
const standInPids = () =>
  readFileSync(join(root, "pid"), "utf8").trim().split("\n").filter(Boolean);

/** Whether the latest stand-in still runs. */
function brokerAlive(): boolean {
  const pid = standInPids().at(-1);
  const stat = `/proc/${pid}/stat`;
  if (!existsSync(stat)) return false;
  // A zombie has ended too.
  return !/\) Z /.test(readFileSync(stat, "utf8"));
}

describe("brokerExec byte limit", () => {
  test("an answer over the stdout limit is cut off, the broker is ended, and the answer is an empty failure, well before the broker finishes", async () => {
    const started = Date.now();
    const res = await brokerExec(request(300 * 1024), env(), 20_000, {
      maxStdoutBytes: 256 * 1024,
      maxStderrBytes: 256 * 1024,
    });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(res).toEqual({ code: BROKER_OUTPUT_TOO_LARGE, stdout: "", stderr: "" });
    const deadline = Date.now() + 3_000;
    while (brokerAlive() && Date.now() < deadline) await Bun.sleep(50);
    expect(brokerAlive()).toBe(false);
  }, 15_000);

  test("an answer of exactly the limit comes back whole", async () => {
    const res = await brokerExec(request(64 * 1024, 0), env(), 10_000, {
      maxStdoutBytes: 64 * 1024,
      maxStderrBytes: 64 * 1024,
    });
    expect(res.code).toBe(0);
    expect(res.stdout.length).toBe(64 * 1024);
    expect(res.stdout).toBe("a".repeat(64 * 1024));
  }, 15_000);

  test("one byte over the limit is too large", async () => {
    const res = await brokerExec(request(64 * 1024 + 1, 0), env(), 10_000, {
      maxStdoutBytes: 64 * 1024,
    });
    expect(res).toEqual({ code: BROKER_OUTPUT_TOO_LARGE, stdout: "", stderr: "" });
  }, 15_000);

  test("without a limit, the answer is read whole as before", async () => {
    const res = await brokerExec(request(300 * 1024, 0), env(), 10_000);
    expect(res.code).toBe(0);
    expect(res.stdout.length).toBe(300 * 1024);
  }, 15_000);
});

// Round 3 of the slice: the review's points.
describe("round 3", () => {
  async function waitGone(ms: number): Promise<boolean> {
    const deadline = Date.now() + ms;
    while (brokerAlive() && Date.now() < deadline) await Bun.sleep(50);
    return !brokerAlive();
  }

  test("a broker that ignores SIGTERM and keeps printing gets SIGKILL: gone within about 3 s of the limit, and the call answered long before", async () => {
    process.env.STANDIN_MODE = "stubborn-print";
    try {
      const started = Date.now();
      const res = await brokerExec(request(0), env(), 20_000, {
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: 64 * 1024,
      });
      const answeredAfter = Date.now() - started;
      expect(res).toEqual({ code: BROKER_OUTPUT_TOO_LARGE, stdout: "", stderr: "" });
      expect(answeredAfter).toBeLessThan(1_000);
      // It ignored the SIGTERM: still there a second later.
      await Bun.sleep(1_000);
      expect(brokerAlive()).toBe(true);
      expect(await waitGone(2_500)).toBe(true);
      expect(Date.now() - started).toBeLessThan(4_000);
    } finally {
      delete process.env.STANDIN_MODE;
    }
  }, 15_000);

  test("with limits, the timeout escalates the same way: a broker that ignores SIGTERM and prints nothing is ended", async () => {
    process.env.STANDIN_MODE = "stubborn-quiet";
    try {
      const started = Date.now();
      const res = await brokerExec(request(0), env(), 500, {
        maxStdoutBytes: 64 * 1024,
        maxStderrBytes: 64 * 1024,
      });
      expect(res.code).not.toBe(0);
      // SIGTERM at 0.5 s is ignored; SIGKILL 2 s later; its last `sleep 1`
      // child closes the pipes at most 1 s after that.
      expect(Date.now() - started).toBeLessThan(5_000);
      expect(await waitGone(1_000)).toBe(true);
    } finally {
      delete process.env.STANDIN_MODE;
    }
  }, 15_000);

  test("many one-byte chunks are read whole and right, and one byte over is still too large", async () => {
    const text = Array.from({ length: 50_000 }, (_, i) => String.fromCharCode(97 + (i % 26))).join("");
    const oneByteChunks = () =>
      new ReadableStream<Uint8Array>({
        start(controller) {
          for (const byte of Buffer.from(text)) controller.enqueue(Uint8Array.of(byte));
          controller.close();
        },
      });
    let over = 0;
    expect(await readLimited(oneByteChunks(), text.length, () => over++)).toBe(text);
    expect(over).toBe(0);
    expect(await readLimited(oneByteChunks(), text.length - 1, () => over++)).toBeNull();
    expect(over).toBe(1);
    // A multi-byte character split across chunks is put back together.
    const accented = "Žluťoučký kůň ".repeat(500);
    const split = new ReadableStream<Uint8Array>({
      start(controller) {
        for (const byte of Buffer.from(accented)) controller.enqueue(Uint8Array.of(byte));
        controller.close();
      },
    });
    expect(await readLimited(split, Buffer.byteLength(accented), () => over++)).toBe(accented);
  });

  test("a read that goes over stops its own source, whatever the caller's callback does", async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    expect(await readLimited(endless, 4096, () => {})).toBeNull();
    await Bun.sleep(10);
    expect(cancelled).toBe(true);
  });

  test("a read that goes over stops its own source even when the caller's callback throws", async () => {
    let cancelled = false;
    const endless = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.enqueue(new Uint8Array(1024));
      },
      cancel() {
        cancelled = true;
      },
    });
    await expect(
      readLimited(endless, 4096, () => {
        throw new Error("callback failed");
      }),
    ).rejects.toThrow("callback failed");
    await Bun.sleep(10);
    expect(cancelled).toBe(true);
  });

  test("with a limit on one stream only, going over still ends the call and the broker; a read without a limit of its own ends when it is stopped", async () => {
    // The stand-in ignores SIGTERM and prints to stdout forever; its stderr
    // stays open and silent. Only stdout has a limit.
    process.env.STANDIN_MODE = "stubborn-print";
    try {
      const started = Date.now();
      const res = await brokerExec(request(0), env(), 20_000, {
        maxStdoutBytes: 64 * 1024,
      });
      expect(res).toEqual({ code: BROKER_OUTPUT_TOO_LARGE, stdout: "", stderr: "" });
      expect(Date.now() - started).toBeLessThan(1_000);
      expect(await waitGone(3_500)).toBe(true);
    } finally {
      delete process.env.STANDIN_MODE;
    }
    // The unlimited read itself: it ends when the stop runs, not when the
    // source does.
    const cancels: Array<() => void> = [];
    const silent = new ReadableStream<Uint8Array>({ start() {} });
    const pending = readLimited(silent, Number.POSITIVE_INFINITY, () => {}, cancels);
    expect(cancels.length).toBe(1);
    cancels[0]!();
    expect(await pending).toBe("");
  }, 15_000);

  test("the brokered backend reads the history capture up to 16 MiB, the visible screen up to 1 MiB, everything else up to 256 KiB", async () => {
    expect(BROKERED_CAPTURE_MAX_BYTES).toBe(16 * 1024 * 1024);
    expect(BROKERED_VISIBLE_CAPTURE_MAX_BYTES).toBe(1024 * 1024);
    expect(BROKERED_CONTROL_MAX_BYTES).toBe(256 * 1024);
    process.env.DECKTERM_RUNTIME_ENV = "development";
    process.env.DECKTERM_BROKER_PATH = brokerPath;
    const backend = new BrokeredTmuxBackend({
      namespace: "test",
      captureRoot: root,
      exec: { uid: 65534, gid: 65534, osUsername: "nobody" },
    });
    const session = "deckterm_test_limit";
    const sized = async <T,>(bytes: number, ask: () => Promise<T>): Promise<T> => {
      process.env.STANDIN_BYTES = String(bytes);
      try {
        return await ask();
      } finally {
        delete process.env.STANDIN_BYTES;
      }
    };
    try {
      // The visible screen: 1 MiB whole, one byte more refused.
      expect((await sized(1024 * 1024, () => backend.captureVisible(session)))?.length).toBe(
        1024 * 1024,
      );
      expect(await sized(1024 * 1024 + 1, () => backend.captureVisible(session))).toBeNull();
      // The history capture: over 1 MiB is fine; 16 MiB whole, one byte more refused.
      expect((await sized(16 * 1024 * 1024, () => backend.capture(session))).length).toBe(
        16 * 1024 * 1024,
      );
      expect(await sized(16 * 1024 * 1024 + 1, () => backend.capture(session))).toBe("");
      // Anything else (here the session list of slice I7): 256 KiB.
      expect((await sized(256 * 1024, () => backend.listSessionsWithCreated()))?.length).toBe(
        256 * 1024,
      );
      expect(await sized(256 * 1024 + 1, () => backend.listSessionsWithCreated())).toBeNull();
    } finally {
      delete process.env.DECKTERM_RUNTIME_ENV;
      delete process.env.DECKTERM_BROKER_PATH;
    }
  }, 30_000);
});
