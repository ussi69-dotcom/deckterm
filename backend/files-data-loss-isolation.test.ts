import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, mock, test } from "bun:test";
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

const HELPER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-fs-helper");
const REAL_UID = process.getuid!();
const REAL_GID = process.getgid!();
const PERSON_UID = 64210;

type FsCall = { uid: number; op: string; path: unknown; root: unknown };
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
      answer = JSON.stringify(
        mapIds(JSON.parse(stdout), [REAL_UID, REAL_GID], [opts.uid, opts.gid]),
      );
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
