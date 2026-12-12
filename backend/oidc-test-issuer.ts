// A pretend Microsoft Entra ID issuer for tests (company sign-in plan, slice
// O1; docs/plans/2026-12-12-company-sign-in-oidc-design.md section 11).
//
// TEST-ONLY CODE. It ships in the tree so later slices' tests can talk to an
// Entra-shaped OpenID Connect issuer without a tenant or a network, but the
// running server must never reach it: nothing under backend/server.ts or
// backend/index.ts may import this file (backend/oidc-test-issuer.test.ts
// fails if anything does), it has no route, and it opens no port. It answers
// through a fetch function, which oauth4webapi's customFetch option accepts
// (slice O2).
//
// Keys are generated in memory with WebCrypto when a test asks for them; no
// key or certificate file is committed. The only dependencies are WebCrypto
// and node:crypto.

import { createHash, randomBytes, randomUUID } from "node:crypto";

// ── small encoders ────────────────────────────────────────────────────────

export function base64url(bytes: Uint8Array | ArrayBuffer): string {
  return Buffer.from(bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes))
    .toString("base64url");
}

function base64urlJson(value: unknown): string {
  return Buffer.from(JSON.stringify(value), "utf8").toString("base64url");
}

function decodeJsonSegment(segment: string): Record<string, unknown> | null {
  try {
    const value = JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
    return value && typeof value === "object" && !Array.isArray(value)
      ? (value as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sha256(bytes: Uint8Array | string): Buffer {
  return createHash("sha256").update(bytes).digest();
}

/** x5t#S256: the base64url SHA-256 thumbprint of a certificate's DER bytes. */
export function certificateThumbprintS256(der: Uint8Array): string {
  return sha256(der).toString("base64url");
}

/** PKCE S256 challenge of a code verifier (RFC 7636 section 4.2). */
export function pkceChallengeS256(verifier: string): string {
  return sha256(Buffer.from(verifier, "ascii")).toString("base64url");
}

function pem(label: string, der: Uint8Array): string {
  const body = Buffer.from(der).toString("base64").replace(/(.{64})/g, "$1\n");
  return `-----BEGIN ${label}-----\n${body.replace(/\n$/, "")}\n-----END ${label}-----\n`;
}

// ── a minimal DER writer, enough for one self-signed X.509 certificate ────

function derLength(length: number): number[] {
  if (length < 0x80) return [length];
  const bytes: number[] = [];
  for (let rest = length; rest > 0; rest = Math.floor(rest / 256))
    bytes.unshift(rest & 0xff);
  return [0x80 | bytes.length, ...bytes];
}

function der(tag: number, ...parts: Uint8Array[]): Uint8Array {
  const body = Buffer.concat(parts);
  return Buffer.concat([Buffer.from([tag, ...derLength(body.length)]), body]);
}

const derSequence = (...parts: Uint8Array[]) => der(0x30, ...parts);
const derSet = (...parts: Uint8Array[]) => der(0x31, ...parts);
const derNull = () => Buffer.from([0x05, 0x00]);

function derInteger(value: Uint8Array): Uint8Array {
  let bytes = Buffer.from(value);
  while (bytes.length > 1 && bytes[0] === 0 && bytes[1] < 0x80) bytes = bytes.subarray(1);
  if (bytes[0] >= 0x80) bytes = Buffer.concat([Buffer.from([0]), bytes]);
  return der(0x02, bytes);
}

function derOid(dotted: string): Uint8Array {
  const [first, second, ...rest] = dotted.split(".").map(Number);
  const bytes = [first * 40 + second];
  for (const arc of rest) {
    const chunk = [arc & 0x7f];
    for (let value = arc >>> 7; value > 0; value >>>= 7) chunk.unshift(0x80 | (value & 0x7f));
    bytes.push(...chunk);
  }
  return der(0x06, Buffer.from(bytes));
}

function derUtcTime(date: Date): Uint8Array {
  const two = (n: number) => String(n).padStart(2, "0");
  const text =
    two(date.getUTCFullYear() % 100) +
    two(date.getUTCMonth() + 1) +
    two(date.getUTCDate()) +
    two(date.getUTCHours()) +
    two(date.getUTCMinutes()) +
    two(date.getUTCSeconds()) +
    "Z";
  return der(0x17, Buffer.from(text, "ascii"));
}

function derName(commonName: string): Uint8Array {
  return derSequence(
    derSet(derSequence(derOid("2.5.4.3"), der(0x0c, Buffer.from(commonName, "utf8")))),
  );
}

const SHA256_WITH_RSA = "1.2.840.113549.1.1.11";

// ── the client credential DeckTerm would hold (key + certificate) ─────────

export type TestClientCredential = {
  /** PKCS#8 PEM ("BEGIN PRIVATE KEY"), for a test that writes a key file. */
  privateKeyPem: string;
  /** The self-signed certificate ("BEGIN CERTIFICATE"). */
  certificatePem: string;
  certificateDer: Uint8Array;
  /** x5t#S256 of the certificate. */
  thumbprintS256: string;
  /** RSA-PSS SHA-256 keys for signing and checking client assertions. */
  signingKey: CryptoKey;
  publicKey: CryptoKey;
};

/** A fresh RSA key and a self-signed certificate for it, made in memory. */
export async function createTestClientCredential(
  options: { commonName?: string; modulusLength?: number } = {},
): Promise<TestClientCredential> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: options.modulusLength ?? 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const pkcs8 = new Uint8Array(await crypto.subtle.exportKey("pkcs8", pair.privateKey));
  const spki = new Uint8Array(await crypto.subtle.exportKey("spki", pair.publicKey));
  const now = Date.now();
  const name = derName(options.commonName ?? "DeckTerm sign-in (test)");
  const algorithm = derSequence(derOid(SHA256_WITH_RSA), derNull());
  const tbs = derSequence(
    der(0xa0, derInteger(Buffer.from([2]))),
    derInteger(randomBytes(12)),
    algorithm,
    name,
    derSequence(derUtcTime(new Date(now - 86_400_000)), derUtcTime(new Date(now + 365 * 86_400_000))),
    name,
    spki,
  );
  const signature = new Uint8Array(
    await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, tbs as Uint8Array<ArrayBuffer>),
  );
  const certificateDer = derSequence(
    tbs,
    algorithm,
    der(0x03, Buffer.concat([Buffer.from([0]), signature])),
  );
  const signingKey = await crypto.subtle.importKey(
    "pkcs8",
    pkcs8,
    { name: "RSA-PSS", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const publicKey = await crypto.subtle.importKey(
    "spki",
    spki,
    { name: "RSA-PSS", hash: "SHA-256" },
    true,
    ["verify"],
  );
  return {
    privateKeyPem: pem("PRIVATE KEY", pkcs8),
    certificatePem: pem("CERTIFICATE", certificateDer),
    certificateDer: new Uint8Array(certificateDer),
    thumbprintS256: certificateThumbprintS256(certificateDer),
    signingKey,
    publicKey,
  };
}

export type ClientAssertionOptions = {
  clientId: string;
  /** The token endpoint the assertion is meant for. */
  audience: string;
  /** Overrides for the header (alg, typ, x5t#S256) and the claims. */
  header?: Record<string, unknown>;
  claims?: Record<string, unknown>;
  lifetimeSeconds?: number;
  nowSeconds?: number;
};

/** Signs a certificate client assertion (private_key_jwt) the way Microsoft
 * describes it: PS256, x5t#S256 of the certificate, aud = token endpoint,
 * iss = sub = client id, jti, nbf, exp, iat. Tests use it to talk to the
 * issuer directly; DeckTerm's own client (slice O2) builds its assertion
 * with oauth4webapi. */
export async function signTestClientAssertion(
  credential: Pick<TestClientCredential, "signingKey" | "thumbprintS256">,
  options: ClientAssertionOptions,
): Promise<string> {
  const now = options.nowSeconds ?? Math.floor(Date.now() / 1000);
  const header = {
    alg: "PS256",
    typ: "JWT",
    "x5t#S256": credential.thumbprintS256,
    ...options.header,
  };
  const claims = {
    aud: options.audience,
    iss: options.clientId,
    sub: options.clientId,
    jti: randomUUID(),
    nbf: now,
    iat: now,
    exp: now + (options.lifetimeSeconds ?? 300),
    ...options.claims,
  };
  const input = `${base64urlJson(header)}.${base64urlJson(claims)}`;
  const signature = await crypto.subtle.sign(
    { name: "RSA-PSS", saltLength: 32 },
    credential.signingKey,
    Buffer.from(input, "ascii"),
  );
  return `${input}.${base64url(signature)}`;
}

// ── the issuer ─────────────────────────────────────────────────────────────

export type TestPerson = {
  /** Entra object ID (a GUID). */
  oid: string;
  name: string;
  /** preferred_username: display only, never an identity key. */
  email: string;
};

/** Ways to make the next ID tokens wrong, one knob per negative test. */
export type TestIssuerKnobs = {
  /** tid (and, unless issuer is set, the tenant inside iss). */
  tenantId?: string;
  /** iss of the ID token, verbatim. */
  issuer?: string;
  /** issuer in the discovery document, verbatim. */
  discoveryIssuer?: string;
  /** aud: one value or several. */
  audience?: string | string[];
  azp?: string;
  /** Seconds from now; negative makes an expired token. Default 3600. */
  expiresInSeconds?: number;
  /** Seconds from now for nbf; positive makes a token not yet valid. */
  notBeforeInSeconds?: number;
  /** "none" makes an unsigned token. */
  alg?: "RS256" | "none";
  /** Sign with a key the JWKS does not publish (same kid). */
  signWithUnknownKey?: boolean;
  omitOid?: boolean;
  /** Answer the next code with this ID token instead of a new one. */
  replayIdToken?: string;
  /** Make the token endpoint fail with this answer. */
  tokenError?: { status: number; error: string; description?: string };
};

export type TestIssuerOptions = {
  clientId: string;
  /** The registered redirect URIs (exact match). */
  redirectUris: string[];
  /** The registered client certificate. */
  clientCertificate: { der: Uint8Array; publicKey: CryptoKey };
  /** Default: a random GUID. */
  tenantId?: string;
  /** Where the issuer pretends to live. Default: Entra's
   * https://login.microsoftonline.com. A loopback http address stands in
   * for the development rehearsal; requests still arrive through fetch, no
   * port is opened. */
  baseUrl?: string;
  /** Default: Date.now. */
  now?: () => number;
};

export type RecordedAssertion = {
  header: Record<string, unknown>;
  claims: Record<string, unknown>;
};

export type TestIssuer = {
  readonly issuer: string;
  readonly tenantId: string;
  readonly discoveryUrl: string;
  readonly authorizationEndpoint: string;
  readonly tokenEndpoint: string;
  readonly jwksUri: string;
  readonly endSessionEndpoint: string;
  /** Answers every request in process; anything else is a 404. */
  fetch(input: string | URL | Request, init?: RequestInit): Promise<Response>;
  /** The person the next authorization step signs in. */
  signInAs(person: TestPerson): void;
  /** Merge knobs for the following answers; resetKnobs() clears them. */
  setKnobs(knobs: TestIssuerKnobs): void;
  resetKnobs(): void;
  /** A new signing key; keepOld also keeps the old one in the JWKS. */
  rotateSigningKey(options?: { keepOld?: boolean }): Promise<void>;
  readonly issuedIdTokens: readonly string[];
  readonly clientAssertions: readonly RecordedAssertion[];
  readonly requests: readonly { method: string; url: string }[];
};

type SigningKey = { kid: string; privateKey: CryptoKey; jwk: JsonWebKey };

type PendingCode = {
  clientId: string;
  redirectUri: string;
  codeChallenge: string;
  nonce: string | null;
  person: TestPerson;
  expiresAtMs: number;
  used: boolean;
};

const ENTRA_HOST = "https://login.microsoftonline.com";
const ASSERTION_TYPE = "urn:ietf:params:oauth:client-assertion-type:jwt-bearer";
const CODE_LIFETIME_MS = 10 * 60 * 1000;
const MAX_ASSERTION_LIFETIME_SECONDS = 10 * 60;
const CLOCK_SKEW_SECONDS = 30;

async function newSigningKey(): Promise<SigningKey> {
  const pair = (await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  )) as CryptoKeyPair;
  const exported = await crypto.subtle.exportKey("jwk", pair.publicKey);
  const kid = base64url(randomBytes(12));
  return {
    kid,
    privateKey: pair.privateKey,
    jwk: { kty: "RSA", use: "sig", kid, n: exported.n, e: exported.e } as JsonWebKey,
  };
}

function json(status: number, body: unknown, headers: Record<string, string> = {}): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json; charset=utf-8", "cache-control": "no-store", ...headers },
  });
}

function tokenError(status: number, error: string, description: string): Response {
  return json(status, { error, error_description: description });
}

/** Default test person (a fixed, made-up object ID). */
export const TEST_PERSON: TestPerson = {
  oid: "00000000-0000-4000-8000-0000000000a1",
  name: "Test Person",
  email: "test.person@example.test",
};

export async function createTestIssuer(options: TestIssuerOptions): Promise<TestIssuer> {
  const tenantId = options.tenantId ?? randomUUID();
  const now = options.now ?? (() => Date.now());
  const host = options.baseUrl ?? ENTRA_HOST;
  const issuer = `${host}/${tenantId}/v2.0`;
  const base = `${host}/${tenantId}`;
  const endpoints = {
    discoveryUrl: `${issuer}/.well-known/openid-configuration`,
    authorizationEndpoint: `${base}/oauth2/v2.0/authorize`,
    tokenEndpoint: `${base}/oauth2/v2.0/token`,
    jwksUri: `${base}/discovery/v2.0/keys`,
    endSessionEndpoint: `${base}/oauth2/v2.0/logout`,
  };
  const registeredThumbprint = certificateThumbprintS256(options.clientCertificate.der);
  let published: SigningKey[] = [await newSigningKey()];
  let unknownKey: SigningKey | null = null;
  let person: TestPerson = TEST_PERSON;
  let knobs: TestIssuerKnobs = {};
  const codes = new Map<string, PendingCode>();
  const seenJti = new Set<string>();
  const issuedIdTokens: string[] = [];
  const clientAssertions: RecordedAssertion[] = [];
  const requests: { method: string; url: string }[] = [];

  function discovery(): Response {
    return json(200, {
      issuer: knobs.discoveryIssuer ?? issuer,
      authorization_endpoint: endpoints.authorizationEndpoint,
      token_endpoint: endpoints.tokenEndpoint,
      jwks_uri: endpoints.jwksUri,
      end_session_endpoint: endpoints.endSessionEndpoint,
      response_types_supported: ["code", "id_token", "code id_token", "id_token token"],
      response_modes_supported: ["query", "fragment", "form_post"],
      subject_types_supported: ["pairwise"],
      id_token_signing_alg_values_supported: ["RS256"],
      token_endpoint_auth_methods_supported: ["client_secret_post", "private_key_jwt", "client_secret_basic"],
      scopes_supported: ["openid", "profile", "email", "offline_access"],
      claims_supported: [
        "sub", "iss", "aud", "exp", "iat", "nbf", "nonce", "name",
        "preferred_username", "oid", "tid", "ver", "azp",
      ],
      request_uri_parameter_supported: false,
      frontchannel_logout_supported: true,
      http_logout_supported: true,
      tenant_region_scope: "EU",
      cloud_instance_name: "microsoftonline.com",
    });
  }

  function authorize(url: URL): Response {
    const p = url.searchParams;
    const redirectUri = p.get("redirect_uri") || "";
    // Like Entra: an unknown client or redirect URI is an error page, never a
    // redirect to an address nobody registered.
    if (p.get("client_id") !== options.clientId || !options.redirectUris.includes(redirectUri)) {
      return json(400, { error: "invalid_request", error_description: "unknown client or redirect URI" });
    }
    const back = new URL(redirectUri);
    const state = p.get("state");
    if (state !== null) back.searchParams.set("state", state);
    const refuse = (error: string, description: string) => {
      back.searchParams.set("error", error);
      back.searchParams.set("error_description", description);
      return new Response(null, { status: 302, headers: { location: back.toString() } });
    };
    if (p.get("response_type") !== "code") return refuse("unsupported_response_type", "only code");
    const mode = p.get("response_mode");
    if (mode !== null && mode !== "query") return refuse("invalid_request", "only response_mode=query");
    if (!(p.get("scope") || "").split(" ").includes("openid")) return refuse("invalid_scope", "openid is required");
    const challenge = p.get("code_challenge") || "";
    if (p.get("code_challenge_method") !== "S256" || !/^[A-Za-z0-9_-]{43}$/.test(challenge)) {
      return refuse("invalid_request", "PKCE with S256 is required");
    }
    const code = base64url(randomBytes(32));
    codes.set(code, {
      clientId: options.clientId,
      redirectUri,
      codeChallenge: challenge,
      nonce: p.get("nonce"),
      person,
      expiresAtMs: now() + CODE_LIFETIME_MS,
      used: false,
    });
    back.searchParams.set("code", code);
    return new Response(null, { status: 302, headers: { location: back.toString() } });
  }

  async function checkClientAssertion(form: URLSearchParams): Promise<string | null> {
    if (form.get("client_assertion_type") !== ASSERTION_TYPE) return "a certificate client assertion is required";
    const assertion = form.get("client_assertion") || "";
    const parts = assertion.split(".");
    if (parts.length !== 3) return "the client assertion is not a signed JWT";
    const header = decodeJsonSegment(parts[0]);
    const claims = decodeJsonSegment(parts[1]);
    if (!header || !claims) return "the client assertion is not a signed JWT";
    clientAssertions.push({ header, claims });
    if (header.alg !== "PS256") return "the client assertion must use PS256";
    if (header.typ !== "JWT") return "the client assertion must have typ JWT";
    if (header["x5t#S256"] !== registeredThumbprint) {
      return "the certificate thumbprint is not registered for this application";
    }
    const verified = await crypto.subtle.verify(
      { name: "RSA-PSS", saltLength: 32 },
      options.clientCertificate.publicKey,
      Buffer.from(parts[2], "base64url"),
      Buffer.from(`${parts[0]}.${parts[1]}`, "ascii"),
    );
    if (!verified) return "the client assertion signature is invalid";
    const nowSeconds = Math.floor(now() / 1000);
    if (claims.aud !== endpoints.tokenEndpoint) return "the client assertion audience must be the token endpoint";
    if (claims.iss !== options.clientId || claims.sub !== options.clientId) {
      return "the client assertion iss and sub must be the client id";
    }
    const formClientId = form.get("client_id");
    if (formClientId !== null && formClientId !== options.clientId) return "client_id does not match";
    if (typeof claims.exp !== "number" || claims.exp <= nowSeconds - CLOCK_SKEW_SECONDS) {
      return "the client assertion has expired";
    }
    if (claims.exp > nowSeconds + MAX_ASSERTION_LIFETIME_SECONDS + CLOCK_SKEW_SECONDS) {
      return "the client assertion lives longer than ten minutes";
    }
    if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + CLOCK_SKEW_SECONDS) {
      return "the client assertion is not valid yet";
    }
    if (typeof claims.jti !== "string" || claims.jti.length === 0) return "the client assertion has no jti";
    if (seenJti.has(claims.jti)) return "the client assertion was already used";
    seenJti.add(claims.jti);
    return null;
  }

  async function idToken(pending: PendingCode): Promise<string> {
    const nowSeconds = Math.floor(now() / 1000);
    const tid = knobs.tenantId ?? tenantId;
    const claims: Record<string, unknown> = {
      aud: knobs.audience ?? options.clientId,
      iss: knobs.issuer ?? `${host}/${tid}/v2.0`,
      iat: nowSeconds,
      nbf: nowSeconds + (knobs.notBeforeInSeconds ?? 0),
      exp: nowSeconds + (knobs.expiresInSeconds ?? 3600),
      // Entra's sub is pairwise: one value per application.
      sub: sha256(`${pending.person.oid}:${options.clientId}`).toString("base64url").slice(0, 43),
      tid,
      name: pending.person.name,
      preferred_username: pending.person.email,
      ver: "2.0",
    };
    if (!knobs.omitOid) claims.oid = pending.person.oid;
    if (pending.nonce !== null) claims.nonce = pending.nonce;
    if (knobs.azp !== undefined) claims.azp = knobs.azp;
    const key = knobs.signWithUnknownKey
      ? (unknownKey ??= { ...(await newSigningKey()), kid: published[0].kid })
      : published[0];
    const alg = knobs.alg ?? "RS256";
    const header = alg === "none" ? { alg: "none", typ: "JWT" } : { alg, typ: "JWT", kid: key.kid };
    const input = `${base64urlJson(header)}.${base64urlJson(claims)}`;
    if (alg === "none") return `${input}.`;
    const signature = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", key.privateKey, Buffer.from(input, "ascii"));
    return `${input}.${base64url(signature)}`;
  }

  async function token(request: Request): Promise<Response> {
    if (knobs.tokenError) {
      const e = knobs.tokenError;
      return tokenError(e.status, e.error, e.description ?? "test issuer error");
    }
    const form = new URLSearchParams(await request.text());
    if (form.get("grant_type") !== "authorization_code") {
      return tokenError(400, "unsupported_grant_type", "only authorization_code");
    }
    const clientProblem = await checkClientAssertion(form);
    if (clientProblem) return tokenError(401, "invalid_client", clientProblem);
    const pending = codes.get(form.get("code") || "");
    if (!pending) return tokenError(400, "invalid_grant", "unknown authorization code");
    // Single use: a code is spent on its first presentation, right or wrong.
    const firstUse = !pending.used;
    pending.used = true;
    if (!firstUse) return tokenError(400, "invalid_grant", "the authorization code was already redeemed");
    if (now() > pending.expiresAtMs) return tokenError(400, "invalid_grant", "the authorization code has expired");
    if (form.get("redirect_uri") !== pending.redirectUri) {
      return tokenError(400, "invalid_grant", "redirect_uri does not match the authorization request");
    }
    const verifier = form.get("code_verifier") || "";
    if (!/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) || pkceChallengeS256(verifier) !== pending.codeChallenge) {
      return tokenError(400, "invalid_grant", "the code_verifier does not match the code_challenge");
    }
    const id_token = knobs.replayIdToken ?? (await idToken(pending));
    issuedIdTokens.push(id_token);
    return json(200, {
      token_type: "Bearer",
      scope: "openid profile",
      expires_in: 3600,
      access_token: base64url(randomBytes(32)),
      id_token,
    });
  }

  async function answer(input: string | URL | Request, init?: RequestInit): Promise<Response> {
    const request = new Request(input, init);
    const url = new URL(request.url);
    requests.push({ method: request.method, url: `${url.origin}${url.pathname}` });
    const path = `${url.origin}${url.pathname}`;
    if (request.method === "GET" && path === endpoints.discoveryUrl) return discovery();
    if (request.method === "GET" && path === endpoints.jwksUri) {
      return json(200, { keys: published.map((key) => key.jwk) });
    }
    if (request.method === "GET" && path === endpoints.authorizationEndpoint) return authorize(url);
    if (request.method === "POST" && path === endpoints.tokenEndpoint) return token(request);
    return json(404, { error: "not_found" });
  }

  return {
    issuer,
    tenantId,
    ...endpoints,
    fetch: answer,
    signInAs(next) {
      person = next;
    },
    setKnobs(next) {
      knobs = { ...knobs, ...next };
    },
    resetKnobs() {
      knobs = {};
    },
    async rotateSigningKey({ keepOld = false } = {}) {
      const fresh = await newSigningKey();
      published = keepOld ? [fresh, ...published] : [fresh];
      unknownKey = null;
    },
    issuedIdTokens,
    clientAssertions,
    requests,
  };
}
