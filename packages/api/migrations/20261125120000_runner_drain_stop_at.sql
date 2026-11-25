-- The stop of a person on the drain record of the team (WT-997): the drain of the ops run ends with no restart.
ALTER TABLE "runner_report" ADD COLUMN "drain_stop_at" timestamp with time zone;
