-- The schema of the SQLite store at the cutover, from sqlite_master of the primary database. The tests of copy-sqlite
-- build their SQLite files from it. It follows the Postgres schema: it also has the columns that the Postgres store
-- got after the cutover (extractions.sha, extractions.started_watch_id, wakeups.then_start, the lease columns
-- of runner_report, watches.pr_merged_at, watches.merge_done_at) and the tables that it got after the cutover
-- (extraction_hints, asks). The real SQLite store does not have them.
CREATE TABLE "__drizzle_migrations" (
				id SERIAL PRIMARY KEY,
				hash text NOT NULL,
				created_at numeric
			);
CREATE TABLE `activity` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`kind` text NOT NULL,
	`tool` text,
	`summary` text NOT NULL,
	`status` text,
	`duration_ms` integer,
	`input_hash` text,
	`output_hash` text,
	`tool_use_id` text,
	`agent_id` text,
	`agent_type` text,
	`at` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `asks` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`run_id` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`status` text NOT NULL,
	`tool_call_id` text,
	`created_at` text NOT NULL,
	`closed_at` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `checkout_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`base` text NOT NULL,
	`commit` text,
	`behind` integer,
	`reason` text,
	`reported_at` text NOT NULL
);
CREATE TABLE `disk_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`min_free` integer NOT NULL,
	`disks` text NOT NULL,
	`held` integer NOT NULL,
	`reported_at` text NOT NULL
);
CREATE TABLE `draft_docs` (
	`root` text NOT NULL,
	`ref` text NOT NULL,
	`action` text NOT NULL,
	`title` text NOT NULL,
	`markdown` text NOT NULL,
	`blocked_by` text NOT NULL,
	`problems` text NOT NULL,
	`linear_key` text,
	`published_at` text,
	`previous` text,
	`linear_updated_at` text,
	`turn` text NOT NULL, `written_at` text, `related_at` text,
	PRIMARY KEY(`root`, `ref`),
	FOREIGN KEY (`root`) REFERENCES `drafts`(`root`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `drafts` (
	`root` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`members` text NOT NULL,
	`completed_at` text,
	`updated_at` text NOT NULL, `publish_failure` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `extraction_hints` (
	`id` text PRIMARY KEY NOT NULL,
	`extraction_id` text NOT NULL,
	`question` text NOT NULL,
	`model` text NOT NULL,
	`probabilities` text NOT NULL,
	`answer` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`extraction_id`) REFERENCES `extractions`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE TABLE `extractions` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`run_id` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`team` text NOT NULL,
	`status` text NOT NULL,
	`issue` text,
	`created_at` text NOT NULL, `tool_call_id` text, `error` text, `sha` text, `started_watch_id` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE "finding_answers" (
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
CREATE TABLE `findings` (
	`id` text PRIMARY KEY NOT NULL,
	`review_id` text NOT NULL,
	`label` text NOT NULL,
	`severity` text NOT NULL,
	`path` text NOT NULL,
	`line` integer NOT NULL,
	`end_line` integer,
	`side` text NOT NULL,
	`scenario` text NOT NULL,
	`fix` text NOT NULL,
	`pinning_test` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`review_id`) REFERENCES `reviews`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `issue_blockers` (
	`issue` text NOT NULL,
	`blocker` text NOT NULL,
	`status` text NOT NULL,
	`closed_at` text,
	PRIMARY KEY(`issue`, `blocker`)
);
CREATE TABLE `issue_sync` (
	`id` integer PRIMARY KEY NOT NULL,
	`first_sync_at` text NOT NULL
);
CREATE TABLE `issue_sync_status` (
	`id` integer PRIMARY KEY NOT NULL,
	`last_sync_at` text NOT NULL
);
CREATE TABLE `issues` (
	`key` text PRIMARY KEY NOT NULL,
	`team` text NOT NULL,
	`title` text NOT NULL,
	`status` text NOT NULL,
	`parent` text,
	`labels` text NOT NULL,
	`description` text NOT NULL,
	`prs` text NOT NULL,
	`closed_at` text,
	`updated_at` text NOT NULL,
	`synced_at` text NOT NULL
, `sightable` integer DEFAULT false NOT NULL);
CREATE TABLE "messages" (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`author` text NOT NULL,
	`run_id` text,
	`text` text NOT NULL,
	`created_at` text NOT NULL, `subagent_id` text, `subagent_label` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE "questions" (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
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
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`head_sha` text NOT NULL,
	`reviewer_run_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`reviewer_run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `run_stacks` (
	`run_id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`services` text,
	`worktree_runner_pid` integer,
	`error` text,
	`reported_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `runner_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`claim_stop_reason` text,
	`claim_stop_since` text,
	`claim_retry_at` text,
	`reported_at` text NOT NULL, `lease_runner` text, `lease_pid` integer, `lease_expires_at` text
);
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
	`claimed_at` text, `base_sha` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `sighting_hints` (
	`id` text PRIMARY KEY NOT NULL,
	`sighting_id` text NOT NULL,
	`for_updated_at` text NOT NULL,
	`model` text NOT NULL,
	`p_dev` real NOT NULL,
	`answer` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`sighting_id`) REFERENCES `sightings`(`id`) ON UPDATE no action ON DELETE cascade
);
CREATE TABLE `sightings` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text NOT NULL,
	`status` text NOT NULL,
	`message` text,
	`watch_id` text,
	`created_at` text NOT NULL,
	`decided_at` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `suggestions` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`run_id` text NOT NULL,
	`items` text NOT NULL,
	`tool_call_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE "wakeups" (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
	`reason` text NOT NULL,
	`ref_id` text NOT NULL,
	`created_at` text NOT NULL,
	`acked_at` text, `delivered` integer DEFAULT true NOT NULL, `then_start` text,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
CREATE TABLE `watches` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text,
	`created_at` text NOT NULL
, `done_at` text, `pr_url` text, `pr_opened_at` text, `pr_merged_at` text, `merge_done_at` text);
CREATE INDEX `activity_created_idx` ON `activity` (`created_at`);
CREATE INDEX `activity_run_idx` ON `activity` (`run_id`);
CREATE UNIQUE INDEX `extraction_hints_extraction_question_unique` ON `extraction_hints` (`extraction_id`,`question`);
CREATE UNIQUE INDEX `extractions_tool_call_idx` ON `extractions` (`tool_call_id`);
CREATE INDEX `extractions_watch_idx` ON `extractions` (`watch_id`);
CREATE INDEX `finding_answers_finding_idx` ON `finding_answers` (`finding_id`);
CREATE UNIQUE INDEX `findings_review_label_unique` ON `findings` (`review_id`,`label`);
CREATE INDEX `issues_status_idx` ON `issues` (`status`);
CREATE INDEX `issues_updated_at_idx` ON `issues` (`updated_at`);
CREATE INDEX `messages_watch_idx` ON `messages` (`watch_id`);
CREATE INDEX `questions_issue_idx` ON `questions` (`issue`);
CREATE INDEX `questions_run_idx` ON `questions` (`run_id`);
CREATE INDEX `questions_status_idx` ON `questions` (`status`);
CREATE UNIQUE INDEX `questions_tool_call_idx` ON `questions` (`tool_call_id`);
CREATE INDEX `reviews_repo_pr_idx` ON `reviews` (`repo`,`pr`);
CREATE UNIQUE INDEX `runs_active_issue_unique` ON `runs` (`issue`) WHERE "runs"."status" in ('queued', 'running', 'waiting', 'interrupted');
CREATE INDEX `runs_status_idx` ON `runs` (`status`);
CREATE INDEX `runs_watch_idx` ON `runs` (`watch_id`);
CREATE INDEX `runs_worktree_idx` ON `runs` (`worktree`);
CREATE UNIQUE INDEX `sighting_hints_sighting_updated_at_unique` ON `sighting_hints` (`sighting_id`,`for_updated_at`);
CREATE UNIQUE INDEX `sightings_issue_unique` ON `sightings` (`issue`);
CREATE INDEX `sightings_status_idx` ON `sightings` (`status`);
CREATE UNIQUE INDEX `suggestions_tool_call_idx` ON `suggestions` (`tool_call_id`);
CREATE INDEX `suggestions_watch_idx` ON `suggestions` (`watch_id`);
CREATE INDEX `wakeups_acked_idx` ON `wakeups` (`acked_at`);
CREATE INDEX `watches_issue_idx` ON `watches` (`issue`);
