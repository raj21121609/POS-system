// Payment gateway adapter interface for Edge Functions.
// Production stays disabled until Razorpay credentials are manually configured.
import { HttpError, hmacHex, safeEqualHex } from './util.ts';

export interface PaymentGateway {
  readonly name: 'disabled' | 'mock' | 'razorpay';
  createOrder(input: { amountPaise: number; currency: string; receipt: string }): Promise<{ gatewayOrderId: string; checkoutUrl?: string }>;
  verifyWebhook(raw: Uint8Array, headers: Headers): Promise<{ eventId: string; eventType: 'payment.captured' | 'payment.failed'; gatewayOrderId: string; gatewayPaymentId: string; amountPaise: number; currency: string; reason?: string } | null>;
  fetchOrderStatus(gatewayOrderId: string): Promise<{ status: 'paid' | 'failed' | 'pending'; gatewayPaymentId?: string; amountPaise?: number; currency?: string; reason?: string }>;
  refund(input: { gatewayPaymentId: string; amountPaise: number; reason: string }): Promise<{ gatewayRefundId: string }>;
}

export function disabledGateway(): PaymentGateway {
  const err = () => new HttpError(503, 'payment_gateway_not_configured', 'Online payments are not configured yet. Configure Razorpay secrets when ready.');
  return {
    name: 'disabled',
    createOrder: async () => { throw err(); },
    verifyWebhook: async () => { throw err(); },
    fetchOrderStatus: async () => ({ status: 'pending' }),
    refund: async () => { throw err(); },
  };
}

export function razorpayGateway(keyId: string, keySecret: string, webhookSecret: string): PaymentGateway {
  const auth = `Basic ${btoa(`${keyId}:${keySecret}`)}`;
  const api = async (path: string, init?: RequestInit) => {
    const res = await fetch(`https://api.razorpay.com/v1${path}`, {
      ...init,
      headers: { Authorization: auth, 'Content-Type': 'application/json', ...(init?.headers ?? {}) },
    });
    const json = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(json?.error?.description ?? `Razorpay error ${res.status}`);
    return json;
  };
  return {
    name: 'razorpay',
    async createOrder({ amountPaise, currency, receipt }) {
      const o = await api('/orders', { method: 'POST', body: JSON.stringify({ amount: amountPaise, currency, receipt }) });
      return { gatewayOrderId: o.id };
    },
    async verifyWebhook(raw, headers) {
      const sig = headers.get('x-razorpay-signature') ?? '';
      const expected = await hmacHex(webhookSecret, raw);
      if (!safeEqualHex(expected, sig)) throw new HttpError(400, 'invalid_signature', 'Bad webhook signature');
      const evt = JSON.parse(new TextDecoder().decode(raw));
      const p = evt?.payload?.payment?.entity;
      if (!p) return null;
      if (evt.event === 'payment.captured' || evt.event === 'order.paid') {
        return { eventId: headers.get('x-razorpay-event-id') ?? `${evt.event}:${p.id}`, eventType: 'payment.captured', gatewayOrderId: p.order_id, gatewayPaymentId: p.id, amountPaise: p.amount, currency: p.currency };
      }
      if (evt.event === 'payment.failed') {
        return { eventId: headers.get('x-razorpay-event-id') ?? `${evt.event}:${p.id}`, eventType: 'payment.failed', gatewayOrderId: p.order_id, gatewayPaymentId: p.id, amountPaise: p.amount, currency: p.currency, reason: p.error_description };
      }
      return null;
    },
    async fetchOrderStatus(gatewayOrderId) {
      const list = await api(`/orders/${encodeURIComponent(gatewayOrderId)}/payments`);
      const cap = (list.items ?? []).find((x: any) => x.status === 'captured');
      if (cap) return { status: 'paid', gatewayPaymentId: cap.id, amountPaise: cap.amount, currency: cap.currency };
      const fail = (list.items ?? []).find((x: any) => x.status === 'failed');
      if (fail) return { status: 'failed', reason: fail.error_description };
      return { status: 'pending' };
    },
    async refund({ gatewayPaymentId, amountPaise, reason }) {
      const r = await api(`/payments/${encodeURIComponent(gatewayPaymentId)}/refund`, { method: 'POST', body: JSON.stringify({ amount: amountPaise, notes: { reason } }) });
      return { gatewayRefundId: r.id };
    },
  };
}

export function mockGateway(): PaymentGateway {
  return {
    name: 'mock',
    async createOrder({ amountPaise }) {
      return { gatewayOrderId: `mock_ord_${crypto.randomUUID()}` };
    },
    async verifyWebhook() {
      return null;
    },
    async fetchOrderStatus() {
      return { status: 'pending' };
    },
    async refund({ amountPaise }) {
      return { gatewayRefundId: `mock_ref_${crypto.randomUUID()}` };
    },
  };
}

export function getPaymentGateway(): PaymentGateway {
  const mode = Deno.env.get('PAYMENT_GATEWAY') ?? 'disabled';
  if (mode === 'mock') return mockGateway();
  if (mode === 'razorpay') {
    const keyId = Deno.env.get('RAZORPAY_KEY_ID');
    const keySecret = Deno.env.get('RAZORPAY_KEY_SECRET');
    const whSecret = Deno.env.get('PAYMENT_WEBHOOK_SECRET');
    if (keyId && keySecret && whSecret) return razorpayGateway(keyId, keySecret, whSecret);
  }
  return disabledGateway();
}
