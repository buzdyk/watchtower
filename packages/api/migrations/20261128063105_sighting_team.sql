-- The team of each sighting (WT-1076): the team of the row of its issue, else the prefix of its key, the team of a key
-- before this release.
ALTER TABLE "sightings" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "sightings" SET "team" = coalesce((SELECT "team" FROM "issues" WHERE "issues"."key" = "sightings"."issue"), split_part("sightings"."issue", '-', 1));
--> statement-breakpoint
ALTER TABLE "sightings" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
-- The key of the Linear team of the last issue sync of the team with no error. Null: no runner sent it yet.
ALTER TABLE "issue_sync_status" ADD COLUMN "linear_team" text;
