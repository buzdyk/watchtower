-- The index of the newest run of a worktree name (Run.stack, WT-899): the highest created_at, then seq. The name is the
-- last segment of runs.worktree, because two strings can name one directory, and the runner finds a worktree by its
-- name.
CREATE INDEX "runs_worktree_name_newest_idx" ON "runs" USING btree (regexp_replace("worktree", '^.*/', ''),"created_at","seq");
--> statement-breakpoint
DROP INDEX "runs_worktree_newest_idx";
