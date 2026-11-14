import { act, waitFor, within } from "@testing-library/react";
import { ApiRequestError, ApiTimeoutError, StartedWatch, type Suggestion, type Watch, UnreadableBodyError } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { issue, message, run, suggestion, watch } from "../test/fixtures.ts";
import { changes, fakeClient, reload, setupUser, view, type View } from "../test/render.tsx";
import { CLOCK_MS } from "../useLive.ts";
import { formatDate, formatRelative } from "../time.ts";

const started = run({ issue: null, status: "running", lastHeartbeatAt: "2026-10-20T09:58:00.000Z" });

const withSuggestions = (...suggestions: Suggestion[]) => ({
  ...watch({ issue: null }),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false, draftWaitRunId: null,
  issueStatus: null,
  runs: [started],
  suggestions,
  searches: [],
});

// Two lists of the agent, both with WT-20.
const twoLists = [
  suggestion(),
  suggestion({ id: "s2", items: [{ issue: "WT-20", summary: "It is still the next step." }], createdAt: "2026-10-20T10:03:00.000Z" }),
];

// A create that resolves only when the test calls resolve.
function heldCreate() {
  const held = { resolve: () => {} };
  const createWatch = (input: { issue?: string | null }) =>
    new Promise<{ watch: Watch; run: ReturnType<typeof run> }>((done) => {
      held.resolve = () =>
        done({
          watch: watch({ id: "w9", issue: input.issue ?? null }),
          run: run({ id: "r9", watchId: "w9", issue: input.issue ?? null }),
        });
    });
  return { held, createWatch };
}

// A call that fails only when the test calls reject.
function heldFailure() {
  const held = { reject: (_err: Error) => {} };
  const call = () =>
    new Promise<never>((_, fail) => {
      held.reject = fail;
    });
  return { held, call };
}

// In a real browser, a button that becomes disabled loses the focus to the page. jsdom keeps the focus on it, so
// the test moves the focus to a scratch button and removes that button.
async function blurWhenDisabled(button: HTMLElement) {
  await waitFor(() => expect(button).toBeDisabled());
  const scratch = document.body.appendChild(document.createElement("button"));
  act(() => scratch.focus());
  scratch.remove();
  expect(document.body).toHaveFocus();
}

afterEach(() => {
  vi.useRealTimers();
});

// The role and the text of each note of the facts on the page.
const factsNotes = (v: View) =>
  v
    .queryAllByText(/^Could not load the issues\./)
    .map((note) => [note.getAttribute("role"), note.textContent]);

const card = (v: View, key: string) => v.findByRole("article", { name: `${key} suggestion` });

// The watch w1 without an issue, with these suggestions, and the queries of its page.
function page(suggestions: Suggestion[], more: Parameters<typeof fakeClient>[0] = {}) {
  const client = fakeClient({ getWatch: async () => withSuggestions(...suggestions), ...more });
  return { client, v: view(client, "/watches/w1") };
}

describe("suggestion cards", () => {
  it("shows the list in the messages at its time, one card for each item in the order of the agent", async () => {
    const { v } = page(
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
    const log = await v.findByRole("log", { name: "Messages" });
    const list = await within(log).findByRole("region", { name: /^Suggested issues/ });
    const entries = within(log).getAllByRole("listitem").filter((li) => li.parentElement?.parentElement === log);
    expect(entries.map((li) => li.textContent)).toEqual([
      expect.stringContaining("After the list."),
      expect.stringContaining("Suggested issues"),
      expect.stringContaining("Before the list."),
    ]);
    const cards = within(list).getAllByRole("article");
    expect(cards.map((a) => a.getAttribute("aria-label"))).toEqual(["WT-20 suggestion", "WT-7 suggestion"]);
  });

  it("shows the key, the title, a link to the issue page, the Linear status and the summary", async () => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", title: "Prove runs", status: "Todo" })] });
    const c = await card(v, "WT-20");
    expect(within(c).getByRole("link", { name: "WT-20" })).toHaveAttribute("href", "/issues/WT-20");
    expect(await within(c).findByText("Prove runs")).toBeInTheDocument();
    expect(within(c).getByText("Todo")).toBeInTheDocument();
    expect(within(c).getByText("It unblocks the proofs in runs.")).toBeInTheDocument();
  });

  it("shows only the key and the summary, with no button, for a key that is not in the store", async () => {
    const { client, v } = page([suggestion()]);
    const c = await card(v, "WT-20");
    await waitFor(() => expect(client.issues.list).toHaveBeenCalled());
    expect(within(c).getByRole("link", { name: "WT-20" })).toBeInTheDocument();
    expect(within(c).getByText("It unblocks the proofs in runs.")).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it.for([
    ["Backlog", "Start scoping", "scoping"],
    ["Scoping", "Start scoping", "scoping"],
    ["Todo", "Start dev", "implementation"],
  ] as const)("starts a %s issue with %s, a watch of kind %s", async ([status, label, kind], { signal }) => {
    const user = setupUser(signal);
    const { client, v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status })],
      createWatch: async (input) => ({
        watch: watch({ id: "w9", issue: input.issue ?? null }),
        run: run({ id: "r9", watchId: "w9", issue: input.issue ?? null }),
      }),
    });
    const c = await card(v, "WT-20");
    await user.click(await within(c).findByRole("button", { name: label }));
    expect(client.watches.create).toHaveBeenCalledWith({ issue: "WT-20", kind });
  });

  it("shows a link to the new watch after a click, and a second click starts nothing", async ({ signal }) => {
    const user = setupUser(signal);
    let resolve: () => void = () => {};
    const { client, v } = page([suggestion()], {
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
    const c = await card(v, "WT-20");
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

  it("shows a link to a watch of the issue that is not done, with no button", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => [
        watch({ id: "w5", issue: "WT-20" }),
        watch({ id: "w4", issue: "WT-20", doneAt: "2026-10-19T10:00:00.000Z" }),
      ],
    });
    // Each row has a watch, so the list starts minimized.
    await user.click(await v.findByRole("button", { name: "Show" }));
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveAttribute(
      "href",
      "/watches/w5",
    );
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("reads only the issues and the watches of the suggested keys, each key once", async () => {
    const stored = [issue({ key: "WT-20", title: "Prove runs", status: "Todo" }), issue({ key: "WT-7", title: "Sync", status: "Backlog" })];
    const { client, v } = page(
      [
        suggestion({
          items: [
            { issue: "WT-20", summary: "It unblocks the proofs in runs." },
            { issue: "WT-7", summary: "It is the next step." },
          ],
        }),
        suggestion({ id: "s2", items: [{ issue: "WT-20", summary: "It is still the next step." }], createdAt: "2026-10-20T10:03:00.000Z" }),
      ],
      {
        // The api filters: only the rows of the keys.
        issues: async ({ keys } = {}) => (keys ? stored.filter((i) => keys.includes(i.key)) : stored),
        watches: async ({ issues } = {}) =>
          [watch({ id: "w5", issue: "WT-20" }), watch({ id: "w6", issue: "WT-30" })].filter((w) => !issues || issues.includes(w.issue!)),
      },
    );
    const sync = await card(v, "WT-7");
    expect(await within(sync).findByText("Sync")).toBeInTheDocument();
    expect(within(sync).getByText("Backlog")).toBeInTheDocument();
    const prove = (await v.findAllByRole("article", { name: "WT-20 suggestion" }))[0]!;
    expect(within(prove).getByText("Prove runs")).toBeInTheDocument();
    expect(within(prove).getByText("Todo")).toBeInTheDocument();
    expect(within(prove).getByRole("link", { name: "Go to the watch of WT-20" })).toHaveAttribute("href", "/watches/w5");
    // IssueTitlesProvider reads all the issues with no params. That read is not the read of the rows.
    expect(client.issues.list).toHaveBeenCalledWith({ keys: ["WT-20", "WT-7"] });
    expect(client.issues.list.mock.calls.filter(([params]) => params !== undefined)).toEqual([[{ keys: ["WT-20", "WT-7"] }]]);
    expect(client.watches.list.mock.calls).toEqual([[{ issues: ["WT-20", "WT-7"] }]]);
  });

  it("starts a watch when each watch of the issue is done", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => [watch({ id: "w4", issue: "WT-20", doneAt: "2026-10-19T10:00:00.000Z" })],
    });
    // A done watch counts for the default of the list, so the list starts minimized.
    await user.click(await v.findByRole("button", { name: "Show" }));
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    expect(within(c).queryByRole("link", { name: /Go to the watch/ })).not.toBeInTheDocument();
  });

  it.each(["In Progress", "Done", "Canceled"])("shows no button for an issue that is %s", async (status) => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", title: "Prove runs", status })] });
    const c = await card(v, "WT-20");
    expect(await within(c).findByText("Prove runs")).toBeInTheDocument();
    expect(within(c).getByText(status)).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("names each list with its time, newest first", async () => {
    const { v } = page(twoLists);
    const lists = await v.findAllByRole("region", { name: /^Suggested issues/ });
    expect(lists.map((l) => l.getAttribute("aria-label"))).toEqual([
      `Suggested issues, ${formatDate("2026-10-20T10:03:00.000Z")}`,
      `Suggested issues, ${formatDate("2026-10-20T10:01:00.000Z")}`,
    ]);
  });

  it("shows the link on each card of the issue after a start on one card, and starts one watch", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, createWatch } = heldCreate();
    const { client, v } = page(twoLists, { issues: async () => [issue({ key: "WT-20", status: "Todo" })], createWatch });
    const lists = await v.findAllByRole("region", { name: /^Suggested issues/ });
    const [first, second] = lists.map((l) => within(l).getByRole("article", { name: "WT-20 suggestion" }));
    await user.click(await within(first!).findByRole("button", { name: "Start dev" }));
    expect(within(second!).getByRole("button", { name: "Start dev" })).toBeInTheDocument();
    held.resolve();
    expect(await within(second!).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveAttribute(
      "href",
      "/watches/w9",
    );
    expect(within(first!).getByRole("link", { name: "Go to the watch of WT-20" })).toBeInTheDocument();
    expect(within(second!).queryByRole("button")).not.toBeInTheDocument();
    expect(client.watches.create).toHaveBeenCalledTimes(1);
  });

  it("gives the focus to the link of the started watch", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, createWatch } = heldCreate();
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Todo" })], createWatch });
    const c = await card(v, "WT-20");
    (await within(c).findByRole("button", { name: "Start dev" })).focus();
    await user.keyboard("{Enter}");
    held.resolve();
    // The link mounts first. A passive effect then gives it the focus, so findByRole can resolve before the focus moves.
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    await waitFor(() => expect(link).toHaveFocus());
  });

  it("shows the error of a start, and Start dev again for a retry", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      createWatch: () => Promise.reject(new Error("the store is locked")),
    });
    const c = await card(v, "WT-20");
    await user.click(await within(c).findByRole("button", { name: "Start dev" }));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not start the watch: the store is locked");
    expect(within(c).getByRole("button", { name: "Start dev" })).toBeEnabled();
  });

  it.for([
    ["a timeout", () => new ApiTimeoutError(30_000), "The API did not answer in 30 s, so the page does not know if it started the watch. Look in Watches before you start it again."],
    ["a 201 whose body the client cannot read", () => new UnreadableBodyError(201, new SyntaxError("Unexpected end of JSON input")), "The API answered 201: it started the watch. The page cannot read the body of the answer: look in Watches for the watch."],
    ["a 201 whose body does not agree with the schema", () => StartedWatch.safeParse({ watch: 1 }).error, "The API started the watch. The page cannot read the body of the answer: look in Watches for the watch."],
  ] as const)("a start with %s tells that the API can have started the watch, not that the start failed", async ([, error, text], { signal }) => {
    const user = setupUser(signal);
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      createWatch: () => Promise.reject(error()),
    });
    const c = await card(v, "WT-20");
    await user.click(await within(c).findByRole("button", { name: "Start dev" }));
    const alert = await within(c).findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("Could not start");
  });

  it("gives the focus back to Start dev after a failed start", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Todo" })], createWatch: call });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held.reject(new Error("the store is locked")));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not start the watch: the store is locked");
    await waitFor(() => expect(within(c).getByRole("button", { name: "Start dev" })).toHaveFocus());
  });

  it("keeps the focus in the message box when a start fails while the user types", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Todo" })], createWatch: call });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    const box = v.getByRole("textbox", { name: "Message" });
    await user.click(box);
    await user.keyboard("Hi");
    act(() => held.reject(new Error("the store is locked")));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not start the watch: the store is locked");
    await waitFor(() => expect(within(c).getByRole("button", { name: "Start dev" })).toBeEnabled());
    expect(box).toHaveFocus();
    expect(box).toHaveValue("Hi");
  });

  it("moves no focus after a 409 when a load found a watch of the issue, also after that watch is done", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => open,
      createWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active run" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
    expect(link).not.toHaveFocus();
    expect(document.body).toHaveFocus();
    open = [watch({ id: "w5", issue: "WT-20", doneAt: "2026-10-25T10:00:00.000Z" })];
    await reload();
    expect(await within(c).findByRole("button", { name: "Start dev" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("moves the focus to the link of the watch when a load finds it after a 409", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => open,
      createWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active run" })));
    await waitFor(() => expect(within(c).getByRole("button", { name: "Start dev" })).toHaveFocus());
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveFocus();
  });

  it("moves the focus to the link of the watch when a load finds it after a 409 on Link this watch", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      watches: async () => open,
      linkWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Link this watch" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active watch" })));
    await waitFor(() => expect(within(c).getByRole("button", { name: "Link this watch" })).toHaveFocus());
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveFocus();
  });

  it("moves no focus after a 409 on Link this watch when a load found a watch of the issue", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      watches: async () => open,
      linkWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Link this watch" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active watch" })));
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(link).not.toHaveFocus();
    expect(document.body).toHaveFocus();
    open = [watch({ id: "w5", issue: "WT-20", doneAt: "2026-10-25T10:00:00.000Z" })];
    await reload();
    expect(await within(c).findByRole("button", { name: "Link this watch" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it.for([
    ["Start dev", "createWatch"],
    ["Link this watch", "linkWatch"],
  ] as const)(
    "moves no focus when a load without a watch of the issue comes between a 409 on %s and a load with a watch",
    async ([name, route], { signal }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
      const { held, call } = heldFailure();
      let open: Watch[] = [];
      const { v } = page([suggestion()], {
        issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
        watches: async () => open,
        [route]: call,
      });
      const c = await card(v, "WT-20");
      const button = await within(c).findByRole("button", { name });
      button.focus();
      await user.keyboard("{Enter}");
      await blurWhenDisabled(button);
      act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active watch" })));
      await waitFor(() => expect(within(c).getByRole("button", { name })).toHaveFocus());
      await reload();
      expect(within(c).getByRole("button", { name })).toBeInTheDocument();
      act(() => button.blur());
      expect(document.body).toHaveFocus();
      open = [watch({ id: "w5", issue: "WT-20" })];
      await reload();
      expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).not.toHaveFocus();
      expect(document.body).toHaveFocus();
    },
  );

  // The row of WT-20 waits after a 409 on Start dev. A start or a link on the row of WT-21 copies the facts, but is not a load:
  // the wait stays, and the next load that finds the watch of WT-20 gives its link the focus.
  it.for(["Start dev", "Link this watch"] as const)(
    "keeps the wait of a 409 when %s on the card of another issue copies the facts",
    async (name, { signal }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
      const { held, call } = heldFailure();
      let open: Watch[] = [];
      let linked: string | null = null;
      const twoItems = suggestion({
        items: [
          { issue: "WT-20", summary: "It unblocks the proofs in runs." },
          { issue: "WT-21", summary: "It comes next." },
        ],
      });
      const { v } = page([twoItems], {
        getWatch: async () => ({ ...withSuggestions(twoItems), issue: linked }),
        issues: async () => [
          issue({ key: "WT-20", status: "Todo", closedAt: null }),
          issue({ key: "WT-21", status: "Todo", closedAt: null }),
        ],
        watches: async () => open,
        createWatch: (input) =>
          input.issue === "WT-20"
            ? call()
            : Promise.resolve({ watch: watch({ id: "w9", issue: "WT-21" }), run: run({ id: "r9", watchId: "w9", issue: "WT-21" }) }),
        linkWatch: async (_id, input) => {
          linked = input.issue;
          return watch({ id: "w1", issue: input.issue });
        },
      });
      const a = await card(v, "WT-20");
      const b = await card(v, "WT-21");
      const button = await within(a).findByRole("button", { name: "Start dev" });
      button.focus();
      await user.keyboard("{Enter}");
      await blurWhenDisabled(button);
      act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active run" })));
      await waitFor(() => expect(within(a).getByRole("button", { name: "Start dev" })).toHaveFocus());
      await user.click(within(b).getByRole("button", { name }));
      const other = name === "Start dev" ? { id: "w9", issue: "WT-21" } : { id: "w1", issue: "WT-21" };
      if (name === "Start dev") await within(b).findByRole("link", { name: "Go to the watch of WT-21" });
      else await within(b).findByText("This watch is on WT-21");
      act(() => (document.activeElement as HTMLElement | null)?.blur());
      expect(document.body).toHaveFocus();
      open = [watch(other), watch({ id: "w5", issue: "WT-20" })];
      await reload();
      expect(await within(a).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveFocus();
    },
  );

  it("keeps the wait of a 409 when a load cannot load the facts", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    let fail = false;
    const { v } = page([suggestion()], {
      issues: async () => {
        if (fail) throw new Error("down");
        return [issue({ key: "WT-20", status: "Todo" })];
      },
      watches: async () => open,
      createWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active run" })));
    await waitFor(() => expect(within(c).getByRole("button", { name: "Start dev" })).toHaveFocus());
    fail = true;
    await reload();
    expect(factsNotes(v)).toEqual([["status", "Could not load the issues. The suggestions may be out of date."]]);
    act(() => button.blur());
    expect(document.body).toHaveFocus();
    fail = false;
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveFocus();
  });

  it.for([
    ["Start dev", "createWatch"],
    ["Link this watch", "linkWatch"],
  ] as const)("ends the wait of a 409 on a new %s on the card", async ([name, route], { signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const first = heldFailure();
    const second = heldFailure();
    let calls = 0;
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      watches: async () => open,
      [route]: () => (++calls === 1 ? first.call() : second.call()),
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => first.held.reject(new ApiRequestError(409, { error: "the issue has an active watch" })));
    await waitFor(() => expect(within(c).getByRole("button", { name })).toHaveFocus());
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => second.held.reject(new ApiRequestError(500, { error: "down" })));
    await waitFor(() => expect(within(c).getByRole("button", { name })).toHaveFocus());
    act(() => button.blur());
    expect(document.body).toHaveFocus();
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("moves no focus when a 409 lands after the commit of a load with a watch, before the passive effects", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => open,
      createWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    // A mutation observer runs in a microtask after the commit of the link, before React flushes the passive
    // effects of the load. The load runs outside act, so React schedules those effects in a task.
    const observer = new MutationObserver(() => {
      if (!c.querySelector("a[href='/watches/w5']")) return;
      observer.disconnect();
      held.reject(new ApiRequestError(409, { error: "the issue has an active run" }));
    });
    observer.observe(c, { childList: true, subtree: true });
    open = [watch({ id: "w5", issue: "WT-20" })];
    await vi.advanceTimersByTimeAsync(CLOCK_MS);
    changes.ready();
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    await act(() => vi.advanceTimersByTimeAsync(0));
    expect(link).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it.for([
    ["Start dev", "createWatch"],
    ["Link this watch", "linkWatch"],
  ] as const)(
    "keeps the wait of a 409 on %s that lands after the commit of a load without a watch, before the passive effects",
    async ([name, route], { signal }) => {
      vi.useFakeTimers({ shouldAdvanceTime: true });
      const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
      const { held, call } = heldFailure();
      let title = "Prove runs";
      let open: Watch[] = [];
      const { v } = page([suggestion()], {
        issues: async () => [issue({ key: "WT-20", title, status: "Todo", closedAt: null })],
        watches: async () => open,
        [route]: call,
      });
      const c = await card(v, "WT-20");
      const button = await within(c).findByRole("button", { name });
      button.focus();
      await user.keyboard("{Enter}");
      await blurWhenDisabled(button);
      // The load without a watch changes the title, so the observer sees the commit of that load. The 409 lands
      // before React flushes the passive effects of the load.
      const observer = new MutationObserver(() => {
        if (!c.textContent?.includes("Prove the runs")) return;
        observer.disconnect();
        held.reject(new ApiRequestError(409, { error: "the issue has an active watch" }));
      });
      observer.observe(c, { childList: true, subtree: true, characterData: true });
      title = "Prove the runs";
      await vi.advanceTimersByTimeAsync(CLOCK_MS);
      changes.ready();
      await waitFor(() => expect(within(c).getByRole("button", { name })).toHaveFocus());
      act(() => button.blur());
      expect(document.body).toHaveFocus();
      open = [watch({ id: "w5", issue: "WT-20" })];
      await reload();
      expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveFocus();
    },
  );

  it.for([
    ["Start dev", "Link this watch"],
    ["Link this watch", "Start dev"],
    ["Link this watch", "Link this watch"],
  ] as const)("moves no focus when a %s that fails after a 409 on %s ends the wait", async ([next, first], { signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const start = heldFailure();
    const link = heldFailure();
    const held = { "Start dev": start.held, "Link this watch": link.held };
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      watches: async () => open,
      createWatch: start.call,
      linkWatch: link.call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: first });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held[first].reject(new ApiRequestError(409, { error: "the issue has an active watch" })));
    await waitFor(() => expect(within(c).getByRole("button", { name: first })).toHaveFocus());
    const other = within(c).getByRole("button", { name: next });
    other.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(other);
    act(() => held[next].reject(new Error("the store is down")));
    await waitFor(() => expect(within(c).getByRole("button", { name: next })).toHaveFocus());
    act(() => other.blur());
    expect(document.body).toHaveFocus();
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).not.toHaveFocus();
    expect(document.body).toHaveFocus();
  });

  it("keeps the focus in the message box when a load finds a watch after a 409", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    const { held, call } = heldFailure();
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => open,
      createWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Start dev" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    act(() => held.reject(new ApiRequestError(409, { error: "the issue has an active run" })));
    await waitFor(() => expect(within(c).getByRole("button", { name: "Start dev" })).toHaveFocus());
    const box = v.getByRole("textbox", { name: "Message" });
    await user.click(box);
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    const link = await within(c).findByRole("link", { name: "Go to the watch of WT-20" });
    expect(link).not.toHaveFocus();
    expect(box).toHaveFocus();
  });

  it("removes the error of a start when a load finds a watch of the issue, also after that watch is done", async ({ signal }) => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const user = setupUser(signal, { advanceTimers: vi.advanceTimersByTime });
    let open: Watch[] = [];
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo" })],
      watches: async () => open,
      createWatch: () => Promise.reject(new ApiRequestError(409, { error: "the issue has an active run" })),
    });
    const c = await card(v, "WT-20");
    await user.click(await within(c).findByRole("button", { name: "Start dev" }));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not start the watch");
    open = [watch({ id: "w5", issue: "WT-20" })];
    await reload();
    expect(await within(c).findByRole("link", { name: "Go to the watch of WT-20" })).toHaveAttribute(
      "href",
      "/watches/w5",
    );
    expect(within(c).queryByRole("alert")).not.toBeInTheDocument();
    open = [watch({ id: "w5", issue: "WT-20", doneAt: "2026-10-25T10:00:00.000Z" })];
    await reload();
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    expect(within(c).queryByRole("alert")).not.toBeInTheDocument();
  });

  it("keeps the last facts and shows one status note when a load cannot load them, and a later load removes the note", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = false;
    const { client, v } = page([suggestion()], {
      issues: async () => {
        if (fail) throw new Error("down");
        return [issue({ key: "WT-20", title: "Prove runs", status: "Todo" })];
      },
    });
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    fail = true;
    const calls = vi.mocked(client.issues.list).mock.calls.length;
    await reload();
    expect(vi.mocked(client.issues.list).mock.calls.length).toBeGreaterThan(calls);
    expect(within(c).getByText("Prove runs")).toBeInTheDocument();
    expect(within(c).getByRole("button", { name: "Start dev" })).toBeInTheDocument();
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
    expect(factsNotes(v)).toEqual([["status", "Could not load the issues. The suggestions may be out of date."]]);
    fail = false;
    await reload();
    await waitFor(() => expect(factsNotes(v)).toEqual([]));
    expect(within(c).getByRole("button", { name: "Start dev" })).toBeInTheDocument();
  });

  it("drops the last facts and shows the alert when a load with a new key cannot load them", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let lists = [suggestion()];
    let fail = false;
    const { v } = page([], {
      getWatch: async () => withSuggestions(...lists),
      // IssueTitlesProvider reads all the issues with no params. That read is not the read of the rows.
      issues: async ({ keys } = {}) => {
        if (keys && fail) throw new Error("down");
        return [issue({ key: "WT-20", title: "Prove runs", status: "Todo" }), issue({ key: "WT-7", title: "Sync", status: "Backlog" })];
      },
    });
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    lists = [
      suggestion(),
      suggestion({ id: "s2", items: [{ issue: "WT-7", summary: "It is the next step." }], createdAt: "2026-10-20T10:03:00.000Z" }),
    ];
    fail = true;
    await reload();
    const sync = await card(v, "WT-7");
    // The last facts have only WT-20, so they do not tell about WT-7.
    await waitFor(() =>
      expect(factsNotes(v)).toEqual([["alert", "Could not load the issues. The suggestions show the key and the summary only."]]),
    );
    expect(within(sync).getByText("It is the next step.")).toBeInTheDocument();
    // The WT-20 row also loses its facts, so it has no start.
    expect(within(await card(v, "WT-20")).queryByRole("button", { name: "Start dev" })).not.toBeInTheDocument();
  });

  it("shows one alert above the messages for two lists when no load gave facts, and a later load removes it", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let fail = true;
    const { v } = page(twoLists, {
      issues: async () => {
        if (fail) throw new Error("down");
        return [issue({ key: "WT-20", title: "Prove runs", status: "Todo" })];
      },
    });
    const log = await v.findByRole("log", { name: "Messages" });
    await v.findAllByRole("region", { name: /^Suggested issues/ });
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent("Could not load the issues. The suggestions show the key and the summary only.");
    expect(v.getAllByRole("alert")).toHaveLength(1);
    expect(log).not.toContainElement(alert);
    expect(factsNotes(v)).toHaveLength(1);
    fail = false;
    await reload();
    expect(await v.findAllByText("Prove runs")).toHaveLength(2);
    expect(factsNotes(v)).toEqual([]);
  });

  it("shows no note for a watch without a suggestion when the issues do not load", async () => {
    const { v } = page([], { issues: () => Promise.reject(new Error("down")) });
    await v.findByRole("log", { name: "Messages" });
    expect(v.queryByRole("alert")).not.toBeInTheDocument();
    expect(factsNotes(v)).toEqual([]);
  });

  it.each([
    ["issues", { issues: () => Promise.reject(new Error("down")) }],
    ["watches", { watches: () => Promise.reject(new Error("down")) }],
  ] as const)("shows a failed note, the key and the summary, and no button when the %s do not load", async (_, more) => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", title: "Prove runs", status: "Todo" })], ...more });
    const list = await v.findByRole("region", { name: /^Suggested issues/ });
    expect(await v.findByRole("alert")).toHaveTextContent("Could not load the issues.");
    expect(within(list).queryByRole("alert")).not.toBeInTheDocument();
    const c = within(list).getByRole("article", { name: "WT-20 suggestion" });
    expect(within(c).getByText("It unblocks the proofs in runs.")).toBeInTheDocument();
    expect(within(c).queryByText("Prove runs")).not.toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("does not load the issues for a watch without a suggestion", async () => {
    const { client, v } = page([]);
    await v.findByRole("log", { name: "Messages" });
    expect(v.queryByRole("region", { name: /^Suggested issues/ })).not.toBeInTheDocument();
    // The issue titles of the app read the issues too. Only the facts of the rows read the watches.
    expect(client.watches.list).not.toHaveBeenCalled();
  });

  it("links the issue to the watch on Link this watch, and the card then tells that the watch is on the issue", async ({ signal }) => {
    const user = setupUser(signal);
    let linked: string | null = null;
    const { client, v } = page([suggestion()], {
      getWatch: async () => ({ ...withSuggestions(suggestion()), issue: linked }),
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      linkWatch: async (_id, input) => {
        linked = input.issue;
        return watch({ id: "w1", issue: input.issue });
      },
    });
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    await user.click(within(c).getByRole("button", { name: "Link this watch" }));
    expect(client.watches.link).toHaveBeenCalledWith("w1", { issue: "WT-20" });
    expect(await within(c).findByText("This watch is on WT-20")).toBeInTheDocument();
    expect(within(c).queryByRole("link", { name: "Go to the watch of WT-20" })).not.toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1 })).toHaveFocus();
    expect(client.watches.create).not.toHaveBeenCalled();
  });

  it("shows the error of a link, and Link this watch again for a retry", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      linkWatch: () => Promise.reject(new Error("the watch already has issue WT-3")),
    });
    const c = await card(v, "WT-20");
    await user.click(await within(c).findByRole("button", { name: "Link this watch" }));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not link the watch: the watch already has issue WT-3");
    expect(within(c).getByRole("button", { name: "Link this watch" })).toBeEnabled();
  });

  it("gives the focus back to Link this watch after a failed link", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      linkWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Link this watch" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    expect(within(c).getByRole("button", { name: "Start dev" })).toBeDisabled();
    act(() => held.reject(new Error("the watch already has issue WT-3")));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not link the watch: the watch already has issue WT-3");
    await waitFor(() => expect(within(c).getByRole("button", { name: "Link this watch" })).toHaveFocus());
  });

  it("keeps the focus in the message box when a link fails while the user types", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
      linkWatch: call,
    });
    const c = await card(v, "WT-20");
    const button = await within(c).findByRole("button", { name: "Link this watch" });
    button.focus();
    await user.keyboard("{Enter}");
    await blurWhenDisabled(button);
    const box = v.getByRole("textbox", { name: "Message" });
    await user.click(box);
    await user.keyboard("Hi");
    act(() => held.reject(new Error("the watch already has issue WT-3")));
    expect(await within(c).findByRole("alert")).toHaveTextContent("Could not link the watch: the watch already has issue WT-3");
    await waitFor(() => expect(within(c).getByRole("button", { name: "Link this watch" })).toBeEnabled());
    expect(box).toHaveFocus();
    expect(box).toHaveValue("Hi");
  });

  it("shows only Link this watch for an issue in progress", async () => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "In Progress", closedAt: null })] });
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Link this watch" })).toBeInTheDocument();
    expect(within(c).getAllByRole("button")).toHaveLength(1);
  });

  it("shows no Link this watch for a closed issue", async () => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Done" })] });
    const c = await card(v, "WT-20");
    expect(await within(c).findByText("Done")).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows no Link this watch for an issue in a closed status with no closedAt", async () => {
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Canceled", closedAt: null })] });
    const c = await card(v, "WT-20");
    expect(await within(c).findByText("Canceled")).toBeInTheDocument();
    expect(within(c).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows no Link this watch in a done watch", async () => {
    const { v } = page([], {
      getWatch: async () => ({ ...withSuggestions(suggestion()), doneAt: "2026-10-20T11:00:00.000Z" }),
      issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })],
    });
    const c = await card(v, "WT-20");
    expect(await within(c).findByRole("button", { name: "Start dev" })).toBeInTheDocument();
    expect(within(c).queryByRole("button", { name: "Link this watch" })).not.toBeInTheDocument();
  });
});

describe("suggestion list box", () => {
  const key = "wt.chat.box.suggestion.s1";
  const twoItems = suggestion({
    items: [
      { issue: "WT-20", summary: "It unblocks the proofs in runs." },
      { issue: "WT-21", summary: "It is the next step." },
    ],
  });
  const list = (v: View) => v.findByRole("region", { name: `Suggested issues, ${formatDate("2026-10-20T10:01:00.000Z")}` });
  const toggle = async (v: View) => within(await list(v)).getByRole("button", { name: /^(Minimize|Show)$/ });

  it("has one eye button for the list, and minimizes it to the title, the time and the count of cards", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = page([twoItems], { issues: async () => [issue({ key: "WT-20", status: "Todo" }), issue({ key: "WT-21", status: "Todo" })] });
    await card(v, "WT-21");
    expect(within(await list(v)).getAllByRole("button", { name: /^(Minimize|Show)$/ })).toHaveLength(1);
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await toggle(v)).toHaveAccessibleDescription("Suggested issues");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");

    await user.click(await toggle(v));
    expect(await toggle(v)).toHaveAccessibleName("Show");
    expect(await toggle(v)).toHaveAccessibleDescription("Suggested issues");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "false");
    const controlled = (await toggle(v)).getAttribute("aria-controls");
    expect((await list(v)).querySelector(`[id="${controlled}"]`)).not.toBeVisible();
    expect(within(await list(v)).queryByRole("article")).not.toBeInTheDocument();
    const line = within(await list(v)).getByText("Suggested issues").closest("p")!;
    expect(line).toBeVisible();
    expect(line).toHaveTextContent(`Suggested issues${formatRelative("2026-10-20T10:01:00.000Z")}2 issues`);
    // jsdom has no layout. The time is the part of the line that shrinks on a narrow screen, so the title and the
    // count stay whole.
    expect(within(line).getByText(formatRelative("2026-10-20T10:01:00.000Z"))).toHaveClass("box-line-time");
    expect(localStorage.getItem(key)).toBe("min");

    await user.click(await toggle(v));
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await card(v, "WT-20")).toBeVisible();
    expect(localStorage.getItem(key)).toBe("open");
  });

  it("starts a list in which each card has a watch minimized, with the count of one card", async () => {
    const { v } = page([suggestion()], { watches: async () => [watch({ id: "w5", issue: "WT-20" })] });
    await waitFor(async () => expect(await toggle(v)).toHaveAccessibleName("Show"));
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "false");
    expect(within(await list(v)).getByText("1 issue")).toBeVisible();
  });

  it("starts a list in which each card has a done watch minimized", async () => {
    const { v } = page([suggestion()], {
      issues: async () => [issue({ key: "WT-20", status: "Done" })],
      watches: async () => [watch({ id: "w5", issue: "WT-20", doneAt: "2026-10-20T11:00:00.000Z" })],
    });
    await waitFor(async () => expect(await toggle(v)).toHaveAccessibleName("Show"));
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "false");
  });

  it("starts a list with a card without a watch open", async () => {
    const { v } = page([twoItems], { watches: async () => [watch({ id: "w5", issue: "WT-20" })] });
    await card(v, "WT-21");
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");
  });

  it("starts a list open when no facts loaded", async () => {
    const { v } = page([suggestion()], { issues: () => Promise.reject(new Error("network down")) });
    await v.findByRole("alert");
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");
  });

  it("shows the error of a start that fails after the user minimized the list", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Todo" })], createWatch: call });
    await user.click(await within(await card(v, "WT-20")).findByRole("button", { name: "Start dev" }));
    await user.click(await toggle(v));
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "false");

    act(() => held.reject(new Error("the store is locked")));
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent("Could not start the watch: the store is locked");
    expect(alert).toBeVisible();
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");
    // The page opened the list, not the user, so the store keeps the choice of the user.
    expect(localStorage.getItem(key)).toBe("min");
  });

  it("shows the error of a link that fails after the user minimized the list", async ({ signal }) => {
    const user = setupUser(signal);
    const { held, call } = heldFailure();
    const { v } = page([suggestion()], { issues: async () => [issue({ key: "WT-20", status: "Todo", closedAt: null })], linkWatch: call });
    await user.click(await within(await card(v, "WT-20")).findByRole("button", { name: "Link this watch" }));
    await user.click(await toggle(v));
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "false");

    act(() => held.reject(new Error("the watch already has issue WT-3")));
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent("Could not link the watch: the watch already has issue WT-3");
    expect(alert).toBeVisible();
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");
    expect(localStorage.getItem(key)).toBe("min");
  });

  it("starts a list in its stored state, not in its default", async () => {
    localStorage.setItem(key, "open");
    const { v } = page([suggestion()], { watches: async () => [watch({ id: "w5", issue: "WT-20" })] });
    expect(await within(await card(v, "WT-20")).findByRole("link", { name: "Go to the watch of WT-20" })).toBeVisible();
    expect(await toggle(v)).toHaveAccessibleName("Minimize");
    expect(await toggle(v)).toHaveAttribute("aria-expanded", "true");
  });
});
