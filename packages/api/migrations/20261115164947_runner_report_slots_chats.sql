-- The chat turns of the runner of the team (WT-929): they take no slot of max_runs. Null for a report from before.
ALTER TABLE "runner_report" ADD COLUMN "slots_chats" integer;
