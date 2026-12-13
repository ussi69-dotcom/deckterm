import { afterAll, describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  parsePersonLimitUnits,
  parseSystemctlShowBlocks,
  personLimitsDoctorCheck,
  readPersonLimitFacts,
  type PersonLimitFacts,
} from "./services/person-limits";

/**
 * Per-person limits under per-user isolation (audit M7; design
 * docs/plans/2026-12-12-per-person-limits-design.md). The root helper (the
 * broker) puts every scope it starts for a person into that person's slice,
 * deckterm-u<uid>.slice, and sets the slice's limits from the root-owned
 * configuration's person_limits block, which it checks itself. The broker is
 * loaded from this tree with Python's SourceFileLoader (no root, no sudo,
 * nothing installed); systemctl, systemd-run and the identity lookup are
 * stand-ins that record what they are asked. The Setup doctor's line is pure
 * TypeScript fed with canned systemctl answers.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");
const SHIPPED_CONFIG = resolve(import.meta.dir, "../scripts/broker/broker.json");
const INSTALLER = resolve(import.meta.dir, "../scripts/broker/install-broker.sh");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, sys

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
cases = json.loads(sys.argv[2])
work = sys.argv[3]

BASE_CFG = {
    "namespace": "deckterm-test",
    "service_uid": 1000,
    "systemd_run_path": "/usr/bin/systemd-run",
    "systemctl_path": "/usr/bin/systemctl",
    "log_path": os.path.join(work, "broker.log"),
    "registry_dir": os.path.join(work, "reg"),
    "profiles": {
        "pty": {"kind": "pty", "properties": {"MemoryMax": "2G", "TasksMax": "512"}},
        "git": {"kind": "git", "git_path": "/usr/bin/git",
                "properties": {"MemoryMax": "1G"}, "runtime_max_sec": 30},
        "tmux": {"kind": "tmux", "tmux_path": "/usr/bin/tmux",
                 "properties": {"MemoryMax": "4G"}},
    },
}
cfg = {}


class Pw(object):
    def __init__(self, uid, gid, name):
        self.pw_uid = uid
        self.pw_gid = gid
        self.pw_name = name
        self.pw_dir = "/home/" + name
        self.pw_shell = "/bin/sh"


class Execd(Exception):
    pass


def fake_load_config():
    b._CONFIG = cfg
    return cfg


b.load_config = fake_load_config
b.assert_packaging = lambda: None
b.sanitize_process = lambda: None
b._registry_ready = lambda c: os.path.join(work, "reg")
b.gc_stale_units = lambda c: None
b.resolve_and_check_identity = lambda c, name, uid, gid: (Pw(uid, gid, name), [gid])
b.resolve_granted_path = lambda p, trusted, start: p
b.build_git_env = lambda c, pw, root: {}
b.assemble_argv = lambda *a, **k: ["/bin/true"]
b.refuse_tmux_semicolon_values = lambda *a: None
b.server_start_lock = lambda c, uid: None
b.scope_state = lambda c, unit: False
b.provision_capture_dir = lambda c, session, uid: None
b.write_drop_record = lambda *a, **k: "t" * 32
b.record_controlled_server = lambda c, pw, unit: True
b.undo_controlled_start = lambda c, unit: (True, "")


def run_case(case):
    cfg.clear()
    cfg.update(json.loads(json.dumps(BASE_CFG)))
    cfg.update(case.get("cfg", {}))
    b._CONFIG = cfg
    calls = []

    def fake_limited(argv, timeout):
        calls.append(["systemctl"] + list(argv[1:]))
        if len(argv) > 1 and argv[1] == "--version":
            answer = case.get("version")
            if answer is None:
                return 1, ""
            return 0, answer
        rc = case.get("limits_rc", 0)
        return (None, "") if rc is None else (rc, "")

    def fake_run(cmd):
        calls.append(["systemd-run"] + list(cmd[1:]))
        return 0

    def fake_execv(path, argv):
        calls.append(["systemd-run"] + list(argv[1:]))
        raise Execd()

    b._run_limited = fake_limited
    b.run_scope_command = fake_run
    real_execv = os.execv
    os.execv = fake_execv
    out, err = io.StringIO(), io.StringIO()
    old = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    res = {"code": None, "value": None, "error": None}
    try:
        if case["kind"] == "validate":
            res["value"] = b.person_limits(cfg)
        else:
            res["value"] = b.main(case["argv"])
    except SystemExit as exc:
        res["code"] = exc.code
    except Execd:
        res["value"] = "execd"
    except Exception as exc:
        res["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        sys.stdout, sys.stderr = old
        os.execv = real_execv
    res["stdout"] = out.getvalue()
    res["stderr"] = err.getvalue()
    res["calls"] = calls
    return res


print(json.dumps([run_case(c) for c in cases]))
`;

type Result = {
  code: number | null;
  value: unknown;
  error: string | null;
  stdout: string;
  stderr: string;
  calls: string[][];
};

const work = mkdtempSync(join(tmpdir(), "dk-limits-"));
afterAll(() => rmSync(work, { recursive: true, force: true }));

function runCases(cases: Record<string, unknown>[]): Result[] {
  const proc = Bun.spawnSync(
    ["python3", "-c", DRIVER, BROKER, JSON.stringify(cases), work],
    { stdout: "pipe", stderr: "pipe", env: { PATH: "/usr/bin:/bin", LANG: "C.UTF-8" } },
  );
  if (proc.exitCode !== 0) {
    throw new Error(`driver failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`);
  }
  return JSON.parse(new TextDecoder().decode(proc.stdout)) as Result[];
}

const SHIPPED_LIMITS = JSON.parse(readFileSync(SHIPPED_CONFIG, "utf8")).person_limits;
const DEFAULTS = {
  CPUWeight: 100,
  MemoryHigh: "40%",
  MemoryMax: "50%",
  TasksMax: "10%",
  OOMPolicy: "continue",
};
const SET_DEFAULTS = [
  "systemctl", "set-property", "--runtime", "deckterm-u1003.slice",
  "CPUWeight=100", "MemoryHigh=40%", "MemoryMax=50%", "MemorySwapMax=infinity", "TasksMax=10%",
];
const STOP = ["--property=TimeoutStopSec=3", "--property=SendSIGHUP=yes"];
const SESSION = "deckterm_ltest_abc12345-0000-0000-0000-000000000000";
const request = (verb: string, profile: string, args: string[] = []) => [
  verb, "--session", SESSION, "--username", "alice", "--uid", "1003",
  "--gid", "1003", "--cwd", "/tmp", "--profile", profile,
  ...(args.length ? ["--", ...args] : []),
];
const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
const props = (cmd: string[]) =>
  cmd.slice(0, cmd.indexOf("--")).filter((a) => a.startsWith("--property="));
const before = (cmd: string[]) => cmd.slice(0, cmd.indexOf("--"));

describe("the broker checks the person_limits block itself", () => {
  test("the shipped configuration has the documented defaults, and they pass", () => {
    expect(SHIPPED_LIMITS).toEqual(DEFAULTS);
    const [r] = runCases([{ kind: "validate", cfg: { person_limits: SHIPPED_LIMITS } }]);
    expect(r!.error).toBeNull();
    expect(r!.code).toBeNull();
    expect(r!.value).toEqual({
      slice: [
        ["CPUWeight", "100"],
        ["MemoryHigh", "40%"],
        ["MemoryMax", "50%"],
        ["MemorySwapMax", "infinity"],
        ["TasksMax", "10%"],
      ],
      scope: [["OOMPolicy", "continue"]],
    });
  });

  test("without the block there are no person limits (null), as before this change", () => {
    const [r] = runCases([{ kind: "validate" }]);
    expect(r!.error).toBeNull();
    expect(r!.value).toBeNull();
  });

  test("every accepted form is written back in the broker's own spelling; a missing value is lifted", () => {
    const [sizes, numbers, empty] = runCases([
      {
        kind: "validate",
        cfg: {
          person_limits: {
            CPUWeight: "250",
            MemoryHigh: "6G",
            MemoryMax: "8192M",
            MemorySwapMax: "0",
            TasksMax: 4096,
            OOMPolicy: "stop",
          },
        },
      },
      {
        kind: "validate",
        cfg: { person_limits: { MemoryMax: 17179869184, TasksMax: "100%", MemoryHigh: "infinity" } },
      },
      { kind: "validate", cfg: { person_limits: {} } },
    ]);
    expect(sizes!.value).toEqual({
      slice: [
        ["CPUWeight", "250"],
        ["MemoryHigh", "6G"],
        ["MemoryMax", "8192M"],
        ["MemorySwapMax", "0"],
        ["TasksMax", "4096"],
      ],
      scope: [["OOMPolicy", "stop"]],
    });
    expect(numbers!.value).toEqual({
      slice: [
        ["CPUWeight", "100"],
        ["MemoryHigh", "infinity"],
        ["MemoryMax", "17179869184"],
        ["MemorySwapMax", "infinity"],
        ["TasksMax", "100%"],
      ],
      scope: [],
    });
    expect(empty!.value).toEqual({
      slice: [
        ["CPUWeight", "100"],
        ["MemoryHigh", "infinity"],
        ["MemoryMax", "infinity"],
        ["MemorySwapMax", "infinity"],
        ["TasksMax", "infinity"],
      ],
      scope: [],
    });
  });

  test("a refused value stops the request with one plain sentence that names it", () => {
    const refused: Array<[unknown, string]> = [
      ["50%", "person_limits must be an object"],
      [[1, 2], "person_limits must be an object"],
      [{ CPUQuota: "200%" }, "person_limits: \"CPUQuota\" is not a property the broker sets"],
      [{ Slice: "system.slice" }, "person_limits: \"Slice\" is not a property the broker sets"],
      [{ IOWeight: 100 }, "person_limits: \"IOWeight\" is not a property the broker sets"],
      [{ CPUWeight: 0 }, "person_limits: CPUWeight must be a whole number from 1 to 10000; found 0"],
      [{ CPUWeight: 10001 }, "person_limits: CPUWeight must be"],
      [{ CPUWeight: "1e2" }, "person_limits: CPUWeight must be"],
      [{ CPUWeight: true }, "person_limits: CPUWeight must be"],
      [{ CPUWeight: "100 " }, "person_limits: CPUWeight must be"],
      [{ CPUWeight: 1.5 }, "person_limits: CPUWeight must be"],
      [{ MemoryMax: "50 percent" }, "person_limits: MemoryMax must be infinity, a percentage of the machine's memory from 1% to 100%, or a size of at least 64M such as 8G; found \"50 percent\""],
      [{ MemoryMax: "0%" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "101%" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "63M" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "-1G" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "8g" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "8G\nTasksMax=infinity" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "8G MemoryHigh=1" }, "person_limits: MemoryMax must be"],
      [{ MemoryMax: "Infinity" }, "person_limits: MemoryMax must be"],
      [{ MemoryHigh: "50.5%" }, "person_limits: MemoryHigh must be"],
      [{ MemoryHigh: "60%", MemoryMax: "50%" }, "person_limits: MemoryHigh (60%) is above MemoryMax (50%)"],
      [{ MemoryHigh: "9G", MemoryMax: "8G" }, "person_limits: MemoryHigh (9G) is above MemoryMax (8G)"],
      [{ MemorySwapMax: "10%" }, "person_limits: MemorySwapMax must be infinity or a size such as 2G (0 for no swap)"],
      [{ TasksMax: 15 }, "person_limits: TasksMax must be infinity, a percentage of the system's process limit from 1% to 100%, or a whole number from 16 to 4194304"],
      [{ TasksMax: "4194305" }, "person_limits: TasksMax must be"],
      [{ TasksMax: "0%" }, "person_limits: TasksMax must be"],
      [{ OOMPolicy: "kill" }, "person_limits: OOMPolicy must be continue or stop"],
      [{ OOMPolicy: "Continue" }, "person_limits: OOMPolicy must be continue or stop"],
    ];
    const results = runCases(
      refused.map(([block]) => ({ kind: "validate", cfg: { person_limits: block } })),
    );
    results.forEach((r, i) => {
      const [block, sentence] = refused[i]!;
      expect({ block, error: r.error, code: r.code }).toEqual({ block, error: null, code: 71 });
      expect({ block, stderr: r.stderr }).toEqual({
        block,
        stderr: expect.stringContaining(sentence) as unknown as string,
      });
      expect(r.stderr.split("\n").filter(Boolean)).toHaveLength(1);
      expect(r.calls).toEqual([]);
    });
  });

  test("with person limits set, a profile may not move its units out of the slice or set its own OOM policy", () => {
    const tmuxWith = (properties: Record<string, string>) => ({
      tmux: { kind: "tmux", tmux_path: "/usr/bin/tmux", properties },
    });
    const [slice, oom, allowedWithout] = runCases([
      { kind: "validate", cfg: { person_limits: DEFAULTS, profiles: tmuxWith({ Slice: "system.slice" }) } },
      { kind: "validate", cfg: { person_limits: DEFAULTS, profiles: tmuxWith({ OOMPolicy: "stop" }) } },
      { kind: "validate", cfg: { profiles: tmuxWith({ Slice: "system.slice" }) } },
    ]);
    expect(slice!.code).toBe(71);
    expect(slice!.stderr).toContain("person_limits: profile \"tmux\" sets Slice in its properties");
    expect(oom!.code).toBe(71);
    expect(oom!.stderr).toContain("person_limits: profile \"tmux\" sets OOMPolicy in its properties");
    expect(allowedWithout!.code).toBeNull();
    expect(allowedWithout!.value).toBeNull();
  });
});

describe("every scope of a person starts in the person's slice, after its limits are set", () => {
  test("a raw terminal, a git command and the controlled start of the tmux server", () => {
    const [pty, git, tmux] = runCases([
      { kind: "spawn", cfg: { person_limits: DEFAULTS }, argv: request("spawn", "pty") },
      { kind: "spawn", cfg: { person_limits: DEFAULTS }, argv: request("exec", "git", ["status"]) },
      { kind: "spawn", cfg: { person_limits: DEFAULTS }, argv: request("exec", "tmux", NEW_SESSION) },
    ]);
    for (const r of [pty!, git!, tmux!]) {
      expect(r.error).toBeNull();
      expect(r.code).toBeNull();
      // First the slice's limits, then the one scope, in that order.
      expect(r.calls).toHaveLength(2);
      expect(r.calls[0]).toEqual(SET_DEFAULTS);
      const cmd = r.calls[1]!;
      expect(cmd[0]).toBe("systemd-run");
      expect(before(cmd)).toContain("--slice=deckterm-u1003.slice");
      expect(before(cmd).filter((a) => a.startsWith("--slice"))).toHaveLength(1);
    }
    expect(pty!.value).toBe("execd");
    expect(before(pty!.calls[1]!)).toContain(`--unit=deckterm-${SESSION}.scope`);
    expect(props(pty!.calls[1]!)).toEqual([
      "--property=MemoryMax=2G",
      "--property=TasksMax=512",
      "--property=OOMPolicy=continue",
      ...STOP,
    ]);
    expect(props(git!.calls[1]!)).toEqual([
      "--property=MemoryMax=1G",
      "--property=RuntimeMaxSec=30",
      "--property=OOMPolicy=continue",
      ...STOP,
    ]);
    expect(tmux!.value).toBe(0);
    expect(before(tmux!.calls[1]!)).toContain("--unit=deckterm-tmuxsrv-1003.scope");
    expect(props(tmux!.calls[1]!)).toEqual([
      "--property=MemoryMax=4G",
      "--property=OOMPolicy=continue",
      ...STOP,
    ]);
  });

  test("without OOMPolicy in the block no OOM policy is passed; the slice still is", () => {
    const { OOMPolicy: _drop, ...noPolicy } = DEFAULTS;
    const [r] = runCases([
      { kind: "spawn", cfg: { person_limits: noPolicy }, argv: request("spawn", "pty") },
    ]);
    expect(r!.calls[0]).toEqual(SET_DEFAULTS);
    expect(before(r!.calls[1]!)).toContain("--slice=deckterm-u1003.slice");
    expect(props(r!.calls[1]!)).toEqual(["--property=MemoryMax=2G", "--property=TasksMax=512", ...STOP]);
  });

  test("limits that cannot be set refuse the request and start nothing", () => {
    const [failed, slow] = runCases([
      { kind: "spawn", cfg: { person_limits: DEFAULTS }, limits_rc: 1, argv: request("spawn", "pty") },
      { kind: "spawn", cfg: { person_limits: DEFAULTS }, limits_rc: null, argv: request("exec", "tmux", NEW_SESSION) },
    ]);
    expect(failed!.code).toBe(71);
    expect(failed!.stderr).toContain(
      "person_limits_not_applied: systemctl set-property deckterm-u1003.slice exited 1; nothing was started",
    );
    expect(failed!.calls).toEqual([SET_DEFAULTS]);
    expect(slow!.code).toBe(71);
    expect(slow!.stderr).toContain(
      "person_limits_not_applied: systemctl set-property deckterm-u1003.slice did not finish within 3 s; nothing was started",
    );
    expect(slow!.calls).toEqual([SET_DEFAULTS]);
  });

  test("a refused block refuses every request before anything runs", () => {
    const [r] = runCases([
      { kind: "spawn", cfg: { person_limits: { MemoryMax: "lots" } }, argv: request("spawn", "pty") },
    ]);
    expect(r!.code).toBe(71);
    expect(r!.stderr).toContain("person_limits: MemoryMax must be");
    expect(r!.calls).toEqual([]);
  });

  test("without the block a request starts exactly as before: no slice, no set-property, no OOM policy", () => {
    const [pty, tmux] = runCases([
      { kind: "spawn", argv: request("spawn", "pty") },
      { kind: "spawn", argv: request("exec", "tmux", NEW_SESSION) },
    ]);
    for (const r of [pty!, tmux!]) {
      expect(r.calls).toHaveLength(1);
      expect(r.calls[0]![0]).toBe("systemd-run");
      expect(r.calls[0]!.some((a) => a.startsWith("--slice"))).toBe(false);
      expect(r.calls[0]!.some((a) => a.includes("OOMPolicy"))).toBe(false);
    }
    expect(props(pty!.calls[0]!)).toEqual(["--property=MemoryMax=2G", "--property=TasksMax=512", ...STOP]);
  });

  test("the request cannot name a slice or a limit: such options are refused before anything runs", () => {
    const withOption = (extra: string[]) => {
      const argv = request("spawn", "pty");
      argv.splice(1, 0, ...extra);
      return { kind: "spawn", cfg: { person_limits: DEFAULTS }, argv };
    };
    const results = runCases([
      withOption(["--slice", "system.slice"]),
      withOption(["--property", "MemoryMax=infinity"]),
      withOption(["--person-limits", "{}"]),
    ]);
    for (const r of results) {
      expect(r.code).toBe(2);
      expect(r.calls).toEqual([]);
    }
  });
});

describe("check refuses a bad block, and an OOM policy on a systemd that cannot apply it", () => {
  const checkCfg = (block: unknown) => ({
    systemd_run_path: "/bin/sh",
    systemctl_path: "/bin/sh",
    person_limits: block,
  });

  test("a refused value: check and check --json fail with the sentence and print nothing on stdout", () => {
    const [plain, json] = runCases([
      { kind: "check", cfg: checkCfg({ TasksMax: "lots" }), argv: ["check"] },
      { kind: "check", cfg: checkCfg({ TasksMax: "lots" }), argv: ["check", "--json"] },
    ]);
    for (const r of [plain!, json!]) {
      expect(r.code).toBe(1);
      expect(r.stdout).toBe("");
      expect(r.stderr).toContain("person_limits: TasksMax must be");
    }
  });

  test("OOMPolicy needs systemd 253 or newer: 252 and an unreadable answer are refused, 253 and 255 pass", () => {
    const [old, unreadable, v253, v255, noPolicy] = runCases([
      { kind: "check", cfg: checkCfg(DEFAULTS), version: "systemd 252 (252.30-1~deb12u2)\n+PAM\n", argv: ["check"] },
      { kind: "check", cfg: checkCfg(DEFAULTS), argv: ["check"] },
      { kind: "check", cfg: checkCfg(DEFAULTS), version: "systemd 253 (253.5)\n", argv: ["check"] },
      { kind: "check", cfg: checkCfg(DEFAULTS), version: "systemd 255 (255.4-1ubuntu8.18)\n+PAM +AUDIT\n", argv: ["check", "--json"] },
      { kind: "check", cfg: checkCfg({ MemoryMax: "50%" }), argv: ["check"] },
    ]);
    expect(old!.code).toBe(1);
    expect(old!.stderr).toContain(
      "person_limits: OOMPolicy needs systemd 253 or newer, and this host has systemd 252; remove OOMPolicy from person_limits in /etc/deckterm/broker.json",
    );
    expect(unreadable!.code).toBe(1);
    expect(unreadable!.stderr).toContain("person_limits: OOMPolicy needs systemd 253 or newer, and the version could not be read");
    expect(v253!.code).toBeNull();
    expect(v253!.stdout).toBe("ok\n");
    expect(v255!.code).toBeNull();
    // check --json keeps exactly its handshake keys: the limits are not part of the protocol.
    expect(Object.keys(JSON.parse(v255!.stdout)).sort()).toEqual([
      "compatible_from", "files", "namespace", "ok", "protocol",
    ]);
    // Without an OOM policy the version is not asked.
    expect(noPolicy!.code).toBeNull();
    expect(noPolicy!.calls).toEqual([]);
  });
});

describe("the installer keeps an administrator's limits", () => {
  // The Python step of install-broker.sh that writes /etc/deckterm/broker.json,
  // run on temporary files (no root).
  const script = readFileSync(INSTALLER, "utf8");
  const merge = /<<'PY'\n([\s\S]*?)\nPY\n/.exec(script)?.[1] ?? "";

  // `systemdVersion`: the fifth argument the shell hands over (the number
  // from the first line of `systemctl --version`, or "" when it could not be
  // read); left out, the step is called with four arguments as before.
  const installWith = (installed: unknown | undefined, systemdVersion?: string) => {
    const dir = mkdtempSync(join(work, "inst-"));
    const dst = join(dir, "broker.json");
    if (installed !== undefined) writeFileSync(dst, JSON.stringify(installed));
    const args = [SHIPPED_CONFIG, dst, "1234", "deckterm-x"];
    if (systemdVersion !== undefined) args.push(systemdVersion);
    const proc = Bun.spawnSync(
      ["python3", "-I", "-", ...args],
      { stdin: new TextEncoder().encode(merge), stdout: "pipe", stderr: "pipe" },
    );
    expect(new TextDecoder().decode(proc.stderr)).toBe("");
    expect(proc.exitCode).toBe(0);
    expect(existsSync(dst)).toBe(true);
    return { written: JSON.parse(readFileSync(dst, "utf8")), stdout: new TextDecoder().decode(proc.stdout), dst };
  };
  const install = (installed: unknown | undefined) => installWith(installed).written;

  test("a first install and an install over a file without the block write the release's defaults", () => {
    expect(merge).not.toBe("");
    for (const installed of [undefined, { namespace: "old", service_uid: 9 }]) {
      const written = install(installed);
      expect(written.person_limits).toEqual(DEFAULTS);
      expect(written.service_uid).toBe(1234);
      expect(written.namespace).toBe("deckterm-x");
    }
  });

  test("an installed block is kept as the administrator wrote it, the rest comes from the release", () => {
    const mine = { CPUWeight: 200, MemoryMax: "12G", TasksMax: 2000 };
    const written = install({ namespace: "old", person_limits: mine, profiles: { stale: {} } });
    expect(written.person_limits).toEqual(mine);
    expect(Object.keys(written.profiles).sort()).toEqual(["fs", "git", "pty", "search", "tmux"]);
  });

  test("systemd 252 on a first install: the defaults are written without OOMPolicy, and the step says why", () => {
    expect(DEFAULTS).toHaveProperty("OOMPolicy");
    const { OOMPolicy: _left, ...withoutPolicy } = DEFAULTS as Record<string, unknown>;
    for (const installed of [undefined, { namespace: "old", service_uid: 9 }]) {
      const { written, stdout, dst } = installWith(installed, "252");
      expect(written.person_limits).toEqual(withoutPolicy);
      expect(written.service_uid).toBe(1234);
      expect(written.namespace).toBe("deckterm-x");
      expect(stdout).toBe(
        `OOMPolicy was left out of person_limits in ${dst} because this host's systemd (252) is older than 253, which it needs.\n`,
      );
    }
  });

  test("systemd 253, 255, or a version that could not be read: every default is written, nothing is said", () => {
    for (const version of ["253", "255", "", undefined]) {
      const { written, stdout } = installWith(undefined, version);
      expect(written.person_limits).toEqual(DEFAULTS);
      expect(stdout).toBe("");
    }
  });

  test("an installed block with OOMPolicy is kept as written on systemd 252 (the broker's check refuses it by name)", () => {
    const mine = { MemoryMax: "12G", OOMPolicy: "continue" };
    const { written, stdout } = installWith({ namespace: "old", person_limits: mine }, "252");
    expect(written.person_limits).toEqual(mine);
    expect(stdout).toBe("");
  });
});

// ---------------------------------------------------------------------------
// The Setup doctor's line: what systemd has in force.
// ---------------------------------------------------------------------------

const LIST = [
  "deckterm-u1003.slice     loaded active active Slice /deckterm/u1003",
  "deckterm-u1004.slice     loaded active active Slice /deckterm/u1004",
  "deckterm-tmuxsrv-1003.scope loaded active running /usr/local/lib/deckterm/deckterm-broker __drop --token x",
  "deckterm-tmuxsrv-1004.scope loaded active running x",
  "deckterm-u12x.slice loaded active active odd",
  "user-1000.slice loaded active active User Slice",
  "",
].join("\n");

const GIB = 1024 ** 3;
const sliceBlock = (uid: number, over: Record<string, string> = {}) =>
  Object.entries({
    Id: `deckterm-u${uid}.slice`,
    Slice: "deckterm.slice",
    CPUWeight: "100",
    MemoryHigh: String(Math.round(6.4 * GIB)),
    MemoryMax: String(8 * GIB),
    MemorySwapMax: "infinity",
    TasksMax: "6371",
    ...over,
  })
    .map(([k, v]) => `${k}=${v}`)
    .join("\n");
const serverBlock = (uid: number, slice: string) =>
  `Id=deckterm-tmuxsrv-${uid}.scope\nSlice=${slice}\nCPUWeight=[not set]\nMemoryHigh=infinity\nMemoryMax=4294967296\nMemorySwapMax=infinity\nTasksMax=1024`;

describe("parsing systemctl's answers", () => {
  test("list-units: only well-formed person slices and tmux server scopes count", () => {
    expect(parsePersonLimitUnits(LIST)).toEqual([
      "deckterm-u1003.slice",
      "deckterm-u1004.slice",
      "deckterm-tmuxsrv-1003.scope",
      "deckterm-tmuxsrv-1004.scope",
    ]);
    expect(parsePersonLimitUnits("")).toEqual([]);
  });

  test("show: one block per unit, separated by an empty line", () => {
    const text = `${sliceBlock(1003)}\n\n${serverBlock(1003, "deckterm-u1003.slice")}\n`;
    const blocks = parseSystemctlShowBlocks(text);
    expect(blocks).toHaveLength(2);
    expect(blocks[0]!.Id).toBe("deckterm-u1003.slice");
    expect(blocks[0]!.TasksMax).toBe("6371");
    expect(blocks[1]!.Slice).toBe("deckterm-u1003.slice");
  });

  test("reading the facts asks list-units, then show for exactly the units found", async () => {
    const asked: string[][] = [];
    const run = async (args: string[]) => {
      asked.push(args);
      if (args[0] === "list-units") return { code: 0, stdout: LIST };
      return {
        code: 0,
        stdout: [sliceBlock(1003), sliceBlock(1004), serverBlock(1003, "deckterm-u1003.slice"), serverBlock(1004, "system.slice")].join("\n\n") + "\n",
      };
    };
    const facts = await readPersonLimitFacts(run);
    expect(asked[0]).toEqual([
      "list-units", "--plain", "--no-legend", "--no-pager", "--type=slice,scope",
      "deckterm-u*.slice", "deckterm-tmuxsrv-*.scope",
    ]);
    expect(asked[1]).toEqual([
      "show", "--no-pager",
      "--property=Id", "--property=Slice", "--property=CPUWeight", "--property=MemoryHigh",
      "--property=MemoryMax", "--property=MemorySwapMax", "--property=TasksMax",
      "deckterm-u1003.slice", "deckterm-u1004.slice", "deckterm-tmuxsrv-1003.scope", "deckterm-tmuxsrv-1004.scope",
    ]);
    expect(facts).toEqual({
      ok: true,
      slices: [
        { uid: 1003, cpuWeight: "100", memoryHigh: String(Math.round(6.4 * GIB)), memoryMax: String(8 * GIB), memorySwapMax: "infinity", tasksMax: "6371" },
        { uid: 1004, cpuWeight: "100", memoryHigh: String(Math.round(6.4 * GIB)), memoryMax: String(8 * GIB), memorySwapMax: "infinity", tasksMax: "6371" },
      ],
      servers: [
        { uid: 1003, slice: "deckterm-u1003.slice" },
        { uid: 1004, slice: "system.slice" },
      ],
    });
  });

  test("no unit found: show is not asked; a failing systemctl is 'cannot read'", async () => {
    let shows = 0;
    const none = await readPersonLimitFacts(async (args) => {
      if (args[0] === "show") shows++;
      return { code: 0, stdout: "" };
    });
    expect(none).toEqual({ ok: true, slices: [], servers: [] });
    expect(shows).toBe(0);
    expect(await readPersonLimitFacts(async () => ({ code: 1, stdout: "" }))).toEqual({ ok: false });
    expect(
      await readPersonLimitFacts(async (args) =>
        args[0] === "list-units" ? { code: 0, stdout: LIST } : { code: 1, stdout: "" },
      ),
    ).toEqual({ ok: false });
  });
});

describe("the Setup doctor's per-person limits line", () => {
  const slice = (uid: number, over: Partial<Record<string, string>> = {}) => ({
    uid,
    cpuWeight: "100",
    memoryHigh: String(Math.round(6.4 * GIB)),
    memoryMax: String(8 * GIB),
    memorySwapMax: "infinity",
    tasksMax: "6371",
    ...over,
  });
  const facts = (f: Partial<Extract<PersonLimitFacts, { ok: true }>>): PersonLimitFacts => ({
    ok: true,
    slices: [],
    servers: [],
    ...f,
  });

  test("off without isolation", () => {
    expect(personLimitsDoctorCheck(false, facts({}))).toBeNull();
  });

  test("the same limits for everyone: one ok line with the values systemd worked out", () => {
    const line = personLimitsDoctorCheck(
      true,
      facts({
        slices: [slice(1003), slice(1004)],
        servers: [{ uid: 1003, slice: "deckterm-u1003.slice" }, { uid: 1004, slice: "deckterm-u1004.slice" }],
      }),
    )!;
    expect(line.id).toBe("person-limits");
    expect(line.status).toBe("ok");
    expect(line.message).toBe(
      "per-person limits in force for 2 people: CPU weight 100, slowed above 6.4 GiB of memory, ended above 8.0 GiB, at most 6371 processes",
    );
    expect(line.raw).toBe(`OK: ${line.message}`);
  });

  test("different limits are listed per uid", () => {
    const line = personLimitsDoctorCheck(
      true,
      facts({ slices: [slice(1003), slice(1004, { cpuWeight: "[not set]", memoryHigh: "infinity", memorySwapMax: String(2 * GIB), tasksMax: "infinity" })] }),
    )!;
    expect(line.status).toBe("ok");
    expect(line.message).toBe(
      "per-person limits in force: uid 1003: CPU weight 100, slowed above 6.4 GiB of memory, ended above 8.0 GiB, at most 6371 processes; uid 1004: CPU weight 100, ended above 8.0 GiB, swap at most 2.0 GiB, no process ceiling",
    );
  });

  test("nobody running: ok, and says when the limits can be read back", () => {
    const line = personLimitsDoctorCheck(true, facts({}))!;
    expect(line.status).toBe("ok");
    expect(line.message).toBe(
      "no person has a running session under isolation; the per-person limits are read back here once someone starts one",
    );
  });

  test("a tmux server outside its person slice is a warning that says when it gets the limits", () => {
    const line = personLimitsDoctorCheck(
      true,
      facts({
        slices: [slice(1003)],
        servers: [{ uid: 1003, slice: "deckterm-u1003.slice" }, { uid: 1004, slice: "system.slice" }],
      }),
    )!;
    expect(line.status).toBe("warning");
    expect(line.message).toBe(
      "1 person's tmux server runs outside their person slice, without per-person limits (it was started by an older root helper, or /etc/deckterm/broker.json has no person_limits); it gets the limits when it next starts. per-person limits in force for 1 person: CPU weight 100, slowed above 6.4 GiB of memory, ended above 8.0 GiB, at most 6371 processes",
    );
    const none = personLimitsDoctorCheck(
      true,
      facts({ servers: [{ uid: 1003, slice: "system.slice" }, { uid: 1004, slice: null }] }),
    )!;
    expect(none.status).toBe("warning");
    expect(none.message).toBe(
      "2 people's tmux servers run outside their person slice, without per-person limits (they were started by an older root helper, or /etc/deckterm/broker.json has no person_limits); they get the limits when they next start",
    );
  });

  test("a person slice with neither a memory nor a process ceiling is a warning", () => {
    const line = personLimitsDoctorCheck(
      true,
      facts({ slices: [slice(1003, { memoryHigh: "infinity", memoryMax: "infinity", tasksMax: "infinity" })] }),
    )!;
    expect(line.status).toBe("warning");
    expect(line.message).toBe(
      "1 person slice has neither a memory nor a process ceiling (set MemoryMax and TasksMax in person_limits of /etc/deckterm/broker.json). per-person limits in force for 1 person: CPU weight 100, no memory ceiling, no process ceiling",
    );
  });

  test("systemd could not be asked: a warning, never ok", () => {
    const line = personLimitsDoctorCheck(true, { ok: false })!;
    expect(line.status).toBe("warning");
    expect(line.message).toBe(
      "per-person limits could not be read from systemd (systemctl list-units or show failed)",
    );
  });
});
