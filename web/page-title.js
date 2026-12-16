// "Say where you are": the instance name and the browser tab title.
//
// A server may have a short name (DECKTERM_INSTANCE_NAME: "dev", "OVH",
// "Company"). The page learns it from GET /api/foundation/status
// (runtime.instanceName), the answer it already loads at start and that needs
// the same sign-in as the rest of the page; the public /api/health never
// carries it. The desktop toolbar shows it beside the brand mark, and the tab
// title becomes "dev · DeckTerm", so with several DeckTerm tabs open a
// command is not typed into the wrong server.
//
// In front of the title goes the number of sessions that wait for the person
// ("(2) dev · DeckTerm"): the needs-you count the Agents chip and panel
// already read (agent-overview.js summaryCounts). A hidden tab keeps that
// count fresh through the server's change signal (telemetry-refresh.js), so
// the title changes while the tab is in the background, which is the point:
// the tab strip shows which server has an agent waiting.
//
// The name is untrusted text: it is checked again here with the server's
// rules and drawn with textContent only. Pure decisions are unit-tested in
// page-title.test.js; app.js reads them via window.PageTitle.

(function () {
  const BASE_TITLE = "DeckTerm";
  // The same bounds as the server's (backend/startup-config.ts readInstanceName).
  const INSTANCE_NAME_MAX_CHARS = 32;
  // Control characters, invisible formatting marks (bidi overrides,
  // zero-width characters), the line and paragraph separators, and every
  // other character Unicode lets a renderer draw as nothing (U+034F,
  // variation selectors, tag characters): the server's set.
  const REFUSED =
    /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u2028\u2029]/u;

  /** The name trimmed, or null when it is not a short plain-text name. */
  function normalizeInstanceName(value) {
    if (typeof value !== "string") return null;
    const name = value.trim();
    if (!name || REFUSED.test(name)) return null;
    if (Array.from(name).length > INSTANCE_NAME_MAX_CHARS) return null;
    return name;
  }

  /**
   * "DeckTerm", "dev · DeckTerm", and with sessions waiting for the person
   * "(2) dev · DeckTerm". A count that is not a whole number above zero adds
   * nothing, so the title goes back when nothing waits.
   */
  function pageTitle({ instanceName = null, waiting = 0 } = {}) {
    const name = normalizeInstanceName(instanceName);
    const title = name ? name + " · " + BASE_TITLE : BASE_TITLE;
    return Number.isInteger(waiting) && waiting > 0
      ? "(" + waiting + ") " + title
      : title;
  }

  /** The label's tooltip: what the name is and where it comes from. */
  function instanceLabelTitle(name) {
    return "This DeckTerm is " + name + " (DECKTERM_INSTANCE_NAME)";
  }

  const PageTitle = {
    INSTANCE_NAME_MAX_CHARS,
    normalizeInstanceName,
    pageTitle,
    instanceLabelTitle,
  };

  if (typeof window !== "undefined") window.PageTitle = PageTitle;
  if (typeof module !== "undefined" && module.exports) {
    module.exports = PageTitle;
  }
})();
