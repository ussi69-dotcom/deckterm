import { test, expect } from "bun:test";
import { describeAccessDenied, planRefusalNotice } from "./access-denied";

test("no_matching_root explains the path and offers Setup", () => {
  const out = describeAccessDenied({
    error: "Forbidden path (no matching registered root)",
    reason: "no_matching_root",
    path: "/srv/elsewhere",
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text).toContain("/srv/elsewhere");
  expect(out.text.toLowerCase()).toContain("root");
});

test("no_matching_root without a path still explains", () => {
  const out = describeAccessDenied({
    error: "Forbidden path",
    reason: "no_matching_root",
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text.toLowerCase()).toContain("registered");
});

test("no_matching_root shows the server's detail naming the path and setting", () => {
  const out = describeAccessDenied({
    error: "Forbidden path",
    reason: "no_matching_root",
    path: "/srv/elsewhere",
    setting: "ALLOWED_FILE_ROOTS",
    message:
      '"/srv/elsewhere" is outside the allowed roots (ALLOWED_FILE_ROOTS) or does not exist. Use a path inside an allowed root, or add the directory to ALLOWED_FILE_ROOTS in the DeckTerm service environment and restart DeckTerm.',
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text).toContain("/srv/elsewhere");
  expect(out.text).toContain("ALLOWED_FILE_ROOTS");
  expect(out.text.toLowerCase()).toContain("restart");
});

test("forbidden_root (terminal/search/task) is explained like no_matching_root", () => {
  const out = describeAccessDenied({
    error: "Forbidden terminal root",
    reason: "forbidden_root",
    path: "/opt/x",
    setting: "ALLOWED_FILE_ROOTS",
    message:
      'Cannot start a terminal in "/opt/x": it is outside the allowed roots (ALLOWED_FILE_ROOTS). Choose a directory inside an allowed root, or add the directory to ALLOWED_FILE_ROOTS in the DeckTerm service environment and restart DeckTerm.',
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text).toContain('"/opt/x"');
  expect(out.text).toContain("ALLOWED_FILE_ROOTS");

  const bare = describeAccessDenied({
    error: "Forbidden search root",
    reason: "forbidden_root",
  });
  expect(bare.showSetupCta).toBe(true);
  expect(bare.text.toLowerCase()).toContain("allowed root");
});

test("a server message without a setting is not trusted as the root explanation", () => {
  // foundation capability denials also carry a generic `message`; only the
  // root-detail payload (with `setting`) replaces the client wording.
  const out = describeAccessDenied({
    error: "Forbidden path",
    reason: "no_matching_root",
    path: "/srv/elsewhere",
    message: "something unrelated",
  });
  expect(out.text).not.toContain("something unrelated");
  expect(out.text).toContain("/srv/elsewhere");
});

test("bootstrap_required points at finishing setup", () => {
  const out = describeAccessDenied({
    error: "DeckTerm bootstrap required",
    reason: "bootstrap_required",
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text.toLowerCase()).toContain("bootstrap");
});

test("missing_capability names the grant and resource", () => {
  const out = describeAccessDenied({
    error: "DeckTerm capability denied",
    reason: "missing_capability",
    capability: "root.use",
    resourceType: "root",
    resourceId: "root-7",
  });
  expect(out.showSetupCta).toBe(true);
  expect(out.text).toContain("root.use");
  expect(out.text).toContain("root-7");
});

test("non-access payloads return null so callers keep their own formatting", () => {
  expect(describeAccessDenied({ error: "nothing to commit" })).toBe(null);
  expect(describeAccessDenied(null)).toBe(null);
  expect(describeAccessDenied({ reason: "weird_unknown" })).toBe(null);
});

// Slice 4 (docs/plans/2026-12-12-first-run-and-installer.md): the refusals
// terminal creation and the other former alert() sites can meet, each with
// the action a person can take.

test("401 without a body says the server could not sign you in and offers a reload", () => {
  const out = describeAccessDenied(null, { status: 401 });
  expect(out.text.toLowerCase()).toContain("could not sign you in");
  expect(out.action).toBe("reload");
  expect(out.showSetupCta).toBe(false);
});

test("401 with reason cloudflare_access_required names the reason code", () => {
  const out = describeAccessDenied(
    { error: "Unauthorized", reason: "cloudflare_access_required" },
    { status: 401 },
  );
  expect(out.text).toContain("cloudflare_access_required");
  expect(out.text.toLowerCase()).toContain("sign");
  expect(out.action).toBe("reload");
});

test("429 rate limit asks to wait and offers Retry", () => {
  const out = describeAccessDenied(
    { error: "Rate limit exceeded. Try again later." },
    { status: 429 },
  );
  expect(out.text.toLowerCase()).toContain("wait");
  expect(out.action).toBe("retry");
  expect(out.showSetupCta).toBe(false);
});

test("429 terminal cap names the limit and offers no Retry", () => {
  const out = describeAccessDenied(
    { error: "Maximum terminals per user (10) reached." },
    { status: 429 },
  );
  expect(out.text).toContain("10");
  expect(out.text.toLowerCase()).toContain("close a terminal");
  expect(out.action).toBe(null);

  const server = describeAccessDenied(
    { error: "Maximum terminals (50) reached." },
    { status: 429 },
  );
  expect(server.text).toContain("50");
  expect(server.action).toBe(null);
});

test("bootstrap_required carries the Finish setup action", () => {
  const out = describeAccessDenied({
    error: "DeckTerm bootstrap required",
    reason: "bootstrap_required",
  });
  expect(out.action).toBe("finish-setup");
});

test("root and capability denials carry the Open Setup action", () => {
  expect(
    describeAccessDenied({ reason: "no_matching_root", path: "/x" }).action,
  ).toBe("setup");
  expect(
    describeAccessDenied({ reason: "missing_capability", capability: "a" })
      .action,
  ).toBe("setup");
});

test("a status alone is not a denial below 401 and 429", () => {
  expect(describeAccessDenied(null, { status: 500 })).toBe(null);
  expect(describeAccessDenied({ error: "boom" }, { status: 400 })).toBe(null);
});

test("planRefusalNotice: 403 bootstrap_required gives Finish setup and a text", () => {
  const notice = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 403,
    payload: {
      error: "DeckTerm bootstrap required",
      message:
        "DeckTerm foundation state exists, but no admin has completed bootstrap yet.",
      reason: "bootstrap_required",
    },
  });
  expect(notice.title).toBe("Couldn't open a terminal");
  expect(notice.action).toBe("finish-setup");
  expect(notice.body.trim().length).toBeGreaterThan(0);
  expect(notice.body).not.toContain("foundation state");
});

test("planRefusalNotice: an unknown failure keeps the server's words, never an empty text", () => {
  const known = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 500,
    payload: { error: "Internal server error", message: "SQLITE_BUSY" },
  });
  expect(known.body).toContain("SQLITE_BUSY");
  expect(known.action).toBe("retry");
  expect(known.kind).toBe("error");

  const bare = planRefusalNotice({ title: "Couldn't open a terminal", status: 502 });
  expect(bare.body).toContain("502");

  const offline = planRefusalNotice({ title: "Couldn't open a terminal" });
  expect(offline.body.toLowerCase()).toContain("connection");
  expect(offline.action).toBe("retry");
});

test("planRefusalNotice: a 401 text body still explains the sign-in", () => {
  const notice = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 401,
    payload: null,
    message: "Unauthorized",
  });
  expect(notice.body.toLowerCase()).toContain("could not sign you in");
  expect(notice.action).toBe("reload");
});

// Round 2: one toast per kind of refusal, and none for bootstrap_required
// while the launcher's setup card already says it.
test("planRefusalNotice: the key names the kind of refusal, not the call site", () => {
  const boot = { reason: "bootstrap_required", error: "DeckTerm bootstrap required" };
  const a = planRefusalNotice({ title: "Couldn't open a terminal", status: 403, payload: boot, scope: "terminal-create" });
  const b = planRefusalNotice({ title: "Couldn't switch branch", status: 403, payload: boot, scope: "git-checkout" });
  expect(a.key).toBe("refusal:bootstrap_required");
  expect(b.key).toBe(a.key);
  expect(planRefusalNotice({ title: "t", status: 401 }).key).toBe("refusal:sign-in");
  expect(
    planRefusalNotice({ title: "t", status: 429, payload: { error: "Maximum terminals per user (10) reached." } }).key,
  ).toBe("refusal:terminal-cap-user");
  expect(
    planRefusalNotice({ title: "t", status: 429, payload: { error: "Rate limit exceeded. Try again later." } }).key,
  ).toBe("refusal:rate-limit");
  expect(planRefusalNotice({ title: "t" }).key).toBe("refusal:offline");
  expect(
    planRefusalNotice({ title: "t", status: 403, payload: { reason: "missing_capability", capability: "x" } }).key,
  ).toBe("refusal:missing_capability");
  // A failure that is not a known refusal stays apart per call site.
  expect(planRefusalNotice({ title: "t", status: 500, scope: "linked-view" }).key).toBe(
    "refusal:linked-view:http-500",
  );
});

test("planRefusalNotice: no toast for bootstrap_required while the setup card shows", () => {
  const boot = { reason: "bootstrap_required", error: "DeckTerm bootstrap required" };
  expect(
    planRefusalNotice({ title: "Couldn't open a terminal", status: 403, payload: boot, setupCardShowing: true }),
  ).toBe(null);
  expect(
    planRefusalNotice({ title: "Couldn't open a terminal", status: 403, payload: boot, setupCardShowing: false }).action,
  ).toBe("finish-setup");
  // Any other refusal still gets its toast.
  const cap = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 429,
    payload: { error: "Maximum terminals per user (10) reached." },
    setupCardShowing: true,
  });
  expect(cap.body).toContain("10");
  expect(planRefusalNotice({ title: "t", status: 401, setupCardShowing: true }).action).toBe("reload");
});

// "An administrator sees and ends" (docs/plans/2026-12-12-admin-see-and-end.md,
// slice 6): another person's terminal is refused with its own wording, and
// no grant in Setup can lift it.

test("describeAccessDenied explains foreign_person_terminal without a Setup action", () => {
  const payload = {
    error: "DeckTerm capability denied",
    message: "The current user is missing the required DeckTerm capability grant.",
    reason: "foreign_person_terminal",
    capability: "terminal.manage",
    resourceType: "terminal",
    resourceId: "term_1",
  };
  const out = describeAccessDenied(payload, { status: 403 });
  expect(out.text).toBe(
    "This session belongs to another person. Administrators can see it in the session list and end it, but cannot open it or type into it.",
  );
  expect(out.showSetupCta).toBe(false);
  expect(out.action).toBe(null);
  expect(out.code).toBe("foreign_person_terminal");
  expect(out.text).not.toContain("Setup");
  expect(out.text).not.toContain("grant");

  const notice = planRefusalNotice({
    title: "Resize refused",
    status: 403,
    payload,
  });
  expect(notice.body).toBe(out.text);
  expect(notice.action).toBe(null);
  expect(notice.key).toBe("refusal:foreign_person_terminal");
});

// Company sign-in (slice O7): one plain sentence per new reason.

test("signin_required: the sign-in ended, terminals keep running, the action is Sign in again", () => {
  const payload = { error: "Sign-in required", reason: "signin_required" };
  for (const out of [
    describeAccessDenied(payload, { status: 401 }),
    describeAccessDenied(payload),
  ]) {
    expect(out.text).toContain("Your sign-in has ended");
    expect(out.text).toContain("keep running");
    expect(out.action).toBe("signin");
    expect(out.showSetupCta).toBe(false);
    expect(out.code).toBe("signin_required");
    expect(out.text).not.toContain("signin_required");
  }
  const notice = planRefusalNotice({ title: "Couldn't open a terminal", status: 401, payload });
  expect(notice.action).toBe("signin");
  expect(notice.kind).toBe("warning");
  expect(notice.key).toBe("refusal:signin_required");
  // Another 401 reason keeps the old wording and the reload.
  expect(
    describeAccessDenied({ reason: "cloudflare_access_required" }, { status: 401 }).action,
  ).toBe("reload");
});

test("not_invited: send your object ID to the owner, then sign in again", () => {
  const out = describeAccessDenied({ reason: "not_invited" }, { status: 403 });
  expect(out.text).toContain("do not have a DeckTerm account");
  expect(out.text).toContain("object ID");
  expect(out.text).toContain("sign in again");
  expect(out.action).toBe(null);
  expect(out.showSetupCta).toBe(false);
  expect(out.code).toBe("not_invited");
});

test("user_disabled: the account is turned off, ask the owner", () => {
  const out = describeAccessDenied({ reason: "user_disabled" }, { status: 403 });
  expect(out.text).toContain("turned off");
  expect(out.text).toContain("owner");
  expect(out.action).toBe(null);
  expect(out.code).toBe("user_disabled");
});

test("team_requires_isolation: explained in words, with the setting that lifts it", () => {
  const out = describeAccessDenied(
    { error: "team_requires_isolation", reason: "team_requires_isolation" },
    { status: 409 },
  );
  expect(out.text).toContain("one Unix account");
  expect(out.text).toContain("DECKTERM_TRUSTED_TEAM=1");
  expect(out.action).toBe(null);
  expect(out.code).toBe("team_requires_isolation");
  const notice = planRefusalNotice({
    title: "Couldn't add the person",
    status: 409,
    payload: { error: "team_requires_isolation", reason: "team_requires_isolation" },
  });
  expect(notice.body).toBe(out.text);
  expect(notice.key).toBe("refusal:team_requires_isolation");
});
