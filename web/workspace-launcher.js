// Zero-terminal launcher: what the workspace shows once the last terminal is
// closed (it used to be a blank black canvas). A primary New terminal button,
// up to five sessions from the server catalog that one click brings back
// (attach / restore / open here), up to five recent directories (click = new
// terminal there) and a few key shortcuts.
//
// Before this server has an owner it shows a two-step setup card instead
// (planLauncherSetup), when the server cannot sign the visitor in it says
// so rather than offering a terminal that cannot open, a person who passed
// Cloudflare Access but has no DeckTerm account sees their own ID to send to
// the owner, and one whose account is turned off reads that it is.
//
// The plan* helpers are pure and unit-tested; renderWorkspaceLauncher builds
// the DOM from their output (browser-only). TerminalManager in app.js owns
// when the launcher shows and what each click does.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported object below.
(function () {
  const LAUNCHER_LIMIT = 5;
  const LAUNCHER_SHORTCUT_IDS = [
    "command-palette",
    "quick-open",
    "search-terminal",
    "help",
  ];

  function resolvePlanRow() {
    if (
      typeof window !== "undefined" &&
      window.SessionActions?.planSessionRowAction
    ) {
      return window.SessionActions.planSessionRowAction;
    }
    if (typeof require !== "undefined") {
      try {
        return require("./session-actions").planSessionRowAction;
      } catch {
        // fall through
      }
    }
    return (session) => {
      const live =
        session?.sessionStatus !== "ended" && session?.status !== "inactive";
      if (!live) return { kind: "open-here", label: "Open here" };
      return {
        kind: "attach",
        label: session?.terminationScheduledAt ? "Restore" : "Attach",
      };
    };
  }

  function resolveBrandMarkSvg() {
    if (typeof window !== "undefined" && window.BrandMark?.brandMarkSvg) {
      return window.BrandMark.brandMarkSvg;
    }
    if (typeof require !== "undefined") {
      try {
        return require("./brand-mark").brandMarkSvg;
      } catch {
        // fall through
      }
    }
    return null;
  }

  function resolveAccessDenied() {
    if (typeof window !== "undefined" && window.AccessDenied) {
      return window.AccessDenied;
    }
    if (typeof require !== "undefined") {
      try {
        return require("./access-denied");
      } catch {
        // fall through
      }
    }
    return null;
  }

  function normalizeDir(value) {
    const text = String(value || "").trim();
    if (!text) return "";
    if (text === "/") return "/";
    return text.replace(/\/+$/, "") || "/";
  }

  function baseName(path) {
    if (path === "/") return "/";
    const parts = path.split("/").filter(Boolean);
    return parts[parts.length - 1] || path;
  }

  function activityOf(session) {
    const n = Number(session?.lastActivityAt ?? session?.createdAt);
    return Number.isFinite(n) ? n : 0;
  }

  function isLive(session) {
    return session?.sessionStatus !== "ended" && session?.status !== "inactive";
  }

  // An ended row whose agent can be resumed with one tap (slice S3).
  function isResumable(session) {
    return !isLive(session) && Boolean(session?.resume);
  }

  // Sessions the launcher offers: not already open in this browser, live ones
  // (attach / restore a recently closed tab) first, then ended ones whose
  // agent can be resumed, then other ended ones (open a fresh terminal in
  // that directory), newest activity first.
  function planLauncherSessions(catalog, options = {}) {
    const {
      openIds = [],
      limit = LAUNCHER_LIMIT,
      planRow = resolvePlanRow(),
      titleOf = (session) => baseName(normalizeDir(session?.cwd)) || "Terminal",
    } = options;
    const open = new Set(openIds);
    const list = (Array.isArray(catalog) ? catalog : []).filter(
      (session) => session && session.id && !open.has(session.id),
    );
    list.sort((a, b) => {
      const liveDiff = Number(isLive(b)) - Number(isLive(a));
      if (liveDiff) return liveDiff;
      const resumeDiff = Number(isResumable(b)) - Number(isResumable(a));
      if (resumeDiff) return resumeDiff;
      return activityOf(b) - activityOf(a);
    });
    return list.slice(0, Math.max(0, limit)).map((session) => {
      const plan = planRow(session, { isLocallyOpen: false }) || {};
      return {
        id: session.id,
        title: String(titleOf(session) || "Terminal"),
        cwd: normalizeDir(session.cwd),
        kind: plan.kind || "open-here",
        actionLabel: plan.label || "Open here",
        restorable: Boolean(session.terminationScheduledAt) && isLive(session),
      };
    });
  }

  // Recent directories: the current directory first, then the sessions the
  // server lists for this person, by activity, then the recent folders of
  // their settings (newest first, as given). Unique. Nothing the browser keeps
  // by itself goes in: it can be another person's.
  function planRecentDirectories({
    currentCwd = "",
    catalog = [],
    recentFolders = [],
    limit = LAUNCHER_LIMIT,
  } = {}) {
    const ordered = [];
    ordered.push(currentCwd);
    [...(Array.isArray(catalog) ? catalog : [])]
      .filter(Boolean)
      .sort((a, b) => activityOf(b) - activityOf(a))
      .forEach((session) => ordered.push(session.cwd));
    for (const entry of Array.isArray(recentFolders) ? recentFolders : []) {
      ordered.push(entry?.cwd);
    }

    const seen = new Set();
    const dirs = [];
    for (const value of ordered) {
      const path = normalizeDir(value);
      if (!path || seen.has(path)) continue;
      seen.add(path);
      dirs.push({ path, name: baseName(path) });
      if (dirs.length >= limit) break;
    }
    return dirs;
  }

  // A few documented shortcuts (from keyboard-shortcuts.js), in the given order.
  function planLauncherShortcuts(shortcuts, ids = LAUNCHER_SHORTCUT_IDS) {
    const list = Array.isArray(shortcuts) ? shortcuts : [];
    return (Array.isArray(ids) ? ids : [])
      .map((id) => list.find((shortcut) => shortcut?.id === id))
      .filter((shortcut) => shortcut && shortcut.keys?.length)
      .map((shortcut) => ({
        id: shortcut.id,
        label: shortcut.label,
        keys: shortcut.keys[0],
      }));
  }

  // Browsers keep Ctrl+N for a new browser window; only an installed app
  // window receives it. Elsewhere the launcher focuses its button: Enter.
  function newTerminalHint({ standalone = false } = {}) {
    return standalone ? ["Ctrl", "N"] : ["Enter"];
  }

  // ── First run: the setup card ──────────────────────────────────────────────

  const DEFAULT_TOKEN_PATH = "$DECKTERM_STATE_DIR/bootstrap-token";

  // Quote a path for the shell only when it needs it, so the common case
  // reads plainly. The documented default keeps its $VARIABLE expandable.
  function shellQuote(path) {
    if (/^[\w@%+=:,./$-]+$/.test(path)) return path;
    return `'${path.replace(/'/g, "'\\''")}'`;
  }

  // The cloudflare-tunnel edge vouches for its visitors, so terminals open
  // before any owner exists (foundation gate "edge_trusted_tunnel"). A
  // visitor the edge did not name gets no answer at all (401).
  const EDGE_TRUSTED_SOURCES = new Set(["cloudflare_tunnel"]);
  // DECKTERM_LEGACY_NO_BOOTSTRAP lets terminals through only in these
  // runtimes. The status payload does not say whether the flag is set, so in
  // them the card waits for a real bootstrap_required refusal.
  const BYPASS_CAPABLE_ENVIRONMENTS = new Set(["development", "dev", "test"]);

  // The command that writes a new first-owner token without a restart.
  const RENEW_TOKEN_COMMAND = "bun scripts/setup-token.ts";

  // The token's expiry as plain local text ("2026-12-12 16:30"), or null when
  // the server sent no valid time. The server's string is parsed, never
  // echoed, so only digits and separators reach the card (the same rule as
  // web/setup-bootstrap.js).
  function formatTokenExpiry(value) {
    if (typeof value !== "string" || !value) return null;
    const ms = Date.parse(value);
    if (!Number.isFinite(ms)) return null;
    const d = new Date(ms);
    const pad2 = (n) => String(n).padStart(2, "0");
    return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
  }

  // The words of web/signin.js for a refused copy, so both pages say the same.
  const COPY_FAILED = "Copy did not work. Select the ID and copy it.";

  /** Copies text with the given clipboard; true when it worked. */
  async function copyText(text, clipboard) {
    if (!clipboard || typeof clipboard.writeText !== "function") return false;
    try {
      await clipboard.writeText(String(text));
      return true;
    } catch {
      return false;
    }
  }

  // A person who passed Cloudflare Access but has no DeckTerm account: the
  // server says so as auth.notInvited (backend/services/account-notice.ts).
  // The card shows only values of the person's own verified token, their
  // e-mail and their ID, so they can send the ID to the owner.
  function planNotInvited(status) {
    const actor =
      status.auth?.actor && typeof status.auth.actor === "object"
        ? status.auth.actor
        : {};
    const email = typeof actor.email === "string" ? actor.email.trim() : "";
    const id = typeof actor.id === "string" ? actor.id : "";
    const passed = email
      ? `You passed Cloudflare Access as ${email}`
      : "You passed Cloudflare Access";
    return {
      kind: "not-invited",
      title: "You do not have a DeckTerm account yet",
      text: `${passed}, but the DeckTerm owner has not added you yet. Send them your ID; once they add you, reload this page.`,
      accountId: id,
      steps: [],
      action: { id: "reload", label: "Reload page" },
    };
  }

  // A person whose account is turned off (auth.user.disabled, in the Access
  // and tunnel sign-in modes). The words are the page's own
  // (web/access-denied.js); nothing of the server's answer is shown.
  function planAccountOff(status) {
    const access = resolveAccessDenied();
    if (!access?.accountDisabledFromStatus?.(status)) return null;
    const { title, body, actionLabel } = access.accountOffNotice();
    return {
      kind: "account-off",
      title,
      text: body,
      steps: [],
      action: { id: "reload", label: actionLabel },
    };
  }

  // `status`: the GET /api/foundation/status payload, or { httpStatus, reason }
  // when that request failed. Options:
  // - refused: a terminal request was just refused with bootstrap_required;
  // - bootstrapError: the server's error from the last POST /api/bootstrap;
  // - justFinished: that POST succeeded in this page (step 2 becomes live);
  // - now: the current time in milliseconds (tests).
  // Returns null when the normal launcher applies.
  function planLauncherSetup(status, options = {}) {
    if (!status || typeof status !== "object") return null;
    const { refused = false, bootstrapError = null, justFinished = false } =
      options;

    if (Number(status.httpStatus) === 401) {
      const reason =
        typeof status.reason === "string" && status.reason.trim()
          ? status.reason.trim()
          : "HTTP 401";
      return {
        kind: "signed-out",
        title: "This server could not sign you in",
        text:
          `DeckTerm did not receive your identity from the sign-in in front of it (reason: ${reason}), so it cannot open terminals or files for you. ` +
          "Reload the page to sign in again. If that does not help, an administrator can run the doctor on the server (bash scripts/doctor.sh) to check the sign-in settings.",
        steps: [],
        action: { id: "reload", label: "Reload page" },
      };
    }

    const accountOff = planAccountOff(status);
    if (accountOff) return accountOff;

    const bootstrap = status.bootstrap;
    if (!bootstrap || typeof bootstrap !== "object") return null;

    const terminalStep = (enabled) => ({
      id: "terminal",
      title: "Open your first terminal",
      text: enabled
        ? "You own this server now. Open a terminal to start working."
        : "Available once step 1 is done.",
      tokenInput: false,
      action: { id: "open-first-terminal", label: "Open your first terminal" },
      disabled: !enabled,
      done: false,
      error: "",
    });

    if (justFinished) {
      return {
        kind: "setup",
        title: "This server is set up",
        text: "One step left: open your first terminal.",
        steps: [
          {
            id: "owner",
            title: "Become the owner",
            text: "Done. You are the owner of this server.",
            tokenInput: false,
            action: null,
            disabled: false,
            done: true,
            error: "",
          },
          terminalStep(true),
        ],
      };
    }

    if (bootstrap.bootstrapped === true && status.auth?.notInvited === true) {
      return planNotInvited(status);
    }
    if (bootstrap.bootstrapped !== false) return null;
    if (!refused) {
      const source = status.auth?.actor?.source;
      const environment = String(status.runtime?.environment || "");
      if (EDGE_TRUSTED_SOURCES.has(source)) return null;
      if (BYPASS_CAPABLE_ENVIRONMENTS.has(environment)) return null;
    }

    const error = typeof bootstrapError === "string" ? bootstrapError : "";
    let ownerStep;
    if (bootstrap.mode === "env_admin") {
      const expected = bootstrap.expectedEmail || "the configured owner account";
      const actorEmail = status.auth?.actor?.email || "";
      const mismatch =
        /identity mismatch/i.test(error) ||
        Boolean(
          bootstrap.expectedEmail &&
            actorEmail &&
            actorEmail !== bootstrap.expectedEmail,
        );
      ownerStep = {
        id: "owner",
        title: "Become the owner",
        text: `This server is set up to make ${expected} its owner.`,
        tokenInput: false,
        action: { id: "finish-setup", label: `Finish setup as ${expected}` },
        disabled: false,
        done: false,
        error: mismatch
          ? `You are signed in as ${actorEmail || "another account"}. Only ${expected} can finish setup: sign in with that account, then come back.`
          : error,
      };
    } else {
      const path = bootstrap.tokenPath || DEFAULT_TOKEN_PATH;
      const action = { id: "finish-setup", label: "Finish setup" };
      const now = Number.isFinite(options.now) ? options.now : Date.now();
      const expiry = formatTokenExpiry(bootstrap.tokenExpiresAt);
      const expiredByTime =
        Boolean(expiry) && Date.parse(bootstrap.tokenExpiresAt) <= now;
      if (
        expiredByTime ||
        /token expired/i.test(error) ||
        /token not found/i.test(error)
      ) {
        // A missing file while a server runs means someone removed it: only a
        // restart writes a new one then (the command refuses in that case).
        const missing = /token not found/i.test(error) && !expiredByTime;
        ownerStep = {
          id: "owner",
          title: "Get a new one-time token",
          text: missing
            ? `There is no token in ${path} right now. Restart DeckTerm on the server; it writes a new token when it starts. Then paste it here.`
            : `The token in ${path} has expired${expiredByTime ? ` (at ${expiry})` : ""}: it works for one hour after DeckTerm writes it. Write a new one on the server, in DeckTerm's folder, signed in as the account DeckTerm runs under:`,
          ...(missing
            ? {}
            : {
                command: RENEW_TOKEN_COMMAND,
                note: "Restarting DeckTerm also writes a new token. Then paste the new token here.",
              }),
          tokenInput: true,
          action,
          disabled: false,
          done: false,
          error: "",
        };
      } else {
        let stepError = error;
        if (/invalid bootstrap token/i.test(error)) {
          stepError =
            "That token does not match the one in the file. Copy the whole line and try again.";
        } else if (/readable by group or others/i.test(error)) {
          stepError =
            "Other accounts on the server can read the token file, so DeckTerm refuses it. Delete the file and restart DeckTerm to get a new token.";
        }
        // The path appears once, inside the command a person runs. The note
        // gives the expiry the server sent, or the default rule without one.
        ownerStep = {
          id: "owner",
          title: "Paste the one-time token",
          text: "DeckTerm wrote a one-time token to a file on this server. Read it there, signed in as the account DeckTerm runs under:",
          command: `cat ${shellQuote(path)}`,
          note: expiry
            ? `The token is valid until ${expiry}.`
            : "The token works for one hour after DeckTerm writes it.",
          tokenInput: true,
          action,
          disabled: false,
          done: false,
          error: stepError,
        };
      }
    }

    return {
      kind: "setup",
      title: "Finish setting up this server",
      text: "Nobody owns this server yet, so it cannot open terminals. These two steps make you its owner.",
      steps: [ownerStep, terminalStep(false)],
    };
  }

  // ── DOM renderer (browser-only) ──────────────────────────────────────────────

  // The lockup at the top of both cards: the one-colour mark and the word
  // "deckterm", muted so it does not compete with the card's heading.
  function renderLauncherBrand(el) {
    const brand = el("div", "launcher-brand");
    const markSvg = resolveBrandMarkSvg();
    if (markSvg) {
      const mark = el("span", "launcher-brand-mark");
      mark.setAttribute("aria-hidden", "true");
      mark.innerHTML = markSvg({ size: 28 });
      brand.appendChild(mark);
    }
    brand.appendChild(el("span", "launcher-brand-word", "deckterm"));
    return brand;
  }

  // model.setup (from planLauncherSetup) replaces the whole card; its
  // handlers: { onFinishSetup(token), onOpenFirstTerminal(), onReload(),
  // onCopyCommand(text), onCopyText(text) } (no Copy button for the command
  // without onCopyCommand; none for the ID without onCopyText, which resolves
  // true when the copy worked).
  function renderLauncherSetup(root, doc, setup, handlers, el) {
    const card = el("div", "launcher-card launcher-setup");
    card.appendChild(renderLauncherBrand(el));
    const header = el("div", "launcher-header");
    header.appendChild(el("h2", "launcher-title", setup.title));
    if (setup.text) {
      header.appendChild(el("p", "launcher-subtitle", setup.text));
    }
    card.appendChild(header);

    if (setup.accountId) {
      const row = el("div", "launcher-setup-command-row");
      const code = el("code", "launcher-setup-command launcher-account-id", setup.accountId);
      code.id = "launcher-account-id";
      row.appendChild(code);
      // A refused copy speaks here, beside the button, as on the sign-in page.
      const note = el("p", "launcher-setup-note", "");
      note.id = "launcher-copy-id-note";
      note.setAttribute("aria-live", "polite");
      if (handlers.onCopyText) {
        const copy = el("button", "btn btn-secondary", "Copy");
        copy.type = "button";
        copy.id = "launcher-copy-id";
        copy.setAttribute("aria-label", "Copy your ID");
        copy.addEventListener("click", async () => {
          const copied = await handlers.onCopyText(setup.accountId);
          note.textContent = copied ? "" : COPY_FAILED;
          copy.textContent = copied ? "Copied" : "Copy";
        });
        row.appendChild(copy);
      }
      card.append(row, note);
    }

    if (setup.steps?.length) {
      const list = el("ol", "launcher-setup-steps");
      setup.steps.forEach((step, index) => {
        const item = el(
          "li",
          `launcher-setup-step${step.done ? " done" : ""}${step.disabled ? " disabled" : ""}`,
        );
        item.dataset.stepId = step.id;
        const number = el("span", "launcher-setup-number", step.done ? "✓" : String(index + 1));
        number.setAttribute("aria-hidden", "true");
        const body = el("div", "launcher-setup-body");
        body.appendChild(el("h3", "launcher-setup-step-title", step.title));
        if (step.text) body.appendChild(el("p", "launcher-setup-text", step.text));
        if (step.command) {
          const row = el("div", "launcher-setup-command-row");
          row.appendChild(el("code", "launcher-setup-command", step.command));
          if (handlers.onCopyCommand) {
            const copy = el("button", "btn btn-secondary", "Copy");
            copy.type = "button";
            copy.id = "launcher-copy-command";
            copy.setAttribute("aria-label", "Copy the command");
            copy.addEventListener("click", () =>
              handlers.onCopyCommand(step.command),
            );
            row.appendChild(copy);
          }
          body.appendChild(row);
        }
        if (step.note) body.appendChild(el("p", "launcher-setup-note", step.note));
        if (step.error) {
          const error = el("p", "launcher-setup-error", step.error);
          error.setAttribute("role", "alert");
          body.appendChild(error);
        }
        if (step.action) {
          const controls = el("div", "launcher-setup-controls");
          let input = null;
          if (step.tokenInput) {
            input = el("input", "launcher-setup-token");
            input.id = "launcher-setup-token";
            input.type = "password";
            input.autocomplete = "off";
            input.placeholder = "One-time token";
            input.setAttribute("aria-label", "One-time token");
            controls.appendChild(input);
          }
          const isFinish = step.action.id === "finish-setup";
          // A step that waits reads as unavailable: the neutral secondary
          // look (no green), out of the tab order and not clickable.
          const button = el(
            "button",
            `btn ${step.disabled ? "btn-secondary" : "btn-primary"}`,
            step.action.label,
          );
          button.type = "button";
          button.id = isFinish
            ? "launcher-finish-setup"
            : "launcher-open-first-terminal";
          button.disabled = Boolean(step.disabled);
          if (step.disabled) button.tabIndex = -1;
          const run = () => {
            if (button.disabled) return;
            if (isFinish) handlers.onFinishSetup?.(input ? input.value : "");
            else handlers.onOpenFirstTerminal?.();
          };
          button.addEventListener("click", run);
          if (input) {
            input.addEventListener("keydown", (event) => {
              if (event.key === "Enter") {
                event.preventDefault();
                run();
              }
            });
          }
          controls.appendChild(button);
          body.appendChild(controls);
        }
        item.append(number, body);
        list.appendChild(item);
      });
      card.appendChild(list);
    }

    if (setup.action?.id === "reload") {
      const reload = el("button", "btn btn-primary launcher-new", setup.action.label);
      reload.type = "button";
      reload.id = "launcher-reload";
      reload.addEventListener("click", () => handlers.onReload?.());
      card.appendChild(reload);
    }

    root.replaceChildren(card);
  }

  // model: { sessions, directories, shortcuts, tips, newHint, loading, setup }
  // handlers: { onNewTerminal(), onSession(id), onDirectory(path) } plus the
  // setup card's handlers above.
  function renderWorkspaceLauncher(root, doc, model = {}, handlers = {}) {
    if (!root || !doc) return;
    const el = (tag, className, text) => {
      const node = doc.createElement(tag);
      if (className) node.className = className;
      if (text != null) node.textContent = text;
      return node;
    };
    const keys = (combo) => {
      const wrap = el("span", "launcher-keys");
      for (const key of combo || []) wrap.appendChild(el("kbd", "", key));
      return wrap;
    };
    const icon = (name) => {
      const i = doc.createElement("i");
      i.dataset.lucide = name;
      return i;
    };

    if (model.setup) {
      renderLauncherSetup(root, doc, model.setup, handlers, el);
      return;
    }

    const card = el("div", "launcher-card");
    card.appendChild(renderLauncherBrand(el));
    const header = el("div", "launcher-header");
    header.appendChild(el("h2", "launcher-title", "No terminals open"));
    header.appendChild(
      el(
        "p",
        "launcher-subtitle",
        "Start a new terminal, or pick up where you left off.",
      ),
    );
    card.appendChild(header);

    const primary = el("button", "btn btn-primary launcher-new");
    primary.type = "button";
    primary.id = "launcher-new-terminal";
    primary.append(icon("plus"), el("span", "", "New terminal"));
    if (model.newHint?.length) primary.appendChild(keys(model.newHint));
    primary.addEventListener("click", () => handlers.onNewTerminal?.());
    card.appendChild(primary);

    const columns = el("div", "launcher-columns");

    const sessionsCol = el("section", "launcher-section");
    sessionsCol.appendChild(el("h3", "", "Sessions"));
    const sessionList = el("div", "launcher-list");
    if (model.loading) {
      sessionList.appendChild(el("p", "launcher-empty", "Loading sessions…"));
    } else if (!model.sessions?.length) {
      sessionList.appendChild(
        el("p", "launcher-empty", "No other sessions on this server."),
      );
    }
    for (const session of model.sessions || []) {
      const row = el("button", "launcher-row");
      row.type = "button";
      row.dataset.sessionId = session.id;
      row.title = `${session.actionLabel} ${session.cwd || session.title}`;
      row.appendChild(
        icon(
          session.kind === "open-here"
            ? "terminal-square"
            : session.kind === "resume"
              ? "rotate-ccw"
              : "history",
        ),
      );
      const text = el("span", "launcher-row-text");
      text.appendChild(el("span", "launcher-row-title", session.title));
      if (session.cwd) {
        text.appendChild(el("span", "launcher-row-meta", session.cwd));
      }
      row.appendChild(text);
      row.appendChild(
        el(
          "span",
          `launcher-row-action${session.restorable ? " restorable" : ""}`,
          session.actionLabel,
        ),
      );
      row.addEventListener("click", () => handlers.onSession?.(session.id));
      sessionList.appendChild(row);
    }
    sessionsCol.appendChild(sessionList);
    columns.appendChild(sessionsCol);

    const dirsCol = el("section", "launcher-section");
    dirsCol.appendChild(el("h3", "", "Recent directories"));
    const dirList = el("div", "launcher-list");
    if (!model.directories?.length) {
      dirList.appendChild(el("p", "launcher-empty", "No recent directories."));
    }
    for (const dir of model.directories || []) {
      const row = el("button", "launcher-row");
      row.type = "button";
      row.dataset.directory = dir.path;
      row.title = `New terminal in ${dir.path}`;
      row.appendChild(icon("folder"));
      const text = el("span", "launcher-row-text");
      text.appendChild(el("span", "launcher-row-title", dir.name));
      text.appendChild(el("span", "launcher-row-meta", dir.path));
      row.appendChild(text);
      row.addEventListener("click", () => handlers.onDirectory?.(dir.path));
      dirList.appendChild(row);
    }
    dirsCol.appendChild(dirList);
    columns.appendChild(dirsCol);
    card.appendChild(columns);

    if (model.shortcuts?.length) {
      const shortcuts = el("div", "launcher-shortcuts");
      for (const shortcut of model.shortcuts) {
        const item = el("span", "launcher-shortcut");
        item.append(keys(shortcut.keys), el("span", "", shortcut.label));
        shortcuts.appendChild(item);
      }
      card.appendChild(shortcuts);
    }

    // A calm "Good to know" row: three features people tend to miss. No
    // dismiss state and no motion; it only occupies the empty workspace.
    if (model.tips?.length) {
      const tips = el("section", "launcher-tips");
      tips.setAttribute("aria-label", "Good to know");
      tips.appendChild(el("h3", "launcher-tips-title", "Good to know"));
      const list = el("ul", "launcher-tips-list");
      for (const tip of model.tips) {
        const item = el("li", "launcher-tip");
        item.dataset.tipId = tip.id;
        const head = el("span", "launcher-tip-head");
        head.appendChild(el("strong", "launcher-tip-title", tip.title));
        if (tip.keys?.length) head.appendChild(keys(tip.keys));
        item.append(head, el("span", "launcher-tip-text", tip.text));
        list.appendChild(item);
      }
      tips.appendChild(list);
      card.appendChild(tips);
    }

    root.replaceChildren(card);
  }

  const WorkspaceLauncher = {
    LAUNCHER_LIMIT,
    LAUNCHER_SHORTCUT_IDS,
    planLauncherSessions,
    planRecentDirectories,
    planLauncherShortcuts,
    newTerminalHint,
    planLauncherSetup,
    renderWorkspaceLauncher,
    copyText,
    COPY_FAILED,
  };

  if (typeof window !== "undefined") {
    window.WorkspaceLauncher = WorkspaceLauncher;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = WorkspaceLauncher;
  }
})();
