import { act, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ask, chatWithRuns, extraction } from "../test/fixtures.ts";
import { fakeClient, setupUser, view } from "../test/render.tsx";

// Chat on an extraction or an ask starts a chat about the item (WT-875).

const started = (over: { extractionId?: string; askId?: string }) => {
  const chat = chatWithRuns({ id: "c7", extractionId: over.extractionId ?? null, askId: over.askId ?? null });
  const { runs: [run], ...rest } = chat;
  return { chat: { id: rest.id, team: rest.team, startedBy: rest.startedBy, createdAt: rest.createdAt, closedAt: rest.closedAt, extractionId: rest.extractionId, askId: rest.askId }, run: run! };
};

describe("Chat on an ask", () => {
  it("has Dismiss, Chat and Done in that order on an open ask", async () => {
    const v = view(fakeClient({ allAsks: async () => [ask()] }), "/inbox/asks");
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Chat", "Done"]);
  });

  it("starts a chat with Chat and goes to its page, which links back to the watch of the ask", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      allAsks: async () => [ask()],
      chatAsk: async () => started({ askId: "k1" }),
      getChat: async () => chatWithRuns({ id: "c7", askId: "k1" }),
    });
    const v = view(client, "/inbox/asks");
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    expect(client.asks.chat).toHaveBeenCalledWith("k1");
    expect(await v.findByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    const link = await v.findByRole("link", { name: "Merge PR #12" });
    expect(link).toHaveAttribute("href", "/watches/w1");
    expect(link.closest("p")).toHaveTextContent(/^About the ask Merge PR #12$/);
    expect(client.chats.get).toHaveBeenCalledWith("c7");
    await act(async () => {});
  });

  it("shows Open chat and no Chat for an ask with a chat, also when it is done", async () => {
    const v = view(
      fakeClient({ allAsks: async () => [ask({ startedChatId: "c7" })], asks: async () => [ask({ id: "k2", title: "Closed", status: "done", startedChatId: "c8" })] }),
      "/inbox/asks",
    );
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Done"]);
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/chats/c7");
  });
});

describe("Chat on an extraction", () => {
  it("shows Chat on an unfiled extraction, also while filing, and not on a filed one", async () => {
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", title: "Unfiled" }),
          extraction({ id: "e2", title: "Filing", filing: true }),
          extraction({ id: "e3", title: "Filed", status: "filed", issue: "WT-9", decidedAt: "2026-10-20T11:00:00.000Z" }),
        ],
      }),
      "/inbox/extractions",
    );
    const unfiled = await v.findByRole("article", { name: "Unfiled" });
    expect(within(unfiled).getByRole("button", { name: "Chat" })).toHaveClass("secondary");
    expect(within(v.getByRole("article", { name: "Filing" })).getAllByRole("button").map((b) => b.textContent)).toEqual(["Chat"]);
  });

  it("starts a chat with Chat and goes to its page, which links back to the watch of the extraction", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      allExtractions: async () => [extraction()],
      chatExtraction: async () => started({ extractionId: "e1" }),
      getChat: async () => chatWithRuns({ id: "c7", extractionId: "e1" }),
    });
    const v = view(client, "/inbox/extractions");
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    expect(client.extractions.chat).toHaveBeenCalledWith("e1");
    expect(await v.findByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    const link = await v.findByRole("link", { name: "Retry the Linear sync" });
    expect(link).toHaveAttribute("href", "/watches/w1");
    expect(link.closest("p")).toHaveTextContent(/^About the extraction Retry the Linear sync$/);
    expect(client.extractions.get).toHaveBeenCalledWith("e1");
    await act(async () => {});
  });

  it("shows Open chat and no Chat for an extraction with a chat, on each status", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        allExtractions: async () => [
          extraction({ id: "e1", title: "Unfiled", startedChatId: "c7" }),
          extraction({ id: "e2", title: "Dropped", status: "dropped", startedChatId: "c8", decidedAt: "2026-10-20T11:00:00.000Z" }),
        ],
      }),
      "/inbox/extractions",
    );
    const unfiled = await v.findByRole("article", { name: "Unfiled" });
    expect(within(unfiled).queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
    expect(within(unfiled).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/chats/c7");
    await user.click(v.getByRole("tab", { name: "Processed" }));
    const dropped = await v.findByRole("article", { name: "Dropped" });
    expect(within(dropped).queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
    expect(within(dropped).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/chats/c8");
  });

  it("links the chat page of an extraction of a chat to that chat", async () => {
    const client = fakeClient({
      getChat: async () => chatWithRuns({ id: "c7", extractionId: "e1" }),
      allExtractions: async () => [extraction({ watchId: null, chatId: "c1" })],
    });
    const v = view(client, "/chats/c7");
    const about = await v.findByText(/^About the extraction/);
    expect(await within(about).findByRole("link", { name: "Retry the Linear sync" })).toHaveAttribute("href", "/chats/c1");
  });
});
