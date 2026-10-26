import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { Markdown } from "./Markdown.tsx";

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
const rule = (selector: string) =>
  new RegExp(`${selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}\\s*\\{([^}]*)\\}`).exec(css)?.[1] ?? "";

function show(text: string) {
  return render(
    <MemoryRouter>
      <Markdown text={text} />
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

  it("shows a table in a box that scrolls", () => {
    const box = show("| Case | Result |\n| -- | -- |\n| A | B |");
    const table = box.querySelector(".markdown-table > table")!;
    expect([...table.querySelectorAll("th")].map((c) => c.textContent)).toEqual(["Case", "Result"]);
    expect([...table.querySelectorAll("td")].map((c) => c.textContent)).toEqual(["A", "B"]);
    expect(box).not.toHaveTextContent("|");
    expect(rule(".markdown-table")).toMatch(/overflow-x:\s*auto/);
    expect(rule(".markdown-table")).toMatch(/max-width:\s*100%/);
    // The items of the chat do not grow to the width of the table.
    expect(css).toMatch(/\.chat > li,\s*\.subagent-messages > li\s*\{[^}]*min-width:\s*0/);
  });

  it("shows inline code and a code block that keeps its spaces", () => {
    const box = show("Run `make up`.\n\n```\nif x:\n    go()\n```");
    expect(box.querySelector("p > code")).toHaveTextContent("make up");
    expect(box.querySelector("pre > code")!.textContent).toBe("if x:\n    go()\n");
    expect(rule(".message-markdown pre")).toMatch(/white-space:\s*pre;/);
    expect(rule(".message-markdown pre")).toMatch(/overflow-x:\s*auto/);
  });

  it("shows a heading smaller than the card title, and bold and italic", () => {
    const box = show("# Plan\n\nA **bold** and an *italic* word.");
    expect(screen.getByRole("heading", { level: 1, name: "Plan" })).toBeInTheDocument();
    expect(box.querySelector("strong")).toHaveTextContent("bold");
    expect(box.querySelector("em")).toHaveTextContent("italic");
    const size = (body: string) => Number(/font-size:\s*([\d.]+)rem/.exec(body)?.[1]);
    expect(size(rule(".message-markdown :is(h1, h2, h3, h4, h5, h6)"))).toBeLessThan(size(rule(".card-title")));
  });

  it("shows an image as a link to it, not as an image", () => {
    const box = show("![the chart](https://example.com/chart.png)");
    expect(box.querySelector("img")).toBeNull();
    expect(screen.getByRole("link", { name: "the chart" })).toHaveAttribute("href", "https://example.com/chart.png");
  });
});
