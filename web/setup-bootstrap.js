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

  // ── Which publishing profile the Setup panel asks about ──────────────
  //
  // The list "Publishing profile" always holds one of its options, so its
  // value cannot tell "the person picked this" from "nobody touched the
  // list". Reading it sent the list's FIRST profile with every check of a
  // freshly opened panel, and a server set up correctly for another profile
  // read as "needs changes" (production finding, 13 December 2026). So only
  // a profile the person picked since the panel opened is sent. With none,
  // the check names no profile and the server checks against the profile it
  // runs (backend/onboarding-doctor.ts), and that report's profile then
  // shows in the list.

  const profileOrNull = (value) =>
    typeof value === "string" && value.trim() ? value.trim() : null;

  /**
   * @param {{ pickedProfile?: string|null, runningProfile?: string|null }} state
   *   pickedProfile: what the person chose in the list since the panel
   *   opened (null: nothing). runningProfile: the profile of the last report
   *   made without a pick, which is the profile the server runs (null: no
   *   such report yet).
   * @returns {{ doctor: string|null, apply: string|null }}
   *   doctor: the profile to name in the check, or null to name none.
   *   apply: the profile "Apply safe settings" writes, or null when there is
   *   nothing to write yet (no pick and no check). Apply must never be sent
   *   without a profile: the server reads a missing one as "local".
   */
  function planSetupProfileRequest(state = {}) {
    const picked = profileOrNull(state.pickedProfile);
    const running = profileOrNull(state.runningProfile);
    return { doctor: picked, apply: picked || running };
  }

  /**
   * The profile state after a report arrived.
   * @param {{ report: object|null, pickedProfile?: string|null, runningProfile?: string|null }} input
   *   pickedProfile: the pick the request was made with (null: none).
   * @returns {{ report: object|null, reportPicked: boolean, runningProfile: string|null }}
   */
  function setupProfileStateAfterReport(input = {}) {
    const report = input.report || null;
    const picked = profileOrNull(input.pickedProfile);
    const previous = profileOrNull(input.runningProfile);
    return {
      report,
      reportPicked: Boolean(picked),
      runningProfile: picked
        ? previous
        : profileOrNull(report?.wizard?.profile) || previous,
    };
  }

  /**
   * The profile state when the Setup panel is opened again: the earlier pick
   * is forgotten, and a report made for a picked profile is dropped, so the
   * panel starts from the profile the server runs. A report made for the
   * running profile is kept.
   * @param {{ report?: object|null, reportPicked?: boolean }} state
   * @returns {{ pickedProfile: null, report: object|null, reportPicked: false, runningProfile: string|null, listValue: string }}
   *   listValue: what the list shows ("" = its first entry, "the profile this
   *   server runs", until a check names it).
   */
  function setupProfileStateOnOpen(state = {}) {
    const report = state.reportPicked ? null : state.report || null;
    const running = profileOrNull(report?.wizard?.profile);
    return {
      pickedProfile: null,
      report,
      reportPicked: false,
      runningProfile: running,
      listValue: running || "",
    };
  }

  const SetupBootstrap = {
    planBootstrapAction,
    buildBootstrapRequest,
    formatTokenExpiry,
    planSetupProfileRequest,
    setupProfileStateAfterReport,
    setupProfileStateOnOpen,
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
    exports.planSetupProfileRequest = planSetupProfileRequest;
    exports.setupProfileStateAfterReport = setupProfileStateAfterReport;
    exports.setupProfileStateOnOpen = setupProfileStateOnOpen;
  }
})();
