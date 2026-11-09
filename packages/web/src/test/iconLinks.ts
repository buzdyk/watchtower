import { within } from "@testing-library/react";
import { expect } from "vitest";

// An icon link to a watch in root: the label is its name and its tooltip, and it holds no text. It sits in the header
// line of root, the first .card-meta, or in the line that the selector line gives. No .run-links line holds it.
export function expectWatchIcon(root: HTMLElement, label: string, href: string, line?: string) {
  const link = within(root).getByRole("link", { name: label });
  expect(link).toHaveAttribute("href", href);
  expect(link).toHaveAttribute("title", label);
  expect(link).toHaveClass("icon-link");
  expect(link).toHaveTextContent(/^$/);
  if (line) expect(link.closest(line)).not.toBeNull();
  else expect(link.closest(".card-meta")).toBe(root.querySelector(".card-meta"));
  expect(link.closest(".run-links")).toBeNull();
  return link;
}
