import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";

/**
 * The tmux socket folders ~/.deckterm and ~/.deckterm/tmux live in a home the
 * mapped user can write, so the broker must never create or re-own them as
 * root. The root stage only flags the drop record; the drop stage creates and
 * verifies them as the user, after the privilege drop
 * (ensure_socket_dirs_as_user). The behavioural cases load the broker with
 * Python's SourceFileLoader (no root, no sudo) against a temporary home owned
 * by the test user; the static cases read the script's source.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, shutil, stat, sys, tempfile

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
work = tempfile.mkdtemp(prefix="dk-sockdirs-")
b._CONFIG = {"log_path": os.path.join(work, "broker.log")}
os.umask(0o022)


class Pw:
    def __init__(self, home):
        self.pw_dir = home
        self.pw_uid = os.getuid()
        self.pw_gid = os.getgid()
        self.pw_name = "dktest"


def mode_of(path):
    return stat.S_IMODE(os.lstat(path).st_mode)


def new_home(name):
    home = os.path.join(work, name, "home")
    os.makedirs(home)
    os.chmod(home, 0o700)
    return home


def new_sentinel(name):
    path = os.path.join(work, name, "sentinel")
    with open(path, "w") as fh:
        fh.write("outside the home\n")
    os.chmod(path, 0o644)
    return path


def swap_after_mkdir(component, target):
    """Wrap os.mkdir: right after the real call creates the folder named
    component, replace it with a symlink to target."""
    real_mkdir = os.mkdir

    def wrapped(path, mode=0o777, *, dir_fd=None):
        real_mkdir(path, mode, dir_fd=dir_fd)
        if os.path.basename(os.fspath(path)) == component:
            os.rmdir(path, dir_fd=dir_fd)
            os.symlink(target, path, dir_fd=dir_fd)

    os.mkdir = wrapped
    return real_mkdir


def run(pw):
    err = io.StringIO()
    old_err, sys.stderr = sys.stderr, err
    out = {"exit": None, "error": None}
    try:
        b.ensure_socket_dirs_as_user(pw)
    except SystemExit as exc:
        out["exit"] = exc.code
    except Exception as exc:
        out["error"] = type(exc).__name__
    finally:
        sys.stderr = old_err
    out["stderr"] = err.getvalue()
    return out


def dir_state(path):
    try:
        st = os.lstat(path)
    except OSError:
        return None
    return {"dir": stat.S_ISDIR(st.st_mode), "link": stat.S_ISLNK(st.st_mode),
            "mode": stat.S_IMODE(st.st_mode), "own": st.st_uid == os.getuid()}


results = {}

home = new_home("fresh")
r = run(Pw(home))
r["base"] = dir_state(os.path.join(home, ".deckterm"))
r["tmux"] = dir_state(os.path.join(home, ".deckterm", "tmux"))
results["fresh"] = r

home = new_home("existing")
os.mkdir(os.path.join(home, ".deckterm"), 0o700)
os.mkdir(os.path.join(home, ".deckterm", "tmux"), 0o700)
r = run(Pw(home))
r["base"] = dir_state(os.path.join(home, ".deckterm"))
r["tmux"] = dir_state(os.path.join(home, ".deckterm", "tmux"))
results["existing"] = r

for component in (".deckterm", "tmux"):
    name = "race-" + component.strip(".")
    home = new_home(name)
    sentinel = new_sentinel(name)
    if component == "tmux":
        os.mkdir(os.path.join(home, ".deckterm"), 0o700)
    real_mkdir = swap_after_mkdir(component, sentinel)
    try:
        r = run(Pw(home))
    finally:
        os.mkdir = real_mkdir
    r["sentinel"] = mode_of(sentinel)
    results[name] = r

home = new_home("planted")
outside = os.path.join(work, "planted", "outside")
os.mkdir(outside, 0o755)
os.chmod(outside, 0o755)
os.symlink(outside, os.path.join(home, ".deckterm"))
r = run(Pw(home))
r["outside"] = mode_of(outside)
r["outsideEmpty"] = os.listdir(outside) == []
results["planted"] = r

home = new_home("planted-tmux")
os.mkdir(os.path.join(home, ".deckterm"), 0o700)
outside = os.path.join(work, "planted-tmux", "outside")
os.mkdir(outside, 0o755)
os.chmod(outside, 0o755)
os.symlink(outside, os.path.join(home, ".deckterm", "tmux"))
r = run(Pw(home))
r["outside"] = mode_of(outside)
r["outsideEmpty"] = os.listdir(outside) == []
results["planted-tmux"] = r

home = new_home("wrong-mode")
os.mkdir(os.path.join(home, ".deckterm"))
os.chmod(os.path.join(home, ".deckterm"), 0o755)
r = run(Pw(home))
r["base"] = dir_state(os.path.join(home, ".deckterm"))
results["wrong-mode"] = r

shutil.rmtree(work, ignore_errors=True)
print(json.dumps(results))
`;

type DirState = { dir: boolean; link: boolean; mode: number; own: boolean } | null;
type CaseResult = {
  exit: number | null;
  error: string | null;
  stderr: string;
  sentinel?: number;
  outside?: number;
  outsideEmpty?: boolean;
  base?: DirState;
  tmux?: DirState;
};

function runDriver(): Record<string, CaseResult> {
  const proc = Bun.spawnSync(["python3", "-c", DRIVER, BROKER], {
    stdout: "pipe",
    stderr: "pipe",
  });
  if (proc.exitCode !== 0) {
    throw new Error(
      `driver failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return JSON.parse(new TextDecoder().decode(proc.stdout));
}

const results = runDriver();
const safeDir = { dir: true, link: false, mode: 0o700, own: true };
const refusedUnsafe = (r: CaseResult) => {
  expect(r.error).toBeNull();
  expect(r.exit).toBe(71);
  expect(r.stderr).toContain("socket_path_unsafe");
};

test("a fresh home gets both socket folders 0700, owned by the user", () => {
  const r = results.fresh;
  expect(r.error).toBeNull();
  expect(r.exit).toBeNull();
  expect(r.base).toEqual(safeDir);
  expect(r.tmux).toEqual(safeDir);
});

test("an existing safe pair is adopted unchanged", () => {
  const r = results.existing;
  expect(r.error).toBeNull();
  expect(r.exit).toBeNull();
  expect(r.base).toEqual(safeDir);
  expect(r.tmux).toEqual(safeDir);
});

test("a ~/.deckterm replaced by a link right after creation is refused; the target keeps its mode", () => {
  const r = results["race-deckterm"];
  expect(r.sentinel).toBe(0o644);
  refusedUnsafe(r);
});

test("a ~/.deckterm/tmux replaced by a link right after creation is refused; the target keeps its mode", () => {
  const r = results["race-tmux"];
  expect(r.sentinel).toBe(0o644);
  refusedUnsafe(r);
});

test("a link planted beforehand at ~/.deckterm is refused and its target is untouched", () => {
  const r = results.planted;
  refusedUnsafe(r);
  expect(r.outside).toBe(0o755);
  expect(r.outsideEmpty).toBe(true);
});

test("a link planted beforehand at ~/.deckterm/tmux is refused and its target is untouched", () => {
  const r = results["planted-tmux"];
  refusedUnsafe(r);
  expect(r.outside).toBe(0o755);
  expect(r.outsideEmpty).toBe(true);
});

test("an existing folder with another mode is refused and left as it was", () => {
  const r = results["wrong-mode"];
  refusedUnsafe(r);
  expect(r.base?.mode).toBe(0o755);
});

// Static: the root stage never creates or re-owns anything under the home.
const SOURCE = readFileSync(BROKER, "utf8");

function functionBody(name: string): string {
  const start = SOURCE.indexOf(`\ndef ${name}(`);
  expect(start).toBeGreaterThanOrEqual(0);
  const end = SOURCE.indexOf("\ndef ", start + 1);
  return SOURCE.slice(start, end === -1 ? undefined : end);
}

test("the root stage makes no socket folder and changes no owner or mode under the home", () => {
  // Booleans, so a failure names the rule rather than printing the source.
  const has = (re: RegExp, text = SOURCE) => re.test(text);
  // No path-based owner/mode change anywhere in the broker.
  expect({ "os.chown(": has(/\bos\.chown\(/) }).toEqual({ "os.chown(": false });
  expect({ "os.chmod(": has(/\bos\.chmod\(/) }).toEqual({ "os.chmod(": false });
  // The old root-stage creators are gone.
  expect({ "def ensure_socket_dirs(": has(/\ndef ensure_socket_dirs\(/) }).toEqual({
    "def ensure_socket_dirs(": false,
  });
  expect({ "def _socket_dir_at(": has(/\ndef _socket_dir_at\(/) }).toEqual({
    "def _socket_dir_at(": false,
  });
  // The root stage (do_spawn) neither creates folders nor calls the creator.
  const spawn = functionBody("do_spawn");
  expect({
    "do_spawn creates or re-owns": has(/mkdir|fchown|fchmod|ensure_socket_dirs\w*\(/, spawn),
  }).toEqual({ "do_spawn creates or re-owns": false });
  // fchown/fchmod remain only for the root-owned capture spool.
  const owners = new Set<string>();
  for (const m of SOURCE.matchAll(/\bos\.f?ch(own|mod)\(/g)) {
    const at = SOURCE.lastIndexOf("\ndef ", m.index);
    owners.add(SOURCE.slice(at + 5, SOURCE.indexOf("(", at)));
  }
  expect([...owners]).toEqual(["provision_capture_dir"]);
  // The creator runs only in __drop, after the post-drop identity assertion.
  const drop = functionBody("do_drop");
  const asserted = drop.indexOf("assert_dropped_identity(");
  const created = drop.indexOf("ensure_socket_dirs_as_user(");
  expect(asserted).toBeGreaterThan(0);
  expect(created).toBeGreaterThan(asserted);
});
