import { createClient, type Client, type UpsertIssue } from "@watchtower/contract";
import { createApp } from "../src/app.ts";
import { openDb } from "../src/db/index.ts";

export const TOKEN = "test-token";

export function setup({ token = TOKEN }: { token?: string } = {}) {
  const db = openDb(":memory:");
  const app = createApp({ db, token });

  async function call(method: string, path: string, body?: unknown, token: string | null = TOKEN) {
    const headers: Record<string, string> = {};
    if (token !== null) headers.authorization = `Bearer ${token}`;
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await app.request(path, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === "string" ? body : JSON.stringify(body),
    });
    return { status: res.status, body: (res.status === 204 ? null : await res.json()) as any };
  }

  const client = createClient({
    baseUrl: "http://watchtower.test",
    token,
    fetch: (input, init) => Promise.resolve(app.request(input instanceof Request ? input : String(input), init)),
  });

  return { app, db, call, client };
}

export const sessionInput = { issue: "WT-1", kind: "implementation" } as const;

export const questionInput = (sessionId: string) => ({
  sessionId,
  issue: "WT-1",
  question: "Which store?",
  options: [
    { key: "a", label: "SQLite" },
    { key: "b", label: "Postgres" },
  ],
  recommendation: "a",
});

export const reviewInput = (reviewerSessionId: string) => ({
  repo: "buzdyk/rental-ledger",
  pr: 7,
  headSha: "abc1234",
  reviewerSessionId,
});

export const findingInput = (label: string) => ({
  label,
  severity: label.startsWith("B") ? "blocking" : "non-blocking",
  path: "src/app.ts",
  line: 10,
  scenario: "It breaks.",
  fix: "Fix it.",
});

export const answerInput = (authorSessionId: string) => ({
  triage: "answer",
  body: "This is intended.",
  authorSessionId,
});

// Starts a watch on the issue and returns its first run.
export const startRun = async (client: Client, issue: string) => (await client.watches.create({ issue })).run;

export const issueInput = (over: Partial<UpsertIssue> = {}): UpsertIssue => ({
  key: "WT-1",
  team: "WT",
  title: "Sync the issues",
  status: "Todo",
  parent: null,
  labels: [],
  description: "Keep a copy.",
  prs: [],
  closedAt: null,
  updatedAt: "2026-10-01T00:00:00.000Z",
  ...over,
});
