ALTER TABLE "runs" ADD COLUMN "from_sighting" boolean DEFAULT false NOT NULL;--> statement-breakpoint
-- A queued implementation run that is the first run of the watch of a sighting gets from_sighting true.
UPDATE "runs" SET "from_sighting" = true
WHERE "status" = 'queued' AND "kind" = 'implementation'
  AND EXISTS (SELECT 1 FROM "sightings" WHERE "sightings"."watch_id" = "runs"."watch_id")
  AND NOT EXISTS (SELECT 1 FROM "runs" AS "earlier" WHERE "earlier"."watch_id" = "runs"."watch_id" AND "earlier"."seq" < "runs"."seq");
