ALTER TABLE "releases" ADD COLUMN "number" integer;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "tag" text;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "github_url" text;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "commented_issues" jsonb DEFAULT '[]'::jsonb NOT NULL;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "published_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "releases" ADD COLUMN "publish_error" text;--> statement-breakpoint
CREATE UNIQUE INDEX "releases_number_unique" ON "releases" USING btree ("number");--> statement-breakpoint
-- Each done release that exists before this migration gets a number from 1, in the order of finished_at, then
-- started_at, then id, and published_at = the time of the migration (ADR 0026). It gets no tag, no GitHub release
-- and no Linear comment. A running or failed release keeps a null number and a null published_at.
UPDATE "releases" SET "number" = "numbered"."number", "published_at" = now()
FROM (
  SELECT "id", row_number() OVER (ORDER BY "finished_at", "started_at", "id") AS "number"
  FROM "releases" WHERE "status" = 'done'
) AS "numbered"
WHERE "releases"."id" = "numbered"."id";
