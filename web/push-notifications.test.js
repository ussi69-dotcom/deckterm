const { describe, expect, test } = require("bun:test");
const {
  base64UrlToUint8Array,
  subscriptionKeyMismatch,
  PushNotificationManager,
} = require("./push-notifications.js");

const publicKey = Buffer.alloc(65, 7).toString("base64url");

function response(body, ok = true) {
  return {
    ok,
    json: async () => body,
  };
}

// `existingKey`: the browser already holds a subscription made for this
// server key (bytes); `permission`: the notification permission at start;
// `subscribeFailures`: how many subscribe() calls reject first; `conflict`:
// the server answers that the subscription is another account's; `onDelete`:
// answers the DELETE instead of the harness.
// `onUnsubscribe`: answers the unsubscribe() of the existing subscription.
function createHarness({
  onUnsubscribe = null,
  postOk = true,
  conflict = false,
  onDelete = null,
  config = null,
  configStatus = 200,
  existingKey = null,
  permission = "default",
  subscribeFailures = 0,
} = {}) {
  const calls = [];
  let permissionRequests = 0;
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const subscription = {
    endpoint: "https://push.example.test/device",
    toJSON: () => ({
      endpoint: "https://push.example.test/device",
      expirationTime: null,
      keys: {
        p256dh: Buffer.alloc(65, 1).toString("base64url"),
        auth: Buffer.alloc(16, 2).toString("base64url"),
      },
    }),
    unsubscribe: async () => {
      unsubscribeCalls += 1;
      return true;
    },
  };
  let currentSubscription = existingKey
    ? {
        endpoint: "https://push.example.test/old-device",
        options: { applicationServerKey: Uint8Array.from(existingKey).buffer },
        toJSON: () => ({ endpoint: "https://push.example.test/old-device" }),
        unsubscribe: async () => {
          unsubscribeCalls += 1;
          if (onUnsubscribe) return onUnsubscribe();
          currentSubscription = null;
          return true;
        },
      }
    : null;
  const registration = {
    pushManager: {
      getSubscription: async () => currentSubscription,
      subscribe: async (options) => {
        subscribeCalls += 1;
        calls.push(["subscribe", options]);
        if (subscribeFailures > 0) {
          subscribeFailures -= 1;
          throw new Error("push service unreachable");
        }
        subscription.options = {
          applicationServerKey: options.applicationServerKey.buffer,
        };
        currentSubscription = subscription;
        return subscription;
      },
    },
    showNotification: async (...args) => calls.push(["show", ...args]),
  };
  class MockNotification {
    static permission = permission;
    static async requestPermission() {
      permissionRequests += 1;
      MockNotification.permission = "granted";
      return "granted";
    }
  }
  const fetchImpl = async (url, options = {}) => {
    calls.push([url, options.method || "GET", options.body || null]);
    if (options.method === "POST" && conflict) {
      return {
        ok: false,
        status: 409,
        json: async () => ({ error: "not yours", reason: "endpoint_conflict" }),
      };
    }
    if (options.method === "DELETE" && onDelete) return onDelete();
    if (options.method === "POST") {
      return response(postOk ? { ok: true } : { error: "save failed" }, postOk);
    }
    if (options.method === "DELETE") return response({ ok: true });
    if (configStatus !== 200) {
      return { ok: false, status: configStatus, json: async () => ({}) };
    }
    return response(config || { configured: true, publicKey });
  };
  const storage = new Map();
  const localStorage = {
    getItem: (key) => (storage.has(key) ? storage.get(key) : null),
    setItem: (key, value) => storage.set(key, String(value)),
    removeItem: (key) => storage.delete(key),
  };
  // A page load: a fresh manager on the same browser (registration,
  // permission and localStorage).
  const load = () =>
    new PushNotificationManager({
      windowRef: {
        Notification: MockNotification,
        PushManager: class {},
        localStorage,
      },
      navigatorRef: {
        serviceWorker: { register: async () => registration },
      },
      fetchImpl,
    });
  const manager = load();
  return {
    manager,
    load,
    storage,
    calls,
    subscription,
    get permissionRequests() {
      return permissionRequests;
    },
    get subscribeCalls() {
      return subscribeCalls;
    },
    get unsubscribeCalls() {
      return unsubscribeCalls;
    },
  };
}

describe("PushNotificationManager", () => {
  test("converts the VAPID public key to browser bytes", () => {
    expect(base64UrlToUint8Array(publicKey)).toEqual(
      Uint8Array.from(Buffer.alloc(65, 7)),
    );
  });

  test("requests permission only during enable and persists the device subscription", async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    expect(harness.permissionRequests).toBe(0);
    expect(harness.manager.getStatus().state).toBe("ready");

    expect(await harness.manager.enable()).toBe(true);
    expect(harness.permissionRequests).toBe(1);
    expect(harness.subscribeCalls).toBe(1);
    expect(harness.manager.getStatus().enabled).toBe(true);
    const post = harness.calls.find(
      (call) => call[0] === "/api/notifications/push" && call[1] === "POST",
    );
    expect(post).toBeDefined();
    expect(JSON.parse(post[2]).subscription.endpoint).toBe(
      harness.subscription.endpoint,
    );
  });

  test("a subscription made for an earlier server key is renewed at start without a prompt", async () => {
    // The VAPID key pair was rotated: the push service would refuse every
    // push for the old subscription while the page showed "enabled".
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 9),
      permission: "granted",
    });
    await harness.manager.initialize();
    const deleted = harness.calls.find((call) => call[1] === "DELETE");
    expect(JSON.parse(deleted[2]).endpoint).toBe(
      "https://push.example.test/old-device",
    );
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.subscribeCalls).toBe(1);
    const subscribe = harness.calls.find((call) => call[0] === "subscribe");
    expect(subscribe[1].applicationServerKey).toEqual(
      base64UrlToUint8Array(publicKey),
    );
    const post = harness.calls.find((call) => call[1] === "POST");
    expect(JSON.parse(post[2]).subscription.endpoint).toBe(
      harness.subscription.endpoint,
    );
    expect(harness.permissionRequests).toBe(0);
    expect(harness.manager.getStatus().state).toBe("enabled");
  });

  test("a renewal that fails is retried on the next page load", async () => {
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 9),
      permission: "granted",
      subscribeFailures: 1,
    });
    await harness.manager.initialize();
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.manager.getStatus().state).toBe("ready");
    expect(harness.storage.get("deckterm.push.renewPending")).toBe("1");

    const next = harness.load();
    await next.initialize();
    expect(harness.subscribeCalls).toBe(2);
    expect(harness.permissionRequests).toBe(0);
    expect(next.getStatus().state).toBe("enabled");
    expect(harness.storage.has("deckterm.push.renewPending")).toBe(false);

    // Renewed: a later load changes nothing.
    await harness.load().initialize();
    expect(harness.subscribeCalls).toBe(2);
  });

  test("without a pending renewal a page load never subscribes on its own", async () => {
    const harness = createHarness({ permission: "granted" });
    await harness.manager.initialize();
    expect(harness.subscribeCalls).toBe(0);
    expect(harness.manager.getStatus().state).toBe("ready");
  });

  test("an old-key subscription without granted permission is dropped and Enable is offered", async () => {
    const harness = createHarness({ existingKey: Buffer.alloc(65, 9) });
    await harness.manager.initialize();
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.subscribeCalls).toBe(0);
    expect(harness.permissionRequests).toBe(0);
    expect(harness.manager.getStatus().state).toBe("ready");

    expect(await harness.manager.enable()).toBe(true);
    expect(harness.subscribeCalls).toBe(1);
    expect(harness.manager.getStatus().state).toBe("enabled");
  });

  test("enable() replaces a subscription made for an earlier server key", async () => {
    const harness = createHarness({ existingKey: Buffer.alloc(65, 9) });
    expect(await harness.manager.enable()).toBe(true);
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.subscribeCalls).toBe(1);
    expect(harness.manager.getStatus().enabled).toBe(true);
  });

  test("a subscription made for the current key is kept and re-saved", async () => {
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 7),
      permission: "granted",
    });
    await harness.manager.initialize();
    expect(harness.calls.some((call) => call[1] === "DELETE")).toBe(false);
    expect(harness.unsubscribeCalls).toBe(0);
    expect(harness.subscribeCalls).toBe(0);
    expect(harness.calls.some((call) => call[1] === "POST")).toBe(true);
    expect(harness.manager.getStatus().state).toBe("enabled");
  });

  test("subscriptionKeyMismatch is false when the browser does not report the key", () => {
    expect(subscriptionKeyMismatch({ endpoint: "x" }, publicKey)).toBe(false);
    expect(
      subscriptionKeyMismatch(
        { options: { applicationServerKey: null } },
        publicKey,
      ),
    ).toBe(false);
    expect(
      subscriptionKeyMismatch(
        {
          options: {
            applicationServerKey: Uint8Array.from(Buffer.alloc(65, 7)).buffer,
          },
        },
        publicKey,
      ),
    ).toBe(false);
  });

  test("deletes the server row before unsubscribing locally", async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    await harness.manager.enable();
    harness.calls.length = 0;

    expect(await harness.manager.disable()).toBe(true);
    expect(harness.calls[0][1]).toBe("DELETE");
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.manager.getStatus().enabled).toBe(false);
  });

  test("rolls back a newly-created browser subscription when server persistence fails", async () => {
    const harness = createHarness({ postOk: false });
    await harness.manager.initialize();
    expect(await harness.manager.enable()).toBe(false);
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.manager.hasActiveSubscription()).toBe(false);
    expect(harness.manager.getStatus().state).toBe("error");
  });

  test("a subscription of another account is given up at start: off, without an error, ready to be switched on", async () => {
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 7),
      permission: "granted",
      conflict: true,
    });
    const status = await harness.manager.initialize();
    expect(harness.unsubscribeCalls).toBe(1);
    // The other account's row is not this person's to delete.
    expect(harness.calls.some((call) => call[1] === "DELETE")).toBe(false);
    expect(status).toMatchObject({ state: "ready", enabled: false, busy: false });
    expect(status.description).not.toContain("not yours");
    expect(harness.manager.hasActiveSubscription()).toBe(false);
    // Nothing subscribes this person without a press, now or on the next load.
    expect(harness.storage.has("deckterm.push.renewPending")).toBe(false);
    expect((await harness.load().initialize()).state).toBe("ready");
    expect(harness.subscribeCalls).toBe(0);
  });

  test("a subscription of another account that the browser does not give up is shown as an error, not as off", async () => {
    for (const onUnsubscribe of [
      async () => false,
      async () => {
        throw new Error("push service away");
      },
    ]) {
      const harness = createHarness({
        existingKey: Buffer.alloc(65, 7),
        permission: "granted",
        conflict: true,
        onUnsubscribe,
      });
      harness.storage.set("deckterm.push.renewPending", "1");
      const status = await harness.manager.initialize();
      expect(harness.unsubscribeCalls).toBe(1);
      expect(status).toMatchObject({ state: "error", enabled: true, description: "not yours" });
      expect(harness.manager.hasActiveSubscription()).toBe(true);
      expect(harness.storage.get("deckterm.push.renewPending")).toBe("1");
      // The next page load tries again.
      await harness.load().initialize();
      expect(harness.unsubscribeCalls).toBe(2);
    }
  });

  test("any other refused save at start keeps the subscription and says so", async () => {
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 7),
      permission: "granted",
      postOk: false,
    });
    const status = await harness.manager.initialize();
    expect(harness.unsubscribeCalls).toBe(0);
    expect(status).toMatchObject({ state: "error", enabled: true, description: "save failed" });
  });

  test("signing out switches push off on this device, and it stays off until a press", async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    await harness.manager.enable();
    harness.calls.length = 0;
    await harness.manager.disableForSignOut();
    expect(harness.calls.map((call) => call[1])).toEqual(["DELETE"]);
    expect(harness.unsubscribeCalls).toBe(1);
    expect(harness.manager.hasActiveSubscription()).toBe(false);
    expect(harness.storage.has("deckterm.push.renewPending")).toBe(false);
  });

  test("a renewal still owed is forgotten at sign-out", async () => {
    const harness = createHarness({
      existingKey: Buffer.alloc(65, 9),
      permission: "granted",
      subscribeFailures: 1,
    });
    await harness.manager.initialize();
    expect(harness.storage.get("deckterm.push.renewPending")).toBe("1");
    await harness.manager.disableForSignOut();
    expect(harness.storage.has("deckterm.push.renewPending")).toBe(false);
    expect((await harness.load().initialize()).state).toBe("ready");
    expect(harness.subscribeCalls).toBe(1);
  });

  test("a server that does not answer, or refuses, never holds the sign-out", async () => {
    for (const onDelete of [
      () => new Promise(() => {}),
      () => Promise.reject(new Error("offline")),
      () => response({}, false),
    ]) {
      const harness = createHarness({ onDelete });
      await harness.manager.initialize();
      await harness.manager.enable();
      const started = Date.now();
      await harness.manager.disableForSignOut(20);
      expect(Date.now() - started).toBeLessThan(1000);
      expect(harness.storage.has("deckterm.push.renewPending")).toBe(false);
    }
  });

  test("switching push off for a sign-out never rejects, whatever fails inside", async () => {
    const fail = () => {
      throw new Error("broken");
    };
    const names = Object.getOwnPropertyNames(PushNotificationManager.prototype).filter(
      (name) => !["constructor", "disableForSignOut"].includes(name),
    );
    expect(names).toContain("disable");
    const broken = createHarness().manager;
    for (const name of names) broken[name] = fail;
    expect(await broken.disableForSignOut(20)).toBeUndefined();
    // Each one alone, so that the later ones are reached too.
    for (const name of names) {
      const { manager } = createHarness();
      await manager.initialize();
      manager[name] = fail;
      expect(await manager.disableForSignOut(20)).toBeUndefined();
    }
    const listener = createHarness().manager;
    listener.onChange = fail;
    expect(await listener.disableForSignOut(20)).toBeUndefined();
  });

  test("signing out asks nothing where push cannot be used", async () => {
    const off = createHarness({ config: { configured: false, publicKey: null } });
    await off.manager.initialize();
    off.calls.length = 0;
    await off.manager.disableForSignOut();
    expect(off.calls).toEqual([]);
    const bare = new PushNotificationManager({ windowRef: {}, navigatorRef: {}, fetchImpl: async () => response({}) });
    await bare.disableForSignOut();
    expect(bare.getStatus().supported).toBe(false);
  });

  // The page's sign-out (web/app.js), with the server's answer to the logout.
  async function signOutPage(answer, pushOff = null) {
    const { COMPOSE_HISTORY_STORAGE_KEY } = require("./compose-sheet.js");
    const { SETTINGS_CACHE_STORAGE_KEY } = require("./settings-store.js");
    const { PALETTE_MRU_KEY } = require("./palette-providers.js");
    const { TAB_ORDER_STORAGE_KEY } = require("./toolbar-layout.js");
    const app = await Bun.file(new URL("./app.js", import.meta.url)).text();
    const start = app.indexOf("  async signOut() {");
    const source = app.slice(start, app.indexOf("\n  signOutDestination(", start));
    const steps = [];
    const area = (initial) => {
      const map = new Map(Object.entries(initial));
      return { map, removeItem: (key) => map.delete(key) };
    };
    const localStorage = area({
      "deckterm.settings.cache.v1": "{}",
      "deckterm-palette-mru": "{}",
      "deckterm-saved-commands": "[]",
      "deckterm-tab-order": "[]",
    });
    const sessionStorage = area({ "deckterm.compose.history.v1": "{}" });
    const page = new Function("fetch", "window", `return new (class {\n${source}\n})();`)(
      async (url) => {
        steps.push(url);
        return answer;
      },
      {
        location: { assign: (to) => steps.push(to) },
        localStorage,
        sessionStorage,
        ComposeSheet: { COMPOSE_HISTORY_STORAGE_KEY },
        SettingsStore: { SETTINGS_CACHE_STORAGE_KEY },
        PaletteProviders: { PALETTE_MRU_KEY },
        ToolbarLayout: { TAB_ORDER_STORAGE_KEY },
      },
    );
    page.pushNotifications = {
      disableForSignOut: pushOff || (async () => {
        await Bun.sleep(1);
        steps.push("push off");
      }),
    };
    page.sessionRegistry = { clear: () => steps.push("registry cleared") };
    page.notify = () => steps.push("notice");
    page.signOutDestination = (to) => to || "/auth/signed-out";
    await page.signOut();
    return { steps, local: [...localStorage.map.keys()], session: [...sessionStorage.map.keys()] };
  }

  test("the page's sign-out switches push off first and forgets the person's things in the browser", async () => {
    for (const answer of [
      { ok: true, status: 200, json: async () => ({ redirect: "/auth/signed-out" }) },
      { ok: false, status: 401, json: async () => ({}) },
    ]) {
      const { steps, local, session } = await signOutPage(answer);
      expect(steps).toEqual(["push off", "/api/auth/logout", "registry cleared", "/auth/signed-out"]);
      expect(session).toEqual([]);
      // Kept: the only copy of what is not in the person's settings yet.
      expect(local).toEqual(["deckterm-saved-commands"]);
    }
  });

  test("a failure to switch push off does not stop the sign-out", async () => {
    for (const pushOff of [
      () => {
        throw new Error("broken");
      },
      () => Promise.reject(new Error("broken")),
    ]) {
      const { steps } = await signOutPage({ ok: true, status: 200, json: async () => ({}) }, pushOff);
      expect(steps).toEqual(["/api/auth/logout", "registry cleared", "/auth/signed-out"]);
    }
  });

  test("a sign-out that did not work forgets nothing", async () => {
    const { steps, local, session } = await signOutPage({ ok: false, status: 503 });
    expect(steps).toEqual(["push off", "/api/auth/logout", "notice"]);
    expect(session).toHaveLength(1);
    expect(local).toHaveLength(4);
  });

  test("an account without push rights is unavailable without touching the service worker", async () => {
    const harness = createHarness({
      config: { configured: false, publicKey: null, available: false },
    });
    const status = await harness.manager.initialize();
    expect(status.state).toBe("unavailable");
    expect(status.description).toBe(
      "Push notifications are not available for this account.",
    );
    expect(harness.calls.map((call) => call[0])).toEqual([
      "/api/notifications/push",
    ]);
  });

  test("a refused configuration (403) is unavailable for this account, not an error", async () => {
    const harness = createHarness({ configStatus: 403 });
    const status = await harness.manager.initialize();
    expect(status.state).toBe("unavailable");
    expect(status.description).toBe(
      "Push notifications are not available for this account.",
    );
    expect(harness.calls.map((call) => call[0])).toEqual([
      "/api/notifications/push",
    ]);
    // Any other failure stays an error the person can try again.
    const broken = createHarness({ configStatus: 500 });
    expect((await broken.manager.initialize()).state).toBe("error");
  });

  test("suppresses page-level fallback when this device has a push subscription", async () => {
    const harness = createHarness();
    await harness.manager.initialize();
    await harness.manager.enable();
    expect(
      await harness.manager.showLocalFallback("Command finished", {
        body: "done",
      }),
    ).toBe(false);
    expect(harness.calls.some((call) => call[0] === "show")).toBe(false);
  });
});

describe("push service worker", () => {
  test("shows a visible generic notification and focuses an existing DeckTerm window", async () => {
    const handlers = new Map();
    const shown = [];
    let focused = 0;
    const selfRef = {
      location: { origin: "https://deckterm.example.test" },
      addEventListener: (type, handler) => handlers.set(type, handler),
      registration: {
        showNotification: async (...args) => shown.push(args),
      },
      clients: {
        matchAll: async () => [
          {
            url: "https://deckterm.example.test/",
            focus: async () => {
              focused += 1;
            },
            navigate: async () => {},
          },
        ],
        openWindow: async () => {},
      },
    };
    const source = await Bun.file(
      new URL("./service-worker.js", import.meta.url),
    ).text();
    new Function("self", "URL", source)(selfRef, URL);

    let pushPromise;
    handlers.get("push")({
      data: {
        json: () => ({
          title: "DeckTerm",
          body: "Agent turn finished",
          data: { url: "/" },
        }),
      },
      waitUntil: (promise) => {
        pushPromise = promise;
      },
    });
    await pushPromise;
    expect(shown[0][0]).toBe("DeckTerm");
    expect(shown[0][1].body).toBe("Agent turn finished");
    expect(shown[0][1].silent).toBe(false);

    let clickPromise;
    handlers.get("notificationclick")({
      notification: { close: () => {}, data: { url: "/" } },
      waitUntil: (promise) => {
        clickPromise = promise;
      },
    });
    await clickPromise;
    expect(focused).toBe(1);
  });

  function loadWorker({ clients }) {
    const handlers = new Map();
    const shown = [];
    const opened = [];
    const selfRef = {
      location: { origin: "https://deckterm.example.test" },
      addEventListener: (type, handler) => handlers.set(type, handler),
      registration: {
        showNotification: async (...args) => shown.push(args),
      },
      clients: {
        matchAll: async () => clients,
        openWindow: async (url) => {
          opened.push(url);
        },
      },
    };
    return Bun.file(new URL("./service-worker.js", import.meta.url))
      .text()
      .then((source) => {
        new Function("self", "URL", source)(selfRef, URL);
        return { handlers, shown, opened };
      });
  }

  async function click(handlers, url) {
    let clickPromise;
    handlers.get("notificationclick")({
      notification: { close: () => {}, data: { url } },
      waitUntil: (promise) => {
        clickPromise = promise;
      },
    });
    await clickPromise;
  }

  const SESSION = "4b6f3c1e-8f2a-4d6b-9c1e-2a3b4c5d6e7f";

  test("a session deep link is posted to an open window instead of navigating", async () => {
    const messages = [];
    const navigations = [];
    let focused = 0;
    const { handlers } = await loadWorker({
      clients: [
        {
          url: "https://deckterm.example.test/",
          focus: async () => {
            focused += 1;
          },
          navigate: async (url) => navigations.push(url),
          postMessage: (message) => messages.push(message),
        },
      ],
    });
    await click(handlers, `/?session=${SESSION}`);
    expect(focused).toBe(1);
    expect(messages).toEqual([
      { type: "deckterm-open-session", terminalId: SESSION },
    ]);
    expect(navigations).toEqual([]);
  });

  test("with no window open the deep link opens in a new window", async () => {
    const { handlers, opened } = await loadWorker({ clients: [] });
    await click(handlers, `/?session=${SESSION}`);
    expect(opened).toEqual([
      `https://deckterm.example.test/?session=${SESSION}`,
    ]);
  });

  const ORIGIN = "https://deckterm.example.test";

  test("only a same-origin URL is accepted, stored as an absolute URL", async () => {
    const { handlers, shown, opened } = await loadWorker({ clients: [] });
    for (const url of [
      "//evil.example/",
      "/\\evil.example/",
      "https://evil.example/",
      "javascript:alert(1)",
      42,
    ]) {
      let pushPromise;
      handlers.get("push")({
        data: { json: () => ({ data: { url } }) },
        waitUntil: (promise) => {
          pushPromise = promise;
        },
      });
      await pushPromise;
      await click(handlers, url);
    }
    for (const [, options] of shown) {
      expect(options.data.url).toBe(`${ORIGIN}/`);
    }
    expect(opened.length).toBe(5);
    expect(opened.every((url) => url === `${ORIGIN}/`)).toBe(true);
  });

  test("a path that normalizes to //host stays on the origin (push and click)", async () => {
    const tricky = [
      "/x/..//evil.example/",
      "/x/../\\evil.example/",
      "/%2e%2e//evil.example/",
      "/./x/../..//evil.example/?session=abc",
    ];
    const navigations = [];
    const { handlers, shown, opened } = await loadWorker({ clients: [] });
    for (const url of tricky) {
      let pushPromise;
      handlers.get("push")({
        data: { json: () => ({ data: { url } }) },
        waitUntil: (promise) => {
          pushPromise = promise;
        },
      });
      await pushPromise;
      // An older notification whose data never went through the push
      // handler: the click path must check the final URL itself.
      await click(handlers, url);
    }
    for (const [, options] of shown) {
      expect(new URL(options.data.url).origin).toBe(ORIGIN);
    }
    expect(opened.length).toBe(tricky.length);
    for (const url of opened) expect(new URL(url).origin).toBe(ORIGIN);

    // The same with an open app window that gets navigated.
    const app = await loadWorker({
      clients: [
        {
          url: `${ORIGIN}/`,
          focused: true,
          focus: async () => {},
          navigate: async (url) => navigations.push(url),
          postMessage: () => {},
        },
      ],
    });
    for (const url of tricky) await click(app.handlers, url);
    expect(navigations.length).toBeGreaterThan(0);
    for (const url of navigations) expect(new URL(url).origin).toBe(ORIGIN);
    expect(app.opened).toEqual([]);
  });

  function windowClient(url, extra = {}) {
    const client = {
      url,
      focused: false,
      visibilityState: "hidden",
      focusCalls: 0,
      messages: [],
      navigations: [],
      focus: async () => {
        client.focusCalls += 1;
      },
      navigate: async (to) => client.navigations.push(to),
      postMessage: (message) => client.messages.push(message),
      ...extra,
    };
    return client;
  }

  test("the deep link goes to the focused DeckTerm app window, not the first same-origin page", async () => {
    const helpPage = windowClient(`${ORIGIN}/help.html`, { focused: true });
    const otherOrigin = windowClient("https://other.example/", {
      focused: true,
    });
    const background = windowClient(`${ORIGIN}/`);
    const visible = windowClient(`${ORIGIN}/?debug=1`, {
      visibilityState: "visible",
    });
    const focused = windowClient(`${ORIGIN}/index.html`, { focused: true });
    const { handlers, opened } = await loadWorker({
      clients: [helpPage, otherOrigin, background, visible, focused],
    });
    await click(handlers, `/?session=${SESSION}`);
    expect(focused.messages).toEqual([
      { type: "deckterm-open-session", terminalId: SESSION },
    ]);
    expect(focused.focusCalls).toBe(1);
    for (const client of [helpPage, otherOrigin, background, visible]) {
      expect(client.messages).toEqual([]);
      expect(client.focusCalls).toBe(0);
    }
    expect(opened).toEqual([]);
  });

  test("without a focused app window a visible one wins, then any app window", async () => {
    const background = windowClient(`${ORIGIN}/`);
    const visible = windowClient(`${ORIGIN}/`, { visibilityState: "visible" });
    let worker = await loadWorker({ clients: [background, visible] });
    await click(worker.handlers, `/?session=${SESSION}`);
    expect(visible.messages.length).toBe(1);
    expect(background.messages.length).toBe(0);

    const only = windowClient(`${ORIGIN}/`);
    worker = await loadWorker({ clients: [only] });
    await click(worker.handlers, `/?session=${SESSION}`);
    expect(only.messages.length).toBe(1);
  });

  test("same-origin pages that are not the app get no message; the deep link opens instead", async () => {
    const helpPage = windowClient(`${ORIGIN}/help.html`, { focused: true });
    const { handlers, opened } = await loadWorker({ clients: [helpPage] });
    await click(handlers, `/?session=${SESSION}`);
    expect(helpPage.messages).toEqual([]);
    expect(helpPage.focusCalls).toBe(0);
    expect(opened).toEqual([`${ORIGIN}/?session=${SESSION}`]);
  });
});
