CREATE TABLE `issue_sync` (
	`id` integer PRIMARY KEY NOT NULL,
	`first_sync_at` text NOT NULL
);
--> statement-breakpoint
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
--> statement-breakpoint
CREATE UNIQUE INDEX `sightings_issue_unique` ON `sightings` (`issue`);--> statement-breakpoint
CREATE INDEX `sightings_status_idx` ON `sightings` (`status`);--> statement-breakpoint
ALTER TABLE `issues` ADD `sightable` integer DEFAULT false NOT NULL;--> statement-breakpoint
-- A store with issues had its first sync before this migration. Its stored issues do not become
-- sightings. The cutoff is the sync cursor, so an issue that Linear changed after the last sync can.
INSERT INTO `issue_sync`("id", "first_sync_at") SELECT 1, `updated_at` FROM `issues` ORDER BY `updated_at` DESC LIMIT 1;
