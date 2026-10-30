import { act, fireEvent, render, screen } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CopyButton } from "./CopyButton.tsx";

function withClipboard(writeText: (text: string) => Promise<void>) {
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
}

describe("CopyButton", () => {
  afterEach(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
    vi.useRealTimers();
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
    act(() => vi.advanceTimersByTime(1500));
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
