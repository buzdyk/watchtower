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
--> statement-breakpoint
CREATE INDEX `suggestions_watch_idx` ON `suggestions` (`watch_id`);--> statement-breakpoint
CREATE UNIQUE INDEX `suggestions_tool_call_idx` ON `suggestions` (`tool_call_id`);