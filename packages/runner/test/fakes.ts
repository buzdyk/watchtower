import type { RunnerRepos, TargetPass, TargetRead } from "../src/repos.ts";
import type { TeamClient } from "../src/team.ts";
import { CONTRACT_VERSION } from "@watchtower/contract/version";
import { FIXTURE_BLOCKS, FIXTURE_TABLE, fixtureHandoffFiles } from "../../contract/src/handoff-fixture.ts";
import type { ModelUsage, Options, SDKMessage } from "@anthropic-ai/claude-agent-sdk";
import type {
  PendingChatTitle,
  SetChatTitle,
  Ask,
  BundleFile,
  BundleVersion,
  Activity,
  Check,
  WaitingChecks,
  UnsettledPr,
  Client,
  CreateExtractionHint,
  CreateSightingHint,
  DraftDoc,
  Extraction,
  Reply,
  ReplyRound,
  ExtractionHint,
  FailPublish,
  Finding,
  FindingVerdict,
  FinishPublish,
  InProgressWatch,
  Issue,
  IssueBlocker,
  IssueBlocking,
  IssueCursor,
  IssueSyncStatus,
  MarkDraftDoc,
  MergedWatchResult,
  PutMergeVerdict,
  PutRunDocument,
  RequestOptions,
  ReportCheckout,
  ReportDisk,
  ReportRunner,
  RunnerDrain,
  RunnerLease,
  RunnerList,
  RunnerReport,
  StartDrain,
  TeamOption,
  TakeLease,
  Message,
  PendingExtractionHint,
  PendingHint,
  Question,
  Review,
  Run,
  RunDocument,
  SaveDraftDocRequest,
  ScopingDraft,
  RecordSearch,
  Search,
  SightingHint,
  UpsertIssue,
  Wakeup,
  Watch,
  Digest,
  Suggestion,
  WatchWithRuns,
  ChatWithRuns,
  TargetRepo,
} from "@watchtower/contract";
import { ApiRequestError, type Exchange, type ExchangeCommit, DRAIN_MS, CreateActivity, CreateUsage, type UsageTotals, DEFAULT_TEAM_SETTINGS, type SettingsVersion, type TeamSettings, CreateReplyRound, FinishReplyRound, PostedReply, PutPublish, PutRelease, PutRunDocument as PutRunDocumentBody, type Release, type ReleaseListItem, SetWatchPr, type SetWatchPrState, type WatchPr, createClient, extractionHintAnswer, hintAnswer, type RunStatus, type UnreadableRunError } from "@watchtower/contract";
import { expect, onTestFinished, vi } from "vitest";
import { POST_WAITS_MS, postWaits } from "../src/post.ts";
import { createTeamSettings } from "../src/config.ts";
import type {
  CreateIssueInput,
  BlockingPage,
  IssuePage,
  LinearComment,
  LinearIssue,
  ListBlockingsInput,
  ListIssuesInput,
  ListStatusSpansInput,
  IssueSpans,
  SaveDocumentInput,
  UploadInput,
  WrittenIssue,
} from "../src/linear.ts";
import type { BundleFs } from "../src/bundle.ts";
import type { CheckoutPort } from "../src/checkout.ts";
import type { Lifecycle, RunnerContext } from "../src/context.ts";
import type { MakeTargets } from "../src/makefile.ts";
import type { KillResult } from "../src/processes.ts";
import { epicMember } from "../src/publish.ts";
import type { OpenPr, PrMergeInput, PrState, RepoInfo } from "../src/github.ts";
import type { QueryFn } from "../src/runner.ts";
import { createToolset, type Toolset } from "../src/tools.ts";
import type { WorktreePort } from "../src/worktree.ts";

const now = "2026-10-23T10:00:00.000Z";
// The createdAt of the fake run, and of the fake run context of the issue tools.
export const RUN_CREATED_AT = now;
// A time before the fake run: the time of a comment of an earlier run.
export const BEFORE_RUN = "2026-10-22T10:00:00.000Z";

// A comment of an issue. The default time is the start of the fake run, so the comment is of the run.
export function linearComment(body: string, createdAt = now): LinearComment {
  return { body, createdAt };
}

// The handoff config of the handoff files of the test fixture (HANDOFF_FILES).
export const HANDOFF_CONFIG = { table: FIXTURE_TABLE, blocks: FIXTURE_BLOCKS };
// The handoff files of the test fixture, at their paths in a bundle.
export const HANDOFF_FILES: BundleFile[] = fixtureHandoffFiles();

// The bundle files of a version that the turn writes: the skills of the handoff and the answer runs, a binding and a
// script.
export const BUNDLE_FILES: BundleFile[] = [
  { path: "docs/agents/runner-tools.md", content: "# Runner tools\n", executable: false },
  { path: "docs/skills/answer-pr/SKILL.md", content: "---\nname: answer-pr\n---\nAnswer.\n", executable: false },
  { path: "docs/skills/grill-pr/SKILL.md", content: "---\nname: grill-pr\n---\nGrill.\n", executable: false },
  { path: "docs/skills/grill-pr-review/SKILL.md", content: "---\nname: grill-pr-review\n---\nReview.\n", executable: false },
  { path: "docs/skills/handoff-pr/SKILL.md", content: "---\nname: handoff-pr\n---\nHand off.\n", executable: false },
  { path: "docs/skills/proof-pr/SKILL.md", content: "---\nname: proof-pr\n---\nProve.\n", executable: false },
  { path: "scripts/open-threads", content: "#!/bin/sh\n", executable: true },
];

// A version with the files of BUNDLE_FILES and the handoff files of the test fixture.
export function bundleVersion(over: Partial<BundleVersion> = {}): BundleVersion {
  return { id: "bv1", bundle: "wt", number: 1, note: "seed", createdAt: now, files: [...BUNDLE_FILES, ...HANDOFF_FILES], ...over };
}
// The time that the PR of the fake GitHub opened (createdAt), before the runs of the tests.
export const PR_OPENED_AT = "2026-10-22T09:00:00.000Z";
// The commit of origin/main in the fake GitHub.
export const MAIN_SHA = "a".repeat(40);
// The HEAD of the worktree of an answer run with fix commits.
export const PUSH_SHA = "b".repeat(40);
// The runner lease of a runner in the tests. The runner sends its ID in the claim, the change to running, the
// end and the interrupt of a turn.
export const RUNNER_ID = "00000000-0000-4000-8000-0000000000a1";
export const TEST_LEASE = { runner: RUNNER_ID, pid: 4242 };

export function question(over: Partial<Question> = {}): Question {
  return {
    id: "q1",
    runId: "run1",
    watchId: "w1",
    chatId: null,
    issue: "WT-12",
    team: "WT",
    question: "SQLite or Postgres?",
    options: [
      { key: "a", label: "SQLite", description: null },
      { key: "b", label: "Postgres", description: null },
    ],
    recommendation: "a",
    context: "",
    status: "answered",
    waits: false,
    owner: "overseer",
    ownerReason: null,
    answer: { optionKey: "a", text: "Keep it local.", answeredBy: "greg", answeredAt: now, via: null },
    adr: null,
    createdAt: now,
    ...over,
  };
}

type VerdictInput = { verdict: FindingVerdict["verdict"]; body: string; authorRunId: string };

export function verdictOf(findingId: string, input: VerdictInput): FindingVerdict {
  return { id: `v-${findingId}`, findingId, ...input, createdAt: now };
}

export function review(): Review {
  return {
    id: "r1",
    repo: "buzdyk/watchtower",
    pr: 7,
    headSha: "abc1234",
    reviewerRunId: "run2",
    coversSha: null,
    createdAt: now,
    findings: [
      {
        id: "f1",
        reviewId: "r1",
        label: "B1",
        severity: "blocking",
        path: "src/a.ts",
        line: 3,
        endLine: null,
        side: "RIGHT",
        scenario: "Null input crashes.",
        fix: "Guard it.",
        pinningTest: null,
        status: "answered",
        createdAt: now,
        answers: [
          {
            id: "a1",
            findingId: "f1",
            triage: "fix",
            body: "Guarded.",
            fixedIn: "def5678",
            pinningTest: "test/a.test.ts",
            linkedIssue: null,
            extractionId: null,
            extractionStatus: null,
            authorRunId: "run1",
            createdAt: now,
          },
        ],
        verdicts: [],
      },
    ],
  };
}

// A chat run is a run of chat c1, with no watch and no issue (ADR 0038).
export function run(over: Partial<Run> = {}): Run {
  const chat = over.kind === "chat";
  return {
    id: "run1",
    watchId: chat ? null : "w1",
    chatId: chat ? "c1" : null,
    issue: chat ? null : "WT-12",
    kind: null,
    prompt: "",
    status: "running",
    worktree: null,
    branch: null,
    prUrl: null,
    baseSha: null,
    base: null,
    error: null,
    chatBefore: null,
    sdkSessionId: null,
    cwd: null,
    lastHeartbeatAt: null,
    createdAt: now,
    updatedAt: now,
    statusAt: now,
    claimedAt: now,
    stack: null,
    opsAction: null,
    summary: null,
    opsFollowUp: null,
    heldBy: [],
    heldByPaths: [],
    waitsForCheck: null,
    fromSighting: false,
    stoppedAt: null,
    bundleVersionId: null,
    bundleVersion: null,
    settingsVersionId: null,
    settingsVersion: null,
    handoffShape: null,
    handoffOutcome: null,
    handedBack: false,
    handBack: null,
    usage: null,
    forcedAt: null,
    exchangeHead: null,
    ...over,
  };
}

export function watchWithRuns(over: Partial<WatchWithRuns> = {}): WatchWithRuns {
  return {
    id: "w1",
    issue: "WT-12",
    team: "WT",
    createdAt: now,
    doneAt: null,
    prUrl: null,
    prOpenedAt: null,
    prMergedAt: null,
    mergeDoneAt: null,
    mergeVerdict: null,
    startedBy: null,
    startedVia: null,
    fullHandoff: false,
    testPr: false,
    runs: [],
    suggestions: [],
    searches: [],
    messageWaits: false,
    answerWaits: false,
    latestRunUnstarted: false, draftWaitRunId: null,
    issueStatus: null,
    usage: null,
    ...over,
  };
}

// A chat with no run (ADR 0038).
export function chatWithRuns(over: Partial<ChatWithRuns> = {}): ChatWithRuns {
  return {
    id: "c1",
    team: "WT",
    startedBy: "user",
    startedVia: null,
    createdAt: now,
    closedAt: null,
    extractionId: null,
    askId: null,
    title: "No prompt",
    titleSource: "prompt",
    titleRefreshing: false,
    extractions: { filed: 0, total: 0 },
    runs: [],
    suggestions: [],
    searches: [],
    messageWaits: false,
    latestRunUnstarted: false,
    ...over,
  };
}

export function message(over: Partial<Message> = {}): Message {
  return {
    id: "m1",
    watchId: "w1",
    chatId: null,
    author: "user",
    runId: null,
    text: "Use SQLite.",
    subagent: null,
    note: false,
    createdAt: now,
    withdrawnAt: null,
    ...over,
  };
}

export function issue(over: Partial<LinearIssue> = {}): LinearIssue {
  return {
    key: "WT-12",
    title: "Store the runs",
    description: "Keep each run in SQLite.",
    status: "Todo",
    team: "WT",
    branch: "greg/wt-12-store-the-runs",
    updatedAt: "2026-10-22T09:00:00.000Z",
    archived: false,
    closedAt: null,
    ...over,
  };
}

export function fakeLinear(found: LinearIssue = issue()) {
  // The issues that createIssue made, by id. Like Linear, a second call with the id makes no issue.
  const created = new Map<string, string>();
  return {
    created,
    listIssues: vi.fn(async (_input: ListIssuesInput): Promise<IssuePage> => ({ issues: [], gone: [], next: null })),
    listStatusSpans: vi.fn(async (_input: ListStatusSpansInput): Promise<IssueSpans[]> => []),
    listBlockings: vi.fn(async (_input: ListBlockingsInput): Promise<BlockingPage> => ({ blockings: [], next: null })),
    // Each ref is the ID of a project of the team.
    resolveProject: vi.fn(async (_team: string, ref: string) => ref),
    getIssue: vi.fn(async (_key: string) => found),
    blockers: vi.fn(async (_key: string): Promise<Omit<IssueBlocker, "title">[]> => []),
    children: vi.fn(async (_key: string): Promise<LinearIssue[]> => []),
    setStatus: vi.fn(async (_key: string, _state: string) => now),
    comment: vi.fn(async (_key: string, _body: string) => {}),
    comments: vi.fn(async (_key: string): Promise<LinearComment[]> => []),
    setDescription: vi.fn(
      async (_key: string, markdown: string, title?: string): Promise<WrittenIssue> => ({
        updatedAt: now,
        title: title ?? found.title,
        description: markdown,
      }),
    ),
    setBlockedBy: vi.fn(async (_key: string, _blockers: string[]) => now),
    createIssue: vi.fn(async (input: CreateIssueInput) => {
      if (!created.has(input.id)) created.set(input.id, `WT-${200 + created.size}`);
      return created.get(input.id)!;
    }),
    findIssue: vi.fn(async (id: string) => created.get(id) ?? null),
    readTeam: vi.fn(async (_key: string, _signal?: AbortSignal) => true),
    uploadAttachment: vi.fn(async (input: UploadInput) => `https://uploads.linear.app/${input.filename}`),
    saveDocument: vi.fn(async (input: SaveDocumentInput) => ({
      id: input.id ?? "doc1",
      url: `https://linear.app/vibegarage/document/${input.id ?? "doc1"}`,
      title: input.append ? "WT-12 proof" : input.title,
    })),
  };
}

export function fakeGitHub(prUrl = "https://github.com/buzdyk/watchtower/pull/9") {
  return {
    uncommitted: vi.fn(async (_input: { cwd: string }): Promise<string[]> => []),
    ahead: vi.fn(async (_input: { cwd: string; base: string }) => 2),
    push: vi.fn(async (_input: { cwd: string; branch: string }) => {}),
    fetch: vi.fn(async (_input: { cwd: string; signal?: AbortSignal }) => {}),
    remoteBranches: vi.fn(async (_input: { cwd: string }): Promise<string[]> => []),
    head: vi.fn(async (_input: { cwd: string; ref: string }): Promise<string | null> => MAIN_SHA),
    // No HEAD and no commits: the writes of the turns carry no head and no commits.
    exchangeHead: vi.fn(async (_input: { cwd: string }): Promise<string | null> => null),
    exchangeCommits: vi.fn(async (_input: { cwd: string; from: string }): Promise<ExchangeCommit[]> => []),
    // HEAD is at origin/<branch>.
    fastForward: vi.fn(async (_input: { cwd: string; branch: string }) => ({ ahead: 0, behind: 0 })),
    resetToOrigin: vi.fn(async (_input: { cwd: string; branch: string }) => {}),
    behind: vi.fn(async (_input: { cwd: string; branch: string; base: string }) => 0),
    branchFiles: vi.fn(async (_input: { cwd: string; branch: string; base: string }): Promise<string[]> => []),
    conflicts: vi.fn(async (_input: { cwd: string; branch: string; base: string; head?: string }) => false),
    // Each commit after the round is a fix: the head has changes of its own.
    ownCommits: vi.fn(async (input: { cwd: string; from: string; to: string; base: string }): Promise<string[] | null> => [input.to]),
    // No commit merges more than the base.
    foreignMerges: vi.fn(async (_input: { cwd: string; commits: string[]; base: string }): Promise<string[]> => []),
    openDraftPr: vi.fn(
      async (_input: { cwd: string; branch: string; base: string; title: string; body: string }) => ({
        url: prUrl,
        createdAt: null as string | null,
      }),
    ),
    findOpenPr: vi.fn(
      async (_input: { cwd: string; branch: string }): Promise<OpenPr | null> => ({
        url: prUrl,
        base: "main",
        createdAt: PR_OPENED_AT,
      }),
    ),
    pushHead: vi.fn(async (_input: { cwd: string; branch: string; sha?: string; force?: boolean }) => {}),
    commitFile: vi.fn(async (_input: { cwd: string; base: string; path: string; content: string; message: string }) => "e".repeat(40)),
    setPrBody: vi.fn(async (_input: { cwd: string; url: string; body: string }) => {}),
    markPrReady: vi.fn(async (_input: { cwd: string; url: string }) => {}),
    markPrDraft: vi.fn(async (_input: { cwd: string; url: string }) => {}),
    prState: vi.fn(
      async (_input: { cwd: string; url: string }): Promise<PrState & { base: string; closedAt: string | null }> => ({
        state: "OPEN",
        mergedAt: null,
        base: "main",
        closedAt: null,
      }),
    ),
    branchPrs: vi.fn(
      async (_input: { cwd: string; branch: string; repo?: string }): Promise<Array<PrState & { url: string; base: string }>> => [],
    ),
    // The repo kept its name.
    repoInfo: vi.fn(
      async ({ repo }: { cwd: string; repo: string; fresh?: boolean }): Promise<RepoInfo | null> => ({ fullName: repo.toLowerCase(), gitHubName: repo, defaultBranch: "main" }),
    ),
    retargetPr: vi.fn(async (_input: { cwd: string; url: string; base: string }) => {}),
    prHead: vi.fn(async (_input: { cwd: string; url: string }): Promise<{ head: string; state: PrState["state"] }> => ({
      head: MAIN_SHA,
      state: "OPEN",
    })),
    replyToThread: vi.fn(async (_input: { cwd: string; threadId: string; body: string }) => {}),
    resolveThread: vi.fn(async (_input: { cwd: string; threadId: string }) => {}),
    commentPr: vi.fn(async (input: { cwd: string; url: string; body: string }) => `${input.url}#issuecomment-1`),
    reviewComment: vi.fn(
      async (input: { cwd: string; url: string; commitId: string; path: string; line: number; body: string }) => `${input.url}#discussion_r1`,
    ),
    // An open PR that passes each row of the merge rule but the review round.
    prMergeInput: vi.fn(
      async (_input: { cwd: string; url: string }): Promise<PrMergeInput> => ({
        base: "main",
        defaultBranch: "main",
        draft: false,
        state: "OPEN",
        headSha: HEAD_SHA,
        headBranch: "buzdykgregory/wt-12-feature",
        mergeable: true,
        checks: [{ name: "test", conclusion: "success" }],
        files: ["packages/runner/src/runner.ts"],
      }),
    ),
    mergePr: vi.fn(async (_input: { cwd: string; url: string; headSha: string }) => {}),
    // The repo has no tag and no release, so no Latest release: createRelease makes the release of the tag in buzdyk/watchtower.
    tagCommit: vi.fn(async (_input: { cwd: string; tag: string }): Promise<string | null> => null),
    findRelease: vi.fn(async (_input: { cwd: string; tag: string }): Promise<string | null> => null),
    latestRelease: vi.fn(async (_input: { cwd: string }): Promise<string | null> => null),
    createRelease: vi.fn(
      async (input: { cwd: string; tag: string; sha: string; notes: string; latest: boolean }) => `https://github.com/buzdyk/watchtower/releases/tag/${input.tag}`,
    ),
  };
}

// The head of the PR of fakeGitHub.
export const HEAD_SHA = "c".repeat(40);

export function fakeWorktrees(path = "/repo/.worktrees/wt-12") {
  return {
    root: "/repo",
    ensureWorktree: vi.fn(async (_input: Parameters<WorktreePort["ensureWorktree"]>[0]) => path),
    serial: <T>(fn: () => Promise<T>) => fn(),
    present: vi.fn(async (_path: string) => true),
    // A repo in stack mode, with make install.
    targets: vi.fn(async (): Promise<MakeTargets> => ({ ...STACK_TARGETS })),
    targetRepo: vi.fn(async (): Promise<TargetRepo> => ({ mode: "stack", missing: [], error: null, worktreeFailure: null, unmatchedPaths: null })),
  };
}

// The targets of a repo in stack mode, with make install, as the Makefile of Watch Tower has them.
export const STACK_TARGETS: MakeTargets = { makefile: true, worktree: true, up: true, down: true, install: true };

// A primary checkout that is current, with no local blocker. A check, and a skip after a local blocker, give
// a skip with the reason, 2 commits behind origin.
export function fakeCheckout(update?: CheckoutPort["update"]) {
  return {
    base: "main",
    update: vi.fn<CheckoutPort["update"]>(update ?? (async () => ({ status: "current", commit: "3333333cccc" }))),
    blocked: vi.fn<CheckoutPort["blocked"]>(async () => null),
    skip: vi.fn<CheckoutPort["skip"]>(async (reason) => ({ status: "skipped", reason, commit: "3333333cccc", behind: 2 })),
    check: vi.fn<CheckoutPort["check"]>(async (reason) => ({ status: "skipped", reason, commit: "3333333cccc", behind: 2 })),
  };
}

export function wakeup(over: Partial<Wakeup> = {}): Wakeup {
  return {
    id: "w1",
    runId: "run1",
    reason: "question-answered",
    refId: "q1",
    then: null,
    dueAt: null,
    createdAt: now,
    ...over,
  };
}

// A reply round of the answer run run1 on PR 9, in sending: two replies, the first resolves its thread.
export function replyRound(over: Partial<ReplyRound> = {}): ReplyRound {
  const id = over.id ?? "rr1";
  const reply = (n: number, more: Partial<Reply> = {}): Reply => ({
    id: `reply${n}`,
    roundId: id,
    threadId: `PRRT_${n}`,
    pr: 9,
    path: "src/a.ts",
    label: `B${n}`,
    triage: "fix",
    body: `Fixed in ${n}.`,
    resolve: false,
    dropped: false,
    postedAt: null,
    ...more,
  });
  return {
    id,
    watchId: "w1",
    runId: "run1",
    repo: "buzdyk/watchtower",
    pr: 9,
    headSha: MAIN_SHA,
    pushSha: PUSH_SHA,
    status: "sending",
    error: null,
    replies: [reply(1, { resolve: true }), reply(2, { triage: "answer", body: "It is on purpose." })],
    createdAt: now,
    ...over,
  };
}

export function extraction(over: Partial<Extraction> = {}): Extraction {
  return {
    id: "e1",
    watchId: "w1",
    chatId: null,
    runId: "run1",
    title: "Retry the Linear sync",
    body: "It stops after one error.",
    team: "WT",
    status: "unfiled",
    issue: null,
    createdAt: now,
    filing: false,
    error: null,
    sha: null,
    startedWatchId: null,
    startedChatId: null,
    hint: null,
    decidedBy: null,
    decidedVia: null,
    decidedAt: null,
    ...over,
  };
}

export function check(over: Partial<Check> = {}): Check {
  return {
    id: "c1",
    watchId: "w1",
    runId: "run1",
    title: "The Asks page lists the asks",
    body: "GET /asks gives 200.",
    status: "waiting",
    releaseId: null,
    checkRunId: null,
    resultBody: null,
    extractionId: null,
    askId: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    doneAt: null,
    ...over,
  };
}

export function draft(over: Partial<ScopingDraft> = {}): ScopingDraft {
  return {
    root: "WT-12",
    runId: "run1",
    members: [epicMember(issue())],
    docs: [],
    completedAt: null,
    updatedAt: now,
    publishing: false,
    publishFailure: null,
    outdated: null,
    ...over,
  };
}

export function draftDoc(over: Partial<DraftDoc> = {}): DraftDoc {
  return {
    ref: "WT-12",
    action: "update",
    title: "Store the runs",
    markdown: "## What\nStore the runs.",
    blockedBy: [],
    problems: [],
    linearKey: null,
    writtenAt: null,
    relatedAt: null,
    publishedAt: null,
    previous: null,
    linearUpdatedAt: "2026-10-22T09:00:00.000Z",
    ...over,
  };
}

export function release(over: Partial<Release> = {}): Release {
  return {
    id: "rel1",
    runId: "ops1",
    team: "WT",
    status: "running",
    sha: null,
    prevSha: null,
    failedStep: null,
    prs: [],
    commits: [],
    startedAt: "2026-10-28T10:00:00.000Z",
    finishedAt: null,
    number: null,
    tag: null,
    githubUrl: null,
    commentedIssues: [],
    publishedAt: null,
    publishError: null,
    prsError: null,
    testFailures: [],
    ...over,
  };
}

// An item of GET /releases: the release with the summary of its run, null by default.
export function releaseItem(over: Partial<ReleaseListItem> = {}): ReleaseListItem {
  return { ...release(over), summary: null, ...over };
}

export function fakeClient() {
  // The runner lease, as the API keeps it, on the clock of the test process. Two runners on one fake share it.
  const lease = { holder: null as RunnerLease | null };
  // The drain record of the runner, as the API keeps it: drain sets it, endDrain removes it, or with since only the
  // record with that since.
  const drain = { record: null as RunnerDrain | null };
  // The postedAt of each reply, by reply ID, as the API stores it from replyRounds.posted and finish. stored(round)
  // gives the round with each stored postedAt.
  const postedAt = new Map<string, string>();
  // The highest number of a done release, as the API keeps it.
  let highest = 0;
  const stored = (round: ReplyRound): ReplyRound => ({
    ...round,
    replies: round.replies.map((reply) => ({ ...reply, postedAt: reply.postedAt ?? postedAt.get(reply.id) ?? null })),
  });
  // The documents that the runs saved, as the API keeps them: one row for each run and document.
  const documents: RunDocument[] = [];
  const fake = {
    questions: {
      create: vi.fn(async () => question({ status: "open", answer: null })),
      record: vi.fn(async () => question({ id: "d1", answer: { ...question().answer!, answeredBy: "agent" } })),
      list: vi.fn(async (_params?: { status?: string; issue?: string; runId?: string }): Promise<Question[]> => []),
      get: vi.fn(async (_id: string) => question()),
      update: vi.fn(async (id: string, input: { adr: string | null }) => question({ id, adr: input.adr })),
    },
    reviews: {
      create: vi.fn(async () => ({ ...review(), findings: [] })),
      // Newest first, as the API gives them.
      list: vi.fn(async (_params?: { repo?: string; pr?: number; path?: string[]; limit?: number }): Promise<Review[]> => []),
      get: vi.fn(async () => review()),
      addFinding: vi.fn(async () => review().findings[0]!),
      // The real API closes only a round that meets the close rule: the blocking finding is accepted.
      close: vi.fn(async (_id: string, input: { coversSha: string; authorRunId: string }): Promise<Review> => {
        const r = review();
        const findings = r.findings.map((f) => ({
          ...f,
          status: "accepted" as const,
          verdicts: [verdictOf(f.id, { verdict: "accepted", body: "Holds.", authorRunId: input.authorRunId })],
        }));
        return { ...r, findings, coversSha: input.coversSha };
      }),
    },
    findings: {
      get: vi.fn(async (_id: string) => review().findings[0]!),
      answer: vi.fn(async () => review().findings[0]!),
      // A disputed finding is open again, as in the API.
      verdict: vi.fn(async (id: string, input: VerdictInput): Promise<Finding> => ({
        ...review().findings[0]!,
        id,
        status: input.verdict === "accepted" ? "accepted" : "open",
        verdicts: [verdictOf(id, input)],
      })),
    },
    runs: {
      list: vi.fn(async (_params?: { issue?: string; status?: string; team?: string }): Promise<Run[]> => []),
      // The same rows as list, all readable, unless a test serves raw rows with serveRuns.
      listReadable: vi.fn(async (params?: { issue?: string; status?: RunStatus; team?: string }) => ({
        runs: await fake.runs.list(params),
        unreadable: [] as UnreadableRunError[],
      })),
      get: vi.fn(async (id: string): Promise<Run> => run({ id })),
      claim: vi.fn(async (_query?: { runner?: string; kind?: "ops"; skipDev?: true }): Promise<Run | null> => null),
      // The claims with forced=true (WT-817): the client sends them here, not to claim, so the queue of claim is the
      // queue of the slots of maxRuns.
      forcedClaim: vi.fn(async (_query?: { runner?: string }): Promise<Run | null> => null),
      // The claims with chat=true (WT-929): the client sends them here, not to claim.
      chatClaim: vi.fn(async (_query?: { runner?: string }): Promise<Run | null> => null),
      create: vi.fn(async (input: { watchId: string; kind: string; baseSha?: string | null }) =>
        run({ id: "run9", watchId: input.watchId, kind: "merge", status: "queued", baseSha: input.baseSha ?? null }),
      ),
      update: vi.fn(async (id: string, _input: unknown) => run({ id })),
      setBundle: vi.fn(async (id: string, input: { bundleVersionId: string; settingsVersionId?: string | null; runner: string }) =>
        run({ id, bundleVersionId: input.bundleVersionId, settingsVersionId: input.settingsVersionId ?? null }),
      ),
      failUnreadable: vi.fn(async (_id: string, _error: string): Promise<void> => {}),
      heartbeat: vi.fn(async (id: string) => run({ id, lastHeartbeatAt: now })),
      interrupt: vi.fn(async (id: string, reason: string, _more?: { resumeAt?: string; drained?: true }) =>
        run({ id, status: "interrupted", error: reason }),
      ),
      // The exchange that the stop closed, with the commits of the runner.
      exchangeCommits: vi.fn(
        async (runId: string, input: { runner: string; commits: ExchangeCommit[] }): Promise<Exchange> => ({
          id: "x1",
          runId,
          watchId: "w1",
          chatId: null,
          seq: 1,
          input: "start",
          inputText: "",
          replyText: "",
          facts: { toolCalls: 0, toolErrors: 0, denied: 0, filesEdited: [], subagents: 0, durationMs: 0, trail: [], commits: input.commits, partial: false },
          end: "failed",
          startedAt: now,
          endedAt: now,
        }),
      ),
      addMessage: vi.fn(async (runId: string, input: { text: string }, _options?: RequestOptions) =>
        message({ author: "agent", runId, text: input.text }),
      ),
      addActivity: vi.fn(async (runId: string, input: CreateActivity, _options?: RequestOptions): Promise<Activity> => ({
        ...CreateActivity.parse(input),
        id: "a1",
        runId,
        createdAt: now,
      })),
      // The totals of one query: the fake keeps no rows.
      addUsage: vi.fn(async (_runId: string, input: CreateUsage, _options?: RequestOptions): Promise<UsageTotals> => {
        const models = Object.values(CreateUsage.parse(input).models);
        const sum = (f: (m: (typeof models)[number]) => number) => models.reduce((n, m) => n + f(m), 0);
        return {
          inputTokens: sum((m) => m.inputTokens),
          outputTokens: sum((m) => m.outputTokens),
          cacheReadTokens: sum((m) => m.cacheReadInputTokens),
          cacheCreationTokens: sum((m) => m.cacheCreationInputTokens),
          costUsd: sum((m) => m.costUsd),
          queries: 1,
        };
      }),
      // A second save of the same document keeps the action and createdAt, as the API does. The watch is w1. The
      // rule of the API: the body must parse, else a 400 with the issues.
      putDocument: vi.fn(async (runId: string, documentId: string, body: PutRunDocument): Promise<RunDocument> => {
        const parsed = PutRunDocumentBody.safeParse(body);
        if (!parsed.success) {
          const issues = parsed.error.issues.map((i) => ({ path: i.path.join("."), message: i.message }));
          throw new ApiRequestError(400, { error: "validation failed", issues });
        }
        const input = parsed.data;
        const old = documents.find((d) => d.runId === runId && d.documentId === documentId);
        const row: RunDocument = old
          ? { ...old, title: input.title, url: input.url, updatedAt: now }
          : { runId, watchId: "w1", documentId, ...input, createdAt: now, updatedAt: now };
        if (old) documents.splice(documents.indexOf(old), 1, row);
        else documents.push(row);
        return row;
      }),
      documents: vi.fn(async (runId: string, _options?: RequestOptions): Promise<RunDocument[]> => documents.filter((d) => d.runId === runId)),
      // The rule of the API: the body of the round must parse. The round is a draft of the watch w1.
      saveReplyRound: vi.fn(async (runId: string, input: CreateReplyRound) => {
        const { replies, ...round } = CreateReplyRound.parse(input);
        return {
          ...round,
          id: "round1",
          watchId: "w1",
          runId,
          status: "draft" as const,
          error: null,
          createdAt: now,
          replies: replies.map((r, i) => ({ ...r, id: `reply${i + 1}`, roundId: "round1", dropped: false, postedAt: null })),
        };
      }),
    },
    inProgress: {
      list: vi.fn(async (): Promise<InProgressWatch[]> => []),
    },
    watches: {
      get: vi.fn(async (id: string): Promise<WatchWithRuns> => watchWithRuns({ id })),
      // The digest of the earlier runs of the watch (WT-948): no items by default.
      digest: vi.fn(async (_id: string, _query: { before: string }): Promise<Digest> => ({ items: [] })),
      // The watch of get, with each run readable. A test gives the unreadable runs with its own implementation.
      getReadable: vi.fn(async (id: string): Promise<{ watch: WatchWithRuns; unreadable: UnreadableRunError[] }> => ({
        watch: await fake.watches.get(id),
        unreadable: [],
      })),
      list: vi.fn(async (_params?: { issue?: string; issues?: string[] }): Promise<Watch[]> => []),
      // A new watch on the issue, with its first run queued.
      create: vi.fn(async (input: { issue?: string | null; kind?: string; startedBy?: string }) => ({
        watch: { id: `w-${input.issue}`, issue: input.issue ?? null, createdAt: now, doneAt: null, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, fullHandoff: false, testPr: false },
        run: run({ id: `run-${input.issue}`, watchId: `w-${input.issue}`, issue: input.issue ?? null, kind: "dev", status: "queued" }),
      })),
      // The rule of the API: a URL that is not a GitHub pull request URL fails, as the 400 of the route does.
      // With no openedAt, the fake writes the fixed time now.
      setPr: vi.fn(async (id: string, input: SetWatchPr) => ({
        id,
        issue: "WT-12",
        team: "WT",
        createdAt: now,
        doneAt: null,
        prUrl: SetWatchPr.parse(input).prUrl,
        prOpenedAt: SetWatchPr.parse(input).openedAt ?? now,
        prMergedAt: null,
        mergeDoneAt: null,
        mergeVerdict: null,
        startedBy: null,
        startedVia: null,
        fullHandoff: false,
        testPr: false,
      })),
      // No done watch of the team has a PR with no merge and no close in the PR log.
      unsettledPrs: vi.fn(async (_input: TeamOption): Promise<UnsettledPr[]> => []),
      // The row of the PR in the PR log of the watch, with the state of the report.
      prState: vi.fn(async (_id: string, input: SetWatchPrState): Promise<WatchPr> => ({
        url: input.prUrl,
        openedAt: now,
        mergedAt: null,
        closedAt: input.state === "closed" ? input.at : null,
      })),
      // A merge that passes the checks of Mark done.
      merged: vi.fn(
        async (id: string, input: { prUrl: string; mergedAt: string }): Promise<MergedWatchResult> => ({
          watch: {
            id,
            issue: "WT-12",
            team: "WT",
            createdAt: now,
            doneAt: now,
            prUrl: input.prUrl,
            prOpenedAt: now,
            prMergedAt: input.mergedAt,
            mergeDoneAt: now,
            mergeVerdict: null,
            startedBy: null,
            startedVia: null,
            fullHandoff: false,
            testPr: false,
          },
          blocked: null,
        }),
      ),
      // The API stores the verdict with the time now: prUrl is the PR of the watch.
      mergeVerdict: vi.fn(async (id: string, { prUrl, ...verdict }: PutMergeVerdict): Promise<Watch> => ({
        id,
        issue: "WT-12",
        team: "WT",
        createdAt: now,
        doneAt: null,
        prUrl,
        prOpenedAt: now,
        prMergedAt: null,
        mergeDoneAt: null,
        mergeVerdict: { ...verdict, at: now },
        startedBy: null,
        startedVia: null,
        fullHandoff: false,
        testPr: false,
      })),
      // The user ends the watch.
      done: vi.fn(async (id: string) => ({ id, issue: "WT-12", createdAt: now, doneAt: now, prUrl: null, prOpenedAt: null, prMergedAt: null, mergeDoneAt: null, mergeVerdict: null, startedBy: null, fullHandoff: false, testPr: false })),
      messages: vi.fn(async (_watchId: string): Promise<Message[]> => []),
      extractions: vi.fn(async (_watchId: string): Promise<Extraction[]> => []),
      // Oldest first.
      checks: vi.fn(async (_watchId: string): Promise<Check[]> => []),
      // No waiting check to drop.
      dropChecks: vi.fn(async (_watchId: string, _input: { prUrl: string; reason: "closed" | "other-repo" }): Promise<Check[]> => []),
      // Newest first.
      replyRounds: vi.fn(async (_watchId: string): Promise<ReplyRound[]> => []),
    },
    // The chats (ADR 0038).
    chats: {
      get: vi.fn(async (id: string): Promise<ChatWithRuns> => chatWithRuns({ id })),
      // No chat waits for a summary title.
      pendingTitles: vi.fn(async (_params?: { team?: string; limit?: number }): Promise<PendingChatTitle[]> => []),
      setTitle: vi.fn(async (id: string, _input: SetChatTitle) => chatWithRuns({ id })),
      messages: vi.fn(async (_chatId: string): Promise<Message[]> => []),
      suggest: vi.fn(
        async (chatId: string, input: { runId: string; items: Suggestion["items"] }): Promise<Suggestion> => ({
          id: "s1",
          watchId: null,
          chatId,
          runId: input.runId,
          items: input.items,
          createdAt: now,
        }),
      ),
    },
    issues: {
      upsert: vi.fn(async (issues: UpsertIssue[]): Promise<Issue[]> =>
        issues.map(({ previousKeys: _previousKeys, ...i }) => ({ ...i, syncedAt: now, blockers: [] })),
      ),
      setBlockers: vi.fn(async (blockings: IssueBlocking[]): Promise<IssueBlocking[]> => blockings),
      remove: vi.fn(async (_keys: string[]): Promise<string[]> => []),
      // No synced issue by default.
      list: vi.fn(async (_params?: { status?: string; keys?: string[] }): Promise<Issue[]> => []),
      // The synced issue, with no blockers by default.
      get: vi.fn(async (key: string): Promise<Issue> => ({
        key,
        team: "WT",
        title: "Store the runs",
        status: "Todo",
        parent: null,
        labels: [],
        description: "",
        prs: [],
        closedAt: null,
        updatedAt: now,
        syncedAt: now,
        blockers: [],
      })),
      cursor: vi.fn(async (): Promise<IssueCursor> => ({ at: null, keys: [], noSpans: [], project: null, rescoping: false, linearTeam: null })),
      synced: vi.fn(async (): Promise<IssueSyncStatus> => ({ lastSyncAt: now })),
      syncStatus: vi.fn(async (): Promise<IssueSyncStatus> => ({ lastSyncAt: now })),
      rescoping: vi.fn(async (): Promise<undefined> => undefined),
    },
    checkout: {
      report: vi.fn(async (input: ReportCheckout) => ({ report: { ...input, reportedAt: now } })),
    },
    disk: {
      report: vi.fn(async (input: ReportDisk) => ({ report: { ...input, reportedAt: now } })),
    },
    health: vi.fn(async (_options?: unknown): Promise<{ ok: true; contract?: string; digest?: string }> => ({ ok: true, contract: CONTRACT_VERSION })),
    supervisor: {
      report: vi.fn(async (input: { pid: number }) => ({ ...input, reportedAt: now })),
    },
    runner: {
      // The rule of the API: a report that names its runner gets 409 with the holder while another runner holds a
      // lease that did not expire. The stored report does not keep the runner (WT-893).
      report: vi.fn(async (input: ReportRunner, options?: TeamOption) => {
        const { runner, ...report } = input;
        const { holder } = lease;
        if (runner && holder && holder.runner !== runner && Date.parse(holder.expiresAt) > Date.now()) {
          throw new ApiRequestError(409, null, holder);
        }
        return { team: options?.team ?? "WT", report: { ...report, reportedAt: now }, lease: lease.holder, drain: drain.record, heartbeatAt: null };
      }),
      get: vi.fn(async (options?: TeamOption) => ({ team: options?.team ?? "WT", report: null as RunnerReport | null, lease: lease.holder, drain: drain.record, heartbeatAt: null as string | null })),
      // The teams with a runner report: record_extraction takes them.
      list: vi.fn(async (): Promise<RunnerList> => [
        { team: "NS", report: null, lease: null, drain: null, heartbeatAt: null },
        { team: "WT", report: null, lease: lease.holder, drain: drain.record, heartbeatAt: null as string | null },
      ]),
      lease: vi.fn(async (input: TakeLease, _options?: unknown) => {
        const { holder } = lease;
        if (holder && holder.runner !== input.runner && Date.parse(holder.expiresAt) > Date.now()) {
          return { held: false, lease: holder };
        }
        lease.holder = { ...input, expiresAt: new Date(Date.now() + 60_000).toISOString() };
        return { held: true, lease: lease.holder };
      }),
      release: vi.fn(async (input: { runner: string }, _options?: unknown) => {
        if (lease.holder?.runner === input.runner) lease.holder = null;
      }),
      drain: vi.fn(async (input: StartDrain, _options?: unknown): Promise<RunnerDrain> => {
        drain.record = { ...input, since: now, until: new Date(Date.parse(now) + DRAIN_MS).toISOString(), stopAt: null };
        return drain.record;
      }),
      // As the API: with since, only the record with that since goes. The result is the record that went, or null.
      endDrain: vi.fn(async ({ since }: { since?: string; team?: string } = {}): Promise<RunnerDrain | null> => {
        const gone = drain.record;
        if (!gone || (since !== undefined && gone.since !== since)) return null;
        drain.record = null;
        return gone;
      }),
    },
    asks: {
      record: vi.fn(async (input: { runId: string; title: string; body?: string; url?: string; urlLabel?: string }): Promise<Ask> => ({
        id: "k1",
        watchId: "w1",
        chatId: null,
        runId: input.runId,
        title: input.title,
        body: input.body ?? "",
        status: "open",
        url: input.url ?? null,
        urlLabel: input.urlLabel ?? null,
        watchIssue: "WT-1",
        watchIssueTitle: null,
        runKind: "dev",
        startedChatId: null,
        createdAt: now,
        closedAt: null,
      })),
    },
    checks: {
      // No watch with waiting checks.
      waiting: vi.fn(async (): Promise<WaitingChecks[]> => []),
      record: vi.fn(async (input: { runId: string; title: string; body: string }): Promise<Check> => check({ runId: input.runId, title: input.title, body: input.body })),
      result: vi.fn(async (id: string, input: { runId: string; result: Check["status"]; body: string }): Promise<Check> =>
        check({ id, status: input.result, checkRunId: input.runId, resultBody: input.body }),
      ),
    },
    searches: {
      record: vi.fn(async (input: RecordSearch): Promise<Search> => ({ id: "s1", watchId: "w1", chatId: null, createdAt: now, ...input, injection: input.injection ?? null })),
    },
    // list and finish: the release of the ops run ops1, running, the first release by default. get: a done release
    // at MAIN_SHA, for the release checks.
    releases: {
      list: vi.fn(async (): Promise<ReleaseListItem[]> => [releaseItem()]),
      // The rule of the API: the input parses, the issue of each PR is null, and a done release gets the highest
      // number + 1. A failed release has no number.
      finish: vi.fn(async (runId: string, input: PutRelease): Promise<Release> => {
        const f = PutRelease.parse(input);
        const number = f.status === "done" ? ++highest : null;
        const testFailures = f.testFailures.map((t) => ({ ...t, issue: null, extraction: null }));
        return release({ runId, ...f, prs: f.prs.map((pr) => ({ ...pr, issue: null })), testFailures, finishedAt: now, number });
      }),
      get: vi.fn(async (id: string): Promise<Release> => ({
        id,
        runId: "ops1",
        team: "WT",
        status: "done",
        sha: MAIN_SHA,
        prevSha: null,
        failedStep: null,
        prs: [],
        commits: [],
        prsError: null,
        testFailures: [],
        startedAt: now,
        finishedAt: now,
        number: 1,
        tag: null,
        githubUrl: null,
        commentedIssues: [],
        publishedAt: null,
        publishError: null,
      })),
      // No done release waits for its publish.
      unpublished: vi.fn(async (): Promise<Release[]> => []),
      // The input parses, and done sets publishedAt. Unlike the API, the fake keeps no stored tag, githubUrl or commentedIssues.
      publish: vi.fn(async (id: string, input: PutPublish): Promise<Release> => {
        const p = PutPublish.parse(input);
        return release({
          id,
          status: "done",
          sha: MAIN_SHA,
          number: 1,
          tag: p.tag,
          githubUrl: p.githubUrl,
          commentedIssues: p.commentedIssues,
          publishedAt: p.done ? now : null,
          publishError: p.error,
        });
      }),
    },
    live: {
      get: vi.fn(async (_path: string): Promise<unknown> => ({ ok: true })),
    },
    extractions: {
      record: vi.fn(async (_input: unknown) => extraction()),
      get: vi.fn(async (_id: string) => extraction()),
      file: vi.fn(async (id: string, { leftover, ...input }: { body?: string; leftover?: true } = {}) =>
        extraction({ id, ...input, filing: true, decidedBy: leftover ? "watchtower" : "user" }),
      ),
      link: vi.fn(async (_id: string, input: { issue: string }) => extraction({ status: "filed", issue: input.issue })),
      fail: vi.fn(async (_id: string, input: { wakeupId: string; error: string }) => extraction({ error: input.error })),
      fixed: vi.fn(async (id: string, input: { runId: string; sha: string }) => extraction({ id, status: "fixed", sha: input.sha })),
      pendingHints: vi.fn(async (_question: string): Promise<PendingExtractionHint[]> => []),
      addHint: vi.fn(async (extractionId: string, input: CreateExtractionHint): Promise<ExtractionHint> => ({
        extractionId,
        ...input,
        answer: extractionHintAnswer(input.probabilities),
        createdAt: now,
      })),
    },
    replyRounds: {
      send: vi.fn(async (id: string): Promise<ReplyRound> => replyRound({ id, status: "sending" })),
      // The rule of the API: a failed round needs an error, and posted replies get postedAt.
      finish: vi.fn(async (id: string, input: FinishReplyRound): Promise<ReplyRound> => {
        const f = FinishReplyRound.parse(input);
        for (const replyId of f.posted) if (!postedAt.has(replyId)) postedAt.set(replyId, now);
        return { ...stored(replyRound({ id })), status: f.status, error: f.error ?? null };
      }),
      // The rule of the API: the reply gets postedAt, and a posted reply keeps its postedAt.
      posted: vi.fn(async (id: string, input: PostedReply): Promise<Reply> => {
        const { replyId } = PostedReply.parse(input);
        if (!postedAt.has(replyId)) postedAt.set(replyId, now);
        return { ...replyRound({ id }).replies[0]!, id: replyId, postedAt: postedAt.get(replyId)! };
      }),
    },
    drafts: {
      open: vi.fn(async (root: string, input: { runId: string; members: ScopingDraft["members"] }) =>
        draft({ root, ...input }),
      ),
      get: vi.fn(async (_root: string) => draft()),
      save: vi.fn(async (_root: string, input: SaveDraftDocRequest) =>
        draft({
          docs: [
            {
              ref: input.ref,
              action: input.action,
              title: input.title,
              markdown: input.markdown ?? "",
              blockedBy: input.blockedBy ?? [],
              problems: [],
              linearKey: null,
              writtenAt: null,
              relatedAt: null,
              publishedAt: null,
              previous: null,
              linearUpdatedAt: null,
            },
          ],
        }),
      ),
      drop: vi.fn(async (_root: string, _ref: string, _input: { runId: string }) => draft()),
      complete: vi.fn(async (_root: string) => draft({ publishing: true })),
      markDoc: vi.fn(async (_root: string, _ref: string, _input: MarkDraftDoc) => draft()),
      failPublish: vi.fn(async (_root: string, input: FailPublish) => draft({ publishFailure: input.failure })),
      published: vi.fn(async (_root: string, _input: FinishPublish) => draft({ completedAt: now })),
      readChanges: vi.fn(async (_root: string, _input: { runId: string }) => draft()),
    },
    sightings: {
      pendingHints: vi.fn(async (_options?: { team?: string }): Promise<PendingHint[]> => []),
      addHint: vi.fn(async (sightingId: string, input: CreateSightingHint): Promise<SightingHint> => ({
        sightingId,
        forUpdatedAt: input.forUpdatedAt,
        model: input.model,
        pDev: input.pDev,
        answer: hintAnswer(input.pDev),
        createdAt: now,
      })),
    },
    bundles: {
      // A version of a bundle by its number (ADR 0034).
      version: vi.fn(async (bundle: string, number: number): Promise<BundleVersion> => bundleVersion({ id: `bv-${bundle}-${number}`, bundle, number })),
    },
    teams: {
      // The current version of the bundle of the team (ADR 0034).
      bundle: vi.fn(async (_team: string, _options?: unknown): Promise<BundleVersion> => bundleVersion()),
    },
    wakeups: {
      pending: vi.fn(async (_params?: { kind?: "ops"; team?: string }): Promise<Wakeup[]> => []),
      ack: vi.fn(async (_id: string, _input?: { delivered?: boolean; refused?: boolean }) => ({ ...wakeup() })),
    },
  };
  // A claim with forced=true goes to forcedClaim, and one with chat=true to chatClaim. The proxies read fake at each
  // call, so a test can replace a mock.
  const runs = new Proxy(fake.runs, {
    get: (target, key, receiver) =>
      key === "claim"
        ? ({ forced, chat, ...query }: { forced?: true; chat?: true; runner?: string; kind?: "ops"; skipDev?: true } = {}) =>
            forced ? target.forcedClaim(query) : chat ? target.chatClaim(query) : target.claim(query)
        : Reflect.get(target, key, receiver),
  });
  const client = new Proxy(fake, { get: (target, key, receiver) => (key === "runs" ? runs : Reflect.get(target, key, receiver)) });
  return { fake, client: client as unknown as Client & TeamClient, lease, drain, stored };
}

// The runs of a fake api as raw JSON, read by the real client: list parses the whole list strictly, and
// listReadable and get parse each row, as the contract does. Thus a row with an unknown kind is unreadable, and
// list throws on it. The list filters by issue and by status. A row has no team: the api reads the team from the
// watch. So the list does not filter by team, and lists gets the query of each list, for a check of its team.
// get answers 404 for a run that is not in rows.
export function serveRuns(fake: ReturnType<typeof fakeClient>["fake"], rows: unknown[]): { lists: URLSearchParams[] } {
  const lists: URLSearchParams[] = [];
  const field = (x: unknown, key: string) => (x !== null && typeof x === "object" ? (x as Record<string, unknown>)[key] : undefined);
  const api = createClient({
    baseUrl: "http://api",
    fetch: (async (url: string) => {
      const { pathname: path, searchParams } = new URL(url);
      if (path === "/runs") {
        lists.push(searchParams);
        const match = (key: string) => (x: unknown) => searchParams.get(key) === null || field(x, key) === searchParams.get(key);
        return Response.json(rows.filter(match("issue")).filter(match("status")));
      }
      const runId = decodeURIComponent(path.slice("/runs/".length));
      const found = rows.find((x) => field(x, "id") === runId);
      return found === undefined ? Response.json({ error: "run not found" }, { status: 404 }) : Response.json(found);
    }) as unknown as typeof fetch,
  });
  fake.runs.list.mockImplementation((params) => api.runs.list(params as { issue?: string; status?: RunStatus; team?: string }));
  fake.runs.listReadable.mockImplementation((params) => api.runs.listReadable(params));
  fake.runs.get.mockImplementation((id) => api.runs.get(id));
  return { lists };
}

export type Script = (ctx: {
  options: Options;
  tools: Toolset;
  call: (name: string, args: Record<string, unknown>) => Promise<unknown>;
}) => AsyncGenerator<SDKMessage>;

// A stand-in for the Agent SDK query. It runs a script with the real watchtower tools.
export function fakeQuery(script: Script) {
  const calls: { prompt: string; options: Options }[] = [];
  let tools: Toolset | undefined;
  const toolset: typeof createToolset = (ctx) => (tools = createToolset(ctx));
  const query: QueryFn = (params) => {
    calls.push(params);
    const current = tools!;
    const call = (name: string, args: Record<string, unknown>) =>
      current.tools.find((t) => t.name === name)!.handler(args, {});
    return script({ options: params.options, tools: current, call });
  };
  return { query, toolset, calls };
}

// mcpServers: the MCP servers of the session and their status, as Claude Code gives them.
export function init(sdkSessionId: string, mcpServers: { name: string; status: string }[] = []): SDKMessage {
  return { type: "system", subtype: "init", session_id: sdkSessionId, mcp_servers: mcpServers } as SDKMessage;
}

// The input of an ask_question call with the options a and b, and the recommendation a.
export function askInput(question: string, a: string, b: string) {
  return { question, options: [{ key: "a", label: a }, { key: "b", label: b }], recommendation: "a" };
}

// A script of one turn: the given tool calls in order, then the result.
export function calling(...made: [name: string, args: Record<string, unknown>][]): Script {
  return async function* ({ call }) {
    yield init("sdk-1");
    for (const [name, args] of made) await call(name, args);
    yield result();
  };
}

// A message of the main agent, or of the subagent that the Agent call `parent` started.
export function assistant(content: unknown[], parent: string | null = null): SDKMessage {
  return { type: "assistant", message: { content }, parent_tool_use_id: parent, session_id: "sdk-1" } as SDKMessage;
}

export function result(over: Record<string, unknown> = {}): SDKMessage {
  return {
    type: "result",
    subtype: "success",
    is_error: false,
    result: "ok",
    session_id: "sdk-1",
    ...over,
  } as SDKMessage;
}

// The modelUsage of one model in a result message, as the SDK gives it.
export function modelUsage(over: Partial<ModelUsage> = {}): ModelUsage {
  return {
    inputTokens: 100,
    outputTokens: 20,
    cacheReadInputTokens: 3000,
    cacheCreationInputTokens: 400,
    webSearchRequests: 0,
    costUSD: 0.05,
    contextWindow: 200_000,
    maxOutputTokens: 32_000,
    costBasis: "list",
    ...over,
  };
}

// The waits of retryPost in this test: 1 ms for each wait of POST_WAITS_MS, not 1 s and 2 s on real timers.
export function shortPostWaits() {
  postWaits.ms = POST_WAITS_MS.map(() => 1);
  onTestFinished(() => {
    postWaits.ms = POST_WAITS_MS;
  });
}

export function deferred() {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => (resolve = r));
  return { promise, resolve };
}

// Resolves after each promise that can settle now has settled: Node runs all microtasks before an
// immediate. A test awaits it before it asserts that something did not happen, with no wait on a clock.
export function settled(): Promise<void> {
  return new Promise((r) => setImmediate(r));
}

// The runner context of a factory test: the team WT in /repo on main, an empty env, a lifecycle whose checks stay false,
// Date.now and no log. A test gives the parts that it checks. The client and the ports take the fake of the test as it is.
export function fakeContext(
  over: Partial<Omit<RunnerContext, "client" | "linear" | "github" | "lifecycle">> & {
    client?: unknown;
    linear?: unknown;
    github?: unknown;
    lifecycle?: Partial<Lifecycle>;
  } = {},
): RunnerContext {
  const { client = {}, linear = fakeLinear(), github = fakeGitHub(), lifecycle, ...rest } = over;
  return {
    team: "WT",
    root: "/repo",
    prBase: "main",
    env: {},
    runner: RUNNER_ID,
    now: Date.now,
    log: () => {},
    ...rest,
    client: client as TeamClient,
    linear: linear as RunnerContext["linear"],
    github: github as RunnerContext["github"],
    lifecycle: { stopped: () => false, leaseGone: () => false, leaseLapsed: () => false, ...lifecycle },
  };
}

// A stand-in for the /proc port. Each killRun finds no process of the run, unless a test sets its result.
export function fakeProcesses() {
  return { killRun: vi.fn(async (_runId: string): Promise<KillResult> => ({ killed: [], left: [], children: [] })) };
}

// The input of a runner report of the claim, as the runner of the tests sends it: no repo, and the contract version of
// the runner (ADR 0033).
export const claimReport = (report: Pick<ReportRunner, "claimStop" | "usageLimit">) => ({ ...report, openPrs: expect.toBeOneOf([null, expect.any(Object)]), repo: null, contract: CONTRACT_VERSION, host: null, code: null, targetRepo: expect.toBeOneOf([null, expect.any(Object)]), linear: expect.toBeOneOf([null, expect.any(Object)]), runner: expect.any(String), slots: { maxRuns: expect.any(Number), active: expect.any(Number), forced: expect.any(Number), chats: expect.any(Number) } });

// The team option of each call of the runner of WT to a route of one team (teamClient).
export const WT = { team: "WT" } as const;

// The claim stop and the usage limit of each runner report. The repo, the contract version and the team are the same on
// each report: the tests of the report check them.
export const claimCalls = (report: { mock: { calls: unknown[][] } }) =>
  report.mock.calls.map(([input]) => {
    const { claimStop, usageLimit } = input as ReportRunner;
    return [{ claimStop, usageLimit }];
  });
// The file system of the bundle root in memory: each path to its content and mode.
export function memoryBundleFs() {
  const files = new Map<string, { content: string; mode: number }>();
  const under = (dir: string) => [...files.keys()].filter((path) => path.startsWith(`${dir}/`));
  const fs: BundleFs & { files: typeof files; dirs: (root: string) => string[] } = {
    files,
    write: async (path, content, mode) => void files.set(path, { content, mode }),
    remove: async (path) => {
      files.delete(path);
      for (const p of under(path)) files.delete(p);
    },
    list: async (dir) => [...new Set(under(dir).map((path) => path.slice(dir.length + 1).split("/")[0]!))],
    // The directories in the root.
    dirs: (root) => [...new Set(under(root).map((path) => path.slice(root.length + 1).split("/")[0]!))],
  };
  return fs;
}

// A settings version of WT, as GET /teams/WT/settings gives it (ADR 0036).
export function settingsVersion(number: number, over: Partial<TeamSettings> = {}): SettingsVersion {
  return {
    id: `00000000-0000-4000-8000-${String(number).padStart(12, "0")}`,
    team: "WT",
    number,
    note: "",
    createdAt: "2026-11-14T00:00:00.000Z",
    settings: { ...DEFAULT_TEAM_SETTINGS, ...over },
  };
}

// The settings of the team over a fake api: each read gives the version of the last write, or throws the error of
// fail. write sets a new version and reads it, as a change of the settings topic does. The start read is done, as serve
// does it before the runner.
export async function storeSettings(first: Partial<TeamSettings> = {}) {
  let next: SettingsVersion = settingsVersion(1, first);
  let error: Error | null = null;
  const read = vi.fn(async () => {
    if (error) throw error;
    return next;
  });
  const lines: string[] = [];
  const settings = createTeamSettings({ team: "WT", read, log: (line) => lines.push(line) });
  await settings.start();
  return {
    settings,
    read,
    lines,
    // Sets the next version. It does not read it: a change of the stream or a refresh does.
    put(over: Partial<TeamSettings>) {
      next = settingsVersion(next.number + 1, { ...next.settings, ...over });
    },
    // A new version that the runner reads at once.
    async write(over: Partial<TeamSettings>) {
      this.put(over);
      await settings.refresh();
    },
    fail(err: Error | null) {
      error = err;
    },
  };
}

// A RunnerRepos with a target that the test sets. The read of a pass gives the next target of set, else the target,
// with no read of git or gh. mode("failed") or mode("waited") makes each read of a pass fail or wait, with the last
// target. read counts the reads: one at most for each pass. origin gives the target for each checkout, until the test
// sets another value.
export function fixedRepos(target: string | null, why?: string) {
  let current = target;
  let next: string | null = null;
  let outcome: TargetRead["read"] = "ok";
  const read = vi.fn(async (): Promise<TargetRead> => {
    if (outcome !== "ok") return { target: current, read: outcome };
    if (next !== null) current = next;
    next = null;
    return { target: current, read: "ok" };
  });
  const repos = {
    target: () => current,
    ...(why && { why }),
    pass: vi.fn((_name: string): TargetPass => {
      let once: Promise<TargetRead> | undefined;
      return { read: () => (once ??= read()) };
    }),
    origin: vi.fn(async (_cwd: string): Promise<string | null> => current),
    read,
    // The name that the next read reads, as after a rename of the repo on GitHub.
    set: (name: string) => {
      next = name;
    },
    // How each later read of a pass ends.
    mode: (m: TargetRead["read"]) => {
      outcome = m;
    },
  };
  return repos satisfies RunnerRepos;
}
