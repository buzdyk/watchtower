ALTER TABLE "extractions" ADD COLUMN "decided_by" text;--> statement-breakpoint
-- Before WATCHTOWER_EXTRACTION_AUTO, the user or the runner took an action: each extraction that is not unfiled,
-- and each filing one, gets a decider. The runner files a leftover extraction after the merge of the PR
-- (ADR 0016) and adds a line to its body: a filed or filing extraction with that line is of "watchtower". A user
-- File that keeps that line also gets "watchtower": the stored data cannot show the difference. After a failed
-- filing, the user dropped or fixed it. Each other action is of the user.
UPDATE "extractions" SET "decided_by" = CASE
    WHEN "status" IN ('filed', 'unfiled') AND "body" LIKE '%Filed by Watch Tower when %' AND "body" LIKE '% merged.'
      THEN 'watchtower'
    ELSE 'user'
  END
WHERE "status" <> 'unfiled'
  OR "id" IN (SELECT "ref_id" FROM "wakeups" WHERE "reason" = 'file-extraction' AND "acked_at" IS NULL);
