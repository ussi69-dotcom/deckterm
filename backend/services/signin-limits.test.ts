import { describe, expect, test } from "bun:test";
import {
  SIGNIN_ATTEMPTS_PER_ADDRESS,
  SIGNIN_DENY_ROWS_OVERALL,
  SIGNIN_DENY_ROWS_PER_ADDRESS,
  SIGNIN_PERSON_EXTRA_ATTEMPTS,
  SIGNIN_TRACKED_KEYS_PER_ROUTE,
  SIGNIN_UNKNOWN_ADDRESS,
  SIGNIN_WINDOW_MS,
  SIGNIN_GATE_ADDRESSES_MAX,
  canonicalAddress,
  type SigninLimits,
  type SigninLimitsProbe,
  type SigninRoute,
  createSigninLimits,
  parseSigninGateAddresses,
  signinAddressKey,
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
  test("with a route's table full of live windows, new keys share that route's one bucket (F7)", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    for (let i = 0; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
      limits.allowAttempt("login", `a${i}`);
    }
    // New keys on /auth/login share one allowance...
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("login", `new-login-${i}`)).toBe(true);
    }
    expect(limits.allowAttempt("login", "new-login-x")).toBe(false);
    // ...which callbacks do not use up: the callback table has room.
    expect(limits.allowAttempt("callback", "new-callback-0")).toBe(true);
    // With the callback table full too, new keys on /auth/callback share
    // their own bucket.
    for (let i = 1; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
      limits.allowAttempt("callback", `c${i}`);
    }
    for (let i = 1; i <= SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("callback", `new-callback-${i}`)).toBe(true);
    }
    expect(limits.allowAttempt("callback", "new-callback-x")).toBe(false);
    expect(limits.allowAttempt("login", "new-login-y")).toBe(false);
  });
});

describe("signin limits: one table per route, kept in the order of the windows", () => {
  test("with the login table full of live windows, a callback from a new key gets its own window", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    for (let i = 0; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
      expect(limits.allowAttempt("login", `a${i}`)).toBe(true);
    }
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("callback", "new-1")).toBe(true);
    }
    expect(limits.allowAttempt("callback", "new-1")).toBe(false);
    // Not a shared bucket: the next new key has its own allowance.
    expect(limits.allowAttempt("callback", "new-2")).toBe(true);
  });

  test("a sweep visits the ended windows at the front and the first live one, not the whole table", () => {
    const time = clock();
    const probe: SigninLimitsProbe = { visited: 0, sizes: { login: 0, callback: 0, denyRows: 0 } };
    const limits = createSigninLimits({ now: time.now, probe });
    const half = SIGNIN_TRACKED_KEYS_PER_ROUTE / 2;
    for (let i = 0; i < half; i += 1) limits.allowAttempt("login", `a${i}`);
    time.advance(SIGNIN_WINDOW_MS / 2);
    for (let i = half; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) limits.allowAttempt("login", `a${i}`);
    // The first half's windows end; the second half's still run.
    time.advance(SIGNIN_WINDOW_MS / 2);
    // 100 keys of the first half start new windows, which go to the end.
    for (let i = 0; i < 100; i += 1) expect(limits.allowAttempt("login", `a${i}`)).toBe(true);
    expect(probe.visited).toBe(0);
    expect(probe.sizes.login).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
    // A new key: the table is full, so the ended windows go.
    expect(limits.allowAttempt("login", "fresh")).toBe(true);
    expect(probe.visited).toBe(half - 100 + 1);
    expect(probe.sizes.login).toBe(half + 100 + 1);
    // The new key has its own window, not the shared bucket.
    for (let i = 1; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("login", "fresh")).toBe(true);
    }
    expect(limits.allowAttempt("login", "fresh")).toBe(false);
    expect(limits.allowAttempt("login", "fresh-2")).toBe(true);
    // Nothing more to sweep while there is room.
    expect(probe.visited).toBe(half - 100 + 1);
  });

  test("the tables never hold more keys than their caps", () => {
    const time = clock();
    const probe: SigninLimitsProbe = { visited: 0, sizes: { login: 0, callback: 0, denyRows: 0 } };
    const limits = createSigninLimits({ now: time.now, probe });
    for (let round = 0; round < 3; round += 1) {
      for (let i = 0; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
        limits.allowAttempt("login", `l${round}-${i}`);
        limits.allowAttempt("callback", `c${round}-${i}`);
        limits.allowDenyRow(`d${round}-${i}`);
      }
      expect(probe.sizes.login).toBeLessThanOrEqual(SIGNIN_TRACKED_KEYS_PER_ROUTE);
      expect(probe.sizes.callback).toBeLessThanOrEqual(SIGNIN_TRACKED_KEYS_PER_ROUTE);
      expect(probe.sizes.denyRows).toBeLessThanOrEqual(SIGNIN_TRACKED_KEYS_PER_ROUTE);
      time.advance(SIGNIN_WINDOW_MS / 3);
    }
    expect(probe.sizes.login).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
    expect(probe.sizes.callback).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
  });
});

// A gate in front of the local proxy (DECKTERM_SIGNIN_GATE_ADDRESSES): the
// local proxy appends the gate host's address, and the gate appended the
// person's address just before it. The list below is already canonical, as
// the start-up check hands it over.
describe("signin limits: a gate in front of the local proxy", () => {
  const GATES = ["203.0.113.50", "2001:db8::50"];
  const behind = (forwardedFor: string | null) =>
    signinClientAddress({
      peer: "127.0.0.1",
      forwardedFor,
      publishMode: "nginx",
      gateAddresses: GATES,
    });

  test("the entry the gate appended counts; entries a client wrote never do", () => {
    expect(behind("198.51.100.7, 203.0.113.50")).toBe("198.51.100.7");
    expect(behind("198.51.100.7,203.0.113.50")).toBe("198.51.100.7");
    expect(behind("forged, 198.51.100.7, 203.0.113.50")).toBe("198.51.100.7");
    expect(behind("10.0.0.1, 198.51.100.7, 203.0.113.50")).toBe("198.51.100.7");
    expect(behind("2001:db8::7, 2001:db8::50")).toBe("2001:db8::7");
  });

  test("a gate address with nothing usable before it counts as the gate host itself", () => {
    for (const header of [
      "203.0.113.50",
      "garbage, 203.0.113.50",
      " , 203.0.113.50",
      ",203.0.113.50",
      "<script>, 203.0.113.50",
      "999.1.1.1, 203.0.113.50",
      "gate.example.test, 203.0.113.50",
      "198.51.100.7/24, 203.0.113.50",
    ]) {
      expect([header, behind(header)]).toEqual([header, "203.0.113.50"]);
    }
    expect(behind("2001:db8::50")).toBe("2001:db8::50");
  });

  test("the appended entry may carry a port; it counts against its address", () => {
    expect(behind("198.51.100.7:51234, 203.0.113.50")).toBe("198.51.100.7");
    expect(behind("[2001:db8::7]:443, 203.0.113.50")).toBe("2001:db8::7");
    expect(behind("[2001:db8::7], 203.0.113.50")).toBe("2001:db8::7");
    expect(behind("[2001:0DB8::7]:443, 2001:db8::50")).toBe("2001:db8::7");
    // Brackets belong to IPv6 only.
    expect(behind("[198.51.100.7]:443, 203.0.113.50")).toBe("203.0.113.50");
  });

  test("addresses are compared by value, not by spelling", () => {
    // The rightmost entry written another way is still the gate.
    expect(behind("198.51.100.7, 2001:0DB8:0:0:0:0:0:50")).toBe("198.51.100.7");
    expect(behind("198.51.100.7, ::ffff:203.0.113.50")).toBe("198.51.100.7");
    expect(behind("198.51.100.7, ::FFFF:CB00:7132")).toBe("198.51.100.7");
    // The appended entry is counted in one canonical form.
    expect(behind("::ffff:198.51.100.7, 203.0.113.50")).toBe("198.51.100.7");
    expect(behind("2001:0DB8:0000::0007, 203.0.113.50")).toBe("2001:db8::7");
  });

  test("never skipped twice: an appended entry that is itself a gate address is the bucket", () => {
    expect(behind("198.51.100.7, 2001:db8::50, 203.0.113.50")).toBe("2001:db8::50");
    expect(behind("198.51.100.7, 203.0.113.50, 203.0.113.50")).toBe("203.0.113.50");
  });

  test("a rightmost entry that is not a gate address counts as today", () => {
    // A browser that reaches the local proxy directly (the office network).
    expect(behind("198.51.100.7, 192.0.2.99")).toBe("192.0.2.99");
    expect(behind("192.0.2.99")).toBe("192.0.2.99");
    expect(behind("198.51.100.7, 2001:DB8::99")).toBe("2001:db8::99");
    // Not an address at all: the peer.
    expect(behind("198.51.100.7, <script>")).toBe("127.0.0.1");
    // An entry of address characters that is not one address stays as today
    // (the text itself), and it is not the gate.
    expect(behind("198.51.100.7, 203.0.113.50:443")).toBe("203.0.113.50:443");
    expect(behind(null)).toBe("127.0.0.1");
    expect(behind("")).toBe("127.0.0.1");
  });

  test("the header is still read only in nginx mode with a loopback peer", () => {
    const header = "198.51.100.7, 203.0.113.50";
    for (const peer of ["192.0.2.44", "203.0.113.50", "2001:db8::1"]) {
      expect(
        signinClientAddress({ peer, forwardedFor: header, publishMode: "nginx", gateAddresses: GATES }),
      ).toBe(peer);
    }
    for (const publishMode of [undefined, "", "local", "direct", "cloudflare", "cloudflare-access", "cloudflare-tunnel", "NGINX"]) {
      expect(
        signinClientAddress({ peer: "127.0.0.1", forwardedFor: header, publishMode, gateAddresses: GATES }),
      ).toBe("127.0.0.1");
    }
    expect(
      signinClientAddress({ peer: null, forwardedFor: header, publishMode: "nginx", gateAddresses: GATES }),
    ).toBe(SIGNIN_UNKNOWN_ADDRESS);
  });

  test("with an empty list the entry that counts is the one of before the list", () => {
    const cases: Array<[string | null, string]> = [
      [null, "127.0.0.1"],
      ["", "127.0.0.1"],
      ["203.0.113.50", "203.0.113.50"],
      ["198.51.100.7, 203.0.113.50", "203.0.113.50"],
      ["10.9.9.9, 203.0.113.50", "203.0.113.50"],
      ["198.51.100.7, 2001:DB8::50", "2001:db8::50"],
      // The same entry, in its canonical form.
      ["198.51.100.7, ::FFFF:203.0.113.50", "203.0.113.50"],
      ["198.51.100.7, 2001:0DB8:0:0:0:0:0:50", "2001:db8::50"],
      ["198.51.100.7, <script>", "127.0.0.1"],
      ["198.51.100.7:51234", "198.51.100.7:51234"],
    ];
    for (const gateAddresses of [undefined, []]) {
      for (const [forwardedFor, expected] of cases) {
        expect([forwardedFor, signinClientAddress({ peer: "127.0.0.1", forwardedFor, publishMode: "nginx", gateAddresses })]).toEqual([
          forwardedFor,
          expected,
        ]);
      }
    }
  });

  test("a header with 5,000 entries is decided by its last two alone", () => {
    const forged = Array.from({ length: 5_000 }, (_, i) => `10.${(i >> 8) & 255}.${i & 255}.1`).join(", ");
    expect(behind(`${forged}, 198.51.100.7, 203.0.113.50`)).toBe("198.51.100.7");
    // Forged gate addresses on the left change nothing either.
    const forgedGates = Array.from({ length: 5_000 }, () => "203.0.113.50").join(",");
    expect(behind(`${forgedGates}, 198.51.100.7, 203.0.113.50`)).toBe("198.51.100.7");
    expect(behind(`${forgedGates}, garbage, 203.0.113.50`)).toBe("203.0.113.50");
    expect(behind(`${forged}, 198.51.100.7, 192.0.2.99`)).toBe("192.0.2.99");
  });
});

describe("signin limits: one text form per address", () => {
  test("an address has one canonical form, and that form is stable", () => {
    const forms: Array<[string, string | null]> = [
      ["203.0.113.50", "203.0.113.50"],
      ["2001:db8::50", "2001:db8::50"],
      ["2001:0DB8:0:0:0:0:0:50", "2001:db8::50"],
      ["2001:db8:0:0:1:0:0:1", "2001:db8::1:0:0:1"],
      ["::ffff:203.0.113.50", "203.0.113.50"],
      ["::FFFF:CB00:7132", "203.0.113.50"],
      ["0:0:0:0:0:ffff:cb00:7132", "203.0.113.50"],
      ["::1", "::1"],
      ["::", "::"],
      // Not exactly one address.
      ["", null],
      ["01.2.3.4", null],
      ["1.2.3", null],
      ["203.0.113.50:443", null],
      ["[2001:db8::50]", null],
      ["fe80::1%eth0", null],
      ["gate.example.test", null],
      [" 203.0.113.50", null],
    ];
    for (const [text, canonical] of forms) {
      expect([text, canonicalAddress(text)]).toEqual([text, canonical]);
      // Canonical text stays as it is, and the setting's parser keeps it too.
      if (canonical !== null) {
        expect([text, canonicalAddress(canonical)]).toEqual([text, canonical]);
      }
    }
    expect(parseSigninGateAddresses("2001:db8::1:0:0:1").addresses).toEqual(["2001:db8::1:0:0:1"]);
  });
});

describe("signin limits: the key the limiter counts", () => {
  const keyOf = (peer: string, forwardedFor: string | null = null, publishMode?: string) =>
    signinAddressKey(signinClientAddress({ peer, forwardedFor, publishMode }));

  test("an IPv4 address is its own key; an IPv6 address counts by its /64; unknown stays unknown", () => {
    const keys: Array<[string, string]> = [
      ["198.51.100.7", "198.51.100.7"],
      ["2001:db8:1:2::7", "2001:db8:1:2::/64"],
      ["2001:db8:1:2:ffff:ffff:ffff:ffff", "2001:db8:1:2::/64"],
      ["2001:db8::7", "2001:db8:0:0::/64"],
      ["2001:DB8:0001:0002:0:0:0:7", "2001:db8:1:2::/64"],
      ["::ffff:198.51.100.7", "198.51.100.7"],
      [SIGNIN_UNKNOWN_ADDRESS, SIGNIN_UNKNOWN_ADDRESS],
    ];
    for (const [address, key] of keys) {
      expect([address, signinAddressKey(address)]).toEqual([address, key]);
    }
    // A /64 key can never be read as one address.
    expect(canonicalAddress(signinAddressKey("2001:db8:1:2::7"))).toBeNull();
  });

  test("IPv6 addresses in one /64 share one allowance; the next /64 has its own", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    for (let i = 1; i <= 20; i += 1) {
      expect(limits.allowAttempt("login", keyOf(`2001:db8:1:2::${i.toString(16)}`))).toBe(true);
    }
    expect(limits.allowAttempt("login", keyOf("2001:db8:1:2:abcd::1"))).toBe(false);
    expect(limits.allowAttempt("login", keyOf("2001:db8:1:3::1"))).toBe(true);
    // The same through the local proxy's entry.
    expect(limits.allowAttempt("login", keyOf("127.0.0.1", "2001:db8:1:2::99", "nginx"))).toBe(false);
  });

  test("an IPv4-mapped peer counts as its IPv4 address, not as one shared /64", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    expect(signinClientAddress({ peer: "::ffff:198.51.100.7", forwardedFor: null, publishMode: undefined })).toBe("198.51.100.7");
    for (let i = 0; i < 10; i += 1) {
      expect(limits.allowAttempt("login", keyOf("::ffff:198.51.100.7"))).toBe(true);
      expect(limits.allowAttempt("login", keyOf("198.51.100.7"))).toBe(true);
    }
    expect(limits.allowAttempt("login", keyOf("::ffff:198.51.100.7"))).toBe(false);
    expect(limits.allowAttempt("login", keyOf("198.51.100.7"))).toBe(false);
    expect(limits.allowAttempt("login", keyOf("::ffff:198.51.100.8"))).toBe(true);
    expect(limits.allowAttempt("login", keyOf("::FFFF:C633:6408"))).toBe(true);
  });

  test("one IPv6 address written in upper case, with leading zeros or uncompressed is one key, as the peer and as the proxy's entry", () => {
    const spellings = [
      "2001:db8::7",
      "2001:DB8::7",
      "2001:0db8:0000:0000:0000:0000:0000:0007",
      "2001:db8:0:0:0:0:0:7",
      "2001:0DB8::0007",
    ];
    for (const spelling of spellings) {
      expect([spelling, signinClientAddress({ peer: spelling, forwardedFor: null, publishMode: undefined })]).toEqual([spelling, "2001:db8::7"]);
      expect([spelling, signinClientAddress({ peer: "127.0.0.1", forwardedFor: `10.0.0.1, ${spelling}`, publishMode: "nginx" })]).toEqual([spelling, "2001:db8::7"]);
    }
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    for (let i = 0; i < 20; i += 1) {
      const spelling = spellings[i % spellings.length];
      expect(limits.allowAttempt("callback", keyOf(i % 2 === 0 ? spelling : "127.0.0.1", i % 2 === 0 ? null : spelling, "nginx"))).toBe(true);
    }
    for (const spelling of spellings) {
      expect([spelling, limits.allowAttempt("callback", keyOf(spelling))]).toEqual([spelling, false]);
    }
  });

  test("a text that is not one address stays as it is", () => {
    expect(signinClientAddress({ peer: "127.0.0.1", forwardedFor: "198.51.100.7:51234", publishMode: "nginx" })).toBe("198.51.100.7:51234");
    expect(signinClientAddress({ peer: "abc", forwardedFor: null, publishMode: undefined })).toBe("abc");
    expect(signinAddressKey("198.51.100.7:51234")).toBe("198.51.100.7:51234");
    expect(signinAddressKey("abc")).toBe("abc");
  });
});

describe("signin limits: reading DECKTERM_SIGNIN_GATE_ADDRESSES", () => {
  test("unset, empty or blank: no list and no problem", () => {
    for (const value of [undefined, null, "", "   "]) {
      expect(parseSigninGateAddresses(value)).toEqual({ addresses: [], problems: [] });
    }
  });

  test("exact addresses are kept in one canonical form; duplicates collapse", () => {
    const accepted: Array<[string, string[]]> = [
      ["203.0.113.50", ["203.0.113.50"]],
      [" 203.0.113.50 , 2001:DB8::50 ", ["203.0.113.50", "2001:db8::50"]],
      ["2001:0DB8:0:0:0:0:0:10,2001:db8::10", ["2001:db8::10"]],
      ["::ffff:192.0.2.7", ["192.0.2.7"]],
      ["192.0.2.7, ::FFFF:192.0.2.7, 192.0.2.7", ["192.0.2.7"]],
      ["198.51.100.1,198.51.100.2", ["198.51.100.1", "198.51.100.2"]],
    ];
    for (const [value, addresses] of accepted) {
      expect([value, parseSigninGateAddresses(value)]).toEqual([value, { addresses, problems: [] }]);
    }
    expect(SIGNIN_GATE_ADDRESSES_MAX).toBe(16);
    const sixteen = Array.from({ length: 16 }, (_, i) => `198.51.100.${i + 1}`);
    expect(parseSigninGateAddresses(sixteen.join(","))).toEqual({ addresses: sixteen, problems: [] });
  });

  test("everything but exact addresses is refused, each with one plain sentence", () => {
    const refused: Array<[string, RegExp]> = [
      ["192.0.2.0/24", /range/],
      ["2001:db8::/32", /range/],
      ["gate.example.test", /host name/],
      ["01.2.3.4", /not an IP address/],
      ["fe80::1%eth0", /zone/],
      ["192.0.2.7:443", /port/],
      ["[2001:db8::7]:443", /port/],
      ["[2001:db8::7]", /port/],
      ["127.0.0.1", /loopback/],
      ["127.1.2.3", /loopback/],
      ["::1", /loopback/],
      ["::ffff:127.0.0.1", /loopback/],
      ["0.0.0.0", /unspecified/],
      ["::", /unspecified/],
      ["::ffff:0.0.0.0", /unspecified/],
      ["192.0.2.7,,192.0.2.8", /empty entry/],
      ["192.0.2.7,", /empty entry/],
      [",192.0.2.7", /empty entry/],
      [Array.from({ length: 17 }, (_, i) => `198.51.100.${i + 1}`).join(","), /more than 16/],
    ];
    for (const [value, reason] of refused) {
      const parsed = parseSigninGateAddresses(value);
      expect([value, parsed.addresses, parsed.problems.length]).toEqual([value, [], 1]);
      expect([value, parsed.problems[0]]).toEqual([value, expect.stringMatching(reason)]);
      expect(parsed.problems[0]).toStartWith("DECKTERM_SIGNIN_GATE_ADDRESSES");
      expect(parsed.problems[0].endsWith(".")).toBe(true);
    }
    // One sentence per bad entry; a good entry beside them gives no list.
    const two = parseSigninGateAddresses("192.0.2.7, 192.0.2.0/24, gate.example.test");
    expect(two.addresses).toEqual([]);
    expect(two.problems).toHaveLength(2);
    expect(two.problems[0]).toContain('"192.0.2.0/24"');
    expect(two.problems[1]).toContain('"gate.example.test"');
    // A value pasted into the wrong setting is not repeated.
    const pasted = parseSigninGateAddresses("sk_live_gate_77a1 b2");
    expect(pasted.problems).toHaveLength(1);
    expect(pasted.problems[0]).not.toContain("sk_live");
    // More than 16 entries: one sentence, not one per entry.
    const many = parseSigninGateAddresses(Array.from({ length: 5_000 }, () => "x").join(","));
    expect(many.problems).toHaveLength(1);
  });
});

// A returning person's extra allowance: only when a key's own allowance is
// spent, a request whose browser brings the session cookie of a person
// DeckTerm has seen may use that person's extra. The person function is the
// route's way to name the person (or null); the limiter only counts.
describe("signin limits: a returning person's extra allowance", () => {
  const spend = (limits: SigninLimits, route: SigninRoute, key: string) => {
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect([key, i, limits.allowAttempt(route, key)]).toEqual([key, i, true]);
    }
  };
  const newProbe = (): SigninLimitsProbe => ({ visited: 0, sizes: { login: 0, callback: 0, denyRows: 0 } });

  test("a spent key with a person: 20 more go through on the person's extra, the next is refused", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    expect(SIGNIN_PERSON_EXTRA_ATTEMPTS).toBe(20);
    spend(limits, "login", "192.0.2.1");
    expect(limits.allowAttempt("login", "192.0.2.1")).toBe(false);
    const person = () => "person p1";
    for (let i = 0; i < SIGNIN_PERSON_EXTRA_ATTEMPTS; i += 1) {
      expect([i, limits.allowAttempt("login", "192.0.2.1", person)]).toEqual([i, true]);
    }
    expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(false);
    // Without the person the key is refused as before.
    expect(limits.allowAttempt("login", "192.0.2.1")).toBe(false);
    // A minute after its first use the extra is there again.
    time.advance(SIGNIN_WINDOW_MS);
    spend(limits, "login", "192.0.2.1");
    expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(true);
  });

  test("the person function is not called while the key has room", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    let calls = 0;
    const person = () => {
      calls += 1;
      return "person p1";
    };
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("callback", "192.0.2.9", person)).toBe(true);
    }
    expect(calls).toBe(0);
    expect(limits.allowAttempt("callback", "192.0.2.9", person)).toBe(true);
    expect(calls).toBe(1);
    // A key that never runs out never asks.
    expect(limits.allowAttempt("callback", "192.0.2.10", person)).toBe(true);
    expect(calls).toBe(1);
  });

  test("two keys that bring the same person share one extra", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    spend(limits, "login", "192.0.2.1");
    spend(limits, "login", "2001:db8:1:2::/64");
    const person = () => "person p1";
    for (let i = 0; i < SIGNIN_PERSON_EXTRA_ATTEMPTS / 2; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(true);
      expect(limits.allowAttempt("login", "2001:db8:1:2::/64", person)).toBe(true);
    }
    expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(false);
    expect(limits.allowAttempt("login", "2001:db8:1:2::/64", person)).toBe(false);
    // Another person at the same key has an extra of their own.
    expect(limits.allowAttempt("login", "192.0.2.1", () => "person p2")).toBe(true);
  });

  test("the same person has one extra per route", () => {
    const time = clock();
    const limits = createSigninLimits({ now: time.now });
    const person = () => "person p1";
    spend(limits, "login", "192.0.2.1");
    for (let i = 0; i < SIGNIN_PERSON_EXTRA_ATTEMPTS; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(true);
    }
    expect(limits.allowAttempt("login", "192.0.2.1", person)).toBe(false);
    spend(limits, "callback", "192.0.2.1");
    for (let i = 0; i < SIGNIN_PERSON_EXTRA_ATTEMPTS; i += 1) {
      expect([i, limits.allowAttempt("callback", "192.0.2.1", person)]).toEqual([i, true]);
    }
    expect(limits.allowAttempt("callback", "192.0.2.1", person)).toBe(false);
  });

  test("a person table full of live windows gives no extra", () => {
    const time = clock();
    const probe = newProbe();
    const limits = createSigninLimits({ now: time.now, probe });
    spend(limits, "login", "192.0.2.1");
    for (let i = 0; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.1", () => `person ${i}`)).toBe(true);
    }
    expect(probe.sizes.personLogin).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
    // A new person gets nothing: no bucket that persons share.
    for (let i = 0; i < 3; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.1", () => `person new-${i}`)).toBe(false);
    }
    expect(probe.sizes.personLogin).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
    // A person in the table still has the rest of their extra.
    expect(limits.allowAttempt("login", "192.0.2.1", () => "person 0")).toBe(true);
    // The callback's persons are another table.
    spend(limits, "callback", "192.0.2.1");
    expect(limits.allowAttempt("callback", "192.0.2.1", () => "person new-0")).toBe(true);
    expect(probe.sizes.personCallback).toBe(1);
  });

  test("its sweep visits ended windows plus one", () => {
    const time = clock();
    const probe = newProbe();
    const limits = createSigninLimits({ now: time.now, probe });
    const half = SIGNIN_TRACKED_KEYS_PER_ROUTE / 2;
    spend(limits, "login", "192.0.2.1");
    for (let i = 0; i < half; i += 1) limits.allowAttempt("login", "192.0.2.1", () => `person ${i}`);
    time.advance(SIGNIN_WINDOW_MS / 2);
    for (let i = half; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) {
      limits.allowAttempt("login", "192.0.2.1", () => `person ${i}`);
    }
    // The first half's windows end (and the key's own); the second half's still run.
    time.advance(SIGNIN_WINDOW_MS / 2);
    spend(limits, "login", "192.0.2.2");
    // 100 persons of the first half start new windows, which go to the end.
    for (let i = 0; i < 100; i += 1) {
      expect(limits.allowAttempt("login", "192.0.2.2", () => `person ${i}`)).toBe(true);
    }
    expect(probe.visited).toBe(0);
    expect(probe.sizes.personLogin).toBe(SIGNIN_TRACKED_KEYS_PER_ROUTE);
    // A new person: the table is full, so the ended windows go.
    expect(limits.allowAttempt("login", "192.0.2.2", () => "person fresh")).toBe(true);
    expect(probe.visited).toBe(half - 100 + 1);
    expect(probe.sizes.personLogin).toBe(half + 100 + 1);
    // Nothing more to sweep while there is room.
    expect(limits.allowAttempt("login", "192.0.2.2", () => "person fresh-2")).toBe(true);
    expect(probe.visited).toBe(half - 100 + 1);
  });

  test("without a person function, and with one that returns null, every answer is the key allowance's alone", () => {
    // One script of requests, played against three limiters: no person
    // function, a function that returns null, and an explicit undefined.
    const play = (person: (() => string | null) | undefined, passIt: boolean) => {
      const time = clock();
      const limits = createSigninLimits({ now: time.now });
      const answers: boolean[] = [];
      const ask = (route: SigninRoute, key: string) =>
        answers.push(passIt ? limits.allowAttempt(route, key, person) : limits.allowAttempt(route, key));
      for (let round = 0; round < 3; round += 1) {
        for (let i = 0; i < 25; i += 1) {
          for (const key of ["192.0.2.1", "192.0.2.2", "2001:db8:1:2::/64", SIGNIN_UNKNOWN_ADDRESS]) {
            ask("login", key);
            ask("callback", key);
          }
        }
        time.advance(SIGNIN_WINDOW_MS / 2);
      }
      // A full login table: new keys share its one bucket.
      time.advance(SIGNIN_WINDOW_MS);
      for (let i = 0; i < SIGNIN_TRACKED_KEYS_PER_ROUTE; i += 1) ask("login", `fill-${i}`);
      for (let i = 0; i < 25; i += 1) ask("login", `new-${i}`);
      return answers;
    };
    const plain = play(undefined, false);
    expect(play(() => null, true)).toEqual(plain);
    expect(play(undefined, true)).toEqual(plain);
    // And the key allowance's answers are 20 a minute per key: the first round of
    // 25 is 20 yes, then 5 no, for each key and route.
    const firstKey = plain.filter((_, i) => i < 25 * 8 && i % 8 === 0);
    expect(firstKey).toEqual([...Array(20).fill(true), ...Array(5).fill(false)]);
    expect(plain.slice(-25)).toEqual([...Array(20).fill(true), ...Array(5).fill(false)]);
  });
});

describe("sign-in key: an IPv4 client behind a translator with the well-known prefix", () => {
  test("an address in 64:ff9b::/96 counts as the IPv4 address it carries, in every written form", () => {
    expect(signinAddressKey("64:ff9b::c633:6407")).toBe("198.51.100.7");
    expect(signinAddressKey("64:FF9B:0:0:0:0:C633:6407")).toBe("198.51.100.7");
    expect(signinAddressKey("64:ff9b::198.51.100.7")).toBe("198.51.100.7");
    expect(signinAddressKey("64:ff9b::c633:6408")).toBe("198.51.100.8");
    expect(signinAddressKey("64:ff9b::1")).toBe("0.0.0.1");
  });

  test("only the well-known /96 is read so: its neighbours are IPv6 networks like any other", () => {
    expect(signinAddressKey("64:ff9b:1::c633:6407")).toBe("64:ff9b:1:0::/64");
    expect(signinAddressKey("64:ff9b:0:0:1:0:c633:6407")).toBe("64:ff9b:0:0::/64");
    expect(signinAddressKey("64:ff9a::c633:6407")).toBe("64:ff9a:0:0::/64");
    expect(signinAddressKey("2001:db8::c633:6407")).toBe("2001:db8:0:0::/64");
  });

  test("a translated client and the same client over IPv4 share one allowance; another translated client has its own", () => {
    const limits = createSigninLimits({ now: () => 1_000 });
    const key = (address: string) =>
      signinAddressKey(signinClientAddress({ peer: address, forwardedFor: null, publishMode: undefined }));
    for (let i = 0; i < SIGNIN_ATTEMPTS_PER_ADDRESS; i += 1) {
      expect(limits.allowAttempt("login", key("64:ff9b::c633:6407"))).toBe(true);
    }
    expect(limits.allowAttempt("login", key("198.51.100.7"))).toBe(false);
    expect(limits.allowAttempt("login", key("64:ff9b::c633:6408"))).toBe(true);
  });
});
