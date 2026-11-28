import { render } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { ask } from "./fixtures.ts";
import { fakeClient, setupUser } from "./render.tsx";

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

  it("sends no key whose delay ends after the signal aborts", async () => {
    const input = box();
    const controller = new AbortController();
    input.addEventListener("input", () => {
      if (input.value === "a") setTimeout(() => controller.abort(new Error("test timed out")), 5);
    });
    await expect(setupUser(controller.signal, { delay: 20 }).type(input, "abc")).rejects.toThrow("test timed out");
    expect(input).toHaveValue("a");
  });

  it("passes advanceTimers through, for fake timers", async () => {
    const advanceTimers = vi.fn();
    const input = box();
    await setupUser(new AbortController().signal, { advanceTimers }).type(input, "ab");
    expect(input).toHaveValue("ab");
    expect(advanceTimers).toHaveBeenCalledWith(0);
  });

  // The delay is 10 s and the test stops after 5 s, so only advanceTimers can end the delay in time. 5 s, and not
  // less, because in a full `pnpm test` 2 packages run at a time and the test is slow.
  it("ends a long delay with fake timers that advance", { timeout: 5_000 }, async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      const input = box();
      const user = setupUser(new AbortController().signal, { delay: 10_000, advanceTimers: vi.advanceTimersByTime });
      await user.type(input, "ab");
      expect(input).toHaveValue("ab");
    } finally {
      vi.useRealTimers();
    }
  });

  // The typecheck runs this test: a null delay skips advanceTimers, and with it the check of the signal.
  it("does not accept a null delay", () => {
    // @ts-expect-error A null delay is not a number.
    expect(() => setupUser(new AbortController().signal, { delay: null })).not.toThrow();
  });
});

// The api takes the team of a row from the issue row or the owner, not from the prefix of the key. A row whose team the
// fake cannot tell goes to each team.
describe("fakeClient team filter", () => {
  it("gives a done issue row to each team, also a team that is not the prefix of its key", async () => {
    const row = {
      kind: "issue" as const,
      issue: { key: "DEV-5", title: "Sync DEV", status: "Done", prs: [], closedAt: "2026-10-20T12:00:00.000Z", updatedAt: "2026-10-20T12:00:00.000Z" },
    };
    const client = fakeClient({ done: async () => [row] });
    expect(await client.done.list({ team: "NS" })).toEqual([row]);
  });

  it("gives an ask whose owner the fake cannot find to each team, also a team that is not the prefix of its key", async () => {
    const orphan = ask({ id: "a5", watchId: "w404", watchIssue: "DEV-5" });
    const client = fakeClient({ allAsks: async () => [orphan] });
    expect(await client.asks.list({ team: "NS" })).toEqual([orphan]);
  });
});
