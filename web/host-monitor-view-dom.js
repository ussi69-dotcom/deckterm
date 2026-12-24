// The Monitor's element helpers: how a button, a table, a row or a group of radio
// buttons is made, and how a list of elements is brought in line with its keys. They
// hold no state. A part of web/host-monitor-view.js, which joins it with the others.

// Wrapped so its helpers never leak into (or clash with) the other classic
// <script> globals; the public surface is the exported function below.
(function () {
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

    function option(value, text) {
      const el = element("option", "option", text);
      el.value = String(value);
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
      element, button, option, icon, cardName, onPoint, arrange, write, buildRadios, markRadio,
      tablePart, buildSection, buildTable, buildRow,
    };
  }

  if (typeof window !== "undefined") {
    window.HostMonitorViewParts = { ...window.HostMonitorViewParts, dom: domPart };
  }

  if (typeof module !== "undefined" && module.exports) {
    module.exports = domPart;
  }
})();
