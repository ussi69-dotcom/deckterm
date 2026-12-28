import { Database } from "bun:sqlite";
import { expect, test } from "bun:test";
import { Hono } from "hono";
import { migrateFoundationDb } from "./foundation-state";
import type { OidcConfig } from "./oidc-config";
import { registerOidcSignInRoutes, type OidcSignInClient } from "./oidc-routes";
import {
  SIGNIN_COOKIE,
  SIGNIN_COOKIE_MAX_LENGTH,
  SIGNIN_KEY_ROTATION_MS,
  SIGNIN_REPLAY_LIST_MAX,
  createSigninCookieSealer,
  createSigninReplayList,
  sameSigninState,
  signinCookieHeader,
  type SigninCookieValues,
} from "./signin-cookie";

// The sign-in in progress in an encrypted cookie (signin-cookie.ts): what one
// sealer seals it opens again, and nothing else; the key is replaced every
// hour and the previous one still opens; the replay list is bounded and
// refuses only states it was given.

const FP = "f".repeat(64);
const OTHER_FP = "e".repeat(64);
const T0 = Date.UTC(2026, 11, 19, 12, 0, 0);
const MINUTE = 60 * 1000;

function randomValue(): string {
  return Buffer.from(crypto.getRandomValues(new Uint8Array(32))).toString("base64url");
}

function values(overrides: Partial<SigninCookieValues> = {}): Omit<SigninCookieValues, "fingerprint"> {
  return {
    state: randomValue(),
    nonce: randomValue(),
    codeVerifier: randomValue(),
    returnTo: "/index.html?view=git",
    createdAt: T0,
    expiresAt: T0 + 10 * MINUTE,
    ...overrides,
  };
}

function clock(start = T0) {
  let now = start;
  return {
    now: () => now,
    move: (ms: number) => {
      now += ms;
    },
  };
}

function bytesOf(text: string): Uint8Array {
  return new Uint8Array(Buffer.from(text, "base64url"));
}

function textOf(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("base64url");
}

test("seal then open gives the same values back, with and without a return address", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  for (const returnTo of ["/index.html?view=git", null]) {
    const input = values({ returnTo });
    const sealed = await sealer.seal(input, FP);
    expect(sealed).toMatch(/^[A-Za-z0-9_-]+$/);
    // Nothing of the values can be read from the cookie.
    for (const secret of [input.state, input.nonce, input.codeVerifier, FP]) {
      expect(sealed.includes(secret)).toBe(false);
      expect(Buffer.from(sealed, "base64url").toString("latin1").includes(secret)).toBe(false);
    }
    expect(await sealer.open(sealed)).toEqual({ ok: true, values: { ...input, fingerprint: FP } });
  }
  // A cookie sealed with another configuration opens with that fingerprint;
  // the callback compares it (config_changed).
  const other = await sealer.open(await sealer.seal(values(), OTHER_FP));
  expect(other.ok && other.values.fingerprint).toBe(OTHER_FP);
});

test("the key is AES-GCM 256 and not extractable; every cookie gets a fresh random 12-byte IV and the key id plus a fixed label as additional data", async () => {
  const subtle = crypto.subtle as any;
  const generateKey = subtle.generateKey;
  const encrypt = subtle.encrypt;
  const keys: CryptoKey[] = [];
  const encryptions: Array<{ iv: Uint8Array; additionalData: string; tagLength: number }> = [];
  subtle.generateKey = async function (...args: any[]) {
    const key = await generateKey.apply(crypto.subtle, args);
    keys.push(key);
    return key;
  };
  subtle.encrypt = async function (algorithm: any, ...rest: any[]) {
    encryptions.push({
      iv: new Uint8Array(algorithm.iv),
      additionalData: new TextDecoder().decode(algorithm.additionalData),
      tagLength: algorithm.tagLength,
    });
    return encrypt.call(crypto.subtle, algorithm, ...rest);
  };
  let sealedTexts: string[] = [];
  try {
    const sealer = createSigninCookieSealer({ now: clock().now });
    const input = values();
    // Two seals at the same moment share one key.
    sealedTexts = await Promise.all([sealer.seal(input, FP), sealer.seal(input, FP)]);
    sealedTexts.push(await sealer.seal(input, FP));
  } finally {
    subtle.generateKey = generateKey;
    subtle.encrypt = encrypt;
  }
  expect(keys).toHaveLength(1);
  expect(keys[0].extractable).toBe(false);
  expect(keys[0].algorithm).toEqual({ name: "AES-GCM", length: 256 } as any);
  expect([...keys[0].usages].sort()).toEqual(["decrypt", "encrypt"]);
  expect(encryptions).toHaveLength(3);
  const ivs = new Set(encryptions.map((e) => Buffer.from(e.iv).toString("hex")));
  expect(ivs.size).toBe(3);
  for (const [i, e] of encryptions.entries()) {
    expect(e.iv.length).toBe(12);
    expect(e.tagLength).toBe(128);
    const bytes = bytesOf(sealedTexts[i]);
    const keyId = Buffer.from(bytes.subarray(1, 9)).toString("hex");
    expect(e.additionalData).toBe("deckterm-signin-v1:" + keyId);
    // The IV in the cookie is the one used.
    expect(Buffer.from(bytes.subarray(9, 21)).toString("hex")).toBe(Buffer.from(e.iv).toString("hex"));
  }
  // The same values sealed three times give three different cookies.
  expect(new Set(sealedTexts).size).toBe(3);
});

test("a changed byte at any position of a sealed value is refused", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  const sealed = await sealer.seal(values(), FP);
  const bytes = bytesOf(sealed);
  for (let position = 0; position < bytes.length; position += 1) {
    for (const flip of [0x01, 0x80, 0xff]) {
      const changed = new Uint8Array(bytes);
      changed[position] ^= flip;
      const answer = await sealer.open(textOf(changed));
      // The key id (bytes 1 to 8) names no key this sealer holds; every other
      // change fails the version check or the tag.
      expect(answer).toEqual({
        ok: false,
        reason: position >= 1 && position <= 8 ? "unknown_key" : "invalid",
      });
    }
  }
  // And a changed character at any position of the text.
  for (let position = 0; position < sealed.length; position += 1) {
    const replacement = sealed[position] === "A" ? "B" : "A";
    const changed = sealed.slice(0, position) + replacement + sealed.slice(position + 1);
    expect((await sealer.open(changed)).ok).toBe(false);
  }
  // The original still opens.
  expect((await sealer.open(sealed)).ok).toBe(true);
});

test("a wrong version, a changed key id, a truncated, empty, oversized or foreign value is refused, and open never throws", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  const sealed = await sealer.seal(values(), FP);
  const bytes = bytesOf(sealed);
  const withVersion = (version: number) => {
    const changed = new Uint8Array(bytes);
    changed[0] = version;
    return textOf(changed);
  };
  const withKeyId = () => {
    const changed = new Uint8Array(bytes);
    changed.set(crypto.getRandomValues(new Uint8Array(8)), 1);
    return textOf(changed);
  };
  expect(await sealer.open(withVersion(0x02))).toEqual({ ok: false, reason: "invalid" });
  expect(await sealer.open(withVersion(0x00))).toEqual({ ok: false, reason: "invalid" });
  expect(await sealer.open(withKeyId())).toEqual({ ok: false, reason: "unknown_key" });
  // Random bytes of the right length begin with the version byte once in 256
  // draws. They are then a well-formed value of a key that nobody holds, which
  // is "unknown_key" (as with the changed key id above), not "invalid": the
  // first byte here is never the version.
  const foreign = crypto.getRandomValues(new Uint8Array(bytes.length));
  if (foreign[0] === bytes[0]) foreign[0] = 0x02;
  const refusedAsInvalid: unknown[] = [
    "",
    "A".repeat(SIGNIN_COOKIE_MAX_LENGTH + 1),
    sealed + "A".repeat(SIGNIN_COOKIE_MAX_LENGTH + 1 - sealed.length),
    sealed.slice(0, -1),
    sealed.slice(0, -4),
    sealed.slice(0, 28),
    sealed.slice(0, 50),
    sealed + "A",
    sealed + "AAAA",
    sealed + "=",
    sealed.replace(/-/g, "+").replace(/_/g, "/"),
    " " + sealed,
    sealed + ";",
    "A".repeat(43),
    randomValue() + randomValue() + randomValue(),
    textOf(foreign),
    textOf(new Uint8Array([0x01])),
    '{"state":"x"}',
    "%00",
    undefined,
    null,
    42,
    {},
    [sealed],
  ];
  for (const value of refusedAsInvalid) {
    const answer = await sealer.open(value);
    expect(answer).toEqual({ ok: false, reason: "invalid" });
  }
  // A well-formed value of a key this process never had (another process,
  // or this one before a restart) is unknown_key.
  const restarted = createSigninCookieSealer({ now: clock().now });
  expect(await restarted.open(sealed)).toEqual({ ok: false, reason: "unknown_key" });
  // A fresh sealer has no key at all yet.
  expect(await createSigninCookieSealer({ now: clock().now }).open(sealed)).toEqual({
    ok: false,
    reason: "unknown_key",
  });
});

test("seal refuses malformed values with an error that names no value, so only well-formed values are ever sealed", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  for (const bad of [
    values({ state: "short" }),
    values({ nonce: "x".repeat(200) }),
    values({ codeVerifier: "not a verifier with spaces" + "x".repeat(40) }),
    values({ returnTo: "" }),
    values({ returnTo: "/" + "x".repeat(2048) }),
    values({ returnTo: "/caf\u00e9" }),
    values({ createdAt: -1 }),
    values({ expiresAt: T0 }),
    values({ expiresAt: 1.5 }),
  ]) {
    let message = "";
    await sealer.seal(bad, FP).then(
      () => {
        throw new Error("sealed a malformed value");
      },
      (err: Error) => {
        message = err.message;
        expect(err).toBeInstanceOf(TypeError);
      },
    );
    // The error names no value.
    for (const secret of [bad.state, bad.nonce, bad.codeVerifier]) expect(message.includes(secret)).toBe(false);
  }
  await expect(sealer.seal(values(), "not a fingerprint")).rejects.toThrow(TypeError);
});

test("the previous key opens after one replacement; a key two replacements old gives unknown_key", async () => {
  const time = clock();
  const sealer = createSigninCookieSealer({ now: time.now });
  const first = await sealer.seal(values(), FP);
  time.move(SIGNIN_KEY_ROTATION_MS - 1);
  // Still the same key: a seal just before the hour does not replace it.
  const sameKey = await sealer.seal(values(), FP);
  expect(bytesOf(sameKey).subarray(1, 9)).toEqual(bytesOf(first).subarray(1, 9));
  time.move(1);
  const second = await sealer.seal(values(), FP);
  expect(bytesOf(second).subarray(1, 9)).not.toEqual(bytesOf(first).subarray(1, 9));
  expect((await sealer.open(first)).ok).toBe(true);
  expect((await sealer.open(second)).ok).toBe(true);
  time.move(SIGNIN_KEY_ROTATION_MS);
  const third = await sealer.seal(values(), FP);
  expect(await sealer.open(first)).toEqual({ ok: false, reason: "unknown_key" });
  expect((await sealer.open(second)).ok).toBe(true);
  expect((await sealer.open(third)).ok).toBe(true);
});

test("a cookie with a 2,048-character return address stays under 4,096 bytes with its name and attributes", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  // The longest return address the routes keep, in the characters a browser
  // address holds (percent-encoded), and the longest state and nonce the
  // patterns allow.
  const returnTo = ("/index.html?q=" + "%41b".repeat(600)).slice(0, 2048);
  expect(returnTo.length).toBe(2048);
  const sealed = await sealer.seal(
    values({ returnTo, state: "s".repeat(128), nonce: "n".repeat(128), codeVerifier: "v".repeat(128) }),
    FP,
  );
  expect(sealed.length).toBeLessThanOrEqual(SIGNIN_COOKIE_MAX_LENGTH);
  const header = signinCookieHeader(sealed);
  expect(header.startsWith(SIGNIN_COOKIE + "=" + sealed + ";")).toBe(true);
  expect(new TextEncoder().encode(header).length).toBeLessThan(4096);
  const opened = await sealer.open(sealed);
  expect(opened.ok && opened.values.returnTo).toBe(returnTo);
  // A value whose sealed form would be longer than open() accepts is not
  // sealed at all (a crafted address full of quotes, which JSON doubles).
  await expect(sealer.seal(values({ returnTo: "/" + '"'.repeat(2047) }), FP)).rejects.toThrow(RangeError);
});

test("the cookie header: __Host- name, Max-Age=600, Secure, HttpOnly, SameSite=Lax, Path=/, no Domain; null clears it", async () => {
  const sealer = createSigninCookieSealer({ now: clock().now });
  const sealed = await sealer.seal(values(), FP);
  expect(signinCookieHeader(sealed)).toBe(
    "__Host-deckterm_signin=" + sealed + "; Max-Age=600; Path=/; HttpOnly; Secure; SameSite=Lax",
  );
  expect(signinCookieHeader(null)).toBe("__Host-deckterm_signin=; Max-Age=0; Path=/; HttpOnly; Secure; SameSite=Lax");
  for (const bad of ["", "a;b", "a b", "x".repeat(SIGNIN_COOKIE_MAX_LENGTH + 1)]) {
    expect(() => signinCookieHeader(bad)).toThrow(TypeError);
  }
});

test("the state comparison (same-secret.ts) matches only the same state and refuses empty or missing ones", () => {
  const state = randomValue();
  expect(sameSigninState(state, state)).toBe(true);
  expect(sameSigninState(state.slice(0, -1) + (state.endsWith("A") ? "B" : "A"), state)).toBe(false);
  expect(sameSigninState("", state)).toBe(false);
  expect(sameSigninState(null, state)).toBe(false);
  expect(sameSigninState(undefined, state)).toBe(false);
  expect(sameSigninState(state + "x", state)).toBe(false);
});

test("the replay list takes a state once, keeps at most 200,000 entries and forgets the oldest first", () => {
  expect(SIGNIN_REPLAY_LIST_MAX).toBe(200_000);
  const list = createSigninReplayList();
  const now = T0;
  const later = T0 + 10 * MINUTE;
  const first = randomValue();
  expect(list.take(first, later, now)).toBe(true);
  expect(list.take(first, later, now)).toBe(false);
  const states = [first];
  for (let i = 1; i < SIGNIN_REPLAY_LIST_MAX; i += 1) {
    const state = randomValue();
    states.push(state);
    expect(list.take(state, later, now)).toBe(true);
  }
  expect(list.size).toBe(SIGNIN_REPLAY_LIST_MAX);
  // Full of live entries: the next one pushes out the oldest, and only it.
  expect(list.take(randomValue(), later, now)).toBe(true);
  expect(list.size).toBe(SIGNIN_REPLAY_LIST_MAX);
  expect(list.take(states[1], later, now)).toBe(false);
  // The forgotten first state is taken again: the list no longer refuses it
  // (the identity provider refuses the used code instead).
  expect(list.take(first, later, now)).toBe(true);
  expect(list.size).toBe(SIGNIN_REPLAY_LIST_MAX);
});

test("the replay list drops expired entries at the front first", () => {
  const list = createSigninReplayList({ max: 10 });
  const early = [randomValue(), randomValue(), randomValue()];
  const live = Array.from({ length: 7 }, () => randomValue());
  for (const state of early) expect(list.take(state, T0 + MINUTE, T0)).toBe(true);
  for (const state of live) expect(list.take(state, T0 + 10 * MINUTE, T0)).toBe(true);
  expect(list.size).toBe(10);
  // Two minutes on, the three early entries have expired: an add drops them
  // and no live one.
  expect(list.take(randomValue(), T0 + 12 * MINUTE, T0 + 2 * MINUTE)).toBe(true);
  expect(list.size).toBe(8);
  for (const state of live) expect(list.take(state, T0 + 10 * MINUTE, T0 + 2 * MINUTE)).toBe(false);
});

test("the replay list never refuses a state it was not given", () => {
  const list = createSigninReplayList();
  for (let i = 0; i < SIGNIN_REPLAY_LIST_MAX + 500; i += 1) list.take(randomValue(), T0 + MINUTE, T0);
  for (let i = 0; i < 2000; i += 1) expect(list.take(randomValue(), T0 + MINUTE, T0)).toBe(true);
  // Values that look like states, or nothing like them.
  for (const state of ["A".repeat(43), "B".repeat(43), "x", ""]) {
    expect(list.take(state, T0 + MINUTE, T0)).toBe(true);
  }
});

test("two callbacks with one state at the same moment: exactly one takes it", async () => {
  const list = createSigninReplayList();
  const state = randomValue();
  const callback = async () => {
    await Promise.resolve();
    return list.take(state, T0 + MINUTE, T0);
  };
  const answers = await Promise.all([callback(), callback(), callback()]);
  expect(answers.filter(Boolean)).toHaveLength(1);
});

// The callback's own check of the configuration (design 5.6). In production
// a new configuration needs a restart, which makes a new key, so a person
// sees server_restarted first; this check is the second guard. Here the
// routes run on their own, with a configuration the test changes between
// the start and the callback, and a client that only counts its calls.
test("the callback refuses a sign-in sealed under another configuration with config_changed, before any call to the identity provider", async () => {
  const db = new Database(":memory:");
  db.exec("PRAGMA foreign_keys = ON");
  migrateFoundationDb(db);
  const transaction = { state: randomValue(), nonce: randomValue(), codeVerifier: randomValue() };
  let callbacks = 0;
  const client: OidcSignInClient = {
    async startSignIn() {
      return { ok: true, authorizationUrl: "https://issuer.example.test/authorize", transaction };
    },
    async completeCallback() {
      callbacks += 1;
      return { ok: false, reason: "token_request_failed" };
    },
    async signOutUrl() {
      return null;
    },
  };
  const config = {
    fingerprint: FP,
    redirectUri: "https://deckterm.example.test/auth/callback",
    signinGateAddresses: [],
    sessionIdleMinutes: 120,
    sessionMaxHours: 12,
  } as unknown as { -readonly [K in keyof OidcConfig]: OidcConfig[K] };
  const app = new Hono();
  registerOidcSignInRoutes(app, { config, db: async () => db, clock: () => new Date(), client });
  try {
    const start = async () => {
      const login = await app.request("/auth/login");
      expect(login.status).toBe(302);
      const header = login.headers.getSetCookie().find((value) => value.startsWith(SIGNIN_COOKIE + "="))!;
      return header.slice(SIGNIN_COOKIE.length + 1, header.indexOf(";"));
    };
    const callback = (sealed: string) =>
      app.request("/auth/callback?code=abc&state=" + transaction.state, {
        headers: { cookie: SIGNIN_COOKIE + "=" + sealed },
      });

    const sealed = await start();
    config.fingerprint = OTHER_FP;
    const refused = await callback(sealed);
    expect(refused.headers.get("location")).toBe("/signin.html?reason=config_changed");
    expect(refused.headers.getSetCookie()).toEqual([signinCookieHeader(null)]);
    expect(callbacks).toBe(0);
    expect(
      db.query("SELECT count(*) AS n FROM audit_events WHERE action = 'auth.signin' AND reason = 'config_changed'").get(),
    ).toEqual({ n: 1 });

    // Under the configuration it was sealed with, the same kind of sign-in
    // reaches the identity provider.
    config.fingerprint = FP;
    const own = await callback(await start());
    expect(own.headers.get("location")).toBe("/signin.html?reason=token_request_failed");
    expect(callbacks).toBe(1);
  } finally {
    db.close();
  }
});
