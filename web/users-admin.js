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
function buildUserRowView(user, currentUser, grants) {
  const isOwnerActor = currentUser?.role === "owner";
  const isTargetOwner = user.role === "owner";
  const managed = canManageTarget(currentUser, user);
  const needsReview =
    user.role === "admin" && !isTargetOwner && !user.multiuserReviewedAt;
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
    // Review actions are owner-only AND only meaningful while unreviewed.
    showReviewActions: isOwnerActor && needsReview,
    // Grant add/revoke follows the same owner_required gate as user mutation.
    canManageGrants: managed,
    grants: Array.isArray(grants) ? grants : [],
  };
}

// Top-level view model: { currentUser, users, grantsByUser } -> a render-ready
// structure. Pure — no DOM, no fetch. `grantsByUser` maps userId -> grant[].
// `signInMode` "oidc" (company sign-in, reported by the server) switches the
// invite form to adding a person by their Entra object ID.
function buildUsersView({ currentUser, users, grantsByUser, signInMode } = {}) {
  const list = Array.isArray(users) ? users : [];
  const isOwner = currentUser?.role === "owner";
  return {
    isOwner,
    canInvite: Boolean(currentUser),
    inviteProvider: signInMode === "oidc" ? "oidc" : "cloudflare_access",
    // The admin role option is owner-only (plan §7): non-owner admins can
    // only invite members.
    inviteRoleOptions: isOwner ? ["member", "admin"] : ["member"],
    capabilityOptions: CAPABILITY_OPTIONS.slice(),
    rows: list.map((u) =>
      buildUserRowView(u, currentUser, grantsByUser?.[u.id]),
    ),
  };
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

function oidcInviteFormHtml(roleOptions) {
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
        </label>
      </div>
      <button type="submit" class="users-admin-btn primary">Add person</button>
    </form>`;
}

function inviteFormHtml(model) {
  if (!model.canInvite) return "";
  const roleOptions = model.inviteRoleOptions
    .map((r) => `<option value="${esc(r)}">${esc(r)}</option>`)
    .join("");
  if (model.inviteProvider === "oidc") return oidcInviteFormHtml(roleOptions);
  return `
    <form class="users-admin-invite" data-users-admin-form="invite">
      <h3 class="users-admin-section-title">Invite user</h3>
      <div class="users-admin-invite-grid">
        <label class="users-admin-field">Provider
          <input type="text" name="provider" class="users-admin-input" value="cloudflare_access" readonly />
        </label>
        <label class="users-admin-field">Issuer
          <input type="text" name="issuer" class="users-admin-input" placeholder="CF Access team domain" required />
        </label>
        <label class="users-admin-field">Subject
          <input type="text" name="subject" class="users-admin-input" required />
        </label>
        <label class="users-admin-field">Email
          <input type="email" name="email" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Display name
          <input type="text" name="displayName" class="users-admin-input" />
        </label>
        <label class="users-admin-field">Role
          <select name="role" class="users-admin-input">${roleOptions}</select>
        </label>
      </div>
      <button type="submit" class="users-admin-btn primary">Invite</button>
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
  const disableBtn = row.showDisableButton
    ? `<button type="button" class="users-admin-btn small${row.disabled ? "" : " danger"}" data-user-action="toggle-disabled" data-user-id="${esc(row.id)}">${row.disabled ? "Enable" : "Disable"}</button>`
    : "";
  const reviewButtons = row.showReviewActions
    ? `<div class="users-admin-review-actions">
         <button type="button" class="users-admin-btn small" data-user-review-action="keep_admin" data-user-id="${esc(row.id)}">Keep admin</button>
         <button type="button" class="users-admin-btn small" data-user-review-action="make_member" data-user-id="${esc(row.id)}">Make member</button>
         <button type="button" class="users-admin-btn small danger" data-user-review-action="disable" data-user-id="${esc(row.id)}">Disable</button>
       </div>`
    : "";
  const identityLabel = row.email || row.displayName || row.id;

  return `
    <tr class="users-admin-row" data-user-row="${esc(row.id)}" data-user-role="${esc(row.role)}">
      <td>
        <div class="users-admin-user-cell">
          <span class="users-admin-user-email" title="${esc(identityLabel)}">${esc(identityLabel)}</span>
          ${row.displayName && row.email ? `<span class="users-admin-user-name">${esc(row.displayName)}</span>` : ""}
        </div>
      </td>
      <td class="users-admin-role-cell">${roleCell}${reviewBadge}</td>
      <td>${row.disabled ? '<span class="users-admin-badge danger">Disabled</span>' : '<span class="users-admin-badge ok">Active</span>'}</td>
      <td class="users-admin-count-cell">${row.liveTerminalCount}</td>
      <td class="users-admin-actions-cell">${disableBtn}${reviewButtons}</td>
    </tr>
    <tr class="users-admin-grants-row">
      <td colspan="5">${grantsSectionHtml(row)}</td>
    </tr>`;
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
};

// Top-level panel renderer: view model (from buildUsersView) + transient
// loading/error state -> a full HTML string for the panel. Pure/DOM-free.
function usersAdminHtml(model, state = {}) {
  const errorHtml = state.error
    ? `<p class="users-admin-error" role="alert">${esc(
        Object.hasOwn(ERROR_SENTENCES, state.error)
          ? ERROR_SENTENCES[state.error]
          : state.error,
      )}</p>`
    : "";
  const loadingHtml = state.loading
    ? '<p class="users-admin-loading">Loading&hellip;</p>'
    : "";
  const rowsHtml = model.rows.length
    ? model.rows.map(userRowHtml).join("")
    : '<tr><td colspan="5" class="users-admin-empty">No users</td></tr>';

  return `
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
// per live session from GET /api/admin/sessions (metadata only: person,
// start, agent, status, someone attached, the allowed root's name). The only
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
      return {
        id: String(s.id),
        person,
        isOwn,
        startedAt,
        since: formatSessionAge(startedAt, now),
        agent:
          typeof s.agentName === "string" && s.agentName ? s.agentName : "None",
        status: statusKind ? SESSION_STATUS_LABELS[statusKind] : "",
        statusKind,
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

// What the sessions section says when loading or ending fails.
function sessionErrorText(error) {
  if (!error) return "";
  if (error === "session_gone") return "This session has already ended.";
  const accessDenied =
    typeof window !== "undefined" ? window.AccessDenied : null;
  const denial = accessDenied?.describeAccessDenied?.({ reason: error });
  if (denial?.text) return denial.text;
  if (Object.hasOwn(ERROR_SENTENCES, error)) return ERROR_SENTENCES[error];
  return `Could not load or end the session (${error}).`;
}

// ── Sessions list: DOM renderer (text nodes only) ──────────────────────────
//
// rows from buildSessionRows; state: { loading, error, confirmingId,
// endingId }. Returns one <section> element. Every value goes in through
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
    const alert = el("p", "users-admin-error", sessionErrorText(state.error));
    alert.setAttribute("role", "alert");
    section.appendChild(alert);
  }

  const list = Array.isArray(rows) ? rows : [];
  if (!list.length) {
    section.appendChild(
      el(
        "p",
        "users-admin-empty users-admin-sessions-empty",
        state.loading ? "Loading…" : "No sessions are running.",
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

    this.root = null;
    this.container = null;
    this.users = [];
    this.grantsByUser = {};
    this.loading = false;
    this.error = null;
    this._bound = false;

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
      const usersRes = await listUsers(this.fetchImpl);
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
      this.grantsByUser = grantsByUser;
    } catch (err) {
      this.error = err?.reason || err?.message || "load_failed";
    } finally {
      this.loading = false;
      this.render();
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
      await endSession(this.fetchImpl, sessionId);
      this.confirmingSessionId = null;
      if (typeof window !== "undefined") {
        window.ToastService?.show?.({
          key: "admin-session-ended",
          kind: "success",
          title: "Session ended",
          body: row?.isOwn
            ? "Your session has ended."
            : `The session of ${row?.person || "this person"} has ended.`,
        });
      }
    } catch (err) {
      this.confirmingSessionId = null;
      this.sessionsError =
        err?.status === 404
          ? "session_gone"
          : err?.reason || err?.message || "end_failed";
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
  async runAction(fn) {
    this.error = null;
    try {
      await fn();
      await this.refresh();
    } catch (err) {
      this.error = err?.reason || err?.message || "action_failed";
      this.render();
    }
  }

  // ── Render ───────────────────────────────────────────────────────────────────

  render() {
    if (!this.root) return;
    const model = buildUsersView({
      currentUser: this.currentUser,
      users: this.users,
      grantsByUser: this.grantsByUser,
      signInMode: this.signInMode,
    });
    (this.usersEl || this.root).innerHTML = usersAdminHtml(model, {
      loading: this.loading,
      error: this.error,
    });
  }

  renderSessions() {
    if (!this.sessionsEl || !this.doc) return;
    const rows = buildSessionRows(this.sessions, {
      currentUserId: this.currentUser?.id || null,
    });
    const section = renderSessionsSection(this.doc, rows, {
      loading: this.sessionsLoading,
      error: this.sessionsError,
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
      await this.refreshSessions();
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
    }
  }

  async onChange(e) {
    const roleSelect = e.target.closest?.('[data-user-action="role"]');
    if (!roleSelect) return;
    const userId = roleSelect.dataset.userId;
    const role = roleSelect.value;
    await this.runAction(() => updateUser(this.fetchImpl, userId, { role }));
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
      await this.runAction(() =>
        updateUser(this.fetchImpl, userId, { disabled: nextDisabled }),
      );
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
      await this.runAction(() => reviewUser(this.fetchImpl, userId, decision));
      return;
    }

    const revokeBtn = e.target.closest?.('[data-grant-action="revoke"]');
    if (revokeBtn) {
      const grantId = revokeBtn.dataset.grantId;
      if (!this.confirmAction("Revoke this grant?")) return;
      await this.runAction(() => revokeGrant(this.fetchImpl, grantId));
    }
  }

  async handleInvite(form) {
    const els = form.elements;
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
      await this.runAction(() => inviteUser(this.fetchImpl, built.payload));
      if (this.doc?.contains?.(form) === false || !this.error) form.reset?.();
      return;
    }
    const payload = {
      provider: "cloudflare_access",
      issuer: els.issuer?.value?.trim() || "",
      subject: els.subject?.value?.trim() || "",
      email: els.email?.value?.trim() || undefined,
      displayName: els.displayName?.value?.trim() || undefined,
      role: els.role?.value || "member",
    };
    await this.runAction(() => inviteUser(this.fetchImpl, payload));
    if (this.doc.contains?.(form) === false || !this.error) form.reset?.();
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
    await this.runAction(() => createGrant(this.fetchImpl, payload));
  }
}

// ── Exports (triple pattern) ─────────────────────────────────────────────────

const UsersAdminModule = {
  CAPABILITY_OPTIONS,
  shouldShowUsersCategory,
  buildUserRowView,
  buildUsersView,
  inviteFormHtml,
  isObjectId,
  buildOidcInvitePayload,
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
  formatSessionAge,
  sessionEndConfirmText,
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
  exports.shouldShowUsersCategory = shouldShowUsersCategory;
  exports.buildUserRowView = buildUserRowView;
  exports.buildUsersView = buildUsersView;
  exports.inviteFormHtml = inviteFormHtml;
  exports.isObjectId = isObjectId;
  exports.buildOidcInvitePayload = buildOidcInvitePayload;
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
  exports.formatSessionAge = formatSessionAge;
  exports.sessionEndConfirmText = sessionEndConfirmText;
  exports.renderSessionsSection = renderSessionsSection;
  exports.listAdminSessions = listAdminSessions;
  exports.endSession = endSession;
  exports.UsersAdminController = UsersAdminController;
}
