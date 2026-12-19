import { expect, test } from "bun:test";
import { chmod, mkdtemp, rm, readdir } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";

test("real WebSocket route rejects invalid presented credentials before actor fallback", async () => {
  const dir = await mkdtemp(join(tmpdir(), "deckterm-ws-auth-"));
  const pair = await crypto.subtle.generateKey(
    {
      name: "RSASSA-PKCS1-v1_5",
      modulusLength: 2048,
      publicExponent: new Uint8Array([1, 0, 1]),
      hash: "SHA-256",
    },
    true,
    ["sign", "verify"],
  );
  const jwk = {
    ...(await crypto.subtle.exportKey("jwk", pair.publicKey)),
    kid: "fixture",
    use: "sig",
  };
  const encode = (value: unknown) =>
    Buffer.from(JSON.stringify(value)).toString("base64url");
  const data = `${encode({ alg: "RS256", kid: "fixture" })}.${encode({ sub: "fixture-user", email: "fixture@example.com", iss: "https://test-team.cloudflareaccess.com", exp: Math.floor(Date.now() / 1000) + 600 })}`;
  const token = `${data}.${Buffer.from(await crypto.subtle.sign("RSASSA-PKCS1-v1_5", pair.privateKey, Buffer.from(data))).toString("base64url")}`;
  const script = `globalThis.fetch = async () => Response.json({keys:[${JSON.stringify(jwk)}]}); const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      DECKTERM_STATE_DIR: dir,
      ALLOWED_FILE_ROOTS: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_PUBLISH_MODE: "local",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
      DECKTERM_OS_ISOLATION: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "test-team",
      CF_ACCESS_AUD: "",
      TRUSTED_ORIGINS: "https://terminal.example",
      TMUX_BACKEND: "0",
      DECKTERM_PREFLIGHT: "0",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const reader = child.stdout.getReader();
    let text = "";
    let port = 0;
    while (!port) {
      const result = await reader.read();
      if (result.done) throw new Error("Fixture server failed to start");
      text += new TextDecoder().decode(result.value);
      port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
    }
    reader.releaseLock();
    const url = `http://127.0.0.1:${port}`;
    for (const bad of ["malformed", token.slice(0, -8) + "AAAAAAAA"]) {
      for (const credential of [
        { Authorization: `Bearer ${bad}` },
        { "cf-access-jwt-assertion": bad },
      ] as Record<string, string>[]) {
        const response = await fetch(`${url}/ws/terminals/missing`, {
          headers: { Origin: "https://terminal.example", ...credential },
        });
        expect(response.status).toBe(401);
      }
    }
    const valid = await fetch(`${url}/ws/terminals/missing`, {
      headers: { Authorization: `Bearer ${token}` },
    });
    expect(valid.status).toBe(404);
    for (const Origin of ["https://evil.example", "null"]) {
      expect(
        (
          await fetch(`${url}/ws/terminals/missing`, {
            headers: { Origin, Authorization: `Bearer ${token}` },
          })
        ).status,
      ).toBe(403);
      expect(
        (
          await fetch(
            `${url}/api/files/mkdir?path=${encodeURIComponent(join(dir, "denied"))}`,
            { method: "POST", headers: { Origin, "X-DeckTerm-Request": "1" } },
          )
        ).status,
      ).toBe(403);
    }
    expect(
      (
        await fetch(
          `${url}/api/files/mkdir?path=${encodeURIComponent(join(dir, "denied"))}`,
          { method: "POST", headers: { Origin: "https://terminal.example" } },
        )
      ).status,
    ).toBe(403);
    const preflight = await fetch(`${url}/api/files/mkdir`, {
      method: "OPTIONS",
      headers: {
        Origin: "https://terminal.example",
        "Access-Control-Request-Method": "POST",
        "Access-Control-Request-Headers": "X-DeckTerm-Request, Content-Type",
      },
    });
    expect(preflight.status).toBe(204);
    expect(preflight.headers.get("access-control-allow-origin")).toBe(
      "https://terminal.example",
    );
    expect(preflight.headers.get("content-security-policy")).toContain(
      "script-src 'self'",
    );
    expect((await readdir(dir)).includes("denied")).toBe(false);
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("a server started in OIDC mode refuses every WebSocket upgrade without a sign-in session, whatever other actor source it carries (company sign-in, slices O5b and O6)", async () => {
  const { createTestClientCredential } = await import("./oidc-test-issuer");
  const dir = await mkdtemp(join(tmpdir(), "deckterm-ws-oidc-"));
  const credential = await createTestClientCredential();
  const keyPath = join(dir, "oidc-client-key.pem");
  const certPath = join(dir, "oidc-client-cert.pem");
  await Bun.write(keyPath, credential.privateKeyPem);
  await chmod(keyPath, 0o600);
  await Bun.write(certPath, credential.certificatePem);
  const tenant = "4f7d1c2e-0000-4000-8000-00000000c0de";
  const origin = "https://terminal.example";
  // No issuer is contacted at start-up or on an upgrade; a fetch would fail.
  const script = `globalThis.fetch = async () => { throw new Error("no network in this test"); }; const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      DECKTERM_STATE_DIR: join(dir, "state"),
      ALLOWED_FILE_ROOTS: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      // The development runtime would make the legacy development actor; the
      // tunnel header is sent below as well. Neither may count.
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_PUBLISH_MODE: "nginx",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "",
      DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "",
      DECKTERM_OS_ISOLATION: "0",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      TRUSTED_ORIGINS: origin,
      TMUX_BACKEND: "0",
      DECKTERM_PREFLIGHT: "0",
      DECKTERM_OIDC_REQUIRED: "1",
      DECKTERM_OIDC_PROFILE: "entra",
      DECKTERM_OIDC_ISSUER: `https://login.microsoftonline.com/${tenant}/v2.0`,
      DECKTERM_OIDC_TENANT_ID: tenant,
      DECKTERM_OIDC_CLIENT_ID: "6a1b2c3d-0000-4000-8000-000000000001",
      DECKTERM_OIDC_CLIENT_KEY_FILE: keyPath,
      DECKTERM_OIDC_CLIENT_CERT_FILE: certPath,
      DECKTERM_OIDC_REDIRECT_URI: `${origin}/auth/callback`,
      DECKTERM_OIDC_DEV_ALLOW_HTTP: "",
      DECKTERM_SESSION_MAX_HOURS: "",
      DECKTERM_SESSION_IDLE_MINUTES: "",
      DECKTERM_SIGNIN_GATE_ADDRESSES: "",
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const reader = child.stdout.getReader();
    let text = "";
    let port = 0;
    while (!port) {
      const result = await reader.read();
      if (result.done) throw new Error("Fixture server failed to start");
      text += new TextDecoder().decode(result.value);
      port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
    }
    reader.releaseLock();
    const url = `http://127.0.0.1:${port}`;
    // The server is up and in OIDC mode: health is open, pages need sign-in.
    expect((await fetch(`${url}/api/health`)).status).toBe(200);
    const page = await fetch(`${url}/`, { redirect: "manual" });
    expect(page.status).toBe(302);
    expect(page.headers.get("location")).toBe("/auth/login");
    for (const credentialHeaders of [
      {},
      { cookie: "__Host-deckterm_session=" + "A".repeat(43) },
      { Authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln" },
      { "cf-access-jwt-assertion": "eyJhbGciOiJSUzI1NiJ9.e30.c2ln" },
      { "cf-access-authenticated-user-email": "someone@example.test" },
    ] as Record<string, string>[]) {
      const response = await fetch(`${url}/ws/terminals/missing`, {
        headers: { Origin: origin, Upgrade: "websocket", ...credentialHeaders },
      });
      expect(response.status).toBe(401);
      expect(await response.text()).toBe("signin_required");
    }
    // The Origin check still comes first.
    const foreign = await fetch(`${url}/ws/terminals/missing`, {
      headers: { Origin: "https://evil.example", Upgrade: "websocket" },
    });
    expect(foreign.status).toBe(403);
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);

test("OIDC mode: the upgrade needs the session cookie, the Origin check comes before any session lookup, and Bearer is refused (company sign-in, slice O6)", async () => {
  const { createTestClientCredential } = await import("./oidc-test-issuer");
  const { validateOidcConfig } = await import("./services/oidc-config");
  const { createSession, revokeSession } = await import("./services/auth-sessions");
  const { Database } = await import("bun:sqlite");
  const { readFile } = await import("node:fs/promises");
  const dir = await mkdtemp(join(tmpdir(), "deckterm-ws-oidc6-"));
  const credential = await createTestClientCredential();
  const keyPath = join(dir, "oidc-client-key.pem");
  const certPath = join(dir, "oidc-client-cert.pem");
  await Bun.write(keyPath, credential.privateKeyPem);
  await chmod(keyPath, 0o600);
  await Bun.write(certPath, credential.certificatePem);
  const tenant = "4f7d1c2e-0000-4000-8000-00000000c0de";
  const issuer = `https://login.microsoftonline.com/${tenant}/v2.0`;
  const origin = "https://terminal.example";
  const oidcEnv = {
    DECKTERM_OIDC_REQUIRED: "1",
    DECKTERM_OIDC_PROFILE: "entra",
    DECKTERM_OIDC_ISSUER: issuer,
    DECKTERM_OIDC_TENANT_ID: tenant,
    DECKTERM_OIDC_CLIENT_ID: "6a1b2c3d-0000-4000-8000-000000000001",
    DECKTERM_OIDC_CLIENT_KEY_FILE: keyPath,
    DECKTERM_OIDC_CLIENT_CERT_FILE: certPath,
    DECKTERM_OIDC_REDIRECT_URI: `${origin}/auth/callback`,
    DECKTERM_OIDC_DEV_ALLOW_HTTP: "",
    DECKTERM_SESSION_MAX_HOURS: "",
    DECKTERM_SESSION_IDLE_MINUTES: "",
  };
  const validated = await validateOidcConfig({
    ...oidcEnv,
    DECKTERM_PUBLISH_MODE: "nginx",
    TRUSTED_ORIGINS: origin,
  });
  const fingerprint = validated.config?.fingerprint;
  if (!fingerprint) {
    throw new Error(`the OIDC test configuration did not validate: ${JSON.stringify(validated.problems ?? validated)}`);
  }
  const script = `globalThis.fetch = async () => { throw new Error("no network in this test"); }; const {startWebServer} = await import(${JSON.stringify(new URL("./server.ts", import.meta.url).pathname)}); try {const server=await startWebServer('127.0.0.1',0); console.log('READY:'+server.port); setInterval(()=>{},1000);} catch(e) {console.error(e);process.exit(1)}`;
  const child = Bun.spawn([process.execPath, "-e", script], {
    env: {
      ...process.env,
      DECKTERM_STATE_DIR: join(dir, "state"),
      ALLOWED_FILE_ROOTS: dir,
      HOST: "127.0.0.1",
      PORT: "0",
      DECKTERM_RUNTIME_ENV: "development",
      DECKTERM_PUBLISH_MODE: "nginx",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "",
      DECKTERM_BOOTSTRAP_ADMIN_EMAIL: "",
      DECKTERM_OS_ISOLATION: "0",
      DECKTERM_TRUSTED_TEAM: "",
      CF_ACCESS_REQUIRED: "0",
      CF_ACCESS_TEAM_NAME: "",
      CF_ACCESS_AUD: "",
      TRUSTED_ORIGINS: origin,
      TMUX_BACKEND: "0",
      DECKTERM_PREFLIGHT: "0",
      ...oidcEnv,
    },
    stdout: "pipe",
    stderr: "pipe",
  });
  const deadline = setTimeout(() => child.kill("SIGKILL"), 10_000);
  try {
    const reader = child.stdout.getReader();
    let text = "";
    let port = 0;
    while (!port) {
      const result = await reader.read();
      if (result.done) throw new Error("Fixture server failed to start");
      text += new TextDecoder().decode(result.value);
      port = Number(/READY:(\d+)/.exec(text)?.[1] || 0);
    }
    reader.releaseLock();
    const url = `http://127.0.0.1:${port}`;
    const cookieName = "__Host-deckterm_session";
    const newSession = (userId: string | null, oid: string) => {
      const db = new Database(join(dir, "state", "deckterm.db"));
      try {
        const created = createSession(db, {
          userId,
          identity: { provider: "oidc", issuer, subject: `oid:${oid}` },
          fingerprint,
          now: new Date(),
        });
        if (!created.ok) throw new Error(`session refused: ${created.reason}`);
        return created;
      } finally {
        db.close();
      }
    };
    // The first owner, through a waiting session and the setup token.
    const waiting = newSession(null, "1111aaaa-2222-4333-8444-55555555cafe");
    const token = (await readFile(join(dir, "state", "bootstrap-token"), "utf8")).trim();
    const bootstrap = await fetch(`${url}/api/bootstrap`, {
      method: "POST",
      headers: {
        Origin: origin,
        "X-DeckTerm-Request": "1",
        "content-type": "application/json",
        cookie: `${cookieName}=${waiting.handle}`,
      },
      body: JSON.stringify({ token }),
    });
    expect(bootstrap.status).toBe(200);
    const ownerId = ((await bootstrap.json()) as any).user.id as string;
    const good = newSession(ownerId, "1111aaaa-2222-4333-8444-55555555cafe");
    const ended = newSession(ownerId, "1111aaaa-2222-4333-8444-55555555cafe");
    {
      const db = new Database(join(dir, "state", "deckterm.db"));
      try {
        revokeSession(db, ended.session.id, { now: new Date(), reason: "signed_out" });
      } finally {
        db.close();
      }
    }
    const upgrade = async (headers: Record<string, string>) => {
      const response = await fetch(`${url}/ws/terminals/missing`, {
        headers: { Upgrade: "websocket", ...headers },
      });
      return { status: response.status, text: await response.text() };
    };
    const goodCookie = `${cookieName}=${good.handle}`;

    // OIDC WS without cookie is 401.
    expect(await upgrade({ Origin: origin })).toEqual({ status: 401, text: "signin_required" });
    // An ended session is no session: 401, never 4401 (no socket exists).
    expect(
      await upgrade({ Origin: origin, cookie: `${cookieName}=${ended.handle}` }),
    ).toEqual({ status: 401, text: "signin_required" });
    // A good session passes the sign-in check (the terminal does not exist).
    expect(await upgrade({ Origin: origin, cookie: goodCookie })).toEqual({
      status: 404,
      text: "Terminal not found",
    });

    // OIDC WS with an untrusted Origin is 403 before any session lookup: the
    // answer is the same for a good, an ended and no session.
    for (const cookie of [goodCookie, `${cookieName}=${ended.handle}`, ""]) {
      for (const Origin of ["https://evil.example", "null"]) {
        expect(await upgrade({ Origin, ...(cookie ? { cookie } : {}) })).toEqual({
          status: 403,
          text: "Untrusted WebSocket origin",
        });
      }
      // A cookie without an Origin (no browser provenance) as well.
      if (cookie) {
        expect((await upgrade({ cookie })).status).toBe(403);
      }
    }

    // Bearer is refused in OIDC mode: alone, beside a good cookie, and
    // without an Origin (which the browser boundary lets a token client do).
    const bearer = { Authorization: "Bearer eyJhbGciOiJSUzI1NiJ9.e30.c2ln" };
    for (const headers of [
      bearer,
      { ...bearer, Origin: origin },
      { ...bearer, Origin: origin, cookie: goodCookie },
      { ...bearer, cookie: goodCookie },
    ] as Record<string, string>[]) {
      expect(await upgrade(headers)).toEqual({ status: 401, text: "signin_required" });
    }
  } finally {
    clearTimeout(deadline);
    child.kill("SIGKILL");
    await child.exited;
    await rm(dir, { recursive: true, force: true });
  }
}, 15_000);
