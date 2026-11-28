import {
  Activity,
  Ask,
  Bundle,
  BundleVersion,
  BundleVersionSummary,
  ChatListItem,
  ChatWithRuns,
  DEFAULT_TEAM_SETTINGS,
  Check,
  DoneWatch,
  DraftDoc,
  Extraction,
  ExtractionHint,
  FeedEvent,
  Finding,
  FindingAnswer,
  FindingVerdict,
  InProgressWatch,
  Issue,
  Message,
  Question,
  Reply,
  ReplyRound,
  Review,
  Run,
  RunDocument,
  RunnerState,
  ScopingDraft,
  Search,
  SettingsVersion,
  Sighting,
  SightingHint,
  Stacks,
  Suggestion,
  TeamToken,
  UsageTotals,
  Watch,
  bundleSkills,
} from "@watchtower/contract";

// Each fixture goes through the contract schema, so a test cannot stub a payload the API
// would never send.

// The default team of a row whose test gives a key and no team: the prefix of the key. A test of a team that syncs the
// issues of another Linear team (NS with DEV-n keys) gives the team.
const prefixOf = (key: string | null | undefined, fallback: string) => (key ? key.slice(0, key.lastIndexOf("-")) : fallback);

export function question(overrides: Partial<Question> = {}): Question {
  return Question.parse({
    id: "q1",
    runId: "r1",
    watchId: "w1",
    chatId: null,
    issue: "WT-12",
    team: prefixOf(overrides.issue, "WT"),
    question: "Which store holds agent messages?",
    options: [
      { key: "sqlite", label: "SQLite file", description: "One file next to the API." },
      { key: "linear", label: "Linear agent sessions", description: null },
    ],
    recommendation: "sqlite",
    context: "The runner needs to resume sessions after a restart.",
    status: "open",
    // An open question waits, as when its run is not stopped and its watch is not done.
    waits: (overrides.status ?? "open") === "open",
    answer: null,
    adr: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    ...overrides,
  });
}

// The sums of the usage rows of a run or a watch.
export function usage(overrides: Partial<UsageTotals> = {}): UsageTotals {
  return UsageTotals.parse({
    inputTokens: 1_234_567,
    outputTokens: 45_600,
    cacheReadTokens: 3_000_000,
    cacheCreationTokens: 400_000,
    costUsd: 4.1,
    queries: 3,
    ...overrides,
  });
}

export function run(overrides: Partial<Run> = {}): Run {
  return Run.parse({
    id: "r1",
    watchId: "w1",
    chatId: null,
    issue: "WT-12",
    kind: "scoping",
    prompt: "",
    status: "queued",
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
    createdAt: "2026-10-20T10:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    statusAt: "2026-10-20T10:00:00.000Z",
    claimedAt: null,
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
    ...overrides,
  });
}

export function message(overrides: Partial<Message> = {}): Message {
  return Message.parse({
    id: "m1",
    watchId: "w1",
    chatId: null,
    author: "agent",
    runId: "r1",
    text: "Reading the API routes.",
    subagent: null,
    note: false,
    createdAt: "2026-10-20T09:59:00.000Z",
    withdrawnAt: null,
    ...overrides,
  });
}

export function watch(overrides: Partial<Watch> = {}): Watch {
  return Watch.parse({
    id: "w1",
    issue: "WT-12",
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
    ...overrides,
  });
}

export function extraction(overrides: Partial<Extraction> = {}): Extraction {
  return Extraction.parse({
    id: "e1",
    watchId: "w1",
    chatId: null,
    runId: "r1",
    title: "Retry the Linear sync",
    body: "It stops after one error.",
    team: "WT",
    status: "unfiled",
    issue: null,
    createdAt: "2026-10-20T10:02:00.000Z",
    filing: false,
    error: null,
    sha: null,
    startedWatchId: null,
    startedChatId: null,
    hint: null,
    decidedBy: null,
    decidedAt: null,
    ...overrides,
  });
}

export function ask(overrides: Partial<Ask> = {}): Ask {
  return Ask.parse({
    id: "k1",
    watchId: "w1",
    chatId: null,
    runId: "r1",
    title: "Merge PR #12",
    body: "The checks pass. Only you can merge it.",
    status: "open",
    url: null,
    urlLabel: null,
    watchIssue: "WT-1",
    watchIssueTitle: "Sync the issues",
    runKind: "dev",
    startedChatId: null,
    createdAt: "2026-10-20T10:04:00.000Z",
    closedAt: null,
    ...overrides,
  });
}

export function check(overrides: Partial<Check> = {}): Check {
  return Check.parse({
    id: "c1",
    watchId: "w1",
    runId: "r1",
    title: "The Asks page lists the asks",
    body: "GET /asks gives 200 with a list.",
    status: "waiting",
    releaseId: null,
    checkRunId: null,
    resultBody: null,
    extractionId: null,
    askId: null,
    createdAt: "2026-10-20T10:05:00.000Z",
    doneAt: null,
    ...overrides,
  });
}

export function runDocument(overrides: Partial<RunDocument> = {}): RunDocument {
  return RunDocument.parse({
    runId: "r1",
    watchId: "w1",
    issue: "WT-12",
    documentId: "d1",
    url: "https://linear.app/wt/document/plan-d1",
    title: "Plan",
    action: "created",
    createdAt: "2026-10-20T10:05:00.000Z",
    updatedAt: "2026-10-20T10:05:00.000Z",
    ...overrides,
  });
}

export function search(overrides: Partial<Search> = {}): Search {
  return Search.parse({
    id: "se1",
    watchId: "w1",
    chatId: null,
    runId: "r1",
    question: "Does zod 4 keep .strict() on objects?",
    status: "done",
    summary: "Yes. A strict object still refuses unknown keys.",
    sources: [{ url: "https://zod.dev/api", title: "Zod API", overview: "The page lists .strict() on objects." }],
    queries: ["zod 4 strict object"],
    fetched: ["https://zod.dev/api", "https://zod.dev/v4"],
    error: null,
    injection: null,
    createdAt: "2026-10-20T10:05:00.000Z",
    ...overrides,
  });
}

export function sighting(overrides: Partial<Sighting> = {}): Sighting {
  return Sighting.parse({
    id: "si1",
    issue: "WT-30",
    team: prefixOf(overrides.issue, "WT"),
    status: "open",
    message: null,
    watchId: null,
    createdAt: "2026-10-20T09:30:00.000Z",
    decidedAt: null,
    issueTitle: "Show the new issues in the inbox",
    issueDescription: "## What\n\nList the open sightings.",
    issueStatus: "Todo",
    issueBlockers: [],
    hint: null,
    ...overrides,
  });
}

export function extractionHint(overrides: Partial<ExtractionHint> = {}): ExtractionHint {
  return ExtractionHint.parse({
    extractionId: "e1",
    question: "extraction@v1",
    model: "jev-latest@1.14.0",
    probabilities: { file: 0.02, drop: 0.94, fix: 0.02, scope: 0.01, dev: 0.01 },
    answer: "drop",
    createdAt: "2026-10-20T10:03:00.000Z",
    ...overrides,
  });
}

export function sightingHint(overrides: Partial<SightingHint> = {}): SightingHint {
  return SightingHint.parse({
    sightingId: "si1",
    forUpdatedAt: "2026-10-20T09:00:00.000Z",
    model: "jev-latest@1.14.0",
    pDev: 0.94,
    answer: "dev",
    createdAt: "2026-10-20T09:31:00.000Z",
    ...overrides,
  });
}

export function issue(overrides: Partial<Issue> = {}): Issue {
  return Issue.parse({
    key: "WT-40",
    team: prefixOf(overrides.key, "WT"),
    title: "Show the done issues",
    status: "Done",
    parent: null,
    labels: [],
    description: "",
    prs: [],
    closedAt: "2026-10-20T12:00:00.000Z",
    updatedAt: "2026-10-20T12:00:00.000Z",
    syncedAt: "2026-10-20T12:01:00.000Z",
    blockers: [],
    ...overrides,
  });
}

export function draftDoc(overrides: Partial<DraftDoc> = {}): DraftDoc {
  return DraftDoc.parse({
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
    linearUpdatedAt: "2026-10-20T09:00:00.000Z",
    ...overrides,
  });
}

export function draft(overrides: Partial<ScopingDraft> = {}): ScopingDraft {
  return ScopingDraft.parse({
    root: "WT-12",
    runId: "r1",
    members: [{ key: "WT-12", updatedAt: "2026-10-20T09:00:00.000Z" }],
    docs: [],
    completedAt: null,
    updatedAt: "2026-10-20T10:03:00.000Z",
    publishing: false,
    publishFailure: null,
    outdated: null,
    ...overrides,
  });
}

export function inProgressWatch(overrides: Partial<InProgressWatch> = {}): InProgressWatch {
  return InProgressWatch.parse({
    ...watch(),
    issueTitle: "Sync the issues",
    issueStatus: "In Progress",
    runCount: 1,
    doneRuns: 0,
    latestRun: run(),
    branch: null,
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
    ...overrides,
  });
}

// A done issue watch, marked done. With issue: null, a done ops watch: one run of the action runner. The api gives
// no issue title and no Linear status to a watch without an issue.
export function doneWatch(overrides: Partial<DoneWatch> = {}): DoneWatch {
  const ops = overrides.issue === null;
  return DoneWatch.parse({
    ...watch({ doneAt: "2026-10-20T12:05:00.000Z" }),
    issueTitle: ops ? null : "Sync the issues",
    issueStatus: ops ? null : "Done",
    firstRunKind: ops ? "ops" : "scoping",
    ops: ops && (overrides.firstRunKind ?? "ops") === "ops" ? { action: "runner", status: "done", tag: null } : null,
    runCount: ops ? 1 : 3,
    doneHow: "user",
    ...overrides,
  });
}

export function suggestion(overrides: Partial<Suggestion> = {}): Suggestion {
  return Suggestion.parse({
    id: "s1",
    watchId: "w1",
    chatId: null,
    runId: "r1",
    items: [{ issue: "WT-20", summary: "It unblocks the proofs in runs." }],
    createdAt: "2026-10-20T10:01:00.000Z",
    ...overrides,
  });
}

export function activity(overrides: Partial<Activity> = {}): Activity {
  return Activity.parse({
    id: "a1",
    runId: "r1",
    kind: "tool",
    tool: "Bash",
    summary: "pnpm test",
    status: "ok",
    durationMs: 1200,
    inputHash: null,
    outputHash: null,
    toolUseId: "toolu_1",
    agent: null,
    at: "2026-10-20T10:00:05.000Z",
    createdAt: "2026-10-20T10:00:05.000Z",
    ...overrides,
  });
}

export function reply(overrides: Partial<Reply> = {}): Reply {
  return Reply.parse({
    id: "rp1",
    roundId: "rr1",
    threadId: "PRRT_1",
    pr: 9,
    path: "src/a.ts",
    label: "B1",
    triage: "fix",
    body: "Fixed in abc1234.",
    resolve: true,
    dropped: false,
    postedAt: null,
    ...overrides,
  });
}

// A draft round of the answer run r1 on PR 9, with one reply.
export function replyRound(overrides: Partial<ReplyRound> = {}): ReplyRound {
  return ReplyRound.parse({
    id: "rr1",
    watchId: "w1",
    runId: "r1",
    repo: "buzdyk/watchtower",
    pr: 9,
    headSha: "a".repeat(40),
    pushSha: "b".repeat(40),
    status: "draft",
    error: null,
    replies: [reply()],
    createdAt: "2026-10-20T10:10:00.000Z",
    ...overrides,
  });
}

// An open review round of the reviewer run r1 on PR 9, with no findings.
export function review(overrides: Partial<Review> = {}): Review {
  return Review.parse({
    id: "rv1",
    repo: "buzdyk/watchtower",
    pr: 9,
    headSha: "a".repeat(40),
    reviewerRunId: "r1",
    coversSha: null,
    findings: [],
    createdAt: "2026-10-20T10:10:00.000Z",
    ...overrides,
  });
}

// An open blocking finding B1 of the round rv1 on lines 10 to 12 of the head, with no thread.
export function finding(overrides: Partial<Finding> = {}): Finding {
  return Finding.parse({
    id: "f1",
    reviewId: "rv1",
    label: "B1",
    severity: "blocking",
    path: "packages/api/src/app.ts",
    line: 10,
    endLine: 12,
    side: "RIGHT",
    scenario: "A run with no PR gets a 500.",
    fix: "Give a 409 with the reason.",
    pinningTest: null,
    status: "open",
    answers: [],
    verdicts: [],
    createdAt: "2026-10-20T10:11:00.000Z",
    ...overrides,
  });
}

// An answer with triage answer on the finding f1.
export function findingAnswer(overrides: Partial<FindingAnswer> = {}): FindingAnswer {
  return FindingAnswer.parse({
    id: "fa1",
    findingId: "f1",
    triage: "answer",
    body: "The route already gives a 409.",
    fixedIn: null,
    pinningTest: null,
    linkedIssue: null,
    extractionId: null,
    extractionStatus: null,
    authorRunId: "r2",
    createdAt: "2026-10-20T10:12:00.000Z",
    ...overrides,
  });
}

// An accepted verdict on the finding f1.
export function findingVerdict(overrides: Partial<FindingVerdict> = {}): FindingVerdict {
  return FindingVerdict.parse({
    id: "fv1",
    findingId: "f1",
    verdict: "accepted",
    body: "Right.",
    authorRunId: "r1",
    createdAt: "2026-10-20T10:13:00.000Z",
    ...overrides,
  });
}

export function feedEvent(overrides: Partial<FeedEvent> = {}): FeedEvent {
  return FeedEvent.parse({
    id: "run:r1-done",
    at: "2026-10-20T12:00:00.000Z",
    actor: "agent",
    kind: "run-done",
    watchId: "w1",
    chatId: null,
    watchTitle: "Store the runs",
    issue: "WT-12",
    text: "Scoping run done in 5 min.",
    detail: null,
    prUrl: null,
    waiting: false,
    ...overrides,
  });
}

type StackRow = Stacks["stacks"][number];

// One worktree stack of the snapshot of GET /stacks, with no run and one running service.
export function stackRow(overrides: Partial<StackRow> = {}): StackRow {
  return {
    project: "wt-1",
    worktree: "/repo/.worktrees/wt-1",
    runId: null,
    services: [{ name: "api", state: "running", health: null }],
    error: null,
    run: null,
    ...overrides,
  };
}

// The run of a stack, of an open watch.
export function stackRun(overrides: Partial<NonNullable<StackRow["run"]>> = {}): NonNullable<StackRow["run"]> {
  return { id: "r1", watchId: "w1", issue: "WT-12", kind: "dev", status: "running", watchDone: false, ...overrides };
}

// A snapshot of GET /stacks, reported now.
export function stacks(overrides: Partial<Stacks> = {}): Stacks {
  return Stacks.parse({ reportedAt: new Date().toISOString(), error: null, stacks: [], ...overrides });
}

// Version 2 of the bundle wt: a skill and a script.
export function bundleVersion(overrides: Partial<BundleVersion> = {}): BundleVersion {
  return BundleVersion.parse({
    id: "bv2",
    bundle: "wt",
    number: 2,
    note: "Shorter grill",
    createdAt: "2026-11-13T10:00:00.000Z",
    files: [
      { path: "docs/skills/grill-pr/SKILL.md", content: "# Grill\n\nRead the diff.\n", executable: false },
      { path: "scripts/prose-lint", content: "#!/bin/sh\necho lint\n", executable: true },
    ],
    ...overrides,
  });
}

// The summary of a version, as in the list of the versions.
export function bundleSummary(overrides: Partial<BundleVersionSummary> = {}): BundleVersionSummary {
  const { files: _, ...summary } = bundleVersion();
  return BundleVersionSummary.parse({ ...summary, ...overrides });
}

// The bundle wt with version 2 current, the bundle of WT. The count of the files and the skills come from version 2.
export function bundle(overrides: Partial<Bundle> = {}): Bundle {
  const paths = bundleVersion().files.map((f) => f.path);
  return Bundle.parse({ name: "wt", current: bundleSummary(), files: paths.length, skills: bundleSkills(paths), teams: ["WT"], ...overrides });
}

// Version 2 of the settings of WT: version 1 with autoMerge rules.
export function settingsVersion(overrides: Partial<SettingsVersion> = {}): SettingsVersion {
  return SettingsVersion.parse({
    id: "sv2",
    team: "WT",
    number: 2,
    note: "Merge by the rules",
    createdAt: "2026-11-14T10:00:00.000Z",
    settings: { ...DEFAULT_TEAM_SETTINGS, autoMerge: "rules" },
    ...overrides,
  });
}

// A runner of the team with no report and no lease: the team is one of the teams of GET /runners.
export function runnerState(team: string, overrides: Partial<RunnerState> = {}): RunnerState {
  return RunnerState.parse({ team, report: null, lease: null, drain: null, heartbeatAt: null, ...overrides });
}

// A chat (ADR 0038) with its runs, open by default.
export function chatWithRuns(overrides: Partial<ChatWithRuns> = {}): ChatWithRuns {
  return ChatWithRuns.parse({
    id: "c1",
    team: "WT",
    startedBy: "user",
    createdAt: "2026-10-20T10:00:00.000Z",
    closedAt: null,
    extractionId: null,
    askId: null,
    title: "Look into the logs",
    titleSource: "prompt",
    titleRefreshing: false,
    extractions: { filed: 0, total: 0 },
    runs: [run({ id: "r9", watchId: null, chatId: "c1", issue: null, kind: "chat", status: "done", prompt: "Look into the logs", sdkSessionId: "sdk-9" })],
    suggestions: [],
    searches: [],
    messageWaits: false,
    latestRunUnstarted: false,
    ...overrides,
  });
}

export function chatListItem(overrides: Partial<ChatListItem> = {}): ChatListItem {
  return ChatListItem.parse({
    id: "c1",
    team: "WT",
    startedBy: "user",
    createdAt: "2026-10-20T10:00:00.000Z",
    closedAt: null,
    extractionId: null,
    askId: null,
    title: "Look into the logs",
    titleSource: "prompt",
    titleRefreshing: false,
    extractions: { filed: 0, total: 0 },
    latestRun: { status: "done", stoppedAt: null, error: null },
    ...overrides,
  });
}

// A team token of NS that is not revoked.
export function teamToken(overrides: Partial<TeamToken> = {}): TeamToken {
  return TeamToken.parse({
    id: "6f1c2d3e-4a5b-4c6d-8e7f-0a1b2c3d4e5f",
    team: "NS",
    repo: null,
    createdAt: "2026-11-20T10:00:00.000Z",
    revokedAt: null,
    ...overrides,
  });
}
