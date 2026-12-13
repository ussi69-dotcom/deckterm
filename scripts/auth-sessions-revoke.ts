#!/usr/bin/env bun
// Ends every company sign-in session of this DeckTerm server, for switching
// sign-in off or back (design docs/plans/2026-12-12-company-sign-in-oidc-design.md,
// section 7.1):
//
//   bun scripts/auth-sessions-revoke.ts --all
//
// Run it while the service is stopped, as the account DeckTerm runs under,
// with the same DECKTERM_STATE_DIR as the service (default: ~/.deckterm). It
// takes the state folder's lock, the one the server holds while it runs, so
// it refuses while a server is running. It revokes every session that is not
// revoked yet, deletes every sign-in in progress, writes one audit row with
// the counts, and prints the counts. It never prints a handle or a hash.
//
// Refusals (exit 1): the state folder or its database is missing or unsafe;
// a server holds the lock. Usage errors exit 2.
//
// A partly restored database (review R2): when only one of the two sign-in
// tables exists, it still ends what it can (revokes the sessions, or deletes
// the sign-ins in progress), says which table is missing, records the
// incomplete database in the audit row, and exits 1.
import { Database } from "bun:sqlite";
import { lstat } from "node:fs/promises";
import { join, resolve } from "node:path";
import { revokeAllSessions } from "../backend/services/auth-sessions";
import { writeAuditEvent } from "../backend/services/foundation-state";
import { acquireStateOwnership } from "../backend/services/state-ownership";

const USAGE = "usage: bun scripts/auth-sessions-revoke.ts --all";

function fail(message: string, exitCode = 1): never {
  console.error(`auth-sessions-revoke: ${message}`);
  process.exit(exitCode);
}

let all = false;
for (const arg of process.argv.slice(2)) {
  if (arg === "--all") all = true;
  else if (arg === "--help" || arg === "-h") {
    console.log(USAGE);
    process.exit(0);
  } else {
    // The argument itself is not echoed: it could be a pasted handle.
    fail(`unknown argument. ${USAGE}`, 2);
  }
}
if (!all) fail(`nothing to do without --all. ${USAGE}`, 2);

const home = process.env.HOME || "";
if (!process.env.DECKTERM_STATE_DIR && !home) {
  fail("neither DECKTERM_STATE_DIR nor HOME is set, so the state folder is unknown.");
}
const stateDir = resolve(process.env.DECKTERM_STATE_DIR || join(home, ".deckterm"));

const folder = await lstat(stateDir).catch(() => null);
if (!folder) {
  fail(
    `there is no DeckTerm state folder at ${stateDir}. Set DECKTERM_STATE_DIR to the folder the server uses and run this as the account DeckTerm runs under.`,
  );
}
if (
  !folder.isDirectory() ||
  folder.uid !== process.getuid?.() ||
  (folder.mode & 0o077) !== 0
) {
  fail(
    `${stateDir} must be a real folder (not a link) owned by this account with mode 0700.`,
  );
}
const dbPath = join(stateDir, "deckterm.db");
const dbFile = await lstat(dbPath).catch(() => null);
if (!dbFile || !dbFile.isFile()) {
  fail(`${stateDir} has no DeckTerm database. Check DECKTERM_STATE_DIR.`);
}

// A running server holds this lock for as long as it runs; sessions must be
// revoked while it is stopped, so that it cannot hand out or extend one in
// between and reads the revocations when it starts.
let lease: { release(): void };
try {
  lease = acquireStateOwnership(stateDir);
} catch (err) {
  if (String((err as Error).message).includes("already owned")) {
    fail(
      "a DeckTerm server is running on this state folder. Stop the service first, run this again, then change the sign-in settings and start it.",
    );
  }
  fail((err as Error).message);
}

let incomplete = false;
try {
  const db = new Database(dbPath);
  try {
    db.exec("PRAGMA busy_timeout = 5000");
    const present = new Set(
      (
        db
          .query(
            "SELECT name FROM sqlite_master WHERE type = 'table' AND name IN ('auth_sessions', 'oidc_login_transactions')",
          )
          .all() as Array<{ name: string }>
      ).map((row) => row.name),
    );
    const hasSessions = present.has("auth_sessions");
    const hasTransactions = present.has("oidc_login_transactions");
    // Exactly one of the two: a partly restored database. Both missing is a
    // database from before the sign-in tables, with no session to revoke.
    const missingTable =
      hasSessions === hasTransactions
        ? null
        : hasSessions
          ? "oidc_login_transactions"
          : "auth_sessions";
    const now = new Date();
    const counts = db.transaction(() => {
      let result: { sessionsRevoked: number; loginTransactionsDeleted: number };
      if (hasSessions && hasTransactions) {
        result = revokeAllSessions(db, { now, reason: "command_line" });
      } else {
        // End what exists, as revokeAllSessions does for each table.
        result = {
          sessionsRevoked: hasSessions
            ? db
                .query(
                  `UPDATE auth_sessions SET revoked_at = ?, revoke_reason = 'command_line'
                   WHERE revoked_at IS NULL`,
                )
                .run(now.getTime()).changes
            : 0,
          loginTransactionsDeleted: hasTransactions
            ? db.query("DELETE FROM oidc_login_transactions").run().changes
            : 0,
        };
      }
      writeAuditEvent(db, {
        action: "auth.sessions.revoke_all",
        resourceType: "auth_session",
        decision: "allow",
        reason: missingTable ? "database_incomplete" : "command_line",
        data: {
          ...result,
          source: "scripts/auth-sessions-revoke.ts",
          ...(missingTable ? { databaseIncomplete: true, missingTable } : {}),
        },
        now,
      });
      return result;
    })();
    console.log(
      [
        `Revoked ${counts.sessionsRevoked} sign-in session(s) and removed ${counts.loginTransactionsDeleted} sign-in(s) in progress.`,
        "One audit row written (auth.sessions.revoke_all).",
      ].join("\n"),
    );
    if (missingTable) {
      console.error(
        `auth-sessions-revoke: the database is incomplete: the table ${missingTable} is missing (a partly restored database?). What exists was ended as counted above; restore the database fully before starting the service.`,
      );
      incomplete = true;
    }
  } finally {
    db.close();
  }
} finally {
  lease.release();
}
if (incomplete) process.exit(1);
