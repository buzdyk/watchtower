import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { dirname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

// Vitest gives an empty string for a CSS import, so the tests read the files. jsdom has no layout and loads no
// font, so the tests check the rules and the imports, not the text on the page.
const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8");
const main = readFileSync(resolve(import.meta.dirname, "main.tsx"), "utf8");

// The declarations of each rule with exactly this selector.
const rule = (selector: string) => {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&").replace(/,\s*/g, ",\\s*");
  const found = [...css.matchAll(new RegExp(`(?:^|})\\s*${escaped}\\s*\\{([^}]*)\\}`, "gm"))].map((m) => m[1]);
  expect(found, selector).not.toHaveLength(0);
  return found.join("");
};

// The block for touch devices. It is the one place that can size a field with max() and 1rem.
const coarse = /@media \(pointer: coarse\) \{\n([\s\S]*?)\n\}\n/.exec(css);
const outsideCoarse = coarse ? css.replace(coarse[0], "") : css;

// The items of a selector list, split on the commas outside parentheses.
const items = (selector: string) => {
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

const token = (name: string) => new RegExp(`--${name}:\\s*([^;]+);`).exec(rule(":root"))?.[1];

describe("fonts", () => {
  it("has the font and size tokens of the contract", () => {
    expect(token("font")).toMatch(/^"Inter Variable", system-ui,/);
    expect(token("font-mono")).toBe(
      '"JetBrains Mono Variable", ui-monospace, SFMono-Regular, Menlo, Consolas, monospace',
    );
    expect(token("text-xs")).toBe("0.75rem");
    expect(token("text-sm")).toBe("0.8125rem");
    expect(token("text-md")).toBe("0.875rem");
    expect(token("text-lg")).toBe("1rem");
    expect(token("text-xl")).toBe("1.25rem");
    expect(token("leading-row")).toBe("1.4");
    expect(token("leading-prose")).toBe("1.5");
  });

  it("imports the upright and the italic faces of the two Fontsource packages once in main.tsx, before the styles", () => {
    const imports = [...main.matchAll(/^import "([^"]+)";/gm)].map((m) => m[1]);
    expect(imports).toEqual([
      "@fontsource-variable/inter",
      "@fontsource-variable/inter/wght-italic.css",
      "@fontsource-variable/jetbrains-mono",
      "@fontsource-variable/jetbrains-mono/wght-italic.css",
      "./styles.css",
    ]);
  });

  it.each([
    ["@fontsource-variable/inter", "index.css", "Inter Variable", "normal"],
    ["@fontsource-variable/inter", "wght-italic.css", "Inter Variable", "italic"],
    ["@fontsource-variable/jetbrains-mono", "index.css", "JetBrains Mono Variable", "normal"],
    ["@fontsource-variable/jetbrains-mono", "wght-italic.css", "JetBrains Mono Variable", "italic"],
  ])("loads the woff2 files of %s/%s from the package, not from a third party", (pkg, file, family, style) => {
    const require = createRequire(import.meta.url);
    const dir = dirname(require.resolve(`${pkg}/package.json`));
    const fontCss = readFileSync(resolve(dir, file), "utf8");
    const faces = [...fontCss.matchAll(/@font-face\s*\{([^}]*)\}/g)].map((m) => m[1]!);
    expect(faces.length).toBeGreaterThan(0);
    for (const face of faces) {
      expect(face).toContain(`font-family: '${family}';`);
      expect(face).toContain(`font-style: ${style};`);
    }
    const urls = [...fontCss.matchAll(/url\(([^)]+)\)/g)].map((m) => m[1]);
    expect(urls.length).toBeGreaterThan(0);
    for (const url of urls) expect(url).toMatch(/^\.\/files\/[\w-]+\.woff2$/);
  });

  it("gives the body Inter at the body size, with the row leading", () => {
    const body = rule("body");
    expect(body).toMatch(/font-family:\s*var\(--font\);/);
    expect(body).toMatch(/font-size:\s*var\(--text-md\);/);
    expect(body).toMatch(/line-height:\s*var\(--leading-row\);/);
  });

  it("sizes all text in rem through the tokens, so it scales with the font size of the browser", () => {
    const sizes = [...outsideCoarse.matchAll(/([^{}]+)\{([^}]*)\}/g)].flatMap(([, selector, body]) =>
      [...body!.matchAll(/font-size:\s*([^;]+);/g)].map((m) => ({ selector: selector!.trim(), size: m[1]! })),
    );
    const off = sizes.filter(({ size }) => !/^var\(--text-(xs|sm|md|lg|xl)\)$/.test(size) && !/^[\d.]+em$/.test(size));
    expect(off).toEqual([]);
    // The font shorthand also sets a size: it must not give one in px or rem.
    const shorthands = [...outsideCoarse.matchAll(/(?<![\w-])font:\s*([^;]+);/g)].map((m) => m[1]!);
    expect(shorthands.length).toBeGreaterThan(0);
    expect(shorthands.filter((value) => /(^|[\s/])[\d.]+(px|rem)\b/.test(value))).toEqual([]);
  });

  it("sizes the count of a state through a token, in the diagram and in the heading of the phone list", () => {
    expect(rule(".process-node-count")).toMatch(/font-size:\s*var\(--text-(xs|sm|md|lg|xl)\);/);
  });

  it("gives code, kbd, pre and samp the mono font, and no rule names a mono font of its own", () => {
    expect(rule("code, kbd, pre, samp")).toMatch(/font-family:\s*var\(--font-mono\);/);
    const families = [...css.matchAll(/font-family:\s*([^;]+);/g)].map((m) => m[1]!);
    expect(families.filter((f) => /monospace/.test(f))).toEqual([]);
  });

  it("gives .mono the mono font also on a field and a link button, whose rules set font: inherit", () => {
    expect(rule(".mono, .field .mono, button.link-button.mono")).toMatch(/font-family:\s*var\(--font-mono\);/);
  });

  it("gives counts and times tabular numbers", () => {
    expect(rule("time, table, .count, .run-time")).toMatch(/font-variant-numeric:\s*tabular-nums;/);
    expect(rule(".run-count")).toMatch(/font-variant-numeric:\s*tabular-nums;/);
    expect(rule(".issue")).toMatch(/font-variant-numeric:\s*tabular-nums;/);
    expect(rule(".process-node-count")).toMatch(/font-variant-numeric:\s*tabular-nums;/);
  });

  it("gives prose the prose leading: the spec, the chat, the findings, the owner reason of a question and the summary, error and reason of a run", () => {
    expect(
      rule(".message-markdown, .message-text, .spec, .sighting-description, .context, .owner-reason, .summary, .run-summary, .run-error, .run-reason"),
    ).toMatch(
      /line-height:\s*var\(--leading-prose\);/,
    );
  });

  it("gives buttons and fields the font of the page", () => {
    expect(rule("button, input, select, textarea")).toMatch(/font:\s*inherit;/);
  });

  it("gives each text field at least 1rem on a touch device, so iOS does not zoom the page on focus", () => {
    expect(coarse, "@media (pointer: coarse)").not.toBeNull();
    const rules = [...coarse![1]!.matchAll(/([^{}]+)\{([^}]*)\}/g)].map(([, selector, body]) => ({
      selectors: items(selector!),
      body: body!,
    }));
    expect(rules).toHaveLength(1);
    const [{ selectors, body }] = rules as [(typeof rules)[number]];
    expect([...body.matchAll(/font-size:\s*([^;]+);/g)].map((m) => m[1])).toEqual(["max(var(--text-md), 1rem)"]);
    expect(selectors).toEqual(
      expect.arrayContaining(['input:not([type="checkbox"], [type="radio"])', "select", "textarea"]),
    );
    // Each rule outside the block that sets the font of a field must be in the block, with the same selector, so
    // that the block wins over it.
    const fields = [...outsideCoarse.replace(/\/\*[\s\S]*?\*\//g, "").matchAll(/([^{}]+)\{([^}]*)\}/g)]
      .filter(([, , ruleBody]) => /(?<![\w-])font(-size)?:/.test(ruleBody!))
      .flatMap(([, selector]) => items(selector!))
      .filter((item) => /(^|[\s>])(input|select|textarea)$|\.sighting-message$/.test(item));
    expect(fields).toEqual(expect.arrayContaining([".field textarea", ".sighting-decide > .sighting-message"]));
    const missing = fields.filter(
      (item) => !selectors.includes(item === "input" ? 'input:not([type="checkbox"], [type="radio"])' : item),
    );
    expect(missing).toEqual([]);
  });
});
