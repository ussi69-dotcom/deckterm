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

const OUTPUT = process.env.DECKTERM_QA_SCREENSHOTS || "";
const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const SLICE = process.env.DECKTERM_QA_LOOK_SLICE || "";
const PHASE = process.env.DECKTERM_QA_LOOK_PHASE || "";
const REPO = process.env.DECKTERM_QA_LOOK_REPO || "";
const TYPE_DUMP = process.env.DECKTERM_QA_LOOK_TYPEDUMP === "1";
const ROW_DUMP = process.env.DECKTERM_QA_LOOK_ROWS === "1";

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

// One settings store per browser context, as in tests/fixtures.ts.
async function keepSettingsInContext(context: BrowserContext) {
  const settings: Record<string, unknown> = {};
  await context.route(
    (url) => url.pathname === "/api/settings",
    async (route) => {
      const method = route.request().method();
      if (method === "GET") {
        await route.fulfill({ json: { settings } });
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
        await route.fulfill({ json: { settings } });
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
async function seedSessions(page: Page, { phone = false } = {}) {
  while ((await terminalIds(page)).length < 5) await newTerminal(page);
  const [idleId, needsYouId, workingId, doneId, errorId] =
    await terminalIds(page);
  await switchTo(page, idleId);
  await sendToTerminal(
    page,
    needsYouId,
    `${phone ? SEEDS.needsYouPhone : SEEDS.needsYou}\r`,
  );
  await sendToTerminal(page, workingId, `${SEEDS.working}\r`);
  await sendToTerminal(page, doneId, `${SEEDS.done}\r`);
  await sendToTerminal(page, errorId, `${SEEDS.error}\r`);
  await sendToTerminal(page, idleId, `${SEEDS.idle}\r`);
  return { idleId, needsYouId, workingId, doneId, errorId };
}

// One needs you, and the done and the error session counted: as two done
// before slice 8, as one done and one error (data-error) from slice 8 on.
async function waitForSummary(page: Page, selector: string) {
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
    .toEqual({ needsYou: "1", doneOrError: 2 });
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
  let previous = await page.screenshot({ animations: "disabled" });
  let stable = false;
  for (let attempt = 0; attempt < 8 && !stable; attempt += 1) {
    await page.waitForTimeout(250);
    const next = await page.screenshot({ animations: "disabled" });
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
        page.locator("#ide-shell").getByText("app.js", { exact: true }),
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
