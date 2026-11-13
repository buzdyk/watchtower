CREATE TABLE "bundles" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "bundles_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"name" text PRIMARY KEY NOT NULL,
	"created_at" timestamp with time zone NOT NULL
);
--> statement-breakpoint
CREATE TABLE "bundle_versions" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "bundle_versions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"bundle" text NOT NULL,
	"number" integer NOT NULL,
	"note" text NOT NULL,
	"created_at" timestamp with time zone NOT NULL,
	CONSTRAINT "bundle_versions_bundle_number_unique" UNIQUE("bundle","number")
);
--> statement-breakpoint
CREATE TABLE "bundle_files" (
	"version_id" text NOT NULL,
	"path" text NOT NULL,
	"content" text NOT NULL,
	"executable" boolean NOT NULL,
	CONSTRAINT "bundle_files_version_id_path_pk" PRIMARY KEY("version_id","path")
);
--> statement-breakpoint
CREATE TABLE "team_bundles" (
	"team" text PRIMARY KEY NOT NULL,
	"bundle" text NOT NULL
);
--> statement-breakpoint
ALTER TABLE "runs" ADD COLUMN "bundle_version_id" text;
--> statement-breakpoint
ALTER TABLE "bundle_versions" ADD CONSTRAINT "bundle_versions_bundle_bundles_name_fk" FOREIGN KEY ("bundle") REFERENCES "public"."bundles"("name") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "bundle_files" ADD CONSTRAINT "bundle_files_version_id_bundle_versions_id_fk" FOREIGN KEY ("version_id") REFERENCES "public"."bundle_versions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "team_bundles" ADD CONSTRAINT "team_bundles_bundle_bundles_name_fk" FOREIGN KEY ("bundle") REFERENCES "public"."bundles"("name") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_bundle_version_id_bundle_versions_id_fk" FOREIGN KEY ("bundle_version_id") REFERENCES "public"."bundle_versions"("id") ON DELETE no action ON UPDATE no action;
--> statement-breakpoint
CREATE INDEX "team_bundles_bundle_idx" ON "team_bundles" USING btree ("bundle");
--> statement-breakpoint
CREATE TRIGGER "bundles_notify_insert" AFTER INSERT ON "bundles" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundles_notify_update" AFTER UPDATE ON "bundles" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundles_notify_delete" AFTER DELETE ON "bundles" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_versions_notify_insert" AFTER INSERT ON "bundle_versions" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_versions_notify_update" AFTER UPDATE ON "bundle_versions" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_versions_notify_delete" AFTER DELETE ON "bundle_versions" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_files_notify_insert" AFTER INSERT ON "bundle_files" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_files_notify_update" AFTER UPDATE ON "bundle_files" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "bundle_files_notify_delete" AFTER DELETE ON "bundle_files" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_bundles_notify_insert" AFTER INSERT ON "team_bundles" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_bundles_notify_update" AFTER UPDATE ON "team_bundles" REFERENCING NEW TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "team_bundles_notify_delete" AFTER DELETE ON "team_bundles" REFERENCING OLD TABLE AS "changed" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
