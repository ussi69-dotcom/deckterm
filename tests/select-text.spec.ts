import type { Page } from "@playwright/test";
import { test, expect, resetAppState, waitForTerminal, openToolsSheet } from "./fixtures";

// "Select text" (web/select-text-sheet.js): a still, selectable text snapshot
// of the active terminal for phones, where the canvas-drawn terminal cannot
// be selected with the system's handles. Opened from the tools sheet, the
// command palette, or a long press on the terminal (tmux backend, touch
// layout).
//
// Long presses are real touch input (CDP Input.dispatchTouchEvent, as in
// mobile-touch-scroll.spec.ts): Playwright's touchscreen only taps.

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";

const sheet = (page: Page) => page.locator("#select-text-sheet");
const snapshotText = (page: Page) => sheet(page).locator(".select-text-sheet-body");
const copyAll = (page: Page) => sheet(page).getByRole("button", { name: "Copy all" });
const copySelection = (page: Page) =>
  sheet(page).getByRole("button", { name: "Copy selection" });

async function sendShell(page: Page, data: string) {
  await page.evaluate((input) => {
    const tm = (window as any).terminalManager;
    tm.terminals.get(tm.activeId).ws.send(JSON.stringify({ type: "input", data: input }));
  }, data);
}

// The rows of the active terminal that are on screen, as one string.
async function screenText(page: Page): Promise<string> {
  return page.evaluate(() => {
    const tm = (window as any).terminalManager;
    const t = tm?.terminals?.get?.(tm?.activeId)?.terminal;
    if (!t) return "";
    const buf = t.buffer.active;
    const rows: string[] = [];
    for (let i = buf.viewportY; i < buf.viewportY + t.rows; i++) {
      rows.push(buf.getLine(i)?.translateToString(true) || "");
    }
    return rows.join("\n");
  });
}

async function printMarker(page: Page, marker: string) {
  // printf splits the word so the echoed command line itself never holds it.
  await sendShell(page, `clear; printf '%s%s\\n' '${marker.slice(0, 4)}' '${marker.slice(4)}'\r`);
  await expect.poll(() => screenText(page), { timeout: 15000 }).toContain(marker);
}

async function openFromTools(page: Page) {
  await openToolsSheet(page);
  await page.locator("#tools-sheet").getByRole("button", { name: /Select text/ }).click();
  await expect(sheet(page)).toBeVisible();
  await expect(page.locator("#tools-sheet")).toBeHidden();
}

async function touchHold(page: Page, from: { x: number; y: number }, { moveY = 0, holdMs = 600 } = {}) {
  const cdp = await page.context().newCDPSession(page);
  const point = (x: number, y: number) => [
    { x: Math.round(x), y: Math.round(y), id: 1, radiusX: 1, radiusY: 1, force: 1 },
  ];
  try {
    await cdp.send("Input.dispatchTouchEvent", { type: "touchStart", touchPoints: point(from.x, from.y) });
    if (moveY) {
      for (let i = 1; i <= 6; i++) {
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: point(from.x, from.y + (moveY * i) / 6),
        });
        await page.waitForTimeout(16);
      }
    }
    await page.waitForTimeout(holdMs);
    await cdp.send("Input.dispatchTouchEvent", { type: "touchEnd", touchPoints: [] });
  } finally {
    await cdp.detach().catch(() => {});
  }
}

test.describe("Select text on a phone", () => {
  test.use({
    viewport: { width: 390, height: 844 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 1,
  });

  test.beforeEach(async ({ page, context }) => {
    await context.grantPermissions(["clipboard-read", "clipboard-write"]);
    await resetAppState(page, BASE_URL);
    await waitForTerminal(page);
  });

  test("the tools-sheet entry shows a still snapshot; Copy all copies it", async ({ page }) => {
    const marker = "SELTXT" + Date.now();
    await printMarker(page, marker);
    await openFromTools(page);

    await expect(snapshotText(page)).toContainText(marker);
    await expect(sheet(page).getByRole("dialog")).toHaveAttribute("aria-modal", "true");
    await expect(sheet(page).getByText("This snapshot stays still while the terminal runs.")).toBeVisible();
    // Under tmux the page's terminal holds only the screen: no switch, a line
    // on scrolling back first. Without tmux the switch, off.
    const backendMode = await page.evaluate(() => {
      const tm = (window as any).terminalManager;
      return tm?.terminals?.get?.(tm?.activeId)?.backendMode || null;
    });
    const earlierSwitch = sheet(page).getByRole("switch", { name: "Include earlier output" });
    if (backendMode === "tmux") {
      await expect(
        sheet(page).getByText(
          "To copy older output, scroll the terminal back first, then open Select text again.",
        ),
      ).toBeVisible();
      await expect(earlierSwitch).toBeHidden();
    } else {
      await expect(earlierSwitch).toBeVisible();
      await expect(earlierSwitch).not.toBeChecked();
    }
    // Close has focus, not a text field (no keyboard).
    await expect(sheet(page).getByRole("button", { name: "Close select text" })).toBeFocused();

    // New output does not change the snapshot.
    const before = await snapshotText(page).textContent();
    await sendShell(page, "echo LATER_OUTPUT_LINE\r");
    await expect.poll(() => screenText(page), { timeout: 10000 }).toContain("LATER_OUTPUT_LINE");
    expect(await snapshotText(page).textContent()).toBe(before);

    // Copy all: the clipboard holds exactly the snapshot, the sheet stays open.
    await copyAll(page).click();
    await expect(page.locator(".toast-title", { hasText: /^Copied$/ })).toBeVisible();
    const clip = await page.evaluate(() => navigator.clipboard.readText());
    expect(clip).toBe(before);
    await expect(sheet(page)).toBeVisible();
  });

  test("Copy selection waits for a selection inside the snapshot, then copies it", async ({ page }) => {
    const marker = "SELPART" + Date.now();
    await printMarker(page, marker);
    await openFromTools(page);
    await expect(copySelection(page)).toBeDisabled();

    // Select the marker inside the text block.
    await page.evaluate((word) => {
      const body = document.querySelector("#select-text-sheet .select-text-sheet-body")!;
      const node = body.firstChild as Text;
      const at = node.data.indexOf(word);
      const range = document.createRange();
      range.setStart(node, at);
      range.setEnd(node, at + word.length);
      const sel = window.getSelection()!;
      sel.removeAllRanges();
      sel.addRange(range);
    }, marker);
    await expect(copySelection(page)).toBeEnabled();
    await copySelection(page).click();
    await expect(page.locator(".toast-title", { hasText: /^Copied$/ })).toBeVisible();
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(marker);
  });

  test("Escape and the close button close it and give focus back", async ({ page }) => {
    await openFromTools(page);
    await page.keyboard.press("Escape");
    await expect(sheet(page)).toBeHidden();
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest("#select-text-sheet"))),
    ).toBe(false);
    // The page behind is usable again.
    expect(await page.evaluate(() => document.querySelectorAll("#app > [inert]:not(.is-leaving)").length)).toBe(0);

    await openFromTools(page);
    await sheet(page).getByRole("button", { name: "Close select text" }).click();
    await expect(sheet(page)).toBeHidden();
    expect(
      await page.evaluate(() => Boolean(document.activeElement?.closest("#select-text-sheet"))),
    ).toBe(false);
  });

  test("a held finger opens it; a finger that moves does not", async ({ page }) => {
    const backendMode = await page.evaluate(() => {
      const tm = (window as any).terminalManager;
      return tm?.terminals?.get?.(tm?.activeId)?.backendMode || null;
    });
    test.skip(backendMode !== "tmux", "the long press lives with tmux touch scrolling");
    const marker = "SELHOLD" + Date.now();
    await printMarker(page, marker);
    const box = await page.locator(".tile.active .xterm-screen:visible").first().boundingBox();
    if (!box) throw new Error("active terminal screen has no box");
    const at = { x: box.x + box.width * 0.5, y: box.y + box.height * 0.4 };

    await touchHold(page, at, { moveY: 30 });
    await page.waitForTimeout(300);
    await expect(sheet(page)).toHaveCount(0);

    await touchHold(page, at, { holdMs: 600 });
    await expect(sheet(page)).toBeVisible();
    await expect(snapshotText(page)).toContainText(marker);
    // The release did not press anything in the sheet that opened under it.
    await expect(sheet(page)).toBeVisible();
  });
});
