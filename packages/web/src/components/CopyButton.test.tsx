import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { mockClipboard } from "../test/clipboard.ts";
import { setupUser } from "../test/render.tsx";
import { CopyButton, CopySha, CopyValue, SHOWN_MS } from "./CopyButton.tsx";

function withClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("CopyButton", () => {
  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    vi.useRealTimers();
  });

  it("says Copied for about 2 s", () => {
    expect(SHOWN_MS).toBe(2000);
  });

  it("copies the text and says Copied for a short time", async () => {
    vi.useFakeTimers();
    const writeText = vi.fn(async () => {});
    withClipboard(writeText);
    render(<CopyButton text="**Hello**" />);
    const button = screen.getByRole("button", { name: "Copy message" });
    await act(async () => fireEvent.click(button));
    expect(writeText).toHaveBeenCalledWith("**Hello**");
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(SHOWN_MS - 1));
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status")).toHaveTextContent(/^$/);
  });

  it("says Could not copy when the clipboard refuses", async () => {
    withClipboard(async () => {
      throw new Error("denied");
    });
    render(<CopyButton text="Hello" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy message" })));
    expect(screen.getByRole("status")).toHaveTextContent("Could not copy");
  });

  // jsdom does not apply the style sheet, so the test reads the classes: an empty status is visually hidden, and a
  // status with text is not.
  it("shows Could not copy as visible text, with a failed icon, for a short time", async () => {
    vi.useFakeTimers();
    withClipboard(async () => {
      throw new Error("denied");
    });
    render(<CopyButton text="Hello" quiet />);
    const button = screen.getByRole("button", { name: "Copy message" });
    expect(screen.getByRole("status")).toHaveClass("visually-hidden");
    await act(async () => fireEvent.click(button));
    expect(screen.getByRole("status")).toHaveTextContent("Could not copy");
    expect(screen.getByRole("status")).not.toHaveClass("visually-hidden");
    expect(screen.getByRole("status")).toHaveClass("copy-status");
    expect(button).toHaveClass("copy-failed");
    expect(button.querySelector("svg")).toHaveClass("lucide-x");
    act(() => vi.advanceTimersByTime(SHOWN_MS));
    expect(screen.getByRole("status")).toHaveTextContent(/^$/);
    expect(screen.getByRole("status")).toHaveClass("visually-hidden");
    expect(button).not.toHaveClass("copy-failed");
    expect(button.querySelector("svg")).toHaveClass("lucide-copy");
  });

  it("shows Copied as visible text, with a check icon, for a short time", async () => {
    vi.useFakeTimers();
    withClipboard(async () => {});
    render(<CopyButton text="Hello" quiet />);
    const button = screen.getByRole("button", { name: "Copy message" });
    await act(async () => fireEvent.click(button));
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    expect(screen.getByRole("status")).not.toHaveClass("visually-hidden");
    expect(button).toHaveClass("copy-copied");
    expect(button.querySelector("svg")).toHaveClass("lucide-check");
    act(() => vi.advanceTimersByTime(SHOWN_MS));
    expect(screen.getByRole("status")).toHaveClass("visually-hidden");
    expect(button).not.toHaveClass("copy-copied");
  });

  it("says Could not copy when the page has no Clipboard API and execCommand does not copy", async () => {
    vi.useFakeTimers();
    const exec = vi.fn(() => false);
    Object.defineProperty(document, "execCommand", { value: exec, configurable: true });
    render(<CopyButton text="Hello" />);
    expect(navigator.clipboard).toBeUndefined();
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy message" })));
    expect(exec).toHaveBeenCalledWith("copy");
    expect(screen.getByRole("status")).toHaveTextContent("Could not copy");
    act(() => vi.advanceTimersByTime(SHOWN_MS - 1));
    expect(screen.getByRole("status")).toHaveTextContent("Could not copy");
    act(() => vi.advanceTimersByTime(1));
    expect(screen.getByRole("status")).toHaveTextContent(/^$/);
  });

  it("copies the selected text through execCommand when the page has no Clipboard API", async () => {
    let copied: string | undefined;
    const exec = vi.fn(() => {
      const area = document.querySelector("textarea");
      copied = area?.value.slice(area.selectionStart, area.selectionEnd);
      return true;
    });
    Object.defineProperty(document, "execCommand", { value: exec, configurable: true });
    render(<CopyButton text="**Hello**" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy message" })));
    expect(exec).toHaveBeenCalledWith("copy");
    expect(copied).toBe("**Hello**");
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    expect(document.querySelector("textarea")).toBeNull();
  });

  // A browser moves the focus to the textarea on select. jsdom does not, so the test does it.
  it("keeps the focus on the button after a copy through execCommand", async () => {
    const select = vi.spyOn(HTMLTextAreaElement.prototype, "select").mockImplementation(function (this: HTMLTextAreaElement) {
      this.focus();
      this.setSelectionRange(0, this.value.length);
    });
    Object.defineProperty(document, "execCommand", { value: () => true, configurable: true });
    render(<CopyButton text="Hello" />);
    const button = screen.getByRole("button", { name: "Copy message" });
    button.focus();
    await act(async () => fireEvent.click(button));
    expect(select).toHaveBeenCalled();
    expect(button).toHaveFocus();
    select.mockRestore();
  });

  it("puts the status outside the button, so a screen reader reads it", async () => {
    withClipboard(async () => {});
    render(<CopyButton text="Hello" />);
    const button = screen.getByRole("button", { name: "Copy message" });
    await act(async () => fireEvent.click(button));
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
    expect(button).not.toContainElement(screen.getByRole("status"));
  });
});

const SHA = "0123456789abcdef0123456789abcdef01234567";

describe("CopyValue", () => {
  it("shows the short SHA, and copies the full SHA", async () => {
    const writeText = mockClipboard();
    render(<CopySha sha={SHA} />);
    expect(screen.getByText("0123456")).toHaveAttribute("title", SHA);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy SHA" })));
    expect(writeText).toHaveBeenCalledWith(SHA);
    expect(screen.getByRole("status")).toHaveTextContent("Copied");
  });

  it("is a tab stop with an aria-label", async ({ signal }) => {
    // user-event puts a clipboard of its own on the page, so the mock comes after it.
    const user = setupUser(signal);
    const writeText = mockClipboard();
    render(
      <p>
        Branch <CopyValue value="wt-743-copy" label="Copy branch" />
      </p>,
    );
    await user.tab();
    const button = screen.getByRole("button", { name: "Copy branch" });
    expect(button).toHaveFocus();
    expect(button).toHaveAttribute("aria-label", "Copy branch");
    await user.keyboard("{Enter}");
    expect(writeText).toHaveBeenCalledWith("wt-743-copy");
  });

  // jsdom does not apply the style sheet, so the test reads the rules: the quiet button is hidden with opacity, which
  // keeps it a tab stop. It shows on hover and on focus of its row, while its status shows, and always on a screen with
  // no hover.
  it("shows the button only on hover and on focus of its row, after a click, and on a screen with no hover", () => {
    render(<CopySha sha={SHA} />);
    expect(screen.getByRole("button", { name: "Copy SHA" })).toHaveClass("copy-quiet");
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/button\.copy-quiet \{\s*opacity: 0;\s*\}/);
    expect(css).toMatch(/:is\(\.card-meta, \.copy-row, \.title-line\):is\(:hover, :focus-within\) button\.copy-quiet \{\s*opacity: 1;\s*\}/);
    expect(css).toMatch(/button\.copy-quiet\.copy-copied,\s*button\.copy-quiet\.copy-failed \{\s*opacity: 1;\s*\}/);
    expect(css).toMatch(/@media \(hover: none\) \{\s*button\.copy-quiet \{\s*opacity: 1;\s*\}\s*\}/);
    expect(css).not.toMatch(/copy-quiet[^{]*\{[^}]*(display: none|visibility: hidden)/);
  });

  // jsdom does not apply the style sheet, so the test reads the rules: the status is out of the flow of the row, so
  // Copied does not move the button or the text after it.
  it("shows the status over the content, so it does not move the row", async () => {
    withClipboard(async () => {});
    render(<CopyButton text="Hello" />);
    await act(async () => fireEvent.click(screen.getByRole("button", { name: "Copy message" })));
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent("Copied");
    expect(status.parentElement).toHaveClass("copy-wrap");
    expect(status.parentElement).toContainElement(screen.getByRole("button", { name: "Copy message" }));
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/\.copy-wrap \{[^}]*position: relative;/);
    expect(css).toMatch(/\.copy-status \{[^}]*position: absolute;/);
    expect(css).toMatch(/\.copy-status \{[^}]*right: 0;/);
    expect(css).not.toMatch(/button\.copy-button[^{]*\{[^}]*margin/);
    // The status goes under the sticky top bar.
    const zIndex = (rule: string) => Number(css.match(new RegExp(`${rule} \\{[^}]*z-index: (\\d+);`))?.[1]);
    expect(zIndex("\\.copy-status")).toBeLessThan(zIndex("\\.topbar"));
    // In the checkout line, the status aligns with the left edge of the button.
    expect(css).toMatch(/\.checkout-state \.copy-status \{[^}]*left: 0;/);
  });

  it("keeps a plain button visible, as on the messages of the watch page", () => {
    render(<CopyButton text="Hello" />);
    expect(screen.getByRole("button", { name: "Copy message" })).not.toHaveClass("copy-quiet");
  });
});
