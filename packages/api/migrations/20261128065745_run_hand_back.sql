-- The reason and the gap of the hand_back of a run, for the digest of the watch (WT-1083). A run from before this
-- release has none.
ALTER TABLE "runs" ADD COLUMN "hand_back" jsonb;
