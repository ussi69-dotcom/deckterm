import { describe, expect, test } from "bun:test";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import {
  BROKER_PROTOCOL_SERVER_PROOF,
  brokerSpeaksServerProof,
  brokerVerifyServer,
  buildVerifyServerArgv,
  parseVerifyServerOutput,
} from "./services/broker-client";

/**
 * Broker protocol 3 (isolation plan slice I4; design
 * docs/plans/2026-12-12-isolation-survives-restart-design.md section 5.3):
 * \`verify-server\`, the exact \`display-message\` formats and the fixed options
 * of a per-user tmux server the broker starts. The broker is loaded from this
 * tree with Python's SourceFileLoader (no root, no sudo, nothing installed);
 * the root-only steps (config read, packaging, systemd, /proc of other users)
 * are replaced by stand-ins per case. The client half is pure TypeScript.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, subprocess, sys, tempfile

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
cases = json.loads(sys.argv[2])
work = tempfile.mkdtemp(prefix="dk-brokerp3-")
cfg = {
    "namespace": "deckterm-test",
    "service_uid": 999,
    "min_uid": 1000,
    "systemd_run_path": "/usr/bin/systemd-run",
    "systemctl_path": "/usr/bin/systemctl",
    "log_path": os.path.join(work, "broker.log"),
    "profiles": {"tmux": {"kind": "tmux", "tmux_path": "/usr/bin/tmux"}},
}


def fake_load_config():
    b._CONFIG = cfg
    return cfg


b.load_config = fake_load_config
b.assert_packaging = lambda: None
real_read_proc = getattr(b, "_read_proc_status_cgroup", None)
b.sanitize_process = lambda: None


class Pw:
    def __init__(self, uid, gid, name):
        self.pw_uid = uid
        self.pw_gid = gid
        self.pw_name = name
        self.pw_dir = "/home/" + name
        self.pw_shell = "/bin/sh"


class Stop(Exception):
    pass


def capture(fn):
    out = io.StringIO()
    err = io.StringIO()
    old_out, old_err = sys.stdout, sys.stderr
    sys.stdout, sys.stderr = out, err
    res = {"code": None, "error": None}
    try:
        res["value"] = fn()
    except SystemExit as exc:
        res["code"] = exc.code
    except Stop as exc:
        res["stopped"] = exc.args[0]
    except Exception as exc:
        res["error"] = "%s: %s" % (type(exc).__name__, exc)
    finally:
        sys.stdout, sys.stderr = old_out, old_err
    res["stdout"] = out.getvalue()
    res["stderr"] = err.getvalue()
    return res


def run_case(case):
    kind = case["kind"]
    if kind == "main":
        state = case.get("scope", True)
        proc = case.get("proc")
        b.scope_state = lambda c, unit: state
        b._read_proc_status_cgroup = (
            lambda pid: None if proc is None else (proc[0], proc[1]))
        res = capture(lambda: b.main(case["argv"]))
        if res["code"] is None and res["error"] is None:
            res["code"] = res.get("value")
        return res
    if kind == "facts_real":
        b.scope_state = lambda c, unit: True
        pid = case["pid"]
        if pid == "self":
            pid = os.getpid()
        elif pid == "gone":
            child = subprocess.Popen(["true"])
            child.wait()
            pid = child.pid
        uid = os.getuid() if case["uid"] == "self" else case["uid"]
        res = capture(lambda: b.verify_server_facts(cfg, uid, pid,
                                                    read_proc=real_read_proc))
        res["uid"] = uid
        return res
    if kind == "tmux":
        return capture(lambda: b.build_tmux_subcmd_argv(
            case["sub"], case["operands"], Pw(1003, 1003, "alice"), "/tmp", 80, 24))
    if kind == "spawn":
        seen = {}
        up = case["server_up"]
        b.gc_stale_units = lambda c: None
        b.resolve_and_check_identity = lambda c, name, uid, gid: (Pw(uid, gid, name), [gid])
        b.scope_active = lambda c, unit: up
        b.assert_socket_dirs_safe = lambda pw: None
        b.assert_socket_type_safe = lambda path: None
        b.provision_capture_dir = lambda c, session, uid: None

        def fake_record(c, session, unit, pw, gid, groups, cwd, argv, env, nofile,
                        extra=None):
            seen["unit"] = unit
            seen["argv"] = argv
            return "0" * 32

        b.write_drop_record = fake_record

        def fake_execv(path, argv):
            raise Stop(argv)

        real_execv = os.execv
        os.execv = fake_execv
        try:
            res = capture(lambda: b.main(case["argv"]))
        finally:
            os.execv = real_execv
        res.update(seen)
        return res
    raise ValueError(kind)


print(json.dumps([run_case(c) for c in cases]))
`;

type Result = {
  code: number | null;
  error: string | null;
  stdout: string;
  stderr: string;
  value?: unknown;
  uid?: number;
  unit?: string;
  argv?: string[];
};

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

const OWN_SCOPE_CGROUP = "0::/system.slice/deckterm-tmuxsrv-1003.scope\n";
const STATUS_1003 = "Name:\ttmux: server\nUid:\t1003\t1003\t1003\t1003\nGid:\t1003\t1003\t1003\t1003\n";

function verify(
  uid: string,
  pid: string | null,
  extra: Record<string, unknown> = {},
): Record<string, unknown> {
  const argv = ["verify-server", "--uid", uid];
  if (pid !== null) argv.push("--pid", pid);
  return {
    kind: "main",
    argv,
    proc: [STATUS_1003, OWN_SCOPE_CGROUP],
    ...extra,
  };
}

describe("verify-server", () => {
  test("answers the scope and process facts as one JSON line for plain positive numbers", () => {
    const [own, noPid] = runCases([verify("1003", "4242"), verify("1003", null)]);
    expect(own!.code).toBe(0);
    expect(own!.error).toBeNull();
    expect(own!.stdout.endsWith("\n")).toBe(true);
    expect(own!.stdout.trim().split("\n")).toHaveLength(1);
    expect(JSON.parse(own!.stdout)).toEqual({
      uid: 1003,
      pid: 4242,
      scope_active: true,
      process_uid_matches: true,
      process_in_scope: true,
    });
    // Without a pid only the scope is asked about; nothing about a process
    // is claimed.
    expect(noPid!.code).toBe(0);
    expect(JSON.parse(noPid!.stdout)).toEqual({
      uid: 1003,
      pid: null,
      scope_active: true,
      process_uid_matches: false,
      process_in_scope: false,
    });
  });

  test("accepts only positive decimal integers for the uid and the pid", () => {
    const badUids = ["0", "-1", "+1003", " 1003", "1003 ", "01003", "1003.0", "1e3", "0x3eb", "abc", "", "1003\n", "١٠٠٣", "2147483648", "99999999999", "999"];
    const badPids = ["0", "-4242", "+4242", " 4242", "4242 ", "04242", "4242.0", "4e3", "x", "", "4242\n", "4194305"];
    const results = runCases([
      ...badUids.map((uid) => verify(uid, "4242")),
      ...badPids.map((pid) => verify("1003", pid)),
      verify("1003", "1"),
      verify("2147483647", "4194304"),
    ]);
    const refused = results.slice(0, badUids.length + badPids.length);
    for (const [i, r] of refused.entries()) {
      const label = i < badUids.length ? `uid ${JSON.stringify(badUids[i])}` : `pid ${JSON.stringify(badPids[i - badUids.length])}`;
      expect({ label, code: r.code, stdout: r.stdout }).toEqual({ label, code: 71, stdout: "" });
      expect(r.stderr).toContain("verify-server:");
    }
    const [smallest, largest] = results.slice(refused.length);
    expect(smallest!.code).toBe(0);
    expect(JSON.parse(smallest!.stdout).pid).toBe(1);
    expect(largest!.code).toBe(0);
    expect(JSON.parse(largest!.stdout)).toMatchObject({ uid: 2147483647, pid: 4194304 });
  });

  test("the scope must be a WHOLE component of the process's cgroup path", () => {
    const cgroups: [string, boolean][] = [
      ["0::/system.slice/deckterm-tmuxsrv-1003.scope\n", true],
      ["0::/system.slice/deckterm-tmuxsrv-1003.scope/tmux\n", true],
      ["12:pids:/\n0::/system.slice/deckterm-tmuxsrv-1003.scope\n", true],
      ["0::/system.slice/deckterm-tmuxsrv-1003.scope-x\n", false],
      ["0::/system.slice/xdeckterm-tmuxsrv-1003.scope\n", false],
      ["0::/system.slice/deckterm-tmuxsrv-10030.scope\n", false],
      ["0::/system.slice/deckterm-tmuxsrv-1004.scope\n", false],
      ["0::/user.slice/user-1003.slice/session-4.scope\n", false],
      ["0::/system.slice/deckterm-tmuxsrv-1003\n", false],
      ["", false],
    ];
    const results = runCases(
      cgroups.map(([cgroup]) => verify("1003", "4242", { proc: [STATUS_1003, cgroup] })),
    );
    for (const [i, r] of results.entries()) {
      expect(r.code).toBe(0);
      const body = JSON.parse(r.stdout);
      expect({ cgroup: cgroups[i]![0], in: body.process_in_scope }).toEqual({
        cgroup: cgroups[i]![0],
        in: cgroups[i]![1],
      });
      expect(body.process_uid_matches).toBe(true);
    }
  });

  test("a status text with another real uid fails the uid fact", () => {
    const statuses: [string, boolean][] = [
      [STATUS_1003, true],
      // Real uid differs, effective uid is the asked one: still false.
      ["Uid:\t1004\t1003\t1003\t1003\n", false],
      ["Uid:\t0\t0\t0\t0\n", false],
      ["Uid:\t10030\t10030\t10030\t10030\n", false],
      ["Name:\ttmux\n", false],
      ["Uid:\t\n", false],
    ];
    const results = runCases(
      statuses.map(([status]) => verify("1003", "4242", { proc: [status, OWN_SCOPE_CGROUP] })),
    );
    for (const [i, r] of results.entries()) {
      expect(r.code).toBe(0);
      const body = JSON.parse(r.stdout);
      expect({ status: statuses[i]![0], uid: body.process_uid_matches }).toEqual({
        status: statuses[i]![0],
        uid: statuses[i]![1],
      });
      expect(body.process_in_scope).toBe(true);
    }
  });

  test("a vanished or unreadable process answers false, never an error text", () => {
    const [stub, gone, self] = runCases([
      verify("1003", "4242", { proc: null }),
      { kind: "facts_real", uid: 1003, pid: "gone" },
      { kind: "facts_real", uid: "self", pid: "self" },
    ]);
    expect(stub!.code).toBe(0);
    expect(stub!.stderr).toBe("");
    expect(JSON.parse(stub!.stdout)).toEqual({
      uid: 1003,
      pid: 4242,
      scope_active: true,
      process_uid_matches: false,
      process_in_scope: false,
    });
    // The real /proc reader on a pid whose process has exited and been reaped.
    expect(gone!.error).toBeNull();
    expect(gone!.code).toBeNull();
    expect(gone!.stderr).toBe("");
    expect(gone!.value).toMatchObject({ process_uid_matches: false, process_in_scope: false });
    // The real reader on a live process: its own uid matches, and it is not
    // inside a DeckTerm server scope.
    expect(self!.error).toBeNull();
    expect(self!.value).toMatchObject({
      uid: self!.uid,
      process_uid_matches: true,
      process_in_scope: false,
    });
  });

  test("an inactive scope is reported false; a systemd that cannot tell is a refusal, not false", () => {
    const [inactive, unknown] = runCases([
      verify("1003", "4242", { scope: false }),
      verify("1003", "4242", { scope: null }),
    ]);
    expect(inactive!.code).toBe(0);
    expect(JSON.parse(inactive!.stdout).scope_active).toBe(false);
    expect(unknown!.code).toBe(71);
    expect(unknown!.stdout).toBe("");
    expect(unknown!.stderr).toContain("scope_state_unknown");
  });
});

// Static: the source of the read-only path.
const SOURCE = readFileSync(BROKER, "utf8");

function functionBody(name: string): string {
  const start = SOURCE.indexOf(`\ndef ${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = SOURCE.indexOf("\ndef ", start + 1);
  return SOURCE.slice(start, end === -1 ? undefined : end);
}

test("verify-server reuses do_drop's whole-component cgroup rule and sends no signal", () => {
  const drop = functionBody("do_drop");
  const facts = functionBody("verify_server_facts");
  expect(drop).toContain("cgroup_path_components(cgroup)");
  expect(facts).toContain("cgroup_path_components(cgroup)");
  // One parser of cgroup text in the whole broker.
  expect(SOURCE.match(/split\(":", 2\)/g)).toHaveLength(1);
  const readOnly = [
    "do_verify_server",
    "verify_server_facts",
    "_read_proc_status_cgroup",
    "status_real_uid",
    "_positive_decimal",
    "scope_state",
  ]
    .map(functionBody)
    .join("\n");
  expect({
    signals: /os\.kill|killpg|signal\.|execv|systemd_run|"stop"|unlink|write_drop_record/.test(readOnly),
  }).toEqual({ signals: false });
  // The only command it runs is systemctl is-active.
  expect(functionBody("scope_state")).toContain('[systemctl, "is-active", "--quiet", unit]');
});

describe("display-message", () => {
  const TARGET = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const INFO =
    "#{pane_current_path}\t#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_command}";

  test("accepts exactly the three formats of protocol 3", () => {
    const formats = ["#{pane_pipe}", "#{alternate_on}", INFO];
    const results = runCases(
      formats.map((fmt) => ({
        kind: "tmux",
        sub: "display-message",
        operands: ["-t", TARGET, "-p", fmt],
      })),
    );
    for (const [i, r] of results.entries()) {
      expect(r.error).toBeNull();
      expect(r.code).toBeNull();
      expect(r.value).toEqual(["display-message", "-p", "-t", TARGET, formats[i]]);
    }
  });

  test("refuses every other format and shape, including #(", () => {
    const formats = [
      "#(id)",
      "#{pane_pipe}#(id)",
      "#(id)#{pane_pipe}",
      "#{pane_pipe} ",
      " #{pane_pipe}",
      "#{pane_pipe}\n",
      "#{pane_pid}",
      "#{pane_pipe} #{alternate_on}",
      "#{pane_current_path}",
      INFO + "\t#{pane_pipe}",
      INFO.replaceAll("\t", " "),
      "#{E:default-command}",
      "#{session_name}",
      "",
    ];
    const shapes: string[][] = [
      ...formats.map((fmt) => ["-t", TARGET, "-p", fmt]),
      ["-p", "-t", TARGET, "#{pane_pipe}"],
      ["-t", TARGET, "#{pane_pipe}"],
      ["-t", TARGET, "-p"],
      ["-t", TARGET, "-p", "#{pane_pipe}", "#{alternate_on}"],
      ["-t", TARGET, "-F", "#{pane_pipe}"],
      ["-t", TARGET, "-pF", "#{pane_pipe}"],
      ["-t", "alice", "-p", "#{pane_pipe}"],
      ["-t", "deckterm x", "-p", "#{pane_pipe}"],
      ["-t", `${TARGET}:0.0`, "-p", "#{pane_pipe}"],
      ["-c", "/dev/pts/1", "-t", TARGET, "-p", "#{pane_pipe}"],
    ];
    const results = runCases(
      shapes.map((operands) => ({ kind: "tmux", sub: "display-message", operands })),
    );
    for (const [i, r] of results.entries()) {
      expect({ operands: shapes[i], code: r.code }).toEqual({ operands: shapes[i], code: 71 });
      // Refused by the protocol-3 rule (or the shared target check), not by
      // the generic flag parser that refused every format before.
      expect(r.stderr).toMatch(/display-message|-t target not allowed/);
    }
  });
});

describe("fixed options when the broker starts a person's tmux server", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const SPAWN = [
    "exec",
    "--session",
    SESSION,
    "--username",
    "alice",
    "--uid",
    "1003",
    "--gid",
    "1003",
    "--cwd",
    "/tmp",
    "--profile",
    "tmux",
    "--",
  ];
  const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
  const FIXED = [
    "start-server",
    ";", "set-option", "-g", "history-limit", "10000",
    ";", "set-option", "-g", "mouse", "off",
    ";", "set-option", "-gq", "copy-mode-line-numbers", "off",
    ";", "set-option", "-s", "set-clipboard", "on",
    ";", "set-option", "-gq", "theme", "terminal",
  ];
  const SOCKET = "/home/alice/.deckterm/tmux/deckterm_deckterm-test.sock";
  const BUILT_NEW_SESSION = [
    "new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp", "/bin/sh",
  ];

  test("the server-starting request sets the options first; later requests and callers set none", () => {
    const [starting, startServer, running, callerSet, callerGlobal] = runCases([
      { kind: "spawn", argv: [...SPAWN, ...NEW_SESSION], server_up: false },
      { kind: "spawn", argv: [...SPAWN, "start-server"], server_up: false },
      { kind: "spawn", argv: [...SPAWN, ...NEW_SESSION], server_up: true },
      { kind: "tmux", sub: "set-option", operands: ["-t", SESSION, "history-limit", "50000"] },
      { kind: "tmux", sub: "set-option", operands: ["-g", "history-limit", "10000"] },
    ]);
    // First new-session for the uid: runs in the server scope, options before
    // the session, all in one tmux invocation as the mapped user.
    expect(starting!.error).toBeNull();
    expect(starting!.unit).toBe("deckterm-tmuxsrv-1003.scope");
    expect(starting!.argv).toEqual([
      "/usr/bin/tmux", "-S", SOCKET, ...FIXED, ";", ...BUILT_NEW_SESSION,
    ]);
    expect(startServer!.argv).toEqual(["/usr/bin/tmux", "-S", SOCKET, ...FIXED]);
    // The server is already up: the request is exactly as before.
    expect(running!.error).toBeNull();
    expect(running!.unit).toMatch(/^deckterm-deckterm_ptest_[a-z0-9-]+-[0-9a-f]{8}\.scope$/);
    expect(running!.argv).toEqual(["/usr/bin/tmux", "-S", SOCKET, ...BUILT_NEW_SESSION]);
    // The caller's option allowlist is unchanged: still only status on|off.
    expect(callerSet!.code).toBe(71);
    expect(callerGlobal!.code).toBe(71);
  });

  const TMUX = Bun.which("tmux");
  test.skipIf(!TMUX)(
    "a real tmux started with that command sequence gives the first pane 10,000 lines",
    () => {
      const [starting] = runCases([
        { kind: "spawn", argv: [...SPAWN, ...NEW_SESSION], server_up: false },
      ]);
      const dir = mkdtempSync(join(tmpdir(), "dkp3-"));
      const sock = join(dir, "s.sock");
      const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
      const tmux = (args: string[]) =>
        Bun.spawnSync([TMUX!, "-S", sock, ...args], { env, stdout: "pipe", stderr: "pipe" });
      try {
        // The broker's own argv, with this host's tmux, a private socket and
        // a folder that exists.
        const args = starting!.argv!.slice(3).map((a) => (a === "/tmp" ? dir : a));
        const started = tmux(args);
        expect(new TextDecoder().decode(started.stderr)).toBe("");
        expect(started.exitCode).toBe(0);
        const shown = tmux(["display-message", "-p", "-t", SESSION, "#{history_limit}"]);
        expect(new TextDecoder().decode(shown.stdout).trim()).toBe("10000");
        const clip = tmux(["show-options", "-s", "set-clipboard"]);
        expect(new TextDecoder().decode(clip.stdout).trim()).toBe("set-clipboard on");
        const mouse = tmux(["show-options", "-g", "mouse"]);
        expect(new TextDecoder().decode(mouse.stdout).trim()).toBe("mouse off");
      } finally {
        tmux(["kill-server"]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("client side of protocol 3", () => {
  test("only a handshake that reported protocol 3 or newer enables the new requests", () => {
    expect(BROKER_PROTOCOL_SERVER_PROOF).toBe(3);
    expect(brokerSpeaksServerProof(null)).toBe(false);
    expect(brokerSpeaksServerProof(undefined)).toBe(false);
    expect(brokerSpeaksServerProof(1)).toBe(false);
    expect(brokerSpeaksServerProof(2)).toBe(false);
    expect(brokerSpeaksServerProof(3)).toBe(true);
    expect(brokerSpeaksServerProof(4)).toBe(true);
    expect(brokerSpeaksServerProof(Number.NaN)).toBe(false);
  });

  test("verify-server argv is fixed and a bad number never reaches sudo", () => {
    expect(buildVerifyServerArgv("/b", 1003, 4242)).toEqual([
      "sudo", "-n", "/b", "verify-server", "--uid", "1003", "--pid", "4242",
    ]);
    expect(buildVerifyServerArgv("/b", 1003, null)).toEqual([
      "sudo", "-n", "/b", "verify-server", "--uid", "1003",
    ]);
    for (const [uid, pid] of [
      [0, 1], [-1, 1], [1.5, 1], [2147483648, 1], [Number.NaN, 1],
      [1003, 0], [1003, -1], [1003, 4194305], [1003, 2.5],
    ] as [number, number][]) {
      expect(() => buildVerifyServerArgv("/b", uid, pid)).toThrow();
    }
  });

  test("the answer must echo the request and carry three booleans", () => {
    const good = '{"pid":4242,"process_in_scope":true,"process_uid_matches":false,"scope_active":true,"uid":1003}\n';
    expect(parseVerifyServerOutput(good, 1003, 4242)).toEqual({
      scopeActive: true,
      processUidMatches: false,
      processInScope: true,
    });
    for (const text of [
      "",
      "ok",
      "[]",
      good.replace('"uid":1003', '"uid":1004'),
      good.replace('"pid":4242', '"pid":4243'),
      good.replace('"pid":4242', '"pid":null'),
      good.replace('"scope_active":true', '"scope_active":"true"'),
      good.replace('"process_in_scope":true,', ""),
      "Traceback (most recent call last):",
    ]) {
      expect(parseVerifyServerOutput(text, 1003, 4242)).toBeNull();
    }
  });

  test("a refusal (exit 71), a timeout or a bad answer is null, never facts", async () => {
    const seen: string[][] = [];
    const runner =
      (code: number | null, stdout: string) =>
      async (argv: string[], timeoutMs: number) => {
        seen.push([...argv, `timeout=${timeoutMs}`]);
        return { code, stdout };
      };
    const env = { DECKTERM_BROKER_PATH: "/x/broker", NODE_ENV: "test" };
    const good = '{"pid":null,"process_in_scope":false,"process_uid_matches":false,"scope_active":false,"uid":1003}';
    expect(await brokerVerifyServer(1003, null, env, 5000, runner(0, good))).toEqual({
      scopeActive: false,
      processUidMatches: false,
      processInScope: false,
    });
    expect(seen[0]).toEqual(["sudo", "-n", "/x/broker", "verify-server", "--uid", "1003", "timeout=5000"]);
    expect(await brokerVerifyServer(1003, null, env, 5000, runner(71, ""))).toBeNull();
    expect(await brokerVerifyServer(1003, null, env, 5000, runner(null, ""))).toBeNull();
    expect(await brokerVerifyServer(1003, null, env, 5000, runner(2, "usage"))).toBeNull();
    expect(await brokerVerifyServer(1003, null, env, 5000, runner(0, "ok"))).toBeNull();
    seen.length = 0;
    expect(await brokerVerifyServer(0, 1, env, 5000, runner(0, good))).toBeNull();
    expect(seen).toHaveLength(0);
  });
});


describe("a tmux argument that ends in a semicolon is refused before anything starts", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const spawn = (cwd: string, args: string[], serverUp = true) => ({
    kind: "spawn",
    server_up: serverUp,
    argv: [
      "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
      "--gid", "1003", "--cwd", cwd, "--profile", "tmux", "--", ...args,
    ],
  });
  const newSession = (c = "/tmp") => [
    "new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", c,
  ];
  const refused = (r: Result, label: string) => {
    expect({ label, code: r.code, unit: r.unit ?? null }).toEqual({ label, code: 71, unit: null });
    expect(r.stderr).toContain("tmux_arg_semicolon");
  };

  test("new-session: a cwd ending in ';' or '\\;' is refused, a ';' in the middle is accepted", () => {
    const [plain, escaped, plainStart, middle, middleStart, ignoredC] = runCases([
      spawn("/tmp/work;", newSession()),
      spawn("/tmp/work\\;", newSession()),
      spawn("/tmp/work;", newSession(), false),
      spawn("/tmp/a;b", newSession()),
      spawn("/tmp/a;b", newSession(), false),
      // The caller's own -c is ignored by the broker, and still checked.
      spawn("/tmp", newSession("/tmp/x;")),
    ]);
    refused(plain!, "cwd ;");
    refused(escaped!, "cwd \\;");
    refused(plainStart!, "cwd ; starting the server");
    refused(ignoredC!, "new-session -c ;");
    expect(middle!.error).toBeNull();
    expect(middle!.argv).toContain("/tmp/a;b");
    expect(middleStart!.unit).toBe("deckterm-tmuxsrv-1003.scope");
    expect(middleStart!.argv!.slice(-3)).toEqual(["-c", "/tmp/a;b", "/bin/sh"]);
  });

  test("every other tmux request: a cwd or a free value ending in ';' is refused, a ';' inside is accepted", () => {
    const requests: string[][] = [
      ["attach-session", "-t", SESSION],
      ["has-session", "-t", SESSION],
      ["kill-session", "-t", SESSION],
      ["list-sessions", "-F", "#{session_name}"],
      ["list-clients", "-F", "#{client_name}", "-t", SESSION],
      ["capture-pane", "-p", "-t", SESSION],
      ["copy-mode", "-e", "-t", SESSION],
      ["send-keys", "-X", "-N", "3", "-t", SESSION, "scroll-up"],
      ["resize-window", "-t", SESSION, "-x", "80", "-y", "24"],
      ["display-message", "-t", SESSION, "-p", "#{pane_pipe}"],
      ["pipe-pane", "-o", "-t", SESSION],
      ["start-server"],
    ];
    // The free values a caller can choose: the -F formats.
    const freeValues: [string, string[], string[]][] = [
      ["list-sessions -F", ["list-sessions", "-F", "#{session_name};"], ["list-sessions", "-F", "#{session_name};#{pid}"]],
      ["list-sessions -F \\;", ["list-sessions", "-F", "#{session_name}\\;"], ["list-sessions", "-F", "a\\;b"]],
      ["list-clients -F", ["list-clients", "-F", "#{client_name};"], ["list-clients", "-F", "#{client_name};x"]],
    ];
    const cases = [
      ...requests.map((args) => spawn("/tmp/work;", args)),
      ...requests.map((args) => spawn("/tmp/a;b", args)),
      ...freeValues.map(([, bad]) => spawn("/tmp", bad)),
      ...freeValues.map(([, , good]) => spawn("/tmp", good)),
    ];
    const results = runCases(cases);
    const n = requests.length;
    const f = freeValues.length;
    for (let i = 0; i < n; i++) refused(results[i]!, requests[i]!.join(" "));
    for (let i = 0; i < n; i++) {
      const r = results[n + i]!;
      expect({ request: requests[i]!.join(" "), error: r.error, code: r.code }).toEqual({
        request: requests[i]!.join(" "),
        error: null,
        code: null,
      });
      expect(r.argv?.[0]).toBe("/usr/bin/tmux");
    }
    for (let i = 0; i < f; i++) refused(results[2 * n + i]!, freeValues[i]![0]);
    for (let i = 0; i < f; i++) {
      const r = results[2 * n + f + i]!;
      expect(r.error).toBeNull();
      expect(r.argv).toContain(freeValues[i]![2][2]!);
    }
  });

  test("the check runs once in do_spawn, before the scope, the capture folder, the drop record and systemd-run", () => {
    const spawnBody = functionBody("do_spawn");
    const at = (needle: string) => {
      const i = spawnBody.indexOf(needle);
      expect({ needle, found: i >= 0 }).toEqual({ needle, found: true });
      return i;
    };
    const check = at("refuse_tmux_semicolon_values(");
    for (const later of [
      "scope_active(",
      "provision_capture_dir(",
      "assemble_argv(",
      "write_drop_record(",
      "os.execv(",
    ]) {
      expect({ later, after: at(later) > check }).toEqual({ later, after: true });
    }
    // do_spawn is the only caller of the tmux argv builder.
    expect(SOURCE.match(/\bassemble_argv\(/g)).toHaveLength(2);
    expect(SOURCE.match(/\brefuse_tmux_semicolon_values\(/g)).toHaveLength(2);
  });
});

describe("set-option: exactly the status toggle the backend sends", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const tmuxCase = (operands: string[]) => ({ kind: "tmux", sub: "set-option", operands });

  test("set-option -t <name> status on|off is accepted and rebuilt from constants", () => {
    const [off, on] = runCases([
      tmuxCase(["-t", SESSION, "status", "off"]),
      tmuxCase(["-t", SESSION, "status", "on"]),
    ]);
    expect(off!.error).toBeNull();
    expect(off!.code).toBeNull();
    expect(off!.value).toEqual(["set-option", "-t", SESSION, "status", "off"]);
    expect(on!.error).toBeNull();
    expect(on!.code).toBeNull();
    expect(on!.value).toEqual(["set-option", "-t", SESSION, "status", "on"]);
  });

  test("everything else about set-option stays refused, and a value ending in ';' is refused first", () => {
    const shapes: string[][] = [
      ["-t", SESSION, "history-limit", "50000"],
      ["-t", SESSION, "default-command", "id"],
      ["-t", SESSION, "status-right", "#(id)"],
      ["-t", SESSION, "mouse", "off"],
      ["-t", SESSION, "status", "2"],
      ["-t", SESSION, "status", "OFF"],
      ["-t", SESSION, "status", "off "],
      ["-t", SESSION, "status", ""],
      ["-g", "status", "off"],
      ["-s", "status", "off"],
      ["-g", "-t", SESSION, "status", "off"],
      ["-t", SESSION, "-g", "status", "off"],
      ["-s", "-t", SESSION, "status", "off"],
      ["-t", SESSION, "status", "off", "extra"],
      ["-t", SESSION, "status", "off", "-g"],
      ["-t", SESSION, "status"],
      ["-t", SESSION],
      ["status", "off"],
      ["status", "off", "-t", SESSION],
      ["-t", SESSION, "-t", SESSION, "status", "off"],
      ["-t", "alice", "status", "off"],
      ["-t", SESSION + ":0", "status", "off"],
      [],
    ];
    const results = runCases(shapes.map(tmuxCase));
    for (const [i, r] of results.entries()) {
      expect({ operands: shapes[i], code: r.code, error: r.error }).toEqual({
        operands: shapes[i],
        code: 71,
        error: null,
      });
    }
    // The semicolon rule runs before the request is even parsed.
    const base = [
      "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
      "--gid", "1003", "--profile", "tmux",
    ];
    const [valueSemi, cwdSemi, good] = runCases([
      { kind: "spawn", server_up: true, argv: [...base, "--cwd", "/tmp", "--", "set-option", "-t", SESSION, "status", "off;"] },
      { kind: "spawn", server_up: true, argv: [...base, "--cwd", "/tmp/work;", "--", "set-option", "-t", SESSION, "status", "off"] },
      { kind: "spawn", server_up: true, argv: [...base, "--cwd", "/tmp/a;b", "--", "set-option", "-t", SESSION, "status", "off"] },
    ]);
    for (const r of [valueSemi!, cwdSemi!]) {
      expect(r.code).toBe(71);
      expect(r.stderr).toContain("tmux_arg_semicolon");
    }
    expect(good!.error).toBeNull();
    expect(good!.argv).toEqual([
      "/usr/bin/tmux",
      "-S",
      "/home/alice/.deckterm/tmux/deckterm_deckterm-test.sock",
      "set-option",
      "-t",
      SESSION,
      "status",
      "off",
    ]);
  });
});
