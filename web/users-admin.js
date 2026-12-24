// B3-S5 — admin-only "Users" settings category (frontend).
//
// Backend surfaces (B3-S3, already live on this branch): GET/POST /api/users,
// PATCH /api/users/:id, POST /api/users/:id/review, GET/POST /api/grants,
// DELETE /api/grants/:id. (POST /api/grants/review — orphan-principal review —
// is out of scope here: it isn't part of the { currentUser, users,
// grantsByUser } model this view renders; it has no UI path in S5.)
//
// This module is deliberately split into pure builders (DOM-free, unit-tested
// without a browser) and a thin browser-only DOM controller that wires them to
// fetch + the SettingsManager host (web/app.js). The controller never sends
// the acting user's identity to the server — every mutation targets an id
// read from already-rendered data; the actor is always server-derived from
// the request's auth context.
//
// Invariants mirrored from the plan (docs/plans/2026-07-03-b3-user-provisioning-roles-revocation.md
// §7/§9.4), enforced here defense-in-depth (the API is the real gate):
//   - the "Users" category itself is gated by shouldShowUsersCategory() in
//     app.js — non-null user, role owner|admin, disabled === false;
//   - owner rows can never be role-changed / disabled / reviewed via this UI;
//   - admin rows can only be role-changed / disabled / reviewed / grant-edited
//     when the acting user is owner (mirrors the server's owner_required gate);
//   - only owner sees the invite-as-admin option and the per-row review
//     actions;
//   - no capability/resource control ever offers a wildcard ('*') value —
//     the server rejects wildcard grants unconditionally (B3 §4 Codex #2).

// ── Shared HTML escaper (browser global OR CommonJS under bun) ──────────────

function resolveEscapeHtml() {
  if (typeof window !== "undefined" && window.HtmlEscape?.escapeHtml) {
    return window.HtmlEscape.escapeHtml;
  }
  if (typeof require !== "undefined") {
    try {
      return require("./html-escape").escapeHtml;
    } catch {
      // fall through to the inline copy
    }
  }
  return (text) =>
    String(text == null ? "" : text)
      .replace(/&/g, "&amp;")
      .replace(/</g, "&lt;")
      .replace(/>/g, "&gt;")
      .replace(/"/g, "&quot;")
      .replace(/'/g, "&#39;");
}

function esc(text) {
  return resolveEscapeHtml()(text);
}

// The refusal sentences (web/access-denied.js) and the one-line feature
// texts (web/feature-guide.js): browser globals, or CommonJS under bun.
function resolveSharedModule(globalName, path) {
  if (typeof window !== "undefined" && window[globalName]) {
    return window[globalName];
  }
  if (typeof require !== "undefined") {
    try {
      return require(path);
    } catch {
      return null;
    }
  }
  return null;
}

// The five real scoped-grant capabilities (B1/B3). No wildcard is ever
// offered here — the server rejects '*' in resourceType/resourceId for every
// target, and the UI must not pretend otherwise.
const CAPABILITY_OPTIONS = [
  "terminal.create",
  "terminal.attach",
  "terminal.write",
  "terminal.manage",
  "root.use",
];

// What a member needs to work in a folder (a registered root): the right to
// use the folder and the right to open terminals in it (server.ts terminal
// create checks terminal.create and root.use on the folder's root). "Give
// folder" grants both in one action; "Take away" revokes both.
const FOLDER_CAPABILITIES = ["root.use", "terminal.create"];

// ── Pure gate: is the "Users" category visible at all? ──────────────────────
//
// Plan §7 (Codex #15): visible only when `foundation/status.auth.user` is
// non-null, role is owner or admin, AND disabled === false. Any other shape
// (null user, member role, disabled admin, malformed status) hides it.
function shouldShowUsersCategory(status) {
  const user = status && typeof status === "object" ? status.auth?.user : null;
  if (!user || typeof user !== "object") return false;
  if (user.role !== "owner" && user.role !== "admin") return false;
  if (user.disabled !== false) return false;
  return true;
}

// ── Pure view-model builders (DOM-free, unit-tested) ─────────────────────────

// Mirrors the server's owner_required gate (plan §9.4): a mutation targeting
// an owner is never allowed via the API; a mutation targeting an admin
// requires the acting user to be owner; a member target is manageable by
// either owner or admin.
function canManageTarget(currentUser, targetUser) {
  if (!currentUser || !targetUser) return false;
  if (targetUser.role === "owner") return false;
  if (targetUser.role === "admin") return currentUser.role === "owner";
  return true;
}

// Per-user row: flags decide which controls the row renders, computed from
// the same precedence the backend enforces so the UI never dangles an
// affordance the API would reject anyway.
function buildUserRowView(user, currentUser, grants, context = {}) {
  const isOwnerActor = currentUser?.role === "owner";
  const isTargetOwner = user.role === "owner";
  const managed = canManageTarget(currentUser, user);
  const needsReview =
    user.role === "admin" && !isTargetOwner && !user.multiuserReviewedAt;
  // Sessions of a disabled person that the server still records as running.
  const keptSessions =
    user.disabled && user.activeSessionCount > 0 ? Number(user.activeSessionCount) : 0;
  const revocationWarning = context.revocationWarnings?.[user.id] || null;
  return {
    id: user.id,
    email: user.email || "",
    displayName: user.displayName || "",
    role: user.role,
    disabled: Boolean(user.disabled),
    liveTerminalCount:
      typeof user.liveTerminalCount === "number" ? user.liveTerminalCount : 0,
    needsReview: Boolean(needsReview),
    // Role select + disable button: hidden for owner rows always; for admin
    // rows, only the owner actor sees them; member rows are always actionable
    // by owner or admin.
    showRoleSelect: !isTargetOwner && managed,
    // The role select's option list is owner-gated independent of the
    // target's current role: the server's PATCH /api/users/:id gate treats
    // `wantsRole === 'admin'` as touching the admin surface even for a
    // member target (promotion requires owner, not just management of that
    // row) — so a non-owner admin managing a member row must not be offered
    // "admin" as a destination, only a same-tier no-op ("member").
    roleOptions: isOwnerActor ? ["member", "admin"] : ["member"],
    showDisableButton: !isTargetOwner && managed,
    keptSessionsText: keptSessions
      ? `${keptSessions} of their sessions may still be running.`
      : "",
    // Beside Enable: the same disable again, which repeats the stop. Also
    // while a warning stands, because the warning may tell to press it.
    showDisableAgain:
      Boolean(user.disabled) &&
      !isTargetOwner &&
      managed &&
      (keptSessions > 0 || Boolean(revocationWarning)),
    // { section, text } of describeRevocation, as long as the controller
    // keeps it.
    revocationWarning,
    // The pressed button while its request waits for the stops, else "".
    stopping: context.stopping?.[user.id] || "",
    // Review actions are owner-only AND only meaningful while unreviewed.
    showReviewActions: isOwnerActor && needsReview,
    // Grant add/revoke follows the same owner_required gate as user mutation.
    canManageGrants: managed,
    grants: Array.isArray(grants) ? grants : [],
    ...folderRowView(user, managed, grants, context.folders),
    // The Unix account link: only for the owner with per-user isolation on
    // (the server lets only the owner manage links); null hides it.
    // The signed-in person's own row speaks to them.
    isSelf: Boolean(currentUser?.id) && currentUser.id === user.id,
    // A refused action pressed in this row: shown in the row's own section.
    rowError: rowErrorView(context.rowErrors?.[user.id]),
    account: context.showAccounts
      ? buildAccountView(
          context.mappingsByUser === null
            ? undefined
            : context.mappingsByUser?.[user.id] || null,
        )
      : null,
  };
}

// { section, reason } from the controller -> { section, text } or null.
// Sections: "row" (role, Disable, review), "grants" (the advanced list),
// "folders" and "account".
function rowErrorView(entry) {
  if (!entry || typeof entry !== "object" || !entry.reason) return null;
  return {
    section: typeof entry.section === "string" ? entry.section : "row",
    text: describeUsersError(entry.reason),
  };
}

function rowErrorHtml(row, section) {
  if (!row.rowError || row.rowError.section !== section) return "";
  return `
        <p class="users-admin-error users-admin-row-error" role="alert" data-row-error="${esc(section)}">${esc(row.rowError.text)}</p>`;
}

// What the page says after a person's access was taken away and the server
// could not prove that everything they ran has stopped; "" when it could, or
// when the answer says nothing about it. `revocation` is that field of the
// answer: { stopped, keptSessions, retry }. `by`: "disable" or "suspend" (the
// Unix account link). The user is the person as the list knew them before.
function describeRevocation({ person, by, user, revocation }) {
  if (!revocation || typeof revocation !== "object") return "";
  const kept = revocation.keptSessions > 0 ? Number(revocation.keptSessions) : 0;
  if (revocation.stopped !== false && !kept) return "";
  const lost = by === "suspend" ? "can no longer open terminals" : "can no longer sign in";
  const left = kept
    ? `${kept} of their sessions could not be stopped and may still run.`
    : "DeckTerm could not prove that everything they ran has stopped.";
  let next = "Press Disable again to retry.";
  if (revocation.retry === "automatic") {
    next = "DeckTerm keeps trying.";
  } else if (by === "suspend" && !user?.disabled) {
    // A suspended link offers no Suspend. Disabling the person repeats the
    // stop; the owner cannot be disabled.
    next =
      user?.role === "owner"
        ? "Reactivate the link and press Suspend again to retry."
        : "Disable the person to stop everything they run.";
  }
  return `${person} ${lost}, but ${left} ${next}`;
}

function revocationWarningHtml(row, section) {
  if (!row.revocationWarning || row.revocationWarning.section !== section) return "";
  return `
        <p class="users-admin-error users-admin-row-error" role="alert"><span data-revocation-warning="${esc(section)}">${esc(row.revocationWarning.text)}</span>
          <button type="button" class="users-admin-btn small" data-user-action="dismiss-warning" data-user-id="${esc(row.id)}">Dismiss</button></p>`;
}

// ── Folders: what a person can do where, in words ──────────────────────────

// Folders from GET /api/foundation/status `roots` (owners and admins see
// every name and path). Only well-formed entries are kept.
function normalizeFolders(roots) {
  const pick = (value) =>
    typeof value === "string" && value.trim() ? value.trim() : "";
  return (Array.isArray(roots) ? roots : [])
    .filter((root) => root && typeof root === "object" && pick(root.id))
    .map((root) => ({
      id: pick(root.id),
      name: pick(root.name) || pick(root.path) || "a folder whose name is hidden",
      path: pick(root.path),
      active: root.active === true || root.status === "active",
    }));
}

// A person's folder grants (resourceType "root", capability root.use or
// terminal.create) grouped per folder, each with a sentence that says what
// the person can do there. Other grants stay in the advanced list only.
function buildFolderAccess(grants, folders) {
  const known = normalizeFolders(folders);
  const byRoot = new Map();
  for (const grant of Array.isArray(grants) ? grants : []) {
    if (!grant || grant.resourceType !== "root") continue;
    if (!FOLDER_CAPABILITIES.includes(grant.capability)) continue;
    if (!grant.resourceId || grant.resourceId === "*") continue;
    const entry = byRoot.get(grant.resourceId) || {
      rootId: grant.resourceId,
      canUse: false,
      canOpen: false,
      grantIds: [],
    };
    if (grant.capability === "root.use") entry.canUse = true;
    else entry.canOpen = true;
    if (grant.id) entry.grantIds.push(grant.id);
    byRoot.set(grant.resourceId, entry);
  }
  return [...byRoot.values()]
    .map((entry) => {
      const folder = known.find((f) => f.id === entry.rootId) || null;
      const name = folder ? folder.name : "a folder that is no longer registered";
      const complete = entry.canUse && entry.canOpen;
      let sentence = complete
        ? `Can open terminals in ${name}`
        : entry.canUse
          ? `Can use the files in ${name}, but cannot open terminals there`
          : `Cannot work in ${name} yet: the right to use the folder is missing`;
      if (folder && !folder.active) sentence += " (the folder is missing on the server)";
      return { ...entry, name, path: folder?.path || "", complete, sentence };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
}

// The folder part of a row: members get their folders in words, a Give form
// (the registered folders they do not fully have) and Take away; owners and
// administrators work in every folder through their role.
function folderRowView(user, managed, grants, folders) {
  if (user.role !== "member") {
    return {
      showFolders: false,
      folderSummary: `Can open terminals in every folder (${
        user.role === "owner" ? "owner" : "administrator"
      }).`,
      folderAccess: [],
      folderChoices: [],
      hasFolders: normalizeFolders(folders).length > 0,
    };
  }
  const access = buildFolderAccess(grants, folders);
  const complete = new Set(access.filter((a) => a.complete).map((a) => a.rootId));
  const known = normalizeFolders(folders);
  const choices = known.filter((f) => f.active && !complete.has(f.id));
  // "No folder yet" only when there is no folder line at all; with folders
  // that are only half given, one closing line says none of them is enough.
  let folderClosing = "";
  if (access.length && !complete.size) {
    folderClosing =
      managed && choices.length
        ? "Cannot open a terminal yet: none of these folders allows it. Choose one below and press Give folder."
        : "Cannot open a terminal yet: none of these folders allows it.";
  }
  return {
    showFolders: true,
    canManageFolders: managed,
    folderSummary: access.length ? "" : "No folder yet: this person cannot open a terminal.",
    folderClosing,
    folderAccess: access,
    folderChoices: choices,
    hasFolders: known.length > 0,
  };
}

// ── Unix account link (per-user isolation) ─────────────────────────────────

// One row of GET /api/os-mappings -> what the row shows. `undefined` means
// the links could not be read; null means "not linked".
function buildAccountView(mapping) {
  if (mapping === undefined) return { state: "unknown" };
  if (!mapping || typeof mapping !== "object") return { state: "none" };
  const osUsername = typeof mapping.osUsername === "string" ? mapping.osUsername : "";
  if (mapping.status !== "active") {
    const reason = typeof mapping.suspendReason === "string" ? mapping.suspendReason : "";
    let note = "Suspended: this person cannot open a terminal until you reactivate the link.";
    let selfNote = "Suspended: you cannot open a terminal until the link is reactivated.";
    if (reason === "os_mapping_deleting") {
      note = "A removal did not finish, so the link stays blocked. Press Remove link again.";
      selfNote = note;
    } else if (reason === "os_mapping_drift") {
      note = "Suspended because the account changed on the server since it was linked.";
      selfNote = note;
    } else if (reason.startsWith("ineligible:")) {
      note = `Suspended because the account no longer meets the rules. ${describeUsersError(reason)}`;
      selfNote = note;
    }
    return { state: "suspended", osUsername, note, selfNote };
  }
  const probe = mapping.probe && typeof mapping.probe === "object" ? mapping.probe : null;
  let warning = "";
  if (probe?.reason === "account_unchecked") {
    warning =
      "The server could not check this account just now. The link is unchanged; reload the list in a moment to check again.";
  } else if (probe?.drift) {
    warning =
      "The account has changed on the server since it was linked (it was removed, or its user or group number changed). DeckTerm suspends the link the next time it is used.";
  } else if (probe && probe.eligible === false) {
    warning = `This account no longer meets the rules: ${describeUsersError(
      `ineligible:${probe.reason || "unknown"}`,
    )}`;
  }
  return { state: "active", osUsername, warning };
}

// Top-level view model: { currentUser, users, grantsByUser } -> a render-ready
// structure. Pure — no DOM, no fetch. `grantsByUser` maps userId -> grant[].
// `signInMode` "oidc" (company sign-in, reported by the server) switches the
// invite form to adding a person by their Entra object ID.
function buildUsersView({
  currentUser,
  users,
  grantsByUser,
  signInMode,
  folders,
  isolation,
  mappingsByUser,
  rowErrors,
  revocationWarnings,
  stopping,
} = {}) {
  const list = Array.isArray(users) ? users : [];
  const isOwner = currentUser?.role === "owner";
  // Per-user isolation on (GET /api/foundation/status tells the owner only):
  // the owner links people to Unix accounts. Off, or anyone else: not shown.
  const showAccounts = isolation === true && isOwner;
  const known = normalizeFolders(folders);
  return {
    showAccounts,
    inviteFolderOptions: known.filter((f) => f.active),
    inviteShowAccount: showAccounts,
    isOwner,
    canInvite: Boolean(currentUser),
    inviteProvider: signInMode === "oidc" ? "oidc" : "cloudflare_access",
    // The admin role option is owner-only (plan §7): non-owner admins can
    // only invite members.
    inviteRoleOptions: isOwner ? ["member", "admin"] : ["member"],
    capabilityOptions: CAPABILITY_OPTIONS.slice(),
    rows: list.map((u) =>
      buildUserRowView(u, currentUser, grantsByUser?.[u.id], {
        folders: known,
        showAccounts,
        mappingsByUser,
        rowErrors,
        revocationWarnings,
        stopping,
      }),
    ),
  };
}

// Settings search on the Users tab: the rows whose name, e-mail address or
// role contain the query, in any case. An empty query keeps every row.
function filterUserRows(rows, query) {
  const list = Array.isArray(rows) ? rows : [];
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return list;
  return list.filter((row) =>
    [row?.displayName, row?.email, row?.role].some(
      (value) => typeof value === "string" && value.toLowerCase().includes(needle),
    ),
  );
}

// What the Settings search box says: on the Users tab it searches people
// and their sessions, everywhere else the settings.
function settingsSearchLabel(onUsersTab) {
  return onUsersTab ? "Search people and sessions" : "Search settings";
}

// ── Pure HTML renderers (DOM-free, unit-tested via string assertions) ───────

// Company sign-in (design 6.3): a person is added by their Entra object ID,
// a GUID. The server checks it again; this only refuses a typo before sending.
const OBJECT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function isObjectId(value) {
  return typeof value === "string" && OBJECT_ID_PATTERN.test(value.trim());
}

// The POST /api/users body for adding a person in company sign-in mode, or
// { ok: false, reason } when the object ID is missing or not a GUID. The
// issuer is never sent: the server uses its configured one.
function buildOidcInvitePayload(fields = {}) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const objectId = text(fields.objectId);
  if (!objectId) return { ok: false, reason: "object_id_required" };
  if (!isObjectId(objectId)) return { ok: false, reason: "object_id_invalid" };
  return {
    ok: true,
    payload: {
      provider: "oidc",
      objectId,
      email: text(fields.email) || undefined,
      displayName: text(fields.displayName) || undefined,
      role: text(fields.role) || "member",
    },
  };
}

// The longest ID from Cloudflare Access the server accepts
// (backend/services/access-subject.ts).
const ACCESS_SUBJECT_MAX_LENGTH = 128;
// One or more printable ASCII characters other than a space (0x21 to 0x7E),
// the server's rule.
const ACCESS_SUBJECT_PATTERN = /^[\x21-\x7e]+$/;

// The POST /api/users body for adding a person in Cloudflare Access mode, or
// { ok: false, reason } when the ID is missing, looks like a pasted e-mail
// (the page's own check; the server does not refuse an "@") or breaks the
// server's rule. The issuer is never sent: the server uses its configured
// team name.
function buildAccessInvitePayload(fields = {}) {
  const text = (value) => (typeof value === "string" ? value.trim() : "");
  const subject = text(fields.subject);
  if (!subject) return { ok: false, reason: "subject_required" };
  if (subject.includes("@")) return { ok: false, reason: "subject_is_email" };
  if (
    subject.length > ACCESS_SUBJECT_MAX_LENGTH ||
    !ACCESS_SUBJECT_PATTERN.test(subject)
  ) {
    return { ok: false, reason: "subject_invalid" };
  }
  return {
    ok: true,
    payload: {
      provider: "cloudflare_access",
      subject,
      email: text(fields.email) || undefined,
      displayName: text(fields.displayName) || undefined,
      role: text(fields.role) || "member",
    },
  };
}

function oidcInviteFormHtml(roleOptions, extras) {
  return `
    <form class="users-admin-invite" data-users-admin-form="invite" data-invite-provider="oidc">
      <h3 class="users-admin-section-title">Add a person</h3>
      <p class="users-admin-sessions-intro">Ask the person to sign in once: the page that says they are not invited shows their object ID with a Copy button. It is also in the Microsoft Entra admin center.</p>
      <div class="users-admin-invite-grid">
        <label class="users-admin-field users-admin-field-wide">Object ID
          <input type="text" name="objectId" class="users-admin-input" placeholder="00000000-0000-0000-0000-000000000000" autocomplete="off" spellcheck="false" required />
        </label>
        <label class="users-admin-field">Email
          <input type="email" name="email" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Display name
          <input type="text" name="displayName" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Role
          <select name="role" class="users-admin-input">${roleOptions}</select>
        </label>${extras.fields}
      </div>${extras.hint}
      <button type="submit" class="users-admin-btn primary">Add person</button>
    </form>`;
}

// Both add-a-person forms: give the new member a folder and, with per-user
// isolation on (owner only), link their Unix account in the same step.
function inviteExtrasHtml(model) {
  const folders = Array.isArray(model.inviteFolderOptions)
    ? model.inviteFolderOptions
    : [];
  let fields = "";
  if (folders.length) {
    fields += `
        <label class="users-admin-field">Folder
          <select name="rootId" class="users-admin-input">
            <option value="">No folder yet</option>${folders
              .map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`)
              .join("")}
          </select>
        </label>`;
  }
  if (model.inviteShowAccount) {
    fields += `
        <label class="users-admin-field">Unix account
          <input type="text" name="osUsername" class="users-admin-input" placeholder="account name (optional)" autocomplete="off" spellcheck="false" />
        </label>`;
  }
  if (!fields) return { fields: "", hint: "" };
  const hint = model.inviteShowAccount
    ? "A member can open terminals only in a folder you give them, and only once their Unix account is linked. You can also do both later from their row."
    : "A member can open terminals only in a folder you give them. You can also give one later from their row.";
  return {
    fields,
    hint: `
      <p class="users-admin-detail-text users-admin-invite-hint">${esc(hint)}</p>`,
  };
}

function inviteFormHtml(model) {
  if (!model.canInvite) return "";
  const roleOptions = model.inviteRoleOptions
    .map((r) => `<option value="${esc(r)}">${esc(r)}</option>`)
    .join("");
  const extras = inviteExtrasHtml(model);
  if (model.inviteProvider === "oidc") return oidcInviteFormHtml(roleOptions, extras);
  // Cloudflare Access: a person is added by the ID their Access token names
  // (its "sub"). The issuer is never sent: the server uses its configured
  // team name.
  return `
    <form class="users-admin-invite" data-users-admin-form="invite" data-invite-provider="cloudflare_access">
      <h3 class="users-admin-section-title">Add a person</h3>
      <div class="users-admin-invite-grid">
        <label class="users-admin-field users-admin-field-wide">ID from Cloudflare Access
          <input type="text" name="subject" class="users-admin-input" autocomplete="off" spellcheck="false" required />
        </label>
        <label class="users-admin-field">Email
          <input type="email" name="email" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Display name
          <input type="text" name="displayName" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Role
          <select name="role" class="users-admin-input">${roleOptions}</select>
        </label>${extras.fields}
      </div>
      <p class="users-admin-detail-text users-admin-invite-hint">The person sees this ID on the page DeckTerm shows them after they pass Cloudflare Access, with a Copy button.</p>${extras.hint}
      <button type="submit" class="users-admin-btn primary">Add person</button>
    </form>`;
}

function grantsSectionHtml(row) {
  const items = row.grants.length
    ? row.grants
        .map(
          (g) => `
      <li class="users-admin-grant-item" data-grant-id="${esc(g.id)}">
        <span class="users-admin-grant-label">${esc(g.capability)} &middot; ${esc(g.resourceType)}/${esc(g.resourceId)}</span>
        ${
          row.canManageGrants
            ? `<button type="button" class="users-admin-btn small danger" data-grant-action="revoke" data-grant-id="${esc(g.id)}" data-user-id="${esc(row.id)}">Revoke</button>`
            : ""
        }
      </li>`,
        )
        .join("")
    : '<li class="users-admin-empty">No scoped grants</li>';

  const addForm = row.canManageGrants
    ? `
    <form class="users-admin-grant-add" data-users-admin-form="grant-add" data-user-id="${esc(row.id)}">
      <select name="capability" class="users-admin-input small">
        ${CAPABILITY_OPTIONS.map((c) => `<option value="${esc(c)}">${esc(c)}</option>`).join("")}
      </select>
      <input type="text" name="resourceType" class="users-admin-input small" placeholder="resource type" required />
      <input type="text" name="resourceId" class="users-admin-input small" placeholder="resource id" required />
      <button type="submit" class="users-admin-btn small">Add grant</button>
    </form>`
    : "";

  return `
    <div class="users-admin-grants">
      <ul class="users-admin-grants-list">${items}</ul>
      ${addForm}
    </div>`;
}

// One of the row's buttons that take access away or give it back: `name` and
// `value` are its data attribute. While the server stops what the person runs,
// the pressed one says so and all of them are off.
function accessButtonHtml(row, name, value, label, { danger = false, title = "" } = {}) {
  const off = Boolean(row.stopping);
  return `<button type="button" class="users-admin-btn small${danger ? " danger" : ""}" ${name}="${value}" data-user-id="${esc(row.id)}"${title ? ` title="${esc(title)}"` : ""}${off ? " disabled" : ""}>${row.stopping === value ? "Stopping…" : label}</button>`;
}

function disableAgainHtml(row) {
  if (!row.showDisableAgain) return "";
  const what =
    resolveSharedModule("FeatureGuide", "./feature-guide")?.describeAction?.(
      "users-disable-again",
    ) || "";
  return accessButtonHtml(row, "data-user-action", "disable-again", "Disable again", {
    danger: true,
    title: what,
  });
}

function userRowHtml(row) {
  const reviewBadge = row.needsReview
    ? '<span class="users-admin-badge warn" data-testid="needs-review">Needs review</span>'
    : "";
  const roleCell = row.showRoleSelect
    ? `<select class="users-admin-input" data-user-action="role" data-user-id="${esc(row.id)}" name="role">
         ${row.roleOptions
           .map(
             (r) =>
               `<option value="${esc(r)}"${r === row.role ? " selected" : ""}>${esc(r)}</option>`,
           )
           .join("")}
       </select>`
    : `<span class="users-admin-role-badge users-admin-role-${esc(row.role)}">${esc(row.role)}</span>`;
  // While the review is open its three buttons are the only actions (its
  // own Disable included), so the row's Disable is not shown twice.
  const disableBtn = row.showDisableButton && !row.showReviewActions
    ? accessButtonHtml(
        row,
        "data-user-action",
        "toggle-disabled",
        row.disabled ? "Enable" : "Disable",
        { danger: !row.disabled },
      ) + disableAgainHtml(row)
    : "";
  const reviewButtons = row.showReviewActions
    ? `<div class="users-admin-review-actions">
         ${accessButtonHtml(row, "data-user-review-action", "keep_admin", "Keep admin")}
         ${accessButtonHtml(row, "data-user-review-action", "make_member", "Make member")}
         ${accessButtonHtml(row, "data-user-review-action", "disable", "Disable", { danger: true })}
       </div>`
    : "";
  const keptSessionsHtml = row.keptSessionsText
    ? `
        <p class="users-admin-detail-text users-admin-detail-warn">${esc(row.keptSessionsText)}</p>`
    : "";
  const identityLabel = row.email || row.displayName || row.id;
  // The name line only when it says something the e-mail does not: a person
  // whose display name is their e-mail (or empty) shows the e-mail once.
  const showName =
    row.displayName &&
    row.email &&
    row.displayName.trim().toLowerCase() !== row.email.trim().toLowerCase();

  return `
    <tr class="users-admin-row" data-user-row="${esc(row.id)}" data-user-role="${esc(row.role)}">
      <td data-label="User">
        <div class="users-admin-user-cell">
          <span class="users-admin-user-email" title="${esc(identityLabel)}">${esc(identityLabel)}</span>
          ${showName ? `<span class="users-admin-user-name">${esc(row.displayName)}</span>` : ""}
        </div>
      </td>
      <td class="users-admin-role-cell" data-label="Role"><div class="users-admin-cell-inline">${roleCell}${reviewBadge}</div></td>
      <td data-label="Status">${row.disabled ? '<span class="users-admin-badge danger">Disabled</span>' : '<span class="users-admin-badge ok">Active</span>'}</td>
      <td class="users-admin-count-cell" data-label="Live terminals">${row.liveTerminalCount}</td>
      <td class="users-admin-actions-cell" data-label="Actions"><div class="users-admin-cell-inline">${disableBtn}${reviewButtons}</div></td>
    </tr>
    <tr class="users-admin-grants-row" data-user-details="${esc(row.id)}">
      <td colspan="5">${keptSessionsHtml}${revocationWarningHtml(row, "row")}${rowErrorHtml(row, "row")}${accountSectionHtml(row)}${foldersSectionHtml(row)}
        <details class="users-admin-advanced"${row.rowError?.section === "grants" ? " open" : ""}>
          <summary>Individual permissions (advanced)</summary>
          ${grantsSectionHtml(row)}${rowErrorHtml(row, "grants")}
        </details>
      </td>
    </tr>`;
}

// "Folders": what the person can do where, in words, with Give folder and
// Take away for a member the signed-in person may manage.
function foldersSectionHtml(row) {
  if (!row.showFolders) {
    return `
      <div class="users-admin-detail users-admin-folders" data-user-folders="${esc(row.id)}">
        <p class="users-admin-detail-title">Folders</p>
        <p class="users-admin-detail-text">${esc(row.folderSummary || "")}</p>
      </div>`;
  }
  const items = row.folderAccess
    .map(
      (a) => `
          <li class="users-admin-grant-item" data-folder-id="${esc(a.rootId)}">
            <span class="users-admin-grant-label"${a.path ? ` title="${esc(a.path)}"` : ""}>${esc(a.sentence)}</span>${
              row.canManageFolders
                ? `<button type="button" class="users-admin-btn small danger" data-folder-action="take" data-user-id="${esc(row.id)}" data-root-id="${esc(a.rootId)}">Take away</button>`
                : ""
            }
          </li>`,
    )
    .join("");
  const list = items
    ? `
        <ul class="users-admin-grants-list users-admin-folder-list">${items}
        </ul>`
    : "";
  const summary = row.folderSummary
    ? `
        <p class="users-admin-detail-text">${esc(row.folderSummary)}</p>`
    : "";
  let give = "";
  if (row.canManageFolders) {
    if (row.folderChoices.length) {
      give = `
        <form class="users-admin-grant-add" data-users-admin-form="folder-give" data-user-id="${esc(row.id)}">
          <select name="rootId" class="users-admin-input small" aria-label="Folder to give">${row.folderChoices
            .map((f) => `<option value="${esc(f.id)}">${esc(f.name)}</option>`)
            .join("")}
          </select>
          <button type="submit" class="users-admin-btn small">Give folder</button>
        </form>`;
    } else {
      give = `
        <p class="users-admin-detail-text">${
          row.hasFolders
            ? "Every registered folder is already given."
            : "This server has no registered folders yet."
        }</p>`;
    }
  }
  const closing = row.folderClosing
    ? `
        <p class="users-admin-detail-text">${esc(row.folderClosing)}</p>`
    : "";
  return `
      <div class="users-admin-detail users-admin-folders" data-user-folders="${esc(row.id)}">
        <p class="users-admin-detail-title">Folders</p>${summary}${list}${closing}${give}${rowErrorHtml(row, "folders")}
      </div>`;
}

// "Unix account" (per-user isolation on, owner only): linked or not, with
// Link, Suspend, Reactivate and Remove link.
function accountSectionHtml(row) {
  const account = row.account;
  if (!account) return "";
  const id = esc(row.id);
  const button = (action, label, danger = false) =>
    accessButtonHtml(row, "data-account-action", action, label, { danger });
  let body = "";
  if (account.state === "unknown") {
    body = `
        <p class="users-admin-detail-text">The link could not be read. Reload the list to try again.</p>`;
  } else if (account.state === "none") {
    body = `
        <p class="users-admin-detail-text">${
          row.isSelf
            ? "Not linked. You cannot open a terminal until your Unix account is linked."
            : "Not linked. This person cannot open a terminal until you link their Unix account."
        }</p>
        <form class="users-admin-grant-add" data-users-admin-form="account-link" data-user-id="${id}">
          <input type="text" name="osUsername" class="users-admin-input small" placeholder="Unix account name" aria-label="Unix account name" autocomplete="off" spellcheck="false" required />
          <button type="submit" class="users-admin-btn small">Link</button>
        </form>`;
  } else {
    const active = account.state === "active";
    const badge = active
      ? '<span class="users-admin-badge ok">Active</span>'
      : '<span class="users-admin-badge warn">Suspended</span>';
    const note = active ? account.warning : row.isSelf ? account.selfNote || account.note : account.note;
    body = `
        <p class="users-admin-detail-text">Linked to <strong>${esc(account.osUsername)}</strong> ${badge}</p>${
          note
            ? `
        <p class="users-admin-detail-text users-admin-detail-warn">${esc(note)}</p>`
            : ""
        }
        <div class="users-admin-detail-actions">${
          active ? button("suspend", "Suspend") : button("reactivate", "Reactivate")
        }${button("remove", "Remove link", true)}</div>`;
  }
  return `
      <div class="users-admin-detail users-admin-account" data-user-account="${id}">
        <p class="users-admin-detail-title">Unix account</p>${body}${revocationWarningHtml(row, "account")}${rowErrorHtml(row, "account")}
      </div>`;
}

// Refusals a person cannot act on from the reason code alone get a sentence.
// team_requires_isolation: slice I1 of the isolation plan (M2).
const ERROR_SENTENCES = {
  team_requires_isolation:
    "This server keeps everyone under one Unix account, so it does not add more people. The administrator can switch on per-user isolation, or declare a trusted team (DECKTERM_TRUSTED_TEAM=1).",
  object_id_required:
    "Enter the person's object ID: a GUID such as 1111aaaa-2222-4333-8444-55555555cafe.",
  object_id_invalid:
    "That is not an object ID. An object ID is a GUID such as 1111aaaa-2222-4333-8444-55555555cafe; copy it from the person's 'not invited' page.",
  // Adding a person in Cloudflare Access mode (POST /api/users).
  subject_required: "Enter the person's ID.",
  subject_invalid:
    "That is not an ID from Cloudflare Access. The ID is one word of at most 128 characters, without spaces; copy it from the person's 'You do not have a DeckTerm account yet' card.",
  subject_is_email:
    "That is an e-mail address, not the ID. DeckTerm recognises a person by the ID on their 'You do not have a DeckTerm account yet' card; ask them to copy it from there.",
  issuer_not_configured:
    "This server has no Cloudflare Access team name set (CF_ACCESS_TEAM_NAME), so it cannot add people. An administrator of the server sets it in the settings file and restarts DeckTerm.",
  issuer_mismatch:
    "The request named another Cloudflare Access team than this server uses. Reload the page and try again.",
  provider_not_supported:
    "This server does not add people this way. Reload the page and try again.",
};

// A refusal code (or a sentence) -> the sentence the panel shows. The
// panel's own codes first, then the shared refusal sentences
// (web/access-denied.js), then a bare HTTP failure; anything else is
// already a sentence.
function describeUsersError(error) {
  if (!error) return "";
  const code = String(error);
  if (Object.hasOwn(ERROR_SENTENCES, code)) return ERROR_SENTENCES[code];
  const denial = resolveSharedModule(
    "AccessDenied",
    "./access-denied",
  )?.describeAccessDenied?.({ reason: code });
  if (denial?.text) return denial.text;
  const http = code.match(/^request_failed_(\d+)$/);
  if (http) return `The server could not do it (HTTP ${http[1]}). Try again.`;
  // A code nobody explained yet is never shown as it is.
  if (isUsersErrorCode(code)) return UNKNOWN_REFUSAL_SENTENCE;
  return code;
}

const UNKNOWN_REFUSAL_SENTENCE =
  "The server did not do it. Try again; if it keeps happening, tell the DeckTerm owner.";

// A machine code ("reactivate_refused", "ineligible:x"), not a sentence.
function isUsersErrorCode(value) {
  return /^[a-z][a-z0-9]*([_:.-][a-z0-9]+)+$/.test(String(value || "").trim());
}

// Adding a person runs up to three steps: add, give the folder, link the
// Unix account. The person stays added when a later step fails; the panel
// then says which step did not happen and how to do it from their row.
// Pure: returns the toast and, when a step failed, the panel's note.
function describeInviteOutcome({
  person,
  folderName = "",
  osUsername = "",
  wantsFolder = false,
  wantsAccount = false,
  accountsShown = false,
  isAdminRole = false,
  failures = [],
} = {}) {
  const who = person || "The person";
  const failed = (step) => failures.find((f) => f.step === step) || null;
  const folderFailure = failed("folder");
  const accountFailure = failed("account");
  if (folderFailure || accountFailure) {
    const parts = [`${who} was added.`];
    if (folderFailure) {
      parts.push(
        `The folder ${folderName || "you chose"} was not given: ${describeUsersError(
          folderFailure.reason,
        )} To give it, choose the folder under Folders in their row below and press Give folder.`,
      );
    }
    if (accountFailure) {
      parts.push(
        `The Unix account ${osUsername} was not linked: ${describeUsersError(
          accountFailure.reason,
        )} To link it, enter the account name under Unix account in their row below and press Link.`,
      );
    }
    return {
      note: parts.join(" "),
      toast: {
        key: "users-admin-added",
        kind: "warning",
        title: "Person added, not everything was done",
        body: "The note at the top of Users says which step did not happen and how to do it from their row.",
      },
    };
  }
  let body = `${who} was added.`;
  if (wantsFolder && isAdminRole) {
    body += " Administrators can work in every folder, so no folder was given.";
  } else if (wantsFolder) {
    body += ` They can open terminals in ${folderName}.`;
  } else if (!isAdminRole) {
    body += " They cannot open a terminal until you give them a folder.";
  }
  if (wantsAccount) body += ` Linked to the Unix account ${osUsername}.`;
  else if (accountsShown) {
    body += " Link their Unix account from their row before they open a terminal.";
  }
  return {
    note: null,
    toast: { key: "users-admin-added", kind: "success", title: "Person added", body },
  };
}

// Top-level panel renderer: view model (from buildUsersView) + transient
// loading/error state -> a full HTML string for the panel. Pure/DOM-free.
function usersAdminHtml(model, state = {}) {
  const errorHtml = state.error
    ? `<p class="users-admin-error" role="alert">${esc(
        describeUsersError(state.error),
      )}</p>`
    : "";
  const intros =
    resolveSharedModule("FeatureGuide", "./feature-guide")?.PANEL_INTROS || {};
  const intro = (model.showAccounts ? intros["users-isolation"] : intros.users) || "";
  const introHtml = intro
    ? `<p class="users-admin-sessions-intro users-admin-intro">${esc(intro)}</p>`
    : "";
  const loadingHtml = state.loading
    ? '<p class="users-admin-loading">Loading&hellip;</p>'
    : "";
  const rowsHtml = model.rows.length
    ? model.rows.map(userRowHtml).join("")
    : `<tr><td colspan="5" class="users-admin-empty">${
        state.searching ? "No users match your search." : "No users"
      }</td></tr>`;

  return `
    ${introHtml}
    ${errorHtml}
    ${inviteFormHtml(model)}
    ${loadingHtml}
    <table class="users-admin-table">
      <thead>
        <tr><th>User</th><th>Role</th><th>Status</th><th>Live terminals</th><th>Actions</th></tr>
      </thead>
      <tbody>${rowsHtml}</tbody>
    </table>`;
}

// ── Sessions list: an administrator sees and ends (pure parts) ─────────────
//
// docs/plans/2026-12-12-admin-see-and-end-design.md sections 4 and 7. One row
// per running session from GET /api/admin/sessions (metadata only: person,
// start, agent, status, someone attached, the allowed root's name, and whether
// a terminal in the server belongs to it). The only
// action is End, behind a confirmation that names the person. There is no
// Open and no Attach: the server refuses both on another person's terminal.
// Unlike the users table, this list is built with DOM calls and textContent,
// so no value from the server is ever parsed as HTML.

const SESSION_STATUS_LABELS = {
  working: "Working",
  "needs-you": "Needs you",
  idle: "Idle",
};

const SESSION_COLUMNS = [
  "Person",
  "Started",
  "Agent",
  "Status",
  "Attached",
  "Folder",
  "Actions",
];

const MINUTE_MS = 60_000;

// "2 h 5 min ago" from two epoch-millisecond times; whole units only.
function formatSessionAge(startedAt, now) {
  const start = Number(startedAt);
  const at = Number(now);
  if (!Number.isFinite(start) || start <= 0 || !Number.isFinite(at)) return "";
  const minutes = Math.floor(Math.max(0, at - start) / MINUTE_MS);
  if (minutes < 1) return "less than a minute ago";
  if (minutes < 60) return `${minutes} min ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) {
    const rest = minutes % 60;
    return rest ? `${hours} h ${rest} min ago` : `${hours} h ago`;
  }
  const days = Math.floor(hours / 24);
  const restHours = hours % 24;
  return restHours ? `${days} d ${restHours} h ago` : `${days} d ago`;
}

function sessionPersonLabel(session) {
  const pick = (value) =>
    typeof value === "string" && value.trim() ? value.trim() : "";
  return (
    pick(session?.displayName) ||
    pick(session?.email) ||
    pick(session?.userId) ||
    "Unknown person"
  );
}

// Settings search on the Users tab, for the sessions list: the sessions
// whose person (as the row shows them), e-mail address or folder contain
// the query, in any case. An empty query keeps every session.
function filterAdminSessions(sessions, query) {
  const list = Array.isArray(sessions) ? sessions : [];
  const needle = String(query ?? "").trim().toLowerCase();
  if (!needle) return list;
  return list.filter(
    (s) =>
      s &&
      typeof s === "object" &&
      [sessionPersonLabel(s), s.email, s.folder].some(
        (value) =>
          typeof value === "string" && value.toLowerCase().includes(needle),
      ),
  );
}

// The design's wording. Ending your own session also clears its agent
// Resume data (only another person's end keeps it), so that confirmation
// promises no resume.
function sessionEndConfirmText(person, isOwn) {
  if (isOwn) return "End your own session? Its program stops.";
  return `End this session of ${person}? Their program stops; they can resume an agent conversation later.`;
}

// Sessions from the API -> render-ready rows. Pure: no DOM, no fetch. Reads
// only the allow-listed fields; anything else on a session is ignored.
// Sorted by person, then oldest first.
function buildSessionRows(sessions, { currentUserId = null, now = Date.now() } = {}) {
  const list = Array.isArray(sessions) ? sessions : [];
  const rows = list
    .filter((s) => s && typeof s === "object" && s.id)
    .map((s) => {
      const person = sessionPersonLabel(s);
      const isOwn = Boolean(currentUserId) && s.userId === currentUserId;
      const statusKind = Object.hasOwn(SESSION_STATUS_LABELS, s.status)
        ? s.status
        : null;
      const startedAt = Number(s.startedAt) || 0;
      // It runs, but no terminal in the server belongs to it, so its state is
      // not known. End works on it like on any other.
      const connected = s.connected !== false;
      return {
        id: String(s.id),
        person,
        isOwn,
        startedAt,
        since: formatSessionAge(startedAt, now),
        agent:
          typeof s.agentName === "string" && s.agentName ? s.agentName : "None",
        status: !connected
          ? "Not connected"
          : statusKind
            ? SESSION_STATUS_LABELS[statusKind]
            : "",
        // "Not connected" has the quiet look of an idle one.
        statusKind: connected ? statusKind : "idle",
        attached: s.attached === true ? "Yes" : "No",
        folder: typeof s.folder === "string" ? s.folder : "",
        actions: [
          {
            kind: "end",
            label: "End",
            confirmText: sessionEndConfirmText(person, isOwn),
          },
        ],
      };
    });
  rows.sort(
    (a, b) =>
      a.person.localeCompare(b.person) || a.startedAt - b.startedAt,
  );
  return rows;
}

// What the sessions section says when loading or ending fails: `failure` is
// a code, a sentence, or the refusal of an End as { reason, detail, message },
// whose sentence can depend on all three. With per-user isolation on, a stop
// without proof has one more way out, which reaches every program of the
// person; a cause with a sentence of its own already says what to do.
function sessionErrorText(failure, { isolation = false } = {}) {
  if (!failure) return "";
  const refusal = typeof failure === "object" ? failure : { reason: failure };
  const error = refusal.reason;
  if (error === "session_gone") return "This session has already ended.";
  const describe = resolveSharedModule(
    "AccessDenied",
    "./access-denied",
  )?.describeAccessDenied;
  const denial = describe?.(refusal);
  if (
    isolation &&
    denial?.text &&
    error === "session_stop_failed" &&
    denial.text === describe({ reason: error }).text
  ) {
    return `${denial.text} If it keeps failing, disable the person or suspend their Unix account link; that stops everything they run through DeckTerm.`;
  }
  if (denial?.text) return denial.text;
  if (Object.hasOwn(ERROR_SENTENCES, error)) return ERROR_SENTENCES[error];
  // A code (or "request_failed_403") is never shown as it is.
  if (isUsersErrorCode(error)) return "Could not load or end the session. Try again.";
  return `Could not load or end the session: ${error}`;
}

// ── Sessions list: DOM renderer (text nodes only) ──────────────────────────
//
// rows from buildSessionRows; state: { loading, error, isolation,
// confirmingId, endingId }. Returns one <section> element. Every value goes in through
// textContent or a data attribute, never through innerHTML.
function renderSessionsSection(doc, rows, state = {}) {
  const el = (tag, className, text) => {
    const node = doc.createElement(tag);
    if (className) node.className = className;
    if (text !== undefined) node.textContent = text;
    return node;
  };
  const button = (label, action, sessionId, extraClass = "") => {
    const node = el(
      "button",
      `users-admin-btn users-admin-session-btn${extraClass ? ` ${extraClass}` : ""}`,
      label,
    );
    node.type = "button";
    node.dataset.sessionAction = action;
    if (sessionId) node.dataset.sessionId = sessionId;
    return node;
  };

  const section = el("section", "users-admin-sessions");
  section.setAttribute("aria-labelledby", "users-admin-sessions-title");

  const header = el("div", "users-admin-sessions-header");
  const title = el("h3", "users-admin-section-title", "Sessions");
  title.id = "users-admin-sessions-title";
  header.appendChild(title);
  const refreshBtn = button(
    state.loading ? "Refreshing…" : "Refresh",
    "refresh",
    null,
    "small",
  );
  if (state.loading) refreshBtn.disabled = true;
  header.appendChild(refreshBtn);
  section.appendChild(header);

  section.appendChild(
    el(
      "p",
      "users-admin-sessions-intro",
      "Everyone's live sessions. You can end a session; you cannot open another person's session or type into it.",
    ),
  );

  if (state.error) {
    const alert = el(
      "p",
      "users-admin-error",
      sessionErrorText(state.error, { isolation: state.isolation }),
    );
    alert.setAttribute("role", "alert");
    section.appendChild(alert);
  }

  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    section.appendChild(
      el(
        "p",
        "users-admin-empty users-admin-sessions-empty",
        state.loading
          ? "Loading…"
          : state.searching
            ? "No sessions match your search."
            : "No sessions are running.",
      ),
    );
    return section;
  }

  const table = el("table", "users-admin-table users-admin-sessions-table");
  const thead = el("thead");
  const headRow = el("tr");
  for (const column of SESSION_COLUMNS) headRow.appendChild(el("th", "", column));
  thead.appendChild(headRow);
  table.appendChild(thead);

  const tbody = el("tbody");
  for (const row of list) {
    const tr = el("tr", "users-admin-row users-admin-session-row");
    tr.dataset.sessionRow = row.id;
    const cell = (label, className = "") => {
      const td = el("td", className);
      td.dataset.label = label;
      tr.appendChild(td);
      return td;
    };

    const personCell = cell("Person", "users-admin-session-person");
    const personBox = el("div", "users-admin-user-cell");
    personBox.appendChild(el("span", "users-admin-user-email", row.person));
    if (row.isOwn) {
      personBox.appendChild(el("span", "users-admin-user-name", "You"));
    }
    personCell.appendChild(personBox);
    cell("Started").textContent = row.since;
    cell("Agent").textContent = row.agent;
    const statusCell = cell("Status");
    if (row.status) {
      statusCell.appendChild(
        el(
          "span",
          `users-admin-badge users-admin-session-status ${row.statusKind}`,
          row.status,
        ),
      );
    } else {
      statusCell.textContent = "—";
    }
    cell("Attached").textContent = row.attached;
    cell("Folder").textContent = row.folder || "—";

    const actionsCell = cell("Actions", "users-admin-session-actions");
    for (const action of row.actions) {
      if (action.kind !== "end") continue;
      const end = button(action.label, "end", row.id, "danger");
      end.setAttribute("aria-label", `${action.label}: session of ${row.person}`);
      if (state.endingId === row.id || state.confirmingId === row.id) {
        end.disabled = true;
      }
      actionsCell.appendChild(end);
    }
    tbody.appendChild(tr);

    if (state.confirmingId === row.id) {
      const confirmRow = el("tr", "users-admin-session-confirm-row");
      const td = el("td");
      td.colSpan = SESSION_COLUMNS.length;
      const box = el("div", "users-admin-session-confirm");
      box.setAttribute("role", "alertdialog");
      box.setAttribute("aria-label", "Confirm ending the session");
      const endAction = row.actions.find((a) => a.kind === "end");
      box.appendChild(
        el("p", "users-admin-session-confirm-text", endAction?.confirmText || ""),
      );
      const buttons = el("div", "users-admin-session-confirm-actions");
      const confirm = button(
        state.endingId === row.id ? "Ending…" : "End session",
        "confirm-end",
        row.id,
        "danger",
      );
      if (state.endingId === row.id) confirm.disabled = true;
      buttons.appendChild(confirm);
      buttons.appendChild(button("Cancel", "cancel", row.id));
      box.appendChild(buttons);
      td.appendChild(box);
      confirmRow.appendChild(td);
      tbody.appendChild(confirmRow);
    }
  }
  table.appendChild(tbody);
  section.appendChild(table);
  return section;
}

// ── Thin API client (fetch wrappers over the seven S3 endpoints) ────────────
//
// Every wrapper surfaces the server's `reason` field on failure (thrown as
// `.reason` on the Error) so the controller can show an actionable message.
// None of these ever include the acting user's identity — targets are always
// ids read from already-rendered data; the actor is resolved server-side.

async function apiRequest(fetchImpl, path, options = {}) {
  const fn =
    fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
  if (!fn) throw new Error("fetch_unavailable");
  const hasBody = options.body !== undefined;
  const res = await fn(path, {
    method: options.method || "GET",
    headers: hasBody ? { "Content-Type": "application/json" } : undefined,
    body: hasBody ? JSON.stringify(options.body) : undefined,
  });
  let body = null;
  try {
    body = await res.json();
  } catch {
    body = null;
  }
  if (!res.ok) {
    const reason = (body && (body.reason || body.error)) || null;
    const err = new Error(reason || `request_failed_${res.status}`);
    err.reason = reason;
    err.status = res.status;
    err.body = body;
    throw err;
  }
  return body;
}

function listUsers(fetchImpl) {
  return apiRequest(fetchImpl, "/api/users");
}

function inviteUser(fetchImpl, payload) {
  return apiRequest(fetchImpl, "/api/users", { method: "POST", body: payload });
}

function updateUser(fetchImpl, userId, payload) {
  return apiRequest(fetchImpl, `/api/users/${encodeURIComponent(userId)}`, {
    method: "PATCH",
    body: payload,
  });
}

function reviewUser(fetchImpl, userId, decision) {
  return apiRequest(
    fetchImpl,
    `/api/users/${encodeURIComponent(userId)}/review`,
    { method: "POST", body: { decision } },
  );
}

function listGrants(fetchImpl, userId) {
  return apiRequest(
    fetchImpl,
    userId ? `/api/grants?userId=${encodeURIComponent(userId)}` : "/api/grants",
  );
}

function createGrant(fetchImpl, payload) {
  return apiRequest(fetchImpl, "/api/grants", {
    method: "POST",
    body: payload,
  });
}

function revokeGrant(fetchImpl, grantId) {
  return apiRequest(fetchImpl, `/api/grants/${encodeURIComponent(grantId)}`, {
    method: "DELETE",
  });
}

// Settings, Users: the folders and whether per-user isolation is on (the
// owner's answer only carries `isolation`), and the Unix account links
// (owner only on the server).
function loadFoundationStatus(fetchImpl) {
  return apiRequest(fetchImpl, "/api/foundation/status");
}

function listOsMappings(fetchImpl) {
  return apiRequest(fetchImpl, "/api/os-mappings");
}

function linkOsAccount(fetchImpl, payload) {
  return apiRequest(fetchImpl, "/api/os-mappings", {
    method: "POST",
    body: payload,
  });
}

function suspendOsAccount(fetchImpl, userId) {
  return apiRequest(
    fetchImpl,
    `/api/os-mappings/${encodeURIComponent(userId)}/suspend`,
    { method: "POST", body: {} },
  );
}

function reactivateOsAccount(fetchImpl, userId) {
  return apiRequest(
    fetchImpl,
    `/api/os-mappings/${encodeURIComponent(userId)}/reactivate`,
    { method: "POST", body: {} },
  );
}

function unlinkOsAccount(fetchImpl, userId) {
  return apiRequest(
    fetchImpl,
    `/api/os-mappings/${encodeURIComponent(userId)}`,
    { method: "DELETE" },
  );
}

// Admin see-and-end: the session list (metadata only) and End.
function listAdminSessions(fetchImpl) {
  return apiRequest(fetchImpl, "/api/admin/sessions");
}

function endSession(fetchImpl, sessionId) {
  return apiRequest(
    fetchImpl,
    `/api/terminals/${encodeURIComponent(sessionId)}`,
    { method: "DELETE" },
  );
}

// ── DOM controller (browser-only) ────────────────────────────────────────────
//
// Options:
//   document        the DOM document (defaults to global document)
//   fetchImpl       fetch function (defaults to window.fetch)
//   getCurrentUser  () => { id, role, disabled } | null — the resolved actor
class UsersAdminController {
  constructor(options = {}) {
    this.doc =
      options.document || (typeof document !== "undefined" ? document : null);
    this.fetchImpl =
      options.fetchImpl ||
      (typeof fetch === "function" ? fetch.bind(globalThis) : null);
    this.getCurrentUserFn =
      typeof options.getCurrentUser === "function"
        ? options.getCurrentUser
        : () => options.currentUser || null;
    // "oidc" when the server reports company sign-in, else null.
    this.getSignInModeFn =
      typeof options.getSignInMode === "function"
        ? options.getSignInMode
        : () => options.signInMode || null;

    // Transient notices go through the shared toast service.
    this.toastImpl = options.toast || null;

    this.root = null;
    this.container = null;
    this.users = [];
    this.grantsByUser = {};
    // From GET /api/foundation/status (refreshed with the users): the
    // registered folders and, for the owner, whether isolation is on.
    this.folders = [];
    this.isolation = false;
    // userId -> mapping (GET /api/os-mappings); null when it could not be read.
    this.mappingsByUser = {};
    // userId -> { section, reason }: a refused action pressed in that row,
    // shown in the row; cleared by the row's next action or a refresh.
    this.rowErrors = {};
    // userId -> { section, by, text, keptSessions }: what may still run after a
    // person's access was taken away. Unlike a refusal it outlives a refresh:
    // it goes when it is dismissed, when a later action settles it, or when it
    // named kept sessions and the list says that the person has none left.
    this.revocationWarnings = {};
    // userId -> the button pressed in that row (its data attribute's value)
    // while the server stops what the person runs.
    this.stopping = {};
    this.loading = false;
    this.error = null;
    this._bound = false;
    // The Settings search text; it filters the users table without loading.
    this.filter = "";

    // Sessions list (admin see-and-end): its own host inside the panel, so
    // the users table's innerHTML render never touches it.
    this.usersEl = null;
    this.sessionsEl = null;
    this.sessions = [];
    this.sessionsLoading = false;
    this.sessionsError = null;
    this.confirmingSessionId = null;
    this.endingSessionId = null;
    this._focusSessionControl = null;
  }

  get currentUser() {
    return this.getCurrentUserFn();
  }

  get signInMode() {
    return this.getSignInModeFn();
  }

  get toastService() {
    return (
      this.toastImpl ||
      (typeof window !== "undefined" ? window.ToastService || null : null)
    );
  }

  showToast(options) {
    if (options) this.toastService?.show?.(options);
  }

  // Whether this page may manage Unix account links: the owner, with per-user
  // isolation on. The server checks it again.
  get managesAccounts() {
    return this.isolation === true && this.currentUser?.role === "owner";
  }

  personLabel(userId) {
    const user = this.users.find((u) => u.id === userId);
    const pick = (value) =>
      typeof value === "string" && value.trim() ? value.trim() : "";
    return pick(user?.displayName) || pick(user?.email) || "This person";
  }

  folderLabel(rootId) {
    const folder = normalizeFolders(this.folders).find((f) => f.id === rootId);
    return folder ? folder.name : "the folder";
  }

  async loadMappings() {
    if (!this.managesAccounts) return {};
    try {
      const res = await listOsMappings(this.fetchImpl);
      const byUser = {};
      for (const mapping of Array.isArray(res?.mappings) ? res.mappings : []) {
        if (mapping && typeof mapping.userId === "string") {
          byUser[mapping.userId] = mapping;
        }
      }
      return byUser;
    } catch {
      return null;
    }
  }

  // ── Lifecycle ──────────────────────────────────────────────────────────────

  mount(container) {
    if (!container || !this.doc) return;
    this.container = container;
    if (!this.root) {
      this.root = this.doc.createElement("div");
      this.root.className = "users-admin-panel";
      this.usersEl = this.doc.createElement("div");
      this.usersEl.className = "users-admin-users";
      this.sessionsEl = this.doc.createElement("div");
      this.sessionsEl.className = "users-admin-sessions-host";
      this.root.appendChild(this.usersEl);
      this.root.appendChild(this.sessionsEl);
    }
    if (this.root.parentElement !== container) {
      container.appendChild(this.root);
    }
    if (!this._bound) {
      this.bindEvents();
      this._bound = true;
    }
    this.render();
    void this.refresh();
    void this.refreshSessions();
  }

  unmount() {
    if (this.root && this.root.parentElement) {
      this.root.parentElement.removeChild(this.root);
    }
    this.root = null;
    this.usersEl = null;
    this.sessionsEl = null;
    this.container = null;
    this._bound = false;
  }

  // ── Data ────────────────────────────────────────────────────────────────────

  async refresh() {
    this.loading = true;
    this.error = null;
    this.render();
    try {
      const [usersRes, status] = await Promise.all([
        listUsers(this.fetchImpl),
        loadFoundationStatus(this.fetchImpl).catch(() => null),
      ]);
      this.folders = Array.isArray(status?.roots) ? status.roots : [];
      this.isolation = status?.isolation?.enabled === true;
      const users = Array.isArray(usersRes?.users) ? usersRes.users : [];
      const grantsByUser = {};
      await Promise.all(
        users.map(async (u) => {
          try {
            const g = await listGrants(this.fetchImpl, u.id);
            grantsByUser[u.id] = Array.isArray(g?.grants) ? g.grants : [];
          } catch {
            grantsByUser[u.id] = [];
          }
        }),
      );
      this.users = users;
      this.dropEndedWarnings();
      this.grantsByUser = grantsByUser;
      this.mappingsByUser = await this.loadMappings();
      this.rowErrors = {};
    } catch (err) {
      this.error = err?.reason || err?.message || "load_failed";
    } finally {
      this.loading = false;
      this.render();
    }
  }

  // A warning that named kept sessions is over once the list just read counts
  // no running session of that person. One that named none stays: no list can
  // show that what it says is over.
  dropEndedWarnings() {
    for (const user of this.users) {
      const warning = this.revocationWarnings[user.id];
      if (warning?.keptSessions > 0 && user.activeSessionCount === 0) {
        delete this.revocationWarnings[user.id];
      }
    }
  }

  async refreshSessions() {
    this.sessionsLoading = true;
    this.sessionsError = null;
    this.renderSessions();
    try {
      const res = await listAdminSessions(this.fetchImpl);
      this.sessions = Array.isArray(res?.sessions) ? res.sessions : [];
      if (
        this.confirmingSessionId &&
        !this.sessions.some((s) => s?.id === this.confirmingSessionId)
      ) {
        this.confirmingSessionId = null;
      }
    } catch (err) {
      this.sessionsError = err?.reason || err?.message || "load_failed";
    } finally {
      this.sessionsLoading = false;
      this.renderSessions();
    }
  }

  // End after the confirmation: DELETE /api/terminals/:id, one toast, then
  // the list (and the users table's live counts) are fetched again.
  async endSessionConfirmed(sessionId) {
    if (!sessionId || this.endingSessionId) return;
    const row = buildSessionRows(this.sessions, {
      currentUserId: this.currentUser?.id || null,
    }).find((r) => r.id === sessionId);
    this.endingSessionId = sessionId;
    this.sessionsError = null;
    this.renderSessions();
    try {
      const result = await endSession(this.fetchImpl, sessionId);
      this.confirmingSessionId = null;
      this.showToast(
        result?.sessionKept === true
          ? {
              key: "admin-session-ended",
              kind: "info",
              title: "Terminal closed",
              body: "Its session is still open in another view.",
            }
          : {
              key: "admin-session-ended",
              kind: "success",
              title: "Session ended",
              body: row?.isOwn
                ? "Your session has ended."
                : `The session of ${row?.person || "this person"} has ended.`,
            },
      );
    } catch (err) {
      this.confirmingSessionId = null;
      this.sessionsError =
        err?.status === 404
          ? "session_gone"
          : err?.reason
            ? {
                reason: err.reason,
                detail: err.body?.detail,
                message: err.body?.message,
              }
            : err?.message || "end_failed";
    } finally {
      this.endingSessionId = null;
    }
    const failure = this.sessionsError;
    await Promise.all([this.refreshSessions(), this.refresh()]);
    // refreshSessions clears the error it did not cause; keep the End one.
    if (failure && !this.sessionsError) {
      this.sessionsError = failure;
      this.renderSessions();
    }
  }

  // Runs a mutation, re-fetches on success, and surfaces `.reason` on failure
  // without throwing into the caller (event handlers never throw).
  // `notice` (optional): the success toast, or a function of the answer
  // that returns it. `refreshOnFailure`: an action of several requests
  // re-reads the list on failure too, so the rows show what did happen.
  // `userId` + `section`: the action was pressed in that person's row, so a
  // refusal is shown there (not in the note at the top of the panel).
  async runAction(
    fn,
    notice = null,
    { refreshOnFailure = false, userId = null, section = "row" } = {},
  ) {
    this.error = null;
    if (userId) delete this.rowErrors[userId];
    let result;
    try {
      result = await fn();
    } catch (err) {
      const reason = err?.reason || err?.message || "action_failed";
      if (refreshOnFailure) await this.refresh();
      if (userId) this.rowErrors[userId] = { section, reason };
      else this.error = reason;
      this.render();
      return false;
    }
    await this.refresh();
    this.showToast(typeof notice === "function" ? notice(result) : notice);
    return true;
  }

  // Disable, the review that disables, and Suspend: runs the request and keeps
  // what its answer says about sessions that may still run. `notice` says that
  // all went well, so it is not shown beside a warning. The answer waits for
  // the stops, so until the row shows it its buttons are off and `button`, the
  // pressed one, says why.
  async takeAccessAway(request, { userId, by, button, section, notice = null }) {
    if (this.stopping[userId]) return false;
    const person = this.personLabel(userId);
    const user = this.users.find((u) => u.id === userId);
    this.stopping[userId] = button;
    this.render();
    try {
      return await this.runAction(
        async () => {
          const answer = await request();
          const revocation = answer?.revocation;
          const text = describeRevocation({ person, by, user, revocation });
          if (text) {
            const { keptSessions } = revocation;
            this.revocationWarnings[userId] = { section, by, text, keptSessions };
          } else {
            delete this.revocationWarnings[userId];
          }
          return answer;
        },
        () => (this.revocationWarnings[userId] ? null : notice),
        { userId, section },
      );
    } finally {
      delete this.stopping[userId];
      this.render();
    }
  }

  disablePerson(userId, button) {
    return this.takeAccessAway(
      () => updateUser(this.fetchImpl, userId, { disabled: true }),
      { userId, by: "disable", button, section: "row" },
    );
  }

  // Settings search typed on the Users tab: shows the matching rows of what
  // is already loaded. It never fetches.
  setFilter(query) {
    this.filter = String(query ?? "");
    this.render();
    this.renderSessions();
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  render() {
    if (!this.root) return;
    const model = buildUsersView({
      currentUser: this.currentUser,
      users: this.users,
      grantsByUser: this.grantsByUser,
      signInMode: this.signInMode,
      folders: this.folders,
      isolation: this.isolation,
      mappingsByUser: this.mappingsByUser,
      rowErrors: this.rowErrors,
      revocationWarnings: this.revocationWarnings,
      stopping: this.stopping,
    });
    const searching = Boolean(this.filter.trim());
    if (searching) model.rows = filterUserRows(model.rows, this.filter);
    (this.usersEl || this.root).innerHTML = usersAdminHtml(model, {
      loading: this.loading,
      error: this.error,
      searching,
    });
  }

  renderSessions() {
    if (!this.sessionsEl || !this.doc) return;
    const rows = buildSessionRows(
      filterAdminSessions(this.sessions, this.filter),
      { currentUserId: this.currentUser?.id || null },
    );
    const section = renderSessionsSection(this.doc, rows, {
      searching: Boolean(this.filter.trim()),
      loading: this.sessionsLoading,
      error: this.sessionsError,
      isolation: this.isolation,
      confirmingId: this.confirmingSessionId,
      endingId: this.endingSessionId,
    });
    this.sessionsEl.replaceChildren(section);
    const focus = this._focusSessionControl;
    this._focusSessionControl = null;
    if (focus) {
      const target = this.sessionsEl.querySelector(
        `[data-session-action="${focus.action}"][data-session-id="${
          typeof CSS !== "undefined" && CSS.escape ? CSS.escape(focus.id) : focus.id
        }"]`,
      );
      target?.focus?.();
    }
  }

  // ── Events ───────────────────────────────────────────────────────────────────

  bindEvents() {
    this.root.addEventListener("submit", (e) => void this.onSubmit(e));
    this.root.addEventListener("click", (e) => void this.onClick(e));
    this.root.addEventListener("change", (e) => void this.onChange(e));
    this.root.addEventListener("keydown", (e) => {
      if (e.key !== "Escape" || !this.confirmingSessionId) return;
      if (!e.target.closest?.(".users-admin-session-confirm")) return;
      e.stopPropagation();
      this.cancelSessionConfirm();
    });
  }

  cancelSessionConfirm() {
    const id = this.confirmingSessionId;
    this.confirmingSessionId = null;
    if (id) this._focusSessionControl = { action: "end", id };
    this.renderSessions();
  }

  // Sessions list buttons. Returns true when the click was one of them.
  async onSessionClick(e) {
    const btn = e.target.closest?.("[data-session-action]");
    if (!btn) return false;
    const action = btn.dataset.sessionAction;
    const id = btn.dataset.sessionId || null;
    if (action === "refresh") {
      // One press brings the whole view up to date: the people's rows say how
      // many of their sessions run.
      await Promise.all([this.refreshSessions(), this.refresh()]);
    } else if (action === "end" && id) {
      this.confirmingSessionId = id;
      this.sessionsError = null;
      // The safe choice gets the focus: Enter right after End cancels.
      this._focusSessionControl = { action: "cancel", id };
      this.renderSessions();
    } else if (action === "cancel") {
      this.cancelSessionConfirm();
    } else if (action === "confirm-end" && id) {
      await this.endSessionConfirmed(id);
    }
    return true;
  }

  confirmAction(message) {
    if (typeof window !== "undefined" && typeof window.confirm === "function") {
      return window.confirm(message);
    }
    return true;
  }

  async onSubmit(e) {
    const inviteForm = e.target.closest?.('[data-users-admin-form="invite"]');
    if (inviteForm) {
      e.preventDefault();
      await this.handleInvite(inviteForm);
      return;
    }
    const grantForm = e.target.closest?.('[data-users-admin-form="grant-add"]');
    if (grantForm) {
      e.preventDefault();
      await this.handleGrantAdd(grantForm);
      return;
    }
    const folderForm = e.target.closest?.('[data-users-admin-form="folder-give"]');
    if (folderForm) {
      e.preventDefault();
      await this.handleFolderGive(folderForm.dataset.userId, folderForm.elements?.rootId?.value);
      return;
    }
    const accountForm = e.target.closest?.('[data-users-admin-form="account-link"]');
    if (accountForm) {
      e.preventDefault();
      await this.handleAccountLink(
        accountForm.dataset.userId,
        accountForm.elements?.osUsername?.value,
      );
    }
  }

  async onChange(e) {
    const roleSelect = e.target.closest?.('[data-user-action="role"]');
    if (!roleSelect) return;
    const userId = roleSelect.dataset.userId;
    const role = roleSelect.value;
    await this.runAction(() => updateUser(this.fetchImpl, userId, { role }), null, {
      userId,
    });
  }

  async onClick(e) {
    if (await this.onSessionClick(e)) return;
    const disableBtn = e.target.closest?.(
      '[data-user-action="toggle-disabled"]',
    );
    if (disableBtn) {
      const userId = disableBtn.dataset.userId;
      const user = this.users.find((u) => u.id === userId);
      const nextDisabled = !(user && user.disabled);
      const verb = nextDisabled ? "disable" : "enable";
      if (!this.confirmAction(`Are you sure you want to ${verb} this user?`))
        return;
      if (nextDisabled) {
        await this.disablePerson(userId, "toggle-disabled");
        return;
      }
      await this.runAction(
        async () => {
          await updateUser(this.fetchImpl, userId, { disabled: false });
          // They may sign in again, so what they run is theirs to run.
          delete this.revocationWarnings[userId];
        },
        null,
        { userId },
      );
      return;
    }

    const againBtn = e.target.closest?.('[data-user-action="disable-again"]');
    if (againBtn) {
      if (
        !this.confirmAction(
          "Try again to stop everything this person still runs? They stay disabled.",
        )
      ) {
        return;
      }
      await this.disablePerson(againBtn.dataset.userId, "disable-again");
      return;
    }

    const dismissBtn = e.target.closest?.('[data-user-action="dismiss-warning"]');
    if (dismissBtn) {
      delete this.revocationWarnings[dismissBtn.dataset.userId];
      this.render();
      return;
    }

    const reviewBtn = e.target.closest?.("[data-user-review-action]");
    if (reviewBtn) {
      const userId = reviewBtn.dataset.userId;
      const decision = reviewBtn.dataset.userReviewAction;
      if (
        decision === "disable" &&
        !this.confirmAction("Disable this admin?")
      ) {
        return;
      }
      const request = () => reviewUser(this.fetchImpl, userId, decision);
      if (decision === "disable") {
        await this.takeAccessAway(request, {
          userId,
          by: "disable",
          button: decision,
          section: "row",
        });
      } else {
        await this.runAction(request, null, { userId });
      }
      return;
    }

    const revokeBtn = e.target.closest?.('[data-grant-action="revoke"]');
    if (revokeBtn) {
      const grantId = revokeBtn.dataset.grantId;
      if (!this.confirmAction("Revoke this grant?")) return;
      await this.runAction(() => revokeGrant(this.fetchImpl, grantId), null, {
        userId: revokeBtn.dataset.userId || null,
        section: "grants",
      });
      return;
    }

    const folderBtn = e.target.closest?.('[data-folder-action="take"]');
    if (folderBtn) {
      await this.handleFolderTake(folderBtn.dataset.userId, folderBtn.dataset.rootId);
      return;
    }

    const accountBtn = e.target.closest?.("[data-account-action]");
    if (accountBtn) {
      await this.handleAccountAction(
        accountBtn.dataset.accountAction,
        accountBtn.dataset.userId,
      );
    }
  }

  // ── Folders ────────────────────────────────────────────────────────────────

  folderGrants(userId, rootId) {
    return (this.grantsByUser[userId] || []).filter(
      (g) =>
        g &&
        g.resourceType === "root" &&
        g.resourceId === rootId &&
        FOLDER_CAPABILITIES.includes(g.capability),
    );
  }

  // Grants what is missing of root.use and terminal.create on the folder.
  async giveFolder(userId, rootId) {
    const held = new Set(this.folderGrants(userId, rootId).map((g) => g.capability));
    for (const capability of FOLDER_CAPABILITIES) {
      if (held.has(capability)) continue;
      await createGrant(this.fetchImpl, {
        userId,
        capability,
        resourceType: "root",
        resourceId: rootId,
      });
    }
  }

  async handleFolderGive(userId, rootId) {
    if (!userId || !rootId) return;
    const person = this.personLabel(userId);
    const folder = this.folderLabel(rootId);
    await this.runAction(
      () => this.giveFolder(userId, rootId),
      {
        key: "users-admin-folder",
        kind: "success",
        title: "Folder given",
        body: `${person} can now open terminals in ${folder}.`,
      },
      { refreshOnFailure: true, userId, section: "folders" },
    );
  }

  async handleFolderTake(userId, rootId) {
    if (!userId || !rootId) return;
    const person = this.personLabel(userId);
    const folder = this.folderLabel(rootId);
    if (
      !this.confirmAction(
        `Take ${folder} away from ${person}? They can no longer open new terminals there; terminals already open keep running.`,
      )
    ) {
      return;
    }
    const grantIds = this.folderGrants(userId, rootId)
      .map((g) => g.id)
      .filter(Boolean);
    await this.runAction(
      async () => {
        for (const grantId of grantIds) await revokeGrant(this.fetchImpl, grantId);
      },
      {
        key: "users-admin-folder",
        kind: "success",
        title: "Folder taken away",
        body: `${person} can no longer open terminals in ${folder}.`,
      },
      { refreshOnFailure: true, userId, section: "folders" },
    );
  }

  // ── Unix account link (owner, per-user isolation on) ────────────────────

  linkedToastBody(userId, osUsername, answer) {
    const person = this.personLabel(userId);
    let body = `${person} is now linked to the Unix account ${osUsername}.`;
    const user = this.users.find((u) => u.id === userId);
    if (answer?.rootProvisioned && user?.role === "member") {
      body +=
        " Their home folder is registered and they may use its files; to let them open terminals there, give it under Folders.";
    }
    return body;
  }

  async handleAccountLink(userId, osUsername) {
    const name = typeof osUsername === "string" ? osUsername.trim() : "";
    if (!userId) return;
    if (!name) {
      // Refused before sending, like the server would (missing_fields).
      this.rowErrors[userId] = { section: "account", reason: "missing_fields" };
      this.render();
      return;
    }
    await this.runAction(
      () => linkOsAccount(this.fetchImpl, { userId, osUsername: name }),
      (answer) => ({
        key: "users-admin-account",
        kind: "success",
        title: "Unix account linked",
        body: this.linkedToastBody(userId, name, answer),
      }),
      { userId, section: "account" },
    );
  }

  async handleAccountAction(action, userId) {
    if (!userId) return;
    const person = this.personLabel(userId);
    const mapping = this.mappingsByUser?.[userId] || null;
    const account = mapping?.osUsername || "the Unix account";
    if (action === "suspend") {
      if (
        !this.confirmAction(
          `Suspend the link of ${person} to ${account}? Their sessions end now, and they cannot open a terminal until you reactivate it.`,
        )
      ) {
        return;
      }
      await this.takeAccessAway(() => suspendOsAccount(this.fetchImpl, userId), {
        userId,
        by: "suspend",
        button: action,
        section: "account",
        notice: {
          key: "users-admin-account",
          kind: "success",
          title: "Link suspended",
          body: `The link of ${person} to ${account} is suspended. Reactivate it to let them work again.`,
        },
      });
    } else if (action === "reactivate") {
      await this.runAction(
        async () => {
          await reactivateOsAccount(this.fetchImpl, userId);
          // A warning about a disable stays: that person is still disabled.
          if (this.revocationWarnings[userId]?.by === "suspend") {
            delete this.revocationWarnings[userId];
          }
        },
        {
          key: "users-admin-account",
          kind: "success",
          title: "Link reactivated",
          body: `${person} can work under ${account} again.`,
        },
        { userId, section: "account" },
      );
    } else if (action === "remove") {
      if (
        !this.confirmAction(
          `Remove the link of ${person} to ${account}? Their sessions under that account end, and the right to use their home folder is taken away.`,
        )
      ) {
        return;
      }
      // A removal that was refused may leave the link blocked (suspended):
      // read the list again so the row shows it.
      await this.runAction(
        async () => {
          await unlinkOsAccount(this.fetchImpl, userId);
          // The server removes a link only once everything under it is stopped.
          delete this.revocationWarnings[userId];
        },
        {
          key: "users-admin-account",
          kind: "success",
          title: "Link removed",
          body: `${person} is no longer linked to ${account}.`,
        },
        { refreshOnFailure: true, userId, section: "account" },
      );
    }
  }

  async handleInvite(form) {
    const els = form.elements;
    let payload;
    if (this.signInMode === "oidc") {
      const built = buildOidcInvitePayload({
        objectId: els.objectId?.value,
        email: els.email?.value,
        displayName: els.displayName?.value,
        role: els.role?.value,
      });
      if (!built.ok) {
        // Refused before sending: nothing reaches the server.
        this.error = built.reason;
        this.render();
        return;
      }
      payload = built.payload;
    } else {
      const built = buildAccessInvitePayload({
        subject: els.subject?.value,
        email: els.email?.value,
        displayName: els.displayName?.value,
        role: els.role?.value,
      });
      if (!built.ok) {
        // Refused before sending: nothing reaches the server.
        this.error = built.reason;
        this.render();
        return;
      }
      payload = built.payload;
    }
    // The optional later steps: a folder, and (owner, isolation on) the
    // Unix account. Read before the add, which re-renders the form.
    const rootId = typeof els.rootId?.value === "string" ? els.rootId.value : "";
    const osUsername =
      this.managesAccounts && typeof els.osUsername?.value === "string"
        ? els.osUsername.value.trim()
        : "";
    const isAdminRole = payload.role === "admin";

    this.error = null;
    let created;
    try {
      created = await inviteUser(this.fetchImpl, payload);
    } catch (err) {
      this.error = err?.reason || err?.message || "action_failed";
      this.render();
      return;
    }
    form.reset?.();

    const userId = created?.user?.id || null;
    const failures = [];
    const wantsFolder = Boolean(userId && rootId);
    const wantsAccount = Boolean(userId && osUsername);
    // Administrators work in every folder through their role.
    if (wantsFolder && !isAdminRole) {
      try {
        await this.giveFolder(userId, rootId);
      } catch (err) {
        failures.push({ step: "folder", reason: err?.reason || err?.message || "action_failed" });
      }
    }
    if (wantsAccount) {
      try {
        await linkOsAccount(this.fetchImpl, { userId, osUsername });
      } catch (err) {
        failures.push({ step: "account", reason: err?.reason || err?.message || "action_failed" });
      }
    }
    const pick = (value) =>
      typeof value === "string" && value.trim() ? value.trim() : "";
    const outcome = describeInviteOutcome({
      person:
        pick(created?.user?.displayName) ||
        pick(payload.displayName) ||
        pick(created?.user?.email) ||
        pick(payload.email),
      folderName: rootId ? this.folderLabel(rootId) : "",
      osUsername,
      wantsFolder,
      wantsAccount,
      accountsShown: this.managesAccounts,
      isAdminRole,
      failures,
    });
    await this.refresh();
    if (outcome.note) {
      this.error = outcome.note;
      this.render();
    }
    this.showToast(outcome.toast);
  }

  async handleGrantAdd(form) {
    const userId = form.dataset.userId;
    const els = form.elements;
    const payload = {
      userId,
      capability: els.capability?.value,
      resourceType: els.resourceType?.value?.trim() || "",
      resourceId: els.resourceId?.value?.trim() || "",
    };
    await this.runAction(() => createGrant(this.fetchImpl, payload), null, {
      userId: userId || null,
      section: "grants",
    });
  }
}

// ── Exports (triple pattern) ─────────────────────────────────────────────────

const UsersAdminModule = {
  CAPABILITY_OPTIONS,
  FOLDER_CAPABILITIES,
  buildFolderAccess,
  buildAccountView,
  describeUsersError,
  describeRevocation,
  describeInviteOutcome,
  loadFoundationStatus,
  listOsMappings,
  linkOsAccount,
  suspendOsAccount,
  reactivateOsAccount,
  unlinkOsAccount,
  shouldShowUsersCategory,
  buildUserRowView,
  buildUsersView,
  filterUserRows,
  settingsSearchLabel,
  inviteFormHtml,
  isObjectId,
  buildOidcInvitePayload,
  buildAccessInvitePayload,
  grantsSectionHtml,
  userRowHtml,
  usersAdminHtml,
  listUsers,
  inviteUser,
  updateUser,
  reviewUser,
  listGrants,
  createGrant,
  revokeGrant,
  buildSessionRows,
  filterAdminSessions,
  formatSessionAge,
  sessionEndConfirmText,
  sessionErrorText,
  renderSessionsSection,
  listAdminSessions,
  endSession,
  UsersAdminController,
};

if (typeof window !== "undefined") {
  window.UsersAdmin = UsersAdminModule;
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = UsersAdminModule;
}

if (typeof exports !== "undefined") {
  exports.CAPABILITY_OPTIONS = CAPABILITY_OPTIONS;
  exports.FOLDER_CAPABILITIES = FOLDER_CAPABILITIES;
  exports.buildFolderAccess = buildFolderAccess;
  exports.buildAccountView = buildAccountView;
  exports.describeUsersError = describeUsersError;
  exports.describeRevocation = describeRevocation;
  exports.describeInviteOutcome = describeInviteOutcome;
  exports.loadFoundationStatus = loadFoundationStatus;
  exports.listOsMappings = listOsMappings;
  exports.linkOsAccount = linkOsAccount;
  exports.suspendOsAccount = suspendOsAccount;
  exports.reactivateOsAccount = reactivateOsAccount;
  exports.unlinkOsAccount = unlinkOsAccount;
  exports.shouldShowUsersCategory = shouldShowUsersCategory;
  exports.buildUserRowView = buildUserRowView;
  exports.buildUsersView = buildUsersView;
  exports.filterUserRows = filterUserRows;
  exports.settingsSearchLabel = settingsSearchLabel;
  exports.inviteFormHtml = inviteFormHtml;
  exports.isObjectId = isObjectId;
  exports.buildOidcInvitePayload = buildOidcInvitePayload;
  exports.buildAccessInvitePayload = buildAccessInvitePayload;
  exports.grantsSectionHtml = grantsSectionHtml;
  exports.userRowHtml = userRowHtml;
  exports.usersAdminHtml = usersAdminHtml;
  exports.listUsers = listUsers;
  exports.inviteUser = inviteUser;
  exports.updateUser = updateUser;
  exports.reviewUser = reviewUser;
  exports.listGrants = listGrants;
  exports.createGrant = createGrant;
  exports.revokeGrant = revokeGrant;
  exports.buildSessionRows = buildSessionRows;
  exports.filterAdminSessions = filterAdminSessions;
  exports.formatSessionAge = formatSessionAge;
  exports.sessionEndConfirmText = sessionEndConfirmText;
  exports.sessionErrorText = sessionErrorText;
  exports.renderSessionsSection = renderSessionsSection;
  exports.listAdminSessions = listAdminSessions;
  exports.endSession = endSession;
  exports.UsersAdminController = UsersAdminController;
}
