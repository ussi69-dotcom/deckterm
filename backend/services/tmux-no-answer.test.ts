import { afterEach, expect, test } from "bun:test";
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { syncTmuxSessionClients } from "../tmux-client-size";
import { createHostReadsLedger } from "./host-monitor-reads";
import { setHostReadsLedger } from "./host-read-counter";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";

// Limits S11, part 3: a tmux server that does not answer must not freeze the
// session list or start-up. Every tmux call on those paths is bounded. Here
// `tmux` is a fake program on PATH that never answers (it sleeps), so no real
// tmux server is started, stopped or asked.

const roots: string[] = [];
afterEach(async () => {
  setHostReadsLedger(null);
  await Promise.all(roots.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function silentTmux(): Promise<{ dir: string; env: Record<string, string> }> {
  const dir = await mkdtemp(join(tmpdir(), "dk-noans-"));
  roots.push(dir);
  const bin = join(dir, "bin");
  await Bun.write(join(bin, ".keep"), "");
  // exec: the sleeping process is the one the backend killed when its time
  // limit passes, so nothing is left behind.
  await writeFile(join(bin, "tmux"), "#!/bin/sh\nexec /bin/sleep 30\n");
  await chmod(join(bin, "tmux"), 0o755);
  return { dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir } };
}

function backend(dir: string, env: Record<string, string>, queryTimeoutMs = 300) {
  return new TmuxTerminalBackend({
    namespace: "noans",
    socketPath: join(dir, "t.sock"),
    pipeDir: join(dir, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env,
    queryTimeoutMs,
  });
}

async function settlesWithin<T>(ms: number, work: Promise<T>) {
  const started = Date.now();
  const outcome = await Promise.race([
    work.then(
      (value) => ({ settled: true as const, ok: true as const, value }),
      (error) => ({ settled: true as const, ok: false as const, error }),
    ),
    Bun.sleep(ms).then(() => ({ settled: false as const })),
  ]);
  return { ...outcome, tookMs: Date.now() - started };
}

test("session info and capture report no answer instead of hanging", async () => {
  const { dir, env } = await silentTmux();
  const b = backend(dir, env);
  // Both are watched from the moment they start: the second one's rejection
  // must not arrive while only the first is awaited (it would count as an
  // unhandled rejection and fail the test now and then).
  const started: Promise<unknown>[] = [b.getSessionInfo("deckterm_noans_a"), b.capture("deckterm_noans_a")];
  const calls = started.map((work) => settlesWithin(3_000, work));
  for (const watched of calls) {
    const result = await watched;
    expect(result.settled).toBe(true);
    if (result.settled && !result.ok) {
      expect((result.error as Error).name).toBe("TmuxNoAnswerError");
    } else {
      throw new Error("expected a TmuxNoAnswerError");
    }
  }
});

test("one listing for start-up says unknown, never missing, when tmux does not answer", async () => {
  const { dir, env } = await silentTmux();
  const b = backend(dir, env);
  const result = await settlesWithin(3_000, b.listSessionLiveness(300));
  expect(result).toMatchObject({ settled: true, ok: true, value: { kind: "unknown" } });
});

test("listing sessions, pruning logs and preparing an attach are bounded", async () => {
  const { dir, env } = await silentTmux();
  const b = backend(dir, env);
  const list = await settlesWithin(3_000, b.listSessions("deckterm_noans"));
  expect(list.settled).toBe(true);
  const prune = await settlesWithin(3_000, b.pruneOrphanPipeLogs());
  expect(prune).toMatchObject({ settled: true, ok: true, value: 0 });
  // attach runs set-option, resize and the pipe check before the client
  // starts: none of them may hang.
  const attach = await settlesWithin(
    5_000,
    b.attach("deckterm_noans_a", { cols: 80, rows: 24, cwd: dir } as any),
  );
  expect(attach).toMatchObject({ settled: true, ok: false });
});

test("a resize of an attached terminal reports no answer instead of hanging", async () => {
  const { dir, env } = await silentTmux();
  const b = backend(dir, env);
  const resized = await settlesWithin(
    3_000,
    b.resizeAttached("deckterm_noans_a", 80, 24, () => {}),
  );
  expect(resized).toMatchObject({
    settled: true,
    ok: false,
    error: { name: "TmuxNoAnswerError" },
  });
});

/**
 * A tmux that answers every call at once, except the pipe question
 * (display-message ... #{pane_pipe} ...), which fails as told. Every call is
 * written to a file, so a test can see whether pipe-pane was ever called.
 */
async function tmuxFailingPipeQuestion(
  pipeQuestion: "exit 1" | "say nothing",
): Promise<{ dir: string; env: Record<string, string>; calls: string }> {
  const dir = await mkdtemp(join(tmpdir(), "dk-pipeq-"));
  roots.push(dir);
  const bin = join(dir, "bin");
  const calls = join(dir, "calls");
  await Bun.write(join(bin, ".keep"), "");
  await writeFile(calls, "");
  const answer = pipeQuestion === "exit 1" ? "exit 1" : "exit 0";
  await writeFile(
    join(bin, "tmux"),
    `#!/bin/sh\necho "$*" >> '${calls}'\ncase "$*" in\n  *pane_pipe*) ${answer} ;;\nesac\nexit 0\n`,
  );
  await chmod(join(bin, "tmux"), 0o755);
  return { dir, env: { PATH: `${bin}:/usr/bin:/bin`, HOME: dir }, calls };
}

for (const pipeQuestion of ["exit 1", "say nothing"] as const) {
  test(`a pipe question that fails (${pipeQuestion}) rejects the attach and never arms or closes a pipe`, async () => {
    const { dir, env, calls } = await tmuxFailingPipeQuestion(pipeQuestion);
    const b = backend(dir, env);
    const attach = await settlesWithin(
      5_000,
      b.attach("deckterm_noans_p", { cols: 80, rows: 24, cwd: dir } as any),
    );
    expect(attach).toMatchObject({ settled: true, ok: false });
    if (attach.settled && !attach.ok) {
      expect((attach.error as Error).message).toContain("tmux did not report the pipe state");
    }
    const said = await readFile(calls, "utf8");
    // The question was asked, and nothing after it touched the pipe.
    expect(said).toContain("pane_pipe");
    expect(said).not.toContain("pipe-pane");
    expect(said).not.toContain("attach-session");
    // No log file was made for it either.
    expect(await Bun.file(join(dir, "pipes", "deckterm_noans_p.log")).exists()).toBe(false);
  });
}

test("the client-size sync gives up on a server that does not answer", async () => {
  const { dir, env } = await silentTmux();
  const result = await settlesWithin(
    3_000,
    syncTmuxSessionClients("deckterm_noans_a", 80, 24, {
      waitForClient: true,
      socketPath: join(dir, "t.sock"),
      timeoutMs: 300,
      env,
    }),
  );
  expect(result).toMatchObject({ settled: true, ok: true, value: 0 });
});

// The host monitor counts every program that asks DeckTerm's own tmux server something
// (services/host-read-counter.ts). The stand-in writes down how often it was started.
async function countedTmux(body: string, shebang = "#!/bin/sh") {
  const { dir, env } = await silentTmux();
  const log = join(dir, "calls");
  await writeFile(log, "");
  await writeFile(join(dir, "bin", "tmux"), `${shebang}\necho "$*" >> '${log}'\n${body}\n`);
  const ledger = createHostReadsLedger();
  setHostReadsLedger(ledger);
  const calls = async () => (await readFile(log, "utf8")).split("\n").filter(Boolean);
  return { dir, env, calls, count: () => ledger.of("own-tmux") };
}

test("each question is counted once, and any exit code is an answer", async () => {
  const h = await countedTmux('case "$*" in\n  *has-session*) exit 1 ;;\n  *capture-pane*) echo text ;;\nesac');
  const b = backend(h.dir, h.env, 5_000);
  // One through each of the two ways to start tmux, and the question for the clients.
  expect(await b.capture("deckterm_noans_c")).toBe("text\n");
  expect(await b.sessionLiveness("deckterm_noans_c")).toBe("unknown");
  await b.kill("deckterm_noans_c");
  expect(await syncTmuxSessionClients("deckterm_noans_c", 80, 24, { socketPath: join(h.dir, "t.sock"), env: h.env })).toBe(0);
  expect(await h.calls()).toHaveLength(4);
  expect(h.count()).toMatchObject({ times: 4, failures: 0, open: 0, lastOutcome: "whole" });
});

test("an attach counts its questions and not its client, which lives as long as the terminal", async () => {
  const h = await countedTmux('case "$*" in\n  *pane_pipe*) echo "0 1" ;;\n  *attach-session*) exec /bin/sleep 30 ;;\nesac');
  const b = backend(h.dir, h.env, 5_000);
  const { proc } = await b.attach("deckterm_noans_t", { cols: 80, rows: 24, cwd: h.dir } as any);
  try {
    const questions = (await h.calls()).filter((line) => !line.includes("attach-session"));
    expect(questions.length).toBeGreaterThan(2);
    expect(h.count()).toMatchObject({ times: questions.length, failures: 0, open: 0 });
  } finally {
    proc.kill("SIGKILL");
    await proc.exited;
  }
  expect(h.count()).toMatchObject({ failures: 0, open: 0 });
});

test("no answer in time and a tmux that cannot be started have failed, and the callers are told as before", async () => {
  const silent = await countedTmux("exec /bin/sleep 30");
  const b = backend(silent.dir, silent.env);
  await expect(b.capture("deckterm_noans_f")).rejects.toThrow("did not answer");
  expect(await b.sessionLiveness("deckterm_noans_f", 200)).toBe("unknown");
  const clients = { socketPath: join(silent.dir, "t.sock"), timeoutMs: 200, env: silent.env };
  expect(await syncTmuxSessionClients("deckterm_noans_f", 80, 24, clients)).toBe(0);
  expect(silent.count()).toMatchObject({ times: 3, failures: 3, open: 0 });

  const none = await countedTmux("", "#!/nonexistent/deckterm-no-such-program");
  const lost = backend(none.dir, none.env);
  expect(await lost.captureVisible("deckterm_noans_f")).toBeNull();
  await expect(lost.kill("deckterm_noans_f")).rejects.toThrow();
  expect(none.count()).toMatchObject({ times: 2, failures: 2, open: 0 });
});

test("a question that its caller calls off did not fail, and one that was called off before is none", async () => {
  const h = await countedTmux("exec /bin/sleep 30");
  const b = backend(h.dir, h.env);
  expect(await b.readScrollState("deckterm_noans_o", { signal: AbortSignal.abort() })).toBeNull();
  expect(h.count()).toMatchObject({ times: 0, open: 0 });
  const off = new AbortController();
  const asked = b.readScrollState("deckterm_noans_o", { signal: off.signal });
  await Bun.sleep(50);
  expect(h.count()).toMatchObject({ times: 0, open: 1 });
  off.abort();
  expect(await asked).toBeNull();
  expect(h.count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "part" });
});
