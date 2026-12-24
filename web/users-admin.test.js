import { test, expect } from "bun:test";
import {
  shouldShowUsersCategory,
  buildUsersView,
  usersAdminHtml,
  CAPABILITY_OPTIONS,
  buildSessionRows,
  renderSessionsSection,
} from "./users-admin.js";

// ── shouldShowUsersCategory ──────────────────────────────────────────────────

test("shouldShowUsersCategory: null user -> false", () => {
  expect(shouldShowUsersCategory({ auth: { user: null } })).toBe(false);
  expect(shouldShowUsersCategory({})).toBe(false);
  expect(shouldShowUsersCategory(null)).toBe(false);
  expect(shouldShowUsersCategory(undefined)).toBe(false);
});

test("shouldShowUsersCategory: member role -> false", () => {
  expect(
    shouldShowUsersCategory({
      auth: { user: { id: "u1", role: "member", disabled: false } },
    }),
  ).toBe(false);
});

test("shouldShowUsersCategory: disabled admin -> false", () => {
  expect(
    shouldShowUsersCategory({
      auth: { user: { id: "u1", role: "admin", disabled: true } },
    }),
  ).toBe(false);
});

test("shouldShowUsersCategory: enabled admin -> true", () => {
  expect(
    shouldShowUsersCategory({
      auth: { user: { id: "u1", role: "admin", disabled: false } },
    }),
  ).toBe(true);
});

test("shouldShowUsersCategory: owner -> true", () => {
  expect(
    shouldShowUsersCategory({
      auth: { user: { id: "u1", role: "owner", disabled: false } },
    }),
  ).toBe(true);
});

// ── buildUsersView / usersAdminHtml — OWNER ──────────────────────────────────

const owner = { id: "owner-1", role: "owner", disabled: false };
const admin = { id: "admin-1", role: "admin", disabled: false };

const ownerRow = {
  id: "owner-1",
  email: "owner@example.com",
  displayName: "Owner Person",
  role: "owner",
  disabled: false,
  multiuserReviewedAt: null,
  liveTerminalCount: 2,
};

const unreviewedAdminRow = {
  id: "admin-2",
  email: "admin2@example.com",
  displayName: "Admin Two",
  role: "admin",
  disabled: false,
  multiuserReviewedAt: null,
  liveTerminalCount: 0,
};

const reviewedAdminRow = {
  id: "admin-3",
  email: "admin3@example.com",
  displayName: "Admin Three",
  role: "admin",
  disabled: false,
  multiuserReviewedAt: "2026-07-03T00:00:00.000Z",
  liveTerminalCount: 1,
};

const memberRow = {
  id: "member-1",
  email: "member@example.com",
  displayName: "Member One",
  role: "member",
  disabled: false,
  multiuserReviewedAt: null,
  liveTerminalCount: 3,
};

test("buildUsersView (owner actor): owner row is unmanageable, admin rows managed, invite offers admin role", () => {
  const model = buildUsersView({
    currentUser: owner,
    users: [ownerRow, unreviewedAdminRow, memberRow],
    grantsByUser: {},
  });
  expect(model.isOwner).toBe(true);
  expect(model.inviteRoleOptions).toEqual(["member", "admin"]);

  const ownerRowView = model.rows.find((r) => r.id === "owner-1");
  expect(ownerRowView.showRoleSelect).toBe(false);
  expect(ownerRowView.showDisableButton).toBe(false);
  expect(ownerRowView.showReviewActions).toBe(false);
  expect(ownerRowView.canManageGrants).toBe(false);

  const adminRowView = model.rows.find((r) => r.id === "admin-2");
  expect(adminRowView.showRoleSelect).toBe(true);
  expect(adminRowView.showDisableButton).toBe(true);
  expect(adminRowView.needsReview).toBe(true);
  expect(adminRowView.showReviewActions).toBe(true);
  expect(adminRowView.canManageGrants).toBe(true);

  const memberRowView = model.rows.find((r) => r.id === "member-1");
  expect(memberRowView.showRoleSelect).toBe(true);
  expect(memberRowView.showDisableButton).toBe(true);
  expect(memberRowView.showReviewActions).toBe(false);
});

test("rendered HTML for an OWNER actor: owner row has no role select / disable button; unreviewed admin shows review actions; invite form offers the admin role option", () => {
  const model = buildUsersView({
    currentUser: owner,
    users: [ownerRow, unreviewedAdminRow, reviewedAdminRow, memberRow],
    grantsByUser: {},
  });
  const html = usersAdminHtml(model);

  // Invite form: admin option present for the owner actor.
  expect(html).toContain('data-users-admin-form="invite"');
  expect(html).toContain('<option value="admin">admin</option>');

  // Owner row: no role select, no disable button, no review actions for that
  // row — only the static role badge.
  const ownerRowHtml = html.slice(
    html.indexOf('data-user-row="owner-1"'),
    html.indexOf('data-user-row="admin-2"'),
  );
  expect(ownerRowHtml).not.toContain('data-user-action="role"');
  expect(ownerRowHtml).not.toContain('data-user-action="toggle-disabled"');
  expect(ownerRowHtml).not.toContain("data-user-review-action");
  expect(ownerRowHtml).toContain("users-admin-role-badge");

  // Unreviewed admin row: review actions + needs-review marker present.
  const unreviewedRowHtml = html.slice(
    html.indexOf('data-user-row="admin-2"'),
    html.indexOf('data-user-row="admin-3"'),
  );
  expect(unreviewedRowHtml).toContain('data-testid="needs-review"');
  expect(unreviewedRowHtml).toContain('data-user-review-action="keep_admin"');
  expect(unreviewedRowHtml).toContain('data-user-review-action="make_member"');
  expect(unreviewedRowHtml).toContain('data-user-review-action="disable"');
  expect(unreviewedRowHtml).toContain('data-user-action="role"');
  // Round 2 of slice U1: while the review is open, its three buttons are the
  // only actions (one Disable, not two).
  expect(unreviewedRowHtml).not.toContain('data-user-action="toggle-disabled"');

  // Reviewed admin row: no needs-review marker, no review actions, but role
  // select + disable button remain (owner actor manages admin rows).
  const reviewedRowHtml = html.slice(
    html.indexOf('data-user-row="admin-3"'),
    html.indexOf('data-user-row="member-1"'),
  );
  expect(reviewedRowHtml).not.toContain('data-testid="needs-review"');
  expect(reviewedRowHtml).not.toContain("data-user-review-action");
  expect(reviewedRowHtml).toContain('data-user-action="role"');
});

// ── buildUsersView / usersAdminHtml — non-owner ADMIN ────────────────────────

test("buildUsersView (non-owner admin actor): no review anywhere, admin rows unmanageable, member rows still actionable", () => {
  const model = buildUsersView({
    currentUser: admin,
    users: [ownerRow, unreviewedAdminRow, memberRow],
    grantsByUser: {},
  });
  expect(model.isOwner).toBe(false);
  expect(model.inviteRoleOptions).toEqual(["member"]);

  const ownerRowView = model.rows.find((r) => r.id === "owner-1");
  expect(ownerRowView.showRoleSelect).toBe(false);
  expect(ownerRowView.showDisableButton).toBe(false);

  const otherAdminRowView = model.rows.find((r) => r.id === "admin-2");
  expect(otherAdminRowView.showRoleSelect).toBe(false);
  expect(otherAdminRowView.showDisableButton).toBe(false);
  expect(otherAdminRowView.showReviewActions).toBe(false);
  expect(otherAdminRowView.canManageGrants).toBe(false);

  const memberRowView = model.rows.find((r) => r.id === "member-1");
  expect(memberRowView.showRoleSelect).toBe(true);
  expect(memberRowView.showDisableButton).toBe(true);
  expect(memberRowView.canManageGrants).toBe(true);
});

test("rendered HTML for a non-owner ADMIN actor: no review buttons anywhere, no admin option in invite role select, no disable button on admin rows, member rows actionable", () => {
  const model = buildUsersView({
    currentUser: admin,
    users: [ownerRow, unreviewedAdminRow, memberRow],
    grantsByUser: {},
  });
  const html = usersAdminHtml(model);

  // Invite form: no admin option offered to a non-owner admin.
  expect(html).not.toContain('<option value="admin">admin</option>');
  expect(html).toContain('<option value="member">member</option>');

  // No review affordance anywhere in the whole panel.
  expect(html).not.toContain("data-user-review-action");
  expect(html).not.toContain("users-admin-review-actions");

  // Admin row (not the acting user, another admin): no disable button, no
  // role select.
  const adminRowHtml = html.slice(
    html.indexOf('data-user-row="admin-2"'),
    html.indexOf('data-user-row="member-1"'),
  );
  expect(adminRowHtml).not.toContain('data-user-action="toggle-disabled"');
  expect(adminRowHtml).not.toContain('data-user-action="role"');

  // Member row: still actionable (role select + disable button present).
  const memberRowHtml = html.slice(html.indexOf('data-user-row="member-1"'));
  expect(memberRowHtml).toContain('data-user-action="role"');
  expect(memberRowHtml).toContain('data-user-action="toggle-disabled"');
});

// ── Grants sub-list ───────────────────────────────────────────────────────────

test("grants sub-list renders rows and the add form offers no wildcard option", () => {
  const grantsByUser = {
    "member-1": [
      {
        id: "g1",
        capability: "terminal.create",
        resourceType: "root",
        resourceId: "home",
      },
      {
        id: "g2",
        capability: "root.use",
        resourceType: "root",
        resourceId: "projects",
      },
    ],
  };
  const model = buildUsersView({
    currentUser: owner,
    users: [memberRow],
    grantsByUser,
  });
  const html = usersAdminHtml(model);

  expect(html).toContain('data-grant-id="g1"');
  expect(html).toContain('data-grant-id="g2"');
  expect(html).toContain('data-grant-action="revoke"');
  expect(html).toContain("terminal.create");
  expect(html).toContain("root.use");

  // The add-grant form exists and enumerates the five real capabilities —
  // never a wildcard value or label.
  expect(html).toContain('data-users-admin-form="grant-add"');
  for (const cap of CAPABILITY_OPTIONS) {
    expect(html).toContain(`<option value="${cap}">${cap}</option>`);
  }
  expect(html).not.toContain('value="*"');
  expect(html).not.toContain(">*<");
});

test("grants sub-list hides the add form (and revoke buttons) when the actor cannot manage the target", () => {
  // Non-owner admin viewing another admin's grants: canManageGrants is false.
  const grantsByUser = {
    "admin-2": [
      {
        id: "g3",
        capability: "terminal.attach",
        resourceType: "root",
        resourceId: "home",
      },
    ],
  };
  const model = buildUsersView({
    currentUser: admin,
    users: [unreviewedAdminRow],
    grantsByUser,
  });
  const html = usersAdminHtml(model);

  // The grant is still listed (read-only)...
  expect(html).toContain('data-grant-id="g3"');
  // ...but no revoke button or add form is offered.
  expect(html).not.toContain('data-grant-action="revoke"');
  expect(html).not.toContain('data-users-admin-form="grant-add"');
});

test("buildUsersView tolerates a missing/empty model", () => {
  const model = buildUsersView({});
  expect(model.rows).toEqual([]);
  expect(model.isOwner).toBe(false);
  expect(model.inviteRoleOptions).toEqual(["member"]);
  expect(model.canInvite).toBe(false);

  const html = usersAdminHtml(model);
  expect(html).toContain("users-admin-table");
  expect(html).toContain("No users");
  // No currentUser -> no invite form rendered.
  expect(html).not.toContain('data-users-admin-form="invite"');
});

// ── Slice I1: the trusted-team refusal is shown in plain words ───────────────

test("usersAdminHtml: team_requires_isolation is shown as a plain sentence, not the code", () => {
  const html = usersAdminHtml(
    buildUsersView({ currentUser: owner, users: [ownerRow] }),
    { error: "team_requires_isolation" },
  );
  expect(html).toContain('class="users-admin-error" role="alert"');
  expect(html).toContain(
    "This server keeps everyone under one Unix account, so it does not add more people.",
  );
  expect(html).toContain("DECKTERM_TRUSTED_TEAM=1");
  expect(html).not.toContain("&gt;team_requires_isolation&lt;");
});

// ── "An administrator sees and ends": the Sessions list (slice 6) ───────────
//
// docs/plans/2026-12-12-admin-see-and-end-design.md sections 4 and 7: one row
// per live session from GET /api/admin/sessions, one End action behind a
// confirmation that names the person, and no way to open or attach.

const NOW = Date.UTC(2026, 11, 12, 12, 0, 0);
const MIN = 60_000;

const memberSession = {
  id: "term_member",
  userId: "member-1",
  displayName: "Member One",
  email: "member@example.com",
  startedAt: NOW - (2 * 60 + 5) * MIN,
  lastActivityAt: NOW - 3 * MIN,
  agentName: "claude",
  status: "needs-you",
  running: true,
  folder: "projects",
  attached: true,
};

const ownSession = {
  id: "term_own",
  userId: "owner-1",
  displayName: "Owner Person",
  email: "owner@example.com",
  startedAt: NOW - 30 * 1000,
  lastActivityAt: NOW,
  agentName: null,
  status: null,
  running: false,
  folder: null,
  attached: false,
};

test("buildSessionRows renders person, since, agent, status and an End action, never Open", () => {
  const rows = buildSessionRows([memberSession, ownSession], {
    currentUserId: "owner-1",
    now: NOW,
  });
  expect(rows.length).toBe(2);

  const member = rows.find((r) => r.id === "term_member");
  expect(member.person).toBe("Member One");
  expect(member.since).toBe("2 h 5 min ago");
  expect(member.agent).toBe("claude");
  expect(member.status).toBe("Needs you");
  expect(member.statusKind).toBe("needs-you");
  expect(member.attached).toBe("Yes");
  expect(member.folder).toBe("projects");
  expect(member.isOwn).toBe(false);
  expect(member.actions.map((a) => a.kind)).toEqual(["end"]);
  expect(member.actions[0].label).toBe("End");
  expect(member.actions[0].confirmText).toBe(
    "End this session of Member One? Their program stops; they can resume an agent conversation later.",
  );

  const own = rows.find((r) => r.id === "term_own");
  expect(own.person).toBe("Owner Person");
  expect(own.isOwn).toBe(true);
  expect(own.since).toBe("less than a minute ago");
  expect(own.agent).toBe("None");
  expect(own.status).toBe("");
  expect(own.attached).toBe("No");
  expect(own.folder).toBe("");
  expect(own.actions.map((a) => a.kind)).toEqual(["end"]);
  // Ending your own session clears its agent Resume data, so the
  // confirmation does not promise a resume.
  expect(own.actions[0].confirmText).toBe("End your own session? Its program stops.");

  // No row offers a way into the terminal.
  for (const row of rows) {
    const text = JSON.stringify(row).toLowerCase();
    expect(text).not.toContain("open");
    expect(text).not.toContain("attach\"");
    for (const action of row.actions) {
      expect(["open", "attach", "write", "resize"]).not.toContain(action.kind);
    }
  }
});

test("buildSessionRows: a session of nobody in the users table falls back to the user id, and unknown fields never show", () => {
  const rows = buildSessionRows(
    [
      {
        id: "term_legacy",
        userId: "legacy-actor",
        displayName: null,
        email: null,
        startedAt: NOW - 3 * 24 * 60 * MIN - 4 * 60 * MIN,
        lastActivityAt: 0,
        agentName: "codex",
        status: "SECRET-not-an-enum",
        folder: "home",
        attached: false,
        attention: "SECRET-attention",
      },
    ],
    { currentUserId: "owner-1", now: NOW },
  );
  expect(rows[0].person).toBe("legacy-actor");
  expect(rows[0].since).toBe("3 d 4 h ago");
  expect(rows[0].status).toBe("");
  expect(JSON.stringify(rows)).not.toContain("SECRET");
  expect(buildSessionRows(null)).toEqual([]);
});

// A minimal DOM: enough for renderSessionsSection, and innerHTML throws so
// the test proves values only ever reach the page as text.
function fakeDocument() {
  class El {
    constructor(tag) {
      this.tagName = tag.toUpperCase();
      this.children = [];
      this.attributes = {};
      this.dataset = {};
      this.className = "";
      this._text = "";
    }
    appendChild(child) {
      this.children.push(child);
      return child;
    }
    append(...nodes) {
      for (const node of nodes) {
        this.appendChild(typeof node === "string" ? doc.createTextNode(node) : node);
      }
    }
    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }
    getAttribute(name) {
      return this.attributes[name] ?? null;
    }
    set textContent(value) {
      this.children = [];
      this._text = String(value);
    }
    get textContent() {
      return this._text + this.children.map((c) => c.textContent).join("");
    }
    set innerHTML(_value) {
      throw new Error("innerHTML must not be used for the sessions list");
    }
    all() {
      return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))];
    }
  }
  const doc = {
    createElement: (tag) => new El(tag),
    createTextNode: (text) => ({ textContent: String(text) }),
  };
  return doc;
}

test("renderSessionsSection builds the list as text nodes, with End, Refresh and the confirmation, never Open", () => {
  const doc = fakeDocument();
  const hostile = {
    ...memberSession,
    displayName: '<img src=x onerror="alert(1)">',
  };
  const rows = buildSessionRows([hostile, ownSession], {
    currentUserId: "owner-1",
    now: NOW,
  });
  const section = renderSessionsSection(doc, rows, {
    confirmingId: "term_member",
  });
  const nodes = section.all();
  const text = section.textContent;

  expect(text).toContain("Sessions");
  expect(text).toContain('<img src=x onerror="alert(1)">');
  expect(text).toContain("2 h 5 min ago");
  expect(text).toContain("Needs you");
  expect(text).toContain(
    'End this session of <img src=x onerror="alert(1)">? Their program stops; they can resume an agent conversation later.',
  );

  const buttons = nodes.filter((n) => n.tagName === "BUTTON");
  const actions = buttons.map((b) => b.dataset.sessionAction).sort();
  expect(actions).toEqual(["cancel", "confirm-end", "end", "end", "refresh"]);
  for (const b of buttons) {
    expect(b.type).toBe("button");
    expect(/open|attach/i.test(b.textContent)).toBe(false);
  }
  const confirm = buttons.find((b) => b.dataset.sessionAction === "confirm-end");
  expect(confirm.dataset.sessionId).toBe("term_member");
  expect(nodes.some((n) => n.getAttribute?.("role") === "alertdialog")).toBe(true);

  // Empty list and an error, both as text.
  const empty = renderSessionsSection(doc, [], { error: "load_failed" });
  expect(empty.textContent).toContain("No sessions are running.");
  expect(empty.all().some((n) => n.getAttribute?.("role") === "alert")).toBe(true);
});

// ── Company sign-in (slice O7): adding a person by object ID ────────────────

import {
  UsersAdminController,
  buildOidcInvitePayload,
  buildAccessInvitePayload,
  inviteFormHtml,
  isObjectId,
} from "./users-admin.js";

const OBJECT_ID = "1111aaaa-2222-4333-8444-55555555cafe";

function inviteForm(values) {
  const elements = {};
  for (const [name, value] of Object.entries(values)) elements[name] = { value };
  return { elements, reset() {} };
}

function recordingFetch() {
  const calls = [];
  const fetchImpl = async (path, init = {}) => {
    calls.push({
      path,
      method: init.method || "GET",
      body: init.body ? JSON.parse(init.body) : undefined,
    });
    return new Response(JSON.stringify(path === "/api/users" ? { users: [] } : {}), {
      status: 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

test("OIDC mode shows the object ID form and rejects a non-GUID", async () => {
  const owner = { id: "owner-1", role: "owner", disabled: false };
  const model = buildUsersView({ currentUser: owner, users: [], signInMode: "oidc" });
  expect(model.inviteProvider).toBe("oidc");
  const html = usersAdminHtml(model);
  expect(html).toContain('name="objectId"');
  expect(html).toContain('data-invite-provider="oidc"');
  expect(html).toContain("Add person");
  // No Cloudflare fields: the issuer is the server's configured one.
  expect(html).not.toContain('name="provider"');
  expect(html).not.toContain('name="issuer"');
  expect(html).not.toContain('name="subject"');
  // The role choice follows the same owner rule as before.
  expect(html).toContain('<option value="admin">admin</option>');
  const asAdmin = usersAdminHtml(
    buildUsersView({ currentUser: { id: "a", role: "admin", disabled: false }, signInMode: "oidc" }),
  );
  expect(asAdmin).not.toContain('<option value="admin">admin</option>');

  expect(isObjectId(OBJECT_ID)).toBe(true);
  expect(isObjectId(OBJECT_ID.toUpperCase())).toBe(true);
  for (const bad of ["", "not-a-guid", `{${OBJECT_ID}}`, `oid:${OBJECT_ID}`, OBJECT_ID.slice(1), `${OBJECT_ID}x`, null]) {
    expect(isObjectId(bad)).toBe(false);
  }
  expect(buildOidcInvitePayload({ objectId: "  " })).toEqual({ ok: false, reason: "object_id_required" });
  expect(buildOidcInvitePayload({ objectId: "jane@example.com" })).toEqual({
    ok: false,
    reason: "object_id_invalid",
  });
  expect(buildOidcInvitePayload({ objectId: ` ${OBJECT_ID} `, role: "admin", email: "", displayName: " Jane " })).toEqual({
    ok: true,
    payload: { provider: "oidc", objectId: OBJECT_ID, email: undefined, displayName: "Jane", role: "admin" },
  });

  // The controller refuses a non-GUID before sending anything.
  const refused = recordingFetch();
  const controller = new UsersAdminController({
    fetchImpl: refused.fetchImpl,
    currentUser: owner,
    signInMode: "oidc",
  });
  await controller.handleInvite(inviteForm({ objectId: "not-a-guid", role: "member" }));
  expect(refused.calls).toEqual([]);
  expect(controller.error).toBe("object_id_invalid");
  const shown = usersAdminHtml(model, { error: controller.error });
  expect(shown).toContain("That is not an object ID");
  expect(shown).not.toContain(">object_id_invalid<");

  // A GUID is sent as provider oidc with the object ID and the role.
  const sent = recordingFetch();
  const adding = new UsersAdminController({
    fetchImpl: sent.fetchImpl,
    getCurrentUser: () => owner,
    getSignInMode: () => "oidc",
  });
  await adding.handleInvite(inviteForm({ objectId: OBJECT_ID, role: "member", email: "", displayName: "" }));
  expect(sent.calls[0]).toEqual({
    path: "/api/users",
    method: "POST",
    body: { provider: "oidc", objectId: OBJECT_ID, role: "member" },
  });
  expect(adding.error).toBe(null);
});

test("Cloudflare Access mode: Add a person by the ID from Cloudflare Access, no provider or issuer field", async () => {
  const owner = { id: "owner-1", role: "owner", disabled: false };
  const before = buildUsersView({ currentUser: owner, users: [] });
  expect(before.inviteProvider).toBe("cloudflare_access");
  for (const signInMode of [undefined, null, "cloudflare_access", "OIDC", "tunnel"]) {
    const model = buildUsersView({ currentUser: owner, users: [], signInMode });
    expect(model.inviteProvider).toBe("cloudflare_access");
    expect(inviteFormHtml(model)).toBe(inviteFormHtml(before));
  }
  const html = inviteFormHtml(before);
  expect(html).toContain("Add a person");
  expect(html).toContain('data-invite-provider="cloudflare_access"');
  expect(html).toContain("ID from Cloudflare Access");
  expect(html).toMatch(/<input type="text" name="subject"[^>]* required \/>/);
  expect(html).toContain('name="email"');
  expect(html).toContain('name="displayName"');
  expect(html).toContain('name="role"');
  expect(html).toContain(
    "The person sees this ID on the page DeckTerm shows them after they pass Cloudflare Access, with a Copy button.",
  );
  expect(html).toContain(">Add person</button>");
  expect(html).not.toContain('name="provider"');
  expect(html).not.toContain('name="issuer"');
  expect(html).not.toContain('name="objectId"');
  expect(html).not.toContain("Invite user");
  // The role choice follows the same owner rule as before.
  expect(html).toContain('<option value="admin">admin</option>');
  const asAdmin = inviteFormHtml(
    buildUsersView({ currentUser: { id: "a", role: "admin", disabled: false } }),
  );
  expect(asAdmin).not.toContain('<option value="admin">admin</option>');

  expect(buildAccessInvitePayload({ subject: "  " })).toEqual({ ok: false, reason: "subject_required" });
  expect(
    buildAccessInvitePayload({ subject: " sub-1 ", email: " a@example.com ", displayName: "", role: "admin" }),
  ).toEqual({
    ok: true,
    payload: { provider: "cloudflare_access", subject: "sub-1", email: "a@example.com", displayName: undefined, role: "admin" },
  });

  const { calls, fetchImpl } = recordingFetch();
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    document: { contains: () => true },
  });
  await controller.handleInvite(
    inviteForm({ subject: " sub-1 ", email: "", displayName: "", role: "member" }),
  );
  expect(calls[0]).toEqual({
    path: "/api/users",
    method: "POST",
    body: { provider: "cloudflare_access", subject: "sub-1", role: "member" },
  });

  // An empty ID is refused before anything is sent, in plain words.
  const refused = recordingFetch();
  const empty = new UsersAdminController({
    fetchImpl: refused.fetchImpl,
    currentUser: owner,
  });
  await empty.handleInvite(inviteForm({ subject: "  ", role: "member" }));
  expect(refused.calls).toEqual([]);
  expect(empty.error).toBe("subject_required");
  const shown = usersAdminHtml(before, { error: empty.error });
  expect(shown).toMatch(/Enter the person(&#39;|&#x27;|')s ID\./);
  expect(shown).not.toContain(">subject_required<");
});

test("adding a person in Cloudflare Access mode: the page checks the ID like the server, and refuses a pasted e-mail", async () => {
  const uuid = "1f6b2c3d-4e5f-4a6b-8c7d-9e0f1a2b3c4d";
  // A UUID builds the same payload as before.
  expect(buildAccessInvitePayload({ subject: ` ${uuid} `, role: "member" })).toEqual({
    ok: true,
    payload: { provider: "cloudflare_access", subject: uuid, email: undefined, displayName: undefined, role: "member" },
  });
  // 128 characters are accepted, 129 are not.
  expect(buildAccessInvitePayload({ subject: "x".repeat(128) }).ok).toBe(true);
  expect(buildAccessInvitePayload({ subject: "x".repeat(129) })).toEqual({ ok: false, reason: "subject_invalid" });
  // A space, a tab, a line break, a control character or a non-ASCII letter.
  for (const subject of ["ab cd", "ab\tcd", "ab\ncd", "ab\u0001cd", "ab\u007fcd", "caf\u00e9"]) {
    expect(buildAccessInvitePayload({ subject })).toEqual({ ok: false, reason: "subject_invalid" });
  }
  // An "@" is the pasted e-mail, checked before the general rule.
  expect(buildAccessInvitePayload({ subject: "person@example.com" })).toEqual({
    ok: false,
    reason: "subject_is_email",
  });
  expect(buildAccessInvitePayload({ subject: "a b@example.com" })).toEqual({
    ok: false,
    reason: "subject_is_email",
  });

  // Refused before anything is sent, shown as a sentence like the others.
  for (const [subject, reason, words] of [
    ["person@example.com", "subject_is_email", "That is an e-mail address, not the ID."],
    ["not an id", "subject_invalid", "That is not an ID from Cloudflare Access."],
  ]) {
    const refused = recordingFetch();
    const controller = new UsersAdminController({
      fetchImpl: refused.fetchImpl,
      currentUser: { id: "anonymous", role: "owner", disabled: false },
    });
    await controller.handleInvite(inviteForm({ subject, role: "member" }));
    expect(refused.calls).toEqual([]);
    expect(controller.error).toBe(reason);
    const shown = usersAdminHtml(
      buildUsersView({ currentUser: { id: "anonymous", role: "owner", disabled: false } }),
      { error: controller.error },
    );
    expect(shown).toContain(words);
    expect(shown).not.toContain(`>${reason}<`);
  }
});

test("the refusals of adding a person in Cloudflare Access mode have sentences", () => {
  expect(describeUsersError("subject_required")).toBe("Enter the person's ID.");
  expect(describeUsersError("subject_invalid")).toBe(
    "That is not an ID from Cloudflare Access. The ID is one word of at most 128 characters, without spaces; copy it from the person's 'You do not have a DeckTerm account yet' card.",
  );
  expect(describeUsersError("subject_is_email")).toBe(
    "That is an e-mail address, not the ID. DeckTerm recognises a person by the ID on their 'You do not have a DeckTerm account yet' card; ask them to copy it from there.",
  );
  expect(describeUsersError("issuer_not_configured")).toBe(
    "This server has no Cloudflare Access team name set (CF_ACCESS_TEAM_NAME), so it cannot add people. An administrator of the server sets it in the settings file and restarts DeckTerm.",
  );
  expect(describeUsersError("issuer_mismatch")).toBe(
    "The request named another Cloudflare Access team than this server uses. Reload the page and try again.",
  );
  expect(describeUsersError("provider_not_supported")).toBe(
    "This server does not add people this way. Reload the page and try again.",
  );
  // identity_exists keeps its shared sentence (web/access-denied.js).
  expect(describeUsersError("identity_exists")).toBe("This person is already on the list.");
});

// ── Slice U1: Unix account links, folders in words, adding a person in one
// step, and a table that fits (Settings, Users for a company server) ──────

import {
  buildFolderAccess,
  describeUsersError,
} from "./users-admin.js";

const FOLDERS = [
  { id: "root_projects", name: "projects", path: "/srv/projects", status: "active", warning: null },
  { id: "root_data", name: "data", path: "/srv/data", status: "active", warning: null },
  { id: "root_gone", name: "old", path: "/srv/old", status: "missing", warning: null },
];

// One row's HTML: from its data-user-row up to the next person's.
function rowHtml(html, id) {
  const start = html.indexOf(`data-user-row="${id}"`);
  expect(start).toBeGreaterThan(-1);
  const next = html.indexOf('data-user-row="', start + 1);
  return html.slice(start, next === -1 ? undefined : next);
}

// A fetch that answers per "METHOD path" and records every call.
function routedFetch(routes) {
  const calls = [];
  const fetchImpl = async (path, init = {}) => {
    const method = init.method || "GET";
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ path, method, body });
    let answer = routes[`${method} ${path}`] ?? { status: 200, body: {} };
    if (typeof answer === "function") answer = await answer(body);
    return new Response(JSON.stringify(answer.body ?? {}), {
      status: answer.status ?? 200,
      headers: { "Content-Type": "application/json" },
    });
  };
  return { calls, fetchImpl };
}

function refusal(reason, status = 400) {
  return { status, body: { error: reason, reason } };
}

const member2Row = { ...memberRow, id: "member-2", email: "member2@example.com", displayName: "Member Two" };
const member3Row = { ...memberRow, id: "member-3", email: "member3@example.com", displayName: "Member Three" };

test("isolation on: the owner sees each person's Unix account link, with Link, Suspend, Reactivate and Remove link", () => {
  const model = buildUsersView({
    currentUser: owner,
    users: [ownerRow, memberRow, member2Row, member3Row],
    folders: FOLDERS,
    isolation: true,
    mappingsByUser: {
      "member-1": {
        userId: "member-1",
        osUsername: "alice",
        status: "active",
        suspendReason: null,
        probe: { exists: true, uid: 1001, gid: 1001, drift: false, eligible: true, reason: null },
      },
      "member-2": {
        userId: "member-2",
        osUsername: "bob",
        status: "suspended",
        suspendReason: "owner_suspended",
        probe: { exists: true, uid: 1002, gid: 1002, drift: false, eligible: true, reason: null },
      },
    },
  });
  expect(model.showAccounts).toBe(true);
  const html = usersAdminHtml(model);

  const linked = rowHtml(html, "member-1");
  expect(linked).toContain("Unix account");
  expect(linked).toContain("Linked to <strong>alice</strong>");
  expect(linked).toContain('data-account-action="suspend"');
  expect(linked).toContain('data-account-action="remove"');
  expect(linked).not.toContain('data-account-action="reactivate"');

  const suspended = rowHtml(html, "member-2");
  expect(suspended).toContain("Linked to <strong>bob</strong>");
  expect(suspended).toContain("Suspended");
  expect(suspended).toContain('data-account-action="reactivate"');
  expect(suspended).toContain('data-account-action="remove"');
  expect(suspended).not.toContain('data-account-action="suspend"');

  const unlinked = rowHtml(html, "member-3");
  expect(unlinked).toContain("Not linked");
  expect(unlinked).toContain('data-users-admin-form="account-link"');
  expect(unlinked).toContain('name="osUsername"');

  // The owner's own row can be linked too (their shells run under it as well).
  expect(rowHtml(html, "owner-1")).toContain('data-users-admin-form="account-link"');

  // A link the server probe finds changed, and links that could not be read.
  const drifted = usersAdminHtml(
    buildUsersView({
      currentUser: owner,
      users: [memberRow],
      isolation: true,
      mappingsByUser: {
        "member-1": {
          userId: "member-1",
          osUsername: "alice",
          status: "active",
          probe: { exists: false, uid: -1, gid: -1, drift: true, eligible: false, reason: "account_missing" },
        },
      },
    }),
  );
  expect(drifted).toContain("The account has changed on the server since it was linked");
  // A link whose account could not be checked just now is not called changed.
  const unchecked = usersAdminHtml(
    buildUsersView({
      currentUser: owner,
      users: [memberRow],
      isolation: true,
      mappingsByUser: {
        "member-1": {
          userId: "member-1",
          osUsername: "alice",
          status: "active",
          probe: { exists: null, uid: null, gid: null, drift: false, eligible: null, reason: "account_unchecked" },
        },
      },
    }),
  );
  expect(unchecked).toContain("The server could not check this account just now");
  expect(unchecked).not.toContain("has changed on the server");
  expect(unchecked).not.toContain("no longer meets the rules");
  const unread = usersAdminHtml(
    buildUsersView({ currentUser: owner, users: [memberRow], isolation: true, mappingsByUser: null }),
  );
  expect(unread).toContain("The link could not be read");
});

test("isolation off (or anyone but the owner): the Unix account part is not shown at all, and the links are not read", async () => {
  for (const variant of [
    { currentUser: owner, isolation: false },
    { currentUser: owner },
    { currentUser: admin, isolation: true },
  ]) {
    const model = buildUsersView({ ...variant, users: [ownerRow, memberRow], folders: FOLDERS });
    expect(model.showAccounts).toBe(false);
    const html = usersAdminHtml(model);
    expect(html).not.toContain("Unix account");
    expect(html).not.toContain("data-account-action");
    expect(html).not.toContain('data-users-admin-form="account-link"');
    expect(html).not.toContain('name="osUsername"');
  }

  const off = routedFetch({
    "GET /api/users": { body: { users: [ownerRow, memberRow] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: false } } },
  });
  const controller = new UsersAdminController({ fetchImpl: off.fetchImpl, currentUser: owner });
  await controller.refresh();
  expect(controller.managesAccounts).toBe(false);
  expect(off.calls.some((c) => c.path === "/api/os-mappings")).toBe(false);

  const on = routedFetch({
    "GET /api/users": { body: { users: [ownerRow, memberRow] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: true } } },
    "GET /api/os-mappings": { body: { mappings: [] } },
  });
  const ownerController = new UsersAdminController({ fetchImpl: on.fetchImpl, currentUser: owner });
  await ownerController.refresh();
  expect(ownerController.managesAccounts).toBe(true);
  expect(on.calls.some((c) => c.path === "/api/os-mappings" && c.method === "GET")).toBe(true);
});

test("Unix account actions call the link routes, and the server's refusals are plain sentences", async () => {
  const routes = {
    "GET /api/users": { body: { users: [ownerRow, memberRow] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: true } } },
    "GET /api/os-mappings": {
      body: { mappings: [{ userId: "member-1", osUsername: "alice", status: "active", probe: null }] },
    },
    "POST /api/os-mappings": refusal("account_missing"),
  };
  const { calls, fetchImpl } = routedFetch(routes);
  const toasts = [];
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    toast: { show: (t) => toasts.push(t) },
  });
  controller.confirmAction = () => true;
  await controller.refresh();

  await controller.handleAccountLink("member-1", " ghost ");
  expect(calls).toContainEqual({
    path: "/api/os-mappings",
    method: "POST",
    body: { userId: "member-1", osUsername: "ghost" },
  });
  // Round 2: a refusal of a row's action is kept for that row (shown there).
  expect(controller.rowErrors["member-1"]).toEqual({ section: "account", reason: "account_missing" });
  expect(describeUsersError(controller.rowErrors["member-1"].reason)).toContain(
    "There is no Unix account with that name on this server.",
  );

  // An empty name is refused before sending.
  const before = calls.length;
  await controller.handleAccountLink("member-1", "  ");
  expect(calls.length).toBe(before);
  expect(describeUsersError(controller.rowErrors["member-1"].reason)).toContain("Enter the name");

  for (const [reason, words] of [
    ["ineligible:missing_required_group", "not in the group this server allows"],
    ["uid_already_mapped", "already linked to another person"],
    ["account_held", "still holds this Unix account"],
    ["mapping_exists", "already linked to another Unix account"],
    ["account_has_processes", "still runs on the server"],
    ["live_brokered_sessions", "still running under that account"],
    ["drift", "has changed on the server"],
  ]) {
    const text = describeUsersError(reason);
    expect(text).toContain(words);
    expect(text).not.toContain(reason);
  }

  // Suspend, reactivate and remove go to their routes, each with a toast.
  routes["POST /api/os-mappings/member-1/suspend"] = { body: { mapping: {} } };
  routes["POST /api/os-mappings/member-1/reactivate"] = { body: { mapping: {} } };
  routes["DELETE /api/os-mappings/member-1"] = { body: { ok: true } };
  await controller.handleAccountAction("suspend", "member-1");
  await controller.handleAccountAction("reactivate", "member-1");
  await controller.handleAccountAction("remove", "member-1");
  const actions = calls
    .filter((c) => c.path.startsWith("/api/os-mappings/"))
    .map((c) => `${c.method} ${c.path}`);
  expect(actions).toEqual([
    "POST /api/os-mappings/member-1/suspend",
    "POST /api/os-mappings/member-1/reactivate",
    "DELETE /api/os-mappings/member-1",
  ]);
  expect(toasts.map((t) => t.title)).toEqual(["Link suspended", "Link reactivated", "Link removed"]);
  expect(controller.error).toBe(null);
  expect(controller.rowErrors).toEqual({});

  // A refused removal says why and re-reads the list (the link may be blocked).
  routes["DELETE /api/os-mappings/member-1"] = refusal("account_has_processes", 409);
  const reads = calls.filter((c) => c.path === "/api/users").length;
  await controller.handleAccountAction("remove", "member-1");
  expect(controller.rowErrors["member-1"]).toEqual({ section: "account", reason: "account_has_processes" });
  expect(calls.filter((c) => c.path === "/api/users").length).toBe(reads + 1);
});

test("Give folder grants the right to use the folder and to open terminals in one action; the row says it in words; Take away revokes both", async () => {
  const grantsByUser = {
    "member-1": [
      { id: "g1", capability: "root.use", resourceType: "root", resourceId: "root_projects" },
      { id: "g2", capability: "terminal.create", resourceType: "root", resourceId: "root_projects" },
      { id: "g3", capability: "root.use", resourceType: "root", resourceId: "root_data" },
      { id: "g4", capability: "terminal.attach", resourceType: "terminal", resourceId: "term_1" },
    ],
  };
  const html = usersAdminHtml(
    buildUsersView({ currentUser: admin, users: [ownerRow, memberRow, member2Row], grantsByUser, folders: FOLDERS }),
  );
  const row = rowHtml(html, "member-1");
  const folders = row.slice(row.indexOf('data-user-folders="member-1"'), row.indexOf("<details"));
  expect(folders).toContain("Can open terminals in projects");
  expect(folders).toContain("Can use the files in data, but cannot open terminals there");
  expect(folders).toContain('data-folder-action="take" data-user-id="member-1" data-root-id="root_projects"');
  // The choice offers what is not fully given yet, and only folders that exist.
  expect(folders).toContain('data-users-admin-form="folder-give"');
  expect(folders).toContain('<option value="root_data">data</option>');
  expect(folders).not.toContain('<option value="root_projects">');
  expect(folders).not.toContain('<option value="root_gone">');
  // Words, not capability names or ids.
  expect(folders).not.toContain("terminal.create");
  expect(folders).not.toContain("root.use");
  expect(folders).not.toContain(">root_projects<");
  // The fine-grained list stays available.
  expect(row).toContain("Individual permissions (advanced)");
  expect(row).toContain('data-grant-id="g4"');

  expect(rowHtml(html, "member-2")).toContain("No folder yet: this person cannot open a terminal.");
  expect(rowHtml(html, "owner-1")).toContain("Can open terminals in every folder (owner).");
  expect(
    buildFolderAccess(
      [
        { id: "x1", capability: "root.use", resourceType: "root", resourceId: "root_unknown" },
        { id: "x2", capability: "terminal.create", resourceType: "root", resourceId: "root_unknown" },
      ],
      FOLDERS,
    )[0].sentence,
  ).toBe("Can open terminals in a folder that is no longer registered");

  const { calls, fetchImpl } = routedFetch({
    "GET /api/users": { body: { users: [memberRow] } },
    "GET /api/grants?userId=member-1": { body: { grants: [grantsByUser["member-1"][2]] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS } },
    "POST /api/grants": { body: { grantId: "g_new" } },
    "DELETE /api/grants/g3": { body: { ok: true } },
  });
  const toasts = [];
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: admin,
    toast: { show: (t) => toasts.push(t) },
  });
  controller.confirmAction = () => true;
  await controller.refresh();

  // data: root.use is held, so only terminal.create is added.
  await controller.handleFolderGive("member-1", "root_data");
  // projects: nothing held, so both, the right to use the folder first.
  await controller.handleFolderGive("member-1", "root_projects");
  expect(calls.filter((c) => c.method === "POST" && c.path === "/api/grants").map((c) => c.body)).toEqual([
    { userId: "member-1", capability: "terminal.create", resourceType: "root", resourceId: "root_data" },
    { userId: "member-1", capability: "root.use", resourceType: "root", resourceId: "root_projects" },
    { userId: "member-1", capability: "terminal.create", resourceType: "root", resourceId: "root_projects" },
  ]);
  expect(toasts.at(-1)).toMatchObject({
    kind: "success",
    title: "Folder given",
    body: "Member One can now open terminals in projects.",
  });

  await controller.handleFolderTake("member-1", "root_data");
  expect(calls.filter((c) => c.method === "DELETE").map((c) => c.path)).toEqual(["/api/grants/g3"]);
  expect(toasts.at(-1).title).toBe("Folder taken away");
  expect(controller.error).toBe(null);
});

test("Add a person gives a folder and links the Unix account in the same step; a failed later step keeps the person and says what to do", async () => {
  const routes = {
    "GET /api/users": { body: { users: [ownerRow] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: true } } },
    "GET /api/os-mappings": { body: { mappings: [] } },
    "POST /api/users": {
      body: { user: { id: "member-9", email: "new@example.com", displayName: null, role: "member" } },
    },
    "POST /api/grants": { body: { grantId: "g_new" } },
    "POST /api/os-mappings": refusal("ineligible:missing_required_group"),
  };
  const { calls, fetchImpl } = routedFetch(routes);
  const toasts = [];
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    signInMode: "oidc",
    toast: { show: (t) => toasts.push(t) },
  });
  await controller.refresh();

  // The object-ID form offers the folder and the Unix account.
  const form = inviteFormHtml(
    buildUsersView({ currentUser: owner, signInMode: "oidc", folders: FOLDERS, isolation: true }),
  );
  expect(form).toContain('name="rootId"');
  expect(form).toContain('<option value="root_projects">projects</option>');
  expect(form).not.toContain('<option value="root_gone">');
  expect(form).toContain('name="osUsername"');

  await controller.handleInvite(
    inviteForm({
      objectId: OBJECT_ID,
      role: "member",
      email: "new@example.com",
      displayName: "",
      rootId: "root_projects",
      osUsername: "newbie",
    }),
  );
  const posts = calls.filter((c) => c.method === "POST");
  expect(posts.map((c) => c.path)).toEqual(["/api/users", "/api/grants", "/api/grants", "/api/os-mappings"]);
  expect(posts[0].body).toEqual({ provider: "oidc", objectId: OBJECT_ID, email: "new@example.com", role: "member" });
  expect(posts[1].body).toEqual({ userId: "member-9", capability: "root.use", resourceType: "root", resourceId: "root_projects" });
  expect(posts[2].body).toEqual({ userId: "member-9", capability: "terminal.create", resourceType: "root", resourceId: "root_projects" });
  expect(posts[3].body).toEqual({ userId: "member-9", osUsername: "newbie" });
  expect(controller.error).toContain("new@example.com was added.");
  expect(controller.error).toContain("The Unix account newbie was not linked:");
  expect(controller.error).toContain("not in the group this server allows");
  expect(controller.error).toContain("in their row below and press Link.");
  expect(controller.error).not.toContain("was not given");
  expect(toasts.at(-1).kind).toBe("warning");

  // The e-mail form: the folder step fails, the person is still added.
  routes["POST /api/grants"] = refusal("team_requires_isolation", 409);
  const plain = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    document: { contains: () => true },
    toast: { show: (t) => toasts.push(t) },
  });
  await plain.refresh();
  await plain.handleInvite(
    inviteForm({ subject: "sub-9", email: "new@example.com", displayName: "New One", role: "member", rootId: "root_projects" }),
  );
  expect(plain.error).toContain("New One was added.");
  expect(plain.error).toContain("The folder projects was not given:");
  expect(plain.error).toContain("one Unix account");
  expect(plain.error).toContain("press Give folder.");

  // All steps done: one success toast that says what the person can do.
  routes["POST /api/grants"] = { body: { grantId: "g_ok" } };
  routes["GET /api/foundation/status"] = { body: { roots: FOLDERS } };
  const done = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    toast: { show: (t) => toasts.push(t) },
  });
  await done.refresh();
  const mappingPosts = calls.filter((c) => c.method === "POST" && c.path === "/api/os-mappings").length;
  await done.handleInvite(
    inviteForm({ subject: "sub-10", email: "", displayName: "New One", role: "member", rootId: "root_projects", osUsername: "ignored" }),
  );
  expect(done.error).toBe(null);
  // Isolation off: an account name in the form is never sent.
  expect(calls.filter((c) => c.method === "POST" && c.path === "/api/os-mappings").length).toBe(mappingPosts);
  expect(toasts.at(-1)).toMatchObject({
    kind: "success",
    title: "Person added",
    body: "New One was added. They can open terminals in projects.",
  });
});

test("the users table stacks to fit a narrow Settings window or a phone, and a person without a display name shows their e-mail once", async () => {
  const html = usersAdminHtml(
    buildUsersView({
      currentUser: owner,
      users: [
        { ...ownerRow, displayName: "owner@example.com" },
        { ...memberRow, displayName: null },
      ],
    }),
  );
  const ownerHtml = rowHtml(html, "owner-1");
  expect(ownerHtml.split(">owner@example.com<").length - 1).toBe(1);
  expect(ownerHtml).not.toContain("users-admin-user-name");
  expect(rowHtml(html, "member-1").split(">member@example.com<").length - 1).toBe(1);
  // A real name is still shown under the e-mail.
  expect(usersAdminHtml(buildUsersView({ currentUser: owner, users: [memberRow] }))).toContain(
    '<span class="users-admin-user-name">Member One</span>',
  );
  // Each cell carries its label for the stacked (card) layout.
  for (const label of ["User", "Role", "Status", "Live terminals", "Actions"]) {
    expect(ownerHtml).toContain(`data-label="${label}"`);
  }
  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  expect(css).toMatch(/\.users-admin-host \{[^}]*container: users-admin \/ inline-size;/);
  const block = css.slice(css.indexOf("@container users-admin (max-width"));
  expect(block).toContain(".users-admin-users .users-admin-table thead {\n    display: none;");
  expect(block).toContain("td[data-label]::before");
  expect(css).toMatch(/\.users-admin-user-email \{[^}]*overflow-wrap: anywhere;/);
});

// ── Round 2 of slice U1 (what the operator saw in a real browser) ──────────

test("round 2: a refused action pressed in a person's row is shown in that row, right below its buttons, and the top note stays empty", async () => {
  const routes = {
    "GET /api/users": { body: { users: [ownerRow, memberRow, member2Row, member3Row] } },
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: true } } },
    "GET /api/os-mappings": { body: { mappings: [] } },
    "POST /api/os-mappings": refusal("account_missing"),
    "POST /api/grants": refusal("team_requires_isolation", 409),
    "PATCH /api/users/member-1": refusal("owner_required", 403),
    "DELETE /api/grants/g9": refusal("grant_not_found", 404),
  };
  const { fetchImpl } = routedFetch(routes);
  const controller = new UsersAdminController({ fetchImpl, currentUser: owner });
  controller.confirmAction = () => true;
  await controller.refresh();
  const view = () =>
    usersAdminHtml(
      buildUsersView({
        currentUser: owner,
        users: controller.users,
        grantsByUser: controller.grantsByUser,
        folders: controller.folders,
        isolation: controller.isolation,
        mappingsByUser: controller.mappingsByUser,
        rowErrors: controller.rowErrors,
      }),
      { error: controller.error },
    );
  const alerts = (html) => html.split('role="alert"').length - 1;

  // Link, pressed in the fourth row.
  await controller.handleAccountLink("member-3", "ghost");
  expect(controller.error).toBe(null);
  let html = view();
  expect(alerts(html)).toBe(1);
  let row = rowHtml(html, "member-3");
  const form = row.indexOf('data-users-admin-form="account-link"');
  const alert = row.indexOf('data-row-error="account"');
  expect(form).toBeGreaterThan(-1);
  expect(alert).toBeGreaterThan(form);
  expect(row.slice(alert)).toMatch(/^data-row-error="account">There is no Unix account with that name on this server\./);
  expect(row).toContain('class="users-admin-error users-admin-row-error" role="alert" data-row-error="account"');

  // Give folder, pressed in the third row: its own section; the re-read
  // list (a successful refresh) cleared the fourth row's note.
  await controller.handleFolderGive("member-2", "root_projects");
  html = view();
  expect(alerts(html)).toBe(1);
  row = rowHtml(html, "member-2");
  expect(row.indexOf('data-row-error="folders"')).toBeGreaterThan(row.indexOf('data-users-admin-form="folder-give"'));
  expect(row).toContain("one Unix account");
  expect(rowHtml(html, "member-3")).not.toContain('role="alert"');

  // A role change: right under the person's main row.
  await controller.onChange({
    target: { closest: () => ({ dataset: { userId: "member-1" }, value: "admin" }) },
  });
  html = view();
  row = rowHtml(html, "member-1");
  const details = row.indexOf('data-user-details="member-1"');
  expect(row.indexOf('data-row-error="row"')).toBeGreaterThan(details);
  expect(row.indexOf('data-row-error="row"')).toBeLessThan(row.indexOf("data-user-account"));
  expect(row).toContain("Only the DeckTerm owner can change what an administrator may do.");
  // The third row keeps its own note until its next action.
  expect(rowHtml(html, "member-2")).toContain('data-row-error="folders"');

  // A grant revoke in the advanced list opens the list and shows it there.
  await controller.onClick({
    target: {
      closest: (selector) =>
        selector === '[data-grant-action="revoke"]'
          ? { dataset: { grantId: "g9", userId: "member-1" } }
          : null,
    },
  });
  row = rowHtml(view(), "member-1");
  expect(row).toContain('<details class="users-admin-advanced" open>');
  expect(row.indexOf('data-row-error="grants"')).toBeGreaterThan(row.indexOf("<details"));
  expect(row).toContain("That permission was already taken away.");

  // The row's next action that succeeds clears its note.
  routes["POST /api/os-mappings"] = { body: { mapping: {}, rootProvisioned: null } };
  await controller.handleAccountLink("member-1", "alice");
  expect(controller.rowErrors["member-1"]).toBeUndefined();
  expect(alerts(view())).toBe(0);
});

test("round 2: half-given folders do not say 'No folder yet'; the signed-in person's own row speaks to them; a review shows one Disable", () => {
  const halfGiven = {
    "member-1": [{ id: "g3", capability: "root.use", resourceType: "root", resourceId: "root_data" }],
  };
  const html = usersAdminHtml(
    buildUsersView({ currentUser: owner, users: [memberRow, member2Row], grantsByUser: halfGiven, folders: FOLDERS }),
  );
  const half = rowHtml(html, "member-1");
  expect(half).not.toContain("No folder yet");
  expect(half).toContain("Can use the files in data, but cannot open terminals there");
  expect(half).toContain(
    "Cannot open a terminal yet: none of these folders allows it. Choose one below and press Give folder.",
  );
  // The closing line comes after the folder lines.
  expect(half.indexOf("Cannot open a terminal yet")).toBeGreaterThan(half.indexOf("Can use the files in data"));
  const none = rowHtml(html, "member-2");
  expect(none).toContain("No folder yet: this person cannot open a terminal.");
  expect(none).not.toContain("Cannot open a terminal yet");

  // Own row (the owner, isolation on): "you".
  const own = usersAdminHtml(
    buildUsersView({
      currentUser: owner,
      users: [ownerRow, memberRow],
      isolation: true,
      mappingsByUser: {
        "member-1": { userId: "member-1", osUsername: "alice", status: "suspended", suspendReason: "owner_suspended" },
      },
    }),
  );
  expect(rowHtml(own, "owner-1")).toContain(
    "Not linked. You cannot open a terminal until your Unix account is linked.",
  );
  expect(rowHtml(own, "member-1")).toContain(
    "Suspended: this person cannot open a terminal until you reactivate the link.",
  );
  const ownSuspended = usersAdminHtml(
    buildUsersView({
      currentUser: owner,
      users: [ownerRow],
      isolation: true,
      mappingsByUser: {
        "owner-1": { userId: "owner-1", osUsername: "owner1", status: "suspended", suspendReason: "owner_suspended" },
      },
    }),
  );
  expect(ownSuspended).toContain("Suspended: you cannot open a terminal until the link is reactivated.");
  expect(ownSuspended).not.toContain("this person");
  // Someone else's unlinked row keeps the third-person wording.
  const other = usersAdminHtml(buildUsersView({ currentUser: owner, users: [member3Row], isolation: true, mappingsByUser: {} }));
  expect(other).toContain("Not linked. This person cannot open a terminal until you link their Unix account.");

  // An admin waiting for review: the three review buttons, one Disable.
  const review = rowHtml(
    usersAdminHtml(buildUsersView({ currentUser: owner, users: [unreviewedAdminRow, reviewedAdminRow] })),
    "admin-2",
  );
  expect(review.split(">Disable<").length - 1).toBe(1);
  expect(review).toContain('data-user-review-action="disable"');
  expect(review).toContain('data-user-review-action="keep_admin"');
  expect(review).toContain('data-user-review-action="make_member"');
  // A reviewed admin keeps the row's own Disable.
  const reviewed = rowHtml(
    usersAdminHtml(buildUsersView({ currentUser: owner, users: [unreviewedAdminRow, reviewedAdminRow] })),
    "admin-3",
  );
  expect(reviewed).toContain('data-user-action="toggle-disabled"');
});

test("round 2: wide layout keeps Role and Actions as table cells, no line between a person and their section, badges never wrap", async () => {
  const html = usersAdminHtml(buildUsersView({ currentUser: owner, users: [unreviewedAdminRow, memberRow] }));
  const row = rowHtml(html, "admin-2");
  expect(row).toMatch(/<td class="users-admin-role-cell" data-label="Role"><div class="users-admin-cell-inline">/);
  expect(row).toMatch(/<td class="users-admin-actions-cell" data-label="Actions"><div class="users-admin-cell-inline">/);
  expect(row).toContain('<tr class="users-admin-grants-row" data-user-details="admin-2">');

  const { readFileSync } = await import("node:fs");
  const css = readFileSync(new URL("./styles.css", import.meta.url), "utf8");
  const wide = css.slice(0, css.indexOf("@container users-admin (max-width"));
  // No flex on the table cells themselves (a flex cell is not a table cell).
  expect(wide).not.toMatch(/\.users-admin-actions-cell \{[^}]*display: flex/);
  expect(wide).not.toMatch(/\.users-admin-role-cell \{[^}]*display: flex/);
  expect(wide).toMatch(/\.users-admin-cell-inline \{[^}]*display: flex;[^}]*flex-wrap: wrap;/);
  // The person's main row draws no line; the section under it draws the one line.
  expect(wide).toMatch(/\.users-admin-users \.users-admin-row td \{\s*border-bottom: none;\s*\}/);
  expect(wide).toMatch(/\.users-admin-grants-row td \{[^}]*border-bottom: 1px solid/);
  expect(wide).toMatch(/\.users-admin-badge \{[^}]*white-space: nowrap;/);
});

// ── Settings search on the Users tab ───────────────────────────────────────
//
// The search box did nothing on the Users tab, and each keystroke mounted the
// panel again, which loaded every user and each user's grants again. Now the
// search filters the rows already loaded and makes no request.

import { readFileSync } from "node:fs";
import { filterUserRows } from "./users-admin.js";

test("filterUserRows keeps the rows whose name, e-mail address or role match", () => {
  const rows = [
    { id: "1", displayName: "Jana Nova", email: "jana@example.com", role: "admin" },
    { id: "2", displayName: "", email: "petr@example.com", role: "member" },
    { id: "3", displayName: "Owner", email: "", role: "owner" },
  ];
  expect(filterUserRows(rows, "").map((r) => r.id)).toEqual(["1", "2", "3"]);
  expect(filterUserRows(rows, "   ").map((r) => r.id)).toEqual(["1", "2", "3"]);
  expect(filterUserRows(rows, "JANA").map((r) => r.id)).toEqual(["1"]);
  expect(filterUserRows(rows, "petr@").map((r) => r.id)).toEqual(["2"]);
  expect(filterUserRows(rows, "member").map((r) => r.id)).toEqual(["2"]);
  expect(filterUserRows(rows, "nobody")).toEqual([]);
  expect(filterUserRows(undefined, "x")).toEqual([]);
});

test("search on the Users tab filters the loaded rows without a request", () => {
  const { calls, fetchImpl } = recordingFetch();
  const owner = { id: "owner-1", role: "owner", disabled: false };
  const controller = new UsersAdminController({ fetchImpl, currentUser: owner });
  controller.root = { innerHTML: "" };
  controller.users = [
    { id: "u1", displayName: "Jana Nova", email: "jana@example.com", role: "member" },
    { id: "u2", displayName: "Petr Svoboda", email: "petr@example.com", role: "member" },
  ];
  controller.setFilter("jana");
  expect(calls).toEqual([]);
  expect(controller.root.innerHTML).toContain("Jana Nova");
  expect(controller.root.innerHTML).not.toContain("Petr Svoboda");

  controller.setFilter("nobody");
  expect(controller.root.innerHTML).toContain("No users match your search.");

  controller.setFilter("");
  expect(controller.root.innerHTML).toContain("Jana Nova");
  expect(controller.root.innerHTML).toContain("Petr Svoboda");
  expect(calls).toEqual([]);
});

test("the Settings search box hands its text to the Users tab instead of rendering it again", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const start = app.indexOf('this.searchInputEl.addEventListener("input"');
  const handler = app.slice(start, app.indexOf("\n    });", start));
  expect(start).toBeGreaterThan(0);
  const filterAt = handler.indexOf("this.usersAdminController.setFilter(this.query)");
  expect(filterAt).toBeGreaterThan(0);
  expect(handler.indexOf("return;", filterAt)).toBeLessThan(handler.indexOf("this.renderList()"));
  // Opening the tab again starts from the search box's current text.
  const panel = app.slice(app.indexOf("\n  renderUsersPanel() {"), app.indexOf("\n  async loadServerConfig() {"));
  expect(panel).toContain("this.usersAdminController.setFilter(this.query);");
});

// ── Settings search on the Users tab: the sessions list and the label ──────
//
// The search filtered the people table only, and the box still said
// "Search settings". It now filters the sessions list too (by the person's
// name or e-mail address and by the folder) and says what it searches.

import { filterAdminSessions, settingsSearchLabel } from "./users-admin.js";

test("filterAdminSessions keeps the sessions whose person, e-mail address or folder match", () => {
  const legacy = { id: "term_legacy", userId: "legacy-actor", displayName: null, email: null, folder: "home" };
  const sessions = [memberSession, ownSession, legacy];
  const ids = (query) => filterAdminSessions(sessions, query).map((s) => s.id);
  expect(ids("")).toEqual(["term_member", "term_own", "term_legacy"]);
  expect(ids("   ")).toEqual(["term_member", "term_own", "term_legacy"]);
  expect(ids("MEMBER ONE")).toEqual(["term_member"]);
  expect(ids("owner@")).toEqual(["term_own"]);
  expect(ids("projects")).toEqual(["term_member"]);
  expect(ids("legacy")).toEqual(["term_legacy"]);
  expect(ids("nobody")).toEqual([]);
  expect(filterAdminSessions(undefined, "x")).toEqual([]);
});

test("renderSessionsSection says when no session matches the search", () => {
  const doc = fakeDocument();
  const text = renderSessionsSection(doc, [], { searching: true }).textContent;
  expect(text).toContain("No sessions match your search.");
  expect(text).not.toContain("No sessions are running.");
});

test("search on the Users tab also filters the sessions list without a request", () => {
  const { calls, fetchImpl } = recordingFetch();
  const owner = { id: "owner-1", role: "owner", disabled: false };
  const controller = new UsersAdminController({ fetchImpl, currentUser: owner, document: fakeDocument() });
  controller.root = { innerHTML: "" };
  const host = { node: null, replaceChildren(node) { this.node = node; } };
  controller.sessionsEl = host;
  controller.sessions = [memberSession, ownSession];

  controller.setFilter("projects");
  expect(host.node.textContent).toContain("Member One");
  expect(host.node.textContent).not.toContain("Owner Person");

  controller.setFilter("nobody");
  expect(host.node.textContent).toContain("No sessions match your search.");

  controller.setFilter("");
  expect(host.node.textContent).toContain("Member One");
  expect(host.node.textContent).toContain("Owner Person");
  expect(calls).toEqual([]);
});

test("the Settings search box says what it searches on the Users tab and goes back on another tab", () => {
  expect(settingsSearchLabel(true)).toBe("Search people and sessions");
  expect(settingsSearchLabel(false)).toBe("Search settings");
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const start = app.indexOf("\n  renderList() {");
  const body = app.slice(start, app.indexOf("\n  }\n", start));
  expect(start).toBeGreaterThan(0);
  const labelAt = body.indexOf("settingsSearchLabel?.(onUsersTab)");
  expect(labelAt).toBeGreaterThan(0);
  expect(body).toContain('setAttribute("placeholder", searchLabel)');
  expect(body).toContain('setAttribute("aria-label", searchLabel)');
  // Set before the Users tab returns early, so every tab sets its own label.
  expect(labelAt).toBeLessThan(body.indexOf("this.renderUsersPanel()"));
});


// M8: the people screen never shows a reason code as it is.
test("describeUsersError: the shared refusals explain identity, disabled and owner refusals", () => {
  const { describeUsersError } = require("./users-admin.js");
  expect(describeUsersError("identity_conflict")).toContain("Settings, Users");
  expect(describeUsersError("owner_immutable")).toBe(
    "The DeckTerm owner's own account cannot be changed or turned off.",
  );
  expect(describeUsersError("user_disabled")).toContain("turned off");
  // A code nobody explained yet: one plain sentence, not the code.
  const unknown = describeUsersError("reactivate_refused");
  expect(unknown).not.toContain("reactivate_refused");
  expect(unknown).toContain("Try again");
  // A sentence stays as it is.
  expect(describeUsersError("The person was not found.")).toBe("The person was not found.");
});

test("sessionErrorText: a refusal reads as a sentence, a bare HTTP failure without its code", () => {
  const { sessionErrorText } = require("./users-admin.js");
  expect(sessionErrorText("session_gone")).toBe("This session has already ended.");
  expect(sessionErrorText("missing_role")).toBe(
    "Your DeckTerm role does not allow this. Ask the DeckTerm owner.",
  );
  expect(sessionErrorText("request_failed_403")).toBe("Could not load or end the session. Try again.");
  expect(sessionErrorText("terminal_session_not_found")).toContain("Reload the page");
});

// End in the Sessions list: what the panel says when the server could not
// prove the stop, and when another view keeps the session.
function sessionsPanel(answers, routes = {}) {
  const queue = [...answers];
  const { calls, fetchImpl } = routedFetch({
    "GET /api/admin/sessions": { body: { sessions: [memberSession] } },
    "DELETE /api/terminals/term_member": () => queue.shift(),
    ...routes,
  });
  const toasts = [];
  const controller = new UsersAdminController({
    document: fakeDocument(),
    fetchImpl,
    currentUser: owner,
    toast: { show: (t) => toasts.push(t) },
  });
  let shown = null;
  controller.sessionsEl = {
    replaceChildren: (node) => {
      shown = node;
    },
    querySelector: () => null,
  };
  controller.sessions = [memberSession];
  const alerts = () =>
    shown.all().filter((n) => n.getAttribute?.("role") === "alert").map((n) => n.textContent);
  const endButtons = () =>
    shown.all().filter((n) => n.dataset?.sessionAction === "end" && !n.disabled);
  const ends = () => calls.filter((c) => c.method === "DELETE").length;
  return { controller, toasts, alerts, endButtons, ends };
}

function stopFailed(detail) {
  return {
    status: 503,
    body: {
      error: "Session not ended",
      reason: "session_stop_failed",
      message:
        "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.",
      detail,
    },
  };
}

for (const [detail, sentence] of [
  [
    "no_answer",
    "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.",
  ],
  [
    "revocation_unproven",
    "This session belongs to a person whose access was taken away, and the stop of their programs is not proven yet. Ending this one session cannot prove it. To repeat the stop, press Disable (or Disable again) for that person in the Users list.",
  ],
]) {
  test(`a failed End (${detail}) shows its sentence, keeps the row and can be tried again`, async () => {
    const panel = sessionsPanel([stopFailed(detail), { body: { ok: true } }]);
    panel.controller.confirmingSessionId = "term_member";
    await panel.controller.endSessionConfirmed("term_member");
    expect(panel.alerts()).toEqual([sentence]);
    expect(panel.toasts).toEqual([]);
    expect(panel.endButtons().map((b) => b.dataset.sessionId)).toEqual(["term_member"]);

    // The second try is sent, and its success takes the sentence away.
    await panel.controller.endSessionConfirmed("term_member");
    expect(panel.ends()).toBe(2);
    expect(panel.alerts()).toEqual([]);
    expect(panel.toasts).toHaveLength(1);
  });
}

test("a failed End shows the server's own sentence for an end that was not recorded", async () => {
  const message = "The session was closed, but its end could not be written down. End it once more.";
  const panel = sessionsPanel([
    { status: 503, body: { error: "Session end not recorded", reason: "end_not_recorded", message } },
  ]);
  await panel.controller.endSessionConfirmed("term_member");
  expect(panel.alerts()).toEqual([message]);
});

test("End says when the session is still open in another view, and otherwise that it has ended", async () => {
  const kept = sessionsPanel([{ body: { ok: true, sessionKept: true } }]);
  await kept.controller.endSessionConfirmed("term_member");
  expect(kept.toasts).toEqual([
    {
      key: "admin-session-ended",
      kind: "info",
      title: "Terminal closed",
      body: "Its session is still open in another view.",
    },
  ]);
  expect(kept.alerts()).toEqual([]);

  const ended = sessionsPanel([{ body: { ok: true } }]);
  await ended.controller.endSessionConfirmed("term_member");
  expect(ended.toasts).toEqual([
    {
      key: "admin-session-ended",
      kind: "success",
      title: "Session ended",
      body: "The session of Member One has ended.",
    },
  ]);
});

test("a failed End under per-user isolation says what else stops the programs, unless its cause has its own sentence", async () => {
  const general =
    "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.";
  const further =
    " If it keeps failing, disable the person or suspend their Unix account link; that stops everything they run through DeckTerm.";
  const alertAfterEnd = async (detail, isolation) => {
    const panel = sessionsPanel([stopFailed(detail)], {
      "GET /api/foundation/status": { body: { roots: [], isolation: { enabled: isolation } } },
    });
    await panel.controller.refresh();
    await panel.controller.endSessionConfirmed("term_member");
    expect(panel.endButtons().map((b) => b.dataset.sessionId)).toEqual(["term_member"]);
    return panel.alerts();
  };
  for (const detail of ["no_answer", "still_running", "unknown", "process_remains"]) {
    expect(await alertAfterEnd(detail, true)).toEqual([general + further]);
    expect(await alertAfterEnd(detail, false)).toEqual([general]);
  }
  for (const detail of ["revocation_unproven", "account_unavailable"]) {
    const [text] = await alertAfterEnd(detail, true);
    expect(text).not.toContain("If it keeps failing");
    expect(await alertAfterEnd(detail, false)).toEqual([text]);
  }
  // Nothing else that can fail in the list gets it.
  const { sessionErrorText } = require("./users-admin.js");
  expect(sessionErrorText({ reason: "end_not_recorded" }, { isolation: true })).toBe(
    "The session was stopped, but that could not be recorded. Try again.",
  );
  expect(sessionErrorText("session_gone", { isolation: true })).toBe("This session has already ended.");
});

test("a running session with no terminal shows as Not connected, with End as its only action", () => {
  const lost = { ...memberSession, status: null, agentName: null, attached: false, connected: false };
  const [row] = buildSessionRows([lost], { currentUserId: "owner-1", now: NOW });
  expect(row.status).toBe("Not connected");
  expect(row.actions.map((a) => a.kind)).toEqual(["end"]);

  const statusOf = (session) => {
    const section = renderSessionsSection(
      fakeDocument(),
      buildSessionRows([session], { currentUserId: "owner-1", now: NOW }),
    );
    const buttons = section.all().filter((n) => n.tagName === "BUTTON" && n.dataset.sessionId);
    expect(buttons.map((b) => [b.textContent, b.dataset.sessionAction])).toEqual([["End", "end"]]);
    return section.all().find((n) => n.dataset?.label === "Status");
  };
  const cell = statusOf(lost);
  expect(cell.textContent).toBe("Not connected");
  // The quiet badge the list already has for an idle agent.
  expect(cell.children[0].className).toBe("users-admin-badge users-admin-session-status idle");
  // A connected one, and one of a server that does not say, show their state.
  expect(statusOf({ ...memberSession, connected: true }).textContent).toBe("Needs you");
  expect(statusOf(memberSession).textContent).toBe("Needs you");
  expect(statusOf({ ...memberSession, status: null, connected: true }).textContent).toBe("—");
});

// What a person whose access was taken away may still run.

// The panel with real answers: the people, and what each request says.
async function usersPanel({ users, isolation = false, mappings = [], routes = {} }) {
  const all = {
    "GET /api/users": () => ({ body: { users } }),
    "GET /api/foundation/status": { body: { roots: FOLDERS, isolation: { enabled: isolation } } },
    "GET /api/os-mappings": () => ({ body: { mappings } }),
    ...routes,
  };
  const { calls, fetchImpl } = routedFetch(all);
  const toasts = [];
  const asked = [];
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    toast: { show: (t) => toasts.push(t) },
  });
  controller.root = {};
  controller.usersEl = { innerHTML: "" };
  controller.confirmAction = (text) => {
    asked.push(text);
    return true;
  };
  await controller.refresh();
  const row = (id) => rowHtml(controller.usersEl.innerHTML, id);
  const warnings = (id) =>
    [...row(id).matchAll(/<span data-revocation-warning="(\w+)">([^<]*)<\/span>/g)].map((m) => [m[1], m[2]]);
  // A click on the button of that person's row; it has to be there.
  const press = async (attribute, id) => {
    const [name, value] = attribute.split("=");
    const button = `${name}="${value}" data-user-id="${id}"`;
    expect(row(id)).toContain(button);
    const key = name.replace("data-", "").replace(/-(\w)/g, (_, c) => c.toUpperCase());
    await controller.onClick({
      target: {
        closest: (selector) =>
          selector === `[${name}="${value}"]` || selector === `[${name}]`
            ? { dataset: { [key]: value, userId: id } }
            : null,
      },
    });
  };
  return { controller, calls, toasts, asked, row, warnings, press, routes: all };
}

test("a disabled person with running sessions: the row says how many and offers Disable again beside Enable; nobody else's does", async () => {
  const { describeAction } = require("./feature-guide.js");
  const users = [
    { ...ownerRow, activeSessionCount: 2 },
    { ...memberRow, activeSessionCount: 3 },
    { ...member2Row, disabled: true, activeSessionCount: 2 },
    { ...member3Row, disabled: true, activeSessionCount: 1 },
    { ...member3Row, id: "member-4", disabled: true, activeSessionCount: 0 },
    // A server that does not say it.
    { ...member3Row, id: "member-5", disabled: true },
  ];
  const panel = await usersPanel({ users });
  const again = 'data-user-action="disable-again"';
  expect(panel.row("member-2")).toContain(">2 of their sessions may still be running.<");
  expect(panel.row("member-3")).toContain(">1 of their sessions may still be running.<");
  for (const id of ["member-2", "member-3"]) {
    const html = panel.row(id);
    expect(html).toMatch(/data-user-action="toggle-disabled"[^>]*>Enable<\/button><button[^>]*data-user-action="disable-again"[^>]*>Disable again</);
    expect(html).toContain(`title="${describeAction("users-disable-again")}"`);
  }
  expect(describeAction("users-disable-again")).not.toBe("");
  for (const id of ["owner-1", "member-1", "member-4", "member-5"]) {
    expect(panel.row(id)).not.toContain("may still be running");
    expect(panel.row(id)).not.toContain(again);
  }

  // An administrator reads it for another administrator, and may not act.
  const html = usersAdminHtml(
    buildUsersView({
      currentUser: admin,
      users: [{ ...reviewedAdminRow, disabled: true, activeSessionCount: 1 }],
      grantsByUser: {},
    }),
  );
  expect(html).toContain("1 of their sessions may still be running.");
  expect(html).not.toContain(again);
});

test("Disable again sends the disable once more, asks about the stop, and shows what the answer says", async () => {
  const users = [ownerRow, { ...memberRow, disabled: true, activeSessionCount: 2 }];
  const answers = [
    { body: { user: {}, revocation: { stopped: false, keptSessions: 2, retry: "manual" } } },
    { body: { user: {}, revocation: { stopped: true, keptSessions: 0, retry: "manual" } } },
  ];
  const panel = await usersPanel({
    users,
    isolation: true,
    routes: {
      "PATCH /api/users/member-1": () => {
        users[1].activeSessionCount = answers.length > 1 ? 2 : 0;
        return answers.shift();
      },
    },
  });
  await panel.press("data-user-action=disable-again", "member-1");
  expect(panel.calls.filter((c) => c.method === "PATCH")).toEqual([
    { path: "/api/users/member-1", method: "PATCH", body: { disabled: true } },
  ]);
  expect(panel.asked).toEqual([
    "Try again to stop everything this person still runs? They stay disabled.",
  ]);
  expect(panel.warnings("member-1")).toEqual([
    [
      "row",
      "Member One can no longer sign in, but 2 of their sessions could not be stopped and may still run. Press Disable again to retry.",
    ],
  ]);

  // The next one proves it: the warning, the line and the button go.
  await panel.press("data-user-action=disable-again", "member-1");
  expect(panel.calls.filter((c) => c.method === "PATCH")).toHaveLength(2);
  expect(panel.warnings("member-1")).toEqual([]);
  expect(panel.row("member-1")).not.toContain("may still be running");
  expect(panel.row("member-1")).not.toContain("disable-again");
  expect(panel.toasts).toEqual([]);
});

const CANNOT_SIGN_IN = "Member One can no longer sign in, but ";
const CANNOT_OPEN = "Member One can no longer open terminals, but ";
const NOT_PROVEN = "DeckTerm could not prove that everything they ran has stopped.";
for (const [name, revocation, afterDisable, afterSuspend] of [
  [
    "one session kept, tried again by hand",
    { stopped: false, keptSessions: 1, retry: "manual" },
    `${CANNOT_SIGN_IN}1 of their sessions could not be stopped and may still run. Press Disable again to retry.`,
    `${CANNOT_OPEN}1 of their sessions could not be stopped and may still run. Disable the person to stop everything they run.`,
  ],
  [
    "several kept, tried again by the server",
    { stopped: false, keptSessions: 3, retry: "automatic" },
    `${CANNOT_SIGN_IN}3 of their sessions could not be stopped and may still run. DeckTerm keeps trying.`,
    `${CANNOT_OPEN}3 of their sessions could not be stopped and may still run. DeckTerm keeps trying.`,
  ],
  [
    "every stop proven, but a session is still recorded",
    { stopped: true, keptSessions: 1, retry: "manual" },
    `${CANNOT_SIGN_IN}1 of their sessions could not be stopped and may still run. Press Disable again to retry.`,
    `${CANNOT_OPEN}1 of their sessions could not be stopped and may still run. Disable the person to stop everything they run.`,
  ],
  [
    "no session kept, the stop not proven",
    { stopped: false, keptSessions: 0, retry: "manual" },
    `${CANNOT_SIGN_IN}${NOT_PROVEN} Press Disable again to retry.`,
    `${CANNOT_OPEN}${NOT_PROVEN} Disable the person to stop everything they run.`,
  ],
  [
    "no session kept, not proven, tried again by the server",
    { stopped: false, keptSessions: 0, retry: "automatic" },
    `${CANNOT_SIGN_IN}${NOT_PROVEN} DeckTerm keeps trying.`,
    `${CANNOT_OPEN}${NOT_PROVEN} DeckTerm keeps trying.`,
  ],
  ["everything stopped", { stopped: true, keptSessions: 0, retry: "manual" }, null, null],
  ["a server that does not say", undefined, null, null],
]) {
  test(`taking access away, ${name}: what Disable, the review and Suspend say`, async () => {
    const link = { userId: "member-1", osUsername: "alice", status: "active", probe: null };
    const users = [ownerRow, { ...memberRow }];
    const panel = await usersPanel({
      users,
      isolation: true,
      mappings: [link],
      routes: {
        "PATCH /api/users/member-1": (body) => {
          users[1].disabled = body.disabled;
          return { body: { user: {}, ...(body.disabled ? { revocation } : {}) } };
        },
        "POST /api/os-mappings/member-1/suspend": () => {
          link.status = "suspended";
          return { body: { mapping: {}, revocation } };
        },
        "POST /api/os-mappings/member-1/reactivate": () => {
          link.status = "active";
          return { body: { mapping: {} } };
        },
      },
    });
    await panel.press("data-account-action=suspend", "member-1");
    expect(panel.warnings("member-1")).toEqual(afterSuspend ? [["account", afterSuspend]] : []);
    // "Link suspended" says that all is well, so it does not stand beside a warning.
    expect(panel.toasts.map((t) => t.title)).toEqual(afterSuspend ? [] : ["Link suspended"]);
    await panel.press("data-account-action=reactivate", "member-1");
    expect(panel.warnings("member-1")).toEqual([]);

    await panel.press("data-user-action=toggle-disabled", "member-1");
    expect(panel.warnings("member-1")).toEqual(afterDisable ? [["row", afterDisable]] : []);
    // The button the warning names is there while it stands.
    if (afterDisable) expect(panel.row("member-1")).toContain('data-user-action="disable-again"');
    // Reading the list again keeps the warning; Enable takes it away.
    await panel.controller.refresh();
    expect(panel.warnings("member-1")).toHaveLength(afterDisable ? 1 : 0);
    await panel.press("data-user-action=toggle-disabled", "member-1");
    expect(panel.warnings("member-1")).toEqual([]);

    // The review of an administrator that disables them.
    const admins = [ownerRow, { ...unreviewedAdminRow, displayName: "Member One" }];
    const review = await usersPanel({
      users: admins,
      routes: {
        "POST /api/users/admin-2/review": () => {
          Object.assign(admins[1], { disabled: true, multiuserReviewedAt: "2026-12-12T10:00:00.000Z" });
          return { body: { user: {}, revocation } };
        },
      },
    });
    await review.press("data-user-review-action=disable", "admin-2");
    expect(review.warnings("admin-2")).toEqual(afterDisable ? [["row", afterDisable]] : []);
  });
}

test("the warning after a Suspend names what the page offers: Disable again for a disabled person, the link itself for the owner", async () => {
  const revocation = { stopped: false, keptSessions: 1, retry: "manual" };
  const links = ["owner-1", "member-1"].map((userId) => ({
    userId,
    osUsername: userId === "owner-1" ? "olga" : "alice",
    status: "active",
    probe: null,
  }));
  const suspend = (link) => () => {
    link.status = "suspended";
    return { body: { mapping: {}, revocation } };
  };
  const panel = await usersPanel({
    users: [ownerRow, { ...memberRow, disabled: true, activeSessionCount: 1 }],
    isolation: true,
    mappings: links,
    routes: {
      "POST /api/os-mappings/owner-1/suspend": suspend(links[0]),
      "POST /api/os-mappings/member-1/suspend": suspend(links[1]),
      "DELETE /api/os-mappings/member-1": { body: { ok: true } },
    },
  });
  await panel.press("data-account-action=suspend", "member-1");
  expect(panel.warnings("member-1")[0][1]).toEndWith(" Press Disable again to retry.");
  expect(panel.row("member-1")).toContain('data-user-action="disable-again"');
  // A link is removed only once everything under it is stopped.
  await panel.press("data-account-action=remove", "member-1");
  expect(panel.warnings("member-1")).toEqual([]);

  await panel.press("data-account-action=suspend", "owner-1");
  expect(panel.warnings("owner-1")).toEqual([
    [
      "account",
      "Owner Person can no longer open terminals, but 1 of their sessions could not be stopped and may still run. Reactivate the link and press Suspend again to retry.",
    ],
  ]);
  expect(panel.row("owner-1")).toContain('data-account-action="reactivate"');
  expect(panel.row("owner-1")).not.toContain('data-user-action="disable-again"');
});

test("a warning stays until it is dismissed, is text, and a request that fails leaves it", async () => {
  const name = '<img src=x onerror="alert(1)">';
  const users = [ownerRow, { ...memberRow, displayName: name }];
  const panel = await usersPanel({
    users,
    routes: {
      "PATCH /api/users/member-1": () => {
        Object.assign(users[1], { disabled: true, activeSessionCount: 1 });
        return {
          body: { user: {}, revocation: { stopped: false, keptSessions: "<b>1</b>", retry: "<i>" } },
        };
      },
    },
  });
  await panel.press("data-user-action=toggle-disabled", "member-1");
  const html = panel.row("member-1");
  expect(html).not.toContain("<img");
  expect(html).not.toContain("<b>");
  expect(html).not.toContain("<i>");
  expect(html).toContain('class="users-admin-error users-admin-row-error" role="alert"');
  expect(panel.warnings("member-1")[0][1]).toContain(
    "&lt;img src=x onerror=&quot;alert(1)&quot;&gt; can no longer sign in, but DeckTerm could not prove",
  );

  panel.routes["PATCH /api/users/member-1"] = refusal("account_unchecked", 503);
  await panel.press("data-user-action=disable-again", "member-1");
  expect(panel.warnings("member-1")).toHaveLength(1);
  expect(panel.row("member-1")).toContain('data-row-error="row"');

  const sent = panel.calls.length;
  await panel.press("data-user-action=dismiss-warning", "member-1");
  expect(panel.warnings("member-1")).toEqual([]);
  expect(panel.calls.length).toBe(sent);
  // What the list itself knows stays.
  expect(panel.row("member-1")).toContain("1 of their sessions may still be running.");
  expect(panel.row("member-1")).toContain('data-user-action="disable-again"');
});

// Refresh above the Sessions list, as a click.
function pressRefresh(panel) {
  return panel.controller.onClick({
    target: {
      closest: (selector) =>
        selector === "[data-session-action]" ? { dataset: { sessionAction: "refresh" } } : null,
    },
  });
}

test("Refresh reads the people as well as the sessions", async () => {
  const users = [ownerRow, { ...memberRow, disabled: true, activeSessionCount: 1 }];
  const panel = await usersPanel({
    users,
    routes: { "GET /api/admin/sessions": { body: { sessions: [] } } },
  });
  expect(panel.row("member-1")).toContain("1 of their sessions may still be running.");
  users[1].activeSessionCount = 0;
  const before = panel.calls.length;
  await pressRefresh(panel);
  const asked = panel.calls.slice(before).map((c) => `${c.method} ${c.path}`);
  for (const request of ["GET /api/admin/sessions", "GET /api/users"]) {
    expect(asked.filter((a) => a === request)).toEqual([request]);
  }
  expect(panel.row("member-1")).not.toContain("may still be running");
  expect(accessButtons(panel.row("member-1"))).toEqual(["Enable"]);
});

for (const retry of ["automatic", "manual"]) {
  test(`a warning that names kept sessions (${retry} retry) stays while the list counts one and goes when it counts none`, async () => {
    const users = [ownerRow, { ...memberRow, activeSessionCount: 2 }];
    const panel = await usersPanel({
      users,
      routes: {
        "GET /api/admin/sessions": { body: { sessions: [] } },
        "PATCH /api/users/member-1": () => {
          users[1].disabled = true;
          return { body: { user: {}, revocation: { stopped: false, keptSessions: 2, retry } } };
        },
      },
    });
    await panel.press("data-user-action=toggle-disabled", "member-1");
    const [[, text]] = panel.warnings("member-1");
    expect(text).toContain("2 of their sessions could not be stopped");

    users[1].activeSessionCount = 1;
    await pressRefresh(panel);
    expect(panel.warnings("member-1")).toEqual([["row", text]]);
    expect(accessButtons(panel.row("member-1"))).toEqual(["Enable", "Disable again"]);

    // A list that could not be read says nothing about the sessions.
    users[1].activeSessionCount = 0;
    const people = panel.routes["GET /api/users"];
    panel.routes["GET /api/users"] = refusal("load_failed", 500);
    await pressRefresh(panel);
    expect(panel.warnings("member-1")).toHaveLength(1);

    panel.routes["GET /api/users"] = people;
    await pressRefresh(panel);
    expect(panel.warnings("member-1")).toEqual([]);
    expect(panel.row("member-1")).not.toContain("may still be running");
    expect(accessButtons(panel.row("member-1"))).toEqual(["Enable"]);
  });
}

test("a warning about a Suspend that names kept sessions goes with them too, and nobody else's warning does", async () => {
  const users = [
    ownerRow,
    { ...memberRow, activeSessionCount: 1 },
    { ...member2Row, activeSessionCount: 1 },
  ];
  const links = ["member-1", "member-2"].map((userId, n) => ({
    userId,
    osUsername: `user${n}`,
    status: "active",
    probe: null,
  }));
  const suspend = (link) => () => {
    link.status = "suspended";
    return {
      body: { mapping: {}, revocation: { stopped: false, keptSessions: 1, retry: "manual" } },
    };
  };
  const panel = await usersPanel({
    users,
    isolation: true,
    mappings: links,
    routes: {
      "POST /api/os-mappings/member-1/suspend": suspend(links[0]),
      "POST /api/os-mappings/member-2/suspend": suspend(links[1]),
    },
  });
  for (const id of ["member-1", "member-2"]) {
    await panel.press("data-account-action=suspend", id);
    expect(panel.warnings(id)).toHaveLength(1);
  }
  users[1].activeSessionCount = 0;
  await panel.controller.refresh();
  expect(panel.warnings("member-1")).toEqual([]);
  expect(panel.warnings("member-2")).toHaveLength(1);
});

test("a warning that names no session stays until it is dismissed, and Disable again with it", async () => {
  const users = [ownerRow, { ...memberRow, activeSessionCount: 0 }];
  const panel = await usersPanel({
    users,
    routes: {
      "GET /api/admin/sessions": { body: { sessions: [] } },
      "PATCH /api/users/member-1": () => {
        users[1].disabled = true;
        return {
          body: { user: {}, revocation: { stopped: false, keptSessions: 0, retry: "manual" } },
        };
      },
    },
  });
  await panel.press("data-user-action=toggle-disabled", "member-1");
  await pressRefresh(panel);
  await panel.controller.refresh();
  expect(panel.warnings("member-1")).toEqual([
    [
      "row",
      "Member One can no longer sign in, but DeckTerm could not prove that everything they ran has stopped. Press Disable again to retry.",
    ],
  ]);
  expect(accessButtons(panel.row("member-1"))).toEqual(["Enable", "Disable again"]);
  await panel.press("data-user-action=dismiss-warning", "member-1");
  expect(panel.warnings("member-1")).toEqual([]);
  expect(accessButtons(panel.row("member-1"))).toEqual(["Enable"]);
});

// While the server stops what a person runs: the row's buttons that take
// access away or give it back, as "label" or "label (off)".
function accessButtons(html) {
  return [...html.matchAll(/<button ([^>]*)>([^<]*)<\/button>/g)]
    .filter(([, attributes]) =>
      /data-(user-action|user-review-action|account-action)=/.test(attributes) &&
      !attributes.includes("dismiss-warning"))
    .map(([, attributes, label]) =>
      / disabled$/.test(attributes.replace(/"[^"]*"/g, "")) ? `${label} (off)` : label);
}

for (const [name, attribute, request, person, linkStatus, during, before] of [
  [
    "Disable",
    "data-user-action=toggle-disabled",
    "PATCH /api/users/p1",
    memberRow,
    "active",
    ["Stopping… (off)", "Suspend (off)", "Remove link (off)"],
    ["Disable", "Suspend", "Remove link"],
  ],
  [
    "Disable again",
    "data-user-action=disable-again",
    "PATCH /api/users/p1",
    { ...memberRow, disabled: true, activeSessionCount: 1 },
    "suspended",
    ["Enable (off)", "Stopping… (off)", "Reactivate (off)", "Remove link (off)"],
    ["Enable", "Disable again", "Reactivate", "Remove link"],
  ],
  [
    "the review that disables",
    "data-user-review-action=disable",
    "POST /api/users/p1/review",
    unreviewedAdminRow,
    "active",
    ["Keep admin (off)", "Make member (off)", "Stopping… (off)", "Suspend (off)", "Remove link (off)"],
    ["Keep admin", "Make member", "Disable", "Suspend", "Remove link"],
  ],
  [
    "Suspend",
    "data-account-action=suspend",
    "POST /api/os-mappings/p1/suspend",
    memberRow,
    "active",
    ["Disable (off)", "Stopping… (off)", "Remove link (off)"],
    ["Disable", "Suspend", "Remove link"],
  ],
]) {
  test(`while ${name} waits for the stops, its button says Stopping… and the row's access buttons are off; the answer brings them back`, async () => {
    const link = (userId) => ({ userId, osUsername: "alice", status: linkStatus, probe: null });
    const panel = await usersPanel({
      users: [ownerRow, { ...person, id: "p1" }, { ...person, id: "p2" }],
      isolation: true,
      mappings: [link("p1"), link("p2")],
    });
    const buttons = (id) => accessButtons(panel.row(id));
    const sheet = await Bun.file(new URL("./styles.css", import.meta.url)).text();
    expect(buttons("p1")).toEqual(before);
    const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

    for (const answer of [{ body: {} }, refusal("account_unchecked", 503)]) {
      let answerNow;
      panel.routes[request] = () => new Promise((resolve) => (answerNow = resolve));
      const pressed = panel.press(attribute, "p1");
      await settle();
      expect(buttons("p1")).toEqual(during);
      // They look off by the sheet's rule for a disabled button and keep their
      // size: the sessions list's class makes them larger on a phone.
      expect(panel.row("p1")).not.toContain("users-admin-session-btn");
      expect(sheet).toMatch(/\.users-admin-btn:disabled,\s*\.users-admin-session-btn:disabled \{\s*cursor: default;\s*opacity: 0\.6;\s*\}/);
      // Nobody else's row changes, and drawing the list again keeps it.
      expect(buttons("p2")).toEqual(before);
      panel.controller.setFilter("");
      expect(buttons("p1")).toEqual(during);

      // Until the list is read again the row still shows the old state, so
      // its buttons stay off that long.
      const people = panel.routes["GET /api/users"];
      let listNow;
      panel.routes["GET /api/users"] = () => new Promise((resolve) => (listNow = () => resolve(people())));
      answerNow(answer);
      await settle();
      if (!answer.status) {
        expect(buttons("p1")).toEqual(during);
        listNow();
      }
      await pressed;
      panel.routes["GET /api/users"] = people;
      expect(buttons("p1")).toEqual(before);
      expect(panel.row("p1").includes('role="alert"')).toBe(Boolean(answer.status));
    }
  });
}
