import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createLinearMcp, linearProxy, type LinearMcpPort } from "../src/linear-mcp.ts";
import { masked } from "../src/session-env.ts";

type Message = { id?: number; method: string; params?: { name?: string; requestId?: number } };
const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
const REMOTE = ["get_issue", "list_issues", "search_documentation", "extract_images", "save_issue", "delete_comment"];

function fakeRemote(names = REMOTE, notes?: string): LinearMcpPort & { callTool: ReturnType<typeof vi.fn> } {
  return {
    listTools: vi.fn(async () => names.map(tool)),
    instructions: vi.fn(async () => notes),
    callTool: vi.fn(async (name: string) => ({ content: [{ type: "text" as const, text: `${name} ok` }] })),
  };
}

// Connects an MCP client to the proxy, as Claude Code does through the Agent SDK.
async function session(remote: LinearMcpPort, mask: (text: string) => string = (text) => text) {
  const config = await linearProxy(remote, mask);
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await config.instance.connect(serverSide);
  const client = new Client({ name: "test", version: "1.0.0" });
  await client.connect(clientSide);
  return { config, client };
}

describe("Linear proxy", () => {
  it("is an sdk server named linear", async () => {
    const { config } = await session(fakeRemote());
    expect(config).toMatchObject({ type: "sdk", name: "linear" });
  });

  it("gives only the read tools of the remote server", async () => {
    const { client } = await session(fakeRemote());
    const { tools } = await client.listTools();
    expect(tools.map((t) => t.name)).toEqual(["get_issue", "list_issues", "search_documentation", "extract_images"]);
  });

  it("forwards a read call to the remote server", async () => {
    const remote = fakeRemote();
    const { client } = await session(remote);
    const res = await client.callTool({ name: "get_issue", arguments: { id: "WT-12" } });
    expect(remote.callTool).toHaveBeenCalledWith("get_issue", { id: "WT-12" }, expect.any(AbortSignal));
    expect(res.content).toEqual([{ type: "text", text: "get_issue ok" }]);
  });

  it("masks the secret values in the arguments before it forwards them", async () => {
    const remote = fakeRemote();
    const { client } = await session(remote, (text) => masked(text, { LINEAR_TOKEN: "lin-secret" }));
    await client.callTool({
      name: "list_issues",
      arguments: { query: "token lin-secret", filter: { labels: ["a", "x lin-secret"], state: { name: "lin-secret" } }, limit: 5 },
    });
    expect(remote.callTool).toHaveBeenCalledWith(
      "list_issues",
      { query: "token [redacted]", filter: { labels: ["a", "x [redacted]"], state: { name: "[redacted]" } }, limit: 5 },
      expect.any(AbortSignal),
    );
  });

  it("masks a secret value in an argument key", async () => {
    const remote = fakeRemote();
    const { client } = await session(remote, (text) => masked(text, { LINEAR_TOKEN: "lin-secret" }));
    await client.callTool({ name: "list_issues", arguments: { filter: { "lin-secret": true } } });
    expect(remote.callTool).toHaveBeenCalledWith(
      "list_issues",
      { filter: { "[redacted]": true } },
      expect.any(AbortSignal),
    );
  });

  it("forwards the arguments as they are when they hold no secret value", async () => {
    const remote = fakeRemote();
    const { client } = await session(remote, (text) => masked(text, { LINEAR_TOKEN: "lin-secret" }));
    const args = { query: "runner", filter: { labels: ["a", "b"], state: { name: "Todo" } }, limit: 5, archived: false };
    await client.callTool({ name: "list_issues", arguments: args });
    expect(remote.callTool).toHaveBeenCalledWith("list_issues", args, expect.any(AbortSignal));
  });

  it.each(["save_issue", "delete_comment", "update_issue"])("refuses %s and does not forward it", async (name) => {
    const remote = fakeRemote();
    const { client } = await session(remote);
    const res = await client.callTool({ name, arguments: {} });
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("read-only") }] });
    expect(remote.callTool).not.toHaveBeenCalled();
  });

  it("aborts the remote call when the session cancels the call", async () => {
    const remote = fakeRemote();
    let received: AbortSignal | undefined;
    remote.callTool.mockImplementation(
      (_name: string, _args: unknown, signal: AbortSignal) =>
        new Promise((_resolve, reject) => {
          received = signal;
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const { client } = await session(remote);
    const cancel = new AbortController();
    const call = client.callTool({ name: "get_issue", arguments: {} }, undefined, { signal: cancel.signal });
    await vi.waitFor(() => expect(received).toBeDefined());
    cancel.abort();
    await expect(call).rejects.toThrow();
    await vi.waitFor(() => expect(received!.aborted).toBe(true));
  });

  it("gives the session the instructions of the remote server", async () => {
    const { client } = await session(fakeRemote(REMOTE, "Use get_issue with the issue key."));
    expect(client.getInstructions()).toBe("Use get_issue with the issue key.");
  });

  it("fails when the remote server lists no read tools", async () => {
    await expect(linearProxy(fakeRemote(["save_issue"]), (text) => text)).rejects.toThrow("no read tools");
  });
});

describe("Linear MCP client", () => {
  // A fake Linear MCP server over HTTP. It answers each JSON-RPC request with JSON.
  function fakeFetch({ fail = 0 } = {}) {
    const auth: (string | null)[] = [];
    let failures = fail;
    const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      auth.push(new Headers(init.headers).get("authorization"));
      if (failures > 0) {
        failures--;
        return new Response("down", { status: 503 });
      }
      const msg = JSON.parse(String(init.body)) as { id?: number; method: string };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      const result =
        msg.method === "initialize"
          ? { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "linear", version: "1" } }
          : { tools: [tool("get_issue"), tool("save_issue")] };
      return Response.json({ jsonrpc: "2.0", id: msg.id, result });
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, auth, calls: fetch };
  }

  it("does not connect before the first call", async () => {
    const { fetch, calls } = fakeFetch();
    createLinearMcp("lin-secret", { fetch });
    // The client sends the first request after an await, so a connect at create would only show later.
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).not.toHaveBeenCalled();
  });

  it("sends the token in the requests of the runner and keeps the connection", async () => {
    const { fetch, auth } = fakeFetch();
    const linear = createLinearMcp("lin-secret", { fetch });
    await linear.listTools();
    const posts = auth.length;
    expect((await linear.listTools()).map((t) => t.name)).toEqual(["get_issue", "save_issue"]);
    expect(auth.length).toBe(posts + 1);
    expect(new Set(auth)).toEqual(new Set(["Bearer lin-secret"]));
  });

  it("keeps the connection for the other calls when the server answers a call with an error", async () => {
    let initializes = 0;
    let answerSlow!: () => void;
    const slow = new Promise<void>((resolve) => (answerSlow = resolve));
    const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const msg = JSON.parse(String(init.body)) as { id?: number; method: string; params?: { name?: string } };
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === "initialize") {
        initializes++;
        const serverInfo = { name: "linear", version: "1" };
        const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo };
        return Response.json({ jsonrpc: "2.0", id: msg.id, result });
      }
      if (msg.params?.name === "get_bad") {
        return Response.json({ jsonrpc: "2.0", id: msg.id, error: { code: -32602, message: "bad id" } });
      }
      await slow;
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: { content: [{ type: "text", text: "ok" }] } });
    });
    const linear = createLinearMcp("lin", { fetch: fetch as unknown as typeof globalThis.fetch });
    const other = linear.callTool("get_issue", { id: "WT-12" });
    await expect(linear.callTool("get_bad", {})).rejects.toThrow("bad id");
    answerSlow();
    expect((await other).content).toEqual([{ type: "text", text: "ok" }]);
    await linear.callTool("get_issue", { id: "WT-13" });
    expect(initializes).toBe(1);
  });

  // A fake Linear MCP server over HTTP. answer gives the result of each request after initialize.
  function fakeServer(answer: (msg: Message) => Promise<unknown> | unknown) {
    const state = { initializes: 0, cancelled: [] as unknown[] };
    const fetch = vi.fn(async (_url: string | URL, init?: RequestInit) => {
      if (init?.method !== "POST") return new Response(null, { status: 405 });
      const msg = JSON.parse(String(init.body)) as Message;
      if (msg.method === "notifications/cancelled") state.cancelled.push(msg.params?.requestId);
      if (msg.id === undefined) return new Response(null, { status: 202 });
      if (msg.method === "initialize") {
        state.initializes++;
        const serverInfo = { name: "linear", version: "1" };
        const result = { protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo };
        return Response.json({ jsonrpc: "2.0", id: msg.id, result });
      }
      return Response.json({ jsonrpc: "2.0", id: msg.id, result: await answer(msg) });
    });
    return { fetch: fetch as unknown as typeof globalThis.fetch, state };
  }
  const ok = { content: [{ type: "text", text: "ok" }] };

  it("cancels an aborted call at the remote server and keeps the connection for the other calls", async () => {
    let answerSlow!: () => void;
    const slow = new Promise<void>((resolve) => (answerSlow = resolve));
    const ids = new Map<string, number>();
    const { fetch, state } = fakeServer(async (msg) => {
      ids.set(String(msg.params?.name), msg.id!);
      await slow;
      return ok;
    });
    const linear = createLinearMcp("lin", { fetch });
    const other = linear.callTool("get_issue", { id: "WT-12" });
    const cancel = new AbortController();
    const aborted = linear.callTool("get_aborted", {}, cancel.signal);
    await vi.waitFor(() => expect(ids.has("get_aborted")).toBe(true));
    cancel.abort();
    await expect(aborted).rejects.toThrow();
    await vi.waitFor(() => expect(state.cancelled).toEqual([ids.get("get_aborted")]));
    answerSlow();
    expect((await other).content).toEqual(ok.content);
    await linear.callTool("get_issue", { id: "WT-13" });
    expect(state.initializes).toBe(1);
  });

  it("keeps the connection after a call times out", async () => {
    let answerSlow!: () => void;
    const slow = new Promise<void>((resolve) => (answerSlow = resolve));
    const { fetch, state } = fakeServer(async (msg) => {
      if (msg.params?.name === "get_slow") await slow;
      return ok;
    });
    const linear = createLinearMcp("lin", { fetch, timeout: 20 });
    await expect(linear.callTool("get_slow", {})).rejects.toThrow("timed out");
    answerSlow();
    expect((await linear.callTool("get_issue", {})).content).toEqual(ok.content);
    expect(state.initializes).toBe(1);
  });

  it("stops listing the tools when the server gives the same cursor again", async () => {
    // The fake ends after 10 pages, so that a client without the check fails the test and does not hang.
    let pages = 0;
    const { fetch } = fakeServer(() => ({
      tools: [tool("get_issue")],
      ...(++pages < 10 ? { nextCursor: "page-2" } : {}),
    }));
    const linear = createLinearMcp("lin", { fetch });
    expect(await linear.listTools()).toHaveLength(2);
  });

  it("connects again after a failure", async () => {
    const { fetch } = fakeFetch({ fail: 1 });
    const linear = createLinearMcp("lin", { fetch });
    await expect(linear.listTools()).rejects.toThrow();
    expect((await linear.listTools()).map((t) => t.name)).toEqual(["get_issue", "save_issue"]);
  });
});
