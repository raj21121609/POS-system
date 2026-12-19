// Customer terms: not-collected pre-orders become discounted deals (no refund);
// paid pre-orders can be cancelled only until 3 h before pickup, with a 75% refund.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestCtx } from './helpers.ts';
import { detectNoShows } from '../apps/api/src/modules/order/orders.ts';
import { processRefunds } from '../apps/api/src/modules/payment/payments.ts';

let t: TestCtx;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

const statusOf = async (id: string) => (await t.app.db.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status;
const view = async (o: { orderId: string; accessKey: string }) => (await t.call('GET', `/api/v1/orders/${o.orderId}`, undefined, { 'x-order-key': o.accessKey })).body;
const cancel = (o: { orderId: string; accessKey: string }) => t.call('POST', `/api/v1/orders/${o.orderId}/cancel`, undefined, { 'x-order-key': o.accessKey });
const movePickup = (id: string, hoursFromNow: number) =>
  t.app.db.query(`UPDATE orders SET pickup_start = now() + make_interval(mins => $2), pickup_end = now() + make_interval(mins => $2 + 15) WHERE id = $1`, [id, Math.round(hoursFromNow * 60)]);

test('store page and order page carry the terms', async () => {
  const info = (await t.call('GET', '/api/v1/stores/virar-momos')).body;
  const all = info.terms.join(' ');
  assert.match(all, /not collect it in time/);
  assert.match(all, /another customer at a discounted price/);
  assert.match(all, /not refunded/);
  assert.match(all, /3 hours before/);
  assert.match(all, /75%/);
  assert.match(all, /25% is kept as a cancellation charge/);
  assert.equal(info.cancelCutoffHours, 3);
  assert.equal(info.cancelRefundPct, 75);
});

test('paid pre-order: cancel more than 3 h ahead → 75% refund, 25% charge; slot capacity returned', async () => {
  const o = await t.placePaidOrder({ items: [t.vegLine(4)] });
  await movePickup(o.orderId, 5);
  const before = await view(o);
  assert.equal(before.cancel.allowed, true);
  assert.equal(before.cancel.refundPaise, Math.round(before.totalPaise * 0.75));
  assert.equal(before.cancel.chargePaise, before.totalPaise - before.cancel.refundPaise);

  const slot = (await t.app.db.query(`SELECT slot_id FROM orders WHERE id = $1`, [o.orderId])).rows[0].slot_id;
  const usedBefore = (await t.app.db.query(`SELECT used_prep_points FROM time_slots WHERE id = $1`, [slot])).rows[0].used_prep_points;

  const r = await cancel(o);
  assert.equal(r.status, 201, JSON.stringify(r.body));
  assert.equal(r.body.refundPaise, before.cancel.refundPaise);
  assert.equal(r.body.chargePaise, before.cancel.chargePaise);
  assert.equal(await statusOf(o.orderId), 'cancelled');

  const refunds = (await t.app.db.query(`SELECT amount_paise FROM refunds WHERE order_id = $1`, [o.orderId])).rows;
  assert.deepEqual(refunds.map((x) => x.amount_paise), [before.cancel.refundPaise], 'only 75% is refunded');
  await processRefunds({ db: t.app.db, gateway: t.app.gateway } as any);
  const pay = (await t.app.db.query(`SELECT status FROM payments WHERE order_id = $1`, [o.orderId])).rows[0];
  assert.equal(pay.status, 'partially_refunded');
  const usedAfter = (await t.app.db.query(`SELECT used_prep_points FROM time_slots WHERE id = $1`, [slot])).rows[0].used_prep_points;
  assert.equal(usedAfter, usedBefore - 4, 'plates go back to the slot');

  const after = await view(o);
  assert.match(after.cancelReason, /75% refunded/);
  assert.match(after.cancelReason, /cancellation charge/);
  const audit = (await t.app.db.query(`SELECT data FROM audit_logs WHERE entity_id = $1 AND action = 'order.cancelled_by_customer'`, [o.orderId])).rows[0];
  assert.equal(audit.data.chargePaise, before.cancel.chargePaise);

  assert.equal((await cancel(o)).status, 409, 'cannot cancel twice');
});

test('cancel within 3 h of pickup, or once cooking started, is refused', async () => {
  const late = await t.placePaidOrder();
  await movePickup(late.orderId, 2);
  assert.equal((await view(late)).cancel.allowed, false);
  const r = await cancel(late);
  assert.equal(r.status, 409);
  assert.match(r.body.error.message, /3 hours before/);
  assert.equal(await statusOf(late.orderId), 'confirmed');

  const cooking = await t.placePaidOrder();
  await movePickup(cooking.orderId, 6);
  const kitchen = await t.loginAs(t.users.kitchen);
  await t.call('PATCH', `/api/v1/seller/orders/${cooking.orderId}/status`, { status: 'preparing' }, kitchen);
  assert.equal((await view(cooking)).cancel.allowed, false);
  assert.equal((await cancel(cooking)).status, 409);
  assert.equal(await statusOf(cooking.orderId), 'preparing');

  // Unpaid orders can still be cancelled for free.
  const unpaid = await t.placeOrder();
  assert.equal((await t.call('POST', `/api/v1/orders/${unpaid.body.orderId}/cancel`, undefined, { 'x-order-key': unpaid.body.accessKey })).status, 201);
});

test('not collected in time → automatically on sale at a discount, no refund; staff can sell it at the counter', async () => {
  const src = await t.placePaidOrder();
  await t.app.db.query(`UPDATE orders SET pickup_start = now() - interval '2 hours', pickup_end = now() - interval '1 hour' WHERE id = $1`, [src.orderId]);
  await detectNoShows(t.app.db);
  assert.equal(await statusOf(src.orderId), 'no_show');
  assert.equal((await t.app.db.query(`SELECT count(*)::int AS n FROM refunds WHERE order_id = $1`, [src.orderId])).rows[0].n, 0, 'no refund for a no-show');

  // On the customer deals list automatically, at the default 30% off.
  const pub = (await t.call('GET', '/api/v1/stores/virar-momos/offers')).body.offers;
  const deal = pub.find((x: any) => x.originalPaise === src.view.totalPaise);
  assert.ok(deal, 'auto-offered');
  assert.equal(deal.discountPct, 30);
  assert.equal(deal.pricePaise, Math.round(src.view.totalPaise * 0.7));
  // The no-show customer sees why.
  assert.equal((await view(src)).cancel, null);

  // Kitchen can't sell; cashier can grab it for a walk-in at the counter.
  const kitchen = await t.loginAs(t.users.kitchen);
  assert.equal((await t.call('POST', `/api/v1/seller/offers/${deal.id}/sell`, {}, kitchen)).status, 403);
  const cashier = await t.loginAs(t.users.cashier);
  const sold = await t.call('POST', `/api/v1/seller/offers/${deal.id}/sell`, { customer: { name: 'Counter buyer' } }, cashier);
  assert.equal(sold.status, 201, JSON.stringify(sold.body));
  assert.equal(sold.body.deal, true);
  assert.ok(sold.body.payQrSvg.includes('<svg'));
  // While the counter customer pays, nobody online can take it.
  assert.equal((await t.call('POST', `/api/v1/offers/${deal.id}/buy`, { store: 'virar-momos', customer: { name: 'Late', phone: '9876500077' } })).status, 409);
  await t.mock.pay(sold.body.payment.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(sold.body.orderId), 'ready');
  const ch = (await t.app.db.query(`SELECT channel FROM orders WHERE id = $1`, [sold.body.orderId])).rows[0].channel;
  assert.equal(ch, 'walkin_pos');
  const offers = (await t.call('GET', '/api/v1/seller/offers', undefined, cashier)).body.offers;
  assert.equal(offers.find((x: any) => x.id === deal.id).status, 'sold');
  // A deal itself cannot be cancelled online.
  assert.equal((await t.call('POST', `/api/v1/orders/${sold.body.orderId}/cancel`, undefined, { 'x-order-key': sold.body.accessKey })).status, 409);
});

test('owner can change the cancellation rules; terms follow', async () => {
  const owner = await t.loginAs(t.users.owner);
  const r = await t.call('PATCH', '/api/v1/seller/settings', { cancelCutoffHours: 6, cancelRefundPct: 50, autoOfferNoShows: false }, owner);
  assert.equal(r.status, 200, JSON.stringify(r.body));
  const info = (await t.call('GET', '/api/v1/stores/virar-momos')).body;
  assert.match(info.terms.join(' '), /6 hours before/);
  assert.match(info.terms.join(' '), /50% of the amount back/);
  assert.equal((await t.call('PATCH', '/api/v1/seller/settings', { cancelRefundPct: 120 }, owner)).status, 400);
  await t.call('PATCH', '/api/v1/seller/settings', { cancelCutoffHours: 3, cancelRefundPct: 75, autoOfferNoShows: true }, owner);
});
