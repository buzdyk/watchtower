import { act, render, within } from "@testing-library/react";
import { useEffect, useState } from "react";
import { MemoryRouter } from "react-router";
import { ApiRequestError, type ScopingDraft } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { ClientProvider } from "../client.tsx";
import { mockOverflow } from "../test/a11y.ts";
import { draft, draftDoc, question } from "../test/fixtures.ts";
import { fakeClient, InTeam, setupUser } from "../test/render.tsx";
import { DraftPanel, type DraftView } from "./Draft.tsx";

// The Draft tab, its loads and its failed mark are in WatchPage.test.tsx. The panel gets the draft and its open questions
// as DraftTab loads them, and keeps the draft that a publish gives back.
function Harness({ view }: { view: DraftView }) {
  const [shown, setShown] = useState(view);
  useEffect(() => setShown(view), [view]);
  return <DraftPanel view={shown} onChange={(d) => setShown((s) => s && { ...s, draft: d })} />;
}

function show(d: ScopingDraft, questions: ReturnType<typeof question>[] = [], more: Parameters<typeof fakeClient>[0] = {}) {
  const client = fakeClient(more);
  const tree = (next: ScopingDraft) => (
    <ClientProvider client={client}>
      <MemoryRouter>
        <InTeam>
          <Harness view={{ draft: next, questions }} />
        </InTeam>
      </MemoryRouter>
    </ClientProvider>
  );
  const r = render(tree(d));
  return { client, v: within(r.container), rerender: (next: ScopingDraft) => r.rerender(tree(next)) };
}

const epic = draft({
  members: [
    { key: "WT-12", updatedAt: "2026-10-20T09:00:00.000Z", textHash: null },
    { key: "WT-13", updatedAt: "2026-10-20T09:00:00.000Z", textHash: null },
  ],
  docs: [
    draftDoc({ ref: "WT-12", title: "Store the runs", previous: "## What\nStore runs.", markdown: "## What\nStore the runs." }),
    draftDoc({
      ref: "new-retry",
      action: "create",
      title: "Retry the sync",
      markdown: "## What\nRetry.",
      blockedBy: ["WT-12"],
      problems: ['The spec has no "## Scope" section.'],
      linearUpdatedAt: null,
    }),
    draftDoc({ ref: "WT-13", action: "cancel", title: "Old child", markdown: "", linearUpdatedAt: null }),
  ],
});
// The draft without the problems of new-retry.
const ready = draft({ ...epic, docs: epic.docs.map((d) => ({ ...d, problems: [] })) });
const publishButton = (v: ReturnType<typeof show>["v"]) => v.findByRole("button", { name: /Scoping complete|Publishing/ });

describe("DraftPanel", () => {
  it("shows an open question of the issue from an earlier run", () => {
    const { v } = show(epic, [question({ id: "q0", runId: "r0", question: "Which queue holds the retries?" })]);
    expect(within(v.getByRole("region", { name: "Open questions" })).getByRole("listitem")).toHaveTextContent("Which queue holds the retries?");
  });

  it("names each section by its heading only", () => {
    const { v } = show(epic, [question()]);
    for (const name of ["Open questions", "Parent", "Children"]) {
      const region = v.getByRole("region", { name });
      expect(region).not.toHaveAttribute("aria-label");
      expect(within(region).getByRole("heading", { level: 2 }).id).toBe(region.getAttribute("aria-labelledby"));
      expect(within(region).queryByRole("list", { name })).toBeNull();
    }
  });

  it.for([
    ["sums up the publish: the counts of updated, created and canceled docs", draft({ ...ready, docs: [...ready.docs, draftDoc({ ref: "WT-14", title: "Another" })] }), "2 updated, 1 created, 1 canceled"],
    ["counts only the docs that no earlier publish moved", draft({ ...ready, docs: ready.docs.map((d) => (d.ref === "WT-12" ? d : { ...d, publishedAt: "2026-10-20T10:00:00.000Z" })) }), "1 updated, 0 created, 0 canceled"],
  ] as const)("%s", async ([, d, counts]) => {
    const { v } = show(d);
    expect(await publishButton(v)).toHaveAccessibleDescription(`Scoping complete publishes the epic to Linear: ${counts}. Then Linear holds the epic.`);
  });

  it("shows why an out-of-date draft cannot publish, with no Scoping complete", () => {
    const outdated = "a dev run on WT-12 started after the scoping run";
    const { v } = show(draft({ ...ready, outdated, publishFailure: null }));
    expect(v.getByText(`This draft is not published, and it cannot be: ${outdated}. A new scoping run on WT-12 writes a new draft.`)).toBeInTheDocument();
    expect(v.getByText("out of date")).toBeInTheDocument();
    expect(v.queryByText("in progress")).not.toBeInTheDocument();
    expect(v.queryByRole("button", { name: /Scoping complete/ })).not.toBeInTheDocument();
    // The docs still show.
    expect(v.getByRole("region", { name: "Parent" })).toBeInTheDocument();
  });

  it.for([
    ["a doc has problems and a question is open", epic, [question()], "fix the problems of new-retry; answer 1 open question."],
    ["a question is open", ready, [question(), question({ id: "q2" })], "answer 2 open questions."],
    ["the draft has no spec of the root", draft({ ...ready, docs: ready.docs.filter((d) => d.ref !== "WT-12") }), [], "ask the agent for the spec of WT-12."],
  ] as const)("disables Scoping complete with the reasons while %s", async ([, d, questions, reason], { signal }) => {
    const user = setupUser(signal);
    const { client, v } = show(d, [...questions]);
    const button = await publishButton(v);
    expect(button).toBeDisabled();
    expect(button).toHaveAccessibleDescription(expect.stringContaining(`Scoping complete waits: ${reason}`));
    await user.click(button);
    expect(client.drafts.complete).not.toHaveBeenCalled();
  });

  it("publishes the draft on a click of the enabled button, then shows that the runner publishes", async ({ signal }) => {
    const user = setupUser(signal);
    const { client, v } = show(ready, [], { completeDraft: async () => ({ ...ready, publishing: true }) });
    const button = await publishButton(v);
    expect(button).toBeEnabled();
    expect(button).not.toHaveAccessibleDescription(expect.stringContaining("waits"));
    await user.click(button);
    expect(client.drafts.complete).toHaveBeenCalledWith("WT-12");
    expect(await publishButton(v)).toHaveTextContent("Publishing…");
    expect(await publishButton(v)).toBeDisabled();
    expect(v.getByText("The runner publishes the epic to Linear.")).toHaveAttribute("role", "status");
  });

  it("shows the error of a refused publish with the refs and their problems, and drops it when a load shows a publish that waits", async ({ signal }) => {
    const user = setupUser(signal);
    const { v, rerender } = show(ready, [], {
      completeDraft: () =>
        Promise.reject(new ApiRequestError(409, { error: "fix the problems of WT-12", issues: [{ path: "WT-12", message: "The spec has no Done when section." }] })),
    });
    await user.click(await publishButton(v));
    expect(await v.findByRole("alert")).toHaveTextContent("Could not publish the draft: fix the problems of WT-12. WT-12: The spec has no Done when section.");
    rerender(draft({ ...ready, publishing: true }));
    expect(await publishButton(v)).toHaveTextContent("Publishing…");
    expect(v.queryByRole("alert")).toBeNull();
  });

  it("shows the issues that changed in Linear, and the step and the error of a failed publish", async () => {
    const { v, rerender } = show(draft({ ...ready, publishFailure: { step: "check", ref: null, error: "x", changed: ["WT-13", "WT-14"] } }));
    expect(
      v.getByText("The publish wrote nothing: WT-13 and WT-14 changed in Linear after the run read the epic. The agent reads the changes with your next message."),
    ).toBeVisible();
    rerender(draft({ ...ready, publishFailure: { step: "check", ref: null, error: "WT-12 has an open question.", changed: [] } }));
    expect(v.getByText("The publish wrote nothing: WT-12 has an open question.")).toBeVisible();
    rerender(draft({ ...ready, publishFailure: { step: "relate", ref: "new-retry", error: "Linear is down.", changed: [] } }));
    expect(
      v.getByText("The publish stopped at step 3, set the blockers of new-retry: Linear is down. Scoping complete goes on from that step."),
    ).toBeVisible();
    expect(await publishButton(v)).toBeEnabled();
  });

  it("reads out the failure of a publish that a load shows", () => {
    const { v, rerender } = show(draft({ ...ready, publishing: true }));
    expect(v.getByRole("status")).toHaveTextContent("The runner publishes the epic to Linear.");
    rerender(draft({ ...ready, publishFailure: { step: "write", ref: "WT-12", error: "Linear is down.", changed: [] } }));
    expect(v.getByRole("status")).toHaveTextContent("The publish stopped at step 2, write the description of WT-12: Linear is down.");
  });

  it("says scoping done when the draft is published, with no Scoping complete button", () => {
    const { v } = show(draft({ ...ready, completedAt: "2026-10-20T11:00:00.000Z" }));
    expect(v.getByText("scoping done")).toBeVisible();
    expect(v.queryByText("complete")).toBeNull();
    expect(v.queryByRole("button", { name: /Scoping complete|Publishing/ })).toBeNull();
  });

  it("says that the issue has no draft yet", () => {
    const r = render(<DraftPanel view={null} />);
    expect(within(r.container).getByText("No draft yet. A scoping run on the issue writes it.")).toBeVisible();
  });

  it("shows the diff from previous to markdown, and the markdown of a new doc rendered", () => {
    const { v } = show(epic);
    const parent = v.getByRole("region", { name: "Parent" });
    const diff = within(parent).getByRole("figure", { name: "Changes in the last turn" });
    expect(within(diff).getByText("Changes in the last turn")).toBeVisible();
    expect(within(diff).getByRole("deletion")).toHaveTextContent("- Store runs.");
    expect(within(diff).getByRole("insertion")).toHaveTextContent("+ Store the runs.");
    expect(diff).toHaveTextContent("## What");

    const created = v.getByRole("article", { name: "Retry the sync" });
    expect(within(created).queryByRole("figure")).toBeNull();
    // The headings of the spec start below the card title (h3).
    expect(within(created).getByRole("heading", { level: 4, name: "What" })).toBeVisible();
    expect(within(created).getByText("Retry.")).toBeVisible();
    expect(created.querySelector(".spec-markdown")).not.toHaveTextContent("##");
    // jsdom has no layout, so no box is wider than its content, and no box is a tab stop.
    expect(within(diff).queryByRole("group")).toBeNull();
    expect(document.querySelectorAll("pre.spec[tabindex]")).toHaveLength(0);
  });

  // .spec wraps its lines, so only a long word, for example a URL, makes the box scroll to the side.
  // A keyboard user can then focus the box of the diff, and scroll it.
  it("puts the box of the diff in the tab order only while the content is wider than the box", () => {
    const layout = mockOverflow({ scrollWidth: 300, clientWidth: 300 });
    try {
      const { v } = show(epic);
      const diff = within(v.getByRole("region", { name: "Parent" })).getByRole("figure", { name: "Changes in the last turn" });
      const box = diff.querySelector("pre.spec")!;
      const plain = () => {
        expect(box).not.toHaveAttribute("tabindex");
        expect(box).not.toHaveAttribute("role");
        expect(box).not.toHaveAttribute("aria-label");
      };
      plain();
      act(() => layout.resize({ scrollWidth: 600, clientWidth: 300 }));
      expect(within(diff).getByRole("group", { name: "Changes" })).toBe(box);
      expect(box).toHaveAttribute("tabindex", "0");
      act(() => layout.resize({ scrollWidth: 300, clientWidth: 300 }));
      plain();
    } finally {
      layout.restore();
    }
  });

  it("shows no diff when only a newline at the end changed", () => {
    const { v } = show(draft({ docs: [draftDoc({ previous: "## What\nStore the runs.\n", markdown: "## What\nStore the runs." })] }));
    const parent = v.getByRole("region", { name: "Parent" });
    expect(within(parent).queryByRole("figure")).toBeNull();
    expect(within(parent).getByRole("heading", { level: 4, name: "What" })).toBeVisible();
    expect(within(parent).getByText("Store the runs.")).toBeVisible();
  });
});
