-- The mark of an open exchange whose activity flush timed out at an interrupt (WT-1029). The close sets
-- ExchangeFacts.partial from it. The facts of an exchange that closed before have no partial: the API reads them as false.
ALTER TABLE "exchanges" ADD COLUMN "partial" boolean DEFAULT false NOT NULL;
