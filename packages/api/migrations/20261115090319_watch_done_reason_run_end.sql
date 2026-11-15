-- The end of an ops run or a check run closes its watch with the done_reason run-end (WT-896). The backfill finds a past
-- close with the match that the feed used before: a done watch with no done_reason and a merge_done_at other than its
-- done_at, with an ops or check run whose updated_at or status_at is the done_at. A close whose run a later write moved
-- is not findable, and keeps its text.
UPDATE "watches" w SET "done_reason" = 'run-end'
WHERE w.done_at IS NOT NULL AND w.done_reason IS NULL AND w.merge_done_at IS DISTINCT FROM w.done_at AND EXISTS (
  SELECT 1 FROM "runs" o
  WHERE o.watch_id = w.id AND o.kind IN ('ops', 'check') AND w.done_at IN (o.updated_at, o.status_at)
);
