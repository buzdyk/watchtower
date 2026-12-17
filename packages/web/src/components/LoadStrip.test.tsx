import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { LoadStrip } from "./LoadStrip.tsx";

const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");

// The body of the first rule with the selector, at the top level or in a media query.
function rule(selector: string, from = css): string {
  const start = from.indexOf(`${selector} {`);
  expect(start, selector).toBeGreaterThanOrEqual(0);
  return from.slice(start, from.indexOf("}", start));
}

describe("LoadStrip", () => {
  it("is a status with the hidden text Loading…", () => {
    render(<LoadStrip />);
    const status = screen.getByRole("status");
    expect(status).toHaveClass("load-strip");
    expect(status).toHaveTextContent("Loading…");
    expect(screen.getByText("Loading…")).toHaveClass("visually-hidden");
  });

  it("holds its space, shows after 500 ms and stays visible, with the delay in the CSS", () => {
    const strip = rule(".load-strip");
    expect(strip).toMatch(/\n  height: /);
    expect(strip).toMatch(/\n  opacity: 0;/);
    expect(strip.match(/\b500ms\b/g)).toHaveLength(2);
    expect(strip).toMatch(/load-strip-in [^,;]*\b500ms forwards[,;]/);
    const fade = css.slice(css.indexOf("@keyframes load-strip-in"), css.indexOf("@keyframes load-strip-move"));
    expect(fade).toMatch(/@keyframes load-strip-in \{\s*to \{\s*opacity: 1;\s*\}\s*\}/);
  });

  it("shows after the same delay, stays visible and does not move with reduced motion", () => {
    const reduced = css.slice(css.indexOf("@keyframes load-strip-move"));
    const strip = rule(".load-strip", reduced.slice(reduced.indexOf("@media (prefers-reduced-motion: reduce)")));
    expect(strip).toMatch(/animation: load-strip-in [^,;]*\b500ms forwards;/);
    expect(strip).not.toContain("load-strip-move");
  });

  it("has a border in forced-colors mode, where the browser removes its background", () => {
    const forced = css.slice(css.indexOf("@keyframes load-strip-move"));
    const strip = rule(".load-strip", forced.slice(forced.indexOf("@media (forced-colors: active)")));
    expect(strip).toMatch(/\n    border: 1px solid CanvasText;/);
  });
});
