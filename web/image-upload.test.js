import { describe, expect, test } from "bun:test";
import {
  IMAGE_UPLOAD_MAX_BYTES,
  IMAGE_UPLOAD_TYPES,
  IMAGE_UPLOAD_URL,
  checkImageForUpload,
  imagePasteText,
  uploadImage,
} from "./image-upload.js";
import { refusalText } from "./access-denied.js";

// The one image upload both the desktop paste (app.js handleImagePaste) and
// the Compose sheet's photos use: POST /api/clipboard/image, unchanged.

function answer(status, body) {
  return {
    ok: status < 400,
    status,
    json: async () => {
      if (body instanceof Error) throw body;
      return body;
    },
  };
}

describe("checkImageForUpload: the route's own limits, before anything is sent", () => {
  test("the limits are the route's: PNG, JPEG, GIF, WebP up to 10 MB", () => {
    expect(IMAGE_UPLOAD_URL).toBe("/api/clipboard/image");
    expect([...IMAGE_UPLOAD_TYPES]).toEqual([
      "image/png",
      "image/jpeg",
      "image/gif",
      "image/webp",
    ]);
    expect(IMAGE_UPLOAD_MAX_BYTES).toBe(10 * 1024 * 1024);
  });

  test("an allowed picture passes", () => {
    expect(checkImageForUpload({ type: "image/jpeg", size: 3_000_000 })).toBeNull();
  });

  test("a file that is not one of the four kinds is not an image here", () => {
    for (const type of ["image/heic", "application/pdf", "", undefined]) {
      expect(checkImageForUpload({ type, size: 10 })?.reason).toBe("not-image");
    }
  });

  test("a picture over 10 MB is too large", () => {
    const problem = checkImageForUpload({
      type: "image/png",
      size: IMAGE_UPLOAD_MAX_BYTES + 1,
    });
    expect(problem?.reason).toBe("too-large");
    expect(problem.message).toContain("10 MB");
  });

  test("an empty file is refused before upload", () => {
    expect(checkImageForUpload({ type: "image/png", size: 0 })?.reason).toBe("empty");
  });
});

describe("imagePasteText: what the terminal receives for one image", () => {
  test("the saved path and one space, as the desktop paste always typed", () => {
    expect(imagePasteText("/home/a/.deckterm-clipboard/clipboard-1-x.png")).toBe(
      "/home/a/.deckterm-clipboard/clipboard-1-x.png ",
    );
  });
});

describe("uploadImage", () => {
  test("a stop signal reaches the request; a stopped upload says so, not offline", async () => {
    // The Compose sheet stops the request of a photo the person removed
    // (and of one with no answer for minutes); the page's request wrapper
    // (web/api-client.js) passes init through, signal included.
    const controller = new AbortController();
    let seen = null;
    const fetchImpl = (url, init) => {
      seen = init.signal;
      return new Promise((_, reject) => {
        init.signal.addEventListener("abort", () =>
          reject(new DOMException("The operation was aborted.", "AbortError")),
        );
      });
    };
    const pending = uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl,
      isOnline: () => true,
      signal: controller.signal,
    }).catch((err) => err);
    controller.abort();
    const error = await pending;
    expect(seen).toBe(controller.signal);
    expect(error.reason).toBe("aborted");
  });

  test("without a signal the request has no limit of its own (a large desktop paste)", async () => {
    let init = null;
    await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async (url, given) => {
        init = given;
        return answer(200, { success: true, path: "/x/a.png" });
      },
      isOnline: () => true,
    });
    expect(init.signal ?? null).toBeNull();
  });

  test("the form's file name carries the picture's own kind", async () => {
    // The route's form reader takes the kind from the part's file name, so
    // a JPEG named .png was saved as .png and an agent reading it by its
    // name would expect a PNG.
    const names = [];
    const fetchImpl = async (url, init) => {
      names.push(init.body.get("image").name);
      return answer(200, { success: true, path: "/x/clipboard-1-a.jpg" });
    };
    for (const type of ["image/jpeg", "image/png", "image/webp", "image/gif", ""]) {
      await uploadImage(new Blob(["x"], { type }), { fetchImpl, isOnline: () => true });
    }
    expect(names).toEqual([
      "clipboard-image.jpg",
      "clipboard-image.png",
      "clipboard-image.webp",
      "clipboard-image.gif",
      "clipboard-image.png",
    ]);
  });

  test("posts the image as the form field the route reads and returns the path", async () => {
    const calls = [];
    const fetchImpl = async (url, init) => {
      calls.push({ url, init });
      return answer(200, {
        success: true,
        path: "/srv/clipboard/clipboard-1-ab.png",
        filename: "clipboard-1-ab.png",
        size: 3,
      });
    };
    const blob = new Blob(["png"], { type: "image/png" });
    const result = await uploadImage(blob, { fetchImpl, isOnline: () => true });
    expect(result).toEqual({
      path: "/srv/clipboard/clipboard-1-ab.png",
      filename: "clipboard-1-ab.png",
      size: 3,
    });
    expect(calls).toHaveLength(1);
    expect(calls[0].url).toBe("/api/clipboard/image");
    expect(calls[0].init.method).toBe("POST");
    const sent = calls[0].init.body.get("image");
    expect(sent).toBeInstanceOf(Blob);
    expect(sent.size).toBe(3);
  });

  test("offline: nothing is sent and the reason says so", async () => {
    let called = false;
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () => {
        called = true;
      },
      isOnline: () => false,
    }).catch((err) => err);
    expect(called).toBe(false);
    expect(error.reason).toBe("offline");
  });

  test("a network failure counts as offline, in words and not a browser code", async () => {
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () => {
        throw new TypeError("Failed to fetch");
      },
      isOnline: () => true,
    }).catch((err) => err);
    expect(error.reason).toBe("offline");
    expect(error.message).not.toContain("Failed to fetch");
  });

  test("a refusal carries the plain sentence of access-denied.js", async () => {
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () =>
        answer(403, {
          error: "No home folder to paste into",
          reason: "clipboard_home_not_root",
          surface: "clipboard",
        }),
      isOnline: () => true,
      refusalText,
    }).catch((err) => err);
    expect(error.reason).toBe("refused");
    expect(error.message).toContain("Your home folder is not one of the folders you were given");
  });

  test("a refusal carries the answer's status, so a busy server (429) can be told apart", async () => {
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () => answer(429, { error: "Too many concurrent file transfers" }),
      isOnline: () => true,
      refusalText: null,
    }).catch((err) => err);
    expect(error.reason).toBe("refused");
    expect(error.status).toBe(429);
  });

  test("a refusal without a JSON body still reads as a sentence", async () => {
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () => answer(500, new SyntaxError("Unexpected token U")),
      isOnline: () => true,
      refusalText: null,
    }).catch((err) => err);
    expect(error.reason).toBe("refused");
    expect(error.message).toBe("Upload failed");
  });

  test("an answer without a path is a failure, never an undefined path", async () => {
    const error = await uploadImage(new Blob(["x"], { type: "image/png" }), {
      fetchImpl: async () => answer(200, { success: true }),
      isOnline: () => true,
    }).catch((err) => err);
    expect(error.reason).toBe("refused");
  });
});
