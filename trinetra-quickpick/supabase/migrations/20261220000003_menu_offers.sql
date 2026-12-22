-- Menu offers: the owner/manager can put a % discount on any item (optionally with a label like
-- "Happy hour" and an end time). Prices are still computed only on the server.
ALTER TABLE products ADD COLUMN offer_pct integer NOT NULL DEFAULT 0 CHECK (offer_pct BETWEEN 0 AND 90);
ALTER TABLE products ADD COLUMN offer_label text;
ALTER TABLE products ADD COLUMN offer_ends_at timestamptz;
