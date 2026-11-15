-- The turn log of the runs (WT-953): one row for each claim and each change to running of a run, other than a chat
-- turn, with the end of the turn. A past run gets no rows: the metrics keep its estimate.
CREATE TABLE "run_turns" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "run_turns_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"run_id" text NOT NULL,
	"n" integer NOT NULL,
	"queued_at" timestamp with time zone NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	"end_status" text,
	"wakeup_reason" text,
	CONSTRAINT "run_turns_run_id_n_pk" PRIMARY KEY("run_id","n")
);
--> statement-breakpoint
ALTER TABLE "run_turns" ADD CONSTRAINT "run_turns_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "run_turns_open_unique" ON "run_turns" USING btree ("run_id") WHERE "run_turns"."ended_at" is null;
--> statement-breakpoint
CREATE TRIGGER "run_turns_notify_insert" AFTER INSERT ON "run_turns" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "run_turns_notify_update" AFTER UPDATE ON "run_turns" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "run_turns_notify_delete" AFTER DELETE ON "run_turns" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
