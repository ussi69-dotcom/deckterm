import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  readFileSync,
  statSync,
  chmodSync,
  realpathSync,
  symlinkSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  canonicalizeLexical,
  matchGrantedRoot,
  matchGrantedRootCandidates,
  getFsExecutor,
  FsExecError,
  acquireBrokerSlot,
  releaseBrokerSlot,
  type BrokeredFsIdentity,
} from "./fs-executor";
import type { BrokerExecResult, BrokerSpawnOptions } from "./broker-client";

// ---------------------------------------------------------------------------
// Path policy (pure, no fs).
// ---------------------------------------------------------------------------

describe("canonicalizeLexical", () => {
  test("collapses . and duplicate slashes, strips trailing slash", () => {
    expect(canonicalizeLexical("/home/alice/./x//y/")).toBe("/home/alice/x/y");
  });
  test("rejects relative, empty, NUL, and .. ", () => {
    expect(canonicalizeLexical("rel/path")).toBeNull();
    expect(canonicalizeLexical("")).toBeNull();
    expect(canonicalizeLexical("/a/\0/b")).toBeNull();
    expect(canonicalizeLexical("/home/../etc")).toBeNull();
  });
  test("root itself canonicalizes to /", () => {
    expect(canonicalizeLexical("/")).toBe("/");
  });
});

describe("matchGrantedRoot (segment-boundary — Codex #9)", () => {
  const roots = ["/home/alice", "/home/alice/project"];
  test("longest-prefix wins", () => {
    expect(matchGrantedRoot(roots, "/home/alice/project/x.ts")).toEqual({
      root: "/home/alice/project",
      relPath: "x.ts",
    });
  });
  test("root-self yields empty relPath", () => {
    expect(matchGrantedRoot(roots, "/home/alice")).toEqual({
      root: "/home/alice",
      relPath: "",
    });
  });
  test("/home/alice2 never matches /home/alice", () => {
    expect(matchGrantedRoot(roots, "/home/alice2/secret")).toBeNull();
  });
  test("ungranted path returns null", () => {
    expect(matchGrantedRoot(roots, "/etc/passwd")).toBeNull();
  });
  test("trailing/duplicate slashes in input are normalized", () => {
    expect(matchGrantedRoot(roots, "/home/alice//project/")).toEqual({
      root: "/home/alice/project",
      relPath: "",
    });
  });

  test("candidates return all containing roots, longest first (nested shadowing — Codex integrated #4)", () => {
    const cands = matchGrantedRootCandidates(roots, "/home/alice/project/x.ts");
    expect(cands.map((c) => c.root)).toEqual([
      "/home/alice/project",
      "/home/alice",
    ]);
    // The parent root is a valid fallback if the nested root is ungranted.
    expect(cands[1]).toEqual({ root: "/home/alice", relPath: "project/x.ts" });
  });
});

// ---------------------------------------------------------------------------
// Legacy executor — byte-identical node:fs behavior.
// ---------------------------------------------------------------------------

let root: string;
beforeAll(() => {
  root = mkdtempSync(join(tmpdir(), "deckterm-fsexec-"));
  mkdirSync(join(root, "sub"));
  writeFileSync(join(root, "sub", "a.txt"), "hello");
});
afterAll(() => rmSync(root, { recursive: true, force: true }));

describe("legacy executor", () => {
  const ex = getFsExecutor({ kind: "legacy" });
  test("list", async () => {
    const entries = await ex.list(root, "sub");
    expect(entries.map((e) => e.name)).toContain("a.txt");
  });
  test("read", async () => {
    const r = await ex.read(root, "sub/a.txt", 1000);
    expect(r.content.toString()).toBe("hello");
  });
  test("read too_large", async () => {
    await expect(ex.read(root, "sub/a.txt", 2)).rejects.toThrow(FsExecError);
  });
  test("write + read-back", async () => {
    await ex.write(root, "sub/b.txt", Buffer.from("world"));
    expect(readFileSync(join(root, "sub", "b.txt"), "utf8")).toBe("world");
  });
  test("create is exclusive and leaves an existing file unchanged", async () => {
    await ex.create(root, "sub/created.txt", Buffer.from("first"));
    await expect(
      ex.create(root, "sub/created.txt", Buffer.from("second")),
    ).rejects.toMatchObject({ code: "exists" });
    expect(readFileSync(join(root, "sub", "created.txt"), "utf8")).toBe(
      "first",
    );
  });
  test("mkdir / rename / remove", async () => {
    await ex.mkdir(root, "d1");
    await ex.rename(root, "sub/b.txt", "d1/c.txt");
    await ex.remove(root, "d1", true);
  });
  test("brokered flag is false", () => {
    expect(ex.brokered).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Brokered executor — assembles the correct broker fs request; no real broker.
// ---------------------------------------------------------------------------

const IDENT: BrokeredFsIdentity = { uid: 1001, gid: 1001, osUsername: "alice" };

function mockBroker(handler: (opts: BrokerSpawnOptions) => BrokerExecResult): {
  fn: typeof import("./broker-client").brokerExec;
  calls: BrokerSpawnOptions[];
} {
  const calls: BrokerSpawnOptions[] = [];
  const fn = (async (opts: BrokerSpawnOptions) => {
    calls.push(opts);
    return handler(opts);
  }) as unknown as typeof import("./broker-client").brokerExec;
  return { fn, calls };
}

describe("brokered executor", () => {
  test("read assembles an fs profile request over stdin", async () => {
    const { fn, calls } = mockBroker(() => ({
      code: 0,
      stdout: JSON.stringify({
        ok: true,
        contentB64: Buffer.from("hi").toString("base64"),
        size: 2,
        mode: 0o644,
        mtimeMs: 1,
      }),
      stderr: "",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn, sessionFn: () => "fs0123456789" },
    );
    const r = await ex.read("/home/alice", "sub/a.txt", 1000);
    expect(r.content.toString()).toBe("hi");
    const call = calls[0]!;
    expect(call.profile).toBe("fs");
    expect(call.username).toBe("alice");
    expect(call.uid).toBe(1001);
    expect(call.cwd).toBe("/home/alice");
    const req = JSON.parse(call.stdin as string);
    expect(req).toMatchObject({
      op: "read",
      root: "/home/alice",
      path: "sub/a.txt",
      maxBytes: 1000,
    });
  });

  test("write base64-encodes content", async () => {
    const { fn, calls } = mockBroker(() => ({
      code: 0,
      stdout: JSON.stringify({ ok: true }),
      stderr: "",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn },
    );
    await ex.write("/home/alice", "x.txt", Buffer.from("data"), 0o600);
    const req = JSON.parse(calls[0]!.stdin as string);
    expect(Buffer.from(req.contentB64, "base64").toString()).toBe("data");
    expect(req.expectedMode).toBe(0o600);
  });

  test("create uses a distinct helper op so an older helper fails closed", async () => {
    const { fn, calls } = mockBroker((opts) => {
      const req = JSON.parse(opts.stdin as string);
      return {
        code: 0,
        stdout: JSON.stringify({
          ok: false,
          code: "bad_request",
          message: `unknown op: ${req.op}`,
        }),
        stderr: "",
      };
    });
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn },
    );
    await expect(
      ex.create("/home/alice", "new.txt", Buffer.from("data")),
    ).rejects.toMatchObject({ code: "bad_request" });
    expect(JSON.parse(calls[0]!.stdin as string).op).toBe("create");
  });

  test("helper {ok:false} maps to FsExecError with its code", async () => {
    const { fn } = mockBroker(() => ({
      code: 0,
      stdout: JSON.stringify({
        ok: false,
        code: "escape_denied",
        message: "nope",
      }),
      stderr: "",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn },
    );
    await expect(
      ex.read("/home/alice", "../etc/passwd", 10),
    ).rejects.toMatchObject({
      code: "escape_denied",
    });
  });

  test("non-zero broker exit maps to broker_unavailable", async () => {
    const { fn } = mockBroker(() => ({
      code: 1,
      stdout: "",
      stderr: "identity_drift",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn },
    );
    await expect(ex.list("/home/alice", "")).rejects.toMatchObject({
      code: "broker_unavailable",
    });
  });
});

describe("brokered concurrency cap (Codex #13)", () => {
  test("per-uid cap throws isolation_busy over the limit, releases after", () => {
    const uid = 4242;
    const cap = Number(process.env.DECKTERM_ISOLATION_PER_UID_CAP || "8");
    for (let i = 0; i < cap; i++) acquireBrokerSlot(uid);
    expect(() => acquireBrokerSlot(uid)).toThrow(FsExecError);
    for (let i = 0; i < cap; i++) releaseBrokerSlot(uid);
    // after full release a fresh acquire succeeds
    expect(() => {
      acquireBrokerSlot(uid);
      releaseBrokerSlot(uid);
    }).not.toThrow();
  });
});

describe("LegacyFsExecutor never damages an existing file", () => {
  let base: string;
  beforeAll(() => {
    base = mkdtempSync(join(tmpdir(), "deckterm-fsx-safety-"));
  });
  afterAll(() => rmSync(base, { recursive: true, force: true }));

  test("rename onto an existing name is refused and both files stay", async () => {
    const ex = getFsExecutor({ kind: "legacy" });
    writeFileSync(join(base, "a.txt"), "source");
    writeFileSync(join(base, "b.txt"), "keep me");
    await expect(ex.rename(base, "a.txt", "b.txt")).rejects.toMatchObject({
      code: "exists",
    });
    expect(readFileSync(join(base, "a.txt"), "utf8")).toBe("source");
    expect(readFileSync(join(base, "b.txt"), "utf8")).toBe("keep me");
    await ex.rename(base, "a.txt", "c.txt");
    expect(readFileSync(join(base, "c.txt"), "utf8")).toBe("source");
  });

  test('below "/" as the root an entry is made, renamed and never replaced; an entry of "/" itself is refused', async () => {
    const ex = getFsExecutor({ kind: "legacy" });
    const real = realpathSync(base);
    const at = (name: string) => join(real, name).slice(1);
    mkdirSync(join(real, "one"));
    await ex.create("/", at("one/new.txt"), Buffer.from("new"));
    await ex.rename("/", at("one/new.txt"), at("moved.txt"));
    expect(readFileSync(join(real, "moved.txt"), "utf8")).toBe("new");
    await ex.create("/", at("one/new.txt"), Buffer.from("second"));
    await expect(ex.rename("/", at("one/new.txt"), at("moved.txt"))).rejects.toMatchObject({ code: "exists" });
    await expect(ex.identity("/", "tmp")).rejects.toMatchObject({ code: "bad_request" });
    await expect(ex.rename("/", at("moved.txt"), "deckterm-no-such-entry")).rejects.toMatchObject({
      code: "bad_request",
    });
    expect(readFileSync(join(real, "moved.txt"), "utf8")).toBe("new");
  });

  test("a save keeps the permission bits of the file it replaces", async () => {
    const ex = getFsExecutor({ kind: "legacy" });
    writeFileSync(join(base, "secret.env"), "A=1\n", { mode: 0o600 });
    chmodSync(join(base, "secret.env"), 0o600);
    writeFileSync(join(base, "run.sh"), "#!/bin/sh\n", { mode: 0o755 });
    chmodSync(join(base, "run.sh"), 0o755);
    await ex.write(base, "secret.env", Buffer.from("A=2\n"));
    await ex.write(base, "run.sh", Buffer.from("#!/bin/sh\necho hi\n"));
    expect(statSync(join(base, "secret.env")).mode & 0o777).toBe(0o600);
    expect(statSync(join(base, "run.sh")).mode & 0o777).toBe(0o755);
    expect(readFileSync(join(base, "secret.env"), "utf8")).toBe("A=2\n");
  });

  test("a new file gets the usual default mode", async () => {
    const ex = getFsExecutor({ kind: "legacy" });
    await ex.write(base, "fresh.txt", Buffer.from("new"));
    expect(statSync(join(base, "fresh.txt")).mode & 0o777).toBe(
      0o666 & ~process.umask(),
    );
  });
});

// Isolation plan slice I14 (design 5.13): the broker resolves the folder it
// gets as --cwd and the file helper uses that resolution only when the
// request's "root" is exactly the same spelling. So every brokered request
// must name the granted folder identically in both places, as it is kept
// (a link on its own path included), with the path below it apart.
describe("brokered executor: the granted folder travels as one spelling", () => {
  test("every op sends the granted folder as --cwd and as the request's root, unchanged", async () => {
    const linked = "/srv/linked-homes/alice/work";
    const identity = {
      kind: "file" as const,
      dev: "1",
      ino: "2",
      uid: 1001,
      gid: 1001,
      size: "0",
      mtimeNs: "0",
      mode: 0o644,
    };
    const { fn, calls } = mockBroker(() => ({
      code: 0,
      stdout: JSON.stringify({ ok: true, entries: [], contentB64: "", ...identity }),
      stderr: "",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn, sessionFn: () => "fs0123456789" },
    );
    await ex.list(linked, "");
    await ex.statPath(linked, "a");
    await ex.read(linked, "a", 10);
    await ex.write(linked, "a", Buffer.from("x"));
    await ex.create(linked, "b", Buffer.from("x"));
    await ex.identity(linked, "a");
    await ex.mkdir(linked, "d");
    await ex.remove(linked, "d", false);
    await ex.removeExact(linked, "a", identity, false, ".trash/q");
    await ex.rename(linked, "a", "c");
    await ex.atomicMove(linked, "c", ".trash/c", identity);
    expect(calls).toHaveLength(11);
    for (const call of calls) {
      const req = JSON.parse(call.stdin as string);
      expect({ op: req.op, cwd: call.cwd, root: req.root }).toEqual({
        op: req.op,
        cwd: linked,
        root: linked,
      });
      expect(typeof req.path).toBe("string");
      expect(req.path.startsWith("/")).toBe(false);
    }
  });
});

// Isolation plan slice I14, fix round 1: the broker's refusal of a granted
// folder reached through a link another account could change has its own
// code, and the legacy executor (the file helper run WITHOUT the broker) never
// passes the broker's two root spellings on to the helper.
describe("fix round 1: the broker's link refusal and the legacy executor's environment", () => {
  test("a broker refusal cwd_link_untrusted becomes FsExecError cwd_link_untrusted with the plain sentence", async () => {
    const { fn } = mockBroker(() => ({
      code: 71,
      stdout: "",
      stderr:
        "deckterm-broker: cwd_link_untrusted: the folder's path goes through a link that another account could change\n",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn, sessionFn: () => "fs0123456789" },
    );
    const err = await ex.write("/srv/shared/w", "a.txt", Buffer.from("x")).catch((e) => e);
    expect(err).toBeInstanceOf(FsExecError);
    expect(err.code).toBe("cwd_link_untrusted");
    expect(err.message).toBe(
      "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.",
    );
  });

  test("the helper's line with another exit status is not the helper's refusal: broker_unavailable", async () => {
    // A person's program can print the line into a failing command's error
    // output; only the helper itself ends with its refusal status.
    const { fn } = mockBroker(() => ({
      code: 1,
      stdout: "",
      stderr:
        "deckterm-broker: cwd_link_untrusted: the folder's path goes through a link that another account could change\n",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn, sessionFn: () => "fs0123456789" },
    );
    const err = await ex.list("/srv/shared/w", "").catch((e) => e);
    expect(err).toBeInstanceOf(FsExecError);
    expect(err.code).toBe("broker_unavailable");
  });

  test("another broker refusal that only mentions the words stays broker_unavailable", async () => {
    const { fn } = mockBroker(() => ({
      code: 71,
      stdout: "",
      stderr: "deckterm-broker: cwd_unsafe: cwd_link_untrusted (No such file or directory)\n",
    }));
    const ex = getFsExecutor(
      { kind: "brokered", ...IDENT },
      { brokerExecFn: fn, sessionFn: () => "fs0123456789" },
    );
    const err = await ex.list("/srv/x", "").catch((e) => e);
    expect(err.code).toBe("broker_unavailable");
  });

  test("the legacy executor removes DECKTERM_FS_ROOT_GIVEN and DECKTERM_FS_ROOT_REAL from the helper's environment", async () => {
    const base = mkdtempSync(join(tmpdir(), "deckterm-legacy-env-"));
    const saved = {
      given: process.env.DECKTERM_FS_ROOT_GIVEN,
      real: process.env.DECKTERM_FS_ROOT_REAL,
    };
    try {
      mkdirSync(join(base, "data", "work"), { recursive: true });
      writeFileSync(join(base, "data", "work", "a.txt"), "a");
      symlinkSync(join(base, "data"), join(base, "linked"));
      const linked = join(base, "linked", "work");
      // As if the service's own environment carried the broker's spellings:
      // the helper would then open the linked root. It must not.
      process.env.DECKTERM_FS_ROOT_GIVEN = linked;
      process.env.DECKTERM_FS_ROOT_REAL = realpathSync(linked);
      const err = await getFsExecutor({ kind: "legacy" })
        .identity(linked, "a.txt")
        .catch((e) => e);
      expect(err).toBeInstanceOf(FsExecError);
      expect(err.code).toBe("escape_denied");
    } finally {
      if (saved.given === undefined) delete process.env.DECKTERM_FS_ROOT_GIVEN;
      else process.env.DECKTERM_FS_ROOT_GIVEN = saved.given;
      if (saved.real === undefined) delete process.env.DECKTERM_FS_ROOT_REAL;
      else process.env.DECKTERM_FS_ROOT_REAL = saved.real;
      rmSync(base, { recursive: true, force: true });
    }
  });
});
