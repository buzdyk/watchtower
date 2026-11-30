-- The failed test files of the test phase of op_resolve of a release (WT-1154): the release goes on, and the supervisor
-- files an extraction for each file. A release from before this migration has none.
ALTER TABLE "releases" ADD COLUMN "test_failures" jsonb DEFAULT '[]'::jsonb NOT NULL;
