// The DeckTerm mark ("a D as a terminal window") for use inside the app:
// the toolbar brand and the launcher lockup. This is the only copy of its
// markup in web/; docs/brand/README.md describes the full set.
//
// Inside the app the mark is one colour: the body takes currentColor (CSS
// decides, #e8eaf0 by default) and the prompt and cursor are ink. Amber is
// never used here: in the app it means "an agent needs you".
//
// brandMarkSvg() returns the SVG markup; mountBrandMarks() fills every
// element with a data-brand-mark attribute (its value is the size in px).

// Wrapped so its helpers never leak into the other classic <script> globals.
(function () {
  const BRAND_MARK_BODY =
    "M8 6h22a26 26 0 0 1 0 52H8a3 3 0 0 1-3-3V9a3 3 0 0 1 3-3z";
  const BRAND_MARK_INK = "#0e1016";

  function brandMarkSvg({ size = 22 } = {}) {
    const px = Number(size) > 0 ? Number(size) : 22;
    // At 16 px and below the cursor is dropped and the prompt is bolder.
    const small = px <= 16;
    const prompt = small
      ? `<path d="M16 19l12 13-12 13" fill="none" stroke="${BRAND_MARK_INK}" stroke-width="8.5" stroke-linecap="round" stroke-linejoin="round"/>`
      : `<path d="M16 21l10 11-10 11" fill="none" stroke="${BRAND_MARK_INK}" stroke-width="6.5" stroke-linecap="round" stroke-linejoin="round"/>`;
    const cursor = small
      ? ""
      : `<rect x="30" y="39" width="13" height="6.5" rx="2" fill="${BRAND_MARK_INK}"/>`;
    return (
      `<svg class="brand-mark" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 64 64" width="${px}" height="${px}" aria-hidden="true" focusable="false">` +
      `<g transform="translate(1.5 0)">` +
      `<path fill="currentColor" d="${BRAND_MARK_BODY}"/>` +
      prompt +
      cursor +
      `</g></svg>`
    );
  }

  function mountBrandMarks(root) {
    if (!root?.querySelectorAll) return 0;
    let count = 0;
    for (const node of root.querySelectorAll("[data-brand-mark]")) {
      node.innerHTML = brandMarkSvg({ size: node.dataset.brandMark });
      count += 1;
    }
    return count;
  }

  const BrandMark = { brandMarkSvg, mountBrandMarks };

  if (typeof window !== "undefined") {
    window.BrandMark = BrandMark;
    // Classic scripts load at the end of <body>, so the toolbar is there.
    if (typeof document !== "undefined") mountBrandMarks(document);
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = BrandMark;
  }
})();
