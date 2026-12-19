import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { chmod, mkdtemp, rm, symlink, writeFile, mkdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OIDC_SESSION_DEFAULTS,
  OIDC_SIGN_IN_READY,
  OIDC_SUBJECT_CLAIM,
  checkOidcAtStartup,
  nodeOidcFileAccess,
  oidcConfigFingerprint,
  oidcSignInRequested,
  validateOidcConfig,
  type OidcFileAccess,
  type OidcFileStat,
} from "./oidc-config";
import {
  createTestClientCredential,
  type TestClientCredential,
} from "../oidc-test-issuer";
import type { StartupProblem } from "../startup-config";

// Pure validator: every case passes its own env object and, unless it says
// otherwise, an in-memory file seam. Nothing here reads process.env or .env.

const TENANT = "4f7d1c2e-0000-4000-8000-00000000c0de";
const OTHER_TENANT = "9a8b7c6d-0000-4000-8000-000000000bad";
const CLIENT = "6a1b2c3d-0000-4000-8000-000000000001";
const ORIGIN = "https://deckterm.example.test";
const ISSUER = `https://login.microsoftonline.com/${TENANT}/v2.0`;
const KEY_PATH = "/example/oidc/client-key.pem";
const CERT_PATH = "/example/oidc/client-cert.pem";
const SERVICE_UID = 1000;

/** PEM text built from parts, so this file holds no literal key header. */
function pemText(label: string, body: string): string {
  const dashes = "-".repeat(5);
  return `${dashes}BEGIN ${label}${dashes}\n${body}\n${dashes}END ${label}${dashes}\n`;
}

let credential: TestClientCredential;
let otherCredential: TestClientCredential;
let shortCredential: TestClientCredential;
let ecKeyPem: string;

beforeAll(async () => {
  // Made in memory for this run; no key or certificate file is committed.
  [credential, otherCredential, shortCredential] = await Promise.all([
    createTestClientCredential(),
    createTestClientCredential(),
    createTestClientCredential({ modulusLength: 1024 }),
  ]);
  const ec = (await crypto.subtle.generateKey(
    { name: "ECDSA", namedCurve: "P-256" },
    true,
    ["sign"],
  )) as CryptoKeyPair;
  const der = Buffer.from(await crypto.subtle.exportKey("pkcs8", ec.privateKey));
  ecKeyPem = pemText("PRIVATE KEY", der.toString("base64"));
});

function validEnv(extra: Record<string, string | undefined> = {}) {
  return {
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: ISSUER,
    DECKTERM_OIDC_TENANT_ID: TENANT,
    DECKTERM_OIDC_CLIENT_ID: CLIENT,
    DECKTERM_OIDC_CLIENT_KEY_FILE: KEY_PATH,
    DECKTERM_OIDC_CLIENT_CERT_FILE: CERT_PATH,
    DECKTERM_OIDC_REDIRECT_URI: `${ORIGIN}/auth/callback`,
    DECKTERM_PUBLISH_MODE: "nginx",
    TRUSTED_ORIGINS: ORIGIN,
    ...extra,
  };
}

type FakeEntry = {
  content?: string;
  stat?: Partial<OidcFileStat>;
  lstatError?: string;
  openError?: string;
  /** What fstat on the opened file reports instead (a swap after lstat). */
  openedStat?: Partial<OidcFileStat>;
};

/** An in-memory file seam that records every call. */
function fakeFiles(entries: Record<string, FakeEntry>) {
  const calls: string[] = [];
  let nextIno = 100;
  const inodes = new Map<string, number>();
  const base = (path: string, entry: FakeEntry): OidcFileStat => {
    if (!inodes.has(path)) inodes.set(path, nextIno++);
    return {
      isFile: true,
      isSymbolicLink: false,
      mode: 0o100600,
      uid: SERVICE_UID,
      dev: 1,
      ino: inodes.get(path)!,
      size: Buffer.byteLength(entry.content ?? ""),
      ...entry.stat,
    };
  };
  const files: OidcFileAccess = {
    lstat(path) {
      calls.push(`lstat ${path}`);
      const entry = entries[path];
      if (!entry) return null;
      if (entry.lstatError) throw Object.assign(new Error("lstat failed"), { code: entry.lstatError });
      return base(path, entry);
    },
    openNoFollow(path) {
      calls.push(`open ${path}`);
      const entry = entries[path];
      if (!entry || entry.openError) {
        throw Object.assign(new Error("open failed"), { code: entry?.openError ?? "ENOENT" });
      }
      return {
        stat: () => ({ ...base(path, entry), ...entry.openedStat }),
        read: (maxBytes) => Buffer.from(entry.content ?? "").subarray(0, maxBytes),
        close: () => {
          calls.push(`close ${path}`);
        },
      };
    },
    serviceUid: () => SERVICE_UID,
  };
  return { files, calls };
}

function goodFiles(overrides: Record<string, FakeEntry> = {}) {
  return fakeFiles({
    [KEY_PATH]: { content: credential.privateKeyPem },
    [CERT_PATH]: { content: credential.certificatePem, stat: { mode: 0o100644 } },
    ...overrides,
  });
}

/** A seam that fails the test if anything touches a file. */
const NO_FILES: OidcFileAccess = {
  lstat() {
    throw new Error("no file may be read");
  },
  openNoFollow() {
    throw new Error("no file may be read");
  },
  serviceUid() {
    throw new Error("no file may be read");
  },
};

async function errorsFor(
  env: Record<string, string | undefined>,
  files: OidcFileAccess = goodFiles().files,
) {
  const { problems } = await validateOidcConfig(env, { files });
  return problems.filter((p) => p.level === "error");
}

/** Every refusal names its setting and says what to do. */
function expectRefusal(problems: StartupProblem[], key: string): StartupProblem {
  const found = problems.find((p) => p.key === key && p.level === "error");
  expect(found).toBeDefined();
  expect(found!.problem.length).toBeGreaterThan(10);
  expect(found!.fix.length).toBeGreaterThan(10);
  return found!;
}

/** 40 characters from the middle of a PEM body: they must never appear anywhere. */
function keyBodySample(pem: string): string {
  const body = pem
    .split("\n")
    .filter((line) => line && !line.startsWith("-"))
    .join("");
  const middle = Math.floor(body.length / 2);
  return body.slice(middle - 20, middle + 20);
}

describe("validateOidcConfig", () => {
  test("flag unset returns null and reads no file", async () => {
    for (const value of [undefined, "", "0"]) {
      const env = validEnv({ DECKTERM_OIDC_REQUIRED: value });
      expect(oidcSignInRequested(env)).toBe(false);
      expect(await validateOidcConfig(env, { files: NO_FILES })).toEqual({
        problems: [],
        config: null,
      });
      // The start-up call adds nothing either.
      expect(await checkOidcAtStartup(env, { files: NO_FILES })).toEqual({
        problems: [],
        config: null,
      });
    }
  });

  test("a complete Entra configuration returns a non-extractable key, the thumbprint and the fingerprint", async () => {
    const { files, calls } = goodFiles();
    const { problems, config } = await validateOidcConfig(validEnv(), { files });
    expect(problems).toEqual([]);
    expect(config).not.toBeNull();
    expect(config!.issuer).toBe(ISSUER);
    expect(config!.tenantId).toBe(TENANT);
    expect(config!.clientId).toBe(CLIENT);
    expect(config!.redirectUri).toBe(`${ORIGIN}/auth/callback`);
    expect(config!.subjectClaim).toBe("oid");
    expect(config!.sessionMaxHours).toBe(12);
    expect(config!.sessionIdleMinutes).toBe(120);
    expect(config!.devAllowHttp).toBe(false);
    expect(config!.credential.certificateThumbprintS256).toBe(credential.thumbprintS256);
    const key = config!.credential.privateKey;
    expect(key.type).toBe("private");
    expect(key.extractable).toBe(false);
    expect(key.usages).toEqual(["sign"]);
    expect(key.algorithm.name).toBe("RSA-PSS");
    await expect(crypto.subtle.exportKey("pkcs8", key)).rejects.toThrow();
    expect(config!.fingerprint).toBe(
      oidcConfigFingerprint({ issuer: ISSUER, tenantId: TENANT, clientId: CLIENT, subjectClaim: "oid" }),
    );
    expect(Object.isFrozen(config)).toBe(true);
    // Nothing of the key leaves the module except the key object.
    expect(JSON.stringify(config)).not.toContain(keyBodySample(credential.privateKeyPem));
    // Both files were opened without following a link and closed again.
    expect(calls).toEqual([
      `lstat ${KEY_PATH}`, `open ${KEY_PATH}`, `close ${KEY_PATH}`,
      `lstat ${CERT_PATH}`, `open ${CERT_PATH}`, `close ${CERT_PATH}`,
    ]);
  });

  test("DECKTERM_OIDC_REQUIRED with a value other than 1 is refused without reading a file", async () => {
    for (const value of ["true", "yes", "2", " 1"]) {
      const { problems, config } = await validateOidcConfig(
        validEnv({ DECKTERM_OIDC_REQUIRED: value }),
        { files: NO_FILES },
      );
      expect(config).toBeNull();
      expect(problems).toHaveLength(1);
      expectRefusal(problems, "DECKTERM_OIDC_REQUIRED");
    }
  });

  test("refused together with CF_ACCESS_REQUIRED=1", async () => {
    const found = await errorsFor(validEnv({ CF_ACCESS_REQUIRED: "1" }));
    expect(found.map((p) => p.key)).toEqual(["CF_ACCESS_REQUIRED"]);
    expectRefusal(found, "CF_ACCESS_REQUIRED");
  });

  test("refused with DECKTERM_PUBLISH_MODE=cloudflare-tunnel", async () => {
    const found = await errorsFor(validEnv({ DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }));
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_PUBLISH_MODE"]);
    expectRefusal(found, "DECKTERM_PUBLISH_MODE");
  });

  test("refused with DECKTERM_LEGACY_NO_BOOTSTRAP=1, in development as well", async () => {
    for (const runtime of [undefined, "development"]) {
      const found = await errorsFor(
        validEnv({ DECKTERM_LEGACY_NO_BOOTSTRAP: "1", DECKTERM_RUNTIME_ENV: runtime }),
      );
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_LEGACY_NO_BOOTSTRAP"]);
      expectRefusal(found, "DECKTERM_LEGACY_NO_BOOTSTRAP");
    }
  });

  test("refused with DECKTERM_BOOTSTRAP_ADMIN_EMAIL, without repeating the address", async () => {
    const address = "owner.person@example.test";
    const found = await errorsFor(validEnv({ DECKTERM_BOOTSTRAP_ADMIN_EMAIL: address }));
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_BOOTSTRAP_ADMIN_EMAIL"]);
    expectRefusal(found, "DECKTERM_BOOTSTRAP_ADMIN_EMAIL");
    expect(JSON.stringify(found)).not.toContain(address);
  });

  test("profile other than entra refused", async () => {
    for (const profile of ["generic", "Entra", "azure", "google"]) {
      const found = await errorsFor(validEnv({ DECKTERM_OIDC_PROFILE: profile }));
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_PROFILE"]);
      expectRefusal(found, "DECKTERM_OIDC_PROFILE");
    }
    // entra is the default.
    expect(await errorsFor(validEnv({ DECKTERM_OIDC_PROFILE: undefined }))).toEqual([]);
  });

  test("refused without TRUSTED_ORIGINS", async () => {
    for (const origins of [undefined, "", "  "]) {
      const found = await errorsFor(validEnv({ TRUSTED_ORIGINS: origins }));
      expect(found.map((p) => p.key)).toEqual(["TRUSTED_ORIGINS"]);
      expectRefusal(found, "TRUSTED_ORIGINS");
    }
  });

  test("every missing value is named at once", async () => {
    const found = await errorsFor({ DECKTERM_OIDC_REQUIRED: "1" }, NO_FILES);
    expect(found.map((p) => p.key).sort()).toEqual([
      "DECKTERM_OIDC_CLIENT_CERT_FILE",
      "DECKTERM_OIDC_CLIENT_ID",
      "DECKTERM_OIDC_CLIENT_KEY_FILE",
      "DECKTERM_OIDC_ISSUER",
      "DECKTERM_OIDC_REDIRECT_URI",
      "DECKTERM_OIDC_TENANT_ID",
      "TRUSTED_ORIGINS",
    ]);
    for (const p of found) expectRefusal([p], p.key);
  });

  test("common, organizations and consumers issuers are refused", async () => {
    for (const name of ["common", "organizations", "consumers", "Common", "ORGANIZATIONS"]) {
      const found = await errorsFor(
        validEnv({ DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${name}/v2.0` }),
      );
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_ISSUER"]);
      expect(expectRefusal(found, "DECKTERM_OIDC_ISSUER").problem).toContain("multi-tenant");
      // The same names as the tenant ID are refused too.
      const asTenant = await errorsFor(validEnv({ DECKTERM_OIDC_TENANT_ID: name }));
      expect(asTenant.map((p) => p.key)).toContain("DECKTERM_OIDC_TENANT_ID");
    }
  });

  test("an issuer with a malformed percent escape is one plain refusal, never an exception", async () => {
    for (const segment of ["%E0", "%", "%zz", "abc%E0%A4"]) {
      const result = await validateOidcConfig(
        validEnv({ DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${segment}/v2.0` }),
        { files: goodFiles().files },
      );
      const found = result.problems.filter((p) => p.level === "error");
      expect(result.config).toBeNull();
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_ISSUER"]);
      expectRefusal(found, "DECKTERM_OIDC_ISSUER");
    }
  });

  test("issuer tenant differs from DECKTERM_OIDC_TENANT_ID", async () => {
    const found = await errorsFor(
      validEnv({ DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0` }),
    );
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_ISSUER"]);
    expect(expectRefusal(found, "DECKTERM_OIDC_ISSUER").problem).toContain("differs");
  });

  test("an issuer that only looks like the tenant's issuer is refused", async () => {
    const lookalikes = [
      `${ISSUER}/`,
      `${ISSUER}/extra`,
      `${ISSUER}?x=1`,
      `${ISSUER}#x`,
      `https://login.microsoftonline.com/${TENANT}/v2.0/../v2.0`,
      `https://login.microsoftonline.com/${TENANT}/V2.0`,
      `https://login.microsoftonline.com/${TENANT}`,
      `https://login.microsoftonline.com/${TENANT.toUpperCase()}/v2.0`,
      `https://LOGIN.microsoftonline.com/${TENANT}/v2.0`,
      `https://login.microsoftonline.com./${TENANT}/v2.0`,
      `https://login.microsoftonline.com:443/${TENANT}/v2.0`,
      `https://login.microsoftonline.com:8443/${TENANT}/v2.0`,
      `https://user@login.microsoftonline.com/${TENANT}/v2.0`,
      `https://login.microsoftonline.com@evil.example.test/${TENANT}/v2.0`,
      `https://login.microsoftonline.com.evil.example.test/${TENANT}/v2.0`,
      `https://evil.example.test/login.microsoftonline.com/${TENANT}/v2.0`,
      `https://login.microsoft.com/${TENANT}/v2.0`,
      `https://sts.windows.net/${TENANT}/`,
      ` ${ISSUER}`,
      `http://login.microsoftonline.com/${TENANT}/v2.0`,
      `ftp://login.microsoftonline.com/${TENANT}/v2.0`,
      "not a url",
    ];
    for (const issuer of lookalikes) {
      const found = await errorsFor(validEnv({ DECKTERM_OIDC_ISSUER: issuer }));
      expect({ issuer, keys: found.map((p) => p.key) }).toEqual({
        issuer,
        keys: ["DECKTERM_OIDC_ISSUER"],
      });
      expectRefusal(found, "DECKTERM_OIDC_ISSUER");
    }
  });

  test("tenant and client IDs must be GUIDs in lower case", async () => {
    for (const value of ["not-a-guid", TENANT.toUpperCase(), `{${TENANT}}`, "contoso.onmicrosoft.com"]) {
      const tenant = await errorsFor(validEnv({ DECKTERM_OIDC_TENANT_ID: value }));
      expect(tenant.map((p) => p.key)).toContain("DECKTERM_OIDC_TENANT_ID");
      expectRefusal(tenant, "DECKTERM_OIDC_TENANT_ID");
      const client = await errorsFor(validEnv({ DECKTERM_OIDC_CLIENT_ID: value }));
      expect(client.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_ID"]);
    }
  });

  test("http issuer refused outside development/test or off loopback", async () => {
    const devIssuer = `http://127.0.0.1:9123/${TENANT}/v2.0`;
    const devEnv = {
      DECKTERM_OIDC_ISSUER: devIssuer,
      DECKTERM_OIDC_REDIRECT_URI: "http://localhost:4291/auth/callback",
      TRUSTED_ORIGINS: "http://localhost:4291",
      DECKTERM_PUBLISH_MODE: "local",
    };
    // All three conditions: development (or test) runtime, loopback, the flag.
    expect(
      await errorsFor(validEnv({ ...devEnv, DECKTERM_RUNTIME_ENV: "development", DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" })),
    ).toEqual([]);
    expect(
      await errorsFor(validEnv({ ...devEnv, NODE_ENV: "test", DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" })),
    ).toEqual([]);
    const { config } = await validateOidcConfig(
      validEnv({ ...devEnv, DECKTERM_RUNTIME_ENV: "development", DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" }),
      { files: goodFiles().files },
    );
    expect(config!.devAllowHttp).toBe(true);

    // Missing any one of them refuses both http addresses.
    for (const extra of [
      { DECKTERM_RUNTIME_ENV: "development" },
      { DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" },
      { DECKTERM_RUNTIME_ENV: "production", DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" },
    ]) {
      const found = await errorsFor(validEnv({ ...devEnv, ...extra }));
      expect(found.map((p) => p.key).sort()).toEqual([
        "DECKTERM_OIDC_ISSUER",
        "DECKTERM_OIDC_REDIRECT_URI",
      ]);
      expect(expectRefusal(found, "DECKTERM_OIDC_ISSUER").problem).toContain("plain http");
    }
    // Off loopback, even with both: a name that only starts with 127. is not loopback.
    for (const host of ["issuer.example.test", "127.0.0.1.example.test", "10.0.0.5", "0.0.0.0"]) {
      const found = await errorsFor(
        validEnv({
          ...devEnv,
          DECKTERM_RUNTIME_ENV: "development",
          DECKTERM_OIDC_DEV_ALLOW_HTTP: "1",
          DECKTERM_OIDC_ISSUER: `http://${host}:9123/${TENANT}/v2.0`,
        }),
      );
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_ISSUER"]);
    }
    // In development the loopback issuer still has to carry the pinned tenant.
    const otherTenant = await errorsFor(
      validEnv({
        ...devEnv,
        DECKTERM_RUNTIME_ENV: "development",
        DECKTERM_OIDC_DEV_ALLOW_HTTP: "1",
        DECKTERM_OIDC_ISSUER: `http://127.0.0.1:9123/${OTHER_TENANT}/v2.0`,
      }),
    );
    expect(otherTenant.map((p) => p.key)).toEqual(["DECKTERM_OIDC_ISSUER"]);
  });

  test("DECKTERM_OIDC_DEV_ALLOW_HTTP outside development is a warning that grants nothing; another value is refused", async () => {
    const { problems, config } = await validateOidcConfig(
      validEnv({ DECKTERM_OIDC_DEV_ALLOW_HTTP: "1" }),
      { files: goodFiles().files },
    );
    expect(problems.filter((p) => p.level === "error")).toEqual([]);
    expect(problems.map((p) => [p.level, p.key])).toEqual([
      ["warning", "DECKTERM_OIDC_DEV_ALLOW_HTTP"],
    ]);
    expect(config!.devAllowHttp).toBe(false);
    const found = await errorsFor(validEnv({ DECKTERM_OIDC_DEV_ALLOW_HTTP: "yes" }));
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_DEV_ALLOW_HTTP"]);
  });

  test("the redirect URI's origin must be in TRUSTED_ORIGINS, compared after parsing", async () => {
    const refused = [
      "https://other.example.test/auth/callback",
      "https://deckterm.example.test.evil.example.test/auth/callback",
      "https://deckterm.example.test@evil.example.test/auth/callback",
      "https://deckterm.example.test:8443/auth/callback",
      "https://example.test/auth/callback",
    ];
    for (const redirect of refused) {
      const found = await errorsFor(validEnv({ DECKTERM_OIDC_REDIRECT_URI: redirect }));
      expect({ redirect, keys: found.map((p) => p.key) }).toEqual({
        redirect,
        keys: ["DECKTERM_OIDC_REDIRECT_URI"],
      });
    }
    // A trusted origin that is a prefix of the redirect's origin is not a match.
    const prefix = await errorsFor(
      validEnv({
        TRUSTED_ORIGINS: "https://deckterm.example.test",
        DECKTERM_OIDC_REDIRECT_URI: "https://deckterm.example.test.example.org/auth/callback",
      }),
    );
    expect(prefix.map((p) => p.key)).toEqual(["DECKTERM_OIDC_REDIRECT_URI"]);
    // Several trusted origins with spaces: the second one matches.
    expect(
      await errorsFor(
        validEnv({
          TRUSTED_ORIGINS: "https://first.example.test , https://deckterm.example.test",
        }),
      ),
    ).toEqual([]);
  });

  test("the redirect URI must be exactly an https origin followed by /auth/callback", async () => {
    for (const redirect of [
      `${ORIGIN}/auth/callback/`,
      `${ORIGIN}/auth/other`,
      `${ORIGIN}/auth/callback?next=/`,
      `${ORIGIN}/auth/callback#x`,
      "https://DeckTerm.example.test/auth/callback",
      "http://deckterm.example.test/auth/callback",
      "javascript:alert(1)",
      "/auth/callback",
    ]) {
      const found = await errorsFor(validEnv({ DECKTERM_OIDC_REDIRECT_URI: redirect }));
      expect({ redirect, keys: found.map((p) => p.key) }).toEqual({
        redirect,
        keys: ["DECKTERM_OIDC_REDIRECT_URI"],
      });
      expectRefusal(found, "DECKTERM_OIDC_REDIRECT_URI");
    }
  });

  test("session lengths default to 12 hours and 120 minutes and are range-checked", async () => {
    expect(OIDC_SESSION_DEFAULTS).toEqual({ maxHours: 12, idleMinutes: 120 });
    const custom = await validateOidcConfig(
      validEnv({ DECKTERM_SESSION_MAX_HOURS: "8", DECKTERM_SESSION_IDLE_MINUTES: "30" }),
      { files: goodFiles().files },
    );
    expect(custom.config!.sessionMaxHours).toBe(8);
    expect(custom.config!.sessionIdleMinutes).toBe(30);
    for (const [key, value] of [
      ["DECKTERM_SESSION_MAX_HOURS", "0"],
      ["DECKTERM_SESSION_MAX_HOURS", "169"],
      ["DECKTERM_SESSION_MAX_HOURS", "1.5"],
      ["DECKTERM_SESSION_MAX_HOURS", "twelve"],
      ["DECKTERM_SESSION_IDLE_MINUTES", "4"],
      ["DECKTERM_SESSION_IDLE_MINUTES", "-1"],
      ["DECKTERM_SESSION_IDLE_MINUTES", "721"],
    ]) {
      const found = await errorsFor(validEnv({ [key]: value }));
      expect({ key, value, keys: found.map((p) => p.key) }).toEqual({ key, value, keys: [key] });
    }
  });
});

describe("the key and certificate files", () => {
  test("key file mode 0644 refused", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oidc-"));
    try {
      const keyPath = join(dir, "key.pem");
      const certPath = join(dir, "cert.pem");
      await writeFile(keyPath, credential.privateKeyPem, { mode: 0o600 });
      await writeFile(certPath, credential.certificatePem, { mode: 0o644 });
      const env = validEnv({
        DECKTERM_OIDC_CLIENT_KEY_FILE: keyPath,
        DECKTERM_OIDC_CLIENT_CERT_FILE: certPath,
      });
      // The real file system, 0600: accepted.
      const ok = await validateOidcConfig(env, { files: nodeOidcFileAccess });
      expect(ok.problems).toEqual([]);
      expect(ok.config).not.toBeNull();
      for (const mode of [0o644, 0o640, 0o604, 0o660]) {
        await chmod(keyPath, mode);
        const found = await errorsFor(env, nodeOidcFileAccess);
        expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_KEY_FILE"]);
        const refusal = expectRefusal(found, "DECKTERM_OIDC_CLIENT_KEY_FILE");
        expect(refusal.problem).toContain(keyPath);
        expect(refusal.fix).toContain("chmod 600");
        expect(JSON.stringify(found)).not.toContain(keyBodySample(credential.privateKeyPem));
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("a symbolic link to a good key is refused on the real file system", async () => {
    const dir = await mkdtemp(join(tmpdir(), "oidc-"));
    try {
      const realKey = join(dir, "real-key.pem");
      const linkKey = join(dir, "key.pem");
      const certPath = join(dir, "cert.pem");
      await writeFile(realKey, credential.privateKeyPem, { mode: 0o600 });
      await symlink(realKey, linkKey);
      await writeFile(certPath, credential.certificatePem, { mode: 0o644 });
      const found = await errorsFor(
        validEnv({ DECKTERM_OIDC_CLIENT_KEY_FILE: linkKey, DECKTERM_OIDC_CLIENT_CERT_FILE: certPath }),
        nodeOidcFileAccess,
      );
      expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_KEY_FILE"]);
      expect(expectRefusal(found, "DECKTERM_OIDC_CLIENT_KEY_FILE").problem).toContain("symbolic link");
      // The certificate is public but must still be a regular file.
      const certLink = join(dir, "cert-link.pem");
      await symlink(certPath, certLink);
      const folder = join(dir, "folder.pem");
      await mkdir(folder);
      for (const path of [certLink, folder]) {
        const cert = await errorsFor(
          validEnv({ DECKTERM_OIDC_CLIENT_KEY_FILE: realKey, DECKTERM_OIDC_CLIENT_CERT_FILE: path }),
          nodeOidcFileAccess,
        );
        expect(cert.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_CERT_FILE"]);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("the key file follows the bootstrap token file's rule: lstat, no link, same file when opened, owner, mode", async () => {
    const cases: Array<[string, FakeEntry, string]> = [
      ["a link", { content: credential.privateKeyPem, stat: { isSymbolicLink: true, isFile: false } }, "symbolic link"],
      ["a folder", { stat: { isFile: false } }, "not a regular file"],
      ["unreadable", { lstatError: "EACCES" }, "EACCES"],
      ["a link swapped in before open", { content: credential.privateKeyPem, openError: "ELOOP" }, "ELOOP"],
      ["another file after lstat", { content: credential.privateKeyPem, openedStat: { ino: 99999 } }, "changed"],
      ["a FIFO after lstat", { content: credential.privateKeyPem, openedStat: { isFile: false } }, "changed"],
      ["another owner", { content: credential.privateKeyPem, stat: { uid: SERVICE_UID + 1 } }, "not owned"],
      ["group-readable", { content: credential.privateKeyPem, stat: { mode: 0o100640 } }, "group or others"],
      ["empty", { content: "" }, "empty"],
      ["huge", { content: credential.privateKeyPem, stat: { size: 10 * 1024 * 1024 } }, "too large"],
    ];
    for (const [name, entry, words] of cases) {
      const { files, calls } = goodFiles({ [KEY_PATH]: entry });
      const found = await errorsFor(validEnv(), files);
      expect({ name, keys: found.map((p) => p.key) }).toEqual({
        name,
        keys: ["DECKTERM_OIDC_CLIENT_KEY_FILE"],
      });
      const refusal = expectRefusal(found, "DECKTERM_OIDC_CLIENT_KEY_FILE");
      expect({ name, problem: refusal.problem.includes(words) }).toEqual({ name, problem: true });
      expect(refusal.problem).toContain(KEY_PATH);
      expect(JSON.stringify(found)).not.toContain(keyBodySample(credential.privateKeyPem));
      // Every file that was opened was closed.
      const opened = calls.filter((c) => c.startsWith("open ") && !(entry.openError && c.endsWith(KEY_PATH)));
      expect(calls.filter((c) => c.startsWith("close ")).length).toBe(opened.length);
    }
  });

  test("a relative or missing key or certificate path is refused, naming the path", async () => {
    const seam = goodFiles();
    const relative = await errorsFor(
      validEnv({ DECKTERM_OIDC_CLIENT_KEY_FILE: "keys/client-key.pem" }),
      seam.files,
    );
    expect(relative.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_KEY_FILE"]);
    expect(expectRefusal(relative, "DECKTERM_OIDC_CLIENT_KEY_FILE").problem).toContain("absolute");
    expect(seam.calls.some((call) => call.includes("keys/client-key.pem"))).toBe(false);

    const { files } = fakeFiles({});
    const missing = await errorsFor(validEnv(), files);
    expect(missing.map((p) => p.key).sort()).toEqual([
      "DECKTERM_OIDC_CLIENT_CERT_FILE",
      "DECKTERM_OIDC_CLIENT_KEY_FILE",
    ]);
    expect(expectRefusal(missing, "DECKTERM_OIDC_CLIENT_KEY_FILE").problem).toContain(KEY_PATH);
    expect(expectRefusal(missing, "DECKTERM_OIDC_CLIENT_CERT_FILE").problem).toContain(CERT_PATH);
  });

  test("key in BEGIN RSA PRIVATE KEY form refused with the conversion command in the message", async () => {
    const body = "MIIEowIBAAKCAQEAsecretlookingbody0123456789abcdefABCDEF";
    const { files } = goodFiles({ [KEY_PATH]: { content: pemText("RSA PRIVATE KEY", body) } });
    const found = await errorsFor(validEnv(), files);
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_KEY_FILE"]);
    const refusal = expectRefusal(found, "DECKTERM_OIDC_CLIENT_KEY_FILE");
    expect(refusal.fix).toContain("openssl pkcs8 -topk8 -nocrypt -in");
    expect(refusal.problem).toContain("PKCS#1");
    expect(JSON.stringify(found)).not.toContain(body);
  });

  test("encrypted, non-RSA, short and unreadable keys are refused without echoing the file", async () => {
    const encryptedBody = "MIIFHDBOBgkqhkiG9w0BBQ0wQTApBgkqencryptedbodyXYZ";
    const cases: Array<[string, string, string]> = [
      ["encrypted", pemText("ENCRYPTED PRIVATE KEY", encryptedBody), "pass phrase"],
      ["EC key", ecKeyPem, "RSA private key"],
      ["1024-bit RSA", shortCredential.privateKeyPem, "2048"],
      ["garbage", pemText("PRIVATE KEY", "bm90IGEga2V5IGF0IGFsbA=="), "RSA private key"],
      ["no PEM", "just some text that is not a key", "exactly one PEM private key"],
      ["two keys", credential.privateKeyPem + otherCredential.privateKeyPem, "exactly one PEM private key"],
    ];
    for (const [name, content, words] of cases) {
      const { files } = goodFiles({ [KEY_PATH]: { content } });
      const found = await errorsFor(validEnv(), files);
      expect({ name, keys: found.map((p) => p.key) }).toEqual({
        name,
        keys: ["DECKTERM_OIDC_CLIENT_KEY_FILE"],
      });
      const refusal = expectRefusal(found, "DECKTERM_OIDC_CLIENT_KEY_FILE");
      expect({ name, ok: (refusal.problem + refusal.fix).includes(words) }).toEqual({ name, ok: true });
      const text = JSON.stringify(found);
      expect(text).not.toContain(encryptedBody);
      expect(text).not.toContain(keyBodySample(shortCredential.privateKeyPem));
      expect(text).not.toContain(keyBodySample(ecKeyPem));
    }
  });

  test("the certificate must be one readable certificate that belongs to the key", async () => {
    const notCert = await errorsFor(
      validEnv(),
      goodFiles({ [CERT_PATH]: { content: pemText("CERTIFICATE", "bm90IGEgY2VydGlmaWNhdGU=") } }).files,
    );
    expect(notCert.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_CERT_FILE"]);
    const keyInCertFile = await errorsFor(
      validEnv(),
      goodFiles({ [CERT_PATH]: { content: credential.privateKeyPem } }).files,
    );
    expect(keyInCertFile.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_CERT_FILE"]);
    expect(JSON.stringify(keyInCertFile)).not.toContain(keyBodySample(credential.privateKeyPem));

    const otherPair = await errorsFor(
      validEnv(),
      goodFiles({ [CERT_PATH]: { content: otherCredential.certificatePem } }).files,
    );
    expect(otherPair.map((p) => p.key)).toEqual(["DECKTERM_OIDC_CLIENT_CERT_FILE"]);
    expect(expectRefusal(otherPair, "DECKTERM_OIDC_CLIENT_CERT_FILE").problem).toContain("does not belong");
  });
});

describe("company sign-in outside nginx mode (where sign-in attempts are counted)", () => {
  const modeWarnings = (problems: StartupProblem[]) =>
    problems.filter((p) => p.level === "warning" && p.key === "DECKTERM_PUBLISH_MODE");

  test("on a real server every mode but nginx gets one warning: everyone behind a proxy shares one allowance", async () => {
    for (const mode of [undefined, "", "local", "direct", "cloudflare", "cloudflare-access"]) {
      const { problems, config } = await validateOidcConfig(validEnv({ DECKTERM_PUBLISH_MODE: mode }), {
        files: goodFiles().files,
      });
      expect({ mode, found: problems.map((p) => [p.level, p.key]) }).toEqual({
        mode,
        found: [["warning", "DECKTERM_PUBLISH_MODE"]],
      });
      const [line] = problems;
      expect(line.problem).toContain("nginx");
      expect(line.problem).toContain("one allowance of 20 sign-in attempts a minute");
      expect(line.fix).toContain("X-Forwarded-For");
      expect(line.fix).toContain("DECKTERM_PUBLISH_MODE=nginx");
      expect(line.fix).toContain("8.5");
      // A warning: the start goes on.
      expect(config).not.toBeNull();
    }
  });

  test("none in nginx mode", async () => {
    const { problems } = await validateOidcConfig(validEnv({ DECKTERM_PUBLISH_MODE: "nginx" }), {
      files: goodFiles().files,
    });
    expect(problems).toEqual([]);
  });

  test("none in a development, CI or test runtime", async () => {
    for (const runtime of [
      { DECKTERM_RUNTIME_ENV: "development" },
      { CI: "true" },
      { NODE_ENV: "test" },
      { BUN_ENV: "test" },
    ]) {
      for (const mode of [undefined, "local", "direct", "cloudflare-access"]) {
        const { problems } = await validateOidcConfig(validEnv({ ...runtime, DECKTERM_PUBLISH_MODE: mode }), {
          files: goodFiles().files,
        });
        expect({ runtime, mode, found: modeWarnings(problems) }).toEqual({ runtime, mode, found: [] });
      }
    }
  });

  test("cloudflare-tunnel keeps its one refusal and gets no second line for the same key", async () => {
    const { problems } = await validateOidcConfig(validEnv({ DECKTERM_PUBLISH_MODE: "cloudflare-tunnel" }), {
      files: goodFiles().files,
    });
    expect(problems.filter((p) => p.key === "DECKTERM_PUBLISH_MODE").map((p) => p.level)).toEqual(["error"]);
  });
});

describe("DECKTERM_SIGNIN_GATE_ADDRESSES (a gate in front of the local proxy)", () => {
  const KEY = "DECKTERM_SIGNIN_GATE_ADDRESSES";

  test("a malformed list refuses the start, names the setting and quotes at most the bad entry", async () => {
    for (const value of [
      "192.0.2.0/24",
      "gate.example.test",
      "192.0.2.7:443",
      "127.0.0.1",
      "0.0.0.0",
      "192.0.2.7,,192.0.2.8",
      Array.from({ length: 17 }, (_, i) => `198.51.100.${i + 1}`).join(","),
    ]) {
      const { problems, config } = await validateOidcConfig(validEnv({ [KEY]: value }), {
        files: goodFiles().files,
      });
      const found = problems.filter((p) => p.level === "error");
      expect({ value, keys: found.map((p) => p.key), config }).toEqual({ value, keys: [KEY], config: null });
      expectRefusal(found, KEY);
    }
    // The good entry beside a bad one is not echoed; the bad one is.
    const found = await errorsFor(validEnv({ [KEY]: "198.51.100.7, 192.0.2.0/24" }));
    expect(found).toHaveLength(1);
    expect(found[0].problem).toContain('"192.0.2.0/24"');
    expect(found[0].problem).not.toContain("198.51.100.7");
    expect(found[0].fix).not.toContain("198.51.100.7");
    // A value pasted into the wrong setting is never printed.
    const pasted = await errorsFor(validEnv({ [KEY]: "sk_live_gate_9f9f" }));
    expect(pasted.map((p) => p.key)).toEqual([KEY]);
    expect(JSON.stringify(pasted)).not.toContain("sk_live");
  });

  test("a well-formed list outside nginx mode is a warning: the header is read only behind the local proxy", async () => {
    for (const mode of [undefined, "", "local", "direct", "cloudflare-access"]) {
      const { problems, config } = await validateOidcConfig(
        validEnv({ [KEY]: "203.0.113.50", DECKTERM_PUBLISH_MODE: mode }),
        { files: goodFiles().files },
      );
      // On a real server the publish-mode warning comes first; each says
      // its own thing (the shared allowance, the ignored list).
      expect({ mode, found: problems.map((p) => [p.level, p.key]) }).toEqual({
        mode,
        found: [
          ["warning", "DECKTERM_PUBLISH_MODE"],
          ["warning", KEY],
        ],
      });
      const [modeLine, gateLine] = problems;
      expect(gateLine.problem).toContain("nginx");
      expect(gateLine.problem).not.toContain("allowance");
      expect(modeLine.problem).not.toContain(KEY);
      expect(gateLine.fix).not.toBe(modeLine.fix);
      expect(gateLine.fix.length).toBeGreaterThan(10);
      expect(config).not.toBeNull();
    }
    // In development only the list's own warning remains.
    const dev = await validateOidcConfig(
      validEnv({ [KEY]: "203.0.113.50", DECKTERM_PUBLISH_MODE: "local", DECKTERM_RUNTIME_ENV: "development" }),
      { files: goodFiles().files },
    );
    expect(dev.problems.map((p) => [p.level, p.key])).toEqual([["warning", KEY]]);
  });

  test("a well-formed list in nginx mode: no problem, and the config holds the canonical list", async () => {
    const { problems, config } = await validateOidcConfig(
      validEnv({ [KEY]: " 203.0.113.50 , 2001:0DB8::50, ::ffff:203.0.113.50" }),
      { files: goodFiles().files },
    );
    expect(problems).toEqual([]);
    expect(config!.signinGateAddresses).toEqual(["203.0.113.50", "2001:db8::50"]);
    expect(Object.isFrozen(config!.signinGateAddresses)).toBe(true);
    // The list is not part of the fingerprint: changing it ends no sign-in.
    const { config: plain } = await validateOidcConfig(validEnv(), { files: goodFiles().files });
    expect(config!.fingerprint).toBe(plain!.fingerprint);
  });

  test("unset or empty: today's result, with an empty list", async () => {
    for (const value of [undefined, "", "  "]) {
      const { problems, config } = await validateOidcConfig(validEnv({ [KEY]: value }), {
        files: goodFiles().files,
      });
      expect({ value, problems }).toEqual({ value, problems: [] });
      expect(config!.signinGateAddresses).toEqual([]);
    }
    // Company sign-in off: nothing is read or reported, whatever the value.
    expect(
      await validateOidcConfig(validEnv({ DECKTERM_OIDC_REQUIRED: undefined, [KEY]: "192.0.2.0/24" }), {
        files: NO_FILES,
      }),
    ).toEqual({ problems: [], config: null });
  });
});

describe("what refusals may say", () => {
  test("no refusal contains a key, file contents or a secret-looking value", async () => {
    const secrets = {
      DECKTERM_OIDC_PROFILE: "sk_live_profile_7f3a9",
      DECKTERM_OIDC_TENANT_ID: "sk_live_tenant_51c2e",
      DECKTERM_OIDC_CLIENT_ID: "sk_live_client_0b8d4",
      DECKTERM_OIDC_ISSUER: "https://user:pw_sk_live_9c1@login.microsoftonline.com/x/v2.0",
      DECKTERM_OIDC_REDIRECT_URI: "https://user:pw_sk_live_2d7@deckterm.example.test/auth/callback",
      DECKTERM_OIDC_DEV_ALLOW_HTTP: "sk_live_flag_6e0f1",
      DECKTERM_SESSION_MAX_HOURS: "sk_live_hours_3a3a",
      DECKTERM_SESSION_IDLE_MINUTES: "sk_live_minutes_4b4b",
      DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "sk_live_email_8c8c@example.test",
    };
    const fileBody = "c2tfbGl2ZV9maWxlX2NvbnRlbnRzXzk5OTk=";
    const { files } = goodFiles({
      [KEY_PATH]: { content: pemText("PRIVATE KEY", fileBody) },
      [CERT_PATH]: { content: "sk_live_certificate_contents_1212" },
    });
    const { problems } = await validateOidcConfig(validEnv(secrets), { files });
    expect(problems.length).toBeGreaterThanOrEqual(Object.keys(secrets).length);
    const text = JSON.stringify(problems);
    expect(text).not.toContain("sk_live");
    expect(text).not.toContain("pw_");
    expect(text).not.toContain(fileBody);
    // Configured paths may be named.
    expect(text).toContain(KEY_PATH);
  });
});

describe("fingerprint and start-up", () => {
  test("fingerprint changes when issuer, tenant, client ID or claim kind changes and only then", async () => {
    const base = { issuer: ISSUER, tenantId: TENANT, clientId: CLIENT, subjectClaim: "oid" };
    const fingerprint = oidcConfigFingerprint(base);
    expect(fingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect(oidcConfigFingerprint({ ...base })).toBe(fingerprint);
    for (const change of [
      { issuer: `https://login.microsoftonline.com/${OTHER_TENANT}/v2.0` },
      { tenantId: OTHER_TENANT },
      { clientId: "6a1b2c3d-0000-4000-8000-000000000002" },
      { subjectClaim: "sub" },
    ]) {
      expect(oidcConfigFingerprint({ ...base, ...change })).not.toBe(fingerprint);
    }
    // Fields cannot run into each other.
    expect(oidcConfigFingerprint({ ...base, issuer: "a", tenantId: "bc" })).not.toBe(
      oidcConfigFingerprint({ ...base, issuer: "ab", tenantId: "c" }),
    );
    // Other settings leave it alone.
    const { config: one } = await validateOidcConfig(validEnv(), { files: goodFiles().files });
    const { config: two } = await validateOidcConfig(
      validEnv({
        DECKTERM_SESSION_MAX_HOURS: "4",
        DECKTERM_SESSION_IDLE_MINUTES: "15",
        TRUSTED_ORIGINS: `${ORIGIN},https://second.example.test`,
      }),
      {
        files: fakeFiles({
          [KEY_PATH]: { content: otherCredential.privateKeyPem },
          [CERT_PATH]: { content: otherCredential.certificatePem },
        }).files,
      },
    );
    expect(one!.fingerprint).toBe(fingerprint);
    expect(two!.fingerprint).toBe(fingerprint);
    expect(OIDC_SUBJECT_CLAIM).toBe("oid");
  });

  test("a complete configuration passes the start-up check now that OIDC sign-in is complete in this version", async () => {
    expect(OIDC_SIGN_IN_READY).toBe(true);
    const { problems, config } = await checkOidcAtStartup(validEnv(), { files: goodFiles().files });
    expect(problems).toEqual([]);
    expect(config).not.toBeNull();
    // The readiness refusal itself still works when it is asked for.
    const notReady = await checkOidcAtStartup(validEnv(), { files: goodFiles().files, signInReady: false });
    expect(notReady.config).toBeNull();
    expect(notReady.problems).toHaveLength(1);
    const refusal = expectRefusal(notReady.problems, "DECKTERM_OIDC_REQUIRED");
    expect(refusal.problem).toContain("not complete in this version");
    // Other problems are reported together with it.
    const both = await checkOidcAtStartup(validEnv({ CF_ACCESS_REQUIRED: "1" }), {
      files: goodFiles().files,
      signInReady: false,
    });
    expect(both.problems.map((p) => p.key).sort()).toEqual(["CF_ACCESS_REQUIRED", "DECKTERM_OIDC_REQUIRED"]);
  });
});

describe("review R1 fixes", () => {
  test("A1: the certificate file must hold exactly one PEM block, a CERTIFICATE", async () => {
    const dashes = "-".repeat(5);
    const ecKeyBlock = pemText("EC PRIVATE KEY", "c2VjcmV0LWVjLWtleS1ieXRlcw==");
    const cases: Record<string, string> = {
      "certificate and its private key": credential.certificatePem + credential.privateKeyPem,
      "private key first": credential.privateKeyPem + credential.certificatePem,
      "two certificates": credential.certificatePem + otherCredential.certificatePem,
      "certificate and an EC key": credential.certificatePem + ecKeyBlock,
      "certificate and an unknown block": credential.certificatePem + pemText("SOMETHING ELSE", "AAAA"),
      "certificate and a block without its end line":
        credential.certificatePem + dashes + "BEGIN PRIVATE KEY" + dashes + "\nAAAA\n",
    };
    for (const [name, content] of Object.entries(cases)) {
      const found = await errorsFor(validEnv(), goodFiles({ [CERT_PATH]: { content, stat: { mode: 0o100644 } } }).files);
      expect({ name, keys: found.map((p) => p.key) }).toEqual({ name, keys: ["DECKTERM_OIDC_CLIENT_CERT_FILE"] });
      const refusal = expectRefusal(found, "DECKTERM_OIDC_CLIENT_CERT_FILE");
      expect(refusal.problem).toContain("only the certificate");
      const text = JSON.stringify(found);
      expect(text).not.toContain(keyBodySample(credential.privateKeyPem));
      expect(text).not.toContain("c2VjcmV0LWVjLWtleS1ieXRlcw");
    }
    // The plain certificate alone still passes.
    expect(await errorsFor(validEnv())).toEqual([]);
  });

  test("A2: a client secret in the environment is refused and its value never printed", async () => {
    for (const name of ["DECKTERM_OIDC_CLIENT_SECRET", "DECKTERM_OIDC_CLIENT_SECRET_FILE"]) {
      const value = "do-not-print-this-" + name.length;
      const { problems, config } = await validateOidcConfig(validEnv({ [name]: value }), {
        files: goodFiles().files,
      });
      const found = problems.filter((p) => p.level === "error");
      expect(config).toBeNull();
      expect(found.map((p) => p.key)).toEqual([name]);
      expectRefusal(found, name);
      expect(JSON.stringify(problems)).not.toContain(value);
      // Empty means unset.
      expect(await errorsFor(validEnv({ [name]: "" }))).toEqual([]);
    }
  });

  test("A3: TRUSTED_ORIGINS that yields no usable origin is refused and never skips the redirect check", async () => {
    for (const origins of [",", " , ", "not a url", "ftp://deckterm.example.test"]) {
      const { problems, config } = await validateOidcConfig(validEnv({ TRUSTED_ORIGINS: origins }), {
        files: goodFiles().files,
      });
      expect({ origins, config }).toEqual({ origins, config: null });
      const found = problems.filter((p) => p.level === "error");
      expect(found.map((p) => p.key)).toContain("TRUSTED_ORIGINS");
      expectRefusal(found, "TRUSTED_ORIGINS");
    }
  });

  test("A4: a redirect address longer than 256 characters is refused with the number in the line", async () => {
    const path = "/auth/callback";
    const hostFor = (total: number) => {
      const room = total - "https://".length - ".example.test".length - path.length;
      const labels: string[] = [];
      let left = room;
      while (left > 0) {
        const size = Math.min(60, left === 61 ? 59 : left);
        labels.push("a".repeat(size));
        left -= size + 1;
      }
      return labels.join(".").slice(0, room) + ".example.test";
    };
    const make = (total: number) => {
      const origin = "https://" + hostFor(total);
      return { origin, redirect: origin + path };
    };
    const ok = make(256);
    expect(ok.redirect.length).toBe(256);
    expect(
      await errorsFor(validEnv({ DECKTERM_OIDC_REDIRECT_URI: ok.redirect, TRUSTED_ORIGINS: ok.origin })),
    ).toEqual([]);
    const long = make(257);
    expect(long.redirect.length).toBe(257);
    const found = await errorsFor(
      validEnv({ DECKTERM_OIDC_REDIRECT_URI: long.redirect, TRUSTED_ORIGINS: long.origin }),
    );
    expect(found.map((p) => p.key)).toEqual(["DECKTERM_OIDC_REDIRECT_URI"]);
    expect(expectRefusal(found, "DECKTERM_OIDC_REDIRECT_URI").problem).toContain("256");
  });

  /** A file seam that keeps every buffer it hands out. */
  function keepingFiles(options: { keyContent?: string; failOn?: { path: string; step: "stat" | "read" | "close" } } = {}) {
    const handedOut: Uint8Array[] = [];
    const contents: Record<string, string> = {
      [KEY_PATH]: options.keyContent ?? credential.privateKeyPem,
      [CERT_PATH]: credential.certificatePem,
    };
    const inode: Record<string, number> = { [KEY_PATH]: 1, [CERT_PATH]: 2 };
    const stat = (path: string): OidcFileStat => ({
      isFile: true,
      isSymbolicLink: false,
      mode: path === KEY_PATH ? 0o100600 : 0o100644,
      uid: SERVICE_UID,
      dev: 1,
      ino: inode[path],
      size: Buffer.byteLength(contents[path]),
    });
    const fail = (path: string, step: string) => {
      if (options.failOn?.path === path && options.failOn.step === step) {
        throw Object.assign(new Error("disk failed at a secret place"), { code: "EIO" });
      }
    };
    const files: OidcFileAccess = {
      lstat: (path) => (path in contents ? stat(path) : null),
      openNoFollow: (path) => ({
        stat() {
          fail(path, "stat");
          return stat(path);
        },
        read(max) {
          fail(path, "read");
          const bytes = new Uint8Array(Buffer.from(contents[path]).subarray(0, max));
          handedOut.push(bytes);
          return bytes;
        },
        close() {
          fail(path, "close");
        },
      }),
      serviceUid: () => SERVICE_UID,
    };
    return { files, handedOut };
  }

  const allZero = (bytes: Uint8Array) => bytes.length > 0 && bytes.every((b) => b === 0);

  test("A5: the buffers handed out by the file seam are wiped after validation, on success and on refusal", async () => {
    const good = keepingFiles();
    const ok = await validateOidcConfig(validEnv(), { files: good.files });
    expect(ok.config).not.toBeNull();
    expect(good.handedOut).toHaveLength(2);
    for (const bytes of good.handedOut) expect(allZero(bytes)).toBe(true);

    // Refused: the key file holds the old PKCS#1 form.
    const pkcs1 = keepingFiles({ keyContent: pemText("RSA PRIVATE KEY", "c2VjcmV0") });
    const refused = await validateOidcConfig(validEnv(), { files: pkcs1.files });
    expect(refused.config).toBeNull();
    expect(pkcs1.handedOut.length).toBeGreaterThan(0);
    for (const bytes of pkcs1.handedOut) expect(allZero(bytes)).toBe(true);

    // Refused: the key file is not a key at all.
    const junk = keepingFiles({ keyContent: "just some text that is not a key" });
    expect((await validateOidcConfig(validEnv(), { files: junk.files })).config).toBeNull();
    for (const bytes of junk.handedOut) expect(allZero(bytes)).toBe(true);
  });

  test("A6: an error from stat, read or close after a successful open is one problem line, never an exception", async () => {
    for (const path of [KEY_PATH, CERT_PATH]) {
      for (const step of ["stat", "read", "close"] as const) {
        const seam = keepingFiles({ failOn: { path, step } });
        const result = await validateOidcConfig(validEnv(), { files: seam.files });
        const key = path === KEY_PATH ? "DECKTERM_OIDC_CLIENT_KEY_FILE" : "DECKTERM_OIDC_CLIENT_CERT_FILE";
        const found = result.problems.filter((p) => p.level === "error");
        expect({ path, step, config: result.config, keys: found.map((p) => p.key) }).toEqual({
          path,
          step,
          config: null,
          keys: [key],
        });
        expect(expectRefusal(found, key).problem).toContain("EIO");
        expect(JSON.stringify(found)).not.toContain("secret place");
        for (const bytes of seam.handedOut) expect(allZero(bytes)).toBe(true);
      }
    }
  });
});
