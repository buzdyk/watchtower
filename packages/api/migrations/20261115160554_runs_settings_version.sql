-- The settings version that the turn of a run loaded (WT-954, ADR 0036). A past run has none.
ALTER TABLE "runs" ADD COLUMN "settings_version_id" text;
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_settings_version_id_team_settings_versions_id_fk" FOREIGN KEY ("settings_version_id") REFERENCES "public"."team_settings_versions"("id") ON DELETE no action ON UPDATE no action;
