import { describe, expect, it } from "vitest";
import { Watch } from "./watches.ts";
import { CreateWatch, GitHubPrUrl, PutRunStack, RunListQuery, SetWatchPr, StartWatchRun } from "./runs.ts";
import { CreateChat } from "./chats.ts";
import { TeamQuery } from "./teams.ts";
import { RunnerSlots } from "./runner.ts";
import { ClaimQuery } from "./ops.ts";

describe("the team of a watch, a claim and a list", () => {
  it("is WT for a watch with no team, for example from an older api", () => {
    const watch = {
      id: "00000000-0000-4000-8000-000000000001",
      issue: null,
      createdAt: "2026-10-20T10:00:00.000Z",
      doneAt: null,
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      fullHandoff: false,
      testPr: false,
    };
    expect(Watch.parse(watch).team).toBe("WT");
  });

  // The flag of the watch of the test PR of the release checks (ADR 0027).
  it("gives testPr false to a watch with no testPr, for example from an older api", () => {
    const watch = {
      id: "00000000-0000-4000-8000-000000000001",
      issue: "WT-1",
      createdAt: "2026-10-20T10:00:00.000Z",
      doneAt: null,
      prUrl: null,
      prOpenedAt: null,
      prMergedAt: null,
      mergeDoneAt: null,
      mergeVerdict: null,
      startedBy: null,
      fullHandoff: false,
    };
    expect(Watch.parse(watch).testPr).toBe(false);
    expect(Watch.parse({ ...watch, testPr: true }).testPr).toBe(true);
  });

  it("takes testPr true or no testPr on the PR of a watch, and refuses testPr false", () => {
    const prUrl = "https://github.com/buzdyk/watchtower/pull/130";
    expect(SetWatchPr.parse({ prUrl }).testPr).toBeUndefined();
    expect(SetWatchPr.parse({ prUrl, testPr: true }).testPr).toBe(true);
    expect(SetWatchPr.safeParse({ prUrl, testPr: false }).success).toBe(false);
  });

  it("needs the team in a claim and a team query, and no team in a run list (WT-794)", () => {
    expect(ClaimQuery.safeParse({}).success).toBe(false);
    expect(TeamQuery.safeParse({}).success).toBe(false);
    expect(ClaimQuery.parse({ team: "NS" }).team).toBe("NS");
    expect(TeamQuery.parse({ team: "NS" }).team).toBe("NS");
    expect(RunListQuery.parse({}).team).toBeUndefined();
  });

  it("reads forced in a claim from the query string, and takes no other value (WT-817)", () => {
    expect(ClaimQuery.parse({ team: "WT", forced: "true" }).forced).toBe(true);
    expect(ClaimQuery.parse({ team: "WT", forced: true }).forced).toBe(true);
    expect(ClaimQuery.parse({ team: "WT" }).forced).toBeUndefined();
    expect(ClaimQuery.safeParse({ team: "WT", forced: "false" }).success).toBe(false);
  });

  it("reads chat in a claim from the query string, and takes no other value (WT-929)", () => {
    expect(ClaimQuery.parse({ team: "WT", chat: "true" }).chat).toBe(true);
    expect(ClaimQuery.parse({ team: "WT", chat: true }).chat).toBe(true);
    expect(ClaimQuery.parse({ team: "WT" }).chat).toBeUndefined();
    expect(ClaimQuery.safeParse({ team: "WT", chat: "false" }).success).toBe(false);
  });

  it("reads 0 chats in a runner report without chats (WT-929)", () => {
    expect(RunnerSlots.parse({ maxRuns: 5, active: 4, forced: 1 }).chats).toBe(0);
  });
});

describe("CreateWatch", () => {
  // A chat starts at POST /chats (ADR 0038).
  it("starts a scoping run on an issue by default, and refuses a watch without an issue on issue", () => {
    expect(CreateWatch.parse({ issue: "WT-12" })).toEqual({ prompt: "", issue: "WT-12", kind: "scoping", startedBy: "user" });
    for (const kind of [undefined, "scoping", "dev", "handoff", "merge", "answer"]) {
      const result = CreateWatch.safeParse({ prompt: "Look", kind });
      expect(result.success).toBe(false);
      expect(result.error?.issues).toEqual([expect.objectContaining({ path: ["issue"], message: "a watch needs an issue: start a chat at /chats" })]);
    }
  });

  it("refuses the kind chat", () => {
    expect(CreateWatch.safeParse({ prompt: "Write an ADR", kind: "chat" }).success).toBe(false);
    expect(StartWatchRun.safeParse({ kind: "chat", prompt: "Go on" }).success).toBe(false);
  });

  it("refuses a chat with an issue, on kind", () => {
    const result = CreateWatch.safeParse({ issue: "WT-12", kind: "chat", startedBy: "user" });
    expect(result.success).toBe(false);
    expect(result.error?.issues.map((i) => i.path)).toEqual([["kind"]]);
  });

  it("does not start a review run", () => {
    expect(CreateWatch.safeParse({ issue: "WT-12", kind: "review" }).success).toBe(false);
  });

  it("starts a handoff run", () => {
    expect(CreateWatch.parse({ issue: "WT-12", kind: "handoff" })).toEqual({ prompt: "", issue: "WT-12", kind: "handoff", startedBy: "user" });
  });

  it("starts an answer run", () => {
    expect(CreateWatch.parse({ issue: "WT-12", kind: "answer" })).toEqual({ prompt: "", issue: "WT-12", kind: "answer", startedBy: "user" });
    expect(StartWatchRun.parse({ kind: "answer" })).toEqual({ kind: "answer", prompt: "" });
  });

  it("gives the start to the user without startedBy, and takes another actor", () => {
    expect(CreateWatch.parse({ issue: "WT-12" }).startedBy).toBe("user");
    expect(CreateWatch.parse({ issue: "WT-12", startedBy: "watchtower" }).startedBy).toBe("watchtower");
    expect(CreateWatch.parse({ issue: "WT-12", startedBy: "agent" }).startedBy).toBe("agent");
    expect(CreateWatch.safeParse({ issue: "WT-12", startedBy: "jev" }).success).toBe(false);
  });

  // The api checks the team against the row of the issue (WT-1076): the key prefix is not the team.
  it("takes a team that is not the prefix of the key of the issue", () => {
    expect(CreateWatch.parse({ issue: "DEV-4", team: "NS" }).team).toBe("NS");
    expect(CreateWatch.parse({ issue: "NS-4", team: "NS" }).team).toBe("NS");
  });
});

describe("the starter in the body of POST /watches and POST /chats", () => {
  it("takes the user, the agent and Watch Tower, and not the overseer: the headers name the overseer (ADR 0040)", () => {
    for (const startedBy of ["user", "agent", "watchtower"] as const) {
      expect(CreateWatch.parse({ issue: "WT-12", startedBy }).startedBy).toBe(startedBy);
      expect(CreateChat.parse({ prompt: "Look", startedBy }).startedBy).toBe(startedBy);
    }
    expect(CreateWatch.safeParse({ issue: "WT-12", startedBy: "overseer" }).success).toBe(false);
    expect(CreateChat.safeParse({ prompt: "Look", startedBy: "overseer" }).success).toBe(false);
  });
});

describe("PutRunStack", () => {
  const service = { name: "api", state: "running", health: null };
  const report = { project: "watchtower-wt-157", services: [service], worktreeRunnerPid: null, error: null };

  it("takes a report with services or with an error", () => {
    expect(PutRunStack.safeParse(report).success).toBe(true);
    expect(PutRunStack.safeParse({ ...report, services: null, error: "e".repeat(500) }).success).toBe(true);
  });

  it.each([
    ["services and error both null", { services: null, error: null }],
    ["services and error both set", { error: "it failed" }],
    ["an empty error", { services: null, error: "" }],
    ["an error of 501 characters", { services: null, error: "e".repeat(501) }],
    ["a worktreeRunnerPid of 0", { worktreeRunnerPid: 0 }],
    ["a negative worktreeRunnerPid", { worktreeRunnerPid: -1 }],
    ["a worktreeRunnerPid that is not an integer", { worktreeRunnerPid: 1.5 }],
    ["a worktreeRunnerPid larger than an integer column", { worktreeRunnerPid: 3000000000 }],
    ["an empty project", { project: "" }],
    ["an empty service name", { services: [{ ...service, name: "" }] }],
    ["an empty service state", { services: [{ ...service, state: "" }] }],
    // docker compose ps gives an empty Health for a service without a healthcheck: the schema takes null for it.
    ["an empty health", { services: [{ ...service, health: "" }] }],
    ["a reportedAt from the client", { reportedAt: "2026-10-26T10:00:00.000Z" }],
    ["a field that the report does not have", { action: "stop" }],
    ["a field that a service does not have", { services: [{ ...service, action: "stop" }] }],
  ])("rejects %s", (_, over) => {
    expect(PutRunStack.safeParse({ ...report, ...over }).success).toBe(false);
  });
});

// The runner compares PRs by their /pull/<n> part, so any other URL makes each run fail.
describe("GitHubPrUrl", () => {
  it("takes a GitHub PR URL", () => {
    expect(GitHubPrUrl.safeParse("https://github.com/buzdyk/watchtower/pull/9").success).toBe(true);
  });

  it.each([
    ["a branch URL", "https://github.com/buzdyk/watchtower/tree/wt-372"],
    ["a repo URL", "https://github.com/buzdyk/watchtower"],
    ["a PR URL with a path after the number", "https://github.com/buzdyk/watchtower/pull/9/files"],
    ["a PR URL of another host", "https://gitlab.com/buzdyk/watchtower/pull/9"],
    ["a PR URL over http", "http://github.com/buzdyk/watchtower/pull/9"],
    ["a PR number with a leading zero", "https://github.com/buzdyk/watchtower/pull/09"],
    ["PR number 0", "https://github.com/buzdyk/watchtower/pull/0"],
    ["text before a PR URL", "see https://github.com/buzdyk/watchtower/pull/9"],
    ["a PR URL with an extra path segment", "https://github.com/buzdyk/watchtower/tree/main/pull/9"],
    ["a query in the repo of a PR URL", "https://github.com/buzdyk/watchtower?x=/pull/9"],
    ["a fragment in the repo of a PR URL", "https://github.com/buzdyk/watchtower#/pull/9"],
  ])("rejects %s with its message", (_, url) => {
    expect(GitHubPrUrl.safeParse(url).error?.issues[0]?.message).toBe("not a GitHub pull request URL");
  });
});
