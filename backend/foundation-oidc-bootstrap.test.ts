import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import type { Database } from "bun:sqlite";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  bootstrapFirstAdmin,
  foundationHasOwner,
  getFoundationUserById,
  initializeFoundationState,
  resolveUserForActor,
  type FoundationState,
} from "./services/foundation-state";
import { createSession, lookupSession } from "./services/auth-sessions";

// Company sign-in, slice O4 (design 5.3 and 6.3, invariant I14): in OIDC mode
// the first owner is made only from the setup token plus a signed-in person
// who is not known yet (their pre-bootstrap session, slice O3). The owner gets
// a new opaque user_<hex> id and the full ('oidc', issuer, 'oid:<object id>')
// identity; every pre-bootstrap session ends in the same transaction.
//
// State-level: no server is imported. It still opens foundation state, so it
// runs as its own chained `bun test` call, and it pins every variable the
// code under test could read from the parent shell or the repository's .env.

const PINNED_PREFIXES = ["DECKTERM_OIDC_", "DECKTERM_SESSION_"];
const PINNED_KEYS = [
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "DECKTERM_BOOTSTRAP_ADMIN_EMAIL",
  "DECKTERM_BOOTSTRAP_TOKEN_TTL_MS",
  "DECKTERM_TRUSTED_TEAM",
  "DECKTERM_OS_ISOLATION",
  "CF_ACCESS_REQUIRED",
  "CF_ACCESS_TEAM_NAME",
  "CF_ACCESS_AUD",
];
const savedEnv: Record<string, string | undefined> = {};

beforeAll(() => {
  for (const key of Object.keys(process.env)) {
    if (PINNED_PREFIXES.some((prefix) => key.startsWith(prefix))) {
      PINNED_KEYS.push(key);
    }
  }
  for (const key of PINNED_KEYS) {
    savedEnv[key] = process.env[key];
    delete process.env[key];
  }
});

afterAll(() => {
  for (const [key, value] of Object.entries(savedEnv)) {
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

const TENANT = "0a1b2c3d-0000-4000-8000-00000000c0de";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const OIDC_ENV = { DECKTERM_OIDC_REQUIRED: "1", DECKTERM_OIDC_ISSUER: ISSUER };
const FINGERPRINT = "a".repeat(64);
const OID_A = "1111aaaa-2222-4333-8444-55555555cafe";
const OID_B = "66666666-7777-4888-8999-aaaaaaaaaaaa";
const OID_C = "bbbbbbbb-cccc-4ddd-8eee-ffffffffffff";

async function freshState(env: Record<string, string> = {}) {
  const stateDir = await mkdtemp(
    join(process.env.TMPDIR || "/tmp", "dk-o4-boot-"),
  );
  tempDirs.push(stateDir);
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env,
    now: new Date(),
  });
  return { state, stateDir };
}

async function readToken(stateDir: string): Promise<string> {
  return (await readFile(join(stateDir, "bootstrap-token"), "utf8")).trim();
}

function pendingSession(db: Database, oid: string, email: string) {
  const created = createSession(db, {
    userId: null,
    identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${oid}` },
    email,
    fingerprint: FINGERPRINT,
    now: new Date(),
  });
  if (!created.ok) throw new Error(`pending session refused: ${created.reason}`);
  return created;
}

/** The row id of this person's newest session: the one the request comes
 * through (review R2: bootstrap is tied to one concrete session). */
function newestSessionId(db: Database, oid: string): string {
  const row = db
    .query("SELECT id FROM auth_sessions WHERE subject = ? ORDER BY rowid DESC LIMIT 1")
    .get(`oid:${oid}`) as { id: string } | null;
  return row?.id ?? "asess_none";
}

function bootstrapAs(
  state: FoundationState,
  stateDir: string,
  oid: string,
  token: string | null,
  extra: Partial<Parameters<typeof bootstrapFirstAdmin>[0]> = {},
) {
  return bootstrapFirstAdmin({
    state,
    stateDir,
    actorUserId: "oidc_pending_1",
    actorEmail: "person-a@example.test",
    token,
    oidcIdentity: {
      issuer: ISSUER,
      subject: `oid:${oid}`,
      sessionId: newestSessionId(state.db, oid),
      fingerprint: FINGERPRINT,
    },
    env: OIDC_ENV,
    now: new Date(),
    ...extra,
  });
}

function snapshot(db: Database) {
  return {
    users: db.query("SELECT * FROM users ORDER BY id").all(),
    identities: db.query("SELECT * FROM auth_identities ORDER BY id").all(),
    sessions: db.query("SELECT * FROM auth_sessions ORDER BY id").all(),
    allowAudit: db
      .query(
        "SELECT count(*) AS n FROM audit_events WHERE action = 'bootstrap.admin.create' AND decision = 'allow'",
      )
      .get(),
  };
}

test("token bootstrap creates user_<hex> owner with full triple", async () => {
  const { state, stateDir } = await freshState();
  pendingSession(state.db, OID_A, "person-a@example.test");

  const result = await bootstrapAs(state, stateDir, OID_A, await readToken(stateDir));

  expect(result.ok).toBe(true);
  if (!result.ok) return;
  expect(result.user.id).toMatch(/^user_[0-9a-f]{12}$/);
  const owner = getFoundationUserById(state.db, result.user.id);
  expect(owner?.role).toBe("owner");
  expect(owner?.email).toBe("person-a@example.test");
  // The pending actor id is never a user id.
  expect(getFoundationUserById(state.db, "oidc_pending_1")).toBeNull();
  expect(
    state.db
      .query("SELECT provider, issuer, provider_subject, user_id FROM auth_identities")
      .all(),
  ).toEqual([
    {
      provider: "oidc",
      issuer: ISSUER,
      provider_subject: `oid:${OID_A}`,
      user_id: result.user.id,
    },
  ]);
  // The token is used up and the server has its owner.
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toThrow();
  expect(state.bootstrap.bootstrapped).toBe(true);
  expect(foundationHasOwner(state.db)).toBe(true);
  // The person now resolves through the exact triple, and slice O5 can give
  // them their owner session.
  const actor = {
    id: result.user.id,
    email: "person-a@example.test",
    source: "oidc" as const,
    issuer: ISSUER,
    subject: `oid:${OID_A}`,
  };
  expect(resolveUserForActor(state.db, actor, OIDC_ENV)?.user.id).toBe(result.user.id);
  const ownerSession = createSession(state.db, {
    userId: result.user.id,
    identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_A}` },
    fingerprint: FINGERPRINT,
    now: new Date(),
  });
  expect(ownerSession.ok).toBe(true);
  // One allow audit row under the canonical id.
  const audit = state.db
    .query(
      "SELECT actor_user_id, reason, data_json FROM audit_events WHERE action = 'bootstrap.admin.create' AND decision = 'allow'",
    )
    .all() as Array<{ actor_user_id: string; reason: string; data_json: string }>;
  expect(audit.length).toBe(1);
  expect(audit[0].actor_user_id).toBe(result.user.id);
  expect(audit[0].reason).toBe("token");
  expect(JSON.parse(audit[0].data_json)).toMatchObject({
    provider: "oidc",
    issuer: ISSUER,
    subject: `oid:${OID_A}`,
  });
  state.db.close();
});

test("bootstrap revokes every other pre-bootstrap session", async () => {
  const { state, stateDir } = await freshState();
  const own = pendingSession(state.db, OID_A, "person-a@example.test");
  const ownSecondBrowser = pendingSession(state.db, OID_A, "person-a@example.test");
  const other = pendingSession(state.db, OID_B, "person-b@example.test");
  const third = pendingSession(state.db, OID_C, "person-c@example.test");
  const earlier = pendingSession(state.db, OID_C, "person-c@example.test");
  state.db
    .query(
      "UPDATE auth_sessions SET revoked_at = 1, revoke_reason = 'signed_out' WHERE id = ?",
    )
    .run(earlier.session.id);

  const result = await bootstrapAs(state, stateDir, OID_A, await readToken(stateDir));
  expect(result.ok).toBe(true);

  const reasons = Object.fromEntries(
    (
      state.db
        .query("SELECT id, revoke_reason FROM auth_sessions")
        .all() as Array<{ id: string; revoke_reason: string | null }>
    ).map((row) => [row.id, row.revoke_reason]),
  );
  expect(reasons).toEqual({
    [own.session.id]: "rotated",
    [ownSecondBrowser.session.id]: "rotated",
    [other.session.id]: "bootstrap_complete",
    [third.session.id]: "bootstrap_complete",
    [earlier.session.id]: "signed_out",
  });
  for (const handle of [own.handle, ownSecondBrowser.handle, other.handle, third.handle]) {
    expect(
      lookupSession(state.db, handle, { now: new Date(), fingerprint: FINGERPRINT }),
    ).toEqual({ ok: false, reason: "revoked" });
  }
  // No session without a person is live after bootstrap, and none can be made.
  expect(
    state.db
      .query("SELECT count(*) AS n FROM auth_sessions WHERE user_id IS NULL AND revoked_at IS NULL")
      .get(),
  ).toEqual({ n: 0 });
  expect(() => pendingSession(state.db, OID_B, "person-b@example.test")).toThrow(
    "bootstrap_complete",
  );
  state.db.close();
});

test("DECKTERM_BOOTSTRAP_ADMIN_EMAIL refused in OIDC mode", async () => {
  // A server that was started in e-mail mode (no token file at all).
  const emailMode = await freshState({
    DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "person-a@example.test",
  });
  expect(emailMode.state.bootstrap.mode).toBe("env_admin");
  pendingSession(emailMode.state.db, OID_A, "person-a@example.test");
  const before = snapshot(emailMode.state.db);
  const refused = await bootstrapAs(emailMode.state, emailMode.stateDir, OID_A, null, {
    env: { ...OIDC_ENV, DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "person-a@example.test" },
  });
  expect(refused).toMatchObject({ ok: false, status: 403 });
  expect(snapshot(emailMode.state.db)).toEqual(before);
  expect(emailMode.state.bootstrap.bootstrapped).toBe(false);
  emailMode.state.db.close();

  // A token-mode server whose environment names the e-mail: refused before
  // the token is read, so the token stays usable.
  const tokenMode = await freshState();
  pendingSession(tokenMode.state.db, OID_A, "person-a@example.test");
  const token = await readToken(tokenMode.stateDir);
  const refusedToo = await bootstrapAs(tokenMode.state, tokenMode.stateDir, OID_A, token, {
    env: { ...OIDC_ENV, DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "person-a@example.test" },
  });
  expect(refusedToo).toMatchObject({ ok: false, status: 403 });
  expect(await readToken(tokenMode.stateDir)).toBe(token);
  expect(foundationHasOwner(tokenMode.state.db)).toBe(false);
  tokenMode.state.db.close();
});

test("second bootstrap attempt is a no-op", async () => {
  const { state, stateDir } = await freshState();
  pendingSession(state.db, OID_A, "person-a@example.test");
  pendingSession(state.db, OID_B, "person-b@example.test");
  const token = await readToken(stateDir);
  const first = await bootstrapAs(state, stateDir, OID_A, token);
  expect(first.ok).toBe(true);
  const after = snapshot(state.db);

  for (const oid of [OID_A, OID_B]) {
    const again = await bootstrapAs(state, stateDir, oid, token, {
      actorEmail: "person-b@example.test",
    });
    expect(again).toMatchObject({ ok: false, status: 409 });
    expect(snapshot(state.db)).toEqual(after);
  }

  // The same after a restart, when the state is read back from disk.
  const reopened = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [],
    env: {},
    now: new Date(),
  });
  expect(reopened.bootstrap.bootstrapped).toBe(true);
  const afterRestart = await bootstrapAs(reopened, stateDir, OID_B, token);
  expect(afterRestart).toMatchObject({ ok: false, status: 409 });
  expect(snapshot(reopened.db)).toEqual(after);
  reopened.db.close();
  state.db.close();
});

test("in OIDC mode, bootstrap needs a signed-in person with a live pre-bootstrap session; a refusal keeps the token", async () => {
  const { state, stateDir } = await freshState();
  const token = await readToken(stateDir);
  const before = snapshot(state.db);
  const attempts: Array<Partial<Parameters<typeof bootstrapFirstAdmin>[0]>> = [
    // A legacy or Cloudflare actor: no company sign-in identity at all.
    {
      oidcIdentity: null,
      authIdentity: { provider: "cloudflare_access", providerSubject: "cf-sub" },
      actorUserId: "anonymous",
    },
    // No pre-bootstrap session for this person.
    {},
    // A foreign issuer, an unprefixed subject.
    {
      oidcIdentity: {
        issuer: ISSUER.replace("c0de", "beef"),
        subject: `oid:${OID_A}`,
        sessionId: "asess_none",
        fingerprint: FINGERPRINT,
      },
    },
    {
      oidcIdentity: {
        issuer: ISSUER,
        subject: OID_A,
        sessionId: "asess_none",
        fingerprint: FINGERPRINT,
      },
    },
  ];
  for (const extra of attempts) {
    const result = await bootstrapAs(state, stateDir, OID_A, token, extra);
    expect(result.ok).toBe(false);
    expect(snapshot(state.db)).toEqual(before);
    expect(await readToken(stateDir)).toBe(token);
  }

  // A revoked or expired pre-bootstrap session does not count either.
  const revoked = pendingSession(state.db, OID_A, "person-a@example.test");
  state.db
    .query("UPDATE auth_sessions SET revoked_at = 1, revoke_reason = 'signed_out' WHERE id = ?")
    .run(revoked.session.id);
  const expired = pendingSession(state.db, OID_A, "person-a@example.test");
  state.db
    .query("UPDATE auth_sessions SET expires_at = 1 WHERE id = ?")
    .run(expired.session.id);
  expect((await bootstrapAs(state, stateDir, OID_A, token)).ok).toBe(false);
  expect(foundationHasOwner(state.db)).toBe(false);
  expect(await readToken(stateDir)).toBe(token);

  // The oidc identity outside OIDC mode is refused too.
  pendingSession(state.db, OID_A, "person-a@example.test");
  const offMode = await bootstrapAs(state, stateDir, OID_A, token, { env: {} });
  expect(offMode).toMatchObject({ ok: false, status: 400 });
  expect(await readToken(stateDir)).toBe(token);

  // With the live session and the right token it works.
  expect((await bootstrapAs(state, stateDir, OID_A, token)).ok).toBe(true);
  state.db.close();
});

// ---------------------------------------------------------------------
// Review R2 (B1, B2): bootstrap is tied to the one session the request came
// through, of the current configuration, live at the moment of the write.
// ---------------------------------------------------------------------

function identityFor(oid: string, sessionId: string, fingerprint = FINGERPRINT) {
  return { issuer: ISSUER, subject: `oid:${oid}`, sessionId, fingerprint };
}

function isLive(db: Database, sessionId: string): boolean {
  const row = db
    .query("SELECT revoked_at FROM auth_sessions WHERE id = ?")
    .get(sessionId) as { revoked_at: number | null } | null;
  return row !== null && row.revoked_at === null;
}

test("R2-B1: the request's session S1 is revoked after the first check while S2 of the same person is live: refused, no owner, and the token is already used up (recorded decision)", async () => {
  const { state, stateDir } = await freshState();
  const s1 = pendingSession(state.db, OID_A, "person-a@example.test");
  const s2 = pendingSession(state.db, OID_A, "person-a@example.test");
  const result = await bootstrapAs(state, stateDir, OID_A, await readToken(stateDir), {
    oidcIdentity: identityFor(OID_A, s1.session.id),
    // The clock is read inside the final transaction; this one first revokes
    // S1 there, as a sign-out between the token check and the write would.
    clock: () => {
      state.db
        .query("UPDATE auth_sessions SET revoked_at = ?, revoke_reason = 'signed_out' WHERE id = ?")
        .run(Date.now(), s1.session.id);
      return new Date();
    },
  });
  expect(result).toMatchObject({ ok: false, status: 403 });
  expect(foundationHasOwner(state.db)).toBe(false);
  expect(state.bootstrap.bootstrapped).toBe(false);
  expect(state.db.query("SELECT count(*) AS n FROM auth_identities").get()).toEqual({ n: 0 });
  // S2 was not used and is not touched.
  expect(isLive(state.db, s2.session.id)).toBe(true);
  // The token was checked and removed before the write: a new one is needed
  // (scripts/setup-token.ts). This is the recorded decision.
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toThrow();
  state.db.close();
});

test("R2-B1: a session of another configuration, another person's session, or a missing session id or fingerprint is refused before the token is read", async () => {
  const { state, stateDir } = await freshState();
  const token = await readToken(stateDir);
  const foreign = createSession(state.db, {
    userId: null,
    identity: { provider: "oidc", issuer: ISSUER, subject: `oid:${OID_A}` },
    fingerprint: "b".repeat(64),
    now: new Date(),
  });
  if (!foreign.ok) throw new Error(foreign.reason);
  const otherPerson = pendingSession(state.db, OID_B, "person-b@example.test");
  const before = snapshot(state.db);
  for (const identity of [
    identityFor(OID_A, foreign.session.id),
    identityFor(OID_A, foreign.session.id, "b".repeat(64).replace(/^b/, "c")),
    identityFor(OID_A, otherPerson.session.id),
    identityFor(OID_A, ""),
    identityFor(OID_A, foreign.session.id, ""),
  ]) {
    const result = await bootstrapAs(state, stateDir, OID_A, token, { oidcIdentity: identity });
    expect(result).toMatchObject({ ok: false, status: 403 });
    expect(snapshot(state.db)).toEqual(before);
    expect(await readToken(stateDir)).toBe(token);
  }
  // The same session presented with its own configuration's fingerprint is
  // accepted (it is a live pre-bootstrap session of that configuration).
  const accepted = await bootstrapAs(state, stateDir, OID_A, token, {
    oidcIdentity: identityFor(OID_A, foreign.session.id, "b".repeat(64)),
  });
  expect(accepted.ok).toBe(true);
  state.db.close();
});

test("R2-B2: the clock passes the session's expiry between the first check and the write: refused, no owner (the token is used up)", async () => {
  const { state, stateDir } = await freshState();
  const s1 = pendingSession(state.db, OID_A, "person-a@example.test");
  const expiresAt = (
    state.db.query("SELECT expires_at FROM auth_sessions WHERE id = ?").get(s1.session.id) as {
      expires_at: number;
    }
  ).expires_at;
  const result = await bootstrapAs(state, stateDir, OID_A, await readToken(stateDir), {
    oidcIdentity: identityFor(OID_A, s1.session.id),
    now: new Date(),
    clock: () => new Date(Number(expiresAt) + 1),
  });
  expect(result).toMatchObject({ ok: false, status: 403 });
  expect(foundationHasOwner(state.db)).toBe(false);
  expect(state.db.query("SELECT count(*) AS n FROM users").get()).toEqual({ n: 0 });
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toThrow();
  state.db.close();
});

// Slice O9: the token matched and was used up, but the sign-in ended before
// the owner was written. The answer carries reason "token_used_up", so the
// sign-in page can say so; a refusal before the token is read carries none.
test("O9: a session that ends after the token was used up answers with reason token_used_up; one that ended before does not", async () => {
  const { state, stateDir } = await freshState();
  const s1 = pendingSession(state.db, OID_A, "person-a@example.test");
  const usedUp = await bootstrapAs(state, stateDir, OID_A, await readToken(stateDir), {
    oidcIdentity: identityFor(OID_A, s1.session.id),
    clock: () => {
      state.db
        .query("UPDATE auth_sessions SET revoked_at = ?, revoke_reason = 'signed_out' WHERE id = ?")
        .run(Date.now(), s1.session.id);
      return new Date();
    },
  });
  expect(usedUp).toMatchObject({ ok: false, status: 403, reason: "token_used_up" });
  expect(foundationHasOwner(state.db)).toBe(false);
  await expect(stat(join(stateDir, "bootstrap-token"))).rejects.toThrow();
  state.db.close();

  const other = await freshState();
  const s2 = pendingSession(other.state.db, OID_B, "person-b@example.test");
  other.state.db
    .query("UPDATE auth_sessions SET revoked_at = ?, revoke_reason = 'signed_out' WHERE id = ?")
    .run(Date.now(), s2.session.id);
  const token = await readToken(other.stateDir);
  const before = await bootstrapAs(other.state, other.stateDir, OID_B, token, {
    oidcIdentity: identityFor(OID_B, s2.session.id),
  });
  expect(before).toMatchObject({ ok: false, status: 403 });
  expect("reason" in before).toBe(false);
  expect(await readToken(other.stateDir)).toBe(token);
  other.state.db.close();
});
