import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { Modal } from "./Modal.tsx";

// The items of the dialog in order: Close, Alpha, Beta, and after Beta a hidden button, a disabled button or a button
// in a disabled fieldset. None of them can have the focus, so Beta is the last item. fireEvent does not move the focus
// on Tab, so a focus that changes is the work of the dialog, and a Tab that the dialog does not stop keeps the focus
// where it is.
const afterBeta = {
  hidden: (
    <div hidden>
      <button type="button">Hidden</button>
    </div>
  ),
  disabled: (
    <button type="button" disabled>
      Disabled
    </button>
  ),
  "fieldset-disabled": (
    <fieldset disabled>
      <button type="button">In a disabled fieldset</button>
    </fieldset>
  ),
};

function open(props: { focusFirst?: string } = {}, after: keyof typeof afterBeta = "hidden") {
  const onClose = vi.fn();
  render(
    <Modal title="Things" onClose={onClose} {...props}>
      <a href="#alpha">Alpha</a>
      <button type="button">Beta</button>
      {afterBeta[after]}
    </Modal>,
  );
  const dialog = screen.getByRole("dialog", { name: "Things" });
  return { onClose, dialog };
}

const item = (name: string) => (name === "dialog" ? screen.getByRole("dialog") : screen.getByText(name));

describe("Modal", () => {
  it.each([
    ["Tab", "Beta", "Close", true, "hidden"],
    ["Shift+Tab", "Close", "Beta", true, "hidden"],
    ["Tab", "dialog", "Close", true, "hidden"],
    ["Shift+Tab", "dialog", "Beta", true, "hidden"],
    ["Tab", "Alpha", "Alpha", false, "hidden"],
    ["Shift+Tab", "Alpha", "Alpha", false, "hidden"],
    ["Tab", "Beta", "Close", true, "disabled"],
    ["Shift+Tab", "Close", "Beta", true, "disabled"],
    ["Tab", "Beta", "Close", true, "fieldset-disabled"],
    ["Shift+Tab", "Close", "Beta", true, "fieldset-disabled"],
  ] as const)("on %s with the focus on %s, puts the focus on %s (stops the key: %s, a %s button after Beta)", (key, from, to, stopped, after) => {
    open({}, after);
    item(from).focus();
    const passed = fireEvent.keyDown(item(from), { key: "Tab", shiftKey: key === "Shift+Tab" });
    expect(item(to)).toHaveFocus();
    expect(passed).toBe(!stopped);
  });

  it("calls onClose on Escape, and the Escape does not get to a listener of the document", () => {
    const { onClose, dialog } = open();
    const listener = vi.fn();
    document.addEventListener("keydown", listener);
    fireEvent.keyDown(dialog, { key: "Escape" });
    document.removeEventListener("keydown", listener);
    expect(onClose).toHaveBeenCalledTimes(1);
    expect(listener).not.toHaveBeenCalled();
  });

  it.each([
    ["the backdrop", 1, (dialog: HTMLElement) => dialog.parentElement!],
    ["the dialog", 0, (dialog: HTMLElement) => dialog],
    ["the title", 0, () => screen.getByRole("heading", { name: "Things" })],
  ] as const)("on a click on %s, calls onClose %i times", (_, calls, target) => {
    const { onClose, dialog } = open();
    fireEvent.click(target(dialog));
    expect(onClose).toHaveBeenCalledTimes(calls);
  });

  it.each([
    ["no focusFirst", "Close", undefined],
    ["a focusFirst that matches", "Alpha", 'a[href="#alpha"]'],
    ["a focusFirst that matches nothing", "Close", "textarea"],
  ] as const)("with %s, puts the focus on %s when it opens", (_, name, focusFirst) => {
    open({ focusFirst });
    expect(item(name)).toHaveFocus();
  });
});
