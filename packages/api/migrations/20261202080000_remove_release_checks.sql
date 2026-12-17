-- WT-1220: Watch Tower has no release checks (ADR 0043). The checks table and the column watches.test_pr go. The data of
-- the old feature is cleaned first, in this order. A done check watch keeps its run of the kind check, its asks and its
-- extractions: only the open work ends. The runs and the watches end as Watch Tower, as stopRun does with the writer
-- watchtower and as the WT-926 migration did: a run fails with stopped_at and stopped_by watchtower, its open turn ends
-- failed, its open exchange closes with the end failed and commits null, held_by and held_by_paths become empty, an
-- interrupted run loses its turn_runner, its pending wakeups that start a turn get an ack with delivered false, a Fix
-- here message that waits for it is withdrawn and its extraction is unfiled, and the runner gets a run-stopped wakeup.
-- A chat-reply message of a stopped run goes to no later run: its watch becomes done, so no run of it resumes. The
-- doneReason of a watch stays null, as in WT-926. The user closes the test PR of the branch watchtower/release-checks by
-- hand: a log line of step 4 says so.
CREATE TABLE IF NOT EXISTS "__migration_log" ("seq" integer GENERATED ALWAYS AS IDENTITY, "line" text NOT NULL);--> statement-breakpoint
-- Step 1: each open ask of a run of the kind check is dismissed, as POST /asks/:id/dismiss writes it.
WITH "dismissed" AS (
	UPDATE "asks" a SET "status" = 'dismissed', "closed_at" = now()
	FROM "runs" r
	WHERE a."run_id" = r."id" AND r."kind" = 'check' AND a."status" = 'open'
	RETURNING a."id", a."title"
)
INSERT INTO "__migration_log" ("line")
SELECT 'ask ' || "id" || ' of a release check run is dismissed: ' || "title" FROM "dismissed" ORDER BY "id";--> statement-breakpoint
-- Step 2: the runs that steps 3 and 4 stop: each queued, running, waiting or interrupted run of the kind check, and of
-- an open watch with test_pr. Each open turn of such a run ends failed (endTurn). Each open exchange of such a run
-- closes with the end failed at the time of the stop, with the reply and the facts of closeExchange, and its run gets
-- exchange_head null. A Fix here message that waits for such a run, when it is the latest run of its watch, is
-- withdrawn, and its extraction is unfiled (withdrawWaitingFixes). Steps 3 and 4 stop the runs in the same
-- transaction, so now() is the stop time.
WITH "stopping" AS (
	SELECT r."id", r."watch_id"
	FROM "runs" r
	WHERE r."status" IN ('queued', 'running', 'waiting', 'interrupted')
		AND (r."kind" = 'check' OR r."watch_id" IN (SELECT "id" FROM "watches" WHERE "test_pr" AND "done_at" IS NULL))
), "turns" AS (
	UPDATE "run_turns" t SET "ended_at" = now(), "end_status" = 'failed'
	WHERE t."ended_at" IS NULL AND t."run_id" IN (SELECT "id" FROM "stopping")
	RETURNING t."run_id"
), "opened" AS (
	SELECT e."id", e."run_id", e."watch_id", e."chat_id", e."activity_seq", e."message_seq", e."partial",
		e."duration_ms" + CASE WHEN e."part_started_at" IS NULL THEN 0
			ELSE greatest(0, floor(extract(epoch FROM now() - e."part_started_at") * 1000))::bigint END AS "duration"
	FROM "exchanges" e
	WHERE e."ended_at" IS NULL AND e."run_id" IN (SELECT "id" FROM "stopping")
), "acts" AS (
	SELECT a."run_id", a."seq", a."kind", a."tool", a."status", a."summary",
		CASE WHEN a."agent_id" IS NULL THEN '' ELSE '[' || coalesce(nullif(a."agent_type", ''), 'subagent') || '] ' END ||
			coalesce(a."tool", '') || CASE WHEN a."status" IN ('error', 'denied') THEN ' ✗' ELSE '' END ||
			CASE WHEN a."summary" <> '' THEN ' ' || a."summary" ELSE '' END AS "line"
	FROM "activity" a
	JOIN "opened" o ON o."run_id" = a."run_id"
	WHERE a."seq" > o."activity_seq"
), "tools" AS (
	SELECT "run_id", "seq", "tool", "status", "summary",
		CASE WHEN length("line") > 200 THEN left("line", 199) || '…' ELSE "line" END AS "line",
		row_number() OVER (PARTITION BY "run_id" ORDER BY "seq") AS "i",
		count(*) OVER (PARTITION BY "run_id") AS "total"
	FROM "acts" WHERE "kind" = 'tool'
), "trail" AS (
	SELECT "run_id", jsonb_agg("line" ORDER BY "o") AS "lines"
	FROM (
		SELECT "run_id", "i"::numeric AS "o", "line" FROM "tools" WHERE "total" <= 100 OR "i" <= 20 OR "i" > "total" - 80
		UNION ALL
		SELECT DISTINCT "run_id", 20.5, '… ' || ("total" - 100) || ' more …' FROM "tools" WHERE "total" > 100
	) l
	GROUP BY "run_id"
), "edited" AS (
	SELECT "run_id", jsonb_agg("summary" ORDER BY "first") AS "files"
	FROM (
		SELECT "run_id", "summary", min("seq") AS "first" FROM "tools"
		WHERE "status" = 'ok' AND "tool" IN ('Edit', 'MultiEdit', 'Write', 'NotebookEdit') AND "summary" <> ''
		GROUP BY "run_id", "summary"
	) f
	GROUP BY "run_id"
), "closed" AS (
	UPDATE "exchanges" e SET
		"reply_text" = coalesce((
			SELECT string_agg(m."text", E'\n\n' ORDER BY m."seq") FROM "messages" m
			WHERE m."run_id" = o."run_id" AND m."author" = 'agent' AND m."subagent_id" IS NULL AND NOT m."note"
				AND m."seq" > o."message_seq"
				AND (CASE WHEN o."watch_id" IS NOT NULL THEN m."watch_id" = o."watch_id" ELSE m."chat_id" = o."chat_id" END)
		), ''),
		"facts" = jsonb_build_object(
			'toolCalls', (SELECT count(*) FROM "tools" t WHERE t."run_id" = o."run_id"),
			'toolErrors', (SELECT count(*) FROM "tools" t WHERE t."run_id" = o."run_id" AND t."status" = 'error'),
			'denied', (SELECT count(*) FROM "tools" t WHERE t."run_id" = o."run_id" AND t."status" = 'denied'),
			'filesEdited', coalesce((SELECT d."files" FROM "edited" d WHERE d."run_id" = o."run_id"), '[]'::jsonb),
			'subagents', (SELECT count(*) FROM "acts" a WHERE a."run_id" = o."run_id" AND a."kind" = 'subagent-start'),
			'durationMs', o."duration",
			'trail', coalesce((SELECT l."lines" FROM "trail" l WHERE l."run_id" = o."run_id"), '[]'::jsonb),
			'commits', NULL,
			'partial', o."partial"
		),
		"end" = 'failed', "ended_at" = now(), "duration_ms" = o."duration", "part_started_at" = NULL
	FROM "opened" o
	WHERE e."id" = o."id"
	RETURNING e."run_id"
), "headless" AS (
	UPDATE "runs" r SET "exchange_head" = NULL WHERE r."id" IN (SELECT "run_id" FROM "closed")
	RETURNING r."id"
), "latest" AS (
	SELECT DISTINCT ON (r."watch_id") r."watch_id", r."id"
	FROM "runs" r
	WHERE r."watch_id" IN (SELECT "watch_id" FROM "stopping")
	ORDER BY r."watch_id", r."created_at" DESC, r."seq" DESC
), "fixes" AS (
	SELECT x."id", x."fix_message_id"
	FROM "extractions" x
	JOIN "messages" m ON m."id" = x."fix_message_id"
	JOIN "stopping" s ON s."watch_id" = x."watch_id"
	JOIN "latest" l ON l."id" = s."id"
	WHERE x."status" = 'fixing' AND m."withdrawn_at" IS NULL
		AND NOT EXISTS (
			SELECT 1 FROM "wakeups" k
			WHERE k."reason" = 'chat-reply' AND k."ref_id" = m."id" AND k."acked_at" IS NOT NULL AND k."delivered" = true
		)
), "withdrawn" AS (
	UPDATE "messages" m SET "withdrawn_at" = now() FROM "fixes" f WHERE m."id" = f."fix_message_id" RETURNING m."id"
)
UPDATE "extractions" x SET "status" = 'unfiled', "error" = NULL, "decided_by" = NULL, "decided_via" = NULL
FROM "fixes" f WHERE x."id" = f."id";--> statement-breakpoint
-- Step 3: each queued, running, waiting or interrupted run of the kind check fails, and its watch becomes done. A check
-- watch takes no other run (ADR 0024), so it has no other run with a wakeup for step 4 to ack.
WITH "stopped" AS (
	UPDATE "runs" r SET "status" = 'failed', "error" = 'WT-1220: the release checks ended.', "stopped_at" = now(),
		"stopped_by" = 'watchtower', "stopped_via" = NULL, "turn_wakeup_id" = NULL, "forced_at" = NULL, "held_by" = '[]'::jsonb,
		"held_by_paths" = '[]'::jsonb, "turn_runner" = CASE WHEN r."status" = 'interrupted' THEN NULL ELSE r."turn_runner" END,
		"updated_at" = now(), "status_at" = now()
	WHERE r."kind" = 'check' AND r."status" IN ('queued', 'running', 'waiting', 'interrupted')
	RETURNING r."id", r."watch_id"
), "acked" AS (
	UPDATE "wakeups" k SET "acked_at" = now(), "delivered" = false
	WHERE k."acked_at" IS NULL AND k."run_id" IN (SELECT "id" FROM "stopped") AND k."reason" NOT IN ('file-extraction', 'send-replies')
	RETURNING k."id"
), "told" AS (
	INSERT INTO "wakeups" ("id", "run_id", "reason", "ref_id", "created_at")
	SELECT gen_random_uuid()::text, "id", 'run-stopped', "id", now() FROM "stopped"
	RETURNING "id"
), "ended" AS (
	UPDATE "watches" w SET "done_at" = now(), "done_by" = 'watchtower', "done_via" = NULL
	WHERE w."done_at" IS NULL AND w."id" IN (SELECT "watch_id" FROM "stopped")
	RETURNING w."id"
)
INSERT INTO "__migration_log" ("line")
SELECT 'release check run ' || s."id" || ' on the watch ' || s."watch_id" || ' is stopped' ||
	CASE WHEN s."watch_id" IN (SELECT "id" FROM "ended") THEN ': the watch becomes done.' ELSE '.' END
FROM "stopped" s ORDER BY s."watch_id", s."id";--> statement-breakpoint
-- Step 4: each open watch with test_pr becomes done. A done watch has no active run, so each active run of such a watch
-- stops first, as in step 3.
WITH "ending" AS (
	SELECT "id" FROM "watches" WHERE "test_pr" AND "done_at" IS NULL
), "stopped" AS (
	UPDATE "runs" r SET "status" = 'failed', "error" = 'WT-1220: the release checks ended.', "stopped_at" = now(),
		"stopped_by" = 'watchtower', "stopped_via" = NULL, "turn_wakeup_id" = NULL, "forced_at" = NULL, "held_by" = '[]'::jsonb,
		"held_by_paths" = '[]'::jsonb, "turn_runner" = CASE WHEN r."status" = 'interrupted' THEN NULL ELSE r."turn_runner" END,
		"updated_at" = now(), "status_at" = now()
	WHERE r."watch_id" IN (SELECT "id" FROM "ending") AND r."status" IN ('queued', 'running', 'waiting', 'interrupted')
	RETURNING r."id"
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
), "ended" AS (
	UPDATE "watches" w SET "done_at" = now(), "done_by" = 'watchtower', "done_via" = NULL
	WHERE w."id" IN (SELECT "id" FROM "ending")
	RETURNING w."id", w."issue", w."pr_url"
)
INSERT INTO "__migration_log" ("line")
SELECT 'watch ' || "id" || ' of ' || coalesce("issue", 'no issue') || ' with a test PR becomes done: the runner does not merge its PR' ||
	coalesce(' ' || "pr_url", '') || '. Close the PR of the branch watchtower/release-checks by hand.'
FROM "ended" ORDER BY "id";--> statement-breakpoint
-- Step 5: the table and the column go.
DROP TABLE "checks";--> statement-breakpoint
ALTER TABLE "watches" DROP COLUMN "test_pr";
