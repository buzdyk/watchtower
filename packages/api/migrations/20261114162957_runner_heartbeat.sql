-- WT-553: the host and the code version of the runner of the team, and its last heartbeat, for the runner row.
ALTER TABLE "runner_report" ADD COLUMN "host" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "code_commit" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "code_digest" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "heartbeat_at" timestamp with time zone;
