import { render, screen } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { describe, expect, it } from "vitest";
import { IssueIconLink, PrIconLink } from "./IconLinks.tsx";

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
        <IssueIconLink issue="WT-12" />
      </MemoryRouter>,
    );
    const link = screen.getByRole("link", { name: "Issue WT-12" });
    expect(link).toHaveAttribute("href", "/issues/WT-12");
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
    expect(link).toHaveAttribute("target", "_blank");
    expect(link).toHaveAttribute("rel", "noreferrer");
    expectOneHiddenIcon(link);
    expect(screen.getByRole("link", { name: "Pull request https://example.com/review" })).toBeInTheDocument();
  });
});
