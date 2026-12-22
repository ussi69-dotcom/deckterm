import type { Page } from "@playwright/test";
import {
  test,
  expect,
  openToolsSheet,
  resetAppState,
  resizeWindow,
  waitForTerminal,
} from "./fixtures";

// The Monitor: its window on desktop, its sheet on phones and the ways in
// (docs/plans/2026-12-22-host-monitor-view-design.md). The server's answers
// are given here, so no card and no monitor on the instance under test takes
// part. The view itself has unit tests (web/host-monitor-view.test.js).

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const GIB = 1024 ** 3;
// Short, so that a request that should not come would come soon.
const INTERVAL_MS = 500;

const summary = () => ({
  enabled: true,
  provider: "nvidia-smi",
  quiet: false,
  quietState: "off",
  quietSinceMs: null as number | null,
  intervalMs: INTERVAL_MS,
  atMs: Date.now(),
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
  host: {
    cpuPercent: 4,
    memoryUsedBytes: 20 * GIB,
    memoryTotalBytes: 128 * GIB,
    load1: 1.5,
  },
  mayQuiet: true,
});

const history = (keys: string[], rangeS: number) => {
  const stepS = rangeS <= 3600 ? 5 : rangeS <= 48 * 3600 ? 60 : 900;
  const end = Math.floor(Date.now() / 1000 / stepS) * stepS;
  const t = Array.from({ length: 60 }, (_, i) => end - (59 - i) * stepS);
  return {
    t,
    stepS,
    series: keys.map((key) => ({
      key,
      kind: "percent",
      top: 100,
      limit: null,
      avg: t.map((_, i) => 20 + (i % 10)),
    })),
  };
};

const surface = (page: Page) => page.locator("#monitor-panel");
const surfaceWindow = (page: Page) =>
  page.locator('.surface-window[data-window-id="monitor"]');
const figure = (page: Page, series: string) =>
  page.locator(`#host-gpu-stats .host-gpu-figure[data-series="${series}"]`);
const panel = (page: Page, series: string) =>
  surface(page).locator(`.host-monitor-panel[data-series="${series}"]`);

test.describe("the Monitor", () => {
  let offered = true;
  let summaries = 0;
  let asked: { keys: string[]; rangeS: number }[] = [];
  let quiet: { body: unknown; header: string | undefined }[] = [];

  test.beforeEach(async ({ page }) => {
    offered = true;
    summaries = 0;
    asked = [];
    quiet = [];
    await page.route(
      (url) => url.pathname === "/api/host/summary",
      (route) => {
        summaries += 1;
        return route.fulfill({ json: offered ? summary() : { enabled: false } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/history",
      (route) => {
        const query = new URL(route.request().url()).searchParams;
        const keys = (query.get("keys") || "").split(",");
        const rangeS = Number(query.get("rangeS"));
        asked.push({ keys, rangeS });
        return route.fulfill({ json: history(keys, rangeS) });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/quiet",
      (route) => {
        const request = route.request();
        quiet.push({
          body: request.postDataJSON(),
          header: request.headers()["x-deckterm-request"],
        });
        return route.fulfill({
          json: { quiet: true, quietState: "on", quietSinceMs: Date.now() },
        });
      },
    );
  });

  const open = async (page: Page) => {
    await resetAppState(page, BASE_URL);
    await waitForTerminal(page);
    await expect.poll(() => summaries).toBeGreaterThan(0);
  };

  // Nothing is asked for behind a closed surface. The toolbar's strip keeps
  // its own rhythm of one summary every ten seconds.
  const expectNoMoreRequests = async (page: Page) => {
    await page.waitForTimeout(200);
    const before = { asked: asked.length, summaries };
    await page.waitForTimeout(INTERVAL_MS * 4);
    expect(asked.length).toBe(before.asked);
    expect(summaries - before.summaries).toBeLessThanOrEqual(1);
  };

  test.describe("on a desktop", () => {
    test.beforeEach(async ({ page }) => {
      await resizeWindow(page, 1920, 900);
    });

    test("a figure of the GPU group opens the window at its panel", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.power").click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(surfaceWindow(page).locator(".surface-window-title")).toHaveText("Monitor");
      // The page's own header and backdrop are the sheet's.
      await expect(surface(page).locator(".setup-panel-header")).toBeHidden();
      await expect(surface(page).locator(".setup-panel-backdrop")).toBeHidden();
      await expect(panel(page, "gpus.power")).toHaveClass(/is-called/);

      await expect(surface(page).locator(".host-monitor-tile")).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(7);
      await expect(surface(page).locator(".host-monitor-panel canvas")).toHaveCount(7);

      const box = (await surfaceWindow(page).boundingBox())!;
      expect(Math.abs(box.width - 960)).toBeLessThan(4);
      expect(Math.abs(box.height - 680)).toBeLessThan(4);
      // The view fills the window and scrolls by itself.
      const fits = await surface(page).evaluate((el) => {
        const body = el.closest(".surface-window-body") as HTMLElement;
        const view = el.querySelector(".host-monitor-view") as HTMLElement;
        return {
          outerScrolls: body.scrollHeight > body.clientHeight + 1,
          gap: Math.abs(body.clientHeight - view.getBoundingClientRect().height),
        };
      });
      expect(fits.outerScrolls).toBe(false);
      expect(fits.gap).toBeLessThan(2);
    });

    test("the action in More opens it once, and a second way in keeps the one window", async ({ page }) => {
      await open(page);
      await openToolsSheet(page);
      const action = page.locator("#tools-sheet-monitor");
      await expect(action).toBeVisible();
      await action.click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(page.locator("#tools-sheet")).toBeHidden();
      await figure(page, "gpus.temp").click();
      await expect(panel(page, "gpus.temp")).toHaveClass(/is-called/);
      await expect(surfaceWindow(page)).toHaveCount(1);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(7);
    });

    test("another range asks the history for that range", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await expect.poll(() => asked.length).toBeGreaterThan(0);
      expect(new Set(asked.map(({ rangeS }) => rangeS))).toEqual(new Set([900]));
      expect(asked[0].keys).toContain("gpu.0.util");
      expect(asked.every(({ keys }) => keys.length <= 16)).toBe(true);

      await surface(page).getByRole("radio", { name: "24 h" }).click();
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(86400);
      await expect(surface(page).getByRole("radio", { name: "24 h" })).toHaveAttribute("aria-checked", "true");
    });

    test("the quiet switch asks first and posts through the page's API client", async ({ page }) => {
      await open(page);
      await figure(page, "gpus.util").click();
      await surface(page).getByRole("button", { name: "Pause GPU sampling" }).click();
      expect(quiet).toEqual([]);
      await surface(page).getByRole("button", { name: "Pause sampling" }).click();
      await expect.poll(() => quiet.length).toBe(1);
      expect(quiet[0].body).toEqual({ quiet: true });
      expect(quiet[0].header).toBeTruthy();
    });

    for (const [name, close] of [
      ["the title bar's button", (page: Page) => surfaceWindow(page).locator(".surface-window-close").click()],
      ["Escape", (page: Page) => page.keyboard.press("Escape")],
    ] as const) {
      test(`closing the window with ${name} ends the requests`, async ({ page }) => {
        await open(page);
        await figure(page, "gpus.util").click();
        await expect.poll(() => asked.length).toBeGreaterThan(2);
        await close(page);
        await expect(surfaceWindow(page)).toBeHidden();
        await expect(page.locator("#monitor-panel-body")).toBeEmpty();
        await expectNoMoreRequests(page);
      });
    }

    test("the CPU and RAM chips are ways in with the same look, Disk is not", async ({ page }) => {
      await open(page);
      const cpu = page.locator("#stat-cpu");
      const ram = page.locator("#stat-ram");
      await expect(cpu).toHaveAttribute("role", "button");
      await expect(ram).toHaveAttribute("tabindex", "0");
      await expect(page.locator("#stat-disk")).not.toHaveAttribute("role", /./);
      await cpu.click();
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(panel(page, "host.cpu")).toHaveClass(/is-called/);
      await surfaceWindow(page).locator(".surface-window-close").click();
      await expect(surfaceWindow(page)).toBeHidden();
      await ram.focus();
      await page.keyboard.press("Enter");
      await expect(surfaceWindow(page)).toBeVisible();
      await expect(panel(page, "host.mem")).toHaveClass(/is-called/);
    });

    test("a server without the monitor offers no action, and the chips are plain", async ({ page }) => {
      offered = false;
      await open(page);
      await openToolsSheet(page);
      await expect(page.locator("#tools-sheet-settings")).toBeVisible();
      await expect(page.locator("#tools-sheet-monitor")).toHaveCount(0);
      for (const id of ["stat-cpu", "stat-ram", "stat-disk"]) {
        await expect(page.locator(`#${id}`)).not.toHaveAttribute("role", /./);
        await expect(page.locator(`#${id}`)).not.toHaveAttribute("tabindex", /./);
      }
      await expect(surface(page)).toBeHidden();
      expect(asked).toEqual([]);
    });
  });

  test.describe("on a phone", () => {
    test.use({
      viewport: { width: 390, height: 844 },
      hasTouch: true,
      isMobile: true,
      deviceScaleFactor: 1,
    });

    test("the action opens a full-height sheet, and closing it ends the requests", async ({ page }) => {
      await open(page);
      await openToolsSheet(page);
      await page.locator("#tools-sheet-monitor").tap();
      await expect(surface(page)).toBeVisible();
      await expect(surfaceWindow(page)).toHaveCount(0);
      await expect(surface(page).locator(".host-monitor-tile")).toHaveCount(4);
      await expect(surface(page).locator(".host-monitor-panel")).toHaveCount(7);

      const places = await surface(page).evaluate((el) => {
        const box = (selector: string) => {
          const { left, top, width, bottom } = el.querySelector(selector)!.getBoundingClientRect();
          return { left, top, width, bottom };
        };
        const style = getComputedStyle(document.documentElement);
        return {
          shell: box(".setup-panel-shell"),
          view: box(".host-monitor-view"),
          bar: parseFloat(style.getPropertyValue("--mobile-action-bar-height")) || 0,
          pageWidth: document.documentElement.scrollWidth,
        };
      });
      expect(places.shell.left).toBe(0);
      expect(places.shell.width).toBe(390);
      expect(places.shell.top).toBeLessThan(140);
      expect(places.shell.bottom).toBeGreaterThan(844 - places.bar - 24);
      // The view reaches down to the sheet's own edge.
      expect(Math.abs(places.shell.bottom - places.view.bottom)).toBeLessThan(3);
      expect(places.pageWidth).toBe(390);

      // A phone has the ranges as a menu.
      await surface(page).locator(".host-monitor-range-menu").selectOption("3600");
      await expect.poll(() => asked.at(-1)?.rangeS).toBe(3600);

      await page.locator("#monitor-panel-close").tap();
      await expect(surface(page)).toBeHidden();
      await expectNoMoreRequests(page);
    });
  });
});
