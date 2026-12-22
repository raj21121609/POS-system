-- Resale of no-show orders ("Ready now" offers). When a paid pre-order is not collected, the
-- seller may offer the already-cooked food to other customers at a discount. Customers decide
-- whether to buy it. The original no-show order is not changed and is not refunded.

CREATE TABLE surplus_offers (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  branch_id        uuid NOT NULL REFERENCES branches(id),
  source_order_id  uuid NOT NULL REFERENCES orders(id),
  status           text NOT NULL CHECK (status IN ('available','held','sold','withdrawn','expired')),
  discount_pct     integer NOT NULL CHECK (discount_pct BETWEEN 0 AND 90),
  original_paise   integer NOT NULL CHECK (original_paise > 0),
  price_paise      integer NOT NULL CHECK (price_paise > 0),
  held_order_id    uuid REFERENCES orders(id),
  sold_order_id    uuid REFERENCES orders(id),
  expires_at       timestamptz NOT NULL,
  created_by       uuid REFERENCES users(id),
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now()
);
-- One live offer per no-show order: it can be sold only once.
CREATE UNIQUE INDEX surplus_one_live_offer ON surplus_offers(source_order_id) WHERE status IN ('available','held','sold');
CREATE INDEX surplus_by_branch ON surplus_offers(branch_id, status, expires_at);

-- An order bought from an offer points at it (null for normal orders).
ALTER TABLE orders ADD COLUMN surplus_offer_id uuid REFERENCES surplus_offers(id);
