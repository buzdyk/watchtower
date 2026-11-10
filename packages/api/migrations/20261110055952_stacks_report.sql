CREATE TABLE "stacks_report" (
	"id" integer PRIMARY KEY NOT NULL,
	"stacks" jsonb,
	"error" text,
	"reported_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TRIGGER "stacks_report_notify_insert" AFTER INSERT ON "stacks_report" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "stacks_report_notify_update" AFTER UPDATE ON "stacks_report" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "stacks_report_notify_delete" AFTER DELETE ON "stacks_report" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
