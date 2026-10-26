import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Vitest gives an empty string for a CSS import, and jsdom does no layout, so the test reads the rules in the file.
const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8");

// The body of the first rule with this exact selector, at the top level or in a media query.
function rule(selector: string): string {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const body = new RegExp(`(?:^|\\n)\\s*${escaped}\\s*\\{([^}]*)\\}`).exec(css)?.[1];
  if (body === undefined) throw new Error(`no rule for ${selector}`);
  return body;
}

const rootRule = () => rule(":root");

describe("the design tokens", () => {
  it("use one monospace font stack for all text", () => {
    expect(rootRule()).toMatch(/--font-mono:\s*ui-monospace, SFMono-Regular, Menlo, Consolas, monospace;/);
    expect(rootRule()).toMatch(/--font:\s*var\(--font-mono\);/);
    expect(rule("body")).toMatch(/font-family:\s*var\(--font\);/);
  });

  it("set a base size of 13px as a percent of the browser size, and a line height of 1.4", () => {
    const percent = Number(/font-size:\s*([\d.]+)%/.exec(rootRule())?.[1]);
    expect((percent / 100) * 16).toBe(13);
    expect(rule("body")).toMatch(/font-size:\s*1rem;/);
    expect(rule("body")).toMatch(/line-height:\s*1\.4;/);
  });

  it("have a smaller spacing scale and a small radius", () => {
    const px = (name: string) => Number(new RegExp(`--${name}:\\s*(\\d+)px`).exec(rootRule())?.[1]);
    expect([1, 2, 3, 4, 5, 6].map((n) => px(`space-${n}`))).toEqual([2, 4, 8, 12, 16, 24]);
    expect(px("radius")).toBeLessThanOrEqual(2);
  });

  it("keep the light and the dark theme, and the focus ring", () => {
    expect(rootRule()).toMatch(/color-scheme:\s*light dark;/);
    expect(css).toMatch(/@media \(prefers-color-scheme: dark\)\s*\{\s*:root\s*\{[^}]*--bg:/);
    expect(rule(":focus-visible")).toMatch(/outline:\s*2px solid var\(--accent\);/);
  });

  it("give no text in rem less than 11px at the 13px base size", () => {
    const sizes = [...css.matchAll(/font-size:\s*([\d.]+)rem/g)].map(([, rem]) => Number(rem) * 13);
    expect(sizes.length).toBeGreaterThan(0);
    for (const px of sizes) expect(px).toBeGreaterThanOrEqual(11);
  });

  it("have no pill radius and no card shadow left", () => {
    expect(css).not.toMatch(/border-radius:\s*999px/);
    expect(css).not.toMatch(/var\(--shadow\)/);
  });
});

describe("the shared classes", () => {
  it("make a card a flat row with a 1px border, no shadow and a padding of 8px by 12px", () => {
    const card = rule(".card");
    expect(card).toMatch(/border:\s*1px solid var\(--border\);/);
    expect(card).toMatch(/border-radius:\s*var\(--radius\);/);
    expect(card).toMatch(/padding:\s*var\(--space-3\) var\(--space-4\);/);
    expect(card).not.toMatch(/box-shadow/);
  });

  it("make the meta line and the title after it inline boxes", () => {
    expect(rule(".card-meta:has(+ .card-title)")).toMatch(/display:\s*inline-flex;/);
    const title = rule(".card-meta + .card-title");
    expect(title).toMatch(/display:\s*inline-block;/);
    expect(title).toMatch(/max-width:\s*100%;/);
  });

  it("put a link button after the inline title on a new line", () => {
    // "Show details" on a question card in the inbox.
    expect(rule(".card-meta + .card-title + .link-button")).toMatch(/display:\s*block;/);
  });

  it("keep the 24px target circle of the link button after the title clear of the next target (WCAG 2.5.8)", () => {
    // The link button gets the line height of the body through "font: inherit". The first option comes next with no gap.
    const button = rule("button.link-button");
    expect(button).toMatch(/font:\s*inherit;/);
    const rem = (Number(/font-size:\s*([\d.]+)%/.exec(rootRule())?.[1]) / 100) * 16;
    const size = Number(/font-size:\s*([\d.]+)rem;/.exec(button)?.[1]);
    const lineHeight = Number(/line-height:\s*([\d.]+);/.exec(rule("body"))?.[1]);
    const height = size * rem * lineHeight;
    expect(height).toBeGreaterThan(0);
    const space = /margin-bottom:\s*var\(--space-(\d)\);/.exec(rule(".card-meta + .card-title + .link-button"))?.[1];
    const gap = Number(new RegExp(`--space-${space}:\\s*(\\d+)px`).exec(rootRule())?.[1]);
    expect(height / 2 + gap).toBeGreaterThanOrEqual(12);
  });

  it("make a badge a text tag in brackets that a screen reader does not read, with no background", () => {
    const badge = rule(".badge");
    expect(badge).not.toMatch(/background|border-radius|padding/);
    expect(rule(".badge::before")).toMatch(/content:\s*"\[" \/ "";/);
    expect(rule(".badge::after")).toMatch(/content:\s*"\]" \/ "";/);
    // A variant gives only the color.
    const variants = [...css.matchAll(/((?:\.badge-[a-z-]+,?\s*)+)\{([^}]*)\}/g)];
    expect(variants.length).toBeGreaterThan(0);
    for (const [, , body] of variants) expect(body).not.toMatch(/background/);
  });

  it("make the add button in the nav a target of 24px or more (WCAG 2.5.8)", () => {
    const add = rule(".nav-add");
    for (const side of ["width", "height"]) {
      const [, n, unit] = new RegExp(`(?:^|\\s)${side}:\\s*([\\d.]+)(rem|px);`).exec(add) ?? [];
      expect(Number(n) * (unit === "rem" ? 13 : 1)).toBeGreaterThanOrEqual(24);
    }
  });

  it("make the gap between the rows of a stack small", () => {
    expect(rule(".stack")).toMatch(/gap:\s*var\(--space-2\);/);
  });

  it("keep the 24px target circles of the dashboard links apart (WCAG 2.5.8)", () => {
    // The dashboard list is also a stack. Its rule comes after the stack rule, so its gap wins.
    expect(css.indexOf("\n.dashboard {")).toBeGreaterThan(css.indexOf("\n.stack {"));
    const rem = (Number(/font-size:\s*([\d.]+)%/.exec(rootRule())?.[1]) / 100) * 16;
    const lineHeight = Number(/line-height:\s*([\d.]+);/.exec(rule("body"))?.[1]);
    const space = /gap:\s*var\(--space-(\d)\);/.exec(rule(".dashboard"))?.[1];
    const gap = Number(new RegExp(`--space-${space}:\\s*(\\d+)px`).exec(rootRule())?.[1]);
    expect(rem * lineHeight + gap).toBeGreaterThanOrEqual(24);
  });

  it("keep a field at 16px on a touch screen, so the browser does not zoom in", () => {
    expect(css).toMatch(/@media \(pointer: coarse\)\s*\{[^}]*\.field input[^}]*font-size:\s*16px/);
  });
});
