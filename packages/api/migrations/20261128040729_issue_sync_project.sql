-- The Linear project of the last issue sync of the team with no error (WT-1066). Null: the whole team. A row from before
-- this release synced the whole team.
ALTER TABLE "issue_sync_status" ADD COLUMN "project" text;
