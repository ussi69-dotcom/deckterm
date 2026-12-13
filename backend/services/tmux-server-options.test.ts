import { afterEach, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { existsSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { TmuxTerminalBackend } from "./tmux-terminal-backend";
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
