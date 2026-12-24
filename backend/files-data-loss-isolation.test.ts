import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, afterEach, beforeAll, expect, mock, setDefaultTimeout, test } from "bun:test";
import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
} from "./services/foundation-state";

/**
 * Audit item R6 under per-user isolation: the three rules of
 * files-data-loss.test.ts (an upload never overwrites silently, "keep mine"
 * moves the disk version to the Trash first, a replace across files can be
 * undone) work the same when every file operation runs as the person's own
 * Unix account through the brokered file helper.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file: an `fs` exec runs the real file helper from this repository as
 * this test's own account, standing in for the broker's drop to the person's
 * uid. So that the Trash's ownership checks see the person, the stand-in
 * reports this account's uid and gid as the person's (and maps them back in
 * the identities it is handed), as a real drop to that uid would.
 */

// Every case starts the file helper as a real process several times. A CI
// runner needs about three times as long for that as a developer's machine,
// which puts the slowest case (a replace, then Undo) at Bun's default of five
// seconds: it timed out there on 15 December 2026 after passing for days. The
// limit is for this file's cases and hooks; it is set before any is declared.
setDefaultTimeout(20_000);

const HELPER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-fs-helper");
const REAL_UID = process.getuid!();
const REAL_GID = process.getgid!();
const PERSON_UID = 64210;

type FsCall = { uid: number; op: string; path: unknown; root: unknown };
// Review round 1: deterministic boundaries. A one-shot hook on a helper op
// whose path matches runs right before that helper call (a competing write,
// a failure) or rewrites its answer.
type OpHook = {
  op: string;
  path: string | ((path: string) => boolean);
  run?: () => unknown | Promise<unknown>;
  after?: (answer: Record<string, unknown>) => Record<string, unknown>;
};
const opHooks: OpHook[] = [];
const fsCalls: FsCall[] = [];
const otherProfiles: string[] = [];

function mapIds(value: unknown, from: [number, number], to: [number, number]): unknown {
  if (Array.isArray(value)) return value.map((v) => mapIds(v, from, to));
  if (!value || typeof value !== "object") return value;
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value as Record<string, unknown>)) {
    if (key === "uid" && v === from[0]) out[key] = to[0];
    else if (key === "gid" && v === from[1]) out[key] = to[1];
    else out[key] = mapIds(v, from, to);
  }
  return out;
}

const realBrokerClient = await import("./services/broker-client");
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerSpeaksServerProof: () => true,
  brokerExec: async (opts: {
    uid: number;
    gid: number;
    profile: string;
    cwd: string;
    stdin?: string;
  }) => {
    if (opts.profile !== "fs") {
      otherProfiles.push(opts.profile);
      throw new Error(`unexpected broker exec profile: ${opts.profile}`);
    }
    const request = mapIds(
      JSON.parse(String(opts.stdin)),
      [opts.uid, opts.gid],
      [REAL_UID, REAL_GID],
    ) as Record<string, unknown>;
    fsCalls.push({ uid: opts.uid, op: String(request.op), path: request.path, root: request.root });
    const hi = opHooks.findIndex(
      (h) =>
        h.op === request.op &&
        (typeof h.path === "function" ? h.path(String(request.path)) : h.path === request.path),
    );
    const hook = hi >= 0 ? opHooks.splice(hi, 1)[0] : null;
    if (hook?.run) await hook.run();
    const proc = Bun.spawn(["python3", HELPER], {
      cwd: opts.cwd,
      stdin: Buffer.from(JSON.stringify(request), "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    let answer = stdout;
    try {
      const parsed = mapIds(JSON.parse(stdout), [REAL_UID, REAL_GID], [opts.uid, opts.gid]) as Record<string, unknown>;
      answer = JSON.stringify(hook?.after ? hook.after(parsed) : parsed);
    } catch {
      // not JSON: hand it on as it is
    }
    return { code, stdout: answer, stderr };
  },
  brokerSpawn: () => {
    throw new Error("brokerSpawn must not run in this test");
  },
  brokerKill: async () => {
    throw new Error("brokerKill must not run in this test");
  },
  brokerCheck: () => {
    throw new Error("brokerCheck must not run in this test");
  },
  brokerCheckDetailed: () => {
    throw new Error("brokerCheckDetailed must not run in this test");
  },
  brokerVerifyServer: () => {
    throw new Error("brokerVerifyServer must not run in this test");
  },
}));

const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; home: string }>();
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    const account = standInAccounts.get(username);
    if (!account) return realGatherFacts(username, protectedPaths);
    const policy = realResolvePolicy(process.env);
    return {
      exists: true,
      username,
      uid: account.uid,
      gid: account.uid,
      loginShell: "/bin/bash",
      home: account.home,
      groupGids: [account.uid, policy.requiredGroupGid],
      canWriteProtectedPath: false,
    };
  },
}));

const TEAM = "test-team";
const AUD = "our-app";
const ENV_KEYS = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
  "TMUX_BACKEND",
] as const;
const previousEnv: Record<string, string | undefined> = {};
for (const key of ENV_KEYS) previousEnv[key] = process.env[key];
const originalFetch = globalThis.fetch;
const dirs: string[] = [];

afterEach(() => {
  const left = opHooks.splice(0).map((h) => h.op);
  expect(left).toEqual([]);
});

let app: { fetch: (req: Request) => Response | Promise<Response> };
let signJwt: (sub: string) => Promise<string>;
let home = "";
const ownerSub = "owner-sub";
const personSub = "ada-sub";

beforeAll(async () => {
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "key-1",
    use: "sig",
  };
  globalThis.fetch = (async (input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input) === `https://${TEAM}.cloudflareaccess.com/cdn-cgi/access/certs`) {
      return Response.json({ keys: [jwk] });
    }
    return originalFetch(input as RequestInfo, init);
  }) as typeof fetch;
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString("base64url");
  signJwt = async (sub: string) => {
    const now = Math.floor(Date.now() / 1000);
    const content = `${encode({ alg: "RS256", kid: "key-1" })}.${encode({
      sub,
      email: `${sub}@example.test`,
      iss: `https://${TEAM}.cloudflareaccess.com`,
      aud: [AUD],
      iat: now,
      exp: now + 3600,
    })}`;
    const signature = await crypto.subtle.sign(
      "RSASSA-PKCS1-v1_5",
      pair.privateKey,
      Buffer.from(content),
    );
    return `${content}.${Buffer.from(signature).toString("base64url")}`;
  };

  const parent = mkdtempSync(join(tmpdir(), "dk-r6iso-"));
  dirs.push(parent);
  const stateDir = join(parent, "s");
  home = join(parent, "home-ada");
  mkdirSync(home, { mode: 0o700 });
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = home;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  delete process.env.TMUX_BACKEND;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.DECKTERM_OS_ISOLATION = "1";

  const seed = await initializeFoundationState({ stateDir, allowedFileRoots: [home], env: {} });
  const token = readFileSync(join(stateDir, "bootstrap-token"), "utf8").trim();
  const bootstrapped = await bootstrapFirstAdmin({
    state: seed,
    stateDir,
    actorUserId: ownerSub,
    actorEmail: `${ownerSub}@example.test`,
    token,
    authIdentity: { provider: "cloudflare_access", providerSubject: ownerSub },
    env: {},
  });
  if (!bootstrapped.ok) throw new Error(`bootstrap failed: ${bootstrapped.error}`);
  seed.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
  const state = await initializeFoundationState({ stateDir, allowedFileRoots: [home], env: {} });
  const db = state.db;
  const userId = createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject: personSub,
    role: "member",
  }).user.id;
  standInAccounts.set("dk-r6-ada", { uid: PERSON_UID, home });
  createOsMapping(db, {
    userId,
    osUsername: "dk-r6-ada",
    osUid: PERSON_UID,
    osGid: PERSON_UID,
    createdBy: "test",
  });
  const rootRow = db.query("SELECT id FROM project_roots WHERE path = ?").get(home) as { id: string };
  grantScopedCapability(db, {
    userId,
    capability: "root.use",
    resourceType: "root",
    resourceId: rootRow.id,
  });
});

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

async function call(method: string, path: string, body?: BodyInit, json = true) {
  const headers = new Headers();
  headers.set("cf-access-jwt-assertion", await signJwt(personSub));
  if (json && body !== undefined) headers.set("content-type", "application/json");
  const res = await app.fetch(
    new Request(`http://deckterm.test${path}`, { method, headers, body }),
  );
  return { status: res.status, body: (await res.json()) as any };
}

async function upload(dir: string, name: string, content: string, onExists?: string) {
  const form = new FormData();
  form.append("file", new File([content], name));
  const query = new URLSearchParams({ path: dir });
  if (onExists) query.set("onExists", onExists);
  return call("POST", `/api/files/upload?${query}`, form, false);
}

function onlyAsThePerson(): void {
  expect(fsCalls.length).toBeGreaterThan(0);
  expect(fsCalls.every((c) => c.uid === PERSON_UID && c.root === home)).toBe(true);
  expect(otherProfiles).toEqual([]);
}

test("under isolation an upload onto a taken name is refused, as the person, and nothing is written", async () => {
  const dir = join(home, "up");
  mkdirSync(dir);
  writeFileSync(join(dir, "notes.txt"), "old");
  fsCalls.length = 0;
  const ask = await upload(dir, "notes.txt", "new");
  expect(ask.status).toBe(409);
  expect(ask.body).toMatchObject({ reason: "upload_exists", choices: ["keep_both", "replace"] });
  expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("old");
  onlyAsThePerson();
});

test("under isolation keep both and replace work through the file helper; the old file is in the person's Trash", async () => {
  const dir = join(home, "up");
  fsCalls.length = 0;
  const both = await upload(dir, "notes.txt", "second", "keep_both");
  expect(both.status).toBe(200);
  expect(both.body.name).toBe("notes (1).txt");
  expect(readFileSync(join(dir, "notes (1).txt"), "utf8")).toBe("second");

  const replaced = await upload(dir, "notes.txt", "third", "replace");
  expect(replaced.status).toBe(200);
  expect(replaced.body.replaced).toBe(true);
  expect(readFileSync(join(dir, "notes.txt"), "utf8")).toBe("third");
  expect(
    readFileSync(join(home, ".deckterm-trash", replaced.body.trashItemId), "utf8"),
  ).toBe("old");
  onlyAsThePerson();
  expect(fsCalls.some((c) => c.op === "atomicMove")).toBe(true);
  expect(fsCalls.some((c) => c.op === "create")).toBe(true);
  expect(fsCalls.some((c) => c.op === "write")).toBe(false);
});

test("under isolation a HEAD request for a download answers as the GET does, from the file's size alone", async () => {
  const dir = join(home, "head");
  mkdirSync(join(dir, "folder"), { recursive: true });
  const path = join(dir, "data.bin");
  writeFileSync(path, "twelve bytes");
  writeFileSync(join(dir, "too-large.bin"), Buffer.alloc(2 * 1024 * 1024 + 1));
  const ask = async (method: "GET" | "HEAD", target: string) =>
    app.fetch(
      new Request(
        `http://deckterm.test/api/files/download?path=${encodeURIComponent(target)}`,
        { method, headers: { "cf-access-jwt-assertion": await signJwt(personSub) } },
      ),
    );
  const full = await ask("GET", path);
  expect(await full.text()).toBe("twelve bytes");
  fsCalls.length = 0;
  const head = await ask("HEAD", path);
  expect(fsCalls.map((c) => c.op)).toEqual(["stat"]);
  onlyAsThePerson();
  expect(head.status).toBe(200);
  expect(Object.fromEntries(head.headers)).toEqual(Object.fromEntries(full.headers));
  expect(head.headers.get("content-length")).toBe("12");
  expect(await head.text()).toBe("");

  for (const [target, status] of [
    [join(dir, "too-large.bin"), 413],
    [join(dir, "folder"), 400],
    [join(dir, "missing.bin"), 404],
    [tmpdir(), 403],
  ] as const) {
    expect([target, (await ask("GET", target)).status]).toEqual([target, status]);
    expect([target, (await ask("HEAD", target)).status]).toEqual([target, status]);
  }
});

test("under isolation keep mine moves the disk version to the person's Trash, then saves", async () => {
  const path = join(home, "story.md");
  writeFileSync(path, "on disk");
  const later = new Date(Date.now() + 5000);
  utimesSync(path, later, later);
  fsCalls.length = 0;
  const shown = await call("GET", `/api/files/content?path=${encodeURIComponent(path)}`);
  const kept = await call(
    "PUT",
    "/api/files/content",
    JSON.stringify({
      path,
      content: "mine",
      expectedMtimeMs: shown.body.mtimeMs,
      diskVersionToTrash: true,
    }),
  );
  expect(kept.status).toBe(200);
  expect(readFileSync(path, "utf8")).toBe("mine");
  expect(
    readFileSync(join(home, ".deckterm-trash", kept.body.trashItemId), "utf8"),
  ).toBe("on disk");
  onlyAsThePerson();
});

test("under isolation a replace keeps copies as the person and Undo puts the files back", async () => {
  const dir = join(home, "rep");
  mkdirSync(dir);
  writeFileSync(join(dir, "a.txt"), "x OLD y\n");
  writeFileSync(join(dir, "b.txt"), "x OLD z\n");
  const paths = [join(dir, "a.txt"), join(dir, "b.txt")];
  fsCalls.length = 0;
  const preview = await call(
    "POST",
    "/api/files/replace",
    JSON.stringify({ cwd: dir, query: "OLD", replacement: "NEW", preview: true, paths }),
  );
  expect(preview.status).toBe(200);
  const applied = await call(
    "POST",
    "/api/files/replace",
    JSON.stringify({
      cwd: dir,
      query: "OLD",
      replacement: "NEW",
      preview: false,
      previewToken: preview.body.previewToken,
      files: preview.body.files.map((f: any) => f.path),
    }),
  );
  expect(applied.status).toBe(200);
  expect(applied.body.counts.replaced).toBe(2);
  expect(applied.body.undo.files).toBe(2);
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("x NEW y\n");

  writeFileSync(join(dir, "b.txt"), "x NEW z, edited later\n");
  const undo = await call(
    "POST",
    "/api/files/replace/undo",
    JSON.stringify({ id: applied.body.undo.id }),
  );
  expect(undo.status).toBe(200);
  expect(undo.body.counts).toEqual({ restored: 1, changed_since: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("x OLD y\n");
  expect(readFileSync(join(dir, "b.txt"), "utf8")).toBe("x NEW z, edited later\n");
  onlyAsThePerson();
  // The kept copies live in the Trash folder of the person's own root.
  expect(readdirSync(home).includes(".deckterm-trash")).toBe(true);
});

// ── Review round 1: a competing write at each boundary, through the helper ──

const TRASH = ".deckterm-trash";

async function trashOf(dir: string): Promise<string[]> {
  const res = await call("GET", `/api/files/trash?path=${encodeURIComponent(home)}`);
  const prefix = dir.slice(home.length + 1) + "/";
  return (res.body.items as Array<{ id: string; originalRelPath: string }>)
    .filter((i) => i.originalRelPath.startsWith(prefix))
    .map((i) => readFileSync(join(home, TRASH, i.id), "utf8"))
    .sort();
}

let raceN = 0;
function raceDir(): string {
  const dir = join(home, `race-${++raceN}`);
  mkdirSync(dir);
  return dir;
}

async function applyReplace(dir: string, files: string[], query: string, replacement: string) {
  const preview = await call(
    "POST",
    "/api/files/replace",
    JSON.stringify({ cwd: dir, query, replacement, preview: true, paths: files }),
  );
  expect(preview.status).toBe(200);
  return call(
    "POST",
    "/api/files/replace",
    JSON.stringify({
      cwd: dir,
      query,
      replacement,
      preview: false,
      previewToken: preview.body.previewToken,
      files: preview.body.files.map((f: any) => f.path),
    }),
  );
}

const relOf = (dir: string, name: string) => `${dir.slice(home.length + 1)}/${name}`;

test("under isolation, replace: a save between the preview's read and the move is refused and kept", async () => {
  const dir = raceDir();
  writeFileSync(join(dir, "a.txt"), "p OLD q\n");
  opHooks.push({
    op: "identity",
    path: relOf(dir, "a.txt"),
    run: () => writeFileSync(join(dir, "a.txt"), "p OLD q, saved by somebody else\n"),
  });
  const applied = await applyReplace(dir, [join(dir, "a.txt")], "OLD", "NEW");
  expect(applied.body.results[0].state).toBe("skipped_conflict");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("p OLD q, saved by somebody else\n");
  expect(await trashOf(dir)).toEqual([]);
});

test("under isolation, replace: a file that appears between the move and the create is kept", async () => {
  const dir = raceDir();
  writeFileSync(join(dir, "a.txt"), "p OLD q\n");
  opHooks.push({
    op: "create",
    path: relOf(dir, "a.txt"),
    run: () => writeFileSync(join(dir, "a.txt"), "a new file\n"),
  });
  const applied = await applyReplace(dir, [join(dir, "a.txt")], "OLD", "NEW");
  expect(applied.body.results[0]).toMatchObject({ state: "skipped_conflict", reason: "appeared" });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a new file\n");
  expect(await trashOf(dir)).toEqual(["p OLD q\n"]);
});

async function replacedOnceIso() {
  const dir = raceDir();
  writeFileSync(join(dir, "a.txt"), "p OLD q\n");
  const applied = await applyReplace(dir, [join(dir, "a.txt")], "OLD", "NEW");
  expect(applied.body.counts.replaced).toBe(1);
  return { dir, id: applied.body.undo.id as string };
}

const undo = (id: string) => call("POST", "/api/files/replace/undo", JSON.stringify({ id }));

test("under isolation, Undo: a save before the move is refused and kept", async () => {
  const { dir, id } = await replacedOnceIso();
  opHooks.push({
    op: "identity",
    path: relOf(dir, "a.txt"),
    run: () => writeFileSync(join(dir, "a.txt"), "edited after the replace\n"),
  });
  expect((await undo(id)).body.results[0].state).toBe("changed_since");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("edited after the replace\n");
  expect(await trashOf(dir)).toEqual(["p OLD q\n"]);
});

test("under isolation, Undo: a file that appears between the move and the create is kept", async () => {
  const { dir, id } = await replacedOnceIso();
  opHooks.push({
    op: "create",
    path: relOf(dir, "a.txt"),
    run: () => writeFileSync(join(dir, "a.txt"), "a new file\n"),
  });
  expect((await undo(id)).body.results[0].state).toBe("appeared");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("a new file\n");
  expect(await trashOf(dir)).toEqual(["p NEW q\n", "p OLD q\n"]);
});

test("under isolation, Undo: an earlier version that does not match its recorded sum is not put back", async () => {
  const { dir, id } = await replacedOnceIso();
  opHooks.push({
    op: "read",
    path: (p) => p.startsWith(`${TRASH}/`),
    after: (answer) => ({ ...answer, contentB64: Buffer.from("not what was kept\n").toString("base64") }),
  });
  expect((await undo(id)).body.results[0].state).toBe("copy_changed");
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("p NEW q\n");
  expect(await trashOf(dir)).toEqual(["p OLD q\n"]);
});

test("under isolation, Undo: a second Undo while one runs gets 409", async () => {
  const { dir, id } = await replacedOnceIso();
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let reached!: () => void;
  const atGate = new Promise<void>((resolve) => (reached = resolve));
  opHooks.push({
    op: "identity",
    path: relOf(dir, "a.txt"),
    run: async () => {
      reached();
      await gate;
    },
  });
  const first = undo(id);
  await atGate;
  const second = await undo(id);
  expect(second.status).toBe(409);
  expect(second.body.reason).toBe("undo_in_progress");
  release();
  expect((await first).body.counts).toEqual({ restored: 1 });
  expect(readFileSync(join(dir, "a.txt"), "utf8")).toBe("p OLD q\n");
  // Round 2: both versions stay in the Trash after a successful Undo.
  expect(await trashOf(dir)).toEqual(["p NEW q\n", "p OLD q\n"]);
});

test("under isolation, keep mine: a disk change right before the move is refused and put back", async () => {
  const dir = raceDir();
  const path = join(dir, "s.md");
  writeFileSync(path, "shown");
  const shown = await call("GET", `/api/files/content?path=${encodeURIComponent(path)}`);
  opHooks.push({
    op: "identity",
    path: relOf(dir, "s.md"),
    run: () => {
      writeFileSync(path, "changed again");
      const later = new Date(Date.now() + 9000);
      utimesSync(path, later, later);
    },
  });
  const answer = await call(
    "PUT",
    "/api/files/content",
    JSON.stringify({ path, content: "mine", expectedMtimeMs: shown.body.mtimeMs, diskVersionToTrash: true }),
  );
  expect(answer.status).toBe(409);
  expect(answer.body.reason).toBe("mtime_conflict");
  expect(readFileSync(path, "utf8")).toBe("changed again");
  expect(await trashOf(dir)).toEqual([]);
});

test("under isolation, upload replace: a folder that appears is put back; a failed create puts the old file back", async () => {
  const dir = raceDir();
  writeFileSync(join(dir, "x.txt"), "old");
  opHooks.push({
    op: "identity",
    path: relOf(dir, "x.txt"),
    run: () => {
      rmSync(join(dir, "x.txt"));
      mkdirSync(join(dir, "x.txt"));
    },
  });
  const folder = await upload(dir, "x.txt", "new", "replace");
  expect(folder.status).toBe(409);
  expect(folder.body).toMatchObject({ reason: "upload_exists", existingKind: "dir" });
  rmSync(join(dir, "x.txt"), { recursive: true });
  writeFileSync(join(dir, "x.txt"), "old");
  opHooks.push({
    op: "create",
    path: relOf(dir, "x.txt"),
    run: () => {
      throw new Error("the broker went away at /private/path");
    },
  });
  const failed = await upload(dir, "x.txt", "new", "replace");
  expect(failed.status).toBe(409);
  expect(failed.body).toMatchObject({ reason: "upload_create_failed", restored: true });
  expect(typeof failed.body.trashItemId).toBe("string");
  expect(JSON.stringify(failed.body)).not.toContain("/private/path");
  expect(readFileSync(join(dir, "x.txt"), "utf8")).toBe("old");
  expect(await trashOf(dir)).toEqual([]);
});

test("under isolation, upload replace: a create whose answer is lost never claims more than is known; the old file stays in the Trash", async () => {
  const dir = raceDir();
  writeFileSync(join(dir, "x.txt"), "old");
  // The helper creates the file, but its answer says it failed.
  opHooks.push({
    op: "create",
    path: relOf(dir, "x.txt"),
    after: () => ({ ok: false, code: "io_error", message: "lost" }),
  });
  const answer = await upload(dir, "x.txt", "new", "replace");
  expect(answer.status).toBe(409);
  expect(answer.body).toMatchObject({ reason: "upload_create_failed", restored: false });
  expect(answer.body.error).toContain("it is in the Trash");
  expect(readFileSync(join(dir, "x.txt"), "utf8")).toBe("new");
  expect(await trashOf(dir)).toEqual(["old"]);
});
