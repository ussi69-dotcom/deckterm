// Settings kept per person (audit row M6, finding F8; design
// docs/plans/2026-12-12-one-identity-key-design.md).
//
// Words: a "login" is the actor a request arrives as (foundation-actors.ts);
// its id is the "login key". A "person" is a users row; a login resolves to a
// person through resolveUserForActor, the lookup terminals and grants use.
//
// Where a person resolves, settings live in person_settings under the
// person's id. Where none does (legacy development mode without a users row,
// a company sign-in still pending, a login nobody added, a Playwright run),
// they stay in the old user_settings table under the login key, exactly as
// before. The two kinds of key never share a table, so a login key can never
// be read as a person id or the other way round.
//
// Rows written under a login key before this change are copied (never moved)
// to the person once, on the person's first settings request through that
// login; see carryOverLoginSettings for which rows qualify.
import type { Database } from "bun:sqlite";
import { createHash } from "node:crypto";
import {
  getE2ERunIdFromActorId,
  type DeckTermActor,
} from "./foundation-actors";
import { resolveUserForActor } from "./foundation-state";

export type SettingsOwner =
  | {
      kind: "person";
      personId: string;
      /** The login key of this request. */
      loginKey: string;
      /** When this login was linked to this person: created_at of the
       * identity row that resolved, or null when it cannot be read. */
      linkedSince: string | null;
    }
  | { kind: "login"; loginKey: string };

/**
 * Whose settings a request reads and writes. Throws IdentityConflictError
 * (from resolveUserForActor) when two identity rows claim the login; the
 * route answers 403 then, like every other route that resolves the person.
 */
export function resolveSettingsOwner(
  db: Database,
  actor: DeckTermActor,
  env: Record<string, string | undefined>,
): SettingsOwner {
  // A Playwright run's login carries the legacy identity, so it would resolve
  // to the host's own person; it keeps its own namespace instead, and the
  // harness's settings reset touches only that namespace.
  if (getE2ERunIdFromActorId(actor.id)) {
    return { kind: "login", loginKey: actor.id };
  }
  const resolved = resolveUserForActor(db, actor, env);
  if (!resolved) return { kind: "login", loginKey: actor.id };
  const linked = db
    .query("SELECT created_at FROM auth_identities WHERE id = ? AND user_id = ?")
    .get(resolved.identity.id, resolved.user.id) as { created_at: string } | null;
  return {
    kind: "person",
    personId: resolved.user.id,
    loginKey: actor.id,
    linkedSince: linked?.created_at ?? null,
  };
}

/**
 * An opaque tag for the settings owner, sent with every settings answer so
 * the page can tell whose copy it keeps offline (web/settings-store.js). The
 * same person gets the same tag through every login; a person and a login
 * never share one.
 */
export function settingsOwnerTag(owner: SettingsOwner): string {
  const subject =
    owner.kind === "person"
      ? `person\u0000${owner.personId}`
      : `login\u0000${owner.loginKey}`;
  return createHash("sha256")
    .update(`deckterm-settings-owner\u0000${subject}`)
    .digest("hex")
    .slice(0, 32);
}

/**
 * Copies this login's old user_settings rows to the person, once per
 * (person, login) pair, in one transaction. Returns how many rows it copied.
 *
 * - Which rows: all of them when the login key is the person's own id (the
 *   setup-token owner, whose users.id is their login key, and company
 *   sign-in, whose login key is the person id). None when the login key is
 *   another person's id. Otherwise only rows written at or after the moment
 *   this login was linked to this person: a row written before was written
 *   while the login belonged to nobody or to somebody else, and is never
 *   handed over.
 * - An old row and a person row for one key: the person row wins.
 * - Old rows are never changed or removed (a rollback still finds them).
 * - Once the pair is recorded nothing is copied again, so a key the person
 *   deletes does not come back.
 */
export function carryOverLoginSettings(
  db: Database,
  owner: SettingsOwner,
  now: Date = new Date(),
): number {
  if (owner.kind !== "person") return 0;
  const { personId, loginKey, linkedSince } = owner;
  const run = db.transaction((): number => {
    const done = db
      .query(
        "SELECT 1 FROM person_settings_carryover WHERE person_id = ? AND login_key = ?",
      )
      .get(personId, loginKey);
    if (done) return 0;
    const rows = db
      .query(
        "SELECT key, value_json, updated_at FROM user_settings WHERE user_id = ?",
      )
      .all(loginKey) as Array<{ key: string; value_json: string; updated_at: string }>;
    // A login key that is some other person's id holds that person's rows
    // (a company sign-in session's login key is its person's id): never
    // handed to anybody else, whatever the identity rows say now.
    const otherPersonsId =
      loginKey !== personId &&
      Boolean(db.query("SELECT 1 FROM users WHERE id = ?").get(loginKey));
    const eligible =
      loginKey === personId
        ? rows
        : linkedSince === null || otherPersonsId
          ? []
          : rows.filter((row) => row.updated_at >= linkedSince);
    const insert = db.query(
      `INSERT INTO person_settings (person_id, key, value_json, updated_at)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(person_id, key) DO NOTHING`,
    );
    let carried = 0;
    for (const row of eligible) {
      carried += insert.run(personId, row.key, row.value_json, row.updated_at).changes;
    }
    db.query(
      `INSERT INTO person_settings_carryover (person_id, login_key, carried_at, rows_carried)
       VALUES (?, ?, ?, ?)
       ON CONFLICT(person_id, login_key) DO NOTHING`,
    ).run(personId, loginKey, now.toISOString(), carried);
    return carried;
  });
  return run();
}

/** The owner's stored rows as JSON text; a person's old rows are carried
 * over first. */
export function readSettingsRows(
  db: Database,
  owner: SettingsOwner,
): Array<{ key: string; value_json: string }> {
  if (owner.kind === "login") {
    return db
      .query("SELECT key, value_json FROM user_settings WHERE user_id = ?")
      .all(owner.loginKey) as Array<{ key: string; value_json: string }>;
  }
  carryOverLoginSettings(db, owner);
  return db
    .query("SELECT key, value_json FROM person_settings WHERE person_id = ?")
    .all(owner.personId) as Array<{ key: string; value_json: string }>;
}

/** The settings of rows read by readSettingsRows (unreadable rows skipped). */
export function settingsFromRows(rows: Array<{ key: string; value_json: string }>): Record<string, unknown> {
  const settings: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      settings[row.key] = JSON.parse(row.value_json);
    } catch {
      // Skip an unreadable row instead of failing the whole read.
    }
  }
  return settings;
}

/** The owner's settings; a person's old rows are carried over first. */
export function readSettings(
  db: Database,
  owner: SettingsOwner,
): Record<string, unknown> {
  return settingsFromRows(readSettingsRows(db, owner));
}

/** A short fingerprint of a stored value's JSON text. */
function versionOf(valueJson: string): string {
  return createHash("sha256").update(valueJson).digest("hex").slice(0, 16);
}

/**
 * The version of each of the two lists that has a stored value. The page
 * sends back what it read as `expect`, and a write made on a list that has
 * changed since is refused (see writeSettings).
 */
export function settingsVersions(
  rows: Array<{ key: string; value_json: string }>,
): Record<string, string> {
  const versions: Record<string, string> = {};
  for (const row of rows) {
    if (row.key === SAVED_COMMANDS_SETTING || row.key === RECENT_FOLDERS_SETTING) {
      versions[row.key] = versionOf(row.value_json);
    }
  }
  return versions;
}

/** Null when `expect` of a PUT is acceptable (absent, or an object naming
 * only the two lists, each with a version string or null); else a reason. */
export function validateSettingsExpect(expectValue: unknown): string | null {
  if (expectValue === undefined) return null;
  if (!expectValue || typeof expectValue !== "object" || Array.isArray(expectValue)) {
    return "expect must be an object";
  }
  for (const [key, value] of Object.entries(expectValue)) {
    if (key !== SAVED_COMMANDS_SETTING && key !== RECENT_FOLDERS_SETTING) {
      return `expect may name only ${SAVED_COMMANDS_SETTING} and ${RECENT_FOLDERS_SETTING}`;
    }
    if (value !== null && typeof value !== "string") {
      return "an expected version is text or null";
    }
  }
  return null;
}

export type WriteSettingsResult =
  | { ok: true }
  | { ok: false; reason: "settings_changed" | "settings_full" };

/**
 * Merges entries into the owner's settings (null deletes a key). A person's
 * old rows are carried over first, so a later carry-over can never shadow or
 * undo this write.
 *
 * `expectVersions` (key -> version, or null for "no value"): when a stored
 * list's version differs, nothing of this call is written and the result is
 * `settings_changed`. The compare and the writes run in one synchronous
 * transaction, so no other write can come between them.
 *
 * The total bound per owner (SETTINGS_MAX_KEYS_PER_OWNER keys and
 * SETTINGS_MAX_TOTAL_BYTES_PER_OWNER of JSON text): when what the owner would
 * hold after this call is over either bound and holds more keys or more bytes
 * than now, nothing of this call is written and the result is
 * `settings_full`. A call that leaves no more keys and no more bytes than
 * before is always written, so an owner over the bound can still delete and
 * shrink. Checked in the same transaction, after the compare.
 */
export function writeSettings(
  db: Database,
  owner: SettingsOwner,
  entries: Record<string, unknown>,
  now: Date = new Date(),
  expectVersions: Record<string, string | null> = {},
): WriteSettingsResult {
  if (owner.kind === "person") carryOverLoginSettings(db, owner, now);
  const timestamp = now.toISOString();
  const table = owner.kind === "person" ? "person_settings" : "user_settings";
  const idColumn = owner.kind === "person" ? "person_id" : "user_id";
  const id = owner.kind === "person" ? owner.personId : owner.loginKey;
  const current = db.query(
    `SELECT value_json FROM ${table} WHERE ${idColumn} = ? AND key = ?`,
  );
  const upsert = db.query(
    `INSERT INTO ${table} (${idColumn}, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(${idColumn}, key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  );
  const remove = db.query(`DELETE FROM ${table} WHERE ${idColumn} = ? AND key = ?`);
  const allRows = db.query(`SELECT key, value_json FROM ${table} WHERE ${idColumn} = ?`);
  // Each entry's JSON text, or null for a delete.
  const written: Array<[string, string | null]> = Object.entries(entries).map(
    ([key, value]) => [key, value === null ? null : JSON.stringify(value)],
  );
  return db.transaction((): WriteSettingsResult => {
    for (const [key, expected] of Object.entries(expectVersions)) {
      const row = current.get(id, key) as { value_json: string } | null;
      const actual = row ? versionOf(row.value_json) : null;
      if (actual !== expected) return { ok: false, reason: "settings_changed" };
    }
    // Stored and new values are measured alike: the length of their JSON text.
    const sizes = new Map<string, number>();
    for (const row of allRows.all(id) as Array<{ key: string; value_json: string }>) {
      sizes.set(row.key, row.value_json.length);
    }
    const keysBefore = sizes.size;
    let bytesBefore = 0;
    for (const size of sizes.values()) bytesBefore += size;
    for (const [key, valueJson] of written) {
      if (valueJson === null) sizes.delete(key);
      else sizes.set(key, valueJson.length);
    }
    let bytesAfter = 0;
    for (const size of sizes.values()) bytesAfter += size;
    const overBound =
      sizes.size > SETTINGS_MAX_KEYS_PER_OWNER ||
      bytesAfter > SETTINGS_MAX_TOTAL_BYTES_PER_OWNER;
    const grows = sizes.size > keysBefore || bytesAfter > bytesBefore;
    if (overBound && grows) return { ok: false, reason: "settings_full" };
    for (const [key, valueJson] of written) {
      if (valueJson === null) remove.run(id, key);
      else upsert.run(id, key, valueJson, timestamp);
    }
    return { ok: true };
  })();
}

// ── Saved commands and recent folders ─────────────────────────────────────
//
// Both are lists the page keeps in the person's settings. The server stores
// and returns them as data only: nothing on the server reads, runs or opens
// them. It checks their shape and size so one person cannot fill the store,
// and the page (web/person-lists.js, web/palette-providers.js) keeps to the
// same bounds before it writes.

/** The largest value one settings key may hold, as JSON text (PUT
 * /api/settings refuses more; the page's list bounds use the same number). */
export const SETTINGS_MAX_VALUE_BYTES = 16 * 1024;

/** What one owner (a person, or a login with no person) may hold in total,
 * over all requests: keys, and the summed JSON text of their values, counted
 * like SETTINGS_MAX_VALUE_BYTES. A write that would leave more and grows the
 * store is refused (writeSettings); deleting and shrinking always work. */
export const SETTINGS_MAX_KEYS_PER_OWNER = 200;
export const SETTINGS_MAX_TOTAL_BYTES_PER_OWNER = 256 * 1024;

export const SAVED_COMMANDS_SETTING = "palette.savedCommands";
export const RECENT_FOLDERS_SETTING = "workspace.recentFolders";

export const PERSON_LIST_LIMITS = {
  savedCommands: 100,
  commandNameLength: 120,
  commandLength: 2000,
  recentFolders: 10,
  folderPathLength: 4096,
  folderLabelLength: 4096,
} as const;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function hasOnlyKeys(value: Record<string, unknown>, keys: string[]): boolean {
  return Object.keys(value).every((key) => keys.includes(key));
}

/**
 * Null when the value may be stored (or the key is not one of the two
 * lists), otherwise a short reason. null itself (delete) is always allowed.
 */
export function validatePersonListSetting(key: string, value: unknown): string | null {
  if (value === null) return null;
  if (key === SAVED_COMMANDS_SETTING) {
    if (!Array.isArray(value)) return "saved commands must be a list";
    if (value.length > PERSON_LIST_LIMITS.savedCommands) {
      return `at most ${PERSON_LIST_LIMITS.savedCommands} saved commands`;
    }
    for (const entry of value) {
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, ["name", "command"])) {
        return "a saved command is {name, command}";
      }
      const { name, command } = entry;
      if (
        typeof name !== "string" ||
        name.length < 1 ||
        name.length > PERSON_LIST_LIMITS.commandNameLength
      ) {
        return `a saved command's name is 1 to ${PERSON_LIST_LIMITS.commandNameLength} characters`;
      }
      if (
        typeof command !== "string" ||
        command.length < 1 ||
        command.length > PERSON_LIST_LIMITS.commandLength
      ) {
        return `a saved command is 1 to ${PERSON_LIST_LIMITS.commandLength} characters`;
      }
    }
    return null;
  }
  if (key === RECENT_FOLDERS_SETTING) {
    if (!Array.isArray(value)) return "recent folders must be a list";
    if (value.length > PERSON_LIST_LIMITS.recentFolders) {
      return `at most ${PERSON_LIST_LIMITS.recentFolders} recent folders`;
    }
    for (const entry of value) {
      if (!isPlainObject(entry) || !hasOnlyKeys(entry, ["cwd", "label", "lastUsedAt"])) {
        return "a recent folder is {cwd, label, lastUsedAt}";
      }
      const { cwd, label, lastUsedAt } = entry;
      if (
        typeof cwd !== "string" ||
        !cwd.startsWith("/") ||
        cwd.length > PERSON_LIST_LIMITS.folderPathLength
      ) {
        return "a recent folder is an absolute path";
      }
      if (typeof label !== "string" || label.length > PERSON_LIST_LIMITS.folderLabelLength) {
        return "a recent folder's label is text";
      }
      if (typeof lastUsedAt !== "number" || !Number.isFinite(lastUsedAt)) {
        return "a recent folder's time is a number";
      }
    }
    return null;
  }
  return null;
}
