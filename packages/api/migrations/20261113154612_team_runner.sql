-- WT-795: one row for each team (ADR 0033). The rows of the store, one at most in each table, become the rows of WT.
ALTER TABLE "runner_report" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "runner_report" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "runner_report" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "runner_report" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "checkout_report" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "checkout_report" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "checkout_report" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "checkout_report" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "checkout_report" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "disk_report" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "disk_report" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "disk_report" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "disk_report" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "disk_report" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "stacks_report" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "stacks_report" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "stacks_report" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "stacks_report" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "stacks_report" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "issue_sync" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "issue_sync" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "issue_sync" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "issue_sync" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "issue_sync" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "issue_sync_status" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "issue_sync_status" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "issue_sync_status" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "issue_sync_status" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "issue_sync_status" ADD PRIMARY KEY ("team");
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "repo" text;
--> statement-breakpoint
ALTER TABLE "runner_report" ADD COLUMN "contract" text;
--> statement-breakpoint
-- The first sync of the store was the first sync of each team that it synced. The sightable rule keeps it for the
-- teams of the stored issues.
INSERT INTO "issue_sync" ("team", "first_sync_at") SELECT DISTINCT "issues"."team", "issue_sync"."first_sync_at" FROM "issues", "issue_sync" WHERE "issue_sync"."team" = 'WT' AND "issues"."team" <> 'WT';
