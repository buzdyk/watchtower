CREATE TABLE `watches` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text,
	`created_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `watches_issue_idx` ON `watches` (`issue`);--> statement-breakpoint
-- Each old run gets a watch of its own, with the issue of the run. The watch takes the ID of the run.
INSERT INTO `watches`("id", "issue", "created_at") SELECT "id", "issue", "created_at" FROM `runs`;--> statement-breakpoint
-- The migrator runs in a transaction, where foreign_keys=OFF does nothing. The rebuilds below defer
-- the foreign key checks to the commit instead.
PRAGMA defer_foreign_keys=ON;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`issue` text,
	`kind` text,
	`prompt` text DEFAULT '' NOT NULL,
	`status` text NOT NULL,
	`session_id` text,
	`worktree` text,
	`branch` text,
	`pr_url` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`claimed_at` text,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_runs`("id", "watch_id", "issue", "kind", "prompt", "status", "session_id", "worktree", "branch", "pr_url", "error", "created_at", "updated_at", "claimed_at") SELECT "id", "id", "issue", "kind", '', "status", "session_id", "worktree", "branch", "pr_url", "error", "created_at", "updated_at", "claimed_at" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
CREATE INDEX `runs_status_idx` ON `runs` (`status`);--> statement-breakpoint
CREATE INDEX `runs_watch_idx` ON `runs` (`watch_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_active_issue_unique` ON `runs` (`issue`) WHERE "runs"."status" in ('queued', 'running');--> statement-breakpoint
-- Other tables refer to sessions. The drop counts their rows as deferred violations, and only an
-- insert into the new sessions table clears them, so the rows go out to a copy and come back.
CREATE TABLE `__old_sessions` AS SELECT * FROM `sessions`;--> statement-breakpoint
DROP TABLE `sessions`;--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`worktree` text,
	`summary` text,
	`sdk_session_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_heartbeat_at` text NOT NULL
);
--> statement-breakpoint
INSERT INTO `sessions`("id", "issue", "kind", "status", "worktree", "summary", "sdk_session_id", "created_at", "updated_at", "last_heartbeat_at") SELECT "id", "issue", "kind", "status", "worktree", "summary", "sdk_session_id", "created_at", "updated_at", "last_heartbeat_at" FROM `__old_sessions`;--> statement-breakpoint
DROP TABLE `__old_sessions`;--> statement-breakpoint
CREATE INDEX `sessions_status_idx` ON `sessions` (`status`);