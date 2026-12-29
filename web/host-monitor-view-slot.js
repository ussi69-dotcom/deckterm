// The Monitor's part "Reserved": who has reserved the cards, first on Overview and first on
// Measuring. What it says comes from web/host-monitor-slot.js.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  // The words in their order, as slotWords() names them; the last one has a line of its own.
  const WORDS = ["said", "job", "who", "cards", "time", "outside"];

  function slotPart(view, kit) {
    const { slot, element, write } = kit;

    // One for each tab that has it. Nothing in it can be pressed, and it is no live region:
    // its words change with the time that is left.
    function buildReserved(tab) {
      const el = element("section", "reserved");
      el.hidden = true;
      const heading = element("h3", "reserved-title", "Reserved");
      heading.id = `host-monitor-reserved-title-${tab}`;
      el.setAttribute("aria-labelledby", heading.id);
      const words = Object.fromEntries(WORDS.map((name) => [name, element(name === "outside" ? "p" : "span", `reserved-${name}`)]));
      const { outside, ...inLine } = words;
      const line = element("p", "reserved-line");
      line.append(...Object.values(inLine));
      el.append(heading, line, outside);
      view.ui.reserved.set(tab, { el, words });
      return el;
    }

    function drawReserved() {
      const told = slot.slotWords(view.summary, { missedPolls: view.missed });
      for (const { el, words } of view.ui.reserved.values()) {
        // An enlarged chart has the room for itself.
        el.hidden = told === null || view.enlarged !== null;
        if (told === null) continue;
        for (const name of WORDS) {
          write(words[name], told[name]);
          words[name].hidden = told[name] === "";
        }
      }
    }

    return { buildReserved, drawReserved };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, slot: slotPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = slotPart;
  }
})();
