// ReportingModule — daily seller summary and inventory movement report (PDR §6.8).

import type { Q } from '../../db/db.ts';
import { localDayRange, n, round3 } from '../../lib/util.ts';

const PAID = `('confirmed','preparing','ready','collected','no_show')`;

export async function dailyReport(q: Q, tenantId: string, branch: { id: string; timezone: string }, dateKey: string) {
  const { start, end } = localDayRange(dateKey, branch.timezone);
  const p = [tenantId, branch.id, start.toISOString(), end.toISOString()];
  const scope = `o.tenant_id = $1 AND o.branch_id = $2 AND o.pickup_start >= $3 AND o.pickup_start < $4`;

  const totals = (await q.query(
    `SELECT COUNT(*) FILTER (WHERE o.status IN ${PAID})::int AS paid_orders,
            COALESCE(SUM(o.total_paise) FILTER (WHERE o.status IN ${PAID}),0)::float8 AS gross,
            COALESCE(SUM(o.tax_paise) FILTER (WHERE o.status IN ${PAID}),0)::float8 AS tax,
            COALESCE(SUM(o.fee_paise) FILTER (WHERE o.status IN ${PAID}),0)::float8 AS fees,
            COUNT(*) FILTER (WHERE o.status = 'collected')::int AS collected,
            COUNT(*) FILTER (WHERE o.status = 'no_show')::int AS no_shows,
            COUNT(*) FILTER (WHERE o.status = 'cancelled')::int AS cancelled,
            COUNT(*) FILTER (WHERE o.status IN ('expired','payment_failed'))::int AS unpaid_expired,
            COUNT(*) FILTER (WHERE o.status IN ${PAID} AND o.channel = 'online')::int AS online,
            COUNT(*) FILTER (WHERE o.status IN ${PAID} AND o.channel = 'walkin_self')::int AS walkin_self,
            COUNT(*) FILTER (WHERE o.status IN ${PAID} AND o.channel = 'walkin_pos')::int AS walkin_pos,
            AVG(EXTRACT(EPOCH FROM (o.ready_at - o.confirmed_at))) FILTER (WHERE o.ready_at IS NOT NULL)::float8 AS avg_prep_sec
       FROM orders o WHERE ${scope}`, p)).rows[0];
  const refunds = (await q.query(
    `SELECT COALESCE(SUM(r.amount_paise) FILTER (WHERE r.status = 'processed'),0)::float8 AS refunded,
            COALESCE(SUM(r.amount_paise) FILTER (WHERE r.status IN ('pending','processing')),0)::float8 AS refund_pending,
            COUNT(*)::int AS count
       FROM refunds r JOIN orders o ON o.id = r.order_id WHERE ${scope}`, p)).rows[0];
  const mix = (await q.query(
    `SELECT i.product_name AS name, i.variant_name AS variant, SUM(i.qty)::int AS qty, SUM(i.line_total_paise)::float8 AS sales
       FROM order_items i JOIN orders o ON o.id = i.order_id WHERE ${scope} AND o.status IN ${PAID}
      GROUP BY 1,2 ORDER BY qty DESC`, p)).rows;
  const slots = (await q.query(
    `SELECT starts_at, ends_at, used_prep_points, max_prep_points, used_pickups, max_pickups, closed
       FROM time_slots WHERE branch_id = $1 AND starts_at >= $2 AND starts_at < $3 ORDER BY starts_at`, [branch.id, start.toISOString(), end.toISOString()])).rows;
  const open = slots.filter((s) => !s.closed);
  const cap = open.reduce((t, s) => t + s.max_prep_points, 0);
  const used = open.reduce((t, s) => t + s.used_prep_points, 0);
  const paymentStatus = (await q.query(
    `SELECT p.status, COUNT(*)::int AS count, COALESCE(SUM(p.amount_paise),0)::float8 AS amount
       FROM payments p JOIN orders o ON o.id = p.order_id WHERE ${scope} GROUP BY p.status ORDER BY p.status`, p)).rows;

  const gross = n(totals.gross), tax = n(totals.tax), refunded = n(refunds.refunded);
  return {
    date: dateKey, timezone: branch.timezone,
    grossSalesPaise: gross, taxPaise: tax, feesPaise: n(totals.fees), refundedPaise: refunded, refundPendingPaise: n(refunds.refund_pending),
    netSalesPaise: gross - tax - refunded,
    paidOrders: totals.paid_orders, averageOrderValuePaise: totals.paid_orders ? Math.round(gross / totals.paid_orders) : 0,
    collected: totals.collected, noShows: totals.no_shows, cancelled: totals.cancelled, unpaidExpired: totals.unpaid_expired,
    channels: { online: totals.online, walkinSelf: totals.walkin_self, walkinPos: totals.walkin_pos },
    avgPrepMinutes: totals.avg_prep_sec ? round3(n(totals.avg_prep_sec) / 60) : null,
    productMix: mix.map((m) => ({ name: m.name, variant: m.variant, qty: m.qty, salesPaise: n(m.sales) })),
    paymentStatus: paymentStatus.map((x) => ({ status: x.status, count: x.count, amountPaise: n(x.amount) })),
    slotUtilisation: { slots: open.length, prepPointsUsed: used, prepPointsCapacity: cap, percent: cap ? Math.round((used / cap) * 100) : 0,
      busiest: [...open].sort((a, b) => b.used_prep_points - a.used_prep_points).slice(0, 5).map((s) => ({ startsAt: s.starts_at, used: s.used_prep_points, max: s.max_prep_points, pickups: s.used_pickups })) },
  };
}

export async function inventoryReport(q: Q, tenantId: string, branchId: string, dateKey: string, tz: string) {
  const { start, end } = localDayRange(dateKey, tz);
  const rows = (await q.query(
    `SELECT i.id, i.name, i.unit,
            COALESCE(SUM(m.on_hand_delta) FILTER (WHERE m.created_at < $3),0) AS opening,
            COALESCE(SUM(m.on_hand_delta) FILTER (WHERE m.created_at >= $3 AND m.created_at < $4 AND m.kind IN ('purchase','opening')),0) AS purchases,
            COALESCE(SUM(m.reserved_delta) FILTER (WHERE m.created_at >= $3 AND m.created_at < $4 AND m.kind = 'reserve'),0) AS reservations,
            COALESCE(-SUM(m.on_hand_delta) FILTER (WHERE m.created_at >= $3 AND m.created_at < $4 AND m.kind = 'consume'),0) AS consumption,
            COALESCE(-SUM(m.on_hand_delta) FILTER (WHERE m.created_at >= $3 AND m.created_at < $4 AND m.kind = 'wastage'),0) AS wastage,
            COALESCE(SUM(m.on_hand_delta) FILTER (WHERE m.created_at >= $3 AND m.created_at < $4 AND m.kind = 'adjustment'),0) AS adjustments,
            COALESCE(SUM(m.on_hand_delta) FILTER (WHERE m.created_at < $4),0) AS closing
       FROM ingredients i LEFT JOIN stock_movements m ON m.ingredient_id = i.id AND m.branch_id = $2
      WHERE i.tenant_id = $1 GROUP BY i.id ORDER BY i.name`, [tenantId, branchId, start.toISOString(), end.toISOString()])).rows;
  return rows.map((r) => ({
    id: r.id, name: r.name, unit: r.unit, opening: n(r.opening), purchases: n(r.purchases), reservations: n(r.reservations),
    consumption: n(r.consumption), wastage: n(r.wastage), adjustments: n(r.adjustments), closing: n(r.closing),
  }));
}
