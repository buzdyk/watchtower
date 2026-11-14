-- A filed finding can point to an extraction instead of a Linear issue (WT-141).
ALTER TABLE "finding_answers" ADD COLUMN "extraction_id" text;--> statement-breakpoint
ALTER TABLE "finding_answers" ADD CONSTRAINT "finding_answers_extraction_id_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."extractions"("id") ON DELETE no action ON UPDATE no action;
