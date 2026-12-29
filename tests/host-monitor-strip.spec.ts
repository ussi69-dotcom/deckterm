import type { Page } from "@playwright/test";
import { test, expect, resetAppState, resizeWindow, waitForTerminal } from "./fixtures";

// The GPU group beside the CPU / RAM / Disk chips
// (docs/plans/2026-12-22-host-monitor-design.md). The server's answer is given
// here, so no card and no monitor on the instance under test takes part.

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const GIB = 1024 ** 3;

// Four example cards: one busy, the others idle.
const LIVE = {
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null as number | null,
  intervalMs: 5000,
  atMs: 1_000_000,
  stale: false,
  error: null,
  gpus: [100, 0, 0, 0].map((utilPercent, index) => ({
    index,
    name: "Example GPU 48GB",
    utilPercent,
    memoryUsedBytes: (index === 0 ? 40 : 1) * GIB,
    memoryTotalBytes: 48 * GIB,
    powerW: index === 0 ? 450 : 50,
    powerLimitW: 600,
    tempC: index === 0 ? 70 : 35,
    tempLimitC: 90,
  })),
  totals: {
    count: 4,
    utilPercent: 25,
    busyCount: 1,
    memoryUsedBytes: 43 * GIB,
    memoryTotalBytes: 192 * GIB,
    powerW: 600,
    powerLimitW: 2400,
    hottestC: 70,
    hottestIndex: 0,
  },
  host: { cpuPercent: 4, memoryUsedBytes: null, memoryTotalBytes: null, load1: null },
  mayQuiet: false,
};

const group = (page: Page) => page.locator("#host-gpu-stats");
const figures = (page: Page) => group(page).locator('[data-action="monitor"]');

// The tab that the Monitor shows.
const chosenTab = (page: Page) => page.locator("#monitor-panel").getByRole("tab", { selected: true });

const askAgain = (page: Page) =>
  page.evaluate(() => (window as any).hostMonitorStrip.refresh());

// The order in which figures get room; the last one shown is the first to go.
const WITH_GROUP = ["GPU", "CPU", "RAM", "Disk", "VRAM", "TEMP", "PWR"];
const WITHOUT_GROUP = ["CPU", "RAM", "Disk"];

// What the toolbar shows, read in the page: the visible figures in the order
// above, what cannot be read of them, every load chip's number, and everything
// beside the strip.
const readToolbar = (order: string[]) => {
  const parts = [
    ...document.querySelectorAll<HTMLElement>("#server-stats .stat, #server-stats .host-gpu-figure"),
  ];
  const labelOf = (figure: Element) => figure.querySelector<HTMLElement>(".stat-label, .host-gpu-label")!;
  const valueOf = (figure: Element) => figure.querySelector<HTMLElement>(".stat-value, .host-gpu-value")!;
  const nameOf = (figure: Element) => labelOf(figure).textContent!;
  const widthOf = (selector: string) =>
    document.querySelector(selector)!.getBoundingClientRect().width;

  // Drawn at all: has a box of its own and nothing on the way up hides it.
  const drawn = (el: Element) => {
    const box = el.getBoundingClientRect();
    if (box.width <= 0 || box.height <= 0) return false;
    if (getComputedStyle(el).visibility !== "visible") return false;
    for (let up: Element | null = el; up; up = up.parentElement) {
      const style = getComputedStyle(up);
      if (style.display === "none" || Number(style.opacity) === 0) return false;
    }
    return true;
  };
  const inside = (el: Element, outer: { left: number; right: number; top: number; bottom: number }) => {
    const box = el.getBoundingClientRect();
    const slack = 0.5;
    return (
      box.left >= outer.left - slack &&
      box.right <= outer.right + slack &&
      box.top >= outer.top - slack &&
      box.bottom <= outer.bottom + slack
    );
  };
  // In one piece: inside its chip, inside every parent that cuts off what is
  // too wide, inside the window, and not cut off by itself.
  const whole = (el: HTMLElement, figure: Element) => {
    if (!inside(el, figure.getBoundingClientRect())) return false;
    for (let up = el.parentElement; up; up = up.parentElement) {
      const style = getComputedStyle(up);
      const cuts = style.overflowX !== "visible" || style.overflowY !== "visible";
      if (cuts && !inside(el, up.getBoundingClientRect())) return false;
    }
    if (!inside(el, { left: 0, top: 0, right: window.innerWidth, bottom: window.innerHeight })) return false;
    // Neither too wide nor too tall for its own box (a line cut off from below reads as nothing).
    return el.scrollWidth <= el.clientWidth + 1 && el.scrollHeight <= el.clientHeight + 1;
  };

  const shown = parts.filter((figure) => figure.getClientRects().length > 0);
  const unreadable = shown.flatMap((figure) =>
    ([["label", labelOf(figure)], ["value", valueOf(figure)]] as const)
      .filter(([, el]) => !(el.textContent!.trim() && drawn(el) && whole(el, figure)))
      .map(([what]) => nameOf(figure) + " " + what),
  );
  return {
    figures: shown.map(nameOf).sort((a, b) => order.indexOf(a) - order.indexOf(b)),
    unreadable,
    titles: shown.map((figure) => figure.title),
    // The load chips by name, hidden ones too, and what is drawn of them.
    load: Object.fromEntries(
      parts
        .filter((figure) => figure.classList.contains("stat"))
        .map((chip) => [nameOf(chip), valueOf(chip).textContent]),
    ),
    drawnLoad: Object.fromEntries(
      shown
        .filter((figure) => figure.classList.contains("stat"))
        .map((chip) => [nameOf(chip), valueOf(chip).innerText.trim()]),
    ),
    look: document.querySelector<HTMLElement>(".toolbar")!.dataset.chips ?? "boxes",
    beside: {
      tier: document.querySelector<HTMLElement>(".toolbar")!.dataset.tabDensity,
      actions: [...document.querySelectorAll<HTMLElement>("#desktop-primary-actions .toolbar-action-btn")].map(
        (button) => button.innerText.trim(),
      ),
      folder: widthOf(".dir-input"),
      actionBar: widthOf("#desktop-primary-actions"),
      ide: widthOf("#ide-toggle-btn"),
      tab: widthOf("#terminals-tabs .tab"),
    },
    tabStrip: widthOf("#terminals-tabs"),
  };
};
const toolbarNow = (page: Page, order: string[]) => page.evaluate(readToolbar, order);

const chipsWidth = (page: Page) =>
  page.locator("#server-stats").evaluate((el) => el.getBoundingClientRect().width);

test.describe("GPU group in the toolbar", () => {
  let answer: { status?: number; json: unknown };
  let requests = 0;

  test.beforeEach(async ({ page }) => {
    answer = { json: LIVE };
    requests = 0;
    await page.route(
      (url) => url.pathname === "/api/host/summary",
      (route) => {
        requests += 1;
        return route.fulfill(answer);
      },
    );
    // What the Monitor asks for beside the summary, when a press opens it.
    await page.route(
      (url) => /^\/api\/host\/(history|runs|events|energy)$/.test(url.pathname),
      (route) => route.fulfill({ status: 404, json: { error: "Not found" } }),
    );
    await resizeWindow(page, 1920, 900);
  });

  const open = async (page: Page) => {
    await resetAppState(page, BASE_URL);
    await waitForTerminal(page);
    await expect.poll(() => requests).toBeGreaterThan(0);
  };

  test("shows four figures and one bar per card", async ({ page }) => {
    await open(page);
    await expect(group(page)).toBeVisible();
    await expect(group(page)).toHaveAttribute("data-state", "live");
    await expect(figures(page).locator(".host-gpu-value")).toHaveText([
      "25%",
      "43/192G",
      "70°C",
      "600W",
    ]);

    const bars = group(page).locator(".host-gpu-bar");
    await expect(bars).toHaveCount(4);
    const drawn = await bars.evaluateAll((all) =>
      all.map((track) => [
        track.getBoundingClientRect().height,
        (track.firstElementChild as HTMLElement).getBoundingClientRect().height,
      ]),
    );
    // Every card has its track; the busy card's is full, the others are empty.
    expect(drawn).toEqual([
      [14, 14],
      [14, 0],
      [14, 0],
      [14, 0],
    ]);
  });

  test("the group and the tab keep their width while the numbers change", async ({ page }) => {
    await open(page);
    await expect(group(page)).toBeVisible();
    await page.waitForTimeout(300);
    const measure = () =>
      page.evaluate(() =>
        ["#host-gpu-stats", "#terminals-tabs .tab"].map(
          (selector) => document.querySelector(selector)!.getBoundingClientRect().width,
        ),
      );
    const calm = await measure();
    answer = {
      json: {
        ...LIVE,
        totals: {
          ...LIVE.totals,
          utilPercent: 100,
          memoryUsedBytes: 180 * GIB,
          powerW: 2300,
          hottestC: 84,
        },
      },
    };
    await askAgain(page);
    await expect(figures(page).locator(".host-gpu-value")).toHaveText([
      "100%",
      "180/192G",
      "84°C",
      "2.3kW",
    ]);
    await expect(figures(page).nth(2)).toHaveClass(/warning/);
    await page.waitForTimeout(300);
    expect(await measure()).toEqual(calm);
  });

  // What needs a look, as many as asked for.
  const watching = (count: number) => ({
    atMs: Date.now(),
    concerns: Array.from({ length: count }, (_, i) => ({ id: String(i), kind: "card-gone", subject: { card: i } })),
  });
  const sign = (page: Page, place: string) => page.locator(place + " .host-look-sign");

  test("a sign on the group while something needs a look, and no width changes", async ({ page }) => {
    answer = { json: { ...LIVE, watch: watching(0) } };
    await open(page);
    await expect(group(page)).toBeVisible();
    await expect(sign(page, "#server-stats")).toHaveCount(0);
    await page.waitForTimeout(300);
    const measure = () =>
      page.evaluate(() =>
        ["#host-gpu-stats", "#server-stats", "#terminals-tabs .tab"].map(
          (selector) => document.querySelector(selector)!.getBoundingClientRect().width,
        ),
      );
    const calm = await measure();
    answer = { json: { ...LIVE, watch: watching(2) } };
    await askAgain(page);
    await expect(group(page).getByRole("img", { name: "2 things need a look" })).toBeVisible();
    await page.waitForTimeout(300);
    expect(await measure()).toEqual(calm);
    answer = { json: { ...LIVE, watch: watching(0) } };
    await askAgain(page);
    await expect(sign(page, "#host-gpu-stats")).toBeHidden();
  });

  test("a card that reads busy while no process is listed on it is a thing that needs a look like any other", async ({ page }) => {
    const gpus = LIVE.gpus.map((gpu) => (gpu.index === 1 ? { ...gpu, utilPercent: 100, memoryUsedBytes: 0, powerW: 215 } : gpu));
    const concerns = [{ id: "unheld", kind: "card-unheld", subject: { card: 1 }, figure: 231 }];
    answer = { json: { ...LIVE, gpus, watch: { atMs: Date.now(), concerns } } };
    await open(page);
    await expect(group(page).getByRole("img", { name: "1 thing needs a look" })).toBeVisible();
    answer = { json: { ...LIVE, watch: watching(0) } };
    await askAgain(page);
    await expect(sign(page, "#host-gpu-stats")).toBeHidden();
  });

  test("on a server without cards the sign is on the CPU chip, and comes and goes", async ({ page }) => {
    const alone = { ...LIVE, provider: "none", gpus: [] };
    answer = { json: { ...alone, watch: watching(1) } };
    await open(page);
    await expect(group(page)).toBeHidden();
    await expect(sign(page, "#stat-cpu")).toBeVisible();
    await expect(page.locator("#stat-cpu")).toHaveAccessibleDescription("1 thing needs a look");
    const withSign = await chipsWidth(page);
    answer = { json: { ...alone, watch: watching(0) } };
    await askAgain(page);
    await expect(sign(page, "#stat-cpu")).toBeHidden();
    expect(await chipsWidth(page)).toBe(withSign);
  });

  test("figures give way one at a time and keep their labels; the rest of the toolbar never notices the group", async ({ page }) => {
    await open(page);
    await expect(group(page)).toBeVisible();
    await page.waitForTimeout(400);
    expect((await toolbarNow(page, WITH_GROUP)).figures).toEqual(WITH_GROUP);

    const widths = [1240, 1440, 1700];
    const walk = async (order: string[]) => {
      const seen = [];
      // Both walks start from the same width: a tier near its boundary stays.
      await resizeWindow(page, 1920, 900);
      await page.waitForTimeout(400);
      for (const width of widths) {
        await resizeWindow(page, width, 900);
        await page.waitForTimeout(400);
        const now = await toolbarNow(page, order);
        expect(now.unreadable).toEqual([]);
        // The first ones of the order, without a hole.
        expect(now.figures).toEqual(order.slice(0, now.figures.length));
        // Each title names what is not there.
        const missing = order.slice(now.figures.length);
        for (const title of now.titles) {
          const line = title.split("\n")[1] ?? "";
          for (const label of missing) expect(line).toContain(label + " ");
          if (missing.length === 0) expect(line).toBe("");
        }
        seen.push(now);
      }
      return seen;
    };

    const withGroup = await walk(WITH_GROUP);
    expect(withGroup[0].figures).toEqual(["GPU"]);
    // Without their boxes the chips have room for one more.
    expect(withGroup[1].figures).toEqual(["GPU", "CPU", "RAM"]);
    expect(withGroup[2].figures.slice(0, 4)).toEqual(["GPU", "CPU", "RAM", "Disk"]);

    answer = { json: { enabled: false } };
    await askAgain(page);
    await expect(group(page)).toBeHidden();
    const without = await walk(WITHOUT_GROUP);
    expect(without.map((now) => now.figures)).toEqual([
      ["CPU", "RAM"],
      ["CPU", "RAM", "Disk"],
      ["CPU", "RAM", "Disk"],
    ]);
    expect(withGroup.map((now) => now.beside)).toEqual(without.map((now) => now.beside));
  });

  for (const cards of [true, false]) {
    test(`new numbers are drawn and move nothing, ${cards ? "with" : "without"} the GPU group`, async ({ page }) => {
      const LOW = { cpu: { usage: 2 }, memory: { percent: 3 }, disk: { percent: 51 } };
      const FULL = { cpu: { usage: 100 }, memory: { percent: 100 }, disk: { percent: 100 } };
      const order = cards ? WITH_GROUP : WITHOUT_GROUP;
      let load = LOW;
      await page.route(
        (url) => url.pathname === "/api/stats",
        (route) => route.fulfill({ json: load }),
      );
      if (!cards) answer = { json: { enabled: false } };
      await open(page);
      if (cards) await expect(group(page)).toBeVisible();
      else await expect(group(page)).toBeHidden();

      // The page asks for the load and draws it; then the toolbar is laid out.
      const show = async (next: typeof LOW) => {
        load = next;
        await page.evaluate(async () => {
          await (window as any).statsManager.fetchStats();
          (window as any).terminalManager.syncDesktopToolbarDensity();
        });
        const now = await toolbarNow(page, order);
        const all: Record<string, string> = {
          CPU: `${next.cpu.usage}%`,
          RAM: `${next.memory.percent}%`,
          Disk: `${next.disk.percent}%`,
        };
        // The numbers of this answer, in the chips that are hidden too.
        expect(now.load).toEqual(all);
        const chips = now.figures.filter((name) => name in all);
        expect(now.drawnLoad).toEqual(Object.fromEntries(chips.map((name) => [name, all[name]])));
        expect(now.unreadable).toEqual([]);
        return now;
      };

      // From wide to narrow, so that each tier is kept to its last pixel. At
      // 1366 px (with an instance name) and 1300 px (without) the tabs have the
      // least to spare for one more character.
      for (const width of [1700, 1536, 1440, 1366, 1300, 1240]) {
        await resizeWindow(page, width, 900);
        await page.waitForTimeout(400);
        const low = await show(LOW);
        const full = await show(FULL);
        expect(full.figures).toEqual(low.figures);
        expect(full.look).toBe(low.look);
        // "100%" is one character wider than the room kept for a number: 21 px
        // at most for the three chips together (0.1 for the browser's sums). The
        // tab strip gives them, and the action bar only what the strip cannot
        // give at its least width (140 px, one tab); nothing else gives a pixel.
        const { tab: lowTab, actionBar: lowBar, ...lowRest } = low.beside;
        const { tab: fullTab, actionBar: fullBar, ...fullRest } = full.beside;
        expect(fullRest).toEqual(lowRest);
        const fromStrip = low.tabStrip - full.tabStrip;
        const fromBar = lowBar - fullBar;
        for (const taken of [lowTab - fullTab, fromStrip, fromBar]) {
          expect(taken).toBeGreaterThanOrEqual(-0.1);
        }
        expect(lowTab - fullTab).toBeLessThanOrEqual(21.1);
        expect(fromStrip + fromBar).toBeLessThanOrEqual(21.1);
        if (fromBar > 0.1) expect(full.tabStrip).toBeLessThanOrEqual(140.1);
        // And back: the same toolbar as before.
        const again = await show(LOW);
        expect(again.beside).toEqual(low.beside);
        expect(again.tabStrip).toBe(low.tabStrip);
      }
    });
  }

  test("a click names the figure's history", async ({ page }) => {
    await open(page);
    await page.evaluate(() => {
      (window as any).__opened = [];
      document.addEventListener("deckterm:host-monitor-open", (event) =>
        (window as any).__opened.push((event as CustomEvent).detail.series),
      );
    });
    await figures(page).first().click();
    expect(await page.evaluate(() => (window as any).__opened)).toEqual(["gpus.util"]);
    // The Monitor shows the tab that has it, and of the cards' charts this one.
    await expect(chosenTab(page)).toHaveText("Overview");
    await expect(page.locator('#monitor-panel .host-monitor-panel[data-series="gpus.util"]')).toBeVisible();
    await expect(page.locator('#monitor-panel .host-monitor-panel[data-series="gpus.power"]')).toBeHidden();
  });

  test("the Monitor that a figure opened has the keyboard on a stop of the Tab key, never on a tab that is not chosen", async ({ page }) => {
    // Here the tabs are the first controls: no switch, no holders and nothing that needs a look.
    await open(page);
    await figures(page).first().press("Enter");
    await expect(chosenTab(page)).toHaveText("Overview");
    const focus = () =>
      page.locator("#monitor-panel").evaluate((el) => {
        const held = document.activeElement as HTMLElement;
        const otherTab = held.getAttribute("role") === "tab" && held.getAttribute("aria-selected") !== "true";
        return { inside: el.contains(held), stop: held.tabIndex >= 0, otherTab };
      });
    await expect.poll(focus).toEqual({ inside: true, stop: true, otherTab: false });
    await expect(page.locator("#monitor-panel .host-monitor-overview-card")).toHaveCount(4);
    expect(await focus()).toEqual({ inside: true, stop: true, otherTab: false });
    await chosenTab(page).focus();
    await page.keyboard.press("ArrowRight");
    await expect(chosenTab(page)).toHaveText("Server");
    await expect(chosenTab(page)).toBeFocused();
  });

  test("a press on the sign opens the Monitor where what needs a look is told first", async ({ page }) => {
    const beganAtS = Math.floor(Date.now() / 1000) - 240;
    const watch = { atMs: Date.now(), concerns: [{ id: "gone", kind: "card-gone", subject: { card: 1 }, figure: null, beganAtS, endedAtS: null, endedUnseen: false }] };
    answer = { json: { ...LIVE, watch } };
    await open(page);
    await sign(page, "#host-gpu-stats").click();
    await expect(chosenTab(page)).toHaveText("Overview");
    const line = page.locator("#monitor-panel").getByRole("group", { name: "Now", exact: true });
    await expect(line).toContainText("GPU 1 is gone");
  });

  test("the tightest toolbar keeps the busy figure with its label and bars, and nothing hidden takes the focus", async ({ page }) => {
    await open(page);
    await expect(figures(page).first()).toBeVisible();
    await resizeWindow(page, 1000, 900);
    await expect(page.locator(".toolbar")).toHaveAttribute("data-tab-density", "icon-only");
    await expect(page.locator("#stat-cpu")).toBeHidden();
    await expect(group(page).locator(".host-gpu-figure:visible")).toHaveCount(1);
    await expect(group(page).locator(".host-gpu-label:visible")).toHaveText(["GPU"]);
    await expect(group(page).locator(".host-gpu-bar:visible")).toHaveCount(4);
    const focused = await page.evaluate(() => {
      const cpu = document.getElementById("stat-cpu") as HTMLElement;
      cpu.focus();
      return document.activeElement === cpu;
    });
    expect(focused).toBe(false);
  });

  for (const [quietState, state, word, tooltip] of [
    ["on", "paused", "paused", /^Paused: nothing reads the cards\./],
    ["stopping", "pausing", "pausing", /^Pausing: the card reader was told to stop and has not ended yet\./],
    ["failed", "failed", "cannot stop", /^Cannot stop: .* may still be reading the cards\./],
    // No word about the reader: JSON leaves the undefined field out.
    [undefined, "pausing", "pausing", /^Pausing: the server did not confirm that the card reader has stopped\./],
  ] as const) {
    test(`the quiet switch, reader ${quietState ?? "not confirmed"}: the group says "${word}"`, async ({ page }) => {
      answer = { json: { ...LIVE, quiet: true, quietState, quietSinceMs: 1_000_000 } };
      await open(page);
      await expect(group(page)).toHaveAttribute("data-state", state);
      const said = figures(page).first().locator(".host-gpu-word");
      await expect(said).toHaveText(word);
      await expect(group(page).locator(".host-gpu-mark:visible")).toHaveCount(0);
      await expect(figures(page).first()).toHaveAttribute("title", tooltip);
      if (state !== "paused") {
        await expect(figures(page).first()).not.toHaveAttribute("title", /nothing reads/);
      }
      // Only a reader that cannot be stopped changes the outline.
      const [outline, error] = await group(page).evaluate((el) => {
        const probe = document.createElement("i");
        probe.style.color = "var(--error)";
        el.append(probe);
        const colours = [getComputedStyle(el).borderTopColor, getComputedStyle(probe).color];
        probe.remove();
        return colours;
      });
      expect(outline === error).toBe(state === "failed");

      // At every width the word is there in one piece, before any load chip.
      for (const width of [1240, 1000]) {
        await resizeWindow(page, width, 900);
        await page.waitForTimeout(400);
        await expect(said).toBeVisible();
        await expect(said).toHaveText(word);
        await expect(figures(page).first().locator(".host-gpu-label")).toBeVisible();
        await expect(page.locator("#stat-cpu")).toBeHidden();
        const inside = await said.evaluate((el) => {
          const box = el.getBoundingClientRect();
          const outer = el.closest("#host-gpu-stats")!.getBoundingClientRect();
          return (
            el.scrollWidth <= el.clientWidth + 1 &&
            box.left >= outer.left &&
            box.right <= outer.right &&
            outer.right <= window.innerWidth
          );
        });
        expect(inside).toBe(true);
      }
    });
  }

  test("known cards without a reading wait, with empty tracks", async ({ page }) => {
    answer = {
      json: {
        ...LIVE,
        atMs: null,
        gpus: LIVE.gpus.map((gpu) => ({
          ...gpu,
          utilPercent: null,
          memoryUsedBytes: null,
          powerW: null,
          tempC: null,
          tempLimitC: null,
        })),
        totals: {
          count: 4,
          utilPercent: null,
          busyCount: null,
          memoryUsedBytes: null,
          memoryTotalBytes: null,
          powerW: null,
          powerLimitW: null,
          hottestC: null,
          hottestIndex: null,
        },
      },
    };
    await open(page);
    await expect(group(page)).toHaveAttribute("data-state", "waiting");
    await expect(figures(page).locator(".host-gpu-value")).toHaveText(["n/a", "n/a", "n/a", "n/a"]);
    await expect(group(page).locator(".host-gpu-bar")).toHaveCount(4);
    await expect(group(page).locator(".host-gpu-bar.unknown")).toHaveCount(0);
    await expect(figures(page).first()).toHaveAttribute("title", /^Waiting for the first reading\./);
  });

  test("the example mark is the whole word or not there, and the group says it either way", async ({ page }) => {
    answer = { json: { ...LIVE, provider: "synthetic" } };
    await open(page);
    const mark = group(page).locator(".host-gpu-demo");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveText("demo");
    await resizeWindow(page, 1000, 900);
    await expect(mark).toBeHidden();
    await expect(figures(page).first()).toBeVisible();
    await expect(group(page)).toHaveAttribute("aria-label", "GPU cards, example data");
    await expect(group(page)).toHaveAttribute("title", /example data/);
  });

  for (const [name, no] of [
    ["a refusal (HTTP 403)", { status: 403, json: { error: "Forbidden" } }],
    ["an ended sign-in (HTTP 401)", { status: 401, json: { error: "Unauthorized" } }],
    ["a host without a card source", { json: { ...LIVE, provider: "none", gpus: [] } }],
    ["a monitor that is off", { json: { enabled: false } }],
  ] as const) {
    test(name + " hides the group, takes no room and ends the requests", async ({ page }) => {
      await open(page);
      await expect(group(page)).toBeVisible();
      const withGroup = await chipsWidth(page);

      answer = no;
      await askAgain(page);
      await expect(group(page)).toBeHidden();
      expect(await chipsWidth(page)).toBeLessThan(withGroup);

      const asked = requests;
      await askAgain(page);
      await page.waitForTimeout(300);
      expect(requests).toBe(asked);
    });

    test(name + " from the start never shows the group", async ({ page }) => {
      answer = no;
      await open(page);
      await expect(group(page)).toBeHidden();
      await expect(group(page)).toBeEmpty();
      // The strip is exactly as wide as its three chips and their gaps.
      const extra = await page.locator("#server-stats").evaluate((strip) => {
        const last = document.getElementById("stat-disk") as HTMLElement;
        return strip.getBoundingClientRect().right - last.getBoundingClientRect().right;
      });
      expect(Math.abs(extra)).toBeLessThan(1);
    });
  }
});

// What DeckTerm outside the Monitor answers while the host pauses reading
// (docs/plans/2026-12-25-host-monitor-host-pause-design.md), given here too.
test.describe("The rest of the page while the host pauses reading", () => {
  const FRESH = {
    cpu: { usage: 12 },
    memory: { percent: 75, totalBytes: 64 * GIB, availableBytes: 16 * GIB, freeBytes: 8 * GIB },
    disk: { percent: 96 },
  };
  const CHIPS = ["cpu", "ram", "disk"];
  let load: unknown;

  test.beforeEach(async ({ page }) => {
    load = FRESH;
    // Without the GPU group the three chips have the strip to themselves.
    await page.route(
      (url) => url.pathname === "/api/host/summary",
      (route) => route.fulfill({ json: { enabled: false } }),
    );
    await page.route(
      (url) => url.pathname === "/api/stats",
      (route) => route.fulfill({ json: load }),
    );
    await resizeWindow(page, 1920, 900);
  });

  const open = async (page: Page) => {
    await resetAppState(page, BASE_URL);
    await waitForTerminal(page);
  };
  const chip = (page: Page, id: string) => page.locator("#stat-" + id);
  const showLoad = async (page: Page, next: unknown) => {
    load = next;
    await page.evaluate(() => (window as any).statsManager.fetchStats());
  };
  const isMuted = (page: Page, id: string) =>
    chip(page, id).evaluate((el) => {
      const probe = document.createElement("i");
      probe.style.color = "var(--muted)";
      el.append(probe);
      const same = getComputedStyle(el).color === getComputedStyle(probe).color;
      probe.remove();
      return same;
    });
  // One that is on its way already may have an old answer; the second is new.
  const refreshLists = (page: Page) =>
    page.evaluate(async () => {
      await (window as any).terminalManager.refreshTerminalTelemetry();
      await (window as any).terminalManager.refreshTerminalTelemetry();
    });

  const expectFresh = async (page: Page) => {
    await expect(chip(page, "cpu")).toHaveAttribute("aria-label", "CPU: 12% busy");
    await expect(chip(page, "ram")).toHaveClass(/warning/);
    await expect(chip(page, "disk")).toHaveClass(/danger/);
    for (const id of CHIPS) {
      await expect(chip(page, id)).not.toHaveAttribute("data-old", "");
      expect(await isMuted(page, id)).toBe(false);
    }
  };

  test("the load chips keep their last figures, muted and with their age, and are fresh again after it", async ({ page }) => {
    await open(page);
    await expectFresh(page);

    await showLoad(page, { ...FRESH, pausedBy: "host", ageMs: 252_000 });
    await expect(page.locator("#server-stats .stat-value")).toHaveText(["12%", "75%", "96%"]);
    for (const [id, title] of [
      ["cpu", "CPU: 12% busy, read 4 min ago. Paused by the host."],
      ["ram", "Memory: 75% in use (48.0 GB of 64.0 GB; 16.0 GB available), read 4 min ago. Paused by the host."],
      ["disk", "Disk: 96% full, read 4 min ago. Paused by the host."],
    ] as const) {
      await expect(chip(page, id)).toHaveAttribute("aria-label", title);
      await expect(chip(page, id)).toHaveAttribute("data-old", "");
      await expect(chip(page, id)).not.toHaveClass(/warning|danger/);
      expect(await isMuted(page, id)).toBe(true);
    }

    // The toolbar's own line about a chip without room takes nothing of it away.
    await resizeWindow(page, 1240, 900);
    await expect(chip(page, "disk")).toBeHidden();
    await expect(chip(page, "cpu")).toHaveAttribute(
      "title",
      /^CPU: 12% busy, read 4 min ago\. Paused by the host\.\nNot shown here: Disk 96%\.$/,
    );
    await resizeWindow(page, 1920, 900);
    await expect(chip(page, "disk")).toBeVisible();

    await showLoad(page, FRESH);
    await expectFresh(page);
  });

  test("a pause from the start of the service: load chips without figures, and never 0%", async ({ page }) => {
    load = { pausedBy: "host", ageMs: null };
    await open(page);
    for (const [id, name] of [
      ["cpu", "CPU"],
      ["ram", "Memory"],
      ["disk", "Disk"],
    ] as const) {
      await expect(chip(page, id)).toHaveAttribute(
        "aria-label",
        name + ": not known, as none was read before the pause. Paused by the host.",
      );
      await expect(chip(page, id)).toHaveAttribute("data-old", "");
    }
    await expect(page.locator("#server-stats .stat-value")).toHaveText(["--%", "--%", "--%"]);

    await showLoad(page, FRESH);
    await expectFresh(page);
  });

  test("the list of operators stays with a refusal for the pause, and goes with any other", async ({ page }) => {
    const row = {
      name: "e2e-alpha",
      cwd: "/srv/e2e/alpha",
      agentName: "claude",
      agentStatus: "idle",
      agentStatusRule: "live_prompt_box",
      agentRulesVersion: "claude@e2e",
      lastActivityAt: 1_000_000,
      attachedTerminalId: null,
    };
    let operators: { status?: number; json: unknown } = { json: [row] };
    await page.route(
      (url) => url.pathname === "/api/operators",
      (route) => route.fulfill(operators),
    );
    await open(page);
    await refreshLists(page);
    const alpha = page.locator('#agents-panel [data-operator-name="e2e-alpha"]');
    await expect(alpha).toBeVisible();
    await expect(alpha).toHaveAttribute("title", /only detaches\. · Idle · rule live_prompt_box/);

    operators = { json: [{ ...row, heldAgeMs: 252_000 }] };
    await refreshLists(page);
    await expect(alpha).toHaveAttribute(
      "title",
      /only detaches\. · as of 4 min ago, as reading is paused · Idle/,
    );

    // The service was started anew in the pause and knows of none.
    const held = {
      error: "Nobody looks for operator sessions while reading is paused, and no list is known from before the pause.",
      reason: "paused_by_host",
    };
    operators = { status: 503, json: held };
    await refreshLists(page);
    await expect(alpha).toBeVisible();
    await expect(alpha).toHaveAttribute(
      "title",
      /only detaches\. · as of earlier, as reading is paused · Idle/,
    );

    operators = { status: 503, json: { error: "Not available" } };
    await refreshLists(page);
    await expect(alpha).toHaveCount(0);
  });

  test("a tab keeps its worktree mark while nobody may look", async ({ page }) => {
    await open(page);
    const rows = await (await page.request.get(BASE_URL + "/api/terminals")).json();
    let isWorktree: boolean | null | undefined;
    await page.route(
      (url) => url.pathname === "/api/terminals",
      (route) => {
        if (route.request().method() !== "GET") return route.fallback();
        // JSON leaves an undefined field out, as an older server does.
        return route.fulfill({ json: rows.map((row: object) => ({ ...row, isWorktree })) });
      },
    );
    const tab = page.locator("#terminals-tabs .tab").first();
    for (const [answered, mark] of [
      [true, "true"],
      [null, "true"],
      [false, "false"],
      [null, "false"],
      [true, "true"],
      [undefined, "false"],
    ] as const) {
      isWorktree = answered;
      await refreshLists(page);
      await expect(tab).toHaveAttribute("data-is-worktree", mark);
    }
  });
});
