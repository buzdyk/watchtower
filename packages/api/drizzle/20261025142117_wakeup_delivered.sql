ALTER TABLE `wakeups` ADD `delivered` integer DEFAULT true NOT NULL;--> statement-breakpoint
-- The runner before this migration acked a chat-reply wakeup of a run with no Agent SDK session ID and
-- did not give the message to the agent. The message waits for a run again only when the latest run of
-- the watch has no session: that run, or a new run, gets it when its agent gets a session.
UPDATE `wakeups` SET `delivered` = 0 WHERE `reason` = 'chat-reply' AND `acked_at` IS NOT NULL AND `run_id` IN (SELECT `id` FROM `runs` WHERE `sdk_session_id` IS NULL) AND (SELECT `latest`.`sdk_session_id` FROM `runs` `latest` WHERE `latest`.`watch_id` = (SELECT `watch_id` FROM `runs` WHERE `id` = `wakeups`.`run_id`) ORDER BY `latest`.`created_at` DESC, `latest`.`rowid` DESC LIMIT 1) IS NULL;
