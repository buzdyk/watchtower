-- The HEAD of the worktree at the start of an exchange (WT-1032): the put back of a turn reopens the exchange that the
-- change to running closed, and gives Run.exchangeHead back from it. A row from before this release has no HEAD.
ALTER TABLE "exchanges" ADD COLUMN "head" text;
