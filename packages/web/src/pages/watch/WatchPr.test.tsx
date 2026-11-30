import { cleanup, waitFor, within } from "@testing-library/react";
import { ApiRequestError } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run, watch } from "../../test/fixtures.ts";
import { fakeClient, reload, setupUser, type View, view } from "../../test/render.tsx";
import { actions, openActions, started, withRuns } from "../../test/watchPage.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("set the PR of the watch", () => {
  const pr = "https://github.com/buzdyk/watchtower/pull/9";
  const other = "https://github.com/buzdyk/watchtower/pull/11";
  // The control in the Actions tab is the same in a watch with an issue and in a watch with no issue. The
  // PR link shows in the header.
  const headers = [
    ["a watch with an issue", {}],
    ["a watch with no issue", { issue: null }],
  ] as const;
  const page = (over: Partial<ReturnType<typeof watch>>, more: Parameters<typeof fakeClient>[0] = {}) => {
    const client = fakeClient({ getWatch: async () => ({ ...withRuns(started), ...over }), ...more });
    const v = view(client, "/wt/watches/w1");
    return { client, v };
  };
  // The header after the load: the page shows the header of a watch with no issue until the watch loads.
  const header = async (v: View, title: string) => (await v.findByRole("heading", { level: 1, name: title })).closest("header")!;
  const title = (base: { issue?: null }) => ("issue" in base ? "Watch" : "WT-12");
  const form = (v: View) => actions(v).getByRole("form", { name: "Set the PR" });

  // The run card of a queued run and the open form are on the page together: each button has its own name.
  it("has one Cancel, the one of the form, and Cancel run in the card of a queued run", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page({ ...withRuns(run({ status: "queued" })) });
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
    expect(v.getAllByRole("button", { name: "Cancel", hidden: true })).toEqual([within(form(v)).getByRole("button", { name: "Cancel" })]);
    const card = v.getByRole("article", { name: "WT-12 scoping", hidden: true });
    expect(within(card).getByRole("button", { name: "Cancel run", hidden: true })).toBeInTheDocument();
  });

  describe.each(headers)("in %s", (_, base) => {
    it("shows Set PR in the Actions tab when the watch has no PR, and Change PR with the link in the header when it has one", async ({ signal }) => {
      const user = setupUser(signal);
      let { v } = page(base);
      await openActions(user, v);
      expect(await actions(v).findByRole("button", { name: "Set PR" })).toBeInTheDocument();
      const h = await header(v, title(base));
      expect(within(h).queryByRole("button", { name: /PR$/ })).not.toBeInTheDocument();
      expect(within(h).queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
      cleanup();
      ({ v } = page({ ...base, prUrl: pr }));
      await openActions(user, v);
      expect(await actions(v).findByRole("button", { name: "Change PR" })).toBeInTheDocument();
      expect(actions(v).queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
      const h2 = await header(v, title(base));
      expect(within(h2).getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
      expect(within(h2).queryByRole("button", { name: /PR$/ })).not.toBeInTheDocument();
    });

    it("shows no button in a done watch, and the PR link as before", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = page({ ...base, prUrl: pr, doneAt: "2026-10-20T11:00:00.000Z" });
      await openActions(user, v);
      await actions(v).findByRole("button", { name: "Resume" });
      const h = await header(v, title(base));
      expect(within(h).getByRole("link", { name: "Pull request #9" })).toBeInTheDocument();
      expect(v.queryByRole("button", { name: /PR$/ })).not.toBeInTheDocument();
    });

    it("opens a form with the current PR, saves a new PR, shows it at once and gives Change PR the focus", async ({ signal }) => {
      const user = setupUser(signal);
      // The loads after the first do not end, so only the answer of the save can show the new PR.
      let calls = 0;
      const client = fakeClient({
        getWatch: () =>
          calls++ === 0 ? Promise.resolve({ ...withRuns(started), ...base, prUrl: pr }) : new Promise(() => {}),
        setWatchPr: async (_id, input) => watch({ ...base, prUrl: input.prUrl }),
      });
      const v = view(client, "/wt/watches/w1");
      await openActions(user, v);
      await user.click(await actions(v).findByRole("button", { name: "Change PR" }));
      const field = within(form(v)).getByLabelText("Pull request URL");
      expect(field).toHaveValue(pr);
      expect(field).toHaveFocus();
      await user.clear(field);
      // A pasted URL often has spaces before and after it.
      await user.type(field, ` ${other} `);
      await user.click(within(form(v)).getByRole("button", { name: "Save" }));
      expect(client.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: other });
      expect((await v.findByRole("link", { name: "Pull request #11" })).closest("header")).not.toBeNull();
      expect(actions(v).queryByRole("form", { name: "Set the PR" })).not.toBeInTheDocument();
      expect(actions(v).getByRole("button", { name: "Change PR" })).toHaveFocus();
    });

    it("saves a first PR from Set PR and gives Change PR the focus", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = page(base, { setWatchPr: async (_id, input) => watch({ ...base, prUrl: input.prUrl }) });
      await openActions(user, v);
      await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
      await user.type(within(form(v)).getByLabelText("Pull request URL"), pr);
      await user.click(within(form(v)).getByRole("button", { name: "Save" }));
      expect(client.watches.setPr).toHaveBeenCalledWith("w1", { prUrl: pr });
      expect((await v.findByRole("link", { name: "Pull request #9" })).closest("header")).not.toBeNull();
      expect(actions(v).queryByRole("form", { name: "Set the PR" })).not.toBeInTheDocument();
      expect(actions(v).getByRole("button", { name: "Change PR" })).toHaveFocus();
    });

    it("does not send a URL that is not a GitHub pull request URL", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = page(base);
      await openActions(user, v);
      await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
      const field = within(form(v)).getByLabelText("Pull request URL");
      expect(field).toHaveValue("");
      await user.type(field, "https://github.com/buzdyk/watchtower/tree/wt-372");
      await user.click(within(form(v)).getByRole("button", { name: "Save" }));
      expect(field).toHaveAttribute("aria-invalid", "true");
      expect(within(form(v)).getByText("not a GitHub pull request URL")).toBeInTheDocument();
      expect(field).toHaveFocus();
      expect(client.watches.setPr).not.toHaveBeenCalled();
    });

    it("keeps the form with the error of the API, and gives the field the focus for a retry", async ({ signal }) => {
      const user = setupUser(signal);
      const { v } = page(base, { setWatchPr: () => Promise.reject(new ApiRequestError(404, { error: "watch w1 not found" })) });
      await openActions(user, v);
      await user.click(await actions(v).findByRole("button", { name: "Set PR" }));
      await user.type(within(form(v)).getByLabelText("Pull request URL"), pr);
      await user.click(within(form(v)).getByRole("button", { name: "Save" }));
      expect(await within(form(v)).findByRole("alert")).toHaveTextContent("Could not set the PR: watch w1 not found");
      expect(within(form(v)).getByRole("button", { name: "Save" })).toBeEnabled();
      await waitFor(() => expect(within(form(v)).getByLabelText("Pull request URL")).toHaveFocus());
      expect(v.queryByRole("link", { name: /Pull request/ })).not.toBeInTheDocument();
    });

    it("closes the form on Cancel and on Escape with no request, and gives the button the focus", async ({ signal }) => {
      const user = setupUser(signal);
      const { client, v } = page({ ...base, prUrl: pr });
      await openActions(user, v);
      await user.click(await actions(v).findByRole("button", { name: "Change PR" }));
      await user.click(within(form(v)).getByRole("button", { name: "Cancel" }));
      expect(actions(v).queryByRole("form", { name: "Set the PR" })).not.toBeInTheDocument();
      expect(actions(v).getByRole("button", { name: "Change PR" })).toHaveFocus();
      await user.click(actions(v).getByRole("button", { name: "Change PR" }));
      await user.type(within(form(v)).getByLabelText("Pull request URL"), "x{Escape}");
      expect(actions(v).queryByRole("form", { name: "Set the PR" })).not.toBeInTheDocument();
      expect(actions(v).getByRole("button", { name: "Change PR" })).toHaveFocus();
      expect(client.watches.setPr).not.toHaveBeenCalled();
    });
  });

  it("drops an open form when the watch goes done, so Resume shows Change PR and Mark done gets the focus", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const open = { ...withRuns(run({ status: "done", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" })), prUrl: pr };
    let current = open;
    const { v } = page(
      {},
      {
        getWatch: async () => current,
        reopenWatch: async () => {
          current = open;
          return watch({ prUrl: pr, doneAt: null });
        },
      },
    );
    await openActions(user, v);
    await user.click(await actions(v).findByRole("button", { name: "Change PR" }));
    await user.type(within(form(v)).getByLabelText("Pull request URL"), "x");
    // A load shows that the watch is done, for example from another tab.
    current = { ...open, doneAt: "2026-10-21T12:00:00.000Z" };
    await reload();
    await user.click(await actions(v).findByRole("button", { name: "Resume" }));

    await waitFor(() => expect(actions(v).getByRole("button", { name: /^Mark done/ })).toHaveFocus());
    expect(actions(v).queryByRole("form", { name: "Set the PR" })).not.toBeInTheDocument();
    expect(actions(v).getByRole("button", { name: "Change PR" })).toBeInTheDocument();
  });
});
