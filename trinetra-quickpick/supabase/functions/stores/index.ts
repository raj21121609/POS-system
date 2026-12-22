// Public Storefront Edge Function: /functions/v1/stores/*
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient, getEnvConfig } from '../_shared/db.ts';
import { branchSettings, orderTerms } from '../_shared/settings.ts';
import { getMenu } from '../_shared/catalog.ts';
import { int, localDateKey, notFound, zonedParts } from '../_shared/util.ts';

const router = new EdgeRouter();

async function storeBySlug(slug: string) {
  const sb = getAdminClient();
  const { data: tenant } = await sb.from('tenants').select('*').eq('slug', slug).maybeSingle();
  if (!tenant) throw notFound('Store');
  const { data: branches } = await sb.from('branches').select('*').eq('tenant_id', tenant.id).order('created_at').limit(1);
  const branch = branches?.[0];
  if (!branch) throw notFound('Store branch');
  return { sb, tenant, branch };
}

function storeState(branch: any, now = new Date()) {
  const s = branchSettings(branch.settings);
  const p = localDateKey(now, branch.timezone);
  const wd = zonedParts(now, branch.timezone).weekday as keyof typeof s.hours;
  const zp = zonedParts(now, branch.timezone);
  const hm = `${String(zp.hh).padStart(2, '0')}:${String(zp.mm).padStart(2, '0')}`;
  const openNow = !s.closedDates.includes(p) && (s.hours[wd] ?? []).some(([a, b]) => hm >= a && hm < b);
  return { openNow, acceptingOrders: s.acceptingOrders, hoursToday: s.hours[wd] ?? [], closedToday: s.closedDates.includes(p) };
}

router.get('/:slug', async (ctx) => {
  const { tenant, branch } = await storeBySlug(ctx.params.slug);
  const cfg = getEnvConfig();
  const s = branchSettings(branch.settings);
  return {
    slug: tenant.slug,
    name: tenant.name,
    status: tenant.status,
    branch: { name: branch.name, address: branch.address, timezone: branch.timezone },
    ...storeState(branch),
    slotMinutes: s.slotMinutes,
    holdMinutes: s.holdMinutes,
    graceMinutes: s.graceMinutes,
    taxBps: s.taxBps,
    feePaise: s.feePaise,
    cancellationPolicy: s.cancellationPolicy,
    gateway: cfg.gateway,
    terms: orderTerms(s),
    cancelCutoffHours: s.cancelCutoffHours,
    cancelRefundPct: s.cancelRefundPct,
  };
});

router.get('/:slug/menu', async (ctx) => {
  const { sb, tenant } = await storeBySlug(ctx.params.slug);
  return getMenu(sb, tenant.id);
});

router.get('/:slug/slots', async (ctx) => {
  const { sb, branch } = await storeBySlug(ctx.params.slug);
  const s = branchSettings(branch.settings);
  const points = ctx.query.get('points') ? int(ctx.query.get('points'), 'points', 0, 10000) : 0;
  const now = new Date();
  const minStart = new Date(now.getTime() + s.leadTimeMinutes * 60_000).toISOString();
  const horizonEnd = new Date(now.getTime() + s.horizonDays * 86400_000).toISOString();

  const { data: slots } = await sb
    .from('time_slots')
    .select('*')
    .eq('branch_id', branch.id)
    .eq('closed', false)
    .gt('ends_at', now.toISOString())
    .lte('starts_at', horizonEnd)
    .order('starts_at');

  const view = (slots ?? []).map((sl: any) => {
    const fits = !sl.closed && sl.starts_at >= minStart && sl.used_pickups < sl.max_pickups && sl.used_prep_points + points <= sl.max_prep_points;
    return {
      id: sl.id,
      startsAt: sl.starts_at,
      endsAt: sl.ends_at,
      fits,
      remainingPickups: sl.max_pickups - sl.used_pickups,
      load: sl.max_prep_points ? Math.round((sl.used_prep_points / sl.max_prep_points) * 100) : 100,
    };
  });
  return { asap: view.find((v) => v.fits) ?? null, slots: view };
});

router.get('/:slug/offers', async (ctx) => {
  const { sb, branch } = await storeBySlug(ctx.params.slug);
  const { data: offers } = await sb
    .from('surplus_offers')
    .select('id, discount_pct, original_paise, price_paise, expires_at, source_order_id')
    .eq('branch_id', branch.id)
    .eq('status', 'available')
    .gt('expires_at', new Date().toISOString())
    .order('expires_at');

  const srcIds = (offers ?? []).map((o: any) => o.source_order_id);
  const { data: items } = srcIds.length
    ? await sb.from('order_items').select('order_id, product_name, variant_name, is_veg, qty, addons').in('order_id', srcIds)
    : { data: [] };

  return {
    offers: (offers ?? []).map((o: any) => ({
      id: o.id,
      discountPct: o.discount_pct,
      originalPaise: o.original_paise,
      pricePaise: o.price_paise,
      expiresAt: o.expires_at,
      items: (items ?? []).filter((i: any) => i.order_id === o.source_order_id).map((i: any) => ({
        name: i.product_name, variant: i.variant_name, isVeg: i.is_veg, qty: i.qty, addons: (i.addons ?? []).map((a: any) => a.name),
      })),
    })),
  };
});

Deno.serve((req) => router.handle(req, 'stores'));
