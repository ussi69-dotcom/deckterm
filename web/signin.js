// Company sign-in (slice O5b): the script of web/signin.html and of the pages
// the server renders for /auth/* (backend/services/oidc-routes.ts).
//
// - ?reason=<code> becomes one plain sentence from REASONS; a code that is
//   not in the table gets the general sentence. The code itself is never put
//   into the page: every text goes in through textContent.
// - Without a reason, it asks GET /api/foundation/status. A signed-in person
//   on a DeckTerm without an owner gets the setup token form, which posts the
//   token to /api/bootstrap with the request marker the app uses
//   (X-DeckTerm-Request: 1) and goes to / when it worked.
// - A [data-copy-target] button (the "not invited" page) copies the text of
//   the element it names.
//
// No bundler: this file is loaded by its own <script> tag and publishes no
// global. Tests read the pure parts through module.exports.
(function () {
  "use strict";

  const GENERAL = {
    title: "Sign-in did not work",
    sentence:
      "DeckTerm could not sign you in. Sign in again; if it keeps failing, tell the person who runs DeckTerm.",
  };
  const UNREACHABLE = {
    title: "Sign-in did not work",
    sentence:
      "DeckTerm could not reach the company sign-in service. Wait a moment, then sign in again; if it keeps failing, tell the person who runs DeckTerm.",
  };
  const OTHER_ORGANISATION = {
    title: "Sign-in did not work",
    sentence:
      "The account you used belongs to another organisation. Sign in again with your company account.",
  };
  const WRONG_TIME = {
    title: "Sign-in did not work",
    sentence:
      "The sign-in answer did not fit the time on this server; a clock may be wrong. Sign in again; if it keeps failing, tell the person who runs DeckTerm.",
  };
  const CHANGED = {
    title: "Sign-in did not work",
    sentence:
      "Your DeckTerm account changed while you were signing in. Sign in again.",
  };

  /** One sentence per reason code the sign-in routes send. */
  const REASONS = {
    user_disabled: {
      title: "Your DeckTerm account is turned off",
      sentence:
        "You signed in, but your DeckTerm account is turned off. Ask the DeckTerm owner to turn it on again, then sign in again.",
    },
    rate_limited: {
      title: "Too many sign-in attempts",
      sentence:
        "DeckTerm received too many sign-in attempts from your network in the last minute. Wait one minute, then sign in again.",
    },
    config_changed: {
      title: "Sign-in did not work",
      sentence:
        "DeckTerm's sign-in settings changed while you were signing in. Sign in again.",
    },
    state_invalid: {
      title: "Sign-in did not work",
      sentence:
        "This sign-in was already used, or it was started in another browser or tab. Sign in again from this browser.",
    },
    transaction_expired: {
      title: "Sign-in did not work",
      sentence:
        "This sign-in took longer than ten minutes and has expired. Sign in again.",
    },
    server_restarted: {
      title: "Sign-in did not work",
      sentence: "DeckTerm restarted while you were signing in. Sign in again.",
    },
    authorization_denied: {
      title: "Sign-in did not work",
      sentence:
        "The company sign-in did not finish; it may have been cancelled. Sign in again; if it keeps failing, ask your IT administrator whether you may use DeckTerm.",
    },
    bootstrap_complete: {
      title: "Sign-in did not work",
      sentence: "DeckTerm got its owner while you were signing in. Sign in again.",
    },
    identity_changed: CHANGED,
    user_missing: CHANGED,
    tenant_mismatch: OTHER_ORGANISATION,
    issuer_mismatch: OTHER_ORGANISATION,
    issuer_unreachable: UNREACHABLE,
    issuer_timeout: UNREACHABLE,
    discovery_failed: UNREACHABLE,
    response_too_large: UNREACHABLE,
    token_expired: WRONG_TIME,
    token_not_yet_valid: WRONG_TIME,
  };

  /** The title and sentence for a reason code; the general one for any
   * other value. */
  function reasonText(code) {
    return typeof code === "string" &&
      Object.prototype.hasOwnProperty.call(REASONS, code)
      ? REASONS[code]
      : GENERAL;
  }

  /** The sentence shown when posting the setup token did not work; reason
   * is the answer's reason code, when it has one. */
  function bootstrapFailureSentence(status, reason) {
    // The token matched and was used up, but the sign-in ended before the
    // owner was made (slice O9). A running DeckTerm with no owner and no token
    // file makes a new token when it starts; scripts/setup-token.ts refuses
    // while it runs in that state.
    if (status === 403 && reason === "token_used_up") {
      return "The setup token was used up, but your sign-in ended before you became the owner, so DeckTerm still has no owner. Sign in again, and ask the person who runs DeckTerm to restart it: with no owner it makes a new setup token when it starts. Paste the new token here.";
    }
    if (status === 403) {
      return "That setup token is not right. Check that you pasted all of it, then try again.";
    }
    if (status === 410) {
      return "The setup token has expired or is missing. Ask the person who installed DeckTerm to make a new one on the server (bun scripts/setup-token.ts, or restart DeckTerm), then paste it here.";
    }
    if (status === 409) {
      return "DeckTerm already has an owner. Sign in again.";
    }
    if (status === 401) {
      return "Your sign-in has ended. Sign in again, then paste the token.";
    }
    return "Setup did not work. Try again; if it keeps failing, tell the person who runs DeckTerm.";
  }

  /**
   * The address to put in the address bar instead of the current one, or
   * null to leave it: on /auth/callback (the "not invited" page is answered
   * there) the issuer's code and state must not stay in the address bar or
   * the history (review R3, F4).
   */
  function cleanCallbackAddress(loc) {
    if (!loc || loc.pathname !== "/auth/callback") return null;
    return loc.search || loc.hash ? "/auth/callback" : null;
  }

  const COPY_FAILED = "Copy did not work. Select the ID and copy it.";

  /** Copies text with the given clipboard; true when it worked. */
  async function copyText(text, clipboard) {
    if (!clipboard || typeof clipboard.writeText !== "function") return false;
    try {
      await clipboard.writeText(String(text));
      return true;
    } catch {
      return false;
    }
  }

  // ── the page (browser only) ─────────────────────────────────────────────

  function setText(doc, id, text) {
    const element = doc.getElementById(id);
    if (element) element.textContent = text;
    return element;
  }

  function wireCopyButtons(doc, clipboard) {
    for (const button of doc.querySelectorAll("button[data-copy-target]")) {
      const target = doc.getElementById(button.getAttribute("data-copy-target"));
      if (!target) continue;
      button.hidden = false;
      const note = doc.getElementById(
        button.getAttribute("data-copy-note") || "",
      );
      button.addEventListener("click", async () => {
        const copied = await copyText(target.textContent.trim(), clipboard);
        // A failed copy speaks beside the button (the button keeps its
        // name); a page without a note element falls back to the button.
        const failed = copied ? "" : COPY_FAILED;
        if (note) note.textContent = failed;
        button.textContent = copied ? "Copied" : note ? "Copy" : failed;
      });
    }
  }

  function showBootstrapForm(doc, fetchFn, go) {
    const form = doc.getElementById("signin-bootstrap");
    if (!form) return;
    setText(doc, "signin-title", "Finish setting up DeckTerm");
    setText(doc, "signin-message", "You are signed in.");
    const actionRow = doc.getElementById("signin-action-row");
    if (actionRow) actionRow.hidden = true;
    form.hidden = false;
    form.addEventListener("submit", async (event) => {
      event.preventDefault();
      const input = doc.getElementById("signin-token");
      const token = input ? input.value.trim() : "";
      if (!token) return;
      setText(doc, "signin-bootstrap-status", "Checking the token...");
      let status = 0;
      let reason = "";
      try {
        const answer = await fetchFn("/api/bootstrap", {
          method: "POST",
          credentials: "same-origin",
          // The page itself has no-referrer; this request names its own
          // origin so the server's Origin check sees it (review R3, F5).
          referrerPolicy: "same-origin",
          headers: {
            "Content-Type": "application/json",
            "X-DeckTerm-Request": "1",
          },
          body: JSON.stringify({ token }),
        });
        status = answer.status;
        if (status === 403) {
          const body = await answer.json().catch(() => null);
          reason = body && typeof body.reason === "string" ? body.reason : "";
        }
      } catch {
        status = 0;
      }
      if (status === 200) {
        if (input) input.value = "";
        setText(doc, "signin-bootstrap-status", "You are the owner now. Opening DeckTerm...");
        go("/");
        return;
      }
      setText(
        doc,
        "signin-bootstrap-status",
        bootstrapFailureSentence(status, reason),
      );
      if (status === 401 || status === 409 || reason === "token_used_up") {
        if (actionRow) actionRow.hidden = false;
        setText(doc, "signin-action", "Sign in again");
      }
    });
  }

  async function showSignedInState(doc, fetchFn, go) {
    let status = null;
    try {
      const answer = await fetchFn("/api/foundation/status", {
        credentials: "same-origin",
      });
      if (answer.status !== 200) return;
      status = await answer.json();
    } catch {
      return;
    }
    if (status && status.bootstrap && status.bootstrap.bootstrapped === false) {
      showBootstrapForm(doc, fetchFn, go);
      return;
    }
    // Already signed in: the way on is DeckTerm itself.
    setText(doc, "signin-title", "You are signed in");
    setText(doc, "signin-message", "You are already signed in to DeckTerm.");
    const action = setText(doc, "signin-action", "Open DeckTerm");
    if (action) action.setAttribute("href", "/");
  }

  function start(doc, loc, fetchFn, clipboard) {
    wireCopyButtons(doc, clipboard);
    // Only web/signin.html has these; the server-rendered pages say
    // everything themselves.
    if (!doc.getElementById("signin-message")) return;
    const reason = new URLSearchParams(loc.search).get("reason");
    if (reason !== null) {
      const text = reasonText(reason);
      setText(doc, "signin-title", text.title);
      setText(doc, "signin-message", text.sentence);
      setText(doc, "signin-action", "Sign in again");
      return;
    }
    showSignedInState(doc, fetchFn, (path) => loc.assign(path));
  }

  if (typeof document !== "undefined" && typeof location !== "undefined") {
    // First thing: the code and state leave the address bar and the history.
    const clean = cleanCallbackAddress(location);
    if (clean !== null && typeof history !== "undefined") {
      history.replaceState(null, "", clean);
    }
    start(
      document,
      location,
      (url, init) => fetch(url, init),
      typeof navigator !== "undefined" ? navigator.clipboard : null,
    );
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = {
      REASONS,
      GENERAL,
      reasonText,
      bootstrapFailureSentence,
      showBootstrapForm,
      cleanCallbackAddress,
      copyText,
      wireCopyButtons,
      COPY_FAILED,
    };
  }
})();
