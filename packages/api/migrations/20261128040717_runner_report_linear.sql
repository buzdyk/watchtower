-- The check of the Linear team of the runner with LINEAR_TOKEN (WT-1073). A row from before this release, and a report
-- of an older runner, have none.
ALTER TABLE "runner_report" ADD COLUMN "linear" jsonb;
