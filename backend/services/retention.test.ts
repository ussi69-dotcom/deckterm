import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  appendTerminalEvent,
  initializeFoundationState,
  recordTerminalSession,
} from "./foundation-state";
import {
  getLastSuccessfulRunAt,
  RETENTION_JOB_PRUNE,
  RETENTION_JOB_WAL_CHECKPOINT,
  runRetentionPrune,
  runWalCheckpoint,
} from "./retention";

async function createTempDir(prefix: string): Promise<string> {
  const dir = join(
    tmpdir(),
    `${prefix}${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
  );
  await mkdir(dir, { recursive: true });
  return dir;
}

async function setupState() {
  const stateDir = await createTempDir(".deckterm-retention-");
  const projectRoot = await createTempDir(".deckterm-retention-root-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now: new Date("2026-07-04T00:00:00Z"),
  });
  return { state, projectRoot };
}

function addSession(
  db: Database,
  id: string,
  rootId: string | undefined,
  cwd: string,
  createdAt: Date,
) {
  recordTerminalSession(db, {
    id,
    actorUserId: "user_owner",
    rootId,
    cwd,
    now: createdAt,
  });
}

function endSession(db: Database, id: string, endedAt: string) {
  db.query(
    `UPDATE terminal_sessions SET status = 'ended', ended_at = ?, updated_at = ? WHERE id = ?`,
  ).run(endedAt, endedAt, id);
}

function countRows(
  db: Database,
  table: "terminal_events" | "terminal_sessions",
) {
  const row = db.query(`SELECT COUNT(*) AS c FROM ${table}`).get() as {
    c: number;
  };
  return Number(row.c);
}

test("retention prune: output purge, TTL boundaries, ended-only, live-id exclusion", async () => {
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const rootId = state.roots[0]?.id;
  const now = new Date("2026-07-04T12:00:00Z");
  const old = new Date("2026-05-01T12:00:00Z"); // 64 days before `now`
  const fresh = new Date("2026-07-03T12:00:00Z"); // 1 day before `now`

  // Old ended session with old events — fully prunable.
  addSession(db, "term-old-ended", rootId, projectRoot, old);
  appendTerminalEvent(db, {
    terminalId: "term-old-ended",
    kind: "output",
    data: "old output",
    now: old,
  });
  appendTerminalEvent(db, {
    terminalId: "term-old-ended",
    kind: "state",
    dataJson: { running: true },
    now: old,
  });
  endSession(db, "term-old-ended", old.toISOString());

  // Old but still ACTIVE session — must survive (status gate).
  addSession(db, "term-old-active", rootId, projectRoot, old);
  appendTerminalEvent(db, {
    terminalId: "term-old-active",
    kind: "state",
    dataJson: { running: true },
    now: fresh,
  });

  // Old ended session that is LIVE in-memory — must survive (I3 belt).
  addSession(db, "term-live", rootId, projectRoot, old);
  appendTerminalEvent(db, {
    terminalId: "term-live",
    kind: "output",
    data: "live output",
    now: old,
  });
  endSession(db, "term-live", old.toISOString());

  // Fresh ended session — inside TTL, must survive.
  addSession(db, "term-fresh-ended", rootId, projectRoot, fresh);
  appendTerminalEvent(db, {
    terminalId: "term-fresh-ended",
    kind: "output",
    data: "fresh output",
    now: fresh,
  });
  endSession(db, "term-fresh-ended", fresh.toISOString());

  const result = await runRetentionPrune(db, {
    eventTtlDays: 30,
    endedSessionTtlDays: 30,
    liveTerminalIds: new Set(["term-live"]),
    now,
    chunkSize: 100,
  });

  // Output purge is kind-based and global (except live ids): fresh ended
  // session's output goes too — output events are dead data post-S1.
  expect(result.outputEventsPurged).toBe(2); // old-ended + fresh-ended
  // Old state event of term-old-ended dies with TTL or cascade; the old
  // active session's fresh state event survives.
  const sessions = db
    .query("SELECT id FROM terminal_sessions ORDER BY id")
    .all() as Array<{ id: string }>;
  expect(sessions.map((s) => s.id).sort()).toEqual([
    "term-fresh-ended",
    "term-live",
    "term-old-active",
  ]);
  expect(result.endedSessionsPruned).toBe(1);

  // Live terminal keeps even its output events (I3).
  const liveEvents = db
    .query("SELECT kind FROM terminal_events WHERE terminal_id = 'term-live'")
    .all() as Array<{ kind: string }>;
  expect(liveEvents.length).toBe(1);
  expect(liveEvents[0].kind).toBe("output");

  // Idempotence: a second run deletes nothing.
  const second = await runRetentionPrune(db, {
    eventTtlDays: 30,
    endedSessionTtlDays: 30,
    liveTerminalIds: new Set(["term-live"]),
    now,
    chunkSize: 100,
  });
  expect(second.outputEventsPurged).toBe(0);
  expect(second.expiredEventsPruned).toBe(0);
  expect(second.endedSessionsPruned).toBe(0);

  // Bookkeeping: two completed prune runs recorded, audit rows written.
  const runs = db
    .query("SELECT job, status FROM retention_runs WHERE job = ? ORDER BY id")
    .all(RETENTION_JOB_PRUNE) as Array<{ job: string; status: string }>;
  expect(runs.length).toBe(2);
  expect(runs.every((r) => r.status === "completed")).toBe(true);
  expect(getLastSuccessfulRunAt(db, RETENTION_JOB_PRUNE)).not.toBeNull();

  const audits = db
    .query(
      "SELECT COUNT(*) AS c FROM audit_events WHERE action = 'retention.prune' AND decision = 'allow'",
    )
    .get() as { c: number };
  expect(Number(audits.c)).toBe(2);

  // Never-run job reports null.
  expect(getLastSuccessfulRunAt(db, "no-such-job")).toBeNull();

  db.close();
});

test("retention prune: state-event TTL prunes stale state events even for live sessions", async () => {
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const rootId = state.roots[0]?.id;
  const now = new Date("2026-07-04T12:00:00Z");
  const stale = new Date("2026-07-01T12:00:00Z"); // 3 days old — past the 2d state TTL, inside the 30d event TTL
  const fresh = new Date("2026-07-04T11:00:00Z"); // 1 hour old

  // Live session: stale + fresh state events, plus a stale lifecycle event.
  addSession(db, "term-live", rootId, projectRoot, stale);
  appendTerminalEvent(db, {
    terminalId: "term-live",
    kind: "state",
    dataJson: { running: true },
    now: stale,
  });
  appendTerminalEvent(db, {
    terminalId: "term-live",
    kind: "state",
    dataJson: { running: false },
    now: fresh,
  });
  appendTerminalEvent(db, {
    terminalId: "term-live",
    kind: "lifecycle",
    dataJson: { phase: "spawn" },
    now: stale,
  });

  // Ended session inside the session TTL: stale + fresh state events.
  addSession(db, "term-ended", rootId, projectRoot, stale);
  appendTerminalEvent(db, {
    terminalId: "term-ended",
    kind: "state",
    dataJson: { running: true },
    now: stale,
  });
  appendTerminalEvent(db, {
    terminalId: "term-ended",
    kind: "state",
    dataJson: { running: false },
    now: fresh,
  });
  endSession(db, "term-ended", fresh.toISOString());

  const result = await runRetentionPrune(db, {
    eventTtlDays: 30,
    endedSessionTtlDays: 30,
    stateEventTtlDays: 2,
    liveTerminalIds: new Set(["term-live"]),
    now,
    chunkSize: 100,
  });

  // Stale state events die on BOTH the live and the ended session — state
  // events are transient replay metadata, exempt from the I3 live belt.
  expect(result.staleStateEventsPruned).toBe(2);

  const kindsFor = (id: string) =>
    db
      .query(
        "SELECT kind, created_at FROM terminal_events WHERE terminal_id = ? ORDER BY id",
      )
      .all(id) as Array<{ kind: string; created_at: string }>;

  // Live session keeps the fresh state event and the stale lifecycle event
  // (non-state kinds stay under the I3 belt).
  expect(kindsFor("term-live")).toEqual([
    { kind: "state", created_at: fresh.toISOString() },
    { kind: "lifecycle", created_at: stale.toISOString() },
  ]);
  // Ended session keeps only its fresh state event.
  expect(kindsFor("term-ended")).toEqual([
    { kind: "state", created_at: fresh.toISOString() },
  ]);

  // Session rows are untouched by the state-event stage.
  expect(countRows(db, "terminal_sessions")).toBe(2);

  // Idempotence.
  const second = await runRetentionPrune(db, {
    eventTtlDays: 30,
    endedSessionTtlDays: 30,
    stateEventTtlDays: 2,
    liveTerminalIds: new Set(["term-live"]),
    now,
    chunkSize: 100,
  });
  expect(second.staleStateEventsPruned).toBe(0);

  db.close();
});

test("retention prune: chunked deletion crosses chunk boundaries correctly", async () => {
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const rootId = state.roots[0]?.id;
  const old = new Date("2026-05-01T12:00:00Z");

  addSession(db, "term-bulk", rootId, projectRoot, old);
  for (let i = 0; i < 257; i++) {
    appendTerminalEvent(db, {
      terminalId: "term-bulk",
      kind: "output",
      data: `chunk ${i}`,
      now: old,
    });
  }
  const before = countRows(db, "terminal_events");
  expect(before).toBe(257);

  const result = await runRetentionPrune(db, {
    eventTtlDays: 3650,
    endedSessionTtlDays: 3650,
    now: new Date("2026-07-04T12:00:00Z"),
    chunkSize: 100, // forces 3 chunks for the output purge
  });
  expect(result.outputEventsPurged).toBe(257);
  expect(countRows(db, "terminal_events")).toBe(0);

  db.close();
  // 257 single-row inserts each sync the WAL; on a busy disk that alone can
  // pass Bun's 5 s default, which stops the chained test:unit script.
}, 30_000);

test("wal checkpoint job records a completed run", async () => {
  const { state } = await setupState();
  const db = state.db;

  expect(getLastSuccessfulRunAt(db, RETENTION_JOB_WAL_CHECKPOINT)).toBeNull();
  runWalCheckpoint(db, new Date("2026-07-04T12:00:00Z"));
  expect(
    getLastSuccessfulRunAt(db, RETENTION_JOB_WAL_CHECKPOINT),
  ).not.toBeNull();

  db.close();
});

test("retention prune: removes sign-in sessions 30 days after they ended and expired sign-ins in progress", async () => {
  const { state } = await setupState();
  const db = state.db;
  const { createSession } = await import("./auth-sessions");
  const now = new Date("2026-08-10T00:00:00Z");
  const day = 24 * 60 * 60 * 1000;
  const fingerprint = "d".repeat(64);
  const identity = {
    provider: "oidc",
    issuer: "https://login.microsoftonline.com/11111111-2222-3333-4444-555555555555/v2.0",
    subject: "oid:aaaaaaaa-0000-0000-0000-000000000001",
  };
  // Sessions without a person (before the first owner) keep the setup small.
  const make = (createdAt: Date) => {
    const made = createSession(db, { userId: null, identity, fingerprint, now: createdAt });
    if (!made.ok) throw new Error(made.reason);
    return made.session.id;
  };
  const endedLongAgo = make(new Date(now.getTime() - 40 * day));
  const endedRecently = make(new Date(now.getTime() - 20 * day));
  const live = make(new Date(now.getTime() - 60 * 60 * 1000));
  // Two rows of sign-ins in progress as earlier releases wrote them (nothing
  // writes that table now); ten minutes after it was made, a row has expired.
  const oldSigninRow = (createdAt: number) =>
    db
      .query(
        `INSERT INTO oidc_login_transactions
          (handle_hash, state, nonce, code_verifier, return_to, config_fingerprint, created_at, expires_at)
         VALUES (?, 's', 'n', 'v', NULL, ?, ?, ?)`,
      )
      .run(
        Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("hex"),
        fingerprint,
        createdAt,
        createdAt + 10 * 60 * 1000,
      );
  oldSigninRow(now.getTime() - 9.9 * 60 * 1000 - 60 * 1000);
  oldSigninRow(now.getTime() - 9.9 * 60 * 1000);

  const result = await runRetentionPrune(db, { now });
  expect(result.authSessionsPruned).toBe(1);
  expect(result.loginTransactionsPruned).toBe(1);
  const left = (
    db.query("SELECT id FROM auth_sessions").all() as Array<{ id: string }>
  ).map((row) => row.id);
  expect(left.sort()).toEqual([endedRecently, live].sort());
  expect(left.includes(endedLongAgo)).toBe(false);
  expect(
    (db.query("SELECT COUNT(*) AS n FROM oidc_login_transactions").get() as { n: number }).n,
  ).toBe(1);
  // The prune's own audit row carries the counts; no audit row is deleted.
  const audit = db
    .query("SELECT data_json FROM audit_events WHERE action = 'retention.prune'")
    .get() as { data_json: string };
  expect(JSON.parse(audit.data_json)).toMatchObject({
    authSessionsPruned: 1,
    loginTransactionsPruned: 1,
  });
  db.close();
});

const SOURCE_SESSION = "deckterm_test_term-source";

async function addLinkedView(db: Database, id: string, cwd: string, now: Date) {
  const { recordLinkedViewSession } = await import("./foundation-state");
  recordLinkedViewSession(db, {
    id,
    actorUserId: "user_owner",
    cwd,
    now,
    sourceTerminalId: "term-source",
    sourceSessionName: SOURCE_SESSION,
  });
}

function linkedViewIds(db: Database) {
  return (
    db
      .query("SELECT terminal_id AS id FROM terminal_linked_views ORDER BY id")
      .all() as Array<{ id: string }>
  ).map((row) => row.id);
}

test("retention prune: a linked view's record goes with its ended row and stays with every other row", async () => {
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const now = new Date("2026-07-04T12:00:00Z");
  const old = new Date("2026-05-01T12:00:00Z"); // 64 days before `now`
  const fresh = new Date("2026-07-03T12:00:00Z"); // 1 day before `now`

  // More than one chunk of views whose rows are old enough to go.
  const oldEnded = Array.from({ length: 103 }, (_, i) => `view-old-${i}`);
  for (const id of oldEnded) {
    await addLinkedView(db, id, projectRoot, old);
    endSession(db, id, old.toISOString());
  }
  await addLinkedView(db, "view-active", projectRoot, old);
  await addLinkedView(db, "view-fresh-ended", projectRoot, old);
  endSession(db, "view-fresh-ended", fresh.toISOString());
  await addLinkedView(db, "view-live", projectRoot, old);
  endSession(db, "view-live", old.toISOString());
  // An old ended terminal that is no view goes as before.
  addSession(db, "term-plain", undefined, projectRoot, old);
  endSession(db, "term-plain", old.toISOString());

  const options = {
    now,
    liveTerminalIds: new Set(["view-live"]),
    chunkSize: 100,
  };
  const result = await runRetentionPrune(db, options);

  const kept = ["view-active", "view-fresh-ended", "view-live"];
  expect(linkedViewIds(db)).toEqual(kept);
  expect(
    db.query("SELECT id FROM terminal_sessions ORDER BY id").all(),
  ).toEqual(kept.map((id) => ({ id })));
  expect(result.endedSessionsPruned).toBe(104);
  expect(result.endedSessionLinkedViewsPruned).toBe(103);

  const second = await runRetentionPrune(db, options);
  expect(second.endedSessionsPruned).toBe(0);
  expect(second.endedSessionLinkedViewsPruned).toBe(0);
  db.close();
}, 30_000);

test("retention prune: a linked view's record stays when its row could not be deleted", async () => {
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const old = new Date("2026-05-01T12:00:00Z");
  await addLinkedView(db, "view-stuck", projectRoot, old);
  endSession(db, "view-stuck", old.toISOString());
  db.exec(`
    CREATE TRIGGER refuse_delete BEFORE DELETE ON terminal_sessions
    BEGIN SELECT RAISE(ABORT, 'refused for the test'); END;
  `);

  await expect(
    runRetentionPrune(db, { now: new Date("2026-07-04T12:00:00Z") }),
  ).rejects.toThrow("refused for the test");
  expect(linkedViewIds(db)).toEqual(["view-stuck"]);
  expect(countRows(db, "terminal_sessions")).toBe(1);
  db.close();
});

test("a linked view's record without a session row is deleted, one with a row stays", async () => {
  const { deleteLinkedViewsWithoutSession } = await import(
    "./foundation-state"
  );
  const { state, projectRoot } = await setupState();
  const db = state.db;
  const now = new Date("2026-07-04T12:00:00Z");
  for (const id of ["view-active", "view-ended", "view-orphan"]) {
    await addLinkedView(db, id, projectRoot, now);
  }
  endSession(db, "view-ended", now.toISOString());
  db.query("DELETE FROM terminal_sessions WHERE id = 'view-orphan'").run();

  expect(deleteLinkedViewsWithoutSession(db)).toBe(1);
  expect(linkedViewIds(db)).toEqual(["view-active", "view-ended"]);
  expect(deleteLinkedViewsWithoutSession(db)).toBe(0);
  db.close();
});
