import { afterEach, beforeAll, describe, expect, setSystemTime, test } from "bun:test";
import { createHash } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import {
  OIDC_CLIENT_ASSERTION_LIFETIME_SECONDS,
  OIDC_CLOCK_TOLERANCE_SECONDS,
  OIDC_DISCOVERY_RETRY_AFTER_MS,
  OIDC_FAILURE_REASONS,
  checkAuthorizedParty,
  checkIssuerExact,
  checkLoginTransaction,
  checkNonce,
  checkObjectId,
  checkSingleAudience,
  checkState,
  checkTenant,
  checkTokenTimes,
  createOidcClient,
  insecureRequestsAllowed,
  limitKeyDownloads,
  type OidcClient,
  type OidcClientOptions,
  type OidcFetch,
} from "./oidc-client";
import { validateOidcConfig, type OidcConfig, type OidcFileAccess } from "./oidc-config";
import {
  TEST_PERSON,
  createTestClientCredential,
  createTestIssuer,
  type TestClientCredential,
  type TestIssuer,
} from "../oidc-test-issuer";

// Every request goes to the in-process test issuer through the client's
// fetch seam: no port is opened and nothing reaches the network.

const TENANT = "4f7d1c2e-0000-4000-8000-00000000c0de";
const OTHER_TENANT = "9a8b7c6d-0000-4000-8000-000000000bad";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const OTHER_APP = "6a1b2c3d-0000-4000-8000-000000000999";
const ORIGIN = "https://deckterm.example.test";
const REDIRECT_URI = ORIGIN + "/auth/callback";
const ISSUER = "https://login.microsoftonline.com/" + TENANT + "/v2.0";
const KEY_PATH = "/example/oidc/client-key.pem";
const CERT_PATH = "/example/oidc/client-cert.pem";

let credential: TestClientCredential;
let config: OidcConfig;

/** A file seam that serves the in-memory key and certificate. */
function memoryFiles(contents: Record<string, string>): OidcFileAccess {
  const stat = (path: string) => ({
    isFile: true,
    isSymbolicLink: false,
    mode: 0o100600,
    uid: 1000,
    dev: 1,
    ino: path === KEY_PATH ? 1 : 2,
    size: Buffer.byteLength(contents[path] ?? ""),
  });
  return {
    lstat: (path) => (path in contents ? stat(path) : null),
    openNoFollow: (path) => ({
      stat: () => stat(path),
      read: (max) => Buffer.from(contents[path] ?? "").subarray(0, max),
      close: () => {},
    }),
    serviceUid: () => 1000,
  };
}

beforeAll(async () => {
  // Made in memory for this run; no key or certificate file is committed.
  credential = await createTestClientCredential();
  // The configuration (and its private key object) comes from slice O1's
  // validator, exactly as the server will get it.
  const result = await validateOidcConfig(
    {
      DECKTERM_OIDC_REQUIRED: "1",
      DECKTERM_OIDC_PROFILE: "entra",
      DECKTERM_OIDC_ISSUER: ISSUER,
      DECKTERM_OIDC_TENANT_ID: TENANT,
      DECKTERM_OIDC_CLIENT_ID: CLIENT,
      DECKTERM_OIDC_CLIENT_KEY_FILE: KEY_PATH,
      DECKTERM_OIDC_CLIENT_CERT_FILE: CERT_PATH,
      DECKTERM_OIDC_REDIRECT_URI: REDIRECT_URI,
      DECKTERM_PUBLISH_MODE: "nginx",
      TRUSTED_ORIGINS: ORIGIN,
    },
    {
      files: memoryFiles({
        [KEY_PATH]: credential.privateKeyPem,
        [CERT_PATH]: credential.certificatePem,
      }),
    },
  );
  expect(result.problems.filter((p) => p.level === "error")).toEqual([]);
  config = result.config!;
});

afterEach(() => {
  setSystemTime();
});

type Recorder = {
  fetch: OidcFetch;
  calls: { method: string; url: string; body: string }[];
  /** Raw values a leak test must never find in an output. */
  secrets: Set<string>;
};

/** Wraps the issuer's fetch: records every request and every secret-like
 * value that passes (codes, assertions, tokens), and fails the test on any
 * address outside the issuer. */
function recorder(issuer: TestIssuer): Recorder {
  const calls: Recorder["calls"] = [];
  const secrets = new Set<string>();
  const fetch: OidcFetch = async (url, init) => {
    const href = String(url);
    if (!href.startsWith("https://login.microsoftonline.com/")) {
      throw new Error("test tried to reach " + href);
    }
    const body = init?.body ? String(init.body) : "";
    calls.push({ method: init?.method ?? "GET", url: href.split("?")[0], body });
    if (body) {
      const form = new URLSearchParams(body);
      for (const name of ["code", "code_verifier", "client_assertion"]) {
        const value = form.get(name);
        if (value) secrets.add(value);
      }
    }
    const response = await issuer.fetch(href, init as RequestInit);
    if (href === issuer.tokenEndpoint && response.status === 200) {
      const copy = await response.clone().json();
      if (copy.access_token) secrets.add(copy.access_token);
      if (copy.id_token) secrets.add(copy.id_token);
    }
    return response;
  };
  return { fetch, calls, secrets };
}

async function setup(options: Partial<OidcClientOptions> = {}) {
  const issuer = await createTestIssuer({
    clientId: CLIENT,
    tenantId: TENANT,
    redirectUris: [REDIRECT_URI],
    clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
  });
  const rec = recorder(issuer);
  const client = createOidcClient(config, { fetch: rec.fetch, ...options });
  return { issuer, rec, client };
}

/** One browser round trip: start, let the issuer authorize, return the
 * callback URL and the stored transaction. */
async function authorize(client: OidcClient, issuer: TestIssuer, rec?: Recorder) {
  const start = await client.startSignIn();
  if (!start.ok) throw new Error("start failed: " + start.reason);
  const answer = await issuer.fetch(start.authorizationUrl, { redirect: "manual" });
  const location = answer.headers.get("location");
  if (!location) throw new Error("the issuer did not redirect");
  const callback = new URL(location);
  const code = callback.searchParams.get("code");
  if (code && rec) rec.secrets.add(code);
  if (rec) {
    for (const value of Object.values(start.transaction)) rec.secrets.add(value);
  }
  return { start, callback, transaction: start.transaction };
}

async function signIn(client: OidcClient, issuer: TestIssuer, rec?: Recorder) {
  const { callback, transaction } = await authorize(client, issuer, rec);
  return client.completeCallback(callback, transaction);
}

function decodeSegment(segment: string): Record<string, any> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

function tokenRequests(rec: Recorder, issuer: TestIssuer) {
  return rec.calls.filter((call) => call.url === issuer.tokenEndpoint);
}

describe("oidc client: the happy path", () => {
  test("happy path returns oid:<value> as subject and nothing else (oauth4webapi on this Bun)", async () => {
    const { issuer, rec, client } = await setup();
    const result = await signIn(client, issuer, rec);
    expect(result).toEqual({
      ok: true,
      identity: {
        issuer: ISSUER,
        subject: "oid:" + TEST_PERSON.oid,
        email: TEST_PERSON.email,
        displayName: TEST_PERSON.name,
        tenantId: TENANT,
      },
    });
    if (!result.ok) return;
    expect(Object.keys(result.identity).sort()).toEqual(
      ["displayName", "email", "issuer", "subject", "tenantId"],
    );
    // No token, code or claim bag travels in the result.
    const text = JSON.stringify(result);
    for (const secret of rec.secrets) expect(text).not.toContain(secret);
    expect(typeof Bun.version).toBe("string");
  });

  test("authorization URL carries client_id, S256, state and nonce", async () => {
    const { issuer, client } = await setup();
    const start = await client.startSignIn();
    expect(start.ok).toBe(true);
    if (!start.ok) return;
    const url = new URL(start.authorizationUrl);
    expect(url.origin + url.pathname).toBe(issuer.authorizationEndpoint);
    const p = url.searchParams;
    expect(p.get("client_id")).toBe(CLIENT);
    expect(p.get("response_type")).toBe("code");
    expect(p.get("response_mode")).toBe("query");
    expect(p.get("scope")).toBe("openid profile");
    expect(p.get("redirect_uri")).toBe(REDIRECT_URI);
    expect(p.get("code_challenge_method")).toBe("S256");
    expect(p.get("state")).toBe(start.transaction.state);
    expect(p.get("nonce")).toBe(start.transaction.nonce);
    const challenge = createHash("sha256")
      .update(start.transaction.codeVerifier, "ascii")
      .digest("base64url");
    expect(p.get("code_challenge")).toBe(challenge);
    // The verifier itself never leaves the server.
    expect(start.authorizationUrl).not.toContain(start.transaction.codeVerifier);
    // Fresh values every time.
    const again = await client.startSignIn();
    if (!again.ok) throw new Error("second start failed");
    expect(again.transaction.state).not.toBe(start.transaction.state);
    expect(again.transaction.nonce).not.toBe(start.transaction.nonce);
    expect(again.transaction.codeVerifier).not.toBe(start.transaction.codeVerifier);
  });
});

describe("oidc client: tenant and issuer", () => {
  test("wrong tenant issuer", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ tenantId: OTHER_TENANT });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "issuer_mismatch" });
  });

  test("tid mismatch", async () => {
    const { issuer, client } = await setup();
    // iss is still the configured issuer; only tid names another tenant.
    issuer.setKnobs({ tenantId: OTHER_TENANT, issuer: ISSUER });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "tenant_mismatch" });
  });

  test("discovery issuer mismatch", async () => {
    const { issuer, rec, client } = await setup();
    issuer.setKnobs({ discoveryIssuer: "https://login.microsoftonline.com/common/v2.0" });
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_mismatch" });
    // A discovery answer that differs only by letter case is refused too.
    issuer.setKnobs({ discoveryIssuer: ISSUER.replace("login.", "LOGIN.") });
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_mismatch" });
    expect(tokenRequests(rec, issuer)).toHaveLength(0);
  });
});

describe("oidc client: audience and authorized party", () => {
  test("wrong audience", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ audience: OTHER_APP });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "audience_invalid" });
  });

  test("two audiences including ours are refused", async () => {
    const { issuer, client } = await setup();
    // With azp naming us the library would accept two audiences; DeckTerm's
    // own rule refuses them.
    issuer.setKnobs({ audience: [CLIENT, OTHER_APP], azp: CLIENT });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "audience_invalid" });
    issuer.setKnobs({ audience: [CLIENT, OTHER_APP], azp: undefined });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "audience_invalid" });
  });

  test("a one-element audience list naming us is accepted", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ audience: [CLIENT] });
    expect((await signIn(client, issuer)).ok).toBe(true);
  });

  test("azp present and different is refused", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ azp: OTHER_APP });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "azp_invalid" });
  });
});

describe("oidc client: time", () => {
  test("expired", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ expiresInSeconds: -(OIDC_CLOCK_TOLERANCE_SECONDS + 30) });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "token_expired" });
  });

  test("future nbf", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ notBeforeInSeconds: OIDC_CLOCK_TOLERANCE_SECONDS + 120 });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "token_not_yet_valid" });
  });
});

describe("oidc client: binding to this transaction", () => {
  test("an old, validly signed ID token inside a new, valid transaction is refused (nonce)", async () => {
    const { issuer, client } = await setup();
    expect((await signIn(client, issuer)).ok).toBe(true);
    const oldToken = issuer.issuedIdTokens.at(-1)!;
    issuer.setKnobs({ replayIdToken: oldToken });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "nonce_mismatch" });
  });

  test("state mismatch", async () => {
    const { issuer, rec, client } = await setup();
    const first = await authorize(client, issuer);
    const second = await authorize(client, issuer);
    // The callback of one sign-in presented with another sign-in's transaction.
    expect(await client.completeCallback(first.callback, second.transaction)).toEqual({
      ok: false,
      reason: "state_invalid",
    });
    expect(tokenRequests(rec, issuer)).toHaveLength(0);
  });

  test("missing state", async () => {
    const { issuer, rec, client } = await setup();
    const { callback, transaction } = await authorize(client, issuer);
    callback.searchParams.delete("state");
    expect(await client.completeCallback(callback, transaction)).toEqual({
      ok: false,
      reason: "state_invalid",
    });
    expect(tokenRequests(rec, issuer)).toHaveLength(0);
  });

  test("verifier mismatch: PKCE is always sent and checked", async () => {
    const { issuer, client } = await setup();
    const first = await authorize(client, issuer);
    const other = await client.startSignIn();
    if (!other.ok) throw new Error("start failed");
    const mixed = { ...first.transaction, codeVerifier: other.transaction.codeVerifier };
    expect(await client.completeCallback(first.callback, mixed)).toEqual({
      ok: false,
      reason: "token_request_failed",
    });
  });

  test("a stored transaction of the wrong shape is refused before any request", async () => {
    const { issuer, rec, client } = await setup();
    const { callback, transaction } = await authorize(client, issuer);
    const before = rec.calls.length;
    for (const broken of [
      { ...transaction, codeVerifier: "short" },
      { ...transaction, nonce: "" },
      { ...transaction, state: 42 },
      null,
    ]) {
      expect(await client.completeCallback(callback, broken as never)).toEqual({
        ok: false,
        reason: "transaction_invalid",
      });
    }
    expect(rec.calls.length).toBe(before);
  });

  test("a callback for another address or with an error answer is refused", async () => {
    const { issuer, client } = await setup();
    const { callback, transaction } = await authorize(client, issuer);
    const elsewhere = new URL(callback);
    elsewhere.host = "elsewhere.example.test";
    expect(await client.completeCallback(elsewhere, transaction)).toEqual({
      ok: false,
      reason: "callback_invalid",
    });
    expect(await client.completeCallback("not a url", transaction)).toEqual({
      ok: false,
      reason: "callback_invalid",
    });
    const denied = new URL(REDIRECT_URI);
    denied.searchParams.set("state", transaction.state);
    denied.searchParams.set("error", "access_denied");
    expect(await client.completeCallback(denied, transaction)).toEqual({
      ok: false,
      reason: "authorization_denied",
    });
  });
});

describe("oidc client: signature and subject", () => {
  test("alg none", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ alg: "none" });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "token_invalid" });
  });

  test("signed by unknown key", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ signWithUnknownKey: true });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "signature_invalid" });
  });

  test("missing oid", async () => {
    const { issuer, client } = await setup();
    issuer.setKnobs({ omitOid: true });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "subject_invalid" });
  });

  test("an oid that is not a lower-case GUID is refused", async () => {
    const { issuer, client } = await setup();
    issuer.signInAs({ ...TEST_PERSON, oid: TEST_PERSON.oid.toUpperCase() });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "subject_invalid" });
  });

  test("a changed e-mail keeps the same subject", async () => {
    const { issuer, client } = await setup();
    issuer.signInAs({ ...TEST_PERSON, email: "renamed@example.test" });
    const result = await signIn(client, issuer);
    expect(result.ok && result.identity.subject).toBe("oid:" + TEST_PERSON.oid);
    expect(result.ok && result.identity.email).toBe("renamed@example.test");
  });
});

describe("oidc client: the certificate client assertion", () => {
  test("assertion header is alg: PS256, typ: JWT, x5t#S256 equal to the certificate's SHA-256 thumbprint", async () => {
    const { issuer, rec, client } = await setup();
    expect((await signIn(client, issuer)).ok).toBe(true);
    const form = new URLSearchParams(tokenRequests(rec, issuer)[0].body);
    expect(form.get("client_assertion_type")).toBe(
      "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    );
    expect(form.get("client_id")).toBe(CLIENT);
    expect(form.get("client_secret")).toBeNull();
    const header = decodeSegment(form.get("client_assertion")!.split(".")[0]);
    // Computed here from the certificate's DER bytes, independently of O1.
    const thumbprint = createHash("sha256").update(credential.certificateDer).digest("base64url");
    expect(header).toEqual({ alg: "PS256", typ: "JWT", "x5t#S256": thumbprint });
  });

  test("assertion aud is the token endpoint, iss = sub = client id, exp at most 10 minutes", async () => {
    const { issuer, rec, client } = await setup();
    expect((await signIn(client, issuer)).ok).toBe(true);
    expect((await signIn(client, issuer)).ok).toBe(true);
    const claims = tokenRequests(rec, issuer).map((call) =>
      decodeSegment(new URLSearchParams(call.body).get("client_assertion")!.split(".")[1]),
    );
    for (const c of claims) {
      expect(c.aud).toBe(issuer.tokenEndpoint);
      expect(c.iss).toBe(CLIENT);
      expect(c.sub).toBe(CLIENT);
      expect(typeof c.jti).toBe("string");
      expect(c.jti.length).toBeGreaterThanOrEqual(32);
      expect(c.nbf).toBeLessThanOrEqual(c.iat);
      expect(c.exp - c.iat).toBe(OIDC_CLIENT_ASSERTION_LIFETIME_SECONDS);
      expect(c.exp - c.iat).toBeLessThanOrEqual(600);
    }
    expect(claims[0].jti).not.toBe(claims[1].jti);
  });

  test("the private key is used only to sign: it stays non-extractable and the module never exports it", () => {
    expect(config.credential.privateKey.extractable).toBe(false);
    const source = readFileSync(join(import.meta.dir, "oidc-client.ts"), "utf8");
    for (const forbidden of ["exportKey", "wrapKey", "console.", "privateKeyPem"]) {
      expect(source).not.toContain(forbidden);
    }
  });
});

describe("oidc client: failures are typed and leak nothing", () => {
  test("token endpoint error is a typed failure, not a throw with the code in the message", async () => {
    const { issuer, rec, client } = await setup();
    const { callback, transaction } = await authorize(client, issuer, rec);
    const code = callback.searchParams.get("code")!;
    issuer.setKnobs({
      tokenError: { status: 400, error: "invalid_grant", description: "bad code " + code },
    });
    const result = await client.completeCallback(callback, transaction);
    expect(result).toEqual({ ok: false, reason: "token_request_failed" });
    expect(JSON.stringify(result)).not.toContain(code);
  });

  test("no failure path returns or logs a code, token, assertion, nonce, state, verifier or key", async () => {
    const printed: string[] = [];
    const saved = { ...console };
    for (const name of ["log", "info", "warn", "error", "debug", "trace"] as const) {
      (console as any)[name] = (...args: unknown[]) => printed.push(args.map(String).join(" "));
    }
    const outputs: string[] = [];
    const secrets = new Set<string>();
    const keyBody = credential.privateKeyPem.split("\n").slice(1, -2).join("");
    secrets.add(keyBody.slice(0, 64));
    try {
      const scenarios: Array<(i: TestIssuer) => void> = [
        (i) => i.setKnobs({ tenantId: OTHER_TENANT }),
        (i) => i.setKnobs({ tenantId: OTHER_TENANT, issuer: ISSUER }),
        (i) => i.setKnobs({ audience: OTHER_APP }),
        (i) => i.setKnobs({ audience: [CLIENT, OTHER_APP], azp: CLIENT }),
        (i) => i.setKnobs({ azp: OTHER_APP }),
        (i) => i.setKnobs({ expiresInSeconds: -300 }),
        (i) => i.setKnobs({ notBeforeInSeconds: 600 }),
        (i) => i.setKnobs({ alg: "none" }),
        (i) => i.setKnobs({ signWithUnknownKey: true }),
        (i) => i.setKnobs({ omitOid: true }),
        (i) => i.setKnobs({ tokenError: { status: 401, error: "invalid_client" } }),
      ];
      for (const scenario of scenarios) {
        const { issuer, rec, client } = await setup();
        expect((await signIn(client, issuer, rec)).ok).toBe(true);
        issuer.setKnobs({ replayIdToken: issuer.issuedIdTokens.at(-1)! });
        outputs.push(JSON.stringify(await signIn(client, issuer, rec)));
        issuer.resetKnobs();
        scenario(issuer);
        try {
          outputs.push(JSON.stringify(await signIn(client, issuer, rec)));
        } catch (err) {
          outputs.push("THREW " + String(err) + " " + JSON.stringify(err));
        }
        const { callback, transaction } = await authorize(client, issuer, rec);
        callback.searchParams.set("state", "x".repeat(43));
        outputs.push(JSON.stringify(await client.completeCallback(callback, transaction)));
        for (const value of rec.secrets) secrets.add(value);
      }
    } finally {
      Object.assign(console, saved);
    }
    expect(outputs.length).toBeGreaterThan(30);
    for (const output of outputs) {
      expect(output.startsWith("THREW")).toBe(false);
      const parsed = JSON.parse(output);
      expect(Object.keys(parsed).sort()).toEqual(["ok", "reason"]);
      expect(OIDC_FAILURE_REASONS).toContain(parsed.reason);
    }
    const everything = outputs.join("\n") + printed.join("\n");
    expect(secrets.size).toBeGreaterThan(50);
    for (const secret of secrets) expect(everything).not.toContain(secret);
    expect(printed).toEqual([]);
  });
});

describe("oidc client: the fetch seam, timeouts, size and caches", () => {
  test("a silent issuer fails the sign-in in bounded time with a typed failure", async () => {
    const silent: OidcFetch = () => new Promise<Response>(() => {});
    const client = createOidcClient(config, { fetch: silent, requestTimeoutMs: 50 });
    const started = Date.now();
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_timeout" });
    expect(Date.now() - started).toBeLessThan(2000);
  });

  test("a slow token endpoint and a body that never ends both time out", async () => {
    const { issuer, client: plain } = await setup();
    const { callback, transaction } = await authorize(plain, issuer);
    const slowToken: OidcFetch = (url, init) =>
      String(url) === issuer.tokenEndpoint ? new Promise<Response>(() => {}) : issuer.fetch(url, init as RequestInit);
    const slow = createOidcClient(config, { fetch: slowToken, requestTimeoutMs: 50 });
    expect(await slow.completeCallback(callback, transaction)).toEqual({
      ok: false,
      reason: "issuer_timeout",
    });
    const endless: OidcFetch = async () =>
      new Response(new ReadableStream({ pull: () => new Promise(() => {}) }), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    const dripping = createOidcClient(config, { fetch: endless, requestTimeoutMs: 50 });
    expect(await dripping.startSignIn()).toEqual({ ok: false, reason: "issuer_timeout" });
  });

  test("an unreachable issuer is a typed failure", async () => {
    const down: OidcFetch = async () => {
      throw new TypeError("connection refused");
    };
    const client = createOidcClient(config, { fetch: down });
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_unreachable" });
  });

  test("an answer larger than the bound is refused, declared or streamed", async () => {
    const huge = "x".repeat(4096);
    const declared: OidcFetch = async () =>
      new Response(huge, { status: 200, headers: { "content-type": "application/json" } });
    const client = createOidcClient(config, { fetch: declared, maxResponseBytes: 1024 });
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "response_too_large" });
    const streamed: OidcFetch = async () => {
      let sent = 0;
      return new Response(
        new ReadableStream({
          pull(controller) {
            if (sent++ < 8) controller.enqueue(new TextEncoder().encode(huge));
            else controller.close();
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    };
    const client2 = createOidcClient(config, { fetch: streamed, maxResponseBytes: 1024 });
    expect(await client2.startSignIn()).toEqual({ ok: false, reason: "response_too_large" });
  });

  test("discovery is cached for a bounded time; keys are fetched once and reused", async () => {
    let clock = Date.now();
    const { issuer, rec, client } = await setup({ now: () => clock, discoveryTtlMs: 60_000 });
    const discoveries = () => rec.calls.filter((c) => c.url === issuer.discoveryUrl).length;
    const keyFetches = () => rec.calls.filter((c) => c.url === issuer.jwksUri).length;
    expect((await signIn(client, issuer)).ok).toBe(true);
    expect((await signIn(client, issuer)).ok).toBe(true);
    expect(discoveries()).toBe(1);
    expect(keyFetches()).toBe(1);
    clock += 60_001;
    expect((await client.startSignIn()).ok).toBe(true);
    expect(discoveries()).toBe(2);
  });

  test("after a failed discovery, starts inside the pause get the same failure without a new request, and the first start after it asks again", async () => {
    let clock = Date.now();
    let down = true;
    let attempts = 0;
    const issuer = await createTestIssuer({
      clientId: CLIENT,
      tenantId: TENANT,
      redirectUris: [REDIRECT_URI],
      clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
    });
    const rec = recorder(issuer);
    const fetch: OidcFetch = async (url, init) => {
      if (String(url).split("?")[0] === issuer.discoveryUrl) {
        attempts += 1;
        if (down) throw new TypeError("connection refused");
      }
      return rec.fetch(url, init);
    };
    const client = createOidcClient(config, { fetch, now: () => clock });
    const first = await client.startSignIn();
    expect(first.ok).toBe(false);
    expect(attempts).toBe(1);
    // Twenty more starts inside the ten seconds: the same answer, no request.
    for (let i = 0; i < 20; i += 1) {
      clock += 400;
      expect(await client.startSignIn()).toEqual(first);
    }
    expect(attempts).toBe(1);
    // The issuer answers again, but the pause still runs: no request yet.
    down = false;
    clock += 1_000;
    expect(await client.startSignIn()).toEqual(first);
    expect(attempts).toBe(1);
    // The pause is over (ten seconds after the failure): the next start asks.
    clock = clock + (OIDC_DISCOVERY_RETRY_AFTER_MS - 9_000);
    expect((await client.startSignIn()).ok).toBe(true);
    expect(attempts).toBe(2);
  });

  test("the pause after a failed discovery holds for a callback too, and metadata that is still good is used without a request", async () => {
    let clock = Date.now();
    let down = false;
    let attempts = 0;
    const issuer = await createTestIssuer({
      clientId: CLIENT,
      tenantId: TENANT,
      redirectUris: [REDIRECT_URI],
      clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
    });
    const rec = recorder(issuer);
    const fetch: OidcFetch = async (url, init) => {
      if (String(url).split("?")[0] === issuer.discoveryUrl) {
        attempts += 1;
        if (down) throw new TypeError("connection refused");
      }
      return rec.fetch(url, init);
    };
    const client = createOidcClient(config, { fetch, now: () => clock, discoveryTtlMs: 60_000 });
    // Good metadata: a failing issuer is not even asked while it is kept.
    const { callback, transaction } = await authorize(client, issuer, rec);
    expect(attempts).toBe(1);
    down = true;
    expect((await client.startSignIn()).ok).toBe(true);
    expect(attempts).toBe(1);
    // The metadata has expired and the issuer fails: one request, then the
    // callback inside the pause is refused without another.
    clock += 60_001;
    const refused = await client.completeCallback(callback, transaction);
    expect(refused.ok).toBe(false);
    expect(attempts).toBe(2);
    clock += 5_000;
    expect(await client.completeCallback(callback, transaction)).toEqual(refused);
    expect((await client.startSignIn()).ok).toBe(false);
    expect(attempts).toBe(2);
    // After the pause a working discovery ends it: the same callback goes on.
    down = false;
    clock += OIDC_DISCOVERY_RETRY_AFTER_MS;
    expect((await client.completeCallback(callback, transaction)).ok).toBe(true);
    expect(attempts).toBe(3);
  });

  test("a start that arrives the moment the pause ends, right after the failed read was stamped, makes a new request", async () => {
    let clock = 0;
    let attempts = 0;
    let stamped = false;
    let second: ReturnType<OidcClient["startSignIn"]> | null = null;
    const fetch: OidcFetch = async () => {
      attempts += 1;
      throw new TypeError("connection refused");
    };
    // The first reading of the clock is the stamp on the failed read. Right
    // after it, before anything else runs, the pause is over and a second
    // start arrives.
    const now = () => {
      if (!stamped) {
        stamped = true;
        queueMicrotask(() => {
          clock += OIDC_DISCOVERY_RETRY_AFTER_MS;
          second = client.startSignIn();
        });
      }
      return clock;
    };
    const client = createOidcClient(config, { fetch, now });
    expect((await client.startSignIn()).ok).toBe(false);
    expect(stamped).toBe(true);
    expect(second).not.toBeNull();
    expect((await second!).ok).toBe(false);
    // The second start was past the pause, so it asked the issuer itself.
    expect(attempts).toBe(2);
  });

  test("a key the cache does not know triggers at most one refetch per sign-in", async () => {
    const { issuer, rec, client } = await setup();
    const keyFetches = () => rec.calls.filter((c) => c.url === issuer.jwksUri).length;
    expect((await signIn(client, issuer)).ok).toBe(true);
    expect(keyFetches()).toBe(1);
    await issuer.rotateSigningKey();
    // Within a minute of the last download the library does not refetch, so
    // a token signed by the new key is refused without another request.
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "signature_invalid" });
    expect(keyFetches()).toBe(1);
    // A minute later an unknown key triggers exactly one refetch.
    setSystemTime(new Date(Date.now() + 61_000));
    expect((await signIn(client, issuer)).ok).toBe(true);
    expect(keyFetches()).toBe(2);
  });

  test("a second key download inside one sign-in is refused without a request", async () => {
    const seen: string[] = [];
    const base: OidcFetch = async (url) => {
      seen.push(url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const jwks = "https://login.microsoftonline.com/" + TENANT + "/discovery/v2.0/keys";
    const limited = limitKeyDownloads(base, jwks);
    expect((await limited(jwks, {})).status).toBe(200);
    await expect(limited(jwks, {})).rejects.toBeDefined();
    // Other addresses are not counted.
    expect((await limited(ISSUER + "/.well-known/openid-configuration", {})).status).toBe(200);
    expect(seen).toEqual([jwks, ISSUER + "/.well-known/openid-configuration"]);
  });

  test("an issuer whose key set lacks the token's key: one download, then a typed refusal", async () => {
    const { issuer, rec } = await setup();
    let jwksAnswers = 0;
    // An issuer whose key set never contains the token's key: the library
    // may refetch once (cache older than a minute); the seam stops there.
    const fetch: OidcFetch = async (url, init) => {
      if (String(url) === issuer.jwksUri) {
        jwksAnswers++;
        return new Response(JSON.stringify({ keys: [] }), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      return rec.fetch(url, init);
    };
    const client = createOidcClient(config, { fetch });
    expect(await signIn(client, issuer)).toEqual({ ok: false, reason: "signature_invalid" });
    expect(jwksAnswers).toBe(1);
  });
});

describe("oidc client: each profile check on its own", () => {
  test("one audience and it is ours", () => {
    expect(checkSingleAudience(CLIENT, CLIENT)).toBeNull();
    expect(checkSingleAudience([CLIENT], CLIENT)).toBeNull();
    expect(checkSingleAudience(OTHER_APP, CLIENT)).toBe("audience_invalid");
    expect(checkSingleAudience([CLIENT, OTHER_APP], CLIENT)).toBe("audience_invalid");
    expect(checkSingleAudience([], CLIENT)).toBe("audience_invalid");
    expect(checkSingleAudience(undefined, CLIENT)).toBe("audience_invalid");
  });

  test("azp, when present, is ours", () => {
    expect(checkAuthorizedParty(undefined, CLIENT)).toBeNull();
    expect(checkAuthorizedParty(CLIENT, CLIENT)).toBeNull();
    expect(checkAuthorizedParty(OTHER_APP, CLIENT)).toBe("azp_invalid");
    expect(checkAuthorizedParty(null, CLIENT)).toBe("azp_invalid");
  });

  test("tid equals the configured tenant and iss embeds it", () => {
    expect(checkTenant(TENANT, ISSUER, TENANT)).toBeNull();
    expect(checkTenant(OTHER_TENANT, ISSUER, TENANT)).toBe("tenant_mismatch");
    expect(checkTenant(undefined, ISSUER, TENANT)).toBe("tenant_mismatch");
    expect(
      checkTenant(TENANT, "https://login.microsoftonline.com/" + OTHER_TENANT + "/v2.0", TENANT),
    ).toBe("tenant_mismatch");
  });

  test("issuer exact", () => {
    expect(checkIssuerExact(ISSUER, ISSUER)).toBeNull();
    expect(checkIssuerExact(ISSUER + "/", ISSUER)).toBe("issuer_mismatch");
    expect(checkIssuerExact(ISSUER.toUpperCase(), ISSUER)).toBe("issuer_mismatch");
    expect(checkIssuerExact(undefined, ISSUER)).toBe("issuer_mismatch");
  });

  test("oid present and a lower-case GUID", () => {
    expect(checkObjectId(TEST_PERSON.oid)).toBeNull();
    expect(checkObjectId(undefined)).toBe("subject_invalid");
    expect(checkObjectId("")).toBe("subject_invalid");
    expect(checkObjectId(TEST_PERSON.oid.toUpperCase())).toBe("subject_invalid");
    expect(checkObjectId("oid:" + TEST_PERSON.oid)).toBe("subject_invalid");
    expect(checkObjectId(42)).toBe("subject_invalid");
  });

  test("expiry and not-before with the explicit clock tolerance", () => {
    const now = 1_800_000_000;
    const t = OIDC_CLOCK_TOLERANCE_SECONDS;
    expect(t).toBe(30);
    const ok = { iat: now, nbf: now, exp: now + 3600 };
    expect(checkTokenTimes(ok, now)).toBeNull();
    expect(checkTokenTimes({ ...ok, exp: now - t + 1 }, now)).toBeNull();
    expect(checkTokenTimes({ ...ok, exp: now - t }, now)).toBe("token_expired");
    expect(checkTokenTimes({ ...ok, nbf: now + t }, now)).toBeNull();
    expect(checkTokenTimes({ ...ok, nbf: now + t + 1 }, now)).toBe("token_not_yet_valid");
    expect(checkTokenTimes({ ...ok, exp: undefined }, now)).toBe("token_invalid");
    expect(checkTokenTimes({ ...ok, iat: "soon" }, now)).toBe("token_invalid");
    expect(checkTokenTimes({ ...ok, nbf: "soon" }, now)).toBe("token_invalid");
  });

  test("nonce bound to this transaction", () => {
    const nonce = "n".repeat(43);
    expect(checkNonce(nonce, nonce)).toBeNull();
    expect(checkNonce("m".repeat(43), nonce)).toBe("nonce_mismatch");
    expect(checkNonce(undefined, nonce)).toBe("nonce_mismatch");
    expect(checkNonce(nonce + "x", nonce)).toBe("nonce_mismatch");
  });

  test("state bound to this transaction", () => {
    const state = "s".repeat(43);
    expect(checkState(state, state)).toBeNull();
    expect(checkState("t".repeat(43), state)).toBe("state_invalid");
    expect(checkState(null, state)).toBe("state_invalid");
    expect(checkState("", state)).toBe("state_invalid");
  });

  test("PKCE S256 always: the stored transaction must hold a proper verifier", () => {
    const good = { state: "s".repeat(43), nonce: "n".repeat(43), codeVerifier: "v".repeat(43) };
    expect(checkLoginTransaction(good)).toBeNull();
    expect(checkLoginTransaction({ ...good, codeVerifier: "v".repeat(42) })).toBe("transaction_invalid");
    expect(checkLoginTransaction({ ...good, codeVerifier: "v".repeat(129) })).toBe("transaction_invalid");
    expect(checkLoginTransaction({ ...good, codeVerifier: "v".repeat(42) + "+" })).toBe("transaction_invalid");
    expect(checkLoginTransaction({ ...good, state: "s" })).toBe("transaction_invalid");
    expect(checkLoginTransaction(undefined)).toBe("transaction_invalid");
    const source = readFileSync(join(import.meta.dir, "oidc-client.ts"), "utf8");
    expect(source).not.toMatch(/["']plain["']/);
    expect(source).not.toContain("nopkce");
  });
});

describe("oidc client: who imports it", () => {
  const backend = resolve(import.meta.dir, "..");

  function reachableFrom(entries: string[]): Set<string> {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const seen = new Set<string>();
    const queue = [...entries];
    while (queue.length > 0) {
      const path = queue.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      for (const entry of transpiler.scanImports(readFileSync(path, "utf8"))) {
        if (!entry.path.startsWith(".")) continue;
        const base = resolve(dirname(path), entry.path);
        const found = [base, base + ".ts", base + ".js", join(base, "index.ts")].find(
          (candidate) => existsSync(candidate) && /\.(ts|js)$/.test(candidate),
        );
        if (found) queue.push(found);
      }
    }
    return seen;
  }

  test("the server imports oidc-client.ts, the sign-in routes module does not, and the client never imports the test issuer", () => {
    const reachable = reachableFrom([join(backend, "index.ts"), join(backend, "server.ts")]);
    expect(reachable.has(join(backend, "services", "oidc-config.ts"))).toBe(true);
    expect(reachable.has(join(backend, "services", "oidc-client.ts"))).toBe(true);
    const fromRoutes = reachableFrom([join(backend, "services", "oidc-routes.ts")]);
    expect(fromRoutes.has(join(backend, "services", "oidc-client.ts"))).toBe(false);
    const fromClient = reachableFrom([join(backend, "services", "oidc-client.ts")]);
    expect(fromClient.has(join(backend, "oidc-test-issuer.ts"))).toBe(false);
  });
});

describe("review R1 fixes", () => {
  const LOOPBACK = "http://127.0.0.1:8765";

  /** A test issuer under another base address; still answered in process
   * through fetch, no port is opened. */
  async function issuerAt(baseUrl: string, devAllowHttp: boolean) {
    const issuer = await createTestIssuer({
      clientId: CLIENT,
      tenantId: TENANT,
      baseUrl,
      redirectUris: [REDIRECT_URI],
      clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
    });
    const calls: string[] = [];
    const fetch: OidcFetch = async (url, init) => {
      calls.push(url);
      if (!url.startsWith(baseUrl + "/")) throw new Error("test tried to reach " + url);
      return issuer.fetch(url, init as RequestInit);
    };
    const client = createOidcClient({ ...config, issuer: issuer.issuer, devAllowHttp }, { fetch });
    return { issuer, client, calls };
  }

  const someTransaction = { state: "s".repeat(43), nonce: "n".repeat(43), codeVerifier: "v".repeat(43) };
  const someCallback = REDIRECT_URI + "?state=" + "s".repeat(43) + "&code=abc";

  test("B1: an http loopback issuer with the development flag signs in", async () => {
    const { issuer, client, calls } = await issuerAt(LOOPBACK, true);
    expect(issuer.issuer).toBe(LOOPBACK + "/" + TENANT + "/v2.0");
    const result = await signIn(client, issuer);
    expect(result.ok && result.identity).toEqual({
      issuer: issuer.issuer,
      subject: "oid:" + TEST_PERSON.oid,
      email: TEST_PERSON.email,
      displayName: TEST_PERSON.name,
      tenantId: TENANT,
    });
    // Discovery, the code exchange and the key download all went over http.
    expect(calls).toEqual([issuer.discoveryUrl, issuer.tokenEndpoint, issuer.jwksUri]);
  });

  test("B1: the same http loopback issuer without the flag is refused with a typed reason", async () => {
    const { client, calls } = await issuerAt(LOOPBACK, false);
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_insecure" });
    expect(await client.completeCallback(someCallback, someTransaction)).toEqual({
      ok: false,
      reason: "issuer_insecure",
    });
    expect(calls).toEqual([]);
  });

  test("B1: a non-loopback http issuer with the flag set by hand is refused by the client itself", async () => {
    for (const base of ["http://issuer.example.test", "http://127.0.0.1.example.test", "http://10.0.0.5"]) {
      const { client, calls } = await issuerAt(base, true);
      expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_insecure" });
      expect(await client.completeCallback(someCallback, someTransaction)).toEqual({
        ok: false,
        reason: "issuer_insecure",
      });
      expect(calls).toEqual([]);
    }
  });

  test("B1: the library is told to allow http only for an http loopback issuer with the flag", async () => {
    const at = (issuer: string, devAllowHttp: boolean) => insecureRequestsAllowed({ issuer, devAllowHttp });
    expect(at(ISSUER, true)).toBe(false);
    expect(at(ISSUER, false)).toBe(false);
    expect(at(LOOPBACK + "/" + TENANT + "/v2.0", true)).toBe(true);
    expect(at("http://localhost:8765/" + TENANT + "/v2.0", true)).toBe(true);
    expect(at("http://[::1]:8765/" + TENANT + "/v2.0", true)).toBe(true);
    expect(at(LOOPBACK + "/" + TENANT + "/v2.0", false)).toBe(false);
    expect(at("http://issuer.example.test/" + TENANT + "/v2.0", true)).toBe(false);
    // An https issuer with the flag set by hand behaves exactly as without it.
    const { issuer, rec } = await setup();
    const client = createOidcClient({ ...config, devAllowHttp: true }, { fetch: rec.fetch });
    expect((await signIn(client, issuer)).ok).toBe(true);
    // The option is built in one place only.
    const source = readFileSync(join(import.meta.dir, "oidc-client.ts"), "utf8");
    expect(source.match(/oauth\.allowInsecureRequests\]/g)?.length).toBe(1);
  });

  test("B2: a token endpoint and a key-set address that differ only in the query do not share the key-download cap", async () => {
    const seen: string[] = [];
    const base: OidcFetch = async (url) => {
      seen.push(url);
      return new Response("{}", { status: 200, headers: { "content-type": "application/json" } });
    };
    const keys = "https://login.microsoftonline.com/" + TENANT + "/oauth2/v2.0/token?keys=1";
    const token = "https://login.microsoftonline.com/" + TENANT + "/oauth2/v2.0/token";
    const limited = limitKeyDownloads(base, keys);
    expect((await limited(token, {})).status).toBe(200);
    expect((await limited(token + "?other=1", {})).status).toBe(200);
    expect((await limited(keys, {})).status).toBe(200);
    await expect(limited(keys, {})).rejects.toBeDefined();
    expect(seen).toEqual([token, token + "?other=1", keys]);

    // End to end: discovery names such a pair; the sign-in succeeds.
    const { issuer, rec } = await setup();
    const keysAddress = issuer.tokenEndpoint + "?keys=1";
    const fetch: OidcFetch = async (url, init) => {
      if (url === issuer.discoveryUrl) {
        const doc = await (await rec.fetch(url, init)).json();
        doc.jwks_uri = keysAddress;
        return new Response(JSON.stringify(doc), {
          status: 200,
          headers: { "content-type": "application/json" },
        });
      }
      if (url === keysAddress) return rec.fetch(issuer.jwksUri, init);
      return rec.fetch(url, init);
    };
    const client = createOidcClient(config, { fetch });
    expect((await signIn(client, issuer)).ok).toBe(true);
  });

  test("B3: a body of endless empty chunks ends within the deadline with a typed failure", async () => {
    const endlessEmpty: OidcFetch = async () =>
      new Response(
        new ReadableStream({
          pull(controller) {
            controller.enqueue(new Uint8Array(0));
          },
        }),
        { status: 200, headers: { "content-type": "application/json" } },
      );
    const client = createOidcClient(config, { fetch: endlessEmpty, requestTimeoutMs: 300 });
    const started = Date.now();
    expect(await client.startSignIn()).toEqual({ ok: false, reason: "issuer_timeout" });
    expect(Date.now() - started).toBeLessThan(300);
  });
});

describe("slice O5b: the issuer's sign-out address", () => {
  test("signOutUrl answers end_session_endpoint with post_logout_redirect_uri, and null when discovery names none or another origin", async () => {
    const { issuer, client } = await setup();
    const back = ORIGIN + "/auth/signed-out";
    const url = new URL((await client.signOutUrl(back))!);
    expect(url.origin + url.pathname).toBe(issuer.endSessionEndpoint);
    expect([...url.searchParams.keys()]).toEqual(["post_logout_redirect_uri"]);
    expect(url.searchParams.get("post_logout_redirect_uri")).toBe(back);

    // Discovery edited on the way: no address, or one on another origin.
    for (const endSession of [undefined, "https://elsewhere.example.test/logout"]) {
      const edited: OidcFetch = async (target, init) => {
        const answer = await issuer.fetch(target, init as RequestInit);
        if (String(target) !== issuer.discoveryUrl) return answer;
        const document = await answer.json();
        if (endSession === undefined) delete document.end_session_endpoint;
        else document.end_session_endpoint = endSession;
        return Response.json(document);
      };
      const other = createOidcClient(config, { fetch: edited });
      expect(await other.signOutUrl(back)).toBeNull();
    }
    // An issuer that cannot be reached: null, no throw.
    const silent = createOidcClient(config, {
      fetch: async () => {
        throw new Error("offline");
      },
    });
    expect(await silent.signOutUrl(back)).toBeNull();
  });
});
