import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, beforeEach, expect, mock, test } from "bun:test";
import {
  existsSync,
  lstatSync,
  lutimesSync,
  mkdirSync,
  chmodSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  symlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { disabledPersonPace } from "./services/disabled-person-gate";
import {
  bootstrapFirstAdmin,
  createInvitedUser,
  createOsMapping,
  grantScopedCapability,
  initializeFoundationState,
  setUserDisabled,
} from "./services/foundation-state";

/**
 * Isolation plan slice I11: pasting an image under per-user isolation.
 *
 * With isolation on, `POST /api/clipboard/image` writes the image as the
 * person's own Unix account, through the brokered file helper, into one fixed
 * folder in that person's home (`.deckterm-clipboard`, created 0700, the file
 * 0600), and answers that path. Nothing is written into the service's state
 * folder. Only a known, enabled person with an active Unix account link whose
 * home is a root they may use gets that far; everyone else is refused, and
 * audited, before anything is written. With isolation off the route writes
 * where it always has.
 *
 * Foundation-bearing and loads the server, so this file runs as its own
 * chained `bun test` call in test:unit. The broker client is mocked for the
 * whole file (the mock is process-wide): an `fs` exec runs the real file
 * helper from this repository as this test's own account, standing in for the
 * broker's drop to the person's uid, so the helper's own refusals (a link
 * where the folder should be) are the real ones.
 */

const HELPER = join(import.meta.dir, "..", "scripts", "broker", "deckterm-fs-helper");

type FsCall = {
  username: string;
  uid: number;
  gid: number;
  profile: string;
  cwd: string;
  request: Record<string, unknown>;
};
const fsCalls: FsCall[] = [];

const realBrokerClient = await import("./services/broker-client");
mock.module("./services/broker-client", () => ({
  ...realBrokerClient,
  brokerSpeaksServerProof: () => true,
  brokerExec: async (opts: {
    username: string;
    uid: number;
    gid: number;
    profile: string;
    cwd: string;
    stdin?: string;
  }) => {
    if (opts.profile !== "fs") {
      throw new Error(`unexpected broker exec profile: ${opts.profile}`);
    }
    fsCalls.push({
      username: opts.username,
      uid: opts.uid,
      gid: opts.gid,
      profile: opts.profile,
      cwd: opts.cwd,
      request: JSON.parse(String(opts.stdin)),
    });
    const proc = Bun.spawn(["python3", HELPER], {
      cwd: opts.cwd,
      stdin: Buffer.from(String(opts.stdin), "utf8"),
      stdout: "pipe",
      stderr: "pipe",
    });
    const [stdout, stderr, code] = await Promise.all([
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
      proc.exited,
    ]);
    return { code, stdout, stderr };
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

// Stand-in Unix accounts: names starting with "dk-clip-" resolve to an
// eligible account from this table (with the home given here), so no real
// account is needed.
const realEligibility = await import("./services/os-mapping-eligibility");
const realGatherFacts = realEligibility.gatherOsAccountFacts;
const realResolvePolicy = realEligibility.resolveEligibilityPolicy;
const standInAccounts = new Map<string, { uid: number; home: string }>();
// How many more account lookups answer before one fails (the real probe with
// a stand-in `getent` that exits 3); null: every lookup answers.
let lookupsBeforeFailure: number | null = null;
function withFailingGetent<T>(lookup: () => T): T {
  const dir = mkdtempSync(join(tmpdir(), "dk-lookup-"));
  const before = process.env.PATH;
  try {
    writeFileSync(join(dir, "getent"), "#!/bin/sh\nexit 3\n");
    chmodSync(join(dir, "getent"), 0o755);
    process.env.PATH = `${dir}:${before}`;
    return lookup();
  } finally {
    process.env.PATH = before;
    rmSync(dir, { recursive: true, force: true });
  }
}
mock.module("./services/os-mapping-eligibility", () => ({
  ...realEligibility,
  gatherOsAccountFacts: (username: string, protectedPaths: string[]) => {
    if (lookupsBeforeFailure !== null && lookupsBeforeFailure-- === 0) {
      return withFailingGetent(() => realGatherFacts(username, protectedPaths));
    }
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
const FOLDER = ".deckterm-clipboard";
const NAME_RE = /^clipboard-\d+-[a-z0-9]*\.(png|jpg|gif|webp)$/;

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
let db: import("bun:sqlite").Database;
let signJwt: (sub: string) => Promise<string>;
let stateDir = "";
let elsewhere = "";
const homes: Record<string, string> = {};
const ownerSub = "owner-sub";

// A small PNG-shaped payload (the route checks the declared type, not the bytes).
const PNG = new Uint8Array([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3, 4, 5, 6, 7, 8,
]);
// The route checks the first bytes against the kind (a JPEG begins FF D8 FF).
const JPEG = new Uint8Array([0xff, 0xd8, 0xff, 0xe0, 1, 2, 3, 4, 0xff, 0xd9]);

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
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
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

  const parent = mkdtempSync(join(tmpdir(), "dk-clip-"));
  dirs.push(parent);
  stateDir = join(parent, "s");
  elsewhere = join(parent, "elsewhere");
  mkdirSync(elsewhere, { mode: 0o700 });
  for (const name of ["ada", "ben", "cy", "eve"]) {
    homes[name] = join(parent, `home-${name}`);
    mkdirSync(homes[name], { mode: 0o700 });
  }
  // ben has replaced his clipboard folder by a link to another folder.
  symlinkSync(elsewhere, join(homes.ben, FOLDER));
  // cy's home is NOT a root anyone holds.
  const roots = [homes.ada, homes.ben, homes.eve];
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = roots.join(",");
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.CF_ACCESS_REQUIRED = "1";
  process.env.CF_ACCESS_TEAM_NAME = TEAM;
  process.env.CF_ACCESS_AUD = AUD;
  delete process.env.TMUX_BACKEND;
  delete process.env.DECKTERM_PUBLISH_MODE;
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  process.env.DECKTERM_OS_ISOLATION = "1";

  const seed = await initializeFoundationState({
    stateDir,
    allowedFileRoots: roots,
    env: {},
  });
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
  const ts = new Date().toISOString();
  seed.db
    .query(
      `INSERT INTO auth_identities (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES ('ident_owner_team', 'cloudflare_access', ?, ?, ?, ?, ?, ?)`,
    )
    .run(TEAM, ownerSub, bootstrapped.user.id, `${ownerSub}@example.test`, ts, ts);
  seed.db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: roots,
    env: {},
  });
  db = state.db;

  // ada, ben, eve: mapped, and may use their own home.
  mapped("ada-sub", "dk-clip-ada", 64110, homes.ada, homes.ada);
  mapped("ben-sub", "dk-clip-ben", 64120, homes.ben, homes.ben);
  const eve = mapped("eve-sub", "dk-clip-eve", 64130, homes.eve, homes.eve);
  setUserDisabled(db, { userId: eve, disabled: true });
  // cy: mapped, but the home is not a root.
  mapped("cy-sub", "dk-clip-cy", 64140, homes.cy, null);
  // dee: a member who may use ada's home, with no Unix account link.
  const dee = member("dee-sub");
  grant(dee, homes.ada);
});

// Each test sees the row of a turned-off person's refused paste.
beforeEach(() => disabledPersonPace.reset());

afterAll(() => {
  globalThis.fetch = originalFetch;
  for (const key of ENV_KEYS) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function member(subject: string): string {
  return createInvitedUser(db, {
    provider: "cloudflare_access",
    issuer: TEAM,
    subject,
    role: "member",
  }).user.id;
}

function grant(userId: string, rootPath: string): void {
  const root = db.query("SELECT id FROM project_roots WHERE path = ?").get(rootPath) as {
    id: string;
  };
  grantScopedCapability(db, {
    userId,
    capability: "root.use",
    resourceType: "root",
    resourceId: root.id,
  });
}

function mapped(
  subject: string,
  osUsername: string,
  uid: number,
  home: string,
  grantedRoot: string | null,
): string {
  const id = member(subject);
  standInAccounts.set(osUsername, { uid, home });
  createOsMapping(db, { userId: id, osUsername, osUid: uid, osGid: uid, createdBy: "test" });
  if (grantedRoot) grant(id, grantedRoot);
  return id;
}

async function paste(
  sub: string | null,
  body: BodyInit,
  contentType?: string,
): Promise<Response> {
  const headers = new Headers();
  if (contentType) headers.set("content-type", contentType);
  if (sub) headers.set("cf-access-jwt-assertion", await signJwt(sub));
  return app.fetch(
    new Request("http://deckterm.test/api/clipboard/image", {
      method: "POST",
      headers,
      body,
    }),
  );
}

/** The service's own clipboard folder: under isolation nothing goes there. */
function serviceClipboardEntries(): string[] {
  const dir = join(stateDir, "clipboard");
  return existsSync(dir) ? readdirSync(dir) : [];
}

function lastDeny(reason: string) {
  return db
    .query(
      `SELECT action, resource_id, reason FROM audit_events
       WHERE decision = 'deny' AND reason = ? ORDER BY rowid DESC LIMIT 1`,
    )
    .get(reason) as { action: string; resource_id: string; reason: string } | null;
}

async function until(check: () => boolean, ms = 5000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error("condition not reached in time");
    await Bun.sleep(20);
  }
}

test("under isolation the image is written as the person, through the file helper, into the folder in their home", async () => {
  fsCalls.length = 0;
  const res = await paste("ada-sub", PNG, "image/png");
  expect(res.status).toBe(200);
  const body = (await res.json()) as {
    success: boolean;
    path: string;
    filename: string;
    size: number;
  };
  expect(body.success).toBe(true);
  expect(body.filename).toMatch(NAME_RE);
  expect(body.filename.endsWith(".png")).toBe(true);
  expect(body.path).toBe(join(homes.ada, FOLDER, body.filename));
  expect(body.size).toBe(PNG.length);
  expect(new Uint8Array(readFileSync(body.path))).toEqual(PNG);
  // Private folder, private file.
  expect(lstatSync(join(homes.ada, FOLDER)).mode & 0o777).toBe(0o700);
  expect(lstatSync(body.path).mode & 0o777).toBe(0o600);

  // Every helper call ran as ada's account, from her home.
  expect(fsCalls.length).toBeGreaterThan(0);
  for (const call of fsCalls) {
    expect(call).toMatchObject({
      username: "dk-clip-ada",
      uid: 64110,
      gid: 64110,
      profile: "fs",
      cwd: homes.ada,
    });
    expect(call.request.root).toBe(homes.ada);
  }
  expect(fsCalls.map((c) => c.request.op).slice(0, 2)).toEqual(["mkdir", "create"]);
  expect(fsCalls[0]!.request).toMatchObject({ path: FOLDER, mode: 0o700 });
  expect(fsCalls[1]!.request).toMatchObject({
    path: `${FOLDER}/${body.filename}`,
    mode: 0o600,
  });
  // Nothing went into the service's state folder.
  expect(serviceClipboardEntries()).toEqual([]);
});

test("a second paste (multipart, JPEG) reuses the folder that is already there", async () => {
  fsCalls.length = 0;
  const form = new FormData();
  form.append("image", new File([JPEG], "anything.jpg", { type: "image/jpeg" }));
  const res = await paste("ada-sub", form);
  expect(res.status).toBe(200);
  const body = (await res.json()) as { path: string; filename: string };
  expect(body.filename).toMatch(NAME_RE);
  expect(body.filename.endsWith(".jpg")).toBe(true);
  expect(body.path).toBe(join(homes.ada, FOLDER, body.filename));
  expect(existsSync(body.path)).toBe(true);
  expect(fsCalls.every((c) => c.uid === 64110)).toBe(true);
  expect(serviceClipboardEntries()).toEqual([]);
});

test("a paste removes the person's own clipboard images older than an hour, as that person, and nothing else", async () => {
  const folder = join(homes.ada, FOLDER);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const old = join(folder, "clipboard-1000-old1.png");
  const oldNote = join(folder, "notes.txt");
  const fresh = join(folder, `clipboard-${Date.now()}-fresh1.png`);
  const target = join(elsewhere, "target.png");
  const oldLink = join(folder, "clipboard-1001-link1.png");
  writeFileSync(old, "old");
  writeFileSync(oldNote, "note");
  writeFileSync(fresh, "fresh");
  writeFileSync(target, "target");
  symlinkSync(target, oldLink);
  utimesSync(old, twoHoursAgo, twoHoursAgo);
  utimesSync(oldNote, twoHoursAgo, twoHoursAgo);
  lutimesSync(oldLink, twoHoursAgo, twoHoursAgo);

  fsCalls.length = 0;
  const res = await paste("ada-sub", PNG, "image/png");
  expect(res.status).toBe(200);
  await until(() => !existsSync(old));
  expect(existsSync(oldNote)).toBe(true);
  expect(existsSync(fresh)).toBe(true);
  expect(lstatSync(oldLink).isSymbolicLink()).toBe(true);
  expect(readFileSync(target, "utf8")).toBe("target");
  const deletes = fsCalls.filter((c) => c.request.op === "delete");
  expect(deletes.map((c) => c.request.path)).toEqual([`${FOLDER}/clipboard-1000-old1.png`]);
  expect(deletes.every((c) => c.uid === 64110 && c.request.root === homes.ada)).toBe(true);
  rmSync(oldLink);
  rmSync(target);
});

test("an old file whose name this route could not have given (seven characters after the time) is kept", async () => {
  const folder = join(homes.ada, FOLDER);
  const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
  const old = join(folder, "clipboard-1002-old2.png");
  const notOurs = join(folder, "clipboard-1003-abcdefg.png");
  writeFileSync(old, "old");
  writeFileSync(notOurs, "keep");
  utimesSync(old, twoHoursAgo, twoHoursAgo);
  utimesSync(notOurs, twoHoursAgo, twoHoursAgo);
  fsCalls.length = 0;
  const res = await paste("ada-sub", PNG, "image/png");
  expect(res.status).toBe(200);
  await until(() => !existsSync(old));
  expect(existsSync(notOurs)).toBe(true);
  expect(fsCalls.filter((c) => c.request.op === "delete").map((c) => c.request.path)).toEqual([
    `${FOLDER}/clipboard-1002-old2.png`,
  ]);
  rmSync(notOurs);
});

test("a link planted where the folder should be is refused by the helper; nothing is written anywhere", async () => {
  fsCalls.length = 0;
  const res = await paste("ben-sub", PNG, "image/png");
  expect(res.status).toBe(403);
  expect(((await res.json()) as { reason: string }).reason).toBe("escape_denied");
  expect(readdirSync(elsewhere)).toEqual([]);
  expect(fsCalls.every((c) => c.uid === 64120)).toBe(true);
  expect(serviceClipboardEntries()).toEqual([]);
});

test("a person whose home is not a root they may use is refused and audited; nothing is written", async () => {
  fsCalls.length = 0;
  const res = await paste("cy-sub", PNG, "image/png");
  expect(res.status).toBe(403);
  expect(((await res.json()) as { reason: string }).reason).toBe("clipboard_home_not_root");
  expect(fsCalls).toEqual([]);
  expect(existsSync(join(homes.cy, FOLDER))).toBe(false);
  expect(lastDeny("clipboard_home_not_root")).toMatchObject({
    action: "clipboard.write",
    resource_id: "clipboard",
  });
  expect(serviceClipboardEntries()).toEqual([]);
});

test("a paste whose home folder could not be looked up is refused with 503 and audited; nothing is written", async () => {
  fsCalls.length = 0;
  // The account check before the paste answers; the lookup of the home fails.
  lookupsBeforeFailure = 1;
  try {
    const res = await paste("ada-sub", PNG, "image/png");
    expect(res.status).toBe(503);
    expect(((await res.json()) as { reason: string }).reason).toBe("os_account_unchecked");
  } finally {
    lookupsBeforeFailure = null;
  }
  expect(fsCalls).toEqual([]);
  expect(lastDeny("os_account_unchecked")).toMatchObject({
    action: "clipboard.write",
    resource_id: "clipboard",
  });
});

// A disabled person is refused before the route is reached, with that row.
const REFUSED_PASTE = ["account.refused", "POST /api/clipboard/image"] as const;

for (const [who, sub, reason, [action, resource]] of [
  ["an uninvited identity", "mallory-sub", "os_mapping_required", ["surface.access", "clipboard"]],
  ["a member without a Unix account link", "dee-sub", "os_mapping_required", ["surface.access", "clipboard"]],
  ["a disabled person", "eve-sub", "user_disabled", REFUSED_PASTE],
] as const) {
  test(`${who} is refused before anything is written, and the refusal is audited like an upload's`, async () => {
    fsCalls.length = 0;
    const before = (
      db
        .query(
          "SELECT COUNT(*) AS n FROM audit_events WHERE action = ? AND resource_id = ? AND decision = 'deny' AND reason = ?",
        )
        .get(action, resource, reason) as { n: number }
    ).n;
    const res = await paste(sub, PNG, "image/png");
    expect(res.status).toBe(403);
    expect(((await res.json()) as { reason: string }).reason).toBe(reason);
    expect(fsCalls).toEqual([]);
    expect(serviceClipboardEntries()).toEqual([]);
    expect(existsSync(join(homes.eve, FOLDER))).toBe(false);
    const after = (
      db
        .query(
          "SELECT COUNT(*) AS n FROM audit_events WHERE action = ? AND resource_id = ? AND decision = 'deny' AND reason = ?",
        )
        .get(action, resource, reason) as { n: number }
    ).n;
    expect(after).toBe(before + 1);
  });
}

test("under isolation an oversized image and a wrong type are refused as today, with nothing written", async () => {
  fsCalls.length = 0;
  const big = new Uint8Array(10 * 1024 * 1024 + 1);
  const tooLarge = await paste("ada-sub", big, "image/png");
  expect(tooLarge.status).toBe(400);
  expect(((await tooLarge.json()) as { error: string }).error).toBe("Image too large (max 10MB)");

  const wrongType = await paste("ada-sub", "not an image", "text/plain");
  expect(wrongType.status).toBe(400);
  expect(((await wrongType.json()) as { error: string }).error).toBe(
    "Invalid image type. Allowed: PNG, JPEG, GIF, WEBP",
  );

  const form = new FormData();
  form.append("image", new File(["<svg/>"], "x.svg", { type: "image/svg+xml" }));
  const wrongPart = await paste("ada-sub", form);
  expect(wrongPart.status).toBe(400);
  expect(((await wrongPart.json()) as { error: string }).error).toBe("Invalid image type");

  // Bytes that are not the kind the name says, and an empty picture: refused
  // before the helper is asked for anything.
  const notJpeg = new FormData();
  notJpeg.append("image", new File([PNG], "anything.jpg", { type: "image/jpeg" }));
  const mismatch = await paste("ada-sub", notJpeg);
  expect(mismatch.status).toBe(400);
  expect(((await mismatch.json()) as { reason: string }).reason).toBe("image_content_mismatch");
  const empty = await paste("ada-sub", new Uint8Array(0), "image/png");
  expect(empty.status).toBe(400);
  expect(((await empty.json()) as { reason: string }).reason).toBe("image_empty");

  expect(fsCalls.filter((c) => c.request.op === "create")).toEqual([]);
  expect(serviceClipboardEntries()).toEqual([]);
});

// Whom these refusals name: the person, whose id is not the login's id. A
// login without a person keeps its own id, the only one there is.
function personOf(sub: string): string {
  const row = db
    .query(
      "SELECT user_id FROM auth_identities WHERE provider = 'cloudflare_access' AND issuer = ? AND provider_subject = ?",
    )
    .get(TEAM, sub) as { user_id: string };
  expect(row.user_id).not.toBe(sub);
  return row.user_id;
}

function newestAuditRowId(): number {
  return (db.query("SELECT MAX(rowid) AS id FROM audit_events").get() as { id: number }).id;
}

/** "who action resource reason" of each refusal after the row `after`. */
function refusalsAfter(after: number): string[] {
  return (
    db
      .query(
        `SELECT actor_user_id AS who, action, resource_id AS resource, reason
           FROM audit_events WHERE rowid > ? AND decision = 'deny' ORDER BY rowid`,
      )
      .all(after) as Array<{ who: string; action: string; resource: string; reason: string }>
  ).map((r) => `${r.who} ${r.action} ${r.resource} ${r.reason}`);
}

test("a refused paste under isolation names the person; a login without a person keeps its own id", async () => {
  const start = newestAuditRowId();
  expect((await paste("cy-sub", PNG, "image/png")).status).toBe(403);
  expect((await paste("eve-sub", PNG, "image/png")).status).toBe(403);
  expect((await paste("mallory-sub", PNG, "image/png")).status).toBe(403);
  lookupsBeforeFailure = 1;
  try {
    expect((await paste("ada-sub", PNG, "image/png")).status).toBe(503);
  } finally {
    lookupsBeforeFailure = null;
  }
  expect(refusalsAfter(start)).toEqual([
    `${personOf("cy-sub")} clipboard.write clipboard clipboard_home_not_root`,
    `${personOf("eve-sub")} ${REFUSED_PASTE.join(" ")} user_disabled`,
    "mallory-sub surface.access clipboard os_mapping_required",
    `${personOf("ada-sub")} clipboard.write clipboard os_account_unchecked`,
  ]);
});

test("a surface that isolation leaves out is refused and counted under the person", async () => {
  const start = newestAuditRowId();
  const asAda = async (path: string, body?: unknown) =>
    app.fetch(
      new Request(`http://deckterm.test${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: {
          "cf-access-jwt-assertion": await signJwt("ada-sub"),
          ...(body === undefined ? {} : { "content-type": "application/json" }),
        },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }),
    );
  expect((await asAda(`/api/files/tree?cwd=${encodeURIComponent(homes.ada)}`)).status).toBe(403);
  expect((await asAda("/api/tasks", { projectRoot: homes.ada })).status).toBe(403);
  expect((await asAda("/api/git/fetch", { cwd: homes.ada })).status).toBe(403);
  const ada = personOf("ada-sub");
  expect(refusalsAfter(start)).toEqual([
    `${ada} surface.access files_tree os_isolation_pending`,
    `${ada} surface.access tasks os_isolation_unsupported`,
    `${ada} surface.access git.fetch os_isolation_unsupported`,
  ]);
  const counted = db
    .query(
      "SELECT actor_user_id AS who, surface, count FROM os_isolation_deny_counters WHERE surface IN ('files_tree', 'tasks') ORDER BY surface",
    )
    .all();
  expect(counted).toEqual([
    { who: ada, surface: "files_tree", count: 1 },
    { who: ada, surface: "tasks", count: 1 },
  ]);
});

// Last: it creates the service's clipboard folder.
test("with isolation off the route writes where it always has, and the helper is not used", async () => {
  delete process.env.DECKTERM_OS_ISOLATION;
  try {
    fsCalls.length = 0;
    const res = await paste("ada-sub", PNG, "image/png");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { success: boolean; path: string; filename: string; size: number };
    expect(body.success).toBe(true);
    expect(body.filename).toMatch(NAME_RE);
    expect(body.path).toBe(join(stateDir, "clipboard", body.filename));
    expect(body.size).toBe(PNG.length);
    expect(new Uint8Array(readFileSync(body.path))).toEqual(PNG);
    expect(lstatSync(body.path).mode & 0o777).toBe(0o600);
    expect(fsCalls).toEqual([]);
  } finally {
    process.env.DECKTERM_OS_ISOLATION = "1";
  }
});

// The paste gate with isolation off: a known, enabled person, the legacy
// bypass, or the edge-protected tunnel mode; everyone else is refused and
// audited before the body is read and before anything is written. These run
// after the case above, so the service's clipboard folder already exists.

function clipboardWriteRows(): {
  actor_user_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string;
  decision: string;
  reason: string;
  data_json: string;
}[] {
  return db
    .query(
      `SELECT actor_user_id, action, resource_type, resource_id, decision, reason, data_json
       FROM audit_events WHERE action = 'clipboard.write' ORDER BY rowid`,
    )
    .all() as any;
}

async function withEnv<T>(
  changes: Record<string, string | undefined>,
  run: () => Promise<T>,
): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const [key, value] of Object.entries(changes)) {
    saved[key] = process.env[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
  try {
    return await run();
  } finally {
    for (const [key, value] of Object.entries(saved)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
}

const ISOLATION_OFF = {
  DECKTERM_OS_ISOLATION: undefined,
  DECKTERM_LEGACY_NO_BOOTSTRAP: undefined,
  DECKTERM_PUBLISH_MODE: undefined,
};

for (const [who, sub, reason] of [
  ["an uninvited identity", "mallory-sub", "known_user_required"],
  ["a disabled person", "eve-sub", "user_disabled"],
] as const) {
  test(`with isolation off ${who} is refused before the body is read, audited, and nothing is written`, async () => {
    await withEnv(ISOLATION_OFF, async () => {
      fsCalls.length = 0;
      const filesBefore = serviceClipboardEntries();
      const rowsBefore = clipboardWriteRows().length;
      const start = newestAuditRowId();

      const res = await paste(sub, PNG, "image/png");
      expect(res.status).toBe(403);
      expect(await res.json()).toMatchObject(
        reason === "user_disabled" ? { reason, resourceType: "server" } : { reason, surface: "clipboard" },
      );

      // A wrong content type is refused by the gate (403), not by the body
      // checks (400): the body is never looked at.
      const wrongType = await paste(sub, "not an image", "text/plain");
      expect(wrongType.status).toBe(403);
      expect(((await wrongType.json()) as { reason: string }).reason).toBe(reason);

      expect(serviceClipboardEntries()).toEqual(filesBefore);
      expect(fsCalls).toEqual([]);
      const rows = clipboardWriteRows().slice(rowsBefore);
      if (reason === "user_disabled") {
        // Refused before the route is reached: one row for both.
        expect(rows).toEqual([]);
        expect(refusalsAfter(start)).toEqual([`${personOf(sub)} ${REFUSED_PASTE.join(" ")} ${reason}`]);
        return;
      }
      expect(rows.length).toBe(2);
      for (const row of rows) {
        expect(row).toMatchObject({
          action: "clipboard.write",
          resource_type: "surface",
          resource_id: "clipboard",
          decision: "deny",
          reason,
        });
        expect(JSON.parse(row.data_json)).toEqual({
          osIsolation: false,
          actorSource: "cloudflare_access",
        });
      }
    });
  });
}

test("with isolation off a known, enabled member pastes into the service's folder, with no audit row", async () => {
  await withEnv(ISOLATION_OFF, async () => {
    fsCalls.length = 0;
    const rowsBefore = clipboardWriteRows().length;
    const res = await paste("dee-sub", PNG, "image/png");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; filename: string };
    expect(body.filename).toMatch(NAME_RE);
    expect(body.path).toBe(join(stateDir, "clipboard", body.filename));
    expect(new Uint8Array(readFileSync(body.path))).toEqual(PNG);
    expect(serviceClipboardEntries()).toContain(body.filename);
    expect(clipboardWriteRows().length).toBe(rowsBefore);
    expect(fsCalls).toEqual([]);
  });
});

test("with isolation off and the legacy bypass on, an identity without a user row still pastes", async () => {
  await withEnv({ ...ISOLATION_OFF, DECKTERM_LEGACY_NO_BOOTSTRAP: "1" }, async () => {
    const rowsBefore = clipboardWriteRows().length;
    const res = await paste("mallory-sub", PNG, "image/png");
    expect(res.status).toBe(200);
    const body = (await res.json()) as { path: string; filename: string };
    expect(body.path).toBe(join(stateDir, "clipboard", body.filename));
    expect(existsSync(body.path)).toBe(true);
    expect(clipboardWriteRows().length).toBe(rowsBefore);
  });
});

test("with isolation off in the edge-protected tunnel mode, an identity without a user row pastes and a disabled person is refused", async () => {
  await withEnv({ ...ISOLATION_OFF, DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }, async () => {
    const rowsBefore = clipboardWriteRows().length;
    const allowed = await paste("mallory-sub", PNG, "image/png");
    expect(allowed.status).toBe(200);
    const body = (await allowed.json()) as { path: string; filename: string };
    expect(body.path).toBe(join(stateDir, "clipboard", body.filename));
    expect(existsSync(body.path)).toBe(true);
    expect(clipboardWriteRows().length).toBe(rowsBefore);

    const filesBefore = serviceClipboardEntries();
    const start = newestAuditRowId();
    const refused = await paste("eve-sub", PNG, "image/png");
    expect(refused.status).toBe(403);
    expect(await refused.json()).toMatchObject({
      reason: "user_disabled",
      resourceType: "server",
    });
    expect(serviceClipboardEntries()).toEqual(filesBefore);
    expect(clipboardWriteRows().length).toBe(rowsBefore);
    expect(refusalsAfter(start)).toEqual([`${personOf("eve-sub")} ${REFUSED_PASTE.join(" ")} user_disabled`]);
  });
});
