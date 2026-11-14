CREATE TABLE "team_settings_versions" (
	"id" text PRIMARY KEY NOT NULL,
	"team" text NOT NULL,
	"number" integer NOT NULL,
	"note" text NOT NULL,
	"settings" jsonb NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE UNIQUE INDEX "team_settings_versions_team_number_unique" ON "team_settings_versions" USING btree ("team","number");
--> statement-breakpoint
INSERT INTO "team_settings_versions" ("id", "team", "number", "note", "settings", "created_at") VALUES (
	gen_random_uuid()::text,
	'WT',
	1,
	'from watchtower.yaml',
	'{"mergeMain": "conflicts", "handoffAfterDev": "auto", "devAfterScoping": "auto", "autoMerge": "never", "mergeHoldPaths": ["docs/adrs/**", ".github/**", ".devcontainer/**", "packages/api/migrations/**", "packages/contract/src/merge.ts", "packages/runner/src/gate.ts", "packages/runner/src/config.ts", "packages/runner/src/merge-check.ts", "packages/runner/src/publish-check.ts", "packages/runner/src/test-tools.ts", "packages/runner/src/pr-url.ts", "packages/runner/src/search.ts"], "maxRuns": 5, "releaseTestPr": null}'::jsonb,
	now()
);
--> statement-breakpoint
CREATE TRIGGER "team_settings_versions_notify_insert" AFTER INSERT ON "team_settings_versions" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_settings_versions_notify_update" AFTER UPDATE ON "team_settings_versions" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_settings_versions_notify_delete" AFTER DELETE ON "team_settings_versions" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
