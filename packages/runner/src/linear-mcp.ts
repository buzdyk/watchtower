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
import { maskStrings } from "./session-env.ts";

// The Linear MCP server, as the runner sees it. The runner holds the token, and the agent of a run never gets it.
export type LinearMcpPort = {
  listTools: () => Promise<Tool[]>;
  // The notes of the server for the model. Undefined when the server gives none.
  instructions: () => Promise<string | undefined>;
  // When the signal aborts, the client cancels the call at the remote server.
  callTool: (name: string, args: Record<string, unknown> | undefined, signal?: AbortSignal) => Promise<CallToolResult>;
};

export const LINEAR_MCP_URL = "https://mcp.linear.app/mcp";

// Connects on the first call and keeps the connection for the next runs.
// After a failure of the connection, the next call connects again.
export function createLinearMcp(
  token: string,
  { url = LINEAR_MCP_URL, fetch, timeout }: { url?: string; fetch?: typeof globalThis.fetch; timeout?: number } = {},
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
        // A server that gives the same cursor again would make the loop go on without end.
        const cursors = new Set<string>();
        let cursor: string | undefined;
        do {
          const page = await client.listTools(cursor ? { cursor } : undefined);
          tools.push(...page.tools);
          cursor = page.nextCursor;
          if (cursor && cursors.has(cursor)) break;
          if (cursor) cursors.add(cursor);
        } while (cursor);
        return tools;
      }),
    instructions: () => withClient(async (client) => client.getInstructions()),
    callTool: (name, args, signal) =>
      withClient(
        async (client) =>
          (await client.callTool({ name, arguments: args }, undefined, {
            ...(signal ? { signal } : {}),
            ...(timeout ? { timeout } : {}),
          })) as CallToolResult,
      ),
  };
}

// An in-process MCP server for one run. It forwards the Linear read tools to the remote server.
// An http server config goes to Claude Code as a CLI argument, so its token would show in the process list.
// The remote tools have JSON schemas, so the proxy sets the list and call handlers on the low-level server.
// It masks the secret values in the arguments of the agent, keys included, before it sends them to Linear.
// Throws when the remote server cannot list its tools or lists no read tools.
export async function linearProxy(
  remote: LinearMcpPort,
  mask: (text: string) => string,
): Promise<McpSdkServerConfigWithInstance> {
  const reads = (await remote.listTools()).filter((t) => isLinearRead(t.name));
  if (!reads.length) throw new Error("The Linear MCP server lists no read tools.");
  const names = new Set(reads.map((t) => t.name));
  // The agent of the run gets the notes of Linear for its tools.
  const instructions = await remote.instructions();
  const instance = new McpServer(
    { name: LINEAR_SERVER, version: "1.0.0" },
    { capabilities: { tools: {} }, ...(instructions ? { instructions } : {}) },
  );
  instance.server.setRequestHandler(ListToolsRequestSchema, () => ({ tools: reads }));
  instance.server.setRequestHandler(CallToolRequestSchema, async ({ params }, extra) => {
    if (!names.has(params.name)) {
      return refusal(`Linear ${params.name} is blocked: Linear is read-only in a run.`);
    }
    try {
      return await remote.callTool(params.name, maskStrings(params.arguments, mask), extra.signal);
    } catch (err) {
      return refusal(`Linear ${params.name} failed: ${err instanceof Error ? err.message : err}`);
    }
  });
  return { type: "sdk", name: LINEAR_SERVER, instance };
}

// All the runs use the same connection, and closing it fails the calls of the other runs.
// A JSON-RPC error from the server, or a check in the client, does not break the connection.
// A timeout or an abort of one call (RequestTimeout) also does not break it.
function broken(err: unknown): boolean {
  if (!(err instanceof McpError)) return true;
  return err.code === ErrorCode.ConnectionClosed;
}

function refusal(text: string): CallToolResult {
  return { isError: true, content: [{ type: "text", text }] };
}
