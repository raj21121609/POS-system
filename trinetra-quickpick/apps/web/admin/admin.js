// TRINETRA platform admin: tenant onboarding/suspension, health, time-bound support access.
import { api, el, toast, session, loginScreen, LOGO_SVG } from '/assets/shared/api.js';

const root = document.getElementById('app');
let token;
boot();
async function boot() {
  token = session.get()?.token;
  if (!token) return loginScreen(root, { title: 'Platform admin', subtitle: 'TRINETRA staff only. All actions are audited.', allowRemember: false, onDone: boot });
  let me;
  try { me = await api('/auth/me', { token }); } catch { session.clear(); return boot(); }
  if (!me.isPlatformAdmin) { root.replaceChildren(el('div', { class: 'card narrow' }, 'This account is not a platform administrator.', el('button', { class: 'btn', onclick: () => { session.clear(); boot(); } }, 'Sign out'))); return; }
  const page = el('main', { class: 'page stack' });
  root.replaceChildren(el('header', { class: 'topbar' }, el('span', { class: 'logo', html: LOGO_SVG }), el('span', { class: 'brand' }, 'TRINETRA', el('small', {}, 'Platform admin')),
    el('span', { class: 'grow' }), el('span', { class: 'small' }, me.name), el('button', { class: 'btn', onclick: async () => { await api('/auth/logout', { method: 'POST', token }).catch(() => {}); session.clear(); boot(); } }, 'Sign out')), page);
  draw(page);
}

async function draw(page) {
  const [{ tenants }, health] = await Promise.all([api('/admin/tenants', { token }), api('/admin/system/health', { token })]);
  const form = el('form', { class: 'card stack', onsubmit: async (e) => {
    e.preventDefault();
    const f = Object.fromEntries(new FormData(form));
    try {
      const r = await api('/admin/tenants', { method: 'POST', token, body: { slug: f.slug, name: f.name, branchName: f.branch, address: f.address, owner: { name: f.ownerName, phone: f.ownerPhone, password: f.ownerPassword } } });
      toast(`Onboarded ${r.slug}`, 'ok'); form.reset(); draw(page);
    } catch (err) { toast(err.message, 'bad'); }
  } },
    el('h2', {}, 'Onboard a seller'),
    el('div', { class: 'kpis' },
      el('label', { class: 'field' }, 'Store name', el('input', { type: 'text', name: 'name', required: true })),
      el('label', { class: 'field' }, 'Store URL slug', el('input', { type: 'text', name: 'slug', required: true, pattern: '[a-z0-9][a-z0-9-]+', placeholder: 'e.g. andheri-chaat' })),
      el('label', { class: 'field' }, 'Branch name', el('input', { type: 'text', name: 'branch', value: 'Main' })),
      el('label', { class: 'field' }, 'Address', el('input', { type: 'text', name: 'address' })),
      el('label', { class: 'field' }, 'Owner name', el('input', { type: 'text', name: 'ownerName', required: true })),
      el('label', { class: 'field' }, 'Owner mobile', el('input', { type: 'tel', name: 'ownerPhone', required: true })),
      el('label', { class: 'field' }, 'Temporary password (8+)', el('input', { type: 'password', name: 'ownerPassword', required: true, minlength: 8, autocomplete: 'new-password' }))),
    el('button', { class: 'btn primary' }, 'Create tenant'));
  page.replaceChildren(
    el('h1', {}, 'Platform'),
    el('div', { class: 'kpis' },
      ...[['Database', health.db], ['Gateway', health.gateway], ['Uptime', `${Math.round(health.uptimeSec / 60)} min`], ['Outbox backlog', health.outboxBacklog.n],
        ['Unprocessed webhooks', health.unprocessedWebhooks], ['Active holds', health.activeHolds], ['Memory', `${Math.round(health.memory / 1e6)} MB`]]
        .map(([l, v]) => el('div', { class: 'kpi' }, el('div', { class: 'l' }, l), el('div', { class: 'v' }, v)))),
    el('details', { class: 'card' }, el('summary', {}, 'Background jobs'), el('pre', { class: 'small mono', style: 'white-space:pre-wrap' }, JSON.stringify(health.jobs, null, 2))),
    el('h2', {}, 'Tenants'),
    el('p', { class: 'muted small' }, 'Only summary counts are shown. Opening a store’s data requires a time-bound, reason-logged support grant.'),
    el('div', { class: 'table-wrap' }, el('table', { class: 'data' },
      el('thead', {}, el('tr', {}, ['Store', 'Slug', 'Status', 'Plan', 'Branches', 'Orders (7d)', ''].map((h) => el('th', {}, h)))),
      el('tbody', {}, tenants.map((t) => el('tr', {},
        el('td', {}, t.name), el('td', { class: 'mono' }, el('a', { href: `/s/${t.slug}`, target: '_blank', rel: 'noopener' }, t.slug)),
        el('td', {}, el('span', { class: `pill ${t.status === 'active' ? 'ok' : 'bad'}` }, t.status)), el('td', {}, t.plan), el('td', { class: 'num' }, t.branches), el('td', { class: 'num' }, t.orders_7d),
        el('td', {}, el('div', { class: 'row' },
          el('button', { class: `btn sm ${t.status === 'active' ? 'danger' : ''}`, onclick: async () => {
            const reason = prompt(`Reason to ${t.status === 'active' ? 'suspend' : 'reactivate'} ${t.name}:`); if (!reason) return;
            try { await api(`/admin/tenants/${t.id}/${t.status === 'active' ? 'suspend' : 'activate'}`, { method: 'POST', token, body: { reason } }); draw(page); } catch (e) { toast(e.message, 'bad'); }
          } }, t.status === 'active' ? 'Suspend' : 'Activate'),
          el('button', { class: 'btn sm', onclick: async () => {
            const reason = prompt('Support ticket / reason for accessing this store’s data:'); if (!reason) return;
            const minutes = Number(prompt('Minutes of access (5–240)', '30')); if (!minutes) return;
            try { const g = await api(`/admin/tenants/${t.id}/support-access`, { method: 'POST', token, body: { reason, minutes } }); toast(`Read-only access until ${new Date(g.expiresAt).toLocaleTimeString()}. Use header X-Tenant-Id: ${t.slug}`, 'ok'); } catch (e) { toast(e.message, 'bad'); }
          } }, 'Support access')))))))),
    form);
}
