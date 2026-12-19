// Realtime: events reach the right branch room only; payloads carry no PII; a client that
// reconnects resynchronises from the API (socket events are hints, not the source of truth).

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { io as ioClient, type Socket } from 'socket.io-client';
import { startTestApp, type TestCtx } from './helpers.ts';

let t: TestCtx;
const sockets: Socket[] = [];
before(async () => { t = await startTestApp(); });
after(async () => { sockets.forEach((s) => s.close()); await t.close(); });

function connect(auth: Record<string, string>) {
  return new Promise<{ s: Socket; events: any[] }>((resolve, reject) => {
    const s = ioClient(t.base, { auth, transports: ['websocket'], reconnection: false });
    sockets.push(s);
    const events: any[] = [];
    s.on('event', (e) => events.push(e));
    s.on('connect', () => resolve({ s, events }));
    s.on('connect_error', (e) => reject(e));
  });
}
const tokenOf = (h: Record<string, string>) => h.Authorization.slice(7);

test('only authenticated staff of the branch receive order events; no phone numbers in payloads', async () => {
  const kitchen = await connect({ token: tokenOf(await t.loginAs(t.users.kitchen)) });
  const other = await connect({ token: tokenOf(await t.loginAs(t.users.otherOwner)) });
  await assert.rejects(connect({ token: 'not-a-token' }));
  await assert.rejects(connect({ orderId: '00000000-0000-0000-0000-000000000000', key: 'guess' }));

  const paid = await t.placePaidOrder();
  const customer = await connect({ orderId: paid.orderId, key: paid.accessKey });
  await t.app.jobs.outbox();
  await new Promise((r) => setTimeout(r, 150));

  const types = kitchen.events.map((e) => e.type);
  assert.ok(types.includes('payment.confirmed'), `kitchen got ${types}`);
  assert.equal(other.events.length, 0, 'another tenant receives nothing');
  assert.ok(!JSON.stringify(kitchen.events).includes(t.customer.phone));

  // Customer room gets only its own order's status updates.
  const kitchenHdr = await t.loginAs(t.users.kitchen);
  await t.call('PATCH', `/api/v1/seller/orders/${paid.orderId}/status`, { status: 'preparing' }, kitchenHdr);
  await t.app.jobs.outbox();
  await new Promise((r) => setTimeout(r, 150));
  assert.ok(customer.events.some((e) => e.orderId === paid.orderId && e.status === 'preparing'));
  assert.ok(customer.events.every((e) => e.orderId === paid.orderId));
});

test('a client that missed events while disconnected resyncs from the API on reconnect', async () => {
  const kitchenHdr = await t.loginAs(t.users.kitchen);
  const a = await connect({ token: tokenOf(kitchenHdr) });
  a.s.close(); // tablet loses Wi-Fi
  const paid = await t.placePaidOrder(); // happens while offline
  await t.app.jobs.outbox();
  const b = await connect({ token: tokenOf(kitchenHdr) }); // reconnects
  assert.equal(b.events.length, 0, 'missed events are not replayed…');
  const board = await t.call('GET', '/api/v1/seller/kitchen', undefined, kitchenHdr); // …so the client refetches
  assert.ok(board.body.orders.some((o: any) => o.id === paid.orderId));
  // Outbox marks events published exactly once.
  const pending = (await t.app.db.query(`SELECT COUNT(*)::int AS n FROM outbox_events WHERE published_at IS NULL`)).rows[0].n;
  assert.equal(pending, 0);
});
