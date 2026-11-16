import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Vitest gives an empty string for a CSS import, so the tests read the file. jsdom has no layout, so the tests check
// the rules, not the boxes on the page.
const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8");

// Each rule as its selectors and its declarations, with no comments. The selector of a rule in a media block is the
// text after the last "{". The selectors split on the commas outside parentheses.
const split = (selector: string) => {
  const out = [""];
  let depth = 0;
  for (const c of selector) {
    if (c === "(") depth++;
    if (c === ")") depth--;
    if (c === "," && depth === 0) out.push("");
    else out[out.length - 1] += c;
  }
  return out.map((s) => s.trim()).filter(Boolean);
};
const rules = css
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("}")
  .filter((chunk) => chunk.includes("{"))
  .map((chunk) => {
    const parts = chunk.split("{");
    return { selectors: split(parts.at(-2)!), body: parts.at(-1)! };
  });

// The value of a property for this selector. The last declaration wins, as in the browser.
const valueOf = (selector: string, property: string) =>
  rules
    .filter((r) => r.selectors.includes(selector))
    .flatMap((r) => [...r.body.matchAll(new RegExp(`(?:^|[^-])${property}:\\s*([^;]+?)\\s*(?:;|$)`, "g"))])
    .at(-1)?.[1];

const root = /^:root \{\n([\s\S]*?)\n\}\n/m.exec(css)?.[1] ?? "";
const dark = /@media \(prefers-color-scheme: dark\) \{\n {2}:root \{\n([\s\S]*?)\n {2}\}\n\}\n/.exec(css)?.[1] ?? "";

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /(?<!\.test)\.tsx$/.test(e.name) ? [join(dir, e.name)] : [],
  );

// For each element with the class card, the class after "card". The value of a className can be a string, or an
// expression with strings in it, for example a ternary or a template literal. The test reads each string of the
// expression, so it finds "card" at each position. Comments are not code, so the test removes them first.
const cardClasses = (source: string) =>
  [...source.replace(/\/\*[\s\S]*?\*\/|(?<![:"'`])\/\/.*$/gm, "").matchAll(/className=("[^"]*"|\{(?:[^{}]|\{[^{}]*\})*\})/g)]
    .flatMap((m) => [...m[1]!.matchAll(/["'`]([^"'`]*)["'`]/g)].map((literal) => literal[1]!.split(/[^\w-]+/)))
    .filter((names) => names.includes("card"))
    .map((names) => names.slice(names.indexOf("card") + 1).find(Boolean) ?? "");

describe("list rows", () => {
  it("gives a row 8 / 12 px padding and a 1 px gray 6 rule under it, with no border on the other sides, no radius and no shadow", () => {
    expect(valueOf(".row", "padding")).toBe("var(--space-2) var(--space-3)");
    expect(valueOf(".row", "border-bottom")).toBe("1px solid var(--gray-6)");
    for (const property of ["border", "border-top", "border-left", "border-right", "border-radius", "box-shadow"]) {
      expect(valueOf(".row", property), property).toBeUndefined();
    }
  });

  it("puts 8 px between the parts of a row and none at its edges", () => {
    expect(valueOf(".row > :nth-child(n)", "margin-top")).toBe("var(--space-2)");
    expect(valueOf(".row > :nth-child(n)", "margin-bottom")).toBe("0");
    expect(valueOf(".row > :first-child", "margin-top")).toBe("0");
  });

  it("has no gap between the rows of a list", () => {
    expect(valueOf(".stack", "gap")).toBeUndefined();
    expect(valueOf(".stack-loose", "gap")).toBe("var(--space-4)");
  });

  it("keeps the background of a row with the pointer or a click, and shows a row with the keyboard focus on gray 5", () => {
    expect(valueOf(".row:hover", "background")).toBeUndefined();
    expect(valueOf(".row:is(:focus-visible, :has(:focus-visible))", "background")).toBe("var(--gray-5)");
    expect(valueOf("li:focus-visible > .row", "background")).toBe("var(--gray-5)");
    // A click gives the focus but no :focus-visible, so it does not change the row.
    expect(valueOf(".row:focus-within", "background")).toBeUndefined();
  });

  it("puts the checkbox of a selectable row inside the row, under its hover and selected background", () => {
    expect(valueOf(".selectable", "border-bottom")).toBe("1px solid var(--gray-6)");
    expect(valueOf(".selectable", "padding-left")).toBe("var(--space-3)");
    expect(valueOf(".selectable:hover", "background")).toBeUndefined();
    expect(valueOf(".selectable:is(:has(:focus-visible), :has(.select-box:checked))", "background")).toBe("var(--gray-5)");
    // The row in the item has no background, rule or left padding of its own.
    for (const selector of [".selectable > .row", ".selectable > .row:is(:hover, :focus-visible, :has(:focus-visible))"]) {
      expect(valueOf(selector, "background"), selector).toBe("none");
      expect(valueOf(selector, "border-bottom"), selector).toBe("0");
      expect(valueOf(selector, "padding-left"), selector).toBe("0");
    }
    // On the first line: the top padding of the row, and half of the space that the line has more than the box.
    expect(valueOf(".select-box", "margin")).toMatch(/^calc\(var\(--space-2\) \+ /);
  });

  it("puts one rule under a run and its replies, and none between them", () => {
    expect(valueOf(".run-item", "border-bottom")).toBe("1px solid var(--gray-6)");
    expect(valueOf(".run-item > .row", "border-bottom")).toBe("0");
    expect(valueOf(".run-item > .replies", "margin-bottom")).toBe("var(--space-2)");
  });

  it("puts the title of a watch row on its header line, at the size of body text", () => {
    expect(valueOf(".row-title", "font-size")).toBe("var(--text-md)");
    expect(valueOf(".row-title", "margin")).toBe("0");
  });

  it("marks a message of the user with a 2 px accent edge, and a withdrawn one with gray 6", () => {
    expect(valueOf(".message-user", "border-left")).toBe("2px solid var(--accent-fg)");
    expect(valueOf(".message-withdrawn", "border-left-color")).toBe("var(--gray-6)");
  });

  it("shows the working status of the agent in gray 11, with no dashed border", () => {
    // The status text is in the one line of the row, a .card-meta line.
    expect(valueOf(".card-meta", "color")).toBe("var(--gray-11)");
    expect(valueOf(".message-working .card-meta", "margin")).toBe("0");
    expect(valueOf(".message-working", "border-style")).toBeUndefined();
  });

  it("lets the inline Stop and Start now wrapper of the status row take no box of its own, so an error goes under the line", () => {
    // Each className of the inline wrapper in RunCard. The value of a property for an element with these classes is
    // the value of the rule that matches with the highest specificity, and of the last such rule on a tie.
    const source = readFileSync(resolve(import.meta.dirname, "pages/RunCard.tsx"), "utf8");
    const wrappers = [...source.matchAll(/"([^"]*\brun-stop-inline\b[^"]*)"/g)].map((m) => m[1]!.split(/\s+/));
    expect(wrappers).toHaveLength(2);
    const cascade = (classes: string[], property: string) =>
      rules
        .flatMap((r) => r.selectors.filter((s) => /^(\.[\w-]+)+$/.test(s)).map((s) => ({ s, body: r.body })))
        .filter(({ s }) => s.slice(1).split(".").every((c) => classes.includes(c)))
        .flatMap(({ s, body }) =>
          [...body.matchAll(new RegExp(`(?:^|[^-])${property}:\\s*([^;]+?)\\s*(?:;|$)`, "g"))].map((m) => ({
            weight: s.split(".").length,
            value: m[1],
          })),
        )
        .reduce<{ weight: number; value?: string } | undefined>((win, d) => (!win || d.weight >= win.weight ? d : win), undefined)
        ?.value;
    for (const classes of wrappers) {
      expect(cascade(classes, "display"), classes.join(" ")).toBe("contents");
      expect(cascade(classes, "margin-top"), classes.join(" ")).toBeUndefined();
    }
    expect(valueOf(".run-stop-inline > p", "flex-basis")).toBe("100%");
  });

  it("starts the head line and the expanded body of a box at the same left edge", () => {
    expect(valueOf(".box-head .card-meta", "margin")).toBe("0");
    // A row in a row, for example a message of a subagent, starts at the left edge of the outer row.
    expect(valueOf(".row .row", "padding-inline")).toBe("0");
  });

  it("starts a row of the suggestions card or of the replies of a run at the header line, with no rule under the last row", () => {
    for (const container of [".row", ".suggestions", ".replies"]) {
      expect(valueOf(`${container} .row`, "padding-inline"), container).toBe("0");
      expect(valueOf(`${container} .stack > li:last-child > .row`, "border-bottom"), container).toBe("0");
    }
  });
});

describe("cards and the page", () => {
  it("gives a card a 6 px radius and no shadow", () => {
    expect(root).toMatch(/--radius:\s*6px;/);
    expect(valueOf(".card", "border-radius")).toBe("var(--radius)");
    expect(valueOf(".card", "box-shadow")).toBeUndefined();
    expect(root).not.toMatch(/--shadow:/);
    expect(dark).not.toMatch(/--shadow:/);
  });

  it("keeps a card only for a bundle, the start form, the message form, the unsent notice and the suggestions group", () => {
    const cards = sources(resolve(import.meta.dirname))
      .flatMap((file) => cardClasses(readFileSync(file, "utf8")))
      .toSorted();
    expect(cards).toEqual(["bundle-card", "message-form", "message-unsent", "run-form", "suggestions"]);
  });

  it("caps prose at 75 characters, and lets the lists use the full width of the content area", () => {
    const prose = [".message-markdown", ".message-text", ".spec", ".sighting-description", ".context", ".summary"];
    for (const selector of [...prose, ".run-summary", ".run-error", ".run-reason"]) {
      expect(valueOf(selector, "max-width"), selector).toBe("75ch");
    }
    expect(valueOf(".content", "max-width")).toBeUndefined();
  });
});

describe("sticky save bars", () => {
  it("scrolls a field that gets the focus above each save bar that sticks to the bottom of the screen", () => {
    const bars = [
      ...new Set(
        rules
          .filter((r) => /(?:^|[^-])position:\s*sticky\s*(?:;|$)/.test(r.body) && /(?:^|[^-])bottom:\s*0\s*(?:;|$)/.test(r.body))
          .flatMap((r) => r.selectors),
      ),
    ];
    expect(bars.length).toBeGreaterThan(0);
    for (const bar of bars) expect(valueOf(`html:has(${bar})`, "scroll-padding-bottom"), bar).toBeDefined();
  });
});

describe("the bundle pages", () => {
  it("the editor of a bundle has two columns on a wide screen and a sticky save bar", () => {
    expect(css).toMatch(/\.bundle-save-bar\s*\{[^}]*position:\s*sticky[^}]*bottom:\s*0/);
    expect(css).toMatch(/@media \(min-width: 900px\)\s*\{\s*\.bundle-editor\s*\{[^}]*grid-template-columns/);
  });

  it("the editor of a bundle has one column on a narrow screen", () => {
    // The base rule starts at the start of a line: a rule in a media block has an indent.
    const base = /^\.bundle-editor\s*\{([^}]*)\}/m.exec(css)?.[1];
    expect(base).toBeDefined();
    expect(base).not.toMatch(/grid-template-columns/);
  });

  it("the title Settings of a page of one bundle has the margin, the size and the weight of the h1 of the list", () => {
    for (const property of ["margin", "font-size", "font-weight"]) {
      expect(valueOf(".page .settings-title", property), property).toBeDefined();
      expect(valueOf(".page .settings-title", property), property).toBe(valueOf(".page h1", property));
    }
  });

  it("on a phone the open file of the editor stops below the sticky top bar after a scroll to it", () => {
    // The top bar is sticky below 768px and is about 62px high: 4.5rem is 72px.
    expect(css).toMatch(/\.topbar\s*\{[^}]*position:\s*sticky[^}]*top:\s*0/);
    expect(css).toMatch(/@media \(max-width: 767px\)\s*\{\s*\.bundle-editor-main\s*\{[^}]*scroll-margin-top:\s*4\.5rem/);
  });

  it("a name of a skill on a bundle card does not wrap at its hyphen", () => {
    expect(valueOf(".bundle-skill", "white-space")).toBe("nowrap");
  });

  it("a link that is the primary action has the look of a primary button", () => {
    expect(css).toMatch(/button\.primary,\s*a\.primary\s*\{/);
  });
});
