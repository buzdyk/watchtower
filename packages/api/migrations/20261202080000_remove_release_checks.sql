-- WT-1220: Watch Tower has no release checks (ADR 0043). The checks table and the column watches.test_pr go. The data of
-- the old feature is cleaned first, in this order. A done check watch keeps its run of the kind check, its asks and its
-- extractions: only the open work ends. The runs and the watches end as Watch Tower, as the WT-926 migration did: a
-- run fails with stopped_at and stopped_by watchtower, its pending wakeups that start a turn get an ack with delivered
-- false, and the runner gets a run-stopped wakeup. The doneReason of a watch stays null, as in WT-926.
CREATE TABLE IF NOT EXISTS "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);--> statement-breakpoint
-- Step 1: each open ask of a run of the kind check is dismissed, as POST /asks/:id/dismiss writes it.
WITH "dismissed" AS (
	UPDATE "asks" a SET "status" = 'dismissed', "closed_at" = now()
	FROM "runs" r
	WHERE a."run_id" = r."id" AND r."kind" = 'check' AND a."status" = 'open'
	RETURNING a."id", a."title"
)
INSERT INTO "__migration_log" ("line")
SELECT 'ask ' || "id" || ' of a release check run is dismissed: ' || "title" FROM "dismissed" ORDER BY "id";--> statement-breakpoint
-- Step 2: each queued, running, waiting or interrupted run of the kind check fails, and its watch becomes done.
WITH "stopped" AS (
	UPDATE "runs" r SET "status" = 'failed', "error" = 'WT-1220: the release checks ended.', "stopped_at" = now(),
		"stopped_by" = 'watchtower', "stopped_via" = NULL, "turn_wakeup_id" = NULL, "forced_at" = NULL, "updated_at" = now(),
		"status_at" = now()
	WHERE r."kind" = 'check' AND r."status" IN ('queued', 'running', 'waiting', 'interrupted')
	RETURNING r."id", r."watch_id"
), "acked" AS (
	UPDATE "wakeups" k SET "acked_at" = now(), "delivered" = false
	WHERE k."acked_at" IS NULL AND k."run_id" IN (SELECT "id" FROM "stopped") AND k."reason" NOT IN ('file-extraction', 'send-replies')
	RETURNING k."id"
), "told" AS (
	INSERT INTO "wakeups" ("id", "run_id", "reason", "ref_id", "created_at")
	SELECT gen_random_uuid()::text, "id", 'run-stopped', "id", now() FROM "stopped"
	RETURNING "id"
), "ended" AS (
	UPDATE "watches" w SET "done_at" = now(), "done_by" = 'watchtower', "done_via" = NULL
	WHERE w."done_at" IS NULL AND w."id" IN (SELECT "watch_id" FROM "stopped")
	RETURNING w."id"
)
INSERT INTO "__migration_log" ("line")
SELECT 'release check run ' || s."id" || ' on the watch ' || s."watch_id" || ' is stopped' ||
	CASE WHEN s."watch_id" IN (SELECT "id" FROM "ended") THEN ': the watch becomes done.' ELSE '.' END
FROM "stopped" s ORDER BY s."watch_id", s."id";--> statement-breakpoint
-- Step 3: each open watch with test_pr becomes done. A done watch has no active run, so each active run of such a watch
-- stops first, as in step 2.
WITH "ending" AS (
	SELECT "id" FROM "watches" WHERE "test_pr" AND "done_at" IS NULL
), "stopped" AS (
	UPDATE "runs" r SET "status" = 'failed', "error" = 'WT-1220: the release checks ended.', "stopped_at" = now(),
		"stopped_by" = 'watchtower', "stopped_via" = NULL, "turn_wakeup_id" = NULL, "forced_at" = NULL, "updated_at" = now(),
		"status_at" = now()
	WHERE r."watch_id" IN (SELECT "id" FROM "ending") AND r."status" IN ('queued', 'running', 'waiting', 'interrupted')
	RETURNING r."id"
), "acked" AS (
	UPDATE "wakeups" k SET "acked_at" = now(), "delivered" = false
	WHERE k."acked_at" IS NULL AND (
		(k."run_id" IN (SELECT "id" FROM "stopped") AND k."reason" NOT IN ('file-extraction', 'send-replies'))
		OR (k."run_id" IN (SELECT r."id" FROM "runs" r JOIN "ending" e ON e."id" = r."watch_id")
			AND k."reason" IN ('chat-reply', 'question-answered', 'review-answered', 'review-disputed'))
	)
	RETURNING k."id"
), "told" AS (
	INSERT INTO "wakeups" ("id", "run_id", "reason", "ref_id", "created_at")
	SELECT gen_random_uuid()::text, "id", 'run-stopped', "id", now() FROM "stopped"
	RETURNING "id"
), "ended" AS (
	UPDATE "watches" w SET "done_at" = now(), "done_by" = 'watchtower', "done_via" = NULL
	WHERE w."id" IN (SELECT "id" FROM "ending")
	RETURNING w."id", w."issue"
)
INSERT INTO "__migration_log" ("line")
SELECT 'watch ' || "id" || ' of ' || coalesce("issue", 'no issue') || ' with a test PR becomes done.' FROM "ended" ORDER BY "id";--> statement-breakpoint
-- Step 4: the table and the column go.
DROP TABLE "checks";--> statement-breakpoint
ALTER TABLE "watches" DROP COLUMN "test_pr";
