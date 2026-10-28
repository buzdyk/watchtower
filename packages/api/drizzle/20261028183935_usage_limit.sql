ALTER TABLE "runner_report" ADD COLUMN "usage_limit_since" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "usage_limit_resets_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "usage_limit_type" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "failed_before" jsonb;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "due_at" timestamp with time zone;