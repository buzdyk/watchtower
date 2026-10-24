CREATE TABLE `extractions` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`run_id` text NOT NULL,
	`title` text NOT NULL,
	`body` text NOT NULL,
	`team` text NOT NULL,
	`status` text NOT NULL,
	`issue` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `extractions_watch_idx` ON `extractions` (`watch_id`);