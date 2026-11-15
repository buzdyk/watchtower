-- WT-926: the setting releaseTestPr (a PR number) becomes releaseCheckWrites (on or off). A version does not change
-- (ADR 0036), so each team whose current version has a releaseTestPr gets a new version with releaseCheckWrites on and
-- no releaseTestPr. The old test PR stays as it is: the user closes it, or keeps it. A team with no releaseTestPr gets
-- no new version: the read gives releaseCheckWrites its default, off.
CREATE TABLE IF NOT EXISTS "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);--> statement-breakpoint
WITH "current" AS (
	SELECT DISTINCT ON ("team") "team", "number", "settings"
	FROM "team_settings_versions"
	ORDER BY "team", "number" DESC
), "moved" AS (
	INSERT INTO "team_settings_versions" ("id", "team", "number", "note", "settings", "created_at")
	SELECT
		gen_random_uuid()::text,
		"team",
		"number" + 1,
		'WT-926: releaseCheckWrites on, from the test PR #' || ("settings"->>'releaseTestPr'),
		("settings" - 'releaseTestPr') || '{"releaseCheckWrites": true}'::jsonb,
		now()
	FROM "current"
	WHERE jsonb_typeof("settings"->'releaseTestPr') = 'number'
	RETURNING "team", "number", "note"
)
INSERT INTO "__migration_log" ("line")
SELECT 'team settings ' || "team" || ' v' || "number" || ': ' || "note" || '. Close the old test PR by hand, or keep it.' FROM "moved" ORDER BY "team";
