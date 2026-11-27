import { createSdkMcpServer, type SdkMcpToolDefinition } from "@anthropic-ai/claude-agent-sdk";
import { OPS_TOOLS } from "./ops-tools.ts";

// The MCP server build of the runs and of the ops session (ADR 0036, Edit). A default hold path keeps a change to
// this file from an auto merge. The search session builds its own server in search.ts.

export const SERVER = "watchtower";
// The names of the tools of the ops agent, as the SDK gives them. The agent has no other tool.
export const OPS_TOOL_NAMES = OPS_TOOLS.map((t) => `mcp__${SERVER}__${t}`);
// A call of an ops tool can take as long as make up, or op_resolve with its test phase. The default MCP timeout of
// Claude Code must not cut it.
export const TOOL_TIMEOUT_MS = 90 * 60_000;

// The server of a run: the tools of its toolset.
export function runServer(tools: SdkMcpToolDefinition<any>[]) {
  return createSdkMcpServer({ name: SERVER, tools });
}

// The names of the tools of runServer, as the SDK gives them.
export function runToolNames(tools: SdkMcpToolDefinition<any>[]): string[] {
  return tools.map((t) => `mcp__${SERVER}__${t.name}`);
}

// The server of the ops session, with the timeout of an ops tool.
export function opsServer(tools: SdkMcpToolDefinition<any>[]) {
  return { ...createSdkMcpServer({ name: SERVER, tools }), timeout: TOOL_TIMEOUT_MS };
}
