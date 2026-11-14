ALTER TABLE "runs" ADD COLUMN "status_at" timestamp with time zone;
--> statement-breakpoint
UPDATE "runs" SET "status_at" = "updated_at";
--> statement-breakpoint
ALTER TABLE "runs" ALTER COLUMN "status_at" SET NOT NULL;
