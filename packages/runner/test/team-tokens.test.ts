import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";

// A run cannot make or revoke a team token, or delete a team (ADR 0033): the runner client has only the list, and no
// source file of the runner refers to the token writer or the team writer.
describe("the team tokens in the runner", () => {
  it("the runner client has only the list under teamTokens: it sends a GET", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify([]), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createClient({ baseUrl: "http://api.test", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(Object.keys(client.teamTokens)).toEqual(["list"]);
    // @ts-expect-error The runner client has no make of a team token.
    expect(client.teamTokens.create).toBeUndefined();
    // @ts-expect-error The runner client has no revoke of a team token.
    expect(client.teamTokens.revoke).toBeUndefined();
    await client.teamTokens.list();
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual(["GET http://api.test/team-tokens"]);
  });

  // A tool with any name could call the writer, so no source file of the runner refers to it.
  it("no file under packages/runner/src refers to createTokenWriter or createTeamWriter", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => /createTokenWriter/.test(readFileSync(file, "utf8")))).toEqual([]);
    expect(files.filter((file) => /createTeamWriter/.test(readFileSync(file, "utf8")))).toEqual([]);
  });
});
