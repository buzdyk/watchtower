ALTER TABLE "runs" ADD COLUMN "cwd" text;
--> statement-breakpoint
UPDATE "runs" SET "cwd" = "worktree" WHERE "worktree" IS NOT NULL AND "sdk_session_id" IS NOT NULL;