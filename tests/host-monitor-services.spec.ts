import type { Locator, Page } from "@playwright/test";
import { test, expect, resetAppState, resizeWindow, waitForTerminal } from "./fixtures";

// The services that the host defines, in the Monitor: the list on Overview, the detail
// of one with its address, and the way from a button over the preview to the result
// (docs/plans/2026-12-25-host-monitor-services-design.md, part 5). The server's answers are given
// here, so the instance under test needs no such part and nothing is started or stopped. Every
// case counts the requests that would act on a service. The view itself has unit tests
// (web/host-monitor-view.test.js), and so have its words (web/host-services.test.js).

const BASE_URL = process.env.PW_BASE_URL || "http://localhost:4174";
const GIB = 1024 ** 3;
// Short, so that a pause is seen soon.
const INTERVAL_MS = 500;
const NAME = "embed-small";
const LOOK_ID = "0d4e8a7b1c2f4356a9b8c7d6e5f40312";

type Verb = "start" | "stop" | "restart";
type Told = { state: string; sinceMs: number | null; reason: string | null; source: string | null; confirmedAtMs: number | null };
type Operation = { id: string; verb: Verb; state: "going" | "done" | "failed"; beganAtMs: number; endedAtMs: number | null; reason: string | null };
type Service = {
  name: string;
  revision: string;
  engine: string | null;
  model: string | null;
  cards: number[];
  container: string | null;
  states: { definition: Told; instance: Told; model: Told; intake: Told };
  operations: Operation[];
  deciding: boolean;
  look: string[];
  asked: { verb: Verb; sinceMs: number } | null;
};
type Ground = { id: string; met: boolean | null; source: string; seenAtMs: number | null; cards: number[]; text: string | null };
type Decision = {
  would: "begin" | "nothing" | "refuse";
  grounds: Ground[];
  effect: { cards: number[]; endsRequests: number | null; usualMs: number | null };
};
type Paused = {
  switchSinceMs: number | null;
  fileSinceMs: number | null;
  fileEndedMs: number | null;
  switchEndedMs: number | null;
  file: "absent" | "present";
  stillOpen: string[];
  cardsStopped: boolean;
};

const told = (state: string, overrides: Partial<Told> = {}): Told => ({
  state, sinceMs: Date.now() - 60_000, reason: null, source: "unit", confirmedAtMs: Date.now(), ...overrides,
});
const notTold = () => told("unknown", { sinceMs: null, source: null, confirmedAtMs: null });
const off = (): Service["states"] => ({
  definition: told("should-be-off"), instance: told("ended", { sinceMs: null, reason: "never-started" }), model: told("not-loaded"), intake: notTold(),
});
const on = (): Service["states"] => ({ definition: told("should-run"), instance: told("running"), model: told("ready"), intake: told("on") });
const exampleService = (name = NAME, overrides: Partial<Service> = {}): Service => ({
  name, revision: "9f2c41d07ab3", engine: "vLLM", model: "example-org/example-embedding-model-with-a-long-name", cards: [1], container: null, states: off(),
  operations: [], deciding: false, look: [], asked: null, ...overrides,
});
const exampleFive = () => [
  exampleService("chat-large", { cards: [0], states: on() }),
  exampleService("chat-next", { cards: [0, 1] }),
  exampleService("chat-old", { states: { ...off(), definition: told("taken-out") } }),
  exampleService(),
  exampleService("rerank-small", {
    states: { ...off(), definition: told("should-run"), instance: told("ended", { reason: "host-restarted" }) }, look: ["should-run"],
  }),
];
const operation = (state: Operation["state"], overrides: Partial<Operation> = {}): Operation => ({
  id: LOOK_ID, verb: "start", state, beganAtMs: Date.now() - 1000, endedAtMs: state === "going" ? null : Date.now(), reason: null, ...overrides,
});
const starting = () => exampleService(NAME, { states: { ...on(), instance: told("starting"), model: told("loading") }, operations: [operation("going")] });
const ready = () => exampleService(NAME, { states: on(), operations: [operation("done")] });

const ground = (id: string, overrides: Partial<Ground> = {}): Ground => ({
  id, met: true, source: "unit", seenAtMs: Date.now(), cards: [], text: null, ...overrides,
});
const decision = (would: Decision["would"], grounds: Ground[] = []): Decision => ({
  would, grounds, effect: { cards: would === "begin" ? [1] : [], endsRequests: null, usualMs: would === "begin" ? 45_000 : null },
});
const begins = () =>
  decision("begin", [
    ground("definition", { source: "definition" }), ground("not-running"), ground("no-operation", { source: "record" }),
    ground("cards-note", { source: "note" }), ground("cards-taken-for-it", { source: "helper", cards: [1] }), ground("cards-idle", { source: "driver", cards: [1] }),
  ]);
const notLookedAt = () => ground("cards-idle", { met: null, source: "driver", seenAtMs: null, cards: [1] });

const surface = (page: Page) => page.locator("#monitor-panel");
const tab = (page: Page, name: string) =>
  surface(page).getByRole("tablist", { name: "Monitor", exact: true }).getByRole("tab", { name, exact: true });
const part = (page: Page) => surface(page).locator(".host-monitor-production");
const rows = (page: Page) => surface(page).locator(".host-monitor-defined");
const nameOf = (page: Page, name: string) => part(page).getByRole("button", { name, exact: true });
const detail = (page: Page) => surface(page).locator(".host-monitor-detail");
const title = (page: Page) => detail(page).getByRole("heading", { level: 3 });
const actions = (page: Page) => detail(page).locator('[data-section="service-actions"]');
const heading = (page: Page) => actions(page).getByRole("heading", { level: 4 });
const verbs = (page: Page) => actions(page).locator(".host-monitor-press-verb:visible");
const verb = (page: Page, label: string) => actions(page).getByRole("button", { name: label, exact: true });
const line = (page: Page) => actions(page).locator(".host-monitor-press-line");
const grounds = (page: Page) => actions(page).locator(".host-monitor-ground:visible");
const acting = (page: Page) => actions(page).locator(".host-monitor-press-act");
const cancel = (page: Page) => actions(page).getByRole("button", { name: "Cancel", exact: true });
const lookAgain = (page: Page) => actions(page).getByRole("button", { name: "Look again", exact: true });
// Out of the detail: "Close" where it stands beside the list, "Back" where it covers that.
const wayOut = (page: Page) => detail(page).getByRole("button", { name: /^(Back|Close)$/ }).last();
const addressOf = (page: Page) => Object.fromEntries(new URL(page.url()).searchParams);

const WAYS = [
  { name: "at desktop width, by mouse", isPhone: false, byKeys: false },
  { name: "at desktop width, by keyboard", isPhone: false, byKeys: true },
  { name: "at 320 pixels, by finger", isPhone: true, byKeys: false },
  { name: "at 320 pixels, by keyboard", isPhone: true, byKeys: true },
];

test.describe("the services that the host defines", () => {
  let services: Service[] = [];
  let may: { act: boolean; whyNot: null | "mode" | "role" } = { act: true, whyNot: null };
  let paused: Paused | null = null;
  let start: Decision = begins();
  // The answer to an action, and what is waited for before it and before the next answer about
  // the service are given.
  let answered: () => { status: number; json: unknown } = () => ({ status: 500, json: {} });
  let actHeld: Promise<void> | null = null;
  let serviceHeld: Promise<void> | null = null;
  let looks: unknown[] = [];
  let acts: unknown[] = [];
  let headers: (string | undefined)[] = [];
  // How many actions the case has to send; none unless it says so.
  let wantedActs = 0;

  const isHeldByFile = () => paused?.file === "present";
  const base = () => ({
    atMs: Date.now(), mode: "act", state: isHeldByFile() ? "paused" : "ok", code: null, failingSinceMs: null, toldAtMs: isHeldByFile() ? null : Date.now(), may,
  });
  const serviceNamed = (name: string | null) => services.find((each) => each.name === name) ?? null;
  const gate = () => {
    let release = () => {};
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    return { held, release: () => release() };
  };

  test.beforeEach(async ({ page }) => {
    services = exampleFive();
    may = { act: true, whyNot: null };
    paused = null;
    start = begins();
    answered = () => ({ status: 200, json: { result: "begun", repeated: false, service: starting() } });
    actHeld = null;
    serviceHeld = null;
    looks = [];
    acts = [];
    headers = [];
    wantedActs = 0;

    // Whatever else the Monitor asks for is not there.
    await page.route(
      (url) => url.pathname.startsWith("/api/host/"),
      (route) => route.fulfill({ status: 404, json: { error: "Not found" } }),
    );
    await page.route(
      (url) => url.pathname === "/api/host/summary",
      (route) => {
        const rests = paused !== null;
        const figures = { memoryTotalBytes: 48 * GIB, powerLimitW: 600, tempLimitC: 90 };
        const now = { utilPercent: 0, memoryUsedBytes: 0.5 * GIB, powerW: 50, tempC: 35 };
        return route.fulfill({
          json: {
            enabled: true, provider: "nvidia-smi", quiet: rests, quietState: rests ? "on" : "off", quietSinceMs: rests ? Date.now() : null,
            intervalMs: INTERVAL_MS, atMs: Date.now(), stale: false, error: null,
            gpus: [0, 1].map((index) => ({ index, name: "Example GPU 48GB", ...now, ...figures })),
            totals: {
              count: 2, utilPercent: 0, busyCount: 0, memoryUsedBytes: GIB, memoryTotalBytes: 96 * GIB, powerW: 100, powerLimitW: 1200, hottestC: 35, hottestIndex: 0,
            },
            host: { cpuPercent: 4, memoryUsedBytes: 20 * GIB, memoryTotalBytes: 128 * GIB, load1: 1.5 },
            holders: rests ? null : { atMs: Date.now(), list: [] },
            services: { state: isHeldByFile() ? "paused" : "ok", atMs: Date.now(), defined: services.length, ready: 1, needLook: 1 },
            mayQuiet: false,
            ...(paused === null ? {} : { paused }),
          },
        });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/services",
      (route) => route.fulfill({ json: { ...base(), list: isHeldByFile() ? null : services } }),
    );
    await page.route(
      (url) => url.pathname === "/api/host/service",
      async (route) => {
        if (serviceHeld) await serviceHeld;
        const name = new URL(route.request().url()).searchParams.get("name");
        await route.fulfill({ json: { ...base(), service: isHeldByFile() ? null : serviceNamed(name), trail: [], trailCut: false } });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/services/preview",
      (route) => {
        const body = route.request().postDataJSON() as { name: string };
        looks.push(body);
        headers.push(route.request().headers()["x-deckterm-request"]);
        return route.fulfill({
          json: {
            mode: "act", name: body.name, atMs: Date.now(), id: LOOK_ID, validForMs: 60_000, service: serviceNamed(body.name),
            decisions: { start, stop: decision("nothing"), restart: decision("nothing") },
          },
        });
      },
    );
    await page.route(
      (url) => url.pathname === "/api/host/services/act",
      async (route) => {
        acts.push(route.request().postDataJSON());
        headers.push(route.request().headers()["x-deckterm-request"]);
        if (actHeld) await actHeld;
        await route.fulfill(answered());
      },
    );
  });

  test.afterEach(() => {
    expect(acts).toEqual(Array.from({ length: wantedActs }, () => ({ name: NAME, verb: "start", preview: LOOK_ID })));
    // The page's own client marks what is no reading.
    expect(headers.every(Boolean)).toBe(true);
  });

  const open = async (page: Page, query = "?monitor=overview") => {
    await resetAppState(page, new URL(query, BASE_URL).toString());
    await waitForTerminal(page);
    await expect(surface(page)).toBeVisible();
  };

  for (const { name, isPhone, byKeys } of WAYS) {
    test.describe(name, () => {
      if (isPhone) test.use({ viewport: { width: 320, height: 844 }, hasTouch: true, isMobile: true, deviceScaleFactor: 1 });

      test.beforeEach(async ({ page }) => {
        if (!isPhone) await resizeWindow(page, 1920, 900);
      });

      const press = async (target: Locator) => {
        if (byKeys) {
          // A click waits for a button that is still off, a key does not.
          await expect(target).toBeEnabled();
          await target.press("Enter");
        } else if (isPhone) await target.tap();
        else await target.click();
      };
      const openDetail = async (page: Page) => {
        await open(page);
        await press(nameOf(page, NAME));
        await expect(title(page)).toHaveText(NAME);
      };
      const openPreview = async (page: Page) => {
        await openDetail(page);
        await press(verb(page, "Start…"));
        await expect(heading(page)).toHaveText(`What a start of ${NAME} would do`);
      };
      // Nothing scrolls sideways, and nothing stands out of the screen.
      const expectInside = async (page: Page, parts: string) => {
        const view = surface(page).locator(".host-monitor-view");
        expect(await view.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThan(2);
        const room = (await view.boundingBox())!;
        const edges = await surface(page)
          .locator(parts)
          .evaluateAll((els) => els.map((el) => el.getBoundingClientRect()).filter(({ width }) => width > 0).map(({ left, right }) => ({ left, right })));
        expect(edges.length).toBeGreaterThan(0);
        expect(Math.min(...edges.map(({ left }) => left))).toBeGreaterThanOrEqual(room.x - 1);
        expect(Math.max(...edges.map(({ right }) => right))).toBeLessThanOrEqual(room.x + room.width + 1);
      };

      test("the list with none, one and five services", async ({ page }) => {
        services = [];
        await open(page);
        await expect(part(page)).toContainText("Nothing is defined to run here yet");
        await expect(rows(page)).toHaveCount(0);
        // They are asked for at once when the tab is shown again.
        for (const list of [[exampleService()], exampleFive()]) {
          services = list;
          await tab(page, "Server").click();
          await tab(page, "Overview").click();
          await expect(rows(page)).toHaveCount(list.length);
          await expect(part(page)).toContainText("Told by the host at ");
          await expectInside(page, ".host-monitor-defined, .host-monitor-defined > *");
        }
        const needs = rows(page).filter({ hasText: "rerank-small" }).locator('[data-part="look"]');
        await expect(needs).toContainText("Should run, but does not");
        // Nothing in the list acts: only names and cards are buttons.
        await expect(part(page).getByRole("button")).toHaveCount(5 + 6);
        if (isPhone) {
          // A card per service, the four states below each other.
          const tops = await rows(page).first().locator(".host-monitor-defined-state-text").evaluateAll((els) => els.map((el) => el.getBoundingClientRect().top));
          expect(tops.length).toBe(4);
          tops.slice(1).forEach((top, place) => expect(top).toBeGreaterThan(tops[place]));
        }
      });

      test("a detail has its address, and a reload shows it again without a look at the host", async ({ page }) => {
        await openDetail(page);
        const address = { monitor: "service", service: NAME, from: "overview" };
        await expect.poll(() => addressOf(page)).toMatchObject(address);
        await expect(detail(page).getByRole("heading", { level: 4 })).toHaveText(["State", "What can be done", "What it is", "What was done"]);
        await expect(verbs(page)).toHaveText(["Start…"]);
        await expectInside(page, ".host-monitor-detail-section, .host-monitor-detail-fact > *, .host-monitor-press-verb");
        await press(verb(page, "Start…"));
        await expect(acting(page)).toBeVisible();
        await page.reload();
        await waitForTerminal(page);
        await expect(title(page)).toHaveText(NAME);
        await expect(verbs(page)).toHaveText(["Start…"]);
        await expect(acting(page)).toBeHidden();
        expect(looks.length).toBe(1);
        await press(wayOut(page));
        await expect(nameOf(page, NAME)).toBeVisible();
        await expect.poll(() => addressOf(page).monitor).toBe("overview");
      });

      test("the line on top says how many are ready and leads to the list, and so does the address of the tab that they had", async ({ page }) => {
        await open(page);
        const way = surface(page).locator(".host-monitor-line-services");
        await expect(way).toHaveText("Services: 1 of 5 ready");
        await press(way);
        await expect(part(page)).toBeFocused();
        await expect(part(page)).toBeInViewport();
        await tab(page, "Server").click();
        await press(way);
        await expect(tab(page, "Overview")).toHaveAttribute("aria-selected", "true");
        await expect(part(page)).toBeFocused();

        await open(page, "?monitor=services");
        await expect(tab(page, "Overview")).toHaveAttribute("aria-selected", "true");
        await expect(rows(page)).toHaveCount(5);
        await expect(part(page)).toBeInViewport();
        await expect.poll(() => addressOf(page)).toEqual({ monitor: "overview" });
      });

      test("a start, from the press to Ready", async ({ page }) => {
        wantedActs = 1;
        await openPreview(page);
        await expect(heading(page)).toBeFocused();
        await expect(grounds(page)).toHaveCount(6);
        await expect(acting(page)).toHaveText(`Start ${NAME} now`);
        await expectInside(page, ".host-monitor-press > *, .host-monitor-ground > *, .host-monitor-press-actions > *");
        const [last, act, back] = [await grounds(page).last().boundingBox(), await acting(page).boundingBox(), await cancel(page).boundingBox()];
        // Behind every ground, with "Cancel" above it and a gap between them.
        expect(back!.y).toBeGreaterThanOrEqual(last!.y + last!.height);
        expect(act!.y).toBeGreaterThan(back!.y + back!.height);
        if (isPhone) {
          expect(act!.height).toBeGreaterThanOrEqual(44);
          expect(back!.height).toBeGreaterThanOrEqual(44);
          expect(act!.width).toBeGreaterThanOrEqual((await line(page).evaluate((el) => el.parentElement!.clientWidth)) - 1);
        }
        const [deciding, reading] = [gate(), gate()];
        actHeld = deciding.held;
        serviceHeld = reading.held;
        await press(acting(page));
        await expect(line(page)).toHaveText("Asked for. The host is deciding.");
        await expect(acting(page)).toBeDisabled();
        deciding.release();
        await expect(line(page)).toHaveText("The host has begun it.");
        await expect(line(page)).toBeFocused();
        services = [ready()];
        reading.release();
        await expect(line(page)).toHaveText(/^It got ready at \d\d:\d\d:\d\d\.$/);
        await expect(verbs(page)).toHaveText(["Stop…", "Restart…"]);
        expect(looks).toEqual([{ name: NAME }]);
      });

      test("two presses on the acting button send one action", async ({ page }) => {
        wantedActs = 1;
        const deciding = gate();
        actHeld = deciding.held;
        await openPreview(page);
        if (byKeys) {
          await expect(acting(page)).toBeEnabled();
          await acting(page).focus();
          await page.keyboard.press("Enter");
          await page.keyboard.press("Enter");
        } else await acting(page).dblclick();
        await expect(line(page)).toHaveText("Asked for. The host is deciding.");
        deciding.release();
        await expect(line(page)).toHaveText("The host has begun it.");
        await page.waitForTimeout(300);
      });

      test("a key that is held from the first button, or a double click on it, only shows the preview", async ({ page }) => {
        await openDetail(page);
        if (byKeys) {
          await verb(page, "Start…").focus();
          await page.keyboard.down("Enter");
          await expect(acting(page)).toBeVisible();
          // Down again without an end between is the same key, still held.
          for (let i = 0; i < 5; i += 1) await page.keyboard.down("Enter");
          await expect(acting(page)).toBeEnabled();
          await acting(page).focus();
          for (let i = 0; i < 5; i += 1) await page.keyboard.down("Enter");
          await page.keyboard.up("Enter");
        } else await verb(page, "Start…").dblclick();
        await expect(acting(page)).toBeVisible();
        await page.waitForTimeout(300);
        expect(looks.length).toBe(1);
      });

      test("the host's helper refuses, and another look is offered", async ({ page }) => {
        wantedActs = 1;
        answered = () => ({ status: 409, json: { result: "refused", reason: "preview-changed", error: "Refused", decision: null } });
        await openPreview(page);
        await press(acting(page));
        await expect(line(page)).toHaveText("Refused: it is not any more what you looked at. Look again before you decide.");
        await expect(acting(page)).toBeHidden();
        await press(lookAgain(page));
        await expect(acting(page)).toBeVisible();
        expect(looks.length).toBe(2);
        await press(cancel(page));
        await expect(heading(page)).toHaveText("What can be done");
        await expect(verb(page, "Start…")).toBeFocused();
      });

      test("a measurement refuses it, and the cards were not looked at", async ({ page }) => {
        start = decision("refuse", [ground("not-running"), ground("cards-note", { met: false, source: "note", cards: [0] }), notLookedAt()]);
        await openPreview(page);
        await expect(actions(page)).toContainText("It would be refused. 1 of 3 conditions is not met, and 1 was not looked at:");
        await expect(actions(page)).toContainText("A measurement is on.");
        await expect(grounds(page).nth(1)).toContainText("Not met: GPU 0 is taken for a measurement.");
        await expect(grounds(page).nth(2)).toContainText("Not looked at: The cards were left alone on purpose.");
        await expect(acting(page)).toBeHidden();
        await expectInside(page, ".host-monitor-press > *, .host-monitor-ground > *");
        // Escape is "Cancel" and leaves the detail open.
        await page.keyboard.press("Escape");
        await expect(heading(page)).toHaveText("What can be done");
        await expect(title(page)).toHaveText(NAME);
      });

      test("a host without marks refuses every start, and says that this is no fault of the service", async ({ page }) => {
        const text = "no exclusive mark exists yet";
        start = decision("refuse", [ground("not-running"), ground("cards-taken-for-it", { met: null, source: "helper", cards: [1], text }), notLookedAt()]);
        await openPreview(page);
        await expect(actions(page).locator("strong:visible")).toHaveText("This server cannot start any service yet.");
        await expect(actions(page)).toContainText(`That is a state of the server and no fault of ${NAME}.`);
        await expect(grounds(page).nth(1)).toContainText(`The host says: ${text}`);
        await expect(acting(page)).toBeHidden();
      });

      test("an answer that got lost is not known, and what became of it is told later", async ({ page }) => {
        wantedActs = 1;
        const asked = exampleService(NAME, { asked: { verb: "start", sinceMs: Date.now() } });
        answered = () => ({ status: 202, json: { result: "not-known", service: asked } });
        await openPreview(page);
        const reading = gate();
        serviceHeld = reading.held;
        await press(acting(page));
        await expect(line(page)).toContainText("Whether it began is not known yet.");
        await expect(line(page)).toContainText("Do not press again.");
        await expect(verbs(page)).toHaveText(["Stop…"]);
        services = [starting()];
        reading.release();
        await expect(line(page)).toHaveText(/^It had begun, at \d\d:\d\d:\d\d\.$/);
      });

      test("an action whose detail was left is told once, with the way back", async ({ page }) => {
        wantedActs = 1;
        const deciding = gate();
        actHeld = deciding.held;
        await openPreview(page);
        await press(acting(page));
        await expect(line(page)).toHaveText("Asked for. The host is deciding.");
        await press(wayOut(page));
        await expect(nameOf(page, NAME)).toBeVisible();
        services = [starting()];
        deciding.release();
        const notice = page.locator(".toast").filter({ hasText: `${NAME}: start asked for, the host has begun it` });
        await expect(notice).toHaveCount(1);
        await press(notice.getByRole("button", { name: "Show", exact: true }));
        await expect(title(page)).toHaveText(NAME);
        await expect(verbs(page)).toHaveText(["Stop…"]);
      });

      test("who may only look sees the state and one sentence, and no button", async ({ page }) => {
        may = { act: false, whyNot: "role" };
        await openDetail(page);
        await expect(actions(page)).toContainText("You can see the services here. Only an owner or administrator who signed in can start or stop them.");
        await expect(actions(page).locator("button:visible")).toHaveCount(0);
      });

      test("a pause by the file closes an open preview, and the list has its one sentence", async ({ page }) => {
        await openPreview(page);
        await expect(acting(page)).toBeVisible();
        paused = { switchSinceMs: null, fileSinceMs: Date.now(), fileEndedMs: null, switchEndedMs: null, file: "present", stillOpen: [], cardsStopped: true };
        await expect(actions(page)).toContainText("The host pauses DeckTerm.");
        await expect(actions(page).locator("button:visible")).toHaveCount(0);
        await press(wayOut(page));
        await expect(part(page)).toContainText("The services are not read while the host pauses.");
        await expect(rows(page)).toHaveCount(0);
      });

      test("a pause by the switch leaves the list, without a button that asks the host", async ({ page }) => {
        paused = { switchSinceMs: Date.now(), fileSinceMs: null, fileEndedMs: null, switchEndedMs: null, file: "absent", stillOpen: [], cardsStopped: true };
        await openDetail(page);
        await expect(actions(page)).toContainText("GPU sampling is paused on this page.");
        await expect(actions(page).locator("button:visible")).toHaveCount(0);
        await press(wayOut(page));
        await expect(rows(page)).toHaveCount(5);
        expect(looks).toEqual([]);
      });
    });
  }
});
