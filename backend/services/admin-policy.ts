// An administrator sees and ends, but never reads or types
// (docs/plans/2026-12-12-admin-see-and-end-design.md). Pure helpers: the
// start-up count and doctor check of slice 1, the frame of slice 4 and the
// session-list row of slice 5. Every function here takes a plain database
// handle (or plain values) and needs no running server, so the counts can be
// run against a copy of a real database.

import type { Database } from "bun:sqlite";
import type { DoctorCheck } from "../onboarding-doctor";
import type { AgentName } from "../telemetry";
import type { RecordedTerminalSession } from "./foundation-state";

/** A live terminal as the server holds it: only its id and owner are read. */
export type LiveTerminalRef = { id: string; ownerId: string };

export type ForeignSessionCount = {
  /** Distinct sessions that belong to an existing person other than at least
   *  one enabled owner or admin. */
  total: number;
  /** Per enabled owner or admin: sessions of other existing people. */
  perAdmin: Record<string, number>;
};

export type AdminPolicyCounts = {
  /** Distinct sessions of other people (the audit row's total). */
  foreignSessions: number;
  /** Per enabled owner or admin (user id): sessions of other people. */
  perAdmin: Record<string, number>;
  ignoredGrants: number;
};

const CONTENT_GRANT_CAPABILITIES = [
  "terminal.attach",
  "terminal.write",
  "terminal.manage",
] as const;

/**
 * How many live or recorded-active sessions belong to an existing person
 * (a `users` row) other than each enabled owner or admin: the sessions the
 * rule takes out of reach of the role bundle. Ended rows never count. The
 * recorded owner of a session wins over the live terminal's owner, because
 * the access check reads the recorded row. `liveTerminals` defaults to none
 * (a database copy with no server).
 */
export function countForeignPersonSessions(
  db: Database,
  liveTerminals: LiveTerminalRef[] = [],
): ForeignSessionCount {
  const users = db
    .query("SELECT id, role, disabled FROM users")
    .all() as Array<{ id: string; role: string; disabled: number }>;
  const personIds = new Set(users.map((user) => user.id));
  const adminIds = users
    .filter(
      (user) =>
        !user.disabled && (user.role === "owner" || user.role === "admin"),
    )
    .map((user) => user.id);

  const ownerBySession = new Map<string, string | null>();
  const activeRows = db
    .query(
      "SELECT id, actor_user_id FROM terminal_sessions WHERE status = 'active'",
    )
    .all() as Array<{ id: string; actor_user_id: string | null }>;
  for (const row of activeRows) ownerBySession.set(row.id, row.actor_user_id);
  const recordedOwner = db.query(
    "SELECT actor_user_id FROM terminal_sessions WHERE id = ?",
  );
  for (const live of liveTerminals) {
    if (ownerBySession.has(live.id)) continue;
    const row = recordedOwner.get(live.id) as {
      actor_user_id: string | null;
    } | null;
    ownerBySession.set(live.id, row ? row.actor_user_id : live.ownerId);
  }

  const perAdmin: Record<string, number> = {};
  for (const adminId of adminIds) perAdmin[adminId] = 0;
  let total = 0;
  for (const ownerId of ownerBySession.values()) {
    if (!ownerId || !personIds.has(ownerId)) continue;
    let foreignToSomeone = false;
    for (const adminId of adminIds) {
      if (adminId === ownerId) continue;
      perAdmin[adminId] += 1;
      foreignToSomeone = true;
    }
    if (foreignToSomeone) total += 1;
  }
  return { total, perAdmin };
}

/**
 * How many attach, write and manage grants sit on a recorded terminal whose
 * owner is an existing person other than the grantee: the grants that stop
 * counting under the rule (they are not deleted). Grants on terminals of no
 * person, on the grantee's own terminal or on unrecorded ids are not counted.
 */
export function countIgnoredTerminalGrants(db: Database): number {
  const row = db
    .query(
      `SELECT COUNT(*) AS c
       FROM scoped_grants g
       JOIN terminal_sessions s ON s.id = g.resource_id
       JOIN users u ON u.id = s.actor_user_id
       WHERE g.resource_type = 'terminal'
         AND g.capability IN (?, ?, ?)
         AND s.actor_user_id != g.user_id`,
    )
    .get(...CONTENT_GRANT_CAPABILITIES) as { c: number } | null;
  return row?.c ?? 0;
}

/** The counts of the start-up line, audit row and doctor check. */
export function countAdminPolicy(
  db: Database,
  liveTerminals: LiveTerminalRef[] = [],
): AdminPolicyCounts {
  const sessions = countForeignPersonSessions(db, liveTerminals);
  return {
    foreignSessions: sessions.total,
    perAdmin: sessions.perAdmin,
    ignoredGrants: countIgnoredTerminalGrants(db),
  };
}

/**
 * The counts in words, per administrator: a total alone misleads when a
 * leftover admin row sits beside the owner (the owner's own sessions are
 * "other people's" for that row). Pairs are in user id order and name each
 * administrator by user id, or by display name and user id when `names`
 * has one; never by e-mail address.
 */
export function formatAdminPolicyCounts(
  counts: Pick<AdminPolicyCounts, "perAdmin" | "ignoredGrants">,
  names: Record<string, string | null | undefined> = {},
): string {
  const ids = Object.keys(counts.perAdmin ?? {}).sort();
  const pairs = ids.length
    ? ids
        .map((id) => {
          const name = names[id];
          const label = name ? `${name} (${id})` : id;
          return `${label}=${counts.perAdmin[id]}`;
        })
        .join(", ")
    : "none";
  return `sessions of other people, per administrator: ${pairs}; terminal grants on other people's terminals: ${counts.ignoredGrants}`;
}

/** The start-up journal line. */
export function adminPolicyBootLine(counts: AdminPolicyCounts): string {
  return `[admin-policy] ${formatAdminPolicyCounts(counts)}`;
}

/**
 * Doctor check `admin-see-and-end` (design section 6): ok when both counts
 * are 0, or when isolation is on with more than one person (the rule is the
 * intended state there); a warning naming the counts otherwise. The message
 * lists the numbers per administrator with display names; `raw` keeps the
 * user ids only, like the start-up line.
 */
export function evaluateAdminPolicyCheck(input: {
  foreignSessions: number;
  perAdmin: Record<string, number>;
  ignoredGrants: number;
  isolation: boolean;
  personCount: number;
  names?: Record<string, string | null | undefined>;
}): DoctorCheck {
  const counts = formatAdminPolicyCounts(input, input.names);
  const raw = formatAdminPolicyCounts(input);
  const zero = input.foreignSessions === 0 && input.ignoredGrants === 0;
  const intended = input.isolation && input.personCount > 1;
  if (zero || intended) {
    return {
      id: "admin-see-and-end",
      status: "ok",
      message: `Administrators see and end other people's sessions but do not open them (${counts}).`,
      raw,
      source: "config",
    };
  }
  return {
    id: "admin-see-and-end",
    status: "warning",
    message: `Administrators can no longer open or type into other people's sessions; find out whose these are (${counts}).`,
    raw,
    source: "config",
  };
}

export type TerminalEndedBy = "administrator" | "another-person";

/** The socket frame a person's sockets get when someone else ends their
 *  session: it says whether that was an administrator (role owner or admin)
 *  or another person, and nothing else. */
export function terminalEndedFrame(by: TerminalEndedBy): string {
  return JSON.stringify({
    type: "terminal_ended",
    by: by === "administrator" ? "administrator" : "another-person",
  });
}

// ---------------------------------------------------------------------------
// Slice 5: one row of the administrator's session list (design section 4).
// Built field by field from an explicit allow-list; nothing from the terminal
// is copied wholesale, so attention text, titles, progress, recent tools,
// ports, exit codes, paths and scrollback can never reach the list.
// ---------------------------------------------------------------------------

export type AdminSessionStatus = "working" | "needs-you" | "idle";

/** The only fields the serializer reads from a live terminal. */
export type AdminSessionSource = {
  id: string;
  cwd: string;
  createdAt: number;
  lastActivityAt: number;
  lastOutputAt?: number;
  running: boolean;
  agentName: string | null;
  agentState: string | null;
  agentStatusRecord?: { agentName: string | null; status: string | null } | null;
};

export type AdminSessionPerson = {
  displayName: string | null;
  email: string | null;
};

export type AdminSessionRow = {
  id: string;
  userId: string;
  displayName: string | null;
  email: string | null;
  startedAt: number;
  lastActivityAt: number;
  agentName: string | null;
  status: AdminSessionStatus | null;
  running: boolean;
  folder: string | null;
  attached: boolean;
  /** Whether a terminal in the server belongs to the session. Without one it
   *  still runs and can be ended; its state is not known. */
  connected: boolean;
};

const MINUTE_MS = 60_000;
// The agent names the server can ever set on a terminal: telemetry.ts
// `AgentName` ("codex" | "claude"), produced by `normalizeAgentName` (shell
// integration agent markers) and `RECOVERED_AGENT_CMD_PATTERNS` (process
// table). The `satisfies` keeps this list inside that type.
const ADMIN_LIST_AGENT_NAMES: ReadonlyArray<string> = [
  "claude",
  "codex",
] as const satisfies ReadonlyArray<AgentName>;
// A root's name is shown only as a plain label (never a path).
const ROOT_LABEL_MAX_CHARS = 64;

function plainRootLabel(name: unknown): string | null {
  if (typeof name !== "string" || !name) return null;
  if (name.length > ROOT_LABEL_MAX_CHARS) return null;
  if (name.includes("/") || name.includes("\\")) return null;
  return name;
}

function adminSessionStatus(
  source: AdminSessionSource,
): AdminSessionStatus | null {
  const record = source.agentStatusRecord;
  if (record?.agentName && record.status) {
    if (record.status === "working") return "working";
    if (record.status === "blocked") return "needs-you";
    if (record.status === "idle") return "idle";
    return null;
  }
  if (!source.agentName) return null;
  if (source.agentState === "thinking" || source.agentState === "responding") {
    return "working";
  }
  return null;
}

function adminSessionFolder(
  cwd: string,
  roots: ReadonlyArray<{ name: string; path: string }>,
): string | null {
  if (!cwd) return null;
  let best: { name: string; path: string } | null = null;
  for (const root of roots) {
    const base = root.path.replace(/\/+$/, "") || "/";
    const inside =
      cwd === base || cwd.startsWith(base === "/" ? "/" : `${base}/`);
    if (inside && (!best || base.length > best.path.length)) {
      best = { name: root.name, path: base };
    }
  }
  return best ? plainRootLabel(best.name) : null;
}

function finiteOrZero(value: unknown): number {
  return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

export function serializeSessionForAdmin(
  term: AdminSessionSource,
  context: {
    ownerId: string;
    person: AdminSessionPerson | null;
    roots: ReadonlyArray<{ name: string; path: string }>;
    attached: boolean;
  },
): AdminSessionRow {
  const lastActivity = Math.max(
    finiteOrZero(term.lastActivityAt),
    finiteOrZero(term.lastOutputAt),
  );
  const agentName =
    typeof term.agentName === "string" &&
    ADMIN_LIST_AGENT_NAMES.includes(term.agentName)
      ? term.agentName
      : null;
  return {
    id: String(term.id),
    userId: String(context.ownerId),
    displayName:
      typeof context.person?.displayName === "string"
        ? context.person.displayName
        : null,
    email:
      typeof context.person?.email === "string" ? context.person.email : null,
    startedAt: finiteOrZero(term.createdAt),
    lastActivityAt: Math.floor(lastActivity / MINUTE_MS) * MINUTE_MS,
    agentName,
    status: adminSessionStatus(term),
    running: term.running === true,
    folder: adminSessionFolder(
      typeof term.cwd === "string" ? term.cwd : "",
      context.roots,
    ),
    attached: context.attached === true,
    connected: true,
  };
}

/** The same row for a session recorded as running that no terminal in the
 *  server belongs to: through the same allow-list, with what its record holds.
 *  Nothing is asked about it, so it has no state. */
export function serializeRecordedSessionForAdmin(
  session: RecordedTerminalSession,
  context: {
    person: AdminSessionPerson | null;
    roots: ReadonlyArray<{ name: string; path: string }>;
  },
): AdminSessionRow {
  const row = serializeSessionForAdmin(
    {
      id: session.id,
      cwd: session.cwd,
      createdAt: Date.parse(session.createdAt),
      lastActivityAt: Date.parse(session.updatedAt),
      running: false,
      agentName: session.agentName,
      agentState: null,
    },
    { ...context, ownerId: session.actorUserId ?? "", attached: false },
  );
  return { ...row, connected: false };
}
