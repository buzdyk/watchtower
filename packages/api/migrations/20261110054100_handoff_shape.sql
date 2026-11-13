ALTER TABLE "runs" ADD COLUMN "handoff_shape" jsonb;
--> statement-breakpoint
ALTER TABLE "watches" ADD COLUMN "full_handoff" boolean DEFAULT false NOT NULL;
