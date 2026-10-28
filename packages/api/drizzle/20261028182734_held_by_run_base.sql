ALTER TABLE "runs" ADD COLUMN "base" text;--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "held_by" jsonb DEFAULT '[]'::jsonb NOT NULL;