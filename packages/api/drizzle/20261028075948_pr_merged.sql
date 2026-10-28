ALTER TABLE "watches" ADD COLUMN "pr_merged_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "merge_done_at" timestamp with time zone;