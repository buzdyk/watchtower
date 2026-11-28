-- The state of the target repo of the runner (WT-1059): the mode of its Makefile and the last make worktree that broke
-- the contract. A row from before this release, and a report of an older runner, have none.
ALTER TABLE "runner_report" ADD COLUMN "target_repo" jsonb;
