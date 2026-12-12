// Turns the structured access-denial payloads from the backend (foundation
// gate + legacy allowed-roots resolution, see foundationGateJson and the
// no_matching_root denials in server.ts) into a human explanation and a
// "should we offer the Setup CTA" flag. Returns null for anything that is not
// an access denial so callers keep their own error formatting.
//
// `action` names what the person can do about it: "setup" (Open Setup),
// "finish-setup" (become the first owner), "retry", "reload" (sign in again),
// "signin" (company sign-in: the session ended, sign in again) or null. `context.status` is the HTTP status: a 401 often arrives as a bare
// text body, and 429 bodies carry no reason field, only the server's words.
function describeAccessDenied(payload, context = {}) {
  const status = Number(context?.status) || 0;
  if (status === 401) return describeSignInFailure(payload);
  if (!payload || typeof payload !== "object") return null;
  if (status === 429) return describeTooMany(payload);

  switch (payload.reason) {
    case "no_matching_root":
    case "forbidden_root": {
      // Root denials carry a server-written detail (backend/forbidden-root.ts)
      // that names the rejected path, the governing setting and the fix. Only
      // trust `message` when `setting` marks it as that detail.
      const detail =
        typeof payload.message === "string" && payload.setting
          ? payload.message.trim()
          : "";
      if (detail) {
        return {
          text: detail,
          showSetupCta: true,
          action: "setup",
          code: payload.reason,
        };
      }
      if (payload.reason === "forbidden_root") {
        const where = payload.path ? ` (${payload.path})` : "";
        return {
          text:
            `That directory${where} is outside the allowed roots. ` +
            "Use a directory inside an allowed root, or add it to ALLOWED_FILE_ROOTS and restart DeckTerm.",
          showSetupCta: true,
          action: "setup",
          code: "forbidden_root",
        };
      }
      const where = payload.path ? `: ${payload.path}` : "";
      return {
        text:
          `This path isn't under any registered project root${where}. ` +
          "Register the root in Setup or use a path inside an allowed root.",
        showSetupCta: true,
        action: "setup",
        code: "no_matching_root",
      };
    }
    // Company sign-in (docs/plans/2026-12-12-company-sign-in-oidc.md, slice
    // O7): the reasons the sign-in routes and the users API answer with.
    case "signin_required":
      return SIGNIN_ENDED;
    case "not_invited":
      return {
        text: "You signed in, but you do not have a DeckTerm account yet. Send your object ID to the DeckTerm owner; once they add you, sign in again.",
        showSetupCta: false,
        action: null,
        code: "not_invited",
      };
    case "user_disabled":
      return {
        text: "Your DeckTerm account is turned off. Ask the DeckTerm owner to turn it on again, then sign in again.",
        showSetupCta: false,
        action: null,
        code: "user_disabled",
      };
    case "team_requires_isolation":
      return {
        text: "This server keeps everyone under one Unix account, so it does not add more people. The administrator can switch on per-user isolation, or declare a trusted team (DECKTERM_TRUSTED_TEAM=1).",
        showSetupCta: false,
        action: null,
        code: "team_requires_isolation",
      };
    case "bootstrap_required":
      return {
        text: "This server is not set up yet: nobody has become its owner (bootstrap). Finish setup to become the owner, then try again.",
        showSetupCta: true,
        action: "finish-setup",
        code: "bootstrap_required",
      };
    case "missing_capability": {
      const resource =
        payload.resourceId && payload.resourceId !== "*"
          ? ` for ${payload.resourceType || "resource"} ${payload.resourceId}`
          : "";
      return {
        text: `You're missing the "${payload.capability || "required"}" capability grant${resource}. An admin can grant it in Setup.`,
        showSetupCta: true,
        action: "setup",
        code: "missing_capability",
      };
    }
    // An administrator's call on another person's terminal (admin
    // see-and-end, docs/plans/2026-12-12-admin-see-and-end-design.md
    // section 7). No grant in Setup can lift it, so there is no Setup action.
    case "foreign_person_terminal":
      return {
        text: "This session belongs to another person. Administrators can see it in the session list and end it, but cannot open it or type into it.",
        showSetupCta: false,
        action: null,
        code: "foreign_person_terminal",
      };
    default:
      return null;
  }
}

// Company sign-in: the sign-in session ended (signed out, idle, expired or
// turned off). The terminals keep running; signing in again re-attaches them.
const SIGNIN_ENDED = Object.freeze({
  text: "Your sign-in has ended. Your terminals keep running on the server; sign in again to go on where you left off.",
  showSetupCta: false,
  action: "signin",
  code: "signin_required",
});

// 401: the server found no identity on the request (no Cloudflare Access
// token, an expired one, or a publish mode that cannot sign anyone in).
// The reason code, when the body has one, is what an administrator searches
// for; a reload sends the browser through the sign-in page again.
function describeSignInFailure(payload) {
  const reason =
    payload && typeof payload === "object" && typeof payload.reason === "string"
      ? payload.reason.trim()
      : "";
  if (reason === "signin_required") return SIGNIN_ENDED;
  const code = reason ? ` (reason: ${reason})` : "";
  return {
    text:
      `This server could not sign you in${code}. Reload the page to sign in again. ` +
      "If that does not help, an administrator can run the doctor on the server (bash scripts/doctor.sh) to check the sign-in settings.",
    showSetupCta: false,
    action: "reload",
    code: "sign-in",
  };
}

// 429 from terminal creation: either the short-term rate limit (wait, then
// retry) or a terminal cap (retrying cannot help until a terminal is closed).
function describeTooMany(payload) {
  const message = typeof payload.error === "string" ? payload.error : "";
  const perUser = message.match(/Maximum terminals per user \((\d+)\)/);
  if (perUser) {
    return {
      text: `You already have the most terminals this server allows per person (${perUser[1]}). Close a terminal you no longer need, then open a new one.`,
      showSetupCta: false,
      action: null,
      code: "terminal-cap-user",
    };
  }
  const total = message.match(/Maximum terminals \((\d+)\)/);
  if (total) {
    return {
      text: `This server is already running as many terminals as it allows for everyone (${total[1]}). Close a terminal you no longer need, or ask an administrator to raise the limit.`,
      showSetupCta: false,
      action: null,
      code: "terminal-cap-total",
    };
  }
  // Only terminal creation answers "Rate limit exceeded" (a one-minute
  // window by default); other 429s are busy servers or busy helpers.
  const rateLimit = /rate limit/i.test(message);
  return {
    text: rateLimit
      ? "Too many new terminals in a short time. Wait a minute, then try again."
      : "The server is busy with too many requests right now. Wait a moment, then try again.",
    showSetupCta: false,
    action: "retry",
    code: rateLimit ? "rate-limit" : "busy",
  };
}

// What a toast shows for a failed request: the explainer's text when it is a
// refusal, otherwise the server's own words, otherwise the HTTP status, so a
// notice is never empty. `status` 0/undefined means no answer at all.
//
// `key` names the kind of refusal ("refusal:bootstrap_required"), so the
// toast service replaces an earlier toast for the same refusal instead of
// stacking copies; failures that are not a known refusal stay apart per
// `scope` (the caller's site). Returns null for bootstrap_required while the
// launcher's setup card is on screen: the card already says it, and on a
// phone the toast would cover the card's heading.
function planRefusalNotice({
  title,
  status,
  payload,
  message,
  scope = "",
  setupCardShowing = false,
} = {}) {
  const code = Number(status) || 0;
  const heading =
    typeof title === "string" && title.trim() ? title.trim() : "Request failed";
  const denial = describeAccessDenied(payload, { status: code });
  if (denial) {
    if (denial.action === "finish-setup" && setupCardShowing) return null;
    return {
      kind:
        denial.action === "finish-setup" || denial.action === "signin"
          ? "warning"
          : "error",
      title: heading,
      body: denial.text,
      action: denial.action || null,
      key: `refusal:${denial.code || `http-${code}`}`,
    };
  }
  if (!code) {
    return {
      kind: "error",
      title: heading,
      body: "Could not reach the server. Check your connection, then try again.",
      action: "retry",
      key: "refusal:offline",
    };
  }
  const data = payload && typeof payload === "object" ? payload : {};
  const pick = (value) => (typeof value === "string" ? value.trim() : "");
  const base = pick(data.error);
  const detail = pick(data.message);
  let body = base && detail && detail !== base ? `${base}: ${detail}` : base || detail;
  if (!body) body = pick(message);
  if (!body || /^HTTP \d+$/.test(body)) {
    body = `The server answered HTTP ${code}.`;
  }
  const site = typeof scope === "string" && scope.trim() ? `${scope.trim()}:` : "";
  return {
    kind: "error",
    title: heading,
    body,
    action: code >= 500 ? "retry" : null,
    key: `refusal:${site}http-${code}`,
  };
}

const AccessDenied = { describeAccessDenied, planRefusalNotice };

if (typeof window !== "undefined") {
  window.AccessDenied = AccessDenied;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = AccessDenied;
}

if (typeof exports !== "undefined") {
  exports.describeAccessDenied = describeAccessDenied;
  exports.planRefusalNotice = planRefusalNotice;
}
