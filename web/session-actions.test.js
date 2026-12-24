import { test, expect } from "bun:test";
import { readFileSync } from "node:fs";
import { planSessionRowAction } from "./session-actions";
import * as SA from "./session-actions";

const GOLDEN_SESSION_ROW = "<div class=\"session-row\" role=\"button\" tabindex=\"0\" data-session-id=\"t1\" data-row-action=\"attach\" data-attention=\"needs-input\" data-tier=\"0\" title=\"Session t1\">\n          <div class=\"session-row-main\">\n            <strong class=\"session-row-title\"><span class=\"session-badge active\">●</span> <span class=\"agent-tier-icon\" data-tier=\"0\" role=\"img\" aria-label=\"Needs you\" title=\"Needs your answer\">●</span><span class=\"session-row-name\">proj</span><span class=\"session-chip session-chip-attention\" data-kind=\"needs-input\">Needs your input</span><span class=\"session-chip session-chip-agent\">claude</span></strong>\n            <div class=\"session-row-cwd\">/home/u/proj</div>\n            <div class=\"session-row-attention\">Claude — Allow edit?</div>\n            <small>active · write</small>\n            \n          </div>\n          <span class=\"session-row-action\" aria-hidden=\"true\">Attach</span>\n        </div>";
const GOLDEN_OPERATOR_ROW = "<div class=\"session-row session-row-operator\" role=\"button\" tabindex=\"0\" data-session-id=\"op:alpha\" data-row-action=\"operator\" data-tier=\"4\" title=\"Shell\">\n          <div class=\"session-row-main\">\n            <strong class=\"session-row-title\"><span class=\"session-badge active\">●</span> <span class=\"agent-tier-icon\" data-tier=\"4\" role=\"img\" aria-label=\"Shell\">·</span><span class=\"session-row-name\">alpha</span><span class=\"session-chip session-chip-operator\">operator</span><span class=\"session-chip session-chip-agent\">claude · shell</span></strong>\n            <div class=\"session-row-cwd\">/srv/a</div>\n            <small>runs outside DeckTerm · last activity 1 min ago</small>\n          </div>\n          <span class=\"session-row-action\" aria-hidden=\"true\">Open</span>\n        </div>";

test("locally-open session focuses the existing tab", () => {
  const action = planSessionRowAction(
    { id: "abc", status: "active", sessionStatus: "active" },
    { isLocallyOpen: true },
  );
  expect(action.kind).toBe("focus");
  expect(action.label).toBe("Focus");
  expect(action.statusClass).toBe("active");
});

test("live session that is not open locally attaches", () => {
  const action = planSessionRowAction(
    { id: "abc", status: "active", sessionStatus: "active" },
    { isLocallyOpen: false },
  );
  expect(action.kind).toBe("attach");
  expect(action.label).toBe("Attach");
  expect(action.statusClass).toBe("active");
});

test("scheduled live session is presented as restorable", () => {
  const action = planSessionRowAction(
    {
      id: "abc",
      status: "active",
      sessionStatus: "active",
      terminationScheduledAt: Date.now() + 60_000,
    },
    { isLocallyOpen: false },
  );
  expect(action.kind).toBe("attach");
  expect(action.label).toBe("Restore");
  expect(action.statusClass).toBe("active");
});

test("ended session opens a new terminal in its cwd", () => {
  const action = planSessionRowAction(
    { id: "abc", status: "active", sessionStatus: "ended" },
    { isLocallyOpen: false },
  );
  expect(action.kind).toBe("open-here");
  expect(action.label).toBe("Open here");
  expect(action.statusClass).toBe("ended");
});

test("inactive session opens a new terminal in its cwd", () => {
  const action = planSessionRowAction(
    { id: "abc", status: "inactive", sessionStatus: "active" },
    { isLocallyOpen: false },
  );
  expect(action.kind).toBe("open-here");
  expect(action.label).toBe("Open here");
  expect(action.statusClass).toBe("ended");
});

test("locally-open wins even if the catalog marks it ended", () => {
  // A tab we hold open locally is always focusable; never downgrade to open-here.
  const action = planSessionRowAction(
    { id: "abc", status: "inactive", sessionStatus: "ended" },
    { isLocallyOpen: true },
  );
  expect(action.kind).toBe("focus");
  expect(action.statusClass).toBe("ended");
});

test("missing status fields default to a live (attachable) session", () => {
  const action = planSessionRowAction({ id: "abc" }, { isLocallyOpen: false });
  expect(action.kind).toBe("attach");
  expect(action.statusClass).toBe("active");
});

test("missing options object is treated as not locally open", () => {
  const action = planSessionRowAction({ id: "abc", status: "active" });
  expect(action.kind).toBe("attach");
});

// S3 one-tap resume: an ended row whose agent was alive when it died.
test("ended row with resume data offers Resume", () => {
  const action = planSessionRowAction(
    {
      id: "abc",
      status: "inactive",
      sessionStatus: "ended",
      resume: { agent: "claude", mode: "exact", cwd: "/home/u/proj" },
    },
    { isLocallyOpen: false },
  );
  expect(action.kind).toBe("resume");
  expect(action.label).toBe("Resume");
  expect(action.statusClass).toBe("ended");
  expect(action.agent).toBe("claude");
  expect(action.mode).toBe("exact");
});

test("Codex --last resumes with the plain Resume label", () => {
  const action = planSessionRowAction({
    id: "abc",
    sessionStatus: "ended",
    resume: { agent: "codex", mode: "last", cwd: "/p" },
  });
  expect(action.kind).toBe("resume");
  expect(action.label).toBe("Resume");
});

test("pick mode says the agent's picker opens", () => {
  const action = planSessionRowAction({
    id: "abc",
    sessionStatus: "ended",
    resume: { agent: "codex", mode: "pick", cwd: "/p" },
  });
  expect(action.kind).toBe("resume");
  expect(action.label).toBe("Resume (pick)");
});

test("an unknown resume shape falls back to Open here", () => {
  for (const resume of [
    null,
    { agent: "bash", mode: "exact", cwd: "/p" },
    { agent: "claude", mode: "auto", cwd: "/p" },
    "claude --resume",
  ]) {
    const action = planSessionRowAction({
      id: "abc",
      sessionStatus: "ended",
      resume,
    });
    expect(action.kind).toBe("open-here");
  }
});

test("a live row never becomes Resume", () => {
  const resume = { agent: "claude", mode: "exact", cwd: "/p" };
  expect(
    planSessionRowAction({ id: "abc", sessionStatus: "active", resume }).kind,
  ).toBe("attach");
  expect(
    planSessionRowAction(
      { id: "abc", sessionStatus: "active", resume },
      { isLocallyOpen: true },
    ).kind,
  ).toBe("focus");
});

test("Resume beats Focus on a dead tab that is still open here", () => {
  // After a tmux crash the page keeps the exited tab; focusing it shows a
  // dead terminal, so the row offers the one-tap Resume instead.
  const action = planSessionRowAction(
    {
      id: "abc",
      sessionStatus: "ended",
      resume: { agent: "claude", mode: "exact", cwd: "/p" },
    },
    { isLocallyOpen: true },
  );
  expect(action.kind).toBe("resume");
  expect(action.statusClass).toBe("ended");
});

// --- Sessions sheet rows: names and terminal text stay text ------------------
// A folder, a session or operator name, an agent name and the attention text
// all come from terminal output or the host, so they must reach the page as
// text, never as markup.

const HOSTILE = [
  "<img src=x onerror=alert(1)>",
  '"><b style="position:fixed;inset:0">x</b>',
  "'></a><a href=\"//example.invalid\">",
  "</span><script>1</script>",
];

const decodeEntities = (text) =>
  text
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&");

// Parse an HTML string the way a browser tokenizer would (Bun's HTMLRewriter)
// into a flat element list: tag, decoded attributes, decoded direct text.
async function parseElements(html) {
  const elements = [];
  const open = [];
  await new HTMLRewriter()
    .on("*", {
      element(el) {
        const node = {
          tag: el.tagName,
          attrs: Object.fromEntries(
            [...el.attributes].map(([name, value]) => [
              name,
              decodeEntities(value),
            ]),
          ),
          text: "",
        };
        elements.push(node);
        if (el.canHaveContent) {
          open.push(node);
          el.onEndTag(() => open.pop());
        }
      },
    })
    .onDocument({
      text(chunk) {
        if (open.length) open[open.length - 1].text += chunk.text;
      },
    })
    .transform(new Response(html))
    .text();
  for (const node of elements) node.text = decodeEntities(node.text);
  return elements;
}

// Tag, class and attribute names of every element: the row's shape.
const shapeOf = (elements) =>
  elements.map(
    (n) => `${n.tag}.${n.attrs.class || ""}[${Object.keys(n.attrs).sort().join(",")}]`,
  );
const byClass = (elements, cls) =>
  elements.find((n) => (n.attrs.class || "").split(" ").includes(cls));

const sessionRowView = (value, overrides = {}) => ({
  id: value,
  actionKind: "attach",
  actionLabel: "Attach",
  statusClass: "active",
  attentionKind: "needs-input",
  attentionLabel: "Needs your input",
  attentionText: value,
  tier: 0,
  tierIcon: { tier: 0, icon: "●", label: "Needs you", tooltip: value },
  rowTitle: value,
  title: value,
  cwd: value,
  agentChip: { kind: "agent", name: value, state: value },
  meta: ["active", "write", "tmux", "last activity just now"],
  terminationAt: 0,
  ...overrides,
});

const operatorRowView = (value) => ({
  id: value,
  tier: 2,
  tooltip: value,
  icon: "◐",
  word: "Working",
  name: value,
  agent: value,
  cwd: value,
  activity: "1 min ago",
});

test("session row: ordinary values render the same markup as before", () => {
  const html = SA.renderSessionRowHtml({
    id: "t1",
    actionKind: "attach",
    actionLabel: "Attach",
    statusClass: "active",
    attentionKind: "needs-input",
    attentionLabel: "Needs your input",
    attentionText: "Claude — Allow edit?",
    tier: 0,
    tierIcon: { tier: 0, icon: "●", label: "Needs you", tooltip: "Needs your answer" },
    rowTitle: "Session t1",
    title: "proj",
    cwd: "/home/u/proj",
    agentChip: { kind: "agent", name: "claude", state: "" },
    meta: ["active", "write", "", ""],
    terminationAt: 0,
  });
  expect(html).toBe(GOLDEN_SESSION_ROW);
});

test("operator row: ordinary values render the same markup as before", () => {
  const html = SA.renderOperatorSessionRowHtml({
    id: "op:alpha",
    tier: 4,
    tooltip: "Shell",
    icon: "·",
    word: "Shell",
    name: "alpha",
    agent: "claude",
    cwd: "/srv/a",
    activity: "1 min ago",
  });
  expect(html).toBe(GOLDEN_OPERATOR_ROW);
});

for (const hostile of HOSTILE) {
  test(`session row keeps ${JSON.stringify(hostile)} as text in every field`, async () => {
    const expected = shapeOf(await parseElements(SA.renderSessionRowHtml(sessionRowView("plain"))));
    const html = SA.renderSessionRowHtml(sessionRowView(hostile));
    const elements = await parseElements(html);
    // No element beyond the row's own, and no injected attribute.
    expect(shapeOf(elements)).toEqual(expected);
    expect(elements.some((n) => ["img", "b", "a", "script"].includes(n.tag))).toBe(false);
    const row = elements[0];
    expect(row.attrs["data-session-id"]).toBe(hostile);
    expect(row.attrs.title).toBe(hostile);
    expect(byClass(elements, "agent-tier-icon").attrs.title).toBe(hostile);
    expect(byClass(elements, "session-row-name").text).toBe(hostile);
    expect(byClass(elements, "session-row-cwd").text).toBe(hostile);
    expect(byClass(elements, "session-row-attention").text).toBe(hostile);
    expect(byClass(elements, "session-chip-agent").text).toBe(`${hostile} · ${hostile}`);
  });

  test(`session row keeps a resumable agent ${JSON.stringify(hostile)} as text`, async () => {
    const view = (value) =>
      sessionRowView(value, {
        actionKind: "resume",
        actionLabel: "Resume",
        statusClass: "ended",
        attentionKind: "",
        attentionLabel: "",
        attentionText: "",
        agentChip: { kind: "resume", agent: value },
      });
    const expected = shapeOf(await parseElements(SA.renderSessionRowHtml(view("plain"))));
    const elements = await parseElements(SA.renderSessionRowHtml(view(hostile)));
    expect(shapeOf(elements)).toEqual(expected);
    expect(byClass(elements, "session-chip-resume").text).toBe(`${hostile} · was running`);
  });

  test(`operator row keeps ${JSON.stringify(hostile)} as text in every field`, async () => {
    const expected = shapeOf(await parseElements(SA.renderOperatorSessionRowHtml(operatorRowView("plain"))));
    const elements = await parseElements(SA.renderOperatorSessionRowHtml(operatorRowView(hostile)));
    expect(shapeOf(elements)).toEqual(expected);
    const row = elements[0];
    expect(row.attrs["data-session-id"]).toBe(hostile);
    expect(row.attrs.title).toBe(hostile);
    expect(byClass(elements, "session-row-name").text).toBe(hostile);
    expect(byClass(elements, "session-row-cwd").text).toBe(hostile);
    expect(byClass(elements, "session-chip-agent").text).toBe(`${hostile} · working`);
  });
}

test("app.js has no escape helper that hands its input back unchanged", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  // e.g. (v) => (this.escapeHtml ? this.escapeHtml(v) : v)
  expect(app).not.toMatch(/\?\s*this\.escapeHtml\(\s*(\w+)\s*\)\s*:\s*\1\s*\)/);
});

// A double click must not mount one session twice: the attach from the Agents
// panel and from the Sessions sheet both hold the same "in flight" guard the
// resume and operator paths have, before their first network request.
test("attaching a session from the Agents panel or the Sessions sheet is guarded against a double click", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const between = (from, to) => {
    const start = app.indexOf(from);
    expect(start).toBeGreaterThan(-1);
    const end = app.indexOf(to, start);
    expect(end).toBeGreaterThan(start);
    return app.slice(start, end);
  };
  const guard = "if (this.sessionAttachesInFlight.has(sessionId))";
  for (const body of [
    between("  async activateAgentSession(sessionId) {", "  async goToNextAgent("),
    between("  async handleSessionRowActivate(sessionId) {", '      case "open-here":'),
  ]) {
    expect(body).toContain(guard);
    expect(body.indexOf(guard)).toBeLessThan(
      body.indexOf("cancelScheduledTerminalClose"),
    );
    expect(body).toContain("this.sessionAttachesInFlight.delete(sessionId);");
  }
});

// Look slice 8: the Sessions sheet draws the Error tier's icon with the
// existing red chip colours (the classes of the red "Error" attention chip);
// a row without that kind is drawn exactly as before.
test("an Error tier icon wears the red chip colours, other tier icons do not", () => {
  const view = {
    id: "t9",
    actionKind: "attach",
    actionLabel: "Attach",
    statusClass: "active",
    tier: 7,
    tierIcon: { tier: 7, icon: "×", label: "Error", tooltip: "Reported an error", kind: "error" },
    rowTitle: "Session t9",
    title: "proj",
  };
  expect(SA.renderSessionRowHtml(view)).toContain(
    '<span class="agent-tier-icon session-chip-attention" data-kind="error" data-tier="7" role="img" aria-label="Error" title="Reported an error">×</span>',
  );
  const plain = SA.renderSessionRowHtml({ ...view, tier: 1, tierIcon: { tier: 1, icon: "✓", label: "Done", tooltip: "Finished" } });
  expect(plain).toContain(
    '<span class="agent-tier-icon" data-tier="1" role="img" aria-label="Done" title="Finished">✓</span>',
  );
  // Only the one known kind becomes a class token.
  const hostile = SA.renderSessionRowHtml({ ...view, tierIcon: { ...view.tierIcon, kind: '" onclick="x' } });
  expect(hostile).not.toContain("onclick");
  expect(hostile).not.toContain("session-chip-attention");
});

test("the Sessions sheet gives the Error tier its icon, in the red chip colours", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  expect(app).toContain("tier === overview.TIER_ERROR");
  expect(app).toContain('kind: tier === overview.TIER_ERROR ? "error" : ""');
});

// A session whose end did not work yet: the server tries again by itself, so
// the row says that instead of a countdown that has run out.
const END_FAILED_LINE = "Could not be ended yet. DeckTerm is trying again.";

test("a row whose end failed says DeckTerm is trying again, in place of the countdown", async () => {
  const past = Date.now() - 60_000;
  const elements = await parseElements(
    SA.renderSessionRowHtml(sessionRowView("plain", { terminationAt: past, endFailed: true })),
  );
  const line = byClass(elements, "session-termination-countdown");
  expect(line.text).toBe(END_FAILED_LINE);
  // The countdown's timer fills every element with this attribute.
  expect(elements.some((n) => "data-termination-at" in n.attrs)).toBe(false);
  // The same line when the server names no deadline any more.
  expect(SA.renderSessionRowHtml(sessionRowView("plain", { endFailed: true }))).toContain(END_FAILED_LINE);
});

test("a row without a failed end keeps its countdown, and an ended row never says its end failed", () => {
  const at = Date.now() + 60_000;
  const html = SA.renderSessionRowHtml(sessionRowView("plain", { terminationAt: at }));
  expect(html).toContain(`data-termination-at="${at}"`);
  expect(html).not.toContain(END_FAILED_LINE);
  expect(SA.renderSessionRowHtml(sessionRowView("plain", { statusClass: "ended", endFailed: true }))).not.toContain(
    END_FAILED_LINE,
  );
});

test("a session whose end failed can still be attached", () => {
  const row = { id: "a", status: "active", sessionStatus: "active", endFailed: true };
  expect(planSessionRowAction(row, { isLocallyOpen: false })).toMatchObject({ kind: "attach", statusClass: "active" });
  expect(planSessionRowAction({ ...row, status: "detached", terminationScheduledAt: 1 }, {})).toMatchObject({
    kind: "attach",
    statusClass: "active",
  });
});

test("app.js hands the failed end of a listed session to its row", () => {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  expect(app.includes("endFailed: Boolean(s.endFailed),")).toBe(true);
});

// Closing a terminal asks the server to end the session later.
test("closing: scheduled, already ended, or failed", () => {
  const outcome = SA.closeRequestOutcome;
  expect(outcome({ status: 200, result: { ok: true, terminationScheduledAt: 5 } })).toBe("scheduled");
  expect(outcome({ status: 404, result: { error: "Terminal not found" } })).toBe("ended");
  for (const status of [0, 401, 403, 409, 429, 500, 502, 503]) {
    expect({ status, outcome: outcome({ status, result: { error: "x" } }) }).toEqual({ status, outcome: "failed" });
  }
  // An answer that cannot be read schedules nothing the page knows of.
  expect(outcome({ status: 200, result: null })).toBe("failed");
  expect(outcome({})).toBe("failed");
});

test("a close that could not be scheduled says the terminal is still running", () => {
  // Also when it was closed together with others: it speaks for itself.
  for (const batchSize of [0, 1, 3]) {
    expect(SA.planCloseNotice({ outcome: "failed", label: "proj", batchSize })).toEqual({
      kind: "warning",
      title: "proj is still running",
      body: "DeckTerm could not schedule its end. Open it from Sessions and close it again.",
    });
  }
});

test("the notices of a scheduled close keep their words", () => {
  const notice = SA.planCloseNotice;
  expect(notice({ outcome: "scheduled", label: "proj", batchSize: 1, terminationScheduledAt: 5 })).toEqual({
    kind: "info",
    title: "proj closed",
    body: "Restore it from Sessions within 15 minutes.",
  });
  expect(notice({ outcome: "scheduled", label: "proj", batchSize: 2, terminationScheduledAt: 5 })).toEqual({
    kind: "info",
    title: "2 terminals closed",
    body: "Restore them from Sessions within 15 minutes.",
  });
  expect(notice({ outcome: "scheduled", label: "proj", batchSize: 1, preservedByOtherClient: true })).toEqual({
    kind: "info",
    title: "proj closed",
    body: "It remains active in another client. You can restore it from Sessions.",
  });
  // Taken, but without a time for the end.
  expect(notice({ outcome: "scheduled", label: "proj", batchSize: 1 })).toEqual({
    kind: "warning",
    title: "proj closed",
    body: "Automatic termination could not be scheduled. It remains in Sessions.",
  });
});

test("the notice of a session that had already ended says so, and speaks for that one only", () => {
  for (const batchSize of [0, 1, 3]) {
    expect(SA.planCloseNotice({ outcome: "ended", label: "proj", batchSize })).toEqual({
      kind: "info",
      title: "proj closed",
      body: "It had already ended.",
    });
  }
});

// The part of closing that talks to the server (app.js, scheduleTerminalClose)
// and its toast, run against stand-ins for fetch and the page.
function loadClosePage(answer) {
  const app = readFileSync(new URL("./app.js", import.meta.url), "utf8");
  const methodSource = (name) => {
    const start = app.search(new RegExp("\\n  (async )?" + name + "\\("));
    if (start < 0) throw new Error("no method " + name);
    return app.slice(start + 1, app.indexOf("\n  }\n", start) + 4);
  };
  const names = ["scheduleTerminalClose", "showSessionCloseToast"];
  const asked = [];
  const fetchStub = async (url, init) => {
    asked.push(`${init.method} ${url}`);
    return answer();
  };
  const page = new Function("window", "fetch", "console", `return ({\n${names.map(methodSource).join(",\n")}\n});`)(
    { SessionActions: SA },
    fetchStub,
    { warn() {} },
  );
  const toasts = [];
  Object.assign(page, {
    closeUndoBatch: { startedAt: 0, entries: [{ id: "other" }, { id: "t1" }] },
    notify: (toast) => toasts.push(toast),
    queueTelemetryRefresh() {},
    syncWorkspaceLauncher() {},
  });
  return { page, toasts, asked };
}

test("app.js: a close the server refuses, or never answers, leaves a notice that the terminal runs on", async () => {
  for (const answer of [
    () => new Response(JSON.stringify({ error: "busy" }), { status: 503 }),
    () => {
      throw new TypeError("network down");
    },
  ]) {
    const { page, toasts, asked } = loadClosePage(answer);
    await page.scheduleTerminalClose("t1", { label: "proj", canUndo: true });
    // It asks for the later end only, never for the end itself.
    expect(asked).toEqual(["POST /api/terminals/t1/close-later"]);
    expect(toasts).toHaveLength(1);
    expect(toasts[0].title).toBe("proj is still running");
    expect(toasts[0].kind).toBe("warning");
    expect(toasts[0].actions.map((action) => action.label)).toEqual(["Sessions"]);
    // Its own toast, so the notice of a terminal closed with it cannot
    // replace it, and that one no longer counts this terminal.
    expect(toasts[0].key).not.toBe("session-close");
    expect(page.closeUndoBatch.entries).toEqual([{ id: "other" }]);
  }
});

test("app.js: a scheduled close offers Undo, and a session that had ended is closed without it", async () => {
  const done = loadClosePage(() => new Response(JSON.stringify({ ok: true, terminationScheduledAt: 5 }), { status: 200 }));
  await done.page.scheduleTerminalClose("t1", { label: "proj", canUndo: true });
  expect(done.toasts[0]).toMatchObject({ key: "session-close", id: "session-close-toast", kind: "info", title: "2 terminals closed" });
  expect(done.toasts[0].actions.map((action) => action.label)).toEqual(["Undo", "Sessions"]);

  const gone = loadClosePage(() => new Response(JSON.stringify({ error: "Terminal not found" }), { status: 404 }));
  gone.page.closeUndoBatch = null;
  await gone.page.scheduleTerminalClose("t1", { label: "proj", canUndo: false });
  expect(gone.toasts[0]).toMatchObject({
    key: "session-close",
    kind: "info",
    title: "proj closed",
    body: "It had already ended.",
  });
  expect(gone.toasts[0].actions.map((action) => action.label)).toEqual(["Sessions"]);
});
