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
import importlib.machinery, io, json, os, sys, tempfile, time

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
    # Review fixes B1 and B3: per-case cgroup root and stop limit.
    for key, attr in (("cgroup_root", "CGROUP_ROOT"), ("stop_timeout", "STOP_TIMEOUT_S"),
                      ("proc_root", "PROC_ROOT")):
        if key in case:
            setattr(b, attr, case[key])
    record = None
    if case.get("record"):
        record = os.path.join(work, "unit-" + case["record"]["session"] + ".json")
        if case.get("record_dir"):
            # Hardening H1-3: an entry that cannot be read (a folder here).
            os.mkdir(record)
        elif "record_raw" in case:
            with open(record, "w") as fh:
                fh.write(case["record_raw"])
        else:
            with open(record, "w") as fh:
                json.dump({"unit": case["record"]["unit"]}, fh)
    out, err = io.StringIO(), io.StringIO()
    old = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    res = {"code": None, "error": None}
    started = time.time()
    try:
        res["code"] = b.main(case["argv"])
    except SystemExit as exc:
        res["code"] = exc.code
    except Exception as exc:
        res["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        sys.stdout, sys.stderr = old
    res["stderr"] = err.getvalue()
    res["stdout"] = out.getvalue()
    res["record_kept"] = bool(record) and os.path.exists(record)
    res["seconds"] = time.time() - started
    return res


print(json.dumps([run_case(c) for c in cases]))
`;

type Result = {
  code: number | null;
  error: string | null;
  stderr: string;
  stdout?: string;
  record_kept: boolean;
  seconds: number;
};

const dirs: string[] = [];
afterAll(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A stand-in systemctl: `stop` exits with stopCode, `is-active` with
 *  activeCode; every call is appended to a log the test reads back.
 *  `show` (review fix B1) prints ActiveState and ControlGroup; by default
 *  they agree with activeCode (0: active; 3 or 4: inactive, no control group).
 *  `stopHangs` makes `stop` never return (review fix B3). */
function standInSystemctl(
  stopCode: number,
  activeCode: number,
  opts: {
    activeState?: string;
    controlGroup?: string;
    showCode?: number;
    stopHangs?: boolean;
    // Hardening H1-2: `show` answers without a ControlGroup line.
    omitControlGroup?: boolean;
    // Round 3 (G2): `is-active` says active (0) until `stop` has run.
    activeUntilStop?: boolean;
  } = {},
) {
  const dir = mkdtempSync(join(tmpdir(), "dk-systemctl-"));
  dirs.push(dir);
  const log = join(dir, "calls.log");
  const pidFile = join(dir, "stop.pid");
  const path = join(dir, "systemctl");
  const activeState = opts.activeState ?? (activeCode === 0 ? "active" : "inactive");
  const controlGroup = opts.controlGroup ?? "";
  writeFileSync(
    path,
    [
      "#!/bin/sh",
      `echo "$*" >> '${log}'`,
      'case "$1" in',
      opts.stopHangs
        ? `  stop) echo $$ > '${pidFile}'; exec sleep 8 ;;`
        : opts.activeUntilStop
          ? `  stop) : > '${dir}/stopped'; exit ${stopCode} ;;`
          : `  stop) exit ${stopCode} ;;`,
      opts.activeUntilStop
        ? `  is-active) [ -e '${dir}/stopped' ] && exit ${activeCode}; exit 0 ;;`
        : `  is-active) exit ${activeCode} ;;`,
      opts.omitControlGroup
        ? `  show) printf 'ActiveState=%s\\n' '${activeState}'; exit ${opts.showCode ?? 0} ;;`
        : `  show) printf 'ActiveState=%s\\nControlGroup=%s\\n' '${activeState}' '${controlGroup}'; exit ${opts.showCode ?? 0} ;;`,
      "esac",
      "exit 99",
      "",
    ].join("\n"),
  );
  chmodSync(path, 0o755);
  return {
    path,
    stopPid: () => {
      try {
        return Number(require("node:fs").readFileSync(pidFile, "utf8").trim());
      } catch {
        return null;
      }
    },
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
    // Review fix B1: after is-active, the unit's state and control group.
    expect(ctl.calls()).toEqual([
      `stop ${SCOPE}`,
      `is-active --quiet ${SCOPE}`,
      `show --property=ActiveState --property=ControlGroup ${SCOPE}`,
    ]);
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

  test("no record and the derived unit proven stopped: still a no-op (0); systemd is asked, nothing is stopped", () => {
    // Hardening H1 round 3 (G2): a missing registry entry is checked against
    // the unit the broker gives a raw terminal, deckterm-<session>.scope.
    const ctl = standInSystemctl(1, 3);
    const [res] = runCases([{ systemctl: ctl.path, argv }]);
    expect(res!.code).toBe(0);
    const unit = `deckterm-${record.session}.scope`;
    expect(ctl.calls()).toEqual([
      `is-active --quiet ${unit}`,
      `show --property=ActiveState --property=ControlGroup ${unit}`,
    ]);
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

// --- Review fix B1: "stopped" needs systemd's word AND an empty control group --

/** A cgroup tree in a temporary folder: the unit's group holds `procs`.
 *  `unified`: the root carries `cgroup.controllers`, as a cgroup v2 mount does.
 *  `events` (hardening H1-2): the group's cgroup.events text; by default what
 *  the kernel writes for `procs` ("populated 0" when empty, else 1), null for
 *  no such file. */
function cgroupTree(
  controlGroup: string,
  procs: string | null,
  unified = true,
  events?: string | null,
) {
  const root = mkdtempSync(join(tmpdir(), "dk-cgroup-"));
  dirs.push(root);
  if (unified) writeFileSync(join(root, "cgroup.controllers"), "cpu memory pids\n");
  if (procs !== null) {
    const dir = join(root, controlGroup);
    require("node:fs").mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "cgroup.procs"), procs);
    const text =
      events === undefined ? `populated ${procs.trim() ? 1 : 0}\nfrozen 0\n` : events;
    if (text !== null) writeFileSync(join(dir, "cgroup.events"), text);
  }
  return root;
}

describe("review fix B1: kill proves the scope is stopped", () => {
  const record = { session: "term_kill_schema2", unit: "deckterm-term-kill-schema2.scope" };
  const sessionArgv = ["kill", "--session", record.session];
  // Not derivable from the unit name: the path must come from systemd.
  const GROUP = "/custom.slice/somewhere-else.scope";

  test("deactivating is 'cannot tell': kill refuses and the record is kept", () => {
    const ctl = standInSystemctl(1, 3, { activeState: "deactivating", controlGroup: GROUP });
    const root = cgroupTree(GROUP, "");
    const [server, session] = runCases([
      { systemctl: ctl.path, argv: SERVER_KILL, cgroup_root: root },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: root },
    ]);
    expect(server!.error).toBeNull();
    expect(server!.code).toBe(71);
    expect(session!.code).toBe(71);
    expect(session!.record_kept).toBe(true);
  });

  test("failed with processes left in its control group refuses", () => {
    const ctl = standInSystemctl(1, 3, { activeState: "failed", controlGroup: GROUP });
    const [res] = runCases([
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "4242\n") },
    ]);
    expect(res!.code).toBe(71);
    expect(res!.record_kept).toBe(true);
  });

  test("failed and empty, or its control group gone: 0", () => {
    const ctl = standInSystemctl(1, 3, { activeState: "failed", controlGroup: GROUP });
    const [empty, gone] = runCases([
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "") },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, null) },
    ]);
    expect(empty!.code).toBe(0);
    expect(empty!.record_kept).toBe(false);
    expect(gone!.code).toBe(0);
  });

  test("no such unit (inactive, no control group): 0", () => {
    const ctl = standInSystemctl(5, 4, { activeState: "inactive", controlGroup: "" });
    const [res] = runCases([{ systemctl: ctl.path, argv: SERVER_KILL }]);
    expect(res!.code).toBe(0);
  });

  test("an unknown state, a failing show or a control group with '..' is 'cannot tell'", () => {
    const odd = standInSystemctl(0, 3, { activeState: "maintenance" });
    const failing = standInSystemctl(0, 3, { showCode: 1 });
    const dotted = standInSystemctl(0, 3, { activeState: "inactive", controlGroup: "/a/../../etc" });
    const results = runCases([
      { systemctl: odd.path, argv: SERVER_KILL },
      { systemctl: failing.path, argv: SERVER_KILL },
      { systemctl: dotted.path, argv: SERVER_KILL, cgroup_root: cgroupTree("/x", "") },
    ]);
    expect(results.map((r) => r.code)).toEqual([71, 71, 71]);
  });
});

describe("review fix B3: the broker's own stop has a time limit below the client's", () => {
  test("a systemctl stop that hangs is killed, then judged by the state check", () => {
    const ctl = standInSystemctl(0, 0, { stopHangs: true });
    const [res] = runCases([{ systemctl: ctl.path, argv: SERVER_KILL, stop_timeout: 0.5 }]);
    expect(res!.error).toBeNull();
    expect(res!.code).toBe(71);
    expect(res!.seconds).toBeLessThan(4);
    const pid = ctl.stopPid();
    expect(pid).not.toBeNull();
    let alive = true;
    try {
      process.kill(pid!, 0);
    } catch {
      alive = false;
    }
    expect(alive).toBe(false);
  });

  test("the limits add up to less than the client's 10 seconds", () => {
    const proc = Bun.spawnSync(
      [
        "python3",
        "-c",
        "import importlib.machinery,sys; b=importlib.machinery.SourceFileLoader('b', sys.argv[1]).load_module(); print(b.STOP_TIMEOUT_S + 2 * b.SYSTEMCTL_QUERY_TIMEOUT_S)",
        BROKER,
      ],
      { stdout: "pipe", stderr: "pipe" },
    );
    expect(proc.exitCode).toBe(0);
    const total = Number(new TextDecoder().decode(proc.stdout).trim());
    expect(total).toBeGreaterThan(0);
    expect(total * 1000).toBeLessThan(BROKER_KILL_TIMEOUT_MS - 1000);
  });
});

describe("review fixes, second round: a control group is judged only on a cgroup v2 mount", () => {
  const record = { session: "term_kill_schema3", unit: "deckterm-term-kill-schema3.scope" };
  const sessionArgv = ["kill", "--session", record.session];
  const GROUP = "/custom.slice/somewhere-else.scope";

  test("no cgroup.controllers at the root and a non-empty ControlGroup is 'cannot tell'", () => {
    const ctl = standInSystemctl(1, 3, { activeState: "failed", controlGroup: GROUP });
    const [gone, empty, server] = runCases([
      // v1 or hybrid: the path is not found, which must not read as "gone".
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, null, false) },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", false) },
      { systemctl: ctl.path, argv: SERVER_KILL, cgroup_root: cgroupTree(GROUP, null, false) },
    ]);
    expect(gone!.error).toBeNull();
    expect(gone!.code).toBe(71);
    expect(gone!.record_kept).toBe(true);
    expect(empty!.code).toBe(71);
    expect(empty!.record_kept).toBe(true);
    expect(server!.code).toBe(71);
  });

  test("an empty ControlGroup from systemd is still 'no group' on any host", () => {
    const ctl = standInSystemctl(5, 3, { activeState: "inactive", controlGroup: "" });
    const [res] = runCases([
      { systemctl: ctl.path, argv: SERVER_KILL, cgroup_root: cgroupTree("/x", null, false) },
    ]);
    expect(res!.code).toBe(0);
  });
});

// --- Hardening H1-2 and H1-3: "stopped" needs explicit answers -----------------

describe("hardening H1-2: a missing answer is 'cannot tell', never 'stopped'", () => {
  const record = { session: "term_kill_schema4", unit: "deckterm-term-kill-schema4.scope" };
  const sessionArgv = ["kill", "--session", record.session];
  const GROUP = "/custom.slice/somewhere-else.scope";

  test("a systemctl show answer without a ControlGroup line refuses (71) and keeps the record", () => {
    const ctl = standInSystemctl(5, 3, { activeState: "inactive", omitControlGroup: true });
    const [server, session] = runCases([
      { systemctl: ctl.path, argv: SERVER_KILL },
      { systemctl: ctl.path, argv: sessionArgv, record },
    ]);
    expect(server!.error).toBeNull();
    expect(server!.code).toBe(71);
    expect(session!.code).toBe(71);
    expect(session!.record_kept).toBe(true);
  });

  test("an existing group with an empty process list is stopped only with an explicit 'populated 0'", () => {
    const ctl = standInSystemctl(1, 3, { activeState: "failed", controlGroup: GROUP });
    const [noEvents, noPopulated, emptyEvents, zero, one] = runCases([
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", true, null) },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", true, "frozen 0\n") },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", true, "") },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", true, "populated 0\nfrozen 0\n") },
      { systemctl: ctl.path, argv: sessionArgv, record, cgroup_root: cgroupTree(GROUP, "", true, "populated 1\nfrozen 0\n") },
    ]);
    // No cgroup.events file, no populated line, an empty file: cannot tell.
    for (const r of [noEvents!, noPopulated!, emptyEvents!]) {
      expect(r.error).toBeNull();
      expect(r.code).toBe(71);
      expect(r.record_kept).toBe(true);
    }
    expect(zero!.code).toBe(0);
    expect(zero!.record_kept).toBe(false);
    expect(one!.code).toBe(71);
    expect(one!.record_kept).toBe(true);
  });
});

describe("hardening H1-3: only a missing registry entry is 'nothing to kill'", () => {
  const record = { session: "term_kill_schema5", unit: "deckterm-term-kill-schema5.scope" };
  const argv = ["kill", "--session", record.session];

  test("an entry that cannot be read, damaged JSON, no unit or a unit that is not text refuses (71), and systemctl is not called", () => {
    const ctl = standInSystemctl(0, 3);
    const results = runCases([
      { systemctl: ctl.path, argv, record, record_dir: true },
      { systemctl: ctl.path, argv, record, record_raw: "{not json" },
      { systemctl: ctl.path, argv, record, record_raw: "{}" },
      { systemctl: ctl.path, argv, record, record_raw: '{"unit": 7}' },
      { systemctl: ctl.path, argv, record, record_raw: "[]" },
    ]);
    for (const [i, r] of results.entries()) {
      expect({ i, error: r.error, code: r.code }).toEqual({ i, error: null, code: 71 });
      expect(r.record_kept).toBe(true);
    }
    expect(ctl.calls()).toEqual([]);
  });

});

// --- Hardening H1 round 3 (review G1): uid-idle --------------------------------

/** A stand-in /proc: one folder per pid. `status`: the file's text; null for
 *  a pid folder without a status file (the process vanished between the
 *  listing and the read); "dir" for a status that cannot be read. */
function procTree(pids: Record<string, string | Buffer | null>): string {
  const root = mkdtempSync(join(tmpdir(), "dk-proc-"));
  dirs.push(root);
  const fs = require("node:fs");
  // Not a process: ignored.
  fs.mkdirSync(join(root, "self"));
  writeFileSync(join(root, "uptime"), "1.0 1.0\n");
  for (const [pid, status] of Object.entries(pids)) {
    fs.mkdirSync(join(root, pid));
    if (status === "dir") fs.mkdirSync(join(root, pid, "status"));
    else if (status !== null) writeFileSync(join(root, pid, "status"), status);
  }
  return root;
}

const uidLine = (real: number, eff: number, saved: number, fs: number) =>
  `Name:\tsleep\nState:\tS (sleeping)\nUid:\t${real}\t${eff}\t${saved}\t${fs}\nGid:\t1\t1\t1\t1\n`;

describe("hardening H1 round 3: uid-idle answers 0 only when no process has the uid", () => {
  const ctl = () => standInSystemctl(0, 3);
  const IDLE = ["uid-idle", "--uid", "1003"];

  test("no process of the uid: 0, with the count 0", () => {
    const root = procTree({ "1": uidLine(0, 0, 0, 0), "42": uidLine(1004, 1004, 1004, 1004) });
    const [res] = runCases([{ systemctl: ctl().path, argv: IDLE, proc_root: root }]);
    expect(res!.error).toBeNull();
    expect(res!.code).toBe(0);
    expect(JSON.parse(res!.stdout!)).toEqual({ uid: 1003, processes: 0 });
  });

  test("a process with the uid as its real, effective, saved or filesystem uid: 71 with the count only", () => {
    const shapes = [
      uidLine(1003, 1004, 1004, 1004),
      uidLine(1004, 1003, 1004, 1004),
      uidLine(1004, 1004, 1003, 1004),
      uidLine(1004, 1004, 1004, 1003),
    ];
    const results = runCases(
      shapes.map((status) => ({
        systemctl: ctl().path,
        argv: IDLE,
        proc_root: procTree({ "1": uidLine(0, 0, 0, 0), "77": status }),
      })),
    );
    for (const [i, r] of results.entries()) {
      expect({ i, error: r.error, code: r.code }).toEqual({ i, error: null, code: 71 });
      expect(JSON.parse(r.stdout!)).toEqual({ uid: 1003, processes: 1 });
      expect(r.stderr).toContain("1 process(es) of uid 1003");
      // Never a command line or a process name.
      expect(r.stderr).not.toContain("sleep");
    }
    const [two] = runCases([
      {
        systemctl: ctl().path,
        argv: IDLE,
        proc_root: procTree({ "77": uidLine(1003, 1003, 1003, 1003), "78": uidLine(1003, 1003, 1003, 1003) }),
      },
    ]);
    expect(JSON.parse(two!.stdout!)).toEqual({ uid: 1003, processes: 2 });
  });

  test("a vanished pid is skipped; an unreadable or unparsable status, or no /proc, is a refusal (71)", () => {
    const missing = join(tmpdir(), "dk-proc-missing-never-made");
    const [vanished, unreadable, noUid, badUid, noProc] = runCases([
      { systemctl: ctl().path, argv: IDLE, proc_root: procTree({ "5": null, "6": uidLine(1004, 1004, 1004, 1004) }) },
      { systemctl: ctl().path, argv: IDLE, proc_root: procTree({ "5": "dir" }) },
      { systemctl: ctl().path, argv: IDLE, proc_root: procTree({ "5": "Name:\tx\n" }) },
      { systemctl: ctl().path, argv: IDLE, proc_root: procTree({ "5": "Uid:\t1003\t1003\n" }) },
      { systemctl: ctl().path, argv: IDLE, proc_root: missing },
    ]);
    expect(vanished!.code).toBe(0);
    for (const r of [unreadable!, noUid!, badUid!, noProc!]) {
      expect(r.error).toBeNull();
      expect(r.code).toBe(71);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("cannot tell");
    }
  });

  test("re-check K1: a process name cannot show a false Uid line; two Uid lines are 'cannot tell'", () => {
    // The kernel escapes only "\n" and "\\" in Name:, so a name may hold "\r"
    // or a form feed, which a text reader would take for a line end.
    const forged = (sep: string) =>
      `Name:\tx${sep}Uid:\t9\t9\t9\t9\nState:\tS (sleeping)\nUid:\t1003\t1003\t1003\t1003\nGid:\t1\t1\t1\t1\n`;
    const results = runCases(
      ["\r", "\f", "\v", "\u2028"].map((sep) => ({
        systemctl: ctl().path,
        argv: IDLE,
        proc_root: procTree({ "1": uidLine(0, 0, 0, 0), "77": forged(sep) }),
      })),
    );
    for (const [i, r] of results.entries()) {
      expect({ i, error: r.error, code: r.code }).toEqual({ i, error: null, code: 71 });
      expect(JSON.parse(r.stdout!)).toEqual({ uid: 1003, processes: 1 });
    }
    const [twice] = runCases([
      {
        systemctl: ctl().path,
        argv: IDLE,
        proc_root: procTree({ "77": "Name:\tx\nUid:\t9\t9\t9\t9\nUid:\t1003\t1003\t1003\t1003\n" }),
      },
    ]);
    expect({ error: twice!.error, code: twice!.code, stdout: twice!.stdout }).toEqual({ error: null, code: 71, stdout: "" });
    expect(twice!.stderr).toContain("cannot tell");
  });

  test("re-check K3: a process of another account whose name is not valid UTF-8 does not disturb the answer", () => {
    const odd = Buffer.concat([
      Buffer.from("Name:\t"),
      Buffer.from([0xff, 0xfe, 0xc3]),
      Buffer.from("\nState:\tS (sleeping)\nUid:\t1004\t1004\t1004\t1004\nGid:\t1\t1\t1\t1\n"),
    ]);
    const [quiet, busy] = runCases([
      { systemctl: ctl().path, argv: IDLE, proc_root: procTree({ "1": uidLine(0, 0, 0, 0), "42": odd }) },
      {
        systemctl: ctl().path,
        argv: IDLE,
        proc_root: procTree({ "42": odd, "77": uidLine(1003, 1003, 1003, 1003) }),
      },
    ]);
    expect({ error: quiet!.error, code: quiet!.code }).toEqual({ error: null, code: 0 });
    expect(JSON.parse(quiet!.stdout!)).toEqual({ uid: 1003, processes: 0 });
    expect({ error: busy!.error, code: busy!.code }).toEqual({ error: null, code: 71 });
    expect(JSON.parse(busy!.stdout!)).toEqual({ uid: 1003, processes: 1 });
  });

  test("a bad --uid is refused as kill --tmux-server refuses it", () => {
    const root = procTree({});
    const results = runCases(
      [["--uid", "0"], ["--uid", "-5"], ["--uid", "abc"], []].map((extra) => ({
        systemctl: ctl().path,
        argv: ["uid-idle", ...extra],
        proc_root: root,
      })),
    );
    expect(results[0]!.code).toBe(71);
    expect(results[1]!.code).toBe(71);
    // argparse refuses a non-number or a missing --uid (exit 2), as for kill.
    expect(results[2]!.code).not.toBe(0);
    expect(results[3]!.code).not.toBe(0);
    for (const r of results) expect(r.stdout ?? "").toBe("");
  });
});

describe("hardening H1 round 3 (G2): a missing registry entry is checked against the derived unit", () => {
  const session = "term_kill_schema6";
  const unit = `deckterm-${session}.scope`;
  const argv = ["kill", "--session", session];

  test("the derived unit still runs: it is stopped and proven (0)", () => {
    const ctl = standInSystemctl(0, 3, { activeUntilStop: true });
    const [res] = runCases([{ systemctl: ctl.path, argv }]);
    expect(res!.error).toBeNull();
    expect(res!.code).toBe(0);
    expect(ctl.calls()).toEqual([
      `is-active --quiet ${unit}`,
      `stop ${unit}`,
      `is-active --quiet ${unit}`,
      `show --property=ActiveState --property=ControlGroup ${unit}`,
    ]);
  });

  test("the derived unit still runs and the stop cannot be proven: a refusal (71)", () => {
    const active = standInSystemctl(1, 0);
    const unclear = standInSystemctl(0, 3, { activeState: "deactivating" });
    const [a, b] = runCases([
      { systemctl: active.path, argv },
      { systemctl: unclear.path, argv },
    ]);
    expect(a!.code).toBe(71);
    expect(a!.stderr).toContain(unit);
    expect(active.calls()).toContain(`stop ${unit}`);
    expect(b!.code).toBe(71);
  });
});
