import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { Suggestion } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { issue, message, run, suggestion, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const started = run({ issue: null, status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" });

const withSuggestions = (...suggestions: Suggestion[]) => ({
  ...watch({ issue: null }),
  messageWaits: false,
  latestRunUnstarted: false,
  runs: [started],
  suggestions,
});

const card = (key: string) => screen.findByRole("article", { name: `${key} suggestion` });

// The watch w1 without an issue, with these suggestions.
function page(suggestions: Suggestion[], more: Parameters<typeof fakeClient>[0] = {}) {
  const client = fakeClient({ getWatch: async () => withSuggestions(...suggestions), ...more });
  renderApp(client, "/watches/w1");
  return client;
}

describe("suggestion cards", () => {
  it("shows the list in the chat at its time, one card for each item in the order of the agent", async () => {
    page(
      [
        suggestion({
          items: [
            { issue: "WT-20", summary: "It unblocks the proofs in runs." },
            { issue: "WT-7", summary: "It is the next step." },
          ],
        }),
      ],
      {
        messages: async () => [
          message({ text: "Before the list.", createdAt: "2026-10-20T10:00:00.000Z" }),
          message({ id: "m2", text: "After the list.", createdAt: "2026-10-20T10:02:00.000Z" }),
        ],
      },
    );
    const log = await screen.findByRole("log", { name: "Chat" });
    const list = await within(log).findByRole("region", { name: "Suggested issues" });
    const entries = within(log).getAllByRole("listitem").filter((li) => li.parentElement?.parentElement === log);
    expect(entries.map((li) => li.textContent)).toEqual([
      expect.stringContaining("Before the list."),
      expect.stringContaining("Suggested issues"),
      expect.stringContaining("After the list."),
    ]);
    const cards = within(list).getAllByRole("article");
    expect(cards.map((a) => a.getAttribute("aria-label"))).toEqual(["WT-20 suggestion", "WT-7 suggestion"]);
  });

  it("shows the key, the title, a link to the issue page, the Linear status and the summary", async () => {
    page([suggestion()], { issues: async () => [issue({ key: "WT-20", title: "Prove runs", status: "Todo" })] });
    const c = await card("WT-20");
    expect(within(c).getByRole("link", { name: "WT-20" })).toHaveAttribute("href", "/issues/WT-20");
    expect(await within(c).findByText("Prove runs")).toBeInTheDocument();
    expect(within(c).getByText("Todo")).toBeInTheDocument();
    expect(within(c).getByText("It unblocks the proofs in runs.")).toBeInTheDocument();
  });

  it("shows only the key and the summary, with no button, for a key that is not in the store", async () => {
    const client = page([suggestion()]);
    const c = await card("WT-20");
    await waitFor(() => expect(client.issues.list).toHaveBeenCalled());
    expect(within(c).getByRole("link", { name: "WT-20" })).toBeInTheDocument();
    expect(within(c).getByText("It unblocks the proofs in runs.")).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it.each([
    ["Backlog", "Start scoping", "scoping"],
    ["Scoping", "Start scoping", "scoping"],
    ["Todo", "Start dev", "implementation"],
  ] as const)("starts a %s issue with %s, a watch of kind %s", async (status, label, kind) => {
    const user = userEvent.setup();
    const client = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status })],
      createWatch: async (input) => ({
        watch: watch({ id: "w9", issue: input.issue ?? null }),
        run: run({ id: "r9", watchId: "w9", issue: input.issue ?? null }),
      }),
    });
    const c = await card("WT-20");
    await user.click(await within(c).findByRole("button", { name: label }));
    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-20", kind });
  });

  it("shows a link to the new watch after a click, and a second click starts nothing", async () => {
    const user = userEvent.setup();
    let resolve: () => void = () => {};
    const client = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      createWatch: (input) =>
        new Promise((done) => {
          resolve = () =>
            done({
              watch: watch({ id: "w9", issue: input.issue ?? null }),
              run: run({ id: "r9", watchId: "w9", issue: input.issue ?? null }),
            });
        }),
    });
    const c = await card("WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    await user.click(button);
    expect(within(c).getByRole("button", { name: "Starting…" })).toBeDisabled();
    await user.click(within(c).getByRole("button", { name: "Starting…" }));
    resolve();
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    expect(link).toHaveAttribute("href", "/watches/w9");
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
    expect(client.watches.create).toHaveBeenCalledTimes(1);
  });

  it("shows a link to a watch of the issue that is not done, with no button", async () => {
    page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => [
        watch({ id: "w5", issue: "WT-20" }),
        watch({ id: "w4", issue: "WT-20", doneAt: "2026-10-19T10:00:00.000Z" }),
      ],
    });
    const c = await card("WT-20");
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveAttribute(
      "href",
      "/watches/w5",
    );
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("starts a watch when each watch of the issue is done", async () => {
    page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => [watch({ id: "w4", issue: "WT-20", doneAt: "2026-10-19T10:00:00.000Z" })],
    });
    const c = await card("WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    expect(within(c).queryByRole("link", { name: /Go to the watch/ })).not.toBeInTheDocument();
  });

  it.each(["In Progress", "Done", "Canceled"])("shows no button for an issue that is %s", async (status) => {
    page([suggestion()], { issues: async () => [issue({ key: "WT-20", title: "Prove runs", status })] });
    const c = await card("WT-20");
    expect(await within(c).findByText("Prove runs")).toBeInTheDocument();
    expect(within(c).getByText(status)).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("does not load the issues for a watch without a suggestion", async () => {
    const client = page([]);
    await screen.findByRole("log", { name: "Chat" });
    expect(screen.queryByRole("region", { name: "Suggested issues" })).not.toBeInTheDocument();
    expect(client.issues.list).not.toHaveBeenCalled();
  });
});
