import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createClient, OpsAction, RunKind } from "@watchtower/contract";
import { describe, expect, it, vi } from "vitest";
import { OPS_TOOLS } from "../src/ops-tools.ts";
import { searchTools, type SessionState } from "../src/search.ts";
import { OPS_TOOL_NAMES } from "../src/mcp-servers.ts";
import { createSamePrOfRepo } from "../src/same-pr.ts";
import { createToolset } from "../src/tools.ts";
import { fakeClient, fakeGitHub, fakeLinear, RUN_CREATED_AT, RUNNER_ID } from "./fakes.ts";
import { opsSetup } from "./ops-fakes.ts";

// A tool name that writes a bundle, sets the bundle of a team, or writes the settings of a team.
const bundleTool = (name: string) => /bundle|instruction|skill|setting|config/i.test(name);

// A run cannot write a bundle or set the bundle of a team (ADR 0034), and cannot write the settings of its team
// (ADR 0036): the runner port has only the reads, and no MCP tool of a run writes one. settings.test.ts checks the
// settings reads of the runner client.
describe("bundles and team settings in the runner", () => {
  it("the runner client has only the reads of the bundles: each of them sends a GET", async () => {
    const fetch = vi.fn(async () => new Response(JSON.stringify({}), { status: 200, headers: { "content-type": "application/json" } }));
    const client = createClient({ baseUrl: "http://api.test", fetch: fetch as unknown as typeof globalThis.fetch });
    expect(Object.keys(client.bundles).sort()).toEqual(["list", "version", "versions"]);
    expect(Object.keys(client.teams).filter((key) => key.startsWith("bundle"))).toEqual(["bundle"]);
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

  it("no tool of a run session of any kind writes a bundle, sets the bundle of a team or writes the settings of a team", () => {
    const { client } = fakeClient();
    const linear = fakeLinear();
    const github = fakeGitHub();
    const work = { run: { id: "run1", watchId: "w1", branch: "greg/wt-12", worktree: "/repo/.worktrees/wt-12", createdAt: RUN_CREATED_AT, runner: RUNNER_ID }, linear, github, base: async () => "main", samePrOfRepo: createSamePrOfRepo({ github, cwd: "/repo" }) };
    const handoffs = [undefined, { prUrl: "https://github.com/buzdyk/watchtower/pull/9" }, { prUrl: "https://github.com/buzdyk/watchtower/pull/9", merge: true }, { prUrl: "https://github.com/buzdyk/watchtower/pull/9", answer: true }];
    const names = new Set<string>();
    for (const kind of [null, ...RunKind.options]) {
      for (const handoff of handoffs) {
        for (const issue of ["WT-12", null]) {
          const toolset = createToolset({
            client,
            runId: "run1",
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
    // The toolsets above cover the tools of each kind: a tool of a dev, a scoping and an answer run.
    expect(names).toContain("open_pr");
    expect(names).toContain("save_draft");
    expect(names).toContain("save_replies");
    expect([...names].filter(bundleTool)).toEqual([]);
  });

  it("no tool of an ops session writes a bundle, sets the bundle of a team or writes the settings of a team", async () => {
    expect(OPS_TOOLS.filter(bundleTool)).toEqual([]);
    expect(OPS_TOOL_NAMES.filter(bundleTool)).toEqual([]);
    for (const action of OpsAction.options) {
      const { tools } = await opsSetup(action);
      // The supervisor allows only OPS_TOOLS, and the toolset gives exactly them.
      expect(tools.tools.map((t) => t.name).sort(), action).toEqual([...OPS_TOOLS].sort());
    }
  });

  it("no tool of a search session writes a bundle, sets the bundle of a team or writes the settings of a team", () => {
    const state: SessionState = {
      allowed: new Set(),
      queries: [],
      fetched: [],
      pages: [],
      results: [],
      titles: new Map(),
      webSearches: 0,
      fetches: 0,
      findings: null,
    };
    const tools = searchTools(state, {
      httpGet: async () => {
        throw new Error("no fetch");
      },
      lookup: async () => [],
      fetchTimeoutMs: 1,
      signal: new AbortController().signal,
    });
    const names = tools.map((t) => t.name);
    expect(names.sort()).toEqual(["fetch", "record_findings"]);
    expect(names.filter(bundleTool)).toEqual([]);
  });

  // The tests above check the names of the tools. A tool with another name could call a writer, so no source file
  // of the runner refers to the bundle writer of the contract. settings.test.ts checks the settings writer.
  it("no file under packages/runner/src refers to createBundleWriter", () => {
    const src = fileURLToPath(new URL("../src", import.meta.url));
    const files = readdirSync(src, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isFile())
      .map((entry) => join(entry.parentPath, entry.name));
    expect(files.length).toBeGreaterThan(0);
    expect(files.filter((file) => /createBundleWriter/.test(readFileSync(file, "utf8")))).toEqual([]);
  });
});
