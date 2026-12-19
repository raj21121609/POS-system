// InventoryModule — append-only stock ledger + transactionally maintained balance (TDR §11).
// Every balance change goes through move(), which writes the ledger row and the projection
// in the same transaction.

import type { Q } from '../../db/db.ts';
import { emit } from '../audit/audit.ts';
import { branchSettings } from '../tenant/settings.ts';
import { bad, n, round3 } from '../../lib/util.ts';

type Kind = 'opening' | 'purchase' | 'adjustment' | 'wastage' | 'reserve' | 'release' | 'consume';

async function move(
  q: Q,
  m: { tenantId: string; branchId: string; ingredientId: string; kind: Kind; onHand?: number; reserved?: number; reason?: string | null; actorId?: string | null; refType?: string; refId?: string },
) {
  const dOn = round3(m.onHand ?? 0);
  const dRes = round3(m.reserved ?? 0);
  await q.query(
    `INSERT INTO stock_movements(tenant_id, branch_id, ingredient_id, kind, on_hand_delta, reserved_delta, reason, actor_id, ref_type, ref_id)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10)`,
    [m.tenantId, m.branchId, m.ingredientId, m.kind, dOn, dRes, m.reason ?? null, m.actorId ?? null, m.refType ?? null, m.refId ?? null],
  );
  const r = await q.query(
    `INSERT INTO inventory_balances(tenant_id, branch_id, ingredient_id, on_hand, reserved)
     VALUES ($1,$2,$3,$4,GREATEST($5::numeric,0))
     ON CONFLICT (branch_id, ingredient_id) DO UPDATE
       SET on_hand = inventory_balances.on_hand + EXCLUDED.on_hand,
           reserved = GREATEST(inventory_balances.reserved + $5::numeric, 0),
           updated_at = now()
     RETURNING on_hand, reserved`,
    [m.tenantId, m.branchId, m.ingredientId, dOn, dRes],
  );
  return { onHand: n(r.rows[0].on_hand), reserved: n(r.rows[0].reserved) };
}

/** Ingredient need for a set of order lines, via each line's recipe-version snapshot. */
export async function ingredientNeed(q: Q, lines: { recipeVersionId: string | null; qty: number }[]) {
  const ids = [...new Set(lines.map((l) => l.recipeVersionId).filter(Boolean))] as string[];
  if (!ids.length) return new Map<string, number>();
  const items = (await q.query(`SELECT recipe_version_id, ingredient_id, qty FROM recipe_items WHERE recipe_version_id = ANY($1::uuid[])`, [ids])).rows;
  const need = new Map<string, number>();
  for (const l of lines) for (const it of items.filter((i) => i.recipe_version_id === l.recipeVersionId))
    need.set(it.ingredient_id, round3((need.get(it.ingredient_id) ?? 0) + n(it.qty) * l.qty));
  return need;
}

/** Available-to-promise check used at order creation when stock enforcement is on. */
export async function checkAvailability(q: Q, branch: { id: string; settings: unknown }, lines: { recipeVersionId: string | null; qty: number }[]) {
  const mode = branchSettings(branch.settings).stockEnforcement;
  if (mode === 'off') return [];
  const need = await ingredientNeed(q, lines);
  if (!need.size) return [];
  const bal = (await q.query(
    `SELECT i.id, i.name, i.unit, COALESCE(b.on_hand,0) AS on_hand, COALESCE(b.reserved,0) AS reserved
       FROM ingredients i LEFT JOIN inventory_balances b ON b.ingredient_id = i.id AND b.branch_id = $1
      WHERE i.id = ANY($2::uuid[])`, [branch.id, [...need.keys()]])).rows;
  const short = bal
    .map((b) => ({ ingredientId: b.id, name: b.name, unit: b.unit, needed: need.get(b.id)!, available: round3(n(b.on_hand) - n(b.reserved)) }))
    .filter((x) => x.needed > x.available);
  if (short.length && mode === 'block') throw Object.assign(bad('insufficient_stock', `Not enough stock for this order (${short.map((s) => s.name).join(', ')})`), { status: 409 });
  return short;
}

export async function reserveForOrder(q: Q, order: { id: string; tenant_id: string; branch_id: string }) {
  const lines = (await q.query(`SELECT recipe_version_id, qty FROM order_items WHERE order_id = $1`, [order.id])).rows
    .map((r) => ({ recipeVersionId: r.recipe_version_id, qty: r.qty }));
  const need = await ingredientNeed(q, lines);
  for (const [ingredientId, qty] of need) {
    await q.query(`INSERT INTO inventory_reservations(tenant_id, branch_id, order_id, ingredient_id, qty, status) VALUES ($1,$2,$3,$4,$5,'reserved')`,
      [order.tenant_id, order.branch_id, order.id, ingredientId, qty]);
    await move(q, { tenantId: order.tenant_id, branchId: order.branch_id, ingredientId, kind: 'reserve', reserved: qty, refType: 'order', refId: order.id });
  }
}

/** Convert reservations to consumption when the kitchen starts the order. Repeat-safe. */
export async function consumeForOrder(q: Q, order: { id: string; tenant_id: string; branch_id: string }, actorId?: string | null) {
  const rows = (await q.query(
    `UPDATE inventory_reservations SET status = 'consumed', updated_at = now()
      WHERE order_id = $1 AND status = 'reserved' RETURNING ingredient_id, qty`, [order.id])).rows;
  for (const r of rows) {
    const bal = await move(q, { tenantId: order.tenant_id, branchId: order.branch_id, ingredientId: r.ingredient_id, kind: 'consume', onHand: -n(r.qty), reserved: -n(r.qty), actorId, refType: 'order', refId: order.id });
    await maybeLowStock(q, order.tenant_id, order.branch_id, r.ingredient_id, bal);
  }
}

/** Release reservations on a valid cancellation. Repeat-safe. Consumed stock is not reversed. */
export async function releaseForOrder(q: Q, order: { id: string; tenant_id: string; branch_id: string }, actorId?: string | null) {
  const rows = (await q.query(
    `UPDATE inventory_reservations SET status = 'released', updated_at = now()
      WHERE order_id = $1 AND status = 'reserved' RETURNING ingredient_id, qty`, [order.id])).rows;
  for (const r of rows)
    await move(q, { tenantId: order.tenant_id, branchId: order.branch_id, ingredientId: r.ingredient_id, kind: 'release', reserved: -n(r.qty), actorId, refType: 'order', refId: order.id });
}

async function maybeLowStock(q: Q, tenantId: string, branchId: string, ingredientId: string, bal: { onHand: number; reserved: number }) {
  const ing = (await q.query(`SELECT name, unit, low_threshold FROM ingredients WHERE id = $1`, [ingredientId])).rows[0];
  if (ing && bal.onHand - bal.reserved <= n(ing.low_threshold))
    await emit(q, { tenantId, branchId, type: 'inventory.low', payload: { ingredientId, name: ing.name, available: round3(bal.onHand - bal.reserved), unit: ing.unit } });
}

const CONVERT: Record<string, { base: 'g' | 'ml' | 'pc'; factor: number }> = {
  g: { base: 'g', factor: 1 }, kg: { base: 'g', factor: 1000 },
  ml: { base: 'ml', factor: 1 }, l: { base: 'ml', factor: 1000 },
  pc: { base: 'pc', factor: 1 }, dozen: { base: 'pc', factor: 12 },
};

/** Manual stock entry: purchase, wastage or correction. Always needs a reason. */
export async function adjustStock(
  q: Q,
  a: { tenantId: string; branchId: string; ingredientId: string; kind: 'purchase' | 'wastage' | 'adjustment' | 'opening'; qty: number; unit: string; reason: string; actorId: string },
) {
  const ing = (await q.query(`SELECT * FROM ingredients WHERE id = $1 AND tenant_id = $2`, [a.ingredientId, a.tenantId])).rows[0];
  if (!ing) throw bad('unknown_ingredient', 'Ingredient not found');
  const conv = CONVERT[a.unit];
  if (!conv || conv.base !== ing.unit) throw bad('unit_mismatch', `${ing.name} is tracked in ${ing.unit}; ${a.unit} cannot be converted`);
  let qty = round3(a.qty * conv.factor);
  if (a.kind === 'wastage') qty = -Math.abs(qty);
  if (a.kind === 'purchase' || a.kind === 'opening') qty = Math.abs(qty);
  const bal = await move(q, { tenantId: a.tenantId, branchId: a.branchId, ingredientId: a.ingredientId, kind: a.kind, onHand: qty, reason: a.reason, actorId: a.actorId, refType: 'manual' });
  await maybeLowStock(q, a.tenantId, a.branchId, a.ingredientId, bal);
  return { ingredientId: a.ingredientId, delta: qty, unit: ing.unit, ...bal };
}

/** PrepSense (deterministic): confirmed demand vs stock, plus the separate walk-in buffer plan. */
export async function inventoryOverview(q: Q, tenantId: string, branch: { id: string; settings: unknown }) {
  const rows = (await q.query(
    `SELECT i.id, i.name, i.unit, i.low_threshold, COALESCE(b.on_hand,0) AS on_hand, COALESCE(b.reserved,0) AS reserved
       FROM ingredients i LEFT JOIN inventory_balances b ON b.ingredient_id = i.id AND b.branch_id = $2
      WHERE i.tenant_id = $1 ORDER BY i.name`, [tenantId, branch.id])).rows;
  // Buffer: planned walk-in units per product → ingredient need (not confirmed orders!).
  const buffer = branchSettings(branch.settings).walkinBuffer;
  const bufferLines: { recipeVersionId: string | null; qty: number }[] = [];
  if (Object.keys(buffer).length) {
    const recipes = (await q.query(`SELECT product_id, current_version_id FROM recipes WHERE tenant_id = $1 AND variant_id IS NULL AND product_id = ANY($2::uuid[])`,
      [tenantId, Object.keys(buffer)])).rows;
    for (const r of recipes) bufferLines.push({ recipeVersionId: r.current_version_id, qty: buffer[r.product_id] ?? 0 });
  }
  const bufferNeed = await ingredientNeed(q, bufferLines);
  return rows.map((r) => {
    const onHand = n(r.on_hand), reserved = n(r.reserved), buf = bufferNeed.get(r.id) ?? 0;
    const available = round3(onHand - reserved);
    return {
      id: r.id, name: r.name, unit: r.unit, lowThreshold: n(r.low_threshold), onHand, confirmedDemand: reserved, available,
      shortage: round3(Math.max(0, reserved - onHand)), walkinBufferNeed: buf, shortageWithBuffer: round3(Math.max(0, reserved + buf - onHand)),
      low: available <= n(r.low_threshold),
    };
  });
}
