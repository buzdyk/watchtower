CREATE TABLE "supervisor_report" (
	"id" integer PRIMARY KEY NOT NULL,
	"pid" integer NOT NULL,
	"reported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "ops_action" text;--> statement-breakpoint
CREATE TRIGGER "supervisor_report_notify_insert" AFTER INSERT ON "supervisor_report" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "supervisor_report_notify_update" AFTER UPDATE ON "supervisor_report" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "supervisor_report_notify_delete" AFTER DELETE ON "supervisor_report" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
