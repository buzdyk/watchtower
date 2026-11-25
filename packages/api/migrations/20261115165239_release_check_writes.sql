-- WT-926: the setting releaseTestPr (a PR number) becomes releaseCheckWrites (on or off). A version does not change
-- (ADR 0036), so each team whose current version has a releaseTestPr gets a new version with releaseCheckWrites on and
-- no releaseTestPr. A team with no releaseTestPr gets no new version: the read gives releaseCheckWrites its default, off.
-- The merge check holds only the PR of the branch watchtower/release-checks, so the old test PR loses its hold. Each
-- open watch of the team with that PR thus becomes done, as a close of Watch Tower: the merge check does not merge the
-- PR of a done watch. The user closes the old test PR by hand.
-- A done watch has no active run, so the first statement stops each queued, running, waiting or interrupted run of such
-- a watch, as stopRun does with the writer watchtower: the run fails with stoppedAt, its pending wakeups that start a
-- turn get an ack with delivered false, a Fix here message that waits for it is withdrawn and its extraction is
-- unfiled, and the runner gets a run-stopped wakeup. The waits of the watch close, as in closeIfNoBlocker. Else an
-- answer resumes a run of the done watch, its next question opens the watch again (reopenForRun), and the merge check
-- does not hold the PR. The first statement reads the settings before the second statement adds a version.
CREATE TABLE IF NOT EXISTS "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);--> statement-breakpoint
WITH "current" AS (
	SELECT DISTINCT ON ("team") "team", "settings"
	FROM "team_settings_versions"
	ORDER BY "team", "number" DESC
), "ending" AS (
	SELECT w."id"
	FROM "watches" w
	JOIN "current" c ON c."team" = w."team"
	WHERE jsonb_typeof(c."settings"->'releaseTestPr') = 'number' AND w."done_at" IS NULL
		AND right(w."pr_url", length('/pull/' || (c."settings"->>'releaseTestPr'))) = '/pull/' || (c."settings"->>'releaseTestPr')
), "latest" AS (
	SELECT DISTINCT ON (r."watch_id") r."watch_id", r."id"
	FROM "runs" r
	JOIN "ending" e ON e."id" = r."watch_id"
	ORDER BY r."watch_id", r."created_at" DESC, r."seq" DESC
), "stopped" AS (
	UPDATE "runs" r SET "status" = 'failed', "error" = 'WT-926: the watch of the old test PR ended.', "stopped_at" = now(),
		"stopped_by" = 'watchtower', "stopped_via" = NULL, "turn_wakeup_id" = NULL, "forced_at" = NULL, "updated_at" = now(),
		"status_at" = now()
	FROM "ending" e
	WHERE r."watch_id" = e."id" AND r."status" IN ('queued', 'running', 'waiting', 'interrupted')
	RETURNING r."id", r."watch_id", r."issue"
), "acked" AS (
	UPDATE "wakeups" k SET "acked_at" = now(), "delivered" = false
	WHERE k."acked_at" IS NULL AND (
		(k."run_id" IN (SELECT "id" FROM "stopped") AND k."reason" NOT IN ('file-extraction', 'send-replies'))
		OR (k."run_id" IN (SELECT r."id" FROM "runs" r JOIN "ending" e ON e."id" = r."watch_id")
			AND k."reason" IN ('chat-reply', 'question-answered', 'review-answered', 'review-disputed'))
	)
	RETURNING k."id"
), "told" AS (
	INSERT INTO "wakeups" ("id", "run_id", "reason", "ref_id", "created_at")
	SELECT gen_random_uuid()::text, "id", 'run-stopped', "id", now() FROM "stopped"
	RETURNING "id"
), "fixes" AS (
	SELECT x."id", x."fix_message_id"
	FROM "extractions" x
	JOIN "messages" m ON m."id" = x."fix_message_id"
	JOIN "stopped" s ON s."watch_id" = x."watch_id"
	JOIN "latest" l ON l."id" = s."id"
	WHERE x."status" = 'fixing' AND m."withdrawn_at" IS NULL
		AND NOT EXISTS (
			SELECT 1 FROM "wakeups" k
			WHERE k."reason" = 'chat-reply' AND k."ref_id" = m."id" AND k."acked_at" IS NOT NULL AND k."delivered" = true
		)
), "withdrawn" AS (
	UPDATE "messages" m SET "withdrawn_at" = now() FROM "fixes" f WHERE m."id" = f."fix_message_id" RETURNING m."id"
), "unfiled" AS (
	UPDATE "extractions" x SET "status" = 'unfiled', "error" = NULL, "decided_by" = NULL, "decided_via" = NULL
	FROM "fixes" f WHERE x."id" = f."id" RETURNING x."id"
)
INSERT INTO "__migration_log" ("line")
SELECT 'run ' || "id" || ' of ' || coalesce("issue", 'no issue') || ' on the watch ' || "watch_id" ||
	' of the old test PR is stopped: the watch becomes done.'
FROM "stopped" ORDER BY "watch_id", "id";--> statement-breakpoint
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
