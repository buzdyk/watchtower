-- The Linear project of the last issue sync of the team with no error (WT-1066). Null: the whole team. A row from before
-- this release synced the whole team.
ALTER TABLE "issue_sync_status" ADD COLUMN "project" text;
--> statement-breakpoint
-- True from the start of the writes of a sync of a new scope until that sync ends with no error. A row from before this
-- release has no such sync.
ALTER TABLE "issue_sync_status" ADD COLUMN "rescoping" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- The mark of a sync of a new scope can come before the first sync of the team with no error: a row with no time.
ALTER TABLE "issue_sync_status" ALTER COLUMN "last_sync_at" DROP NOT NULL;
