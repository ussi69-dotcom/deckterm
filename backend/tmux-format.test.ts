import { afterEach, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { tmuxFormatLiteral, tmuxPipeCommandLiteral } from "./tmux-format";
import { TmuxTerminalBackend } from "./services/tmux-terminal-backend";

// tmux expands the start folder of new-session and the command of pipe-pane
// as formats. A folder name is free text (a cloned repository can bring any
// name), so it must reach tmux literally: no #{...} replaced, no #(...) run,
// no #S alias expanded. The two real-tmux cases fail without the escaping:
// the terminal would open somewhere else, and the transcript would be
// written to a path that does not exist.

test("every # is doubled and nothing else changes", () => {
  expect(tmuxFormatLiteral("/srv/work")).toBe("/srv/work");
  expect(tmuxFormatLiteral("")).toBe("");
  expect(tmuxFormatLiteral("a#b")).toBe("a##b");
  expect(tmuxFormatLiteral("#(touch x) #{pane_pid} #S ##")).toBe(
    "##(touch x) ##{pane_pid} ##S ####",
  );
  // The start folder keeps its % (tmux applies no time format there).
  expect(tmuxFormatLiteral("50%off")).toBe("50%off");
});

test("the pipe command doubles % as well as #", () => {
  expect(tmuxPipeCommandLiteral("cat >> '/x/50%off #S %Y'")).toBe(
    "cat >> '/x/50%%off ##S %%Y'",
  );
});

const TMUX_AVAILABLE = Boolean(Bun.which("tmux"));
const dirs: string[] = [];

function freshDir(): string {
  // Short prefix: a unix socket path is capped near 108 bytes.
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "dtf-")));
  dirs.push(dir);
  return dir;
}

function tmux(socketPath: string, args: string[]) {
  return Bun.spawnSync(["tmux", "-S", socketPath, ...args], {
    stdout: "pipe",
    stderr: "pipe",
  });
}

async function waitFor(check: () => boolean) {
  for (let attempt = 0; attempt < 150 && !check(); attempt += 1) {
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
  "a terminal opens in a folder whose name holds tmux format text, literally",
  async () => {
    const dir = freshDir();
    const socketPath = join(dir, "t.sock");
    // A replaced variable, an alias, a command and a lone # at the end.
    const folder = join(dir, "w#{l:x} #S #(true) c#");
    mkdirSync(folder);
    const backend = new TmuxTerminalBackend({
      namespace: "fmt",
      socketPath,
      pipeDir: join(dir, "pipes"),
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: process.env,
      configFile: "/dev/null",
    });

    const session = await backend.createSession(
      "c1",
      folder,
      80,
      24,
      "owner",
      "owner@example.test",
    );

    const shown = tmux(socketPath, [
      "display-message",
      "-p",
      "-t",
      session.sessionName,
      "#{pane_current_path}",
    ])
      .stdout.toString()
      .replace(/\n$/, "");
    expect(shown).toBe(folder);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "the transcript is written to a pipe folder whose name holds a #, literally",
  async () => {
    const dir = freshDir();
    const socketPath = join(dir, "t.sock");
    const backend = new TmuxTerminalBackend({
      namespace: "fmt",
      socketPath,
      // #S is tmux's alias for the session name.
      pipeDir: join(dir, "pi#Spes"),
      shellCommandResolver: async () => ["/bin/sh"],
      env: process.env,
      configFile: "/dev/null",
    });

    const session = await backend.createSession(
      "p1",
      dir,
      80,
      24,
      "owner",
      "owner@example.test",
    );
    expect(session.pipePath).toBe(
      join(dir, "pi#Spes", `${session.sessionName}.log`),
    );
    tmux(socketPath, [
      "send-keys",
      "-t",
      session.sessionName,
      "echo PIPE-MARK",
      "Enter",
    ]);

    expect(
      await waitFor(
        () =>
          existsSync(session.pipePath!) &&
          readFileSync(session.pipePath!, "utf8").includes("PIPE-MARK"),
      ),
    ).toBe(true);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "the transcript is written to a pipe folder whose name holds a time format (%Y), literally",
  async () => {
    const dir = freshDir();
    const socketPath = join(dir, "t.sock");
    const backend = new TmuxTerminalBackend({
      namespace: "fmt",
      socketPath,
      // tmux also runs the pipe command through strftime: %Y is the year.
      pipeDir: join(dir, "pi%Ypes 50%off"),
      shellCommandResolver: async () => ["/bin/sh"],
      env: process.env,
      configFile: "/dev/null",
    });

    const session = await backend.createSession(
      "t1",
      dir,
      80,
      24,
      "owner",
      "owner@example.test",
    );
    tmux(socketPath, [
      "send-keys",
      "-t",
      session.sessionName,
      "echo PIPE-MARK",
      "Enter",
    ]);

    expect(
      await waitFor(
        () =>
          existsSync(session.pipePath!) &&
          readFileSync(session.pipePath!, "utf8").includes("PIPE-MARK"),
      ),
    ).toBe(true);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a terminal opens in a folder whose name holds a % (no time format is applied to the start folder)",
  async () => {
    const dir = freshDir();
    const socketPath = join(dir, "t.sock");
    const folder = join(dir, "50%off %Y %%");
    mkdirSync(folder);
    const backend = new TmuxTerminalBackend({
      namespace: "fmt",
      socketPath,
      pipeDir: join(dir, "pipes"),
      shellCommandResolver: async () => ["/bin/sh", "-c", "sleep 30"],
      env: process.env,
      configFile: "/dev/null",
    });

    const session = await backend.createSession(
      "c2",
      folder,
      80,
      24,
      "owner",
      "owner@example.test",
    );

    const shown = tmux(socketPath, [
      "display-message",
      "-p",
      "-t",
      session.sessionName,
      "#{pane_current_path}",
    ])
      .stdout.toString()
      .replace(/\n$/, "");
    expect(shown).toBe(folder);
  },
);
