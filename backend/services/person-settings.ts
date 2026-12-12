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
import { getUserSettings, resolveUserForActor, setUserSettings } from "./foundation-state";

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

function readPersonSettings(db: Database, personId: string): Record<string, unknown> {
  const rows = db
    .query("SELECT key, value_json FROM person_settings WHERE person_id = ?")
    .all(personId) as Array<{ key: string; value_json: string }>;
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
  if (owner.kind === "login") return getUserSettings(db, owner.loginKey);
  carryOverLoginSettings(db, owner);
  return readPersonSettings(db, owner.personId);
}

/**
 * Merges entries into the owner's settings (null deletes a key). A person's
 * old rows are carried over first, so a later carry-over can never shadow or
 * undo this write.
 */
export function writeSettings(
  db: Database,
  owner: SettingsOwner,
  entries: Record<string, unknown>,
  now: Date = new Date(),
): void {
  if (owner.kind === "login") {
    setUserSettings(db, owner.loginKey, entries, now);
    return;
  }
  carryOverLoginSettings(db, owner, now);
  const timestamp = now.toISOString();
  const upsert = db.query(
    `INSERT INTO person_settings (person_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(person_id, key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  );
  const remove = db.query(
    "DELETE FROM person_settings WHERE person_id = ? AND key = ?",
  );
  db.transaction(() => {
    for (const [key, value] of Object.entries(entries)) {
      if (value === null) remove.run(owner.personId, key);
      else upsert.run(owner.personId, key, JSON.stringify(value), timestamp);
    }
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
