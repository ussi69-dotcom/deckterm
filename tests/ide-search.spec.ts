import type { APIRequestContext } from "@playwright/test";
import {
  createWorkspaceInDir,
  expect,
  test,
  waitForTerminal,
} from "./fixtures";

// Browser check of the IDE Search view (search, replace preview, apply). It
// makes a small folder through the files API inside the default folder of
// the first terminal, opens a workspace there, searches a word that only
// this run wrote, replaces it in one of two files, checks the files through
// the API and sees the line about a secret-named file that was left out. The
// folder goes to Trash and is purged at the end, also after a failure.

const APP_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const MUTATING = {
  Origin: new URL(APP_URL).origin,
  "X-DeckTerm-Request": "1",
};

async function putFile(
  request: APIRequestContext,
  path: string,
  content: string,
): Promise<string> {
  const res = await request.put(`${APP_URL}/api/files/content`, {
    headers: MUTATING,
    data: { path, content },
  });
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { path: string }).path;
}

async function readContent(
  request: APIRequestContext,
  path: string,
): Promise<string> {
  const res = await request.get(
    `${APP_URL}/api/files/content?path=${encodeURIComponent(path)}`,
  );
  expect(res.ok()).toBe(true);
  return ((await res.json()) as { content: string }).content;
}

test("IDE search finds a word, previews a replace and applies it to one file", async ({
  page,
}) => {
  const consoleErrors: string[] = [];
  page.on("pageerror", (err) => consoleErrors.push(String(err)));

  // Desktop width before navigation: the IDE is desktop-only.
  await page.setViewportSize({ width: 1400, height: 900 });
  await page.goto(APP_URL + "/");
  await waitForTerminal(page);

  const defaultFolder = await page.evaluate(() => {
    const tm = (window as any).terminalManager;
    return tm?.getActiveWorkspaceContext?.()?.cwd || tm?.currentCwd || "";
  });
  expect(defaultFolder).not.toBe("");

  const marker = `F1SEARCH${Date.now().toString(36)}${Math.random()
    .toString(36)
    .slice(2, 8)}`;
  const replacement = `F1DONE${marker.slice(8)}`;
  const mkdirRes = await page.request.post(
    `${APP_URL}/api/files/mkdir?path=${encodeURIComponent(
      `${defaultFolder}/deckterm-e2e-search-${marker}`,
    )}`,
    { headers: MUTATING },
  );
  expect(mkdirRes.ok()).toBe(true);
  const dir = ((await mkdirRes.json()) as { path: string }).path;

  try {
    const alpha = await putFile(
      page.request,
      `${dir}/alpha.txt`,
      `one ${marker} here\n`,
    );
    const beta = await putFile(
      page.request,
      `${dir}/beta.txt`,
      `two ${marker} there\n`,
    );
    // A secret-like name: search and replace leave it out and only count it.
    const tokenFile = await putFile(
      page.request,
      `${dir}/deploy_token.txt`,
      `${marker}\n`,
    );

    // Search runs in the active workspace's folder.
    await createWorkspaceInDir(page, dir);

    await page.waitForFunction(
      () => Boolean((window as any).terminalManager?.ideShell),
      { timeout: 20000 },
    );
    await page.evaluate(() => {
      const tm = (window as any).terminalManager;
      if (tm?.ideShell?.renderedMode?.() !== "ide") tm.ideShell.setMode("ide");
    });
    await page.waitForFunction(
      () => document.body.classList.contains("ide-mode"),
      { timeout: 5000 },
    );

    // Clicking the already-active icon collapses the sidebar, so click only
    // when Search is not the active view yet.
    const activeView = await page.evaluate(() =>
      (window as any).terminalManager?.ideShell?.activeView?.(),
    );
    if (activeView !== "search") {
      await page.click('.ide-activity-item[data-view="search"]');
    }
    const view = page.locator(".ide-search-view");
    await expect(view).toBeVisible();

    // Search: both ordinary files, the count, the left-out line.
    await view.locator(".ide-search-input").fill(marker);
    await view.locator(".ide-search-input").press("Enter");
    await expect(view.locator(".ide-search-status")).toHaveText(
      "2 results in 2 files",
    );
    await expect(view.locator(".ide-search-group-name")).toHaveText([
      "alpha.txt",
      "beta.txt",
    ]);
    await expect(view.locator(".ide-search-leftout")).toHaveText(
      "1 file was left out because its name looks like a secret",
    );

    // Replace preview: both files replaceable, the same left-out line.
    await view.locator(".ide-search-replace-toggle").click();
    await view.locator(".ide-search-replace-input").fill(replacement);
    await view.locator(".ide-search-replace-btn").click();
    await expect(view.locator(".ide-search-status")).toHaveText(
      "2 files match (2 replaceable)",
    );
    await expect(view.locator(".ide-replace-file")).toHaveCount(2);
    await expect(view.locator(".ide-search-leftout")).toHaveText(
      "1 file was left out because its name looks like a secret",
    );

    // Apply to alpha.txt only.
    const betaBox = view.locator(
      `.ide-replace-file-checkbox[data-path="${beta}"]`,
    );
    await betaBox.click();
    await expect(
      view.locator(`.ide-replace-file-checkbox[data-path="${beta}"]`),
    ).not.toBeChecked();
    await expect(view.locator(".ide-replace-confirm-btn")).toHaveText(
      "Replace 1 file",
    );
    await view.locator(".ide-replace-confirm-btn").click();
    await expect(view.locator(".ide-replace-summary")).toHaveText("1 replaced");
    await expect(
      view.locator(
        `.ide-replace-file[data-path="${alpha}"] .ide-replace-file-result-replaced`,
      ),
    ).toBeVisible();

    expect(await readContent(page.request, alpha)).toBe(
      `one ${replacement} here\n`,
    );
    expect(await readContent(page.request, beta)).toBe(
      `two ${marker} there\n`,
    );
    expect(await readContent(page.request, tokenFile)).toBe(`${marker}\n`);

    await page.evaluate(() => {
      (window as any).terminalManager?.ideShell?.setMode?.("terminal");
    });
    await page.waitForFunction(
      () => !document.body.classList.contains("ide-mode"),
      { timeout: 5000 },
    );
    expect(consoleErrors).toEqual([]);
  } finally {
    // Remove the scratch folder: move it to Trash, then purge that item.
    const del = await page.request.delete(
      `${APP_URL}/api/files?path=${encodeURIComponent(dir)}`,
      { headers: MUTATING },
    );
    if (del.ok()) {
      const item = (await del.json()) as {
        root: string;
        trash: { id: string };
      };
      const purge = await page.request.post(
        `${APP_URL}/api/files/trash/purge`,
        { headers: MUTATING, data: { root: item.root, id: item.trash.id } },
      );
      expect([200, 404, 409]).toContain(purge.status());
    }
  }
});
