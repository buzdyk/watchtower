import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it, vi } from "vitest";
import { createLinearMcp, linearProxy, type LinearMcpPort } from "../src/linear-mcp.ts";

const tool = (name: string) => ({ name, inputSchema: { type: "object" as const } });
const REMOTE = ["get_issue", "list_issues", "search_documentation", "extract_images", "save_issue", "delete_comment"];

function fakeRemote(names = REMOTE): LinearMcpPort & { callTool: ReturnType<typeof vi.fn> } {
  return {
    listTools: vi.fn(async () => names.map(tool)),
    callTool: vi.fn(async (name: string) => ({ content: [{ type: "text" as const, text: `${name} ok` }] })),
  };
}

// Connects an MCP client to the proxy, as Claude Code does through the Agent SDK.
async function session(remote: LinearMcpPort) {
  const config = await linearProxy(remote);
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
    expect(remote.callTool).toHaveBeenCalledWith("get_issue", { id: "WT-12" });
    expect(res.content).toEqual([{ type: "text", text: "get_issue ok" }]);
  });

  it.each(["save_issue", "delete_comment", "update_issue"])("refuses %s and does not forward it", async (name) => {
    const remote = fakeRemote();
    const { client } = await session(remote);
    const res = await client.callTool({ name, arguments: {} });
    expect(res).toMatchObject({ isError: true, content: [{ text: expect.stringContaining("read-only") }] });
    expect(remote.callTool).not.toHaveBeenCalled();
  });

  it("fails when the remote server lists no read tools", async () => {
    await expect(linearProxy(fakeRemote(["save_issue"]))).rejects.toThrow("no read tools");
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

  it("does not connect before the first call", () => {
    const { fetch, calls } = fakeFetch();
    createLinearMcp("lin-secret", { fetch });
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

  it("connects again after a failure", async () => {
    const { fetch } = fakeFetch({ fail: 1 });
    const linear = createLinearMcp("lin", { fetch });
    await expect(linear.listTools()).rejects.toThrow();
    expect((await linear.listTools()).map((t) => t.name)).toEqual(["get_issue", "save_issue"]);
  });
});
