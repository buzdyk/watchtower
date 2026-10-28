-- Each timestamp column goes from ISO text to timestamptz. A text value with no offset reads as UTC. A
-- value that is not a time stops the migration, and the error names the column. The cast takes the special
-- inputs of Postgres ('now', 'today', 'epoch', 'infinity' and more) as times, so a value must start with a
-- date. A different error, such as a unique index that refuses two equal times, names the column and keeps
-- its SQLSTATE.
SET LOCAL timezone = 'UTC';
--> statement-breakpoint
DO $$
DECLARE
  col text[];
  bad text;
BEGIN
  FOREACH col SLICE 1 IN ARRAY ARRAY[
    ['activity', 'at'],
    ['activity', 'created_at'],
    ['checkout_report', 'reported_at'],
    ['disk_report', 'reported_at'],
    ['draft_docs', 'written_at'],
    ['draft_docs', 'related_at'],
    ['draft_docs', 'published_at'],
    ['draft_docs', 'linear_updated_at'],
    ['drafts', 'completed_at'],
    ['drafts', 'updated_at'],
    ['extractions', 'created_at'],
    ['finding_answers', 'created_at'],
    ['findings', 'created_at'],
    ['issue_blockers', 'closed_at'],
    ['issue_sync', 'first_sync_at'],
    ['issue_sync_status', 'last_sync_at'],
    ['issues', 'closed_at'],
    ['issues', 'updated_at'],
    ['issues', 'synced_at'],
    ['messages', 'created_at'],
    ['questions', 'answered_at'],
    ['questions', 'created_at'],
    ['reviews', 'created_at'],
    ['run_stacks', 'reported_at'],
    ['runner_report', 'claim_stop_since'],
    ['runner_report', 'claim_retry_at'],
    ['runner_report', 'reported_at'],
    ['runs', 'last_heartbeat_at'],
    ['runs', 'created_at'],
    ['runs', 'updated_at'],
    ['runs', 'claimed_at'],
    ['sighting_hints', 'for_updated_at'],
    ['sighting_hints', 'created_at'],
    ['sightings', 'created_at'],
    ['sightings', 'decided_at'],
    ['suggestions', 'created_at'],
    ['wakeups', 'created_at'],
    ['wakeups', 'acked_at'],
    ['watches', 'created_at'],
    ['watches', 'done_at'],
    ['watches', 'pr_opened_at']
  ] LOOP
    EXECUTE format('SELECT %I FROM %I WHERE %I !~ %L LIMIT 1', col[2], col[1], col[2], '^\d{4}-\d\d-\d\d') INTO bad;
    IF bad IS NOT NULL THEN
      RAISE EXCEPTION 'Column %.% has a value that is not a time: "%"', col[1], col[2], bad USING ERRCODE = 'invalid_datetime_format';
    END IF;
    BEGIN
      EXECUTE format('ALTER TABLE %I ALTER COLUMN %I SET DATA TYPE timestamp with time zone USING %I::timestamp with time zone', col[1], col[2], col[2]);
    EXCEPTION
      WHEN invalid_datetime_format OR datetime_field_overflow OR invalid_time_zone_displacement_value OR invalid_parameter_value THEN
        RAISE EXCEPTION 'Column %.% has a value that is not a time: %', col[1], col[2], SQLERRM USING ERRCODE = SQLSTATE;
      WHEN others THEN
        RAISE EXCEPTION 'Column %.% does not change to timestamptz: %', col[1], col[2], SQLERRM USING ERRCODE = SQLSTATE;
    END;
  END LOOP;
END
$$;
