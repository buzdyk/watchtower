-- Why Watch Tower ended a watch (WT-864): left-team when its issue left its team (endWatchesOf). The backfill finds a
-- past end that stopped a busy run: the run failed with ISSUE_LEFT_TEAM of the contract and has no stopped_by, and the
-- watch has no done_by and a done_at at most a minute after stopped_at. Only stopRun writes stopped_at, and
-- endWatchesOf writes done_at after it. A past end with no busy run is not findable, and keeps the actor user.
ALTER TABLE "watches" ADD COLUMN "done_reason" text;
--> statement-breakpoint
UPDATE "watches" w SET "done_by" = 'watchtower', "done_via" = NULL, "done_reason" = 'left-team'
WHERE w.done_at IS NOT NULL AND w.done_by IS NULL AND EXISTS (
  SELECT 1 FROM "runs" r
  WHERE r.watch_id = w.id AND r.status = 'failed' AND r.error = 'The issue left the team of the watch.' AND r.stopped_by IS NULL
    AND w.done_at >= r.stopped_at AND w.done_at <= r.stopped_at + interval '1 minute'
);
--> statement-breakpoint
UPDATE "runs" SET "stopped_by" = 'watchtower', "stopped_via" = NULL
WHERE "status" = 'failed' AND "error" = 'The issue left the team of the watch.' AND "stopped_by" IS NULL;
