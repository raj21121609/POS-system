// Kitchen reject + sold out, and the owner/manager menu editor with item offers.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestCtx } from './helpers.ts';

let t: TestCtx;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

const statusOf = async (id: string) => (await t.app.db.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status;

test('kitchen can reject an order: cancelled, automatic refund, items marked sold out, customer told why', async () => {
  const paid = await t.placePaidOrder();
  const kitchen = await t.loginAs(t.users.kitchen);
  const cashier = await t.loginAs(t.users.cashier);
  const veg = t.product('VEG-STM');
  assert.equal((await t.call('POST', `/api/v1/seller/orders/${paid.orderId}/reject`, { reason: 'Sold out' }, cashier)).status, 403, 'cashier cannot reject');
  assert.equal((await t.call('POST', `/api/v1/seller/orders/${paid.orderId}/reject`, {}, kitchen)).status, 400, 'reason required');

  const r = await t.call('POST', `/api/v1/seller/orders/${paid.orderId}/reject`, { reason: 'Item sold out', soldOutProductIds: [veg.id] }, kitchen);
  assert.equal(r.status, 201);
  assert.equal(r.body.status, 'cancelled');
  assert.equal(r.body.refund.amountPaise, paid.view.totalPaise);
  assert.deepEqual(r.body.soldOut, [veg.name]);
  assert.equal(await statusOf(paid.orderId), 'cancelled');

  const view = await t.call('GET', `/api/v1/orders/${paid.orderId}`, undefined, { 'x-order-key': paid.accessKey });
  assert.match(view.body.cancelReason, /Rejected by the stall: Item sold out/);
  // Sold out → new orders for that item are refused.
  const again = await t.placeOrder();
  assert.equal(again.status, 409);
  assert.equal(again.body.error.code, 'sold_out');
  // Kitchen can put it back in stock at any time; cannot change price.
  assert.equal((await t.call('PATCH', `/api/v1/seller/products/${veg.id}`, { available: true }, kitchen)).status, 200);
  assert.equal((await t.call('PATCH', `/api/v1/seller/products/${veg.id}`, { pricePaise: 1 }, kitchen)).status, 403);
  assert.equal((await t.placeOrder()).status, 201);
  // Ready / collected orders cannot be rejected.
  const p2 = await t.placePaidOrder();
  await t.call('PATCH', `/api/v1/seller/orders/${p2.orderId}/status`, { status: 'ready' }, kitchen);
  assert.equal((await t.call('POST', `/api/v1/seller/orders/${p2.orderId}/reject`, { reason: 'Too late' }, kitchen)).status, 409);
});

test('manager adds a new item with sizes/add-ons; it is orderable and priced by the server', async () => {
  const manager = await t.loginAs(t.users.manager);
  const kitchen = await t.loginAs(t.users.kitchen);
  assert.equal((await t.call('POST', '/api/v1/seller/products', { name: 'X', pricePaise: 100 }, kitchen)).status, 403, 'kitchen cannot edit the menu');
  const created = await t.call('POST', '/api/v1/seller/products', {
    name: 'Tandoori Momos', pricePaise: 12000, isVeg: false, newCategory: 'Tandoor', prepPoints: 3,
    variants: [{ name: '6 pcs', priceDeltaPaise: 0 }, { name: '10 pcs', priceDeltaPaise: 6000 }], addons: [{ name: 'Extra chutney', pricePaise: 1000 }],
  }, manager);
  assert.equal(created.status, 201);
  const menu = (await t.call('GET', '/api/v1/stores/virar-momos/menu')).body;
  const p = menu.products.find((x: any) => x.id === created.body.id);
  assert.equal(p.name, 'Tandoori Momos');
  assert.equal(p.variants.length, 2);
  assert.ok(menu.categories.some((c: any) => c.name === 'Tandoor' && c.id === p.categoryId));
  const q = await t.call('POST', '/api/v1/orders/quote', { store: 'virar-momos', items: [{ productId: p.id, variantId: p.variants[1].id, addonIds: [p.addons[0].id], qty: 1 }] });
  assert.equal(q.body.subtotalPaise, 12000 + 6000 + 1000);

  // Remove from menu: hidden from customers, old orders unaffected.
  assert.equal((await t.call('POST', `/api/v1/seller/products/${p.id}/archive`, {}, manager)).status, 201);
  assert.ok(!(await t.call('GET', '/api/v1/stores/virar-momos/menu')).body.products.some((x: any) => x.id === p.id));
});

test('item offer (% off) is applied by the server to item price but not add-ons, and can end', async () => {
  const owner = await t.loginAs(t.users.owner);
  const veg = t.product('VEG-STM');
  const off = await t.call('PATCH', `/api/v1/seller/products/${veg.id}`, { offerPct: 20, offerLabel: 'Happy hour' }, owner);
  assert.equal(off.status, 200);
  const menuP = (await t.call('GET', '/api/v1/stores/virar-momos/menu')).body.products.find((x: any) => x.id === veg.id);
  assert.equal(menuP.offerPct, 20);
  assert.equal(menuP.offerLabel, 'Happy hour');
  // 10 pcs = 7000 + 4000 = 11000 → 20% off = 8800; add-on 1000 full price.
  const q = await t.call('POST', '/api/v1/orders/quote', { store: 'virar-momos', items: [{ productId: veg.id, variantId: veg.variants[1].id, addonIds: [veg.addons[0].id], qty: 2 }] });
  assert.equal(q.body.subtotalPaise, (8800 + 1000) * 2);
  // Ended offer → normal price again.
  await t.call('PATCH', `/api/v1/seller/products/${veg.id}`, { offerEndsAt: new Date(Date.now() - 60_000).toISOString() }, owner);
  const q2 = await t.call('POST', '/api/v1/orders/quote', { store: 'virar-momos', items: [{ productId: veg.id, variantId: veg.variants[1].id, qty: 1 }] });
  assert.equal(q2.body.subtotalPaise, 11000);
  const audit = (await t.app.db.query(`SELECT COUNT(*)::int AS n FROM audit_logs WHERE entity_id = $1 AND action = 'product.updated'`, [veg.id])).rows[0].n;
  assert.ok(audit >= 2, 'menu changes are audited');
  await t.call('PATCH', `/api/v1/seller/products/${veg.id}`, { offerPct: 0, offerEndsAt: null }, owner);
});
