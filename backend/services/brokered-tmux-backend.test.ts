import { afterEach, beforeEach, expect, mock, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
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

const { BrokeredTmuxBackend, BrokeredTmuxBackendCache } =
  await import("./brokered-tmux-backend");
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
  const term = {};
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
    terminal: {},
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
    terminal: {},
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
  processUidMatches: boolean;
  processInScope: boolean;
};
const VERIFIED: Facts = {
  scopeActive: true,
  processUidMatches: true,
  processInScope: true,
};
const S1 = "deckterm_decktermdev_s1";

function backendWith(
  protocol: number | null,
  verify: (uid: number, pid: number | null) => Promise<Facts | null> = async () => {
    throw new Error("verify-server must not be called");
  },
) {
  const verifyCalls: [number, number | null][] = [];
  const b = new BrokeredTmuxBackend({
    namespace: "deckterm-dev",
    captureRoot: "/var/lib/deckterm/capture",
    exec: EXEC,
    brokerProtocol: () => protocol,
    verifyServer: async (uid, pid) => {
      verifyCalls.push([uid, pid]);
      return verify(uid, pid);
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

test("liveness is alive only when the verified DeckTerm server lists the session", async () => {
  const { b, verifyCalls } = backendWith(3, async () => VERIFIED);
  execResult = { code: 0, stdout: `4242\t${S1}\n4242\tdeckterm_decktermdev_s2\n`, stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("alive");
  // One list as the mapped user, then verify-server about that very pid.
  expect(execArgs()).toEqual([["list-sessions", "-F", "#{pid}\t#{session_name}"]]);
  expect(calls[0]!.opts.username).toBe("alice");
  expect(verifyCalls).toEqual([[2000, 4242]]);
  // A prefix of the name is not the session.
  calls.length = 0;
  execResult = { code: 0, stdout: `4242\t${S1}x\n`, stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("missing");
});

test("liveness is missing when the verified server lacks the session", async () => {
  const { b } = backendWith(3, async () => VERIFIED);
  execResult = { code: 0, stdout: "4242\tdeckterm_decktermdev_s2\n", stderr: "" };
  expect(await b.sessionLiveness(S1)).toBe("missing");
});

test("liveness is missing when the per-user server scope is inactive", async () => {
  const inactive: Facts = { scopeActive: false, processUidMatches: false, processInScope: false };
  // No server answers on the socket (tmux exit 1): asked without a pid.
  const none = backendWith(3, async () => inactive);
  execResult = { code: 1, stdout: "", stderr: "no server running" };
  expect(await none.b.sessionLiveness(S1)).toBe("missing");
  expect(none.verifyCalls).toEqual([[2000, null]]);
  // Even if something answers on the socket, an inactive scope is proof.
  const other = backendWith(3, async () => inactive);
  execResult = { code: 0, stdout: `4242\t${S1}\n`, stderr: "" };
  expect(await other.b.sessionLiveness(S1)).toBe("missing");
});

test("liveness is unknown on exit 71 or a timeout", async () => {
  // The list is refused (exit 71) while the scope is active.
  const refusedList = backendWith(3, async () => VERIFIED);
  execResult = { code: 71, stdout: "", stderr: "deckterm-broker: tmux_server_foreign" };
  expect(await refusedList.b.sessionLiveness(S1)).toBe("unknown");
  expect(refusedList.verifyCalls).toEqual([[2000, null]]);
  // The list is killed by the timeout while the scope is active.
  const timedOutList = backendWith(3, async () => VERIFIED);
  execResult = { code: 143, stdout: "", stderr: "" };
  expect(await timedOutList.b.sessionLiveness(S1)).toBe("unknown");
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
  expect(await backendWith(3, async () => VERIFIED).b.sessionLiveness(S1)).toBe("unknown");
  execResult = { code: 0, stdout: `4242\t${S1}\n4243\tdeckterm_decktermdev_s2\n`, stderr: "" };
  expect(await backendWith(3, async () => VERIFIED).b.sessionLiveness(S1)).toBe("unknown");
});

test("liveness never calls a server that is not DeckTerm's own alive or missing", async () => {
  execResult = { code: 0, stdout: `4242\t${S1}\n`, stderr: "" };
  for (const facts of [
    { scopeActive: true, processUidMatches: true, processInScope: false },
    { scopeActive: true, processUidMatches: false, processInScope: true },
  ]) {
    expect(await backendWith(3, async () => facts).b.sessionLiveness(S1)).toBe("unknown");
  }
  execResult = { code: 0, stdout: "4242\tdeckterm_decktermdev_s2\n", stderr: "" };
  expect(
    await backendWith(3, async () => ({
      scopeActive: true,
      processUidMatches: true,
      processInScope: false,
    })).b.sessionLiveness(S1),
  ).toBe("unknown");
});

test("the pipe is not re-armed when #{pane_pipe} is 1", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "1\n", stderr: "" };
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} });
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
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} });
  const args = execArgs();
  const asked = args.findIndex((a) => a[0] === "display-message");
  const armed = args.findIndex((a) => a[0] === "pipe-pane");
  expect(asked).toBeGreaterThanOrEqual(0);
  expect(armed).toBeGreaterThan(asked);
  expect(args.filter((a) => a[0] === "pipe-pane")).toEqual([["pipe-pane", "-o", "-t", S1]]);

  calls.length = 0;
  execResult = { code: 71, stdout: "", stderr: "not permitted" };
  await b.attach(S1, { cwd: "/home/alice", cols: 80, rows: 24, terminal: {} });
  expect(execArgs().filter((a) => a[0] === "pipe-pane")).toHaveLength(0);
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
      ["resize-pane", "-t", name, "-x", "80", "-y", "24"],
      ["pipe-pane", "-o", "-t", name],
    ]);
  }
});

test("getSessionInfo reads the allowed format and never invents a folder", async () => {
  const { b } = backendWith(3);
  execResult = { code: 0, stdout: "/home/alice/repo\t100\t40\t777\tvim\n", stderr: "" };
  expect(await b.getSessionInfo(S1)).toEqual({
    cwd: "/home/alice/repo",
    cols: 100,
    rows: 40,
    panePid: 777,
    paneCurrentCommand: "vim",
  });
  expect(execArgs()).toEqual([
    [
      "display-message",
      "-t",
      S1,
      "-p",
      "#{pane_current_path}\t#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_command}",
    ],
  ]);
  const unknown = { cwd: "", cols: 120, rows: 30, panePid: 0, paneCurrentCommand: "" };
  execResult = { code: 71, stdout: "", stderr: "not permitted" };
  expect(await b.getSessionInfo(S1)).toEqual(unknown);
  // A broker before protocol 3 is not asked at all.
  calls.length = 0;
  expect(await backendWith(2).b.getSessionInfo(S1)).toEqual(unknown);
  expect(await backendWith(null).b.getSessionInfo(S1)).toEqual(unknown);
  expect(calls).toHaveLength(0);
});

test("the cache hands every backend the protocol the start-up handshake read", async () => {
  let protocol: number | null = 2;
  const cache = new BrokeredTmuxBackendCache({
    namespace: "deckterm-dev",
    captureRoot: "/var/lib/deckterm/capture",
    brokerProtocol: () => protocol,
  });
  const alice = cache.get({ uid: 2000, gid: 2000, osUsername: "alice" });
  execResult = { code: 0, stdout: "/home/alice\t80\t24\t1\tbash\n", stderr: "" };
  expect((await alice.getSessionInfo(S1)).cwd).toBe("");
  expect(calls).toHaveLength(0);
  protocol = 3;
  expect((await alice.getSessionInfo(S1)).cwd).toBe("/home/alice");
  expect(calls).toHaveLength(1);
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
