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
  // keeps it a tab stop, and shows on hover and on focus of its row.
  it("shows the button only on hover and on focus of its row", () => {
    render(<CopySha sha={SHA} />);
    expect(screen.getByRole("button", { name: "Copy SHA" })).toHaveClass("copy-quiet");
    const css = readFileSync(resolve(import.meta.dirname, "../styles.css"), "utf8");
    expect(css).toMatch(/button\.copy-quiet \{\s*opacity: 0;\s*\}/);
    expect(css).toMatch(/:is\(\.card-meta, \.copy-row, \.title-line\):is\(:hover, :focus-within\) button\.copy-quiet \{\s*opacity: 1;\s*\}/);
    expect(css).not.toMatch(/copy-quiet[^{]*\{[^}]*(display: none|visibility: hidden)/);
  });

  it("keeps a plain button visible, as on the messages of the watch page", () => {
    render(<CopyButton text="Hello" />);
    expect(screen.getByRole("button", { name: "Copy message" })).not.toHaveClass("copy-quiet");
  });
});
