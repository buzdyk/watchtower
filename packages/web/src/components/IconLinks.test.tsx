import { render, screen } from "@testing-library/react";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { IssueIconLink, PrIconLink, WatchIconLink } from "./IconLinks.tsx";
import { InTeam } from "../test/render.tsx";

// Vitest gives an empty string for a CSS import, so the test reads the file.
const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

// The icon is decoration: the link holds one hidden svg and no text, so the label is the only name.
function expectOneHiddenIcon(link: HTMLElement) {
  const icons = link.querySelectorAll("svg");
  expect(icons).toHaveLength(1);
  expect(icons[0]).toHaveAttribute("aria-hidden", "true");
  expect(link).toHaveTextContent(/^$/);
}

describe("icon links", () => {
  it("names the issue by its key, and opens the issue page in the same tab", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <IssueIconLink issue="WT-12" />
        </InTeam>
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", { name: "Issue WT-12" });
    expect(link).toHaveAttribute("href", "/wt/issues/WT-12");
    expect(link).toHaveAttribute("title", "Issue WT-12");
    expect(link).not.toHaveAttribute("target");
    expectOneHiddenIcon(link);
  });

  it("names the PR by its number, and a URL with no PR number by the URL", () => {
    render(
      <>
        <PrIconLink url="https://github.com/buzdyk/watchtower/pull/42" />
        <PrIconLink url="https://example.com/review" />
      </>,
    );
    const link = screen.getByRole("link", { name: "Pull request #42" });
    expect(link).toHaveAttribute("title", "Pull request #42");
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expectOneHiddenIcon(link);
    expect(screen.getByRole("link", { name: "Pull request https://example.com/review" })).toBeInTheDocument();
  });

  it("shows a tower for a watch, a speech bubble for a chat and a play button for a started watch, in the same tab", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <WatchIconLink to="/watches/w1" label="Open the watch" />
          <WatchIconLink to="/watches/w2" label="Open chat" kind="chat" />
          <WatchIconLink to="/watches/w3" label="Open the watch of WT-40" kind="started" />
        </InTeam>
      </MemoryRouter>,
    );
    const watch = screen.getByRole("link", { name: "Open the watch" });
    expect(watch).toHaveAttribute("href", "/watches/w1");
    expect(watch).toHaveAttribute("aria-label", "Open the watch");
    expect(watch).toHaveAttribute("title", "Open the watch");
    expect(watch).toHaveClass("icon-link");
    expect(watch).not.toHaveAttribute("target");
    expectOneHiddenIcon(watch);
    expect(watch.querySelector("svg")).toHaveClass("lucide-tower-control");
    const chat = screen.getByRole("link", { name: "Open chat" });
    expect(chat).toHaveAttribute("href", "/watches/w2");
    expect(chat).toHaveAttribute("aria-label", "Open chat");
    expect(chat).toHaveAttribute("title", "Open chat");
    expectOneHiddenIcon(chat);
    expect(chat.querySelector("svg")).toHaveClass("lucide-message-square");
    const started = screen.getByRole("link", { name: "Open the watch of WT-40" });
    expect(started).toHaveAttribute("href", "/watches/w3");
    expect(started).toHaveAttribute("title", "Open the watch of WT-40");
    expect(started).toHaveClass("icon-link");
    expect(started).not.toHaveAttribute("target");
    expectOneHiddenIcon(started);
    expect(started.querySelector("svg")).toHaveClass("lucide-circle-play");
  });

  it("gives each icon 16 px, and 14 px when the size is 14", () => {
    render(
      <MemoryRouter>
        <InTeam>
          <IssueIconLink issue="WT-12" />
          <PrIconLink url="https://github.com/buzdyk/watchtower/pull/42" />
          <WatchIconLink to="/watches/w1" label="Open the watch" />
          <IssueIconLink issue="WT-13" size={14} />
          <PrIconLink url="https://github.com/buzdyk/watchtower/pull/43" size={14} />
          <WatchIconLink to="/watches/w2" label="Open chat" kind="chat" size={14} />
        </InTeam>
      </MemoryRouter>,
    );
    const width = (name: string) => screen.getByRole("link", { name }).querySelector("svg")?.getAttribute("width");
    for (const name of ["Issue WT-12", "Pull request #42", "Open the watch"]) expect(width(name)).toBe("16");
    for (const name of ["Issue WT-13", "Pull request #43", "Open chat"]) expect(width(name)).toBe("14");
  });

  it("shows the icon gray, and darker on hover and on keyboard focus", () => {
    // The header line is gray-11 too, so the hover color must differ from it.
    expect(/\.icon-link\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/color:\s*var\(--gray-11\)/);
    expect(/\.icon-link:hover,\s*\.icon-link:focus-visible\s*\{([^}]*)\}/.exec(css)?.[1]).toMatch(/color:\s*var\(--gray-12\)/);
  });
});
