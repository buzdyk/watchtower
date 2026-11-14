-- The token usage and the estimated cost of each Agent SDK query of a run (WT-774): one row for each run, query key
-- and model. Each row has the difference to the rows before it of the same SDK session and model. No retention limit.
CREATE TABLE "run_usage" (
	"run_id" text NOT NULL,
	"key" text NOT NULL,
	"session_id" text NOT NULL,
	"model" text NOT NULL,
	"source" text NOT NULL,
	"input_tokens" bigint NOT NULL,
	"output_tokens" bigint NOT NULL,
	"cache_read_tokens" bigint NOT NULL,
	"cache_creation_tokens" bigint NOT NULL,
	"cost_usd" double precision NOT NULL,
	"cost_basis" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	CONSTRAINT "run_usage_run_id_key_model_pk" PRIMARY KEY("run_id","key","model")
);
--> statement-breakpoint
ALTER TABLE "run_usage" ADD CONSTRAINT "run_usage_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE TRIGGER "run_usage_notify_insert" AFTER INSERT ON "run_usage" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "run_usage_notify_update" AFTER UPDATE ON "run_usage" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "run_usage_notify_delete" AFTER DELETE ON "run_usage" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
