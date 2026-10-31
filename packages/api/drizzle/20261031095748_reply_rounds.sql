CREATE TABLE "replies" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "replies_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"round_id" text NOT NULL,
	"thread_id" text NOT NULL,
	"pr" integer NOT NULL,
	"path" text,
	"label" text,
	"triage" text NOT NULL,
	"body" text NOT NULL,
	"resolve" boolean NOT NULL,
	"dropped" boolean DEFAULT false NOT NULL,
	"posted_at" timestamp with time zone
);
--> statement-breakpoint
CREATE TABLE "reply_rounds" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "reply_rounds_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"run_id" text NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"head_sha" text NOT NULL,
	"push_sha" text NOT NULL,
	"status" text NOT NULL,
	"error" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "replies" ADD CONSTRAINT "replies_round_id_reply_rounds_id_fk" FOREIGN KEY ("round_id") REFERENCES "public"."reply_rounds"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_rounds" ADD CONSTRAINT "reply_rounds_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reply_rounds" ADD CONSTRAINT "reply_rounds_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "replies_round_idx" ON "replies" USING btree ("round_id");--> statement-breakpoint
CREATE INDEX "reply_rounds_watch_idx" ON "reply_rounds" USING btree ("watch_id");--> statement-breakpoint
CREATE TRIGGER "replies_notify_insert" AFTER INSERT ON "replies" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "replies_notify_update" AFTER UPDATE ON "replies" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "replies_notify_delete" AFTER DELETE ON "replies" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "reply_rounds_notify_insert" AFTER INSERT ON "reply_rounds" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "reply_rounds_notify_update" AFTER UPDATE ON "reply_rounds" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "reply_rounds_notify_delete" AFTER DELETE ON "reply_rounds" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
