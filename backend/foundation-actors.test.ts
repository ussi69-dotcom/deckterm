import { expect, test } from "bun:test";
import type { CloudflareAccessPayload } from "@hono/cloudflare-access";
import {
  E2E_RUN_ACTOR_PREFIX,
  E2E_RUN_COOKIE_NAME,
  actorIdentityTriple,
  applyE2ERunActorNamespace,
  crossesE2ERunNamespace,
  crossesE2ERunNamespaceForRequest,
  getE2ERunIdFromActorId,
  oidcSubjectFromObjectId,
  resolveActorFromAccessPayload,
  createTunnelRefusalNote,
} from "./services/foundation-actors";

const accessPayload: CloudflareAccessPayload = {
  sub: "cf-user-123",
  email: "admin@example.com",
  aud: ["test-aud"],
  exp: 9999999999,
  iat: 1000000000,
  nbf: 1000000000,
  iss: "https://test.cloudflareaccess.com",
  type: "app",
  identity_nonce: "test-nonce",
  country: "US",
};

test("resolveActorFromAccessPayload uses Cloudflare Access identity when present", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload,
      env: { CF_ACCESS_REQUIRED: "1" },
    }),
  ).toEqual({
    ok: true,
    actor: {
      id: "cf-user-123",
      email: "admin@example.com",
      source: "cloudflare_access",
    },
  });
});

test("resolveActorFromAccessPayload rejects missing Cloudflare Access identity when required", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload: null,
      env: { CF_ACCESS_REQUIRED: "1" },
    }),
  ).toEqual({
    ok: false,
    status: 401,
    reason: "cloudflare_access_required",
  });
});

test("resolveActorFromAccessPayload allows anonymous actor only for explicit dev or test modes", () => {
  for (const env of [
    { DECKTERM_RUNTIME_ENV: "development" },
    { DECKTERM_RUNTIME_ENV: "dev" },
    { NODE_ENV: "test" },
    { BUN_ENV: "test" },
    { CI: "true" },
    {
      DECKTERM_DEV_INSECURE_LOCAL_ADMIN: "1",
      DECKTERM_RUNTIME_ENV: "development",
    },
  ]) {
    expect(resolveActorFromAccessPayload({ accessPayload: null, env })).toEqual(
      {
        ok: true,
        actor: {
          id: "anonymous",
          email: "anonymous",
          source: "legacy_dev",
        },
      },
    );
  }
});

test("resolveActorFromAccessPayload rejects anonymous actor in production-like mode", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload: null,
      env: { NODE_ENV: "production" },
    }),
  ).toEqual({
    ok: false,
    status: 401,
    reason: "cloudflare_access_required",
  });
});

test("resolveActorFromAccessPayload derives a per-user actor from the edge header in cloudflare-tunnel mode", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload: null,
      tunnelUserEmail: "lukas@example.com",
      env: {
        DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
        NODE_ENV: "production",
      },
    }),
  ).toEqual({
    ok: true,
    actor: {
      id: "lukas@example.com",
      email: "lukas@example.com",
      source: "cloudflare_tunnel",
    },
  });
});

// Finding F1 of the security scan of 17 December 2026 (the owner's ruling of
// 18 December): until then a request with no header became the default
// person "tunnel", so a tunnel with no Access policy in front let everyone in.
test("resolveActorFromAccessPayload refuses a request with no edge header in cloudflare-tunnel mode: there is no default person", () => {
  const env = {
    DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
    NODE_ENV: "production",
  };
  for (const tunnelUserEmail of [undefined, null, "", "   ", "\t"]) {
    expect(
      resolveActorFromAccessPayload({ accessPayload: null, tunnelUserEmail, env }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: "tunnel_identity_required",
    });
  }
  // The development stand-in person is no way round it: the mode decides
  // before the development flags are looked at.
  for (const development of [
    { DECKTERM_RUNTIME_ENV: "development" },
    { CI: "true" },
    { NODE_ENV: "test" },
  ]) {
    expect(
      resolveActorFromAccessPayload({
        accessPayload: null,
        env: { ...env, ...development },
      }),
    ).toEqual({
      ok: false,
      status: 401,
      reason: "tunnel_identity_required",
    });
  }
});

test("the journal line for refused tunnel requests comes at most once a minute and counts what it held back", () => {
  const lines: string[] = [];
  let clock = 1_000_000;
  const note = createTunnelRefusalNote({
    warn: (line) => lines.push(line),
    now: () => clock,
  });
  note();
  expect(lines.length).toBe(1);
  expect(lines[0]).toContain("refused 1 request with no Cf-Access-Authenticated-User-Email header (401)");
  expect(lines[0]).toContain("Cloudflare Access");
  // A flood inside the minute writes nothing more.
  for (let i = 0; i < 500; i += 1) {
    clock += 100;
    note();
  }
  expect(lines.length).toBe(1);
  // The next line, a minute after the first, says how many were refused.
  clock = 1_000_000 + 60_000;
  note();
  expect(lines.length).toBe(2);
  expect(lines[1]).toContain("refused 501 requests with no");
  // A clock that went backwards gets a line at once instead of a silence.
  clock = 5;
  note();
  expect(lines.length).toBe(3);
  expect(lines[2]).toContain("refused 1 request with no");
  // A line that cannot be written is dropped; the caller is not disturbed
  // and the next line comes a minute later as usual.
  let writes = 0;
  const failing = createTunnelRefusalNote({
    warn: () => {
      writes += 1;
      throw new Error("journal closed");
    },
    now: () => clock,
  });
  expect(() => failing()).not.toThrow();
  expect(() => failing()).not.toThrow();
  expect(writes).toBe(1);
  // The default clock and the default writer work without options.
  expect(typeof createTunnelRefusalNote()).toBe("function");
});

test("in cloudflare-tunnel mode a verified service token names no person: it needs the header like any other request", () => {
  // Where the server also verifies Access tokens (CF_ACCESS_REQUIRED=1), a
  // service token's payload has an empty sub and no e-mail.
  const env = {
    DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
    CF_ACCESS_REQUIRED: "1",
    NODE_ENV: "production",
  };
  const serviceToken = { sub: "", common_name: "client-id.access" } as never;
  expect(
    resolveActorFromAccessPayload({ accessPayload: serviceToken, env }),
  ).toEqual({ ok: false, status: 401, reason: "tunnel_identity_required" });
  // A token with a sub and no e-mail names no person either.
  expect(
    resolveActorFromAccessPayload({
      accessPayload: { sub: "cf-sub-1" } as never,
      env,
    }),
  ).toEqual({ ok: false, status: 401, reason: "tunnel_identity_required" });
});

test("resolveActorFromAccessPayload in cloudflare-tunnel mode takes a verified Access token before the header", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload: { sub: "cf-sub-1", email: "lukas@example.com" } as never,
      env: {
        DECKTERM_PUBLISH_MODE: "cloudflare-tunnel",
        NODE_ENV: "production",
      },
    }),
  ).toEqual({
    ok: true,
    actor: {
      id: "cf-sub-1",
      email: "lukas@example.com",
      source: "cloudflare_access",
    },
  });
});

test("resolveActorFromAccessPayload keeps strict 401 for cloudflare-access mode without identity", () => {
  expect(
    resolveActorFromAccessPayload({
      accessPayload: null,
      tunnelUserEmail: "spoofed@example.com",
      env: {
        DECKTERM_PUBLISH_MODE: "cloudflare-access",
        NODE_ENV: "production",
      },
    }),
  ).toEqual({
    ok: false,
    status: 401,
    reason: "cloudflare_access_required",
  });
});

const legacyActor = {
  id: "anonymous",
  email: "anonymous",
  source: "legacy_dev" as const,
};
const RUN_A = "0123456789abcdef0123456789abcdef";
const RUN_B = "fedcba9876543210fedcba9876543210";

test("applyE2ERunActorNamespace derives a synthetic actor only on the explicit loopback dev harness", () => {
  const result = applyE2ERunActorNamespace({
    actor: legacyActor,
    cookieHeader: `other=value; ${E2E_RUN_COOKIE_NAME}=${RUN_A}`,
    requestUrl: "http://127.0.0.1:4174/api/foundation/status",
    env: {
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    },
  });

  expect(result).toEqual({
    ok: true,
    actor: {
      ...legacyActor,
      id: `${E2E_RUN_ACTOR_PREFIX}${RUN_A}`,
    },
  });
  if (result.ok) {
    expect(getE2ERunIdFromActorId(result.actor.id)).toBe(RUN_A);
  }
});

test("applyE2ERunActorNamespace leaves cookie-free requests byte-equivalent", () => {
  expect(
    applyE2ERunActorNamespace({
      actor: legacyActor,
      cookieHeader: "ordinary=value",
      requestUrl: "https://deckterm.example/api/foundation/status",
      env: { NODE_ENV: "production" },
    }),
  ).toEqual({ ok: true, actor: legacyActor });
});

test("applyE2ERunActorNamespace rejects malformed and duplicate run cookies", () => {
  for (const cookieHeader of [
    `${E2E_RUN_COOKIE_NAME}=ABC`,
    `${E2E_RUN_COOKIE_NAME}=${RUN_A}; ${E2E_RUN_COOKIE_NAME}=${RUN_A}`,
    `${E2E_RUN_COOKIE_NAME}=${RUN_A}%00`,
  ]) {
    expect(
      applyE2ERunActorNamespace({
        actor: legacyActor,
        cookieHeader,
        requestUrl: "http://localhost:4174/api/terminals",
        env: {
          DECKTERM_RUNTIME_ENV: "dev",
          DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
        },
      }),
    ).toEqual({
      ok: false,
      status: 403,
      reason: "e2e_run_cookie_invalid",
    });
  }
});

test("applyE2ERunActorNamespace rejects a valid cookie outside the exact harness context", () => {
  const cases = [
    {
      requestUrl: "http://127.0.0.1:4173/api/terminals",
      env: {
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      },
      actor: legacyActor,
    },
    {
      requestUrl: "https://127.0.0.1:4174/api/terminals",
      env: {
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      },
      actor: legacyActor,
    },
    {
      requestUrl: "http://deckterm.example:4174/api/terminals",
      env: {
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      },
      actor: legacyActor,
    },
    {
      requestUrl: "http://127.0.0.1:4174/api/terminals",
      env: {
        DECKTERM_RUNTIME_ENV: "production",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      },
      actor: legacyActor,
    },
    {
      requestUrl: "http://127.0.0.1:4174/api/terminals",
      env: { DECKTERM_RUNTIME_ENV: "development" },
      actor: legacyActor,
    },
    {
      requestUrl: "http://127.0.0.1:4174/api/terminals",
      env: {
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      },
      actor: {
        id: accessPayload.sub!,
        email: accessPayload.email!,
        source: "cloudflare_access" as const,
      },
    },
  ];

  for (const value of cases) {
    expect(
      applyE2ERunActorNamespace({
        ...value,
        cookieHeader: `${E2E_RUN_COOKIE_NAME}=${RUN_A}`,
      }),
    ).toEqual({
      ok: false,
      status: 403,
      reason: "e2e_run_context_invalid",
    });
  }
});

test("crossesE2ERunNamespace is symmetric and isolates different runs", () => {
  const actorA = `${E2E_RUN_ACTOR_PREFIX}${RUN_A}`;
  const actorB = `${E2E_RUN_ACTOR_PREFIX}${RUN_B}`;

  expect(crossesE2ERunNamespace("anonymous", "anonymous")).toBe(false);
  expect(crossesE2ERunNamespace(actorA, actorA)).toBe(false);
  expect(crossesE2ERunNamespace(actorA, actorB)).toBe(true);
  expect(crossesE2ERunNamespace(actorB, actorA)).toBe(true);
  expect(crossesE2ERunNamespace(actorA, "anonymous")).toBe(true);
  expect(crossesE2ERunNamespace("anonymous", actorA)).toBe(true);
});

test("request-aware boundary reserves the synthetic prefix only inside the exact harness", () => {
  const actorA = `${E2E_RUN_ACTOR_PREFIX}${RUN_A}`;
  const harnessEnv = {
    DECKTERM_RUNTIME_ENV: "development",
    DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
  };

  expect(
    crossesE2ERunNamespaceForRequest({
      actorId: actorA,
      resourceOwnerId: "anonymous",
      requestUrl: "http://127.0.0.1:4174/api/terminals/example",
      env: harnessEnv,
    }),
  ).toBe(true);
  expect(
    crossesE2ERunNamespaceForRequest({
      actorId: actorA,
      resourceOwnerId: "anonymous",
      requestUrl: "https://deckterm.example/api/terminals/example",
      env: { NODE_ENV: "production" },
    }),
  ).toBe(false);
});


// Company sign-in, slice O4 (design 6.1).
const O4_ISSUER =
  "https://login.microsoftonline.com/0a1b2c3d-0000-4000-8000-00000000c0de/v2.0";
const O4_OID = "1111aaaa-2222-4333-8444-55555555cafe";

test("oidc triple is (oidc, issuer, 'oid:<value>')", () => {
  expect(
    actorIdentityTriple(
      {
        id: "user_0123456789ab",
        email: "person-a@example.test",
        source: "oidc",
        issuer: O4_ISSUER,
        subject: `oid:${O4_OID}`,
      },
      // The Cloudflare team name is no issuer for an oidc actor.
      { CF_ACCESS_TEAM_NAME: "team.cloudflareaccess.com" },
    ),
  ).toEqual({ provider: "oidc", issuer: O4_ISSUER, subject: `oid:${O4_OID}` });
  // Without the session's values the triple is empty, which no lookup accepts.
  expect(
    actorIdentityTriple(
      { id: "oidc_pending_1", email: "", source: "oidc" },
      {},
    ),
  ).toEqual({ provider: "oidc", issuer: "", subject: "" });
});

test("oidcSubjectFromObjectId stores a GUID as oid:<lower case> and refuses anything else", () => {
  expect(oidcSubjectFromObjectId(O4_OID)).toBe(`oid:${O4_OID}`);
  expect(oidcSubjectFromObjectId(O4_OID.toUpperCase())).toBe(`oid:${O4_OID}`);
  for (const value of [
    "",
    "not-a-guid",
    `oid:${O4_OID}`,
    `sub:${O4_OID}`,
    ` ${O4_OID}`,
    `${O4_OID}0`,
    "{1111aaaa-2222-4333-8444-55555555cafe}",
    undefined,
    42,
  ]) {
    expect(oidcSubjectFromObjectId(value)).toBeNull();
  }
});

test("a request cannot claim to be an oidc actor: resolveActorFromAccessPayload never returns one", () => {
  const forgedPayload = {
    ...accessPayload,
    iss: O4_ISSUER,
    oid: O4_OID,
    tid: "0a1b2c3d-0000-4000-8000-00000000c0de",
    source: "oidc",
    issuer: O4_ISSUER,
    subject: `oid:${O4_OID}`,
  } as unknown as CloudflareAccessPayload;
  const oidcEnv = {
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_ISSUER: O4_ISSUER,
  };
  const attempts = [
    { accessPayload: forgedPayload, env: oidcEnv },
    { accessPayload: null, tunnelUserEmail: `oid:${O4_OID}`, env: { ...oidcEnv, DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" } },
    { accessPayload: null, env: { ...oidcEnv, DECKTERM_RUNTIME_ENV: "development" } },
    { accessPayload: null, env: oidcEnv },
  ];
  for (const attempt of attempts) {
    const result = resolveActorFromAccessPayload(attempt);
    if (result.ok) {
      expect(result.actor.source).not.toBe("oidc");
      expect(result.actor).not.toHaveProperty("issuer");
      expect(result.actor).not.toHaveProperty("subject");
    }
  }
});
