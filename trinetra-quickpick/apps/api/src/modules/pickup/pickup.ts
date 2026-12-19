// PickupModule — QR/OTP credentials and one-time collection (TDR §10).
//
// The database stores only hashes. The plaintext QR token and OTP are derived with
// HMAC(pepper, credential id), so the server can show them again to the verified
// customer without storing them, and a database leak alone reveals nothing usable.
// Rotation = new credential id = new token/OTP; the old row is revoked.

import type { Q } from '../../db/db.ts';
import { audit } from '../audit/audit.ts';
import { transition } from '../order/state.ts';
import { HttpError, bad, conflict, hmacHex, sha256, safeEqualHex, notFound, maskPhone, firstName } from '../../lib/util.ts';
import { branchSettings } from '../tenant/settings.ts';

const QR_PREFIX = 'QP1.';
const MAX_OTP_ATTEMPTS = 5;

export function deriveSecrets(pepper: string, credentialId: string) {
  const token = Buffer.from(hmacHex(pepper, `qr:${credentialId}`), 'hex').toString('base64url'); // 256-bit
  const otpNum = parseInt(hmacHex(pepper, `otp:${credentialId}`).slice(0, 12), 16) % 1_000_000;
  return { qr: QR_PREFIX + token, otp: String(otpNum).padStart(6, '0') };
}
const otpHash = (pepper: string, credentialId: string, otp: string) => hmacHex(pepper, `otp-hash:${credentialId}:${otp}`);

export async function issueCredential(q: Q, pepper: string, order: { id: string; tenant_id: string; branch_id: string; pickup_end: Date | string }, branchSettingsRaw: unknown) {
  await q.query(`UPDATE pickup_credentials SET revoked_at = now() WHERE order_id = $1 AND revoked_at IS NULL`, [order.id]);
  const grace = branchSettings(branchSettingsRaw).graceMinutes;
  // Valid until the no-show deadline; staff can reissue after an override.
  const expires = new Date(new Date(order.pickup_end).getTime() + (grace + 24 * 60) * 60_000);
  const id = (await q.query(`SELECT gen_random_uuid() AS id`)).rows[0].id as string;
  const { qr, otp } = deriveSecrets(pepper, id);
  await q.query(
    `INSERT INTO pickup_credentials(id, tenant_id, branch_id, order_id, qr_hash, otp_hash, expires_at) VALUES ($1,$2,$3,$4,$5,$6,$7)`,
    [id, order.tenant_id, order.branch_id, order.id, sha256(qr), otpHash(pepper, id, otp), expires.toISOString()],
  );
  return id;
}

export async function activeCredentialFor(q: Q, pepper: string, orderId: string) {
  const c = (await q.query(`SELECT * FROM pickup_credentials WHERE order_id = $1 AND revoked_at IS NULL`, [orderId])).rows[0];
  if (!c) return null;
  return { ...deriveSecrets(pepper, c.id), redeemedAt: c.redeemed_at, expiresAt: c.expires_at };
}

type Lookup = { tenantId: string; branchId: string; qr?: string; orderNumber?: number; otp?: string };

/** Find the credential for a QR scan or order-number+OTP pair, enforcing OTP attempt limits. */
async function findCredential(q: Q, pepper: string, l: Lookup) {
  if (l.qr) {
    const token = l.qr.trim();
    if (!token.startsWith(QR_PREFIX) || token.length > 100) throw bad('invalid_credential', 'Not a QuickPick pickup code');
    const c = (await q.query(`SELECT * FROM pickup_credentials WHERE qr_hash = $1 AND revoked_at IS NULL FOR UPDATE`, [sha256(token)])).rows[0];
    if (!c) throw new HttpError(404, 'invalid_credential', 'Pickup code not recognised or replaced');
    return { c, via: 'qr' as const };
  }
  if (l.otp && l.orderNumber) {
    if (!/^\d{6}$/.test(l.otp)) throw bad('invalid_credential', 'OTP must be 6 digits');
    const c = (await q.query(
      `SELECT c.* FROM pickup_credentials c JOIN orders o ON o.id = c.order_id
        WHERE o.tenant_id = $1 AND o.order_number = $2 AND c.revoked_at IS NULL FOR UPDATE OF c`, [l.tenantId, l.orderNumber])).rows[0];
    if (!c) throw new HttpError(404, 'invalid_credential', 'No active pickup code for that order number');
    if (c.otp_attempts >= MAX_OTP_ATTEMPTS) throw new HttpError(423, 'otp_locked', 'Too many wrong OTP attempts. Use the QR code or reissue the code.');
    if (!safeEqualHex(otpHash(pepper, c.id, l.otp), c.otp_hash)) {
      // Count the failure in its own statement; the caller commits it before rejecting.
      await q.query(`UPDATE pickup_credentials SET otp_attempts = otp_attempts + 1 WHERE id = $1`, [c.id]);
      return { c, via: 'otp' as const, wrongOtp: MAX_OTP_ATTEMPTS - c.otp_attempts - 1 };
    }
    return { c, via: 'otp' as const };
  }
  throw bad('validation', 'Provide a QR code, or an order number with its OTP');
}

function checkUsable(c: any, order: any, branchId: string) {
  if (c.branch_id !== branchId) throw conflict('wrong_branch', 'This order belongs to a different branch');
  if (c.redeemed_at) throw conflict('already_collected', `Already collected at ${new Date(c.redeemed_at).toISOString()}`);
  if (new Date(c.expires_at) < new Date()) throw conflict('credential_expired', 'Pickup code has expired. Ask the manager to reissue.');
  if (order.status === 'no_show') throw conflict('no_show', 'Order was marked no-show. A manager can override it with a reason.');
  if (!['confirmed', 'preparing', 'ready'].includes(order.status)) throw conflict('not_collectable', `Order is ${order.status}`);
}

const summary = (o: any, items: any[]) => ({
  id: o.id, orderNumber: o.order_number, status: o.status, customerName: firstName(o.customer_name), customerPhone: maskPhone(o.customer_phone),
  pickupStart: o.pickup_start, pickupEnd: o.pickup_end, totalPaise: o.total_paise,
  items: items.map((i) => ({ name: i.product_name, variant: i.variant_name, qty: i.qty, addons: i.addons.map((a: any) => a.name) })),
});

/** Verify without redeeming — staff sees what to hand over. */
export async function verifyPickup(q: Q, pepper: string, l: Lookup) {
  const f = await findCredential(q, pepper, l);
  if ('wrongOtp' in f && f.wrongOtp !== undefined) return { ok: false as const, wrongOtp: true, attemptsLeft: Math.max(0, f.wrongOtp) };
  if (f.c.tenant_id !== l.tenantId) throw new HttpError(404, 'invalid_credential', 'Pickup code not recognised');
  const order = (await q.query(`SELECT * FROM orders WHERE id = $1`, [f.c.order_id])).rows[0];
  checkUsable(f.c, order, l.branchId);
  const items = (await q.query(`SELECT * FROM order_items WHERE order_id = $1`, [order.id])).rows;
  return { ok: true as const, via: f.via, readyToCollect: order.status === 'ready', order: summary(order, items) };
}

/** Atomic one-time collection. Concurrent scans: exactly one succeeds. */
export async function collectPickup(q: Q, pepper: string, l: Lookup, actorId: string) {
  const f = await findCredential(q, pepper, l);
  if ('wrongOtp' in f && f.wrongOtp !== undefined) return { ok: false as const, wrongOtp: true, attemptsLeft: Math.max(0, f.wrongOtp) };
  if (f.c.tenant_id !== l.tenantId) throw new HttpError(404, 'invalid_credential', 'Pickup code not recognised');
  const order = (await q.query(`SELECT * FROM orders WHERE id = $1 FOR UPDATE`, [f.c.order_id])).rows[0];
  checkUsable(f.c, order, l.branchId);
  if (order.status !== 'ready') throw conflict('not_ready', 'Order is not marked ready yet. Kitchen must mark it ready first.');
  const red = await q.query(
    `UPDATE pickup_credentials SET redeemed_at = now(), redeemed_by = $2, redeemed_via = $3
      WHERE id = $1 AND redeemed_at IS NULL AND revoked_at IS NULL AND expires_at > now() RETURNING id`,
    [f.c.id, actorId, f.via],
  );
  if (!red.rows[0]) throw conflict('already_collected', 'This order has already been collected');
  const updated = await transition(q, order, 'collected', { actorId, source: `pickup_${f.via}` });
  const items = (await q.query(`SELECT * FROM order_items WHERE order_id = $1`, [order.id])).rows;
  return { ok: true as const, via: f.via, order: summary(updated, items) };
}

export async function reissueCredential(q: Q, pepper: string, tenantId: string, orderId: string, actorId: string, reason: string, correlationId?: string) {
  const order = (await q.query(`SELECT o.*, b.settings FROM orders o JOIN branches b ON b.id = o.branch_id WHERE o.id = $1 AND o.tenant_id = $2 FOR UPDATE OF o`, [orderId, tenantId])).rows[0];
  if (!order) throw notFound('Order');
  if (!['confirmed', 'preparing', 'ready', 'no_show'].includes(order.status)) throw conflict('not_collectable', `Order is ${order.status}`);
  await issueCredential(q, pepper, order, order.settings);
  await audit(q, { tenantId, actorId, action: 'pickup.credential_reissued', entity: 'order', entityId: orderId, reason, correlationId });
}
