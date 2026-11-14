-- Change the run kind implementation to dev in each stored run (WT-117).
UPDATE "runs" SET "kind" = 'dev' WHERE "kind" = 'implementation';
