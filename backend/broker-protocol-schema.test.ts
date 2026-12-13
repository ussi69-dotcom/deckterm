import { describe, expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import {
  PROBE_SECRET,
  probeClipboardRead,
  tmuxHasGetClipboard,
  tmuxProgramsOnThisMachine,
} from "./test-support/osc52-probe";
import {
  BROKER_PROTOCOL_SERVER_PROOF,
  brokerSpeaksServerProof,
  brokerUidIdle,
  brokerVerifyServer,
  buildUidIdleArgv,
  buildVerifyServerArgv,
  parseVerifyServerOutput,
  runBrokerCommand,
} from "./services/broker-client";

/**
 * Broker protocol 3 (isolation plan slice I4; design
 * docs/plans/2026-12-12-isolation-survives-restart-design.md section 5.3,
 * and the review fixes A1-A6): \`verify-server\` (a proof the broker owns: the
 * socket's listener from the kernel against the record it wrote at the
 * controlled start), the exact \`display-message\` formats, the fixed options
 * and the controlled start of a per-user tmux server, -N everywhere else, and
 * literal folder names in tmux formats. The broker is loaded from this tree
 * with Python's SourceFileLoader (no root, no sudo, nothing installed); the
 * root-only steps (config read, packaging, systemd, /proc of other users,
 * systemd-run) are replaced by stand-ins per case, and a stand-in tmux
 * records the argv it is run with. The client half is pure TypeScript.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, socket, stat, subprocess, sys, tempfile, types

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
cases = json.loads(sys.argv[2])
work = tempfile.mkdtemp(prefix="dkp3-")
registry = os.path.join(work, "reg")
os.mkdir(registry, 0o700)
standin = os.path.join(work, "tmux-standin")
standin_log = os.path.join(work, "standin.log")
standin_rc = os.path.join(work, "standin.rc")
with open(standin, "w") as fh:
    fh.write("#!/usr/bin/python3 -I\n"
             "import json, sys\n"
             "with open(%r, 'a') as fh:\n"
             "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
             "codes = open(%r).read().split()\n"
             "open(%r, 'w').write(' '.join(codes[1:]))\n"
             "sys.exit(int(codes[0]) if codes else 0)\n"
             % (standin_log, standin_rc, standin_rc))
os.chmod(standin, 0o755)
fake_systemctl = os.path.join(work, "systemctl-standin")
systemctl_log = os.path.join(work, "systemctl.log")
systemctl_rc = os.path.join(work, "systemctl.rc")
# What the registry folder held each time the stand-in systemctl ran.
systemctl_seen = os.path.join(work, "systemctl.seen")
with open(fake_systemctl, "w") as fh:
    fh.write("#!/usr/bin/python3 -I\n"
             "import json, sys\n"
             "with open(%r, 'a') as fh:\n"
             "    fh.write(json.dumps(sys.argv[1:]) + '\\n')\n"
             "import os\n"
             "with open(%r, 'a') as fh:\n"
             "    fh.write(json.dumps(sorted(os.listdir(%r))) + '\\n')\n"
             "sys.exit(int(open(%r).read().strip() or 0))\n"
             % (systemctl_log, systemctl_seen, registry, systemctl_rc))
os.chmod(fake_systemctl, 0o755)
BASE_CFG = {
    "namespace": "deckterm-test",
    "service_uid": 999,
    "min_uid": 1000,
    "systemd_run_path": "/usr/bin/systemd-run",
    "systemctl_path": fake_systemctl,
    "registry_dir": registry,
    "log_path": os.path.join(work, "broker.log"),
    "profiles": {"tmux": {"kind": "tmux", "tmux_path": "/usr/bin/tmux"},
                 "pty": {"kind": "pty"}},
}
cfg = dict(BASE_CFG)
CG = "/system.slice/deckterm-tmuxsrv-1003.scope"
BOOT = "0123abcd-0000-4000-8000-00000000beef"


def fake_load_config():
    b._CONFIG = cfg
    return cfg


b.load_config = fake_load_config
b.assert_packaging = lambda: None
b.sanitize_process = lambda: None
b.SCOPE_GONE_TIMEOUT_SEC = 0.3
real = {name: getattr(b, name, None) for name in (
    "probe_socket_listener", "read_process_facts", "unit_control_group",
    "read_boot_id", "read_server_record", "write_server_record",
    "record_controlled_server", "_registry_ready", "scope_state", "pwd")}


class Pw:
    def __init__(self, uid, gid, name, home=None):
        self.pw_uid = uid
        self.pw_gid = gid
        self.pw_name = name
        self.pw_dir = home or "/home/" + name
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


def seq(value):
    """A stand-in answer: a list is consumed one call at a time (the last
    one repeats); anything else is always the answer."""
    items = list(value) if isinstance(value, list) else [value]
    def next_answer(*_args):
        return items.pop(0) if len(items) > 1 else items[0]
    return next_answer


def restore():
    for name, fn in real.items():
        if fn is not None:
            setattr(b, name, fn)


def tup(answer):
    return tuple(answer) if isinstance(answer, list) else answer


def run_case(case):
    restore()
    cfg.clear()
    cfg.update(BASE_CFG)
    cfg.update(case.get("cfg", {}))
    open(systemctl_log, "w").close()
    with open(systemctl_rc, "w") as fh:
        fh.write(str(case.get("systemctl_rc", 0)))
    if case.get("standin"):
        cfg["profiles"] = {"tmux": {"kind": "tmux", "tmux_path": standin}}
        for path in (standin_log, standin_rc):
            open(path, "w").close()
        with open(standin_rc, "w") as fh:
            fh.write(" ".join(str(c) for c in case.get("tmux_rc", [])))
    kind = case["kind"]
    if kind == "main":
        b.scope_state = seq(case.get("scope", True))
        b.pwd = types.SimpleNamespace(
            getpwuid=lambda uid: Pw(uid, uid, "alice"),
            getpwnam=real["pwd"].getpwnam)
        listener = case.get("listener", ["found", [4242, 1003]])
        b.probe_socket_listener = lambda c, pw: (
            (listener[0], tuple(listener[1]) if listener[1] else None))
        facts = case.get("facts", {"real_uid": 1003, "cgroup": CG, "start_time": 777})
        b.read_process_facts = lambda pid: facts
        b.unit_control_group = lambda c, unit: case.get("cg", CG)
        b.read_boot_id = lambda: case.get("boot", BOOT)
        record = case.get("record", {"uid": 1003, "unit": "deckterm-tmuxsrv-1003.scope",
                                     "pid": 4242, "start_time": 777, "boot_id": BOOT})
        b.read_server_record = lambda c, uid: (
            ("absent", None) if record == "absent"
            else (None, None) if record is None else ("present", record))
        b._registry_ready = lambda c: registry
        res = capture(lambda: b.main(case["argv"]))
        if res["code"] is None and res["error"] is None:
            res["code"] = res.get("value")
        return res
    if kind == "tmux":
        return capture(lambda: b.build_tmux_subcmd_argv(
            case["sub"], case["operands"], Pw(1003, 1003, "alice"), case.get("cwd", "/tmp"), 80, 24))
    if kind == "spawn":
        seen = {"attempts": [], "locks": 0, "recorded": [], "probes": 0, "cmds": []}
        b.gc_stale_units = lambda c: None
        b.resolve_and_check_identity = lambda c, name, uid, gid: (Pw(uid, gid, name), [gid])
        b.scope_active = lambda c, unit: bool(case.get("server_up"))
        b.scope_state = seq(case.get("scope", case.get("server_up")))
        b.assert_socket_dirs_safe = lambda pw: None
        b.assert_socket_type_safe = lambda path: None
        b.provision_capture_dir = lambda c, session, uid: None

        def lock(c, uid):
            seen["locks"] += 1
        b.server_start_lock = lock

        def fake_record(c, session, unit, pw, gid, groups, cwd, argv, env, nofile,
                        extra=None):
            seen["attempts"].append({"unit": unit, "argv": argv})
            seen["unit"] = unit
            seen["argv"] = argv
            return "0" * 32
        b.write_drop_record = fake_record

        rcs = seq(case.get("run_rc", 0))

        def run_last():
            argv = seen["attempts"][-1]["argv"]
            return subprocess.run(argv, stdin=subprocess.DEVNULL,
                                  stdout=subprocess.DEVNULL,
                                  stderr=subprocess.DEVNULL).returncode

        def fake_run(cmd):
            seen["cmds"].append(cmd)
            return run_last() if case.get("standin") else rcs()
        b.run_scope_command = fake_run
        probe = seq([tup(p) for p in case.get("probe", [["found", [4242, 1003]]])])

        def fake_probe(c, pw):
            seen["probes"] += 1
            answer = probe()
            return answer[0], (tuple(answer[1]) if answer[1] else None)
        b.probe_socket_listener = fake_probe

        def fake_controlled(c, pw, unit):
            seen["recorded"].append(unit)
            return case.get("record_ok", True)
        if case.get("real_record"):
            # The real recording, with a listener that passes every check,
            # into a registry folder chosen by the case.
            b.read_process_facts = lambda pid: {
                "real_uid": 1003, "cgroup": CG, "start_time": 777}
            b.unit_control_group = lambda c, unit: CG
            b.read_boot_id = lambda: BOOT
            target = os.path.join(work, "reg-" + case["real_record"])
            os.makedirs(target, exist_ok=True)
            if case["real_record"] == "readonly":
                os.chmod(target, 0o500)
            b._registry_ready = lambda c: target
            cfg["registry_dir"] = target
        else:
            b.record_controlled_server = fake_controlled

        def fake_execv(path, argv):
            seen["cmds"].append(argv)
            if case.get("standin"):
                run_last()
            raise Stop(argv)

        real_execv = os.execv
        os.execv = fake_execv
        try:
            res = capture(lambda: b.main(case["argv"]))
        finally:
            os.execv = real_execv
        res.update(seen)
        if case.get("standin"):
            with open(standin_log) as fh:
                res["tmux_runs"] = [json.loads(line) for line in fh if line.strip()]
        with open(systemctl_log) as fh:
            res["systemctl_runs"] = [json.loads(line) for line in fh if line.strip()]
        if case.get("real_record"):
            target = os.path.join(work, "reg-" + case["real_record"])
            res["registry_after"] = sorted(os.listdir(target))
            os.chmod(target, 0o700)
        return res
    if kind == "probe_real":
        home = os.path.join(work, "h", case["variant"])
        os.makedirs(home)
        pw = Pw(os.getuid(), os.getgid(), "me", home)
        variant = case["variant"]
        if variant == "linkhome":
            # The home named by the password database is a link to the real
            # folder (as /home -> /srv/home would be).
            real_home = os.path.join(work, "h", "real-home")
            os.makedirs(real_home)
            os.rmdir(home)
            os.symlink(real_home, home)
        elif variant == "nohome":
            os.rmdir(home)
        elif variant == "homefile":
            os.rmdir(home)
            open(home, "w").close()
        sock_dir = os.path.join(home, ".deckterm", "tmux")
        sock_path = os.path.join(sock_dir, "deckterm_deckterm-test.sock")
        srv = None
        if variant == "linkdeckterm":
            elsewhere = os.path.join(work, "h", "elsewhere-deckterm")
            os.makedirs(os.path.join(elsewhere, "tmux"))
            os.chmod(elsewhere, 0o700)
            os.chmod(os.path.join(elsewhere, "tmux"), 0o700)
            os.symlink(elsewhere, os.path.join(home, ".deckterm"))
        if variant not in ("missing", "nohome", "homefile"):
            if variant != "linkdeckterm":
                os.makedirs(sock_dir)
            os.chmod(os.path.join(home, ".deckterm"),
                     0o755 if variant == "badmode" else 0o700)
            os.chmod(sock_dir, 0o700)
            target = sock_path
            if variant == "link":
                target = os.path.join(home, "elsewhere.sock")
                os.symlink(target, sock_path)
            srv = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
            srv.bind(target)
            if variant == "stale":
                srv.close()
                srv = None
            else:
                srv.listen(1)
        res = capture(lambda: b.probe_socket_listener(cfg, pw))
        if srv is not None:
            srv.close()
        res["self"] = [os.getpid(), os.getuid()]
        return res
    if kind == "facts_real":
        if case["pid"] == "gone":
            child = subprocess.Popen(["true"])
            child.wait()
            return capture(lambda: b.read_process_facts(child.pid))
        res = capture(lambda: b.read_process_facts(os.getpid()))
        with open("/proc/self/stat") as fh:
            text = fh.read()
        res["want_start"] = int(text[text.rfind(")") + 2:].split()[19])
        with open("/proc/self/cgroup") as fh:
            res["want_cgroup"] = [l[3:] for l in fh.read().splitlines() if l.startswith("0::")]
        res["want_uid"] = os.getuid()
        return res
    if kind == "parse":
        return capture(lambda: {
            "start": [b.stat_start_time(t) for t in case.get("stats", [])],
            "cgroup": [b.unified_cgroup_path(t) for t in case.get("cgroups", [])],
        })
    if kind == "record":
        b._registry_ready = lambda c: registry
        path = os.path.join(registry, "tmuxsrv-1003.json")
        for leftover in os.listdir(registry):
            os.unlink(os.path.join(registry, leftover))
        out = {}
        rec = {"uid": 1003, "unit": "deckterm-tmuxsrv-1003.scope", "pid": 4242,
               "start_time": 777, "boot_id": BOOT, "written_at": 1}
        out["before"] = list(b.read_server_record(cfg, 1003))
        b.write_server_record(cfg, 1003, rec)
        out["mode"] = stat.S_IMODE(os.lstat(path).st_mode)
        out["after"] = list(b.read_server_record(cfg, 1003))
        os.chmod(path, 0o620)
        out["group_writable"] = list(b.read_server_record(cfg, 1003))
        os.chmod(path, 0o600)
        other = dict(rec, uid=1004)
        with open(path, "w") as fh:
            json.dump(other, fh)
        out["other_uid"] = list(b.read_server_record(cfg, 1003))
        os.unlink(path)
        os.symlink(os.path.join(work, "planted.json"), path)
        with open(os.path.join(work, "planted.json"), "w") as fh:
            json.dump(rec, fh)
        out["symlink"] = list(b.read_server_record(cfg, 1003))
        os.unlink(path)
        b.write_server_record(cfg, 1003, rec)
        # The proof that the scope stopped is slice I5's subject
        # (broker-kill-schema.test.ts); here the scope reads as stopped.
        b.scope_state = lambda c, unit: False
        r = capture(lambda: b.main(["kill", "--tmux-server", "--uid", "1003"]))
        out["kill_code"] = r["code"] if r["code"] is not None else r.get("value")
        out["kill_error"] = r["error"]
        out["after_kill"] = list(b.read_server_record(cfg, 1003))
        return {"value": out, "code": None, "error": None, "stdout": "", "stderr": ""}
    if kind == "controlled":
        b._registry_ready = lambda c: registry
        for leftover in os.listdir(registry):
            os.unlink(os.path.join(registry, leftover))
        listener = case.get("listener", ["found", [4242, 1003]])
        b.probe_socket_listener = lambda c, pw: (
            (listener[0], tuple(listener[1]) if listener[1] else None))
        b.read_process_facts = lambda pid: case.get(
            "facts", {"real_uid": 1003, "cgroup": CG, "start_time": 777})
        b.unit_control_group = lambda c, unit: case.get("cg", CG)
        b.read_boot_id = lambda: case.get("boot", BOOT)
        if case.get("blocker"):
            # The final record name is taken by a folder: the rename fails
            # after the temporary file was written.
            os.mkdir(os.path.join(registry, "tmuxsrv-1003.json"))
        res = capture(lambda: b.record_controlled_server(
            cfg, Pw(1003, 1003, "alice"), "deckterm-tmuxsrv-1003.scope"))
        res["record"] = list(real["read_server_record"](cfg, 1003))
        res["registry_after"] = sorted(os.listdir(registry))
        if case.get("blocker"):
            os.rmdir(os.path.join(registry, "tmuxsrv-1003.json"))
        return res
    if kind == "kill_order":
        b._registry_ready = lambda c: registry
        for leftover in os.listdir(registry):
            os.unlink(os.path.join(registry, leftover))
        open(systemctl_seen, "w").close()
        rec = {"uid": 1003, "unit": "deckterm-tmuxsrv-1003.scope", "pid": 4242,
               "start_time": 777, "boot_id": BOOT, "written_at": 1}
        b.write_server_record(cfg, 1003, rec)
        before = sorted(os.listdir(registry))
        # As in the "record" case: the scope reads as stopped after the stop.
        b.scope_state = lambda c, unit: False
        r = capture(lambda: b.main(["kill", "--tmux-server", "--uid", "1003"]))
        with open(systemctl_log) as fh:
            runs = [json.loads(line) for line in fh if line.strip()]
        with open(systemctl_seen) as fh:
            seen_lists = [json.loads(line) for line in fh if line.strip()]
        return {"value": {"before": before, "runs": runs, "seen_at_stop": seen_lists,
                          "after": sorted(os.listdir(registry))},
                "code": r["code"], "error": r["error"], "stdout": "", "stderr": r["stderr"]}
    raise ValueError(kind)


print(json.dumps([run_case(c) for c in cases]))
`;

type Result = {
  code: number | null;
  error: string | null;
  stdout: string;
  stderr: string;
  value?: unknown;
  unit?: string;
  argv?: string[];
  attempts?: { unit: string; argv: string[] }[];
  locks?: number;
  recorded?: string[];
  probes?: number;
  tmux_runs?: string[][];
  [key: string]: unknown;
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

const CG = "/system.slice/deckterm-tmuxsrv-1003.scope";
const BOOT = "0123abcd-0000-4000-8000-00000000beef";
const RECORD = {
  uid: 1003,
  unit: "deckterm-tmuxsrv-1003.scope",
  pid: 4242,
  start_time: 777,
  boot_id: BOOT,
};
const PROVEN_ANSWER = {
  uid: 1003,
  scope_active: true,
  listener_pid: 4242,
  process_uid_matches: true,
  process_in_scope: true,
  record_present: true,
  record_boot_matches: true,
  process_is_recorded: true,
  server_proven: true,
};

function verify(
  uid: string,
  extra: Record<string, unknown> = {},
  pid: string | null = null,
): Record<string, unknown> {
  const argv = ["verify-server", "--uid", uid];
  if (pid !== null) argv.push("--pid", pid);
  return { kind: "main", argv, ...extra };
}

const answer = (r: Result) => JSON.parse(r.stdout);

describe("verify-server: a proof the broker owns", () => {
  test("the recorded process, found from the kernel, is proven", () => {
    const [own] = runCases([verify("1003")]);
    expect(own!.code).toBe(0);
    expect(own!.error).toBeNull();
    expect(own!.stdout.endsWith("\n")).toBe(true);
    expect(own!.stdout.trim().split("\n")).toHaveLength(1);
    expect(answer(own!)).toEqual(PROVEN_ANSWER);
  });

  test("a listener that is not the recorded process is refused", () => {
    const results = runCases([
      // another pid on the socket
      verify("1003", { listener: ["found", [4243, 1003]] }),
      // same pid, another start time (the pid was reused)
      verify("1003", { facts: { real_uid: 1003, cgroup: CG, start_time: 778 } }),
      // a record of another boot
      verify("1003", { boot: "ffffffff-0000-4000-8000-00000000beef" }),
      // no record at all
      verify("1003", { record: "absent" }),
      // the kernel says another uid listens
      verify("1003", { listener: ["found", [4242, 1004]] }),
      // its real uid is another
      verify("1003", { facts: { real_uid: 1004, cgroup: CG, start_time: 777 } }),
    ]);
    const expected = [
      { listener_pid: 4243, process_is_recorded: false },
      { process_is_recorded: false },
      { record_boot_matches: false },
      { record_present: false, record_boot_matches: null, process_is_recorded: null },
      { process_uid_matches: false },
      { process_uid_matches: false },
    ];
    for (const [i, r] of results.entries()) {
      expect(r.code).toBe(0);
      expect(answer(r)).toEqual({ ...PROVEN_ANSWER, ...expected[i], server_proven: false });
    }
  });

  test("the cgroup must be exactly the unit's ControlGroup from the system manager", () => {
    const paths: [string, boolean][] = [
      [CG, true],
      // the unit's name lower down, in a tree the person could create
      [`${CG}/x`, false],
      ["/system.slice/other.scope/deckterm-tmuxsrv-1003.scope", false],
      // under the person's own user manager
      ["/user.slice/user-1003.slice/user@1003.service/app.slice/deckterm-tmuxsrv-1003.scope", false],
      ["/system.slice/deckterm-tmuxsrv-1003.scope-x", false],
      ["/deckterm-tmuxsrv-1003.scope", false],
    ];
    const results = runCases(
      paths.map(([cgroup]) =>
        verify("1003", { facts: { real_uid: 1003, cgroup, start_time: 777 } }),
      ),
    );
    for (const [i, r] of results.entries()) {
      const body = answer(r);
      expect({ path: paths[i]![0], in: body.process_in_scope, proven: body.server_proven }).toEqual({
        path: paths[i]![0],
        in: paths[i]![1],
        proven: paths[i]![1],
      });
    }
  });

  test("a caller-supplied pid changes nothing (and must still be well-formed)", () => {
    const [none, recorded, other, bad] = runCases([
      verify("1003"),
      verify("1003", {}, "4242"),
      verify("1003", { listener: ["found", [4243, 1003]] }, "4242"),
      verify("1003", {}, "+4242"),
    ]);
    expect(recorded!.stdout).toBe(none!.stdout);
    // Naming the recorded pid does not make another listener pass.
    expect(answer(other!)).toMatchObject({ listener_pid: 4243, server_proven: false });
    expect(bad!.code).toBe(71);
  });

  test("anything that cannot be read is 'cannot tell' (null), never true", () => {
    const results = runCases([
      verify("1003", { listener: [null, null] }),
      verify("1003", { listener: ["none", null] }),
      verify("1003", { facts: null }),
      verify("1003", { facts: { real_uid: null, cgroup: null, start_time: null } }),
      verify("1003", { cg: null }),
      verify("1003", { boot: null }),
      verify("1003", { record: null }),
    ]);
    for (const r of results) {
      expect(r.code).toBe(0);
      expect(answer(r).server_proven).toBeNull();
      expect(answer(r).scope_active).toBe(true);
    }
    expect(answer(results[0]!).listener_pid).toBeNull();
    expect(answer(results[2]!)).toMatchObject({
      process_uid_matches: null,
      process_in_scope: null,
      process_is_recorded: null,
    });
  });

  test("an inactive scope proves nothing; a systemd that cannot tell is a refusal", () => {
    const [inactive, unknown] = runCases([
      verify("1003", { scope: false }),
      verify("1003", { scope: null }),
    ]);
    expect(inactive!.code).toBe(0);
    expect(answer(inactive!)).toMatchObject({ scope_active: false, server_proven: false });
    expect(unknown!.code).toBe(71);
    expect(unknown!.stdout).toBe("");
    expect(unknown!.stderr).toContain("scope_state_unknown");
  });

  test("accepts only positive decimal integers for the uid", () => {
    const badUids = ["0", "-1", "+1003", " 1003", "1003 ", "01003", "1003.0", "1e3", "0x3eb", "abc", "", "1003\n", "\u0661\u0660\u0660\u0663", "2147483648", "99999999999", "999"];
    const results = runCases([...badUids.map((uid) => verify(uid)), verify("2147483647")]);
    for (const [i, r] of results.slice(0, badUids.length).entries()) {
      expect({ uid: badUids[i], code: r.code, stdout: r.stdout }).toEqual({
        uid: badUids[i],
        code: 71,
        stdout: "",
      });
      expect(r.stderr).toContain("verify-server:");
    }
    expect(results[badUids.length]!.code).toBe(0);
  });
});

describe("the broker's own view of the server (real code, stand-in files)", () => {
  test("the socket listener is read from the kernel, through no link and only from the person's 0700 folders", () => {
    const [listen, stale, missing, link, badmode] = runCases(
      ["listen", "stale", "missing", "link", "badmode"].map((variant) => ({
        kind: "probe_real",
        variant,
      })),
    );
    expect(listen!.error).toBeNull();
    expect(listen!.value).toEqual(["found", listen!.self]);
    expect(stale!.value).toEqual(["none", null]);
    expect(missing!.value).toEqual(["none", null]);
    expect(link!.value).toEqual([null, null]);
    expect(badmode!.value).toEqual([null, null]);
  });

  test("process facts come from one /proc/<pid> folder; a gone process is None", () => {
    const [self, gone] = runCases([
      { kind: "facts_real", pid: "self" },
      { kind: "facts_real", pid: "gone" },
    ]);
    expect(self!.error).toBeNull();
    const want = self!.want_cgroup as string[];
    expect(self!.value).toEqual({
      real_uid: self!.want_uid,
      start_time: self!.want_start,
      cgroup: want.length === 1 ? want[0] : null,
    });
    expect(gone!.error).toBeNull();
    expect(gone!.value).toBeNull();
  });

  test("start time is field 22 counted after the last ')'; the cgroup is the single 0:: line", () => {
    const fields = Array.from({ length: 50 }, (_, i) => String(i + 3));
    const [r] = runCases([
      {
        kind: "parse",
        stats: [
          `42 (tmux: server) ${fields.join(" ")}`,
          `42 (a) (b) c) ${fields.join(" ")}`,
          "42 (tmux) S 1",
          "garbage",
        ],
        cgroups: [
          `0::${CG}\n`,
          `12:pids:/x\n1:name=systemd:/y\n0::${CG}\n`,
          "1:name=systemd:/system.slice/deckterm-tmuxsrv-1003.scope\n",
          `0::${CG}\n0::/other\n`,
          "0::relative\n",
        ],
      },
    ]);
    expect(r!.value).toEqual({
      start: [22, 22, null, null],
      cgroup: [CG, CG, null, null, null],
    });
  });

  test("the record is root-only, checked on read, and removed when the scope is stopped", () => {
    const [r] = runCases([
      { kind: "record", cfg: { systemctl_path: "/bin/true" } },
    ]);
    const v = r!.value as Record<string, unknown>;
    expect(v.before).toEqual(["absent", null]);
    expect(v.mode).toBe(0o600);
    expect(v.after).toEqual(["present", { ...RECORD, written_at: 1 }]);
    expect(v.group_writable).toEqual([null, null]);
    expect(v.other_uid).toEqual([null, null]);
    expect(v.symlink).toEqual([null, null]);
    expect(v.kill_error).toBeNull();
    expect(v.kill_code).toBe(0);
    expect(v.after_kill).toEqual(["absent", null]);
  });

  test("the controlled start records the listener only when it is this uid's process in exactly the unit", () => {
    const results = runCases([
      { kind: "controlled" },
      { kind: "controlled", listener: ["found", [4242, 1004]] },
      { kind: "controlled", facts: { real_uid: 1003, cgroup: `${CG}/x`, start_time: 777 } },
      { kind: "controlled", listener: ["none", null] },
      { kind: "controlled", cg: null },
      { kind: "controlled", boot: null },
    ]);
    expect(results[0]!.value).toBe(true);
    const [state, rec] = results[0]!.record as [string, Record<string, unknown>];
    expect(state).toBe("present");
    expect(rec).toMatchObject(RECORD);
    for (const r of results.slice(1)) {
      expect(r.value).toBe(false);
      expect(r.record).toEqual(["absent", null]);
    }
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

test("verify-server compares the exact cgroup, sends no signal and never connects through the path", () => {
  const facts = functionBody("verify_server_facts");
  expect(facts).not.toContain("cgroup_path_components");
  const readOnly = [
    "do_verify_server",
    "verify_server_facts",
    "probe_socket_listener",
    "read_process_facts",
    "unit_control_group",
    "read_boot_id",
    "read_server_record",
    "status_real_uid",
    "unified_cgroup_path",
    "stat_start_time",
    "_positive_decimal",
  ]
    .map(functionBody)
    .join("\n");
  expect({
    signals: /os\.kill|killpg|signal\.|execv|systemd_run|"stop"|unlink|write_drop_record|\.send|sendall/.test(readOnly),
  }).toEqual({ signals: false });
  // The connect goes to the opened inode, never to the path itself.
  const probe = functionBody("probe_socket_listener");
  expect(probe).toContain('conn.connect("/proc/self/fd/%d" % sfd)');
  expect(probe.match(/\.connect\(/g)).toHaveLength(1);
  expect(functionBody("unit_control_group")).toContain(
    '[systemctl, "show", "--property=ControlGroup", "--value", unit]',
  );
});

describe("display-message", () => {
  const TARGET = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  // Isolation plan I4 review A5: numbers first, the path last; the command
  // on its own.
  const INFO = "#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_path}";
  const OLD_INFO =
    "#{pane_current_path}\t#{window_width}\t#{window_height}\t#{pane_pid}\t#{pane_current_command}";

  test("accepts exactly the four formats of protocol 3", () => {
    const formats = ["#{pane_pipe}", "#{alternate_on}", INFO, "#{pane_current_command}"];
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
      OLD_INFO,
      "#{pane_current_command}\t#{pane_current_path}",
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
    // S12b round 3: the clipboard commands first, so no earlier command that
    // fails can stop them (tmux ends a sequence at its first failure).
    ";", "set-option", "-sq", "get-clipboard", "off",
    ";", "set-option", "-s", "set-clipboard", "external",
    ";", "if-shell", "-F", "#{==:#{get-clipboard},off}", "set-option -s set-clipboard on",
    ";", "set-option", "-g", "history-limit", "10000",
    ";", "set-option", "-g", "mouse", "off",
    ";", "set-option", "-gq", "copy-mode-line-numbers", "off",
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
    expect(running!.argv).toEqual(["/usr/bin/tmux", "-N", "-S", SOCKET, ...BUILT_NEW_SESSION]);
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
        // S12b: external on a tmux without get-clipboard (it cannot refuse a read).
        expect(new TextDecoder().decode(clip.stdout).trim()).toBe(
          tmuxHasGetClipboard(TMUX!) === false ? "set-clipboard external" : "set-clipboard on",
        );
        const mouse = tmux(["show-options", "-g", "mouse"]);
        expect(new TextDecoder().decode(mouse.stdout).trim()).toBe("mouse off");
      } finally {
        tmux(["kill-server"]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );

  // S12b: the root helper's own command sequence on the real tmux programs of
  // this machine, sorted by whether they have get-clipboard (see
  // backend/test-support/osc52-probe.ts). A program asks for the clipboard
  // after a copy: never an answer; the copy is kept only where tmux can refuse
  // the read.
  const PROGRAMS = tmuxProgramsOnThisMachine();
  for (const [kind, binary] of [
    ["with", PROGRAMS.withGetClipboard],
    ["without", PROGRAMS.withoutGetClipboard],
  ] as const) {
    test.skipIf(!binary)(
      `a tmux ${kind} get-clipboard (${binary ?? "SKIPPED: none on this machine; set DECKTERM_TEST_TMUX"}) started with the helper's sequence answers no clipboard read`,
      async () => {
        const [starting] = runCases([
          { kind: "spawn", argv: [...SPAWN, ...NEW_SESSION], server_up: false },
        ]);
        const dir = mkdtempSync(join(tmpdir().length > 60 ? "/tmp" : tmpdir(), "dkp3c-"));
        const sock = join(dir, "s.sock");
        const env = { HOME: dir, PATH: `${dirname(binary!)}:/usr/bin:/bin`, LANG: "C.UTF-8" };
        const tmux = (args: string[]) =>
          Bun.spawnSync([binary!, "-S", sock, ...args], { env, stdout: "pipe", stderr: "pipe" });
        try {
          const args = starting!.argv!.slice(3).map((a) => (a === "/tmp" ? dir : a));
          const started = tmux(args);
          expect(new TextDecoder().decode(started.stderr)).toBe("");
          expect(started.exitCode).toBe(0);
          const clip = tmux(["show-options", "-sv", "set-clipboard"]).stdout.toString().trim();
          expect(clip).toBe(kind === "with" ? "on" : "external");
          const { reply, buffer } = await probeClipboardRead({ binary: binary!, socket: sock, dir, env });
          expect(reply).toBe("");
          expect(buffer).toBe(kind === "with" ? PROBE_SECRET : "");
        } finally {
          // Every shell gets `exit`; a server with no session ends by itself.
          const panes = tmux(["list-panes", "-a", "-F", "#{pane_id}"]).stdout.toString().split("\n");
          for (const pane of panes) if (pane) tmux(["send-keys", "-t", pane, "exit", "Enter"]);
          const deadline = Date.now() + 5_000;
          while (Date.now() < deadline && tmux(["list-sessions"]).exitCode === 0) await Bun.sleep(100);
          rmSync(dir, { recursive: true, force: true });
        }
      },
    );
  }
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

  test("verify-server argv carries the uid only, and a bad uid never reaches sudo", () => {
    expect(buildVerifyServerArgv("/b", 1003)).toEqual([
      "sudo", "-n", "/b", "verify-server", "--uid", "1003",
    ]);
    for (const uid of [0, -1, 1.5, 2147483648, Number.NaN]) {
      expect(() => buildVerifyServerArgv("/b", uid)).toThrow();
    }
  });

  test("the answer must echo the uid, carry true/false/null facts, and a true proof needs every fact true", () => {
    const good = JSON.stringify(PROVEN_ANSWER) + "\n";
    expect(parseVerifyServerOutput(good, 1003)).toEqual({
      scopeActive: true,
      serverProven: true,
      listenerPid: 4242,
      processUidMatches: true,
      processInScope: true,
      recordPresent: true,
      recordBootMatches: true,
      processIsRecorded: true,
    });
    const cannotTell = { ...PROVEN_ANSWER, process_in_scope: null, server_proven: null };
    expect(parseVerifyServerOutput(JSON.stringify(cannotTell), 1003)).toMatchObject({
      serverProven: null,
      processInScope: null,
    });
    for (const body of [
      "",
      "ok",
      "[]",
      JSON.stringify({ ...PROVEN_ANSWER, uid: 1004 }),
      JSON.stringify({ ...PROVEN_ANSWER, scope_active: null }),
      JSON.stringify({ ...PROVEN_ANSWER, server_proven: "true" }),
      JSON.stringify({ ...PROVEN_ANSWER, listener_pid: "4242" }),
      JSON.stringify({ ...PROVEN_ANSWER, listener_pid: 0 }),
      // A proof that is true while a fact is not.
      JSON.stringify({ ...PROVEN_ANSWER, record_boot_matches: null }),
      JSON.stringify({ ...PROVEN_ANSWER, process_is_recorded: false }),
      JSON.stringify({ ...PROVEN_ANSWER, listener_pid: null }),
      JSON.stringify({ ...PROVEN_ANSWER, scope_active: false }),
      // The old answer shape (pid echoed, three facts only).
      '{"pid":4242,"process_in_scope":true,"process_uid_matches":true,"scope_active":true,"uid":1003}',
      "Traceback (most recent call last):",
    ]) {
      expect(parseVerifyServerOutput(body, 1003)).toBeNull();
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
    const good = JSON.stringify(PROVEN_ANSWER);
    expect(await brokerVerifyServer(1003, env, 5000, runner(0, good))).toMatchObject({
      serverProven: true,
    });
    expect(seen[0]).toEqual(["sudo", "-n", "/x/broker", "verify-server", "--uid", "1003", "timeout=5000"]);
    expect(await brokerVerifyServer(1003, env, 5000, runner(71, ""))).toBeNull();
    expect(await brokerVerifyServer(1003, env, 5000, runner(null, ""))).toBeNull();
    expect(await brokerVerifyServer(1003, env, 5000, runner(2, "usage"))).toBeNull();
    expect(await brokerVerifyServer(1003, env, 5000, runner(0, "ok"))).toBeNull();
    seen.length = 0;
    expect(await brokerVerifyServer(0, env, 5000, runner(0, good))).toBeNull();
    expect(seen).toHaveLength(0);
  });

  test("the time limit ends the wait even when a child keeps stdout open (A6)", async () => {
    // The stand-in leaves a background child holding stdout, then exits or
    // keeps running: killing the parent alone never ends the read.
    for (const script of ["sleep 3 & exit 0", "sleep 3 & sleep 3"]) {
      const started = Date.now();
      const result = await runBrokerCommand(["sh", "-c", script], 300);
      const elapsed = Date.now() - started;
      expect({ script, code: result.code }).toEqual({ script, code: null });
      expect(elapsed).toBeLessThan(1500);
    }
    // A command that finishes in time gives its code and output.
    expect(await runBrokerCommand(["sh", "-c", "printf ok; exit 3"], 2000)).toEqual({
      code: 3,
      stdout: "ok",
    });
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
      "scope_state(",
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
      "-N",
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

describe("tmux never starts a server on its own (A3)", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const base = [
    "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
    "--gid", "1003", "--cwd", "/tmp", "--profile", "tmux", "--",
  ];
  const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
  const requests: string[][] = [
    NEW_SESSION,
    ["start-server"],
    ["attach-session", "-t", SESSION],
    ["has-session", "-t", SESSION],
    ["kill-session", "-t", SESSION],
    ["list-sessions", "-F", "#{session_name}"],
    ["list-clients", "-F", "#{client_name}", "-t", SESSION],
    ["capture-pane", "-p", "-t", SESSION],
    ["copy-mode", "-e", "-t", SESSION],
    ["send-keys", "-X", "-N", "3", "-t", SESSION, "scroll-up"],
    ["resize-window", "-t", SESSION, "-x", "80", "-y", "24"],
    ["resize-pane", "-t", SESSION, "-x", "80", "-y", "24"],
    ["set-option", "-t", SESSION, "status", "off"],
    ["display-message", "-t", SESSION, "-p", "#{pane_pipe}"],
    ["pipe-pane", "-o", "-t", SESSION],
    ["kill-server"],
  ];

  test("a stand-in tmux sees -N on every request except the controlled start", () => {
    const up = runCases(
      requests.map((args) => ({ kind: "spawn", standin: true, server_up: true, argv: [...base, ...args] })),
    );
    for (const [i, r] of up.entries()) {
      const label = requests[i]!.join(" ");
      expect({ label, error: r.error, runs: r.tmux_runs!.length }).toEqual({ label, error: null, runs: 1 });
      const run = r.tmux_runs![0]!;
      expect({ label, head: run.slice(0, 2) }).toEqual({ label, head: ["-N", "-S"] });
    }
    // The controlled start (no server yet): no -N, the fixed chain first.
    const [start, startServer] = runCases([
      { kind: "spawn", standin: true, server_up: false, argv: [...base, ...NEW_SESSION] },
      { kind: "spawn", standin: true, server_up: false, argv: [...base, "start-server"] },
    ]);
    for (const r of [start!, startServer!]) {
      expect(r.error).toBeNull();
      expect(r.unit).toBe("deckterm-tmuxsrv-1003.scope");
      const run = r.tmux_runs![0]!;
      expect(run[0]).toBe("-S");
      expect(run).not.toContain("-N");
      expect(run[2]).toBe("start-server");
      expect(r.recorded).toEqual(["deckterm-tmuxsrv-1003.scope"]);
      expect(r.locks).toBe(1);
    }
  });

  test("a create that finds no server goes through the controlled start, under the lock", () => {
    const [redo, joined, other, blocked, unknown, unknownProbe, unrecorded, windingDown, neverKnown] = runCases([
      // -N refuses (no server), nobody listens, the old scope goes away.
      { kind: "spawn", standin: true, tmux_rc: [1, 0], scope: [true, true, false],
        probe: [["none", null]], argv: [...base, ...NEW_SESSION] },
      // the server is there: one -N run, no retry, no record
      { kind: "spawn", standin: true, tmux_rc: [0], scope: [true], argv: [...base, ...NEW_SESSION] },
      // -N failed for another reason (a listener answers): no retry
      { kind: "spawn", standin: true, tmux_rc: [1], scope: [true],
        probe: [["found", [4242, 1003]]], argv: [...base, ...NEW_SESSION] },
      // no listener, but the scope stays active: refused, nothing started
      { kind: "spawn", standin: true, tmux_rc: [1], scope: [true],
        probe: [["none", null]], argv: [...base, ...NEW_SESSION] },
      // systemd cannot tell: refused before tmux runs
      { kind: "spawn", standin: true, scope: [null], argv: [...base, ...NEW_SESSION] },
      // the probe cannot tell: no retry
      { kind: "spawn", standin: true, tmux_rc: [1], scope: [true],
        probe: [[null, null]], argv: [...base, ...NEW_SESSION] },
      // the controlled start worked but its server cannot be recorded
      { kind: "spawn", standin: true, tmux_rc: [0], scope: [false], record_ok: false,
        argv: [...base, ...NEW_SESSION] },
      // the old scope is on its way down ("cannot tell" for a moment), then
      // proven gone: waited out, then the controlled start
      { kind: "spawn", standin: true, tmux_rc: [1, 0], scope: [true, null, null, false],
        probe: [["none", null]], argv: [...base, ...NEW_SESSION] },
      // "cannot tell" for the whole wait: refused, nothing started
      { kind: "spawn", standin: true, tmux_rc: [1], scope: [true, null],
        probe: [["none", null]], argv: [...base, ...NEW_SESSION] },
    ]);
    expect(redo!.error).toBeNull();
    expect(redo!.value).toBe(0);
    expect(redo!.tmux_runs!.map((run) => run[0])).toEqual(["-N", "-S"]);
    expect(redo!.attempts!.map((a) => a.unit)).toEqual([
      expect.stringMatching(/^deckterm-deckterm_ptest_[a-z0-9-]+-[0-9a-f]{8}\.scope$/),
      "deckterm-tmuxsrv-1003.scope",
    ]);
    expect(redo!.tmux_runs![1]![2]).toBe("start-server");
    expect(redo!.recorded).toEqual(["deckterm-tmuxsrv-1003.scope"]);
    expect(redo!.locks).toBe(1);

    expect(joined!.value).toBe(0);
    expect(joined!.tmux_runs).toHaveLength(1);
    expect(joined!.recorded).toEqual([]);
    expect(joined!.probes).toBe(0);

    expect(other!.value).toBe(1);
    expect(other!.tmux_runs).toHaveLength(1);
    expect(other!.recorded).toEqual([]);

    expect(blocked!.code).toBe(71);
    expect(blocked!.stderr).toContain("server_gone_scope_active");
    expect(blocked!.tmux_runs).toHaveLength(1);

    expect(unknown!.code).toBe(71);
    expect(unknown!.stderr).toContain("server_state_unknown");
    expect(unknown!.tmux_runs).toHaveLength(0);

    expect(unknownProbe!.value).toBe(1);
    expect(unknownProbe!.tmux_runs).toHaveLength(1);

    expect(unrecorded!.code).toBe(71);
    expect(unrecorded!.stderr).toContain("server_record_failed");

    expect(windingDown!.error).toBeNull();
    expect(windingDown!.value).toBe(0);
    expect(windingDown!.recorded).toEqual(["deckterm-tmuxsrv-1003.scope"]);

    expect(neverKnown!.code).toBe(71);
    expect(neverKnown!.stderr).toContain("server_state_unknown");
    expect(neverKnown!.tmux_runs).toHaveLength(1);
  });
});

describe("folder names reach tmux literally (A4)", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const NAME = "a#(touch PWNED)b#{l:work}c#d #";

  test("every # of the -c folder and of the pipe command is doubled", () => {
    const [built, pipe] = runCases([
      {
        kind: "tmux",
        sub: "new-session",
        operands: ["-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/ignored"],
        cwd: "/srv/" + NAME,
      },
      {
        kind: "spawn",
        server_up: true,
        cfg: { capture_helper: "/opt/deck#term/capture" },
        argv: [
          "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
          "--gid", "1003", "--cwd", "/tmp", "--profile", "tmux", "--",
          "pipe-pane", "-o", "-t", SESSION,
        ],
      },
    ]);
    expect(built!.value).toEqual([
      "new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24",
      "-c", "/srv/a##(touch PWNED)b##{l:work}c##d ##", "/bin/sh",
    ]);
    expect(pipe!.argv!.at(-1)).toBe(`/opt/deck##term/capture ${SESSION}`);
  });

  const TMUX = Bun.which("tmux");
  test.skipIf(!TMUX)(
    "a real tmux started by the broker's argv opens the folder literally and runs nothing",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "dkp3l-"));
      const folder = join(dir, NAME);
      mkdirSync(folder);
      const [starting] = runCases([
        {
          kind: "spawn",
          server_up: false,
          argv: [
            "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
            "--gid", "1003", "--cwd", folder, "--profile", "tmux", "--",
            "new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", folder,
          ],
        },
      ]);
      const sock = join(dir, "s.sock");
      const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
      const tmux = (args: string[]) =>
        Bun.spawnSync([TMUX!, "-S", sock, ...args], { env, cwd: dir, stdout: "pipe", stderr: "pipe" });
      try {
        const started = tmux(starting!.argv!.slice(3));
        expect(new TextDecoder().decode(started.stderr)).toBe("");
        expect(started.exitCode).toBe(0);
        const shown = tmux(["display-message", "-p", "-t", SESSION, "#{pane_current_path}"]);
        expect(new TextDecoder().decode(shown.stdout)).toBe(folder + "\n");
        Bun.sleepSync(300);
        expect(existsSync(join(dir, "PWNED"))).toBe(false);
      } finally {
        tmux(["kill-server"]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

describe("scopes stop quickly, and an unprovable start is undone (A7, A8)", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const STOP = ["--property=TimeoutStopSec=3", "--property=SendSIGHUP=yes"];
  const exec = (profile: string, args: string[], verb = "exec") => [
    verb, "--session", SESSION, "--username", "alice", "--uid", "1003",
    "--gid", "1003", "--cwd", "/tmp", "--profile", profile, "--", ...args,
  ];
  const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
  const props = (cmd: string[]) => cmd.slice(0, cmd.indexOf("--")).filter((a) => a.startsWith("--property="));

  test("both unit kinds start with a 3 s stop timeout and SIGHUP, after the profile's own properties", () => {
    const [server, raw, joined, configured] = runCases([
      // the per-uid tmux server scope (controlled start)
      { kind: "spawn", server_up: false, argv: exec("tmux", NEW_SESSION) },
      // the per-session unit of the raw backend (a PTY shell)
      { kind: "spawn", server_up: true, argv: exec("pty", [], "spawn") },
      // a tmux request joining a running server
      { kind: "spawn", server_up: true, argv: exec("tmux", ["has-session", "-t", SESSION]) },
      // a profile that tries to set its own stop timeout cannot loosen it
      {
        kind: "spawn",
        server_up: false,
        cfg: {
          profiles: {
            tmux: {
              kind: "tmux",
              tmux_path: "/usr/bin/tmux",
              properties: { TimeoutStopSec: "90", SendSIGHUP: "no", MemoryMax: "4G" },
            },
          },
        },
        argv: exec("tmux", NEW_SESSION),
      },
    ]);
    expect(server!.error).toBeNull();
    const serverCmd = server!.cmds as string[][];
    expect(serverCmd).toHaveLength(1);
    expect(serverCmd[0]).toContain("--unit=deckterm-tmuxsrv-1003.scope");
    expect(props(serverCmd[0]!)).toEqual(STOP);
    const rawCmd = (raw!.cmds as string[][])[0]!;
    expect(rawCmd).toContain(`--unit=deckterm-${SESSION}.scope`);
    expect(props(rawCmd)).toEqual(STOP);
    expect(props((joined!.cmds as string[][])[0]!)).toEqual(STOP);
    expect(props((configured!.cmds as string[][])[0]!)).toEqual([
      "--property=TimeoutStopSec=90",
      "--property=SendSIGHUP=no",
      "--property=MemoryMax=4G",
      ...STOP,
    ]);
    // KillMode keeps systemd's default (the whole control group).
    for (const r of [server!, raw!, joined!, configured!]) {
      expect((r.cmds as string[][]).flat().some((a) => a.includes("KillMode"))).toBe(false);
    }
  });

  test("recording fails: the scope just started is stopped under the lock, then 71; recording works: no stop", () => {
    const [undone, undoFailed, recorded] = runCases([
      { kind: "spawn", server_up: false, record_ok: false, argv: exec("tmux", NEW_SESSION) },
      { kind: "spawn", server_up: false, record_ok: false, systemctl_rc: 1, argv: exec("tmux", NEW_SESSION) },
      { kind: "spawn", server_up: false, record_ok: true, argv: exec("tmux", NEW_SESSION) },
    ]);
    expect(undone!.code).toBe(71);
    expect(undone!.locks).toBe(1);
    expect(undone!.systemctl_runs).toEqual([["stop", "deckterm-tmuxsrv-1003.scope"]]);
    expect(undone!.stderr).toContain("server_record_failed");
    expect(undone!.stderr).toContain("the start was undone");

    expect(undoFailed!.code).toBe(71);
    expect(undoFailed!.systemctl_runs).toEqual([["stop", "deckterm-tmuxsrv-1003.scope"]]);
    expect(undoFailed!.stderr).toContain("undoing the start failed: systemctl stop exited 1");

    expect(recorded!.code).toBeNull();
    expect(recorded!.value).toBe(0);
    expect(recorded!.systemctl_runs).toEqual([]);
  });
});

describe("B1 to B3", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
  const exec = (args: string[]) => [
    "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
    "--gid", "1003", "--cwd", "/tmp", "--profile", "tmux", "--", ...args,
  ];

  test("B1: a record that cannot be written counts as not recorded: the start is undone, then 71", () => {
    const [readonly, writable, blocked] = runCases([
      { kind: "spawn", server_up: false, real_record: "readonly", argv: exec(NEW_SESSION) },
      { kind: "spawn", server_up: false, real_record: "writable", argv: exec(NEW_SESSION) },
      { kind: "controlled", blocker: true },
    ]);
    expect(readonly!.error).toBeNull();
    expect(readonly!.code).toBe(71);
    expect(readonly!.systemctl_runs).toEqual([["stop", "deckterm-tmuxsrv-1003.scope"]]);
    expect(readonly!.stderr).toContain("the start was undone");
    expect(readonly!.stderr).not.toContain("Traceback");
    expect(readonly!.registry_after).toEqual([]);
    // The same path with a writable folder records and stops nothing.
    expect(writable!.value).toBe(0);
    expect(writable!.systemctl_runs).toEqual([]);
    expect(writable!.registry_after).toEqual(["tmuxsrv-1003.json"]);
    // A failure after the temporary file was written leaves no file behind.
    expect(blocked!.error).toBeNull();
    expect(blocked!.value).toBe(false);
    expect(blocked!.registry_after).toEqual(["tmuxsrv-1003.json"]);
  });

  test("B2: kill --tmux-server removes the record before systemctl stop runs", () => {
    const [r] = runCases([{ kind: "kill_order" }]);
    const v = r!.value as Record<string, unknown>;
    expect(r!.error).toBeNull();
    expect(v.before).toEqual(["tmuxsrv-1003.json"]);
    expect(v.runs).toEqual([["stop", "deckterm-tmuxsrv-1003.scope"]]);
    // What the registry folder held at the moment stop was called.
    expect(v.seen_at_stop).toEqual([[]]);
    expect(v.after).toEqual([]);
  });

  test("B3: a home reached through a link is followed; inside it nothing is", () => {
    const [linkhome, linkdeckterm, nohome, homefile] = runCases(
      ["linkhome", "linkdeckterm", "nohome", "homefile"].map((variant) => ({
        kind: "probe_real",
        variant,
      })),
    );
    expect(linkhome!.error).toBeNull();
    expect(linkhome!.value).toEqual(["found", linkhome!.self]);
    expect(linkdeckterm!.value).toEqual([null, null]);
    expect(nohome!.value).toEqual(["none", null]);
    expect(homefile!.value).toEqual([null, null]);
  });
});

// --- Hardening H1-1: a failed controlled start never leaves a server ---------

describe("hardening H1-1: a controlled start that fails is undone under the lock", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const NEW_SESSION = ["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/tmp"];
  const exec = (args: string[]) => [
    "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
    "--gid", "1003", "--cwd", "/tmp", "--profile", "tmux", "--", ...args,
  ];
  const STOP = [["stop", "deckterm-tmuxsrv-1003.scope"]];

  test("the start fails with the unit still active, or its state unknown: stopped, nothing recorded, a failure", () => {
    const [active, unknown, signalled] = runCases([
      // scope_state: before the start (no server), then after the failure
      { kind: "spawn", server_up: false, run_rc: 1, scope: [false, true], argv: exec(NEW_SESSION) },
      { kind: "spawn", server_up: false, run_rc: 1, scope: [false, null], argv: exec(NEW_SESSION) },
      // the tmux client was killed by a signal after the server was made
      { kind: "spawn", server_up: false, run_rc: 137, scope: [false, true], argv: exec(NEW_SESSION) },
    ]);
    for (const [r, rc] of [[active!, 1], [unknown!, 1], [signalled!, 137]] as const) {
      expect(r.error).toBeNull();
      expect(r.locks).toBe(1);
      expect(r.systemctl_runs).toEqual(STOP);
      expect(r.recorded).toEqual([]);
      expect(r.code ?? r.value).toBe(rc);
      expect(r.stderr).toContain("server_start_failed");
      expect(r.stderr).toContain("the start was undone");
    }
  });

  test("a stop that fails after a failed start is a refusal (71) that says the server may still run", () => {
    const [r] = runCases([
      { kind: "spawn", server_up: false, run_rc: 1, scope: [false, true], systemctl_rc: 1, argv: exec(NEW_SESSION) },
    ]);
    expect(r!.error).toBeNull();
    expect(r!.code).toBe(71);
    expect(r!.systemctl_runs).toEqual(STOP);
    expect(r!.stderr).toContain("undoing the start failed");
  });

  test("the redo after a vanished server fails too: the same undo", () => {
    // -N refuses (no server), nobody listens, the old scope goes away, the
    // controlled start then fails with its unit active.
    const [r] = runCases([
      { kind: "spawn", run_rc: [1, 1], scope: [true, false, true],
        probe: [["none", null]], argv: exec(NEW_SESSION) },
    ]);
    expect(r!.error).toBeNull();
    expect(r!.attempts!.map((a) => a.unit).at(-1)).toBe("deckterm-tmuxsrv-1003.scope");
    expect(r!.systemctl_runs).toEqual(STOP);
    expect(r!.recorded).toEqual([]);
    expect(r!.stderr).toContain("server_start_failed");
  });
});

// --- Hardening H1-5: the pipe-pane command is also time-expanded ------------

describe("hardening H1-5: every % of the pipe command is doubled, the -c folder keeps its %", () => {
  const SESSION = "deckterm_ptest_abc12345-0000-0000-0000-000000000000";
  const pipeCase = (helper: string) => ({
    kind: "spawn",
    server_up: true,
    cfg: { capture_helper: helper },
    argv: [
      "exec", "--session", SESSION, "--username", "alice", "--uid", "1003",
      "--gid", "1003", "--cwd", "/tmp", "--profile", "tmux", "--",
      "pipe-pane", "-o", "-t", SESSION,
    ],
  });

  test("the built pipe command doubles % and #; new-session -c doubles only #", () => {
    const [pipe, folder] = runCases([
      pipeCase("/opt/deck%Y#term/cap%%ture"),
      {
        kind: "tmux",
        sub: "new-session",
        operands: ["-d", "-s", SESSION, "-x", "80", "-y", "24", "-c", "/ignored"],
        cwd: "/srv/50%off#1",
      },
    ]);
    expect(pipe!.error).toBeNull();
    expect(pipe!.argv!.at(-1)).toBe(`/opt/deck%%Y##term/cap%%%%ture ${SESSION}`);
    expect(folder!.value).toEqual([
      "new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24",
      "-c", "/srv/50%off##1", "/bin/sh",
    ]);
  });

  const TMUX = Bun.which("tmux");
  test.skipIf(!TMUX)(
    "a real tmux runs the helper from a folder whose name holds %Y and #",
    () => {
      const dir = mkdtempSync(join(tmpdir(), "dkp3h-"));
      const helperDir = join(dir, "a%Yb#c");
      mkdirSync(helperDir);
      const helper = join(helperDir, "capture");
      const marker = join(dir, "ran");
      require("node:fs").writeFileSync(helper, `#!/bin/sh\necho "$1" > '${marker}'\n`);
      require("node:fs").chmodSync(helper, 0o755);
      const [pipe] = runCases([pipeCase(helper)]);
      const sock = join(dir, "s.sock");
      const env = { HOME: dir, PATH: process.env.PATH ?? "/usr/bin:/bin", LANG: "C.UTF-8" };
      const tmux = (args: string[]) =>
        Bun.spawnSync([TMUX!, "-S", sock, ...args], { env, cwd: dir, stdout: "pipe", stderr: "pipe" });
      try {
        expect(tmux(["new-session", "-d", "-s", SESSION, "-x", "80", "-y", "24"]).exitCode).toBe(0);
        // The broker's pipe-pane request as built (after tmux -N -S <socket>).
        const args = pipe!.argv!.slice(4);
        expect(args.slice(0, 4)).toEqual(["pipe-pane", "-o", "-t", SESSION]);
        const piped = tmux(args);
        expect(new TextDecoder().decode(piped.stderr)).toBe("");
        expect(piped.exitCode).toBe(0);
        let ran = "";
        for (let i = 0; i < 40 && !ran; i++) {
          Bun.sleepSync(50);
          ran = existsSync(marker) ? readFileSync(marker, "utf8") : "";
        }
        expect(ran).toBe(`${SESSION}\n`);
      } finally {
        tmux(["kill-server"]);
        rmSync(dir, { recursive: true, force: true });
      }
    },
  );
});

// --- Hardening H1 round 3 (review G1): uid-idle, protocol 3 -------------------

describe("hardening H1 round 3: uid-idle", () => {
  test("the verb is listed in the broker's header, and its code is read-only (no signal, stop, write or command line)", () => {
    expect(SOURCE.slice(0, SOURCE.indexOf("import argparse"))).toContain("uid-idle --uid <n>");
    const body = ["count_uid_processes", "do_uid_idle"].map(functionBody).join("\n");
    expect({
      acts: /os\.kill|killpg|signal\.|execv|systemd_run|"stop"|unlink|write_drop_record|cmdline|"w"/.test(body),
    }).toEqual({ acts: false });
    expect(functionBody("count_uid_processes")).toContain('"status"');
  });

  test("the client asks with a checked uid and reads only a clear 0 as idle", async () => {
    expect(buildUidIdleArgv("/x/broker", 1003)).toEqual([
      "sudo", "-n", "/x/broker", "uid-idle", "--uid", "1003",
    ]);
    expect(() => buildUidIdleArgv("/x/broker", 0)).toThrow();
    expect(() => buildUidIdleArgv("/x/broker", 1.5)).toThrow();
    const env = { DECKTERM_BROKER_PATH: "/x/broker", NODE_ENV: "test" };
    const answer = (code: number | null, stdout = "") => async () => ({ code, stdout });
    expect(await brokerUidIdle(1003, env, 1000, answer(0, '{"processes":0,"uid":1003}\n'))).toEqual({
      idle: true,
      processes: 0,
      refusal: null,
    });
    // A clear "processes exist", with the count.
    expect(await brokerUidIdle(1003, env, 1000, answer(71, '{"processes":3,"uid":1003}\n'))).toEqual({
      idle: false,
      processes: 3,
      refusal: null,
    });
    // No clear answer: not idle, no count, and the class of the refusal.
    const unclear: Array<[ReturnType<typeof answer>, string]> = [
      [answer(71), "cannot_tell"],
      [answer(71, '{"processes":3,"uid":1004}\n'), "cannot_tell"],
      [answer(null), "timeout"],
      [answer(2, "usage"), "unknown_request"],
      [answer(1), "exit_1"],
    ];
    for (const [run, refusal] of unclear) {
      expect(await brokerUidIdle(1003, env, 1000, run)).toEqual({ idle: false, processes: null, refusal });
    }
    expect(await brokerUidIdle(0, env, 1000, answer(0))).toEqual({
      idle: false,
      processes: null,
      refusal: "bad_uid",
    });
  });
});
