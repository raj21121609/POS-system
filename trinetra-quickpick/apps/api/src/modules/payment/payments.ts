// PaymentModule (TDR §9). A browser redirect or screenshot is never proof of payment:
// orders are confirmed only from a signature-verified webhook or a server-side query
// to the gateway API, after matching amount, currency and order mapping.

import type { Db, Q } from '../../db/db.ts';
import type { IncomingHttpHeaders } from 'node:http';
import type { PaymentGateway, NormalizedEvent } from './gateway.ts';
import { confirmAfterPayment } from '../order/orders.ts';
import { audit, emit } from '../audit/audit.ts';
import { HttpError, conflict, notFound } from '../../lib/util.ts';

export type PaymentDeps = { db: Db; gateway: PaymentGateway; pepper: string };

/** Create (or return the open) gateway order for a pending order. Amount comes from the DB. */
export async function createPayment(d: PaymentDeps, tenantId: string, orderId: string) {
  const ctx = (await d.db.query(
    `SELECT o.*, t.name AS store_name,
            (SELECT expires_at FROM slot_reservations r WHERE r.order_id = o.id AND r.status = 'held') AS hold_expires
       FROM orders o JOIN tenants t ON t.id = o.tenant_id WHERE o.id = $1 AND o.tenant_id = $2`, [orderId, tenantId])).rows[0];
  if (!ctx) throw notFound('Order');
  if (ctx.status !== 'pending_payment') throw conflict('not_payable', `Order is ${ctx.status}`);
  if (!ctx.hold_expires || new Date(ctx.hold_expires) < new Date()) throw conflict('hold_expired', 'Your slot hold expired. Please place the order again.');

  const open = (await d.db.query(`SELECT * FROM payments WHERE order_id = $1 AND status IN ('created','pending')`, [orderId])).rows[0];
  const details = (p: any) => ({
    paymentId: p.id, holdExpiresAt: ctx.hold_expires,
    checkout: d.gateway.checkoutDetails({ gatewayOrderId: p.gateway_order_id, amountPaise: p.amount_paise, currency: p.currency, orderId, storeName: ctx.store_name }),
  });
  if (open) return details(open);

  const g = await d.gateway.createOrder({ amountPaise: ctx.total_paise, currency: ctx.currency, receipt: `qp-${ctx.order_number}-${orderId.slice(0, 8)}`, notes: { orderId, tenantId } });
  const ins = (await d.db.query(
    `INSERT INTO payments(tenant_id, order_id, gateway, gateway_order_id, amount_paise, currency, status) VALUES ($1,$2,$3,$4,$5,$6,'created')
     ON CONFLICT DO NOTHING RETURNING *`, [tenantId, orderId, d.gateway.name, g.gatewayOrderId, ctx.total_paise, ctx.currency])).rows[0];
  if (ins) return details(ins);
  // A concurrent request opened a payment first: return that one.
  const winner = (await d.db.query(`SELECT * FROM payments WHERE order_id = $1 AND status IN ('created','pending')`, [orderId])).rows[0];
  if (!winner) throw conflict('payment_race', 'Please retry');
  return details(winner);
}

/** Webhook entry point: verify signature on the raw body → persist event id → process once. */
export async function handleWebhook(d: PaymentDeps, raw: Buffer, headers: IncomingHttpHeaders) {
  const ev = d.gateway.parseWebhook(raw, headers); // throws 401 on bad signature
  const ins = (await d.db.query(
    `INSERT INTO payment_webhook_events(gateway, event_id, event_type, payload) VALUES ($1,$2,$3,$4)
     ON CONFLICT (gateway, event_id) DO NOTHING RETURNING id`, [d.gateway.name, ev.eventId, ev.rawType, raw.toString('utf8')])).rows[0];
  let eventRowId = ins?.id as string | undefined;
  if (!eventRowId) {
    const prev = (await d.db.query(`SELECT id, processed_at, result FROM payment_webhook_events WHERE gateway = $1 AND event_id = $2`, [d.gateway.name, ev.eventId])).rows[0];
    if (prev.processed_at) return { duplicate: true, result: prev.result };
    eventRowId = prev.id; // earlier attempt crashed before finishing: safe to reprocess
  }
  const result = await applyEvent(d, ev);
  await d.db.query(`UPDATE payment_webhook_events SET processed_at = now(), result = $2 WHERE id = $1`, [eventRowId, result]);
  return { duplicate: false, result };
}

async function applyEvent(d: PaymentDeps, ev: NormalizedEvent): Promise<string> {
  if (ev.type === 'ignored') return 'ignored';
  if (ev.type === 'refund.processed' || ev.type === 'refund.failed') return applyRefundEvent(d.db, ev);
  if (!ev.gatewayOrderId || !ev.gatewayPaymentId) return 'missing_ids';
  if (ev.type === 'payment.captured') return recordCapture(d, ev.gatewayOrderId, ev.gatewayPaymentId, ev.amountPaise!, ev.currency ?? 'INR', 'webhook');
  // payment.failed: record it; the order stays payable until its hold expires (customer may retry).
  return d.db.tx(async (q) => {
    const p = (await q.query(`SELECT * FROM payments WHERE gateway = $1 AND gateway_order_id = $2 FOR UPDATE`, [d.gateway.name, ev.gatewayOrderId])).rows[0];
    if (!p) return 'unknown_order';
    if (p.status !== 'created' && p.status !== 'pending') return `ignored_failed_on_${p.status}`; // out-of-order: capture wins
    await q.query(`UPDATE payments SET status = 'failed', failure_reason = $2, updated_at = now() WHERE id = $1`, [p.id, ev.failureReason ?? 'failed']);
    await emit(q, { tenantId: p.tenant_id, orderId: p.order_id, type: 'order.updated', payload: { orderId: p.order_id, paymentStatus: 'failed' } });
    return 'payment_failed_recorded';
  });
}

/**
 * Record a verified capture and confirm the order — idempotent and transactional.
 * Called from a verified webhook or from a server-side gateway query (reconciliation).
 */
export async function recordCapture(d: PaymentDeps, gatewayOrderId: string, gatewayPaymentId: string, amountPaise: number, currency: string, source: string) {
  return d.db.tx(async (q) => {
    const p = (await q.query(`SELECT * FROM payments WHERE gateway = $1 AND gateway_order_id = $2 FOR UPDATE`, [d.gateway.name, gatewayOrderId])).rows[0];
    if (!p) return 'unknown_order';
    if (p.gateway_payment_id === gatewayPaymentId && !['created', 'pending', 'failed', 'expired'].includes(p.status)) return 'already_captured';
    if (p.gateway_payment_id && p.gateway_payment_id !== gatewayPaymentId && p.status === 'captured') {
      // A second, different capture on the same gateway order — record it and refund it.
      const extra = (await q.query(
        `INSERT INTO payments(tenant_id, order_id, gateway, gateway_order_id, gateway_payment_id, amount_paise, currency, status, captured_at)
         VALUES ($1,$2,$3,$4,$5,$6,$7,'captured',now()) ON CONFLICT DO NOTHING RETURNING id`,
        [p.tenant_id, p.order_id, d.gateway.name, `${gatewayOrderId}#${gatewayPaymentId}`, gatewayPaymentId, amountPaise, currency])).rows[0];
      if (!extra) return 'already_captured';
      await confirmAfterPayment(q, d.pepper, p.order_id, extra.id);
      return 'duplicate_capture_refunded';
    }
    if (amountPaise !== p.amount_paise || currency !== p.currency) {
      await audit(q, { tenantId: p.tenant_id, action: 'payment.amount_mismatch', entity: 'payment', entityId: p.id, data: { expected: p.amount_paise, got: amountPaise, currency, source } });
      await emit(q, { tenantId: p.tenant_id, orderId: p.order_id, type: 'order.updated', payload: { orderId: p.order_id, alert: 'payment_mismatch' } });
      return 'amount_mismatch';
    }
    await q.query(
      `UPDATE payments SET status = 'captured', gateway_payment_id = $2, captured_at = now(), failure_reason = NULL, updated_at = now() WHERE id = $1`,
      [p.id, gatewayPaymentId]);
    const r = await confirmAfterPayment(q, d.pepper, p.order_id, p.id);
    return r.outcome;
  });
}

async function applyRefundEvent(db: Db, ev: NormalizedEvent) {
  if (!ev.gatewayRefundId) return 'missing_ids';
  return db.tx(async (q) => {
    const r = (await q.query(`SELECT * FROM refunds WHERE gateway_refund_id = $1 FOR UPDATE`, [ev.gatewayRefundId])).rows[0];
    if (!r) return 'unknown_refund';
    if (r.status === 'processed') return 'already_processed';
    await settleRefund(q, r, ev.type === 'refund.processed' ? 'processed' : 'failed', ev.rawType);
    return `refund_${ev.type === 'refund.processed' ? 'processed' : 'failed'}`;
  });
}

async function settleRefund(q: Q, r: any, status: 'processed' | 'failed' | 'processing', note?: string) {
  await q.query(`UPDATE refunds SET status = $2, last_error = $3, updated_at = now() WHERE id = $1`, [r.id, status, status === 'failed' ? note ?? 'failed' : null]);
  if (status === 'processing') return;
  const totals = (await q.query(
    `SELECT p.amount_paise, COALESCE(SUM(r.amount_paise) FILTER (WHERE r.status = 'processed'),0)::int AS done,
            COUNT(*) FILTER (WHERE r.status IN ('pending','processing'))::int AS open
       FROM payments p LEFT JOIN refunds r ON r.payment_id = p.id WHERE p.id = $1 GROUP BY p.amount_paise`, [r.payment_id])).rows[0];
  const next = totals.done >= totals.amount_paise ? 'refunded' : totals.open > 0 ? 'refund_pending' : totals.done > 0 ? 'partially_refunded' : 'captured';
  await q.query(`UPDATE payments SET status = $2, updated_at = now() WHERE id = $1`, [r.payment_id, next]);
  await emit(q, { tenantId: r.tenant_id, orderId: r.order_id, type: 'order.updated', payload: { orderId: r.order_id, refundStatus: status } });
}

/** Refund worker: sends pending refunds to the gateway. Repeat-safe (status-guarded). */
export async function processRefunds(d: PaymentDeps) {
  const due = (await d.db.query(
    `SELECT r.*, p.gateway_payment_id FROM refunds r JOIN payments p ON p.id = r.payment_id
      WHERE r.status = 'pending' AND r.attempts < 8 ORDER BY r.created_at LIMIT 20`)).rows;
  for (const r of due) {
    const claimed = (await d.db.query(`UPDATE refunds SET attempts = attempts + 1, updated_at = now() WHERE id = $1 AND status = 'pending' AND attempts = $2 RETURNING id`, [r.id, r.attempts])).rows[0];
    if (!claimed) continue;
    try {
      const g = await d.gateway.refund(r.gateway_payment_id, r.amount_paise, `qp-refund-${r.id.slice(0, 8)}`);
      await d.db.tx(async (q) => {
        await q.query(`UPDATE refunds SET gateway_refund_id = $2 WHERE id = $1`, [r.id, g.gatewayRefundId]);
        await settleRefund(q, r, g.status === 'processed' ? 'processed' : g.status === 'failed' ? 'failed' : 'processing');
      });
    } catch (e: any) {
      await d.db.query(`UPDATE refunds SET last_error = $2 WHERE id = $1`, [r.id, String(e?.message ?? e).slice(0, 300)]);
    }
  }
  return due.length;
}

/**
 * Reconciliation: ask the gateway about open payments (missed or delayed webhooks).
 * Also powers POST /payments/verify — a status refresh that still relies on the gateway API.
 */
export async function reconcilePayments(d: PaymentDeps, opts: { orderId?: string; olderThanSec?: number } = {}) {
  const params: unknown[] = [];
  let where = `status IN ('created','pending','failed') AND created_at > now() - interval '2 days'`;
  if (opts.orderId) { params.push(opts.orderId); where += ` AND order_id = $${params.length}`; }
  else { params.push(opts.olderThanSec ?? 60); where += ` AND created_at < now() - make_interval(secs => $${params.length})`; }
  const open = (await d.db.query(`SELECT * FROM payments WHERE ${where} LIMIT 50`, params)).rows;
  const results: string[] = [];
  for (const p of open) {
    let remote;
    try { remote = await d.gateway.fetchOrderPayments(p.gateway_order_id); } catch { results.push('gateway_unreachable'); continue; }
    const cap = remote.find((x) => x.status === 'captured');
    if (cap) results.push(await recordCapture(d, p.gateway_order_id, cap.id, cap.amountPaise, cap.currency, 'reconciliation'));
  }
  return results;
}

/** Owner-initiated (partial) refund on a paid order, e.g. a missing item. */
export async function manualRefund(d: PaymentDeps, a: { tenantId: string; paymentId: string; amountPaise?: number; reason: string; actorId: string }) {
  const { requestRefund } = await import('../order/orders.ts');
  return d.db.tx(async (q) => {
    const p = (await q.query(`SELECT * FROM payments WHERE id = $1 AND tenant_id = $2`, [a.paymentId, a.tenantId])).rows[0];
    if (!p) throw notFound('Payment');
    const r = await requestRefund(q, { tenantId: a.tenantId, orderId: p.order_id, paymentId: p.id, reason: a.reason, actorId: a.actorId, amountPaise: a.amountPaise });
    if (!r) throw new HttpError(409, 'not_refundable', `Payment is ${p.status}; nothing to refund`);
    return { refundId: r.id, amountPaise: r.amount_paise, status: r.status };
  });
}
