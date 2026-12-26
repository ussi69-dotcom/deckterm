// A custom header makes unsafe same-origin requests distinguishable from
// cross-site form submissions. Authentication remains enforced by the server.
//
// Company sign-in (docs/plans/2026-12-12-company-sign-in-oidc-design.md,
// section 5.3): only real input keeps a sign-in session alive. This file
// records the time of the last trusted input event (a key, a pointer or a
// touch with event.isTrusted) and adds X-DeckTerm-Active: 1 to a same-origin
// /api/ request only within 60 seconds of it. A timer, a poll or an event a
// script made never moves that time. The header grants nothing; the server
// uses it only to decide whether to extend the idle time.
//
// The minute is measured on two clocks: the wall clock (it keeps counting
// while the computer sleeps, but can be set) and the monotonic clock (it
// cannot be set, but may stand still during sleep). Input counts as recent
// only when both say "within the minute" and they agree with each other to
// within five seconds. So a clock that was set, a computer that slept, or
// both together, never turn a poll into activity; the next real input counts
// again at once. What no browser clock can show is time that neither clock
// saw pass (a sleep and a correction that cancel out to within those five
// seconds).
//
// A 401 answer is announced once per answer as one of three window events;
// app.js turns the ones that mean "the sign-in ended on this open page" into
// one notice (docs/plans/2026-12-22-edge-signin-ended-design.md):
//   - "deckterm:access-signin-ended": Cloudflare Access wrote the answer in
//     front of DeckTerm (answeredByAccess below). Decided from the headers
//     alone, so the event is out before the caller sees the answer.
//   - "deckterm:signin-required": the body's reason is "signin_required"
//     (company sign-in: the sign-in session has ended).
//   - "deckterm:unauthorized": any other 401.
//
// A 403 answer whose reason is "user_disabled" is announced once per answer as
// "deckterm:account-disabled": the server refuses because the person's account
// is turned off. app.js then reads the status, and only that answer decides
// (noteAccountRefused). No other 403 is announced.
//
// Nothing here reads, copies or stores a session cookie or anyone's identity.
//
// Every same-origin /api/ request also carries X-Requested-With:
// XMLHttpRequest. DeckTerm never reads it and it grants nothing. It is for
// Cloudflare Access: without it, Access answers a page's request whose
// sign-in has ended with a redirect to its sign-in page on another host,
// which a fetch cannot follow, so the page would see only a network error.
// With it, Access answers 401, which the page can tell apart and say.
(function () {
  const ACTIVITY_HEADER = "X-DeckTerm-Active";
  const ACTIVITY_WINDOW_MS = 60_000;
  const CLOCK_AGREEMENT_MS = 5_000;
  const SIGNIN_REQUIRED_EVENT = "deckterm:signin-required";
  const ACCESS_SIGNIN_ENDED_EVENT = "deckterm:access-signin-ended";
  const UNAUTHORIZED_EVENT = "deckterm:unauthorized";
  const ACCOUNT_DISABLED_EVENT = "deckterm:account-disabled";
  const REQUESTED_WITH_HEADER = "X-Requested-With";
  const REQUESTED_WITH_VALUE = "XMLHttpRequest";
  const TRUSTED_INPUT_EVENTS = ["keydown", "pointerdown", "touchstart"];

  // Whether Cloudflare Access wrote this 401 itself, in front of DeckTerm: it
  // names itself in WWW-Authenticate (DeckTerm never sets that header) and
  // its body is a small HTML page. An answer with a JSON body is read as the
  // server's own, whatever headers it carries, so the server's reason wins.
  function answeredByAccess(response) {
    try {
      if (!response || response.status !== 401) return false;
      const challenge = response.headers.get("WWW-Authenticate") || "";
      if (!/^\s*Cloudflare-Access(\s|$)/i.test(challenge)) return false;
      return !/json/i.test(response.headers.get("Content-Type") || "");
    } catch {
      return false;
    }
  }

  // `clocks` is for tests: one function (both clocks), or { wall, mono }.
  function installApiClient(win, loc, clocks) {
    const nativeFetch = win.fetch.bind(win);
    const wall =
      typeof clocks === "function" ? clocks : clocks?.wall || (() => Date.now());
    const mono =
      typeof clocks === "function"
        ? clocks
        : clocks?.mono ||
          (() => (win.performance ? win.performance.now() : Date.now()));
    let lastTrustedInput = null;

    const noteInput = (event) => {
      // Only the browser sets isTrusted; dispatchEvent from a script cannot.
      if (event && event.isTrusted === true) {
        lastTrustedInput = { wall: wall(), mono: mono() };
      }
    };
    for (const type of TRUSTED_INPUT_EVENTS) {
      win.addEventListener(type, noteInput, { capture: true, passive: true });
    }

    const withinWindow = (elapsed) =>
      elapsed >= 0 && elapsed <= ACTIVITY_WINDOW_MS;
    const recentlyActive = () => {
      if (lastTrustedInput === null) return false;
      const byWall = wall() - lastTrustedInput.wall;
      const byMono = mono() - lastTrustedInput.mono;
      return (
        withinWindow(byWall) &&
        withinWindow(byMono) &&
        Math.abs(byWall - byMono) <= CLOCK_AGREEMENT_MS
      );
    };

    const announce = (type) => {
      win.dispatchEvent(new win.Event(type));
    };
    const announceUnauthorized = (response) => {
      if (!response || response.status !== 401) return;
      if (answeredByAccess(response)) {
        announce(ACCESS_SIGNIN_ENDED_EVENT);
        return;
      }
      let copy;
      try {
        copy = response.clone();
      } catch {
        announce(UNAUTHORIZED_EVENT);
        return;
      }
      copy.json().then(
        (body) =>
          announce(
            body && body.reason === "signin_required"
              ? SIGNIN_REQUIRED_EVENT
              : UNAUTHORIZED_EVENT,
          ),
        () => announce(UNAUTHORIZED_EVENT),
      );
    };

    const announceAccountDisabled = (response) => {
      if (!response || response.status !== 403) return;
      let copy;
      try {
        copy = response.clone();
      } catch {
        return;
      }
      copy.json().then(
        (body) => {
          if (body && body.reason === "user_disabled") {
            announce(ACCOUNT_DISABLED_EVENT);
          }
        },
        () => {},
      );
    };

    win.fetch = function (input, init) {
      const url = new URL(
        input instanceof Request ? input.url : input,
        loc.href,
      );
      const method = String(
        init?.method || (input instanceof Request ? input.method : "GET"),
      ).toUpperCase();
      if (url.origin !== loc.origin || !url.pathname.startsWith("/api/")) {
        return nativeFetch(input, init);
      }
      const marker = !["GET", "HEAD", "OPTIONS"].includes(method);
      const headers = new Headers(
        init?.headers || (input instanceof Request ? input.headers : undefined),
      );
      headers.set(REQUESTED_WITH_HEADER, REQUESTED_WITH_VALUE);
      if (marker) headers.set("X-DeckTerm-Request", "1");
      if (recentlyActive()) headers.set(ACTIVITY_HEADER, "1");
      return nativeFetch(input, { ...init, headers }).then((response) => {
        announceUnauthorized(response);
        announceAccountDisabled(response);
        return response;
      });
    };
    // The reconnect check of a terminal (app.js) asks the same question about
    // an answer it fetched itself.
    win.ApiClient = { answeredByAccess };
  }

  if (typeof window !== "undefined" && typeof location !== "undefined") {
    installApiClient(window, location);
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      ACCESS_SIGNIN_ENDED_EVENT,
      ACCOUNT_DISABLED_EVENT,
      ACTIVITY_HEADER,
      ACTIVITY_WINDOW_MS,
      REQUESTED_WITH_HEADER,
      REQUESTED_WITH_VALUE,
      SIGNIN_REQUIRED_EVENT,
      UNAUTHORIZED_EVENT,
      answeredByAccess,
      installApiClient,
    };
  }
})();
