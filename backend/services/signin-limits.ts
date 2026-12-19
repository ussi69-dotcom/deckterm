// Company sign-in (OpenID Connect with Microsoft Entra ID), slice O5b: the
// limits on the two sign-in routes (docs/plans/2026-12-12-company-sign-in-oidc-design.md
// section 5.1, "Limits on the sign-in routes"; invariant I8).
//
// - Which address a request counts against: the connection's peer; behind
//   the local reverse proxy (DECKTERM_PUBLISH_MODE=nginx with a loopback
//   peer) the RIGHTMOST X-Forwarded-For entry, the one that proxy appended.
//   A forged header can only move a request into another bucket, never make
//   an identity. Whichever entry counts, it is read in one canonical form, so
//   one address written two ways is one address.
// - What the limiter counts against (signinAddressKey): an IPv4 address as
//   it is, an IPv6 address by its /64 prefix, so that a client cannot take a
//   new key for every request from the addresses of its own /64.
// - Behind a gate in front of that proxy (a second proxy such as the
//   connectors of an application proxy), the rightmost entry is the gate
//   host's own address, so everyone would share one allowance. When that
//   entry is one of the gate's addresses (DECKTERM_SIGNIN_GATE_ADDRESSES,
//   compared by value), the entry just before it counts: the one the gate
//   appended. Never further left, and never twice: everything before that
//   entry was written by the client. A listed address is trusted to append
//   honestly, which is why the setting takes exact addresses only (no
//   ranges, no names to look up) and the guide says to list only hosts the
//   administrator runs.
// - At most 20 /auth/login requests per key per minute (the 21st is
//   answered with 429) and 20 /auth/callback requests that have passed the
//   checks of their own sign-in (cookie, state, expiry, configuration); the
//   replay list and the identity provider come next (the 21st is sent to the
//   sign-in page with rate_limited; a callback refused before that step is
//   not counted). Each
//   route keeps its own table of at most 10,000 keys, in the order in which
//   their windows started, so a sweep for room stops at the first window
//   that still runs; while a table is full of running windows, new keys
//   share that route's one bucket.
// - A returning person's extra allowance: when a key's own allowance on a
//   route is spent, a request whose browser brings the session cookie of a
//   person DeckTerm has seen (the route names the person) may use that
//   person's extra 20 a minute on that route, shared by all the person's
//   browsers. It is an extra, never a replacement (see allowAttempt). Each
//   route keeps its persons in a table of their own of at most 10,000, in
//   the same order; while that table is full of running windows, a new
//   person gets no extra.
// - Deny audit rows: at most 5 per key and 60 overall per minute; what is
//   held back is counted and reported once, in one auth.signin.suppressed row
//   for that minute.
//
// Everything is in memory (one process owns the state folder), like the
// terminal rate limiter, and every decision reads an injected clock. A
// "minute" starts with the first request it counts, so a burst is never cut
// in two by the wall clock.

import { isIP } from "node:net";

export const SIGNIN_WINDOW_MS = 60 * 1000;
export const SIGNIN_ATTEMPTS_PER_ADDRESS = 20;
/** A returning person's extra allowance per route and minute: used only by a
 * request whose key has spent its own SIGNIN_ATTEMPTS_PER_ADDRESS, and only
 * when its browser brings the session cookie of a person DeckTerm has seen. */
export const SIGNIN_PERSON_EXTRA_ATTEMPTS = 20;
export const SIGNIN_DENY_ROWS_PER_ADDRESS = 5;
export const SIGNIN_DENY_ROWS_OVERALL = 60;
/** Keys each sign-in route tracks at once; past this, new keys share that
 * route's one bucket, so a spray of addresses cannot grow memory without
 * bound. */
export const SIGNIN_TRACKED_KEYS_PER_ROUTE = 10_000;
/** Keys the deny-row table tracks at once, with the same rule. */
const SIGNIN_DENY_ROW_KEYS_MAX = 10_000;
/** The bucket an address goes to when it cannot be told, or when the table
 * is full. */
export const SIGNIN_UNKNOWN_ADDRESS = "unknown";

export type SigninRoute = "login" | "callback";

/** The most gate addresses DECKTERM_SIGNIN_GATE_ADDRESSES may list: a gate
 * has a few hosts, and the list is compared on every sign-in request. */
export const SIGNIN_GATE_ADDRESSES_MAX = 16;
const GATE_SETTING = "DECKTERM_SIGNIN_GATE_ADDRESSES";

/** An IPv4 or IPv6 address as text; anything else is not used as a key. */
const ADDRESS = /^[0-9A-Fa-f:.]{2,45}$/;

/**
 * One text form per address, or null when the text is not exactly one IPv4
 * or IPv6 address. IPv4 is kept as written (net.isIP refuses leading zeros,
 * so an IPv4 address has one spelling); IPv6 is compared by value, so it
 * takes the URL parser's compressed lower-case form, and an IPv4-mapped IPv6
 * address (::ffff:a.b.c.d) becomes its IPv4 address, the form a dual-stack
 * proxy may write for the same client. A zone (fe80::1%eth0) names an
 * interface on one host and is not an address another host could send from.
 */
export function canonicalAddress(text: string): string | null {
  const family = isIP(text);
  if (family === 4) return text;
  if (family !== 6 || text.includes("%")) return null;
  let host: string;
  try {
    host = new URL(`http://[${text}]/`).hostname.slice(1, -1);
  } catch {
    return null;
  }
  const mapped = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (!mapped) return host;
  const high = parseInt(mapped[1], 16);
  const low = parseInt(mapped[2], 16);
  return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
}

const IPV4_WITH_PORT = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/;
const BRACKETED = /^\[([^\]]*)\](?::\d{1,5})?$/;

/** The address of one X-Forwarded-For entry that may carry a port
 * ("198.51.100.7:51234", "[2001:db8::7]:443", "[2001:db8::7]"), canonical;
 * null when it is not an address. Brackets belong to IPv6 only. The digits
 * after the colon are dropped, not checked as a port number: only the
 * address is a key. */
function entryAddress(entry: string): string | null {
  const bracketed = BRACKETED.exec(entry);
  if (bracketed) {
    return isIP(bracketed[1]) === 6 ? canonicalAddress(bracketed[1]) : null;
  }
  const withPort = IPV4_WITH_PORT.exec(entry);
  return canonicalAddress(withPort ? withPort[1] : entry);
}

/**
 * The key one sign-in request counts against, from the address
 * signinClientAddress gave: an IPv4 address as it is; an IPv6 address as its
 * /64 prefix, the first four groups followed by "::/64" (a text that is never
 * one address, so it cannot meet an address key); an IPv4-mapped IPv6
 * address as its IPv4 address, never as the /64 every such address shares;
 * an address in the well-known translation prefix 64:ff9b::/96 (RFC 6052,
 * section 2.1) as the IPv4 address in its last 32 bits, because a translator
 * in front of the server writes every IPv4 client into that one /64;
 * anything else (SIGNIN_UNKNOWN_ADDRESS, or a text that is not one address)
 * as it is.
 */
export function signinAddressKey(address: string): string {
  const canonical = canonicalAddress(address);
  if (canonical === null) return address;
  if (isIP(canonical) !== 6) return canonical;
  // The canonical form is lower-case hexadecimal groups with at most one "::".
  const [head, tail] = canonical.split("::");
  const headGroups = head === "" ? [] : head.split(":");
  const tailGroups = tail === undefined || tail === "" ? [] : tail.split(":");
  const zeros = 8 - headGroups.length - tailGroups.length;
  const groups = [...headGroups, ...Array.from({ length: zeros }, () => "0"), ...tailGroups];
  if (groups[0] === "64" && groups[1] === "ff9b" && groups.slice(2, 6).every((group) => group === "0")) {
    const high = parseInt(groups[6], 16);
    const low = parseInt(groups[7], 16);
    return `${high >> 8}.${high & 255}.${low >> 8}.${low & 255}`;
  }
  return `${groups.slice(0, 4).join(":")}::/64`;
}

/** An entry as a refusal may quote it: short and made of the characters of
 * an address, a range or a host name. Anything else (a value pasted into the
 * wrong setting) is not repeated into the journal. */
function shownEntry(entry: string): string {
  return /^[A-Za-z0-9.:[\]\/%-]{1,64}$/.test(entry)
    ? `"${entry}"`
    : "(the entry is not shown)";
}

/**
 * Reads DECKTERM_SIGNIN_GATE_ADDRESSES: the exact IP addresses of the hosts
 * of a gate in front of the local proxy, separated by commas. Unset, empty or
 * blank: no list (sign-in counts as before). Each address is kept once, in
 * canonical form. Refused, each with one plain sentence: a range, a host name
 * (DeckTerm compares addresses and never looks a name up), an address with a
 * port or brackets, a loopback or unspecified address (neither is ever a
 * gate host), an empty entry and more than SIGNIN_GATE_ADDRESSES_MAX
 * entries. With any problem the list is empty: the start-up check refuses
 * the start, and no lenient reading exists beside this one.
 */
export function parseSigninGateAddresses(value: string | null | undefined): {
  addresses: string[];
  problems: string[];
} {
  const text = (value ?? "").trim();
  if (text === "") return { addresses: [], problems: [] };
  const entries = text.split(",");
  if (entries.length > SIGNIN_GATE_ADDRESSES_MAX) {
    return {
      addresses: [],
      problems: [
        `${GATE_SETTING} lists ${entries.length} entries, more than ${SIGNIN_GATE_ADDRESSES_MAX}; a gate has a few hosts, so list only their addresses.`,
      ],
    };
  }
  const addresses: string[] = [];
  const problems: string[] = [];
  for (const raw of entries) {
    const entry = raw.trim();
    const shown = shownEntry(entry);
    if (entry === "") {
      problems.push(`${GATE_SETTING} has an empty entry between commas.`);
    } else if (entry.includes("/")) {
      problems.push(
        `${GATE_SETTING} lists ${shown}, a range; it accepts exact addresses of the gate's hosts only.`,
      );
    } else if (BRACKETED.test(entry) || IPV4_WITH_PORT.test(entry)) {
      problems.push(
        `${GATE_SETTING} lists ${shown}, which carries a port or brackets; write the address alone.`,
      );
    } else if (entry.includes("%") && isIP(entry) === 6) {
      problems.push(
        `${GATE_SETTING} lists ${shown}, an address with a zone, which only means something on one host.`,
      );
    } else {
      const address = canonicalAddress(entry);
      if (address === null) {
        problems.push(
          /[g-z]/i.test(entry)
            ? `${GATE_SETTING} lists ${shown}, which looks like a host name; DeckTerm never looks a name up, so write the host's IP address.`
            : `${GATE_SETTING} lists ${shown}, which is not an IP address.`,
        );
      } else if (/^127\./.test(address) || address === "::1") {
        problems.push(
          `${GATE_SETTING} lists ${shown}, a loopback address; the local proxy itself is never the gate.`,
        );
      } else if (address === "0.0.0.0" || address === "::") {
        problems.push(
          `${GATE_SETTING} lists ${shown}, the unspecified address, which no host sends from.`,
        );
      } else if (!addresses.includes(address)) {
        addresses.push(address);
      }
    }
  }
  return problems.length > 0 ? { addresses: [], problems } : { addresses, problems };
}

function isLoopbackPeer(address: string): boolean {
  const a = address.toLowerCase();
  return /^127\./.test(a) || a === "::1" || /^::ffff:127\./.test(a);
}

/**
 * The address one sign-in request counts against. The peer is the
 * connection's own address (Bun's server.requestIP). Only in nginx mode and
 * only with a loopback peer is X-Forwarded-For read, and then only its last
 * entry: the local proxy appends the address it saw, while every entry
 * before it came from the client. The answer is in the canonical form of
 * canonicalAddress whichever entry counts; a text that is not one address
 * (an entry with a port, say) is kept as it is, in lower case.
 *
 * gateAddresses (the canonical list of parseSigninGateAddresses) changes one
 * case: when that last entry is a gate host, the entry just before it, which
 * the gate appended, counts instead, without its port. When there is no such
 * entry or it is not an address, the gate host's own address counts, as
 * without the list. Only the last two entries are ever looked at, so a long
 * header costs no more decisions than a short one, and nothing a client
 * wrote can pick the bucket. With an empty list the entry that counts is the
 * one that counted before the list existed.
 */
export function signinClientAddress(input: {
  peer: string | null | undefined;
  forwardedFor: string | null | undefined;
  publishMode: string | null | undefined;
  gateAddresses?: readonly string[];
}): string {
  const peerText =
    typeof input.peer === "string" && ADDRESS.test(input.peer)
      ? input.peer.toLowerCase()
      : null;
  if (!peerText) return SIGNIN_UNKNOWN_ADDRESS;
  const peer = canonicalAddress(peerText) ?? peerText;
  if (input.publishMode !== "nginx" || !isLoopbackPeer(peerText)) return peer;
  const header = input.forwardedFor ?? "";
  const lastComma = header.lastIndexOf(",");
  const rightmost = header.slice(lastComma + 1).trim();
  if (!ADDRESS.test(rightmost)) return peer;
  const rightmostAddress = canonicalAddress(rightmost);
  const proxySaw = rightmostAddress ?? rightmost.toLowerCase();
  const gates = input.gateAddresses ?? [];
  if (gates.length === 0 || lastComma < 0) return proxySaw;
  if (rightmostAddress === null || !gates.includes(rightmostAddress)) return proxySaw;
  const commaBefore = lastComma > 0 ? header.lastIndexOf(",", lastComma - 1) : -1;
  const gateSaw = entryAddress(header.slice(commaBefore + 1, lastComma).trim());
  return gateSaw ?? proxySaw;
}

type Window = { start: number; count: number };

/** Test-only: what the limiter did, for tests that check its work and its
 * memory. The routes never pass one. */
export type SigninLimitsProbe = {
  /** Entries the sweeps have looked at, summed over all sweeps. */
  visited: number;
  /** Keys each table holds after the last call (the shared buckets are not
   * in a table). */
  sizes: {
    login: number;
    callback: number;
    denyRows: number;
    /** The tables of persons' extra allowances (not set before the first
     * call). */
    personLogin?: number;
    personCallback?: number;
  };
};

export type SigninLimits = {
  /** Counts one request on a route; false once this key (signinAddressKey)
   * has made SIGNIN_ATTEMPTS_PER_ADDRESS of them in its current minute,
   * unless person names a person whose extra allowance on this route has
   * room. person is called only when the key's own allowance is spent; it
   * answers the person key or null, and must not throw. */
  allowAttempt(route: SigninRoute, key: string, person?: () => string | null): boolean;
  /** Whether a deny audit row may be written for this key now. A false
   * answer is counted for the auth.signin.suppressed row. */
  allowDenyRow(key: string): boolean;
  /** How many deny rows were held back in a minute that has ended, once;
   * null when there is nothing to report. */
  takeSuppressedCount(): number | null;
};

/** One table of windows: at most max keys, in the order in which their
 * windows started (every window is as long, so also the order in which they
 * end), and the one bucket new keys share while the table is full. */
type Table = { keys: Map<string, Window>; max: number; shared: Window | null };

export function createSigninLimits(options: {
  now: () => number;
  probe?: SigninLimitsProbe;
}): SigninLimits {
  const probe = options.probe;
  const newTable = (max: number): Table => ({ keys: new Map(), max, shared: null });
  // One table per route (review R3 F7: each route has its own shared
  // bucket), so a full table on one route leaves the other alone.
  const attempts: Record<SigninRoute, Table> = {
    login: newTable(SIGNIN_TRACKED_KEYS_PER_ROUTE),
    callback: newTable(SIGNIN_TRACKED_KEYS_PER_ROUTE),
  };
  // A returning person's extra allowance (allowAttempt): one table of
  // persons per route, each with the same cap and order as the key tables,
  // and no shared bucket: while a table is full of live windows, a new
  // person gets no extra, so nothing that persons share can be used up.
  const persons: Record<SigninRoute, Table> = {
    login: newTable(SIGNIN_TRACKED_KEYS_PER_ROUTE),
    callback: newTable(SIGNIN_TRACKED_KEYS_PER_ROUTE),
  };
  const denyRows = newTable(SIGNIN_DENY_ROW_KEYS_MAX);
  let overall: Window = { start: Number.NEGATIVE_INFINITY, count: 0 };
  let suppressedNow = 0;
  let suppressedEnded = 0;

  const ended = (window: Window, now: number) =>
    now - window.start >= SIGNIN_WINDOW_MS;

  /** Drops ended windows from the front of the table and stops at the first
   * live one: everything behind it started later and runs too. A sweep looks
   * at the windows that have ended and at one more, the first live one, so
   * its work follows what has ended, not the size of the table. */
  function sweep(table: Table, now: number): void {
    for (const [key, window] of table.keys) {
      if (probe) probe.visited += 1;
      if (!ended(window, now)) return;
      table.keys.delete(key);
    }
  }

  /** The window of one key in a table, or null when the key has none and
   * the table is still full of live windows after a sweep. A window that has
   * ended is started again at the end of the table (delete, then set: a Map
   * keeps the place of a key that is set again), so the table stays in the
   * order of the windows. */
  function ownWindow(table: Table, key: string, now: number): Window | null {
    const current = table.keys.get(key);
    if (current && !ended(current, now)) return current;
    if (current) {
      table.keys.delete(key);
    } else if (table.keys.size >= table.max) {
      sweep(table, now);
      if (table.keys.size >= table.max) return null;
    }
    const window = { start: now, count: 0 };
    table.keys.set(key, window);
    return window;
  }

  /** The window of one key; with the table full of live windows, a new key
   * shares the table's one bucket. */
  function windowFor(table: Table, key: string, now: number): Window {
    const own = ownWindow(table, key, now);
    if (own) return own;
    if (!table.shared || ended(table.shared, now)) {
      table.shared = { start: now, count: 0 };
    }
    return table.shared;
  }

  function report(): void {
    if (!probe) return;
    probe.sizes = {
      login: attempts.login.keys.size,
      callback: attempts.callback.keys.size,
      denyRows: denyRows.keys.size,
      personLogin: persons.login.keys.size,
      personCallback: persons.callback.keys.size,
    };
  }

  function rollOverall(now: number): void {
    if (!ended(overall, now)) return;
    suppressedEnded += suppressedNow;
    suppressedNow = 0;
    overall = { start: now, count: 0 };
  }

  return {
    allowAttempt(route, key, person) {
      const now = options.now();
      const window = windowFor(attempts[route], key, now);
      if (window.count < SIGNIN_ATTEMPTS_PER_ADDRESS) {
        window.count += 1;
        report();
        return true;
      }
      // The key's own allowance is spent. A person DeckTerm has seen may use
      // their EXTRA allowance; it never replaces the key's. If a request that
      // names a person counted only against that person, whoever holds one
      // of the person's session handles (an ended one too) could use up the
      // person's allowance from any address, and the person's own browsers,
      // which bring their cookie too, would then be refused at every address.
      // As an extra, a handle can spend only the extra: at a key whose own
      // allowance has room the person is never affected by what happens
      // elsewhere. The person is looked up only here, so a request at a key
      // with room costs no lookup; the key's own count does not change.
      const personKey = person ? person() : null;
      const extra = personKey === null ? null : ownWindow(persons[route], personKey, now);
      report();
      if (!extra || extra.count >= SIGNIN_PERSON_EXTRA_ATTEMPTS) return false;
      extra.count += 1;
      return true;
    },
    allowDenyRow(key) {
      const now = options.now();
      rollOverall(now);
      const own = windowFor(denyRows, key, now);
      report();
      if (
        own.count >= SIGNIN_DENY_ROWS_PER_ADDRESS ||
        overall.count >= SIGNIN_DENY_ROWS_OVERALL
      ) {
        suppressedNow += 1;
        return false;
      }
      own.count += 1;
      overall.count += 1;
      return true;
    },
    takeSuppressedCount() {
      rollOverall(options.now());
      if (suppressedEnded === 0) return null;
      const count = suppressedEnded;
      suppressedEnded = 0;
      return count;
    },
  };
}
