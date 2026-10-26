ALTER TABLE `draft_docs` ADD `written_at` text;--> statement-breakpoint
ALTER TABLE `draft_docs` ADD `related_at` text;--> statement-breakpoint
ALTER TABLE `drafts` ADD `publish_failure` text;--> statement-breakpoint
-- A scoping turn set completed_at before the publish. completed_at now means that the publish ended.
UPDATE `drafts` SET `completed_at` = NULL;