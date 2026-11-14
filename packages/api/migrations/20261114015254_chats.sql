-- WT-811: a chat is its own entity, not a watch (ADR 0038). The migration moves each watch with a chat run, and each
-- watch with no issue and no ops or check run, to "chats" with the same id. Its runs, messages, extractions, searches,
-- suggestions and asks get chat_id and lose watch_id, and its runs get the kind chat. An open question of a moved run
-- gets an answer by watchtower, and a waiting moved run becomes done. A sighting of a moved watch is open again. A
-- check of a moved watch is dropped: no release runs it, as the watch has no PR. The watch row is gone.
CREATE TABLE "chats" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "chats_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"team" text NOT NULL,
	"started_by" text,
	"created_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "extractions" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "messages" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "suggestions" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "asks" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "searches" ALTER COLUMN "watch_id" DROP NOT NULL;
--> statement-breakpoint
ALTER TABLE "extractions" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "suggestions" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "asks" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "searches" ADD COLUMN "chat_id" text;
--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "asks" ADD CONSTRAINT "asks_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE TABLE "__chat_moves" ("id" text PRIMARY KEY);
--> statement-breakpoint
INSERT INTO "__chat_moves" ("id")
SELECT "w"."id" FROM "watches" "w"
WHERE EXISTS (SELECT 1 FROM "runs" "r" WHERE "r"."watch_id" = "w"."id" AND "r"."kind" = 'chat')
	OR ("w"."issue" IS NULL AND NOT EXISTS (SELECT 1 FROM "runs" "r" WHERE "r"."watch_id" = "w"."id" AND "r"."kind" in ('ops', 'check')));
--> statement-breakpoint
INSERT INTO "chats" ("id", "team", "started_by", "created_at", "closed_at")
SELECT "w"."id", "w"."team", "w"."started_by", "w"."created_at", "w"."done_at"
FROM "watches" "w" JOIN "__chat_moves" "m" ON "m"."id" = "w"."id"
ORDER BY "w"."seq";
--> statement-breakpoint
CREATE TABLE IF NOT EXISTS "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);
--> statement-breakpoint
WITH "answered" AS (
	UPDATE "questions" SET "status" = 'answered', "answer_text" = 'The chat moved to its own page (ADR 0038). No run reads this answer.',
		"answered_by" = 'watchtower', "answered_at" = now()
	WHERE "status" = 'open' AND "run_id" IN (SELECT "id" FROM "runs" WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves"))
	RETURNING "id", "seq"
)
INSERT INTO "__migration_log" ("line")
SELECT 'Question ' || "id" || ' of a moved chat is answered by watchtower.' FROM "answered" ORDER BY "seq";
--> statement-breakpoint
UPDATE "runs" SET "status" = CASE WHEN "status" = 'waiting' THEN 'done' ELSE "status" END,
	"turn_wakeup_id" = CASE WHEN "status" = 'waiting' THEN NULL ELSE "turn_wakeup_id" END,
	"kind" = 'chat', "issue" = NULL, "chat_id" = "watch_id", "watch_id" = NULL
WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "messages" SET "chat_id" = "watch_id", "watch_id" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "extractions" SET "chat_id" = "watch_id", "watch_id" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "extractions" SET "started_watch_id" = NULL WHERE "started_watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "searches" SET "chat_id" = "watch_id", "watch_id" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "suggestions" SET "chat_id" = "watch_id", "watch_id" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "asks" SET "chat_id" = "watch_id", "watch_id" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
UPDATE "sightings" SET "status" = 'open', "watch_id" = NULL, "decided_at" = NULL WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
WITH "dropped" AS (
	DELETE FROM "checks" WHERE "watch_id" IN (SELECT "id" FROM "__chat_moves") RETURNING "id", "seq"
)
INSERT INTO "__migration_log" ("line")
SELECT 'Check ' || "id" || ' of a moved chat is dropped: no release runs it.' FROM "dropped" ORDER BY "seq";
--> statement-breakpoint
DELETE FROM "watches" WHERE "id" IN (SELECT "id" FROM "__chat_moves");
--> statement-breakpoint
INSERT INTO "__migration_log" ("line")
SELECT 'Moved ' || count(*) || ' chats from watches to chats.' FROM "__chat_moves" HAVING count(*) > 0;
--> statement-breakpoint
DROP TABLE "__chat_moves";
--> statement-breakpoint
CREATE INDEX "extractions_chat_idx" ON "extractions" USING btree ("chat_id");
--> statement-breakpoint
CREATE INDEX "messages_chat_idx" ON "messages" USING btree ("chat_id");
--> statement-breakpoint
CREATE INDEX "runs_chat_idx" ON "runs" USING btree ("chat_id");
--> statement-breakpoint
CREATE UNIQUE INDEX "runs_active_chat_unique" ON "runs" USING btree ("chat_id") WHERE "runs"."status" in ('queued', 'running', 'waiting', 'interrupted');
--> statement-breakpoint
CREATE INDEX "suggestions_chat_idx" ON "suggestions" USING btree ("chat_id");
--> statement-breakpoint
CREATE INDEX "asks_chat_idx" ON "asks" USING btree ("chat_id");
--> statement-breakpoint
CREATE INDEX "searches_chat_idx" ON "searches" USING btree ("chat_id");
--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_one_owner" CHECK (("extractions"."watch_id" is null) <> ("extractions"."chat_id" is null));
--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_one_owner" CHECK (("messages"."watch_id" is null) <> ("messages"."chat_id" is null));
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_one_owner" CHECK (("runs"."watch_id" is null) <> ("runs"."chat_id" is null));
--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_one_owner" CHECK (("suggestions"."watch_id" is null) <> ("suggestions"."chat_id" is null));
--> statement-breakpoint
ALTER TABLE "asks" ADD CONSTRAINT "asks_one_owner" CHECK (("asks"."watch_id" is null) <> ("asks"."chat_id" is null));
--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_one_owner" CHECK (("searches"."watch_id" is null) <> ("searches"."chat_id" is null));
--> statement-breakpoint
CREATE TRIGGER "chats_notify_insert" AFTER INSERT ON "chats" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "chats_notify_update" AFTER UPDATE ON "chats" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "chats_notify_delete" AFTER DELETE ON "chats" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
