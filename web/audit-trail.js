// Audit trail screen in Settings (audit S5, design
// docs/plans/2026-12-12-audit-trail-design.md).
//
// For the owner and administrators: the rows of the audit trail (who was
// allowed or refused what), newest first, with filters, "Load more" and two
// exports (CSV for a spreadsheet, JSON Lines for tools). The server is the
// gate (GET /api/audit and /api/audit/export, owner and administrators
// only); this page only hides the tab from anyone else.
//
// Split like web/users-admin.js: pure builders (no DOM, unit-tested in
// audit-trail.test.js), one DOM renderer that inserts every value as text
// (textContent, never markup), and a thin controller that fetches.

(function () {
  const PAGE_SIZE = 50;

  const AUDIT_COLUMNS = Object.freeze([
    "When",
    "Who",
    "What",
    "On what",
    "Result",
    "Why",
  ]);

  // Plain names for the actions people meet most. Anything else shows its
  // code, which the security guide's table explains.
  const ACTION_LABELS = Object.freeze({
    "terminal.create": "Open a terminal",
    "terminal.attach": "Connect to a terminal",
    "terminal.write": "Type into a terminal",
    "terminal.answer": "Answer an agent's question",
    "terminal.manage": "Manage a terminal",
    "terminal.end": "End a terminal",
    "terminal.resume": "Resume an agent",
    "terminal.revoked": "Terminal ended by a revoke",
    "terminal.operator_attach": "Attach to an operator session",
    "root.use": "Use a folder",
    "file.access": "Open a path",
    "file.write": "Save a file",
    "file.upload": "Upload a file",
    "file.mkdir": "Make a folder",
    "file.rename": "Rename or move",
    "file.trash": "Move to Trash",
    "file.trash.restore": "Restore from Trash",
    "file.trash.purge": "Delete from Trash",
    "files.replace": "Replace across files",
    "files.search": "Search files",
    "files.tree": "List a folder tree",
    "git.stage": "Git stage",
    "git.unstage": "Git unstage",
    "git.commit": "Git commit",
    "git.checkout": "Git switch branch",
    "git.branch": "Git branch",
    "git.stash": "Git stash",
    "git.discard": "Git discard changes",
    "git.push": "Git push",
    "git.pull": "Git pull",
    "git.fetch": "Git fetch",
    "merge.resolve": "Resolve a merge conflict",
    "users.list": "List people",
    "users.create": "Add a person",
    "users.update": "Change a person",
    "users.review": "Review a person",
    "grants.list": "List grants",
    "grants.create": "Give a grant",
    "grants.revoke": "Take a grant away",
    "grants.review": "Review grants",
    "sessions.list": "List everyone's sessions",
    "os_mapping.create": "Link a Unix account",
    "os_mapping.suspend": "Suspend a Unix account link",
    "os_mapping.reactivate": "Reactivate a Unix account link",
    "os_mapping.delete": "Remove a Unix account link",
    "auth.signin": "Sign in",
    "auth.signout": "Sign out",
    "auth.sessions.revoke": "End sign-ins",
    "account.refused": "Use a turned-off account",
    "bootstrap.admin.create": "Make the owner",
    "onboarding.apply": "Apply a Setup change",
    "onboarding.remediate": "Apply a Setup fix",
    "clipboard.write": "Paste an image",
    "task.create": "Make a task",
    "task.start": "Start a task",
    "task.delete": "Delete a task",
    "retention.prune": "Clean up old records",
    "host.read": "Read the host monitor",
    "host.quiet": "Pause or resume GPU sampling",
    "host.service.read": "Read the services",
    "host.service.preview": "Look at a service",
    "host.service.start": "Start a service",
    "host.service.stop": "Stop a service",
    "host.service.restart": "Restart a service",
    "audit.read": "Read the audit trail",
    "audit.export": "Export the audit trail",
  });

  const RESOURCE_LABELS = Object.freeze({
    root: "Folder",
    terminal: "Terminal",
    user: "Person",
    grant: "Grant",
    task: "Task",
    surface: "Feature",
    audit: "Audit trail",
    onboarding: "Setup",
    host: "Host monitor",
    "host-service": "Service",
    route: "Request",
  });

  const REASON_LABELS = Object.freeze({
    ok: "Done",
    // A Files or Git change: the row is written before the change, and a
    // second row says when the change then failed.
    change: "Change made",
    change_failed: "Change failed",
    // How the start, stop or restart of a service ended: its second row.
    change_done: "Done",
    change_unknown: "Outcome not known",
    owner: "Their own",
    role_owner: "Owner",
    role_admin: "Administrator",
    role_member: "Member",
    role_bundle: "Owner or administrator",
    role_end: "Administrator ends it",
    scoped_grant: "Granted for this",
    granted: "Granted for this",
    edge_trusted_tunnel: "Signed in at the tunnel",
    missing_capability: "No grant for this",
    missing_role: "Role does not allow it",
    user_disabled: "Account disabled",
    unauthenticated: "Not signed in",
    bootstrap_required: "No owner yet",
    identity_conflict: "Identity conflict",
    foreign_person_terminal: "Another person's terminal",
    no_matching_root: "Outside every folder",
    team_requires_isolation: "Needs per-user isolation",
    legacy_path_resolution: "Path checked",
    editor_save: "Saved in the editor",
    session_stop_failed: "The session may still run",
    session_left_behind:
      "DeckTerm stopped its session, which was still running after the terminal had ended",
  });

  // Why a session could not be ended (the `detail` of such a row), as the
  // second half of a sentence.
  const STOP_FAILURE_CAUSES = Object.freeze({
    no_answer: "the stop got no answer in time",
    still_running: "the session is still running",
    unknown: "whether the session still runs could not be told",
    account_unavailable: "it runs as a Unix account that is not the person's linked account now",
    process_remains: "its program did not exit",
    revocation_unproven: "the stop of everything the person ran is not proven yet",
    end_not_recorded: "the session was stopped, but that could not be recorded",
  });

  // The timers that end sessions by themselves (the `by` of such a row).
  const END_TIMERS = Object.freeze({
    "close-later": "the timer for closed tabs",
    cleanup: "the timer for idle terminals",
    reaper: "the timer for terminals nobody is connected to",
    "linked-view": "the clean-up of linked views that are no longer open",
  });

  // The same reason of a service's row: it was refused, did not begin or failed later.
  const SERVICE_REASON_LABELS = Object.freeze({
    change_failed: "Did not happen",
  });

  function reasonLabel(action, reason) {
    if (action.startsWith("host.service.") && Object.hasOwn(SERVICE_REASON_LABELS, reason)) {
      return SERVICE_REASON_LABELS[reason];
    }
    return Object.hasOwn(REASON_LABELS, reason) ? REASON_LABELS[reason] : reason;
  }

  // Suggestions for the action filter; a value ending in "." matches every
  // action that starts with it.
  const ACTION_SUGGESTIONS = Object.freeze([
    "terminal.",
    "file.",
    "files.",
    "git.",
    "users.",
    "grants.",
    "auth.",
    "account.",
    "audit.",
    ...Object.keys(ACTION_LABELS),
  ]);

  const FILTER_FIELDS = Object.freeze([
    "from",
    "to",
    "person",
    "action",
    "decision",
    "resourceType",
    "resourceId",
  ]);

  // Shared modules: browser globals, or CommonJS under bun.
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

  // The same rule as the Users tab: a signed-in owner or administrator whose
  // account is not disabled. The server checks again on every request.
  function shouldShowAuditCategory(status) {
    const user = status && typeof status === "object" ? status.auth?.user : null;
    if (!user || typeof user !== "object") return false;
    if (user.role !== "owner" && user.role !== "admin") return false;
    return user.disabled === false;
  }

  // A date-and-time field's value ("2026-12-12T10:30", the browser's local
  // time) as the ISO time the server takes. "Until" means until the end of
  // that minute, so it moves one minute on. Empty or unreadable: null.
  function localInputToIso(value, { endOfMinute = false } = {}) {
    if (typeof value !== "string" || !value.trim()) return null;
    const ms = new Date(value.trim()).getTime();
    if (!Number.isFinite(ms)) return null;
    return new Date(endOfMinute ? ms + 60_000 : ms).toISOString();
  }

  // Filters as typed in the form -> the query the server reads. Empty
  // fields are left out.
  function buildAuditQuery(filters = {}, { cursor = null, limit = null, format = null } = {}) {
    const params = new URLSearchParams();
    if (format) params.set("format", format);
    const from = localInputToIso(filters.from);
    const to = localInputToIso(filters.to, { endOfMinute: true });
    if (from) params.set("from", from);
    if (to) params.set("to", to);
    for (const key of ["person", "action", "decision", "resourceType", "resourceId"]) {
      const value = typeof filters[key] === "string" ? filters[key].trim() : "";
      if (value) params.set(key, value);
    }
    if (limit) params.set("limit", String(limit));
    if (cursor) params.set("cursor", cursor);
    return params.toString();
  }

  function defaultFormatTime(iso) {
    const date = new Date(iso);
    if (!Number.isFinite(date.getTime())) return String(iso ?? "");
    return date.toLocaleString(undefined, {
      year: "numeric",
      month: "short",
      day: "numeric",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
    });
  }

  function text(value) {
    return typeof value === "string" ? value : value == null ? "" : String(value);
  }

  // A session that could not be ended, as a sentence with the cause from the
  // row's data. Null for every other row, and for one that names no cause:
  // those show the short words of their reason.
  function describeFailedEnd(row, action, reason) {
    const data = row.data && typeof row.data === "object" ? row.data : {};
    const detail = typeof data.detail === "string" ? data.detail : "";
    if (!detail) return null;
    const cause = Object.hasOwn(STOP_FAILURE_CAUSES, detail) ? STOP_FAILURE_CAUSES[detail] : detail;
    if (action === "terminal.revoked" && reason === "session_stop_failed") {
      return `The person's access was taken away, but this session may still run: ${cause}.`;
    }
    if (action !== "terminal.end" || reason !== "change_failed") return null;
    if (data.by) {
      const by = text(data.by);
      const timer = Object.hasOwn(END_TIMERS, by) ? END_TIMERS[by] : "a timer";
      return `The end by ${timer} failed: ${cause}.`;
    }
    const owner = text(data.sessionOwnerId);
    // Their own session: the row's person is already named.
    const whose = owner && owner !== text(row.actorId) ? ` It is a session of ${owner}.` : "";
    return `The end failed: ${cause}.${whose}`;
  }

  function describeAction(action, reason) {
    if (action === "terminal.revoked" && reason === "session_stop_failed") {
      return "Terminal not ended by a revoke";
    }
    return Object.hasOwn(ACTION_LABELS, action) ? ACTION_LABELS[action] : action;
  }

  // A change that was allowed and then failed, or a session that a revoke could
  // not stop. The row's decision says something else: that it was allowed, or
  // that it was refused.
  function didFail(action, reason) {
    return (
      reason === "change_failed" ||
      (action === "terminal.revoked" && reason === "session_stop_failed")
    );
  }

  // Rows from GET /api/audit -> what the table shows. Pure. Reads only the
  // fields it names; every one is shown as text.
  function buildAuditRows(rows, { formatTime = defaultFormatTime } = {}) {
    const list = Array.isArray(rows) ? rows : [];
    return list
      .filter((row) => row && typeof row === "object" && row.id)
      .map((row) => {
        const action = text(row.action);
        const reason = text(row.reason);
        const resourceType = text(row.resourceType);
        const resourceId = text(row.resourceId);
        const actorId = text(row.actorId);
        const actorName = text(row.actorName).trim();
        const failed = didFail(action, reason);
        const allowed = !failed && row.decision === "allow";
        return {
          id: text(row.id),
          when: formatTime(row.at),
          exactTime: text(row.at),
          // No id: a request nobody had signed in for, or the server's own work.
          who: actorName || actorId || "No signed-in person",
          // The id under the name, unless the name is the id itself.
          whoId: actorName && actorId && actorName !== actorId ? actorId : "",
          what: describeAction(action, reason),
          actionCode: action,
          onWhat: [
            Object.hasOwn(RESOURCE_LABELS, resourceType)
              ? RESOURCE_LABELS[resourceType]
              : resourceType,
            resourceId,
          ]
            .filter(Boolean)
            .join(" "),
          result: failed
            ? "Failed"
            : allowed
              ? "Allowed"
              : row.decision === "deny"
                ? "Refused"
                : text(row.decision),
          resultKind: allowed ? "allow" : "deny",
          why: describeFailedEnd(row, action, reason) ?? reasonLabel(action, reason),
          reasonCode: reason,
        };
      });
  }

  const FIELD_NAMES = Object.freeze({
    from: "From",
    to: "Until",
    person: "Person",
    action: "Action",
    decision: "Result",
    resourceType: "On what",
    resourceId: "Item",
    limit: "Number of rows",
    cursor: "Load more",
    format: "Export format",
  });

  // A refusal or a failure -> the sentence the screen shows.
  function describeAuditError(error) {
    if (!error) return "";
    const reason = typeof error === "string" ? error : error.reason || error.message;
    if (reason === "invalid_filter") {
      const field = typeof error === "object" && error.field ? error.field : "";
      const name = FIELD_NAMES[field] || "a filter";
      return `The filter "${name}" is not valid. Correct it or clear the filters.`;
    }
    const denial = resolveSharedModule("AccessDenied", "./access-denied")?.describeAccessDenied?.({
      reason,
    });
    if (denial?.text) return denial.text;
    const http = String(reason || "").match(/^request_failed_(\d+)$/);
    if (http) return `The server could not answer (HTTP ${http[1]}). Try again.`;
    return "The audit trail could not be loaded. Try again.";
  }

  // What the screen says after an export, from the answer's headers.
  function describeExportOutcome({ format, rows, limit, limitReached }) {
    const kind = format === "csv" ? "CSV" : "JSON Lines";
    const count = Number(rows) || 0;
    const noun = count === 1 ? "row" : "rows";
    if (limitReached) {
      return `Exported the newest ${count} ${noun} as ${kind}, the most one export holds (${limit}). Narrow the time range to export the older rows.`;
    }
    if (count === 0) return `No row matches the filters; the ${kind} file is empty.`;
    return `Exported ${count} ${noun} as ${kind}.`;
  }

  function filenameFromDisposition(header, format) {
    const match = /filename="([A-Za-z0-9._-]+)"/.exec(String(header || ""));
    return match ? match[1] : `deckterm-audit.${format === "csv" ? "csv" : "jsonl"}`;
  }

  // ── DOM renderer (text nodes only) ───────────────────────────────────────
  //
  // view: { rows (from buildAuditRows), nextCursor, filters }; state:
  // { loading, loadingMore, exporting, error, notice }. Returns one
  // <section>. Every value goes in through textContent, a property or a
  // data attribute, never through innerHTML.
  function renderAuditSection(doc, view = {}, state = {}) {
    const el = (tag, className, value) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (value !== undefined) node.textContent = value;
      return node;
    };
    const button = (label, action, extra = "") => {
      const node = el("button", `users-admin-btn audit-trail-btn${extra ? ` ${extra}` : ""}`, label);
      node.type = "button";
      node.dataset.auditAction = action;
      return node;
    };
    const filters = view.filters || {};
    const busy = Boolean(state.loading || state.loadingMore || state.exporting);

    const section = el("section", "audit-trail");
    section.setAttribute("aria-labelledby", "audit-trail-title");

    const header = el("div", "audit-trail-header");
    const title = el("h3", "users-admin-section-title", "Audit trail");
    title.id = "audit-trail-title";
    header.appendChild(title);
    section.appendChild(header);

    const intro = resolveSharedModule("FeatureGuide", "./feature-guide")?.PANEL_INTROS?.["audit-trail"];
    if (intro) section.appendChild(el("p", "audit-trail-intro", intro));

    // Filters
    const form = el("form", "audit-trail-filters");
    form.dataset.auditForm = "filters";
    form.setAttribute("aria-label", "Filter the audit trail");
    const field = (label, name, control) => {
      const wrap = el("label", "users-admin-field audit-trail-field");
      wrap.appendChild(el("span", "", label));
      control.name = name;
      control.className = "users-admin-input small";
      wrap.appendChild(control);
      form.appendChild(wrap);
      return control;
    };
    const input = (type, value, placeholder) => {
      const node = el("input");
      node.type = type;
      node.value = value || "";
      if (placeholder) node.placeholder = placeholder;
      return node;
    };
    field("From", "from", input("datetime-local", filters.from));
    field("Until", "to", input("datetime-local", filters.to));
    field("Person (id)", "person", input("text", filters.person, "user id"));
    const actionInput = input("text", filters.action, "git.commit, or git. for all");
    actionInput.setAttribute("list", "audit-trail-actions");
    field("Action", "action", actionInput);
    const actions = el("datalist");
    actions.id = "audit-trail-actions";
    for (const suggestion of ACTION_SUGGESTIONS) {
      const option = el("option");
      option.value = suggestion;
      actions.appendChild(option);
    }
    form.appendChild(actions);
    const decision = el("select");
    for (const [value, label] of [
      ["", "Any"],
      ["allow", "Allowed"],
      ["deny", "Refused"],
    ]) {
      const option = el("option", "", label);
      option.value = value;
      if ((filters.decision || "") === value) option.selected = true;
      decision.appendChild(option);
    }
    field("Result", "decision", decision);
    const resourceType = el("select");
    for (const [value, label] of [["", "Anything"], ...Object.entries(RESOURCE_LABELS)]) {
      const option = el("option", "", label);
      option.value = value;
      if ((filters.resourceType || "") === value) option.selected = true;
      resourceType.appendChild(option);
    }
    field("On what", "resourceType", resourceType);
    field("Item (id)", "resourceId", input("text", filters.resourceId, "folder, terminal or person id"));

    const formActions = el("div", "audit-trail-form-actions");
    const apply = button(state.loading ? "Loading…" : "Apply filters", "apply", "primary");
    apply.type = "submit";
    if (busy) apply.disabled = true;
    formActions.appendChild(apply);
    formActions.appendChild(button("Clear", "clear"));
    form.appendChild(formActions);
    section.appendChild(form);

    // Export
    const exportBar = el("div", "audit-trail-export");
    exportBar.appendChild(el("span", "audit-trail-export-label", "Export what the filters show:"));
    const csv = button(state.exporting === "csv" ? "Exporting…" : "Export CSV", "export-csv");
    const jsonl = button(state.exporting === "jsonl" ? "Exporting…" : "Export JSON Lines", "export-jsonl");
    if (busy) {
      csv.disabled = true;
      jsonl.disabled = true;
    }
    exportBar.appendChild(csv);
    exportBar.appendChild(jsonl);
    section.appendChild(exportBar);

    if (state.notice) {
      const notice = el("p", "audit-trail-notice", state.notice);
      notice.setAttribute("role", "status");
      section.appendChild(notice);
    }
    if (state.error) {
      const alert = el("p", "users-admin-error", describeAuditError(state.error));
      alert.setAttribute("role", "alert");
      section.appendChild(alert);
    }

    const rows = Array.isArray(view.rows) ? view.rows : [];
    if (!rows.length) {
      if (!state.error) {
        section.appendChild(
          el(
            "p",
            "audit-trail-empty",
            state.loading
              ? "Loading…"
              : FILTER_FIELDS.some((key) => filters[key])
                ? "No row matches these filters."
                : "The audit trail has no rows yet.",
          ),
        );
      }
      return section;
    }

    const table = el("table", "users-admin-table audit-trail-table");
    const thead = el("thead");
    const headRow = el("tr");
    for (const column of AUDIT_COLUMNS) headRow.appendChild(el("th", "", column));
    thead.appendChild(headRow);
    table.appendChild(thead);
    const tbody = el("tbody");
    for (const row of rows) {
      const tr = el("tr", "users-admin-row audit-trail-row");
      tr.dataset.auditRow = row.id;
      const cell = (label) => {
        const td = el("td");
        td.dataset.label = label;
        tr.appendChild(td);
        return td;
      };
      const when = el("time", "audit-trail-when", row.when);
      when.setAttribute("datetime", row.exactTime);
      when.title = row.exactTime;
      cell("When").appendChild(when);
      const whoCell = cell("Who");
      const who = el("div", "users-admin-user-cell");
      who.appendChild(el("span", "users-admin-user-email", row.who));
      if (row.whoId) who.appendChild(el("span", "users-admin-user-name", row.whoId));
      whoCell.appendChild(who);
      const whatCell = cell("What");
      whatCell.textContent = row.what;
      if (row.actionCode && row.actionCode !== row.what) whatCell.title = row.actionCode;
      cell("On what").textContent = row.onWhat || "—";
      cell("Result").appendChild(
        el("span", `users-admin-badge audit-trail-result ${row.resultKind}`, row.result),
      );
      const whyCell = cell("Why");
      whyCell.textContent = row.why || "—";
      if (row.reasonCode && row.reasonCode !== row.why) whyCell.title = row.reasonCode;
      tbody.appendChild(tr);
    }
    table.appendChild(tbody);
    section.appendChild(table);

    if (view.nextCursor) {
      const more = button(state.loadingMore ? "Loading…" : "Load more", "more");
      if (busy) more.disabled = true;
      const moreBox = el("div", "audit-trail-more");
      moreBox.appendChild(more);
      section.appendChild(moreBox);
    } else {
      section.appendChild(el("p", "audit-trail-end", "No older rows."));
    }
    return section;
  }

  // ── Controller (browser) ─────────────────────────────────────────────────

  async function readJson(res) {
    try {
      return await res.json();
    } catch {
      return null;
    }
  }

  class AuditTrailController {
    constructor(options = {}) {
      this.doc = options.document || (typeof document !== "undefined" ? document : null);
      this.fetchImpl =
        options.fetchImpl || (typeof fetch === "function" ? fetch.bind(globalThis) : null);
      this.formatTime = options.formatTime || defaultFormatTime;
      // Saves a downloaded export; replaceable in tests.
      this.saveFile = options.saveFile || ((blob, name) => this.downloadBlob(blob, name));
      this.host = null;
      this.filters = {};
      this.rows = [];
      this.nextCursor = null;
      this.loading = false;
      this.loadingMore = false;
      this.exporting = null;
      this.error = null;
      this.notice = null;
      this.loaded = false;
    }

    // Each visit reads the newest rows again, with the filters kept.
    mount(host) {
      this.host = host;
      this.render();
      this.reload();
    }

    render() {
      if (!this.host || !this.doc) return;
      const section = renderAuditSection(
        this.doc,
        {
          rows: buildAuditRows(this.rows, { formatTime: this.formatTime }),
          nextCursor: this.nextCursor,
          filters: this.filters,
        },
        {
          loading: this.loading,
          loadingMore: this.loadingMore,
          exporting: this.exporting,
          error: this.error,
          notice: this.notice,
        },
      );
      this.host.replaceChildren(section);
      this.bind(section);
    }

    bind(section) {
      section.addEventListener?.("click", (event) => {
        const target = event.target?.closest?.("[data-audit-action]");
        if (!target || target.type === "submit") return;
        const action = target.dataset.auditAction;
        if (action === "clear") {
          this.filters = {};
          this.reload();
        } else if (action === "more") this.loadMore();
        else if (action === "export-csv") this.exportAs("csv");
        else if (action === "export-jsonl") this.exportAs("jsonl");
      });
      section.querySelector?.("[data-audit-form]")?.addEventListener("submit", (event) => {
        event.preventDefault();
        this.filters = this.readForm(event.target);
        this.reload();
      });
    }

    readForm(form) {
      const out = {};
      for (const key of FILTER_FIELDS) {
        const value = form?.elements?.[key]?.value;
        if (typeof value === "string" && value.trim()) out[key] = value.trim();
      }
      return out;
    }

    async fetchPage(cursor) {
      const query = buildAuditQuery(this.filters, { cursor, limit: PAGE_SIZE });
      const res = await this.fetchImpl(`/api/audit?${query}`);
      const body = await readJson(res);
      if (!res.ok) {
        const error = { reason: body?.reason || `request_failed_${res.status}`, field: body?.field };
        throw error;
      }
      return body || { rows: [], nextCursor: null };
    }

    async reload() {
      this.loading = true;
      this.error = null;
      this.notice = null;
      this.render();
      try {
        const page = await this.fetchPage(null);
        this.rows = Array.isArray(page.rows) ? page.rows : [];
        this.nextCursor = page.nextCursor || null;
        this.loaded = true;
      } catch (error) {
        this.rows = [];
        this.nextCursor = null;
        this.error = error;
      } finally {
        this.loading = false;
        this.render();
      }
    }

    async loadMore() {
      if (!this.nextCursor || this.loadingMore) return;
      this.loadingMore = true;
      this.error = null;
      this.render();
      try {
        const page = await this.fetchPage(this.nextCursor);
        this.rows = this.rows.concat(Array.isArray(page.rows) ? page.rows : []);
        this.nextCursor = page.nextCursor || null;
      } catch (error) {
        this.error = error;
      } finally {
        this.loadingMore = false;
        this.render();
      }
    }

    async exportAs(format) {
      if (this.exporting) return;
      this.exporting = format;
      this.error = null;
      this.notice = null;
      this.render();
      try {
        const query = buildAuditQuery(this.filters, { format });
        const res = await this.fetchImpl(`/api/audit/export?${query}`);
        if (!res.ok) {
          const body = await readJson(res);
          throw { reason: body?.reason || `request_failed_${res.status}`, field: body?.field };
        }
        const blob = await res.blob();
        this.saveFile(blob, filenameFromDisposition(res.headers.get("content-disposition"), format));
        this.notice = describeExportOutcome({
          format,
          rows: res.headers.get("x-deckterm-audit-rows"),
          limit: res.headers.get("x-deckterm-audit-limit"),
          limitReached: res.headers.get("x-deckterm-audit-limit-reached") === "1",
        });
      } catch (error) {
        this.error = error;
      } finally {
        this.exporting = null;
        this.render();
      }
    }

    downloadBlob(blob, name) {
      if (!this.doc || typeof URL === "undefined") return;
      const url = URL.createObjectURL(blob);
      const link = this.doc.createElement("a");
      link.href = url;
      link.download = name;
      link.hidden = true;
      this.doc.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 1000);
    }
  }

  const AuditTrailModule = {
    AUDIT_COLUMNS,
    ACTION_LABELS,
    PAGE_SIZE,
    shouldShowAuditCategory,
    localInputToIso,
    buildAuditQuery,
    buildAuditRows,
    describeAuditError,
    describeExportOutcome,
    filenameFromDisposition,
    renderAuditSection,
    AuditTrailController,
  };

  if (typeof window !== "undefined") {
    window.AuditTrail = AuditTrailModule;
  }
  if (typeof module !== "undefined" && module.exports) {
    module.exports = AuditTrailModule;
  }
})();
