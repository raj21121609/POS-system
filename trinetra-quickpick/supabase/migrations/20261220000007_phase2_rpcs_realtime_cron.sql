-- Phase 2: Additional Atomic RPCs (Payment Capture, Surplus Purchase, No-Show Cron),
-- Supabase Realtime Broadcast Trigger, and pg_cron Schedules.

-- ───────────── 1. Atomic Surplus Offer Purchase ─────────────
CREATE OR REPLACE FUNCTION app.rpc_buy_surplus_offer(
  p_tenant_id uuid,
  p_branch_id uuid,
  p_offer_id uuid,
  p_customer_name text,
  p_customer_phone text,
  p_access_key_hash text,
  p_hold_minutes integer DEFAULT 5,
  p_actor_id uuid DEFAULT NULL,
  p_channel text DEFAULT 'online',
  p_idempotency_key text DEFAULT NULL,
  p_request_hash text DEFAULT NULL,
  p_now timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_idem idempotency_records%ROWTYPE;
  v_offer surplus_offers%ROWTYPE;
  v_src orders%ROWTYPE;
  v_order_num integer;
  v_order orders%ROWTYPE;
  v_hold_until timestamptz := p_now + make_interval(mins => p_hold_minutes);
  v_item record;
  v_res jsonb;
BEGIN
  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_records(tenant_id, scope, key, request_hash)
    VALUES (p_tenant_id, 'offer.buy', p_idempotency_key, COALESCE(p_request_hash, ''))
    ON CONFLICT DO NOTHING;

    SELECT * INTO v_idem
      FROM idempotency_records
     WHERE tenant_id = p_tenant_id AND scope = 'offer.buy' AND key = p_idempotency_key
     FOR UPDATE;

    IF v_idem.request_hash <> COALESCE(p_request_hash, '') THEN
      RAISE EXCEPTION 'idempotency_mismatch: Idempotency-Key reused with different request' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.response IS NOT NULL THEN
      RETURN v_idem.response || jsonb_build_object('idempotentReplay', true);
    END IF;
  END IF;

  SELECT * INTO v_offer
    FROM surplus_offers
   WHERE id = p_offer_id AND tenant_id = p_tenant_id AND branch_id = p_branch_id
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found: Deal not found' USING ERRCODE = 'P0001';
  END IF;
  IF v_offer.status <> 'available' OR v_offer.expires_at <= p_now THEN
    RAISE EXCEPTION 'offer_unavailable: This deal is no longer available' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_src FROM orders WHERE id = v_offer.source_order_id;
  UPDATE tenants SET order_seq = order_seq + 1 WHERE id = p_tenant_id RETURNING order_seq INTO v_order_num;

  INSERT INTO orders(
    tenant_id, branch_id, order_number, channel, status, customer_name, customer_phone, access_key_hash,
    slot_id, pickup_start, pickup_end, prep_points, subtotal_paise, tax_paise, fee_paise, total_paise,
    surplus_offer_id, created_by
  ) VALUES (
    p_tenant_id, p_branch_id, v_order_num, p_channel, 'pending_payment', p_customer_name, p_customer_phone, p_access_key_hash,
    NULL, p_now, v_offer.expires_at, 0, v_offer.price_paise, 0, 0, v_offer.price_paise,
    v_offer.id, p_actor_id
  ) RETURNING * INTO v_order;

  FOR v_item IN SELECT * FROM order_items WHERE order_id = v_src.id LOOP
    INSERT INTO order_items(
      tenant_id, order_id, product_id, variant_id, sku, product_name, variant_name, is_veg, addons,
      qty, unit_price_paise, line_total_paise, tax_paise, prep_points, recipe_version_id
    ) VALUES (
      p_tenant_id, v_order.id, v_item.product_id, v_item.variant_id, v_item.sku, v_item.product_name, v_item.variant_name,
      v_item.is_veg, v_item.addons, v_item.qty, v_item.unit_price_paise, v_item.line_total_paise, 0, 0, NULL
    );
  END LOOP;

  UPDATE surplus_offers
     SET status = 'held', held_order_id = v_order.id, updated_at = now()
   WHERE id = v_offer.id AND status = 'available';

  INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source)
  VALUES (p_tenant_id, v_order.id, 'draft', 'pending_payment', p_actor_id, 'surplus_offer');

  INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
  VALUES (p_tenant_id, p_branch_id, v_order.id, 'offers.updated', jsonb_build_object('offerId', v_offer.id));

  v_res := jsonb_build_object(
    'orderId', v_order.id,
    'orderNumber', v_order_num,
    'status', 'pending_payment',
    'pickupStart', p_now,
    'pickupEnd', v_offer.expires_at,
    'holdExpiresAt', v_hold_until,
    'totalPaise', v_offer.price_paise
  );

  IF p_idempotency_key IS NOT NULL THEN
    UPDATE idempotency_records SET response = v_res
     WHERE tenant_id = p_tenant_id AND scope = 'offer.buy' AND key = p_idempotency_key;
  END IF;

  RETURN v_res;
END;
$$;

-- ───────────── 2. Atomic Payment Capture Confirmation ─────────────
CREATE OR REPLACE FUNCTION app.rpc_confirm_order_after_payment(
  p_order_id uuid,
  p_payment_id uuid,
  p_cred_id uuid,
  p_qr_hash text,
  p_otp_hash text,
  p_cred_expires_at timestamptz,
  p_now timestamptz DEFAULT now()
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_order orders%ROWTYPE;
  v_branch branches%ROWTYPE;
  v_offer surplus_offers%ROWTYPE;
  v_res_id uuid;
  v_slot time_slots%ROWTYPE;
  v_reallocated boolean := false;
  v_item record;
  v_need record;
  v_from text;
  v_target_status text := 'confirmed';
  v_source text := 'payment';
BEGIN
  SELECT * INTO v_order FROM orders WHERE id = p_order_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found: Order not found' USING ERRCODE = 'P0001';
  END IF;
  SELECT * INTO v_branch FROM branches WHERE id = v_order.branch_id;
  v_from := v_order.status;

  -- Surplus offer purchase: straight to ready, no kitchen/slot capacity
  IF v_order.surplus_offer_id IS NOT NULL AND v_from IN ('pending_payment', 'expired', 'payment_failed') THEN
    SELECT * INTO v_offer FROM surplus_offers WHERE id = v_order.surplus_offer_id FOR UPDATE;
    IF v_offer.status = 'sold' OR (v_offer.status = 'held' AND v_offer.held_order_id <> v_order.id) OR v_offer.expires_at <= p_now THEN
      IF v_from <> 'cancelled' THEN
        UPDATE orders SET status = 'cancelled', cancel_reason = 'deal_already_sold', updated_at = now() WHERE id = v_order.id;
        INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source, reason)
        VALUES (v_order.tenant_id, v_order.id, v_from, 'cancelled', 'late_payment', 'Deal was already sold to someone else');
      END IF;
      INSERT INTO refunds(tenant_id, payment_id, order_id, amount_paise, status, reason)
      SELECT v_order.tenant_id, id, v_order.id, amount_paise, 'pending', 'deal_already_sold'
        FROM payments WHERE id = p_payment_id AND status = 'captured';
      UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = p_payment_id AND status = 'captured';
      RETURN jsonb_build_object('outcome', 'refund_initiated');
    END IF;

    UPDATE surplus_offers SET status = 'sold', sold_order_id = v_order.id, updated_at = now() WHERE id = v_offer.id;
    UPDATE orders
       SET status = 'ready', confirmed_at = COALESCE(confirmed_at, now()), ready_at = COALESCE(ready_at, now()), updated_at = now()
     WHERE id = v_order.id;
    INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source)
    VALUES (v_order.tenant_id, v_order.id, v_from, 'ready', 'surplus_payment');

    UPDATE pickup_credentials SET revoked_at = now() WHERE order_id = v_order.id AND revoked_at IS NULL;
    INSERT INTO pickup_credentials(id, tenant_id, branch_id, order_id, qr_hash, otp_hash, expires_at)
    VALUES (p_cred_id, v_order.tenant_id, v_order.branch_id, v_order.id, p_qr_hash, p_otp_hash, p_cred_expires_at);

    INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
    VALUES
      (v_order.tenant_id, v_order.branch_id, v_order.id, 'offers.updated', jsonb_build_object('offerId', v_offer.id)),
      (v_order.tenant_id, v_order.branch_id, v_order.id, 'payment.confirmed', jsonb_build_object('orderId', v_order.id, 'orderNumber', v_order.order_number, 'status', 'ready'));
    RETURN jsonb_build_object('outcome', 'confirmed', 'status', 'ready');
  END IF;

  -- Normal order flow
  IF v_from = 'pending_payment' THEN
    UPDATE slot_reservations SET status = 'committed', updated_at = now()
     WHERE order_id = v_order.id AND status = 'held'
    RETURNING id INTO v_res_id;
  END IF;

  IF v_res_id IS NULL AND v_from IN ('pending_payment', 'expired', 'payment_failed') THEN
    -- Late payment: try original slot, then ASAP
    BEGIN
      v_slot := app.rpc_reserve_slot(v_order.branch_id, v_order.slot_id::text, v_order.prep_points, 0, p_now);
      v_reallocated := true;
    EXCEPTION WHEN OTHERS THEN
      BEGIN
        v_slot := app.rpc_reserve_slot(v_order.branch_id, 'asap', v_order.prep_points, 0, p_now);
        v_reallocated := true;
      EXCEPTION WHEN OTHERS THEN
        v_reallocated := false;
      END;
    END;

    IF NOT v_reallocated THEN
      IF v_from <> 'cancelled' THEN
        UPDATE orders SET status = 'cancelled', cancel_reason = 'late_payment_no_capacity', updated_at = now() WHERE id = v_order.id;
        INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source, reason)
        VALUES (v_order.tenant_id, v_order.id, v_from, 'cancelled', 'late_payment', 'Payment arrived after hold expired and no capacity remained');
      END IF;
      INSERT INTO refunds(tenant_id, payment_id, order_id, amount_paise, status, reason)
      SELECT v_order.tenant_id, id, v_order.id, amount_paise, 'pending', 'late_payment_no_capacity'
        FROM payments WHERE id = p_payment_id AND status = 'captured';
      UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = p_payment_id AND status = 'captured';
      RETURN jsonb_build_object('outcome', 'refund_initiated');
    END IF;

    INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at)
    VALUES (v_order.tenant_id, v_order.branch_id, v_slot.id, v_order.id, v_order.prep_points, 1, 'committed', p_now);
    UPDATE orders SET slot_id = v_slot.id, pickup_start = v_slot.starts_at, pickup_end = v_slot.ends_at WHERE id = v_order.id;
    v_source := 'late_payment';
  ELSIF v_res_id IS NULL THEN
    -- Already confirmed or cancelled -> surplus capture -> refund
    INSERT INTO refunds(tenant_id, payment_id, order_id, amount_paise, status, reason)
    SELECT v_order.tenant_id, id, v_order.id, amount_paise, 'pending', 'payment_on_' || v_from || '_order'
      FROM payments WHERE id = p_payment_id AND status = 'captured';
    UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = p_payment_id AND status = 'captured';
    RETURN jsonb_build_object('outcome', 'refund_initiated');
  END IF;

  -- Finalize confirmation
  UPDATE orders SET status = v_target_status, confirmed_at = COALESCE(confirmed_at, now()), updated_at = now()
   WHERE id = v_order.id;
  INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source)
  VALUES (v_order.tenant_id, v_order.id, v_from, v_target_status, v_source);

  UPDATE pickup_credentials SET revoked_at = now() WHERE order_id = v_order.id AND revoked_at IS NULL;
  INSERT INTO pickup_credentials(id, tenant_id, branch_id, order_id, qr_hash, otp_hash, expires_at)
  VALUES (p_cred_id, v_order.tenant_id, v_order.branch_id, v_order.id, p_qr_hash, p_otp_hash, p_cred_expires_at);

  -- Reserve inventory for each ingredient needed by order items' recipe_version_id
  FOR v_need IN
    SELECT ri.ingredient_id, SUM(ri.qty * oi.qty) AS total_qty
      FROM order_items oi
      JOIN recipe_items ri ON ri.recipe_version_id = oi.recipe_version_id
     WHERE oi.order_id = v_order.id AND oi.recipe_version_id IS NOT NULL
     GROUP BY ri.ingredient_id
  LOOP
    INSERT INTO inventory_reservations(tenant_id, branch_id, order_id, ingredient_id, qty, status)
    VALUES (v_order.tenant_id, v_order.branch_id, v_order.id, v_need.ingredient_id, ROUND(v_need.total_qty, 3), 'reserved');
    PERFORM app.rpc_adjust_stock(v_order.tenant_id, v_order.branch_id, v_need.ingredient_id, 'reserve', 0, v_need.total_qty, NULL, NULL, 'order', v_order.id);
  END LOOP;

  INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
  VALUES (v_order.tenant_id, v_order.branch_id, v_order.id, 'payment.confirmed', jsonb_build_object('orderId', v_order.id, 'orderNumber', v_order.order_number, 'status', 'confirmed'));

  RETURN jsonb_build_object('outcome', 'confirmed', 'status', 'confirmed');
END;
$$;

-- ───────────── 3. Advisory-Locked No-Show Detection Cron Job ─────────────
CREATE OR REPLACE FUNCTION app.job_detect_no_shows() RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_locked boolean;
  v_run_id bigint;
  v_rec record;
  v_count integer := 0;
  v_grace integer;
  v_auto_surplus boolean;
  v_disc integer;
  v_mins integer;
  v_price integer;
BEGIN
  v_locked := pg_try_advisory_lock(hashtext('quickpick_detect_noshows'));
  IF NOT v_locked THEN
    INSERT INTO cron_job_runs(job_name, finished_at, status) VALUES ('detect_no_shows', now(), 'skipped_locked');
    RETURN jsonb_build_object('skipped', true);
  END IF;

  INSERT INTO cron_job_runs(job_name, status) VALUES ('detect_no_shows', 'running') RETURNING id INTO v_run_id;

  FOR v_rec IN
    SELECT o.*, b.settings
      FROM orders o
      JOIN branches b ON b.id = o.branch_id
     WHERE o.status IN ('confirmed', 'preparing', 'ready')
       AND o.surplus_offer_id IS NULL
       AND o.pickup_end + make_interval(mins => COALESCE((b.settings->>'graceMinutes')::integer, 15)) < now()
     FOR UPDATE OF o SKIP LOCKED
  LOOP
    UPDATE orders SET status = 'no_show', no_show_at = COALESCE(no_show_at, now()), updated_at = now()
     WHERE id = v_rec.id AND status = v_rec.status;

    INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source, reason)
    VALUES (v_rec.tenant_id, v_rec.id, v_rec.status, 'no_show', 'cron', 'Not collected within grace window');

    INSERT INTO no_show_records(tenant_id, order_id) VALUES (v_rec.tenant_id, v_rec.id) ON CONFLICT DO NOTHING;

    INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
    VALUES (v_rec.tenant_id, v_rec.branch_id, v_rec.id, 'order.no_show', jsonb_build_object('orderId', v_rec.id, 'orderNumber', v_rec.order_number, 'status', 'no_show'));

    v_auto_surplus := COALESCE((v_rec.settings->>'autoSurplusOffer')::boolean, true);
    IF v_auto_surplus THEN
      v_disc := LEAST(90, GREATEST(0, COALESCE((v_rec.settings->>'surplusDiscountPct')::integer, 30)));
      v_mins := LEAST(720, GREATEST(10, COALESCE((v_rec.settings->>'surplusOfferMinutes')::integer, 60)));
      v_price := GREATEST(100, ROUND(v_rec.total_paise * (100 - v_disc) / 100.0)::integer);
      INSERT INTO surplus_offers(tenant_id, branch_id, source_order_id, status, discount_pct, original_paise, price_paise, expires_at)
      VALUES (v_rec.tenant_id, v_rec.branch_id, v_rec.id, 'available', v_disc, v_rec.total_paise, v_price, now() + make_interval(mins => v_mins))
      ON CONFLICT DO NOTHING;
    END IF;

    v_count := v_count + 1;
  END LOOP;

  -- Expire stale surplus offers
  UPDATE surplus_offers SET status = 'expired', updated_at = now() WHERE status = 'available' AND expires_at < now();

  UPDATE cron_job_runs SET finished_at = now(), status = 'succeeded', result = jsonb_build_object('noShows', v_count) WHERE id = v_run_id;
  PERFORM pg_advisory_unlock(hashtext('quickpick_detect_noshows'));
  RETURN jsonb_build_object('noShows', v_count);
EXCEPTION WHEN OTHERS THEN
  UPDATE cron_job_runs SET finished_at = now(), status = 'failed', error = SQLERRM WHERE id = v_run_id;
  PERFORM pg_advisory_unlock(hashtext('quickpick_detect_noshows'));
  RAISE;
END;
$$;

-- ───────────── 4. Supabase Realtime Broadcast Trigger (Outbox → Private Channels) ─────────────
-- On hosted Supabase Realtime, `realtime.send` broadcasts invalidation hints (no PII/OTPs)
-- to `branch:<branch_id>` and `order:<order_id>`. Guarded so local PGlite tests stay compatible.
CREATE OR REPLACE FUNCTION app.broadcast_outbox_event() RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_proc p JOIN pg_namespace n ON n.oid = p.pronamespace WHERE n.nspname = 'realtime' AND p.proname = 'send') THEN
    IF NEW.branch_id IS NOT NULL THEN
      PERFORM realtime.send(
        jsonb_build_object('type', NEW.type, 'payload', NEW.payload, 'at', NEW.created_at),
        NEW.type,
        'branch:' || NEW.branch_id::text,
        true
      );
    END IF;
    IF NEW.order_id IS NOT NULL THEN
      PERFORM realtime.send(
        jsonb_build_object('type', NEW.type, 'orderId', NEW.order_id, 'status', NEW.payload->>'status', 'at', NEW.created_at),
        NEW.type,
        'order:' || NEW.order_id::text,
        true
      );
    END IF;
    UPDATE outbox_events SET published_at = now(), attempts = attempts + 1 WHERE id = NEW.id;
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS outbox_realtime_broadcast_trg ON outbox_events;
CREATE TRIGGER outbox_realtime_broadcast_trg
  AFTER INSERT ON outbox_events
  FOR EACH ROW
  EXECUTE FUNCTION app.broadcast_outbox_event();

-- ───────────── 5. Register pg_cron Schedules (When pg_cron Extension Is Enabled) ─────────────
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_extension WHERE extname = 'pg_cron') THEN
    PERFORM cron.unschedule(jobname) FROM cron.job WHERE jobname IN ('quickpick-expire-holds', 'quickpick-detect-noshows');
    PERFORM cron.schedule('quickpick-expire-holds', '* * * * *', 'SELECT app.job_expire_holds();');
    PERFORM cron.schedule('quickpick-detect-noshows', '* * * * *', 'SELECT app.job_detect_no_shows();');
  END IF;
END $$;
