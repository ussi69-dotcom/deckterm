// Setup panel: "Finish setup" (first-owner bootstrap) planning.
//
// A fresh install renders, authenticates and shows a green READY panel, yet
// cannot open a terminal until POST /api/bootstrap has run — and nothing in
// the UI used to call it (the only way through was the browser console).
// This module decides, from the foundation status, whether to offer the
// action and what it needs; app.js renders it and posts the request.
(function () {
  const TOKEN_TTL_LABEL = "1 hour";
  const RENEW_COMMAND = "bun scripts/setup-token.ts";

  const pad2 = (n) => String(n).padStart(2, "0");

  /**
   * The token's expiry as plain local text ("2026-12-12 16:30"), or null
   * when the server sent no valid time. The server's string is parsed, never
   * echoed, so only digits and separators reach the page.
   */
  function formatTokenExpiry(value) {
    if (typeof value !== "string" || !value) return null;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  /**
   * @param {object|null|undefined} bootstrap  `foundation.bootstrap` from
   *   GET /api/foundation/status: { bootstrapped, mode, expectedEmail,
   *   tokenPath, tokenExpiresAt }
   * @param {{ now?: number }} [options]  the current time (tests)
   * @returns {null | { label: string, needsToken: boolean, hint: string }}
   */
  function planBootstrapAction(bootstrap, options = {}) {
    if (!bootstrap || typeof bootstrap !== "object") return null;
    if (bootstrap.bootstrapped !== false) return null;
    if (bootstrap.mode === "env_admin") {
      const who = bootstrap.expectedEmail || "the configured admin identity";
      return {
        label: "Finish setup",
        needsToken: false,
        hint: `Signs in ${who} as the first owner.`,
      };
    }
    const tokenPath = bootstrap.tokenPath || "$DECKTERM_STATE_DIR/bootstrap-token";
    const now = Number.isFinite(options.now) ? options.now : Date.now();
    const expiresMs = Date.parse(bootstrap.tokenExpiresAt);
    const expiry = formatTokenExpiry(bootstrap.tokenExpiresAt);
    // Renewal: the command writes a new token at once; a restart also
    // replaces an expired or missing one while nobody owns the server.
    const renew = `To get a new token, run ${RENEW_COMMAND} in DeckTerm's folder on the server, as the account DeckTerm runs under, or restart DeckTerm.`;
    if (expiry && expiresMs <= now) {
      return {
        label: "Finish setup",
        needsToken: true,
        hint: `The one-time token in ${tokenPath} expired at ${expiry}. ${renew} Then paste the new token here to become the first owner.`,
      };
    }
    const validity = expiry
      ? `It is valid until ${expiry} (${TOKEN_TTL_LABEL} after DeckTerm writes it).`
      : `It is valid for ${TOKEN_TTL_LABEL} after DeckTerm writes it.`;
    return {
      label: "Finish setup",
      needsToken: true,
      hint: `Paste the one-time token from ${tokenPath} on the server. ${validity} ${renew} You become the first owner.`,
    };
  }

  /** Request body for POST /api/bootstrap. */
  function buildBootstrapRequest(token) {
    const trimmed = typeof token === "string" ? token.trim() : "";
    return trimmed ? { token: trimmed } : {};
  }

  const SetupBootstrap = {
    planBootstrapAction,
    buildBootstrapRequest,
    formatTokenExpiry,
  };

  if (typeof window !== "undefined") {
    window.SetupBootstrap = SetupBootstrap;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = SetupBootstrap;
  }
  if (typeof exports !== "undefined") {
    exports.planBootstrapAction = planBootstrapAction;
    exports.buildBootstrapRequest = buildBootstrapRequest;
    exports.formatTokenExpiry = formatTokenExpiry;
  }
})();
