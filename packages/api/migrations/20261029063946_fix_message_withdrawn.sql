ALTER TABLE "extractions" ADD COLUMN "fix_message_id" text;--> statement-breakpoint
ALTER TABLE "messages" ADD COLUMN "withdrawn_at" timestamp with time zone;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_fix_message_id_messages_id_fk" FOREIGN KEY ("fix_message_id") REFERENCES "public"."messages"("id") ON DELETE no action ON UPDATE no action;