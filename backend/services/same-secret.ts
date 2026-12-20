// One comparison for secret values: whether two strings are equal, decided
// without an early exit at the first difference. Both sides are hashed first,
// so the comparison always covers 32 bytes, whatever the lengths, and the
// time it takes says nothing about how much of the value was right.
//
// The OIDC client compares state and nonce with it; the sign-in routes compare
// the state of the identity provider's answer with the state in the sign-in
// cookie. The routes may not import the OIDC client (oidc-client.test.ts
// checks), so the helper lives here, where both can use it.

import { createHash, timingSafeEqual } from "node:crypto";

/** Compares two strings without an early exit on the first difference. An
 * empty or non-string value is never equal. */
export function sameSecret(actual: unknown, expected: string): boolean {
  if (typeof actual !== "string" || actual.length === 0) return false;
  const a = createHash("sha256").update(actual, "utf8").digest();
  const b = createHash("sha256").update(expected, "utf8").digest();
  return timingSafeEqual(a, b);
}
