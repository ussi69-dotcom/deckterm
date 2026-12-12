import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { BROKER_OUTPUT_TOO_LARGE, brokerExec } from "./broker-client";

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
 * limit can end it early). This file changes
 * PATH for its own process, so it runs as its own chained `bun test` call.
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
      'bytes=0; wait=0; for arg in "$@"; do bytes=$wait; wait=$arg; done',
      `echo $$ > ${join(root, "pid")}`,
      'head -c "$bytes" /dev/zero | tr "\\0" a',
      'exec sleep "$wait"',
      "",
    ].join("\n"),
  );
  chmodSync(brokerPath, 0o755);
  process.env.PATH = `${root}:${previousPath ?? "/usr/bin:/bin"}`;
});

afterAll(() => {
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

function brokerAlive(): boolean {
  const pid = readFileSync(join(root, "pid"), "utf8").trim();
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
