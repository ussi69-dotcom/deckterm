import { createHash } from "node:crypto";
import type { Database } from "bun:sqlite";
import * as webPush from "web-push";
import {
  deletePushSubscriptionById,
  listPushSubscriptionsForUser,
} from "./foundation-state";

export type WebPushConfig = {
  publicKey: string;
  privateKey: string;
  subject: string;
};

export type ValidatedPushSubscription = {
  endpoint: string;
  expirationTime: number | null;
  keys: { p256dh: string; auth: string };
};

type PushSender = typeof webPush.sendNotification;

const BASE64URL_RE = /^[A-Za-z0-9_-]+$/;
const MAX_ENDPOINT_LENGTH = 2048;
const MAX_KEY_LENGTH = 256;

function decodedByteLength(value: string): number {
  try {
    return Buffer.from(value, "base64url").byteLength;
  } catch {
    return -1;
  }
}

function validVapidSubject(value: string): boolean {
  if (value.startsWith("mailto:")) {
    return /^mailto:[^\s@]+@[^\s@]+$/.test(value);
  }
  try {
    return new URL(value).protocol === "https:";
  } catch {
    return false;
  }
}

export function resolveWebPushConfig(
  env: Record<string, string | undefined> = process.env,
): WebPushConfig | null {
  const publicKey = String(env.DECKTERM_VAPID_PUBLIC_KEY || "").trim();
  const privateKey = String(env.DECKTERM_VAPID_PRIVATE_KEY || "").trim();
  const subject = String(env.DECKTERM_VAPID_SUBJECT || "").trim();
  if (!publicKey || !privateKey || !subject) return null;
  if (
    !BASE64URL_RE.test(publicKey) ||
    !BASE64URL_RE.test(privateKey) ||
    decodedByteLength(publicKey) !== 65 ||
    decodedByteLength(privateKey) !== 32 ||
    !validVapidSubject(subject)
  ) {
    return null;
  }
  return { publicKey, privateKey, subject };
}

export function validatePushSubscriptionInput(
  value: unknown,
):
  | { ok: true; subscription: ValidatedPushSubscription }
  | { ok: false; reason: string } {
  if (!value || typeof value !== "object" || Array.isArray(value)) {
    return { ok: false, reason: "subscription_required" };
  }
  const candidate = value as {
    endpoint?: unknown;
    expirationTime?: unknown;
    keys?: { p256dh?: unknown; auth?: unknown };
  };
  if (
    typeof candidate.endpoint !== "string" ||
    !candidate.endpoint ||
    candidate.endpoint.length > MAX_ENDPOINT_LENGTH
  ) {
    return { ok: false, reason: "invalid_endpoint" };
  }
  try {
    if (new URL(candidate.endpoint).protocol !== "https:") {
      return { ok: false, reason: "invalid_endpoint" };
    }
  } catch {
    return { ok: false, reason: "invalid_endpoint" };
  }
  const p256dh = candidate.keys?.p256dh;
  const auth = candidate.keys?.auth;
  if (
    typeof p256dh !== "string" ||
    typeof auth !== "string" ||
    !p256dh ||
    !auth ||
    p256dh.length > MAX_KEY_LENGTH ||
    auth.length > MAX_KEY_LENGTH ||
    !BASE64URL_RE.test(p256dh) ||
    !BASE64URL_RE.test(auth) ||
    decodedByteLength(p256dh) !== 65 ||
    decodedByteLength(auth) < 16
  ) {
    return { ok: false, reason: "invalid_keys" };
  }
  const rawExpiration = candidate.expirationTime;
  const expirationTime =
    rawExpiration === null || rawExpiration === undefined
      ? null
      : Number(rawExpiration);
  if (
    expirationTime !== null &&
    (!Number.isSafeInteger(expirationTime) || expirationTime < 0)
  ) {
    return { ok: false, reason: "invalid_expiration" };
  }
  return {
    ok: true,
    subscription: {
      endpoint: candidate.endpoint,
      expirationTime,
      keys: { p256dh, auth },
    },
  };
}

function compactHash(value: string): string {
  return createHash("sha256").update(value).digest("base64url").slice(0, 24);
}

type PushDispatchResult = {
  configured: boolean;
  attempted: number;
  delivered: number;
  staleRemoved: number;
  failed: number;
};

export async function dispatchCompletionPush({
  db,
  config,
  userId,
  terminalId,
  kind,
  now = Date.now(),
  send = webPush.sendNotification,
}: {
  db: Database;
  config: WebPushConfig | null;
  userId: string;
  terminalId: string;
  kind: "agent" | "command" | "input";
  now?: number;
  send?: PushSender;
}): Promise<PushDispatchResult> {
  const payload = JSON.stringify({
    title: "DeckTerm",
    // Generic text only: terminal/agent output never leaves the host in a
    // push payload.
    body:
      kind === "input"
        ? "Agent needs your input"
        : kind === "agent"
          ? "Agent turn finished"
          : "Command finished",
    tag: `deckterm-${compactHash(terminalId)}`,
    // Deep link to the session. The payload is encrypted end to end; the
    // topic header the push service can read stays a hash.
    data: { url: `/?session=${encodeURIComponent(terminalId)}` },
    silent: false,
  });

  return sendPushToUser({
    db,
    config,
    userId,
    payload,
    topic: compactHash(terminalId),
    now,
    send,
  });
}

/**
 * An operator session (outside DeckTerm) is waiting for an answer. Its name
 * is the owner's own label, not screen output, so it may be named here; the
 * tag and the topic header the push service can read stay hashes.
 */
export function buildOperatorBlockedPushPayload(
  operatorName: string,
  url: string,
): string {
  return JSON.stringify({
    title: "DeckTerm",
    body: `Operator ${operatorName} needs your input`,
    tag: `deckterm-operator-${compactHash(operatorName)}`,
    data: { url },
    silent: false,
  });
}

export async function dispatchOperatorBlockedPush({
  db,
  config,
  userId,
  operatorName,
  url,
  now = Date.now(),
  send = webPush.sendNotification,
}: {
  db: Database;
  config: WebPushConfig | null;
  userId: string;
  operatorName: string;
  /** Same-origin deep link: the user's attached view, else the app. */
  url: string;
  now?: number;
  send?: PushSender;
}): Promise<PushDispatchResult> {
  return sendPushToUser({
    db,
    config,
    userId,
    payload: buildOperatorBlockedPushPayload(operatorName, url),
    topic: compactHash(`operator:${operatorName}`),
    now,
    send,
  });
}

async function sendPushToUser({
  db,
  config,
  userId,
  payload,
  topic,
  now,
  send,
}: {
  db: Database;
  config: WebPushConfig | null;
  userId: string;
  payload: string;
  topic: string;
  now: number;
  send: PushSender;
}): Promise<PushDispatchResult> {
  if (!config) {
    return {
      configured: false,
      attempted: 0,
      delivered: 0,
      staleRemoved: 0,
      failed: 0,
    };
  }

  const subscriptions = listPushSubscriptionsForUser(db, userId);
  const result = {
    configured: true,
    attempted: subscriptions.length,
    delivered: 0,
    staleRemoved: 0,
    failed: 0,
  };

  await Promise.all(
    subscriptions.map(async (subscription) => {
      if (
        subscription.expirationTime !== null &&
        subscription.expirationTime <= now
      ) {
        if (deletePushSubscriptionById(db, userId, subscription.id)) {
          result.staleRemoved += 1;
        }
        return;
      }
      try {
        await send(
          {
            endpoint: subscription.endpoint,
            expirationTime: subscription.expirationTime,
            keys: {
              p256dh: subscription.p256dh,
              auth: subscription.auth,
            },
          },
          payload,
          {
            TTL: 300,
            urgency: "high",
            topic,
            timeout: 10_000,
            vapidDetails: config,
          },
        );
        result.delivered += 1;
      } catch (error) {
        const statusCode = Number(
          (error as { statusCode?: unknown } | null)?.statusCode || 0,
        );
        if (
          (statusCode === 404 || statusCode === 410) &&
          deletePushSubscriptionById(db, userId, subscription.id)
        ) {
          result.staleRemoved += 1;
        } else {
          result.failed += 1;
        }
      }
    }),
  );
  return result;
}
