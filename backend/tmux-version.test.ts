// Installer plan, slice 9 (docs/plans/2026-12-12-first-run-and-installer.md):
// the one home of the tmux version rule. Every program here is a stand-in on a
// temporary PATH; no test starts, stops or asks a real tmux server.
import { afterAll, afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { chmod, mkdir, writeFile } from "node:fs/promises";
import net from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  TMUX_MINIMUM,
  askTmuxClientVersion,
  askTmuxServerVersion,
  checkTmuxClient,
  gatherTmuxFacts,
  isBelowTmuxMinimum,
  parseTmuxVersion,
  askTmuxClipboardRefusal,
  tmuxClipboardFinding,
  tmuxClipboardMessage,
  tmuxSplitFinding,
  tmuxSplitMessage,
  tmuxVersionVerdict,
} from "./tmux-version";
import { runOnboardingDoctor } from "./onboarding-doctor";
import { createHostReadsLedger } from "./services/host-monitor-reads";
import { setHostReadsLedger } from "./services/host-read-counter";

const boxes: string[] = [];
const servers: net.Server[] = [];
afterEach(() => setHostReadsLedger(null));
afterAll(() => {
  for (const server of servers) server.close();
  for (const box of boxes) rmSync(box, { recursive: true, force: true });
});

function box(): string {
  const dir = mkdtempSync(join(tmpdir(), "tv-"));
  boxes.push(dir);
  return dir;
}

/** A stand-in tmux: it logs its arguments, answers -V with `client` and a
 *  display-message with `server` (a shell fragment). */
async function fakeTmux(dir: string, client: string, server = 'echo "3.8"'): Promise<{ bin: string; log: string }> {
  const bin = join(dir, "bin");
  const log = join(dir, "tmux.log");
  await mkdir(bin, { recursive: true });
  await writeFile(
    join(bin, "tmux"),
    [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> '${log}'`,
      'if [ "$1" = "-V" ]; then',
      `  ${client}`,
      "  exit $?",
      "fi",
      'if [ "$3" = "display-message" ]; then',
      `  ${server}`,
      "  exit $?",
      "fi",
      "exit 3",
      "",
    ].join("\n"),
  );
  await chmod(join(bin, "tmux"), 0o755);
  return { bin, log };
}

/** A listening Unix socket where DeckTerm's tmux socket would be: the
 *  stand-in tmux answers for the server, nothing listens for real. */
async function socketAt(path: string): Promise<void> {
  const server = net.createServer();
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(path, resolve));
}

function calls(log: string): string[] {
  return existsSync(log) ? readFileSync(log, "utf8").trim().split("\n") : [];
}

describe("parseTmuxVersion", () => {
  test("reads tmux 3.4, tmux 3.8a and tmux next-3.9", () => {
    expect(parseTmuxVersion("tmux 3.4\n")).toEqual({ major: 3, minor: 4, text: "3.4" });
    expect(parseTmuxVersion("tmux 3.8a")).toEqual({ major: 3, minor: 8, text: "3.8a" });
    expect(parseTmuxVersion("tmux next-3.9")).toEqual({ major: 3, minor: 9, text: "3.9" });
  });

  test("garbage is unknown (null), not a crash", () => {
    for (const output of ["", "tmux master", "garbage", "tmux 3", "\u0000\u0001", "tmux 3.8\nrm -rf"]) {
      expect(parseTmuxVersion(output)).toBeNull();
    }
  });
});

describe("the minimum", () => {
  test("is 3.4, and tmux 3.3a is below it while 3.4, 3.8a and next-3.9 are not", () => {
    expect(TMUX_MINIMUM).toEqual({ major: 3, minor: 4 });
    expect(isBelowTmuxMinimum(parseTmuxVersion("tmux 3.3a")!)).toBe(true);
    expect(isBelowTmuxMinimum(parseTmuxVersion("tmux 2.9")!)).toBe(true);
    for (const ok of ["tmux 3.4", "tmux 3.8a", "tmux next-3.9", "tmux 4.0"]) {
      expect(isBelowTmuxMinimum(parseTmuxVersion(ok)!)).toBe(false);
    }
  });

  test("the doctors' verdict: 3.3a fails, 3.8 is fine, garbage gives no verdict", () => {
    expect(tmuxVersionVerdict("tmux 3.3a")).toEqual({
      status: "failed",
      message:
        "tmux 3.3a is older than 3.4, the oldest version DeckTerm supports; install tmux 3.4 or newer first on the service's PATH",
    });
    expect(tmuxVersionVerdict("tmux 3.8")).toEqual({ status: "ok", message: "tmux 3.8 meets the minimum 3.4" });
    expect(tmuxVersionVerdict("garbage")).toBeNull();
  });

  test("start-up's reading: too old, supported, unknown (a warning) and missing (nothing new)", () => {
    expect(checkTmuxClient({ status: "answered", output: "tmux 3.3a" })).toMatchObject({ kind: "too_old", version: { text: "3.3a" } });
    expect(checkTmuxClient({ status: "answered", output: "tmux 3.4" })).toMatchObject({ kind: "supported" });
    expect(checkTmuxClient({ status: "answered", output: "garbage" })).toEqual({ kind: "unknown", reason: "unreadable" });
    expect(checkTmuxClient({ status: "no_answer" })).toEqual({ kind: "unknown", reason: "no_answer" });
    expect(checkTmuxClient({ status: "missing" })).toEqual({ kind: "missing" });
  });
});

describe("asking tmux -V: the program the server would run, from the same PATH", () => {
  test("answers with the output of the first tmux on PATH", async () => {
    const dir = box();
    const later = join(dir, "later");
    await fakeTmux(later, 'echo "tmux 3.2"');
    const first = await fakeTmux(dir, 'echo "tmux 3.8"');
    const asked = await askTmuxClientVersion({ path: `${first.bin}:${join(later, "bin")}`, timeoutMs: 2_000 });
    expect(asked.binary).toBe(join(first.bin, "tmux"));
    expect(asked.fact).toEqual({ status: "answered", output: "tmux 3.8\n" });
  });

  test("no tmux on PATH is missing", async () => {
    const asked = await askTmuxClientVersion({ path: box(), timeoutMs: 2_000 });
    expect(asked).toEqual({ binary: null, fact: { status: "missing" } });
  });

  test("a tmux that hangs is no answer within the timeout, not a hang", async () => {
    const dir = box();
    const { bin } = await fakeTmux(dir, "exec /bin/sleep 20");
    const started = Date.now();
    const asked = await askTmuxClientVersion({ path: bin, timeoutMs: 300 });
    expect(asked.fact).toEqual({ status: "no_answer" });
    expect(Date.now() - started).toBeLessThan(5_000);
  });
});

describe("asking the running tmux server through DeckTerm's socket", () => {
  test("no socket file: no server, and no tmux is run at all", async () => {
    const dir = box();
    const { bin, log } = await fakeTmux(dir, 'echo "tmux 3.8"');
    const fact = await askTmuxServerVersion({
      binary: join(bin, "tmux"),
      socketPath: join(dir, "tmux", "deckterm_x.sock"),
      env: { PATH: bin },
    });
    expect(fact).toEqual({ status: "none" });
    expect(calls(log)).toEqual([]);
  });

  test("a running server answers its version through the socket with a fixed format", async () => {
    const dir = box();
    const socket = join(dir, "s.sock");
    await socketAt(socket);
    const { bin, log } = await fakeTmux(dir, 'echo "tmux 3.8"', 'echo "3.4"');
    const fact = await askTmuxServerVersion({ binary: join(bin, "tmux"), socketPath: socket, env: { PATH: bin } });
    expect(fact).toEqual({ status: "answered", version: "3.4" });
    expect(calls(log)).toEqual([`-S ${socket} display-message -p #{version}`]);
  });

  test("a client that cannot talk to the server is the split signal; a stale socket is no server", async () => {
    const dir = box();
    const socket = join(dir, "s.sock");
    await socketAt(socket);
    const lost = await fakeTmux(join(dir, "a"), 'echo "tmux 3.4"', 'echo "server exited unexpectedly" >&2; exit 1');
    expect(await askTmuxServerVersion({ binary: join(lost.bin, "tmux"), socketPath: socket, env: { PATH: lost.bin } })).toEqual({
      status: "unreachable",
    });
    const stale = await fakeTmux(join(dir, "b"), 'echo "tmux 3.4"', `echo "no server running on ${socket}" >&2; exit 1`);
    expect(await askTmuxServerVersion({ binary: join(stale.bin, "tmux"), socketPath: socket, env: { PATH: stale.bin } })).toEqual({
      status: "none",
    });
    const hung = await fakeTmux(join(dir, "c"), 'echo "tmux 3.4"', "exec /bin/sleep 20");
    expect(
      await askTmuxServerVersion({ binary: join(hung.bin, "tmux"), socketPath: socket, env: { PATH: hung.bin }, timeoutMs: 300 }),
    ).toEqual({ status: "no_answer" });
  });

  test("the host monitor counts the question to the server, and none to the tmux program itself", async () => {
    const ledger = createHostReadsLedger();
    setHostReadsLedger(ledger);
    const dir = box();
    const socket = join(dir, "s.sock");
    const ask = ({ bin }: { bin: string }, timeoutMs = 5_000) =>
      askTmuxServerVersion({ binary: join(bin, "tmux"), socketPath: socket, env: { PATH: bin }, timeoutMs });
    const good = await fakeTmux(join(dir, "a"), 'echo "tmux 3.8"');
    await askTmuxClientVersion({ path: good.bin, timeoutMs: 5_000 });
    // Without a socket no program is started.
    expect(await ask(good)).toEqual({ status: "none" });
    expect(ledger.of("own-tmux")).toMatchObject({ times: 0, open: 0 });
    await socketAt(socket);
    expect(await ask(good)).toEqual({ status: "answered", version: "3.8" });
    // An error that tmux itself tells is an answer.
    expect(await ask(await fakeTmux(join(dir, "b"), "true", "exit 1"))).toEqual({ status: "unreachable" });
    expect(ledger.of("own-tmux")).toMatchObject({ times: 2, failures: 0, open: 0 });
    expect(await ask(await fakeTmux(join(dir, "c"), "true", "exec /bin/sleep 20"), 300)).toEqual({ status: "no_answer" });
    expect(ledger.of("own-tmux")).toMatchObject({ times: 3, failures: 1, open: 0 });
  });

  test("gatherTmuxFacts asks the server only when the client's version was read", async () => {
    const dir = box();
    const socket = join(dir, "s.sock");
    await socketAt(socket);
    const good = await fakeTmux(join(dir, "a"), 'echo "tmux 3.8"', 'echo "3.4"');
    expect(await gatherTmuxFacts({ env: { PATH: good.bin }, socketPath: socket })).toEqual({
      client: { status: "answered", output: "tmux 3.8\n" },
      server: { status: "answered", version: "3.4" },
    });
    const odd = await fakeTmux(join(dir, "b"), 'echo "tmux master"', 'echo "3.4"');
    expect(await gatherTmuxFacts({ env: { PATH: odd.bin }, socketPath: socket })).toEqual({
      client: { status: "answered", output: "tmux master\n" },
      server: null,
    });
    expect(calls(odd.log)).toEqual(["-V"]);
  });
});

describe("the version split", () => {
  const v38 = parseTmuxVersion("tmux 3.8")!;

  test("same version, no server or a stale socket: nothing to say", () => {
    expect(tmuxSplitFinding(v38, { status: "answered", version: "3.8" })).toBeNull();
    expect(tmuxSplitFinding(v38, { status: "none" })).toBeNull();
  });

  test("another version names both and says what to do", () => {
    const message = tmuxSplitMessage(v38, { status: "answered", version: "3.4" })!;
    expect(message).toContain("tmux 3.4");
    expect(message).toContain("tmux 3.8");
    expect(message).toContain("Stop that tmux server before switching tmux versions");
    expect(message).toContain("put tmux 3.4 first on the service's PATH");
    expect(tmuxSplitFinding(v38, { status: "answered", version: "next-3.9" })!.problem).toContain("tmux 3.9");
  });

  test("a client that cannot talk to the server, or a server that does not answer, is a warning too", () => {
    expect(tmuxSplitMessage(v38, { status: "unreachable" })).toContain("cannot talk to the tmux server");
    expect(tmuxSplitMessage(v38, { status: "no_answer" })).toContain("did not answer");
  });

  test("a server version that is not a version string is not echoed", () => {
    const message = tmuxSplitMessage(v38, { status: "answered", version: "x\nAPI_TOKEN=zz" })!;
    expect(message).not.toContain("API_TOKEN");
    expect(message).toContain("an unknown version");
  });
});

describe("the Setup panel's doctor", () => {
  async function panel(client: string, server: string) {
    const dir = box();
    const socket = join(dir, "s.sock");
    await socketAt(socket);
    const { bin } = await fakeTmux(dir, client, server);
    const envFile = join(dir, ".env");
    writeFileSync(envFile, ["PORT=4291", "HOST=127.0.0.1", "TMUX_BACKEND=1", `ALLOWED_FILE_ROOTS=${dir}`, ""].join("\n"));
    const script = join(dir, "doctor.sh");
    writeFileSync(script, "#!/bin/bash\necho 'OK: doctor checks completed'\n");
    await chmod(script, 0o755);
    return runOnboardingDoctor({
      cwd: dir,
      scriptPath: script,
      envFile,
      env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir, DECKTERM_STATE_DIR: join(dir, "state"), DECKTERM_DOCTOR_LIFECYCLE: "0" },
      lifecycle: null,
      needrestartConfigDir: join(dir, "needrestart"),
      tmuxSocketPath: socket,
    });
  }

  test("carries the version line and one split line naming both versions", async () => {
    const report = await panel('echo "tmux 3.8"', 'echo "3.4"');
    expect(report.checks).toContainEqual(expect.objectContaining({ status: "ok", message: "tmux 3.8 meets the minimum 3.4" }));
    const split = report.checks.filter((c) => c.message.includes("already running on DeckTerm's socket"));
    expect(split).toHaveLength(1);
    expect(split[0].status).toBe("warning");
    expect(split[0].message).toContain("tmux 3.4");
    expect(split[0].message).toContain("tmux 3.8");
  });

  test("a matching server adds no split line; an old tmux is a failed version line", async () => {
    const same = await panel('echo "tmux 3.8"', 'echo "3.8"');
    expect(same.checks.some((c) => c.message.includes("already running on DeckTerm's socket"))).toBe(false);
    const old = await panel('echo "tmux 3.2"', 'echo "3.2"');
    expect(old.checks).toContainEqual(expect.objectContaining({ status: "failed", message: expect.stringMatching(/^tmux 3\.2 is older than 3\.4/) }));
  });
});

// S12b: whether the tmux program can refuse a program's clipboard read, asked
// of stand-ins here (the real programs: backend/services/tmux-server-options.test.ts).
describe("the clipboard read", () => {
  async function clipboardFake(dir: string, body: string): Promise<string> {
    const bin = join(dir, "bin");
    await mkdir(bin, { recursive: true });
    await writeFile(
      join(bin, "tmux"),
      ["#!/bin/bash", 'if [ "$1" = "-V" ]; then echo "tmux 3.4"; exit 0; fi', 'if [[ "$*" == *get-clipboard* ]]; then', `  ${body}`, "fi", 'if [[ "$*" == *display-message* ]]; then echo "3.4"; exit 0; fi', "exit 3", ""].join("\n"),
    );
    await chmod(join(bin, "tmux"), 0o755);
    return join(bin, "tmux");
  }

  test("the answer decides: the option's value, a refusal of the option, or anything else", async () => {
    const dir = box();
    const can = await clipboardFake(join(dir, "a"), 'echo "get-clipboard buffer"; exit 0');
    const cannot = await clipboardFake(join(dir, "b"), 'echo "invalid option: get-clipboard" >&2; exit 1');
    const odd = await clipboardFake(join(dir, "c"), 'echo "something else"; exit 0');
    const hung = await clipboardFake(join(dir, "d"), "exec /bin/sleep 20");
    const env = { PATH: "/usr/bin:/bin" };
    expect(await askTmuxClipboardRefusal({ binary: can, env })).toEqual({ status: "can_refuse_reads" });
    expect(await askTmuxClipboardRefusal({ binary: cannot, env })).toEqual({ status: "cannot_refuse_reads" });
    expect(await askTmuxClipboardRefusal({ binary: odd, env })).toEqual({ status: "unknown" });
    expect(await askTmuxClipboardRefusal({ binary: hung, env, timeoutMs: 300 })).toEqual({ status: "unknown" });
  });

  test("only a tmux that cannot refuse gets a line: what is lost and how to get it back", () => {
    expect(tmuxClipboardFinding({ status: "can_refuse_reads" })).toBeNull();
    expect(tmuxClipboardFinding({ status: "unknown" })).toBeNull();
    expect(tmuxClipboardFinding(null)).toBeNull();
    const message = tmuxClipboardMessage({ status: "cannot_refuse_reads" })!;
    expect(message).toContain("cannot refuse a program's request to read the clipboard");
    expect(message).toContain("set-clipboard external");
    expect(message).toContain("a copy made in a tmux (or vim, or over ssh) inside a DeckTerm terminal no longer reaches your browser");
    expect(message).toContain("scripts/build-tmux.sh");
  });

  test("the Setup panel's doctor carries the line for such a tmux", async () => {
    const dir = box();
    const socket = join(dir, "s.sock");
    await socketAt(socket);
    const binary = await clipboardFake(dir, 'echo "invalid option: get-clipboard" >&2; exit 1');
    const envFile = join(dir, ".env");
    writeFileSync(envFile, ["PORT=4291", "HOST=127.0.0.1", "TMUX_BACKEND=1", `ALLOWED_FILE_ROOTS=${dir}`, ""].join("\n"));
    const script = join(dir, "doctor.sh");
    writeFileSync(script, "#!/bin/bash\necho 'OK: doctor checks completed'\n");
    await chmod(script, 0o755);
    const report = await runOnboardingDoctor({
      cwd: dir,
      scriptPath: script,
      envFile,
      env: { PATH: `${join(binary, "..")}:/usr/bin:/bin`, HOME: dir, DECKTERM_STATE_DIR: join(dir, "state"), DECKTERM_DOCTOR_LIFECYCLE: "0" },
      lifecycle: null,
      needrestartConfigDir: join(dir, "needrestart"),
      tmuxSocketPath: socket,
    });
    const lines = report.checks.filter((c) => c.message.includes("cannot refuse a program's request to read the clipboard"));
    expect(lines).toHaveLength(1);
    expect(lines[0].status).toBe("warning");
    expect(lines[0].message).toContain("scripts/build-tmux.sh");
  });
});
