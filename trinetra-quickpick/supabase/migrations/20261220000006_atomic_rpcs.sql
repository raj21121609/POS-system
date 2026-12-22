-- Phase 1: Atomic Transactional PL/pgSQL RPCs & Scheduled Job Functions
-- All multi-statement critical operations run inside a single PostgreSQL transaction.

-- ───────────── 1. Atomic Slot Capacity Reservation ─────────────
CREATE OR REPLACE FUNCTION app.rpc_reserve_slot(
  p_branch_id uuid,
  p_slot_choice text,
  p_prep_points integer,
  p_lead_minutes integer DEFAULT 10,
  p_now timestamptz DEFAULT now()
) RETURNS time_slots
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_slot time_slots%ROWTYPE;
  v_min_start timestamptz := p_now + make_interval(mins => p_lead_minutes);
  v_target_id uuid;
BEGIN
  IF p_slot_choice IS NULL OR p_slot_choice = 'asap' THEN
    SELECT id INTO v_target_id
      FROM time_slots
     WHERE branch_id = p_branch_id
       AND NOT closed
       AND ends_at > p_now
       AND starts_at >= v_min_start
       AND used_prep_points + p_prep_points <= max_prep_points
       AND used_pickups + 1 <= max_pickups
     ORDER BY starts_at ASC
     LIMIT 1
     FOR UPDATE SKIP LOCKED;

    IF v_target_id IS NULL THEN
      -- Fallback to any currently open slot that hasn't ended yet if lead-time window has none
      SELECT id INTO v_target_id
        FROM time_slots
       WHERE branch_id = p_branch_id
         AND NOT closed
         AND ends_at > p_now
         AND used_prep_points + p_prep_points <= max_prep_points
         AND used_pickups + 1 <= max_pickups
       ORDER BY starts_at ASC
       LIMIT 1
       FOR UPDATE SKIP LOCKED;
    END IF;

    IF v_target_id IS NULL THEN
      RAISE EXCEPTION 'no_slot_capacity: No pickup slot available for this order' USING ERRCODE = 'P0001';
    END IF;
  ELSE
    v_target_id := p_slot_choice::uuid;
  END IF;

  UPDATE time_slots
     SET used_prep_points = used_prep_points + p_prep_points,
         used_pickups = used_pickups + 1
   WHERE id = v_target_id
     AND branch_id = p_branch_id
     AND NOT closed
     AND ends_at > p_now
     AND used_prep_points + p_prep_points <= max_prep_points
     AND used_pickups + 1 <= max_pickups
  RETURNING * INTO v_slot;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'slot_full: Selected pickup slot is full or closed' USING ERRCODE = 'P0001';
  END IF;

  RETURN v_slot;
END;
$$;

-- ───────────── 2. Atomic Order Creation (Idempotent) ─────────────
CREATE OR REPLACE FUNCTION app.rpc_create_order(
  p_tenant_id uuid,
  p_branch_id uuid,
  p_channel text,
  p_customer_name text,
  p_customer_phone text,
  p_access_key_hash text,
  p_slot_choice text,
  p_lead_minutes integer,
  p_hold_minutes integer,
  p_prep_points integer,
  p_subtotal_paise integer,
  p_tax_paise integer,
  p_fee_paise integer,
  p_total_paise integer,
  p_notes text,
  p_actor_id uuid,
  p_items jsonb,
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
  v_slot time_slots%ROWTYPE;
  v_order_num integer;
  v_order orders%ROWTYPE;
  v_hold_until timestamptz := p_now + make_interval(mins => p_hold_minutes);
  v_item jsonb;
  v_res jsonb;
BEGIN
  IF p_total_paise <= 0 THEN
    RAISE EXCEPTION 'validation: Order total must be positive' USING ERRCODE = 'P0001';
  END IF;

  IF p_idempotency_key IS NOT NULL THEN
    INSERT INTO idempotency_records(tenant_id, scope, key, request_hash)
    VALUES (p_tenant_id, 'order.create', p_idempotency_key, COALESCE(p_request_hash, ''))
    ON CONFLICT DO NOTHING;

    SELECT * INTO v_idem
      FROM idempotency_records
     WHERE tenant_id = p_tenant_id AND scope = 'order.create' AND key = p_idempotency_key
     FOR UPDATE;

    IF v_idem.request_hash <> COALESCE(p_request_hash, '') THEN
      RAISE EXCEPTION 'idempotency_mismatch: Idempotency-Key reused with different request' USING ERRCODE = 'P0001';
    END IF;
    IF v_idem.response IS NOT NULL THEN
      RETURN v_idem.response || jsonb_build_object('idempotentReplay', true);
    END IF;
  END IF;

  v_slot := app.rpc_reserve_slot(p_branch_id, p_slot_choice, p_prep_points, p_lead_minutes, p_now);

  UPDATE tenants SET order_seq = order_seq + 1 WHERE id = p_tenant_id RETURNING order_seq INTO v_order_num;

  INSERT INTO orders(
    tenant_id, branch_id, order_number, channel, status, customer_name, customer_phone, access_key_hash,
    slot_id, pickup_start, pickup_end, prep_points, subtotal_paise, tax_paise, fee_paise, total_paise, notes, created_by
  ) VALUES (
    p_tenant_id, p_branch_id, v_order_num, p_channel, 'pending_payment', p_customer_name, p_customer_phone, p_access_key_hash,
    v_slot.id, v_slot.starts_at, v_slot.ends_at, p_prep_points, p_subtotal_paise, p_tax_paise, p_fee_paise, p_total_paise, p_notes, p_actor_id
  ) RETURNING * INTO v_order;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_items) LOOP
    INSERT INTO order_items(
      tenant_id, order_id, product_id, variant_id, sku, product_name, variant_name, is_veg, addons,
      qty, unit_price_paise, line_total_paise, tax_paise, prep_points, recipe_version_id
    ) VALUES (
      p_tenant_id,
      v_order.id,
      (v_item->>'productId')::uuid,
      NULLIF(v_item->>'variantId', '')::uuid,
      v_item->>'sku',
      v_item->>'productName',
      NULLIF(v_item->>'variantName', ''),
      COALESCE((v_item->>'isVeg')::boolean, true),
      COALESCE(v_item->'addons', '[]'::jsonb),
      (v_item->>'qty')::integer,
      (v_item->>'unitPricePaise')::integer,
      (v_item->>'lineTotalPaise')::integer,
      (v_item->>'taxPaise')::integer,
      (v_item->>'prepPoints')::integer,
      NULLIF(v_item->>'recipeVersionId', '')::uuid
    );
  END LOOP;

  INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at)
  VALUES (p_tenant_id, p_branch_id, v_slot.id, v_order.id, p_prep_points, 1, 'held', v_hold_until);

  INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source)
  VALUES (p_tenant_id, v_order.id, 'draft', 'pending_payment', p_actor_id, p_channel);

  INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
  VALUES
    (p_tenant_id, p_branch_id, v_order.id, 'slot.updated', jsonb_build_object('slotId', v_slot.id)),
    (p_tenant_id, p_branch_id, v_order.id, 'order.created', jsonb_build_object('orderId', v_order.id, 'orderNumber', v_order_num, 'status', 'pending_payment'));

  v_res := jsonb_build_object(
    'orderId', v_order.id,
    'orderNumber', v_order_num,
    'status', 'pending_payment',
    'pickupStart', v_slot.starts_at,
    'pickupEnd', v_slot.ends_at,
    'holdExpiresAt', v_hold_until
  );

  IF p_idempotency_key IS NOT NULL THEN
    UPDATE idempotency_records SET response = v_res
     WHERE tenant_id = p_tenant_id AND scope = 'order.create' AND key = p_idempotency_key;
  END IF;

  RETURN v_res;
END;
$$;

-- ───────────── 3. Atomic Stock Ledger Movement ─────────────
CREATE OR REPLACE FUNCTION app.rpc_adjust_stock(
  p_tenant_id uuid,
  p_branch_id uuid,
  p_ingredient_id uuid,
  p_kind text,
  p_on_hand_delta numeric,
  p_reserved_delta numeric,
  p_reason text,
  p_actor_id uuid DEFAULT NULL,
  p_ref_type text DEFAULT 'manual',
  p_ref_id uuid DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_on_hand numeric;
  v_reserved numeric;
BEGIN
  INSERT INTO stock_movements(tenant_id, branch_id, ingredient_id, kind, on_hand_delta, reserved_delta, reason, actor_id, ref_type, ref_id)
  VALUES (p_tenant_id, p_branch_id, p_ingredient_id, p_kind, ROUND(p_on_hand_delta, 3), ROUND(p_reserved_delta, 3), p_reason, p_actor_id, p_ref_type, p_ref_id);

  INSERT INTO inventory_balances(tenant_id, branch_id, ingredient_id, on_hand, reserved)
  VALUES (p_tenant_id, p_branch_id, p_ingredient_id, ROUND(p_on_hand_delta, 3), GREATEST(ROUND(p_reserved_delta, 3), 0))
  ON CONFLICT (branch_id, ingredient_id) DO UPDATE
    SET on_hand = inventory_balances.on_hand + EXCLUDED.on_hand,
        reserved = GREATEST(inventory_balances.reserved + ROUND(p_reserved_delta, 3), 0),
        updated_at = now()
  RETURNING on_hand, reserved INTO v_on_hand, v_reserved;

  RETURN jsonb_build_object('ingredientId', p_ingredient_id, 'onHand', v_on_hand, 'reserved', v_reserved);
END;
$$;

-- ───────────── 4. Atomic Pickup Collection (Single-Use QR/OTP) ─────────────
CREATE OR REPLACE FUNCTION app.rpc_collect_pickup(
  p_tenant_id uuid,
  p_branch_id uuid,
  p_credential_id uuid,
  p_via text,
  p_actor_id uuid
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_cred pickup_credentials%ROWTYPE;
  v_order orders%ROWTYPE;
  v_redeemed_id uuid;
BEGIN
  SELECT * INTO v_cred
    FROM pickup_credentials
   WHERE id = p_credential_id AND tenant_id = p_tenant_id AND revoked_at IS NULL
   FOR UPDATE;

  IF NOT FOUND THEN
    RAISE EXCEPTION 'invalid_credential: Pickup code not recognised or replaced' USING ERRCODE = 'P0001';
  END IF;
  IF v_cred.branch_id <> p_branch_id THEN
    RAISE EXCEPTION 'wrong_branch: This order belongs to a different branch' USING ERRCODE = 'P0001';
  END IF;
  IF v_cred.redeemed_at IS NOT NULL THEN
    RAISE EXCEPTION 'already_collected: Already collected' USING ERRCODE = 'P0001';
  END IF;
  IF v_cred.expires_at < now() THEN
    RAISE EXCEPTION 'credential_expired: Pickup code has expired' USING ERRCODE = 'P0001';
  END IF;

  SELECT * INTO v_order FROM orders WHERE id = v_cred.order_id FOR UPDATE;
  IF v_order.status = 'no_show' THEN
    RAISE EXCEPTION 'no_show: Order was marked no-show' USING ERRCODE = 'P0001';
  END IF;
  IF v_order.status <> 'ready' THEN
    RAISE EXCEPTION 'not_ready: Order is not marked ready yet' USING ERRCODE = 'P0001';
  END IF;

  UPDATE pickup_credentials
     SET redeemed_at = now(), redeemed_by = p_actor_id, redeemed_via = p_via
   WHERE id = v_cred.id AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now()
  RETURNING id INTO v_redeemed_id;

  IF v_redeemed_id IS NULL THEN
    RAISE EXCEPTION 'already_collected: This order has already been collected' USING ERRCODE = 'P0001';
  END IF;

  UPDATE orders
     SET status = 'collected', collected_at = COALESCE(collected_at, now()), updated_at = now()
   WHERE id = v_order.id AND status = 'ready'
  RETURNING * INTO v_order;

  INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source)
  VALUES (p_tenant_id, v_order.id, 'ready', 'collected', p_actor_id, 'pickup_' || p_via);

  INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
  VALUES (p_tenant_id, p_branch_id, v_order.id, 'order.collected', jsonb_build_object('orderId', v_order.id, 'orderNumber', v_order.order_number, 'status', 'collected'));

  RETURN jsonb_build_object('ok', true, 'via', p_via, 'orderId', v_order.id, 'orderNumber', v_order.order_number, 'status', 'collected');
END;
$$;

-- ───────────── 5. Atomic Order Cancellation & Stock/Slot Release ─────────────
CREATE OR REPLACE FUNCTION app.rpc_cancel_order(
  p_tenant_id uuid,
  p_order_id uuid,
  p_actor_id uuid,
  p_source text,
  p_reason text,
  p_refund_amount_paise integer DEFAULT NULL
) RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_order orders%ROWTYPE;
  v_from text;
  v_was_paid boolean;
  v_res slot_reservations%ROWTYPE;
  v_inv record;
  v_pay payments%ROWTYPE;
  v_already integer;
  v_ref_amt integer;
  v_refund_id uuid;
BEGIN
  SELECT * INTO v_order FROM orders WHERE id = p_order_id AND tenant_id = p_tenant_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'not_found: Order not found' USING ERRCODE = 'P0001';
  END IF;
  v_from := v_order.status;
  IF v_from IN ('collected', 'cancelled') THEN
    RAISE EXCEPTION 'invalid_transition: Order cannot move from % to cancelled', v_from USING ERRCODE = 'P0001';
  END IF;

  v_was_paid := v_from IN ('confirmed', 'preparing', 'ready');

  UPDATE orders
     SET status = 'cancelled', cancel_reason = p_reason, updated_at = now()
   WHERE id = v_order.id AND status = v_from
  RETURNING * INTO v_order;

  INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source, reason)
  VALUES (p_tenant_id, v_order.id, v_from, 'cancelled', p_actor_id, p_source, p_reason);

  -- Release slot capacity
  UPDATE slot_reservations
     SET status = 'released', updated_at = now()
   WHERE order_id = v_order.id AND status IN ('held', 'committed')
  RETURNING * INTO v_res;

  IF FOUND THEN
    UPDATE time_slots
       SET used_prep_points = GREATEST(used_prep_points - v_res.prep_points, 0),
           used_pickups = GREATEST(used_pickups - v_res.pickups, 0)
     WHERE id = v_res.slot_id;
    INSERT INTO outbox_events(tenant_id, branch_id, type, payload)
    VALUES (p_tenant_id, v_res.branch_id, 'slot.updated', jsonb_build_object('slotId', v_res.slot_id));
  END IF;

  -- Release any held surplus offer
  UPDATE surplus_offers
     SET status = 'available', held_order_id = NULL, updated_at = now()
   WHERE held_order_id = v_order.id AND status = 'held';

  -- Release reserved inventory
  FOR v_inv IN
    UPDATE inventory_reservations
       SET status = 'released', updated_at = now()
     WHERE order_id = v_order.id AND status = 'reserved'
    RETURNING ingredient_id, qty
  LOOP
    PERFORM app.rpc_adjust_stock(p_tenant_id, v_order.branch_id, v_inv.ingredient_id, 'release', 0, -v_inv.qty, p_reason, p_actor_id, 'order', v_order.id);
  END LOOP;

  -- Revoke active pickup credentials
  UPDATE pickup_credentials SET revoked_at = now() WHERE order_id = v_order.id AND revoked_at IS NULL;

  IF v_was_paid THEN
    SELECT * INTO v_pay
      FROM payments
     WHERE order_id = v_order.id AND status IN ('captured', 'partially_refunded')
     ORDER BY captured_at LIMIT 1 FOR UPDATE;

    IF FOUND THEN
      SELECT COALESCE(SUM(amount_paise), 0)::integer INTO v_already
        FROM refunds WHERE payment_id = v_pay.id AND status <> 'failed';
      v_ref_amt := LEAST(COALESCE(p_refund_amount_paise, v_pay.amount_paise - v_already), v_pay.amount_paise - v_already);
      IF v_ref_amt > 0 THEN
        INSERT INTO refunds(tenant_id, payment_id, order_id, amount_paise, status, reason, requested_by)
        VALUES (p_tenant_id, v_pay.id, v_order.id, v_ref_amt, 'pending', p_reason, p_actor_id)
        RETURNING id INTO v_refund_id;
        UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = v_pay.id;
      END IF;
    END IF;
  ELSE
    UPDATE payments SET status = 'expired', updated_at = now()
     WHERE order_id = v_order.id AND status IN ('created', 'pending');
  END IF;

  INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
  VALUES (p_tenant_id, v_order.branch_id, v_order.id, 'order.updated', jsonb_build_object('orderId', v_order.id, 'orderNumber', v_order.order_number, 'status', 'cancelled'));

  RETURN jsonb_build_object('orderId', v_order.id, 'status', 'cancelled', 'refundId', v_refund_id, 'refundPaise', COALESCE(v_ref_amt, 0));
END;
$$;

-- ───────────── 6. Advisory-Locked Idempotent Cron Job Functions ─────────────
CREATE OR REPLACE FUNCTION app.job_expire_holds() RETURNS jsonb
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public, app, pg_temp
AS $$
DECLARE
  v_locked boolean;
  v_run_id bigint;
  v_rec record;
  v_count integer := 0;
BEGIN
  v_locked := pg_try_advisory_lock(hashtext('quickpick_expire_holds'));
  IF NOT v_locked THEN
    INSERT INTO cron_job_runs(job_name, finished_at, status) VALUES ('expire_holds', now(), 'skipped_locked');
    RETURN jsonb_build_object('skipped', true);
  END IF;

  INSERT INTO cron_job_runs(job_name, status) VALUES ('expire_holds', 'running') RETURNING id INTO v_run_id;

  FOR v_rec IN
    SELECT r.order_id, r.tenant_id, r.branch_id, r.slot_id, r.prep_points, o.order_number
      FROM slot_reservations r
      JOIN orders o ON o.id = r.order_id
     WHERE r.status = 'held' AND r.expires_at < now() AND o.status = 'pending_payment'
     FOR UPDATE OF r SKIP LOCKED
  LOOP
    UPDATE slot_reservations SET status = 'expired', updated_at = now() WHERE order_id = v_rec.order_id AND status = 'held';
    UPDATE time_slots
       SET used_prep_points = GREATEST(used_prep_points - v_rec.prep_points, 0),
           used_pickups = GREATEST(used_pickups - 1, 0)
     WHERE id = v_rec.slot_id;
    UPDATE orders SET status = 'expired', updated_at = now() WHERE id = v_rec.order_id AND status = 'pending_payment';
    INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source, reason)
    VALUES (v_rec.tenant_id, v_rec.order_id, 'pending_payment', 'expired', 'cron', 'Payment hold expired');
    UPDATE payments SET status = 'expired', updated_at = now() WHERE order_id = v_rec.order_id AND status IN ('created', 'pending');
    UPDATE surplus_offers SET status = 'available', held_order_id = NULL, updated_at = now() WHERE held_order_id = v_rec.order_id AND status = 'held';
    INSERT INTO outbox_events(tenant_id, branch_id, order_id, type, payload)
    VALUES (v_rec.tenant_id, v_rec.branch_id, v_rec.order_id, 'slot.updated', jsonb_build_object('slotId', v_rec.slot_id));
    v_count := v_count + 1;
  END LOOP;

  UPDATE cron_job_runs SET finished_at = now(), status = 'succeeded', result = jsonb_build_object('expired', v_count) WHERE id = v_run_id;
  PERFORM pg_advisory_unlock(hashtext('quickpick_expire_holds'));
  RETURN jsonb_build_object('expired', v_count);
EXCEPTION WHEN OTHERS THEN
  UPDATE cron_job_runs SET finished_at = now(), status = 'failed', error = SQLERRM WHERE id = v_run_id;
  PERFORM pg_advisory_unlock(hashtext('quickpick_expire_holds'));
  RAISE;
END;
$$;
