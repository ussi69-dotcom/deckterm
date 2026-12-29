// The Monitor's filters (docs/plans/2026-12-29-host-monitor-one-screen-design.md, "The filters"):
// the menu in the row of the range, a chip for each filter that holds, the word of a part with
// nothing left, what is said of figures that a filter does not narrow, and a stretch of time
// chosen by dragging over a chart or over the lanes. The model and the time are in view.model and
// view.time; the card is the choice of cards that the Monitor has anyway (view.mode). What passes
// a filter is worked out by web/host-monitor-data.js, the words come from
// web/host-monitor-filters.js.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  // A drag that goes less far is a press.
  const DRAG_FROM_PX = 8;

  function filtersPart(view, kit) {
    const { now, setTimer, clearTimer, doc, data, filters, drawIcons, element, button, icon, arrange, write, buildMenu, drawMenu } = kit;

    const filterNow = () => ({ model: view.model, card: typeof view.mode === "number" ? view.mode : null, time: view.time });
    const isNarrowed = () => data.isFiltered(filterNow());
    // Without a way to ask for the history between two moments no time can be chosen.
    const takesTime = () => !view.noSpans && !view.spansIgnored;

    // ------------------------------------------------- the menu and the chips

    function buildFilterMenu() {
      view.ui.filterMenu = buildMenu("filter-menu", "Filter");
      return view.ui.filterMenu.el;
    }

    function buildChips() {
      const el = element("div", "chips");
      el.hidden = true;
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", "Filters");
      view.ui.chips = { el, rows: new Map() };
      return el;
    }

    function drawFilterMenu() {
      const { filterMenu } = view.ui;
      const models = filters.modelsOf(view.shownRuns(), view.summary, view.looksNow()).map(({ model, label, token, sample }) => {
        const chosen = view.model === model;
        const title = label === model ? "" : model;
        return { id: `model ${model}`, label, title, look: { token, sample }, toggles: true, chosen, choose: () => view.setModel(chosen ? null : model) };
      });
      const cards = view.cards().map((index, place) => {
        const chosen = view.mode === index;
        const choose = () => view.setMode(chosen ? data.USUAL_MODE : index);
        return { id: `card ${index}`, label: `GPU ${index}`, apart: place === 0 && models.length > 0, toggles: true, chosen, choose };
      });
      const all = isNarrowed() ? [{ id: "all", label: filters.CLEAR_TEXT, apart: true, choose: clearAll }] : [];
      drawMenu(filterMenu, [...models, ...cards, ...all], { name: "Filter" });
      filterMenu.opener.dataset.chosen = String(isNarrowed());
      filterMenu.opener.title = takesTime() ? "Only a model or a card. Drag over a chart to choose a time." : "Only a model or a card.";
      filterMenu.el.hidden = models.length + cards.length + all.length === 0;
    }

    function buildChip(id) {
      if (id === "all") return { el: button("chips-clear", filters.CLEAR_TEXT, clearAll) };
      const chip = { el: element("span", "chip"), words: element("span", "chip-text"), remove: button("chip-remove", "", () => removeChip(id)) };
      chip.remove.append(icon("x", "✕"));
      chip.el.append(chip.words, chip.remove);
      drawIcons(chip.el);
      return chip;
    }

    function drawChips() {
      const { el, rows } = view.ui.chips;
      const held = el.contains(doc.activeElement);
      const told = filters.chips(filterNow(), now());
      const drawn = arrange(el, rows, [...told.map(({ id }) => id), ...(told.length > 1 ? ["all"] : [])], buildChip);
      told.forEach(({ text, title, spoken }, place) => {
        const { words, remove } = drawn[place];
        write(words, text);
        words.title = title;
        remove.title = "Remove this filter";
        remove.setAttribute("aria-label", spoken);
      });
      placeChips();
      // The filter with the keyboard was taken away.
      if (held && !el.contains(doc.activeElement)) focusFilter();
    }

    // In view with the row of the range, and only while there is one.
    function placeChips() {
      view.ui.chips.el.hidden = view.ui.controls.hidden || view.ui.chips.rows.size === 0;
    }

    function focusFilter() {
      const { filterMenu } = view.ui;
      if (filterMenu.el.hidden) view.focusRange();
      else filterMenu.opener.focus({ preventScroll: true });
    }

    // The keyboard goes to the chip behind the one that goes, else to the menu.
    function removeChip(id) {
      // In the order in which they stand, and not in the one in which they were chosen.
      const ids = filters.chips(filterNow(), now()).map((chip) => chip.id);
      const next = ids[ids.indexOf(id) + 1];
      const removals = { model: () => view.setModel(null), card: () => view.setMode(data.USUAL_MODE), time: () => view.setTime(null) };
      removals[id]();
      const chip = view.ui.chips.rows.get(next);
      if (chip) chip.remove.focus({ preventScroll: true });
      else focusFilter();
    }

    function clearAll() {
      view.clearFilters();
      focusFilter();
    }

    function drawFilters() {
      // The pointer says where a time can be chosen.
      view.ui.view.dataset.takesTime = String(takesTime());
      drawFilterMenu();
      drawChips();
      const told = filters.notes(filterNow(), view.rangeS);
      const places = { cards: view.ui.overtime.note, server: view.ui.serverNote, energy: view.ui.energy.narrowed };
      for (const [name, el] of Object.entries(places)) {
        write(el, told[name]);
        el.hidden = told[name] === "";
      }
    }

    // --------------------------------------------- a part with nothing left

    // Writes into el what stands in place of a part, or beside it: text, and before it, where it is
    // the filter that leaves nothing, just that with the way to take every filter away.
    // told: how this part says it, always the same for one el.
    function writeInstead(el, { nothing = false, text = "", told = filters.NOTHING_TEXT }) {
      const [first] = el.children;
      const isThere = Boolean(first?.classList.contains("host-monitor-nothing"));
      if (!nothing) {
        const held = isThere && el.contains(doc.activeElement);
        write(el, text);
        if (held) focusFilter();
        return;
      }
      if (!isThere) {
        const own = element("span", "nothing");
        own.append(element("span", "nothing-text", told), button("nothing-clear", filters.CLEAR_TEXT, clearAll));
        el.replaceChildren(own, element("span", "nothing-more"));
      }
      write(el.children[1], text);
    }

    // ------------------------------------------- a time chosen with the mouse

    // The drag that goes on, or null: { el, axis, startX, left, band, givenUp }.
    let drag = null;

    // el: what can be dragged over; axisOf(): where its time lies on the page, as timeAxis() of
    // web/host-chart.js gives it, or null.
    function letDrag(el, axisOf) {
      el.addEventListener("pointerdown", (event) => {
        endDrag();
        const isPlain = event.pointerType === "mouse" && event.button === 0 && !(event.altKey || event.ctrlKey || event.metaKey || event.shiftKey);
        if (!isPlain || !takesTime()) return;
        const axis = axisOf();
        if (!axis || !(axis.width > 0) || !(axis.toS > axis.fromS)) return;
        // Beside the plot are the names of the lanes or of the axis.
        if (event.clientX < axis.left || event.clientX > axis.left + axis.width) return;
        drag = { el, axis, startX: event.clientX, left: el.getBoundingClientRect().left, band: null, givenUp: false };
        for (const [type, listen] of DRAG_LISTENERS) doc.addEventListener(type, listen, true);
      });
    }

    const DRAG_LISTENERS = [["pointermove", moveDrag], ["pointerup", finishDrag], ["pointercancel", endDrag], ["keydown", onDragKey]];

    const inPlot = ({ left, width }, x) => Math.min(left + width, Math.max(left, x));

    function moveDrag({ clientX }) {
      if (drag.givenUp || (drag.band === null && Math.abs(clientX - drag.startX) < DRAG_FROM_PX)) return;
      if (drag.band === null) {
        drag.band = element("span", "chosen-time");
        drag.band.setAttribute("aria-hidden", "true");
        drag.el.append(drag.band);
      }
      const [from, to] = [drag.startX, inPlot(drag.axis, clientX)].sort((a, b) => a - b);
      drag.band.style.left = `${from - drag.left}px`;
      drag.band.style.width = `${to - from}px`;
    }

    function finishDrag({ clientX }) {
      const { axis, startX, band, givenUp } = drag;
      endDrag();
      // A press goes on to what it is on.
      if (band === null && !givenUp) return;
      dropClick();
      if (givenUp || Math.abs(clientX - startX) < DRAG_FROM_PX) return;
      const timeAt = (x) => axis.fromS + ((inPlot(axis, x) - axis.left) / axis.width) * (axis.toS - axis.fromS);
      const time = filters.timeBetween(timeAt(startX), timeAt(clientX), view.nowOfServer());
      if (time !== null) view.setTime(time);
    }

    // Escape ends the drag and nothing else that is open. The button is still down: the click
    // that comes when it is let go is none on what lies under it.
    function onDragKey(event) {
      if (event.key !== "Escape" || drag.band === null) return;
      event.preventDefault();
      event.stopPropagation();
      drag.band.remove();
      Object.assign(drag, { band: null, givenUp: true });
    }

    function endDrag() {
      if (drag === null) return;
      for (const [type, listen] of DRAG_LISTENERS) doc.removeEventListener(type, listen, true);
      drag.band?.remove();
      drag = null;
    }

    // The browser sends it right after the button is let go, to a segment too when the drag began
    // and ended on it.
    function dropClick() {
      const stop = (event) => {
        event.preventDefault();
        event.stopPropagation();
        clearTimer(timer);
        end();
      };
      const end = () => doc.removeEventListener("click", stop, true);
      const timer = setTimer(end, 0);
      doc.addEventListener("click", stop, true);
    }

    return {
      filterNow, isNarrowed, takesTime, buildFilterMenu, buildChips, placeChips, drawFilters, writeInstead, letDrag, endDrag,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, filters: filtersPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = filtersPart;
  }
})();
