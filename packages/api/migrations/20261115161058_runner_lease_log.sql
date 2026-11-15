-- WT-957: the log of the runner lease of each team, for the restarts and the heartbeat gaps of the Health tab.
CREATE TABLE "runner_lease_log" (
	"seq" bigint PRIMARY KEY GENERATED ALWAYS AS IDENTITY (sequence name "runner_lease_log_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"team" text NOT NULL,
	"at" timestamp with time zone NOT NULL,
	"runner" text NOT NULL,
	"pid" integer,
	"restart" boolean NOT NULL,
	"gap_from" timestamp with time zone
);
--> statement-breakpoint
CREATE INDEX "runner_lease_log_team_at_idx" ON "runner_lease_log" USING btree ("team","at");
--> statement-breakpoint
CREATE TRIGGER "runner_lease_log_notify_insert" AFTER INSERT ON "runner_lease_log" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "runner_lease_log_notify_update" AFTER UPDATE ON "runner_lease_log" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "runner_lease_log_notify_delete" AFTER DELETE ON "runner_lease_log" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
