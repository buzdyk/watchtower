-- The drain record of the runner of each team (WT-820): the runner that it names claims no run and resumes no run.
ALTER TABLE "runner_report" ADD COLUMN "drain_ops_run_id" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "drain_runner" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "drain_since" timestamp with time zone;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "drain_until" timestamp with time zone;
