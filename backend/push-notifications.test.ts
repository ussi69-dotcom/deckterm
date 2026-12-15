import { afterAll, afterEach, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  createPublicKey,
  diffieHellman,
  generateKeyPairSync,
  hkdfSync,
  createDecipheriv,
  randomBytes,
  verify,
  type KeyObject,
} from "node:crypto";
import { Agent } from "node:https";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import * as webPush from "web-push";
import {
  deletePushSubscriptionForUser,
  initializeFoundationState,
  listPushSubscriptionUserIds,
  listPushSubscriptionsForUser,
  upsertPushSubscription,
} from "./services/foundation-state";
import {
  dispatchCompletionPush,
  dispatchOperatorBlockedPush,
  resolveWebPushConfig,
  validatePushSubscriptionInput,
  type WebPushConfig,
} from "./services/push-notifications";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function base64urlBytes(length: number, fill: number): string {
  return Buffer.alloc(length, fill).toString("base64url");
}

function validSubscription(endpoint = "https://push.example.test/device-a") {
  return {
    endpoint,
    expirationTime: null,
    keys: {
      p256dh: base64urlBytes(65, 1),
      auth: base64urlBytes(16, 2),
    },
  };
}

function validConfig(): WebPushConfig {
  return {
    publicKey: base64urlBytes(65, 3),
    privateKey: base64urlBytes(32, 4),
    subject: "mailto:deckterm@example.test",
  };
}

async function createState() {
  const stateDir = await mkdtemp(join(tmpdir(), "deckterm-push-test-"));
  tempDirs.push(stateDir);
  const state = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: {
      DECKTERM_RUNTIME_ENV: "test",
      DECKTERM_AUTH_MODE: "legacy",
      DECKTERM_LEGACY_NO_BOOTSTRAP: "1",
    },
  });
  const now = new Date().toISOString();
  for (const userId of ["user-a", "user-b"]) {
    state.db
      .query(
        `INSERT INTO users
          (id, email, display_name, role, disabled, created_at, updated_at)
         VALUES (?, ?, ?, 'member', 0, ?, ?)`,
      )
      .run(userId, `${userId}@example.test`, userId, now, now);
  }
  return state;
}

describe("push subscription persistence", () => {
  test("migration 10 is present and initialization is idempotent", async () => {
    const state = await createState();
    expect(
      state.db
        .query("SELECT version FROM schema_migrations WHERE version = 10")
        .get(),
    ).toBeTruthy();
    expect(
      state.db
        .query(
          "SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'push_subscriptions'",
        )
        .get(),
    ).toBeTruthy();
  });

  test("same-user upsert rotates keys but a second user cannot claim an endpoint", async () => {
    const state = await createState();
    const first = validSubscription();
    expect(
      upsertPushSubscription(state.db, {
        userId: "user-a",
        endpoint: first.endpoint,
        p256dh: first.keys.p256dh,
        auth: first.keys.auth,
      }).ok,
    ).toBe(true);
    expect(
      upsertPushSubscription(state.db, {
        userId: "user-a",
        endpoint: first.endpoint,
        p256dh: base64urlBytes(65, 5),
        auth: first.keys.auth,
      }).ok,
    ).toBe(true);
    expect(
      upsertPushSubscription(state.db, {
        userId: "user-b",
        endpoint: first.endpoint,
        p256dh: first.keys.p256dh,
        auth: first.keys.auth,
      }),
    ).toEqual({ ok: false, reason: "endpoint_conflict" });
    expect(listPushSubscriptionsForUser(state.db, "user-a")).toHaveLength(1);
    expect(listPushSubscriptionsForUser(state.db, "user-b")).toHaveLength(0);
  });

  test("delete is scoped to the authenticated user", async () => {
    const state = await createState();
    const subscription = validSubscription();
    upsertPushSubscription(state.db, {
      userId: "user-a",
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    });
    expect(
      deletePushSubscriptionForUser(state.db, "user-b", subscription.endpoint),
    ).toBe(false);
    expect(listPushSubscriptionsForUser(state.db, "user-a")).toHaveLength(1);
  });
});

describe("push validation and delivery", () => {
  test("configuration fails closed unless all VAPID values are structurally valid", () => {
    const config = validConfig();
    expect(
      resolveWebPushConfig({
        DECKTERM_VAPID_PUBLIC_KEY: config.publicKey,
        DECKTERM_VAPID_PRIVATE_KEY: config.privateKey,
        DECKTERM_VAPID_SUBJECT: config.subject,
      }),
    ).toEqual(config);
    expect(
      resolveWebPushConfig({
        DECKTERM_VAPID_PUBLIC_KEY: config.publicKey,
        DECKTERM_VAPID_PRIVATE_KEY: "bad",
        DECKTERM_VAPID_SUBJECT: config.subject,
      }),
    ).toBeNull();
  });

  test("subscription validation enforces HTTPS and browser key sizes", () => {
    expect(validatePushSubscriptionInput(validSubscription()).ok).toBe(true);
    expect(
      validatePushSubscriptionInput({
        ...validSubscription(),
        endpoint: "http://push.example.test/device-a",
      }),
    ).toEqual({ ok: false, reason: "invalid_endpoint" });
    expect(
      validatePushSubscriptionInput({
        ...validSubscription(),
        keys: { p256dh: "short", auth: "short" },
      }),
    ).toEqual({ ok: false, reason: "invalid_keys" });
  });

  test("delivery is generic, removes 410 rows, and retains transient failures", async () => {
    const state = await createState();
    for (const suffix of ["ok", "gone", "retry"]) {
      const subscription = validSubscription(
        `https://push.example.test/${suffix}`,
      );
      upsertPushSubscription(state.db, {
        userId: "user-a",
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      });
    }
    const payloads: string[] = [];
    const result = await dispatchCompletionPush({
      db: state.db,
      config: validConfig(),
      userId: "user-a",
      terminalId: "secret-terminal-id",
      kind: "agent",
      send: (async (subscription, payload) => {
        payloads.push(String(payload));
        if (subscription.endpoint.endsWith("/gone")) {
          throw Object.assign(new Error("gone"), { statusCode: 410 });
        }
        if (subscription.endpoint.endsWith("/retry")) {
          throw Object.assign(new Error("retry"), { statusCode: 503 });
        }
        return { statusCode: 201, headers: {}, body: "" };
      }) as typeof import("web-push").sendNotification,
    });
    expect(result).toEqual({
      configured: true,
      attempted: 3,
      delivered: 1,
      staleRemoved: 1,
      failed: 1,
    });
    expect(payloads).toHaveLength(3);
    for (const payload of payloads) {
      expect(payload).toContain("Agent turn finished");
      expect(payload).not.toContain("example.test/ok");
    }
    expect(
      listPushSubscriptionsForUser(state.db, "user-a").map(
        (row) => row.endpoint,
      ),
    ).toEqual([
      "https://push.example.test/ok",
      "https://push.example.test/retry",
    ]);
  });

  test("needs-input delivery uses a generic body", async () => {
    const state = await createState();
    const subscription = validSubscription("https://push.example.test/input");
    upsertPushSubscription(state.db, {
      userId: "user-a",
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    });
    const payloads: string[] = [];
    const result = await dispatchCompletionPush({
      db: state.db,
      config: validConfig(),
      userId: "user-a",
      terminalId: "secret-terminal-id",
      kind: "input",
      send: (async (_subscription, payload) => {
        payloads.push(String(payload));
        return { statusCode: 201, headers: {}, body: "" };
      }) as typeof import("web-push").sendNotification,
    });
    expect(result.delivered).toBe(1);
    expect(JSON.parse(payloads[0]).body).toBe("Agent needs your input");
  });

  test("the payload deep-links to the session and the text stays generic", async () => {
    const state = await createState();
    const subscription = validSubscription("https://push.example.test/link");
    upsertPushSubscription(state.db, {
      userId: "user-a",
      endpoint: subscription.endpoint,
      p256dh: subscription.keys.p256dh,
      auth: subscription.keys.auth,
    });
    const terminalId = "4b6f3c1e-8f2a-4d6b-9c1e-2a3b4c5d6e7f";
    const payloads: string[] = [];
    const topics: string[] = [];
    for (const kind of ["input", "agent", "command"] as const) {
      await dispatchCompletionPush({
        db: state.db,
        config: validConfig(),
        userId: "user-a",
        terminalId,
        kind,
        send: (async (_subscription, payload, options) => {
          payloads.push(String(payload));
          topics.push(String(options?.topic));
          return { statusCode: 201, headers: {}, body: "" };
        }) as typeof import("web-push").sendNotification,
      });
    }
    expect(payloads.map((payload) => JSON.parse(payload).body)).toEqual([
      "Agent needs your input",
      "Agent turn finished",
      "Command finished",
    ]);
    for (const payload of payloads) {
      const parsed = JSON.parse(payload);
      expect(parsed.title).toBe("DeckTerm");
      expect(parsed.data).toEqual({ url: `/?session=${terminalId}` });
      // The id appears only in the (end-to-end encrypted) deep link.
      expect(parsed.tag).not.toContain(terminalId);
    }
    // The topic header the push service can read stays a hash.
    for (const topic of topics) expect(topic).not.toContain(terminalId);
  });
});

describe("operator blocked push", () => {
  test("goes to each device of that user only, names the operator, topic stays a hash", async () => {
    const state = await createState();
    for (const [userId, device] of [
      ["user-a", "phone"],
      ["user-a", "laptop"],
      ["user-b", "phone-b"],
    ] as const) {
      const subscription = validSubscription(`https://push.example.test/${device}`);
      upsertPushSubscription(state.db, {
        userId,
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      });
    }
    expect(listPushSubscriptionUserIds(state.db)).toEqual(["user-a", "user-b"]);
    const sent: Array<{ endpoint: string; payload: string; topic: string }> = [];
    const result = await dispatchOperatorBlockedPush({
      db: state.db,
      config: validConfig(),
      userId: "user-a",
      operatorName: "myclaude-operator",
      url: "/",
      send: (async (subscription, payload, options) => {
        sent.push({
          endpoint: subscription.endpoint,
          payload: String(payload),
          topic: String(options?.topic),
        });
        return { statusCode: 201, headers: {}, body: "" };
      }) as typeof import("web-push").sendNotification,
    });
    expect(result.delivered).toBe(2);
    expect(sent.map((s) => s.endpoint).sort()).toEqual([
      "https://push.example.test/laptop",
      "https://push.example.test/phone",
    ]);
    const payload = JSON.parse(sent[0]!.payload);
    expect(payload.body).toBe("Operator myclaude-operator needs your input");
    expect(payload.data).toEqual({ url: "/" });
    expect(sent[0]!.topic).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(sent[0]!.topic).not.toContain("myclaude");
  });
});

// A whole send through the real web-push library, without a phone: a stand-in
// push service on 127.0.0.1 receives what the library sends, and the test
// checks it the way a real push service and browser would (the VAPID token
// verifies with the public key and names this service, the body decrypts with
// the subscription's own private key). This is the proof that a new web-push
// version still works on Bun; the cases above replace the sender and cannot
// see the wire.

type ReceivedPush = {
  path: string;
  headers: Record<string, string>;
  body: Buffer;
};

function rawP256PublicKey(key: KeyObject): Buffer {
  const jwk = key.export({ format: "jwk" });
  return Buffer.concat([
    Buffer.from([4]),
    Buffer.from(String(jwk.x), "base64url"),
    Buffer.from(String(jwk.y), "base64url"),
  ]);
}

function p256PublicKeyFromRaw(raw: Buffer): KeyObject {
  return createPublicKey({
    key: {
      kty: "EC",
      crv: "P-256",
      x: raw.subarray(1, 33).toString("base64url"),
      y: raw.subarray(33, 65).toString("base64url"),
    },
    format: "jwk",
  });
}

// What a browser does with an aes128gcm push body (RFC 8188 and RFC 8291),
// written out with node:crypto so that it shares no code with the library.
function decryptAes128gcm(
  body: Buffer,
  receiver: { privateKey: KeyObject; publicKey: KeyObject; auth: Buffer },
): string {
  const salt = body.subarray(0, 16);
  const idLength = body[20]!;
  const senderPublic = body.subarray(21, 21 + idLength);
  const ciphertext = body.subarray(21 + idLength);
  const sharedSecret = diffieHellman({
    privateKey: receiver.privateKey,
    publicKey: p256PublicKeyFromRaw(senderPublic),
  });
  const keyInfo = Buffer.concat([
    Buffer.from("WebPush: info\0"),
    rawP256PublicKey(receiver.publicKey),
    senderPublic,
  ]);
  const ikm = Buffer.from(hkdfSync("sha256", sharedSecret, receiver.auth, keyInfo, 32));
  const cek = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: aes128gcm\0"), 16),
  );
  const nonce = Buffer.from(
    hkdfSync("sha256", ikm, salt, Buffer.from("Content-Encoding: nonce\0"), 12),
  );
  const decipher = createDecipheriv("aes-128-gcm", cek, nonce);
  decipher.setAuthTag(ciphertext.subarray(ciphertext.length - 16));
  const padded = Buffer.concat([
    decipher.update(ciphertext.subarray(0, ciphertext.length - 16)),
    decipher.final(),
  ]);
  // One record: the text, then the last-record delimiter 2, then zero padding.
  let end = padded.length - 1;
  while (end >= 0 && padded[end] === 0) end -= 1;
  expect(padded[end]).toBe(2);
  return padded.subarray(0, end).toString("utf8");
}

describe("a whole send through web-push to a stand-in push service", () => {
  let server: ReturnType<typeof Bun.serve> | null = null;
  const received: ReceivedPush[] = [];

  beforeAll(() => {
    // A throwaway certificate for 127.0.0.1, made at test time and kept in
    // memory only (openssl writes both parts to standard output).
    const pem = execFileSync(
      "openssl",
      [
        "req", "-x509", "-newkey", "ec",
        "-pkeyopt", "ec_paramgen_curve:prime256v1",
        "-nodes", "-days", "1", "-subj", "/CN=127.0.0.1",
        "-addext", "subjectAltName=IP:127.0.0.1",
        "-keyout", "-", "-out", "-",
      ],
      { encoding: "utf8", stdio: ["ignore", "pipe", "ignore"] },
    );
    const blocks = [...pem.matchAll(/-----BEGIN ([A-Z ]+)-----[\s\S]+?-----END \1-----/g)];
    const cert = blocks.find((block) => block[1] === "CERTIFICATE")?.[0];
    const key = blocks.find((block) => block[1]!.endsWith("KEY"))?.[0];
    if (!cert || !key) throw new Error("openssl made no test certificate");
    server = Bun.serve({
      hostname: "127.0.0.1",
      port: 0,
      tls: { cert, key },
      async fetch(request) {
        const path = new URL(request.url).pathname;
        received.push({
          path,
          headers: Object.fromEntries(request.headers),
          body: Buffer.from(await request.arrayBuffer()),
        });
        // A real push service answers 201 Created, 410 Gone for a
        // subscription the browser dropped, 5xx when it is unwell.
        if (path.endsWith("/gone")) return new Response("gone", { status: 410 });
        if (path.endsWith("/unwell")) return new Response("busy", { status: 503 });
        return new Response("", { status: 201 });
      },
    });
  });

  afterAll(() => {
    server?.stop(true);
  });

  function endpoint(device: string): string {
    return `https://127.0.0.1:${server!.port}/push/${device}`;
  }

  // The sender DeckTerm uses, with one addition: an agent that accepts the
  // throwaway certificate. Bun 1.3 ignores a `ca` given to an https.Agent,
  // so the agent skips verification instead; it reaches only this test's own
  // server, and DeckTerm's options pass through unchanged.
  const testAgent = new Agent({ rejectUnauthorized: false });
  const sendThroughLibrary = ((subscription, payload, options) =>
    webPush.sendNotification(subscription, payload, {
      ...options,
      agent: testAgent,
    })) as typeof webPush.sendNotification;

  function makeVapidConfig(): WebPushConfig {
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    return {
      publicKey: rawP256PublicKey(publicKey).toString("base64url"),
      privateKey: String(privateKey.export({ format: "jwk" }).d),
      subject: "mailto:deckterm@example.test",
    };
  }

  function makeBrowserSubscription() {
    const { publicKey, privateKey } = generateKeyPairSync("ec", {
      namedCurve: "P-256",
    });
    return { publicKey, privateKey, auth: randomBytes(16) };
  }

  test("the token verifies, names the service, and the body decrypts to the payload", async () => {
    received.length = 0;
    const state = await createState();
    const config = makeVapidConfig();
    const browser = makeBrowserSubscription();
    upsertPushSubscription(state.db, {
      userId: "user-a",
      endpoint: endpoint("device-1"),
      p256dh: rawP256PublicKey(browser.publicKey).toString("base64url"),
      auth: browser.auth.toString("base64url"),
    });
    const terminalId = "4b6f3c1e-8f2a-4d6b-9c1e-2a3b4c5d6e7f";
    const before = Math.floor(Date.now() / 1000);

    const result = await dispatchCompletionPush({
      db: state.db,
      config,
      userId: "user-a",
      terminalId,
      kind: "agent",
      send: sendThroughLibrary,
    });

    expect(result).toEqual({
      configured: true,
      attempted: 1,
      delivered: 1,
      staleRemoved: 0,
      failed: 0,
    });
    expect(received).toHaveLength(1);
    const push = received[0]!;
    expect(push.path).toBe("/push/device-1");
    expect(push.headers["ttl"]).toBe("300");
    expect(push.headers["urgency"]).toBe("high");
    expect(push.headers["topic"]).toMatch(/^[A-Za-z0-9_-]{24}$/);
    expect(push.headers["content-encoding"]).toBe("aes128gcm");

    // (a) The VAPID header: "vapid t=<JWT>, k=<public key>".
    const authorization = push.headers["authorization"] ?? "";
    const match = /^vapid t=([^,]+), k=([A-Za-z0-9_-]+)$/.exec(authorization);
    expect(match).not.toBeNull();
    const [jwt, k] = [match![1]!, match![2]!];
    expect(k).toBe(config.publicKey);
    const [headerPart, claimsPart, signaturePart] = jwt.split(".");
    expect(JSON.parse(Buffer.from(headerPart!, "base64url").toString())).toEqual({
      typ: "JWT",
      alg: "ES256",
    });
    const vapidPublicKey = p256PublicKeyFromRaw(Buffer.from(config.publicKey, "base64url"));
    const signed = Buffer.from(`${headerPart}.${claimsPart}`);
    const signature = Buffer.from(signaturePart!, "base64url");
    expect(
      verify("sha256", signed, { key: vapidPublicKey, dsaEncoding: "ieee-p1363" }, signature),
    ).toBe(true);
    // The same signature must not verify with some other key.
    const otherKey = generateKeyPairSync("ec", { namedCurve: "P-256" }).publicKey;
    expect(
      verify("sha256", signed, { key: otherKey, dsaEncoding: "ieee-p1363" }, signature),
    ).toBe(false);
    const claims = JSON.parse(Buffer.from(claimsPart!, "base64url").toString());
    expect(claims.aud).toBe(`https://127.0.0.1:${server!.port}`);
    expect(claims.sub).toBe(config.subject);
    // A push service refuses a token that lives longer than 24 hours.
    expect(claims.exp).toBeGreaterThan(before);
    expect(claims.exp).toBeLessThanOrEqual(before + 24 * 60 * 60);

    // (b) The body decrypts, with the subscription's private key, to exactly
    // the payload DeckTerm built.
    const text = decryptAes128gcm(push.body, browser);
    expect(JSON.parse(text)).toEqual({
      title: "DeckTerm",
      body: "Agent turn finished",
      tag: `deckterm-${push.headers["topic"]}`,
      data: { url: `/?session=${terminalId}` },
      silent: false,
    });
    // The push service sees ciphertext only.
    expect(push.body.toString("latin1")).not.toContain("Agent turn finished");
  });

  test("the library's errors still carry the status: 410 removes the row, 503 keeps it", async () => {
    received.length = 0;
    const state = await createState();
    const config = makeVapidConfig();
    for (const device of ["gone", "unwell"]) {
      const browser = makeBrowserSubscription();
      upsertPushSubscription(state.db, {
        userId: "user-a",
        endpoint: endpoint(device),
        p256dh: rawP256PublicKey(browser.publicKey).toString("base64url"),
        auth: browser.auth.toString("base64url"),
      });
    }
    const result = await dispatchOperatorBlockedPush({
      db: state.db,
      config,
      userId: "user-a",
      operatorName: "night-operator",
      url: "/",
      send: sendThroughLibrary,
    });
    expect(received.map((push) => push.path).sort()).toEqual([
      "/push/gone",
      "/push/unwell",
    ]);
    expect(result).toEqual({
      configured: true,
      attempted: 2,
      delivered: 0,
      staleRemoved: 1,
      failed: 1,
    });
    expect(
      listPushSubscriptionsForUser(state.db, "user-a").map((row) => row.endpoint),
    ).toEqual([endpoint("unwell")]);
  });
});
