-- WT-797: one supervisor report for each team (ADR 0033). The report of the store, one row at most, becomes the report of WT.
ALTER TABLE "supervisor_report" ADD COLUMN "team" text;
--> statement-breakpoint
UPDATE "supervisor_report" SET "team" = 'WT';
--> statement-breakpoint
ALTER TABLE "supervisor_report" DROP COLUMN "id";
--> statement-breakpoint
ALTER TABLE "supervisor_report" ALTER COLUMN "team" SET NOT NULL;
--> statement-breakpoint
ALTER TABLE "supervisor_report" ADD PRIMARY KEY ("team");
