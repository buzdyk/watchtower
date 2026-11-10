import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { RunStatus } from "@watchtower/contract";
import { describe, expect, it } from "vitest";

// Vitest gives an empty string for a CSS import, so the tests read the file. jsdom computes no colors, so the
// tests check the tokens and the rules, not the colors on the page.
const css = readFileSync(resolve(import.meta.dirname, "styles.css"), "utf8");
// Each rule as its selectors and its declarations. The comments go first, so that a comment is not part of a
// selector. The selector of a rule in a media block is the text after the last "{".
const rules = css
  .replace(/\/\*[\s\S]*?\*\//g, "")
  .split("}")
  .filter((chunk) => chunk.includes("{"))
  .map((chunk) => {
    const parts = chunk.split("{");
    return { selectors: parts.at(-2)!.split(",").map((s) => s.trim()), body: parts.at(-1)! };
  });

const light = /^:root \{\n([\s\S]*?)\n\}\n/m.exec(css)?.[1] ?? "";
const dark = /@media \(prefers-color-scheme: dark\) \{\n {2}:root \{\n([\s\S]*?)\n {2}\}\n\}\n/.exec(css)?.[1] ?? "";

const defined = (block: string) => new Set([...block.matchAll(/^\s*--([a-z0-9-]+):/gm)].map((m) => m[1]));

const grays = Array.from({ length: 12 }, (_, i) => `gray-${i + 1}`);
const roles = ["accent", "success", "attention", "danger", "done", "severe", "neutral"];
const roleTokens = roles.flatMap((role) => [`${role}-fg`, `${role}-muted`, `${role}-emphasis`]);

const oldNames = [
  "bg",
  "surface",
  "border",
  "muted",
  "text",
  "accent",
  "accent-text",
  "accent-soft",
  "warn-soft",
  "warn-text",
  "danger",
  "danger-soft",
  "ok-soft",
  "ok-text",
];

// The declarations of the rules whose selector list has this selector.
const rulesFor = (selector: string) =>
  rules
    .filter((r) => r.selectors.includes(selector))
    .map((r) => r.body)
    .join("");

// The value of a property for this selector. A later declaration overrides an earlier one, as in the browser, so
// the last one wins. The tests read each rule on its own, because the last declaration of a rule can have no ";"
// before the "}".
const valueOf = (selector: string, property: string) =>
  rules
    .filter((r) => r.selectors.includes(selector))
    .flatMap((r) => [...r.body.matchAll(new RegExp(`(?:^|[^-])${property}:\\s*([^;]+?)\\s*(?:;|$)`, "g"))])
    .at(-1)?.[1];

// The role of a color value: "var(--danger-fg)" with the suffix "fg" gives "danger".
const roleIn = (value: string | undefined, suffix: string) =>
  new RegExp(`^var\\(--([a-z]+)-${suffix}\\)$`).exec(value ?? "")?.[1];

// The role of a badge class: the role of its text color, and its background has the same role.
const roleOf = (selector: string) => {
  const fg = roleIn(valueOf(selector, "color"), "fg");
  const bg = roleIn(valueOf(selector, "background"), "muted");
  expect(fg, `${selector} color`).toBeDefined();
  expect(bg, `${selector} background`).toBe(fg);
  return fg;
};

// The badges with neutral text on no background. A ring shows their edge.
const ringBadges = [".badge-auto-resolved", ".badge-not-published"];

const sources = (dir: string): string[] =>
  readdirSync(dir, { withFileTypes: true }).flatMap((e) =>
    e.isDirectory() ? sources(join(dir, e.name)) : /\.(tsx?|css)$/.test(e.name) ? [join(dir, e.name)] : [],
  );

describe("color tokens", () => {
  it("has the 12 gray steps and each role in light and in dark", () => {
    for (const block of [light, dark]) {
      const names = defined(block);
      for (const name of [...grays, ...roleTokens, "fg-on-emphasis"]) expect(names, name).toContain(name);
    }
  });

  it("still follows the theme of the system", () => {
    expect(rulesFor(":root")).toMatch(/color-scheme:\s*light dark;/);
    expect(dark).not.toBe("");
  });

  it("has no old token name, in a definition or in a use", () => {
    for (const file of sources(import.meta.dirname)) {
      if (file.endsWith("colors.test.ts")) continue;
      const text = readFileSync(file, "utf8");
      // A use is the name after "var(", also with a space or a fallback after it. A definition is the name before
      // ":", at any position in a line. A longer name, such as --text-sm or --accent-fg, is not an old name.
      for (const name of oldNames) {
        const end = "(?![a-z0-9-])";
        expect(text, `${file}: --${name}`).not.toMatch(new RegExp(`var\\(\\s*--${name}${end}|--${name}${end}\\s*:`));
      }
    }
  });

  it("uses only tokens that :root defines", () => {
    const names = defined(light);
    const used = new Set([...css.matchAll(/var\(--([a-z0-9-]+)/g)].map((m) => m[1]));
    for (const name of used) expect(names, name).toContain(name);
  });

  it("has no color outside :root, so each color follows the theme", () => {
    // A mask uses only the alpha of a color, so the theme does not change it.
    const outside = rules
      .filter((r) => !r.selectors.includes(":root"))
      .flatMap((r) => r.body.split(";").map((d) => d.trim()))
      .filter((d) => !d.startsWith("mask-image:"));
    for (const declaration of outside) {
      expect(declaration).not.toMatch(/(?:rgba?|hsla?|hwb|lab|lch|oklab|oklch|color)\(|#[0-9a-f]{3,8}\b/i);
    }
  });

  it("has the shadows and the backdrop in light and in dark", () => {
    for (const name of ["shadow", "shadow-popup", "backdrop"]) {
      expect(defined(light), name).toContain(name);
      expect(defined(dark), name).toContain(name);
    }
    expect(valueOf(".nav-popup", "box-shadow")).toBe("var(--shadow-popup)");
    expect(valueOf(".modal", "box-shadow")).toBe("var(--shadow-popup)");
    expect(valueOf(".modal-backdrop", "background")).toBe("var(--backdrop)");
  });

  it("puts the page on gray 1 and 12, and a card on gray 2 and 6", () => {
    expect(rulesFor("body")).toMatch(/background:\s*var\(--gray-1\);/);
    expect(rulesFor("body")).toMatch(/(^|[^-])color:\s*var\(--gray-12\);/);
    expect(rulesFor(".card")).toMatch(/background:\s*var\(--gray-2\);/);
    expect(rulesFor(".card")).toMatch(/border:[^;]*var\(--gray-6\);/);
  });

  it("puts a component on a card on gray 3, 4 or 5", () => {
    // Gray 1 is the page. In light mode it is lighter than the card on gray 2, so a component on gray 1 does not
    // stand out from its card.
    const components = [
      ".nav-links > li > a:hover",
      ".message-markdown code",
      ".message-markdown pre",
      ".spec",
      ".process-node rect",
    ];
    for (const selector of components) {
      expect(valueOf(selector, "background") ?? valueOf(selector, "fill"), selector).toMatch(/^var\(--gray-[345]\)$/);
    }
  });
});

describe("status roles", () => {
  it.each([
    // CI passed, run done
    [".badge-passed", "success"],
    [".badge-done", "success"],
    // CI failed, run failed, merge verdict hold (the "no" of the verdict)
    [".badge-failed", "danger"],
    // waiting, queued, needs answer
    [".badge-waiting", "attention"],
    [".badge-queued", "attention"],
    [".badge-needs-user", "attention"],
    // PR merged, watch done
    [".badge-merged", "done"],
    [".badge-watch-done", "done"],
    // interrupted
    [".badge-interrupted", "severe"],
    // not started, unknown: a badge with no class of its own
    [".badge", "neutral"],
    [".badge-running", "accent"],
  ])("%s uses the %s role", (selector, role) => {
    expect(roleOf(selector)).toBe(role);
  });

  // The run count of a watch row has the role of the run badge. A status whose badge has no class of its own keeps
  // the neutral role of .badge, so its run count has no color of its own.
  it.each(RunStatus.options)("colors the run count of the %s status as its badge", (status) => {
    const count = valueOf(`.run-count-${status}`, "color");
    if (rulesFor(`.badge-${status}`) === "") {
      expect(count, status).toBeUndefined();
      return;
    }
    expect(roleIn(count, "fg"), status).toBe(roleOf(`.badge-${status}`));
  });

  it("shows a denied tool call in the severe role", () => {
    const body = rulesFor(".activity-table tr.activity-denied td");
    expect(body).toMatch(/(^|[^-])color:\s*var\(--severe-fg\);/);
    expect(body).toMatch(/background:\s*var\(--severe-muted\);/);
  });

  it("points each badge class to a role", () => {
    const selectors = new Set(
      rules
        .flatMap((r) => r.selectors)
        .filter((s) => /^(button)?\.badge-[a-z-]+$/.test(s)),
    );
    expect(selectors.size).toBeGreaterThan(10);
    for (const selector of selectors) {
      if (ringBadges.includes(selector)) {
        expect(roleIn(valueOf(selector, "color"), "fg"), selector).toBe("neutral");
        expect(valueOf(selector, "background"), selector).toBe("transparent");
        continue;
      }
      expect(roles, selector).toContain(roleOf(selector));
    }
  });

  // A .badge-* class has the specificity of .badge, so its color and its background win only in a later rule.
  it("puts each badge class after .badge", () => {
    const badge = rules.findLastIndex((r) => r.selectors.includes(".badge"));
    expect(badge).toBeGreaterThan(-1);
    const earlier = rules
      .slice(0, badge)
      .flatMap((r) => r.selectors)
      .filter((s) => /^\.badge-[a-z-]+$/.test(s));
    expect(earlier).toEqual([]);
  });
});

// The value of a token in a :root block. The tokens of the colors are hex, with an optional alpha.
const tokenIn = (block: string, name: string) => new RegExp(`^\\s*--${name}:\\s*([^;]+);`, "m").exec(block)?.[1]?.trim();

type Rgba = [number, number, number, number];

const parseHex = (hex: string): Rgba => {
  const m = /^#([0-9a-f]{6})([0-9a-f]{2})?$/i.exec(hex);
  if (!m) throw new Error(`not a hex color: ${hex}`);
  const [, rgb = "", alpha] = m;
  const n = (i: number) => parseInt(rgb.slice(i, i + 2), 16);
  return [n(0), n(2), n(4), alpha ? parseInt(alpha, 16) / 255 : 1];
};

// A color with alpha over an opaque color, as the browser paints it.
const over = ([r, g, b, a]: Rgba, [br, bg, bb]: Rgba): Rgba => [
  r * a + br * (1 - a),
  g * a + bg * (1 - a),
  b * a + bb * (1 - a),
  1,
];

// The relative luminance and the contrast ratio of WCAG 2.2.
const luminance = ([r, g, b]: Rgba) => {
  const channel = (c: number) => {
    const s = c / 255;
    return s <= 0.04045 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * channel(r) + 0.7152 * channel(g) + 0.0722 * channel(b);
};

const contrast = (a: Rgba, b: Rgba) => {
  const [la, lb] = [luminance(a), luminance(b)];
  return (Math.max(la, lb) + 0.05) / (Math.min(la, lb) + 0.05);
};

const themes = [
  ["light", light],
  ["dark", dark],
] as const;
// A badge or a status icon is on the page (gray 1), on a card (gray 2), or on a list row under the pointer (gray 4)
// or with the focus or the selection (gray 5).
const surfaces = ["gray-1", "gray-2", "gray-4", "gray-5"];
const color = (block: string, name: string) => parseHex(tokenIn(block, name)!);
// The contrast check reads these colors as opaque: luminance and contrast ignore the alpha of a color, and over
// ignores the alpha of the color below. A muted color can have alpha, because over blends it first.
const opaque = [...roles.map((role) => `${role}-fg`), "gray-11", ...surfaces];

// Each case: the theme, the mark, its color, the color next to it, and the ratio, in the name of the test.
const surfaceCases = themes.flatMap(([theme, block]) =>
  surfaces.flatMap((surface) => {
    const page = color(block, surface);
    const badges = roles.map((role) => {
      const ring = color(block, `${role}-fg`);
      const background = over(color(block, `${role}-muted`), page);
      return [theme, `${role} badge ring`, `--${role}-fg`, `--${role}-muted on --${surface}`, contrast(ring, background)] as const;
    });
    // The icons of the run count and the heartbeat, and the ring of a badge with no background.
    const icons = [...roles.map((role) => `${role}-fg`), "gray-11"].map(
      (fg) => [theme, `${fg} icon or ring`, `--${fg}`, `--${surface}`, contrast(color(block, fg), page)] as const,
    );
    return [...badges, ...icons];
  }),
);
// The accent badge on a checked option (.option:has(input:checked)). Its ring is against the badge background
// inside it and against the option background outside it.
const optionCases = themes.flatMap(([theme, block]) => {
  const ring = color(block, "accent-fg");
  const option = over(color(block, "accent-muted"), color(block, "gray-2"));
  const badge = over(color(block, "accent-muted"), option);
  return [
    [theme, "accent badge ring on a checked option", "--accent-fg", "--accent-muted on the option", contrast(ring, badge)],
    [theme, "accent badge ring on a checked option", "--accent-fg", "--accent-muted on --gray-2", contrast(ring, option)],
  ] as const;
});
const markCases = [...surfaceCases, ...optionCases];

// Text in a status color or in gray 11 is on the page (gray 1), or on a list row under the pointer (gray 4) or with
// the focus or the selection (gray 5). A card (gray 2) is between gray 1 and gray 4. The text of a badge is on its
// muted background over the same surfaces.
const textColors = [...roles.map((role) => `${role}-fg`), "gray-11"];
const textCases = themes.flatMap(([theme, block]) =>
  ["gray-1", "gray-4", "gray-5"].flatMap((surface) => {
    const page = color(block, surface);
    const plain = textColors.map((fg) => [theme, `--${fg}`, `--${surface}`, contrast(color(block, fg), page)] as const);
    const badges = roles.map((role) => {
      const background = over(color(block, `${role}-muted`), page);
      return [theme, `--${role}-fg`, `--${role}-muted on --${surface}`, contrast(color(block, `${role}-fg`), background)] as const;
    });
    return [...plain, ...badges];
  }),
);

// The text of each component, with no tests.
const components = sources(import.meta.dirname)
  .filter((file) => file.endsWith(".tsx") && !file.endsWith(".test.tsx"))
  .map((file) => readFileSync(file, "utf8"));
// The classes that a className in the components puts next to "badge", such as "sighting-hint".
const badgeClassNames = components
  .flatMap((text) => [...text.matchAll(/className=\{?[`"]([^`"]*)/g)].map((m) => m[1]!.split(/\s+/)))
  .filter((tokens) => tokens.includes("badge"))
  .flatMap((tokens) => tokens.filter((t) => /^[a-z][a-z0-9-]*$/.test(t)));
const isBadge = (name: string) => name === "badge" || name.startsWith("badge-") || badgeClassNames.includes(name);
// The compounds of a selector: "a > b.c" has "a" and "b.c".
const compoundsOf = (selector: string) => selector.split(/[\s>+~]+/).filter(Boolean);
// The classes of a compound. A class in ":not()" does not select the element.
const classesOf = (compound: string) =>
  [...compound.replace(/:not\([^)]*\)/g, "").matchAll(/\.([a-z0-9-]+)/g)].map((m) => m[1]!);

describe("status contrast (WCAG 1.4.11)", () => {
  it.each(markCases.map(([theme, mark, fg, bg, ratio]) => [theme, mark, fg, bg, ratio.toFixed(2), ratio]))(
    "%s: %s, %s against %s: %s:1",
    (_theme, _mark, _fg, _bg, _shown, ratio) => {
      expect(ratio).toBeGreaterThanOrEqual(3);
    },
  );

  it.each(themes)("%s: the colors of the contrast check are opaque", (_theme, block) => {
    for (const name of opaque) expect(color(block, name)[3], name).toBe(1);
  });

  it("rings each badge in the color of its text, so the ring has the contrast of the text role", () => {
    expect(valueOf(".badge", "box-shadow")).toBe("inset 0 0 0 1px currentColor");
    expect(badgeClassNames).toContain("sighting-hint");
    // A rule styles the badge when the last compound of a selector has a badge class. The compound can have a
    // tag and a state, as in "button.badge-blocked:hover".
    const badgeRules = rules.filter((r) =>
      r.selectors.some((s) => [...(compoundsOf(s).at(-1) ?? "").matchAll(/\.([a-z0-9-]+)/g)].some((m) => isBadge(m[1]!))),
    );
    const selectors = badgeRules.flatMap((r) => r.selectors);
    expect(selectors).toContain(".sighting-hint");
    expect(selectors).toContain("button.badge-blocked:hover");
    // No badge rule sets a ring of another color, or a border that adds a second edge.
    for (const rule of badgeRules) {
      const name = rule.selectors.join(", ");
      const ring = /box-shadow:\s*([^;]+)/.exec(rule.body)?.[1]?.trim();
      if (ring !== undefined) expect(ring, name).toBe("inset 0 0 0 1px currentColor");
      const borders = rule.body.matchAll(
        /(?:^|[^-])(border(?:-(?:top|right|bottom|left|block|inline)(?:-start|-end)?)?(?:-color|-width|-style)?):\s*([^;]+?)\s*(?:;|$)/g,
      );
      for (const [, property, value] of borders) expect(value, `${name} ${property}`).toMatch(/^(0|none)$/);
    }
  });

  it("dims no badge and no element that holds a badge in its own JSX, so the ring of the badge keeps its contrast", () => {
    // An opacity is a number or a percent.
    const opacities = (body: string) =>
      [...body.matchAll(/(?:^|[^-])opacity:\s*([0-9.]+)(%?)/g)].map((m) => Number(m[1]) / (m[2] ? 100 : 1));
    const selectors = rules.filter((r) => opacities(r.body).some((o) => o < 1)).flatMap((r) => r.selectors);
    // The classes of the dimmed elements that can hold a badge. A last compound with no class, such as "*", also
    // dims a badge child of the compound before it, unless it leaves out the badge with ":not(.badge)".
    const holders: string[] = [];
    for (const selector of selectors) {
      const compounds = compoundsOf(selector);
      const last = compounds.at(-1) ?? "";
      const classes = classesOf(last);
      expect(classes.filter(isBadge), selector).toEqual([]);
      if (classes.length > 0) holders.push(...classes);
      else if (!last.includes(":not(.badge)")) holders.push(...classesOf(compounds.at(-2) ?? ""));
    }
    expect(holders).toContain("select-box");
    // The element of each such class must not hold an element with the class "badge". A void element, such as
    // the input of ".select-box", holds no element.
    const voids = ["input", "img", "br", "hr"];
    for (const name of holders) {
      for (const text of components) {
        for (const open of text.matchAll(new RegExp(`<([a-z]+)\\b[^>]*["'\`\\s]${name}["'\`\\s][^>]*>`, "g"))) {
          if (voids.includes(open[1]!) || open[0].endsWith("/>")) continue;
          const start = open.index + open[0].length;
          const end = text.indexOf(`</${open[1]}>`, start);
          const inner = text.slice(start, end === -1 ? undefined : end);
          expect(inner, name).not.toMatch(/className=[^>]*\bbadge\b/);
        }
      }
    }
  });

  it("colors the heartbeat and the run count icons with tokens of the contrast check", () => {
    expect(valueOf(".heartbeat-healthy", "color")).toBe("var(--success-fg)");
    expect(valueOf(".heartbeat-unhealthy", "color")).toBe("var(--danger-fg)");
    expect(valueOf(".heartbeat-waiting", "color")).toBe("var(--gray-11)");
    for (const status of RunStatus.options) {
      const value = valueOf(`.run-count-${status}`, "color");
      if (value !== undefined) expect(roles, status).toContain(roleIn(value, "fg"));
    }
  });
});

describe("text contrast (WCAG 1.4.3)", () => {
  it.each(textCases.map(([theme, fg, bg, ratio]) => [theme, fg, bg, ratio.toFixed(2), ratio]))(
    "%s: %s as text on %s: %s:1",
    (_theme, _fg, _bg, _shown, ratio) => {
      expect(ratio).toBeGreaterThanOrEqual(4.5);
    },
  );
});
