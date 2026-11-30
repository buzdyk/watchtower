import { render, waitFor, within } from "@testing-library/react";
import { ApiRequestError, type Message } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { message } from "../../test/fixtures.ts";
import { setupUser } from "../../test/render.tsx";
import { MessageBox } from "./MessageBox.tsx";

type BoxProps = { send?: (text: string) => Promise<Message>; done?: boolean; unstarted?: boolean };

// The box of an open watch whose latest run started. rerender: the box after a load that gives other props.
function box({ send = async () => message(), done = false, unstarted = false }: BoxProps = {}) {
  const onSent = vi.fn();
  const ui = (props: Required<BoxProps>) => <MessageBox send={props.send} done={props.done} unstarted={props.unstarted} onSent={onSent} />;
  const { container, rerender } = render(ui({ send, done, unstarted }));
  const v = within(container);
  return { v, onSent, rerender: (next: BoxProps) => rerender(ui({ send, done, unstarted, ...next })) };
}

describe("the message box", () => {
  it("sends the message, empties the field and gives the focus back to it", async ({ signal }) => {
    const user = setupUser(signal);
    const sent = message({ id: "m9", author: "user", runId: null, text: "Use SQLite." });
    const send = vi.fn(async () => sent);
    const { v, onSent } = box({ send });
    const field = v.getByRole("textbox", { name: "Message" });
    await user.type(field, "Use SQLite.");
    await user.click(v.getByRole("button", { name: "Send" }));
    expect(send).toHaveBeenCalledWith("Use SQLite.");
    await waitFor(() => expect(onSent).toHaveBeenCalledWith(sent));
    expect(field).toHaveValue("");
    await waitFor(() => expect(field).toHaveFocus());
  });

  it("does not send an empty message", async ({ signal }) => {
    const user = setupUser(signal);
    const send = vi.fn(async () => message());
    const { v } = box({ send });
    await user.type(v.getByRole("textbox", { name: "Message" }), "   ");
    await user.click(v.getByRole("button", { name: "Send" }));
    const field = v.getByRole("textbox", { name: "Message" });
    expect(field).toHaveAttribute("aria-invalid", "true");
    expect(field).toHaveAccessibleDescription("Write a message.");
    expect(field).toHaveFocus();
    expect(send).not.toHaveBeenCalled();
  });

  it("keeps the text and shows the error when the message cannot be sent", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = box({ send: () => Promise.reject(new ApiRequestError(409, { error: "the watch is done" })) });
    const field = v.getByRole("textbox", { name: "Message" });
    await user.type(field, "One more thing.");
    await user.click(v.getByRole("button", { name: "Send" }));
    expect(await v.findByRole("alert")).toHaveTextContent("Could not send the message: the watch is done");
    expect(field).toHaveValue("One more thing.");
    // A send error is not about the text: the field is not invalid.
    expect(field).not.toHaveAttribute("aria-invalid");
    expect(field).not.toHaveAttribute("aria-describedby");
  });

  it("keeps the text on the page when the next load shows that the watch is done", async ({ signal }) => {
    const user = setupUser(signal);
    const { v, rerender } = box({ send: () => Promise.reject(new ApiRequestError(409, { error: "the watch is done" })) });
    await user.type(v.getByRole("textbox", { name: "Message" }), "One more thing.");
    await user.click(v.getByRole("button", { name: "Send" }));
    await v.findByRole("alert");

    rerender({ done: true });
    expect(v.queryByRole("form", { name: "Send a message" })).not.toBeInTheDocument();
    expect(v.getByRole("region", { name: "The watch is done. This message did not go to the agent:" })).toHaveTextContent("One more thing.");
  });

  it("shows nothing in a done watch when the field is empty", () => {
    const { v } = box({ done: true });
    expect(v.queryByRole("form", { name: "Send a message" })).not.toBeInTheDocument();
    expect(v.queryByRole("region")).not.toBeInTheDocument();
  });

  const note = "The latest run did not start, so no agent reads this message now. A new run reads it when it starts.";
  it.each([
    [true, "tells the user that no agent reads the message"],
    [false, "says nothing of the latest run"],
  ])("with unstarted %s, %s", (unstarted) => {
    const { v } = box({ unstarted });
    const field = v.getByRole("textbox", { name: "Message" });
    if (unstarted) expect(field).toHaveAccessibleDescription(note);
    else {
      expect(field).not.toHaveAccessibleDescription(note);
      expect(v.queryByText(note)).not.toBeInTheDocument();
    }
  });
});
