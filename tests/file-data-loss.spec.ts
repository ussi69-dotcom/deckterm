// Browser check of audit item R6: the three places where a person could lose a
// file's content without being asked.
//   1. An upload onto a name that is taken asks: "Keep both", "Replace, old
//      one to Trash" or Cancel, once for the whole upload if wanted.
//   2. A save onto a file that changed on disk shows both versions side by
//      side and offers keep mine (disk version to Trash), use the disk
//      version, or save mine as a new file.
//   3. A replace across files offers Undo, which puts every changed file
//      back and refuses, per file, one that changed again since.
//
// Run it only against a private instance (spare port, its own short state
// folder, clean environment) through PW_BASE_URL: it refuses the shared
// development (4174) and production (4173) ports and does not use the shared
// fixtures, which are pinned to 4174. Settings are kept in the browser
// context, so the server's settings stay empty. Everything happens in a
// folder named "demo" that the test makes in the first terminal's folder
// and moves to the Trash at the end.
//
// With DECKTERM_QA_SCREENSHOTS naming a folder, it also saves one picture of
// each new dialog there (the dialog or panel only, so no path is in it).
import { test, expect, type Page, type BrowserContext, type APIRequestContext } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { settingsVersions } from "./settings-versions";

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const OUTPUT = process.env.DECKTERM_QA_SCREENSHOTS || "";
const MUTATING = {
  Origin: new URL(BASE_URL).origin,
  "X-DeckTerm-Request": "1",
};

test.beforeAll(() => {
  const url = new URL(BASE_URL);
  if (["4173", "4174"].includes(url.port))
    throw new Error(`this spec runs against a private instance, not ${url.origin}`);
});

// Every answer names the owner, as the server's does: the page saves nothing
// before it knows whose settings these are.
async function keepSettingsInContext(context: BrowserContext) {
  const settings: Record<string, unknown> = {};
  const answer = () => ({ settings, owner: "e2e-context", versions: settingsVersions(settings) });
  await context.route(
    (url) => url.pathname === "/api/settings",
    async (route) => {
      const method = route.request().method();
      if (method === "GET") return route.fulfill({ json: answer() });
      if (method === "PUT") {
        const body = (route.request().postDataJSON() ?? {}) as {
          settings?: Record<string, unknown>;
        };
        for (const [key, value] of Object.entries(body.settings ?? {})) {
          if (value === null) delete settings[key];
          else settings[key] = value;
        }
        return route.fulfill({ json: answer() });
      }
      return route.fallback();
    },
  );
}

async function waitForApp(page: Page) {
  await page.waitForFunction(() => Boolean((window as any).terminalManager), undefined, {
    timeout: 20_000,
  });
  await page.waitForFunction(() => document.body.dataset.bootstrapState === "ready", undefined, {
    timeout: 30_000,
  });
  await page.waitForFunction(
    () => ((window as any).terminalManager?.terminals?.size || 0) > 0,
    undefined,
    { timeout: 30_000 },
  );
}

async function closeAllTerminals(request: APIRequestContext) {
  const response = await request.get(`${BASE_URL}/api/terminals`);
  const rows = response.ok() ? ((await response.json()) as Array<{ id: string }>) : [];
  for (const row of rows)
    await request.delete(`${BASE_URL}/api/terminals/${encodeURIComponent(row.id)}`, {
      headers: MUTATING,
    });
}

async function putFile(request: APIRequestContext, file: string, content: string) {
  const res = await request.put(`${BASE_URL}/api/files/content`, {
    headers: MUTATING,
    data: { path: file, content },
  });
  expect(res.ok()).toBe(true);
}

async function readContent(request: APIRequestContext, file: string): Promise<string | null> {
  const res = await request.get(`${BASE_URL}/api/files/content?path=${encodeURIComponent(file)}`);
  if (!res.ok()) return null;
  return ((await res.json()) as { content: string }).content;
}

async function listNames(request: APIRequestContext, dir: string): Promise<string[]> {
  const res = await request.get(
    `${BASE_URL}/api/browse?path=${encodeURIComponent(dir)}&files=true`,
  );
  const body = (await res.json()) as { files?: Array<{ name: string }> };
  return (body.files || []).map((f) => f.name).sort();
}

async function shoot(page: Page, locator: ReturnType<Page["locator"]>, name: string) {
  if (!OUTPUT) return;
  await mkdir(OUTPUT, { recursive: true });
  await page.evaluate(
    () => new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve))),
  );
  await page.waitForTimeout(400);
  await locator.screenshot({ path: path.join(OUTPUT, name), animations: "disabled" });
}

let home = "";
let demo = "";

test.beforeEach(async ({ page, context }) => {
  await keepSettingsInContext(context);
  await closeAllTerminals(page.request);
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto(BASE_URL + "/");
  await waitForApp(page);
  home = await page.evaluate(() => {
    const tm = (window as any).terminalManager;
    return tm?.getActiveWorkspaceContext?.()?.cwd || tm?.currentCwd || "";
  });
  expect(home).not.toBe("");
  demo = `${home}/demo`;
  const made = await page.request.post(
    `${BASE_URL}/api/files/mkdir?path=${encodeURIComponent(demo)}`,
    { headers: MUTATING },
  );
  expect(made.ok()).toBe(true);
  await putFile(page.request, `${demo}/notes.txt`, "Shopping list\n- bread\n- milk\n");
  await putFile(page.request, `${demo}/plan.md`, "# Plan\n\nStep one.\n");
  // A terminal in the demo folder: the Files panel and Search follow it.
  await page.evaluate((cwd) => (window as any).terminalManager.createTerminal(false, { cwd }), demo);
  await page.waitForFunction(
    (cwd) => {
      const tm = (window as any).terminalManager;
      return tm?.terminals?.get(tm.activeId)?.cwd === cwd;
    },
    demo,
    { timeout: 15_000 },
  );
});

test.afterEach(async ({ page }) => {
  // The demo folder and every Trash item this test made go away for good.
  const del = await page.request.delete(`${BASE_URL}/api/files?path=${encodeURIComponent(demo)}`, {
    headers: MUTATING,
  });
  const list = await page.request.get(`${BASE_URL}/api/files/trash?path=${encodeURIComponent(home)}`);
  const items = list.ok() ? ((await list.json()) as { root: string; items: Array<{ id: string; originalRelPath: string }> }) : null;
  for (const item of items?.items || []) {
    if (item.originalRelPath === "demo" || item.originalRelPath.startsWith("demo/"))
      await page.request.post(`${BASE_URL}/api/files/trash/purge`, {
        headers: MUTATING,
        data: { root: items!.root, id: item.id },
      });
  }
  expect([200, 404]).toContain(del.status());
  await closeAllTerminals(page.request);
});

async function openFiles(page: Page) {
  if (!(await page.locator("#file-explorer").isVisible()))
    await page.locator("#desktop-files-btn").click();
  await expect(
    page.locator("#file-explorer").getByRole("button", { name: "Open file notes.txt", exact: true }),
  ).toBeVisible();
}

test("an upload onto taken names asks once, keeps both, replaces into the Trash, and Cancel uploads nothing", async ({
  page,
}) => {
  await openFiles(page);
  await page.locator("#file-explorer-upload-input").setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Shopping list v2\n") },
    { name: "plan.md", mimeType: "text/markdown", buffer: Buffer.from("# Plan v2\n") },
  ]);
  const dialog = page.locator('dialog[data-testid="upload-conflict-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading")).toHaveText("This file already exists");
  await expect(dialog).toContainText('"notes.txt" is already in this folder.');
  await expect(dialog.getByRole("button", { name: "Keep both", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Replace, old one to Trash", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Cancel", exact: true })).toBeVisible();
  await shoot(page, dialog, "r6-upload-question.png");
  await dialog.getByRole("checkbox").check();
  await dialog.getByRole("button", { name: "Keep both", exact: true }).click();
  // One question for both files.
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".file-operation-notice")).toContainText('"notes.txt" was saved as "notes (1).txt".');
  expect(await listNames(page.request, demo)).toEqual(["notes (1).txt", "notes.txt", "plan (1).md", "plan.md"]);
  expect(await readContent(page.request, `${demo}/notes.txt`)).toBe("Shopping list\n- bread\n- milk\n");
  expect(await readContent(page.request, `${demo}/notes (1).txt`)).toBe("Shopping list v2\n");

  // Replace: the old file goes to the Trash.
  await page.locator("#file-explorer-upload-input").setInputFiles([
    { name: "notes.txt", mimeType: "text/plain", buffer: Buffer.from("Shopping list v3\n") },
  ]);
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("checkbox")).toHaveCount(0);
  await dialog.getByRole("button", { name: "Replace, old one to Trash", exact: true }).click();
  await expect(page.locator(".file-operation-notice")).toContainText(
    '"notes.txt" was replaced; the old one is in the Trash.',
  );
  expect(await readContent(page.request, `${demo}/notes.txt`)).toBe("Shopping list v3\n");
  const trash = await page.request.get(`${BASE_URL}/api/files/trash?path=${encodeURIComponent(home)}`);
  const items = ((await trash.json()) as { items: Array<{ originalRelPath: string }> }).items;
  expect(items.some((i) => i.originalRelPath === "demo/notes.txt")).toBe(true);

  // Cancel: nothing is uploaded and the file keeps its content.
  await page.locator("#file-explorer-upload-input").setInputFiles([
    { name: "plan.md", mimeType: "text/markdown", buffer: Buffer.from("# Plan v3\n") },
  ]);
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Cancel", exact: true }).click();
  await expect(page.locator(".file-operation-notice")).toContainText(
    'Not uploaded, because the name is taken: "plan.md".',
  );
  expect(await readContent(page.request, `${demo}/plan.md`)).toBe("# Plan\n\nStep one.\n");
});

test("a save onto a file that changed on disk shows both versions; keep mine puts the disk version in the Trash", async ({
  page,
}) => {
  await openFiles(page);
  await page
    .locator("#file-explorer")
    .getByRole("button", { name: "Open file notes.txt", exact: true })
    .click();
  const editor = page.locator(".file-editor-mount .cm-content").first();
  await expect(editor).toBeVisible();
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("- eggs\n");
  // Someone else changes the file meanwhile.
  await putFile(page.request, `${demo}/notes.txt`, "Shopping list\n- bread\n- butter\n");
  await page.locator(".file-editor-save").first().click();

  const dialog = page.locator('dialog[data-testid="save-conflict-dialog"]');
  await expect(dialog).toBeVisible();
  await expect(dialog.getByRole("heading")).toHaveText("The file changed on disk");
  await expect(dialog).toContainText("On disk now");
  await expect(dialog).toContainText("Your version");
  await expect(dialog.locator(".cm-mergeView")).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Keep mine, disk version to Trash", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Use the disk version", exact: true })).toBeVisible();
  await expect(dialog.getByRole("button", { name: "Save mine as a new file", exact: true })).toBeVisible();
  await shoot(page, dialog, "r6-save-conflict.png");
  await dialog.getByRole("button", { name: "Keep mine, disk version to Trash", exact: true }).click();
  await expect(dialog).toHaveCount(0);
  await expect(page.locator(".file-editor-status").first()).toContainText(
    "Saved. The version from disk is in the Trash.",
  );
  expect(await readContent(page.request, `${demo}/notes.txt`)).toBe(
    "Shopping list\n- bread\n- milk\n- eggs\n",
  );
  const trash = await page.request.get(`${BASE_URL}/api/files/trash?path=${encodeURIComponent(home)}`);
  const items = ((await trash.json()) as { items: Array<{ originalRelPath: string }> }).items;
  expect(items.filter((i) => i.originalRelPath === "demo/notes.txt").length).toBe(1);

  // Use the disk version: the editor takes it after the explicit click.
  await editor.click();
  await page.keyboard.press("Control+End");
  await page.keyboard.type("- tea\n");
  await putFile(page.request, `${demo}/notes.txt`, "Shopping list\n- coffee\n");
  await page.locator(".file-editor-save").first().click();
  await expect(dialog).toBeVisible();
  await dialog.getByRole("button", { name: "Use the disk version", exact: true }).click();
  await expect(editor).toHaveText(/Shopping list- coffee/);
  expect(await readContent(page.request, `${demo}/notes.txt`)).toBe("Shopping list\n- coffee\n");
});

test("a replace across files offers Undo, which puts the files back and refuses one changed since", async ({
  page,
}) => {
  await putFile(page.request, `${demo}/notes.txt`, "Call the bakery about the old-name project\n");
  await putFile(page.request, `${demo}/plan.md`, "# Plan\n\nRename old-name everywhere.\n");
  await putFile(page.request, `${demo}/todo.txt`, "old-name: check the logo\n");
  await page.waitForFunction(() => Boolean((window as any).terminalManager?.ideShell), undefined, {
    timeout: 20_000,
  });
  await page.evaluate(() => {
    const tm = (window as any).terminalManager;
    if (tm?.ideShell?.renderedMode?.() !== "ide") tm.ideShell.setMode("ide");
  });
  await page.waitForFunction(() => document.body.classList.contains("ide-mode"), undefined, {
    timeout: 5000,
  });
  const active = await page.evaluate(() => (window as any).terminalManager?.ideShell?.activeView?.());
  if (active !== "search") await page.click('.ide-activity-item[data-view="search"]');
  const view = page.locator(".ide-search-view");
  await expect(view).toBeVisible();
  await view.locator(".ide-search-input").fill("old-name");
  await view.locator(".ide-search-input").press("Enter");
  await expect(view.locator(".ide-search-status")).toHaveText("3 results in 3 files");
  await view.locator(".ide-search-replace-toggle").click();
  await view.locator(".ide-search-replace-input").fill("new-name");
  await view.locator(".ide-search-replace-btn").click();
  await expect(view.locator(".ide-replace-confirm-btn")).toHaveText("Replace 3 files");
  await view.locator(".ide-replace-confirm-btn").click();
  await expect(view.locator(".ide-replace-summary")).toHaveText("3 replaced");
  await expect(view.locator(".ide-replace-undo-note")).toHaveText(
    "The earlier version of each changed file is kept in the Trash for 7 days. Undo puts every changed file back.",
  );
  const undo = view.locator(".ide-replace-undo-btn");
  await expect(undo).toHaveText("Undo");
  await shoot(page, page.locator(".ide-search-view"), "r6-replace-undo.png");
  expect(await readContent(page.request, `${demo}/todo.txt`)).toBe("new-name: check the logo\n");

  // One file changes again before Undo.
  await putFile(page.request, `${demo}/todo.txt`, "new-name: check the logo (done)\n");
  await undo.click();
  await expect(view.locator(".ide-replace-summary")).toHaveText(
    "2 files put back, 1 not put back (see the reason under each file)",
  );
  await expect(view.locator(".ide-replace-file-result-undo-restored")).toHaveCount(2);
  await expect(view.locator(".ide-replace-file-result-undo-changed_since")).toHaveText(
    "Not put back — changed since",
  );
  expect(await readContent(page.request, `${demo}/notes.txt`)).toBe("Call the bakery about the old-name project\n");
  expect(await readContent(page.request, `${demo}/plan.md`)).toBe("# Plan\n\nRename old-name everywhere.\n");
  expect(await readContent(page.request, `${demo}/todo.txt`)).toBe("new-name: check the logo (done)\n");
  await page.evaluate(() => (window as any).terminalManager?.ideShell?.setMode?.("terminal"));
});
