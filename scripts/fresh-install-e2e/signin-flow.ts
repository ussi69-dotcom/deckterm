/**
 * The browser's side of company sign-in, for the fresh-install-signin CI job
 * (installer slice 15; scripts/fresh-install-e2e/signin.e2e.test.ts). It
 * starts the stand-in for Microsoft Entra ID (the in-process test issuer of
 * backend/oidc-test-issuer.ts on 127.0.0.1) and walks one sign-in the way a
 * browser would: /auth/login, the issuer's authorization step, the callback.
 * TEST SCAFFOLDING: the stand-in signs in whoever the test names.
 */
import { X509Certificate } from "node:crypto";
import { createTestIssuer, type TestIssuer, type TestPerson } from "../../backend/oidc-test-issuer.ts";
import { ENTRA_ORIGIN, applySetCookies, cookieHeader, viaService, viaStandIn } from "./steps.ts";

export type StandIn = { issuer: TestIssuer; url: string; stop(): void };

/**
 * The stand-in issuer: it pretends to live at Entra's address (so its
 * discovery answer, issuer and endpoints are exactly what DeckTerm expects),
 * listens on 127.0.0.1 and takes the client certificate the administrator
 * made, so it checks DeckTerm's signed client assertion like Entra does.
 */
export async function startStandInIssuer(options: {
  tenantId: string;
  clientId: string;
  redirectUri: string;
  certificatePem: string;
  port: number;
}): Promise<StandIn> {
  const certificate = new X509Certificate(options.certificatePem);
  const spki = certificate.publicKey.export({ type: "spki", format: "der" });
  const publicKey = await crypto.subtle.importKey("spki", new Uint8Array(spki), { name: "RSA-PSS", hash: "SHA-256" }, true, ["verify"]);
  const issuer = await createTestIssuer({
    clientId: options.clientId,
    tenantId: options.tenantId,
    redirectUris: [options.redirectUri],
    clientCertificate: { der: new Uint8Array(certificate.raw), publicKey },
  });
  const server = Bun.serve({
    hostname: "127.0.0.1",
    port: options.port,
    async fetch(request) {
      const url = new URL(request.url);
      const body = request.method === "GET" || request.method === "HEAD" ? undefined : await request.arrayBuffer();
      return issuer.fetch(new Request(ENTRA_ORIGIN + url.pathname + url.search, { method: request.method, headers: request.headers, body }));
    },
  });
  return { issuer, url: "http://127.0.0.1:" + server.port, stop: () => void server.stop(true) };
}

export type SignInWalk = {
  /** Where /auth/login sent the browser (an address on Entra). */
  authorizationUrl: URL;
  /** What the callback answered: its status and where it sent the browser. */
  callbackStatus: number;
  landing: string | null;
};

/**
 * One sign-in as a browser walks it. The cookie jar is updated in place
 * (the sign-in cookie, then the session cookie). Never prints a cookie.
 */
export async function walkSignIn(options: {
  base: string;
  publicOrigin: string;
  standIn: StandIn;
  person: TestPerson;
  jar: Map<string, string>;
}): Promise<SignInWalk> {
  const { base, publicOrigin, standIn, jar } = options;
  const login = await fetch(base + "/auth/login", { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
  applySetCookies(jar, login.headers.getSetCookie());
  const location = login.headers.get("location") ?? "";
  if (login.status !== 302 || !location.startsWith(ENTRA_ORIGIN + "/")) {
    throw new Error("/auth/login answered " + login.status + " and did not send the browser to Entra's address");
  }
  standIn.issuer.signInAs(options.person);
  const authorize = await fetch(viaStandIn(location, standIn.url), { redirect: "manual" });
  const back = authorize.headers.get("location") ?? "";
  if (authorize.status !== 302 || !back.startsWith(publicOrigin + "/auth/callback?")) {
    throw new Error("the stand-in issuer answered " + authorize.status + " instead of sending the browser back to the callback");
  }
  const callback = await fetch(viaService(back, publicOrigin, base), { redirect: "manual", headers: { cookie: cookieHeader(jar) } });
  applySetCookies(jar, callback.headers.getSetCookie());
  return { authorizationUrl: new URL(location), callbackStatus: callback.status, landing: callback.headers.get("location") };
}
