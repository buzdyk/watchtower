import { waitFor, within } from "@testing-library/react";
import { ApiRequestError, type Run } from "@watchtower/contract";
import { afterEach, describe, expect, it, vi } from "vitest";
import { run, watch } from "../../test/fixtures.ts";
import { fakeClient, renderApp, setupUser, type View, view } from "../../test/render.tsx";
import { actions, openActions, openRuns, withRuns } from "../../test/watchPage.ts";

afterEach(() => {
  vi.useRealTimers();
});

describe("start dev run", () => {
  const form = (v: View) => actions(v).getByRole("form", { name: "Start dev run" });
  const startDev = (v: View) => actions(v).getByRole("button", { name: /^Start dev run|^Starting/ });
  const mergeMain = (v: View) => actions(v).getByRole("button", { name: /^Merge main/ });
  const scoped = (over: Partial<ReturnType<typeof withRuns>> = {}) => ({
    ...withRuns(run({ kind: "scoping", status: "done" })),
    issueStatus: "Todo",
    ...over,
  });

  it("starts a dev run with the message as its prompt, and the new run hides the form", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => scoped(),
      startWatchRun: async () => run({ id: "r2", kind: "dev", status: "queued", prompt: "Keep it small" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await actions(v).findByRole("form", { name: "Start dev run" });
    await user.type(within(form(v)).getByLabelText("Message (optional)"), "Keep it small");
    await user.click(startDev(v));
    expect(client.watches.startRun).toHaveBeenCalledWith("w1", { kind: "dev", prompt: "Keep it small" });
    await waitFor(() => expect(actions(v).queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument());
    expect(v.getByRole("heading", { level: 1 })).toHaveFocus();
    expect(mergeMain(v)).toBeDisabled();
    await openRuns(user, v);
    expect(v.getByRole("article", { name: "WT-12 dev" })).toBeVisible();
  });

  it("starts the run with an empty prompt when the message is empty", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => scoped(),
      startWatchRun: async () => run({ id: "r2", kind: "dev", status: "queued" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await actions(v).findByRole("form", { name: "Start dev run" });
    await user.click(startDev(v));
    expect(client.watches.startRun).toHaveBeenCalledWith("w1", { kind: "dev", prompt: "" });
  });

  it("shows the error of the API, and keeps the form and the message", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => scoped(),
      startWatchRun: async () => {
        throw new ApiRequestError(409, { error: "issue WT-12 is Scoping: a dev run needs Todo or In Progress" });
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await actions(v).findByRole("form", { name: "Start dev run" });
    await user.type(within(form(v)).getByLabelText("Message (optional)"), "Keep it small");
    await user.click(startDev(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent(
      "Could not start the dev run: issue WT-12 is Scoping: a dev run needs Todo or In Progress",
    );
    expect(startDev(v)).toBeEnabled();
    expect(within(form(v)).getByLabelText("Message (optional)")).toHaveValue("Keep it small");
  });

  // A dev run that failed leaves its issue in In Progress.
  it("is on a watch whose issue is In Progress, with a failed dev run and no active run", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () =>
        scoped({
          issueStatus: "In Progress",
          runs: [run({ kind: "scoping", status: "done" }), run({ id: "r2", kind: "dev", status: "failed" })],
        }),
      startWatchRun: async () => run({ id: "r3", kind: "dev", status: "queued" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await actions(v).findByRole("form", { name: "Start dev run" });
    await user.click(startDev(v));
    expect(client.watches.startRun).toHaveBeenCalledWith("w1", { kind: "dev", prompt: "" });
  });

  it.for([["Scoping"], ["Backlog"], ["Done"], [null]] as const)("is not on a watch whose issue is %s", async ([issueStatus], { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => scoped({ issueStatus }) }), "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(mergeMain(v)).toBeEnabled());
    expect(actions(v).queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument();
  });

  it.for(["queued", "running", "waiting", "interrupted"] as const)("is not on a watch with a %s run", async (status, { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => scoped({ runs: [run({ kind: "scoping", status })] }) }), "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(mergeMain(v)).toBeDisabled());
    expect(actions(v).queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument();
  });

  it("is not on a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => scoped({ doneAt: "2026-10-21T12:00:00.000Z" }) }), "/wt/watches/w1");
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument();
  });

  it("is disabled while Merge main starts a run, and disables Merge main while it starts one", async ({ signal }) => {
    const user = setupUser(signal);
    const devButton = () => within(form(v)).getByRole("button");
    let endMerge: (r: Run) => void = () => {};
    let failDev: (e: Error) => void = () => {};
    const client = fakeClient({
      getWatch: async () => scoped(),
      createRun: () => new Promise<Run>((resolve) => (endMerge = resolve)),
      startWatchRun: () => new Promise<Run>((_, reject) => (failDev = reject)),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await actions(v).findByRole("form", { name: "Start dev run" });
    await user.click(devButton());
    expect(devButton()).toHaveTextContent("Starting…");
    expect(mergeMain(v)).toBeDisabled();
    failDev(new ApiRequestError(409, { error: "issue WT-12 already has a queued run" }));
    await waitFor(() => expect(mergeMain(v)).toBeEnabled());
    await user.click(mergeMain(v));
    expect(devButton()).toBeDisabled();
    expect(devButton()).toHaveTextContent("Start dev run");
    endMerge(run({ id: "r2", kind: "merge", status: "queued" }));
    await waitFor(() => expect(actions(v).queryByRole("form", { name: "Start dev run" })).not.toBeInTheDocument());
  });
});

describe("merge main", () => {
  const mergeMain = (v: View) => actions(v).getByRole("button", { name: /^Merge main/ });
  const handOff = (v: View) => actions(v).getByRole("button", { name: /^Hand off/ });
  const ended = run({ kind: "dev", status: "done" });

  it("starts a merge run in the watch, and disables the run buttons while the run is queued", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => run({ id: "r2", kind: "merge", status: "queued" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(mergeMain(v)).toBeEnabled());
    await user.click(mergeMain(v));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "merge" });
    await waitFor(() => expect(mergeMain(v)).toBeDisabled());
    expect(handOff(v)).toBeDisabled();
    await openRuns(user, v);
    expect(v.getByRole("article", { name: "WT-12 merge" })).toBeVisible();
  });

  it.for(["queued", "running", "waiting", "interrupted"] as const)("is disabled while a run of the watch is %s", async (status, { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => withRuns(run({ status })) }), "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(mergeMain(v)).toBeDisabled());
    expect(mergeMain(v)).toHaveAccessibleDescription("A run of the watch is queued, running, waiting or interrupted.");
  });

  it("shows the error of the merge when the API refuses the run", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => {
        throw new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(mergeMain(v)).toBeEnabled());
    await user.click(mergeMain(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not start the merge");
    expect(mergeMain(v)).toBeEnabled();
  });

  it("is not on a watch without an issue, or a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const noIssue = fakeClient({ getWatch: async () => ({ ...withRuns(ended), issue: null }) });
    const first = renderApp(noIssue, "/wt/watches/w1");
    let v = within(first.container);
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("button", { name: /^Merge main/ })).not.toBeInTheDocument();
    first.unmount();
    v = view(fakeClient({ getWatch: async () => ({ ...withRuns(ended), doneAt: "2026-10-21T12:00:00.000Z" }) }), "/wt/watches/w1");
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("button", { name: /^Merge main/ })).not.toBeInTheDocument();
  });
});

describe("full handoff", () => {
  const box = (v: View) => actions(v).getByRole("checkbox", { name: "Full handoff" });
  const ended = run({ kind: "dev", status: "done" });

  it("sets the flag of the watch through the route, and shows the value that the API gives back", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      setFullHandoff: async (_id, { fullHandoff }) => watch({ fullHandoff }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).not.toBeChecked());
    expect(box(v)).toHaveAccessibleDescription(
      "Each next handoff run gets the full proof and the full review, with no Jev call.",
    );
    // A sighted user sees the hint too: it is not in a visually hidden element.
    const hint = actions(v).getByText(/^Each next handoff run gets/);
    expect(hint.closest(".visually-hidden")).toBeNull();
    expect(hint).toHaveClass("full-handoff-hint");
    await user.click(box(v));
    expect(client.watches.setFullHandoff).toHaveBeenCalledWith("w1", { fullHandoff: true });
    await waitFor(() => expect(box(v)).toBeChecked());
    await user.click(box(v));
    expect(client.watches.setFullHandoff).toHaveBeenLastCalledWith("w1", { fullHandoff: false });
    await waitFor(() => expect(box(v)).not.toBeChecked());
  });

  it("keeps the old value and shows the error when the API refuses", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      setFullHandoff: async () => {
        throw new ApiRequestError(404, { error: "watch not found" });
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(box(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent(/^Could not set Full handoff: watch not found$/);
    expect(box(v)).not.toBeChecked();
  });

  it("shows the value that the API gives back, not the value of the click", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      setFullHandoff: async () => watch({ fullHandoff: false }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(box(v));
    expect(client.watches.setFullHandoff).toHaveBeenCalledWith("w1", { fullHandoff: true });
    await waitFor(() => expect(box(v)).not.toHaveAttribute("aria-disabled"));
    expect(box(v)).not.toBeChecked();
  });

  it("disables the run buttons while the write of the box is in flight", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      setFullHandoff: () => new Promise<never>(() => {}),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(box(v));
    expect(box(v)).toHaveAttribute("aria-disabled", "true");
    for (const name of [/^Hand off/, /^Merge main/, /^Answer review/])
      expect(actions(v).getByRole("button", { name })).toBeDisabled();
  });

  it("keeps the focus on the box during its own write, and sends no second write on a second click or Space", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      setFullHandoff: () => new Promise<never>(() => {}),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(box(v));
    expect(box(v)).toBeEnabled();
    expect(box(v)).toHaveFocus();
    expect(box(v)).toHaveAttribute("aria-disabled", "true");
    await user.click(box(v));
    await user.keyboard(" ");
    expect(client.watches.setFullHandoff).toHaveBeenCalledTimes(1);
    expect(box(v)).not.toBeChecked();
  });

  it("disables the box while the start of a run is in flight", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: () => new Promise<never>(() => {}),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(actions(v).getByRole("button", { name: /^Hand off/ }));
    expect(box(v)).toBeDisabled();
  });

  it("disables Run again while the write of the box is in flight", async ({ signal }) => {
    const user = setupUser(signal);
    const failed = run({ kind: "handoff", prompt: "Hand it off", status: "failed" });
    const client = fakeClient({
      getWatch: async () => ({ ...withRuns(failed), messageWaits: true, answerWaits: false, latestRunUnstarted: true }),
      setFullHandoff: () => new Promise<never>(() => {}),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    const again = await actions(v).findByRole("button", { name: "Run again" });
    await waitFor(() => expect(box(v)).toBeEnabled());
    await user.click(box(v));
    expect(again).toBeDisabled();
  });
});

describe("handoff shape", () => {
  it("shows the shape on the handoff run in the Runs tab", async ({ signal }) => {
    const user = setupUser(signal);
    const handoffShape = {
      proof: "shots" as const,
      proofReason: "user" as const,
      review: "full" as const,
      reviewReason: "user" as const,
      model: null,
      pOutput: null,
      pLight: null,
      outputThreshold: null,
      lightThreshold: null,
      skimMaxLines: null,
      reviewPaths: null,
      maxRounds: 2,
      codeLines: null,
      testLines: null,
    };
    const v = view(fakeClient({ getWatch: async () => withRuns(run({ kind: "handoff", status: "done", handoffShape })) }), "/wt/watches/w1");
    await openRuns(user, v);
    const row = await v.findByRole("article", { name: "WT-12 handoff" });
    expect(row).toHaveTextContent("Proof shots, Full handoff on the watch");
    expect(row).toHaveTextContent("Review full, Full handoff on the watch");
  });

  it("shows a skim review with the reason size (WT-825)", async ({ signal }) => {
    const user = setupUser(signal);
    const handoffShape = {
      proof: "output" as const,
      proofReason: "jev" as const,
      review: "skim" as const,
      reviewReason: "size" as const,
      model: "jev-latest@1.14.0",
      pOutput: 0.9,
      pLight: 0.56,
      outputThreshold: 0.8,
      lightThreshold: 0.8,
      skimMaxLines: 50,
      reviewPaths: [],
      maxRounds: 2,
      codeLines: 40,
      testLines: 120,
    };
    const v = view(fakeClient({ getWatch: async () => withRuns(run({ kind: "handoff", status: "done", handoffShape })) }), "/wt/watches/w1");
    await openRuns(user, v);
    const row = await v.findByRole("article", { name: "WT-12 handoff" });
    expect(row).toHaveTextContent("Proof output, Jev was sure, 90% that output proof is enough");
    expect(row).toHaveTextContent("Review skim, small PR, 40 code lines (120 test lines), at most 50, 56% that light review is enough");
  });

  it("links the range of a handoff run to the compare view of the PR of the watch (WT-895)", async ({ signal }) => {
    const user = setupUser(signal);
    const from = "a".repeat(40);
    const to = "b".repeat(40);
    const handoffShape = {
      proof: "shots" as const,
      proofReason: "no-jev" as const,
      review: "full" as const,
      reviewReason: "no-jev" as const,
      model: null,
      pOutput: null,
      pLight: null,
      outputThreshold: null,
      lightThreshold: null,
      skimMaxLines: null,
      reviewPaths: null,
      maxRounds: 2,
      codeLines: null,
      testLines: null,
      range: { from, to, commits: [to], files: ["a.ts"] },
    };
    // A handoff run opens no PR: its prUrl is null, and only the watch has the PR.
    const pr = "https://github.com/buzdyk/watchtower/pull/9";
    const v = view(
      fakeClient({ getWatch: async () => ({ ...withRuns(run({ kind: "handoff", status: "done", prUrl: null, handoffShape })), prUrl: pr }) }),
      "/wt/watches/w1",
    );
    await openRuns(user, v);
    const row = await v.findByRole("article", { name: "WT-12 handoff" });
    expect(within(row).getByRole("link", { name: "aaaaaaa..bbbbbbb" })).toHaveAttribute(
      "href",
      `https://github.com/buzdyk/watchtower/compare/${from}..${to}`,
    );
  });
});

describe("answer review", () => {
  const answer = (v: View) => actions(v).getByRole("button", { name: /^Answer review/ });
  const handOff = (v: View) => actions(v).getByRole("button", { name: /^Hand off/ });
  const ended = run({ kind: "dev", status: "done" });

  it("starts an answer run in the watch, and disables the run buttons while the run is queued", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => run({ id: "r2", kind: "answer", status: "queued" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(answer(v)).toBeEnabled());
    await user.click(answer(v));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "answer" });
    await waitFor(() => expect(answer(v)).toBeDisabled());
    expect(handOff(v)).toBeDisabled();
    await openRuns(user, v);
    expect(v.getByRole("article", { name: "WT-12 answer" })).toBeVisible();
  });

  it.for(["queued", "running", "waiting", "interrupted"] as const)("is disabled while a run of the watch is %s", async (status, { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => withRuns(run({ status })) }), "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(answer(v)).toBeDisabled());
    expect(answer(v)).toHaveAccessibleDescription("A run of the watch is queued, running, waiting or interrupted.");
  });

  it("shows the error of the answer when the API refuses the run", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => {
        throw new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(answer(v)).toBeEnabled());
    await user.click(answer(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not start the answer");
    expect(answer(v)).toBeEnabled();
  });

  it("is not on a watch without an issue", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => ({ ...withRuns(ended), issue: null }) }), "/wt/watches/w1");
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("button", { name: /^Answer review/ })).not.toBeInTheDocument();
  });
});

describe("hand off", () => {
  const handOff = (v: View) => actions(v).getByRole("button", { name: /^Hand off/ });
  const ended = run({ kind: "dev", status: "done" });

  it("starts a handoff run in the watch, and disables the button while the run is queued", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => run({ id: "r2", kind: "handoff", status: "queued" }),
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(handOff(v)).toBeEnabled());
    await user.click(handOff(v));
    expect(client.runs.create).toHaveBeenCalledWith({ watchId: "w1", kind: "handoff" });
    await waitFor(() => expect(handOff(v)).toBeDisabled());
    await openRuns(user, v);
    expect(within(v.getByRole("list", { name: "Runs" })).getAllByRole("article").map((a) => a.getAttribute("aria-label"))).toEqual([
      "WT-12 handoff",
      "WT-12 dev",
    ]);
  });

  it.for(["queued", "running", "waiting", "interrupted"] as const)("is disabled while a run of the watch is %s", async (status, { signal }) => {
    const user = setupUser(signal);
    const v = view(fakeClient({ getWatch: async () => withRuns(run({ status })) }), "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(handOff(v)).toBeDisabled());
    expect(handOff(v)).toHaveAccessibleDescription("A run of the watch is queued, running, waiting or interrupted.");
  });

  it("shows the error when the API refuses the run", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      getWatch: async () => withRuns(ended),
      createRun: async () => {
        throw new ApiRequestError(409, { error: "the watch already has a queued, running, waiting or interrupted run" });
      },
    });
    const v = view(client, "/wt/watches/w1");
    await openActions(user, v);
    await waitFor(() => expect(handOff(v)).toBeEnabled());
    await user.click(handOff(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not start the handoff");
    expect(handOff(v)).toBeEnabled();
  });

  it("does not show the error of a failed handoff again after Mark done and Resume", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(ended),
        createRun: async () => Promise.reject(new Error("busy")),
        doneWatch: async () => watch({ doneAt: "2026-10-21T12:00:00.000Z" }),
        reopenWatch: async () => watch({ doneAt: null }),
      }),
      "/watches/w1",
    );
    await openActions(user, v);
    await waitFor(() => expect(handOff(v)).toBeEnabled());
    await user.click(handOff(v));
    expect(await actions(v).findByRole("alert")).toHaveTextContent("Could not start the handoff: busy");
    await waitFor(() => expect(actions(v).getByRole("button", { name: /^Mark done/ })).toBeEnabled());
    await user.click(actions(v).getByRole("button", { name: /^Mark done/ }));
    await user.click(actions(v).getByRole("button", { name: "Confirm" }));
    await user.click(await actions(v).findByRole("button", { name: "Resume" }));

    await waitFor(() => expect(handOff(v)).toBeEnabled());
    expect(actions(v).queryByText(/Could not start the handoff/)).not.toBeInTheDocument();
  });

  it("is not on a watch without an issue, or a done watch", async ({ signal }) => {
    const user = setupUser(signal);
    const noIssue = fakeClient({ getWatch: async () => ({ ...withRuns(ended), issue: null }) });
    const first = renderApp(noIssue, "/wt/watches/w1");
    let v = within(first.container);
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("button", { name: /^Hand off/ })).not.toBeInTheDocument();
    first.unmount();
    v = view(fakeClient({ getWatch: async () => ({ ...withRuns(ended), doneAt: "2026-10-21T12:00:00.000Z" }) }), "/wt/watches/w1");
    await openActions(user, v);
    // The watch has loaded.
    await v.findByRole("log", { name: "Messages", hidden: true });
    expect(actions(v).queryByRole("button", { name: /^Hand off/ })).not.toBeInTheDocument();
  });
});

// A chat takes no issue (ADR 0037): no watch page has a form that links an issue.
