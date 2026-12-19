// Development / pilot-rehearsal seed data. Menu, prices, recipes and capacities are
// PLACEHOLDERS pending seller sign-off (PDR §13). Demo staff logins are dev-only and are
// listed in README.md; never run this seed against production.

import { rmSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import type { Db, Q } from './db.ts';
import { hashPassword } from '../lib/util.ts';
import { generateSlots } from '../modules/scheduling/slots.ts';

export const DEMO_PASSWORD = 'quickpick-demo';
export const DEMO_USERS = {
  admin: '9000000000',
  owner: '9000000001',
  manager: '9000000002',
  cashier: '9000000003',
  kitchen: '9000000004',
  otherOwner: '9100000001',
};

async function one(q: Q, sql: string, p: unknown[]) {
  return (await q.query(sql, p)).rows[0];
}

export async function seed(db: Db) {
  const pw = hashPassword(DEMO_PASSWORD);
  return db.tx(async (q) => {
    const user = (phone: string, name: string, admin = false) =>
      one(q, `INSERT INTO users(phone, name, password_hash, is_platform_admin) VALUES ($1,$2,$3,$4) RETURNING id`, [phone, name, pw, admin]);
    await user(DEMO_USERS.admin, 'TRINETRA Support', true);

    // ── Pilot tenant ──
    const t = await one(q, `INSERT INTO tenants(slug, name) VALUES ('virar-momos','Momo Corner · Virar (Pilot)') RETURNING id`, []);
    const b = await one(q, `INSERT INTO branches(tenant_id, name, address, settings) VALUES ($1,'Virar West stall','Near Virar station (placeholder)',$2) RETURNING *`,
      [t.id, JSON.stringify({ maxPrepPoints: 10, maxPickups: 8 })]);
    for (const [role, phone, name] of [['owner', DEMO_USERS.owner, 'Owner (demo)'], ['manager', DEMO_USERS.manager, 'Manager (demo)'], ['cashier', DEMO_USERS.cashier, 'Cashier (demo)'], ['kitchen', DEMO_USERS.kitchen, 'Kitchen (demo)']]) {
      const u = await user(phone, name);
      await q.query(`INSERT INTO memberships(tenant_id, branch_id, user_id, role) VALUES ($1,$2,$3,$4)`, [t.id, b.id, u.id, role]);
    }

    const ing: Record<string, string> = {};
    for (const [name, unit, low, opening] of [
      ['Maida (flour)', 'g', 2000, 15000], ['Cabbage', 'g', 1000, 6000], ['Onion', 'g', 500, 3000], ['Paneer', 'g', 400, 2000],
      ['Chicken (boneless)', 'g', 800, 4000], ['Cooking oil', 'ml', 1000, 5000], ['Spice mix', 'g', 100, 800], ['Cornflakes coating', 'g', 300, 1500],
      ['Mayonnaise', 'g', 200, 1000], ['Iced tea premix', 'g', 150, 1000],
    ] as const) {
      const r = await one(q, `INSERT INTO ingredients(tenant_id, name, unit, low_threshold) VALUES ($1,$2,$3,$4) RETURNING id`, [t.id, name, unit, low]);
      ing[name] = r.id;
      await q.query(`INSERT INTO stock_movements(tenant_id, branch_id, ingredient_id, kind, on_hand_delta, reason, ref_type) VALUES ($1,$2,$3,'opening',$4,'Seed opening stock','seed')`, [t.id, b.id, r.id, opening]);
      await q.query(`INSERT INTO inventory_balances(tenant_id, branch_id, ingredient_id, on_hand) VALUES ($1,$2,$3,$4)`, [t.id, b.id, r.id, opening]);
    }

    const cat: Record<string, string> = {};
    for (const [i, name] of ['Steamed', 'Fried', 'Specials', 'Drinks'].entries())
      cat[name] = (await one(q, `INSERT INTO categories(tenant_id, name, sort) VALUES ($1,$2,$3) RETURNING id`, [t.id, name, i])).id;

    type R = Record<string, number>;
    const recipe = async (productId: string, variantId: string | null, items: R) => {
      const rec = await one(q, `INSERT INTO recipes(tenant_id, product_id, variant_id) VALUES ($1,$2,$3) RETURNING id`, [t.id, productId, variantId]);
      const v = await one(q, `INSERT INTO recipe_versions(tenant_id, recipe_id, version) VALUES ($1,$2,1) RETURNING id`, [t.id, rec.id]);
      for (const [name, qty] of Object.entries(items)) await q.query(`INSERT INTO recipe_items(recipe_version_id, ingredient_id, qty) VALUES ($1,$2,$3)`, [v.id, ing[name], qty]);
      await q.query(`UPDATE recipes SET current_version_id = $2 WHERE id = $1`, [rec.id, v.id]);
    };
    const scale = (r: R, f: number) => Object.fromEntries(Object.entries(r).map(([k, v]) => [k, Math.round(v * f * 10) / 10]));

    const products: { sku: string; name: string; cat: string; desc: string; veg: boolean; price: number; prep: number; big?: [number, number]; recipe: R; addons?: boolean }[] = [
      { sku: 'VEG-STM', name: 'Veg Steamed Momos', cat: 'Steamed', desc: 'Cabbage, onion and herbs in a thin hand-folded wrapper. Served with red chutney.', veg: true, price: 7000, prep: 1, big: [4000, 0], recipe: { 'Maida (flour)': 90, Cabbage: 60, Onion: 20, 'Spice mix': 5 }, addons: true },
      { sku: 'PNR-STM', name: 'Paneer Steamed Momos', cat: 'Steamed', desc: 'Soft paneer with onion and coriander.', veg: true, price: 10000, prep: 1, big: [5000, 0], recipe: { 'Maida (flour)': 90, Paneer: 60, Cabbage: 20, Onion: 15, 'Spice mix': 5 }, addons: true },
      { sku: 'CHK-STM', name: 'Chicken Steamed Momos', cat: 'Steamed', desc: 'Juicy minced chicken, ginger and garlic.', veg: false, price: 10000, prep: 1, big: [5000, 0], recipe: { 'Maida (flour)': 90, 'Chicken (boneless)': 90, Onion: 20, 'Spice mix': 6 }, addons: true },
      { sku: 'VEG-FRY', name: 'Veg Fried Momos', cat: 'Fried', desc: 'Our veg momos, fried golden and crisp.', veg: true, price: 9000, prep: 1, big: [5000, 0], recipe: { 'Maida (flour)': 90, Cabbage: 60, Onion: 20, 'Spice mix': 5, 'Cooking oil': 40 }, addons: true },
      { sku: 'CHK-FRY', name: 'Chicken Fried Momos', cat: 'Fried', desc: 'Chicken momos fried crisp.', veg: false, price: 12000, prep: 1, big: [6000, 0], recipe: { 'Maida (flour)': 90, 'Chicken (boneless)': 90, Onion: 20, 'Spice mix': 6, 'Cooking oil': 40 }, addons: true },
      { sku: 'VEG-KRK', name: 'Veg Kurkure Momos', cat: 'Specials', desc: 'Cornflake-crusted and extra crunchy. 6 pcs.', veg: true, price: 12000, prep: 1, recipe: { 'Maida (flour)': 90, Cabbage: 60, Onion: 20, 'Spice mix': 5, 'Cornflakes coating': 30, 'Cooking oil': 60 }, addons: true },
      { sku: 'CHK-TND', name: 'Chicken Tandoori Momos', cat: 'Specials', desc: 'Tossed in smoky tandoori masala. 6 pcs.', veg: false, price: 15000, prep: 1, recipe: { 'Maida (flour)': 90, 'Chicken (boneless)': 90, 'Spice mix': 10, 'Cooking oil': 20 }, addons: true },
      { sku: 'ICE-TEA', name: 'Lemon Iced Tea', cat: 'Drinks', desc: 'Chilled, 300 ml.', veg: true, price: 4000, prep: 0, recipe: { 'Iced tea premix': 25 } },
    ];
    const buffer: Record<string, number> = {};
    for (const [i, p] of products.entries()) {
      const pr = await one(q, `INSERT INTO products(tenant_id, category_id, sku, name, description, is_veg, price_paise, prep_points, sort) VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9) RETURNING id`,
        [t.id, cat[p.cat], p.sku, p.name, p.desc, p.veg, p.price, p.prep, i]);
      if (p.big) {
        const v6 = await one(q, `INSERT INTO product_variants(tenant_id, product_id, name, price_delta_paise, prep_points_delta, sort) VALUES ($1,$2,'6 pcs',0,0,0) RETURNING id`, [t.id, pr.id]);
        const v10 = await one(q, `INSERT INTO product_variants(tenant_id, product_id, name, price_delta_paise, prep_points_delta, sort) VALUES ($1,$2,'10 pcs',$3,$4,1) RETURNING id`, [t.id, pr.id, p.big[0], p.big[1]]);
        await recipe(pr.id, null, p.recipe);
        await recipe(pr.id, v6.id, p.recipe);
        await recipe(pr.id, v10.id, scale(p.recipe, 10 / 6));
      } else {
        await recipe(pr.id, null, p.recipe);
      }
      if (p.addons) {
        await q.query(`INSERT INTO addons(tenant_id, product_id, name, price_paise) VALUES ($1,$2,'Extra mayo dip',1000),($1,$2,'Schezwan dip',1000),($1,$2,'Cheese topping',2000)`, [t.id, pr.id]);
      }
      if (p.sku === 'VEG-STM') buffer[pr.id] = 10;
      if (p.sku === 'CHK-STM') buffer[pr.id] = 6;
    }
    await q.query(`UPDATE branches SET settings = settings || $2::jsonb WHERE id = $1`, [b.id, JSON.stringify({ walkinBuffer: buffer })]);
    await generateSlots(q, { ...b, settings: { ...b.settings, walkinBuffer: buffer } });

    // ── Second tenant (proves isolation; also a template for a non-momo business) ──
    const t2 = await one(q, `INSERT INTO tenants(slug, name) VALUES ('demo-chaat','Demo Chaat Stall') RETURNING id`, []);
    const b2 = await one(q, `INSERT INTO branches(tenant_id, name, settings) VALUES ($1,'Main',$2) RETURNING *`, [t2.id, JSON.stringify({ maxPrepPoints: 8, maxPickups: 6 })]);
    const o2 = await user(DEMO_USERS.otherOwner, 'Chaat owner (demo)');
    await q.query(`INSERT INTO memberships(tenant_id, branch_id, user_id, role) VALUES ($1,$2,$3,'owner')`, [t2.id, b2.id, o2.id]);
    const c2 = await one(q, `INSERT INTO categories(tenant_id, name) VALUES ($1,'Chaat') RETURNING id`, [t2.id]);
    await q.query(`INSERT INTO products(tenant_id, category_id, sku, name, description, is_veg, price_paise, prep_points) VALUES
      ($1,$2,'PANI','Pani Puri','6 puris',true,4000,1), ($1,$2,'BHEL','Bhel Puri','',true,5000,1)`, [t2.id, c2.id]);
    await generateSlots(q, b2);
    return { tenantId: t.id, branchId: b.id, otherTenantId: t2.id };
  });
}

export async function seedIfEmpty(db: Db) {
  const n = (await db.query(`SELECT COUNT(*)::int AS n FROM tenants`)).rows[0].n;
  if (n > 0) return false;
  await seed(db);
  return true;
}

// CLI: node apps/api/src/db/seed.ts [--reset]
if (import.meta.url === pathToFileURL(process.argv[1] ?? '').href) {
  const { loadConfig } = await import('../config.ts');
  const { openDb, migrate } = await import('./db.ts');
  const cfg = loadConfig();
  if (process.argv.includes('--reset')) {
    if (cfg.databaseUrl) throw new Error('--reset only works for the local PGlite database');
    rmSync(cfg.pgliteDir!, { recursive: true, force: true });
    console.log(`Removed ${cfg.pgliteDir}`);
  }
  const db = await openDb(cfg);
  await migrate(db);
  console.log((await seedIfEmpty(db)) ? 'Seeded demo data.' : 'Database already has data; nothing seeded.');
  await db.close();
}
