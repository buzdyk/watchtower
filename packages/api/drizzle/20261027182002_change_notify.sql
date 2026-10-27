-- Each statement that changes a table of the store notifies watchtower_changes with the name of the table.
-- The api listens and sends it to the clients of GET /events. Postgres sends the notifies at the commit, and
-- merges equal notifies of a transaction, so a client gets one change for each table of the transaction.
CREATE FUNCTION "watchtower_notify_change"() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN
  PERFORM pg_notify('watchtower_changes', TG_TABLE_NAME);
  RETURN NULL;
END;
$$;
--> statement-breakpoint
CREATE TRIGGER "activity_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "activity" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "checkout_report_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "checkout_report" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "disk_report_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "disk_report" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "draft_docs_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "draft_docs" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "drafts_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "drafts" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "extractions_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "extractions" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "finding_answers_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "finding_answers" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "findings_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "findings" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issue_blockers_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "issue_blockers" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issue_sync_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "issue_sync" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issue_sync_status_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "issue_sync_status" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "issues_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "issues" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "messages_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "messages" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "questions_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "questions" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "reviews_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "reviews" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "run_stacks_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "run_stacks" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "runner_report_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "runner_report" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "runs_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "runs" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "sighting_hints_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "sighting_hints" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "sightings_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "sightings" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "suggestions_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "suggestions" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "wakeups_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "wakeups" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
--> statement-breakpoint
CREATE TRIGGER "watches_notify_change" AFTER INSERT OR UPDATE OR DELETE ON "watches" FOR EACH STATEMENT EXECUTE FUNCTION "watchtower_notify_change"();
