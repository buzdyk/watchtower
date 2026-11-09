import { expect, onTestFinished, vi } from "vitest";

// A Clipboard API that records the text of each copy. The page has no Clipboard API again after the test.
export function mockClipboard() {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  onTestFinished(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
  return writeText;
}

// The rows that show a quiet copy button on hover and on focus, as in styles.css. A quiet button outside them never
// shows on a screen with hover.
export const COPY_ROWS = ".card-meta, .copy-row, .title-line";

// Each quiet copy button under root sits in a row that shows it. root has one or more of them.
export function expectQuietButtonsInRows(root: ParentNode = document.body) {
  const buttons = [...root.querySelectorAll("button.copy-quiet")];
  expect(buttons.length).toBeGreaterThan(0);
  for (const button of buttons) expect(button.closest(COPY_ROWS), button.getAttribute("aria-label") ?? "").not.toBeNull();
}
