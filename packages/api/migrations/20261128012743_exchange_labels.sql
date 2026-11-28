-- The labels of the exchanges (WT-401): what happened after the turn. mark: the user marked the turn. finding: the
-- author fixed a review finding on a file that a commit of the exchange changed. A drop of the exchange drops its labels.
CREATE TABLE "exchange_labels" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "exchange_labels_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"exchange_id" text NOT NULL,
	"run_id" text NOT NULL,
	"source" text NOT NULL,
	"value" text NOT NULL,
	"finding_id" text,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "exchange_labels_finding_unique" UNIQUE("finding_id"),
	CONSTRAINT "exchange_labels_finding_source" CHECK (("exchange_labels"."source" = 'finding') = ("exchange_labels"."finding_id" is not null))
);
--> statement-breakpoint
ALTER TABLE "exchange_labels" ADD CONSTRAINT "exchange_labels_exchange_id_exchanges_id_fk" FOREIGN KEY ("exchange_id") REFERENCES "public"."exchanges"("id") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "exchange_labels" ADD CONSTRAINT "exchange_labels_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "exchange_labels" ADD CONSTRAINT "exchange_labels_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."findings"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "exchange_labels_run_idx" ON "exchange_labels" USING btree ("run_id");
--> statement-breakpoint
CREATE INDEX "exchange_labels_exchange_idx" ON "exchange_labels" USING btree ("exchange_id");
--> statement-breakpoint
CREATE INDEX "exchanges_watch_idx" ON "exchanges" USING btree ("watch_id","ended_at");
--> statement-breakpoint
CREATE UNIQUE INDEX "exchange_labels_mark_unique" ON "exchange_labels" USING btree ("exchange_id") WHERE "exchange_labels"."source" = 'mark';
--> statement-breakpoint
CREATE TRIGGER "exchange_labels_notify_insert" AFTER INSERT ON "exchange_labels" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "exchange_labels_notify_update" AFTER UPDATE ON "exchange_labels" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "exchange_labels_notify_delete" AFTER DELETE ON "exchange_labels" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
