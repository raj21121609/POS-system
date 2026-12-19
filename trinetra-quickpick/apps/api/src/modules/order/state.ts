// The single domain service that owns order state transitions (TDR §8).
// Order status, payment status, reservation status and refund status are separate fields
// with separate rules (TDR §20) — this file governs only order status.

import type { Q } from '../../db/db.ts';
import { emit } from '../audit/audit.ts';
import { conflict } from '../../lib/util.ts';

export type OrderStatus =
  | 'draft' | 'pending_payment' | 'confirmed' | 'preparing' | 'ready' | 'collected'
  | 'payment_failed' | 'expired' | 'cancelled' | 'no_show';

export const TRANSITIONS: Record<OrderStatus, OrderStatus[]> = {
  draft: ['pending_payment', 'cancelled'],
  pending_payment: ['confirmed', 'payment_failed', 'expired', 'cancelled'],
  // expired / payment_failed → confirmed only via late-payment reconciliation
  payment_failed: ['confirmed', 'cancelled'],
  expired: ['confirmed', 'cancelled'],
  confirmed: ['preparing', 'ready', 'cancelled', 'no_show'],
  preparing: ['ready', 'cancelled', 'no_show'],
  ready: ['preparing', 'collected', 'cancelled', 'no_show'],
  // no_show → ready / collected only through an audited seller override
  no_show: ['ready', 'collected'],
  collected: [],
  cancelled: [],
};

const TIMESTAMP_COL: Partial<Record<OrderStatus, string>> = {
  confirmed: 'confirmed_at', preparing: 'preparing_at', ready: 'ready_at', collected: 'collected_at', no_show: 'no_show_at',
};

export const ACTIVE_KITCHEN: OrderStatus[] = ['confirmed', 'preparing', 'ready'];

export function canTransition(from: OrderStatus, to: OrderStatus) {
  return TRANSITIONS[from]?.includes(to) ?? false;
}

/**
 * Conditional transition: UPDATE … WHERE status = from. If another request moved the
 * order first, zero rows update and we raise a conflict instead of overwriting.
 */
export async function transition(
  q: Q,
  order: { id: string; tenant_id: string; branch_id: string; status: OrderStatus; order_number?: number },
  to: OrderStatus,
  opts: { actorId?: string | null; source: string; reason?: string | null; extra?: Record<string, unknown> },
) {
  const from = order.status;
  if (!canTransition(from, to)) throw conflict('invalid_transition', `Order cannot move from ${from} to ${to}`);
  const sets = ['status = $3', 'updated_at = now()'];
  const params: unknown[] = [order.id, from, to];
  const ts = TIMESTAMP_COL[to];
  if (ts) sets.push(`${ts} = COALESCE(${ts}, now())`);
  for (const [k, v] of Object.entries(opts.extra ?? {})) {
    if (!/^[a-z_]+$/.test(k)) throw new Error('bad column');
    params.push(v);
    sets.push(`${k} = $${params.length}`);
  }
  const r = await q.query(`UPDATE orders SET ${sets.join(', ')} WHERE id = $1 AND status = $2 RETURNING *`, params);
  if (!r.rows[0]) throw conflict('stale_state', 'This order was just updated by someone else. Refresh and try again.');
  await q.query(
    `INSERT INTO order_status_history(tenant_id, order_id, from_status, to_status, actor_id, source, reason) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [order.tenant_id, order.id, from, to, opts.actorId ?? null, opts.source, opts.reason ?? null],
  );
  const type = to === 'ready' ? 'order.ready' : to === 'collected' ? 'order.collected' : to === 'no_show' ? 'order.no_show' : 'order.updated';
  await emit(q, { tenantId: order.tenant_id, branchId: order.branch_id, orderId: order.id, type, payload: { orderId: order.id, orderNumber: r.rows[0].order_number, status: to } });
  return r.rows[0];
}
