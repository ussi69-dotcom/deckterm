import { afterEach, describe, expect, test } from "bun:test";
import { createECDH, randomBytes } from "node:crypto";
import * as webPush from "web-push";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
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
import { checkPushEndpoint } from "./services/push-endpoint-hosts";

const tempDirs: string[] = [];

afterEach(async () => {
  await Promise.all(
    tempDirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })),
  );
});

function base64urlBytes(length: number, fill: number): string {
  return Buffer.alloc(length, fill).toString("base64url");
}

// The tests' endpoints are on a host of their own, listed the way an
// administrator lists one in DECKTERM_PUSH_EXTRA_HOSTS.
const TEST_PUSH_HOSTS = ["push.example.test"];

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
    expect(
      validatePushSubscriptionInput(validSubscription(), TEST_PUSH_HOSTS).ok,
    ).toBe(true);
    expect(
      validatePushSubscriptionInput(
        {
          ...validSubscription(),
          endpoint: "http://push.example.test/device-a",
        },
        TEST_PUSH_HOSTS,
      ),
    ).toEqual({ ok: false, reason: "invalid_endpoint" });
    expect(
      validatePushSubscriptionInput(
        {
          ...validSubscription(),
          keys: { p256dh: "short", auth: "short" },
        },
        TEST_PUSH_HOSTS,
      ),
    ).toEqual({ ok: false, reason: "invalid_keys" });
  });

  test("a subscription is accepted only on a push service's host", () => {
    // Without the administrator's extra host the tests' own host is refused.
    expect(validatePushSubscriptionInput(validSubscription())).toEqual({
      ok: false,
      reason: "endpoint_host_not_allowed",
      host: "push.example.test",
    });
    expect(
      validatePushSubscriptionInput(
        validSubscription("https://intranet.example.test/admin?x=1"),
        TEST_PUSH_HOSTS,
      ),
    ).toEqual({
      ok: false,
      reason: "endpoint_host_not_allowed",
      host: "intranet.example.test",
    });
    expect(
      validatePushSubscriptionInput(
        validSubscription("https://fcm.googleapis.com/fcm/send/abc"),
      ).ok,
    ).toBe(true);
  });

  test("the push library itself builds its request for the checked host", () => {
    // No request is sent: generateRequestDetails only builds one. The
    // address it will call and the audience it signs for must both be the
    // host the check read, also for a stored text the two parsers could
    // read differently.
    const vapid = webPush.generateVAPIDKeys();
    const browser = createECDH("prime256v1");
    browser.generateKeys();
    const keys = {
      p256dh: browser.getPublicKey().toString("base64url"),
      auth: randomBytes(16).toString("base64url"),
    };
    for (const [stored, host] of [
      ["https://fcm.googleapis.com/fcm/send/abc", "fcm.googleapis.com"],
      ["https://FCM.googleapis.com\\fcm/send/abc", "fcm.googleapis.com"],
      [
        "https://updates.push.services.mozilla.com/wpush/v2/abc?x=@intranet.example.test",
        "updates.push.services.mozilla.com",
      ],
      ["https://web.push.apple.com/abc#@intranet.example.test", "web.push.apple.com"],
    ] as const) {
      const check = checkPushEndpoint(stored);
      expect(check.ok).toBe(true);
      if (!check.ok) continue;
      const details = webPush.generateRequestDetails(
        { endpoint: check.href, keys },
        "{}",
        {
          TTL: 300,
          vapidDetails: {
            subject: "mailto:deckterm@example.test",
            publicKey: vapid.publicKey,
            privateKey: vapid.privateKey,
          },
        },
      );
      expect(new URL(details.endpoint).host).toBe(host);
      const token = /vapid t=([^,\s]+)/.exec(
        String((details.headers as Record<string, unknown>).Authorization),
      )?.[1];
      expect(token).toBeTruthy();
      const claims = JSON.parse(
        Buffer.from(String(token).split(".")[1]!, "base64url").toString("utf8"),
      ) as { aud: string };
      expect(claims.aud).toBe(`https://${host}`);
    }
  });

  test("a stored row on another host is never sent to, and what is sent is the checked address", async () => {
    const state = await createState();
    // Rows as an older server could have stored them: any https address.
    for (const endpoint of [
      "https://push.example.test/ok",
      "https://intranet.example.test/admin",
      "https://PUSH.example.test/upper",
    ]) {
      const subscription = validSubscription(endpoint);
      upsertPushSubscription(state.db, {
        userId: "user-a",
        endpoint: subscription.endpoint,
        p256dh: subscription.keys.p256dh,
        auth: subscription.keys.auth,
      });
    }
    const sentTo: string[] = [];
    const result = await dispatchCompletionPush({
      db: state.db,
      config: validConfig(),
      extraHosts: TEST_PUSH_HOSTS,
      userId: "user-a",
      terminalId: "terminal-id",
      kind: "agent",
      send: (async (subscription) => {
        sentTo.push(subscription.endpoint);
        return { statusCode: 201, headers: {}, body: "" };
      }) as typeof import("web-push").sendNotification,
    });
    expect(sentTo.sort()).toEqual([
      "https://push.example.test/ok",
      "https://push.example.test/upper",
    ]);
    expect(result).toEqual({
      configured: true,
      attempted: 3,
      delivered: 2,
      staleRemoved: 0,
      failed: 1,
    });
    // The refused row stays: a host put back on the list works again.
    expect(listPushSubscriptionsForUser(state.db, "user-a")).toHaveLength(3);

    // With no extra host, nothing of these rows is sent.
    const none: string[] = [];
    const strict = await dispatchCompletionPush({
      db: state.db,
      config: validConfig(),
      extraHosts: [],
      userId: "user-a",
      terminalId: "terminal-id",
      kind: "agent",
      send: (async (subscription) => {
        none.push(subscription.endpoint);
        return { statusCode: 201, headers: {}, body: "" };
      }) as typeof import("web-push").sendNotification,
    });
    expect(none).toEqual([]);
    expect(strict.failed).toBe(3);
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
      extraHosts: TEST_PUSH_HOSTS,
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
      extraHosts: TEST_PUSH_HOSTS,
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
        extraHosts: TEST_PUSH_HOSTS,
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
      extraHosts: TEST_PUSH_HOSTS,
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
