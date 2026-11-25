import { act, within } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ask, chatWithRuns, extraction, run, watch } from "../test/fixtures.ts";
import { fakeClient, setupUser, view } from "../test/render.tsx";

// Chat on an extraction or an ask starts a chat about the item (WT-875).

const withRuns = () => ({ ...watch(), messageWaits: false, answerWaits: false, latestRunUnstarted: false, draftWaitRunId: null, issueStatus: null, suggestions: [], searches: [], usage: null, runs: [run()] });

// A promise that the test resolves.
function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((r) => (resolve = r));
  return { promise, resolve };
}

const started = (over: { extractionId?: string; askId?: string }) => {
  const chat = chatWithRuns({ id: "c7", extractionId: over.extractionId ?? null, askId: over.askId ?? null });
  const { runs: [run], ...rest } = chat;
  return { chat: { id: rest.id, team: rest.team, startedBy: rest.startedBy, startedVia: rest.startedVia, createdAt: rest.createdAt, closedAt: rest.closedAt, extractionId: rest.extractionId, askId: rest.askId }, run: run! };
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

  it("shows Open chat and no Chat for an ask with a chat", async () => {
    const v = view(fakeClient({ allAsks: async () => [ask({ startedChatId: "c7" })] }), "/inbox/asks");
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    expect(within(card).getAllByRole("button").map((b) => b.textContent)).toEqual(["Dismiss", "Done"]);
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/chats/c7");
  });

  it("shows Open chat and no Chat for a done ask with a chat, in the asks of the watch", async ({ signal }) => {
    const user = setupUser(signal);
    const v = view(
      fakeClient({
        getWatch: async () => withRuns(),
        asks: async () => [ask({ id: "k2", title: "Closed", status: "done", closedAt: "2026-10-20T11:00:00.000Z", startedChatId: "c8" })],
      }),
      "/watches/w1",
    );
    await user.click(await v.findByRole("tab", { name: /^Inbox/ }));
    const card = await v.findByRole("article", { name: "Closed" });
    expect(within(card).queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
    expect(within(card).getByRole("link", { name: "Open chat" })).toHaveAttribute("href", "/chats/c8");
  });

  it("stays on the page after the user goes to another page during Chat", async ({ signal }) => {
    const user = setupUser(signal);
    const answer = deferred<ReturnType<typeof started>>();
    const client = fakeClient({ allAsks: async () => [ask()], chatAsk: () => answer.promise });
    const v = view(client, "/inbox/asks");
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    await user.click(within(v.getByRole("complementary")).getByRole("link", { name: "Watch Tower, Dashboard" }));
    expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    await act(async () => answer.resolve(started({ askId: "k1" })));
    expect(v.queryByRole("heading", { level: 1, name: "Chat" })).not.toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("says that it could not start the chat when Chat fails, and stays on the card", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ allAsks: async () => [ask()], chatAsk: () => Promise.reject(new Error("team NS has no runner")) });
    const v = view(client, "/inbox/asks");
    const card = await v.findByRole("article", { name: "Merge PR #12" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(/^Could not start the chat: team NS has no runner$/);
    expect(within(card).getByRole("button", { name: "Chat" })).toBeEnabled();
    expect(v.queryByRole("heading", { level: 1, name: "Chat" })).not.toBeInTheDocument();
  });
  it("reads the ask of the chat page by its ID, not the list of the asks", async () => {
    const client = fakeClient({ getChat: async () => chatWithRuns({ id: "c7", askId: "k1" }), allAsks: async () => [ask()] });
    const v = view(client, "/chats/c7");
    const about = await v.findByText(/^About the ask/);
    expect(await within(about).findByRole("link", { name: "Merge PR #12" })).toHaveAttribute("href", "/watches/w1");
    expect(client.asks.get).toHaveBeenCalledWith("k1");
    // The nav reads the open asks for its count. The chat page reads no list of all the asks.
    expect(client.asks.list.mock.calls.filter(([params]) => params?.status !== "open")).toEqual([]);
  });
  it("says that the ask of the chat page could not load when its read fails", async () => {
    // allAsks has no k1, so the read of the ask gives 404.
    const client = fakeClient({ getChat: async () => chatWithRuns({ id: "c7", askId: "k1" }) });
    const v = view(client, "/chats/c7");
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent(/^About the ask: could not load it: /);
    // The failed read has the red style of the other errors, not the grey of the about line.
    expect(alert).toHaveClass("state-error");
    expect(client.asks.get).toHaveBeenCalledWith("k1");
  });
});

describe("Chat on an extraction", () => {
  it("shows Chat on an unfiled extraction, also while filing, and not on a filed one", async ({ signal }) => {
    const user = setupUser(signal);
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
    await user.click(v.getByRole("tab", { name: "Processed" }));
    const filed = await v.findByRole("article", { name: "Filed" });
    expect(within(filed).queryByRole("button", { name: "Chat" })).not.toBeInTheDocument();
  });

  it("stays on the page after the user goes to another page during Chat", async ({ signal }) => {
    const user = setupUser(signal);
    const answer = deferred<ReturnType<typeof started>>();
    const client = fakeClient({ allExtractions: async () => [extraction()], chatExtraction: () => answer.promise });
    const v = view(client, "/inbox/extractions");
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    await user.click(within(v.getByRole("complementary")).getByRole("link", { name: "Watch Tower, Dashboard" }));
    expect(await v.findByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
    await act(async () => answer.resolve(started({ extractionId: "e1" })));
    expect(v.queryByRole("heading", { level: 1, name: "Chat" })).not.toBeInTheDocument();
    expect(v.getByRole("heading", { level: 1, name: "Dashboard" })).toBeInTheDocument();
  });

  it("says that it could not start the chat when Chat fails, and stays on the card", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({ allExtractions: async () => [extraction()], chatExtraction: () => Promise.reject(new Error("team NS has no runner")) });
    const v = view(client, "/inbox/extractions");
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(/^Could not start the chat: team NS has no runner$/);
    expect(within(card).getByRole("button", { name: "Chat" })).toBeEnabled();
    expect(v.queryByRole("heading", { level: 1, name: "Chat" })).not.toBeInTheDocument();
  });

  it("removes the error of Chat when the user files the extraction after it", async ({ signal }) => {
    const user = setupUser(signal);
    const client = fakeClient({
      allExtractions: async () => [extraction()],
      chatExtraction: () => Promise.reject(new Error("team NS has no runner")),
      fileExtraction: async () => extraction({ filing: true, decidedBy: "user" }),
    });
    const v = view(client, "/inbox/extractions");
    const card = await v.findByRole("article", { name: "Retry the Linear sync" });
    await user.click(within(card).getByRole("button", { name: "Chat" }));
    expect(await within(card).findByRole("alert")).toHaveTextContent(/^Could not start the chat: /);
    await user.click(within(card).getByRole("button", { name: "File" }));
    await user.click(within(card).getByRole("button", { name: "File to Linear" }));
    expect(await within(card).findByText("filing")).toBeInTheDocument();
    expect(within(card).queryByRole("alert")).toBeNull();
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

  it("says that the extraction of the chat page could not load when its read fails", async () => {
    const client = fakeClient({
      getChat: async () => chatWithRuns({ id: "c7", extractionId: "e1" }),
      getExtraction: async () => Promise.reject(new Error("extraction not found")),
    });
    const v = view(client, "/chats/c7");
    const alert = await v.findByRole("alert");
    expect(alert).toHaveTextContent(/^About the extraction: could not load it: extraction not found$/);
    expect(alert).toHaveClass("state-error");
    expect(client.extractions.get).toHaveBeenCalledWith("e1");
  });
});
