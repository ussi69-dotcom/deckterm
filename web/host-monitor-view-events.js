// The Monitor's detail "Events": what needs a look, one sentence per thing, and what happened
// in the range. It stands beside the shown tab or in its place, as every detail (the frame is
// in web/host-monitor-view-detail.js), and the events are asked for only while it is open.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const EVENTS_FAILED_TEXT = "The events could not be read. Trying again.";
  const NO_EVENT_TEXT = "No event in this range";
  const EVENTS_OLD_TEXT = "The event history is not known now.";

  // The columns of the table of what happened: the part of a row and its header.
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

    // The two parts of the detail, built once.
    function buildHappened() {
      const el = element("div", "detail-events");
      el.hidden = true;
      el.append(buildLook(), buildEvents());
      return el;
    }

    // What needs a look in full: one line, and one sentence per thing.
    function buildLook() {
      view.ui.look = element("section", "look");
      view.ui.look.hidden = true;
      view.ui.look.setAttribute("aria-label", "Alerts");
      const line = element("p", "look-line");
      view.ui.lookMark = element("span", "look-mark");
      view.ui.lookMark.setAttribute("aria-hidden", "true");
      view.ui.lookText = element("span", "look-text");
      line.append(view.ui.lookMark, view.ui.lookText);
      view.ui.lookList = element("ul", "look-list");
      view.ui.lookList.setAttribute("aria-label", "Alerts");
      view.ui.look.append(line, view.ui.lookList);
      return view.ui.look;
    }

    // What happened in the range, behind a line that opens it.
    function buildEvents() {
      view.ui.events = element("section", "events");
      view.ui.events.hidden = true;
      view.ui.events.setAttribute("aria-label", "Event history");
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
      const { table, list } = buildTable("events", "event-head", "Event history", EVENT_COLUMNS);
      Object.assign(view.ui, { eventsTable: table, eventsList: list });
      view.ui.moreEvents = button("more-events", "Show more", showMoreEvents);
      view.ui.eventsBox.append(view.ui.eventsMessage, table, view.ui.moreEvents);
      view.ui.events.append(view.ui.eventsToggle, view.ui.eventsBox);
      return view.ui.events;
    }

    function drawLook() {
      const line = data.watchLine(view.summary, { missedPolls: view.missed });
      const focused = view.ui.look.contains(doc.activeElement);
      view.ui.look.hidden = line === null;
      if (line) writeLook(line);
      // The sentences took the keyboard with them.
      if (focused && (view.ui.look.hidden || view.ui.lookList.hidden || !view.ui.look.contains(doc.activeElement))) view.focusDetail();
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
        const leads = item.panel !== undefined && view.isThere(item.panel);
        if (leads !== (row.open !== null)) {
          row.open = leads ? button("look-open", "", () => view.openPlace(item.panel)) : null;
          row.el.replaceChildren(...(leads ? [row.open] : []));
        }
        write(row.open ?? row.el, item.text);
      });
      view.ui.lookList.hidden = items.length === 0;
    }

    // Opens the events, and the keyboard goes to the first thing that needs a look, when there
    // is one. el: the button that leads there.
    function openEvents(el) {
      view.openDetail({ kind: "events" }, el);
      const [first] = view.ui.lookList.children;
      if (first && !view.ui.look.hidden) (first.children[0] ?? first).focus({ preventScroll: true });
    }

    // The tab that something that needs a look leads to; null: it has no place of its own and
    // leads to the events.
    const tabOfConcern = (panel) => (panel === null ? null : tabs.tabOf(panel));

    // el: the button with its sentence.
    function openConcern(panel, el) {
      if (tabOfConcern(panel) === null) openEvents(el);
      else view.openPlace(panel);
    }

    // Why there is neither of the two parts.
    function eventsMessage() {
      if (!view.ui.look.hidden || !view.ui.events.hidden) return "";
      if (view.summary && view.noEvents) return "This server sends no event history";
      return view.summary === null ? data.stateLine(null, { missedPolls: view.missed }).text : "Loading";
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
      view.ui.events.hidden = view.noEvents || !known;
      // It goes for good, and must not take the keyboard along.
      if (focused && view.noEvents) view.focusDetail();
      if (view.ui.events.hidden) return;
      const failed = view.eventsFailedRangeS === view.rangeS;
      // An old answer says nothing of the present, so it is not shown as if it did.
      const old = view.events !== null && view.eventsHoldForMs() < 0;
      const whole = old ? null : view.events;
      const told = data.eventsInTime(whole, view.time);
      const rowsOf = (answer) => data.eventRows(answer, { rangeS: view.eventsRangeS, summary: view.summary, missedPolls: view.missed });
      const all = rowsOf(told);
      const unwatched = data.unwatchedText(told, { rangeS: view.eventsRangeS });
      const mark = old ? "not known" : data.unwatchedMark(told, { rangeS: view.eventsRangeS });
      const count = told ? ` (${all.length}${told.truncated ? "+" : ""})` : "";
      write(view.ui.eventsToggleText, `Event history${count}${mark ? ` · ${mark}` : ""}`);
      view.ui.eventsToggle.setAttribute("aria-expanded", String(view.eventsOpen));
      view.ui.eventsBox.hidden = !view.eventsOpen;
      view.ui.events.dataset.waiting = String(view.events !== null && view.eventsRangeS !== view.rangeS);
      // Of a time before the answer it is not known whether something happened.
      const knownFrom = data.knownFromText(told, { rangeS: view.eventsRangeS, time: view.time }, "Events");
      const isEmpty = told !== null && all.length === 0 && knownFrom === "";
      const nothing = isEmpty && view.time !== null && rowsOf(whole).length > 0;
      const none = isEmpty && !nothing ? `${NO_EVENT_TEXT}.` : "";
      const cut = told?.truncated ? "Only the newest are shown: choose a shorter range." : "";
      const message = [failed ? EVENTS_FAILED_TEXT : "", old ? EVENTS_OLD_TEXT : "", none, cut, knownFrom, unwatched].filter(Boolean).join(" ");
      view.writeInstead(view.ui.eventsMessage, { nothing, text: message });
      view.ui.eventsMessage.hidden = message === "" && !nothing;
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

    return { buildHappened, drawLook, openEvents, tabOfConcern, openConcern, eventsMessage, drawEvents };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, events: eventsPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = eventsPart;
  }
})();
