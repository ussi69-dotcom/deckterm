import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The environment the broker (scripts/broker/deckterm-broker, the root helper
 * that starts every process of a person under their own Unix account) builds
 * for the program it starts. Pure: the broker file is loaded into one Python
 * process with its privileged steps replaced (identity check, drop record,
 * exec), so no root and no installed broker are needed.
 *
 * Isolation plan slice I14 (design 5.13):
 * - the file helper gets the granted folder twice, as the server named it and
 *   as the broker resolved it, so a granted folder whose own path goes through
 *   a link can be opened; no other program gets either value;
 * - git runs with LC_ALL=C whatever language broker.json configures, because
 *   the server reads two of git's messages letter for letter
 *   (gitNoWorkTreeMessage in backend/git-readonly.ts); search already did.
 *
 * Fix round 1: git, search and the file helper get the granted folder through
 * the broker's trusted walk (resolve_granted_path). The real /tmp is world-
 * writable, so no link below it could ever be followed; the driver therefore
 * starts the walk at a temporary folder of this account (GRANTED_WALK_START)
 * and names every folder from there, and the person is this account.
 */

const BROKER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, json, sys
b = importlib.machinery.SourceFileLoader('b', ${JSON.stringify(BROKER)}).load_module()
import os

class Refused(Exception):
    pass

class Started(Exception):
    pass

def die(reason, code=71):
    raise Refused(reason)
b.die = die

class Pw:
    def __init__(self, name, uid, gid):
        self.pw_name = name
        self.pw_uid = uid
        self.pw_gid = gid
        self.pw_dir = "/nonexistent-home"
        self.pw_shell = "/bin/bash"

seen = {}
def record(cfg, session, unit, pw, gid, groups, cwd, argv, env, nofile, extra=None):
    seen["cwd"] = cwd
    seen["env"] = env
    seen["extra"] = extra or {}
    return "0" * 32
b.write_drop_record = record
b.gc_stale_units = lambda cfg: None
b.resolve_and_check_identity = lambda cfg, name, uid, gid: (Pw(name, uid, gid), [gid])
b.assemble_argv = lambda *a, **k: ["/bin/true"]
b._log = lambda **fields: None
def started(path, argv):
    raise Started()
b.os.execv = started

req = json.load(sys.stdin)
b.GRANTED_WALK_START = req["start"]
me = str(os.getuid())
cfg = {
    "lang": req["lang"],
    "profiles": {
        "fs": {"kind": "exec_stdin", "exec_path": "/bin/true"},
        "git": {"kind": "git"},
        "search": {"kind": "search"},
        "pty": {"kind": "pty"},
    },
}
out = {}
for profile in ("fs", "git", "search", "pty"):
    seen.clear()
    args = b.build_parser().parse_args([
        "exec", "--session", "fs0123456789", "--username", "someone",
        "--uid", me, "--gid", me, "--cwd", req["cwd"],
        "--profile", profile,
    ])
    try:
        b.do_spawn(cfg, args, True)
        out[profile] = {"error": "returned without starting"}
    except Started:
        out[profile] = {"cwd": seen["cwd"], "env": seen["env"], "extra": seen["extra"]}
    except Refused as exc:
        out[profile] = {"error": str(exc)}

pw = Pw("someone", 1500, 1500)
out["git_env"] = b.build_git_env({"lang": req["lang"]}, pw, req["cwd"])
sys.stdout.write(json.dumps(out))
`;

type Spawned = {
  cwd?: string;
  env?: Record<string, string | undefined>;
  extra?: Record<string, unknown>;
  error?: string;
};

function runDriver(cwd: string, lang: string): Record<string, Spawned> & {
  git_env: Record<string, string>;
} {
  const proc = Bun.spawnSync(["python3", "-I", "-c", DRIVER], {
    stdin: Buffer.from(JSON.stringify({ cwd, lang, start: base }), "utf8"),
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

let base = "";
// Both spelled from the walk's start (base), as the broker spells them from /.
let granted = "";
let real = "";

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "deckterm-broker-env-"));
  chmodSync(base, 0o755);
  mkdirSync(join(base, "data", "home", "person", "work"), { recursive: true });
  // A link made by the owner of a folder nobody else may write: trusted.
  symlinkSync("data/home", join(base, "home"));
  granted = "/home/person/work";
  real = realpathSync(join(base, granted)).slice(realpathSync(base).length);
  // A folder others may write, holding a link to the same place.
  mkdirSync(join(base, "shared"));
  chmodSync(join(base, "shared"), 0o777);
  symlinkSync("../data/home/person/work", join(base, "shared", "work"));
});

afterAll(() => {
  rmSync(base, { recursive: true, force: true });
});

describe("the file helper learns the broker's resolution of the granted folder", () => {
  test("the fs profile records both spellings, and its folder is the resolved one", () => {
    const out = runDriver(granted, "C.UTF-8");
    expect(out.fs!.error).toBeUndefined();
    expect(out.fs!.cwd).toBe(real);
    expect(out.fs!.env!.DECKTERM_FS_ROOT_GIVEN).toBe(granted);
    expect(out.fs!.env!.DECKTERM_FS_ROOT_REAL).toBe(real);
  });

  test("no other profile gets either value", () => {
    const out = runDriver(granted, "C.UTF-8");
    for (const profile of ["git", "search", "pty"]) {
      const spawned = out[profile]!;
      expect({ profile, error: spawned.error }).toEqual({ profile, error: undefined });
      expect({
        profile,
        given: spawned.env!.DECKTERM_FS_ROOT_GIVEN,
        real: spawned.env!.DECKTERM_FS_ROOT_REAL,
      }).toEqual({ profile, given: undefined, real: undefined });
    }
  });
});

describe("git and search under the broker speak English", () => {
  test("git's environment pins LC_ALL=C whatever language broker.json sets", () => {
    const out = runDriver(granted, "de_DE.UTF-8");
    // The configured language stays for everything else.
    expect(out.git_env.LANG).toBe("de_DE.UTF-8");
    expect(out.git_env.LC_ALL).toBe("C");
    expect(out.git!.env!.LC_ALL).toBe("C");
  });

  test("search keeps LC_ALL=C", () => {
    const out = runDriver(granted, "de_DE.UTF-8");
    expect(out.search!.env!.LC_ALL).toBe("C");
  });
});

describe("fix round 1: whose link is it", () => {
  test("a link another account could change is refused for the file helper, git and search before anything starts", () => {
    const out = runDriver("/shared/work", "C.UTF-8");
    for (const profile of ["fs", "git", "search"]) {
      expect({ profile, error: out[profile]!.error }).toEqual({
        profile,
        error: expect.stringContaining("cwd_link_untrusted"),
      });
      expect(out[profile]!.cwd).toBeUndefined();
    }
  });

  test("a terminal's start folder keeps realpath: the same path is not refused for pty", () => {
    const out = runDriver("/shared/work", "C.UTF-8");
    expect(out.pty!.error).toBeUndefined();
  });

  test("a granted folder that does not exist keeps the spelling realpath gave it", () => {
    // Today's answer stays the same in kind: the folder goes on as given and
    // the person's own walk (or chdir) after the drop fails on it.
    const out = runDriver("/data/missing/work", "C.UTF-8");
    expect(out.fs!.cwd).toBe("/data/missing/work");
    expect(out.fs!.env!.DECKTERM_FS_ROOT_REAL).toBe("/data/missing/work");
    expect(out.git!.extra!.root_abs).toBe("/data/missing/work");
    expect(out.search!.extra!.root_abs).toBe("/data/missing/work");
  });
});
