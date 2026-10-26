CREATE TABLE `checkout_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`status` text NOT NULL,
	`base` text NOT NULL,
	`commit` text,
	`behind` integer,
	`reason` text,
	`reported_at` text NOT NULL
);
