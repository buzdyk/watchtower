-- WT-796: the team of a watch (ADR 0033). A watch with an issue gets the prefix of the key of its issue. Each other watch, a chat, an ops or a check watch, gets WT.
ALTER TABLE "watches" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "watches" SET "team" = coalesce(split_part("issue", '-', 1), 'WT');
--> statement-breakpoint
ALTER TABLE "watches" ALTER COLUMN "team" SET NOT NULL;
