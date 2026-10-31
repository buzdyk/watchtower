import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ApiRequestError, type ReplyRound, type ReplyRoundStatus, type Run } from "@watchtower/contract";
import { describe, expect, it } from "vitest";
import { reply, replyRound, run, watch } from "../test/fixtures.ts";
import { fakeClient, renderApp } from "../test/render.tsx";

const answerRun = (over: Partial<Run> = {}) => run({ kind: "answer", status: "done", ...over });
const withRuns = (...runs: Run[]) => ({
  ...watch(),
  messageWaits: false,
  answerWaits: false,
  latestRunUnstarted: false,
  issueStatus: null as string | null,
  suggestions: [],
  runs,
});

// The watch w1 with the answer run r1 and the round, in the Runs tab.
async function show(round: ReplyRound, more: Parameters<typeof fakeClient>[0] = {}, runs: Run[] = [answerRun()]) {
  const client = fakeClient({ getWatch: async () => withRuns(...runs), replyRounds: async () => [round], ...more });
  renderApp(client, "/watches/w1");
  await userEvent.click(await screen.findByRole("tab", { name: "Runs" }));
  const panel = await screen.findByRole("region", { name: /^Replies/ });
  return { client, panel: within(panel) };
}

describe("replies panel", () => {
  it("shows each reply with its thread, triage and text under the answer run", async () => {
    const { panel } = await show(replyRound());
    const card = panel.getByRole("article", { name: "Reply B1 src/a.ts" });
    expect(within(card).getByText("fix")).toBeInTheDocument();
    expect(within(card).getByText("Fixed in abc1234.")).toBeInTheDocument();
    expect(within(card).getByText("resolves the thread")).toBeInTheDocument();
    expect(panel.getByText("draft")).toBeInTheDocument();
  });

  it.each(["draft", "failed"] as const)("edits, drops and sends a round in %s", async (status) => {
    const user = userEvent.setup();
    const { client, panel } = await show(replyRound({ status, error: status === "failed" ? "gh api failed: HTTP 502" : null }), {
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
    await user.click(panel.getByRole("button", { name: "Send" }));
    expect(client.replyRounds.send).toHaveBeenCalledWith("rr1");
    expect(await panel.findByText("sending")).toBeInTheDocument();
    expect(panel.queryByRole("button", { name: "Send" })).not.toBeInTheDocument();
  });

  it("drops a reply and undoes the drop; Send is disabled when each reply is dropped", async () => {
    const user = userEvent.setup();
    const { client, panel } = await show(replyRound(), { updateReply: async (id, input) => reply({ id, ...input }) });
    await user.click(panel.getByRole("button", { name: "Drop" }));
    expect(client.replies.update).toHaveBeenCalledWith("rp1", { dropped: true });
    expect(await panel.findByRole("button", { name: "Undo drop" })).toBeInTheDocument();
    expect(panel.getByText("dropped")).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    await user.click(panel.getByRole("button", { name: "Undo drop" }));
    expect(client.replies.update).toHaveBeenLastCalledWith("rp1", { dropped: false });
    await waitFor(() => expect(panel.getByRole("button", { name: "Send" })).toBeEnabled());
  });

  it("has no edit or drop on a posted reply of a failed round", async () => {
    const posted = reply({ id: "rp1", postedAt: "2026-10-20T10:20:00.000Z" });
    const left = reply({ id: "rp2", threadId: "PRRT_2", label: "B2", body: "On purpose.", resolve: false });
    const { panel } = await show(replyRound({ status: "failed", error: "x", replies: [posted, left] }));
    const postedCard = within(panel.getByRole("article", { name: "Reply B1 src/a.ts" }));
    expect(postedCard.getByText("posted")).toBeInTheDocument();
    expect(postedCard.queryByRole("button")).not.toBeInTheDocument();
    const leftCard = within(panel.getByRole("article", { name: "Reply B2 src/a.ts" }));
    expect(leftCard.getByRole("button", { name: "Edit" })).toBeInTheDocument();
    expect(panel.getByRole("button", { name: "Send" })).toBeEnabled();
  });

  it("disables Send while a run of the watch is active", async () => {
    const { panel } = await show(replyRound(), {}, [answerRun(), run({ id: "r2", kind: "handoff", status: "running" })]);
    expect(panel.getByRole("button", { name: "Send" })).toBeDisabled();
    expect(panel.getByText("A run of the watch is active. Send after it ends.")).toBeInTheDocument();
  });

  it.each<ReplyRoundStatus>(["sending", "sent", "superseded"])("shows a round in %s read-only, with its status", async (status) => {
    const { panel } = await show(replyRound({ status }));
    expect(panel.getByText(status)).toBeInTheDocument();
    expect(panel.queryByRole("button")).not.toBeInTheDocument();
  });

  it("shows the PR number next to a reply on a thread of another PR", async () => {
    const other = reply({ id: "rp2", threadId: "PRRT_2", label: "B2", path: "src/b.ts", pr: 7 });
    const { panel } = await show(replyRound({ replies: [reply(), other] }));
    expect(within(panel.getByRole("article", { name: "Reply B2 src/b.ts" })).getByText("PR #7")).toBeInTheDocument();
    expect(within(panel.getByRole("article", { name: "Reply B1 src/a.ts" })).queryByText(/PR #/)).not.toBeInTheDocument();
  });

  it("shows the error of a refused Send", async () => {
    const user = userEvent.setup();
    const { panel } = await show(replyRound(), {
      sendReplyRound: async () => {
        throw new ApiRequestError(400, { error: "No reply to send." });
      },
    });
    await user.click(panel.getByRole("button", { name: "Send" }));
    expect(await panel.findByRole("alert")).toHaveTextContent("Could not send the replies: No reply to send.");
  });
});
