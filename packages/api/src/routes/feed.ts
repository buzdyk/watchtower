import { and, eq, inArray, sql, type SQL } from "drizzle-orm";
import { Hono } from "hono";
import {
  type Actor,
  CANCELED_BY_OVERSEER,
  CANCELED_BY_USER,
  type FeedEvent,
  type FeedEventKind,
  type FeedPage,
  FeedQuery,
  type OpsAction,
  type RunKind,
  type Team,
  Timestamp,
  type Via,
  type WakeupReason,
} from "@watchtower/contract";
import type { Api, Reader } from "../db/index.ts";
import { doneHowSql } from "../done-how.ts";
import { chats, issues, runs, watches } from "../db/schema.ts";
import { HttpError, teamQuery, validate } from "../http.ts";
import { waitsRule } from "./question-waits.ts";

// The events feed of the Events page (GET /feed). It has no table of its own: one query makes the events from the
// rows of the source tables, so it has no retention limit. Agent messages and the tool calls of the activity table
// are not in it.

// The sort key of the feed. r: 0 for a question that waits (see the union), 1 for each other event. t: the time of the event, cut to
// milliseconds. id: the stable key of the event. The order is r, then the newest t, then the highest id.
type SortKey = { r: number; t: string; id: string };

// A row of the union, before the api adds the facts of its watch. subject, detail and extra hold the data of the
// source: see the union.
type FeedRow = {
  id: string;
  r: number;
  at: string;
  actor: Actor | null;
  via: Via;
  kind: FeedEventKind;
  watchId: string | null;
  chatId: string | null;
  subject: string | null;
  detail: string | null;
  extra: string | null;
  prUrl: string | null;
};

// The answer of a question: the label of its option and its text.
const answer = (q: string) =>
  `NULLIF(concat_ws(': ', (SELECT o->>'label' FROM jsonb_array_elements(${q}.options) o WHERE o->>'key' = ${q}.answer_option_key LIMIT 1), NULLIF(${q}.answer_text, '')), '')`;

// The wakeups that start a turn of their run.
export const TURN_REASONS = (
  ["question-answered", "review-answered", "review-disputed", "chat-reply", "runner-restarted", "usage-limit", "drained"] satisfies WakeupReason[]
)
  .map((reason) => `'${reason}'`)
  .join(", ");

// One branch for each event. The columns: id (the source, the row ID and the event), r, at, actor, via, kind, watch_id,
// chat_id, then subject, detail and extra: the data of the source that textOf reads. The SQL comments give the rules of a branch.
const UNION = `
-- A run ended: the kind, the summary or the error, and the duration in ms from claimed_at. The end is status_at, the
-- time of the last change of status: a later write to the run, for example the clear of its cwd, moves updated_at
-- and not the end. claimed_at is the time of the first turn, so a run that resumed has no duration. A run resumed
-- when the runner gave a wakeup of a turn to the agent, and that wakeup came after the claim and before the end.
-- A chat turn that ends in its status before the turn sets status_at back to the end before the turn. Thus its wakeup
-- is not before the end, and the event stays at that end. A run that has stopped_at stopped, and its actor is
-- stopped_by: the user or the overseer (POST /runs/:id/stop or POST /runs/:id/cancel), or Watch Tower when the issue of
-- the watch left its team (endWatchesOf), or when POST /watches stopped the first run of a test watch. A stop from before
-- stopped_by has the actor user.
SELECT 'run:' || r.id || '-' || r.status AS id, 1 AS r, r.status_at AS at,
  CASE WHEN r.stopped_at IS NOT NULL THEN coalesce(r.stopped_by, 'user') ELSE 'agent' END AS actor,
  CASE WHEN r.stopped_at IS NOT NULL THEN r.stopped_via END AS via, 'run-' || r.status AS kind,
  r.watch_id, r.chat_id, r.kind AS subject, CASE WHEN r.status = 'done' THEN r.summary ELSE r.error END AS detail,
  CASE WHEN r.claimed_at IS NOT NULL AND NOT EXISTS (
    SELECT 1 FROM wakeups k WHERE k.run_id = r.id AND k.reason IN (${TURN_REASONS}) AND k.acked_at IS NOT NULL
      AND k.delivered AND k.created_at > r.claimed_at AND k.created_at <= r.status_at
  ) THEN round(extract(epoch FROM r.status_at - r.claimed_at) * 1000)::bigint::text END AS extra,
  NULL::text AS pr_url
FROM runs r WHERE r.status IN ('done', 'failed')
UNION ALL
SELECT 'run:' || r.id || '-started', 1, r.claimed_at, 'agent', NULL, 'run-started', r.watch_id, r.chat_id, r.kind, NULL, NULL, NULL
FROM runs r WHERE r.status = 'running' AND r.claimed_at IS NOT NULL
UNION ALL
SELECT 'watch:' || w.id || '-started', 1, w.created_at, w.started_by, w.started_via, 'watch-started', w.id, NULL, NULL, NULL, NULL, NULL
FROM watches w
UNION ALL
SELECT 'watch:' || w.id || '-pr', 1, w.pr_opened_at, 'agent', NULL, 'pr-opened', w.id, NULL, NULL, NULL, NULL, w.pr_url
FROM watches w WHERE w.pr_url IS NOT NULL AND w.pr_opened_at IS NOT NULL
UNION ALL
-- A chat started, and a chat closed (ADR 0038). Only the user or the overseer closes a chat: a close from before
-- closed_by has the actor user. Open sets closed_at to null, so an open chat has no closed event.
SELECT 'chat:' || c.id || '-started', 1, c.created_at, c.started_by, c.started_via, 'chat-started', NULL, c.id, NULL, NULL, NULL, NULL
FROM chats c
UNION ALL
SELECT 'chat:' || c.id || '-closed', 1, c.closed_at, coalesce(c.closed_by, 'user'), c.closed_via, 'chat-closed', NULL, c.id, NULL, NULL, NULL, NULL
FROM chats c WHERE c.closed_at IS NOT NULL
UNION ALL
-- How a watch became done: see doneHowSql. A merge, the end of a run, an issue that left its team and a close with no
-- work left have the actor watchtower. A null done_by has the actor user.
SELECT 'watch:' || d.id || '-done', 1, d.done_at, CASE WHEN d.how = 'user' THEN coalesce(d.done_by, 'user') ELSE 'watchtower' END,
  CASE WHEN d.how = 'user' THEN d.done_via END, 'watch-done', d.id, NULL, NULL,
  NULL, d.how, CASE WHEN d.how = 'merge' THEN d.pr_url END
FROM (
  SELECT w.id, w.done_at, w.pr_url, w.done_by, w.done_via, ${doneHowSql("w")} AS how
  FROM watches w WHERE w.done_at IS NOT NULL
) d
UNION ALL
-- A question comes first while it waits (waitsRule): it is open, its run is not stopped and its watch is not done.
SELECT 'question:' || q.id || CASE WHEN q.answered_by = 'agent' THEN '-decided' ELSE '-asked' END,
  CASE WHEN ${waitsRule("q", "r", "w")} THEN 0 ELSE 1 END,
  CASE WHEN q.answered_by = 'agent' THEN coalesce(q.answered_at, q.created_at) ELSE q.created_at END, 'agent', NULL,
  CASE WHEN q.answered_by = 'agent' THEN 'question-decided' ELSE 'question-asked' END, r.watch_id, r.chat_id, q.question,
  CASE WHEN q.answered_by = 'agent' THEN ${answer("q")} END, NULL, NULL
FROM questions q JOIN runs r ON r.id = q.run_id LEFT JOIN watches w ON w.id = r.watch_id
UNION ALL
-- An answer of the user, of the overseer, or of Watch Tower (the close of a chat).
SELECT 'question:' || q.id || '-answered', 1, q.answered_at,
  CASE WHEN q.answered_by IN ('watchtower', 'overseer') THEN q.answered_by ELSE 'user' END, q.answered_via,
  'question-answered', r.watch_id, r.chat_id, q.question, ${answer("q")}, NULL, NULL
FROM questions q JOIN runs r ON r.id = q.run_id
WHERE q.answered_by IS NOT NULL AND q.answered_by <> 'agent' AND q.answered_at IS NOT NULL
UNION ALL
-- An extraction: the title and the issue.
SELECT 'extraction:' || e.id || '-' || e.status, 1, coalesce(e.decided_at, e.created_at), CASE WHEN e.decided_by = 'jev' THEN 'watchtower' ELSE e.decided_by END,
  e.decided_via, 'extraction-' || e.status, e.watch_id, e.chat_id, e.title, NULL, e.issue, NULL
FROM extractions e WHERE e.status IN ('filed', 'dropped', 'fixed')
UNION ALL
-- A user message has the actor and the via of its writer: a Fix here message has those of its extraction. A message
-- from before the actor column: Watch Tower for the Fix here message of Jev (decided_by jev on its extraction), else
-- the user. A withdrawn message is not in the feed.
SELECT 'message:' || m.id || '-message', 1, m.created_at,
  coalesce(m.actor, CASE WHEN EXISTS (SELECT 1 FROM extractions x WHERE x.fix_message_id = m.id AND x.decided_by = 'jev') THEN 'watchtower' ELSE 'user' END),
  m.via, 'message', m.watch_id, m.chat_id, m.text, NULL, NULL, NULL
FROM messages m WHERE m.author = 'user' AND m.withdrawn_at IS NULL
UNION ALL
-- A release: the tag, the failed step or else the prsError, and the PR count. A release with a prsError, with no sha
-- (no PUT before the end of its run), or with no prev_sha (the first release: the supervisor reads no PR list) has an
-- empty prs that is not its PR list, so no count.
SELECT 'release:' || l.id || '-' || l.status, 1, l.finished_at, 'watchtower', NULL, 'release-' || l.status, r.watch_id, NULL, l.tag,
  CASE WHEN l.status = 'failed' AND l.failed_step IS NOT NULL THEN l.failed_step ELSE l.prs_error END,
  CASE WHEN l.prs_error IS NULL AND l.sha IS NOT NULL AND l.prev_sha IS NOT NULL THEN jsonb_array_length(l.prs)::text END, NULL
FROM releases l JOIN runs r ON r.id = l.run_id WHERE l.status IN ('done', 'failed') AND l.finished_at IS NOT NULL
`;

// The store keeps microseconds, and the api gives milliseconds. The order and the cursor use the time cut to
// milliseconds, so two events in the same millisecond go on by id.
const FEED = sql.raw(
  `(SELECT id, r, date_trunc('milliseconds', at) AS at, actor, via, kind, watch_id, chat_id, subject, detail, extra, pr_url FROM (${UNION}) u) f`,
);

const col = <T>(name: string) => sql<T>`${sql.raw(`f.${name}`)}`;
const iso = sql<string>`to_char(f.at AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`;
// The C collation compares the bytes, so the order of two ids does not depend on the locale of the store.
const idOrder = sql`f.id COLLATE "C"`;

// The events after the sort key, in the order of the sort key.
const after = ({ r, t, id }: SortKey) =>
  sql`(f.r > ${r} OR (f.r = ${r} AND (f.at < ${t}::timestamptz OR (f.at = ${t}::timestamptz AND ${idOrder} < ${id}))))`;

// The cursor is the base64url of the JSON of the sort key of the last event of a page.
const encodeCursor = (key: SortKey) => Buffer.from(JSON.stringify(key)).toString("base64url");

// As in GET /extractions: a time out of the years 1 to 9999 is not a time that the api gives.
function isCursorTime(t: unknown): t is string {
  if (!Timestamp.safeParse(t).success) return false;
  const ms = Date.parse(t as string);
  if (!Number.isFinite(ms)) return false;
  const year = new Date(ms).getUTCFullYear();
  return year >= 1 && year <= 9999;
}

function isSortKey(v: unknown): v is SortKey {
  if (v === null || typeof v !== "object") return false;
  const { r, t, id } = v as Record<string, unknown>;
  return (r === 0 || r === 1) && isCursorTime(t) && typeof id === "string" && id.length > 0 && !id.includes("\u0000");
}

// 400 when the cursor does not decode, or its JSON is not a sort key.
function decodeCursor(cursor: string): SortKey {
  let json: unknown;
  try {
    if (!/^[A-Za-z0-9_-]+$/.test(cursor)) throw new Error("not base64url");
    json = JSON.parse(Buffer.from(cursor, "base64url").toString("utf8"));
  } catch {
    throw new HttpError(400, { error: "validation failed", issues: [{ path: "before", message: "the cursor does not decode" }] });
  }
  if (!isSortKey(json)) throw new HttpError(400, { error: "validation failed", issues: [{ path: "before", message: "the cursor is not a sort key" }] });
  return { r: json.r, t: json.t, id: json.id };
}

// The facts of a watch that its events show: its issue and its title.
type WatchFacts = { issue: string | null; title: string };

// The words of a run kind in a sentence.
const KIND_WORDS: Record<RunKind, string> = {
  scoping: "scoping",
  dev: "dev",
  review: "review",
  handoff: "handoff",
  merge: "merge",
  answer: "answer",
  chat: "chat",
  ops: "ops",
  check: "check",
};

const capital = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);

// The first line of a text that has words.
function firstLine(text: string): string {
  return (text.split("\n").find((l) => l.trim() !== "") ?? "").trim();
}

// The title of a watch: the title of its issue, its ops action, a release check, or the first line of the prompt
// of its first run.
function titleOf(issue: string | null, issueTitle: string | null, first: { kind: RunKind | null; opsAction: OpsAction | null; prompt: string } | undefined): string {
  if (issueTitle) return issueTitle;
  if (first?.kind === "ops" && first.opsAction) return `Ops: ${first.opsAction}`;
  if (first?.kind === "check") return "Release check";
  return firstLine(first?.prompt ?? "") || issue || "No prompt";
}

// The facts of each chat of the page, by chat ID: no issue, and the title of its first run (titleOf).
async function chatFacts(store: Reader, ids: string[]): Promise<Map<string, WatchFacts & { first?: { kind: RunKind | null; opsAction: OpsAction | null } }>> {
  if (ids.length === 0) return new Map();
  const firsts = await store
    .selectDistinctOn([runs.chatId], { chatId: runs.chatId, kind: runs.kind, opsAction: runs.opsAction, prompt: runs.prompt })
    .from(runs)
    .where(inArray(runs.chatId, ids))
    .orderBy(runs.chatId, runs.createdAt, runs.seq);
  const firstOf = new Map(firsts.map((f) => [f.chatId, f] as const));
  return new Map(ids.map((id) => [id, { issue: null, title: titleOf(null, null, firstOf.get(id)), first: firstOf.get(id) }]));
}

// The facts of each watch of the page, by watch ID.
async function watchFacts(store: Reader, ids: string[]): Promise<Map<string, WatchFacts & { first?: { kind: RunKind | null; opsAction: OpsAction | null } }>> {
  if (ids.length === 0) return new Map();
  const rows = await store
    .select({ id: watches.id, issue: watches.issue, issueTitle: issues.title })
    .from(watches)
    .leftJoin(issues, eq(issues.key, watches.issue))
    .where(inArray(watches.id, ids));
  const firsts = await store
    .selectDistinctOn([runs.watchId], { watchId: runs.watchId, kind: runs.kind, opsAction: runs.opsAction, prompt: runs.prompt })
    .from(runs)
    .where(inArray(runs.watchId, ids))
    .orderBy(runs.watchId, runs.createdAt, runs.seq);
  const firstOf = new Map(firsts.map((f) => [f.watchId, f] as const));
  return new Map(
    rows.map((w) => {
      const first = firstOf.get(w.id);
      return [w.id, { issue: w.issue, title: titleOf(w.issue, w.issueTitle, first), first }] as const;
    }),
  );
}

// The duration of a run, from its claimedAt to its end. A run that resumed has none (see the union).
function duration(ms: number): string {
  const s = Math.round(ms / 1000);
  if (s < 60) return `${s} s`;
  const min = Math.round(s / 60);
  if (min < 60) return `${min} min`;
  return `${Math.floor(min / 60)} h ${min % 60} min`;
}

const plural = (n: number, one: string, more: string) => `${n} ${n === 1 ? one : more}`;

// The text of the event, from the data of its source.
function textOf(row: FeedRow, first: { kind: RunKind | null; opsAction: OpsAction | null } | undefined): string {
  const kind = KIND_WORDS[row.subject as RunKind] ?? row.subject ?? "unknown";
  const took = row.extra === null ? "" : ` in ${duration(Number(row.extra))}`;
  const prCount = row.extra === null ? "" : ` with ${plural(Number(row.extra), "PR", "PRs")}`;
  switch (row.kind) {
    case "run-started":
      return `${capital(kind)} run started.`;
    case "run-done":
      return `${capital(kind)} run done${took}.`;
    case "run-failed":
      // A run that the user or the overseer canceled while it was queued (POST /runs/:id/cancel): its actor is the
      // writer of the cancel, and it has no claim, so no duration.
      if (row.actor !== "agent" && (row.detail === CANCELED_BY_USER || row.detail === CANCELED_BY_OVERSEER)) return `${capital(kind)} run canceled.`;
      return `${capital(kind)} run failed${took}.`;
    case "watch-started":
      if (first?.kind === "ops" && first.opsAction) return `Started the ops action ${first.opsAction}.`;
      return first?.kind ? `Started a ${KIND_WORDS[first.kind]} run.` : "Started the watch.";
    case "pr-opened":
      return "Opened a pull request.";
    case "watch-done":
      if (row.extra === "merge") return "Closed on merge.";
      if (row.extra === "run") return "Closed at the end of the run.";
      if (row.extra === "left-team") return "Closed: the issue left its team.";
      return row.extra === "no-work" ? "Closed with no work left." : "Mark done.";
    case "chat-started":
      return "Started the chat.";
    case "chat-closed":
      return "Closed the chat.";
    case "question-asked":
      return `Asked: ${row.subject}`;
    case "question-decided":
      return `Decided: ${row.subject}`;
    case "question-answered":
      return `Answered: ${row.subject}`;
    case "extraction-filed":
      return `Filed ${row.extra ?? "an issue"}: ${row.subject}`;
    case "extraction-dropped":
      return `Dropped: ${row.subject}`;
    case "extraction-fixed":
      return `Fixed here: ${row.subject}`;
    case "message":
      return `Wrote: ${firstLine(row.subject ?? "")}`;
    case "release-done":
      return `Release ${row.subject ? `${row.subject} ` : ""}done${prCount}.`;
    case "release-failed":
      return `Release failed${prCount}.`;
  }
}

// The events of the watches and of the chats of the team. An event with no watch and no chat is in each team.
const ofTeam = (team: Team) =>
  sql`((f.watch_id IS NULL AND f.chat_id IS NULL) OR EXISTS (SELECT 1 FROM ${watches} WHERE ${watches.id} = f.watch_id AND ${watches.team} = ${team}) OR EXISTS (SELECT 1 FROM ${chats} WHERE ${chats.id} = f.chat_id AND ${chats.team} = ${team}))`;

// A page of the feed: at most limit events after the cursor, of the actor when it is given, of the team when it is
// given.
export async function feedPage(store: Reader, query: { before?: string; limit: number; actor?: Actor; team?: Team }): Promise<FeedPage> {
  const from = query.before === undefined ? undefined : decodeCursor(query.before);
  const where: (SQL | undefined)[] = [
    query.actor ? sql`f.actor = ${query.actor}` : undefined,
    from ? after(from) : undefined,
    query.team ? ofTeam(query.team) : undefined,
  ];
  const rows: FeedRow[] = await store
    .select({
      id: col<string>("id"),
      r: col<number>("r"),
      at: iso,
      actor: col<Actor | null>("actor"),
      via: col<Via>("via"),
      kind: col<FeedEventKind>("kind"),
      watchId: col<string | null>("watch_id"),
      chatId: col<string | null>("chat_id"),
      subject: col<string | null>("subject"),
      detail: col<string | null>("detail"),
      extra: col<string | null>("extra"),
      prUrl: col<string | null>("pr_url"),
    })
    .from(FEED)
    .where(and(...where))
    .orderBy(sql`f.r`, sql`f.at DESC`, sql`${idOrder} DESC`)
    .limit(query.limit + 1);
  const page = rows.slice(0, query.limit);
  const facts = await watchFacts(store, [...new Set(page.map((e) => e.watchId).filter((id) => id !== null))]);
  const chatTitles = await chatFacts(store, [...new Set(page.map((e) => e.chatId).filter((id) => id !== null))]);
  const events = page.map((row): FeedEvent => {
    const watch = row.watchId === null ? row.chatId === null ? undefined : chatTitles.get(row.chatId) : facts.get(row.watchId);
    return {
      id: row.id,
      at: row.at,
      actor: row.actor,
      via: row.via,
      kind: row.kind,
      watchId: row.watchId,
      chatId: row.chatId,
      watchTitle: watch?.title ?? "",
      issue: watch?.issue ?? null,
      text: textOf(row, watch?.first),
      detail: row.detail,
      prUrl: row.prUrl,
      // r is 0 only for a question that waits: see the union.
      waiting: Number(row.r) === 0,
    };
  });
  const last = page.at(-1);
  const next = rows.length > query.limit && last ? encodeCursor({ r: Number(last.r), t: last.at, id: last.id }) : null;
  return { events, next };
}

export function feedRoutes(db: Api) {
  return new Hono().get("/", async (c) => {
    const query = validate(FeedQuery, teamQuery(c));
    return c.json((await feedPage(db, query)) satisfies FeedPage);
  });
}
