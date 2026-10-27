ALTER TABLE "extractions" ADD COLUMN "started_watch_id" text;--> statement-breakpoint
ALTER TABLE "wakeups" ADD COLUMN "then_start" text;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_started_watch_id_watches_id_fk" FOREIGN KEY ("started_watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;