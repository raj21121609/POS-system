// Catalog & server-side quote calculation (ported from catalog/catalog.ts).
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { branchSettings } from './settings.ts';
import { bad, int, uuid } from './util.ts';

export type CartItem = { productId: string; variantId: string | null; addonIds: string[]; qty: number };

export function parseCart(raw: unknown): CartItem[] {
  if (!Array.isArray(raw) || !raw.length || raw.length > 40) {
    throw bad('validation', 'items must be a non-empty array (max 40 lines)');
  }
  return raw.map((it: any, i: number) => ({
    productId: uuid(it?.productId, `items[${i}].productId`),
    variantId: it?.variantId ? uuid(it.variantId, `items[${i}].variantId`) : null,
    addonIds: Array.isArray(it?.addonIds) ? [...new Set(it.addonIds.map((a: unknown, j: number) => uuid(a, `items[${i}].addonIds[${j}]`)))] : [],
    qty: int(it?.qty, `items[${i}].qty`, 1, 50),
  }));
}

export function activeOffer(p: { offer_pct?: number; offer_label?: string | null; offer_ends_at?: string | null }, now = Date.now()) {
  const pct = p.offer_pct ?? 0;
  if (!pct || (p.offer_ends_at && new Date(p.offer_ends_at).getTime() <= now)) return null;
  return { pct, label: p.offer_label || `${pct}% off`, endsAt: p.offer_ends_at ?? null };
}

export async function getMenu(sb: SupabaseClient, tenantId: string) {
  const [{ data: cats }, { data: prods }, { data: vars }, { data: addons }] = await Promise.all([
    sb.from('categories').select('id, name, sort').eq('tenant_id', tenantId).is('deleted_at', null).order('sort').order('name'),
    sb.from('products').select('id, category_id, sku, name, description, image_url, is_veg, price_paise, prep_points, available, offer_pct, offer_label, offer_ends_at')
      .eq('tenant_id', tenantId).is('deleted_at', null).order('sort').order('name'),
    sb.from('product_variants').select('id, product_id, name, price_delta_paise, prep_points_delta')
      .eq('tenant_id', tenantId).is('deleted_at', null).order('sort').order('name'),
    sb.from('addons').select('id, product_id, name, price_paise')
      .eq('tenant_id', tenantId).is('deleted_at', null).order('name'),
  ]);

  const now = Date.now();
  return {
    categories: cats ?? [],
    products: (prods ?? []).map((p: any) => {
      const offer = activeOffer(p, now);
      return {
        id: p.id, categoryId: p.category_id, sku: p.sku, name: p.name, description: p.description, imageUrl: p.image_url,
        isVeg: p.is_veg, pricePaise: p.price_paise, prepPoints: p.prep_points, available: p.available, offer,
        variants: (vars ?? []).filter((v: any) => v.product_id === p.id).map((v: any) => ({
          id: v.id, name: v.name, priceDeltaPaise: v.price_delta_paise, prepPointsDelta: v.prep_points_delta,
        })),
        addons: (addons ?? []).filter((a: any) => a.product_id === p.id).map((a: any) => ({
          id: a.id, name: a.name, pricePaise: a.price_paise,
        })),
      };
    }),
  };
}

export async function buildQuote(sb: SupabaseClient, tenantId: string, branch: { settings: unknown }, cart: CartItem[]) {
  const s = branchSettings(branch.settings);
  const pids = [...new Set(cart.map((c) => c.productId))];
  const [{ data: prods }, { data: vars }, { data: addons }, { data: recs }] = await Promise.all([
    sb.from('products').select('*').eq('tenant_id', tenantId).in('id', pids).is('deleted_at', null),
    sb.from('product_variants').select('*').eq('tenant_id', tenantId).in('product_id', pids).is('deleted_at', null),
    sb.from('addons').select('*').eq('tenant_id', tenantId).in('product_id', pids).is('deleted_at', null),
    sb.from('recipes').select('product_id, variant_id, current_version_id').eq('tenant_id', tenantId).in('product_id', pids),
  ]);

  const prodMap = new Map((prods ?? []).map((p: any) => [p.id, p]));
  const now = Date.now();
  const lines: any[] = [];

  for (const item of cart) {
    const p = prodMap.get(item.productId);
    if (!p) throw bad('unknown_product', 'One of the items is not on this menu');
    if (!p.available) throw bad('item_unavailable', `${p.name} is sold out right now`);

    const pVars = (vars ?? []).filter((v: any) => v.product_id === p.id);
    let v: any = null;
    if (pVars.length > 0) {
      if (!item.variantId) throw bad('variant_required', `Please choose an option for ${p.name}`);
      v = pVars.find((x: any) => x.id === item.variantId);
      if (!v) throw bad('unknown_variant', `Invalid option for ${p.name}`);
    } else if (item.variantId) {
      throw bad('unknown_variant', `${p.name} does not have options`);
    }

    const pickedAddons = item.addonIds.map((aid) => {
      const a = (addons ?? []).find((x: any) => x.id === aid && x.product_id === p.id);
      if (!a) throw bad('unknown_addon', `Invalid add-on for ${p.name}`);
      return { id: a.id, name: a.name, pricePaise: a.price_paise as number };
    });

    const baseUnit = p.price_paise + (v?.price_delta_paise ?? 0);
    const offer = activeOffer(p, now);
    const discountedBase = offer ? Math.round((baseUnit * (100 - offer.pct)) / 100) : baseUnit;
    const unitPricePaise = discountedBase + pickedAddons.reduce((acc, a) => acc + a.pricePaise, 0);
    const lineTotalPaise = unitPricePaise * item.qty;
    const taxPaise = Math.round((lineTotalPaise * s.taxBps) / 10_000);
    const prepPoints = Math.max(0, p.prep_points + (v?.prep_points_delta ?? 0)) * item.qty;

    const rec = (recs ?? []).find((r: any) => r.product_id === p.id && r.variant_id === (v?.id ?? null))
      ?? (recs ?? []).find((r: any) => r.product_id === p.id && r.variant_id === null);

    lines.push({
      productId: p.id, variantId: v?.id ?? null, sku: p.sku, productName: p.name, variantName: v?.name ?? null,
      isVeg: p.is_veg, addons: pickedAddons, qty: item.qty, unitPricePaise, lineTotalPaise, taxPaise,
      prepPoints, recipeVersionId: rec?.current_version_id ?? null,
    });
  }

  const subtotalPaise = lines.reduce((a, l) => a + l.lineTotalPaise, 0);
  const taxPaise = lines.reduce((a, l) => a + l.taxPaise, 0);
  const feePaise = s.feePaise;
  const totalPaise = subtotalPaise + taxPaise + feePaise;
  const prepPoints = lines.reduce((a, l) => a + l.prepPoints, 0);

  return { lines, subtotalPaise, taxPaise, feePaise, totalPaise, prepPoints, currency: 'INR' };
}

export const publicQuote = (qt: Awaited<ReturnType<typeof buildQuote>>) => ({
  lines: qt.lines.map((l) => ({
    productId: l.productId, variantId: l.variantId, name: l.productName, variant: l.variantName,
    isVeg: l.isVeg, addons: l.addons, qty: l.qty, unitPricePaise: l.unitPricePaise, lineTotalPaise: l.lineTotalPaise,
  })),
  subtotalPaise: qt.subtotalPaise, taxPaise: qt.taxPaise, feePaise: qt.feePaise, totalPaise: qt.totalPaise,
  prepPoints: qt.prepPoints, currency: qt.currency,
});
