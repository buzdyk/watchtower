CREATE TABLE `__new_messages` (
	`id` text PRIMARY KEY NOT NULL,
	`watch_id` text NOT NULL,
	`author` text NOT NULL,
	`run_id` text,
	`text` text NOT NULL,
	`created_at` text NOT NULL,
	FOREIGN KEY (`watch_id`) REFERENCES `watches`(`id`) ON UPDATE no action ON DELETE no action,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
-- Each old message is agent text and moves to the run of its session, and to the watch of that run.
-- A message of a session with no run is in no watch. The migration deletes it.
INSERT INTO `__new_messages`("id", "watch_id", "author", "run_id", "text", "created_at")
SELECT m."id", r."watch_id", 'agent', r."id", m."text", m."created_at"
FROM `messages` m
JOIN `runs` r ON r."id" = (SELECT "id" FROM `runs` WHERE "session_id" = m."session_id" ORDER BY "created_at", rowid LIMIT 1);--> statement-breakpoint
-- No table refers to messages, so the drop needs no deferred foreign key checks.
DROP TABLE `messages`;--> statement-breakpoint
ALTER TABLE `__new_messages` RENAME TO `messages`;--> statement-breakpoint
CREATE INDEX `messages_watch_idx` ON `messages` (`watch_id`);
