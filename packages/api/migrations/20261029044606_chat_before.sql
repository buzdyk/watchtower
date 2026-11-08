ALTER TABLE "runs" RENAME COLUMN "failed_before" TO "chat_before";--> statement-breakpoint
UPDATE "runs" SET "chat_before" = jsonb_build_object('status', 'failed', 'error', "chat_before"->'error') WHERE "chat_before" IS NOT NULL;
