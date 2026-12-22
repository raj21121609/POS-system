// Seller POS, Kitchen Display, Pickup, Inventory, Catalog, Settings & Reports Edge Function: /functions/v1/seller/*
import { EdgeRouter, SECURITY_HEADERS, corsHeaders } from '../_shared/http.ts';
import { getAdminClient, getEnvConfig } from '../_shared/db.ts';
import { need } from '../_shared/auth.ts';
import { getMenu, buildQuote, parseCart } from '../_shared/catalog.ts';
import { branchSettings } from '../_shared/settings.ts';
import { deriveCredentialHashes, otpHash, qrSvg } from '../_shared/pickup.ts';
import { getPaymentGateway } from '../_shared/gateway.ts';
import {
  HttpError, bad, conflict, firstName, int, localDateKey, localDayRange, maskPhone, notFound, num,
  randomToken, round3, safeEqualHex, sha256, str, uuid, zonedParts, zonedWallTimeToUtc,
} from '../_shared/util.ts';

const router = new EdgeRouter();
const reasonStr = (v: unknown) => str(v, 'reason', { min: 3, max: 300 });

// ───────────── Dashboard & Kitchen ─────────────
router.get('/dashboard', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const { start, end } = localDayRange(localDateKey(new Date(), p.branch.timezone), p.branch.timezone);
  const { data: dayOrders } = await sb
    .from('orders')
    .select('status')
    .eq('branch_id', p.branch.id)
    .gte('pickup_start', start.toISOString())
    .lt('pickup_start', end.toISOString());

  const counts: Record<string, number> = {};
  for (const o of dayOrders ?? []) counts[o.status] = (counts[o.status] ?? 0) + 1;

  const { data: upcoming } = await sb
    .from('time_slots')
    .select('id, starts_at, used_prep_points, max_prep_points, used_pickups, max_pickups')
    .eq('branch_id', p.branch.id)
    .eq('closed', false)
    .gt('ends_at', new Date().toISOString())
    .order('starts_at')
    .limit(8);

  let lowStock: any[] = [];
  if (p.permissions.has('inventory.view')) {
    const { data: ings } = await sb.from('ingredients').select('id, name, unit, low_threshold').eq('tenant_id', p.tenant.id);
    const { data: bals } = await sb.from('inventory_balances').select('ingredient_id, on_hand, reserved').eq('branch_id', p.branch.id);
    const bMap = new Map((bals ?? []).map((b: any) => [b.ingredient_id, b]));
    lowStock = (ings ?? [])
      .map((i: any) => {
        const b = bMap.get(i.id);
        const avail = round3(Number(b?.on_hand ?? 0) - Number(b?.reserved ?? 0));
        return { name: i.name, available: avail, unit: i.unit, low: avail <= Number(i.low_threshold) };
      })
      .filter((x) => x.low);
  }

  const s = branchSettings(p.branch.settings);
  const now = new Date();
  const dk = localDateKey(now, p.branch.timezone);
  const zp = zonedParts(now, p.branch.timezone);
  const hm = `${String(zp.hh).padStart(2, '0')}:${String(zp.mm).padStart(2, '0')}`;
  const openNow = !s.closedDates.includes(dk) && (s.hours[zp.weekday as keyof typeof s.hours] ?? []).some(([a, b]) => hm >= a && hm < b);

  return {
    store: { openNow, acceptingOrders: s.acceptingOrders, name: p.tenant.name, slug: p.tenant.slug },
    counts,
    upcoming: (upcoming ?? []).map((u: any) => ({
      id: u.id, startsAt: u.starts_at, usedPrep: u.used_prep_points, maxPrep: u.max_prep_points, usedPickups: u.used_pickups, maxPickups: u.max_pickups,
    })),
    lowStock,
  };
});

router.get('/kitchen', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'kitchen.view');
  const { data: rows } = await sb
    .from('orders')
    .select('*')
    .eq('tenant_id', p.tenant.id)
    .eq('branch_id', p.branch.id)
    .in('status', ['confirmed', 'preparing', 'ready'])
    .order('pickup_start')
    .order('confirmed_at');

  const ids = (rows ?? []).map((r: any) => r.id);
  const { data: items } = ids.length ? await sb.from('order_items').select('*').in('order_id', ids).order('product_name') : { data: [] };

  return {
    serverTime: new Date().toISOString(),
    slotMinutes: branchSettings(p.branch.settings).slotMinutes,
    orders: (rows ?? []).map((o: any) => ({
      id: o.id, orderNumber: o.order_number, status: o.status, channel: o.channel, name: firstName(o.customer_name), notes: o.notes,
      pickupStart: o.pickup_start, pickupEnd: o.pickup_end, confirmedAt: o.confirmed_at, preparingAt: o.preparing_at, readyAt: o.ready_at,
      prepPoints: o.prep_points,
      items: (items ?? []).filter((i: any) => i.order_id === o.id).map((i: any) => ({
        name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name),
      })),
    })),
  };
});

// ───────────── Orders ─────────────
router.get('/orders', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const includePhone = p.permissions.has('customer.pii');
  let q = sb.from('orders').select('*').eq('tenant_id', p.tenant.id).eq('branch_id', p.branch.id);
  const statuses = ctx.query.get('status')?.split(',').filter(Boolean);
  if (statuses?.length) q = q.in('status', statuses);
  const d = ctx.query.get('date');
  if (d) {
    if (!/^\d{4}-\d{2}-\d{2}$/.test(d)) throw bad('validation', 'date must be YYYY-MM-DD');
    const { start, end } = localDayRange(d, p.branch.timezone);
    q = q.gte('pickup_start', start.toISOString()).lt('pickup_start', end.toISOString());
  }
  const { data: rows } = await q.order('pickup_start').order('order_number').limit(200);
  const ids = (rows ?? []).map((r: any) => r.id);
  const [{ data: items }, { data: pays }, { data: refs }] = ids.length
    ? await Promise.all([
        sb.from('order_items').select('*').in('order_id', ids),
        sb.from('payments').select('order_id, status').in('order_id', ids).order('created_at', { ascending: false }),
        sb.from('refunds').select('order_id, status').in('order_id', ids).order('created_at', { ascending: false }),
      ])
    : [{ data: [] }, { data: [] }, { data: [] }];

  return {
    orders: (rows ?? []).map((o: any) => ({
      id: o.id, orderNumber: o.order_number, status: o.status, channel: o.channel,
      customerName: o.customer_name, customerPhone: includePhone ? o.customer_phone : maskPhone(o.customer_phone),
      pickupStart: o.pickup_start, pickupEnd: o.pickup_end, totalPaise: o.total_paise, prepPoints: o.prep_points, notes: o.notes,
      paymentStatus: (pays ?? []).find((x: any) => x.order_id === o.id)?.status ?? null,
      refundStatus: (refs ?? []).find((x: any) => x.order_id === o.id)?.status ?? null,
      cancelReason: o.cancel_reason, createdAt: o.created_at, confirmedAt: o.confirmed_at, readyAt: o.ready_at, collectedAt: o.collected_at,
      items: (items ?? []).filter((i: any) => i.order_id === o.id).map((i: any) => ({
        name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name),
        unitPricePaise: i.unit_price_paise, lineTotalPaise: i.line_total_paise,
      })),
    })),
  };
});

router.post('/orders', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'orders.create');
  const s = branchSettings(p.branch.settings);
  const quote = await buildQuote(sb, p.tenant.id, p.branch, parseCart(ctx.body?.items));
  const accessKey = randomToken(24);
  const idemKey = ctx.req.headers.get('idempotency-key') ?? null;

  const { data: created, error } = await sb.schema('app').rpc('rpc_create_order', {
    p_tenant_id: p.tenant.id,
    p_branch_id: p.branch.id,
    p_channel: 'walkin_pos',
    p_customer_name: str(ctx.body?.customer?.name || 'Walk-in', 'customer.name', { max: 60 }),
    p_customer_phone: ctx.body?.customer?.phone ? str(ctx.body.customer.phone, 'customer.phone', { max: 20 }) : '9999999999',
    p_access_key_hash: await sha256(accessKey),
    p_slot_choice: String(ctx.body?.slot ?? 'asap'),
    p_lead_minutes: s.leadTimeMinutes,
    p_hold_minutes: s.holdMinutes,
    p_prep_points: quote.prepPoints,
    p_subtotal_paise: quote.subtotalPaise,
    p_tax_paise: quote.taxPaise,
    p_fee_paise: quote.feePaise,
    p_total_paise: quote.totalPaise,
    p_notes: ctx.body?.notes ? str(ctx.body.notes, 'notes', { min: 0, max: 200 }) : null,
    p_actor_id: p.userId,
    p_items: quote.lines,
    p_idempotency_key: idemKey,
    p_request_hash: idemKey ? await sha256(JSON.stringify(ctx.body ?? null)) : null,
  });
  if (error) throw conflict('order_create_failed', error.message);

  const gw = getPaymentGateway();
  let payment: any = null;
  if (gw.name !== 'disabled') {
    const gwOrder = await gw.createOrder({ amountPaise: quote.totalPaise, currency: 'INR', receipt: `ord_${created.orderNumber}` });
    const { data: payRow } = await sb.from('payments').insert({
      tenant_id: p.tenant.id, order_id: created.orderId, gateway: gw.name, gateway_order_id: gwOrder.gatewayOrderId, amount_paise: quote.totalPaise, status: 'created',
    }).select().single();
    payment = { paymentId: payRow.id, gateway: gw.name, gatewayOrderId: gwOrder.gatewayOrderId, checkoutUrl: gwOrder.checkoutUrl };
  }

  const payUrl = `${cfg.publicUrl}/pay/${created.orderId}#k=${accessKey}`;
  return {
    ...created,
    accessKey,
    payment,
    payUrl,
    localPayUrl: `/pay/${created.orderId}#k=${accessKey}`,
    payQrSvg: qrSvg(payUrl),
  };
});

router.get('/orders/:id', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const id = uuid(ctx.params.id, 'id');
  const { data: o } = await sb.from('orders').select('*').eq('id', id).eq('tenant_id', p.tenant.id).maybeSingle();
  if (!o) throw notFound('Order');
  const [{ data: history }, { data: auditRows }, { data: items }, { data: pays }, { data: refs }] = await Promise.all([
    sb.from('order_status_history').select('from_status, to_status, source, reason, at').eq('order_id', id).order('at'),
    sb.from('audit_logs').select('action, reason, data, at').eq('tenant_id', p.tenant.id).eq('entity_id', id).order('at'),
    sb.from('order_items').select('*').eq('order_id', id),
    sb.from('payments').select('*').eq('order_id', id).order('created_at', { ascending: false }),
    sb.from('refunds').select('*').eq('order_id', id).order('created_at', { ascending: false }),
  ]);
  return {
    order: {
      ...o,
      orderNumber: o.order_number,
      pickupStart: o.pickup_start,
      pickupEnd: o.pickup_end,
      totalPaise: o.total_paise,
      customerName: o.customer_name,
      customerPhone: p.permissions.has('customer.pii') ? o.customer_phone : maskPhone(o.customer_phone),
      items: (items ?? []).map((i: any) => ({
        name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty,
        addons: (i.addons ?? []).map((a: any) => a.name), unitPricePaise: i.unit_price_paise, lineTotalPaise: i.line_total_paise,
      })),
    },
    history: history ?? [],
    audit: auditRows ?? [],
    payments: pays ?? [],
    refunds: refs ?? [],
  };
});

// ───────────── Surplus / No-Show Offers ─────────────
router.get('/offers', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const s = branchSettings(p.branch.settings);
  const { data: offers } = await sb
    .from('surplus_offers')
    .select('*, orders!surplus_offers_source_order_id_fkey(order_number, customer_name)')
    .eq('tenant_id', p.tenant.id)
    .eq('branch_id', p.branch.id)
    .in('status', ['available', 'held'])
    .gt('expires_at', new Date().toISOString())
    .order('created_at', { ascending: false });
  return {
    offers: (offers ?? []).map((o: any) => ({
      id: o.id, status: o.status, discountPct: o.discount_pct, originalPaise: o.original_paise, pricePaise: o.price_paise,
      expiresAt: o.expires_at, sourceOrderId: o.source_order_id, sourceOrderNumber: o.orders?.order_number,
    })),
    defaults: { discountPct: s.surplusDiscountPct, minutes: s.surplusOfferMinutes },
  };
});

router.post('/orders/:id/offer', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'noshow.override');
  const id = uuid(ctx.params.id, 'id');
  const s = branchSettings(p.branch.settings);
  const disc = ctx.body?.discountPct !== undefined ? int(ctx.body.discountPct, 'discountPct', 0, 90) : s.surplusDiscountPct;
  const mins = ctx.body?.minutes !== undefined ? int(ctx.body.minutes, 'minutes', 10, 720) : s.surplusOfferMinutes;
  const { data: ord } = await sb.from('orders').select('*').eq('id', id).eq('tenant_id', p.tenant.id).eq('branch_id', p.branch.id).maybeSingle();
  if (!ord) throw notFound('Order');
  if (ord.status !== 'no_show') throw conflict('not_no_show', 'Only no-show orders can be offered');
  const price = Math.max(100, Math.round((ord.total_paise * (100 - disc)) / 100));
  const expiresAt = new Date(Date.now() + mins * 60_000).toISOString();
  const { data: off, error } = await sb.from('surplus_offers').insert({
    tenant_id: p.tenant.id, branch_id: p.branch.id, source_order_id: id, status: 'available',
    discount_pct: disc, original_paise: ord.total_paise, price_paise: price, expires_at: expiresAt, created_by: p.userId,
  }).select().single();
  if (error) throw conflict('offer_exists', 'An active offer already exists for this order');
  await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'offers.updated', payload: { offerId: off.id } });
  return off;
});

router.post('/offers/:id/sell', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'orders.create');
  const offerId = uuid(ctx.params.id, 'id');
  const s = branchSettings(p.branch.settings);
  const accessKey = randomToken(24);
  const idemKey = ctx.req.headers.get('idempotency-key') ?? null;
  const { data: created, error } = await sb.schema('app').rpc('rpc_buy_surplus_offer', {
    p_tenant_id: p.tenant.id, p_branch_id: p.branch.id, p_offer_id: offerId,
    p_customer_name: str(ctx.body?.customer?.name || 'Walk-in', 'customer.name', { max: 60 }),
    p_customer_phone: '9999999999', p_access_key_hash: await sha256(accessKey),
    p_hold_minutes: s.holdMinutes, p_actor_id: p.userId, p_channel: 'walkin_pos',
    p_idempotency_key: idemKey, p_request_hash: idemKey ? await sha256(JSON.stringify({ offerId })) : null,
  });
  if (error) throw conflict('offer_unavailable', error.message);
  const gw = getPaymentGateway();
  let payment: any = null;
  if (gw.name !== 'disabled') {
    const gwOrder = await gw.createOrder({ amountPaise: created.totalPaise, currency: 'INR', receipt: `ord_${created.orderNumber}` });
    const { data: payRow } = await sb.from('payments').insert({
      tenant_id: p.tenant.id, order_id: created.orderId, gateway: gw.name, gateway_order_id: gwOrder.gatewayOrderId, amount_paise: created.totalPaise, status: 'created',
    }).select().single();
    payment = { paymentId: payRow.id, gateway: gw.name, gatewayOrderId: gwOrder.gatewayOrderId };
  }
  const payUrl = `${cfg.publicUrl}/pay/${created.orderId}#k=${accessKey}`;
  return { ...created, deal: true, accessKey, payment, payUrl, localPayUrl: `/pay/${created.orderId}#k=${accessKey}`, payQrSvg: qrSvg(payUrl) };
});

router.post('/offers/:id/withdraw', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'noshow.override');
  const offerId = uuid(ctx.params.id, 'id');
  const { data: off } = await sb.from('surplus_offers').update({ status: 'withdrawn', updated_at: new Date().toISOString() })
    .eq('id', offerId).eq('tenant_id', p.tenant.id).eq('status', 'available').select().maybeSingle();
  if (!off) throw conflict('cannot_withdraw', 'Offer is no longer open');
  await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'offers.updated', payload: { offerId } });
  return { ok: true };
});

router.post('/orders/:id/no-show-override', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'noshow.override');
  const id = uuid(ctx.params.id, 'id');
  const why = reasonStr(ctx.body?.reason);
  const to = ctx.body?.action === 'collected' ? 'collected' : 'ready';
  const { data: ord } = await sb.from('orders').select('*').eq('id', id).eq('tenant_id', p.tenant.id).maybeSingle();
  if (!ord) throw notFound('Order');
  if (ord.status !== 'no_show') throw conflict('not_no_show', 'Order is not marked no-show');
  await sb.from('orders').update({ status: to, updated_at: new Date().toISOString() }).eq('id', id);
  await sb.from('no_show_records').update({ overridden_at: new Date().toISOString(), override_reason: why, override_by: p.userId }).eq('order_id', id);
  await sb.from('audit_logs').insert({ tenant_id: p.tenant.id, actor_id: p.userId, action: 'order.no_show_override', entity: 'order', entity_id: id, reason: why, data: { to } });
  return { status: to };
});

router.patch('/orders/:id/status', async (ctx) => {
  const sb = getAdminClient();
  const id = uuid(ctx.params.id, 'id');
  const to = String(ctx.body?.status ?? '');

  if (to === 'cancelled') {
    const p = await need(sb, ctx.req, 'orders.cancel');
    const { data, error } = await sb.schema('app').rpc('rpc_cancel_order', {
      p_tenant_id: p.tenant.id, p_order_id: id, p_actor_id: p.userId, p_source: 'seller', p_reason: reasonStr(ctx.body?.reason), p_refund_amount_paise: null,
    });
    if (error) throw conflict('cancel_failed', error.message);
    return data;
  }

  const p = await need(sb, ctx.req, 'kitchen.update');
  if (!['preparing', 'ready'].includes(to)) throw bad('validation', 'Kitchen can set preparing or ready');
  const { data: o } = await sb.from('orders').select('*').eq('id', id).eq('tenant_id', p.tenant.id).eq('branch_id', p.branch.id).maybeSingle();
  if (!o) throw notFound('Order');

  const tsCol = to === 'preparing' ? 'preparing_at' : 'ready_at';
  const { data: updated } = await sb
    .from('orders')
    .update({ status: to, [tsCol]: o[tsCol] ?? new Date().toISOString(), updated_at: new Date().toISOString() })
    .eq('id', id)
    .eq('status', o.status)
    .select()
    .maybeSingle();
  if (!updated) throw conflict('stale_state', 'Order was updated concurrently');

  await sb.from('order_status_history').insert({ tenant_id: p.tenant.id, order_id: id, from_status: o.status, to_status: to, actor_id: p.userId, source: 'kitchen' });
  await sb.from('outbox_events').insert({
    tenant_id: p.tenant.id, branch_id: p.branch.id, order_id: id,
    type: to === 'ready' ? 'order.ready' : 'order.updated',
    payload: { orderId: id, orderNumber: o.order_number, status: to },
  });

  // Consume reserved inventory on kitchen start/ready
  const { data: resRows } = await sb.from('inventory_reservations').update({ status: 'consumed', updated_at: new Date().toISOString() }).eq('order_id', id).eq('status', 'reserved').select();
  for (const r of resRows ?? []) {
    await sb.schema('app').rpc('rpc_adjust_stock', {
      p_tenant_id: p.tenant.id, p_branch_id: p.branch.id, p_ingredient_id: r.ingredient_id,
      p_kind: 'consume', p_on_hand_delta: -Number(r.qty), p_reserved_delta: -Number(r.qty),
      p_reason: null, p_actor_id: p.userId, p_ref_type: 'order', p_ref_id: id,
    });
  }
  return { status: updated.status };
});

router.post('/orders/:id/reject', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.reject');
  const id = uuid(ctx.params.id, 'id');
  const why = reasonStr(ctx.body?.reason);
  const soldOut: string[] = Array.isArray(ctx.body?.soldOutProductIds) ? ctx.body.soldOutProductIds.map((x: unknown, i: number) => uuid(x, `soldOut[${i}]`)) : [];

  const { data, error } = await sb.schema('app').rpc('rpc_cancel_order', {
    p_tenant_id: p.tenant.id, p_order_id: id, p_actor_id: p.userId, p_source: 'seller', p_reason: `Rejected by the stall: ${why}`, p_refund_amount_paise: null,
  });
  if (error) throw conflict('cannot_reject', error.message);

  if (soldOut.length) {
    await sb.from('products').update({ available: false }).eq('tenant_id', p.tenant.id).in('id', soldOut);
    await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'menu.updated', payload: { soldOut } });
  }
  await sb.from('audit_logs').insert({ tenant_id: p.tenant.id, actor_id: p.userId, action: 'order.rejected', entity: 'order', entity_id: id, reason: why, data: { soldOut } });
  return { ...data, soldOut };
});

// ───────────── Pickup Verification & Collection ─────────────
async function lookupCredential(sb: any, pepper: string, tenantId: string, body: any) {
  const qr = body?.qr ? String(body.qr).trim() : '';
  if (qr) {
    if (!qr.startsWith('QP1.') || qr.length > 100) throw bad('invalid_credential', 'Not a QuickPick pickup code');
    const { data: c } = await sb.from('pickup_credentials').select('*').eq('qr_hash', await sha256(qr)).is('revoked_at', null).maybeSingle();
    if (!c || c.tenant_id !== tenantId) throw new HttpError(404, 'invalid_credential', 'Pickup code not recognised');
    return { c, via: 'qr' as const };
  }
  const orderNumber = body?.orderNumber ? int(body.orderNumber, 'orderNumber', 1, 1e9) : null;
  const otp = body?.otp ? String(body.otp).trim() : '';
  if (orderNumber && otp) {
    if (!/^\d{6}$/.test(otp)) throw bad('invalid_credential', 'OTP must be 6 digits');
    const { data: ord } = await sb.from('orders').select('id').eq('tenant_id', tenantId).eq('order_number', orderNumber).maybeSingle();
    const { data: c } = ord ? await sb.from('pickup_credentials').select('*').eq('order_id', ord.id).is('revoked_at', null).maybeSingle() : { data: null };
    if (!c) throw new HttpError(404, 'invalid_credential', 'No active pickup code for that order number');
    if (c.otp_attempts >= 5) throw new HttpError(423, 'otp_locked', 'Too many wrong OTP attempts. Use QR or reissue.');
    if (!safeEqualHex(await otpHash(pepper, c.id, otp), c.otp_hash)) {
      await sb.from('pickup_credentials').update({ otp_attempts: c.otp_attempts + 1 }).eq('id', c.id);
      throw new HttpError(401, 'wrong_otp', `Wrong OTP. ${Math.max(0, 4 - c.otp_attempts)} attempt(s) left.`);
    }
    return { c, via: 'otp' as const };
  }
  throw bad('validation', 'Provide a QR code, or an order number with its OTP');
}

router.post('/pickup/verify', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'pickup.collect');
  const { c, via } = await lookupCredential(sb, cfg.pepper, p.tenant.id, ctx.body);
  if (c.branch_id !== p.branch.id) throw conflict('wrong_branch', 'This order belongs to a different branch');
  if (c.redeemed_at) throw conflict('already_collected', `Already collected at ${new Date(c.redeemed_at).toISOString()}`);
  if (new Date(c.expires_at) < new Date()) throw conflict('credential_expired', 'Pickup code has expired. Ask the manager to reissue.');
  const { data: o } = await sb.from('orders').select('*').eq('id', c.order_id).single();
  if (o.status === 'no_show') throw conflict('no_show', 'Order was marked no-show. A manager can override it with a reason.');
  if (!['confirmed', 'preparing', 'ready'].includes(o.status)) throw conflict('not_collectable', `Order is ${o.status}`);
  const { data: items } = await sb.from('order_items').select('*').eq('order_id', o.id);
  return {
    ok: true, via, readyToCollect: o.status === 'ready',
    order: {
      id: o.id, orderNumber: o.order_number, status: o.status,
      customerName: firstName(o.customer_name), customerPhone: maskPhone(o.customer_phone),
      pickupStart: o.pickup_start, pickupEnd: o.pickup_end, totalPaise: o.total_paise,
      items: (items ?? []).map((i: any) => ({ name: i.product_name, variant: i.variant_name, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name) })),
    },
  };
});

router.post('/pickup/collect', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'pickup.collect');
  const { c, via } = await lookupCredential(sb, cfg.pepper, p.tenant.id, ctx.body);
  const { data, error } = await sb.schema('app').rpc('rpc_collect_pickup', {
    p_tenant_id: p.tenant.id, p_branch_id: p.branch.id, p_credential_id: c.id, p_via: via, p_actor_id: p.userId,
  });
  if (error) throw conflict('pickup_failed', error.message);
  return data;
});

router.post('/orders/:id/reissue-pickup', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'pickup.reissue');
  const id = uuid(ctx.params.id, 'id');
  const why = reasonStr(ctx.body?.reason);
  const { data: o } = await sb.from('orders').select('*').eq('id', id).eq('tenant_id', p.tenant.id).maybeSingle();
  if (!o) throw notFound('Order');
  const credId = crypto.randomUUID();
  const { qrHash, otpHash: oh } = await deriveCredentialHashes(cfg.pepper, credId);
  const grace = branchSettings(p.branch.settings).graceMinutes;
  const expiresAt = new Date(new Date(o.pickup_end).getTime() + (grace + 24 * 60) * 60_000).toISOString();
  await sb.from('pickup_credentials').update({ revoked_at: new Date().toISOString() }).eq('order_id', id).is('revoked_at', null);
  await sb.from('pickup_credentials').insert({ id: credId, tenant_id: p.tenant.id, branch_id: p.branch.id, order_id: id, qr_hash: qrHash, otp_hash: oh, expires_at: expiresAt });
  await sb.from('audit_logs').insert({ tenant_id: p.tenant.id, actor_id: p.userId, action: 'pickup.credential_reissued', entity: 'order', entity_id: id, reason: why });
  return { ok: true };
});

// ───────────── Slots, Inventory, Catalog, Settings, Reports, Audit ─────────────
router.get('/slots', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  const d = ctx.query.get('date') ?? localDateKey(new Date(), p.branch.timezone);
  const { start, end } = localDayRange(d, p.branch.timezone);
  const { data: rows } = await sb.from('time_slots').select('*').eq('branch_id', p.branch.id).gte('starts_at', start.toISOString()).lt('starts_at', end.toISOString()).order('starts_at');
  return { slots: (rows ?? []).map((s: any) => ({ id: s.id, startsAt: s.starts_at, endsAt: s.ends_at, maxPrepPoints: s.max_prep_points, usedPrepPoints: s.used_prep_points, maxPickups: s.max_pickups, usedPickups: s.used_pickups, closed: s.closed, closeReason: s.close_reason })) };
});

router.patch('/slots/:id', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'slots.manage');
  const id = uuid(ctx.params.id, 'id');
  const { data: s } = await sb.from('time_slots').select('*').eq('id', id).eq('branch_id', p.branch.id).maybeSingle();
  if (!s) throw notFound('Slot');
  const closed = ctx.body?.closed !== undefined ? !!ctx.body.closed : s.closed;
  const maxPrep = ctx.body?.maxPrepPoints !== undefined ? Math.max(int(ctx.body.maxPrepPoints, 'maxPrepPoints', 0, 10000), s.used_prep_points) : s.max_prep_points;
  const maxPick = ctx.body?.maxPickups !== undefined ? Math.max(int(ctx.body.maxPickups, 'maxPickups', 0, 1000), s.used_pickups) : s.max_pickups;
  const { data: u } = await sb.from('time_slots').update({ closed, close_reason: closed ? (ctx.body?.reason ?? null) : null, max_prep_points: maxPrep, max_pickups: maxPick }).eq('id', id).select().single();
  await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'slot.updated', payload: { slotId: id } });
  return { id: u.id, closed: u.closed, maxPrepPoints: u.max_prep_points, maxPickups: u.max_pickups };
});

router.post('/slots/generate', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'slots.manage');
  const s = branchSettings(p.branch.settings);
  let created = 0;
  const baseDate = new Date();
  for (let dayOffset = 0; dayOffset < s.horizonDays; dayOffset++) {
    const d = new Date(baseDate.getTime() + dayOffset * 86400_000);
    const dk = localDateKey(d, p.branch.timezone);
    if (s.closedDates.includes(dk)) continue;
    const [y, m, dd] = dk.split('-').map(Number);
    const wd = zonedParts(d, p.branch.timezone).weekday as keyof typeof s.hours;
    for (const [openHm, closeHm] of s.hours[wd] ?? []) {
      const [oh, om] = openHm.split(':').map(Number);
      const [ch, cm] = closeHm.split(':').map(Number);
      let cur = zonedWallTimeToUtc(y, m, dd, oh, om, p.branch.timezone);
      const end = zonedWallTimeToUtc(y, m, dd, ch, cm, p.branch.timezone);
      while (cur.getTime() + s.slotMinutes * 60_000 <= end.getTime()) {
        const next = new Date(cur.getTime() + s.slotMinutes * 60_000);
        const { error } = await sb.from('time_slots').insert({
          tenant_id: p.tenant.id, branch_id: p.branch.id, starts_at: cur.toISOString(), ends_at: next.toISOString(),
          max_prep_points: s.maxPrepPoints, max_pickups: s.maxPickups,
        });
        if (!error) created++;
        cur = next;
      }
    }
  }
  return { created };
});

router.get('/inventory', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'inventory.view');
  const [{ data: ings }, { data: bals }] = await Promise.all([
    sb.from('ingredients').select('*').eq('tenant_id', p.tenant.id).order('name'),
    sb.from('inventory_balances').select('*').eq('branch_id', p.branch.id),
  ]);
  const bMap = new Map((bals ?? []).map((b: any) => [b.ingredient_id, b]));
  return {
    ingredients: (ings ?? []).map((i: any) => {
      const b = bMap.get(i.id);
      const onHand = Number(b?.on_hand ?? 0);
      const reserved = Number(b?.reserved ?? 0);
      const available = round3(onHand - reserved);
      return { id: i.id, name: i.name, unit: i.unit, onHand, reserved, available, lowThreshold: Number(i.low_threshold), low: available <= Number(i.low_threshold) };
    }),
  };
});

router.post('/inventory/adjust', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'inventory.adjust');
  const kind = String(ctx.body?.kind ?? '');
  if (!['purchase', 'wastage', 'adjustment', 'opening'].includes(kind)) throw bad('validation', 'Invalid kind');
  const ingId = uuid(ctx.body?.ingredientId, 'ingredientId');
  const qty = num(ctx.body?.qty, 'qty', -1e7, 1e7);
  const delta = kind === 'wastage' ? -Math.abs(qty) : (kind === 'purchase' || kind === 'opening') ? Math.abs(qty) : qty;
  const { data, error } = await sb.schema('app').rpc('rpc_adjust_stock', {
    p_tenant_id: p.tenant.id, p_branch_id: p.branch.id, p_ingredient_id: ingId,
    p_kind: kind, p_on_hand_delta: delta, p_reserved_delta: 0, p_reason: reasonStr(ctx.body?.reason), p_actor_id: p.userId,
  });
  if (error) throw bad('adjust_failed', error.message);
  return { ...data, delta, unit: String(ctx.body?.unit ?? '') };
});

router.get('/inventory/movements', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'inventory.view');
  const { data: rows } = await sb
    .from('stock_movements')
    .select('created_at, kind, on_hand_delta, reserved_delta, reason, ref_type, ref_id, ingredients!inner(name, unit), users(name)')
    .eq('branch_id', p.branch.id)
    .order('created_at', { ascending: false })
    .limit(200);
  return {
    movements: (rows ?? []).map((m: any) => ({
      created_at: m.created_at, kind: m.kind, on_hand_delta: Number(m.on_hand_delta), reserved_delta: Number(m.reserved_delta),
      reason: m.reason, ref_type: m.ref_type, ref_id: m.ref_id, name: m.ingredients?.name, unit: m.ingredients?.unit, actor: m.users?.name ?? null,
    })),
  };
});

router.get('/products', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'kitchen.view');
  return getMenu(sb, p.tenant.id);
});

router.patch('/products/:id', async (ctx) => {
  const sb = getAdminClient();
  const id = uuid(ctx.params.id, 'id');
  const b = ctx.body ?? {};
  const editsMenu = ['pricePaise', 'prepPoints', 'name', 'description', 'isVeg', 'categoryId', 'offerPct', 'offerLabel', 'offerEndsAt'].some((k) => b[k] !== undefined);
  const p = await need(sb, ctx.req, editsMenu ? 'catalog.manage' : 'catalog.availability');
  const patch: Record<string, unknown> = {};
  if (b.available !== undefined) patch.available = !!b.available;
  if (b.pricePaise !== undefined) patch.price_paise = int(b.pricePaise, 'pricePaise', 0, 10_000_000);
  if (b.prepPoints !== undefined) patch.prep_points = int(b.prepPoints, 'prepPoints', 0, 1000);
  if (b.name !== undefined) patch.name = str(b.name, 'name', { max: 80 });
  if (b.offerPct !== undefined) patch.offer_pct = int(b.offerPct, 'offerPct', 0, 90);
  if (b.offerLabel !== undefined) patch.offer_label = b.offerLabel ? str(b.offerLabel, 'offerLabel', { max: 40 }) : null;
  if (b.offerEndsAt !== undefined) patch.offer_ends_at = b.offerEndsAt || null;

  const { data: u } = await sb.from('products').update(patch).eq('id', id).eq('tenant_id', p.tenant.id).select().maybeSingle();
  if (!u) throw notFound('Product');
  await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'menu.updated', payload: { productId: id } });
  return { id, ...patch };
});

router.post('/categories', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'catalog.manage');
  const name = str(ctx.body?.name, 'name', { max: 40 });
  const { data: c, error } = await sb.from('categories').insert({ tenant_id: p.tenant.id, name, sort: 99 }).select('id, name, sort').single();
  if (error) throw new Error(error.message);
  return c;
});

router.post('/products', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'catalog.manage');
  const b = ctx.body ?? {};
  const name = str(b.name, 'name', { max: 80 });
  const price = int(b.pricePaise, 'pricePaise', 0, 10_000_000);
  const prep = b.prepPoints !== undefined ? int(b.prepPoints, 'prepPoints', 0, 1000) : 1;
  let categoryId = b.categoryId ? uuid(b.categoryId, 'categoryId') : null;
  if (!categoryId && b.newCategory) {
    const { data: nc } = await sb.from('categories').insert({ tenant_id: p.tenant.id, name: str(b.newCategory, 'newCategory', { max: 40 }), sort: 99 }).select('id').single();
    categoryId = nc?.id ?? null;
  }
  const sku = `${name.toUpperCase().replace(/[^A-Z0-9]+/g, '-').replace(/^-|-$/g, '').slice(0, 16) || 'ITEM'}-${Math.floor(Math.random() * 900 + 100)}`;
  const { data: prod, error } = await sb.from('products').insert({
    tenant_id: p.tenant.id, category_id: categoryId, sku, name, description: b.description ? str(b.description, 'description', { min: 0, max: 300 }) : '',
    is_veg: b.isVeg !== false, price_paise: price, prep_points: prep, available: true, sort: 99,
    offer_pct: b.offerPct ? int(b.offerPct, 'offerPct', 0, 90) : 0, offer_label: b.offerLabel ? str(b.offerLabel, 'offerLabel', { max: 40 }) : null,
  }).select('id, sku').single();
  if (error) throw new Error(error.message);
  for (const [i, v] of (Array.isArray(b.variants) ? b.variants : []).slice(0, 10).entries()) {
    await sb.from('product_variants').insert({ tenant_id: p.tenant.id, product_id: prod.id, name: str(v?.name, 'variant', { max: 40 }), price_delta_paise: int(v?.priceDeltaPaise ?? 0, 'delta', -10_000_000, 10_000_000), prep_points_delta: int(v?.prepPointsDelta ?? 0, 'prep', -1000, 1000), sort: i });
  }
  for (const a of (Array.isArray(b.addons) ? b.addons : []).slice(0, 20)) {
    await sb.from('addons').insert({ tenant_id: p.tenant.id, product_id: prod.id, name: str(a?.name, 'addon', { max: 40 }), price_paise: int(a?.pricePaise ?? 0, 'price', 0, 10_000_000) });
  }
  await sb.from('outbox_events').insert({ tenant_id: p.tenant.id, branch_id: p.branch.id, type: 'menu.updated', payload: { productId: prod.id } });
  return { id: prod.id, sku: prod.sku };
});

router.post('/products/:id/archive', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'catalog.manage');
  const id = uuid(ctx.params.id, 'id');
  const { data: row } = await sb.from('products').update({ deleted_at: new Date().toISOString(), available: false }).eq('id', id).eq('tenant_id', p.tenant.id).is('deleted_at', null).select('id').maybeSingle();
  if (!row) throw notFound('Product');
  return { ok: true };
});

router.get('/reports/daily', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'reports.view');
  const d = ctx.query.get('date') ?? localDateKey(new Date(), p.branch.timezone);
  const { start, end } = localDayRange(d, p.branch.timezone);
  const { data: ords } = await sb.from('orders').select('id, status, channel, subtotal_paise, tax_paise, total_paise, confirmed_at, ready_at')
    .eq('tenant_id', p.tenant.id).eq('branch_id', p.branch.id).gte('pickup_start', start.toISOString()).lt('pickup_start', end.toISOString());
  const paid = (ords ?? []).filter((o: any) => ['confirmed', 'preparing', 'ready', 'collected', 'no_show'].includes(o.status));
  const grossPaise = paid.reduce((a: number, o: any) => a + o.total_paise, 0);
  const taxPaise = paid.reduce((a: number, o: any) => a + o.tax_paise, 0);
  const byChannelMap = new Map<string, { channel: string; orders: number; paise: number }>();
  for (const o of paid) {
    const cur = byChannelMap.get(o.channel) ?? { channel: o.channel, orders: 0, paise: 0 };
    cur.orders++; cur.paise += o.total_paise;
    byChannelMap.set(o.channel, cur);
  }
  const byStatusMap = new Map<string, { status: string; count: number; amountPaise: number }>();
  for (const o of ords ?? []) {
    const cur = byStatusMap.get(o.status) ?? { status: o.status, count: 0, amountPaise: 0 };
    cur.count++; cur.amountPaise += o.total_paise;
    byStatusMap.set(o.status, cur);
  }
  return {
    date: d, orders: paid.length, grossPaise, netPaise: grossPaise - taxPaise, taxPaise, refundsPaise: 0,
    aovPaise: paid.length ? Math.round(grossPaise / paid.length) : 0,
    channels: [...byChannelMap.values()], productMix: [], slots: [], paymentStatus: [...byStatusMap.values()], avgPrepMinutes: null,
  };
});

router.get('/reports/inventory', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'reports.view');
  const { data: ings } = await sb.from('ingredients').select('id, name, unit').eq('tenant_id', p.tenant.id).order('name');
  const { data: bals } = await sb.from('inventory_balances').select('ingredient_id, on_hand, reserved').eq('branch_id', p.branch.id);
  const bMap = new Map((bals ?? []).map((b: any) => [b.ingredient_id, b]));
  return {
    rows: (ings ?? []).map((i: any) => {
      const b = bMap.get(i.id);
      return { name: i.name, unit: i.unit, opening: 0, purchases: 0, reserved: Number(b?.reserved ?? 0), consumed: 0, wastage: 0, closing: Number(b?.on_hand ?? 0) };
    }),
  };
});

router.get('/settings', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'orders.view');
  return { settings: branchSettings(p.branch.settings), timezone: p.branch.timezone };
});

router.patch('/settings', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'settings.manage');
  const merged = { ...(p.branch.settings as object ?? {}), ...(ctx.body ?? {}) };
  const { data: b } = await sb.from('branches').update({ settings: merged }).eq('id', p.branch.id).select('settings').single();
  return { settings: branchSettings(b?.settings) };
});

router.get('/audit', async (ctx) => {
  const sb = getAdminClient();
  const p = await need(sb, ctx.req, 'staff.manage');
  const { data: entries } = await sb.from('audit_logs').select('at, action, entity, entity_id, reason, data').eq('tenant_id', p.tenant.id).order('at', { ascending: false }).limit(200);
  return { entries: entries ?? [] };
});

router.get('/store-qr.svg', async (ctx) => {
  const sb = getAdminClient();
  const cfg = getEnvConfig();
  const p = await need(sb, ctx.req, 'orders.view');
  const url = `${cfg.publicUrl}/s/${p.tenant.slug}${ctx.query.get('walkin') ? '?walkin=1' : ''}`;
  const svg = qrSvg(url);
  return new Response(svg, {
    status: 200,
    headers: { 'Content-Type': 'image/svg+xml', 'Cache-Control': 'no-store', ...corsHeaders(ctx.req), ...SECURITY_HEADERS },
  });
});

Deno.serve((req) => router.handle(req, 'seller'));
