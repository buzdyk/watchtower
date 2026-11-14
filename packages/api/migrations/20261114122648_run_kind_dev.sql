-- The run kind implementation is now dev (WT-117).
UPDATE "runs" SET "kind" = 'dev' WHERE "kind" = 'implementation';
