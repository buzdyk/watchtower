-- The commits of an exchange have a not-known state, null (WT-1027). Before this release, an exchange with no commits
-- and an exchange whose commits nobody knew both got []: an empty list becomes null. A list with commits stays.
UPDATE "exchanges" SET "facts" = jsonb_set("facts", '{commits}', 'null'::jsonb) WHERE "facts" -> 'commits' = '[]'::jsonb;
