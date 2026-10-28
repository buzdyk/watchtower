-- An issue has one watch that is not done at most (WT-419). Before this migration, a store can have more.
-- For each issue, the migration keeps one open watch and marks the others done at the time of the migration.
-- It keeps the watch with a queued, running, waiting or interrupted run. When no watch has one, it keeps the
-- newest. It logs each watch that it marks done.
CREATE TABLE "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);--> statement-breakpoint
WITH "ranked" AS (
	SELECT "w"."id", row_number() OVER (
		PARTITION BY "w"."issue"
		ORDER BY EXISTS (
			SELECT 1 FROM "runs" "r" WHERE "r"."watch_id" = "w"."id" AND "r"."status" in ('queued', 'running', 'waiting', 'interrupted')
		) DESC, "w"."created_at" DESC, "w"."seq" DESC
	) AS "n"
	FROM "watches" "w"
	WHERE "w"."issue" IS NOT NULL AND "w"."done_at" IS NULL
), "closed" AS (
	UPDATE "watches" SET "done_at" = to_char(now() AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')
	FROM "ranked" WHERE "watches"."id" = "ranked"."id" AND "ranked"."n" > 1
	RETURNING "watches"."id", "watches"."issue", "watches"."seq"
)
INSERT INTO "__migration_log" ("line")
SELECT 'Watch ' || "id" || ' is not the only open watch of issue ' || "issue" || '. It is marked done.'
FROM "closed" ORDER BY "issue", "seq";--> statement-breakpoint
CREATE UNIQUE INDEX "runs_active_watch_unique" ON "runs" USING btree ("watch_id") WHERE "runs"."status" in ('queued', 'running', 'waiting', 'interrupted');--> statement-breakpoint
CREATE UNIQUE INDEX "watches_open_issue_unique" ON "watches" USING btree ("issue") WHERE "watches"."done_at" is null;
