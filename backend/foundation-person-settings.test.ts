import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, beforeAll, expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInvitedUser,
  initializeFoundationState,
} from "./services/foundation-state";

// Audit row M6 over HTTP: GET/PUT /api/settings are keyed by the person the
// login resolves to, carry a login's old rows over once, keep a login with no
// person on its old rows, return an opaque owner tag, and bound the saved
// commands and recent folders lists.
//
// Foundation state is a module-level singleton in server.ts, so this file runs
// as its own chained `bun test` invocation. Cloudflare tunnel mode: the login
// is the e-mail in the edge header, which a test can set per request.

let workDir: string;
let stateDir: string;
let memberId: string;
let app: { fetch: (req: Request) => Response | Promise<Response> };

const PRESERVED_ENV = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_RUNTIME_ENV",
] as const;
const previousEnv: Record<string, string | undefined> = {};

const OLD = "2020-01-01T00:00:00.000Z";

function withDb<T>(fn: (db: Database) => T): T {
  const db = new Database(join(stateDir, "deckterm.db"));
  try {
    return fn(db);
  } finally {
    db.close();
  }
}

function oldRow(db: Database, loginKey: string, key: string, value: unknown, at: string) {
  db.query(
    "INSERT INTO user_settings (user_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run(loginKey, key, JSON.stringify(value), at);
}

type SettingsBody = { settings: Record<string, unknown>; owner?: unknown };

async function getAs(email: string): Promise<SettingsBody> {
  const res = await app.fetch(
    new Request("http://deckterm.test/api/settings", {
      headers: { "cf-access-authenticated-user-email": email },
    }),
  );
  expect(res.status).toBe(200);
  return (await res.json()) as SettingsBody;
}

async function putAs(email: string, settings: Record<string, unknown>): Promise<Response> {
  return app.fetch(
    new Request("http://deckterm.test/api/settings", {
      method: "PUT",
      headers: {
        "cf-access-authenticated-user-email": email,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ settings }),
    }),
  );
}

beforeAll(async () => {
  for (const key of PRESERVED_ENV) previousEnv[key] = process.env[key];
  workDir = await mkdtemp(join(tmpdir(), "dk-psapi-"));
  stateDir = join(workDir, "s");
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = workDir;
  process.env.CF_ACCESS_REQUIRED = "0";
  process.env.DECKTERM_PUBLISH_MODE = "cloudflare-tunnel";
  delete process.env.DECKTERM_LEGACY_NO_BOOTSTRAP;
  delete process.env.DECKTERM_RUNTIME_ENV;

  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [workDir],
    env: {},
  });
  const db = state.db;
  const now = new Date().toISOString();
  // The setup-token owner of an existing server: users.id is the login key,
  // and their real settings sit under that key from before this release.
  db.query(
    "INSERT INTO users (id, email, display_name, role, created_at, updated_at) VALUES ('owner@example.com', 'owner@example.com', NULL, 'owner', ?, ?)",
  ).run(now, now);
  oldRow(db, "owner@example.com", "dock.height", 33, OLD);
  // A member added later: one row their login wrote before the link (not
  // theirs to inherit), one after.
  oldRow(db, "member@example.com", "stale.before.link", 1, OLD);
  memberId = createInvitedUser(db, {
    provider: "cloudflare_tunnel",
    issuer: "",
    subject: "member@example.com",
    role: "member",
  }).user.id;
  oldRow(db, "member@example.com", "kept.after.link", 2, new Date(Date.now() + 60_000).toISOString());
  // The member's second login.
  db.query(
    `INSERT INTO auth_identities
      (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
     VALUES ('ident_second', 'cloudflare_tunnel', '', 'member.second@example.com', ?, NULL, ?, ?)`,
  ).run(memberId, now, now);
  // A login nobody added.
  oldRow(db, "guest@example.com", "guest.key", 1, OLD);
  db.close();

  const { createWebApp } = await import("./server");
  app = createWebApp();
});

afterAll(async () => {
  await rm(workDir, { recursive: true, force: true });
  for (const key of PRESERVED_ENV) {
    if (previousEnv[key] === undefined) delete process.env[key];
    else process.env[key] = previousEnv[key];
  }
});

test("settings are keyed by the person, carried over once, and a login with no person keeps its own", async () => {
  // The owner's real settings survive the change of key.
  const owner = await getAs("owner@example.com");
  expect(owner.settings).toEqual({ "dock.height": 33 });
  expect(typeof owner.owner).toBe("string");
  withDb((db) => {
    const rows = db
      .query("SELECT person_id, key FROM person_settings ORDER BY key")
      .all();
    expect(rows).toEqual([{ person_id: "owner@example.com", key: "dock.height" }]);
    // Copied, not moved: the previous release still finds its row.
    expect(
      db.query("SELECT value_json FROM user_settings WHERE user_id = 'owner@example.com'").get(),
    ).toEqual({ value_json: "33" });
  });

  // The member reads only what their login wrote while it was theirs.
  const member = await getAs("member@example.com");
  expect(member.settings).toEqual({ "kept.after.link": 2 });
  expect(member.owner).not.toBe(owner.owner);

  // Writes of one person never reach another.
  expect((await putAs("member@example.com", { "dock.height": 5 })).status).toBe(200);
  expect((await getAs("owner@example.com")).settings["dock.height"]).toBe(33);
  withDb((db) => {
    expect(
      db
        .query("SELECT value_json FROM person_settings WHERE person_id = ? AND key = 'dock.height'")
        .get(memberId),
    ).toEqual({ value_json: "5" });
  });

  // The member's second login reads the same person's settings.
  const second = await getAs("member.second@example.com");
  expect(second.settings).toEqual({ "kept.after.link": 2, "dock.height": 5 });
  expect(second.owner).toBe(member.owner);

  // A login nobody added keeps its old rows, exactly as before.
  const guest = await getAs("guest@example.com");
  expect(guest.settings).toEqual({ "guest.key": 1 });
  expect(guest.owner).not.toBe(owner.owner);
  expect((await putAs("guest@example.com", { "guest.other": true })).status).toBe(200);
  withDb((db) => {
    expect(
      db.query("SELECT value_json FROM user_settings WHERE user_id = 'guest@example.com' AND key = 'guest.other'").get(),
    ).toEqual({ value_json: "true" });
    expect(
      (db.query("SELECT COUNT(*) AS n FROM person_settings WHERE key LIKE 'guest.%'").get() as { n: number }).n,
    ).toBe(0);
  });

  // A key the owner deletes stays deleted.
  expect((await putAs("owner@example.com", { "dock.height": null })).status).toBe(200);
  expect((await getAs("owner@example.com")).settings["dock.height"]).toBeUndefined();
});

test("saved commands and recent folders are stored per person and bounded by the server", async () => {
  const commands = [{ name: "deploy", command: "git push origin dev" }];
  const folders = [{ cwd: "/srv/project", label: "project", lastUsedAt: 1 }];
  const ok = await putAs("owner@example.com", {
    "palette.savedCommands": commands,
    "workspace.recentFolders": folders,
  });
  expect(ok.status).toBe(200);
  const owner = await getAs("owner@example.com");
  expect(owner.settings["palette.savedCommands"]).toEqual(commands);
  expect(owner.settings["workspace.recentFolders"]).toEqual(folders);
  const member = await getAs("member@example.com");
  expect(member.settings["palette.savedCommands"]).toBeUndefined();
  expect(member.settings["workspace.recentFolders"]).toBeUndefined();

  const tooMany = Array.from({ length: 101 }, (_, i) => ({ name: `c${i}`, command: "x" }));
  for (const bad of [
    { "palette.savedCommands": tooMany },
    { "palette.savedCommands": [{ name: "a", command: "x", extra: 1 }] },
    { "palette.savedCommands": "deploy" },
    { "workspace.recentFolders": [{ cwd: "relative", label: "r", lastUsedAt: 1 }] },
  ]) {
    const res = await putAs("member@example.com", bad);
    expect(res.status).toBe(400);
  }
  expect((await getAs("member@example.com")).settings["palette.savedCommands"]).toBeUndefined();
});
