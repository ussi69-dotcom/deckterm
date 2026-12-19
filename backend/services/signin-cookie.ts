// Company sign-in: the sign-in in progress, kept in an encrypted cookie in
// the person's own browser (docs/plans/2026-12-12-company-sign-in-oidc-design.md
// sections 5.1 and 5.2).
//
// Between GET /auth/login and GET /auth/callback the server must remember
// three values the OIDC client made (state, nonce and the PKCE verifier), plus
// where to go afterwards and when the sign-in expires. They travel in the
// browser's own cookie, sealed with AES-256-GCM, so the server keeps nothing
// per sign-in: no request of another browser can fill, change or end a
// person's sign-in in progress, and starting a sign-in writes nothing.
//
// The key:
// - is made with Web Crypto (crypto.subtle) at the first sign-in after start,
//   is not extractable, and lives only in this process's memory: never on
//   disk, in the database or in a backup. A restart makes a new key, so a
//   sign-in that was in progress during a restart must start again
//   (reason server_restarted);
// - is replaced every hour (at the first sign-in after that hour); the
//   previous key is kept for opening only, so no sign-in breaks at a
//   replacement. A cookie of a key two replacements old is refused. Every
//   cookie gets a fresh random 12-byte IV, and an hour keeps the number of
//   IVs per key far below the limit random IVs need.
//
// The cookie value is base64url of:
//   version (1 byte, 0x01) | key id (8 bytes) | IV (12 bytes) | ciphertext and
//   its 16-byte tag
// with "deckterm-signin-v1:" plus the key id in hex as additional
// authenticated data. The plaintext is JSON: state, nonce, codeVerifier,
// returnTo, fingerprint, createdAt, expiresAt.
//
// open() never throws. Any value that is not exactly what seal() made (wrong
// alphabet, too long, truncated, another version, a changed byte outside the
// key id) is refused as "invalid". A value whose key id this process does not
// hold is answered "unknown_key" before any tag check, so a changed key id
// reads as "unknown_key", not "invalid". The callback reports such a value as
// server_restarted: a restart is the likely explanation, not a proof of one.
// Nothing here logs, and no error message or refusal carries a value.
//
// The replay list is a first refusal inside this process. It remembers the
// states of the sign-ins the callback has already taken: while a state is on
// it, a second use of that cookie is refused without a call to the identity
// provider, and two callbacks with one cookie at the same moment end in at
// most one code exchange. A cookie cannot be deleted on the server, and the
// list is bounded, so it can forget a state whose cookie is still valid; it
// can only refuse a state it was given, never a sign-in it has not seen. (A
// restart empties the list and replaces the key, so no earlier cookie opens.)
//
// What holds without the list is the identity provider's rule: it accepts an
// authorization code once, and only with the PKCE verifier sealed in this
// browser's cookie, so the same answer never makes a second session. A cookie
// the list has forgotten can still complete a sign-in with a new code, which
// only the provider gives, to a browser that signs in there again within the
// cookie's ten minutes: DeckTerm then makes a session for the person the
// provider names, as for a sign-in started again. The callback itself
// compares the state with the cookie's before it asks the provider.

import { createHash } from "node:crypto";
import {
  CODE_VERIFIER,
  FINGERPRINT,
  LOGIN_TRANSACTION_LIFETIME_MS,
  RANDOM_VALUE,
} from "./auth-sessions";
import { sameSecret } from "./same-secret";

/** The sign-in-in-progress cookie. The __Host- prefix makes the browser
 * refuse it unless it is Secure, host-only and on Path=/, so a sibling host
 * cannot set it. */
export const SIGNIN_COOKIE = "__Host-deckterm_signin";
/** The session cookie's attributes (oidc-routes.ts). SameSite=Lax, not
 * Strict: the callback is a top-level navigation from the identity
 * provider's site, and only a Lax cookie rides along on it. */
const SIGNIN_COOKIE_ATTRIBUTES = "Path=/; HttpOnly; Secure; SameSite=Lax";

/** The first byte of every sealed value. */
export const SIGNIN_COOKIE_VERSION = 0x01;
/** The longest sealed value open() looks at, in characters. A value with a
 * return_to of 2,048 characters is about 3,200; one without, about 480. */
export const SIGNIN_COOKIE_MAX_LENGTH = 3_600;
/** How long a key seals new cookies before it is replaced. */
export const SIGNIN_KEY_ROTATION_MS = 60 * 60 * 1000;
/** The most states the replay list remembers at once. Both sign-in routes
 * allow 20 requests a minute per address, so pushing out a state that is
 * still valid (a sign-in lives ten minutes) takes about 200,000 further
 * sign-ins taken within those ten minutes: some 1,000 addresses at the full
 * rate. At its limit the list holds about 33 MB (some 160 bytes per entry,
 * measured with Bun). */
export const SIGNIN_REPLAY_LIST_MAX = 200_000;
/** The longest return_to a sign-in keeps (the routes' own rule). */
export const SIGNIN_RETURN_TO_MAX = 2_048;

const ADDITIONAL_DATA_LABEL = "deckterm-signin-v1:";
const KEY_ID_BYTES = 8;
const IV_BYTES = 12;
const TAG_BYTES = 16;
const HEADER_BYTES = 1 + KEY_ID_BYTES + IV_BYTES;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

/** What a sign-in in progress carries from /auth/login to /auth/callback. */
export type SigninCookieValues = Readonly<{
  state: string;
  nonce: string;
  codeVerifier: string;
  /** A same-site path, or null for "/". */
  returnTo: string | null;
  /** The configuration fingerprint at the start of the sign-in. */
  fingerprint: string;
  createdAt: number;
  expiresAt: number;
}>;

export type SigninCookieOpenResult =
  | Readonly<{ ok: true; values: SigninCookieValues }>
  /** unknown_key: the value names a key this process does not hold (a
   * restart, a key two replacements old, or a changed key id). invalid:
   * anything else that is not a sealed value of this server. */
  | Readonly<{ ok: false; reason: "unknown_key" | "invalid" }>;

export type SigninCookieSealer = Readonly<{
  /** Seals the values of one sign-in. Throws (a TypeError or RangeError
   * without any value in its message) when a value is malformed or the
   * result would be longer than SIGNIN_COOKIE_MAX_LENGTH; the caller then
   * refuses the sign-in. */
  seal(
    values: Omit<SigninCookieValues, "fingerprint">,
    fingerprint: string,
  ): Promise<string>;
  /** Opens a sealed value; never throws. */
  open(text: unknown): Promise<SigninCookieOpenResult>;
}>;

type SigninKey = Readonly<{ id: Uint8Array; idHex: string; key: CryptoKey; createdAt: number }>;

function hex(bytes: Uint8Array): string {
  return Buffer.from(bytes).toString("hex");
}

function additionalData(idHex: string): Uint8Array<ArrayBuffer> {
  return new TextEncoder().encode(ADDITIONAL_DATA_LABEL + idHex);
}

function isTime(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

/** The values as seal() accepts them and open() returns them, or null. */
function checkedValues(raw: unknown): SigninCookieValues | null {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return null;
  const v = raw as Record<string, unknown>;
  if (
    typeof v.state !== "string" ||
    !RANDOM_VALUE.test(v.state) ||
    typeof v.nonce !== "string" ||
    !RANDOM_VALUE.test(v.nonce) ||
    typeof v.codeVerifier !== "string" ||
    !CODE_VERIFIER.test(v.codeVerifier) ||
    typeof v.fingerprint !== "string" ||
    !FINGERPRINT.test(v.fingerprint) ||
    !isTime(v.createdAt) ||
    !isTime(v.expiresAt) ||
    v.expiresAt <= v.createdAt
  ) {
    return null;
  }
  const returnTo = v.returnTo;
  if (
    returnTo !== null &&
    (typeof returnTo !== "string" ||
      returnTo.length === 0 ||
      returnTo.length > SIGNIN_RETURN_TO_MAX ||
      !PRINTABLE_ASCII.test(returnTo))
  ) {
    return null;
  }
  return Object.freeze({
    state: v.state,
    nonce: v.nonce,
    codeVerifier: v.codeVerifier,
    returnTo,
    fingerprint: v.fingerprint,
    createdAt: v.createdAt,
    expiresAt: v.expiresAt,
  });
}

async function newKey(createdAt: number): Promise<SigninKey> {
  const id = new Uint8Array(KEY_ID_BYTES);
  crypto.getRandomValues(id);
  const key = await crypto.subtle.generateKey(
    { name: "AES-GCM", length: 256 },
    false, // not extractable: the key's bytes can never be read back
    ["encrypt", "decrypt"],
  );
  return Object.freeze({ id, idHex: hex(id), key, createdAt });
}

/**
 * One sealer per set of sign-in routes, so one per process in production;
 * a second app in a test is a restart.
 */
export function createSigninCookieSealer(opts: {
  /** The routes' clock, in milliseconds; decides when the key is replaced. */
  now: () => number;
  rotateMs?: number;
}): SigninCookieSealer {
  const rotateMs = opts.rotateMs ?? SIGNIN_KEY_ROTATION_MS;
  let current: SigninKey | null = null;
  let previous: SigninKey | null = null;
  let making: Promise<SigninKey> | null = null;

  /** The key that seals now: made at the first seal, replaced when older
   * than rotateMs. Two seals at the same moment share one new key. */
  async function sealingKey(): Promise<SigninKey> {
    const now = opts.now();
    if (current && now - current.createdAt < rotateMs) return current;
    if (!making) {
      making = newKey(now)
        .then((made) => {
          previous = current;
          current = made;
          return made;
        })
        .finally(() => {
          making = null;
        });
    }
    return making;
  }

  function keyById(idHex: string): SigninKey | null {
    if (current && current.idHex === idHex) return current;
    if (previous && previous.idHex === idHex) return previous;
    return null;
  }

  async function seal(
    values: Omit<SigninCookieValues, "fingerprint">,
    fingerprint: string,
  ): Promise<string> {
    const checked = checkedValues({ ...values, fingerprint });
    if (!checked) throw new TypeError("the sign-in values are not valid");
    const signinKey = await sealingKey();
    const iv = new Uint8Array(IV_BYTES);
    crypto.getRandomValues(iv);
    const plaintext = new TextEncoder().encode(
      JSON.stringify({
        state: checked.state,
        nonce: checked.nonce,
        codeVerifier: checked.codeVerifier,
        returnTo: checked.returnTo,
        fingerprint: checked.fingerprint,
        createdAt: checked.createdAt,
        expiresAt: checked.expiresAt,
      }),
    );
    try {
      const sealed = new Uint8Array(
        await crypto.subtle.encrypt(
          { name: "AES-GCM", iv, additionalData: additionalData(signinKey.idHex), tagLength: TAG_BYTES * 8 },
          signinKey.key,
          plaintext,
        ),
      );
      const out = new Uint8Array(HEADER_BYTES + sealed.length);
      out[0] = SIGNIN_COOKIE_VERSION;
      out.set(signinKey.id, 1);
      out.set(iv, 1 + KEY_ID_BYTES);
      out.set(sealed, HEADER_BYTES);
      const text = Buffer.from(out).toString("base64url");
      // What seal() makes, open() must accept: a value over the limit is
      // refused here rather than handed to a browser that could never use it.
      if (text.length > SIGNIN_COOKIE_MAX_LENGTH) {
        throw new RangeError("the sealed sign-in is too long");
      }
      return text;
    } finally {
      plaintext.fill(0);
    }
  }

  async function open(text: unknown): Promise<SigninCookieOpenResult> {
    const invalid = Object.freeze({ ok: false as const, reason: "invalid" as const });
    try {
      if (
        typeof text !== "string" ||
        text.length === 0 ||
        text.length > SIGNIN_COOKIE_MAX_LENGTH ||
        !BASE64URL.test(text)
      ) {
        return invalid;
      }
      const bytes = new Uint8Array(Buffer.from(text, "base64url"));
      // Only the one spelling seal() writes: a different text that happens to
      // decode to the same bytes is refused too.
      if (Buffer.from(bytes).toString("base64url") !== text) return invalid;
      if (bytes.length < HEADER_BYTES + TAG_BYTES) return invalid;
      if (bytes[0] !== SIGNIN_COOKIE_VERSION) return invalid;
      const idHex = hex(bytes.subarray(1, 1 + KEY_ID_BYTES));
      const signinKey = keyById(idHex);
      if (!signinKey) return Object.freeze({ ok: false as const, reason: "unknown_key" as const });
      let plaintext: Uint8Array;
      try {
        plaintext = new Uint8Array(
          await crypto.subtle.decrypt(
            {
              name: "AES-GCM",
              iv: bytes.subarray(1 + KEY_ID_BYTES, HEADER_BYTES),
              additionalData: additionalData(idHex),
              tagLength: TAG_BYTES * 8,
            },
            signinKey.key,
            bytes.subarray(HEADER_BYTES),
          ),
        );
      } catch {
        return invalid;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(new TextDecoder("utf-8", { fatal: true }).decode(plaintext));
      } catch {
        return invalid;
      } finally {
        plaintext.fill(0);
      }
      const values = checkedValues(parsed);
      return values ? Object.freeze({ ok: true as const, values }) : invalid;
    } catch {
      return invalid;
    }
  }

  return Object.freeze({ seal, open });
}

/** The Set-Cookie value that hands a sealed sign-in to its browser for as
 * long as the sign-in lives (ten minutes), or with null clears it. No Domain,
 * ever. */
export function signinCookieHeader(sealed: string | null): string {
  if (sealed === null) return `${SIGNIN_COOKIE}=; Max-Age=0; ${SIGNIN_COOKIE_ATTRIBUTES}`;
  if (sealed.length === 0 || sealed.length > SIGNIN_COOKIE_MAX_LENGTH || !BASE64URL.test(sealed)) {
    throw new TypeError("not a sealed sign-in");
  }
  const maxAge = Math.floor(LOGIN_TRANSACTION_LIFETIME_MS / 1000);
  return `${SIGNIN_COOKIE}=${sealed}; Max-Age=${maxAge}; ${SIGNIN_COOKIE_ATTRIBUTES}`;
}

/** Whether the state of the identity provider's answer is the cookie's own,
 * compared without an early exit (same-secret.ts). */
export function sameSigninState(answerState: unknown, cookieState: string): boolean {
  return sameSecret(answerState, cookieState);
}

export type SigninReplayList = Readonly<{
  /**
   * Takes one sign-in's state: false when the list already holds it (the
   * cookie was used), otherwise it is added and the answer is true. Check
   * and add are one synchronous step, so of two callbacks of one process
   * that bring the same cookie at the same moment only one passes.
   */
  take(state: string, expiresAt: number, now: number): boolean;
  readonly size: number;
}>;

/**
 * The states the callback has taken: SHA-256 of each state (the raw value is
 * not kept) with the moment its cookie expires, in the order they came. On
 * each add, expired entries at the front go first, then the oldest while the
 * list is full. A state it was not given is never refused.
 *
 * The list is a first refusal inside this process: while it holds a state it
 * refuses a second use of that sign-in cookie without a call to the identity
 * provider, and two callbacks with one cookie at the same moment end in at
 * most one code exchange. It is bounded, so it can forget a state whose
 * cookie is still valid. Without the list the identity provider's rule still
 * holds: an authorization code is accepted once and only with the PKCE
 * verifier sealed in the cookie. A cookie the list has forgotten completes a
 * sign-in again only with a new code from the provider.
 */
export function createSigninReplayList(opts: { max?: number } = {}): SigninReplayList {
  const max = opts.max ?? SIGNIN_REPLAY_LIST_MAX;
  if (!Number.isSafeInteger(max) || max < 1) throw new TypeError("max must be a positive whole number");
  const taken = new Map<string, number>();
  return Object.freeze({
    take(state: string, expiresAt: number, now: number): boolean {
      // The key is the digest of the state, so the lookup compares digests,
      // never the state itself.
      const key = createHash("sha256").update(String(state), "utf8").digest("hex");
      if (taken.has(key)) return false;
      for (const [oldKey, oldExpiry] of taken) {
        if (oldExpiry > now) break;
        taken.delete(oldKey);
      }
      while (taken.size >= max) {
        const oldest = taken.keys().next();
        if (oldest.done) break;
        taken.delete(oldest.value);
      }
      taken.set(key, expiresAt);
      return true;
    },
    get size() {
      return taken.size;
    },
  });
}
