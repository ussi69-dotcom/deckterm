import { describe, expect, test } from "bun:test";
import {
  OPERATOR_ALERT_POLL_INTERVAL_MS,
  createOperatorBlockedAlerts,
  createOperatorBlockedTracker,
  operatorVisibleToPushUser,
} from "./services/operator-alerts";
import { createHostHold } from "./services/host-hold";
import {
  OperatorsHeld,
  createOperatorDiscoveryCache,
  discoverOperators,
  type OperatorConfig,
  type OperatorDiscoveryDeps,
  type OperatorInfo,
} from "./services/operator-sessions";
import { buildOperatorBlockedPushPayload } from "./services/push-notifications";
import { parseProcessTable } from "./services/runtime-sync-cache";

// A blocked operator session (design docs/plans/2026-11-14-operator-sessions-
// panel-design.md) sends the same "needs your input" push as a blocked
// terminal: one per blocked episode, only to people who may see that
// operator row. The operator's screen is read exactly as the Agents panel
// reads it (discoverOperators); nothing is ever typed into its tmux.

// One fake operator "op1" whose visible screen the test sets; the fake rule
// evaluator reads BLOCKED / WORK from it, anything else is idle, UNKNOWN is
// "no rule matched" (unknown).
function fakeOperatorHost() {
  const config: OperatorConfig = { dir: "/s", tmuxBin: "/usr/bin/tmux", uid: 7 };
  const calls: string[][] = [];
  const host: {
    screen: string;
    running: boolean;
    agent: boolean;
    /** `ps` cannot be read (the process table gives no answer). */
    psFails: boolean;
    /** `ps` ran but printed nothing. */
    psEmpty: boolean;
    /** `list-panes` gives no answer (could not start, timed out). */
    panesUnanswered: boolean;
    calls: string[][];
    deps: OperatorDiscoveryDeps;
  } = {
    screen: "IDLE",
    running: true,
    agent: true,
    psFails: false,
    psEmpty: false,
    panesUnanswered: false,
    calls,
    deps: {
      config,
      readDir: async () => (host.running ? ["op-op1"] : []),
      statEntry: async (path: string) =>
        path === "/s" ? { isSocket: false, uid: 7 } : { isSocket: true, uid: 7 },
      run: async (argv: string[]) => {
        calls.push(argv);
        if (argv.includes("list-panes")) {
          if (host.panesUnanswered) return { ok: false, stdout: "", unanswered: true };
          return host.running
            ? { ok: true, stdout: "1\t100\t1794692428\t/home/u/proj\top1" }
            : { ok: false, stdout: "" };
        }
        if (argv.includes("capture-pane")) return { ok: true, stdout: host.screen };
        return { ok: false, stdout: "" };
      },
      processSnapshot: async () => {
        if (host.psFails) throw new Error("ps could not run");
        if (host.psEmpty) return parseProcessTable("");
        return parseProcessTable(
          (host.agent
            ? ["100 1 bash -lc x", "101 100 claude -n op1"]
            : ["100 1 bash -lc x"]
          ).join("\n"),
        );
      },
      evaluate: (_agent, input) => {
        const state = input.screen.includes("BLOCKED")
          ? "blocked"
          : input.screen.includes("WORK")
            ? "working"
            : input.screen.includes("UNKNOWN")
              ? "unknown"
              : "idle";
        return {
          state,
          ruleId: `${state}_rule`,
          region: null,
          visibleIdle: false,
          visibleBlocker: state === "blocked",
          visibleWorking: false,
          skip: false,
          manifestVersion: "claude@test",
        };
      },
    } as OperatorDiscoveryDeps,
  };
  return host;
}

function harness({
  recipients = async () => ["owner"],
  mayView = async () => true,
  send,
  sendTimeoutMs,
}: {
  recipients?: () => Promise<string[]>;
  mayView?: (userId: string, operator: OperatorInfo) => Promise<boolean>;
  send?: (userId: string, operator: OperatorInfo) => Promise<void>;
  sendTimeoutMs?: number;
} = {}) {
  const host = fakeOperatorHost();
  const sent: Array<{ userId: string; name: string }> = [];
  const alerts = createOperatorBlockedAlerts(
    {
      discover: () => discoverOperators(host.deps),
      recipients,
      mayView,
      send: async (userId, operator) => {
        sent.push({ userId, name: operator.name });
        if (send) await send(userId, operator);
      },
    },
    sendTimeoutMs === undefined ? {} : { sendTimeoutMs },
  );
  return { host, sent, alerts };
}

describe("operator blocked alerts", () => {
  test("one notification on the transition into needs you", async () => {
    const { host, sent, alerts } = harness();
    host.screen = "WORK";
    await alerts.tick();
    expect(sent).toEqual([]);
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toEqual([{ userId: "owner", name: "op1" }]);
  });

  test("none while it stays in needs you", async () => {
    const { host, sent, alerts } = harness();
    host.screen = "BLOCKED";
    await alerts.tick();
    await alerts.tick();
    await alerts.tick();
    expect(sent).toHaveLength(1);
    // A screen no rule recognises is not a change of state (the terminals
    // keep their committed status on "unknown" too): still the same episode.
    host.screen = "UNKNOWN";
    await alerts.tick();
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toHaveLength(1);
  });

  test("a second one after it left needs you and came back", async () => {
    const { host, sent, alerts } = harness();
    host.screen = "BLOCKED";
    await alerts.tick();
    host.screen = "WORK";
    await alerts.tick();
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toHaveLength(2);
    host.screen = "IDLE";
    await alerts.tick();
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toHaveLength(3);
  });

  test("an idle or working operator sends nothing", async () => {
    const { host, sent, alerts } = harness();
    for (const screen of ["IDLE", "WORK", "IDLE", "UNKNOWN", "WORK"]) {
      host.screen = screen;
      await alerts.tick();
    }
    expect(sent).toEqual([]);
  });

  test("an episode ends when the agent or the operator goes away", async () => {
    const { host, sent, alerts } = harness();
    host.screen = "BLOCKED";
    await alerts.tick();
    host.agent = false;
    await alerts.tick();
    host.agent = true;
    await alerts.tick();
    expect(sent).toHaveLength(2);
    host.running = false;
    await alerts.tick();
    host.running = true;
    await alerts.tick();
    expect(sent).toHaveLength(3);
  });

  test("none for a receiver who may not see that operator", async () => {
    const asked: string[] = [];
    const { host, sent, alerts } = harness({
      recipients: async () => ["owner", "member"],
      mayView: async (userId, operator) => {
        asked.push(`${userId}:${operator.name}`);
        return userId === "owner";
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toEqual([{ userId: "owner", name: "op1" }]);
    expect(asked.sort()).toEqual(["member:op1", "owner:op1"]);
  });

  test("nothing is typed into or sent to the operator's tmux beyond the reads", async () => {
    const { host, alerts } = harness();
    for (const screen of ["WORK", "BLOCKED", "BLOCKED", "IDLE", "BLOCKED"]) {
      host.screen = screen;
      await alerts.tick();
    }
    expect(host.calls.length).toBeGreaterThan(0);
    for (const argv of host.calls) {
      // The tmux command is the word after "-S <socket>".
      expect(argv[0]).toBe("/usr/bin/tmux");
      expect(argv[1]).toBe("-S");
      expect(["list-panes", "capture-pane"]).toContain(argv[3]);
      for (const word of ["send-keys", "send", "paste-buffer", "kill-server",
        "kill-session", "respawn-pane", "new-session", "attach-session"]) {
        expect(argv).not.toContain(word);
      }
    }
  });

  test("ticks do not overlap", async () => {
    let release: () => void = () => {};
    let discovers = 0;
    const alerts = createOperatorBlockedAlerts({
      discover: async () => {
        discovers += 1;
        await new Promise<void>((resolve) => (release = resolve));
        return [];
      },
      recipients: async () => [],
      mayView: async () => true,
      send: async () => {},
    });
    const first = alerts.tick();
    await alerts.tick();
    release();
    await first;
    expect(discovers).toBe(1);
  });

  test("a read that fails during a wait does not announce the same wait twice", async () => {
    const { host, sent, alerts } = harness();
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toHaveLength(1);
    // The process table cannot be read: whether the agent runs is unknown.
    host.psFails = true;
    await alerts.tick();
    host.psFails = false;
    await alerts.tick();
    expect(sent).toHaveLength(1);
    // ps ran but printed nothing: the pane's own process is missing from it.
    host.psEmpty = true;
    await alerts.tick();
    host.psEmpty = false;
    await alerts.tick();
    expect(sent).toHaveLength(1);
    // The operator's tmux gives no answer: unknown, not "stopped".
    host.panesUnanswered = true;
    await alerts.tick();
    host.panesUnanswered = false;
    await alerts.tick();
    expect(sent).toHaveLength(1);
    // A conclusive end still ends the episode.
    host.screen = "WORK";
    await alerts.tick();
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toHaveLength(2);
  });

  test("an error while loading the recipients is retried on the next pass, once", async () => {
    let calls = 0;
    const { host, sent, alerts } = harness({
      recipients: async () => {
        calls += 1;
        if (calls === 1) throw new Error("database busy");
        return ["owner"];
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick().catch(() => {});
    expect(sent).toEqual([]);
    await alerts.tick();
    expect(sent).toEqual([{ userId: "owner", name: "op1" }]);
    await alerts.tick();
    expect(sent).toHaveLength(1);
  });

  test("an error while deciding one recipient retries only the undecided ones", async () => {
    let memberAsks = 0;
    const { host, sent, alerts } = harness({
      recipients: async () => ["owner", "member"],
      mayView: async (userId) => {
        if (userId === "member" && ++memberAsks === 1) throw new Error("grant read failed");
        return true;
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick().catch(() => {});
    expect(sent).toEqual([{ userId: "owner", name: "op1" }]);
    await alerts.tick();
    await alerts.tick();
    expect(sent).toEqual([
      { userId: "owner", name: "op1" },
      { userId: "member", name: "op1" },
    ]);
  });

  test("a failed send to one device is not sent again", async () => {
    const { host, sent, alerts } = harness({
      send: async () => {
        throw new Error("push service refused");
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick();
    await alerts.tick();
    expect(sent).toHaveLength(1);
  });

  test("a send that never finishes holds the pass only up to the time limit", async () => {
    const { host, sent, alerts } = harness({
      recipients: async () => ["slow", "owner"],
      send: (userId) =>
        userId === "slow" ? new Promise<void>(() => {}) : Promise.resolve(),
      sendTimeoutMs: 30,
    });
    host.screen = "BLOCKED";
    const started = Date.now();
    const outcome = await Promise.race([
      alerts.tick().then(() => "done"),
      Bun.sleep(1_000).then(() => "stuck"),
    ]);
    expect(outcome).toBe("done");
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(sent).toEqual([
      { userId: "slow", name: "op1" },
      { userId: "owner", name: "op1" },
    ]);
    // The next pass is not held either, and the slow device is not retried.
    host.screen = "WORK";
    await alerts.tick();
    host.screen = "BLOCKED";
    const again = await Promise.race([
      alerts.tick().then(() => "done"),
      Bun.sleep(1_000).then(() => "stuck"),
    ]);
    expect(again).toBe("done");
    expect(sent).toHaveLength(4);
  });

  test("an operator that waits before a pause by the host and after it is announced once", async () => {
    let clock = 0;
    const hold = createHostHold();
    const host = fakeOperatorHost();
    const cache = createOperatorDiscoveryCache(() => discoverOperators(host.deps), { now: () => clock, hold });
    const sent: string[] = [];
    const alerts = createOperatorBlockedAlerts({
      discover: () => cache.get(),
      recipients: async () => ["owner"],
      mayView: async () => true,
      send: async (_userId, operator) => {
        sent.push(operator.name);
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick();
    expect(sent).toEqual(["op1"]);

    hold.set("host");
    const asked = host.calls.length;
    clock += 3_600_000;
    // The server's timer does not even ask; one that does gets the list of before.
    await alerts.tick();
    expect(host.calls).toHaveLength(asked);

    hold.set(null);
    await alerts.tick();
    expect(host.calls.length).toBeGreaterThan(asked);
    expect(sent).toEqual(["op1"]);
    // Its episode was kept, and the next one is news as ever.
    host.screen = "WORK";
    clock += 20_000;
    await alerts.tick();
    host.screen = "BLOCKED";
    clock += 20_000;
    await alerts.tick();
    expect(sent).toEqual(["op1", "op1"]);
  });

  test("a look that is held back with no list known ends no wait", async () => {
    const host = fakeOperatorHost();
    let isHeld = false;
    const sent: string[] = [];
    const alerts = createOperatorBlockedAlerts({
      discover: () => (isHeld ? Promise.reject(new OperatorsHeld()) : discoverOperators(host.deps)),
      recipients: async () => ["owner"],
      mayView: async () => true,
      send: async (_userId, operator) => {
        sent.push(operator.name);
      },
    });
    host.screen = "BLOCKED";
    await alerts.tick();
    isHeld = true;
    await expect(alerts.tick()).rejects.toBeInstanceOf(OperatorsHeld);
    isHeld = false;
    await alerts.tick();
    expect(sent).toEqual(["op1"]);
  });

  test("the server-side poll interval is a named constant of a few seconds", () => {
    expect(OPERATOR_ALERT_POLL_INTERVAL_MS).toBeGreaterThanOrEqual(2_000);
    expect(OPERATOR_ALERT_POLL_INTERVAL_MS).toBeLessThanOrEqual(30_000);
  });
});

describe("operator blocked tracker", () => {
  const op = (status: OperatorInfo["agentStatus"], agentName: OperatorInfo["agentName"] = "claude"): OperatorInfo => ({
    name: "op1",
    cwd: "/home/u/proj",
    agentName,
    agentStatus: status,
    agentStatusRule: null,
    agentRulesVersion: null,
    lastActivityAt: 0,
  });

  test("a different agent in the same operator starts a new episode", () => {
    const tracker = createOperatorBlockedTracker();
    expect(tracker.observe([op("blocked", "claude")])).toHaveLength(1);
    expect(tracker.observe([op("blocked", "claude")])).toHaveLength(0);
    expect(tracker.observe([op("blocked", "codex")])).toHaveLength(1);
  });

  test("an operator already blocked at the first look is announced once", () => {
    // Same as a terminal after a server restart: the episode lives in
    // memory only, so the first evaluation that finds it blocked pushes.
    const tracker = createOperatorBlockedTracker();
    expect(tracker.observe([op("blocked")]).map((o) => o.name)).toEqual(["op1"]);
  });
});

describe("who receives an operator alert", () => {
  const base = {
    legacyBypass: false,
    edgeTrustedTunnel: false,
    bootstrapComplete: true,
    user: { role: "owner" as const, disabled: false },
    identityResolvesToUser: true,
    rootId: "root_home",
    hasGrant: () => false,
  };

  test("an owner or admin whose roots hold the folder", () => {
    expect(operatorVisibleToPushUser(base)).toBe(true);
    expect(operatorVisibleToPushUser({ ...base, user: { role: "admin", disabled: false } })).toBe(true);
  });

  test("not a member, even with grants on the folder's root", () => {
    const rootGrants = (cap: string, type: string, id: string) =>
      type === "root" && id === "root_home" && (cap === "terminal.create" || cap === "root.use");
    expect(operatorVisibleToPushUser({ ...base, user: { role: "member", disabled: false } })).toBe(false);
    expect(
      operatorVisibleToPushUser({ ...base, user: { role: "member", disabled: false }, hasGrant: rootGrants }),
    ).toBe(false);
  });

  test("not a disabled user, not before bootstrap, not outside the allowed roots", () => {
    expect(operatorVisibleToPushUser({ ...base, user: { role: "owner", disabled: true } })).toBe(false);
    expect(operatorVisibleToPushUser({ ...base, user: null })).toBe(false);
    expect(operatorVisibleToPushUser({ ...base, bootstrapComplete: false })).toBe(false);
    expect(operatorVisibleToPushUser({ ...base, rootId: null })).toBe(false);
    expect(operatorVisibleToPushUser({ ...base, legacyBypass: true, rootId: null })).toBe(false);
  });

  test("not a user whose recorded identity does not resolve to exactly that user", () => {
    expect(operatorVisibleToPushUser({ ...base, identityResolvesToUser: false })).toBe(false);
    expect(
      operatorVisibleToPushUser({ ...base, identityResolvesToUser: false, edgeTrustedTunnel: true }),
    ).toBe(false);
  });

  test("the legacy and edge-trusted modes see what GET /api/operators shows them", () => {
    const member = { role: "member" as const, disabled: false };
    expect(operatorVisibleToPushUser({ ...base, user: member, legacyBypass: true })).toBe(true);
    expect(operatorVisibleToPushUser({ ...base, user: member, edgeTrustedTunnel: true })).toBe(true);
    expect(
      operatorVisibleToPushUser({ ...base, user: { role: "owner", disabled: true }, edgeTrustedTunnel: true }),
    ).toBe(false);
  });
});

describe("operator push text", () => {
  test("names the operator in plain words and opens its attached view", () => {
    const payload = JSON.parse(
      buildOperatorBlockedPushPayload("myclaude-operator", "/?session=abc"),
    );
    expect(payload.title).toBe("DeckTerm");
    expect(payload.body).toBe("Operator myclaude-operator needs your input");
    expect(payload.data).toEqual({ url: "/?session=abc" });
    expect(payload.tag).toMatch(/^deckterm-operator-[A-Za-z0-9_-]+$/);
    expect(payload.tag).not.toContain("myclaude");
    expect(payload.silent).toBe(false);
  });
});
