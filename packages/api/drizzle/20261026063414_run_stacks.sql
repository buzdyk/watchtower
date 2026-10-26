CREATE TABLE `run_stacks` (
	`run_id` text PRIMARY KEY NOT NULL,
	`project` text NOT NULL,
	`services` text,
	`worktree_runner_pid` integer,
	`error` text,
	`reported_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
