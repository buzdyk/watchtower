-- WT-597: a chat takes no issue (ADR 0037). A chat is a watch with a run of the kind chat. The migration clears the
-- issue of each chat that has one, open or done: of the watch, of its runs and of its questions. The sightings of a
-- chat keep their status and lose their watch.
UPDATE "questions" SET "issue" = NULL
WHERE "issue" IS NOT NULL AND "run_id" IN (
	SELECT "r"."id" FROM "runs" "r"
	WHERE EXISTS (SELECT 1 FROM "runs" "c" WHERE "c"."watch_id" = "r"."watch_id" AND "c"."kind" = 'chat')
);--> statement-breakpoint
UPDATE "runs" SET "issue" = NULL
WHERE "issue" IS NOT NULL AND EXISTS (SELECT 1 FROM "runs" "c" WHERE "c"."watch_id" = "runs"."watch_id" AND "c"."kind" = 'chat');--> statement-breakpoint
UPDATE "watches" SET "issue" = NULL
WHERE "issue" IS NOT NULL AND EXISTS (SELECT 1 FROM "runs" "c" WHERE "c"."watch_id" = "watches"."id" AND "c"."kind" = 'chat');--> statement-breakpoint
UPDATE "sightings" SET "watch_id" = NULL
WHERE "watch_id" IS NOT NULL AND EXISTS (SELECT 1 FROM "runs" "c" WHERE "c"."watch_id" = "sightings"."watch_id" AND "c"."kind" = 'chat');
