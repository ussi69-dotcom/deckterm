import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmodSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Isolation plan slice I14, fix round 1 (design 5.13): the broker resolves a
 * granted folder's own path for git, search and the file helper by its own
 * walk (resolve_granted_path in scripts/broker/deckterm-broker) instead of
 * os.path.realpath. It follows a link only when every folder walked so far is
 * trusted (owned by root or the person, not writable by group or others) and
 * the link itself is owned by root or the person; otherwise it refuses with
 * cwd_link_untrusted. A path without a link is never refused by this rule.
 *
 * Pure: the broker file is loaded into one Python process, die() raises. The
 * walk's start folder and the trusted owners are parameters, so a temporary
 * folder owned by this account stands in for "/" (the real /tmp is world-
 * writable and could never be trusted). The link-owner case replaces one
 * link's owner in fstat's answer, since a test cannot chown without root.
 */

const BROKER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-broker");

const DRIVER = String.raw`
import importlib.machinery, json, os, sys
b = importlib.machinery.SourceFileLoader('b', ${JSON.stringify(BROKER)}).load_module()

class Refused(Exception):
    pass

def die(reason, code=71):
    raise Refused(reason)
b.die = die

req = json.load(sys.stdin)
real_fstat = os.fstat
faked = {}
for path, uid in req.get("fake_owner", {}).items():
    st = os.lstat(path)
    faked[(st.st_dev, st.st_ino)] = uid

def fstat(fd):
    st = real_fstat(fd)
    uid = faked.get((st.st_dev, st.st_ino))
    if uid is None:
        return st
    fields = list(st)
    fields[4] = uid
    return os.stat_result(fields)
b.os.fstat = fstat

out = []
for path in req["paths"]:
    try:
        out.append({"ok": True, "path": b.resolve_granted_path(path, set(req["trusted"]), req["start"])})
    except Refused as exc:
        out.append({"ok": False, "reason": str(exc)})
sys.stdout.write(json.dumps(out))
`;

type Walk = { ok: boolean; path?: string; reason?: string };

function walk(
  paths: string[],
  opts: { trusted?: number[]; fakeOwner?: Record<string, number> } = {},
): Walk[] {
  const proc = Bun.spawnSync(["python3", "-I", "-c", DRIVER], {
    stdin: Buffer.from(
      JSON.stringify({
        paths,
        start: base,
        trusted: opts.trusted ?? [me],
        fake_owner: opts.fakeOwner ?? {},
      }),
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

const me = process.getuid!();
const NOBODY = 2147483646; // a uid that owns nothing here
let base = "";

function dir(rel: string, mode = 0o755) {
  const p = join(base, rel);
  mkdirSync(p, { recursive: true });
  chmodSync(p, mode);
  return p;
}

beforeAll(() => {
  base = mkdtempSync(join(tmpdir(), "deckterm-walk-"));
  chmodSync(base, 0o755);
  dir("data/home/p/work");
  dir("data/other");
  // A linked "home", as on a server whose /home points at a data volume.
  symlinkSync("data/home", join(base, "home"));
  symlinkSync("/data/home/p/work", join(base, "abs"));
  symlinkSync("../../other", join(base, "data", "home", "p", "up"));
  // A folder others may write, holding a link and a trusted subfolder with one.
  dir("shared", 0o777);
  symlinkSync("../data/home/p/work", join(base, "shared", "w"));
  dir("shared/sub");
  symlinkSync("../../data/home/p/work", join(base, "shared", "sub", "w"));
  dir("groupw", 0o775);
  symlinkSync("../data/home/p/work", join(base, "groupw", "w"));
  // A loop and a link to the start itself.
  symlinkSync("l2", join(base, "l1"));
  symlinkSync("l1", join(base, "l2"));
  symlinkSync("/", join(base, "toroot"));
  // A trusted folder with a link, reached after stepping back out of "shared".
  dir("t");
  symlinkSync("../data/home/p/work", join(base, "t", "l"));
  // A name the walk may not open (only when this test does not run as root).
  dir("closed/inner");
  chmodSync(join(base, "closed"), 0o000);
});

afterAll(() => {
  try {
    chmodSync(join(base, "closed"), 0o755);
  } catch {
    // already gone
  }
  rmSync(base, { recursive: true, force: true });
});

describe("resolve_granted_path: who may have put the link there", () => {
  test("a path without a link comes back as given", () => {
    expect(walk(["/data/home/p/work"])).toEqual([{ ok: true, path: "/data/home/p/work" }]);
  });

  test("a link in a trusted chain is followed (relative target)", () => {
    expect(walk(["/home/p/work"])).toEqual([{ ok: true, path: "/data/home/p/work" }]);
  });

  test("an absolute target starts again at the walk's start", () => {
    expect(walk(["/abs"])).toEqual([{ ok: true, path: "/data/home/p/work" }]);
  });

  test("a relative target with .. steps back to the folder walked before", () => {
    expect(walk(["/data/home/p/up"])).toEqual([{ ok: true, path: "/data/other" }]);
  });

  test("a link in a folder others may write is refused", () => {
    const [world, group] = walk(["/shared/w", "/groupw/w"]);
    expect(world).toEqual({ ok: false, reason: expect.stringContaining("cwd_link_untrusted") });
    expect(group).toEqual({ ok: false, reason: expect.stringContaining("cwd_link_untrusted") });
  });

  test("a link below a folder others may write is refused, though its own folder is trusted", () => {
    expect(walk(["/shared/sub/w"])).toEqual([
      { ok: false, reason: expect.stringContaining("cwd_link_untrusted") },
    ]);
  });

  test("a path through a folder others may write but without a link is not refused", () => {
    expect(walk(["/shared/sub"])).toEqual([{ ok: true, path: "/shared/sub" }]);
  });

  test("stepping back out of an untrusted folder restores the trust of the folder stepped back to", () => {
    expect(walk(["/shared/../t/l"])).toEqual([{ ok: true, path: "/data/home/p/work" }]);
  });

  test("a link owned by an account that is not trusted is refused", () => {
    expect(walk(["/home/p/work"], { fakeOwner: { [join(base, "home")]: NOBODY } })).toEqual([
      { ok: false, reason: expect.stringContaining("cwd_link_untrusted") },
    ]);
  });

  test("with no trusted owner at all, a link is refused and a plain path still works", () => {
    expect(walk(["/home/p/work", "/data/home/p/work"], { trusted: [NOBODY] })).toEqual([
      { ok: false, reason: expect.stringContaining("cwd_link_untrusted") },
      { ok: true, path: "/data/home/p/work" },
    ]);
  });

  test("a loop of links is refused after 40 links", () => {
    const [r] = walk(["/l1"]);
    expect(r!.ok).toBe(false);
    expect(r!.reason).toContain("cwd_unsafe");
    expect(r!.reason).toContain("40");
  });

  test("a link to / resolves to / (the root-owned rules after the walk refuse it)", () => {
    expect(walk(["/toroot"])).toEqual([{ ok: true, path: "/" }]);
  });

  test("a missing name stops the walk; the rest is kept as given, without . or ..", () => {
    expect(walk(["/data/nope/x", "/home/p/missing/y", "/data/nope/../x"])).toEqual([
      { ok: true, path: "/data/nope/x" },
      { ok: true, path: "/data/home/p/missing/y" },
      { ok: false, reason: expect.stringContaining("cwd_unsafe") },
    ]);
  });

  test.skipIf(me === 0)("a name the walk may not open stops it the same way", () => {
    expect(walk(["/closed/inner/deeper"])).toEqual([
      { ok: true, path: "/closed/inner/deeper" },
    ]);
  });
});
