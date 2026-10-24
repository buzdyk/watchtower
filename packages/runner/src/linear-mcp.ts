import type { McpSdkServerConfigWithInstance } from "@anthropic-ai/claude-agent-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  CallToolRequestSchema,
  ErrorCode,
  ListToolsRequestSchema,
  McpError,
  type CallToolResult,
  type Tool,
} from "@modelcontextprotocol/sdk/types.js";
import { isLinearRead, LINEAR_SERVER } from "./gate.ts";

// The Linear MCP server, as the runner sees it. The runner holds the token, and a session never gets it.
export type LinearMcpPort = {
  listTools: () => Promise<Tool[]>;
  callTool: (name: string, args: Record<string, unknown> | undefined) => Promise<CallToolResult>;
};

const LINEAR_MCP_URL = "https://mcp.linear.app/mcp";

// Connects on the first call and keeps the connection for the next sessions.
// After a failure of the connection, the next call connects again.
export function createLinearMcp(
  token: string,
  { url = LINEAR_MCP_URL, fetch }: { url?: string; fetch?: typeof globalThis.fetch } = {},
): LinearMcpPort {
  let connection: Promise<Client> | undefined;

  function connect(): Promise<Client> {
    connection ??= (async () => {
      const client = new Client({ name: "watchtower-runner", version: "1.0.0" });
      const transport = new StreamableHTTPClientTransport(new URL(url), {
        requestInit: { headers: { Authorization: `Bearer ${token}` } },
        ...(fetch ? { fetch } : {}),
      });
      await client.connect(transport);
      return client;
    })();
    return connection;
  }

  function drop(current: Promise<Client>): void {
    if (connection === current) connection = undefined;
    current.then((client) => client.close()).catch(() => {});
  }

  async function withClient<T>(task: (client: Client) => Promise<T>): Promise<T> {
    const current = connect();
    let client: Client;
    try {
      client = await current;
    } catch (err) {
      drop(current);
      throw err;
    }
    try {
      return await task(client);
    } catch (err) {
      if (broken(err)) drop(current);
      throw err;
    }
  }

  return {
    listTools: () =>
      withClient(async (client) => {
        const tools: Tool[] = [];
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          tools.push(...page.tools);
          cursor = page.nextCursor;
        } while (cursor);
        return tools;
      }),
    callTool: (name, args) =>
      withClient(async (client) => (await client.callTool({ name, arguments: args })) as CallToolResult),
  };
}

// An in-process MCP server for one session that forwards the Linear read tools to the remote server.
// The Agent SDK sends the config of an http server to Claude Code as a CLI argument, so its headers
// would show in the process list. An sdk server stays in the runner process, and the token with it.
// The remote tools have JSON schemas, and McpServer.registerTool takes zod schemas. So the proxy sets
// the list and call handlers on the low-level server.
// Throws when the remote server cannot list its tools or lists no read tools.
export async function linearProxy(remote: LinearMcpPort): Promise<McpSdkServerConfigWithInstance> {
  const reads = (await remote.listTools()).filter((t) => isLinearRead(t.name));
  if (!reads.length) throw new Error("The Linear MCP server lists no read tools.");
  const names = new Set(reads.map((t) => t.name));
  const instance = new McpServer({ name: LINEAR_SERVER, version: "1.0.0" }, { capabilities: { tools: {} } });
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: reads }));
  instance.server.setRequestHandler(CallToolRequestSchema, async ({ params }) => {
    if (!names.has(params.name)) {
      return refusal(`Linear ${params.name} is blocked: Linear is read-only in a session.`);
    }
    try {
      return await remote.callTool(params.name, params.arguments);
    } catch (err) {
      return refusal(`Linear ${params.name} failed: ${err instanceof Error ? err.message : err}`);
    }
  });
  return { type: "sdk", name: LINEAR_SERVER, instance };
}

// All the sessions use the same connection, and closing it fails the calls of the other sessions.
// A JSON-RPC error from the server, or a check in the client, does not break the connection.
function broken(err: unknown): boolean {
  if (!(err instanceof McpError)) return true;
  return err.code === ErrorCode.ConnectionClosed || err.code === ErrorCode.RequestTimeout;
}

function refusal(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}
