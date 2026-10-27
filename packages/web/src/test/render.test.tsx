import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { setupUser } from "./render.tsx";

const box = () => {
  const { container } = render(<input aria-label="Box" />);
  return container.querySelector("input")!;
};

describe("setupUser", () => {
  it("types like userEvent.setup while the signal is not aborted", async () => {
    const input = box();
    await setupUser(new AbortController().signal).type(input, "abc");
    expect(input).toHaveValue("abc");
  });

  it("sends no more keys after the signal aborts", async () => {
    const input = box();
    const controller = new AbortController();
    const user = setupUser(controller.signal);
    await user.type(input, "X");
    controller.abort(new Error("test timed out"));
    await expect(user.type(input, "abc")).rejects.toThrow("test timed out");
    await expect(user.click(input)).rejects.toThrow("test timed out");
    expect(input).toHaveValue("X");
  });

  it("stops in the middle of a text when the signal aborts", async () => {
    const input = box();
    const controller = new AbortController();
    input.addEventListener("input", () => {
      if (input.value === "ab") controller.abort(new Error("test timed out"));
    });
    await expect(setupUser(controller.signal).type(input, "abcdef")).rejects.toThrow("test timed out");
    expect(input).toHaveValue("ab");
  });

  it("passes advanceTimers through, for fake timers", async () => {
    const advanceTimers = vi.fn();
    const input = box();
    await setupUser(new AbortController().signal, { advanceTimers }).type(input, "ab");
    expect(input).toHaveValue("ab");
    expect(advanceTimers).toHaveBeenCalledWith(0);
  });

  // The typecheck runs this test: a null delay skips advanceTimers, and with it the check of the signal.
  it("does not accept a null delay", () => {
    // @ts-expect-error A null delay is not a number.
    expect(() => setupUser(new AbortController().signal, { delay: null })).not.toThrow();
  });
});
