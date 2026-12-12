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
  // Opening a terminal (context.scope "terminal-create"): a member who was
  // not given the folder reads where to get it, with no id and no grant name.
  // Anywhere else (Files, Git, Search) the same refusal says the folder
  // cannot be used yet, in the same plain words.
  if (isMissingFolder(payload)) {
    return context?.scope === "terminal-create" ? NO_FOLDER : NO_FOLDER_USE;
  }
  const account = describeAccountRefusal(payload.reason);
  if (account) return account;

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
    case "os_isolation_unsupported":
    case "os_isolation_pending":
      return describeIsolationRefusal(payload);
    default:
      return null;
  }
}

// A member without the folder they tried to open a terminal in: the
// capability refusal of terminal.create or root.use on a folder (root), or,
// under per-user isolation, "outside the roots granted to you".
const MISSING_FOLDER_CAPABILITIES = ["terminal.create", "root.use"];

function isMissingFolder(payload) {
  if (payload.reason === "missing_capability") {
    return (
      payload.resourceType === "root" &&
      MISSING_FOLDER_CAPABILITIES.includes(payload.capability)
    );
  }
  return payload.reason === "forbidden_root" && payload.setting === "root_grants";
}

const NO_FOLDER_USE = Object.freeze({
  text: "You can't use this folder: you have not been given it yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
  showSetupCta: false,
  action: null,
  code: "no_folder",
});

const NO_FOLDER = Object.freeze({
  text: "You can't open a terminal here: you have not been given this folder yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
  showSetupCta: false,
  action: null,
  code: "no_folder",
});

// Settings, Users (per-user isolation): the refusals of the Unix account
// link routes (/api/os-mappings), of the grants and users routes, and the
// ones a person meets when their own link is missing or suspended. Each is
// one plain sentence; none offers an action (the person reading it either
// acts in Settings, Users already or has to ask the owner).
const ACCOUNT_REFUSALS = Object.freeze({
  missing_fields: "Enter the name of the person's Unix account.",
  account_missing:
    "There is no Unix account with that name on this server. Create the account first (as root), then link it.",
  mapping_exists:
    "This person is already linked to another Unix account. Remove that link first; that ends their sessions under the old account.",
  account_held:
    "Another person's link still holds this Unix account, active or blocked. Remove that link first; that ends that person's sessions and stops their processes.",
  uid_already_mapped:
    "This Unix account is already linked to another person. Remove that link first.",
  no_mapping:
    "This person is not linked to a Unix account any more. Reload the list to see the current state.",
  drift:
    "The Unix account has changed on the server since it was linked (it was removed, or its user or group number changed), so the link cannot be reactivated. Remove the link, then link the account again.",
  live_brokered_sessions:
    "A session of this person is still running under that account, so the link was not removed. End it under Sessions, then press Remove link again.",
  scope_stop_failed:
    "The person's processes could not be stopped, so the link was not removed and stays blocked. Press Remove link again, or stop the processes on the server.",
  session_record_failed:
    "The person's sessions could not all be recorded as ended, so the link was not removed and stays blocked. Press Remove link again.",
  account_has_processes:
    "Something of this account still runs on the server outside DeckTerm (for example a job the person started), so the link was not removed and stays blocked. End it on the server as root (loginctl terminate-user with the account name), then press Remove link again.",
  account_idle_unproven:
    "DeckTerm could not prove that nothing of this account still runs (the root helper could not tell, or it is older than this release), so the link was not removed and stays blocked. Install the root helper from this release again, then press Remove link again.",
  mapping_busy:
    "Someone is changing this link right now. Wait a moment, then try again.",
  delete_failed: "The link could not be removed. Try again.",
  missing_role: "Your DeckTerm role does not allow this. Ask the DeckTerm owner.",
  owner_required:
    "Only the DeckTerm owner can change what an administrator may do.",
  user_not_found:
    "This person is no longer on the list. Reload the list, then try again.",
  unknown_user:
    "This person is no longer on the list. Reload the list, then try again.",
  identity_exists: "This person is already on the list.",
  grant_not_found: "That permission was already taken away.",
  wildcard_forbidden:
    "Fill in both the resource type and the resource id. DeckTerm never gives a permission for everything (*).",
  invalid_capability: "That permission does not exist. Choose one from the list.",
  os_mapping_required:
    "Your DeckTerm account is not linked to a Unix account on this server yet, so DeckTerm cannot start your shell. The DeckTerm owner can link it in Settings, Users.",
  os_mapping_suspended:
    "Your link to a Unix account on this server is suspended. The DeckTerm owner can reactivate it in Settings, Users.",
  os_mapping_drift:
    "Your Unix account on this server has changed since it was linked, so DeckTerm suspended the link. The DeckTerm owner can check it in Settings, Users.",
  os_mapping_ineligible:
    "Your Unix account on this server no longer meets DeckTerm's rules, so DeckTerm suspended the link. The DeckTerm owner can check it in Settings, Users.",
});

// "ineligible:<rule>": the account fails one rule of the eligibility check
// (backend/services/os-mapping-eligibility.ts).
const INELIGIBLE_SENTENCES = Object.freeze({
  uid_zero:
    "That is the root account. DeckTerm never runs a person's shells as root.",
  uid_below_min:
    "That is a system account (its user number is below the one for people). Use the person's own account.",
  gid_zero:
    "That account's main group is root's group. Use an account with its own group.",
  is_service_account:
    "That is the account DeckTerm itself runs as. Use the person's own account.",
  service_group_member:
    "That account is in DeckTerm's own group, so it could reach DeckTerm's files. Use an account outside that group.",
  nologin_shell:
    "That account cannot log in (its shell is nologin or false). Give it a login shell first.",
  missing_required_group:
    "That account is not in the group this server allows for DeckTerm people (deckterm-users unless the administrator chose another). Add it to that group first (as root), then link it.",
  privileged_group_member:
    "That account is in a group with administrator rights (for example sudo). Use an account without them.",
  protected_path_writable:
    "That account can write to DeckTerm's own files or settings. Fix those permissions first.",
});

function describeAccountRefusal(reason) {
  if (typeof reason !== "string" || !reason) return null;
  let text = Object.hasOwn(ACCOUNT_REFUSALS, reason)
    ? ACCOUNT_REFUSALS[reason]
    : null;
  if (!text && reason.startsWith("ineligible:")) {
    const rule = reason.slice("ineligible:".length);
    text = Object.hasOwn(INELIGIBLE_SENTENCES, rule)
      ? INELIGIBLE_SENTENCES[rule]
      : "That account cannot be used for DeckTerm: it does not meet the rules for a person's account.";
  }
  if (!text) return null;
  return { text, showSetupCta: false, action: null, code: reason };
}

// Per-user isolation (plan slice I12): the features that do not work while
// each person works under their own Unix account. One sentence per surface
// the server refuses (backend/services/isolation-surfaces.ts), keyed by the
// deny body's `surface`: what does not work, and what to do instead.
// "unsupported" will not come; "pending" may come later (no date promised).
const ISOLATION_SENTENCES = Object.freeze({
  os_isolation_unsupported: Object.freeze({
    tasks:
      "Tasks are not available when each person works under their own Unix account. Start the agent in a terminal instead.",
    git: "Push, pull and fetch are not available here, because they would need your own credentials. Run them in your terminal.",
    operators:
      "Operator sessions belong to the account DeckTerm itself runs as, so they are not shown when each person works under their own Unix account.",
  }),
  os_isolation_pending: Object.freeze({
    files_tree:
      "Quick open cannot list files when each person works under their own Unix account yet. Use the Files panel or Search to find a file.",
    files:
      "This file action is not available when each person works under their own Unix account yet. Use your terminal for it.",
  }),
});

function formatMegabytes(bytes) {
  const mb = Number(bytes) / (1024 * 1024);
  if (!Number.isFinite(mb) || mb <= 0) return "";
  return `${Number.isInteger(mb) ? mb : mb.toFixed(1)} MB`;
}

function describeIsolationRefusal(payload) {
  const reason = payload.reason;
  const surface = typeof payload.surface === "string" ? payload.surface : "";
  let text = "";
  if (reason === "os_isolation_pending" && surface === "upload") {
    const limit = formatMegabytes(payload.limitBytes) || "2 MB";
    text = `Files larger than ${limit} cannot be uploaded when each person works under their own Unix account yet. Copy a larger file from your terminal (for example with scp).`;
  } else {
    const table = ISOLATION_SENTENCES[reason] || {};
    text = Object.hasOwn(table, surface) ? table[surface] : "";
  }
  if (!text) {
    text = "This feature is not available when each person works under their own Unix account.";
  }
  return {
    text,
    showSetupCta: false,
    action: null,
    code: `${reason}:${surface || "unknown"}`,
  };
}

// The list GET /api/foundation/status gives as runtime.unavailableSurfaces
// (empty with isolation off), kept here so a button can explain before it
// sends a request it knows will be refused. Anything that is not a list (an
// older server, a failed read) leaves nothing listed.
let unavailableSurfaces = new Map();

function setUnavailableSurfaces(list) {
  const next = new Map();
  if (Array.isArray(list)) {
    for (const entry of list) {
      if (!entry || typeof entry !== "object") continue;
      if (typeof entry.surface !== "string" || typeof entry.reason !== "string") {
        continue;
      }
      next.set(entry.surface, { ...entry });
    }
  }
  unavailableSurfaces = next;
}

function unavailableSurface(surface) {
  return unavailableSurfaces.get(surface) || null;
}

// The sentence for a listed surface, or null when it is not listed.
function describeUnavailableSurface(surface) {
  const entry = unavailableSurface(surface);
  return entry ? describeIsolationRefusal(entry) : null;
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
      text: `You already have the most terminals this server allows per person (${perUser[1]}). Close a terminal you no longer need, then open a new one, or ask an administrator to raise the limit.`,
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
  const denial = describeAccessDenied(payload, { status: code, scope });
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

const AccessDenied = {
  describeAccessDenied,
  planRefusalNotice,
  setUnavailableSurfaces,
  unavailableSurface,
  describeUnavailableSurface,
};

if (typeof window !== "undefined") {
  window.AccessDenied = AccessDenied;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = AccessDenied;
}

if (typeof exports !== "undefined") {
  exports.describeAccessDenied = describeAccessDenied;
  exports.planRefusalNotice = planRefusalNotice;
  exports.setUnavailableSurfaces = setUnavailableSurfaces;
  exports.unavailableSurface = unavailableSurface;
  exports.describeUnavailableSurface = describeUnavailableSurface;
}
