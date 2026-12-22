// Customer Orders Edge Function: /functions/v1/orders/*
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient, getEnvConfig } from '../_shared/db.ts';
import { buildQuote, parseCart, publicQuote } from '../_shared/catalog.ts';
import { branchSettings, cancelQuote, orderTerms } from '../_shared/settings.ts';
import { deriveSecrets, qrSvg } from '../_shared/pickup.ts';
import { HttpError, conflict, notFound, phone, randomToken, safeEqualHex, sha256, str, uuid } from '../_shared/util.ts';

const router = new EdgeRouter();

async function storeBySlug(slug: string) {
  const sb = getAdminClient();
  const { data: tenant } = await sb.from('tenants').select('*').eq('slug', slug).maybeSingle();
  if (!tenant) throw notFound('Store');
  const { data: branches } = await sb.from('branches').select('*').eq('tenant_id', tenant.id).order('created_at').limit(1);
  if (!branches?.[0]) throw notFound('Store branch');
  return { sb, tenant, branch: branches[0] };
}

function mapRpcError(err: any): never {
  const msg = String(err?.message ?? err);
  if (msg.includes('idempotency_mismatch')) throw new HttpError(422, 'idempotency_mismatch', 'Idempotency-Key reused with different request');
  if (msg.includes('slot_full') || msg.includes('no_slot_capacity')) throw conflict('slot_full', msg.split(': ').pop() ?? 'Slot unavailable');
  if (msg.includes('offer_unavailable')) throw conflict('offer_unavailable', 'This deal is no longer available');
  if (msg.includes('not_found')) throw notFound('Order');
  throw err;
}

router.post('/quote', async (ctx) => {
  const { sb, tenant, branch } = await storeBySlug(str(ctx.body?.store, 'store', { max: 50 }));
  return publicQuote(await buildQuote(sb, tenant.id, branch, parseCart(ctx.body?.items)));
});

router.post('/', async (ctx) => {
  const { sb, tenant, branch } = await storeBySlug(str(ctx.body?.store, 'store', { max: 50 }));
  const s = branchSettings(branch.settings);
  if (tenant.status !== 'active') throw new HttpError(503, 'store_unavailable', 'This store is not taking orders');
  if (!s.acceptingOrders) throw new HttpError(503, 'store_paused', 'The store has paused new orders for now');

  const channel = ctx.body?.channel === 'walkin_self' ? 'walkin_self' : 'online';
  const customerName = str(ctx.body?.customer?.name, 'customer.name', { min: 1, max: 60 });
  const customerPhone = phone(ctx.body?.customer?.phone, 'customer.phone');
  const slotChoice = channel === 'walkin_self' ? 'asap' : String(ctx.body?.slot ?? 'asap');
  const notes = ctx.body?.notes ? str(ctx.body.notes, 'notes', { min: 0, max: 200 }) : null;
  const quote = await buildQuote(sb, tenant.id, branch, parseCart(ctx.body?.items));

  const accessKey = randomToken(24);
  const accessKeyHash = await sha256(accessKey);
  const idemKey = ctx.req.headers.get('idempotency-key') ?? null;
  const reqHash = idemKey ? await sha256(JSON.stringify(ctx.body ?? null)) : null;

  const { data, error } = await sb.schema('app').rpc('rpc_create_order', {
    p_tenant_id: tenant.id,
    p_branch_id: branch.id,
    p_channel: channel,
    p_customer_name: customerName,
    p_customer_phone: customerPhone,
    p_access_key_hash: accessKeyHash,
    p_slot_choice: slotChoice,
    p_lead_minutes: s.leadTimeMinutes,
    p_hold_minutes: s.holdMinutes,
    p_prep_points: quote.prepPoints,
    p_subtotal_paise: quote.subtotalPaise,
    p_tax_paise: quote.taxPaise,
    p_fee_paise: quote.feePaise,
    p_total_paise: quote.totalPaise,
    p_notes: notes,
    p_actor_id: null,
    p_items: quote.lines,
    p_idempotency_key: idemKey,
    p_request_hash: reqHash,
  });
  if (error) mapRpcError(error);

  return { ...data, accessKey, quote: publicQuote(quote), stockWarnings: [] };
});

router.post('/offers/:id/buy', async (ctx) => {
  const { sb, tenant, branch } = await storeBySlug(str(ctx.body?.store, 'store', { max: 50 }));
  const s = branchSettings(branch.settings);
  const offerId = uuid(ctx.params.id, 'id');
  const customerName = str(ctx.body?.customer?.name, 'customer.name', { min: 1, max: 60 });
  const customerPhone = phone(ctx.body?.customer?.phone, 'customer.phone');
  const accessKey = randomToken(24);
  const idemKey = ctx.req.headers.get('idempotency-key') ?? null;
  const reqHash = idemKey ? await sha256(JSON.stringify({ offerId, ...ctx.body })) : null;

  const { data, error } = await sb.schema('app').rpc('rpc_buy_surplus_offer', {
    p_tenant_id: tenant.id,
    p_branch_id: branch.id,
    p_offer_id: offerId,
    p_customer_name: customerName,
    p_customer_phone: customerPhone,
    p_access_key_hash: await sha256(accessKey),
    p_hold_minutes: s.holdMinutes,
    p_actor_id: null,
    p_channel: 'online',
    p_idempotency_key: idemKey,
    p_request_hash: reqHash,
  });
  if (error) mapRpcError(error);
  return { ...data, accessKey };
});

async function loadCustomerOrder(orderId: string, key: string | null) {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const { data: o } = await sb
    .from('orders')
    .select('*, tenants!inner(slug, name), branches!inner(name, settings)')
    .eq('id', orderId)
    .maybeSingle();

  if (!o || !key || !safeEqualHex(await sha256(key), o.access_key_hash)) throw notFound('Order');

  const [{ data: items }, { data: pays }, { data: refunds }, { data: holds }, { data: creds }] = await Promise.all([
    sb.from('order_items').select('*').eq('order_id', o.id).order('product_name'),
    sb.from('payments').select('status, gateway, amount_paise').eq('order_id', o.id).order('created_at', { ascending: false }).limit(1),
    sb.from('refunds').select('status, amount_paise, created_at').eq('order_id', o.id).order('created_at'),
    sb.from('slot_reservations').select('expires_at').eq('order_id', o.id).eq('status', 'held').limit(1),
    sb.from('pickup_credentials').select('id, redeemed_at').eq('order_id', o.id).is('revoked_at', null).limit(1),
  ]);

  const s = branchSettings((o as any).branches.settings);
  const showCreds = ['confirmed', 'preparing', 'ready', 'no_show'].includes(o.status);
  const cred = showCreds && creds?.[0] && !creds[0].redeemed_at ? await deriveSecrets(cfg.pepper, creds[0].id) : null;
  const svg = cred ? qrSvg(cred.qr) : undefined;

  return {
    id: o.id,
    tenantId: o.tenant_id,
    orderNumber: o.order_number,
    status: o.status,
    channel: o.channel,
    store: { slug: (o as any).tenants.slug, name: (o as any).tenants.name, branch: (o as any).branches.name },
    customerName: o.customer_name,
    pickupStart: o.pickup_start,
    pickupEnd: o.pickup_end,
    graceMinutes: s.graceMinutes,
    items: (items ?? []).map((i: any) => ({
      name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty,
      addons: (i.addons ?? []).map((a: any) => a.name), unitPricePaise: i.unit_price_paise, lineTotalPaise: i.line_total_paise,
    })),
    subtotalPaise: o.subtotal_paise,
    taxPaise: o.tax_paise,
    feePaise: o.fee_paise,
    totalPaise: o.total_paise,
    payment: pays?.[0] ? { status: pays[0].status, gateway: pays[0].gateway } : null,
    refunds: (refunds ?? []).map((r: any) => ({ status: r.status, amountPaise: r.amount_paise })),
    holdExpiresAt: holds?.[0]?.expires_at ?? null,
    createdAt: o.created_at,
    pickup: cred ? { ...cred, qrSvg: svg } : null,
    collectedAt: o.collected_at,
    cancelReason: o.status === 'cancelled' ? o.cancel_reason : null,
    readyNowOffer: !!o.surplus_offer_id,
    cancel: ['confirmed', 'preparing', 'ready'].includes(o.status) ? cancelQuote(s, o) : null,
    terms: orderTerms(s),
    rawOrder: o,
    branchSettingsObj: s,
  };
}

router.get('/:id', async (ctx) => {
  const view = await loadCustomerOrder(uuid(ctx.params.id, 'id'), ctx.req.headers.get('x-order-key'));
  const { rawOrder: _r, branchSettingsObj: _b, tenantId: _t, ...pub } = view;
  return pub;
});

router.get('/:id/status', async (ctx) => {
  const view = await loadCustomerOrder(uuid(ctx.params.id, 'id'), ctx.req.headers.get('x-order-key'));
  return { status: view.status, payment: view.payment, pickupStart: view.pickupStart, pickupEnd: view.pickupEnd };
});

router.post('/:id/cancel', async (ctx) => {
  const id = uuid(ctx.params.id, 'id');
  const view = await loadCustomerOrder(id, ctx.req.headers.get('x-order-key'));
  const sb = getAdminClient();

  let refundAmount: number | null = null;
  let reasonText = 'Cancelled by customer before payment';
  if (view.status !== 'pending_payment') {
    const cq = cancelQuote(view.branchSettingsObj, view.rawOrder);
    if (!cq.allowed) {
      throw conflict('cannot_cancel', 'This order can no longer be cancelled online. Please contact the stall.');
    }
    refundAmount = cq.refundPaise;
    reasonText = `Cancelled by customer — ${cq.refundPct}% refunded`;
  }

  const { data, error } = await sb.schema('app').rpc('rpc_cancel_order', {
    p_tenant_id: view.tenantId,
    p_order_id: id,
    p_actor_id: null,
    p_source: 'customer',
    p_reason: reasonText,
    p_refund_amount_paise: refundAmount,
  });
  if (error) mapRpcError(error);

  return {
    ok: true,
    status: data.status,
    refundPaise: data.refundPaise ?? 0,
    chargePaise: data.refundPaise ? view.totalPaise - data.refundPaise : 0,
  };
});

Deno.serve((req) => router.handle(req, 'orders'));
