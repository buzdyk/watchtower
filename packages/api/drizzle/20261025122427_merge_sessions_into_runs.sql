-- Sessions merge into runs (WT-142). Each run gets the fields of its session, and each reference to a
-- session points to the ID of its run. The migrator runs in a transaction, where foreign_keys=OFF does
-- nothing. The rebuilds below defer the foreign key checks to the commit instead.
PRAGMA defer_foreign_keys=ON;--> statement-breakpoint
-- The run of each session: its latest run. A session with no run moves into a new run in the newest
-- watch of its issue, and the new run takes the ID of the session. A session with no run and no watch
-- gets no run: the migration drops it.
CREATE TABLE `__session_runs` (`session_id` text PRIMARY KEY NOT NULL, `run_id` text, `watch_id` text);--> statement-breakpoint
INSERT INTO `__session_runs`("session_id", "run_id")
SELECT s."id", (SELECT r."id" FROM `runs` r WHERE r."session_id" = s."id" ORDER BY r."created_at" DESC, r.rowid DESC LIMIT 1)
FROM `sessions` s;--> statement-breakpoint
UPDATE `__session_runs` SET "watch_id" = (
  SELECT w."id" FROM `watches` w JOIN `sessions` s ON s."id" = `__session_runs`."session_id"
  WHERE w."issue" = s."issue" ORDER BY w."created_at" DESC, w.rowid DESC LIMIT 1
) WHERE "run_id" IS NULL;--> statement-breakpoint
UPDATE `__session_runs` SET "run_id" = "session_id" WHERE "run_id" IS NULL AND "watch_id" IS NOT NULL;--> statement-breakpoint
-- The migrator logs each line of this table, then drops it.
CREATE TABLE IF NOT EXISTS `__migration_log` (`line` text NOT NULL);--> statement-breakpoint
INSERT INTO `__migration_log`("line")
SELECT 'Session ' || s."id" || ' (' || COALESCE(s."issue", 'no issue') || ', ' || s."kind" || ', ' || s."status"
  || ') has no run and no watch. It is dropped, with '
  || (SELECT count(*) FROM `wakeups` WHERE "session_id" = s."id") || ' wakeups, '
  || (SELECT count(*) FROM `reviews` WHERE "reviewer_session_id" = s."id") || ' reviews, '
  || (SELECT count(*) FROM `findings` f JOIN `reviews` v ON v."id" = f."review_id" WHERE v."reviewer_session_id" = s."id")
  || ' findings, '
  || (SELECT count(*) FROM `finding_answers` a WHERE a."author_session_id" = s."id" OR a."finding_id" IN (
       SELECT f."id" FROM `findings` f JOIN `reviews` v ON v."id" = f."review_id" WHERE v."reviewer_session_id" = s."id"
     )) || ' finding answers, '
  || (SELECT count(*) FROM `drafts` WHERE "session_id" = s."id") || ' drafts and '
  || (SELECT count(*) FROM `draft_docs` d WHERE d."root" IN (SELECT "root" FROM `drafts` WHERE "session_id" = s."id"))
  || ' draft docs. Its questions stay, without a run.'
FROM `sessions` s JOIN `__session_runs` m ON m."session_id" = s."id" WHERE m."run_id" IS NULL;--> statement-breakpoint
DELETE FROM `wakeups` WHERE "session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL);--> statement-breakpoint
DELETE FROM `finding_answers`
WHERE "author_session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL)
  OR "finding_id" IN (
    SELECT f."id" FROM `findings` f JOIN `reviews` r ON r."id" = f."review_id"
    WHERE r."reviewer_session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL)
  );--> statement-breakpoint
DELETE FROM `findings` WHERE "review_id" IN (
  SELECT "id" FROM `reviews` WHERE "reviewer_session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL)
);--> statement-breakpoint
DELETE FROM `reviews` WHERE "reviewer_session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL);--> statement-breakpoint
DELETE FROM `draft_docs` WHERE "root" IN (
  SELECT "root" FROM `drafts` WHERE "session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL)
);--> statement-breakpoint
DELETE FROM `drafts` WHERE "session_id" IN (SELECT "session_id" FROM `__session_runs` WHERE "run_id" IS NULL);--> statement-breakpoint
-- Messages and extractions refer to runs. The drop counts their rows as deferred violations, and only
-- an insert into the new runs table clears them, so the rows go out to a copy and come back.
CREATE TABLE `__old_runs` AS SELECT * FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`issue` text,
	`kind` text,
	`prompt` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`worktree` text,
	`branch` text,
	`pr_url` text,
	`error` text,
	`summary` text,
	`sdk_session_id` text,
	`last_heartbeat_at` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`claimed_at` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
-- A running run whose session waits for an answer is waiting, and it takes the later of the two update
-- times. A run without a kind takes the kind of its session.
INSERT INTO `runs`("id", "watch_id", "issue", "kind", "prompt", "status", "worktree", "branch", "pr_url", "error", "summary", "sdk_session_id", "last_heartbeat_at", "created_at", "updated_at", "claimed_at")
SELECT r."id", r."watch_id", r."issue", COALESCE(r."kind", s."kind"), r."prompt",
  CASE WHEN r."status" = 'running' AND s."status" = 'waiting' THEN 'waiting' ELSE r."status" END,
  COALESCE(r."worktree", s."worktree"), r."branch", r."pr_url", r."error",
  s."summary", s."sdk_session_id", s."last_heartbeat_at", r."created_at",
  CASE WHEN r."status" = 'running' AND s."status" = 'waiting' THEN max(r."updated_at", s."updated_at") ELSE r."updated_at" END,
  r."claimed_at"
FROM `__old_runs` r LEFT JOIN `sessions` s ON s."id" = r."session_id";--> statement-breakpoint
-- A session with no run and a watch: a new run. An active one ends failed, so it does not block the
-- runs of its issue. An answer or a chat message still resumes it.
INSERT INTO `runs`("id", "watch_id", "issue", "kind", "prompt", "status", "worktree", "branch", "pr_url", "error", "summary", "sdk_session_id", "last_heartbeat_at", "created_at", "updated_at", "claimed_at")
SELECT s."id", m."watch_id", s."issue", s."kind", '',
  CASE WHEN s."status" IN ('done', 'failed') THEN s."status" ELSE 'failed' END,
  s."worktree", NULL, NULL,
  CASE WHEN s."status" IN ('done', 'failed') THEN NULL ELSE 'The session had no run when sessions merged into runs.' END,
  s."summary", s."sdk_session_id", s."last_heartbeat_at", s."created_at", s."updated_at", s."created_at"
FROM `sessions` s JOIN `__session_runs` m ON m."session_id" = s."id"
WHERE m."run_id" = s."id";--> statement-breakpoint
DROP TABLE `__old_runs`;--> statement-breakpoint
CREATE INDEX `runs_status_idx` ON `runs` (`status`);--> statement-breakpoint
CREATE INDEX `runs_watch_idx` ON `runs` (`watch_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_active_issue_unique` ON `runs` (`issue`) WHERE "runs"."status" in ('queued', 'running', 'waiting');--> statement-breakpoint
CREATE TABLE `__new_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text,
	`issue` text NOT NULL,
	`question` text NOT NULL,
	`options` text NOT NULL,
	`recommendation` text NOT NULL,
	`context` text NOT NULL,
	`status` text NOT NULL,
	`answer_option_key` text,
	`answer_text` text,
	`answered_by` text,
	`answered_at` text,
	`adr` text,
	`tool_call_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_questions`("id", "run_id", "issue", "question", "options", "recommendation", "context", "status", "answer_option_key", "answer_text", "answered_by", "answered_at", "adr", "tool_call_id", "created_at")
SELECT q."id", m."run_id", q."issue", q."question", q."options", q."recommendation", q."context", q."status", q."answer_option_key", q."answer_text", q."answered_by", q."answered_at", q."adr", q."tool_call_id", q."created_at"
FROM `questions` q LEFT JOIN `__session_runs` m ON m."session_id" = q."session_id";--> statement-breakpoint
DROP TABLE `questions`;--> statement-breakpoint
ALTER TABLE `__new_questions` RENAME TO `questions`;--> statement-breakpoint
CREATE UNIQUE INDEX `questions_tool_call_idx` ON `questions` (`tool_call_id`);--> statement-breakpoint
CREATE INDEX `questions_status_idx` ON `questions` (`status`);--> statement-breakpoint
CREATE INDEX `questions_issue_idx` ON `questions` (`issue`);--> statement-breakpoint
CREATE INDEX `questions_run_idx` ON `questions` (`run_id`);--> statement-breakpoint
CREATE TABLE `__new_wakeups` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`reason` text NOT NULL,
	`ref_id` text NOT NULL,
	`created_at` text NOT NULL,
	`acked_at` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_wakeups`("id", "run_id", "reason", "ref_id", "created_at", "acked_at")
SELECT w."id", m."run_id", w."reason", w."ref_id", w."created_at", w."acked_at"
FROM `wakeups` w JOIN `__session_runs` m ON m."session_id" = w."session_id";--> statement-breakpoint
DROP TABLE `wakeups`;--> statement-breakpoint
ALTER TABLE `__new_wakeups` RENAME TO `wakeups`;--> statement-breakpoint
CREATE INDEX `wakeups_acked_idx` ON `wakeups` (`acked_at`);--> statement-breakpoint
-- Findings refer to reviews, so the rows of reviews go out to a copy and come back, as for runs.
CREATE TABLE `__old_reviews` AS SELECT * FROM `reviews`;--> statement-breakpoint
DROP TABLE `reviews`;--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`head_sha` text NOT NULL,
	`reviewer_run_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`reviewer_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `reviews`("id", "repo", "pr", "head_sha", "reviewer_run_id", "created_at")
SELECT r."id", r."repo", r."pr", r."head_sha", m."run_id", r."created_at"
FROM `__old_reviews` r JOIN `__session_runs` m ON m."session_id" = r."reviewer_session_id";--> statement-breakpoint
DROP TABLE `__old_reviews`;--> statement-breakpoint
CREATE INDEX `reviews_repo_pr_idx` ON `reviews` (`repo`,`pr`);--> statement-breakpoint
CREATE TABLE `__new_finding_answers` (
	`id` text PRIMARY KEY NOT NULL,
	`finding_id` text NOT NULL,
	`triage` text NOT NULL,
	`body` text NOT NULL,
	`fixed_in` text,
	`pinning_test` text,
	`linked_issue` text,
	`author_run_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`finding_id`) REFERENCES `findings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`author_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_finding_answers`("id", "finding_id", "triage", "body", "fixed_in", "pinning_test", "linked_issue", "author_run_id", "created_at")
SELECT a."id", a."finding_id", a."triage", a."body", a."fixed_in", a."pinning_test", a."linked_issue", m."run_id", a."created_at"
FROM `finding_answers` a JOIN `__session_runs` m ON m."session_id" = a."author_session_id";--> statement-breakpoint
DROP TABLE `finding_answers`;--> statement-breakpoint
ALTER TABLE `__new_finding_answers` RENAME TO `finding_answers`;--> statement-breakpoint
CREATE INDEX `finding_answers_finding_idx` ON `finding_answers` (`finding_id`);--> statement-breakpoint
-- Draft docs refer to drafts, so the rows of drafts go out to a copy and come back, as for runs.
CREATE TABLE `__old_drafts` AS SELECT * FROM `drafts`;--> statement-breakpoint
DROP TABLE `drafts`;--> statement-breakpoint
CREATE TABLE `drafts` (
	`root` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`members` text NOT NULL,
	`completed_at` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `drafts`("root", "run_id", "members", "completed_at", "updated_at")
SELECT d."root", m."run_id", d."members", d."completed_at", d."updated_at"
FROM `__old_drafts` d JOIN `__session_runs` m ON m."session_id" = d."session_id";--> statement-breakpoint
DROP TABLE `__old_drafts`;--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
DROP TABLE `__session_runs`;
