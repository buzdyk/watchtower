-- Who answers a question (WT-1122): the overseer, or the user with a reason. A question from before this release
-- is of the overseer.
ALTER TABLE "questions" ADD COLUMN "owner" text DEFAULT 'overseer' NOT NULL;
--> statement-breakpoint
ALTER TABLE "questions" ADD COLUMN "owner_reason" text;
