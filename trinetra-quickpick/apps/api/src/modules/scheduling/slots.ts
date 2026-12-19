// SchedulingModule — slot generation, availability and atomic capacity reservation (TDR §7).
//
// Correctness rule: capacity is taken with ONE conditional UPDATE on the slot row
//   UPDATE time_slots SET used_* = used_* + n WHERE id = $1 AND used_* + n <= max_* RETURNING …
// PostgreSQL row-locks the slot during the update, so two concurrent bookings for the
// last unit serialise and exactly one succeeds. A CHECK constraint on the table makes
// over-capacity impossible even if application code is wrong. Redis is never involved.

import type { Q } from '../../db/db.ts';
import { branchSettings, type BranchSettings } from '../tenant/settings.ts';
import { zonedParts, zonedToUtc, localDateKey, conflict, bad } from '../../lib/util.ts';

export type Branch = { id: string; tenant_id: string; timezone: string; settings: unknown };

/** Ensure slots exist for today … today+horizonDays in branch-local time. Idempotent. */
export async function generateSlots(q: Q, branch: Branch, now = new Date()) {
  const s = branchSettings(branch.settings);
  const tz = branch.timezone;
  let created = 0;
  for (let i = 0; i <= s.horizonDays; i++) {
    const day = new Date(now.getTime() + i * 86_400_000);
    const p = zonedParts(day, tz);
    const key = localDateKey(day, tz);
    if (s.closedDates.includes(key)) continue;
    const ranges = s.hours[p.weekday as keyof BranchSettings['hours']] ?? [];
    for (const [open, close] of ranges) {
      const [oh, om] = open.split(':').map(Number);
      const [ch, cm] = close.split(':').map(Number);
      let t = zonedToUtc(p.y, p.m, p.d, oh, om, tz).getTime();
      const end = zonedToUtc(p.y, p.m, p.d, ch, cm, tz).getTime();
      const step = s.slotMinutes * 60_000;
      const starts: string[] = [];
      const ends: string[] = [];
      for (; t + step <= end; t += step) {
        starts.push(new Date(t).toISOString());
        ends.push(new Date(t + step).toISOString());
      }
      if (!starts.length) continue;
      const r = await q.query(
        `INSERT INTO time_slots(tenant_id, branch_id, starts_at, ends_at, max_prep_points, max_pickups)
         SELECT $1, $2, s, e, $3, $4 FROM unnest($5::timestamptz[], $6::timestamptz[]) AS u(s, e)
         ON CONFLICT (branch_id, starts_at) DO NOTHING RETURNING id`,
        [branch.tenant_id, branch.id, s.maxPrepPoints, s.maxPickups, starts, ends],
      );
      created += r.rows.length;
    }
  }
  return created;
}

/** Slots a customer may book right now (not closed, lead time respected, within horizon). */
export async function listBookableSlots(q: Q, branch: Branch, now = new Date()) {
  const s = branchSettings(branch.settings);
  const from = new Date(now.getTime() + s.leadMinutes * 60_000);
  const to = new Date(now.getTime() + (s.horizonDays + 1) * 86_400_000);
  const r = await q.query(
    `SELECT id, starts_at, ends_at, max_prep_points, max_pickups, used_prep_points, used_pickups, closed
       FROM time_slots
      WHERE branch_id = $1 AND starts_at >= $2 AND starts_at < $3 AND NOT closed
      ORDER BY starts_at`,
    [branch.id, from.toISOString(), to.toISOString()],
  );
  return r.rows.filter((x) => !s.closedDates.includes(localDateKey(new Date(x.starts_at), branch.timezone)));
}

export function slotFits(slot: any, prepPoints: number, pickups = 1) {
  return slot.used_prep_points + prepPoints <= slot.max_prep_points && slot.used_pickups + pickups <= slot.max_pickups;
}

/** Atomically take capacity on one slot. Returns the slot row or null if it no longer fits. */
async function takeCapacity(q: Q, slotId: string, branchId: string, prep: number, pickups: number, notBefore: Date) {
  const r = await q.query(
    `UPDATE time_slots
        SET used_prep_points = used_prep_points + $3, used_pickups = used_pickups + $4
      WHERE id = $1 AND branch_id = $2 AND NOT closed AND starts_at >= $5
        AND used_prep_points + $3 <= max_prep_points
        AND used_pickups + $4 <= max_pickups
      RETURNING id, starts_at, ends_at`,
    [slotId, branchId, prep, pickups, notBefore.toISOString()],
  );
  return r.rows[0] ?? null;
}

export async function giveBackCapacity(q: Q, slotId: string, prep: number, pickups: number) {
  await q.query(
    `UPDATE time_slots SET used_prep_points = GREATEST(used_prep_points - $2, 0), used_pickups = GREATEST(used_pickups - $3, 0)
      WHERE id = $1`,
    [slotId, prep, pickups],
  );
}

/**
 * Reserve capacity for an order. `choice` is 'asap' or a slot id.
 * ASAP = earliest bookable slot that passes every rule — it never bypasses the engine.
 */
export async function reserveCapacity(q: Q, branch: Branch, choice: string, prep: number, now = new Date()) {
  const s = branchSettings(branch.settings);
  const notBefore = new Date(now.getTime() + s.leadMinutes * 60_000);
  if (choice === 'asap') {
    const candidates = (await listBookableSlots(q, branch, now)).filter((x) => slotFits(x, prep));
    for (const c of candidates.slice(0, 50)) {
      const got = await takeCapacity(q, c.id, branch.id, prep, 1, notBefore);
      if (got) return got;
    }
    throw conflict('no_capacity', `The kitchen cannot make ${prep} plate${prep === 1 ? '' : 's'} in any upcoming slot. Try fewer plates or a later time.`);
  }
  const slot = (await q.query(`SELECT * FROM time_slots WHERE id = $1 AND branch_id = $2`, [choice, branch.id])).rows[0];
  if (!slot) throw bad('invalid_slot', 'That pickup slot does not exist');
  if (slot.closed) throw conflict('slot_closed', 'That pickup slot is closed');
  if (new Date(slot.starts_at) < notBefore) throw conflict('slot_too_soon', 'That pickup slot is too soon to prepare your order');
  if (new Date(slot.starts_at).getTime() > now.getTime() + (s.horizonDays + 1) * 86_400_000) throw bad('invalid_slot', 'That pickup slot is beyond the booking horizon');
  const got = await takeCapacity(q, slot.id, branch.id, prep, 1, notBefore);
  if (!got) throw conflict('slot_full', 'That pickup slot does not have room for this many plates any more. Please pick another time.');
  return got;
}
