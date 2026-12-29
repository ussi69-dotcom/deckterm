import { afterEach, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  expectedVersionsHold,
  settingsVersions as standInVersions,
} from "../../tests/settings-versions";
import { E2E_RUN_ACTOR_PREFIX, type DeckTermActor } from "./foundation-actors";
import {
  createInvitedUser,
  IdentityConflictError,
  initializeFoundationState,
  migrateFoundationDb,
  setUserSettings,
} from "./foundation-state";
import {
  carryOverLoginSettings,
  PERSON_LIST_LIMITS,
  readSettings,
  readSettingsRows,
  resolveSettingsOwner,
  SETTINGS_MAX_KEYS_PER_OWNER,
  SETTINGS_MAX_TOTAL_BYTES_PER_OWNER,
  settingsVersions,
  settingsOwnerTag,
  validatePersonListSetting,
  writeSettings,
} from "./person-settings";

// Audit row M6: settings are kept per person (users.id) wherever a login
// resolves to a person, and per login only where none does. Rows stored under
// a login key before this change are carried over once, and only to the
// person that login belongs to now and belonged to when the row was written.

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

async function freshDb(): Promise<Database> {
  const dir = await mkdtemp(join(tmpdir(), "dk-pset-"));
  dirs.push(dir);
  const state = await initializeFoundationState({
    stateDir: join(dir, "s"),
    allowedFileRoots: [dir],
    env: {},
  });
  return state.db;
}

const OLD = "2020-01-01T00:00:00.000Z";
const LATER = () => new Date(Date.now() + 60_000).toISOString();

function tunnel(email: string): DeckTermActor {
  return { id: email, email, source: "cloudflare_tunnel" };
}

function addUser(db: Database, id: string, role = "owner"): void {
  const now = new Date().toISOString();
  db.query(
    "INSERT INTO users (id, email, display_name, role, created_at, updated_at) VALUES (?, ?, NULL, ?, ?, ?)",
  ).run(id, id, role, now, now);
}

function addIdentity(
  db: Database,
  userId: string,
  provider: string,
  issuer: string,
  subject: string,
  createdAt = new Date().toISOString(),
): void {
  db.query(
    `INSERT INTO auth_identities
      (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, NULL, ?, ?)`,
  ).run(`ident_${crypto.randomUUID()}`, provider, issuer, subject, userId, createdAt, createdAt);
}

function oldRow(db: Database, loginKey: string, key: string, value: unknown, updatedAt: string) {
  db.query(
    "INSERT INTO user_settings (user_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run(loginKey, key, JSON.stringify(value), updatedAt);
}

function oldRows(db: Database, loginKey: string): Record<string, unknown> {
  const rows = db
    .query("SELECT key, value_json FROM user_settings WHERE user_id = ?")
    .all(loginKey) as Array<{ key: string; value_json: string }>;
  return Object.fromEntries(rows.map((r) => [r.key, JSON.parse(r.value_json)]));
}

function personRowCount(db: Database): number {
  return (db.query("SELECT COUNT(*) AS n FROM person_settings").get() as { n: number }).n;
}

test("a login with no person keeps its own rows under its login key, as before", async () => {
  const db = await freshDb();
  const actor: DeckTermActor = { id: "anonymous", email: "anonymous", source: "legacy_dev" };
  setUserSettings(db, "anonymous", { "dock.height": 30 });

  const owner = resolveSettingsOwner(db, actor, {});
  expect(owner).toEqual({ kind: "login", loginKey: "anonymous" });
  expect(readSettings(db, owner)).toEqual({ "dock.height": 30 });
  writeSettings(db, owner, { "dock.enabled": true });
  expect(oldRows(db, "anonymous")).toEqual({ "dock.height": 30, "dock.enabled": true });
  expect(personRowCount(db)).toBe(0);
});

test("the first owner's rows are carried over whatever their age, and stay in the old table", async () => {
  const db = await freshDb();
  // The setup-token owner: users.id is the login key itself.
  addUser(db, "owner@example.com");
  oldRow(db, "owner@example.com", "dock.height", 33, OLD);
  oldRow(db, "owner@example.com", "windows.layout", { git: { x: 1 } }, OLD);

  const owner = resolveSettingsOwner(db, tunnel("owner@example.com"), {});
  expect(owner.kind).toBe("person");
  if (owner.kind !== "person") return;
  expect(owner.personId).toBe("owner@example.com");
  expect(readSettings(db, owner)).toEqual({
    "dock.height": 33,
    "windows.layout": { git: { x: 1 } },
  });
  // Copied, never moved: a rollback to the previous release still finds them.
  expect(oldRows(db, "owner@example.com")).toEqual({
    "dock.height": 33,
    "windows.layout": { git: { x: 1 } },
  });
  expect(personRowCount(db)).toBe(2);
});

test("a person added later gets only the rows their login wrote after it was linked to them", async () => {
  const db = await freshDb();
  addUser(db, "owner@example.com");
  oldRow(db, "member@example.com", "before.link", 1, OLD);
  const { user } = createInvitedUser(db, {
    provider: "cloudflare_tunnel",
    issuer: "",
    subject: "member@example.com",
    role: "member",
  });
  oldRow(db, "member@example.com", "after.link", 2, LATER());

  const owner = resolveSettingsOwner(db, tunnel("member@example.com"), {});
  expect(owner.kind === "person" && owner.personId).toBe(user.id);
  expect(readSettings(db, owner)).toEqual({ "after.link": 2 });
  // The row from before the link is not handed over, and not removed.
  expect(oldRows(db, "member@example.com")["before.link"]).toBe(1);
});

test("rows under another person's id are never carried, even when a login now points here", async () => {
  const db = await freshDb();
  addUser(db, "user_q", "member");
  addUser(db, "user_p", "member");
  // user_q's own rows from before the change (a company sign-in login key is
  // its person's id), written after the identity row below was created.
  addIdentity(db, "user_p", "cloudflare_tunnel", "", "moved@example.com", OLD);
  oldRow(db, "user_q", "dock.height", 7, LATER());
  const owner = {
    kind: "person" as const,
    personId: "user_p",
    loginKey: "user_q",
    linkedSince: OLD,
  };
  expect(carryOverLoginSettings(db, owner)).toBe(0);
  expect(readSettings(db, owner)).toEqual({});
});

test("when an old row and a person row exist for one key, the person row wins", async () => {
  const db = await freshDb();
  addUser(db, "owner@example.com");
  oldRow(db, "owner@example.com", "dock.height", 10, OLD);
  oldRow(db, "owner@example.com", "dock.enabled", false, OLD);
  db.query(
    "INSERT INTO person_settings (person_id, key, value_json, updated_at) VALUES (?, ?, ?, ?)",
  ).run("owner@example.com", "dock.height", "99", new Date().toISOString());

  const owner = resolveSettingsOwner(db, tunnel("owner@example.com"), {});
  expect(readSettings(db, owner)).toEqual({ "dock.height": 99, "dock.enabled": false });
  expect(oldRows(db, "owner@example.com")["dock.height"]).toBe(10);
});

test("a person with no old rows starts empty, and a write lands in the person table only", async () => {
  const db = await freshDb();
  const { user } = createInvitedUser(db, {
    provider: "cloudflare_tunnel",
    issuer: "",
    subject: "new@example.com",
    role: "member",
  });
  const owner = resolveSettingsOwner(db, tunnel("new@example.com"), {});
  expect(readSettings(db, owner)).toEqual({});
  writeSettings(db, owner, { "dock.height": 5 });
  expect(readSettings(db, owner)).toEqual({ "dock.height": 5 });
  expect(oldRows(db, "new@example.com")).toEqual({});
  expect(oldRows(db, user.id)).toEqual({});
});

test("two logins of one person read one set; the login used first wins a key both had", async () => {
  const db = await freshDb();
  const { user } = createInvitedUser(db, {
    provider: "cloudflare_tunnel",
    issuer: "",
    subject: "first@example.com",
    role: "member",
  });
  addIdentity(db, user.id, "cloudflare_tunnel", "", "second@example.com");
  oldRow(db, "first@example.com", "dock.height", 1, LATER());
  oldRow(db, "second@example.com", "dock.height", 2, LATER());
  oldRow(db, "second@example.com", "only.second", true, LATER());

  const first = resolveSettingsOwner(db, tunnel("first@example.com"), {});
  const second = resolveSettingsOwner(db, tunnel("second@example.com"), {});
  expect(readSettings(db, first)).toEqual({ "dock.height": 1 });
  expect(readSettings(db, second)).toEqual({ "dock.height": 1, "only.second": true });
  expect(readSettings(db, first)).toEqual({ "dock.height": 1, "only.second": true });
  expect(settingsOwnerTag(first)).toBe(settingsOwnerTag(second));
});

test("a key the person deletes is not carried over again", async () => {
  const db = await freshDb();
  addUser(db, "owner@example.com");
  oldRow(db, "owner@example.com", "dock.height", 33, OLD);
  const owner = resolveSettingsOwner(db, tunnel("owner@example.com"), {});
  expect(readSettings(db, owner)["dock.height"]).toBe(33);
  writeSettings(db, owner, { "dock.height": null });
  expect(readSettings(db, owner)["dock.height"]).toBeUndefined();
  expect(carryOverLoginSettings(db, owner)).toBe(0);
  expect(readSettings(db, owner)["dock.height"]).toBeUndefined();
});

test("a write before any read still carries the old rows first, so the write is not shadowed", async () => {
  const db = await freshDb();
  addUser(db, "owner@example.com");
  oldRow(db, "owner@example.com", "dock.height", 33, OLD);
  oldRow(db, "owner@example.com", "dock.enabled", true, OLD);
  const owner = resolveSettingsOwner(db, tunnel("owner@example.com"), {});
  writeSettings(db, owner, { "dock.height": null, "theme.x": 1 });
  expect(readSettings(db, owner)).toEqual({ "dock.enabled": true, "theme.x": 1 });
});

test("a login that resolves to nobody never reads a person's rows, even under the same string", async () => {
  const db = await freshDb();
  const { user } = createInvitedUser(db, {
    provider: "cloudflare_tunnel",
    issuer: "",
    subject: "member@example.com",
    role: "member",
  });
  const member = resolveSettingsOwner(db, tunnel("member@example.com"), {});
  writeSettings(db, member, { secret: 1 });
  // A pending company sign-in has its own login key; nothing resolves.
  const pending: DeckTermActor = {
    id: "oidc-pending:0123456789abcdef",
    email: "",
    source: "oidc",
    issuer: "",
    subject: "",
  };
  const stranger = resolveSettingsOwner(db, pending, {});
  expect(stranger).toEqual({ kind: "login", loginKey: "oidc-pending:0123456789abcdef" });
  expect(readSettings(db, stranger)).toEqual({});
  // Even a login key equal to the person's id reads only the old table.
  expect(readSettings(db, { kind: "login", loginKey: user.id })).toEqual({});
  expect(settingsOwnerTag({ kind: "login", loginKey: user.id })).not.toBe(
    settingsOwnerTag(member),
  );
});

test("a Playwright run keeps its own namespace even when the legacy login has a person", async () => {
  const db = await freshDb();
  addUser(db, "anonymous");
  // The plain legacy login resolves to its person (and records its identity
  // row, so the run's actor below would resolve to that person too).
  const legacy = resolveSettingsOwner(
    db,
    { id: "anonymous", email: "anonymous", source: "legacy_dev" },
    {},
  );
  expect(legacy.kind === "person" && legacy.personId).toBe("anonymous");
  const runKey = `${E2E_RUN_ACTOR_PREFIX}${"a".repeat(32)}`;
  const actor: DeckTermActor = { id: runKey, email: "anonymous", source: "legacy_dev" };
  expect(resolveSettingsOwner(db, actor, {})).toEqual({ kind: "login", loginKey: runKey });
});

test("an identity conflict is refused, not answered under some key", async () => {
  const db = await freshDb();
  addUser(db, "user_a", "admin");
  addUser(db, "user_b", "member");
  addIdentity(db, "user_a", "cloudflare_access", "team", "sub-1");
  addIdentity(db, "user_b", "cloudflare_access", "", "sub-1");
  const actor: DeckTermActor = { id: "sub-1", email: "x@example.com", source: "cloudflare_access" };
  expect(() =>
    resolveSettingsOwner(db, actor, { CF_ACCESS_TEAM_NAME: "team" }),
  ).toThrow(IdentityConflictError);
});

test("rows of a removed person are deleted at the next start, so a reused id starts empty", async () => {
  const db = await freshDb();
  addUser(db, "gone@example.com", "member");
  const owner = resolveSettingsOwner(db, tunnel("gone@example.com"), {});
  writeSettings(db, owner, { "dock.height": 1 });
  expect(personRowCount(db)).toBe(1);
  db.query("DELETE FROM users WHERE id = ?").run("gone@example.com");
  migrateFoundationDb(db);
  expect(personRowCount(db)).toBe(0);
  expect(
    (db.query("SELECT COUNT(*) AS n FROM person_settings_carryover").get() as { n: number }).n,
  ).toBe(0);
});

test("the owner tag differs between people and between a person and a login", () => {
  const a = settingsOwnerTag({ kind: "person", personId: "p1", loginKey: "x", linkedSince: null });
  const b = settingsOwnerTag({ kind: "person", personId: "p2", loginKey: "x", linkedSince: null });
  const c = settingsOwnerTag({ kind: "login", loginKey: "p1" });
  expect(a).toMatch(/^[0-9a-f]{32}$/);
  expect(new Set([a, b, c]).size).toBe(3);
});

test("saved commands and recent folders are bounded and shaped; other keys are not checked here", () => {
  const ok = validatePersonListSetting;
  expect(ok("dock.height", 5)).toBeNull();
  expect(ok("palette.savedCommands", [{ name: "deploy", command: "git push" }])).toBeNull();
  expect(ok("palette.savedCommands", null)).toBeNull();
  expect(ok("palette.savedCommands", {})).not.toBeNull();
  const many = Array.from({ length: PERSON_LIST_LIMITS.savedCommands + 1 }, (_, i) => ({
    name: `c${i}`,
    command: "x",
  }));
  expect(ok("palette.savedCommands", many)).not.toBeNull();
  expect(ok("palette.savedCommands", [{ name: "", command: "x" }])).not.toBeNull();
  expect(ok("palette.savedCommands", [{ name: "a", command: "" }])).not.toBeNull();
  expect(
    ok("palette.savedCommands", [{ name: "a".repeat(PERSON_LIST_LIMITS.commandNameLength + 1), command: "x" }]),
  ).not.toBeNull();
  expect(
    ok("palette.savedCommands", [{ name: "a", command: "x".repeat(PERSON_LIST_LIMITS.commandLength + 1) }]),
  ).not.toBeNull();
  expect(ok("palette.savedCommands", [{ name: "a", command: 1 }])).not.toBeNull();
  expect(ok("palette.savedCommands", [{ name: "a", command: "x", run: true }])).not.toBeNull();

  const folder = { cwd: "/srv/project", label: "project", lastUsedAt: 1 };
  expect(ok("workspace.recentFolders", [folder])).toBeNull();
  expect(
    ok("workspace.recentFolders", Array.from({ length: PERSON_LIST_LIMITS.recentFolders + 1 }, (_, i) => ({ ...folder, cwd: `/f${i}` }))),
  ).not.toBeNull();
  expect(ok("workspace.recentFolders", [{ ...folder, cwd: "relative" }])).not.toBeNull();
  expect(ok("workspace.recentFolders", [{ ...folder, lastUsedAt: Number.NaN }])).not.toBeNull();
  expect(ok("workspace.recentFolders", [{ ...folder, extra: 1 }])).not.toBeNull();
  expect(ok("workspace.recentFolders", "x")).not.toBeNull();
});

test("a write whose expected list version is stale writes none of its keys, for a person and for a login", async () => {
  const db = await freshDb();
  addUser(db, "owner@example.com");
  const person = resolveSettingsOwner(db, tunnel("owner@example.com"), {});
  const login = { kind: "login" as const, loginKey: "nobody@example.com" };
  for (const owner of [person, login]) {
    expect(writeSettings(db, owner, { "palette.savedCommands": [{ name: "a", command: "x" }] })).toEqual({ ok: true });
    const version = settingsVersions(readSettingsRows(db, owner))["palette.savedCommands"];
    expect(typeof version).toBe("string");
    const refused = writeSettings(
      db,
      owner,
      { "palette.savedCommands": [], "dock.height": 3 },
      new Date(),
      { "palette.savedCommands": null },
    );
    expect(refused).toEqual({ ok: false, reason: "settings_changed" });
    expect(readSettings(db, owner)).toEqual({ "palette.savedCommands": [{ name: "a", command: "x" }] });
    expect(
      writeSettings(db, owner, { "dock.height": 3 }, new Date(), { "palette.savedCommands": version }),
    ).toEqual({ ok: true });
    expect(readSettings(db, owner)["dock.height"]).toBe(3);
  }
});

test("the browser tests' stand-in gives the versions of the route and refuses the same writes", async () => {
  const db = await freshDb();
  const owner = { kind: "login" as const, loginKey: "nobody@example.com" };
  const settings = {
    "palette.savedCommands": [{ name: "a", command: "x" }],
    "dock.height": 3,
  };
  expect(standInVersions({})).toEqual({});
  expect(writeSettings(db, owner, settings)).toEqual({ ok: true });
  const versions = settingsVersions(readSettingsRows(db, owner));
  expect(Object.keys(versions)).toEqual(["palette.savedCommands"]);
  expect(standInVersions(settings)).toEqual(versions);
  for (const expected of [
    {},
    versions,
    { "palette.savedCommands": null },
    { "palette.savedCommands": "older" },
    { "workspace.recentFolders": null },
    { "workspace.recentFolders": "older" },
  ] as Array<Record<string, string | null>>) {
    const written = writeSettings(db, owner, {}, new Date(), expected);
    expect([expected, expectedVersionsHold(settings, expected)]).toEqual([expected, written.ok]);
  }
});

// The total bound per owner: what one person (or one login with no person)
// may hold over all requests, checked inside the write's transaction.

function boundOwners(db: Database) {
  addUser(db, "bound-owner@example.com");
  const person = resolveSettingsOwner(db, tunnel("bound-owner@example.com"), {});
  expect(person.kind).toBe("person");
  const login = { kind: "login" as const, loginKey: "bound-nobody@example.com" };
  return [person, login] as const;
}

// A string whose JSON text is exactly `length` characters long.
function textOfLength(length: number): string {
  return "x".repeat(length - 2);
}

function storeSize(db: Database, owner: ReturnType<typeof boundOwners>[number]) {
  const rows = readSettingsRows(db, owner);
  return {
    keys: rows.length,
    bytes: rows.reduce((sum, row) => sum + row.value_json.length, 0),
  };
}

test("an owner holds at most the key bound; a replace or a swap that does not grow is still written", async () => {
  const db = await freshDb();
  for (const owner of boundOwners(db)) {
    const full: Record<string, unknown> = {};
    for (let i = 0; i < SETTINGS_MAX_KEYS_PER_OWNER; i += 1) full[`k.${i}`] = 1;
    expect(writeSettings(db, owner, full)).toEqual({ ok: true });
    expect(storeSize(db, owner).keys).toBe(SETTINGS_MAX_KEYS_PER_OWNER);

    expect(writeSettings(db, owner, { "k.extra": 1 })).toEqual({
      ok: false,
      reason: "settings_full",
    });
    // Nothing of a refused write is stored, also not its other keys.
    expect(writeSettings(db, owner, { "k.0": 2, "k.extra": 1 })).toEqual({
      ok: false,
      reason: "settings_full",
    });
    let settings = readSettings(db, owner);
    expect(settings["k.extra"]).toBeUndefined();
    expect(settings["k.0"]).toBe(1);

    // At the bound: a replace of the same size, and a delete plus an add.
    expect(writeSettings(db, owner, { "k.0": 2 })).toEqual({ ok: true });
    expect(writeSettings(db, owner, { "k.1": null, "k.swap": 3 })).toEqual({ ok: true });
    settings = readSettings(db, owner);
    expect(settings["k.0"]).toBe(2);
    expect(settings["k.1"]).toBeUndefined();
    expect(settings["k.swap"]).toBe(3);
    expect(storeSize(db, owner).keys).toBe(SETTINGS_MAX_KEYS_PER_OWNER);
  }
});

test("an owner holds at most the byte bound, counted as the JSON text of every value", async () => {
  const db = await freshDb();
  for (const owner of boundOwners(db)) {
    const piece = 16_000;
    const pieces = Math.floor(SETTINGS_MAX_TOTAL_BYTES_PER_OWNER / piece);
    for (let i = 0; i < pieces; i += 1) {
      expect(writeSettings(db, owner, { [`big.${i}`]: textOfLength(piece) })).toEqual({ ok: true });
    }
    // Exactly at the bound is allowed.
    const rest = SETTINGS_MAX_TOTAL_BYTES_PER_OWNER - pieces * piece;
    expect(writeSettings(db, owner, { "big.rest": textOfLength(rest) })).toEqual({ ok: true });
    expect(storeSize(db, owner).bytes).toBe(SETTINGS_MAX_TOTAL_BYTES_PER_OWNER);

    // One more character is not, as a new key or as a longer value.
    expect(writeSettings(db, owner, { "tiny.key": 1 })).toEqual({ ok: false, reason: "settings_full" });
    expect(writeSettings(db, owner, { "big.0": textOfLength(piece + 1) })).toEqual({
      ok: false,
      reason: "settings_full",
    });
    expect(readSettings(db, owner)["tiny.key"]).toBeUndefined();
    expect(storeSize(db, owner).bytes).toBe(SETTINGS_MAX_TOTAL_BYTES_PER_OWNER);

    // A replace of the same size is written.
    const replaced = "y".repeat(piece - 2);
    expect(writeSettings(db, owner, { "big.0": replaced })).toEqual({ ok: true });
    expect(readSettings(db, owner)["big.0"]).toBe(replaced);
  }
});

test("an owner over the bound can delete and shrink but not grow", async () => {
  const db = await freshDb();
  // Stores filled before the bound existed: the login's own rows, and a
  // person's rows carried over from their login (setup-token owner: the
  // login key is the person id).
  addUser(db, "over-owner@example.com");
  const over = SETTINGS_MAX_KEYS_PER_OWNER + 10;
  db.transaction(() => {
    for (let i = 0; i < over; i += 1) {
      oldRow(db, "over-owner@example.com", `old.${i}`, textOfLength(100), OLD);
      oldRow(db, "over-nobody@example.com", `old.${i}`, textOfLength(100), OLD);
    }
  })();
  const person = resolveSettingsOwner(db, tunnel("over-owner@example.com"), {});
  expect(person.kind).toBe("person");
  const login = { kind: "login" as const, loginKey: "over-nobody@example.com" };
  for (const owner of [person, login]) {
    expect(storeSize(db, owner).keys).toBe(over);
    const before = readSettings(db, owner);

    // Growing: a new key, a longer value, or a swap that adds bytes.
    for (const growing of [
      { "new.key": 1 },
      { "old.0": textOfLength(101) },
      { "old.1": null, "new.longer": textOfLength(200) },
    ]) {
      expect(writeSettings(db, owner, growing)).toEqual({ ok: false, reason: "settings_full" });
      expect(readSettings(db, owner)).toEqual(before);
    }

    // Deleting and shrinking are written, though the store stays over.
    expect(writeSettings(db, owner, { "old.2": null })).toEqual({ ok: true });
    expect(writeSettings(db, owner, { "old.3": textOfLength(10) })).toEqual({ ok: true });
    expect(writeSettings(db, owner, { "old.4": null, "new.small": 1 })).toEqual({ ok: true });
    const after = readSettings(db, owner);
    expect(after["old.2"]).toBeUndefined();
    expect(after["old.3"]).toBe(textOfLength(10));
    expect(after["new.small"]).toBe(1);
    expect(storeSize(db, owner).keys).toBe(over - 1);
  }
  // The person's carried-over login rows stay as they were.
  expect(Object.keys(oldRows(db, "over-owner@example.com")).length).toBe(over);
});

test("a write refused by the bound leaves a list's version unchanged", async () => {
  const db = await freshDb();
  for (const owner of boundOwners(db)) {
    const full: Record<string, unknown> = {
      "palette.savedCommands": [{ name: "a", command: "x" }],
    };
    for (let i = 1; i < SETTINGS_MAX_KEYS_PER_OWNER; i += 1) full[`k.${i}`] = 1;
    expect(writeSettings(db, owner, full)).toEqual({ ok: true });
    const version = settingsVersions(readSettingsRows(db, owner))["palette.savedCommands"];
    expect(typeof version).toBe("string");

    const refused = writeSettings(
      db,
      owner,
      {
        "palette.savedCommands": [
          { name: "a", command: "x" },
          { name: "b", command: "y" },
        ],
        "k.extra": 1,
      },
      new Date(),
      { "palette.savedCommands": version },
    );
    expect(refused).toEqual({ ok: false, reason: "settings_full" });
    expect(settingsVersions(readSettingsRows(db, owner))["palette.savedCommands"]).toBe(version);
    expect(readSettings(db, owner)["palette.savedCommands"]).toEqual([{ name: "a", command: "x" }]);
  }
});
