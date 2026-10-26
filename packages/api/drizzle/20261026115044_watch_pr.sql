ALTER TABLE `watches` ADD `pr_url` text;--> statement-breakpoint
ALTER TABLE `watches` ADD `pr_opened_at` text;--> statement-breakpoint
-- The PR belongs to the watch (WT-226). Each watch gets the PR of its newest run that has one.
UPDATE `watches` SET "pr_url" = (
  SELECT r."pr_url" FROM `runs` r WHERE r."watch_id" = `watches`."id" AND r."pr_url" IS NOT NULL
  ORDER BY r."created_at" DESC, r.rowid DESC LIMIT 1
);--> statement-breakpoint
-- The store has no time of the open. The best guess is the earliest update time of a run of the watch with
-- that PR: the run that opened the PR comes before a handoff or merge run that copied it.
UPDATE `watches` SET "pr_opened_at" = (
  SELECT MIN(r."updated_at") FROM `runs` r WHERE r."watch_id" = `watches`."id" AND r."pr_url" = `watches`."pr_url"
) WHERE "pr_url" IS NOT NULL;--> statement-breakpoint
-- runs.pr_url keeps only the PR that open_pr of the run opened. A handoff or merge run copied the PR of the
-- branch when it started.
UPDATE `runs` SET "pr_url" = NULL WHERE "kind" IN ('handoff', 'merge');
