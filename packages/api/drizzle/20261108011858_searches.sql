CREATE TABLE "searches" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "searches_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"run_id" text NOT NULL,
	"question" text NOT NULL,
	"status" text NOT NULL,
	"summary" text,
	"sources" jsonb NOT NULL,
	"queries" jsonb NOT NULL,
	"fetched" jsonb NOT NULL,
	"error" text,
	"tool_call_id" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "searches" ADD CONSTRAINT "searches_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "searches_watch_idx" ON "searches" USING btree ("watch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "searches_tool_call_idx" ON "searches" USING btree ("tool_call_id");--> statement-breakpoint
CREATE TRIGGER "searches_notify_insert" AFTER INSERT ON "searches" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "searches_notify_update" AFTER UPDATE ON "searches" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "searches_notify_delete" AFTER DELETE ON "searches" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
