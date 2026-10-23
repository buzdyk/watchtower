import type { Question, Run, Session } from "@watchtower/contract";

export function question(overrides: Partial<Question> = {}): Question {
  return {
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
  };
}

export function session(overrides: Partial<Session> = {}): Session {
  return {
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
  };
}

export function run(overrides: Partial<Run> = {}): Run {
  return {
    id: "r1",
    issue: "WT-12",
    kind: "scoping",
    mode: "autonomous",
    status: "queued",
    sessionId: null,
    worktree: null,
    branch: null,
    prUrl: null,
    error: null,
    createdAt: "2026-10-20T10:00:00.000Z",
    updatedAt: "2026-10-20T10:00:00.000Z",
    claimedAt: null,
    ...overrides,
  };
}
