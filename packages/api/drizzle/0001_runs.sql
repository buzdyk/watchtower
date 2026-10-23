CREATE TABLE `runs` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text NOT NULL,
	`kind` text,
	`mode` text NOT NULL,
	`status` text NOT NULL,
	`session_id` text,
	`worktree` text,
	`branch` text,
	`pr_url` text,
	`error` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`claimed_at` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `runs_status_idx` ON `runs` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_active_issue_unique` ON `runs` (`issue`) WHERE "runs"."status" in ('queued', 'running');