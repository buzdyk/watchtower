-- Chat on an extraction or an ask starts a chat about the item (WT-875). An item has one chat at most.
ALTER TABLE "chats" ADD COLUMN "extraction_id" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD COLUMN "ask_id" text;
--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_extraction_id_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."extractions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_ask_id_asks_id_fk" FOREIGN KEY ("ask_id") REFERENCES "public"."asks"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE UNIQUE INDEX "chats_extraction_unique" ON "chats" USING btree ("extraction_id") WHERE "chats"."extraction_id" is not null;
--> statement-breakpoint
CREATE UNIQUE INDEX "chats_ask_unique" ON "chats" USING btree ("ask_id") WHERE "chats"."ask_id" is not null;
--> statement-breakpoint
ALTER TABLE "chats" ADD CONSTRAINT "chats_one_item" CHECK ("chats"."extraction_id" is null or "chats"."ask_id" is null);
