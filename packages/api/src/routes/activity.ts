import { randomUUID } from "node:crypto";
import { and, desc, eq, gte, lt, sql } from "drizzle-orm";
import type { Activity } from "@watchtower/contract";
import type { Store } from "../db/index.ts";
import { activity, runs } from "../db/schema.ts";
import { now } from "../http.ts";

// The API keeps an activity row for this many days, when WATCHTOWER_ACTIVITY_RETENTION_DAYS is not set.
export const ACTIVITY_RETENTION_DAYS = 30;

const DAY_MS = 24 * 60 * 60 * 1000;

// The time before which an activity row is older than the retention limit.
function cutoff(retentionDays: number, nowMs = Date.now()): string {
  return new Date(nowMs - retentionDays * DAY_MS).toISOString();
}

// A parsed CreateActivity.
type ActivityInput = Omit<Activity, "id" | "runId" | "createdAt">;

// Stores the activity, then deletes each row that is older than the retention limit. The delete uses
// the index on created_at, so it is cheap on each insert.
export function insertActivity(store: Store, runId: string, input: ActivityInput, retentionDays: number): Activity {
  const createdAt = now();
  const { agent, ...rest } = input;
  const row = store
    .insert(activity)
    .values({ id: randomUUID(), runId, ...rest, agentId: agent?.id ?? null, agentType: agent?.type ?? null, createdAt })
    .returning()
    .get();
  pruneActivity(store, retentionDays, Date.parse(createdAt));
  return toActivity(row);
}

export function pruneActivity(store: Store, retentionDays: number, nowMs?: number) {
  store.delete(activity).where(lt(activity.createdAt, cutoff(retentionDays, nowMs))).run();
}

// The activity of a run, newest first. The list skips each row that is older than the retention limit:
// the API deletes such a row only when the next activity comes in.
export function listRunActivity(store: Store, runId: string, limit: number, retentionDays: number): Activity[] {
  return store
    .select()
    .from(activity)
    .where(and(eq(activity.runId, runId), gte(activity.createdAt, cutoff(retentionDays))))
    .orderBy(desc(activity.at), desc(sql`rowid`))
    .limit(limit)
    .all()
    .map(toActivity);
}

// The activity of all the runs of the watch, newest first. The list skips each row that is older than the
// retention limit, as listRunActivity does.
export function listWatchActivity(store: Store, watchId: string, limit: number, retentionDays: number): Activity[] {
  return store
    .select({ activity })
    .from(activity)
    .innerJoin(runs, eq(runs.id, activity.runId))
    .where(and(eq(runs.watchId, watchId), gte(activity.createdAt, cutoff(retentionDays))))
    .orderBy(desc(activity.at), desc(sql`${activity}.rowid`))
    .limit(limit)
    .all()
    .map((r) => toActivity(r.activity));
}

function toActivity(row: typeof activity.$inferSelect): Activity {
  const { agentId, agentType, ...rest } = row;
  return { ...rest, agent: agentId ? { id: agentId, type: agentType ?? "" } : null };
}
