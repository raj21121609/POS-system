// PDR §10 MVP acceptance criteria + TDR §17 security/reliability cases, run end-to-end
// over HTTP against a real (embedded) PostgreSQL.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startTestApp, type TestCtx } from './helpers.ts';
import { expireHolds, detectNoShows } from '../apps/api/src/modules/order/orders.ts';
import { processRefunds } from '../apps/api/src/modules/payment/payments.ts';

let t: TestCtx;
before(async () => { t = await startTestApp(); });
after(async () => { await t.close(); });

const statusOf = async (id: string) => (await t.app.db.query(`SELECT status FROM orders WHERE id = $1`, [id])).rows[0].status;

test('customer can browse the menu and get a server-calculated quote (client prices ignored)', async () => {
  const store = await t.call('GET', '/api/v1/stores/virar-momos');
  assert.equal(store.status, 200);
  assert.equal(store.body.name, 'Momo Corner · Virar (Pilot)');
  const p = t.product('VEG-STM');
  const q = await t.call('POST', '/api/v1/orders/quote', {
    store: 'virar-momos',
    items: [{ productId: p.id, variantId: p.variants[1].id, addonIds: [p.addons[0].id], qty: 2, pricePaise: 1 }],
    totalPaise: 1,
  });
  assert.equal(q.status, 201);
  // (7000 + 4000 + 1000) × 2 = 24000; tax 5% = 1200
  assert.equal(q.body.subtotalPaise, 24000);
  assert.equal(q.body.taxPaise, 1200);
  assert.equal(q.body.totalPaise, 25200);
  assert.equal(q.body.prepPoints, 2); // 2 plates (a 10-pc plate is still one plate)
});

test('variant is required when a product has options; unknown products rejected', async () => {
  const p = t.product('VEG-STM');
  const r = await t.call('POST', '/api/v1/orders/quote', { store: 'virar-momos', items: [{ productId: p.id, qty: 1 }] });
  assert.equal(r.status, 400);
  assert.equal(r.body.error.code, 'variant_required');
  const other = t.product('ICE-TEA');
  const bad = await t.call('POST', '/api/v1/orders/quote', { store: 'demo-chaat', items: [{ productId: other.id, qty: 1 }] });
  assert.equal(bad.status, 400, 'a product from another tenant must not be orderable');
});

test('order is created pending_payment with a capacity hold; not confirmed without payment', async () => {
  const o = await t.placeOrder();
  assert.equal(o.status, 201);
  assert.equal(o.body.status, 'pending_payment');
  const hold = (await t.app.db.query(`SELECT status FROM slot_reservations WHERE order_id = $1`, [o.body.orderId])).rows[0];
  assert.equal(hold.status, 'held');
  const view = await t.call('GET', `/api/v1/orders/${o.body.orderId}`, undefined, { 'x-order-key': o.body.accessKey });
  assert.equal(view.body.status, 'pending_payment');
  assert.equal(view.body.pickup, null, 'no QR/OTP before payment');
});

test('same Idempotency-Key returns the same order; reuse with a different body is rejected', async () => {
  const h = { 'idempotency-key': 'idem-test-0001' };
  const a = await t.placeOrder({}, h);
  const b = await t.placeOrder({}, h);
  assert.equal(a.body.orderId, b.body.orderId);
  assert.equal(b.body.idempotentReplay, true);
  const c = await t.placeOrder({ items: [t.vegLine(2)] }, h);
  assert.equal(c.status, 422);
});

test('concurrent bookings can never exceed slot capacity', async () => {
  const slots = (await t.call('GET', '/api/v1/stores/virar-momos/slots?points=4')).body.slots;
  const slot = slots[slots.length - 1];
  await t.app.db.query(`UPDATE time_slots SET max_pickups = 5, max_prep_points = 100 WHERE id = $1`, [slot.id]);
  const results = await Promise.all(Array.from({ length: 20 }, () => t.placeOrder({ slot: slot.id })));
  const ok = results.filter((r) => r.status === 201).length;
  const full = results.filter((r) => r.status === 409 && r.body.error.code === 'slot_full').length;
  assert.equal(ok, 5);
  assert.equal(full, 15);
  const s = (await t.app.db.query(`SELECT used_pickups FROM time_slots WHERE id = $1`, [slot.id])).rows[0];
  assert.equal(s.used_pickups, 5);
  // The plates limit is enforced too: room for 3 more plates → 4 plates refused, 3 accepted; drinks count 0.
  await t.app.db.query(`UPDATE time_slots SET max_pickups = 100, max_prep_points = used_prep_points + 3 WHERE id = $1`, [slot.id]);
  assert.equal((await t.placeOrder({ slot: slot.id, items: [t.vegLine(4)] })).status, 409);
  const tea = t.product('ICE-TEA');
  assert.equal((await t.placeOrder({ slot: slot.id, items: [t.vegLine(3), { productId: tea.id, qty: 5 }] })).status, 201);
  assert.equal((await t.app.db.query(`SELECT used_prep_points, max_prep_points FROM time_slots WHERE id = $1`, [slot.id])).rows[0].used_prep_points,
    (await t.app.db.query(`SELECT max_prep_points FROM time_slots WHERE id = $1`, [slot.id])).rows[0].max_prep_points);
  // And the database itself refuses over-capacity writes.
  await assert.rejects(t.app.db.query(`UPDATE time_slots SET used_prep_points = max_prep_points + 1 WHERE id = $1`, [slot.id]));
});

test('webhook with a bad signature is rejected; a valid one confirms; duplicates are ignored', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  assert.equal(p.status, 201);
  const gw = p.body.checkout.gatewayOrderId;
  const { raw, headers } = await t.mock.pay(gw, 'success', { deliver: false });

  const forged = await t.call('POST', '/api/v1/payments/webhook', raw.toString(), { ...headers, 'x-razorpay-signature': 'a'.repeat(64) });
  assert.equal(forged.status, 401);
  assert.equal(await statusOf(o.body.orderId), 'pending_payment');

  const first = await t.call('POST', '/api/v1/payments/webhook', raw.toString(), headers);
  assert.equal(first.status, 201);
  assert.equal(first.body.result, 'confirmed');
  const dup = await t.call('POST', '/api/v1/payments/webhook', raw.toString(), headers);
  assert.equal(dup.body.duplicate, true);
  // Same payment, different event id (gateway redelivery as a new event) — still one confirmation.
  const again = t.mock.signedEvent(JSON.parse(raw.toString()));
  const r3 = await t.call('POST', '/api/v1/payments/webhook', again.raw.toString(), again.headers);
  assert.equal(r3.body.result, 'already_captured');
  const confirmations = (await t.app.db.query(`SELECT COUNT(*)::int AS n FROM order_status_history WHERE order_id = $1 AND to_status = 'confirmed'`, [o.body.orderId])).rows[0].n;
  assert.equal(confirmations, 1);
  const view = (await t.call('GET', `/api/v1/orders/${o.body.orderId}`, undefined, { 'x-order-key': o.body.accessKey })).body;
  assert.equal(view.status, 'confirmed');
  assert.match(view.pickup.qr, /^QP1\./);
  assert.match(view.pickup.otp, /^\d{6}$/);
  // Only hashes are stored.
  const cred = (await t.app.db.query(`SELECT * FROM pickup_credentials WHERE order_id = $1`, [o.body.orderId])).rows[0];
  assert.ok(!JSON.stringify(cred).includes(view.pickup.qr.slice(4)) && !JSON.stringify(cred).includes(view.pickup.otp));
});

test('amount mismatch never confirms an order', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  const ev = t.mock.signedEvent({ event: 'payment.captured', payload: { payment: { entity: { id: 'pay_mismatch1', order_id: p.body.checkout.gatewayOrderId, amount: 100, currency: 'INR', status: 'captured' } } } });
  const r = await t.call('POST', '/api/v1/payments/webhook', ev.raw.toString(), ev.headers);
  assert.equal(r.body.result, 'amount_mismatch');
  assert.equal(await statusOf(o.body.orderId), 'pending_payment');
});

test('missed webhook: /payments/verify reconciles from the gateway API, not the client', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'success', { deliver: false });
  assert.equal(await statusOf(o.body.orderId), 'pending_payment');
  const v = await t.call('POST', '/api/v1/payments/verify', { orderId: o.body.orderId, paid: true }, { 'x-order-key': o.body.accessKey });
  assert.equal(v.body.status, 'confirmed');
});

test('failed payment then retry success on the same checkout confirms the order', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'failure');
  assert.equal(await statusOf(o.body.orderId), 'pending_payment');
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(o.body.orderId), 'confirmed');
});

test('kitchen view hides customer phone; preparing consumes recipe stock through the ledger', async () => {
  const paid = await t.placePaidOrder();
  const kitchen = await t.loginAs(t.users.kitchen);
  const k = await t.call('GET', '/api/v1/seller/kitchen', undefined, kitchen);
  assert.equal(k.status, 200);
  const card = k.body.orders.find((o: any) => o.id === paid.orderId);
  assert.ok(card);
  assert.ok(!JSON.stringify(k.body).includes(t.customer.phone), 'no phone numbers on the KDS');
  assert.equal(card.name, 'Test');

  const reserved = (await t.app.db.query(`SELECT COUNT(*)::int AS n FROM inventory_reservations WHERE order_id = $1 AND status = 'reserved'`, [paid.orderId])).rows[0].n;
  assert.ok(reserved > 0, 'ingredients reserved on confirmation');
  const before = (await t.app.db.query(`SELECT on_hand FROM inventory_balances b JOIN ingredients i ON i.id = b.ingredient_id WHERE i.name = 'Cabbage'`)).rows[0].on_hand;

  const prep = await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'preparing' }, kitchen);
  assert.equal(prep.body.status, 'preparing');
  const after = (await t.app.db.query(`SELECT on_hand FROM inventory_balances b JOIN ingredients i ON i.id = b.ingredient_id WHERE i.name = 'Cabbage'`)).rows[0].on_hand;
  assert.equal(Number(before) - Number(after), 60);
  const ledger = (await t.app.db.query(`SELECT kind FROM stock_movements WHERE ref_id = $1 ORDER BY created_at`, [paid.orderId])).rows.map((r) => r.kind);
  assert.ok(ledger.includes('reserve') && ledger.includes('consume'));
  // Ledger is append-only.
  await t.app.db.query(`DELETE FROM stock_movements WHERE ref_id = $1`, [paid.orderId]);
  assert.ok((await t.app.db.query(`SELECT COUNT(*)::int AS n FROM stock_movements WHERE ref_id = $1`, [paid.orderId])).rows[0].n > 0);
});

test('QR collects exactly once — including concurrent scans; OTP has attempt limits', async () => {
  const paid = await t.placePaidOrder();
  const cashier = await t.loginAs(t.users.cashier);
  const kitchen = await t.loginAs(t.users.kitchen);
  const notReady = await t.call('POST', '/api/v1/seller/pickup/collect', { qr: paid.view.pickup.qr }, cashier);
  assert.equal(notReady.status, 409);
  await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'ready' }, kitchen);
  const v = await t.call('POST', '/api/v1/seller/pickup/verify', { qr: paid.view.pickup.qr }, cashier);
  assert.equal(v.body.readyToCollect, true);
  const [a, b] = await Promise.all([
    t.call('POST', '/api/v1/seller/pickup/collect', { qr: paid.view.pickup.qr }, cashier),
    t.call('POST', '/api/v1/seller/pickup/collect', { qr: paid.view.pickup.qr }, cashier),
  ]);
  assert.deepEqual([a.status, b.status].sort(), [201, 409]);
  const otpAfter = await t.call('POST', '/api/v1/seller/pickup/collect', { orderNumber: paid.orderNumber, otp: paid.view.pickup.otp }, cashier);
  assert.equal(otpAfter.status, 409, 'OTP cannot collect an order the QR already collected');
  assert.equal(await statusOf(paid.orderId), 'collected');

  // OTP path + brute-force lockout
  const p2 = await t.placePaidOrder();
  await t.call('PATCH', `/api/v1/seller/orders/${p2.orderId}/status`, { status: 'ready' }, kitchen);
  const wrong = p2.view.pickup.otp === '000000' ? '111111' : '000000';
  for (let i = 0; i < 5; i++) assert.equal((await t.call('POST', '/api/v1/seller/pickup/verify', { orderNumber: p2.orderNumber, otp: wrong }, cashier)).status, 401);
  const locked = await t.call('POST', '/api/v1/seller/pickup/collect', { orderNumber: p2.orderNumber, otp: p2.view.pickup.otp }, cashier);
  assert.equal(locked.status, 423);
  // Manager reissues; new OTP works once.
  const manager = await t.loginAs(t.users.manager);
  assert.equal((await t.call('POST', `/api/v1/seller/orders/${p2.orderId}/reissue-pickup`, { reason: 'Customer locked out' }, manager)).status, 201);
  const fresh = (await t.call('GET', `/api/v1/orders/${p2.orderId}`, undefined, { 'x-order-key': p2.accessKey })).body.pickup;
  assert.notEqual(fresh.qr, p2.view.pickup.qr);
  assert.equal((await t.call('POST', '/api/v1/seller/pickup/collect', { qr: p2.view.pickup.qr }, cashier)).status, 404, 'old QR invalidated');
  assert.equal((await t.call('POST', '/api/v1/seller/pickup/collect', { orderNumber: p2.orderNumber, otp: fresh.otp }, cashier)).status, 201);
  assert.equal((await t.call('POST', '/api/v1/seller/pickup/collect', { orderNumber: p2.orderNumber, otp: fresh.otp }, cashier)).status, 409);
});

test('unpaid hold expires and releases capacity; late payment is reallocated', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  const slotBefore = (await t.app.db.query(`SELECT s.used_pickups FROM time_slots s JOIN orders o ON o.slot_id = s.id WHERE o.id = $1`, [o.body.orderId])).rows[0].used_pickups;
  await t.app.db.query(`UPDATE slot_reservations SET expires_at = now() - interval '1 minute' WHERE order_id = $1`, [o.body.orderId]);
  assert.equal(await expireHolds(t.app.db), 1);
  assert.equal(await expireHolds(t.app.db), 0, 'repeat-safe');
  assert.equal(await statusOf(o.body.orderId), 'expired');
  const slotAfter = (await t.app.db.query(`SELECT s.used_pickups FROM time_slots s JOIN orders o ON o.slot_id = s.id WHERE o.id = $1`, [o.body.orderId])).rows[0].used_pickups;
  assert.equal(slotAfter, slotBefore - 1);
  // Customer completes payment late: capacity still available → confirmed, never silently dropped.
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(o.body.orderId), 'confirmed');
  const a = (await t.app.db.query(`SELECT action FROM audit_logs WHERE entity_id = $1`, [o.body.orderId])).rows.map((r) => r.action);
  assert.ok(a.includes('payment.late_reallocated'));
});

test('late payment with no capacity left is cancelled and refunded (tracked separately)', async () => {
  const o = await t.placeOrder();
  const p = await t.startPayment(o.body.orderId, o.body.accessKey);
  await t.app.db.query(`UPDATE slot_reservations SET expires_at = now() - interval '1 minute' WHERE order_id = $1`, [o.body.orderId]);
  await expireHolds(t.app.db);
  await t.app.db.query(`UPDATE time_slots SET closed = true`); // no capacity anywhere
  await t.mock.pay(p.body.checkout.gatewayOrderId, 'success');
  assert.equal(await statusOf(o.body.orderId), 'cancelled');
  const pay = (await t.app.db.query(`SELECT status FROM payments WHERE order_id = $1`, [o.body.orderId])).rows[0];
  assert.equal(pay.status, 'refund_pending', 'cancellation does not mean refunded');
  await processRefunds(t.app.pay);
  assert.equal((await t.app.db.query(`SELECT status FROM payments WHERE order_id = $1`, [o.body.orderId])).rows[0].status, 'refunded');
  assert.equal((await t.app.db.query(`SELECT status FROM refunds WHERE order_id = $1`, [o.body.orderId])).rows[0].status, 'processed');
  await t.app.db.query(`UPDATE time_slots SET closed = false`);
});

test('no-show after grace; job is repeat-safe; override needs a reason and is audited', async () => {
  const paid = await t.placePaidOrder();
  await t.app.db.query(`UPDATE orders SET pickup_start = now() - interval '2 hours', pickup_end = now() - interval '1 hour' WHERE id = $1`, [paid.orderId]);
  assert.ok((await detectNoShows(t.app.db)) >= 1);
  await detectNoShows(t.app.db);
  assert.equal(await statusOf(paid.orderId), 'no_show');
  assert.equal((await t.app.db.query(`SELECT COUNT(*)::int AS n FROM refunds WHERE order_id = $1`, [paid.orderId])).rows[0].n, 0, 'no automatic refund');
  const manager = await t.loginAs(t.users.manager);
  const noReason = await t.call('POST', `/api/v1/seller/orders/${paid.orderId}/no-show-override`, { action: 'restore' }, manager);
  assert.equal(noReason.status, 400);
  const ok = await t.call('POST', `/api/v1/seller/orders/${paid.orderId}/no-show-override`, { action: 'restore', reason: 'Customer arrived late, called ahead' }, manager);
  assert.equal(ok.body.status, 'ready');
  const auditRow = (await t.app.db.query(`SELECT reason, actor_id FROM audit_logs WHERE entity_id = $1 AND action = 'order.no_show_override'`, [paid.orderId])).rows[0];
  assert.equal(auditRow.reason, 'Customer arrived late, called ahead');
  assert.ok(auditRow.actor_id);
});

test('tenant isolation: another store cannot read or change this store’s orders', async () => {
  const paid = await t.placePaidOrder();
  const other = await t.loginAs(t.users.otherOwner);
  assert.equal((await t.call('GET', `/api/v1/seller/orders/${paid.orderId}`, undefined, other)).status, 404);
  assert.equal((await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'preparing' }, other)).status, 404);
  assert.equal((await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'cancelled', reason: 'malicious' }, other)).status, 404);
  const list = await t.call('GET', '/api/v1/seller/orders', undefined, other);
  assert.equal(list.body.orders.length, 0);
  assert.equal((await t.call('POST', '/api/v1/seller/pickup/collect', { qr: paid.view.pickup.qr }, other)).status, 404);
  // Choosing a tenant you are not a member of is refused.
  assert.equal((await t.call('GET', '/api/v1/seller/orders', undefined, { ...other, 'x-tenant-id': t.ids.tenantId })).status, 403);
  // Customers need the order key (no IDOR).
  assert.equal((await t.call('GET', `/api/v1/orders/${paid.orderId}`)).status, 404);
  assert.equal((await t.call('GET', `/api/v1/orders/${paid.orderId}`, undefined, { 'x-order-key': 'guess' })).status, 404);
});

test('role permissions are enforced in the backend', async () => {
  const kitchen = await t.loginAs(t.users.kitchen);
  const cashier = await t.loginAs(t.users.cashier);
  assert.equal((await t.call('PATCH', '/api/v1/seller/settings', { taxBps: 0 }, kitchen)).status, 403);
  assert.equal((await t.call('POST', '/api/v1/seller/inventory/adjust', {}, cashier)).status, 403);
  assert.equal((await t.call('GET', '/api/v1/seller/reports/daily', undefined, cashier)).status, 403);
  assert.equal((await t.call('GET', '/api/v1/admin/tenants', undefined, cashier)).status, 403);
  assert.equal((await t.call('GET', '/api/v1/seller/orders')).status, 401);
});

test('historical order snapshots do not change when the menu is edited', async () => {
  const paid = await t.placePaidOrder();
  const owner = await t.loginAs(t.users.owner);
  const p = t.product('VEG-STM');
  assert.equal((await t.call('PATCH', `/api/v1/seller/products/${p.id}`, { pricePaise: 9900, name: 'Veg Momos (new)' }, owner)).status, 200);
  const view = (await t.call('GET', `/api/v1/orders/${paid.orderId}`, undefined, { 'x-order-key': paid.accessKey })).body;
  assert.equal(view.items[0].unitPricePaise, 7000);
  assert.equal(view.items[0].name, 'Veg Steamed Momos');
  await t.call('PATCH', `/api/v1/seller/products/${p.id}`, { pricePaise: 7000, name: 'Veg Steamed Momos' }, owner);
});

test('staff walk-in order: payment QR → paid → same kitchen queue', async () => {
  const cashier = await t.loginAs(t.users.cashier);
  const r = await t.call('POST', '/api/v1/seller/orders', { items: [t.vegLine(1)], customer: { name: 'Ravi' } }, cashier);
  assert.equal(r.status, 201);
  assert.match(r.body.payQrSvg, /^<svg/);
  assert.match(r.body.payUrl, /\/pay\/.+#k=/);
  await t.mock.pay(r.body.payment.checkout.gatewayOrderId, 'success');
  const kitchen = await t.loginAs(t.users.kitchen);
  const k = await t.call('GET', '/api/v1/seller/kitchen', undefined, kitchen);
  const card = k.body.orders.find((o: any) => o.id === r.body.orderId);
  assert.equal(card.status, 'confirmed');
  assert.equal(card.channel, 'walkin_pos');
});

test('seller cancels a paid order → refund requested, stock reservation released', async () => {
  const paid = await t.placePaidOrder();
  const manager = await t.loginAs(t.users.manager);
  const owner = await t.loginAs(t.users.owner);
  assert.equal((await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'cancelled', reason: 'Out of chicken' }, manager)).status, 200);
  const pay = (await t.app.db.query(`SELECT status FROM payments WHERE order_id = $1`, [paid.orderId])).rows[0];
  assert.equal(pay.status, 'refund_pending');
  const res = (await t.app.db.query(`SELECT status FROM inventory_reservations WHERE order_id = $1`, [paid.orderId])).rows;
  assert.ok(res.every((r) => r.status === 'released'));
  const report = await t.call('GET', '/api/v1/seller/reports/daily', undefined, owner);
  assert.equal(report.status, 200);
  assert.ok(report.body.paidOrders >= 1);
});

test('platform admin sees tenant summaries only, and support access is time-bound and audited', async () => {
  const admin = await t.loginAs(t.users.admin);
  const list = await t.call('GET', '/api/v1/admin/tenants', undefined, admin);
  assert.equal(list.status, 200);
  assert.equal((await t.call('GET', '/api/v1/seller/orders', undefined, { ...admin, 'x-tenant-id': 'virar-momos' })).status, 403);
  const g = await t.call('POST', `/api/v1/admin/tenants/${t.ids.tenantId}/support-access`, { minutes: 30, reason: 'Pilot support ticket #12' }, admin);
  assert.equal(g.status, 201);
  const orders = await t.call('GET', '/api/v1/seller/orders', undefined, { ...admin, 'x-tenant-id': 'virar-momos' });
  assert.equal(orders.status, 200);
  assert.ok(orders.body.orders.every((o: any) => o.customerPhone.startsWith('••')), 'support sees masked phones');
  assert.equal((await t.call('PATCH', `/api/v1/seller/orders/${orders.body.orders[0].id}/status`, { status: 'ready' }, { ...admin, 'x-tenant-id': 'virar-momos' })).status, 403);
});
