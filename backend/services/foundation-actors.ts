import type { CloudflareAccessPayload } from "@hono/cloudflare-access";

export type DeckTermActor = {
  id: string;
  email: string;
  source:
    | "cloudflare_access"
    | "cloudflare_tunnel"
    | "legacy_dev"
    | "oidc";
  /**
   * Company sign-in only (source "oidc", design 6.1): the configured issuer
   * and the subject "oid:<object id>" of the person's identity triple. Both
   * come from the server-side session row (slice O5 builds the actor in
   * getCurrentActor, slice O6 in the WebSocket upgrade); nothing in a request
   * header, cookie or query sets them, and resolveActorFromAccessPayload
   * never returns an "oidc" actor. Unset for every other source.
   */
  issuer?: string;
  subject?: string;
  /**
   * Company sign-in only: the row id of the server-side session this request
   * came through (slice O5 sets it from lookupSession's session.id in
   * getCurrentActor, slice O6 in the WebSocket upgrade). Bootstrap is tied to
   * this one session. Unset for every other source.
   */
  sessionId?: string;
};

/** The claim kind in an OIDC subject (design 6.1): version 1 uses Entra's
 * object ID, so every OIDC subject is "oid:" + a lower-case GUID. */
export const OIDC_OBJECT_ID_SUBJECT_PREFIX = "oid:";
const OIDC_OBJECT_ID_SUBJECT =
  /^oid:[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const ANY_CASE_GUID =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** True only for "oid:" followed by a lower-case GUID. */
export function isOidcObjectIdSubject(value: unknown): value is string {
  return typeof value === "string" && OIDC_OBJECT_ID_SUBJECT.test(value);
}

/**
 * The stored subject for an Entra object ID typed by a person (adding a
 * colleague, design 6.3): a GUID in any case becomes "oid:" + the lower-case
 * GUID. Anything else, including a value that already carries a prefix, is
 * null.
 */
export function oidcSubjectFromObjectId(value: unknown): string | null {
  if (typeof value !== "string" || !ANY_CASE_GUID.test(value)) return null;
  return OIDC_OBJECT_ID_SUBJECT_PREFIX + value.toLowerCase();
}

export type ActorResolutionResult =
  | { ok: true; actor: DeckTermActor }
  | {
      ok: false;
      status: 401;
      reason: "cloudflare_access_required" | "tunnel_identity_required";
    };

type FoundationActorEnv = Record<string, string | undefined>;

export const E2E_RUN_COOKIE_NAME = "deckterm_e2e_run";
export const E2E_RUN_ACTOR_PREFIX = "__deckterm_e2e_run__";
const E2E_RUN_ID_PATTERN = /^[0-9a-f]{32}$/;

export type E2ERunActorResolutionResult =
  | { ok: true; actor: DeckTermActor }
  | {
      ok: false;
      status: 403;
      reason: "e2e_run_cookie_invalid" | "e2e_run_context_invalid";
    };

function readE2ERunCookie(cookieHeader?: string | null):
  | { present: false }
  | { present: true; valid: true; runId: string }
  | { present: true; valid: false } {
  if (!cookieHeader) return { present: false };

  const values: string[] = [];
  for (const part of cookieHeader.split(";")) {
    const separator = part.indexOf("=");
    if (separator < 0) continue;
    const name = part.slice(0, separator).trim();
    if (name !== E2E_RUN_COOKIE_NAME) continue;
    values.push(part.slice(separator + 1).trim());
  }

  if (values.length === 0) return { present: false };
  if (values.length !== 1 || !E2E_RUN_ID_PATTERN.test(values[0])) {
    return { present: true, valid: false };
  }
  return { present: true, valid: true, runId: values[0] };
}

function isExactE2EHarnessRequest(
  requestUrl: string | undefined,
  env: FoundationActorEnv,
): boolean {
  if (
    (env.DECKTERM_RUNTIME_ENV !== "development" &&
      env.DECKTERM_RUNTIME_ENV !== "dev") ||
    env.DECKTERM_LEGACY_NO_BOOTSTRAP !== "1" ||
    !requestUrl
  ) {
    return false;
  }

  try {
    const url = new URL(requestUrl);
    return (
      url.protocol === "http:" &&
      url.port === "4174" &&
      ["localhost", "127.0.0.1", "::1", "[::1]"].includes(url.hostname)
    );
  } catch {
    return false;
  }
}

/**
 * Applies the Playwright-only actor namespace at the authentication boundary.
 * Cookie-free traffic is intentionally untouched. A present cookie fails
 * closed unless it is both well-formed and received by the exact loopback dev
 * harness, preventing a test marker from ever weakening another deployment.
 */
export function applyE2ERunActorNamespace({
  actor,
  cookieHeader,
  requestUrl,
  env,
}: {
  actor: DeckTermActor;
  cookieHeader?: string | null;
  requestUrl?: string;
  env: FoundationActorEnv;
}): E2ERunActorResolutionResult {
  const cookie = readE2ERunCookie(cookieHeader);
  if (!cookie.present) return { ok: true, actor };
  if (!cookie.valid) {
    return {
      ok: false,
      status: 403,
      reason: "e2e_run_cookie_invalid",
    };
  }
  if (
    actor.source !== "legacy_dev" ||
    !isExactE2EHarnessRequest(requestUrl, env)
  ) {
    return {
      ok: false,
      status: 403,
      reason: "e2e_run_context_invalid",
    };
  }

  return {
    ok: true,
    actor: {
      ...actor,
      id: `${E2E_RUN_ACTOR_PREFIX}${cookie.runId}`,
    },
  };
}

export function getE2ERunIdFromActorId(actorId: string): string | null {
  if (!actorId.startsWith(E2E_RUN_ACTOR_PREFIX)) return null;
  const runId = actorId.slice(E2E_RUN_ACTOR_PREFIX.length);
  return E2E_RUN_ID_PATTERN.test(runId) ? runId : null;
}

/** A test namespace may interact only with resources from the same run. */
export function crossesE2ERunNamespace(
  actorId: string,
  resourceOwnerId: string | null | undefined,
): boolean {
  const actorRunId = getE2ERunIdFromActorId(actorId);
  const resourceRunId = resourceOwnerId
    ? getE2ERunIdFromActorId(resourceOwnerId)
    : null;
  if (!actorRunId && !resourceRunId) return false;
  return actorRunId !== resourceRunId;
}

/**
 * Request-aware boundary used by server routes. The reserved actor prefix has
 * no semantics outside the exact local E2E harness, so production identities
 * that happen to share its shape retain their ordinary authorization path.
 */
export function crossesE2ERunNamespaceForRequest({
  actorId,
  resourceOwnerId,
  requestUrl,
  env,
}: {
  actorId: string;
  resourceOwnerId: string | null | undefined;
  requestUrl: string | undefined;
  env: FoundationActorEnv;
}): boolean {
  return (
    isExactE2EHarnessRequest(requestUrl, env) &&
    crossesE2ERunNamespace(actorId, resourceOwnerId)
  );
}

// In `cloudflare-tunnel` publish mode the Cloudflare Access edge authenticates
// the human before the request reaches DeckTerm; the app does not verify the
// JWT itself. Trusting the forwarded identity header is safe only because such
// deployments bind to a loopback host, so the app is reachable solely through
// the tunnel. The setup doctor warns if HOST is not loopback in this mode.
//
// The header is NOT verified: whoever reaches the port with a header they
// wrote themselves is let in (an account on the same machine; a visitor of a
// tunnel host name with no Access application in front of it, since nothing
// here can tell a header the edge added from one the visitor sent). What the
// mode does check, since 18 December 2026, is that the header is there: a
// request without one is refused (resolveActorFromAccessPayload below, and
// the gate in server.ts that asks it before any route). That stops a browser
// or a scanner at a tunnel nobody put Access in front of, and nothing more.
export function isEdgeProtectedTunnelMode(env: FoundationActorEnv): boolean {
  return env.DECKTERM_PUBLISH_MODE === "cloudflare-tunnel";
}

/** The request header in which Cloudflare Access names the signed-in person. */
export const TUNNEL_IDENTITY_HEADER = "cf-access-authenticated-user-email";

/** Why a request in cloudflare-tunnel mode was refused: it named no person. */
export const TUNNEL_IDENTITY_REQUIRED_REASON = "tunnel_identity_required";

/**
 * The journal line for requests refused in cloudflare-tunnel mode because
 * they named no person: at most one line per `everyMs` (a minute), each with
 * the number refused since the line before. An administrator whose server
 * answers 401 to everything (no Access policy that signs people in stands in
 * front of the tunnel) finds the cause there; a flood of such requests cannot
 * fill the journal, and none of them writes an audit row. The number held
 * back shows with the next line, so the last refusals of a burst are counted
 * only when another one comes. The clock is the process's own (it does not
 * follow the wall clock); a clock that went backwards gets a line at once
 * rather than a silence. A line that cannot be written is dropped: the
 * request is refused either way.
 */
export function createTunnelRefusalNote(
  opts: {
    everyMs?: number;
    warn?: (line: string) => void;
    now?: () => number;
  } = {},
): () => void {
  const everyMs = opts.everyMs ?? 60_000;
  const warn = opts.warn ?? ((line: string) => console.warn(line));
  const now = opts.now ?? (() => performance.now());
  let loggedAt: number | null = null;
  let refused = 0;
  return () => {
    refused += 1;
    const at = now();
    if (loggedAt !== null && at >= loggedAt && at - loggedAt < everyMs) return;
    const line =
      `[auth] cloudflare-tunnel mode: refused ${refused} request${refused === 1 ? "" : "s"} with no Cf-Access-Authenticated-User-Email header (401). ` +
      "In this mode every request must come through a Cloudflare Access application whose policy signs a person in; a service token or a Bypass policy sends no e-mail. See docs/security-model.md.";
    loggedAt = at;
    refused = 0;
    try {
      warn(line);
    } catch {
      // Nothing to do: the refusal does not depend on this line.
    }
  };
}

export function hasExplicitLegacyDevActorMode(
  env: FoundationActorEnv,
): boolean {
  return (
    env.CI === "true" ||
    env.NODE_ENV === "test" ||
    env.BUN_ENV === "test" ||
    env.DECKTERM_RUNTIME_ENV === "development" ||
    env.DECKTERM_RUNTIME_ENV === "dev" ||
    (env.DECKTERM_DEV_INSECURE_LOCAL_ADMIN === "1" &&
      (env.DECKTERM_RUNTIME_ENV === "development" ||
        env.DECKTERM_RUNTIME_ENV === "dev"))
  );
}

// Never returns an "oidc" actor: company sign-in reads its person from the
// server-side session (slice O5), not from anything this function is given.
export function resolveActorFromAccessPayload({
  accessPayload,
  tunnelUserEmail,
  env,
}: {
  accessPayload?: CloudflareAccessPayload | null;
  tunnelUserEmail?: string | null;
  env: FoundationActorEnv;
}): ActorResolutionResult {
  if (accessPayload?.sub && accessPayload.email) {
    return {
      ok: true,
      actor: {
        id: accessPayload.sub,
        email: accessPayload.email,
        source: "cloudflare_access",
      },
    };
  }

  if (isEdgeProtectedTunnelMode(env)) {
    const email = tunnelUserEmail?.trim();
    if (email) {
      return {
        ok: true,
        actor: { id: email, email, source: "cloudflare_tunnel" },
      };
    }
    // No header, no person (finding F1 of the security scan of 17 December
    // 2026, the owner's ruling of 18 December). Until then such a request
    // became a default person "tunnel" who was allowed everything. Cloudflare
    // Access sends no e-mail for a service token and nothing at all under a
    // Bypass policy: such requests are refused here, as is everything when no
    // Access application stands in front of the tunnel.
    return {
      ok: false,
      status: 401,
      reason: TUNNEL_IDENTITY_REQUIRED_REASON,
    };
  }

  if (env.CF_ACCESS_REQUIRED === "1" || !hasExplicitLegacyDevActorMode(env)) {
    return {
      ok: false,
      status: 401,
      reason: "cloudflare_access_required",
    };
  }

  return {
    ok: true,
    actor: {
      id: "anonymous",
      email: "anonymous",
      source: "legacy_dev",
    },
  };
}

/**
 * Maps an actor's source to its canonical (provider, issuer, subject)
 * identity triple (B1 §1.1). Actor identity is always this triple — never
 * email — used as the lookup/storage key for `auth_identities`.
 */
export function actorIdentityTriple(
  actor: DeckTermActor,
  env: Record<string, string | undefined>,
): { provider: string; issuer: string; subject: string } {
  switch (actor.source) {
    case "cloudflare_access":
      return {
        provider: "cloudflare_access",
        issuer: env.CF_ACCESS_TEAM_NAME?.trim() ?? "",
        subject: actor.id,
      };
    case "cloudflare_tunnel":
      return {
        provider: "cloudflare_tunnel",
        issuer: "",
        subject: actor.email,
      };
    case "legacy_dev":
      return { provider: "legacy", issuer: "", subject: "anonymous" };
    case "oidc":
      // Company sign-in (design 6.1): the actor carries its own issuer and
      // "oid:<object id>" subject, read from the session row. Passed through
      // unchanged; resolveUserForActor accepts the triple only when the
      // issuer is the configured one and the subject has the oid: form.
      return {
        provider: "oidc",
        issuer: actor.issuer ?? "",
        subject: actor.subject ?? "",
      };
    default: {
      // Exhaustiveness guard: DeckTermActor["source"] is a closed union — if
      // a new source is ever added without updating this map, fail loudly
      // instead of silently minting an unmapped identity triple.
      const unreachable: never = actor.source;
      throw new Error(`unmapped actor source: ${String(unreachable)}`);
    }
  }
}
