ALTER TABLE "issues" ADD COLUMN "spans_read_at" timestamp with time zone;
--> statement-breakpoint
CREATE TABLE "issue_status_spans" (
	"issue" text NOT NULL,
	"n" integer NOT NULL,
	"status" text NOT NULL,
	"started_at" timestamp with time zone NOT NULL,
	"ended_at" timestamp with time zone,
	CONSTRAINT "issue_status_spans_issue_n_pk" PRIMARY KEY("issue","n")
);
--> statement-breakpoint
ALTER TABLE "issue_status_spans" ADD CONSTRAINT "issue_status_spans_issue_issues_key_fk" FOREIGN KEY ("issue") REFERENCES "public"."issues"("key") ON DELETE cascade ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER "issue_status_spans_notify_insert" AFTER INSERT ON "issue_status_spans" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issue_status_spans_notify_update" AFTER UPDATE ON "issue_status_spans" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issue_status_spans_notify_delete" AFTER DELETE ON "issue_status_spans" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
