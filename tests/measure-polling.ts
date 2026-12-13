#!/usr/bin/env bun
// Polling load measurement (audit row R3, "measure before and after").
//
// What it does, in order:
//  1. Starts a private DeckTerm instance from this tree (tmux backend, legacy
//     development sign-in) on a free port, with its own home and state folders.
//  2. Opens one page in headless Chromium and lets the page open N terminals
//     (default 8), the way a person would with the "new terminal" action.
//  3. Measures three scenes, each for a fixed window (default 60 s):
//       quiet  - nothing prints;
//       bursts - one terminal prints two lines every second;
//       hidden - the same output, with the page reported hidden.
//     For each scene it reports:
//       - the requests the page made, per route;
//       - the child processes the server started, per program (git, tmux, ps);
//       - the server's CPU time (user + system, from /proc/PID/stat), and the
//         same for the instance's tmux server;
//       - how often the page redrew its tabs (calls of updateTabGroups).
//  4. Measures two delays:
//       badge - a fake agent's screen (saved agent screens from
//               backend/fixtures/agent-screens) turns into a "needs you"
//               prompt and back, and a command prints a notification escape
//               (OSC 777): the time until the page holds the new status or
//               the new attention;
//       other device - a session is opened and then closed through the API,
//               as another device would: the time until the page's session
//               list shows it as live and stops showing it as live.
//  5. Ends every terminal it opened, stops the instance and its tmux server,
//     and removes the folders it created.
//
// How child processes are counted: the instance gets a private folder first
// on its PATH with small wrappers named git, tmux and ps. Each appends its
// name to a count file and then runs the real program. Commands this script
// runs itself (tmux send-keys) call the real programs and are not counted.
//
// "hidden": headless Chromium reports every page as visible, so an init
// script overrides document.hidden and document.visibilityState and fires
// visibilitychange. A real background tab also has its timers slowed by the
// browser; that part is not reproduced.
//
// Run from the repository root. tmux 3.8 must be the first tmux on PATH when
// the host also has an older one, because the instance and the wrappers use
// the first tmux they find:
//
//   bun tests/measure-polling.ts [--port 4293] [--terminals 8] [--window 60]
//     [--home DIR] [--state DIR] [--namespace NAME] [--out result.json]
//
// --home and --state default to new folders under the system temp folder,
// removed at the end. A --state folder must not exist yet; folders passed
// with --home or --state are left in place for the caller to remove.
// Nothing here talks to any instance but the one it started.

import { chromium } from "@playwright/test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

type Args = {
  port: number;
  terminals: number;
  windowSec: number;
  home: string | null;
  state: string | null;
  namespace: string;
  out: string | null;
};

function parseArgs(argv: string[]): Args {
  const args: Args = {
    port: 4293,
    terminals: 8,
    windowSec: 60,
    home: null,
    state: null,
    namespace: "measure",
    out: null,
  };
  for (let i = 0; i < argv.length; i += 2) {
    const key = argv[i];
    const value = argv[i + 1];
    if (value === undefined) throw new Error("missing value for " + key);
    if (key === "--port") args.port = Number(value);
    else if (key === "--terminals") args.terminals = Number(value);
    else if (key === "--window") args.windowSec = Number(value);
    else if (key === "--home") args.home = resolve(value);
    else if (key === "--state") args.state = resolve(value);
    else if (key === "--namespace") args.namespace = value;
    else if (key === "--out") args.out = resolve(value);
    else throw new Error("unknown option " + key);
  }
  if (!Number.isInteger(args.port) || args.port <= 0) throw new Error("bad --port");
  if (!(args.terminals >= 3 && args.terminals <= 9)) {
    throw new Error("--terminals must be 3 to 9 (the default cap is 10 per person)");
  }
  return args;
}

const REPO = resolve(import.meta.dir, "..");
const FIXTURES = join(REPO, "backend", "fixtures", "agent-screens");
const WORKING_SCREEN = join(FIXTURES, "claude-2.1.330-working-spinner.txt");
const BLOCKED_SCREEN = join(FIXTURES, "claude-2.1.330-blocked-bash-permission.txt");
const COUNTED = ["git", "tmux", "ps"] as const;

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

function run(argv: string[]): string {
  const res = Bun.spawnSync(argv, { stdout: "pipe", stderr: "pipe" });
  if (res.exitCode !== 0) {
    throw new Error(argv.join(" ") + " failed: " + res.stderr.toString());
  }
  return res.stdout.toString();
}

function findReal(program: string, skipDir: string): string {
  for (const dir of (process.env.PATH || "").split(":")) {
    if (!dir || resolve(dir) === skipDir) continue;
    const candidate = join(dir, program);
    if (existsSync(candidate)) return candidate;
  }
  throw new Error(program + " not found on PATH");
}

function shellQuote(value: string): string {
  return "'" + value.replace(/'/g, "'\\''") + "'";
}

async function portAnswers(port: number): Promise<boolean> {
  try {
    await fetch("http://127.0.0.1:" + port + "/api/health", {
      signal: AbortSignal.timeout(1000),
    });
    return true;
  } catch {
    return false;
  }
}

function cpuTicks(pid: number): number {
  try {
    const stat = readFileSync("/proc/" + pid + "/stat", "utf8");
    const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
    // After the command name: state is field 0, utime 11, stime 12.
    return Number(fields[11]) + Number(fields[12]);
  } catch {
    return 0;
  }
}

function countLines(file: string): Record<string, number> {
  const counts: Record<string, number> = {};
  if (!existsSync(file)) return counts;
  for (const line of readFileSync(file, "utf8").split("\n")) {
    if (line) counts[line] = (counts[line] || 0) + 1;
  }
  return counts;
}

function diffCounts(after: Record<string, number>, before: Record<string, number>) {
  const out: Record<string, number> = {};
  for (const key of Object.keys(after)) {
    const delta = after[key] - (before[key] || 0);
    if (delta) out[key] = delta;
  }
  return out;
}

function normalizeRoute(method: string, url: string): string {
  const path = new URL(url).pathname.replace(
    /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi,
    ":id",
  );
  return method + " " + path;
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (await portAnswers(args.port)) {
    throw new Error("port " + args.port + " already answers; pick another --port");
  }
  const ticksPerSecond = Number(run(["getconf", "CLK_TCK"]).trim()) || 100;

  const work = mkdtempSync(join(tmpdir(), "dkm-"));
  const createdHome = !args.home;
  const createdState = !args.state;
  const home = args.home ?? join(work, "home");
  const state = args.state ?? join(work, "s");
  if (existsSync(state)) throw new Error("--state must not exist yet: " + state);
  mkdirSync(home, { recursive: true });
  const bin = join(work, "bin");
  mkdirSync(bin);
  const countFile = join(work, "spawns.log");
  const real: Record<string, string> = {};
  for (const program of COUNTED) {
    real[program] = findReal(program, bin);
    const wrapper = join(bin, program);
    writeFileSync(
      wrapper,
      "#!/bin/sh\nprintf '%s\\n' " + program + " >> " + shellQuote(countFile) +
        "\nexec " + shellQuote(real[program]) + ' "$@"\n',
    );
    chmodSync(wrapper, 0o755);
  }
  // A small git repository, so the list's git checks find one.
  if (!existsSync(join(home, ".git"))) run([real.git, "init", "-q", home]);
  writeFileSync(join(home, "README.txt"), "measurement folder\n");
  const trigger = (name: string) => join(work, "trigger-" + name);

  const base = "http://127.0.0.1:" + args.port;
  const env: Record<string, string> = {
    HOME: home,
    LANG: "C.UTF-8",
    TERM: "xterm-256color",
    PATH: bin + ":" + (process.env.PATH || "/usr/bin:/bin"),
    HOST: "127.0.0.1",
    PORT: String(args.port),
    DECKTERM_RUNTIME_ENV: "development",
    TMUX_BACKEND: "1",
    ALLOWED_FILE_ROOTS: home,
    TMUX_SESSION_NAMESPACE: args.namespace,
    DECKTERM_STATE_DIR: state,
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
  };
  const serverLog = join(work, "server.log");
  const server = Bun.spawn(["bun", "--no-env-file", "run", "backend/index.ts"], {
    cwd: REPO,
    env,
    stdout: Bun.file(serverLog),
    stderr: "inherit",
  });
  let tmuxPid = 0;
  const browser = await chromium.launch({ headless: true });
  const opened = new Set<string>();
  const mutate = {
    Origin: base,
    "X-DeckTerm-Request": "1",
    "Content-Type": "application/json",
  };
  const scenes: Record<string, unknown> = {};
  const delays: Record<string, unknown> = {};
  const result = {
    terminals: args.terminals,
    windowSec: args.windowSec,
    ticksPerSecond,
    scenes,
    delays,
  };
  try {
    const healthDeadline = Date.now() + 60_000;
    while (!(await portAnswers(args.port))) {
      if (Date.now() > healthDeadline) throw new Error("instance did not start");
      if (server.exitCode !== null) throw new Error("instance exited");
      await sleep(250);
    }

    const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
    await context.addInitScript(() => {
      let hidden = false;
      Object.defineProperty(Document.prototype, "hidden", {
        configurable: true,
        get: () => hidden,
      });
      Object.defineProperty(Document.prototype, "visibilityState", {
        configurable: true,
        get: () => (hidden ? "hidden" : "visible"),
      });
      (window as any).__measureSetHidden = (value: boolean) => {
        hidden = Boolean(value);
        document.dispatchEvent(new Event("visibilitychange"));
      };
    });
    const page = await context.newPage();
    const requests: { at: number; route: string }[] = [];
    page.on("request", (request) => {
      if (request.url().startsWith(base)) {
        requests.push({
          at: Date.now(),
          route: normalizeRoute(request.method(), request.url()),
        });
      }
    });
    await page.goto(base + "/");
    await page.waitForFunction(() => Boolean((window as any).terminalManager), null, {
      timeout: 30_000,
    });
    // Count tab redraws: every caller reaches updateTabGroups through the
    // instance, so an own property wraps them all.
    await page.evaluate(() => {
      const tm = (window as any).terminalManager;
      const original = tm.updateTabGroups.bind(tm);
      tm.__renders = 0;
      tm.updateTabGroups = (...rest: unknown[]) => {
        tm.__renders += 1;
        return original(...rest);
      };
    });
    await sleep(3000);
    for (let attempt = 0; attempt < args.terminals * 3; attempt++) {
      const size = await page.evaluate(() => (window as any).terminalManager.terminals.size);
      if (size >= args.terminals) break;
      await page.evaluate(() =>
        (window as any).terminalManager.createTerminal(false, { skipBootstrapWait: true }),
      );
      await sleep(700);
    }
    await page.waitForFunction(
      (n) => {
        const tm = (window as any).terminalManager;
        if (tm.terminals.size < n) return false;
        return [...tm.terminals.values()].every((t: any) => t.ws?.ws?.readyState === 1);
      },
      args.terminals,
      { timeout: 60_000 },
    );
    const ids: string[] = await page.evaluate(() => [
      ...(window as any).terminalManager.terminals.keys(),
    ]);
    for (const id of ids) opened.add(id);
    const rows = (await (await fetch(base + "/api/terminals")).json()) as any[];
    const sessionOf = new Map<string, string>(
      rows.map((row) => [String(row.id), String(row.sharedSessionKey)]),
    );
    const socketDir = join(state, "tmux");
    const socketName = readdirSync(socketDir).find((f) => f.endsWith(".sock"));
    if (!socketName) throw new Error("no tmux socket in " + socketDir);
    const socket = join(socketDir, socketName);
    tmuxPid = Number(run([real.tmux, "-S", socket, "display-message", "-p", "#{pid}"]).trim());
    const target = (id: string) => "=" + sessionOf.get(id) + ":";
    const sendLine = (id: string, line: string) => {
      run([real.tmux, "-S", socket, "send-keys", "-t", target(id), "-l", line]);
      run([real.tmux, "-S", socket, "send-keys", "-t", target(id), "Enter"]);
    };
    const interrupt = (id: string) =>
      run([real.tmux, "-S", socket, "send-keys", "-t", target(id), "C-c"]);
    const setHidden = (value: boolean) =>
      page.evaluate((v) => (window as any).__measureSetHidden(v), value);
    const renders = () =>
      page.evaluate(() => (window as any).terminalManager.__renders as number);

    await sleep(10_000);

    const measureScene = async (name: string) => {
      await sleep(5_000);
      const startReq = requests.length;
      const startSpawns = countLines(countFile);
      const startCpu = cpuTicks(server.pid);
      const startTmuxCpu = cpuTicks(tmuxPid);
      const startRenders = await renders();
      await sleep(args.windowSec * 1000);
      const perRoute: Record<string, number> = {};
      for (const r of requests.slice(startReq)) {
        perRoute[r.route] = (perRoute[r.route] || 0) + 1;
      }
      const scene = {
        requests: perRoute,
        spawns: diffCounts(countLines(countFile), startSpawns),
        serverCpuSec: (cpuTicks(server.pid) - startCpu) / ticksPerSecond,
        tmuxServerCpuSec: (cpuTicks(tmuxPid) - startTmuxCpu) / ticksPerSecond,
        tabRedraws: (await renders()) - startRenders,
      };
      scenes[name] = scene;
      console.log(name, JSON.stringify(scene));
    };

    await measureScene("quiet");
    const burstId = ids[0];
    sendLine(burstId, "while :; do date; echo burst; sleep 1; done");
    await measureScene("bursts");
    await setHidden(true);
    await measureScene("hidden");
    await setHidden(false);
    interrupt(burstId);
    await sleep(3000);

    const awaitPage = async (check: () => Promise<boolean>, timeoutMs = 30_000) => {
      const startedAt = Date.now();
      while (Date.now() - startedAt < timeoutMs) {
        if (await check()) return Date.now() - startedAt;
        await sleep(20);
      }
      return null;
    };
    const printScreen = (file: string) =>
      "awk 'c>=2{print} /^---$/{c++}' " + shellQuote(file);
    const waitFor = (name: string) =>
      "while [ ! -e " + shellQuote(trigger(name)) + " ]; do sleep 0.05; done";

    // Delay 1a: a fake agent's screen turns into a "needs you" prompt, back
    // to working, and to "needs you" again.
    const agentId = ids[1];
    sendLine(
      agentId,
      [
        "clear",
        "printf '\\033]9;9;deckterm;agent;claude;start\\a'",
        "sleep 1",
        printScreen(WORKING_SCREEN),
        waitFor("blocked1"),
        "clear",
        printScreen(BLOCKED_SCREEN),
        waitFor("working"),
        "clear",
        printScreen(WORKING_SCREEN),
        waitFor("blocked2"),
        "clear",
        printScreen(BLOCKED_SCREEN),
        "sleep 300",
      ].join("; "),
    );
    const pageStatus = (id: string) =>
      page.evaluate(
        (tid) => (window as any).terminalManager.terminals.get(tid)?.agentStatus ?? null,
        id,
      );
    // Let the agent be seen and its 3 s start grace pass.
    await sleep(12_000);
    const badge: Record<string, unknown> = { initial: await pageStatus(agentId) };
    for (const [name, expected] of [
      ["blocked1", "blocked"],
      ["working", "working"],
      ["blocked2", "blocked"],
    ] as const) {
      writeFileSync(trigger(name), "");
      badge[name + "Ms"] = await awaitPage(async () => (await pageStatus(agentId)) === expected);
      badge[name + "Seen"] = await pageStatus(agentId);
      await sleep(6_000);
    }
    interrupt(agentId);

    // Delay 1b: a command prints a notification escape (OSC 777).
    const notifyId = ids[2];
    const attentionSeq = (id: string) =>
      page.evaluate(
        (tid) => (window as any).terminalManager.terminals.get(tid)?.attention?.seq ?? 0,
        id,
      );
    const notificationMs: (number | null)[] = [];
    for (let round = 0; round < 3; round++) {
      const name = "notify" + round;
      sendLine(notifyId, waitFor(name) + "; printf '\\033]777;notify;Build;finished\\a'");
      await sleep(4_000);
      const seqBefore = await attentionSeq(notifyId);
      writeFileSync(trigger(name), "");
      notificationMs.push(await awaitPage(async () => (await attentionSeq(notifyId)) !== seqBefore));
      await sleep(3_000);
    }
    delays.badge = { ...badge, notificationMs };

    // Delay 2: a session opened and closed elsewhere (through the API, as
    // another device would).
    const liveInPage = (id: string) =>
      page.evaluate(
        (tid) =>
          ((window as any).terminalManager._sessionCatalog || []).some(
            (row: any) => row?.id === tid && row.status === "active",
          ),
        id,
      );
    const appearMs: (number | null)[] = [];
    const disappearMs: (number | null)[] = [];
    for (let round = 0; round < 3; round++) {
      await sleep(3_000);
      const startedAt = Date.now();
      const created = await fetch(base + "/api/terminals", {
        method: "POST",
        headers: mutate,
        body: JSON.stringify({ cwd: home, cols: 80, rows: 24 }),
      });
      if (!created.ok) {
        throw new Error("create failed: " + created.status + " " + (await created.text()));
      }
      const otherId = String(((await created.json()) as any).id);
      opened.add(otherId);
      const shown = await awaitPage(() => liveInPage(otherId), 40_000);
      appearMs.push(shown === null ? null : Date.now() - startedAt);
      await sleep(3_000);
      const closedAt = Date.now();
      await fetch(base + "/api/terminals/" + otherId, { method: "DELETE", headers: mutate });
      opened.delete(otherId);
      const gone = await awaitPage(async () => !(await liveInPage(otherId)), 40_000);
      disappearMs.push(gone === null ? null : Date.now() - closedAt);
    }
    delays.otherDevice = { appearMs, disappearMs };
    console.log("delays", JSON.stringify(delays));
  } finally {
    for (const id of opened) {
      await fetch(base + "/api/terminals/" + id, { method: "DELETE", headers: mutate }).catch(
        () => {},
      );
    }
    await browser.close().catch(() => {});
    server.kill("SIGTERM");
    await Promise.race([server.exited, sleep(10_000)]);
    if (server.exitCode === null) server.kill("SIGKILL");
    if (tmuxPid > 0) {
      try {
        process.kill(tmuxPid, "SIGTERM");
      } catch {}
    }
    if (args.out) writeFileSync(args.out, JSON.stringify(result, null, 2) + "\n");
    // Only what this script created itself.
    if (createdState) rmSync(state, { recursive: true, force: true });
    if (createdHome) rmSync(home, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
    if (!createdState || !createdHome) {
      console.log(
        "left for the caller:",
        [!createdHome && home, !createdState && state].filter(Boolean).join(" "),
      );
    }
  }
  console.log(JSON.stringify(result, null, 2));
}

await main();
