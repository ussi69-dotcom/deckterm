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

const askAgain = (page: Page) =>
  page.evaluate(() => (window as any).hostMonitorStrip.refresh());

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

  test("labels show where the row has the room, and the GPU caption stays when they go", async ({ page }) => {
    await open(page);
    await expect(group(page)).toBeVisible();
    const labels = () =>
      page
        .locator("#server-stats .stat-label:visible, #server-stats .host-gpu-label:visible")
        .allTextContents();
    await expect.poll(labels).toEqual(["CPU", "RAM", "Disk", "GPU", "VRAM", "TEMP", "PWR"]);
    // Narrower: the captions go one group at a time, "GPU" with the last.
    for (const width of [1440, 1280]) {
      await resizeWindow(page, width, 900);
      await expect.poll(labels).not.toContain("VRAM");
      await expect.poll(labels).toContain("GPU");
    }
  });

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
  });

  test("the tightest toolbar keeps only the busy figure with its bars", async ({ page }) => {
    await open(page);
    await expect(figures(page).first()).toBeVisible();
    // Set and read in one step: the toolbar's own pass may choose another tier.
    const shown = await page.evaluate(() => {
      const toolbar = document.querySelector(".toolbar") as HTMLElement;
      toolbar.dataset.tabDensity = "icon-only";
      return [...document.querySelectorAll<HTMLElement>("#host-gpu-stats .host-gpu-figure")]
        .filter((figure) => figure.getBoundingClientRect().width > 0)
        .map((figure) => [
          figure.dataset.series,
          figure.querySelectorAll(".host-gpu-bar").length,
        ]);
    });
    expect(shown).toEqual([["gpus.util", 4]]);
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
      await expect(group(page).locator(".host-gpu-mark:visible")).toHaveText([word]);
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

  test("example figures keep a mark at the tightest tier", async ({ page }) => {
    answer = { json: { ...LIVE, provider: "synthetic" } };
    await open(page);
    const mark = group(page).locator(".host-gpu-demo");
    await expect(mark).toBeVisible();
    await expect(mark).toHaveText("demo");
    const tightest = await page.evaluate(() => {
      const toolbar = document.querySelector(".toolbar") as HTMLElement;
      toolbar.dataset.tabDensity = "icon-only";
      toolbar.dataset.chips = "busy";
      const demo = document.querySelector("#host-gpu-stats .host-gpu-demo") as HTMLElement;
      return { text: demo.innerText, width: demo.getBoundingClientRect().width, title: demo.title };
    });
    expect(tightest.text).toBe("d");
    expect(tightest.width).toBeGreaterThan(8);
    expect(tightest.title).toContain("example data");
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
