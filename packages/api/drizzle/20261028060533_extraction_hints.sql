CREATE TABLE "extraction_hints" (
	"id" text PRIMARY KEY NOT NULL,
	"extraction_id" text NOT NULL,
	"question" text NOT NULL,
	"model" text NOT NULL,
	"probabilities" jsonb NOT NULL,
	"answer" text,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
ALTER TABLE "extraction_hints" ADD CONSTRAINT "extraction_hints_extraction_id_extractions_id_fk" FOREIGN KEY ("extraction_id") REFERENCES "public"."extractions"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
CREATE UNIQUE INDEX "extraction_hints_extraction_question_unique" ON "extraction_hints" USING btree ("extraction_id","question");