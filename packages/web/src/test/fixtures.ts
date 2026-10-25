import {
  DraftDoc,
  Extraction,
  InProgressWatch,
  Issue,
  Message,
  Question,
  RunWithSession,
  ScopingDraft,
  Session,
  Sighting,
  SightingHint,
  Watch,
} from "@watchtower/contract";

// Each fixture goes through the contract schema, so a test cannot stub a payload the API
// would never send.

export function question(overrides: Partial<Question> = {}): Question {
  return Question.parse({
    id: "q1",
    sessionId: "s1",
    issue: "WT-12",
    question: "Which store holds agent messages?",
    options: [
      { key: "sqlite", label: "SQLite file", description: "One file next to the API." },
      { key: "linear", label: "Linear agent sessions", description: null },
    ],
    recommendation: "sqlite",
    context: "The runner needs to resume sessions after a restart.",
    status: "open",
    answer: null,
    adr: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    ...overrides,
  });
}

export function session(overrides: Partial<Session> = {}): Session {
  return Session.parse({
    id: "s1",
    issue: "WT-12",
    kind: "scoping",
    status: "running",
    worktree: null,
    summary: "Reading the API routes",
    sdkSessionId: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    lastHeartbeatAt: new Date(Date.now() - 3 * 60_000).toISOString(),
    ...overrides,
  });
}

// A run with its session, as the watch page gets it. The run without a session also fits a Run.
export function run(overrides: Partial<RunWithSession> = {}): RunWithSession {
  return RunWithSession.parse({
    id: "r1",
    watchId: "w1",
    issue: "WT-12",
    kind: "scoping",
    prompt: "",
    status: "queued",
    sessionId: null,
    worktree: null,
    branch: null,
    prUrl: null,
    error: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    claimedAt: null,
    session: null,
    ...overrides,
  });
}

export function message(overrides: Partial<Message> = {}): Message {
  return Message.parse({
    id: "m1",
    watchId: "w1",
    author: "agent",
    runId: "r1",
    text: "Reading the API routes.",
    createdAt: "2026-10-20T09:59:00.000Z",
    ...overrides,
  });
}

export function watch(overrides: Partial<Watch> = {}): Watch {
  return Watch.parse({
    id: "w1",
    issue: "WT-12",
    createdAt: "2026-10-20T10:00:00.000Z",
    doneAt: null,
    ...overrides,
  });
}

export function extraction(overrides: Partial<Extraction> = {}): Extraction {
  return Extraction.parse({
    id: "e1",
    watchId: "w1",
    runId: "r1",
    title: "Retry the Linear sync",
    body: "It stops after one error.",
    team: "WT",
    status: "unfiled",
    issue: null,
    createdAt: "2026-10-20T10:02:00.000Z",
    filing: false,
    error: null,
    ...overrides,
  });
}

export function sighting(overrides: Partial<Sighting> = {}): Sighting {
  return Sighting.parse({
    id: "si1",
    issue: "WT-30",
    status: "open",
    message: null,
    watchId: null,
    createdAt: "2026-10-20T09:30:00.000Z",
    decidedAt: null,
    issueTitle: "Show the new issues in the inbox",
    issueStatus: "Todo",
    hint: null,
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
    team: "WT",
    title: "Show the done issues",
    status: "Done",
    parent: null,
    labels: [],
    description: "",
    prs: [],
    closedAt: "2026-10-20T12:00:00.000Z",
    updatedAt: "2026-10-20T12:00:00.000Z",
    syncedAt: "2026-10-20T12:01:00.000Z",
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
    publishedAt: null,
    previous: null,
    linearUpdatedAt: "2026-10-20T09:00:00.000Z",
    ...overrides,
  });
}

export function draft(overrides: Partial<ScopingDraft> = {}): ScopingDraft {
  return ScopingDraft.parse({
    root: "WT-12",
    sessionId: "s1",
    members: [{ key: "WT-12", updatedAt: "2026-10-20T09:00:00.000Z" }],
    docs: [],
    completedAt: null,
    updatedAt: "2026-10-20T10:03:00.000Z",
    ...overrides,
  });
}

export function inProgressWatch(overrides: Partial<InProgressWatch> = {}): InProgressWatch {
  return InProgressWatch.parse({
    ...watch(),
    issueTitle: "Sync the issues",
    issueStatus: "In Progress",
    prompt: "",
    runCount: 1,
    latestRun: run(),
    prUrl: null,
    openQuestions: 0,
    unfiledExtractions: 0,
    messageWaits: false,
    ...overrides,
  });
}
