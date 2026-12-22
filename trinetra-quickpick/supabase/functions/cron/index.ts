// Scheduled Background Jobs Edge Function (invoked by pg_cron + pg_net using Vault secret): /functions/v1/cron/*
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient } from '../_shared/db.ts';
import { getPaymentGateway } from '../_shared/gateway.ts';
import { HttpError, safeEqualHex, sha256 } from '../_shared/util.ts';

const router = new EdgeRouter();

async function verifyCronSecret(req: Request) {
  const expected = Deno.env.get('CRON_SECRET');
  const got = req.headers.get('x-cron-secret') ?? '';
  if (!expected || !got || !safeEqualHex(await sha256(got), await sha256(expected))) {
    throw new HttpError(401, 'unauthorized', 'Invalid cron secret');
  }
}

router.post('/reconcile', async (ctx) => {
  await verifyCronSecret(ctx.req);
  const gw = getPaymentGateway();
  if (gw.name === 'disabled') return { ok: true, skipped: true, reason: 'gateway_disabled' };

  const sb = getAdminClient();
  const { data: pending } = await sb.from('payments').select('*').in('status', ['created', 'pending']).limit(50);
  let reconciled = 0;
  for (const p of pending ?? []) {
    const st = await gw.fetchOrderStatus(p.gateway_order_id);
    if (st.status === 'paid' && st.gatewayPaymentId && st.amountPaise === p.amount_paise) {
      await sb.from('payments').update({ status: 'captured', gateway_payment_id: st.gatewayPaymentId, captured_at: new Date().toISOString() }).eq('id', p.id);
      reconciled++;
    }
  }
  await sb.from('cron_job_runs').insert({ job_name: 'payment_reconciliation', finished_at: new Date().toISOString(), status: 'succeeded', result: { checked: pending?.length ?? 0, reconciled } });
  return { ok: true, reconciled };
});

router.post('/refunds', async (ctx) => {
  await verifyCronSecret(ctx.req);
  const gw = getPaymentGateway();
  if (gw.name === 'disabled') return { ok: true, skipped: true, reason: 'gateway_disabled' };

  const sb = getAdminClient();
  const { data: pending } = await sb.from('refunds').select('*, payments!inner(gateway_payment_id)').eq('status', 'pending').limit(25);
  let processed = 0;
  for (const r of pending ?? []) {
    const gwPayId = (r as any).payments?.gateway_payment_id;
    if (!gwPayId) continue;
    try {
      const res = await gw.refund({ gatewayPaymentId: gwPayId, amountPaise: r.amount_paise, reason: r.reason });
      await sb.from('refunds').update({ status: 'processed', gateway_refund_id: res.gatewayRefundId, updated_at: new Date().toISOString() }).eq('id', r.id);
      processed++;
    } catch (e: any) {
      await sb.from('refunds').update({ attempts: r.attempts + 1, last_error: String(e?.message ?? e), updated_at: new Date().toISOString() }).eq('id', r.id);
    }
  }
  await sb.from('cron_job_runs').insert({ job_name: 'refund_processor', finished_at: new Date().toISOString(), status: 'succeeded', result: { processed } });
  return { ok: true, processed };
});

Deno.serve((req) => router.handle(req, 'cron'));
