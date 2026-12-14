// The multiuser gate as data (backend/services/multiuser-gate.ts): the one
// reading that start-up under isolation and the isolation switch command
// both use.
import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { Database } from "bun:sqlite";
import {
  grantScopedCapability,
  markUserReviewed,
  migrateFoundationDb,
  openFoundationDb,
} from "./foundation-state";
import { evaluateMultiuserGate } from "./multiuser-gate";

const dirs: string[] = [];
const dbs: Database[] = [];
afterEach(() => {
  for (const db of dbs.splice(0)) db.close();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

function freshDb(): Database {
  const dir = mkdtempSync(join(tmpdir(), "gate-"));
  dirs.push(dir);
  const db = openFoundationDb(dir);
  migrateFoundationDb(db);
  dbs.push(db);
  return db;
}

function user(db: Database, id: string, role: string, reviewed = false) {
  const now = new Date(0).toISOString();
  db.query("INSERT INTO users (id, role, created_at, updated_at) VALUES (?, ?, ?, ?)").run(id, role, now, now);
  if (reviewed) markUserReviewed(db, { userId: id });
}

const PRODUCTION = { DECKTERM_OS_ISOLATION: "1" };

describe("evaluateMultiuserGate", () => {
  test("an empty database: no owner, the one violation", () => {
    const gate = evaluateMultiuserGate(freshDb(), PRODUCTION);
    expect(gate.owner).toBeNull();
    expect(gate.violations).toEqual(["no_owner"]);
  });

  test("an owner alone passes; the owner's own wildcard grant is exempt", () => {
    const db = freshDb();
    user(db, "user_owner", "owner");
    grantScopedCapability(db, { userId: "user_owner", capability: "terminal.create", resourceType: "*", resourceId: "*" });
    const gate = evaluateMultiuserGate(db, PRODUCTION);
    expect(gate.owner?.id).toBe("user_owner");
    expect(gate.violations).toEqual([]);
  });

  test("an unreviewed admin and a wildcard grant of a principal without a users row, in the server's order", () => {
    const db = freshDb();
    user(db, "user_owner", "owner");
    user(db, "user_admin", "admin");
    user(db, "user_kept", "admin", true);
    // An orphan principal (its users row is gone) exists only in databases
    // from before the foreign key; the key is switched off to make one.
    db.exec("PRAGMA foreign_keys = OFF");
    grantScopedCapability(db, { userId: "orphan", capability: "terminal.create", resourceType: "*", resourceId: "*" });
    db.exec("PRAGMA foreign_keys = ON");
    const gate = evaluateMultiuserGate(db, PRODUCTION);
    expect(gate.violations).toEqual(["unreviewed_admin", "unreviewed_wildcard_grants"]);
    expect(gate.unreviewedAdmins.map((u) => u.id)).toEqual(["user_admin"]);
    expect(gate.wildcardPrincipals.map((p) => p.userId)).toEqual(["orphan"]);
  });

  test("DECKTERM_LEGACY_NO_BOOTSTRAP counts only where the server honours it (development, CI, test)", () => {
    const db = freshDb();
    user(db, "user_owner", "owner");
    expect(evaluateMultiuserGate(db, { ...PRODUCTION, DECKTERM_LEGACY_NO_BOOTSTRAP: "1" }).violations).toEqual([]);
    const dev = evaluateMultiuserGate(db, { ...PRODUCTION, DECKTERM_LEGACY_NO_BOOTSTRAP: "1", DECKTERM_RUNTIME_ENV: "development" });
    expect(dev.violations).toEqual(["legacy_bypass_conflict"]);
    expect(dev.legacyBypass).toBe(true);
  });
});
