ALTER TABLE `wakeups` ADD `delivered` integer DEFAULT true NOT NULL;--> statement-breakpoint
-- The runner before this migration acked a chat-reply wakeup of a run with no Agent SDK session ID and
-- did not give the message to the agent. The message then waits for a run again.
UPDATE `wakeups` SET `delivered` = 0 WHERE `reason` = 'chat-reply' AND `acked_at` IS NOT NULL AND `run_id` IN (SELECT `id` FROM `runs` WHERE `sdk_session_id` IS NULL);
