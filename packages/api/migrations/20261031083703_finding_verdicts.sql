CREATE TABLE "finding_verdicts" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "finding_verdicts_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"finding_id" text NOT NULL,
	"verdict" text NOT NULL,
	"body" text NOT NULL,
	"author_run_id" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "findings" ADD COLUMN "status" text DEFAULT 'open' NOT NULL;--> statement-breakpoint
ALTER TABLE "reviews" ADD COLUMN "covers_sha" text;--> statement-breakpoint
ALTER TABLE "finding_verdicts" ADD CONSTRAINT "finding_verdicts_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."findings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_verdicts" ADD CONSTRAINT "finding_verdicts_author_run_id_runs_id_fk" FOREIGN KEY ("author_run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "finding_verdicts_finding_idx" ON "finding_verdicts" USING btree ("finding_id");--> statement-breakpoint
UPDATE "findings" SET "status" = 'answered' WHERE EXISTS (SELECT 1 FROM "finding_answers" WHERE "finding_answers"."finding_id" = "findings"."id");
--> statement-breakpoint
CREATE TRIGGER "finding_verdicts_notify_insert" AFTER INSERT ON "finding_verdicts" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "finding_verdicts_notify_update" AFTER UPDATE ON "finding_verdicts" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "finding_verdicts_notify_delete" AFTER DELETE ON "finding_verdicts" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
