// Payment gateway adapters (TDR §2: external integrations behind adapters).
// Both adapters use Razorpay's webhook scheme: HMAC-SHA256(raw body, webhook secret)
// in X-Razorpay-Signature, event id in X-Razorpay-Event-Id. The mock gateway therefore
// exercises exactly the same verification path as production.

import type { IncomingHttpHeaders } from 'node:http';
import { HttpError, hmacHex, randomToken, safeEqualHex } from '../../lib/util.ts';

export type GatewayStatus = 'captured' | 'failed' | 'pending';
export type NormalizedEvent = {
  eventId: string;
  type: 'payment.captured' | 'payment.failed' | 'refund.processed' | 'refund.failed' | 'ignored';
  rawType: string;
  gatewayOrderId?: string;
  gatewayPaymentId?: string;
  gatewayRefundId?: string;
  amountPaise?: number;
  currency?: string;
  failureReason?: string;
};
export type CheckoutDetails = {
  gateway: string; gatewayOrderId: string; amountPaise: number; currency: string;
  keyId?: string; checkoutUrl?: string; name?: string;
};

export interface PaymentGateway {
  name: 'mock' | 'razorpay';
  createOrder(a: { amountPaise: number; currency: string; receipt: string; notes: Record<string, string> }): Promise<{ gatewayOrderId: string }>;
  checkoutDetails(p: { gatewayOrderId: string; amountPaise: number; currency: string; orderId: string; storeName: string }): CheckoutDetails;
  parseWebhook(raw: Buffer, headers: IncomingHttpHeaders): NormalizedEvent;
  fetchOrderPayments(gatewayOrderId: string): Promise<{ id: string; status: GatewayStatus; amountPaise: number; currency: string }[]>;
  refund(gatewayPaymentId: string, amountPaise: number, receipt: string): Promise<{ gatewayRefundId: string; status: 'processed' | 'processing' | 'failed' }>;
}

function verifySignature(raw: Buffer, headers: IncomingHttpHeaders, secret: string) {
  const sig = String(headers['x-razorpay-signature'] ?? '');
  if (!/^[0-9a-f]{64}$/i.test(sig) || !safeEqualHex(hmacHex(secret, raw), sig.toLowerCase()))
    throw new HttpError(401, 'bad_signature', 'Webhook signature verification failed');
}

function normalizeRazorpay(raw: Buffer, headers: IncomingHttpHeaders): NormalizedEvent {
  let body: any;
  try { body = JSON.parse(raw.toString('utf8')); } catch { throw new HttpError(400, 'bad_payload', 'Webhook body is not JSON'); }
  const eventId = String(headers['x-razorpay-event-id'] ?? body?.id ?? '');
  if (!eventId) throw new HttpError(400, 'bad_payload', 'Missing event id');
  const ev = String(body?.event ?? '');
  const pay = body?.payload?.payment?.entity;
  const ref = body?.payload?.refund?.entity;
  const base = { eventId, rawType: ev };
  if (ev === 'payment.captured' || ev === 'order.paid')
    return { ...base, type: 'payment.captured', gatewayOrderId: pay?.order_id, gatewayPaymentId: pay?.id, amountPaise: Number(pay?.amount), currency: pay?.currency };
  if (ev === 'payment.failed')
    return { ...base, type: 'payment.failed', gatewayOrderId: pay?.order_id, gatewayPaymentId: pay?.id, amountPaise: Number(pay?.amount), currency: pay?.currency, failureReason: pay?.error_description };
  if (ev === 'refund.processed' || ev === 'refund.failed')
    return { ...base, type: ev, gatewayRefundId: ref?.id, gatewayPaymentId: ref?.payment_id, amountPaise: Number(ref?.amount) };
  return { ...base, type: 'ignored' };
}

// ───────────── Razorpay (production) ─────────────
export function razorpayGateway(keyId: string, keySecret: string, webhookSecret: string): PaymentGateway {
  const auth = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
  async function api(method: string, path: string, body?: unknown) {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      method, headers: { Authorization: auth, 'Content-Type': 'application/json' }, body: body ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(10_000),
    });
    const json: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new HttpError(502, 'gateway_error', json?.error?.description ?? `Gateway error ${res.status}`);
    return json;
  }
  return {
    name: 'razorpay',
    async createOrder(a) {
      const o = await api('POST', '/orders', { amount: a.amountPaise, currency: a.currency, receipt: a.receipt.slice(0, 40), notes: a.notes });
      return { gatewayOrderId: o.id };
    },
    checkoutDetails: (p) => ({ gateway: 'razorpay', gatewayOrderId: p.gatewayOrderId, amountPaise: p.amountPaise, currency: p.currency, keyId, name: p.storeName }),
    parseWebhook(raw, headers) { verifySignature(raw, headers, webhookSecret); return normalizeRazorpay(raw, headers); },
    async fetchOrderPayments(gatewayOrderId) {
      const r = await api('GET', `/orders/${encodeURIComponent(gatewayOrderId)}/payments`);
      return (r.items ?? []).map((p: any) => ({
        id: p.id, amountPaise: p.amount, currency: p.currency,
        status: p.status === 'captured' ? 'captured' : p.status === 'failed' ? 'failed' : 'pending',
      }));
    },
    async refund(gatewayPaymentId, amountPaise, receipt) {
      const r = await api('POST', `/payments/${encodeURIComponent(gatewayPaymentId)}/refund`, { amount: amountPaise, receipt: receipt.slice(0, 40) });
      return { gatewayRefundId: r.id, status: r.status === 'processed' ? 'processed' : r.status === 'failed' ? 'failed' : 'processing' };
    },
  };
}

// ───────────── Mock (development & tests only) ─────────────
type MockOrder = { id: string; amountPaise: number; currency: string; payments: { id: string; status: GatewayStatus; amountPaise: number }[] };

export type MockGateway = PaymentGateway & {
  /** Simulates the customer completing checkout; delivers a signed webhook. */
  pay(gatewayOrderId: string, outcome: 'success' | 'failure', opts?: { deliver?: boolean }): Promise<{ paymentId: string; raw: Buffer; headers: Record<string, string> }>;
  orders: Map<string, MockOrder>;
  signedEvent(body: unknown, eventId?: string): { raw: Buffer; headers: Record<string, string> };
};

export function mockGateway(webhookSecret: string, _publicUrl: string, deliver: (raw: Buffer, headers: Record<string, string>) => Promise<unknown>): MockGateway {
  const orders = new Map<string, MockOrder>();
  const signedEvent = (body: unknown, eventId = `evt_${randomToken(10)}`) => {
    const raw = Buffer.from(JSON.stringify(body));
    return { raw, headers: { 'content-type': 'application/json', 'x-razorpay-event-id': eventId, 'x-razorpay-signature': hmacHex(webhookSecret, raw) } };
  };
  const gw: MockGateway = {
    name: 'mock',
    orders,
    signedEvent,
    async createOrder(a) {
      const id = `order_mock_${randomToken(9)}`;
      orders.set(id, { id, amountPaise: a.amountPaise, currency: a.currency, payments: [] });
      return { gatewayOrderId: id };
    },
    checkoutDetails: (p) => ({
      gateway: 'mock', gatewayOrderId: p.gatewayOrderId, amountPaise: p.amountPaise, currency: p.currency, name: p.storeName,
      // Relative on purpose: works from whatever address the phone/PC opened the store on
      // (localhost, Wi-Fi IP or a public domain).
      checkoutUrl: `/mock-gateway/checkout/${p.gatewayOrderId}`,
    }),
    parseWebhook(raw, headers) { verifySignature(raw, headers, webhookSecret); return normalizeRazorpay(raw, headers); },
    async fetchOrderPayments(gatewayOrderId) {
      const o = orders.get(gatewayOrderId);
      return (o?.payments ?? []).map((p) => ({ ...p, currency: o!.currency }));
    },
    async refund(gatewayPaymentId) {
      return { gatewayRefundId: `rfnd_mock_${randomToken(9)}`, status: 'processed' };
    },
    async pay(gatewayOrderId, outcome, opts = {}) {
      const o = orders.get(gatewayOrderId);
      if (!o) throw new HttpError(404, 'not_found', 'Unknown mock gateway order');
      const paymentId = `pay_mock_${randomToken(9)}`;
      const status: GatewayStatus = outcome === 'success' ? 'captured' : 'failed';
      o.payments.push({ id: paymentId, status, amountPaise: o.amountPaise });
      const ev = signedEvent({
        event: outcome === 'success' ? 'payment.captured' : 'payment.failed',
        payload: { payment: { entity: { id: paymentId, order_id: gatewayOrderId, amount: o.amountPaise, currency: o.currency, status,
          error_description: outcome === 'failure' ? 'Payment declined (mock)' : undefined } } },
      });
      if (opts.deliver !== false) await deliver(ev.raw, ev.headers);
      return { paymentId, ...ev };
    },
  };
  return gw;
}
