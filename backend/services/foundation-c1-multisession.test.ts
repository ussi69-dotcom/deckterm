import { expect, test } from "bun:test";
import { Database } from "bun:sqlite";
import {
  initializeFoundationState,
  recordTerminalSession,
  getTerminalSession,
  markTerminalSessionEnded,
  appendTerminalEvent,
  listTerminalEventsAfter,
} from "./foundation-state";
import { authorizeTerminalWrite } from "./foundation-authorization";
import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

async function createTempDir(prefix: string): Promise<string> {
  const path = join(
    tmpdir(),
    `${prefix}${Math.random().toString(36).slice(2)}`,
  );
  await mkdir(path, { recursive: true });
  return path;
}

test("foundation C1b: authorizeTerminalWrite", async () => {
  const stateDir = await createTempDir(".deckterm-c1b-test-state-");
  const projectRoot = await createTempDir(".deckterm-c1b-test-root-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now: new Date("2026-05-24T12:00:00Z"),
  });

  const termId = "term-write-test";
  recordTerminalSession(state.db, {
    id: termId,
    actorUserId: "user_owner",
    rootId: state.roots[0]?.id,
    cwd: projectRoot,
    now: new Date("2026-05-24T12:01:00Z"),
  });

  // 1. Owner can write
  const ownerDecision = authorizeTerminalWrite(state.db, {
    actorUserId: "user_owner",
    terminalId: termId,
  });
  expect(ownerDecision.allow).toBe(true);
  expect(ownerDecision.reason).toBe("owner");

  // 2. Non-owner cannot write by default
  const guestDecision = authorizeTerminalWrite(state.db, {
    actorUserId: "user_guest",
    terminalId: termId,
  });
  expect(guestDecision.allow).toBe(false);
  expect(guestDecision.reason).toBe("missing_capability");

  // 3. Admin user or user with grant can write
  state.db
    .query(
      `INSERT INTO users (id, email, display_name, role, created_at, updated_at)
     VALUES (?, ?, ?, 'member', ?, ?)`,
    )
    .run(
      "user_guest",
      "guest@example.com",
      "Guest User",
      new Date().toISOString(),
      new Date().toISOString(),
    );

  state.db
    .query(
      `INSERT INTO scoped_grants (id, user_id, capability, resource_type, resource_id, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      "grant-abc",
      "user_guest",
      "terminal.write",
      "terminal",
      termId,
      new Date().toISOString(),
      new Date().toISOString(),
    );

  const grantedDecision = authorizeTerminalWrite(state.db, {
    actorUserId: "user_guest",
    terminalId: termId,
  });
  expect(grantedDecision.allow).toBe(true);
  expect(grantedDecision.reason).toBe("granted");

  state.db.close();
});

test("foundation C1b: terminal events and sequence log", async () => {
  const stateDir = await createTempDir(".deckterm-c1b-events-state-");
  const projectRoot = await createTempDir(".deckterm-c1b-events-root-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now: new Date("2026-05-24T12:00:00Z"),
  });

  const termId = "term-events-test";
  recordTerminalSession(state.db, {
    id: termId,
    actorUserId: "user_owner",
    rootId: state.roots[0]?.id,
    cwd: projectRoot,
    now: new Date("2026-05-24T12:01:00Z"),
  });

  const sessionBefore = getTerminalSession(state.db, termId);
  expect(sessionBefore?.lastEventId).toBe(0);

  // Append first event
  const evId1 = appendTerminalEvent(state.db, {
    terminalId: termId,
    kind: "output",
    data: "hello world",
  });
  expect(evId1).toBeGreaterThan(0);

  const sessionAfter1 = getTerminalSession(state.db, termId);
  expect(sessionAfter1?.lastEventId).toBe(evId1);

  // Append second event (state update)
  const evId2 = appendTerminalEvent(state.db, {
    terminalId: termId,
    kind: "state",
    dataJson: { running: true, agentName: "Claude" },
  });
  expect(evId2).toBe(evId1 + 1);

  const sessionAfter2 = getTerminalSession(state.db, termId);
  expect(sessionAfter2?.lastEventId).toBe(evId2);

  // List events after 0
  const allEvents = listTerminalEventsAfter(state.db, termId, 0);
  expect(allEvents.length).toBe(2);
  expect(allEvents[0].id).toBe(evId1);
  expect(allEvents[0].kind).toBe("output");
  expect(allEvents[0].data).toBe("hello world");

  expect(allEvents[1].id).toBe(evId2);
  expect(allEvents[1].kind).toBe("state");
  expect(allEvents[1].dataJson).toEqual({ running: true, agentName: "Claude" });

  // List events after evId1
  const remainingEvents = listTerminalEventsAfter(state.db, termId, evId1);
  expect(remainingEvents.length).toBe(1);
  expect(remainingEvents[0].id).toBe(evId2);

  // B6 D-B6-1: kinds filter — the reconnect delta replay asks for state
  // events only, and a stale lastEventId below purged output ids must still
  // return only the requested kinds.
  const stateOnly = listTerminalEventsAfter(state.db, termId, 0, {
    kinds: ["state"],
  });
  expect(stateOnly.length).toBe(1);
  expect(stateOnly[0].id).toBe(evId2);
  expect(stateOnly[0].kind).toBe("state");

  const limited = listTerminalEventsAfter(state.db, termId, 0, { limit: 1 });
  expect(limited.length).toBe(1);
  expect(limited[0].id).toBe(evId1);

  state.db.close();
});

test("foundation C1b: reconcileSessionsOnStartup", async () => {
  const stateDir = await createTempDir(".deckterm-c1b-reconcile-state-");
  const projectRoot = await createTempDir(".deckterm-c1b-reconcile-root-");
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
    now: new Date("2026-05-24T12:00:00Z"),
  });

  const termId = "term-reconcile-test";
  recordTerminalSession(state.db, {
    id: termId,
    actorUserId: "user_owner",
    rootId: state.roots[0]?.id,
    cwd: projectRoot,
    now: new Date("2026-05-24T12:01:00Z"),
  });

  const originalBackend = process.env.TMUX_BACKEND;
  process.env.TMUX_BACKEND = "1";

  const { reconcileSessionsOnStartup } = require("../server");
  const reconciled = await reconcileSessionsOnStartup(state.db);

  expect(reconciled).toBe(1);

  const session = getTerminalSession(state.db, termId);
  expect(session?.status).toBe("ended");
  expect(session?.endedAt).not.toBeNull();

  if (originalBackend !== undefined) {
    process.env.TMUX_BACKEND = originalBackend;
  } else {
    delete process.env.TMUX_BACKEND;
  }

  state.db.close();
});

const SOURCE_SESSION = "deckterm_test_term-source";

async function linkedViewState() {
  const stateDir = await createTempDir(".deckterm-linked-view-state-");
  const projectRoot = await createTempDir(".deckterm-linked-view-root-");
  const { db } = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [projectRoot],
    env: {},
  });
  recordTerminalSession(db, {
    id: "term-source",
    actorUserId: "user_owner",
    cwd: projectRoot,
  });
  return { db, cwd: projectRoot };
}

test("a linked view is recorded together with its session row and read back", async () => {
  const {
    getBrokeredSessionBinding,
    getLinkedViewRecord,
    recordLinkedViewSession,
  } = await import("./foundation-state");
  const { db, cwd } = await linkedViewState();
  const now = new Date("2026-05-24T12:01:00Z");

  recordLinkedViewSession(db, {
    id: "term-view",
    actorUserId: "user_owner",
    cwd,
    status: "active",
    execKind: "brokered",
    osUid: 4242,
    now,
    sourceTerminalId: "term-source",
    sourceSessionName: SOURCE_SESSION,
  });

  expect(getLinkedViewRecord(db, "term-view")).toEqual({
    terminalId: "term-view",
    sourceTerminalId: "term-source",
    tmuxSessionName: SOURCE_SESSION,
    createdAt: now.toISOString(),
  });
  expect(getTerminalSession(db, "term-view")).toMatchObject({
    actorUserId: "user_owner",
    cwd,
    status: "active",
    execKind: "brokered",
    osUid: 4242,
    createdAt: now.toISOString(),
  });
  // A terminal that is no view has no record, and the record is no binding.
  expect(getLinkedViewRecord(db, "term-source")).toBeNull();
  expect(getLinkedViewRecord(db, "term-none")).toBeNull();
  expect(getBrokeredSessionBinding(db, "term-view")).toBeNull();

  // The record of an ended view can still be read by its id.
  markTerminalSessionEnded(db, "term-view");
  expect(getLinkedViewRecord(db, "term-view")?.tmuxSessionName).toBe(
    SOURCE_SESSION,
  );
  db.close();
});

test("a view of a view is recorded with the session of the first source", async () => {
  const { getLinkedViewRecord, listActiveLinkedViewIds, recordLinkedViewSession } =
    await import("./foundation-state");
  const { db, cwd } = await linkedViewState();
  recordLinkedViewSession(db, {
    id: "term-view-1",
    cwd,
    sourceTerminalId: "term-source",
    sourceSessionName: SOURCE_SESSION,
  });
  // The record of the source decides, also when the caller passes the name a
  // terminal with the source's id would have, and after the source has ended.
  markTerminalSessionEnded(db, "term-view-1");
  for (const [id, source] of [
    ["term-view-2", "term-view-1"],
    ["term-view-3", "term-view-2"],
  ]) {
    recordLinkedViewSession(db, {
      id,
      cwd,
      sourceTerminalId: source,
      sourceSessionName: `deckterm_test_${source}`,
    });
    expect(getLinkedViewRecord(db, id)).toMatchObject({
      sourceTerminalId: source,
      tmuxSessionName: SOURCE_SESSION,
    });
  }
  expect(listActiveLinkedViewIds(db, SOURCE_SESSION)).toEqual([
    "term-view-2",
    "term-view-3",
  ]);
  db.close();
});

test("the views of a tmux session are the active ones that use exactly that session", async () => {
  const { listActiveLinkedViewIds, recordLinkedViewSession } = await import(
    "./foundation-state"
  );
  const { db, cwd } = await linkedViewState();
  for (const [id, session] of [
    ["term-b", SOURCE_SESSION],
    ["term-a", SOURCE_SESSION],
    ["term-ended", SOURCE_SESSION],
    ["term-other", `${SOURCE_SESSION}-2`],
  ]) {
    recordLinkedViewSession(db, {
      id,
      cwd,
      sourceTerminalId: "term-source",
      sourceSessionName: session,
    });
  }
  markTerminalSessionEnded(db, "term-ended");

  // The source itself is no view of its session.
  expect(listActiveLinkedViewIds(db, SOURCE_SESSION)).toEqual([
    "term-a",
    "term-b",
  ]);
  expect(listActiveLinkedViewIds(db, `${SOURCE_SESSION}-2`)).toEqual([
    "term-other",
  ]);
  expect(listActiveLinkedViewIds(db, "deckterm_test_term")).toEqual([]);
  db.close();
});

test("a second record for the same linked view is refused and leaves the row and the first record", async () => {
  const { getLinkedViewRecord, recordLinkedViewSession } = await import(
    "./foundation-state"
  );
  const { db, cwd } = await linkedViewState();
  const view = {
    id: "term-view",
    cwd,
    sourceTerminalId: "term-source",
    sourceSessionName: SOURCE_SESSION,
  };
  recordLinkedViewSession(db, view);
  const row = getTerminalSession(db, "term-view");
  const record = getLinkedViewRecord(db, "term-view");

  expect(() =>
    recordLinkedViewSession(db, {
      ...view,
      cwd: "/elsewhere",
      sourceTerminalId: "term-another",
      sourceSessionName: "deckterm_test_term-another",
      now: new Date("2030-01-01T00:00:00Z"),
    }),
  ).toThrow("UNIQUE constraint failed");
  expect(getTerminalSession(db, "term-view")).toEqual(row);
  expect(getLinkedViewRecord(db, "term-view")).toEqual(record);
  db.close();
});
