CREATE TABLE `draft_docs` (
	`root` text NOT NULL,
	`ref` text NOT NULL,
	`action` text NOT NULL,
	`title` text NOT NULL,
	`markdown` text NOT NULL,
	`blocked_by` text NOT NULL,
	`problems` text NOT NULL,
	`linear_key` text,
	`published_at` text,
	`previous` text,
	`linear_updated_at` text,
	`turn` text NOT NULL,
	PRIMARY KEY(`root`, `ref`),
	FOREIGN KEY (`root`) REFERENCES `drafts`(`root`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
CREATE TABLE `drafts` (
	`root` text PRIMARY KEY NOT NULL,
	`session_id` text NOT NULL,
	`members` text NOT NULL,
	`completed_at` text,
	`updated_at` text NOT NULL,
	FOREIGN KEY (`session_id`) REFERENCES `sessions`(`id`) ON UPDATE no action ON DELETE no action
);
