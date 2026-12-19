import { loadConfig } from '../apps/api/src/config.ts';
import { createApp, type App } from '../apps/api/src/app.ts';
import { seed, DEMO_USERS, DEMO_PASSWORD } from '../apps/api/src/db/seed.ts';
import { generateSlots } from '../apps/api/src/modules/scheduling/slots.ts';
import type { MockGateway } from '../apps/api/src/modules/payment/gateway.ts';

process.env.LOG_LEVEL = 'silent';

export type TestCtx = Awaited<ReturnType<typeof startTestApp>>;

export async function startTestApp() {
  const cfg = loadConfig({ pgliteDir: undefined, databaseUrl: undefined, gateway: 'mock', env: 'test', rateLimitScale: 100, jobs: { enabled: false, expiryMs: 0, noShowMs: 0, outboxMs: 0, reconcileMs: 0, slotGenMs: 0 } });
  const app: App = await createApp(cfg);
  const ids = await seed(app.db);
  // Open all day so tests do not depend on the wall-clock time.
  const allDay = Object.fromEntries(['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'].map((d) => [d, [['00:00', '23:59']]]));
  await app.db.query(`UPDATE branches SET settings = settings || $1::jsonb`, [JSON.stringify({ hours: allDay, horizonDays: 1, leadMinutes: 0 })]);
  for (const b of (await app.db.query(`SELECT * FROM branches`)).rows) await generateSlots(app.db, b);
  const port = await app.listen(0);
  const base = `http://127.0.0.1:${port}`;
  cfg.publicUrl = base;

  async function call(method: string, path: string, body?: unknown, headers: Record<string, string> = {}) {
    const res = await fetch(base + path, {
      method, headers: { 'content-type': 'application/json', ...headers }, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    });
    const text = await res.text();
    let json: any = null;
    try { json = JSON.parse(text); } catch { json = text; }
    return { status: res.status, body: json };
  }
  async function loginAs(phone: string) {
    const r = await call('POST', '/api/v1/auth/login', { phone, password: DEMO_PASSWORD });
    if (r.status !== 201) throw new Error(`login failed ${JSON.stringify(r.body)}`);
    return { Authorization: `Bearer ${r.body.token}` };
  }
  const menu = (await call('GET', '/api/v1/stores/virar-momos/menu')).body;
  const product = (sku: string) => menu.products.find((p: any) => p.sku === sku);

  /** A cart line for N plates of veg steamed 6 pcs (1 plate each). */
  const vegLine = (qty = 1) => {
    const p = product('VEG-STM');
    return { productId: p.id, variantId: p.variants[0].id, qty };
  };
  const customer = { name: 'Test Customer', phone: '9876543210' };

  async function placeOrder(extra: Record<string, unknown> = {}, headers: Record<string, string> = {}) {
    return call('POST', '/api/v1/orders', { store: 'virar-momos', items: [vegLine(1)], slot: 'asap', customer, ...extra }, headers);
  }
  async function startPayment(orderId: string, key: string) {
    return call('POST', '/api/v1/payments/create', { orderId }, { 'x-order-key': key });
  }
  /** Place + pay through the mock gateway (signed webhook). Returns the confirmed order view. */
  async function placePaidOrder(extra: Record<string, unknown> = {}) {
    const o = await placeOrder(extra);
    if (o.status !== 201) throw new Error(`order failed ${JSON.stringify(o.body)}`);
    const p = await startPayment(o.body.orderId, o.body.accessKey);
    await (app.gateway as MockGateway).pay(p.body.checkout.gatewayOrderId, 'success');
    const view = await call('GET', `/api/v1/orders/${o.body.orderId}`, undefined, { 'x-order-key': o.body.accessKey });
    return { ...o.body, gatewayOrderId: p.body.checkout.gatewayOrderId, view: view.body };
  }

  return {
    app, cfg, base, ids, call, loginAs, menu, product, vegLine, customer, placeOrder, startPayment, placePaidOrder,
    mock: app.gateway as MockGateway, users: DEMO_USERS,
    close: () => app.close(),
  };
}
