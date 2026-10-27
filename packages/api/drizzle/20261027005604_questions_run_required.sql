-- Each question has a run (WT-257). The answer of a question goes to the chat of its run, and a question
-- without a run has no chat. The merge of sessions into runs left such questions. The migration drops
-- them, and logs each one with its answer.
CREATE TABLE IF NOT EXISTS `__migration_log` (`line` text NOT NULL);--> statement-breakpoint
INSERT INTO `__migration_log`("line")
SELECT 'Question ' || "id" || ' (' || "issue" || ', ' || "status" || ') has no run. It is dropped. Question: '
  || "question"
  || CASE WHEN "status" = 'answered'
       THEN ' Answer: ' || COALESCE("answer_option_key", 'no option') || ', ' || COALESCE("answer_text", 'no text')
       ELSE '' END
FROM `questions` WHERE "run_id" IS NULL ORDER BY "created_at", rowid;--> statement-breakpoint
DELETE FROM `questions` WHERE "run_id" IS NULL;--> statement-breakpoint
PRAGMA foreign_keys=OFF;--> statement-breakpoint
CREATE TABLE `__new_questions` (
	`id` text PRIMARY KEY NOT NULL,
	`run_id` text NOT NULL,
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
	`tool_call_id` text,
	`created_at` text NOT NULL,
	FOREIGN KEY (`run_id`) REFERENCES `runs`(`id`) ON UPDATE no action ON DELETE no action
);
--> statement-breakpoint
INSERT INTO `__new_questions`("id", "run_id", "issue", "question", "options", "recommendation", "context", "status", "answer_option_key", "answer_text", "answered_by", "answered_at", "adr", "tool_call_id", "created_at") SELECT "id", "run_id", "issue", "question", "options", "recommendation", "context", "status", "answer_option_key", "answer_text", "answered_by", "answered_at", "adr", "tool_call_id", "created_at" FROM `questions`;--> statement-breakpoint
DROP TABLE `questions`;--> statement-breakpoint
ALTER TABLE `__new_questions` RENAME TO `questions`;--> statement-breakpoint
PRAGMA foreign_keys=ON;--> statement-breakpoint
CREATE UNIQUE INDEX `questions_tool_call_idx` ON `questions` (`tool_call_id`);--> statement-breakpoint
CREATE INDEX `questions_status_idx` ON `questions` (`status`);--> statement-breakpoint
CREATE INDEX `questions_issue_idx` ON `questions` (`issue`);--> statement-breakpoint
CREATE INDEX `questions_run_idx` ON `questions` (`run_id`);