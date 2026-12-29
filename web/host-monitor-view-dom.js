// The Monitor's element helpers: how a button, a menu, a table, a row or a group of radio
// buttons is made, and how a list of elements is brought in line with its keys. They
// hold no state but which menu is open (view.openedMenu).
// A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
  // The room between an open menu and the edge of what it stands in.
  const MENU_EDGE_PX = 8;

  function domPart(view, kit) {
    const { doc } = kit;

    function element(tag, name, text = "") {
      const el = doc.createElement(tag);
      el.className = `host-monitor-${name}`;
      if (text) el.textContent = text;
      return el;
    }

    function button(name, text, onPress) {
      const el = element("button", name, text);
      el.type = "button";
      if (onPress) el.addEventListener("click", onPress);
      return el;
    }

    function icon(name, fallback) {
      const el = element("i", "icon", fallback);
      el.setAttribute("data-lucide", name);
      el.setAttribute("aria-hidden", "true");
      return el;
    }

    // A card as it is named everywhere: its mark in its colour, then its number.
    function cardName(name, { mark, token, label }) {
      const el = element("span", name);
      const sign = element("span", "mark", mark);
      sign.style.color = `var(${token})`;
      el.append(sign, element("span", `${name}-label`, label));
      return el;
    }

    // Calls set(true) while el is pointed at or has the focus.
    function onPoint(el, set) {
      for (const type of ["mouseenter", "focus"]) el.addEventListener(type, () => set(true));
      for (const type of ["mouseleave", "blur"]) el.addEventListener(type, () => set(false));
    }

    // Brings the elements in parent in line with keys. An element stays the
    // same for as long as its key is there, and only a change of order moves
    // one: a moved element would lose the keyboard's focus.
    //   shown: key -> { el, ... } of what is there; build(key) makes a new one.
    function arrange(parent, shown, keys, build) {
      const wanted = new Set(keys);
      for (const [key, { el }] of shown) {
        if (wanted.has(key)) continue;
        el.remove();
        shown.delete(key);
      }
      return keys.map((key, place) => {
        const entry = shown.get(key) ?? build(key);
        shown.set(key, entry);
        const there = parent.children[place];
        if (there !== entry.el) parent.insertBefore(entry.el, there ?? null);
        return entry;
      });
    }

    // Writing the same text again would still make the browser lay it out.
    function write(el, text) {
      if (el.textContent !== text) el.textContent = text;
    }

    // A group of buttons of which one is chosen; the arrow keys go through them.
    // choices: { label, choose } of each.
    function buildRadios(group, name, title, choices) {
      const el = element("div", group);
      el.setAttribute("role", "radiogroup");
      el.setAttribute("aria-label", title);
      const buttons = choices.map(({ label, choose }, place) => {
        const radio = button(name, label, choose);
        radio.setAttribute("role", "radio");
        radio.addEventListener("keydown", (event) => {
          const step = { ArrowLeft: -1, ArrowUp: -1, ArrowRight: 1, ArrowDown: 1 }[event.key];
          if (!step) return;
          event.preventDefault();
          const next = (place + step + choices.length) % choices.length;
          choices[next].choose();
          buttons[next].focus();
        });
        return radio;
      });
      el.append(...buttons);
      return { el, buttons };
    }

    function markRadio(radio, chosen) {
      radio.setAttribute("aria-checked", String(chosen));
      radio.tabIndex = chosen ? 0 : -1;
    }

    // A button that opens a list: of choices, of which one is chosen, or of things to do. The
    // arrow keys open it and go through it, Home and End too; Escape gives the keyboard back
    // to the button (closeMenu), and a press outside or the Tab key closes it. Of all of them
    // one is open at a time.
    //   name: that of the element. title: what is chosen, for who hears it.
    function buildMenu(name, title) {
      const el = element("div", "menu");
      el.classList.toggle(`host-monitor-${name}`, true);
      const list = element("div", "menu-list");
      list.id = `host-monitor-${name}-list`;
      list.hidden = true;
      list.setAttribute("role", "menu");
      list.setAttribute("aria-label", title);
      const menu = { el, list, title, words: element("span", "menu-words"), rows: new Map() };
      menu.opener = button("menu-button", "", () => (view.openedMenu === menu ? closeMenu() : openMenu(menu)));
      menu.opener.setAttribute("aria-haspopup", "menu");
      menu.opener.setAttribute("aria-expanded", "false");
      menu.opener.setAttribute("aria-controls", list.id);
      const sign = element("span", "menu-sign", "▾");
      sign.setAttribute("aria-hidden", "true");
      menu.opener.append(menu.words, sign);
      el.append(menu.opener, list);
      el.addEventListener("keydown", (event) => onMenuKey(menu, event));
      return menu;
    }

    // entries: { id, label, choose } of each, of a choice whether it is chosen, and with title
    // more to say of it. toggles: a choice that a second press takes back, of which several can
    // hold; apart: it begins another group; look: { token, sample } of the line drawn before it.
    // resting: what stands on the button while none of them is chosen; else it is the chosen
    // one's label. name: what stands on it always.
    function drawMenu(menu, entries, { resting = "", name = null } = {}) {
      const held = menu.list.contains(doc.activeElement);
      const rows = arrange(menu.list, menu.rows, entries.map(({ id }) => String(id)), () => {
        const row = { choose: null, sample: null, words: element("span", "menu-item-words") };
        row.el = button("menu-item", "", () => {
          // First, as what is chosen may take the keyboard further.
          closeMenu({ focus: true });
          row.choose();
        });
        row.el.tabIndex = -1;
        row.el.append(row.words);
        return row;
      });
      entries.forEach(({ label, chosen, choose, title = "", toggles = false, apart = false, look = null }, place) => {
        const row = rows[place];
        row.choose = choose;
        row.el.title = title;
        write(row.words, label);
        if (look !== null) drawSample(row, look);
        row.el.dataset.apart = String(apart);
        row.el.setAttribute("role", chosen === undefined ? "menuitem" : toggles ? "menuitemcheckbox" : "menuitemradio");
        if (chosen !== undefined) row.el.setAttribute("aria-checked", String(chosen));
      });
      const chosen = entries.find((entry) => entry.chosen);
      write(menu.words, name ?? chosen?.label ?? resting);
      menu.opener.dataset.chosen = String(chosen !== undefined);
      menu.opener.setAttribute("aria-label", chosen && name === null ? `${menu.title}: ${chosen.label}` : menu.title);
      // The entry that had the keyboard is gone, or every one of them.
      if (held && !menu.list.contains(doc.activeElement)) closeMenu({ focus: true });
      if (entries.length === 0 && view.openedMenu === menu) closeMenu();
    }

    // The line of a model, as the legends have it.
    function drawSample(row, { token, sample }) {
      if (row.sample === null) {
        row.sample = element("span", "legend-sample");
        row.el.insertBefore(row.sample, row.words);
      }
      row.sample.style.color = `var(${token})`;
      row.sample.style.background = sample;
    }

    // The entries from top to bottom. One that came later can stand before the others, and
    // menu.rows has it last.
    const entriesOf = (menu) => [...menu.list.children];

    // last: the keyboard goes to the last entry; else to the chosen one, or the first.
    function openMenu(menu, { last = false } = {}) {
      closeMenu();
      view.openedMenu = menu;
      menu.list.hidden = false;
      menu.opener.setAttribute("aria-expanded", "true");
      doc.addEventListener("pointerdown", onPressAnywhere, true);
      placeMenu(menu);
      const rows = entriesOf(menu);
      const chosen = rows.find((el) => el.getAttribute("aria-checked") === "true");
      (last ? rows.at(-1) : (chosen ?? rows[0]))?.focus();
    }

    // focus: whether the button gets the keyboard. Says whether one was open.
    function closeMenu({ focus = false } = {}) {
      const menu = view.openedMenu;
      if (menu === null) return false;
      view.openedMenu = null;
      menu.list.hidden = true;
      menu.opener.setAttribute("aria-expanded", "false");
      doc.removeEventListener("pointerdown", onPressAnywhere, true);
      if (focus) menu.opener.focus({ preventScroll: true });
      return true;
    }

    function onPressAnywhere(event) {
      if (!view.openedMenu?.el.contains(event.target)) closeMenu();
    }

    // Under its button, and as far to the left of that as it needs to stay inside the tab's
    // content, or the Monitor for one that stands on top.
    function placeMenu({ el, list }) {
      list.style.left = "0px";
      const around = view.ui.tabContent.contains(el) ? view.ui.tabContent : view.ui.view;
      const from = around.getBoundingClientRect().left;
      const { left, right } = list.getBoundingClientRect();
      const over = right - (from + around.clientWidth - MENU_EDGE_PX);
      if (over > 0) list.style.left = `${-Math.min(over, Math.max(0, left - from - MENU_EDGE_PX))}px`;
    }

    function onMenuKey(menu, event) {
      if (event.altKey || event.ctrlKey || event.metaKey) return;
      if (view.openedMenu !== menu) {
        if (event.key !== "ArrowDown" && event.key !== "ArrowUp") return;
        event.preventDefault();
        openMenu(menu, { last: event.key === "ArrowUp" });
        return;
      }
      if (event.key === "Tab") {
        // From the button on, as if the list had never been there.
        closeMenu({ focus: true });
        return;
      }
      const rows = entriesOf(menu);
      const place = rows.indexOf(doc.activeElement);
      const to = { ArrowUp: place - 1, ArrowDown: place + 1, Home: 0, End: rows.length - 1 }[event.key];
      if (to === undefined) return;
      event.preventDefault();
      rows[(to + rows.length) % rows.length]?.focus();
    }

    // Built like a table and told so: the layout is a grid, which would take
    // the meaning of a table away.
    function tablePart(tag, name, role) {
      const el = element(tag, name);
      el.setAttribute("role", role);
      return el;
    }

    // A section with a heading, hidden until there is something to say.
    function buildSection(name, title, label) {
      const el = element("section", name);
      el.hidden = true;
      el.setAttribute("role", "group");
      el.setAttribute("aria-label", label);
      const header = element("div", `${name}-header`);
      header.append(element("h3", `${name}-title`, title));
      el.append(header);
      return { el, header };
    }

    // name: of the parts of the table; cell: of the cells in its head.
    function buildTable(name, cell, label, columns) {
      const table = tablePart("table", `${name}-table`, "table");
      table.setAttribute("aria-label", label);
      const head = tablePart("thead", `${name}-head`, "rowgroup");
      const names = tablePart("tr", `${name}-names`, "row");
      // By the column's part, as the cells of a row are.
      const heads = {};
      for (const [part, text] of columns) {
        heads[part] = tablePart("th", cell, "columnheader");
        heads[part].dataset.part = part;
        heads[part].textContent = text;
        names.append(heads[part]);
      }
      head.append(names);
      const list = tablePart("tbody", `${name}-list`, "rowgroup");
      table.append(head, list);
      return { table, list, heads };
    }

    // A row with an empty cell per column, by the column's part. focusable: false
    // for one that does nothing when it is pointed at.
    function buildRow(name, cell, columns, { focusable = true } = {}) {
      const el = tablePart("tr", name, "row");
      if (focusable) el.tabIndex = 0;
      const row = { el };
      for (const [part, label] of columns) {
        row[part] = tablePart("td", `${cell}-${part}`, "cell");
        row[part].dataset.part = part;
        // The header of the column, for the narrow window's cards.
        row[part].dataset.label = label;
        el.append(row[part]);
      }
      return row;
    }

    return {
      element, button, icon, cardName, onPoint, arrange, write, buildRadios, markRadio,
      buildMenu, drawMenu, closeMenu, tablePart, buildSection, buildTable, buildRow,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, dom: domPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = domPart;
  }
})();
