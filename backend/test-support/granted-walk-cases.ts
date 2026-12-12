import { chmodSync, lstatSync, mkdirSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { resolveTrustedPath, type TrustedWalkStat } from "../services/trusted-path";

/**
 * One table of folder layouts and expected answers for the two trusted walks
 * of isolation plan slice I14 (design 5.13): the root helper's
 * resolve_granted_path (Python, by descriptors) and the server's
 * resolveTrustedPath (TypeScript, by names). The two must never disagree.
 * Every path is spelled from the walk's start (a temporary folder owned by
 * the test's account, standing in for "/": the real /tmp is world-writable).
 */

export const NOBODY = 2147483646; // a uid that owns nothing here

/** Answer of either walk, reduced to what both can say. */
export type WalkAnswer =
  | { ok: true; path: string }
  | { ok: false; reason: "cwd_link_untrusted" | "cwd_unsafe" };

export type WalkCase = {
  name: string;
  paths: string[];
  /** "me": the test's own uid; "nobody": a uid that owns nothing. */
  trusted?: "me" | "nobody";
  /** A link (spelled from the start) whose owner the walk is told is nobody. */
  fakeOwnerNobody?: string;
  expect: WalkAnswer[];
  /** Needs a folder this account cannot enter: meaningless as root. */
  notAsRoot?: boolean;
};

/** The layout every case walks, built under \`base\` (mode 0755, ours). */
export function buildWalkLayout(base: string): void {
  const dir = (rel: string, mode = 0o755) => {
    const p = join(base, rel);
    mkdirSync(p, { recursive: true });
    chmodSync(p, mode);
  };
  chmodSync(base, 0o755);
  dir("data/home/p/work");
  dir("data/other");
  // A linked "home", as on a server whose /home points at a data volume.
  symlinkSync("data/home", join(base, "home"));
  symlinkSync("/data/home/p/work", join(base, "abs"));
  symlinkSync("../../other", join(base, "data", "home", "p", "up"));
  // Folders others may write, holding links, and a trusted folder below one.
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
  // A name on the way that is a file.
  dir("f");
  writeFileSync(join(base, "f", "plain.txt"), "x");
  // A name the walk may not open (only when the test does not run as root).
  dir("closed/inner");
  chmodSync(join(base, "closed"), 0o000);
}

/** Give "closed" its permissions back so the layout can be removed. */
export function openWalkLayout(base: string): void {
  try {
    chmodSync(join(base, "closed"), 0o755);
  } catch {
    // already gone
  }
}

const untrusted = { ok: false, reason: "cwd_link_untrusted" } as const;
const unsafe = { ok: false, reason: "cwd_unsafe" } as const;

export const WALK_CASES: WalkCase[] = [
  { name: "a path without a link comes back as given", paths: ["/data/home/p/work"], expect: [{ ok: true, path: "/data/home/p/work" }] },
  { name: "a link in a trusted chain is followed (relative target)", paths: ["/home/p/work"], expect: [{ ok: true, path: "/data/home/p/work" }] },
  { name: "an absolute target starts again at the walk's start", paths: ["/abs"], expect: [{ ok: true, path: "/data/home/p/work" }] },
  { name: "a relative target with .. steps back to the folder walked before", paths: ["/data/home/p/up"], expect: [{ ok: true, path: "/data/other" }] },
  { name: "a link in a world- or group-writable folder is refused", paths: ["/shared/w", "/groupw/w"], expect: [untrusted, untrusted] },
  { name: "a link below a folder others may write is refused, though its own folder is trusted", paths: ["/shared/sub/w"], expect: [untrusted] },
  { name: "a folder others may write without a link on the path is not refused", paths: ["/shared/sub"], expect: [{ ok: true, path: "/shared/sub" }] },
  { name: "stepping back out of an untrusted folder restores the trust of the folder stepped back to", paths: ["/shared/../t/l"], expect: [{ ok: true, path: "/data/home/p/work" }] },
  { name: "a link owned by an account that is not trusted is refused", paths: ["/home/p/work"], fakeOwnerNobody: "/home", expect: [untrusted] },
  { name: "with no trusted owner at all, a link is refused and a plain path still works", paths: ["/home/p/work", "/data/home/p/work"], trusted: "nobody", expect: [untrusted, { ok: true, path: "/data/home/p/work" }] },
  { name: "a loop of links is refused after 40 links", paths: ["/l1"], expect: [unsafe] },
  { name: "a link to the start resolves to /", paths: ["/toroot"], expect: [{ ok: true, path: "/" }] },
  { name: "a missing name stops the walk; the rest is kept as given, without . or ..", paths: ["/data/nope/x", "/home/p/missing/y", "/data/nope/../x"], expect: [{ ok: true, path: "/data/nope/x" }, { ok: true, path: "/data/home/p/missing/y" }, unsafe] },
  { name: "a file on the way stops the walk like a missing name", paths: ["/f/plain.txt/x"], expect: [{ ok: true, path: "/f/plain.txt/x" }] },
  { name: "a name the walk may not open stops it the same way", paths: ["/closed/inner/deeper"], expect: [{ ok: true, path: "/closed/inner/deeper" }], notAsRoot: true },
];

const BROKER = join(import.meta.dir, "..", "..", "scripts", "broker", "deckterm-broker");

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
        out.append({"ok": False, "reason": str(exc).split(":")[0]})
sys.stdout.write(json.dumps(out))
`;

function trustedUids(c: WalkCase): number[] {
  return c.trusted === "nobody" ? [NOBODY] : [process.getuid!()];
}

/** The root helper's walk (Python) on one case. */
export function runBrokerWalk(base: string, c: WalkCase): WalkAnswer[] {
  const proc = Bun.spawnSync(["python3", "-I", "-c", DRIVER], {
    stdin: Buffer.from(
      JSON.stringify({
        paths: c.paths,
        start: base,
        trusted: trustedUids(c),
        fake_owner: c.fakeOwnerNobody ? { [join(base, c.fakeOwnerNobody)]: NOBODY } : {},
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
    throw new Error(`driver failed: ${new TextDecoder().decode(proc.stderr)} :: ${out}`);
  }
}

/** The server's walk (TypeScript) on one case. */
export function runServerWalk(base: string, c: WalkCase): WalkAnswer[] {
  const fake = c.fakeOwnerNobody ? join(base, c.fakeOwnerNobody) : null;
  const lstat = (p: string): TrustedWalkStat => {
    const st = lstatSync(p);
    if (fake === null || p !== fake) return st;
    return Object.assign(Object.create(Object.getPrototypeOf(st)), st, { uid: NOBODY });
  };
  return c.paths.map((path) => {
    const walk = resolveTrustedPath(path, { trustedUids: trustedUids(c), start: base, lstat });
    if (walk.kind === "resolved") return { ok: true, path: walk.path };
    return { ok: false, reason: walk.kind === "untrusted_link" ? "cwd_link_untrusted" : "cwd_unsafe" };
  });
}
