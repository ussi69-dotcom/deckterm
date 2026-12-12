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
// A 401 answer with reason "signin_required" (the sign-in session has ended)
// is announced once per answer as the window event "deckterm:signin-required";
// app.js turns it into one "Sign in again" notice. Nothing here reads, copies
// or stores the session cookie or anyone's identity.
(function () {
  const ACTIVITY_HEADER = "X-DeckTerm-Active";
  const ACTIVITY_WINDOW_MS = 60_000;
  const CLOCK_AGREEMENT_MS = 5_000;
  const SIGNIN_REQUIRED_EVENT = "deckterm:signin-required";
  const TRUSTED_INPUT_EVENTS = ["keydown", "pointerdown", "touchstart"];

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

    const announceSignInRequired = (response) => {
      if (!response || response.status !== 401) return;
      let copy;
      try {
        copy = response.clone();
      } catch {
        return;
      }
      copy
        .json()
        .then((body) => {
          if (body && body.reason === "signin_required") {
            win.dispatchEvent(new win.Event(SIGNIN_REQUIRED_EVENT));
          }
        })
        .catch(() => {});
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
      const active = recentlyActive();
      let pending;
      if (!marker && !active) {
        pending = nativeFetch(input, init);
      } else {
        const headers = new Headers(
          init?.headers || (input instanceof Request ? input.headers : undefined),
        );
        if (marker) headers.set("X-DeckTerm-Request", "1");
        if (active) headers.set(ACTIVITY_HEADER, "1");
        pending = nativeFetch(input, { ...init, headers });
      }
      return pending.then((response) => {
        announceSignInRequired(response);
        return response;
      });
    };
  }

  if (typeof window !== "undefined" && typeof location !== "undefined") {
    installApiClient(window, location);
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      ACTIVITY_HEADER,
      ACTIVITY_WINDOW_MS,
      SIGNIN_REQUIRED_EVENT,
      installApiClient,
    };
  }
})();
