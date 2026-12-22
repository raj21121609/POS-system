// Staff session authentication, membership-based RBAC, and Realtime channel token minting.
import type { SupabaseClient } from 'npm:@supabase/supabase-js@2';
import { HttpError, forbidden, randomToken, safeEqualHex, sha256, verifyPassword } from './util.ts';

export type Permission =
  | 'orders.view' | 'orders.create' | 'orders.cancel' | 'kitchen.view' | 'kitchen.update' | 'pickup.collect'
  | 'pickup.reissue' | 'slots.manage' | 'inventory.view' | 'inventory.adjust' | 'catalog.manage' | 'catalog.availability'
  | 'reports.view' | 'noshow.override' | 'refunds.manage' | 'settings.manage' | 'staff.manage' | 'customer.pii'
  | 'orders.reject';

const ALL: Permission[] = [
  'orders.view', 'orders.create', 'orders.cancel', 'kitchen.view', 'kitchen.update', 'pickup.collect', 'pickup.reissue',
  'slots.manage', 'inventory.view', 'inventory.adjust', 'catalog.manage', 'catalog.availability', 'reports.view', 'noshow.override',
  'refunds.manage', 'settings.manage', 'staff.manage', 'customer.pii', 'orders.reject',
];

export const ROLE_PERMISSIONS: Record<string, Permission[]> = {
  owner: ALL,
  manager: [
    'orders.view', 'orders.create', 'orders.cancel', 'kitchen.view', 'kitchen.update', 'pickup.collect', 'pickup.reissue', 'slots.manage',
    'inventory.view', 'inventory.adjust', 'catalog.availability', 'reports.view', 'noshow.override', 'customer.pii', 'orders.reject', 'catalog.manage',
  ],
  cashier: ['orders.view', 'orders.create', 'kitchen.view', 'pickup.collect', 'customer.pii'],
  kitchen: ['kitchen.view', 'kitchen.update', 'inventory.view', 'orders.reject', 'catalog.availability'],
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

export async function login(sb: SupabaseClient, phone: string, password: string) {
  const { data: u } = await sb.from('users').select('*').eq('phone', phone).eq('active', true).maybeSingle();
  const ok = u ? verifyPassword(password, u.password_hash) : (verifyPassword(password, 'scrypt$00$00'), false);
  if (!u || !ok) throw new HttpError(401, 'invalid_login', 'Wrong phone number or password');

  const token = randomToken(32);
  const tokenHash = await sha256(token);
  const expiresAt = new Date(Date.now() + SESSION_HOURS * 3600_000).toISOString();
  const { error } = await sb.from('sessions').insert({ user_id: u.id, token_hash: tokenHash, expires_at: expiresAt });
  if (error) throw new Error(error.message);

  return { token, expiresInHours: SESSION_HOURS, user: { id: u.id, name: u.name, isPlatformAdmin: u.is_platform_admin } };
}

export async function logout(sb: SupabaseClient, token: string) {
  const tokenHash = await sha256(token);
  await sb.from('sessions').update({ revoked_at: new Date().toISOString() }).eq('token_hash', tokenHash).is('revoked_at', null);
}

export async function authenticate(sb: SupabaseClient, token: string | undefined, tenantHint?: string): Promise<Principal | null> {
  if (!token || token.length > 100) return null;
  const tokenHash = await sha256(token);
  const nowIso = new Date().toISOString();

  const { data: s } = await sb
    .from('sessions')
    .select('user_id, users!inner(id, name, is_platform_admin, active)')
    .eq('token_hash', tokenHash)
    .is('revoked_at', null)
    .gt('expires_at', nowIso)
    .maybeSingle();

  const u = (s as any)?.users;
  if (!u || !u.active) return null;

  const { data: ms } = await sb
    .from('memberships')
    .select('tenant_id, branch_id, role, created_at, tenants!inner(slug, name, status)')
    .eq('user_id', u.id)
    .eq('active', true)
    .order('created_at');

  const memberships = (ms ?? []).map((m: any) => ({
    tenantId: m.tenant_id,
    tenantName: m.tenants.name,
    slug: m.tenants.slug,
    role: m.role,
    branchId: m.branch_id,
  }));

  const p: Principal = {
    userId: u.id,
    name: u.name,
    isPlatformAdmin: u.is_platform_admin,
    permissions: new Set(),
    memberships: memberships.map(({ tenantId, tenantName, slug, role }) => ({ tenantId, tenantName, slug, role })),
  };

  const m = tenantHint ? memberships.find((x) => x.tenantId === tenantHint || x.slug === tenantHint) : memberships[0];
  let role = m?.role;
  let tenantId = m?.tenantId;

  if (!m && tenantHint && u.is_platform_admin) {
    const { data: grants } = await sb
      .from('support_access_grants')
      .select('tenant_id, tenants!inner(slug)')
      .eq('user_id', u.id)
      .is('revoked_at', null)
      .gt('expires_at', nowIso)
      .order('expires_at', { ascending: false });
    const g = (grants ?? []).find((x: any) => x.tenant_id === tenantHint || x.tenants.slug === tenantHint);
    if (g) {
      tenantId = g.tenant_id;
      role = 'support';
    }
  }

  if (tenantHint && !tenantId) throw forbidden('You do not have access to that store');

  if (tenantId && role) {
    const { data: t } = await sb.from('tenants').select('id, slug, name, status').eq('id', tenantId).single();
    let bq = sb.from('branches').select('id, tenant_id, name, timezone, settings').eq('tenant_id', tenantId);
    if (m?.branchId) bq = bq.eq('id', m.branchId);
    const { data: bs } = await bq.order('created_at').limit(1);
    const b = bs?.[0];
    p.tenant = t!;
    p.branch = b!;
    p.role = role;
    p.permissions = new Set(ROLE_PERMISSIONS[role] ?? []);
    if (t && t.status !== 'active' && role !== 'support') {
      p.permissions = new Set(['orders.view', 'reports.view']);
    }
  }
  return p;
}

export function bearerToken(req: Request): string | undefined {
  const auth = req.headers.get('authorization') ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : undefined;
}

export async function need(sb: SupabaseClient, req: Request, perm: Permission) {
  const p = await authenticate(sb, bearerToken(req), req.headers.get('x-tenant-id') ?? undefined);
  if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  if (!p.tenant || !p.branch) throw forbidden('No store selected for this account');
  if (!p.permissions.has(perm)) throw forbidden(`Your role (${p.role}) cannot do this`);
  return p as Principal & { tenant: NonNullable<Principal['tenant']>; branch: NonNullable<Principal['branch']> };
}

export async function needAdmin(sb: SupabaseClient, req: Request) {
  const p = await authenticate(sb, bearerToken(req), req.headers.get('x-tenant-id') ?? undefined);
  if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  if (!p.isPlatformAdmin) throw forbidden('Platform administrators only');
  return p;
}

export async function authorizeOrderAccess(sb: SupabaseClient, req: Request, orderId: string): Promise<string> {
  const key = req.headers.get('x-order-key') ?? '';
  if (key) {
    const { data: o } = await sb.from('orders').select('tenant_id, access_key_hash').eq('id', orderId).maybeSingle();
    const keyHash = await sha256(key);
    if (!o || !safeEqualHex(keyHash, o.access_key_hash)) throw new HttpError(404, 'not_found', 'Order not found');
    return o.tenant_id;
  }
  const p = await need(sb, req, 'orders.create');
  return p.tenant.id;
}

/** Mint a short-lived HS256 JWT for Supabase Realtime private channel authorization. */
export async function mintRealtimeJwt(claims: Record<string, unknown>, ttlSec = 3600): Promise<string | null> {
  const secret = Deno.env.get('REALTIME_JWT_SECRET');
  if (!secret) return null;
  const enc = new TextEncoder();
  const b64u = (obj: unknown) =>
    btoa(JSON.stringify(obj)).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  const now = Math.floor(Date.now() / 1000);
  const header = b64u({ alg: 'HS256', typ: 'JWT' });
  const payload = b64u({ role: 'authenticated', iss: 'quickpick', iat: now, exp: now + ttlSec, ...claims });
  const data = `${header}.${payload}`;
  const key = await crypto.subtle.importKey('raw', enc.encode(secret), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(data)));
  let bin = '';
  for (const b of sig) bin += String.fromCharCode(b);
  const sigB64u = btoa(bin).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
  return `${data}.${sigB64u}`;
}
