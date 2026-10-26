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
--> statement-breakpoint
CREATE INDEX `activity_run_idx` ON `activity` (`run_id`);--> statement-breakpoint
CREATE INDEX `activity_created_idx` ON `activity` (`created_at`);