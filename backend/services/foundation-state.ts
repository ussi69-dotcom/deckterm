import { Database } from "bun:sqlite";
import { numberSettingOrDefault } from "../settings-check";
import { createHash, timingSafeEqual } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import {
  chmod,
  lstat,
  mkdir,
  open,
  realpath,
  rename,
  stat,
  unlink,
  writeFile,
} from "node:fs/promises";
import { basename, join, resolve } from "node:path";
import {
  actorIdentityTriple,
  isOidcObjectIdSubject,
  type DeckTermActor,
} from "./foundation-actors";
import type { AuthSessionRevokeReason } from "./auth-sessions";
import { oidcSignInRequested } from "./oidc-config";
import {
  inspectMappedHome,
  osMappingProtectedPathsFor,
} from "./os-mapping-eligibility";
import { resolveTrustedPath } from "./trusted-path";

export type FoundationEnv = Record<string, string | undefined>;

export type FoundationRoot = {
  id: string;
  name: string;
  path: string;
  status: "active" | "missing";
  /** broad_home_root: the folder is the service's own home. link_untrusted
   *  (isolation only, slice I14): kept as spelled because a symbolic link on
   *  its way could be changed by another account; the root helper refuses
   *  every request there and the Setup doctor names it. */
  warning: "broad_home_root" | "link_untrusted" | null;
};

export type FoundationBootstrapStatus = {
  bootstrapped: boolean;
  mode: "complete" | "env_admin" | "token";
  tokenPath: string | null;
  expectedEmail: string | null;
};

export type FoundationState = {
  db: Database;
  bootstrap: FoundationBootstrapStatus;
  roots: FoundationRoot[];
};

export type InitializeFoundationStateOptions = {
  stateDir: string;
  allowedFileRoots: string[];
  env?: FoundationEnv;
  now?: Date;
};

const INITIAL_MIGRATION = 1;
const C1_AUTH_GRANTS_MIGRATION = 2;
const C1B_TERMINAL_EVENTS_MIGRATION = 3;
const C3_USER_SETTINGS_MIGRATION = 4;
const B3_IDENTITY_ROLES_MIGRATION = 5;
const B2_OS_MAPPINGS_MIGRATION = 6;
// B2-S4: persisted aggregation of high-volume isolation denials so per-request
// audit rows don't have to be written unboundedly under probing, while exact
// evidence (count + first/last seen) survives restarts (§4.3, Codex #11).
const B2_ISOLATION_DENY_COUNTERS_MIGRATION = 7;
// B6: auditable bookkeeping for retention/prune runs — cadence is derived from
// the last successful run per job, and "did the destructive cleanup run, when,
// with what result" has a durable answer (plan D-B6-5, Codex #4).
const B6_RETENTION_RUNS_MIGRATION = 8;
// Graceful tab close: keep an active terminal restorable for a short window,
// with the deadline persisted so a DeckTerm service restart does not lose it.
const TERMINAL_TERMINATION_DEADLINE_MIGRATION = 9;
// Per-device Web Push subscriptions. The endpoint and browser encryption keys
// are credentials: callers may create/delete their own rows but never list the
// stored values through the HTTP API.
const PUSH_SUBSCRIPTIONS_MIGRATION = 10;
// S3 one-tap agent resume: which agent was alive in a session, its validated
// conversation id and the folder it ran in, one terminal_agent_sessions row
// per session. Written on the shell marker's agent start, deleted on agent
// done, so an ENDED session that still has a row is one whose agent was alive
// when the session died. A table of its own, not columns on terminal_sessions:
// the release driver only accepts new tables there (see
// backend/foundation-schema-rollback.test.ts).
const AGENT_RESUME_MIGRATION = 11;
// A reservation left behind by a process that died frees itself after this.
export const AGENT_RESUME_RESERVATION_TTL_MS = 60_000;
// Isolation plan slice I3: which project root was provisioned as a mapped
// user's home, so start-up can load it back and the mapping delete route can
// revoke it after a restart. A new table, not columns (release driver rule).
const OS_MAPPING_ROOTS_MIGRATION = 12;
// Isolation plan slice I6: the binding written when a brokered terminal is
// created (who, which account, which mapping version, which tmux session),
// which start-up adoption (slice I7) compares against. A new table, not
// columns (release driver rule).
const BROKERED_SESSION_BINDINGS_MIGRATION = 13;
// Company sign-in slice O3: the server-side sign-in sessions and the sign-ins
// in progress (backend/services/auth-sessions.ts). Two new tables, nothing
// added to an existing one (release driver rule). Number 13 belongs to the
// isolation plan's slice I6; every migration records its own row in
// schema_migrations, so the two land in either order.
const AUTH_SESSIONS_MIGRATION = 14;
// Audit row M6 (docs/plans/2026-12-12-one-identity-key-design.md): settings
// kept per person (users.id) instead of per login, and a record of which
// login's old user_settings rows were already carried over to which person.
// Two new tables, nothing changed in an existing one, no foreign keys into
// old tables (release driver rule); rows of a person who no longer exists
// are removed at every start.
const PERSON_SETTINGS_MIGRATION = 15;
// Which tmux session a linked view uses: a linked view is a second terminal
// attached to another terminal's session, so its session cannot be derived
// from its own id. A new table, not columns, and no foreign keys (release
// driver rule).
const LINKED_VIEWS_MIGRATION = 16;

export type ScopedGrantCapability =
  | "terminal.create"
  | "terminal.attach"
  | "terminal.write"
  | "terminal.manage"
  | "root.use";

export type RecordedTerminalSession = {
  id: string;
  actorUserId: string | null;
  rootId: string | null;
  cwd: string;
  status: "active" | "ended";
  createdAt: string;
  updatedAt: string;
  endedAt: string | null;
  terminationScheduledAt: string | null;
  lastEventId: number;
  /** B2: how the PTY was executed — 'legacy' (service account), 'brokered'
   *  (run as a mapped uid), or null for pre-B2 rows. Authoritative across
   *  restarts so isolation reconcile refuses to resurrect non-brokered rows
   *  (§4.4, Codex #8). */
  execKind: "legacy" | "brokered" | null;
  osUid: number | null;
  /** S3: the agent alive in this session (cleared when it exits normally). */
  agentName: string | null;
  /** S3: its conversation id as recorded; validate before every use. */
  agentSessionId: string | null;
  /** S3: the folder the agent ran in (where its conversation is found). */
  agentCwd: string | null;
  agentSessionUpdatedAt: string | null;
  /** S3: a resume request is handing this row over (see reserveAgentResume). */
  agentResumeReservedAt: string | null;
};

export type TerminalEventKind = "output" | "state" | "exit" | "lifecycle";

export type RecordedTerminalEvent = {
  id: number;
  terminalId: string;
  kind: TerminalEventKind;
  data: string | null;
  dataJson: Record<string, unknown> | null;
  createdAt: string;
};

export type PushSubscriptionRecord = {
  id: string;
  userId: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  expirationTime: number | null;
  createdAt: string;
  updatedAt: string;
};

const ADMIN_DEFAULT_GRANTS: Array<{
  capability: ScopedGrantCapability;
  resourceType: string;
  resourceId: string;
}> = [
  { capability: "terminal.create", resourceType: "*", resourceId: "*" },
  { capability: "terminal.attach", resourceType: "*", resourceId: "*" },
  { capability: "terminal.write", resourceType: "*", resourceId: "*" },
  { capability: "terminal.manage", resourceType: "*", resourceId: "*" },
  { capability: "root.use", resourceType: "*", resourceId: "*" },
];

function createId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 16)}`;
}

function isoDate(now: Date): string {
  return now.toISOString();
}

function tableColumnExists(
  db: Database,
  tableName: string,
  columnName: string,
): boolean {
  const rows = db.query(`PRAGMA table_info(${tableName})`).all() as Array<{
    name: string;
  }>;
  return rows.some((row) => row.name === columnName);
}

export function openFoundationDb(stateDir: string): Database {
  const dbPath = join(stateDir, "deckterm.db");
  const db = new Database(dbPath);
  db.exec("PRAGMA journal_mode = WAL");
  db.exec("PRAGMA foreign_keys = ON");
  // Wait for a contended write lock instead of failing immediately with
  // SQLITE_BUSY. The foundation DB can have more than one writer process when
  // dev (4174) and prod (4173) default to the same state dir, or under
  // concurrent requests in one process; without this, a colliding write throws
  // and surfaces as a 500 ("Failed to create terminal"). Writes are sub-ms, so
  // a 5s ceiling is ample headroom and effectively serializes the rare clash.
  db.exec("PRAGMA busy_timeout = 5000");
  return db;
}

export function migrateFoundationDb(db: Database): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT,
      display_name TEXT,
      role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','admin','member')),
      disabled INTEGER NOT NULL DEFAULT 0,
      multiuser_reviewed_at TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS project_roots (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      path TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL,
      warning TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS terminal_sessions (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      root_id TEXT,
      cwd TEXT NOT NULL,
      status TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      ended_at TEXT,
      termination_scheduled_at TEXT,
      last_event_id INTEGER NOT NULL DEFAULT 0,
      exec_kind TEXT,
      os_uid INTEGER,
      FOREIGN KEY(root_id) REFERENCES project_roots(id)
    );

    CREATE TABLE IF NOT EXISTS terminal_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      terminal_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      data_blob BLOB,
      data_json TEXT,
      created_at TEXT NOT NULL,
      FOREIGN KEY(terminal_id) REFERENCES terminal_sessions(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_terminal_events_terminal_id_id
      ON terminal_events(terminal_id, id);

    CREATE TABLE IF NOT EXISTS audit_events (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT,
      decision TEXT NOT NULL,
      reason TEXT,
      data_json TEXT NOT NULL DEFAULT '{}',
      created_at TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS auth_identities (
      id TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      issuer TEXT NOT NULL DEFAULT '',
      provider_subject TEXT NOT NULL,
      user_id TEXT NOT NULL,
      email TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(provider, issuer, provider_subject),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS scoped_grants (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      capability TEXT NOT NULL,
      resource_type TEXT NOT NULL,
      resource_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(user_id, capability, resource_type, resource_id),
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE TABLE IF NOT EXISTS user_os_mappings (
      user_id TEXT PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
      os_username TEXT NOT NULL,
      os_uid INTEGER NOT NULL,
      os_gid INTEGER NOT NULL,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','suspended')),
      suspend_reason TEXT,
      created_by TEXT NOT NULL,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );

    CREATE UNIQUE INDEX IF NOT EXISTS idx_os_mappings_active_uid
      ON user_os_mappings(os_uid) WHERE status = 'active';

    CREATE TABLE IF NOT EXISTS push_subscriptions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      endpoint TEXT NOT NULL UNIQUE,
      p256dh TEXT NOT NULL,
      auth TEXT NOT NULL,
      expiration_time INTEGER,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
    );

    CREATE INDEX IF NOT EXISTS idx_push_subscriptions_user_id
      ON push_subscriptions(user_id);
  `);

  const existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(INITIAL_MIGRATION);
  if (!existing) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(INITIAL_MIGRATION, new Date().toISOString());
  }

  const c1Existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(C1_AUTH_GRANTS_MIGRATION);
  if (!c1Existing) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(C1_AUTH_GRANTS_MIGRATION, new Date().toISOString());
  }

  if (!tableColumnExists(db, "terminal_sessions", "last_event_id")) {
    db.exec(
      "ALTER TABLE terminal_sessions ADD COLUMN last_event_id INTEGER NOT NULL DEFAULT 0",
    );
  }

  const c1bExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(C1B_TERMINAL_EVENTS_MIGRATION);
  if (!c1bExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(C1B_TERMINAL_EVENTS_MIGRATION, new Date().toISOString());
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS user_settings (
      user_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (user_id, key)
    );

    CREATE TABLE IF NOT EXISTS os_isolation_deny_counters (
      actor_user_id TEXT NOT NULL DEFAULT '',
      actor_source TEXT NOT NULL DEFAULT '',
      surface TEXT NOT NULL,
      reason TEXT NOT NULL,
      count INTEGER NOT NULL DEFAULT 0,
      first_seen TEXT NOT NULL,
      last_seen TEXT NOT NULL,
      last_request_id TEXT,
      PRIMARY KEY (actor_user_id, actor_source, surface, reason)
    );

    CREATE TABLE IF NOT EXISTS retention_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      job TEXT NOT NULL,
      started_at TEXT NOT NULL,
      finished_at TEXT,
      status TEXT NOT NULL CHECK(status IN ('running','completed','failed')),
      detail TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_retention_runs_job_finished
      ON retention_runs(job, finished_at);
  `);

  const c3Existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(C3_USER_SETTINGS_MIGRATION);
  if (!c3Existing) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(C3_USER_SETTINGS_MIGRATION, new Date().toISOString());
  }

  const b3Existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(B3_IDENTITY_ROLES_MIGRATION);
  if (!b3Existing) {
    applyB3IdentityRolesMigration(db);
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(B3_IDENTITY_ROLES_MIGRATION, new Date().toISOString());
  }

  // Migration 6 (B2): `user_os_mappings` (created by the boot DDL above) + two
  // additive columns on `terminal_sessions` so the persisted execution kind /
  // brokered uid survive restarts (Codex #8 — in-memory backend refs are lost
  // on restart, so the isolation reconcile can't trust them). Additive
  // ALTERs, guarded per-column, so a pre-B2 DB pays them exactly once and a
  // fresh DB (born with the columns via the boot DDL) skips them.
  if (!tableColumnExists(db, "terminal_sessions", "exec_kind")) {
    db.exec("ALTER TABLE terminal_sessions ADD COLUMN exec_kind TEXT");
  }
  if (!tableColumnExists(db, "terminal_sessions", "os_uid")) {
    db.exec("ALTER TABLE terminal_sessions ADD COLUMN os_uid INTEGER");
  }

  const b2Existing = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(B2_OS_MAPPINGS_MIGRATION);
  if (!b2Existing) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(B2_OS_MAPPINGS_MIGRATION, new Date().toISOString());
  }

  // Migration 7 (B2-S4): the deny-counter table is created by the boot DDL
  // above (a brand-new table, so no rebuild — existing DBs simply gain it on
  // next init); this only records the marker.
  const b2DenyExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(B2_ISOLATION_DENY_COUNTERS_MIGRATION);
  if (!b2DenyExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(B2_ISOLATION_DENY_COUNTERS_MIGRATION, new Date().toISOString());
  }

  // Migration 8 (B6): `retention_runs` is created by the boot DDL above
  // (brand-new table, no rebuild); this only records the marker.
  const b6RetentionExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(B6_RETENTION_RUNS_MIGRATION);
  if (!b6RetentionExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(B6_RETENTION_RUNS_MIGRATION, new Date().toISOString());
  }

  if (!tableColumnExists(db, "terminal_sessions", "termination_scheduled_at")) {
    db.exec(
      "ALTER TABLE terminal_sessions ADD COLUMN termination_scheduled_at TEXT",
    );
  }
  const terminationDeadlineExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(TERMINAL_TERMINATION_DEADLINE_MIGRATION);
  if (!terminationDeadlineExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(TERMINAL_TERMINATION_DEADLINE_MIGRATION, new Date().toISOString());
  }

  const pushSubscriptionsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(PUSH_SUBSCRIPTIONS_MIGRATION);
  if (!pushSubscriptionsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(PUSH_SUBSCRIPTIONS_MIGRATION, new Date().toISOString());
  }

  // Migration 11 (S3): the agent alive in a session. No foreign key to
  // terminal_sessions (the release driver refuses one from a new table to an
  // existing one), so a row whose session the retention prune removed is
  // deleted here at start; every read joins terminal_sessions anyway.
  // agent_resume_reserved_at is set while one resume request hands the row
  // over (one request wins).
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_agent_sessions (
      terminal_id TEXT PRIMARY KEY,
      agent_name TEXT NOT NULL,
      agent_session_id TEXT,
      agent_cwd TEXT NOT NULL,
      agent_session_updated_at TEXT NOT NULL,
      agent_resume_reserved_at TEXT
    );

    -- "Another resumable or live Codex row in this folder" is asked per
    -- resumable row, uncapped: keep it an index lookup.
    CREATE INDEX IF NOT EXISTS idx_terminal_agent_sessions_cwd
      ON terminal_agent_sessions(agent_cwd, agent_name);

    DELETE FROM terminal_agent_sessions
    WHERE terminal_id NOT IN (SELECT id FROM terminal_sessions);

    -- The first S3 shape (dev only, 2026-10-22, never in production) kept
    -- these as terminal_sessions columns; nothing reads them now.
    DROP INDEX IF EXISTS idx_terminal_sessions_agent_cwd;
  `);
  const agentResumeExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(AGENT_RESUME_MIGRATION);
  if (!agentResumeExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(AGENT_RESUME_MIGRATION, new Date().toISOString());
  }

  // Migration 12 (isolation plan I3): a record that a root was provisioned
  // as a mapped user's home. A record of what was allowed, never the
  // permission: start-up re-checks the mapping, the grant and the real
  // folder before loading it. No foreign keys (release driver rule, as
  // migration 11); rows of a user without a mapping are removed at start-up.
  db.exec(`
    CREATE TABLE IF NOT EXISTS os_mapping_roots (
      user_id TEXT NOT NULL,
      root_id TEXT NOT NULL,
      created_at TEXT NOT NULL,
      PRIMARY KEY (user_id, root_id)
    );
  `);
  const osMappingRootsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(OS_MAPPING_ROOTS_MIGRATION);
  if (!osMappingRootsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(OS_MAPPING_ROOTS_MIGRATION, new Date().toISOString());
  }

  // Migration 13 (isolation plan I6): one binding per brokered terminal,
  // written once after the post-registration re-check of the mapping. No
  // foreign keys (release driver rule, as migrations 11 and 12); the
  // retention sweep deletes a binding with its ended row, and a binding
  // whose row is gone anyway is deleted here at start.
  db.exec(`
    CREATE TABLE IF NOT EXISTS brokered_session_bindings (
      terminal_id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      os_username TEXT NOT NULL,
      os_uid INTEGER NOT NULL,
      os_gid INTEGER NOT NULL,
      mapping_updated_at TEXT NOT NULL,
      tmux_session_name TEXT NOT NULL,
      tmux_session_created INTEGER NOT NULL,
      broker_protocol INTEGER,
      created_at TEXT NOT NULL
    );

    DELETE FROM brokered_session_bindings
    WHERE terminal_id NOT IN (SELECT id FROM terminal_sessions);
  `);
  const bindingsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(BROKERED_SESSION_BINDINGS_MIGRATION);
  if (!bindingsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(BROKERED_SESSION_BINDINGS_MIGRATION, new Date().toISOString());
  }

  // Migration 14 (sign-in slice O3, design 5.1-5.3 and 5.6). Times are
  // milliseconds since 1970 (INTEGER), so the one statement that decides
  // whether a session is still good compares numbers. Handles are stored
  // only as their SHA-256 (hex). No foreign keys (release driver rule, as
  // migrations 11 and 12): a session's person is re-checked at every use.
  // Both tables stay empty unless company sign-in is configured.
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id TEXT PRIMARY KEY,
      handle_hash TEXT NOT NULL UNIQUE,
      user_id TEXT,
      provider TEXT NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      email TEXT,
      user_agent TEXT,
      config_fingerprint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_activity_at INTEGER NOT NULL,
      idle_expires_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL,
      revoked_at INTEGER,
      revoke_reason TEXT
    );

    CREATE INDEX IF NOT EXISTS idx_auth_sessions_user_id
      ON auth_sessions(user_id);

    CREATE TABLE IF NOT EXISTS oidc_login_transactions (
      handle_hash TEXT PRIMARY KEY,
      state TEXT NOT NULL,
      nonce TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      return_to TEXT,
      config_fingerprint TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
  `);
  const authSessionsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(AUTH_SESSIONS_MIGRATION);
  if (!authSessionsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(AUTH_SESSIONS_MIGRATION, new Date().toISOString());
  }

  // Migration 15 (audit row M6): see PERSON_SETTINGS_MIGRATION.
  db.exec(`
    CREATE TABLE IF NOT EXISTS person_settings (
      person_id TEXT NOT NULL,
      key TEXT NOT NULL,
      value_json TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      PRIMARY KEY (person_id, key)
    );

    CREATE TABLE IF NOT EXISTS person_settings_carryover (
      person_id TEXT NOT NULL,
      login_key TEXT NOT NULL,
      carried_at TEXT NOT NULL,
      rows_carried INTEGER NOT NULL,
      PRIMARY KEY (person_id, login_key)
    );

    -- A person id that is ever used again must start with no settings.
    DELETE FROM person_settings
    WHERE person_id NOT IN (SELECT id FROM users);
    DELETE FROM person_settings_carryover
    WHERE person_id NOT IN (SELECT id FROM users);
  `);
  const personSettingsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(PERSON_SETTINGS_MIGRATION);
  if (!personSettingsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(PERSON_SETTINGS_MIGRATION, new Date().toISOString());
  }

  // Migration 16: see LINKED_VIEWS_MIGRATION. The retention sweep deletes a
  // record with its ended row; deleteLinkedViewsWithoutSession deletes one
  // whose row is gone anyway.
  db.exec(`
    CREATE TABLE IF NOT EXISTS terminal_linked_views (
      terminal_id TEXT PRIMARY KEY,
      source_terminal_id TEXT NOT NULL,
      tmux_session_name TEXT NOT NULL,
      created_at TEXT NOT NULL
    );

    -- "Which views use this session" is asked by session name.
    CREATE INDEX IF NOT EXISTS idx_terminal_linked_views_session
      ON terminal_linked_views(tmux_session_name);
  `);
  const linkedViewsExisting = db
    .query("SELECT version FROM schema_migrations WHERE version = ?")
    .get(LINKED_VIEWS_MIGRATION);
  if (!linkedViewsExisting) {
    db.query(
      "INSERT INTO schema_migrations (version, applied_at) VALUES (?, ?)",
    ).run(LINKED_VIEWS_MIGRATION, new Date().toISOString());
  }
}

// Migration 5 (B3 S1): canonical (provider, issuer, subject) identity rows
// and real owner/admin/member roles. sqlite can't ALTER a column's UNIQUE
// constraint or add a CHECK constraint in place, so both tables use the
// standard "rebuild" recipe (create *_new with the target shape, copy rows,
// drop the old table, rename). Guarded per-table by column presence: a
// brand-new DB is already created with the target shape by the boot-time
// CREATE TABLE IF NOT EXISTS DDL above, so no rebuild is needed for it — only
// pre-B3 databases pay the rebuild cost, and only once (gated by the
// schema_migrations marker in the caller).
function applyB3IdentityRolesMigration(db: Database): void {
  const needsUsersRebuild = !tableColumnExists(db, "users", "disabled");
  const needsAuthIdentitiesRebuild = !tableColumnExists(
    db,
    "auth_identities",
    "issuer",
  );

  if (!needsUsersRebuild && !needsAuthIdentitiesRebuild) {
    // Fresh DB, already born in the target shape by the boot-time DDL —
    // nothing to rebuild. Owner promotion still needs to run (e.g. a DB
    // hand-seeded post-B3), but with no rebuild there is no FK-suspended
    // transaction to run it inside.
    promoteDeterministicOwner(db);
    return;
  }

  // Fix 5: atomic rebuild. openFoundationDb runs PRAGMA foreign_keys = ON,
  // and auth_identities / scoped_grants hold FKs referencing users(id), so
  // dropping either table under FK enforcement fails — enforcement is
  // suspended for the duration of the rebuild. PRAGMA foreign_keys is a
  // no-op *inside* a transaction, so it must straddle BEGIN/COMMIT rather
  // than live inside it. The rebuild, a `PRAGMA foreign_key_check` sanity
  // pass, and owner promotion all run in ONE transaction: if any step
  // throws (including a dangling FK the check surfaces), ROLLBACK restores
  // the original tables atomically instead of leaving the DB half-rebuilt
  // (e.g. a `*_new` table with no corresponding rename, or a dropped
  // original table with nothing to replace it) — which would otherwise
  // brick every future boot against this state dir.
  db.exec("PRAGMA foreign_keys = OFF");
  try {
    db.exec("BEGIN");
    try {
      if (needsUsersRebuild) {
        db.exec(`
          CREATE TABLE users_new (
            id TEXT PRIMARY KEY,
            email TEXT,
            display_name TEXT,
            role TEXT NOT NULL DEFAULT 'member' CHECK(role IN ('owner','admin','member')),
            disabled INTEGER NOT NULL DEFAULT 0,
            multiuser_reviewed_at TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL
          );
        `);
        db.query(
          `INSERT INTO users_new
            (id, email, display_name, role, disabled, multiuser_reviewed_at, created_at, updated_at)
           SELECT id, email, display_name, role, 0, NULL, created_at, updated_at FROM users`,
        ).run();
        db.exec("DROP TABLE users");
        db.exec("ALTER TABLE users_new RENAME TO users");
      }

      if (needsAuthIdentitiesRebuild) {
        db.exec(`
          CREATE TABLE auth_identities_new (
            id TEXT PRIMARY KEY,
            provider TEXT NOT NULL,
            issuer TEXT NOT NULL DEFAULT '',
            provider_subject TEXT NOT NULL,
            user_id TEXT NOT NULL,
            email TEXT,
            created_at TEXT NOT NULL,
            updated_at TEXT NOT NULL,
            UNIQUE(provider, issuer, provider_subject),
            FOREIGN KEY(user_id) REFERENCES users(id) ON DELETE CASCADE
          );
        `);
        db.query(
          `INSERT INTO auth_identities_new
            (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
           SELECT id, provider, '', provider_subject, user_id, email, created_at, updated_at FROM auth_identities`,
        ).run();
        db.exec("DROP TABLE auth_identities");
        db.exec("ALTER TABLE auth_identities_new RENAME TO auth_identities");
      }

      const danglingRows = db.query("PRAGMA foreign_key_check").all();
      if (danglingRows.length > 0) {
        throw new Error(
          `migration 5: PRAGMA foreign_key_check found ${danglingRows.length} dangling row(s) after rebuild: ${JSON.stringify(danglingRows)}`,
        );
      }

      // Kept inside the same transaction: promotion is part of the same
      // atomic unit as the rebuild it depends on.
      promoteDeterministicOwner(db);

      db.exec("COMMIT");
    } catch (err) {
      db.exec("ROLLBACK");
      throw err;
    }
  } finally {
    db.exec("PRAGMA foreign_keys = ON");
  }
}

// Deterministic single-run owner promotion (plan §1.3): (a) exactly one
// 'admin' row in the whole table promotes unambiguously; (b) with several
// admins, exactly one holding an auth_identities row promotes; (c) otherwise
// promote nobody and warn — single-tenant behavior is unaffected (grants are
// unchanged, only the role label), and the §1.6 multiuser gate (S4) refuses
// startup with a manual repair procedure until an owner exists.
function promoteDeterministicOwner(db: Database): void {
  const ownerExists = db
    .query("SELECT 1 FROM users WHERE role = 'owner' LIMIT 1")
    .get();
  if (ownerExists) return;

  const admins = db
    .query("SELECT id FROM users WHERE role = 'admin'")
    .all() as Array<{ id: string }>;
  if (admins.length === 0) return;

  const timestamp = new Date().toISOString();

  if (admins.length === 1) {
    db.query(
      "UPDATE users SET role = 'owner', updated_at = ? WHERE id = ?",
    ).run(timestamp, admins[0].id);
    return;
  }

  const adminIds = admins.map((admin) => admin.id);
  const placeholders = adminIds.map(() => "?").join(", ");
  const identityHolders = db
    .query(
      `SELECT DISTINCT user_id FROM auth_identities WHERE user_id IN (${placeholders})`,
    )
    .all(...adminIds) as Array<{ user_id: string }>;

  if (identityHolders.length === 1) {
    db.query(
      "UPDATE users SET role = 'owner', updated_at = ? WHERE id = ?",
    ).run(timestamp, identityHolders[0].user_id);
    return;
  }

  console.warn(
    `[foundation] migration 5: could not deterministically promote an owner among admins (${adminIds.join(", ")}); multiuser startup will refuse until an owner is assigned via the owner-recovery procedure`,
  );
}

function isFilesystemRoot(pathValue: string): boolean {
  return resolve(pathValue) === "/";
}

function isHomeRoot(pathValue: string, env: FoundationEnv): boolean {
  const home = env.HOME || process.env.HOME;
  return Boolean(home) && resolve(pathValue) === resolve(home as string);
}

/** The accounts whose links on an allowed folder's path the server follows
 *  under isolation: root and the service account itself (it already controls
 *  the allowed-folder list). */
function serviceTrustedUids(): number[] {
  return [0, process.getuid?.() ?? 0];
}

async function normalizeAllowedRoot(
  inputPath: string,
  env: FoundationEnv,
  trustedUids: number[] = serviceTrustedUids(),
): Promise<Omit<FoundationRoot, "id">> {
  const absolute = resolve(inputPath);
  if (
    isFilesystemRoot(absolute) &&
    env.DECKTERM_ALLOW_ROOT_FILESYSTEM !== "1"
  ) {
    throw new Error(
      "Refusing to import / as an allowed project root without DECKTERM_ALLOW_ROOT_FILESYSTEM=1",
    );
  }

  // Under per-user isolation (slice I14, fix round 2) a link on the folder's
  // path is resolved here only when the root helper would follow it (the
  // trusted walk, backend/services/trusted-path.ts); otherwise the folder is
  // stored as spelled and marked, so the root helper meets the link on every
  // request and refuses it (cwd_link_untrusted). Legacy mode keeps realpath:
  // there is no wall between people there.
  if (env.DECKTERM_OS_ISOLATION === "1") {
    const walk = resolveTrustedPath(absolute, { trustedUids });
    const path = walk.kind === "resolved" ? walk.path : absolute;
    let exists = true;
    try {
      await realpath(path);
    } catch {
      exists = false;
    }
    return {
      name: basename(path) || path,
      path,
      status: exists ? "active" : "missing",
      warning:
        walk.kind === "untrusted_link"
          ? "link_untrusted"
          : isHomeRoot(path, env)
            ? "broad_home_root"
            : null,
    };
  }

  try {
    const real = await realpath(absolute);
    return {
      name: basename(real) || real,
      path: real,
      status: "active",
      warning: isHomeRoot(real, env) ? "broad_home_root" : null,
    };
  } catch {
    return {
      name: basename(absolute) || absolute,
      path: absolute,
      status: "missing",
      warning: isHomeRoot(absolute, env) ? "broad_home_root" : null,
    };
  }
}

async function importProjectRoots({
  db,
  allowedFileRoots,
  env,
  now,
}: {
  db: Database;
  allowedFileRoots: string[];
  env: FoundationEnv;
  now: Date;
}): Promise<FoundationRoot[]> {
  const uniqueRoots = [
    ...new Set(allowedFileRoots.map((root) => root.trim()).filter(Boolean)),
  ];
  const roots: FoundationRoot[] = [];
  const timestamp = isoDate(now);

  for (const allowedRoot of uniqueRoots) {
    const normalized = await normalizeAllowedRoot(allowedRoot, env);
    const existing = db
      .query("SELECT id FROM project_roots WHERE path = ?")
      .get(normalized.path) as { id: string } | null;
    const id = existing?.id || createId("root");
    db.query(
      `INSERT INTO project_roots (id, name, path, status, warning, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(path) DO UPDATE SET
         name = excluded.name,
         status = excluded.status,
         warning = excluded.warning,
         updated_at = excluded.updated_at`,
    ).run(
      id,
      normalized.name,
      normalized.path,
      normalized.status,
      normalized.warning,
      timestamp,
      timestamp,
    );
    roots.push({ id, ...normalized });
  }

  return roots;
}

/**
 * B4-S6: provision (or find) a project root for a path and add it to the live
 * in-memory `state.roots` so the brokered path policy (`matchGrantedRoot`) can
 * see it immediately. Used when an OS mapping is created to give the mapped user
 * a default root over their own home. Idempotent on `path`.
 */
export async function provisionProjectRoot(
  state: FoundationState,
  inputPath: string,
  env: FoundationEnv = process.env,
  now: Date = new Date(),
  /** Under isolation, whose links on the path are followed: a person's home
   *  passes root and that person (slice I14, fix round 2); the default is
   *  root and the service account. */
  opts: { trustedUids?: number[] } = {},
): Promise<{ rootId: string; created: boolean }> {
  const normalized = await normalizeAllowedRoot(inputPath, env, opts.trustedUids);
  const existing = state.db
    .query("SELECT id FROM project_roots WHERE path = ?")
    .get(normalized.path) as { id: string } | null;
  if (existing) {
    if (!state.roots.some((r) => r.id === existing.id)) {
      state.roots.push({ id: existing.id, ...normalized });
    }
    return { rootId: existing.id, created: false };
  }
  const id = createId("root");
  const timestamp = isoDate(now);
  state.db
    .query(
      `INSERT INTO project_roots (id, name, path, status, warning, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      normalized.name,
      normalized.path,
      normalized.status,
      normalized.warning,
      timestamp,
      timestamp,
    );
  state.roots.push({ id, ...normalized });
  return { rootId: id, created: true };
}

// ── Mapped home roots (isolation plan slice I3) ───────────────────────────

/** Record that `rootId` was provisioned as `userId`'s mapped home. */
export function recordOsMappingRoot(
  db: Database,
  opts: { userId: string; rootId: string; now?: Date },
): void {
  db.query(
    `INSERT OR IGNORE INTO os_mapping_roots (user_id, root_id, created_at)
     VALUES (?, ?, ?)`,
  ).run(opts.userId, opts.rootId, isoDate(opts.now || new Date()));
}

/** The roots recorded as `userId`'s mapped home (any mapping status). */
export function listOsMappingRootIds(db: Database, userId: string): string[] {
  return (
    db
      .query(
        "SELECT root_id FROM os_mapping_roots WHERE user_id = ? ORDER BY created_at",
      )
      .all(userId) as Array<{ root_id: string }>
  ).map((row) => row.root_id);
}

export function deleteOsMappingRoots(db: Database, userId: string): void {
  db.query("DELETE FROM os_mapping_roots WHERE user_id = ?").run(userId);
}

function hasExactRootUseGrant(
  db: Database,
  userId: string,
  rootId: string,
): boolean {
  return Boolean(
    db
      .query(
        `SELECT 1 FROM scoped_grants
         WHERE user_id = ? AND capability = 'root.use'
           AND resource_type = 'root' AND resource_id = ?`,
      )
      .get(userId, rootId),
  );
}

/**
 * Databases from before migration 12 have mapped homes without a record. The
 * mapping route wrote a `root.provision` audit row for each (audit rows are
 * never pruned), so a home is recorded when that row names this user and
 * this mapping's account, was written at or after this mapping row was
 * created (`user_os_mappings.created_at`, so a row from an earlier mapping
 * of the same person never counts), the root still exists and the user still
 * holds root.use on it. Every mapping is backfilled whatever its status, so a
 * later delete finds the home; only loading requires an active mapping.
 * Nothing else qualifies: a root that came only from ALLOWED_FILE_ROOTS
 * never has such a row.
 */
function backfillOsMappingRoots(db: Database, now: Date): void {
  const mappings = db
    .query("SELECT user_id, os_username, created_at FROM user_os_mappings")
    .all() as Array<{
    user_id: string;
    os_username: string;
    created_at: string;
  }>;
  if (mappings.length === 0) return;
  const provisions = db
    .query(
      `SELECT resource_id, data_json, created_at FROM audit_events
       WHERE action = 'root.provision' AND decision = 'allow'
         AND resource_type = 'root' AND resource_id IS NOT NULL
       ORDER BY created_at`,
    )
    .all() as Array<{
    resource_id: string;
    data_json: string;
    created_at: string;
  }>;
  for (const provision of provisions) {
    let data: { userId?: unknown; osUsername?: unknown };
    try {
      data = JSON.parse(provision.data_json);
    } catch {
      continue;
    }
    // Both times are ISO-8601 UTC strings from isoDate, so they compare as text.
    const mapping = mappings.find(
      (m) =>
        m.user_id === data.userId &&
        m.os_username === data.osUsername &&
        provision.created_at >= m.created_at,
    );
    if (!mapping) continue;
    const rootExists = db
      .query("SELECT 1 FROM project_roots WHERE id = ?")
      .get(provision.resource_id);
    if (!rootExists) continue;
    if (!hasExactRootUseGrant(db, mapping.user_id, provision.resource_id)) {
      continue;
    }
    recordOsMappingRoot(db, {
      userId: mapping.user_id,
      rootId: provision.resource_id,
      now,
    });
  }
}

/**
 * A record whose user has no mapping any more is what a mapping delete that
 * stopped half-way leaves behind (or a user removed with the mapping). Its
 * exact root.use grant is revoked, with the same root.revoke audit row the
 * delete route writes (reason: found at start-up), and the record removed,
 * all in one transaction.
 */
function revokeOrphanOsMappingRoots(db: Database, now: Date): void {
  const orphans = db
    .query(
      `SELECT user_id, root_id FROM os_mapping_roots
       WHERE user_id NOT IN (SELECT user_id FROM user_os_mappings)
       ORDER BY created_at, root_id`,
    )
    .all() as Array<{ user_id: string; root_id: string }>;
  if (orphans.length === 0) return;
  db.transaction(() => {
    for (const orphan of orphans) {
      const revoked = db
        .query(
          `DELETE FROM scoped_grants
           WHERE user_id = ? AND capability = 'root.use'
             AND resource_type = 'root' AND resource_id = ?`,
        )
        .run(orphan.user_id, orphan.root_id);
      if (revoked.changes > 0) {
        writeAuditEvent(db, {
          actorUserId: null,
          action: "root.revoke",
          resourceType: "root",
          resourceId: orphan.root_id,
          decision: "allow",
          reason: "os_mapping_missing_at_startup",
          data: { userId: orphan.user_id },
          now,
        });
      }
      db.query(
        "DELETE FROM os_mapping_roots WHERE user_id = ? AND root_id = ?",
      ).run(orphan.user_id, orphan.root_id);
    }
  })();
}

/**
 * Start-up under isolation only: load each recorded mapped home whose
 * mapping is active, whose root.use grant still exists, and whose real
 * folder still passes the home check a new mapping must pass, reached with
 * no symbolic link on the way. A record that fails is not loaded and gets
 * one log line naming the root and user ids and the reason, never the path.
 */
async function loadMappedHomeRoots({
  db,
  stateDir,
  env,
  now,
  loadedIds,
}: {
  db: Database;
  stateDir: string;
  env: FoundationEnv;
  now: Date;
  loadedIds: Set<string>;
}): Promise<FoundationRoot[]> {
  revokeOrphanOsMappingRoots(db, now);
  backfillOsMappingRoots(db, now);

  const records = db
    .query(
      `SELECT r.user_id, r.root_id, m.status, m.os_uid, p.path
       FROM os_mapping_roots r
       JOIN user_os_mappings m ON m.user_id = r.user_id
       LEFT JOIN project_roots p ON p.id = r.root_id
       ORDER BY r.created_at, r.root_id`,
    )
    .all() as Array<{
    user_id: string;
    root_id: string;
    status: string;
    os_uid: number;
    path: string | null;
  }>;
  const protectedPaths = osMappingProtectedPathsFor(stateDir);
  const loaded: FoundationRoot[] = [];
  for (const record of records) {
    // Already loaded from ALLOWED_FILE_ROOTS (the administrator listed it).
    if (loadedIds.has(record.root_id)) continue;
    const checked = await mappedHomeRefusal(db, record, protectedPaths);
    if ("refusal" in checked) {
      console.warn(
        `[foundation] mapped home root ${record.root_id} of user ${record.user_id} not loaded at start-up: ${checked.refusal}`,
      );
      continue;
    }
    const path = record.path as string;
    loadedIds.add(record.root_id);
    loaded.push({
      id: record.root_id,
      name: basename(path) || path,
      path,
      status: "active",
      warning:
        checked.warning ?? (isHomeRoot(path, env) ? "broad_home_root" : null),
    });
  }
  return loaded;
}

async function mappedHomeRefusal(
  db: Database,
  record: { user_id: string; root_id: string; status: string; os_uid: number; path: string | null },
  protectedPaths: string[],
): Promise<{ refusal: string } | { warning: "link_untrusted" | null }> {
  if (record.status !== "active") return { refusal: "mapping_not_active" };
  if (!record.path) return { refusal: "root_missing" };
  if (!hasExactRootUseGrant(db, record.user_id, record.root_id)) {
    return { refusal: "no_root_use_grant" };
  }
  let real: string;
  try {
    real = await realpath(record.path);
  } catch {
    return { refusal: "folder_missing" };
  }
  // A link on the way that the root helper would not follow (root and the
  // person are the trusted owners; slice I14, fix round 2): the home stays as
  // stored, marked, and every request there is refused by the root helper.
  // Its real folder must still pass the home checks (not under /tmp, not a
  // protected path).
  const walk = resolveTrustedPath(record.path, { trustedUids: [0, record.os_uid] });
  if (walk.kind === "untrusted_link") {
    const target = inspectMappedHome(real, record.os_uid, protectedPaths);
    if (!target.ok) return { refusal: target.reason };
    const home = inspectMappedHome(record.path, record.os_uid, protectedPaths);
    return home.ok ? { warning: "link_untrusted" } : { refusal: home.reason };
  }
  // The stored path was canonical when it was provisioned; if resolving it
  // now gives another path, a symbolic link was put somewhere on the way.
  if (real !== record.path) return { refusal: "symbolic_link_on_path" };
  const home = inspectMappedHome(record.path, record.os_uid, protectedPaths);
  return home.ok ? { warning: null } : { refusal: home.reason };
}

// ── The first-owner (bootstrap) token ─────────────────────────────────────
// Installer plan slice 2. The token is a secret that makes its holder the
// owner of the server: it lives only in `<state dir>/bootstrap-token` (0600
// in the 0700 state folder) and in the memory of the one request that checks
// it. Nothing here logs it, returns it in an error, or writes it anywhere else.

export const BOOTSTRAP_TOKEN_FILE = "bootstrap-token";
const DEFAULT_BOOTSTRAP_TOKEN_TTL_MS = 60 * 60 * 1000;

/** The token's lifetime; 0 means "never expires" (as before). A value that
 * is not a whole number from 0 to 30 days refuses the start
 * (backend/settings-check.ts) and reads as the one-hour default here, never as
 * "never expires". */
export function bootstrapTokenTtlMs(env: FoundationEnv): number {
  return numberSettingOrDefault(env, "DECKTERM_BOOTSTRAP_TOKEN_TTL_MS");
}

function bootstrapTokenExpiryMs(mtimeMs: number, env: FoundationEnv): number | null {
  const ttlMs = bootstrapTokenTtlMs(env);
  return ttlMs > 0 ? mtimeMs + ttlMs : null;
}

/** When the token file at `tokenPath` stops working, as an ISO time; null
 * when there is no regular file there or the lifetime is unlimited. Reads the
 * file's metadata only, never its content. */
export async function bootstrapTokenExpiresAt(
  tokenPath: string,
  env: FoundationEnv,
): Promise<string | null> {
  const info = await lstat(tokenPath).catch(() => null);
  if (!info || !info.isFile()) return null;
  const expiresMs = bootstrapTokenExpiryMs(info.mtimeMs, env);
  return expiresMs === null ? null : new Date(expiresMs).toISOString();
}

/** Constant-time comparison: both sides are hashed to 32 bytes first, so
 * neither the time taken nor an early return reveals the expected length. */
export function bootstrapTokenMatches(given: unknown, expected: string): boolean {
  const givenText = typeof given === "string" ? given : "";
  const same = timingSafeEqual(
    createHash("sha256").update(givenText, "utf8").digest(),
    createHash("sha256").update(expected, "utf8").digest(),
  );
  return same && givenText.length > 0 && expected.length > 0;
}

/** True once a real first owner exists (the rule the server uses to decide
 * whether setup is finished). */
export function foundationHasOwner(db: Database): boolean {
  // The legacy/tunnel era created an implicit `anonymous` admin row without a
  // real bootstrap; it must not make a fresh access-mode deployment look
  // bootstrapped, or no real identity ever receives grants. An `anonymous`
  // row still counts when a real bootstrap recorded it (legacy_dev token
  // path) — bootstrapFirstAdmin always writes a bootstrap.admin.create audit
  // row, the legacy-era row has none.
  const realUserCount = (
    db
      .query("SELECT COUNT(*) AS count FROM users WHERE id != 'anonymous'")
      .get() as { count: number }
  ).count;
  const anonymousBootstrapMarker = db
    .query(
      `SELECT 1 FROM audit_events
       WHERE action = 'bootstrap.admin.create'
         AND decision = 'allow'
         AND actor_user_id = 'anonymous'
       LIMIT 1`,
    )
    .get();
  const adminCount = realUserCount + (anonymousBootstrapMarker ? 1 : 0);
  return adminCount > 0;
}

/** Checks the entry at the token path without following a link. Throws when
 * it is not a regular file or other accounts can read it; returns null when
 * there is none. */
export async function inspectBootstrapTokenFile(tokenPath: string) {
  const info = await lstat(tokenPath).catch((err: unknown) => {
    if ((err as { code?: string }).code === "ENOENT") return null;
    throw err;
  });
  if (!info) return null;
  if (!info.isFile()) {
    throw new Error(
      "bootstrap token path is not a regular file (a link or folder is never followed); delete it to regenerate",
    );
  }
  if ((info.mode & 0o077) !== 0) {
    throw new Error(
      "bootstrap token file is readable by group or others; fix permissions to 0600 or delete it to regenerate",
    );
  }
  return info;
}

/** Writes a new token: a new 0600 file in the state folder, renamed over the
 * token path, so a reader sees the old file or the new one, never half of
 * one, and a link at the path is replaced, not followed. Refuses a state
 * folder that other accounts can enter. Returns the token for the one caller
 * that may show it (scripts/setup-token.ts with --show on a terminal). */
export async function writeBootstrapTokenFile(stateDir: string): Promise<{
  tokenPath: string;
  token: string;
  writtenAtMs: number;
}> {
  const folder = await stat(stateDir);
  if (!folder.isDirectory() || (folder.mode & 0o077) !== 0) {
    throw new Error(
      "DeckTerm state folder must be a real folder with mode 0700 before a bootstrap token is written",
    );
  }
  const tokenPath = join(stateDir, BOOTSTRAP_TOKEN_FILE);
  const token = crypto.randomUUID().replace(/-/g, "");
  const tempPath = join(
    stateDir,
    `.${BOOTSTRAP_TOKEN_FILE}.${crypto.randomUUID()}.tmp`,
  );
  try {
    await writeFile(tempPath, `${token}\n`, { mode: 0o600, flag: "wx" });
    await chmod(tempPath, 0o600);
    await rename(tempPath, tokenPath);
  } catch (err) {
    await unlink(tempPath).catch(() => {});
    throw err;
  }
  const written = await lstat(tokenPath);
  return { tokenPath, token, writtenAtMs: written.mtimeMs };
}

async function ensureBootstrapToken({
  db,
  stateDir,
  env,
  now,
}: {
  db: Database;
  stateDir: string;
  env: FoundationEnv;
  now: Date;
}): Promise<FoundationBootstrapStatus> {
  const tokenPath = join(stateDir, BOOTSTRAP_TOKEN_FILE);

  if (foundationHasOwner(db)) {
    return {
      bootstrapped: true,
      mode: "complete",
      tokenPath: null,
      expectedEmail: null,
    };
  }

  const expectedEmail = env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL || null;
  if (expectedEmail) {
    // This server takes no token: remove one left over from token mode, so an
    // unused secret does not stay on disk and scripts/setup-token.ts can tell
    // that a running server is not in token mode (unlink never follows a link).
    await unlink(tokenPath).catch(() => {});
    return {
      bootstrapped: false,
      mode: "env_admin",
      tokenPath: null,
      expectedEmail,
    };
  }

  // No owner yet: a missing or expired token is replaced (the old value stops
  // working because the file is replaced); a link, a folder or a file other
  // accounts can read is refused as before, never repaired silently.
  const tokenStat = await inspectBootstrapTokenFile(tokenPath);
  const expiresMs = tokenStat
    ? bootstrapTokenExpiryMs(tokenStat.mtimeMs, env)
    : null;
  if (!tokenStat || (expiresMs !== null && now.getTime() > expiresMs)) {
    await writeBootstrapTokenFile(stateDir);
  }

  return {
    bootstrapped: false,
    mode: "token",
    tokenPath,
    expectedEmail: null,
  };
}

export async function initializeFoundationState({
  stateDir,
  allowedFileRoots,
  env = process.env,
  now = new Date(),
}: InitializeFoundationStateOptions): Promise<FoundationState> {
  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  await chmod(stateDir, 0o700).catch(() => {});
  const db = openFoundationDb(stateDir);
  migrateFoundationDb(db);

  const roots = await importProjectRoots({ db, allowedFileRoots, env, now });
  if (env.DECKTERM_OS_ISOLATION === "1") {
    roots.push(
      ...(await loadMappedHomeRoots({
        db,
        stateDir,
        env,
        now,
        loadedIds: new Set(roots.map((root) => root.id)),
      })),
    );
  }
  const bootstrap = await ensureBootstrapToken({ db, stateDir, env, now });

  return { db, bootstrap, roots };
}

export function recordTerminalSession(
  db: Database,
  session: {
    id: string;
    actorUserId?: string | null;
    rootId?: string | null;
    cwd: string;
    status?: "active" | "ended";
    lastEventId?: number;
    execKind?: "legacy" | "brokered" | null;
    osUid?: number | null;
    now?: Date;
  },
): void {
  const timestamp = isoDate(session.now || new Date());
  db.query(
    `INSERT INTO terminal_sessions
      (id, actor_user_id, root_id, cwd, status, exec_kind, os_uid, created_at, updated_at, ended_at, termination_scheduled_at, last_event_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       actor_user_id = excluded.actor_user_id,
       root_id = excluded.root_id,
       cwd = excluded.cwd,
       status = excluded.status,
       exec_kind = excluded.exec_kind,
       os_uid = excluded.os_uid,
       updated_at = excluded.updated_at,
       ended_at = excluded.ended_at,
       termination_scheduled_at = CASE
         WHEN excluded.status = 'ended' THEN NULL
         ELSE terminal_sessions.termination_scheduled_at
       END,
       last_event_id = MAX(terminal_sessions.last_event_id, excluded.last_event_id)`,
  ).run(
    session.id,
    session.actorUserId || null,
    session.rootId || null,
    session.cwd,
    session.status || "active",
    session.execKind ?? null,
    session.osUid ?? null,
    timestamp,
    timestamp,
    session.status === "ended" ? timestamp : null,
    null,
    session.lastEventId || 0,
  );
}

/** Which tmux session a linked view uses. Not a binding: it says nothing
 *  about the person or the account, and it never lets a session be adopted. */
export type LinkedViewRecord = {
  terminalId: string;
  /** The terminal the view was opened from; it may itself be a view. */
  sourceTerminalId: string;
  /** The session of the first source, also for a view of a view. */
  tmuxSessionName: string;
  createdAt: string;
};

/**
 * Write a linked view's session row (as recordTerminalSession does) and the
 * record of the tmux session it uses, both or neither. When the source is a
 * view with a record of its own, that record names the session;
 * `sourceSessionName`, the session the source's live handle is attached to,
 * counts only when there is none. A view never changes its session: a second
 * record for the same terminal makes the primary key throw, and the row
 * stays as it was.
 */
export function recordLinkedViewSession(
  db: Database,
  view: Parameters<typeof recordTerminalSession>[1] & {
    sourceTerminalId: string;
    sourceSessionName: string;
  },
): void {
  const now = view.now || new Date();
  db.transaction(() => {
    recordTerminalSession(db, { ...view, now });
    db.query(
      `INSERT INTO terminal_linked_views
         (terminal_id, source_terminal_id, tmux_session_name, created_at)
       VALUES (?1, ?2,
               COALESCE((SELECT tmux_session_name FROM terminal_linked_views
                          WHERE terminal_id = ?2), ?3),
               ?4)`,
    ).run(view.id, view.sourceTerminalId, view.sourceSessionName, isoDate(now));
  })();
}

/** The record of a linked view, whatever the status of its row; null for a
 *  terminal that is no view, or a view made before views were recorded. */
export function getLinkedViewRecord(
  db: Database,
  terminalId: string,
): LinkedViewRecord | null {
  return db
    .query(
      `SELECT terminal_id AS terminalId, source_terminal_id AS sourceTerminalId,
              tmux_session_name AS tmuxSessionName, created_at AS createdAt
         FROM terminal_linked_views
        WHERE terminal_id = ?`,
    )
    .get(terminalId) as LinkedViewRecord | null;
}

/** The ids of the linked views with an ACTIVE row that use this tmux session.
 *  The terminal the session was made for is not among them. */
export function listActiveLinkedViewIds(
  db: Database,
  tmuxSessionName: string,
): string[] {
  const rows = db
    .query(
      `SELECT v.terminal_id AS id
         FROM terminal_linked_views v
         JOIN terminal_sessions s ON s.id = v.terminal_id
        WHERE v.tmux_session_name = ? AND s.status = 'active'
        ORDER BY v.terminal_id`,
    )
    .all(tmuxSessionName) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** Delete every linked-view record whose session row no longer exists (an
 *  older release deletes rows without knowing the records). Returns how many. */
export function deleteLinkedViewsWithoutSession(db: Database): number {
  return db
    .query(
      `DELETE FROM terminal_linked_views
        WHERE terminal_id NOT IN (SELECT id FROM terminal_sessions)`,
    )
    .run().changes;
}

export function getUserSettings(
  db: Database,
  userId: string,
): Record<string, unknown> {
  const rows = db
    .query("SELECT key, value_json FROM user_settings WHERE user_id = ?")
    .all(userId) as Array<{ key: string; value_json: string }>;
  const settings: Record<string, unknown> = {};
  for (const row of rows) {
    try {
      settings[row.key] = JSON.parse(row.value_json);
    } catch {
      // Skip unreadable rows instead of failing the whole read.
    }
  }
  return settings;
}

export function setUserSettings(
  db: Database,
  userId: string,
  entries: Record<string, unknown>,
  now: Date = new Date(),
): void {
  const timestamp = isoDate(now);
  const upsert = db.query(
    `INSERT INTO user_settings (user_id, key, value_json, updated_at)
     VALUES (?, ?, ?, ?)
     ON CONFLICT(user_id, key) DO UPDATE SET
       value_json = excluded.value_json,
       updated_at = excluded.updated_at`,
  );
  const remove = db.query(
    "DELETE FROM user_settings WHERE user_id = ? AND key = ?",
  );
  for (const [key, value] of Object.entries(entries)) {
    if (value === null) remove.run(userId, key);
    else upsert.run(userId, key, JSON.stringify(value), timestamp);
  }
}

export function upsertPushSubscription(
  db: Database,
  subscription: {
    userId: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    expirationTime?: number | null;
    now?: Date;
  },
): { ok: true; id: string } | { ok: false; reason: "endpoint_conflict" } {
  const existing = db
    .query("SELECT id FROM push_subscriptions WHERE endpoint = ?")
    .get(subscription.endpoint) as { id: string } | null;
  const id = existing?.id || createId("push");
  const timestamp = isoDate(subscription.now || new Date());
  const result = db
    .query(
      `INSERT INTO push_subscriptions
        (id, user_id, endpoint, p256dh, auth, expiration_time, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(endpoint) DO UPDATE SET
         p256dh = excluded.p256dh,
         auth = excluded.auth,
         expiration_time = excluded.expiration_time,
         updated_at = excluded.updated_at
       WHERE push_subscriptions.user_id = excluded.user_id`,
    )
    .run(
      id,
      subscription.userId,
      subscription.endpoint,
      subscription.p256dh,
      subscription.auth,
      subscription.expirationTime ?? null,
      timestamp,
      timestamp,
    );
  if (result.changes === 0) {
    return { ok: false, reason: "endpoint_conflict" };
  }
  return { ok: true, id };
}

/** Every user that has at least one push subscription (any device). */
export function listPushSubscriptionUserIds(db: Database): string[] {
  const rows = db
    .query("SELECT DISTINCT user_id FROM push_subscriptions ORDER BY user_id")
    .all() as Array<{ user_id: string }>;
  return rows.map((row) => row.user_id);
}

export function listPushSubscriptionsForUser(
  db: Database,
  userId: string,
): PushSubscriptionRecord[] {
  const rows = db
    .query(
      `SELECT id, user_id, endpoint, p256dh, auth, expiration_time,
              created_at, updated_at
       FROM push_subscriptions
       WHERE user_id = ?
       ORDER BY created_at ASC`,
    )
    .all(userId) as Array<{
    id: string;
    user_id: string;
    endpoint: string;
    p256dh: string;
    auth: string;
    expiration_time: number | null;
    created_at: string;
    updated_at: string;
  }>;
  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    endpoint: row.endpoint,
    p256dh: row.p256dh,
    auth: row.auth,
    expirationTime: row.expiration_time,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  }));
}

export function deletePushSubscriptionForUser(
  db: Database,
  userId: string,
  endpoint: string,
): boolean {
  const result = db
    .query("DELETE FROM push_subscriptions WHERE user_id = ? AND endpoint = ?")
    .run(userId, endpoint);
  return result.changes > 0;
}

export function deletePushSubscriptionById(
  db: Database,
  userId: string,
  id: string,
): boolean {
  const result = db
    .query("DELETE FROM push_subscriptions WHERE user_id = ? AND id = ?")
    .run(userId, id);
  return result.changes > 0;
}

export function markTerminalSessionEnded(
  db: Database,
  id: string,
  now: Date = new Date(),
): void {
  const timestamp = isoDate(now);
  db.transaction(() => {
    // S3: a session whose close the user scheduled (the 15-minute restore
    // window after closing its tab) ends without resume data, whatever ends
    // it: the user closed it. Read termination_scheduled_at before the
    // UPDATE below clears it.
    db.query(
      `DELETE FROM terminal_agent_sessions
       WHERE terminal_id = ?1
         AND EXISTS (SELECT 1 FROM terminal_sessions
                     WHERE id = ?1 AND termination_scheduled_at IS NOT NULL)`,
    ).run(id);
    db.query(
      `UPDATE terminal_sessions
       SET status = 'ended', updated_at = ?, ended_at = COALESCE(ended_at, ?),
           termination_scheduled_at = NULL
       WHERE id = ?`,
    ).run(timestamp, timestamp, id);
  })();
}

// S3: an agent started in this session. `sessionId` must already be a
// validated UUID (or null when the start marker carried none). Touches only
// the session's agent row, so the session row's own lifecycle is unchanged.
// An ENDED session is never written: a start marker whose write was still
// waiting when the session ended (e.g. the user's scheduled close ran out)
// must not bring resume data back.
export function recordAgentSession(
  db: Database,
  terminalId: string,
  agent: {
    agentName: string;
    sessionId: string | null;
    cwd: string;
    now?: Date;
  },
): boolean {
  const result = db
    .query(
      `INSERT INTO terminal_agent_sessions
         (terminal_id, agent_name, agent_session_id, agent_cwd,
          agent_session_updated_at, agent_resume_reserved_at)
       SELECT id, ?, ?, ?, ?, NULL FROM terminal_sessions
       WHERE id = ? AND status != 'ended'
       ON CONFLICT(terminal_id) DO UPDATE SET
         agent_name = excluded.agent_name,
         agent_session_id = excluded.agent_session_id,
         agent_cwd = excluded.agent_cwd,
         agent_session_updated_at = excluded.agent_session_updated_at,
         agent_resume_reserved_at = NULL`,
    )
    .run(
      agent.agentName,
      agent.sessionId,
      agent.cwd,
      isoDate(agent.now || new Date()),
      terminalId,
    );
  return result.changes > 0;
}

// S3: the agent exited normally (or was resumed elsewhere): nothing to resume.
export function clearAgentSession(db: Database, terminalId: string): boolean {
  const result = db
    .query("DELETE FROM terminal_agent_sessions WHERE terminal_id = ?")
    .run(terminalId);
  return result.changes > 0;
}

// S12b: the agent-done gate saw `agentName`'s process end in this terminal.
// Clears the record only when it names that agent: a verdict about one agent
// never removes another agent's record.
export function clearAgentSessionOf(
  db: Database,
  terminalId: string,
  agentName: string,
): boolean {
  const result = db
    .query(
      "DELETE FROM terminal_agent_sessions WHERE terminal_id = ? AND agent_name = ?",
    )
    .run(terminalId, agentName);
  return result.changes > 0;
}

// S3: one resume request takes the ENDED row for the hand-over. The UPDATE
// matches the exact values the request validated and no live reservation,
// so of two concurrent requests (even in two processes) only one wins. A
// reservation older than AGENT_RESUME_RESERVATION_TTL_MS was left by a
// process that died mid-hand-over and is taken over.
export function reserveAgentResume(
  db: Database,
  terminalId: string,
  expected: { agentName: string; sessionId: string | null; cwd: string },
  { now = new Date() }: { now?: Date } = {},
): boolean {
  return reserveAgentResumeToken(db, terminalId, expected, { now }) !== null;
}

// S3: like reserveAgentResume, but returns the owner token stored in the
// row (the reservation time plus a random suffix, so it still sorts by time
// for the stale check). Release and hand-over are conditional on it, so a
// request whose stale reservation was taken over can neither release the
// new owner's reservation nor type into its terminal.
export function reserveAgentResumeToken(
  db: Database,
  terminalId: string,
  expected: { agentName: string; sessionId: string | null; cwd: string },
  { now = new Date() }: { now?: Date } = {},
): string | null {
  const token = `${isoDate(now)}#${crypto.randomUUID()}`;
  const staleBefore = isoDate(
    new Date(now.getTime() - AGENT_RESUME_RESERVATION_TTL_MS),
  );
  const result = db
    .query(
      `UPDATE terminal_agent_sessions
       SET agent_resume_reserved_at = ?
       WHERE terminal_id = ?
         AND agent_name = ? AND agent_session_id IS ? AND agent_cwd = ?
         AND (agent_resume_reserved_at IS NULL
              OR agent_resume_reserved_at < ?)
         AND EXISTS (SELECT 1 FROM terminal_sessions
                     WHERE id = terminal_agent_sessions.terminal_id
                       AND status = 'ended')`,
    )
    .run(
      token,
      terminalId,
      expected.agentName,
      expected.sessionId,
      expected.cwd,
      staleBefore,
    );
  return result.changes === 1 ? token : null;
}

// S3: true while `token` still owns the reservation of `terminalId`.
export function agentResumeReservedBy(
  db: Database,
  terminalId: string,
  token: string,
): boolean {
  const row = db
    .query(
      "SELECT 1 AS owned FROM terminal_agent_sessions WHERE terminal_id = ? AND agent_resume_reserved_at = ?",
    )
    .get(terminalId, token) as { owned: number } | null;
  return row !== null;
}

// S3: the hand-over did not happen (nothing was typed): the row stays
// resumable and a retry may reserve it again.
export function releaseAgentResume(
  db: Database,
  terminalId: string,
  token?: string,
): void {
  if (token === undefined) {
    db.query(
      "UPDATE terminal_agent_sessions SET agent_resume_reserved_at = NULL WHERE terminal_id = ?",
    ).run(terminalId);
    return;
  }
  // Only the owner may release: a taken-over request leaves the row alone.
  db.query(
    "UPDATE terminal_agent_sessions SET agent_resume_reserved_at = NULL WHERE terminal_id = ? AND agent_resume_reserved_at = ?",
  ).run(terminalId, token);
}

// S3: the rows of `actorUserId` other than `excludeId` that name a Codex
// agent in `agentCwd`, uncapped (index idx_terminal_agent_sessions_cwd).
// The caller keeps the live ones and the ended ones with valid data.
export function listCodexAgentRowsInFolder(
  db: Database,
  actorUserId: string,
  agentCwd: string,
  excludeId: string,
): Array<
  Pick<
    RecordedTerminalSession,
    "id" | "status" | "agentName" | "agentSessionId" | "agentCwd"
  >
> {
  const rows = db
    .query(
      `SELECT s.id, s.status, a.agent_name, a.agent_session_id, a.agent_cwd
       FROM terminal_agent_sessions a
       JOIN terminal_sessions s ON s.id = a.terminal_id
       WHERE a.agent_cwd = ? AND a.agent_name = 'codex'
         AND s.actor_user_id = ? AND s.id != ?`,
    )
    .all(agentCwd, actorUserId, excludeId) as Array<{
    id: string;
    status: "active" | "ended";
    agent_name: string | null;
    agent_session_id: string | null;
    agent_cwd: string | null;
  }>;
  return rows.map((row) => ({
    id: row.id,
    status: row.status,
    agentName: row.agent_name,
    agentSessionId: row.agent_session_id,
    agentCwd: row.agent_cwd,
  }));
}

export function scheduleTerminalSessionTermination(
  db: Database,
  id: string,
  terminationScheduledAt: Date,
  now: Date = new Date(),
): void {
  db.query(
    `UPDATE terminal_sessions
     SET termination_scheduled_at = ?, updated_at = ?
     WHERE id = ? AND status = 'active'`,
  ).run(isoDate(terminationScheduledAt), isoDate(now), id);
}

export function cancelTerminalSessionTermination(
  db: Database,
  id: string,
  now: Date = new Date(),
): void {
  db.query(
    `UPDATE terminal_sessions
     SET termination_scheduled_at = NULL, updated_at = ?
     WHERE id = ? AND status = 'active'
       AND termination_scheduled_at IS NOT NULL`,
  ).run(isoDate(now), id);
}

/** Every active session, the oldest first. */
export function listActiveSessionIds(db: Database): string[] {
  const rows = db
    .query("SELECT id FROM terminal_sessions WHERE status = 'active' ORDER BY created_at, id")
    .all() as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** How many active sessions each person has. Someone with none is not in it,
 *  and neither is a session of nobody. */
export function countActiveSessionsByPerson(db: Database): Map<string, number> {
  const rows = db
    .query(
      `SELECT actor_user_id AS person, COUNT(*) AS sessions FROM terminal_sessions
       WHERE status = 'active' AND actor_user_id IS NOT NULL
       GROUP BY actor_user_id`,
    )
    .all() as Array<{ person: string; sessions: number }>;
  return new Map(rows.map((row) => [row.person, row.sessions]));
}

/** The active sessions whose close deadline has passed, the longest overdue
 *  first. */
export function listSessionIdsDueToClose(
  db: Database,
  now: Date = new Date(),
): string[] {
  const rows = db
    .query(
      `SELECT id FROM terminal_sessions
       WHERE status = 'active' AND termination_scheduled_at IS NOT NULL
         AND termination_scheduled_at <= ?
       ORDER BY termination_scheduled_at, id`,
    )
    .all(isoDate(now)) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** The active sessions of a person that run in DeckTerm's own tmux server, or
 *  as programs of DeckTerm itself: every one that is not brokered. */
export function listActiveSharedSessionIds(db: Database, userId: string): string[] {
  const rows = db
    .query(
      `SELECT id FROM terminal_sessions
       WHERE actor_user_id = ? AND status = 'active'
         AND exec_kind IS NOT 'brokered'
       ORDER BY created_at, id`,
    )
    .all(userId) as Array<{ id: string }>;
  return rows.map((row) => row.id);
}

/** The same for everybody whose account is disabled. A session that belongs to
 *  no account is never among them. */
export function listSharedSessionsOfDisabledPeople(
  db: Database,
): Array<{ id: string; userId: string }> {
  return db
    .query(
      `SELECT s.id AS id, u.id AS userId
       FROM terminal_sessions s JOIN users u ON u.id = s.actor_user_id
       WHERE s.status = 'active' AND s.exec_kind IS NOT 'brokered'
         AND u.disabled = 1
       ORDER BY s.created_at, s.id`,
    )
    .all() as Array<{ id: string; userId: string }>;
}

/** How many sessions of a person are recorded active, brokered or not. */
export function countActiveTerminalSessions(db: Database, userId: string): number {
  const row = db
    .query(
      "SELECT count(*) AS n FROM terminal_sessions WHERE actor_user_id = ? AND status = 'active'",
    )
    .get(userId) as { n: number };
  return row.n;
}

// A session row with its S3 agent row (alias s = terminal_sessions, a =
// terminal_agent_sessions, LEFT JOINed: no agent row reads as NULLs).
const SESSION_SELECT_COLUMNS = `s.id AS id, s.actor_user_id AS actor_user_id,
       s.root_id AS root_id, s.cwd AS cwd, s.status AS status,
       s.exec_kind AS exec_kind, s.os_uid AS os_uid,
       s.created_at AS created_at, s.updated_at AS updated_at,
       s.ended_at AS ended_at,
       s.termination_scheduled_at AS termination_scheduled_at,
       s.last_event_id AS last_event_id,
       a.agent_name AS agent_name, a.agent_session_id AS agent_session_id,
       a.agent_cwd AS agent_cwd,
       a.agent_session_updated_at AS agent_session_updated_at,
       a.agent_resume_reserved_at AS agent_resume_reserved_at`;

export function getTerminalSession(
  db: Database,
  id: string,
): RecordedTerminalSession | null {
  const row = db
    .query(
      `SELECT ${SESSION_SELECT_COLUMNS}
       FROM terminal_sessions s
       LEFT JOIN terminal_agent_sessions a ON a.terminal_id = s.id
       WHERE s.id = ?`,
    )
    .get(id) as {
    id: string;
    actor_user_id: string | null;
    root_id: string | null;
    cwd: string;
    status: "active" | "ended";
    exec_kind: "legacy" | "brokered" | null;
    os_uid: number | null;
    created_at: string;
    updated_at: string;
    ended_at: string | null;
    termination_scheduled_at: string | null;
    last_event_id: number;
    agent_name: string | null;
    agent_session_id: string | null;
    agent_cwd: string | null;
    agent_session_updated_at: string | null;
    agent_resume_reserved_at: string | null;
  } | null;

  if (!row) return null;
  return {
    id: row.id,
    actorUserId: row.actor_user_id,
    rootId: row.root_id,
    cwd: row.cwd,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    terminationScheduledAt: row.termination_scheduled_at,
    lastEventId: row.last_event_id || 0,
    execKind: row.exec_kind ?? null,
    osUid: row.os_uid ?? null,
    agentName: row.agent_name ?? null,
    agentSessionId: row.agent_session_id ?? null,
    agentCwd: row.agent_cwd ?? null,
    agentSessionUpdatedAt: row.agent_session_updated_at ?? null,
    agentResumeReservedAt: row.agent_resume_reserved_at ?? null,
  };
}

export function listTerminalSessionsForActor(
  db: Database,
  actorUserId: string,
  options: {
    /**
     * Cap on ENDED sessions returned. The capped subset is SELECTED by
     * ended-at recency (most recently ended survive the cap), but the
     * returned list keeps the legacy presentation order: created_at DESC
     * across active + ended alike. Active sessions are always returned in
     * full. Ended rows past the cap stay in the DB for their retention TTL —
     * this only bounds the listing, so the sessions UI / GET /api/terminals
     * don't pay for weeks of dead rows. Omit for the unlimited legacy
     * behavior.
     */
    endedLimit?: number;
  } = {},
): RecordedTerminalSession[] {
  const endedLimit = options.endedLimit;
  const capEnded =
    typeof endedLimit === "number" &&
    Number.isFinite(endedLimit) &&
    endedLimit >= 0;
  const query = capEnded
    ? `SELECT ${SESSION_SELECT_COLUMNS}
       FROM terminal_sessions s
       LEFT JOIN terminal_agent_sessions a ON a.terminal_id = s.id
       WHERE s.actor_user_id = ?1 AND s.status != 'ended'
       UNION ALL
       SELECT ${SESSION_SELECT_COLUMNS}
       FROM (
         SELECT *
         FROM terminal_sessions
         WHERE actor_user_id = ?1 AND status = 'ended'
         ORDER BY COALESCE(ended_at, updated_at, created_at) DESC
         LIMIT ?2
       ) s
       LEFT JOIN terminal_agent_sessions a ON a.terminal_id = s.id
       ORDER BY created_at DESC`
    : `SELECT ${SESSION_SELECT_COLUMNS}
       FROM terminal_sessions s
       LEFT JOIN terminal_agent_sessions a ON a.terminal_id = s.id
       WHERE s.actor_user_id = ?
       ORDER BY s.created_at DESC`;
  const rows = (
    capEnded
      ? db.query(query).all(actorUserId, Math.floor(endedLimit))
      : db.query(query).all(actorUserId)
  ) as Array<{
    id: string;
    actor_user_id: string | null;
    root_id: string | null;
    cwd: string;
    status: "active" | "ended";
    exec_kind: "legacy" | "brokered" | null;
    os_uid: number | null;
    created_at: string;
    updated_at: string;
    ended_at: string | null;
    termination_scheduled_at: string | null;
    last_event_id: number;
    agent_name: string | null;
    agent_session_id: string | null;
    agent_cwd: string | null;
    agent_session_updated_at: string | null;
    agent_resume_reserved_at: string | null;
  }>;

  return rows.map((row) => ({
    id: row.id,
    actorUserId: row.actor_user_id,
    rootId: row.root_id,
    cwd: row.cwd,
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    endedAt: row.ended_at,
    terminationScheduledAt: row.termination_scheduled_at,
    lastEventId: row.last_event_id || 0,
    execKind: row.exec_kind ?? null,
    osUid: row.os_uid ?? null,
    agentName: row.agent_name ?? null,
    agentSessionId: row.agent_session_id ?? null,
    agentCwd: row.agent_cwd ?? null,
    agentSessionUpdatedAt: row.agent_session_updated_at ?? null,
    agentResumeReservedAt: row.agent_resume_reserved_at ?? null,
  }));
}

// S3: ENDED rows that still name an agent (candidates for Resume), newest
// end first, at most `limit`. GET /api/terminals lists the valid ones even
// past the ended-row cap; the caller validates every stored value.
export function listResumableEndedSessionsForActor(
  db: Database,
  actorUserId: string,
  limit: number,
): RecordedTerminalSession[] {
  const rows = db
    .query(
      `SELECT s.id FROM terminal_sessions s
       JOIN terminal_agent_sessions a ON a.terminal_id = s.id
       WHERE s.actor_user_id = ? AND s.status = 'ended'
         AND a.agent_name IN ('claude', 'codex')
       ORDER BY COALESCE(s.ended_at, s.updated_at, s.created_at) DESC
       LIMIT ?`,
    )
    .all(actorUserId, Math.max(0, Math.floor(limit))) as Array<{ id: string }>;
  return rows
    .map((row) => getTerminalSession(db, row.id))
    .filter((row): row is RecordedTerminalSession => row !== null);
}

function decodeTerminalEventData(data: unknown): string | null {
  if (data == null) return null;
  if (typeof data === "string") return data;
  if (data instanceof Uint8Array) {
    return new TextDecoder().decode(data);
  }
  if (data instanceof ArrayBuffer) {
    return new TextDecoder().decode(new Uint8Array(data));
  }
  return String(data);
}

export function appendTerminalEvent(
  db: Database,
  event: {
    terminalId: string;
    kind: TerminalEventKind;
    data?: string | Uint8Array | null;
    dataJson?: Record<string, unknown> | null;
    now?: Date;
  },
): number {
  const timestamp = isoDate(event.now || new Date());
  const dataBlob = event.data == null ? null : Buffer.from(event.data);
  const dataJson = event.dataJson ? JSON.stringify(event.dataJson) : null;

  db.query(
    `INSERT INTO terminal_events (terminal_id, kind, data_blob, data_json, created_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(event.terminalId, event.kind, dataBlob, dataJson, timestamp);

  const idRow = db.query("SELECT last_insert_rowid() AS id").get() as {
    id: number | bigint;
  };
  const id = Number(idRow.id);
  db.query(
    `UPDATE terminal_sessions
     SET last_event_id = ?, updated_at = ?
     WHERE id = ?`,
  ).run(id, timestamp, event.terminalId);
  return id;
}

export function listTerminalEventsAfter(
  db: Database,
  terminalId: string,
  lastEventId: number,
  options: { limit?: number; kinds?: TerminalEventKind[] } = {},
): RecordedTerminalEvent[] {
  const safeLastEventId = Number.isFinite(lastEventId)
    ? Math.max(0, Math.floor(lastEventId))
    : 0;
  const safeLimit = Math.max(
    1,
    Math.min(10_000, Math.floor(options.limit ?? 1000)),
  );
  const kinds = options.kinds ?? null;
  const kindFilter =
    kinds && kinds.length > 0
      ? ` AND kind IN (${kinds.map(() => "?").join(", ")})`
      : "";
  const rows = db
    .query(
      `SELECT id, terminal_id, kind, data_blob, data_json, created_at
       FROM terminal_events
       WHERE terminal_id = ? AND id > ?${kindFilter}
       ORDER BY id ASC
       LIMIT ?`,
    )
    .all(
      terminalId,
      safeLastEventId,
      ...(kinds && kinds.length > 0 ? kinds : []),
      safeLimit,
    ) as Array<{
    id: number;
    terminal_id: string;
    kind: TerminalEventKind;
    data_blob: unknown;
    data_json: string | null;
    created_at: string;
  }>;

  return rows.map((row) => {
    let dataJson: Record<string, unknown> | null = null;
    if (row.data_json) {
      try {
        dataJson = JSON.parse(row.data_json) as Record<string, unknown>;
      } catch {
        dataJson = null;
      }
    }
    return {
      id: row.id,
      terminalId: row.terminal_id,
      kind: row.kind,
      data: decodeTerminalEventData(row.data_blob),
      dataJson,
      createdAt: row.created_at,
    };
  });
}

export function writeAuditEvent(
  db: Database,
  event: {
    actorUserId?: string | null;
    action: string;
    resourceType: string;
    resourceId?: string | null;
    decision: "allow" | "deny";
    reason?: string | null;
    data?: Record<string, unknown>;
    now?: Date;
  },
): string {
  const id = createId("audit");
  db.query(
    `INSERT INTO audit_events
      (id, actor_user_id, action, resource_type, resource_id, decision, reason, data_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    id,
    event.actorUserId || null,
    event.action,
    event.resourceType,
    event.resourceId || null,
    event.decision,
    event.reason || null,
    JSON.stringify(event.data || {}),
    isoDate(event.now || new Date()),
  );
  return id;
}

export function grantScopedCapability(
  db: Database,
  grant: {
    userId: string;
    capability: ScopedGrantCapability;
    resourceType: string;
    resourceId: string;
    now?: Date;
  },
): string {
  const existing = db
    .query(
      `SELECT id FROM scoped_grants
       WHERE user_id = ? AND capability = ? AND resource_type = ? AND resource_id = ?`,
    )
    .get(
      grant.userId,
      grant.capability,
      grant.resourceType,
      grant.resourceId,
    ) as { id: string } | null;
  const id = existing?.id || createId("grant");
  const timestamp = isoDate(grant.now || new Date());
  db.query(
    `INSERT INTO scoped_grants
      (id, user_id, capability, resource_type, resource_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(user_id, capability, resource_type, resource_id) DO UPDATE SET
       updated_at = excluded.updated_at`,
  ).run(
    id,
    grant.userId,
    grant.capability,
    grant.resourceType,
    grant.resourceId,
    timestamp,
    timestamp,
  );
  return id;
}

export function hasScopedGrant(
  db: Database,
  grant: {
    userId: string;
    capability: ScopedGrantCapability;
    resourceType: string;
    resourceId: string;
  },
): boolean {
  const row = db
    .query(
      `SELECT 1 AS allowed FROM scoped_grants
       WHERE user_id = ?
         AND capability = ?
         AND (resource_type = ? OR resource_type = '*')
         AND (resource_id = ? OR resource_id = '*')
       LIMIT 1`,
    )
    .get(
      grant.userId,
      grant.capability,
      grant.resourceType,
      grant.resourceId,
    ) as { allowed: number } | null;
  return Boolean(row);
}

export function isBootstrapComplete(state: FoundationState): boolean {
  return state.bootstrap.bootstrapped;
}

export function getUserById(
  db: Database,
  userId: string,
): { id: string; email: string | null; role: string } | null {
  const row = db
    .query("SELECT id, email, role FROM users WHERE id = ?")
    .get(userId) as { id: string; email: string | null; role: string } | null;
  return row || null;
}

// ---------------------------------------------------------------------------
// B3 S1 — user provisioning state primitives (migration 5).
// ---------------------------------------------------------------------------

export type FoundationUserRole = "owner" | "admin" | "member";

export type FoundationUser = {
  id: string;
  email: string | null;
  displayName: string | null;
  role: FoundationUserRole;
  disabled: boolean;
  multiuserReviewedAt: string | null;
};

export type FoundationIdentity = {
  id: string;
  provider: string;
  issuer: string;
  subject: string;
  email: string | null;
};

type UserRowRaw = {
  id: string;
  email: string | null;
  display_name: string | null;
  role: string;
  disabled: number;
  multiuser_reviewed_at: string | null;
};

function mapUserRow(row: UserRowRaw): FoundationUser {
  return {
    id: row.id,
    email: row.email,
    displayName: row.display_name,
    role: row.role as FoundationUserRole,
    disabled: Boolean(row.disabled),
    multiuserReviewedAt: row.multiuser_reviewed_at,
  };
}

type IdentityRowRaw = {
  id: string;
  provider: string;
  issuer: string;
  provider_subject: string;
  user_id: string;
  email: string | null;
};

function mapIdentityRow(
  row: Omit<IdentityRowRaw, "user_id">,
): Omit<FoundationIdentity, "email"> & { email: string | null } {
  return {
    id: row.id,
    provider: row.provider,
    issuer: row.issuer,
    subject: row.provider_subject,
    email: row.email,
  };
}

/**
 * Opaque id for invited (non-grandfathered) users: `user_` + 12 lowercase hex
 * chars from a crypto-random source. Existing ids (Cloudflare Access `sub`
 * values, legacy `anonymous`, etc.) are grandfathered and never re-parsed.
 */
export function generateUserId(): string {
  const bytes = new Uint8Array(6);
  crypto.getRandomValues(bytes);
  const hex = Array.from(bytes, (byte) =>
    byte.toString(16).padStart(2, "0"),
  ).join("");
  return `user_${hex}`;
}

export function getFoundationUserById(
  db: Database,
  userId: string,
): FoundationUser | null {
  const row = db
    .query(
      `SELECT id, email, display_name, role, disabled, multiuser_reviewed_at
       FROM users WHERE id = ?`,
    )
    .get(userId) as UserRowRaw | null;
  return row ? mapUserRow(row) : null;
}

export function listFoundationUsers(db: Database): Array<
  FoundationUser & {
    identities: Array<
      Omit<FoundationIdentity, "email"> & { email: string | null }
    >;
  }
> {
  const userRows = db
    .query(
      `SELECT id, email, display_name, role, disabled, multiuser_reviewed_at
       FROM users ORDER BY created_at ASC`,
    )
    .all() as UserRowRaw[];
  const identityRows = db
    .query(
      `SELECT id, provider, issuer, provider_subject, user_id, email
       FROM auth_identities`,
    )
    .all() as IdentityRowRaw[];

  const identitiesByUser = new Map<
    string,
    Array<Omit<FoundationIdentity, "email"> & { email: string | null }>
  >();
  for (const row of identityRows) {
    const list = identitiesByUser.get(row.user_id) ?? [];
    list.push(mapIdentityRow(row));
    identitiesByUser.set(row.user_id, list);
  }

  return userRows.map((row) => ({
    ...mapUserRow(row),
    identities: identitiesByUser.get(row.id) ?? [],
  }));
}

export class IdentityConflictError extends Error {
  constructor(message = "identity conflict") {
    super(message);
    this.name = "IdentityConflictError";
  }
}

/** An identity DeckTerm refuses to store (company sign-in, design 6.1): an
 * "oidc" identity whose issuer is not the configured one or whose subject is
 * not "oid:" + a lower-case GUID. */
export class InvalidIdentityError extends Error {
  constructor(message = "invalid identity") {
    super(message);
    this.name = "InvalidIdentityError";
  }
}

/**
 * The company sign-in issuer this server is configured with (design 6.2), or
 * "" when company sign-in is not requested. The start-up check refuses any
 * DECKTERM_OIDC_ISSUER that is not exactly the single-tenant issuer, so a
 * running server compares against the validated value.
 */
function configuredOidcIssuer(env: FoundationEnv): string {
  return oidcSignInRequested(env) ? (env.DECKTERM_OIDC_ISSUER ?? "") : "";
}

/** True when the triple is an "oidc" identity this server may store or look
 * up: the configured issuer character for character, and an oid: subject. */
function isAcceptedOidcTriple(
  triple: { issuer: string; subject: string },
  env: FoundationEnv,
): boolean {
  const issuer = configuredOidcIssuer(env);
  return (
    issuer !== "" &&
    triple.issuer === issuer &&
    isOidcObjectIdSubject(triple.subject)
  );
}

/**
 * Invite a new user by canonical identity in one transaction. Throws
 * IdentityConflictError (leaving no orphan user row) if the (provider,
 * issuer, subject) triple already exists — collisions never merge rows.
 * Inviting as 'admin' sets multiuser_reviewed_at at creation time: the owner
 * explicitly chose the role, so it does not need a later §1.6 review.
 * Provider 'oidc' (company sign-in, design 6.3) is accepted only with the
 * configured issuer and an "oid:<lower-case GUID>" subject; anything else
 * throws InvalidIdentityError before any row is written. The e-mail is
 * display only.
 */
export function createInvitedUser(
  db: Database,
  opts: {
    provider: string;
    issuer: string;
    subject: string;
    email?: string | null;
    displayName?: string | null;
    role: "admin" | "member";
    now?: Date;
  },
  env: FoundationEnv = process.env,
): { user: FoundationUser; identityId: string } {
  const now = opts.now || new Date();
  const timestamp = isoDate(now);

  if (opts.provider === "oidc" && !isAcceptedOidcTriple(opts, env)) {
    throw new InvalidIdentityError(
      "an oidc identity needs the configured issuer and an oid:<object id> subject",
    );
  }

  const existing = db
    .query(
      `SELECT id FROM auth_identities
       WHERE provider = ? AND issuer = ? AND provider_subject = ?`,
    )
    .get(opts.provider, opts.issuer, opts.subject) as { id: string } | null;
  if (existing) {
    throw new IdentityConflictError(
      `identity already exists for provider=${opts.provider} issuer=${opts.issuer} subject=${opts.subject}`,
    );
  }

  // Fix 1 (defense against a disable bypass): reject the invite when it
  // would shadow a grandfathered identity that future logins still resolve
  // to via resolveUserForActor's fallback chain. Without this, an admin
  // could re-invite a disabled/owner subject and future logins would
  // resolve to the fresh, enabled invited row instead of the original
  // (possibly disabled) one — the exact-triple pre-check above only catches
  // an identical (provider, issuer, subject) row, not these fallbacks.
  const grandfatheredIdentity = db
    .query(
      `SELECT user_id FROM auth_identities
       WHERE provider = ? AND issuer = '' AND provider_subject = ?`,
    )
    .get(opts.provider, opts.subject) as { user_id: string } | null;
  if (grandfatheredIdentity) {
    throw new IdentityConflictError(
      `a grandfathered identity already exists for provider=${opts.provider} subject=${opts.subject} (user_id=${grandfatheredIdentity.user_id}); inviting this subject would shadow future logins for that user`,
    );
  }
  if (opts.provider === "cloudflare_access") {
    const grandfatheredUserRow = db
      .query("SELECT id FROM users WHERE id = ?")
      .get(opts.subject) as { id: string } | null;
    if (grandfatheredUserRow) {
      throw new IdentityConflictError(
        `a users row already exists with id=${opts.subject} (the grandfathered users.id fallback resolveUserForActor uses for cloudflare_access); inviting this subject would shadow it`,
      );
    }
  }

  const userId = generateUserId();
  const identityId = createId("ident");
  const reviewedAt = opts.role === "admin" ? timestamp : null;

  const run = db.transaction(() => {
    db.query(
      `INSERT INTO users
        (id, email, display_name, role, disabled, multiuser_reviewed_at, created_at, updated_at)
       VALUES (?, ?, ?, ?, 0, ?, ?, ?)`,
    ).run(
      userId,
      opts.email ?? null,
      opts.displayName ?? null,
      opts.role,
      reviewedAt,
      timestamp,
      timestamp,
    );
    db.query(
      `INSERT INTO auth_identities
        (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      identityId,
      opts.provider,
      opts.issuer,
      opts.subject,
      userId,
      opts.email ?? null,
      timestamp,
      timestamp,
    );
  });
  try {
    run();
  } catch (err) {
    // Same fail-closed conversion as resolveUserForActor's self-heal: the
    // pre-check above races a concurrent writer and the UNIQUE index is the
    // backstop. The transaction rolled back, so no orphan user row remains.
    const message = err instanceof Error ? err.message : String(err);
    if (/UNIQUE constraint failed/i.test(message)) {
      throw new IdentityConflictError(
        `identity already exists for provider=${opts.provider} issuer=${opts.issuer} subject=${opts.subject}`,
      );
    }
    throw err;
  }

  const user = getFoundationUserById(db, userId);
  if (!user) {
    throw new Error(`failed to create invited user: ${userId}`);
  }
  return { user, identityId };
}

/**
 * Change a user's role in one transaction. Demoting to 'member' deletes that
 * user's wildcard scoped_grants rows (resource_type='*' OR resource_id='*')
 * in the same transaction — 'member' never retains wildcards. Non-wildcard
 * (scoped) grants survive the demotion.
 */
export function setUserRole(
  db: Database,
  opts: { userId: string; role: FoundationUserRole; now?: Date },
): FoundationUser {
  const now = opts.now || new Date();
  const timestamp = isoDate(now);

  if (!getFoundationUserById(db, opts.userId)) {
    throw new Error(`user not found: ${opts.userId}`);
  }

  const run = db.transaction(() => {
    db.query("UPDATE users SET role = ?, updated_at = ? WHERE id = ?").run(
      opts.role,
      timestamp,
      opts.userId,
    );
    if (opts.role === "member") {
      db.query(
        `DELETE FROM scoped_grants
         WHERE user_id = ? AND (resource_type = '*' OR resource_id = '*')`,
      ).run(opts.userId);
    }
  });
  run();

  const updated = getFoundationUserById(db, opts.userId);
  if (!updated) {
    throw new Error(`user not found after role update: ${opts.userId}`);
  }
  return updated;
}

export function setUserDisabled(
  db: Database,
  opts: { userId: string; disabled: boolean; now?: Date },
): FoundationUser {
  const now = opts.now || new Date();
  const timestamp = isoDate(now);

  if (!getFoundationUserById(db, opts.userId)) {
    throw new Error(`user not found: ${opts.userId}`);
  }

  db.query("UPDATE users SET disabled = ?, updated_at = ? WHERE id = ?").run(
    opts.disabled ? 1 : 0,
    timestamp,
    opts.userId,
  );

  const updated = getFoundationUserById(db, opts.userId);
  if (!updated) {
    throw new Error(`user not found after disabled update: ${opts.userId}`);
  }
  return updated;
}

/**
 * Marks a user as reviewed under the §1.6 multiuser enablement gate (sets
 * multiuser_reviewed_at). Used by POST /api/users/:id/review (all four
 * decisions set it, per plan §4/§6) and the orphan-principal disable path.
 */
export function markUserReviewed(
  db: Database,
  opts: { userId: string; now?: Date },
): void {
  const timestamp = isoDate(opts.now || new Date());
  db.query(
    "UPDATE users SET multiuser_reviewed_at = ?, updated_at = ? WHERE id = ?",
  ).run(timestamp, timestamp, opts.userId);
}

// ---------------------------------------------------------------------------
// B2 — OS account mappings (migration 6). Pure DB layer: eligibility is
// validated by the caller (server API / resolver) via os-mapping-eligibility
// BEFORE createOsMapping/reactivateOsMapping, and independently by the root
// broker on every call (Codex #2). Suspending/deleting a mapping must be
// composed with the B3 revocation kill path by the caller (Codex #6) — this
// module never reaches into server-side live state.
// ---------------------------------------------------------------------------

export type OsMappingStatus = "active" | "suspended";

export type OsMapping = {
  userId: string;
  osUsername: string;
  osUid: number;
  osGid: number;
  status: OsMappingStatus;
  suspendReason: string | null;
  createdBy: string;
};

type OsMappingRowRaw = {
  user_id: string;
  os_username: string;
  os_uid: number;
  os_gid: number;
  status: string;
  suspend_reason: string | null;
  created_by: string;
};

function mapOsMappingRow(row: OsMappingRowRaw): OsMapping {
  return {
    userId: row.user_id,
    osUsername: row.os_username,
    osUid: row.os_uid,
    osGid: row.os_gid,
    status: row.status as OsMappingStatus,
    suspendReason: row.suspend_reason,
    createdBy: row.created_by,
  };
}

export function getOsMapping(db: Database, userId: string): OsMapping | null {
  const row = db
    .query(
      `SELECT user_id, os_username, os_uid, os_gid, status, suspend_reason, created_by
       FROM user_os_mappings WHERE user_id = ?`,
    )
    .get(userId) as OsMappingRowRaw | null;
  return row ? mapOsMappingRow(row) : null;
}

export function listOsMappings(db: Database): OsMapping[] {
  const rows = db
    .query(
      `SELECT user_id, os_username, os_uid, os_gid, status, suspend_reason, created_by
       FROM user_os_mappings ORDER BY os_username`,
    )
    .all() as OsMappingRowRaw[];
  return rows.map(mapOsMappingRow);
}

/**
 * Create (or replace) a user's OS mapping as `active`. The caller MUST have run
 * eligibility validation on `(osUsername, osUid, osGid)` first. The partial
 * unique index on `os_uid WHERE status='active'` enforces that no two active
 * DeckTerm users share a unix account (B1 §2.1 / Codex #2) — a collision throws
 * a UNIQUE constraint error the caller surfaces as a conflict.
 */
export function createOsMapping(
  db: Database,
  opts: {
    userId: string;
    osUsername: string;
    osUid: number;
    osGid: number;
    createdBy: string;
    now?: Date;
  },
): OsMapping {
  const timestamp = isoDate(opts.now || new Date());
  if (!getFoundationUserById(db, opts.userId)) {
    throw new Error(`user not found: ${opts.userId}`);
  }
  db.query(
    `INSERT INTO user_os_mappings
       (user_id, os_username, os_uid, os_gid, status, suspend_reason, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'active', NULL, ?, ?, ?)
     ON CONFLICT(user_id) DO UPDATE SET
       os_username = excluded.os_username,
       os_uid = excluded.os_uid,
       os_gid = excluded.os_gid,
       status = 'active',
       suspend_reason = NULL,
       updated_at = excluded.updated_at`,
  ).run(
    opts.userId,
    opts.osUsername,
    opts.osUid,
    opts.osGid,
    opts.createdBy,
    timestamp,
    timestamp,
  );
  const created = getOsMapping(db, opts.userId);
  if (!created) {
    throw new Error(`os mapping not found after create: ${opts.userId}`);
  }
  return created;
}

/**
 * Suspend a mapping (drift, manual, or eligibility loss). Returns the updated
 * mapping (null if none) so the caller can run the revocation kill path for the
 * user (Codex #6). Idempotent.
 */
export function suspendOsMapping(
  db: Database,
  opts: { userId: string; reason: string; now?: Date },
): OsMapping | null {
  const timestamp = isoDate(opts.now || new Date());
  db.query(
    `UPDATE user_os_mappings
       SET status = 'suspended', suspend_reason = ?, updated_at = ?
     WHERE user_id = ?`,
  ).run(opts.reason, timestamp, opts.userId);
  return getOsMapping(db, opts.userId);
}

/**
 * Reactivate a suspended mapping. The caller MUST re-run eligibility validation
 * first (suspension is never auto-reversed, B2 §2). The active-uid unique index
 * still applies — reactivating onto a uid another active mapping holds throws.
 */
export function reactivateOsMapping(
  db: Database,
  opts: { userId: string; now?: Date },
): OsMapping | null {
  const timestamp = isoDate(opts.now || new Date());
  db.query(
    `UPDATE user_os_mappings
       SET status = 'active', suspend_reason = NULL, updated_at = ?
     WHERE user_id = ?`,
  ).run(timestamp, opts.userId);
  return getOsMapping(db, opts.userId);
}

export function deleteOsMapping(db: Database, userId: string): void {
  db.query("DELETE FROM user_os_mappings WHERE user_id = ?").run(userId);
}

/**
 * The mapping's version: its `updated_at` exactly as stored. Every create,
 * suspend and reactivate changes it, so a binding that recorded it shows
 * whether the mapping is still the one a terminal was started under.
 */
export function getOsMappingVersion(
  db: Database,
  userId: string,
): string | null {
  const row = db
    .query("SELECT updated_at FROM user_os_mappings WHERE user_id = ?")
    .get(userId) as { updated_at: string } | null;
  return row?.updated_at ?? null;
}

// ---------------------------------------------------------------------------
// Brokered session bindings (isolation plan slice I6, design 5.1). Written
// once when a brokered terminal is created; read by start-up adoption
// (slice I7), which adopts a session only when the person, the mapping (with
// its version), the account and the exact tmux session (name and tmux's own
// creation time) still match.
// ---------------------------------------------------------------------------

export type BrokeredSessionBinding = {
  terminalId: string;
  userId: string;
  osUsername: string;
  osUid: number;
  osGid: number;
  /** `user_os_mappings.updated_at` when the terminal was made, as stored. */
  mappingUpdatedAt: string;
  tmuxSessionName: string;
  /** tmux `#{session_created}` (seconds since 1970) of that session. */
  tmuxSessionCreated: number;
  /** The protocol the start-up handshake read; null when it did not run. */
  brokerProtocol: number | null;
  createdAt: string;
};

/**
 * Write the binding of a brokered terminal. One statement, so every guard is
 * checked at the moment of writing: the session row is active, brokered,
 * belongs to `userId` and runs under `osUid`; the person is not disabled;
 * the mapping is active, names the same account, uid and gid, and still has
 * the version `mappingUpdatedAt` the caller read before the spawn. Returns
 * false (nothing written) when a guard fails or the creation time is not a
 * positive whole number of seconds that is not in the future. A second write
 * for the same terminal replaces nothing: the primary key makes it throw.
 */
export function recordBrokeredSessionBinding(
  db: Database,
  input: {
    terminalId: string;
    userId: string;
    osUsername: string;
    osUid: number;
    osGid: number;
    mappingUpdatedAt: string;
    tmuxSessionName: string;
    tmuxSessionCreated: number;
    brokerProtocol: number | null;
    now?: Date;
  },
): boolean {
  const now = input.now || new Date();
  const created = input.tmuxSessionCreated;
  if (
    !Number.isSafeInteger(created) ||
    created < 1 ||
    created > Math.floor(now.getTime() / 1000)
  ) {
    return false;
  }
  const result = db
    .query(
      `INSERT INTO brokered_session_bindings
         (terminal_id, user_id, os_username, os_uid, os_gid, mapping_updated_at,
          tmux_session_name, tmux_session_created, broker_protocol, created_at)
       SELECT s.id, m.user_id, m.os_username, m.os_uid, m.os_gid, m.updated_at,
              ?, ?, ?, ?
         FROM terminal_sessions s
         JOIN user_os_mappings m ON m.user_id = s.actor_user_id
         JOIN users u ON u.id = m.user_id
        WHERE s.id = ?
          AND s.status = 'active'
          AND s.exec_kind = 'brokered'
          AND s.os_uid = m.os_uid
          AND u.disabled = 0
          AND m.user_id = ?
          AND m.status = 'active'
          AND m.os_username = ?
          AND m.os_uid = ?
          AND m.os_gid = ?
          AND m.updated_at = ?`,
    )
    .run(
      input.tmuxSessionName,
      created,
      input.brokerProtocol,
      isoDate(now),
      input.terminalId,
      input.userId,
      input.osUsername,
      input.osUid,
      input.osGid,
      input.mappingUpdatedAt,
    );
  return result.changes === 1;
}

/**
 * The binding of an ACTIVE session row, or null. The binding of an ended row
 * stays in the table until the retention sweep deletes it with the row, but
 * it is never returned here, so nothing reads it as a live session.
 */
export function getBrokeredSessionBinding(
  db: Database,
  terminalId: string,
): BrokeredSessionBinding | null {
  const row = db
    .query(
      `SELECT b.terminal_id, b.user_id, b.os_username, b.os_uid, b.os_gid,
              b.mapping_updated_at, b.tmux_session_name, b.tmux_session_created,
              b.broker_protocol, b.created_at
         FROM brokered_session_bindings b
         JOIN terminal_sessions s ON s.id = b.terminal_id
        WHERE b.terminal_id = ? AND s.status = 'active'`,
    )
    .get(terminalId) as {
    terminal_id: string;
    user_id: string;
    os_username: string;
    os_uid: number;
    os_gid: number;
    mapping_updated_at: string;
    tmux_session_name: string;
    tmux_session_created: number;
    broker_protocol: number | null;
    created_at: string;
  } | null;
  if (!row) return null;
  return {
    terminalId: row.terminal_id,
    userId: row.user_id,
    osUsername: row.os_username,
    osUid: row.os_uid,
    osGid: row.os_gid,
    mappingUpdatedAt: row.mapping_updated_at,
    tmuxSessionName: row.tmux_session_name,
    tmuxSessionCreated: row.tmux_session_created,
    brokerProtocol: row.broker_protocol,
    createdAt: row.created_at,
  };
}

/** The tmux creation time that the binding of an ENDED session row recorded;
 *  null when the row is not ended or has no binding. It only tells whether a
 *  tmux session of that name is still the one the row stood for. */
export function getEndedSessionCreationTime(
  db: Database,
  terminalId: string,
): number | null {
  const row = db
    .query(
      `SELECT b.tmux_session_created AS created
         FROM brokered_session_bindings b
         JOIN terminal_sessions s ON s.id = b.terminal_id
        WHERE b.terminal_id = ? AND s.status = 'ended'`,
    )
    .get(terminalId) as { created: number } | null;
  return row?.created ?? null;
}

/**
 * Record an isolation-mode denial in the persisted aggregation counter (§4.3,
 * Codex #11 / inv 14) and return the new cumulative count. Callers use the
 * count to decide whether to ALSO write a full audit row (e.g. first hit + every
 * Nth), so evidence is never lost yet per-request rows stay bounded under
 * probing. Keyed by (actor, source, surface, reason); `count`/`first_seen`/
 * `last_seen` survive restarts, unlike a once-per-process in-memory guard.
 */
export function recordIsolationDeny(
  db: Database,
  opts: {
    actorUserId?: string | null;
    actorSource: string;
    surface: string;
    reason: string;
    requestId?: string | null;
    now?: Date;
  },
): number {
  const timestamp = isoDate(opts.now || new Date());
  const actorUserId = opts.actorUserId || "";
  const row = db
    .query(
      `INSERT INTO os_isolation_deny_counters
         (actor_user_id, actor_source, surface, reason, count, first_seen, last_seen, last_request_id)
       VALUES (?, ?, ?, ?, 1, ?, ?, ?)
       ON CONFLICT(actor_user_id, actor_source, surface, reason) DO UPDATE SET
         count = os_isolation_deny_counters.count + 1,
         last_seen = excluded.last_seen,
         last_request_id = excluded.last_request_id
       RETURNING count`,
    )
    .get(
      actorUserId,
      opts.actorSource,
      opts.surface,
      opts.reason,
      timestamp,
      timestamp,
      opts.requestId || null,
    ) as { count: number } | null;
  return row?.count ?? 1;
}

/** Looks up a single scoped grant row by id (for DELETE /api/grants/:id). */
export function getScopedGrantById(
  db: Database,
  grantId: string,
): {
  id: string;
  userId: string;
  capability: string;
  resourceType: string;
  resourceId: string;
} | null {
  const row = db
    .query(
      `SELECT id, user_id, capability, resource_type, resource_id
       FROM scoped_grants WHERE id = ?`,
    )
    .get(grantId) as {
    id: string;
    user_id: string;
    capability: string;
    resource_type: string;
    resource_id: string;
  } | null;
  if (!row) return null;
  return {
    id: row.id,
    userId: row.user_id,
    capability: row.capability,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
  };
}

/**
 * Creates (or re-disables) a disabled 'member' users row for an orphan grant
 * principal — a scoped_grants.user_id holding wildcard rows with no `users`
 * row (pre-B3 legacy grant data, plan §4 `POST /api/grants/review`
 * `decision: 'disable'`). No identity triple exists for these principals
 * (they predate canonical identity), so this is a raw insert keyed on the
 * existing principal id — NOT `createInvitedUser`, which requires and dedupes
 * on a (provider, issuer, subject) triple that doesn't exist here. Marked
 * reviewed immediately: the owner explicitly disabled it via the review API.
 */
export function disableOrphanGrantPrincipal(
  db: Database,
  opts: { userId: string; now?: Date },
): FoundationUser {
  const timestamp = isoDate(opts.now || new Date());
  db.query(
    `INSERT INTO users
      (id, email, display_name, role, disabled, multiuser_reviewed_at, created_at, updated_at)
     VALUES (?, NULL, NULL, 'member', 1, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       disabled = 1,
       multiuser_reviewed_at = excluded.multiuser_reviewed_at,
       updated_at = excluded.updated_at`,
  ).run(opts.userId, timestamp, timestamp, timestamp);
  const user = getFoundationUserById(db, opts.userId);
  if (!user) {
    throw new Error(`failed to create orphan principal user: ${opts.userId}`);
  }
  return user;
}

/** Deletes a scoped grant by id. Returns whether a row was actually deleted. */
/**
 * B4 (Codex integrated #1): revoke a user's `root.use` grant on a specific root
 * (used to tear down an auto-provisioned home-root grant when its OS mapping is
 * deleted, so a later remap to a different unix account can't inherit it).
 * Returns true if a grant was removed.
 */
export function revokeRootUseGrant(
  db: Database,
  userId: string,
  rootId: string,
): boolean {
  const row = db
    .query(
      `SELECT id FROM scoped_grants
       WHERE user_id = ? AND capability = 'root.use'
         AND resource_type = 'root' AND resource_id = ?`,
    )
    .get(userId, rootId) as { id: string } | null;
  if (!row) return false;
  return revokeScopedCapability(db, row.id);
}

export function revokeScopedCapability(db: Database, grantId: string): boolean {
  const result = db
    .query("DELETE FROM scoped_grants WHERE id = ?")
    .run(grantId);
  return result.changes > 0;
}

export function listScopedGrants(
  db: Database,
  opts?: { userId?: string },
): Array<{
  id: string;
  userId: string;
  capability: string;
  resourceType: string;
  resourceId: string;
}> {
  const rows = (
    opts?.userId
      ? db
          .query(
            `SELECT id, user_id, capability, resource_type, resource_id
             FROM scoped_grants WHERE user_id = ? ORDER BY created_at ASC`,
          )
          .all(opts.userId)
      : db
          .query(
            `SELECT id, user_id, capability, resource_type, resource_id
             FROM scoped_grants ORDER BY created_at ASC`,
          )
          .all()
  ) as Array<{
    id: string;
    user_id: string;
    capability: string;
    resource_type: string;
    resource_id: string;
  }>;

  return rows.map((row) => ({
    id: row.id,
    userId: row.user_id,
    capability: row.capability,
    resourceType: row.resource_type,
    resourceId: row.resource_id,
  }));
}

/**
 * Every DISTINCT scoped_grants.user_id holding a wildcard row
 * (resource_type='*' OR resource_id='*'), joined against users. Grant rows
 * keyed on an id with no users row (orphan principals) are still returned
 * (hasUserRow: false) — the §1.6 gate inventories grants directly, not via
 * backfilled identity/user rows.
 */
export function listWildcardGrantPrincipals(db: Database): Array<{
  userId: string;
  hasUserRow: boolean;
  role: FoundationUserRole | null;
  grantIds: string[];
}> {
  const grantRows = db
    .query(
      `SELECT id, user_id FROM scoped_grants
       WHERE resource_type = '*' OR resource_id = '*'
       ORDER BY user_id ASC, id ASC`,
    )
    .all() as Array<{ id: string; user_id: string }>;

  const grantIdsByUser = new Map<string, string[]>();
  for (const row of grantRows) {
    const list = grantIdsByUser.get(row.user_id) ?? [];
    list.push(row.id);
    grantIdsByUser.set(row.user_id, list);
  }

  return [...grantIdsByUser.entries()].map(([userId, grantIds]) => {
    const user = getFoundationUserById(db, userId);
    return {
      userId,
      hasUserRow: Boolean(user),
      role: user ? user.role : null,
      grantIds,
    };
  });
}

/**
 * Resolve the canonical user + identity row for an actor (plan §2). Actor
 * identity is always (provider, issuer, subject) — never email — as the key.
 *
 * 1. Exact (provider, issuer, subject) lookup.
 * 2. Fallback to the grandfathered (provider, '', subject) row. If found and
 *    the actor's current issuer is non-empty, self-heal the row's issuer —
 *    unless that would collide with a row that already holds the exact
 *    target triple, in which case this throws IdentityConflictError rather
 *    than ever merging two identity rows.
 * 3. If no identity row exists at all, fall back to a grandfathered
 *    `users.id === actor.id` row (pre-B3 single-tenant installs) and lazily
 *    synthesize the identity row for it. A user row that holds an 'oidc'
 *    identity is never reached this way (company sign-in, design 6.1).
 * 4. Otherwise the actor is unknown: returns null.
 *
 * An 'oidc' actor (company sign-in, design 6.1) uses step 1 only, and only
 * when its issuer is the configured issuer character for character and its
 * subject is "oid:<lower-case GUID>": no issuer-less row, no users.id
 * fallback, no e-mail, and nothing is written.
 */
export function resolveUserForActor(
  db: Database,
  actor: DeckTermActor,
  env: Record<string, string | undefined> = process.env,
): {
  user: FoundationUser;
  identity: Omit<FoundationIdentity, "email"> & { email?: string | null };
} | null {
  const triple = actorIdentityTriple(actor, env);

  if (actor.source === "oidc") {
    if (!isAcceptedOidcTriple(triple, env)) return null;
    const row = db
      .query(
        `SELECT id, provider, issuer, provider_subject, user_id, email
         FROM auth_identities
         WHERE provider = 'oidc' AND issuer = ? AND provider_subject = ?`,
      )
      .get(triple.issuer, triple.subject) as IdentityRowRaw | null;
    if (!row) return null;
    const user = getFoundationUserById(db, row.user_id);
    if (!user) return null;
    return { user, identity: mapIdentityRow(row) };
  }

  const exact = db
    .query(
      `SELECT id, provider, issuer, provider_subject, user_id, email
       FROM auth_identities
       WHERE provider = ? AND issuer = ? AND provider_subject = ?`,
    )
    .get(
      triple.provider,
      triple.issuer,
      triple.subject,
    ) as IdentityRowRaw | null;
  if (exact) {
    // Defense-in-depth (Fix 1): createInvitedUser's pre-check refuses to
    // create a fresh triple that would shadow a grandfathered (provider, '',
    // subject) row, but this guards against dual rows arriving any other way
    // (legacy data, manual DB edits, a future insert path). An exact-triple
    // hit that is ALSO shadowed by a grandfathered row mapping to a
    // DIFFERENT user is an ambiguous dual identity — never silently pick
    // one, fail closed instead. (When triple.issuer === "" the exact lookup
    // above IS the grandfathered lookup, so this only applies once the actor
    // presents a non-empty issuer.)
    if (triple.issuer !== "") {
      const grandfatheredCollision = db
        .query(
          `SELECT user_id FROM auth_identities
           WHERE provider = ? AND issuer = '' AND provider_subject = ? AND user_id != ?`,
        )
        .get(triple.provider, triple.subject, exact.user_id) as {
        user_id: string;
      } | null;
      if (grandfatheredCollision) {
        throw new IdentityConflictError(
          `dual identity ambiguity for provider=${triple.provider} issuer=${triple.issuer} subject=${triple.subject}: exact triple resolves to user_id=${exact.user_id}, but a grandfathered (provider, '', subject) row also exists mapping to user_id=${grandfatheredCollision.user_id}`,
        );
      }
    }
    const user = getFoundationUserById(db, exact.user_id);
    if (!user) return null;
    return { user, identity: mapIdentityRow(exact) };
  }

  // Grandfathered rows predate the issuer column and carry issuer = ''.
  const grandfathered = db
    .query(
      `SELECT id, provider, issuer, provider_subject, user_id, email
       FROM auth_identities
       WHERE provider = ? AND issuer = '' AND provider_subject = ?`,
    )
    .get(triple.provider, triple.subject) as IdentityRowRaw | null;
  if (grandfathered) {
    if (triple.issuer === "") {
      const user = getFoundationUserById(db, grandfathered.user_id);
      if (!user) return null;
      return { user, identity: mapIdentityRow(grandfathered) };
    }

    const collision = db
      .query(
        `SELECT id FROM auth_identities
         WHERE provider = ? AND issuer = ? AND provider_subject = ? AND id != ?`,
      )
      .get(
        triple.provider,
        triple.issuer,
        triple.subject,
        grandfathered.id,
      ) as { id: string } | null;
    if (collision) {
      throw new IdentityConflictError(
        `identity self-heal collision for provider=${triple.provider} issuer=${triple.issuer} subject=${triple.subject}`,
      );
    }

    const timestamp = isoDate(new Date());
    try {
      db.query(
        "UPDATE auth_identities SET issuer = ?, updated_at = ? WHERE id = ?",
      ).run(triple.issuer, timestamp, grandfathered.id);
    } catch (err) {
      // Belt-and-suspenders: the pre-check above closes the common window,
      // but a genuinely concurrent writer (a second DeckTerm process sharing
      // this state dir — see openFoundationDb's busy_timeout note) can still
      // race between that SELECT and this UPDATE. The UNIQUE index is the
      // final backstop; convert its violation into the same fail-closed
      // error so callers never see a raw SQLite error here. Never merge.
      const message = err instanceof Error ? err.message : String(err);
      if (/UNIQUE constraint failed/i.test(message)) {
        throw new IdentityConflictError(
          `identity self-heal collision for provider=${triple.provider} issuer=${triple.issuer} subject=${triple.subject}`,
        );
      }
      throw err;
    }

    const user = getFoundationUserById(db, grandfathered.user_id);
    if (!user) return null;
    return {
      user,
      identity: {
        id: grandfathered.id,
        provider: grandfathered.provider,
        issuer: triple.issuer,
        subject: grandfathered.provider_subject,
        email: grandfathered.email,
      },
    };
  }

  // No identity row under this triple at all: fall back to the grandfathered
  // users.id === actor.id convention (pre-B3 single-tenant installs) and
  // lazily synthesize the identity row for future lookups. No collision
  // check is needed here — the exact-triple lookup above already established
  // no row holds this triple.
  const userRow = db
    .query(
      `SELECT id FROM users WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM auth_identities
           WHERE user_id = users.id AND provider = 'oidc')`,
    )
    .get(actor.id) as { id: string } | null;
  if (userRow) {
    const identityId = createId("ident");
    const timestamp = isoDate(new Date());
    db.query(
      `INSERT INTO auth_identities
        (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      identityId,
      triple.provider,
      triple.issuer,
      triple.subject,
      userRow.id,
      actor.email ?? null,
      timestamp,
      timestamp,
    );
    const user = getFoundationUserById(db, userRow.id);
    if (!user) return null;
    return {
      user,
      identity: {
        id: identityId,
        provider: triple.provider,
        issuer: triple.issuer,
        subject: triple.subject,
        email: actor.email ?? null,
      },
    };
  }

  return null;
}

/**
 * The person resolveUserForActor finds for this actor, found by reading alone:
 * it changes no identity row and makes none. For the look at every request
 * (is this person's account turned off?), which must leave no trace. It
 * follows the same steps and throws the same IdentityConflictError; a test
 * asks both for every kind of login (backend/foundation-disabled-gate.test.ts).
 *
 * Its reads share one transaction, so they all see the same state of the
 * database: another process may give the login's row its issuer meanwhile, and
 * the row must not be missed between two reads.
 */
export function findUserForActor(
  db: Database,
  actor: DeckTermActor,
  env: Record<string, string | undefined> = process.env,
): FoundationUser | null {
  return db.transaction(() => readUserForActor(db, actor, env))();
}

function readUserForActor(
  db: Database,
  actor: DeckTermActor,
  env: Record<string, string | undefined>,
): FoundationUser | null {
  const triple = actorIdentityTriple(actor, env);
  const holderOf = (issuer: string): string | null => {
    const row = db
      .query(
        `SELECT user_id FROM auth_identities
         WHERE provider = ? AND issuer = ? AND provider_subject = ?`,
      )
      .get(triple.provider, issuer, triple.subject) as { user_id: string } | null;
    return row?.user_id ?? null;
  };

  if (actor.source === "oidc") {
    const holder = isAcceptedOidcTriple(triple, env) ? holderOf(triple.issuer) : null;
    return holder === null ? null : getFoundationUserById(db, holder);
  }

  const exact = holderOf(triple.issuer);
  // The row of a release that did not record the issuer.
  const grandfathered = triple.issuer === "" ? exact : holderOf("");
  if (exact !== null && grandfathered !== null && exact !== grandfathered) {
    throw new IdentityConflictError(
      `dual identity ambiguity for provider=${triple.provider} issuer=${triple.issuer} subject=${triple.subject}`,
    );
  }
  const holder = exact ?? grandfathered;
  if (holder !== null) return getFoundationUserById(db, holder);

  const bare = db
    .query(
      `SELECT id FROM users WHERE id = ?
         AND NOT EXISTS (SELECT 1 FROM auth_identities
           WHERE user_id = users.id AND provider = 'oidc')`,
    )
    .get(actor.id) as { id: string } | null;
  return bare === null ? null : getFoundationUserById(db, bare.id);
}

/**
 * Whether the identities recorded for this user id resolve to exactly this
 * user, read from the database alone, for a decision made without a request
 * (an operator alert). False, failing closed, when:
 * - there is no such user row;
 * - one of its sign-in keys (provider, subject), under any issuer, is also
 *   held by another user: resolveUserForActor refuses the exact-triple /
 *   grandfathered pair with IdentityConflictError, and any other sharing is
 *   at best ambiguous;
 * - another user's identity has this user's id as its subject: a sign-in
 *   whose actor id is this user id resolves to that other user, never here
 *   (the users.id fallback applies only when no identity row exists);
 * - the database cannot be read.
 * The remaining IdentityConflictError cases are races between two writers,
 * not a stored state.
 */
export function userIdentitiesResolveToUser(
  db: Database,
  userId: string,
): boolean {
  try {
    if (!db.query("SELECT 1 FROM users WHERE id = ?").get(userId)) return false;
    const shared = db
      .query(
        `SELECT 1 FROM auth_identities mine
         JOIN auth_identities other
           ON other.provider = mine.provider
          AND other.provider_subject = mine.provider_subject
          AND other.user_id != mine.user_id
         WHERE mine.user_id = ?
         LIMIT 1`,
      )
      .get(userId);
    if (shared) return false;
    const shadowed = db
      .query(
        `SELECT 1 FROM auth_identities
         WHERE provider_subject = ? AND user_id != ?
         LIMIT 1`,
      )
      .get(userId, userId);
    return !shadowed;
  } catch {
    return false;
  }
}

/**
 * Company sign-in bootstrap input (design 5.3, 6.3): the person's issuer and
 * "oid:<object id>" subject, the row id of the one server-verified
 * pre-bootstrap session the request came through, and the current
 * configuration fingerprint. Slice O5 takes the first three from the session
 * its getCurrentActor looked up (actor.issuer, actor.subject,
 * actor.sessionId) and the fingerprint from the server's validated OIDC
 * configuration (oidcSignInConfig.fingerprint).
 */
export type OidcBootstrapIdentity = {
  issuer: string;
  subject: string;
  sessionId: string;
  fingerprint: string;
};

const CONFIG_FINGERPRINT = /^[0-9a-f]{64}$/;

/** That one session row is still a live pre-bootstrap session of this
 * person at `now` (slice O3: same id, no user yet, not revoked, the same
 * identity, the current configuration fingerprint, before its absolute and
 * idle expiry). Another live session of the same person does not count. */
function isLiveBootstrapSession(
  db: Database,
  identity: OidcBootstrapIdentity,
  now: Date,
): boolean {
  if (
    typeof identity.sessionId !== "string" ||
    identity.sessionId === "" ||
    typeof identity.fingerprint !== "string" ||
    !CONFIG_FINGERPRINT.test(identity.fingerprint)
  ) {
    return false;
  }
  const nowMs = now.getTime();
  return Boolean(
    db
      .query(
        `SELECT 1 FROM auth_sessions
         WHERE id = ? AND user_id IS NULL AND revoked_at IS NULL
           AND provider = 'oidc' AND issuer = ? AND subject = ?
           AND config_fingerprint = ?
           AND expires_at > ? AND idle_expires_at > ?`,
      )
      .get(
        identity.sessionId,
        identity.issuer,
        identity.subject,
        identity.fingerprint,
        nowMs,
        nowMs,
      ),
  );
}

/** Company sign-in bootstrap refusals checked before the token is read
 * (design 6.3): never by e-mail, only a signed-in person with the configured
 * issuer and an oid: subject, coming through one live pre-bootstrap session
 * of the current configuration (a missing session id or fingerprint is a
 * refusal). */
function refuseOidcBootstrap(
  state: FoundationState,
  identity: OidcBootstrapIdentity | null | undefined,
  env: FoundationEnv,
  now: Date,
): { ok: false; status: 400 | 403; error: string } | null {
  if (
    state.bootstrap.mode === "env_admin" ||
    (env.DECKTERM_BOOTSTRAP_ADMIN_EMAIL ?? "").trim() !== ""
  ) {
    return {
      ok: false,
      status: 403,
      error: "Bootstrap by e-mail address is refused with company sign-in",
    };
  }
  if (!identity) {
    return {
      ok: false,
      status: 403,
      error: "Sign in with the company account before bootstrapping",
    };
  }
  if (!isAcceptedOidcTriple(identity, env)) {
    return { ok: false, status: 400, error: "Invalid company sign-in identity" };
  }
  if (!isLiveBootstrapSession(state.db, identity, now)) {
    return {
      ok: false,
      status: 403,
      error: "No sign-in in progress for this person",
    };
  }
  return null;
}

/**
 * The company sign-in owner (design 5.3, 6.3), after the token was checked
 * and used up. One immediate transaction reads the clock again (the token
 * work took time), re-checks that there is still no owner and that the very
 * session the request came through is still a live pre-bootstrap session of
 * the current configuration at that moment, writes the
 * owner with a new opaque user_<hex> id and the full ('oidc', issuer,
 * 'oid:<object id>') identity, and revokes every pre-bootstrap session: the
 * person's own with reason "rotated" (slice O5 gives them a fresh session as
 * the owner) and everybody else's with reason "bootstrap_complete", so nobody
 * who was signing in at that moment stays half-signed-in.
 */
function finishOidcBootstrap({
  state,
  identity,
  email,
  bootstrapMode,
  clock,
}: {
  state: FoundationState;
  identity: OidcBootstrapIdentity;
  email: string;
  bootstrapMode: FoundationBootstrapStatus["mode"];
  clock: () => Date;
}):
  | { ok: true; user: { id: string; email: string } }
  | { ok: false; status: 403 | 409; error: string; reason?: "token_used_up" } {
  const db = state.db;
  const displayEmail = email || null;
  const rotated: AuthSessionRevokeReason = "rotated";
  const endedByBootstrap: AuthSessionRevokeReason = "bootstrap_complete";
  const run = db.transaction(():
    | { ok: true; user: { id: string; email: string } }
    | { ok: false; status: 403 | 409; error: string; reason?: "token_used_up" } => {
    // The time at this moment, inside the write lock, not at the request's
    // start: the session may have ended while the token was read.
    const now = clock();
    const timestamp = isoDate(now);
    const nowMs = now.getTime();
    if (foundationHasOwner(db)) {
      return { ok: false, status: 409, error: "Bootstrap already complete" };
    }
    if (!isLiveBootstrapSession(db, identity, now)) {
      // The token was checked and deleted before this transaction, so it is
      // used up although no owner is made (slice O9): the reason lets the
      // sign-in page say so instead of "the token is not right".
      return {
        ok: false,
        status: 403,
        error: "No sign-in in progress for this person",
        reason: "token_used_up",
      };
    }
    const taken = db
      .query(
        `SELECT 1 FROM auth_identities
         WHERE provider = 'oidc' AND issuer = ? AND provider_subject = ?`,
      )
      .get(identity.issuer, identity.subject);
    if (taken) {
      return { ok: false, status: 409, error: "Identity already exists" };
    }
    const userId = generateUserId();
    db.query(
      `INSERT INTO users (id, email, display_name, role, created_at, updated_at)
       VALUES (?, ?, ?, 'owner', ?, ?)`,
    ).run(userId, displayEmail, displayEmail, timestamp, timestamp);
    db.query(
      `INSERT INTO auth_identities
        (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
       VALUES (?, 'oidc', ?, ?, ?, ?, ?, ?)`,
    ).run(
      createId("ident"),
      identity.issuer,
      identity.subject,
      userId,
      displayEmail,
      timestamp,
      timestamp,
    );
    const ownSessions = db
      .query(
        `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
         WHERE user_id IS NULL AND revoked_at IS NULL
           AND provider = 'oidc' AND issuer = ? AND subject = ?`,
      )
      .run(nowMs, rotated, identity.issuer, identity.subject).changes;
    const otherSessions = db
      .query(
        `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = ?
         WHERE user_id IS NULL AND revoked_at IS NULL`,
      )
      .run(nowMs, endedByBootstrap).changes;
    writeAuditEvent(db, {
      actorUserId: userId,
      action: "bootstrap.admin.create",
      resourceType: "server",
      resourceId: "*",
      decision: "allow",
      reason: bootstrapMode,
      data: {
        email: displayEmail,
        provider: "oidc",
        issuer: identity.issuer,
        subject: identity.subject,
        ownSessionsRotated: ownSessions,
        otherSessionsRevoked: otherSessions,
      },
      now,
    });
    return { ok: true, user: { id: userId, email } };
  });
  const result = run.immediate();
  if (result.ok) {
    state.bootstrap = {
      bootstrapped: true,
      mode: "complete",
      tokenPath: null,
      expectedEmail: null,
    };
  }
  return result;
}

export async function bootstrapFirstAdmin({
  state,
  stateDir,
  actorUserId,
  actorEmail,
  token,
  authIdentity,
  oidcIdentity,
  env = process.env,
  now = new Date(),
  clock = () => new Date(),
}: {
  state: FoundationState;
  stateDir: string;
  actorUserId: string;
  actorEmail: string;
  token?: string | null;
  authIdentity?: {
    provider: string;
    providerSubject: string;
  } | null;
  /** Company sign-in (design 6.3): the signed-in person's identity, the
   * row id of their pre-bootstrap session and the current configuration
   * fingerprint (see OidcBootstrapIdentity). */
  oidcIdentity?: OidcBootstrapIdentity | null;
  env?: FoundationEnv;
  /** The time at entry: the first checks and the token expiry use it. */
  now?: Date;
  /** Read again inside the company sign-in write transaction (tests pass a
   * clock that moves). */
  clock?: () => Date;
}): Promise<
  | { ok: true; user: { id: string; email: string } }
  | { ok: false; status: 400 | 403 | 409 | 410; error: string; reason?: "token_used_up" }
> {
  const bootstrapMode = state.bootstrap.mode;
  // Company sign-in (design 5.3, 6.3; slice O4): when it is requested, the
  // only way to the owner role is the setup token plus a signed-in person
  // who has a pre-bootstrap session. Checked before the token is read, so a
  // refused attempt never uses the token up.
  const oidcPath = Boolean(oidcIdentity) || oidcSignInRequested(env);
  // The server has its owner: the same refusal in every sign-in mode, before
  // any token is read.
  if (state.bootstrap.bootstrapped) {
    return { ok: false, status: 409, error: "Bootstrap already complete" };
  }
  if (oidcPath) {
    const refusal = refuseOidcBootstrap(state, oidcIdentity, env, now);
    if (refusal) return refusal;
  }

  if (state.bootstrap.mode === "env_admin") {
    const expectedEmail = state.bootstrap.expectedEmail;
    if (!expectedEmail || actorEmail !== expectedEmail) {
      return {
        ok: false,
        status: 403,
        error: "Bootstrap admin identity mismatch",
      };
    }
  } else {
    const tokenPath =
      state.bootstrap.tokenPath || join(stateDir, BOOTSTRAP_TOKEN_FILE);
    // Read the file the server or scripts/setup-token.ts wrote last (it may
    // have been replaced since start-up), never through a link: lstat first
    // (so a FIFO or folder is not opened), then O_NOFOLLOW and the checks on
    // the opened file itself.
    const entry = await lstat(tokenPath).catch(() => null);
    if (!entry) {
      return { ok: false, status: 410, error: "Bootstrap token not found" };
    }
    if (!entry.isFile()) {
      return {
        ok: false,
        status: 403,
        error: "Bootstrap token path is not a regular file",
      };
    }
    const handle = await open(
      tokenPath,
      fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW | fsConstants.O_NONBLOCK,
    ).catch(() => null);
    if (!handle) {
      return { ok: false, status: 410, error: "Bootstrap token not found" };
    }
    let expectedToken: string;
    let readFile: { dev: number; ino: number };
    try {
      const tokenStat = await handle.stat();
      readFile = { dev: tokenStat.dev, ino: tokenStat.ino };
      if (!tokenStat.isFile()) {
        return {
          ok: false,
          status: 403,
          error: "Bootstrap token path is not a regular file",
        };
      }
      if ((tokenStat.mode & 0o077) !== 0) {
        return {
          ok: false,
          status: 403,
          error: "Bootstrap token file is readable by group or others",
        };
      }
      const expiresMs = bootstrapTokenExpiryMs(tokenStat.mtimeMs, env);
      if (expiresMs !== null && now.getTime() > expiresMs) {
        return { ok: false, status: 410, error: "Bootstrap token expired" };
      }
      expectedToken = (await handle.readFile("utf8")).trim();
    } finally {
      await handle.close();
    }
    if (!bootstrapTokenMatches(token, expectedToken)) {
      return { ok: false, status: 403, error: "Invalid bootstrap token" };
    }
    // The file may have been replaced while this request read it (a renewal
    // by scripts/setup-token.ts). The value just checked is then the previous
    // token, which no longer works, and the new file must not be used up.
    const current = await lstat(tokenPath).catch(() => null);
    if (!current || current.dev !== readFile.dev || current.ino !== readFile.ino) {
      return { ok: false, status: 410, error: "Bootstrap token expired" };
    }
    await unlink(tokenPath).catch(() => {});
  }

  if (oidcPath && oidcIdentity) {
    return finishOidcBootstrap({
      state,
      identity: oidcIdentity,
      email: actorEmail,
      bootstrapMode,
      clock,
    });
  }

  const timestamp = isoDate(now);
  state.db
    .query(
      `INSERT INTO users (id, email, display_name, role, created_at, updated_at)
       VALUES (?, ?, ?, 'owner', ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         email = excluded.email,
         display_name = excluded.display_name,
         role = 'owner',
         updated_at = excluded.updated_at`,
    )
    .run(actorUserId, actorEmail, actorEmail, timestamp, timestamp);

  if (authIdentity?.provider && authIdentity.providerSubject) {
    // authIdentity carries no issuer (pre-B3 call shape from server.ts,
    // untouched by S1) — stored under the grandfathered issuer '' convention
    // matching migration 5's copy-forward of pre-existing rows; the unique
    // index is now (provider, issuer, provider_subject), so both the lookup
    // and the ON CONFLICT target must include issuer.
    const existingIdentity = state.db
      .query(
        `SELECT id FROM auth_identities
         WHERE provider = ? AND issuer = '' AND provider_subject = ?`,
      )
      .get(authIdentity.provider, authIdentity.providerSubject) as {
      id: string;
    } | null;
    state.db
      .query(
        `INSERT INTO auth_identities
          (id, provider, issuer, provider_subject, user_id, email, created_at, updated_at)
         VALUES (?, ?, '', ?, ?, ?, ?, ?)
         ON CONFLICT(provider, issuer, provider_subject) DO UPDATE SET
           user_id = excluded.user_id,
           email = excluded.email,
           updated_at = excluded.updated_at`,
      )
      .run(
        existingIdentity?.id || createId("ident"),
        authIdentity.provider,
        authIdentity.providerSubject,
        actorUserId,
        actorEmail,
        timestamp,
        timestamp,
      );
  }

  // No boot-time/bootstrap-time grant materialization (plan §3.3): the owner
  // role granted above is covered by the check-time role bundle
  // (roleImpliesCapability in foundation-authorization.ts), so a bootstrapped
  // owner can act immediately without any scoped_grants rows.
  state.bootstrap = {
    bootstrapped: true,
    mode: "complete",
    tokenPath: null,
    expectedEmail: null,
  };

  writeAuditEvent(state.db, {
    actorUserId,
    action: "bootstrap.admin.create",
    resourceType: "server",
    resourceId: "*",
    decision: "allow",
    reason: bootstrapMode,
    data: { email: actorEmail },
    now,
  });

  return { ok: true, user: { id: actorUserId, email: actorEmail } };
}
