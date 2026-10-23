PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_runs` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text NOT NULL,
	`kind` text,
	`mode` text,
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
INSERT INTO `__new_runs`("id", "issue", "kind", "mode", "status", "session_id", "worktree", "branch", "pr_url", "error", "created_at", "updated_at", "claimed_at") SELECT "id", "issue", "kind", "mode", "status", "session_id", "worktree", "branch", "pr_url", "error", "created_at", "updated_at", "claimed_at" FROM `runs`;--> statement-breakpoint
DROP TABLE `runs`;--> statement-breakpoint
ALTER TABLE `__new_runs` RENAME TO `runs`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE INDEX `runs_status_idx` ON `runs` (`status`);--> statement-breakpoint
CREATE UNIQUE INDEX `runs_active_issue_unique` ON `runs` (`issue`) WHERE "runs"."status" in ('queued', 'running');