import { describe, expect, it, vi } from "vitest";
import type { JevPort } from "../src/jev.ts";
import { createRunner } from "../src/runner.ts";
import { createWebSearch } from "../src/search.ts";
import { fakeClient, fakeGitHub, fakeLinear, fakeQuery, fakeWorktrees, issue, result, TEST_LEASE, memoryBundleFs, fakeProcesses } from "./fakes.ts";

// The search of the runner makes real GETs, so a test of the runner cannot fetch a page. This file watches the
// factory instead: the runner gives it the deps of the runner.
vi.mock("../src/search.ts", async (importOriginal) => {
  const actual = await importOriginal<typeof import("../src/search.ts")>();
  return { ...actual, createWebSearch: vi.fn(actual.createWebSearch) };
});

describe("the search of the runner", () => {
  it("gets the Jev of the runner, so the fetched pages get an injection score", () => {
    const { client } = fakeClient();
    const q = fakeQuery(async function* () {
      yield result();
    });
    const jev: JevPort = { routing: vi.fn(), extraction: vi.fn(), handoff: vi.fn(), injection: vi.fn() };
    const log = vi.fn();
    const env = { PATH: "/bin" };
    createRunner({
      processes: fakeProcesses(),
      team: "WT",
      bundleFs: memoryBundleFs(),
      lease: TEST_LEASE,
      client,
      query: q.query,
      toolset: q.toolset,
      linear: fakeLinear(issue()),
      github: fakeGitHub(),
      worktrees: fakeWorktrees(),
      env,
      log,
      jev,
    });
    // The client of the team of the runner (teamClient), with the calls of the fake client.
    expect(createWebSearch).toHaveBeenCalledWith({ query: q.query, client: expect.objectContaining({ asks: client.asks }), env, log, jev });
  });
});
