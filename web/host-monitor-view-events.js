// The Monitor's tab Events: what needs a look, one sentence per thing, and what happened
// in the range. A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const EVENTS_FAILED_TEXT = "The events could not be read. Trying again.";
  const NO_EVENT_TEXT = "No event in this range";
  const EVENTS_OLD_TEXT = "What happened is not known now.";

  // The columns of each table: the part of a row and its header.

  // The same for what happened.
  const EVENT_COLUMNS = [
    ["when", "When"],
    ["what", "What"],
    ["held", "How long"],
  ];

  function eventsPart(view, kit) {
    const {
      doc, data, tabs, EVENT_ROWS, WARNING_SIGN, element, button, icon, arrange, write, buildTable,
      buildRow,
    } = kit;

    // What needs a look in full: one line, and one sentence per thing.
    function buildLook() {
      view.ui.look = element("section", "look");
      view.ui.look.hidden = true;
      view.ui.look.setAttribute("aria-label", "What needs a look");
      const line = element("p", "look-line");
      view.ui.lookMark = element("span", "look-mark");
      view.ui.lookMark.setAttribute("aria-hidden", "true");
      view.ui.lookText = element("span", "look-text");
      line.append(view.ui.lookMark, view.ui.lookText);
      view.ui.lookList = element("ul", "look-list");
      view.ui.lookList.setAttribute("aria-label", "Things that need a look");
      view.ui.look.append(line, view.ui.lookList);
      return view.ui.look;
    }

    // What happened in the range, behind a line that opens it.
    function buildEvents() {
      view.ui.events = element("section", "events");
      view.ui.events.hidden = true;
      view.ui.events.setAttribute("aria-label", "Events");
      view.ui.eventsToggle = button("events-toggle", "", () => {
        view.eventsOpen = !view.eventsOpen;
        drawEvents();
      });
      view.ui.eventsToggleText = element("span", "events-toggle-text");
      view.ui.eventsToggle.append(icon("chevron-right", "▸"), view.ui.eventsToggleText);
      view.ui.eventsBox = element("div", "events-box");
      view.ui.eventsBox.id = "host-monitor-events";
      view.ui.eventsToggle.setAttribute("aria-controls", view.ui.eventsBox.id);
      view.ui.eventsMessage = element("p", "events-message");
      const { table, list } = buildTable("events", "event-head", "Events", EVENT_COLUMNS);
      Object.assign(view.ui, { eventsTable: table, eventsList: list });
      view.ui.moreEvents = button("more-events", "Show more", showMoreEvents);
      view.ui.eventsBox.append(view.ui.eventsMessage, table, view.ui.moreEvents);
      view.ui.events.append(view.ui.eventsToggle, view.ui.eventsBox);
      return view.ui.events;
    }

    function drawLook() {
      const line = data.watchLine(view.summary, { missedPolls: view.missed });
      const focused = view.ui.look.contains(doc.activeElement);
      view.ui.look.hidden = line === null || view.enlarged !== null;
      if (line) writeLook(line);
      view.drawEmpties();
      // The sentences took the keyboard with them.
      if (focused && (view.ui.look.hidden || view.ui.lookList.hidden || !view.ui.look.contains(doc.activeElement))) view.focusRange();
    }

    function writeLook({ text, items }) {
      view.ui.look.dataset.clear = String(items.length === 0);
      write(view.ui.lookMark, items.length === 0 ? "✓" : WARNING_SIGN);
      write(view.ui.lookText, text);
      const rows = arrange(view.ui.lookList, view.ui.looks, items.map(({ id }) => id), () => {
        const row = { el: element("li", "look-item"), open: null };
        // It takes the keyboard from a press that leads here (openEvents).
        row.el.tabIndex = -1;
        return row;
      });
      items.forEach((item, at) => {
        const row = rows[at];
        const place = item.panel && view.placeOf(item.panel);
        const leads = Boolean(place && !place.hidden && view.offered().includes(tabs.tabOf(item.panel)));
        if (leads !== (row.open !== null)) {
          row.open = leads ? button("look-open", "", () => view.openPlace(item.panel)) : null;
          row.el.replaceChildren(...(leads ? [row.open] : []));
        }
        write(row.open ?? row.el, item.text);
      });
      view.ui.lookList.hidden = items.length === 0;
    }

    // To the top of Events, and the keyboard to the first thing that needs a look, when
    // there is one.
    function openEvents() {
      view.showTab("events");
      view.ui.view.scrollTop = 0;
      const [first] = view.ui.lookList.children;
      if (first && !view.ui.look.hidden) (first.children[0] ?? first).focus({ preventScroll: true });
    }

    // Where something that needs a look leads: without a place to the list of all.
    function tabOfConcern(panel) {
      const home = panel === null ? null : tabs.tabOf(panel);
      return view.offered().includes(home) ? home : "events";
    }

    function openConcern(panel) {
      if (panel === null || tabOfConcern(panel) !== tabs.tabOf(panel)) openEvents();
      else view.openPlace(panel);
    }

    function buildEventRow() {
      const row = buildRow("event", "event", EVENT_COLUMNS, { focusable: false });
      row.sentence = element("span", "event-sentence");
      row.detail = element("span", "event-detail");
      row.what.append(row.sentence, row.detail);
      return row;
    }

    // Those of the chosen range or, until its answer is here, of the one before.
    function drawEvents() {
      const known = view.events !== null || view.eventsFailedRangeS !== null;
      const focused = view.ui.events.contains(doc.activeElement);
      view.ui.events.hidden = view.noEvents || !known || view.enlarged !== null;
      // It goes for good: the keyboard goes on to what is below it.
      if (focused && view.noEvents) view.ui.rangeButtons.find(({ tabIndex }) => tabIndex === 0).focus({ preventScroll: true });
      view.drawEmpties();
      if (view.ui.events.hidden) return;
      const failed = view.eventsFailedRangeS === view.rangeS;
      // An old answer says nothing of the present, so it is not shown as if it did.
      const old = view.events !== null && view.eventsHoldForMs() < 0;
      const told = old ? null : view.events;
      const all = data.eventRows(told, { rangeS: view.eventsRangeS, summary: view.summary, missedPolls: view.missed });
      const unwatched = data.unwatchedText(told, { rangeS: view.eventsRangeS });
      const mark = old ? "not known" : data.unwatchedMark(told, { rangeS: view.eventsRangeS });
      const count = told ? ` (${all.length}${told.truncated ? "+" : ""})` : "";
      write(view.ui.eventsToggleText, `Events${count}${mark ? ` · ${mark}` : ""}`);
      view.ui.eventsToggle.setAttribute("aria-expanded", String(view.eventsOpen));
      view.ui.eventsBox.hidden = !view.eventsOpen;
      view.ui.events.dataset.waiting = String(view.events !== null && view.eventsRangeS !== view.rangeS);
      const nothing = told !== null && all.length === 0 ? `${NO_EVENT_TEXT}.` : "";
      const cut = told?.truncated ? "Only the newest are shown: choose a shorter range." : "";
      const message = [failed ? EVENTS_FAILED_TEXT : "", old ? EVENTS_OLD_TEXT : "", nothing, cut, unwatched].filter(Boolean).join(" ");
      write(view.ui.eventsMessage, message);
      view.ui.eventsMessage.hidden = message === "";
      const next = all.slice(0, view.eventRowsShown);
      const rows = arrange(view.ui.eventsList, view.ui.eventRows, next.map(({ key }) => key), buildEventRow);
      next.forEach(({ when, what, held, detail }, place) => {
        const row = rows[place];
        write(row.when, when);
        write(row.sentence, what);
        write(row.detail, detail);
        row.detail.hidden = detail === "";
        write(row.held, held);
      });
      view.ui.eventsTable.hidden = next.length === 0;
      view.ui.moreEvents.hidden = all.length <= next.length;
    }

    function showMoreEvents() {
      const focused = doc.activeElement === view.ui.moreEvents;
      view.eventRowsShown += EVENT_ROWS;
      drawEvents();
      // The button took the focus with it.
      if (focused && view.ui.moreEvents.hidden) view.ui.eventsToggle.focus({ preventScroll: true });
    }

    return { buildLook, buildEvents, drawLook, openEvents, tabOfConcern, openConcern, drawEvents };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, events: eventsPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = eventsPart;
  }
})();
