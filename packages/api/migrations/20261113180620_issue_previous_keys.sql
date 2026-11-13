-- WT-796: the keys that an issue had before it moved to another team (ADR 0033). The reopen of a watch reads them: a watch on a key that a stored issue had before stays done. A stored row gets its keys at its next move.
ALTER TABLE "issues" ADD COLUMN "previous_keys" jsonb DEFAULT '[]'::jsonb NOT NULL;
