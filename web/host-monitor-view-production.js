// The services that the host defines, and their control: the list on Overview, below the charts
// and only where the server tells of them, and in the detail of a service what can be done with
// it, from the press on "Start…", "Stop…" or "Restart…" over the preview to the result (design:
// docs/plans/2026-12-25-host-monitor-services-design.md, part 5). What it says, which buttons
// there are and whether a result is final comes from web/host-services.js; the detail around it
// is drawn by host-monitor-view-detail.js, and the core asks for the list and the service.
//
// AN ACTION IS SENT AT ONE PLACE, act(): only by a press on the acting button, only while the
// words say that this button is there, and once per preview, as the step changes before anything
// is sent. A preview has no address: it is lost with the place, and with a reload.
//
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  // The two sections of the detail that this file knows by name.
  const STATE = "service-state";
  const ACTIONS = "service-actions";
  // A sign beside the word of each ground.
  const SIGNS = { met: "✓", "not-met": "✕", "not-known": "?", "not-looked-at": "–" };
  // So long the acting button of a new preview takes no press: a quick second tap on the button
  // before it can land there, and not every browser counts taps.
  const NO_PRESS_MS = 500;

  function productionPart(view, kit) {
    const {
      setTimer, clearTimer, doc, data, tabs, serviceWords, tooltipOf, createRequest, postServicePreview, postServiceAct,
      onNotice, WARNING_SIGN, element, button, cardName, arrange, write, buildSection, buildTable, buildRow,
    } = kit;
    // Without its words the part is built and never shown.
    const { TITLE, LIST_COLUMNS } = serviceWords ?? { TITLE: "", LIST_COLUMNS: [] };

    // ------------------------------------------------------------- the list

    function buildProduction() {
      const { el, header } = buildSection("production", TITLE, TITLE);
      el.tabIndex = -1;
      header.children[0].title = tooltipOf("monitor-services");
      const line = element("span", "production-line");
      header.append(line);
      const sentence = element("p", "production-sentence");
      const { table, list } = buildTable("production", "defined-head", TITLE, LIST_COLUMNS);
      el.append(sentence, table);
      view.ui.production = { el, line, sentence, table, list, rows: new Map() };
      return el;
    }

    // Its name opens the detail. Nothing in a row acts on the service.
    function buildServiceRow(name) {
      const row = buildRow("defined", "defined", LIST_COLUMNS, { focusable: false });
      row.open = button("lead", name, () => view.openDetail({ kind: "service", name }, row.open));
      row.open.dataset.opens = `service ${name}`;
      view.leadTo(row.open, { kind: "service", name });
      row.name.append(row.open);
      row.sign = element("span", "defined-sign", WARNING_SIGN);
      row.sign.setAttribute("aria-hidden", "true");
      row.lookText = element("span", "defined-look-text");
      row.look.append(row.sign, row.lookText);
      return Object.assign(row, { shownStates: "", shownCards: "" });
    }

    // One line; on a narrow page the style sheet puts the four below each other.
    function drawStates(row, states) {
      const next = JSON.stringify(states);
      if (next === row.shownStates) return;
      row.shownStates = next;
      row.state.replaceChildren(
        ...states.flatMap((text, place) => [
          ...(place === 0 ? [] : [element("span", "defined-between", " · ")]),
          element("span", "defined-state-text", text),
        ]),
      );
    }

    function drawServiceCards(row, name, cards) {
      const next = cards.map(({ index }) => index).join();
      if (next === row.shownCards) return;
      row.shownCards = next;
      const focused = row.cards.contains(doc.activeElement);
      row.cards.replaceChildren(
        ...cards.map((card) => {
          const el = button("holder-open", "", () => view.openDetail({ kind: "card", index: card.index }, el));
          el.dataset.opens = `service ${name} card ${card.index}`;
          view.leadTo(el, { kind: "card", index: card.index });
          el.title = `Details of ${card.label}`;
          el.append(cardName("holder-card", card));
          return el;
        }),
      );
      if (focused) row.open.focus({ preventScroll: true });
    }

    function drawProduction() {
      if (!view.tellsServices()) return;
      const { el, line, sentence, table, list, rows: shown } = view.ui.production;
      const { answer = null, failed = false } = view.servicesNow ?? {};
      const told = serviceWords.listView(answer, { summary: view.summary, nowMs: view.serverNow(view.servicesNow), failed });
      const held = doc.activeElement;
      const focused = table.contains(held);
      write(line, told.line);
      write(sentence, told.sentence);
      sentence.hidden = told.sentence === "";
      el.dataset.muted = String(told.muted);
      const rows = arrange(list, shown, told.rows.map(({ key }) => key), buildServiceRow);
      told.rows.forEach(({ name, states, cards, model, since, look, needsLook }, place) => {
        const row = rows[place];
        drawStates(row, states);
        drawServiceCards(row, name, cards);
        write(row.model, model);
        write(row.since, since);
        write(row.lookText, look);
        row.sign.hidden = !needsLook;
        row.look.dataset.look = String(needsLook);
        // What a narrow column cuts.
        row.open.title = name;
        row.model.title = model;
        row.lookText.title = look;
      });
      table.hidden = told.rows.length === 0;
      // The row that had the keyboard is gone.
      if (focused && (table.hidden || !(table.contains(held) || table.contains(doc.activeElement)))) el.focus({ preventScroll: true });
    }

    // Those of the newest list, for the names beside the holders; null: not known.
    const definedServices = () => (view.tellsServices() ? (view.servicesNow?.answer?.list ?? null) : null);

    // ------------------------------------------- from the button to the result

    // view.press is null, or what was pressed in the open detail:
    //   step: "asking" (the host is asked what it would do), "preview" (it said so), "sending"
    //     (the acting button was pressed) or "result".
    //   name, verb. preview: the answer. askedAt, cameAt: the page's moments of the question and of
    //   the answer. isReady: whether the acting button takes a press yet. told: the preview as it
    //   was drawn at the press; sentAt, sentAtMs: when that was, on the page and by the server's
    //   clock.
    //   result, and later: what the words say of the answer and of what became of it.
    //   isFollowed: whether more is to come of it. isBehind: whether what is known of the service
    //   is from before the answer, so that no button may go by it.

    // The actions without an answer, by the service's name. They outlast their detail.
    const underWay = new Map();
    let oldTimer = null;
    let readyTimer = null;
    // The section "service-actions" as it was told last, without what stands in it.
    let bare = null;

    const pauseNow = () => serviceWords.pauseOf(view.summary, view.serviceNow?.answer?.state ?? null);

    // The server's time of now, by the preview. How long its answer was on the way is not known
    // and counts as its age, so that it is never taken for younger than it is.
    const nowBy = ({ preview, askedAt }) => preview.atMs + view.passedSince(askedAt);

    function previewTold(own) {
      const { may = null } = view.serviceNow?.answer ?? {};
      // The mode is that of the preview: the server can have been started anew since the detail was read.
      return serviceWords.servicePreview(own.preview, own.verb, { mode: own.preview.mode, mayAct: may?.act === true, nowMs: nowBy(own) });
    }

    function stopOldTimer() {
      if (oldTimer !== null) clearTimer(oldTimer);
      oldTimer = null;
    }

    function stopReadyTimer() {
      if (readyTimer !== null) clearTimer(readyTimer);
      readyTimer = null;
    }

    // Another place is shown, or this look is over: a look is lost with it. name: that of the
    // service whose detail is shown now, or null; an action of it that is under way is told there.
    function turnPress(name) {
      stopOldTimer();
      stopReadyTimer();
      view.press = name === null ? null : (underWay.get(name) ?? null);
    }

    // Draws the preview once more at the moment when it is too old to be acted on; asks for nothing.
    function waitForOld(own) {
      stopOldTimer();
      const leftMs = serviceWords.LOOK_OLD_MS - view.passedSince(own.askedAt);
      if (leftMs < 0) return;
      oldTimer = setTimer(() => {
        oldTimer = null;
        if (view.press !== own || own.step !== "preview") return;
        waitForOld(own);
        view.drawDetail();
      }, leftMs + 1);
    }

    // Draws the preview once more when its acting button takes a press. It only enables the button.
    function waitForReady(own) {
      stopReadyTimer();
      readyTimer = setTimer(() => {
        readyTimer = null;
        if (view.press !== own || own.step !== "preview") return;
        own.isReady = true;
        view.drawDetail();
      }, NO_PRESS_MS);
    }

    // The keyboard was on held, which went with the last drawing. From the acting button it goes
    // to what took its place; says whether it did.
    function passFocus(held) {
      const { act: acting, again } = view.ui.press ?? {};
      if (acting === undefined || held !== acting || again.hidden) return false;
      again.focus();
      return true;
    }

    // Draws the detail and gives the keyboard to what to() names, unless somebody has taken it
    // elsewhere meanwhile. A button that is hidden or off may have given it away. Before the first
    // summary of a Monitor that was opened again the section is not drawn: then to() names nothing.
    function drawAndFocus(to) {
      const held = doc.activeElement;
      const { el = null, heading = null } = view.ui.press ?? {};
      const isHere = !held || held === doc.body || held === heading || Boolean(el?.contains(held));
      view.drawDetail();
      if (isHere) to()?.focus();
    }

    // Asks the host once what this would do. Nothing is started or stopped by it.
    async function ask(verb) {
      if (view.press?.step === "asking" || view.press?.step === "sending") return;
      const { name } = view.detail;
      const own = {
        step: "asking", name, verb, preview: null, askedAt: view.moment(), cameAt: null, isReady: false, told: null, sentAt: null, sentAtMs: null,
        result: null, later: null, isFollowed: false, isBehind: false,
      };
      turnPress(null);
      view.press = own;
      const asking = createRequest().send(() => [postServicePreview(name)]);
      view.drawDetail();
      view.ui.press.line.focus();
      const [{ ok, status, body }] = await asking;
      // Cancelled, or left: nobody waits for it.
      if (view.press !== own) return;
      if (ok && data.known(body?.atMs) !== null && typeof body.id === "string" && body.decisions) {
        Object.assign(own, { step: "preview", preview: { ...body, name }, cameAt: view.moment() });
        // What stands around the preview is what it was decided on.
        takeService(name, body.service);
        waitForOld(own);
        waitForReady(own);
        // Never to the acting button.
        drawAndFocus(() => view.ui.press.heading);
        return;
      }
      const nowMs = view.serverNow(view.serviceNow);
      own.step = "result";
      // An answer that is no preview is as good as none.
      own.result = serviceWords.resultView({ verb, route: "preview", status: ok ? 0 : status, body, nowMs, pause: pauseNow() });
      drawAndFocus(() => view.ui.press.line);
    }

    // THE ONLY PLACE THAT SENDS AN ACTION. It is called by the acting button and by nothing else.
    async function act() {
      const own = view.press;
      if (own?.step !== "preview" || !own.isReady) return;
      // As of this moment: the button may have been drawn before the look got old or the pause came.
      const told = previewTold(own);
      if (!told.act.isThere || pauseNow() !== null) {
        view.drawDetail();
        return;
      }
      // From here on no press finds a preview, so this one sends one action.
      own.step = "sending";
      own.told = told;
      own.sentAt = view.moment();
      // Never later than it was, as the server's row of it is looked for from then on.
      own.sentAtMs = own.preview.atMs + view.passedSince(own.cameAt);
      underWay.set(own.name, own);
      stopOldTimer();
      const asking = createRequest().send(() => [postServiceAct({ name: own.name, verb: told.act.verb, preview: told.act.id })]);
      // The button is off in this same turn, and the keyboard is not on it any more.
      view.drawDetail();
      view.ui.press.line.focus();
      const [{ status, body }] = await asking;
      underWay.delete(own.name);
      own.step = "result";
      own.result = serviceWords.resultView({ verb: own.verb, route: "act", status, body, nowMs: nowBy(own), pause: pauseNow() });
      if (view.press !== own) {
        tellLeft(own);
        return;
      }
      own.isFollowed = own.result.isOpen;
      own.isBehind = !takeService(own.name, body?.service);
      drawAndFocus(() => view.ui.press?.line);
      view.askServiceNow();
    }

    // The detail was left before the answer came: it is told once, with the way back.
    function tellLeft({ name, verb, result }) {
      const place = { tab: tabs.tabOf(data.SERVICES_PLACE), detail: { kind: "service", name } };
      onNotice?.({ ...serviceWords.toastFor({ name, verb, result }), place });
    }

    // The answer to an action has the service as it is after it. Says whether it is shown now.
    function takeService(name, service) {
      const { answer = null } = view.serviceNow ?? {};
      if (!answer?.service || service?.name !== name) return false;
      view.serviceNow = { ...view.serviceNow, answer: { ...answer, service } };
      return true;
    }

    // With each new answer about the service: what became of the action, until that is final.
    function followPress() {
      const own = view.press;
      if (own?.step !== "result") return;
      const { service, trail, trailCut } = view.serviceNow.answer;
      // One without an answer that the server does not know of either can still be on its way: until
      // that is over no button invites to press it again.
      own.isBehind = own.result.id === "not-known" && own.isFollowed && !service?.asked && view.passedSince(own.sentAt) < serviceWords.TRACE_WITHIN_MS;
      // In a pause nothing is told of the service, and so nothing of the action.
      if (!own.isFollowed || !service) return;
      const { verb, preview, result, sentAt, sentAtMs } = own;
      const later = serviceWords.laterView(service, {
        id: preview.id,
        verb,
        cards: preview.decisions[verb]?.effect?.cards ?? null,
        // The server knows whether there was anything to stop.
        isIdle: (trail ?? []).find((each) => each.id === preview.id)?.idle === true,
        wasLost: result.id === "not-known",
        trail: trail ?? [],
        trailCut: trailCut !== false,
        lookedAtMs: preview.atMs,
        sinceMs: sentAtMs,
        passedMs: view.passedSince(sentAt),
        nowMs: view.serverNow(view.serviceNow),
      });
      if (later === null) return;
      own.later = later;
      own.isFollowed = !later.isFinal;
      if (later.isFinal || later.id === "begun") own.isBehind = false;
    }

    // "Cancel", or Escape, while there is something to cancel; says whether there was. An action
    // that was sent cannot be taken back.
    function cancelPress() {
      const own = view.press;
      if (own?.step !== "asking" && own?.step !== "preview") return false;
      turnPress(null);
      drawAndFocus(() => view.ui.press.verbs.shown.get(own.verb)?.el ?? view.ui.press.heading);
      return true;
    }

    // --------------------------------------------- the section, as it is drawn

    // The detail's sections with what was pressed in place of "service-actions". The words leave
    // that section out where nothing is known of the service: what is under way is told all the same.
    function pressedSections(sections) {
      if (view.press?.step === "preview" && pauseNow() !== null) turnPress(null);
      const at = sections.findIndex(({ id }) => id === ACTIONS);
      if (at !== -1) bare = { ...sections[at], empty: "", parts: [], buttons: [] };
      if (view.press === null) return sections;
      const section = pressedSection(view.press, at === -1 ? bare : sections[at]);
      if (at !== -1) return sections.map((each, place) => (place === at ? section : each));
      const behind = sections.findIndex(({ id }) => id === STATE) + 1;
      return [...sections.slice(0, behind), section, ...sections.slice(behind)];
    }

    // there: the section without a press.
    function pressedSection(own, there) {
      if (own.step === "asking") return { ...bare, press: { line: serviceWords.ASKING_TEXT } };
      if (own.step === "result") {
        const { result, later } = own;
        const offer = pauseNow() === null ? result.offer : null;
        return { ...there, buttons: own.isBehind ? [] : there.buttons, press: { line: (later ?? result).text, groundsNow: result.grounds, offer } };
      }
      if (own.step === "sending") return { ...bare, heading: own.told.heading, press: { preview: own.told, line: serviceWords.DECIDING_TEXT } };
      const preview = previewTold(own);
      const { text = "", offer = null } = preview.instead ?? {};
      return { ...bare, heading: preview.heading, press: { preview, line: text, offer, isOpen: true, isReady: own.isReady } };
    }

    // A parent and what is in it, by key, as arrange() takes them.
    const shelf = (tag, name) => ({ el: element(tag, name), shown: new Map() });

    // For a button that asks the server: the second click of a double click is no press of its own.
    const onPress = (send) => (event) => {
      if (!(event.detail > 1)) send();
    };

    // heading: that of the section, which takes the keyboard when a preview is shown.
    function buildPress(heading) {
      heading.tabIndex = -1;
      const el = element("div", "press");
      // A key that is held down presses a button again and again.
      el.addEventListener("keydown", (event) => {
        if (event.repeat && (event.key === "Enter" || event.key === " ")) event.preventDefault();
      });
      const line = element("p", "press-line");
      line.setAttribute("role", "status");
      line.tabIndex = -1;
      const again = () => {
        if (view.press !== null) void ask(view.press.verb);
      };
      const ui = {
        el,
        heading,
        line,
        effect: shelf("div", "press-effect"),
        above: shelf("div", "press-above"),
        grounds: shelf("ul", "grounds"),
        below: shelf("div", "press-below"),
        groundsNow: shelf("ul", "grounds"),
        actions: element("div", "press-actions"),
        cancel: button("press-cancel", "Cancel", () => cancelPress()),
        again: button("press-again", "", onPress(again)),
        act: button("press-act", "", onPress(() => void act())),
        verbs: shelf("div", "press-verbs"),
      };
      // The acting button is the last thing of a preview, with every ground above it.
      ui.actions.append(ui.cancel, ui.again, ui.act);
      el.append(ui.effect.el, ui.above.el, ui.grounds.el, ui.below.el, line, ui.groundsNow.el, ui.actions, ui.verbs.el);
      view.ui.press = ui;
      return el;
    }

    const drawLines = ({ el, shown }, texts) => view.drawTexts(el, shown, texts, "press-text");

    function buildAbove() {
      const el = element("p", "press-text");
      const [lead, text] = [element("strong", "press-lead"), element("span", "press-said")];
      el.append(lead, text);
      return { el, lead, text };
    }

    function drawAbove({ el, shown }, sentences) {
      const rows = arrange(el, shown, sentences.map(({ id }) => id), buildAbove);
      sentences.forEach(({ lead, text }, place) => {
        write(rows[place].lead, lead);
        write(rows[place].text, lead === "" ? text : ` ${text}`);
      });
      el.hidden = sentences.length === 0;
    }

    function buildGround() {
      const el = element("li", "ground");
      const sign = element("span", "ground-sign");
      sign.setAttribute("aria-hidden", "true");
      const text = element("p", "ground-text");
      const [word, said] = [element("span", "ground-word"), element("span", "ground-said")];
      text.append(word, said);
      const behind = element("div", "ground-behind");
      el.append(sign, text, behind);
      return { el, sign, word, said, behind, shownBehind: new Map() };
    }

    function drawGrounds({ el, shown }, grounds) {
      const rows = arrange(el, shown, [...grounds.keys()], buildGround);
      grounds.forEach(({ id, mark, word, text, behind }, place) => {
        const row = rows[place];
        row.el.dataset.ground = id;
        row.el.dataset.mark = mark;
        write(row.sign, SIGNS[mark]);
        write(row.word, `${word}:`);
        write(row.said, ` ${text}`);
        view.drawTexts(row.behind, row.shownBehind, behind, "ground-from");
      });
      el.hidden = grounds.length === 0;
    }

    function buildVerb(verb) {
      const el = button("press-verb", "", onPress(() => void ask(verb)));
      el.dataset.verb = verb;
      return { el };
    }

    // section: "service-actions" as pressedSections() gives it.
    function drawPress({ buttons, press = null }) {
      const ui = view.ui.press;
      const { preview = null, line = "", groundsNow = [], offer = null, isOpen = false, isReady = false } = press ?? {};
      drawLines(ui.effect, preview?.effect ?? []);
      drawAbove(ui.above, preview?.above ?? []);
      drawGrounds(ui.grounds, preview?.grounds ?? []);
      drawLines(ui.below, preview?.below ?? []);
      write(ui.line, line);
      ui.line.hidden = line === "";
      drawGrounds(ui.groundsNow, groundsNow);
      ui.cancel.hidden = !isOpen;
      write(ui.again, offer ?? "");
      ui.again.hidden = offer === null;
      write(ui.act, preview?.act.label ?? "");
      ui.act.hidden = !preview?.act.isThere;
      // Off right after the preview was drawn, and again from the press on.
      ui.act.disabled = !isReady;
      ui.actions.hidden = ui.cancel.hidden && ui.again.hidden && ui.act.hidden;
      const verbs = arrange(ui.verbs.el, ui.verbs.shown, buttons.map(({ verb }) => verb), buildVerb);
      buttons.forEach(({ label, tooltip }, place) => {
        write(verbs[place].el, label);
        verbs[place].el.title = tooltipOf(tooltip);
      });
      ui.verbs.el.hidden = buttons.length === 0;
      ui.el.hidden = press === null && buttons.length === 0;
    }

    return {
      buildProduction, drawProduction, definedServices, turnPress, passFocus, followPress, cancelPress, pressedSections, buildPress, drawPress,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, production: productionPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = productionPart;
  }
})();
