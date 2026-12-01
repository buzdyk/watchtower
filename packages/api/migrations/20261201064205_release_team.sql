-- Each team has its own releases and its own release numbers (ADR 0033, WT-1170). A release is of the team of the
-- watch of its run. Each release from before this migration is of WT: only WT could start a release.
ALTER TABLE "releases" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "releases" SET "team" = coalesce((SELECT "watches"."team" FROM "runs" JOIN "watches" ON "watches"."id" = "runs"."watch_id" WHERE "runs"."id" = "releases"."run_id"), 'WT');
--> statement-breakpoint
ALTER TABLE "releases" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
DROP INDEX "releases_number_unique";
--> statement-breakpoint
CREATE UNIQUE INDEX "releases_team_number_unique" ON "releases" USING btree ("team","number");
