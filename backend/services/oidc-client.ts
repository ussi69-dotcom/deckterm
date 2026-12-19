// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O2: the
// OIDC client core with the certificate credential
// (docs/plans/2026-12-12-company-sign-in-oidc-design.md sections 5.2, 6.1,
// 6.2, 8 and 10; docs/plans/2026-12-12-company-sign-in-oidc.md, 12.2).
//
// Two operations, both on top of oauth4webapi:
//   startSignIn()     -> the address the browser is sent to, plus the values
//                        (state, nonce, PKCE verifier) the caller stores in
//                        its login transaction;
//   completeCallback() -> the callback address plus that stored transaction
//                        become a small, verified description of the person:
//                        { issuer, subject: "oid:<value>", email,
//                          displayName, tenantId } and nothing else.
//
// Everything expected (issuer, tenant, client id, redirect address) comes
// from the validated configuration (oidc-config.ts), never from a token.
// DeckTerm proves its own identity to the token endpoint with a certificate
// assertion (private_key_jwt, PS256, x5t#S256); there is no client secret.
//
// Failures: neither operation throws. Every refusal is { ok: false, reason }
// with a reason from OIDC_FAILURE_REASONS. The library's errors carry the
// response body, claims and parameters in their cause; this module reads only
// their code and claim name to pick a reason and never passes an error, a
// message or a value on. It logs nothing.
//
// Network: every request goes through one fetch seam with a per-request
// timeout and a response-size bound. Discovery is cached for a bounded time.
// Keys: see completeCallback (library cache plus one cap added here).
//
// backend/server.ts makes one client at start-up and hands it to the sign-in
// routes (slice O5b); the routes module itself does not import this file
// (backend/services/oidc-client.test.ts checks).

import * as oauth from "oauth4webapi";
import type { OidcConfig } from "./oidc-config";
import { sameSecret } from "./same-secret";
import { isLoopbackBindHost } from "../startup-config";

// ── fixed values ──────────────────────────────────────────────────────────

/** Seconds of clock difference accepted on exp and nbf. 30 s is
 * oauth4webapi's own default, set explicitly here: servers that keep time
 * with NTP differ by far less, while 30 s is tiny next to a one-hour ID token
 * and the ten-minute login transaction (design I4). */
export const OIDC_CLOCK_TOLERANCE_SECONDS = 30;

/** Lifetime of the certificate client assertion. Microsoft's certificate
 * credential guidance and design section 8 allow 5 to 10 minutes; 5 is the
 * shorter end (the library's own default is 60 s). */
export const OIDC_CLIENT_ASSERTION_LIFETIME_SECONDS = 300;

/** One request to the issuer may take this long, body included. A sign-in
 * makes at most three requests (discovery, token, one key download), so a
 * silent issuer fails it within three times this. */
export const OIDC_REQUEST_TIMEOUT_MS = 8_000;

/** Largest answer read from the issuer. Entra's discovery document and key
 * set are a few kilobytes; a token answer is well under 16 KiB. */
export const OIDC_MAX_RESPONSE_BYTES = 256 * 1024;

/** How long discovered issuer metadata is reused before it is fetched again. */
export const OIDC_DISCOVERY_TTL_MS = 60 * 60 * 1000;

/** After a failed discovery the same failure is answered, without a new
 * request to the issuer, for this long: sign-ins that arrive while the
 * issuer fails do not each send it another request. */
export const OIDC_DISCOVERY_RETRY_AFTER_MS = 10_000;

/** design 5.2 step 1: oid needs the profile scope. */
export const OIDC_SCOPE = "openid profile";

/** A body that yields this many empty chunks in a row is given up on as a
 * stalled answer (issuer_timeout): no data is arriving, which is what a
 * timeout reports; the size bound is not involved (nothing was read). */
const MAX_EMPTY_CHUNKS_IN_A_ROW = 16;

/** At most this many key-set downloads inside one completeCallback. */
const MAX_KEY_DOWNLOADS_PER_SIGN_IN = 1;
const MAX_DISPLAY_LENGTH = 256;

export const OIDC_FAILURE_REASONS = [
  /** The stored login transaction is not one this module made. */
  "transaction_invalid",
  /** The callback is not our redirect address, has no code, or is malformed. */
  "callback_invalid",
  /** state missing or not this transaction's. */
  "state_invalid",
  /** The issuer answered the authorization step with an error. */
  "authorization_denied",
  /** Discovery answer unusable (status, JSON, endpoints). */
  "discovery_failed",
  /** Discovery issuer or ID token iss differs from the configured issuer. */
  "issuer_mismatch",
  /** A request to the issuer did not finish in time. */
  "issuer_timeout",
  /** A request to the issuer could not be made. */
  "issuer_unreachable",
  /** An answer from the issuer was larger than the bound. */
  "response_too_large",
  /** The token endpoint answered with an error. */
  "token_request_failed",
  /** The ID token is malformed, unsigned, uses another alg, or lacks claims. */
  "token_invalid",
  /** The ID token's signature does not verify with the issuer's keys. */
  "signature_invalid",
  /** aud is not exactly one value equal to the client id. */
  "audience_invalid",
  /** azp is present and not the client id. */
  "azp_invalid",
  /** tid is not the configured tenant, or iss does not embed it. */
  "tenant_mismatch",
  /** exp has passed (beyond the clock tolerance). */
  "token_expired",
  /** nbf is in the future (beyond the clock tolerance). */
  "token_not_yet_valid",
  /** nonce is not this transaction's. */
  "nonce_mismatch",
  /** oid missing or not a lower-case GUID. */
  "subject_invalid",
  /** The issuer is not https, and plain http is not allowed for it (only a
   * loopback issuer in development, with DECKTERM_OIDC_DEV_ALLOW_HTTP). */
  "issuer_insecure",
  /** Anything this module did not expect. */
  "internal_error",
] as const;

export type OidcFailureReason = (typeof OIDC_FAILURE_REASONS)[number];
export type OidcFailure = Readonly<{ ok: false; reason: OidcFailureReason }>;

/** What a verified sign-in yields; nothing else leaves this module. */
export type OidcIdentity = Readonly<{
  /** The configured issuer (not read from the token). */
  issuer: string;
  /** "oid:" + Entra object ID (design 6.1: the claim kind is in the key). */
  subject: string;
  /** Display only, never a lookup key. */
  email: string | null;
  displayName: string | null;
  /** The configured tenant (not read from the token). */
  tenantId: string;
}>;

/** What the caller stores for one sign-in (slice O3's transaction row). */
export type OidcLoginTransaction = Readonly<{
  state: string;
  nonce: string;
  codeVerifier: string;
}>;

export type OidcStartResult =
  | Readonly<{ ok: true; authorizationUrl: string; transaction: OidcLoginTransaction }>
  | OidcFailure;
export type OidcCallbackResult = Readonly<{ ok: true; identity: OidcIdentity }> | OidcFailure;

/** The fetch seam: the shape oauth4webapi's customFetch calls. */
export type OidcFetch = (url: string, init: RequestInit) => Promise<Response>;

export type OidcClientConfig = Pick<
  OidcConfig,
  "issuer" | "tenantId" | "clientId" | "redirectUri" | "credential" | "devAllowHttp"
>;

/**
 * True only when the configuration allows plain http (slice O1 sets
 * devAllowHttp only in development or test, for a loopback issuer, with
 * DECKTERM_OIDC_DEV_ALLOW_HTTP=1) AND the issuer is http on a loopback host.
 * Only then is oauth4webapi told to allow http requests; checked here again
 * so a hand-made configuration cannot widen it.
 */
export function insecureRequestsAllowed(
  config: Pick<OidcClientConfig, "issuer" | "devAllowHttp">,
): boolean {
  if (config.devAllowHttp !== true) return false;
  let url: URL;
  try {
    url = new URL(config.issuer);
  } catch {
    return false;
  }
  return url.protocol === "http:" && isLoopbackBindHost(url.hostname);
}

export type OidcClientOptions = {
  /** Default: the global fetch. Tests pass the test issuer's fetch. */
  fetch?: OidcFetch;
  requestTimeoutMs?: number;
  maxResponseBytes?: number;
  discoveryTtlMs?: number;
  /** Default: OIDC_DISCOVERY_RETRY_AFTER_MS. */
  discoveryRetryAfterMs?: number;
  /** Milliseconds since the epoch. Default: Date.now. */
  now?: () => number;
};

export type OidcClient = {
  startSignIn(): Promise<OidcStartResult>;
  completeCallback(
    callback: URL | string,
    transaction: OidcLoginTransaction,
  ): Promise<OidcCallbackResult>;
  /** The issuer's sign-out address (design 5.5), or null. */
  signOutUrl(postLogoutRedirectUri: string): Promise<string | null>;
};

function fail(reason: OidcFailureReason): OidcFailure {
  return Object.freeze({ ok: false as const, reason });
}

// ── the profile checks (design 5.2 step 5), one small function each ──────
// Each returns null when the value passes, otherwise the refusal reason.

const LOWER_CASE_GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
/** state and nonce as generated here: 32 random bytes, base64url. */
const RANDOM_VALUE = /^[A-Za-z0-9_-]{43,128}$/;
/** RFC 7636 section 4.1: 43 to 128 unreserved characters. */
const CODE_VERIFIER = /^[A-Za-z0-9._~-]{43,128}$/;

/** aud must be exactly one value, equal to the client id; a one-element
 * list is accepted. Stricter than the library, which accepts several
 * audiences when azp names us. */
export function checkSingleAudience(aud: unknown, clientId: string): OidcFailureReason | null {
  const values = Array.isArray(aud) ? aud : [aud];
  return values.length === 1 && values[0] === clientId ? null : "audience_invalid";
}

/** azp, when present, must be the client id (the library checks it only
 * with several audiences). */
export function checkAuthorizedParty(azp: unknown, clientId: string): OidcFailureReason | null {
  return azp === undefined || azp === clientId ? null : "azp_invalid";
}

/** iss must be the configured issuer, character for character. */
export function checkIssuerExact(iss: unknown, expectedIssuer: string): OidcFailureReason | null {
  return iss === expectedIssuer ? null : "issuer_mismatch";
}

/** tid must be the configured tenant, and iss must embed that same tid
 * (Entra: https://login.microsoftonline.com/{tid}/v2.0). */
export function checkTenant(
  tid: unknown,
  iss: unknown,
  expectedTenantId: string,
): OidcFailureReason | null {
  if (tid !== expectedTenantId) return "tenant_mismatch";
  if (typeof iss !== "string" || !iss.endsWith("/" + expectedTenantId + "/v2.0")) {
    return "tenant_mismatch";
  }
  return null;
}

/** oid must be present and a lower-case GUID (the form Entra issues). */
export function checkObjectId(oid: unknown): OidcFailureReason | null {
  return typeof oid === "string" && LOWER_CASE_GUID.test(oid) ? null : "subject_invalid";
}

/** exp required and not passed, nbf (if present) reached, iat a number;
 * both with OIDC_CLOCK_TOLERANCE_SECONDS. Same rule as the library's, kept
 * here too so the policy is visible and tested on its own. */
export function checkTokenTimes(
  claims: { exp?: unknown; nbf?: unknown; iat?: unknown },
  nowSeconds: number,
): OidcFailureReason | null {
  const tolerance = OIDC_CLOCK_TOLERANCE_SECONDS;
  if (typeof claims.exp !== "number" || !Number.isFinite(claims.exp)) return "token_invalid";
  if (typeof claims.iat !== "number" || !Number.isFinite(claims.iat)) return "token_invalid";
  if (claims.nbf !== undefined && (typeof claims.nbf !== "number" || !Number.isFinite(claims.nbf))) {
    return "token_invalid";
  }
  if (claims.exp <= nowSeconds - tolerance) return "token_expired";
  if (typeof claims.nbf === "number" && claims.nbf > nowSeconds + tolerance) {
    return "token_not_yet_valid";
  }
  return null;
}

/** nonce must be this transaction's. */
export function checkNonce(nonce: unknown, expected: string): OidcFailureReason | null {
  return sameSecret(nonce, expected) ? null : "nonce_mismatch";
}

/** state must be present and this transaction's. */
export function checkState(state: unknown, expected: string): OidcFailureReason | null {
  return sameSecret(state, expected) ? null : "state_invalid";
}

/** The stored transaction must hold the three values startSignIn made; the
 * verifier must be a proper RFC 7636 verifier (PKCE is always S256 here). */
export function checkLoginTransaction(value: unknown): OidcFailureReason | null {
  if (!value || typeof value !== "object") return "transaction_invalid";
  const t = value as Record<string, unknown>;
  if (typeof t.state !== "string" || !RANDOM_VALUE.test(t.state)) return "transaction_invalid";
  if (typeof t.nonce !== "string" || !RANDOM_VALUE.test(t.nonce)) return "transaction_invalid";
  if (typeof t.codeVerifier !== "string" || !CODE_VERIFIER.test(t.codeVerifier)) {
    return "transaction_invalid";
  }
  return null;
}

function displayText(value: unknown): string | null {
  if (typeof value !== "string") return null;
  const text = value.trim();
  if (!text || text.length > MAX_DISPLAY_LENGTH || /[\u0000-\u001f\u007f]/.test(text)) return null;
  return text;
}

// ── the fetch seam ────────────────────────────────────────────────────────

type TransportReason =
  | "issuer_timeout"
  | "issuer_unreachable"
  | "issuer_insecure"
  | "response_too_large"
  | "signature_invalid";

/** Thrown by the seam into the library; carries only a reason. */
class OidcTransportError extends Error {
  constructor(readonly reason: TransportReason) {
    super(reason);
    this.name = "OidcTransportError";
  }
}

async function readBounded(
  response: Response,
  maxBytes: number,
  deadlineAtMs: number,
): Promise<Uint8Array<ArrayBuffer>> {
  const declared = Number(response.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > maxBytes) {
    await response.body?.cancel().catch(() => {});
    throw new OidcTransportError("response_too_large");
  }
  if (!response.body) return new Uint8Array(0);
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  let emptyInARow = 0;
  for (;;) {
    // Checked here too: a stream that answers at once (empty chunks, say)
    // can keep the timer in boundedFetch from ever running.
    if (Date.now() >= deadlineAtMs) {
      await reader.cancel().catch(() => {});
      throw new OidcTransportError("issuer_timeout");
    }
    const { done, value } = await reader.read();
    if (done) break;
    if (value.byteLength === 0) {
      if (++emptyInARow >= MAX_EMPTY_CHUNKS_IN_A_ROW) {
        await reader.cancel().catch(() => {});
        throw new OidcTransportError("issuer_timeout");
      }
      continue;
    }
    emptyInARow = 0;
    total += value.byteLength;
    if (total > maxBytes) {
      await reader.cancel().catch(() => {});
      throw new OidcTransportError("response_too_large");
    }
    chunks.push(value);
  }
  const body = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    body.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return body;
}

const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);
const DROPPED_HEADERS = new Set(["content-encoding", "content-length", "transfer-encoding"]);

/**
 * Wraps a fetch so that each request, body included, ends within timeoutMs
 * (even when the underlying fetch ignores its abort signal) and no answer
 * is read past maxBytes. The answer handed to the library is a new Response
 * holding the bytes already read.
 */
function boundedFetch(base: OidcFetch, timeoutMs: number, maxBytes: number): OidcFetch {
  return async (url, init) => {
    const controller = new AbortController();
    const deadlineAtMs = Date.now() + timeoutMs;
    const upstream = init?.signal;
    if (upstream) {
      if (upstream.aborted) controller.abort();
      else upstream.addEventListener("abort", () => controller.abort(), { once: true });
    }
    let timer: ReturnType<typeof setTimeout> | undefined;
    const deadline = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        controller.abort();
        reject(new OidcTransportError("issuer_timeout"));
      }, timeoutMs);
    });
    const work = (async () => {
      let response: Response;
      try {
        response = await base(url, { ...init, signal: controller.signal });
      } catch {
        throw new OidcTransportError(controller.signal.aborted ? "issuer_timeout" : "issuer_unreachable");
      }
      const body = await readBounded(response, maxBytes, deadlineAtMs);
      const headers = new Headers();
      response.headers.forEach((value, name) => {
        if (!DROPPED_HEADERS.has(name.toLowerCase())) headers.set(name, value);
      });
      return new Response(NULL_BODY_STATUS.has(response.status) ? null : body, {
        status: response.status,
        statusText: response.statusText,
        headers,
      });
    })();
    work.catch(() => {});
    try {
      return await Promise.race([work, deadline]);
    } finally {
      clearTimeout(timer);
    }
  };
}

/** Wraps the seam for the signature check of one sign-in: a key-set
 * download beyond MAX_KEY_DOWNLOADS_PER_SIGN_IN is refused without a
 * request. Only a request for exactly the key-set address counts. */
export function limitKeyDownloads(seam: OidcFetch, jwksUri: string): OidcFetch {
  let keyDownloads = 0;
  return (target, init) => {
    if (target === jwksUri && ++keyDownloads > MAX_KEY_DOWNLOADS_PER_SIGN_IN) {
      return Promise.reject(new OidcTransportError("signature_invalid"));
    }
    return seam(target, init);
  };
}

// ── mapping library errors to reasons ─────────────────────────────────────

type Phase = "discovery" | "callback" | "token" | "signature";

/** Reads only err.code and the name of the claim that failed (never a value
 * or a message) to pick the reason. */
function reasonFor(phase: Phase, err: unknown): OidcFailureReason {
  if (err instanceof OidcTransportError) return err.reason;
  const code = (err as { code?: unknown })?.code;
  const cause = (err as { cause?: unknown })?.cause;
  const claim =
    cause && typeof cause === "object" ? (cause as { claim?: unknown }).claim : undefined;
  switch (phase) {
    case "discovery":
      return code === oauth.JSON_ATTRIBUTE_COMPARISON ? "issuer_mismatch" : "discovery_failed";
    case "callback":
      return err instanceof oauth.AuthorizationResponseError ? "authorization_denied" : "callback_invalid";
    case "signature":
      return "signature_invalid";
    case "token":
      if (
        err instanceof oauth.ResponseBodyError ||
        err instanceof oauth.WWWAuthenticateChallengeError ||
        code === oauth.RESPONSE_IS_NOT_CONFORM
      ) {
        return "token_request_failed";
      }
      if (code === oauth.JWT_TIMESTAMP_CHECK) {
        if (claim === "exp") return "token_expired";
        if (claim === "nbf") return "token_not_yet_valid";
        return "token_invalid";
      }
      if (code === oauth.JWT_CLAIM_COMPARISON) {
        if (claim === "aud") return "audience_invalid";
        if (claim === "azp") return "azp_invalid";
        if (claim === "iss") return "issuer_mismatch";
        if (claim === "nonce") return "nonce_mismatch";
      }
      return "token_invalid";
  }
}

// ── the client ────────────────────────────────────────────────────────────

/** Every endpoint the issuer names must sit on the issuer's own origin. */
function sameOriginEndpoint(value: unknown, issuerOrigin: string): boolean {
  if (typeof value !== "string") return false;
  try {
    const url = new URL(value);
    return url.origin === issuerOrigin && !url.username && !url.password && !url.hash;
  } catch {
    return false;
  }
}

export function createOidcClient(
  config: OidcClientConfig,
  options: OidcClientOptions = {},
): OidcClient {
  const baseFetch: OidcFetch = options.fetch ?? ((url, init) => fetch(url, init));
  const timeoutMs = options.requestTimeoutMs ?? OIDC_REQUEST_TIMEOUT_MS;
  const maxBytes = options.maxResponseBytes ?? OIDC_MAX_RESPONSE_BYTES;
  const discoveryTtlMs = options.discoveryTtlMs ?? OIDC_DISCOVERY_TTL_MS;
  const discoveryRetryAfterMs = options.discoveryRetryAfterMs ?? OIDC_DISCOVERY_RETRY_AFTER_MS;
  const now = options.now ?? (() => Date.now());
  const seam = boundedFetch(baseFetch, timeoutMs, maxBytes);
  const issuerUrl = new URL(config.issuer);
  // Plain http only for a loopback development issuer (see
  // insecureRequestsAllowed); any other non-https issuer is refused before
  // a request is made. The option object is the only place the library is
  // told to allow http.
  const allowHttp = insecureRequestsAllowed(config);
  const issuerRefused = !(issuerUrl.protocol === "https:" || allowHttp);
  const httpOption = allowHttp ? { [oauth.allowInsecureRequests]: true } : {};

  const client: oauth.Client = {
    client_id: config.clientId,
    // Entra signs ID tokens with RS256; any other alg (none included) fails.
    id_token_signed_response_alg: "RS256",
    [oauth.clockTolerance]: OIDC_CLOCK_TOLERANCE_SECONDS,
  };

  // Discovery cache: one metadata object, reused until it expires. The
  // library keeps its key-set cache per metadata object, so a refreshed
  // discovery also starts a fresh key cache.
  let discovered: { as: oauth.AuthorizationServer; expiresAtMs: number } | null = null;
  let discovering: Promise<oauth.AuthorizationServer> | null = null;
  // The last failed discovery and the moment until which it is the answer.
  // While the issuer fails, every sign-in start and callback would otherwise
  // send it a request of its own (requests at the same moment already share
  // one); with the pause it is asked at most once per
  // discoveryRetryAfterMs. The cost: for that long after the issuer is back,
  // sign-ins still get the old failure. Metadata that is still good is used
  // without asking, whatever failed before.
  let failed: { error: unknown; untilMs: number } | null = null;

  async function discover(): Promise<oauth.AuthorizationServer> {
    if (issuerRefused) throw new OidcTransportError("issuer_insecure");
    if (discovered && now() < discovered.expiresAtMs) return discovered.as;
    if (failed && now() < failed.untilMs) throw failed.error;
    if (discovering) return discovering;
    const read: Promise<oauth.AuthorizationServer> = (async () => {
      const response = await oauth.discoveryRequest(issuerUrl, {
        [oauth.customFetch]: seam,
        ...httpOption,
      });
      const as = await oauth.processDiscoveryResponse(issuerUrl, response);
      // The library compares normalised URLs; DeckTerm wants the exact text,
      // because the ID token's iss is compared with as.issuer.
      if (as.issuer !== config.issuer) {
        throw Object.assign(new Error("issuer"), { code: oauth.JSON_ATTRIBUTE_COMPARISON });
      }
      for (const endpoint of [as.authorization_endpoint, as.token_endpoint, as.jwks_uri]) {
        if (!sameOriginEndpoint(endpoint, issuerUrl.origin)) throw new Error("endpoint");
      }
      discovered = { as, expiresAtMs: now() + discoveryTtlMs };
      failed = null;
      return as;
    })();
    discovering = read;
    // One handler puts the read away: a failure is stamped and the slot is
    // freed in the same step, so no call can find the pause over and the
    // failed read still in the slot. (Not a finally inside the read: a read
    // that throws before its first await would free the slot before the
    // assignment above fills it, and the failed read would stay there.)
    const putAway = (): void => {
      if (discovering === read) discovering = null;
    };
    read.then(putAway, (error: unknown) => {
      failed = { error, untilMs: now() + discoveryRetryAfterMs };
      putAway();
    });
    return read;
  }

  /** The certificate client assertion (design 8). The private key object is
   * only handed to the library to sign. */
  function certificateAssertion(as: oauth.AuthorizationServer): oauth.ClientAuth {
    return oauth.PrivateKeyJwt(config.credential.privateKey, {
      [oauth.modifyAssertion]: (header, payload) => {
        if (header.alg !== "PS256") throw new Error("assertion alg");
        delete header.kid;
        header.typ = "JWT";
        header["x5t#S256"] = config.credential.certificateThumbprintS256;
        payload.aud = as.token_endpoint;
        payload.exp = (payload.iat as number) + OIDC_CLIENT_ASSERTION_LIFETIME_SECONDS;
      },
    });
  }

  async function startSignIn(): Promise<OidcStartResult> {
    let as: oauth.AuthorizationServer;
    try {
      as = await discover();
    } catch (err) {
      return fail(reasonFor("discovery", err));
    }
    try {
      const state = oauth.generateRandomState();
      const nonce = oauth.generateRandomNonce();
      const codeVerifier = oauth.generateRandomCodeVerifier();
      const challenge = await oauth.calculatePKCECodeChallenge(codeVerifier);
      const url = new URL(as.authorization_endpoint!);
      const p = url.searchParams;
      p.set("client_id", config.clientId);
      p.set("response_type", "code");
      p.set("response_mode", "query");
      p.set("scope", OIDC_SCOPE);
      p.set("redirect_uri", config.redirectUri);
      p.set("code_challenge", challenge);
      p.set("code_challenge_method", "S256");
      p.set("state", state);
      p.set("nonce", nonce);
      return Object.freeze({
        ok: true as const,
        authorizationUrl: url.href,
        transaction: Object.freeze({ state, nonce, codeVerifier }),
      });
    } catch {
      return fail("internal_error");
    }
  }

  /**
   * Keys: oauth4webapi caches the issuer's key set in memory per metadata
   * object for 5 minutes; when a token names a key the cached set does not
   * hold, it downloads the set again only if the cached copy is at least
   * 60 seconds old, and at most once per call. Added here: the seam refuses
   * a second key-set download within one completeCallback, so the bound
   * holds even if the library's behaviour changes.
   */
  async function completeCallback(
    callback: URL | string,
    transaction: OidcLoginTransaction,
  ): Promise<OidcCallbackResult> {
    try {
      const shape = checkLoginTransaction(transaction);
      if (shape) return fail(shape);
      let url: URL;
      try {
        url = new URL(String(callback));
      } catch {
        return fail("callback_invalid");
      }
      if (url.origin + url.pathname !== config.redirectUri || url.username || url.password) {
        return fail("callback_invalid");
      }
      const stateProblem = checkState(url.searchParams.get("state"), transaction.state);
      if (stateProblem) return fail(stateProblem);

      let as: oauth.AuthorizationServer;
      try {
        as = await discover();
      } catch (err) {
        return fail(reasonFor("discovery", err));
      }

      // The cap applies to the signature check only; the code exchange
      // uses the plain seam.
      const keyFetch = limitKeyDownloads(seam, as.jwks_uri!);

      let params: URLSearchParams;
      try {
        params = oauth.validateAuthResponse(as, client, url.searchParams, transaction.state);
      } catch (err) {
        return fail(reasonFor("callback", err));
      }

      let tokenResponse: Response;
      let tokens: oauth.TokenEndpointResponse;
      try {
        tokenResponse = await oauth.authorizationCodeGrantRequest(
          as,
          client,
          certificateAssertion(as),
          params,
          config.redirectUri,
          transaction.codeVerifier,
          { [oauth.customFetch]: seam, ...httpOption },
        );
        tokens = await oauth.processAuthorizationCodeResponse(as, client, tokenResponse, {
          expectedNonce: transaction.nonce,
          requireIdToken: true,
        });
      } catch (err) {
        return fail(reasonFor("token", err));
      }

      // The ID token came over TLS from the token endpoint, so the library
      // does not insist on its signature; DeckTerm checks it anyway (design
      // section 3, "One fact needs care").
      try {
        await oauth.validateApplicationLevelSignature(as, tokenResponse, {
          [oauth.customFetch]: keyFetch,
          ...httpOption,
        });
      } catch (err) {
        return fail(reasonFor("signature", err));
      }

      const claims = oauth.getValidatedIdTokenClaims(tokens);
      if (!claims) return fail("token_invalid");
      const problem =
        checkIssuerExact(claims.iss, config.issuer) ??
        checkTenant(claims.tid, claims.iss, config.tenantId) ??
        checkSingleAudience(claims.aud, config.clientId) ??
        checkAuthorizedParty(claims.azp, config.clientId) ??
        checkTokenTimes(claims, Math.floor(now() / 1000)) ??
        checkNonce(claims.nonce, transaction.nonce) ??
        checkObjectId(claims.oid);
      if (problem) return fail(problem);

      // Only these values leave; the token answer is dropped here.
      return Object.freeze({
        ok: true as const,
        identity: Object.freeze({
          issuer: config.issuer,
          subject: "oid:" + (claims.oid as string),
          email: displayText(claims.email) ?? displayText(claims.preferred_username),
          displayName: displayText(claims.name),
          tenantId: config.tenantId,
        }),
      });
    } catch {
      return fail("internal_error");
    }
  }

  /**
   * The issuer's end_session_endpoint with post_logout_redirect_uri (design
   * 5.5; no id_token_hint, because no token is kept), or null when discovery
   * fails or names no such address on the issuer's own origin. Sign-out has
   * already happened on DeckTerm's side when this is asked.
   */
  async function signOutUrl(postLogoutRedirectUri: string): Promise<string | null> {
    try {
      const as = await discover();
      if (!sameOriginEndpoint(as.end_session_endpoint, issuerUrl.origin)) return null;
      const url = new URL(as.end_session_endpoint!);
      url.searchParams.set("post_logout_redirect_uri", postLogoutRedirectUri);
      return url.href;
    } catch {
      return null;
    }
  }

  return { startSignIn, completeCallback, signOutUrl };
}
