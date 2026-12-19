// IdentityModule — staff sessions, memberships and role-based permissions (TDR §15).
// Opaque, hashed session tokens with expiry and revocation; tenant is always derived from
// the authenticated membership, never from a client-supplied tenant id alone.

import type { Db } from '../../db/db.ts';
import { HttpError, forbidden, randomToken, sha256, verifyPassword } from '../../lib/util.ts';

export type Permission =
  | 'orders.view' | 'orders.create' | 'orders.cancel' | 'kitchen.view' | 'kitchen.update' | 'pickup.collect'
  | 'pickup.reissue' | 'slots.manage' | 'inventory.view' | 'inventory.adjust' | 'catalog.manage' | 'catalog.availability'
  | 'reports.view' | 'noshow.override' | 'refunds.manage' | 'settings.manage' | 'staff.manage' | 'customer.pii'
  | 'orders.reject';

const ALL: Permission[] = ['orders.view', 'orders.create', 'orders.cancel', 'kitchen.view', 'kitchen.update', 'pickup.collect', 'pickup.reissue',
  'slots.manage', 'inventory.view', 'inventory.adjust', 'catalog.manage', 'catalog.availability', 'reports.view', 'noshow.override',
  'refunds.manage', 'settings.manage', 'staff.manage', 'customer.pii', 'orders.reject'];

export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  owner: ALL,
  manager: ['orders.view', 'orders.create', 'orders.cancel', 'kitchen.view', 'kitchen.update', 'pickup.collect', 'pickup.reissue', 'slots.manage',
    'inventory.view', 'inventory.adjust', 'catalog.availability', 'reports.view', 'noshow.override', 'customer.pii', 'orders.reject', 'catalog.manage'],
  cashier: ['orders.view', 'orders.create', 'kitchen.view', 'pickup.collect', 'customer.pii'],
  // Kitchen can reject an order it cannot make (auto refund) and mark items sold out at any time.
  kitchen: ['kitchen.view', 'kitchen.update', 'inventory.view', 'orders.reject', 'catalog.availability'],
  // Platform support with an active, time-bound grant: read-only, no customer PII.
  support: ['orders.view', 'kitchen.view', 'inventory.view', 'reports.view'],
};

export type Principal = {
  userId: string;
  name: string;
  isPlatformAdmin: boolean;
  tenant?: { id: string; slug: string; name: string; status: string };
  branch?: { id: string; tenant_id: string; name: string; timezone: string; settings: unknown };
  role?: string;
  permissions: Set<Permission>;
  memberships: { tenantId: string; tenantName: string; slug: string; role: string }[];
};

const SESSION_HOURS = 12;

export async function login(db: Db, phone: string, password: string) {
  const u = (await db.query(`SELECT * FROM users WHERE phone = $1 AND active`, [phone])).rows[0];
  // Same work and same error whether or not the user exists.
  const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, 'scrypt$00$00'), false);
  if (!u || !ok) throw new HttpError(401, 'invalid_login', 'Wrong phone number or password');
  const token = randomToken(32);
  await db.query(`INSERT INTO sessions(user_id, token_hash, expires_at) VALUES ($1,$2, now() + make_interval(hours => $3))`, [u.id, sha256(token), SESSION_HOURS]);
  return { token, expiresInHours: SESSION_HOURS, user: { id: u.id, name: u.name, isPlatformAdmin: u.is_platform_admin } };
}

export async function logout(db: Db, token: string) {
  await db.query(`UPDATE sessions SET revoked_at = now() WHERE token_hash = $1 AND revoked_at IS NULL`, [sha256(token)]);
}

/** Resolve a bearer token (+ optional X-Tenant-Id selecting one of the user's memberships). */
export async function authenticate(db: Db, token: string | undefined, tenantHint?: string): Promise<Principal | null> {
  if (!token || token.length > 100) return null;
  const u = (await db.query(
    `SELECT u.* FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = $1 AND s.revoked_at IS NULL AND s.expires_at > now() AND u.active`, [sha256(token)])).rows[0];
  if (!u) return null;
  const ms = (await db.query(
    `SELECT m.*, t.slug, t.name AS tenant_name, t.status AS tenant_status FROM memberships m JOIN tenants t ON t.id = m.tenant_id
      WHERE m.user_id = $1 AND m.active ORDER BY m.created_at`, [u.id])).rows;
  const p: Principal = {
    userId: u.id, name: u.name, isPlatformAdmin: u.is_platform_admin, permissions: new Set(),
    memberships: ms.map((m) => ({ tenantId: m.tenant_id, tenantName: m.tenant_name, slug: m.slug, role: m.role })),
  };
  let m = tenantHint ? ms.find((x) => x.tenant_id === tenantHint || x.slug === tenantHint) : ms[0];
  let role = m?.role as string | undefined;
  let tenantId = m?.tenant_id as string | undefined;
  if (!m && tenantHint && u.is_platform_admin) {
    // Support access only through an active, time-bound grant (audited at creation).
    const g = (await db.query(
      `SELECT g.tenant_id FROM support_access_grants g JOIN tenants t ON t.id = g.tenant_id
        WHERE g.user_id = $1 AND (g.tenant_id::text = $2 OR t.slug = $2) AND g.revoked_at IS NULL AND g.expires_at > now()
        ORDER BY g.expires_at DESC LIMIT 1`, [u.id, tenantHint])).rows[0];
    if (g) { tenantId = g.tenant_id; role = 'support'; }
  }
  if (tenantHint && !tenantId) throw forbidden('You do not have access to that store');
  if (tenantId && role) {
    const t = (await db.query(`SELECT id, slug, name, status FROM tenants WHERE id = $1`, [tenantId])).rows[0];
    const b = (await db.query(
      `SELECT id, tenant_id, name, timezone, settings FROM branches WHERE tenant_id = $1 ${m?.branch_id ? 'AND id = $2' : ''} ORDER BY created_at LIMIT 1`,
      m?.branch_id ? [tenantId, m.branch_id] : [tenantId])).rows[0];
    p.tenant = t; p.branch = b; p.role = role;
    p.permissions = new Set(ROLE_PERMISSIONS[role] ?? []);
    if (t.status !== 'active' && role !== 'support') p.permissions = new Set(['orders.view', 'reports.view'] as Permission[]);
  }
  return p;
}
