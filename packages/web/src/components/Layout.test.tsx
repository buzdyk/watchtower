import { act, fireEvent, waitFor, within } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ask, chatListItem, extraction, inProgressWatch, question, run, sighting } from "../test/fixtures.ts";
import { changes, fakeClient, reload, setupUser, view, type View } from "../test/render.tsx";

afterEach(() => {
  vi.useRealTimers();
});

const menuButton = (v: View) => v.getByRole("button", { name: "Menu" });
const popup = (v: View) => v.queryByRole("navigation", { name: "Menu" });
// The app name link in the side menu head or in the mobile menu bar.
const appName = (v: View, place: ".sidebar-head" | ".topbar") =>
  v.getAllByRole("link", { name: "Watch Tower, Dashboard" }).find((l) => l.closest(place) !== null)!;

// The rules of styles.css with no comments, and the body of the rule of one selector.
function stylesheet() {
  const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
  const rule = (selector: string) => new RegExp(`(^|\\})\\s*${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`, "m").exec(css)?.[2];
  return { css, rule };
}

// The selector and the z-index of each rule that has a z-index, in the order of the file. A value that is not a plain
// integer, such as one with !important or a var(), makes it throw: the test cannot compare that value.
function zLayers(css: string): [string, number][] {
  return [...css.matchAll(/z-index:\s*([^;}]+)/g)].map((m) => {
    const value = m[1]!.trim();
    const open = css.lastIndexOf("{", m.index);
    const start = Math.max(css.lastIndexOf("}", open), css.lastIndexOf("{", open - 1));
    const selector = css.slice(start + 1, open).trim();
    if (!/^\d+$/.test(value)) throw new Error(`The z-index of ${selector} is not a plain integer: ${value}`);
    return [selector, Number(value)];
  });
}

describe("layout", () => {
  it("shows the minor nav links in gray 11, with no opacity that takes the contrast below what axe asks for", () => {
    // Vitest gives an empty string for a CSS import, so the test reads the file. jsdom has no layout, so it
    // cannot check the contrast.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(/\.nav-links > li > a\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/(^|[^-])color:\s*var\(--gray-11\)/);
    // No rule of the minor links changes the color of the nav links, or adds an opacity.
    const minor = [...css.matchAll(/([^{}]*\.nav-minor[^{}]*)\{([^}]*)\}/g)].map((m) => m[2]);
    expect(minor.join("")).not.toMatch(/opacity|(^|[^-])color:/m);
    const v = view(fakeClient());
    const side = v.getByRole("navigation", { name: "Main" });
    for (const name of ["Ops", "Metrics", "Settings"]) {
      expect(within(side).getByRole("link", { name }).closest(".nav-minor")).not.toBeNull();
    }
  });

  it("has small group titles with space above them, no indent on the links of a group, and a side menu that scrolls", () => {
    // jsdom has no layout, so the test checks the rules.
    const { css, rule } = stylesheet();
    expect(rule(".nav-title")).toMatch(/font-size:\s*var\(--text-xs\);/);
    expect(rule(".nav-title")).toMatch(/letter-spacing:\s*0\.06em;/);
    expect(rule(".nav-title")).toMatch(/padding:\s*var\(--space-4\) var\(--space-3\) var\(--space-1\);/);
    expect(css).not.toMatch(/\.nav-sub\s*>\s*li\s*>\s*a/);
    // From 768px the side menu has the height of the screen. It scrolls, so the minor links stay in reach.
    expect(css).toMatch(/\.sidebar\s*\{[^}]*height:\s*100vh;[^}]*overflow-y:\s*auto;/);
    // The nav has no start button, so it has no rules for one.
    expect(css).not.toMatch(/\.nav-add|\.nav-link-row/);
    // The start card is a target of at least 2rem high, more than the 24px minimum of WCAG 2.5.8.
    const height = rule(".start-card")?.match(/min-height:\s*([\d.]+)rem;/);
    expect(Number(height?.[1])).toBeGreaterThanOrEqual(2);
    expect(rule(".start-card")).toMatch(/border:\s*1px dashed /);
    // A disabled start card keeps its color on hover and shows that it is disabled.
    expect(css).toMatch(/\.start-card:hover:not\(:disabled\),/);
    expect(css).not.toMatch(/\.start-card:hover\s*[,{]/);
    expect(rule(".start-card:disabled")).toMatch(/cursor:\s*not-allowed;[^}]*opacity:\s*0\.5;/);
    // The icon buttons of the rows are a target of 24px, the minimum of WCAG 2.5.8.
    expect(rule("button.icon-button")).toMatch(/min-width:\s*24px;[^}]*min-height:\s*24px;/);
    // The Close or Open button of a chat page keeps its height when the error line beside it wraps.
    expect(rule(".chat-actions")).toMatch(/align-items:\s*flex-start;/);
  });

  it.each([
    ["keeps a plain value, also with no ; before the }", ".a { z-index: 1; } .b { z-index: 2 }", [[".a", 1], [".b", 2]]],
    ["keeps each rule of a selector", ".a { z-index: 1; } .a { z-index: 3; }", [[".a", 1], [".a", 3]]],
    ["throws on a value with !important", ".a { z-index: 50 !important; }", "throws"],
    ["throws on a value from a var()", ".a { z-index: var(--z); }", "throws"],
    ["throws on a negative value", ".a { z-index: -1; }", "throws"],
  ] as const)("reads the z-index of the rules: %s", (_, css, layers) => {
    if (layers === "throws") expect(() => zLayers(css)).toThrow(/z-index/);
    else expect(zLayers(css)).toEqual(layers);
  });

  it("puts the side menu above the content and below the backdrop of a dialog, so the dialog of the teams is on top", () => {
    // jsdom does not paint, so the test checks the z-index of each rule. The dialog of the teams is in the side menu,
    // which is a stacking context. The skip link is above all.
    const layers = zLayers(stylesheet().css);
    const only = (selector: string) => {
      const found = layers.filter(([s]) => s === selector).map(([, z]) => z);
      expect(found, selector).toHaveLength(1);
      return found[0]!;
    };
    const sidebar = only(".sidebar");
    const backdrop = only(".modal-backdrop");
    expect(sidebar).toBeLessThan(backdrop);
    expect(backdrop).toBeLessThan(only(".skip-link"));
    for (const [selector, z] of layers) {
      if (![".sidebar", ".modal-backdrop", ".skip-link"].includes(selector)) expect(z, selector).toBeLessThan(sidebar);
    }
  });

  it("has no title line with a start button, and spaces the runner rows under the title only", () => {
    // jsdom has no layout, so the test checks the rules.
    const { css } = stylesheet();
    expect(css).not.toMatch(/\.page-head|\.start-add/);
    // The runner rows have their space under a title.
    expect(css).toMatch(/\.page h1 \+ \.runner-rows\s*\{/);
    // No page has a line after the runner rows, so no rule spaces one.
    expect(css).not.toMatch(/\.runner-rows \+ \.card-meta/);
    // No runner row item holds a checkout line of its own, so no rule spaces one.
    expect(css).not.toMatch(/\.runner-rows > li > \.checkout-state/);
  });

  it("opens and closes More with a click, and keeps it open on a page of More", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient());
    const side = v.getByRole("navigation", { name: "Main" });
    const more = within(side).getByRole("button", { name: "More" });
    await user.click(more);
    expect(more).toHaveAttribute("aria-expanded", "true");
    const list = within(side).getByRole("list", { name: "More" });
    expect(more).toHaveAttribute("aria-controls", list.id);
    expect(within(list).getAllByRole("link").map((l) => l.textContent)).toEqual(["Done", "Events", "Process"]);
    await user.click(more);
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(within(side).queryByRole("list", { name: "More" })).toBeNull();
    const done = view(fakeClient(), "/watches/done");
    const doneSide = done.getByRole("navigation", { name: "Main" });
    expect(within(doneSide).getByRole("button", { name: "More" })).toHaveAttribute("aria-expanded", "true");
    expect(within(doneSide).getByRole("link", { name: "Done" })).toHaveAttribute("aria-current", "page");
  });

  it("has a skip link first, which moves the focus to main", async ({ signal }) => {
    const v = view(fakeClient(), "/inbox/routing");
    const user = setupUser(signal);
    await user.tab();
    const skip = v.getByRole("link", { name: "Skip to main content" });
    expect(skip).toHaveFocus();
    await user.click(skip);
    const main = v.getByRole("main");
    expect(main).toHaveFocus();
    expect(within(main).getByRole("heading", { level: 1, name: "Routing" })).toBeInTheDocument();
    // Main can get the focus only from the skip link. When the focus leaves main, a click on its text cannot
    // give the focus to main again.
    await user.tab();
    expect(main).not.toHaveFocus();
    expect(main).not.toHaveAttribute("tabindex");
  });

  it("keeps main as a focus target after the skip when the window loses the focus", async ({ signal }) => {
    const v = view(fakeClient(), "/inbox/routing");
    const user = setupUser(signal);
    await user.click(v.getByRole("link", { name: "Skip to main content" }));
    const main = v.getByRole("main");
    expect(main).toHaveFocus();
    // An Alt-Tab to another window gives a blur to main, but main stays the active element of the page.
    fireEvent.blur(main);
    expect(main).toHaveFocus();
    expect(main).toHaveAttribute("tabindex", "-1");
    await user.tab();
    expect(main).not.toHaveFocus();
    expect(main).not.toHaveAttribute("tabindex");
  });

  it("gives the focus to no control, not to main, on a click in main outside a control", async ({ signal }) => {
    const v = view(fakeClient(), "/inbox/routing");
    const user = setupUser(signal);
    const main = v.getByRole("main");
    expect(main).not.toHaveAttribute("tabindex");
    await user.click(main);
    expect(document.body).toHaveFocus();
  });

  it("shows the app name and the nav links in the side menu, with Inbox and Watches as titles and Chats apart", async () => {
    const v = view(fakeClient({ sightings: async () => [sighting()] }));
    const side = v.getByRole("navigation", { name: "Main" });
    expect(v.getAllByText("Watch Tower").length).toBeGreaterThan(0);
    await within(side).findByRole("link", { name: /^Routing/ });
    expect(within(side).getAllByRole("link").map((l) => l.textContent)).toEqual([
      "Routing 1 open",
      "Questions",
      "Extractions",
      "Asks",
      "Scoping",
      "Dev",
      "Handoff",
      "Chats",
      "Ops",
      "Metrics",
      "Settings",
    ]);
    expect(within(side).getByText("Inbox").closest("a")).toBeNull();
    const inbox = within(side).getByRole("list", { name: "Inbox" });
    expect(within(inbox).getAllByRole("link").map((l) => l.textContent)).toEqual(["Routing 1 open", "Questions", "Extractions", "Asks"]);
    expect(within(side).getByText("Watches").closest("a")).toBeNull();
    const watches = within(side).getByRole("list", { name: "Watches" });
    expect(within(watches).getAllByRole("link").map((l) => l.textContent)).toEqual(["Scoping", "Dev", "Handoff"]);
    // Chats is a link of its own after the stages, with no title and no start button: the start button is on its page.
    const chats = within(side).getByRole("link", { name: "Chats" });
    expect(chats.closest("ul")).not.toBe(watches);
    expect(chats.closest("ul")).toBe(watches.closest("li")!.closest("ul"));
    expect(chats.closest("li")!.previousElementSibling).toBe(watches.closest("li"));
    expect(within(side).queryByRole("button", { name: "New chat" })).not.toBeInTheDocument();
    // Ops and Settings sit apart, in the minor group, with no icon.
    const ops = within(side).getByRole("link", { name: "Ops" });
    expect(ops.closest(".nav-minor")).toBe(within(side).getByRole("link", { name: "Settings" }).closest(".nav-minor"));
    expect(ops.querySelector("svg")).toBeNull();
    // Done, Events and Process are for a look back: they go last, under More, which is closed at the start.
    const more = within(side).getByRole("button", { name: "More" });
    expect(more).toHaveAttribute("aria-expanded", "false");
    expect(within(side).queryByRole("list", { name: "More" })).toBeNull();
  });

  for (const [path, name] of [
    ["/inbox/routing", "Routing"],
    ["/inbox/questions", "Questions"],
    ["/inbox/extractions", "Extractions"],
    ["/inbox/asks", "Asks"],
    ["/events", "Events"],
    ["/process", "Process"],
    ["/watches", "Scoping"],
    ["/watches/scoping", "Scoping"],
    ["/watches/dev", "Dev"],
    ["/watches/handoff", "Handoff"],
    ["/watches/chats", "Chats"],
    ["/watches/done", "Done"],
  ] as const) {
    it(`marks ${name} as the active link on ${path}`, async () => {
      const v = view(fakeClient(), path);
      const side = v.getByRole("navigation", { name: "Main" });
      expect(within(side).getAllByRole("link", { current: "page" }).map((l) => l.textContent)).toEqual([name]);
      expect(await v.findByRole("heading", { level: 1, name })).toBeInTheDocument();
    });
  }

  describe("the app name", () => {
    // The name in the side menu head and in the mobile menu bar: the same link in both places.
    const names = (v: View) => ({ side: appName(v, ".sidebar-head"), bar: appName(v, ".topbar") });

    for (const place of ["side", "bar"] as const) {
      it(`is a link to the Dashboard of the team in the ${place === "side" ? "side menu" : "mobile menu bar"}, with the name as its text`, () => {
        const link = names(view(fakeClient()))[place];
        expect(link).toHaveAttribute("href", "/wt/dashboard");
        expect(link).toHaveTextContent(/^Watch Tower$/);
        expect(link).toHaveClass("brand");
      });

      it(`is the current page on the Dashboard in the ${place === "side" ? "side menu" : "mobile menu bar"}, and no nav link is`, async ({ signal }) => {
        const v = view(fakeClient(), "/wt/dashboard");
        expect(names(v)[place]).toHaveAttribute("aria-current", "page");
        expect(within(v.getByRole("navigation", { name: "Main" })).queryAllByRole("link", { current: "page" })).toEqual([]);
        await setupUser(signal).click(menuButton(v));
        expect(within(popup(v)!).queryAllByRole("link", { current: "page" })).toEqual([]);
        expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
      });

      it(`is not the current page on another page in the ${place === "side" ? "side menu" : "mobile menu bar"}`, () => {
        const v = view(fakeClient(), "/wt/ops");
        expect(names(v)[place]).not.toHaveAttribute("aria-current");
      });

      it(`goes to the Dashboard of the team on a click in the ${place === "side" ? "side menu" : "mobile menu bar"}`, async ({ signal }) => {
        const v = view(fakeClient(), "/wt/ops");
        await setupUser(signal).click(names(v)[place]);
        expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
        expect(names(v)[place]).toHaveAttribute("aria-current", "page");
      });
    }

    it("keeps the text look of the name, with no underline, also on hover, and the focus ring of all controls", () => {
      const { css } = stylesheet();
      const rule = /(^|\})\s*\.brand,\s*\.brand:hover\s*\{([^}]*)\}/m.exec(css)?.[2];
      expect(rule).toMatch(/(^|[^-])color:\s*inherit/);
      expect(rule).toMatch(/text-decoration:\s*none/);
      // No rule of the name takes the outline away.
      const brand = [...css.matchAll(/([^{}]*\.brand[^{}]*)\{([^}]*)\}/g)].map((m) => m[2]);
      expect(brand.join("")).not.toMatch(/outline/);
      expect(/(^|\})\s*:focus-visible\s*\{([^}]*)\}/m.exec(css)?.[2]).toMatch(/outline:\s*2px solid/);
    });
  });

  it("links from the not-found page to the Dashboard", async () => {
    const v = view(fakeClient(), "/nope");
    expect(await v.findByRole("heading", { level: 1, name: "Page not found" })).toBeInTheDocument();
    expect(within(v.getByRole("main")).getByRole("link", { name: "Go to Dashboard" })).toHaveAttribute("href", "/wt/dashboard");
  });

  it("shows the open sighting count on Routing and the count of the questions that wait on Questions", async () => {
    const v = view(
      fakeClient({
        sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" }), sighting({ id: "si3", issue: "WT-32" })],
        open: async () => [question(), question({ id: "q2" })],
      }),
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*3\s*open$/ })).toBeInTheDocument();
    expect(await within(side).findByRole("link", { name: /^Questions\s*2\s*that wait for the overseer$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Ops" })).toBeInTheDocument();
  });

  // The questions of the user show apart from the questions of the overseer, both plain, with no bubble (WT-855).
  it("shows the questions that wait for the user apart from the questions of the overseer on Questions", async () => {
    const v = view(
      fakeClient({
        open: async () => [question(), question({ id: "q2", owner: "user", ownerReason: "a team setting" })],
      }),
    );
    const side = v.getByRole("navigation", { name: "Main" });
    const link = await within(side).findByRole("link", { name: /^Questions\s*1\s*that waits for you\s*1\s*that waits for the overseer$/ });
    expect(link.querySelector(".count-accent")).toHaveTextContent("1 that waits for you");
    expect(link.querySelector(".count")).toBeNull();
  });

  it("shows the unfiled extraction count on Extractions", async () => {
    const v = view(
      fakeClient({
        allExtractions: async () => [extraction(), extraction({ id: "e2" }), extraction({ id: "e3", status: "dropped" })],
      }),
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Extractions\s*2\s*open$/ })).toBeInTheDocument();
  });

  it("shows the count of each nav link as a plain count in gray 10, not as a bubble", async () => {
    const client = fakeClient({
      sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" }), sighting({ id: "si3", issue: "WT-32" })],
      open: async () => [question(), question({ id: "q2" })],
      allExtractions: async () => [extraction(), extraction({ id: "e2" }), extraction({ id: "e3", status: "dropped" })],
      allAsks: async () => [ask(), ask({ id: "k2" }), ask({ id: "k3" }), ask({ id: "k4" })],
      inProgress: async () => [
        inProgressWatch({ id: "w1", latestRun: run({ kind: "scoping" }) }),
        inProgressWatch({ id: "w2", latestRun: run({ kind: "dev" }) }),
        inProgressWatch({ id: "w3", latestRun: run({ kind: "dev" }) }),
        inProgressWatch({ id: "w4", latestRun: run({ kind: "answer" }) }),
      ],
      chats: async () => [chatListItem(), chatListItem({ id: "c2" })],
    });
    const v = view(client);
    const side = v.getByRole("navigation", { name: "Main" });
    for (const [name, count, word] of [
      ["Routing", 3, "open"],
      ["Questions", 2, "that wait for the overseer"],
      ["Extractions", 2, "open"],
      ["Asks", 4, "open"],
      ["Scoping", 1, "open"],
      ["Dev", 2, "open"],
      ["Handoff", 1, "open"],
      ["Chats", 2, "open"],
    ] as const) {
      const link = await within(side).findByRole("link", { name: new RegExp(`^${name}\\s*${count}\\s*${word}$`) });
      expect(link.querySelector(".count-plain")).toHaveTextContent(`${count} ${word}`);
      expect(link.querySelector(".count")).toBeNull();
    }
    expect(client.chats.list).toHaveBeenCalledWith({ closed: false, team: "WT" });
    // Vitest gives an empty string for a CSS import, so the test reads the file.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    const plain = /(^|\})\s*(\/\*[^*]*\*\/\s*)?\.count-plain\s*\{([^}]*)\}/.exec(css)?.[3];
    expect(plain).toMatch(/(^|[^-])color:\s*var\(--gray-10\);/);
    expect(plain).toMatch(/font-size:\s*var\(--text-sm\);/);
    expect(plain).toMatch(/font-variant-numeric:\s*tabular-nums;/);
    // The plain count stays at the right edge of the nav link.
    const right = [...css.matchAll(/([^{}]*)\{([^}]*)\}/g)]
      .filter((m) => /margin-left:\s*auto;/.test(m[2]!))
      .flatMap((m) => m[1]!.replace(/\/\*[\s\S]*?\*\//g, "").split(",").map((sel) => sel.trim()));
    expect(right).toContain(".nav-links .count-plain");
  });

  it("updates the Chats count on a change of the chats", async () => {
    let list = [chatListItem()];
    const v = view(fakeClient({ chats: async () => list }));
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Chats\s*1\s*open$/ })).toBeInTheDocument();
    list = [chatListItem(), chatListItem({ id: "c2" })];
    await act(async () => changes.change("chats"));
    expect(await within(side).findByRole("link", { name: /^Chats\s*2\s*open$/ })).toBeInTheDocument();
  });

  it("shows no count on a stage with no open watches", async () => {
    const v = view(fakeClient({ inProgress: async () => [inProgressWatch({ latestRun: run({ kind: "dev" }) })] }));
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Dev\s*1\s*open$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Scoping" })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Handoff" })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Chats" })).toBeInTheDocument();
  });

  it("marks the stages and Chats when their loads fail", async () => {
    const down = async (): Promise<never> => {
      throw new Error("down");
    };
    const v = view(fakeClient({ inProgress: down, chats: down }));
    const side = v.getByRole("navigation", { name: "Main" });
    for (const name of ["Scoping", "Dev", "Handoff", "Chats"]) {
      expect(await within(side).findByRole("link", { name: new RegExp(`^${name}\\s*could not load$`) })).toBeInTheDocument();
    }
  });

  it("updates the stage counts on a change of the watches", async () => {
    let list = [inProgressWatch({ latestRun: run({ kind: "dev" }) })];
    const v = view(fakeClient({ inProgress: async () => list }));
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Dev\s*1\s*open$/ })).toBeInTheDocument();
    list = [inProgressWatch({ latestRun: run({ kind: "handoff" }) })];
    await act(async () => changes.change("runs"));
    expect(await within(side).findByRole("link", { name: /^Handoff\s*1\s*open$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Dev" })).toBeInTheDocument();
  });

  it("sends an old link of the events to the new page", async () => {
    const v = view(fakeClient(), "/inbox/events");
    expect(await v.findByRole("heading", { level: 1, name: "Events" })).toBeInTheDocument();
  });

  it("shows no count when nothing is open", async () => {
    const v = view(fakeClient());
    const side = v.getByRole("navigation", { name: "Main" });
    const main = v.getByRole("main");
    // The chart of the dashboard loads with the counts of the nav.
    expect(await within(main).findByText("0 in the last 30 days")).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Extractions" })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Asks" })).toBeInTheDocument();
  });

  it("marks Routing when the open sightings could not load", async () => {
    const v = view(
      fakeClient({
        sightings: async () => {
          throw new Error("down");
        },
      }),
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
  });

  it("marks Questions when the open questions could not load", async () => {
    const v = view(
      fakeClient({
        open: async () => {
          throw new Error("down");
        },
      }),
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Extractions" })).toBeInTheDocument();
  });

  it("keeps the last counts and marks Routing and Questions when a refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const down = async (): Promise<never> => {
      throw new Error("down");
    };
    let sightings = async () => [sighting()];
    let open = async () => [question()];
    const v = view(fakeClient({ sightings: () => sightings(), open: () => open() }));
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ })).toBeInTheDocument();
    expect(await within(side).findByRole("link", { name: /^Questions\s*1\s*that waits for the overseer$/ })).toBeInTheDocument();

    sightings = down;
    open = down;
    await reload();
    expect(within(side).getByRole("link", { name: /^Routing\s*1\s*open\s*could not load$/ })).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: /^Questions\s*1\s*that waits for the overseer\s*could not load$/ })).toBeInTheDocument();
  });

  it("takes a decided sighting out of the Routing count at once", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) }),
      "/inbox/routing",
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ })).toBeInTheDocument();
    await user.click(await v.findByRole("button", { name: "Dismiss" }));
    expect(await within(side).findByRole("link", { name: "Routing" })).toBeInTheDocument();
  });

  describe("the Routing item", () => {
    const routing = (nav: HTMLElement) => within(nav).queryByRole("link", { name: /^Routing/ });

    it("shows with the count when the load gives open sightings, in the side menu and the mobile menu", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(fakeClient({ sightings: async () => [sighting(), sighting({ id: "si2", issue: "WT-31" })] }));
      const side = v.getByRole("navigation", { name: "Main" });
      expect(await within(side).findByRole("link", { name: /^Routing\s*2\s*open$/ })).toBeInTheDocument();
      await user.click(menuButton(v));
      expect(within(popup(v)!).getByRole("link", { name: /^Routing\s*2\s*open$/ })).toBeInTheDocument();
    });

    it("is not in the nav when the load gives no open sightings, in the side menu and the mobile menu", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(fakeClient());
      const side = v.getByRole("navigation", { name: "Main" });
      expect(await within(v.getByRole("main")).findByText("0 in the last 30 days")).toBeInTheDocument();
      expect(routing(side)).toBeNull();
      await user.click(menuButton(v));
      expect(within(popup(v)!).getByRole("link", { name: "Questions" })).toBeInTheDocument();
      expect(routing(popup(v)!)).toBeNull();
    });

    it("is not in the nav before the first load is done", async () => {
      const v = view(fakeClient({ sightings: () => new Promise(() => {}) }));
      const side = v.getByRole("navigation", { name: "Main" });
      expect(await within(v.getByRole("main")).findByText("0 in the last 30 days")).toBeInTheDocument();
      expect(routing(side)).toBeNull();
    });

    it("shows with the failed mark when the first load fails", async () => {
      const v = view(
        fakeClient({
          sightings: async () => {
            throw new Error("down");
          },
        }),
      );
      const side = v.getByRole("navigation", { name: "Main" });
      expect(await within(side).findByRole("link", { name: /^Routing\s*could not load$/ })).toBeInTheDocument();
    });

    it("stays on its page when the count goes to 0, and goes when the user goes to another page", async ({ signal }) => {
      const user = setupUser(signal);
      const v = view(
        fakeClient({ sightings: async () => [sighting()], decide: async () => sighting({ status: "dismissed" }) }),
        "/inbox/routing",
      );
      const side = v.getByRole("navigation", { name: "Main" });
      expect(await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ })).toBeInTheDocument();
      await user.click(await v.findByRole("button", { name: "Dismiss" }));
      expect(await v.findByText("No open sightings.")).toBeInTheDocument();
      expect(within(side).getByRole("link", { name: "Routing" })).toHaveAttribute("aria-current", "page");
      await user.click(within(side).getByRole("link", { name: "Questions" }));
      expect(await v.findByRole("heading", { level: 1, name: "Questions" })).toBeInTheDocument();
      expect(routing(side)).toBeNull();
    });

    it("moves the focus to Questions when it goes while it has the focus", async () => {
      let open = [sighting()];
      const v = view(fakeClient({ sightings: async () => open }), "/inbox/questions");
      const side = v.getByRole("navigation", { name: "Main" });
      const link = await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ });
      act(() => link.focus());
      expect(link).toHaveFocus();
      open = [];
      await act(async () => changes.change("sightings"));
      await waitFor(() => expect(routing(side)).toBeNull());
      expect(within(side).getByRole("link", { name: "Questions" })).toHaveFocus();
    });

    it("leaves the focus where it is when it goes while it does not have the focus", async () => {
      let open = [sighting()];
      const v = view(fakeClient({ sightings: async () => open }), "/inbox/questions");
      const side = v.getByRole("navigation", { name: "Main" });
      await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ });
      const events = within(side).getByRole("link", { name: "Ops" });
      act(() => events.focus());
      open = [];
      await act(async () => changes.change("sightings"));
      await waitFor(() => expect(routing(side)).toBeNull());
      expect(events).toHaveFocus();
    });

    it("leaves the focus where it is when it goes after a change of its count while it had the focus", async () => {
      let open = [sighting(), sighting({ id: "si2", issue: "WT-31" })];
      const v = view(fakeClient({ sightings: async () => open }), "/inbox/questions");
      const side = v.getByRole("navigation", { name: "Main" });
      const link = await within(side).findByRole("link", { name: /^Routing\s*2\s*open$/ });
      act(() => link.focus());
      open = [sighting()];
      await act(async () => changes.change("sightings"));
      await within(side).findByRole("link", { name: /^Routing\s*1\s*open$/ });
      const events = within(side).getByRole("link", { name: "Ops" });
      act(() => events.focus());
      open = [];
      await act(async () => changes.change("sightings"));
      await waitFor(() => expect(routing(side)).toBeNull());
      expect(events).toHaveFocus();
    });

    it("keeps the page when the user opens it with no open sightings", async () => {
      const v = view(fakeClient(), "/inbox/routing");
      expect(await v.findByRole("heading", { level: 1, name: "Routing" })).toBeInTheDocument();
      expect(await v.findByText("No open sightings.")).toBeInTheDocument();
    });
  });

  it("takes an answered question out of the Questions page and the Questions count at once", async ({ signal }) => {
    const user = setupUser(signal);
    // Only the first load of the team gives the question. A page with a load of its own gets a list that is not the list
    // of the count. The load of the switcher has no team.
    let loads = 0;
    const v = view(
      fakeClient({
        runs: async () => [run()],
        open: async ({ team }) => (team !== undefined && ++loads === 1 ? [question()] : []),
        answer: async () => question({ status: "answered" }),
      }),
      "/inbox/questions",
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*1\s*that waits for the overseer$/ })).toBeInTheDocument();
    const card = await v.findByRole("article", { name: "Which store holds agent messages?" });
    await user.click(within(card).getByRole("radio", { name: "Linear agent sessions" }));
    await user.click(within(card).getByRole("button", { name: "Confirm answer" }));
    expect(await v.findByText("No questions that wait.")).toBeInTheDocument();
    expect(within(side).getByRole("link", { name: "Questions" })).toBeInTheDocument();
  });

  it("shows the error on the Questions page and marks Questions when the open questions could not load", async () => {
    // Only the first load of the team fails. A page with a load of its own gets a result that is not the result of the
    // count. The load of the switcher has no team.
    let loads = 0;
    const v = view(
      fakeClient({
        runs: async () => [run()],
        open: async ({ team }) => {
          if (team !== undefined && ++loads === 1) throw new Error("down");
          return [question()];
        },
      }),
      "/inbox/questions",
    );
    const side = v.getByRole("navigation", { name: "Main" });
    expect(await within(side).findByRole("link", { name: /^Questions\s*could not load$/ })).toBeInTheDocument();
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load: down");
    expect(v.queryByRole("article")).toBeNull();
  });
});

describe("live sign", () => {
  // The top bar shows on a phone, the side menu on a wider screen: each has the sign, and the CSS hides one.
  const signs = (v: View) =>
    [v.getByRole("banner"), v.getByRole("complementary")].map((bar) =>
      within(bar).getByRole("status", { name: "Live updates" }),
    );

  it("gives each state a dot of its color, and hides one of the two signs at each width, so a screen reader reads one status", () => {
    // Vitest gives an empty string for a CSS import, so the test reads the file. jsdom has no layout and no
    // media queries, so the test checks the rules.
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    // The rules of a block, with the blocks in it: [prelude, body].
    const blocks = (text: string) => {
      const found: [string, string][] = [];
      let depth = 0;
      let from = 0;
      let open = 0;
      for (let i = 0; i < text.length; i++) {
        if (text[i] === "{" && depth++ === 0) open = i;
        if (text[i] === "}" && --depth === 0) {
          found.push([text.slice(from, open).trim(), text.slice(open + 1, i)]);
          from = i + 1;
        }
      }
      return found;
    };
    const body = (rules: [string, string][], prelude: string) =>
      rules
        .filter(([p]) => p === prelude)
        .map(([, b]) => b)
        .join("\n");
    const top = blocks(css);
    expect(body(top, ".live-live .live-dot")).toMatch(/background:\s*var\(--success-fg\);/);
    expect(body(top, ".live-reconnecting .live-dot")).toMatch(/background:\s*var\(--attention-fg\);/);
    expect(body(top, ".live-offline .live-dot")).toMatch(/background:\s*var\(--danger-fg\);/);

    // Below 768px the side menu does not show; from 768px the top bar does not show, and the side menu does.
    expect(body(top, ".sidebar")).toMatch(/(^|[;\s])display:\s*none;/);
    const wide = blocks(body(top, "@media (min-width: 768px)"));
    expect(body(wide, ".topbar")).toMatch(/(^|[;\s])display:\s*none;/);
    expect(body(wide, ".sidebar")).toMatch(/(^|[;\s])display:\s*flex;/);
    // In the side menu the sign is under the name, so the name stays on one line.
    expect(body(wide, ".sidebar-head")).toMatch(/flex-direction:\s*column;/);
    const v = view(fakeClient());
    expect(v.getByRole("banner")).toHaveClass("topbar");
    expect(v.getByRole("complementary")).toHaveClass("sidebar");
  });

  it("shows the state of the stream as a word in a status, with the time of the last ready or change on hover", async () => {
    vi.useFakeTimers({ now: new Date("2026-11-09T09:00:00") });
    const v = view(fakeClient());
    const expectSign = (word: string, state: string, title: string) => {
      for (const sign of signs(v)) {
        expect(sign).toHaveTextContent(new RegExp(`^${word}$`));
        expect(sign.parentElement).toHaveClass(`live-${state}`);
        expect(sign.parentElement).toHaveAttribute("title", title);
        expect(sign.previousElementSibling).toHaveAttribute("aria-hidden", "true");
      }
    };
    expectSign("Reconnecting", "reconnecting", "Since 9:00:00 AM");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      changes.ready();
    });
    expectSign("Live", "live", "Last update at 9:00:05 AM");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(10_000);
      changes.change("runs");
    });
    expectSign("Live", "live", "Last update at 9:00:15 AM");
    await act(async () => {
      await vi.advanceTimersByTimeAsync(5000);
      changes.lost();
    });
    expectSign("Reconnecting", "reconnecting", "Since 9:00:20 AM");
    await act(async () => vi.advanceTimersByTimeAsync(30_000));
    expectSign("Offline", "offline", "Since 9:00:20 AM");
  });
});

describe("old pages", () => {
  for (const path of ["/runs", "/decisions", "/agents"]) {
    it(`sends ${path} to the watches in scoping`, async () => {
      const v = view(fakeClient(), path);
      expect(await v.findByRole("heading", { level: 1, name: "Scoping" })).toBeInTheDocument();
      const side = v.getByRole("navigation", { name: "Main" });
      expect(within(side).getByRole("link", { name: "Scoping" })).toHaveAttribute("aria-current", "page");
    });
  }
});

describe("mobile menu", () => {
  it("opens the popup, moves the focus to its first control, the button of the team switcher, and closes on Escape", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient());
    expect(menuButton(v)).toHaveAttribute("aria-expanded", "false");
    expect(popup(v)).not.toBeInTheDocument();

    await user.click(menuButton(v));
    expect(menuButton(v)).toHaveAttribute("aria-expanded", "true");
    const nav = popup(v);
    expect(nav).toBeInTheDocument();
    expect(menuButton(v).getAttribute("aria-controls")).toBe(nav?.parentElement?.id);
    expect(within(nav!.parentElement!).getByRole("button", { name: /^Team [A-Z]+(\.|$)/ })).toHaveFocus();

    await user.keyboard("{Escape}");
    expect(popup(v)).not.toBeInTheDocument();
    expect(menuButton(v)).toHaveAttribute("aria-expanded", "false");
    expect(menuButton(v)).toHaveFocus();
  });

  it("closes on link click, navigates and marks the new link", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient());
    await user.click(menuButton(v));
    await user.click(within(popup(v)!).getByRole("button", { name: "More" }));
    await user.click(within(popup(v)!).getByRole("link", { name: "Done" }));

    expect(popup(v)).not.toBeInTheDocument();
    expect(menuButton(v)).toHaveFocus();
    expect(v.getByRole("heading", { level: 1, name: "Done" })).toBeInTheDocument();
    await user.click(menuButton(v));
    expect(within(popup(v)!).getByRole("link", { name: "Done" })).toHaveAttribute("aria-current", "page");
  });

  it("closes and goes to the Dashboard on a click on the name in the menu bar", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/wt/ops");
    await user.click(menuButton(v));
    const name = appName(v, ".topbar");
    await user.click(name);
    expect(popup(v)).not.toBeInTheDocument();
    expect(menuButton(v)).toHaveAttribute("aria-expanded", "false");
    expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("closes and goes to the Dashboard on Enter on the name in the menu bar", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/wt/ops");
    await user.click(menuButton(v));
    const name = appName(v, ".topbar");
    act(() => name.focus());
    await user.keyboard("{Enter}");
    expect(popup(v)).not.toBeInTheDocument();
    expect(menuButton(v)).toHaveAttribute("aria-expanded", "false");
    expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("closes on Enter on the name in the menu bar also on the Dashboard", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient(), "/wt/dashboard");
    await user.click(menuButton(v));
    const name = appName(v, ".topbar");
    act(() => name.focus());
    await user.keyboard("{Enter}");
    expect(popup(v)).not.toBeInTheDocument();
  });

  it("closes on a click outside the popup", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient());
    await user.click(menuButton(v));
    await user.click(v.getByRole("heading", { level: 1 }));
    expect(popup(v)).not.toBeInTheDocument();
  });

  it("has More closed each time it opens, unless the page is one of its pages", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient());
    await user.click(menuButton(v));
    await user.click(within(popup(v)!).getByRole("button", { name: "More" }));
    expect(within(popup(v)!).getByRole("list", { name: "More" })).toBeInTheDocument();
    await user.keyboard("{Escape}");
    await user.click(menuButton(v));
    expect(within(popup(v)!).getByRole("button", { name: "More" })).toHaveAttribute("aria-expanded", "false");
    expect(within(popup(v)!).queryByRole("list", { name: "More" })).toBeNull();
  });
});
