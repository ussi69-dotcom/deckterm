import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  readlink,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ALLOWED_ROOTS_SETTING,
  type AllowedRoot,
  GRANTED_ROOTS_SETTING,
  followPathWay,
  forbiddenRootDetail,
  isLexicallyWithinRoots,
  rejectedPathMayBeMissing,
} from "./forbidden-root";

describe("forbiddenRootDetail", () => {
  test("terminal cwd outside the allowed roots names the path, the setting and the fix", () => {
    const out = forbiddenRootDetail({
      path: "/srv/elsewhere",
      subject: "terminal",
    });
    expect(out.path).toBe("/srv/elsewhere");
    expect(out.setting).toBe(ALLOWED_ROOTS_SETTING);
    expect(ALLOWED_ROOTS_SETTING).toBe("ALLOWED_FILE_ROOTS");
    expect(out.message).toContain('"/srv/elsewhere"');
    expect(out.message).toContain("ALLOWED_FILE_ROOTS");
    expect(out.message).toContain("terminal");
    expect(out.hint).toContain("ALLOWED_FILE_ROOTS");
    expect(out.hint.toLowerCase()).toContain("restart");
    // The full message carries the fix too, so a client that only shows
    // `message` still tells the user what to do.
    expect(out.message.endsWith(out.hint)).toBe(true);
  });

  test("file paths that may simply be missing say so instead of blaming the roots", () => {
    const out = forbiddenRootDetail({
      path: "/home/u/proj/gone.txt",
      subject: "path",
      mayBeMissing: true,
    });
    expect(out.message).toContain('"/home/u/proj/gone.txt"');
    expect(out.message).toContain("does not exist");
    expect(out.message).toContain("ALLOWED_FILE_ROOTS");
  });

  test("search and task project roots get their own lead-in", () => {
    expect(
      forbiddenRootDetail({ path: "/opt/x", subject: "search" }).message,
    ).toContain('Cannot search "/opt/x"');
    expect(
      forbiddenRootDetail({ path: "/opt/x", subject: "project" }).message,
    ).toContain('project root "/opt/x"');
  });

  test("granted-roots scope points at an admin grant, not the server env", () => {
    const out = forbiddenRootDetail({
      path: "/home/bob",
      subject: "path",
      scope: "granted",
    });
    expect(out.setting).toBe(GRANTED_ROOTS_SETTING);
    expect(out.message).toContain('"/home/bob"');
    expect(out.message).not.toContain("ALLOWED_FILE_ROOTS");
    expect(out.hint.toLowerCase()).toContain("admin");
    expect(out.hint).toContain("Settings, Users");
    expect(out.hint).not.toMatch(/\bSetup\b/);
  });

  test("a missing or non-string path still explains without naming a value", () => {
    const out = forbiddenRootDetail({ path: undefined, subject: "terminal" });
    expect(out.path).toBe(null);
    expect(out.message).not.toContain('""');
    expect(out.message).toContain("ALLOWED_FILE_ROOTS");
    expect(forbiddenRootDetail({ path: 42, subject: "path" }).path).toBe(null);
  });

  test("echoed paths are stripped of control characters and bounded", () => {
    const out = forbiddenRootDetail({
      path: "/tmp/a\u0000b\nc\u001b[31m",
      subject: "path",
    });
    expect(out.path).toBe("/tmp/abc[31m");
    const long = "/x".repeat(1000);
    const bounded = forbiddenRootDetail({ path: long, subject: "path" });
    expect(bounded.path!.length).toBeLessThanOrEqual(513);
    expect(bounded.path!.endsWith("…")).toBe(true);
  });
});

describe("rejectedPathMayBeMissing", () => {
  const roots = ["/home/u", "/srv/data"];

  function statSpy(existing: string[]) {
    const calls: string[] = [];
    const stat = async (path: string) => {
      calls.push(path);
      if (!existing.includes(path)) throw new Error("ENOENT");
    };
    return { calls, stat };
  }

  test("lexical containment honours segment boundaries and normalises ..", () => {
    expect(isLexicallyWithinRoots("/home/u", roots)).toBe(true);
    expect(isLexicallyWithinRoots("/home/u/a/b", roots)).toBe(true);
    expect(isLexicallyWithinRoots("/home/user2/x", roots)).toBe(false);
    expect(isLexicallyWithinRoots("/home/u/../other/x", roots)).toBe(false);
    expect(isLexicallyWithinRoots("/etc/passwd", roots)).toBe(false);
    expect(isLexicallyWithinRoots("/x", ["/"])).toBe(true);
  });

  test("outside the roots it never stats, so existence is not an oracle", async () => {
    const { calls, stat } = statSpy(["/etc/passwd"]);
    // Missing and existing outside paths give the SAME answer.
    expect(
      await rejectedPathMayBeMissing("/home/other/.ssh/id_ed25519", roots, stat),
    ).toBe(false);
    expect(await rejectedPathMayBeMissing("/etc/passwd", roots, stat)).toBe(
      false,
    );
    expect(
      await rejectedPathMayBeMissing("/home/u/../other/nope", roots, stat),
    ).toBe(false);
    expect(calls).toEqual([]);
  });

  test("inside a root, a missing path may be missing; an existing one (symlink escape) is not", async () => {
    const { calls, stat } = statSpy(["/home/u/link-out"]);
    expect(await rejectedPathMayBeMissing("/home/u/gone.txt", roots, stat)).toBe(
      true,
    );
    expect(await rejectedPathMayBeMissing("/home/u/link-out", roots, stat)).toBe(
      false,
    );
    expect(calls).toEqual(["/home/u/gone.txt", "/home/u/link-out"]);
  });

  test("an empty or non-string path is never reported as missing", async () => {
    const { calls, stat } = statSpy([]);
    expect(await rejectedPathMayBeMissing("", roots, stat)).toBe(false);
    expect(
      await rejectedPathMayBeMissing(undefined as unknown as string, roots, stat),
    ).toBe(false);
    expect(calls).toEqual([]);
  });
});

// What the walker below rests on, asked of the real file system through the
// Bun this checkout names: a change here breaks the walker's answers.
describe("what the file system says of links and of names that are not UTF-8", () => {
  let dir = "";
  // The name that is the one byte 0xFF, which is no UTF-8.
  const oddName = Buffer.from([0xff]);
  const inDir = (name: Buffer) => Buffer.concat([Buffer.from(`${dir}/`), name]);
  const codeOf = (path: string) =>
    readlink(path, { encoding: "buffer" }).then(
      () => "a link",
      (err: { code?: string }) => err.code,
    );

  beforeAll(async () => {
    dir = await realpath(await mkdtemp(join(tmpdir(), "way-")));
    await writeFile(join(dir, "file"), "file");
    await mkdir(join(dir, "folder"));
    await writeFile(inDir(oddName), "odd");
    await symlink(oddName, join(dir, "link"));
  });
  afterAll(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  test("reading a link fails with a code of its own for each thing that is no link", async () => {
    expect(await codeOf(join(dir, "file"))).toBe("EINVAL");
    expect(await codeOf(join(dir, "folder"))).toBe("EINVAL");
    expect(await codeOf(join(dir, "gone"))).toBe("ENOENT");
    expect(await codeOf(join(dir, "file", "below"))).toBe("ENOTDIR");
    expect(await codeOf(join(dir, "link"))).toBe("a link");
  });

  test("a path of raw bytes makes a name of raw bytes, and a link's target is read as bytes", async () => {
    const names = await readdir(dir, { encoding: "buffer" });
    expect(names.some((name) => Buffer.from(name).equals(oddName))).toBe(true);
    expect(await readFile(inDir(oddName), "utf8")).toBe("odd");
    const target = await readlink(join(dir, "link"), { encoding: "buffer" });
    expect(Buffer.from(target).equals(oddName)).toBe(true);
  });

  test("realpath gives such a name back as another name", async () => {
    expect(await realpath(join(dir, "link"))).toBe(join(dir, "\ufffd"));
  });
});

describe("followPathWay", () => {
  const plainRoot: AllowedRoot[] = [{ configured: "/r", real: "/r" }];

  // A file system of links (path to target), of things that are no links, and
  // of places that cannot be looked at. Any other name is not there. A look
  // at a place that is not strictly inside a real root fails the test.
  async function follow(
    path: string,
    disk: {
      links?: Record<string, string | Buffer>;
      there?: string[];
      fails?: Record<string, string>;
    } = {},
    roots = plainRoot,
  ) {
    const reads: string[] = [];
    const strayed: string[] = [];
    const way = await followPathWay(path, roots, async (place) => {
      reads.push(place);
      if (!roots.some(({ real }) => place.startsWith(real === "/" ? "/" : `${real}/`)))
        strayed.push(place);
      const target = disk.links?.[place];
      if (target !== undefined) return Buffer.from(target as string);
      const code = disk.there?.includes(place)
        ? "EINVAL"
        : (disk.fails?.[place] ?? "ENOENT");
      throw Object.assign(new Error(code), { code });
    });
    expect(strayed).toEqual([]);
    return { way, reads };
  }
  const leaves = { kind: "leaves" } as const;
  const unknown = { kind: "unknown" } as const;
  const at = (path: string, there = true) =>
    ({ kind: "place", path, there }) as const;

  test("a path without links is its own place, there or not", async () => {
    const there = ["/r/a", "/r/a/b"];
    expect(await follow("/r", { there })).toEqual({ way: at("/r"), reads: [] });
    expect(await follow("/r/a/b", { there })).toEqual({
      way: at("/r/a/b"),
      reads: ["/r/a", "/r/a/b"],
    });
    expect((await follow("/r/a/../a/./b/", { there })).way).toEqual(at("/r/a/b"));
    // After a name that is not there nothing more is read.
    expect(await follow("/r/new/deep/x.txt", { there })).toEqual({
      way: at("/r/new/deep/x.txt", false),
      reads: ["/r/new"],
    });
    expect((await follow("/r/..draft", { there })).way).toEqual(at("/r/..draft", false));
  });

  test("a path outside the roots leaves, and nothing is read", async () => {
    for (const path of ["/", "/o", "/o/probe", "/rr", "/r/../o"]) {
      expect(await follow(path)).toEqual({ way: leaves, reads: [] });
    }
    expect(await follow("/r/a", {}, [])).toEqual({ way: leaves, reads: [] });
  });

  test("a link that leads outside leaves, wherever it would end, and only the link is read", async () => {
    for (const target of [
      "/o/probe",
      "../o/probe",
      "/o/probe/",
      "/o/probe/../../r",
      "../o/probe/../../r",
      "/o/probe/../../r/new",
      "/o/../r/a",
    ]) {
      for (const path of ["/r/link", "/r/link/a", "/r/link/a/new.txt"]) {
        expect(await follow(path, { links: { "/r/link": target }, there: ["/r/a"] })).toEqual({
          way: leaves,
          reads: ["/r/link"],
        });
      }
    }
  });

  test("a link inside a root to a place inside it is followed, by an absolute and a relative target", async () => {
    const there = ["/r/a", "/r/a/b", "/r/sub"];
    for (const [link, target] of [
      ["/r/link", "/r/a"],
      ["/r/link", "a"],
      ["/r/link", "./a/"],
      ["/r/link", "../r/a"],
      ["/r/link", "sub/../a"],
      ["/r/sub/link", "../a"],
      ["/r/sub/link", "../../../r/a"],
    ] as const) {
      const disk = { links: { [link]: target }, there };
      expect((await follow(link, disk)).way).toEqual(at("/r/a"));
      expect((await follow(`${link}/b`, disk)).way).toEqual(at("/r/a/b"));
      expect((await follow(`${link}/new`, disk)).way).toEqual(at("/r/a/new", false));
    }
    expect((await follow("/r/link", { links: { "/r/link": "new/" } })).way).toEqual(
      at("/r/new", false),
    );
  });

  test("there is no way up from a name that is not there", async () => {
    expect((await follow("/r/link", { links: { "/r/link": "gone/../a" }, there: ["/r/a"] })).way).toEqual(leaves);
    expect((await follow("/r/link/x", { links: { "/r/link": "gone/deep/.." } })).way).toEqual(leaves);
  });

  test("a target that is not valid UTF-8 leaves", async () => {
    for (const target of [
      Buffer.from([0xff]),
      Buffer.concat([Buffer.from("a/"), Buffer.from([0xc3]), Buffer.from("/b")]),
    ]) {
      expect(
        await follow("/r/link", { links: { "/r/link": target, "/r/\ufffd": "/o/secret" } }),
      ).toEqual({ way: leaves, reads: ["/r/link"] });
    }
    // A name that is written with the replacement character is a name.
    expect((await follow("/r/link", { links: { "/r/link": "\ufffd" }, there: ["/r/\ufffd"] })).way).toEqual(
      at("/r/\ufffd"),
    );
  });

  test("40 links are followed, 41 are too many", async () => {
    const chain = (length: number) => ({
      links: Object.fromEntries(
        Array.from({ length }, (_, i) => [`/r/l${i}`, i + 1 < length ? `l${i + 1}` : "end"]),
      ),
      there: ["/r/end"],
    });
    expect((await follow("/r/l0", chain(40))).way).toEqual(at("/r/end"));
    expect((await follow("/r/l0", chain(41))).way).toEqual(unknown);
    expect((await follow("/r/loop", { links: { "/r/loop": "loop" } })).way).toEqual(unknown);
  });

  test("a place inside a root that cannot be looked at is neither a place nor a way out", async () => {
    for (const code of ["EIO", "EACCES", "ENOTDIR", "ELOOP", "ENAMETOOLONG"]) {
      const disk = { there: ["/r/a"], fails: { "/r/a/x": code } };
      expect((await follow("/r/a/x", disk)).way).toEqual(unknown);
      expect((await follow("/r/a/x/y", disk)).way).toEqual(unknown);
    }
  });

  test("a root that is set through links is its real folder, and only its name leads there", async () => {
    // /l is a link, /l/x a link of a chain through folders outside.
    const roots = [{ configured: "/l/x", real: "/srv/x" }];
    const there = ["/srv/x/a"];
    expect(await follow("/l/x/a", { there }, roots)).toEqual({ way: at("/srv/x/a"), reads: ["/srv/x/a"] });
    expect((await follow("/l/x", {}, roots)).way).toEqual(at("/srv/x"));
    expect((await follow("/srv/x/new", {}, roots)).way).toEqual(at("/srv/x/new", false));
    for (const path of ["/l", "/srv", "/l/other", "/srv/other", "/m"]) {
      expect(await follow(path, {}, roots)).toEqual({ way: leaves, reads: [] });
    }
    const through = async (target: string) =>
      (await follow("/l/x/link", { links: { "/srv/x/link": target }, there }, roots)).way;
    expect(await through("/l/x/a")).toEqual(at("/srv/x/a"));
    expect(await through("/l/x/../x/a")).toEqual(at("/srv/x/a"));
    expect(await through("../x/a")).toEqual(at("/srv/x/a"));
    // /l may itself be a link, so ".." after it could be anywhere.
    expect(await through("/l/../srv/x/a")).toEqual(leaves);
    expect(await through("/l/../l/x/a")).toEqual(leaves);
  });

  test("a root inside another one is looked at like any place in it", async () => {
    const roots = [
      { configured: "/r/sub", real: "/r/sub" },
      { configured: "/r", real: "/r" },
      { configured: "/r/set", real: "/o/set" },
    ];
    expect(await follow("/r/sub/a", { there: ["/r/sub", "/r/sub/a"] }, roots)).toEqual({
      way: at("/r/sub/a"),
      reads: ["/r/sub", "/r/sub/a"],
    });
    expect((await follow("/r/sub/a", { links: { "/r/sub": "/o/probe" } }, roots)).way).toEqual(leaves);
    expect((await follow("/r/set/a", { links: { "/r/set": "/o/set" }, there: ["/o/set/a"] }, roots)).way).toEqual(
      at("/o/set/a"),
    );
  });

  test("the root / holds everything", async () => {
    const roots = [{ configured: "/", real: "/" }];
    expect((await follow("/", {}, roots)).way).toEqual(at("/"));
    expect((await follow("/a/b", { links: { "/a": "/c/../d" }, there: ["/c", "/d", "/d/b"] }, roots)).way).toEqual(
      at("/d/b"),
    );
  });

  test("a very long path costs one look once a name is not there", async () => {
    const path = `/r${"/a".repeat(200_000)}`;
    expect(await follow(path)).toEqual({ way: at(path, false), reads: ["/r/a"] });
  });
});
