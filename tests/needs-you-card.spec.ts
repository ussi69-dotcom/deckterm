// The "needs you" card on a phone (design
// docs/plans/2026-12-12-needs-you-card-design.md, sections 5 and 6).
//
// A stand-in agent: the shell-integration start marker and a recorded Claude
// permission screen, held open with `sleep 300`. No real agent runs.
//
// The server reads the question from the terminal's visible screen, so the
// card must not take rows from the terminal. The first build did (24 rows
// became 8 on a phone) and every answer was refused as "gone". This spec
// holds both ends: the terminal keeps its size while the card shows, folds
// and goes, and a tap is typed once.
import {
  test,
  expect,
  readActiveTerminalText,
  resetAppState,
  waitForTerminal,
} from "./fixtures";
import type { Page } from "@playwright/test";
import path from "node:path";

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
// Recorded at 44 columns: it fits a phone's terminal without wrapping.
const PERMISSION = path.resolve(
  __dirname,
  "..",
  "backend",
  "fixtures",
  "agent-screens",
  "claude-2.1.346-blocked-bash-permission-phone.txt",
);
const SEED = [
  "clear",
  "printf '\\033]9;9;deckterm;agent;claude;start\\a'",
  "sleep 1",
  `awk 'c>=2{print} /^---$/{c++}' '${PERMISSION}'`,
  "sleep 300",
].join("; ");

async function activeId(page: Page): Promise<string> {
  const id = await page.evaluate(
    // @ts-ignore
    () => window.terminalManager?.activeId ?? null,
  );
  expect(id).toBeTruthy();
  return id as string;
}

async function sendToTerminal(page: Page, id: string, data: string) {
  await page.evaluate(
    ({ id, data }) => {
      // @ts-ignore
      window.terminalManager?.terminals
        ?.get(id)
        ?.ws?.send(JSON.stringify({ type: "input", data }));
    },
    { id, data },
  );
}

// The terminal's size as the page draws it and as the server holds it.
async function sizes(page: Page, id: string) {
  const drawn = await page.evaluate((id) => {
    // @ts-ignore
    const t = window.terminalManager?.terminals?.get(id)?.terminal;
    return { cols: t?.cols ?? 0, rows: t?.rows ?? 0 };
  }, id);
  const response = await page.request.get(`${BASE_URL}/api/terminals`);
  const rows = (await response.json()) as Array<{
    id: string;
    cols: number;
    rows: number;
  }>;
  const held = rows.find((row) => row.id === id);
  return {
    cols: drawn.cols,
    rows: drawn.rows,
    serverCols: held?.cols ?? 0,
    serverRows: held?.rows ?? 0,
  };
}

test.describe("Needs-you card (phone)", () => {
  test.use({
    viewport: { width: 430, height: 800 },
    hasTouch: true,
    isMobile: true,
    deviceScaleFactor: 1,
  });

  test.beforeEach(async ({ page }) => {
    await resetAppState(page, BASE_URL);
    await waitForTerminal(page);
  });

  test("shows without resizing the terminal, folds, and a tap is typed once", async ({
    page,
  }) => {
    const id = await activeId(page);
    await sendToTerminal(page, id, `${SEED}\r`);

    const card = page.locator("#needs-you-card");
    await expect(card).toBeVisible({ timeout: 25_000 });
    await expect(card.locator(".needs-you-title")).toHaveText("Claude asks");
    await expect(card.locator(".needs-you-question")).toContainText(
      "Do you want to proceed?",
    );
    // Four choices and Cancel; none is marked as chosen.
    await expect(card.locator("button[data-choice]")).toHaveCount(5);
    await expect(card.locator('button[data-choice="1"]')).toContainText("Yes");
    await expect(card.locator('button[data-choice="4"]')).toContainText("No");
    await expect(card.locator("[aria-pressed], [aria-selected]")).toHaveCount(0);

    // The answer chips came with the agent and took their row before the
    // card; from here on nothing may change the terminal's size.
    await expect
      .poll(async () => {
        const s = await sizes(page, id);
        return s.rows === s.serverRows && s.cols === s.serverCols;
      })
      .toBe(true);
    const shown = await sizes(page, id);
    expect(shown.cols).toBeGreaterThanOrEqual(44);
    expect(shown.rows).toBeGreaterThanOrEqual(19);

    // The card floats over the terminal, above the keys bar.
    const cardBox = await card.boundingBox();
    const keysBox = await page.locator("#extra-keys").boundingBox();
    expect(cardBox && keysBox).toBeTruthy();
    expect(cardBox!.y + cardBox!.height).toBeLessThanOrEqual(keysBox!.y + 1);

    // Folded: one line, no choice left to tap; the size stays.
    await card.locator("button[data-toggle]").tap();
    await expect(card).toHaveAttribute("data-collapsed", "true");
    await expect(card.locator("button[data-choice]")).toHaveCount(0);
    expect(await sizes(page, id)).toEqual(shown);
    await card.locator("button[data-toggle]").tap();
    await expect(card).toHaveAttribute("data-collapsed", "false");
    await expect(card.locator("button[data-choice]")).toHaveCount(5);

    // The tap: the server finds the same question on the screen and types
    // the digit, once.
    const answered = page.waitForResponse(
      (response) =>
        response.request().method() === "POST" &&
        new URL(response.url()).pathname === `/api/terminals/${id}/needs-you`,
    );
    await card.locator('button[data-choice="4"]').tap();
    const response = await answered;
    expect(response.status()).toBe(200);
    expect(await response.json()).toEqual({ ok: true, choice: "4" });
    await expect(card).toBeHidden();
    await expect
      .poll(
        async () =>
          (await readActiveTerminalText(page))
            .split("\n")
            .filter((line) => line.trim() === "4").length,
        { timeout: 10_000 },
      )
      .toBe(1);
    expect(await sizes(page, id)).toEqual(shown);
  });
});
