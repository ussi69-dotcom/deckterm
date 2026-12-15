import { describe, expect, test } from "bun:test";
import {
  SHRINK_ABOVE_BYTES,
  SHRINK_ABOVE_SIDE,
  SHRINK_QUALITY,
  SHRINK_TO_SIDE,
  planImageShrink,
  prepareImageForUpload,
} from "./image-shrink.js";

// A photo from a phone camera is often over the image route's 10 MB. The
// Compose sheet draws such a picture smaller in the browser before it
// uploads; a screenshot under both bounds goes as it is.

const MB = 1024 * 1024;

describe("planImageShrink: shrink or not, and to what size", () => {
  test("the bounds: over 3 MB or a side over 3000 px, down to 2560 px, JPEG at 0.85", () => {
    expect(SHRINK_ABOVE_BYTES).toBe(3 * MB);
    expect(SHRINK_ABOVE_SIDE).toBe(3000);
    expect(SHRINK_TO_SIDE).toBe(2560);
    expect(SHRINK_QUALITY).toBe(0.85);
  });

  test("a screenshot under both bounds is kept as it is", () => {
    expect(
      planImageShrink({ type: "image/png", size: 400_000, width: 1170, height: 2532 }),
    ).toEqual({ shrink: false, reason: "small" });
    // Exactly on the bounds still counts as small.
    expect(
      planImageShrink({ type: "image/jpeg", size: 3 * MB, width: 3000, height: 2000 }).shrink,
    ).toBe(false);
  });

  test("a phone photo, landscape or upright, goes to 2560 px on its longer side", () => {
    expect(
      planImageShrink({ type: "image/jpeg", size: 12 * MB, width: 8064, height: 6048 }),
    ).toEqual({ shrink: true, width: 2560, height: 1920, type: "image/jpeg", quality: 0.85 });
    expect(
      planImageShrink({ type: "image/jpeg", size: 5 * MB, width: 3024, height: 4032 }),
    ).toEqual({ shrink: true, width: 1920, height: 2560, type: "image/jpeg", quality: 0.85 });
  });

  test("a side over 3000 px shrinks even when the file is small", () => {
    expect(
      planImageShrink({ type: "image/png", size: 800_000, width: 3200, height: 900 }),
    ).toMatchObject({ shrink: true, width: 2560, height: 720 });
  });

  test("a heavy picture that is not too wide keeps its size and is only re-encoded", () => {
    expect(
      planImageShrink({ type: "image/png", size: 13 * MB, width: 2100, height: 2100 }),
    ).toEqual({ shrink: true, width: 2100, height: 2100, type: "image/jpeg", quality: 0.85 });
  });

  test("a GIF is never redrawn (it may be animated); other kinds are left alone", () => {
    expect(
      planImageShrink({ type: "image/gif", size: 12 * MB, width: 4000, height: 3000 }),
    ).toEqual({ shrink: false, reason: "kind" });
    expect(planImageShrink({ type: "image/heic", size: 12 * MB, width: 4000, height: 3000 }).shrink).toBe(false);
    expect(planImageShrink({ type: "image/webp", size: 12 * MB, width: 4000, height: 3000 }).shrink).toBe(true);
  });

  test("unknown dimensions: nothing to plan with", () => {
    expect(planImageShrink({ type: "image/png", size: 12 * MB, width: 0, height: 0 })).toEqual({
      shrink: false,
      reason: "unknown-size",
    });
  });

  test("a very thin picture never gets a side of 0", () => {
    expect(
      planImageShrink({ type: "image/png", size: 5 * MB, width: 20000, height: 1 }),
    ).toMatchObject({ width: 2560, height: 1 });
  });
});

describe("prepareImageForUpload: the drawing step is injected", () => {
  const file = (name, type, size) => {
    const f = new File([new Uint8Array(4)], name, { type });
    Object.defineProperty(f, "size", { value: size });
    return f;
  };
  function stand(width, height, { drawResult, decodeError, drawError } = {}) {
    const calls = { decode: 0, draw: [], closed: 0 };
    return {
      calls,
      decode: async () => {
        calls.decode += 1;
        if (decodeError) throw decodeError;
        return { width, height, close: () => (calls.closed += 1) };
      },
      draw: async (decoded, plan) => {
        calls.draw.push(plan);
        if (drawError) throw drawError;
        return drawResult === undefined
          ? new Blob([new Uint8Array(10)], { type: "image/jpeg" })
          : drawResult;
      },
    };
  }

  test("a small screenshot comes back as the very same file", async () => {
    const shot = file("shot.png", "image/png", 300_000);
    const s = stand(1170, 2532);
    expect(await prepareImageForUpload(shot, s)).toBe(shot);
    expect(s.calls.draw).toEqual([]);
    expect(s.calls.closed).toBe(1);
  });

  test("a big photo is drawn smaller and named .jpg", async () => {
    const photo = file("IMG_0001.JPG", "image/jpeg", 12 * MB);
    const s = stand(8064, 6048);
    const out = await prepareImageForUpload(photo, s);
    expect(s.calls.draw).toEqual([
      { shrink: true, width: 2560, height: 1920, type: "image/jpeg", quality: 0.85 },
    ]);
    expect(out).not.toBe(photo);
    expect(out.type).toBe("image/jpeg");
    expect(out.size).toBe(10);
    expect(out.name).toBe("IMG_0001.jpg");
    expect(s.calls.closed).toBe(1);
  });

  test("a GIF is never decoded", async () => {
    const gif = file("loop.gif", "image/gif", 12 * MB);
    const s = stand(4000, 3000);
    expect(await prepareImageForUpload(gif, s)).toBe(gif);
    expect(s.calls.decode).toBe(0);
  });

  test("a picture that will not decode, or a canvas that fails, gives back the original", async () => {
    const photo = file("big.png", "image/png", 12 * MB);
    expect(await prepareImageForUpload(photo, stand(1, 1, { decodeError: new Error("bad") }))).toBe(photo);
    const noCanvas = stand(5000, 4000, { drawError: new Error("no canvas") });
    expect(await prepareImageForUpload(photo, noCanvas)).toBe(photo);
    expect(noCanvas.calls.closed).toBe(1);
    expect(await prepareImageForUpload(photo, stand(5000, 4000, { drawResult: null }))).toBe(photo);
    expect(
      await prepareImageForUpload(
        photo,
        stand(5000, 4000, { drawResult: new Blob([], { type: "image/jpeg" }) }),
      ),
    ).toBe(photo);
  });

  test("without a drawing step (no browser) the original goes", async () => {
    const photo = file("big.png", "image/png", 12 * MB);
    expect(await prepareImageForUpload(photo, { decode: null, draw: null })).toBe(photo);
  });
});
