// Platform Administration Edge Function: /functions/v1/admin/*
import { EdgeRouter } from '../_shared/http.ts';
import { getAdminClient } from '../_shared/db.ts';
import { needAdmin } from '../_shared/auth.ts';
import { bad, hashPassword, int, notFound, phone, str, uuid } from '../_shared/util.ts';

const router = new EdgeRouter();

router.get('/tenants', async (ctx) => {
  const sb = getAdminClient();
  await needAdmin(sb, ctx.req);
  const { data: tenants } = await sb.from('tenants').select('id, slug, name, status, plan, created_at').order('created_at');
  return { tenants: tenants ?? [] };
});

router.post('/tenants', async (ctx) => {
  const sb = getAdminClient();
  const admin = await needAdmin(sb, ctx.req);
  const slug = str(ctx.body?.slug, 'slug', { min: 2, max: 49, pattern: /^[a-z0-9][a-z0-9-]+$/ });
  const name = str(ctx.body?.name, 'name', { max: 80 });
  const ownerPhone = phone(ctx.body?.owner?.phone, 'owner.phone');
  const ownerName = str(ctx.body?.owner?.name, 'owner.name', { max: 60 });
  const ownerPassword = str(ctx.body?.owner?.password, 'owner.password', { min: 8, max: 100 });

  const { data: existing } = await sb.from('tenants').select('id').eq('slug', slug).maybeSingle();
  if (existing) throw bad('slug_taken', 'That store URL is taken');

  const { data: t, error: tErr } = await sb.from('tenants').insert({ slug, name }).select().single();
  if (tErr) throw new Error(tErr.message);

  const { data: b, error: bErr } = await sb.from('branches').insert({
    tenant_id: t.id, name: str(ctx.body?.branchName ?? 'Main', 'branchName', { max: 80 }),
    address: ctx.body?.address ? str(ctx.body.address, 'address', { max: 200 }) : null, settings: {},
  }).select().single();
  if (bErr) throw new Error(bErr.message);

  let { data: u } = await sb.from('users').select('*').eq('phone', ownerPhone).maybeSingle();
  if (!u) {
    const { data: createdUser } = await sb.from('users').insert({ phone: ownerPhone, name: ownerName, password_hash: hashPassword(ownerPassword) }).select().single();
    u = createdUser;
  }
  await sb.from('memberships').insert({ tenant_id: t.id, branch_id: b.id, user_id: u.id, role: 'owner' });
  await sb.from('audit_logs').insert({ tenant_id: t.id, actor_id: admin.userId, action: 'tenant.onboarded', entity: 'tenant', entity_id: t.id, data: { slug, ownerUserId: u.id } });
  return { id: t.id, slug, branchId: b.id };
});

for (const [path, status] of [['suspend', 'suspended'], ['activate', 'active']] as const) {
  router.post(`/tenants/:id/${path}`, async (ctx) => {
    const sb = getAdminClient();
    const admin = await needAdmin(sb, ctx.req);
    const id = uuid(ctx.params.id, 'id');
    const { data: t } = await sb.from('tenants').update({ status }).eq('id', id).select('id, status').maybeSingle();
    if (!t) throw notFound('Tenant');
    await sb.from('audit_logs').insert({ tenant_id: id, actor_id: admin.userId, action: `tenant.${path}`, entity: 'tenant', entity_id: id, reason: ctx.body?.reason ? String(ctx.body.reason).slice(0, 300) : null });
    return t;
  });
}

router.post('/tenants/:id/support-access', async (ctx) => {
  const sb = getAdminClient();
  const admin = await needAdmin(sb, ctx.req);
  const id = uuid(ctx.params.id, 'id');
  const minutes = int(ctx.body?.minutes ?? 60, 'minutes', 5, 240);
  const reason = str(ctx.body?.reason, 'reason', { min: 3, max: 300 });
  const expiresAt = new Date(Date.now() + minutes * 60_000).toISOString();
  const { data: g, error } = await sb.from('support_access_grants').insert({ tenant_id: id, user_id: admin.userId, reason, expires_at: expiresAt }).select('id, expires_at').single();
  if (error) throw notFound('Tenant');
  await sb.from('audit_logs').insert({ tenant_id: id, actor_id: admin.userId, action: 'support.access_granted', entity: 'tenant', entity_id: id, reason, data: { minutes, grantId: g.id } });
  return { grantId: g.id, expiresAt: g.expires_at };
});

router.get('/system/health', async (ctx) => {
  const sb = getAdminClient();
  await needAdmin(sb, ctx.req);
  const [{ data: cronRuns }, { count: activeHolds }, { count: unprocessedWebhooks }] = await Promise.all([
    sb.from('cron_job_runs').select('job_name, status, started_at, finished_at, result, error').order('started_at', { ascending: false }).limit(20),
    sb.from('slot_reservations').select('*', { count: 'exact', head: true }).eq('status', 'held'),
    sb.from('payment_webhook_events').select('*', { count: 'exact', head: true }).is('processed_at', null),
  ]);
  return { ok: true, runtime: 'supabase-edge', cronRuns: cronRuns ?? [], activeHolds: activeHolds ?? 0, unprocessedWebhooks: unprocessedWebhooks ?? 0 };
});

Deno.serve((req) => router.handle(req, 'admin'));
