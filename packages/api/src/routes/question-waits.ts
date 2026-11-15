import { sql, type SQL } from "drizzle-orm";

// A question waits while it is open, its run is not stopped and its watch is not done. A question of a chat has no
// watch and does not wait. An answer to a question that does not wait adds no wakeup (POST /questions/:id/answer).
// q, r and w name the question, its run and its watch, left-joined on the watch of the run.
export const waitsRule = (q: string, r: string, w: string): string =>
  `(${q}.status = 'open' AND ${r}.stopped_at IS NULL AND ${w}.id IS NOT NULL AND ${w}.done_at IS NULL)`;

// The rule on the tables questions, runs and watches, for a drizzle query that joins them by their names.
export const questionWaits: SQL<boolean> = sql<boolean>`${sql.raw(waitsRule('"questions"', '"runs"', '"watches"'))}`;
