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
);
--> statement-breakpoint
CREATE INDEX `issues_status_idx` ON `issues` (`status`);--> statement-breakpoint
CREATE INDEX `issues_updated_at_idx` ON `issues` (`updated_at`);