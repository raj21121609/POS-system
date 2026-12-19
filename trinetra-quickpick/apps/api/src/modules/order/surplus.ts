// "Ready now" offers: re-selling a no-show order at a discount.
//
// Rules:
// * Only an order already classified no_show can be offered: automatically when the no-show job
//   marks it (setting autoOfferNoShows, on by default — it is in the customer terms), or by staff.
// * The original customer's order stays no_show: no refund, no stock change (the food was already made).
// * Other customers see the offer on the store page and decide whether to buy it.
// * An offer is sold at most once: buying it moves it available → held (atomic, row-locked);
//   a verified payment moves held → sold. An unpaid hold returns the offer to available.
// * The buyer's order is a normal order (same payment, QR/OTP pickup, no-show rules) that goes
//   straight to "ready" once paid. It uses no kitchen capacity and no ingredients.

import type { Q, Db } from '../../db/db.ts';
import { audit, emit } from '../audit/audit.ts';
import { issueCredential } from '../pickup/pickup.ts';
import { transition } from './state.ts';
import { nextOrderNumber, requestRefund } from './orders.ts';
import { branchSettings } from '../tenant/settings.ts';
import type { Branch } from '../scheduling/slots.ts';
import { HttpError, bad, conflict, notFound, phone, str, sha256, randomToken } from '../../lib/util.ts';

export async function createOffer(q: Q, a: { tenantId: string; branch: Branch; orderId: string; discountPct?: number; minutes?: number; actorId: string | null; correlationId?: string; now?: Date }) {
  const s = branchSettings(a.branch.settings);
  const pct = a.discountPct ?? s.surplusDiscountPct;
  const minutes = a.minutes ?? s.surplusOfferMinutes;
  if (!Number.isInteger(pct) || pct < 0 || pct > 90) throw bad('validation', 'Discount must be 0-90%');
  if (!Number.isInteger(minutes) || minutes < 10 || minutes > 720) throw bad('validation', 'Offer time must be 10-720 minutes');
  const src = (await q.query(`SELECT * FROM orders WHERE id = $1 AND tenant_id = $2 AND branch_id = $3 FOR UPDATE`, [a.orderId, a.tenantId, a.branch.id])).rows[0];
  if (!src) throw notFound('Order');
  if (src.status !== 'no_show') throw conflict('not_no_show', 'Only a no-show order can be offered to other customers');
  if (src.surplus_offer_id) throw conflict('already_resale', 'This order was itself bought from an offer');
  const existing = (await q.query(`SELECT id, status FROM surplus_offers WHERE source_order_id = $1 AND status IN ('available','held','sold')`, [src.id])).rows[0];
  if (existing) throw conflict('already_offered', `This order is already ${existing.status === 'sold' ? 'sold' : 'on offer'}`);
  const price = Math.max(100, Math.round((src.total_paise * (100 - pct)) / 100));
  const now = a.now ?? new Date();
  const offer = (await q.query(
    `INSERT INTO surplus_offers(tenant_id, branch_id, source_order_id, status, discount_pct, original_paise, price_paise, expires_at, created_by)
     VALUES ($1,$2,$3,'available',$4,$5,$6,$7,$8) RETURNING *`,
    [a.tenantId, a.branch.id, src.id, pct, src.total_paise, price, new Date(now.getTime() + minutes * 60_000).toISOString(), a.actorId])).rows[0];
  await audit(q, { tenantId: a.tenantId, actorId: a.actorId, action: 'surplus.offered', entity: 'order', entityId: src.id, data: { offerId: offer.id, discountPct: pct, pricePaise: price, minutes }, correlationId: a.correlationId });
  await emit(q, { tenantId: a.tenantId, branchId: a.branch.id, type: 'surplus.updated', payload: { offerId: offer.id, status: 'available' } });
  return offerRow(offer);
}

export async function withdrawOffer(q: Q, a: { tenantId: string; offerId: string; actorId: string; correlationId?: string }) {
  const o = (await q.query(`SELECT * FROM surplus_offers WHERE id = $1 AND tenant_id = $2 FOR UPDATE`, [a.offerId, a.tenantId])).rows[0];
  if (!o) throw notFound('Offer');
  if (o.status === 'held') throw conflict('offer_held', 'A customer is paying for this right now. Try again in a few minutes.');
  if (o.status !== 'available') throw conflict('offer_closed', `This offer is already ${o.status}`);
  await q.query(`UPDATE surplus_offers SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [o.id]);
  await audit(q, { tenantId: a.tenantId, actorId: a.actorId, action: 'surplus.withdrawn', entity: 'order', entityId: o.source_order_id, data: { offerId: o.id }, correlationId: a.correlationId });
  await emit(q, { tenantId: o.tenant_id, branchId: o.branch_id, type: 'surplus.updated', payload: { offerId: o.id, status: 'withdrawn' } });
  return { ok: true };
}

/** Called before a no-show override: withdraw an open offer, refuse if someone bought / is buying it. */
export async function closeOfferForOverride(q: Q, sourceOrderId: string) {
  const o = (await q.query(`SELECT * FROM surplus_offers WHERE source_order_id = $1 AND status IN ('available','held','sold') FOR UPDATE`, [sourceOrderId])).rows[0];
  if (!o) return;
  if (o.status !== 'available') throw conflict('already_resold', o.status === 'sold' ? 'This food was already sold to another customer' : 'Another customer is paying for this food right now');
  await q.query(`UPDATE surplus_offers SET status = 'withdrawn', updated_at = now() WHERE id = $1`, [o.id]);
  await emit(q, { tenantId: o.tenant_id, branchId: o.branch_id, type: 'surplus.updated', payload: { offerId: o.id, status: 'withdrawn' } });
}

async function offerItems(q: Q, sourceIds: string[]) {
  if (!sourceIds.length) return new Map<string, any[]>();
  const rows = (await q.query(`SELECT * FROM order_items WHERE order_id = ANY($1::uuid[]) ORDER BY product_name`, [sourceIds])).rows;
  const m = new Map<string, any[]>();
  for (const i of rows) m.set(i.order_id, [...(m.get(i.order_id) ?? []), { name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((x: any) => x.name) }]);
  return m;
}
const offerRow = (o: any, items?: any[]) => ({
  id: o.id, status: o.status, discountPct: o.discount_pct, originalPaise: o.original_paise, pricePaise: o.price_paise, expiresAt: o.expires_at,
  ...(items ? { items } : {}),
});

/** Public list for the store page: available, unexpired offers only. No customer data. */
export async function publicOffers(q: Q | Db, branchId: string, now = new Date()) {
  const rows = (await q.query(`SELECT * FROM surplus_offers WHERE branch_id = $1 AND status = 'available' AND expires_at > $2 ORDER BY expires_at`, [branchId, now.toISOString()])).rows;
  const items = await offerItems(q as Q, rows.map((r) => r.source_order_id));
  return rows.map((o) => offerRow(o, items.get(o.source_order_id) ?? []));
}

export async function sellerOffers(q: Q | Db, tenantId: string, branchId: string) {
  const rows = (await q.query(
    `SELECT s.*, src.order_number AS source_number, sold.order_number AS sold_number, sold.customer_name AS buyer_name
       FROM surplus_offers s JOIN orders src ON src.id = s.source_order_id LEFT JOIN orders sold ON sold.id = s.sold_order_id
      WHERE s.tenant_id = $1 AND s.branch_id = $2 AND s.created_at > now() - interval '2 days' ORDER BY s.created_at DESC LIMIT 100`, [tenantId, branchId])).rows;
  const items = await offerItems(q as Q, rows.map((r) => r.source_order_id));
  return rows.map((o) => ({ ...offerRow(o, items.get(o.source_order_id) ?? []), sourceOrderId: o.source_order_id, sourceNumber: o.source_number, soldNumber: o.sold_number, buyerName: o.buyer_name }));
}

/** A customer chooses to buy an offer: creates a pending_payment order and holds the offer. */
export async function buyOffer(q: Q, a: { tenant: { id: string; status: string }; branch: Branch; offerId: string; body: any; now?: Date }) {
  const s = branchSettings(a.branch.settings);
  if (a.tenant.status !== 'active') throw new HttpError(503, 'store_unavailable', 'This store is not taking orders');
  if (!s.acceptingOrders) throw new HttpError(503, 'store_paused', 'The store has paused new orders for now');
  const customerName = str(a.body?.customer?.name, 'customer.name', { min: 1, max: 60 });
  const customerPhone = phone(a.body?.customer?.phone, 'customer.phone');
  const now = a.now ?? new Date();
  const offer = (await q.query(`SELECT * FROM surplus_offers WHERE id = $1 AND tenant_id = $2 AND branch_id = $3 FOR UPDATE`, [a.offerId, a.tenant.id, a.branch.id])).rows[0];
  if (!offer) throw notFound('Offer');
  if (offer.status !== 'available' || new Date(offer.expires_at) <= now) throw conflict('offer_gone', 'Sorry, someone else just took this one');
  const src = (await q.query(`SELECT * FROM orders WHERE id = $1`, [offer.source_order_id])).rows[0];
  const srcItems = (await q.query(`SELECT * FROM order_items WHERE order_id = $1 ORDER BY id`, [src.id])).rows;

  // Price split: keep the source order's tax share; spread the discounted total over the lines.
  const total = offer.price_paise;
  const tax = src.total_paise ? Math.round((total * src.tax_paise) / src.total_paise) : 0;
  const ratio = total / src.total_paise;
  const accessKey = randomToken(24);
  const orderNumber = await nextOrderNumber(q, a.tenant.id);
  const order = (await q.query(
    `INSERT INTO orders(tenant_id, branch_id, order_number, channel, status, customer_name, customer_phone, access_key_hash,
                        slot_id, pickup_start, pickup_end, prep_points, subtotal_paise, tax_paise, fee_paise, total_paise, notes, surplus_offer_id)
     VALUES ($1,$2,$3,$4,'pending_payment',$5,$6,$7,$8,$9,$10,0,$11,$12,0,$13,$14,$15) RETURNING *`,
    [a.tenant.id, a.branch.id, orderNumber, 'online',customerName, customerPhone, sha256(accessKey), src.slot_id,
     now.toISOString(), offer.expires_at, total - tax, tax, total, `Ready-now offer (${offer.discount_pct}% off, from #${src.order_number})`, offer.id])).rows[0];
  let left = total;
  srcItems.forEach((i, idx) => {
    const line = idx === srcItems.length - 1 ? left : Math.round(i.line_total_paise * ratio);
    left -= line;
    i._line = line;
  });
  for (const i of srcItems) {
    await q.query(
      `INSERT INTO order_items(tenant_id, order_id, product_id, variant_id, sku, product_name, variant_name, is_veg, addons, qty,
                               unit_price_paise, line_total_paise, tax_paise, prep_points, recipe_version_id)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,0,$14)`,
      [a.tenant.id, order.id, i.product_id, i.variant_id, i.sku, i.product_name, i.variant_name, i.is_veg, JSON.stringify(i.addons), i.qty,
       Math.round(i._line / i.qty), i._line, src.total_paise ? Math.round((i._line * src.tax_paise) / src.total_paise) : 0, i.recipe_version_id]);
  }
  // Zero-capacity reservation: reuses the normal hold → commit / expire machinery.
  const holdUntil = new Date(now.getTime() + s.holdMinutes * 60_000);
  await q.query(
    `INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at)
     VALUES ($1,$2,$3,$4,0,0,'held',$5)`, [a.tenant.id, a.branch.id, src.slot_id, order.id, holdUntil.toISOString()]);
  await q.query(`UPDATE surplus_offers SET status = 'held', held_order_id = $2, updated_at = now() WHERE id = $1`, [offer.id, order.id]);
  await q.query(`INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, source) VALUES ($1,$2,'draft','pending_payment','surplus_offer')`, [a.tenant.id, order.id]);
  await emit(q, { tenantId: a.tenant.id, branchId: a.branch.id, type: 'surplus.updated', payload: { offerId: offer.id, status: 'held' } });
  await emit(q, { tenantId: a.tenant.id, branchId: a.branch.id, orderId: order.id, type: 'order.created', payload: { orderId: order.id, orderNumber, status: 'pending_payment' } });
  return {
    orderId: order.id as string, orderNumber, accessKey, status: 'pending_payment', pickupStart: order.pickup_start, pickupEnd: order.pickup_end,
    holdExpiresAt: holdUntil.toISOString(), quote: { totalPaise: total, subtotalPaise: total - tax, taxPaise: tax, feePaise: 0 },
  };
}

/** Return a held offer to sale (or expire it) when the buyer's order did not get paid. */
export async function releaseOfferHold(q: Q, orderId: string) {
  const o = (await q.query(
    `UPDATE surplus_offers SET status = CASE WHEN expires_at > now() THEN 'available' ELSE 'expired' END, held_order_id = NULL, updated_at = now()
      WHERE held_order_id = $1 AND status = 'held' RETURNING *`, [orderId])).rows[0];
  if (o) await emit(q, { tenantId: o.tenant_id, branchId: o.branch_id, type: 'surplus.updated', payload: { offerId: o.id, status: o.status } });
}

/**
 * Verified payment for an order bought from an offer (called from confirmAfterPayment with the
 * order row locked). Confirms and moves straight to ready — the food already exists.
 */
export async function confirmSurplusPurchase(q: Q, pepper: string, order: any, paymentId: string) {
  const offer = (await q.query(`SELECT * FROM surplus_offers WHERE id = $1 FOR UPDATE`, [order.surplus_offer_id])).rows[0];
  const heldByMe = offer?.status === 'held' && offer.held_order_id === order.id;
  const stillFree = offer?.status === 'available' && new Date(offer.expires_at) > new Date();
  if (!heldByMe && !stillFree) {
    // Hold lapsed and the food went to someone else (or expired): refund, never drop funds.
    if (!['cancelled'].includes(order.status)) await transition(q, order, 'cancelled', { source: 'late_payment', reason: 'Offer no longer available when payment arrived', extra: { cancel_reason: 'offer_gone' } });
    await requestRefund(q, { tenantId: order.tenant_id, orderId: order.id, paymentId, reason: 'surplus_offer_gone' });
    return { outcome: 'refund_initiated' as const };
  }
  const r = await q.query(`UPDATE slot_reservations SET status = 'committed', updated_at = now() WHERE order_id = $1 AND status = 'held' RETURNING id`, [order.id]);
  if (!r.rows[0]) {
    await q.query(`INSERT INTO slot_reservations(tenant_id, branch_id, slot_id, order_id, prep_points, pickups, status, expires_at) VALUES ($1,$2,$3,$4,0,0,'committed',now())`,
      [order.tenant_id, order.branch_id, order.slot_id, order.id]);
  }
  await q.query(`UPDATE surplus_offers SET status = 'sold', held_order_id = NULL, sold_order_id = $2, updated_at = now() WHERE id = $1`, [offer.id, order.id]);
  const confirmed = await transition(q, order, 'confirmed', { source: heldByMe ? 'payment' : 'late_payment' });
  await issueCredential(q, pepper, confirmed, order.settings);
  await transition(q, confirmed, 'ready', { source: 'surplus_offer', reason: 'Already prepared (ready-now offer)' });
  await audit(q, { tenantId: order.tenant_id, action: 'surplus.sold', entity: 'order', entityId: offer.source_order_id, data: { offerId: offer.id, buyerOrderId: order.id, pricePaise: offer.price_paise } });
  await emit(q, { tenantId: order.tenant_id, branchId: order.branch_id, type: 'surplus.updated', payload: { offerId: offer.id, status: 'sold' } });
  await emit(q, { tenantId: order.tenant_id, branchId: order.branch_id, orderId: order.id, type: 'payment.confirmed', payload: { orderId: order.id, orderNumber: order.order_number, status: 'ready' } });
  return { outcome: 'confirmed' as const };
}

/** Job: close offers whose freshness window has passed. */
export async function expireOffers(db: Db) {
  const rows = (await db.query(`UPDATE surplus_offers SET status = 'expired', updated_at = now() WHERE status = 'available' AND expires_at < now() RETURNING tenant_id, branch_id, id`)).rows;
  for (const o of rows) await db.query(`INSERT INTO outbox_events(tenant_id, branch_id, type, payload) VALUES ($1,$2,'surplus.updated',$3)`, [o.tenant_id, o.branch_id, JSON.stringify({ offerId: o.id, status: 'expired' })]);
  return rows.length;
}
