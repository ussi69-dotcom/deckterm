// Review pictures for the session-signals look (plan:
// docs/plans/2026-12-12-session-signals-look.md, "The pictures").
//
// Opt-in: every test is skipped unless DECKTERM_QA_SCREENSHOTS names a folder.
// It then saves eleven scenes there (D7, the tile groups, since slice 7) as
// look-<slice>-<scene>-<viewport>-<phase>.png, with the slice and phase taken
// from DECKTERM_QA_LOOK_SLICE (for example "s01") and DECKTERM_QA_LOOK_PHASE
// ("before" or "after"); either may be left out. DECKTERM_QA_LOOK_REPO may
// name a git repository inside the instance's allowed roots with one modified
// file; the seeded sessions then open there, so Source Control shows it.
//
// Next to each picture a .mask.json file lists the boxes of the terminal
// canvases (xterm draws the shell's own screen there; a stylesheet change
// cannot reach it), so a before/after comparison can leave them out. The
// boxes are whole terminals: where a window or sheet is drawn over a
// terminal, that part of it lies inside a box too.
//
// With DECKTERM_QA_LOOK_TYPEDUMP=1 a .type.json file is written next to each
// picture as well: one row per visible element that has a text node of its
// own or is a control (button, input, select, textarea, [role=tab], kbd),
// with a stable path, the first 30 characters of its text, the first family
// of its computed font-family, its font size, weight, line height and
// font-variant-numeric, its box rounded to 0.5 px, whether its text is cut
// (scrollWidth > clientWidth), and where its font size comes from ("own": a
// rule or inline style sets it on the element, "inherited": from an
// ancestor's, "default": no author rule on the way up). Elements inside the
// terminals (.xterm) are left out. Without the variable nothing changes.
//
// With DECKTERM_QA_LOOK_ROWS=1 a .rows.json file is written next to each
// picture as well: the box of every visible row of the Agents panel, the IDE
// Agents view and the Sessions sheet, in page order, with its tier and the
// width its title gets, so a slice can say by how many pixels a row moved.
//
// With DECKTERM_QA_LOOK_TABS=1 a .tabs.json file is written next to each
// picture as well: the box of the tab strip and of every tab, each tab's
// copy-fit stage and state, whether its label is cut, and the box of its
// state shape (look slice 10), so a slice can say whether the tabs moved.
//
// The "tabs" scenes (look slice 10) take the tab row of D2 at twice the size
// (look-<slice>-tabs-<phase>.png), the same page after its active terminal
// lost its connection (look-<slice>-offline-<phase>.png, and its tab row as
// look-<slice>-offline-tabs-<phase>.png), and ten tabs at 1440 px
// (look-<slice>-tabs10-<phase>.png). Their shells first move into
// plain-word folders next to DECKTERM_QA_LOOK_REPO (notes, api, web, ...),
// which they make themselves, so the tabs carry plain names. Every picture
// shows the working-folder fields empty: they would show the instance's own
// folder path. The connection is lost from the page
// only: Playwright takes over the page's new terminal sockets and never
// answers, and the active terminal's socket is closed, so the page
// reconnects for as long as the scene lasts. Nothing outside the browser is
// stopped.
//
// The "answer places" scenes (look slice 11) take, at twice the size, the
// places where DeckTerm asks for an answer: the Agents panel's summary with
// its Next button (look-<slice>-next-<phase>.png), the same when nothing needs
// you and only done and error sessions are left (look-<slice>-next-done-...),
// the Sessions sheet's agents bar on a phone (look-<slice>-sessions-next-...)
// and the quick-reply row while the agent waits (look-<slice>-replies-...).
// Next to each one a .boxes.json file holds the boxes of the Next buttons, the
// agents bar, the quick-reply row and each of its chips, measured in the page.
// P1 and the quick-reply crop wait until the row shows that the agent waits
// (its data-state "waiting").
//
// The "top bar" scenes (look slice 12) take, at twice the size, the desktop
// toolbar on the launcher (look-<slice>-toolbar-launcher-<phase>.png) and with
// five sessions (look-<slice>-toolbar-<phase>.png), and on a phone the top bar
// (look-<slice>-phone-top-<phase>.png) and the bottom action bar
// (look-<slice>-phone-actions-<phase>.png) while the needs-you session waits.
// Next to each one a .toolbar.json file holds the box and colours of every
// toolbar control and the boxes of the tab strip and its tabs. Two files hold
// the same boxes at several sizes: look-<slice>-toolbar-boxes-<phase>.json
// (1440, 1400 and 1024 px wide, on the launcher and with five tabs) and
// look-<slice>-phone-boxes-<phase>.json (390 px, before and after the agents
// chip appears).
//
// The "overlays" scenes (look slice 13) open every overlay in turn: on a
// desktop the tools sheet, the Help dialog, the compose sheet, the Setup and
// Settings windows and the command palette over the Settings window with one
// toast (look-<slice>-overlays-1440x900-<phase>.png: a toast, the palette and
// a surface window in one picture), and on a phone the tools sheet, the
// Sessions sheet, the compose sheet, the Settings sheet, the Setup and task
// panels, the Help dialog, the command palette and a toast (the Setup panel
// and the Settings sheet as P5-setup and P6-settings). For each one the box of
// the overlay, its header, its title, its close button and its content area
// go into look-<slice>-overlay-boxes-<viewport>-<phase>.json. At twice the
// size it takes a toast (look-<slice>-toast-200-<phase>.png), the Settings
// window (look-<slice>-window-200-...) and the Help dialog
// (look-<slice>-dialog-200-...), each with room around it for its shadow.
//
// One more scene, "shapes-200", draws the six session-state shapes of the
// design (section 3.1) with their labels at twice the size (device scale
// factor 2), from the page's own stylesheet classes (.state-shape). Before
// look slice 9 those classes draw nothing and only the labels show.
//
// Run it only against a private instance (spare port, its own short state
// folder, clean environment) through PW_BASE_URL: it refuses the shared
// development (4174) and production (4173) ports. It does not use the shared
// fixtures, which are pinned to 4174. Settings are kept in the browser
// context (as the shared fixtures do), so the server's settings stay empty.
//
// Agent states are seeded the way tests/agents-panel.spec.ts seeds them: the
// shell-integration start marker, captured Claude screens from
// backend/fixtures/agent-screens/ and OSC 9 notifications, each held open with
// `sleep 300`. No real agent runs. From slice 8 on a fifth session reports an
// error: its notification says "Build failed", which the server classifies as
// an error. Before slice 8 that session is counted and shown as done.
import { test, expect, type Page, type BrowserContext } from "@playwright/test";
import { mkdir, writeFile } from "node:fs/promises";
import path from "node:path";
import { settingsVersions } from "./settings-versions";

const OUTPUT = process.env.DECKTERM_QA_SCREENSHOTS || "";
const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const SLICE = process.env.DECKTERM_QA_LOOK_SLICE || "";
const PHASE = process.env.DECKTERM_QA_LOOK_PHASE || "";
const REPO = process.env.DECKTERM_QA_LOOK_REPO || "";
const TYPE_DUMP = process.env.DECKTERM_QA_LOOK_TYPEDUMP === "1";
const ROW_DUMP = process.env.DECKTERM_QA_LOOK_ROWS === "1";
const TAB_DUMP = process.env.DECKTERM_QA_LOOK_TABS === "1";
// The working-folder fields show the instance's own folder path, and so does
// the folder line of every Sessions row and the detail of a command palette
// row that names a place (a session's folder, a file's folder, a branch; an
// action's description stays); a picture shows them empty (each keeps its
// box).
const HIDE_PATHS =
  "#directory, #tools-sheet-directory, .session-row-cwd, .command-palette-item-detail:not(.command-palette-item-description) { color: transparent !important; caret-color: transparent !important; }";
// Plain-word folders for the tab scenes (see the header), made next to
// DECKTERM_QA_LOOK_REPO by the seeded shells themselves.
const TAB_FOLDERS = ["notes", "api", "web", "docs", "tests", "app", "cli", "data", "site", "tools"];
const tabFolder = (index: number) =>
  REPO ? path.join(path.dirname(REPO), TAB_FOLDERS[index]) : "";
const enterFolder = (folder: string) =>
  folder ? `mkdir -p '${folder}' && cd '${folder}'; ` : "";

test.skip(!OUTPUT, "set DECKTERM_QA_SCREENSHOTS to a folder to take the look pictures");

// Partial raster off: with it on, Chromium re-rasters only the changed part
// of a tile, and the antialiased corners of rounded borders next to that
// part came out a few pixels different from one run to the next.
test.use({
  launchOptions: {
    args: ["--disable-dev-shm-usage", "--disable-partial-raster"],
  },
});

const FIXTURE_DIR = path.resolve(
  __dirname,
  "..",
  "backend",
  "fixtures",
  "agent-screens",
);
const QUESTION_FORM = path.join(
  FIXTURE_DIR,
  "claude-2.1.308-blocked-question-form.txt",
);
// The same question captured at phone width (44 columns).
const QUESTION_FORM_PHONE = path.join(
  FIXTURE_DIR,
  "claude-2.1.308-blocked-question-form-phone.txt",
);
const WORKING_SPINNER = path.join(
  FIXTURE_DIR,
  "claude-2.1.308-working-spinner.txt",
);
const IDLE_PROMPT = path.join(FIXTURE_DIR, "claude-2.1.308-idle-prompt.txt");

// Prints a fixture's capture (everything after the second `---` line), each
// line cut to the terminal's width: a wide screen wrapped onto a phone-width
// terminal no longer matches the screen rules, a cut one still does.
const printFixture = (file: string) =>
  `w=$(tput cols); awk 'c>=2{print} /^---$/{c++}' '${file}' | while IFS= read -r l; do printf '%s\\n' "\${l:0:w}"; done`;
const AGENT_START = "printf '\\033]9;9;deckterm;agent;claude;start\\a'";

const seedNeedsYou = (form: string) =>
  [
    "clear",
    AGENT_START,
    "sleep 1",
    printFixture(form),
    "printf '\\033]9;Claude needs your input\\a'",
    "sleep 300",
  ].join("; ");

const SEEDS = {
  // Needs you: a question form and a "needs your input" notification.
  needsYou: seedNeedsYou(QUESTION_FORM),
  needsYouPhone: seedNeedsYou(QUESTION_FORM_PHONE),
  // Working: the spinner screen stays up.
  working: [
    "clear",
    AGENT_START,
    "sleep 1",
    printFixture(WORKING_SPINNER),
    "sleep 300",
  ].join("; "),
  // Done: working for longer than the 3 s start grace, then the prompt box
  // and a "Task completed" notification.
  done: [
    "clear",
    AGENT_START,
    printFixture(WORKING_SPINNER),
    "sleep 6",
    "clear",
    printFixture(IDLE_PROMPT),
    "printf '\\033]9;Task completed\\a'",
    "sleep 300",
  ].join("; "),
  // Error: like done, but the notification reports a failure.
  error: [
    "clear",
    AGENT_START,
    printFixture(WORKING_SPINNER),
    "sleep 6",
    "clear",
    printFixture(IDLE_PROMPT),
    "printf '\\033]9;Build failed\\a'",
    "sleep 300",
  ].join("; "),
  // Idle: an agent at its prompt with nothing to report.
  idle: [
    "clear",
    AGENT_START,
    "sleep 1",
    printFixture(IDLE_PROMPT),
    "sleep 300",
  ].join("; "),
};

function assertPrivateInstance() {
  const url = new URL(BASE_URL);
  if (["4173", "4174"].includes(url.port)) {
    throw new Error(
      `look pictures run against a private instance, not ${url.origin}`,
    );
  }
}

// Fixed server load figures, so the toolbar's CPU, RAM and Disk chips read
// the same in every picture.
async function fixServerStats(context: BrowserContext) {
  await context.route(
    (url) => url.pathname === "/api/stats",
    (route) =>
      route.fulfill({
        json: {
          cpu: { usage: 12 },
          memory: {
            percent: 34,
            availableBytes: 8 * 2 ** 30,
            freeBytes: 4 * 2 ** 30,
            totalBytes: 16 * 2 ** 30,
          },
          disk: { percent: 56 },
        },
      }),
  );
}

// One settings store per browser context, as in tests/fixtures.ts; every
// answer names the owner, as the server's does.
async function keepSettingsInContext(context: BrowserContext) {
  const settings: Record<string, unknown> = {};
  const answer = () => ({ settings, owner: "e2e-context", versions: settingsVersions(settings) });
  await context.route(
    (url) => url.pathname === "/api/settings",
    async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({ json: answer() });
        return;
      }
      if (method === "PUT") {
        const body = (route.request().postDataJSON() ?? {}) as {
          settings?: Record<string, unknown>;
        };
        for (const [key, value] of Object.entries(body.settings ?? {})) {
          if (value === null) delete settings[key];
          else settings[key] = value;
        }
        await route.fulfill({ json: answer() });
        return;
      }
      await route.fallback();
    },
  );
}

async function closeAllTerminals(page: Page) {
  const response = await page.request.get(`${BASE_URL}/api/terminals`);
  const rows = response.ok()
    ? ((await response.json()) as Array<{ id: string }>)
    : [];
  for (const row of rows) {
    await page.request.delete(
      `${BASE_URL}/api/terminals/${encodeURIComponent(row.id)}`,
    );
  }
}

async function terminalIds(page: Page): Promise<string[]> {
  return page.evaluate(() =>
    // @ts-ignore
    Array.from(window.terminalManager?.terminals?.keys?.() || []),
  );
}

async function waitForApp(page: Page) {
  await page.waitForFunction(() => Boolean((window as any).terminalManager), {
    timeout: 20_000,
  });
  await page.waitForFunction(
    () => document.body.dataset.bootstrapState === "ready",
    { timeout: 30_000 },
  );
}

async function newTerminal(page: Page) {
  const before = (await terminalIds(page)).length;
  await page.evaluate(
    (cwd) =>
      // @ts-ignore
      window.terminalManager.createTerminal(false, cwd ? { cwd } : {}),
    REPO,
  );
  await expect
    .poll(async () => (await terminalIds(page)).length, { timeout: 15_000 })
    .toBe(before + 1);
}

async function sendToTerminal(page: Page, id: string, data: string) {
  await page.evaluate(
    ({ id, data }) => {
      // @ts-ignore
      const tm = window.terminalManager;
      tm?.terminals?.get(id)?.ws?.send(JSON.stringify({ type: "input", data }));
    },
    { id, data },
  );
}

// The quick-reply row takes its "agent waits" look once the agent has been
// quiet for a few seconds: every redraw of its screen (switching to it, a
// resize) counts as output for a moment ("busy").
async function waitForWaitingReplies(page: Page) {
  await expect(page.locator("#quick-replies")).toHaveAttribute(
    "data-state",
    "waiting",
    { timeout: 20_000 },
  );
}

async function switchTo(page: Page, id: string) {
  await page.evaluate((id) => {
    // @ts-ignore
    window.terminalManager.switchTo(id);
  }, id);
  await expect
    .poll(() =>
      // @ts-ignore
      page.evaluate(() => window.terminalManager?.activeId),
    )
    .toBe(id);
}

// Five sessions: needs you, working, done, error and idle. The idle one is
// created first and ends up active, so the others are never the visible
// session while their state arrives (looking at a done session marks it seen).
// With folders (the tab scenes), each shell first moves into its own
// plain-word folder, so the tabs carry plain names.
// Without needsYou, the second session is a second idle agent (the "answer
// places" scene where nothing needs you).
async function seedSessions(
  page: Page,
  { phone = false, folders = false, needsYou = true } = {},
) {
  while ((await terminalIds(page)).length < 5) await newTerminal(page);
  const [idleId, needsYouId, workingId, doneId, errorId] =
    await terminalIds(page);
  const go = (index: number) => enterFolder(folders ? tabFolder(index) : "");
  await switchTo(page, idleId);
  await sendToTerminal(
    page,
    needsYouId,
    `${go(1)}${needsYou ? (phone ? SEEDS.needsYouPhone : SEEDS.needsYou) : SEEDS.idle}\r`,
  );
  await sendToTerminal(page, workingId, `${go(2)}${SEEDS.working}\r`);
  await sendToTerminal(page, doneId, `${go(3)}${SEEDS.done}\r`);
  await sendToTerminal(page, errorId, `${go(4)}${SEEDS.error}\r`);
  await sendToTerminal(page, idleId, `${go(0)}${SEEDS.idle}\r`);
  return { idleId, needsYouId, workingId, doneId, errorId };
}

// Waits until the first count tabs carry the plain folder names.
async function waitForFolderLabels(page: Page, count: number) {
  if (!REPO) return;
  await expect
    .poll(
      () =>
        page.evaluate(() =>
          Array.from(document.querySelectorAll("#terminals-tabs .tab-label"))
            .map((label) => label.textContent?.trim() || "")
            .sort(),
        ),
      { timeout: 30_000 },
    )
    .toEqual(TAB_FOLDERS.slice(0, count).sort());
}

// One needs you, and the done and the error session counted: as two done
// before slice 8, as one done and one error (data-error) from slice 8 on.
// With needsYou "0" (seedSessions without needsYou) only the done and the
// error session are counted.
async function waitForSummary(page: Page, selector: string, needsYou = "1") {
  const summary = page.locator(selector);
  await expect
    .poll(
      async () => ({
        needsYou: await summary.getAttribute("data-needs-you"),
        doneOrError:
          Number(await summary.getAttribute("data-done")) +
          Number((await summary.getAttribute("data-error")) || 0),
      }),
      { timeout: 40_000, intervals: [500] },
    )
    .toEqual({ needsYou, doneOrError: 2 });
}

// Waits until the page is still: fonts loaded, no pending frame, and a short
// pause for transitions (the screenshot also stops CSS animations).
async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    await new Promise((resolve) =>
      requestAnimationFrame(() => requestAnimationFrame(resolve)),
    );
  });
  await page.waitForTimeout(600);
  // The terminal size badge shows for a moment after a resize.
  await page.waitForFunction(
    () =>
      Array.from(document.querySelectorAll(".dimension-overlay")).every(
        (element) => {
          const style = getComputedStyle(element);
          return style.display === "none" || style.opacity === "0";
        },
      ),
    undefined,
    { timeout: 10_000 },
  );
}

// The type rows of the page (see the header). It only reads the page.
async function typeRows(page: Page) {
  return page.evaluate(() => {
    const CONTROL = "button, input, select, textarea, [role=tab], kbd";
    // Selectors of the rules that set a font size (font-size or the font
    // shorthand), in media queries that match now.
    const sizeSelectors: string[] = [];
    const walk = (rules: CSSRuleList) => {
      for (const rule of Array.from(rules)) {
        if (rule instanceof CSSMediaRule) {
          if (window.matchMedia(rule.conditionText).matches)
            walk(rule.cssRules);
        } else if (rule instanceof CSSStyleRule) {
          const style = rule.style;
          if (
            style.getPropertyValue("font-size") ||
            style.getPropertyValue("font")
          )
            sizeSelectors.push(rule.selectorText);
        } else if ("cssRules" in rule) {
          walk((rule as CSSGroupingRule).cssRules);
        }
      }
    };
    for (const sheet of Array.from(document.styleSheets)) {
      try {
        walk(sheet.cssRules);
      } catch {
        // A sheet from another origin cannot be read.
      }
    }
    const ownSize = new Map<Element, boolean>();
    const setsSize = (element: Element) => {
      if (!ownSize.has(element)) {
        const inline = (element as HTMLElement).style;
        ownSize.set(
          element,
          Boolean(inline?.fontSize || inline?.font) ||
            sizeSelectors.some((selector) => {
              try {
                return element.matches(selector);
              } catch {
                return false;
              }
            }),
        );
      }
      return ownSize.get(element);
    };
    const sizeFrom = (element: Element) => {
      if (setsSize(element)) return "own";
      for (let up = element.parentElement; up; up = up.parentElement)
        if (setsSize(up)) return "inherited";
      return "default";
    };
    // Ids and classes with a generated part (terminal ids, counters) would
    // differ from run to run; that part is replaced by "*".
    const stable = (name: string) =>
      name.replace(/[0-9a-f]{8,}(-[0-9a-f]{4,})*|\d{3,}/gi, "*");
    const step = (element: Element) => {
      let part = element.tagName.toLowerCase();
      if (element.id) part += `#${stable(element.id)}`;
      for (const name of Array.from(element.classList))
        part += `.${stable(name)}`;
      const parent = element.parentElement;
      if (parent)
        part += `:${Array.from(parent.children).indexOf(element) + 1}`;
      return part;
    };
    const pathOf = (element: Element) => {
      const parts = [step(element)];
      let up = element.parentElement;
      for (let n = 0; n < 4 && up && up !== document.body; n += 1) {
        parts.unshift(step(up));
        up = up.parentElement;
      }
      return parts.join(" > ");
    };
    const half = (value: number) => Math.round(value * 2) / 2;
    const seen = new Map<string, number>();
    const rows: Array<Record<string, unknown>> = [];
    for (const element of Array.from(document.body.querySelectorAll("*"))) {
      if (element.closest(".xterm")) continue;
      const control = element.matches(CONTROL);
      const own = Array.from(element.childNodes)
        .filter((node) => node.nodeType === Node.TEXT_NODE)
        .map((node) => node.textContent || "")
        .join("")
        .replace(/\s+/g, " ")
        .trim();
      if (!control && !own) continue;
      const box = element.getBoundingClientRect();
      if (box.width <= 0 || box.height <= 0) continue;
      if (
        box.right <= 0 ||
        box.bottom <= 0 ||
        box.left >= window.innerWidth ||
        box.top >= window.innerHeight
      )
        continue;
      if (
        !element.checkVisibility({
          checkOpacity: true,
          checkVisibilityCSS: true,
          opacityProperty: true,
          visibilityProperty: true,
        } as CheckVisibilityOptions)
      )
        continue;
      const style = getComputedStyle(element);
      const field = element as HTMLInputElement;
      const text = (
        own ||
        element.textContent ||
        field.value ||
        field.placeholder ||
        element.getAttribute("aria-label") ||
        ""
      )
        .replace(/\s+/g, " ")
        .trim()
        .slice(0, 30);
      let path = pathOf(element);
      const count = (seen.get(path) || 0) + 1;
      seen.set(path, count);
      if (count > 1) path += ` #${count}`;
      rows.push({
        path,
        text,
        control,
        family: style.fontFamily.split(",")[0].trim().replace(/^["']|["']$/g, ""),
        size: style.fontSize,
        weight: style.fontWeight,
        lineHeight: style.lineHeight,
        numeric: style.fontVariantNumeric,
        width: half(box.width),
        height: half(box.height),
        truncated: element.scrollWidth > element.clientWidth,
        sizeFrom: sizeFrom(element),
      });
    }
    return rows;
  });
}

async function shoot(page: Page, scene: string) {
  if (!OUTPUT) return;
  const size = page.viewportSize();
  const viewport = `${size?.width}x${size?.height}`;
  const name = ["look", SLICE, scene, viewport, PHASE]
    .filter(Boolean)
    .join("-");
  await mkdir(OUTPUT, { recursive: true });
  await settle(page);
  const terminals = await page.locator(".xterm").evaluateAll((elements) =>
    elements
      .map((element) => element.getBoundingClientRect())
      .filter((box) => box.width > 0 && box.height > 0)
      .map((box) => ({
        x: Math.floor(box.left),
        y: Math.floor(box.top),
        width: Math.ceil(box.width) + 1,
        height: Math.ceil(box.height) + 1,
      })),
  );
  await writeFile(
    path.join(OUTPUT, `${name}.mask.json`),
    JSON.stringify({ terminals }, null, 2) + "\n",
  );
  // Like toHaveScreenshot: take pictures until two in a row are identical,
  // so a transition still running is never captured half-way.
  let previous = await page.screenshot({ animations: "disabled", style: HIDE_PATHS });
  let stable = false;
  for (let attempt = 0; attempt < 8 && !stable; attempt += 1) {
    await page.waitForTimeout(250);
    const next = await page.screenshot({ animations: "disabled", style: HIDE_PATHS });
    stable = next.equals(previous);
    previous = next;
  }
  if (!stable) console.warn(`look picture ${name} did not settle`);
  await writeFile(path.join(OUTPUT, `${name}.png`), previous);
  if (TYPE_DUMP)
    await writeFile(
      path.join(OUTPUT, `${name}.type.json`),
      JSON.stringify(await typeRows(page), null, 1) + "\n",
    );
  if (ROW_DUMP)
    await writeFile(
      path.join(OUTPUT, `${name}.rows.json`),
      JSON.stringify(await listRows(page), null, 1) + "\n",
    );
  if (TAB_DUMP)
    await writeFile(
      path.join(OUTPUT, `${name}.tabs.json`),
      JSON.stringify(await tabBoxes(page), null, 1) + "\n",
    );
}

// The tab strip and its tabs (see the header). It only reads the page.
async function tabBoxes(page: Page) {
  return page.evaluate(() => {
    const half = (value: number) => Math.round(value * 2) / 2;
    const strip = document.querySelector("#terminals-tabs") as HTMLElement;
    const stripBox = strip?.getBoundingClientRect();
    const tabs = Array.from(
      document.querySelectorAll("#terminals-tabs .tab"),
    ) as HTMLElement[];
    return {
      layout: strip?.dataset.layout ?? "",
      strip: stripBox
        ? { width: half(stripBox.width), height: half(stripBox.height) }
        : null,
      rows: new Set(tabs.map((tab) => Math.round(tab.offsetTop))).size,
      tabs: tabs.map((tab) => {
        const box = tab.getBoundingClientRect();
        const label = tab.querySelector(".tab-label") as HTMLElement | null;
        const shape = tab.querySelector(".tab-attention") as HTMLElement | null;
        const shapeBox =
          shape && !shape.hidden ? shape.getBoundingClientRect() : null;
        return {
          left: half(box.left),
          top: half(box.top),
          width: half(box.width),
          height: half(box.height),
          copyFit: tab.dataset.copyFit || "",
          state: tab.dataset.state || "",
          attention: tab.dataset.attention || "",
          labelWidth: label ? half(label.getBoundingClientRect().width) : null,
          labelCut: label ? label.scrollWidth > label.clientWidth : null,
          shape: shapeBox
            ? {
                right: half(box.right - shapeBox.right),
                top: half(shapeBox.top - box.top),
                width: half(shapeBox.width),
                height: half(shapeBox.height),
              }
            : null,
        };
      }),
    };
  });
}

// A picture of the full width of the page across the boxes of the given
// elements (6 px above and below), named like the scenes, after the page
// has settled. With no selector it takes the whole page.
async function shootElement(page: Page, selectors: string[], scene: string) {
  if (!OUTPUT) return;
  const name = ["look", SLICE, scene, PHASE].filter(Boolean).join("-");
  await mkdir(OUTPUT, { recursive: true });
  await settle(page);
  const size = page.viewportSize();
  let clip: { x: number; y: number; width: number; height: number } | undefined;
  if (selectors.length > 0 && size) {
    const boxes = await page.evaluate(
      (list) =>
        list
          .map((selector) => document.querySelector(selector)?.getBoundingClientRect())
          .filter((box): box is DOMRect => Boolean(box && box.height > 0))
          .map((box) => ({ top: box.top, bottom: box.bottom, right: box.right })),
      selectors,
    );
    const top = Math.max(0, Math.floor(Math.min(...boxes.map((b) => b.top)) - 6));
    const bottom = Math.ceil(Math.max(...boxes.map((b) => b.bottom)) + 6);
    // Up to just after the right-most element (the connection dot), so the
    // working-folder field next to it is left out.
    const right = Math.min(size.width, Math.ceil(Math.max(...boxes.map((b) => b.right)) + 12));
    clip = { x: 0, y: top, width: right, height: bottom - top };
  }
  await page.screenshot({
    path: path.join(OUTPUT, `${name}.png`),
    animations: "disabled",
    style: HIDE_PATHS,
    ...(clip ? { clip } : {}),
  });
  await writeFile(
    path.join(OUTPUT, `${name}.tabs.json`),
    JSON.stringify(await tabBoxes(page), null, 1) + "\n",
  );
}

// The boxes of the places that ask for an answer (see the header): the
// Agents panel's head and its Next button, the Sessions sheet's agents bar
// and its Next button, the quick-reply row and its chips. It only reads the
// page.
async function answerBoxes(page: Page) {
  return page.evaluate(() => {
    const half = (value: number) => Math.round(value * 2) / 2;
    const boxOf = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return null;
      return {
        left: half(box.left),
        top: half(box.top),
        width: half(box.width),
        height: half(box.height),
      };
    };
    const one = (selector: string) => document.querySelector(selector);
    const next = (selector: string) => {
      const button = one(selector) as HTMLButtonElement | null;
      if (!button) return null;
      return {
        text: (button.textContent || "").replace(/\s+/g, " ").trim(),
        kind: button.dataset.nextKind || "",
        disabled: button.disabled,
        color: getComputedStyle(button).color,
        box: boxOf(button),
      };
    };
    const row = one("#quick-replies") as HTMLElement | null;
    return {
      agentsHead: boxOf(one("#agents-panel .agents-panel-head")),
      agentsSummary: boxOf(one("#agents-panel .agents-summary")),
      agentsNext: next("#agents-panel [data-agents-next]"),
      sessionsBar: boxOf(one("#sessions-agents-bar")),
      sessionsNext: next("#sessions-next-agent"),
      extraKeys: boxOf(one("#extra-keys")),
      quickReplies: row
        ? {
            state: row.dataset.state || "",
            box: boxOf(row),
            chips: Array.from(row.querySelectorAll(".ek-chip")).map((chip) => ({
              id: (chip as HTMLElement).dataset.replyId || "",
              box: boxOf(chip),
            })),
          }
        : null,
    };
  });
}

// A picture of one element with pad px around it, at the context's scale,
// named like the scenes, plus its .boxes.json file (see answerBoxes).
async function shootCrop(page: Page, selector: string, scene: string, pad = 8) {
  if (!OUTPUT) return;
  const name = ["look", SLICE, scene, PHASE].filter(Boolean).join("-");
  await mkdir(OUTPUT, { recursive: true });
  await settle(page);
  const box = await page.locator(selector).first().boundingBox();
  const size = page.viewportSize();
  if (!box || !size) throw new Error(`nothing to take at ${selector}`);
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  const clip = {
    x,
    y,
    width: Math.min(size.width, Math.ceil(box.x + box.width + pad)) - x,
    height: Math.min(size.height, Math.ceil(box.y + box.height + pad)) - y,
  };
  await page.screenshot({
    path: path.join(OUTPUT, `${name}.png`),
    animations: "disabled",
    style: HIDE_PATHS,
    clip,
  });
  await writeFile(
    path.join(OUTPUT, `${name}.boxes.json`),
    JSON.stringify(await answerBoxes(page), null, 1) + "\n",
  );
}

// The rows of the session lists (see the header). It only reads the page.
async function listRows(page: Page) {
  return page.evaluate(() => {
    const lists: Array<[string, string]> = [
      ["agents-panel", "#agents-panel .agents-row"],
      ["agents-ide", ".agents-ide-view .agents-row"],
      ["sessions", "#sessions-list .session-row"],
    ];
    const rows: Array<Record<string, unknown>> = [];
    for (const [list, selector] of lists) {
      let index = 0;
      for (const row of Array.from(document.querySelectorAll(selector))) {
        const box = row.getBoundingClientRect();
        if (box.width === 0 || box.height === 0) continue;
        const title = row.querySelector(
          ".agents-row-title, .session-row-name",
        );
        const word = row.querySelector(".agents-row-word, .agent-tier-icon");
        rows.push({
          list,
          index: index++,
          tier: (row as HTMLElement).dataset.tier ?? "",
          word:
            word?.getAttribute("aria-label") || word?.textContent?.trim() || "",
          top: Math.round(box.top * 2) / 2,
          height: Math.round(box.height * 2) / 2,
          titleWidth: title
            ? Math.round(title.getBoundingClientRect().width * 2) / 2
            : null,
        });
      }
    }
    return rows;
  });
}

// The toolbar, each of its controls and the tab strip (look slice 12), so a
// slice can say whether a control or the tab strip moved. It only reads the
// page.
async function toolbarBoxes(page: Page, label: string) {
  return page.evaluate((label) => {
    const half = (value: number) => Math.round(value * 2) / 2;
    const boxOf = (element: Element | null) => {
      if (!element) return null;
      const box = element.getBoundingClientRect();
      if (box.width === 0 || box.height === 0) return null;
      return {
        left: half(box.left),
        top: half(box.top),
        width: half(box.width),
        height: half(box.height),
      };
    };
    const toolbar = document.querySelector(".toolbar") as HTMLElement | null;
    const strip = document.querySelector("#terminals-tabs") as HTMLElement | null;
    const actions = document.querySelector("#desktop-primary-actions") as HTMLElement | null;
    const controls = Array.from(
      document.querySelectorAll(
        ".toolbar-row-1 > *, .toolbar-row-2 > *, .session-actions > *, .desktop-primary-actions > *, .landscape-primary-actions > *, .dir-input > *",
      ),
    )
      .filter((element) => !element.matches(".session-actions, .desktop-primary-actions, .landscape-primary-actions, .dir-input, #terminals-tabs"))
      .map((element) => {
        const style = getComputedStyle(element);
        return {
          name:
            element.id ||
            (element as HTMLElement).dataset.actionId ||
            element.classList[0] ||
            element.tagName.toLowerCase(),
          box: boxOf(element),
          background: style.backgroundColor,
          edge: style.borderTopColor,
          ink: style.color,
          radius: style.borderTopLeftRadius,
        };
      })
      .filter((control) => control.box);
    const tabs = Array.from(document.querySelectorAll("#terminals-tabs .tab")) as HTMLElement[];
    return {
      label,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      toolbar: boxOf(toolbar),
      density: toolbar?.dataset.tabDensity || "",
      brand: toolbar?.dataset.brand || "",
      actionsDensity: actions?.dataset.density || "",
      controls,
      strip: boxOf(strip),
      layout: strip?.dataset.layout || "",
      rows: new Set(tabs.map((tab) => Math.round(tab.offsetTop))).size,
      tabs: tabs.map((tab) => {
        const box = tab.getBoundingClientRect();
        return { left: half(box.left), width: half(box.width), height: half(box.height), copyFit: tab.dataset.copyFit || "" };
      }),
    };
  }, label);
}

async function writeToolbarBoxes(rows: unknown[], scene: string) {
  if (!OUTPUT) return;
  const name = ["look", SLICE, scene, PHASE].filter(Boolean).join("-");
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(path.join(OUTPUT, `${name}.json`), JSON.stringify(rows, null, 1) + "\n");
}

// A picture of one element's box exactly, at the context's scale, named like
// the scenes, plus a .toolbar.json file of the toolbar's boxes.
async function shootTop(page: Page, selector: string, scene: string) {
  if (!OUTPUT) return;
  const name = ["look", SLICE, scene, PHASE].filter(Boolean).join("-");
  await mkdir(OUTPUT, { recursive: true });
  await settle(page);
  await page.locator(selector).first().screenshot({
    path: path.join(OUTPUT, `${name}.png`),
    animations: "disabled",
    style: HIDE_PATHS,
  });
  await writeFile(
    path.join(OUTPUT, `${name}.toolbar.json`),
    JSON.stringify(await toolbarBoxes(page, scene), null, 1) + "\n",
  );
}


// The parts of each overlay that look slice 13 measures (see the header).
const OVERLAY_PARTS: Record<string, Record<string, string>> = {
  tools: {
    box: ".tools-sheet-panel",
    header: ".tools-sheet-header",
    title: "#tools-sheet-title",
    close: "#tools-sheet-close",
    content: ".tools-sheet-grid",
  },
  palette: {
    box: ".command-palette-panel",
    header: ".command-palette-header",
    close: ".command-palette-cancel",
    content: "#command-palette-results",
  },
  help: {
    box: "#help-modal .modal-content",
    header: "#help-modal .modal-header",
    title: "#help-modal-title",
    close: "#help-close",
    content: "#help-modal .help-content",
  },
  compose: {
    box: ".compose-sheet-panel",
    header: ".compose-sheet-header",
    title: ".compose-sheet-heading h2",
    close: ".compose-sheet-close",
    content: ".compose-sheet-input",
  },
  toast: {
    box: ".toast-region .toast",
    header: ".toast-region .toast .toast-title",
    close: ".toast-region .toast .toast-dismiss",
    content: ".toast-region .toast .toast-content",
  },
  setup: {
    box: "#setup-panel .setup-panel-shell",
    header: "#setup-panel .setup-panel-header",
    title: "#setup-panel-title",
    close: "#setup-panel-close",
    content: "#setup-panel .setup-actions",
  },
  tasks: {
    box: "#task-panel .task-panel-shell",
    header: "#task-panel .task-panel-header",
    title: "#task-panel-title",
    close: "#task-panel-close",
    content: "#task-form",
  },
  sessions: {
    box: "#sessions-panel .task-panel-shell",
    header: "#sessions-panel .sessions-panel-header",
    title: "#sessions-panel-title",
    close: "#sessions-panel-close",
    content: "#sessions-list",
  },
  settings: {
    box: ".settings-sheet-shell",
    header: ".settings-sheet-header",
    title: "#settings-sheet-title",
    close: "#settings-sheet-close",
    content: "#settings-sheet-body",
  },
  window: {
    box: ".surface-window",
    header: ".surface-window-titlebar",
    title: ".surface-window-title",
    close: ".surface-window-close",
    content: ".surface-window-body",
  },
};

// The boxes of one overlay's parts, rounded to 0.5 px (null when a part is
// not shown). A window's parts are read inside the window that is shown and
// on top. It only reads the page.
async function overlayBoxes(page: Page, overlay: string) {
  return page.evaluate(
    ({ overlay, parts }) => {
      const half = (value: number) => Math.round(value * 2) / 2;
      const shown = (element: Element) => {
        const box = element.getBoundingClientRect();
        return box.width > 0 && box.height > 0;
      };
      let scope: ParentNode = document;
      if (overlay === "window") {
        const windows = Array.from(document.querySelectorAll(".surface-window")).filter(shown);
        windows.sort(
          (a, b) =>
            (Number(getComputedStyle(b).zIndex) || 0) - (Number(getComputedStyle(a).zIndex) || 0),
        );
        if (!windows[0]) return null;
        scope = windows[0];
      }
      const out: Record<string, unknown> = {};
      for (const [part, selector] of Object.entries(parts)) {
        const element =
          overlay === "window" && part === "box"
            ? (scope as Element)
            : Array.from(scope.querySelectorAll(selector)).find(shown);
        if (!element) {
          out[part] = null;
          continue;
        }
        const box = element.getBoundingClientRect();
        out[part] = {
          x: half(box.left),
          y: half(box.top),
          width: half(box.width),
          height: half(box.height),
        };
      }
      return out;
    },
    { overlay, parts: OVERLAY_PARTS[overlay] },
  );
}

async function writeOverlayBoxes(page: Page, boxes: Record<string, unknown>) {
  if (!OUTPUT) return;
  const size = page.viewportSize();
  const name = ["look", SLICE, "overlay-boxes", `${size?.width}x${size?.height}`, PHASE]
    .filter(Boolean)
    .join("-");
  await mkdir(OUTPUT, { recursive: true });
  await writeFile(path.join(OUTPUT, `${name}.json`), JSON.stringify(boxes, null, 1) + "\n");
}

// A picture of one overlay with room around it for its shadow.
async function shootOverlay(page: Page, selector: string, scene: string, pad = 32) {
  if (!OUTPUT) return;
  const name = ["look", SLICE, scene, PHASE].filter(Boolean).join("-");
  await mkdir(OUTPUT, { recursive: true });
  await settle(page);
  const box = await page.locator(selector).first().boundingBox();
  const size = page.viewportSize();
  if (!box || !size) throw new Error(`nothing to take at ${selector}`);
  const x = Math.max(0, Math.floor(box.x - pad));
  const y = Math.max(0, Math.floor(box.y - pad));
  await page.screenshot({
    path: path.join(OUTPUT, `${name}.png`),
    animations: "disabled",
    style: HIDE_PATHS,
    clip: {
      x,
      y,
      width: Math.min(size.width, Math.ceil(box.x + box.width + pad)) - x,
      height: Math.min(size.height, Math.ceil(box.y + box.height + pad)) - y,
    },
  });
}

// One toast that stays until it is dismissed, as in D2.
async function showLookToast(page: Page) {
  await page.evaluate(() => {
    // @ts-ignore
    window.ToastService.clear();
    // @ts-ignore
    window.ToastService.show({
      key: "look-toast",
      title: "Session closed",
      body: "It can be restored for the next hour.",
      actions: [{ label: "Undo", run: () => {} }],
      timeoutMs: 0,
    });
  });
  await expect(page.locator(".toast-region .toast")).toHaveCount(1);
}

async function callManager(page: Page, method: string) {
  await page.evaluate(
    (method) =>
      // @ts-ignore
      window.terminalManager[method](),
    method,
  );
}

test.describe("look pictures", () => {
  test.describe.configure({ mode: "serial" });
  test.setTimeout(180_000);

  test.beforeEach(async ({ page, context }) => {
    assertPrivateInstance();
    await keepSettingsInContext(context);
    await fixServerStats(context);
    await page.goto(BASE_URL);
    await waitForApp(page);
    await closeAllTerminals(page);
    await page.reload();
    await waitForApp(page);
  });

  test.afterEach(async ({ page }) => {
    await closeAllTerminals(page);
  });

  test.describe("desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("D1 to D6", async ({ page }) => {
      // D1: the launcher, once the last terminal is closed.
      for (const id of await terminalIds(page)) {
        await page.evaluate(
          (id) =>
            // @ts-ignore
            window.terminalManager.closeTerminal(id),
          id,
        );
      }
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await expect(page.locator("#workspace-launcher")).toBeVisible({
        timeout: 15_000,
      });
      await page.mouse.move(0, 899);
      await shoot(page, "D1-launcher");

      // D2: five seeded sessions, the Agents panel and one toast.
      await seedSessions(page);
      await waitForSummary(page, "#agents-panel .agents-summary");
      // The seeded notifications raise their own timed toasts; one fixed
      // toast that stays until dismissed replaces them.
      await page.evaluate(() => {
        // @ts-ignore
        window.ToastService.clear();
        // @ts-ignore
        window.ToastService.show({
          key: "look-toast",
          title: "Session closed",
          body: "It can be restored for the next hour.",
          actions: [{ label: "Undo", run: () => {} }],
          timeoutMs: 0,
        });
      });
      await expect(page.locator(".toast-region .toast")).toHaveCount(1);
      await page.mouse.move(0, 899);
      await shoot(page, "D2-agents");

      // D5: the command palette over D2.
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openCommandPalette(),
      );
      await expect(page.locator("#command-palette-input")).toBeVisible();
      await shoot(page, "D5-palette");
      await page.keyboard.press("Escape");
      await expect(page.locator("#command-palette-input")).toBeHidden();

      // D6: the Setup panel over D2.
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openSetupPanel(),
      );
      await expect(page.locator("#setup-panel")).toBeVisible();
      await shoot(page, "D6-dialog");
      // On a desktop Setup opens in a movable window; close that window.
      await page
        .locator(".surface-window", { has: page.locator("#setup-panel") })
        .locator(".surface-window-close")
        .click();
      await expect(page.locator("#setup-panel")).toBeHidden();

      // D4: the Settings window.
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openSettings(),
      );
      const settings = page.locator('[data-window-id="settings"]');
      await expect(settings).toBeVisible();
      await page.mouse.move(0, 899);
      await shoot(page, "D4-settings");
      await settings.locator(".surface-window-close").click();
      await expect(settings).toBeHidden();

      // D3: IDE mode, the Agents view and then Source Control.
      await page.locator("#ide-toggle-btn").click();
      await page.waitForFunction(() =>
        document.body.classList.contains("ide-mode"),
      );
      const showView = async (view: string) => {
        const item = page.locator(`.ide-activity-item[data-view="${view}"]`);
        // Clicking the active view's icon collapses the sidebar.
        if ((await item.getAttribute("aria-selected")) !== "true")
          await item.click();
        await expect(item).toHaveAttribute("aria-selected", "true");
      };
      await showView("agents");
      await page.mouse.move(0, 899);
      await shoot(page, "D3-ide-agents");
      await showView("scm");
      await expect(
        page
          .locator("#ide-shell .ide-scm-file-name")
          .filter({ hasText: /^app\.js$/ })
          .first(),
      ).toBeVisible({ timeout: 15_000 });
      await page.mouse.move(0, 899);
      await shoot(page, "D3-ide-scm");
      await page.locator("#ide-toggle-btn").click();
      await page.waitForFunction(
        () => !document.body.classList.contains("ide-mode"),
      );
    });

    // D7: five tile groups side by side in one tab. Tile groups take the
    // colours of GROUP_COLORS (web/app.js) in turn; the groups are made
    // through the page's own TileManager.createGroup, one pane each, in an
    // order that puts the third and fourth colour on two neighbouring panes.
    test("D7 tile groups", async ({ page }) => {
      // The page opens one terminal on load; four splits join its tab.
      if ((await terminalIds(page)).length === 0) await newTerminal(page);
      const panesInTab = () =>
        page.evaluate(() => {
          // @ts-ignore
          const tm = window.terminalManager;
          const workspaceId = tm.terminals.get(tm.activeId)?.workspaceId;
          return tm.getWorkspaceTerminals(workspaceId).length;
        });
      while ((await panesInTab()) < 5) {
        const before = await panesInTab();
        await page.evaluate(
          (cwd) =>
            // @ts-ignore
            window.terminalManager.createTerminal(true, cwd ? { cwd } : {}),
          REPO,
        );
        await expect.poll(panesInTab, { timeout: 15_000 }).toBe(before + 1);
      }
      await page.evaluate(() => {
        // @ts-ignore
        const tm = window.terminalManager;
        const panes = Array.from(tm.tileManager.tiles.entries())
          .map(([id, tile]: [string, any]) => ({
            id,
            box: tile.element.getBoundingClientRect(),
          }))
          .filter((pane) => pane.box.width > 0 && pane.box.height > 0);
        // Reading order, then the first two panes of one row (sharing an
        // edge) take the third and fourth slot.
        panes.sort((a, b) => a.box.top - b.box.top || a.box.left - b.box.left);
        const pairAt = panes.findIndex(
          (pane, index) =>
            index + 1 < panes.length &&
            Math.abs(panes[index + 1].box.top - pane.box.top) < 2 &&
            Math.abs(panes[index + 1].box.left - pane.box.right) < 12,
        );
        const pair = pairAt < 0 ? [] : panes.splice(pairAt, 2);
        panes.splice(2, 0, ...pair);
        for (const pane of panes) tm.tileManager.createGroup([pane.id]);
        tm.updateTabGroups();
      });
      await expect(page.locator(".tile.grouped")).toHaveCount(5);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shoot(page, "D7-groups");
    });
  });

  // Look slice 10: the tab row at 200 percent, then the same page after the
  // active terminal lost its connection (see the header).
  test.describe("tabs at 200 percent", () => {
    test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

    test("tab row and a lost connection", async ({ page }) => {
      if (!OUTPUT) return;
      const { idleId } = await seedSessions(page, { folders: true });
      await waitForSummary(page, "#agents-panel .agents-summary");
      await waitForFolderLabels(page, 5);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shootElement(page, ["#terminals-tabs", "#connection-status"], "tabs");

      // Lose the active terminal's connection from the page: new terminal
      // sockets go to Playwright, which never answers, and the open one is
      // closed.
      await page.routeWebSocket(/\/ws\/terminals\//, () => {});
      await page.evaluate((id) => {
        // @ts-ignore
        window.terminalManager.terminals.get(id)?.ws?.ws?.close();
      }, idleId);
      await expect
        .poll(
          () =>
            page
              .locator(`#terminals-tabs .tab[data-id="${idleId}"]`)
              .evaluate(
                (tab) =>
                  tab.classList.contains("reconnecting") ||
                  tab.classList.contains("disconnected"),
              ),
          { timeout: 15_000 },
        )
        .toBe(true);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shootElement(page, ["#terminals-tabs", "#connection-status"], "offline-tabs");
      await shootElement(page, [], "offline");
    });
  });

  // Look slice 10: ten tabs at 1440 px, five of them seeded with a state.
  test.describe("ten tabs", () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("ten tabs at 1440 px", async ({ page }) => {
      if (!OUTPUT) return;
      const { idleId } = await seedSessions(page, { folders: true });
      await waitForSummary(page, "#agents-panel .agents-summary");
      while ((await terminalIds(page)).length < 10) await newTerminal(page);
      const ids = await terminalIds(page);
      for (let index = 5; index < 10; index += 1)
        await sendToTerminal(page, ids[index], `${enterFolder(tabFolder(index))}clear\r`);
      await switchTo(page, idleId);
      await waitForFolderLabels(page, 10);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shootElement(page, ["#terminals-tabs", "#connection-status"], "tabs10");
    });
  });

  // Look slice 11: the Agents panel's Next at 200 percent, with one session
  // that needs you, then with only done and error sessions left.
  test.describe("answer places at 200 percent on a desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

    test("Next in the Agents panel", async ({ page }) => {
      if (!OUTPUT) return;
      await seedSessions(page);
      await waitForSummary(page, "#agents-panel .agents-summary");
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shootCrop(page, "#agents-panel .agents-panel-head", "next");
    });

    test("Next when only done and error sessions are left", async ({ page }) => {
      if (!OUTPUT) return;
      await seedSessions(page, { needsYou: false });
      await waitForSummary(page, "#agents-panel .agents-summary", "0");
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(0, 899);
      await shootCrop(page, "#agents-panel .agents-panel-head", "next-done");
    });
  });

  // Look slice 11 on a phone at 200 percent: the Sessions sheet's agents bar
  // (the idle session is active, so Next goes to the one that needs you),
  // then the quick-reply row while that session waits. At a device scale
  // above 1 headless Chromium draws the terminal's WebGL canvas at the wrong
  // scale; the crops leave the terminal out, and the page draws with the
  // default renderer.
  test.describe("answer places at 200 percent on a phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });

    test("Sessions agents bar and quick replies", async ({ page }) => {
      if (!OUTPUT) return;
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.settingsStore.set("terminal.renderer", "default"),
      );
      const { needsYouId } = await seedSessions(page, { phone: true });
      await expect
        .poll(() => page.locator("#agents-summary-chip").getAttribute("aria-label"), {
          timeout: 40_000,
        })
        .toMatch(/1 needs you · (2 done|1 error · 1 done)/);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openSessionsPanel(),
      );
      await expect(page.locator("#sessions-panel")).toBeVisible();
      await expect(page.locator("#sessions-next-agent")).toBeEnabled();
      await shootCrop(page, "#sessions-agents-bar", "sessions-next");
      await page.locator("#sessions-panel-close").tap();
      await expect(page.locator("#sessions-panel")).toBeHidden();

      await switchTo(page, needsYouId);
      await expect(page.locator("#quick-replies")).toBeVisible({
        timeout: 15_000,
      });
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await waitForWaitingReplies(page);
      await shootCrop(page, "#quick-replies", "replies", 10);
    });
  });

  // The six state shapes with their labels, at 200 percent.
  test.describe("shapes", () => {
    test.use({ viewport: { width: 480, height: 240 }, deviceScaleFactor: 2 });

    test("shapes at 200 percent", async ({ page }) => {
      if (!OUTPUT) return;
      await page.evaluate(() => {
        // @ts-ignore
        window.ToastService?.clear?.();
        // @ts-ignore
        const labels = window.AgentOverview.STATE_LABELS;
        const tones: Record<string, string> = {
          "needs-you": "var(--needs)",
          working: "var(--working)",
          done: "var(--done)",
          idle: "var(--muted)",
          error: "var(--error)",
          offline: "var(--offline)",
        };
        const strip = document.createElement("div");
        strip.id = "look-shapes-strip";
        strip.style.cssText =
          "position:fixed;left:0;top:0;z-index:100000;display:grid;" +
          "grid-template-columns:repeat(3,auto);gap:14px 28px;padding:16px 20px;" +
          "background:var(--surface-1);font-size:var(--type-micro-size);";
        for (const state of Object.keys(tones)) {
          const item = document.createElement("span");
          item.style.cssText =
            "display:inline-flex;align-items:center;gap:6px;color:" + tones[state];
          const shape = document.createElement("span");
          shape.className = `state-shape state-${state}`;
          shape.setAttribute("aria-hidden", "true");
          item.append(shape, labels[state]);
          strip.append(item);
        }
        document.body.append(strip);
      });
      await settle(page);
      const name = ["look", SLICE, "shapes-200", PHASE].filter(Boolean).join("-");
      await mkdir(OUTPUT, { recursive: true });
      await page
        .locator("#look-shapes-strip")
        .screenshot({ path: path.join(OUTPUT, `${name}.png`), animations: "disabled" });
    });
  });

  // Look slice 12: the desktop toolbar at 200 percent, on the launcher (no
  // terminal, as D1) and with the five seeded sessions in plain-word folders
  // (as D2), each with a .toolbar.json file of the boxes.
  test.describe("top bar at 200 percent on a desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

    test("toolbar on the launcher and with five sessions", async ({ page }) => {
      if (!OUTPUT) return;
      for (const id of await terminalIds(page)) {
        await page.evaluate(
          (id) =>
            // @ts-ignore
            window.terminalManager.closeTerminal(id),
          id,
        );
      }
      await expect(page.locator("#workspace-launcher")).toBeVisible({ timeout: 15_000 });
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(700, 899);
      await shootTop(page, ".toolbar", "toolbar-launcher");

      await seedSessions(page, { folders: true });
      await waitForSummary(page, "#agents-panel .agents-summary");
      await waitForFolderLabels(page, 5);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await page.mouse.move(700, 899);
      await shootTop(page, ".toolbar", "toolbar");
    });
  });

  // Look slice 12: the toolbar's boxes at 1440, 1400 and 1024 px, on the
  // launcher and with five tabs (look-<slice>-toolbar-boxes-<phase>.json).
  test.describe("toolbar boxes on a desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("toolbar boxes at 1440, 1400 and 1024 px", async ({ page }) => {
      if (!OUTPUT) return;
      const rows: unknown[] = [];
      const measure = async (width: number, height: number, label: string) => {
        await page.setViewportSize({ width, height });
        await page.mouse.move(Math.round(width / 2), height - 1);
        await settle(page);
        rows.push(await toolbarBoxes(page, `${label} ${width}x${height}`));
      };
      for (const id of await terminalIds(page)) {
        await page.evaluate(
          (id) =>
            // @ts-ignore
            window.terminalManager.closeTerminal(id),
          id,
        );
      }
      await expect(page.locator("#workspace-launcher")).toBeVisible({ timeout: 15_000 });
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await measure(1440, 900, "launcher");
      await measure(1024, 768, "launcher");
      await page.setViewportSize({ width: 1440, height: 900 });
      await seedSessions(page, { folders: true });
      await waitForSummary(page, "#agents-panel .agents-summary");
      await waitForFolderLabels(page, 5);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await measure(1440, 900, "five tabs");
      await measure(1400, 900, "five tabs");
      await measure(1024, 768, "five tabs");
      await writeToolbarBoxes(rows, "toolbar-boxes");
    });
  });

  // Look slice 12 on a phone at 200 percent: the top bar and the bottom
  // action bar while the needs-you session waits (as P1, with the agents
  // chip), with the boxes before the agents chip appears as well
  // (look-<slice>-phone-boxes-<phase>.json). The page draws with the default
  // renderer (see "answer places at 200 percent on a phone").
  test.describe("top bar at 200 percent on a phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 2,
    });

    test("phone top bar and bottom action bar", async ({ page }) => {
      if (!OUTPUT) return;
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.settingsStore.set("terminal.renderer", "default"),
      );
      if ((await terminalIds(page)).length === 0) await newTerminal(page);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await settle(page);
      const rows: unknown[] = [await toolbarBoxes(page, "one terminal, no chip 390x844")];
      const { needsYouId } = await seedSessions(page, { phone: true, folders: true });
      await expect
        .poll(() => page.locator("#agents-summary-chip").getAttribute("aria-label"), {
          timeout: 40_000,
        })
        .toMatch(/1 needs you · (2 done|1 error · 1 done)/);
      await waitForFolderLabels(page, 5);
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await switchTo(page, needsYouId);
      await expect(page.locator("#quick-replies")).toBeVisible({ timeout: 15_000 });
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await waitForWaitingReplies(page);
      await settle(page);
      rows.push(await toolbarBoxes(page, "five sessions, with the chip 390x844"));
      await writeToolbarBoxes(rows, "phone-boxes");
      await shootTop(page, ".toolbar", "phone-top");
      await shootTop(page, "#mobile-action-bar", "phone-actions");
    });
  });

  test.describe("overlays on a desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 } });

    test("overlay boxes and the overlays picture", async ({ page }) => {
      await seedSessions(page);
      await waitForSummary(page, "#agents-panel .agents-summary");
      const boxes: Record<string, unknown> = {};
      await showLookToast(page);
      await page.mouse.move(0, 899);
      boxes.toast = await overlayBoxes(page, "toast");

      await callManager(page, "openToolsSheet");
      await expect(page.locator("#tools-sheet")).toBeVisible();
      await settle(page);
      boxes.tools = await overlayBoxes(page, "tools");
      await page.keyboard.press("Escape");
      await expect(page.locator("#tools-sheet")).toBeHidden();

      await callManager(page, "openHelp");
      await expect(page.locator("#help-modal")).toBeVisible();
      await settle(page);
      boxes.help = await overlayBoxes(page, "help");
      await shoot(page, "D8-help");
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.closeHelp(),
      );
      await expect(page.locator("#help-modal")).toBeHidden();

      await callManager(page, "openComposeSheet");
      await expect(page.locator(".compose-sheet-input")).toBeVisible();
      await settle(page);
      boxes.compose = await overlayBoxes(page, "compose");
      await page.locator(".compose-sheet-close").click();
      await expect(page.locator(".compose-sheet-input")).toBeHidden();

      // On a desktop Setup and Settings open in movable windows.
      await callManager(page, "openSetupPanel");
      await expect(page.locator("#setup-panel")).toBeVisible();
      await settle(page);
      boxes.setupWindow = await overlayBoxes(page, "window");
      await page
        .locator(".surface-window", { has: page.locator("#setup-panel") })
        .locator(".surface-window-close")
        .click();
      await expect(page.locator("#setup-panel")).toBeHidden();

      await callManager(page, "openSettings");
      const settings = page.locator('[data-window-id="settings"]');
      await expect(settings).toBeVisible();
      await settle(page);
      boxes.settingsWindow = await overlayBoxes(page, "window");

      // The command palette over the Settings window, with the toast.
      await callManager(page, "openCommandPalette");
      await expect(page.locator("#command-palette-input")).toBeVisible();
      await page.mouse.move(0, 899);
      await shoot(page, "overlays");
      boxes.palette = await overlayBoxes(page, "palette");
      await page.keyboard.press("Escape");
      await expect(page.locator("#command-palette-input")).toBeHidden();
      await settings.locator(".surface-window-close").click();
      await expect(settings).toBeHidden();
      await writeOverlayBoxes(page, boxes);
    });
  });

  test.describe("overlays at 200 percent on a desktop", () => {
    test.use({ viewport: { width: 1440, height: 900 }, deviceScaleFactor: 2 });

    test("a toast, a window and a dialog", async ({ page }) => {
      await newTerminal(page);
      await showLookToast(page);
      await page.mouse.move(0, 0);
      await shootOverlay(page, ".toast-region .toast", "toast-200");
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await expect(page.locator(".toast-region .toast")).toHaveCount(0);

      await callManager(page, "openSettings");
      const settings = page.locator('[data-window-id="settings"]');
      await expect(settings).toBeVisible();
      await page.mouse.move(0, 0);
      await shootOverlay(page, '[data-window-id="settings"]', "window-200");
      await settings.locator(".surface-window-close").click();
      await expect(settings).toBeHidden();

      await callManager(page, "openHelp");
      await expect(page.locator("#help-modal")).toBeVisible();
      await shootOverlay(page, "#help-modal .modal-content", "dialog-200");
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.closeHelp(),
      );
    });
  });

  test.describe("overlays on a phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 1,
    });

    test("overlay boxes on a phone", async ({ page }) => {
      await newTerminal(page);
      const boxes: Record<string, unknown> = {};
      await showLookToast(page);
      boxes.toast = await overlayBoxes(page, "toast");
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );

      await page
        .locator("#mobile-action-bar")
        .getByRole("button", { name: "More" })
        .tap();
      await expect(page.locator("#tools-sheet")).toBeVisible();
      await settle(page);
      boxes.tools = await overlayBoxes(page, "tools");
      await page.keyboard.press("Escape");
      await expect(page.locator("#tools-sheet")).toBeHidden();

      await callManager(page, "openSessionsPanel");
      await expect(page.locator("#sessions-panel")).toBeVisible();
      await settle(page);
      boxes.sessions = await overlayBoxes(page, "sessions");
      await page.locator("#sessions-panel-close").tap();
      await expect(page.locator("#sessions-panel")).toBeHidden();

      await callManager(page, "openComposeSheet");
      await expect(page.locator(".compose-sheet-input")).toBeVisible();
      await settle(page);
      boxes.compose = await overlayBoxes(page, "compose");
      await page.locator(".compose-sheet-close").tap();
      await expect(page.locator(".compose-sheet-input")).toBeHidden();

      await callManager(page, "openSettings");
      await expect(page.locator("#settings-sheet")).toBeVisible();
      await shoot(page, "P6-settings");
      boxes.settings = await overlayBoxes(page, "settings");
      await page.locator("#settings-sheet-close").tap();
      await expect(page.locator("#settings-sheet")).toBeHidden();

      await callManager(page, "openSetupPanel");
      await expect(page.locator("#setup-panel")).toBeVisible();
      await shoot(page, "P5-setup");
      boxes.setup = await overlayBoxes(page, "setup");
      await page.locator("#setup-panel-close").tap();
      await expect(page.locator("#setup-panel")).toBeHidden();

      await callManager(page, "openTaskPanel");
      await expect(page.locator("#task-panel")).toBeVisible();
      await settle(page);
      boxes.tasks = await overlayBoxes(page, "tasks");
      await page.locator("#task-panel-close").tap();
      await expect(page.locator("#task-panel")).toBeHidden();

      await callManager(page, "openHelp");
      await expect(page.locator("#help-modal")).toBeVisible();
      await settle(page);
      boxes.help = await overlayBoxes(page, "help");
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.closeHelp(),
      );
      await expect(page.locator("#help-modal")).toBeHidden();

      await callManager(page, "openCommandPalette");
      await expect(page.locator("#command-palette-input")).toBeVisible();
      await settle(page);
      boxes.palette = await overlayBoxes(page, "palette");
      await page.keyboard.press("Escape");
      await expect(page.locator("#command-palette-input")).toBeHidden();
      await writeOverlayBoxes(page, boxes);
    });
  });

  test.describe("phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 1,
    });

    test("P1 to P4", async ({ page }) => {
      const { needsYouId } = await seedSessions(page, { phone: true });
      const chip = page.locator("#agents-summary-chip");
      // Before slice 8 the error session counts as done.
      await expect
        .poll(() => chip.getAttribute("aria-label"), { timeout: 40_000 })
        .toMatch(/1 needs you · (2 done|1 error · 1 done)/);
      // The seeded notifications raise timed toasts over the sheets.
      await page.evaluate(() =>
        // @ts-ignore
        window.ToastService.clear(),
      );
      await expect(page.locator(".toast-region .toast")).toHaveCount(0);

      // P1: the needs-you session with its quick replies and the chip.
      await switchTo(page, needsYouId);
      await expect(page.locator("#quick-replies")).toBeVisible({
        timeout: 15_000,
      });
      await waitForWaitingReplies(page);
      await shoot(page, "P1-request");

      // P2: the Sessions sheet.
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openSessionsPanel(),
      );
      await expect(page.locator("#sessions-panel")).toBeVisible();
      await expect(
        page.locator("#sessions-list .session-row").first(),
      ).toHaveAttribute("data-session-id", needsYouId);
      await shoot(page, "P2-sessions");
      await page.locator("#sessions-panel-close").tap();
      await expect(page.locator("#sessions-panel")).toBeHidden();

      // P3: the tools sheet.
      await page
        .locator("#mobile-action-bar")
        .getByRole("button", { name: "More" })
        .tap();
      await expect(page.locator("#tools-sheet")).toBeVisible();
      await shoot(page, "P3-tools");
      await page.keyboard.press("Escape");
      await expect(page.locator("#tools-sheet")).toBeHidden();

      // P4: the compose sheet.
      await page.evaluate(() =>
        // @ts-ignore
        window.terminalManager.openComposeSheet(),
      );
      await expect(page.locator(".compose-sheet-input")).toBeVisible();
      await shoot(page, "P4-compose");
      await page.locator(".compose-sheet-close").tap();
    });
  });
});
