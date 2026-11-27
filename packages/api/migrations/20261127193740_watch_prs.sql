-- The PR log of a watch (WT-1050): one row for each PR of the watch, with the time that it opened, merged and closed
-- with no merge. Each watch with a PR gets one row from pr_url, pr_opened_at and pr_merged_at, with closed_at null. A
-- watch with a PR and no pr_opened_at gets its created_at.
CREATE TABLE "watch_prs" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "watch_prs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"watch_id" text NOT NULL,
	"url" text NOT NULL,
	"opened_at" timestamp with time zone NOT NULL,
	"merged_at" timestamp with time zone,
	"closed_at" timestamp with time zone,
	CONSTRAINT "watch_prs_watch_id_url_pk" PRIMARY KEY("watch_id","url")
);
--> statement-breakpoint
ALTER TABLE "watch_prs" ADD CONSTRAINT "watch_prs_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
INSERT INTO "watch_prs" ("watch_id", "url", "opened_at", "merged_at", "closed_at")
SELECT "id", "pr_url", coalesce("pr_opened_at", "created_at"), "pr_merged_at", NULL FROM "watches" WHERE "pr_url" IS NOT NULL ORDER BY "seq";
--> statement-breakpoint
CREATE TRIGGER "watch_prs_notify_insert" AFTER INSERT ON "watch_prs" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "watch_prs_notify_update" AFTER UPDATE ON "watch_prs" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "watch_prs_notify_delete" AFTER DELETE ON "watch_prs" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
