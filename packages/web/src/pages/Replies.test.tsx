import { act, waitFor, within } from "@testing-library/react";
import { ApiRequestError, type ReplyRound, type ReplyRoundStatus, type Run } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { headingFaults } from "../test/a11y.ts";
import { reply, replyRound, run, watch } from "../test/fixtures.ts";
import { changes, fakeClient, setupUser, view } from "../test/render.tsx";
import { mockClipboard } from "../test/clipboard.ts";
import { expectSmallIcons } from "../test/iconLinks.ts";

const answerRun = (over: Partial<Run> = {}) => run({ kind: "answer", status: "done", ...over });
const withRuns = (...runs: Run[]) => ({
  ...watch(),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false,
  draftWaitRunId: null,
  issueStatus: null as string | null,
  suggestions: [], searches: [], usage: null,
  runs,
});

// The watch w1 with the answer run r1 and the round, in the Runs tab, and the user of the test.
async function show(signal: AbortSignal, round: ReplyRound, more: Parameters<typeof fakeClient>[0] = {}, runs: Run[] = [answerRun()]) {
  const user = setupUser(signal);
  const client = fakeClient({ getWatch: async () => withRuns(...runs), replyRounds: async () => [round], ...more });
  const v = view(client, "/watches/w1");
  await user.click(await v.findByRole("tab", { name: "Runs" }));
  const panel = await v.findByRole("region", { name: /^Replies/ });
  return { user, client, region: panel, panel: within(panel) };
}

describe("replies panel", () => {
  it("copies the full head SHA of the round, with the copy button outside the heading", async ({ signal }) => {
    const headSha = "0123456789abcdef0123456789abcdef01234567";
    const { user, region, panel } = await show(signal, replyRound({ headSha }));
    const writeText = mockClipboard();
    const heading = panel.getByRole("heading", { level: 2, name: /^Replies/ });
    expect(heading).toHaveTextContent("0123456");
    expect(within(heading).queryByRole("button")).not.toBeInTheDocument();
    expectSmallIcons(region);
    await user.click(panel.getByRole("button", { name: "Copy SHA" }));
    expect(writeText).toHaveBeenCalledWith(headSha);
  });

  it("shows each reply with its thread, triage and text under the answer run", async ({ signal }) => {
    const { region, panel } = await show(signal, replyRound(), {}, [answerRun(), run({ id: "r0", kind: "handoff", status: "done" })]);
    // The panel is in the item of the answer run r1, not in the item of the run r0.
    const item = region.closest("li")!;
    expect(within(item).getByRole("article", { name: "WT-12 answer" })).toBeInTheDocument();
    expect(within(item).queryByRole("article", { name: "WT-12 handoff" })).not.toBeInTheDocument();
    const card = panel.getByRole("article", { name: "Reply B1 src/a.ts" });
    expect(within(card).getByText("fix")).toBeInTheDocument();
    expect(within(card).getByText("Fixed in abc1234.")).toBeInTheDocument();
    expect(within(card).getByText("resolves the thread")).toBeInTheDocument();
    expect(panel.getByText("draft")).toBeInTheDocument();
  });

  it("keeps the replies above the rule of their run, and no rule between the run and its replies", async ({ signal }) => {
    const { region } = await show(signal, replyRound());
    const item = region.closest("li")!;
    expect(item).toHaveClass("run-item");
    expect(within(item).getByRole("article", { name: "WT-12 answer" })).toHaveClass("row");
  });

  it("puts the title of the panel right below the page title, and the headings of a reply below it, with no gap", async ({ signal }) => {
    const { panel } = await show(signal, replyRound({ replies: [reply({ body: "# Plan\n\nFixed in abc1234." })] }));
    expect(panel.getByRole("heading", { level: 2, name: /^Replies/ })).toBeInTheDocument();
    const card = panel.getByRole("article", { name: "Reply B1 src/a.ts" });
    expect(within(card).getByRole("heading", { level: 3, name: "Plan" })).toBeInTheDocument();
    expect(headingFaults(document.body)).toEqual([]);
  });

  it.for(["draft", "failed"] as const)("edits, drops and sends a round in %s", async (status, { signal }) => {
    const { user, client, panel } = await show(signal, replyRound({ status, error: status === "failed" ? "gh api failed: HTTP 502" : null }), {
      updateReply: async (id, input) => reply({ id, ...input }),
      sendReplyRound: async () => replyRound({ status: "sending" }),
    });
    if (status === "failed") expect(panel.getByText("gh api failed: HTTP 502")).toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Edit" }));
    const text = panel.getByRole("textbox", { name: "Reply text" });
    await user.clear(text);
    await user.type(text, "Fixed in def5678.");
    await user.click(panel.getByRole("button", { name: "Save" }));
    expect(client.replies.update).toHaveBeenCalledWith("rp1", { body: "Fixed in def5678." });
    expect(await panel.findByText("Fixed in def5678.")).toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Drop" }));
    expect(client.replies.update).toHaveBeenLastCalledWith("rp1", { dropped: true });
    await user.click(await panel.findByRole("button", { name: "Undo drop" }));
    expect(client.replies.update).toHaveBeenLastCalledWith("rp1", { dropped: false });
    await waitFor(() => expect(panel.getByRole("button", { name: "Send" })).toBeEnabled());
    await user.click(panel.getByRole("button", { name: "Send" }));
    expect(client.replyRounds.send).toHaveBeenCalledWith("rr1");
    expect(await panel.findByText("sending")).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("Send is disabled while a reply has an unsaved edit", async ({ signal }) => {
    const { user, client, panel } = await show(signal, replyRound(), { sendReplyRound: async () => replyRound({ status: "sending" }) });
    await user.click(panel.getByRole("button", { name: "Edit" }));
    await user.type(panel.getByRole("textbox", { name: "Reply text" }), " More.");
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(panel.getByText("Save or cancel each edit before Send.")).toBeInTheDocument();
    await user.click(panel.getByRole("button", { name: "Cancel" }));
    expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(client.replies.update).not.toHaveBeenCalled();
  });

  it("closes an open edit when the round goes to sending, and does not open it again when the send fails", async ({ signal }) => {
    let round = replyRound();
    const { user, panel } = await show(signal, round, { replyRounds: async () => [round] });
    await user.click(panel.getByRole("button", { name: "Edit" }));
    expect(panel.getByRole("textbox", { name: "Reply text" })).toBeInTheDocument();
    // A send from another tab: the round is in sending on the next load.
    round = replyRound({ status: "sending" });
    await act(async () => changes.change("reply_rounds"));
    expect(await panel.findByText("sending")).toBeInTheDocument();
    expect(panel.queryByRole("textbox")).not.toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Save" })).not.toBeInTheDocument();
    // The send fails: the round is open again, and the old edit does not come back.
    round = replyRound({ status: "failed", error: "The PR moved." });
    await act(async () => changes.change("reply_rounds"));
    expect(await panel.findByText("failed")).toBeInTheDocument();
    expect(panel.queryByRole("textbox")).not.toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("gives the focus back to the Edit button of the card after Save and after Cancel", async ({ signal }) => {
    const { user, panel } = await show(signal, replyRound(), { updateReply: async (id, input) => reply({ id, ...input }) });
    await user.click(panel.getByRole("button", { name: "Edit" }));
    await user.click(panel.getByRole("button", { name: "Cancel" }));
    expect(panel.getByRole("button", { name: "Edit" })).toHaveFocus();
    await user.click(panel.getByRole("button", { name: "Edit" }));
    await user.type(panel.getByRole("textbox", { name: "Reply text" }), " More.");
    await user.click(panel.getByRole("button", { name: "Save" }));
    await waitFor(() => expect(panel.getByRole("button", { name: "Edit" })).toHaveFocus());
  });

  it("moves the focus to the title of the panel after a send, and tells the status and the error in a status", async ({ signal }) => {
    const { user, region, panel } = await show(signal, replyRound(), {
      sendReplyRound: async () => replyRound({ status: "failed", error: "gh api failed: HTTP 502" }),
    });
    // The status of the copy button of the head SHA comes first.
    const status = () => panel.getAllByRole("status")[1];
    expect(status()).toHaveTextContent("The round is draft.");
    await user.click(panel.getByRole("button", { name: "Send" }));
    await waitFor(() => expect(region.querySelector("h2")).toHaveFocus());
    expect(status()).toHaveTextContent("The round is failed.gh api failed: HTTP 502");
  });

  it("drops a reply and undoes the drop; Send is disabled when each reply is dropped", async ({ signal }) => {
    const { user, client, panel } = await show(signal, replyRound(), { updateReply: async (id, input) => reply({ id, ...input }) });
    await user.click(panel.getByRole("button", { name: "Drop" }));
    expect(client.replies.update).toHaveBeenCalledWith("rp1", { dropped: true });
    expect(await panel.findByRole("button", { name: "Undo drop" })).toBeInTheDocument();
    expect(panel.getByText("dropped")).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.click(panel.getByRole("button", { name: "Undo drop" }));
    expect(client.replies.update).toHaveBeenLastCalledWith("rp1", { dropped: false });
    await waitFor(() => expect(panel.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("has no edit or drop on a posted reply of a failed round", async ({ signal }) => {
    const posted = reply({ id: "rp1", postedAt: "2026-10-20T10:20:00.000Z" });
    const left = reply({ id: "rp2", threadId: "PRRT_2", label: "B2", body: "On purpose.", resolve: false });
    const { panel } = await show(signal, replyRound({ status: "failed", error: "x", replies: [posted, left] }));
    const postedCard = within(panel.getByRole("article", { name: "Reply B1 src/a.ts" }));
    expect(postedCard.getByText("posted")).toBeInTheDocument();
    expect(postedCard.queryByRole("button")).not.toBeInTheDocument();
    const leftCard = within(panel.getByRole("article", { name: "Reply B2 src/a.ts" }));
    expect(leftCard.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("enables Send on a failed round whose only work left is the resolve of a posted reply", async ({ signal }) => {
    const posted = reply({ id: "rp1", resolve: true, postedAt: "2026-10-20T10:20:00.000Z" });
    const { panel } = await show(signal, replyRound({ status: "failed", error: "gh api failed: HTTP 502", replies: [posted] }));
    expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
    expect(panel.queryByText(/^No reply to send/)).not.toBeInTheDocument();
  });

  it("disables Send on a failed round whose only reply is posted with no resolve", async ({ signal }) => {
    const posted = reply({ id: "rp1", resolve: false, postedAt: "2026-10-20T10:20:00.000Z" });
    const { panel } = await show(signal, replyRound({ status: "failed", error: "GitHub said 502", replies: [posted] }));
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(panel.getByText("No reply to send: each reply is dropped, or posted with no resolve.")).toBeInTheDocument();
  });

  it("disables Send while a run of the watch is active", async ({ signal }) => {
    const { panel } = await show(signal, replyRound(), {}, [answerRun(), run({ id: "r2", kind: "handoff", status: "running" })]);
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(panel.getByText("A run of the watch is active. Send after it ends.")).toBeInTheDocument();
  });

  it.for<ReplyRoundStatus>(["sending", "sent", "superseded"])("shows a round in %s read-only, with its status", async (status, { signal }) => {
    const { panel } = await show(signal, replyRound({ status }));
    expect(panel.getByText(status)).toBeInTheDocument();
    // The only button is the copy button of the head SHA.
    expect(panel.getAllByRole("button").map((b) => b.getAttribute("aria-label"))).toEqual(["Copy SHA"]);
  });

  it("shows the PR number next to a reply on a thread of another PR", async ({ signal }) => {
    const other = reply({ id: "rp2", threadId: "PRRT_2", label: "B2", path: "src/b.ts", pr: 7 });
    const { panel } = await show(signal, replyRound({ replies: [reply(), other] }));
    expect(within(panel.getByRole("article", { name: "Reply B2 src/b.ts" })).getByText("PR #7")).toBeInTheDocument();
    expect(within(panel.getByRole("article", { name: "Reply B1 src/a.ts" })).queryByText(/PR #/)).not.toBeInTheDocument();
  });

  it("shows the error of a refused Send", async ({ signal }) => {
    const { user, panel } = await show(signal, replyRound(), {
      sendReplyRound: async () => {
        throw new ApiRequestError(400, { error: "No reply to send." });
      },
    });
    await user.click(panel.getByRole("button", { name: "Send" }));
    expect(await panel.findByRole("alert")).toHaveTextContent("Could not send the replies: No reply to send.");
  });

  it("shows each issue of a 400 of PATCH /replies/:id as path: message", async ({ signal }) => {
    const { user, panel } = await show(signal, replyRound(), {
      // The body of the 400 of readBody for an UpdateReply with a body and a dropped of the wrong type.
      updateReply: async () => {
        throw new ApiRequestError(400, {
          error: "validation failed",
          issues: [
            { path: "body", message: "Invalid input: expected string, received number" },
            { path: "dropped", message: "Invalid input: expected boolean, received string" },
          ],
        });
      },
    });
    await user.click(panel.getByRole("button", { name: "Drop" }));
    expect(await panel.findByRole("alert")).toHaveTextContent(
      "Could not change the reply: body: Invalid input: expected string, received number; dropped: Invalid input: expected boolean, received string",
    );
  });
});
