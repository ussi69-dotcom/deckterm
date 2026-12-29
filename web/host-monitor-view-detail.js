// The Monitor's detail of a run, of a card and of a service that the host defines, the events,
// and the place of what the Monitor itself reads: a panel beside the shown tab's content or in
// its place, with the way out ("Back" or "Close"), a head and the sections in their order. What
// it says comes from web/host-monitor-detail.js, of what is read from web/host-monitor-reads.js, and of a service
// from web/host-services.js, whose buttons and what they lead to are drawn by
// host-monitor-view-production.js; the events are drawn by host-monitor-view-events.js. Which
// detail is open, and what is asked for it, is in the core.
// Here is also what the lists of the tabs need to lead to a detail and to get the keyboard
// back from it: every such row or button has its key in data-opens, and what it opens in
// data-leads, by which the one whose detail is open beside it is marked.
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  const CANNOT_ASK_TEXT =
    "The runs of the chosen range do not tell which run has this address, and this page cannot ask the server for one run alone.";

  // The columns of each table: the part of a row and its header.
  const RUN_COLUMNS = [
    ["who", "Run"],
    ["model", "Model"],
    ["started", "Started"],
    ["ended", "Ended"],
    ["duration", "Duration"],
  ];
  const HOLDER_COLUMNS = [
    ["who", "Process"],
    ["model", "Model"],
    ["memory", "Memory on this card"],
    ["running", "Running"],
  ];
  // The sections that can have rows, all of a card's detail. Those of what the Monitor reads
  // have the columns that its rules name (addReadTable).
  const TABLES = new Map([
    ["holders", HOLDER_COLUMNS],
    ["release", RUN_COLUMNS],
    ["runs", RUN_COLUMNS],
  ]);

  function detailPart(view, kit) {
    const {
      now, doc, data, details, filters, reads, serviceWords, references, NO_FIGURES, element, button, icon, cardName, arrange, write,
      buildTable, buildRow,
    } = kit;
    const { findRun, runDetail, cardDetail } = details;

    // ------------------------------------------------------------ the ways in

    // Those of the newest answer for the runs, by the runs' keys: with every drawing each
    // segment and each row asks for its own.
    let refs = { answer: null, byKey: new Map() };

    // The reference that leads to the run with this key in the lists; null when the
    // server sent none.
    function refOf(key) {
      if (refs.answer !== view.runs) refs = { answer: view.runs, byKey: new Map() };
      if (!refs.byKey.has(key)) {
        const { runs = [], recorded } = view.runs ?? {};
        const run = runs.find((each) => data.runKey(each) === key) ?? (recorded ?? []).find(({ id }) => id === key);
        refs.byKey.set(key, findRun(view.runs, run?.ref).run === null ? null : run.ref);
      }
      return refs.byKey.get(key);
    }

    // Notes on el which detail it leads to; null: none now.
    function leadTo(el, detail) {
      el.dataset.leads = detail === null ? "" : view.nameOfDetail(detail);
      markLead(el);
    }

    const leadToRun = (el, ref) => leadTo(el, ref === null ? null : { kind: "run", ref });

    // One that was never marked is left without the attribute.
    function markLead(el) {
      const isCurrent = view.isBeside() && el.dataset.leads === view.nameOfDetail(view.detail);
      if ((el.getAttribute("aria-current") === "true") !== isCurrent) el.setAttribute("aria-current", String(isCurrent));
    }

    // What all elements of the tabs are marked by now. One that is made or drawn later marks
    // itself (leadTo).
    let marked = null;

    // After another detail opened beside the tab's content, or the open one was left.
    function markLeads() {
      const next = view.isBeside() ? view.nameOfDetail(view.detail) : null;
      if (next === marked) return;
      marked = next;
      const markIn = (el) => {
        if (el.dataset.leads) markLead(el);
        for (const child of el.children) markIn(child);
      };
      for (const el of view.ui.tabPanels.values()) markIn(el);
    }

    // Can the newest answer for the runs know this holder? Only when it has been listed
    // without a break since before that was asked for: one that came back keeps its id,
    // and the run without an end that the answer has of it is the earlier one.
    const runsKnow = (id) => view.listedSince.get(id) <= view.runsAskedAfter;

    // The same for a holder of now: once the runs have one of it without an end.
    function refOfHolder(id) {
      if (!runsKnow(id)) return null;
      const run = view.runsTold()?.runs.find((each) => each.id === id && data.known(each.endedAtS) === null);
      return run ? refOf(data.runKey(run)) : null;
    }

    // Writes whom a row is about into its cell: as a button to the run's detail while ref
    // is known, else as plain text. row: with its key, and with open, that button or null.
    // place: the name of the list; made(el): what else a new button gets. row.takesKeyboard:
    // the row can have it although it is no stop of the Tab key.
    function writeWho(row, text, ref, { place, made = null }) {
      row.ref = ref;
      if ((ref !== null) !== (row.open !== null)) {
        const focused = row.open !== null && doc.activeElement === row.open;
        row.open = ref === null ? null : button("lead", "", () => view.openDetail({ kind: "run", ref: row.ref }, row.open));
        if (row.open) {
          row.open.dataset.opens = `${place} ${row.key}`;
          made?.(row.open);
        }
        row.who.replaceChildren(...(row.open ? [row.open] : []));
        // The button took the keyboard along; the row has it where it can.
        if (focused && (row.takesKeyboard || row.el.tabIndex >= 0)) row.el.focus({ preventScroll: true });
      }
      if (row.open) leadToRun(row.open, ref);
      write(row.open ?? row.who, text);
    }

    // The first element in el, itself included, that fits and is not hidden, or null.
    function findShown(el, fits) {
      if (el.hidden) return null;
      if (fits(el)) return el;
      for (const child of el.children) {
        const found = findShown(child, fits);
        if (found) return found;
      }
      return null;
    }

    const rowOf = (el) => el?.dataset?.opens ?? null;

    // Gives the keyboard to the row with this key, which may be another element by now.
    // Says whether it has it.
    function focusRow(key) {
      const row = key === null ? null : findShown(view.ui.view, (el) => rowOf(el) === key);
      row?.focus({ preventScroll: true });
      return row !== null && doc.activeElement === row;
    }

    // -------------------------------------------------------------- the panel

    function buildDetail() {
      const el = element("section", "detail");
      el.hidden = true;
      const back = button("detail-back", "", () => view.goBack());
      back.append(icon("chevron-left", "‹"), element("span", "detail-back-text", "Back"));
      const close = button("detail-close", "", () => view.goBack());
      close.append(icon("x", "✕"));
      close.setAttribute("aria-label", "Close");
      close.title = "Close (Esc)";
      close.hidden = true;
      const sign = element("span", "mark");
      sign.setAttribute("aria-hidden", "true");
      const title = element("h3", "detail-title");
      title.id = "host-monitor-detail-title";
      // It takes the keyboard when a detail opens.
      title.tabIndex = -1;
      el.setAttribute("aria-labelledby", title.id);
      const name = element("span", "detail-name");
      const head = element("div", "detail-head");
      head.append(back, sign, title, name, close);
      const only = element("div", "detail-only");
      only.setAttribute("role", "group");
      only.setAttribute("aria-label", "Filter");
      const lines = element("div", "detail-lines");
      const facts = element("dl", "detail-facts");
      const message = element("p", "detail-message");
      const sections = element("div", "detail-sections");
      const events = view.buildHappened();
      el.append(head, only, lines, facts, message, events, sections);
      marked = null;
      view.ui.detail = {
        el, back, close, sign, title, name, message, events,
        // The buttons that narrow the Monitor to what this detail is of.
        only, shownOnly: new Map(),
        lines, shownLines: new Map(),
        facts, shownFacts: new Map(),
        // The buttons to a run's cards, which stand in place of the fact's text.
        cards: element("span", "detail-cards"), shownCards: new Map(),
        sections, shownSections: new Map(),
        // The charts of the section "time", by their request and their name.
        shownCharts: new Map(),
      };
      return el;
    }

    // closes: whether the way out leaves every detail at once ("Close"), else one step ("Back").
    function drawWayOut(closes) {
      const { back, close } = view.ui.detail;
      const [shown, other] = closes ? [close, back] : [back, close];
      const focused = doc.activeElement === other;
      shown.hidden = false;
      other.hidden = true;
      if (focused) shown.focus({ preventScroll: true });
    }

    // Before another detail is drawn: nothing of the one before stays.
    function resetDetail() {
      const { only, shownOnly, lines, shownLines, facts, shownFacts, cards, shownCards, sections, shownSections } = view.ui.detail;
      for (const shown of [shownOnly, shownLines, shownFacts, shownCards, shownSections]) shown.clear();
      for (const el of [only, lines, facts, cards, sections]) el.replaceChildren();
    }

    const focusDetail = () => view.ui.detail.title.focus({ preventScroll: true });

    // Without its sections it has only a word on why they are not there. The events have none:
    // their two parts are drawn with every summary, open or not.
    const detailIsWhole = () => view.detail?.kind === "events" || view.ui.detail.shownSections.size > 0;

    // Once the detail's run is here, or here again: what had to wait for it, once. Who has
    // scrolled or moved the keyboard meanwhile stays there.
    function restoreDetail() {
      if (view.unrestored === null || !detailIsWhole()) return;
      const { scrollTop, row } = view.unrestored;
      view.unrestored = null;
      const scroller = view.detailScroller();
      if (scroller.scrollTop === 0) scroller.scrollTop = scrollTop;
      if (doc.activeElement === view.ui.detail.title) focusRow(row);
    }

    // Items without a key of their own, by their places.
    const inOrder = (parent, shown, items, build) => arrange(parent, shown, [...items.keys()], build);

    function drawTexts(parent, shown, texts, name) {
      const rows = inOrder(parent, shown, texts, () => ({ el: element("p", name) }));
      texts.forEach((text, place) => write(rows[place].el, text));
      parent.hidden = texts.length === 0;
    }

    function buildFact() {
      const el = element("div", "detail-fact");
      const value = element("dd", "detail-value");
      const fact = { el, value, label: element("dt", "detail-label"), text: element("span", "detail-text"), more: element("span", "detail-more") };
      value.append(fact.text, fact.more);
      el.append(fact.label, value);
      return fact;
    }

    function drawFacts(parent, shown, facts) {
      const rows = inOrder(parent, shown, facts, buildFact);
      facts.forEach(({ id, label, text, detail }, place) => {
        const row = rows[place];
        row.el.dataset.fact = id;
        write(row.label, label);
        write(row.text, text);
        write(row.more, detail);
        row.more.hidden = detail === "";
      });
      parent.hidden = facts.length === 0;
      return rows;
    }

    function buildCardLink(card) {
      const el = button("detail-card", "", () => view.openDetail({ kind: "card", index: card.index }, el));
      el.dataset.opens = `head card ${card.index}`;
      el.append(cardName("detail-card-name", card));
      return { el };
    }

    // told: { id, text, isOn, press } of each; what is on is taken away by another press.
    function drawOnly(told) {
      const { only, shownOnly } = view.ui.detail;
      const rows = arrange(only, shownOnly, told.map(({ id }) => id), () => {
        const row = { press: null };
        row.el = button("only", "", () => row.press());
        return row;
      });
      told.forEach(({ text, isOn, press }, place) => {
        const row = rows[place];
        row.press = press;
        write(row.el, text);
        row.el.setAttribute("aria-pressed", String(isOn));
        row.el.title = isOn ? "Remove this filter" : "";
      });
      only.hidden = told.length === 0;
    }

    function drawHead({ title, name, mark, token, lines, facts, cards }) {
      const ui = view.ui.detail;
      write(ui.title, title);
      write(ui.name, name);
      ui.name.hidden = name === "";
      write(ui.sign, mark);
      ui.sign.hidden = mark === "";
      ui.sign.style.color = token ? `var(${token})` : "";
      drawTexts(ui.lines, ui.shownLines, lines.filter(Boolean), "detail-line");
      const rows = drawFacts(ui.facts, ui.shownFacts, facts);
      drawFactCards(rows, facts, cards);
    }

    // The cards of the fact "cards" as buttons in place of its text; a detail has one such fact.
    function drawFactCards(rows, facts, cards) {
      const ui = view.ui.detail;
      const place = facts.findIndex(({ id }) => id === "cards");
      if (place === -1) return;
      rows[place].text.hidden = cards.length > 0;
      if (!rows[place].value.contains(ui.cards)) rows[place].value.append(ui.cards);
      const named = new Map(cards.map((card) => [card.index, card]));
      arrange(ui.cards, ui.shownCards, [...named.keys()], (index) => buildCardLink(named.get(index)));
      ui.cards.hidden = cards.length === 0;
    }

    function buildSectionOf(id) {
      const el = element("section", "detail-section");
      el.dataset.section = id;
      const heading = element("h4", "detail-heading");
      heading.id = `host-monitor-detail-${id}`;
      el.setAttribute("aria-labelledby", heading.id);
      const section = {
        el, heading, tab: null, detail: null,
        empty: element("p", "detail-empty"),
        parts: element("div", "detail-parts"), shownParts: new Map(),
        link: button("detail-link", "", () => {
          if (section.detail === null) view.showTab(section.tab);
          else view.openDetail(section.detail, section.link);
        }),
        intro: null, table: null, caption: null, charts: null, press: null,
      };
      el.append(heading, section.empty);
      // What can be done with a service stands above the word on why there is no more.
      if (id === "service-actions") {
        section.press = view.buildPress(heading);
        el.insertBefore(section.press, section.empty);
      }
      if (TABLES.has(id)) {
        const columns = TABLES.get(id);
        const { table, list } = buildTable("detail-rows", "detail-column", "", columns);
        table.dataset.rows = id === "holders" ? "holders" : "runs";
        Object.assign(section, { table, list, columns, rows: new Map() });
        el.append(table);
      }
      el.append(section.parts);
      if (id === "time") {
        section.charts = element("div", "detail-charts");
        el.append(section.charts);
      }
      el.append(section.link);
      return section;
    }

    // A table of what the Monitor reads, named by a caption that is only read out: the
    // heading above it says the same.
    function addReadTable(section, id) {
      const columns = reads.READ_COLUMNS;
      const { table, list } = buildTable("detail-rows", "detail-column", "", columns);
      table.dataset.rows = "reads";
      const caption = element("caption", "detail-rows-caption");
      caption.id = `host-monitor-detail-${id}-caption`;
      table.setAttribute("aria-labelledby", caption.id);
      table.insertBefore(caption, table.children[0]);
      Object.assign(section, { table, list, columns, caption, rows: new Map() });
      section.el.insertBefore(table, section.parts);
    }

    // The line above a section's rows; most sections have none.
    function drawIntro(section, text) {
      if (section.intro === null) {
        if (text === "") return;
        section.intro = element("p", "detail-note");
        section.el.insertBefore(section.intro, section.empty);
      }
      write(section.intro, text);
      section.intro.hidden = text === "";
    }

    function drawRows({ table, list, columns, caption, rows: shown }, { id, heading, rows: told }) {
      if (caption) write(caption, heading);
      else table.setAttribute("aria-label", heading);
      table.hidden = told.length === 0;
      const rows = arrange(list, shown, told.map(({ key }) => key), (key) =>
        Object.assign(buildRow("detail-row", "detail-cell", columns, { focusable: false }), { key, open: null }),
      );
      told.forEach((row, place) => {
        for (const [part] of columns) if (part !== "who") write(rows[place][part], row[part]);
        // What is read leads nowhere: it has no such cell.
        if (rows[place].who) writeWho(rows[place], row.who, row.ref, { place: id });
      });
    }

    function buildPartOf() {
      const el = element("div", "detail-part");
      const part = {
        el,
        heading: element("h5", "detail-part-heading"),
        facts: element("dl", "detail-facts"), shownFacts: new Map(),
        notes: element("div", "detail-notes"), shownNotes: new Map(),
      };
      el.append(part.heading, part.facts, part.notes);
      return part;
    }

    function drawSection(section, told) {
      write(section.heading, told.heading);
      drawIntro(section, told.intro ?? "");
      write(section.empty, told.empty);
      section.empty.hidden = told.empty === "";
      if (section.press) view.drawPress(told);
      if (section.table === null && told.rows.length > 0) addReadTable(section, told.id);
      if (section.table) drawRows(section, told);
      const parts = inOrder(section.parts, section.shownParts, told.parts, buildPartOf);
      told.parts.forEach(({ heading, facts, notes }, place) => {
        const part = parts[place];
        write(part.heading, heading);
        part.heading.hidden = heading === "";
        const rows = drawFacts(part.facts, part.shownFacts, facts);
        if (told.cards) drawFactCards(rows, facts, told.cards);
        drawTexts(part.notes, part.shownNotes, notes, "detail-note");
      });
      section.parts.hidden = told.parts.length === 0;
      if (section.charts) {
        const charts = told.charts ?? [];
        view.drawDetailCharts(section.charts, charts);
        // They take the whole width; a sentence alone does not.
        section.el.dataset.charts = String(charts.length > 0);
      }
      section.tab = told.link?.tab ?? null;
      section.detail = told.link?.detail ?? null;
      // The way back finds it by this.
      if (section.detail !== null) section.link.dataset.opens = `${told.id} link`;
      section.link.hidden = section.detail === null && (section.tab === null || !view.offered().includes(section.tab));
      write(section.link, told.link?.text ?? "");
    }

    // ---------------------------------------------------------- what it shows

    // readsAsk: what is still to be asked for of what was read during a run, or null.
    // only: what drawOnly() takes.
    const PLAIN = { only: [], name: "", mark: "", token: "", lines: [], facts: [], cards: [], message: "", sections: [], readsAsk: null, muted: false };

    // The newest answer for the runs, as both details take it.
    function runsAndRange() {
      const runs = view.runsTold();
      return { runs, range: runs && view.runRange(runs) };
    }

    // What was answered for the figures over time; null: this page cannot ask for them.
    const historyTold = () => (view.noSpans ? null : view.spans);

    // Before the first summary: that it is on its way, or that the server does not answer.
    const waitingText = () => data.stateLine(null, { missedPolls: view.missed }).text;

    // What the Monitor read during this run, by what is known for the ask that belongs to it.
    // nowS: the server's time of now, as the newest answers have it.
    function tellRunReads(run, times, nowS) {
      const ofNow = { nowS, intervalMs: view.summary.intervalMs, example: view.summary.provider === "synthetic" };
      const { answer = null, answered = null, failed = false } = view.runReadsFor(reads.runReads(run, times, ofNow).ask) ?? {};
      return reads.runReads(run, times, { ...ofNow, answer, asked: answered, failed });
    }

    function tellReads() {
      const { answer = null, failed = false } = view.readsNow ?? {};
      // Whether the server tells it is known with the first summary.
      const waits = view.summary === null;
      const { title, text, lines, facts, sections } = reads.readsDetail(answer, { failed, told: waits || view.tellsReads() });
      return { ...PLAIN, title, lines, facts, sections, message: waits ? waitingText() : text };
    }

    // The filters that this run gives: its model, when it is known, and the time that it took.
    function onlyOfRun(run) {
      const model = data.modelNameOf(run);
      const own = view.takesTime() ? filters.timeOfRun(run, view.nowOfServer()) : null;
      const [ofModel, ofTime] = [model !== null && view.model === model, filters.isTimeOfRun(view.time, own)];
      return [
        ...(model === null ? [] : [{ id: "model", text: "Only this model", isOn: ofModel, press: () => view.setModel(ofModel ? null : model) }]),
        ...(own === null ? [] : [{ id: "time", text: "Only this time", isOn: ofTime, press: () => view.setTime(ofTime ? null : own.time) }]),
      ];
    }

    function onlyOfCard(index) {
      const isOn = view.mode === index;
      return [{ id: "card", text: "Only this card", isOn, press: () => view.setMode(isOn ? data.USUAL_MODE : index) }];
    }

    function tellRun() {
      if (view.summary === null) return { ...PLAIN, title: "Run", message: waitingText() };
      const { runs, range } = runsAndRange();
      const oneRange = view.one && view.oneRange();
      let readsAsk = null;
      const readsOf = (run, times) => {
        // The run is from one of these two answers.
        const nowS = Math.max(range?.toS ?? 0, (oneRange ?? view.one)?.toS ?? 0);
        const { ask, section } = tellRunReads(run, times, nowS);
        readsAsk = ask;
        return section;
      };
      const told = runDetail(view.detail.ref, {
        runs,
        range,
        one: view.one,
        oneRange,
        failed: view.oneFailed || (view.noOne && view.runsFailedRangeS === view.rangeS),
        figure: view.compareFigure,
        references,
        summary: view.summary,
        history: historyTold(),
        spansIgnored: view.spansIgnored,
        reads: view.tellsRunReads() ? readsOf : null,
      });
      if (told.state !== "shown") {
        const cannotAsk = told.state === "loading" && view.noOne && !view.runsComing();
        return { ...PLAIN, title: "Run", message: cannotAsk ? CANNOT_ASK_TEXT : told.text };
      }
      // Asked for by its record's reference: the address gets the run's own.
      if (told.ref !== view.detail.ref) view.renameDetail(told.ref);
      const { line, why, id } = told.case;
      return {
        ...PLAIN,
        only: onlyOfRun(told.run),
        title: told.head.title,
        // Why no record is known stands in the section about its validity.
        lines: [line, id === "recorded" ? why : "", told.note],
        facts: told.head.facts,
        cards: told.head.cards,
        sections: told.sections,
        readsAsk,
      };
    }

    // A card that was seen before and is not in the reading, in the words of Overview.
    function lostCard(index) {
      const reported = (view.summary.gpus ?? []).some((gpu) => gpu.index === index);
      if (reported || !view.seen.has(index)) return null;
      const line = data.stateLine(view.summary, { missedPolls: view.missed, nowMs: now() });
      return { gpu: { ...view.seen.get(index).gpu, ...NO_FIGURES }, note: view.cardNote({ index, live: false }, false, line) };
    }

    function tellCard() {
      const { index } = view.detail;
      const { summary, missed: missedPolls } = view;
      if (summary === null) {
        const { label, mark, token } = data.namedCard(index);
        return { ...PLAIN, only: onlyOfCard(index), title: label, mark, token, message: waitingText() };
      }
      const events = view.noEvents ? null : view.events;
      const { head, sections } = cardDetail(index, {
        summary, missedPolls, ...runsAndRange(), told: runsKnow, events, lost: lostCard(index),
        lastHeld: view.lastHeld.get(index) ?? null, history: historyTold(), spansIgnored: view.spansIgnored,
      });
      const { title, name, mark, token } = head;
      return { ...PLAIN, only: onlyOfCard(index), title, name, mark, token, lines: [head.text, head.note], sections };
    }

    // The run of the holder that belongs to this service, while the Monitor sees one. Which
    // holder that is says the table of the holders: the one that gets the service's name.
    function runRefOf(service) {
      const holders = view.summary.holders;
      const unnamed = data.holderRows(holders);
      const own = data.holderRows(holders, [service]).find(({ who }, place) => who !== unnamed[place].who);
      return own ? refOfHolder(own.id) : null;
    }

    function tellService() {
      const { name } = view.detail;
      if (view.summary === null) return { ...PLAIN, title: name, message: waitingText() };
      const { answer = null, failed = false } = view.serviceNow ?? {};
      const runRef = answer?.service ? runRefOf(answer.service) : null;
      const nowMs = view.serverNow(view.serviceNow);
      const told = serviceWords.detailView(answer, { name, summary: view.summary, nowMs, failed, runRef });
      const { title, line, sentence, muted, cards, sections } = told;
      return {
        ...PLAIN,
        title,
        lines: [line],
        // Where the first section says it already it is not said twice.
        message: sections[0]?.empty === sentence ? "" : sentence,
        muted,
        sections: view.pressedSections(sections).map((section) => (section.id === "service-about" ? { ...section, cards } : section)),
      };
    }

    const tellEvents = () => ({ ...PLAIN, title: "Events", message: view.eventsMessage() });

    const TELLERS = { run: tellRun, card: tellCard, reads: tellReads, service: tellService, events: tellEvents };

    function drawDetail() {
      if (view.detail === null) return;
      const { el, message, events, sections, shownSections } = view.ui.detail;
      const held = doc.activeElement;
      const focused = el.contains(held);
      const before = detailIsWhole() ? { scrollTop: view.detailScroller().scrollTop, row: focused ? rowOf(held) : null } : null;
      const told = TELLERS[view.detail.kind]();
      el.dataset.kind = view.detail.kind;
      el.dataset.muted = String(told.muted);
      events.hidden = view.detail.kind !== "events";
      drawHead(told);
      drawOnly(told.only);
      write(message, told.message);
      message.hidden = told.message === "";
      const time = told.sections.find(({ id }) => id === "time");
      // Before their section goes, or they would go on without a place.
      if (!time?.charts) view.endDetailCharts();
      const shown = arrange(sections, shownSections, told.sections.map(({ id }) => id), buildSectionOf);
      told.sections.forEach((section, place) => drawSection(shown[place], section));
      if (focused) {
        // What only changed its place gets the keyboard back; when it is gone, the heading.
        if (findShown(el, (each) => each === held) === null) {
          if (!view.passFocus(held)) focusDetail();
        } else if (doc.activeElement !== held) held.focus({ preventScroll: true });
      }
      if (before !== null && !detailIsWhole()) {
        // Its run left the runs' answer and is asked for by itself now.
        view.unrestored ??= before;
        view.detailScroller().scrollTop = 0;
      }
      restoreDetail();
      // Drawn with every summary, this is also the clock of what is asked for again.
      view.askSpans(time?.asks ?? []);
      view.askRunReads(told.readsAsk);
      view.askReadsWhenDue();
    }

    return {
      refOf, refOfHolder, runsKnow, leadTo, leadToRun, markLeads, writeWho, rowOf, focusRow, buildDetail, drawWayOut, resetDetail, focusDetail,
      detailIsWhole, drawDetail, drawTexts,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, detail: detailPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = detailPart;
  }
})();
