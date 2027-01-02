import { test, expect } from "bun:test";
import {
  describeAccessDenied,
  describeUnavailableSurface,
  planRefusalNotice,
  setUnavailableSurfaces,
  unavailableSurface,
} from "./access-denied";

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

test("missing_capability on a folder says it plainly, without the grant name or the folder id", () => {
  const out = describeAccessDenied({
    error: "DeckTerm capability denied",
    reason: "missing_capability",
    capability: "root.use",
    resourceType: "root",
    resourceId: "root-7",
  });
  expect(out.showSetupCta).toBe(false);
  expect(out.text).toBe(
    "You can't use this folder: you have not been given it yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
  );
  expect(out.text).not.toContain("root.use");
  expect(out.text).not.toContain("root-7");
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

test("a root denial carries the Open Setup action; a capability denial carries none", () => {
  expect(
    describeAccessDenied({ reason: "no_matching_root", path: "/x" }).action,
  ).toBe("setup");
  // Access is given in Settings, Users; the Setup wizard cannot give it.
  expect(
    describeAccessDenied({ reason: "missing_capability", capability: "a" })
      .action,
  ).toBe(null);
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

// Settings, Users (slice U1): a colleague without a folder, or without a
// Unix account link, reads what is missing, who can give it and where.

test("opening a terminal without the folder: a plain sentence that names Settings, Users, with no id and no capability name", () => {
  const payloads = [
    {
      error: "DeckTerm capability denied",
      message: "The current user is missing the required DeckTerm capability grant.",
      reason: "missing_capability",
      capability: "terminal.create",
      resourceType: "root",
      resourceId: "root_0123abcd",
    },
    { reason: "missing_capability", capability: "root.use", resourceType: "root", resourceId: "root_0123abcd" },
    {
      error: "Forbidden terminal root",
      reason: "forbidden_root",
      path: null,
      setting: "root_grants",
      message:
        "Cannot start a terminal there: the directory is outside the roots granted to you. Use a path inside one of your folders, or ask the DeckTerm owner or an administrator to give you this folder in Settings, Users.",
    },
  ];
  for (const payload of payloads) {
    const notice = planRefusalNotice({
      title: "Couldn't open a terminal",
      status: 403,
      payload,
      scope: "terminal-create",
    });
    expect(notice.body).toBe(
      "You can't open a terminal here: you have not been given this folder yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
    );
    expect(notice.body).not.toContain("root_0123abcd");
    expect(notice.body).not.toContain("terminal.create");
    expect(notice.body).not.toContain("root.use");
    expect(notice.body).not.toContain("capability");
    expect(notice.body).not.toContain("Setup");
    expect(notice.action).toBe(null);
    expect(notice.key).toBe("refusal:no_folder");
  }
  // Another capability, or the same refusal elsewhere, keeps its own words.
  const attach = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 403,
    payload: { reason: "missing_capability", capability: "terminal.attach", resourceType: "terminal", resourceId: "t1" },
    scope: "terminal-create",
  });
  expect(attach.key).toBe("refusal:missing_capability");
});

test("a person whose Unix account is not linked or is suspended is told the owner links it in Settings, Users", () => {
  for (const [reason, words] of [
    ["os_mapping_required", "not linked to a Unix account"],
    ["os_mapping_suspended", "is suspended"],
    ["os_mapping_drift", "has changed since it was linked"],
    ["os_mapping_ineligible", "no longer meets"],
  ]) {
    const notice = planRefusalNotice({
      title: "Couldn't open a terminal",
      status: 403,
      payload: { error: "OS isolation denied", reason },
      scope: "terminal-create",
    });
    expect(notice.body).toContain(words);
    expect(notice.body).toContain("The DeckTerm owner can");
    expect(notice.body).toContain("Settings, Users");
    expect(notice.body).not.toContain(reason);
    expect(notice.action).toBe(null);
    expect(notice.key).toBe(`refusal:${reason}`);
  }
});

test("a person whose Unix account could not be checked just now is told nothing was changed and to try again", () => {
  for (const scope of ["terminal-create", "files"]) {
    const notice = planRefusalNotice({
      title: "Couldn't open a terminal",
      status: 503,
      payload: { error: "OS account not checked", reason: "os_account_unchecked" },
      scope,
    });
    expect(notice.body).toBe(
      "The server could not check your Unix account just now, so it did not do this. Your link and your running sessions are unchanged. Try again in a moment.",
    );
    expect(notice.action).toBe("retry");
    expect(notice.key).toBe("refusal:os_account_unchecked");
  }
  // The server sends the same words.
  const text = readFileSync(join(BACKEND, "server.ts"), "utf8");
  const m = text.match(/OS_ACCOUNT_UNCHECKED_SENTENCE =\s*"([^"]+)"/);
  expect(m?.[1]).toBe(refusalText({ reason: "os_account_unchecked" }, { status: 503 }));
});

test("the Unix account link refusals are plain sentences", () => {
  const cases = [
    ["account_missing", "There is no Unix account with that name on this server."],
    ["ineligible:missing_required_group", "not in the group this server allows for DeckTerm people"],
    ["ineligible:uid_zero", "root account"],
    ["ineligible:privileged_group_member", "administrator rights"],
    ["ineligible:something_new", "does not meet the rules"],
    ["mapping_exists", "already linked to another Unix account"],
    ["uid_already_mapped", "already linked to another person"],
    ["account_held", "still holds this Unix account"],
    ["account_has_processes", "still runs on the server outside DeckTerm"],
    ["account_idle_unproven", "could not prove that nothing of this account still runs"],
    ["live_brokered_sessions", "still running under that account"],
    ["drift", "cannot be reactivated"],
    ["account_unchecked", "could not check this Unix account just now"],
    ["no_mapping", "not linked to a Unix account any more"],
    ["mapping_busy", "Wait a moment"],
    ["missing_role", "Ask the DeckTerm owner"],
  ];
  for (const [reason, words] of cases) {
    const out = describeAccessDenied({ error: reason, reason }, { status: 409 });
    expect(out.text).toContain(words);
    expect(out.text).not.toContain(reason);
    expect(out.showSetupCta).toBe(false);
    expect(out.action).toBe(null);
    expect(out.code).toBe(reason);
  }
});

// Round 2 of slice U1: Files, Git and Search say the same plainly.

test("Files, Git and Search: a folder the person was not given is one plain sentence, other capability refusals keep their words", () => {
  const sentence =
    "You can't use this folder: you have not been given it yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.";
  for (const payload of [
    { error: "DeckTerm capability denied", reason: "missing_capability", capability: "root.use", resourceType: "root", resourceId: "root_9f8e7d" },
    { reason: "missing_capability", capability: "terminal.create", resourceType: "root", resourceId: "root_9f8e7d" },
    {
      error: "Forbidden path",
      reason: "forbidden_root",
      path: "/srv/other",
      setting: "root_grants",
      message: '"/srv/other" is outside the roots granted to you. Use a path inside one of your folders, or ask the DeckTerm owner or an administrator to give you this folder in Settings, Users.',
    },
  ]) {
    const out = describeAccessDenied(payload);
    expect(out.text).toBe(sentence);
    expect(out.text).not.toContain("root_9f8e7d");
    expect(out.text).not.toContain("Setup");
    expect(out.showSetupCta).toBe(false);
    expect(out.action).toBe(null);
    for (const scope of ["file-explorer", "git-checkout", ""]) {
      expect(planRefusalNotice({ title: "Couldn't open the folder", status: 403, payload, scope }).body).toBe(sentence);
    }
  }
  // Not about a folder: one plain sentence, without the grant's name, the
  // session's id or the Setup wizard. No screen hands a session to someone
  // else, so the session's sentence sends nobody to an administrator.
  const terminal = describeAccessDenied({
    reason: "missing_capability",
    capability: "terminal.attach",
    resourceType: "terminal",
    resourceId: "term_1",
  });
  expect(terminal.text).toBe(
    "This session was not started under your account, so you cannot use it. Open a new terminal instead.",
  );
  expect(terminal.text).not.toContain("terminal.attach");
  expect(terminal.text).not.toContain("term_1");
  expect(terminal.action).toBe(null);
  expect(terminal.showSetupCta).toBe(false);
  expect(describeAccessDenied({ reason: "missing_capability", capability: "settings.write" }).text).toBe(
    "You are not allowed to do this. The DeckTerm owner or an administrator can check your access in Settings, Users.",
  );
  // The allowed-roots refusal (a setting, not a grant) keeps its own detail.
  expect(
    describeAccessDenied({
      reason: "forbidden_root",
      setting: "ALLOWED_FILE_ROOTS",
      message: '"/opt/x" is outside the allowed roots (ALLOWED_FILE_ROOTS).',
    }).text,
  ).toContain("ALLOWED_FILE_ROOTS");
});

// Per-user isolation (plan slice I12): one plain sentence for every surface
// GET /api/foundation/status lists as unavailable, keyed by the deny body's
// reason and surface.
const ISOLATION_CASES = [
  ["os_isolation_unsupported", "tasks", /tasks are not available/i],
  ["os_isolation_unsupported", "git", /push, pull and fetch/i],
  ["os_isolation_unsupported", "operators", /operator sessions/i],
  ["os_isolation_pending", "files_tree", /quick open/i],
  ["os_isolation_pending", "upload", /2 MB/],
  ["os_isolation_pending", "files", /not available/i],
];

for (const [reason, surface, words] of ISOLATION_CASES) {
  test(`${reason} on ${surface} is one plain sentence with no action`, () => {
    const out = describeAccessDenied({
      error: "Surface unavailable under OS isolation",
      reason,
      surface,
      ...(surface === "upload" ? { limitBytes: 2 * 1024 * 1024 } : {}),
    });
    expect(out).not.toBeNull();
    expect(out.text).toMatch(words);
    expect(out.text).not.toMatch(/\bOS isolation\b|os_isolation/);
    expect(out.showSetupCta).toBe(false);
    expect(out.action).toBeNull();
    expect(out.code).toBe(`${reason}:${surface}`);
  });
}

test("an isolation refusal of a surface with no sentence of its own still explains", () => {
  for (const reason of ["os_isolation_unsupported", "os_isolation_pending"]) {
    const out = describeAccessDenied({ reason, surface: "something_new" });
    expect(out.text).toMatch(/not available/i);
    expect(out.code).toBe(`${reason}:something_new`);
  }
});

test("the upload sentence names the limit the server sent", () => {
  const out = describeAccessDenied({
    reason: "os_isolation_pending",
    surface: "upload",
    limitBytes: 5 * 1024 * 1024,
  });
  expect(out.text).toContain("5 MB");
});

test("planRefusalNotice keys an isolation refusal by its surface", () => {
  const notice = planRefusalNotice({
    title: "Could not create the task",
    status: 403,
    payload: { reason: "os_isolation_unsupported", surface: "tasks" },
  });
  expect(notice.key).toBe("refusal:os_isolation_unsupported:tasks");
  expect(notice.body).toMatch(/tasks are not available/i);
});

test("the unavailable list from the status explains a surface before any request", () => {
  setUnavailableSurfaces([]);
  expect(unavailableSurface("tasks")).toBeNull();
  expect(describeUnavailableSurface("tasks")).toBeNull();
  setUnavailableSurfaces([
    { surface: "tasks", reason: "os_isolation_unsupported" },
    { surface: "upload", reason: "os_isolation_pending", limitBytes: 2097152 },
    { surface: 7, reason: "os_isolation_pending" },
    null,
  ]);
  expect(unavailableSurface("tasks")).toEqual({
    surface: "tasks",
    reason: "os_isolation_unsupported",
  });
  expect(unavailableSurface("upload").limitBytes).toBe(2097152);
  expect(describeUnavailableSurface("tasks").text).toMatch(/tasks are not available/i);
  expect(describeUnavailableSurface("git")).toBeNull();
  // Anything that is not a list (an older server) clears it.
  setUnavailableSurfaces(undefined);
  expect(unavailableSurface("tasks")).toBeNull();
});

// Limits S11: both cap refusals say what to do, including asking an
// administrator, and which cap it was.
test("429 terminal caps name the cap and both ways out", () => {
  const perUser = describeAccessDenied(
    { error: "Maximum terminals per user (10) reached." },
    { status: 429 },
  );
  expect(perUser.text).toContain("per person (10)");
  expect(perUser.text.toLowerCase()).toContain("ask an administrator");
  const server = describeAccessDenied(
    { error: "Maximum terminals (40) reached." },
    { status: 429 },
  );
  expect(server.text).toContain("for everyone (40)");
  expect(server.text.toLowerCase()).toContain("ask an administrator");
});

// ── M8 (audit 2026-12-11, part c): every refusal a person can meet ──────────
//
// The reasons the server sends on a refusal (401, 403, 409, 423, 429, 503)
// are read out of the backend sources, so a new reason without a sentence
// fails here. Three sources:
// 1. a literal reason inside an answer that carries one of those statuses
//    (an object with `status: 403`, `c.json({...}, 409)`, a deny helper
//    called with the status, or a refusal of the authorization layer:
//    `allow: false` / `kind: "deny"`);
// 2. the file helper's error codes that fsErrorResponse() in server.ts maps
//    to one of those statuses, and the Trash's error codes;
// 3. PINNED_VARIABLE_REASONS below: reasons that reach an answer through a
//    variable or a constant. To refresh it, search the backend for
//    `reason: <variable>` in c.json(...) answers and for the constants
//    named in each comment.
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";
import { refusalText, knownRefusalReasons } from "./access-denied";
import { formatGitError } from "./git-error";
import {
  TmuxServerUnavailableError,
  tmuxServerUnavailableResponse,
} from "../backend/services/tmux-terminal-backend";

const BACKEND = join(import.meta.dir, "..", "backend");
const DENY_STATUS = "(401|403|409|423|429|503)";

function backendSources() {
  const out = [];
  for (const dir of [BACKEND, join(BACKEND, "services")]) {
    for (const name of readdirSync(dir)) {
      if (!name.endsWith(".ts") || name.endsWith(".test.ts")) continue;
      out.push({ name, text: readFileSync(join(dir, name), "utf8") });
    }
  }
  return out;
}

// The object literal around position `at`: from its "{" to its "}".
function enclosingObject(text, at) {
  let start = at;
  let depth = 0;
  while (start > 0) {
    const ch = text[start];
    if (ch === "}") depth++;
    else if (ch === "{") {
      if (depth === 0) break;
      depth--;
    }
    start--;
  }
  let end = at;
  depth = 0;
  while (end < text.length) {
    const ch = text[end];
    if (ch === "{") depth++;
    else if (ch === "}") {
      if (depth === 0) break;
      depth--;
    }
    end++;
  }
  return { body: text.slice(start, end + 1), after: text.slice(end + 1, end + 40) };
}

function literalRefusalReasons(text) {
  const found = new Set();
  const statusInObject = new RegExp("status:\\s*" + DENY_STATUS + "\\b");
  const statusAfter = new RegExp("^\\s*\\)?\\s*,\\s*" + DENY_STATUS + "\\b");
  for (const m of text.matchAll(/\breason:\s*"([a-z][a-z0-9_:]*)"/g)) {
    const { body, after } = enclosingObject(text, m.index);
    if (/decision:/.test(body)) continue; // an audit row, not an answer
    if (
      statusInObject.test(body) ||
      statusAfter.test(after) ||
      /allow:\s*false|kind:\s*"deny"/.test(body)
    ) {
      found.add(m[1]);
    }
  }
  const helper = new RegExp(
    "\\b(?:deny|refused)\\(\\s*(?:" + DENY_STATUS + ",\\s*)?\"([a-z][a-z0-9_:]*)\"\\s*(?:,\\s*" + DENY_STATUS + ")?",
    "g",
  );
  for (const m of text.matchAll(helper)) {
    if (m[1] || m[3]) found.add(m[2]);
  }
  return found;
}

function fileHelperRefusalCodes(serverText) {
  const start = serverText.indexOf("function fsErrorResponse(");
  const block = serverText.slice(start, serverText.indexOf("};", start));
  const codes = new Set();
  for (const m of block.matchAll(new RegExp("\\b([a-z_]+):\\s*" + DENY_STATUS + ",", "g"))) {
    codes.add(m[1]);
  }
  return codes;
}

function trashRefusalCodes(sources) {
  const codes = new Set();
  for (const { text } of sources) {
    for (const m of text.matchAll(/new FileTrashError\(\s*"([a-z_]+)"/g)) codes.add(m[1]);
  }
  return codes;
}

// Reasons that reach an answer through a variable or a constant.
const PINNED_VARIABLE_REASONS = [
  // resolveExecFsContext / resolvePtyExecutionContext: the isolation
  // resolver's deny reasons (services/foundation-authorization.ts), also
  // matched by source 1; listed so a rename there is noticed.
  "actor_source_untrusted",
  "os_mapping_required",
  "os_mapping_suspended",
  "os_mapping_drift",
  "os_mapping_ineligible",
  "os_account_unchecked",
  // services/isolation-surfaces.ts ISOLATION_UNSUPPORTED / ISOLATION_PENDING.
  "os_isolation_unsupported",
  "os_isolation_pending",
  // The paste gate's deny(reason) helper in server.ts.
  "clipboard_not_brokered",
  "clipboard_home_missing",
  "clipboard_home_not_root",
  // agent-resume.ts, answered by the resume route.
  "not_resumable",
  "invalid_resume_data",
  // services/terminal-env.ts TERMINAL_ENVIRONMENT_UNVERIFIED_REASON.
  "terminal_environment_unverified",
  // services/broker-client.ts BROKER_LINK_UNTRUSTED_REASON.
  "cwd_link_untrusted",
  // services/broker-client.ts BROKER_START_FOLDER_REASON, answered by the
  // terminal create path.
  "terminal_folder_unavailable",
  // services/tmux-terminal-backend.ts tmuxServerUnavailableResponse(),
  // answered by every route that opens a new terminal.
  "tmux_server_not_running",
  // git-readonly.ts GIT_TOP_*_REASON, answered by gitTopRefusal().
  "git_top_unavailable",
  "git_top_unknown",
  "git_top_changed",
  // git-readonly.ts GIT_STATE_FOLDER_REASON, answered by every git route
  // (server.ts, gitStateFolderRefusal).
  "git_state_folder",
  // git-discard-check.ts, answered by the discard route.
  "path_in_the_way",
  "nested_repository",
  "staged_deletion",
  "unresolved_conflict",
  "intent_to_add",
  "submodule",
  "only_staged",
  "nothing_to_discard",
  // The Unix account link routes: reactivate (drift, ineligible:<rule>) and
  // unlink (`reason: failure`).
  "drift",
  "account_unchecked",
  "ineligible:uid_zero",
  "scope_stop_failed",
  "session_record_failed",
  "account_has_processes",
  "account_idle_unproven",
];

// Reasons the page does not explain with a sentence of this module, each
// with why.
const NOT_EXPLAINED_HERE = {
  // The Git panel joins the route's words and the server's sentence
  // (web/git-error.js): "Git add failed: The repository under this folder
  // changed ...". Checked below to be sentences.
  git_top_unavailable: "server sentence",
  git_top_unknown: "server sentence",
  git_top_changed: "server sentence",
  // The same: "Git is not available in this repository: The folder of this
  // repository holds ...". Checked below to be sentences.
  git_state_folder: "server sentence",
  // The same: "Discard refused: "docs" is a file now ...". What the page
  // shows is checked in web/git-error.test.js.
  path_in_the_way: "server sentence",
  nested_repository: "server sentence",
  staged_deletion: "server sentence",
  unresolved_conflict: "server sentence",
  intent_to_add: "server sentence",
  submodule: "server sentence",
  only_staged: "server sentence",
  nothing_to_discard: "server sentence",
  // The Git panel and IDE Source Control say it in their own sentence and read
  // the stashes again (web/app.js, stashAction; web/git-history-view.test.js).
  stash_list_changed: "the Git panel",
  // Test runs only (the Playwright actor namespace).
  e2e_run_actor: "tests only",
  e2e_run_cookie_invalid: "tests only",
  e2e_run_context_invalid: "tests only",
  // Never sent: the 401 answer drops it, and a 401 is explained by status.
  cloudflare_access_required: "explained by its 401 status",
  // The same for the one-person tunnel mode's refusal of a request that
  // names no person (services/foundation-actors.ts).
  tunnel_identity_required: "explained by its 401 status",
  // The first-run wizard shows the bootstrap route's own sentence.
  token_used_up: "first-run wizard",
  // Push notifications (Settings, Notifications) keep their own wording.
  not_configured: "push notifications",
  // A Trash item that is gone answers 404; the Trash dialog explains it.
  not_found: "404",
  // The terminal create path's refusal of a folder the root helper could not
  // enter as the person: the New terminal toast shows the answer's own
  // sentence (planRefusalNotice, refusalServerWords). Checked below.
  terminal_folder_unavailable: "server sentence",
  // The same for a new terminal while the tmux unit is not running, also in
  // the Tasks panel's status line (refusalText). Checked below.
  tmux_server_not_running: "server sentence",
  // The host monitor while the host pauses reading. A refused resume: the
  // Monitor takes the pause from the answer itself and shows it where the
  // switch is. The list of operator sessions: the page keeps its last rows
  // and marks them as of unknown age (web/app.js, fetchOperatorCatalog).
  paused_by_host: "the Monitor and the Agents panel",
  // The routes of the services that the host defines. What would start or stop
  // one, and why not, is told where it was pressed: that part has these
  // refusals in its own words (web/host-services.js, checked in its test).
  may_not_act: "the Monitor's Services part",
  not_switched_on: "the Monitor's Services part",
  preview_unknown: "the Monitor's Services part",
  action_under_way: "the Monitor's Services part",
  paused_on_page: "the Monitor's Services part",
  rate_limited: "the Monitor's Services part",
};

test("every refusal reason the server sends has a sentence (or a stated exception)", () => {
  const sources = backendSources();
  const server = sources.find((s) => s.name === "server.ts").text;
  const reasons = new Set(PINNED_VARIABLE_REASONS);
  for (const { text } of sources) {
    for (const reason of literalRefusalReasons(text)) reasons.add(reason);
  }
  for (const code of fileHelperRefusalCodes(server)) reasons.add(code);
  for (const code of trashRefusalCodes(sources)) reasons.add(code);
  // The extraction found the refusals it must find (a guard against a
  // pattern that silently matches nothing).
  for (const reason of [
    "bootstrap_required",
    "missing_capability",
    "export_busy",
    "identity_conflict",
    "permission",
    "isolation_busy",
    "collision",
  ]) {
    expect(reasons.has(reason)).toBe(true);
  }
  // A pinned reason still exists in the backend.
  const all = sources.map((s) => s.text).join("\n");
  for (const reason of PINNED_VARIABLE_REASONS) {
    const bare = reason.startsWith("ineligible:") ? reason.slice(11) : reason;
    expect({ reason, inBackend: all.includes('"' + bare + '"') }).toEqual({
      reason,
      inBackend: true,
    });
  }
  const known = new Set(knownRefusalReasons());
  const missing = [...reasons]
    .filter((reason) => !Object.hasOwn(NOT_EXPLAINED_HERE, reason))
    .filter((reason) => !known.has(reason) && !reason.startsWith("ineligible:"))
    .sort();
  expect(missing).toEqual([]);
  // Each explained one really has a sentence.
  for (const reason of reasons) {
    if (Object.hasOwn(NOT_EXPLAINED_HERE, reason)) continue;
    const out = describeAccessDenied({ reason, surface: "tasks" });
    expect({ reason, explained: Boolean(out?.text) }).toEqual({ reason, explained: true });
  }
  expect(reasons.size).toBeGreaterThan(60);
});

test("New terminal shows the server's sentence for a folder the root helper could not enter", () => {
  const text = readFileSync(join(BACKEND, "services", "broker-client.ts"), "utf8");
  const m = text.match(/BROKER_START_FOLDER_MESSAGE =\s*"([^"]+)"/);
  expect(m).not.toBeNull();
  expect(m[1]).toMatch(/^[A-Z].+\.$/);
  const plan = planRefusalNotice({
    title: "Couldn't open a terminal",
    status: 403,
    payload: {
      error: "Terminal folder unavailable",
      reason: "terminal_folder_unavailable",
      message: m[1],
    },
    scope: "terminal-create",
  });
  expect(plan.body).toContain(m[1]);
  expect(plan.kind).toBe("error");
});

test("a new terminal while the tmux unit is not running shows the server's sentence", () => {
  const { status, body } = tmuxServerUnavailableResponse(new TmuxServerUnavailableError("/x/t.sock"));
  expect(body.reason).toBe("tmux_server_not_running");
  expect(body.error).toMatch(/^[A-Z].+\.$/);
  const plan = planRefusalNotice({
    title: "Couldn't open a terminal",
    status,
    payload: body,
    scope: "terminal-create",
  });
  expect(plan.body).toBe(body.error);
  expect(plan.kind).toBe("error");
  // The Tasks panel's status line.
  expect(refusalText(body, { status, fallback: "Task request failed" })).toBe(body.error);
});

test("the Git panel's top-folder refusals carry a server sentence", () => {
  const text = readFileSync(join(BACKEND, "git-readonly.ts"), "utf8");
  for (const name of ["UNAVAILABLE", "UNKNOWN", "CHANGED"]) {
    const m = text.match(new RegExp("GIT_TOP_" + name + "_MESSAGE =\\s*\"([^\"]+)\""));
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/^[A-Z].+\.$/);
  }
});

test("the Git panel's state-folder refusals carry a server sentence", () => {
  const text = readFileSync(join(BACKEND, "git-readonly.ts"), "utf8");
  for (const name of ["HELD", "INSIDE", "SUBMODULE"]) {
    const m = text.match(new RegExp("GIT_STATE_FOLDER_" + name + "_MESSAGE =\\s*\"([^\"]+)\""));
    expect(m).not.toBeNull();
    expect(m[1]).toMatch(/^[A-Z].+\.$/);
  }
  // What the page shows: the route's words, then the sentence.
  const held = text.match(/GIT_STATE_FOLDER_HELD_MESSAGE =\s*"([^"]+)"/)[1];
  expect(
    formatGitError(
      {
        error: "Git is not available in this repository",
        reason: "git_state_folder",
        message: held,
      },
      "Git status failed",
      403,
    ),
  ).toBe("Git is not available in this repository: " + held);
});

// Each sentence: no reason code, no id, no grant name, never "Setup".
const CODE_LIKE = /\b[a-z]+_[a-z0-9_]+\b|\broot[_-][0-9a-f]|\b(terminal|root)\.(create|attach|write|manage|use|end)\b/;

test("every sentence is plain: no code, no id, no grant name, never Setup", () => {
  // The two exceptions keep what their pinned tests above require: the
  // bootstrap sentence names the first-run setup (where it is the fix) and
  // the trusted-team sentence names the setting an administrator sets.
  const exceptions = new Set([
    "bootstrap_required",
    "team_requires_isolation",
    "missing_capability",
    "no_matching_root",
    "forbidden_root",
  ]);
  for (const reason of knownRefusalReasons()) {
    if (exceptions.has(reason)) continue;
    const out = describeAccessDenied({ reason, surface: "tasks" });
    expect({ reason, text: out.text, codeLike: CODE_LIKE.test(out.text) }).toEqual({
      reason,
      text: out.text,
      codeLike: false,
    });
    // A code ("isolation_busy"), not a plain word such as "permission".
    if (/[_:]/.test(reason)) expect(out.text).not.toContain(reason);
    expect(out.text).not.toMatch(/\bSetup\b/);
  }
});

test("a refusal that needs an administrator says where: Settings, Users", () => {
  for (const reason of [
    "identity_conflict",
    "user_disabled",
    "user_disabled_postcheck",
    "known_user_required",
    "clipboard_home_missing",
    "clipboard_home_not_root",
    "os_mapping_postcheck",
  ]) {
    const out = describeAccessDenied({ reason });
    expect({ reason, text: out.text }).toEqual({
      reason,
      text: expect.stringContaining("Settings, Users"),
    });
    expect(out.showSetupCta).toBe(false);
    expect(out.action === "setup" || out.action === "finish-setup").toBe(false);
  }
});

test("a limit of this server's mode says so and sends nobody to an administrator", () => {
  for (const reason of ["os_isolation_operator", "operators_unavailable"]) {
    const out = describeAccessDenied({ reason });
    expect(out.text).not.toMatch(/administrator|owner/i);
    expect(out.action).toBe(null);
  }
  // The operator refusal of a create reads like the operators surface.
  expect(describeAccessDenied({ reason: "os_isolation_operator" }).text).toBe(
    describeAccessDenied({ reason: "os_isolation_unsupported", surface: "operators" }).text,
  );
});

test("a disabled person reads the same sentence whichever check refused", () => {
  const plain = describeAccessDenied({ reason: "user_disabled" });
  const late = describeAccessDenied({
    error: "DeckTerm account disabled",
    message: "The current user is missing the required DeckTerm capability grant.",
    reason: "user_disabled_postcheck",
  });
  expect(late.text).toBe(plain.text);
  expect(late.code).toBe("user_disabled");
});

test("the server's own sentence is kept; the copy is used when the answer has only the reason", () => {
  const linkMessage =
    "This folder is reached through a link that another account could change. Ask an administrator to grant the folder by its real path.";
  // The copy equals the server's constant (services/broker-client.ts).
  const broker = readFileSync(join(BACKEND, "services", "broker-client.ts"), "utf8");
  expect(broker).toContain(JSON.stringify(linkMessage));
  expect(describeAccessDenied({ error: "Search refused", reason: "cwd_link_untrusted", message: linkMessage }).text).toBe(linkMessage);
  expect(describeAccessDenied({ reason: "cwd_link_untrusted" }).text).toBe(linkMessage);
  // A sentence of the server's that differs per case is shown as sent.
  const changed = describeAccessDenied({
    error: "File changed on disk since it was opened. That version is in the Trash, because a new file has the name now.",
    reason: "mtime_conflict",
  });
  expect(changed.text).toContain("That version is in the Trash");
  // The audit export that is busy: the server's words, and a Retry.
  const busy = describeAccessDenied({ reason: "export_busy" });
  expect(busy.text).toBe("An export is already running. Wait until it has finished, then try again.");
  expect(busy.action).toBe("retry");
  expect(readFileSync(join(BACKEND, "server.ts"), "utf8")).toContain(busy.text);
  // A file helper code: the route's words ("Cannot read file") say nothing,
  // so the module's sentence is used.
  const perm = describeAccessDenied({ error: "Cannot read file", reason: "permission" });
  expect(perm.text).toContain("not allowed");
});

test("no_trash_place: where only \"/\" is allowed, a refusal says what the Trash needs; every other changed binding keeps its sentence", () => {
  const needs = 'the Trash needs an allowed folder other than "/": an administrator can name one beside it in ALLOWED_FILE_ROOTS.';
  const textOf = (reason, detail) => describeAccessDenied({ error: "Not done here", reason, detail }).text;
  const sentence = "T" + needs.slice(1);
  expect(textOf("binding_changed", "no_trash_place")).toBe(sentence);
  // The same words as the server's own.
  expect(readFileSync(join(BACKEND, "services", "file-trash.ts"), "utf8")).toContain(sentence);
  for (const reason of ["save_trash_failed", "upload_replace_not_trashed"]) {
    expect(textOf(reason, "no_trash_place")).toContain(needs);
    expect(describeAccessDenied({ reason }).text).not.toContain(needs);
  }
  // Whatever the server's words are, also when they read as a sentence.
  for (const error of [
    "trash item no longer matches the current root or Unix mapping",
    "reserved trash directory is owned by a different Unix uid",
    "reserved trash directory must have mode 0700",
    "current actor is required",
    "Reserved trash directory must have mode 0700",
  ]) {
    expect(describeAccessDenied({ error, reason: "binding_changed" }).text).toBe(
      "This folder or your link to a Unix account has changed since the item went to the Trash, so DeckTerm cannot do this any more. Ask an administrator if you need the item back.",
    );
  }
});

// The end of a session (DELETE /api/terminals/:id) that the server could not
// prove, or could not record.
const SESSION_STOP_FAILED =
  "This session could not be ended: the server did not get proof that it stopped, so it may still be running. Try again in a moment.";

test("session_stop_failed: the session may still be running, and a later try can end it", () => {
  // The copy equals the server's constant.
  expect(readFileSync(join(BACKEND, "server.ts"), "utf8")).toContain(JSON.stringify(SESSION_STOP_FAILED));
  // Without a detail, with each detail that has no sentence of its own, and
  // with one this page does not know.
  for (const detail of [undefined, "no_answer", "still_running", "unknown", "process_remains", "toString", 7]) {
    const out = describeAccessDenied({ error: "Session not ended", reason: "session_stop_failed", detail }, { status: 503 });
    expect({ detail, ...out }).toEqual({
      detail,
      text: SESSION_STOP_FAILED,
      showSetupCta: false,
      action: "retry",
      code: "session_stop_failed",
    });
  }
});

test("session_stop_failed, revocation_unproven: disabling the person again repeats the stop, a retry does not", () => {
  const out = describeAccessDenied(
    { error: "Session not ended", reason: "session_stop_failed", message: SESSION_STOP_FAILED, detail: "revocation_unproven" },
    { status: 503 },
  );
  expect(out).toEqual({
    text: "This session belongs to a person whose access was taken away, and the stop of their programs is not proven yet. Ending this one session cannot prove it. To repeat the stop, press Disable (or Disable again) for that person in the Users list.",
    showSetupCta: false,
    action: null,
    code: "session_stop_failed",
  });
});

test("session_stop_failed, account_unavailable: the link to the account has to come back first", () => {
  const out = describeAccessDenied(
    { error: "Session not ended", reason: "session_stop_failed", message: SESSION_STOP_FAILED, detail: "account_unavailable" },
    { status: 503 },
  );
  expect(out).toEqual({
    text: "This session could not be ended: it runs as a Unix account that is not this person's linked account now, so DeckTerm has nobody to act as. Give the person back the link to that account and end it again, or stop its programs on the server.",
    showSetupCta: false,
    action: null,
    code: "session_stop_failed",
  });
});

test("end_not_recorded: the server's own sentence wins, the module's is used without one", () => {
  const own = "The session was stopped, but that could not be recorded. Try again.";
  const bare = describeAccessDenied({ reason: "end_not_recorded" }, { status: 503 });
  expect(bare).toEqual({ text: own, showSetupCta: false, action: "retry", code: "end_not_recorded" });
  const other = "The session was closed, but its end could not be written down. End it once more.";
  expect(
    describeAccessDenied({ error: "Session end not recorded", reason: "end_not_recorded", message: other }, { status: 503 }).text,
  ).toBe(other);
});

test("a folder the person was not given, answered as no matching root under isolation, is the folder sentence", () => {
  const out = describeAccessDenied({
    error: "Forbidden path",
    reason: "no_matching_root",
    path: "/srv/team",
    setting: "root_grants",
    message: '"/srv/team" is outside the roots granted to you. Use a path inside one of your folders, or ask the DeckTerm owner or an administrator to give you this folder in Settings, Users.',
  });
  expect(out.text).toBe(
    "You can't use this folder: you have not been given it yet. The DeckTerm owner or an administrator can give you a folder in Settings, Users.",
  );
  expect(out.action).toBe(null);
});

test("the root refusals without the server's detail no longer send anyone to Setup", () => {
  for (const reason of ["no_matching_root", "forbidden_root"]) {
    const out = describeAccessDenied({ reason, path: "/srv/x" });
    expect(out.text).not.toMatch(/\bSetup\b|ALLOWED_FILE_ROOTS/);
    expect(out.text).toContain("administrator");
  }
});

test("refusalText: the sentence a panel shows, never a code", () => {
  // A known refusal.
  expect(refusalText({ error: "OS isolation denied", reason: "os_mapping_required" }, { status: 403 })).toContain(
    "not linked to a Unix account",
  );
  // An unknown one with words: the server's words.
  expect(refusalText({ error: "Cannot delete root or home directory" }, { status: 403, fallback: "Delete failed" })).toBe(
    "Cannot delete root or home directory",
  );
  // A bare code is left out: the caller's fallback, then a sentence by status.
  expect(refusalText({ error: "reactivate_refused" }, { status: 409, fallback: "Could not do it" })).toBe("Could not do it");
  expect(refusalText({ error: "reactivate_refused", reason: "something_new" }, { status: 409 })).toBe(
    "This could not be done because something changed or is in the way. Reload, then try again.",
  );
  expect(refusalText({}, { status: 403 })).toContain("Settings, Users");
  expect(refusalText({}, { status: 503 })).toContain("Try again");
  expect(refusalText(null, {})).toContain("connection");
  // The status explains a busy server and an ended sign-in.
  expect(refusalText({ error: "Too many concurrent searches" }, { status: 429 })).toContain("Wait a moment");
  expect(refusalText({ error: "isolation_busy", message: "busy" }, { status: 429 })).not.toContain("isolation_busy");
  expect(refusalText(null, { status: 401 }).toLowerCase()).toContain("sign");
});

test("planRefusalNotice: a bare code from the server never becomes the toast's text", () => {
  const notice = planRefusalNotice({
    title: "Couldn't do it",
    status: 409,
    payload: { error: "reactivate_refused" },
  });
  expect(notice.body).not.toContain("reactivate_refused");
  expect(notice.body).toBe(
    "This could not be done because something changed or is in the way. Reload, then try again.",
  );
  const forbidden = planRefusalNotice({ title: "t", status: 403, payload: {} });
  expect(forbidden.body).toContain("Settings, Users");
});

// M8b: "Open Setup" only for people who can do something there. The page
// tells the module whether the caller may use Setup (GET
// /api/foundation/status auth.maySetup, the server's own onboarding
// decision); a caller who may keeps the action, one who may not, or whose
// answer has not arrived yet, gets the sentence without it, naming who can
// fix it. Without any word from a page (these tests above, tools) the module
// describes the refusal itself.
import {
  clearCallerMaySetup,
  maySetupFromStatus,
  setCallerMaySetup,
  setupOverlayOffersSetup,
} from "./access-denied";

const FOLDER_REFUSALS = [
  {
    error: "Forbidden terminal root",
    reason: "forbidden_root",
    path: "/opt/x",
    setting: "ALLOWED_FILE_ROOTS",
    hint: "Choose a directory inside an allowed root, or add the directory to ALLOWED_FILE_ROOTS in the DeckTerm service environment and restart DeckTerm.",
    message:
      'Cannot start a terminal in "/opt/x": it is outside the allowed roots (ALLOWED_FILE_ROOTS). Choose a directory inside an allowed root, or add the directory to ALLOWED_FILE_ROOTS in the DeckTerm service environment and restart DeckTerm.',
  },
  { error: "Forbidden search root", reason: "forbidden_root", path: "/srv/x" },
  { error: "Forbidden path", reason: "no_matching_root", path: "/srv/elsewhere" },
];

function withSetup(maySetup, run) {
  setCallerMaySetup(maySetup);
  try {
    return run();
  } finally {
    clearCallerMaySetup();
  }
}

test("M8b: a caller who may not use Setup reads who can fix the folder and gets no Open Setup", () => {
  for (const role of [false, null, undefined, "yes"]) {
    withSetup(role, () => {
      for (const payload of FOLDER_REFUSALS) {
        const out = describeAccessDenied(payload);
        expect({ role, reason: payload.reason, action: out.action, cta: out.showSetupCta }).toEqual({
          role,
          reason: payload.reason,
          action: null,
          cta: false,
        });
        expect(out.text).toContain("Ask the DeckTerm owner or an administrator");
        expect(out.text).not.toMatch(/\bSetup\b/);
        // The service environment is not something a member can change.
        expect(out.text).not.toContain("restart DeckTerm");
        if (payload.path) expect(out.text).toContain(payload.path);
        const notice = planRefusalNotice({ title: "Couldn't open a terminal", status: 403, payload });
        expect(notice.action).toBe(null);
        expect(notice.body).toBe(out.text);
        expect(refusalText(payload, { status: 403 })).toBe(out.text);
      }
    });
  }
});

test("M8b: a caller who may use Setup keeps Open Setup and the server's own detail", () => {
  for (const role of [true]) {
    withSetup(role, () => {
      for (const payload of FOLDER_REFUSALS) {
        const out = describeAccessDenied(payload);
        expect(out.action).toBe("setup");
        expect(out.showSetupCta).toBe(true);
        expect(planRefusalNotice({ title: "t", status: 403, payload }).action).toBe("setup");
      }
      expect(describeAccessDenied(FOLDER_REFUSALS[0]).text).toBe(FOLDER_REFUSALS[0].message);
    });
  }
});

test("M8b: may-setup comes only from the status answer's auth.maySetup, not from a role", () => {
  expect(maySetupFromStatus({ auth: { user: null, maySetup: true } })).toBe(true);
  expect(maySetupFromStatus({ auth: { user: { id: "u", role: "owner", disabled: false }, maySetup: false } })).toBe(false);
  // An older server without the field, a 401 answer, no answer: not known, so no.
  expect(maySetupFromStatus({ auth: { user: { id: "u", role: "owner", disabled: false } } })).toBe(false);
  expect(maySetupFromStatus({ httpStatus: 401, reason: null })).toBe(false);
  expect(maySetupFromStatus(null)).toBe(false);
  expect(maySetupFromStatus({ auth: { maySetup: "true" } })).toBe(false);
});

test("M8b: a status answer with maySetup and no person (legacy bypass, edge tunnel) keeps Open Setup", () => {
  withSetup(maySetupFromStatus({ auth: { user: null, maySetup: true } }), () => {
    for (const payload of FOLDER_REFUSALS) {
      expect(describeAccessDenied(payload).action).toBe("setup");
    }
  });
});

test("M8b: in a page may-setup is 'not known yet' (no) until the status answer arrives", () => {
  const source = readFileSync(join(import.meta.dir, "access-denied.js"), "utf8");
  const pageModule = new Function("window", "module", "exports", `${source}\nreturn AccessDenied;`)(
    {},
    undefined,
    undefined,
  );
  const before = pageModule.describeAccessDenied(FOLDER_REFUSALS[2]);
  expect(before.action).toBe(null);
  expect(before.text).toContain("Ask the DeckTerm owner or an administrator");
  pageModule.setCallerMaySetup(true);
  expect(pageModule.describeAccessDenied(FOLDER_REFUSALS[2]).action).toBe("setup");
});

test("M8b: the locked-terminal overlay offers Setup before the first owner exists, or to a caller who may use Setup", () => {
  withSetup(false, () => {
    expect(setupOverlayOffersSetup({ bootstrapped: false })).toBe(true);
    expect(setupOverlayOffersSetup({ bootstrapped: true })).toBe(false);
    expect(setupOverlayOffersSetup({})).toBe(false);
  });
  withSetup(null, () => {
    expect(setupOverlayOffersSetup({ bootstrapped: true })).toBe(false);
  });
  withSetup(true, () => {
    expect(setupOverlayOffersSetup({ bootstrapped: true })).toBe(true);
  });
});

// Adding a colleague in Cloudflare Access mode: a person who passed Access
// but has no DeckTerm account (status auth.notInvited) is asked for an
// account, not told they lack a folder. The server's reasons stay the same.
import { notInvitedFromStatus, setCallerNotInvited } from "./access-denied";

const NO_ACCOUNT_TEXT =
  "You do not have a DeckTerm account yet. Send your ID to the DeckTerm owner; once they add you, reload this page.";

test("notInvitedFromStatus reads only auth.notInvited === true", () => {
  expect(notInvitedFromStatus({ auth: { notInvited: true } })).toBe(true);
  for (const status of [
    { auth: { notInvited: "true" } },
    { auth: { user: null } },
    { auth: null },
    { httpStatus: 401 },
    null,
    undefined,
  ]) {
    expect(notInvitedFromStatus(status)).toBe(false);
  }
});

test("a person without an account reads the account sentence for a terminal or a folder", () => {
  const terminal = {
    error: "DeckTerm capability denied",
    reason: "missing_capability",
    capability: "terminal.create",
    resourceType: "root",
    resourceId: "root_0123abcd",
  };
  const folder = {
    reason: "missing_capability",
    capability: "root.use",
    resourceType: "root",
    resourceId: "root_0123abcd",
  };
  setCallerNotInvited(true);
  try {
    const notice = planRefusalNotice({
      title: "Couldn't open a terminal",
      status: 403,
      payload: terminal,
      scope: "terminal-create",
    });
    expect(notice.body).toBe(NO_ACCOUNT_TEXT);
    expect(notice.action).toBe(null);
    expect(notice.key).toBe("refusal:no_account");
    expect(describeAccessDenied(folder, { status: 403, scope: "files" }).text).toBe(
      NO_ACCOUNT_TEXT,
    );
    // Other refusals keep their own words.
    expect(
      describeAccessDenied({
        reason: "missing_capability",
        capability: "terminal.attach",
        resourceType: "terminal",
      }).code,
    ).toBe("missing_capability");
  } finally {
    setCallerNotInvited(false);
  }
  // Without the flag the folder sentences are back.
  expect(
    planRefusalNotice({
      title: "Couldn't open a terminal",
      status: 403,
      payload: terminal,
      scope: "terminal-create",
    }).key,
  ).toBe("refusal:no_folder");
  expect(describeAccessDenied(folder).code).toBe("no_folder");
});

// Sign-in in front of DeckTerm
// (docs/plans/2026-12-22-edge-signin-ended-design.md): the page's one notice
// for an ended sign-in, and when a 401 raises it.
import {
  endsSignIn,
  isEdgeSignInSource,
  raisesSignInNotice,
  signInEndedNotice,
  signInNoticeCovers401,
} from "./access-denied";

test("the sign-in ended notice: company sign-in offers its sign-in page, everywhere else a reload", () => {
  const company = signInEndedNotice({ companySignIn: true });
  expect(company).toEqual({
    title: "Your sign-in has ended",
    body: "Your terminals keep running on the server. Sign in again to go on where you left off.",
    actionLabel: "Sign in again",
    action: "signin",
    // The server closed the terminals: it stays until used.
    dismissible: false,
  });
  for (const edge of [signInEndedNotice({ companySignIn: false }), signInEndedNotice(), signInEndedNotice({})]) {
    expect(edge).toEqual({
      title: "Your sign-in has ended",
      body: "Your terminals keep running on the server. Reload the page to sign in again and go on where you left off.",
      actionLabel: "Reload page",
      action: "reload",
      // A connected terminal keeps working under it: it can be closed.
      dismissible: true,
    });
  }
});

test("the notice goes up once; after the person closed it, only for something they did", () => {
  expect(raisesSignInNotice({ shown: false, closed: false, again: false })).toBe(true);
  expect(raisesSignInNotice()).toBe(true);
  // It is up: nothing raises a second one.
  expect(raisesSignInNotice({ shown: true, closed: false, again: false })).toBe(false);
  expect(raisesSignInNotice({ shown: true, closed: false, again: true })).toBe(false);
  // Closed: a refused poll does not bring it back, a refused request of the
  // person or a terminal that stops does.
  expect(raisesSignInNotice({ shown: true, closed: true, again: false })).toBe(false);
  expect(raisesSignInNotice({ shown: true, closed: true, again: true })).toBe(true);
});

test("a person signed in at the edge: an Access token or the tunnel's header, nothing else", () => {
  expect(isEdgeSignInSource("cloudflare_access")).toBe(true);
  expect(isEdgeSignInSource("cloudflare_tunnel")).toBe(true);
  for (const source of ["oidc", "legacy_dev", "", undefined, null, "Cloudflare_Access"]) {
    expect(isEdgeSignInSource(source)).toBe(false);
  }
});

test("which 401 means the sign-in ended on an open page", () => {
  // Written by Cloudflare Access, or company sign-in's own answer: always.
  for (const edgeSignIn of [true, false]) {
    expect(endsSignIn({ kind: "access", edgeSignIn })).toBe(true);
    expect(endsSignIn({ kind: "signin_required", edgeSignIn })).toBe(true);
  }
  // Any other 401: only where this page's person signed in at the edge.
  expect(endsSignIn({ kind: "unauthorized", edgeSignIn: true })).toBe(true);
  expect(endsSignIn({ kind: "unauthorized", edgeSignIn: false })).toBe(false);
  expect(endsSignIn({ kind: "unauthorized" })).toBe(false);
  expect(endsSignIn({ kind: "unauthorized", edgeSignIn: "yes" })).toBe(false);
  expect(endsSignIn({ kind: "forbidden", edgeSignIn: true })).toBe(false);
  expect(endsSignIn()).toBe(false);
});

test("a page that has just loaded keeps the old 401 sentence; an open page with the notice does not repeat it", () => {
  // Fresh page: no notice yet and no status answer that named an edge sign-in
  // (a server whose own check refuses everyone answers 401 without it).
  expect(signInNoticeCovers401({ signInEnded: false, edgeSignIn: false })).toBe(false);
  expect(signInNoticeCovers401()).toBe(false);
  const fresh = planRefusalNotice({
    title: "Could not load setup status",
    status: 401,
    payload: { error: "Unauthorized", reason: "cloudflare_access_required" },
    scope: "setup",
  });
  expect(fresh.body).toContain("This server could not sign you in (reason: cloudflare_access_required)");
  expect(fresh.body).toContain("bash scripts/doctor.sh");
  expect(fresh.action).toBe("reload");
  // The notice is up, or the next event raises it: it speaks for every 401.
  expect(signInNoticeCovers401({ signInEnded: true, edgeSignIn: false })).toBe(true);
  expect(signInNoticeCovers401({ signInEnded: false, edgeSignIn: true })).toBe(true);
  expect(signInNoticeCovers401({ signInEnded: "true", edgeSignIn: 1 })).toBe(false);
});

// A person whose account is turned off, in the Access and tunnel sign-in
// modes: the status answer says so as auth.user.disabled, and the page keeps
// it in one flag that every poll asks.
import AccessDeniedModule from "./access-denied";

test("accountDisabledFromStatus reads auth.user.disabled of a person who signed in at the edge", () => {
  const read = AccessDeniedModule.accountDisabledFromStatus;
  const status = (source, disabled = true) => ({
    auth: { actor: { id: "a", source }, user: { id: "u1", role: "member", disabled } },
  });
  expect(read(status("cloudflare_access"))).toBe(true);
  expect(read(status("cloudflare_tunnel"))).toBe(true);
  expect(read(status("cloudflare_access", false))).toBe(false);
  // Only the exact value true counts.
  expect(read(status("cloudflare_access", "true"))).toBe(false);
  // Company sign-in signs such a person out; the page has nothing to add.
  expect(read(status("oidc"))).toBe(false);
  expect(read(status("legacy_dev"))).toBe(false);
  for (const other of [
    { auth: { actor: { source: "cloudflare_access" }, user: null } },
    { auth: { user: { disabled: true } } },
    { auth: null },
    { httpStatus: 401 },
    null,
    undefined,
  ]) {
    expect(read(other)).toBe(false);
  }
});

test("the account flag starts off and takes only true", () => {
  const { callerAccountOff, setCallerAccountOff } = AccessDeniedModule;
  expect(callerAccountOff()).toBe(false);
  try {
    setCallerAccountOff("yes");
    expect(callerAccountOff()).toBe(false);
    setCallerAccountOff(true);
    expect(callerAccountOff()).toBe(true);
  } finally {
    setCallerAccountOff(false);
  }
  expect(callerAccountOff()).toBe(false);
});

test("the card and the notice of a turned-off account share one title and the known sentence", () => {
  expect(AccessDeniedModule.accountOffNotice()).toEqual({
    title: "You cannot use DeckTerm right now",
    body: describeAccessDenied({ reason: "user_disabled" }).text,
    actionLabel: "Reload page",
  });
});
