-- The newest run of a worktree name (Run.stack, WT-899): the highest created_at, then seq. Two strings in
-- runs.worktree can name one directory, so the api groups the runs by the last segment of the string, as the runner
-- does. The new index comes before the drop of the old one, so a read of the old api during a release has an index.
CREATE INDEX "runs_worktree_name_newest_idx" ON "runs" USING btree (regexp_replace("worktree", '^.*/', ''),"created_at","seq");
--> statement-breakpoint
DROP INDEX "runs_worktree_newest_idx";
