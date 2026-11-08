CREATE TABLE "asks" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "asks_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"run_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"status" text NOT NULL,
	"tool_call_id" text,
	"created_at" timestamp with time zone NOT NULL,
	"closed_at" timestamp with time zone
);
--> statement-breakpoint
ALTER TABLE "asks" ADD CONSTRAINT "asks_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "asks" ADD CONSTRAINT "asks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "asks_watch_idx" ON "asks" USING btree ("watch_id");--> statement-breakpoint
CREATE INDEX "asks_status_idx" ON "asks" USING btree ("status");--> statement-breakpoint
CREATE UNIQUE INDEX "asks_tool_call_idx" ON "asks" USING btree ("tool_call_id");--> statement-breakpoint
CREATE TRIGGER "asks_notify_insert" AFTER INSERT ON "asks" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "asks_notify_update" AFTER UPDATE ON "asks" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "asks_notify_delete" AFTER DELETE ON "asks" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
