import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { PrLink } from "./PrLink.tsx";

describe("PR link", () => {
  it("shows the number of the PR, and opens the PR in a new tab", () => {
    render(<PrLink url="https://github.com/buzdyk/watchtower/pull/42" />);
    const link = screen.getByRole("link", { name: "Pull request #42" });
    expect(link).toHaveTextContent(/^#42$/);
    expect(link).toHaveAttribute("href", "https://github.com/buzdyk/watchtower/pull/42");
    expect(link).toHaveAttribute("target", "_blank");
  });

  it("shows a URL with no PR number as it is", () => {
    render(<PrLink url="https://example.com/review" />);
    expect(screen.getByRole("link", { name: "Pull request https://example.com/review" })).toHaveTextContent(
      /^https:\/\/example\.com\/review$/,
    );
  });
});
