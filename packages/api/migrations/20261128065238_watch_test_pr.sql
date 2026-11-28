ALTER TABLE "watches" ADD COLUMN "test_pr" boolean DEFAULT false NOT NULL;
--> statement-breakpoint
-- The watch of the test PR of the release checks (ADR 0027): its newest run with a branch is on watchtower/release-checks.
UPDATE "watches" SET "test_pr" = true
WHERE (
	SELECT "r"."branch" FROM "runs" "r"
	WHERE "r"."watch_id" = "watches"."id" AND "r"."branch" IS NOT NULL
	ORDER BY "r"."created_at" DESC, "r"."seq" DESC
	LIMIT 1
) = 'watchtower/release-checks';
