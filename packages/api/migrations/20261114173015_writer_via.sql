-- The actor and the via of the writes of the user and of the overseer (WT-865, ADR 0040). No backfill: a row from
-- before has a null via and keeps its actor.
ALTER TABLE "questions" ADD COLUMN "answered_via" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "stopped_by" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "stopped_via" text;
--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "started_via" text;
--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "done_by" text;
--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "done_via" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "started_via" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "closed_by" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "closed_via" text;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "actor" text;
--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "via" text;
--> statement-breakpoint
ALTER TABLE "extractions" ADD COLUMN "decided_via" text;
