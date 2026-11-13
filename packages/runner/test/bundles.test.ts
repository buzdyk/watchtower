import { createClient, RunKind } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear } from "./fakes.ts";

// A run cannot write a bundle or set the bundle of a team (ADR 0034): the runner port has only the reads of the
// bundles, and no MCP tool of a run writes one.
describe("bundles in the runner", () => {
  it("the runner client has only the reads of the bundles: each of them sends a GET", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createClient({ baseUrl: "http://api.test", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(Object.keys(client.bundles).sort()).toEqual(["list", "version", "versions"]);
    expect(Object.keys(client.teams)).toEqual(["bundle"]);
    // @ts-expect-error The runner client has no bundle write.
    expect(client.bundles.write).toBeUndefined();
    // @ts-expect-error The runner client has no create of a bundle.
    expect(client.bundles.create).toBeUndefined();
    // @ts-expect-error The runner client does not set the bundle of a team.
    expect(client.teams.setBundle).toBeUndefined();
    await Promise.allSettled([client.bundles.list(), client.bundles.versions("wt"), client.bundles.version("wt", 1), client.teams.bundle("WT")]);
    const calls = fetch.mock.calls as unknown as [string, RequestInit][];
    expect(calls.map(([url, init]) => `${init.method} ${url}`)).toEqual([
      "GET http://api.test/bundles",
      "GET http://api.test/bundles/wt/versions",
      "GET http://api.test/bundles/wt/versions/1",
      "GET http://api.test/teams/WT/bundle",
    ]);
  });

  it("no tool of a run session of any kind writes a bundle or sets the bundle of a team", () => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const github = fakeGitHub();
    const work = { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12" }, linear, github, base: async () => "main" };
    const handoffs = [undefined, { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }, { prUrl: "https://github.com/buzdyk/watchtower/pull/9", merge: true }, { prUrl: "https://github.com/buzdyk/watchtower/pull/9", answer: true }];
    const names = new Set<string>();
    for (const kind of [null, ...RunKind.options]) {
      for (const handoff of handoffs) {
        for (const issue of ["WT-12", null]) {
          const toolset = createToolset({
            client,
            runId: "run1",
            watchId: "w1",
            issue,
            readsLinear: true,
            linear,
            work,
            handoff,
            secrets: { GH_TOKEN: "secret" },
            scoping: { turn: "t1", linear },
            kind,
            test: { client, pr: 1, repo: "buzdyk/watchtower", github, cwd: "/repo" },
            search: async () => "",
          } as Parameters<typeof createToolset>[0]);
          for (const tool of toolset.tools) names.add(tool.name);
        }
      }
    }
    // The toolsets above give each tool of the runner.
    expect(names).toContain("open_pr");
    expect(names).toContain("save_draft");
    expect(names).toContain("save_replies");
    expect([...names].filter((name) => /bundle|instruction|skill/i.test(name))).toEqual([]);
  });
});
