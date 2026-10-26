ALTER TABLE `watches` ADD `pr_url` text;--> statement-breakpoint
ALTER TABLE `watches` ADD `pr_opened_at` text;--> statement-breakpoint
-- The PR belongs to the watch (WT-226). Each watch gets the PR of its newest run that has one. The store has no
-- time of the open, so the update time of that run is the best guess.
UPDATE `watches` SET
  "pr_url" = (
    SELECT r."pr_url" FROM `runs` r WHERE r."watch_id" = `watches`."id" AND r."pr_url" IS NOT NULL
    ORDER BY r."created_at" DESC, r.rowid DESC LIMIT 1
  ),
  "pr_opened_at" = (
    SELECT r."updated_at" FROM `runs` r WHERE r."watch_id" = `watches`."id" AND r."pr_url" IS NOT NULL
    ORDER BY r."created_at" DESC, r.rowid DESC LIMIT 1
  );--> statement-breakpoint
-- runs.pr_url keeps only the PR that open_pr of the run opened. A handoff or merge run copied the PR of the
-- branch when it started.
UPDATE `runs` SET "pr_url" = NULL WHERE "kind" IN ('handoff', 'merge');
