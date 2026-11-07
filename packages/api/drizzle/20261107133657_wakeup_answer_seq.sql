ALTER TABLE "wakeups" ADD COLUMN "answer_seq" bigint;--> statement-breakpoint
CREATE INDEX "wakeups_ref_reason_idx" ON "wakeups" USING btree ("ref_id","reason");--> statement-breakpoint
UPDATE "wakeups" SET "answer_seq" = (
  SELECT max("finding_answers"."seq") FROM "finding_answers"
  INNER JOIN "findings" ON "findings"."id" = "finding_answers"."finding_id"
  WHERE "findings"."review_id" = "wakeups"."ref_id" AND "finding_answers"."created_at" <= "wakeups"."created_at"
) WHERE "reason" = 'review-answered';
