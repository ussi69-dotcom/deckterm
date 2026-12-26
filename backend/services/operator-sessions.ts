// Operator sessions (design docs/plans/2026-11-14-operator-sessions-panel-design.md).
//
// An operator is a long-lived Claude Code session the owner starts with
// `operator-tmux start <name> …` outside DeckTerm: a systemd unit of its own
// and a tmux server of its own on the socket `op-<name>` in the service
// user's tmux socket folder, with one session `<name>`. DeckTerm only OBSERVES
// them (list, read the visible screen in memory) and gives the owner a
// terminal that is an attached tmux client. It never starts, stops, kills or
// types into one.
//
// Operator servers run the SYSTEM tmux (3.4) while DeckTerm's panes run a
// private 3.8, and a client of one version cannot talk to a server of the
// other: every call here uses the configured binary by its full path and an
// explicit socket path (-S), never `tmux` from PATH, never a shell string.

import { lstat, readdir } from "node:fs/promises";
import { basename, dirname, join } from "node:path";
import type { RuleAgent, ScreenRuleInput, ScreenRuleResult } from "../agent-screen-rules";
import { createHostHold, type HostHold } from "./host-hold";
import { countHostRead } from "./host-read-counter";
import {
  collectProcessTreeArgs,
  type ProcessSnapshot,
} from "./runtime-sync-cache";

/** The pattern `operator-tmux` itself enforces for a name. */
export const OPERATOR_NAME_RE = /^[a-z0-9][a-z0-9-]{0,40}$/;
export const OPERATOR_SOCKET_PREFIX = "op-";
/** One discovery is shared by every poll of every actor for this long. */
export const OPERATOR_DISCOVERY_TTL_MS = 3_000;
/**
 * Per tmux call, and again for its output after it exits; a wedged operator
 * server must not stall a poll (runOperatorArgv never waits for the output
 * of a killed client to close).
 */
export const OPERATOR_TMUX_TIMEOUT_MS = 2_000;
/** A discovery still running after this long is not handed to a later poll. */
export const OPERATOR_DISCOVERY_MAX_IN_FLIGHT_MS = 10_000;
/** At most this many sockets are probed per discovery. */
export const OPERATOR_MAX_CANDIDATES = 64;

const SAFE_PATH_RE = /^\/[A-Za-z0-9._/-]*$/;

export function isValidOperatorName(value: unknown): value is string {
  return typeof value === "string" && OPERATOR_NAME_RE.test(value);
}

export type OperatorConfig = {
  /** Absolute folder that holds the `op-<name>` sockets. */
  dir: string;
  /** Absolute path of the tmux binary the operator servers run. */
  tmuxBin: string;
  /** Unix uid that must own every socket (the service user). */
  uid: number;
};

/**
 * Reads DECKTERM_OPERATOR_TMUX_DIR (default `/tmp/tmux-<uid>`, tmux's default
 * for `-L` without TMUX_TMPDIR) and DECKTERM_OPERATOR_TMUX_BIN (default
 * `/usr/bin/tmux`). Null when a value is not a plain absolute path, so the
 * feature is off rather than pointed somewhere odd.
 */
export function resolveOperatorConfig(
  env: Record<string, string | undefined>,
  uid: number,
): OperatorConfig | null {
  if (!Number.isInteger(uid) || uid < 0) return null;
  const dir = (env.DECKTERM_OPERATOR_TMUX_DIR || `/tmp/tmux-${uid}`).trim();
  const tmuxBin = (env.DECKTERM_OPERATOR_TMUX_BIN || "/usr/bin/tmux").trim();
  if (!SAFE_PATH_RE.test(dir) || dir.includes("..")) return null;
  if (!SAFE_PATH_RE.test(tmuxBin) || tmuxBin.includes("..")) return null;
  return { dir: dir.replace(/\/+$/, "") || "/", tmuxBin, uid };
}

export function operatorSocketPath(config: OperatorConfig, name: string): string {
  if (!isValidOperatorName(name)) throw new Error("invalid operator name");
  return join(config.dir, `${OPERATOR_SOCKET_PREFIX}${name}`);
}

/**
 * The attached view's pane command, as an argv (tmux runs a multi-argument
 * command with execvp, so no shell parses it). `env -u TMUX`: a tmux client
 * refuses to attach while TMUX says it already runs inside a tmux. `-u`:
 * UTF-8 output whatever the locale. `=<name>` targets that session exactly.
 */
export function buildOperatorAttachArgv(
  config: OperatorConfig,
  name: string,
): string[] {
  return [
    "/usr/bin/env",
    "-u",
    "TMUX",
    config.tmuxBin,
    "-u",
    "-S",
    operatorSocketPath(config, name),
    "attach-session",
    "-t",
    `=${name}`,
  ];
}

// --- Pure parsers -------------------------------------------------------------

export const OPERATOR_PANE_FORMAT = [
  "#{pane_active}",
  "#{pane_pid}",
  "#{window_activity}",
  "#{pane_current_path}",
  "#{pane_title}",
].join("\t");

export type OperatorPane = {
  pid: number;
  /** Milliseconds since the epoch, 0 when unknown. */
  activityAt: number;
  cwd: string;
  title: string;
};

/** The active pane from `list-panes -F OPERATOR_PANE_FORMAT`, else the first. */
export function parseOperatorPanes(output: string): OperatorPane | null {
  let first: OperatorPane | null = null;
  for (const line of String(output || "").split("\n")) {
    if (!line.trim()) continue;
    const [active, pid, activity, cwd, ...titleParts] = line.split("\t");
    const pane: OperatorPane = {
      pid: Number.parseInt(pid || "", 10) || 0,
      activityAt: (Number.parseInt(activity || "", 10) || 0) * 1000,
      cwd: String(cwd || ""),
      title: titleParts.join("\t").slice(0, 256),
    };
    if (!pane.cwd.startsWith("/")) continue;
    if (active === "1") return pane;
    first ??= pane;
  }
  return first;
}

function commandBasename(token: string | undefined): string {
  return basename(String(token || ""));
}

/**
 * Which agent runs under the pane: the first process whose program (or, for
 * an interpreter, its script) is `claude` or `codex`. Wrappers such as
 * `timeout 5h claude …` have the agent as their own child, which matches.
 */
export function detectOperatorAgent(processArgs: string[]): RuleAgent | null {
  for (const args of processArgs) {
    const tokens = String(args || "").trim().split(/\s+/);
    const program = commandBasename(tokens[0]);
    const candidates =
      program === "node" || program === "bun" ? [tokens[1]] : [tokens[0]];
    for (const token of candidates) {
      const name = commandBasename(token);
      if (name === "claude" || name === "codex") return name;
    }
  }
  return null;
}

/**
 * The operator a DeckTerm attached view is attached to, or null. Only the
 * pane's OWN process counts (DeckTerm's view execs the client as the pane
 * command; a client typed into a shell is a child of that shell, and that
 * shell's pane keeps a transcript), and only a `-S` socket in the operator
 * folder `dir`. `processArgs[0]` is the pane process (collectProcessTreeArgs).
 */
export function parseOperatorAttachClient(
  processArgs: string[],
  dir: string,
): string | null {
  for (const args of processArgs.slice(0, 1)) {
    const tokens = String(args || "").trim().split(/\s+/);
    // The tmux client itself (also when started through `env -u TMUX`).
    let start = 0;
    if (commandBasename(tokens[0]) === "env") {
      start = tokens.findIndex((t, i) => i > 0 && commandBasename(t) === "tmux");
      if (start < 0) continue;
    }
    if (commandBasename(tokens[start]) !== "tmux") continue;
    let name: string | null = null;
    let attach = false;
    for (let i = start + 1; i < tokens.length; i++) {
      const token = tokens[i]!;
      if ((token === "-L" || token === "-S") && i + 1 < tokens.length) {
        const path = tokens[i + 1]!;
        const value = basename(path);
        if (
          token === "-S" &&
          dirname(path) === dir &&
          value.startsWith(OPERATOR_SOCKET_PREFIX)
        ) {
          const candidate = value.slice(OPERATOR_SOCKET_PREFIX.length);
          if (isValidOperatorName(candidate)) name = candidate;
        }
        i += 1;
        continue;
      }
      if (token.startsWith("-")) continue;
      // The first non-option word is the tmux command.
      attach = token === "attach" || token === "attach-session" || token === "a";
      break;
    }
    if (name && attach) return name;
  }
  return null;
}

// --- Discovery -----------------------------------------------------------------

export type OperatorInfo = {
  name: string;
  cwd: string;
  agentName: RuleAgent | null;
  agentStatus: "working" | "blocked" | "idle" | null;
  agentStatusRule: string | null;
  agentRulesVersion: string | null;
  lastActivityAt: number;
  /**
   * Set when this look could not read the operator: its pane list or the
   * process table gave no answer (could not start, timed out). The other
   * fields are then not a fresh observation, and a row without a pane has
   * an empty `cwd` and is not listed. Absent on a normal read.
   */
  unreadable?: true;
};

export type OperatorRunResult = {
  ok: boolean;
  stdout: string;
  /**
   * The command never ran to an exit of its own (could not start, was killed
   * at the time limit, its output could not be read): no answer either way,
   * unlike a non-zero exit, where tmux itself answered (no server, no such
   * session).
   */
  unanswered?: true;
};
export type OperatorEntryStat = { isSocket: boolean; uid: number; mode?: number };

/**
 * The socket folder is trusted only when the service uid owns it and nobody
 * else may write to it (tmux makes it 0700): a tmux client obeys its server,
 * so a server planted by another user must never be connected to.
 */
export async function operatorDirTrusted(
  deps: Pick<OperatorDiscoveryDeps, "config" | "statEntry">,
): Promise<boolean> {
  const info = await deps.statEntry(deps.config.dir).catch(() => null);
  if (!info || info.uid !== deps.config.uid) return false;
  return typeof info.mode !== "number" || (info.mode & 0o022) === 0;
}

/** The trusted folder holds `op-<name>` as a socket of the service uid. */
export async function operatorSocketTrusted(
  deps: Pick<OperatorDiscoveryDeps, "config" | "statEntry">,
  name: string,
): Promise<boolean> {
  if (!isValidOperatorName(name)) return false;
  if (!(await operatorDirTrusted(deps))) return false;
  const info = await deps
    .statEntry(operatorSocketPath(deps.config, name))
    .catch(() => null);
  return Boolean(info && info.isSocket && info.uid === deps.config.uid);
}

export type OperatorDiscoveryDeps = {
  config: OperatorConfig;
  /** Runs an argv with a timeout; never throws. */
  run(argv: string[]): Promise<OperatorRunResult>;
  readDir(dir: string): Promise<string[]>;
  /** lstat: is it a socket, who owns it, its mode. Null when missing. */
  statEntry(path: string): Promise<OperatorEntryStat | null>;
  processSnapshot(): Promise<ProcessSnapshot | null>;
  evaluate(agent: RuleAgent, input: ScreenRuleInput): ScreenRuleResult;
};

/** Socket names in the folder that look like operators and are sockets of the service uid. */
export async function listOperatorCandidates(
  deps: Pick<OperatorDiscoveryDeps, "config" | "readDir" | "statEntry">,
): Promise<string[]> {
  const { config } = deps;
  if (!(await operatorDirTrusted(deps))) return [];
  let entries: string[];
  try {
    entries = await deps.readDir(config.dir);
  } catch {
    return [];
  }
  const names: string[] = [];
  for (const entry of entries.sort()) {
    if (!entry.startsWith(OPERATOR_SOCKET_PREFIX)) continue;
    const name = entry.slice(OPERATOR_SOCKET_PREFIX.length);
    if (!isValidOperatorName(name)) continue;
    const info = await deps
      .statEntry(join(config.dir, entry))
      .catch(() => null);
    if (!info || !info.isSocket || info.uid !== config.uid) continue;
    names.push(name);
    if (names.length >= OPERATOR_MAX_CANDIDATES) break;
  }
  return names;
}

/** The running operator's pane, or null (no server, no such session, stale socket). */
export async function probeOperator(
  deps: Pick<OperatorDiscoveryDeps, "config" | "run">,
  name: string,
): Promise<OperatorPane | null> {
  return (await probeOperatorPane(deps, name)).pane;
}

/** probeOperator, telling "tmux gave no answer" (`unanswered`) from "not running". */
async function probeOperatorPane(
  deps: Pick<OperatorDiscoveryDeps, "config" | "run">,
  name: string,
): Promise<{ pane: OperatorPane | null; unanswered: boolean }> {
  if (!isValidOperatorName(name)) return { pane: null, unanswered: false };
  const result = await deps.run([
    deps.config.tmuxBin,
    "-S",
    operatorSocketPath(deps.config, name),
    "list-panes",
    "-t",
    `=${name}:`,
    "-F",
    OPERATOR_PANE_FORMAT,
  ]);
  if (!result.ok) return { pane: null, unanswered: Boolean(result.unanswered) };
  return { pane: parseOperatorPanes(result.stdout), unanswered: false };
}

/**
 * Every running operator with its folder and, when an agent runs in it, the
 * screen-rule status of its visible screen. The capture is held in memory for
 * this one evaluation only: never logged, never stored.
 */
export async function discoverOperators(
  deps: OperatorDiscoveryDeps,
): Promise<OperatorInfo[]> {
  // One round is one read for the host monitor, however many sockets it asks.
  const counted = countHostRead("operators");
  let found = null as OperatorInfo[] | null;
  try {
    const names = await listOperatorCandidates(deps);
    if (!names.length) return (found = []);
    const panes = await Promise.all(
      names.map(async (name) => ({ name, ...(await probeOperatorPane(deps, name)) })),
    );
    // A socket whose server gave no answer this time: not listed, but kept as
    // an unreadable row so a watcher does not take it for a stopped operator.
    const unanswered: OperatorInfo[] = panes
      .filter((entry) => entry.pane === null && entry.unanswered)
      .map(({ name }) => ({
        name,
        cwd: "",
        agentName: null,
        agentStatus: null,
        agentStatusRule: null,
        agentRulesVersion: null,
        lastActivityAt: 0,
        unreadable: true,
      }));
    const live = panes.filter(
      (entry): entry is { name: string; pane: OperatorPane; unanswered: boolean } =>
        entry.pane !== null,
    );
    if (!live.length) return (found = unanswered);
    const snapshot = await deps.processSnapshot().catch(() => null);
    const read = await Promise.all(
      live.map(async ({ name, pane }) => {
        const tree =
          snapshot && pane.pid > 0 ? collectProcessTreeArgs(snapshot, pane.pid) : [];
        const agent = detectOperatorAgent(tree);
        const info: OperatorInfo = {
          name,
          cwd: pane.cwd,
          agentName: agent,
          agentStatus: null,
          agentStatusRule: null,
          agentRulesVersion: null,
          lastActivityAt: pane.activityAt,
        };
        // No process table, or one without the pane's own process (ps failed
        // or printed nothing): whether an agent runs is unknown, not "none".
        if (!snapshot || (pane.pid > 0 && !snapshot.argsByPid.has(pane.pid))) {
          info.unreadable = true;
        }
        if (!agent) return info;
        const capture = await deps.run([
          deps.config.tmuxBin,
          "-S",
          operatorSocketPath(deps.config, name),
          "capture-pane",
          "-p",
          "-t",
          `=${name}:`,
        ]);
        if (!capture.ok) return info;
        try {
          const result = deps.evaluate(agent, {
            screen: capture.stdout,
            title: pane.title,
          });
          if (result.state !== "unknown") {
            info.agentStatus = result.state;
            info.agentStatusRule = result.ruleId;
            info.agentRulesVersion = result.manifestVersion || null;
          }
        } catch {
          // Broken rules: no status, the row still shows (as idle).
        }
        return info;
      }),
    );
    return (found = [...read, ...unanswered]);
  } finally {
    counted?.end(found ? outcomeOfRound(found) : "failed");
  }
}

/** A row without a folder is a socket that gave no answer. */
function outcomeOfRound(found: OperatorInfo[]): "whole" | "part" | "failed" {
  if (found.length > 0 && found.every(({ cwd }) => cwd === "")) return "failed";
  return found.some(({ unreadable }) => unreadable) ? "part" : "whole";
}

/** Reading is paused, so nobody looks, and no list is known from before the pause. */
export class OperatorsHeld extends Error {
  constructor() {
    super("nobody looks for operator sessions while reading is paused");
    this.name = "OperatorsHeld";
  }
}

/**
 * One discovery at a time, its result shared for `ttlMs`. Failures are not
 * cached. A discovery older than `maxInFlightMs` is left to finish on its own
 * and a later call starts a new one, so one stuck discovery cannot hang every
 * later poll.
 *
 * While `hold` holds reads back no discovery starts. get() then answers the last
 * list, however old, else the discovery that began before, for as long as that is
 * not older than `maxInFlightMs`, and else it rejects with OperatorsHeld: an empty
 * list would say that there are no operators, and would end every blocked episode
 * of the alerts.
 */
export function createOperatorDiscoveryCache(
  discover: () => Promise<OperatorInfo[]>,
  {
    ttlMs = OPERATOR_DISCOVERY_TTL_MS,
    maxInFlightMs = OPERATOR_DISCOVERY_MAX_IN_FLIGHT_MS,
    now = Date.now,
    hold = createHostHold(),
  }: {
    ttlMs?: number;
    maxInFlightMs?: number;
    now?: () => number;
    /** Without it nothing is ever held back. */
    hold?: Pick<HostHold, "run" | "why">;
  } = {},
) {
  let inFlight: { at: number; promise: Promise<OperatorInfo[]> } | null = null;
  let last: { at: number; value: OperatorInfo[]; isOutdated: boolean } | null = null;

  /** The discovery that is running, unless it has been for too long. */
  function underWay(): Promise<OperatorInfo[]> | null {
    return inFlight && now() - inFlight.at < maxInFlightMs ? inFlight.promise : null;
  }

  function look(): Promise<OperatorInfo[]> {
    const at = now();
    const promise: Promise<OperatorInfo[]> = discover()
      .then((value) => {
        // A discovery that was given up on does not overwrite a newer one.
        if (inFlight?.promise === promise) last = { at: now(), value, isOutdated: false };
        return value;
      })
      .finally(() => {
        if (inFlight?.promise === promise) inFlight = null;
      });
    inFlight = { at, promise };
    return promise;
  }

  function whileHeld(): OperatorInfo[] | Promise<OperatorInfo[]> {
    if (last) return last.value;
    const begun = inFlight;
    // Also with a clock that was set back it is not waited for longer than that.
    const leftMs = begun ? Math.min(maxInFlightMs, begun.at + maxInFlightMs - now()) : 0;
    if (!begun || leftMs <= 0) throw new OperatorsHeld();
    return new Promise<OperatorInfo[]>((resolve, reject) => {
      // Whoever began it is told how it failed; here it only leaves no list, as one that hangs does.
      const giveUp = () => reject(new OperatorsHeld());
      const timer = setTimeout(giveUp, leftMs);
      begun.promise.then(resolve, giveUp).finally(() => clearTimeout(timer));
    });
  }

  return {
    get(): Promise<OperatorInfo[]> {
      if (hold.why() === null) {
        if (last && !last.isOutdated && now() - last.at < ttlMs) return Promise.resolve(last.value);
        const begun = underWay();
        if (begun) return begun;
      }
      return hold.run("operators", look, whileHeld);
    },
    /** How old the last list is; null: there is none, or the clock was set back. */
    listAgeMs(): number | null {
      if (!last) return null;
      const ageMs = now() - last.at;
      return ageMs < 0 ? null : ageMs;
    },
    /** The next get() looks anew. While held the last list is still the best there is. */
    invalidate() {
      if (last) last.isOutdated = true;
    },
  };
}

// --- Real dependencies ------------------------------------------------------------

/** Runs an argv (never a shell) with a timeout; stdout only on success. */
export async function runOperatorArgv(
  argv: string[],
  { timeoutMs = OPERATOR_TMUX_TIMEOUT_MS }: { timeoutMs?: number } = {},
): Promise<OperatorRunResult> {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined || key === "TMUX" || key === "TMUX_PANE") continue;
    env[key] = value;
  }
  let proc: ReturnType<typeof Bun.spawn>;
  try {
    proc = Bun.spawn(argv, {
      stdin: "ignore",
      stdout: "pipe",
      stderr: "ignore",
      env,
    });
  } catch {
    return { ok: false, stdout: "", unanswered: true };
  }
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    try {
      proc.kill("SIGKILL");
    } catch {
      // already gone
    }
  }, timeoutMs);
  // A tmux client hands its output to its server, so a client killed while
  // that server is stopped leaves the output open: read it beside the exit
  // (as runScrollTmux does), never wait for it to close after a kill, and
  // bound the wait after a normal exit too.
  const reader = (proc.stdout as ReadableStream<Uint8Array>).getReader();
  const chunks: Uint8Array[] = [];
  const reading = (async () => {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return true;
      if (value) chunks.push(value);
    }
  })().catch(() => false);
  let graceTimer: ReturnType<typeof setTimeout> | null = null;
  try {
    const code = await proc.exited;
    clearTimeout(timer);
    if (timedOut || code !== 0) {
      // A non-zero exit is tmux's own answer; its output is not needed.
      void reader.cancel().catch(() => {});
      return timedOut
        ? { ok: false, stdout: "", unanswered: true }
        : { ok: false, stdout: "" };
    }
    const finished = await Promise.race([
      reading,
      new Promise<false>((resolve) => {
        graceTimer = setTimeout(() => resolve(false), timeoutMs);
      }),
    ]);
    if (!finished) {
      void reader.cancel().catch(() => {});
      return { ok: false, stdout: "", unanswered: true };
    }
    return { ok: true, stdout: Buffer.concat(chunks).toString("utf8") };
  } catch {
    return { ok: false, stdout: "", unanswered: true };
  } finally {
    clearTimeout(timer);
    if (graceTimer) clearTimeout(graceTimer);
  }
}

export async function readOperatorDir(dir: string): Promise<string[]> {
  return readdir(dir);
}

export async function statOperatorEntry(
  path: string,
): Promise<OperatorEntryStat | null> {
  try {
    const info = await lstat(path);
    return { isSocket: info.isSocket(), uid: info.uid, mode: info.mode & 0o7777 };
  } catch {
    return null;
  }
}
