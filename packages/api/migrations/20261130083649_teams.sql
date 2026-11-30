-- The teams of the api (WT-1150, ADR 0033): one row for each team. A person makes it in the web app. The rows of the
-- teams from before this table: WT, and each team of a runner report (also a row of only a lease), of a token that is
-- not revoked, of a settings version and of a bundle. So no running runner gets the 400 of a team with no row.
CREATE TABLE "teams" (
	"team" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
INSERT INTO "teams" ("team", "created_at")
SELECT "team", now() FROM (
	SELECT 'WT' AS "team"
	UNION SELECT "team" FROM "runner_report"
	UNION SELECT "team" FROM "team_tokens" WHERE "revoked_at" IS NULL
	UNION SELECT "team" FROM "team_settings_versions"
	UNION SELECT "team" FROM "team_bundles"
) AS "known";
--> statement-breakpoint
CREATE TRIGGER "teams_notify_insert" AFTER INSERT ON "teams" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "teams_notify_update" AFTER UPDATE ON "teams" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "teams_notify_delete" AFTER DELETE ON "teams" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
