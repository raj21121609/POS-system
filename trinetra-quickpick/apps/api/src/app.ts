// Composition root: HTTP API (/api/v1), static PWAs, Socket.IO realtime, mock gateway
// (dev only) and background workers. One process = the TDR's modular monolith.

import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import { readFile, stat } from 'node:fs/promises';
import { join, normalize, extname, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import QRCode from 'qrcode';
import { Server as IOServer } from 'socket.io';

import type { Config } from './config.ts';
import { openDb, migrate, type Db } from './db/db.ts';
import { Router, readBody, sendJson, newRequestId, clientIp, RateLimiter, log, SECURITY_HEADERS, type Req } from './lib/http.ts';
import { HttpError, bad, notFound, forbidden, conflict, str, int, num, uuid, phone, localDateKey, localDayRange, isUuid } from './lib/util.ts';
import { authenticate, login, logout, type Permission, type Principal } from './modules/identity/identity.ts';
import { branchSettings, validateSettingsPatch, orderTerms } from './modules/tenant/settings.ts';
import { getMenu, buildQuote, parseCart } from './modules/catalog/catalog.ts';
import { generateSlots, listBookableSlots, slotFits, type Branch } from './modules/scheduling/slots.ts';
import {
  createOrder, withIdempotency, publicQuote, customerOrderView, sellerOrders, kitchenOrders, orderTimeline,
  cancelOrder, kitchenUpdate, noShowOverride, expireHolds, detectNoShows, type Channel,
} from './modules/order/orders.ts';
import { verifyPickup, collectPickup, reissueCredential } from './modules/pickup/pickup.ts';
import { createOffer, withdrawOffer, publicOffers, sellerOffers, buyOffer } from './modules/order/surplus.ts';
import { mockGateway, razorpayGateway, type PaymentGateway, type MockGateway } from './modules/payment/gateway.ts';
import { createPayment, handleWebhook, reconcilePayments, processRefunds, manualRefund, type PaymentDeps } from './modules/payment/payments.ts';
import { inventoryOverview, adjustStock } from './modules/inventory/inventory.ts';
import { dailyReport, inventoryReport } from './modules/reporting/reports.ts';
import { audit, emit } from './modules/audit/audit.ts';
import { hashPassword } from './lib/util.ts';

const WEB_ROOT = join(dirname(fileURLToPath(import.meta.url)), '../../web');
const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml', '.png': 'image/png', '.json': 'application/json', '.webmanifest': 'application/manifest+json', '.ico': 'image/x-icon',
};

export type App = Awaited<ReturnType<typeof createApp>>;

export async function createApp(cfg: Config, opts: { db?: Db } = {}) {
  const db = opts.db ?? (await openDb(cfg));
  await migrate(db);
  const limiter = new RateLimiter(cfg.rateLimitScale);
  const router = new Router();
  const startedAt = new Date();

  // ── payment gateway adapter ──
  let webhookSink: (raw: Buffer, headers: Record<string, string>) => Promise<unknown> = async () => {};
  const gateway: PaymentGateway = cfg.gateway === 'razorpay'
    ? razorpayGateway(cfg.razorpayKeyId!, cfg.razorpayKeySecret!, cfg.webhookSecret)
    : mockGateway(cfg.webhookSecret, cfg.publicUrl, (raw, h) => webhookSink(raw, h));
  const pay: PaymentDeps = { db, gateway, pepper: cfg.credentialPepper };
  webhookSink = (raw, headers) => handleWebhook(pay, raw, headers);

  // ── helpers ──
  async function storeBySlug(slug: string) {
    const t = (await db.query(`SELECT * FROM tenants WHERE slug = $1`, [slug])).rows[0];
    if (!t) throw notFound('Store');
    const b = (await db.query(`SELECT * FROM branches WHERE tenant_id = $1 ORDER BY created_at LIMIT 1`, [t.id])).rows[0];
    if (!b) throw notFound('Store branch');
    return { tenant: t, branch: b as Branch & { name: string; address: string } };
  }
  const principals = new WeakMap<Req, Principal | null>();
  async function principal(r: Req) {
    if (principals.has(r)) return principals.get(r)!;
    const auth = String(r.headers.authorization ?? '');
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
    const hint = r.headers['x-tenant-id'] ? String(r.headers['x-tenant-id']) : undefined;
    const p = await authenticate(db, token, hint);
    principals.set(r, p);
    return p;
  }
  async function need(r: Req, perm: Permission) {
    const p = await principal(r);
    if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
    if (!p.tenant || !p.branch) throw forbidden('No store selected for this account');
    if (!p.permissions.has(perm)) throw forbidden(`Your role (${p.role}) cannot do this`);
    return p as Principal & { tenant: NonNullable<Principal['tenant']>; branch: NonNullable<Principal['branch']> };
  }
  async function needAdmin(r: Req) {
    const p = await principal(r);
    if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
    if (!p.isPlatformAdmin) throw forbidden('Platform administrators only');
    return p;
  }
  const orderKey = (r: Req) => String(r.headers['x-order-key'] ?? '') || undefined;
  const reason = (v: unknown) => str(v, 'reason', { min: 3, max: 300 });
  const qrSvg = (text: string) => QRCode.toString(text, { type: 'svg', margin: 1, errorCorrectionLevel: 'M' });
  const dateParam = (r: Req, tz: string) => {
    const d = r.query.get('date');
    if (d && !/^\d{4}-\d{2}-\d{2}$/.test(d)) throw bad('validation', 'date must be YYYY-MM-DD');
    return d ?? localDateKey(new Date(), tz);
  };
  function storeState(branch: any, now = new Date()) {
    const s = branchSettings(branch.settings);
    const p = localDateKey(now, branch.timezone);
    const wd = new Intl.DateTimeFormat('en-US', { timeZone: branch.timezone, weekday: 'short' }).format(now).toLowerCase().slice(0, 3) as keyof typeof s.hours;
    const hm = new Intl.DateTimeFormat('en-GB', { timeZone: branch.timezone, hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(now);
    const openNow = !s.closedDates.includes(p) && (s.hours[wd] ?? []).some(([a, b]) => hm >= a && hm < b);
    return { openNow, acceptingOrders: s.acceptingOrders, hoursToday: s.hours[wd] ?? [], closedToday: s.closedDates.includes(p) };
  }

  // ═════════════ Customer API ═════════════
  router.get('/api/v1/health', async () => {
    await db.query('SELECT 1');
    return { ok: true, uptimeSec: Math.round((Date.now() - startedAt.getTime()) / 1000), gateway: gateway.name };
  });

  router.get('/api/v1/stores/:slug', async (r) => {
    const { tenant, branch } = await storeBySlug(r.params.slug);
    const s = branchSettings(branch.settings);
    return {
      slug: tenant.slug, name: tenant.name, status: tenant.status, branch: { name: branch.name, address: branch.address, timezone: branch.timezone },
      ...storeState(branch), slotMinutes: s.slotMinutes, holdMinutes: s.holdMinutes, graceMinutes: s.graceMinutes, taxBps: s.taxBps, feePaise: s.feePaise,
      cancellationPolicy: s.cancellationPolicy, gateway: gateway.name,
      terms: orderTerms(s), cancelCutoffHours: s.cancelCutoffHours, cancelRefundPct: s.cancelRefundPct,
    };
  });

  router.get('/api/v1/stores/:slug/menu', async (r) => {
    const { tenant } = await storeBySlug(r.params.slug);
    return getMenu(db, tenant.id);
  });

  router.get('/api/v1/stores/:slug/slots', async (r) => {
    const { branch } = await storeBySlug(r.params.slug);
    const points = r.query.get('points') ? int(r.query.get('points'), 'points', 0, 10000) : 0;
    const slots = await listBookableSlots(db, branch);
    const view = slots.map((s) => ({
      id: s.id, startsAt: s.starts_at, endsAt: s.ends_at, fits: slotFits(s, points),
      remainingPickups: s.max_pickups - s.used_pickups, load: s.max_prep_points ? Math.round((s.used_prep_points / s.max_prep_points) * 100) : 100,
    }));
    return { asap: view.find((s) => s.fits) ?? null, slots: view };
  });

  router.post('/api/v1/orders/quote', async (r) => {
    const { tenant, branch } = await storeBySlug(str(r.body?.store, 'store', { max: 50 }));
    limiter.check(`quote:${r.ip}`, 120, 60_000);
    return publicQuote(await buildQuote(db, tenant.id, branch, parseCart(r.body?.items)));
  });

  router.post('/api/v1/orders', async (r) => {
    limiter.check(`order:${r.ip}`, 20, 60_000);
    const { tenant, branch } = await storeBySlug(str(r.body?.store, 'store', { max: 50 }));
    const channel: Channel = r.body?.channel === 'walkin_self' ? 'walkin_self' : 'online';
    const key = r.headers['idempotency-key'] ? String(r.headers['idempotency-key']) : undefined;
    return db.tx((q) => withIdempotency(q, tenant.id, 'order.create', key, r.body, () => createOrder(q, { tenant, branch, body: r.body, channel })));
  });

  // "Ready now" offers: no-show orders the seller re-sells at a discount. Customers choose to buy or not.
  router.get('/api/v1/stores/:slug/offers', async (r) => {
    const { branch } = await storeBySlug(r.params.slug);
    return { offers: await publicOffers(db, branch.id) };
  });
  router.post('/api/v1/offers/:id/buy', async (r) => {
    limiter.check(`order:${r.ip}`, 20, 60_000);
    const { tenant, branch } = await storeBySlug(str(r.body?.store, 'store', { max: 50 }));
    const offerId = uuid(r.params.id, 'id');
    const key = r.headers['idempotency-key'] ? String(r.headers['idempotency-key']) : undefined;
    return db.tx((q) => withIdempotency(q, tenant.id, 'offer.buy', key, { offerId, ...r.body }, () => buyOffer(q, { tenant, branch, offerId, body: r.body })));
  });

  router.get('/api/v1/orders/:id', async (r) => {
    limiter.check(`ordview:${r.ip}`, 240, 60_000);
    const view = await customerOrderView(db, cfg.credentialPepper, uuid(r.params.id, 'id'), orderKey(r));
    return view.pickup ? { ...view, pickup: { ...view.pickup, qrSvg: await qrSvg(view.pickup.qr) } } : view;
  });
  router.get('/api/v1/orders/:id/status', async (r) => {
    limiter.check(`ordview:${r.ip}`, 240, 60_000);
    const o = await customerOrderView(db, cfg.credentialPepper, uuid(r.params.id, 'id'), orderKey(r));
    return { status: o.status, payment: o.payment, pickupStart: o.pickupStart, pickupEnd: o.pickupEnd };
  });
  router.post('/api/v1/orders/:id/cancel', async (r) => {
    const id = uuid(r.params.id, 'id');
    const o = await customerOrderView(db, cfg.credentialPepper, id, orderKey(r)); // authorises via key
    const t = (await db.query(`SELECT tenant_id FROM orders WHERE id = $1`, [id])).rows[0];
    // Unpaid: free. Paid pre-order: only until the cutoff, partial refund (see orderTerms).
    const out = await db.tx((q) => cancelOrder(q, { tenantId: t.tenant_id, orderId: o.id, reason: 'Cancelled by customer before payment', byCustomer: true }));
    return { ok: true, status: out.order.status, refundPaise: out.refund?.amount_paise ?? 0, chargePaise: out.refund ? o.totalPaise - out.refund.amount_paise : 0 };
  });

  // ═════════════ Payments ═════════════
  async function authorizeOrderAccess(r: Req, orderId: string) {
    const key = orderKey(r);
    if (key) { await customerOrderView(db, cfg.credentialPepper, orderId, key); return (await db.query(`SELECT tenant_id FROM orders WHERE id = $1`, [orderId])).rows[0].tenant_id as string; }
    const p = await need(r, 'orders.create');
    return p.tenant.id;
  }
  router.post('/api/v1/payments/create', async (r) => {
    const orderId = uuid(r.body?.orderId, 'orderId');
    const tenantId = await authorizeOrderAccess(r, orderId);
    limiter.check(`paycreate:${r.ip}`, 30, 60_000);
    return createPayment(pay, tenantId, orderId);
  });
  router.post('/api/v1/payments/verify', async (r) => {
    // Status refresh only: asks the gateway API server-side; the client's claim is never trusted.
    const orderId = uuid(r.body?.orderId, 'orderId');
    await authorizeOrderAccess(r, orderId);
    limiter.check(`payverify:${r.ip}`, 30, 60_000);
    await reconcilePayments(pay, { orderId });
    const o = (await db.query(`SELECT status FROM orders WHERE id = $1`, [orderId])).rows[0];
    return { status: o.status };
  });
  router.post('/api/v1/payments/webhook', async (r) => {
    const out = await handleWebhook(pay, r.raw, r.headers);
    return { ok: true, ...out };
  });
  router.get('/api/v1/payments/:id', async (r) => {
    const p = await need(r, 'orders.view');
    const row = (await db.query(`SELECT id, order_id, gateway, gateway_order_id, gateway_payment_id, amount_paise, currency, status, captured_at, created_at FROM payments WHERE id = $1 AND tenant_id = $2`, [uuid(r.params.id, 'id'), p.tenant.id])).rows[0];
    if (!row) throw notFound('Payment');
    return row;
  });
  router.post('/api/v1/payments/:id/refund', async (r) => {
    const p = await need(r, 'refunds.manage');
    const amount = r.body?.amountPaise !== undefined ? int(r.body.amountPaise, 'amountPaise', 1, 10_000_000) : undefined;
    return manualRefund(pay, { tenantId: p.tenant.id, paymentId: uuid(r.params.id, 'id'), amountPaise: amount, reason: reason(r.body?.reason), actorId: p.userId });
  });

  // ═════════════ Auth ═════════════
  router.post('/api/v1/auth/login', async (r) => {
    limiter.check(`login:${r.ip}`, 10, 60_000);
    return login(db, phone(r.body?.phone), str(r.body?.password, 'password', { min: 4, max: 100 }));
  });
  router.post('/api/v1/auth/logout', async (r) => {
    const auth = String(r.headers.authorization ?? '');
    if (auth.startsWith('Bearer ')) await logout(db, auth.slice(7));
    return { ok: true };
  });
  router.get('/api/v1/auth/me', async (r) => {
    const p = await principal(r);
    if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
    return {
      userId: p.userId, name: p.name, isPlatformAdmin: p.isPlatformAdmin, role: p.role ?? null, permissions: [...p.permissions],
      tenant: p.tenant ?? null, branch: p.branch ? { id: p.branch.id, name: p.branch.name, timezone: p.branch.timezone } : null, memberships: p.memberships,
    };
  });

  // ═════════════ Seller: orders, POS, kitchen, pickup ═════════════
  router.get('/api/v1/seller/dashboard', async (r) => {
    const p = await need(r, 'orders.view');
    const { start, end } = localDayRange(localDateKey(new Date(), p.branch.timezone), p.branch.timezone);
    const counts = (await db.query(`SELECT status, COUNT(*)::int AS n FROM orders WHERE branch_id = $1 AND pickup_start >= $2 AND pickup_start < $3 GROUP BY status`,
      [p.branch.id, start.toISOString(), end.toISOString()])).rows;
    const upcoming = (await listBookableSlots(db, p.branch as Branch)).slice(0, 8).map((s) => ({ id: s.id, startsAt: s.starts_at, usedPrep: s.used_prep_points, maxPrep: s.max_prep_points, usedPickups: s.used_pickups, maxPickups: s.max_pickups }));
    const inv = p.permissions.has('inventory.view') ? await inventoryOverview(db, p.tenant.id, p.branch) : [];
    return { store: { ...storeState(p.branch), name: p.tenant.name, slug: p.tenant.slug }, counts: Object.fromEntries(counts.map((c) => [c.status, c.n])), upcoming, lowStock: inv.filter((i) => i.low).map((i) => ({ name: i.name, available: i.available, unit: i.unit })) };
  });

  router.get('/api/v1/seller/orders', async (r) => {
    const p = await need(r, 'orders.view');
    const statuses = r.query.get('status')?.split(',').filter(Boolean);
    const date = r.query.get('date') ? localDayRange(dateParam(r, p.branch.timezone), p.branch.timezone) : undefined;
    return { orders: await sellerOrders(db, p.tenant.id, p.branch.id, { statuses, date, includePhone: p.permissions.has('customer.pii') }) };
  });

  router.post('/api/v1/seller/orders', async (r) => {
    // Staff-assisted walk-in: same pricing, slot, payment and inventory services as online.
    const p = await need(r, 'orders.create');
    const key = r.headers['idempotency-key'] ? String(r.headers['idempotency-key']) : undefined;
    const body = { ...r.body, customer: { name: r.body?.customer?.name || 'Walk-in', phone: r.body?.customer?.phone || '9999999999' } };
    const created = await db.tx((q) => withIdempotency(q, p.tenant.id, 'pos.order.create', key, r.body,
      () => createOrder(q, { tenant: p.tenant, branch: p.branch as Branch, body, channel: 'walkin_pos', actorId: p.userId })));
    const payment = await createPayment(pay, p.tenant.id, created.orderId);
    // The key travels in the URL fragment, which browsers never send to the server.
    const payUrl = `${cfg.phoneUrl}/pay/${created.orderId}#k=${created.accessKey}`;
    const localPayUrl = `/pay/${created.orderId}#k=${created.accessKey}`;
    return { ...created, payment, payUrl, localPayUrl, payQrSvg: await qrSvg(payUrl) };
  });

  router.get('/api/v1/seller/orders/:id', async (r) => {
    const p = await need(r, 'orders.view');
    const id = uuid(r.params.id, 'id');
    const [o] = (await sellerOrders(db, p.tenant.id, p.branch.id, { includePhone: p.permissions.has('customer.pii') })).filter((x) => x.id === id);
    const order = o ?? (await db.query(`SELECT id FROM orders WHERE id = $1 AND tenant_id = $2`, [id, p.tenant.id])).rows[0];
    if (!order) throw notFound('Order');
    return { order, ...(await orderTimeline(db, p.tenant.id, id)) };
  });

  router.patch('/api/v1/seller/orders/:id/status', async (r) => {
    const id = uuid(r.params.id, 'id');
    const to = String(r.body?.status ?? '');
    if (to === 'cancelled') {
      const p = await need(r, 'orders.cancel');
      const out = await db.tx((q) => cancelOrder(q, { tenantId: p.tenant.id, orderId: id, actorId: p.userId, reason: reason(r.body?.reason), byCustomer: false, correlationId: r.requestId }));
      return { status: out.order.status, refund: out.refund ? { id: out.refund.id, status: out.refund.status, amountPaise: out.refund.amount_paise } : null };
    }
    const p = await need(r, 'kitchen.update');
    const o = await db.tx((q) => kitchenUpdate(q, { tenantId: p.tenant.id, branchId: p.branch.id, orderId: id, to: to as any, actorId: p.userId }));
    return { status: o.status };
  });

  router.get('/api/v1/seller/offers', async (r) => {
    const p = await need(r, 'orders.view');
    return { offers: await sellerOffers(db, p.tenant.id, p.branch.id), defaults: { discountPct: branchSettings(p.branch.settings).surplusDiscountPct, minutes: branchSettings(p.branch.settings).surplusOfferMinutes } };
  });
  router.post('/api/v1/seller/orders/:id/offer', async (r) => {
    const p = await need(r, 'noshow.override');
    const discountPct = r.body?.discountPct !== undefined ? int(r.body.discountPct, 'discountPct', 0, 90) : undefined;
    const minutes = r.body?.minutes !== undefined ? int(r.body.minutes, 'minutes', 10, 720) : undefined;
    return db.tx((q) => createOffer(q, { tenantId: p.tenant.id, branch: p.branch as Branch, orderId: uuid(r.params.id, 'id'), discountPct, minutes, actorId: p.userId, correlationId: r.requestId }));
  });
  // Staff "grab": sell a discounted no-show order to a customer standing at the counter.
  // Same rules as a customer buying it online (one buyer, held while paying, ready once paid).
  router.post('/api/v1/seller/offers/:id/sell', async (r) => {
    const p = await need(r, 'orders.create');
    const offerId = uuid(r.params.id, 'id');
    const key = r.headers['idempotency-key'] ? String(r.headers['idempotency-key']) : undefined;
    const body = { customer: { name: r.body?.customer?.name || 'Walk-in', phone: r.body?.customer?.phone || '9999999999' } };
    const created = await db.tx((q) => withIdempotency(q, p.tenant.id, 'pos.offer.sell', key, { offerId, ...body },
      () => buyOffer(q, { tenant: p.tenant, branch: p.branch as Branch, offerId, body })));
    await db.query(`UPDATE orders SET channel = 'walkin_pos' WHERE id = $1 AND tenant_id = $2`, [created.orderId, p.tenant.id]);
    await audit(db as any, { tenantId: p.tenant.id, actorId: p.userId, action: 'surplus.sold_at_counter', entity: 'order', entityId: created.orderId, data: { offerId }, correlationId: r.requestId });
    const payment = await createPayment(pay, p.tenant.id, created.orderId);
    const payUrl = `${cfg.phoneUrl}/pay/${created.orderId}#k=${created.accessKey}`;
    const localPayUrl = `/pay/${created.orderId}#k=${created.accessKey}`;
    return { ...created, deal: true, payment, payUrl, localPayUrl, payQrSvg: await qrSvg(payUrl) };
  });
  router.post('/api/v1/seller/offers/:id/withdraw', async (r) => {
    const p = await need(r, 'noshow.override');
    return db.tx((q) => withdrawOffer(q, { tenantId: p.tenant.id, offerId: uuid(r.params.id, 'id'), actorId: p.userId, correlationId: r.requestId }));
  });

  router.post('/api/v1/seller/orders/:id/no-show-override', async (r) => {
    const p = await need(r, 'noshow.override');
    const action = r.body?.action === 'collected' ? 'collected' : 'restore';
    const o = await db.tx((q) => noShowOverride(q, { tenantId: p.tenant.id, orderId: uuid(r.params.id, 'id'), actorId: p.userId, reason: reason(r.body?.reason), action, correlationId: r.requestId }));
    return { status: o.status };
  });

  router.post('/api/v1/seller/orders/:id/reissue-pickup', async (r) => {
    const p = await need(r, 'pickup.reissue');
    await db.tx((q) => reissueCredential(q, cfg.credentialPepper, p.tenant.id, uuid(r.params.id, 'id'), p.userId, reason(r.body?.reason), r.requestId));
    return { ok: true };
  });

  const pickupLookup = (r: Req, p: { tenant: { id: string }; branch: { id: string } }) => ({
    tenantId: p.tenant.id, branchId: p.branch.id,
    qr: r.body?.qr ? String(r.body.qr) : undefined,
    orderNumber: r.body?.orderNumber !== undefined && r.body?.orderNumber !== '' ? int(r.body.orderNumber, 'orderNumber', 1, 1e9) : undefined,
    otp: r.body?.otp ? String(r.body.otp).trim() : undefined,
  });
  const pickupResult = (out: any) => {
    if (!out.ok) throw new HttpError(401, 'wrong_otp', `Wrong OTP. ${out.attemptsLeft} attempt(s) left.`, { attemptsLeft: out.attemptsLeft });
    return out;
  };
  router.post('/api/v1/seller/pickup/verify', async (r) => {
    const p = await need(r, 'pickup.collect');
    limiter.check(`pickup:${p.userId}`, 60, 60_000);
    return pickupResult(await db.tx((q) => verifyPickup(q, cfg.credentialPepper, pickupLookup(r, p))));
  });
  router.post('/api/v1/seller/pickup/collect', async (r) => {
    const p = await need(r, 'pickup.collect');
    limiter.check(`pickup:${p.userId}`, 60, 60_000);
    return pickupResult(await db.tx((q) => collectPickup(q, cfg.credentialPepper, pickupLookup(r, p), p.userId)));
  });

  router.get('/api/v1/seller/kitchen', async (r) => {
    const p = await need(r, 'kitchen.view');
    return { serverTime: new Date().toISOString(), slotMinutes: branchSettings(p.branch.settings).slotMinutes, orders: await kitchenOrders(db, p.tenant.id, p.branch.id) };
  });

  // ═════════════ Seller: slots ═════════════
  router.get('/api/v1/seller/slots', async (r) => {
    const p = await need(r, 'orders.view');
    const { start, end } = localDayRange(dateParam(r, p.branch.timezone), p.branch.timezone);
    const rows = (await db.query(`SELECT * FROM time_slots WHERE branch_id = $1 AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at`, [p.branch.id, start.toISOString(), end.toISOString()])).rows;
    return { slots: rows.map((s) => ({ id: s.id, startsAt: s.starts_at, endsAt: s.ends_at, maxPrepPoints: s.max_prep_points, usedPrepPoints: s.used_prep_points, maxPickups: s.max_pickups, usedPickups: s.used_pickups, closed: s.closed, closeReason: s.close_reason })) };
  });
  router.patch('/api/v1/seller/slots/:id', async (r) => {
    const p = await need(r, 'slots.manage');
    const id = uuid(r.params.id, 'id');
    return db.tx(async (q) => {
      const s = (await q.query(`SELECT * FROM time_slots WHERE id = $1 AND branch_id = $2 FOR UPDATE`, [id, p.branch.id])).rows[0];
      if (!s) throw notFound('Slot');
      const closed = r.body?.closed !== undefined ? !!r.body.closed : s.closed;
      // Capacity can be lowered only down to what is already booked (DB CHECK enforces it too).
      const maxPrep = r.body?.maxPrepPoints !== undefined ? Math.max(int(r.body.maxPrepPoints, 'maxPrepPoints', 0, 10000), s.used_prep_points) : s.max_prep_points;
      const maxPick = r.body?.maxPickups !== undefined ? Math.max(int(r.body.maxPickups, 'maxPickups', 0, 1000), s.used_pickups) : s.max_pickups;
      const why = r.body?.reason ? str(r.body.reason, 'reason', { max: 200 }) : null;
      const u = (await q.query(`UPDATE time_slots SET closed = $2, close_reason = $3, max_prep_points = $4, max_pickups = $5 WHERE id = $1 RETURNING *`, [id, closed, closed ? why : null, maxPrep, maxPick])).rows[0];
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'slot.updated', entity: 'time_slot', entityId: id, reason: why, data: { closed, maxPrep, maxPick }, correlationId: r.requestId });
      const { emit } = await import('./modules/audit/audit.ts');
      await emit(q, { tenantId: p.tenant.id, branchId: p.branch.id, type: 'slot.updated', payload: { slotId: id } });
      return { id: u.id, closed: u.closed, maxPrepPoints: u.max_prep_points, maxPickups: u.max_pickups };
    });
  });
  router.post('/api/v1/seller/slots/generate', async (r) => {
    const p = await need(r, 'slots.manage');
    return { created: await generateSlots(db, p.branch as Branch) };
  });

  // ═════════════ Seller: inventory ═════════════
  router.get('/api/v1/seller/inventory', async (r) => {
    const p = await need(r, 'inventory.view');
    return { ingredients: await inventoryOverview(db, p.tenant.id, p.branch) };
  });
  router.post('/api/v1/seller/inventory/adjust', async (r) => {
    const p = await need(r, 'inventory.adjust');
    const kind = String(r.body?.kind ?? '');
    if (!['purchase', 'wastage', 'adjustment', 'opening'].includes(kind)) throw bad('validation', 'kind must be purchase|wastage|adjustment|opening');
    return db.tx(async (q) => {
      const out = await adjustStock(q, {
        tenantId: p.tenant.id, branchId: p.branch.id, ingredientId: uuid(r.body?.ingredientId, 'ingredientId'), kind: kind as any,
        qty: num(r.body?.qty, 'qty', -1e7, 1e7), unit: String(r.body?.unit ?? ''), reason: reason(r.body?.reason), actorId: p.userId,
      });
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: `inventory.${kind}`, entity: 'ingredient', entityId: out.ingredientId, reason: r.body.reason, data: out, correlationId: r.requestId });
      return out;
    });
  });
  router.get('/api/v1/seller/inventory/movements', async (r) => {
    const p = await need(r, 'inventory.view');
    const rows = (await db.query(
      `SELECT m.created_at, m.kind, m.on_hand_delta, m.reserved_delta, m.reason, m.ref_type, m.ref_id, i.name, i.unit, u.name AS actor
         FROM stock_movements m JOIN ingredients i ON i.id = m.ingredient_id LEFT JOIN users u ON u.id = m.actor_id
        WHERE m.branch_id = $1 ORDER BY m.created_at DESC LIMIT 200`, [p.branch.id])).rows;
    return { movements: rows.map((m) => ({ ...m, on_hand_delta: Number(m.on_hand_delta), reserved_delta: Number(m.reserved_delta) })) };
  });

  // ═════════════ Seller: catalog, settings, reports, audit ═════════════
  router.get('/api/v1/seller/products', async (r) => {
    const p = await need(r, 'kitchen.view'); // kitchen needs the list to mark items sold out
    return getMenu(db, p.tenant.id);
  });
  router.patch('/api/v1/seller/products/:id', async (r) => {
    const id = uuid(r.params.id, 'id');
    const b = r.body ?? {};
    // Sold-out / back-in-stock: owner, manager, kitchen. Anything else edits the menu: owner, manager.
    const editsMenu = ['pricePaise', 'prepPoints', 'name', 'description', 'isVeg', 'categoryId', 'offerPct', 'offerLabel', 'offerEndsAt'].some((k) => b[k] !== undefined);
    const p = await need(r, editsMenu ? 'catalog.manage' : 'catalog.availability');
    return db.tx(async (q) => {
      const cur = (await q.query(`SELECT * FROM products WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL FOR UPDATE`, [id, p.tenant.id])).rows[0];
      if (!cur) throw notFound('Product');
      if (b.categoryId !== undefined && !(await q.query(`SELECT 1 FROM categories WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [uuid(b.categoryId, 'categoryId'), p.tenant.id])).rows[0]) throw bad('unknown_category', 'Unknown category');
      const endsAt = b.offerEndsAt === undefined ? cur.offer_ends_at : b.offerEndsAt === null || b.offerEndsAt === '' ? null : new Date(String(b.offerEndsAt));
      if (endsAt && Number.isNaN(endsAt.getTime())) throw bad('validation', 'offerEndsAt must be a date-time');
      const next = {
        available: b.available !== undefined ? !!b.available : cur.available,
        price: b.pricePaise !== undefined ? int(b.pricePaise, 'pricePaise', 0, 10_000_000) : cur.price_paise,
        prep: b.prepPoints !== undefined ? int(b.prepPoints, 'prepPoints', 0, 1000) : cur.prep_points,
        name: b.name !== undefined ? str(b.name, 'name', { max: 80 }) : cur.name,
        description: b.description !== undefined ? str(b.description, 'description', { min: 0, max: 300 }) : cur.description,
        isVeg: b.isVeg !== undefined ? !!b.isVeg : cur.is_veg,
        categoryId: b.categoryId !== undefined ? b.categoryId : cur.category_id,
        offerPct: b.offerPct !== undefined ? int(b.offerPct, 'offerPct', 0, 90) : cur.offer_pct,
        offerLabel: b.offerLabel !== undefined ? (b.offerLabel ? str(b.offerLabel, 'offerLabel', { max: 40 }) : null) : cur.offer_label,
        offerEndsAt: endsAt ? new Date(endsAt).toISOString() : null,
      };
      await q.query(
        `UPDATE products SET available = $2, price_paise = $3, prep_points = $4, name = $5, description = $6, is_veg = $7, category_id = $8,
                offer_pct = $9, offer_label = $10, offer_ends_at = $11 WHERE id = $1`,
        [id, next.available, next.price, next.prep, next.name, next.description, next.isVeg, next.categoryId, next.offerPct, next.offerLabel, next.offerEndsAt]);
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'product.updated', entity: 'product', entityId: id,
        data: { before: { available: cur.available, price: cur.price_paise, prep: cur.prep_points, name: cur.name, offerPct: cur.offer_pct }, after: next }, correlationId: r.requestId });
      await emit(q, { tenantId: p.tenant.id, branchId: p.branch.id, type: 'menu.updated', payload: { productId: id, available: next.available } });
      return { id, ...next };
    });
  });
  // Menu editor: add a new item (with optional sizes and add-ons) or a new category.
  router.post('/api/v1/seller/categories', async (r) => {
    const p = await need(r, 'catalog.manage');
    const name = str(r.body?.name, 'name', { max: 40 });
    return db.tx(async (q) => {
      const c = (await q.query(`INSERT INTO categories(tenant_id, name, sort) VALUES ($1,$2,(SELECT COALESCE(MAX(sort),0)+1 FROM categories WHERE tenant_id = $1)) RETURNING id, name, sort`, [p.tenant.id, name])).rows[0];
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'category.created', entity: 'category', entityId: c.id, data: { name } });
      return c;
    });
  });
  router.post('/api/v1/seller/products', async (r) => {
    const p = await need(r, 'catalog.manage');
    const b = r.body ?? {};
    const name = str(b.name, 'name', { max: 80 });
    const price = int(b.pricePaise, 'pricePaise', 0, 10_000_000);
    const prep = b.prepPoints !== undefined ? int(b.prepPoints, 'prepPoints', 0, 1000) : 1; // plates per unit
    const variants = (Array.isArray(b.variants) ? b.variants : []).slice(0, 10).map((v: any, i: number) => ({ name: str(v?.name, `variants[${i}].name`, { max: 40 }), delta: int(v?.priceDeltaPaise ?? 0, `variants[${i}].priceDeltaPaise`, -10_000_000, 10_000_000), prep: int(v?.prepPointsDelta ?? 0, `variants[${i}].prepPointsDelta`, -1000, 1000) }));
    const addons = (Array.isArray(b.addons) ? b.addons : []).slice(0, 20).map((a: any, i: number) => ({ name: str(a?.name, `addons[${i}].name`, { max: 40 }), price: int(a?.pricePaise ?? 0, `addons[${i}].pricePaise`, 0, 10_000_000) }));
    return db.tx(async (q) => {
      let categoryId = b.categoryId ? uuid(b.categoryId, 'categoryId') : null;
      if (categoryId && !(await q.query(`SELECT 1 FROM categories WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL`, [categoryId, p.tenant.id])).rows[0]) throw bad('unknown_category', 'Unknown category');
      if (!categoryId && b.newCategory) categoryId = (await q.query(`INSERT INTO categories(tenant_id, name, sort) VALUES ($1,$2,(SELECT COALESCE(MAX(sort),0)+1 FROM categories WHERE tenant_id = $1)) RETURNING id`, [p.tenant.id, str(b.newCategory, 'newCategory', { max: 40 })])).rows[0].id;
      // SKU from the name, made unique within the store.
      const stem = name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 20) || 'ITEM';
      let sku = stem;
      for (let n = 2; (await q.query(`SELECT 1 FROM products WHERE tenant_id = $1 AND sku = $2`, [p.tenant.id, sku])).rows[0]; n++) sku = `${stem}-${n}`;
      const prod = (await q.query(
        `INSERT INTO products(tenant_id, category_id, sku, name, description, is_veg, price_paise, prep_points, available, sort, offer_pct, offer_label)
         VALUES ($1,$2,$3,$4,$5,$6,$7,$8,true,(SELECT COALESCE(MAX(sort),0)+1 FROM products WHERE tenant_id = $1),$9,$10) RETURNING id, sku`,
        [p.tenant.id, categoryId, sku, name, b.description ? str(b.description, 'description', { min: 0, max: 300 }) : '', b.isVeg !== false, price, prep,
         b.offerPct ? int(b.offerPct, 'offerPct', 0, 90) : 0, b.offerLabel ? str(b.offerLabel, 'offerLabel', { max: 40 }) : null])).rows[0];
      for (const [i, v] of variants.entries()) await q.query(`INSERT INTO product_variants(tenant_id, product_id, name, price_delta_paise, prep_points_delta, sort) VALUES ($1,$2,$3,$4,$5,$6)`, [p.tenant.id, prod.id, v.name, v.delta, v.prep, i]);
      for (const a of addons) await q.query(`INSERT INTO addons(tenant_id, product_id, name, price_paise) VALUES ($1,$2,$3,$4)`, [p.tenant.id, prod.id, a.name, a.price]);
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'product.created', entity: 'product', entityId: prod.id, data: { name, price, variants, addons } });
      await emit(q, { tenantId: p.tenant.id, branchId: p.branch.id, type: 'menu.updated', payload: { productId: prod.id } });
      return { id: prod.id, sku: prod.sku };
    });
  });
  router.post('/api/v1/seller/products/:id/archive', async (r) => {
    // Remove from the menu. Past orders keep their snapshots.
    const p = await need(r, 'catalog.manage');
    const id = uuid(r.params.id, 'id');
    return db.tx(async (q) => {
      const row = (await q.query(`UPDATE products SET deleted_at = now(), available = false WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL RETURNING name`, [id, p.tenant.id])).rows[0];
      if (!row) throw notFound('Product');
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'product.archived', entity: 'product', entityId: id, data: { name: row.name } });
      return { ok: true };
    });
  });

  // Kitchen / manager / owner rejects an order it cannot make: cancelled with an automatic refund,
  // optionally marking the missing items sold out in the same step.
  router.post('/api/v1/seller/orders/:id/reject', async (r) => {
    const p = await need(r, 'orders.reject');
    const id = uuid(r.params.id, 'id');
    const why = reason(r.body?.reason);
    const soldOut: string[] = Array.isArray(r.body?.soldOutProductIds) ? [...new Set(r.body.soldOutProductIds.map((x: unknown, i: number) => uuid(x, `soldOutProductIds[${i}]`)))] as string[] : [];
    return db.tx(async (q) => {
      const o = (await q.query(`SELECT status, order_number FROM orders WHERE id = $1 AND tenant_id = $2 AND branch_id = $3`, [id, p.tenant.id, p.branch.id])).rows[0];
      if (!o) throw notFound('Order');
      if (!['pending_payment', 'confirmed', 'preparing'].includes(o.status)) throw conflict('cannot_reject', 'Only new or cooking orders can be rejected');
      const out = await cancelOrder(q, { tenantId: p.tenant.id, orderId: id, actorId: p.userId, reason: `Rejected by the stall: ${why}`, byCustomer: false, correlationId: r.requestId });
      const marked: string[] = [];
      for (const pid of soldOut) {
        const row = (await q.query(`UPDATE products SET available = false WHERE id = $1 AND tenant_id = $2 AND deleted_at IS NULL RETURNING name`, [pid, p.tenant.id])).rows[0];
        if (row) { marked.push(row.name); await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'product.sold_out', entity: 'product', entityId: pid, reason: `Order #${o.order_number} rejected`, correlationId: r.requestId }); }
      }
      if (marked.length) await emit(q, { tenantId: p.tenant.id, branchId: p.branch.id, type: 'menu.updated', payload: { soldOut: marked } });
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'order.rejected', entity: 'order', entityId: id, reason: why, data: { soldOut: marked, refundId: out.refund?.id ?? null }, correlationId: r.requestId });
      return { status: out.order.status, refund: out.refund ? { id: out.refund.id, status: out.refund.status, amountPaise: out.refund.amount_paise } : null, soldOut: marked };
    });
  });
  router.post('/api/v1/seller/recipes', async (r) => {
    // New recipe version; existing orders keep the version they were confirmed with.
    const p = await need(r, 'catalog.manage');
    const productId = uuid(r.body?.productId, 'productId');
    const variantId = r.body?.variantId ? uuid(r.body.variantId, 'variantId') : null;
    if (!Array.isArray(r.body?.items) || !r.body.items.length) throw bad('validation', 'items required');
    const items = r.body.items.map((it: any, i: number) => ({ ingredientId: uuid(it?.ingredientId, `items[${i}].ingredientId`), qty: num(it?.qty, `items[${i}].qty`, 0.001, 1e6) }));
    return db.tx(async (q) => {
      const prod = (await q.query(`SELECT id FROM products WHERE id = $1 AND tenant_id = $2`, [productId, p.tenant.id])).rows[0];
      if (!prod) throw notFound('Product');
      const ings = (await q.query(`SELECT id FROM ingredients WHERE tenant_id = $1 AND id = ANY($2::uuid[])`, [p.tenant.id, items.map((i: any) => i.ingredientId)])).rows;
      if (ings.length !== new Set(items.map((i: any) => i.ingredientId)).size) throw bad('unknown_ingredient', 'Unknown ingredient for this store');
      let rec = (await q.query(`SELECT * FROM recipes WHERE product_id = $1 AND variant_id IS NOT DISTINCT FROM $2 FOR UPDATE`, [productId, variantId])).rows[0];
      if (!rec) rec = (await q.query(`INSERT INTO recipes(tenant_id, product_id, variant_id) VALUES ($1,$2,$3) RETURNING *`, [p.tenant.id, productId, variantId])).rows[0];
      const v = (await q.query(`INSERT INTO recipe_versions(tenant_id, recipe_id, version, created_by) VALUES ($1,$2,(SELECT COALESCE(MAX(version),0)+1 FROM recipe_versions WHERE recipe_id = $2),$3) RETURNING *`, [p.tenant.id, rec.id, p.userId])).rows[0];
      for (const it of items) await q.query(`INSERT INTO recipe_items(recipe_version_id, ingredient_id, qty) VALUES ($1,$2,$3)`, [v.id, it.ingredientId, it.qty]);
      await q.query(`UPDATE recipes SET current_version_id = $2 WHERE id = $1`, [rec.id, v.id]);
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'recipe.versioned', entity: 'recipe', entityId: rec.id, data: { version: v.version, items } });
      return { recipeId: rec.id, version: v.version, recipeVersionId: v.id };
    });
  });
  router.get('/api/v1/seller/settings', async (r) => {
    const p = await need(r, 'orders.view');
    return { settings: branchSettings(p.branch.settings), timezone: p.branch.timezone };
  });
  router.patch('/api/v1/seller/settings', async (r) => {
    const p = await need(r, 'settings.manage');
    let patch;
    try { patch = validateSettingsPatch(r.body ?? {}); } catch (e: any) { throw bad('validation', e.message); }
    return db.tx(async (q) => {
      const b = (await q.query(`UPDATE branches SET settings = settings || $2::jsonb WHERE id = $1 RETURNING settings`, [p.branch.id, JSON.stringify(patch)])).rows[0];
      await audit(q, { tenantId: p.tenant.id, actorId: p.userId, action: 'settings.updated', entity: 'branch', entityId: p.branch.id, data: patch, correlationId: r.requestId });
      return { settings: branchSettings(b.settings) };
    });
  });
  router.get('/api/v1/seller/reports/daily', async (r) => {
    const p = await need(r, 'reports.view');
    return dailyReport(db, p.tenant.id, p.branch, dateParam(r, p.branch.timezone));
  });
  router.get('/api/v1/seller/reports/inventory', async (r) => {
    const p = await need(r, 'reports.view');
    return { rows: await inventoryReport(db, p.tenant.id, p.branch.id, dateParam(r, p.branch.timezone), p.branch.timezone) };
  });
  router.get('/api/v1/seller/audit', async (r) => {
    const p = await need(r, 'staff.manage');
    const rows = (await db.query(`SELECT a.at, a.action, a.entity, a.entity_id, a.reason, a.data, u.name AS actor FROM audit_logs a LEFT JOIN users u ON u.id = a.actor_id WHERE a.tenant_id = $1 ORDER BY a.at DESC LIMIT 200`, [p.tenant.id])).rows;
    return { entries: rows };
  });
  router.get('/api/v1/seller/store-qr.svg', async (r, res) => {
    const p = await need(r, 'orders.view');
    const url = `${cfg.phoneUrl}/s/${p.tenant.slug}${r.query.get('walkin') ? '?walkin=1' : ''}`;
    res.writeHead(200, { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store', ...SECURITY_HEADERS });
    res.end(await qrSvg(url));
  });

  // ═════════════ Platform admin ═════════════
  router.get('/api/v1/admin/tenants', async (r) => {
    await needAdmin(r);
    const rows = (await db.query(
      `SELECT t.id, t.slug, t.name, t.status, t.plan, t.created_at,
              (SELECT COUNT(*)::int FROM orders o WHERE o.tenant_id = t.id AND o.created_at > now() - interval '7 days') AS orders_7d,
              (SELECT COUNT(*)::int FROM branches b WHERE b.tenant_id = t.id) AS branches
         FROM tenants t ORDER BY t.created_at`)).rows; // counts only — no tenant business data by default
    return { tenants: rows };
  });
  router.post('/api/v1/admin/tenants', async (r) => {
    const admin = await needAdmin(r);
    const slug = str(r.body?.slug, 'slug', { min: 2, max: 49, pattern: /^[a-z0-9][a-z0-9-]+$/ });
    const name = str(r.body?.name, 'name', { max: 80 });
    const ownerPhone = phone(r.body?.owner?.phone, 'owner.phone');
    const ownerName = str(r.body?.owner?.name, 'owner.name', { max: 60 });
    const ownerPassword = str(r.body?.owner?.password, 'owner.password', { min: 8, max: 100 });
    return db.tx(async (q) => {
      if ((await q.query(`SELECT 1 FROM tenants WHERE slug = $1`, [slug])).rows[0]) throw bad('slug_taken', 'That store URL is taken');
      const t = (await q.query(`INSERT INTO tenants(slug, name) VALUES ($1,$2) RETURNING *`, [slug, name])).rows[0];
      const b = (await q.query(`INSERT INTO branches(tenant_id, name, address, settings) VALUES ($1,$2,$3,'{}') RETURNING *`, [t.id, str(r.body?.branchName ?? 'Main', 'branchName', { max: 80 }), r.body?.address ? str(r.body.address, 'address', { max: 200 }) : null])).rows[0];
      let u = (await q.query(`SELECT * FROM users WHERE phone = $1`, [ownerPhone])).rows[0];
      if (!u) u = (await q.query(`INSERT INTO users(phone, name, password_hash) VALUES ($1,$2,$3) RETURNING *`, [ownerPhone, ownerName, hashPassword(ownerPassword)])).rows[0];
      await q.query(`INSERT INTO memberships(tenant_id, branch_id, user_id, role) VALUES ($1,$2,$3,'owner')`, [t.id, b.id, u.id]);
      await generateSlots(q, b);
      await audit(q, { tenantId: t.id, actorId: admin.userId, action: 'tenant.onboarded', entity: 'tenant', entityId: t.id, data: { slug, ownerUserId: u.id } });
      return { id: t.id, slug, branchId: b.id };
    });
  });
  for (const [path, status] of [['suspend', 'suspended'], ['activate', 'active']] as const) {
    router.post(`/api/v1/admin/tenants/:id/${path}`, async (r) => {
      const admin = await needAdmin(r);
      const id = uuid(r.params.id, 'id');
      return db.tx(async (q) => {
        const t = (await q.query(`UPDATE tenants SET status = $2 WHERE id = $1 RETURNING id, status`, [id, status])).rows[0];
        if (!t) throw notFound('Tenant');
        await audit(q, { tenantId: id, actorId: admin.userId, action: `tenant.${path}`, entity: 'tenant', entityId: id, reason: r.body?.reason ? String(r.body.reason).slice(0, 300) : null });
        return t;
      });
    });
  }
  router.patch('/api/v1/admin/tenants/:id', async (r) => {
    const admin = await needAdmin(r);
    const id = uuid(r.params.id, 'id');
    const name = r.body?.name ? str(r.body.name, 'name', { max: 80 }) : null;
    const plan = r.body?.plan ? str(r.body.plan, 'plan', { max: 30 }) : null;
    return db.tx(async (q) => {
      const t = (await q.query(`UPDATE tenants SET name = COALESCE($2, name), plan = COALESCE($3, plan) WHERE id = $1 RETURNING id, slug, name, plan, status`, [id, name, plan])).rows[0];
      if (!t) throw notFound('Tenant');
      await audit(q, { tenantId: id, actorId: admin.userId, action: 'tenant.updated', entity: 'tenant', entityId: id, data: { name, plan } });
      return t;
    });
  });
  router.post('/api/v1/admin/tenants/:id/support-access', async (r) => {
    const admin = await needAdmin(r);
    const id = uuid(r.params.id, 'id');
    const minutes = int(r.body?.minutes ?? 60, 'minutes', 5, 240);
    const why = reason(r.body?.reason);
    return db.tx(async (q) => {
      if (!(await q.query(`SELECT 1 FROM tenants WHERE id = $1`, [id])).rows[0]) throw notFound('Tenant');
      const g = (await q.query(`INSERT INTO support_access_grants(tenant_id, user_id, reason, expires_at) VALUES ($1,$2,$3, now() + make_interval(mins => $4)) RETURNING id, expires_at`, [id, admin.userId, why, minutes])).rows[0];
      await audit(q, { tenantId: id, actorId: admin.userId, action: 'support.access_granted', entity: 'tenant', entityId: id, reason: why, data: { minutes, grantId: g.id } });
      return { grantId: g.id, expiresAt: g.expires_at };
    });
  });
  router.get('/api/v1/admin/system/health', async (r) => {
    await needAdmin(r);
    const [outbox, webhooks, refunds, holds] = await Promise.all([
      db.query(`SELECT COUNT(*)::int AS n, MIN(created_at) AS oldest FROM outbox_events WHERE published_at IS NULL`),
      db.query(`SELECT COUNT(*)::int AS n FROM payment_webhook_events WHERE processed_at IS NULL`),
      db.query(`SELECT status, COUNT(*)::int AS n FROM refunds GROUP BY status`),
      db.query(`SELECT COUNT(*)::int AS n FROM slot_reservations WHERE status = 'held'`),
    ]);
    return {
      ok: true, db: db.kind, gateway: gateway.name, uptimeSec: Math.round((Date.now() - startedAt.getTime()) / 1000), jobs: jobState,
      outboxBacklog: outbox.rows[0], unprocessedWebhooks: webhooks.rows[0].n, refunds: refunds.rows, activeHolds: holds.rows[0].n,
      memory: process.memoryUsage().rss,
    };
  });

  // ═════════════ Mock gateway (development only) ═════════════
  if (gateway.name === 'mock') {
    const mock = gateway as MockGateway;
    router.get('/mock-gateway/checkout/:gw', async (r, res) => {
      const o = mock.orders.get(r.params.gw);
      if (!o) throw notFound('Mock checkout');
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
      res.end(`<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>Test payment</title><link rel="stylesheet" href="/assets/shared/app.css"></head>
<body class="mock-gw"><main class="card narrow"><p class="eyebrow">TEST MODE · no real money</p><h1>Pay ₹${(o.amountPaise / 100).toFixed(2)}</h1>
<p class="muted">This stands in for the Razorpay checkout during development. Choosing an outcome sends a signed webhook to the server, exactly like the real gateway.</p>
<div class="stack"><button class="btn primary big" data-outcome="success">Pay successfully</button>
<button class="btn ghost" data-outcome="failure">Simulate failed payment</button></div><p id="msg" class="muted" role="status"></p></main>
<script type="module" src="/assets/shared/mock-checkout.js" data-gw="${o.id}"></script></body></html>`);
    });
    router.post('/mock-gateway/:gw/pay', async (r) => {
      const outcome = r.body?.outcome === 'failure' ? 'failure' : 'success';
      await mock.pay(r.params.gw, outcome);
      const row = (await db.query(`SELECT o.id, t.slug FROM payments p JOIN orders o ON o.id = p.order_id JOIN tenants t ON t.id = o.tenant_id WHERE p.gateway_order_id = $1`, [r.params.gw])).rows[0];
      return { ok: true, returnUrl: row ? `/s/${row.slug}/o/${row.id}` : '/' };
    });
  }

  // ═════════════ Static PWAs ═════════════
  async function serveFile(res: ServerResponse, rel: string, cache = 'no-cache') {
    const full = normalize(join(WEB_ROOT, rel));
    if (!full.startsWith(normalize(WEB_ROOT))) throw notFound();
    try {
      const st = await stat(full);
      if (!st.isFile()) throw new Error();
    } catch { throw notFound('File'); }
    const body = await readFile(full);
    const extra: Record<string, string> = rel.endsWith('sw.js') ? { 'Service-Worker-Allowed': '/' } : {};
    res.writeHead(200, { 'Content-Type': MIME[extname(full)] ?? 'application/octet-stream', 'Cache-Control': cache, ...extra, ...SECURITY_HEADERS });
    res.end(body);
  }
  function staticRoute(path: string): string | null {
    if (path === '/' ) return 'index.html';
    if (path === '/sw.js') return 'sw.js';
    if (path === '/manifest.webmanifest') return 'manifest.webmanifest';
    if (/^\/s\/[a-z0-9-]+(\/o\/[0-9a-f-]{36})?\/?$/.test(path) || /^\/pay\/[0-9a-f-]{36}\/?$/.test(path)) return 'customer/index.html';
    if (path === '/pos' || path === '/pos/') return 'seller/index.html';
    if (path === '/kds' || path === '/kds/') return 'kitchen/index.html';
    if (path === '/admin' || path === '/admin/') return 'admin/index.html';
    if (path.startsWith('/assets/')) return path.slice('/assets/'.length);
    return null;
  }

  // ═════════════ Request handling ═════════════
  async function handle(req: IncomingMessage, res: ServerResponse) {
    const started = performance.now();
    const url = new URL(req.url ?? '/', 'http://local');
    const requestId = newRequestId(req.headers);
    const method = req.method ?? 'GET';
    try {
      const m = router.match(method, url.pathname);
      if (m === 'method') throw new HttpError(405, 'method_not_allowed', 'Method not allowed');
      if (!m) {
        const file = method === 'GET' ? staticRoute(url.pathname) : null;
        if (!file) throw notFound('Page');
        await serveFile(res, file);
        return;
      }
      const raw = method === 'GET' ? Buffer.alloc(0) : await readBody(req);
      let body: any = {};
      if (raw.length) {
        try { body = JSON.parse(raw.toString('utf8')); } catch { throw bad('bad_json', 'Request body must be JSON'); }
      }
      const r: Req = { method, path: url.pathname, params: m.params, query: url.searchParams, headers: req.headers, raw, body, ip: clientIp(req), requestId };
      const out = await m.handler(r, res);
      if (!res.headersSent) sendJson(res, method === 'POST' ? 201 : 200, out, requestId);
    } catch (err: any) {
      const status = err instanceof HttpError ? err.status : err?.status && typeof err.status === 'number' ? err.status : 500;
      if (status >= 500) log('error', 'request_failed', { requestId, path: url.pathname, err: String(err?.stack ?? err) });
      const isPage = method === 'GET' && !url.pathname.startsWith('/api/') && status === 404;
      if (isPage) {
        res.writeHead(404, { 'Content-Type': 'text/html; charset=utf-8', ...SECURITY_HEADERS });
        res.end('<!doctype html><title>Not found</title><p style="font-family:sans-serif">Page not found. <a href="/">Home</a></p>');
      } else {
        sendJson(res, status, { error: { code: err?.code ?? 'internal', message: status >= 500 ? 'Something went wrong. Please try again.' : err.message, details: err?.details, requestId } }, requestId);
      }
    } finally {
      if (url.pathname.startsWith('/api/')) log('info', 'http', { requestId, method, path: url.pathname, status: res.statusCode, ms: Math.round(performance.now() - started) });
    }
  }

  const server = createServer((req, res) => { void handle(req, res); });

  // ═════════════ Realtime (Socket.IO) ═════════════
  const io = new IOServer(server, { serveClient: true, cors: { origin: false } });
  io.use(async (socket, next) => {
    try {
      const a = socket.handshake.auth ?? {};
      if (a.token) {
        const p = await authenticate(db, String(a.token), a.tenant ? String(a.tenant) : undefined);
        if (!p?.branch || !p.permissions.has('kitchen.view') && !p.permissions.has('orders.view')) return next(new Error('unauthorized'));
        // Rooms are decided by the server from the verified membership — never by the client.
        socket.join(`b:${p.branch.id}`);
        return next();
      }
      if (a.orderId && a.key && isUuid(a.orderId)) {
        await customerOrderView(db, cfg.credentialPepper, String(a.orderId), String(a.key));
        socket.join(`o:${a.orderId}`);
        return next();
      }
      next(new Error('unauthorized'));
    } catch { next(new Error('unauthorized')); }
  });

  // ═════════════ Workers ═════════════
  const jobState: Record<string, { lastRun?: string; lastResult?: unknown; lastError?: string; runs: number }> = {};
  const running = new Set<string>();
  async function runJob(name: string, fn: () => Promise<unknown>) {
    if (running.has(name)) return; // no overlapping runs of the same job
    running.add(name);
    const st = (jobState[name] ??= { runs: 0 });
    try {
      st.lastResult = await fn(); st.lastError = undefined;
    } catch (e: any) {
      st.lastError = String(e?.message ?? e);
      log('error', 'job_failed', { job: name, err: st.lastError });
    } finally {
      st.runs++; st.lastRun = new Date().toISOString(); running.delete(name);
    }
  }
  async function publishOutbox() {
    const rows = (await db.query(
      `SELECT e.*, COALESCE(e.branch_id, o.branch_id) AS b FROM outbox_events e LEFT JOIN orders o ON o.id = e.order_id
        WHERE e.published_at IS NULL ORDER BY e.id LIMIT 200`)).rows;
    for (const e of rows) {
      const payload = { type: e.type, ...e.payload, at: e.created_at };
      if (e.b) io.to(`b:${e.b}`).emit('event', payload);
      if (e.order_id) io.to(`o:${e.order_id}`).emit('event', { type: e.type, orderId: e.order_id, status: e.payload?.status, at: e.created_at });
    }
    if (rows.length) await db.query(`UPDATE outbox_events SET published_at = now(), attempts = attempts + 1 WHERE id = ANY($1::bigint[])`, [rows.map((r) => r.id)]);
    return rows.length;
  }
  async function ensureSlots() {
    const branches = (await db.query(`SELECT b.* FROM branches b JOIN tenants t ON t.id = b.tenant_id WHERE t.status = 'active'`)).rows;
    let n = 0;
    for (const b of branches) n += await generateSlots(db, b);
    return n;
  }
  const jobs = {
    expireHolds: () => runJob('reservation_expiry', () => expireHolds(db)),
    noShows: () => runJob('no_show_detection', () => detectNoShows(db)),
    outbox: () => runJob('outbox_publisher', publishOutbox),
    reconcile: () => runJob('payment_reconciliation', () => reconcilePayments(pay)),
    refunds: () => runJob('refund_processor', () => processRefunds(pay)),
    slots: () => runJob('slot_generation', ensureSlots),
  };
  const timers: NodeJS.Timeout[] = [];
  function startJobs() {
    const every = (ms: number, f: () => unknown) => timers.push(setInterval(f, ms));
    every(cfg.jobs.expiryMs, jobs.expireHolds);
    every(cfg.jobs.noShowMs, jobs.noShows);
    every(cfg.jobs.outboxMs, jobs.outbox);
    every(cfg.jobs.reconcileMs, jobs.reconcile);
    every(Math.min(cfg.jobs.reconcileMs, 30_000), jobs.refunds);
    every(cfg.jobs.slotGenMs, jobs.slots);
    every(60_000, () => limiter.sweep());
  }

  return {
    db, cfg, server, io, gateway, router, jobs, pay,
    async listen(port = cfg.port) {
      await jobs.slots();
      if (cfg.jobs.enabled) startJobs();
      await new Promise<void>((res) => server.listen(port, res));
      const addr = server.address();
      return typeof addr === 'object' && addr ? addr.port : port;
    },
    async close() {
      timers.forEach(clearInterval);
      await new Promise<void>((res) => io.close(() => res())); // also closes the HTTP server
      if (!opts.db) await db.close();
    },
  };
}
