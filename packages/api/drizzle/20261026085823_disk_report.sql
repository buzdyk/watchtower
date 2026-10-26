CREATE TABLE `disk_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`min_free` integer NOT NULL,
	`disks` text NOT NULL,
	`held` integer NOT NULL,
	`reported_at` text NOT NULL
);
