CREATE TABLE `finding_answers` (
	`id` text PRIMARY KEY NOT NULL,
	`finding_id` text NOT NULL,
	`triage` text NOT NULL,
	`body` text NOT NULL,
	`fixed_in` text,
	`pinning_test` text,
	`linked_issue` text,
	`author_session_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`finding_id`) REFERENCES `findings`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`author_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `finding_answers_finding_idx` ON `finding_answers` (`finding_id`);--> statement-breakpoint
CREATE TABLE `findings` (
	`id` text PRIMARY KEY NOT NULL,
	`review_id` text NOT NULL,
	`label` text NOT NULL,
	`severity` text NOT NULL,
	`path` text NOT NULL,
	`line` integer NOT NULL,
	`end_line` integer,
	`side` text NOT NULL,
	`scenario` text NOT NULL,
	`fix` text NOT NULL,
	`pinning_test` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`review_id`) REFERENCES `reviews`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE UNIQUE INDEX `findings_review_label_unique` ON `findings` (`review_id`,`label`);--> statement-breakpoint
CREATE TABLE `questions` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`issue` text NOT NULL,
	`question` text NOT NULL,
	`options` text NOT NULL,
	`recommendation` text NOT NULL,
	`context` text NOT NULL,
	`status` text NOT NULL,
	`answer_option_key` text,
	`answer_text` text,
	`answered_by` text,
	`answered_at` text,
	`adr` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `questions_status_idx` ON `questions` (`status`);--> statement-breakpoint
CREATE INDEX `questions_issue_idx` ON `questions` (`issue`);--> statement-breakpoint
CREATE TABLE `reviews` (
	`id` text PRIMARY KEY NOT NULL,
	`repo` text NOT NULL,
	`pr` integer NOT NULL,
	`head_sha` text NOT NULL,
	`reviewer_session_id` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`reviewer_session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `reviews_repo_pr_idx` ON `reviews` (`repo`,`pr`);--> statement-breakpoint
CREATE TABLE `sessions` (
	`id` text PRIMARY KEY NOT NULL,
	`issue` text NOT NULL,
	`kind` text NOT NULL,
	`status` text NOT NULL,
	`worktree` text,
	`summary` text,
	`sdk_session_id` text,
	`created_at` text NOT NULL,
	`updated_at` text NOT NULL,
	`last_heartbeat_at` text NOT NULL
);
--> statement-breakpoint
CREATE INDEX `sessions_status_idx` ON `sessions` (`status`);--> statement-breakpoint
CREATE TABLE `wakeups` (
	`id` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`reason` text NOT NULL,
	`ref_id` text NOT NULL,
	`created_at` text NOT NULL,
	`acked_at` text,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE INDEX `wakeups_acked_idx` ON `wakeups` (`acked_at`);