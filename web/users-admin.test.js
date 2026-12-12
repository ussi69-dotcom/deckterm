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
  expect(unreviewedRowHtml).toContain('data-user-action="toggle-disabled"');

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

test("Cloudflare mode form unchanged", async () => {
  const owner = { id: "owner-1", role: "owner", disabled: false };
  const before = buildUsersView({ currentUser: owner, users: [] });
  expect(before.inviteProvider).toBe("cloudflare_access");
  for (const signInMode of [undefined, null, "cloudflare_access", "OIDC", "tunnel"]) {
    const model = buildUsersView({ currentUser: owner, users: [], signInMode });
    expect(model.inviteProvider).toBe("cloudflare_access");
    expect(inviteFormHtml(model)).toBe(inviteFormHtml(before));
  }
  const html = inviteFormHtml(before);
  expect(html).toContain('name="provider" class="users-admin-input" value="cloudflare_access" readonly');
  expect(html).toContain('name="issuer"');
  expect(html).toContain('name="subject"');
  expect(html).not.toContain('name="objectId"');
  expect(html).toContain("Invite user");

  const { calls, fetchImpl } = recordingFetch();
  const controller = new UsersAdminController({
    fetchImpl,
    currentUser: owner,
    document: { contains: () => true },
  });
  await controller.handleInvite(
    inviteForm({ issuer: " team ", subject: " sub-1 ", email: "", displayName: "", role: "member" }),
  );
  expect(calls[0]).toEqual({
    path: "/api/users",
    method: "POST",
    body: { provider: "cloudflare_access", issuer: "team", subject: "sub-1", role: "member" },
  });
});
