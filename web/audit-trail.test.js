import { expect, test } from "bun:test";
import {
  AUDIT_COLUMNS,
  AuditTrailController,
  buildAuditQuery,
  buildAuditRows,
  describeAuditError,
  describeExportOutcome,
  filenameFromDisposition,
  localInputToIso,
  renderAuditSection,
  shouldShowAuditCategory,
} from "./audit-trail.js";
import { PANEL_INTROS } from "./feature-guide.js";

// The audit-trail screen's logic (audit S5): who sees the tab, the query it
// sends, what each column shows, the sentences, and a DOM render that only
// ever inserts text.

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
    replaceChildren(...nodes) {
      this.children = [...nodes];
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
      throw new Error("innerHTML must not be used for the audit trail");
    }
    all() {
      return [this, ...this.children.flatMap((c) => (c.all ? c.all() : []))];
    }
  }
  return { createElement: (tag) => new El(tag) };
}

const API_ROWS = [
  {
    id: "audit_2",
    at: "2026-12-12T10:05:00.000Z",
    actorId: "user_b",
    actorName: '<img src=x onerror="alert(1)">',
    action: "git.commit",
    resourceType: "root",
    resourceId: "root_1",
    decision: "allow",
    reason: "ok",
    data: { amend: false },
  },
  {
    id: "audit_1",
    at: "2026-12-12T10:00:00.000Z",
    actorId: null,
    actorName: null,
    action: "custom.thing",
    resourceType: "widget",
    resourceId: null,
    decision: "deny",
    reason: "unauthenticated",
    data: {},
  },
];

const fixedTime = (iso) => `local ${iso}`;

test("the tab shows for an enabled owner or administrator only", () => {
  const status = (user) => ({ auth: { user } });
  expect(shouldShowAuditCategory(status({ role: "owner", disabled: false }))).toBe(true);
  expect(shouldShowAuditCategory(status({ role: "admin", disabled: false }))).toBe(true);
  expect(shouldShowAuditCategory(status({ role: "member", disabled: false }))).toBe(false);
  expect(shouldShowAuditCategory(status({ role: "admin", disabled: true }))).toBe(false);
  expect(shouldShowAuditCategory(status(null))).toBe(false);
  expect(shouldShowAuditCategory(null)).toBe(false);
});

test("the query: local times become ISO, Until covers its whole minute, empty fields are left out", () => {
  expect(localInputToIso("")).toBeNull();
  expect(localInputToIso("not a time")).toBeNull();
  const from = new Date("2026-12-12T10:30").toISOString();
  const until = new Date(new Date("2026-12-12T11:00").getTime() + 60_000).toISOString();
  const query = new URLSearchParams(
    buildAuditQuery(
      {
        from: "2026-12-12T10:30",
        to: "2026-12-12T11:00",
        person: " user_b ",
        action: "git.",
        decision: "deny",
        resourceType: "",
        resourceId: "  ",
      },
      { cursor: "abc", limit: 50 },
    ),
  );
  expect(Object.fromEntries(query)).toEqual({
    from,
    to: until,
    person: "user_b",
    action: "git.",
    decision: "deny",
    limit: "50",
    cursor: "abc",
  });
  expect(buildAuditQuery({}, { format: "csv" })).toBe("format=csv");
});

test("each row: local time with the exact time kept, name beside id, plain action and reason, codes kept for the unknown", () => {
  const rows = buildAuditRows(API_ROWS, { formatTime: fixedTime });
  expect(rows[0]).toEqual({
    id: "audit_2",
    when: "local 2026-12-12T10:05:00.000Z",
    exactTime: "2026-12-12T10:05:00.000Z",
    who: '<img src=x onerror="alert(1)">',
    whoId: "user_b",
    what: "Git commit",
    actionCode: "git.commit",
    onWhat: "Folder root_1",
    result: "Allowed",
    resultKind: "allow",
    why: "Done",
    reasonCode: "ok",
  });
  expect(rows[1]).toMatchObject({
    who: "No signed-in person",
    whoId: "",
    what: "custom.thing",
    onWhat: "widget",
    result: "Refused",
    resultKind: "deny",
    why: "Not signed in",
  });
  // A name that is the id itself is not shown twice.
  const same = buildAuditRows([{ ...API_ROWS[0], actorId: "anonymous", actorName: "anonymous" }]);
  expect(same[0].who).toBe("anonymous");
  expect(same[0].whoId).toBe("");
  // Fix round 1: a change row and the row of a change that failed.
  const changes = buildAuditRows([
    { ...API_ROWS[0], id: "c1", reason: "change" },
    { ...API_ROWS[0], id: "c2", reason: "change_failed" },
  ]);
  expect(changes.map((r) => r.why)).toEqual(["Change made", "Change failed"]);
  expect(buildAuditRows(null)).toEqual([]);
  expect(buildAuditRows([null, {}, { id: "x" }]).length).toBe(1);
});

test("an end that failed, and a session a revoke could not stop, say so in a sentence with the cause", () => {
  const base = {
    at: "2026-12-12T10:05:00.000Z",
    actorId: "user_b",
    actorName: "Eva",
    resourceType: "terminal",
    resourceId: "term_1",
  };
  const read = (row) => {
    const [out] = buildAuditRows([{ ...base, id: "a", ...row }], { formatTime: fixedTime });
    return [out.what, out.onWhat, out.why, out.reasonCode];
  };
  const end = (data) =>
    read({ action: "terminal.end", decision: "allow", reason: "change_failed", data });

  // An End that a person asked for: the cause, and whose session it is.
  for (const [detail, cause] of [
    ["no_answer", "the stop got no answer in time"],
    ["still_running", "the session is still running"],
    ["unknown", "whether the session still runs could not be told"],
    ["account_unavailable", "it runs as a Unix account that is not the person's linked account now"],
    ["process_remains", "its program did not exit"],
    ["revocation_unproven", "the stop of everything the person ran is not proven yet"],
    ["end_not_recorded", "the session was stopped, but that could not be recorded"],
    // A word this page does not know is shown as it is.
    ["something_new", "something_new"],
    ["toString", "toString"],
  ]) {
    expect(end({ detail, sessionOwnerId: "user_c" })).toEqual([
      "End a terminal",
      "Terminal term_1",
      `The end failed: ${cause}. It is a session of user_c.`,
      "change_failed",
    ]);
  }
  // Their own session: who did it says it already.
  expect(end({ detail: "no_answer", sessionOwnerId: "user_b" })[2]).toBe(
    "The end failed: the stop got no answer in time.",
  );

  // An end that a timer tried: which one.
  for (const [by, timer] of [
    ["close-later", "the timer for closed tabs"],
    ["cleanup", "the timer for idle terminals"],
    ["reaper", "the timer for terminals nobody is connected to"],
    ["linked-view", "the clean-up of linked views that are no longer open"],
    ["something_new", "a timer"],
  ]) {
    expect(end({ by, detail: "still_running" })[2]).toBe(
      `The end by ${timer} failed: the session is still running.`,
    );
  }

  // A person's access was taken away and this session did not stop.
  expect(
    read({
      action: "terminal.revoked",
      decision: "deny",
      reason: "session_stop_failed",
      data: { detail: "no_answer" },
    }),
  ).toEqual([
    "Terminal not ended by a revoke",
    "Terminal term_1",
    "The person's access was taken away, but this session may still run: the stop got no answer in time.",
    "session_stop_failed",
  ]);
  expect(read({ action: "terminal.revoked", decision: "allow", reason: "user_disabled", data: {} })[0]).toBe(
    "Terminal ended by a revoke",
  );

  // DeckTerm stopped a session by itself.
  expect(
    read({
      action: "terminal.end",
      decision: "allow",
      reason: "session_left_behind",
      data: { sessionName: "deckterm_x_term_1" },
    }),
  ).toEqual([
    "End a terminal",
    "Terminal term_1",
    "DeckTerm stopped its session, which was still running after the terminal had ended",
    "session_left_behind",
  ]);

  // Without a cause the short words stay, and a changed file keeps its own.
  for (const data of [undefined, null, {}, { detail: 7 }]) {
    expect(end(data)[2]).toBe("Change failed");
    expect(
      read({ action: "terminal.revoked", decision: "deny", reason: "session_stop_failed", data })[2],
    ).toBe("The session may still run");
  }
  expect(
    read({ action: "file.write", decision: "allow", reason: "change_failed", data: { detail: "no_answer" } })[2],
  ).toBe("Change failed");
});

test("Result: what was allowed and then failed reads Failed, like a stop that did not work; an ordinary row reads as before", () => {
  const result = (action, decision, reason, data = {}) => {
    const [row] = buildAuditRows([{ ...API_ROWS[0], action, decision, reason, data }]);
    return [row.result, row.resultKind];
  };
  const failed = ["Failed", "deny"];
  expect(result("terminal.end", "allow", "change_failed", { detail: "no_answer" })).toEqual(failed);
  expect(result("file.write", "allow", "change_failed")).toEqual(failed);
  expect(result("git.commit", "allow", "change_failed")).toEqual(failed);
  expect(result("terminal.revoked", "deny", "session_stop_failed", { detail: "no_answer" })).toEqual(failed);

  expect(result("terminal.end", "allow", "role_end")).toEqual(["Allowed", "allow"]);
  expect(result("file.write", "allow", "change")).toEqual(["Allowed", "allow"]);
  expect(result("terminal.revoked", "allow", "user_disabled")).toEqual(["Allowed", "allow"]);
  expect(result("terminal.end", "deny", "foreign_person_terminal")).toEqual(["Refused", "deny"]);
});

test("the host monitor and its services: plain words for each action, the resource and how it ended", () => {
  const why = { may_not_act: "may_not_act", change: "Change made", change_done: "Done", change_failed: "Did not happen", change_unknown: "Outcome not known" };
  const row = (action, own = {}) => ({ ...API_ROWS[0], action, resourceType: "host-service", resourceId: "chat-large", ...own });
  const what = (action) => buildAuditRows([row(action)])[0].what;
  expect(["read", "preview", "start", "stop", "restart"].map((verb) => what(`host.service.${verb}`))).toEqual([
    "Read the services", "Look at a service", "Start a service", "Stop a service", "Restart a service",
  ]);
  for (const [reason, words] of Object.entries(why)) {
    expect(buildAuditRows([row("host.service.stop", { reason })])[0]).toMatchObject({ onWhat: "Service chat-large", why: words, reasonCode: reason });
  }
  // The same word of a change to files keeps its own label.
  expect(buildAuditRows([row("file.write", { reason: "change_failed" })])[0].why).toBe("Change failed");
  const older = { resourceType: "host", resourceId: null };
  expect(buildAuditRows([row("host.read", older), row("host.quiet", older)]).map((each) => [each.what, each.onWhat])).toEqual([
    ["Read the host monitor", "Host monitor"], ["Pause or resume GPU sampling", "Host monitor"],
  ]);
});

test("a request of a person whose account is turned off: plain words, the route it asked for, and account. among the suggestions", () => {
  const row = {
    ...API_ROWS[0],
    action: "account.refused",
    resourceType: "route",
    resourceId: "POST /api/terminals/:id/resize",
    decision: "deny",
    reason: "user_disabled",
  };
  expect(buildAuditRows([row])[0]).toMatchObject({
    what: "Use a turned-off account",
    onWhat: "Request POST /api/terminals/:id/resize",
    result: "Refused",
    why: "Account disabled",
    actionCode: "account.refused",
  });
  const suggested = renderAuditSection(fakeDocument(), { rows: [], filters: {} })
    .all()
    .filter((node) => node.tagName === "OPTION")
    .map((node) => node.value);
  expect(suggested).toContain("account.");
  expect(suggested).toContain("account.refused");
});

test("sentences: a bad filter names its field, a refusal is a sentence, an export says when its limit was reached", () => {
  expect(describeAuditError({ reason: "invalid_filter", field: "from" })).toBe(
    'The filter "From" is not valid. Correct it or clear the filters.',
  );
  expect(describeAuditError({ reason: "missing_role" })).toBe(
    "Your DeckTerm role does not allow this. Ask the DeckTerm owner.",
  );
  expect(describeAuditError({ reason: "request_failed_502" })).toBe(
    "The server could not answer (HTTP 502). Try again.",
  );
  expect(describeAuditError(new Error("Failed to fetch"))).toBe(
    "The audit trail could not be loaded. Try again.",
  );
  expect(describeExportOutcome({ format: "csv", rows: "12", limit: "50000", limitReached: false })).toBe(
    "Exported 12 rows as CSV.",
  );
  expect(describeExportOutcome({ format: "jsonl", rows: "1", limit: "50000", limitReached: false })).toBe(
    "Exported 1 row as JSON Lines.",
  );
  expect(describeExportOutcome({ format: "csv", rows: "0", limit: "50000", limitReached: false })).toBe(
    "No row matches the filters; the CSV file is empty.",
  );
  expect(
    describeExportOutcome({ format: "csv", rows: "50000", limit: "50000", limitReached: true }),
  ).toBe(
    "Exported the newest 50000 rows as CSV, the most one export holds (50000). Narrow the time range to export the older rows.",
  );
  expect(filenameFromDisposition('attachment; filename="deckterm-audit-20261212T100000Z.csv"', "csv")).toBe(
    "deckterm-audit-20261212T100000Z.csv",
  );
  expect(filenameFromDisposition('attachment; filename="../x y"', "jsonl")).toBe("deckterm-audit.jsonl");
});

test("the render inserts every value as text: plain columns, the exact time on hover, filters, exports and Load more", () => {
  const doc = fakeDocument();
  const section = renderAuditSection(
    doc,
    {
      rows: buildAuditRows(API_ROWS, { formatTime: fixedTime }),
      nextCursor: "next",
      filters: { decision: "deny" },
    },
    { notice: "Exported 2 rows as CSV." },
  );
  const nodes = section.all();
  const text = section.textContent;
  expect(text).toContain('<img src=x onerror="alert(1)">');
  for (const column of AUDIT_COLUMNS) expect(text).toContain(column);
  expect(AUDIT_COLUMNS).toEqual(["When", "Who", "What", "On what", "Result", "Why"]);
  expect(text).toContain(PANEL_INTROS["audit-trail"]);

  const time = nodes.find((n) => n.tagName === "TIME");
  expect(time.textContent).toBe("local 2026-12-12T10:05:00.000Z");
  expect(time.title).toBe("2026-12-12T10:05:00.000Z");
  expect(time.getAttribute("datetime")).toBe("2026-12-12T10:05:00.000Z");

  const actions = nodes
    .filter((n) => n.tagName === "BUTTON")
    .map((b) => b.dataset.auditAction)
    .sort();
  expect(actions).toEqual(["apply", "clear", "export-csv", "export-jsonl", "more"]);
  const decision = nodes.find((n) => n.tagName === "SELECT" && n.name === "decision");
  expect(decision.children.find((o) => o.selected).value).toBe("deny");
  expect(nodes.some((n) => n.getAttribute?.("role") === "status")).toBe(true);
  expect(text).not.toContain("No older rows.");
});

test("empty states and a refusal, each as a sentence", () => {
  const doc = fakeDocument();
  expect(renderAuditSection(doc, { rows: [] }, {}).textContent).toContain(
    "The audit trail has no rows yet.",
  );
  expect(renderAuditSection(doc, { rows: [], filters: { action: "git." } }, {}).textContent).toContain(
    "No row matches these filters.",
  );
  expect(renderAuditSection(doc, { rows: [] }, { loading: true }).textContent).toContain("Loading…");
  const refused = renderAuditSection(doc, { rows: [] }, { error: { reason: "missing_role" } });
  expect(refused.textContent).toContain("Your DeckTerm role does not allow this. Ask the DeckTerm owner.");
  expect(refused.textContent).not.toContain("no rows yet");
  expect(refused.all().some((n) => n.getAttribute?.("role") === "alert")).toBe(true);
  const last = renderAuditSection(
    doc,
    { rows: buildAuditRows(API_ROWS, { formatTime: fixedTime }), nextCursor: null },
    {},
  );
  expect(last.textContent).toContain("No older rows.");
  expect(last.all().some((n) => n.dataset?.auditAction === "more")).toBe(false);
});

function jsonResponse(body, status = 200, headers = {}) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...headers },
  });
}

test("the controller loads a page, loads more with the cursor, and exports with the applied filters", async () => {
  const calls = [];
  const saved = [];
  const fetchImpl = async (path) => {
    calls.push(path);
    if (path.startsWith("/api/audit/export")) {
      return new Response("time,person_id\r\n", {
        status: 200,
        headers: {
          "Content-Disposition": 'attachment; filename="deckterm-audit-20261212T100000Z.csv"',
          "X-DeckTerm-Audit-Rows": "2",
          "X-DeckTerm-Audit-Limit": "50000",
          "X-DeckTerm-Audit-Limit-Reached": "0",
        },
      });
    }
    if (path.includes("cursor=")) return jsonResponse({ rows: [API_ROWS[1]], nextCursor: null });
    return jsonResponse({ rows: [API_ROWS[0]], nextCursor: "c1" });
  };
  const doc = fakeDocument();
  const host = doc.createElement("div");
  const controller = new AuditTrailController({
    document: doc,
    fetchImpl,
    formatTime: fixedTime,
    saveFile: (blob, name) => saved.push({ name, size: blob.size }),
  });
  controller.filters = { decision: "allow" };
  controller.mount(host);
  await Bun.sleep(0);
  await Bun.sleep(0);
  expect(calls[0]).toBe("/api/audit?decision=allow&limit=50");
  expect(controller.rows.length).toBe(1);
  await controller.loadMore();
  expect(calls[1]).toBe("/api/audit?decision=allow&limit=50&cursor=c1");
  expect(controller.rows.map((r) => r.id)).toEqual(["audit_2", "audit_1"]);
  expect(host.textContent).toContain("No older rows.");

  await controller.exportAs("csv");
  expect(calls[2]).toBe("/api/audit/export?format=csv&decision=allow");
  expect(saved).toEqual([{ name: "deckterm-audit-20261212T100000Z.csv", size: 16 }]);
  expect(host.textContent).toContain("Exported 2 rows as CSV.");
});

test("the controller shows a refusal as a sentence and keeps no rows", async () => {
  const doc = fakeDocument();
  const host = doc.createElement("div");
  const controller = new AuditTrailController({
    document: doc,
    fetchImpl: async () =>
      jsonResponse({ error: "DeckTerm admin role required", reason: "missing_role" }, 403),
  });
  controller.host = host;
  await controller.reload();
  expect(controller.rows).toEqual([]);
  expect(host.textContent).toContain("Your DeckTerm role does not allow this. Ask the DeckTerm owner.");
  await controller.exportAs("jsonl");
  expect(host.textContent).toContain("Your DeckTerm role does not allow this. Ask the DeckTerm owner.");
});


// M8: the busy export and an unrecorded change are the server's sentences,
// not "could not be loaded".
test("describeAuditError explains the busy export and the other shared refusals", () => {
  expect(describeAuditError({ reason: "export_busy" })).toBe(
    "An export is already running. Wait until it has finished, then try again.",
  );
  expect(describeAuditError({ reason: "user_disabled" })).toContain("turned off");
  expect(describeAuditError({ reason: "identity_conflict" })).toContain("Settings, Users");
});
