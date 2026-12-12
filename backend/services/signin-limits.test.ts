import { describe, expect, test } from "bun:test";
import {
  SIGNIN_ATTEMPTS_PER_ADDRESS,
  SIGNIN_DENY_ROWS_OVERALL,
  SIGNIN_DENY_ROWS_PER_ADDRESS,
  SIGNIN_TRACKED_ADDRESSES_MAX,
  SIGNIN_UNKNOWN_ADDRESS,
  SIGNIN_WINDOW_MS,
  createSigninLimits,
  signinClientAddress,
} from "./signin-limits";

// Company sign-in, slice O5b (design 5.1, "Limits on the sign-in routes";
// invariant I8). Pure: an injected clock, no server.

function clock(start = 1_000_000) {
  let now = start;
  return {
    now: () => now,
    advance(ms: number) {
      now += ms;
    },
  };
}

describe("signin limits: which address a request counts against", () => {
  test("loopback peer in nginx mode uses the rightmost X-Forwarded-For entry", () => {
    for (const peer of ["127.0.0.1", "::1", "::ffff:127.0.0.1"]) {
      expect(
        signinClientAddress({
          peer,
          forwardedFor: "198.51.100.7, 203.0.113.9",
          publishMode: "nginx",
        }),
      ).toBe("203.0.113.9");
    }
    // A forged leftmost entry is never used.
    expect(
      signinClientAddress({
        peer: "127.0.0.1",
        forwardedFor: "1.1.1.1,203.0.113.9",
        publishMode: "nginx",
      }),
    ).toBe("203.0.113.9");
    // Without the header, or with a last entry that is not an address, the
    // peer itself.
    expect(
      signinClientAddress({ peer: "127.0.0.1", forwardedFor: null, publishMode: "nginx" }),
    ).toBe("127.0.0.1");
    expect(
      signinClientAddress({
        peer: "127.0.0.1",
        forwardedFor: "203.0.113.9, <script>",
        publishMode: "nginx",
      }),
    ).toBe("127.0.0.1");
    // Outside nginx mode the header is not read, even from loopback.
    for (const publishMode of [undefined, "local", "cloudflare-tunnel"]) {
      expect(
        signinClientAddress({
          peer: "127.0.0.1",
          forwardedFor: "203.0.113.9",
          publishMode,
        }),
      ).toBe("127.0.0.1");
    }
  });

  test("non-loopback peer ignores X-Forwarded-For", () => {
    expect(
      signinClientAddress({
        peer: "192.0.2.44",
        forwardedFor: "203.0.113.9",
        publishMode: "nginx",
      }),
    ).toBe("192.0.2.44");
    expect(
      signinClientAddress({
        peer: "2001:db8::1",
        forwardedFor: "203.0.113.9",
        publishMode: "nginx",
      }),
    ).toBe("2001:db8::1");
    // No peer known: one shared bucket, never the header.
    expect(
      signinClientAddress({ peer: null, forwardedFor: "203.0.113.9", publishMode: "nginx" }),
    ).toBe(SIGNIN_UNKNOWN_ADDRESS);
  });
});

describe("signin limits: counting", () => {
  test("21st request per address per minute is refused", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    expect(SIGNIN_ATTEMPTS_PER_ADDRESS).toBe(20);
    for (let i = 0; i < 20; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.1")).toBe(true);
      time.advance(1000);
    }
    expect(limits.allowAttempt("login", "192.0.2.1")).toBe(false);
    // Another address and the other route have their own count.
    expect(limits.allowAttempt("login", "192.0.2.2")).toBe(true);
    expect(limits.allowAttempt("callback", "192.0.2.1")).toBe(true);
    // A minute after the first counted request the address may try again.
    time.advance(SIGNIN_WINDOW_MS - 20 * 1000 - 1);
    expect(limits.allowAttempt("login", "192.0.2.1")).toBe(false);
    time.advance(1);
    expect(limits.allowAttempt("login", "192.0.2.1")).toBe(true);
  });

  test("deny audit rows: 5 per address and 60 overall per minute, then one suppressed-count row", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    expect([SIGNIN_DENY_ROWS_PER_ADDRESS, SIGNIN_DENY_ROWS_OVERALL]).toEqual([5, 60]);
    const answers = Array.from({ length: 7 }, () => limits.allowDenyRow("192.0.2.1"));
    expect(answers).toEqual([true, true, true, true, true, false, false]);
    // Eleven more addresses fill the overall cap (5 + 55 = 60).
    for (let n = 0; n < 11; n += 1) {
      for (let i = 0; i < 5; i += 1) {
        expect(limits.allowDenyRow(`198.51.100.${n}`)).toBe(true);
      }
    }
    expect(limits.allowDenyRow("203.0.113.1")).toBe(false);
    // Nothing to report while the minute runs.
    expect(limits.takeSuppressedCount()).toBeNull();
    time.advance(SIGNIN_WINDOW_MS);
    // Once the minute has ended: one count, reported once.
    expect(limits.takeSuppressedCount()).toBe(3);
    expect(limits.takeSuppressedCount()).toBeNull();
    // The next minute starts empty.
    expect(limits.allowDenyRow("192.0.2.1")).toBe(true);
    expect(limits.allowDenyRow("203.0.113.1")).toBe(true);
  });
});

describe("signin limits: review R3", () => {
  test("with the address table full, each route gets its own shared bucket (F7)", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    for (let i = 0; i < SIGNIN_TRACKED_ADDRESSES_MAX; i += 1) {
      limits.allowAttempt("login", `a${i}`);
    }
    // New addresses on /auth/login share one allowance...
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("login", `new-login-${i}`)).toBe(true);
    }
    expect(limits.allowAttempt("login", "new-login-x")).toBe(false);
    // ...which callbacks from new addresses do not use up.
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("callback", `new-callback-${i}`)).toBe(true);
    }
    expect(limits.allowAttempt("callback", "new-callback-x")).toBe(false);
  });
});
