ALTER TABLE "extractions" ADD COLUMN "decided_at" timestamp with time zone;--> statement-breakpoint
UPDATE "extractions" SET "decided_at" = "created_at" WHERE "status" IN ('filed', 'dropped', 'fixed');
