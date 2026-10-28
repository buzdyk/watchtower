ALTER TABLE "extractions" ADD COLUMN "decided_by" text;--> statement-breakpoint
-- Before WATCHTOWER_EXTRACTION_AUTO, only the user took an action: each extraction that is not unfiled, and each
-- filing one, was decided by the user.
UPDATE "extractions" SET "decided_by" = 'user'
WHERE "status" <> 'unfiled'
  OR "id" IN (SELECT "ref_id" FROM "wakeups" WHERE "reason" = 'file-extraction' AND "acked_at" IS NULL);
