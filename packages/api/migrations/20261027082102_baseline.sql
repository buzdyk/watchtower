CREATE TABLE "activity" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "activity_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"kind" text NOT NULL,
	"tool" text,
	"summary" text NOT NULL,
	"status" text,
	"duration_ms" integer,
	"input_hash" text,
	"output_hash" text,
	"tool_use_id" text,
	"agent_id" text,
	"agent_type" text,
	"at" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "checkout_report" (
	"id" integer PRIMARY KEY NOT NULL,
	"status" text NOT NULL,
	"base" text NOT NULL,
	"commit" text,
	"behind" integer,
	"reason" text,
	"reported_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "disk_report" (
	"id" integer PRIMARY KEY NOT NULL,
	"min_free" bigint NOT NULL,
	"disks" jsonb NOT NULL,
	"held" boolean NOT NULL,
	"reported_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "draft_docs" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "draft_docs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"root" text NOT NULL,
	"ref" text NOT NULL,
	"action" text NOT NULL,
	"title" text NOT NULL,
	"markdown" text NOT NULL,
	"blocked_by" jsonb NOT NULL,
	"problems" jsonb NOT NULL,
	"linear_key" text,
	"written_at" text,
	"related_at" text,
	"published_at" text,
	"previous" text,
	"linear_updated_at" text,
	"turn" text NOT NULL,
	CONSTRAINT "draft_docs_root_ref_pk" PRIMARY KEY("root","ref")
);
--> statement-breakpoint
CREATE TABLE "drafts" (
	"root" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"members" jsonb NOT NULL,
	"completed_at" text,
	"updated_at" text NOT NULL,
	"publish_failure" jsonb
);
--> statement-breakpoint
CREATE TABLE "extractions" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "extractions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"run_id" text NOT NULL,
	"title" text NOT NULL,
	"body" text NOT NULL,
	"team" text NOT NULL,
	"status" text NOT NULL,
	"issue" text,
	"error" text,
	"tool_call_id" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "finding_answers" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "finding_answers_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"finding_id" text NOT NULL,
	"triage" text NOT NULL,
	"body" text NOT NULL,
	"fixed_in" text,
	"pinning_test" text,
	"linked_issue" text,
	"author_run_id" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "findings" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "findings_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"review_id" text NOT NULL,
	"label" text NOT NULL,
	"severity" text NOT NULL,
	"path" text NOT NULL,
	"line" integer NOT NULL,
	"end_line" integer,
	"side" text NOT NULL,
	"scenario" text NOT NULL,
	"fix" text NOT NULL,
	"pinning_test" text,
	"created_at" text NOT NULL,
	CONSTRAINT "findings_review_label_unique" UNIQUE("review_id","label")
);
--> statement-breakpoint
CREATE TABLE "issue_blockers" (
	"issue" text NOT NULL,
	"blocker" text NOT NULL,
	"status" text NOT NULL,
	"closed_at" text,
	CONSTRAINT "issue_blockers_issue_blocker_pk" PRIMARY KEY("issue","blocker")
);
--> statement-breakpoint
CREATE TABLE "issue_sync" (
	"id" integer PRIMARY KEY NOT NULL,
	"first_sync_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issue_sync_status" (
	"id" integer PRIMARY KEY NOT NULL,
	"last_sync_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "issues" (
	"key" text PRIMARY KEY NOT NULL,
	"team" text NOT NULL,
	"title" text NOT NULL,
	"status" text NOT NULL,
	"parent" text,
	"labels" jsonb NOT NULL,
	"description" text NOT NULL,
	"prs" jsonb NOT NULL,
	"closed_at" text,
	"updated_at" text NOT NULL,
	"synced_at" text NOT NULL,
	"sightable" boolean DEFAULT false NOT NULL
);
--> statement-breakpoint
CREATE TABLE "messages" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "messages_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"author" text NOT NULL,
	"run_id" text,
	"text" text NOT NULL,
	"subagent_id" text,
	"subagent_label" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "questions" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "questions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"issue" text NOT NULL,
	"question" text NOT NULL,
	"options" jsonb NOT NULL,
	"recommendation" text NOT NULL,
	"context" text NOT NULL,
	"status" text NOT NULL,
	"answer_option_key" text,
	"answer_text" text,
	"answered_by" text,
	"answered_at" text,
	"adr" text,
	"tool_call_id" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "reviews" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "reviews_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"repo" text NOT NULL,
	"pr" integer NOT NULL,
	"head_sha" text NOT NULL,
	"reviewer_run_id" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "run_stacks" (
	"run_id" text PRIMARY KEY NOT NULL,
	"project" text NOT NULL,
	"services" jsonb,
	"worktree_runner_pid" integer,
	"error" text,
	"reported_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runner_report" (
	"id" integer PRIMARY KEY NOT NULL,
	"claim_stop_reason" text,
	"claim_stop_since" text,
	"claim_retry_at" text,
	"reported_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "runs" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "runs_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"issue" text,
	"kind" text,
	"prompt" text DEFAULT '' NOT NULL,
	"status" text NOT NULL,
	"worktree" text,
	"branch" text,
	"pr_url" text,
	"base_sha" text,
	"error" text,
	"summary" text,
	"sdk_session_id" text,
	"last_heartbeat_at" text,
	"created_at" text NOT NULL,
	"updated_at" text NOT NULL,
	"claimed_at" text
);
--> statement-breakpoint
CREATE TABLE "sighting_hints" (
	"id" text PRIMARY KEY NOT NULL,
	"sighting_id" text NOT NULL,
	"for_updated_at" text NOT NULL,
	"model" text NOT NULL,
	"p_dev" double precision NOT NULL,
	"answer" text NOT NULL,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "sightings" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "sightings_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"issue" text NOT NULL,
	"status" text NOT NULL,
	"message" text,
	"watch_id" text,
	"created_at" text NOT NULL,
	"decided_at" text
);
--> statement-breakpoint
CREATE TABLE "suggestions" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "suggestions_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"watch_id" text NOT NULL,
	"run_id" text NOT NULL,
	"items" jsonb NOT NULL,
	"tool_call_id" text,
	"created_at" text NOT NULL
);
--> statement-breakpoint
CREATE TABLE "wakeups" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "wakeups_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"run_id" text NOT NULL,
	"reason" text NOT NULL,
	"ref_id" text NOT NULL,
	"created_at" text NOT NULL,
	"acked_at" text,
	"delivered" boolean DEFAULT true NOT NULL
);
--> statement-breakpoint
CREATE TABLE "watches" (
	"seq" bigint GENERATED ALWAYS AS IDENTITY (sequence name "watches_seq_seq" INCREMENT BY 1 MINVALUE 1 MAXVALUE 9223372036854775807 START WITH 1 CACHE 1),
	"id" text PRIMARY KEY NOT NULL,
	"issue" text,
	"created_at" text NOT NULL,
	"done_at" text,
	"pr_url" text,
	"pr_opened_at" text
);
--> statement-breakpoint
ALTER TABLE "activity" ADD CONSTRAINT "activity_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "draft_docs" ADD CONSTRAINT "draft_docs_root_drafts_root_fk" FOREIGN KEY ("root") REFERENCES "public"."drafts"("root") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "drafts" ADD CONSTRAINT "drafts_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "extractions" ADD CONSTRAINT "extractions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_answers" ADD CONSTRAINT "finding_answers_finding_id_findings_id_fk" FOREIGN KEY ("finding_id") REFERENCES "public"."findings"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "finding_answers" ADD CONSTRAINT "finding_answers_author_run_id_runs_id_fk" FOREIGN KEY ("author_run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "findings" ADD CONSTRAINT "findings_review_id_reviews_id_fk" FOREIGN KEY ("review_id") REFERENCES "public"."reviews"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "messages" ADD CONSTRAINT "messages_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "questions" ADD CONSTRAINT "questions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "reviews" ADD CONSTRAINT "reviews_reviewer_run_id_runs_id_fk" FOREIGN KEY ("reviewer_run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "run_stacks" ADD CONSTRAINT "run_stacks_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "runs" ADD CONSTRAINT "runs_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sighting_hints" ADD CONSTRAINT "sighting_hints_sighting_id_sightings_id_fk" FOREIGN KEY ("sighting_id") REFERENCES "public"."sightings"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "sightings" ADD CONSTRAINT "sightings_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_watch_id_watches_id_fk" FOREIGN KEY ("watch_id") REFERENCES "public"."watches"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "suggestions" ADD CONSTRAINT "suggestions_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "wakeups" ADD CONSTRAINT "wakeups_run_id_runs_id_fk" FOREIGN KEY ("run_id") REFERENCES "public"."runs"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "activity_run_idx" ON "activity" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "activity_created_idx" ON "activity" USING btree ("created_at");--> statement-breakpoint
CREATE INDEX "extractions_watch_idx" ON "extractions" USING btree ("watch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "extractions_tool_call_idx" ON "extractions" USING btree ("tool_call_id");--> statement-breakpoint
CREATE INDEX "finding_answers_finding_idx" ON "finding_answers" USING btree ("finding_id");--> statement-breakpoint
CREATE INDEX "issues_status_idx" ON "issues" USING btree ("status");--> statement-breakpoint
CREATE INDEX "issues_updated_at_idx" ON "issues" USING btree ("updated_at");--> statement-breakpoint
CREATE INDEX "messages_watch_idx" ON "messages" USING btree ("watch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "questions_tool_call_idx" ON "questions" USING btree ("tool_call_id");--> statement-breakpoint
CREATE INDEX "questions_status_idx" ON "questions" USING btree ("status");--> statement-breakpoint
CREATE INDEX "questions_issue_idx" ON "questions" USING btree ("issue");--> statement-breakpoint
CREATE INDEX "questions_run_idx" ON "questions" USING btree ("run_id");--> statement-breakpoint
CREATE INDEX "reviews_repo_pr_idx" ON "reviews" USING btree ("repo","pr");--> statement-breakpoint
CREATE INDEX "runs_status_idx" ON "runs" USING btree ("status");--> statement-breakpoint
CREATE INDEX "runs_watch_idx" ON "runs" USING btree ("watch_id");--> statement-breakpoint
CREATE INDEX "runs_worktree_idx" ON "runs" USING btree ("worktree");--> statement-breakpoint
CREATE UNIQUE INDEX "runs_active_issue_unique" ON "runs" USING btree ("issue") WHERE "runs"."status" in ('queued', 'running', 'waiting', 'interrupted');--> statement-breakpoint
CREATE UNIQUE INDEX "sighting_hints_sighting_updated_at_unique" ON "sighting_hints" USING btree ("sighting_id","for_updated_at");--> statement-breakpoint
CREATE UNIQUE INDEX "sightings_issue_unique" ON "sightings" USING btree ("issue");--> statement-breakpoint
CREATE INDEX "sightings_status_idx" ON "sightings" USING btree ("status");--> statement-breakpoint
CREATE INDEX "suggestions_watch_idx" ON "suggestions" USING btree ("watch_id");--> statement-breakpoint
CREATE UNIQUE INDEX "suggestions_tool_call_idx" ON "suggestions" USING btree ("tool_call_id");--> statement-breakpoint
CREATE INDEX "wakeups_acked_idx" ON "wakeups" USING btree ("acked_at");--> statement-breakpoint
CREATE INDEX "watches_issue_idx" ON "watches" USING btree ("issue");