// The audit trail, read and exported (security item S5 of the 11 December
// audit; design: docs/plans/2026-12-12-audit-trail-design.md).
//
// DeckTerm writes one row into the `audit_events` table for each
// security-relevant decision: who (actor_user_id), what (action), on what
// (resource_type, resource_id), allowed or refused (decision), why (reason),
// and a small JSON object of details (data_json). This module only READS
// those rows: a filter parsed from a request, one page of rows newest first,
// and an export streamed as CSV (for a spreadsheet) or JSON Lines (one row
// per line, for tools). It writes nothing; the routes in server.ts gate the
// reader to the owner and administrators and write the one row an export
// leaves.
//
// No schema change: the release driver refuses a change to an existing table
// (an index included), so the reader works on the table as it is. Rows are
// ordered by (created_at, id), both newest first; the cursor of the next page
// is the last row's pair, so a row written while someone pages never moves
// the pages they have not read yet.
import type { Database } from "bun:sqlite";

/** Rows per page when the request names none, and the most it may ask for. */
export const AUDIT_PAGE_DEFAULT = 50;
export const AUDIT_PAGE_MAX = 200;
/** The most rows one export answers; a request may ask for fewer. */
export const AUDIT_EXPORT_MAX_ROWS = 50_000;
/** Rows read from the database per step of a streamed export. */
const EXPORT_BATCH = 500;

export type AuditDecision = "allow" | "deny";

export interface AuditFilter {
  /** ISO time, inclusive. */
  from?: string;
  /** ISO time, exclusive. */
  to?: string;
  /** Exact actor_user_id. */
  person?: string;
  /** Exact action, or every action that starts with it when it ends in ".". */
  action?: string;
  decision?: AuditDecision;
  resourceType?: string;
  resourceId?: string;
}

export interface AuditRow {
  id: string;
  at: string;
  actorId: string | null;
  /** The person's display name when the users table has one. */
  actorName: string | null;
  action: string;
  resourceType: string;
  resourceId: string | null;
  decision: string;
  reason: string | null;
  data: Record<string, unknown>;
}

// What a filter value may hold. Ids and action names in the table use only
// these characters; anything else cannot match a row and is refused as a
// malformed request instead of being searched for.
const ID_PATTERN = /^[A-Za-z0-9_.:@+*\-]{1,160}$/;
const ACTION_PATTERN = /^[a-z0-9_.-]{1,80}$/;
const RESOURCE_TYPE_PATTERN = /^[a-z0-9_.-]{1,64}$/;

export type AuditQueryInput = Record<string, string | undefined>;

export type ParsedAuditQuery =
  | { ok: true; filter: AuditFilter; limit: number; cursor: AuditCursor | null }
  | { ok: false; field: string };

export interface AuditCursor {
  at: string;
  id: string;
}

function isoOrNull(value: string): string | null {
  // Only a full date and time is accepted, so "2026" or a bare number is
  // not read as some unexpected moment.
  if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return new Date(ms).toISOString();
}

export function encodeAuditCursor(cursor: AuditCursor): string {
  return Buffer.from(JSON.stringify([cursor.at, cursor.id]), "utf8").toString(
    "base64url",
  );
}

export function decodeAuditCursor(value: string): AuditCursor | null {
  if (!value || value.length > 400) return null;
  try {
    const parsed = JSON.parse(Buffer.from(value, "base64url").toString("utf8"));
    if (
      Array.isArray(parsed) &&
      parsed.length === 2 &&
      typeof parsed[0] === "string" &&
      typeof parsed[1] === "string" &&
      isoOrNull(parsed[0]) === parsed[0] &&
      ID_PATTERN.test(parsed[1])
    ) {
      return { at: parsed[0], id: parsed[1] };
    }
  } catch {
    // fall through
  }
  return null;
}

/**
 * Reads the filter, the page size and the cursor from a request's query.
 * An empty value means "not set". A value that is set and malformed is
 * refused with the name of its field.
 */
export function parseAuditQuery(
  query: AuditQueryInput,
  bounds: { defaultLimit: number; maxLimit: number } = {
    defaultLimit: AUDIT_PAGE_DEFAULT,
    maxLimit: AUDIT_PAGE_MAX,
  },
): ParsedAuditQuery {
  const get = (name: string) => {
    const value = query[name];
    return typeof value === "string" && value.trim() ? value.trim() : null;
  };
  const filter: AuditFilter = {};

  const from = get("from");
  if (from !== null) {
    const iso = isoOrNull(from);
    if (!iso) return { ok: false, field: "from" };
    filter.from = iso;
  }
  const to = get("to");
  if (to !== null) {
    const iso = isoOrNull(to);
    if (!iso) return { ok: false, field: "to" };
    filter.to = iso;
  }
  if (filter.from && filter.to && filter.from >= filter.to) {
    return { ok: false, field: "to" };
  }
  const person = get("person");
  if (person !== null) {
    if (!ID_PATTERN.test(person)) return { ok: false, field: "person" };
    filter.person = person;
  }
  const action = get("action");
  if (action !== null) {
    if (!ACTION_PATTERN.test(action)) return { ok: false, field: "action" };
    filter.action = action;
  }
  const decision = get("decision");
  if (decision !== null) {
    if (decision !== "allow" && decision !== "deny") {
      return { ok: false, field: "decision" };
    }
    filter.decision = decision;
  }
  const resourceType = get("resourceType");
  if (resourceType !== null) {
    if (!RESOURCE_TYPE_PATTERN.test(resourceType)) {
      return { ok: false, field: "resourceType" };
    }
    filter.resourceType = resourceType;
  }
  const resourceId = get("resourceId");
  if (resourceId !== null) {
    if (!ID_PATTERN.test(resourceId)) return { ok: false, field: "resourceId" };
    filter.resourceId = resourceId;
  }

  let limit = bounds.defaultLimit;
  const rawLimit = get("limit");
  if (rawLimit !== null) {
    if (!/^\d{1,9}$/.test(rawLimit) || Number(rawLimit) < 1) {
      return { ok: false, field: "limit" };
    }
    limit = Math.min(Number(rawLimit), bounds.maxLimit);
  }

  let cursor: AuditCursor | null = null;
  const rawCursor = get("cursor");
  if (rawCursor !== null) {
    cursor = decodeAuditCursor(rawCursor);
    if (!cursor) return { ok: false, field: "cursor" };
  }
  return { ok: true, filter, limit, cursor };
}

/** The filter as the export's own audit row records it: only what was set. */
export function describeAuditFilter(filter: AuditFilter): Record<string, string> {
  const out: Record<string, string> = {};
  for (const key of [
    "from",
    "to",
    "person",
    "action",
    "decision",
    "resourceType",
    "resourceId",
  ] as const) {
    const value = filter[key];
    if (value) out[key] = value;
  }
  return out;
}

function whereClause(
  filter: AuditFilter,
  extra: { cursor?: AuditCursor | null; maxRowid?: number | null } = {},
): { sql: string; params: Array<string | number> } {
  const parts: string[] = [];
  const params: Array<string | number> = [];
  if (filter.from) {
    parts.push("a.created_at >= ?");
    params.push(filter.from);
  }
  if (filter.to) {
    parts.push("a.created_at < ?");
    params.push(filter.to);
  }
  if (filter.person) {
    parts.push("a.actor_user_id = ?");
    params.push(filter.person);
  }
  if (filter.action) {
    if (filter.action.endsWith(".")) {
      parts.push("substr(a.action, 1, ?) = ?");
      params.push(filter.action.length, filter.action);
    } else {
      parts.push("a.action = ?");
      params.push(filter.action);
    }
  }
  if (filter.decision) {
    parts.push("a.decision = ?");
    params.push(filter.decision);
  }
  if (filter.resourceType) {
    parts.push("a.resource_type = ?");
    params.push(filter.resourceType);
  }
  if (filter.resourceId) {
    parts.push("a.resource_id = ?");
    params.push(filter.resourceId);
  }
  if (extra.cursor) {
    parts.push("(a.created_at < ? OR (a.created_at = ? AND a.id < ?))");
    params.push(extra.cursor.at, extra.cursor.at, extra.cursor.id);
  }
  if (extra.maxRowid != null) {
    parts.push("a.rowid <= ?");
    params.push(extra.maxRowid);
  }
  return {
    sql: parts.length ? `WHERE ${parts.join(" AND ")}` : "",
    params,
  };
}

interface RawAuditRow {
  id: string;
  actor_user_id: string | null;
  action: string;
  resource_type: string;
  resource_id: string | null;
  decision: string;
  reason: string | null;
  data_json: string | null;
  created_at: string;
  display_name: string | null;
}

function toAuditRow(raw: RawAuditRow): AuditRow {
  let data: Record<string, unknown> = {};
  if (raw.data_json) {
    try {
      const parsed = JSON.parse(raw.data_json);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        data = parsed as Record<string, unknown>;
      }
    } catch {
      data = {};
    }
  }
  const name =
    typeof raw.display_name === "string" && raw.display_name.trim()
      ? raw.display_name.trim()
      : null;
  return {
    id: raw.id,
    at: raw.created_at,
    actorId: raw.actor_user_id,
    actorName: name,
    action: raw.action,
    resourceType: raw.resource_type,
    resourceId: raw.resource_id,
    decision: raw.decision,
    reason: raw.reason,
    data,
  };
}

function selectRows(
  db: Database,
  filter: AuditFilter,
  extra: { cursor?: AuditCursor | null; maxRowid?: number | null },
  limit: number,
): AuditRow[] {
  const where = whereClause(filter, extra);
  const rows = db
    .query(
      `SELECT a.id, a.actor_user_id, a.action, a.resource_type, a.resource_id,
              a.decision, a.reason, a.data_json, a.created_at, u.display_name
         FROM audit_events a
         LEFT JOIN users u ON u.id = a.actor_user_id
         ${where.sql}
         ORDER BY a.created_at DESC, a.id DESC
         LIMIT ?`,
    )
    .all(...where.params, limit) as RawAuditRow[];
  return rows.map(toAuditRow);
}

/** One page, newest first, and the cursor of the next page (null: no more). */
export function listAuditPage(
  db: Database,
  filter: AuditFilter,
  page: { limit: number; cursor?: AuditCursor | null },
): { rows: AuditRow[]; nextCursor: string | null } {
  const rows = selectRows(db, filter, { cursor: page.cursor }, page.limit + 1);
  const more = rows.length > page.limit;
  const shown = more ? rows.slice(0, page.limit) : rows;
  const last = shown.at(-1);
  return {
    rows: shown,
    nextCursor: more && last ? encodeAuditCursor({ at: last.at, id: last.id }) : null,
  };
}

/**
 * Fixes what an export covers before anything is sent: the rows that exist
 * now (a row written later, the export's own row included, is not in it),
 * how many of them match, and whether the limit cut the answer short.
 */
export function planAuditExport(
  db: Database,
  filter: AuditFilter,
  limit: number,
): { maxRowid: number; rows: number; limitReached: boolean } {
  const max = db.query("SELECT MAX(rowid) AS max FROM audit_events").get() as {
    max: number | null;
  } | null;
  const maxRowid = max?.max ?? 0;
  const where = whereClause(filter, { maxRowid });
  const counted = db
    .query(
      `SELECT COUNT(*) AS n FROM (SELECT 1 FROM audit_events a ${where.sql} LIMIT ?)`,
    )
    .get(...where.params, limit + 1) as { n: number } | null;
  const matching = counted?.n ?? 0;
  return {
    maxRowid,
    rows: Math.min(matching, limit),
    limitReached: matching > limit,
  };
}

export type AuditExportFormat = "csv" | "jsonl";

export const AUDIT_CSV_COLUMNS = [
  "time",
  "person_id",
  "person_name",
  "action",
  "resource_type",
  "resource_id",
  "decision",
  "reason",
  "data",
] as const;

/**
 * A value as one CSV field. A spreadsheet runs a cell that starts with =, +,
 * - or @ as a formula (also after leading white space or control characters,
 * and a tab, carriage return or line feed can start one too), so such a
 * value gets a leading apostrophe: the spreadsheet then shows it as text.
 * Every field is quoted, with its quotes doubled (RFC 4180).
 */
export function csvField(value: unknown): string {
  let text = value == null ? "" : String(value);
  // Some importers drop leading white space or control characters first, so
  // look past them; a leading tab, carriage return or line feed is
  // neutralised on its own.
  if (
    /^[\s\p{Cc}\p{Cf}]*[=+\-@]/u.test(text) ||
    /^[\t\r\n]/.test(text)
  ) {
    text = `'${text}`;
  }
  return `"${text.replace(/"/g, '""')}"`;
}

export function auditCsvHeader(): string {
  return `${AUDIT_CSV_COLUMNS.join(",")}\r\n`;
}

export function auditRowToCsv(row: AuditRow): string {
  return `${[
    row.at,
    row.actorId,
    row.actorName,
    row.action,
    row.resourceType,
    row.resourceId,
    row.decision,
    row.reason,
    JSON.stringify(row.data),
  ]
    .map(csvField)
    .join(",")}\r\n`;
}

export function auditRowToJsonLine(row: AuditRow): string {
  return `${JSON.stringify(row)}\n`;
}

/**
 * The export as a stream of text, read from the database in small steps so
 * a large export never sits in memory whole. Covers what planAuditExport
 * fixed: rows up to maxRowid, at most `rows` of them.
 */
export function streamAuditExport(
  db: Database,
  filter: AuditFilter,
  plan: { maxRowid: number; rows: number },
  format: AuditExportFormat,
  /** Called once when the stream ends, is cancelled or fails. */
  onDone: () => void = () => {},
): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cursor: AuditCursor | null = null;
  let sent = 0;
  let headerSent = format !== "csv";
  let done = false;
  const finish = () => {
    if (done) return;
    done = true;
    onDone();
  };
  return new ReadableStream<Uint8Array>({
    pull(controller) {
      try {
        if (!headerSent) {
          headerSent = true;
          controller.enqueue(encoder.encode(auditCsvHeader()));
          return;
        }
        const remaining = plan.rows - sent;
        if (remaining <= 0) {
          controller.close();
          finish();
          return;
        }
        const batch = selectRows(
          db,
          filter,
          { cursor, maxRowid: plan.maxRowid },
          Math.min(EXPORT_BATCH, remaining),
        );
        if (!batch.length) {
          controller.close();
          finish();
          return;
        }
        sent += batch.length;
        const last = batch[batch.length - 1]!;
        cursor = { at: last.at, id: last.id };
        const text = batch
          .map(format === "csv" ? auditRowToCsv : auditRowToJsonLine)
          .join("");
        controller.enqueue(encoder.encode(text));
      } catch (err) {
        finish();
        controller.error(err);
      }
    },
    cancel() {
      finish();
    },
  });
}

/**
 * How many exports may run at once: one per person and two for the whole
 * server (audit S5, review P2-2). acquire() answers a release function, or
 * null when a slot is not free; release is safe to call more than once.
 */
export function createAuditExportSlots(
  limits: { perPerson: number; total: number } = { perPerson: 1, total: 2 },
) {
  const byPerson = new Map<string, number>();
  let total = 0;
  return {
    acquire(personId: string): (() => void) | null {
      const mine = byPerson.get(personId) ?? 0;
      if (mine >= limits.perPerson || total >= limits.total) return null;
      byPerson.set(personId, mine + 1);
      total += 1;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        total -= 1;
        const left = (byPerson.get(personId) ?? 1) - 1;
        if (left > 0) byPerson.set(personId, left);
        else byPerson.delete(personId);
      };
    },
    get running(): number {
      return total;
    },
  };
}

/**
 * The data of a Files or Git change row (audit S5), checked at run time
 * before the row is written: every key must be one this action may hold and
 * every value of the kind that key allows: a boolean, a count, a word from
 * the key's own list, or the id of a registered folder. Answers what is
 * wrong, or null when the data is acceptable.
 */
type ChangeValueKind = "boolean" | "count" | "rootId" | readonly string[];
const BROKERED = { brokered: "boolean" } as const;
export const PANEL_CHANGE_VOCABULARY: Readonly<
  Record<string, Readonly<Record<string, ChangeValueKind>>>
> = Object.freeze({
  "git.stage": { paths: "count", ...BROKERED },
  "git.unstage": { paths: "count", ...BROKERED },
  "git.commit": { amend: "boolean", ...BROKERED },
  "git.checkout": { ...BROKERED },
  "git.branch": {
    op: ["create", "delete"],
    checkout: "boolean",
    force: "boolean",
    ...BROKERED,
  },
  "git.stash": { op: ["push", "pop", "apply", "drop"], ...BROKERED },
  "git.discard": { tracked: "count", untracked: "count", ...BROKERED },
  "git.push": { setUpstream: "boolean", ...BROKERED },
  "git.pull": { ...BROKERED },
  "git.fetch": { ...BROKERED },
  "file.upload": {
    bytes: "count",
    onExists: ["ask", "keep_both", "replace"],
    ...BROKERED,
  },
  "file.mkdir": { ...BROKERED },
  "file.rename": { crossRoot: "boolean", toRootId: "rootId", ...BROKERED },
});

export function panelChangeDataProblem(
  action: string,
  data: Record<string, unknown>,
  registeredRootIds: readonly string[],
): string | null {
  const allowed = Object.hasOwn(PANEL_CHANGE_VOCABULARY, action)
    ? PANEL_CHANGE_VOCABULARY[action]
    : null;
  if (!allowed) return `unknown action ${action}`;
  for (const [key, value] of Object.entries(data)) {
    if (!Object.hasOwn(allowed, key)) return `${action}: unknown key ${key}`;
    const kind = allowed[key]!;
    const ok =
      kind === "boolean"
        ? typeof value === "boolean"
        : kind === "count"
          ? Number.isSafeInteger(value) && (value as number) >= 0
          : kind === "rootId"
            ? typeof value === "string" && registeredRootIds.includes(value)
            : typeof value === "string" && kind.includes(value);
    if (!ok) return `${action}: ${key} is not an allowed value`;
  }
  return null;
}
