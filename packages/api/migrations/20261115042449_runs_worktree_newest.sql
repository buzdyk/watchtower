-- The newest run of a worktree (Run.stack, WT-722): the highest created_at, then seq. Without the index, each read
-- of Run.stack scans and sorts all the runs.
CREATE INDEX "runs_worktree_newest_idx" ON "runs" USING btree ("worktree","created_at","seq");
