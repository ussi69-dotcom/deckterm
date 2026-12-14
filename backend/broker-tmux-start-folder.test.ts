import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Which folder the root helper (scripts/broker/deckterm-broker) runs a tmux
 * command from. The first tmux command for a person starts that person's own
 * tmux server, which lives for days and keeps the folder it was started in as
 * its own working folder. tmux 3.8 changes into a new pane's -c folder only
 * when it can read its own working folder, so a server started in a project
 * folder that is removed later starts every later pane in the removed folder.
 * The helper therefore runs every tmux command from "/" (the pane still gets
 * its folder through new-session -c), and only new-session first enters the
 * folder as the person, the check that the person may start a shell there.
 * The other tmux commands take no folder, so a removed start folder can no
 * longer make attaching to, asking about or ending a session fail.
 *
 * The broker is loaded into one Python process with its root-only steps
 * replaced (identity lookup, systemd scope, drop-record file, setuid, the
 * cgroup proof) and execve replaced by a stand-in that reports the folder and
 * the argv, so no root, no installed broker and no tmux are needed. Both
 * stages run as they do for real: do_spawn writes the drop record, do_drop
 * reads it and changes folder before the exec.
 */

const BROKER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, json, os, pwd, sys
b = importlib.machinery.SourceFileLoader("b", sys.argv[1]).load_module()

class Refused(Exception):
    pass

class Started(Exception):
    pass

class Execed(Exception):
    def __init__(self, cwd, argv):
        self.cwd = cwd
        self.argv = argv

def die(reason, code=71):
    raise Refused(reason)
b.die = die

req = json.load(sys.stdin)
me = pwd.getpwuid(os.getuid())

class Pw:
    pw_name = me.pw_name
    pw_uid = os.getuid()
    pw_gid = os.getgid()
    pw_dir = req["home"]
    pw_shell = "/bin/bash"
    pw_gecos = ""

class FakePwd:
    @staticmethod
    def getpwnam(name):
        return Pw()

state = {}
def record(cfg, session, unit, pw, gid, groups, cwd, argv, env, nofile, extra=None):
    rec = {"session": session, "unit": unit, "uid": pw.pw_uid, "gid": gid,
           "groups": groups, "username": pw.pw_name, "cwd": cwd, "argv": argv,
           "env": env, "nofile": nofile}
    rec.update(extra or {})
    state["record"] = rec
    return "0" * 32

def started(*a, **k):
    raise Started()

def execed(path, argv, env):
    raise Execed(os.getcwd(), argv)

b.gc_stale_units = lambda cfg: None
b.resolve_and_check_identity = lambda cfg, n, u, g: (Pw(), [os.getgid()])
b._log = lambda **fields: None
b.server_start_lock = lambda cfg, uid: None
b.provision_capture_dir = lambda cfg, s, uid: None
b.assert_socket_dirs_safe = lambda pw: None
b.assert_socket_type_safe = lambda path: None
b.write_drop_record = record
b.systemd_run_scope = lambda cfg, unit, profile, token, person=None: ["scope", unit]
b.run_scope_command = started
b.os.execv = started
# __drop: the privilege drop itself needs root; everything after it is real.
b.read_consume_drop_record = lambda cfg, token: state["record"]
b.cgroup_path_components = lambda text: {state["record"]["unit"]}
b.pwd = FakePwd
b.os.setgroups = lambda groups: None
b.os.setgid = lambda gid: None
b.os.setuid = lambda uid: None
b.assert_dropped_identity = lambda uid, gid, groups: None
b.ensure_socket_dirs_as_user = lambda pw: None
b.os.closerange = lambda lo, hi: None
b.os.execve = execed

cfg = {"namespace": "dk-start-folder",
       "profiles": {"tmux": {"kind": "tmux", "tmux_path": "/usr/bin/tmux"},
                    "pty": {"kind": "pty"}}}
out = []
for case in req["cases"]:
    state.clear()
    b.scope_state = lambda cfg, unit, up=case.get("server_up", False): up
    args = b.build_parser().parse_args(
        ["exec", "--session", case.get("session", "deckterm_sf_one"),
         "--username", me.pw_name, "--uid", str(os.getuid()),
         "--gid", str(os.getgid()), "--cwd", case["cwd"],
         "--profile", case.get("profile", "tmux"), "--"] + case.get("args", []))
    result = {}
    try:
        b.do_spawn(cfg, args, True)
        result["error"] = "do_spawn returned without starting"
    except Started:
        rec = state["record"]
        result["cwd_mode"] = rec.get("cwd_mode")
        os.chdir(req["neutral"])
        try:
            b.do_drop(cfg, "0" * 32)
            result["error"] = "do_drop returned without exec"
        except Execed as exc:
            result["exec_cwd"] = exc.cwd
            result["argv"] = exc.argv
        except Refused as exc:
            result["refused_in_drop"] = str(exc)
    except Refused as exc:
        result["refused_in_spawn"] = str(exc)
    out.append(result)
sys.stdout.write(json.dumps(out))
`;

type Case = {
  cwd: string;
  args?: string[];
  profile?: string;
  server_up?: boolean;
  session?: string;
};
type Result = {
  cwd_mode?: string;
  exec_cwd?: string;
  argv?: string[];
  refused_in_drop?: string;
  refused_in_spawn?: string;
  error?: string;
};

let base = "";
let project = "";
let removed = "";
let locked = "";

function run(cases: Case[]): Result[] {
  const proc = Bun.spawnSync(["python3", "-I", "-c", DRIVER, BROKER], {
    stdin: Buffer.from(
      JSON.stringify({ cases, home: join(base, "home"), neutral: base }),
      "utf8",
    ),
    stdout: "pipe",
    stderr: "pipe",
  });
  const out = new TextDecoder().decode(proc.stdout);
  try {
    return JSON.parse(out);
  } catch {
    throw new Error(
      `driver failed: ${new TextDecoder().decode(proc.stderr)} :: ${out}`,
    );
  }
}

function one(c: Case): Result {
  return run([c])[0]!;
}

const S = "deckterm_sf_one";

beforeAll(() => {
  base = realpathSync(mkdtempSync(join(tmpdir(), "dk-start-folder-")));
  mkdirSync(join(base, "home"), { mode: 0o700 });
  project = join(base, "project");
  mkdirSync(project);
  // Named as a folder that existed when the session started and is gone now.
  removed = join(base, "removed-task-folder");
  locked = join(base, "locked");
  mkdirSync(locked);
  chmodSync(locked, 0o000);
});

afterAll(() => {
  chmodSync(locked, 0o755);
  rmSync(base, { recursive: true, force: true });
});

describe("the tmux profile runs every tmux command from /", () => {
  test("the server-starting new-session: entered as the person, then run from /, with the folder as -c", () => {
    const r = one({
      cwd: project,
      args: ["new-session", "-d", "-s", S, "-x", "80", "-y", "24", "-c", project],
    });
    expect(r.refused_in_spawn).toBeUndefined();
    expect(r.refused_in_drop).toBeUndefined();
    expect(r.exec_cwd).toBe("/");
    // The server-starting argv: no -N, the fixed start-up commands, then the
    // request with the folder as -c.
    expect(r.argv).not.toContain("-N");
    expect(r.argv).toContain("start-server");
    const at = r.argv!.indexOf("-c");
    expect(r.argv!.slice(at, at + 2)).toEqual(["-c", project]);
  });

  test("a new-session that joins a running server: also run from /", () => {
    const r = one({
      cwd: project,
      server_up: true,
      args: ["new-session", "-d", "-s", S, "-x", "80", "-y", "24", "-c", project],
    });
    expect(r.exec_cwd).toBe("/");
    expect(r.argv).toContain("-N");
    expect(r.argv).not.toContain("start-server");
  });

  test("an ordinary command in an existing folder: run from /", () => {
    const r = one({ cwd: project, args: ["has-session", "-t", S] });
    expect(r.refused_in_drop).toBeUndefined();
    expect(r.exec_cwd).toBe("/");
    expect(r.argv!.slice(-3)).toEqual(["has-session", "-t", S]);
  });

  test("the record says how __drop treats the folder: checked for new-session only", () => {
    const [created, asked] = run([
      { cwd: project, args: ["new-session", "-d", "-s", S, "-c", project] },
      { cwd: project, args: ["list-sessions"] },
    ]);
    expect(created!.cwd_mode).toBe("tmux_check_then_root");
    expect(asked!.cwd_mode).toBe("tmux_root");
  });
});

describe("a start folder that was removed no longer breaks the commands that need no folder", () => {
  // The server passes a session's start folder (or its pane's folder after a
  // restart) as --cwd for every tmux command of that session
  // (BrokeredTmuxBackend.cwdFor). Before this fix, __drop's chdir into a
  // removed folder failed and the command died with exit 71.
  const commands: string[][] = [
    ["attach-session", "-t", S],
    ["has-session", "-t", S],
    ["list-sessions", "-F", "#{session_name}"],
    ["capture-pane", "-p", "-t", S],
    ["send-keys", "-X", "-N", "3", "-t", S, "scroll-up"],
    ["pipe-pane", "-o", "-t", S],
  ];
  for (const args of commands) {
    test(`${args[0]} still runs, from /`, () => {
      const r = one({ cwd: removed, args });
      expect(r.refused_in_spawn).toBeUndefined();
      expect(r.refused_in_drop).toBeUndefined();
      expect(r.exec_cwd).toBe("/");
    });
  }
});

describe("the folder check as the person stays for new-session", () => {
  test("a folder the person cannot enter is refused before tmux runs", () => {
    if (process.getuid?.() === 0) return; // root enters any folder
    const r = one({
      cwd: locked,
      args: ["new-session", "-d", "-s", S, "-c", locked],
    });
    expect(r.exec_cwd).toBeUndefined();
    expect(r.refused_in_drop).toContain("failed as user");
  });

  test("a folder that does not exist is refused for new-session", () => {
    const r = one({ cwd: removed, args: ["new-session", "-d", "-s", S, "-c", removed] });
    expect(r.exec_cwd).toBeUndefined();
    expect(r.refused_in_drop).toContain("failed as user");
  });

  test("unchanged: a raw terminal (pty profile) starts its shell in the folder", () => {
    const r = one({ cwd: project, profile: "pty" });
    expect(r.exec_cwd).toBe(project);
    expect(r.cwd_mode ?? null).toBeNull();
  });
});
