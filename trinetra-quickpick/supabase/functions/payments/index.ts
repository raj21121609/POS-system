// Payments Edge Function: /functions/v1/payments/*
// Production keeps Razorpay disabled until credentials are manually configured.
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient, getEnvConfig } from '../_shared/db.ts';
import { authorizeOrderAccess, need } from '../_shared/auth.ts';
import { getPaymentGateway } from '../_shared/gateway.ts';
import { deriveCredentialHashes } from '../_shared/pickup.ts';
import { branchSettings } from '../_shared/settings.ts';
import { HttpError, conflict, int, notFound, uuid } from '../_shared/util.ts';

const router = new EdgeRouter();

router.post('/create', async (ctx) => {
  const sb = getAdminClient();
  const orderId = uuid(ctx.body?.orderId, 'orderId');
  const tenantId = await authorizeOrderAccess(sb, ctx.req, orderId);
  const gw = getPaymentGateway();

  const { data: order } = await sb.from('orders').select('*').eq('id', orderId).eq('tenant_id', tenantId).maybeSingle();
  if (!order) throw notFound('Order');
  if (['confirmed', 'preparing', 'ready', 'collected'].includes(order.status)) {
    throw conflict('already_paid', 'This order is already paid');
  }

  const { data: existing } = await sb
    .from('payments')
    .select('*')
    .eq('order_id', orderId)
    .in('status', ['created', 'pending'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();

  if (existing) {
    return {
      paymentId: existing.id,
      checkout: {
        gateway: gw.name,
        gatewayOrderId: existing.gateway_order_id,
        amountPaise: existing.amount_paise,
        currency: existing.currency,
        keyId: Deno.env.get('RAZORPAY_KEY_ID') ?? undefined,
        name: 'TRINETRA QuickPick',
      },
    };
  }

  const gwOrder = await gw.createOrder({ amountPaise: order.total_paise, currency: order.currency, receipt: `ord_${order.order_number}` });
  const { data: pay, error } = await sb
    .from('payments')
    .insert({ tenant_id: tenantId, order_id: orderId, gateway: gw.name, gateway_order_id: gwOrder.gatewayOrderId, amount_paise: order.total_paise, currency: order.currency, status: 'created' })
    .select()
    .single();
  if (error) throw new Error(error.message);

  return {
    paymentId: pay.id,
    checkout: {
      gateway: gw.name,
      gatewayOrderId: gwOrder.gatewayOrderId,
      amountPaise: order.total_paise,
      currency: order.currency,
      keyId: Deno.env.get('RAZORPAY_KEY_ID') ?? undefined,
      name: 'TRINETRA QuickPick',
      checkoutUrl: gwOrder.checkoutUrl,
    },
  };
});

router.post('/mock-pay', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const gw = getPaymentGateway();
  if (gw.name !== 'mock') throw new HttpError(403, 'mock_disabled', 'Mock payments are only available in dummy/test mode');
  const orderId = uuid(ctx.body?.orderId, 'orderId');
  const tenantId = await authorizeOrderAccess(sb, ctx.req, orderId);
  const outcome = ctx.body?.outcome === 'failure' ? 'failure' : 'success';

  const { data: pay } = await sb
    .from('payments')
    .select('*')
    .eq('order_id', orderId)
    .eq('tenant_id', tenantId)
    .in('status', ['created', 'pending'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle();
  if (!pay) throw notFound('Open payment');

  if (outcome === 'failure') {
    await sb.from('payments').update({ status: 'failed', failure_reason: 'Simulated payment failure' }).eq('id', pay.id);
    return { ok: true, status: 'payment_failed' };
  }

  const gwPayId = `mock_pay_${crypto.randomUUID()}`;
  await sb.from('payments').update({ status: 'captured', gateway_payment_id: gwPayId, captured_at: new Date().toISOString() }).eq('id', pay.id);
  const { data: ord } = await sb.from('orders').select('pickup_end, branches!inner(settings)').eq('id', orderId).single();
  const grace = branchSettings((ord as any).branches.settings).graceMinutes;
  const credId = crypto.randomUUID();
  const { qrHash, otpHash } = await deriveCredentialHashes(cfg.pepper, credId);
  const expiresAt = new Date(new Date(ord!.pickup_end).getTime() + (grace + 24 * 60) * 60_000).toISOString();
  const { data: conf, error: confErr } = await sb.schema('app').rpc('rpc_confirm_order_after_payment', {
    p_order_id: orderId, p_payment_id: pay.id, p_cred_id: credId, p_qr_hash: qrHash, p_otp_hash: otpHash, p_cred_expires_at: expiresAt,
  });
  if (confErr) throw new Error(confErr.message);
  return { ok: true, status: conf?.status ?? 'confirmed' };
});

router.post('/verify', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const gw = getPaymentGateway();
  const orderId = uuid(ctx.body?.orderId, 'orderId');
  await authorizeOrderAccess(sb, ctx.req, orderId);

  const { data: pays } = await sb.from('payments').select('*').eq('order_id', orderId).in('status', ['created', 'pending']);
  for (const p of pays ?? []) {
    const st = await gw.fetchOrderStatus(p.gateway_order_id);
    if (st.status === 'paid' && st.gatewayPaymentId && st.amountPaise === p.amount_paise) {
      await sb.from('payments').update({ status: 'captured', gateway_payment_id: st.gatewayPaymentId, captured_at: new Date().toISOString() }).eq('id', p.id);
      const { data: ord } = await sb.from('orders').select('pickup_end, branches!inner(settings)').eq('id', orderId).single();
      const grace = branchSettings((ord as any).branches.settings).graceMinutes;
      const credId = crypto.randomUUID();
      const { qrHash, otpHash } = await deriveCredentialHashes(cfg.pepper, credId);
      const expiresAt = new Date(new Date(ord!.pickup_end).getTime() + (grace + 24 * 60) * 60_000).toISOString();
      await sb.schema('app').rpc('rpc_confirm_order_after_payment', {
        p_order_id: orderId, p_payment_id: p.id, p_cred_id: credId, p_qr_hash: qrHash, p_otp_hash: otpHash, p_cred_expires_at: expiresAt,
      });
    }
  }

  const { data: o } = await sb.from('orders').select('status').eq('id', orderId).single();
  return { status: o?.status };
});

router.post('/webhook', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const gw = getPaymentGateway();
  const evt = await gw.verifyWebhook(ctx.raw, ctx.req.headers);
  if (!evt) return { ok: true, ignored: true };

  const { error: dedupErr } = await sb.from('payment_webhook_events').insert({
    gateway: gw.name, event_id: evt.eventId, event_type: evt.eventType, payload: ctx.body,
  });
  if (dedupErr?.code === '23505') return { ok: true, duplicate: true };

  const { data: p } = await sb.from('payments').select('*').eq('gateway', gw.name).eq('gateway_order_id', evt.gatewayOrderId).maybeSingle();
  if (!p) return { ok: true, unknownOrder: true };

  if (evt.eventType === 'payment.captured') {
    if (evt.amountPaise !== p.amount_paise || evt.currency !== p.currency) {
      await sb.from('payments').update({ status: 'failed', failure_reason: 'amount_mismatch' }).eq('id', p.id);
      return { ok: true, mismatch: true };
    }
    await sb.from('payments').update({ status: 'captured', gateway_payment_id: evt.gatewayPaymentId, captured_at: new Date().toISOString() }).eq('id', p.id);
    const { data: ord } = await sb.from('orders').select('pickup_end, branches!inner(settings)').eq('id', p.order_id).single();
    const grace = branchSettings((ord as any).branches.settings).graceMinutes;
    const credId = crypto.randomUUID();
    const { qrHash, otpHash } = await deriveCredentialHashes(cfg.pepper, credId);
    const expiresAt = new Date(new Date(ord!.pickup_end).getTime() + (grace + 24 * 60) * 60_000).toISOString();
    await sb.schema('app').rpc('rpc_confirm_order_after_payment', {
      p_order_id: p.order_id, p_payment_id: p.id, p_cred_id: credId, p_qr_hash: qrHash, p_otp_hash: otpHash, p_cred_expires_at: expiresAt,
    });
  } else if (evt.eventType === 'payment.failed') {
    await sb.from('payments').update({ status: 'failed', failure_reason: evt.reason ?? 'failed' }).eq('id', p.id);
  }

  await sb.from('payment_webhook_events').update({ processed_at: new Date().toISOString(), result: 'ok' }).eq('gateway', gw.name).eq('event_id', evt.eventId);
  return { ok: true };
});

router.get('/:id', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const { data: row } = await sb
    .from('payments')
    .select('id, order_id, gateway, gateway_order_id, gateway_payment_id, amount_paise, currency, status, captured_at, created_at')
    .eq('id', uuid(ctx.params.id, 'id'))
    .eq('tenant_id', p.tenant.id)
    .maybeSingle();
  if (!row) throw notFound('Payment');
  return row;
});

router.post('/:id/refund', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'refunds.manage');
  const paymentId = uuid(ctx.params.id, 'id');
  const reason = String(ctx.body?.reason ?? '').trim();
  if (reason.length < 3) throw new HttpError(400, 'validation', 'reason is required');

  const { data: pay } = await sb.from('payments').select('*').eq('id', paymentId).eq('tenant_id', p.tenant.id).maybeSingle();
  if (!pay) throw notFound('Payment');
  const amount = ctx.body?.amountPaise !== undefined ? int(ctx.body.amountPaise, 'amountPaise', 1, pay.amount_paise) : pay.amount_paise;

  const { data: refund, error } = await sb
    .from('refunds')
    .insert({ tenant_id: p.tenant.id, payment_id: paymentId, order_id: pay.order_id, amount_paise: amount, status: 'pending', reason, requested_by: p.userId })
    .select()
    .single();
  if (error) throw new Error(error.message);
  await sb.from('payments').update({ status: 'refund_pending', updated_at: new Date().toISOString() }).eq('id', paymentId);
  return refund;
});

Deno.serve((req) => router.handle(req, 'payments'));
