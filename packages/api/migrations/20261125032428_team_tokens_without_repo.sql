-- A team token carries only its team: the runner reads the repo from the origin of the checkout that it starts in. A
-- token from before keeps its repo.
ALTER TABLE "team_tokens" ALTER COLUMN "repo" DROP NOT NULL;
