import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { describe, expect, it, vi } from "vitest";
import { init, result, TEST_LEASE, type Script, fixedRepos } from "../fakes.ts";
import { setup } from "../runs-harness.ts";

// The runner of a team: the team, the repo, the contract version and the identity on the lease, the claim and the
// runner report (ADR 0033).
describe("the runner of a team", () => {
  const env = { GH_TOKEN: "gh-secret-123", LINEAR_TOKEN: "lin-secret", WATCHTOWER_TOKEN: "wt-secret", PATH: "/bin" };

  it("sends the team on the lease, the claim and the runner report, with the repo, the contract version, the host and the code", async () => {
    const identity = { host: "ns-devbox", code: { commit: null, digest: "d".repeat(64) } };
    const { fake, runner } = setup({ env, team: "NS", repos: fixedRepos("buzdyk/hapsland"), identity });
    const stop = new AbortController();
    const serving = runner.serve(stop.signal);
    await vi.waitFor(() => expect(fake.runs.claim).toHaveBeenCalled());
    stop.abort();
    await serving;
    await runner.stop();
    await runner.release();
    expect(fake.runner.lease).toHaveBeenCalledWith(TEST_LEASE, expect.objectContaining({ team: "NS" }));
    expect(fake.runs.claim).toHaveBeenCalledWith(expect.objectContaining({ team: "NS" }));
    expect(fake.wakeups.pending).toHaveBeenCalledWith({ team: "NS" });
    expect(fake.runner.report).toHaveBeenCalledWith(
      { claimStop: null, usageLimit: null, repo: "buzdyk/hapsland", contract: CONTRACT_VERSION, slots: { maxRuns: 5, active: 0, forced: 0, chats: 0 }, openPrs: { count: 0, limit: 4 }, targetRepo: { mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null }, linear: { key: "NS", problem: null, checkedAt: expect.any(String) }, ...identity, runner: TEST_LEASE.runner },
      { team: "NS" },
    );
    expect(fake.runner.release).toHaveBeenCalledWith({ runner: TEST_LEASE.runner }, expect.objectContaining({ team: "NS" }));
  });

  it("sends the new name of the repo in the runner report after a refresh gave it (WT-900)", async () => {
    const r = fixedRepos("buzdyk/watchtower");
    const { fake, runner } = setup({ env, repos: r });
    // Claims until a claim sends no report: the slots and the state of the claim do not change after that, so only
    // the new name can make the next report.
    let stable = -1;
    for (let i = 0; i < 5 && fake.runner.report.mock.calls.length !== stable; i++) {
      stable = fake.runner.report.mock.calls.length;
      await runner.claim();
      await runner.idle();
    }
    expect(fake.runner.report.mock.calls.length).toBe(stable);
    r.set("vibegarage/watchtower");
    await r.pass("test").read();
    await runner.claim();
    await runner.idle();
    const reports = fake.runner.report.mock.calls.slice(stable).map(([report]) => report);
    expect(reports).toEqual([expect.objectContaining({ repo: "vibegarage/watchtower" })]);
    expect(fake.runner.report.mock.calls[0]![0].repo).toBe("buzdyk/watchtower");
  });

  it("gives record_extraction the teams of GET /runners and its own team, and only its own team when the list fails", async () => {
    const descriptions: string[] = [];
    const script: Script = async function* ({ tools }) {
      descriptions.push(tools.tools.find((t) => t.name === "record_extraction")!.description);
      yield init("sdk-1");
      yield result();
    };
    const listed = setup({ env, team: "NS", script });
    // A team token gets only the team key of the other teams.
    listed.fake.runner.list.mockResolvedValue([
      { team: "AB" },
      { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null },
      { team: "WT" },
    ]);
    await listed.runner.claim();
    await listed.runner.idle();
    expect(descriptions.at(-1)).toContain("the Linear team (AB, NS, WT).");
    const lines: string[] = [];
    const failed = setup({ env, team: "NS", script, log: (l) => lines.push(l) });
    failed.fake.runner.list.mockRejectedValue(new Error("HTTP 503"));
    await failed.runner.claim();
    await failed.runner.idle();
    expect(descriptions.at(-1)).toContain("the Linear team (NS).");
    expect(lines).toContain("run run1: the runner cannot list the runners, so record_extraction takes only NS: Error: HTTP 503");
  });

  const NO_REPO = "repo: the runner cannot read the GitHub repo of the origin of WATCHTOWER_REPO";
  const UNTIL = ", so until a later read works the runner report has no repo";
  it.each([
    { name: "a readable repo of WT", team: "WT", repos: () => fixedRepos("buzdyk/watchtower"), want: [] },
    { name: "WT, with the reason", team: "WT", repos: () => fixedRepos(null, "the origin is not a GitHub URL"), want: [`${NO_REPO} (the origin is not a GitHub URL)${UNTIL}`] },
    { name: "a project, with no reason", team: "NS", repos: () => fixedRepos(null), want: [`${NO_REPO}${UNTIL}`] },
  ])("logs the repo line at the start for $name", ({ team, repos, want }) => {
    const lines: string[] = [];
    setup({ env, team, repos: repos(), log: (l) => lines.push(l) });
    expect(lines.filter((l) => l.startsWith("repo:"))).toEqual(want);
  });
});
