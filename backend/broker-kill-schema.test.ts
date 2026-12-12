import { afterAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BROKER_KILL_TIMED_OUT,
  BROKER_KILL_TIMEOUT_MS,
  brokerKill,
} from "./services/broker-client";

/**
 * Isolation plan slice I5, operator follow-up: a stop the broker could not
 * carry out must never be reported as success.
 *
 * Broker half: `kill` asks systemd to stop the scope, then looks at the scope
 * again; it answers 0 only when systemd says the scope is not active (stopped,
 * or no such unit). The broker is loaded from this tree with Python's
 * SourceFileLoader (no root, no sudo, nothing installed); systemctl is a
 * stand-in script per case and the root-only steps are replaced.
 *
 * Client half: `brokerKill` gives the broker 10 seconds, then kills the child
 * and answers BROKER_KILL_TIMED_OUT, so the caller can tell a timeout.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, sys, tempfile

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
cases = json.loads(sys.argv[2])


def run_case(case):
    work = tempfile.mkdtemp(prefix="dk-brokerkill-")
    cfg = {
        "namespace": "deckterm-test",
        "service_uid": 999,
        "min_uid": 1000,
        "systemctl_path": case["systemctl"],
        "log_path": os.path.join(work, "broker.log"),
        "profiles": {},
    }

    def fake_load_config():
        b._CONFIG = cfg
        return cfg

    b.load_config = fake_load_config
    b.assert_packaging = lambda: None
    b.sanitize_process = lambda: None
    b._registry_ready = lambda c: work
    record = None
    if case.get("record"):
        record = os.path.join(work, "unit-" + case["record"]["session"] + ".json")
        with open(record, "w") as fh:
            json.dump({"unit": case["record"]["unit"]}, fh)
    out, err = io.StringIO(), io.StringIO()
    old = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    res = {"code": None, "error": None}
    try:
        res["code"] = b.main(case["argv"])
    except SystemExit as exc:
        res["code"] = exc.code
    except Exception as exc:
        res["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        sys.stdout, sys.stderr = old
    res["stderr"] = err.getvalue()
    res["record_kept"] = bool(record) and os.path.exists(record)
    return res


print(json.dumps([run_case(c) for c in cases]))
`;

type Result = {
  code: number | null;
  error: string | null;
  stderr: string;
  record_kept: boolean;
};

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in systemctl: `stop` exits with stopCode, `is-active` with
 *  activeCode; every call is appended to a log the test reads back. */
function standInSystemctl(stopCode: number, activeCode: number) {
  const dir = mkdtempSync(join(tmpdir(), "dk-systemctl-"));
  dirs.push(dir);
  const log = join(dir, "calls.log");
  const path = join(dir, "systemctl");
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in',
      `  stop) exit ${stopCode} ;;`,
      `  is-active) exit ${activeCode} ;;`,
      "esac",
      "exit 99",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return {
    path,
    calls: () => {
      try {
        return require("node:fs")
          .readFileSync(log, "utf8")
          .trim()
          .split("\n")
          .filter(Boolean);
      } catch {
        return [];
      }
    },
  };
}

function runCases(cases: Record<string, unknown>[]): Result[] {
  const proc = Bun.spawnSync(
    ["python3", "-c", DRIVER, BROKER, JSON.stringify(cases)],
    { stdout: "pipe", stderr: "pipe" },
  );
  if (proc.exitCode !== 0) {
    throw new Error(
      `driver failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return JSON.parse(new TextDecoder().decode(proc.stdout));
}

const SERVER_KILL = ["kill", "--tmux-server", "--uid", "1003"];
const SCOPE = "deckterm-tmuxsrv-1003.scope";

describe("kill --tmux-server answers 0 only when the scope is gone", () => {
  test("stop succeeds and the scope is gone: 0", () => {
    const ctl = standInSystemctl(0, 3);
    const [res] = runCases([{ systemctl: ctl.path, argv: SERVER_KILL }]);
    expect(res!.error).toBeNull();
    expect(res!.code).toBe(0);
    expect(ctl.calls()).toEqual([`stop ${SCOPE}`, `is-active --quiet ${SCOPE}`]);
  });

  test("stop fails and the scope is still active: a refusal, not 0", () => {
    const ctl = standInSystemctl(1, 0);
    const [res] = runCases([{ systemctl: ctl.path, argv: SERVER_KILL }]);
    expect(res!.error).toBeNull();
    expect(res!.code).not.toBe(0);
    expect(res!.code).toBe(71);
    expect(res!.stderr).toContain(SCOPE);
  });

  test("stop 'fails' because no such unit exists: 0", () => {
    // systemctl stop of an unknown unit exits 5; is-active then says 4 (no
    // such unit), or 3 (inactive) for a unit systemd still remembers.
    const gone = standInSystemctl(5, 4);
    const inactive = standInSystemctl(5, 3);
    const [a, b] = runCases([
      { systemctl: gone.path, argv: SERVER_KILL },
      { systemctl: inactive.path, argv: SERVER_KILL },
    ]);
    expect(a!.code).toBe(0);
    expect(b!.code).toBe(0);
  });

  test("systemctl cannot run, or cannot tell: a refusal, not 0", () => {
    const cannotTell = standInSystemctl(0, 1);
    const [missing, unclear] = runCases([
      { systemctl: "/nonexistent/dk-systemctl", argv: SERVER_KILL },
      { systemctl: cannotTell.path, argv: SERVER_KILL },
    ]);
    expect(missing!.error).toBeNull();
    expect(missing!.code).toBe(71);
    expect(unclear!.error).toBeNull();
    expect(unclear!.code).toBe(71);
  });
});

describe("kill --session has the same rule", () => {
  const record = { session: "term_kill_schema1", unit: "deckterm-term-kill-schema1.scope" };
  const argv = ["kill", "--session", record.session];

  test("a session scope that is gone answers 0 and its record is removed", () => {
    const ctl = standInSystemctl(0, 3);
    const [res] = runCases([{ systemctl: ctl.path, argv, record }]);
    expect(res!.code).toBe(0);
    expect(res!.record_kept).toBe(false);
  });

  test("a session scope still active is a refusal and its record is kept for a retry", () => {
    const ctl = standInSystemctl(1, 0);
    const [res] = runCases([{ systemctl: ctl.path, argv, record }]);
    expect(res!.code).toBe(71);
    expect(res!.record_kept).toBe(true);
  });

  test("no record is still an idempotent no-op (0, systemctl not called)", () => {
    const ctl = standInSystemctl(1, 0);
    const [res] = runCases([{ systemctl: ctl.path, argv }]);
    expect(res!.code).toBe(0);
    expect(ctl.calls()).toEqual([]);
  });
});

describe("brokerKill gives the broker a time limit", () => {
  test("the limit is 10 seconds, like the start-up broker calls", () => {
    expect(BROKER_KILL_TIMEOUT_MS).toBe(10_000);
  });

  test("a broker that never answers is killed and reported as a timeout", async () => {
    let seenArgv: string[] = [];
    let child: ReturnType<typeof Bun.spawn> | undefined;
    const started = Date.now();
    const code = await brokerKill(
      { tmuxServerUid: 1003 },
      { DECKTERM_BROKER_PATH: "/x/broker", NODE_ENV: "test" },
      200,
      (argv: string[]) => {
        seenArgv = argv;
        child = Bun.spawn(["sleep", "30"], { stdout: "ignore", stderr: "ignore" });
        return child;
      },
    );
    expect(code).toBe(BROKER_KILL_TIMED_OUT);
    expect(code).not.toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(seenArgv).toEqual([
      "sudo",
      "-n",
      "/x/broker",
      "kill",
      "--tmux-server",
      "--uid",
      "1003",
    ]);
    expect(child!.killed).toBe(true);
  });

  test("an answer inside the limit is the broker's own exit code", async () => {
    const run = (exit: number) =>
      brokerKill(
        { tmuxServerUid: 1003 },
        { DECKTERM_BROKER_PATH: "/x/broker", NODE_ENV: "test" },
        5_000,
        () => Bun.spawn(["sh", "-c", `exit ${exit}`], { stdout: "ignore", stderr: "ignore" }),
      );
    expect(await run(0)).toBe(0);
    expect(await run(71)).toBe(71);
  });
});
