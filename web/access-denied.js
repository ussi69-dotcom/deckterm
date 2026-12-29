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
    // A person who passed Cloudflare Access but has no DeckTerm account was
    // not "not given a folder": they need an account first.
    if (callerNotInvited) return NO_ACCOUNT;
    return context?.scope === "terminal-create" ? NO_FOLDER : NO_FOLDER_USE;
  }
  const account = describeAccountRefusal(payload.reason);
  if (account) return account;

  switch (payload.reason) {
    case "no_matching_root":
    case "forbidden_root": {
      // A caller the server does not let into Setup (and one whose status
      // answer has not arrived yet) finds nothing to change there: the
      // sentence without the action, naming who can fix it (see
      // setCallerMaySetup).
      if (!callerMayOpenSetup()) return describeRootRefusalForMember(payload);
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
            `That folder${where} is outside the folders this server lets DeckTerm use (its allowed roots). ` +
            "Use a folder inside an allowed root, or ask an administrator to add this one.",
          showSetupCta: true,
          action: "setup",
          code: "forbidden_root",
        };
      }
      const where = payload.path ? `: ${payload.path}` : "";
      return {
        text:
          `This path is not inside any folder registered with DeckTerm${where}. ` +
          "Use a path inside an allowed root, or ask an administrator to add the folder.",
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
        text: "Your DeckTerm account is turned off. The DeckTerm owner or an administrator can turn it on again in Settings, Users; then sign in again.",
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
      // Not about a folder: one plain sentence, without the grant's name or
      // the session's id, and no Setup action (the wizard gives no access).
      // A session reaches this refusal only when it is not the caller's own
      // and belongs to no other person (the server's own check order), and
      // no screen can hand such a session to someone, so that sentence names
      // what the person can do instead of whom to ask.
      const text =
        payload.resourceType === "terminal"
          ? "This session was not started under your account, so you cannot use it. Open a new terminal instead."
          : "You are not allowed to do this. The DeckTerm owner or an administrator can check your access in Settings, Users.";
      return {
        text,
        showSetupCta: false,
        action: null,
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
      return describeOtherRefusal(payload);
  }
}

// Who may use Setup (M8b). Setup changes nothing for a caller the server
// does not let in there: POST /api/onboarding/apply and /remediate pass only
// requireOnboardingAdmin in backend/server.ts, whose decision is
// decideSetupAccess (backend/services/setup-access.ts: anyone under the
// legacy bypass or in edge-tunnel mode, otherwise an enabled owner or
// administrator after the first owner exists). GET /api/foundation/status
// answers that same decision as `auth.maySetup`, and the page offers "Open
// Setup" only when it is true. Hiding the button is a courtesy, not the
// protection: the server refuses whatever the page shows.
//
// In a page the value starts as false, "not known yet", until the status
// answer arrives (see maySetupFromStatus). Where no page said anything (unit
// tests, tools) it is undefined and the refusal is described for itself,
// with the action a caller who may use Setup gets.
let callerMaySetup = typeof window !== "undefined" ? false : undefined;

function setCallerMaySetup(value) {
  callerMaySetup = value === true;
}

// Back to "no page said anything" (for tests).
function clearCallerMaySetup() {
  callerMaySetup = undefined;
}

// auth.maySetup from a GET /api/foundation/status answer; anything else (an
// older server without the field, a 401 answer, a failed read) is false.
function maySetupFromStatus(status) {
  const auth = status && typeof status === "object" ? status.auth : null;
  return Boolean(auth && typeof auth === "object" && auth.maySetup === true);
}

// A person who passed Cloudflare Access but has no DeckTerm account. GET
// /api/foundation/status answers it as `auth.notInvited` only in that one
// state (backend/services/account-notice.ts); the page keeps it here so the
// folder refusals ask for an account instead of a folder. The server's
// refusal reasons stay as they are; only the sentence changes.
let callerNotInvited = false;

function setCallerNotInvited(value) {
  callerNotInvited = value === true;
}

// auth.notInvited from a GET /api/foundation/status answer; anything else
// (an older server, a 401 answer, a failed read) is false.
function notInvitedFromStatus(status) {
  const auth = status && typeof status === "object" ? status.auth : null;
  return Boolean(auth && typeof auth === "object" && auth.notInvited === true);
}

// A person whose account is turned off, in the Access and tunnel sign-in
// modes: the server refuses everything they ask for, while GET
// /api/foundation/status still answers and says so as auth.user.disabled.
// The page keeps it here, and every poll asks callerAccountOff() before it
// asks the server. Once true it stays true until the page is loaded again
// (app.js, noteSetupAccess).
let accountOff = false;

function setCallerAccountOff(value) {
  accountOff = value === true;
}

function callerAccountOff() {
  return accountOff;
}

// auth.user.disabled from a GET /api/foundation/status answer; anything else
// (a 401 answer, a failed read) is false. Company sign-in is left out: there
// the server signs such a person out, and the page says that.
function accountDisabledFromStatus(status) {
  const auth = status && typeof status === "object" ? status.auth : null;
  if (!auth || typeof auth !== "object") return false;
  return auth.user?.disabled === true && isEdgeSignInSource(auth.actor?.source);
}

// The words of the launcher's card and of the one page notice for them.
function accountOffNotice() {
  return {
    title: "You cannot use DeckTerm right now",
    body: describeAccessDenied({ reason: "user_disabled" }).text,
    actionLabel: "Reload page",
  };
}

function callerMayOpenSetup() {
  return callerMaySetup === undefined || callerMaySetup === true;
}

// The locked-terminal overlay: Open Setup before the first owner exists
// (it leads to Finish setup, which anyone may do then), otherwise only for a
// caller who may use Setup.
function setupOverlayOffersSetup({ bootstrapped } = {}) {
  return bootstrapped === false || callerMayOpenSetup();
}

// A folder outside the allowed roots, told to someone who cannot add it:
// what happened (the server's detail without its fix for the operator, which
// is its `hint`), then who can fix it.
const ASK_FOR_FOLDER = "Ask the DeckTerm owner or an administrator";

function describeRootRefusalForMember(payload) {
  const message = typeof payload.message === "string" ? payload.message.trim() : "";
  const hint = typeof payload.hint === "string" ? payload.hint.trim() : "";
  let text = "";
  if (payload.setting && message && hint && message.endsWith(hint)) {
    const what = message.slice(0, message.length - hint.length).trim();
    if (what) {
      text = `${what} ${ASK_FOR_FOLDER} to add this folder, or use one inside the allowed roots.`;
    }
  }
  if (!text && payload.reason === "forbidden_root") {
    const where = payload.path ? ` (${payload.path})` : "";
    text =
      `That folder${where} is outside the folders this server lets DeckTerm use (its allowed roots). ` +
      `${ASK_FOR_FOLDER} to add it, or use a folder inside an allowed root.`;
  }
  if (!text) {
    const where = payload.path ? `: ${payload.path}` : "";
    text =
      `This path is not inside any folder registered with DeckTerm${where}. ` +
      `${ASK_FOR_FOLDER} to add the folder, or use a path inside an allowed root.`;
  }
  return {
    text,
    showSetupCta: false,
    action: null,
    code: payload.reason,
  };
}

// Every other refusal a person can meet (the reasons below come from
// backend/server.ts and backend/services/; web/access-denied.test.js checks
// that each reason the server sends has a sentence here). One plain sentence
// each: what happened, what the person can do, and who can fix it otherwise
// ("an administrator in Settings, Users", never Setup, which is the
// first-run wizard). A limit of this server's mode says so and sends nobody
// to an administrator. `action` "retry" marks a refusal that a later try can
// clear, "reload" one that a reload clears.
const OTHER_REFUSALS = Object.freeze({
  identity_conflict: {
    text: "DeckTerm found more than one account that could be yours, so it refused rather than guess. Ask an administrator to check your account in Settings, Users.",
  },
  user_disabled_postcheck: { same: "user_disabled" },
  // Settings (saved commands, recent folders and the rest).
  settings_owner_changed: {
    text: "This browser is now signed in as someone else, so this page's changes were not saved. Reload the page to go on as the person signed in now.",
    action: "reload",
  },
  settings_changed: {
    text: "Your settings changed in another tab or on another device at the same moment, so nothing was saved this time. Try again; DeckTerm keeps the other change too.",
    action: "retry",
  },
  terminal_session_not_found: {
    text: "This session is not on the server's list any more. Reload the page to see the sessions that are running.",
    action: "reload",
  },
  legacy_owner_mismatch: {
    text: "This session was opened by someone else, so you cannot use it.",
  },
  owner_immutable: {
    text: "The DeckTerm owner's own account cannot be changed or turned off.",
  },
  // Per-user isolation (each person works under their own Unix account).
  actor_source_untrusted: {
    text: "On this server each person works under their own Unix account, and the way this page was reached does not say who you are. Reload the page to sign in again; if that does not help, an administrator has to check how this server signs people in.",
    action: "reload",
  },
  os_isolation_operator: {
    text: "Operator sessions belong to the account DeckTerm itself runs as, so they are not shown when each person works under their own Unix account.",
  },
  os_mapping_postcheck: {
    text: "Your link to a Unix account changed while the terminal was opening, so DeckTerm closed it again. Try again; if it keeps happening, the DeckTerm owner can check the link in Settings, Users.",
    action: "retry",
  },
  os_mapping_changed: {
    text: "Your link to a Unix account has changed since this session started, so it cannot be opened in a second view. Open a new terminal instead.",
  },
  operators_unavailable: {
    text: "Operator sessions cannot be opened on this server, because it does not keep its terminals in tmux.",
  },
  // The "needs you" card's answer (web/needs-you-card.js): the server read
  // the agent's screen again before typing the choice.
  question_changed: {
    text: "The agent's question changed before your answer arrived, so nothing was sent. Read the new question, then choose again.",
  },
  question_gone: {
    text: "The agent is no longer waiting for this answer, so nothing was sent.",
  },
  question_answered: {
    text: "This question was just answered, so your tap was not sent a second time.",
  },
  screen_unreadable: {
    text: "DeckTerm could not read the agent's screen just now, so nothing was sent. Try again in a moment.",
    action: "retry",
  },
  invalid_answer: {
    text: "That answer is not one of the agent's choices, so nothing was sent. Reload the page, then try again.",
    action: "reload",
  },
  // Pasting an image.
  known_user_required: {
    text: "Pasting an image needs a DeckTerm account, and DeckTerm has none for you. The DeckTerm owner or an administrator can add you in Settings, Users.",
  },
  clipboard_home_missing: {
    text: "DeckTerm cannot find your home folder on this server, so it has nowhere to save the pasted image. The DeckTerm owner can check your link to a Unix account in Settings, Users.",
  },
  clipboard_not_brokered: { same: "clipboard_home_missing" },
  clipboard_home_not_root: {
    text: "Your home folder is not one of the folders you were given, so DeckTerm cannot save the pasted image there. The DeckTerm owner or an administrator can give you your home folder in Settings, Users.",
  },
  // File work (the codes of the file helper and of the Trash).
  permission: {
    text: "Your account is not allowed to do this with that file or folder. Change its permissions in your terminal, or ask whoever owns it.",
  },
  not_owner: {
    text: "That file or folder belongs to another account, so DeckTerm will not change it for you. Ask whoever owns it, or work on a copy.",
  },
  escape_denied: {
    text: "That path leads out of your folder through a link, so DeckTerm did not follow it. Open the file by its real path.",
  },
  exists: { text: "A file or folder with that name already exists. Choose another name." },
  identity_changed: {
    text: "The file or folder changed on the server while DeckTerm was working on it, so nothing was done. Reload the list, then try again.",
  },
  collision: {
    text: "Something with the same name is in the way, so nothing was moved. Rename or move it, then try again.",
  },
  not_moved: {
    text: "Nothing was moved to the Trash. Reload the list, then try again.",
    serverFirst: true,
  },
  invalid_state: {
    text: "The item changed while DeckTerm was working on it. Reload the list, then try again.",
  },
  binding_changed: {
    text: "This folder or your link to a Unix account has changed since the item went to the Trash, so DeckTerm cannot do this any more. Ask an administrator if you need the item back.",
    byDetail: {
      no_trash_place: {
        text: 'The Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.',
      },
    },
  },
  unsupported_entry: {
    text: "Only files and folders can be moved to the Trash, not special entries such as devices or sockets.",
  },
  invalid_path: {
    text: "DeckTerm cannot use that path here. Choose the file or folder from the list again.",
  },
  isolation_busy: {
    text: "The server is busy with other work under your account right now. Wait a moment, then try again.",
    action: "retry",
  },
  broker_unavailable: {
    text: "The root helper (the part of DeckTerm that works under your own Unix account) is not answering, so nothing was done. Try again in a moment; if it keeps happening, tell an administrator.",
    action: "retry",
  },
  os_account_unchecked: {
    text: "The server could not check your Unix account just now, so it did not do this. Your link and your running sessions are unchanged. Try again in a moment.",
    action: "retry",
  },
  unsupported: {
    text: "The root helper on this server (the part of DeckTerm that works under your own Unix account) is older than this release and cannot do this. An administrator can install the root helper from this release.",
  },
  // Refusals the server already explains in a sentence of its own: the
  // server's words are shown (`message` first, then `error`); the copy here,
  // kept equal to the server's wording, is for a screen that has only the
  // reason (the people and audit screens) or an answer without the sentence.
  cwd_link_untrusted: {
    text: "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.",
    serverFirst: true,
  },
  audit_unavailable: {
    text: "The change was not made because it could not be recorded. Try again.",
    serverFirst: true,
    action: "retry",
  },
  export_busy: {
    text: "An export is already running. Wait until it has finished, then try again.",
    serverFirst: true,
    action: "retry",
  },
  terminal_environment_unverified: {
    text: "DeckTerm could not confirm that the terminal server is free of service secrets, so it did not open a new terminal. Try again in a moment; if this keeps happening, the operator should check the DeckTerm log for '[tmux] environment'.",
    serverFirst: true,
    action: "retry",
  },
  session_active: {
    text: "This session is still running: attach to it instead",
    serverFirst: true,
  },
  not_resumable: { text: "Nothing to resume in this session", serverFirst: true },
  invalid_resume_data: {
    text: "The saved agent data for this session is not valid",
    serverFirst: true,
  },
  // The end of a session. `byDetail`: the answer's `detail` names a cause
  // that another try alone cannot clear, so it has a sentence of its own.
  session_stop_failed: {
    text: "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.",
    action: "retry",
    byDetail: {
      revocation_unproven: {
        text: "This session belongs to a person whose access was taken away, and the stop of their programs is not proven yet. Ending this one session cannot prove it. To repeat the stop, press Disable (or Disable again) for that person in the Users list.",
      },
      account_unavailable: {
        text: "This session could not be ended: it runs as a Unix account that is not this person's linked account now, so DeckTerm has nobody to act as. Give the person back the link to that account and end it again, or stop its programs on the server.",
      },
    },
  },
  end_not_recorded: {
    text: "The session was stopped, but that could not be recorded. Try again.",
    serverFirst: true,
    action: "retry",
  },
  resume_in_progress: {
    text: "This session is already being resumed",
    serverFirst: true,
  },
  attach_in_progress: {
    text: "This operator is already being opened",
    serverFirst: true,
  },
  tasks_identity_mismatch: {
    text: "Tasks are available only to the account that set up this server for now.",
    serverFirst: true,
  },
  task_folder_unavailable: {
    text: "The task's folder is missing or outside its project root and worktree",
    serverFirst: true,
  },
  mtime_conflict: {
    text: "File changed on disk since it was opened",
    serverFirst: true,
  },
  save_trash_failed: {
    text: "The version on disk could not be moved to the Trash, so your version was not saved. Your text is still in the editor.",
    serverFirst: true,
    byDetail: {
      no_trash_place: {
        text: 'Your version was not saved, and your text is still in the editor. The version on disk goes to the Trash first, and the Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.',
      },
    },
  },
  save_create_failed: {
    text: "Your version could not be saved. Your text is still in the editor.",
    serverFirst: true,
  },
  upload_exists: {
    text: "Something with that name is already in this folder, so nothing was uploaded.",
    serverFirst: true,
  },
  state_folder_reserved: {
    text: "That name belongs to DeckTerm's own folder on this server, so nothing was uploaded. Give the file another name.",
  },
  holds_state_folder: {
    text: "This folder holds DeckTerm's own folder on this server, so it cannot be renamed, moved or deleted here.",
  },
  upload_replace_not_trashed: {
    text: "The old file could not be moved to the Trash, so nothing was replaced and nothing was uploaded.",
    serverFirst: true,
    byDetail: {
      no_trash_place: {
        text: 'Nothing was replaced and nothing was uploaded. The old file goes to the Trash first, and the Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.',
      },
    },
  },
  upload_create_failed: {
    text: "Your file could not be saved.",
    serverFirst: true,
  },
  undo_in_progress: {
    text: "This replace is being undone right now. Wait a moment, then look at the files again.",
    serverFirst: true,
  },
  undo_binding_changed: {
    text: "This replace was made under a different account setup, so it cannot be undone here.",
    serverFirst: true,
  },
});

// A text a person can read as a sentence: words with spaces, starting with a
// capital letter or a quote. A bare code ("isolation_busy", "Forbidden")
// is not one.
function isRefusalSentence(value) {
  if (typeof value !== "string") return false;
  const text = value.trim();
  return text.length >= 12 && /\s/.test(text) && /^["'\u201c(A-Z]/.test(text);
}

// A machine code (snake_case or a reason with a colon), never shown alone.
function isRefusalCode(value) {
  return typeof value === "string" && /^[a-z][a-z0-9]*([_:.-][a-z0-9]+)+$/.test(value.trim());
}

function describeOtherRefusal(payload) {
  const reason = payload.reason;
  if (typeof reason !== "string" || !Object.hasOwn(OTHER_REFUSALS, reason)) {
    return null;
  }
  let entry = OTHER_REFUSALS[reason];
  if (entry.same) {
    return describeAccessDenied({ ...payload, reason: entry.same });
  }
  if (
    entry.byDetail &&
    typeof payload.detail === "string" &&
    Object.hasOwn(entry.byDetail, payload.detail)
  ) {
    entry = entry.byDetail[payload.detail];
  }
  let text = entry.text;
  if (entry.serverFirst) {
    const fromServer = [payload.message, payload.error].find(isRefusalSentence);
    if (fromServer) text = fromServer.trim();
  }
  return {
    text,
    showSetupCta: false,
    action: entry.action || null,
    code: reason,
  };
}

// Every reason this module explains (for the completeness test).
function knownRefusalReasons() {
  return [
    "no_matching_root",
    "forbidden_root",
    "signin_required",
    "not_invited",
    "user_disabled",
    "team_requires_isolation",
    "bootstrap_required",
    "missing_capability",
    "foreign_person_terminal",
    "os_isolation_unsupported",
    "os_isolation_pending",
    ...Object.keys(ACCOUNT_REFUSALS),
    ...Object.keys(OTHER_REFUSALS),
  ];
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
  // The same refusal when no granted folder contains the path at all (per-user
  // isolation answers no_matching_root with the granted-roots setting).
  return (
    (payload.reason === "forbidden_root" || payload.reason === "no_matching_root") &&
    payload.setting === "root_grants"
  );
}

const NO_FOLDER_USE = Object.freeze({
  text: "You can't use this folder: you have not been given it yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
  showSetupCta: false,
  action: null,
  code: "no_folder",
});

const NO_ACCOUNT = Object.freeze({
  text: "You do not have a DeckTerm account yet. Send your ID to the DeckTerm owner; once they add you, reload this page.",
  showSetupCta: false,
  action: null,
  code: "no_account",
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
  account_unchecked:
    "The server could not check this Unix account just now, so the link was not changed. Try again in a moment.",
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

// The sign-in ended on an open page: the one page notice (app.js,
// showSignInEnded; docs/plans/2026-12-22-edge-signin-ended-design.md).
// Company sign-in has a sign-in page of its own, and its server closes every
// terminal socket of the ended sign-in, so the notice stays until used.
// Everywhere else the sign-in happens in front of DeckTerm (Cloudflare
// Access): a reload of the page leads through it and back, and a terminal
// that is still connected keeps working, so that notice can be closed (on a
// phone it lies over the top rows of the terminal).
function signInEndedNotice({ companySignIn = false } = {}) {
  if (companySignIn) {
    return {
      title: "Your sign-in has ended",
      body: "Your terminals keep running on the server. Sign in again to go on where you left off.",
      actionLabel: "Sign in again",
      action: "signin",
      dismissible: false,
    };
  }
  return {
    title: "Your sign-in has ended",
    body: "Your terminals keep running on the server. Reload the page to sign in again and go on where you left off.",
    actionLabel: "Reload page",
    action: "reload",
    dismissible: true,
  };
}

// Whether the notice goes up now: once per page. After the person closed it,
// only for something that would otherwise go unexplained (`again`: a request
// of theirs was refused, or a terminal just stopped for the sign-in), never
// for a refused poll in the background.
function raisesSignInNotice({ shown = false, closed = false, again = false } = {}) {
  if (shown !== true) return true;
  return closed === true && again === true;
}

// Whether the person of a status answer signed in in front of DeckTerm, at
// Cloudflare's edge: an Access token the server verified, or the e-mail
// header of the one-person tunnel mode.
function isEdgeSignInSource(source) {
  return source === "cloudflare_access" || source === "cloudflare_tunnel";
}

// Whether a 401 answer to an API call means "the sign-in ended on this open
// page" (web/api-client.js names the three kinds):
//   "access"          - Cloudflare Access wrote it: yes, in every mode.
//   "signin_required" - company sign-in's own answer: yes.
//   "unauthorized"    - any other 401: only where this page's person signed
//                       in at the edge (`edgeSignIn`, from an earlier status
//                       answer). There every 401 says that the request named
//                       nobody the server accepts, and a reload is the first
//                       cure. Elsewhere it is a server that cannot sign anyone
//                       in, which the "could not sign you in" sentence says.
function endsSignIn({ kind, edgeSignIn = false } = {}) {
  if (kind === "access" || kind === "signin_required") return true;
  return kind === "unauthorized" && edgeSignIn === true;
}

// Whether the one notice already speaks for a 401 on this page, so that a
// refusal toast, or the launcher's card after a status refresh, must not say
// it a second time in other words: the notice is up, or the next event will
// raise it (`edgeSignIn`). On a page that has just loaded neither holds, and
// a 401 keeps the "could not sign you in" sentence with its reason.
function signInNoticeCovers401({ signInEnded = false, edgeSignIn = false } = {}) {
  return signInEnded === true || edgeSignIn === true;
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
  let body = refusalServerWords(payload) || refusalPlainText(message);
  if (!body) body = genericRefusal(code);
  const site = typeof scope === "string" && scope.trim() ? `${scope.trim()}:` : "";
  return {
    kind: "error",
    title: heading,
    body,
    action: code >= 500 ? "retry" : null,
    key: `refusal:${site}http-${code}`,
  };
}

// The server's own words for a failure that is not a known refusal: its
// `error` and `message` joined, leaving out a bare code (a reason such as
// "isolation_busy" says nothing to a person) and a bare "HTTP 403".
function refusalPlainText(value) {
  const text = typeof value === "string" ? value.trim() : "";
  if (!text || isRefusalCode(text) || /^HTTP \d+$/.test(text)) return "";
  return text;
}

function refusalServerWords(payload) {
  const data = payload && typeof payload === "object" ? payload : {};
  const base = refusalPlainText(data.error);
  const detail = refusalPlainText(data.message);
  return base && detail && detail !== base ? `${base}: ${detail}` : base || detail;
}

// The one sentence for a refusal nobody explained: by its HTTP status, so a
// person still learns whether to wait, reload or ask someone.
function genericRefusal(status) {
  const code = Number(status) || 0;
  if (!code) return "Could not reach the server. Check your connection, then try again.";
  if (code === 403) {
    return "The server refused this. If you think you should be allowed to do it, ask the DeckTerm owner or an administrator to check your access in Settings, Users.";
  }
  if (code === 409) {
    return "This could not be done because something changed or is in the way. Reload, then try again.";
  }
  if (code === 423) return "This is locked right now. Wait a moment, then try again.";
  if (code === 503) return "The server cannot do this right now. Try again in a moment.";
  return `The server answered HTTP ${code}.`;
}

// The sentence a panel shows in its own message area for a failed request:
// the refusal in plain words when it is a known one, otherwise the server's
// own words, otherwise the caller's fallback, otherwise one generic sentence
// by status. Never a raw reason code or an id. `status` is the HTTP status
// (0 or missing when there was no answer).
function refusalText(payload, { status, scope = "", fallback = "" } = {}) {
  const denial = describeAccessDenied(payload, { status, scope });
  if (denial) return denial.text;
  return refusalServerWords(payload) || refusalPlainText(fallback) || genericRefusal(status);
}

const AccessDenied = {
  accountDisabledFromStatus,
  accountOffNotice,
  callerAccountOff,
  clearCallerMaySetup,
  describeAccessDenied,
  endsSignIn,
  isEdgeSignInSource,
  raisesSignInNotice,
  signInEndedNotice,
  signInNoticeCovers401,
  planRefusalNotice,
  refusalText,
  knownRefusalReasons,
  maySetupFromStatus,
  notInvitedFromStatus,
  setCallerAccountOff,
  setCallerMaySetup,
  setCallerNotInvited,
  setupOverlayOffersSetup,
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
  exports.accountDisabledFromStatus = accountDisabledFromStatus;
  exports.accountOffNotice = accountOffNotice;
  exports.callerAccountOff = callerAccountOff;
  exports.setCallerAccountOff = setCallerAccountOff;
  exports.clearCallerMaySetup = clearCallerMaySetup;
  exports.maySetupFromStatus = maySetupFromStatus;
  exports.notInvitedFromStatus = notInvitedFromStatus;
  exports.setCallerMaySetup = setCallerMaySetup;
  exports.setCallerNotInvited = setCallerNotInvited;
  exports.setupOverlayOffersSetup = setupOverlayOffersSetup;
  exports.describeAccessDenied = describeAccessDenied;
  exports.endsSignIn = endsSignIn;
  exports.isEdgeSignInSource = isEdgeSignInSource;
  exports.raisesSignInNotice = raisesSignInNotice;
  exports.signInEndedNotice = signInEndedNotice;
  exports.signInNoticeCovers401 = signInNoticeCovers401;
  exports.planRefusalNotice = planRefusalNotice;
  exports.refusalText = refusalText;
  exports.knownRefusalReasons = knownRefusalReasons;
  exports.setUnavailableSurfaces = setUnavailableSurfaces;
  exports.unavailableSurface = unavailableSurface;
  exports.describeUnavailableSurface = describeUnavailableSurface;
}
