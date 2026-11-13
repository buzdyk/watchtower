ALTER TABLE "releases" ADD COLUMN "commits" jsonb DEFAULT '[]'::jsonb NOT NULL;
