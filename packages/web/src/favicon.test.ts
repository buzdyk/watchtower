import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { render } from "@testing-library/react";
import { TowerControl } from "lucide-react";
import { createElement } from "react";
import { describe, expect, it } from "vitest";

const web = resolve(import.meta.dirname, "..");
const read = (path: string) => readFileSync(resolve(web, path));
const html = read("index.html").toString();
const svg = read("public/icon.svg").toString();
const css = read("src/styles.css").toString();

const light = /^:root \{\n([\s\S]*?)\n\}\n/m.exec(css)?.[1] ?? "";
const dark = /@media \(prefers-color-scheme: dark\) \{\n {2}:root \{\n([\s\S]*?)\n {2}\}\n\}\n/.exec(css)?.[1] ?? "";
const token = (block: string, name: string) => new RegExp(`--${name}: (#[0-9a-f]{6});`).exec(block)?.[1];

describe("favicon", () => {
  it("links the ICO, the SVG and the Apple touch icon in the head", () => {
    const head = new DOMParser().parseFromString(html, "text/html").head;
    const links = [...head.querySelectorAll("link[rel=icon], link[rel=apple-touch-icon]")].map((link) => ({
      rel: link.getAttribute("rel"),
      href: link.getAttribute("href"),
      sizes: link.getAttribute("sizes"),
      type: link.getAttribute("type"),
    }));
    expect(links).toEqual([
      { rel: "icon", href: "/favicon.ico", sizes: "32x32", type: null },
      { rel: "icon", href: "/icon.svg", sizes: null, type: "image/svg+xml" },
      { rel: "apple-touch-icon", href: "/apple-touch-icon.png", sizes: null, type: null },
    ]);
  });

  it("draws the paths of the lucide TowerControl of the app", () => {
    const { container } = render(createElement(TowerControl));
    const lucide = [...container.querySelectorAll("path")].map((path) => path.getAttribute("d"));
    const icon = [...new DOMParser().parseFromString(svg, "image/svg+xml").querySelectorAll("path")].map((path) =>
      path.getAttribute("d"),
    );
    expect(lucide.length).toBeGreaterThan(0);
    expect(icon).toEqual(lucide);
  });

  it("strokes 2.5 wide in #0969da, and in the dark --accent-fg in dark mode", () => {
    const root = new DOMParser().parseFromString(svg, "image/svg+xml").documentElement;
    expect(root.getAttribute("stroke-width")).toBe("2.5");
    expect(root.getAttribute("stroke")).toBe("#0969da");
    expect(token(light, "accent-emphasis")).toBe("#0969da");
    const media = /@media \(prefers-color-scheme: dark\) \{\s*svg \{ stroke: (#[0-9a-f]{6}); \}/.exec(svg);
    expect(media?.[1]).toBe(token(dark, "accent-fg"));
    expect(media?.[1]).toBe("#58a6ff");
  });

  it("has a 32x32 ICO with a transparent background", () => {
    const ico = read("public/favicon.ico");
    // ICONDIR: reserved 0, type 1 (icon), 1 image; then the entry: width, height, ..., size, offset.
    expect([ico.readUInt16LE(0), ico.readUInt16LE(2), ico.readUInt16LE(4)]).toEqual([0, 1, 1]);
    expect([ico[6], ico[7]]).toEqual([32, 32]);
    const offset = ico.readUInt32LE(18);
    expect(offset + ico.readUInt32LE(14)).toBe(ico.length);
    // A 32-bit BMP: BITMAPINFOHEADER, height doubled for the AND mask, then bottom-up BGRA rows.
    expect(ico.readUInt32LE(offset)).toBe(40);
    expect(ico.readUInt16LE(offset + 14)).toBe(32);
    const pixels = offset + 40;
    const alpha = (x: number, y: number) => ico[pixels + ((31 - y) * 32 + x) * 4 + 3];
    expect([alpha(0, 0), alpha(31, 0), alpha(0, 31), alpha(31, 31)]).toEqual([0, 0, 0, 0]);
    // The glyph: the mast at the top center is opaque #0969da.
    const mast = pixels + ((31 - 5) * 32 + 16) * 4;
    expect([...ico.subarray(mast, mast + 4)]).toEqual([0xda, 0x69, 0x09, 0xff]);
  });

  it("has a 180x180 PNG Apple touch icon", () => {
    const png = read("public/apple-touch-icon.png");
    expect(png.subarray(1, 4).toString()).toBe("PNG");
    expect(png.subarray(12, 16).toString()).toBe("IHDR");
    expect([png.readUInt32BE(16), png.readUInt32BE(20)]).toEqual([180, 180]);
  });

  it("ships the Lucide ISC notice next to the icons", () => {
    const notice = read("public/LICENSE-lucide.txt").toString();
    expect(notice).toContain("ISC License");
    expect(notice).toContain("Copyright (c) 2026 Lucide Icons and Contributors");
  });
});
