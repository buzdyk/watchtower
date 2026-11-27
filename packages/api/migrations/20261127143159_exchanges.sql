-- The exchanges of the runs (WT-399): one user input and the turn of the agent that answers it, with the facts of the
-- turn. A past run gets no rows. runs.exchange_head: the HEAD of the worktree at the start of the open exchange.
ALTER TABLE "runs" ADD COLUMN "exchange_head" text;
--> statement-breakpoint
CREATE TABLE "exchanges" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "exchanges_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"watch_id" text,
	"chat_id" text,
	"n" integer NOT NULL,
	"input" text NOT NULL,
	"input_text" text NOT NULL,
	"activity_seq" bigint NOT NULL,
	"message_seq" bigint NOT NULL,
	"question_seq" bigint NOT NULL,
	"duration_ms" bigint NOT NULL,
	"part_started_at" timestamp with time zone,
	"reply_text" text,
	"facts" jsonb,
	"end" text,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "exchanges_run_n_unique" UNIQUE("run_id","n"),
	CONSTRAINT "exchanges_one_owner" CHECK (("exchanges"."watch_id" is null) <> ("exchanges"."chat_id" is null))
);
--> statement-breakpoint
ALTER TABLE "exchanges" ADD CONSTRAINT "exchanges_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "exchanges" ADD CONSTRAINT "exchanges_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "exchanges" ADD CONSTRAINT "exchanges_chat_id_chats_id_fk" FOREIGN KEY ("chat_id") REFERENCES "public"."chats"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "exchanges_open_unique" ON "exchanges" USING btree ("run_id") WHERE "exchanges"."ended_at" is null;
--> statement-breakpoint
CREATE TRIGGER "exchanges_notify_insert" AFTER INSERT ON "exchanges" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "exchanges_notify_update" AFTER UPDATE ON "exchanges" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "exchanges_notify_delete" AFTER DELETE ON "exchanges" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
