// "Ready now" offers: a no-show order re-sold to another customer at a discount.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestCtx } from './helpers.ts';
import { expireHolds, detectNoShows } from '../apps/api/src/modules/order/orders.ts';

let t: TestCtx;
before(async () => {
  t = await startTestApp();
  // These tests cover the manual (staff-offered) path; the automatic path is in deals-cancel.test.ts.
  await t.app.db.query(`UPDATE branches SET settings = settings || '{"autoOfferNoShows": false}'::jsonb`);
});
after(async () => { await t.close(); });

const statusOf = async (id: string) => (await t.app.db.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status;

async function noShowOrder() {
  const paid = await t.placePaidOrder();
  await t.app.db.query(`UPDATE orders SET pickup_start = now() - interval '2 hours', pickup_end = now() - interval '1 hour' WHERE id = $1`, [paid.orderId]);
  await detectNoShows(t.app.db);
  assert.equal(await statusOf(paid.orderId), 'no_show');
  return paid;
}
const buyer = (n: number) => ({ name: `Buyer ${n}`, phone: `98765000${String(n).padStart(2, '0')}` });

test('seller offers a no-show at a discount; exactly one customer can buy it; it goes straight to ready', async () => {
  const src = await noShowOrder();
  const manager = await t.loginAs(t.users.manager);

  // Only no-show orders can be offered.
  const fresh = await t.placePaidOrder();
  const notNoShow = await t.call('POST', `/api/v1/seller/orders/${fresh.orderId}/offer`, { discountPct: 30 }, manager);
  assert.equal(notNoShow.status, 409);

  const offer = await t.call('POST', `/api/v1/seller/orders/${src.orderId}/offer`, { discountPct: 30, minutes: 60 }, manager);
  assert.equal(offer.status, 201);
  assert.equal(offer.body.pricePaise, Math.round(src.view.totalPaise * 0.7));
  const again = await t.call('POST', `/api/v1/seller/orders/${src.orderId}/offer`, { discountPct: 50 }, manager);
  assert.equal(again.status, 409, 'one live offer per no-show order');

  // Public list shows items and price but nothing about the original customer.
  const pub = await t.call('GET', '/api/v1/stores/virar-momos/offers');
  const listed = pub.body.offers.find((o: any) => o.id === offer.body.id);
  assert.ok(listed);
  assert.ok(!JSON.stringify(pub.body).includes(t.customer.phone));
  assert.ok(!JSON.stringify(pub.body).includes(t.customer.name));

  // Two customers tap "Buy" at the same moment: exactly one gets it.
  const tries = await Promise.all([1, 2, 3].map((n) => t.call('POST', `/api/v1/offers/${offer.body.id}/buy`, { store: 'virar-momos', customer: buyer(n) })));
  const won = tries.filter((r) => r.status === 201);
  assert.equal(won.length, 1);
  assert.ok(tries.filter((r) => r.status === 409).every((r) => r.body.error.code === 'offer_gone'));
  const b = won[0].body;
  assert.equal(b.quote.totalPaise, offer.body.pricePaise);
  assert.equal((await t.call('GET', '/api/v1/stores/virar-momos/offers')).body.offers.some((o: any) => o.id === offer.body.id), false, 'held offer is hidden');

  // Pay → confirmed and immediately ready, with a pickup code. No kitchen capacity or ingredients used.
  const p = await t.startPayment(b.orderId, b.accessKey);
  assert.equal(p.body.checkout.amountPaise ?? offer.body.pricePaise, offer.body.pricePaise);
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(b.orderId), 'ready');
  const view = await t.call('GET', `/api/v1/orders/${b.orderId}`, undefined, { 'x-order-key': b.accessKey });
  assert.ok(view.body.pickup?.otp, 'buyer gets a pickup OTP');
  assert.equal((await t.app.db.query(`SELECT COUNT(*)::int AS n FROM stock_movements WHERE ref_id = $1`, [b.orderId])).rows[0].n, 0);
  assert.equal((await t.app.db.query(`SELECT status FROM surplus_offers WHERE id = $1`, [offer.body.id])).rows[0].status, 'sold');

  // The original customer's order stays no-show and is not refunded; it can no longer be restored.
  assert.equal(await statusOf(src.orderId), 'no_show');
  assert.equal((await t.app.db.query(`SELECT COUNT(*)::int AS n FROM refunds WHERE order_id = $1`, [src.orderId])).rows[0].n, 0);
  const restore = await t.call('POST', `/api/v1/seller/orders/${src.orderId}/no-show-override`, { action: 'restore', reason: 'Customer turned up late' }, manager);
  assert.equal(restore.status, 409);
  assert.equal(restore.body.error.code, 'already_resold');

  // Seller list shows who bought it.
  const list = await t.call('GET', '/api/v1/seller/offers', undefined, manager);
  const row = list.body.offers.find((o: any) => o.id === offer.body.id);
  assert.equal(row.status, 'sold');
  assert.equal(row.soldNumber, b.orderNumber);
});

test('unpaid purchase hold returns the offer to sale; a late payment after someone else bought it is refunded', async () => {
  const src = await noShowOrder();
  const owner = await t.loginAs(t.users.owner);
  const offer = (await t.call('POST', `/api/v1/seller/orders/${src.orderId}/offer`, {}, owner)).body;
  assert.equal(offer.discountPct, 30, 'uses the default discount');

  const first = (await t.call('POST', `/api/v1/offers/${offer.id}/buy`, { store: 'virar-momos', customer: buyer(10) })).body;
  const firstPay = await t.startPayment(first.orderId, first.accessKey);
  await t.app.db.query(`UPDATE slot_reservations SET expires_at = now() - interval '1 minute' WHERE order_id = $1`, [first.orderId]);
  await expireHolds(t.app.db);
  assert.equal(await statusOf(first.orderId), 'expired');
  assert.equal((await t.app.db.query(`SELECT status FROM surplus_offers WHERE id = $1`, [offer.id])).rows[0].status, 'available');

  const second = (await t.call('POST', `/api/v1/offers/${offer.id}/buy`, { store: 'virar-momos', customer: buyer(11) })).body;
  const secondPay = await t.startPayment(second.orderId, second.accessKey);
  await t.mock.pay(secondPay.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(second.orderId), 'ready');

  // First customer's payment finally arrives: food is gone → cancelled + refund, never dropped.
  await t.mock.pay(firstPay.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(first.orderId), 'cancelled');
  assert.equal((await t.app.db.query(`SELECT status FROM payments WHERE order_id = $1`, [first.orderId])).rows[0].status, 'refund_pending');
});

test('seller can withdraw an open offer; kitchen staff cannot create offers', async () => {
  const src = await noShowOrder();
  const kitchen = await t.loginAs(t.users.kitchen);
  assert.equal((await t.call('POST', `/api/v1/seller/orders/${src.orderId}/offer`, {}, kitchen)).status, 403);
  const manager = await t.loginAs(t.users.manager);
  const offer = (await t.call('POST', `/api/v1/seller/orders/${src.orderId}/offer`, { discountPct: 20 }, manager)).body;
  const w = await t.call('POST', `/api/v1/seller/offers/${offer.id}/withdraw`, {}, manager);
  assert.equal(w.status, 201);
  const buy = await t.call('POST', `/api/v1/offers/${offer.id}/buy`, { store: 'virar-momos', customer: buyer(20) });
  assert.equal(buy.status, 409);
  // After withdrawing, the no-show can still be restored for the original customer.
  const restore = await t.call('POST', `/api/v1/seller/orders/${src.orderId}/no-show-override`, { action: 'restore', reason: 'Customer came after all' }, manager);
  assert.equal(restore.body.status, 'ready');
});
