import { afterEach, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";

// Pipe logs are full terminal transcripts. They used to live world-readable in
// a shared /tmp directory and were never deleted (7.4 GB of orphans found on
// the OVH host, 2026-09-30). These run against the real tmux binary because the
// file is created by the shell tmux spawns for `pipe-pane`, not by our code.

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const dirs: string[] = [];

function freshDirs() {
  // Short prefix: a unix socket path is capped near 108 bytes.
  const dir = mkdtempSync(join(tmpdir(), "dtp-"));
  dirs.push(dir);
  return { socketPath: join(dir, "t.sock"), pipeDir: join(dir, "pipes") };
}

function makeBackend(socketPath: string, pipeDir: string) {
  return new TmuxTerminalBackend({
    namespace: "hyg",
    socketPath,
    pipeDir,
    shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
    env: process.env,
  });
}

function tmux(socketPath: string, args: string[]) {
  return Bun.spawnSync(["tmux", "-S", socketPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 50 && !check(); attempt += 1) {
    await Bun.sleep(20);
  }
  return check();
}

afterEach(() => {
  for (const dir of dirs.splice(0)) {
    tmux(join(dir, "t.sock"), ["kill-server"]);
    rmSync(dir, { recursive: true, force: true });
  }
});

test.skipIf(!TMUX_AVAILABLE)(
  "pipe logs are private to the service account",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const backend = makeBackend(socketPath, pipeDir);
    const session = await backend.createSession(
      "a1",
      tmpdir(),
      80,
      24,
      "owner",
      "owner@example.test",
    );

    expect(statSync(pipeDir).mode & 0o777).toBe(0o700);
    expect(await waitFor(() => existsSync(session.pipePath!))).toBe(true);
    expect(statSync(session.pipePath!).mode & 0o777).toBe(0o600);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "killing a session deletes its pipe log",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const backend = makeBackend(socketPath, pipeDir);
    const session = await backend.createSession(
      "k1",
      tmpdir(),
      80,
      24,
      "owner",
      "owner@example.test",
    );
    expect(await waitFor(() => existsSync(session.pipePath!))).toBe(true);

    await backend.kill(session.sessionName);

    expect(existsSync(session.pipePath!)).toBe(false);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "pruneOrphanPipeLogs keeps live sessions and removes the rest",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const backend = makeBackend(socketPath, pipeDir);
    const live = await backend.createSession(
      "p1",
      tmpdir(),
      80,
      24,
      "owner",
      "owner@example.test",
    );
    expect(await waitFor(() => existsSync(live.pipePath!))).toBe(true);
    const orphan = join(pipeDir, "deckterm_hyg_deadbeef.log");
    const unrelated = join(pipeDir, "notes.txt");
    writeFileSync(orphan, "old transcript");
    writeFileSync(unrelated, "keep");

    const removed = await backend.pruneOrphanPipeLogs();

    expect(removed).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    expect(existsSync(live.pipePath!)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "pruneOrphanPipeLogs deletes nothing when the tmux server does not answer",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    mkdirSync(pipeDir, { recursive: true });
    const log = join(pipeDir, "deckterm_hyg_alive.log");
    writeFileSync(log, "transcript of a session we cannot see");
    const backend = makeBackend(socketPath, pipeDir);

    expect(await backend.pruneOrphanPipeLogs()).toBe(0);
    expect(existsSync(log)).toBe(true);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a pane still piping to an old location is re-armed to the current pipe dir",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const legacyDir = join(dirs[dirs.length - 1], "legacy");
    mkdirSync(legacyDir);
    const sessionName = "hyg_r1";
    expect(
      tmux(socketPath, [
        "new-session",
        "-d",
        "-s",
        sessionName,
        "/bin/sh",
        "-c",
        "sleep 30",
      ]).exitCode,
    ).toBe(0);
    // Simulate a session armed by a previous release that wrote to /tmp.
    expect(
      tmux(socketPath, [
        "pipe-pane",
        "-o",
        "-t",
        sessionName,
        `cat >> ${join(legacyDir, `${sessionName}.log`)}`,
      ]).exitCode,
    ).toBe(0);

    const backend = makeBackend(socketPath, pipeDir);
    const attached = await backend.attach(sessionName, {
      cols: 80,
      rows: 24,
    } as any);
    attached.proc.kill();

    const expected = join(pipeDir, `${sessionName}.log`);
    expect(attached.pipePath).toBe(expected);
    expect(await waitFor(() => existsSync(expected))).toBe(true);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a create whose pipe question fails ends the session it has just made",
  async () => {
    // The real tmux behind a wrapper that fails only the pipe question
    // (display-message ... #{pane_pipe} ...) and writes every call down.
    const { socketPath, pipeDir } = freshDirs();
    const dir = join(socketPath, "..");
    const bin = join(dir, "bin");
    const calls = join(dir, "calls");
    mkdirSync(bin);
    writeFileSync(calls, "");
    writeFileSync(
      join(bin, "tmux"),
      `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in\n  *pane_pipe*) exit 1 ;;\nesac\nexec '${Bun.which("tmux")}' "$@"\n`,
    );
    chmodSync(join(bin, "tmux"), 0o755);
    const backend = new TmuxTerminalBackend({
      namespace: "hyg",
      socketPath,
      pipeDir,
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    // A second session keeps the server alive, so "no such session" below is
    // about this session and not about a server that went away.
    tmux(socketPath, ["new-session", "-d", "-s", "keeper", "sleep 30"]);

    await expect(
      backend.createSession("c1", tmpdir(), 80, 24, "owner", "owner@example.test"),
    ).rejects.toThrow("tmux did not report the pipe state");

    const said = readFileSync(calls, "utf8").split("\n");
    const made = said.findIndex((line) => line.includes("new-session"));
    const asked = said.findIndex((line) => line.includes("pane_pipe"));
    const ended = said.findIndex((line) => line.includes("kill-session"));
    expect(made).toBeGreaterThanOrEqual(0);
    expect(asked).toBeGreaterThan(made);
    expect(ended).toBeGreaterThan(asked);
    expect(said.some((line) => line.includes("pipe-pane"))).toBe(false);
    // Nothing is left running without a row.
    const left = new TextDecoder().decode(tmux(socketPath, ["list-sessions", "-F", "#{session_name}"]).stdout);
    expect(left.split("\n").filter(Boolean)).toEqual(["keeper"]);
  },
);

// 14 December 2026: the exact, bounded stop start-up uses for the shared
// session of a terminal opened before per-user isolation.
function recordingTmux(dir: string, onKill = "") {
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  mkdirSync(bin);
  writeFileSync(calls, "");
  writeFileSync(
    join(bin, "tmux"),
    `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in\n  *kill-session*) ${onKill || ":"} ;;\nesac\nexec '${Bun.which("tmux")}' "$@"\n`,
  );
  chmodSync(join(bin, "tmux"), 0o755);
  return { bin, calls };
}

test.skipIf(!TMUX_AVAILABLE)(
  "the exact stop names the session with = and ends only the session of that exact name",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const dir = join(socketPath, "..");
    const { bin, calls } = recordingTmux(dir);
    const backend = new TmuxTerminalBackend({
      namespace: "hyg",
      socketPath,
      pipeDir,
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    // Only a session whose name STARTS with the asked name is there.
    tmux(socketPath, ["new-session", "-d", "-s", "hyg_x12", "sleep 30"]);
    mkdirSync(pipeDir, { recursive: true });
    const log = join(pipeDir, "hyg_x12.log");
    writeFileSync(log, "transcript");

    expect(await backend.stopSessionExact("hyg_x1", 5_000)).toBe("failed");
    const listed = () =>
      new TextDecoder()
        .decode(tmux(socketPath, ["list-sessions", "-F", "#{session_name}"]).stdout)
        .split("\n")
        .filter(Boolean);
    expect(listed()).toEqual(["hyg_x12"]);
    expect(readFileSync(calls, "utf8")).toContain("kill-session -t =hyg_x1\n");

    // A second session keeps the server alive after the stop.
    tmux(socketPath, ["new-session", "-d", "-s", "keeper", "sleep 30"]);
    expect(await backend.stopSessionExact("hyg_x12", 5_000)).toBe("ended");
    expect(listed()).toEqual(["keeper"]);
    expect(existsSync(log)).toBe(false);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "an exact stop that never answers is killed at its limit",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const dir = join(socketPath, "..");
    const pidFile = join(dir, "stop.pid");
    // The stop's tmux client writes its pid and then never answers.
    const { bin } = recordingTmux(dir, `echo $$ > '${pidFile}'; exec sleep 30`);
    const backend = new TmuxTerminalBackend({
      namespace: "hyg",
      socketPath,
      pipeDir,
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const started = Date.now();
    expect(await backend.stopSessionExact("hyg_y1", 300)).toBe("no_answer");
    expect(Date.now() - started).toBeLessThan(3_000);
    const pid = Number(readFileSync(pidFile, "utf8").trim());
    expect(pid).toBeGreaterThan(0);
    let alive = true;
    try {
      process.kill(pid, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "the lane's liveness question ends within its bounds even when something keeps its error output open (round 4)",
  async () => {
    const { socketPath, pipeDir } = freshDirs();
    const dir = join(socketPath, "..");
    const bin = join(dir, "bin");
    mkdirSync(bin);
    // has-session never answers, and a child it leaves behind holds the
    // client's stderr open for 8 s after the client itself is killed.
    writeFileSync(
      join(bin, "tmux"),
      `#!/bin/sh\ncase "$*" in\n  *has-session*) sleep 8 & exec sleep 30 ;;\nesac\nexec '${Bun.which("tmux")}' "$@"\n`,
    );
    chmodSync(join(bin, "tmux"), 0o755);
    const backend = new TmuxTerminalBackend({
      namespace: "hyg",
      socketPath,
      pipeDir,
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: { ...process.env, PATH: `${bin}:${process.env.PATH ?? ""}` },
    });
    const started = Date.now();
    expect(await backend.sessionLivenessWithin("hyg_z1", 300)).toEqual({ liveness: "unknown", timedOut: true });
    // Killed at the limit, the held output awaited at most the limit again.
    expect(Date.now() - started).toBeLessThan(4_000);
  },
  15_000,
);
