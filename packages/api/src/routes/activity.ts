import { randomUUID } from "node:crypto";
import { and, desc, eq, gt, gte, isNull, lt, notExists } from "drizzle-orm";
import type { Activity } from "@watchtower/contract";
import type { Reader, Store } from "../db/index.ts";
import { activity, exchanges, fields, type Row, runs } from "../db/schema.ts";
import { now } from "../http.ts";
import { byOwner, type Owner } from "./owner.ts";

// The API keeps an activity row for this many days, when WATCHTOWER_ACTIVITY_RETENTION_DAYS is not set.
export const ACTIVITY_RETENTION_DAYS = 30;

// The maximum retention limit, 100 years. A larger limit puts the cutoff before the first valid date.
export const ACTIVITY_RETENTION_MAX_DAYS = 36_500;

const DAY_MS = 24 * 60 * 60 * 1000;

// Parses WATCHTOWER_ACTIVITY_RETENTION_DAYS. Undefined when the value is not set: the API then keeps
// ACTIVITY_RETENTION_DAYS. A value that is not a positive number, or is more than
// ACTIVITY_RETENTION_MAX_DAYS, stops the start. Thus a typo does not delete all the activity, and does
// not make each insert fail.
export function parseRetentionDays(value: string | undefined): number | undefined {
  if (value === undefined || value.trim() === "") return undefined;
  const days = Number(value);
  if (!Number.isFinite(days) || days <= 0 || days > ACTIVITY_RETENTION_MAX_DAYS) {
    throw new Error(
      `WATCHTOWER_ACTIVITY_RETENTION_DAYS must be a number of days from more than 0 to ${ACTIVITY_RETENTION_MAX_DAYS}, not "${value}".`,
    );
  }
  return days;
}

// The time before which an activity row, or a row of runner_lease_log, is older than the retention limit.
export function cutoff(retentionDays: number, nowMs = Date.now()): string {
  return new Date(nowMs - retentionDays * DAY_MS).toISOString();
}

// A parsed CreateActivity.
type ActivityInput = Omit<Activity, "id" | "runId" | "createdAt">;

// Stores the activity, then deletes each row that is older than the retention limit. The delete uses
// the index on created_at, so it is cheap on each insert.
export async function insertActivity(store: Store, runId: string, input: ActivityInput, retentionDays: number): Promise<Activity> {
  const createdAt = now();
  const { agent, ...rest } = input;
  const [row] = await store
    .insert(activity)
    .values({ id: randomUUID(), runId, ...rest, agentId: agent?.id ?? null, agentType: agent?.type ?? null, createdAt })
    .returning(fields(activity));
  await pruneActivity(store, retentionDays, Date.parse(createdAt));
  return toActivity(row!);
}

// A row of an open exchange stays: the close of the exchange reads it for the facts, also after a long cut. The lists
// skip it as a row older than the retention limit. The rows of an open exchange stay until it closes: a run that stays
// interrupted keeps them, and each prune scans them again.
export async function pruneActivity(store: Store, retentionDays: number, nowMs?: number) {
  const openExchange = store
    .select({ id: exchanges.id })
    .from(exchanges)
    .where(and(eq(exchanges.runId, activity.runId), isNull(exchanges.endedAt), gt(activity.seq, exchanges.activitySeq)));
  await store.delete(activity).where(and(lt(activity.createdAt, cutoff(retentionDays, nowMs)), notExists(openExchange)));
}

// The activity of a run, newest first. The list skips each row that is older than the retention limit:
// the API deletes such a row only when the next activity comes in.
export async function listRunActivity(store: Reader, runId: string, limit: number, retentionDays: number): Promise<Activity[]> {
  const rows = await store
    .select(fields(activity))
    .from(activity)
    .where(and(eq(activity.runId, runId), gte(activity.createdAt, cutoff(retentionDays))))
    .orderBy(desc(activity.at), desc(activity.seq))
    .limit(limit);
  return rows.map(toActivity);
}

// The activity of all the runs of the watch or the chat, newest first. The list skips each row that is older than the
// retention limit, as listRunActivity does.
export async function listWatchActivity(store: Reader, owner: Owner, limit: number, retentionDays: number): Promise<Activity[]> {
  const rows = await store
    .select(fields(activity))
    .from(activity)
    .innerJoin(runs, eq(runs.id, activity.runId))
    .where(and(byOwner(runs, owner), gte(activity.createdAt, cutoff(retentionDays))))
    .orderBy(desc(activity.at), desc(activity.seq))
    .limit(limit);
  return rows.map(toActivity);
}

function toActivity(row: Row<typeof activity>): Activity {
  const { agentId, agentType, ...rest } = row;
  return { ...rest, agent: agentId ? { id: agentId, type: agentType ?? "" } : null };
}
