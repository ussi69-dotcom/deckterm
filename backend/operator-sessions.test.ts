import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  OperatorsHeld,
  buildOperatorAttachArgv,
  createOperatorDiscoveryCache,
  detectOperatorAgent,
  discoverOperators,
  isValidOperatorName,
  listOperatorCandidates,
  operatorSocketTrusted,
  parseOperatorAttachClient,
  parseOperatorPanes,
  readOperatorDir,
  resolveOperatorConfig,
  runOperatorArgv,
  statOperatorEntry,
  type OperatorConfig,
  type OperatorDiscoveryDeps,
  type OperatorInfo,
} from "./services/operator-sessions";
import { createHostHold } from "./services/host-hold";
import { createHostReadsLedger } from "./services/host-monitor-reads";
import { setHostReadsLedger } from "./services/host-read-counter";
import { parseProcessTable } from "./services/runtime-sync-cache";

const UID = typeof process.getuid === "function" ? process.getuid() : 1000;

describe("operator names and config", () => {
  test("only the operator-tmux pattern is a name", () => {
    expect(isValidOperatorName("myclaude-operator")).toBe(true);
    expect(isValidOperatorName("a")).toBe(true);
    expect(isValidOperatorName("9-x")).toBe(true);
    for (const bad of [
      "",
      "-x",
      "Upper",
      "a_b",
      "a b",
      "a;id",
      "$(id)",
      "a/b",
      "..",
      "x".repeat(42),
      null,
      42,
    ]) {
      expect(isValidOperatorName(bad)).toBe(false);
    }
  });

  test("defaults to the system tmux and /tmp/tmux-<uid>", () => {
    expect(resolveOperatorConfig({}, 1001)).toEqual({
      dir: "/tmp/tmux-1001",
      tmuxBin: "/usr/bin/tmux",
      uid: 1001,
    });
  });

  test("refuses paths a shell or tmux could misread", () => {
    expect(
      resolveOperatorConfig({ DECKTERM_OPERATOR_TMUX_DIR: "relative" }, 1),
    ).toBeNull();
    expect(
      resolveOperatorConfig({ DECKTERM_OPERATOR_TMUX_DIR: "/tmp/a b" }, 1),
    ).toBeNull();
    expect(
      resolveOperatorConfig({ DECKTERM_OPERATOR_TMUX_DIR: "/tmp/../etc" }, 1),
    ).toBeNull();
    expect(
      resolveOperatorConfig({ DECKTERM_OPERATOR_TMUX_BIN: "tmux" }, 1),
    ).toBeNull();
    expect(resolveOperatorConfig({}, -1)).toBeNull();
  });

  test("the attach argv carries the name only after the check, never a shell", () => {
    const config: OperatorConfig = {
      dir: "/tmp/tmux-1001",
      tmuxBin: "/usr/bin/tmux",
      uid: 1001,
    };
    expect(buildOperatorAttachArgv(config, "aispend-operator")).toEqual([
      "/usr/bin/env",
      "-u",
      "TMUX",
      "/usr/bin/tmux",
      "-u",
      "-S",
      "/tmp/tmux-1001/op-aispend-operator",
      "attach-session",
      "-t",
      "=aispend-operator",
    ]);
    expect(() => buildOperatorAttachArgv(config, "x;rm -rf /")).toThrow();
  });
});

describe("parsers", () => {
  test("list-panes: the active pane wins, junk lines are skipped", () => {
    const out = [
      "0\t11\t1794692428\t/home/u/a\tfirst",
      "garbage",
      "1\t22\t1794692430\t/home/u/b\t✳ title\twith tab",
      "",
    ].join("\n");
    expect(parseOperatorPanes(out)).toEqual({
      pid: 22,
      activityAt: 1794692430000,
      cwd: "/home/u/b",
      title: "✳ title\twith tab",
    });
    expect(parseOperatorPanes("0\t5\t0\t/x\t")?.pid).toBe(5);
    expect(parseOperatorPanes("")).toBeNull();
    expect(parseOperatorPanes("1\t5\t0\trelative\tt")).toBeNull();
  });

  test("agent detection follows wrappers and interpreters", () => {
    expect(
      detectOperatorAgent([
        "bash -lc exec \"$@\" unit timeout --foreground 5h claude -n x",
        "timeout --foreground 5h claude -n x",
        "claude -n x --model fable",
      ]),
    ).toBe("claude");
    expect(detectOperatorAgent(["node /opt/bin/codex exec"])).toBe("codex");
    expect(detectOperatorAgent(["/usr/local/bin/codex"])).toBe("codex");
    // A prompt that merely mentions claude is not the program.
    expect(detectOperatorAgent(["sleep 300", "grep claude"])).toBeNull();
  });

  test("attached view: only the pane's own client, only a socket in the operator folder", () => {
    const dir = "/tmp/tmux-1001";
    expect(
      parseOperatorAttachClient(
        [
          "/usr/bin/env -u TMUX /usr/bin/tmux -u -S /tmp/tmux-1001/op-myclaude-operator attach-session -t =myclaude-operator",
        ],
        dir,
      ),
    ).toBe("myclaude-operator");
    expect(
      parseOperatorAttachClient(
        ["/usr/bin/tmux -S /tmp/tmux-1001/op-a attach -t a"],
        dir,
      ),
    ).toBe("a");
    // Typed into a shell (a child of the pane's shell, whose pane keeps a
    // transcript): not a DeckTerm view.
    expect(
      parseOperatorAttachClient(
        [
          "/bin/bash --rcfile x -i",
          "/usr/bin/tmux -S /tmp/tmux-1001/op-a attach-session -t =a",
        ],
        dir,
      ),
    ).toBeNull();
    // `-L`, a socket in another folder, not an attach, a bad name.
    for (const args of [
      "/usr/bin/tmux -L op-aispend-operator attach -t aispend-operator",
      "/usr/bin/tmux -S /home/evil/op-a attach-session -t =a",
      "/usr/bin/tmux -S /tmp/tmux-1001/op-x list-sessions",
      "/usr/bin/tmux -S /tmp/tmux-1001/op-Bad_Name attach -t x",
      "vim op-x attach",
    ]) {
      expect(parseOperatorAttachClient([args], dir)).toBeNull();
    }
  });
});

function fakeDeps(
  overrides: Partial<OperatorDiscoveryDeps> & {
    entries?: Record<string, { isSocket: boolean; uid: number } | null>;
    panes?: Record<string, string>;
    screens?: Record<string, string>;
  } = {},
): OperatorDiscoveryDeps & { calls: string[][] } {
  const config: OperatorConfig = { dir: "/s", tmuxBin: "/usr/bin/tmux", uid: 7 };
  const entries = overrides.entries ?? {};
  const panes = overrides.panes ?? {};
  const screens = overrides.screens ?? {};
  const calls: string[][] = [];
  return {
    calls,
    config,
    readDir: async () => Object.keys(entries),
    statEntry: async (path) =>
      path === "/s" ? { isSocket: false, uid: 7 } : (entries[path.slice(3)] ?? null),
    run: async (argv) => {
      calls.push(argv);
      const name = argv[argv.indexOf("-t") + 1]!.replace(/^=/, "").replace(/:$/, "");
      if (argv.includes("list-panes")) {
        return name in panes
          ? { ok: true, stdout: panes[name]! }
          : { ok: false, stdout: "" };
      }
      if (argv.includes("capture-pane")) {
        return { ok: true, stdout: screens[name] ?? "" };
      }
      return { ok: false, stdout: "" };
    },
    processSnapshot: async () =>
      parseProcessTable(
        ["100 1 bash -lc x", "101 100 claude -n a", "200 1 sleep 60"].join("\n"),
      ),
    evaluate: (_agent, input) => ({
      state: input.screen.includes("WORK") ? "working" : "idle",
      ruleId: input.screen.includes("WORK") ? "w_rule" : "i_rule",
      region: null,
      visibleIdle: false,
      visibleBlocker: false,
      visibleWorking: false,
      skip: false,
      manifestVersion: "claude@test",
    }),
    ...overrides,
  };
}

describe("discovery", () => {
  afterEach(() => setHostReadsLedger(null));

  test("the host monitor counts one read for a round, with what it brought, and none for a shared list", async () => {
    const ledger = createHostReadsLedger();
    setHostReadsLedger(ledger);
    const socket = { isSocket: true, uid: 7 };
    const count = () => ledger.of("operators");
    const deps = fakeDeps({
      entries: { "op-a": socket, "op-b": socket },
      panes: { a: "1\t100\t0\t/home/u/a\ta", b: "1\t200\t0\t/home/u/b\tb" },
    });
    const cache = createOperatorDiscoveryCache(() => discoverOperators(deps), { now: () => 0 });
    const [list] = await Promise.all([cache.get(), cache.get()]);
    expect(list.map(({ name }) => name)).toEqual(["a", "b"]);
    await cache.get();
    expect(count()).toMatchObject({ times: 1, failures: 0, open: 0, lastOutcome: "whole" });
    // That there is none is an answer.
    expect(await discoverOperators(fakeDeps())).toEqual([]);
    expect(count()).toMatchObject({ times: 2, failures: 0, lastOutcome: "whole" });

    const run = deps.run;
    const mute = { ok: false, stdout: "", unanswered: true as const };
    deps.run = async (argv) => (argv.includes("=b:") ? mute : run(argv));
    expect((await discoverOperators(deps)).map(({ unreadable }) => unreadable)).toEqual([undefined, true]);
    expect(count()).toMatchObject({ times: 3, failures: 0, lastOutcome: "part" });
    deps.run = async () => mute;
    expect(await discoverOperators(deps)).toHaveLength(2);
    expect(count()).toMatchObject({ times: 4, failures: 1 });
    deps.run = async () => {
      throw new Error("broken");
    };
    await expect(discoverOperators(deps)).rejects.toThrow("broken");
    expect(count()).toMatchObject({ times: 5, failures: 2, open: 0 });
  });

  test("candidates: sockets of the service uid with a valid name only", async () => {
    const deps = fakeDeps({
      entries: {
        "op-alive": { isSocket: true, uid: 7 },
        "op-foreign": { isSocket: true, uid: 8 },
        "op-file": { isSocket: false, uid: 7 },
        "op-Bad": { isSocket: true, uid: 7 },
        "deckterm.sock": { isSocket: true, uid: 7 },
        "op-": { isSocket: true, uid: 7 },
      },
    });
    expect(await listOperatorCandidates(deps)).toEqual(["alive"]);
  });

  test("a folder others may write to yields nothing", async () => {
    const deps = fakeDeps({ entries: { "op-a": { isSocket: true, uid: 7 } } });
    deps.statEntry = async (path) =>
      path === "/s"
        ? { isSocket: false, uid: 7, mode: 0o1777 }
        : { isSocket: true, uid: 7 };
    expect(await listOperatorCandidates(deps)).toEqual([]);
    expect(await operatorSocketTrusted(deps, "a")).toBe(false);
    deps.statEntry = async (path) =>
      path === "/s"
        ? { isSocket: false, uid: 7, mode: 0o700 }
        : path === "/s/op-a"
          ? { isSocket: true, uid: 7 }
          : null;
    expect(await operatorSocketTrusted(deps, "a")).toBe(true);
    expect(await operatorSocketTrusted(deps, "b")).toBe(false);
    expect(await operatorSocketTrusted(deps, "A;b")).toBe(false);
  });

  test("a folder owned by someone else yields nothing", async () => {
    const deps = fakeDeps({ entries: { "op-a": { isSocket: true, uid: 7 } } });
    deps.statEntry = async (path) =>
      path === "/s" ? { isSocket: false, uid: 0 } : { isSocket: true, uid: 7 };
    expect(await listOperatorCandidates(deps)).toEqual([]);
  });

  test("stale sockets drop out; live ones carry folder, agent and status", async () => {
    const deps = fakeDeps({
      entries: {
        "op-a": { isSocket: true, uid: 7 },
        "op-b": { isSocket: true, uid: 7 },
        "op-stale": { isSocket: true, uid: 7 },
      },
      panes: {
        a: "1\t100\t1794692428\t/home/u/proj\t✳ a",
        b: "1\t200\t1794692400\t/home/u/other\tb",
      },
      screens: { a: "… WORK …" },
    });
    const list = await discoverOperators(deps);
    expect(list).toEqual([
      {
        name: "a",
        cwd: "/home/u/proj",
        agentName: "claude",
        agentStatus: "working",
        agentStatusRule: "w_rule",
        agentRulesVersion: "claude@test",
        lastActivityAt: 1794692428000,
      },
      {
        name: "b",
        cwd: "/home/u/other",
        agentName: null,
        agentStatus: null,
        agentStatusRule: null,
        agentRulesVersion: null,
        lastActivityAt: 1794692400000,
      },
    ]);
    // Only the operator with an agent was captured, by exact target.
    const captures = deps.calls.filter((argv) => argv.includes("capture-pane"));
    expect(captures).toEqual([
      ["/usr/bin/tmux", "-S", "/s/op-a", "capture-pane", "-p", "-t", "=a:"],
    ]);
  });

  test("a pane list or process table that gives no answer is unreadable, not gone", async () => {
    const deps = fakeDeps({
      entries: {
        "op-a": { isSocket: true, uid: 7 },
        "op-mute": { isSocket: true, uid: 7 },
        "op-stale": { isSocket: true, uid: 7 },
      },
      panes: { a: "1\t100\t1794692428\t/home/u/proj\ta" },
      screens: { a: "… WORK …" },
    });
    const run = deps.run;
    deps.run = async (argv) =>
      argv.includes("=mute:") ? { ok: false, stdout: "", unanswered: true } : run(argv);
    deps.processSnapshot = async () => {
      throw new Error("ps could not run");
    };
    const list = await discoverOperators(deps);
    // A non-zero exit (op-stale) is tmux's answer: dropped, as before.
    expect(list.map((o) => o.name)).toEqual(["a", "mute"]);
    expect(list[0]).toMatchObject({ name: "a", cwd: "/home/u/proj", agentName: null, unreadable: true });
    expect(list[1]).toEqual({
      name: "mute",
      cwd: "",
      agentName: null,
      agentStatus: null,
      agentStatusRule: null,
      agentRulesVersion: null,
      lastActivityAt: 0,
      unreadable: true,
    });
  });

  test("a command killed at its time limit or unable to start gives no answer", async () => {
    const slow = await runOperatorArgv(["/bin/sleep", "5"], { timeoutMs: 50 });
    expect(slow).toEqual({ ok: false, stdout: "", unanswered: true });
    const missing = await runOperatorArgv(["/nonexistent/deckterm-no-such-binary"]);
    expect(missing).toEqual({ ok: false, stdout: "", unanswered: true });
    // A command that exits non-zero on its own did answer.
    expect(await runOperatorArgv(["/bin/false"])).toEqual({ ok: false, stdout: "" });
  });

  test("the cache shares one discovery and expires", async () => {
    let runs = 0;
    let clock = 0;
    const cache = createOperatorDiscoveryCache(
      async () => {
        runs += 1;
        return [];
      },
      { ttlMs: 3000, now: () => clock },
    );
    await Promise.all([cache.get(), cache.get()]);
    expect(runs).toBe(1);
    clock = 2999;
    await cache.get();
    expect(runs).toBe(1);
    clock = 3000;
    await cache.get();
    expect(runs).toBe(2);
  });

  test("a failed discovery is not cached", async () => {
    let runs = 0;
    const cache = createOperatorDiscoveryCache(async () => {
      runs += 1;
      if (runs === 1) throw new Error("boom");
      return [];
    });
    await expect(cache.get()).rejects.toThrow("boom");
    await cache.get();
    expect(runs).toBe(2);
  });
});

describe("the list while the host pauses reading", () => {
  const row = (name: string): OperatorInfo => ({
    name,
    cwd: `/home/u/${name}`,
    agentName: null,
    agentStatus: null,
    agentStatusRule: null,
    agentRulesVersion: null,
    lastActivityAt: 0,
  });

  /** A cache whose looks end when the test says so. */
  function heldCache() {
    let clock = 0;
    const looks: Array<{ answer: (list: OperatorInfo[]) => void; fail: (err: Error) => void }> = [];
    const hold = createHostHold();
    const cache = createOperatorDiscoveryCache(
      () => new Promise<OperatorInfo[]>((answer, fail) => looks.push({ answer, fail })),
      { ttlMs: 3_000, maxInFlightMs: 10_000, now: () => clock, hold },
    );
    return { cache, hold, looks, pass: (ms: number) => void (clock += ms) };
  }

  test("the last list is answered however old, and the first request after the pause looks", async () => {
    const { cache, hold, looks, pass } = heldCache();
    expect(cache.listAgeMs()).toBeNull();
    const first = cache.get();
    looks[0]!.answer([row("a")]);
    await first;
    hold.set("host");
    pass(3_600_000);
    expect(await cache.get()).toEqual([row("a")]);
    expect(cache.listAgeMs()).toBe(3_600_000);
    // It makes a list old and does not forget it.
    cache.invalidate();
    expect(await cache.get()).toEqual([row("a")]);
    // The clock was set back: the age is not known.
    pass(-7_200_000);
    expect(await cache.get()).toEqual([row("a")]);
    expect(cache.listAgeMs()).toBeNull();
    expect(looks).toHaveLength(1);
    expect(hold.open()).toEqual([]);

    pass(7_200_000);
    hold.set(null);
    const next = cache.get();
    expect(looks).toHaveLength(2);
    looks[1]!.answer([row("b")]);
    expect(await next).toEqual([row("b")]);
    expect(cache.listAgeMs()).toBe(0);
  });

  test("without a hold a list that was made old is not answered again", async () => {
    const { cache, looks } = heldCache();
    const first = cache.get();
    looks[0]!.answer([row("a")]);
    await first;
    cache.invalidate();
    const next = cache.get();
    expect(looks).toHaveLength(2);
    looks[1]!.answer([row("b")]);
    expect(await next).toEqual([row("b")]);
  });

  test("without a list the look that is under way is waited for, and it keeps the pause from being in force", async () => {
    const { cache, hold, looks } = heldCache();
    const begun = cache.get();
    hold.set("host");
    const asked = cache.get();
    expect(hold.open()).toEqual(["operators"]);
    looks[0]!.answer([row("a")]);
    expect(await Promise.all([begun, asked])).toEqual([[row("a")], [row("a")]]);
    expect(hold.open()).toEqual([]);
    expect(looks).toHaveLength(1);
  });

  test("where that look fails, whoever began it is told how, and the others that nothing is known", async () => {
    const { cache, hold, looks } = heldCache();
    const begun = cache.get().catch((err: unknown) => err);
    hold.set("host");
    const asked = cache.get().catch((err: unknown) => err);
    looks[0]!.fail(new Error("broken"));
    expect(String(await begun)).toBe("Error: broken");
    expect(await asked).toBeInstanceOf(OperatorsHeld);
    expect(hold.open()).toEqual([]);
  });

  test("whoever waits in a pause for a look that hangs is told that nothing is known once it has taken too long", async () => {
    const { cache, hold, looks, pass } = heldCache();
    const begun = cache.get();
    hold.set("host");
    // 10 ms are left of its time, and those pass by the real clock.
    pass(9_990);
    const asked = cache.get().catch((err: unknown) => err);
    const waits = Bun.sleep(1_000).then(() => "still waits");
    expect(await Promise.race([asked, waits])).toBeInstanceOf(OperatorsHeld);
    // The look itself is still waited for before the pause is in force, and its list counts.
    expect(hold.open()).toEqual(["operators"]);
    looks[0]!.answer([row("a")]);
    expect(await begun).toEqual([row("a")]);
    expect(hold.open()).toEqual([]);
    expect(await cache.get()).toEqual([row("a")]);
    expect(looks).toHaveLength(1);
  });

  test("with nothing known it says so, and never that there are none", async () => {
    const { cache, hold, looks, pass } = heldCache();
    hold.set("first-look");
    await expect(cache.get()).rejects.toBeInstanceOf(OperatorsHeld);
    expect(looks).toHaveLength(0);
    hold.set(null);
    // One that hangs is not handed to a later request, held or not.
    void cache.get();
    hold.set("host");
    pass(10_000);
    await expect(cache.get()).rejects.toBeInstanceOf(OperatorsHeld);
    expect(looks).toHaveLength(1);
    expect(hold.open()).toEqual(["operators"]);
  });

  test("a look that began before the pause goes on to its end, with its list of processes", async () => {
    const hold = createHostHold();
    const deps = fakeDeps({
      entries: { "op-a": { isSocket: true, uid: 7 } },
      panes: { a: "1\t100\t0\t/home/u/a\ta" },
    });
    const { run, processSnapshot } = deps;
    let lists = 0;
    deps.run = (argv) => {
      hold.set("host");
      return run(argv);
    };
    deps.processSnapshot = () => {
      lists += 1;
      return processSnapshot();
    };
    const cache = createOperatorDiscoveryCache(() => discoverOperators(deps), { now: () => 0, hold });
    const list = await cache.get();
    expect(hold.why()).toBe("host");
    expect(list.map(({ name, agentName, unreadable }) => [name, agentName, unreadable])).toEqual([
      ["a", "claude", undefined],
    ]);
    expect(lists).toBe(1);
  });
});

// A real system tmux, in a private folder: an "operator" server, and an outer
// server whose pane is DeckTerm's attached view (the same argv). Killing the
// outer session must only detach; the operator keeps running.
const SYSTEM_TMUX = "/usr/bin/tmux";
const describeTmux = existsSync(SYSTEM_TMUX) ? describe : describe.skip;

describeTmux("real tmux: list, attach by argv, close = detach", () => {
  let dir = "";
  const tmux = (sock: string, ...args: string[]) =>
    runOperatorArgv([SYSTEM_TMUX, "-S", sock, ...args], { timeoutMs: 5000 });

  afterAll(async () => {
    if (!dir) return;
    await tmux(join(dir, "op-unit-op"), "kill-server");
    await tmux(join(dir, "outer"), "kill-server");
    await rm(dir, { recursive: true, force: true });
  });

  test("lifecycle", async () => {
    dir = await mkdtemp("/tmp/dt-op-");
    const config: OperatorConfig = { dir, tmuxBin: SYSTEM_TMUX, uid: UID };
    const opSock = join(dir, "op-unit-op");
    const outerSock = join(dir, "outer");
    // A stale socket name (a regular file) and an ended server's name.
    await writeFile(join(dir, "op-stale"), "");
    expect(
      (await tmux(opSock, "new-session", "-d", "-s", "unit-op", "-c", dir, "sleep", "120")).ok,
    ).toBe(true);

    const deps: OperatorDiscoveryDeps = {
      config,
      run: (argv) => runOperatorArgv(argv, { timeoutMs: 5000 }),
      readDir: readOperatorDir,
      statEntry: statOperatorEntry,
      processSnapshot: async () => null,
      evaluate: () => {
        throw new Error("no agent here");
      },
    };
    const list = await discoverOperators(deps);
    expect(list.map((o) => o.name)).toEqual(["unit-op"]);
    expect(list[0]!.agentName).toBeNull();

    // The attached view, exactly as DeckTerm starts it.
    expect(
      (
        await tmux(
          outerSock,
          "new-session",
          "-d",
          "-s",
          "outer",
          "-x",
          "100",
          "-y",
          "30",
          ...buildOperatorAttachArgv(config, "unit-op"),
        )
      ).ok,
    ).toBe(true);
    let clients = "";
    for (let i = 0; i < 40 && !clients.trim(); i++) {
      await Bun.sleep(100);
      clients = (await tmux(opSock, "list-clients", "-F", "#{client_pid}")).stdout;
    }
    expect(clients.trim()).not.toBe("");

    // The outer pane's process tree is recognised as attached to it.
    const panePid = Number(
      (await tmux(outerSock, "display-message", "-p", "-t", "=outer:", "#{pane_pid}"))
        .stdout.trim(),
    );
    const ps = Bun.spawnSync(["ps", "-eo", "pid=,ppid=,args="]).stdout.toString();
    const { collectProcessTreeArgs } = await import("./services/runtime-sync-cache");
    expect(
      parseOperatorAttachClient(
        collectProcessTreeArgs(parseProcessTable(ps), panePid),
        dir,
      ),
    ).toBe("unit-op");

    // Closing the view: the operator stays, without a client.
    expect((await tmux(outerSock, "kill-session", "-t", "=outer")).ok).toBe(true);
    let after = "x";
    for (let i = 0; i < 40 && after.trim(); i++) {
      await Bun.sleep(100);
      after = (await tmux(opSock, "list-clients", "-F", "#{client_pid}")).stdout;
    }
    expect(after.trim()).toBe("");
    expect((await tmux(opSock, "has-session", "-t", "=unit-op")).ok).toBe(true);

    // The operator ending: it drops out of the list, no error.
    await tmux(opSock, "kill-server");
    expect(await discoverOperators(deps)).toEqual([]);
  }, 20_000);
});

// Audit R8: a tmux client hands its output to its server, so while that
// server is stopped the output never closes, even after the client is killed.
// The stand-ins below leave a child holding the output open the same way.
describe("an operator server that never closes the output", () => {
  let dir = "";
  const stuckKilled = () => join(dir, "stuck-killed");
  const stuckExited = () => join(dir, "stuck-exited");

  beforeAll(async () => {
    dir = await mkdtemp("/tmp/dt-op-stuck-");
    const keepOpen = 'sleep 10 &\necho $! >> "$(dirname "$0")/children"\n';
    await writeFile(stuckKilled(), `#!/bin/sh\n${keepOpen}exec sleep 10\n`, { mode: 0o755 });
    await writeFile(stuckExited(), `#!/bin/sh\n${keepOpen}echo partial\nexit 0\n`, { mode: 0o755 });
  });

  afterAll(async () => {
    if (!dir) return;
    const pids = existsSync(join(dir, "children"))
      ? (await Bun.file(join(dir, "children")).text()).split("\n")
      : [];
    for (const pid of pids) {
      const n = Number.parseInt(pid, 10);
      if (n > 0) {
        try {
          process.kill(n, "SIGKILL");
        } catch {
          // already gone
        }
      }
    }
    await rm(dir, { recursive: true, force: true });
  });

  test("the probe answers within its limit, killed or exited", async () => {
    let started = Date.now();
    expect(await runOperatorArgv([stuckKilled()], { timeoutMs: 200 })).toEqual({
      ok: false,
      stdout: "",
      unanswered: true,
    });
    expect(Date.now() - started).toBeLessThan(1500);

    // Exits on its own, but its output never ends: no answer either.
    started = Date.now();
    expect(await runOperatorArgv([stuckExited()], { timeoutMs: 200 })).toEqual({
      ok: false,
      stdout: "",
      unanswered: true,
    });
    expect(Date.now() - started).toBeLessThan(1500);
  });

  test("the operator list answers within the probe's limit", async () => {
    const deps = fakeDeps({
      config: { dir: "/s", tmuxBin: stuckKilled(), uid: 7 },
      entries: { "op-stuck": { isSocket: true, uid: 7 } },
    });
    deps.run = (argv) => runOperatorArgv(argv, { timeoutMs: 200 });
    const cache = createOperatorDiscoveryCache(() => discoverOperators(deps));
    const started = Date.now();
    const list = await cache.get();
    expect(Date.now() - started).toBeLessThan(1500);
    expect(list).toEqual([
      {
        name: "stuck",
        cwd: "",
        agentName: null,
        agentStatus: null,
        agentStatusRule: null,
        agentRulesVersion: null,
        lastActivityAt: 0,
        unreadable: true,
      },
    ]);
  });

  test("a later call is not handed a request older than the age limit", async () => {
    let clock = 0;
    let runs = 0;
    const cache = createOperatorDiscoveryCache(
      () => {
        runs += 1;
        // The first discovery never settles; the second answers.
        return runs === 1 ? new Promise<OperatorInfo[]>(() => {}) : Promise.resolve([]);
      },
      { ttlMs: 3000, maxInFlightMs: 10_000, now: () => clock },
    );
    void cache.get();
    clock = 5_000;
    void cache.get();
    expect(runs).toBe(1);
    clock = 10_000;
    expect(await cache.get()).toEqual([]);
    expect(runs).toBe(2);
    // The answer is shared as usual.
    clock = 11_000;
    await cache.get();
    expect(runs).toBe(2);
  });
});
