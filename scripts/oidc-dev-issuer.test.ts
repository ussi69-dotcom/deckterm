// scripts/oidc-dev-issuer.ts: the pure parts of the development issuer
// (arguments, refusals, settings lines, the chooser and the sign-out answer).
// Opens no port.
import { afterEach, expect, test } from "bun:test";
import { lstat, mkdtemp, rm, stat, writeFile } from "node:fs/promises";
import { join } from "node:path";
import {
  createTestClientCredential,
  createTestIssuer,
} from "../backend/oidc-test-issuer";
import {
  DEV_CLIENT_ID,
  DEV_ISSUER_WARNING,
  DEV_PEOPLE,
  DEV_TENANT_ID,
  PERSON_PARAMETER,
  chooserPage,
  createDevIssuerHandler,
  decktermOrigin,
  parseDevIssuerArgs,
  postLogoutTarget,
  prepareKeyFolder,
  runtimeRefusal,
  settingsLines,
} from "./oidc-dev-issuer";

const tempDirs: string[] = [];
afterEach(async () => {
  await Promise.all(tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});
async function tempDir() {
  const dir = await mkdtemp(join(process.env.TMPDIR || "/tmp", "dk-di-"));
  tempDirs.push(dir);
  return dir;
}

const GOOD = ["--port", "4298", "--dir", "keys", "--deckterm", "http://localhost:4297"];

test("the warning says it signs in anybody as anybody", () => {
  expect(DEV_ISSUER_WARNING).toContain("DEVELOPMENT TOOL");
  expect(DEV_ISSUER_WARNING).toContain("anybody as anybody");
});

test("runs only in a development or test runtime", () => {
  expect(runtimeRefusal({ DECKTERM_RUNTIME_ENV: "development" })).toBeNull();
  expect(runtimeRefusal({ DECKTERM_RUNTIME_ENV: "test" })).toBeNull();
  for (const value of [undefined, "", "production", "dev", "Development", "ci"]) {
    expect(runtimeRefusal({ DECKTERM_RUNTIME_ENV: value })).toContain("refused");
  }
  // Other test markers do not count: only its own DECKTERM_RUNTIME_ENV.
  expect(runtimeRefusal({ NODE_ENV: "test", CI: "true" })).toContain("refused");
});

test("parses port, folder and DeckTerm origin", () => {
  const parsed = parseDevIssuerArgs(GOOD, "/work");
  expect(parsed).toEqual({
    ok: true,
    value: { host: "127.0.0.1", port: 4298, dir: "/work/keys", deckterm: "http://localhost:4297" },
  });
  const withEquals = parseDevIssuerArgs(["--port=4298", "--dir=/k", "--deckterm=http://localhost:4297/", "--host=127.0.0.1"], "/w");
  expect(withEquals.ok && withEquals.value).toEqual({
    host: "127.0.0.1",
    port: 4298,
    dir: "/k",
    deckterm: "http://localhost:4297",
  });
});

test("refuses every bind address but 127.0.0.1", () => {
  for (const host of ["0.0.0.0", "localhost", "::1", "127.0.0.2", "192.0.2.1", "::"]) {
    const parsed = parseDevIssuerArgs([...GOOD, "--host", host], "/w");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).toContain("listens only on 127.0.0.1");
  }
});

test("refuses a missing, bad or repeated argument without echoing it", () => {
  const cases: string[][] = [
    ["--dir", "k", "--deckterm", "http://localhost:4297"],
    ["--port", "0", "--dir", "k", "--deckterm", "http://localhost:4297"],
    ["--port", "65536", "--dir", "k", "--deckterm", "http://localhost:4297"],
    ["--port", "42x", "--dir", "k", "--deckterm", "http://localhost:4297"],
    ["--port", "4298", "--deckterm", "http://localhost:4297"],
    ["--port", "4298", "--dir", "k"],
    ["--port", "4298", "--port", "4299", "--dir", "k", "--deckterm", "http://localhost:4297"],
    ["--port", "--dir", "k", "--deckterm", "http://localhost:4297"],
    [...GOOD, "--secret-looking-value"],
    [...GOOD, "--help"],
  ];
  for (const argv of cases) {
    const parsed = parseDevIssuerArgs(argv, "/w");
    expect(parsed.ok).toBe(false);
    if (!parsed.ok) expect(parsed.error).not.toContain("secret-looking-value");
  }
});

test("DeckTerm must be a bare origin on another host name than the issuer", () => {
  expect(decktermOrigin("http://localhost:4297")).toEqual({ ok: true, value: "http://localhost:4297" });
  expect(decktermOrigin("https://deckterm.example.test")).toEqual({ ok: true, value: "https://deckterm.example.test" });
  for (const bad of [
    "http://127.0.0.1:4297",
    "http://localhost:4297/app",
    "http://localhost:4297/?x=1",
    "http://user:pw@localhost:4297",
    "ftp://localhost",
    "localhost:4297",
    "not a url",
  ]) {
    expect(decktermOrigin(bad).ok).toBe(false);
  }
});

test("the key folder is made with mode 0700; a non-empty folder or a file is refused", async () => {
  const parent = await tempDir();
  const fresh = join(parent, "k");
  expect(await prepareKeyFolder(fresh)).toBeNull();
  expect((await stat(fresh)).mode & 0o777).toBe(0o700);

  const empty = join(parent, "e");
  await prepareKeyFolder(empty);
  expect(await prepareKeyFolder(empty)).toBeNull();

  await writeFile(join(fresh, "x"), "");
  expect(await prepareKeyFolder(fresh)).toContain("not empty");

  const aFile = join(parent, "f");
  await writeFile(aFile, "");
  expect(await prepareKeyFolder(aFile)).toContain("not a folder");

  expect(await prepareKeyFolder(join(parent, "missing", "k"))).toContain("parent folder must exist");
  expect(await lstat(join(parent, "missing")).catch(() => null)).toBeNull();
});

test("settings lines hold paths and IDs only, and the switches DeckTerm needs", () => {
  const lines = settingsLines({
    issuer: "http://127.0.0.1:4298/" + DEV_TENANT_ID + "/v2.0",
    deckterm: "http://localhost:4297",
    keyFile: "/k/client-key.pem",
    certFile: "/k/client-cert.pem",
  });
  expect(lines).toContain("DECKTERM_OIDC_REQUIRED=1");
  expect(lines).toContain("DECKTERM_OIDC_DEV_ALLOW_HTTP=1");
  expect(lines).toContain("DECKTERM_RUNTIME_ENV=development");
  expect(lines).toContain("DECKTERM_OIDC_REDIRECT_URI=http://localhost:4297/auth/callback");
  expect(lines).toContain("TRUSTED_ORIGINS=http://localhost:4297");
  expect(lines).toContain("DECKTERM_OIDC_CLIENT_KEY_FILE=/k/client-key.pem");
  expect(lines.join("\n")).not.toContain("BEGIN");
  for (const line of lines) expect(line).toMatch(/^[A-Z_]+=\S+$/);
});

test("the test people are made up", () => {
  expect(DEV_PEOPLE).toHaveLength(3);
  for (const person of DEV_PEOPLE) {
    expect(person.email.endsWith("@example.test")).toBe(true);
    expect(person.oid.startsWith("00000000-0000-4000-8000-")).toBe(true);
  }
});

test("the chooser page has one plain link per person and no script", async () => {
  const url = new URL("http://127.0.0.1:4298/t/oauth2/v2.0/authorize?client_id=c&state=a%22b");
  const response = chooserPage(url);
  const html = await response.text();
  expect(response.headers.get("content-security-policy")).toContain("default-src 'none'");
  expect(html.toLowerCase()).not.toContain("<script");
  expect(html).toContain("anybody as anybody");
  for (let n = 1; n <= 3; n++) expect(html).toContain(PERSON_PARAMETER + "=" + n);
  expect(html).not.toContain('a"b');
});

test("sign-out returns only to DeckTerm's own origin", () => {
  const origin = "http://localhost:4297";
  expect(postLogoutTarget("http://localhost:4297/auth/signed-out", origin)).toBe("http://localhost:4297/auth/signed-out");
  expect(postLogoutTarget("http://evil.example.test/auth/signed-out", origin)).toBeNull();
  expect(postLogoutTarget("http://localhost:4299/auth/signed-out", origin)).toBeNull();
  expect(postLogoutTarget("//localhost:4297/x", origin)).toBeNull();
  expect(postLogoutTarget(null, origin)).toBeNull();
});

test("the handler shows the chooser, signs in the chosen person and keeps the issuer's checks", async () => {
  const credential = await createTestClientCredential();
  const redirectUri = "http://localhost:4297/auth/callback";
  const issuer = await createTestIssuer({
    clientId: DEV_CLIENT_ID,
    tenantId: DEV_TENANT_ID,
    redirectUris: [redirectUri],
    clientCertificate: { der: credential.certificateDer, publicKey: credential.publicKey },
    baseUrl: "http://127.0.0.1:4298",
  });
  const handler = createDevIssuerHandler(issuer, {
    clientId: DEV_CLIENT_ID,
    redirectUri,
    deckterm: "http://localhost:4297",
  });
  const authorize = new URL(issuer.authorizationEndpoint);
  authorize.search = new URLSearchParams({
    client_id: DEV_CLIENT_ID,
    redirect_uri: redirectUri,
    response_type: "code",
    response_mode: "query",
    scope: "openid profile",
    code_challenge: "A".repeat(43),
    code_challenge_method: "S256",
    state: "s",
    nonce: "n",
  }).toString();

  const chooser = await handler(new Request(authorize.href));
  expect(chooser.status).toBe(200);
  expect(await chooser.text()).toContain("Choose a test person");

  const chosen = new URL(authorize);
  chosen.searchParams.set(PERSON_PARAMETER, "2");
  const back = await handler(new Request(chosen.href));
  expect(back.status).toBe(302);
  const location = new URL(back.headers.get("location")!);
  expect(location.origin + location.pathname).toBe(redirectUri);
  expect(location.searchParams.get("code")).toBeTruthy();
  expect(location.searchParams.has(PERSON_PARAMETER)).toBe(false);

  const unknownPerson = new URL(authorize);
  unknownPerson.searchParams.set(PERSON_PARAMETER, "9");
  expect((await handler(new Request(unknownPerson.href))).status).toBe(400);

  // An unknown redirect address gets the test issuer's own error, not the chooser.
  const foreign = new URL(authorize);
  foreign.searchParams.set("redirect_uri", "http://evil.example.test/auth/callback");
  const refused = await handler(new Request(foreign.href));
  expect(refused.status).toBe(400);

  const logout = new URL(issuer.endSessionEndpoint);
  logout.searchParams.set("post_logout_redirect_uri", "http://localhost:4297/auth/signed-out");
  const out = await handler(new Request(logout.href));
  expect(out.status).toBe(302);
  expect(out.headers.get("location")).toBe("http://localhost:4297/auth/signed-out");
  logout.searchParams.set("post_logout_redirect_uri", "http://evil.example.test/");
  const stay = await handler(new Request(logout.href));
  expect(stay.status).toBe(200);

  const discovery = await handler(new Request(issuer.discoveryUrl));
  expect((await discovery.json()).issuer).toBe("http://127.0.0.1:4298/" + DEV_TENANT_ID + "/v2.0");
});
