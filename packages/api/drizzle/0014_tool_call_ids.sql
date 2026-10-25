ALTER TABLE `extractions` ADD `tool_call_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `extractions_tool_call_idx` ON `extractions` (`tool_call_id`);--> statement-breakpoint
ALTER TABLE `questions` ADD `tool_call_id` text;--> statement-breakpoint
CREATE UNIQUE INDEX `questions_tool_call_idx` ON `questions` (`tool_call_id`);