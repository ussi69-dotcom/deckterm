import { expect, test } from "bun:test";
import { resolve } from "node:path";

/**
 * ensure_socket_dirs runs as root and creates ~/.deckterm and ~/.deckterm/tmux
 * inside a home the mapped user can write. These cases load the broker script
 * with Python's SourceFileLoader (no root, no sudo) against a temporary home
 * owned by the test user and check that the function creates, adopts or refuses
 * the folders as specified, and that a folder replaced by a link right after it
 * is created never lets the ownership or mode change reach the link's target.
 */
const BROKER = resolve(import.meta.dir, "../scripts/broker/deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, io, json, os, shutil, stat, sys, tempfile

b = importlib.machinery.SourceFileLoader("deckterm_broker", sys.argv[1]).load_module()
work = tempfile.mkdtemp(prefix="dk-sockdirs-")
b._CONFIG = {"log_path": os.path.join(work, "broker.log")}
os.umask(0o022)


class Pw:
    def __init__(self, home, uid=None):
        self.pw_dir = home
        self.pw_uid = os.getuid() if uid is None else uid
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
    component, replace it with a symlink to target. Works for both a by-path
    and a dir_fd-relative mkdir."""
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
        b.ensure_socket_dirs(pw)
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

home = new_home("race-dir")
real_mkdir = os.mkdir


def swap_for_filled_dir(path, mode=0o777, *, dir_fd=None):
    real_mkdir(path, mode, dir_fd=dir_fd)
    if os.path.basename(os.fspath(path)) == ".deckterm":
        os.rmdir(path, dir_fd=dir_fd)
        real_mkdir(path, 0o755, dir_fd=dir_fd)
        fd = os.open(path, os.O_RDONLY | os.O_DIRECTORY, dir_fd=dir_fd)
        try:
            os.fchmod(fd, 0o755)
            os.close(os.open("kept", os.O_WRONLY | os.O_CREAT, 0o600, dir_fd=fd))
        finally:
            os.close(fd)


os.mkdir = swap_for_filled_dir
try:
    r = run(Pw(home))
finally:
    os.mkdir = real_mkdir
r["base"] = dir_state(os.path.join(home, ".deckterm"))
results["race-dir"] = r

home = new_home("planted")
outside = os.path.join(work, "planted", "outside")
os.mkdir(outside, 0o755)
os.chmod(outside, 0o755)
os.symlink(outside, os.path.join(home, ".deckterm"))
r = run(Pw(home))
r["outside"] = mode_of(outside)
results["planted"] = r

home = new_home("planted-tmux")
os.mkdir(os.path.join(home, ".deckterm"), 0o700)
outside = os.path.join(work, "planted-tmux", "outside")
os.mkdir(outside, 0o755)
os.chmod(outside, 0o755)
os.symlink(outside, os.path.join(home, ".deckterm", "tmux"))
r = run(Pw(home))
r["outside"] = mode_of(outside)
results["planted-tmux"] = r

home = new_home("wrong-mode")
os.mkdir(os.path.join(home, ".deckterm"))
os.chmod(os.path.join(home, ".deckterm"), 0o755)
r = run(Pw(home))
r["base"] = dir_state(os.path.join(home, ".deckterm"))
results["wrong-mode"] = r

home = new_home("foreign-home")
r = run(Pw(home, uid=os.getuid() + 1))
r["base"] = dir_state(os.path.join(home, ".deckterm"))
results["foreign-home"] = r

shutil.rmtree(work, ignore_errors=True)
print(json.dumps(results))
`;

type CaseResult = {
  exit: number | null;
  error: string | null;
  stderr: string;
  sentinel?: number;
  outside?: number;
  base?: { dir: boolean; link: boolean; mode: number; own: boolean } | null;
  tmux?: { dir: boolean; link: boolean; mode: number; own: boolean } | null;
};

function runDriver(): Record<string, CaseResult> {
  const proc = Bun.spawnSync(["python3", "-c", DRIVER, BROKER], {
    stdout: "pipe",
    stderr: "pipe",
  });
  const stdout = new TextDecoder().decode(proc.stdout);
  if (proc.exitCode !== 0) {
    throw new Error(
      `driver failed (${proc.exitCode}): ${new TextDecoder().decode(proc.stderr)}`,
    );
  }
  return JSON.parse(stdout);
}

const results = runDriver();
const refusedUnsafe = (r: CaseResult) => {
  expect(r.error).toBeNull();
  expect(r.exit).toBe(71);
  expect(r.stderr).toContain("socket_path_unsafe");
};

test("creates both socket folders 0700, owned by the mapped user", () => {
  const r = results.fresh;
  expect(r.error).toBeNull();
  expect(r.exit).toBeNull();
  expect(r.base).toEqual({ dir: true, link: false, mode: 0o700, own: true });
  expect(r.tmux).toEqual({ dir: true, link: false, mode: 0o700, own: true });
});

test("adopts an existing safe pair unchanged", () => {
  const r = results.existing;
  expect(r.error).toBeNull();
  expect(r.exit).toBeNull();
  expect(r.base).toEqual({ dir: true, link: false, mode: 0o700, own: true });
  expect(r.tmux).toEqual({ dir: true, link: false, mode: 0o700, own: true });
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

test("a ~/.deckterm replaced right after creation by a folder that is not empty is refused and left as it was", () => {
  const r = results["race-dir"];
  refusedUnsafe(r);
  expect(r.stderr).toContain("replaced after create");
  expect(r.base?.mode).toBe(0o755);
});

test("a link planted beforehand at ~/.deckterm is refused", () => {
  const r = results.planted;
  refusedUnsafe(r);
  expect(r.outside).toBe(0o755);
});

test("a link planted beforehand at ~/.deckterm/tmux is refused", () => {
  const r = results["planted-tmux"];
  refusedUnsafe(r);
  expect(r.outside).toBe(0o755);
});

test("an existing folder with another mode is refused and left as it was", () => {
  const r = results["wrong-mode"];
  refusedUnsafe(r);
  expect(r.base?.mode).toBe(0o755);
});

test("a home not owned by the mapped user is refused before anything is created", () => {
  const r = results["foreign-home"];
  refusedUnsafe(r);
  expect(r.base).toBeNull();
});
