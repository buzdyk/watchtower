-- Start now on a queued run (WT-817): the run takes the forced slot of the runner when max_runs is full.
ALTER TABLE "runs" ADD COLUMN "forced_at" timestamp with time zone;
--> statement-breakpoint
-- The agent turns of the runner of the team, for the runner row.
ALTER TABLE "runner_report" ADD COLUMN "slots_max_runs" integer;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "slots_active" integer;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "slots_forced" integer;
