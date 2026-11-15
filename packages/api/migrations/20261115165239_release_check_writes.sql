-- WT-926: the setting releaseTestPr (a PR number) becomes releaseCheckWrites (on or off). A version does not change
-- (ADR 0036), so each team whose current version has a releaseTestPr gets a new version with releaseCheckWrites on and
-- no releaseTestPr. A team with no releaseTestPr gets no new version: the read gives releaseCheckWrites its default, off.
-- The merge check holds only the PR of the branch watchtower/release-checks, so the old test PR loses its hold. Each
-- open watch of the team with that PR thus becomes done, as a close of Watch Tower: the merge check does not merge the
-- PR of a done watch. The user closes the old test PR by hand.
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
), "ended" AS (
	UPDATE "watches" w SET "done_at" = now(), "done_by" = 'watchtower', "done_via" = NULL
	FROM "current" c
	WHERE c."team" = w."team" AND jsonb_typeof(c."settings"->'releaseTestPr') = 'number' AND w."done_at" IS NULL
		AND right(w."pr_url", length('/pull/' || (c."settings"->>'releaseTestPr'))) = '/pull/' || (c."settings"->>'releaseTestPr')
	RETURNING w."id", w."team", w."issue", w."pr_url"
)
INSERT INTO "__migration_log" ("line")
SELECT "line" FROM (
	SELECT "team", 0 AS "o", '' AS "id",
		'team settings ' || "team" || ' v' || "number" || ': ' || "note" || '. The merge check no longer holds the old test PR.' AS "line"
	FROM "moved"
	UNION ALL
	SELECT "team", 1, "id",
		'watch ' || "id" || ' of ' || coalesce("issue", 'no issue') || ' on the old test PR ' || "pr_url" ||
		' is done: the runner does not merge the PR, but the merge check no longer holds it from a merge. Close the PR by hand.'
	FROM "ended"
) l ORDER BY "team", "o", "id";
