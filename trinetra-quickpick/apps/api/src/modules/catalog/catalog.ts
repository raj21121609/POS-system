// CatalogModule — menu reads and server-side pricing. Prices, tax and prep workload are
// always computed here from the database; client-sent amounts are ignored (TDR §12).

import type { Q } from '../../db/db.ts';
import { branchSettings } from '../tenant/settings.ts';
import { bad, conflict, int, uuid } from '../../lib/util.ts';

/** Item discount in % if an offer is set and has not ended. */
export function activeOfferPct(p: { offer_pct?: number; offer_ends_at?: Date | string | null }, now = new Date()) {
  if (!p.offer_pct) return 0;
  if (p.offer_ends_at && new Date(p.offer_ends_at) <= now) return 0;
  return p.offer_pct;
}

export async function getMenu(q: Q, tenantId: string) {
  const [cats, prods, vars, adds] = await Promise.all([
    q.query(`SELECT id, name, sort FROM categories WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort, name`, [tenantId]),
    q.query(
      `SELECT id, category_id, sku, name, description, image_url, is_veg, price_paise, prep_points, available, sort, offer_pct, offer_label, offer_ends_at
         FROM products WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort, name`, [tenantId]),
    q.query(`SELECT id, product_id, name, price_delta_paise, prep_points_delta, sort FROM product_variants
              WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY sort, price_delta_paise`, [tenantId]),
    q.query(`SELECT id, product_id, name, price_paise FROM addons WHERE tenant_id = $1 AND deleted_at IS NULL ORDER BY price_paise, name`, [tenantId]),
  ]);
  const byProduct = <T extends { product_id: string }>(rows: T[]) => {
    const m = new Map<string, T[]>();
    for (const r of rows) m.set(r.product_id, [...(m.get(r.product_id) ?? []), r]);
    return m;
  };
  const vm = byProduct(vars.rows as any[]);
  const am = byProduct(adds.rows as any[]);
  return {
    categories: cats.rows,
    products: prods.rows.map((p) => ({
      id: p.id, categoryId: p.category_id, sku: p.sku, name: p.name, description: p.description, imageUrl: p.image_url,
      isVeg: p.is_veg, pricePaise: p.price_paise, prepPoints: p.prep_points, available: p.available,
      offerPct: activeOfferPct(p), offerLabel: activeOfferPct(p) ? p.offer_label : null, offerEndsAt: activeOfferPct(p) ? p.offer_ends_at : null,
      offer: { pct: p.offer_pct, label: p.offer_label, endsAt: p.offer_ends_at }, // as configured (for the menu editor)
      variants: (vm.get(p.id) ?? []).map((v: any) => ({ id: v.id, name: v.name, priceDeltaPaise: v.price_delta_paise, prepPointsDelta: v.prep_points_delta })),
      addons: (am.get(p.id) ?? []).map((a: any) => ({ id: a.id, name: a.name, pricePaise: a.price_paise })),
    })),
  };
}

export type CartLine = { productId: string; variantId?: string | null; addonIds?: string[]; qty: number };

export function parseCart(items: unknown): CartLine[] {
  if (!Array.isArray(items) || items.length === 0) throw bad('empty_cart', 'Add at least one item');
  if (items.length > 30) throw bad('validation', 'Too many lines in one order');
  return items.map((it: any, i) => ({
    productId: uuid(it?.productId, `items[${i}].productId`),
    variantId: it?.variantId ? uuid(it.variantId, `items[${i}].variantId`) : null,
    addonIds: Array.isArray(it?.addonIds) ? [...new Set(it.addonIds.map((a: unknown, j: number) => uuid(a, `items[${i}].addonIds[${j}]`)))] as string[] : [],
    qty: int(it?.qty, `items[${i}].qty`, 1, 50),
  }));
}

export type QuoteLine = {
  productId: string; variantId: string | null; sku: string; productName: string; variantName: string | null; isVeg: boolean;
  addons: { id: string; name: string; pricePaise: number }[]; qty: number; unitPricePaise: number; lineTotalPaise: number;
  taxPaise: number; prepPoints: number; recipeVersionId: string | null;
};
export type Quote = { lines: QuoteLine[]; subtotalPaise: number; taxPaise: number; feePaise: number; totalPaise: number; prepPoints: number; currency: 'INR' };

export async function buildQuote(q: Q, tenantId: string, branch: { settings: unknown }, cart: CartLine[]): Promise<Quote> {
  const s = branchSettings(branch.settings);
  const pids = [...new Set(cart.map((c) => c.productId))];
  const prods = new Map(
    (await q.query(`SELECT * FROM products WHERE tenant_id = $1 AND id = ANY($2::uuid[]) AND deleted_at IS NULL`, [tenantId, pids])).rows.map((p) => [p.id, p]),
  );
  const vars = new Map(
    (await q.query(`SELECT * FROM product_variants WHERE tenant_id = $1 AND product_id = ANY($2::uuid[]) AND deleted_at IS NULL`, [tenantId, pids])).rows.map((v) => [v.id, v]),
  );
  const adds = new Map(
    (await q.query(`SELECT * FROM addons WHERE tenant_id = $1 AND product_id = ANY($2::uuid[]) AND deleted_at IS NULL`, [tenantId, pids])).rows.map((a) => [a.id, a]),
  );
  const recipes = (await q.query(`SELECT product_id, variant_id, current_version_id FROM recipes WHERE tenant_id = $1 AND product_id = ANY($2::uuid[])`, [tenantId, pids])).rows;

  const lines: QuoteLine[] = cart.map((c) => {
    const p = prods.get(c.productId);
    if (!p) throw bad('unknown_product', 'An item in your cart is no longer on the menu');
    if (!p.available) throw conflict('sold_out', `${p.name} is sold out right now`, { productId: p.id });
    const productVariants = [...vars.values()].filter((v) => v.product_id === p.id);
    let v: any = null;
    if (c.variantId) {
      v = vars.get(c.variantId);
      if (!v || v.product_id !== p.id) throw bad('unknown_variant', `Invalid option for ${p.name}`);
    } else if (productVariants.length) {
      throw bad('variant_required', `Choose an option for ${p.name}`);
    }
    const addons = (c.addonIds ?? []).map((id) => {
      const a = adds.get(id);
      if (!a || a.product_id !== p.id) throw bad('unknown_addon', `Invalid add-on for ${p.name}`);
      return { id: a.id as string, name: a.name as string, pricePaise: a.price_paise as number };
    });
    // Item offer applies to the item price (base + size), not to paid add-ons.
    const base = p.price_paise + (v?.price_delta_paise ?? 0);
    const unit = base - Math.round((base * activeOfferPct(p)) / 100) + addons.reduce((t, a) => t + a.pricePaise, 0);
    const lineTotal = unit * c.qty;
    const prep = Math.max(0, p.prep_points + (v?.prep_points_delta ?? 0)) * c.qty;
    const recipe = recipes.find((r) => r.product_id === p.id && r.variant_id === (v?.id ?? null)) ?? recipes.find((r) => r.product_id === p.id && r.variant_id === null);
    return {
      productId: p.id, variantId: v?.id ?? null, sku: p.sku, productName: p.name, variantName: v?.name ?? null, isVeg: p.is_veg,
      addons, qty: c.qty, unitPricePaise: unit, lineTotalPaise: lineTotal, taxPaise: Math.round((lineTotal * s.taxBps) / 10000),
      prepPoints: prep, recipeVersionId: recipe?.current_version_id ?? null,
    };
  });
  const subtotal = lines.reduce((t, l) => t + l.lineTotalPaise, 0);
  const tax = lines.reduce((t, l) => t + l.taxPaise, 0);
  return {
    lines, subtotalPaise: subtotal, taxPaise: tax, feePaise: s.feePaise, totalPaise: subtotal + tax + s.feePaise,
    prepPoints: lines.reduce((t, l) => t + l.prepPoints, 0), currency: 'INR',
  };
}
