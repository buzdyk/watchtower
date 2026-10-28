ALTER TABLE "runner_report" ALTER COLUMN "reported_at" DROP NOT NULL;--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "lease_runner" text;--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "lease_pid" integer;--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "lease_expires_at" timestamp with time zone;