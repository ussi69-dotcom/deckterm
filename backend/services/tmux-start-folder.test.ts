import { afterEach, expect, test } from "bun:test";
import { mkdirSync, mkdtempSync, readFileSync, readlinkSync, realpathSync, rmSync, rmdirSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  buildPaneStartCommand,
  PANE_ENV_PROGRAM,
  PANE_SH_PROGRAM,
  PANE_START_SCRIPT,
  TmuxTerminalBackend,
} from "./tmux-terminal-backend";
import { tmuxArgumentLiteral } from "../tmux-format";

// Production finding of 13 December 2026: a new terminal began with
// "getcwd() failed" and showed the folder of an older DeckTerm release.
//
// The tmux server outlives a restart of DeckTerm (KillMode=process), and a
// server that DeckTerm started itself kept DeckTerm's own folder, a release
// folder, as its working folder. When the deploy later removed that release,
// the folder of the running server was gone. tmux 3.8 changes into a new
// pane's folder (new-session -c) only when it can read its own folder first
// (spawn.c: "if (getcwd(...) != NULL) chdir(...)"), so every new pane started
// in the removed folder, whatever -c said.
//
// These run the real tmux and read the folders from /proc (Linux).

const TMUX_AVAILABLE = Boolean(Bun.which("tmux")) && process.platform === "linux";
const roots: string[] = [];

// A short folder: a tmux socket path must stay under about 100 characters.
function freshRoot(): string {
  const base = tmpdir().length > 60 ? "/tmp" : tmpdir();
  const root = realpathSync(mkdtempSync(join(base, "dtsf-")));
  roots.push(root);
  return root;
}

function tmux(socket: string, args: string[], cwd?: string) {
  return Bun.spawnSync(["tmux", "-S", socket, ...args], {
    cwd,
    env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: "/" },
    stdout: "pipe",
    stderr: "pipe",
  });
}

function ask(socket: string, args: string[]): string {
  return tmux(socket, args).stdout.toString().trim();
}

function folderOf(pid: number | string): string {
  return readlinkSync(`/proc/${pid}/cwd`);
}

// The pane's first program changes folder a moment after tmux starts it.
async function settledFolderOf(pid: number | string, want: string): Promise<string> {
  let seen = folderOf(pid);
  for (let i = 0; i < 50 && seen !== want; i++) {
    await Bun.sleep(20);
    seen = folderOf(pid);
  }
  return seen;
}

function childrenOf(pid: number | string): string[] {
  try {
    return readFileSync(`/proc/${pid}/task/${pid}/children`, "utf8").trim().split(/\s+/).filter(Boolean);
  } catch {
    return [];
  }
}

function commandOf(pid: string): string {
  try {
    return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").join(" ").trim();
  } catch {
    return "";
  }
}

// The pipe-log writers (pipe-pane runs "sh -c ... exec cat >> log") are
// children of the tmux server, like the panes.
async function pipeWriters(serverPid: string): Promise<string[]> {
  for (let i = 0; i < 50; i++) {
    const found = childrenOf(serverPid).filter((pid) => /^cat\b/.test(commandOf(pid)));
    if (found.length) return found;
    await Bun.sleep(20);
  }
  return [];
}

// Ends a scratch server the way a person would: every shell gets exit, and a
// tmux server with no session left ends by itself.
async function finish(socket: string) {
  for (const pane of ask(socket, ["list-panes", "-a", "-F", "#{pane_id}"]).split("\n")) {
    if (pane) tmux(socket, ["send-keys", "-t", pane, "exit", "Enter"]);
  }
  const deadline = Date.now() + 5_000;
  while (Date.now() < deadline && tmux(socket, ["list-sessions"]).exitCode === 0) {
    await Bun.sleep(50);
  }
}

const sockets: string[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) await finish(socket);
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function backendFor(root: string, socket: string) {
  return new TmuxTerminalBackend({
    namespace: "sf",
    socketPath: socket,
    pipeDir: join(root, "pipes"),
    shellCommandResolver: async () => ["/bin/sh"],
    env: { PATH: process.env.PATH, HOME: root },
    configFile: "/dev/null",
  });
}

test.skipIf(!TMUX_AVAILABLE)(
  "a tmux server that already runs in a removed folder: a new session starts in the folder asked for, and its pipe-log writer does not keep the removed folder",
  async () => {
    const root = freshRoot();
    const socket = join(root, "t.sock");
    const gone = join(root, "old-release");
    const want = join(root, "work");
    mkdirSync(gone);
    mkdirSync(want);
    // An older DeckTerm started this server from its release folder...
    expect(
      tmux(socket, ["-f", "/dev/null", "new-session", "-d", "-s", "older", "/bin/sh"], gone).exitCode,
    ).toBe(0);
    sockets.push(socket);
    const serverPid = ask(socket, ["display-message", "-p", "#{pid}"]);
    // ...and a later deploy removed that folder.
    rmdirSync(gone);
    expect(folderOf(serverPid)).toBe(`${gone} (deleted)`);

    const session = await backendFor(root, socket).createSession("sf1", want, 80, 24, "owner", "o@example");

    const panePid = ask(socket, ["display-message", "-p", "-t", session.sessionName, "#{pane_pid}"]);
    expect(await settledFolderOf(panePid, want)).toBe(want);
    // The shell is told where it is, as tmux does when it changes folder.
    const environ = readFileSync(`/proc/${panePid}/environ`, "utf8").split("\0");
    expect(environ).toContain(`PWD=${want}`);
    // The pipe-log writer of the new session does not hold the removed folder.
    const writers = await pipeWriters(serverPid);
    expect(writers.length).toBeGreaterThan(0);
    for (const pid of writers) expect(folderOf(pid)).toBe("/");
    // The tmux server was not restarted, and the session it already held runs on.
    expect(ask(socket, ["display-message", "-p", "#{pid}"])).toBe(serverPid);
    expect(ask(socket, ["list-sessions", "-F", "#{session_name}"]).split("\n")).toContain("older");
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a tmux server that DeckTerm starts keeps / as its own folder, whatever folder DeckTerm runs in, and so do its pipe-log writers",
  async () => {
    const root = freshRoot();
    const socket = join(root, "t.sock");
    const release = join(root, "release");
    const want = join(root, "work");
    mkdirSync(release);
    mkdirSync(want);
    const backend = backendFor(root, socket);
    // DeckTerm runs from its release folder.
    const before = process.cwd();
    process.chdir(release);
    try {
      await backend.createSession("sf2", want, 80, 24, "owner", "o@example");
    } finally {
      process.chdir(before);
    }
    sockets.push(socket);
    const serverPid = ask(socket, ["display-message", "-p", "#{pid}"]);
    expect(folderOf(serverPid)).toBe("/");
    const writers = await pipeWriters(serverPid);
    expect(writers.length).toBeGreaterThan(0);
    for (const pid of writers) expect(folderOf(pid)).toBe("/");
    // Removing the release folder now changes nothing for the next session.
    rmdirSync(release);
    const next = await backend.createSession("sf3", want, 80, 24, "owner", "o@example");
    const panePid = ask(socket, ["display-message", "-p", "-t", next.sessionName, "#{pane_pid}"]);
    expect(await settledFolderOf(panePid, want)).toBe(want);
  },
);

test("a socket, pipe folder or config file given as a relative path is made absolute, so tmux calls made from / still find them", () => {
  const backend = new TmuxTerminalBackend({
    namespace: "sf",
    socketPath: "rel/t.sock",
    pipeDir: "rel/pipes",
    shellCommandResolver: async () => ["/bin/sh"],
    configFile: "rel/tmux.conf",
  });
  expect(backend.socketPath).toBe(resolve("rel/t.sock"));
  expect(backend.pipeDir).toBe(resolve("rel/pipes"));
  expect((backend as any).configFile).toBe(resolve("rel/tmux.conf"));
});

// Round 2 amendment: the cases round 1 left unwrapped. On a tmux server
// whose own folder was removed, tmux neither changes folder nor falls back
// to the home folder, so each of these used to start in the removed folder.

// An older server started from a folder that is then removed; its panes'
// home folder is `home`.
function olderServerInRemovedFolder(root: string, paneEnv: Record<string, string> = {}) {
  const socket = join(root, "t.sock");
  const gone = join(root, "old-release");
  const home = join(root, "home");
  mkdirSync(gone);
  mkdirSync(home);
  const started = Bun.spawnSync(
    ["tmux", "-f", "/dev/null", "-S", socket, "new-session", "-d", "-s", "older", "/bin/sh"],
    {
      cwd: gone,
      env: { PATH: process.env.PATH ?? "/usr/bin:/bin", HOME: home, ...paneEnv },
      stdout: "pipe",
      stderr: "pipe",
    },
  );
  expect(started.exitCode).toBe(0);
  sockets.push(socket);
  rmdirSync(gone);
  const serverPid = ask(socket, ["display-message", "-p", "#{pid}"]);
  expect(folderOf(serverPid)).toBe(`${gone} (deleted)`);
  return { socket, home, serverPid };
}

function paneOf(socket: string, sessionName: string) {
  const pid = ask(socket, ["display-message", "-p", "-t", sessionName, "#{pane_pid}"]);
  const environ = () => readFileSync(`/proc/${pid}/environ`, "utf8").split("\0");
  return { pid, environ };
}

async function startsIn(root: string, folder: string, expected: string) {
  const { socket } = olderServerInRemovedFolder(root);
  const session = await backendFor(root, socket).createSession("sfx", folder, 80, 24, "owner", "o@example");
  const pane = paneOf(socket, session.sessionName);
  expect(await settledFolderOf(pane.pid, expected)).toBe(expected);
  expect(pane.environ()).toContain(`PWD=${expected}`);
}

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a folder whose name holds a space and a # starts there",
  async () => {
    const root = freshRoot();
    const folder = join(root, "a b #S #{pane_id} x");
    mkdirSync(folder);
    await startsIn(root, folder, folder);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a folder whose name holds a single quote starts there",
  async () => {
    const root = freshRoot();
    const folder = join(root, "it's here");
    mkdirSync(folder);
    await startsIn(root, folder, folder);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a folder that does not exist ends in the home folder, with PWD set to it",
  async () => {
    const root = freshRoot();
    await startsIn(root, join(root, "not-there"), join(root, "home"));
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a folder that is not absolute ends in the home folder",
  async () => {
    const root = freshRoot();
    await startsIn(root, "relative/folder", join(root, "home"));
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a command given as one string still runs through tmux's shell, with the same meaning, in the folder asked for",
  async () => {
    const root = freshRoot();
    const { socket } = olderServerInRemovedFolder(root);
    const want = join(root, "work");
    mkdirSync(want);
    const out = join(root, "said.txt");
    // A command line: a shell variable, arithmetic, a redirection and exec.
    const line = `n=$((40+2)); echo "$n $(pwd)" > '${out}'; exec /bin/sh`;
    const backend = new TmuxTerminalBackend({
      namespace: "sf",
      socketPath: socket,
      pipeDir: join(root, "pipes"),
      shellCommandResolver: async () => [line],
      env: { PATH: process.env.PATH, HOME: root },
      configFile: "/dev/null",
    });
    const session = await backend.createSession("sfl", want, 80, 24, "owner", "o@example");
    const pane = paneOf(socket, session.sessionName);
    expect(await settledFolderOf(pane.pid, want)).toBe(want);
    let said = "";
    for (let i = 0; i < 50 && !said; i++) {
      try {
        said = readFileSync(out, "utf8").trim();
      } catch {
        await Bun.sleep(20);
      }
    }
    expect(said).toBe(`42 ${want}`);
    // exec replaced the wrapper and the command line's shell: the pane's own
    // process is now the last program of the line.
    expect(commandOf(pane.pid)).toBe("/bin/sh");
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server, on a machine whose env has no -C: the same wrapper still starts the pane in the folder asked for",
  async () => {
    const root = freshRoot();
    const { socket } = olderServerInRemovedFolder(root);
    const want = join(root, "work");
    mkdirSync(want);
    const backend = backendFor(root, socket);
    (backend as any).envChdirSupport = Promise.resolve(false);
    const session = await backend.createSession("sfn", want, 80, 24, "owner", "o@example");
    const pane = paneOf(socket, session.sessionName);
    expect(await settledFolderOf(pane.pid, want)).toBe(want);
    expect(pane.environ()).toContain(`PWD=${want}`);
  },
);

test("the pane command: one start wrapper in every case, started from / through env -C when env has it", () => {
  const shell = ["/bin/bash", "--rcfile", "/x/rc", "-i"];
  const wrapped = (cwd: string, program: string[]) => [
    PANE_SH_PROGRAM,
    "-c",
    PANE_START_SCRIPT,
    "deckterm-start",
    cwd,
    ...program,
  ];
  expect(
    buildPaneStartCommand({ cwd: "/srv/acme", command: shell, defaultShell: "/bin/bash", envCanChangeFolder: true, shAvailable: true }),
  ).toEqual([PANE_ENV_PROGRAM, "-C", "/", ...wrapped("/srv/acme", shell)]);
  // Without env -C: the same wrapper, started where tmux starts it.
  expect(
    buildPaneStartCommand({ cwd: "/srv/acme", command: shell, defaultShell: "/bin/bash", envCanChangeFolder: false, shAvailable: true }),
  ).toEqual(wrapped("/srv/acme", shell));
  // A missing or relative folder is the wrapper's to handle: passed as it is.
  expect(
    buildPaneStartCommand({ cwd: "srv/acme", command: shell, defaultShell: "/bin/bash", envCanChangeFolder: false, shAvailable: true }),
  ).toEqual(wrapped("srv/acme", shell));
  // A one-string command line goes to tmux's default shell with -c.
  expect(
    buildPaneStartCommand({ cwd: "/srv/acme", command: ["sleep 30"], defaultShell: "/bin/zsh", envCanChangeFolder: false, shAvailable: true }),
  ).toEqual(wrapped("/srv/acme", ["/bin/zsh", "-c", "sleep 30"]));
  // No /bin/sh, or no command: as it is.
  expect(
    buildPaneStartCommand({ cwd: "/srv/acme", command: shell, defaultShell: "/bin/bash", envCanChangeFolder: true, shAvailable: false }),
  ).toEqual(shell);
  expect(buildPaneStartCommand({ cwd: "/srv/acme", command: [], defaultShell: "/bin/sh", envCanChangeFolder: true, shAvailable: true })).toEqual([]);
});

// Round 5 (the independent review, findings 8, 10, 11, 12).

test("an argument for the tmux command line that ends in ; gets one backslash before that last ;, and nothing else changes", () => {
  expect(tmuxArgumentLiteral("/srv/x;")).toBe("/srv/x\\;");
  expect(tmuxArgumentLiteral(";")).toBe("\\;");
  // A backslash already before the ; stays, and the added one comes after it.
  expect(tmuxArgumentLiteral("a\\;")).toBe("a\\\\;");
  expect(tmuxArgumentLiteral("a;b")).toBe("a;b");
  expect(tmuxArgumentLiteral("plain")).toBe("plain");
  expect(tmuxArgumentLiteral("")).toBe("");
});

async function startsInOnNewServer(folder: string, expected = folder) {
  const root = freshRoot();
  const socket = join(root, "t.sock");
  const session = await backendFor(root, socket).createSession("sfs", folder, 80, 24, "owner", "o@example");
  sockets.push(socket);
  const pane = paneOf(socket, session.sessionName);
  expect(await settledFolderOf(pane.pid, expected)).toBe(expected);
  expect(pane.environ()).toContain(`PWD=${expected}`);
}

test.skipIf(!TMUX_AVAILABLE)(
  "a folder whose name ends in ; reaches tmux as it is: the session starts there",
  async () => {
    const holder = freshRoot();
    const folder = join(holder, "ends;");
    mkdirSync(folder);
    await startsInOnNewServer(folder);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a folder named a;b reaches tmux as it is: the session starts there",
  async () => {
    const holder = freshRoot();
    const folder = join(holder, "a;b");
    mkdirSync(folder);
    await startsInOnNewServer(folder);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a command word that is exactly ; reaches the program as it is",
  async () => {
    const root = freshRoot();
    const socket = join(root, "t.sock");
    const want = join(root, "work");
    mkdirSync(want);
    const out = join(root, "said.txt");
    const backend = new TmuxTerminalBackend({
      namespace: "sf",
      socketPath: socket,
      pipeDir: join(root, "pipes"),
      shellCommandResolver: async () => [
        "/bin/sh",
        "-c",
        'printf "<%s>" "$1" > "$0"; exec /bin/sh',
        out,
        ";",
      ],
      env: { PATH: process.env.PATH, HOME: root },
      configFile: "/dev/null",
    });
    await backend.createSession("sfw", want, 80, 24, "owner", "o@example");
    sockets.push(socket);
    let said = "";
    for (let i = 0; i < 50 && !said; i++) {
      try {
        said = readFileSync(out, "utf8");
      } catch {
        await Bun.sleep(20);
      }
    }
    expect(said).toBe("<;>");
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a home folder that is not absolute is never used, even when CDPATH would find it; the pane keeps its CDPATH",
  async () => {
    const root = freshRoot();
    // HOME=work, and CDPATH would turn "cd work" into root/work.
    mkdirSync(join(root, "work"));
    const { socket } = olderServerInRemovedFolder(root, { HOME: "work", CDPATH: root });
    const session = await backendFor(root, socket).createSession("sfr", join(root, "not-there"), 80, 24, "owner", "o@example");
    const pane = paneOf(socket, session.sessionName);
    expect(await settledFolderOf(pane.pid, "/")).toBe("/");
    expect(pane.environ()).toContain("PWD=/");
    expect(pane.environ()).toContain(`CDPATH=${root}`);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "removed-folder server: a folder reached through a link starts in the real folder, with PWD the path asked for, as tmux does",
  async () => {
    const root = freshRoot();
    const real = join(root, "a", "real");
    mkdirSync(real, { recursive: true });
    mkdirSync(join(root, "a", "sib"));
    // A folder with the same name next to the link: a cd that reads the
    // path as text (cd -L) would go there instead of where chdir goes.
    mkdirSync(join(root, "sib"));
    symlinkSync(real, join(root, "link"));
    const { socket } = olderServerInRemovedFolder(root);
    const backend = backendFor(root, socket);

    const through = join(root, "link");
    const first = await backend.createSession("sfk", through, 80, 24, "owner", "o@example");
    const pane = paneOf(socket, first.sessionName);
    expect(await settledFolderOf(pane.pid, real)).toBe(real);
    expect(pane.environ()).toContain(`PWD=${through}`);

    const up = `${root}/link/../sib`;
    const second = await backend.createSession("sfu", up, 80, 24, "owner", "o@example");
    const upPane = paneOf(socket, second.sessionName);
    expect(await settledFolderOf(upPane.pid, join(root, "a", "sib"))).toBe(join(root, "a", "sib"));
    expect(upPane.environ()).toContain(`PWD=${up}`);
  },
);

test.skipIf(!TMUX_AVAILABLE)(
  "a pane command whose first word starts with a dash is refused with a plain error, and no session is made",
  async () => {
    const root = freshRoot();
    const socket = join(root, "t.sock");
    const backend = backendFor(root, socket);
    sockets.push(socket);
    await expect(
      backend.createSession("sfd", root, 80, 24, "owner", "o@example", { command: ["-x", "/bin/sh"] }),
    ).rejects.toThrow("A pane command cannot start with a dash");
    const fromResolver = new TmuxTerminalBackend({
      namespace: "sf",
      socketPath: socket,
      pipeDir: join(root, "pipes"),
      shellCommandResolver: async () => ["-sh"],
      env: { PATH: process.env.PATH, HOME: root },
      configFile: "/dev/null",
    });
    await expect(fromResolver.createSession("sfe", root, 80, 24, "owner", "o@example")).rejects.toThrow(
      "A pane command cannot start with a dash",
    );
    expect(tmux(socket, ["list-sessions"]).exitCode).not.toBe(0);
  },
);
