import { ApiRequest as Request } from "./test-support/api-request";
import { afterAll, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import {
  initializeFoundationState,
  listPushSubscriptionsForUser,
} from "./services/foundation-state";
import { E2E_RUN_COOKIE_NAME } from "./services/foundation-actors";

const keys = [
  "DECKTERM_STATE_DIR",
  "ALLOWED_FILE_ROOTS",
  "DECKTERM_RUNTIME_ENV",
  "DECKTERM_PUBLISH_MODE",
  "DECKTERM_LEGACY_NO_BOOTSTRAP",
  "CF_ACCESS_REQUIRED",
  "DECKTERM_VAPID_PUBLIC_KEY",
  "DECKTERM_VAPID_PRIVATE_KEY",
  "DECKTERM_VAPID_SUBJECT",
  "DECKTERM_PUSH_EXTRA_HOSTS",
] as const;
const previous = Object.fromEntries(keys.map((key) => [key, process.env[key]]));
let stateDir = "";

afterAll(async () => {
  for (const key of keys) {
    if (previous[key] === undefined) delete process.env[key];
    else process.env[key] = previous[key];
  }
  if (stateDir) await rm(stateDir, { recursive: true, force: true });
});

test("push API stores only the canonical caller subscription and never echoes secrets", async () => {
  stateDir = await mkdtemp(
    join(process.env.HOME || "/tmp", ".deckterm-push-api-"),
  );
  process.env.DECKTERM_STATE_DIR = stateDir;
  process.env.ALLOWED_FILE_ROOTS = stateDir;
  process.env.DECKTERM_RUNTIME_ENV = "development";
  process.env.DECKTERM_LEGACY_NO_BOOTSTRAP = "1";
  process.env.CF_ACCESS_REQUIRED = "0";
  delete process.env.DECKTERM_PUBLISH_MODE;
  process.env.DECKTERM_VAPID_PUBLIC_KEY = Buffer.alloc(65, 3).toString(
    "base64url",
  );
  process.env.DECKTERM_VAPID_PRIVATE_KEY = Buffer.alloc(32, 4).toString(
    "base64url",
  );
  process.env.DECKTERM_VAPID_SUBJECT = "mailto:deckterm@example.test";
  // The tests' endpoints are on a host of their own, listed as an
  // administrator lists one.
  process.env.DECKTERM_PUSH_EXTRA_HOSTS = "push.example.test";

  const seeded = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: process.env,
  });
  const now = new Date().toISOString();
  seeded.db
    .query(
      `INSERT INTO users
        (id, email, display_name, role, disabled, created_at, updated_at)
       VALUES ('anonymous', NULL, 'Local user', 'owner', 0, ?, ?)`,
    )
    .run(now, now);
  seeded.db.close();

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const configResponse = await app.fetch(
    new Request("http://localhost/api/notifications/push"),
  );
  expect(configResponse.status).toBe(200);
  const config = await configResponse.json();
  expect(config).toEqual({
    configured: true,
    publicKey: process.env.DECKTERM_VAPID_PUBLIC_KEY,
  });

  const subscription = {
    endpoint: "https://push.example.test/api-secret-device",
    expirationTime: null,
    keys: {
      p256dh: Buffer.alloc(65, 1).toString("base64url"),
      auth: Buffer.alloc(16, 2).toString("base64url"),
    },
  };
  const subscribeResponse = await app.fetch(
    new Request("http://localhost/api/notifications/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription }),
    }),
  );
  expect(subscribeResponse.status).toBe(200);
  const responseText = await subscribeResponse.text();
  expect(responseText).toBe('{"ok":true}');
  expect(responseText).not.toContain(subscription.endpoint);
  expect(responseText).not.toContain(subscription.keys.auth);

  const check = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: process.env,
  });
  expect(listPushSubscriptionsForUser(check.db, "anonymous")).toHaveLength(1);
  const audit = check.db
    .query(
      `SELECT data_json FROM audit_events
       WHERE action = 'push.subscribe' ORDER BY created_at DESC LIMIT 1`,
    )
    .get() as { data_json: string };
  expect(audit.data_json).toBe("{}");
  expect(audit.data_json).not.toContain(subscription.endpoint);

  // An endpoint on a host that is no push service is refused before anything
  // is stored: the server would later send its requests to that address.
  const refused = await app.fetch(
    new Request("http://localhost/api/notifications/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        subscription: {
          ...subscription,
          endpoint: "https://169.254.169.254/latest/meta-data?device-secret",
        },
      }),
    }),
  );
  expect(refused.status).toBe(400);
  const refusedBody = (await refused.json()) as {
    error: string;
    reason: string;
    host: string;
  };
  expect(refusedBody.reason).toBe("endpoint_host_not_allowed");
  expect(refusedBody.host).toBe("169.254.169.254");
  expect(refusedBody.error).toContain("DECKTERM_PUSH_EXTRA_HOSTS");
  expect(listPushSubscriptionsForUser(check.db, "anonymous")).toHaveLength(1);
  const denied = check.db
    .query(
      `SELECT decision, data_json FROM audit_events
       WHERE action = 'push.subscribe' AND reason = 'endpoint_host_not_allowed'`,
    )
    .all() as Array<{ decision: string; data_json: string }>;
  // The host only: the rest of the address may be a device's secret.
  expect(denied).toEqual([
    { decision: "deny", data_json: '{"host":"169.254.169.254"}' },
  ]);

  // An actor without push rights gets a quiet "not available" probe (no 403
  // in every page load's console), while writes stay strictly denied.
  check.db.query(`UPDATE users SET disabled = 1 WHERE id = 'anonymous'`).run();
  check.db.close();
  const deniedProbe = await app.fetch(
    new Request("http://localhost/api/notifications/push"),
  );
  expect(deniedProbe.status).toBe(200);
  expect(await deniedProbe.json()).toEqual({
    configured: false,
    publicKey: null,
    available: false,
  });
  const deniedWrite = await app.fetch(
    new Request("http://localhost/api/notifications/push", {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ subscription }),
    }),
  );
  expect(deniedWrite.status).toBe(403);
});

// Runs after the test above, on the same server module and state dir.
test("an e2e run actor cannot register a device under the host's user", async () => {
  const runId = "0123456789abcdef0123456789abcdef";
  const db = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: process.env,
  });
  db.db.query(`UPDATE users SET disabled = 0 WHERE id = 'anonymous'`).run();
  const before = listPushSubscriptionsForUser(db.db, "anonymous").length;
  db.db.close();

  const { createWebApp } = await import("./server");
  const app = createWebApp();
  const cookie = `${E2E_RUN_COOKIE_NAME}=${runId}`;
  const subscription = {
    endpoint: "https://push.example.test/e2e-run-device",
    expirationTime: null,
    keys: {
      p256dh: Buffer.alloc(65, 5).toString("base64url"),
      auth: Buffer.alloc(16, 6).toString("base64url"),
    },
  };
  const subscribe = await app.fetch(
    new Request("http://127.0.0.1:4174/api/notifications/push", {
      method: "POST",
      headers: { "content-type": "application/json", cookie },
      body: JSON.stringify({ subscription }),
    }),
  );
  expect(subscribe.status).toBe(403);
  expect(((await subscribe.json()) as { reason: string }).reason).toBe("e2e_run_actor");
  const probe = await app.fetch(
    new Request("http://127.0.0.1:4174/api/notifications/push", {
      headers: { cookie },
    }),
  );
  expect(await probe.json()).toEqual({
    configured: false,
    publicKey: null,
    available: false,
  });

  const check = await initializeFoundationState({
    stateDir,
    allowedFileRoots: [stateDir],
    env: process.env,
  });
  expect(listPushSubscriptionsForUser(check.db, "anonymous")).toHaveLength(before);
  check.db.close();
});
