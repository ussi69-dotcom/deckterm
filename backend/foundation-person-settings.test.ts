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
// commands and recent folders lists, and the total bound per owner.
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

test("a PUT that names another owner, or changes a list someone else changed since it was read, is refused and writes nothing", async () => {
  const put = (email: string, body: Record<string, unknown>) =>
    app.fetch(
      new Request("http://deckterm.test/api/settings", {
        method: "PUT",
        headers: {
          "cf-access-authenticated-user-email": email,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(body),
      }),
    );
  type Answer = SettingsBody & { versions?: Record<string, string>; reason?: string };
  const LIST = "palette.savedCommands";
  const owner = (await getAs("owner@example.com")) as Answer;
  const member = (await getAs("member@example.com")) as Answer;

  // Answers carry a version per list that has a value.
  const first = await put("owner@example.com", {
    settings: { [LIST]: [{ name: "a", command: "x" }] },
    owner: owner.owner,
  });
  expect(first.status).toBe(200);
  const firstBody = (await first.json()) as Answer;
  const v1 = firstBody.versions?.[LIST];
  expect(typeof v1).toBe("string");
  // A person with no list has no version for it.
  expect(member.versions).toEqual({});
  expect(((await getAs("owner@example.com")) as Answer).versions?.[LIST]).toBe(v1);

  // Another owner's tag: 409, nothing written, whatever the key.
  const foreign = await put("owner@example.com", {
    settings: { "fix2.marker": 1, [LIST]: [] },
    owner: member.owner,
  });
  expect(foreign.status).toBe(409);
  expect(((await foreign.json()) as Answer).reason).toBe("settings_owner_changed");
  const afterForeign = await getAs("owner@example.com");
  expect(afterForeign.settings["fix2.marker"]).toBeUndefined();
  expect(afterForeign.settings[LIST]).toEqual([{ name: "a", command: "x" }]);

  // expect that matches what is stored: written.
  const ok = await put("owner@example.com", {
    settings: { [LIST]: [{ name: "a", command: "x" }, { name: "b", command: "y" }] },
    expect: { [LIST]: v1, "workspace.recentFolders": firstBody.versions?.["workspace.recentFolders"] ?? null },
  });
  expect(ok.status).toBe(200);
  const v2 = ((await ok.json()) as Answer).versions?.[LIST];
  expect(v2).not.toBe(v1);

  // expect that no longer matches: 409 and none of the request's keys.
  for (const stale of [v1, null]) {
    const conflict = await put("owner@example.com", {
      settings: { [LIST]: [{ name: "c", command: "z" }], "fix2.other": true },
      expect: { [LIST]: stale },
    });
    expect(conflict.status).toBe(409);
    expect(((await conflict.json()) as Answer).reason).toBe("settings_changed");
  }
  const afterConflict = await getAs("owner@example.com");
  expect(afterConflict.settings[LIST]).toEqual([
    { name: "a", command: "x" },
    { name: "b", command: "y" },
  ]);
  expect(afterConflict.settings["fix2.other"]).toBeUndefined();

  // expect may name only the two lists, with a version or null; owner is text.
  for (const bad of [
    { settings: { "dock.height": 1 }, expect: { "dock.height": null } },
    { settings: { "dock.height": 1 }, expect: [] },
    { settings: { "dock.height": 1 }, expect: { [LIST]: 5 } },
    { settings: { "dock.height": 1 }, owner: 7 },
  ]) {
    expect((await put("owner@example.com", bad)).status).toBe(400);
  }
});

test("a store at its total bound refuses a write that grows it with 400 settings_full and keeps nothing of it", async () => {
  // A login with no person (user_settings) and a person (person_settings),
  // each filled to the key bound with direct rows.
  const now = new Date().toISOString();
  withDb((db) => {
    db.transaction(() => {
      const login = db.query(
        "INSERT INTO user_settings (user_id, key, value_json, updated_at) VALUES ('full@example.com', ?, '1', ?)",
      );
      const person = db.query(
        "INSERT OR IGNORE INTO person_settings (person_id, key, value_json, updated_at) VALUES (?, ?, '1', ?)",
      );
      for (let i = 0; i < 200; i += 1) {
        login.run(`fill.${i}`, now);
        person.run(memberId, `fill.${i}`, now);
      }
      // The member already holds a few keys: drop fill rows down to 200 keys.
      const held = (
        db.query("SELECT COUNT(*) AS n FROM person_settings WHERE person_id = ?").get(memberId) as { n: number }
      ).n;
      for (let i = 0; i < held - 200; i += 1) {
        db.query("DELETE FROM person_settings WHERE person_id = ? AND key = ?").run(memberId, `fill.${i}`);
      }
    })();
  });
  for (const email of ["full@example.com", "member@example.com"]) {
    expect(Object.keys((await getAs(email)).settings).length).toBe(200);
    const refused = await putAs(email, { "one.more": 1 });
    expect(refused.status).toBe(400);
    expect(await refused.json()).toEqual({ error: "settings store full", reason: "settings_full" });
    const after = (await getAs(email)).settings;
    expect(after["one.more"]).toBeUndefined();
    expect(Object.keys(after).length).toBe(200);
    // Deleting still works, and then the key fits.
    expect((await putAs(email, { "fill.199": null })).status).toBe(200);
    expect((await putAs(email, { "one.more": 1 })).status).toBe(200);
    expect((await getAs(email)).settings["one.more"]).toBe(1);
  }
});
