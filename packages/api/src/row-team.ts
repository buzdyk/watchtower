import type { Team } from "@watchtower/contract";
import { eq } from "drizzle-orm";
import type { AnyPgColumn, PgTable } from "drizzle-orm/pg-core";
import type { Context, MiddlewareHandler } from "hono";
import { tryDecodeURIComponent } from "hono/utils/url";
import { first, type Reader } from "./db/index.ts";
import {
  asks,
  chats,
  checks,
  drafts,
  exchanges,
  extractions,
  findings,
  issues,
  questions,
  releases,
  replies,
  replyRounds,
  reviews,
  runs,
  searches,
  sightings,
  suggestions,
  wakeups,
  watches,
} from "./db/schema.ts";
import { forbidden } from "./http.ts";

// The kinds of row that the team check reads (docs/team-tokens.md, the row table).
export type RowKind =
  | "run"
  | "watch"
  | "chat"
  | "question"
  | "wakeup"
  | "ask"
  | "check"
  | "search"
  | "suggestion"
  | "release"
  | "replyRound"
  | "reply"
  | "review"
  | "finding"
  | "extraction"
  | "sighting"
  | "draft"
  | "exchange";

// The first part of the path of the routes by ID, with the kind of the row of the second part.
const routeKinds: Record<string, RowKind> = {
  runs: "run",
  watches: "watch",
  chats: "chat",
  questions: "question",
  wakeups: "wakeup",
  asks: "ask",
  checks: "check",
  releases: "release",
  "reply-rounds": "replyRound",
  replies: "reply",
  reviews: "review",
  findings: "finding",
  extractions: "extraction",
  sightings: "sighting",
  drafts: "draft",
  exchanges: "exchange",
};

// The rows that have the run in runId.
const runRows = {
  question: questions,
  ask: asks,
  check: checks,
  search: searches,
  suggestion: suggestions,
  release: releases,
  replyRound: replyRounds,
  exchange: exchanges,
} satisfies Partial<Record<RowKind, PgTable & { id: AnyPgColumn; runId: AnyPgColumn }>>;

// The value of one column of the row with the ID, or undefined for no row.
async function columnOf(store: Reader, table: PgTable & { id: AnyPgColumn }, column: AnyPgColumn, id: string): Promise<string | undefined> {
  const row = await first(store.select({ value: column }).from(table).where(eq(table.id, id)).limit(1));
  return row ? (row.value as string) : undefined;
}

// The team of the run: the team of its watch or its chat. Undefined for an unknown run.
export async function runTeam(store: Reader, runId: string): Promise<Team | undefined> {
  const row = await first(
    store
      .select({ watch: watches.team, chat: chats.team })
      .from(runs)
      .leftJoin(watches, eq(watches.id, runs.watchId))
      .leftJoin(chats, eq(chats.id, runs.chatId))
      .where(eq(runs.id, runId))
      .limit(1),
  );
  return row ? (row.watch ?? row.chat ?? undefined) : undefined;
}

// The team of the row of the issue key (WT-1076). Undefined when the store has no row of the key.
export async function issueTeam(store: Reader, key: string | null): Promise<Team | undefined> {
  if (key === null) return undefined;
  return (await first(store.select({ team: issues.team }).from(issues).where(eq(issues.key, key)).limit(1)))?.team;
}

const one = (team: string | undefined): Team[] | undefined => (team === undefined ? undefined : [team]);

const teamsOfRun = async (store: Reader, runId: string | undefined) => one(runId === undefined ? undefined : await runTeam(store, runId));

// The teams of the row of the kind with the ID: a team token of one of them acts on the row. Undefined for an unknown
// row. An extraction has two: the team of its run (the owner) and its team (the target). A draft has the team of its
// run. Before the draft exists, it has the team of the row of its root key, and no team when the store has no row.
export async function rowTeams(store: Reader, kind: RowKind, id: string): Promise<Team[] | undefined> {
  switch (kind) {
    case "run":
      return teamsOfRun(store, id);
    case "watch":
      return one(await columnOf(store, watches, watches.team, id));
    case "chat":
      return one(await columnOf(store, chats, chats.team, id));
    case "reply": {
      const round = await columnOf(store, replies, replies.roundId, id);
      return round === undefined ? undefined : rowTeams(store, "replyRound", round);
    }
    case "review":
      return teamsOfRun(store, await columnOf(store, reviews, reviews.reviewerRunId, id));
    case "finding": {
      const review = await columnOf(store, findings, findings.reviewId, id);
      return review === undefined ? undefined : rowTeams(store, "review", review);
    }
    case "extraction": {
      const row = await first(store.select({ runId: extractions.runId, team: extractions.team }).from(extractions).where(eq(extractions.id, id)).limit(1));
      if (!row) return undefined;
      const owner = await runTeam(store, row.runId);
      return owner === undefined ? [row.team] : [owner, row.team];
    }
    case "sighting":
      return one(await columnOf(store, sightings, sightings.team, id));
    case "draft": {
      const draft = await first(store.select({ runId: drafts.runId }).from(drafts).where(eq(drafts.root, id)).limit(1));
      return draft ? teamsOfRun(store, draft.runId) : one(await issueTeam(store, id));
    }
    case "wakeup": {
      // A file-extraction wakeup goes to the runner of the team of its extraction (GET /wakeups), so the teams of
      // its extraction act on it.
      const row = await first(
        store.select({ runId: wakeups.runId, reason: wakeups.reason, refId: wakeups.refId }).from(wakeups).where(eq(wakeups.id, id)).limit(1),
      );
      if (!row) return undefined;
      return row.reason === "file-extraction" ? rowTeams(store, "extraction", row.refId) : teamsOfRun(store, row.runId);
    }
    default: {
      const table = runRows[kind];
      return teamsOfRun(store, await columnOf(store, table, table.runId, id));
    }
  }
}

// 403 when the request has a team token, and its team is not one of the teams.
export function requireTokenTeam(c: Context, teams: readonly Team[] | undefined) {
  const token = c.get("tokenTeam");
  if (token && teams && !teams.includes(token.team)) throw forbidden(`the token is for team ${token.team}`);
}

// 403 when the request has a team token of another team than the row. An unknown row passes: the route gives its 404.
export async function requireRowTeam(c: Context, store: Reader, kind: RowKind, id: string) {
  if (c.get("tokenTeam")) requireTokenTeam(c, await rowTeams(store, kind, id));
}

// 403 when the request has a team token of another team than the run of the body. An unknown run passes: the route
// gives its 404.
export const requireRunTeam = (c: Context, store: Reader, runId: string) => requireRowTeam(c, store, "run", runId);

// The check of the routes by ID: /<kind>/<id>/... with a team token acts only on a row of its team. A second part of
// the path that is not an ID (for example /runs/claim) finds no row and passes. The check reads c.req.path, the path
// that the router matches, and decodes the ID as c.req.param does: the ID of the check is the ID of the route.
export function rowTeamCheck(store: Reader): MiddlewareHandler {
  return async (c, next) => {
    if (c.get("tokenTeam")) {
      const [, base, raw] = c.req.path.split("/");
      const kind = base !== undefined && Object.hasOwn(routeKinds, base) ? routeKinds[base] : undefined;
      const id = raw ? tryDecodeURIComponent(raw) : undefined;
      if (kind && id) await requireRowTeam(c, store, kind, id);
    }
    await next();
  };
}
