import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, render, screen } from "@testing-library/react";
import ReactMarkdown from "react-markdown";
import { MemoryRouter } from "react-router";
import { describe, expect, it, vi } from "vitest";
import { mockOverflow } from "../test/a11y.ts";
import { Markdown } from "./Markdown.tsx";
import { InTeam } from "../test/render.tsx";

// The test counts the times that the message is parsed. The renderer stays the real one.
vi.mock("react-markdown", async (importOriginal) => {
  const actual = await importOriginal<typeof import("react-markdown")>();
  return { ...actual, default: vi.fn(actual.default) };
});

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
const rule = (selector: string) =>
  new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

function show(text: string) {
  return render(
    <MemoryRouter>
      <InTeam>
        <Markdown text={text} />
      </InTeam>
    </MemoryRouter>,
  ).container.querySelector(".message-markdown")!;
}

describe("Markdown", () => {
  it("keeps the paragraphs and the line breaks", () => {
    const box = show("First line.\nSecond line.\n\nNext paragraph.");
    const paragraphs = box.querySelectorAll("p");
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs[0]!.innerHTML).toBe("First line.<br>\nSecond line.");
    expect(paragraphs[1]).toHaveTextContent("Next paragraph.");
  });

  it("does not parse a message again when the chat shows again with the same text", () => {
    const view = (text: string, load: number) => (
      <MemoryRouter>
        <InTeam>
          <Markdown text={text} />
          <span>{load}</span>
        </InTeam>
      </MemoryRouter>
    );
    const { rerender } = render(view("A **bold** word.", 1));
    const parsed = vi.mocked(ReactMarkdown).mock.calls.length;
    rerender(view("A **bold** word.", 2));
    expect(vi.mocked(ReactMarkdown).mock.calls.length).toBe(parsed);
    rerender(view("A *new* word.", 3));
    expect(vi.mocked(ReactMarkdown).mock.calls.length).toBeGreaterThan(parsed);
    expect(screen.getByText("new").tagName).toBe("EM");
  });

  it("puts the rule that removes the gap at the edges of a message and of a quote after the rule for the gap", () => {
    // The two rules have the same specificity, so the rule that comes later in the file applies.
    const gap = css.indexOf(".message-markdown :is(p, ul, ol, pre, blockquote, .markdown-table) {");
    const edges =
      /\.message-markdown > :last-child,\s*\.message-markdown > :last-child > :last-child,\s*\.message-markdown blockquote > :last-child\s*\{\s*margin-bottom:\s*0;/;
    const first = /\.message-markdown > :first-child\s*\{\s*margin-top:\s*0;/;
    expect(gap).toBeGreaterThan(-1);
    expect(edges.exec(css)?.index).toBeGreaterThan(gap);
    expect(first.exec(css)?.index).toBeGreaterThan(gap);
  });

  it("removes the gap after the last block of each item of a list with blank lines between its items", () => {
    const box = show("- First item.\n\n- Second item.");
    expect([...box.querySelectorAll("li > p:last-child")].map((p) => p.textContent)).toEqual([
      "First item.",
      "Second item.",
    ]);
    // The rule has a higher specificity than the rule for the gap, and it also comes later in the file.
    const gap = css.indexOf(".message-markdown :is(p, ul, ol, pre, blockquote, .markdown-table) {");
    const item = /\.message-markdown li > :last-child\s*\{\s*margin-bottom:\s*0;/;
    expect(item.exec(css)?.index).toBeGreaterThan(gap);
  });

  it("shows a task list item with a disabled checkbox and no bullet", () => {
    const box = show("- [ ] Open\n- [x] Done");
    const items = [...box.querySelectorAll("li")];
    expect(items.map((li) => [li.className, li.textContent?.trim()])).toEqual([
      ["task-list-item", "Open"],
      ["task-list-item", "Done"],
    ]);
    expect([...box.querySelectorAll("input")].map((i) => [i.type, i.disabled, i.checked])).toEqual([
      ["checkbox", true, false],
      ["checkbox", true, true],
    ]);
    expect(rule(".message-markdown .task-list-item")).toMatch(/list-style:\s*none/);
  });

  it("gives no children key to a node with no children", () => {
    show("x");
    const props = vi.mocked(ReactMarkdown).mock.calls.at(-1)![0];
    const plugin = (name: string) =>
      props.remarkPlugins!.find((p) => typeof p === "function" && p.name === name) as () => (tree: object) => void;
    const leaf = { type: "thematicBreak" };
    const text = { type: "text", value: "a" };
    const tree = {
      type: "root",
      children: [leaf, { type: "paragraph", children: [{ type: "link", url: "https://example.com", children: [text] }] }],
    };
    plugin("htmlAsText")()(tree);
    plugin("linkText")()(tree);
    const nodes: object[] = [];
    const collect = (node: { children?: object[] }) => {
      nodes.push(node);
      node.children?.forEach(collect);
    };
    collect(tree);
    expect(nodes.filter((node) => "children" in node && !Array.isArray(node.children))).toEqual([]);
  });

  it("shows a list and an ordered list", () => {
    const box = show("- one\n- two\n\n1. first\n2. second");
    expect([...box.querySelectorAll("ul > li")].map((li) => li.textContent)).toEqual(["one", "two"]);
    expect([...box.querySelectorAll("ol > li")].map((li) => li.textContent)).toEqual(["first", "second"]);
  });

  it("opens a Markdown link and a bare URL in a new tab", () => {
    show("See [the docs](https://example.com/docs) and https://example.com/bare.");
    for (const [name, href] of [
      ["the docs", "https://example.com/docs"],
      ["https://example.com/bare", "https://example.com/bare"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).toHaveAttribute("target", "_blank");
      expect(link).toHaveAttribute("rel", "noopener noreferrer");
    }
  });

  it("shows a mailto link", () => {
    show("[Mail me](mailto:me@example.com)");
    expect(screen.getByRole("link", { name: "Mail me" })).toHaveAttribute("href", "mailto:me@example.com");
  });

  it("links a Linear issue to the issue page of Watch Tower", () => {
    show(
      "[the issue](https://linear.app/vibegarage/issue/WT-12/store-the-runs) and https://linear.app/vibegarage/issue/WT-7",
    );
    for (const [name, href] of [
      ["the issue", "/issues/WT-12"],
      ["https://linear.app/vibegarage/issue/WT-7", "/issues/WT-7"],
    ]) {
      const link = screen.getByRole("link", { name });
      expect(link).toHaveAttribute("href", href);
      expect(link).not.toHaveAttribute("target");
    }
  });

  it("links a Linear issue with no row in the titles to the issue page with no team: its route loads the issue", () => {
    show("https://linear.app/vibegarage/issue/NS-7/sync-the-ns-issues");
    expect(screen.getByRole("link", { name: "https://linear.app/vibegarage/issue/NS-7/sync-the-ns-issues" })).toHaveAttribute("href", "/issues/NS-7");
  });

  it("keeps a Linear URL with a key that is not an issue key as a link to Linear", () => {
    show("https://linear.app/vibegarage/issue/wt-7");
    const link = screen.getByRole("link", { name: "https://linear.app/vibegarage/issue/wt-7" });
    expect(link).toHaveAttribute("href", "https://linear.app/vibegarage/issue/wt-7");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("shows a link with no text as its URL", () => {
    show("A [](https://example.com) B");
    expect(screen.getByRole("link", { name: "https://example.com" })).toHaveAttribute("href", "https://example.com");
  });

  it("shows a reference link with no text as the URL of its definition", () => {
    show("A [][Docs] B\n\n[docs]: https://example.com/docs\n[docs]: https://example.com/other");
    expect(screen.getByRole("link", { name: "https://example.com/docs" })).toHaveAttribute(
      "href",
      "https://example.com/docs",
    );
  });

  it("shows an image in a link as its alt text, with no link in the link", () => {
    const box = show("[![badge](https://img.example/b.png)](https://example.com) [![](https://img.example/c.png)](https://example.com/c)");
    expect(box.querySelector("a a")).toBeNull();
    const links = screen.getAllByRole("link");
    expect(links.map((a) => [a.textContent, a.getAttribute("href")])).toEqual([
      ["badge", "https://example.com"],
      ["https://img.example/c.png", "https://example.com/c"],
    ]);
  });

  it("shows an image reference with no alt text in a link as the URL of its definition", () => {
    show("[![][logo]](https://example.com)\n\n[logo]: https://img.example/logo.png");
    expect(screen.getByRole("link")).toHaveTextContent(/^https:\/\/img\.example\/logo\.png$/);
    expect(screen.getByRole("link")).toHaveAttribute("href", "https://example.com");
  });

  it("shows a link with a different scheme as text", () => {
    const box = show("[click](javascript:alert(1)) [file](file:///etc/passwd) [chat](irc://example.com) [rel](/issues)");
    expect(screen.queryByRole("link")).toBeNull();
    expect(box).toHaveTextContent("click file chat rel");
  });

  it("shows raw HTML as text", () => {
    const box = show('<script>alert(1)</script>\n\nA <b onclick="x()">bold</b> word.\n\n<img src=x onerror="x()">');
    expect(box.querySelector("script, b, img")).toBeNull();
    expect(box).toHaveTextContent("<script>alert(1)</script>");
    expect(box).toHaveTextContent('A <b onclick="x()">bold</b> word.');
    expect(box).toHaveTextContent('<img src=x onerror="x()">');
  });

  it("shows a block of raw HTML as text in a paragraph, with its line breaks", () => {
    const box = show("<details>\n<summary>x</summary>\nbody\n</details>");
    expect(box.querySelector("details, summary")).toBeNull();
    const paragraph = box.querySelector(":scope > p")!;
    expect(paragraph.innerHTML).toBe("&lt;details&gt;<br>\n&lt;summary&gt;x&lt;/summary&gt;<br>\nbody<br>\n&lt;/details&gt;");
  });

  it("strikes through text only with two tildes", () => {
    const box = show("Go to ~/repo~ and ~/b, not ~~there~~.");
    expect([...box.querySelectorAll("del")].map((d) => d.textContent)).toEqual(["there"]);
    expect(box).toHaveTextContent("Go to ~/repo~ and ~/b, not there.");
  });

  it("shows the footnotes of two messages with a hidden label, no back link and no id in common", () => {
    const { container } = render(
      <MemoryRouter>
        <InTeam>
          <Markdown text={"One[^1].\n\n[^1]: First note."} />
          <Markdown text={"Two[^1].\n\n[^1]: Second note."} />
        </InTeam>
      </MemoryRouter>,
    );
    expect(container).not.toHaveTextContent("↩");
    const ids = [...container.querySelectorAll("[id]")].map((e) => e.id);
    expect(ids.length).toBeGreaterThan(0);
    expect(new Set(ids).size).toBe(ids.length);
    expect(screen.queryByRole("heading")).toBeNull();
    const labels = [...container.querySelectorAll("section.footnotes > p")];
    expect(labels.map((p) => [p.textContent, p.className, p.id.endsWith("-footnote-label")])).toEqual([
      ["Footnotes", "visually-hidden", true],
      ["Footnotes", "visually-hidden", true],
    ]);
    const notes = [...container.querySelectorAll("section.footnotes li")];
    expect(notes.map((li) => li.textContent?.trim())).toEqual(["First note.", "Second note."]);
    // The note text has no space at its end.
    expect(notes.map((li) => li.querySelector("p")!.innerHTML)).toEqual(["First note.", "Second note."]);
  });

  it("shows a table in a box that scrolls", () => {
    const box = show("| Case | Result |\n| -- | -- |\n| A | B |");
    const table = box.querySelector(".markdown-table > table")!;
    expect([...table.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["Case", "Result"]);
    expect([...table.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["A", "B"]);
    expect(box).not.toHaveTextContent("|");
    expect(rule(".markdown-table")).toMatch(/overflow-x:\s*auto/);
    expect(rule(".markdown-table")).toMatch(/max-width:\s*100%/);
    // jsdom has no layout, so the table is not wider than its box, and the box is not a tab stop.
    expect(box.querySelector(".markdown-table")).not.toHaveAttribute("tabindex");
    // The items of the messages do not grow to the width of the table.
    expect(css).toMatch(/\.chat > li,\s*\.subagent-messages > li\s*\{[^}]*min-width:\s*0/);
    // Above 768px the page is a grid of the sidebar and the content. The content does not grow to the width of the table.
    expect(css).toMatch(/@media \(min-width: 768px\)[\s\S]*\.content\s*\{[^}]*min-width:\s*0/);
  });

  it("shades each edge of a table box while columns are hidden at that edge", () => {
    const table = rule(".markdown-table");
    // A cover that moves with the table (local) over a shade that stays at the edge of the box (scroll), at each edge.
    for (const edge of ["left", "right"]) {
      expect(table).toMatch(new RegExp(`var\\(--scroll-cover\\) 40%, transparent\\) ${edge} / 32px 100% no-repeat local`));
      expect(table).toMatch(new RegExp(`var\\(--shade-scroll\\), transparent\\) ${edge} / 12px 100% no-repeat scroll`));
    }
    // The covers come first, so they paint over the shades.
    expect(table.lastIndexOf(" local")).toBeLessThan(table.indexOf(" scroll"));
    // On a card the cover has the color of the card.
    expect(css).toMatch(/\n\.card \{[^}]*--scroll-cover:\s*var\(--gray-2\)/);
    // On a row with the keyboard focus the cover has the color of the focused row.
    expect(rule("li:focus-visible > .row")).toMatch(/--scroll-cover:\s*var\(--gray-5\)/);
    expect(rule(":root")).toMatch(/--scroll-cover:\s*var\(--gray-1\)/);
  });

  it("shows inline code and a code block that keeps its spaces", () => {
    const box = show("Run `make up`.\n\n```\nif x:\n    go()\n```");
    expect(box.querySelector("p > code")).toHaveTextContent("make up");
    expect(box.querySelector("pre > code")!.textContent).toBe("if x:\n    go()\n");
    expect(rule(".message-markdown pre")).toMatch(/white-space:\s*pre;/);
    expect(rule(".message-markdown pre")).toMatch(/overflow-x:\s*auto/);
  });

  // A keyboard user can focus a box that scrolls and scroll it with the arrow keys. A box that does not scroll
  // is not a tab stop and has no name. A message can have more than one table or code block, so the box is a group.
  it.each([
    { name: "Table", text: "| Case | Result |\n| -- | -- |\n| A | B |", selector: ".markdown-table" },
    { name: "Code", text: "```\nif x:\n    go()\n```", selector: "pre" },
  ])("puts the box of a $name in the tab order only while its content is wider than the box", ({ name, text, selector }) => {
    const layout = mockOverflow({ scrollWidth: 300, clientWidth: 300 });
    try {
      const box = show(text).querySelector(selector)!;
      expect(box).not.toHaveAttribute("tabindex");
      expect(box).not.toHaveAttribute("role");
      expect(box).not.toHaveAttribute("aria-label");

      act(() => layout.resize({ scrollWidth: 600, clientWidth: 300 }));
      expect(screen.getByRole("group", { name })).toBe(box);
      expect(box).toHaveAttribute("tabindex", "0");

      act(() => layout.resize({ scrollWidth: 300, clientWidth: 300 }));
      expect(box).not.toHaveAttribute("tabindex");
      expect(box).not.toHaveAttribute("role");
      expect(box).not.toHaveAttribute("aria-label");
    } finally {
      layout.restore();
    }
  });

  // A browser moves the focus to the body when the element with the focus loses its tabindex. jsdom keeps the
  // focus, so the test checks the attributes.
  it("keeps the box with the focus in the tab order when the content gets narrower, and takes it out on blur", () => {
    const layout = mockOverflow({ scrollWidth: 600, clientWidth: 300 });
    try {
      const box = show("```\nif x:\n    go()\n```").querySelector("pre")! as HTMLElement;
      act(() => screen.getByRole("group", { name: "Code" }).focus());
      expect(box).toHaveFocus();

      act(() => layout.resize({ scrollWidth: 300, clientWidth: 300 }));
      expect(screen.getByRole("group", { name: "Code" })).toBe(box);
      expect(box).toHaveAttribute("tabindex", "0");

      act(() => box.blur());
      expect(box).not.toHaveAttribute("tabindex");
      expect(box).not.toHaveAttribute("role");
      expect(box).not.toHaveAttribute("aria-label");
    } finally {
      layout.restore();
    }
  });

  // The text of a code block has no box that is as wide as the text, so no ResizeObserver sees a font make it wider.
  it("checks the width of the box again when a font loads", () => {
    const widths = { scrollWidth: 300, clientWidth: 300 };
    const layout = mockOverflow(widths);
    const fonts = new EventTarget();
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    try {
      const box = show("```\nif x:\n    go()\n```").querySelector("pre")!;
      expect(box).not.toHaveAttribute("tabindex");
      widths.scrollWidth = 600;
      act(() => fonts.dispatchEvent(new Event("loadingdone")));
      expect(screen.getByRole("group", { name: "Code" })).toBe(box);
    } finally {
      delete (document as unknown as Record<string, unknown>).fonts;
      layout.restore();
    }
  });

  it("observes the table in the box of a table, and disconnects each ResizeObserver on unmount", () => {
    const layout = mockOverflow({ scrollWidth: 300, clientWidth: 300 });
    try {
      const { container, unmount } = render(
        <MemoryRouter>
          <InTeam>
            <Markdown text={"| Case | Result |\n| -- | -- |\n| A | B |"} />
          </InTeam>
        </MemoryRouter>,
      );
      const box = container.querySelector(".markdown-table")!;
      expect(layout.observed()).toEqual([box, box.querySelector("table")]);
      unmount();
      expect(layout.live()).toBe(0);
    } finally {
      layout.restore();
    }
  });

  it("removes the listeners of the font load and of the blur on unmount", () => {
    const layout = mockOverflow({ scrollWidth: 300, clientWidth: 300 });
    const fonts = new EventTarget();
    const live = new Set<EventListenerOrEventListenerObject>();
    fonts.addEventListener = (_type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (listener) live.add(listener);
    };
    fonts.removeEventListener = (_type: string, listener: EventListenerOrEventListenerObject | null) => {
      if (listener) live.delete(listener);
    };
    Object.defineProperty(document, "fonts", { configurable: true, value: fonts });
    const blur = { added: 0, removed: 0 };
    const add = vi.spyOn(HTMLElement.prototype, "addEventListener").mockImplementation(function (this: HTMLElement, type) {
      if (type === "blur" && this.tagName === "PRE") blur.added += 1;
    });
    const remove = vi.spyOn(HTMLElement.prototype, "removeEventListener").mockImplementation(function (this: HTMLElement, type) {
      if (type === "blur" && this.tagName === "PRE") blur.removed += 1;
    });
    try {
      const { unmount } = render(
        <MemoryRouter>
          <InTeam>
            <Markdown text={"```\nif x:\n    go()\n```"} />
          </InTeam>
        </MemoryRouter>,
      );
      expect(live.size).toBe(1);
      expect(blur.added).toBe(1);
      unmount();
      expect(live.size).toBe(0);
      expect(blur.removed).toBe(1);
    } finally {
      add.mockRestore();
      remove.mockRestore();
      delete (document as unknown as Record<string, unknown>).fonts;
      layout.restore();
    }
  });

  it("checks the width of the box again when the text changes", () => {
    const widths = { scrollWidth: 300, clientWidth: 300 };
    const layout = mockOverflow(widths);
    try {
      const page = (text: string) => (
        <MemoryRouter>
          <InTeam>
            <Markdown text={text} />
          </InTeam>
        </MemoryRouter>
      );
      const { container, rerender } = render(page("```\nshort\n```"));
      expect(container.querySelector("pre")).not.toHaveAttribute("tabindex");
      // A new text gives no resize to the observer of the box, for example when the box has a fixed width.
      widths.scrollWidth = 600;
      rerender(page("```\na very long line\n```"));
      expect(container.querySelector("pre")).toHaveAttribute("tabindex", "0");
    } finally {
      layout.restore();
    }
  });

  it("puts a box in the tab order when its content is wider than the box at the first render", () => {
    const layout = mockOverflow({ scrollWidth: 600, clientWidth: 300 });
    try {
      const box = show("```\nif x:\n    go()\n```");
      expect(screen.getByRole("group", { name: "Code" })).toBe(box.querySelector("pre"));
      expect(box.querySelector("pre")).toHaveAttribute("tabindex", "0");
    } finally {
      layout.restore();
    }
  });

  it("shows a heading below the card title, with no gap in the levels, and smaller than the card title, and bold and italic", () => {
    const box = show("# Plan\n\n## Steps\n\n### Three\n\n#### Four\n\n###### Six\n\nA **bold** and an *italic* word.");
    expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "Plan"],
      ["H4", "Steps"],
      ["H5", "Three"],
      ["H6", "Four"],
      ["H6", "Six"],
    ]);
    expect(box.querySelector("strong")).toHaveTextContent("bold");
    expect(box.querySelector("em")).toHaveTextContent("italic");
    // The sizes are tokens of the size scale, in rem in :root.
    const size = (body: string) => {
      const name = /font-size:\s*var\((--text-\w+)\)/.exec(body)?.[1];
      return Number(new RegExp(`${name}:\\s*([\\d.]+)rem`).exec(rule(":root"))?.[1]);
    };
    expect(size(rule(".message-markdown :is(h1, h2, h3, h4, h5, h6)"))).toBeLessThan(size(rule(".card-title")));
  });

  it("starts the headings at the top level, and closes the gaps between the levels", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <Markdown text={"## Plan\n\n#### Steps\n\n### Back"} top={2} />
        </InTeam>
      </MemoryRouter>,
    );
    expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H2", "Plan"],
      ["H3", "Steps"],
      ["H3", "Back"],
    ]);
  });

  it("gives the headings of a footnote their levels in the order of the page, where the footnotes show at the end", () => {
    const box = show("Text[^1].\n\n[^1]: A note.\n\n    # Note title\n\n### Deep");
    expect(screen.getAllByRole("heading").map((h) => [h.tagName, h.textContent])).toEqual([
      ["H3", "Deep"],
      ["H3", "Note title"],
    ]);
    expect(box.querySelector("section.footnotes h3")).toHaveTextContent("Note title");
  });

  it("shows an image as a link to it, not as an image", () => {
    const box = show("![the chart](https://example.com/chart.png)");
    expect(box.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "the chart" })).toHaveAttribute("href", "https://example.com/chart.png");
  });

  it("shows an image with no alt text and a different scheme as a fixed text", () => {
    const box = show("A ![](javascript:alert(1)) B");
    expect(screen.queryByRole("link")).toBeNull();
    expect(box).toHaveTextContent("A image B");
  });
});
