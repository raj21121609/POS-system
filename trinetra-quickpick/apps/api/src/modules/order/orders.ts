// OrderModule — one order engine for online, stall-QR walk-in and POS walk-in orders (PDR §6.2).

import type { Q, Db } from '../../db/db.ts';
import { audit, emit } from '../audit/audit.ts';
import { buildQuote, parseCart, type Quote } from '../catalog/catalog.ts';
import { reserveCapacity, giveBackCapacity, type Branch } from '../scheduling/slots.ts';
import { checkAvailability, reserveForOrder, consumeForOrder, releaseForOrder } from '../inventory/inventory.ts';
import { issueCredential, activeCredentialFor } from '../pickup/pickup.ts';
import { transition, type OrderStatus } from './state.ts';
import { branchSettings, cancelQuote, orderTerms } from '../tenant/settings.ts';
import { confirmSurplusPurchase, releaseOfferHold, closeOfferForOverride, expireOffers, createOffer } from './surplus.ts';
import { HttpError, bad, conflict, notFound, forbidden, phone, str, sha256, randomToken, safeEqualHex, firstName, maskPhone } from '../../lib/util.ts';

export type Channel = 'online' | 'walkin_self' | 'walkin_pos';

/** Idempotency (TDR §6): same key + same request → same response; same key + different request → 422. */
export async function withIdempotency<T>(q: Q, tenantId: string, scope: string, key: string | undefined, requestBody: unknown, fn: () => Promise<T>): Promise<T> {
  if (!key) return fn();
  if (!/^[\w-]{8,100}$/.test(key)) throw bad('validation', 'Idempotency-Key must be 8-100 characters [A-Za-z0-9_-]');
  const hash = sha256(JSON.stringify(requestBody ?? null));
  const ins = await q.query(
    `INSERT INTO idempotency_records(tenant_id, scope, key, request_hash) VALUES ($1,$2,$3,$4) ON CONFLICT DO NOTHING RETURNING key`,
    [tenantId, scope, key, hash],
  );
  if (!ins.rows[0]) {
    const prev = (await q.query(`SELECT * FROM idempotency_records WHERE tenant_id = $1 AND scope = $2 AND key = $3`, [tenantId, scope, key])).rows[0];
    if (prev.request_hash !== hash) throw new HttpError(422, 'idempotency_mismatch', 'This Idempotency-Key was already used with a different request');
    if (prev.response) return { ...prev.response, idempotentReplay: true } as T;
    throw conflict('in_progress', 'The same request is still being processed');
  }
  const out = await fn();
  await q.query(`UPDATE idempotency_records SET response = $4 WHERE tenant_id = $1 AND scope = $2 AND key = $3`, [tenantId, scope, key, JSON.stringify(out)]);
  return out;
}

export async function nextOrderNumber(q: Q, tenantId: string) {
  return (await q.query(`UPDATE tenants SET order_seq = order_seq + 1 WHERE id = $1 RETURNING order_seq`, [tenantId])).rows[0].order_seq as number;
}

export type CreateOrderInput = {
  tenant: { id: string; status: string };
  branch: Branch;
  body: any;
  channel: Channel;
  actorId?: string | null;
  now?: Date;
};

/**
 * Create order + hold slot capacity in ONE transaction (TDR §6). The order starts in
 * pending_payment; it is confirmed only by a verified payment (PaymentModule).
 */
export async function createOrder(q: Q, i: CreateOrderInput) {
  const s = branchSettings(i.branch.settings);
  if (i.tenant.status !== 'active') throw new HttpError(503, 'store_unavailable', 'This store is not taking orders');
  if (!s.acceptingOrders) throw new HttpError(503, 'store_paused', 'The store has paused new orders for now');
  const cart = parseCart(i.body?.items);
  const customerName = str(i.body?.customer?.name, 'customer.name', { min: 1, max: 60 });
  const customerPhone = phone(i.body?.customer?.phone, 'customer.phone');
  // Stall-QR walk-ins always take ASAP. Online customers and staff at the POS (e.g. a phoned-in
  // pre-order) may pick a slot; either way the same slot engine checks capacity.
  const slotChoice = i.channel === 'walkin_self' ? 'asap' : String(i.body?.slot ?? 'asap');
  const notes = i.body?.notes ? str(i.body.notes, 'notes', { min: 0, max: 200 }) : null;

  const quote = await buildQuote(q, i.tenant.id, i.branch, cart);
  if (quote.totalPaise <= 0) throw bad('validation', 'Order total must be positive');
  const stockWarnings = await checkAvailability(q, i.branch, quote.lines);
  const now = i.now ?? new Date();
  const slot = await reserveCapacity(q, i.branch, slotChoice, quote.prepPoints, now);

  const accessKey = randomToken(24);
  const orderNumber = await nextOrderNumber(q, i.tenant.id);
  const order = (await q.query(
    `INSERT INTO orders(tenant_id, branch_id, order_number, channel, status, customer_name, customer_phone, access_key_hash,
                        slot_id, pickup_start, pickup_end, prep_points, subtotal_paise, tax_paise, fee_paise, total_paise, notes, created_by)
     VALUES ($1,$2,$3,$4,'pending_payment',$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17) RETURNING *`,
    [i.tenant.id, i.branch.id, orderNumber, i.channel, customerName, customerPhone, sha256(accessKey), slot.id, slot.starts_at, slot.ends_at,
     quote.prepPoints, quote.subtotalPaise, quote.taxPaise, quote.feePaise, quote.totalPaise, notes, i.actorId ?? null],
  )).rows[0];
  for (const l of quote.lines) {
    await q.query(
      `INSERT INTO order_items(tenant_id, order_id, product_id, variant_id, sku, product_name, variant_name, is_veg, addons, qty,
                               unit_price_paise, line_total_paise, tax_paise, prep_points, recipe_version_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
      [i.tenant.id, order.id, l.productId, l.variantId, l.sku, l.productName, l.variantName, l.isVeg, JSON.stringify(l.addons), l.qty,
       l.unitPricePaise, l.lineTotalPaise, l.taxPaise, l.prepPoints, l.recipeVersionId],
    );
  }
  const holdUntil = new Date(now.getTime() + s.holdMinutes * 60_000);
  await q.query(
    `INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at)
     VALUES ($1,$2,$3,$4,$5,1,'held',$6)`,
    [i.tenant.id, i.branch.id, slot.id, order.id, quote.prepPoints, holdUntil.toISOString()],
  );
  await q.query(
    `INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source) VALUES ($1,$2,'draft','pending_payment',$3,$4)`,
    [i.tenant.id, order.id, i.actorId ?? null, i.channel],
  );
  await emit(q, { tenantId: i.tenant.id, branchId: i.branch.id, orderId: order.id, type: 'slot.updated', payload: { slotId: slot.id } });
  await emit(q, { tenantId: i.tenant.id, branchId: i.branch.id, orderId: order.id, type: 'order.created', payload: { orderId: order.id, orderNumber, status: 'pending_payment' } });
  return {
    orderId: order.id as string, orderNumber, accessKey, status: 'pending_payment' as OrderStatus,
    pickupStart: slot.starts_at, pickupEnd: slot.ends_at, holdExpiresAt: holdUntil.toISOString(),
    quote: publicQuote(quote), stockWarnings: stockWarnings.map((w) => w.name),
  };
}

export const publicQuote = (qt: Quote) => ({
  lines: qt.lines.map((l) => ({ productId: l.productId, variantId: l.variantId, name: l.productName, variant: l.variantName, isVeg: l.isVeg,
    addons: l.addons, qty: l.qty, unitPricePaise: l.unitPricePaise, lineTotalPaise: l.lineTotalPaise })),
  subtotalPaise: qt.subtotalPaise, taxPaise: qt.taxPaise, feePaise: qt.feePaise, totalPaise: qt.totalPaise, prepPoints: qt.prepPoints, currency: qt.currency,
});

/**
 * Called by PaymentModule inside the payment transaction once a captured payment is verified.
 * Implements the invariant: confirmed ⇒ verified payment AND committed reservation.
 */
export async function confirmAfterPayment(q: Q, pepper: string, orderId: string, paymentId: string) {
  const order = (await q.query(`SELECT o.*, b.settings, b.timezone FROM orders o JOIN branches b ON b.id = o.branch_id WHERE o.id = $1 FOR UPDATE OF o`, [orderId])).rows[0];
  if (!order) throw notFound('Order');
  const branch: Branch = { id: order.branch_id, tenant_id: order.tenant_id, timezone: order.timezone, settings: order.settings };

  // Bought from a "ready now" offer (re-sale of a no-show): separate rules, no kitchen capacity.
  if (order.surplus_offer_id && ['pending_payment', 'expired', 'payment_failed'].includes(order.status))
    return confirmSurplusPurchase(q, pepper, order, paymentId);

  if (order.status === 'pending_payment') {
    const r = await q.query(`UPDATE slot_reservations SET status = 'committed', updated_at = now() WHERE order_id = $1 AND status = 'held' RETURNING id`, [orderId]);
    if (r.rows[0]) return finalizeConfirmation(q, pepper, order, 'payment');
    // Hold vanished without the order being expired — treat like a late payment.
  }

  if (['pending_payment', 'expired', 'payment_failed'].includes(order.status)) {
    // Late payment: reallocate capacity if still possible, otherwise refund. Never drop funds.
    for (const choice of [order.slot_id, 'asap']) {
      try {
        const slot = await reserveCapacity(q, branch, choice, order.prep_points);
        await q.query(
          `INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at)
           VALUES ($1,$2,$3,$4,$5,1,'committed',now())`, [order.tenant_id, order.branch_id, slot.id, order.id, order.prep_points]);
        await q.query(`UPDATE orders SET slot_id = $2, pickup_start = $3, pickup_end = $4 WHERE id = $1`, [order.id, slot.id, slot.starts_at, slot.ends_at]);
        await audit(q, { tenantId: order.tenant_id, action: 'payment.late_reallocated', entity: 'order', entityId: order.id, data: { paymentId, slotId: slot.id, previousStatus: order.status } });
        return finalizeConfirmation(q, pepper, { ...order, slot_id: slot.id, pickup_start: slot.starts_at, pickup_end: slot.ends_at }, 'late_payment');
      } catch (e) {
        if (!(e instanceof HttpError)) throw e;
      }
    }
    if (order.status !== 'cancelled') await transition(q, order, 'cancelled', { source: 'late_payment', reason: 'Payment arrived after hold expired and no capacity remained', extra: { cancel_reason: 'late_payment_no_capacity' } });
    await requestRefund(q, { tenantId: order.tenant_id, orderId: order.id, paymentId, reason: 'late_payment_no_capacity' });
    return { outcome: 'refund_initiated' as const };
  }

  // Order already confirmed by another payment, or cancelled: this capture is surplus → refund.
  await requestRefund(q, { tenantId: order.tenant_id, orderId: order.id, paymentId, reason: `payment_on_${order.status}_order` });
  return { outcome: 'refund_initiated' as const };
}

async function finalizeConfirmation(q: Q, pepper: string, order: any, source: string) {
  const confirmed = await transition(q, order, 'confirmed', { source });
  await issueCredential(q, pepper, confirmed, order.settings);
  await reserveForOrder(q, confirmed);
  await emit(q, { tenantId: order.tenant_id, branchId: order.branch_id, orderId: order.id, type: 'payment.confirmed', payload: { orderId: order.id, orderNumber: order.order_number, status: 'confirmed' } });
  return { outcome: 'confirmed' as const };
}

export async function requestRefund(q: Q, r: { tenantId: string; orderId: string; paymentId: string; reason: string; actorId?: string | null; amountPaise?: number }) {
  const p = (await q.query(`SELECT * FROM payments WHERE id = $1 FOR UPDATE`, [r.paymentId])).rows[0];
  if (!p || p.status === 'refunded' || p.status === 'refund_pending') return null;
  if (p.status !== 'captured' && p.status !== 'partially_refunded') return null;
  const already = (await q.query(`SELECT COALESCE(SUM(amount_paise),0)::int AS s FROM refunds WHERE payment_id = $1 AND status <> 'failed'`, [p.id])).rows[0].s;
  const amount = Math.min(r.amountPaise ?? p.amount_paise - already, p.amount_paise - already);
  if (amount <= 0) return null;
  const refund = (await q.query(
    `INSERT INTO refunds(tenant_id, payment_id, order_id, amount_paise, status, reason, requested_by) VALUES ($1,$2,$3,$4,'pending',$5,$6) RETURNING *`,
    [r.tenantId, p.id, r.orderId, amount, r.reason, r.actorId ?? null])).rows[0];
  await q.query(`UPDATE payments SET status = 'refund_pending', updated_at = now() WHERE id = $1`, [p.id]);
  await audit(q, { tenantId: r.tenantId, actorId: r.actorId, action: 'refund.requested', entity: 'payment', entityId: p.id, reason: r.reason, data: { refundId: refund.id, amountPaise: amount, orderId: r.orderId } });
  return refund;
}

/** Release a held/committed reservation and give the capacity back. Repeat-safe. */
export async function releaseReservation(q: Q, orderId: string, to: 'expired' | 'released') {
  const r = (await q.query(
    `UPDATE slot_reservations SET status = $2, updated_at = now() WHERE order_id = $1 AND status IN ('held','committed') RETURNING *`, [orderId, to])).rows[0];
  if (r) {
    await giveBackCapacity(q, r.slot_id, r.prep_points, r.pickups);
    await emit(q, { tenantId: r.tenant_id, branchId: r.branch_id, type: 'slot.updated', payload: { slotId: r.slot_id } });
  }
  return r ?? null;
}

/** Seller/customer cancellation. Paid orders get a separately tracked refund (cancel ≠ refunded). */
export async function cancelOrder(q: Q, a: { tenantId: string; orderId: string; actorId?: string | null; reason: string; byCustomer: boolean; correlationId?: string }) {
  const order = (await q.query(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [a.orderId, a.tenantId])).rows[0];
  if (!order) throw notFound('Order');
  // Customer self-cancel of a PAID pre-order: only until the cutoff, partial refund (rest = cancellation charge).
  let refundAmount: number | undefined;
  let reasonText = a.reason;
  if (a.byCustomer && order.status !== 'pending_payment') {
    const s = branchSettings((await q.query(`SELECT settings FROM branches WHERE id = $1`, [order.branch_id])).rows[0]?.settings);
    const cq = cancelQuote(s, order);
    if (!cq.allowed) {
      throw conflict('cannot_cancel', order.status === 'confirmed' && s.cancelCutoffHours > 0 && !order.surplus_offer_id
        ? `Pre-orders can only be cancelled up to ${s.cancelCutoffHours} hours before the pickup time. Please contact the stall.`
        : 'This order can no longer be cancelled online. Please contact the stall.');
    }
    refundAmount = cq.refundPaise;
    reasonText = `Cancelled by customer — ${cq.refundPct}% refunded (₹${(cq.refundPaise / 100).toFixed(2)}), ₹${(cq.chargePaise / 100).toFixed(2)} cancellation charge`;
  }
  const wasPaid = ['confirmed', 'preparing', 'ready'].includes(order.status);
  const updated = await transition(q, order, 'cancelled', { actorId: a.actorId, source: a.byCustomer ? 'customer' : 'seller', reason: reasonText, extra: { cancel_reason: reasonText } });
  await releaseReservation(q, order.id, 'released');
  await releaseOfferHold(q, order.id);
  await releaseForOrder(q, order, a.actorId);
  await q.query(`UPDATE pickup_credentials SET revoked_at = now() WHERE order_id = $1 AND revoked_at IS NULL`, [order.id]);
  let refund = null;
  if (wasPaid) {
    const pay = (await q.query(`SELECT id FROM payments WHERE order_id = $1 AND status IN ('captured','partially_refunded') ORDER BY captured_at LIMIT 1`, [order.id])).rows[0];
    if (pay) refund = await requestRefund(q, { tenantId: a.tenantId, orderId: order.id, paymentId: pay.id, reason: reasonText, actorId: a.actorId, amountPaise: refundAmount });
  } else {
    await q.query(`UPDATE payments SET status = 'expired', updated_at = now() WHERE order_id = $1 AND status IN ('created','pending')`, [order.id]);
  }
  if (a.byCustomer && wasPaid) await audit(q, { tenantId: a.tenantId, action: 'order.cancelled_by_customer', entity: 'order', entityId: order.id, reason: reasonText, data: { refundPaise: refund?.amount_paise ?? 0, chargePaise: order.total_paise - (refund?.amount_paise ?? 0) } });
  if (!a.byCustomer) await audit(q, { tenantId: a.tenantId, actorId: a.actorId, action: 'order.cancelled', entity: 'order', entityId: order.id, reason: a.reason, data: { wasPaid, refundId: refund?.id ?? null }, correlationId: a.correlationId });
  return { order: updated, refund };
}

/** Kitchen/staff status change (preparing / ready / back to preparing). */
export async function kitchenUpdate(q: Q, a: { tenantId: string; branchId: string; orderId: string; to: OrderStatus; actorId: string }) {
  if (!['preparing', 'ready'].includes(a.to)) throw bad('validation', 'Kitchen can set preparing or ready');
  const order = (await q.query(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 AND branch_id = $3 FOR UPDATE`, [a.orderId, a.tenantId, a.branchId])).rows[0];
  if (!order) throw notFound('Order');
  const updated = await transition(q, order, a.to, { actorId: a.actorId, source: 'kitchen' });
  // Consumption policy: ingredients are consumed when preparation starts (or when skipped straight to ready).
  await consumeForOrder(q, order, a.actorId);
  return updated;
}

export async function noShowOverride(q: Q, a: { tenantId: string; orderId: string; actorId: string; reason: string; action: 'restore' | 'collected'; correlationId?: string }) {
  const order = (await q.query(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [a.orderId, a.tenantId])).rows[0];
  if (!order) throw notFound('Order');
  if (order.status !== 'no_show') throw conflict('not_no_show', 'Order is not marked no-show');
  await closeOfferForOverride(q, order.id); // refuses if the food was already re-sold
  const to =a.action === 'collected' ? 'collected' : 'ready';
  const updated = await transition(q, order, to, { actorId: a.actorId, source: 'no_show_override', reason: a.reason });
  if (to === 'collected') await q.query(`UPDATE pickup_credentials SET redeemed_at = now(), redeemed_by = $2 WHERE order_id = $1 AND revoked_at IS NULL AND redeemed_at IS NULL`, [order.id, a.actorId]);
  await q.query(`UPDATE no_show_records SET overridden_at = now(), override_reason = $2, override_by = $3 WHERE order_id = $1`, [order.id, a.reason, a.actorId]);
  await audit(q, { tenantId: a.tenantId, actorId: a.actorId, action: 'order.no_show_override', entity: 'order', entityId: order.id, reason: a.reason, data: { to }, correlationId: a.correlationId });
  return updated;
}

// ───────── Reads ─────────

export async function loadItems(q: Q, orderIds: string[]) {
  if (!orderIds.length) return new Map<string, any[]>();
  const rows = (await q.query(`SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY product_name`, [orderIds])).rows;
  const m = new Map<string, any[]>();
  for (const r of rows) m.set(r.order_id, [...(m.get(r.order_id) ?? []), r]);
  return m;
}
const itemView = (i: any) => ({ name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name), unitPricePaise: i.unit_price_paise, lineTotalPaise: i.line_total_paise });

/** Customer view — requires the order access key returned at creation (prevents IDOR). */
export async function customerOrderView(q: Q, pepper: string, orderId: string, key: string | undefined) {
  const o = (await q.query(`SELECT o.*, t.slug, t.name AS store_name, b.name AS branch_name, b.settings FROM orders o JOIN tenants t ON t.id = o.tenant_id JOIN branches b ON b.id = o.branch_id WHERE o.id = $1`, [orderId])).rows[0];
  if (!o || !key || !safeEqualHex(sha256(key), o.access_key_hash)) throw notFound('Order');
  const items = (await loadItems(q, [o.id])).get(o.id) ?? [];
  const pay = (await q.query(`SELECT status, gateway, amount_paise FROM payments WHERE order_id = $1 ORDER BY created_at DESC LIMIT 1`, [o.id])).rows[0];
  const refunds = (await q.query(`SELECT status, amount_paise, created_at FROM refunds WHERE order_id = $1 ORDER BY created_at`, [o.id])).rows;
  const hold = (await q.query(`SELECT expires_at FROM slot_reservations WHERE order_id = $1 AND status = 'held'`, [o.id])).rows[0];
  const showCreds = ['confirmed', 'preparing', 'ready', 'no_show'].includes(o.status);
  const cred = showCreds ? await activeCredentialFor(q, pepper, o.id) : null;
  return {
    id: o.id, orderNumber: o.order_number, status: o.status, channel: o.channel, store: { slug: o.slug, name: o.store_name, branch: o.branch_name },
    customerName: o.customer_name, pickupStart: o.pickup_start, pickupEnd: o.pickup_end, graceMinutes: branchSettings(o.settings).graceMinutes,
    items: items.map(itemView), subtotalPaise: o.subtotal_paise, taxPaise: o.tax_paise, feePaise: o.fee_paise, totalPaise: o.total_paise,
    payment: pay ? { status: pay.status, gateway: pay.gateway } : null, refunds: refunds.map((r) => ({ status: r.status, amountPaise: r.amount_paise })),
    holdExpiresAt: hold?.expires_at ?? null, createdAt: o.created_at,
    pickup: cred && !cred.redeemedAt ? { qr: cred.qr, otp: cred.otp } : null, collectedAt: o.collected_at,
    cancelReason: o.status === 'cancelled' ? o.cancel_reason : null, readyNowOffer: !!o.surplus_offer_id,
    cancel: ['confirmed', 'preparing', 'ready'].includes(o.status) ? cancelQuote(branchSettings(o.settings), o) : null,
    terms: orderTerms(branchSettings(o.settings)),
  };
}

/** Staff order list — contains PII only for roles that need it (cashier/manager/owner). */
export async function sellerOrders(q: Q, tenantId: string, branchId: string, opts: { statuses?: string[]; date?: { start: Date; end: Date }; limit?: number; includePhone: boolean }) {
  const params: unknown[] = [tenantId, branchId];
  let where = 'o.tenant_id = $1 AND o.branch_id = $2';
  if (opts.statuses?.length) { params.push(opts.statuses); where += ` AND o.status = ANY($${params.length}::text[])`; }
  if (opts.date) { params.push(opts.date.start.toISOString(), opts.date.end.toISOString()); where += ` AND o.pickup_start >= $${params.length - 1} AND o.pickup_start < $${params.length}`; }
  params.push(Math.min(opts.limit ?? 200, 500));
  const rows = (await q.query(
    `SELECT o.*, (SELECT status FROM payments p WHERE p.order_id = o.id ORDER BY p.created_at DESC LIMIT 1) AS payment_status,
            (SELECT status FROM refunds r WHERE r.order_id = o.id ORDER BY r.created_at DESC LIMIT 1) AS refund_status
       FROM orders o WHERE ${where} ORDER BY o.pickup_start, o.order_number LIMIT $${params.length}`, params)).rows;
  const items = await loadItems(q, rows.map((r) => r.id));
  return rows.map((o) => ({
    id: o.id, orderNumber: o.order_number, status: o.status, channel: o.channel,
    customerName: o.customer_name, customerPhone: opts.includePhone ? o.customer_phone : maskPhone(o.customer_phone),
    pickupStart: o.pickup_start, pickupEnd: o.pickup_end, totalPaise: o.total_paise, prepPoints: o.prep_points, notes: o.notes,
    paymentStatus: o.payment_status, refundStatus: o.refund_status, cancelReason: o.cancel_reason,
    createdAt: o.created_at, confirmedAt: o.confirmed_at, readyAt: o.ready_at, collectedAt: o.collected_at,
    items: (items.get(o.id) ?? []).map(itemView),
  }));
}

/** Kitchen view — no phone numbers, first name only (PDR §6.5). */
export async function kitchenOrders(q: Q, tenantId: string, branchId: string) {
  const rows = (await q.query(
    `SELECT * FROM orders WHERE tenant_id = $1 AND branch_id = $2 AND status IN ('confirmed','preparing','ready')
      ORDER BY pickup_start, confirmed_at`, [tenantId, branchId])).rows;
  const items = await loadItems(q, rows.map((r) => r.id));
  return rows.map((o) => ({
    id: o.id, orderNumber: o.order_number, status: o.status, channel: o.channel, name: firstName(o.customer_name), notes: o.notes,
    pickupStart: o.pickup_start, pickupEnd: o.pickup_end, confirmedAt: o.confirmed_at, preparingAt: o.preparing_at, readyAt: o.ready_at,
    prepPoints: o.prep_points,
    items: (items.get(o.id) ?? []).map((i) => ({ name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name) })),
  }));
}

export async function orderTimeline(q: Q, tenantId: string, orderId: string) {
  const o = (await q.query(`SELECT id FROM orders WHERE id = $1 AND tenant_id = $2`, [orderId, tenantId])).rows[0];
  if (!o) throw notFound('Order');
  const [history, payments, refunds] = await Promise.all([
    q.query(`SELECT h.from_status, h.to_status, h.source, h.reason, h.at, u.name AS actor FROM order_status_history h LEFT JOIN users u ON u.id = h.actor_id WHERE h.order_id = $1 ORDER BY h.at`, [orderId]),
    q.query(`SELECT id, gateway, gateway_order_id, gateway_payment_id, amount_paise, status, captured_at, created_at FROM payments WHERE order_id = $1 ORDER BY created_at`, [orderId]),
    q.query(`SELECT id, amount_paise, status, reason, gateway_refund_id, created_at FROM refunds WHERE order_id = $1 ORDER BY created_at`, [orderId]),
  ]);
  return { history: history.rows, payments: payments.rows, refunds: refunds.rows };
}

// ───────── Background jobs (repeat-safe: every step is a conditional update) ─────────

/** Release expired unpaid holds and mark their orders expired / payment_failed. */
export async function expireHolds(db: Db, now = new Date()) {
  const due = (await db.query(`SELECT order_id FROM slot_reservations WHERE status = 'held' AND expires_at < $1 ORDER BY expires_at LIMIT 200`, [now.toISOString()])).rows;
  let n = 0;
  for (const { order_id } of due) {
    await db.tx(async (q) => {
      const order = (await q.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [order_id])).rows[0];
      const held = (await q.query(`SELECT id FROM slot_reservations WHERE order_id = $1 AND status = 'held' AND expires_at < $2`, [order_id, now.toISOString()])).rows[0];
      if (!order || !held || order.status !== 'pending_payment') return;
      const failed = (await q.query(`SELECT 1 FROM payments WHERE order_id = $1 AND status = 'failed' LIMIT 1`, [order_id])).rows[0];
      await releaseReservation(q, order_id, 'expired');
      await transition(q, order, failed ? 'payment_failed' : 'expired', { source: 'hold_expiry_job' });
      await q.query(`UPDATE payments SET status = 'expired', updated_at = now() WHERE order_id = $1 AND status IN ('created','pending')`, [order_id]);
      await releaseOfferHold(q, order_id); // unpaid ready-now purchase → offer goes back on sale
      n++;
    });
  }
  await expireOffers(db);
  return n;
}

/** Classify paid, uncollected orders past pickup_end + grace as no-show. No refund, no stock reversal. */
export async function detectNoShows(db: Db, now = new Date()) {
  const due = (await db.query(
    `SELECT o.id FROM orders o JOIN branches b ON b.id = o.branch_id
      WHERE o.status IN ('confirmed','preparing','ready')
        AND o.pickup_end + make_interval(mins => COALESCE((b.settings->>'graceMinutes')::int, 15)) < $1
      LIMIT 200`, [now.toISOString()])).rows;
  let n = 0;
  for (const { id } of due) {
    await db.tx(async (q) => {
      const o = (await q.query(`SELECT * FROM orders WHERE id = $1 AND status IN ('confirmed','preparing','ready') FOR UPDATE`, [id])).rows[0];
      if (!o) return;
      await transition(q, o, 'no_show', { source: 'no_show_job' });
      await q.query(`INSERT INTO no_show_records(tenant_id, order_id) VALUES ($1,$2) ON CONFLICT (order_id) DO NOTHING`, [o.tenant_id, o.id]);
      // Terms: a not-collected order may be transferred to another customer at a discount (no refund).
      const branch = (await q.query(`SELECT * FROM branches WHERE id = $1`, [o.branch_id])).rows[0];
      if (branchSettings(branch?.settings).autoOfferNoShows && !o.surplus_offer_id) {
        await createOffer(q, { tenantId: o.tenant_id, branch, orderId: o.id, actorId: null, now });
      }
      n++;
    });
  }
  return n;
}
