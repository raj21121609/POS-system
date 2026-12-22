-- TRINETRA QuickPick — initial schema (TDR §5, §6)
-- Money: integer paise. Quantities: NUMERIC in canonical base units. Time: timestamptz (UTC).

-- ───────────── Identity & tenancy ─────────────
CREATE TABLE tenants (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  slug          text NOT NULL UNIQUE CHECK (slug ~ '^[a-z0-9][a-z0-9-]{1,48}$'),
  name          text NOT NULL,
  status        text NOT NULL DEFAULT 'active' CHECK (status IN ('active','suspended')),
  order_seq     integer NOT NULL DEFAULT 0,
  plan          text NOT NULL DEFAULT 'pilot',
  created_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE branches (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  name          text NOT NULL,
  address       text,
  timezone      text NOT NULL DEFAULT 'Asia/Kolkata',
  settings      jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id)
);

CREATE TABLE users (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  phone             text NOT NULL UNIQUE,
  name              text NOT NULL,
  password_hash     text NOT NULL,
  is_platform_admin boolean NOT NULL DEFAULT false,
  active            boolean NOT NULL DEFAULT true,
  created_at        timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE memberships (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  branch_id   uuid REFERENCES branches(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  role        text NOT NULL CHECK (role IN ('owner','manager','cashier','kitchen')),
  active      boolean NOT NULL DEFAULT true,
  created_at  timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX memberships_active_uq ON memberships(tenant_id, user_id) WHERE active;

CREATE TABLE sessions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  user_id     uuid NOT NULL REFERENCES users(id),
  token_hash  text NOT NULL UNIQUE,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- Time-bound, audited platform-support access to one tenant (PDR §6.8).
CREATE TABLE support_access_grants (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  user_id     uuid NOT NULL REFERENCES users(id),
  reason      text NOT NULL,
  expires_at  timestamptz NOT NULL,
  revoked_at  timestamptz,
  created_at  timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Catalog ─────────────
CREATE TABLE categories (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  name        text NOT NULL,
  sort        integer NOT NULL DEFAULT 0,
  deleted_at  timestamptz
);

CREATE TABLE products (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  category_id   uuid REFERENCES categories(id),
  sku           text NOT NULL,
  name          text NOT NULL,
  description   text NOT NULL DEFAULT '',
  image_url     text,
  is_veg        boolean NOT NULL DEFAULT true,
  price_paise   integer NOT NULL CHECK (price_paise >= 0),
  prep_points   integer NOT NULL DEFAULT 1 CHECK (prep_points >= 0),
  available     boolean NOT NULL DEFAULT true,
  sort          integer NOT NULL DEFAULT 0,
  deleted_at    timestamptz,
  UNIQUE (tenant_id, sku)
);

CREATE TABLE product_variants (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  product_id         uuid NOT NULL REFERENCES products(id),
  name               text NOT NULL,
  price_delta_paise  integer NOT NULL DEFAULT 0,
  prep_points_delta  integer NOT NULL DEFAULT 0,
  sort               integer NOT NULL DEFAULT 0,
  deleted_at         timestamptz
);

CREATE TABLE addons (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  product_id   uuid NOT NULL REFERENCES products(id),
  name         text NOT NULL,
  price_paise  integer NOT NULL DEFAULT 0 CHECK (price_paise >= 0),
  deleted_at   timestamptz
);

-- ───────────── Inventory & recipes ─────────────
CREATE TABLE ingredients (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  name           text NOT NULL,
  unit           text NOT NULL CHECK (unit IN ('g','ml','pc')),
  low_threshold  numeric(14,3) NOT NULL DEFAULT 0,
  UNIQUE (tenant_id, name)
);

CREATE TABLE recipes (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  product_id          uuid NOT NULL REFERENCES products(id),
  variant_id          uuid REFERENCES product_variants(id),
  current_version_id  uuid
);
CREATE UNIQUE INDEX recipes_target_uq ON recipes(product_id, COALESCE(variant_id, '00000000-0000-0000-0000-000000000000'::uuid));

CREATE TABLE recipe_versions (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  recipe_id   uuid NOT NULL REFERENCES recipes(id),
  version     integer NOT NULL,
  created_by  uuid REFERENCES users(id),
  created_at  timestamptz NOT NULL DEFAULT now(),
  UNIQUE (recipe_id, version)
);
ALTER TABLE recipes ADD CONSTRAINT recipes_current_version_fk FOREIGN KEY (current_version_id) REFERENCES recipe_versions(id);

CREATE TABLE recipe_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  recipe_version_id  uuid NOT NULL REFERENCES recipe_versions(id),
  ingredient_id      uuid NOT NULL REFERENCES ingredients(id),
  qty                numeric(14,3) NOT NULL CHECK (qty > 0)
);

-- Projection maintained in the same transaction as each ledger row.
CREATE TABLE inventory_balances (
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  ingredient_id  uuid NOT NULL REFERENCES ingredients(id),
  on_hand        numeric(14,3) NOT NULL DEFAULT 0,
  reserved       numeric(14,3) NOT NULL DEFAULT 0 CHECK (reserved >= 0),
  updated_at     timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (branch_id, ingredient_id)
);

-- Append-only ledger: the auditable source of stock truth.
CREATE TABLE stock_movements (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  ingredient_id  uuid NOT NULL REFERENCES ingredients(id),
  kind           text NOT NULL CHECK (kind IN ('opening','purchase','adjustment','wastage','reserve','release','consume')),
  on_hand_delta  numeric(14,3) NOT NULL DEFAULT 0,
  reserved_delta numeric(14,3) NOT NULL DEFAULT 0,
  reason         text,
  actor_id       uuid REFERENCES users(id),
  ref_type       text,
  ref_id         uuid,
  created_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX stock_movements_branch_idx ON stock_movements(branch_id, created_at DESC);

CREATE RULE stock_movements_no_update AS ON UPDATE TO stock_movements DO INSTEAD NOTHING;
CREATE RULE stock_movements_no_delete AS ON DELETE TO stock_movements DO INSTEAD NOTHING;

-- ───────────── Scheduling ─────────────
CREATE TABLE time_slots (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  branch_id        uuid NOT NULL REFERENCES branches(id),
  starts_at        timestamptz NOT NULL,
  ends_at          timestamptz NOT NULL,
  max_prep_points  integer NOT NULL CHECK (max_prep_points >= 0),
  max_pickups      integer NOT NULL CHECK (max_pickups >= 0),
  used_prep_points integer NOT NULL DEFAULT 0,
  used_pickups     integer NOT NULL DEFAULT 0,
  closed           boolean NOT NULL DEFAULT false,
  close_reason     text,
  UNIQUE (branch_id, starts_at),
  CHECK (ends_at > starts_at),
  -- Database-level guarantee: capacity can never be exceeded, whatever the code does.
  -- (capacity reductions are clamped to current usage by the application)
  CHECK (used_prep_points BETWEEN 0 AND max_prep_points),
  CHECK (used_pickups BETWEEN 0 AND max_pickups)
);
CREATE INDEX time_slots_branch_time_idx ON time_slots(branch_id, starts_at);

-- ───────────── Orders ─────────────
CREATE TABLE orders (
  id                uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id         uuid NOT NULL REFERENCES tenants(id),
  branch_id         uuid NOT NULL REFERENCES branches(id),
  order_number      integer NOT NULL,
  channel           text NOT NULL CHECK (channel IN ('online','walkin_self','walkin_pos')),
  status            text NOT NULL CHECK (status IN ('draft','pending_payment','confirmed','preparing','ready','collected',
                                                    'payment_failed','expired','cancelled','no_show')),
  customer_name     text NOT NULL,
  customer_phone    text NOT NULL,
  access_key_hash   text NOT NULL,
  slot_id           uuid REFERENCES time_slots(id),
  pickup_start      timestamptz NOT NULL,
  pickup_end        timestamptz NOT NULL,
  prep_points       integer NOT NULL,
  subtotal_paise    integer NOT NULL CHECK (subtotal_paise >= 0),
  tax_paise         integer NOT NULL CHECK (tax_paise >= 0),
  fee_paise         integer NOT NULL DEFAULT 0 CHECK (fee_paise >= 0),
  total_paise       integer NOT NULL CHECK (total_paise >= 0),
  currency          text NOT NULL DEFAULT 'INR',
  notes             text,
  cancel_reason     text,
  created_by        uuid REFERENCES users(id),
  created_at        timestamptz NOT NULL DEFAULT now(),
  confirmed_at      timestamptz,
  preparing_at      timestamptz,
  ready_at          timestamptz,
  collected_at      timestamptz,
  no_show_at        timestamptz,
  updated_at        timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, order_number)
);
CREATE INDEX orders_branch_status_idx ON orders(branch_id, status, pickup_start);
CREATE INDEX orders_created_idx ON orders(tenant_id, created_at DESC);

-- Immutable snapshots: never recomputed from the live catalog.
CREATE TABLE order_items (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  order_id           uuid NOT NULL REFERENCES orders(id),
  product_id         uuid NOT NULL REFERENCES products(id),
  variant_id         uuid REFERENCES product_variants(id),
  sku                text NOT NULL,
  product_name       text NOT NULL,
  variant_name       text,
  is_veg             boolean NOT NULL,
  addons             jsonb NOT NULL DEFAULT '[]'::jsonb,
  qty                integer NOT NULL CHECK (qty > 0),
  unit_price_paise   integer NOT NULL,
  line_total_paise   integer NOT NULL,
  tax_paise          integer NOT NULL,
  prep_points        integer NOT NULL,
  recipe_version_id  uuid REFERENCES recipe_versions(id)
);
CREATE INDEX order_items_order_idx ON order_items(order_id);

CREATE TABLE order_status_history (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid NOT NULL REFERENCES orders(id),
  from_status text,
  to_status   text NOT NULL,
  actor_id    uuid REFERENCES users(id),
  source      text NOT NULL,
  reason      text,
  at          timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX order_status_history_order_idx ON order_status_history(order_id, at);

CREATE TABLE slot_reservations (
  id           uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id    uuid NOT NULL REFERENCES tenants(id),
  branch_id    uuid NOT NULL REFERENCES branches(id),
  slot_id      uuid NOT NULL REFERENCES time_slots(id),
  order_id     uuid NOT NULL REFERENCES orders(id),
  prep_points  integer NOT NULL,
  pickups      integer NOT NULL DEFAULT 1,
  status       text NOT NULL CHECK (status IN ('held','committed','expired','released')),
  expires_at   timestamptz NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now(),
  updated_at   timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX slot_reservations_active_uq ON slot_reservations(order_id) WHERE status IN ('held','committed');
CREATE INDEX slot_reservations_expiry_idx ON slot_reservations(expires_at) WHERE status = 'held';

-- ───────────── Payments ─────────────
CREATE TABLE payments (
  id                  uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id           uuid NOT NULL REFERENCES tenants(id),
  order_id            uuid NOT NULL REFERENCES orders(id),
  gateway             text NOT NULL,
  gateway_order_id    text NOT NULL,
  gateway_payment_id  text,
  amount_paise        integer NOT NULL CHECK (amount_paise > 0),
  currency            text NOT NULL DEFAULT 'INR',
  status              text NOT NULL CHECK (status IN ('created','pending','captured','failed','expired',
                                                      'refund_pending','partially_refunded','refunded')),
  failure_reason      text,
  captured_at         timestamptz,
  created_at          timestamptz NOT NULL DEFAULT now(),
  updated_at          timestamptz NOT NULL DEFAULT now(),
  UNIQUE (gateway, gateway_order_id)
);
CREATE UNIQUE INDEX payments_gateway_payment_uq ON payments(gateway, gateway_payment_id) WHERE gateway_payment_id IS NOT NULL;
CREATE UNIQUE INDEX payments_one_open_per_order ON payments(order_id) WHERE status IN ('created','pending');
CREATE INDEX payments_order_idx ON payments(order_id);

CREATE TABLE payment_webhook_events (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  gateway       text NOT NULL,
  event_id      text NOT NULL,
  event_type    text NOT NULL,
  payload       jsonb NOT NULL,
  received_at   timestamptz NOT NULL DEFAULT now(),
  processed_at  timestamptz,
  result        text,
  UNIQUE (gateway, event_id)
);

CREATE TABLE refunds (
  id                 uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id          uuid NOT NULL REFERENCES tenants(id),
  payment_id         uuid NOT NULL REFERENCES payments(id),
  order_id           uuid NOT NULL REFERENCES orders(id),
  amount_paise       integer NOT NULL CHECK (amount_paise > 0),
  status             text NOT NULL CHECK (status IN ('pending','processing','processed','failed')),
  gateway_refund_id  text UNIQUE,
  reason             text NOT NULL,
  requested_by       uuid REFERENCES users(id),
  attempts           integer NOT NULL DEFAULT 0,
  last_error         text,
  created_at         timestamptz NOT NULL DEFAULT now(),
  updated_at         timestamptz NOT NULL DEFAULT now()
);

-- ───────────── Pickup ─────────────
CREATE TABLE pickup_credentials (
  id            uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  branch_id     uuid NOT NULL REFERENCES branches(id),
  order_id      uuid NOT NULL REFERENCES orders(id),
  qr_hash       text NOT NULL UNIQUE,
  otp_hash      text NOT NULL,
  otp_attempts  integer NOT NULL DEFAULT 0,
  expires_at    timestamptz NOT NULL,
  redeemed_at   timestamptz,
  redeemed_by   uuid REFERENCES users(id),
  redeemed_via  text CHECK (redeemed_via IN ('qr','otp')),
  revoked_at    timestamptz,
  created_at    timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX pickup_credentials_active_uq ON pickup_credentials(order_id) WHERE revoked_at IS NULL;

CREATE TABLE no_show_records (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id        uuid NOT NULL REFERENCES tenants(id),
  order_id         uuid NOT NULL UNIQUE REFERENCES orders(id),
  classified_at    timestamptz NOT NULL DEFAULT now(),
  overridden_at    timestamptz,
  override_reason  text,
  override_by      uuid REFERENCES users(id)
);

CREATE TABLE inventory_reservations (
  id             uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id      uuid NOT NULL REFERENCES tenants(id),
  branch_id      uuid NOT NULL REFERENCES branches(id),
  order_id       uuid NOT NULL REFERENCES orders(id),
  ingredient_id  uuid NOT NULL REFERENCES ingredients(id),
  qty            numeric(14,3) NOT NULL CHECK (qty > 0),
  status         text NOT NULL CHECK (status IN ('reserved','consumed','released')),
  created_at     timestamptz NOT NULL DEFAULT now(),
  updated_at     timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX inventory_reservations_order_idx ON inventory_reservations(order_id);

-- ───────────── Cross-cutting ─────────────
CREATE TABLE audit_logs (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id       uuid REFERENCES tenants(id),
  actor_id        uuid REFERENCES users(id),
  action          text NOT NULL,
  entity          text NOT NULL,
  entity_id       uuid,
  reason          text,
  data            jsonb NOT NULL DEFAULT '{}'::jsonb,
  correlation_id  text,
  at              timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX audit_logs_tenant_idx ON audit_logs(tenant_id, at DESC);
CREATE RULE audit_logs_no_update AS ON UPDATE TO audit_logs DO INSTEAD NOTHING;
CREATE RULE audit_logs_no_delete AS ON DELETE TO audit_logs DO INSTEAD NOTHING;

CREATE TABLE idempotency_records (
  tenant_id     uuid NOT NULL REFERENCES tenants(id),
  scope         text NOT NULL,
  key           text NOT NULL,
  request_hash  text NOT NULL,
  response      jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  PRIMARY KEY (tenant_id, scope, key)
);

CREATE TABLE outbox_events (
  id            bigserial PRIMARY KEY,
  tenant_id     uuid NOT NULL,
  branch_id     uuid,
  order_id      uuid,
  type          text NOT NULL,
  payload       jsonb NOT NULL DEFAULT '{}'::jsonb,
  created_at    timestamptz NOT NULL DEFAULT now(),
  published_at  timestamptz,
  attempts      integer NOT NULL DEFAULT 0
);
CREATE INDEX outbox_unpublished_idx ON outbox_events(id) WHERE published_at IS NULL;

CREATE TABLE notification_logs (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  tenant_id   uuid NOT NULL REFERENCES tenants(id),
  order_id    uuid REFERENCES orders(id),
  channel     text NOT NULL,
  template    text NOT NULL,
  status      text NOT NULL,
  attempts    integer NOT NULL DEFAULT 0,
  created_at  timestamptz NOT NULL DEFAULT now()
);
