import { beforeAll, describe, expect, test } from "bun:test";
import { dirname, join, resolve } from "node:path";
import { existsSync, readFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import {
  TEST_PERSON,
  createTestClientCredential,
  createTestIssuer,
  pkceChallengeS256,
  signTestClientAssertion,
  type TestClientCredential,
  type TestIssuer,
} from "./oidc-test-issuer";

const CLIENT_ID = "11111111-2222-4333-8444-555555555555";
const REDIRECT_URI = "https://deckterm.example.test/auth/callback";

let credential: TestClientCredential;
let otherCredential: TestClientCredential;

beforeAll(async () => {
  // Keys are made in memory for this run; nothing is read from or written to disk.
  [credential, otherCredential] = await Promise.all([
    createTestClientCredential(),
    createTestClientCredential(),
  ]);
});

async function newIssuer(): Promise<TestIssuer> {
  return createTestIssuer({
    clientId: CLIENT_ID,
    redirectUris: [REDIRECT_URI],
    clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
  });
}

function decodeSegment(segment: string): Record<string, any> {
  return JSON.parse(Buffer.from(segment, "base64url").toString("utf8"));
}

/** Runs the authorization step and returns the code it redirected with. */
async function authorize(
  issuer: TestIssuer,
  verifier: string,
  params: Record<string, string> = {},
): Promise<{ status: number; location: URL | null }> {
  const url = new URL(issuer.authorizationEndpoint);
  const all: Record<string, string> = {
    client_id: CLIENT_ID,
    response_type: "code",
    response_mode: "query",
    redirect_uri: REDIRECT_URI,
    scope: "openid profile",
    code_challenge: pkceChallengeS256(verifier),
    code_challenge_method: "S256",
    state: "state-1",
    nonce: "nonce-1",
    ...params,
  };
  for (const [key, value] of Object.entries(all)) url.searchParams.set(key, value);
  const response = await issuer.fetch(url.toString(), { redirect: "manual" });
  const location = response.headers.get("location");
  return { status: response.status, location: location ? new URL(location) : null };
}

async function redeem(
  issuer: TestIssuer,
  code: string,
  verifier: string,
  assertion?: string,
): Promise<Response> {
  const body = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    redirect_uri: REDIRECT_URI,
    code_verifier: verifier,
    client_id: CLIENT_ID,
    client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
    client_assertion:
      assertion ??
      (await signTestClientAssertion(credential, {
        clientId: CLIENT_ID,
        audience: issuer.tokenEndpoint,
      })),
  });
  return issuer.fetch(issuer.tokenEndpoint, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded" },
    body,
  });
}

function newVerifier(): string {
  return randomBytes(32).toString("base64url");
}

describe("test issuer", () => {
  test("discovery, JWKS and token endpoint answer through a fetch function", async () => {
    const issuer = await newIssuer();
    expect(issuer.issuer).toBe(`https://login.microsoftonline.com/${issuer.tenantId}/v2.0`);

    const discovery = await (await issuer.fetch(issuer.discoveryUrl)).json();
    expect(discovery.issuer).toBe(issuer.issuer);
    expect(discovery.token_endpoint).toBe(issuer.tokenEndpoint);
    expect(discovery.authorization_endpoint).toBe(issuer.authorizationEndpoint);
    expect(discovery.jwks_uri).toBe(issuer.jwksUri);
    expect(discovery.token_endpoint_auth_methods_supported).toContain("private_key_jwt");

    const jwks = await (await issuer.fetch(issuer.jwksUri)).json();
    expect(jwks.keys).toHaveLength(1);
    expect(jwks.keys[0].kty).toBe("RSA");
    expect(jwks.keys[0].d).toBeUndefined();

    const verifier = newVerifier();
    const step = await authorize(issuer, verifier);
    expect(step.status).toBe(302);
    expect(step.location!.origin + step.location!.pathname).toBe(REDIRECT_URI);
    expect(step.location!.searchParams.get("state")).toBe("state-1");
    const code = step.location!.searchParams.get("code")!;
    expect(code.length).toBeGreaterThan(20);

    const response = await redeem(issuer, code, verifier);
    expect(response.status).toBe(200);
    const body = await response.json();
    const [header, payload, signature] = body.id_token.split(".");
    const head = decodeSegment(header);
    const claims = decodeSegment(payload);
    expect(head.alg).toBe("RS256");
    expect(head.kid).toBe(jwks.keys[0].kid);
    expect(claims.iss).toBe(issuer.issuer);
    expect(claims.aud).toBe(CLIENT_ID);
    expect(claims.tid).toBe(issuer.tenantId);
    expect(claims.oid).toBe(TEST_PERSON.oid);
    expect(claims.nonce).toBe("nonce-1");
    expect(claims.preferred_username).toBe(TEST_PERSON.email);
    expect(typeof claims.sub).toBe("string");
    expect(claims.sub).not.toBe(TEST_PERSON.oid);
    for (const name of ["exp", "nbf", "iat"]) expect(typeof claims[name]).toBe("number");
    expect(claims.exp).toBeGreaterThan(claims.iat);

    // The ID token verifies with the published key.
    const publicKey = await crypto.subtle.importKey(
      "jwk",
      jwks.keys[0],
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        publicKey,
        Buffer.from(signature, "base64url"),
        Buffer.from(`${header}.${payload}`, "ascii"),
      ),
    ).toBe(true);

    // The client assertion the issuer saw is recorded for later tests.
    expect(issuer.clientAssertions.at(-1)!.header["x5t#S256"]).toBe(credential.thumbprintS256);
    // Anything outside the issuer is a 404, never a network call.
    expect((await issuer.fetch("https://login.microsoftonline.com/other")).status).toBe(404);
    expect((await issuer.fetch("https://example.test/")).status).toBe(404);
  });

  test("token endpoint rejects a wrong PKCE verifier", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();
    const step = await authorize(issuer, verifier);
    const code = step.location!.searchParams.get("code")!;

    const wrong = await redeem(issuer, code, newVerifier());
    expect(wrong.status).toBe(400);
    expect((await wrong.json()).error).toBe("invalid_grant");
    // The code is spent by that attempt: the right verifier now fails too.
    const again = await redeem(issuer, code, verifier);
    expect(again.status).toBe(400);
    expect(issuer.issuedIdTokens).toHaveLength(0);
  });

  test("token endpoint rejects a client assertion with a wrong thumbprint", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();

    // Signed by the registered key but naming another certificate.
    const wrongThumbprint = await signTestClientAssertion(
      { signingKey: credential.signingKey, thumbprintS256: otherCredential.thumbprintS256 },
      { clientId: CLIENT_ID, audience: issuer.tokenEndpoint },
    );
    let code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    let response = await redeem(issuer, code, verifier, wrongThumbprint);
    expect(response.status).toBe(401);
    expect((await response.json()).error).toBe("invalid_client");

    // Naming the registered certificate but signed by another key.
    const wrongKey = await signTestClientAssertion(
      { signingKey: otherCredential.signingKey, thumbprintS256: credential.thumbprintS256 },
      { clientId: CLIENT_ID, audience: issuer.tokenEndpoint },
    );
    code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    response = await redeem(issuer, code, verifier, wrongKey);
    expect(response.status).toBe(401);

    // Wrong audience, wrong alg and a reused jti are refused as well.
    for (const options of [
      { claims: { aud: issuer.issuer } },
      { header: { alg: "RS256" } },
      { lifetimeSeconds: 3600 },
    ]) {
      const assertion = await signTestClientAssertion(credential, {
        clientId: CLIENT_ID,
        audience: issuer.tokenEndpoint,
        ...options,
      });
      code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
      expect((await redeem(issuer, code, verifier, assertion)).status).toBe(401);
    }
    const once = await signTestClientAssertion(credential, {
      clientId: CLIENT_ID,
      audience: issuer.tokenEndpoint,
    });
    code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    expect((await redeem(issuer, code, verifier, once)).status).toBe(200);
    code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    expect((await redeem(issuer, code, verifier, once)).status).toBe(401);
  });

  test("token endpoint rejects a client assertion without typ JWT", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();
    for (const header of [{ typ: undefined }, { typ: "at+jwt" }]) {
      const assertion = await signTestClientAssertion(credential, {
        clientId: CLIENT_ID,
        audience: issuer.tokenEndpoint,
        header,
      });
      const code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
      const response = await redeem(issuer, code, verifier, assertion);
      expect(response.status).toBe(401);
      expect((await response.json()).error).toBe("invalid_client");
    }
  });

  test("the authorization step requires S256 PKCE and never redirects to an unregistered address", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();
    const plain = await authorize(issuer, verifier, { code_challenge_method: "plain" });
    expect(plain.status).toBe(302);
    expect(plain.location!.searchParams.get("error")).toBe("invalid_request");
    expect(plain.location!.searchParams.get("code")).toBeNull();

    const stranger = await authorize(issuer, verifier, {
      redirect_uri: "https://evil.example.test/auth/callback",
    });
    expect(stranger.status).toBe(400);
    expect(stranger.location).toBeNull();

    const otherClient = await authorize(issuer, verifier, { client_id: "someone-else" });
    expect(otherClient.status).toBe(400);
  });

  test("knobs shape the next ID token the way later negative tests need", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();
    const claimsAfter = async () => {
      const code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
      const body = await (await redeem(issuer, code, verifier)).json();
      const [header, payload, signature] = body.id_token.split(".");
      return { token: body.id_token as string, head: decodeSegment(header), claims: decodeSegment(payload), signature };
    };

    const first = await claimsAfter();
    issuer.setKnobs({
      tenantId: "99999999-9999-4999-8999-999999999999",
      audience: [CLIENT_ID, "another-app"],
      azp: "another-app",
      expiresInSeconds: -60,
      notBeforeInSeconds: 600,
      omitOid: true,
    });
    const odd = await claimsAfter();
    expect(odd.claims.tid).toBe("99999999-9999-4999-8999-999999999999");
    expect(odd.claims.iss).toBe("https://login.microsoftonline.com/99999999-9999-4999-8999-999999999999/v2.0");
    expect(odd.claims.aud).toEqual([CLIENT_ID, "another-app"]);
    expect(odd.claims.azp).toBe("another-app");
    expect(odd.claims.exp).toBeLessThan(odd.claims.iat);
    expect(odd.claims.nbf).toBeGreaterThan(odd.claims.iat);
    expect(odd.claims.oid).toBeUndefined();

    issuer.resetKnobs();
    issuer.setKnobs({ alg: "none" });
    const unsigned = await claimsAfter();
    expect(unsigned.head.alg).toBe("none");
    expect(unsigned.signature).toBe("");

    issuer.resetKnobs();
    issuer.setKnobs({ replayIdToken: first.token });
    expect((await claimsAfter()).token).toBe(first.token);

    issuer.resetKnobs();
    issuer.setKnobs({ tokenError: { status: 400, error: "invalid_grant" } });
    const code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    const failed = await redeem(issuer, code, verifier);
    expect(failed.status).toBe(400);
    expect((await failed.json()).error).toBe("invalid_grant");

    issuer.resetKnobs();
    issuer.setKnobs({ discoveryIssuer: "https://login.microsoftonline.com/common/v2.0" });
    expect((await (await issuer.fetch(issuer.discoveryUrl)).json()).issuer).toBe(
      "https://login.microsoftonline.com/common/v2.0",
    );
  });

  test("a token signed with an unknown key does not verify with the published keys, and rotation changes the kid", async () => {
    const issuer = await newIssuer();
    const verifier = newVerifier();
    const jwks = await (await issuer.fetch(issuer.jwksUri)).json();
    const published = await crypto.subtle.importKey(
      "jwk",
      jwks.keys[0],
      { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" },
      false,
      ["verify"],
    );
    issuer.setKnobs({ signWithUnknownKey: true });
    const code = (await authorize(issuer, verifier)).location!.searchParams.get("code")!;
    const token: string = (await (await redeem(issuer, code, verifier)).json()).id_token;
    const [header, payload, signature] = token.split(".");
    expect(decodeSegment(header).kid).toBe(jwks.keys[0].kid);
    expect(
      await crypto.subtle.verify(
        "RSASSA-PKCS1-v1_5",
        published,
        Buffer.from(signature, "base64url"),
        Buffer.from(`${header}.${payload}`, "ascii"),
      ),
    ).toBe(false);

    await issuer.rotateSigningKey();
    const rotated = await (await issuer.fetch(issuer.jwksUri)).json();
    expect(rotated.keys).toHaveLength(1);
    expect(rotated.keys[0].kid).not.toBe(jwks.keys[0].kid);
    await issuer.rotateSigningKey({ keepOld: true });
    expect((await (await issuer.fetch(issuer.jwksUri)).json()).keys).toHaveLength(2);
  });
});

describe("the test issuer stays out of the running server", () => {
  const backend = resolve(import.meta.dir);
  const issuerFile = join(backend, "oidc-test-issuer.ts");

  /** Every repository file reachable by imports (static, dynamic and
   * require) from the server's entry points. */
  function reachableFrom(entries: string[]): Set<string> {
    const transpiler = new Bun.Transpiler({ loader: "ts" });
    const seen = new Set<string>();
    const queue = [...entries];
    while (queue.length > 0) {
      const path = queue.pop()!;
      if (seen.has(path)) continue;
      seen.add(path);
      const source = readFileSync(path, "utf8");
      for (const entry of transpiler.scanImports(source)) {
        if (!entry.path.startsWith(".")) continue;
        const base = resolve(dirname(path), entry.path);
        const found = [base, `${base}.ts`, `${base}.js`, join(base, "index.ts")].find(
          (candidate) => existsSync(candidate) && !candidate.endsWith("/"),
        );
        if (found && /\.(ts|js)$/.test(found)) queue.push(found);
      }
    }
    return seen;
  }

  test("nothing the server or its entry point imports reaches backend/oidc-test-issuer.ts", () => {
    const reachable = reachableFrom([join(backend, "index.ts"), join(backend, "server.ts")]);
    // The walk really covers the server: its configuration modules are in it.
    expect(reachable.has(join(backend, "startup-config.ts"))).toBe(true);
    expect(reachable.has(join(backend, "services", "oidc-config.ts"))).toBe(true);
    expect(reachable.has(issuerFile)).toBe(false);
  });

  test("the test issuer opens no port", () => {
    const source = readFileSync(issuerFile, "utf8");
    for (const opener of ["Bun.serve", ".listen(", "createServer", "node:net", "node:http"]) {
      expect(source).not.toContain(opener);
    }
  });
});
