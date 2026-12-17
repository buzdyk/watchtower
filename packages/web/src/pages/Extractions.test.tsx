import { act, render, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { MemoryRouter } from "react-router";
import { type Run, RunKind } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { ClientProvider } from "../client.tsx";
import { extraction, run, runnerState } from "../test/fixtures.ts";
import { expectSmallIcons, expectWatchIcon } from "../test/iconLinks.ts";
import { mockClipboard } from "../test/clipboard.ts";
import { formatRelative } from "../time.ts";
import { IssueTitlesProvider } from "../issueTitles.tsx";
import { RunnersProvider } from "../runners.tsx";
import { fakeClient, InTeam, setupUser } from "../test/render.tsx";
import { ExtractionList, type FixHere, fixesHere } from "./Extractions.tsx";

// The extractions in the Inbox tab of the watch page, with their forms and loads, are in WatchPage.test.tsx.
describe("fixesHere", () => {
  // A done dev run whose agent had a session.
  const inWorktree = { kind: "dev", status: "done", worktree: "/wt/WT-12", sdkSessionId: "sdk-1" } as const;
  // Each kind of run, queued with no worktree: only a kind that the runner starts in the worktree of the issue gives
  // next. A null kind gets its kind at the claim, so it gives null.
  const queued: [RunKind | null, FixHere][] = [
    ["dev", "next"],
    ["handoff", "next"],
    ["merge", "next"],
    ["answer", null],
    ["scoping", null],
    ["review", null],
    ["chat", null],
    ["ops", null],
    ["check", null],
    [null, null],
  ];

  it("has a row for each kind of run", () => {
    expect(new Set(queued.map(([kind]) => kind))).toEqual(new Set([...RunKind.options, null]));
  });

  it.each(queued)("gives the place for a queued run of kind %s: %s", (kind, place) => {
    expect(fixesHere(run({ kind, status: "queued" }))).toBe(place);
  });

  it.for([
    ["the watch has no run", undefined, null],
    ["the latest run has a worktree", inWorktree, "now"],
    ["the latest run has no worktree and no queue", { kind: "scoping", status: "running" }, null],
    ["the latest run is an answer run, which does not push", { ...inWorktree, kind: "answer" }, null],
    ["the latest run is stopped, which gets no wakeup", { ...inWorktree, status: "failed", stoppedAt: "2026-10-20T11:00:00.000Z" }, null],
    // The runner claimed the handoff and does its setup steps: it writes the worktree after them.
    ["the runner sets up the claimed handoff", { kind: "handoff", status: "running" }, "next"],
    // The agent did not start, so no agent reads the message.
    ["the latest run ended before its agent started", { kind: "handoff", status: "failed", worktree: "/wt/WT-12" }, null],
  ] as const)("gives the place when %s", ([, latest, place]) => {
    expect(fixesHere(latest && (run(latest as Partial<Run>) as Run))).toBe(place);
  });
});

describe("ExtractionList Fix here", () => {
  const note = "The latest run of the watch has no worktree yet. Fix here goes to the next run.";
  const buttons = (card: HTMLElement) => within(card).queryAllByRole("button").map((b) => b.textContent);
  const show = (fixable: FixHere) => {
    const r = render(
      <ClientProvider client={fakeClient()}>
        <MemoryRouter>
          <InTeam>
            <ExtractionList extractions={[extraction()]} fixable={fixable} open onChange={() => {}} />
          </InTeam>
        </MemoryRouter>
      </ClientProvider>,
    );
    const card = within(r.container).getByRole("article", { name: "Retry the Linear sync" });
    return { card, fix: within(card).getByRole("button", { name: "Fix here" }) };
  };

  it("shows Fix here next to File, Scope, Dev and Drop, with no note when the latest run has a worktree", () => {
    const { card, fix } = show("now");
    expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
    expect(fix).toBeEnabled();
    expect(fix).not.toHaveAccessibleDescription();
    expect(within(card).queryByText(note)).toBeNull();
  });

  it("shows Fix here with a note that the fix goes to the next run", () => {
    const { card, fix } = show("next");
    expect(fix).toBeEnabled();
    expect(fix).toHaveAccessibleDescription(note);
    expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
  });

  it("shows Fix here disabled, with no note, when the fix has no place", () => {
    const { card, fix } = show(null);
    expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
    expect(fix).toBeDisabled();
    expect(within(card).queryByText(note)).toBeNull();
  });
});

describe("ExtractionList", () => {
  const sha = "0123456789abcdef0123456789abcdef01234567";
  const buttons = (card: HTMLElement) => within(card).queryAllByRole("button").map((b) => b.textContent);

  // The page keeps the rows that its load gave, and replaces the row that a click changed. A next load gives new rows.
  function Rows({ rows, ...props }: { rows: ReturnType<typeof extraction>[]; fixable: FixHere; open: boolean }) {
    const [shown, setShown] = useState(rows);
    useEffect(() => setShown(rows), [rows]);
    return <ExtractionList {...props} extractions={shown} onChange={(e) => setShown((list) => list.map((x) => (x.id === e.id ? e : x)))} />;
  }

  let reloadWith: () => Promise<void> = async () => {};
  const reload = () => reloadWith();

  async function extractions(
    list: () => Promise<ReturnType<typeof extraction>[]>,
    { watchOpen = true, fixable: place = null, ...more }: Parameters<typeof fakeClient>[0] & { watchOpen?: boolean; fixable?: FixHere } = {},
  ) {
    const client = fakeClient(more);
    const tree = (rows: ReturnType<typeof extraction>[]) => (
      <ClientProvider client={client}>
        <RunnersProvider>
          <MemoryRouter>
            <InTeam>
              <IssueTitlesProvider>
                <Rows rows={rows} fixable={place} open={watchOpen} />
              </IssueTitlesProvider>
            </InTeam>
          </MemoryRouter>
        </RunnersProvider>
      </ClientProvider>
    );
    const r = render(tree(await list()));
    reloadWith = () => act(async () => r.rerender(tree(await list())));
    return { client, v: within(r.container) };
  }
  const fixable = (list: () => Promise<ReturnType<typeof extraction>[]>, more: Parameters<typeof extractions>[1] = {}) => extractions(list, { fixable: "now", ...more });

  it("lists the extractions with their status and the issue of a filed one", async () => {
    const { v } = await extractions(async () => [
      extraction({ id: "e1" }),
      extraction({ id: "e2", title: "Filed one", status: "filed", issue: "WT-200" }),
    ]);
    const list = v.getByRole("list", { name: "Extractions" });
    const [unfiled, filed] = within(list).getAllByRole("article");
    expect(unfiled).toHaveAccessibleName("Retry the Linear sync");
    expect(unfiled).toHaveTextContent("It stops after one error.");
    expect(within(unfiled!).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(unfiled!).getByRole("button", { name: "Drop" })).toBeInTheDocument();
    expect(within(filed!).getByText("filed")).toBeInTheDocument();
    expect(within(filed!).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
    expect(within(filed!).queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the time of the decision on a decided extraction, not the time of its creation", async () => {
    const createdAt = "2026-10-20T08:00:00.000Z";
    const decidedAt = "2026-10-22T15:00:00.000Z";
    const { v } = await extractions(async () => [extraction({ id: "e1", title: "Filed one", status: "filed", issue: "WT-200", createdAt, decidedAt })]);
    const filed = await v.findByRole("article");
    expect(within(filed).getByText(formatRelative(decidedAt))).toHaveAttribute("dateTime", decidedAt);
    expect(within(filed).queryByText(formatRelative(createdAt))).toBeNull();
  });

  it("shows the body of an extraction as Markdown", async () => {
    const { v } = await extractions(async () => [extraction({ body: "It stops after **one** error." })]);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(card).toHaveTextContent("It stops after one error.");
    expect(card.querySelector(".message-markdown strong")).toHaveTextContent(/^one$/);
  });

  it("files with the title, body and team that the user changed, and shows it as filing", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction()], {
      fileExtraction: async (_id, input) => extraction({ ...input, filing: true }),
      runners: async () => [runnerState("NS")],
    });
    await user.click(v.getByRole("button", { name: "File" }));
    const title = v.getByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Retry the sync");
    await user.type(v.getByRole("textbox", { name: "Body" }), " Twice.");
    await user.selectOptions(v.getByRole("combobox", { name: "Team" }), "NS");
    expect(client.extractions.file).not.toHaveBeenCalled();

    await user.click(v.getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", {
      title: "Retry the sync",
      body: "It stops after one error. Twice.",
      team: "NS",
    });
    const card = await v.findByRole("article", { name: "Retry the sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(card).getByRole("heading", { name: "Retry the sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing.");
  });

  it("shows filed with the issue when the next load has the link, and filing no more", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction({ id: "e1" })];
    const { v } = await extractions(async () => list, { fileExtraction: async (id) => extraction({ id, filing: true }) });
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();

    list = [extraction({ id: "e1", status: "filed", issue: "WT-200" })];
    await reload();
    expect(within(card).getByText("filed")).toHaveClass("badge-filed");
    expect(within(card).queryByText("filing")).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
  });

  it("shows an extraction that the runner files as filing, with no File or Drop", async () => {
    const { v } = await extractions(async () => [extraction({ id: "e1", filing: true })]);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "File" })).not.toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "Drop" })).not.toBeInTheDocument();
  });

  it("shows the error of a filing that failed for good, with File and Drop", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction({ id: "e1", error: 'Linear team WT has no status "Backlog".' })], {
      fileExtraction: async (id) => extraction({ id, filing: true }),
    });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("unfiled")).toBeInTheDocument();
    expect(within(card).getByText('The runner could not file it: Linear team WT has no status "Backlog".')).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Drop" })).toBeEnabled();
    // The error was there at the first load, so the status element does not announce it.
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
    await user.click(within(card).getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", expect.anything());
    expect(await within(card).findByText("filing")).toBeInTheDocument();
    expect(within(card).queryByText(/could not file it/)).not.toBeInTheDocument();
  });

  it("announces the error when the next load shows that the filing failed", async () => {
    let list = [extraction({ id: "e1", filing: true })];
    const { v } = await extractions(async () => list);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
    list = [extraction({ id: "e1", error: "Linear could not look up the issue: forbidden" })];
    await reload();
    expect(within(card).getByRole("status")).toHaveTextContent(
      "The filing failed: Linear could not look up the issue: forbidden",
    );
    expect(within(card).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Drop" })).toBeInTheDocument();
  });

  it("shows Scope and Dev next to File and Drop on an unfiled extraction, also after a failed filing", async () => {
    const { v } = await extractions(async () => [
      extraction({ id: "e1" }),
      extraction({ id: "e2", title: "Failed one", error: "Linear is down." }),
      extraction({ id: "e3", title: "Filing one", filing: true }),
      extraction({ id: "e4", title: "Filed one", status: "filed", issue: "WT-200" }),
    ]);
    for (const name of ["Retry the Linear sync", "Failed one"]) {
      const card = v.getByRole("article", { name });
      expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
    }
    // Only Chat while the runner files it.
    expect(within(v.getByRole("article", { name: "Filing one" })).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(v.getByRole("article", { name: "Filed one" })).queryByRole("button")).not.toBeInTheDocument();
  });

  it.for([
    ["Scope", "File and scope", "scope"],
    ["Dev", "File and dev", "dev"],
  ] as const)("%s opens the file form and files with the changes of the user and then %s", async ([button, submit, then], { signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction()], {
      fileExtraction: async (_id, input) => extraction({ ...input, filing: true }),
      runners: async () => [runnerState("NS")],
    });
    await user.click(v.getByRole("button", { name: button }));
    const title = v.getByRole("textbox", { name: "Title" });
    await user.clear(title);
    await user.type(title, "Retry the sync");
    await user.type(v.getByRole("textbox", { name: "Body" }), " Twice.");
    await user.selectOptions(v.getByRole("combobox", { name: "Team" }), "NS");
    expect(v.queryByRole("button", { name: "File to Linear" })).not.toBeInTheDocument();
    expect(client.extractions.file).not.toHaveBeenCalled();

    await user.click(v.getByRole("button", { name: submit }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", {
      title: "Retry the sync",
      body: "It stops after one error. Twice.",
      team: "NS",
      then,
    });
    const card = await v.findByRole("article", { name: "Retry the sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing.");
  });

  it("files with no then from File", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction()], {
      fileExtraction: async (id) => extraction({ id, filing: true }),
    });
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    expect(client.extractions.file).toHaveBeenCalledWith("e1", expect.not.objectContaining({ then: expect.anything() }));
  });

  it("cancels the form of Dev without a request, and gives the focus back to Dev", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction()]);
    await user.click(v.getByRole("button", { name: "Dev" }));
    await user.click(v.getByRole("button", { name: "Cancel" }));
    expect(v.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(v.getByRole("button", { name: "Dev" })).toHaveFocus();
    expect(client.extractions.file).not.toHaveBeenCalled();
  });

  it("shows the issue and a link to the watch that Scope or Dev started on a filed extraction", async () => {
    const { v } = await extractions(async () => [
      extraction({ id: "e1", status: "filed", issue: "WT-200", startedWatchId: "w2" }),
      extraction({ id: "e2", title: "Filed one", status: "filed", issue: "WT-201" }),
    ]);
    const started = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(started).getByRole("link", { name: "WT-200" })).toHaveAttribute("href", "/issues/WT-200");
    expectWatchIcon(started, "Open the watch of WT-200", "/watches/w2");
    const filed = v.getByRole("article", { name: "Filed one" });
    expect(within(filed).getAllByRole("link").map((l) => l.textContent)).toEqual(["WT-201"]);
  });

  it("shows a fixing extraction with its badge and Back to unfiled only", async () => {
    const { v } = await fixable(async () => [extraction({ status: "fixing" })]);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("fixing")).toHaveClass("badge-fixing");
    expect(buttons(card)).toEqual(["Back to unfiled"]);
  });

  it("shows no Back to unfiled on a fixing extraction of a done watch: the api gives 409 there", async () => {
    const { v } = await fixable(async () => [extraction({ status: "fixing" })], { watchOpen: false });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("fixing")).toHaveClass("badge-fixing");
    expect(buttons(card)).toEqual([]);
  });

  it("sets a fixing extraction back to unfiled: the card shows the unfiled actions, and the status element announces it", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await fixable(async () => [extraction({ id: "e1", status: "fixing" })], {
      unfix: async (id) => extraction({ id, status: "unfiled" }),
    });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Back to unfiled" }));
    expect(client.extractions.unfix).toHaveBeenCalledWith("e1");
    expect(await within(card).findByText("unfiled")).toHaveClass("badge-unfiled");
    expect(buttons(card)).toEqual(["Drop", "Fix here", "Scope", "Dev", "File", "Chat"]);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is unfiled.");
  });

  it("shows the error when Back to unfiled fails, and keeps the button", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = await fixable(async () => [extraction({ id: "e1", status: "fixing" })], {
      unfix: () => Promise.reject(new Error("extraction is fixed, not fixing")),
    });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "Back to unfiled" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Could not change the extraction: extraction is fixed, not fixing",
    );
    expect(within(card).getByText("fixing")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Back to unfiled" })).toBeEnabled();
  });

  it("shows a fixed extraction with its badge, the short sha with its copy button, and no action", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = await fixable(async () => [extraction({ status: "fixed", sha })]);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("fixed")).toHaveClass("badge-fixed");
    expect(within(card).getByText("0123456")).toHaveAttribute("title", sha);
    // The only button copies the full sha.
    expect(within(card).getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy SHA"]);
    const writeText = mockClipboard();
    expectSmallIcons(card);
    await user.click(within(card).getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(sha);
  });

  it("fixes here: the card shows fixing with Back to unfiled only, and the status element announces it", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await fixable(async () => [extraction({ id: "e1" })], {
      fixHere: async (id) => extraction({ id, status: "fixing" }),
    });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "Fix here" }));
    expect(client.extractions.fixHere).toHaveBeenCalledWith("e1");
    expect(await within(card).findByText("fixing")).toHaveClass("badge-fixing");
    expect(buttons(card)).toEqual(["Back to unfiled"]);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is fixing.");
  });

  it("shows the error when Fix here fails, and keeps the actions", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = await fixable(async () => [extraction({ id: "e1" })], {
      fixHere: () => Promise.reject(new Error("the latest run of the watch has no worktree")),
    });
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "Fix here" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(
      "Could not change the extraction: the latest run of the watch has no worktree",
    );
    expect(within(card).getByText("unfiled")).toBeInTheDocument();
    expect(within(card).getByRole("button", { name: "Fix here" })).toBeEnabled();
  });

  it("cancels the file form without a request, and gives the focus back to File", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = await extractions(async () => [extraction()]);
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "Cancel" }));
    expect(v.queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(client.extractions.file).not.toHaveBeenCalled();
    expect(v.getByRole("button", { name: "File" })).toHaveFocus();
  });

  it("closes the file form when the next load shows the extraction as filing", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction({ id: "e1" })];
    const { v } = await extractions(async () => list);
    await user.click(v.getByRole("button", { name: "File" }));
    expect(v.getByRole("button", { name: "File to Linear" })).toBeInTheDocument();

    list = [extraction({ id: "e1", filing: true })];
    await reload();
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    expect(within(card).getByText("filing")).toBeInTheDocument();
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing in another tab.");

    // The extraction is unfiled again. The form does not open by itself.
    list = [extraction({ id: "e1" })];
    await reload();
    expect(within(card).getByRole("button", { name: "File" })).toBeInTheDocument();
    expect(within(card).queryByRole("button", { name: "File to Linear" })).not.toBeInTheDocument();
  });

  it("closes the scope form when the next load shows that Jev dropped or filed the extraction, and names Jev", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction({ id: "e1" })];
    const { v } = await extractions(async () => list);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    for (const [changed, state] of [
      [{ status: "dropped", decidedBy: "jev" }, "dropped"],
      [{ filing: true, decidedBy: "jev" }, "filing"],
    ] as const) {
      list = [extraction({ id: "e1" })];
    await reload();
      await user.click(within(card).getByRole("button", { name: "Scope" }));
      expect(within(card).getByRole("textbox", { name: "Title" })).toBeInTheDocument();

      list = [extraction({ id: "e1", ...changed })];
    await reload();
      expect(within(card).getByText(state)).toBeInTheDocument();
      expect(within(card).queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
      expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
      expect(within(card).getByRole("status")).toHaveTextContent(`The extraction is ${state} by Jev.`);
    }
  });

  it("closes the file form when the next load shows the merge filing, and names Watch Tower", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction({ id: "e1" })];
    const { v } = await extractions(async () => list);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "File" }));
    list = [extraction({ id: "e1", filing: true, decidedBy: "watchtower" })];
    await reload();
    expect(within(card).queryByRole("textbox", { name: "Title" })).not.toBeInTheDocument();
    expect(within(card).getByRole("status")).toHaveTextContent("The extraction is filing by Watch Tower.");
  });

  it("keeps the file form open on a dropped extraction when no load changes it", async ({ signal }) => {
    const user = setupUser(signal);
    const list = [extraction({ id: "e1", status: "dropped", decidedBy: "jev" })];
    const { v } = await extractions(async () => list);
    const card = v.getByRole("article", { name: "Retry the Linear sync" });
    await user.click(await within(card).findByRole("button", { name: "File" }));
    await reload();
    expect(within(card).getByRole("textbox", { name: "Title" })).toBeInTheDocument();
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();
  });

  it("does not name another tab when a load shows the extraction as filing while this tab files it", async ({ signal }) => {
    const user = setupUser(signal);
    let list = [extraction({ id: "e1" })];
    let answer: (value: ReturnType<typeof extraction>) => void = () => {};
    const { v } = await extractions(async () => list, {
      fileExtraction: () => new Promise((resolve) => (answer = resolve)),
    });
    await user.click(v.getByRole("button", { name: "File" }));
    await user.click(v.getByRole("button", { name: "File to Linear" }));
    const card = v.getByRole("article", { name: "Retry the Linear sync" });

    list = [extraction({ id: "e1", filing: true })];
    await reload();
    expect(within(card).getByRole("status")).toBeEmptyDOMElement();

    await act(async () => answer(extraction({ id: "e1", filing: true })));
    expect(within(card).getByRole("status")).toHaveTextContent(/^The extraction is filing\.$/);
    expect(within(card).getByRole("heading", { name: "Retry the Linear sync" })).toHaveFocus();
  });

  it("shows the error when a drop fails and keeps the buttons", async ({ signal }) => {
    const user = setupUser(signal);
    const { v } = await extractions(async () => [extraction()], { dropExtraction: () => Promise.reject(new Error("extraction is already filed")) });
    await user.click(v.getByRole("button", { name: "Drop" }));
    expect(await v.findByRole("alert")).toHaveTextContent("extraction is already filed");
    expect(v.getByRole("button", { name: "Drop" })).toBeEnabled();
    expect(within(v.getByRole("article", { name: "Retry the Linear sync" })).getByRole("status")).toBeEmptyDOMElement();
  });

});
