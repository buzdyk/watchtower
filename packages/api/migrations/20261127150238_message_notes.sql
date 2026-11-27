-- The notes of the runner in the agent messages (WT-399): the reply of an exchange leaves them out. A past message is
-- not a note.
ALTER TABLE "messages" ADD COLUMN "note" boolean DEFAULT false NOT NULL;
