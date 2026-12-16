// Image upload for the terminal: the one way a picture reaches an agent.
//
// The desktop paste (app.js handleImagePaste) and the Compose sheet's photos
// (web/compose-sheet.js) both send the picture to the existing route
// POST /api/clipboard/image (backend/server.ts). The route saves it with a
// name of its own (under per-user isolation in the person's home, written as
// that person) and answers with the saved path; the terminal then receives
// that path followed by one space, the form agents such as Claude Code and
// Codex already read as "this message comes with an image".
//
// The route decides what is allowed. The checks below repeat its list of
// kinds and its size limit only so a phone does not upload ten megabytes to
// hear "no"; they never allow anything the route refuses.
//
// Pure parts are exported for Bun unit tests; the page reaches them through
// window.ImageUpload.
(function () {
  const IMAGE_UPLOAD_URL = "/api/clipboard/image";
  // The route's ALLOWED_IMAGE_TYPES and CLIPBOARD_IMAGE_MAX_SIZE.
  const IMAGE_UPLOAD_TYPES = Object.freeze([
    "image/png",
    "image/jpeg",
    "image/gif",
    "image/webp",
  ]);
  const IMAGE_UPLOAD_MAX_BYTES = 10 * 1024 * 1024;

  /** An upload that did not happen, with a reason the page can word. */
  function uploadProblem(reason, message) {
    const error = new Error(message);
    error.reason = reason;
    return error;
  }

  /**
   * Null when the route would take this file, else { reason, message }:
   * "not-image" (not one of the four kinds), "too-large" or "empty".
   */
  function checkImageForUpload(file) {
    const type = typeof file?.type === "string" ? file.type : "";
    if (!IMAGE_UPLOAD_TYPES.includes(type)) {
      return {
        reason: "not-image",
        message: "Only PNG, JPEG, GIF and WebP pictures can be sent.",
      };
    }
    const size = Number(file?.size);
    if (!Number.isFinite(size) || size <= 0) {
      return { reason: "empty", message: "The picture is empty." };
    }
    if (size > IMAGE_UPLOAD_MAX_BYTES) {
      return {
        reason: "too-large",
        message: "The picture is larger than 10 MB, the most one upload can be.",
      };
    }
    return null;
  }

  // The route's form reader takes the part's kind from its file name, so
  // the name must match the picture (a JPEG named .png was saved as .png).
  function extensionFor(type) {
    return (
      { "image/jpeg": "jpg", "image/gif": "gif", "image/webp": "webp" }[type] || "png"
    );
  }

  /** What the terminal receives for one uploaded image. */
  function imagePasteText(path) {
    return `${path} `;
  }

  /**
   * Upload one image. Resolves { path, filename, size }; rejects with an
   * Error whose `reason` is "offline" (no connection, nothing or not all of
   * it sent), "refused" (the route said no; the message is the plain
   * sentence from web/access-denied.js when there is one) or "aborted" (the
   * caller stopped it through `signal`; the caller knows why and words it).
   * There is no time limit here: a large desktop paste takes as long as it
   * takes. The Compose sheet sets its own limit through the signal.
   */
  async function uploadImage(
    blob,
    {
      fetchImpl = (...args) => globalThis.fetch(...args),
      isOnline = () => globalThis.navigator?.onLine !== false,
      refusalText = globalThis.AccessDenied?.refusalText,
      filename = `clipboard-image.${extensionFor(blob?.type)}`,
      signal = null,
    } = {},
  ) {
    if (!isOnline()) {
      throw uploadProblem("offline", "No connection to DeckTerm.");
    }
    const formData = new FormData();
    formData.append("image", blob, filename);

    let response;
    try {
      response = await fetchImpl(IMAGE_UPLOAD_URL, {
        method: "POST",
        body: formData,
        // The page's request wrapper (web/api-client.js) passes this on.
        ...(signal ? { signal } : {}),
      });
    } catch {
      if (signal?.aborted) {
        throw uploadProblem("aborted", "The upload was stopped.");
      }
      // fetch rejects only when no answer came at all.
      throw uploadProblem("offline", "No connection to DeckTerm.");
    }

    if (!response.ok) {
      // A 401 may come as plain text, so the body is read leniently.
      const body = await response.json().catch(() => null);
      const message =
        (typeof refusalText === "function" &&
          refusalText(body, { status: response.status, fallback: "Upload failed" })) ||
        body?.error ||
        "Upload failed";
      const problem = uploadProblem("refused", message);
      // 429: the server is busy with this person's other transfers (two at
      // a time); a caller may try once more after a moment.
      problem.status = response.status;
      throw problem;
    }

    const result = await response.json().catch(() => null);
    if (typeof result?.path !== "string" || !result.path) {
      throw uploadProblem("refused", "Upload failed");
    }
    return { path: result.path, filename: result.filename, size: result.size };
  }

  const ImageUploadApi = {
    IMAGE_UPLOAD_URL,
    IMAGE_UPLOAD_TYPES,
    IMAGE_UPLOAD_MAX_BYTES,
    checkImageForUpload,
    imagePasteText,
    uploadImage,
  };

  if (typeof window !== "undefined") {
    window.ImageUpload = ImageUploadApi;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = ImageUploadApi;
  }
})();
