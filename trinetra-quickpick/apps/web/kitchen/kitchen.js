// Kitchen display: confirmed → preparing → ready, sorted by pickup deadline.
// Socket events are hints; the board always refetches /seller/kitchen (and on reconnect).
import { api, rupees, timeFmt, windowFmt, el, toast, vegMark, connectSocket, session, loginScreen, LOGO_SVG } from '/assets/shared/api.js';
import { sound, soundButton, everySlot, showAlarm } from '/assets/shared/sound.js';

document.body.classList.add('kds');
const root = document.getElementById('app');
let token, me, tz = 'Asia/Kolkata', orders = [], skew = 0, seen = new Set(), firstLoad = true, slotMinutes = 15, alarmOn = false;

boot();
async function boot() {
  token = session.get()?.token;
  if (!token) return loginScreen(root, { title: 'Kitchen display', subtitle: 'Sign in with a kitchen, manager or owner account.', onDone: boot });
  try { me = await api('/auth/me', { token }); } catch { session.clear(); return boot(); }
  if (!me.permissions.includes('kitchen.view')) { root.replaceChildren(el('div', { class: 'card narrow', style: 'color:#11151d' }, 'This account cannot view the kitchen.')); return; }
  tz = me.branch.timezone;
  const conn = el('span', { class: 'conn' }, 'connecting');
  const soundBtn = soundButton();
  const can = (perm) => me.permissions.includes(perm);
  const stockBtn = can('catalog.availability') ? el('button', { class: 'btn', onclick: () => stockDialog() }, '🚫 Sold out / stock') : null;
  const clock = el('span', { class: 'mono' });
  setInterval(() => { clock.textContent = new Date(Date.now() + skew).toLocaleTimeString('en-IN', { hour: 'numeric', minute: '2-digit', second: '2-digit', timeZone: tz }); }, 1000);
  const board = el('div', { class: 'kds-cols' });
  root.replaceChildren(el('header', { class: 'topbar' }, el('span', { class: 'logo', html: LOGO_SVG }), el('span', { class: 'brand' }, 'Kitchen', el('small', {}, me.tenant.name)),
    el('span', { class: 'grow' }), stockBtn, soundBtn, conn, clock,
    el('button', { class: 'btn', onclick: async () => { await api('/auth/logout', { method: 'POST', token }).catch(() => {}); session.clear(); location.reload(); } }, 'Sign out')), board);

  async function load() {
    try {
      const r = await api('/seller/kitchen', { token });
      skew = new Date(r.serverTime).getTime() - Date.now();
      slotMinutes = r.slotMinutes ?? 15;
      if (!alarmOn) { alarmOn = true; everySlot(slotMinutes, tz, slotAlarm); }
      const fresh = r.orders.filter((o) => o.status === 'confirmed' && !seen.has(o.id));
      if (fresh.length && !firstLoad) { sound.chime(); toast(`New order accepted · ${fresh.map((o) => `#${o.orderNumber}`).join(', ')}`, 'ok'); }
      r.orders.forEach((o) => seen.add(o.id));
      firstLoad = false;
      orders = r.orders;
      draw(fresh.map((o) => o.id));
    } catch (e) {
      if (e.status === 401) { session.clear(); return boot(); }
      toast(e.message, 'bad');
    }
  }
  function draw(newIds = []) {
    const now = Date.now() + skew;
    const cols = [['confirmed', 'New', 'Start cooking', 'preparing', ''], ['preparing', 'Cooking', 'Mark ready', 'ready', 'ok'], ['ready', 'Ready for pickup', null, null, '']];
    board.replaceChildren(...cols.map(([s, label, action, next, cls]) => {
      const list = orders.filter((o) => o.status === s);
      return el('section', { class: 'kds-col', 'aria-label': label }, el('h2', {}, label, el('span', {}, list.length)),
        list.length ? list.map((o) => {
          const dueIn = Math.round((new Date(o.pickupStart).getTime() - now) / 60000);
          const since = o[s === 'confirmed' ? 'confirmedAt' : s === 'preparing' ? 'preparingAt' : 'readyAt'];
          const elapsed = since ? Math.max(0, Math.round((now - new Date(since).getTime()) / 60000)) : 0;
          const overdue = s !== 'ready' && dueIn < 0;
          return el('article', { class: `kcard ${s} ${newIds.includes(o.id) ? 'new' : ''} ${overdue ? 'overdue' : ''}` },
            el('div', { class: 'hdr' }, el('span', { class: 'no' }, `#${o.orderNumber}`),
              el('span', { class: 'due' }, overdue ? `⚠ ${-dueIn} min late` : dueIn <= 0 ? 'Due now' : `Due in ${dueIn} min`, el('small', {}, windowFmt(o.pickupStart, o.pickupEnd, tz)))),
            el('ul', {}, o.items.map((i) => el('li', {}, el('span', { class: 'q' }, `${i.qty}×`), el('span', {}, vegMark(i.isVeg), ' ', i.name, i.variant ? ` · ${i.variant}` : '',
              i.addons.length ? el('span', { class: 'mods' }, `+ ${i.addons.join(', ')}`) : null)))),
            o.notes ? el('div', { class: 'note' }, `📝 ${o.notes}`) : null,
            el('div', { class: 'meta' }, el('span', {}, o.name), el('span', {}, `${s === 'confirmed' ? 'Waiting' : s === 'preparing' ? 'Cooking' : 'Ready'} ${elapsed} min`)),
            action && me.permissions.includes('kitchen.update') ? el('button', { class: `btn bump ${cls || 'dark'}`, onclick: (e) => bump(o, next, e.target) }, action) : null,
            s !== 'ready' && can('orders.reject') ? el('button', { class: 'btn reject', onclick: () => rejectDialog(o) }, '✕ Reject') : null);
        }) : el('p', { class: 'empty' }, s === 'confirmed' ? 'No new orders' : '—'));
    }));
  }
  async function bump(o, next, btn) {
    btn.disabled = true;
    try { await api(`/seller/orders/${o.id}/status`, { method: 'PATCH', body: { status: next }, token }); }
    catch (e) { toast(e.message, 'bad'); }
    await load();
  }
  // ⏰ Every slot boundary (every 15 min by default): ring and show what is due now.
  function slotAlarm(at) {
    const due = orders.filter((o) => Math.abs(new Date(o.pickupStart).getTime() - at.getTime()) < 60_000);
    const late = orders.filter((o) => o.status !== 'ready' && new Date(o.pickupStart).getTime() < at.getTime() - 60_000);
    const n = (s) => due.filter((o) => o.status === s).length;
    showAlarm(`⏰ ${timeFmt(at, tz)} pickup slot is starting`, [
      due.length ? `${due.length} order${due.length === 1 ? '' : 's'} due: ${n('ready')} ready · ${n('preparing')} cooking · ${n('confirmed')} not started` : 'No orders in this slot.',
      late.length ? `⚠ Still not ready from earlier: ${late.map((o) => `#${o.orderNumber}`).join(', ')}` : '',
    ].filter(Boolean));
  }

  // ✕ Reject an order the kitchen cannot make → cancelled with automatic refund; optionally mark items sold out.
  async function rejectDialog(o) {
    const menu = await api('/seller/products', { token }).catch(() => ({ products: [] }));
    const names = [...new Set(o.items.map((i) => i.name))];
    const prods = menu.products.filter((p) => names.includes(p.name));
    const reasonIn = el('select', {}, ['Item sold out / ingredient finished', 'Kitchen too busy', 'Closing early', 'Equipment problem', 'Other'].map((r) => el('option', {}, r)));
    const other = el('input', { type: 'text', placeholder: 'Reason (optional detail)', maxlength: 120 });
    const checks = prods.map((p) => ({ p, box: el('input', { type: 'checkbox', checked: false }) }));
    const err = el('div', { role: 'alert' });
    const dlg = el('dialog', { class: 'center kds-dialog' }, el('div', { class: 'sheet-body stack' },
      el('h2', {}, `Reject order #${o.orderNumber}?`),
      el('p', { class: 'small' }, 'The customer is told and gets an automatic full refund.'),
      el('label', { class: 'field' }, 'Reason', reasonIn), other,
      prods.length ? [el('strong', {}, 'Also mark as sold out:'), ...checks.map(({ p, box }) => el('label', { class: 'row' }, box, ` ${p.name}`))] : null,
      err,
      el('div', { class: 'row wrap' },
        el('button', { class: 'btn danger big', onclick: async (e) => {
          e.target.disabled = true;
          const why = [reasonIn.value, other.value.trim()].filter(Boolean).join(' — ');
          try {
            const r = await api(`/seller/orders/${o.id}/reject`, { method: 'POST', token, body: { reason: why, soldOutProductIds: checks.filter((c) => c.box.checked).map((c) => c.p.id) } });
            toast(`#${o.orderNumber} rejected${r.refund ? ` · refund ${rupees(r.refund.amountPaise)} started` : ''}${r.soldOut.length ? ` · sold out: ${r.soldOut.join(', ')}` : ''}`, 'ok');
            dlg.close(); load();
          } catch (x) { err.replaceChildren(el('div', { class: 'banner bad' }, x.message)); e.target.disabled = false; }
        } }, 'Reject & refund'),
        el('button', { class: 'btn', onclick: () => dlg.close() }, 'Keep order'))));
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); dlg.showModal();
  }

  // 🚫 Mark any item sold out (or back in stock) at any time.
  async function stockDialog() {
    const body = el('div', { class: 'sheet-body stack' });
    const dlg = el('dialog', { class: 'center kds-dialog' }, body);
    async function paint() {
      const menu = await api('/seller/products', { token });
      body.replaceChildren(
        el('div', { class: 'spread' }, el('h2', {}, 'Sold out / in stock'), el('button', { class: 'btn', onclick: () => dlg.close() }, 'Done')),
        el('p', { class: 'small' }, 'Sold-out items disappear from ordering straight away. Tap again when they are back.'),
        ...menu.products.map((p) => el('div', { class: 'spread stock-row' },
          el('span', {}, vegMark(p.isVeg), ' ', p.name),
          el('button', { class: `btn ${p.available ? 'ok' : 'danger'}`, 'aria-pressed': String(!p.available), onclick: async (e) => {
            e.target.disabled = true;
            try { await api(`/seller/products/${p.id}`, { method: 'PATCH', token, body: { available: !p.available } }); toast(`${p.name}: ${p.available ? 'sold out' : 'back in stock'}`); }
            catch (x) { toast(x.message, 'bad'); }
            paint();
          } }, p.available ? 'In stock' : 'SOLD OUT'))));
    }
    dlg.addEventListener('close', () => dlg.remove());
    document.body.append(dlg); dlg.showModal();
    await paint();
  }
  await load();
  setInterval(() => draw(), 30_000);   // keep timers fresh
  setInterval(load, 60_000);           // safety net if sockets are blocked
  let debounce;
  connectSocket({ token }, {
    onStatus: (up) => { conn.className = `conn ${up ? 'on' : 'off'}`; conn.textContent = up ? 'live' : 'reconnecting…'; if (up) load(); },
    onEvent: () => { clearTimeout(debounce); debounce = setTimeout(load, 150); },
  }).catch(() => { conn.className = 'conn off'; conn.textContent = 'offline — polling'; });
}
