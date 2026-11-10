import { onTestFinished, vi } from "vitest";

// A Clipboard API that records the text of each copy. The page has no Clipboard API again after the test.
export function mockClipboard() {
  const writeText = vi.fn(async (_text: string) => {});
  Object.defineProperty(navigator, "clipboard", { value: { writeText }, configurable: true });
  onTestFinished(() => {
    Object.defineProperty(navigator, "clipboard", { value: undefined, configurable: true });
  });
  return writeText;
}

