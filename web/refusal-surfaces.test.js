import { expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import AccessDenied from "./access-denied";
import ImageUpload from "./image-upload.js";

// M8 (audit 2026-12-11, part c): the refusals the page meets outside its
// own modules (app.js: pasting an image, the Tasks requests, the Sessions
// list, opening an operator, the Git status line) go through
// web/access-denied.js, so a person reads a plain sentence and never a code.
// Like the other app.js tests, the methods are read out of app.js and run
// against stand-ins for fetch, the page and the toast.

const APP = readFileSync(join(import.meta.dir, "app.js"), "utf8");

// The source of one class method of app.js ("  async name(...) {...}").
function methodSource(name) {
  const start = APP.search(new RegExp("\\n  (async )?" + name + "\\("));
  if (start < 0) throw new Error("no method " + name);
  const open = APP.indexOf(") {\n", start) + 2;
  let depth = 0;
  for (let i = open; i < APP.length; i++) {
    if (APP[i] === "{") depth++;
    else if (APP[i] === "}") {
      depth--;
      if (depth === 0) return APP.slice(start + 1, i + 1);
    }
  }
  throw new Error("unbalanced " + name);
}

function buildMethods(names, globals) {
  const keys = Object.keys(globals);
  const body = "return ({\n" + names.map(methodSource).join(",\n") + "\n});";
  return new Function(...keys, body)(...keys.map((k) => globals[k]));
}

function jsonAnswer(status, body) {
  return { ok: status < 400, status, json: async () => body };
}

const pageWindow = { AccessDenied };

test("a refused Tasks request shows the refusal sentence in the task status line", async () => {
  const fetchStub = async () =>
    jsonAnswer(409, {
      error: "Tasks are available only to the account that set up this server for now.",
      reason: "tasks_identity_mismatch",
    });
  const methods = buildMethods(["fetchTaskJson"], { fetch: fetchStub, window: pageWindow });
  await expect(methods.fetchTaskJson("/api/tasks/1/start", {})).rejects.toThrow(
    "Tasks are available only to the account that set up this server for now.",
  );
  const disabled = buildMethods(["fetchTaskJson"], {
    fetch: async () => jsonAnswer(403, { error: "DeckTerm account disabled", reason: "user_disabled" }),
    window: pageWindow,
  });
  await expect(disabled.fetchTaskJson("/api/tasks", {})).rejects.toThrow(/turned off/);
  const busy = buildMethods(["fetchTaskJson"], {
    fetch: async () => jsonAnswer(429, { error: "Rate limit exceeded. Try again later." }),
    window: pageWindow,
  });
  await expect(busy.fetchTaskJson("/api/tasks/1/start", {})).rejects.toThrow(/Wait a minute/);
});

// The page's shared image upload (web/image-upload.js), answering with `answer`.
function imageUploadWindow(answer, calls = []) {
  return {
    AccessDenied,
    ImageUpload: {
      ...ImageUpload,
      uploadImage: (blob, options) =>
        ImageUpload.uploadImage(blob, {
          refusalText: AccessDenied.refusalText,
          isOnline: () => true,
          ...options,
          fetchImpl: async (url, init) => {
            calls.push({ url, init });
            return answer;
          },
        }),
    },
  };
}

test("a refused image paste says why: the home folder, a sign-in that ended", async () => {
  const toasts = [];
  const run = async (answer) => {
    toasts.length = 0;
    const methods = buildMethods(["handleImagePaste"], {
      fetch: async () => {
        throw new Error("the paste must use the shared upload");
      },
      window: imageUploadWindow(answer),
      FormData,
      console: { error() {} },
    });
    methods.showToast = (text, kind) => toasts.push({ text, kind });
    methods.executePaste = () => {
      throw new Error("must not paste");
    };
    await methods.handleImagePaste(new Blob(["x"]), null);
    return toasts.at(-1);
  };
  const home = await run(
    jsonAnswer(403, {
      error: "No home folder to paste into",
      reason: "clipboard_home_not_root",
      surface: "clipboard",
    }),
  );
  expect(home.kind).toBe("error");
  expect(home.text).toContain("Your home folder is not one of the folders you were given");
  expect(home.text).toContain("Settings, Users");
  // A 401 can come as plain text: still a sentence, not a JSON error.
  const signedOut = await run({
    ok: false,
    status: 401,
    json: async () => {
      throw new SyntaxError("Unexpected token U");
    },
  });
  expect(signedOut.text.toLowerCase()).toContain("could not sign you in");
  expect(signedOut.text).not.toContain("Unexpected token");
});

test("a pasted image goes through the shared upload and types its path and a space", async () => {
  const calls = [];
  const pasted = [];
  const methods = buildMethods(["handleImagePaste"], {
    fetch: async () => {
      throw new Error("the paste must use the shared upload");
    },
    window: imageUploadWindow(
      jsonAnswer(200, { success: true, path: "/home/a/clip-1.png", filename: "clip-1.png", size: 1 }),
      calls,
    ),
    FormData,
    console: { error() {} },
  });
  methods.showToast = () => {};
  methods.executePaste = (text) => pasted.push(text);
  await methods.handleImagePaste(new Blob(["x"], { type: "image/png" }), null);
  expect(calls.map((call) => call.url)).toEqual(["/api/clipboard/image"]);
  expect(pasted).toEqual(["/home/a/clip-1.png "]);
});

test("a refused Sessions list shows the refusal, not HTTP 403", async () => {
  const list = { innerHTML: "" };
  const methods = buildMethods(["refreshSessionsPanel"], {
    fetch: async () =>
      jsonAnswer(403, { error: "DeckTerm identity resolution conflict", reason: "identity_conflict" }),
    window: pageWindow,
    document: { getElementById: (id) => (id === "sessions-list" ? list : null) },
  });
  methods.fetchOperatorCatalog = async () => [];
  methods.escapeHtml = (text) => String(text);
  methods.clientInstanceId = "c1";
  expect(await methods.refreshSessionsPanel()).toBe("error");
  expect(list.innerHTML).toContain("more than one account that could be yours");
  expect(list.innerHTML).not.toContain("HTTP 403");
});

test("opening an operator and the Git status line use the shared sentences", () => {
  // Opening an operator: every refusal, not only the isolation ones.
  const operator = methodSource("openOperatorView");
  expect(operator).toContain("window.AccessDenied?.refusalText?.(body");
  expect(operator).not.toMatch(/\/\^os_isolation_\//);
  // The IDE source-control view shows state.error as it is: the formatted
  // sentence, never the server's bare words.
  const status = methodSource("renderStatusFailure");
  expect(status).toMatch(/this\.state\.error = notRepository\s*\?\s*statusData\.error\s*:\s*formatGitError\(/);
});
