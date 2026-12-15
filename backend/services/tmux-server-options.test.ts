import { afterEach, expect, test } from "bun:test";
import { chmod, mkdir, mkdtemp, rm, symlink } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  TMUX_SERVER_OPTION_COMMANDS,
  TmuxTerminalBackend,
} from "./tmux-terminal-backend";
import { askTmuxClipboardRefusal } from "../tmux-version";
import {
  PROBE_SECRET,
  probeClipboardRead,
  tmuxHasGetClipboard,
  tmuxProgramsOnThisMachine,
} from "../test-support/osc52-probe";

// DeckTerm draws its own selection, scrollback and colours; tmux must stay a
// transparent session keeper. tmux 3.8 changed two defaults that break that:
// `mouse` is on (wheel and drag go to tmux copy mode instead of xterm.js) and
// `theme` re-colours tmux's own UI. createSession pins both server-wide, so the
// behaviour is the same on tmux 3.4 and 3.8.

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const roots: string[] = [];

afterEach(async () => {
  for (const root of roots.splice(0)) {
    const socket = join(root, "tmux", "t.sock");
    Bun.spawnSync(["tmux", "-S", socket, "kill-server"]);
    await rm(root, { recursive: true, force: true });
  }
});

function showGlobal(socket: string, option: string): string {
  const proc = Bun.spawnSync(
    ["tmux", "-S", socket, "show-options", "-gqv", option],
    { stdout: "pipe", stderr: "pipe" },
  );
  return new TextDecoder().decode(proc.stdout).trim();
}

function tmuxVersion(): number {
  const out = new TextDecoder()
    .decode(Bun.spawnSync(["tmux", "-V"], { stdout: "pipe" }).stdout)
    .trim();
  const match = out.match(/(\d+)\.(\d+)/);
  return match ? Number(match[1]) + Number(match[2]) / 100 : 0;
}

test.skipIf(!TMUX_AVAILABLE)(
  "createSession pins mouse off, history-limit and (tmux >= 3.8) theme terminal + copy-mode-line-numbers off",
  async () => {
    const root = await mkdtemp(join(tmpdir(), "dtso-"));
    roots.push(root);
    const socket = join(root, "tmux", "t.sock");
    const backend = new TmuxTerminalBackend({
      namespace: "t",
      socketPath: socket,
      pipeDir: join(root, "pipes"),
      shellCommandResolver: async () => ["/bin/sh"],
      env: { PATH: process.env.PATH, HOME: root },
    });

    if (tmuxVersion() >= 3.08) {
      // Start from the non-default numbering to prove createSession pins it.
      await mkdir(join(root, "tmux"), { recursive: true });
      Bun.spawnSync([
        "tmux",
        "-f",
        "/dev/null",
        "-S",
        socket,
        "new-session",
        "-d",
        "-s",
        "pre",
        ";",
        "set-option",
        "-g",
        "copy-mode-line-numbers",
        "absolute",
      ]);
      expect(showGlobal(socket, "copy-mode-line-numbers")).toBe("absolute");
    }

    await backend.createSession("opts", root, 80, 24, "owner", "o@example");

    expect(showGlobal(socket, "mouse")).toBe("off");
    expect(showGlobal(socket, "history-limit")).toBe("10000");
    // Without this, copies from a tmux attached inside a terminal are lost.
    // S12b: a tmux without get-clipboard cannot refuse a program's clipboard
    // read, so DeckTerm runs it with set-clipboard external instead.
    expect(
      Bun.spawnSync([
        "tmux",
        "-S",
        socket,
        "show-options",
        "-sv",
        "set-clipboard",
      ])
        .stdout.toString()
        .trim(),
    ).toBe(tmuxHasGetClipboard(Bun.which("tmux")!) === false ? "external" : "on");
    if (tmuxVersion() >= 3.08) {
      expect(showGlobal(socket, "theme")).toBe("terminal");
      // goto-line (the scroll indicator's absolute jump) counts from the
      // bottom only while this is off.
      expect(showGlobal(socket, "copy-mode-line-numbers")).toBe("off");
    }
  },
);

// S12b (docs/plans/2026-12-12-terminal-clipboard-design.md): with
// set-clipboard on, a program in a pane can also ASK for the clipboard (OSC 52
// with "?"), and tmux answers with its newest paste buffer (what any pane of
// that server copied) unless get-clipboard is off. A tmux without that option
// cannot refuse, so DeckTerm runs it with set-clipboard external. These run
// DeckTerm's own options on the real tmux programs of this machine (the first
// on PATH, /usr/bin/tmux and DECKTERM_TEST_TMUX), sorted by what each can do.
const TMUX_PROGRAMS = tmuxProgramsOnThisMachine();

async function sessionOn(binary: string) {
  const root = await mkdtemp(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dtso-"));
  roots.push(root);
  const socket = join(root, "tmux", "t.sock");
  const PATH = `${dirname(binary)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const backend = new TmuxTerminalBackend({
    namespace: "t",
    socketPath: socket,
    pipeDir: join(root, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env: { PATH, HOME: root },
  });
  const previous = process.env.PATH;
  process.env.PATH = PATH;
  try {
    await backend.createSession("clip", root, 80, 24, "owner", "o@example");
  } finally {
    process.env.PATH = previous;
  }
  const env = { PATH, HOME: root };
  const ask = (args: string[]) =>
    Bun.spawnSync([binary, "-S", socket, ...args], { env, stdout: "pipe", stderr: "pipe" })
      .stdout.toString()
      .trim();
  // The server really is this program (not another tmux from PATH).
  const version = Bun.spawnSync([binary, "-V"]).stdout.toString().trim();
  expect(`tmux ${ask(["display-message", "-p", "#{version}"])}`).toBe(version);
  // Ends the server the way a person would: every shell gets `exit`, and a
  // tmux server with no session left ends by itself (the cleanup above asks
  // the tmux first on PATH, which cannot talk to a server of another version).
  const finish = async () => {
    for (const pane of ask(["list-panes", "-a", "-F", "#{pane_id}"]).split("\n")) {
      if (pane) ask(["send-keys", "-t", pane, "exit", "Enter"]);
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline) {
      const alive = Bun.spawnSync([binary, "-S", socket, "list-sessions"], { env, stdout: "pipe", stderr: "pipe" });
      if (alive.exitCode !== 0) return;
      await Bun.sleep(100);
    }
  };
  return { root, socket, env, ask, finish };
}

test.skipIf(!TMUX_PROGRAMS.withGetClipboard)(
  `a tmux with get-clipboard (${TMUX_PROGRAMS.withGetClipboard ?? "SKIPPED: none on this machine; set DECKTERM_TEST_TMUX to one, for example a tmux built with scripts/build-tmux.sh"}): DeckTerm's options answer no read, and a program's copy still arrives`,
  async () => {
    const binary = TMUX_PROGRAMS.withGetClipboard!;
    const { root, socket, env, ask, finish } = await sessionOn(binary);
    expect(ask(["show-options", "-sv", "get-clipboard"])).toBe("off");
    expect(ask(["show-options", "-sv", "set-clipboard"])).toBe("on");
    const { reply, buffer } = await probeClipboardRead({ binary, socket, dir: root, env });
    await finish();
    // The copy reached tmux (and, with set-clipboard on, goes on to the
    // browser through the attached client)...
    expect(buffer).toBe(PROBE_SECRET);
    // ...but the read request got no answer.
    expect(reply).toBe("");
  },
);

test.skipIf(!TMUX_PROGRAMS.withoutGetClipboard)(
  `a tmux without get-clipboard (${TMUX_PROGRAMS.withoutGetClipboard ?? "SKIPPED: none on this machine; set DECKTERM_TEST_TMUX to one, for example the distribution's tmux 3.4"}): DeckTerm runs it with set-clipboard external, so a read gets no answer and nothing is kept`,
  async () => {
    const binary = TMUX_PROGRAMS.withoutGetClipboard!;
    const { root, socket, env, ask, finish } = await sessionOn(binary);
    expect(ask(["show-options", "-sv", "set-clipboard"])).toBe("external");
    const { reply, buffer } = await probeClipboardRead({ binary, socket, dir: root, env });
    await finish();
    expect(reply).toBe("");
    expect(buffer).toBe("");
  },
);

test.skipIf(!TMUX_PROGRAMS.withGetClipboard && !TMUX_PROGRAMS.withoutGetClipboard)(
  "askTmuxClipboardRefusal tells the two apart by asking the program, and leaves no folder behind",
  async () => {
    const before = readdirSync(tmpdir().length > 60 ? "/tmp" : tmpdir()).filter((n) => n.startsWith("dkclip-"));
    if (TMUX_PROGRAMS.withGetClipboard) {
      expect(
        await askTmuxClipboardRefusal({ binary: TMUX_PROGRAMS.withGetClipboard, env: { PATH: "/usr/bin:/bin" } }),
      ).toEqual({ status: "can_refuse_reads" });
    }
    if (TMUX_PROGRAMS.withoutGetClipboard) {
      expect(
        await askTmuxClipboardRefusal({ binary: TMUX_PROGRAMS.withoutGetClipboard, env: { PATH: "/usr/bin:/bin" } }),
      ).toEqual({ status: "cannot_refuse_reads" });
    }
    const after = readdirSync(tmpdir().length > 60 ? "/tmp" : tmpdir()).filter((n) => n.startsWith("dkclip-"));
    expect(after.filter((n) => !before.includes(n))).toEqual([]);
  },
);

// S12b, round 2: the tmux server outlives a restart of the service, so one an
// older DeckTerm started keeps its options (set-clipboard on, no
// get-clipboard off) until the next terminal is created. Start-up applies
// today's options to a server that is already running
// (applyServerOptionsIfRunning) and leaves a socket without a server alone.
async function olderServerOn(binary: string) {
  const root = await mkdtemp(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dtso-"));
  roots.push(root);
  const socket = join(root, "tmux", "t.sock");
  await mkdir(join(root, "tmux"), { recursive: true });
  const PATH = `${dirname(binary)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
  const env = { PATH, HOME: root };
  const tmux = (args: string[]) =>
    Bun.spawnSync([binary, "-S", socket, ...args], { env, stdout: "pipe", stderr: "pipe" });
  // tmux's own defaults, one session, then set-clipboard on as an older
  // DeckTerm left it.
  const started = Bun.spawnSync(
    [binary, "-f", "/dev/null", "-S", socket, "new-session", "-d", "-s", "older", "/bin/sh"],
    { env, stdout: "pipe", stderr: "pipe" },
  );
  expect(started.exitCode).toBe(0);
  expect(tmux(["set-option", "-s", "set-clipboard", "on"]).exitCode).toBe(0);
  const backend = new TmuxTerminalBackend({
    namespace: "t",
    socketPath: socket,
    pipeDir: join(root, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env,
  });
  const ask = (args: string[]) => tmux(args).stdout.toString().trim();
  const finish = async () => {
    for (const pane of ask(["list-panes", "-a", "-F", "#{pane_id}"]).split("\n")) {
      if (pane) tmux(["send-keys", "-t", pane, "exit", "Enter"]);
    }
    const deadline = Date.now() + 5_000;
    while (Date.now() < deadline && tmux(["list-sessions"]).exitCode === 0) await Bun.sleep(100);
  };
  return { root, socket, env, ask, backend, finish, PATH };
}

for (const [kind, binary] of [
  ["with", TMUX_PROGRAMS.withGetClipboard],
  ["without", TMUX_PROGRAMS.withoutGetClipboard],
] as const) {
  test.skipIf(!binary)(
    `a tmux server an older DeckTerm left running (tmux ${kind} get-clipboard: ${binary ?? "SKIPPED: none on this machine; set DECKTERM_TEST_TMUX"}) gets today's options at start-up and answers no clipboard read`,
    async () => {
      const { root, socket, env, ask, backend, finish, PATH } = await olderServerOn(binary!);
      try {
        const previous = process.env.PATH;
        process.env.PATH = PATH;
        let outcome: string;
        try {
          outcome = await backend.applyServerOptionsIfRunning();
        } finally {
          process.env.PATH = previous;
        }
        expect(outcome).toBe("applied");
        if (kind === "with") {
          expect(ask(["show-options", "-sv", "get-clipboard"])).toBe("off");
          expect(ask(["show-options", "-sv", "set-clipboard"])).toBe("on");
        } else {
          expect(ask(["show-options", "-sv", "set-clipboard"])).toBe("external");
        }
        // The session the older DeckTerm left is still there.
        expect(ask(["list-sessions", "-F", "#{session_name}"])).toBe("older");
        const { reply } = await probeClipboardRead({ binary: binary!, socket, dir: root, env });
        expect(reply).toBe("");
      } finally {
        await finish();
      }
    },
  );
}

test.skipIf(!TMUX_AVAILABLE)(
  "with no tmux server running, applyServerOptionsIfRunning starts none and does not throw",
  async () => {
    const root = await mkdtemp(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dtso-"));
    roots.push(root);
    const socket = join(root, "tmux", "t.sock");
    const backend = new TmuxTerminalBackend({
      namespace: "t",
      socketPath: socket,
      pipeDir: join(root, "pipes"),
      shellCommandResolver: async () => ["/bin/sh"],
      env: { PATH: process.env.PATH, HOME: root },
    });
    expect(await backend.applyServerOptionsIfRunning()).toBe("no_server");
    expect(existsSync(socket)).toBe(false);
  },
);

// Review point 1 (round 3). tmux stops a command sequence at the first
// command that fails, so the three clipboard commands come first: nothing
// before them can keep them from running.
test("the clipboard commands are the first three of DeckTerm's server option sequence", () => {
  const commands: string[][] = [[]];
  for (const arg of TMUX_SERVER_OPTION_COMMANDS) {
    if (arg === ";") commands.push([]);
    else commands[commands.length - 1].push(arg);
  }
  expect(commands.slice(0, 3)).toEqual([
    ["set-option", "-sq", "get-clipboard", "off"],
    ["set-option", "-s", "set-clipboard", "external"],
    ["if-shell", "-F", "#{==:#{get-clipboard},off}", "set-option -s set-clipboard on"],
  ]);
});

// A stand-in tmux on a private PATH: list-sessions answers (a server runs);
// the option sequence fails its first `fails` times, then succeeds. Every call
// is logged.
async function standInTmux(
  fails: number,
  // The question `list-sessions`: fails its first `fails` times with `said`
  // on stderr, then answers.
  list: { fails: number; said: string } = { fails: 0, said: "" },
) {
  const root = await mkdtemp(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dtso-"));
  roots.push(root);
  const bin = join(root, "bin");
  await mkdir(bin, { recursive: true });
  const log = join(root, "calls");
  const count = join(root, "count");
  const listCount = join(root, "list-count");
  await Bun.write(
    join(bin, "tmux"),
    [
      "#!/bin/bash",
      `printf '%s\\n' "$*" >> '${log}'`,
      'case "$*" in',
      "  *list-sessions*)",
      `    l=$(cat '${listCount}' 2>/dev/null || echo 0); l=$((l + 1)); echo "$l" > '${listCount}'`,
      `    if [ "$l" -le ${list.fails} ]; then echo '${list.said}' >&2; exit 1; fi`,
      "    exit 0 ;;",
      "  *set-clipboard*)",
      `    n=$(cat '${count}' 2>/dev/null || echo 0); n=$((n + 1)); echo "$n" > '${count}'`,
      `    if [ "$n" -le ${fails} ]; then echo "stand-in refusal" >&2; exit 1; fi`,
      "    exit 0 ;;",
      "esac",
      "exit 0",
      "",
    ].join("\n"),
  );
  await chmod(join(bin, "tmux"), 0o755);
  const PATH = `${bin}:/usr/bin:/bin`;
  const socket = join(root, "tmux", "t.sock");
  const backend = new TmuxTerminalBackend({
    namespace: "t",
    socketPath: socket,
    pipeDir: join(root, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env: { PATH, HOME: root },
  });
  const optionCalls = () =>
    existsSync(log)
      ? readFileSync(log, "utf8").split("\n").filter((line) => line.includes("set-clipboard")).length
      : 0;
  return { backend, PATH, optionCalls, socket };
}

async function withPath<T>(PATH: string, fn: () => Promise<T>): Promise<T> {
  const previous = process.env.PATH;
  process.env.PATH = PATH;
  try {
    return await fn();
  } finally {
    process.env.PATH = previous;
  }
}

function captureConsole() {
  const lines: string[] = [];
  const real = { log: console.log, error: console.error };
  console.log = (...args: unknown[]) => void lines.push(args.join(" "));
  console.error = (...args: unknown[]) => void lines.push(args.join(" "));
  return { lines, restore: () => Object.assign(console, real) };
}

test("a start-up application that failed is tried again in the background and applies the options on the next try, with one line", async () => {
  const { backend, PATH, optionCalls } = await standInTmux(1);
  const out = captureConsole();
  try {
    await withPath(PATH, async () => {
      expect(await backend.applyServerOptionsIfRunning()).toBe("failed");
      expect(await backend.retryServerOptions({ intervalMs: 10, attempts: 10 })).toBe("applied");
    });
  } finally {
    out.restore();
  }
  expect(optionCalls()).toBe(2);
  expect(out.lines.filter((l) => l.includes("server options"))).toHaveLength(1);
  expect(out.lines.join("\n")).toContain("applied to the running tmux server on try 1");
});

test("the retry stops after its bound with one line, and stops early once a terminal's creation applied the options", async () => {
  const stubborn = await standInTmux(1_000);
  const out = captureConsole();
  try {
    await withPath(stubborn.PATH, async () => {
      expect(await stubborn.backend.retryServerOptions({ intervalMs: 5, attempts: 3 })).toBe("gave_up");
    });
  } finally {
    out.restore();
  }
  expect(stubborn.optionCalls()).toBe(3);
  expect(out.lines.filter((l) => l.includes("server options"))).toHaveLength(1);
  expect(out.lines.join("\n")).toContain("gave up after 3 tries");

  // A terminal created meanwhile set the options: the retry stops without
  // asking tmux again.
  const later = await standInTmux(1);
  await withPath(later.PATH, async () => {
    expect(await later.backend.applyServerOptionsIfRunning()).toBe("failed");
    await (later.backend as any).ensureServerOptions();
    expect(later.optionCalls()).toBe(2);
    const quiet = captureConsole();
    try {
      expect(await later.backend.retryServerOptions({ intervalMs: 5, attempts: 10 })).toBe("applied_elsewhere");
    } finally {
      quiet.restore();
    }
  });
  expect(later.optionCalls()).toBe(2);
});

test("ensureServerOptions reads the exit code: one error line until it next succeeds, and the terminal is still created", async () => {
  const { backend, PATH } = await standInTmux(2);
  const out = captureConsole();
  try {
    await withPath(PATH, async () => {
      await (backend as any).ensureServerOptions();
      await (backend as any).ensureServerOptions();
      await (backend as any).ensureServerOptions();
    });
  } finally {
    out.restore();
  }
  const errors = out.lines.filter((l) => l.includes("server options"));
  expect(errors).toHaveLength(1);
  expect(errors[0]).toContain("exit 1");
  expect(errors[0]).toContain("still created");
  expect((backend as any).serverOptionsApplied).toBe(true);
});

// Re-check of review point 1. A question to tmux that fails means "no server"
// only with proof that nobody listens: the socket file is missing, or tmux
// says so in its own words (a stale socket). Any other failure (a lost
// answer, a refused permission, a client that could not start) is a failure,
// and the start-up application is tried again.
async function leaveSocketFile(socket: string) {
  await mkdir(dirname(socket), { recursive: true });
  await Bun.write(socket, "");
}

test("a question to tmux that fails while its socket is there is not 'no server': it is tried again until the options are applied", async () => {
  const { backend, PATH, optionCalls, socket } = await standInTmux(0, {
    fails: 1,
    said: "server exited unexpectedly",
  });
  await leaveSocketFile(socket);
  const out = captureConsole();
  try {
    await withPath(PATH, async () => {
      expect(await backend.applyServerOptionsIfRunning()).toBe("failed");
      expect(await backend.retryServerOptions({ intervalMs: 10, attempts: 10 })).toBe("applied");
    });
  } finally {
    out.restore();
  }
  expect(optionCalls()).toBe(1);
  expect(out.lines.join("\n")).toContain("applied to the running tmux server on try 1");
});

test("'no server' is said only with proof: tmux's own words about a stale socket, or no socket file at all", async () => {
  const stale = await standInTmux(0, {
    fails: 1_000,
    said: "no server running on /tmp/x.sock",
  });
  await leaveSocketFile(stale.socket);
  await withPath(stale.PATH, async () => {
    expect(await stale.backend.applyServerOptionsIfRunning()).toBe("no_server");
  });
  // No socket file: nobody can listen, whatever the failed question printed
  // (the system's message for a missing file comes in the machine's language).
  const absent = await standInTmux(0, { fails: 1_000, said: "chyba spojení" });
  await withPath(absent.PATH, async () => {
    expect(await absent.backend.applyServerOptionsIfRunning()).toBe("no_server");
  });
  expect(stale.optionCalls() + absent.optionCalls()).toBe(0);
});

// The slice's own review: only a socket file that is proved missing counts.
// A socket path that cannot be read (here a link to itself; a refused
// permission or a disk error read the same way) proves nothing, so the
// failed question stays a failure and is tried again.
test("a socket path that cannot be read is no proof that no server runs", async () => {
  const { backend, PATH, socket } = await standInTmux(0, {
    fails: 1_000,
    said: "chyba spojení",
  });
  await mkdir(dirname(socket), { recursive: true });
  await symlink(socket, socket);
  await withPath(PATH, async () => {
    expect(await backend.applyServerOptionsIfRunning()).toBe("failed");
  });
});

// Audit of 2026-12-11: tmux fixes a window's history limit when the window is
// made, so an option set after new-session comes too late for the first
// window of a server that very new-session started. People run an agent for
// days in the first terminal after a restart and read its scrollback on the
// phone. Measured by output, on every tmux program of this machine: a fresh
// server, its first terminal and a second one, 12,000 numbered lines in each.
async function fillAndMeasure(
  binary: string,
  socket: string,
  env: Record<string, string | undefined>,
  backend: TmuxTerminalBackend,
  session: string,
) {
  const tmux = (args: string[]) =>
    Bun.spawnSync([binary, "-S", socket, ...args], { env, stdout: "pipe", stderr: "pipe" })
      .stdout.toString();
  // The quotes keep the typed command line itself from matching the marker.
  tmux(["send-keys", "-t", session, "seq 1 12000; echo FIN''ISHED", "Enter"]);
  const deadline = Date.now() + 20_000;
  while (!/^FINISHED$/m.test(tmux(["capture-pane", "-p", "-t", session]))) {
    if (Date.now() > deadline) throw new Error(`${session}: the numbers did not finish`);
    await Bun.sleep(100);
  }
  const [limit, size] = tmux(["display-message", "-p", "-t", session, "#{history_limit} #{history_size}"])
    .trim()
    .split(" ")
    .map(Number);
  // DeckTerm's own scrollback read (what a reconnecting page is sent).
  const numbers = (await backend.capture(session))
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => /^\d+$/.test(line))
    .map(Number);
  return { limit, size, held: numbers.length, oldest: numbers[0], newest: numbers[numbers.length - 1] };
}

for (const [kind, binary] of [
  ["with", TMUX_PROGRAMS.withGetClipboard],
  ["without", TMUX_PROGRAMS.withoutGetClipboard],
] as const) {
  test.skipIf(!binary)(
    `the first terminal of a fresh tmux server keeps 10,000 lines of history, like the second (tmux ${kind} get-clipboard: ${binary ?? "SKIPPED: none on this machine; set DECKTERM_TEST_TMUX"})`,
    async () => {
      const root = await mkdtemp(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dtso-"));
      roots.push(root);
      const socket = join(root, "tmux", "t.sock");
      const PATH = `${dirname(binary!)}:${process.env.PATH ?? "/usr/bin:/bin"}`;
      const env = { PATH, HOME: root };
      const backend = new TmuxTerminalBackend({
        namespace: "t",
        socketPath: socket,
        pipeDir: join(root, "pipes"),
        shellCommandResolver: async () => ["/bin/sh"],
        env,
      });
      const tmux = (args: string[]) =>
        Bun.spawnSync([binary!, "-S", socket, ...args], { env, stdout: "pipe", stderr: "pipe" });
      // Truly fresh: no server listens on this socket yet.
      expect(tmux(["list-sessions"]).exitCode).not.toBe(0);
      try {
        const [made1, made2] = await withPath(PATH, async () => [
          await backend.createSession("first", root, 80, 24, "owner", "o@example"),
          await backend.createSession("second", root, 80, 24, "owner", "o@example"),
        ]);
        const version = tmux(["display-message", "-p", "#{version}"]).stdout.toString().trim();
        const first = await fillAndMeasure(binary!, socket, env, backend, made1.sessionName);
        const second = await fillAndMeasure(binary!, socket, env, backend, made2.sessionName);
        console.log(`[history] tmux ${version} first: ${JSON.stringify(first)} second: ${JSON.stringify(second)}`);
        for (const pane of [first, second]) {
          expect(pane.limit).toBe(10000);
          // tmux drops a tenth of a full history at a time, so a full one
          // holds between 9,000 and 10,000 lines.
          expect(pane.size).toBeGreaterThanOrEqual(9000);
          expect(pane.newest).toBe(12000);
          expect(pane.oldest).toBeLessThanOrEqual(3500);
          expect(pane.held).toBe(12000 - pane.oldest + 1);
        }
      } finally {
        // Ends the server the way a person would: every shell gets exit.
        const ask = (args: string[]) => tmux(args).stdout.toString().trim();
        for (const pane of ask(["list-panes", "-a", "-F", "#{pane_id}"]).split("\n")) {
          if (pane) tmux(["send-keys", "-t", pane, "exit", "Enter"]);
        }
        const deadline = Date.now() + 5_000;
        while (Date.now() < deadline && tmux(["list-sessions"]).exitCode === 0) await Bun.sleep(100);
      }
    },
    60_000,
  );
}

// The history fix moved the limit's words into a constant of its own; the
// option sequence every server gets stays word for word what it was.
test("DeckTerm's server option sequence is unchanged by the first-window history fix", () => {
  expect([...TMUX_SERVER_OPTION_COMMANDS]).toEqual([
    "set-option", "-sq", "get-clipboard", "off", ";",
    "set-option", "-s", "set-clipboard", "external", ";",
    "if-shell", "-F", "#{==:#{get-clipboard},off}", "set-option -s set-clipboard on", ";",
    "set-option", "-g", "history-limit", "10000", ";",
    "set-option", "-g", "mouse", "off", ";",
    "set-option", "-gq", "copy-mode-line-numbers", "off", ";",
    "set-option", "-gq", "theme", "terminal",
  ]);
});
