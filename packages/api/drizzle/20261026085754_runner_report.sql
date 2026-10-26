CREATE TABLE `runner_report` (
	`id` integer PRIMARY KEY NOT NULL,
	`claim_stop_reason` text,
	`claim_stop_since` text,
	`claim_retry_at` text,
	`reported_at` text NOT NULL
);
