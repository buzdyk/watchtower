import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";

// A run cannot write the settings of its team (ADR 0036): the runner client has only the reads, and no source file of
// the runner refers to the settings writer. bundles.test.ts checks that no MCP tool of a run writes the settings.
describe("the team settings in the runner", () => {
  it("the runner client has only the reads of the team settings: each of them sends a GET", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createClient({ baseUrl: "http://api.test", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(Object.keys(client.teams).sort()).toEqual(["bundle", "health", "settings", "settingsVersion", "settingsVersions"]);
    // @ts-expect-error The runner client has no settings write.
    expect(client.teams.writeSettings).toBeUndefined();
    // No method of the runner client writes the settings: the write is only in createSettingsWriter.
    const methods = Object.values(client).flatMap((group) => (typeof group === "object" ? Object.keys(group) : []));
    expect(methods.filter((m) => /setting/i.test(m)).sort()).toEqual(["settings", "settingsVersion", "settingsVersions"]);
    await Promise.allSettled([client.teams.settings("WT"), client.teams.settingsVersions("WT"), client.teams.settingsVersion("WT", 1)]);
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      "GET http://api.test/teams/WT/settings",
      "GET http://api.test/teams/WT/settings/versions",
      "GET http://api.test/teams/WT/settings/versions/1",
    ]);
  });

  // A tool with any name could call the writer, so no source file of the runner refers to it.
  it("no file under packages/runner/src refers to createSettingsWriter", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => /createSettingsWriter/.test(readFileSync(file, "utf8")))).toEqual([]);
  });

  // ADR 0036, Edit: mcp-servers.ts builds the MCP servers of the runs and of the ops session, and a hold path keeps a
  // change to it from an auto merge. The search session builds its own server in search.ts, also a hold path.
  it("only mcp-servers.ts and search.ts under packages/runner/src refer to createSdkMcpServer", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    const builds = files.filter((file) => /createSdkMcpServer/.test(readFileSync(file, "utf8")));
    expect(builds.map((file) => file.slice(src.length + 1)).sort()).toEqual(["mcp-servers.ts", "search.ts"]);
  });
});
