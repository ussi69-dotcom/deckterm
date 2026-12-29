// The Monitor's part "The cards over time" on Overview: the charts of the cards, with a menu for
// the figure and one for the cards. The choice of cards holds for the whole Monitor, so the
// lanes on Runs and the energy on Server have a menu of it too. Here is also what is said of a
// card whose figures are not of now.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const TITLE = "The cards over time";

  function cardsPart(view, kit) {
    const { data, element, buildMenu, drawMenu } = kit;

    // All four charts are built, and those of the chosen figure are shown (drawPlaces).
    function buildOvertime() {
      const el = element("section", "overtime");
      const heading = element("h3", "overtime-title", TITLE);
      heading.id = "host-monitor-overtime-title";
      el.setAttribute("aria-labelledby", heading.id);
      const [figure, cards] = [buildMenu("figure-menu", "Figure"), buildMenu("cards-menu", "Cards")];
      const head = element("div", "overtime-head");
      head.append(heading, figure.el, cards.el);
      const panels = element("div", "gpu-panels");
      panels.append(...data.PANELS.filter((panel) => data.isCardPanel(panel)).map(view.buildPanel));
      // That a chosen model does not narrow them (drawFilters).
      const note = element("p", "overtime-note");
      note.hidden = true;
      el.append(head, note, panels);
      view.ui.overtime = { el, figure, cards, note, panels };
      return el;
    }

    // The same choice where a line for all cards and one for each are told alike: all of them,
    // or one.
    function buildCardsMenu(name) {
      const menu = buildMenu(name, "Cards");
      view.ui.cardsMenus.push(menu);
      return menu;
    }

    function drawChoices() {
      const { figure, cards } = view.ui.overtime;
      const choice = (id, label) => ({ id, label, chosen: view.mode === id, choose: () => view.setMode(id) });
      const ones = view.cards().map((index) => choice(index, `GPU ${index}`));
      drawMenu(figure, data.CARD_FIGURES.map(({ id, label }) => ({ id, label, chosen: view.figure === id, choose: () => view.setFigure(id) })));
      drawMenu(cards, [choice("summary", "All together"), choice("cards", "Each card"), ...ones]);
      const isOne = typeof view.mode === "number";
      // Who comes back to all of them gets the usual line, and who has them keeps the one chosen.
      const all = { id: "all", label: "All cards", chosen: !isOne, choose: () => view.setMode(isOne ? data.USUAL_MODE : view.mode) };
      for (const menu of view.ui.cardsMenus) drawMenu(menu, [all, ...ones]);
    }

    // Why the figures of a card may not be the present ones, or "".
    // reported: whether the reading has the card; line: what data.stateLine() says.
    function cardNote({ index, live }, reported, line) {
      const { atMs } = view.seen.get(index);
      const time = atMs === null ? "" : data.clockText(atMs);
      if (reported) return (!live || line.kind === "stale") && time ? `Last reading ${time}` : "";
      return [...(line.demo ? ["Example data"] : []), time ? `Missing since ${time}` : "Missing"].join(" · ");
    }

    return { buildOvertime, buildCardsMenu, drawChoices, cardNote };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, cards: cardsPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = cardsPart;
  }
})();
