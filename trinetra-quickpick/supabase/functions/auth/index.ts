// Auth Edge Function: /functions/v1/auth/*
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient } from '../_shared/db.ts';
import { authenticate, bearerToken, login, logout, mintRealtimeJwt } from '../_shared/auth.ts';
import { HttpError, isUuid, phone, safeEqualHex, sha256, str } from '../_shared/util.ts';

const router = new EdgeRouter();

router.post('/login', async (ctx) => {
  const sb = getAdminClient();
  return login(sb, phone(ctx.body?.phone), str(ctx.body?.password, 'password', { min: 4, max: 100 }));
});

router.post('/logout', async (ctx) => {
  const sb = getAdminClient();
  const tok = bearerToken(ctx.req);
  if (tok) await logout(sb, tok);
  return { ok: true };
});

router.get('/me', async (ctx) => {
  const sb = getAdminClient();
  const p = await authenticate(sb, bearerToken(ctx.req), ctx.req.headers.get('x-tenant-id') ?? undefined);
  if (!p) throw new HttpError(401, 'unauthenticated', 'Please sign in');
  return {
    userId: p.userId,
    name: p.name,
    isPlatformAdmin: p.isPlatformAdmin,
    role: p.role ?? null,
    permissions: [...p.permissions],
    tenant: p.tenant ?? null,
    branch: p.branch ? { id: p.branch.id, name: p.branch.name, timezone: p.branch.timezone } : null,
    memberships: p.memberships,
  };
});

// Issues a short-lived JWT scoped to a private Realtime channel (branch:<id> or order:<id>)
router.post('/realtime-token', async (ctx) => {
  const sb = getAdminClient();
  const tok = bearerToken(ctx.req);
  if (tok) {
    const p = await authenticate(sb, tok, ctx.req.headers.get('x-tenant-id') ?? undefined);
    if (!p?.branch || (!p.permissions.has('kitchen.view') && !p.permissions.has('orders.view'))) {
      throw new HttpError(403, 'forbidden', 'Not authorized for branch realtime');
    }
    const channel = `branch:${p.branch.id}`;
    const jwt = await mintRealtimeJwt({ sub: p.userId, channel, tenant_id: p.tenant!.id, branch_id: p.branch.id });
    return { channel, token: jwt };
  }

  const orderId = ctx.body?.orderId;
  const orderKey = ctx.req.headers.get('x-order-key') ?? ctx.body?.key;
  if (isUuid(orderId) && typeof orderKey === 'string' && orderKey) {
    const { data: o } = await sb.from('orders').select('id, tenant_id, branch_id, access_key_hash').eq('id', orderId).maybeSingle();
    if (!o || !safeEqualHex(await sha256(orderKey), o.access_key_hash)) {
      throw new HttpError(401, 'unauthenticated', 'Invalid order key');
    }
    const channel = `order:${o.id}`;
    const jwt = await mintRealtimeJwt({ sub: o.id, channel, order_id: o.id });
    return { channel, token: jwt };
  }

  throw new HttpError(401, 'unauthenticated', 'Authentication required');
});

Deno.serve((req) => router.handle(req, 'auth'));
