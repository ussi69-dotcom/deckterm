// Shrinking a photo in the browser before it uploads (Compose sheet only).
//
// The image route (POST /api/clipboard/image) takes at most 10 MB, and a
// phone camera often makes more. The Compose sheet therefore draws a big
// PNG, JPEG or WebP smaller on a canvas first: its longer side to 2560 px,
// saved as JPEG at 0.85 (text in a photo of a screen stays readable). A
// picture under both bounds (3 MB, 3000 px) goes as it is, so a screenshot
// stays sharp, and a GIF is never redrawn (it may be animated).
//
// The picture is decoded through an <img>, which turns it upright by its
// EXIF orientation tag (CSS image-orientation: from-image, the browsers'
// default), so the canvas copy is upright and needs no tag of its own.
//
// Whatever goes wrong here (a picture that will not decode, no canvas, no
// memory) gives back the original file: the sheet then does what it did
// before, upload it when it fits, else say it is too large. The decision is
// the pure planImageShrink; decode and draw are injected for the tests.
// The page reaches this file through window.ImageShrink.
(function () {
  const SHRINK_TYPES = Object.freeze(["image/png", "image/jpeg", "image/webp"]);
  const SHRINK_ABOVE_BYTES = 3 * 1024 * 1024;
  const SHRINK_ABOVE_SIDE = 3000;
  const SHRINK_TO_SIDE = 2560;
  const SHRINK_QUALITY = 0.85;

  /**
   * Whether to redraw a picture of this kind, size and (upright) dimensions,
   * and to what: { shrink: false, reason } or
   * { shrink: true, width, height, type: "image/jpeg", quality }.
   */
  function planImageShrink({ type, size, width, height } = {}) {
    if (!SHRINK_TYPES.includes(type)) return { shrink: false, reason: "kind" };
    const w = Number(width);
    const h = Number(height);
    if (!(w > 0 && h > 0)) return { shrink: false, reason: "unknown-size" };
    const longer = Math.max(w, h);
    if (Number(size) <= SHRINK_ABOVE_BYTES && longer <= SHRINK_ABOVE_SIDE) {
      return { shrink: false, reason: "small" };
    }
    const scale = Math.min(1, SHRINK_TO_SIDE / longer);
    return {
      shrink: true,
      width: Math.max(1, Math.round(w * scale)),
      height: Math.max(1, Math.round(h * scale)),
      type: "image/jpeg",
      quality: SHRINK_QUALITY,
    };
  }

  // Browser decode: an <img> applies the EXIF orientation, so naturalWidth
  // and naturalHeight are the upright size and drawImage draws it upright.
  async function decodeWithImage(file) {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.decoding = "async";
    img.src = url;
    try {
      await img.decode();
    } catch (err) {
      URL.revokeObjectURL(url);
      throw err;
    }
    return {
      source: img,
      width: img.naturalWidth,
      height: img.naturalHeight,
      close() {
        img.src = "";
        URL.revokeObjectURL(url);
      },
    };
  }

  // Browser draw: a white ground (JPEG has no transparency), then the
  // picture at the planned size. The canvas is emptied afterwards because
  // phones hold canvas memory until it is.
  async function drawOnCanvas(decoded, plan) {
    const canvas = document.createElement("canvas");
    canvas.width = plan.width;
    canvas.height = plan.height;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) return null;
      ctx.fillStyle = "#ffffff";
      ctx.fillRect(0, 0, plan.width, plan.height);
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(decoded.source, 0, 0, plan.width, plan.height);
      return await new Promise((resolve) =>
        canvas.toBlob(resolve, plan.type, plan.quality),
      );
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  const browser = typeof document !== "undefined" && typeof Image !== "undefined";

  /**
   * The file to upload: the original, or a smaller JPEG copy when
   * planImageShrink says so and the browser manages it.
   */
  async function prepareImageForUpload(
    file,
    {
      decode = browser ? decodeWithImage : null,
      draw = browser ? drawOnCanvas : null,
    } = {},
  ) {
    if (!file || !SHRINK_TYPES.includes(file.type)) return file;
    if (typeof decode !== "function" || typeof draw !== "function") return file;
    let decoded = null;
    try {
      decoded = await decode(file);
      const plan = planImageShrink({
        type: file.type,
        size: file.size,
        width: decoded?.width,
        height: decoded?.height,
      });
      if (!plan.shrink) return file;
      const blob = await draw(decoded, plan);
      if (!blob || !(blob.size > 0)) return file;
      const name = `${String(file.name || "photo").replace(/\.[^./]*$/, "") || "photo"}.jpg`;
      return typeof File === "function"
        ? new File([blob], name, { type: plan.type })
        : blob;
    } catch {
      return file;
    } finally {
      try {
        decoded?.close?.();
      } catch {
        // Nothing to free.
      }
    }
  }

  const ImageShrinkApi = {
    SHRINK_TYPES,
    SHRINK_ABOVE_BYTES,
    SHRINK_ABOVE_SIDE,
    SHRINK_TO_SIDE,
    SHRINK_QUALITY,
    planImageShrink,
    prepareImageForUpload,
  };

  if (typeof window !== "undefined") {
    window.ImageShrink = ImageShrinkApi;
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = ImageShrinkApi;
  }
})();
