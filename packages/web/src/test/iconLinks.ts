import { within } from "@testing-library/react";
import { expect } from "vitest";

// An icon link to a watch: the label is its name and its tooltip, it holds no text, and it sits in the first header
// line of root. No .run-links line holds it. The line is a .card-meta, next to --text-xs, so the icon is 14 px.
export function expectWatchIcon(root: HTMLElement, label: string, href: string) {
  const link = within(root).getByRole("link", { name: label });
  expect(link).toHaveAttribute("href", href);
  expect(link).toHaveAttribute("title", label);
  expect(link).toHaveClass("icon-link");
  expect(link).toHaveTextContent(/^$/);
  expect(link.closest(".card-meta")).toBe(root.querySelector(".card-meta"));
  expect(link.closest(".run-links")).toBeNull();
  expect(link.querySelector("svg")).toHaveAttribute("width", "14");
}
