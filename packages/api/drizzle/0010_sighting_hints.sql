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
--> statement-breakpoint
CREATE UNIQUE INDEX `sighting_hints_sighting_updated_at_unique` ON `sighting_hints` (`sighting_id`,`for_updated_at`);