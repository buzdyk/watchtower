import { sql, type SQL } from "drizzle-orm";

// A question waits while it is open, its run is not stopped and its watch is not done (doneBlocker). An answer to a
// question that does not wait resumes no run. A question of a chat is a record from before ADR 0038, has no watch and
// does not wait. q, r and w name the question, its run and its watch, left-joined on the watch of the run. GET /feed,
// GET /questions and GET /in-progress use this one rule.
export const waitsRule = (q: string, r: string, w: string): string =>
  `(${q}.status = 'open' AND ${r}.stopped_at IS NULL AND ${w}.id IS NOT NULL AND ${w}.done_at IS NULL)`;

// The rule on the tables questions, runs and watches, for a drizzle query that joins them by their names.
export const questionWaits: SQL<boolean> = sql<boolean>`${sql.raw(waitsRule('"questions"', '"runs"', '"watches"'))}`;
