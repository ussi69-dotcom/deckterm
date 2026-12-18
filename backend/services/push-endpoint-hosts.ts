// Which hosts a push subscription's endpoint may name.
//
// A push subscription is made by a browser and carries an endpoint: a web
// address at the browser maker's push service. For every notification this
// server sends one request to that address. The address arrives from the
// signed-in person's browser, so without a check a person could store any
// https address and make the server call a host inside its own network. Only
// the push services below are accepted, and the hosts an administrator lists
// in DECKTERM_PUSH_EXTRA_HOSTS. Plan note:
// docs/plans/2026-12-17-security-scan-findings.md.
//
// This module imports nothing, so the settings check (and through it the
// installer and the doctors) can read the setting without loading the push
// library.

type Env = Record<string, string | undefined>;

/**
 * The push services of the browsers: Chrome and the browsers built on it
 * (Google's FCM), Firefox (Mozilla), Safari (Apple) and Edge (the Windows
 * notification service). A leading "*." stands for every name below that one,
 * never for the name itself. Read on 17 December 2026 from Google's FCM
 * network page, Chromium's push_messaging_constants.cc, Mozilla's autopush
 * HTTP page, Microsoft's WNS firewall page and the community list
 * pushpad/known-push-services (Apple's entry is from that list).
 *
 * jmt17.google.com is the second endpoint host in Chromium's source (its
 * staging one); the community list carries it, and it is Google's own, so
 * accepting it costs nothing and a Chrome that hands it out still works.
 * Left out on purpose: android.googleapis.com (the push service Google shut
 * down; nothing sent there arrives) and Mozilla's two test hosts.
 */
export const PUSH_SERVICE_HOSTS: readonly string[] = [
  "fcm.googleapis.com",
  "jmt17.google.com",
  "updates.push.services.mozilla.com",
  "*.push.apple.com",
  "*.notify.windows.com",
];

// One entry of DECKTERM_PUSH_EXTRA_HOSTS: a host name with at least one dot
// whose last part starts with a letter (so no bare word such as localhost and
// no numeric address), with an optional leading "*." for every name below it.
const HOST_ENTRY_RE =
  /^(?:\*\.)?(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z](?:[a-z0-9-]{0,61}[a-z0-9])?$/;
const MAX_HOST_LENGTH = 253;

/**
 * The extra push-service hosts of DECKTERM_PUSH_EXTRA_HOSTS (separated by
 * commas, lower-cased, each once) and how many entries are not host names.
 * Those are ignored; only their number is reported, never their text, because
 * a value pasted into the wrong setting must not reach the journal.
 */
export function readPushExtraHosts(env: Env = process.env): {
  hosts: string[];
  rejected: number;
} {
  const hosts: string[] = [];
  let rejected = 0;
  for (const raw of String(env.DECKTERM_PUSH_EXTRA_HOSTS || "").split(",")) {
    const entry = raw.trim().toLowerCase();
    if (!entry) continue;
    if (entry.length <= MAX_HOST_LENGTH + 2 && HOST_ENTRY_RE.test(entry)) {
      if (!hosts.includes(entry)) hosts.push(entry);
    } else {
      rejected += 1;
    }
  }
  return { hosts, rejected };
}

function hostMatches(host: string, pattern: string): boolean {
  if (pattern.startsWith("*.")) {
    const suffix = pattern.slice(1);
    return host.length > suffix.length && host.endsWith(suffix);
  }
  return host === pattern;
}

export type PushEndpointCheck =
  | { ok: true; host: string; href: string }
  | { ok: false; reason: "invalid_endpoint" }
  | { ok: false; reason: "endpoint_host_not_allowed"; host: string };

/**
 * May this server send to the endpoint? It must be an https address on the
 * default port, with no user name or password, whose host is a listed push
 * service. `href` is the address as this check read it (its canonical form):
 * the sender uses that text, not the stored one, so a library with another
 * address parser cannot read a different host out of the same characters.
 */
export function checkPushEndpoint(
  endpoint: string,
  extraHosts: readonly string[] = [],
): PushEndpointCheck {
  let url: URL;
  try {
    url = new URL(endpoint);
  } catch {
    return { ok: false, reason: "invalid_endpoint" };
  }
  if (url.protocol !== "https:") {
    return { ok: false, reason: "invalid_endpoint" };
  }
  const host = url.hostname;
  const listed =
    PUSH_SERVICE_HOSTS.some((pattern) => hostMatches(host, pattern)) ||
    extraHosts.some((pattern) => hostMatches(host, pattern));
  if (!listed || url.port !== "" || url.username !== "" || url.password !== "") {
    return {
      ok: false,
      reason: "endpoint_host_not_allowed",
      host: host.slice(0, MAX_HOST_LENGTH),
    };
  }
  return { ok: true, host, href: url.href };
}
