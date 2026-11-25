-- The team tokens (WT-989). The store keeps only the sha256 of each token.
CREATE TABLE "team_tokens" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "team_tokens_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"team" text NOT NULL,
	"repo" text NOT NULL,
	"token_hash" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	"revoked_at" timestamp with time zone,
	CONSTRAINT "team_tokens_token_hash_unique" UNIQUE("token_hash")
);
--> statement-breakpoint
CREATE TRIGGER "team_tokens_notify_insert" AFTER INSERT ON "team_tokens" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_tokens_notify_update" AFTER UPDATE ON "team_tokens" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_tokens_notify_delete" AFTER DELETE ON "team_tokens" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
