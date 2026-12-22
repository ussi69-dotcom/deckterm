import type { Page, Route } from "@playwright/test";
import { test, expect, resetAppState, waitForTerminal } from "./fixtures";

// The sign-in in front of DeckTerm has ended on an open page
// (docs/plans/2026-12-22-edge-signin-ended-design.md): the page says so once,
// with one action, and a terminal that is still connected keeps working. The
// notice can be closed; a refused poll does not bring it back, a refused
// request of the person does.
//
// No Cloudflare takes part. What Cloudflare Access answers to a page's request
// once the sign-in has ended is forced in the browser (page.route). A
// terminal's socket is not an HTTP request, so it is not routed and stays
// connected, as an open socket does behind a real Access.

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const NOTICE_TITLE = "Your sign-in has ended";
const OLD_SENTENCE = "This server could not sign you in";

const notices = (page: Page) =>
  page.locator(".toast-region .toast").filter({
    has: page.locator(".toast-title", { hasText: NOTICE_TITLE }),
  });

// A page's request without a sign-in, as Cloudflare Access answers it when the
// request carries X-Requested-With: XMLHttpRequest.
const answerAsAccess = (route: Route) =>
  route.fulfill({
    status: 401,
    headers: {
      "Content-Type": "text/html; charset=UTF-8",
      "WWW-Authenticate":
        'Cloudflare-Access resource_metadata="https://deckterm.example.test/.well-known/cloudflare-access-protected-resource/api"',
    },
    body: "<html><body><center><h1>401 Unauthorized</h1></center></body></html>",
  });

// The server's own answer to a request that names nobody.
const answerPlain401 = (route: Route) =>
  route.fulfill({
    status: 401,
    headers: { "Content-Type": "text/plain; charset=UTF-8" },
    body: "Unauthorized",
  });

const isApi = (url: URL) => url.pathname.startsWith("/api/");

async function sendShell(page: Page, data: string) {
  await page.evaluate((input) => {
    const tm = (window as any).terminalManager;
    tm.terminals.get(tm.activeId).ws.send(JSON.stringify({ type: "input", data: input }));
  }, data);
}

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

// One of the page's own requests, sent through its fetch wrapper.
const ask = (page: Page, path: string) =>
  page.evaluate((target) => fetch(target).then(() => null, () => null), path);

// A refused request as the page reports it: the one function every "Couldn't
// ..." toast of the page goes through.
const reportRefusal = (page: Page, status: number) =>
  page.evaluate((code) => {
    (window as any).terminalManager.showRefusalNotice({
      key: "e2e-refusal",
      title: "Couldn't open that folder",
      status: code,
      payload: null,
    });
  }, status);

test.beforeEach(async ({ page }) => {
  await resetAppState(page, BASE_URL);
  await waitForTerminal(page);
});

test("the page's API requests say that a page sent them", async ({ page }) => {
  const sent = page.waitForRequest(
    (request) =>
      isApi(new URL(request.url())) &&
      request.headers()["x-requested-with"] === "XMLHttpRequest",
  );
  await ask(page, "/api/health");
  await sent;
});

test("after Cloudflare Access ended the sign-in: one notice with Reload page, and the open terminal still works", async ({ page }) => {
  await page.route(isApi, answerAsAccess);
  await ask(page, "/api/terminals");

  const notice = notices(page);
  await expect(notice).toHaveCount(1);
  await expect(notice.locator(".toast-body")).toHaveText(
    "Your terminals keep running on the server. Reload the page to sign in again and go on where you left off.",
  );
  const reload = notice.getByRole("button", { name: "Reload page" });
  await expect(reload).toBeVisible();

  // More refused requests, and a refusal the page reports, add nothing: not a
  // second notice, and not the "could not sign you in" sentence beside it.
  for (const path of ["/api/terminals", "/api/foundation/status", "/api/stats"]) {
    await ask(page, path);
  }
  await reportRefusal(page, 401);
  await page.waitForTimeout(500);
  await expect(notices(page)).toHaveCount(1);
  await expect(page.locator(".toast-region")).not.toContainText(OLD_SENTENCE);

  // The terminal's socket was open before and is still open: typing works.
  await sendShell(page, "clear; printf '%s%s\\n' 'edge' 'alive'\r");
  await expect.poll(() => screenText(page), { timeout: 15000 }).toContain("edgealive");

  // The notice can be closed (on a phone it lies over the terminal's top
  // rows). A refused poll does not bring it back; a refused request of the
  // person does.
  await notice.locator(".toast-dismiss").click();
  await expect(notices(page)).toHaveCount(0);
  await ask(page, "/api/terminals");
  await page.waitForTimeout(700);
  await expect(notices(page)).toHaveCount(0);
  await reportRefusal(page, 401);
  await expect(notices(page)).toHaveCount(1);
  await expect(page.locator(".toast-region")).not.toContainText(OLD_SENTENCE);

  // Reload page: the sign-in is good again (the forced answers are gone), the
  // terminal is back and the notice is not.
  await page.unroute(isApi, answerAsAccess);
  await Promise.all([page.waitForEvent("load"), reload.click()]);
  await waitForTerminal(page);
  await expect(notices(page)).toHaveCount(0);
});

test("where the person signed in at the edge, the server's own 401 raises the same notice", async ({ page }) => {
  // This page's status answer names a person who came through Cloudflare
  // Access; everything else of the answer is the server's.
  await page.route(
    (url) => url.pathname === "/api/foundation/status",
    async (route) => {
      const response = await route.fetch();
      const body = await response.json();
      body.auth.actor.source = "cloudflare_access";
      await route.fulfill({ response, json: body });
    },
  );
  await page.reload();
  await waitForTerminal(page);
  await expect
    .poll(() => page.evaluate(() => (window as any).terminalManager.edgeSignIn))
    .toBe(true);

  await page.route(isApi, answerPlain401);
  await ask(page, "/api/terminals");
  const notice = notices(page);
  await expect(notice).toHaveCount(1);
  await expect(notice.getByRole("button", { name: "Reload page" })).toBeVisible();
  await reportRefusal(page, 401);
  await page.waitForTimeout(300);
  await expect(page.locator(".toast-region")).not.toContainText(OLD_SENTENCE);
});

test("elsewhere the server's own 401 keeps its old sentence and raises no such notice", async ({ page }) => {
  // The development person did not sign in at the edge.
  expect(
    await page.evaluate(() => (window as any).terminalManager.edgeSignIn),
  ).toBe(false);
  await page.route((url) => url.pathname === "/api/terminals", answerPlain401);
  await ask(page, "/api/terminals");
  await page.waitForTimeout(700);
  await expect(notices(page)).toHaveCount(0);
  await reportRefusal(page, 401);
  await expect(page.locator(".toast-region")).toContainText(OLD_SENTENCE);
  await expect(notices(page)).toHaveCount(0);
});
