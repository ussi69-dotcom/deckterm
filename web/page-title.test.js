import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import {
  INSTANCE_NAME_MAX_CHARS,
  instanceLabelTitle,
  normalizeInstanceName,
  pageTitle,
} from "./page-title";

// "Say where you are": the instance name (DECKTERM_INSTANCE_NAME, from GET
// /api/foundation/status runtime.instanceName) in the desktop toolbar and in
// the browser tab title, with the number of sessions that wait for the
// person in front of it, so a background tab says "(2) dev · DeckTerm".

const read = (name) => readFileSync(new URL(`./${name}`, import.meta.url), "utf8");

describe("pageTitle", () => {
  test("no name and nothing waiting: DeckTerm, as before", () => {
    expect(pageTitle()).toBe("DeckTerm");
    expect(pageTitle({ instanceName: null, waiting: 0 })).toBe("DeckTerm");
  });

  test("a name goes in front of DeckTerm", () => {
    expect(pageTitle({ instanceName: "dev" })).toBe("dev · DeckTerm");
    expect(pageTitle({ instanceName: "OVH", waiting: 0 })).toBe("OVH · DeckTerm");
  });

  test("sessions that wait for the person go first, and go when the count is zero", () => {
    expect(pageTitle({ instanceName: "dev", waiting: 2 })).toBe("(2) dev · DeckTerm");
    expect(pageTitle({ waiting: 1 })).toBe("(1) DeckTerm");
    expect(pageTitle({ instanceName: "dev", waiting: 0 })).toBe("dev · DeckTerm");
  });

  test("a count that is not a whole number above zero adds nothing", () => {
    for (const waiting of [-1, 1.5, NaN, Infinity, "3", null, undefined]) {
      expect(pageTitle({ instanceName: "dev", waiting })).toBe("dev · DeckTerm");
    }
  });

  test("a name that does not pass the check is left out", () => {
    expect(pageTitle({ instanceName: "x".repeat(INSTANCE_NAME_MAX_CHARS + 1) })).toBe("DeckTerm");
    expect(pageTitle({ instanceName: "dev\u202eDVO", waiting: 3 })).toBe("(3) DeckTerm");
  });
});

describe("normalizeInstanceName (the page checks the server's value again)", () => {
  test("a short plain name is kept, trimmed; markup stays text", () => {
    expect(INSTANCE_NAME_MAX_CHARS).toBe(32);
    expect(normalizeInstanceName("dev")).toBe("dev");
    expect(normalizeInstanceName("  Company  ")).toBe("Company");
    expect(normalizeInstanceName("č".repeat(32))).toBe("č".repeat(32));
    expect(normalizeInstanceName("<img src=x onerror=alert(1)>")).toBe("<img src=x onerror=alert(1)>");
  });

  test("anything else is no name", () => {
    for (const value of [
      undefined,
      null,
      42,
      {},
      ["dev"],
      "",
      "   ",
      "x".repeat(33),
      "dev\u001b[31m",
      "dev\nOVH",
      "de\u200bv",
      "de\u2028v",
    ]) {
      expect(normalizeInstanceName(value)).toBeNull();
    }
  });

  // Review of the night's work, finding 9: the server's set, so a name the
  // server would refuse is no name here either.
  test("a character drawn as nothing is no name", () => {
    for (const value of ["pr\u034Fod", "pro\u115Fd", "prod\uFE0F", "prod\u{E0041}", "pro\uD800d"]) {
      expect({ value, name: normalizeInstanceName(value) }).toEqual({ value, name: null });
    }
  });

  test("the label's tooltip says what the name is", () => {
    expect(instanceLabelTitle("dev")).toBe("This DeckTerm is dev (DECKTERM_INSTANCE_NAME)");
  });
});

// The module only works with its other halves: the label in the toolbar, the
// page code that fills it and the title, and the style rules that let it
// yield exactly as the brand mark does.
describe("wiring", () => {
  const html = read("index.html");
  const app = read("app.js");
  const css = read("styles.css").replace(/\/\*[\s\S]*?\*\//g, "").replace(/\s+/g, " ");

  test("the label sits right after the brand mark, hidden until a name is known", () => {
    const brand = html.indexOf('class="toolbar-brand"');
    const label = html.indexOf('id="toolbar-instance"');
    const menu = html.indexOf('id="toolbar-toggle"');
    expect(brand).toBeGreaterThan(-1);
    expect(label).toBeGreaterThan(brand);
    expect(label).toBeLessThan(menu);
    const tag = html.slice(html.lastIndexOf("<", label), html.indexOf(">", label) + 1);
    expect(tag).toContain('class="toolbar-instance"');
    expect(tag).toContain("hidden");
  });

  test("page-title.js loads before app.js", () => {
    const module = html.indexOf('src="/page-title.js');
    expect(module).toBeGreaterThan(-1);
    expect(module).toBeLessThan(html.indexOf('src="/app.js'));
  });

  test("the page reads the name from the status answer and draws it as text only", () => {
    expect(app).toContain("runtime?.instanceName");
    expect(app).toContain("normalizeInstanceName");
    expect(app).toMatch(/label\.textContent = name/);
    expect(app).not.toMatch(/toolbar-instance[\s\S]{0,400}innerHTML/);
  });

  test("the title takes the count the needs-you signals already keep", () => {
    // In renderAgentsOverview, beside the Agents chip that reads the same counts.
    const render = app.slice(app.indexOf("  renderAgentsOverview() {"));
    const body = render.slice(0, render.indexOf("\n  }\n"));
    expect(body).toContain("this.syncPageTitle(counts.needsYou)");
    expect(app).toContain("window.PageTitle?.pageTitle?.(");
  });

  // On a phone the toolbar label yields, so the name also stands where it
  // costs no toolbar room: in the headers of the tools sheet (the menu
  // button and More open it) and of the Sessions sheet (Agents on a phone).
  test("the tools and Sessions sheet headers carry a hidden name line inside their titles", () => {
    for (const title of ['<h2 id="tools-sheet-title">', '<h3 id="sessions-panel-title">']) {
      const start = html.indexOf(title);
      expect(start).toBeGreaterThan(-1);
      const heading = html.slice(start, html.indexOf("</h", start + title.length));
      expect(heading).toMatch(/<span class="sheet-instance" data-instance-name hidden>/);
      expect(heading).toContain('<span class="sheet-instance-name"></span>');
    }
    // Exactly those two (the Compose sheet builds its own markup and is
    // left as it is).
    expect(html.match(/data-instance-name/g)).toHaveLength(2);
  });

  test("the page fills every name line as text and hides it without a name", () => {
    const note = app.slice(app.indexOf("  noteInstanceName(status) {"));
    const body = note.slice(0, note.indexOf("\n  }\n"));
    expect(body).toContain('document.querySelectorAll("[data-instance-name]")');
    expect(body).toMatch(/\.sheet-instance-name"\)[\s\S]{0,80}\.textContent = name \|\| ""/);
    expect(body).toContain("slot.hidden = !name");
    expect(body).not.toContain("innerHTML");
  });

  test("the name line is a hidden-able block of its own under the title", () => {
    expect(css).toContain(".sheet-instance[hidden] { display: none; }");
  });

  test("the label yields on phones as the brand mark does, and last on the desktop", () => {
    // On the desktop the name is the last to give way: after the mark, and
    // after it has shrunk (toolbar-layout.js planToolbarBrand decides).
    expect(css).toContain('.toolbar[data-instance="hidden"] .toolbar-instance { display: none; }');
    expect(css).not.toContain('.toolbar[data-brand="hidden"] .toolbar-instance');
    expect(css).toContain("body.chrome-mobile .toolbar-instance { display: none; }");
    expect(css).toMatch(/@media \(max-width: 767px\) \{ \.toolbar-instance \{ display: none; \} \}/);
    expect(css).toContain(".toolbar-instance[hidden] { display: none; }");
  });
});
